"""
Snowflake D-Weekly — KPI View router (mounted at /sf-kpi).

Read-only viewer for the three native Snowflake table-function procedures that
compute the 10 KPI references (LW / L4W / SSN + last-year LYSP_* + YTD averages)
per ST_CD x MAJ_CAT. The last-year KPIs are mapped store-wise via
STG_ST_CALENDAR (LYS_DATE / LYSM_DATE), so the numbers are per-store.

    SP_ST_MAJ_CAT_SAL_STK_FIX_KPI(P_FY_YEAR, P_FY_WEEK, P_STORE, P_MAJ_CAT)   -> by FY week
    SP_ST_MAJ_CAT_SAL_STK_FIX_KPI_BYDAY(P_BASE_DATE, P_STORE, P_MAJ_CAT)      -> single day
    SP_ST_MAJ_CAT_SAL_STK_FIX_KPI_BYDAY_RANGE(P_START, P_END, P_STORE, P_MAJ_CAT) -> per-day range

The procs are slow (they scan the SAP fact tables ET_STOCK_DATA / SAP_VBRP), so a run
is executed once in a background thread into a per-job TRANSIENT scratch table; all
reads (result / export) then page from that scratch table. Mirrors the async-job +
_stream_csv patterns in routes/sf_gandola.py.
"""
import csv
import io
import os
import re
import time
import uuid
import logging
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime
from typing import Optional

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from ..worker.auto_gandola_sf import get_sf_connection, ensure_tables, PFX
from .sf_gandola import _stream_csv, M_TBL, PM_TBL

logger = logging.getLogger(__name__)
router = APIRouter()

# ── constants ───────────────────────────────────────────────────────────────
DIMCAL = PFX + "DIM_CALENDAR"                 # DIM_CALENDAR (FY_YEAR 'YYYY-YYYY', FY_WEEK 1..53)
KPI_SCRATCH = PFX + "KPI_SCRATCH"             # per-job TRANSIENT results table
KPI_SAVED = PFX + "KPI_SAVED_WK"                 # permanent saved results (keyed by SESSION_ID)
KPI_SAVE_LOG = PFX + "KPI_SAVE_LOG_WK"           # one row per saved generation
PROC = "V2RETAIL.BRONZE.SP_ST_MAJ_CAT_SAL_STK_FIX_KPI"
PROC_BYDAY = PROC + "_BYDAY"
PROC_RANGE = PROC + "_BYDAY_RANGE"
# Month-wise sibling: SP_MONTH_WISE_ST_MJ_FIX_KPI(P_FY_YEAR, P_MONTH, P_STORE, P_MAJ_CAT)
#   -> TABLE (MONTH_NO, MONTH_DATE, B_FY_YEAR, ST_CD, MAJ_CAT, KPI, AVG_STK_Q … AVG_GM_V)
# Every arg defaults to NULL (NULL month = all months of the FY).
#
# P_MONTH is a VARCHAR taking the CALENDAR month NAME — the proc resolves it as
#     TRY_TO_NUMBER(P_MONTH) = "MONTH"  OR  UPPER(MONTHNAME(date)) = UPPER(LEFT(P_MONTH,3))
# so 'JUL' / 'JULY' / 'jul' / '7' all select July. We pass the NAME, which is what the signature is
# for and is legible in Snowflake's query history. Returned MONTH_NO stays calendar-numbered
# (7 = July), matching DIM_CALENDAR."MONTH"; April (fiscal month 1) is 4.
PROC_MONTH = "V2RETAIL.BRONZE.SP_MONTH_WISE_ST_MJ_FIX_KPI"
# Calendar order, so CAL_MONTH_ABBR[n - 1] is the name for calendar month n.
CAL_MONTH_ABBR = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN",
                  "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]

# The 10 KPI reference tags (kept in a stable, human-meaningful order for the pivot).
KPI_TAGS = [
    "LW", "L4W", "SSN",
    "LYSP_WK", "LYSP_SSN_AVG_WK", "LYSP_MONTH",
    "ST_MAJ_YTD_AVG_WK_CY", "ST_MAJ_YTD_AVG_WK_LY",
    "ST_YTD_AVG_WK_CY", "ST_YTD_AVG_WK_LY",
]
# The MONTH-wise proc computes a DIFFERENT set of references — only LW and LYSP_MONTH are shared
# with the weekly list. Its windows are month-relative (L30D = the 30 days up to the month,
# SSN_AVG_LAST_MONTH = season-start through the end of the previous month, L6M = the six FULLY
# COMPLETED months ending at the previous month end), so it needs its own tag list: reusing
# KPI_TAGS would silently blank four of its six columns in the pivot.
# Tags are APPENDED, never inserted: L6M came after the first five (db-scripts/117) and TD / QTR_TD
# after that (db-scripts/123), and appending keeps the pivot's existing column order stable for
# anyone reading an export side by side with an older one.
#   TD     = today - 1 (a single day).
#   QTR_TD = the FISCAL quarter (APR-JUN / JUL-SEP / OCT-DEC / JAN-MAR) from its first day through
#            today - 1 — on 13-Aug-2026, 01-Jul .. 12-Aug. Both are clamped per month exactly like
#            L30D, so a COMPLETED month keeps its own last day / quarter-to-month-end.
# On D-MONTHLY these two are RAW report columns only, not part of the allocation algorithm
# (auto_gandola_fast._MONTH_RAW_FAMS); here they are just two more rows to pivot.
MONTH_KPI_TAGS = ["LW", "L30D", "SSN_AVG_LAST_MONTH", "LYSP_MONTH", "LYSP_SSN", "L6M",
                  "TD", "QTR_TD"]
KPI_METRICS = ["AVG_STK_Q", "AVG_STK_V", "AVG_SAL_Q", "AVG_SAL_V", "AVG_GM_V"]

HEAVY_RANGE_DAYS = 31
RANGE_HARD_CAP = 1000
DAILY_MODES = {"day", "range"}
MONTHLY_MODES = {"month", "fymonths"}
ALL_MODES = {"fyyear", "fymonth", "week", "day", "range"} | MONTHLY_MODES
_FY_MODES = {"fyyear", "fymonth", "week"} | MONTHLY_MODES     # modes that require an FY
_KPI_CONC = max(1, min(int(os.getenv("SF_KPI_CONCURRENCY", "8")), 16))  # concurrent week CALLs for fyyear/fymonth

_KPI_JOBS: dict = {}
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_FY_RE = re.compile(r"^\d{4}-\d{4}$")
_COL_RE = re.compile(r"^[A-Za-z0-9_]+$")
_FILT_COLS = {"ST_CD", "MAJ_CAT", "KPI", "B_FY_YEAR", "B_FY_WEEK", "B_DATE", "B_MONTH_NO"}


# ── small helpers ─────────────────────────────────────────────────────────────
def _q(v):
    return "'" + str(v).replace("\\", "\\\\").replace("'", "''") + "'"


def _parse_date(s, label):
    if not s or not _DATE_RE.match(str(s).strip()):
        raise HTTPException(400, f"{label} must be a YYYY-MM-DD date")
    try:
        return datetime.strptime(str(s).strip(), "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(400, f"{label} is not a valid date")


_DATA_COLS = ("ST_CD, MAJ_CAT, KPI, B_FY_WEEK, B_FY_YEAR, B_DATE, B_MONTH_NO, "
              "AVG_STK_Q, AVG_STK_V, AVG_SAL_Q, AVG_SAL_V, AVG_GM_V")


# B_MONTH_NO / MONTHLY were added when the month-wise proc was wired in; the ALTERs bring tables
# created before that up to date (both are no-ops afterwards). Wrapped because ADD COLUMN IF NOT
# EXISTS is not available on every Snowflake edition — a duplicate-column error is the success case.
def _add_col(cur, table, coldef):
    try:
        cur.execute(f"ALTER TABLE {table} ADD COLUMN IF NOT EXISTS {coldef}")
    except Exception:
        try:
            cur.execute(f"ALTER TABLE {table} ADD COLUMN {coldef}")
        except Exception:
            pass          # already there


def ensure_kpi_scratch(conn):
    cur = conn.cursor()
    cur.execute(
        f"CREATE TRANSIENT TABLE IF NOT EXISTS {KPI_SCRATCH} ("
        "JOB_ID VARCHAR, ST_CD VARCHAR, MAJ_CAT VARCHAR, KPI VARCHAR, "
        "B_FY_WEEK NUMBER(38,0), B_FY_YEAR VARCHAR, B_DATE DATE, B_MONTH_NO NUMBER(38,0), "
        "AVG_STK_Q FLOAT, AVG_STK_V FLOAT, AVG_SAL_Q FLOAT, AVG_SAL_V FLOAT, AVG_GM_V FLOAT, "
        "CREATED_AT TIMESTAMP_NTZ)")
    _add_col(cur, KPI_SCRATCH, "B_MONTH_NO NUMBER(38,0)")


def ensure_kpi_saved(conn):
    cur = conn.cursor()
    cur.execute(
        f"CREATE TABLE IF NOT EXISTS {KPI_SAVED} ("
        "SESSION_ID VARCHAR, ST_CD VARCHAR, MAJ_CAT VARCHAR, KPI VARCHAR, "
        "B_FY_WEEK NUMBER(38,0), B_FY_YEAR VARCHAR, B_DATE DATE, B_MONTH_NO NUMBER(38,0), "
        "AVG_STK_Q FLOAT, AVG_STK_V FLOAT, AVG_SAL_Q FLOAT, AVG_SAL_V FLOAT, AVG_GM_V FLOAT)")
    cur.execute(
        f"CREATE TABLE IF NOT EXISTS {KPI_SAVE_LOG} ("
        "SESSION_ID VARCHAR, MODE VARCHAR, DAILY BOOLEAN, MONTHLY BOOLEAN, LABEL VARCHAR, "
        "PARAMS_JSON VARCHAR, ROW_COUNT NUMBER(38,0), SAVED_BY VARCHAR, SAVED_AT TIMESTAMP_NTZ)")
    _add_col(cur, KPI_SAVED, "B_MONTH_NO NUMBER(38,0)")
    _add_col(cur, KPI_SAVE_LOG, "MONTHLY BOOLEAN")


def _resolve(cur, job_id, session_id):
    """Resolve a read source -> dict(table, key_col, key_val, mode, daily, monthly)."""
    if session_id:
        cur.execute(f"SELECT MODE, DAILY, MONTHLY FROM {KPI_SAVE_LOG} WHERE SESSION_ID=%s", (session_id,))
        r = cur.fetchone()
        if not r:
            raise HTTPException(404, "unknown saved session")
        # MONTHLY is NULL on sessions saved before the month mode existed -> fall back to the mode.
        monthly = bool(r[2]) if r[2] is not None else (r[0] in MONTHLY_MODES)
        return {"table": KPI_SAVED, "key_col": "SESSION_ID", "key_val": session_id,
                "mode": r[0], "daily": bool(r[1]), "monthly": monthly}
    job = _KPI_JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "unknown job")
    if job["status"] != "done":
        raise HTTPException(409, f"job not ready (status={job['status']})")
    return {"table": KPI_SCRATCH, "key_col": "JOB_ID", "key_val": job_id,
            "mode": job["mode"], "daily": job["daily"], "monthly": job.get("monthly", False)}


# ══════════════════════════════════════════════════════════════════════════════
# params
# ══════════════════════════════════════════════════════════════════════════════
@router.get("/params")
def sf_kpi_params():
    conn = get_sf_connection()
    ensure_tables(conn)
    cur = conn.cursor()

    def _distinct(sql):
        try:
            cur.execute(sql)
            return [r[0] for r in cur.fetchall() if r[0] not in (None, "")]
        except Exception:
            return []
    try:
        # FYs sourced from DIM_CALENDAR so they match the proc's P_FY_YEAR format ('YYYY-YYYY').
        fys = _distinct(f"SELECT DISTINCT FY_YEAR FROM {DIMCAL} WHERE FY_YEAR IS NOT NULL ORDER BY FY_YEAR DESC")
        months = []
        try:
            cur.execute(f"SELECT DISTINCT MONTH, MONTH_NAME FROM {DIMCAL} "
                        "WHERE MONTH IS NOT NULL ORDER BY MONTH")
            months = [{"num": int(r[0]), "name": r[1]} for r in cur.fetchall()]
        except Exception:
            months = []
        categories = _distinct(f"SELECT DISTINCT MAJ_CAT FROM {PM_TBL} WHERE MAJ_CAT IS NOT NULL ORDER BY MAJ_CAT")
        stores = []
        try:
            cur.execute(f"SELECT ST_CD, MAX(ST_NM), MAX(STATE) FROM {M_TBL} "
                        "WHERE ST_CD IS NOT NULL GROUP BY ST_CD ORDER BY ST_CD")
            stores = [{"cd": r[0], "nm": r[1], "state": r[2]} for r in cur.fetchall()]
        except Exception:
            stores = []
    finally:
        conn.close()
    return {"fys": fys, "weeks": list(range(1, 54)), "months": months,
            "stores": stores, "categories": categories, "kpis": KPI_TAGS,
            "month_kpis": MONTH_KPI_TAGS}


# ══════════════════════════════════════════════════════════════════════════════
# run (async job)
# ══════════════════════════════════════════════════════════════════════════════
class RunKpiReq(BaseModel):
    mode: str                          # fyyear | fymonth | week | day | range
    fy: Optional[str] = None
    week: Optional[int] = None
    month: Optional[int] = None
    base_date: Optional[str] = None
    start_date: Optional[str] = None
    end_date: Optional[str] = None
    store: Optional[str] = None        # single store code, or None/"" = all
    maj_cat: Optional[str] = None      # single maj-cat, or None/"" = all
    confirm_heavy: bool = False


_INSERT_COLS = ("JOB_ID, ST_CD, MAJ_CAT, KPI, B_FY_WEEK, B_FY_YEAR, B_DATE, B_MONTH_NO, "
                "AVG_STK_Q, AVG_STK_V, AVG_SAL_Q, AVG_SAL_V, AVG_GM_V, CREATED_AT")


# NOTE: these procs CREATE a TEMPORARY table + loop internally, which Snowflake forbids inside a
# `FROM TABLE(proc(...))` child job. They must be invoked as `CALL proc(...)` and the returned table
# read back via TABLE(RESULT_SCAN(LAST_QUERY_ID())). Bind variables are also rejected as proc args,
# so args are inlined as validated literals (fy validated to /^\d{4}-\d{4}$/, week/month cast to int,
# store/maj-cat single-quote-escaped, dates validated YYYY-MM-DD) — injection-safe.
def _lit_str(v):
    v = (v or "").strip()
    return _q(v) if v else "NULL::VARCHAR"


def _scan_insert(job_id, daily):
    """INSERT the CALL's returned table (via RESULT_SCAN of the immediately-preceding CALL)."""
    bdate = "B_DATE" if daily else "NULL::DATE"
    return (f"INSERT INTO {KPI_SCRATCH} ({_INSERT_COLS}) "
            f"SELECT {_q(job_id)}, ST_CD, MAJ_CAT, KPI, B_FY_WEEK, B_FY_YEAR, {bdate}, NULL::NUMBER, "
            "AVG_STK_Q, AVG_STK_V, AVG_SAL_Q, AVG_SAL_V, AVG_GM_V, CURRENT_TIMESTAMP() "
            "FROM TABLE(RESULT_SCAN(LAST_QUERY_ID()))")


def _scan_insert_month(job_id):
    """Same, for the month-wise proc: it returns MONTH_NO + MONTH_DATE and NO B_FY_WEEK, so the
    month number lands in B_MONTH_NO, the month's first day in B_DATE, and B_FY_WEEK stays NULL."""
    return (f"INSERT INTO {KPI_SCRATCH} ({_INSERT_COLS}) "
            f"SELECT {_q(job_id)}, ST_CD, MAJ_CAT, KPI, NULL::NUMBER, B_FY_YEAR, MONTH_DATE, MONTH_NO, "
            "AVG_STK_Q, AVG_STK_V, AVG_SAL_Q, AVG_SAL_V, AVG_GM_V, CURRENT_TIMESTAMP() "
            "FROM TABLE(RESULT_SCAN(LAST_QUERY_ID()))")


def _run_one_week(job_id, fy_lit, wk, store_lit, maj_lit, job, lock):
    """One single-week CALL on its OWN connection (RESULT_SCAN is session-scoped, so per-thread)."""
    if job.get("cancel"):
        return
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        cur.execute(f"CALL {PROC}({fy_lit}, {wk}, {store_lit}, {maj_lit})")
        cur.execute(_scan_insert(job_id, False))
        n = cur.rowcount or 0
        with lock:
            job["rows"] += n
            job["done"] += 1
    finally:
        try:
            conn.close()
        except Exception:
            pass


def _run_one_month(job_id, fy_lit, mon, store_lit, maj_lit, job, lock):
    """One single-month CALL on its OWN connection (RESULT_SCAN is session-scoped, so per-thread).
    The proc re-scans the SAP history per month, so overlapping months is the same win as weeks."""
    if job.get("cancel"):
        return
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        cur.execute(f"CALL {PROC_MONTH}({fy_lit}, {_q(CAL_MONTH_ABBR[int(mon) - 1])}, {store_lit}, {maj_lit})")
        cur.execute(_scan_insert_month(job_id))
        n = cur.rowcount or 0
        with lock:
            job["rows"] += n
            job["done"] += 1
    finally:
        try:
            conn.close()
        except Exception:
            pass


def _kpi_worker(job_id, req: RunKpiReq):
    job = _KPI_JOBS[job_id]
    store_lit = _lit_str(req.store)
    maj_lit = _lit_str(req.maj_cat)
    fy_lit = _q(req.fy) if req.fy else "NULL::VARCHAR"
    try:
        # setup + reap (own connection)
        c0 = get_sf_connection()
        try:
            ensure_tables(c0)
            ensure_kpi_scratch(c0)
            c0.cursor().execute(f"DELETE FROM {KPI_SCRATCH} WHERE JOB_ID=%s "
                                "OR CREATED_AT < DATEADD('hour', -6, CURRENT_TIMESTAMP())", (job_id,))
        finally:
            c0.close()

        if req.mode in MONTHLY_MODES:
            # 'month' = one calendar month; 'fymonths' = all 12 of the FY, fanned out concurrently.
            months = [int(req.month)] if req.mode == "month" else list(range(1, 13))
            job["total"] = len(months) or 1
            lock = threading.Lock()
            with ThreadPoolExecutor(max_workers=_KPI_CONC) as ex:
                list(ex.map(lambda mo: _run_one_month(job_id, fy_lit, mo, store_lit, maj_lit, job, lock), months))
        elif req.mode in ("fyyear", "fymonth"):
            # Fan the weeks out CONCURRENTLY (each week re-scans history in the proc, so overlapping
            # them is the big win). Real per-week progress via job["done"].
            if req.mode == "fyyear":
                weeks = list(range(1, 54))
            else:
                cc = get_sf_connection()
                try:
                    cur = cc.cursor()
                    cur.execute(f"SELECT DISTINCT FY_WEEK FROM {DIMCAL} "
                                "WHERE FY_YEAR=%s AND MONTH=%s AND FY_WEEK IS NOT NULL ORDER BY FY_WEEK",
                                (req.fy, int(req.month)))
                    weeks = [int(r[0]) for r in cur.fetchall()]
                finally:
                    cc.close()
            job["total"] = len(weeks) or 1
            lock = threading.Lock()
            with ThreadPoolExecutor(max_workers=_KPI_CONC) as ex:
                list(ex.map(lambda wk: _run_one_week(job_id, fy_lit, wk, store_lit, maj_lit, job, lock), weeks))
        else:
            conn = get_sf_connection()
            try:
                cur = conn.cursor()
                job["cur"] = cur

                def _call_scan(call_sql, daily):
                    cur.execute(call_sql)
                    cur.execute(_scan_insert(job_id, daily))
                    job["rows"] += cur.rowcount or 0

                if req.mode == "week":
                    _call_scan(f"CALL {PROC}({fy_lit}, {int(req.week)}, {store_lit}, {maj_lit})", False)
                elif req.mode == "day":
                    _call_scan(f"CALL {PROC_BYDAY}(TO_DATE({_q(req.base_date)}), {store_lit}, {maj_lit})", True)
                elif req.mode == "range":
                    _call_scan(f"CALL {PROC_RANGE}(TO_DATE({_q(req.start_date)}), "
                               f"TO_DATE({_q(req.end_date)}), {store_lit}, {maj_lit})", True)
            finally:
                job["cur"] = None
                conn.close()

        job["status"] = "cancelled" if job.get("cancel") else "done"
    except Exception as e:
        if job.get("cancel"):
            job["status"] = "cancelled"
        else:
            job["status"] = "error"
            job["error"] = str(e)
            logger.error("[sf-kpi] job=%s failed: %s", job_id, e)


@router.post("/run/start")
def sf_kpi_run_start(req: RunKpiReq):
    mode = (req.mode or "").strip()
    if mode not in ALL_MODES:
        raise HTTPException(400, f"bad mode '{req.mode}'")

    heavy = False
    units = 0
    if mode in _FY_MODES:
        if not req.fy or not _FY_RE.match(str(req.fy).strip()):
            raise HTTPException(400, "fy is required in 'YYYY-YYYY' format")
    if mode == "week":
        if req.week is None or not (1 <= int(req.week) <= 53):
            raise HTTPException(400, "week must be 1..53")
    if mode in {"fymonth", "month"}:
        if req.month is None or not (1 <= int(req.month) <= 12):
            raise HTTPException(400, "month must be 1..12")
    if mode == "fymonths":
        heavy, units = True, 12
    if mode == "day":
        _parse_date(req.base_date, "base_date")
    if mode == "range":
        s = _parse_date(req.start_date, "start_date")
        e = _parse_date(req.end_date or req.start_date, "end_date")
        if e < s:
            raise HTTPException(400, "end_date is before start_date")
        units = (e - s).days + 1
        if units > RANGE_HARD_CAP:
            raise HTTPException(400, f"date range too large ({units} days); max {RANGE_HARD_CAP}")
        heavy = units > HEAVY_RANGE_DAYS
    if mode == "fyyear":
        heavy, units = True, 53

    if heavy and not req.confirm_heavy:
        raise HTTPException(400, {"error": "heavy", "needsConfirm": True, "mode": mode, "units": units})

    job_id = uuid.uuid4().hex[:16]
    _KPI_JOBS[job_id] = {"job_id": job_id, "mode": mode, "status": "running", "rows": 0,
                         "done": 0, "total": (53 if mode == "fyyear" else 12 if mode == "fymonths" else 1),
                         "daily": mode in DAILY_MODES, "monthly": mode in MONTHLY_MODES,
                         "cancel": False, "cur": None,
                         "error": None, "started": time.time()}
    threading.Thread(target=_kpi_worker, args=(job_id, req), daemon=True).start()
    return {"job_id": job_id, "mode": mode, "heavy": heavy, "units": units}


@router.get("/run/status/{job_id}")
def sf_kpi_run_status(job_id: str):
    job = _KPI_JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "unknown job")
    return {"job_id": job_id, "mode": job["mode"], "status": job["status"], "rows": job["rows"],
            "done": job.get("done", 0), "total": job.get("total", 1), "error": job.get("error"),
            "elapsed_ms": int((time.time() - job["started"]) * 1000)}


class CancelReq(BaseModel):
    job_id: str


@router.post("/run/cancel")
def sf_kpi_run_cancel(req: CancelReq):
    job = _KPI_JOBS.get(req.job_id)
    if not job:
        raise HTTPException(404, "unknown job")
    job["cancel"] = True
    cur = job.get("cur")
    if cur is not None:
        try:
            cur.cancel()   # best-effort; an in-flight table-function scan may still finish server-side
        except Exception:
            pass
    return {"ok": True}


# ══════════════════════════════════════════════════════════════════════════════
# result / export
# ══════════════════════════════════════════════════════════════════════════════
class KpiResultReq(BaseModel):
    job_id: Optional[str] = None       # live scratch source
    session_id: Optional[str] = None   # saved source (takes precedence)
    layout: str = "pivot"              # pivot | long
    page: int = 1
    limit: int = 500
    sort_col: Optional[str] = None
    sort_dir: Optional[str] = "asc"
    col_filters: Optional[dict] = None


def _filter_clause(col_filters):
    parts = []
    for col, vals in (col_filters or {}).items():
        cu = str(col).upper()
        if cu not in _FILT_COLS or not _COL_RE.match(cu):
            continue
        clean = [str(v) for v in (vals or []) if str(v).strip() != ""]
        if clean:
            parts.append(f"{cu} IN ({', '.join(_q(v) for v in clean)})")
    return (" AND " + " AND ".join(parts)) if parts else ""


def _tags_for(source):
    """The month-wise proc emits its own 5 references, so the pivot's column order depends on mode."""
    return MONTH_KPI_TAGS if source.get("monthly") else KPI_TAGS


def _key_cols_for(source):
    """Grain columns for a source: monthly keys on the month, daily on the date, else the FY week."""
    if source.get("monthly"):
        return ["ST_CD", "MAJ_CAT", "B_FY_YEAR", "B_MONTH_NO", "B_DATE"]
    if source.get("daily"):
        return ["ST_CD", "MAJ_CAT", "B_DATE", "B_FY_WEEK", "B_FY_YEAR"]
    return ["ST_CD", "MAJ_CAT", "B_FY_WEEK", "B_FY_YEAR"]


def _present_tags(cur, source):
    cur.execute(f"SELECT DISTINCT KPI FROM {source['table']} WHERE {source['key_col']}=%s", (source['key_val'],))
    have = {r[0] for r in cur.fetchall()}
    order = _tags_for(source)
    # Anything the proc emitted that isn't in the expected list still gets a column, appended — so a
    # new KPI tag added to the proc shows up instead of silently vanishing from the pivot. These come
    # from table DATA (not the hardcoded lists) and get inlined into the pivot SQL, so restrict them
    # to a plain identifier shape first.
    extra = sorted(t for t in (have - set(order)) if t and _COL_RE.match(str(t)))
    return [t for t in order if t in have] + extra


def _build_result_sql(cur, source, layout, col_filters, sort_col, sort_dir):
    """Return (data_sql, count_sql, cols). layout='long'|'pivot'. Params always (source['key_val'],)."""
    tbl = source["table"]
    where = f"WHERE {source['key_col']}=%s" + _filter_clause(col_filters)
    direction = "DESC" if str(sort_dir or "").lower() == "desc" else "ASC"

    if layout == "long":
        key_cols = _key_cols_for(source) + ["KPI"]
        cols = key_cols + KPI_METRICS
        sel = ", ".join(cols)
        default_order = ", ".join(key_cols)
        order_col = sort_col.upper() if (sort_col and _COL_RE.match(sort_col) and sort_col.upper() in cols) else None
        order = f"{order_col} {direction}" if order_col else default_order
        data_sql = f"SELECT {sel} FROM {tbl} {where} ORDER BY {order}"
        count_sql = f"SELECT COUNT(*) FROM {tbl} {where}"
        return data_sql, count_sql, cols

    # pivot
    tags = _present_tags(cur, source)
    key_cols = _key_cols_for(source)
    pivot_cols = []
    pivot_sel = []
    for t in tags:                       # identifier-shaped (see _present_tags) and quoted anyway
        for m in KPI_METRICS:
            alias = f"{t}__{m}"
            pivot_cols.append(alias)
            pivot_sel.append(f"MAX(CASE WHEN KPI={_q(t)} THEN {m} END) AS \"{alias}\"")
    cols = key_cols + pivot_cols
    sel = ", ".join(key_cols + pivot_sel)
    grp = ", ".join(key_cols)
    order_col = sort_col if (sort_col and (sort_col.upper() in {c.upper() for c in cols})) else None
    if order_col and order_col.upper() in {c.upper() for c in key_cols}:
        order = f"{order_col.upper()} {direction}"
    elif order_col:
        order = f"\"{order_col}\" {direction}"
    else:
        order = grp
    data_sql = f"SELECT {sel} FROM {tbl} {where} GROUP BY {grp} ORDER BY {order}"
    count_sql = (f"SELECT COUNT(*) FROM (SELECT {grp} FROM {tbl} {where} GROUP BY {grp})")
    return data_sql, count_sql, cols


@router.post("/result")
def sf_kpi_result(req: KpiResultReq):
    layout = "long" if req.layout == "long" else "pivot"
    page = max(1, int(req.page or 1))
    limit = max(1, min(int(req.limit or 500), 5000))
    offset = (page - 1) * limit
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        if req.session_id:
            ensure_kpi_saved(conn)
        source = _resolve(cur, req.job_id, req.session_id)
        data_sql, count_sql, cols = _build_result_sql(cur, source, layout, req.col_filters,
                                                       req.sort_col, req.sort_dir)
        kv = (source["key_val"],)
        total = cur.execute(count_sql, kv).fetchone()[0]
        cur.execute(data_sql + f" LIMIT {limit} OFFSET {offset}", kv)
        columns = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
    finally:
        conn.close()
    return {"job_id": req.job_id, "session_id": req.session_id, "mode": source["mode"],
            "layout": layout, "columns": columns, "rows": rows, "total": total,
            "page": page, "shown": len(rows)}


# ══════════════════════════════════════════════════════════════════════════════
# agg (drill-down tree) — roll KPI metrics up the product/store hierarchy by SUM
# ══════════════════════════════════════════════════════════════════════════════
# Hierarchy orientations (mirror Month Plan Saved's tree). STORE = ST_MASTER, product dims =
# PRODUCT_MASTER, time dims from the scratch date/week/year columns. 'time' needs daily data
# (By Day / By Day Range) for the MONTH/DATE levels — week-mode runs have no B_DATE.
_HIER = {
    "seg":   ["SEG", "DIV", "SUB_DIV", "MAJ_CAT", "STORE"],
    "store": ["STORE", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
    "time":  ["FY_YEAR", "MONTH", "FY_WEEK", "DATE", "STORE"],
}
# A month-wise run has no B_FY_WEEK and one B_DATE per month, so the FY_WEEK / DATE levels would be
# a single '(unmapped)' node each — drop them and go FY -> month -> store.
_HIER_TIME_MONTHLY = ["FY_YEAR", "MONTH", "STORE"]


def _hier_for(orient, source):
    if orient == "time" and source.get("monthly"):
        return _HIER_TIME_MONTHLY
    return _HIER[orient]
_DIM_EXPR = {
    "SEG": "PM.SEG", "DIV": "PM.DIV", "SUB_DIV": "PM.SUB_DIV", "MAJ_CAT": "S.MAJ_CAT",
    "STORE": "S.ST_CD",
    "FY_YEAR": "S.B_FY_YEAR", "FY_WEEK": "TO_VARCHAR(S.B_FY_WEEK)",
    "MONTH": "TO_CHAR(S.B_DATE,'YYYY-MM')", "DATE": "TO_CHAR(S.B_DATE,'YYYY-MM-DD')",
}
# Optional prettier labels (aggregated with MAX over the group; same value for every row in a group).
_DIM_LABEL = {"STORE": "MAX(M.ST_NM)", "MONTH": "MAX(TO_CHAR(S.B_DATE,'MON-YYYY'))"}


def _dim_key(dim):
    e = _DIM_EXPR[dim]
    return e if dim == "STORE" else f"COALESCE(NULLIF(TRIM({e}),''),'(unmapped)')"


class KpiAggReq(BaseModel):
    job_id: Optional[str] = None
    session_id: Optional[str] = None
    orient: str = "seg"                # seg | store | time
    level: int = 0                     # depth into the hierarchy
    path: Optional[list] = None        # ancestor key values (len == level)


@router.post("/agg")
def sf_kpi_agg(req: KpiAggReq):
    orient = req.orient if req.orient in _HIER else "seg"
    level = int(req.level or 0)
    path = list(req.path or [])
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        if req.session_id:
            ensure_kpi_saved(conn)
        source = _resolve(cur, req.job_id, req.session_id)
        # The time hierarchy is shorter for a month-wise source, so it can only be picked once the
        # source is known — hence the level check happens here rather than up front.
        hier = _hier_for(orient, source)
        if level < 0 or level >= len(hier):
            raise HTTPException(400, "bad level")
        dim = hier[level]
        tags = _present_tags(cur, source)
        pivot = []
        cols = []
        for t in tags:
            for m in KPI_METRICS:
                alias = f"{t}__{m}"
                cols.append(alias)
                pivot.append(f"SUM(CASE WHEN S.KPI={_q(t)} THEN S.{m} END) AS \"{alias}\"")
        keysql = _dim_key(dim)
        label_sql = _DIM_LABEL.get(dim, keysql)
        where = [f"S.{source['key_col']}=%s"]
        for i in range(level):
            where.append(f"{_dim_key(hier[i])} = {_q(path[i])}")
        sql = (f"SELECT {keysql} AS K, {label_sql} AS LBL, COUNT(*) AS N"
               + (", " + ", ".join(pivot) if pivot else "")
               + f" FROM {source['table']} S "
               f"LEFT JOIN {PM_TBL} PM ON S.MAJ_CAT=PM.MAJ_CAT "
               f"LEFT JOIN {M_TBL} M ON S.ST_CD=M.ST_CD "
               f"WHERE {' AND '.join(where)} GROUP BY {keysql} ORDER BY {keysql}")
        cur.execute(sql, (source["key_val"],))
        rows = cur.fetchall()
        nodes = [{"key": r[0], "label": r[1], "n": r[2], "values": list(r[3:])} for r in rows]
    finally:
        conn.close()
    return {"orient": orient, "level": level, "dim": dim,
            "hasChildren": level < len(hier) - 1, "columns": cols, "nodes": nodes}


class KpiExportReq(BaseModel):
    job_id: Optional[str] = None
    session_id: Optional[str] = None
    layout: str = "pivot"
    fmt: str = "csv"
    sort_col: Optional[str] = None
    sort_dir: Optional[str] = "asc"
    col_filters: Optional[dict] = None


def _fmt_str(v):
    if isinstance(v, (date, datetime)):
        return v.isoformat()
    return "" if v is None else v


@router.post("/export")
def sf_kpi_export(req: KpiExportReq):
    layout = "long" if req.layout == "long" else "pivot"
    conn = get_sf_connection()
    cur = conn.cursor()
    if req.session_id:
        ensure_kpi_saved(conn)
    source = _resolve(cur, req.job_id, req.session_id)
    data_sql, _count_sql, _cols = _build_result_sql(cur, source, layout, req.col_filters,
                                                     req.sort_col, req.sort_dir)
    cur.execute(data_sql, (source["key_val"],))
    cols = [c[0] for c in cur.description]
    base = f"KPI_{source['mode']}_{layout}"
    if req.fmt == "xlsx":
        import openpyxl
        wb = openpyxl.Workbook(write_only=True)
        ws = wb.create_sheet("KPI")
        ws.append(cols)
        while True:
            batch = cur.fetchmany(2000)
            if not batch:
                break
            for r in batch:
                ws.append([_fmt_str(v) for v in r])
        conn.close()
        buf = io.BytesIO(); wb.save(buf); buf.seek(0)
        return StreamingResponse(
            buf, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={"Content-Disposition": f'attachment; filename="{base}.xlsx"'})
    # csv (streamed) — conn stays open until the generator is drained
    return _stream_csv(cur, cols, f"{base}.csv")


# ══════════════════════════════════════════════════════════════════════════════
# save / saved-log / saved-delete — persist a generation into a permanent table
# ══════════════════════════════════════════════════════════════════════════════
class KpiSaveReq(BaseModel):
    job_id: str
    label: Optional[str] = None
    saved_by: Optional[str] = None
    params: Optional[dict] = None


@router.post("/save")
def sf_kpi_save(req: KpiSaveReq):
    job = _KPI_JOBS.get(req.job_id)
    if not job:
        raise HTTPException(404, "unknown job")
    if job["status"] != "done":
        raise HTTPException(409, f"job not ready (status={job['status']})")
    import json
    sid = "kpi_" + uuid.uuid4().hex[:20]
    conn = get_sf_connection()
    try:
        ensure_kpi_saved(conn)
        cur = conn.cursor()
        cur.execute(
            f"INSERT INTO {KPI_SAVED} (SESSION_ID, {_DATA_COLS}) "
            f"SELECT %s, {_DATA_COLS} FROM {KPI_SCRATCH} WHERE JOB_ID=%s", (sid, req.job_id))
        n = cur.rowcount or 0
        pj = json.dumps(req.params or {})[:5000]
        cur.execute(
            f"INSERT INTO {KPI_SAVE_LOG} (SESSION_ID, MODE, DAILY, MONTHLY, LABEL, PARAMS_JSON, ROW_COUNT, SAVED_BY, SAVED_AT) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, CURRENT_TIMESTAMP())",
            (sid, job["mode"], bool(job["daily"]), bool(job.get("monthly")),
             (req.label or "").strip(), pj, n, req.saved_by or "system"))
    finally:
        conn.close()
    return {"session_id": sid, "rows": n}


@router.get("/saved-log")
def sf_kpi_saved_log():
    conn = get_sf_connection()
    try:
        ensure_kpi_saved(conn)
        cur = conn.cursor()
        cur.execute(f"SELECT SESSION_ID, MODE, LABEL, PARAMS_JSON, ROW_COUNT, SAVED_BY, "
                    f"TO_VARCHAR(SAVED_AT) SAVED_AT FROM {KPI_SAVE_LOG} ORDER BY SAVED_AT DESC LIMIT 200")
        cols = [c[0] for c in cur.description]
        rows = [dict(zip(cols, r)) for r in cur.fetchall()]
    finally:
        conn.close()
    return {"sessions": rows}


class KpiSavedDeleteReq(BaseModel):
    session_ids: list


@router.post("/saved-delete")
def sf_kpi_saved_delete(req: KpiSavedDeleteReq):
    ids = [str(s) for s in (req.session_ids or []) if str(s).strip()]
    if not ids:
        return {"deleted": 0}
    inlist = ", ".join(_q(s) for s in ids)
    conn = get_sf_connection()
    try:
        ensure_kpi_saved(conn)
        cur = conn.cursor()
        cur.execute(f"DELETE FROM {KPI_SAVED} WHERE SESSION_ID IN ({inlist})")
        cur.execute(f"DELETE FROM {KPI_SAVE_LOG} WHERE SESSION_ID IN ({inlist})")
    finally:
        conn.close()
    return {"deleted": len(ids)}
