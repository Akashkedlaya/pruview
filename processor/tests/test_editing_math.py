"""Editing engine — mathematical behaviour on synthetic images."""
import numpy as np
import pytest
from pydantic import ValidationError

from app.editing import colour, curve, ops_colour, ops_detail, ops_light, ops_presence, pipeline, whitebalance
from app.editing.recipe import Recipe

F = np.float32
rng = np.random.default_rng(1234)


def flat(v, h=64, w=96):
    return np.full((h, w, 3), v, dtype=F)


def ramp(h=64, w=512):
    x = np.linspace(0, 1, w, dtype=F)
    return np.repeat(np.repeat(x[None, :, None], h, 0), 3, 2)


def step(lo=0.05, hi=0.6, h=64, w=200):
    img = flat(lo, h, w)
    img[:, w // 2:] = hi
    return img


def textured(base=0.18, amp=0.03, h=128, w=128):
    yy, xx = np.mgrid[0:h, 0:w]
    pat = np.sin(xx / 2.0) * np.sin(yy / 2.0)
    return np.clip(base + amp * pat[..., None] * np.ones(3), 0, 1).astype(F)


def L(img):
    return colour.linear_to_oklab(img)[..., 0]


def chroma(img):
    lab = colour.linear_to_oklab(img)
    return np.hypot(lab[..., 1], lab[..., 2])


# ── recipe validation ─────────────────────────────────────────────────

def test_default_recipe_is_neutral():
    r = Recipe()
    assert r.whiteBalance.mode == "as_shot" and r.light.exposure == 0 and r.toneCurve.master == ((0, 0), (1, 1))


@pytest.mark.parametrize("bad", [
    {"light": {"exposure": 5.01}},
    {"light": {"contrast": -101}},
    {"light": {"exposure": float("nan")}},
    {"light": {"shadows": float("inf")}},
    {"detail": {"sharpness": -1}},
    {"light": {"brightness": 10}},                                      # unknown field
    {"unsupported": 1},
    {"whiteBalance": {"mode": "custom"}},                               # missing temperature
    {"whiteBalance": {"mode": "custom", "temperature": 1500}},          # out of range
    {"whiteBalance": {"mode": "as_shot", "temperature": 5000}},         # temperature without custom
    {"whiteBalance": {"mode": "auto"}},
    {"toneCurve": {"master": [[0, 0]]}},                                # too few points
    {"toneCurve": {"master": [[0, 0], [0.5, 0.6], [0.4, 0.7], [1, 1]]}},  # not increasing
    {"toneCurve": {"red": [[0, 0], [1, 1.2]]}},                         # out of range
    {"toneCurve": {"green": [[0.1, 0], [1, 1]]}},                       # must start at 0
    {"recipeVersion": 2},
    {"engineVersion": "pruview-edit-2.0.0"},
])
def test_invalid_recipes_are_rejected(bad):
    with pytest.raises(ValidationError):
        Recipe.model_validate(bad)


def test_partial_recipe_fills_neutral_defaults():
    r = Recipe.model_validate({"light": {"exposure": 1}, "whiteBalance": {"mode": "custom", "temperature": 4000, "tint": 10}})
    assert r.light.exposure == 1 and r.light.contrast == 0 and r.color.vibrance == 0


# ── colour science ────────────────────────────────────────────────────

def test_colour_round_trips():
    x = rng.random((50, 3)).astype(F)
    assert np.allclose(colour.srgb_decode(colour.srgb_encode(x)), x, atol=1e-5)
    assert np.allclose(colour.oklab_to_linear(colour.linear_to_oklab(x)), x, atol=1e-4)
    y = np.linspace(0, 2, 101).astype(F)
    assert np.allclose(colour.lightness_inv(colour.lightness(y)), y, atol=1e-5)


def test_reference_white_6504k_is_d65_and_locus_is_continuous():
    x, y = colour.reference_xy(6504)
    assert abs(x - 0.3127) < 0.0005 and abs(y - 0.3290) < 0.0005
    xs = [colour.reference_xy(t) for t in range(3000, 5001, 10)]
    steps = [np.hypot(a[0] - b[0], a[1] - b[1]) for a, b in zip(xs, xs[1:])]
    assert max(steps) < 0.0015, "no jump where blackbody and daylight loci meet"


# ── light ─────────────────────────────────────────────────────────────

def test_exposure_is_linear_ev():
    img = flat(0.1)
    assert np.allclose(ops_light.exposure(img, 1.0), 0.2) and np.allclose(ops_light.exposure(img, -1.0), 0.05)
    assert ops_light.exposure(img, 0) is img


def test_contrast_pivots_at_midgrey():
    img = ramp()
    out = ops_light.tone_global(img, 60, 0, 0)
    lp_in, lp_out = colour.lightness(colour.luminance(img)), colour.lightness(colour.luminance(out))
    mid = np.argmin(np.abs(lp_in[0] - 0.5))
    assert abs(lp_out[0, mid] - 0.5) < 0.01
    assert lp_out[0, mid // 2] < lp_in[0, mid // 2]          # darks darker
    assert lp_out[0, (mid + 512) // 2] > lp_in[0, (mid + 512) // 2]
    assert np.all(np.diff(lp_out[0]) >= -1e-6), "monotone"
    assert np.all(np.diff(colour.lightness(colour.luminance(ops_light.tone_global(img, 100, 0, 0)))[0]) >= -1e-6)


def test_highlights_and_shadows_target_their_regions():
    img = step(0.02, 0.7)
    sh = ops_light.highlights_shadows(img, 0, 100)
    hi = ops_light.highlights_shadows(img, -100, 0)
    dark, bright = (slice(None), slice(0, 60)), (slice(None), slice(140, 200))
    assert sh[dark].mean() / img[dark].mean() > 2.0 and sh[bright].mean() / img[bright].mean() < 1.15
    assert hi[bright].mean() / img[bright].mean() < 0.6 and hi[dark].mean() / img[dark].mean() > 0.9
    # guided base respects the edge: no bright halo bleeding into the dark side
    assert sh[:, 90:100].mean() < 4 * img[:, 90:100].mean()


def test_whites_and_blacks_act_near_the_ends():
    img = ramp()
    lp = colour.lightness(colour.luminance(img))[0]
    w = colour.lightness(colour.luminance(ops_light.tone_global(img, 0, 100, 0)))[0]
    b = colour.lightness(colour.luminance(ops_light.tone_global(img, 0, 0, -100)))[0]
    i_hi, i_mid, i_lo = np.argmin(abs(lp - 0.9)), np.argmin(abs(lp - 0.45)), np.argmin(abs(lp - 0.1))
    assert w[i_hi] - lp[i_hi] > 0.05 and abs(w[i_mid] - lp[i_mid]) < 0.005
    assert lp[i_lo] - b[i_lo] > 0.03 and abs(b[i_mid] - lp[i_mid]) < 0.01


def test_highlight_values_above_white_are_recoverable():
    img = flat(1.6)                                  # 0.68 EV above the baseline white point
    assert np.all(ops_light.display(img) == 1.0)
    assert np.all(ops_light.display(ops_light.exposure(img, -1.0)) < 0.81)


# ── white balance ─────────────────────────────────────────────────────

def test_raster_white_balance_direction():
    grey = flat(0.2)
    warm_light = grey @ whitebalance.raster_adaptation(3000, 0).T      # "light was tungsten" → cooler image
    cool_light = grey @ whitebalance.raster_adaptation(10000, 0).T
    assert warm_light[..., 2].mean() > warm_light[..., 0].mean()
    assert cool_light[..., 0].mean() > cool_light[..., 2].mean()
    magenta = grey @ whitebalance.raster_adaptation(6504, 60).T
    assert magenta[..., 1].mean() < min(magenta[..., 0].mean(), magenta[..., 2].mean())
    near = grey @ whitebalance.raster_adaptation(6504, 0).T
    assert np.allclose(near, grey, atol=0.006)


# ── colour ────────────────────────────────────────────────────────────

def _patch(rgb):
    return flat(0, 8, 8) + np.array(rgb, dtype=F)


def test_vibrance_prefers_muted_colours_and_protects_skin():
    muted, vivid = _patch([0.20, 0.18, 0.16]), _patch([0.05, 0.10, 0.60])
    v = lambda p: chroma(ops_colour.vibrance_saturation(p, 60, 0)).mean() / chroma(p).mean()
    s = lambda p: chroma(ops_colour.vibrance_saturation(p, 0, 60)).mean() / chroma(p).mean()
    assert v(muted) > v(vivid) + 0.2
    assert abs(s(muted) - s(vivid)) < 0.05
    skin, blue = _patch([0.45, 0.30, 0.22]), _patch([0.22, 0.30, 0.45])          # similar chroma, different hue
    assert v(skin) < v(blue) - 0.1


def test_saturation_minus_100_is_greyscale():
    out = ops_colour.vibrance_saturation(_patch([0.5, 0.2, 0.1]), 0, -100)
    assert chroma(out).max() < 1e-3


# ── presence ──────────────────────────────────────────────────────────

def test_texture_and_clarity_increase_local_contrast_without_big_halos():
    img = textured()
    for fn in (ops_presence.texture, ops_presence.clarity):
        assert fn(img, 0) is img
        assert L(fn(img, 80)).std() > L(img).std() * 1.1
        assert L(fn(img, -80)).std() < L(img).std()
    edge = step(0.05, 0.6, w=400)
    out = ops_presence.clarity(edge, 100)
    overshoot = L(out)[:, 200:].max() - L(edge)[:, 200:].max()
    assert overshoot < 0.11, "soft-limited"


def test_dehaze_restores_contrast_in_haze():
    scene = textured(0.2, 0.15)
    hazy = (scene * 0.5 + 0.45 * 0.5).astype(F)
    assert ops_presence.dehaze(hazy, 0) is hazy
    assert L(ops_presence.dehaze(hazy, 80)).std() > L(hazy).std() * 1.3
    assert L(ops_presence.dehaze(hazy, -60)).std() < L(hazy).std()


# ── detail ────────────────────────────────────────────────────────────

def test_luminance_noise_reduction_keeps_edges():
    edge = step(0.05, 0.5, h=128, w=256)
    noisy = np.clip(edge + rng.normal(0, 0.01, edge.shape).astype(F) * edge, 0, None).astype(F)
    out = ops_detail.noise_reduction(noisy, 100, 0)
    flat_in, flat_out = L(noisy)[:, 160:240].std(), L(out)[:, 160:240].std()
    assert flat_out < flat_in * 0.6
    contrast_in = L(noisy)[:, 140:].mean() - L(noisy)[:, :110].mean()
    contrast_out = L(out)[:, 140:].mean() - L(out)[:, :110].mean()
    assert contrast_out > 0.95 * contrast_in


def test_colour_noise_reduction_reduces_chroma_noise():
    base = flat(0.2, 128, 128)
    noise = rng.normal(0, 0.02, base.shape).astype(F)
    noisy = np.clip(base + noise - noise.mean(axis=2, keepdims=True), 0.001, None).astype(F)
    assert chroma(ops_detail.noise_reduction(noisy, 0, 100)).mean() < chroma(noisy).mean() * 0.6


def test_sharpening_is_edge_masked_and_bounded():
    edge = colour.srgb_encode(step(0.05, 0.5, w=200))
    out = ops_detail.sharpen(edge, 100)
    assert ops_detail.sharpen(edge, 0) is edge
    assert (out[:, 100] - out[:, 99]).mean() > (edge[:, 100] - edge[:, 99]).mean()      # crisper edge (1 px radius)
    assert out.max() - edge.max() <= 0.081 and edge.min() - out.min() <= 0.081          # bounded halo
    flat_noise = np.clip(colour.srgb_encode(flat(0.2, 64, 64)) + rng.normal(0, 0.002, (64, 64, 3)).astype(F), 0, 1).astype(F)
    assert np.abs(ops_detail.sharpen(flat_noise, 100) - flat_noise).max() < 0.005       # flat areas untouched


# ── tone curve ────────────────────────────────────────────────────────

def test_identity_curve_is_exact_no_op():
    enc = rng.random((16, 16, 3)).astype(F)
    assert curve.apply_curves(enc, Recipe().toneCurve) is enc


def test_curve_passes_through_points_and_is_monotone():
    pts = ((0, 0), (0.25, 0.18), (0.5, 0.5), (0.75, 0.82), (1, 1))
    lut = curve.monotone_cubic(pts)
    assert np.all(np.diff(lut) >= 0)
    for x, y in pts:
        assert abs(lut[round(x * (curve.LUT_SIZE - 1))] - y) < 2e-3
    flat_section = curve.monotone_cubic(((0, 0), (0.3, 0.5), (0.7, 0.5), (1, 1)))
    seg = flat_section[round(0.3 * 4095):round(0.7 * 4095)]
    assert seg.max() - seg.min() < 1e-6, "no overshoot between equal points"


def test_channel_curve_only_touches_its_channel():
    enc = rng.random((8, 8, 3)).astype(F)
    tc = Recipe.model_validate({"toneCurve": {"red": [[0, 0], [0.5, 0.7], [1, 1]]}}).toneCurve
    out = curve.apply_curves(enc, tc)
    assert np.array_equal(out[..., 1:], enc[..., 1:]) and not np.allclose(out[..., 0], enc[..., 0])


# ── whole pipeline ────────────────────────────────────────────────────

def test_neutral_recipe_is_clip_encode_quantise_exactly():
    lin = (rng.random((32, 48, 3)) * 1.3).astype(F)
    out, _ = pipeline.render(lin, Recipe())
    expected = np.clip(np.rint(colour.srgb_encode(np.clip(lin, 0, 1)) * 255), 0, 255).astype(np.uint8)
    assert np.array_equal(out, expected)


def test_extreme_combined_recipe_stays_finite_and_shaped():
    lin = (textured(0.3, 0.2, 96, 144) * np.array([1.2, 1.0, 0.8], dtype=F)).astype(F)
    r = Recipe.model_validate({
        "light": {"exposure": 2, "contrast": 100, "highlights": -100, "shadows": 100, "whites": 100, "blacks": -100},
        "color": {"vibrance": 100, "saturation": 100},
        "presence": {"texture": 100, "clarity": 100, "dehaze": 100},
        "detail": {"sharpness": 100, "luminanceNoiseReduction": 100, "colorNoiseReduction": 100},
        "toneCurve": {"master": [[0, 0.05], [0.5, 0.55], [1, 0.95]], "blue": [[0, 0], [0.5, 0.45], [1, 1]]},
    })
    out, timings = pipeline.render(lin, r)
    assert out.dtype == np.uint8 and out.shape == lin.shape
    assert {"exposureMs", "toneMs", "colourMs", "sharpenMs"} <= set(timings)


def test_smooth_gradient_has_no_banding_under_strong_edits():
    lin = colour.srgb_decode(ramp(16, 1024))
    r = Recipe.model_validate({"light": {"contrast": 80, "shadows": 60, "highlights": -60},
                               "toneCurve": {"master": [[0, 0], [0.25, 0.15], [0.75, 0.85], [1, 1]]}})
    out, _ = pipeline.render(lin, r)
    row = out[8, :, 1].astype(int)
    assert np.all(np.diff(row) >= 0), "monotone (no tonal inversions)"
    assert np.abs(np.diff(row)).max() <= 3, "no visible steps"
