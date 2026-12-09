"""sfdb.py — AKASH SIR MODULE : Snowflake access for the ml-engine compute routes.

Every ``/aks/*`` route uses this instead of ``app.db.get_connection()`` (pyodbc /
SQL Server). The existing MSSQL compute routes are untouched.

Four things are solved here ONCE so no compute route has to think about them
(plan sheet 08):

1. **Named binds.** The MSSQL routes use ``?`` positional pyodbc binds, and the
   Node originals use ``@name``. ``query()`` accepts ``@name`` and rewrites it,
   so a ported query differs from its original by as little as possible.

2. **UPPERCASE keys.** Snowflake upper-cases unquoted identifiers, so a row is
   ``{'MAJ_CAT': ...}``. Code carried over that reads ``row['Maj_Cat']`` would
   raise KeyError — or worse, ``row.get('Maj_Cat')`` returns None and a plan
   column silently becomes zero. ``rows_as_dicts`` returns a mapping that is
   case-insensitive on lookup, so both spellings work.

3. **Bulk write.** Row-by-row ``INSERT`` through the connector is the single
   easiest way to make Snowflake feel broken (~100-300 ms per statement versus
   ~1-5 ms on local SQL Server). ``write_rows`` / ``write_dataframe`` stage the
   data and ``COPY INTO`` it.

4. **Warehouse routing.** Compute runs on ``AKS_WH_L``; the interactive reads
   the routes do for dropdowns run on ``AKS_WH_XS``.

Plan reference: docs/AKASH_SIR_MODULE_Snowflake_Migration_Plan.xlsx sheets 07-08.
"""

from __future__ import annotations

import atexit
import csv
import gzip
import logging
import os
import time
import re
import tempfile
import threading
import uuid
from collections.abc import Mapping
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterable, Iterator, Sequence

from dotenv import load_dotenv

load_dotenv()

logger = logging.getLogger(__name__)

# ── Configuration ───────────────────────────────────────────────────────────
# SF_* / SNOWFLAKE_* are already set for the existing Snowflake modules. The
# AKS_SF_* overrides let this module point elsewhere without disturbing the
# D-Weekly / D-Monthly stack that shares the same account.
_ACCOUNT = os.getenv("AKS_SF_ACCOUNT") or os.getenv("SNOWFLAKE_ACCOUNT") or os.getenv("SF_ACCOUNT")
_USER = os.getenv("AKS_SF_USER") or os.getenv("SNOWFLAKE_USER") or os.getenv("SF_USER")
_PASSWORD = os.getenv("AKS_SF_PASSWORD") or os.getenv("SNOWFLAKE_PASSWORD") or os.getenv("SF_PASSWORD")
DATABASE = os.getenv("AKS_SF_DATABASE") or os.getenv("SNOWFLAKE_DATABASE") or "V2RETAIL"

# Deliberately NOT SNOWFLAKE_SCHEMA / SF_SCHEMA. Those point at BRONZE and GOLD
# respectively — GOLD is another team's schema, read by the live Transfer In
# module. This module owns the AKS_* schemas (plan sheet 07 §2).
DEFAULT_SCHEMA = os.getenv("AKS_SF_SCHEMA") or "AKS_SILVER"

# Compute is the default here (unlike the Node adapter, whose default is XS):
# ml-engine exists to run the engines.
COMPUTE_WH = os.getenv("AKS_SF_LOAD_WAREHOUSE") or "AKS_WH_L"
READ_WH = os.getenv("AKS_SF_WAREHOUSE") or "AKS_WH_XS"
UNLOAD_WH = os.getenv("AKS_SF_UNLOAD_WAREHOUSE") or "AKS_WH_XL"

BRONZE = f"{DATABASE}.AKS_BRONZE"
SILVER = f"{DATABASE}.AKS_SILVER"
GOLD = f"{DATABASE}.AKS_GOLD"
OPS = f"{DATABASE}.AKS_OPS"

STAGE_UPLOAD = f"@{BRONZE}.STG_AKS_UPLOAD"
STAGE_MIGRATION = f"@{BRONZE}.STG_AKS_MIGRATION"
STAGE_UNLOAD = f"@{GOLD}.STG_AKS_UNLOAD"

_FILE_FORMAT = f"{BRONZE}.FF_AKS_CSV"


class SnowflakeConfigError(RuntimeError):
    """Raised when the Snowflake credentials are not configured."""


def _assert_config() -> None:
    # A password is no longer required: key-pair auth supplies the credential
    # instead, and on this account it is the only thing Snowflake still accepts
    # for a batch user (see sf_auth.py). Only ACCOUNT and USER are universal.
    missing = [name for name, val in (("ACCOUNT", _ACCOUNT), ("USER", _USER)) if not val]
    if missing:
        raise SnowflakeConfigError(
            "Snowflake config incomplete — missing "
            + ", ".join(f"SF_{m}" for m in missing)
            + ". Set SF_ACCOUNT / SF_USER (or the AKS_SF_* overrides) in the environment."
        )
    from .sf_auth import private_key_path

    if not private_key_path() and not _PASSWORD:
        raise SnowflakeConfigError(
            "Snowflake has no usable credential — set SF_PRIVATE_KEY_PATH to the .p8 key "
            "(preferred; password auth is refused by this account's MFA policy) "
            "or SF_PASSWORD as a fallback."
        )


# ── Case-insensitive row mapping ────────────────────────────────────────────
class Row(Mapping):
    """A result row that can be read as ``row['MAJ_CAT']`` or ``row['maj_cat']``.

    Snowflake returns UPPERCASE keys. Ported code that already uses UPPERCASE
    works unchanged; code carried over from a mixed-case MSSQL result also
    works, instead of silently reading None and turning a plan column into zero.

    Kept deliberately light — a dict subclass with a lowered index, not a Proxy
    — because compute paths build hundreds of thousands of these.
    """

    __slots__ = ("_d", "_lower")

    def __init__(self, data: dict):
        self._d = data
        self._lower = {k.lower(): k for k in data}

    def __getitem__(self, key):
        if key in self._d:
            return self._d[key]
        real = self._lower.get(str(key).lower())
        if real is None:
            raise KeyError(key)
        return self._d[real]

    def __iter__(self) -> Iterator[str]:
        return iter(self._d)

    def __len__(self) -> int:
        return len(self._d)

    def __contains__(self, key) -> bool:
        return key in self._d or str(key).lower() in self._lower

    def get(self, key, default=None):
        try:
            return self[key]
        except KeyError:
            return default

    def as_dict(self) -> dict:
        return dict(self._d)

    def __repr__(self) -> str:  # pragma: no cover - debug aid
        return f"Row({self._d!r})"


# ── Named-bind rewriting ────────────────────────────────────────────────────
_AT_NAME = re.compile(r"@([A-Za-z_][A-Za-z0-9_]*)")


def bind_named(sql: str, params: dict | None) -> tuple[str, list]:
    """Rewrite ``@name`` placeholders to positional ``%s`` and build the bind list.

    Quote- and comment-aware: an ``@`` inside a string literal (an email
    address) or inside a ``--`` / ``/* */`` comment is left alone. ``@@name``
    (a T-SQL system variable that should not have survived the port) is also
    left alone so it fails loudly rather than being bound to something.

    An unknown ``@name`` raises. A typo'd bind that quietly became NULL would
    produce wrong rows rather than an exception, which is the failure mode this
    whole migration is trying to avoid.

    Uses ``%s`` (pyformat) rather than ``?`` because snowflake-connector-python
    defaults to ``pyformat`` paramstyle.
    """
    if not params:
        return sql, []

    known = {k.lower(): v for k, v in params.items()}
    used: set[str] = set()
    out: list[str] = []
    binds: list[Any] = []
    i, n = 0, len(sql)

    while i < n:
        ch = sql[i]

        if ch == "'":  # single-quoted literal
            start = i
            i += 1
            while i < n:
                if sql[i] == "'" and i + 1 < n and sql[i + 1] == "'":
                    i += 2
                    continue
                if sql[i] == "'":
                    i += 1
                    break
                i += 1
            out.append(sql[start:i])
            continue

        if ch == '"':  # quoted identifier
            start = i
            i += 1
            while i < n and sql[i] != '"':
                i += 1
            i += 1
            out.append(sql[start:i])
            continue

        if ch == "-" and sql[i + 1 : i + 2] == "-":  # line comment
            start = i
            while i < n and sql[i] != "\n":
                i += 1
            out.append(sql[start:i])
            continue

        if ch == "/" and sql[i + 1 : i + 2] == "*":  # block comment
            start = i
            i += 2
            while i < n and not (sql[i] == "*" and sql[i + 1 : i + 2] == "/"):
                i += 1
            i += 2
            out.append(sql[start : min(i, n)])
            continue

        if ch == "@":
            if sql[i + 1 : i + 2] == "@":
                out.append("@@")
                i += 2
                continue
            m = _AT_NAME.match(sql, i)
            if m:
                key = m.group(1).lower()
                if key not in known:
                    raise KeyError(
                        f"Snowflake bind error: SQL references @{m.group(1)} but no such "
                        f"parameter was supplied. Supplied: {', '.join(sorted(known)) or '(none)'}"
                    )
                binds.append(known[key])
                used.add(key)
                out.append("%s")
                i = m.end()
                continue

        out.append(ch)
        i += 1

    for key in known:
        if key not in used:
            logger.warning("[aks-sf] parameter %r supplied but not referenced in the SQL", key)

    return "".join(out), binds


# ── Connections ─────────────────────────────────────────────────────────────
# How many times to retry the LOGIN itself, over and above the connector's own two
# attempts. Measured on this host 2026-09-04: the FIRST connection of a process
# frequently dies with
#     250003 ... SSLError("bad handshake: ... 'wrong version number'")
# and the immediately following attempt succeeds — three runs in a row gave
# FAIL / OK / OK. "wrong version number" means the peer answered a TLS hello with
# something that was not TLS, so this is a network-path problem (a middlebox, or an
# IPv6 route that answers differently), not a credential or certificate one.
#
# The connector retries twice and then raises 250001 "Could not connect to Snowflake
# backend after 2 attempt(s)", which surfaced as a 500 on /season-rollup. This outer
# retry covers the gap. It does NOT weaken TLS: no insecure_mode, no verification
# change — it just tries the handshake again.
#
# If this ever stops being intermittent, the retry will not save you and the real
# fix is with the network: check SYSTEM$ALLOWLIST against the firewall and whether
# TLS is being intercepted.
_CONNECT_ATTEMPTS = int(os.getenv("AKS_SF_CONNECT_ATTEMPTS", "3"))
_CONNECT_BACKOFF_S = float(os.getenv("AKS_SF_CONNECT_BACKOFF", "0.5"))


def connect(*, schema: str | None = None, warehouse: str | None = None, role: str | None = None):
    """Open a Snowflake connection. Caller owns closing it — prefer ``session()``."""
    _assert_config()
    import snowflake.connector  # imported lazily; not every ml-engine route needs it
    from .sf_connect import connect_with_deadline

    last: Exception | None = None
    for attempt in range(1, _CONNECT_ATTEMPTS + 1):
        try:
            # Deadline-bound: a stalled login once hung every endpoint here for
            # 80 minutes. See sf_connect.py.
            return connect_with_deadline(
                lambda: _connect_once(snowflake.connector, schema, warehouse, role))
        except Exception as e:                                    # noqa: BLE001
            # Only transient transport failures are retried. A bad password or a
            # missing role must fail on the first attempt and say so, not be
            # retried three times and reported as a connectivity problem.
            msg = str(e)
            transient = ("250003" in msg or "250001" in msg
                         or "wrong version number" in msg
                         or "bad handshake" in msg)
            if not transient or attempt == _CONNECT_ATTEMPTS:
                raise
            last = e
            logger.warning("[sfdb] connect attempt %d/%d failed (%s); retrying in %.1fs",
                           attempt, _CONNECT_ATTEMPTS, msg.splitlines()[0][:120],
                           _CONNECT_BACKOFF_S)
            time.sleep(_CONNECT_BACKOFF_S * attempt)
    raise last  # unreachable; kept so the function has no implicit None return


def _connect_once(snowflake_connector, schema, warehouse, role):
    from .sf_auth import credentials
    from .sf_connect import LOGIN_TIMEOUT_S

    conn = snowflake_connector.connect(
        account=_ACCOUNT,
        **credentials(_USER, _PASSWORD),
        login_timeout=LOGIN_TIMEOUT_S,
        database=DATABASE,
        schema=schema or DEFAULT_SCHEMA,
        warehouse=warehouse or COMPUTE_WH,
        role=role or os.getenv("AKS_SF_ROLE") or None,
        client_session_keep_alive=True,
        # Pinned so a change to the account default cannot shift date-bucketed
        # aggregates by a day at month boundaries (plan sheet 08).
        timezone="Asia/Kolkata",
    )
    # Per-module QUERY_TAG for cost attribution — best-effort, never raises.
    try:
        from .sf_query_tag import apply as _apply_tag
        _apply_tag(conn)
    except Exception:
        pass
    return conn


@contextmanager
def session(*, schema: str | None = None, warehouse: str | None = None, role: str | None = None):
    """Context-managed connection.

    Use this when several statements must share session state — the compute
    engines do, because they set a warehouse and then run a sequence of reads
    and one bulk write.
    """
    conn = connect(schema=schema, warehouse=warehouse, role=role)
    try:
        yield conn
    finally:
        try:
            conn.close()
        except Exception:  # pragma: no cover - closing a dead connection
            pass


# ── Connection pool for the one-shot helpers ────────────────────────────────
# query() / execute() / scalar() / … used to open a connection, run ONE statement
# and close it. The login is the expensive part: measured 0.36-3.06 s against
# 0.09 s for the SELECT itself, and AKASHV2KART logged in ~19,000 times a week
# because of it. These helpers now borrow an idle connection instead.
#
# Only statements that leave no session state behind are pooled. Anything that
# changes the session — USE, ALTER SESSION, SET, a transaction, a temp object, a
# CALL (a caller's-rights procedure can do any of those) — gets a private
# connection that is closed afterwards, exactly as before. A false positive here
# only costs a login; a false negative would hand the next caller a session with
# someone else's warehouse or open transaction, so the patterns lean wide.
#
# session() / connect() are NOT pooled: the compute engines hold one connection
# across temp tables and BEGIN/COMMIT, and they own its lifetime.
#
# AKS_SF_POOL=0 turns this off (every helper call logs in again, as before).
_POOL_ENABLED = os.getenv("AKS_SF_POOL", "1").strip().lower() not in ("0", "false", "no")
_POOL_MAX = int(os.getenv("AKS_SF_POOL_MAX", "8"))            # idle connections kept per (schema, warehouse)
_POOL_IDLE_S = float(os.getenv("AKS_SF_POOL_IDLE_S", "600"))  # an idle connection older than this is closed, not reused

_pool: dict[tuple[str, str], list[tuple[Any, float]]] = {}
_pool_lock = threading.Lock()

_SESSION_STATE_RE = re.compile(
    r"\bUSE\s+(?:WAREHOUSE|SCHEMA|DATABASE|ROLE|SECONDARY)\b"
    r"|\bALTER\s+SESSION\b"
    r"|\b(?:BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK)\b"
    r"|\b(?:TEMP|TEMPORARY|VOLATILE)\s+(?:TABLE|VIEW|STAGE|SEQUENCE|FILE\s+FORMAT)\b"
    r"|\bCALL\b|\bEXECUTE\s+IMMEDIATE\b",
    re.IGNORECASE,
)
# SET / UNSET only at the start of the statement — "UPDATE t\n SET x = 1" is harmless.
_LEADING_SET_RE = re.compile(r"^(?:\s+|--[^\n]*(?:\n|$)|/\*.*?\*/)*(?:SET|UNSET)\s", re.IGNORECASE | re.DOTALL)

# Errors that mean the pooled SESSION died while idle (token expired, session
# dropped, socket closed). Snowflake rejects the statement before running it, so
# retrying once on a fresh login cannot apply a write twice.
_DEAD_SESSION_MARKERS = (
    "390111", "390112", "390114", "250002",
    "Authentication token has expired", "Session no longer exists", "Connection is closed",
)


def _poolable(text: str) -> bool:
    return _POOL_ENABLED and not _SESSION_STATE_RE.search(text) and not _LEADING_SET_RE.match(text)


def _pool_key(schema: str | None, warehouse: str) -> tuple[str, str]:
    return ((schema or DEFAULT_SCHEMA).upper(), warehouse.upper())


def _close_quiet(conn) -> None:
    try:
        conn.close()
    except Exception:  # pragma: no cover - closing a dead connection
        pass


def _tag_literal():
    """The QUERY_TAG this request should run under, as its SQL literal (None = untagged)."""
    try:
        from .sf_query_tag import _literal, current
        tag = current()
        return _literal(tag) if tag else None
    except Exception:  # noqa: BLE001 — tagging is best-effort
        return None


def _retag(conn) -> None:
    """Point a reused session's QUERY_TAG at the current request.

    connect() tags a new session once; a pooled one still carries the tag of
    whichever endpoint used it last, which would bill this request's credits to
    that module on the Cost Monitor. One ALTER SESSION, and only when it differs.
    """
    if os.getenv("SF_QUERY_TAG_ENABLED", "1").strip().lower() in ("0", "false", "no"):
        return
    want = _tag_literal()
    if want == getattr(conn, "_aks_tag", None):
        return
    try:
        cur = conn.cursor()
        try:
            cur.execute(f"ALTER SESSION SET QUERY_TAG = {want}" if want else "ALTER SESSION UNSET QUERY_TAG")
        finally:
            cur.close()
        conn._aks_tag = want
    except Exception as e:  # noqa: BLE001
        logger.debug("[sfdb] could not re-tag pooled session: %s", e)


def _checkout(key: tuple[str, str]):
    """An idle pooled connection for ``key``, or a new login. Returns (conn, reused)."""
    now = time.monotonic()
    conn, stale = None, []
    with _pool_lock:
        idle = _pool.get(key)
        while idle:
            c, since = idle.pop()             # LIFO: the most recently used is the least likely to be dead
            if now - since < _POOL_IDLE_S and not c.is_closed():
                conn = c
                break
            stale.append(c)
    for c in stale:
        _close_quiet(c)
    if conn is not None:
        _retag(conn)
        return conn, True
    conn = connect(schema=key[0], warehouse=key[1])
    conn._aks_tag = _tag_literal()            # connect() already applied it
    return conn, False


def _checkin(key: tuple[str, str], conn) -> None:
    if conn.is_closed():
        return
    with _pool_lock:
        idle = _pool.setdefault(key, [])
        if len(idle) < _POOL_MAX:
            idle.append((conn, time.monotonic()))
            return
    _close_quiet(conn)


def _run_pooled(run, text: str, *, warehouse: str, schema: str | None = None):
    """``run(conn)`` on a pooled connection; a private one for session-changing SQL."""
    if not _poolable(text):
        with session(warehouse=warehouse, schema=schema) as c:
            return run(c)
    key = _pool_key(schema, warehouse)
    conn, reused = _checkout(key)
    try:
        out = run(conn)
    except Exception as exc:
        # Never return a connection that just failed to the pool — it may be dead,
        # or mid-way through something. Retry once only if the idle session died.
        _close_quiet(conn)
        if not (reused and any(m in str(exc) for m in _DEAD_SESSION_MARKERS)):
            raise
        logger.info("[sfdb] pooled session was dead (%s); retrying on a fresh login", str(exc).splitlines()[0][:120])
        conn = connect(schema=key[0], warehouse=key[1])
        conn._aks_tag = _tag_literal()
        try:
            out = run(conn)
        except Exception:
            _close_quiet(conn)
            raise
    _checkin(key, conn)
    return out


@contextmanager
def _borrow(text: str, *, warehouse: str, schema: str | None = None):
    """Context-managed form of the pool, for the streaming reader. No retry: a
    stream that fails part-way cannot be replayed safely."""
    if not _poolable(text):
        with session(warehouse=warehouse, schema=schema) as c:
            yield c
        return
    key = _pool_key(schema, warehouse)
    conn, _ = _checkout(key)
    ok = False
    try:
        yield conn
        ok = True
    finally:
        if ok:
            _checkin(key, conn)
        else:
            _close_quiet(conn)                # includes a consumer abandoning the stream early


def pool_stats() -> dict:
    """Idle connections per (schema, warehouse) — for /health and debugging."""
    with _pool_lock:
        return {"enabled": _POOL_ENABLED, "max_idle_per_key": _POOL_MAX,
                "idle": {f"{s}@{w}": len(v) for (s, w), v in _pool.items()}}


# ── Keep one READ_WH connection warm ─────────────────────────────────────────
# Sign-in and /api/auth/refresh read APP_AUTH through this pool. After a quiet
# spell longer than _POOL_IDLE_S every idle connection is dropped, and the next
# request pays a FRESH login: measured 5-30 s on DataCenter (09-Dec-2026), once
# 60 s+ (SnowflakeConnectTimeout). The browser gave up on /refresh first, so a
# page reload landed on /login, and a reload a few minutes later (the login had
# meanwhile finished and been pooled) signed straight back in. A "SELECT 1"
# every AKS_SF_POOL_WARM_S keeps one connection under the idle limit. It needs
# no warehouse, so it costs no credits. AKS_SF_POOL_WARM_S=0 turns it off.
_POOL_WARM_S = float(os.getenv("AKS_SF_POOL_WARM_S", "240"))
_warm_started = False


def start_keep_warm() -> None:
    global _warm_started
    if _warm_started or not _POOL_ENABLED or _POOL_WARM_S <= 0:
        return
    _warm_started = True

    def _loop():
        while True:
            try:
                query("SELECT 1", warehouse=READ_WH)
            except Exception as e:  # noqa: BLE001 — try again next round
                logger.warning("[sfdb] keep-warm failed: %s", str(e).splitlines()[0][:160])
            time.sleep(_POOL_WARM_S)

    threading.Thread(target=_loop, name="sfdb-keep-warm", daemon=True).start()


@atexit.register
def _drain_pool() -> None:
    with _pool_lock:
        conns = [c for idle in _pool.values() for c, _ in idle]
        _pool.clear()
    for c in conns:
        _close_quiet(c)


# ── Reads ───────────────────────────────────────────────────────────────────
def query(
    sql: str,
    params: dict | None = None,
    *,
    warehouse: str | None = None,
    schema: str | None = None,
    conn=None,
) -> list[Row]:
    """Run a statement and return all rows as case-insensitive mappings."""
    text, binds = bind_named(sql, params)
    if conn is not None:
        return _fetch(conn, text, binds)
    return _run_pooled(lambda c: _fetch(c, text, binds), text, warehouse=warehouse or READ_WH, schema=schema)


def query_one(sql: str, params: dict | None = None, **kw) -> Row | None:
    rows = query(sql, params, **kw)
    return rows[0] if rows else None


def scalar(sql: str, params: dict | None = None, **kw):
    """First column of the first row, or None."""
    row = query_one(sql, params, **kw)
    if row is None:
        return None
    return next(iter(row.values()), None)


def iter_rows(
    sql: str,
    params: dict | None = None,
    *,
    batch_size: int = 20_000,
    warehouse: str | None = None,
    conn=None,
) -> Iterator[Row]:
    """Stream rows without materialising the whole result set.

    Compute paths read hundreds of thousands of wide rows; holding them all has
    OOM-killed services in this project before.
    """

    text, binds = bind_named(sql, params)

    def _run(c):
        cur = c.cursor()
        try:
            cur.execute(text, binds)
            cols = [d[0] for d in cur.description]
            while True:
                chunk = cur.fetchmany(batch_size)
                if not chunk:
                    break
                for r in chunk:
                    yield Row(dict(zip(cols, r)))
        finally:
            cur.close()

    if conn is not None:
        yield from _run(conn)
    else:
        with _borrow(text, warehouse=warehouse or COMPUTE_WH) as c:
            yield from _run(c)


def read_dataframe(sql: str, params: dict | None = None, *, warehouse: str | None = None, conn=None):
    """Result as a pandas DataFrame with UPPERCASE column names.

    The compute engines are pandas-based, so this is the main read path for
    them. Column case is left as Snowflake returns it (UPPERCASE) — normalising
    to something else here would just move the surprise.
    """
    text, binds = bind_named(sql, params)

    def _run(c):
        cur = c.cursor()
        try:
            cur.execute(text, binds)
            return cur.fetch_pandas_all()
        finally:
            cur.close()

    if conn is not None:
        return _run(conn)
    return _run_pooled(_run, text, warehouse=warehouse or COMPUTE_WH)


def _fetch(conn, text: str, binds: list) -> list[Row]:
    cur = conn.cursor()
    try:
        cur.execute(text, binds)
        if cur.description is None:
            return []
        cols = [d[0] for d in cur.description]
        return [Row(dict(zip(cols, r))) for r in cur.fetchall()]
    except Exception as exc:  # add the query id — see below
        raise _enrich(exc, text) from exc
    finally:
        cur.close()


def execute(sql: str, params: dict | None = None, *, warehouse: str | None = None, conn=None) -> int:
    """Run a DML/DDL statement. Returns rowcount where the driver reports one."""
    text, binds = bind_named(sql, params)

    def _run(c):
        cur = c.cursor()
        try:
            cur.execute(text, binds)
            return cur.rowcount or 0
        except Exception as exc:
            raise _enrich(exc, text) from exc
        finally:
            cur.close()

    if conn is not None:
        return _run(conn)
    return _run_pooled(_run, text, warehouse=warehouse or COMPUTE_WH)


# ── Bulk writes ─────────────────────────────────────────────────────────────
def write_rows(
    table: str,
    columns: Sequence[str],
    rows: Iterable[Sequence[Any]],
    *,
    truncate: bool = False,
    delete_where: str | None = None,
    delete_params: dict | None = None,
    stage: str = STAGE_UPLOAD,
    warehouse: str | None = None,
    conn=None,
) -> dict:
    """Load rows into ``table`` via a staged gzipped CSV.

    The ONLY sanctioned write path for more than a handful of rows. An explicit
    column list is always emitted, because column-order drift is the failure
    mode that produces plausible wrong numbers rather than an error
    (plan sheet 12 §1).

    Returns ``{'rows_written', 'rows_loaded', 'stage_path'}`` and raises if the
    two counts disagree — a silent short load must never read as success.
    """
    if not columns:
        raise ValueError("write_rows: columns is required")
    if truncate and delete_where:
        raise ValueError("write_rows: pass truncate OR delete_where, not both")

    token = f"{re.sub(r'[^A-Za-z0-9_]', '_', table)[:60]}_{uuid.uuid4().hex[:8]}"
    tmp = Path(tempfile.gettempdir()) / f"aks_{token}.csv.gz"

    rows_written = 0
    # compresslevel 1 (04-Nov-2026): the default 9 is several times slower on a ~0.5 GB plan CSV for a
    # slightly smaller upload; the load and its row-count check are unchanged.
    with gzip.open(tmp, "wt", compresslevel=1, newline="", encoding="utf-8") as fh:
        w = csv.writer(fh, quoting=csv.QUOTE_MINIMAL, lineterminator="\n")
        w.writerow(columns)  # SKIP_HEADER = 1 in FF_AKS_CSV
        for row in rows:
            w.writerow(["" if v is None else v for v in row])
            rows_written += 1

    own_conn = conn is None
    c = conn or connect(warehouse=warehouse or COMPUTE_WH)
    try:
        cur = c.cursor()
        try:
            if rows_written == 0:
                # An empty file for a scope is a legitimate "there is nothing
                # here" instruction, so still honour the clear-out.
                if truncate:
                    cur.execute(f"TRUNCATE TABLE {table}")
                elif delete_where:
                    dtext, dbinds = bind_named(f"DELETE FROM {table} WHERE {delete_where}", delete_params)
                    cur.execute(dtext, dbinds)
                return {"rows_written": 0, "rows_loaded": 0, "stage_path": None}

            put_path = str(tmp).replace("\\", "/")
            # PUT is connection-scoped, so the COPY must run on this same cursor.
            cur.execute(
                f"PUT 'file://{put_path}' {stage}/{token}/ AUTO_COMPRESS = FALSE OVERWRITE = TRUE"
            )

            if truncate:
                cur.execute(f"TRUNCATE TABLE {table}")
            elif delete_where:
                dtext, dbinds = bind_named(f"DELETE FROM {table} WHERE {delete_where}", delete_params)
                cur.execute(dtext, dbinds)

            cur.execute(
                f"COPY INTO {table} ({', '.join(columns)}) "
                f"FROM {stage}/{token}/ "
                f"FILE_FORMAT = (FORMAT_NAME = {_FILE_FORMAT}) "
                f"ON_ERROR = ABORT_STATEMENT PURGE = TRUE"
            )
            copy_rows = cur.fetchall()
            copy_cols = [d[0].upper() for d in cur.description]
            idx = copy_cols.index("ROWS_LOADED") if "ROWS_LOADED" in copy_cols else None
            rows_loaded = sum(int(r[idx] or 0) for r in copy_rows) if idx is not None else 0

            if rows_loaded != rows_written:
                raise RuntimeError(
                    f"write_rows row-count mismatch on {table}: staged {rows_written} rows but "
                    f"COPY INTO loaded {rows_loaded}. Do NOT treat this as a successful write."
                )
            return {
                "rows_written": rows_written,
                "rows_loaded": rows_loaded,
                "stage_path": f"{stage}/{token}/",
            }
        finally:
            cur.close()
    finally:
        if own_conn:
            try:
                c.close()
            except Exception:
                pass
        try:
            tmp.unlink()
        except OSError:
            pass


def write_dataframe(
    df,
    table: str,
    *,
    truncate: bool = False,
    delete_where: str | None = None,
    delete_params: dict | None = None,
    warehouse: str | None = None,
    conn=None,
) -> dict:
    """Load a pandas DataFrame into ``table``.

    Column names are upper-cased to match Snowflake's unquoted identifiers, so a
    DataFrame carrying the MSSQL result's mixed-case names lands correctly
    instead of failing on an unknown column.
    """
    cols = [str(c).upper() for c in df.columns]
    # itertuples is materially faster than iterrows on the wide plan frames.
    rows = (tuple(None if _is_na(v) else v for v in t) for t in df.itertuples(index=False, name=None))
    return write_rows(
        table,
        cols,
        rows,
        truncate=truncate,
        delete_where=delete_where,
        delete_params=delete_params,
        warehouse=warehouse,
        conn=conn,
    )


def _is_na(v) -> bool:
    # Avoid importing pandas at module scope; NaN != NaN is enough for floats,
    # and pandas NaT / NA both compare unequal to themselves too.
    try:
        return v != v
    except Exception:  # pragma: no cover
        return False


def unload(sql: str, params: dict | None = None, *, max_file_size: int = 250_000_000, conn=None) -> dict:
    """Unload a query to the stage for the export paths (COPY INTO @stage, then GET)."""
    token = f"unload_{uuid.uuid4().hex[:10]}"
    dest = f"{STAGE_UNLOAD}/{token}/"
    text, binds = bind_named(sql, params)

    def _run(c):
        cur = c.cursor()
        try:
            cur.execute(
                f"COPY INTO {dest} FROM ({text}) "
                "FILE_FORMAT = (TYPE = CSV FIELD_OPTIONALLY_ENCLOSED_BY = '\"' COMPRESSION = GZIP) "
                f"HEADER = TRUE MAX_FILE_SIZE = {int(max_file_size)} OVERWRITE = TRUE",
                binds,
            )
            res = cur.fetchall()
            cols = [d[0].upper() for d in cur.description]
            idx = cols.index("ROWS_UNLOADED") if "ROWS_UNLOADED" in cols else None
            n = sum(int(r[idx] or 0) for r in res) if idx is not None else 0
            return {"stage_path": dest, "rows_unloaded": n}
        finally:
            cur.close()

    if conn is not None:
        return _run(conn)
    with session(warehouse=UNLOAD_WH) as c:
        return _run(c)


# ── Introspection ───────────────────────────────────────────────────────────
def table_exists(schema: str, table: str) -> bool:
    n = scalar(
        f"SELECT COUNT(*) FROM {DATABASE}.INFORMATION_SCHEMA.TABLES "
        "WHERE TABLE_SCHEMA = @s AND TABLE_NAME = @t",
        {"s": _bare(schema), "t": table.upper()},
    )
    return int(n or 0) > 0


def columns_of(schema: str, table: str) -> list[Row]:
    return query(
        f"SELECT COLUMN_NAME, DATA_TYPE, NUMERIC_PRECISION, NUMERIC_SCALE, "
        f"CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE, ORDINAL_POSITION "
        f"FROM {DATABASE}.INFORMATION_SCHEMA.COLUMNS "
        "WHERE TABLE_SCHEMA = @s AND TABLE_NAME = @t ORDER BY ORDINAL_POSITION",
        {"s": _bare(schema), "t": table.upper()},
    )


def ping() -> dict:
    """Connectivity + configuration probe. Read-only."""
    row = query_one(
        "SELECT CURRENT_ACCOUNT() AS ACCOUNT, CURRENT_DATABASE() AS DATABASE, "
        "CURRENT_SCHEMA() AS SCHEMA, CURRENT_WAREHOUSE() AS WAREHOUSE, "
        "CURRENT_ROLE() AS ROLE, CURRENT_VERSION() AS VERSION"
    )
    schemas = query(
        f"SELECT SCHEMA_NAME FROM {DATABASE}.INFORMATION_SCHEMA.SCHEMATA "
        r"WHERE SCHEMA_NAME LIKE 'AKS\_%' ORDER BY SCHEMA_NAME"
    )
    out = row.as_dict() if row else {}
    out["AKS_SCHEMAS"] = [s["SCHEMA_NAME"] for s in schemas]
    return out


def _bare(schema: str) -> str:
    return str(schema).split(".")[-1].upper()


def _enrich(exc: Exception, sql: str) -> Exception:
    """Attach the Snowflake query id.

    ``sfqid`` is the only practical way to find a statement in QUERY_HISTORY.
    Losing it turns a five-minute investigation into an afternoon — the existing
    D-Report dump path learned this when a 500 swallowed the real error.
    """
    sfqid = getattr(exc, "sfqid", None)
    snippet = " ".join(str(sql).split())[:220]
    detail = f"{exc}" + (f" [sfqid={sfqid}]" if sfqid else "") + f"\n  SQL: {snippet}"
    new = type(exc)(detail) if isinstance(exc, RuntimeError) else RuntimeError(detail)
    if sfqid:
        setattr(new, "sfqid", sfqid)
    return new
