"""Pruview processing service (internal only).

  GET  /healthz                     liveness (no auth)
  GET  /readyz                      readiness: config, decoder, exiftool, temp dir
  POST /v1/jobs/photo-preview       decode RAW/JPEG/PNG → JPEG preview in S3 + metadata
  POST /v1/jobs/reference-validate  verify a reference image decodes + metadata

Job endpoints require an HMAC signature from the Node.js backend (see
security.py). The service has no database access and makes no
authorisation decisions about users — the backend owns that.
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from . import decode, errors, logs, processing, security
from .config import load

logs.setup()
log = logs.get("processor")

_settings = load()


@asynccontextmanager
async def lifespan(_app):
    processing._sweep_tmp(_settings, older_than_s=0)   # leftovers from a previous crash
    logs.info(log, "processor started", concurrency=_settings.concurrency, libraw=decode.LIBRAW_VERSION,
              halfSize=_settings.half_size, previewMaxEdge=_settings.preview_max_edge)
    yield


app = FastAPI(title="pruview-processor", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
_slots = asyncio.Semaphore(_settings.concurrency)
_stats = {"started": time.time(), "processed": 0, "failed": 0, "inFlight": 0}

JOB_ID = re.compile(r"^[A-Za-z0-9-]{8,64}$")
EXT = re.compile(r"^[A-Za-z0-9]{2,5}$")


def settings():
    return _settings


@app.get("/healthz")
def healthz():
    return {"status": "ok"}


@app.get("/readyz")
def readyz():
    s = settings()
    checks = {
        "sharedSecret": bool(s.shared_secret),
        "bucket": bool(s.bucket),
        "exiftool": shutil.which(s.exiftool_path) is not None,
        "tmpWritable": False,
        "decoder": decode.LIBRAW_VERSION,
    }
    try:
        os.makedirs(s.tmp_dir, exist_ok=True)
        checks["tmpWritable"] = os.access(s.tmp_dir, os.W_OK)
        checks["tmpFreeMb"] = shutil.disk_usage(s.tmp_dir).free // (1024 * 1024)
    except OSError:
        pass
    ready = checks["sharedSecret"] and checks["bucket"] and checks["exiftool"] and checks["tmpWritable"]
    body = {"status": "ready" if ready else "not_ready", "checks": checks,
            "inFlight": _stats["inFlight"], "concurrency": s.concurrency}
    return JSONResponse(body, status_code=200 if ready else 503)


def _error(status: int, code: str, message: str, retryable: bool = False) -> JSONResponse:
    return JSONResponse({"error": {"code": code, "message": message, "retryable": retryable}}, status_code=status)


async def _authenticated_json(request: Request) -> dict | JSONResponse:
    body = await request.body()
    s = settings()
    if not security.verify(s.shared_secret, request.headers.get("x-pruview-timestamp"),
                           request.headers.get("x-pruview-signature"), body, s.clock_skew_s):
        logs.warning(log, "rejected unauthenticated request", path=request.url.path)
        return _error(401, "UNAUTHORIZED", "Invalid or missing signature.")
    try:
        data = json.loads(body or b"{}")
        if not isinstance(data, dict):
            raise ValueError
        return data
    except ValueError:
        return _error(400, errors.INVALID_REQUEST, "Body must be a JSON object.")


async def _run(kind: str, payload: dict, job_id: str, slots: asyncio.Semaphore | None = None):
    """Runs a job holding one slot of `slots` (default: the preview/edit pool).
    Full renders pass their own pool, so they never occupy a preview slot."""
    s = settings()
    pool = slots or _slots
    try:
        # Wait for a free slot, but not forever: the backend retries later.
        await asyncio.wait_for(pool.acquire(), timeout=30)
    except asyncio.TimeoutError:
        return _error(503, "BUSY", "All processing slots are busy.", retryable=True)
    _stats["inFlight"] += 1
    started = time.perf_counter()
    try:
        result = await asyncio.to_thread(processing.run_isolated, kind, payload, s)
        _stats["processed"] += 1
        logs.info(log, "job succeeded", jobId=job_id, kind=kind, **result.get("metrics", {}))
        return {"status": "ok", **result}
    except errors.ProcessingError as err:
        _stats["failed"] += 1
        logs.warning(log, "job failed", jobId=job_id, kind=kind, code=err.code, retryable=err.retryable,
                     ms=int((time.perf_counter() - started) * 1000))
        status = 400 if err.code == errors.INVALID_REQUEST else 422
        return _error(status, err.code, err.message, err.retryable)
    finally:
        _stats["inFlight"] -= 1
        pool.release()


@app.post("/v1/jobs/photo-preview")
async def photo_preview(request: Request):
    data = await _authenticated_json(request)
    if isinstance(data, JSONResponse):
        return data
    job_id, src, dst, ext = data.get("jobId"), data.get("sourceKey"), data.get("previewKey"), data.get("extension")
    if not (isinstance(job_id, str) and JOB_ID.match(job_id) and isinstance(ext, str) and EXT.match(ext)
            and isinstance(src, str) and isinstance(dst, str)):
        return _error(400, errors.INVALID_REQUEST, "jobId, sourceKey, previewKey and extension are required.")
    return await _run("photo", {"job_id": job_id, "source_key": src, "preview_key": dst, "extension": ext}, job_id)


@app.post("/v1/jobs/photo-edit")
async def photo_edit(request: Request):
    """Render an edited preview: {jobId, sourceKey, outputKey, extension, recipe}."""
    from pydantic import ValidationError
    from .editing.recipe import Recipe

    data = await _authenticated_json(request)
    if isinstance(data, JSONResponse):
        return data
    job_id, src, dst, ext, recipe = (data.get(k) for k in ("jobId", "sourceKey", "outputKey", "extension", "recipe"))
    if not (isinstance(job_id, str) and JOB_ID.match(job_id) and isinstance(ext, str) and EXT.match(ext)
            and isinstance(src, str) and isinstance(dst, str) and isinstance(recipe, dict)):
        return _error(400, errors.INVALID_REQUEST, "jobId, sourceKey, outputKey, extension and recipe are required.")
    try:
        normalised = Recipe.model_validate(recipe).model_dump(mode="json")
    except ValidationError as err:
        detail = "; ".join(f"{'.'.join(str(p) for p in e['loc']) or 'recipe'}: {e['msg']}" for e in err.errors()[:5])
        return _error(400, "INVALID_RECIPE", f"Invalid recipe — {detail}")
    return await _run("edit", {"job_id": job_id, "source_key": src, "output_key": dst, "extension": ext, "recipe": normalised}, job_id)


_full_slots = asyncio.Semaphore(_settings.full_concurrency)


def _memory_headroom_bytes() -> int | None:
    """Free memory under this container's cgroup limit (None if unlimited/unknown)."""
    try:
        with open("/sys/fs/cgroup/memory.max") as fh:
            raw = fh.read().strip()
        if raw == "max":
            return None
        with open("/sys/fs/cgroup/memory.current") as fh:
            return int(raw) - int(fh.read().strip())
    except (OSError, ValueError):
        return None


@app.post("/v1/jobs/photo-render")
async def photo_render(request: Request):
    """Full-resolution render: {jobId, sourceKey, outputKey, extension, recipe, jpegQuality?, pixels?}.
    Runs in its own concurrency slot (default 1) so it never takes the
    preview/edit slots, and is admitted only if the estimated memory fits."""
    from pydantic import ValidationError
    from .editing.recipe import Recipe

    data = await _authenticated_json(request)
    if isinstance(data, JSONResponse):
        return data
    job_id, src, dst, ext, recipe = (data.get(k) for k in ("jobId", "sourceKey", "outputKey", "extension", "recipe"))
    quality, pixels = data.get("jpegQuality", 95), data.get("pixels")
    if not (isinstance(job_id, str) and JOB_ID.match(job_id) and isinstance(ext, str) and EXT.match(ext)
            and isinstance(src, str) and isinstance(dst, str) and isinstance(recipe, dict)
            and isinstance(quality, int) and 70 <= quality <= 100 and (pixels is None or isinstance(pixels, int))):
        return _error(400, errors.INVALID_REQUEST, "jobId, sourceKey, outputKey, extension, recipe and jpegQuality (70–100) are required.")
    try:
        normalised = Recipe.model_validate(recipe).model_dump(mode="json")
    except ValidationError as err:
        detail = "; ".join(f"{'.'.join(str(p) for p in e['loc']) or 'recipe'}: {e['msg']}" for e in err.errors()[:5])
        return _error(400, "INVALID_RECIPE", f"Invalid recipe — {detail}")
    s = settings()
    if pixels and pixels > s.full_max_pixels:
        return _error(422, errors.IMAGE_TOO_LARGE, f"Image is {pixels / 1e6:.0f} MP; full-resolution renders are limited to {s.full_max_pixels / 1e6:.0f} MP.")
    headroom = _memory_headroom_bytes()
    need = s.full_base_mb * 1048576 + (pixels or 24_000_000) * s.full_bytes_per_pixel
    if headroom is not None and need > headroom:
        return _error(503, "BUSY", f"Not enough free memory right now ({headroom // 1048576} MB free, ~{need // 1048576} MB needed).", retryable=True)
    return await _run("full", {"job_id": job_id, "source_key": src, "output_key": dst, "extension": ext,
                               "recipe": normalised, "jpeg_quality": quality}, job_id, slots=_full_slots)


@app.post("/v1/jobs/reference-validate")
async def reference_validate(request: Request):
    data = await _authenticated_json(request)
    if isinstance(data, JSONResponse):
        return data
    job_id, src, ext = data.get("jobId"), data.get("sourceKey"), data.get("extension")
    if not (isinstance(job_id, str) and JOB_ID.match(job_id) and isinstance(ext, str) and EXT.match(ext) and isinstance(src, str)):
        return _error(400, errors.INVALID_REQUEST, "jobId, sourceKey and extension are required.")
    return await _run("reference", {"job_id": job_id, "source_key": src, "extension": ext}, job_id)

