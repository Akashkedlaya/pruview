"""Job execution.

Each job runs in its own child process (forked from a warm forkserver that
has numpy/rawpy/Pillow/boto3 preloaded, so start-up costs milliseconds), so:
  • a hard timeout can actually stop it (threads can't be killed),
  • a LibRaw crash or memory blow-up can't take the service down,
  • memory is fully returned to the OS after every photo.

Temporary files live in a per-job directory that is always removed, on
success, failure or timeout."""
from __future__ import annotations

import multiprocessing as mp
import os
import resource
import shutil
import tempfile
import time
from dataclasses import asdict, dataclass

from . import decode, errors, metadata, preview, storage
from .config import Settings


@dataclass
class PhotoJob:
    job_id: str
    source_key: str
    preview_key: str
    extension: str


@dataclass
class ReferenceJob:
    job_id: str
    source_key: str
    extension: str


def _ms(start: float) -> int:
    return int((time.perf_counter() - start) * 1000)


def _check_disk(settings: Settings, size: int) -> None:
    if size > settings.max_tmp_bytes:
        raise errors.ProcessingError(errors.FILE_TOO_LARGE, "File exceeds the temporary storage limit.")
    free = shutil.disk_usage(settings.tmp_dir).free
    if free < size * 2 + 64 * 1024 * 1024:
        raise errors.ProcessingError(errors.INSUFFICIENT_DISK, "Not enough temporary disk space right now.", retryable=True)


def _fetch(s3, settings: Settings, key: str, ext: str, tmp: str, metrics: dict) -> tuple[str, int]:
    size = storage.object_size(s3, settings.bucket, key)
    if size > settings.max_file_bytes:
        raise errors.ProcessingError(errors.FILE_TOO_LARGE, f"File is {size / 1048576:.0f} MB; the limit is {settings.max_file_bytes / 1048576:.0f} MB.")
    _check_disk(settings, size)
    local = os.path.join(tmp, f"source.{ext}")
    t = time.perf_counter()
    storage.download(s3, settings.bucket, key, local)
    metrics["downloadMs"] = _ms(t)
    metrics["sourceBytes"] = size
    return local, size


def _decode(local: str, ext: str, settings: Settings, metrics: dict):
    t = time.perf_counter()
    if ext in decode.RAW_EXTENSIONS:
        image, info = decode.decode_raw(local, settings.half_size, settings.max_pixels)
    elif ext in decode.RASTER_EXTENSIONS:
        image, info = decode.decode_raster(local, settings.max_pixels)
    else:
        raise errors.ProcessingError(errors.UNSUPPORTED_FORMAT, f".{ext} files aren't supported.")
    metrics["decodeMs"] = _ms(t)
    return image, info


def run_photo_job(job: PhotoJob, settings: Settings) -> dict:
    ext = job.extension.lower().lstrip(".")
    storage.validate_keys(job.source_key, job.preview_key)
    s3 = storage.client(settings)
    metrics: dict = {}
    t_total = time.perf_counter()
    os.makedirs(settings.tmp_dir, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=settings.tmp_dir, prefix=f"job-{job.job_id}-") as tmp:
        local, size = _fetch(s3, settings, job.source_key, ext, tmp, metrics)

        t = time.perf_counter()
        meta, meta_warning = metadata.extract(local, settings.exiftool_path)
        metrics["metadataMs"] = _ms(t)

        image, info = _decode(local, ext, settings, metrics)

        t = time.perf_counter()
        out = os.path.join(tmp, "preview.jpg")
        result = preview.write_preview(image, out, settings.preview_max_edge, settings.preview_quality)
        del image
        metrics["encodeMs"] = _ms(t)
        metrics["tempBytes"] = sum(os.path.getsize(os.path.join(tmp, f)) for f in os.listdir(tmp))

        t = time.perf_counter()
        storage.upload_preview(s3, settings.bucket, job.preview_key, out)
        metrics["uploadMs"] = _ms(t)

    metrics["totalMs"] = _ms(t_total)
    usage = resource.getrusage(resource.RUSAGE_SELF)
    metrics["cpuMs"] = int((usage.ru_utime + usage.ru_stime) * 1000)
    metrics["peakRssMb"] = peak_rss_mb()
    meta.update({"width": info["width"], "height": info["height"], "fileSizeBytes": size})
    meta.setdefault("orientation", info.get("orientation"))
    return {
        "preview": {"key": job.preview_key, **result},
        "metadata": meta,
        "decoder": info["decoder"],
        "warnings": [meta_warning] if meta_warning else [],
        "metrics": metrics,
    }


def peak_rss_mb() -> float:
    """This process's own peak resident memory. ru_maxrss is inherited from
    the parent across fork/exec on Linux, so read VmHWM instead."""
    try:
        with open("/proc/self/status") as fh:
            for line in fh:
                if line.startswith("VmHWM:"):
                    return round(int(line.split()[1]) / 1024, 1)
    except OSError:
        pass
    return round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1)


def run_reference_job(job: ReferenceJob, settings: Settings) -> dict:
    """Validates a reference image: it decodes, plus dimensions and
    metadata. The original is not modified and nothing is written to S3."""
    ext = job.extension.lower().lstrip(".")
    storage.validate_keys(job.source_key, None)
    s3 = storage.client(settings)
    metrics: dict = {}
    t_total = time.perf_counter()
    os.makedirs(settings.tmp_dir, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=settings.tmp_dir, prefix=f"ref-{job.job_id}-") as tmp:
        local, size = _fetch(s3, settings, job.source_key, ext, tmp, metrics)
        meta, meta_warning = metadata.extract(local, settings.exiftool_path)
        _image, info = _decode(local, ext, settings, metrics)
        del _image
    metrics["totalMs"] = _ms(t_total)
    meta.update({"width": info["width"], "height": info["height"], "fileSizeBytes": size})
    return {"metadata": meta, "decoder": info["decoder"], "warnings": [meta_warning] if meta_warning else [], "metrics": metrics}


# ── child-process execution ────────────────────────────────────────────

def _child(kind: str, payload: dict, settings: Settings, conn) -> None:
    try:
        if kind == "photo":
            result = run_photo_job(PhotoJob(**payload), settings)
        else:
            result = run_reference_job(ReferenceJob(**payload), settings)
        conn.send({"ok": True, "result": result})
    except errors.ProcessingError as err:
        conn.send({"ok": False, "error": err.to_dict()})
    except MemoryError:
        conn.send({"ok": False, "error": errors.ProcessingError(errors.OUT_OF_MEMORY, "Ran out of memory processing this photo.").to_dict()})
    except Exception as err:  # noqa: BLE001
        conn.send({"ok": False, "error": errors.ProcessingError(errors.INTERNAL, f"Unexpected error: {type(err).__name__}", retryable=True).to_dict()})
    finally:
        conn.close()


_CTX = mp.get_context("forkserver")
# Import heavy modules once in the (single-threaded) fork server; every job
# is still a brand-new process whose memory is freed when it exits.
_CTX.set_forkserver_preload(["app.processing", "app.decode", "app.metadata", "app.preview", "app.storage", "numpy", "rawpy", "PIL.Image", "boto3"])


def run_isolated(kind: str, payload: dict, settings: Settings) -> dict:
    """Runs a job in a child process with a hard timeout. Raises
    ProcessingError on failure."""
    parent, child = _CTX.Pipe(duplex=False)
    proc = _CTX.Process(target=_child, args=(kind, payload, settings, child), daemon=True)
    proc.start()
    child.close()
    try:
        if parent.poll(settings.job_timeout_s):
            msg = parent.recv()
            proc.join(10)
            if msg["ok"]:
                return msg["result"]
            e = msg["error"]
            raise errors.ProcessingError(e["code"], e["message"], e["retryable"])
        raise errors.ProcessingError(errors.TIMEOUT, f"Processing took longer than {settings.job_timeout_s}s.", retryable=True)
    except EOFError:
        proc.join(5)
        # Child died without reporting: SIGKILL is almost always the OOM killer.
        if proc.exitcode in (-9, 137):
            raise errors.ProcessingError(errors.OUT_OF_MEMORY, "Processing was stopped for using too much memory.")
        raise errors.ProcessingError(errors.INTERNAL, f"Processing stopped unexpectedly (exit {proc.exitcode}).", retryable=True)
    finally:
        if proc.is_alive():
            proc.kill()
            proc.join(5)
        parent.close()
        # A killed child can't run its own cleanup — remove its directory now,
        # plus anything stale from earlier crashes.
        remove_job_dirs(settings, payload.get("job_id", ""))
        _sweep_tmp(settings)


def remove_job_dirs(settings: Settings, job_id: str) -> None:
    if not job_id:
        return
    try:
        entries = os.listdir(settings.tmp_dir)
    except FileNotFoundError:
        return
    for name in entries:
        if name.startswith(f"job-{job_id}-") or name.startswith(f"ref-{job_id}-"):
            shutil.rmtree(os.path.join(settings.tmp_dir, name), ignore_errors=True)


def _sweep_tmp(settings: Settings, older_than_s: int | None = None) -> None:
    """Removes stale job directories (e.g. from a killed child)."""
    limit = older_than_s if older_than_s is not None else settings.job_timeout_s + 60
    try:
        entries = os.listdir(settings.tmp_dir)
    except FileNotFoundError:
        return
    now = time.time()
    for name in entries:
        if not (name.startswith("job-") or name.startswith("ref-")):
            continue
        path = os.path.join(settings.tmp_dir, name)
        try:
            if now - os.path.getmtime(path) > limit:
                shutil.rmtree(path, ignore_errors=True)
        except FileNotFoundError:
            pass


def payload_of(job) -> dict:
    return asdict(job)
