"""Camera metadata via ExifTool, which reads every target RAW format
(including CR3 and RAF) far more completely than LibRaw exposes.

Only an explicit allow-list of tags is requested, so GPS data is never
read, stored or returned. Missing metadata never fails a job."""
from __future__ import annotations

import json
import re
import subprocess
from fractions import Fraction

# Text tags use ExifTool's readable output; numeric tags use the "#" suffix
# for raw numbers (a global -n would turn lens names into ID codes).
TEXT_TAGS = ["Make", "Model", "LensModel", "LensID", "LensType", "Lens", "DateTimeOriginal", "CreateDate", "OffsetTimeOriginal", "Copyright", "Artist"]
NUMERIC_TAGS = ["ISO", "FNumber", "ExposureTime", "FocalLength", "ImageWidth", "ImageHeight", "Orientation"]
TAGS = TEXT_TAGS + NUMERIC_TAGS
_PLACEHOLDER_LENS = re.compile(r"^(unknown.*|n/?a|none|not selected|-+|[\d\s.]+)$", re.IGNORECASE)


def _num(value):
    try:
        f = float(value)
        return f if f == f else None   # drop NaN
    except (TypeError, ValueError):
        return None


def shutter_text(seconds: float | None) -> str | None:
    if not seconds or seconds <= 0:
        return None
    if seconds >= 1:
        return f"{seconds:g}s"
    frac = Fraction(seconds).limit_denominator(16000)
    return f"1/{round(1 / seconds)}s" if frac.numerator != 1 else f"1/{frac.denominator}s"


def _clean(text) -> str | None:
    if text is None:
        return None
    s = str(text).strip()
    return s or None


def normalise(raw: dict) -> dict:
    make = _clean(raw.get("Make"))
    model = _clean(raw.get("Model"))
    # Many cameras repeat the make in the model ("Canon EOS R").
    if make and model and model.lower().startswith(make.split()[0].lower()):
        display_model = model
    else:
        display_model = " ".join(x for x in (make, model) if x) or None
    lens = None
    for tag in ("LensModel", "LensID", "LensType", "Lens"):
        candidate = _clean(raw.get(tag))
        if candidate and not _PLACEHOLDER_LENS.match(candidate):
            lens = candidate
            break
    exposure = _num(raw.get("ExposureTime"))
    fnumber = _num(raw.get("FNumber"))
    focal = _num(raw.get("FocalLength"))
    iso = _num(raw.get("ISO"))
    captured = _clean(raw.get("DateTimeOriginal")) or _clean(raw.get("CreateDate"))
    if captured and captured.startswith("0000"):
        captured = None
    out = {
        "cameraMake": make,
        "cameraModel": model,
        "camera": display_model,
        "lens": lens,
        "iso": int(iso) if iso else None,
        "aperture": round(fnumber, 1) if fnumber else None,
        "apertureText": f"f/{fnumber:g}" if fnumber else None,
        "shutterSeconds": exposure,
        "shutterText": shutter_text(exposure),
        "focalLengthMm": round(focal, 1) if focal else None,
        "capturedAt": captured,                         # camera local time, "YYYY:MM:DD HH:MM:SS"
        "capturedOffset": _clean(raw.get("OffsetTimeOriginal")),
        "orientation": int(_num(raw.get("Orientation")) or 0) or None,
        "copyright": _clean(raw.get("Copyright")),
        "artist": _clean(raw.get("Artist")),
    }
    return {k: v for k, v in out.items() if v is not None}


def extract(path: str, exiftool: str = "exiftool", timeout_s: int = 30) -> tuple[dict, str | None]:
    """Returns (metadata, warning). Never raises."""
    cmd = [exiftool, "-json", "-fast2", *[f"-{t}" for t in TEXT_TAGS], *[f"-{t}#" for t in NUMERIC_TAGS], path]
    try:
        out = subprocess.run(cmd, capture_output=True, timeout=timeout_s, check=False)
    except FileNotFoundError:
        return {}, "exiftool is not installed; metadata skipped"
    except subprocess.TimeoutExpired:
        return {}, "metadata extraction timed out"
    try:
        data = json.loads(out.stdout.decode("utf-8", "replace") or "[]")
        return normalise(data[0] if data else {}), None
    except (ValueError, IndexError):
        return {}, "metadata could not be parsed"
