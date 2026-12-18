"""Phase 7 Auto Edit: analysis statistics, decision engine, limits, quality
validation, bounded correction, processor jobs on genuine RAW files."""
import base64
import dataclasses
import hashlib
import io
import json
import os
import time

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app import errors, processing, security
from app.editing import analysis, autoedit, colour
from app.editing.recipe import Recipe
from conftest import BUCKET, RAW_FILES, fixture_path, needs_fixtures

HERE = os.path.dirname(__file__)
MODES = json.load(open(os.path.join(HERE, "auto_modes.json")))     # dumped from backend/src/lib/editor/autoedit.js
NATURAL, CORRECTION = MODES["natural"], MODES["correction"]


@pytest.fixture
def asettings(settings, tmp_path):
    return dataclasses.replace(settings, cache_dir=str(tmp_path / "cache"), cache_max_bytes=1024 * 1024 * 1024)


def sha(s3, key):
    return hashlib.sha256(s3.get_object(Bucket=BUCKET, Key=key)["Body"].read()).hexdigest()


def keys(s3):
    return sorted(o["Key"] for o in s3.list_objects_v2(Bucket=BUCKET).get("Contents", []))


def lin_from_rgb8(rgb):
    return colour.srgb_decode(rgb.astype(np.float32) / 255.0)


def scene(seed=0, h=600, w=900, level=0.45, spread=0.25):
    """A textured synthetic scene: smooth gradients plus blocks (linear)."""
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    base = level + spread * (np.sin(xx / 70) * np.cos(yy / 50))
    img = np.repeat(base[..., None], 3, axis=2)
    for _ in range(25):
        y0, x0 = rng.integers(0, h - 60), rng.integers(0, w - 60)
        img[y0:y0 + 60, x0:x0 + 60] *= rng.uniform(0.6, 1.4, 3)
    return np.clip(img, 0.002, 1.5).astype(np.float32)


def decide_on(lin, mode=NATURAL, assessment=None, info=None, kind="raster"):
    info = info or {"kind": kind}
    an, _ = analysis.analyse(lin, info, kind, {})
    return an, autoedit.decide(an, lin, info, kind, mode, assessment)


# ── statistics ─────────────────────────────────────────────────────────

def test_noise_estimate_tracks_known_noise():
    rng = np.random.default_rng(3)
    flat = np.full((512, 512), 128.0)
    for sigma in (2.0, 5.0, 10.0):
        g = np.clip(flat + rng.normal(0, sigma, flat.shape), 0, 255).astype(np.uint8)
        est = analysis.noise_sigma(g)
        assert abs(est - sigma) / sigma < 0.2, (sigma, est)


def test_rendered_stats_histograms_clipping_and_cast():
    rgb = np.full((200, 300, 3), 128, np.uint8)
    rgb[:20] = 255                     # 10% clipped highlights
    rgb[20:30] = 0                     # 5% crushed shadows
    s = analysis.rendered_stats(rgb)
    assert s["clipping"]["highlightsPct"] == pytest.approx(10.0) and s["clipping"]["shadowsPct"] == pytest.approx(5.0)
    assert sum(s["histogram"]["luminance"]) == 200 * 300 and len(s["histogram"]["r"]) == 256
    assert s["colour"]["cast"]["strength"] < 0.002                       # grey = no cast
    warm = np.full((200, 300, 3), (150, 128, 100), np.uint8)
    c = analysis.rendered_stats(warm)["colour"]["cast"]
    assert c["b"] > 0.02 and c["reliable"]                              # yellow/warm → +b


def test_sensor_and_rendered_measurements_are_separate():
    lin = scene(1, level=0.6, spread=0.5)
    lin[:60] = 1.8                                                      # above display white (recoverable headroom)
    an, base8 = analysis.analyse(lin, {"kind": "raw", "sensorClippedPct": 0.0}, "raw", {"iso": 400})
    assert an["sensor"]["aboveWhitePct"] > 5 and an["sensor"]["sensorClippedPct"] == 0.0
    assert an["rendered"]["clipping"]["highlightsPct"] > 5               # but clipped in the baseline output
    assert an["indicators"]["highlightsRecoverable"] and not an["indicators"]["sensorClipping"]
    assert base8.dtype == np.uint8 and max(base8.shape[:2]) <= analysis.ANALYSIS_EDGE
    ai = analysis.compact_for_ai(an)
    assert set(ai) >= {"lightnessPercentiles", "outputClippingPct", "sensorClippedPct"} and "camera" not in ai


# ── decision engine ────────────────────────────────────────────────────

def test_underexposed_photo_is_brightened_within_limits():
    an, d = decide_on(scene(2, level=0.05, spread=0.03))
    assert d.params["light"]["exposure"] > 0.3
    lo, hi = NATURAL["limits"]["light"]["exposure"]
    assert lo <= d.params["light"]["exposure"] <= hi
    assert any(x["parameter"] == "exposure" and "never from the average alone" in x["reason"] for x in d.decisions)
    assert autoedit.check_limits(Recipe.model_validate(d.params).model_dump(mode="json"), NATURAL["limits"]) == []


def test_correction_only_is_more_conservative_than_natural():
    lin = scene(4, level=0.05, spread=0.03)
    _, n = decide_on(lin, NATURAL)
    _, c = decide_on(lin, CORRECTION)
    assert 0 < c.params["light"]["exposure"] < n.params["light"]["exposure"]
    assert c.params["color"]["vibrance"] <= 0 and c.params["presence"]["clarity"] == 0


def test_silhouette_is_not_lifted():
    h, w = 600, 900
    lin = np.full((h, w, 3), 2.5, np.float32)                          # bright sky behind
    lin[200:, 250:650] = 0.002                                          # dark subject
    lin[450:] = 0.003
    an, d = decide_on(lin)
    assert an["indicators"]["silhouetteCandidate"]
    assert d.params["light"]["exposure"] <= 0 and d.params["light"]["shadows"] == 0
    assert d.needs_review and any("silhouette" in w.lower() for w in d.warnings)


def test_ai_silhouette_flag_blocks_ai_brightening():
    lin = scene(5, level=0.12, spread=0.05)
    ai = {"style": {"silhouette": True, "lowKey": True, "highKey": False, "warmLightingIntentional": None},
          "lighting": {"primary": "daylight", "backlit": True}, "peoplePresent": True,
          "adjustments": {"exposure": 1.2, "shadows": 60, "contrast": 0, "highlights": 0, "whites": 0, "blacks": 0,
                          "vibrance": 0, "saturation": 0, "texture": 30, "clarity": 30, "dehaze": 0},
          "confidence": 0.8, "manualReviewRecommended": False}
    _, d = decide_on(lin, assessment=ai)
    assert d.params["light"]["exposure"] <= 0 and d.params["light"]["shadows"] == 0
    assert d.params["presence"]["texture"] == 0 and d.params["presence"]["clarity"] == 0   # people present → no local contrast


def test_ai_numbers_are_blended_bounded_and_disagreement_flagged():
    lin = scene(6, level=0.4, spread=0.2)
    _, det = decide_on(lin)
    adj = {k: 0 for k in autoedit.AI_NUMERIC}
    adj["contrast"] = 100                                               # wildly out of the automatic limit
    ai = {"style": {}, "lighting": {"primary": "daylight"}, "peoplePresent": False, "adjustments": adj, "confidence": 0.9,
          "manualReviewRecommended": False}
    _, d = decide_on(lin, assessment=ai)
    lo, hi = NATURAL["limits"]["light"]["contrast"]
    assert d.params["light"]["contrast"] <= hi
    assert d.params["light"]["contrast"] - det.params["light"]["contrast"] <= autoedit.AI_MAX_DEVIATION["contrast"]
    assert any(x["source"] == "ai+measurement" for x in d.decisions)


def test_warm_cast_raster_gets_partial_white_balance_correction():
    rgb = np.clip(np.stack([scene(7)[..., 0] * 1.25, scene(7)[..., 1], scene(7)[..., 2] * 0.75], -1), 0, 1)
    lin = rgb.astype(np.float32)
    an, d = decide_on(lin)
    cast0 = an["rendered"]["colour"]["cast"]
    assert cast0["b"] > 0.02
    wb = d.params["whiteBalance"]
    assert wb["mode"] == "custom" and wb["temperature"] < 6504          # cooled down, not fully
    rec = Recipe.model_validate(d.params)
    from app.editing import interactive
    out = interactive.approximate_wb(lin, {}, Recipe().whiteBalance, rec.whiteBalance, "raster")
    a, b, _ = autoedit._cast_linear(out)
    assert 0 < b < cast0["b"] and b > cast0["b"] * 0.15                 # reduced, warmth partly kept


def test_mixed_lighting_requests_review():
    rgb = np.clip(np.stack([scene(8)[..., 0] * 1.3, scene(8)[..., 1], scene(8)[..., 2] * 0.7], -1), 0, 1).astype(np.float32)
    ai = {"style": {}, "lighting": {"primary": "mixed"}, "peoplePresent": None, "adjustments": {}, "confidence": 0.7,
          "manualReviewRecommended": False}
    _, d = decide_on(rgb, assessment=ai)
    assert d.needs_review and any("Mixed lighting" in r for r in d.review_reasons)


def test_check_limits_rejects_out_of_limit_and_curves():
    p = Recipe.model_validate({"light": {"exposure": 3.0}, "toneCurve": {"master": [[0, 0], [0.5, 0.6], [1, 1]]}}).model_dump(mode="json")
    errs = autoedit.check_limits(p, NATURAL["limits"])
    assert any("exposure" in e for e in errs) and any("toneCurve" in e for e in errs)


# ── quality validation and correction ─────────────────────────────────

def test_quality_flags_clipping_saturation_and_recipe_mismatch():
    base = (np.clip(scene(9), 0, 1) ** (1 / 2.2) * 230).astype(np.uint8)
    blown = base.copy()
    blown[:150] = 255
    q = autoedit.quality_check(base, blown, requested={}, applied={})
    assert "highlight_clipping" in q["issues"] and q["checks"][0]["id"] == "dimensions"
    q2 = autoedit.quality_check(base, base, requested={"light": {"exposure": 0.5}}, applied={})
    assert "recipe_match" in q2["issues"]
    q3 = autoedit.quality_check(base, base[:, :-1], requested={}, applied={})
    assert q3["issues"] == ["dimensions"]
    ok = autoedit.quality_check(base, base, requested={}, applied={})
    assert ok["ok"], ok["issues"]


def test_single_corrective_pass_reduces_offending_adjustments():
    p = Recipe.model_validate({"light": {"exposure": 1.2, "whites": 10, "blacks": -10}, "color": {"vibrance": 15},
                               "detail": {"luminanceNoiseReduction": 40}}).model_dump(mode="json")
    out, changes = autoedit.correct(p, ["highlight_clipping", "shadow_clipping", "saturation", "detail_loss"], NATURAL["limits"])
    assert out["light"]["exposure"] == 0.6 and out["light"]["whites"] == 0 and out["light"]["highlights"] <= -30
    assert out["light"]["blacks"] == 0 and out["color"]["vibrance"] == 0 and out["detail"]["luminanceNoiseReduction"] == 20
    assert changes and autoedit.check_limits(out, NATURAL["limits"]) == []


# ── processor jobs (genuine RAW) ───────────────────────────────────────

def _upload(s3, name, stem):
    ext = name.rsplit(".", 1)[1].lower()
    key = f"7/42/originals/{stem}.{ext}"
    with open(fixture_path(name), "rb") as f:
        s3.put_object(Bucket=BUCKET, Key=key, Body=f.read())
    return key, ext


AUTO_KEY = "7/42/edited-previews/9/auto-00000000-0000-4000-8000-000000000001.jpg"


@needs_fixtures
def test_analyse_and_propose_on_raw_writes_only_the_suggestion(asettings, s3):
    name = "nikon_d750.NEF" if "nikon_d750.NEF" in RAW_FILES else RAW_FILES[0]
    key, ext = _upload(s3, name, "auto-src")
    before_keys, before_sha = keys(s3), sha(s3, key)

    a = processing.run_isolated("auto_analyse", {"job_id": "auto-an-0001", "source_key": key, "extension": ext,
                                                 "metadata": {"iso": 400, "cameraModel": "Test"}, "include_preview": True}, asettings)
    assert a["sourceSha256"] == before_sha and a["analysis"]["version"] == analysis.ANALYSIS_VERSION
    jpg = base64.b64decode(a["aiPreview"]["data"])
    im = Image.open(io.BytesIO(jpg))
    assert max(im.size) <= 1024 and not im.getexif() and "icc_profile" not in im.info and b"GPS" not in jpg
    assert keys(s3) == before_keys                                                # analysis writes nothing

    p = processing.run_isolated("auto_propose", {"job_id": "auto-pr-0001", "source_key": key, "extension": ext, "output_key": AUTO_KEY,
                                                 "mode": NATURAL, "analysis": a["analysis"], "assessment": None}, asettings)
    assert autoedit.check_limits(p["recipe"], NATURAL["limits"]) == []
    assert p["quality"]["checks"] and p["preview"]["key"] == AUTO_KEY and p["decisionVersion"] == autoedit.DECISION_VERSION
    assert keys(s3) == sorted(before_keys + [AUTO_KEY]) and sha(s3, key) == before_sha     # original intact
    assert len(p["quality"]["passes"]) <= 2                                       # at most one corrective pass
    assert p["metrics"]["linearCache"] == "hit"                                   # analysis warmed the cache


@needs_fixtures
@pytest.mark.parametrize("name", RAW_FILES or ["none"])
def test_every_raw_fixture_gets_a_valid_bounded_suggestion(asettings, s3, name):
    stem = "auto-" + hashlib.md5(name.encode()).hexdigest()[:8]
    key, ext = _upload(s3, name, stem)
    a = processing.run_isolated("auto_analyse", {"job_id": "auto-an-" + stem[5:], "source_key": key, "extension": ext}, asettings)
    for mode in (NATURAL, CORRECTION):
        out_key = f"7/42/edited-previews/9/auto-00000000-0000-4000-8000-{int(time.time() * 1e6) % 10**12:012d}.jpg"
        p = processing.run_isolated("auto_propose", {"job_id": "auto-pr-" + stem[5:], "source_key": key, "extension": ext,
                                                     "output_key": out_key, "mode": mode, "analysis": a["analysis"]}, asettings)
        assert autoedit.check_limits(p["recipe"], mode["limits"]) == []
        hard = {"dimensions", "recipe_match", "output_integrity"}
        assert not hard & set(p["quality"]["issues"])
        assert (not p["quality"]["issues"]) or p["needsReview"]                   # leftover concerns → manual review


def test_auto_endpoint_validation(asettings, monkeypatch):
    from app import main
    monkeypatch.setattr(main, "_settings", asettings)
    client = TestClient(main.app)

    def post(path, body):
        raw = json.dumps(body).encode()
        ts = str(int(time.time()))
        return client.post(path, content=raw, headers={"content-type": "application/json", "x-pruview-timestamp": ts,
                                                       "x-pruview-signature": security.sign("test-secret", ts, raw)})

    an = {"version": analysis.ANALYSIS_VERSION}
    base = {"jobId": "auto-bad-0001", "sourceKey": "7/42/originals/a.nef", "extension": "nef", "outputKey": AUTO_KEY, "mode": NATURAL, "analysis": an}
    assert post("/v1/auto/propose", {**base, "analysis": {"version": "old"}}).status_code == 400
    r = post("/v1/auto/propose", {**base, "outputKey": "7/42/originals/x.jpg"})
    assert r.json()["error"]["code"] == "INVALID_REQUEST"                         # can never write over originals
    r = post("/v1/auto/propose", {**base, "outputKey": "8/42/edited-previews/9/auto-00000000-0000-4000-8000-000000000001.jpg"})
    assert r.json()["error"]["code"] == "INVALID_REQUEST"                         # other studio
    assert post("/v1/auto/analyse", {"jobId": "auto-bad-0002", "sourceKey": "7/42/previews/a.jpg", "extension": "jpg"}).json()["error"]["code"] == "INVALID_REQUEST"
    assert client.post("/v1/auto/analyse", content=b"{}", headers={"content-type": "application/json"}).status_code == 401
