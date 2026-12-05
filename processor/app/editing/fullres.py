"""Full-resolution rendering (Phase 5).

Same algorithms and order as pipeline.render, at the photo's full usable
resolution, from the ORIGINAL file:

  1. Decode the RAW with a full demosaic (AHD) to 16-bit linear — the same
     colour pipeline and white balance as the preview path, no gamma, no
     auto-bright, unclipped.
  2. Preview pass (2048 px): computes whole-image statistics (the dehaze
     airlight) exactly as the edited preview does.
  3. Tiled pass: the frame is processed in tiles with a recipe-dependent
     halo (overlap) wider than the largest filter in use, then cropped and
     stitched. Every tile uses the WHOLE frame's long edge for its radii
     (filters.REFERENCE_LONG_EDGE), so a tile renders exactly as that region
     of a whole-frame render would, and clarity/texture/sharpening/noise
     reduction scale the same way as in the 2048 px preview.

Peak memory is bounded by the 16-bit frame + one tile of float32 working
data, independent of how many photos are in the project.
"""
from __future__ import annotations

import math

import numpy as np

from .. import decode, errors
from . import colour, filters, pipeline, source, whitebalance
from .recipe import Recipe


GUIDED_MAPS = ("hs_ev", "clarity_base", "dehaze_t")


def required_halo(recipe: Recipe, long_edge: int) -> int:
    """Widest spatial influence (in px) of the operations still computed at
    full resolution. Highlights/shadows, clarity and dehaze use maps from the
    2048 px pass (resampled, no halo needed); guided filters run two box
    passes (2r); Gaussians reach ~4σ."""
    L, P, D = recipe.light, recipe.presence, recipe.detail
    frac = 0.002                                    # sharpening (σ 0.05%) + Sobel, always cheap to include
    if P.texture:
        frac = max(frac, 4 * 0.001)
    if D.luminanceNoiseReduction or D.colorNoiseReduction:
        frac = max(frac, 2 * 4 * 0.0015)
    return int(math.ceil(frac * long_edge * 1.15)) + 8


def _tiles(h: int, w: int, core: int, halo: int):
    for y0 in range(0, h, core):
        for x0 in range(0, w, core):
            y1, x1 = min(y0 + core, h), min(x0 + core, w)
            yield (y0, y1, x0, x1), (max(0, y0 - halo), min(h, y1 + halo), max(0, x0 - halo), min(w, x1 + halo))


def resample_map(low: np.ndarray, h: int, w: int, y0: int, y1: int, x0: int, x1: int) -> np.ndarray:
    """Exact (floating-point) separable bilinear resampling of a low-res map
    covering the whole h×w frame, at the pixel centres of the full-res block
    [y0:y1, x0:x1]; edges replicate. (cv2.remap uses 1/32-step fixed-point
    weights, which is measurably less precise.)"""
    low = np.asarray(low, dtype=np.float32)
    hl, wl = low.shape

    def axis(start, stop, n_full, n_low):
        c = (np.arange(start, stop, dtype=np.float64) + 0.5) * (n_low / n_full) - 0.5
        c = np.clip(c, 0, n_low - 1)
        i0 = np.minimum(np.floor(c).astype(np.int64), max(n_low - 2, 0))
        frac = (c - i0).astype(np.float32)
        return i0, np.minimum(i0 + 1, n_low - 1), frac

    r0, r1, fy = axis(y0, y1, h, hl)
    c0, c1, fx = axis(x0, x1, w, wl)
    rows = low[r0] * (1 - fy)[:, None] + low[r1] * fy[:, None]
    return (rows[:, c0] * (1 - fx) + rows[:, c1] * fx).astype(np.float32)


def render_tiled(tile_linear, h: int, w: int, recipe: Recipe, *, airlight=None, maps: dict | None = None, core: int = 1024) -> tuple[np.ndarray, dict]:
    """tile_linear(y0, y1, x0, x1) → float32 linear block. Returns uint8 HxWx3."""
    long_edge = max(h, w)
    halo = required_halo(recipe, long_edge)
    out = np.empty((h, w, 3), dtype=np.uint8)
    token = filters.REFERENCE_LONG_EDGE.set(long_edge)
    tiles = 0
    maps = maps or {}
    try:
        for (y0, y1, x0, x1), (ey0, ey1, ex0, ex1) in _tiles(h, w, core, halo):
            def guide(name, _b=(ey0, ey1, ex0, ex1)):
                low = maps.get(name)
                return None if low is None else resample_map(low, h, w, *_b)
            block, _ = pipeline.render(tile_linear(ey0, ey1, ex0, ex1), recipe, airlight=airlight, guide=guide)
            out[y0:y1, x0:x1] = block[y0 - ey0:y1 - ey0, x0 - ex0:x1 - ex0]
            tiles += 1
    finally:
        filters.REFERENCE_LONG_EDGE.reset(token)
    return out, {"tiles": tiles, "tileCore": core, "haloPx": halo}


def render_full(local: str, ext: str, recipe: Recipe, *, max_pixels: int, preview_edge: int, tile_core: int, timings: dict):
    """Returns (uint8 HxWx3 sRGB, info)."""
    import time
    t = time.perf_counter()
    if ext in decode.RAW_EXTENSIONS:
        rgb16, gain, adapt, info = source.decode_raw_u16(local, recipe.whiteBalance, False, max_pixels)
        scale = np.float32(gain / 65535.0)

        def tile_linear(y0, y1, x0, x1):
            block = rgb16[y0:y1, x0:x1].astype(np.float32)
            block *= scale
            return (block @ adapt.T).astype(np.float32) if adapt is not None else block

        def preview_linear():
            lin = source._resize_u16(rgb16, float(scale), preview_edge)
            return (lin @ adapt.T).astype(np.float32) if adapt is not None else lin
        h, w = rgb16.shape[:2]
    elif ext in decode.RASTER_EXTENSIONS:
        img, info = decode.decode_raster(local, max_pixels)
        arr = np.asarray(img, dtype=np.uint8)
        del img
        adapt = whitebalance.raster_adaptation(recipe.whiteBalance.temperature, recipe.whiteBalance.tint) \
            if recipe.whiteBalance.mode == "custom" else None
        info = {**info, "wbMethod": "raster_adaptation" if adapt is not None else "as_shot"}

        def tile_linear(y0, y1, x0, x1):
            block = colour.srgb_decode(arr[y0:y1, x0:x1].astype(np.float32) / 255.0)
            return (block @ adapt.T).astype(np.float32) if adapt is not None else block

        def preview_linear():
            lin = source._resize(colour.srgb_decode(arr.astype(np.float32) / 255.0), preview_edge)
            return (lin @ adapt.T).astype(np.float32) if adapt is not None else lin
        h, w = arr.shape[:2]
    else:
        raise errors.ProcessingError(errors.UNSUPPORTED_FORMAT, f".{ext} files aren't supported.")
    timings["decodeMs"] = int((time.perf_counter() - t) * 1000)

    t = time.perf_counter()
    airlight, maps = None, {}
    L, P = recipe.light, recipe.presence
    if L.highlights or L.shadows or P.clarity or P.dehaze:
        # 2048 px pass: whole-image statistics + low-frequency maps, computed
        # exactly as the edited preview computes them.
        capture: dict = {}
        pipeline.render(preview_linear(), recipe, capture=capture)
        airlight = np.asarray(capture["airlight"], dtype=np.float32) if "airlight" in capture else None
        maps = {k: capture[k] for k in GUIDED_MAPS if k in capture}
    timings["statsMs"] = int((time.perf_counter() - t) * 1000)

    t = time.perf_counter()
    out, tinfo = render_tiled(tile_linear, h, w, recipe, airlight=airlight, maps=maps, core=tile_core)
    timings["editMs"] = int((time.perf_counter() - t) * 1000)
    info.update(tinfo, outputWidth=w, outputHeight=h)
    return out, info
