"""Decoding to an 8-bit sRGB array/image with a deterministic baseline
rendering. No AI or style corrections — this is the neutral starting point
later phases will edit from."""
from __future__ import annotations

import hashlib
import io

import numpy as np
import rawpy
from PIL import Image, ImageCms, ImageOps, UnidentifiedImageError

from . import errors

RAW_EXTENSIONS = {"cr2", "cr3", "nef", "arw", "raf", "dng", "orf", "rw2"}
RASTER_EXTENSIONS = {"jpg", "jpeg", "png", "webp", "tif", "tiff"}

# LibRaw flip codes -> EXIF orientation values, for reporting.
_FLIP_TO_EXIF = {0: 1, 3: 3, 5: 8, 6: 6}

LIBRAW_VERSION = ".".join(str(v) for v in rawpy.libraw_version)


# A cut-short RAW file (interrupted upload, bad card read) often decodes
# without any LibRaw error: once the data runs out, some decoders (e.g.
# Panasonic RW2) keep re-using their last read buffer, so the missing part of
# the frame becomes a repeating copy of earlier rows — a coloured striped band
# at the bottom of the picture. Real sensor rows always carry noise, so two
# identical non-uniform rows of thousands of photosites do not occur in a
# genuine capture. More than this many such repeats means the data is broken.
_MAX_REPEATED_ROWS = 8


def check_raw_complete(raw) -> None:
    """Raise CORRUPTED_FILE if the RAW image data repeats itself row for row
    (the signature of a truncated file). Costs about one hashing pass over
    the RAW buffer; skipped when LibRaw exposes no single-plane buffer."""
    try:
        data = raw.raw_image_visible
    except rawpy.LibRawError:
        raise                             # unpack failed (e.g. end of file): the caller maps it to CORRUPTED_FILE
    except Exception:  # noqa: BLE001 — some formats (e.g. sRAW, Foveon) have none
        return
    if data is None or data.ndim != 2 or data.shape[0] < 64 or data.shape[1] < 64:
        return
    seen: dict[bytes, int] = {}
    repeated = 0
    first_bad = None
    for y in range(data.shape[0]):
        row = np.ascontiguousarray(data[y])
        if row.min() == row.max():
            continue                      # uniform rows (fully clipped/black) can repeat legitimately
        digest = hashlib.blake2b(row.data, digest_size=16).digest()
        if digest in seen:
            repeated += 1
            if first_bad is None:
                first_bad = y
            if repeated > _MAX_REPEATED_ROWS:
                missing = 100.0 * (data.shape[0] - first_bad) / data.shape[0]
                raise errors.ProcessingError(
                    errors.CORRUPTED_FILE,
                    f"The RAW file is incomplete: about {missing:.0f}% of the image data at the end is missing "
                    "(the upload or copy was probably cut short). Please upload the original file again.",
                )
        else:
            seen[digest] = y


def decode_raw(path: str, half_size: bool, max_pixels: int) -> tuple[np.ndarray, dict]:
    """Baseline rendering (deterministic for a given file + config):
      - camera white balance (as shot), sRGB primaries, sRGB tone curve
      - LibRaw's histogram-based auto-brightness (deterministic per file)
      - orientation applied from the file's flip flag
    """
    try:
        with rawpy.imread(path) as raw:
            sizes = raw.sizes
            pixels = int(sizes.raw_width) * int(sizes.raw_height)
            if pixels > max_pixels:
                raise errors.ProcessingError(
                    errors.IMAGE_TOO_LARGE,
                    f"Image is {pixels / 1e6:.0f} MP; the limit is {max_pixels / 1e6:.0f} MP.",
                )
            check_raw_complete(raw)
            rgb = raw.postprocess(
                use_camera_wb=True,
                output_color=rawpy.ColorSpace.sRGB,
                output_bps=8,
                gamma=(2.4, 12.92),          # sRGB transfer curve
                no_auto_bright=False,
                auto_bright_thr=0.01,
                half_size=half_size,
                demosaic_algorithm=None if half_size else rawpy.DemosaicAlgorithm.AHD,
            )
            info = {
                "width": int(sizes.width),
                "height": int(sizes.height),
                "flip": int(sizes.flip),
                "orientation": _FLIP_TO_EXIF.get(int(sizes.flip), 1),
                "decoder": f"LibRaw {LIBRAW_VERSION}",
            }
            # Report oriented dimensions (portrait shots swap width/height).
            if info["flip"] in (5, 6):
                info["width"], info["height"] = info["height"], info["width"]
            return rgb, info
    except errors.ProcessingError:
        raise
    except rawpy.LibRawFileUnsupportedError as err:
        raise errors.ProcessingError(
            errors.UNSUPPORTED_FORMAT,
            f"This RAW file or camera model isn't supported by LibRaw {LIBRAW_VERSION}.",
        ) from err
    except (rawpy.LibRawIOError, rawpy.LibRawDataError, rawpy.LibRawNoThumbnailError) as err:
        raise errors.ProcessingError(errors.CORRUPTED_FILE, "The RAW file is damaged or incomplete.") from err
    except rawpy.LibRawTooBigError as err:
        raise errors.ProcessingError(errors.IMAGE_TOO_LARGE, "The RAW image is too large to decode.") from err
    except MemoryError as err:
        raise errors.ProcessingError(errors.OUT_OF_MEMORY, "Not enough memory to decode this RAW file.") from err
    except rawpy.LibRawError as err:
        raise errors.ProcessingError(errors.CORRUPTED_FILE, f"RAW decoding failed ({type(err).__name__}).") from err


_SRGB = ImageCms.createProfile("sRGB")


def decode_raster(path: str, max_pixels: int) -> tuple[Image.Image, dict]:
    """JPEG/PNG/WebP/TIFF: apply EXIF orientation and convert any embedded
    colour profile to sRGB."""
    Image.MAX_IMAGE_PIXELS = max_pixels
    try:
        with Image.open(path) as probe:
            probe.verify()          # structural check without full decode
        img = Image.open(path)
        img.load()
    except Image.DecompressionBombError as err:
        raise errors.ProcessingError(errors.IMAGE_TOO_LARGE, f"Image exceeds {max_pixels / 1e6:.0f} MP.") from err
    except (UnidentifiedImageError, OSError, SyntaxError, ValueError) as err:
        raise errors.ProcessingError(errors.CORRUPTED_FILE, "The image file is damaged or isn't a valid image.") from err

    exif_orientation = 1
    try:
        exif_orientation = int(img.getexif().get(0x0112, 1) or 1)
    except Exception:  # noqa: BLE001 — missing/garbled EXIF is fine
        pass
    width, height = img.size
    img = ImageOps.exif_transpose(img)

    icc = img.info.get("icc_profile")
    if icc and img.mode in ("RGB", "RGBA", "CMYK"):
        try:
            src = ImageCms.ImageCmsProfile(io.BytesIO(icc))
            img = ImageCms.profileToProfile(img.convert("RGB") if img.mode == "RGBA" else img, src, _SRGB, outputMode="RGB")
        except Exception:  # noqa: BLE001 — unusable profile: assume sRGB
            pass
    if img.mode != "RGB":
        if img.mode in ("RGBA", "LA", "P"):
            img = img.convert("RGBA")
            background = Image.new("RGB", img.size, (255, 255, 255))
            background.paste(img, mask=img.split()[-1])
            img = background
        else:
            img = img.convert("RGB")
    if exif_orientation in (5, 6, 7, 8):
        width, height = height, width
    return img, {"width": width, "height": height, "orientation": exif_orientation, "decoder": f"Pillow {Image.__version__}"}
