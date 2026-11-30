"""ttl_cache.py — a small in-process TTL cache for the hot, read-only metadata endpoints.

Measured Nov-2026 (QUERY_HISTORY, 7 days): GET /sf-day-trend/params 1,804 queries, GET
/sf-mis-report/catalogue 807, POST /sf-mis-report/values 168, POST /sf-day-trend/values 142 -
the same picker lists asked for again every time a page opens. These endpoints are pure reads,
so their response can be served from memory for a short while.

Rules
-----
* The key is the FULL normalised request: endpoint name plus every query/body parameter,
  serialised as canonical JSON (sorted keys). None of the cached endpoints varies by caller.
* Only successful results are stored. An exception is never cached; a caller can also veto a
  result (``cacheable``), e.g. a catalogue degraded by a failed sub-read.
* Values are deep-copied in and out, so a caller mutating its response cannot alter the cache.
* ``refresh`` bypasses the read and stores the fresh result.
* Bounded: at most ``AKS_META_CACHE_MAX`` entries; expired ones go first, then the oldest.
* Concurrent misses on the same key are collapsed (sync callers): one computes, the rest wait
  for it and reuse its result; if it failed they compute for themselves.

Configuration
-------------
    AKS_META_CACHE=0                off (every request computes, as before)
    AKS_META_CACHE_TTL_S=300        params / catalogue
    AKS_VALUES_CACHE_TTL_S=120      value lists
    AKS_META_CACHE_MAX=256          entries in total
"""

from __future__ import annotations

import copy
import json
import os
import threading
import time
from typing import Any, Callable


def _env_on(name: str, default: str = "1") -> bool:
    return os.getenv(name, default).strip().lower() not in ("0", "false", "no", "off")


META_TTL_S = float(os.getenv("AKS_META_CACHE_TTL_S", "300"))
VALUES_TTL_S = float(os.getenv("AKS_VALUES_CACHE_TTL_S", "120"))


def make_key(name: str, *parts: Any) -> str:
    """Canonical key: the endpoint name and every request input, order-independent for dicts."""
    norm = []
    for p in parts:
        if hasattr(p, "model_dump"):          # a pydantic request body
            p = p.model_dump()
        norm.append(p)
    return name + "|" + json.dumps(norm, sort_keys=True, separators=(",", ":"), default=str)


def is_refresh(v) -> bool:
    return str(v if v is not None else "").strip().lower() in ("1", "true", "yes", "on")


class TTLCache:
    def __init__(self, *, max_entries: int | None = None, enabled: bool | None = None,
                 clock: Callable[[], float] = time.monotonic):
        self.max_entries = int(os.getenv("AKS_META_CACHE_MAX", "256")) if max_entries is None else max_entries
        self.enabled = _env_on("AKS_META_CACHE") if enabled is None else enabled
        self._clock = clock
        self._data: dict[str, tuple[float, float, Any]] = {}     # key -> (expires, stored_at, value)
        self._lock = threading.Lock()
        self._inflight: dict[str, threading.Lock] = {}
        self.hits = self.misses = 0

    def get(self, key: str):
        """(True, value) on a live hit, else (False, None)."""
        if not self.enabled:
            return False, None
        now = self._clock()
        with self._lock:
            ent = self._data.get(key)
            if ent is None or ent[0] <= now:
                if ent is not None:
                    del self._data[key]
                self.misses += 1
                return False, None
            self.hits += 1
            val = ent[2]
        return True, copy.deepcopy(val)

    def set(self, key: str, value: Any, ttl: float) -> None:
        if not self.enabled or ttl <= 0 or self.max_entries <= 0:
            return
        val = copy.deepcopy(value)
        now = self._clock()
        with self._lock:
            self._data[key] = (now + ttl, now, val)
            if len(self._data) > self.max_entries:
                for k in [k for k, e in self._data.items() if e[0] <= now]:
                    del self._data[k]
                while len(self._data) > self.max_entries:
                    oldest = min(self._data, key=lambda k: self._data[k][1])
                    del self._data[oldest]

    def invalidate(self, prefix: str = "") -> None:
        with self._lock:
            for k in [k for k in self._data if k.startswith(prefix)]:
                del self._data[k]

    def get_or_compute(self, key: str, fn: Callable[[], Any], ttl: float, *,
                       refresh: bool = False, cacheable: Callable[[Any], bool] | None = None):
        """Cached ``fn()``. Exceptions propagate and are never stored."""
        if not self.enabled:
            return fn()
        if not refresh:
            hit, val = self.get(key)
            if hit:
                return val
        with self._lock:
            gate = self._inflight.setdefault(key, threading.Lock())
        with gate:
            if not refresh:
                hit, val = self.get(key)          # someone computed it while we waited
                if hit:
                    return val
            try:
                val = fn()
                if cacheable is None or cacheable(val):
                    self.set(key, val, ttl)
                return val
            finally:
                with self._lock:
                    if self._inflight.get(key) is gate:
                        del self._inflight[key]

    def __len__(self) -> int:
        with self._lock:
            return len(self._data)


CACHE = TTLCache()
