"""Final output encoding + validation (Phase 5).

JPEG: quality 95 by default (configurable 70–100), 4:4:4 chroma (no
subsampling), optimised Huffman tables, baseline (non-progressive) for the
widest compatibility, sRGB IEC61966-2.1 ICC profile embedded. The pixels
ARE sRGB: the pipeline converts camera RGB → linear sRGB primaries (LibRaw
matrix) and encodes with the sRGB transfer function, so the profile
describes the data rather than merely labelling it.

EXIF: an explicit allow-list copied from the original — camera make/model,
lens, ISO, aperture, shutter, focal length, capture date/time (+ offset),
copyright and artist. Orientation is written as 1 (pixels are already
upright) and dimensions are the rendered ones. GPS, serial numbers, maker
notes and everything else are never written.
"""
from __future__ import annotations

import hashlib
import io
import os
from fractions import Fraction

import numpy as np
from PIL import Image, ImageCms, ImageFile, JpegImagePlugin, TiffImagePlugin

from .. import errors
from . import ENGINE_VERSION

SRGB_PROFILE = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB"))
SRGB_ICC = SRGB_PROFILE.tobytes()
COLOUR_PROFILE = "sRGB IEC61966-2.1"

EXIF_IFD = 0x8769
TAGS_0TH = {"cameraMake": 0x010F, "cameraModel": 0x0110, "artist": 0x013B, "copyright": 0x8298}


def _rational(value: float) -> TiffImagePlugin.IFDRational:
    f = Fraction(value).limit_denominator(100000)
    return TiffImagePlugin.IFDRational(f.numerator, f.denominator)


def build_exif(meta: dict, width: int, height: int) -> bytes:
    exif = Image.Exif()
    for key, tag in TAGS_0TH.items():
        if meta.get(key):
            exif[tag] = str(meta[key])[:256]
    exif[0x0112] = 1                                           # Orientation: pixels are upright
    exif[0x0131] = f"Pruview {ENGINE_VERSION}"                 # Software
    sub = exif.get_ifd(EXIF_IFD)
    if meta.get("iso"):
        sub[0x8827] = int(meta["iso"])
    if meta.get("aperture"):
        sub[0x829D] = _rational(float(meta["aperture"]))
    if meta.get("shutterSeconds"):
        sub[0x829A] = _rational(float(meta["shutterSeconds"]))
    if meta.get("focalLengthMm"):
        sub[0x920A] = _rational(float(meta["focalLengthMm"]))
    if meta.get("capturedAt"):
        sub[0x9003] = str(meta["capturedAt"])[:19]
    if meta.get("capturedOffset"):
        sub[0x9011] = str(meta["capturedOffset"])[:6]
    if meta.get("lens"):
        sub[0xA434] = str(meta["lens"])[:128]
    sub[0xA002] = int(width)
    sub[0xA003] = int(height)
    sub[0xA001] = 1                                            # ColorSpace: sRGB
    # Pillow only writes the Exif sub-IFD when it is attached to IFD0
    # explicitly — get_ifd() alone silently drops ISO/aperture/shutter/etc.
    exif[EXIF_IFD] = sub
    return exif.tobytes()


def write_jpeg(rgb: np.ndarray, path: str, quality: int, meta: dict) -> dict:
    if not 70 <= quality <= 100:
        raise errors.ProcessingError(errors.INVALID_REQUEST, "JPEG quality must be between 70 and 100.")
    h, w = rgb.shape[:2]
    im = Image.fromarray(rgb, "RGB")
    try:
        exif = build_exif(meta, w, h)
    except Exception:          # noqa: BLE001 — bad metadata never fails a render
        exif = build_exif({}, w, h)
    # Optimised Huffman coding encodes in one buffer; very detailed or noisy
    # frames overflow Pillow's default ("broken data stream"), so size it to
    # the worst case for this image.
    ImageFile.MAXBLOCK = max(ImageFile.MAXBLOCK, w * h * 4 + len(exif) + len(SRGB_ICC) + (1 << 16))
    im.save(path, "JPEG", quality=quality, subsampling=0, optimize=True, progressive=False,
            icc_profile=SRGB_ICC, exif=exif)
    return {"width": w, "height": h, "sizeBytes": os.path.getsize(path)}


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def validate_jpeg(path: str, width: int, height: int) -> dict:
    """Re-opens the encoded file and checks everything before upload."""
    problems = []
    size = os.path.getsize(path) if os.path.exists(path) else 0
    if size == 0:
        raise errors.ProcessingError(errors.INTERNAL, "Rendered output is missing or empty.", retryable=True)
    try:
        with Image.open(path) as im:
            fmt, dims = im.format, im.size
            icc = im.info.get("icc_profile")
            orientation = im.getexif().get(0x0112)
            sampling = JpegImagePlugin.get_sampling(im)
            gps = im.getexif().get_ifd(0x8825)
            im.load()                                        # full decode — catches truncation/corruption
    except Exception as err:                                 # noqa: BLE001
        raise errors.ProcessingError(errors.INTERNAL, f"Rendered output can't be decoded ({type(err).__name__}).", retryable=True) from err
    if fmt != "JPEG":
        problems.append(f"format {fmt}")
    if dims != (width, height):
        problems.append(f"dimensions {dims} != {(width, height)}")
    if not icc or "sRGB" not in ImageCms.getProfileDescription(ImageCms.ImageCmsProfile(io.BytesIO(icc))):
        problems.append("sRGB ICC profile missing")
    if orientation not in (None, 1):
        problems.append(f"orientation tag {orientation}")
    if gps:
        problems.append("GPS data present")
    if problems:
        raise errors.ProcessingError(errors.INTERNAL, "Output validation failed: " + "; ".join(problems), retryable=False)
    return {"format": "JPEG", "width": width, "height": height, "sizeBytes": size, "chromaSubsampling": {0: "4:4:4", 1: "4:2:2", 2: "4:2:0"}.get(sampling, str(sampling)),
            "iccProfile": COLOUR_PROFILE, "sha256": sha256_file(path)}
