"""Versioned editing recipe schema (Pydantic v2).

* Every field has a neutral default, so `Recipe()` is the baseline rendering.
* Unknown fields are rejected (extra="forbid") — nothing is silently ignored.
* NaN/±Infinity are rejected; every number is range-checked.
* Missing groups/fields take neutral defaults, so partial recipes are valid.
"""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from . import ENGINE_VERSION, RECIPE_VERSION

_STRICT = ConfigDict(extra="forbid", allow_inf_nan=False, frozen=True)

Point = tuple[float, float]
IDENTITY: tuple[Point, ...] = ((0.0, 0.0), (1.0, 1.0))


def _pct(default: float = 0.0, lo: float = -100.0, hi: float = 100.0):
    return Field(default=default, ge=lo, le=hi)


class WhiteBalance(BaseModel):
    model_config = _STRICT
    mode: Literal["as_shot", "custom"] = "as_shot"
    temperature: float | None = Field(default=None, ge=2000.0, le=12000.0)   # Kelvin
    tint: float = _pct()                                                      # + magenta, - green

    @model_validator(mode="after")
    def _consistent(self):
        if self.mode == "custom" and self.temperature is None:
            raise ValueError("custom white balance requires a temperature")
        if self.mode == "as_shot" and (self.temperature is not None or self.tint != 0):
            raise ValueError("as_shot white balance takes no temperature or tint; use mode 'custom'")
        return self


class Light(BaseModel):
    model_config = _STRICT
    exposure: float = Field(default=0.0, ge=-5.0, le=5.0)   # EV
    contrast: float = _pct()
    highlights: float = _pct()
    shadows: float = _pct()
    whites: float = _pct()
    blacks: float = _pct()


class Colour(BaseModel):
    model_config = _STRICT
    vibrance: float = _pct()
    saturation: float = _pct()


class Presence(BaseModel):
    model_config = _STRICT
    texture: float = _pct()
    clarity: float = _pct()
    dehaze: float = _pct()


class Detail(BaseModel):
    model_config = _STRICT
    sharpness: float = _pct(0.0, 0.0, 100.0)
    luminanceNoiseReduction: float = _pct(0.0, 0.0, 100.0)
    colorNoiseReduction: float = _pct(0.0, 0.0, 100.0)


def _check_curve(points) -> tuple[Point, ...]:
    pts = tuple((float(x), float(y)) for x, y in points)
    if not 2 <= len(pts) <= 16:
        raise ValueError("a curve needs 2–16 control points")
    for x, y in pts:
        if not (0.0 <= x <= 1.0 and 0.0 <= y <= 1.0):
            raise ValueError("curve points must lie within [0, 1]")
    xs = [p[0] for p in pts]
    if any(b <= a for a, b in zip(xs, xs[1:])):
        raise ValueError("curve x values must be strictly increasing")
    if xs[0] != 0.0 or xs[-1] != 1.0:
        raise ValueError("curves must start at x=0 and end at x=1")
    return pts


class ToneCurve(BaseModel):
    model_config = _STRICT
    master: tuple[Point, ...] = IDENTITY
    red: tuple[Point, ...] = IDENTITY
    green: tuple[Point, ...] = IDENTITY
    blue: tuple[Point, ...] = IDENTITY

    _v = field_validator("master", "red", "green", "blue")(classmethod(lambda cls, v: _check_curve(v)))


class Recipe(BaseModel):
    model_config = _STRICT
    recipeVersion: Literal[1] = RECIPE_VERSION
    engineVersion: str | None = None
    whiteBalance: WhiteBalance = WhiteBalance()
    light: Light = Light()
    color: Colour = Colour()
    presence: Presence = Presence()
    detail: Detail = Detail()
    toneCurve: ToneCurve = ToneCurve()

    @field_validator("engineVersion")
    @classmethod
    def _engine(cls, v):
        # Recipes are tied to an engine major version: "pruview-edit-1.x.y".
        if v is not None and v.rsplit(".", 2)[0] != ENGINE_VERSION.rsplit(".", 2)[0]:
            raise ValueError(f"recipe was made for {v}; this engine is {ENGINE_VERSION}")
        return v


def is_identity_curve(points) -> bool:
    return tuple(points) == IDENTITY
