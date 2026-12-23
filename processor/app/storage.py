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
# Phase 8.1 historical collection photos (validated only; nothing is written):
# {studio}/historical/{collection}/originals/p{photoId}.{ext}
HISTORICAL_KEY = re.compile(r"^(\d+)/historical/(\d+)/originals/p\d+\.[A-Za-z0-9]{2,5}$")
PREVIEW_KEY = re.compile(r"^(\d+)/(\d+)/previews/[A-Za-z0-9._-]+\.jpg$")
EDITED_KEY = re.compile(r"^(\d+)/(\d+)/edited-previews/(\d+)/v(\d+)\.jpg$")
FULL_KEY = re.compile(r"^(\d+)/(\d+)/edited/(\d+)/v(\d+)/[0-9a-f-]{36}\.jpg$")
ORIGINAL_KEY = re.compile(r"^(\d+)/(\d+)/originals/[A-Za-z0-9-]+\.[A-Za-z0-9]{2,5}$")
# Phase 7 Auto Edit suggestion previews live under edited-previews/ (no new
# IAM permissions): {studio}/{project}/edited-previews/{photo}/auto-{uuid}.jpg
AUTO_KEY = re.compile(r"^(\d+)/(\d+)/edited-previews/(\d+)/auto-[0-9a-f-]{36}\.jpg$")


def validate_keys(source_key: str, preview_key: str | None) -> None:
    src = SOURCE_KEY.match(source_key or "")
    if not src and preview_key is None and HISTORICAL_KEY.match(source_key or ""):
        return  # reference-style validation of a historical photo: read-only
    if not src:
        raise errors.ProcessingError(errors.INVALID_REQUEST, "Source key is not an originals/ or references/ object.")
    if preview_key is None:
        return
    dst = PREVIEW_KEY.match(preview_key or "")
    if not dst:
        raise errors.ProcessingError(errors.INVALID_REQUEST, "Preview key must be a .jpg under previews/.")
    if src.group(1, 2) != dst.group(1, 2):
        raise errors.ProcessingError(errors.INVALID_REQUEST, "Preview must belong to the same studio and project as its source.")


def validate_edit_keys(source_key: str, output_key: str) -> None:
    """Edits read an original and write {studio}/{project}/edited-previews/{photo}/v{n}.jpg
    of the same studio/project — never originals/, references/ or previews/."""
    src = ORIGINAL_KEY.match(source_key or "")
    if not src:
        raise errors.ProcessingError(errors.INVALID_REQUEST, "Edits must read an originals/ object.")
    dst = EDITED_KEY.match(output_key or "")
    if not dst:
        raise errors.ProcessingError(errors.INVALID_REQUEST, "Edited output must be edited-previews/{photoId}/v{version}.jpg.")
    if src.group(1, 2) != dst.group(1, 2):
        raise errors.ProcessingError(errors.INVALID_REQUEST, "Edited output must belong to the same studio and project as its source.")


def validate_interactive_key(source_key: str) -> None:
    """Interactive previews read an original and write nothing to S3."""
    if not ORIGINAL_KEY.match(source_key or ""):
        raise errors.ProcessingError(errors.INVALID_REQUEST, "Interactive previews must read an originals/ object.")


def validate_auto_keys(source_key: str, output_key: str) -> None:
    """Auto Edit reads an original and writes one new suggestion preview of
    the same studio/project under edited-previews/{photo}/auto-{id}.jpg."""
    src = ORIGINAL_KEY.match(source_key or "")
    if not src:
        raise errors.ProcessingError(errors.INVALID_REQUEST, "Auto Edit must read an originals/ object.")
    dst = AUTO_KEY.match(output_key or "")
    if not dst:
        raise errors.ProcessingError(errors.INVALID_REQUEST, "Auto Edit output must be edited-previews/{photoId}/auto-{id}.jpg.")
    if src.group(1, 2) != dst.group(1, 2):
        raise errors.ProcessingError(errors.INVALID_REQUEST, "Auto Edit output must belong to the same studio and project as its source.")


def validate_full_keys(source_key: str, output_key: str) -> None:
    """Full renders read an original and write a NEW, uniquely named object
    {studio}/{project}/edited/{photo}/v{n}/{renderId}.jpg of the same studio/project."""
    src = ORIGINAL_KEY.match(source_key or "")
    if not src:
        raise errors.ProcessingError(errors.INVALID_REQUEST, "Renders must read an originals/ object.")
    dst = FULL_KEY.match(output_key or "")
    if not dst:
        raise errors.ProcessingError(errors.INVALID_REQUEST, "Output must be edited/{photoId}/v{version}/{renderId}.jpg.")
    if src.group(1, 2) != dst.group(1, 2):
        raise errors.ProcessingError(errors.INVALID_REQUEST, "Output must belong to the same studio and project as its source.")


def upload_with_checksum(s3, bucket: str, key: str, path: str, sha256_hex: str) -> None:
    """Uploads with a SHA-256 checksum that S3 verifies on receipt (it rejects
    the PUT with BadDigest on mismatch) and stores with the object, so the
    backend can verify it again later. Never relies on ETags (not an MD5 for
    multipart uploads)."""
    import base64
    b64 = base64.b64encode(bytes.fromhex(sha256_hex)).decode()
    try:
        with open(path, "rb") as fh:
            resp = s3.put_object(Bucket=bucket, Key=key, Body=fh, ContentType="image/jpeg",
                                 ChecksumAlgorithm="SHA256", ChecksumSHA256=b64, CacheControl="private, max-age=300")
    except (ClientError, BotoCoreError) as err:
        raise _storage_error(err, "Uploading output") from err
    echoed = resp.get("ChecksumSHA256")
    if echoed and echoed != b64:
        raise errors.ProcessingError(errors.STORAGE_ERROR, "Storage reported a different checksum for the uploaded output.", retryable=True)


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
