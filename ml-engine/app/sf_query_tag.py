"""
Application-level Snowflake QUERY_TAG — so cost can be attributed to a MODULE and an API
endpoint instead of guessed from SQL text.

WHY THIS EXISTS
───────────────
Snowflake bills a warehouse, not a feature. ACCOUNT_USAGE can tell you that V2_WH burned 966
credits this month; it cannot tell you that 40% of that was the D-Monthly Rebuild All and 12%
was a report dump — because nothing in the SQL says so. Guessing from QUERY_TEXT works but it is a heuristic: it breaks on shared tables, cannot see which
endpoint called, and cannot distinguish a Plan run from a Report read of the same table.

Setting QUERY_TAG at the session level fixes that at the source. Every query the session runs
then carries the tag, and BOTH SNOWFLAKE.ACCOUNT_USAGE.QUERY_HISTORY and
QUERY_ATTRIBUTION_HISTORY expose QUERY_TAG as a column — so per-module credits become a
GROUP BY, not an inference.

THE TAG
───────
A compact JSON object, so Snowflake can read it with TRY_PARSE_JSON(QUERY_TAG):mod::string:

    {"app":"df","mod":"d-monthly","ep":"POST /sf-monthly/run","usr":"admin"}

  app  always "df" — lets a cost query separate this application's sessions from everything
       else on the account (SAP loads, CRM ingest, Snowsight) with one predicate.
  mod  the module, from MODULE_MAP below.
  ep   METHOD + path of the API call that opened the session.
  usr  the app user, when the request carried one.

COST AND SAFETY
───────────────
One extra ALTER SESSION per CONNECTION (not per query) — a single sub-100 ms round trip on a
session that lives for a whole run. It is applied best-effort and NEVER raises: a failure to
tag must not take down a forecast run, so every call site wraps it and logs at debug.

THREADS
───────
The context is a ContextVar. FastAPI's threadpool copies context into sync endpoint handlers,
so request-driven work is tagged automatically. Bare `threading.Thread` workers (the run-all
fan-out, Rebuild All, dump workers) do NOT inherit it — they must call `bind()` with the tag
captured at submit time via `current()`. See sf_monthly._runall_worker for the pattern.
"""
import os
import json
import logging
import contextvars

logger = logging.getLogger(__name__)

APP = "df"

# Request path prefix -> module name. Longest prefix wins, so '/sf-monthly/report-export' can
# be split out from '/sf-monthly' later without touching anything else. These names are what
# QUERY_HISTORY is grouped by when attributing cost per module.
MODULE_MAP = [
    ("/sf-monthly/report", "d-monthly-report"),
    ("/sf-monthly", "d-monthly"),
    ("/sf-gandola/report", "d-weekly-report"),
    ("/sf-gandola", "d-weekly"),
    ("/sf-month-plan", "month-rollup"),
    ("/sf-month-sublevel", "sublevel-month"),
    ("/sf-sublevel", "sublevel"),
    ("/sf-month-flr-", "flr-rollup-month"),
    ("/sf-flr-", "flr-rollup"),
    ("/sf-bkfld-majcat", "bookfold"),
    ("/sf-kpi", "kpi"),
    ("/sf-planogram-bom", "planogram"),
    ("/sf-division", "store-division"),
    ("/sf-subdiv", "store-subdiv"),
    ("/sf-seg", "store-seg"),
    ("/aks", "aks-module"),
    ("/dumps", "dump"),
    ("/bgt-data", "budget"),
    ("/cont-", "contribution"),
]
DEFAULT_MODULE = "other"


def module_for_path(path: str) -> str:
    p = (path or "").lower()
    best, best_len = DEFAULT_MODULE, -1
    for prefix, mod in MODULE_MAP:
        if p.startswith(prefix) and len(prefix) > best_len:
            best, best_len = mod, len(prefix)
    return best


_CTX: contextvars.ContextVar = contextvars.ContextVar("sf_query_tag", default=None)


def current():
    """The tag dict in force on this thread, or None."""
    return _CTX.get()


def bind(tag):
    """Install a tag dict on the current context/thread. Returns the ContextVar token."""
    return _CTX.set(tag)


def reset(token):
    try:
        _CTX.reset(token)
    except Exception:
        pass


def for_request(method: str, path: str, user: str | None = None):
    return {"app": APP, "mod": module_for_path(path),
            "ep": f"{(method or '').upper()} {path}", **({"usr": user} if user else {})}


def for_module(module: str, note: str | None = None):
    """Tag for work with no HTTP request behind it — schedulers, background workers."""
    return {"app": APP, "mod": module, "ep": note or f"background:{module}"}


def _literal(tag) -> str:
    """The tag as a single-quoted SQL literal, hard-capped at Snowflake's 2000-char limit."""
    s = json.dumps(tag, separators=(",", ":"))[:900]
    return "'" + s.replace("\\", "\\\\").replace("'", "''") + "'"


def apply(conn, tag=None) -> bool:
    """Best-effort ALTER SESSION SET QUERY_TAG on an open connection.

    Never raises. Tagging is an observability nicety; a Snowflake hiccup here must not fail a
    forecast run, an upload or a dump."""
    if os.getenv("SF_QUERY_TAG_ENABLED", "1").strip().lower() in ("0", "false", "no"):
        return False
    tag = tag or current()
    if not tag:
        return False
    try:
        cur = conn.cursor()
        try:
            cur.execute(f"ALTER SESSION SET QUERY_TAG = {_literal(tag)}")
        finally:
            cur.close()
        return True
    except Exception as e:                      # noqa: BLE001 — deliberately swallowed
        logger.debug("[sf-tag] could not set QUERY_TAG: %s", e)
        return False
