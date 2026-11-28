"""S3 access. The service only ever reads `originals/` and `references/`
objects and writes new objects under `previews/` of the same studio and
project. Key shapes are validated here as defence in depth; the IAM policy
(infra/ai-editor-s3-setup.sh) enforces the same rule: no delete, and no
write access outside previews/."""
from __future__ import annotations

import re

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from . import errors
from .config import Settings

SOURCE_KEY = re.compile(r"^(\d+)/(\d+)/(originals|references)/[A-Za-z0-9-]+\.[A-Za-z0-9]{2,5}$")
PREVIEW_KEY = re.compile(r"^(\d+)/(\d+)/previews/[A-Za-z0-9._-]+\.jpg$")


def validate_keys(source_key: str, preview_key: str | None) -> None:
    src = SOURCE_KEY.match(source_key or "")
    if not src:
        raise errors.ProcessingError(errors.INVALID_REQUEST, "Source key is not an originals/ or references/ object.")
    if preview_key is None:
        return
    dst = PREVIEW_KEY.match(preview_key or "")
    if not dst:
        raise errors.ProcessingError(errors.INVALID_REQUEST, "Preview key must be a .jpg under previews/.")
    if src.group(1, 2) != dst.group(1, 2):
        raise errors.ProcessingError(errors.INVALID_REQUEST, "Preview must belong to the same studio and project as its source.")


def client(settings: Settings):
    cfg = Config(
        region_name=settings.region,
        retries={"max_attempts": 3, "mode": "standard"},
        connect_timeout=10,
        read_timeout=60,
        s3={"addressing_style": "path"} if settings.endpoint_url else None,
    )
    # Credentials come from the default chain (env vars / instance role) —
    # never from code.
    return boto3.client("s3", endpoint_url=settings.endpoint_url, config=cfg)


def _storage_error(err: Exception, what: str) -> errors.ProcessingError:
    if isinstance(err, ClientError):
        code = err.response.get("Error", {}).get("Code", "")
        status = err.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
        if code in ("404", "NoSuchKey", "NotFound") or status == 404:
            return errors.ProcessingError(errors.SOURCE_NOT_FOUND, f"{what}: object not found.")
        if code in ("403", "AccessDenied") or status == 403:
            return errors.ProcessingError(errors.STORAGE_ERROR, f"{what}: access denied.")
        return errors.ProcessingError(errors.STORAGE_ERROR, f"{what}: S3 error {code or status}.", retryable=True)
    return errors.ProcessingError(errors.STORAGE_ERROR, f"{what}: {type(err).__name__}.", retryable=True)


def object_size(s3, bucket: str, key: str) -> int:
    try:
        return int(s3.head_object(Bucket=bucket, Key=key)["ContentLength"])
    except (ClientError, BotoCoreError) as err:
        raise _storage_error(err, "Reading source") from err


def download(s3, bucket: str, key: str, dest: str) -> None:
    try:
        s3.download_file(bucket, key, dest)
    except (ClientError, BotoCoreError) as err:
        raise _storage_error(err, "Downloading source") from err


def upload_preview(s3, bucket: str, key: str, path: str) -> None:
    try:
        with open(path, "rb") as fh:
            s3.put_object(Bucket=bucket, Key=key, Body=fh, ContentType="image/jpeg", CacheControl="private, max-age=300")
    except (ClientError, BotoCoreError) as err:
        raise _storage_error(err, "Uploading preview") from err
