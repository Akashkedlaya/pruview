"""Light adjustments.

exposure            linear light: multiply by 2^EV (physically meaningful).
highlights/shadows  LOCAL, in EV: an edge-preserving (guided-filter) base of
                    perceptual lightness decides which regions are highlights
                    or shadows; those regions get up to ±1.5 EV of gain. The
                    gain is smooth across regions but respects edges, so local
                    contrast and detail are kept and halos are avoided.
whites/blacks       global, near the ends of the tonal range: shift the
                    brightest/darkest tones (smoothstep-weighted, monotone).
contrast            global S-curve on perceptual lightness pivoting at L*=50
                    (mid-grey): monotone for the full ±100 range.

Tonal changes are applied as a luminance ratio to RGB, so hue and
saturation are preserved. Everything stays unclipped until display().
"""
from __future__ import annotations

import numpy as np

from . import colour, filters

F = np.float32
MAX_LOCAL_EV = 1.5
CONTRAST_K = 0.45        # keeps the curve monotone at ±100 (min slope 0.1)
WHITES_RANGE = 0.12      # lightness units at ±100
BLACKS_RANGE = 0.08


def exposure(lin: np.ndarray, ev: float) -> np.ndarray:
    return lin if ev == 0 else (lin * F(2.0 ** ev)).astype(F)


def _apply_ratio(lin, y, y_new):
    ratio = y_new / np.maximum(y, F(1e-6))
    return (lin * ratio[..., None]).astype(F)


def highlights_shadows(lin: np.ndarray, highlights: float, shadows: float, guide=None, capture: dict | None = None) -> np.ndarray:
    """`guide("hs_ev")` supplies the EV gain map computed on the 2048 px pass
    (full-resolution tiles); `capture` records it on that pass."""
    if highlights == 0 and shadows == 0:
        return lin
    ev = guide("hs_ev") if guide is not None else None
    if ev is None:
        y = colour.luminance(lin)
        lp = colour.lightness(y)
        base = filters.guided(lp, lp, filters.px(lin, 0.02, 2), eps=0.01)
        w_hi = filters.smoothstep(0.55, 0.95, base)
        w_sh = 1.0 - filters.smoothstep(0.05, 0.50, base)
        ev = (MAX_LOCAL_EV * (highlights / 100.0 * w_hi + shadows / 100.0 * w_sh)).astype(F)
    if capture is not None:
        capture["hs_ev"] = ev
    return (lin * np.exp2(ev).astype(F)[..., None]).astype(F)


def _contrast_curve(x: np.ndarray, c: float) -> np.ndarray:
    """g(x) = x + 4kc·(x−½)·x·(1−x) on [0,1]; linear continuation above 1."""
    k = CONTRAST_K * c
    xi = np.clip(x, 0.0, 1.0)
    g = xi + 4 * k * (xi - 0.5) * xi * (1 - xi)
    slope_at_1 = 1 - 2 * k
    return np.where(x > 1.0, 1.0 + (x - 1.0) * slope_at_1, np.where(x < 0, x, g)).astype(F)


def tone_global(lin: np.ndarray, contrast: float, whites: float, blacks: float) -> np.ndarray:
    if contrast == 0 and whites == 0 and blacks == 0:
        return lin
    y = colour.luminance(lin)
    lp = colour.lightness(y)
    out = lp
    if whites:
        out = out + F(WHITES_RANGE * whites / 100.0) * filters.smoothstep(0.55, 1.0, out)
    if blacks:
        out = out + F(BLACKS_RANGE * blacks / 100.0) * (1.0 - filters.smoothstep(0.0, 0.40, np.maximum(out, 0)))
    if contrast:
        out = _contrast_curve(out, contrast / 100.0)
    return _apply_ratio(lin, y, colour.lightness_inv(out))


def display(lin: np.ndarray) -> np.ndarray:
    """Scene-referred → display-referred: clip to [0,1]. This is the same
    white point as the Phase 3 baseline; highlights pulled below 1.0 by the
    recipe (exposure/highlights/whites) keep their detail."""
    return np.clip(lin, 0.0, 1.0).astype(F)
