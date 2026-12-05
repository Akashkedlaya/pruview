"""Environment-driven settings. Every limit is configurable; defaults are
conservative so the service can share a small host with Gallery/CRM."""
from __future__ import annotations

import os
from dataclasses import dataclass

MB = 1024 * 1024


def _int(name: str, default: int, lo: int | None = None, hi: int | None = None) -> int:
    try:
        value = int(os.environ.get(name, ""))
    except ValueError:
        value = default
    if lo is not None:
        value = max(lo, value)
    if hi is not None:
        value = min(hi, value)
    return value


def _bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


@dataclass(frozen=True)
class Settings:
    shared_secret: str
    bucket: str
    region: str
    endpoint_url: str | None
    preview_max_edge: int
    preview_quality: int
    half_size: bool
    max_file_bytes: int
    max_pixels: int
    job_timeout_s: int
    concurrency: int
    tmp_dir: str
    max_tmp_bytes: int
    clock_skew_s: int
    exiftool_path: str
    full_max_pixels: int
    full_timeout_s: int
    full_concurrency: int
    tile_size: int
    full_bytes_per_pixel: int
    full_base_mb: int


def load() -> Settings:
    return Settings(
        shared_secret=os.environ.get("PROCESSOR_SHARED_SECRET", ""),
        bucket=os.environ.get("PROCESSOR_S3_BUCKET", ""),
        region=os.environ.get("PROCESSOR_S3_REGION", os.environ.get("AWS_REGION", "ap-south-1")),
        endpoint_url=os.environ.get("PROCESSOR_S3_ENDPOINT") or None,
        preview_max_edge=_int("PREVIEW_MAX_EDGE", 2048, 256, 8192),
        preview_quality=_int("PREVIEW_JPEG_QUALITY", 85, 40, 100),
        # Demosaic at half resolution: a 24 MP RAW becomes ~6 MP, still well
        # above the 2048 px preview, at roughly a quarter of the CPU/memory.
        half_size=_bool("PREVIEW_HALF_SIZE", True),
        max_file_bytes=_int("PROCESSOR_MAX_FILE_BYTES", 500 * MB, 1),
        max_pixels=_int("PROCESSOR_MAX_PIXELS", 120_000_000, 1),
        job_timeout_s=_int("PROCESSOR_JOB_TIMEOUT_SECONDS", 180, 5, 1800),
        concurrency=_int("PROCESSOR_CONCURRENCY", 1, 1, 8),
        tmp_dir=os.environ.get("PROCESSOR_TMP_DIR", "/tmp/pruview-processor"),
        max_tmp_bytes=_int("PROCESSOR_MAX_TMP_BYTES", 2048 * MB, 64 * MB),
        clock_skew_s=_int("PROCESSOR_CLOCK_SKEW_SECONDS", 300, 30, 3600),
        exiftool_path=os.environ.get("EXIFTOOL_PATH", "exiftool"),
        # Phase 5 full-resolution rendering
        full_max_pixels=_int("PROCESSOR_FULL_MAX_PIXELS", 62_000_000, 1),
        full_timeout_s=_int("PROCESSOR_FULL_TIMEOUT_SECONDS", 900, 30, 3600),
        full_concurrency=_int("PROCESSOR_FULL_CONCURRENCY", 1, 1, 4),
        tile_size=_int("PROCESSOR_TILE_SIZE", 1024, 256, 4096),
        # Admission estimate = base + bytes/pixel. Measured peaks (1 CPU): 489–592 MB
        # for 20–30 MP — mostly fixed (frame + one tile), so a base + slope model.
        full_bytes_per_pixel=_int("PROCESSOR_FULL_BYTES_PER_PIXEL", 16, 4, 200),
        full_base_mb=_int("PROCESSOR_FULL_BASE_MB", 200, 0, 4096),
    )
