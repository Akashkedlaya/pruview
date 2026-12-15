"""Phase 6 interactive previews: cache, histogram, draft/final, cancellation."""
import base64
import dataclasses
import hashlib
import io
import json
import os
import threading
import time

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app import errors, processing, security
from app.editing import interactive
from app.editing.cache import Cache
from app.editing.recipe import Recipe, WhiteBalance
from conftest import BUCKET, RAW_FILES, fixture_path, needs_fixtures


@pytest.fixture
def isettings(settings, tmp_path):
    return dataclasses.replace(settings, cache_dir=str(tmp_path / "cache"), cache_max_bytes=1024 * 1024 * 1024)


def sha(s3, key):
    return hashlib.sha256(s3.get_object(Bucket=BUCKET, Key=key)["Body"].read()).hexdigest()


def decode_jpeg(b64):
    return np.asarray(Image.open(io.BytesIO(base64.b64decode(b64))).convert("RGB"), dtype=np.int16)


def keys(s3):
    return sorted(o["Key"] for o in s3.list_objects_v2(Bucket=BUCKET).get("Contents", []))


# ── pure units ─────────────────────────────────────────────────────────

def test_histogram_counts_and_clipping():
    rgb = np.zeros((10, 10, 3), np.uint8)
    rgb[:5] = 255                     # 50 px fully white
    rgb[5:, :5] = (10, 20, 30)        # 25 px
    h = interactive.histogram(rgb)    # remaining 25 px black
    assert h["pixels"] == 100 and h["bins"] == 256
    assert h["r"][255] == 50 and h["r"][0] == 25 and h["r"][10] == 25 and sum(h["g"]) == 100
    assert h["luminance"][255] == 50 and h["luminance"][round(0.2126 * 10 + 0.7152 * 20 + 0.0722 * 30)] == 25
    assert h["clipping"] == {"highlightsPct": 50.0, "shadowsPct": 25.0}


def test_cache_round_trip_lru_and_expiry(isettings):
    s = dataclasses.replace(isettings, cache_max_bytes=3 * 1024 * 1024, cache_ttl_s=60)
    c = Cache(s)
    a = np.random.default_rng(1).random((512, 512, 3), dtype=np.float32)   # 3 MiB
    wb1, wb2 = WhiteBalance(), WhiteBalance(mode="custom", temperature=4000, tint=5)
    c.put_linear("1/2/originals/x.nef", wb1, 2048, a[:256], {"kind": "raw"})        # 0.75 MiB
    lin, info = c.get_linear("1/2/originals/x.nef", wb1, 2048)
    assert np.array_equal(lin, a[:256]) and info == {"kind": "raw"}
    assert c.get_linear("1/2/originals/x.nef", wb2, 2048) == (None, None)          # white balance is part of the key
    c.put_linear("1/2/originals/x.nef", wb2, 2048, a[256:], {"kind": "raw"})
    old = time.time() - 30
    for path, _s, _m in c.entries():                                               # make wb1 least recently used
        if path.endswith(".npy") and os.path.getsize(path) and np.load(path, mmap_mode="r")[0, 0, 0] == a[0, 0, 0]:
            os.utime(path, (old, old))
    c.put_linear("1/2/originals/y.nef", wb1, 2048, a[:400], {"kind": "raw"})       # ~1.2 MiB → over budget
    assert c.usage_bytes() <= s.cache_max_bytes
    assert c.get_linear("1/2/originals/x.nef", wb1, 2048)[0] is None               # LRU entry evicted
    assert c.get_linear("1/2/originals/y.nef", wb1, 2048)[0] is not None
    stale = time.time() - 120
    for path, _s, _m in c.entries():
        os.utime(path, (stale, stale))
    c.evict()
    assert c.entries() == []                                                        # idle past the TTL


def test_raster_wb_draft_is_exact():
    lin = np.random.default_rng(2).random((32, 48, 3), dtype=np.float32)
    from app.editing import whitebalance
    to = WhiteBalance(mode="custom", temperature=4200, tint=-10)
    out = interactive.approximate_wb(lin, {}, WhiteBalance(), to, "raster")
    assert np.allclose(out, lin @ whitebalance.raster_adaptation(4200, -10).T, atol=1e-6)


# ── genuine RAW ────────────────────────────────────────────────────────

def _upload(s3, name, key_name="interactive-src"):
    ext = name.rsplit(".", 1)[1].lower()
    key = f"7/42/originals/{key_name}.{ext}"
    with open(fixture_path(name), "rb") as f:
        s3.put_object(Bucket=BUCKET, Key=key, Body=f.read())
    return key, ext


def _job(key, ext, recipe, mode="final", edge=2048, rid="int-req-0001"):
    return {"job_id": rid, "source_key": key, "extension": ext, "recipe": Recipe.model_validate(recipe).model_dump(mode="json"),
            "mode": mode, "long_edge": edge, "quality": 85}


@needs_fixtures
def test_final_preview_matches_persisted_edit_and_writes_nothing(isettings, s3):
    name = "nikon_d750.NEF" if "nikon_d750.NEF" in RAW_FILES else RAW_FILES[0]
    key, ext = _upload(s3, name)
    before_keys, before_sha = keys(s3), sha(s3, key)
    recipe = {"light": {"exposure": 0.4, "highlights": -40, "shadows": 30}, "color": {"vibrance": 25}, "presence": {"clarity": 15}}

    first = processing.run_isolated("interactive", _job(key, ext, recipe), isettings)
    assert first["mode"] == "final" and not first["approximate"] and max(first["width"], first["height"]) == 2048
    assert first["metrics"]["linearCache"] == "miss" and first["metrics"]["sourceCache"] == "miss"
    assert keys(s3) == before_keys and sha(s3, key) == before_sha                     # nothing written, original intact
    assert sum(first["histogram"]["r"]) == first["width"] * first["height"]
    assert "sensorClippedPct" in first["source"] and "camMatrix" not in first["source"]

    second = processing.run_isolated("interactive", _job(key, ext, {**recipe, "light": {"exposure": 0.6}}, rid="int-req-0002"), isettings)
    assert second["metrics"]["linearCache"] == "hit" and "downloadMs" not in second["metrics"] and "decodeMs" not in second["metrics"]
    assert second["metrics"]["totalMs"] < first["metrics"]["totalMs"]

    # The persisted edited preview (Phase 4 job) for the same recipe is the same image.
    out_key = "7/42/edited-previews/9/v1.jpg"
    job = processing.run_isolated("edit", {"job_id": "int-edit-01", "source_key": key, "output_key": out_key, "extension": ext,
                                           "recipe": Recipe.model_validate(recipe).model_dump(mode="json")}, isettings)
    assert job["metrics"]["linearCache"] == "hit"
    persisted = np.asarray(Image.open(io.BytesIO(s3.get_object(Bucket=BUCKET, Key=out_key)["Body"].read())).convert("RGB"), dtype=np.int16)
    live = decode_jpeg(first["image"])
    assert persisted.shape == live.shape
    assert np.abs(persisted - live).max() <= 1
    assert not [n for n in os.listdir(isettings.tmp_dir) if n.startswith("job-")]


@needs_fixtures
def test_draft_sizes_and_approximate_white_balance(isettings, s3):
    name = "canon_6d.CR2" if "canon_6d.CR2" in RAW_FILES else RAW_FILES[0]
    key, ext = _upload(s3, name, "interactive-wb")
    processing.run_isolated("interactive", _job(key, ext, {}), isettings)               # warm the as-shot intermediate

    draft = processing.run_isolated("interactive", _job(key, ext, {"light": {"contrast": 20}}, "draft", 1024, "int-req-0003"), isettings)
    assert max(draft["width"], draft["height"]) == 1024 and not draft["approximate"]

    wb = {"whiteBalance": {"mode": "custom", "temperature": 3800, "tint": 8}}
    approx = processing.run_isolated("interactive", _job(key, ext, wb, "draft", 1024, "int-req-0004"), isettings)
    assert approx["approximate"] and approx["metrics"]["linearCache"] == "approximate"
    exact = processing.run_isolated("interactive", _job(key, ext, wb, "final", 1024, "int-req-0005"), isettings)
    assert not exact["approximate"] and exact["metrics"]["linearCache"] == "miss"
    diff = np.abs(decode_jpeg(approx["image"]) - decode_jpeg(exact["image"]))
    assert diff.mean() < 4.0, diff.mean()                                             # close, but labelled approximate
    neutral = decode_jpeg(processing.run_isolated("interactive", _job(key, ext, {}, "final", 1024, "int-req-0006"), isettings)["image"])
    assert np.abs(neutral - decode_jpeg(exact["image"])).mean() > diff.mean()         # the WB change itself is much larger
    again = processing.run_isolated("interactive", _job(key, ext, wb, "draft", 1024, "int-req-0007"), isettings)
    assert not again["approximate"]                                                   # exact intermediate now cached


@needs_fixtures
def test_cancelled_preview_stops_the_child(isettings, s3):
    key, ext = _upload(s3, RAW_FILES[0], "interactive-cancel")
    cancel = threading.Event()
    threading.Timer(0.3, cancel.set).start()
    t = time.perf_counter()
    with pytest.raises(errors.ProcessingError) as exc:
        processing.run_isolated("interactive", _job(key, ext, {"presence": {"dehaze": 30}}), isettings, cancel=cancel)
    assert exc.value.code == errors.CANCELLED and time.perf_counter() - t < 2.0
    assert not [n for n in os.listdir(isettings.cache_dir) if n.endswith(".npy")]     # nothing half-written was kept


def test_interactive_endpoint_validation(isettings, monkeypatch):
    from app import main
    monkeypatch.setattr(main, "_settings", isettings)
    client = TestClient(main.app)

    def post(body):
        raw = json.dumps(body).encode()
        ts = str(int(time.time()))
        return client.post("/v1/interactive/render", content=raw, headers={
            "content-type": "application/json", "x-pruview-timestamp": ts, "x-pruview-signature": security.sign("test-secret", ts, raw)})

    base = {"requestId": "int-req-bad1", "sourceKey": "7/42/originals/a.nef", "extension": "nef", "recipe": {}, "mode": "final"}
    assert post({**base, "recipe": {"light": {"exposure": 9}}}).json()["error"]["code"] == "INVALID_RECIPE"
    assert post({**base, "mode": "fast"}).status_code == 400
    assert post({**base, "longEdge": 10}).status_code == 400
    r = post({**base, "sourceKey": "7/42/previews/a.jpg"})
    assert r.status_code == 400 and r.json()["error"]["code"] == "INVALID_REQUEST"
    assert client.post("/v1/interactive/render", content=b"{}", headers={"content-type": "application/json"}).status_code == 401
