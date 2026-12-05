"""Colour adjustments in OKLCh (perceptually uniform lightness/chroma/hue),
so changing colourfulness doesn't shift lightness or hue.

saturation  scales chroma uniformly: −100 → greyscale.
vibrance    scales chroma with a weight that favours low-chroma colours
            ((1 − C/0.25)² ) and, when increasing, protects skin hues
            (OKLab hue ≈ 25–85°, typical for skin across complexions) by 60%,
            so faces don't go orange while muted colours gain life.
Results are gamut-clipped to [0,1] linear sRGB.
"""
from __future__ import annotations

import numpy as np

from . import colour

F = np.float32
SKIN_HUE, SKIN_WIDTH = np.deg2rad(55.0), np.deg2rad(30.0)


def vibrance_saturation(disp_lin: np.ndarray, vibrance: float, saturation: float) -> np.ndarray:
    if vibrance == 0 and saturation == 0:
        return disp_lin
    lab = colour.linear_to_oklab(disp_lin)
    a, b = lab[..., 1], lab[..., 2]
    chroma = np.hypot(a, b)
    scale = np.ones_like(chroma)
    if vibrance:
        v = vibrance / 100.0
        weight = (1.0 - np.clip(chroma / 0.25, 0.0, 1.0)) ** 2
        if v > 0:
            hue = np.arctan2(b, a)
            d = (hue - SKIN_HUE + np.pi) % (2 * np.pi) - np.pi    # wrapped hue distance in [-π, π)
            skin = np.exp(-0.5 * (d / (SKIN_WIDTH / 1.5)) ** 2) * np.clip(chroma / 0.03, 0, 1)
            weight = weight * (1.0 - 0.6 * skin)
        scale = scale * (1.0 + v * weight)
    if saturation:
        scale = scale * (1.0 + saturation / 100.0)
    lab = np.stack([lab[..., 0], a * scale, b * scale], axis=-1).astype(F)
    return np.clip(colour.oklab_to_linear(lab), 0.0, 1.0).astype(F)
