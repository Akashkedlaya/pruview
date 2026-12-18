"""Pruview processing service (internal only).

  GET  /healthz                     liveness (no auth)
  GET  /readyz                      readiness: config, decoder, exiftool, temp dir
  POST /v1/jobs/photo-preview       decode RAW/JPEG/PNG → JPEG preview in S3 + metadata
  POST /v1/jobs/reference-validate  verify a reference image decodes + metadata
  POST /v1/jobs/photo-edit          edited 2048 px preview → S3 (Phase 4)
  POST /v1/jobs/photo-render        full-resolution JPEG → S3 (Phase 5)
  POST /v1/interactive/render       workspace preview, returned inline (Phase 6)
  POST /v1/auto/analyse             deterministic analysis (+ optional AI preview, inline) (Phase 7)
  POST /v1/auto/propose             Auto Edit recipe + quality check + suggestion preview → S3 (Phase 7)

Job endpoints require an HMAC signature from the Node.js backend (see
security.py). The service has no database access and makes no
authorisation decisions about users — the backend owns that.
"""
from __future__ import annotations

import asyncio
import json
import threading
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
    """Free memory under this container's cgroup limit (None if unlimited/unknown).
    Uses current usage minus clean page cache: the Phase 6 disk cache's file
    pages are charged to the cgroup but the kernel reclaims them on demand
    (before any OOM kill), so they must not block admission."""
    try:
        with open("/sys/fs/cgroup/memory.max") as fh:
            raw = fh.read().strip()
        if raw == "max":
            return None
        with open("/sys/fs/cgroup/memory.current") as fh:
            current = int(fh.read().strip())
        stat = {}
        try:
            with open("/sys/fs/cgroup/memory.stat") as fh:
                for line in fh:
                    k, _, v = line.partition(" ")
                    stat[k] = int(v)
        except (OSError, ValueError):
            pass
        # Clean page cache (both LRU lists) is reclaimable; dirty/writeback isn't yet.
        reclaimable = stat.get("inactive_file", 0) + stat.get("active_file", 0) - stat.get("file_dirty", 0) - stat.get("file_writeback", 0)
        return int(raw) - max(0, current - max(0, reclaimable))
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



_interactive_slots = asyncio.Semaphore(_settings.interactive_concurrency)


@app.post("/v1/interactive/render")
async def interactive_render(request: Request):
    """Workspace preview: {requestId, sourceKey, extension, recipe, mode: final|draft,
    longEdge?, quality?} → JPEG (base64) + histogram, nothing written to S3.
    Own small pool (never takes job slots); a short queue wait, then BUSY;
    if the backend drops the request (a newer preview superseded it) the
    child process is killed instead of finishing obsolete work."""
    from pydantic import ValidationError
    from .editing.recipe import Recipe

    data = await _authenticated_json(request)
    if isinstance(data, JSONResponse):
        return data
    s = settings()
    req_id, src, ext, recipe = (data.get(k) for k in ("requestId", "sourceKey", "extension", "recipe"))
    mode = data.get("mode", "final")
    edge = data.get("longEdge", s.preview_max_edge if mode == "final" else 1024)
    quality = data.get("quality", 85 if mode == "final" else 80)
    if not (isinstance(req_id, str) and JOB_ID.match(req_id) and isinstance(ext, str) and EXT.match(ext)
            and isinstance(src, str) and isinstance(recipe, dict) and mode in ("final", "draft")
            and isinstance(edge, int) and 256 <= edge <= 8192 and isinstance(quality, int) and 40 <= quality <= 95):
        return _error(400, errors.INVALID_REQUEST, "requestId, sourceKey, extension, recipe, mode (final|draft), longEdge (256–8192) and quality (40–95) are required.")
    try:
        normalised = Recipe.model_validate(recipe).model_dump(mode="json")
    except ValidationError as err:
        detail = "; ".join(f"{'.'.join(str(p) for p in e['loc']) or 'recipe'}: {e['msg']}" for e in err.errors()[:5])
        return _error(400, "INVALID_RECIPE", f"Invalid recipe — {detail}")
    headroom = _memory_headroom_bytes()
    if headroom is not None and s.interactive_mem_mb * 1048576 > headroom:
        return _error(503, "BUSY", f"Not enough free memory for a preview right now ({headroom // 1048576} MB free).", retryable=True)
    try:
        await asyncio.wait_for(_interactive_slots.acquire(), timeout=s.interactive_queue_s)
    except asyncio.TimeoutError:
        return _error(503, "BUSY", "The preview renderer is busy.", retryable=True)
    if await request.is_disconnected():
        _interactive_slots.release()
        return _error(409, errors.CANCELLED, "Cancelled before rendering.")
    payload = {"job_id": req_id, "source_key": src, "extension": ext, "recipe": normalised,
               "mode": mode, "long_edge": edge, "quality": quality}
    cancel = threading.Event()
    started = time.perf_counter()
    _stats["inFlight"] += 1
    try:
        task = asyncio.ensure_future(asyncio.to_thread(processing.run_isolated, "interactive", payload, s, cancel))
        while not task.done():
            await asyncio.wait({task}, timeout=0.1)
            if not task.done() and await request.is_disconnected():
                cancel.set()
        result = task.result()
        logs.info(log, "interactive render", requestId=req_id, mode=mode, ms=int((time.perf_counter() - started) * 1000),
                  cache=result["metrics"].get("linearCache"), editMs=result["metrics"].get("editMs"))
        return {"status": "ok", **result}
    except errors.ProcessingError as err:
        if err.code != errors.CANCELLED:
            logs.warning(log, "interactive render failed", requestId=req_id, code=err.code)
        status = 409 if err.code == errors.CANCELLED else 400 if err.code == errors.INVALID_REQUEST else 422
        return _error(status, err.code, err.message, err.retryable)
    finally:
        _stats["inFlight"] -= 1
        _interactive_slots.release()


# ── Phase 7: automatic editing ──────────────────────────────────────────
# Both run in the standard job pool (one photo at a time by default) and
# reuse the Phase 6 cache, so the RAW is downloaded/decoded once per photo.

def _auto_admit():
    s = settings()
    headroom = _memory_headroom_bytes()
    if headroom is not None and s.interactive_mem_mb * 1048576 > headroom:
        return _error(503, "BUSY", f"Not enough free memory right now ({headroom // 1048576} MB free).", retryable=True)
    return None


@app.post("/v1/auto/analyse")
async def auto_analyse(request: Request):
    """{jobId, sourceKey, extension, metadata?, includePreview?} → analysis,
    sourceSha256 and (if asked) a ≤1024 px metadata-free JPEG for an AI
    provider, returned inline. Nothing is written to S3."""
    data = await _authenticated_json(request)
    if isinstance(data, JSONResponse):
        return data
    job_id, src, ext = data.get("jobId"), data.get("sourceKey"), data.get("extension")
    meta, inc = data.get("metadata") or {}, data.get("includePreview", False)
    if not (isinstance(job_id, str) and JOB_ID.match(job_id) and isinstance(ext, str) and EXT.match(ext)
            and isinstance(src, str) and isinstance(meta, dict) and isinstance(inc, bool)):
        return _error(400, errors.INVALID_REQUEST, "jobId, sourceKey and extension are required; metadata must be an object.")
    busy = _auto_admit()
    if busy:
        return busy
    return await _run("auto_analyse", {"job_id": job_id, "source_key": src, "extension": ext, "metadata": meta,
                                       "include_preview": inc}, job_id)


@app.post("/v1/auto/propose")
async def auto_propose(request: Request):
    """{jobId, sourceKey, extension, outputKey, mode, analysis, assessment?} →
    validated recipe, decisions, quality report; writes the suggestion
    preview to edited-previews/{photo}/auto-{id}.jpg."""
    data = await _authenticated_json(request)
    if isinstance(data, JSONResponse):
        return data
    job_id, src, ext, dst = (data.get(k) for k in ("jobId", "sourceKey", "extension", "outputKey"))
    mode, an, assessment = data.get("mode"), data.get("analysis"), data.get("assessment")
    if not (isinstance(job_id, str) and JOB_ID.match(job_id) and isinstance(ext, str) and EXT.match(ext)
            and isinstance(src, str) and isinstance(dst, str) and isinstance(mode, dict) and isinstance(an, dict)
            and (assessment is None or isinstance(assessment, dict))):
        return _error(400, errors.INVALID_REQUEST, "jobId, sourceKey, extension, outputKey, mode and analysis are required.")
    from .editing import analysis as _analysis
    if an.get("version") != _analysis.ANALYSIS_VERSION:
        return _error(400, errors.INVALID_REQUEST, f"analysis must be version {_analysis.ANALYSIS_VERSION}.")
    busy = _auto_admit()
    if busy:
        return busy
    return await _run("auto_propose", {"job_id": job_id, "source_key": src, "extension": ext, "output_key": dst,
                                       "mode": mode, "analysis": an, "assessment": assessment}, job_id)


@app.get("/v1/cache")
async def cache_stats(request: Request):
    """Cache usage (signed GET with an empty body), for measurements and ops."""
    data = await _authenticated_json(request)
    if isinstance(data, JSONResponse):
        return data
    from .editing.cache import Cache
    c = Cache(settings())
    entries = c.entries()
    return {"enabled": c.enabled, "maxBytes": c.max_bytes, "ttlSeconds": c.ttl, "usedBytes": sum(e[1] for e in entries), "entries": len(entries)}
