"""High-precision source decoding for editing.

RAW → LibRaw demosaic with the requested white-balance multipliers, camera
matrix to linear sRGB primaries, 16-bit linear output with NO auto-bright
and NO gamma (so nothing above the baseline white point is clipped), then
float32. The Phase 3 baseline brightness normalisation (LibRaw/dcraw
auto-bright: the 99th-percentile channel value becomes white) is reproduced
here in floating point, so a neutral recipe matches the baseline preview
while highlights the baseline would clip remain available for recovery.

JPEG/PNG → Pillow (orientation + ICC → sRGB, as Phase 3), sRGB EOTF to
linear float32. White balance on these is a chromatic adaptation
(see whitebalance.raster_adaptation) because no sensor data exists.

The working image is resized (antialiased Lanczos, like the baseline) to the
output size before editing; all spatial radii are defined relative to the
image's long edge, so a full-resolution render (Phase 5) looks the same.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import cv2
import numpy as np
import rawpy
from PIL import Image

from .. import decode, errors
from . import colour, whitebalance
from .recipe import WhiteBalance

AUTO_BRIGHT_THR = 0.01   # same as the Phase 3 baseline


@dataclass
class Source:
    linear: np.ndarray            # float32 HxWx3, linear sRGB primaries, unclipped
    kind: str                     # "raw" | "raster"
    info: dict = field(default_factory=dict)


def baseline_gain(rgb16: np.ndarray, thr: float = AUTO_BRIGHT_THR) -> float:
    """dcraw/LibRaw auto-bright, exactly: per channel, walk the 13-bit
    histogram down from the top until more than thr of the pixels are
    above; white = the highest such value over channels."""
    h, w, _ = rgb16.shape
    perc = int(w * h * thr)
    white = 0
    for c in range(3):
        hist = np.bincount((rgb16[..., c] >> 3).ravel(), minlength=0x2000)
        csum = np.cumsum(hist[::-1])                      # pixels at or above each value, from the top
        above = csum > perc
        # dcraw: for (val = 0x2000; --val > 32;) if ((total += hist[val]) > perc) break;
        val = (0x2000 - 1 - int(np.argmax(above))) if above.any() else 32
        white = max(white, max(val, 32))
    return 65535.0 / (white << 3)


def _encode_fast(x: np.ndarray) -> np.ndarray:
    """sRGB encode for one float32 channel, in place where possible, using
    OpenCV's vectorised pow (same formula as colour.srgb_encode)."""
    np.maximum(x, 0, out=x)
    out = cv2.pow(x, 1 / 2.4)
    out *= 1.055
    out -= 0.055
    low = x <= 0.0031308
    out[low] = x[low] * 12.92
    return out


def _resize_u16(rgb16: np.ndarray, scale: float, max_edge: int) -> np.ndarray:
    """Linear 16-bit → (× scale) → sRGB-encoded → Lanczos thumbnail →
    linear float32, one channel at a time to keep peak memory low."""
    h, w = rgb16.shape[:2]
    if max(h, w) <= max_edge:
        return rgb16.astype(np.float32) * np.float32(scale)
    chans = []
    for c in range(3):
        ch = rgb16[..., c].astype(np.float32)
        ch *= np.float32(scale)
        enc = _encode_fast(ch)
        del ch
        im = Image.fromarray(enc, mode="F")
        im.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)   # identical call to preview.write_preview
        del enc
        chans.append(np.asarray(im, dtype=np.float32))
    return colour.srgb_decode(np.stack(chans, axis=-1))


def _resize(lin: np.ndarray, max_edge: int) -> np.ndarray:
    """Antialiased Lanczos in sRGB-encoded space — the same resampling as the
    Phase 3 baseline preview (Pillow thumbnail), so neutral edits look
    identical in sharpness. Runs on unclipped float data (values above 1.0
    encode above 1.0), so highlight headroom survives the resize."""
    h, w = lin.shape[:2]
    scale = max_edge / max(h, w)
    if scale >= 1:
        return lin
    enc = colour.srgb_encode(lin)
    chans = []
    for c in range(3):
        ch = Image.fromarray(np.ascontiguousarray(enc[..., c]), mode="F")
        ch.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)   # identical call to preview.write_preview
        chans.append(np.asarray(ch, dtype=np.float32))
    return colour.srgb_decode(np.stack(chans, axis=-1))


def load_raw(path: str, wb: WhiteBalance, half_size: bool, max_pixels: int, max_edge: int) -> Source:
    rgb16, gain, adapt, info = decode_raw_u16(path, wb, half_size, max_pixels)
    lin = _resize_u16(rgb16, gain / 65535.0, max_edge)
    del rgb16
    if adapt is not None:
        lin = (lin @ adapt.T).astype(np.float32)
    return Source(lin, "raw", info)


def decode_raw_u16(path: str, wb: WhiteBalance, half_size: bool, max_pixels: int):
    """Decodes to 16-bit LINEAR sRGB-primaries data (oriented), and returns
    (rgb16, baseline_gain, adaptation_matrix_or_None, info). Callers turn it
    into float32 a piece at a time, so a full-resolution frame never needs a
    whole-image float copy."""
    try:
        with rawpy.imread(path) as raw:
            sizes = raw.sizes
            pixels = int(sizes.raw_width) * int(sizes.raw_height)
            if pixels > max_pixels:
                raise errors.ProcessingError(errors.IMAGE_TOO_LARGE, f"Image is {pixels / 1e6:.0f} MP; the limit is {max_pixels / 1e6:.0f} MP.")
            decode.check_raw_complete(raw)
            matrix = whitebalance.camera_matrix(raw)
            shot = whitebalance.as_shot_multipliers(raw)
            info = {"flip": int(sizes.flip), "decoder": f"LibRaw {decode.LIBRAW_VERSION}", "wbMethod": "as_shot"}
            if matrix is not None and shot is not None:
                info["asShot"] = whitebalance.estimate_temperature(matrix, shot)
            # Sensor clipping (photosites at the camera's white level), measured
            # on the RAW data itself — distinct from clipping in the rendered output.
            info["sensorClippedPct"] = sensor_clipped_pct(raw)
            if matrix is not None:
                info["camMatrix"] = [[float(v) for v in row] for row in matrix]
            if shot is not None:
                info["shotMul"] = [float(v) for v in shot]

            post = dict(output_color=rawpy.ColorSpace.sRGB, output_bps=16, gamma=(1, 1), no_auto_bright=True,
                        half_size=half_size, demosaic_algorithm=None if half_size else rawpy.DemosaicAlgorithm.AHD)
            adapt = None
            if wb.mode == "custom":
                if matrix is not None:
                    mul = whitebalance.multipliers_for(matrix, wb.temperature, wb.tint)
                    post["user_wb"] = [float(mul[0]), 1.0, float(mul[2]), 1.0]
                    info["wbMethod"] = "camera_matrix"
                    info["mul"] = [float(v) for v in mul]
                else:
                    # No camera colour data: adapt the as-shot rendering instead (approximate).
                    post["use_camera_wb"] = True
                    adapt = whitebalance.raster_adaptation(wb.temperature, wb.tint)
                    info["wbMethod"] = "adaptation_fallback"
            else:
                post["use_camera_wb"] = True
                if shot is not None:
                    info["mul"] = [float(v) for v in shot]
            rgb16 = raw.postprocess(**post)
    except errors.ProcessingError:
        raise
    except rawpy.LibRawFileUnsupportedError as err:
        raise errors.ProcessingError(errors.UNSUPPORTED_FORMAT, f"This RAW file or camera model isn't supported by LibRaw {decode.LIBRAW_VERSION}.") from err
    except (rawpy.LibRawIOError, rawpy.LibRawDataError) as err:
        raise errors.ProcessingError(errors.CORRUPTED_FILE, "The RAW file is damaged or incomplete.") from err
    except MemoryError as err:
        raise errors.ProcessingError(errors.OUT_OF_MEMORY, "Not enough memory to decode this RAW file.") from err
    except rawpy.LibRawError as err:
        raise errors.ProcessingError(errors.CORRUPTED_FILE, f"RAW decoding failed ({type(err).__name__}).") from err

    gain = baseline_gain(rgb16)
    h, w = rgb16.shape[:2]
    info.update(width=w * (2 if half_size else 1), height=h * (2 if half_size else 1), baselineGain=round(gain, 4))
    return rgb16, gain, adapt, info


def sensor_clipped_pct(raw) -> float | None:
    """Percentage of visible photosites at (or within 0.5% of) the sensor's
    white level, ignoring the black level. None if LibRaw has no white level."""
    try:
        white = int(raw.white_level)
        data = raw.raw_image_visible
    except Exception:  # noqa: BLE001 — some decoders expose no raw buffer
        return None
    if white <= 0 or data is None or data.size == 0:
        return None
    return round(float(np.count_nonzero(data >= int(white * 0.995))) * 100.0 / data.size, 3)


def load_raster(path: str, wb: WhiteBalance, max_pixels: int, max_edge: int) -> Source:
    img, info = decode.decode_raster(path, max_pixels)
    lin = colour.srgb_decode(np.asarray(img, dtype=np.float32) / 255.0)
    lin = _resize(lin, max_edge)
    info = {**info, "wbMethod": "as_shot"}
    if wb.mode == "custom":
        lin = (lin @ whitebalance.raster_adaptation(wb.temperature, wb.tint).T).astype(np.float32)
        info["wbMethod"] = "raster_adaptation"
    return Source(lin, "raster", info)
