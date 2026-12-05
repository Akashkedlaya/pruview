"""Editing engine on genuine camera RAW files + the edit job end to end."""
import hashlib
import json
import os
import shutil
import subprocess
import time

import numpy as np
import pytest
import rawpy
from fastapi.testclient import TestClient
from PIL import Image

from app import decode, errors, processing, security, storage
from app.editing import pipeline, source, whitebalance
from app.editing.recipe import Recipe, WhiteBalance
from conftest import BUCKET, RAW_FILES, fixture_path, jpeg_bytes, needs_fixtures

NEUTRAL_MEAN_TOL, NEUTRAL_P99_TOL = 0.5, 2.0      # 8-bit levels, before JPEG encoding


def baseline_pixels(path):
    img, _ = decode.decode_raw(path, True, 200_000_000)
    im = Image.fromarray(img)
    im.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
    return np.asarray(im, dtype=np.float32)


def edit_pixels(path, recipe=Recipe()):
    src = source.load_raw(path, recipe.whiteBalance, True, 200_000_000, 2048)
    out, _ = pipeline.render(src.linear, recipe)
    return out, src


@needs_fixtures
@pytest.mark.parametrize("name", RAW_FILES)
def test_neutral_recipe_matches_phase3_baseline(name):
    base = baseline_pixels(fixture_path(name))
    out, _ = edit_pixels(fixture_path(name))
    assert out.shape == base.shape
    d = np.abs(out.astype(np.float32) - base)
    assert d.mean() <= NEUTRAL_MEAN_TOL and np.percentile(d, 99) <= NEUTRAL_P99_TOL, (d.mean(), np.percentile(d, 99))


@needs_fixtures
@pytest.mark.parametrize("name", RAW_FILES)
def test_d65_multipliers_from_camera_matrix_match_camera_daylight(name):
    with rawpy.imread(fixture_path(name)) as raw:
        m = whitebalance.camera_matrix(raw)
        day = np.array(raw.daylight_whitebalance[:3], dtype=float)
    assert m is not None
    from app.editing import colour
    mul = 1.0 / (m @ colour.D65_XYZ)
    mul /= mul[1]
    day /= day[1]
    # DNG carries two calibration matrices (e.g. illuminant A and D65); LibRaw
    # exposes one, so DNG white balance is less exact (documented limitation).
    tol = 0.07 if name.lower().endswith(".dng") else 0.04
    assert np.allclose(mul[[0, 2]], day[[0, 2]], rtol=tol), (mul, day)


@needs_fixtures
def test_custom_wb_at_estimated_as_shot_reproduces_as_shot():
    name = "nikon_d750.NEF" if "nikon_d750.NEF" in RAW_FILES else RAW_FILES[0]
    as_shot, src = edit_pixels(fixture_path(name))
    est = src.info["asShot"]
    custom, _ = edit_pixels(fixture_path(name), Recipe.model_validate(
        {"whiteBalance": {"mode": "custom", "temperature": est["temperature"], "tint": est["tint"]}}))
    assert np.abs(custom.astype(float) - as_shot).mean() < 2.0


@needs_fixtures
def test_temperature_moves_colour_the_right_way():
    name = "canon_eosr.CR3" if "canon_eosr.CR3" in RAW_FILES else RAW_FILES[0]
    ratio = lambda img: img[..., 2].mean() / img[..., 0].mean()
    neutral, src = edit_pixels(fixture_path(name))
    t = src.info["asShot"]["temperature"]
    cooler, _ = edit_pixels(fixture_path(name), Recipe.model_validate({"whiteBalance": {"mode": "custom", "temperature": max(2000, t - 1500)}}))
    warmer, _ = edit_pixels(fixture_path(name), Recipe.model_validate({"whiteBalance": {"mode": "custom", "temperature": min(12000, t + 2500)}}))
    assert ratio(cooler) > ratio(neutral) > ratio(warmer)


@needs_fixtures
def test_negative_exposure_recovers_real_highlight_detail():
    name = "sony_a7m3.ARW"
    if name not in RAW_FILES:
        name = RAW_FILES[0]
    neutral, _ = edit_pixels(fixture_path(name))
    darker, _ = edit_pixels(fixture_path(name), Recipe.model_validate({"light": {"exposure": -1.0}}))
    clipped = (neutral.max(axis=2) == 255)
    if clipped.mean() < 0.001:
        pytest.skip("no clipped highlights in this fixture")
    recovered = darker[clipped].astype(float)
    assert (recovered.max(axis=1) < 255).mean() > 0.3, "pixels clipped in the baseline now hold values"
    assert recovered.std() > 2.0, "and they carry detail (not a flat grey)"


@needs_fixtures
def test_orientation_and_aspect_ratio_preserved(tmp_path):
    copy = tmp_path / "portrait.CR2"
    shutil.copy(fixture_path("canon_6d.CR2" if "canon_6d.CR2" in RAW_FILES else RAW_FILES[0]), copy)
    subprocess.run(["exiftool", "-q", "-overwrite_original", "-Orientation#=6", str(copy)], check=True)
    out, src = edit_pixels(str(copy), Recipe.model_validate({"light": {"exposure": 0.5, "contrast": 30}}))
    base = baseline_pixels(str(copy))
    assert out.shape[0] > out.shape[1] and out.shape == base.shape


@needs_fixtures
def test_rendering_is_deterministic():
    r = Recipe.model_validate({"light": {"exposure": 0.3, "shadows": 40, "contrast": 20}, "color": {"vibrance": 25},
                               "presence": {"clarity": 20, "dehaze": 10}, "detail": {"sharpness": 40, "luminanceNoiseReduction": 20}})
    a, _ = edit_pixels(fixture_path(RAW_FILES[0]), r)
    b, _ = edit_pixels(fixture_path(RAW_FILES[0]), r)
    assert np.array_equal(a, b)


def test_corrupted_raw_is_reported(tmp_path):
    p = tmp_path / "x.nef"
    p.write_bytes(b"II*\x00" + os.urandom(100_000))
    with pytest.raises(errors.ProcessingError) as e:
        source.load_raw(str(p), WhiteBalance(), True, 10**9, 2048)
    assert e.value.code in (errors.CORRUPTED_FILE, errors.UNSUPPORTED_FORMAT)


def test_raster_without_metadata_edits_fine(tmp_path):
    p = tmp_path / "plain.png"
    Image.new("RGB", (300, 200), (120, 100, 90)).save(p)
    src = source.load_raster(str(p), WhiteBalance(mode="custom", temperature=4000), 10**8, 2048)
    out, _ = pipeline.render(src.linear, Recipe.model_validate({"light": {"exposure": 0.5}}))
    assert out.shape == (200, 300, 3) and src.info["wbMethod"] == "raster_adaptation"


@pytest.mark.parametrize("src,dst", [
    ("7/42/originals/a.cr3", "7/42/edited-previews/5/v1.jpg"),
])
def test_valid_edit_keys(src, dst):
    storage.validate_edit_keys(src, dst)


@pytest.mark.parametrize("src,dst", [
    ("7/42/originals/a.cr3", "7/42/previews/a.jpg"),                 # baseline previews are off limits
    ("7/42/originals/a.cr3", "7/42/originals/a.jpg"),
    ("7/42/originals/a.cr3", "7/43/edited-previews/5/v1.jpg"),       # other project
    ("7/42/references/r.jpg", "7/42/edited-previews/5/v1.jpg"),      # references aren't edited
    ("7/42/originals/a.cr3", "7/42/edited-previews/5/../v1.jpg"),
])
def test_invalid_edit_keys(src, dst):
    with pytest.raises(errors.ProcessingError):
        storage.validate_edit_keys(src, dst)


# ── edit job end to end (S3) ──────────────────────────────────────────

def sha(s3, key):
    return hashlib.sha256(s3.get_object(Bucket=BUCKET, Key=key)["Body"].read()).hexdigest()


@needs_fixtures
def test_edit_job_writes_only_the_edited_preview(settings, s3):
    name = "canon_eosr.CR3" if "canon_eosr.CR3" in RAW_FILES else RAW_FILES[0]
    ext = name.rsplit(".", 1)[1].lower()
    orig, base, out_key = f"7/42/originals/edit-src.{ext}", "7/42/previews/9-aaaa-1.jpg", "7/42/edited-previews/9/v3.jpg"
    with open(fixture_path(name), "rb") as f:
        s3.put_object(Bucket=BUCKET, Key=orig, Body=f.read())
    s3.put_object(Bucket=BUCKET, Key=base, Body=jpeg_bytes())
    before_orig, before_base = sha(s3, orig), sha(s3, base)
    recipe = Recipe.model_validate({"light": {"exposure": 0.5, "shadows": 30}, "color": {"vibrance": 20}}).model_dump(mode="json")
    result = processing.run_isolated("edit", {"job_id": "edit-job-1", "source_key": orig, "output_key": out_key, "extension": ext, "recipe": recipe}, settings)
    assert result["output"]["key"] == out_key and max(result["output"]["width"], result["output"]["height"]) == 2048
    assert result["engineVersion"].startswith("pruview-edit-1.")
    assert sha(s3, orig) == before_orig and sha(s3, base) == before_base
    assert s3.head_object(Bucket=BUCKET, Key=out_key)["ContentType"] == "image/jpeg"
    for k in ("decodeMs", "editMs", "encodeMs", "uploadMs", "totalMs", "peakRssMb", "cpuMs", "stages"):
        assert k in result["metrics"], k
    assert not os.listdir(settings.tmp_dir)


def test_edit_endpoint_rejects_invalid_recipes(settings, monkeypatch):
    from app import main
    monkeypatch.setattr(main, "_settings", settings)
    client = TestClient(main.app)
    body = json.dumps({"jobId": "edit-bad-1", "sourceKey": "7/42/originals/a.cr3", "outputKey": "7/42/edited-previews/1/v1.jpg",
                       "extension": "cr3", "recipe": {"light": {"exposure": 9}}}).encode()
    ts = str(int(time.time()))
    r = client.post("/v1/jobs/photo-edit", content=body, headers={"content-type": "application/json", "x-pruview-timestamp": ts,
                                                                  "x-pruview-signature": security.sign("test-secret", ts, body)})
    assert r.status_code == 400 and r.json()["error"]["code"] == "INVALID_RECIPE"
    assert "exposure" in r.json()["error"]["message"]
    assert client.post("/v1/jobs/photo-edit", content=body, headers={"content-type": "application/json"}).status_code == 401
