"""JPEG preview encoding: longest edge capped (never upscaled), aspect ratio
preserved, no crop, no watermark, sRGB ICC profile embedded. No EXIF is
written, so previews carry no GPS or camera serial data."""
from __future__ import annotations

import os

import numpy as np
from PIL import Image, ImageCms

_SRGB_ICC = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()


def write_preview(image: Image.Image | np.ndarray, out_path: str, max_edge: int, quality: int) -> dict:
    img = Image.fromarray(image) if isinstance(image, np.ndarray) else image
    if img.mode != "RGB":
        img = img.convert("RGB")
    img = img.copy()
    img.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)   # keeps aspect, only shrinks
    img.save(out_path, "JPEG", quality=quality, optimize=True, progressive=True,
             subsampling="4:2:0", icc_profile=_SRGB_ICC)
    return {"width": img.width, "height": img.height, "sizeBytes": os.path.getsize(out_path)}
