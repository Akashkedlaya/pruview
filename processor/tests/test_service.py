"""Service-level tests: HTTP endpoints, signature auth, S3 round trips via
an isolated child process, limits, timeouts, temp cleanup, and that
original files are never modified."""
import dataclasses
import hashlib
import json
import os
import time

import pytest
from fastapi.testclient import TestClient

from app import errors, processing, security, storage
from conftest import BUCKET, RAW_FILES, fixture_path, jpeg_bytes, needs_fixtures

STUDIO, PROJECT = 7, 42


def put(s3, key, data: bytes):
    s3.put_object(Bucket=BUCKET, Key=key, Body=data)


def put_file(s3, key, path):
    with open(path, "rb") as f:
        put(s3, key, f.read())


def sha(s3, key):
    return hashlib.sha256(s3.get_object(Bucket=BUCKET, Key=key)["Body"].read()).hexdigest()


def job(kind, src, dst=None, ext="jpg", job_id=None):
    jid = job_id or f"job-{os.urandom(6).hex()}"
    if kind == "photo":
        return {"job_id": jid, "source_key": src, "preview_key": dst, "extension": ext}
    return {"job_id": jid, "source_key": src, "extension": ext}


def tmp_is_empty(settings):
    return not os.path.isdir(settings.tmp_dir) or os.listdir(settings.tmp_dir) == []


# ── HTTP API + authentication ──────────────────────────────────────────

@pytest.fixture
def client(settings, monkeypatch):
    from app import main
    monkeypatch.setattr(main, "_settings", settings)
    return TestClient(main.app)


def signed(client, path, payload, secret="test-secret", ts=None):
    body = json.dumps(payload).encode()
    ts = str(int(time.time())) if ts is None else ts
    return client.post(path, content=body, headers={
        "content-type": "application/json",
        "x-pruview-timestamp": ts,
        "x-pruview-signature": security.sign(secret, ts, body),
    })


def test_health_and_readiness(client, settings, monkeypatch):
    assert client.get("/healthz").json() == {"status": "ok"}
    r = client.get("/readyz")
    assert r.status_code == 200, r.json()
    assert r.json()["checks"]["exiftool"] is True
    from app import main
    monkeypatch.setattr(main, "_settings", dataclasses.replace(settings, shared_secret=""))
    assert client.get("/readyz").status_code == 503


def test_job_endpoints_require_a_valid_signature(client):
    payload = {"jobId": "abcdefgh", "sourceKey": f"{STUDIO}/{PROJECT}/originals/a.jpg", "previewKey": f"{STUDIO}/{PROJECT}/previews/a.jpg", "extension": "jpg"}
    assert client.post("/v1/jobs/photo-preview", json=payload).status_code == 401                       # no signature
    assert signed(client, "/v1/jobs/photo-preview", payload, secret="wrong").status_code == 401          # wrong secret
    assert signed(client, "/v1/jobs/photo-preview", payload, ts=str(int(time.time()) - 3600)).status_code == 401  # replayed/stale
    body = json.dumps(payload).encode()
    ts = str(int(time.time()))
    tampered = client.post("/v1/jobs/photo-preview", content=body.replace(b"a.jpg", b"b.jpg"), headers={
        "content-type": "application/json", "x-pruview-timestamp": ts, "x-pruview-signature": security.sign("test-secret", ts, body)})
    assert tampered.status_code == 401                                                                   # body changed after signing
    assert signed(client, "/v1/jobs/photo-preview", {"jobId": "x"}).status_code == 400                   # authenticated, invalid body


def test_signed_photo_job_over_http(client, s3):
    src, dst = f"{STUDIO}/{PROJECT}/originals/http-test.jpg", f"{STUDIO}/{PROJECT}/previews/http-test-1.jpg"
    put(s3, src, jpeg_bytes((3000, 2000)))
    r = signed(client, "/v1/jobs/photo-preview", {"jobId": "http-job-1", "sourceKey": src, "previewKey": dst, "extension": "jpg"})
    assert r.status_code == 200, r.json()
    body = r.json()
    assert body["preview"] == {"key": dst, "width": 2048, "height": 1365, "sizeBytes": body["preview"]["sizeBytes"]}
    assert s3.head_object(Bucket=BUCKET, Key=dst)["ContentType"] == "image/jpeg"


def test_processing_errors_are_structured(client, s3):
    src = f"{STUDIO}/{PROJECT}/originals/broken.jpg"
    put(s3, src, b"not an image at all")
    r = signed(client, "/v1/jobs/photo-preview", {"jobId": "broken-job", "sourceKey": src, "previewKey": f"{STUDIO}/{PROJECT}/previews/b.jpg", "extension": "jpg"})
    assert r.status_code == 422
    assert r.json()["error"]["code"] == errors.CORRUPTED_FILE and r.json()["error"]["retryable"] is False


# ── key validation (defence in depth) ──────────────────────────────────

@pytest.mark.parametrize("src,dst", [
    ("7/42/originals/a.cr3", "7/43/previews/a.jpg"),        # other project
    ("7/42/originals/a.cr3", "8/42/previews/a.jpg"),        # other studio
    ("7/42/originals/a.cr3", "7/42/originals/a.jpg"),       # overwrite originals
    ("7/42/originals/a.cr3", "7/42/previews/../x.jpg"),     # traversal
    ("7/42/previews/a.jpg", "7/42/previews/b.jpg"),         # source must be original/reference
    ("../7/42/originals/a.cr3", "7/42/previews/a.jpg"),
])
def test_invalid_keys_are_refused(src, dst):
    with pytest.raises(errors.ProcessingError) as e:
        storage.validate_keys(src, dst)
    assert e.value.code == errors.INVALID_REQUEST


# ── end-to-end jobs through the isolated child process ─────────────────

@needs_fixtures
def test_raw_preview_job_leaves_original_untouched_and_cleans_up(settings, s3):
    name = "canon_eosr.CR3" if "canon_eosr.CR3" in RAW_FILES else RAW_FILES[0]
    ext = name.rsplit(".", 1)[1].lower()
    src, dst = f"{STUDIO}/{PROJECT}/originals/orig-{ext}.{ext}", f"{STUDIO}/{PROJECT}/previews/orig-{ext}-1.jpg"
    put_file(s3, src, fixture_path(name))
    before = sha(s3, src)
    result = processing.run_isolated("photo", job("photo", src, dst, ext), settings)
    assert sha(s3, src) == before, "original must be byte-for-byte unchanged"
    assert result["preview"]["key"] == dst and max(result["preview"]["width"], result["preview"]["height"]) == 2048
    assert result["metadata"]["cameraModel"] and result["metadata"]["fileSizeBytes"] == os.path.getsize(fixture_path(name))
    for k in ("downloadMs", "metadataMs", "decodeMs", "encodeMs", "uploadMs", "totalMs", "cpuMs", "peakRssMb", "tempBytes"):
        assert k in result["metrics"], k
    assert tmp_is_empty(settings), "temporary files must be removed"


def test_missing_source_is_not_retryable(settings):
    with pytest.raises(errors.ProcessingError) as e:
        processing.run_isolated("photo", job("photo", f"{STUDIO}/{PROJECT}/originals/missing.jpg", f"{STUDIO}/{PROJECT}/previews/m.jpg"), settings)
    assert e.value.code == errors.SOURCE_NOT_FOUND and not e.value.retryable
    assert tmp_is_empty(settings)


def test_storage_outage_is_retryable(settings):
    down = dataclasses.replace(settings, endpoint_url="http://127.0.0.1:1")
    with pytest.raises(errors.ProcessingError) as e:
        processing.run_isolated("photo", job("photo", f"{STUDIO}/{PROJECT}/originals/x.jpg", f"{STUDIO}/{PROJECT}/previews/x.jpg"), down)
    assert e.value.code == errors.STORAGE_ERROR and e.value.retryable


def test_file_size_limit(settings, s3):
    src = f"{STUDIO}/{PROJECT}/originals/big.jpg"
    put(s3, src, jpeg_bytes((2000, 2000)))
    small = dataclasses.replace(settings, max_file_bytes=1000)
    with pytest.raises(errors.ProcessingError) as e:
        processing.run_isolated("photo", job("photo", src, f"{STUDIO}/{PROJECT}/previews/big.jpg"), small)
    assert e.value.code == errors.FILE_TOO_LARGE
    assert tmp_is_empty(settings)


@needs_fixtures
def test_timeout_kills_the_job_and_cleans_up(settings, s3):
    name = max(RAW_FILES, key=lambda f: os.path.getsize(fixture_path(f)))   # the 80 MP file
    ext = name.rsplit(".", 1)[1].lower()
    src = f"{STUDIO}/{PROJECT}/originals/slow.{ext}"
    put_file(s3, src, fixture_path(name))
    slow = dataclasses.replace(settings, job_timeout_s=1, half_size=False)
    started = time.time()
    with pytest.raises(errors.ProcessingError) as e:
        processing.run_isolated("photo", job("photo", src, f"{STUDIO}/{PROJECT}/previews/slow.jpg", ext), slow)
    assert e.value.code == errors.TIMEOUT and e.value.retryable
    assert time.time() - started < 20, "the child must be killed promptly"
    assert tmp_is_empty(settings), "a killed job's temp directory must be removed"


def test_reference_validation(settings, s3):
    good, bad = f"{STUDIO}/{PROJECT}/references/good.jpg", f"{STUDIO}/{PROJECT}/references/bad.png"
    put(s3, good, jpeg_bytes((1600, 1067)))
    put(s3, bad, b"\x89PNG\r\n\x1a\n" + b"\0" * 100)
    before = sha(s3, good)
    result = processing.run_isolated("reference", job("reference", good, ext="jpg"), settings)
    assert (result["metadata"]["width"], result["metadata"]["height"]) == (1600, 1067)
    assert sha(s3, good) == before
    with pytest.raises(errors.ProcessingError) as e:
        processing.run_isolated("reference", job("reference", bad, ext="png"), settings)
    assert e.value.code == errors.CORRUPTED_FILE
    assert tmp_is_empty(settings)


@needs_fixtures
def test_small_batch_smoke_with_measurements(settings, s3):
    """Every genuine RAW fixture through the full job path; prints timings."""
    rows = []
    for i, name in enumerate(RAW_FILES):
        ext = name.rsplit(".", 1)[1].lower()
        src, dst = f"{STUDIO}/{PROJECT}/originals/batch{i}.{ext}", f"{STUDIO}/{PROJECT}/previews/batch{i}-1.jpg"
        put_file(s3, src, fixture_path(name))
        r = processing.run_isolated("photo", job("photo", src, dst, ext), settings)
        m = r["metrics"]
        rows.append((name, m["sourceBytes"] / 1048576, m["downloadMs"], m["metadataMs"], m["decodeMs"], m["encodeMs"], m["uploadMs"], m["totalMs"], m["peakRssMb"], r["preview"]["sizeBytes"] / 1024))
    print("\n{:<18} {:>7} {:>6} {:>6} {:>7} {:>6} {:>6} {:>7} {:>8} {:>8}".format(
        "file", "MB", "dl ms", "meta", "decode", "enc", "up", "total", "peakRSS", "prevKB"))
    for r in rows:
        print("{:<18} {:>7.1f} {:>6} {:>6} {:>7} {:>6} {:>6} {:>7} {:>8} {:>8.0f}".format(*r))
    assert len(rows) == len(RAW_FILES)
    assert tmp_is_empty(settings)
