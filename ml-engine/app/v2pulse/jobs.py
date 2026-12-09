"""V2Pulse module scheduled job - port of V2Pulse's `masters_profile` worker job.

Once a day (V2PULSE_JOB_AT, default 07:45 IST, after the morning loads) it refreshes ROW_COUNT /
PROFILED_AT of the masters someone opened in the last 7 days, so the library shows current row
counts. Only recently used masters are counted: V2Pulse learned that re-running every catalogue
entry all day costs warehouse hours for pages nobody opens.

OFF by default. V2PULSE_JOBS_ENABLED=true (and FEATURE_V2PULSE=true) turns it on; like the Dump
Scheduler's crons it should run on ONE server only (production), never on a dev laptop as well.
"""
import logging
import re
import threading
import time
from datetime import datetime, timedelta, timezone

from .. import sfdb
from . import jobs_enabled, store

log = logging.getLogger("v2pulse.jobs")
IST = timezone(timedelta(hours=5, minutes=30))
SRC = re.compile(r"^V2RETAIL\.PULSE\.[A-Z0-9_]+$")
_started = False
_lock = threading.Lock()


def refresh_master_counts(days: int = 7, limit: int = 300) -> dict:
    rows = sfdb.query(f"""SELECT m.code, m.source_object FROM {store.T['MASTER']} m
                           WHERE m.status = 'live' AND m.code IN (
                                 SELECT ref FROM {store.T['RECENT']} WHERE kind = 'master'
                                    AND opened_at >= DATEADD(day, -@d, CURRENT_TIMESTAMP()))
                           LIMIT @n""", {"d": int(days), "n": int(limit)}, warehouse=store.META_WH)
    done, failed = 0, 0
    for r in rows:
        code, src = r["CODE"], r["SOURCE_OBJECT"]
        if not SRC.match(src or ""):
            failed += 1
            continue
        try:
            n = sfdb.scalar(f"SELECT COUNT(*) FROM {src}", warehouse=store.WH)
            sfdb.execute(f"UPDATE {store.T['MASTER']} SET row_count = @n, profiled_at = CURRENT_TIMESTAMP() WHERE code = @c",
                         {"n": int(n or 0), "c": code}, warehouse=store.META_WH)
            done += 1
        except Exception as e:  # noqa: BLE001 - one broken view must not stop the rest
            failed += 1
            log.warning("[v2pulse] row count of %s failed: %s", code, e)
    store.invalidate()
    return {"counted": done, "failed": failed}


def _seconds_until(hhmm: str) -> float:
    h, m = (int(x) for x in hhmm.split(":"))
    now = datetime.now(IST)
    nxt = now.replace(hour=h, minute=m, second=0, microsecond=0)
    if nxt <= now:
        nxt += timedelta(days=1)
    return (nxt - now).total_seconds()


def start() -> None:
    """Start the daily loop (daemon thread). No-op unless V2PULSE_JOBS_ENABLED is on."""
    global _started
    if not jobs_enabled():
        log.info("[v2pulse] jobs off (V2PULSE_JOBS_ENABLED is not true)")
        return
    import os
    at = os.getenv("V2PULSE_JOB_AT", "07:45")
    if not re.match(r"^\d{2}:\d{2}$", at):
        at = "07:45"
    with _lock:
        if _started:
            return
        _started = True

    def loop():
        while True:
            time.sleep(_seconds_until(at))
            try:
                log.info("[v2pulse] master row counts: %s", refresh_master_counts())
            except Exception as e:  # noqa: BLE001
                log.error("[v2pulse] master row counts failed: %s", e)
            time.sleep(60)

    threading.Thread(target=loop, name="v2pulse-jobs", daemon=True).start()
    log.info("[v2pulse] jobs on: master row counts daily at %s IST", at)
