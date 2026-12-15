"""Processing errors carry a stable code and whether retrying can help.
The Node.js job runner uses `retryable` to decide between re-queueing a
job and marking the photo PROCESSING_FAILED."""
from __future__ import annotations


class ProcessingError(Exception):
    def __init__(self, code: str, message: str, retryable: bool = False):
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = retryable

    def to_dict(self) -> dict:
        return {"code": self.code, "message": self.message, "retryable": self.retryable}


# Stable error codes
INVALID_REQUEST = "INVALID_REQUEST"
SOURCE_NOT_FOUND = "SOURCE_NOT_FOUND"
FILE_TOO_LARGE = "FILE_TOO_LARGE"
IMAGE_TOO_LARGE = "IMAGE_TOO_LARGE"
UNSUPPORTED_FORMAT = "UNSUPPORTED_FORMAT"
CORRUPTED_FILE = "CORRUPTED_FILE"
OUT_OF_MEMORY = "OUT_OF_MEMORY"
INSUFFICIENT_DISK = "INSUFFICIENT_DISK"
TIMEOUT = "TIMEOUT"
STORAGE_ERROR = "STORAGE_ERROR"
INTERNAL = "INTERNAL"
CANCELLED = "CANCELLED"
