"""Spatial filters. All radii are given as a fraction of the image's long
edge, so results scale consistently from previews to full resolution."""
from __future__ import annotations

import contextvars

import cv2
import numpy as np

F = np.float32

# When a large image is rendered in tiles, every tile must use the radii of
# the WHOLE image, not of the tile. The tiled renderer sets this to the full
# image's long edge; otherwise the array's own size is used.
REFERENCE_LONG_EDGE: contextvars.ContextVar[int | None] = contextvars.ContextVar("reference_long_edge", default=None)


def px(image: np.ndarray, fraction: float, minimum: float = 1.0) -> float:
    ref = REFERENCE_LONG_EDGE.get() or max(image.shape[:2])
    return max(minimum, fraction * ref)


def gaussian(img: np.ndarray, sigma: float) -> np.ndarray:
    return cv2.GaussianBlur(img, (0, 0), sigmaX=float(sigma), borderType=cv2.BORDER_REFLECT)


def box(img: np.ndarray, r: int) -> np.ndarray:
    k = 2 * int(r) + 1
    return cv2.boxFilter(img, -1, (k, k), normalize=True, borderType=cv2.BORDER_REFLECT)


def guided(guide: np.ndarray, src: np.ndarray, r: float, eps: float) -> np.ndarray:
    """Edge-preserving guided filter (He, Sun & Tang 2010) with a grey guide.
    Smooths src while keeping edges present in guide — used for tonal
    masks, clarity and noise reduction to avoid halos."""
    r = max(1, int(round(r)))
    g, s = guide.astype(F), src.astype(F)
    mean_g, mean_s = box(g, r), box(s, r)
    cov = box(g * s, r) - mean_g * mean_s
    var = box(g * g, r) - mean_g * mean_g
    a = cov / (var + F(eps))
    b = mean_s - a * mean_g
    return (box(a, r) * g + box(b, r)).astype(F)


def min_filter(img: np.ndarray, r: int) -> np.ndarray:
    k = 2 * int(r) + 1
    return cv2.erode(img, cv2.getStructuringElement(cv2.MORPH_RECT, (k, k)), borderType=cv2.BORDER_REFLECT)


def smoothstep(e0: float, e1: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return (t * t * (3 - 2 * t)).astype(F)


def soft_limit(x: np.ndarray, limit: float) -> np.ndarray:
    """Bounds a detail signal smoothly to ±limit (tanh) — caps overshoot,
    which is what keeps sharpening/clarity halos small."""
    return (limit * np.tanh(x / limit)).astype(F)
