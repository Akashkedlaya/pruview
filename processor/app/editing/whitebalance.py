"""White balance from the camera's own colour data.

For RAW files, a (temperature, tint) setting is converted into per-channel
camera multipliers using the camera's XYZ→camera matrix (from LibRaw /
Adobe DNG colour data):  cam_white = M · XYZ_illuminant,  mul = 1/cam_white,
normalised to green. These multipliers are applied by LibRaw in the linear
camera space, before demosaicing and colour conversion — the physically
correct stage. "As shot" uses the multipliers recorded by the camera.
"""
from __future__ import annotations

import numpy as np

from . import colour


def camera_matrix(raw) -> np.ndarray | None:
    m = np.array(raw.rgb_xyz_matrix, dtype=np.float64)[:3]
    if not np.isfinite(m).all() or np.abs(m).sum() < 1e-6:
        return None
    return m


def multipliers_for(matrix: np.ndarray, temperature: float, tint: float) -> np.ndarray:
    cam_white = matrix @ colour.illuminant_xyz(temperature, tint)
    if np.any(cam_white <= 0):
        raise ValueError("camera matrix gives a non-physical white for this temperature")
    mul = 1.0 / cam_white
    return mul / mul[1]


def as_shot_multipliers(raw) -> np.ndarray | None:
    wb = np.array(raw.camera_whitebalance[:3], dtype=np.float64)
    if not np.isfinite(wb).all() or wb.min() <= 0:
        return None
    return wb / wb[1]


def estimate_temperature(matrix: np.ndarray, mul: np.ndarray) -> dict:
    """Finds the (temperature, tint) whose multipliers best match `mul`
    (coarse log-spaced grid, then a local refinement). Used to show "as shot
    ≈ 5200 K" and as the starting point for custom white balance."""
    target = np.log(mul[[0, 2]] / mul[1])

    def err(t, tint):
        m = multipliers_for(matrix, t, tint)
        return float(np.sum((np.log(m[[0, 2]]) - target) ** 2))

    best = (float("inf"), 5500.0, 0.0)
    for t in np.geomspace(2000, 12000, 60):
        for tint in np.linspace(-100, 100, 21):
            try:
                e = err(t, tint)
            except ValueError:
                continue
            if e < best[0]:
                best = (e, t, tint)
    _, t, tint = best
    for step_t, step_i in ((0.03, 5.0), (0.01, 1.0), (0.003, 0.25)):
        for _ in range(12):
            moved = False
            for dt, di in ((1 + step_t, 0), (1 / (1 + step_t), 0), (1, step_i), (1, -step_i)):
                nt, ni = float(np.clip(t * dt, 2000, 12000)), float(np.clip(tint + di, -100, 100))
                try:
                    e = err(nt, ni)
                except ValueError:
                    continue
                if e < best[0]:
                    best, t, tint, moved = (e, nt, ni), nt, ni, True
            if not moved:
                break
    return {"temperature": int(round(t / 10) * 10), "tint": round(tint, 1), "fitError": round(best[0], 6)}


def raster_adaptation(temperature: float, tint: float) -> np.ndarray:
    """JPEG/PNG have no sensor data, so white balance is a chromatic
    adaptation on the rendered image: the image white is assumed to be D65
    (6504 K), and choosing temperature T re-renders it as if the scene
    light had been T (lower T → cooler image, like RAW)."""
    return colour.bradford_adapt_matrix(colour.illuminant_xyz(temperature, tint), colour.D65_XYZ)
