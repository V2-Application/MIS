"""sf_connect.py — a hard deadline on OPENING a Snowflake connection.

Why this module exists
----------------------
On 2026-09-30 at 11:43:15 ml-engine began a Snowflake login and never finished
it. The log stops on the connector's own "OCSP Fail Open Mode" line; nothing
after it was ever written. From then on every Snowflake-backed endpoint hung:
each request that tried to connect parked a FastAPI worker thread for good,
the thread pool filled, and requests that never touched Snowflake queued
behind them. /health (async, no I/O) kept answering, so the watchdog saw a
healthy service for 80 minutes while Month Plan jobs #49 and #50 died with
UND_ERR_HEADERS_TIMEOUT — planning-service waited 300 s for a response header
that ml-engine never got far enough to send.

The connector's own knobs do not bound this:

  * ``login_timeout`` only stops RETRIES; "an ongoing login request cannot be
    interrupted" (connector docstring).
  * ``socket_timeout`` bounds one socket read, not the OCSP / TLS work around it.
  * ``network_timeout`` looks like the right knob and is NOT: cursor.py uses it
    as a timebomb that CANCELS any query running longer than it. Set to 300 it
    would kill every 10-19 minute MIS report. Deliberately left unset.

So the deadline is enforced from outside: the connect runs on a small
dedicated thread pool and the caller waits at most ``AKS_SF_CONNECT_DEADLINE``
seconds. A stalled login now fails that one request with a readable error
(the routes turn it into a 503) and frees the worker thread, instead of
silently eating the service. A login that completes after its caller gave up
is closed, so no orphan session is left open in Snowflake.

Python cannot kill a thread, so a truly stuck connect still holds one of the
``AKS_SF_CONNECT_THREADS`` pool threads. That is the point of the separate
pool: it can fill up without touching FastAPI's. If it does, every connect
times out, /health/snowflake reports it, and the watchdog recycles the process.
"""

from __future__ import annotations

import concurrent.futures as cf
import contextvars
import logging
import os

logger = logging.getLogger(__name__)

# The whole connect: TLS + OCSP + login + the QUERY_TAG ALTER SESSION. A normal
# one takes 0.4-3 s here; 60 s is far outside that and still well inside
# planning-service's 300 s header timeout, so the caller hears WHY.
CONNECT_DEADLINE_S = float(os.getenv("AKS_SF_CONNECT_DEADLINE", "60"))

# Passed to snowflake.connector.connect(). Stops the connector's login RETRY
# loop (default 120 s); the deadline above covers the in-flight attempt.
LOGIN_TIMEOUT_S = int(os.getenv("AKS_SF_LOGIN_TIMEOUT", "30"))

_executor = cf.ThreadPoolExecutor(
    max_workers=int(os.getenv("AKS_SF_CONNECT_THREADS", "16")),
    thread_name_prefix="sf-connect",
)


class SnowflakeConnectTimeout(RuntimeError):
    """The connect did not finish within the deadline.

    Deliberately carries none of the connector's 25000x codes, so sfdb.connect()
    does not retry it: piling a second stuck login on top of the first is the
    failure this module exists to stop.
    """


def _close_orphan(fut: cf.Future) -> None:
    try:
        conn = fut.result()
    except Exception:  # noqa: BLE001 — the login failed on its own; nothing to close
        return
    try:
        conn.close()
        logger.info("[sf-connect] closed a login that finished after its caller gave up")
    except Exception:  # noqa: BLE001
        pass


def connect_with_deadline(open_fn, *, deadline: float | None = None, what: str = "Snowflake"):
    """Run ``open_fn()`` (which returns a connection) with a hard deadline.

    ``open_fn`` runs in the caller's contextvars context, so the per-request
    QUERY_TAG that connect sites apply still sees the right request.
    """
    limit = CONNECT_DEADLINE_S if deadline is None else deadline
    ctx = contextvars.copy_context()
    fut = _executor.submit(ctx.run, open_fn)
    try:
        return fut.result(timeout=limit)
    except cf.TimeoutError:
        if not fut.cancel():                 # already running (or just finished): close whatever it returns
            fut.add_done_callback(_close_orphan)
        logger.error("[sf-connect] %s login did not complete within %.0fs — giving up on it", what, limit)
        raise SnowflakeConnectTimeout(
            f"{what} login did not complete within {limit:.0f}s. The network path to Snowflake "
            "(TLS / OCSP / login) stalled; the request was abandoned rather than left hanging. "
            "Retry in a minute; if it persists, check connectivity to *.snowflakecomputing.com."
        ) from None
