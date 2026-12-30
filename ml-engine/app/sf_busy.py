"""Is one of OUR long queries using the compute warehouse right now?

Scheduler bookkeeping (heartbeats, run rows) is a few milliseconds of work, but on its own warehouse it
kept AKS_WH_XS awake all morning (30-Dec-2026). While a report is being calculated the compute warehouse
is awake and paid for anyway, so background bookkeeping rides on it then, and goes back to the read
warehouse otherwise. It must never be what keeps the bigger warehouse up:
  - only a statement running for MIN_S or longer counts, never the bookkeeping itself (`quiet`);
  - the ride ends LINGER_S after that statement does, well inside the 30 s auto-suspend.
Replaying 29 and 30-Dec: 0.9-1.5 credits a day less, compute warehouse +0.02 h.

SCHED_SHARE_WH=0 turns it off. Any fault here means "not busy", i.e. the read warehouse as before.
"""
import logging
import os
import threading
import time
from contextlib import contextmanager

from . import sf_wh

logger = logging.getLogger(__name__)

MIN_S = 5.0
LINGER_S = 15.0
ENABLED = os.getenv("SCHED_SHARE_WH", "1").strip().lower() not in ("0", "false", "no")

_lock = threading.Lock()
_running: dict[object, float] = {}      # statement token -> monotonic start
_last_long_end = float("-inf")
_quiet = threading.local()


@contextmanager
def quiet():
    """Statements run inside are bookkeeping: they never count as a reason to stay."""
    was = getattr(_quiet, "on", False)
    _quiet.on = True
    try:
        yield
    finally:
        _quiet.on = was


@contextmanager
def running():
    """Marks one statement on the compute warehouse as in flight."""
    global _last_long_end
    token, t0 = object(), time.monotonic()
    with _lock:
        _running[token] = t0
    try:
        yield
    finally:
        now = time.monotonic()
        with _lock:
            _running.pop(token, None)
            if now - t0 >= MIN_S:
                _last_long_end = now


def busy() -> bool:
    now = time.monotonic()
    with _lock:
        return now - _last_long_end < LINGER_S or any(now - t0 >= MIN_S for t0 in _running.values())


def background_wh(default: str) -> str:
    """The warehouse for a background bookkeeping statement. Inside an API request (it carries a query
    tag) it is always `default`: a page read must not queue behind a report."""
    if not ENABLED or not busy():
        return default
    try:
        from .sf_query_tag import current
        return default if current() else sf_wh.COMPUTE_WH
    except Exception:  # noqa: BLE001
        return default


def install() -> None:
    """Watch every cursor of this process. Idempotent; passes arguments, result and errors through."""
    from snowflake.connector.cursor import SnowflakeCursor
    if not ENABLED or getattr(SnowflakeCursor.execute, "_sf_busy", False):
        return
    plain = SnowflakeCursor.execute

    def execute(self, *args, **kw):
        try:
            watch = not getattr(_quiet, "on", False) and \
                str(self.connection.warehouse or "").strip('"').upper() == sf_wh.COMPUTE_WH.upper()
        except Exception:  # noqa: BLE001
            watch = False
        if not watch:
            return plain(self, *args, **kw)
        with running():
            return plain(self, *args, **kw)

    execute._sf_busy = True
    execute.__doc__ = plain.__doc__
    SnowflakeCursor.execute = execute
    logger.info("[sf-busy] scheduler bookkeeping shares %s while a report runs there", sf_wh.COMPUTE_WH)
