"""Phase 5: full-resolution rendering, output encoding/validation, EXIF,
checksummed upload and the render job end to end."""
import base64
import hashlib
import io
import json
import os
import shutil
import subprocess
import time

import numpy as np
import pytest
import rawpy
from fastapi.testclient import TestClient
from PIL import Image, ImageCms, JpegImagePlugin

from app import errors, metadata, processing, security, storage
from app.editing import filters, fullres, output, pipeline, source
from app.editing.recipe import Recipe
from conftest import BUCKET, RAW_FILES, fixture_path, jpeg_bytes, needs_fixtures

TYPICAL = {"light": {"exposure": 0.3, "contrast": 15, "highlights": -40, "shadows": 35}, "color": {"vibrance": 25},
           "presence": {"clarity": 15, "dehaze": 10, "texture": 10},
           "detail": {"sharpness": 30, "luminanceNoiseReduction": 25, "colorNoiseReduction": 40}}
rng = np.random.default_rng(7)


def synthetic(h, w):
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    base = 0.25 + 0.2 * np.sin(xx / 37) * np.cos(yy / 53) + 0.05 * rng.standard_normal((h, w)).astype(np.float32)
    img = np.stack([base * 1.1, base, base * 0.8], axis=-1)
    img[:, w // 3: w // 3 + 40] = 1.4                       # a bright bar (edges + above-white data)
    return np.clip(img, 0, None).astype(np.float32)


# ── tiling ─────────────────────────────────────────────────────────────

def test_tiles_cover_the_frame_exactly_once():
    cover = np.zeros((1000, 1700), dtype=int)
    for (y0, y1, x0, x1), (ey0, ey1, ex0, ex1) in fullres._tiles(1000, 1700, 384, 50):
        cover[y0:y1, x0:x1] += 1
        assert ey0 <= y0 and ey1 >= y1 and ex0 <= x0 and ex1 >= x1
    assert (cover == 1).all()


def test_tiled_render_equals_whole_frame_render_for_local_operations():
    """Small-radius operations (NR, texture, sharpening, tone, colour, curves)
    must give the same pixels tiled or whole: the halo covers their reach."""
    lin = synthetic(1100, 1600)
    r = Recipe.model_validate({"light": {"exposure": 0.4, "contrast": 30, "whites": 20, "blacks": -10}, "color": {"vibrance": 40},
                               "presence": {"texture": 50}, "detail": {"sharpness": 60, "luminanceNoiseReduction": 50, "colorNoiseReduction": 60},
                               "toneCurve": {"master": [[0, 0], [0.5, 0.55], [1, 1]]}})
    token = filters.REFERENCE_LONG_EDGE.set(1600)
    try:
        whole, _ = pipeline.render(lin, r)
    finally:
        filters.REFERENCE_LONG_EDGE.reset(token)
    tiled, info = fullres.render_tiled(lambda y0, y1, x0, x1: lin[y0:y1, x0:x1], 1100, 1600, r, core=300)
    d = np.abs(tiled.astype(int) - whole.astype(int))
    assert info["tiles"] == 24
    assert d.max() <= 1, f"max diff {d.max()}"


def test_resample_map_is_aligned():
    """A linear ramp must resample to exactly the bilinear value at each
    full-res pixel centre ((y+0.5)·s − 0.5), and tiles must match the whole."""
    low = (5 * np.arange(4)[:, None] + np.arange(5)[None, :]).astype(np.float32)   # f(i, j) = 5i + j
    full = fullres.resample_map(low, 40, 50, 0, 40, 0, 50)
    assert full.shape == (40, 50)
    yy, xx = np.mgrid[0:40, 0:50]
    ly, lx = (yy + 0.5) * 0.1 - 0.5, (xx + 0.5) * 0.1 - 0.5
    inside = (ly >= 0) & (ly <= 3) & (lx >= 0) & (lx <= 4)
    assert np.allclose(full[inside], (5 * ly + lx)[inside], atol=1e-3)
    part = fullres.resample_map(low, 40, 50, 10, 20, 20, 30)
    assert np.allclose(part, full[10:20, 20:30])


def test_halo_only_covers_full_resolution_operations():
    assert fullres.required_halo(Recipe(), 6000) < 30
    assert fullres.required_halo(Recipe.model_validate({"presence": {"clarity": 100}, "light": {"shadows": 100}}), 6000) < 30
    assert 50 < fullres.required_halo(Recipe.model_validate({"detail": {"colorNoiseReduction": 100}}), 6000) < 120


# ── genuine RAW at full resolution ─────────────────────────────────────

def _full(path, recipe=TYPICAL):
    r = Recipe.model_validate(recipe)
    tm = {}
    rgb, info = fullres.render_full(path, path.rsplit(".", 1)[1].lower(), r, max_pixels=200_000_000, preview_edge=2048, tile_core=1024, timings=tm)
    return rgb, info, tm


@needs_fixtures
@pytest.mark.parametrize("name", ["nikon_d750.NEF", "canon_eosr.CR3"])
def test_full_resolution_matches_sensor_size_and_preview_look(name):
    if name not in RAW_FILES:
        pytest.skip("fixture missing")
    path = fixture_path(name)
    rgb, info, _ = _full(path)
    with rawpy.imread(path) as raw:
        expect = raw.postprocess(half_size=False, output_bps=8, no_auto_bright=True, use_camera_wb=True).shape[:2]
    assert rgb.shape[:2] == expect, "original usable resolution, no crop, no upscale"
    # Consistency with the Phase 4 edited preview (same recipe).
    small = Image.fromarray(rgb)
    small.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
    small = np.asarray(small, dtype=np.float32)
    s = source.load_raw(path, Recipe.model_validate(TYPICAL).whiteBalance, True, 200_000_000, 2048)
    prev, _ = pipeline.render(s.linear, Recipe.model_validate(TYPICAL))
    hh, ww = min(small.shape[0], prev.shape[0]), min(small.shape[1], prev.shape[1])
    d = np.abs(small[:hh, :ww] - prev[:hh, :ww].astype(np.float32))
    assert d.mean() < 1.5 and np.percentile(d, 99) <= 10, (d.mean(), np.percentile(d, 99))


@needs_fixtures
def test_full_resolution_orientation(tmp_path):
    copy = tmp_path / "portrait.NEF"
    shutil.copy(fixture_path("nikon_d750.NEF" if "nikon_d750.NEF" in RAW_FILES else RAW_FILES[0]), copy)
    subprocess.run(["exiftool", "-q", "-overwrite_original", "-Orientation#=6", str(copy)], check=True)
    rgb, _, _ = _full(str(copy), {"light": {"exposure": 0.2}})
    assert rgb.shape[0] > rgb.shape[1]


@needs_fixtures
def test_full_resolution_pixel_limit():
    with pytest.raises(errors.ProcessingError) as e:
        fullres.render_full(fixture_path(RAW_FILES[0]), RAW_FILES[0].rsplit(".", 1)[1].lower(), Recipe(),
                            max_pixels=1_000_000, preview_edge=2048, tile_core=1024, timings={})
    assert e.value.code == errors.IMAGE_TOO_LARGE


def test_corrupted_and_unsupported_raw(tmp_path):
    p = tmp_path / "bad.nef"
    p.write_bytes(b"II*\x00" + os.urandom(80_000))
    with pytest.raises(errors.ProcessingError) as e:
        fullres.render_full(str(p), "nef", Recipe(), max_pixels=10**9, preview_edge=2048, tile_core=1024, timings={})
    assert e.value.code in (errors.CORRUPTED_FILE, errors.UNSUPPORTED_FORMAT)


def test_raster_full_render_keeps_resolution(tmp_path):
    p = tmp_path / "big.jpg"
    p.write_bytes(jpeg_bytes((3000, 2000)))
    rgb, info, _ = _full(str(p))
    assert rgb.shape == (2000, 3000, 3)


# ── encoding, EXIF, validation ─────────────────────────────────────────

@needs_fixtures
def test_exif_allowlist_icc_quality_and_no_gps(tmp_path):
    src = tmp_path / "gps.NEF"
    shutil.copy(fixture_path("nikon_d750.NEF" if "nikon_d750.NEF" in RAW_FILES else RAW_FILES[0]), src)
    subprocess.run(["exiftool", "-q", "-overwrite_original", "-GPSLatitude=12.97", "-GPSLatitudeRef=N", "-GPSLongitude=77.59",
                    "-GPSLongitudeRef=E", "-Copyright=Pruview Studio", "-Artist=Test Shooter", str(src)], check=True)
    meta, _ = metadata.extract(str(src))
    rgb = (rng.random((900, 1200, 3)) * 255).astype(np.uint8)
    out = tmp_path / "o.jpg"
    output.write_jpeg(rgb, str(out), 95, meta)
    checks = output.validate_jpeg(str(out), 1200, 900)
    assert checks["chromaSubsampling"] == "4:4:4" and checks["iccProfile"].startswith("sRGB")
    tags = json.loads(subprocess.run(["exiftool", "-json", "-a", "-G1", str(out)], capture_output=True, text=True).stdout)[0]
    flat = {k.split(":")[-1]: v for k, v in tags.items()}
    assert flat["Make"] and flat["Model"] and flat["ISO"] and flat["FNumber"] and flat["ExposureTime"] and flat["FocalLength"]
    assert flat["DateTimeOriginal"] and flat["Copyright"] == "Pruview Studio" and flat["Artist"] == "Test Shooter"
    assert flat["Orientation"] in ("Horizontal (normal)", 1) and flat["ExifImageWidth"] == 1200 and flat["ExifImageHeight"] == 900
    assert not any(k.startswith("GPS") for k in flat), "GPS must never be written"
    assert not any("Serial" in k for k in flat), "serial numbers must never be written"


def test_missing_metadata_and_quality_bounds(tmp_path):
    rgb = np.full((50, 80, 3), 128, np.uint8)
    hi, lo = tmp_path / "hi.jpg", tmp_path / "lo.jpg"
    output.write_jpeg((rng.random((400, 600, 3)) * 255).astype(np.uint8), str(hi), 100, {})
    output.write_jpeg((rng.random((400, 600, 3)) * 255).astype(np.uint8), str(lo), 70, {"iso": "not a number"})
    assert os.path.getsize(hi) > os.path.getsize(lo)
    with pytest.raises(errors.ProcessingError):
        output.write_jpeg(rgb, str(tmp_path / "x.jpg"), 101, {})


def test_validation_rejects_bad_outputs(tmp_path):
    good = tmp_path / "g.jpg"
    output.write_jpeg(np.full((60, 90, 3), 100, np.uint8), str(good), 95, {})
    with pytest.raises(errors.ProcessingError):
        output.validate_jpeg(str(good), 90, 61)                     # wrong dimensions
    trunc = tmp_path / "t.jpg"
    trunc.write_bytes(good.read_bytes()[:200])
    with pytest.raises(errors.ProcessingError):
        output.validate_jpeg(str(trunc), 90, 60)                    # undecodable
    empty = tmp_path / "e.jpg"
    empty.write_bytes(b"")
    with pytest.raises(errors.ProcessingError):
        output.validate_jpeg(str(empty), 90, 60)
    nicc = tmp_path / "n.jpg"
    Image.new("RGB", (90, 60)).save(nicc, "JPEG")
    with pytest.raises(errors.ProcessingError):
        output.validate_jpeg(str(nicc), 90, 60)                     # no ICC profile


# ── keys ───────────────────────────────────────────────────────────────

RID = "0b9f2c1e-6a4d-4c2b-9d8e-123456789abc"


def test_full_output_keys():
    storage.validate_full_keys("7/42/originals/a.cr3", f"7/42/edited/5/v2/{RID}.jpg")
    for dst in (f"7/42/originals/{RID}.jpg", f"7/42/edited-previews/5/v2.jpg", f"7/43/edited/5/v2/{RID}.jpg",
                "7/42/edited/5/v2/not-a-uuid.jpg", f"7/42/edited/5/v2/../{RID}.jpg"):
        with pytest.raises(errors.ProcessingError):
            storage.validate_full_keys("7/42/originals/a.cr3", dst)
    with pytest.raises(errors.ProcessingError):
        storage.validate_full_keys("7/42/references/r.jpg", f"7/42/edited/5/v2/{RID}.jpg")


# ── the job end to end (S3) ────────────────────────────────────────────

def sha_obj(s3, key):
    return hashlib.sha256(s3.get_object(Bucket=BUCKET, Key=key)["Body"].read()).hexdigest()


@needs_fixtures
def test_full_render_job_uploads_verified_output_only(settings, s3):
    name = "nikon_d750.NEF" if "nikon_d750.NEF" in RAW_FILES else RAW_FILES[0]
    ext = name.rsplit(".", 1)[1].lower()
    orig, prev, edit = f"7/42/originals/full-src.{ext}", "7/42/previews/9-aaaa-1.jpg", "7/42/edited-previews/9/v1.jpg"
    out_key = f"7/42/edited/9/v1/{RID}.jpg"
    with open(fixture_path(name), "rb") as f:
        raw_bytes = f.read()
    s3.put_object(Bucket=BUCKET, Key=orig, Body=raw_bytes)
    s3.put_object(Bucket=BUCKET, Key=prev, Body=jpeg_bytes())
    s3.put_object(Bucket=BUCKET, Key=edit, Body=jpeg_bytes())
    before = {k: sha_obj(s3, k) for k in (orig, prev, edit)}
    recipe = Recipe.model_validate(TYPICAL).model_dump(mode="json")
    res = processing.run_isolated("full", {"job_id": "full-job-1", "source_key": orig, "output_key": out_key, "extension": ext,
                                           "recipe": recipe, "jpeg_quality": 95}, settings)
    assert {k: sha_obj(s3, k) for k in before} == before, "original, baseline and edited previews untouched"
    assert res["source"]["sha256"] == hashlib.sha256(raw_bytes).hexdigest()
    body = s3.get_object(Bucket=BUCKET, Key=out_key)["Body"].read()
    assert hashlib.sha256(body).hexdigest() == res["output"]["sha256"] and len(body) == res["output"]["sizeBytes"]
    head = s3.head_object(Bucket=BUCKET, Key=out_key, ChecksumMode="ENABLED")
    if head.get("ChecksumSHA256"):
        assert head["ChecksumSHA256"] == base64.b64encode(bytes.fromhex(res["output"]["sha256"])).decode()
    with Image.open(io.BytesIO(body)) as im:
        assert im.size == (res["output"]["width"], res["output"]["height"]) and JpegImagePlugin.get_sampling(im) == 0
    for k in ("downloadMs", "metadataMs", "decodeMs", "statsMs", "editMs", "encodeMs", "validateMs", "uploadMs", "totalMs", "peakRssMb", "cpuMs", "tempBytes"):
        assert k in res["metrics"], k
    assert not os.listdir(settings.tmp_dir), "temporary files removed"


def test_render_endpoint_validation_and_admission(settings, monkeypatch):
    from app import main
    monkeypatch.setattr(main, "_settings", settings)
    client = TestClient(main.app)

    def post(payload, secret="test-secret"):
        body = json.dumps(payload).encode()
        ts = str(int(time.time()))
        return client.post("/v1/jobs/photo-render", content=body, headers={"content-type": "application/json",
                           "x-pruview-timestamp": ts, "x-pruview-signature": security.sign(secret, ts, body)})
    base = {"jobId": "render-check-1", "sourceKey": "7/42/originals/a.cr3", "outputKey": f"7/42/edited/1/v1/{RID}.jpg",
            "extension": "cr3", "recipe": {}}
    assert post(base, secret="wrong").status_code == 401
    assert post({**base, "recipe": {"light": {"exposure": 7}}}).json()["error"]["code"] == "INVALID_RECIPE"
    assert post({**base, "jpegQuality": 50}).status_code == 400
    r = post({**base, "pixels": settings.full_max_pixels + 1})
    assert r.status_code == 422 and r.json()["error"]["code"] == errors.IMAGE_TOO_LARGE
    monkeypatch.setattr(main, "_memory_headroom_bytes", lambda: 100 * 1024 * 1024)
    r = post({**base, "pixels": 24_000_000})
    assert r.status_code == 503 and r.json()["error"]["retryable"] is True, "not admitted without enough memory"
