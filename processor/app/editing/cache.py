"""Bounded on-disk cache for interactive editing (Phase 6).

Two kinds of entries, both under settings.cache_dir:

  src-<hash>.<ext>      a downloaded ORIGINAL (read-only copy). Originals are
                        immutable and their S3 keys are unique per upload, so
                        the key identifies the bytes.
  lin-<hash>.npy/.json  a decoded, white-balanced, resized, baseline-
                        normalised linear float32 intermediate — exactly the
                        `Source.linear` the Phase 4 edit job renders from —
                        plus its decode info. Keyed by (source key, white
                        balance, long edge, decode mode, engine version).

Every adjustment except white balance runs after this stage, so a slider
change renders from the cached intermediate without re-downloading or
re-decoding the RAW. White balance is applied by LibRaw during decoding
(the physically correct stage), so each distinct white balance is its own
intermediate.

Bounds: total bytes (LRU by mtime, touched on every hit) and age (entries
idle longer than the TTL are removed). Writes are atomic (temp file +
rename), so concurrent child processes never see partial entries; a reader
holding an evicted file keeps a valid handle (POSIX unlink semantics).
Nothing here is ever uploaded anywhere.
"""
from __future__ import annotations

import hashlib
import json
import os
import time

import numpy as np

from .. import storage
from ..config import Settings
from . import ENGINE_VERSION
from .recipe import WhiteBalance

LAYOUT = "1"


def _h(*parts) -> str:
    return hashlib.sha256("|".join(str(p) for p in parts).encode()).hexdigest()[:40]


def wb_key(wb: WhiteBalance) -> str:
    return "as_shot" if wb.mode == "as_shot" else f"custom:{float(wb.temperature):.1f}:{float(wb.tint):.2f}"


class Cache:
    def __init__(self, settings: Settings):
        self.dir = settings.cache_dir
        self.max_bytes = settings.cache_max_bytes
        self.ttl = settings.cache_ttl_s
        self.half_size = settings.half_size
        self.enabled = self.max_bytes > 0
        if self.enabled:
            os.makedirs(self.dir, exist_ok=True)

    # ── paths ──────────────────────────────────────────────────────────
    def _src_path(self, key: str, ext: str) -> str:
        return os.path.join(self.dir, f"src-{_h(LAYOUT, key)}.{ext}")

    def _lin_base(self, key: str, wb: WhiteBalance, edge: int) -> str:
        return os.path.join(self.dir, f"lin-{_h(LAYOUT, key, wb_key(wb), edge, self.half_size, ENGINE_VERSION)}")

    def _index_path(self, key: str) -> str:
        """Per-source index of which white balances are cached (for drafts)."""
        return os.path.join(self.dir, f"idx-{_h(LAYOUT, key)}.json")

    @staticmethod
    def _touch(path: str) -> None:
        try:
            os.utime(path, None)
        except FileNotFoundError:
            pass

    # ── originals ──────────────────────────────────────────────────────
    def source(self, s3, bucket: str, key: str, ext: str, max_bytes: int, metrics: dict) -> str:
        """Local path of the original, downloading it on a miss."""
        if not self.enabled:
            raise RuntimeError("cache disabled")
        path = self._src_path(key, ext)
        if os.path.exists(path):
            self._touch(path)
            metrics["sourceCache"] = "hit"
            return path
        from .. import errors
        size = storage.object_size(s3, bucket, key)
        if size > max_bytes:
            raise errors.ProcessingError(errors.FILE_TOO_LARGE, f"File is {size / 1048576:.0f} MB; the limit is {max_bytes / 1048576:.0f} MB.")
        self.evict(reserve=size)
        tmp = f"{path}.{os.getpid()}.part"
        t = time.perf_counter()
        try:
            storage.download(s3, bucket, key, tmp)
            os.replace(tmp, path)
        finally:
            if os.path.exists(tmp):
                os.remove(tmp)
        metrics["downloadMs"] = int((time.perf_counter() - t) * 1000)
        metrics["sourceBytes"] = size
        metrics["sourceCache"] = "miss"
        return path

    # ── decoded intermediates ──────────────────────────────────────────
    def get_linear(self, key: str, wb: WhiteBalance, edge: int):
        """(linear float32 array, info) or (None, None)."""
        if not self.enabled:
            return None, None
        base = self._lin_base(key, wb, edge)
        try:
            with open(base + ".json") as fh:
                info = json.load(fh)
            arr = np.load(base + ".npy", mmap_mode="r")
            lin = np.array(arr, dtype=np.float32)        # private copy; the mapping is released
            del arr
        except (FileNotFoundError, ValueError, OSError):
            return None, None
        self._touch(base + ".npy")
        self._touch(base + ".json")
        return lin, info

    def put_linear(self, key: str, wb: WhiteBalance, edge: int, lin: np.ndarray, info: dict) -> None:
        if not self.enabled:
            return
        base = self._lin_base(key, wb, edge)
        self.evict(reserve=lin.nbytes + 4096)
        pid = os.getpid()
        with open(f"{base}.json.{pid}.part", "w") as fh:
            json.dump(info, fh)
        os.replace(f"{base}.json.{pid}.part", base + ".json")
        with open(f"{base}.npy.{pid}.part", "wb") as fh:
            np.save(fh, np.ascontiguousarray(lin, dtype=np.float32))
        os.replace(f"{base}.npy.{pid}.part", base + ".npy")
        self._record(key, wb, edge)

    def _record(self, key: str, wb: WhiteBalance, edge: int) -> None:
        path = self._index_path(key)
        try:
            with open(path) as fh:
                idx = json.load(fh)
        except (FileNotFoundError, ValueError):
            idx = []
        entry = {"wb": wb.model_dump(mode="json"), "edge": edge}
        idx = [e for e in idx if e != entry] + [entry]
        tmp = f"{path}.{os.getpid()}.part"
        with open(tmp, "w") as fh:
            json.dump(idx[-16:], fh)
        os.replace(tmp, path)

    def any_linear(self, key: str, edge: int):
        """Any cached intermediate of this source at this edge, as-shot first:
        (linear, info, WhiteBalance) or (None, None, None). Used only for
        clearly-labelled approximate white-balance drafts."""
        if not self.enabled:
            return None, None, None
        try:
            with open(self._index_path(key)) as fh:
                idx = json.load(fh)
        except (FileNotFoundError, ValueError):
            return None, None, None
        idx.sort(key=lambda e: e["wb"]["mode"] != "as_shot")
        for e in idx:
            if e["edge"] != edge:
                continue
            wb = WhiteBalance.model_validate(e["wb"])
            lin, info = self.get_linear(key, wb, edge)
            if lin is not None:
                return lin, info, wb
        return None, None, None

    # ── bounds ─────────────────────────────────────────────────────────
    def entries(self) -> list[tuple[str, int, float]]:
        out = []
        try:
            names = os.listdir(self.dir)
        except FileNotFoundError:
            return out
        for name in names:
            path = os.path.join(self.dir, name)
            try:
                st = os.stat(path)
            except FileNotFoundError:
                continue
            out.append((path, st.st_size, st.st_mtime))
        return out

    def usage_bytes(self) -> int:
        return sum(size for _p, size, _m in self.entries())

    def evict(self, reserve: int = 0) -> int:
        """Removes expired entries, then least-recently-used ones until
        `reserve` more bytes fit in the budget. Returns bytes removed."""
        if not self.enabled:
            return 0
        now = time.time()
        removed = 0
        live = []
        for path, size, mtime in self.entries():
            stale_part = path.endswith(".part") and now - mtime > 600
            if stale_part or now - mtime > self.ttl:
                try:
                    os.remove(path)
                    removed += size
                except FileNotFoundError:
                    pass
            elif not path.endswith(".part"):
                live.append((path, size, mtime))
        total = sum(s for _p, s, _m in live)
        for path, size, _m in sorted(live, key=lambda e: e[2]):
            if total + reserve <= self.max_bytes:
                break
            try:
                os.remove(path)
                removed += size
                total -= size
            except FileNotFoundError:
                pass
        return removed
