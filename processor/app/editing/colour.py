"""Colour-science helpers. All arrays are float32, shape (..., 3), linear
sRGB/Rec.709 primaries with D65 white unless stated otherwise.

References: IEC 61966-2-1 (sRGB), CIE 15 (L*), Ottosson 2020 (OKLab),
Kim et al. 2002 (Planckian locus approximation), Bradford CAT."""
from __future__ import annotations

import numpy as np

F = np.float32

# ── sRGB transfer function (IEC 61966-2-1) ─────────────────────────────

def srgb_encode(lin: np.ndarray) -> np.ndarray:
    lin = np.maximum(lin, 0)
    return np.where(lin <= 0.0031308, 12.92 * lin, 1.055 * np.power(lin, 1 / 2.4) - 0.055).astype(F)


def srgb_decode(v: np.ndarray) -> np.ndarray:
    v = np.asarray(v, dtype=F)
    return np.where(v <= 0.04045, v / 12.92, np.power((np.maximum(v, 0) + 0.055) / 1.055, 2.4)).astype(F)


# ── luminance and perceptual lightness ─────────────────────────────────

REC709_Y = np.array([0.2126, 0.7152, 0.0722], dtype=F)


def luminance(lin: np.ndarray) -> np.ndarray:
    return (lin @ REC709_Y).astype(F)


_EPS, _KAPPA = 216 / 24389, 24389 / 27


def lightness(y: np.ndarray) -> np.ndarray:
    """CIE L*/100 from relative luminance (Y=1 → 1.0). Unbounded above, so
    scene-referred values brighter than white stay > 1 (recoverable)."""
    y = np.maximum(y, 0)
    f = np.where(y > _EPS, np.cbrt(y), (_KAPPA * y + 16) / 116)
    return (1.16 * f - 0.16).astype(F)


def lightness_inv(lp: np.ndarray) -> np.ndarray:
    f = (np.asarray(lp, dtype=F) + 0.16) / 1.16
    return np.where(f ** 3 > _EPS, f ** 3, (116 * f - 16) / _KAPPA).astype(F)


# ── OKLab (Ottosson 2020) ──────────────────────────────────────────────

_M1 = np.array([[0.4122214708, 0.5363325363, 0.0514459929],
                [0.2119034982, 0.6806995451, 0.1073969566],
                [0.0883024619, 0.2817188376, 0.6299787005]], dtype=np.float64)
_M2 = np.array([[0.2104542553, 0.7936177850, -0.0040720468],
                [1.9779984951, -2.4285922050, 0.4505937099],
                [0.0259040371, 0.7827717662, -0.8086757660]], dtype=np.float64)
_M1_INV, _M2_INV = np.linalg.inv(_M1).astype(F), np.linalg.inv(_M2).astype(F)
_M1F, _M2F = _M1.astype(F), _M2.astype(F)


def linear_to_oklab(lin: np.ndarray) -> np.ndarray:
    return (np.cbrt(lin @ _M1F.T) @ _M2F.T).astype(F)


def oklab_to_linear(lab: np.ndarray) -> np.ndarray:
    return ((lab @ _M2_INV.T) ** 3 @ _M1_INV.T).astype(F)


# ── illuminants: Planckian locus with tint, Bradford adaptation ────────

def planckian_xy(t: float) -> tuple[float, float]:
    """CIE 1931 xy of a blackbody at t Kelvin (Kim et al. 2002, 1667–25000 K)."""
    t = float(np.clip(t, 1667.0, 25000.0))
    if t <= 4000:
        x = -0.2661239e9 / t**3 - 0.2343589e6 / t**2 + 0.8776956e3 / t + 0.179910
    else:
        x = -3.0258469e9 / t**3 + 2.1070379e6 / t**2 + 0.2226347e3 / t + 0.240390
    if t <= 2222:
        y = -1.1063814 * x**3 - 1.34811020 * x**2 + 2.18555832 * x - 0.20219683
    elif t <= 4000:
        y = -0.9549476 * x**3 - 1.37418593 * x**2 + 2.09137015 * x - 0.16748867
    else:
        y = 3.0817580 * x**3 - 5.87338670 * x**2 + 3.75112997 * x - 0.37001483
    return x, y


def daylight_xy(t: float) -> tuple[float, float]:
    """CIE daylight locus (CIE 15), 4000–25000 K. D65 = 6504 K."""
    t = float(np.clip(t, 4000.0, 25000.0))
    if t <= 7000:
        x = -4.6070e9 / t**3 + 2.9678e6 / t**2 + 0.09911e3 / t + 0.244063
    else:
        x = -2.0064e9 / t**3 + 1.9018e6 / t**2 + 0.24748e3 / t + 0.237040
    return x, -3.000 * x**2 + 2.870 * x - 0.275


def reference_xy(t: float) -> tuple[float, float]:
    """Neutral (tint 0) white for temperature t: the blackbody locus for
    warm light, the CIE daylight locus from 4000 K up (so 6504 K is exactly
    D65), blended smoothly over 3500–4500 K."""
    if t <= 3500:
        return planckian_xy(t)
    if t >= 4500:
        return daylight_xy(t)
    w = (t - 3500) / 1000.0
    w = w * w * (3 - 2 * w)
    (x0, y0), (x1, y1) = planckian_xy(t), daylight_xy(t)
    return x0 + (x1 - x0) * w, y0 + (y1 - y0) * w


def _xy_to_uv(x, y):
    d = -2 * x + 12 * y + 3
    return 4 * x / d, 6 * y / d


def _uv_to_xy(u, v):
    d = 2 * u - 8 * v + 4
    return 3 * u / d, 2 * v / d


# Tint ±100 moves the illuminant ±0.02 Duv off the reference locus (CIE 1960
# uv). A greener illuminant (+Duv) is neutralised by adding magenta, so
# positive tint → more magenta image, like common raw editors.
DUV_PER_TINT = 0.02 / 100


def illuminant_xyz(t: float, tint: float) -> np.ndarray:
    x, y = reference_xy(t)
    u, v = _xy_to_uv(x, y)
    u1, v1 = _xy_to_uv(*reference_xy(t + 1.0))
    u0, v0 = _xy_to_uv(*reference_xy(t - 1.0))
    du, dv = u1 - u0, v1 - v0
    n = np.hypot(du, dv) or 1.0
    nu, nv = -dv / n, du / n
    if nv < 0:                      # normal pointing towards green (+v)
        nu, nv = -nu, -nv
    duv = tint * DUV_PER_TINT
    x2, y2 = _uv_to_xy(u + nu * duv, v + nv * duv)
    return np.array([x2 / y2, 1.0, (1 - x2 - y2) / y2], dtype=np.float64)


_XYZ_TO_SRGB = np.array([[3.2404542, -1.5371385, -0.4985314],
                         [-0.9692660, 1.8760108, 0.0415560],
                         [0.0556434, -0.2040259, 1.0572252]], dtype=np.float64)
_SRGB_TO_XYZ = np.linalg.inv(_XYZ_TO_SRGB)
_BRADFORD = np.array([[0.8951, 0.2664, -0.1614], [-0.7502, 1.7135, 0.0367], [0.0389, -0.0685, 1.0296]])
D65_XYZ = np.array([0.95047, 1.0, 1.08883])


def bradford_adapt_matrix(src_white_xyz: np.ndarray, dst_white_xyz: np.ndarray = D65_XYZ) -> np.ndarray:
    """3x3 matrix acting on linear sRGB: colours seen under src_white are
    re-rendered as they would appear under dst_white (von Kries in Bradford
    cone space)."""
    s = _BRADFORD @ src_white_xyz
    d = _BRADFORD @ dst_white_xyz
    m_xyz = np.linalg.inv(_BRADFORD) @ np.diag(d / s) @ _BRADFORD
    return (_XYZ_TO_SRGB @ m_xyz @ _SRGB_TO_XYZ).astype(F)
