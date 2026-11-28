"""Service-to-service authentication.

Every job request from the Node.js backend carries:
  X-Pruview-Timestamp: unix seconds
  X-Pruview-Signature: hex HMAC-SHA256(secret, f"{timestamp}.{raw body}")

The signature binds the exact body, and the timestamp bounds replay to the
allowed clock skew. The service is also only reachable on the internal
Docker network (no published port)."""
from __future__ import annotations

import hashlib
import hmac
import time


def sign(secret: str, timestamp: str, body: bytes) -> str:
    return hmac.new(secret.encode(), timestamp.encode() + b"." + body, hashlib.sha256).hexdigest()


def verify(secret: str, timestamp: str | None, signature: str | None, body: bytes,
           max_skew_s: int, now: float | None = None) -> bool:
    if not secret or not timestamp or not signature:
        return False
    try:
        ts = int(timestamp)
    except ValueError:
        return False
    current = time.time() if now is None else now
    if abs(current - ts) > max_skew_s:
        return False
    return hmac.compare_digest(sign(secret, timestamp, body), signature)
