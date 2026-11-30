"""sf_pool.py — reuse authenticated Snowflake sessions behind the per-request connect factories.

Why this module exists
----------------------
About 150 call sites open a connection per request through ``get_sf_connection()`` /
``get_snowflake_connection()`` and close it in a ``finally``. The login is the expensive part
(0.4-3 s measured, against ~0.1 s for a dropdown SELECT). The factories now hand out a
``PooledConnection``: a thin wrapper over a real ``SnowflakeConnection`` whose ``close()``
returns the session to a small idle pool instead of logging out — but ONLY when the session is
provably as clean as a fresh login would be. Call sites are unchanged.

What makes a session NOT reusable (it is closed, exactly as before)
-------------------------------------------------------------------
* any statement that changes session state: USE ..., ALTER SESSION (other than QUERY_TAG,
  which is re-set on every checkout anyway), SET / UNSET variables, BEGIN / COMMIT /
  ROLLBACK statements, TEMP / TEMPORARY objects, CALL, EXECUTE IMMEDIATE;
* any statement that RAISED (it may have been cancelled, timed out, or left mid-transaction);
* ``execute_stream`` or ``autocommit(False)`` (not inspected — treated as dirty);
* a session that the cancel guard (app/sf_cancel.py) registered: SYSTEM$CANCEL_ALL_QUERIES
  works by session id, and a session that went back to the pool could be cancelled while it
  is serving somebody else's request;
* ``close()`` called while a statement is still running on another thread;
* the session is already closed, the pool for its key is full, or pooling is disabled.

A false positive costs one login; a false negative would leak state into another request, so
the rules lean wide (a column named CALL is enough to retire a session).

On checkout
-----------
An idle session older than ``AKS_SF_ROUTE_POOL_IDLE_S`` is closed, not reused. A reused one is
re-tagged with this request's QUERY_TAG (one ALTER SESSION, only when it differs) and, if it sat
idle longer than ``AKS_SF_ROUTE_POOL_PING_S``, pinged with ``SELECT 1``. A failure of either
discards it and the next candidate (or a fresh login) is used.

Configuration
-------------
    AKS_SF_ROUTE_POOL=0            off: every factory call logs in, as before (AKS_SF_POOL=0 too)
    AKS_SF_ROUTE_POOL_MAX=8        idle sessions kept per (factory, account, user, db, schema, wh)
    AKS_SF_ROUTE_POOL_IDLE_S=300   idle sessions older than this are closed
    AKS_SF_ROUTE_POOL_PING_S=60    idle longer than this -> SELECT 1 before reuse
"""

from __future__ import annotations

import atexit
import logging
import os
import re
import threading
import time
from typing import Any, Callable, Hashable

logger = logging.getLogger(__name__)


def _env_on(name: str, default: str = "1") -> bool:
    return os.getenv(name, default).strip().lower() not in ("0", "false", "no", "off")


ENABLED = _env_on("AKS_SF_ROUTE_POOL") and _env_on("AKS_SF_POOL")
MAX_IDLE = int(os.getenv("AKS_SF_ROUTE_POOL_MAX", "8"))
IDLE_S = float(os.getenv("AKS_SF_ROUTE_POOL_IDLE_S", "300"))
PING_S = float(os.getenv("AKS_SF_ROUTE_POOL_PING_S", "60"))

# Same shape as sfdb._SESSION_STATE_RE, plus a bare leading USE (``USE V2RETAIL.X``).
_SESSION_STATE_RE = re.compile(
    r"\bUSE\s+(?:WAREHOUSE|SCHEMA|DATABASE|ROLE|SECONDARY)\b"
    r"|\bALTER\s+SESSION\b"
    r"|\b(?:BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK)\b"
    r"|\b(?:TEMP|TEMPORARY|VOLATILE)\s+(?:TABLE|VIEW|STAGE|SEQUENCE|FILE\s+FORMAT|FUNCTION|PROCEDURE)\b"
    r"|\bCALL\b|\bEXECUTE\s+IMMEDIATE\b",
    re.IGNORECASE,
)
_LEAD = r"^(?:\s+|--[^\n]*(?:\n|$)|/\*.*?\*/)*"
_LEADING_SET_RE = re.compile(_LEAD + r"(?:SET|UNSET|USE)\s", re.IGNORECASE | re.DOTALL)
# The one ALTER SESSION that is harmless to pool: the QUERY_TAG, which checkout re-sets anyway.
_QUERY_TAG_ONLY_RE = re.compile(
    _LEAD + r"ALTER\s+SESSION\s+(?:SET\s+QUERY_TAG\s*=\s*'(?:[^']|'')*'|UNSET\s+QUERY_TAG)\s*;?\s*$",
    re.IGNORECASE | re.DOTALL,
)

_UNKNOWN_TAG = object()   # the session's QUERY_TAG is not known -> always re-set on checkout


def changes_session(sql) -> bool:
    """True if running ``sql`` may leave state on the session (see the module docstring)."""
    text = sql if isinstance(sql, str) else str(sql or "")
    if _QUERY_TAG_ONLY_RE.match(text):
        return False
    return bool(_SESSION_STATE_RE.search(text) or _LEADING_SET_RE.match(text))


def _is_tag_statement(sql) -> bool:
    return isinstance(sql, str) and bool(_QUERY_TAG_ONLY_RE.match(sql))


def _closed_error():
    try:
        from snowflake.connector.errors import DatabaseError
        return DatabaseError(msg="Connection is closed", errno=250002)
    except Exception:  # noqa: BLE001 - connector not importable (tests)
        return RuntimeError("Connection is closed")


def _close_quiet(raw) -> None:
    try:
        raw.close()
    except Exception:  # noqa: BLE001 - closing a dead connection
        pass


def _tagging_enabled() -> bool:
    return _env_on("SF_QUERY_TAG_ENABLED")


def _tag_literal():
    """This request's QUERY_TAG as its SQL literal, or None when untagged."""
    try:
        from .sf_query_tag import _literal, current
        tag = current()
        return _literal(tag) if tag else None
    except Exception:  # noqa: BLE001
        return None


# ── Wrappers ────────────────────────────────────────────────────────────────
class PooledCursor:
    """Forwards to the real cursor; inspects every statement for session-state changes."""

    def __init__(self, owner: "PooledConnection", raw_cursor):
        object.__setattr__(self, "_owner", owner)
        object.__setattr__(self, "_raw", raw_cursor)

    def _run(self, method: str, sql, args, kwargs):
        owner = self._owner
        owner._begin(sql)
        try:
            out = getattr(self._raw, method)(sql, *args, **kwargs)
        except BaseException:
            owner._taint("statement raised")
            raise
        finally:
            owner._end()
        return self if out is self._raw else out

    def execute(self, command, *args, **kwargs):
        return self._run("execute", command, args, kwargs)

    def executemany(self, command, *args, **kwargs):
        return self._run("executemany", command, args, kwargs)

    def execute_async(self, command, *args, **kwargs):
        # The statement keeps running after this returns: never pool the session.
        self._owner._taint("execute_async")
        return self._run("execute_async", command, args, kwargs)

    def __iter__(self):
        return iter(self._raw)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        try:
            self._raw.close()
        except Exception:  # noqa: BLE001
            pass
        return False

    def __getattr__(self, name):
        return getattr(self._raw, name)

    def __setattr__(self, name, value):
        setattr(self._raw, name, value)


class PooledConnection:
    """A ``SnowflakeConnection`` stand-in whose ``close()`` may return the session to the pool."""

    def __init__(self, pool: "SessionPool", key: Hashable, raw):
        d = self.__dict__
        d["_pool"], d["_key"], d["_rawc"], d["_last"] = pool, key, raw, raw
        d["_lock"] = threading.Lock()
        d["_inflight"] = 0
        d["_dirty"] = None            # reason string once the session must not be reused

    # -- bookkeeping used by PooledCursor --------------------------------------
    def _live(self):
        raw = self._rawc
        if raw is None:
            raise _closed_error()
        return raw

    def _taint(self, why: str) -> None:
        with self._lock:
            if self.__dict__["_dirty"] is None:
                self.__dict__["_dirty"] = why

    def _begin(self, sql) -> None:
        with self._lock:
            if self._rawc is None:
                raise _closed_error()
            self.__dict__["_inflight"] += 1
        if _is_tag_statement(sql):
            # A route re-tagging its own session (sf_query_tag.apply): fine to pool, but the
            # pool no longer knows the tag, so the next checkout sets it again.
            try:
                self._last._aks_tag = _UNKNOWN_TAG
            except Exception:  # noqa: BLE001
                self._taint("could not record tag")
        elif changes_session(sql):
            self._taint("session-state statement")

    def _end(self) -> None:
        with self._lock:
            self.__dict__["_inflight"] -= 1

    # -- connection API ---------------------------------------------------------
    def cursor(self, *args, **kwargs):
        return PooledCursor(self, self._live().cursor(*args, **kwargs))

    def execute_string(self, sql_text, *args, **kwargs):
        raw = self._live()
        self._begin(sql_text)
        try:
            return raw.execute_string(sql_text, *args, **kwargs)
        except BaseException:
            self._taint("statement raised")
            raise
        finally:
            self._end()

    def execute_stream(self, *args, **kwargs):
        self._taint("execute_stream")
        return self._live().execute_stream(*args, **kwargs)

    def autocommit(self, mode):
        if not mode:
            self._taint("autocommit off")
        return self._live().autocommit(mode)

    def is_closed(self):
        raw = self._rawc
        return True if raw is None else raw.is_closed()

    def close(self, *args, **kwargs):
        with self._lock:
            raw = self._rawc
            if raw is None:
                return
            self.__dict__["_rawc"] = None
            dirty = self.__dict__["_dirty"]
            if self._inflight:
                dirty = dirty or "closed while a statement was running"
        if getattr(raw, "_aks_no_pool", False):
            dirty = dirty or "tracked by the cancel guard"
        self._pool._release(self._key, raw, dirty)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        # Mirrors SnowflakeConnection.__exit__: commit on success, rollback on error, close.
        try:
            raw = self._live()
            if exc_type is None:
                raw.commit()
            else:
                self._taint("context exited with an error")
                raw.rollback()
        finally:
            self.close()
        return False

    def __getattr__(self, name):
        raw = self.__dict__.get("_rawc")
        if raw is None:
            val = getattr(self.__dict__["_last"], name)
            if callable(val):
                raise _closed_error()
            return val                    # plain attribute reads (session_id ...) still answer
        return getattr(raw, name)

    def __setattr__(self, name, value):
        setattr(self._live(), name, value)


# ── The pool ────────────────────────────────────────────────────────────────
class SessionPool:
    def __init__(self, *, enabled=None, max_idle=None, idle_s=None, ping_s=None,
                 clock: Callable[[], float] = time.monotonic):
        self.enabled = ENABLED if enabled is None else enabled
        self.max_idle = MAX_IDLE if max_idle is None else max_idle
        self.idle_s = IDLE_S if idle_s is None else idle_s
        self.ping_s = PING_S if ping_s is None else ping_s
        self._clock = clock
        self._idle: dict[Hashable, list[tuple[Any, float]]] = {}
        self._lock = threading.Lock()
        self.stats = {"opened": 0, "reused": 0, "returned": 0, "discarded": 0}

    def _count(self, k):
        with self._lock:
            self.stats[k] += 1

    def connect(self, key: Hashable, open_fn: Callable[[], Any]):
        """A connection for ``key``: a validated idle session, else ``open_fn()`` (a new login)."""
        if not self.enabled:
            return open_fn()
        while True:
            raw, since = self._pop(key)
            if raw is None:
                break
            if self._validate(raw, self._clock() - since):
                self._count("reused")
                return PooledConnection(self, key, raw)
            _close_quiet(raw)
            self._count("discarded")
        raw = open_fn()
        self._count("opened")
        try:
            # The open functions apply the request's tag on login (best effort).
            raw._aks_tag = _tag_literal() if _tagging_enabled() else None
        except Exception:  # noqa: BLE001 - an object that refuses attributes is never pooled
            return raw
        return PooledConnection(self, key, raw)

    def _pop(self, key):
        now, stale = self._clock(), []
        found = (None, 0.0)
        with self._lock:
            idle = self._idle.get(key)
            while idle:
                raw, since = idle.pop()           # LIFO: most recently used = least likely dead
                if now - since < self.idle_s:
                    found = (raw, since)
                    break
                stale.append(raw)
        for raw in stale:
            _close_quiet(raw)
            self._count("discarded")
        return found

    def _validate(self, raw, idle_for: float) -> bool:
        try:
            if raw.is_closed():
                return False
            pinged = False
            if _tagging_enabled():
                want = _tag_literal()
                if getattr(raw, "_aks_tag", _UNKNOWN_TAG) != want:
                    cur = raw.cursor()
                    try:
                        cur.execute(f"ALTER SESSION SET QUERY_TAG = {want}" if want
                                    else "ALTER SESSION UNSET QUERY_TAG")
                    finally:
                        cur.close()
                    raw._aks_tag = want
                    pinged = True
            if not pinged and idle_for >= self.ping_s:
                cur = raw.cursor()
                try:
                    cur.execute("SELECT 1")
                    cur.fetchall()
                finally:
                    cur.close()
            return True
        except Exception as e:  # noqa: BLE001 - a dead idle session; log in again instead
            logger.info("[sf-pool] idle session failed its check (%s); discarding",
                        str(e).splitlines()[0][:120] if str(e) else type(e).__name__)
            return False

    def _release(self, key, raw, dirty) -> None:
        try:
            closed = raw.is_closed()
        except Exception:  # noqa: BLE001
            closed = True
        if dirty or closed or not self.enabled:
            if dirty:
                logger.debug("[sf-pool] not pooling session: %s", dirty)
            if not closed:
                _close_quiet(raw)
            self._count("discarded")
            return
        with self._lock:
            idle = self._idle.setdefault(key, [])
            if len(idle) < self.max_idle:
                idle.append((raw, self._clock()))
                self.stats["returned"] += 1
                return
        _close_quiet(raw)
        self._count("discarded")

    def idle_count(self, key=None) -> int:
        with self._lock:
            if key is not None:
                return len(self._idle.get(key, []))
            return sum(len(v) for v in self._idle.values())

    def snapshot(self) -> dict:
        with self._lock:
            return {"enabled": self.enabled, "max_idle_per_key": self.max_idle,
                    "idle": sum(len(v) for v in self._idle.values()), **self.stats}

    def drain(self) -> None:
        with self._lock:
            conns = [raw for idle in self._idle.values() for raw, _ in idle]
            self._idle.clear()
        for raw in conns:
            _close_quiet(raw)


POOL = SessionPool()
atexit.register(POOL.drain)


def pooled_connect(key: Hashable, open_fn: Callable[[], Any]):
    return POOL.connect(key, open_fn)
