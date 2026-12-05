"""Presence: texture, clarity, dehaze (display-referred linear in [0,1]).

texture  fine-scale detail (σ ≈ 0.1% of the long edge) added to OKLab L,
         soft-limited to ±0.04 so strong edges don't ring.
clarity  mid-scale local contrast: L minus an edge-preserving guided-filter
         base (radius ≈ 3% of the long edge), weighted towards midtones and
         soft-limited to ±0.10 — the guided base is what prevents halos.
dehaze   dark channel prior (He, Sun & Tang 2009): estimate airlight A from
         the haziest pixels, transmission t = 1 − ω·dark(I/A), refined with a
         guided filter, then J = (I − A)/max(t, 0.1) + A. Strength scales ω.
         Negative values add uniform haze. Airlight colour is pulled halfway
         to neutral to limit colour casts.
Positive values increase, negative decrease; 0 is an exact no-op.
"""
from __future__ import annotations

import numpy as np

from . import colour, filters

F = np.float32


def _with_lightness(disp_lin, fn):
    lab = colour.linear_to_oklab(disp_lin)
    lab[..., 0] = fn(lab[..., 0])
    return np.clip(colour.oklab_to_linear(lab), 0.0, 1.0).astype(F)


def texture(disp_lin: np.ndarray, amount: float) -> np.ndarray:
    if amount == 0:
        return disp_lin
    sigma = filters.px(disp_lin, 0.001, 0.8)
    k = 0.9 * amount / 100.0

    def fn(L):
        fine = L - filters.gaussian(L, sigma)
        return L + F(k) * filters.soft_limit(fine, 0.04)
    return _with_lightness(disp_lin, fn)


def clarity(disp_lin: np.ndarray, amount: float, guide=None, capture: dict | None = None) -> np.ndarray:
    """`guide("clarity_base")` supplies the smooth base layer from the 2048 px
    pass for full-resolution tiles; detail = full-res L − that base."""
    if amount == 0:
        return disp_lin
    r = filters.px(disp_lin, 0.03, 4)
    k = 0.9 * amount / 100.0

    def fn(L):
        base = guide("clarity_base") if guide is not None else None
        if base is None:
            base = filters.guided(L, L, r, eps=0.004)
        if capture is not None:
            capture["clarity_base"] = base
        detail = filters.soft_limit(L - base, 0.10)
        mid = np.clip(4.0 * L * (1.0 - L), 0.0, 1.0)
        return L + F(k) * detail * mid
    return _with_lightness(disp_lin, fn)


def estimate_airlight(enc: np.ndarray, patch: int) -> np.ndarray:
    """Airlight A: mean colour of the 0.1% haziest pixels (dark channel),
    pulled halfway to neutral. A whole-image statistic — the tiled renderer
    computes it once on a downscaled pass and passes it to every tile."""
    dark = filters.min_filter(enc.min(axis=2), patch)
    n = max(1, int(dark.size * 0.001))
    idx = np.argpartition(dark.ravel(), -n)[-n:]
    A = enc.reshape(-1, 3)[idx].mean(axis=0)
    return np.clip(0.5 * A + 0.5 * A.mean(), 0.05, 1.0).astype(F)


def dehaze(disp_lin: np.ndarray, amount: float, airlight: np.ndarray | None = None, capture: dict | None = None, guide=None) -> np.ndarray:
    if amount == 0:
        return disp_lin
    enc = colour.srgb_encode(disp_lin)                       # DCP is defined on display values
    if amount < 0:
        t = 1.0 + 0.5 * amount / 100.0                       # 0.5..1
        haze = np.float32(0.85)
        out = enc * F(t) + haze * F(1 - t)
        return colour.srgb_decode(np.clip(out, 0, 1))
    omega = 0.95 * amount / 100.0
    patch = int(filters.px(disp_lin, 0.0075, 3))
    A = np.asarray(airlight, dtype=F) if airlight is not None else estimate_airlight(enc, patch)
    if capture is not None:
        capture["airlight"] = A.tolist()
    t = guide("dehaze_t") if guide is not None else None
    if t is None:
        t = 1.0 - F(omega) * filters.min_filter((enc / A).min(axis=2), patch)
        grey = colour.luminance(enc)
        t = np.maximum(filters.guided(grey, t.astype(F), filters.px(disp_lin, 0.02, 4), eps=1e-3), 0.1)
    if capture is not None:
        capture["dehaze_t"] = t
    out = (enc - A) / t[..., None] + A
    return colour.srgb_decode(np.clip(out, 0.0, 1.0))
