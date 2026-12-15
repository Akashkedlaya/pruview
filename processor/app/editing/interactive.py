"""Interactive preview rendering for the editing workspace (Phase 6).

`final`  — the authoritative engine preview: the exact Phase 4 pipeline on
           the exact intermediate for the recipe's white balance, at the
           preview size (2048 px by default). Pixel-identical to the
           persisted edited preview the edit job produces for that recipe.
`draft`  — the same engine at a smaller size (1024 px by default) for
           feedback while a slider is moving. If the recipe's white balance
           has never been decoded for this photo, a draft re-uses another
           cached intermediate and approximates the white-balance change in
           linear space; the response then says `approximate: true` and
           the workspace labels it. Drafts never replace the final preview.

Nothing is uploaded: the JPEG comes back in the response. The histogram and
clipping statistics are computed from the rendered 8-bit output (what the
photographer sees), and are reported separately from sensor clipping
(measured on the RAW photosites at decode time).
"""
from __future__ import annotations

import base64
import io
import time
from dataclasses import dataclass

import numpy as np
from PIL import Image

from .. import decode, errors, storage
from ..config import Settings
from . import ENGINE_VERSION, RECIPE_VERSION, colour, pipeline, source, whitebalance
from .cache import Cache
from .recipe import Recipe, WhiteBalance

# sRGB (D65) ← XYZ, IEC 61966-2-1
_XYZ_TO_SRGB = np.array([[3.2404542, -1.5371385, -0.4985314],
                         [-0.9692660, 1.8760108, 0.0415560],
                         [0.0556434, -0.2040259, 1.0572252]])


@dataclass
class InteractiveJob:
    job_id: str
    source_key: str
    extension: str
    recipe: dict
    mode: str = "final"          # final | draft
    long_edge: int = 2048
    quality: int = 85


def _ms(t: float) -> int:
    return int((time.perf_counter() - t) * 1000)


def histogram(rgb: np.ndarray) -> dict:
    """256-bin histograms of the rendered 8-bit sRGB output: R, G, B and
    Rec. 709 luma of the encoded values (exact integer rounding of
    0.2126 R + 0.7152 G + 0.0722 B); plus clipping percentages."""
    r8, g8, b8 = (np.ascontiguousarray(rgb[..., i]).ravel() for i in range(3))
    n = r8.size
    y = r8.astype(np.uint32) * 2126
    y += g8.astype(np.uint32) * 7152
    y += b8.astype(np.uint32) * 722
    y += 5000
    y //= 10000
    hi = int(np.count_nonzero(np.maximum(np.maximum(r8, g8), b8) == 255))
    lo = int(np.count_nonzero(np.minimum(np.minimum(r8, g8), b8) == 0))
    return {
        "bins": 256, "pixels": n,
        "r": np.bincount(r8, minlength=256).tolist(), "g": np.bincount(g8, minlength=256).tolist(),
        "b": np.bincount(b8, minlength=256).tolist(), "luminance": np.bincount(y, minlength=256).tolist(),
        "clipping": {"highlightsPct": round(hi * 100 / n, 3), "shadowsPct": round(lo * 100 / n, 3)},
    }


def _rgb_cam(cam_matrix) -> np.ndarray:
    """LibRaw's camera→linear-sRGB matrix, derived as LibRaw does: cam_rgb =
    cam_xyz · xyz_rgb with rows normalised to 1, then inverted."""
    cam_xyz = np.asarray(cam_matrix, dtype=np.float64)
    cam_rgb = cam_xyz @ np.linalg.inv(_XYZ_TO_SRGB)
    cam_rgb = cam_rgb / cam_rgb.sum(axis=1, keepdims=True)
    return np.linalg.inv(cam_rgb)


def approximate_wb(lin: np.ndarray, info: dict, from_wb: WhiteBalance, to_wb: WhiteBalance, kind: str) -> np.ndarray:
    """Re-white-balances a cached intermediate in linear space.
    RAW: M · diag(mul_new / mul_old) · M⁻¹ (M = camera→sRGB) in LibRaw's
    16-bit output domain, clipped, then the baseline auto-bright repeated.
    Differences from a real decode: clipped highlights and demosaicing
    interactions. Raster files: the exact same adaptation the engine uses."""
    if kind == "raster":
        out = lin
        if from_wb.mode == "custom":
            out = (out @ np.linalg.inv(whitebalance.raster_adaptation(from_wb.temperature, from_wb.tint)).T)
        if to_wb.mode == "custom":
            out = (out @ whitebalance.raster_adaptation(to_wb.temperature, to_wb.tint).T)
        return np.ascontiguousarray(out, dtype=np.float32)
    cam, mul_old = info.get("camMatrix"), info.get("mul")
    if not cam or not mul_old:
        raise errors.ProcessingError(errors.INTERNAL, "No camera colour data for a white-balance draft.", retryable=True)
    cam = np.asarray(cam)
    mul_new = np.asarray(info["shotMul"]) if to_wb.mode == "as_shot" and info.get("shotMul") else whitebalance.multipliers_for(cam, to_wb.temperature or 5500.0, to_wb.tint)
    m = _rgb_cam(cam)
    # LibRaw normalises multipliers so the smallest is 1 (then scales to 16 bit).
    d = (np.asarray(mul_new) / np.min(mul_new)) / (np.asarray(mul_old) / np.min(mul_old))
    t = m @ np.diag(d) @ np.linalg.inv(m)
    # Back to LibRaw's 16-bit output domain, re-balance, clip like LibRaw, then
    # repeat the baseline auto-bright (dcraw's 99th-percentile white) on it.
    g_old = float(info.get("baselineGain") or 1.0)
    x = lin @ (t.T * (65535.0 / g_old)).astype(np.float32)
    np.clip(x, 0, 65535, out=x)
    gain = source.baseline_gain(np.rint(x).astype(np.uint16))
    x *= np.float32(gain / 65535.0)
    return np.ascontiguousarray(x, dtype=np.float32)


def _decode(path: str, ext: str, wb: WhiteBalance, settings: Settings):
    if ext in decode.RAW_EXTENSIONS:
        return source.load_raw(path, wb, settings.half_size, settings.max_pixels, settings.preview_max_edge)
    if ext in decode.RASTER_EXTENSIONS:
        return source.load_raster(path, wb, settings.max_pixels, settings.preview_max_edge)
    raise errors.ProcessingError(errors.UNSUPPORTED_FORMAT, f".{ext} files aren't supported.")


def clean_info(info: dict) -> dict:
    out = {}
    for k, v in info.items():
        if k in ("camMatrix", "mul", "shotMul"):
            continue
        if isinstance(v, dict):
            out[k] = {kk: (float(vv) if hasattr(vv, "item") else vv) for kk, vv in v.items()}
        else:
            out[k] = float(v) if hasattr(v, "item") else v
    return out


def exact_linear(cache: Cache, s3_factory, settings: Settings, key: str, ext: str, wb: WhiteBalance, metrics: dict):
    """The exact intermediate for (source, white balance): cache hit, or
    original (cached) → decode → cache."""
    edge = settings.preview_max_edge
    lin, info = cache.get_linear(key, wb, edge)
    if lin is not None:
        metrics["linearCache"] = "hit"
        return lin, info
    path = cache.source(s3_factory(), settings.bucket, key, ext, settings.max_file_bytes, metrics)
    t = time.perf_counter()
    src = _decode(path, ext, wb, settings)
    metrics["decodeMs"] = _ms(t)
    info = {**src.info, "kind": src.kind}
    info = {k: (float(v) if hasattr(v, "item") else v) for k, v in info.items()}
    cache.put_linear(key, wb, edge, src.linear, info)
    metrics["linearCache"] = "miss"
    return src.linear, info


def run_interactive(job: InteractiveJob, settings: Settings) -> dict:
    recipe = Recipe.model_validate(job.recipe)
    ext = job.extension.lower().lstrip(".")
    storage.validate_interactive_key(job.source_key)
    if job.mode not in ("final", "draft"):
        raise errors.ProcessingError(errors.INVALID_REQUEST, "mode must be 'final' or 'draft'.")
    cache = Cache(settings)
    if not cache.enabled:
        raise errors.ProcessingError(errors.INVALID_REQUEST, "Interactive editing needs the processor cache (PROCESSOR_CACHE_MAX_BYTES > 0).")
    s3_holder: dict = {}

    def s3_factory():
        if "c" not in s3_holder:
            s3_holder["c"] = storage.client(settings)
        return s3_holder["c"]

    metrics: dict = {}
    t_total = time.perf_counter()
    edge_full = settings.preview_max_edge
    edge = max(256, min(int(job.long_edge), edge_full))
    wb = recipe.whiteBalance
    approximate = False

    lin, info = (None, None)
    if edge < edge_full:
        # Drafts: the downscaled intermediate is cached too (resampling it
        # costs more than the whole draft render).
        lin, info = cache.get_linear(job.source_key, wb, edge)
        if lin is not None:
            metrics["linearCache"] = "hit"
    if lin is None:
        lin, info = cache.get_linear(job.source_key, wb, edge_full)
        if lin is not None:
            metrics["linearCache"] = "hit"
    if lin is not None:
        pass
    elif job.mode == "draft":
        base, binfo, bwb = cache.any_linear(job.source_key, edge_full)
        if base is not None:
            t = time.perf_counter()
            lin = approximate_wb(base, binfo, bwb, wb, binfo.get("kind", "raw"))
            info = binfo
            approximate = binfo.get("kind", "raw") == "raw"
            metrics["linearCache"] = "approximate" if approximate else "derived"
            metrics["wbApproxMs"] = _ms(t)
    if lin is None:
        lin, info = exact_linear(cache, s3_factory, settings, job.source_key, ext, wb, metrics)

    if edge < max(lin.shape[:2]):
        t = time.perf_counter()
        lin = source._resize(lin, edge)        # same antialiased resampling as the engine
        metrics["resizeMs"] = _ms(t)
        if not approximate:
            cache.put_linear(job.source_key, wb, edge, lin, info)

    t = time.perf_counter()
    rgb, stages = pipeline.render(lin, recipe)
    del lin
    metrics["editMs"] = _ms(t)
    metrics["stages"] = stages

    t = time.perf_counter()
    hist = histogram(rgb)
    metrics["histogramMs"] = _ms(t)

    t = time.perf_counter()
    buf = io.BytesIO()
    Image.fromarray(rgb).save(buf, "JPEG", quality=int(job.quality), subsampling="4:2:0", icc_profile=_srgb_icc())
    h, w = rgb.shape[:2]
    metrics["encodeMs"] = _ms(t)
    metrics["totalMs"] = _ms(t_total)
    from ..processing import peak_rss_mb
    metrics["peakRssMb"] = peak_rss_mb()
    return {
        "image": base64.b64encode(buf.getvalue()).decode("ascii"),
        "mime": "image/jpeg", "width": w, "height": h, "sizeBytes": buf.tell(),
        "mode": job.mode, "approximate": approximate,
        "histogram": hist,
        "source": clean_info(info or {}),
        "engineVersion": ENGINE_VERSION, "recipeVersion": RECIPE_VERSION,
        "metrics": metrics,
    }


def _srgb_icc() -> bytes:
    from ..preview import _SRGB_ICC
    return _SRGB_ICC


__all__ = ["InteractiveJob", "run_interactive", "histogram", "approximate_wb", "exact_linear", "colour"]
