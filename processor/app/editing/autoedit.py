"""Automatic editing (Phase 7): decision engine, quality validation and the
processor-side job runners.

Flow for one photo (the backend owns the job, the AI call and persistence):

  analyse  → as-shot intermediate (cache) → deterministic statistics
             (analysis.py) + an optional 1024 px analysis JPEG for an AI
             vision provider (no metadata, nothing uploaded)
  propose  → decide(): deterministic measurements, the mode's conservative
             limits and (optionally) a validated AI assessment → a recipe
           → Recipe schema validation + limit check
           → render with the real Phase 4 engine (exact intermediate for the
             recipe's white balance) → quality_check() against the baseline
           → at most ONE corrective pass → quality_check() again
           → upload the suggestion preview to
             {studio}/{project}/edited-previews/{photo}/auto-{id}.jpg

The decision engine only emits parameters the engine implements (the
Recipe schema). It never edits faces, shapes or content, and it does no
generative editing. Tone curves stay at identity (not auto-adjusted).
"""
from __future__ import annotations

import base64
import hashlib
import io
import math
import os
import tempfile
import time
from dataclasses import dataclass, field

import cv2
import numpy as np
from PIL import Image

from .. import errors, storage
from ..config import Settings
from . import ENGINE_VERSION, RECIPE_VERSION, analysis, colour, interactive, pipeline
from .cache import Cache
from .recipe import Recipe, WhiteBalance
from .source import _resize

DECISION_VERSION = "pruview-auto-1.0.0"
WB_SEARCH_EDGE = 256
AI_PREVIEW_EDGE = 1024

LIGHT = ("exposure", "contrast", "highlights", "shadows", "whites", "blacks")
GROUP_OF = {**{k: "light" for k in LIGHT}, "vibrance": "color", "saturation": "color",
            "texture": "presence", "clarity": "presence", "dehaze": "presence",
            "sharpness": "detail", "luminanceNoiseReduction": "detail", "colorNoiseReduction": "detail"}
# Parameters an AI assessment may propose numbers for. Detail (noise, sharpening)
# comes only from measurements: a 1024 px JPEG can't show sensor noise reliably.
AI_NUMERIC = ("exposure", "contrast", "highlights", "shadows", "whites", "blacks",
              "vibrance", "saturation", "texture", "clarity", "dehaze")
# Largest step an AI value may move a parameter away from the measured
# value (after blending). Larger disagreements are flagged for review.
AI_MAX_DEVIATION = {"exposure": 0.5, "contrast": 12, "highlights": 20, "shadows": 20, "whites": 12, "blacks": 12,
                    "vibrance": 12, "saturation": 8, "texture": 10, "clarity": 10, "dehaze": 10}

F = np.float32


def _ms(t: float) -> int:
    return int((time.perf_counter() - t) * 1000)


def _r(x: float, nd: int = 0) -> float:
    v = round(float(x), nd)
    return 0.0 if v == 0 else v


# ── helpers ──────────────────────────────────────────────────────────────

def _cast_linear(lin: np.ndarray) -> tuple[float, float, float]:
    """Grey-world cast of a linear image after display clipping (same mask
    as analysis.neutral_cast). Returns (a, b, neutral fraction)."""
    lab = colour.linear_to_oklab(np.clip(lin, 0, 1))
    L, a, b = lab[..., 0], lab[..., 1], lab[..., 2]
    mask = (L > 0.35) & (L < 0.92) & (np.hypot(a, b) < 0.08)
    if mask.sum() < 100:
        return 0.0, 0.0, 0.0
    return float(a[mask].mean()), float(b[mask].mean()), float(mask.mean())


def _clamp(v: float, lim) -> float:
    return float(min(max(v, lim[0]), lim[1]))


def mired(t: float) -> float:
    return 1e6 / t


def _as_shot_reference(info: dict, kind: str) -> tuple[float, float] | None:
    if kind == "raster":
        return 6504.0, 0.0          # raster "as shot" = image white assumed D65 (see whitebalance.raster_adaptation)
    a = info.get("asShot") or {}
    if a.get("temperature") and info.get("camMatrix") and info.get("mul"):
        return float(a["temperature"]), float(a.get("tint") or 0.0)
    return None


def _wb_search(lin_small: np.ndarray, info: dict, kind: str, target: tuple[float, float], ref: tuple[float, float],
               max_mired: float, max_tint: float) -> tuple[float, float, tuple[float, float]]:
    """Finds the custom (temperature, tint) whose result is closest to the
    target cast, by re-balancing a small copy of the as-shot intermediate
    (interactive.approximate_wb: camera-matrix model for RAW, exact for
    JPEG/PNG). Coordinate search: mired, tint, mired again."""
    from_wb = WhiteBalance()
    m0, tint0 = mired(ref[0]), ref[1]
    cache: dict = {}

    def cast(dm: float, dt: float):
        k = (round(dm, 1), round(dt, 1))
        if k not in cache:
            t = float(np.clip(1e6 / (m0 + dm), 2000, 12000))
            wb = WhiteBalance(mode="custom", temperature=t, tint=float(np.clip(tint0 + dt, -100, 100)))
            out = interactive.approximate_wb(lin_small, info, from_wb, wb, kind)
            a, b, _ = _cast_linear(out)
            cache[k] = (a, b)
        return cache[k]

    def err(dm, dt):
        a, b = cast(dm, dt)
        return (a - target[0]) ** 2 + (b - target[1]) ** 2

    dm, dt = 0.0, 0.0
    for axis in ("m", "t", "m"):
        span, step = (max_mired, 5.0) if axis == "m" else (max_tint, 2.0)
        best = (err(dm, dt), dm if axis == "m" else dt)
        v = -span
        while v <= span + 1e-6:
            e = err(v, dt) if axis == "m" else err(dm, v)
            if e < best[0] - 1e-12:
                best = (e, v)
            v += step
        if axis == "m":
            dm = best[1]
        else:
            dt = best[1]
    t = float(np.clip(1e6 / (m0 + dm), 2000, 12000))
    return round(t / 10) * 10, round(float(np.clip(tint0 + dt, -100, 100)), 1), cast(dm, dt)


# ── decision engine ──────────────────────────────────────────────────────

@dataclass
class Decision:
    params: dict
    decisions: list = field(default_factory=list)
    warnings: list = field(default_factory=list)
    needs_review: bool = False
    review_reasons: list = field(default_factory=list)


def decide(an: dict, lin_small: np.ndarray, info: dict, kind: str, mode: dict, assessment: dict | None = None) -> Decision:
    """an: analysis.analyse() output; lin_small: as-shot linear at analysis
    size; mode: mode configuration from the backend (limits + policy);
    assessment: validated AI assessment or None (deterministic mode)."""
    lim = mode["limits"]
    r, s, ind = an["rendered"], an["sensor"], dict(an["indicators"])
    L = r["lightness"]
    p = Recipe().model_dump(mode="json")
    p["engineVersion"] = ENGINE_VERSION
    d = Decision(params=p)
    ai = assessment or None
    style = (ai or {}).get("style") or {}
    lighting = (ai or {}).get("lighting") or {}

    def note(param, value, source, reason):
        d.decisions.append({"parameter": param, "value": value, "source": source, "reason": reason})

    def review(reason):
        d.needs_review = True
        if reason not in d.review_reasons:
            d.review_reasons.append(reason)

    # AI style judgements refine (never replace) the measured indicators.
    silhouette = ind["silhouetteCandidate"] if not ai else bool(style.get("silhouette")) or (ind["silhouetteCandidate"] and style.get("silhouette") is not False)
    low_key = ind["lowKey"] if not ai else bool(style.get("lowKey")) or (ind["lowKey"] and style.get("lowKey") is not False)
    high_key = ind["highKey"] if not ai else bool(style.get("highKey")) or (ind["highKey"] and style.get("highKey") is not False)
    backlit = ind["backlit"] or bool(lighting.get("backlit"))
    # Warm ambience (tungsten, candles) is kept: a RAW whose camera estimate
    # is below 3800 K, or a JPEG/PNG (already white-balanced by the camera)
    # that is still clearly warm. The AI, when enabled, can say so explicitly.
    warm_intentional = bool(style.get("warmLightingIntentional")) or (
        not ai and r["colour"]["cast"]["b"] > 0 and (
            (s.get("asShot") or {}).get("temperature", 9999) < 3800 or (kind == "raster" and r["colour"]["cast"]["b"] > 0.03)))
    mixed = (lighting.get("primary") == "mixed")
    if silhouette:
        d.warnings.append("Looks like an intentional silhouette or strong backlight: exposure and shadows are not lifted.")
    if low_key:
        d.warnings.append("Low-key (dark) look detected: brightening is kept small to preserve the mood.")
    if high_key:
        d.warnings.append("High-key (bright) look detected: the photo is not darkened.")

    y = colour.luminance(lin_small)

    # ── white balance ──
    cast = r["colour"]["cast"]
    wbp = mode["whiteBalance"]
    ref = _as_shot_reference(info, kind)
    if not cast["reliable"]:
        note("whiteBalance", "as_shot", "measurement", "Too few neutral tones to measure a colour cast reliably; kept as shot.")
    elif cast["strength"] < wbp["minStrength"]:
        note("whiteBalance", "as_shot", "measurement", f"No significant colour cast (strength {cast['strength']:.3f}).")
    elif ref is None:
        note("whiteBalance", "as_shot", "measurement", "No camera colour data to convert a correction into a white balance; kept as shot.")
        d.warnings.append("A colour cast was measured but this file has no camera colour data for white balance.")
    else:
        k = wbp["correct"]
        why = "Measured colour cast in neutral tones"
        if warm_intentional and cast["b"] > 0:
            k = min(k, wbp["preserveWarm"])
            why += "; warm ambient light kept (only lightly neutralised)"
        if mixed:
            k *= 0.5
            why += "; mixed lighting — one white balance cannot fix every light source"
            review("Mixed lighting: check skin tones and white clothing under each light.")
        # Green–magenta (tint) is corrected at half strength: grey-world is
        # least reliable on that axis (foliage, skin and coloured walls bias it).
        target = (cast["a"] * (1 - k / 2), cast["b"] * (1 - k))
        lw = _resize(lin_small, WB_SEARCH_EDGE) if max(lin_small.shape[:2]) > WB_SEARCH_EDGE else lin_small
        t, tint, got = _wb_search(lw, info, kind, target, ref, lim["whiteBalance"]["miredShift"], lim["whiteBalance"]["tint"])
        if abs(mired(t) - mired(ref[0])) < 3 and abs(tint - ref[1]) < 1.5:
            note("whiteBalance", "as_shot", "measurement", "Correction too small to matter; kept as shot.")
        else:
            p["whiteBalance"] = {"mode": "custom", "temperature": float(t), "tint": float(tint)}
            note("whiteBalance", {"temperature": t, "tint": tint}, "measurement",
                 f"{why}: cast a={cast['a']:+.3f}, b={cast['b']:+.3f} → about a={got[0]:+.3f}, b={got[1]:+.3f} "
                 f"(as shot ≈ {int(ref[0])} K, tint {ref[1]:+.0f}).")

    # ── exposure (subject-weighted, damped, highlight-protected) ──
    tone = mode["exposure"]
    l_sub = 0.6 * L["centreMedian"] + 0.4 * L["p50"]
    target = tone["target"]
    if low_key:
        target = min(target, max(l_sub + 0.05, 0.30))
    if high_key and l_sub > target:
        target = l_sub
    if silhouette:
        target = min(target, l_sub)
    ev = 0.0
    if abs(target - l_sub) > tone["deadband"]:
        y_cur = float(colour.lightness_inv(np.array(max(l_sub, 0.02), dtype=F)))
        y_tgt = float(colour.lightness_inv(np.array(target, dtype=F)))
        ev = tone["damping"] * math.log2(y_tgt / y_cur)
    ev = _clamp(ev, lim["light"]["exposure"])
    if ev > 0:
        allowed = max(s["aboveWhitePct"] / 100.0 + 0.004, 0.006)
        lo, hi = 0.0, ev
        if float((y * 2 ** ev > 1.0).mean()) > allowed:
            for _ in range(20):
                mid = (lo + hi) / 2
                if float((y * 2 ** mid > 1.0).mean()) > allowed:
                    hi = mid
                else:
                    lo = mid
            ev = lo
            d.warnings.append("Exposure increase limited to protect highlights.")
    ev = _r(ev, 2)
    if ev:
        p["light"]["exposure"] = ev
        note("exposure", ev, "measurement",
             f"Subject-weighted brightness L*={l_sub * 100:.0f} vs target {target * 100:.0f} (partial correction ×{tone['damping']}, never from the average alone).")

    y_after = y * 2 ** ev
    # ── highlights (only where the engine has headroom) ──
    above = float((y_after > 1.0).mean())
    if above > 0.003:
        hl = -_clamp(15 + 1500 * above, (0, -lim["light"]["highlights"][0]))
        p["light"]["highlights"] = _r(hl)
        note("highlights", p["light"]["highlights"], "measurement", f"{above * 100:.1f}% of the scene is brighter than the display white point.")
    if (s.get("sensorClippedPct") or 0) >= 0.5:
        d.warnings.append(f"{s['sensorClippedPct']:.1f}% of the sensor is clipped: that highlight detail is not in the file and cannot be recovered.")

    # ── shadows / blacks / whites ──
    l_after = colour.lightness(np.clip(y_after, 0, None))
    dark = float((l_after < 0.15).mean())
    if dark > 0.08 and not silhouette and not low_key:
        sh = 150 * (dark - 0.05) + (10 if backlit else 0)
        p["light"]["shadows"] = _r(_clamp(sh, lim["light"]["shadows"]))
        note("shadows", p["light"]["shadows"], "measurement", f"{dark * 100:.0f}% of the frame is in deep shadow" + (" (backlit)" if backlit else "") + ".")
    if r["clipping"]["shadowsPct"] > 2 and not low_key and not silhouette:
        p["light"]["blacks"] = _r(_clamp(min(10, 2 * r["clipping"]["shadowsPct"]), lim["light"]["blacks"]))
        note("blacks", p["light"]["blacks"], "measurement", f"{r['clipping']['shadowsPct']:.1f}% of pixels are crushed to black.")
    elif L["p1"] > 0.10 and not high_key:
        p["light"]["blacks"] = _r(_clamp(-min(15, (L["p1"] - 0.08) * 100), lim["light"]["blacks"]))
        note("blacks", p["light"]["blacks"], "measurement", f"Darkest tones are grey (L*={L['p1'] * 100:.0f}); deepened slightly.")
    p99_after = float(np.percentile(np.clip(l_after, 0, 1), 99))
    if p99_after < 0.85 and not low_key and above < 0.001 and not silhouette:
        p["light"]["whites"] = _r(_clamp(min(15, (0.92 - p99_after) * 100), lim["light"]["whites"]))
        note("whites", p["light"]["whites"], "measurement", f"Brightest tones stop at L*={p99_after * 100:.0f}; extended slightly.")

    # ── contrast ──
    cpol = mode["contrast"]
    rms = r["contrast"]["rms"]
    if rms < cpol["lowRms"] and not high_key:
        p["light"]["contrast"] = _r(_clamp(cpol["amount"], lim["light"]["contrast"]))
        note("contrast", p["light"]["contrast"], "measurement", f"Flat tonal range (RMS contrast {rms:.2f}).")
    elif rms > cpol["highRms"] and not low_key and not silhouette:
        p["light"]["contrast"] = _r(_clamp(-cpol["amount"] * 0.6, lim["light"]["contrast"]))
        note("contrast", p["light"]["contrast"], "measurement", f"Very high contrast (RMS {rms:.2f}); softened slightly.")

    # ── presence ──
    if ind["hazy"] and mode["presence"]["dehaze"] and not high_key:
        p["presence"]["dehaze"] = _r(_clamp(10 + (r["hazeIndex"] - 0.25) * 100, lim["presence"]["dehaze"]))
        note("dehaze", p["presence"]["dehaze"], "measurement", f"Haze indicator {r['hazeIndex']:.2f} with low contrast.")

    # ── colour (vibrance protects skin hues in the engine; saturation never raised) ──
    col = r["colour"]
    if mode["colour"]["boost"] and col["meanChroma"] < 0.035:
        p["color"]["vibrance"] = _r(_clamp(15, lim["color"]["vibrance"]))
    elif mode["colour"]["boost"] and col["meanChroma"] < 0.06:
        p["color"]["vibrance"] = _r(_clamp(8, lim["color"]["vibrance"]))
    if col["p95Chroma"] > 0.22:
        p["color"]["vibrance"] = _r(_clamp(-8, lim["color"]["vibrance"]))
    if p["color"]["vibrance"]:
        note("vibrance", p["color"]["vibrance"], "measurement", f"Mean colourfulness {col['meanChroma']:.3f} (p95 {col['p95Chroma']:.3f}).")
    if col["highChromaPct"] > 8:
        p["color"]["saturation"] = _r(_clamp(-5, lim["color"]["saturation"]))
        note("saturation", p["color"]["saturation"], "measurement", f"{col['highChromaPct']:.0f}% of pixels are very saturated.")

    # ── detail (measurements + ISO; never from the AI) ──
    det = r["detail"]
    iso = (an.get("camera") or {}).get("iso") or 0
    sigma = max(det["noiseSigma"], det["shadowNoiseSigma"] * 0.8)
    lnr = max(0.0, (sigma - 1.2) * 10)
    for th, floor in ((12800, 35), (6400, 25), (3200, 15)):
        if iso >= th:
            lnr = max(lnr, floor)
            break
    lnr = _r(_clamp(lnr, lim["detail"]["luminanceNoiseReduction"]))
    cnr = 0.0
    if kind == "raw":
        cnr = 30 if iso >= 6400 else 20 if iso >= 3200 else 10 if iso >= 1600 else 0
    cnr = _r(_clamp(cnr, lim["detail"]["colorNoiseReduction"]))
    if lnr:
        p["detail"]["luminanceNoiseReduction"] = lnr
        note("luminanceNoiseReduction", lnr, "measurement", f"Measured noise σ≈{sigma:.1f} levels" + (f" at ISO {iso}" if iso else "") + ".")
    if cnr:
        p["detail"]["colorNoiseReduction"] = cnr
        note("colorNoiseReduction", cnr, "measurement", f"ISO {iso} RAW.")
    sharp = mode["detail"]["rawSharpening"] if kind == "raw" else mode["detail"]["rasterSharpening"]
    sharp = max(0.0, sharp - 0.3 * lnr)
    sharp = _r(_clamp(sharp, lim["detail"]["sharpness"]))
    if sharp:
        p["detail"]["sharpness"] = sharp
        note("sharpness", sharp, "measurement", "Standard output sharpening for this format" + (", reduced because of noise reduction." if lnr else "."))

    # ── AI assessment: bounded blend of its numbers with the measured values ──
    if ai:
        w = float(mode.get("aiBlend", 0.5))
        people = ai.get("peoplePresent")
        for k in AI_NUMERIC:
            a_val = (ai.get("adjustments") or {}).get(k)
            if a_val is None:
                continue
            if k in ("texture", "clarity") and people is not False:
                continue            # local contrast stays off for portraits / when unsure
            if silhouette and k in ("exposure", "shadows") and a_val > 0:
                continue
            g = GROUP_OF[k]
            meas = float(p[g][k])
            a_cl = _clamp(float(a_val), lim[g][k])
            dev = AI_MAX_DEVIATION[k]
            step = max(-dev, min(dev, w * (a_cl - meas)))
            if abs(a_cl - meas) > 2 * dev:
                review(f"The AI assessment and the measurements disagree on {k} ({a_cl:+g} vs {meas:+g}).")
            nd = 2 if k == "exposure" else 0
            new = _r(_clamp(meas + step, lim[g][k]), nd)
            if new != meas:
                p[g][k] = new
                note(k, new, "ai+measurement", f"Measured {meas:+g}, AI suggested {float(a_val):+g}; blended ×{w} and limited.")
        if ai.get("manualReviewRecommended"):
            review("The AI assessment recommends a manual review.")
        conf = ai.get("confidence")
        if isinstance(conf, (int, float)) and conf < 0.4:
            review("Low confidence in the scene assessment (uncalibrated estimate).")
    if ind["sensorClipping"]:
        review("Some highlights are clipped on the sensor.")
    if silhouette or low_key:
        review("Possibly intentional dark/silhouette style — check that the mood is preserved.")
    return d


def check_limits(params: dict, limits: dict) -> list[str]:
    """Every automatic parameter must be inside the mode's conservative limits."""
    errs = []
    for g in ("light", "color", "presence", "detail"):
        for k, v in params[g].items():
            lo, hi = limits[g][k]
            if not (lo - 1e-9 <= v <= hi + 1e-9):
                errs.append(f"{g}.{k}={v} outside automatic limit [{lo}, {hi}]")
    for ch, pts in params["toneCurve"].items():
        if [list(x) for x in pts] != [[0.0, 0.0], [1.0, 1.0]]:
            errs.append(f"toneCurve.{ch} is not identity (automatic editing does not set curves)")
    return errs


# ── quality validation ───────────────────────────────────────────────────

QUALITY_THRESHOLDS = {
    "highlightClipIncreasePct": 0.5,     # more output pixels at 255
    "shadowClipIncreasePct": 1.0,        # more output pixels at 0
    "medianLightnessShift": 0.18,        # |ΔL*/100| of the median
    "neutralColourShift": 0.035,         # OKLab distance of the neutral-tone mean
    "p95ChromaRatio": 1.35,              # and absolute p95 chroma > 0.24
    "detailRatioMin": 0.60,              # high-frequency energy kept
    "detailRatioMax": 2.20,              # beyond: likely over-sharpening / halos
    "noiseRatioMax": 1.6,                # and edited noise σ > 3 levels
}


def quality_check(base8: np.ndarray, cand8: np.ndarray, *, requested: dict, applied: dict, jpeg: bytes | None = None) -> dict:
    """Objective comparisons between the baseline and the edited result.
    These catch technical regressions; they do not measure photographic
    quality or taste."""
    T = QUALITY_THRESHOLDS
    checks = []

    def add(cid, ok, value, threshold, message, severity="warning"):
        checks.append({"id": cid, "ok": bool(ok), "value": value, "threshold": threshold, "message": message,
                       "severity": "ok" if ok else severity})

    add("dimensions", base8.shape == cand8.shape, list(cand8.shape[:2]), list(base8.shape[:2]),
        "Output size and orientation match the baseline.", "error")
    if base8.shape != cand8.shape:
        return {"ok": False, "checks": checks, "issues": ["dimensions"], "metrics": {}}
    # Statistics at the analysis size (same scale as the decision inputs; 4× cheaper).
    def small(x):
        h, w = x.shape[:2]
        f = analysis.ANALYSIS_EDGE / max(h, w)
        return x if f >= 1 else cv2.resize(x, (round(w * f), round(h * f)), interpolation=cv2.INTER_AREA)
    rb, rc = analysis.rendered_stats(small(base8)), analysis.rendered_stats(small(cand8))
    dh = rc["clipping"]["highlightsPct"] - rb["clipping"]["highlightsPct"]
    ds = rc["clipping"]["shadowsPct"] - rb["clipping"]["shadowsPct"]
    add("highlight_clipping", dh <= T["highlightClipIncreasePct"], round(dh, 3), T["highlightClipIncreasePct"],
        f"Highlight clipping {rb['clipping']['highlightsPct']:.2f}% → {rc['clipping']['highlightsPct']:.2f}%.")
    add("shadow_clipping", ds <= T["shadowClipIncreasePct"], round(ds, 3), T["shadowClipIncreasePct"],
        f"Shadow clipping {rb['clipping']['shadowsPct']:.2f}% → {rc['clipping']['shadowsPct']:.2f}%.")
    dm = rc["lightness"]["p50"] - rb["lightness"]["p50"]
    add("exposure_shift", abs(dm) <= T["medianLightnessShift"], round(dm, 4), T["medianLightnessShift"],
        f"Median brightness L* {rb['lightness']['p50'] * 100:.0f} → {rc['lightness']['p50'] * 100:.0f}.")
    cb, cc = rb["colour"]["cast"], rc["colour"]["cast"]
    shift = float(math.hypot(cc["a"] - cb["a"], cc["b"] - cb["b"]))
    add("colour_shift", shift <= T["neutralColourShift"], round(shift, 4), T["neutralColourShift"],
        f"Neutral tones moved by {shift:.3f} (OKLab).")
    pr = rc["colour"]["p95Chroma"] / max(rb["colour"]["p95Chroma"], 1e-3)
    oversat = pr > T["p95ChromaRatio"] and rc["colour"]["p95Chroma"] > 0.24
    add("saturation", not oversat, round(pr, 3), T["p95ChromaRatio"],
        f"Strong colours (p95 chroma) {rb['colour']['p95Chroma']:.3f} → {rc['colour']['p95Chroma']:.3f}.")
    hr = rc["detail"]["highFrequency"] / max(rb["detail"]["highFrequency"], 1e-3)
    add("detail_loss", hr >= T["detailRatioMin"], round(hr, 3), T["detailRatioMin"],
        f"Fine detail kept: {hr * 100:.0f}% of the baseline's high-frequency energy.")
    add("over_sharpening", hr <= T["detailRatioMax"], round(hr, 3), T["detailRatioMax"],
        "High-frequency energy within the expected range (no strong halos/over-sharpening).")
    nr = rc["detail"]["noiseSigma"] / max(rb["detail"]["noiseSigma"], 0.3)
    add("noise", not (nr > T["noiseRatioMax"] and rc["detail"]["noiseSigma"] > 3), round(nr, 3), T["noiseRatioMax"],
        f"Estimated noise σ {rb['detail']['noiseSigma']:.1f} → {rc['detail']['noiseSigma']:.1f} levels.")
    try:
        same = Recipe.model_validate(requested).model_dump(mode="json") == Recipe.model_validate(applied).model_dump(mode="json")
    except Exception:  # noqa: BLE001
        same = False
    add("recipe_match", same, same, True, "The rendered recipe is exactly the validated recipe.", "error")
    if jpeg is not None:
        try:
            im = Image.open(io.BytesIO(jpeg))
            im.load()
            arr = np.asarray(im.convert("RGB"))
            # Corruption / wrong-image check, not a compression-quality score:
            # compare 16×16-pixel block means, where JPEG noise averages out.
            diff = None
            if arr.shape == cand8.shape:
                h2, w2 = (arr.shape[0] // 16) * 16, (arr.shape[1] // 16) * 16

                def blocks(x):
                    return x[:h2, :w2].astype(np.float32).reshape(h2 // 16, 16, w2 // 16, 16, 3).mean(axis=(1, 3))
                diff = float(np.abs(blocks(arr) - blocks(cand8)).max())
            ok = diff is not None and diff <= 12.0
            add("output_integrity", ok, None if diff is None else round(diff, 2), 12.0,
                "The preview JPEG decodes to the rendered image (largest 16 px block difference, levels).", "error")
        except Exception:  # noqa: BLE001
            add("output_integrity", False, None, None, "The preview JPEG could not be decoded.", "error")
    issues = [c["id"] for c in checks if not c["ok"]]
    return {"ok": not issues, "checks": checks, "issues": issues,
            "metrics": {"baseline": _summary(rb), "edited": _summary(rc)}, "thresholds": T}


def _summary(r: dict) -> dict:
    return {"clipping": {k: r["clipping"][k] for k in ("highlightsPct", "shadowsPct")},
            "lightness": {k: r["lightness"][k] for k in ("p5", "p50", "p95")},
            "contrastRms": r["contrast"]["rms"], "meanChroma": r["colour"]["meanChroma"], "p95Chroma": r["colour"]["p95Chroma"],
            "cast": {k: r["colour"]["cast"][k] for k in ("a", "b")}, "noiseSigma": r["detail"]["noiseSigma"],
            "highFrequency": r["detail"]["highFrequency"]}


def correct(params: dict, issues: list[str], limits: dict) -> tuple[dict, list[str]]:
    """One bounded corrective pass: each issue maps to a smaller, safer
    adjustment. Returns (new params, what changed). Never adds new effects."""
    p = {k: (dict(v) if isinstance(v, dict) else v) for k, v in params.items()}
    changes = []
    L, Cc, P, D = p["light"], p["color"], p["presence"], p["detail"]

    def setv(g, k, v, why):
        v = _clamp(v, limits[g][k])
        v = _r(v, 2 if k == "exposure" else 0)
        if v != p[g][k]:
            p[g][k] = v
            changes.append(f"{k} → {v:g} ({why})")

    if "highlight_clipping" in issues:
        if L["exposure"] > 0:
            setv("light", "exposure", L["exposure"] * 0.5, "highlight clipping")
        if L["whites"] > 0:
            setv("light", "whites", 0, "highlight clipping")
        setv("light", "highlights", min(L["highlights"], -30), "highlight clipping")
    if "shadow_clipping" in issues:
        if L["blacks"] < 0:
            setv("light", "blacks", 0, "shadow clipping")
        if L["contrast"] > 0:
            setv("light", "contrast", L["contrast"] * 0.5, "shadow clipping")
        if L["exposure"] < 0:
            setv("light", "exposure", L["exposure"] * 0.5, "shadow clipping")
    if "exposure_shift" in issues:
        setv("light", "exposure", L["exposure"] * 0.5, "large brightness change")
        setv("light", "shadows", L["shadows"] * 0.5, "large brightness change")
    if "colour_shift" in issues and p["whiteBalance"]["mode"] == "custom":
        changes.append("white balance → as shot (large colour shift)")
        p["whiteBalance"] = {"mode": "as_shot", "temperature": None, "tint": 0.0}
    if "saturation" in issues:
        setv("color", "vibrance", min(Cc["vibrance"], 0), "over-saturation")
        setv("color", "saturation", min(Cc["saturation"], 0) - 5, "over-saturation")
    if "detail_loss" in issues:
        setv("detail", "luminanceNoiseReduction", D["luminanceNoiseReduction"] * 0.5, "detail loss")
        setv("presence", "dehaze", P["dehaze"] * 0.5, "detail loss")
    if "over_sharpening" in issues:
        setv("detail", "sharpness", D["sharpness"] * 0.5, "over-sharpening")
        setv("presence", "clarity", min(P["clarity"], 0), "over-sharpening")
        setv("presence", "texture", min(P["texture"], 0), "over-sharpening")
    if "noise" in issues:
        setv("light", "shadows", L["shadows"] * 0.5, "noise")
        setv("detail", "sharpness", D["sharpness"] * 0.5, "noise")
    return p, changes


# ── processor jobs ───────────────────────────────────────────────────────

@dataclass
class AnalyseJob:
    job_id: str
    source_key: str
    extension: str
    metadata: dict = field(default_factory=dict)
    include_preview: bool = False


@dataclass
class ProposeJob:
    job_id: str
    source_key: str
    extension: str
    output_key: str
    mode: dict
    analysis: dict
    assessment: dict | None = None
    quality: int = 85


def _s3_factory(settings: Settings):
    holder: dict = {}

    def get():
        if "c" not in holder:
            holder["c"] = storage.client(settings)
        return holder["c"]
    return get


def _cache(settings: Settings) -> Cache:
    c = Cache(settings)
    if not c.enabled:
        raise errors.ProcessingError(errors.INVALID_REQUEST, "Automatic editing needs the processor cache (PROCESSOR_CACHE_MAX_BYTES > 0).")
    return c


def _small_as_shot(cache: Cache, s3f, settings: Settings, key: str, ext: str, metrics: dict):
    wb = WhiteBalance()
    lin, info = cache.get_linear(key, wb, analysis.ANALYSIS_EDGE)
    if lin is not None:
        metrics["linearCache"] = "hit"
        return lin, info
    lin, info = interactive.exact_linear(cache, s3f, settings, key, ext, wb, metrics)
    if max(lin.shape[:2]) > analysis.ANALYSIS_EDGE:
        lin = _resize(lin, analysis.ANALYSIS_EDGE)
        cache.put_linear(key, wb, analysis.ANALYSIS_EDGE, lin, info)
    return lin, info


def _source_sha256(cache: Cache, s3f, settings: Settings, key: str, ext: str, metrics: dict) -> str:
    path = cache.source(s3f(), settings.bucket, key, ext, settings.max_file_bytes, metrics)
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _jpeg(rgb: np.ndarray, quality: int, icc: bool = True) -> bytes:
    buf = io.BytesIO()
    kw = {"icc_profile": interactive._srgb_icc()} if icc else {}
    # Built from a bare pixel array: no EXIF, GPS, maker notes or XMP exist to copy.
    Image.fromarray(rgb).save(buf, "JPEG", quality=quality, subsampling="4:2:0", **kw)
    return buf.getvalue()


def run_auto_analyse(job: AnalyseJob, settings: Settings) -> dict:
    ext = job.extension.lower().lstrip(".")
    storage.validate_interactive_key(job.source_key)
    cache = _cache(settings)
    s3f = _s3_factory(settings)
    metrics: dict = {}
    t0 = time.perf_counter()
    lin, info = _small_as_shot(cache, s3f, settings, job.source_key, ext, metrics)
    t = time.perf_counter()
    sha = _source_sha256(cache, s3f, settings, job.source_key, ext, metrics)
    metrics["checksumMs"] = _ms(t)
    t = time.perf_counter()
    an, base8 = analysis.analyse(lin, info, info.get("kind", "raw"), job.metadata)
    metrics["analysisMs"] = _ms(t)
    out = {"analysis": an, "sourceSha256": sha, "analysisVersion": analysis.ANALYSIS_VERSION}
    if job.include_preview:
        # The AI analysis image: the baseline rendering at ≤1024 px, re-encoded
        # from pixels (no EXIF/GPS/maker notes/ICC), sRGB.
        img = base8
        if max(img.shape[:2]) > AI_PREVIEW_EDGE:
            im = Image.fromarray(img)
            im.thumbnail((AI_PREVIEW_EDGE, AI_PREVIEW_EDGE), Image.Resampling.LANCZOS)
            img = np.asarray(im)
        data = _jpeg(img, 82, icc=False)
        out["aiPreview"] = {"mime": "image/jpeg", "data": base64.b64encode(data).decode("ascii"),
                            "width": int(img.shape[1]), "height": int(img.shape[0]), "sizeBytes": len(data)}
        out["aiContext"] = analysis.compact_for_ai(an)
    metrics["totalMs"] = _ms(t0)
    from ..processing import peak_rss_mb
    metrics["peakRssMb"] = peak_rss_mb()
    return {**out, "metrics": metrics}


def _render_exact(cache, s3f, settings, key, ext, params: dict, metrics: dict, label: str):
    recipe = Recipe.model_validate(params)
    m: dict = {}
    lin, _info = interactive.exact_linear(cache, s3f, settings, key, ext, recipe.whiteBalance, m)
    metrics[f"{label}Linear"] = m.get("linearCache")
    if "decodeMs" in m:
        metrics[f"{label}DecodeMs"] = m["decodeMs"]
    t = time.perf_counter()
    rgb, _ = pipeline.render(lin, recipe)
    metrics[f"{label}RenderMs"] = _ms(t)
    return rgb, recipe.model_dump(mode="json")


def validate_mode(mode: dict) -> dict:
    try:
        lim = mode["limits"]
        for g in ("light", "color", "presence", "detail"):
            for k, v in lim[g].items():
                lo, hi = float(v[0]), float(v[1])
                if not (math.isfinite(lo) and math.isfinite(hi) and lo <= hi):
                    raise ValueError(k)
        float(lim["whiteBalance"]["miredShift"]), float(lim["whiteBalance"]["tint"])
        for k in ("exposure", "whiteBalance", "contrast", "presence", "colour", "detail"):
            mode[k]  # noqa: B018
    except (KeyError, TypeError, ValueError, IndexError) as err:
        raise errors.ProcessingError(errors.INVALID_REQUEST, f"Invalid automatic-editing mode configuration ({err}).") from err
    return mode


def run_auto_propose(job: ProposeJob, settings: Settings) -> dict:
    ext = job.extension.lower().lstrip(".")
    storage.validate_auto_keys(job.source_key, job.output_key)
    mode = validate_mode(job.mode)
    cache = _cache(settings)
    s3f = _s3_factory(settings)
    metrics: dict = {}
    t0 = time.perf_counter()
    lin, info = _small_as_shot(cache, s3f, settings, job.source_key, ext, metrics)
    kind = info.get("kind", "raw")

    t = time.perf_counter()
    dec = decide(job.analysis, lin, info, kind, mode, job.assessment)
    metrics["decisionMs"] = _ms(t)
    del lin

    def validated(params):
        try:
            norm = Recipe.model_validate(params).model_dump(mode="json")
        except Exception as err:  # noqa: BLE001
            raise errors.ProcessingError(errors.INTERNAL, f"Generated recipe failed validation: {err}", retryable=False) from err
        bad = check_limits(norm, mode["limits"])
        if bad:
            raise errors.ProcessingError(errors.INTERNAL, "Generated recipe exceeds automatic limits: " + "; ".join(bad), retryable=False)
        return norm

    params = validated(dec.params)
    t = time.perf_counter()
    base8, _ = _render_exact(cache, s3f, settings, job.source_key, ext, Recipe().model_dump(mode="json"), metrics, "baseline")
    cand8, applied = _render_exact(cache, s3f, settings, job.source_key, ext, params, metrics, "candidate")
    metrics["renderMs"] = _ms(t)
    t = time.perf_counter()
    jpeg = _jpeg(cand8, job.quality)
    q1 = quality_check(base8, cand8, requested=params, applied=applied, jpeg=jpeg)
    metrics["qualityMs"] = _ms(t)
    passes = [{"pass": 1, "issues": q1["issues"]}]
    quality = q1
    correction = []
    if not q1["ok"] and any(i not in ("dimensions", "recipe_match", "output_integrity") for i in q1["issues"]):
        corrected, correction = correct(params, q1["issues"], mode["limits"])
        if correction:
            params = validated(corrected)
            t = time.perf_counter()
            cand8, applied = _render_exact(cache, s3f, settings, job.source_key, ext, params, metrics, "corrected")
            jpeg = _jpeg(cand8, job.quality)
            quality = quality_check(base8, cand8, requested=params, applied=applied, jpeg=jpeg)
            metrics["correctionMs"] = _ms(t)
            passes.append({"pass": 2, "issues": quality["issues"], "changes": correction})
    hard = [i for i in quality["issues"] if i in ("dimensions", "recipe_match", "output_integrity")]
    if hard:
        raise errors.ProcessingError(errors.INTERNAL, f"Edited preview failed integrity checks: {', '.join(hard)}", retryable=True)
    if quality["issues"]:
        dec.needs_review = True
        dec.review_reasons.append("Quality checks still flag: " + ", ".join(quality["issues"]) + ".")

    t = time.perf_counter()
    os.makedirs(settings.tmp_dir, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=settings.tmp_dir, prefix=f"job-{job.job_id}-", suffix=".jpg", delete=True) as fh:
        fh.write(jpeg)
        fh.flush()
        storage.upload_preview(s3f(), settings.bucket, job.output_key, fh.name)
    metrics["uploadMs"] = _ms(t)
    metrics["totalMs"] = _ms(t0)
    from ..processing import peak_rss_mb
    metrics["peakRssMb"] = peak_rss_mb()
    h, w = cand8.shape[:2]
    return {
        "recipe": params,
        "decisions": dec.decisions,
        "warnings": dec.warnings,
        "needsReview": dec.needs_review,
        "reviewReasons": dec.review_reasons,
        "quality": {**quality, "passes": passes, "correction": correction},
        "preview": {"key": job.output_key, "width": int(w), "height": int(h), "sizeBytes": len(jpeg)},
        "decisionVersion": DECISION_VERSION, "analysisVersion": analysis.ANALYSIS_VERSION,
        "engineVersion": ENGINE_VERSION, "recipeVersion": RECIPE_VERSION,
        "metrics": metrics,
    }
