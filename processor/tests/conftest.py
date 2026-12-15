import dataclasses
import io
import os
import socket

import pytest

FIXTURES = os.environ.get("RAW_FIXTURES_DIR", "/fixtures")
RAW_FILES = sorted(
    f for f in (os.listdir(FIXTURES) if os.path.isdir(FIXTURES) else [])
    if f.rsplit(".", 1)[-1].lower() in {"cr2", "cr3", "nef", "arw", "raf", "dng", "orf", "rw2"}
)
needs_fixtures = pytest.mark.skipif(not RAW_FILES, reason=f"genuine RAW fixtures not found in {FIXTURES}")

BUCKET = "pruview-processor-test"


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture(scope="session")
def s3_endpoint():
    """A real S3 API (moto server) reachable from spawned child processes."""
    from moto.server import ThreadedMotoServer

    os.environ.update(AWS_ACCESS_KEY_ID="testing", AWS_SECRET_ACCESS_KEY="testing", AWS_DEFAULT_REGION="ap-south-1")
    port = _free_port()
    server = ThreadedMotoServer(ip_address="127.0.0.1", port=port, verbose=False)
    server.start()
    endpoint = f"http://127.0.0.1:{port}"
    import boto3
    boto3.client("s3", endpoint_url=endpoint, region_name="ap-south-1").create_bucket(
        Bucket=BUCKET, CreateBucketConfiguration={"LocationConstraint": "ap-south-1"})
    yield endpoint
    server.stop()


@pytest.fixture
def settings(tmp_path, s3_endpoint):
    from app.config import load
    base = load()
    return dataclasses.replace(
        base, shared_secret="test-secret", bucket=BUCKET, endpoint_url=s3_endpoint,
        tmp_dir=str(tmp_path / "work"), job_timeout_s=120, cache_dir=str(tmp_path / "cache"),
    )


@pytest.fixture
def s3(s3_endpoint):
    import boto3
    return boto3.client("s3", endpoint_url=s3_endpoint, region_name="ap-south-1")


def fixture_path(name: str) -> str:
    return os.path.join(FIXTURES, name)


def jpeg_bytes(size=(1200, 800), orientation=None, gps=False, color=(200, 120, 60)) -> bytes:
    from PIL import Image
    img = Image.new("RGB", size, color)
    exif = Image.Exif()
    if orientation:
        exif[0x0112] = orientation
    if gps:
        exif[0x8825] = {1: "N", 2: (12.0, 58.0, 0.0), 3: "E", 4: (77.0, 35.0, 0.0)}
    buf = io.BytesIO()
    img.save(buf, "JPEG", exif=exif.tobytes())
    return buf.getvalue()
