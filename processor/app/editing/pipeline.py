"""The editing pipeline — fixed, documented order.

 1. Decode original (source.py)        linear float32, white balance applied by
                                         LibRaw in camera space (RAW) or by
                                         chromatic adaptation (JPEG/PNG)
 2. Resize to output size               antialiased Lanczos (as baseline), unclipped
 3. Baseline normalisation + exposure   linear: × baseline gain × 2^EV
 4. Noise reduction                     OKLab, before anything amplifies noise
 5. Highlights / shadows                local EV gain from guided lightness base
 6. Whites / blacks / contrast          global curves on perceptual lightness
 7. Display mapping                     clip to [0,1] (baseline white point)
 8. Dehaze                              dark channel prior
 9. Clarity, texture                    OKLab L, edge-aware / soft-limited
10. Vibrance, saturation                OKLCh chroma
11. sRGB encode (IEC 61966-2-1)
12. Tone curves                         master, then R, G, B (sRGB-encoded)
13. Output sharpening                   edge-masked, last
14. Quantise to 8 bit                   round-to-nearest

Every adjustment at its neutral value is skipped entirely, so a neutral
recipe is: decode → normalise → clip → encode — the Phase 3 baseline.
All operations are deterministic (no randomness, fixed parameters).
"""
from __future__ import annotations

import time

import numpy as np

from . import colour, curve, ops_colour, ops_detail, ops_light, ops_presence
from .recipe import Recipe


def render(linear: np.ndarray, recipe: Recipe, *, airlight=None, capture: dict | None = None, guide=None) -> tuple[np.ndarray, dict]:
    """linear: float32 HxWx3 (already decoded, white-balanced, resized and
    baseline-normalised). Returns (uint8 HxWx3 sRGB, per-stage timings ms).
    Full-resolution rendering is two-scale: a 2048 px pass runs with
    `capture` and records the whole-image airlight plus the low-frequency
    maps (highlight/shadow EV gain, clarity base, dehaze transmission); each
    full-resolution tile then runs with `airlight` and `guide`, which
    returns those maps resampled to the tile."""
    timings: dict[str, int] = {}
    t = time.perf_counter()

    def mark(name):
        nonlocal t
        now = time.perf_counter()
        timings[name] = int((now - t) * 1000)
        t = now

    L, C, P, D = recipe.light, recipe.color, recipe.presence, recipe.detail
    img = ops_light.exposure(linear, L.exposure);                                    mark("exposureMs")
    img = ops_detail.noise_reduction(img, D.luminanceNoiseReduction, D.colorNoiseReduction); mark("noiseReductionMs")
    img = ops_light.highlights_shadows(img, L.highlights, L.shadows, guide=guide, capture=capture);               mark("highlightsShadowsMs")
    img = ops_light.tone_global(img, L.contrast, L.whites, L.blacks);               mark("toneMs")
    img = ops_light.display(img)
    img = ops_presence.dehaze(img, P.dehaze, airlight=airlight, capture=capture, guide=guide);                                        mark("dehazeMs")
    img = ops_presence.clarity(img, P.clarity, guide=guide, capture=capture)
    img = ops_presence.texture(img, P.texture);                                      mark("clarityTextureMs")
    img = ops_colour.vibrance_saturation(img, C.vibrance, C.saturation);            mark("colourMs")
    enc = colour.srgb_encode(img)
    enc = curve.apply_curves(enc, recipe.toneCurve);                                 mark("curveMs")
    enc = ops_detail.sharpen(enc, D.sharpness);                                      mark("sharpenMs")
    out = np.clip(np.rint(enc * 255.0), 0, 255).astype(np.uint8);                    mark("quantiseMs")
    if not np.isfinite(enc).all():
        raise ValueError("non-finite values in rendered image")
    return out, timings
