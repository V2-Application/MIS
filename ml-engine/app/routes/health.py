"""Health probes for the MIS ml-engine (moved out of compute.py on 02-Dec-2026, when the
SQL Server sale-budget compute route it shared a file with was removed)."""
from fastapi import APIRouter

router = APIRouter()


@router.get("/health")
async def health():
    return {"status": "ok", "service": "ml-engine"}


# The watchdog's probe (ensure-services.ps1). /health above is async and does no
# I/O, so it answered in 1 ms throughout the 30-Sep-2026 outage, when every
# Snowflake login inside this process had been stuck since 11:43 and no real
# request could complete. This one does what a real request does:
#
#   * a SYNC handler, so it runs on the same worker pool the routes use: if that
#     pool is jammed, this probe queues too and the watchdog's 10 s curl times out;
#   * a FRESH login + SELECT 1, not a pooled connection, because the login is
#     the step that stalled.
#
# 503 ONLY for a hang, which is what a restart cures. A quick error (Snowflake
# down, auth refused) answers 200 with status "degraded": restarting ml-engine
# would not fix it, and would kill any compute run in flight for nothing.
_SF_PROBE_DEADLINE_S = 8.0


@router.get("/health/snowflake")
def health_snowflake():
    import time
    from fastapi.responses import JSONResponse
    from .. import sfdb
    from ..sf_connect import SnowflakeConnectTimeout, connect_with_deadline

    def probe():
        import snowflake.connector
        conn = sfdb._connect_once(snowflake.connector, None, sfdb.READ_WH, None)
        try:
            conn.cursor().execute("SELECT 1").fetchone()
        finally:
            conn.close()
        return {}

    t0 = time.perf_counter()
    try:
        connect_with_deadline(probe, deadline=_SF_PROBE_DEADLINE_S, what="Health-probe")
    except SnowflakeConnectTimeout as e:
        return JSONResponse(status_code=503, content={
            "status": "hung", "service": "ml-engine", "snowflake": "timeout", "error": str(e)})
    except Exception as e:  # noqa: BLE001 — Snowflake answered, just not with success
        return {"status": "degraded", "service": "ml-engine", "snowflake": "error",
                "error": str(e).splitlines()[0][:300],
                "ms": int((time.perf_counter() - t0) * 1000)}
    return {"status": "ok", "service": "ml-engine", "snowflake": "ok",
            "ms": int((time.perf_counter() - t0) * 1000), "pool": sfdb.pool_stats()}
