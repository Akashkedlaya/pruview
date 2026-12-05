"""Detail: noise reduction (early) and sharpening (last).

Order matters: noise reduction runs right after exposure, BEFORE tone,
local-contrast and sharpening, so later steps don't amplify noise; output
sharpening runs LAST, at the final size, and is masked away from flat areas
so it sharpens edges without re-amplifying the noise NR removed.

luminance NR  edge-preserving guided filter on OKLab L (radius 1–3 px at
              preview size, ε grows with strength), blended by strength.
colour NR     chroma (OKLab a, b) smoothed with a wider guided filter using
              L as the guide, so colour blotches go but colour edges stay.
sharpening    unsharp mask on sRGB luma (σ ≈ 0.05% of the long edge, ~1 px
              at 2048), soft-limited to ±0.05, edge-masked, added equally to
              R, G and B (no colour fringes).
"""
from __future__ import annotations

import cv2
import numpy as np

from . import colour, filters

F = np.float32


def noise_reduction(lin: np.ndarray, luminance: float, chroma: float) -> np.ndarray:
    if luminance == 0 and chroma == 0:
        return lin
    lab = colour.linear_to_oklab(np.maximum(lin, 0))
    L = lab[..., 0]
    if luminance:
        n = luminance / 100.0
        den = filters.guided(L, L, 1 + 2 * n * filters.px(lin, 0.0008, 1), eps=(0.006 + 0.03 * n) ** 2)
        lab[..., 0] = L + F(min(1.0, 1.2 * n)) * (den - L)
    if chroma:
        n = chroma / 100.0
        r = 1 + 4 * n * filters.px(lin, 0.0015, 1)
        for c in (1, 2):
            sm = filters.guided(lab[..., 0], lab[..., c], r, eps=(0.02 + 0.08 * n) ** 2)
            lab[..., c] = lab[..., c] + F(min(1.0, 1.2 * n)) * (sm - lab[..., c])
    return colour.oklab_to_linear(lab)


def sharpen(encoded: np.ndarray, amount: float) -> np.ndarray:
    if amount == 0:
        return encoded
    luma = (encoded @ np.array([0.299, 0.587, 0.114], dtype=F)).astype(F)
    sigma = filters.px(encoded, 0.0005, 0.6)
    detail = luma - filters.gaussian(luma, sigma)
    gx = cv2.Sobel(luma, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(luma, cv2.CV_32F, 0, 1, ksize=3)
    edges = filters.smoothstep(0.02, 0.12, np.hypot(gx, gy) / 4.0)
    boost = F(1.6 * amount / 100.0) * filters.soft_limit(detail, 0.05) * edges
    return np.clip(encoded + boost[..., None], 0.0, 1.0).astype(F)
