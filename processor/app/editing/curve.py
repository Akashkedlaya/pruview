"""Tone curves: monotone piecewise-cubic interpolation (Fritsch & Carlson
1980) through validated control points, evaluated as a 4096-entry LUT on
sRGB-encoded values (the display-referred space photographers edit curves
in). Monotone interpolation never overshoots, so curves can't invert tones.
The identity curve is skipped entirely (exactly no change)."""
from __future__ import annotations

import numpy as np

from .recipe import is_identity_curve

LUT_SIZE = 4096


def monotone_cubic(points) -> np.ndarray:
    xs = np.array([p[0] for p in points], dtype=np.float64)
    ys = np.array([p[1] for p in points], dtype=np.float64)
    h = np.diff(xs)
    delta = np.diff(ys) / h
    n = len(xs)
    m = np.zeros(n)
    m[0], m[-1] = delta[0], delta[-1]
    for i in range(1, n - 1):
        if delta[i - 1] * delta[i] <= 0:
            m[i] = 0.0
        else:   # weighted harmonic mean keeps the interpolant monotone
            w1, w2 = 2 * h[i] + h[i - 1], h[i] + 2 * h[i - 1]
            m[i] = (w1 + w2) / (w1 / delta[i - 1] + w2 / delta[i])
    grid = np.linspace(0.0, 1.0, LUT_SIZE)
    k = np.clip(np.searchsorted(xs, grid, side="right") - 1, 0, n - 2)
    t = (grid - xs[k]) / h[k]
    h00, h10, h01, h11 = 2*t**3 - 3*t**2 + 1, t**3 - 2*t**2 + t, -2*t**3 + 3*t**2, t**3 - t**2
    lut = h00 * ys[k] + h10 * h[k] * m[k] + h01 * ys[k + 1] + h11 * h[k] * m[k + 1]
    return np.clip(lut, 0.0, 1.0).astype(np.float32)


def apply_lut(values: np.ndarray, lut: np.ndarray) -> np.ndarray:
    idx = np.clip(values, 0.0, 1.0) * (LUT_SIZE - 1)
    return np.interp(idx.ravel(), np.arange(LUT_SIZE), lut).reshape(values.shape).astype(np.float32)


def apply_curves(encoded: np.ndarray, curves) -> np.ndarray:
    """encoded: sRGB-encoded HxWx3 in [0,1]. Master first, then per channel."""
    out = encoded
    if not is_identity_curve(curves.master):
        out = apply_lut(out, monotone_cubic(curves.master))
    for c, pts in enumerate((curves.red, curves.green, curves.blue)):
        if not is_identity_curve(pts):
            out = out.copy() if out is encoded else out
            out[..., c] = apply_lut(out[..., c], monotone_cubic(pts))
    return out
