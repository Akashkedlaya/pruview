"""Decoding (genuine RAW fixtures), orientation, invalid input, metadata
and preview encoding."""
import io
import os
import shutil
import subprocess

import numpy as np
import pytest
from PIL import Image

from app import decode, errors, metadata, preview
from conftest import RAW_FILES, fixture_path, jpeg_bytes, needs_fixtures


@needs_fixtures
@pytest.mark.parametrize("name", RAW_FILES)
def test_genuine_raw_decodes_to_srgb_preview(name, tmp_path):
    img, info = decode.decode_raw(fixture_path(name), half_size=True, max_pixels=200_000_000)
    assert img.dtype.name == "uint8" and img.ndim == 3 and img.shape[2] == 3
    assert info["width"] > 1000 and info["height"] > 1000
    out = preview.write_preview(img, str(tmp_path / "p.jpg"), 2048, 85)
    assert max(out["width"], out["height"]) == 2048
    # aspect ratio preserved (within rounding)
    assert abs(out["width"] / out["height"] - info["width"] / info["height"]) < 0.01


@needs_fixtures
@pytest.mark.parametrize("name", RAW_FILES)
def test_genuine_raw_metadata(name):
    meta, warning = metadata.extract(fixture_path(name))
    assert warning is None
    assert meta.get("cameraMake") and meta.get("cameraModel")
    assert meta.get("iso") and meta.get("shutterText") and meta.get("capturedAt")
    assert not any("gps" in k.lower() for k in meta)


@needs_fixtures
def test_raw_orientation_is_applied(tmp_path):
    """A genuine CR2/NEF re-tagged as rotated 90° must decode as portrait."""
    for name in ("canon_6d.CR2", "nikon_d750.NEF"):
        if name not in RAW_FILES:
            continue
        copy = tmp_path / name
        shutil.copy(fixture_path(name), copy)
        subprocess.run(["exiftool", "-q", "-overwrite_original", "-Orientation#=6", str(copy)], check=True)
        img, info = decode.decode_raw(str(copy), True, 200_000_000)
        assert info["orientation"] == 6
        assert img.shape[0] > img.shape[1], "pixels should be portrait"
        assert info["height"] > info["width"], "reported dimensions should be portrait"


@needs_fixtures
def test_truncated_raw_is_reported_as_corrupted(tmp_path):
    src = fixture_path("canon_5d3.CR2" if "canon_5d3.CR2" in RAW_FILES else RAW_FILES[0])
    broken = tmp_path / ("broken." + src.rsplit(".", 1)[1])
    with open(src, "rb") as f:
        broken.write_bytes(f.read(300_000))           # header intact, image data cut off
    with pytest.raises(errors.ProcessingError) as e:
        decode.decode_raw(str(broken), True, 200_000_000)
    assert e.value.code in (errors.CORRUPTED_FILE, errors.UNSUPPORTED_FORMAT)
    assert not e.value.retryable


def test_garbage_raw_is_rejected(tmp_path):
    p = tmp_path / "x.nef"
    p.write_bytes(os.urandom(200_000))
    with pytest.raises(errors.ProcessingError) as e:
        decode.decode_raw(str(p), True, 200_000_000)
    assert e.value.code in (errors.UNSUPPORTED_FORMAT, errors.CORRUPTED_FILE)
    assert not e.value.retryable


@needs_fixtures
def test_pixel_limit(tmp_path):
    with pytest.raises(errors.ProcessingError) as e:
        decode.decode_raw(fixture_path(RAW_FILES[0]), True, max_pixels=1_000_000)
    assert e.value.code == errors.IMAGE_TOO_LARGE


def test_text_file_named_jpg_is_corrupted(tmp_path):
    p = tmp_path / "fake.jpg"
    p.write_text("definitely not an image")
    with pytest.raises(errors.ProcessingError) as e:
        decode.decode_raster(str(p), 100_000_000)
    assert e.value.code == errors.CORRUPTED_FILE


def test_jpeg_exif_orientation_is_applied(tmp_path):
    p = tmp_path / "o.jpg"
    p.write_bytes(jpeg_bytes((1200, 800), orientation=6))
    img, info = decode.decode_raster(str(p), 100_000_000)
    assert img.size == (800, 1200)
    assert (info["width"], info["height"]) == (800, 1200)


def test_png_with_alpha_becomes_rgb(tmp_path):
    p = tmp_path / "a.png"
    Image.new("RGBA", (300, 200), (10, 20, 30, 0)).save(p)
    img, _ = decode.decode_raster(str(p), 100_000_000)
    assert img.mode == "RGB"


def test_raster_pixel_limit(tmp_path):
    p = tmp_path / "big.png"
    Image.new("RGB", (3000, 3000)).save(p)
    with pytest.raises(errors.ProcessingError) as e:
        decode.decode_raster(str(p), max_pixels=1_000_000)
    assert e.value.code == errors.IMAGE_TOO_LARGE


def test_preview_never_upscales_and_embeds_srgb_without_exif(tmp_path):
    src = tmp_path / "gps.jpg"
    src.write_bytes(jpeg_bytes((640, 480), gps=True))
    img, _ = decode.decode_raster(str(src), 100_000_000)
    out = preview.write_preview(img, str(tmp_path / "p.jpg"), 2048, 85)
    assert (out["width"], out["height"]) == (640, 480)
    with Image.open(tmp_path / "p.jpg") as jpg:
        assert jpg.format == "JPEG"
        from PIL import ImageCms
        profile = ImageCms.ImageCmsProfile(io.BytesIO(jpg.info["icc_profile"]))
        assert "sRGB" in ImageCms.getProfileDescription(profile)
        assert len(jpg.getexif()) == 0, "previews must not carry EXIF (and so no GPS)"


def test_preview_size_and_quality_are_configurable(tmp_path):
    img = Image.effect_noise((3000, 2000), 64).convert("RGB")
    hi = preview.write_preview(img, str(tmp_path / "hi.jpg"), 1024, 95)
    lo = preview.write_preview(img, str(tmp_path / "lo.jpg"), 1024, 50)
    assert (hi["width"], hi["height"]) == (1024, 683)
    assert lo["sizeBytes"] < hi["sizeBytes"]


def test_gps_is_never_extracted(tmp_path):
    p = tmp_path / "gps.jpg"
    p.write_bytes(jpeg_bytes(gps=True))
    meta, _ = metadata.extract(str(p))
    assert not any("gps" in k.lower() or "latitude" in k.lower() for k in meta)


def test_missing_metadata_does_not_fail(tmp_path):
    p = tmp_path / "plain.png"
    Image.new("RGB", (10, 10)).save(p)
    meta, warning = metadata.extract(str(p))
    assert warning is None and "cameraModel" not in meta


def test_missing_exiftool_is_a_warning_not_a_failure(tmp_path):
    p = tmp_path / "plain.png"
    Image.new("RGB", (10, 10)).save(p)
    meta, warning = metadata.extract(str(p), exiftool="/nonexistent/exiftool")
    assert meta == {} and "not installed" in warning


def test_shutter_and_lens_normalisation():
    assert metadata.shutter_text(1 / 250) == "1/250s"
    assert metadata.shutter_text(1.3) == "1.3s"
    assert metadata.shutter_text(0) is None
    norm = metadata.normalise({"Make": "Canon", "Model": "Canon EOS R", "LensModel": "not selected", "LensID": "0 19 10",
                               "FNumber": 2.8, "ISO": 400, "ExposureTime": 0.004, "FocalLength": 85})
    assert norm["camera"] == "Canon EOS R" and "lens" not in norm
    assert norm["apertureText"] == "f/2.8" and norm["iso"] == 400 and norm["shutterText"] == "1/250s"


class _FakeRaw:
    def __init__(self, data):
        self.raw_image_visible = data


def _noisy(h=400, w=600, seed=1):
    rng = np.random.default_rng(seed)
    return rng.integers(100, 4000, size=(h, w), dtype=np.uint16)


def test_complete_raw_buffer_passes():
    decode.check_raw_complete(_FakeRaw(_noisy()))


def test_uniform_rows_may_repeat():
    """Fully clipped or black rows are identical in genuine captures too."""
    data = _noisy()
    data[100:200] = 4095
    data[300:] = 0
    decode.check_raw_complete(_FakeRaw(data))


def test_repeating_tail_is_rejected_as_incomplete():
    """What LibRaw yields for a cut-short Panasonic RW2: after the data runs
    out, earlier rows are repeated (here with a 128-row period)."""
    data = _noisy()
    for y in range(340, 400):
        data[y] = data[y - 128]
    with pytest.raises(errors.ProcessingError) as e:
        decode.check_raw_complete(_FakeRaw(data))
    assert e.value.code == errors.CORRUPTED_FILE
    assert "incomplete" in str(e.value) and "15%" in str(e.value)


def test_no_buffer_is_skipped():
    decode.check_raw_complete(_FakeRaw(None))


@needs_fixtures
@pytest.mark.parametrize("name", ["panasonic_g9.RW2", "sony_a7m3.ARW"])
def test_cut_short_raw_without_libraw_error_is_rejected(name, tmp_path):
    """These formats decode a truncated file without any LibRaw error and
    show a striped band; both the preview and the editing decoder must refuse."""
    if name not in RAW_FILES:
        pytest.skip(f"{name} fixture not present")
    from app.editing import source
    from app.editing.recipe import WhiteBalance
    data = open(fixture_path(name), "rb").read()
    broken = tmp_path / ("cut." + name.rsplit(".", 1)[1])
    broken.write_bytes(data[: len(data) * 85 // 100])
    with pytest.raises(errors.ProcessingError) as e:
        decode.decode_raw(str(broken), True, 200_000_000)
    assert e.value.code == errors.CORRUPTED_FILE
    with pytest.raises(errors.ProcessingError) as e:
        source.decode_raw_u16(str(broken), WhiteBalance(), True, 200_000_000)
    assert e.value.code == errors.CORRUPTED_FILE
