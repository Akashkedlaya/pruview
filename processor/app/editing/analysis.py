"""Deterministic image analysis for automatic editing (Phase 7).

Two kinds of measurement are kept apart, because they mean different things:

* `sensor`   — measured on the RAW data / scene-referred linear intermediate
               (before display mapping): photosites at the sensor's white
               level (NOT recoverable), and scene values above the baseline
               white point (often recoverable with the Highlights control,
               because the editing engine keeps that headroom).
* `rendered` — measured on the 8-bit baseline rendering (what the
               photographer sees with no adjustments): histograms, clipping
               in the output, tonal percentiles, colour and detail.

Nothing here decides an edit; `autoedit.decide` does that. Indicators such
as `lowKey` or `silhouetteCandidate` are heuristics with documented
thresholds, reported so a dark or high-contrast photo can be treated as
possibly intentional rather than "wrong". They do not identify people or
faces and infer nothing about anyone.
"""
from __future__ import annotations

import cv2
import numpy as np

from . import colour, pipeline
from .recipe import Recipe

ANALYSIS_VERSION = "pruview-analysis-1.0.0"
ANALYSIS_EDGE = 1024          # long edge the statistics are computed at

F = np.float32


def _pct(values: np.ndarray, qs) -> dict:
    v = np.percentile(values, qs)
    return {f"p{q:g}".replace(".", "_"): round(float(x), 4) for q, x in zip(qs, v)}


def lightness_of_rgb8(rgb: np.ndarray) -> np.ndarray:
    """CIE L*/100 of an 8-bit sRGB image (display-referred)."""
    lin = colour.srgb_decode(rgb.astype(F) / 255.0)
    return colour.lightness(colour.luminance(lin))


def _laplace_and_grad(gray8: np.ndarray):
    g = gray8.astype(np.float32)
    k = np.array([[1, -2, 1], [-2, 4, -2], [1, -2, 1]], dtype=np.float32)
    resp = np.abs(cv2.filter2D(g, -1, k, borderType=cv2.BORDER_REFLECT))[1:-1, 1:-1]
    grad = (cv2.Sobel(g, cv2.CV_32F, 1, 0) ** 2 + cv2.Sobel(g, cv2.CV_32F, 0, 1) ** 2)[1:-1, 1:-1]
    return resp, grad


def noise_sigma(gray8: np.ndarray, mask: np.ndarray | None = None, _pre=None) -> float:
    """Immerkær (1996) fast noise variance estimate, in 8-bit levels.
    The Laplacian-difference kernel cancels image structure to first order,
    so on smooth regions it measures noise. Edges inflate it slightly, so
    the 60% least-textured pixels are used (adaptive variant)."""
    resp, grad = _pre if _pre is not None else _laplace_and_grad(gray8)
    sel = grad <= np.percentile(grad, 60)
    if mask is not None:
        sel &= mask[1:-1, 1:-1]
    if sel.sum() < 500:
        return 0.0
    return float(np.sqrt(np.pi / 2.0) * resp[sel].mean() / 6.0)


def sharpness_index(gray8: np.ndarray) -> float:
    """Variance of the Laplacian at the analysis size, a standard focus /
    detail measure. Only comparable between images at the same size, and
    between a photo and its own edits — it is not an absolute quality score."""
    return float(cv2.Laplacian(gray8, cv2.CV_32F).var())


def high_frequency_energy(gray8: np.ndarray) -> float:
    """Mean absolute difference between the image and a 1.5 px Gaussian blur:
    rises with sharpening (and halos), falls with noise reduction."""
    g = gray8.astype(np.float32)
    return float(np.abs(g - cv2.GaussianBlur(g, (0, 0), 1.5)).mean())


def _lab_of(rgb8: np.ndarray) -> np.ndarray:
    lin = colour.srgb_decode(rgb8.astype(F) / 255.0)
    return colour.linear_to_oklab(np.clip(lin, 0, 1))


def neutral_cast(rgb8: np.ndarray, lab: np.ndarray | None = None) -> dict:
    """Colour-cast indicator (grey-world on near-neutral mid-tones): the
    mean OKLab a/b of pixels that are mid-tone and low-chroma. A real cast
    shifts those pixels together; strongly coloured objects are excluded.
    a > 0 magenta, a < 0 green; b > 0 warm/yellow, b < 0 cool/blue."""
    lab = _lab_of(rgb8) if lab is None else lab
    L, a, b = lab[..., 0], lab[..., 1], lab[..., 2]
    c = np.hypot(a, b)
    mask = (L > 0.35) & (L < 0.92) & (c < 0.08)
    frac = float(mask.mean())
    if mask.sum() < 200:
        return {"a": 0.0, "b": 0.0, "strength": 0.0, "neutralPixelsPct": round(frac * 100, 2), "reliable": False}
    ma, mb = float(a[mask].mean()), float(b[mask].mean())
    return {"a": round(ma, 4), "b": round(mb, 4), "strength": round(float(np.hypot(ma, mb)), 4),
            "neutralPixelsPct": round(frac * 100, 2), "reliable": frac >= 0.05}


def chroma_stats(rgb8: np.ndarray, lab: np.ndarray | None = None) -> dict:
    lab = _lab_of(rgb8) if lab is None else lab
    a, b = lab[..., 1], lab[..., 2]
    c = np.hypot(a, b)
    hue = (np.degrees(np.arctan2(b, a)) + 360.0) % 360.0
    # Chroma-weighted hue distribution in 12 sectors (colour distribution).
    sectors = np.bincount((hue // 30).astype(np.int64).ravel() % 12, weights=c.ravel(), minlength=12)
    total = float(sectors.sum()) or 1.0
    return {
        "meanChroma": round(float(c.mean()), 4),
        "p95Chroma": round(float(np.percentile(c, 95)), 4),
        "highChromaPct": round(float((c > 0.20).mean() * 100), 3),
        "hueDistribution": [round(float(s / total), 4) for s in sectors],
    }


def rendered_stats(rgb8: np.ndarray) -> dict:
    """Everything measured on an 8-bit rendering (used for the baseline and,
    by the quality validator, for the edited result)."""
    from .interactive import histogram

    lin = colour.srgb_decode(rgb8.astype(F) / 255.0)
    lp = colour.lightness(colour.luminance(lin))
    lab = colour.linear_to_oklab(np.clip(lin, 0, 1))
    del lin
    h, w = lp.shape
    cy, cx = h // 2, w // 2
    centre = lp[cy - int(h * 0.3): cy + int(h * 0.3), cx - int(w * 0.3): cx + int(w * 0.3)]
    border = np.concatenate([lp[: int(h * 0.15)].ravel(), lp[-int(h * 0.15):].ravel(),
                             lp[:, : int(w * 0.15)].ravel(), lp[:, -int(w * 0.15):].ravel()])
    gray = cv2.cvtColor(rgb8, cv2.COLOR_RGB2GRAY)
    pre = _laplace_and_grad(gray)
    hist = histogram(rgb8)
    per_channel_hi = {ch: round(float((rgb8[..., i] == 255).mean() * 100), 3) for i, ch in enumerate("rgb")}
    dark_channel = cv2.erode(rgb8.min(axis=2), np.ones((15, 15), np.uint8))
    return {
        "width": int(w), "height": int(h),
        "histogram": {k: hist[k] for k in ("r", "g", "b", "luminance")},
        "clipping": {**hist["clipping"], "perChannelHighlightsPct": per_channel_hi},
        "lightness": {"mean": round(float(lp.mean()), 4), **_pct(lp, (1, 5, 10, 25, 50, 75, 90, 95, 99)),
                      "centreMedian": round(float(np.median(centre)), 4), "borderMedian": round(float(np.median(border)), 4),
                      "darkPct": round(float((lp < 0.15).mean() * 100), 2), "brightPct": round(float((lp > 0.85).mean() * 100), 2)},
        "contrast": {"rms": round(float(lp.std()), 4),
                     "spread5to95": round(float(np.percentile(lp, 95) - np.percentile(lp, 5)), 4)},
        "colour": {**chroma_stats(rgb8, lab), "cast": neutral_cast(rgb8, lab)},
        "detail": {"noiseSigma": round(noise_sigma(gray, _pre=pre), 3),
                   "shadowNoiseSigma": round(noise_sigma(gray, lp < 0.35, _pre=pre), 3),
                   "sharpness": round(sharpness_index(gray), 2),
                   "highFrequency": round(high_frequency_energy(gray), 3)},
        "hazeIndex": round(float(np.median(dark_channel)) / 255.0, 4),
    }


def indicators(r: dict, sensor: dict) -> dict:
    """Heuristic style indicators (documented thresholds; uncertain by nature)."""
    L = r["lightness"]
    low_key = L["p50"] < 0.30 and L["p95"] > 0.55
    high_key = L["p50"] > 0.70 and L["p5"] > 0.30
    backlit = (L["borderMedian"] - L["centreMedian"]) > 0.15 and L["brightPct"] > 5
    silhouette = L["darkPct"] > 25 and L["brightPct"] > 15 and r["contrast"]["spread5to95"] > 0.7
    hazy = r["hazeIndex"] > 0.25 and r["contrast"]["rms"] < 0.16
    under = L["p50"] < 0.30 and L["p99"] < 0.80 and not silhouette
    over = L["p50"] > 0.75 and r["clipping"]["highlightsPct"] > 2
    return {
        "lowKey": bool(low_key), "highKey": bool(high_key), "backlit": bool(backlit),
        "silhouetteCandidate": bool(silhouette), "hazy": bool(hazy),
        "possiblyUnderexposed": bool(under), "possiblyOverexposed": bool(over),
        "highlightsRecoverable": bool(sensor.get("aboveWhitePct", 0) > 0.2 and (sensor.get("sensorClippedPct") or 0) < 0.5),
        "sensorClipping": bool((sensor.get("sensorClippedPct") or 0) >= 0.5),
    }


def analyse(lin: np.ndarray, info: dict, kind: str, meta: dict | None = None) -> tuple[dict, np.ndarray]:
    """lin: the as-shot linear intermediate (any size; resized here to
    ANALYSIS_EDGE). Returns (analysis dict, baseline 8-bit rendering at
    ANALYSIS_EDGE) — the rendering is reused for the AI analysis preview."""
    from .source import _resize

    small = _resize(lin, ANALYSIS_EDGE) if max(lin.shape[:2]) > ANALYSIS_EDGE else lin
    base8, _ = pipeline.render(small, Recipe())
    r = rendered_stats(base8)

    y = colour.luminance(small)
    yp = np.maximum(y, 1e-6)
    sensor = {
        "kind": kind,
        "sensorClippedPct": info.get("sensorClippedPct"),
        # scene values above the baseline white point: clipped in the baseline
        # rendering, but present in the engine's unclipped intermediate.
        "aboveWhitePct": round(float((y > 1.0).mean() * 100), 3),
        "p99_5Luminance": round(float(np.percentile(y, 99.5)), 4),
        "dynamicRangeEv": round(float(np.log2(np.percentile(yp, 99.5) / max(np.percentile(yp, 1), 1e-4))), 2),
        "baselineGain": info.get("baselineGain"),
        "asShot": info.get("asShot"),
        "wbMethodAvailable": bool(info.get("camMatrix")) or kind == "raster",
    }
    m = meta or {}
    camera = {k: m.get(k) for k in ("cameraMake", "cameraModel", "camera", "lens", "iso", "aperture", "shutterSeconds",
                                    "shutterText", "focalLengthMm", "orientation", "width", "height") if m.get(k) is not None}
    orientation = "landscape" if r["width"] > r["height"] * 1.05 else "portrait" if r["height"] > r["width"] * 1.05 else "square"
    return {
        "version": ANALYSIS_VERSION,
        "analysisEdge": ANALYSIS_EDGE,
        "orientation": orientation,
        "camera": camera,
        "sensor": sensor,
        "rendered": r,
        "indicators": indicators(r, sensor),
    }, base8


def compact_for_ai(analysis: dict) -> dict:
    """The few measurements an AI model is given alongside the preview: no
    identifiers, no filenames, no camera serials, no GPS, no capture time."""
    r, s, cam = analysis["rendered"], analysis["sensor"], analysis.get("camera", {})
    return {
        "format": s["kind"],
        "iso": cam.get("iso"), "aperture": cam.get("aperture"), "shutterSeconds": cam.get("shutterSeconds"),
        "asShotWhiteBalanceK": (s.get("asShot") or {}).get("temperature"),
        "lightnessPercentiles": {k: r["lightness"][k] for k in ("p1", "p5", "p50", "p95", "p99")},
        "outputClippingPct": {"highlights": r["clipping"]["highlightsPct"], "shadows": r["clipping"]["shadowsPct"]},
        "sensorClippedPct": s.get("sensorClippedPct"),
        "recoverableHighlightsPct": s.get("aboveWhitePct"),
        "contrastRms": r["contrast"]["rms"],
        "meanChroma": r["colour"]["meanChroma"],
        "neutralCast": {k: r["colour"]["cast"][k] for k in ("a", "b", "reliable")},
        "noiseSigma8bit": r["detail"]["noiseSigma"],
        "indicators": analysis["indicators"],
    }
