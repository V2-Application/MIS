"""
D-Weekly Plan — runs the AUTO GANDOLA pipeline on the **DEMANFORCASTING** DB
via the pure-Python port (app/worker/auto_gandola.py).

This is completely separate from the datav2 "New Algo Week Plan" flow
(/datav2/*) — it has its own endpoints and writes the same target table
(ST_FLR_MAJ_CAT_AUTO_GANDOLA) but on the main demand-forecast database.

Endpoints (mounted under /df-gandola):
  GET  /df-gandola/params               → FY / Week / Period options for the dropdowns
  POST /df-gandola/run    {fy,week,period} → run auto_gandola, then return result rows
  POST /df-gandola/delete {fy,week}     → delete stored rows for FY+Week
  POST /df-gandola/result-export {fy,week} → stream ALL rows as CSV
"""
import csv
import io
import os
import glob
import re
import time
import uuid
import zipfile
import tempfile
import logging
import threading
from datetime import datetime
from concurrent.futures import ThreadPoolExecutor
from typing import Optional

import pyodbc
from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse, FileResponse
from starlette.background import BackgroundTask
from pydantic import BaseModel

from ..worker.auto_gandola import build_conn_str, run_auto_gandola, build_grid_filter
from ..worker.auto_gandola_fast import run_auto_gandola_fast, _target_cols


def _engine(name):
    """Pick the pipeline engine: 'fast' (single-pass set-based, default) or 'steps' (33 UPDATEs)."""
    return run_auto_gandola if str(name).lower() == "steps" else run_auto_gandola_fast

logger = logging.getLogger(__name__)
router = APIRouter()

TARGET = "ST_FLR_MAJ_CAT_AUTO_GANDOLA"
# ── D-Weekly Saved feature — snapshot table + save-log (see saved endpoints below) ──
SAVED    = "ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED"
SAVE_LOG = "GANDOLA_SAVE_LOG"
# Snapshot-only mode: runs compute into this scratch table (a structural clone of the
# live TARGET) and are snapshotted into SAVED — the live TARGET is never touched, and
# D-Report reads the latest snapshot per week from SAVED (see _report_spec latest_saved).
SCRATCH  = "ST_FLR_MAJ_CAT_AUTO_GANDOLA_SCRATCH"

# Fiscal-month -> SPACE_PLAN_NAT_MODEL period. The National Model is now loaded PER MONTH
# (the importer writes PERIOD = the month, one copy per month ticked in the upload card), so this
# is an identity map: a month reads its own model. Kept as a map because /params ships it to the
# UI and sf_month builds a SQL DECODE from it. Legacy range-coded loads (JUL-SEP, FEB-JUN, ...)
# are no longer read — re-upload each file with its months ticked.
MONTH_PERIOD = {m: m for m in ("APR", "MAY", "JUN", "JUL", "AUG", "SEP",
                               "OCT", "NOV", "DEC", "JAN", "FEB", "MAR")}

# In-memory progress for the "run all 52 weeks" batch (keyed by job_id).
_RUNALL_JOBS: dict = {}


# ══════════════════════════════════════════════════════════════════════════════
# D-Weekly Saved — snapshot helpers
# Every AUTO GANDOLA run (single week / batch / run-all) auto-snapshots its rows into
# ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED tagged with one SESSION_ID per run invocation, plus a
# GANDOLA_SAVE_LOG metadata row. The live TARGET is overwritten destructively per week, so
# these snapshots are the only durable history the "D-Weekly Saved" page reads.
# ══════════════════════════════════════════════════════════════════════════════
def _new_session_id() -> str:
    return "dfg_" + uuid.uuid4().hex[:20]


def _ensure_saved_tables(cur):
    """Lazily create GANDOLA_SAVE_LOG (fixed schema) and the SAVED snapshot table
    (derived from the live TARGET so column types always match). Idempotent."""
    # Save-log (fixed schema).
    cur.execute(f"""
        IF OBJECT_ID('dbo.{SAVE_LOG}','U') IS NULL
        CREATE TABLE dbo.{SAVE_LOG} (
            ID           INT IDENTITY(1,1) PRIMARY KEY,
            SESSION_ID   VARCHAR(60)   NOT NULL,
            FY           VARCHAR(20)   NULL,
            WEEKS        VARCHAR(1000) NULL,
            FILTER_JSON  VARCHAR(MAX)  NULL,
            ROW_COUNT    INT           NULL,
            DURATION_MS  BIGINT        NULL,
            SAVED_BY     VARCHAR(100)  NULL,
            SAVED_AT     DATETIME      NULL DEFAULT GETDATE(),
            GEN_START    DATETIME      NULL,
            GEN_END      DATETIME      NULL,
            RUN_KIND     VARCHAR(20)   NULL,
            STATUS       VARCHAR(20)   NULL
        )""")
    cur.execute(f"""
        IF OBJECT_ID('dbo.{SAVE_LOG}','U') IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM sys.indexes
                           WHERE name='IX_{SAVE_LOG}_SID' AND object_id=OBJECT_ID('dbo.{SAVE_LOG}'))
        CREATE INDEX IX_{SAVE_LOG}_SID ON dbo.{SAVE_LOG}(SESSION_ID)""")
    # Snapshot table — created from the live TARGET's raw columns + tag columns.
    if not _obj_exists(cur, SAVED):
        cols = ", ".join(f"A.{c}" for c in _target_cols())
        cur.execute(f"""
            SELECT
                CAST(NULL AS VARCHAR(60))  AS SESSION_ID,
                CAST(NULL AS VARCHAR(100)) AS SAVED_BY,
                CAST(NULL AS DATETIME)     AS SAVED_AT,
                {cols}
            INTO dbo.{SAVED}
            FROM dbo.{TARGET} A WITH (NOLOCK) WHERE 1=0""")
        cur.execute(f"CREATE CLUSTERED INDEX CIX_{SAVED}_SID ON dbo.{SAVED}(SESSION_ID, FY_WEEK)")
    # Helps the per-row 'latest snapshot' dedup (ROW_NUMBER partition/order) seek, not scan.
    # Key matches the dedup partition in _saved_latest_src: (FY_YEAR, FY_WEEK, ST_CD, MAJ_CAT).
    # FLR is NOT in the key (it is a computed output, not part of the grain) — see _saved_latest_src.
    # NOTE: on a DB that already has the older IX_..._LATEST (…, FLR, MAJ_CAT) key, this guard skips
    # recreation; drop that index and re-run to pick up the aligned key (optional perf tidy-up).
    cur.execute(f"""
        IF OBJECT_ID('dbo.{SAVED}','U') IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM sys.indexes
                           WHERE name='IX_{SAVED}_LATEST' AND object_id=OBJECT_ID('dbo.{SAVED}'))
        CREATE INDEX IX_{SAVED}_LATEST ON dbo.{SAVED}(FY_YEAR, FY_WEEK, ST_CD, MAJ_CAT)
            INCLUDE (FLR, SAVED_AT)""")
    cur.connection.commit()


def _ensure_scratch_table(cur):
    """Lazily create the scratch compute table — a structural clone of the live TARGET's
    raw columns (no identity ID, so the engine's explicit-column INSERTs never trip a
    NOT-NULL identity). Runs compute here so the live TARGET is never touched."""
    if not _obj_exists(cur, SCRATCH):
        cols = ", ".join(_target_cols())
        cur.execute(f"SELECT {cols} INTO dbo.{SCRATCH} FROM dbo.{TARGET} WITH (NOLOCK) WHERE 1=0")
        cur.execute(f"CREATE CLUSTERED INDEX CIX_{SCRATCH}_WK ON dbo.{SCRATCH}(FY_YEAR, FY_WEEK)")
        cur.connection.commit()


def _snapshot_week(cur, session_id, fy, week, saved_by, filters=None, st_cd="", src=None):
    """Copy the just-computed rows for FY+week from `src` (the scratch table) into SAVED
    under session_id. Since the run computes into an initially-empty scratch scoped to this
    run, the copy captures exactly what the run produced. Returns rows snapshotted."""
    source = src or TARGET
    cols = _target_cols()
    collist = ", ".join(cols)
    # Optional extra scope (only used when copying straight from the live TARGET).
    extra = ""
    if source == TARGET:
        st = (st_cd or "").strip()
        extra = (f" AND ST_CD='{st}'" if st and re.match(r"^[A-Za-z0-9_]+$", st) else "")
        extra += build_grid_filter(filters, "")
    cur.execute(
        f"INSERT INTO dbo.{SAVED} (SESSION_ID, SAVED_BY, SAVED_AT, {collist}) "
        f"SELECT ?, ?, GETDATE(), {collist} FROM dbo.{source} WITH (NOLOCK) "
        f"WHERE FY_WEEK=? AND FY_YEAR=?{extra}",
        (session_id, (saved_by or "system"), int(week), fy))
    n = cur.rowcount
    cur.connection.commit()
    return n


def _saved_latest_src(fy, weeks, src_where=""):
    """Derived-table SQL that yields the LATEST snapshot row PER KEY from SAVED — the newest
    row for each (FY_YEAR, FY_WEEK, ST_CD, MAJ_CAT). Drives D-Report's 'latest records
    only' for the view and every report-format export. A filtered re-run refreshes only its
    own rows; the rest of the week's older rows still surface. Used as the `FROM (...) A`
    source so the report's joins and A.<col> expressions keep working unchanged.

    NOTE: FLR is deliberately NOT part of the key. FLR is a computed OUTPUT (resolved from
    WEEK_WISE_ST_FLOOR_MASTER each run) and can change across runs for the same store×maj-cat
    (e.g. 'NA' before the floor master was completed, '0' after). Keying on FLR made such a
    row survive TWICE — once per distinct FLR value — so the store×maj-cat×week appeared as a
    duplicate in the view/export. The logical grain is (FY_YEAR, FY_WEEK, ST_CD, MAJ_CAT):
    one row per store×maj-cat per week, whatever its latest FLR.

    src_where: a predicate over the RAW SAVED columns (no `A.` alias, no leading AND) folded
    INTO the dedup's inner WHERE — e.g. a per-part store scope (one cluster's stores).

    PERF: the dedup runs NARROW (ROW_NUMBER over just the 4 key cols + SESSION_ID), picking the
    winning SESSION_ID per key, then JOINS BACK to SAVED for the 168 wide columns of only the
    winning rows. The old `SELECT *, ROW_NUMBER()…` form forced SQL Server to sort all 168 wide
    columns through the window operator (tempdb spill) — a 41-week cluster report took ~95s;
    narrow-then-join is ~7s (≈14× faster) with identical output. Grain assumption: SAVED holds one
    row per (FY_YEAR,FY_WEEK,ST_CD,MAJ_CAT,SESSION_ID) — the natural snapshot grain (one FLR per
    store×maj-cat per run) — so the join-back is 1:1."""
    fyq = str(fy).replace("'", "''")
    wl = ",".join(str(int(w)) for w in weeks) if weeks else "NULL"
    inner = f" AND ({src_where})" if src_where else ""
    return (
        f"(SELECT S.* FROM dbo.{SAVED} S WITH (NOLOCK) JOIN ("
        f"SELECT FY_YEAR, FY_WEEK, ST_CD, MAJ_CAT, SESSION_ID FROM ("
        f"SELECT FY_YEAR, FY_WEEK, ST_CD, MAJ_CAT, SESSION_ID, ROW_NUMBER() OVER ("
        f"PARTITION BY FY_YEAR, FY_WEEK, ST_CD, MAJ_CAT "
        f"ORDER BY SAVED_AT DESC, SESSION_ID DESC) AS _RN "
        f"FROM dbo.{SAVED} WITH (NOLOCK) "
        f"WHERE FY_YEAR='{fyq}' AND FY_WEEK IN ({wl}){inner}"
        f") z WHERE z._RN = 1) K "
        f"ON K.FY_YEAR=S.FY_YEAR AND K.FY_WEEK=S.FY_WEEK AND K.ST_CD=S.ST_CD "
        f"AND K.MAJ_CAT=S.MAJ_CAT AND K.SESSION_ID=S.SESSION_ID)"
    )


def _clean_scratch_week(cur, fy, week):
    """Drop a week's transient rows from the scratch table after they've been snapshotted."""
    try:
        cur.execute(f"DELETE FROM dbo.{SCRATCH} WHERE FY_WEEK=? AND FY_YEAR=?", (int(week), fy))
        cur.connection.commit()
    except Exception:
        pass


def _clean_scratch_week(cur, fy, week):
    """Drop a week's transient rows from the scratch table after they've been snapshotted."""
    try:
        cur.execute(f"DELETE FROM dbo.{SCRATCH} WHERE FY_WEEK=? AND FY_YEAR=?", (int(week), fy))
        cur.connection.commit()
    except Exception:
        pass


def _write_save_log(cur, session_id, fy, weeks, row_count, duration_ms, saved_by,
                    gen_start=None, run_kind="run", status="done", filter_json="{}"):
    """Upsert the GANDOLA_SAVE_LOG row for a session."""
    weeks_csv = ",".join(str(int(w)) for w in sorted({int(x) for x in (weeks or [])}))
    cur.execute(f"""
        IF EXISTS (SELECT 1 FROM dbo.{SAVE_LOG} WHERE SESSION_ID=?)
            UPDATE dbo.{SAVE_LOG}
               SET WEEKS=?, ROW_COUNT=?, DURATION_MS=?, GEN_END=GETDATE(), STATUS=?
             WHERE SESSION_ID=?
        ELSE
            INSERT INTO dbo.{SAVE_LOG}
               (SESSION_ID, FY, WEEKS, FILTER_JSON, ROW_COUNT, DURATION_MS, SAVED_BY,
                GEN_START, GEN_END, RUN_KIND, STATUS)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, GETDATE(), ?, ?)""",
        (session_id,
         weeks_csv, int(row_count or 0), int(duration_ms or 0), status, session_id,
         session_id, fy, weeks_csv, (filter_json or "{}"), int(row_count or 0),
         int(duration_ms or 0), (saved_by or "system"),
         gen_start, run_kind, status))
    cur.connection.commit()


def _short_to_long_fy(fy: str) -> str:
    """'2026-27' -> '2026-2027' (WEEK_WISE stores the short form)."""
    import re
    s = str(fy or "")
    m = re.match(r"^(\d{4})-(\d{2})$", s)
    if m:
        return f"{m.group(1)}-20{m.group(2)}"
    return s


def _fy_year_labels(fy: str):
    """Short-form FY labels for report headers: (CY, LY) from a FY like '2026-2027' or
    '2026-27' → ('2026-27', '2025-26'). LY = FY−1. Falls back to the raw string."""
    m = re.match(r"^(\d{4})-(\d{2,4})$", str(fy or ""))
    if not m:
        return str(fy or ""), ""
    y1 = int(m.group(1))
    cy = f"{y1}-{str(y1 + 1)[-2:]}"
    ly = f"{y1 - 1}-{str(y1)[-2:]}"
    return cy, ly


@router.get("/params")
def df_params():
    """FY (long form) + Week from WEEK_WISE_ST_FLOOR_MASTER; Period from SPACE_PLAN_NAT_MODEL;
    week_months = fiscal-week -> month name (April-start FY) from TRF_WEEK_CALENDAR."""
    conn = pyodbc.connect(build_conn_str())
    cur = conn.cursor()
    fys, weeks, periods, week_months, rdcs = [], [], [], {}, []
    try:
        cur.execute("SELECT DISTINCT FY FROM WEEK_WISE_ST_FLOOR_MASTER WHERE FY IS NOT NULL ORDER BY FY DESC")
        fys = [_short_to_long_fy(r[0]) for r in cur.fetchall()]
        cur.execute("SELECT DISTINCT FY_WEEK FROM WEEK_WISE_ST_FLOOR_MASTER WHERE FY_WEEK IS NOT NULL ORDER BY FY_WEEK")
        weeks = [r[0] for r in cur.fetchall()]
        try:
            cur.execute("SELECT DISTINCT PERIOD FROM SPACE_PLAN_NAT_MODEL WHERE PERIOD IS NOT NULL ORDER BY PERIOD")
            periods = [r[0] for r in cur.fetchall()]
        except Exception:
            periods = []
        # Fiscal-week -> month name (by week start date). Prefer Store Calendar (STG_ST_CALENDAR),
        # else fall back to TRF_WEEK_CALENDAR.
        week_months = {}
        try:
            cur.execute("SELECT FY_FY_WK, UPPER(LEFT(DATENAME(MONTH, MIN(FY_WK_ST_DT)),3)) "
                        "FROM STG_ST_CALENDAR WHERE FY_FY_WK IS NOT NULL GROUP BY FY_FY_WK")
            week_months = {str(r[0]): r[1] for r in cur.fetchall()}
        except Exception:
            week_months = {}
        if not week_months:
            try:
                cur.execute("SELECT FY_WEEK, UPPER(LEFT(DATENAME(MONTH, WK_ST_DT),3)) FROM TRF_WEEK_CALENDAR WHERE FY_WEEK IS NOT NULL")
                week_months = {str(r[0]): r[1] for r in cur.fetchall()}
            except Exception:
                week_months = {}
        # RDC list (ST_CD -> RDC link lives in ST_MASTER on the demand-forecast DB)
        try:
            cur.execute("SELECT RDC_CD, MAX(RDC_NM) FROM ST_MASTER WHERE RDC_CD IS NOT NULL "
                        "GROUP BY RDC_CD ORDER BY RDC_CD")
            rdcs = [{"cd": r[0], "nm": r[1]} for r in cur.fetchall()]
        except Exception:
            rdcs = []
        # Optional-filter option lists. Hierarchy now from PRODUCT_MASTER (the grid's
        # SEG/DIV/SUB_DIV/MAJ_CAT authority — ST_FLR_MAJ_CAT_FIX_MASTER retired); store/state from ST_MASTER.
        def _distinct(sql):
            try:
                cur.execute(sql)
                return [r[0] for r in cur.fetchall() if r[0] not in (None, "")]
            except Exception:
                return []
        states     = _distinct("SELECT DISTINCT STATE FROM ST_MASTER WHERE STATE IS NOT NULL ORDER BY STATE")
        statuses   = _distinct("SELECT DISTINCT STATUS FROM ST_MASTER WHERE STATUS IS NOT NULL ORDER BY STATUS")
        clusters   = _distinct("SELECT DISTINCT LTRIM(RTRIM(CLUSTER)) FROM ST_MASTER "
                               "WHERE CLUSTER IS NOT NULL AND LTRIM(RTRIM(CLUSTER))<>'' ORDER BY 1")
        categories = _distinct("SELECT DISTINCT MAJ_CAT FROM PRODUCT_MASTER WHERE MAJ_CAT IS NOT NULL ORDER BY MAJ_CAT")
        segments   = _distinct("SELECT DISTINCT SEG FROM PRODUCT_MASTER WHERE SEG IS NOT NULL ORDER BY SEG")
        divisions  = _distinct("SELECT DISTINCT DIV FROM PRODUCT_MASTER WHERE DIV IS NOT NULL ORDER BY DIV")
        subdivs    = _distinct("SELECT DISTINCT SUB_DIV FROM PRODUCT_MASTER WHERE SUB_DIV IS NOT NULL ORDER BY SUB_DIV")
        stores = []
        try:
            cur.execute("SELECT ST_CD, MAX(ST_NM), MAX(STATE) FROM ST_MASTER WHERE ST_CD IS NOT NULL "
                        "GROUP BY ST_CD ORDER BY ST_CD")
            stores = [{"cd": r[0], "nm": r[1], "state": r[2]} for r in cur.fetchall()]
        except Exception:
            stores = []
    finally:
        conn.close()
    return {"fys": fys, "weeks": weeks, "periods": periods,
            "week_months": week_months, "month_period": MONTH_PERIOD, "rdcs": rdcs,
            "states": states, "statuses": statuses, "categories": categories, "segments": segments,
            "divisions": divisions, "subDivisions": subdivs, "stores": stores, "clusters": clusters}


class RunReq(BaseModel):
    fy: str
    week: int
    period: str = "FEB-JUN"
    st_cd: Optional[str] = ""
    wk_cal: Optional[int] = None
    limit: int = 5000
    engine: str = "fast"   # 'fast' = single-pass set-based (default); 'steps' = 33 UPDATEs
    # Optional filters — narrow by store/category/hierarchy. A filtered run recomputes
    # AND clears ONLY the matching rows for the week (non-matching rows are left intact).
    filters: Optional[dict] = None   # {st_cds, maj_cats, segs, divs, sub_divs, states}
    saved_by: Optional[str] = None   # injected by planning-service (req.user.username)


@router.post("/run")
def df_run(req: RunReq):
    wk_cal = req.wk_cal if req.wk_cal is not None else 13
    logger.info("[df-gandola/run] fy=%s week=%s period=%s engine=%s", req.fy, req.week, req.period, req.engine)
    _t0 = time.time(); _gen_start = datetime.now()
    session_id = _new_session_id()
    # 0. Ensure the SAVED history + scratch compute tables exist.
    conn0 = pyodbc.connect(build_conn_str()); cur0 = conn0.cursor()
    try:
        _ensure_saved_tables(cur0)
        _ensure_scratch_table(cur0)
    finally:
        conn0.close()
    # 1. SNAPSHOT-ONLY: compute into the scratch table (NOT the live TARGET). The fast
    #    engine takes an explicit target; steps engine is unsupported in this mode.
    try:
        run_auto_gandola_fast(
            conn_str=build_conn_str(),
            base_week=req.week,
            base_fy_year=req.fy,
            st_cd=(req.st_cd or ""),
            base_wk_cal=wk_cal,
            nat_model_period=req.period,
            clear_existing=True,
            filters=req.filters,
            target=SCRATCH,
        )
    except SystemExit as e:           # check_tables() aborts via SystemExit
        raise HTTPException(400, str(e))
    except ValueError as e:           # e.g. no KPI source data for this FY/week
        raise HTTPException(400, str(e))
    except Exception as e:
        raise HTTPException(502, f"auto_gandola failed: {e}")
    # 2. Snapshot the scratch rows into SAVED, then read the grid back from SAVED and
    #    clear the transient scratch rows. The live TARGET is never touched.
    n = max(1, min(int(req.limit or 5000), 50000))
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    try:
        snap = _snapshot_week(cur, session_id, req.fy, req.week, req.saved_by, src=SCRATCH)
        _clean_scratch_week(cur, req.fy, req.week)
        cur.execute(_report_sql(cur, req.fy, [req.week], src_table=SAVED, session_id=session_id, top=n))
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        _write_save_log(cur, session_id, req.fy, [req.week], snap,
                        int((time.time() - _t0) * 1000), req.saved_by,
                        gen_start=_gen_start, run_kind="run", status="done")
    finally:
        conn.close()
    return {"fy": req.fy, "week": req.week, "columns": cols, "rows": rows,
            "total": snap, "shown": len(rows), "session_id": session_id}


class RunAllReq(BaseModel):
    fy: str
    wk_cal: Optional[int] = None
    engine: str = "fast"
    concurrency: Optional[int] = None   # weeks to run in parallel (default 4, max 8)
    filters: Optional[dict] = None      # optional run filters (see RunReq.filters)
    saved_by: Optional[str] = None      # injected by planning-service (req.user.username)


# How many weeks to run concurrently in a batch / run-all (override via env).
_DEFAULT_CONCURRENCY = int(os.getenv("DF_GANDOLA_CONCURRENCY", "4"))


def _run_one_week(job, lock, run, fy, wk, period, wk_cal, filters=None,
                  session_id=None, saved_by=None):
    """Run a single week (with one retry on a fresh connection). Thread-safe
    progress updates guarded by `lock`. Each thread uses its own DB connection
    and its own session temp tables, so weeks never collide.
    On success also snapshots the week into the SAVED history under session_id."""
    with lock:
        job["current_week"] = wk
        job["current_period"] = period
    ok, last_err = False, None
    for attempt in (1, 2, 3):   # up to two retries — covers transient table-lock deadlocks
        try:
            run(
                conn_str=build_conn_str(),
                base_week=wk,
                base_fy_year=fy,
                base_wk_cal=(wk_cal if wk_cal is not None else 13),
                nat_model_period=period,
                clear_existing=True,
                filters=filters,
                target=SCRATCH,          # SNAPSHOT-ONLY: compute into scratch, not the live TARGET
            )
            ok = True
            break
        except Exception as e:
            last_err = str(e)
            logger.error("[df-gandola] job=%s week=%s attempt=%s failed: %s", job["job_id"], wk, attempt, e)
    snapped = 0
    if ok and session_id:
        try:
            c = pyodbc.connect(build_conn_str()); cur = c.cursor()
            try:
                snapped = _snapshot_week(cur, session_id, fy, wk, saved_by, src=SCRATCH)
                _clean_scratch_week(cur, fy, wk)
            finally:
                c.close()
        except Exception as e:
            logger.warning("[df-gandola] job=%s week=%s snapshot failed: %s", job["job_id"], wk, e)
    with lock:
        if ok:
            job["done"] += 1
            job["snap_rows"] = job.get("snap_rows", 0) + snapped
        else:
            job["failed"].append({"week": wk, "error": last_err})
    return ok


def _runall_worker(job_id: str, fy: str, weeks_periods: list, wk_cal, engine="fast",
                   concurrency=None, filters=None, session_id=None, saved_by=None,
                   run_kind="run-all"):
    """Run every (week, period) in parallel across a bounded thread pool.
    Auto-snapshots each successful week into the SAVED history under one session_id and
    finalizes a GANDOLA_SAVE_LOG row when the batch completes."""
    job = _RUNALL_JOBS[job_id]
    run = run_auto_gandola_fast          # SNAPSHOT-ONLY needs the fast engine's `target` support
    lock = threading.Lock()
    n = max(1, min(int(concurrency or _DEFAULT_CONCURRENCY), 8))
    job["concurrency"] = n
    _t0 = time.time(); _gen_start = datetime.now()
    weeks_all = [wk for wk, _ in weeks_periods]
    # Pre-create tables + a "running" log row so the session shows up immediately.
    if session_id:
        try:
            c = pyodbc.connect(build_conn_str()); cur = c.cursor()
            try:
                _ensure_saved_tables(cur)
                _ensure_scratch_table(cur)
                _write_save_log(cur, session_id, fy, weeks_all, 0, 0, saved_by,
                                gen_start=_gen_start, run_kind=run_kind, status="running")
            finally:
                c.close()
        except Exception as e:
            logger.warning("[df-gandola] job=%s save-log init failed: %s", job_id, e)
            session_id = None
    try:
        with ThreadPoolExecutor(max_workers=n) as ex:
            # context exit waits for all weeks to finish
            for wk, period in weeks_periods:
                ex.submit(_run_one_week, job, lock, run, fy, wk, period, wk_cal, filters,
                          session_id, saved_by)
    except Exception as e:
        logger.error("[df-gandola] job=%s pool error: %s", job_id, e)
        job["error"] = str(e)
    job["current_week"] = None
    job["status"] = "done" if not job["failed"] else "done_with_errors"
    # Finalize the save-log row with actual row count / duration / completed weeks.
    if session_id:
        try:
            c = pyodbc.connect(build_conn_str()); cur = c.cursor()
            try:
                _write_save_log(cur, session_id, fy, weeks_all, job.get("snap_rows", 0),
                                int((time.time() - _t0) * 1000), saved_by,
                                gen_start=_gen_start, run_kind=run_kind,
                                status=job["status"])
            finally:
                c.close()
        except Exception as e:
            logger.warning("[df-gandola] job=%s save-log finalize failed: %s", job_id, e)


@router.post("/run-all")
def df_run_all(req: RunAllReq):
    """Kick off a background batch that runs every fiscal week of the FY, each with
    its month's auto-selected period. Returns a job_id to poll for progress."""
    # Build the (week, period) list from the FY week calendar.
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    try:
        cur.execute("SELECT FY_WEEK, UPPER(LEFT(DATENAME(MONTH, WK_ST_DT),3)) "
                    "FROM TRF_WEEK_CALENDAR WHERE FY_WEEK IS NOT NULL ORDER BY FY_WEEK")
        weeks_periods = [(int(r[0]), MONTH_PERIOD.get(r[1], "FEB-JUN")) for r in cur.fetchall()]
    finally:
        conn.close()
    if not weeks_periods:
        raise HTTPException(400, "TRF_WEEK_CALENDAR has no weeks — cannot run all.")

    job_id = uuid.uuid4().hex[:12]
    session_id = _new_session_id()
    _RUNALL_JOBS[job_id] = {
        "job_id": job_id, "fy": req.fy, "total": len(weeks_periods),
        "done": 0, "current_week": None, "current_period": None,
        "status": "running", "error": None, "failed": [], "concurrency": None,
        "session_id": session_id, "snap_rows": 0,
    }
    threading.Thread(target=_runall_worker,
                     args=(job_id, req.fy, weeks_periods, req.wk_cal, req.engine, req.concurrency,
                           req.filters, session_id, req.saved_by, "run-all"),
                     daemon=True).start()
    logger.info("[df-gandola/run-all] started job=%s fy=%s weeks=%d session=%s", job_id, req.fy, len(weeks_periods), session_id)
    return {"job_id": job_id, "total": len(weeks_periods), "fy": req.fy, "session_id": session_id}


class RunBatchReq(BaseModel):
    fy: str
    weeks: list                       # the selected fiscal weeks to run
    wk_cal: Optional[int] = None
    engine: str = "fast"
    concurrency: Optional[int] = None   # weeks to run in parallel (default 4, max 8)
    filters: Optional[dict] = None      # optional run filters (see RunReq.filters)
    saved_by: Optional[str] = None      # injected by planning-service (req.user.username)


@router.post("/run-batch")
def df_run_batch(req: RunBatchReq):
    """Run a chosen subset of fiscal weeks (each with its month's auto-selected
    model/period) as one background batch. Returns a job_id to poll via
    /run-all-status — same progress shape as run-all."""
    wks = sorted({int(w) for w in (req.weeks or []) if str(w).strip() != ""})
    if not req.fy or not wks:
        raise HTTPException(400, "fy and at least one week are required")
    # Map each selected week -> its month -> auto period (same source as run-all).
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    try:
        cur.execute("SELECT FY_WEEK, UPPER(LEFT(DATENAME(MONTH, WK_ST_DT),3)) "
                    "FROM TRF_WEEK_CALENDAR WHERE FY_WEEK IS NOT NULL")
        wk_month = {int(r[0]): r[1] for r in cur.fetchall()}
    finally:
        conn.close()
    weeks_periods = [(w, MONTH_PERIOD.get(wk_month.get(w), "FEB-JUN")) for w in wks]

    job_id = uuid.uuid4().hex[:12]
    session_id = _new_session_id()
    _RUNALL_JOBS[job_id] = {
        "job_id": job_id, "fy": req.fy, "total": len(weeks_periods),
        "done": 0, "current_week": None, "current_period": None,
        "status": "running", "error": None, "failed": [], "concurrency": None,
        "session_id": session_id, "snap_rows": 0,
    }
    threading.Thread(target=_runall_worker,
                     args=(job_id, req.fy, weeks_periods, req.wk_cal, req.engine, req.concurrency,
                           req.filters, session_id, req.saved_by, "run-batch"),
                     daemon=True).start()
    logger.info("[df-gandola/run-batch] started job=%s fy=%s weeks=%s session=%s", job_id, req.fy, wks, session_id)
    return {"job_id": job_id, "total": len(weeks_periods), "fy": req.fy, "weeks": wks, "session_id": session_id}


@router.get("/run-all-status/{job_id}")
def df_run_all_status(job_id: str):
    job = _RUNALL_JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "unknown job_id (server may have restarted)")
    return job


class FyWeekReq(BaseModel):
    fy: str
    week: int


@router.post("/delete")
def df_delete(req: FyWeekReq):
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    try:
        cur.execute(f"DELETE FROM dbo.{TARGET} WHERE FY_WEEK=? AND FY_YEAR=?", (req.week, req.fy))
        deleted = cur.rowcount
        conn.commit()
    finally:
        conn.close()
    logger.info("[df-gandola/delete] fy=%s week=%s deleted=%s", req.fy, req.week, deleted)
    return {"ok": True, "deleted": deleted, "fy": req.fy, "week": req.week}


class ReportReq(BaseModel):
    fy: str
    week: Optional[int] = None
    weeks: Optional[list] = None      # multi-week selection (D-Report)
    rdcs: Optional[list] = None       # RDC codes (ST_MASTER) — show only stores linked to these
    rdc: Optional[str] = None         # single RDC key for a per-part CSV ('rdc_week' progressive export); 'UNMAPPED' = stores not linked to any RDC
    split_rdc: Optional[bool] = False # export (legacy): one CSV per RDC inside the zip (RDC-wise)
    split_mode: Optional[str] = None  # export layout: ''/None=combined, 'rdc'=per-RDC, 'rdc_week'=per-RDC weeks-split
    max_rows_per_file: Optional[int] = None  # 'rdc_week' cap; None → _RDC_WEEK_MAX_ROWS
    limit: int = 5000
    filters: Optional[dict] = None    # optional filters (st_cds/maj_cats/segs/divs/sub_divs/states) — narrow the view/export
    fmt: Optional[str] = "csv"        # export format: 'csv' (zip) or 'xlsx' (Excel w/ AutoFilter, multi-sheet)
    view: Optional[str] = None        # report kind: 'plan' (all cols except gap), 'gap' (keys + gap cols), None → all cols
    split_dim: Optional[str] = None   # progressive week-split dimension: 'rdc' (default) or 'cluster' (ST_MASTER.CLUSTER)
    level: Optional[str] = None        # dynamic split level '<src>:<COL>' (A=plan / M=ST_MASTER / PM=PRODUCT_MASTER). Overrides split_dim.
    week_split: Optional[bool] = True  # True → pack whole weeks into ~cap-row files (current behaviour); False → one file per level-group (all weeks inside)
    # Export-column picker (DReport.jsx → "Export cols"): DISPLAY LABELS to keep in the RAW
    # export. None/[] = every curated column (the historic behaviour). Ignored by the formatted
    # STOCK/SALE/GAP templates, whose column layout is fixed by the client's sheet.
    columns: Optional[list] = None


def _weeks_of(req):
    """Resolve the requested week list (validated ints): `weeks` if given, else `[week]`."""
    ws = [int(w) for w in (req.weeks or []) if str(w).strip() != ""]
    if not ws and getattr(req, "week", None) is not None:
        ws = [int(req.week)]
    return sorted(set(ws))


def _rdc_clause(cur, rdcs, alias="A."):
    """SQL fragment restricting {alias}ST_CD to stores linked (in ST_MASTER) to the given
    RDC codes. `alias`='A.' for the outer report WHERE, '' for injection into the dedup's
    inner WHERE (raw SAVED columns). Empty string if no RDC selected or ST_MASTER absent."""
    codes = [str(c).strip() for c in (rdcs or []) if str(c).strip()]
    codes = [c for c in codes if re.match(r"^[A-Za-z0-9_\- ]+$", c)]   # guard against injection
    if not codes or not _obj_exists(cur, "ST_MASTER"):
        return ""
    inlist = ",".join("'" + c + "'" for c in codes)
    return (f" AND {alias}ST_CD IN (SELECT ST_CD FROM ST_MASTER WITH(NOLOCK) "
            f"WHERE RDC_CD IN ({inlist}))")


def _cluster_clause(cur, clusters, alias="A."):
    """SQL fragment restricting {alias}ST_CD to stores whose ST_MASTER.CLUSTER is in the given
    list. Cluster twin of _rdc_clause (used by the 'cluster_week' progressive export). `alias`='A.'
    for the outer WHERE, '' for the dedup inner WHERE. Empty string if none / ST_MASTER absent.
    CLUSTER is matched trimmed (LTRIM/RTRIM) in case of padded values."""
    codes = [str(c).strip() for c in (clusters or []) if str(c).strip()]
    codes = [c for c in codes if re.match(r"^[A-Za-z0-9_\- ]+$", c)]   # guard against injection (hyphen ok → 'R8-01')
    if not codes or not _obj_exists(cur, "ST_MASTER"):
        return ""
    inlist = ",".join("'" + c + "'" for c in codes)
    return (f" AND {alias}ST_CD IN (SELECT ST_CD FROM ST_MASTER WITH(NOLOCK) "
            f"WHERE LTRIM(RTRIM(CLUSTER)) IN ({inlist}))")


def _subdiv_clause(subdivs, alias="A."):
    """SQL fragment restricting {alias}SUB_DIV to the given list. SUB_DIV lives on the plan
    table directly (no ST_MASTER join). `alias`='A.' for the outer WHERE, '' for the dedup
    inner WHERE. Empty string if none. SUB_DIV names carry punctuation (e.g. 'MS-U', 'LK&L'),
    so the charset guard is permissive and single-quotes are doubled."""
    vals = [str(s).strip() for s in (subdivs or []) if str(s).strip()]
    vals = [v for v in vals if re.match(r"^[A-Za-z0-9_\-&/(). ]+$", v)]
    if not vals:
        return ""
    inlist = ",".join("'" + v.replace("'", "''") + "'" for v in vals)
    return f" AND {alias}SUB_DIV IN ({inlist})"


def _bare(clause):
    """Strip a leading ' AND ' from a clause fragment → a bare predicate (for dedup injection)."""
    return clause[5:] if clause.startswith(" AND ") else clause


def _and_join(*clauses):
    """AND-combine non-empty ' AND ...' fragments into one bare predicate (no leading AND)."""
    return " AND ".join(_bare(c) for c in clauses if c)


# ── Dynamic split levels ─────────────────────────────────────────────────────
# A "level" is the column the export partitions on, expressed as "<src>:<COL>":
#   A:<COL>  → column lives on the plan table  → split key = A.<COL>
#   M:<COL>  → column lives on ST_MASTER (Store Master)   → split via ST_CD IN (SELECT ...)
#   PM:<COL> → column lives on PRODUCT_MASTER (Prod Master)→ split via MAJ_CAT IN (SELECT ...)
# The legacy dims ('rdc'/'cluster'/'subdiv') map onto canonical levels so old payloads keep
# working. The COL half is interpolated into SQL, so it is ALWAYS validated against a live
# INFORMATION_SCHEMA allowlist for the target table before use (SQL-injection guard).
_LEGACY_DIM_LEVEL = {"rdc": "M:RDC_CD", "cluster": "M:CLUSTER", "subdiv": "A:SUB_DIV"}

# Plan-table columns that are safe/sensible to split on directly (no ST_MASTER/PRODUCT_MASTER join).
_PLAN_SPLIT_COLS = {"ST_CD", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN", "FLR"}

# Curated, friendly levels surfaced first in the picker (label → canonical level key). Only the
# ones whose column actually exists are returned by /report-split-levels.
_FRIENDLY_LEVELS = [
    ("RDC", "M:RDC_CD"), ("Cluster", "M:CLUSTER"), ("Store", "A:ST_CD"),
    ("State", "M:STATE"), ("Status", "M:STATUS"), ("Sub Div", "A:SUB_DIV"),
    ("Division", "A:DIV"), ("Segment", "A:SEG"), ("Major Cat", "A:MAJ_CAT"),
    ("Season", "A:SSN"), ("Floor", "A:FLR"),
]


def _table_text_cols(cur, table):
    """Char/varchar columns of `table` — the allowlist for dynamic split levels. [] if absent."""
    try:
        rows = cur.execute(
            "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS "
            "WHERE TABLE_NAME=? AND DATA_TYPE IN ('char','varchar','nchar','nvarchar') "
            "ORDER BY ORDINAL_POSITION", (table,)).fetchall()
        return [r[0] for r in rows]
    except Exception:
        return []


def _canon_level(level):
    """Legacy dim / blank → canonical '<src>:<COL>' string (no DB access, no validation)."""
    lv = (level or "").strip()
    return _LEGACY_DIM_LEVEL.get(lv.lower(), lv) or "M:RDC_CD"


def _parse_level(cur, level):
    """Validate a canonical/legacy level → (src, COL). Raises HTTPException(400) on an unknown
    source or a column absent from the target table (COL is interpolated into SQL, so the live
    INFORMATION_SCHEMA allowlist is the injection guard)."""
    lv = _canon_level(level)
    if ":" not in lv:
        raise HTTPException(400, f"bad split level '{level}'")
    src, col = lv.split(":", 1)
    src, col = src.strip().upper(), col.strip().upper()
    if not re.match(r"^[A-Za-z0-9_]+$", col):
        raise HTTPException(400, f"bad split level column '{col}'")
    if src == "A":
        if col not in _PLAN_SPLIT_COLS:
            raise HTTPException(400, f"column '{col}' is not splittable on the plan table")
        return "A", col
    if src == "M":
        if col not in {c.upper() for c in _table_text_cols(cur, "ST_MASTER")}:
            raise HTTPException(400, f"column '{col}' not found in ST_MASTER")
        return "M", col
    if src == "PM":
        if col not in {c.upper() for c in _table_text_cols(cur, "PRODUCT_MASTER")}:
            raise HTTPException(400, f"column '{col}' not found in PRODUCT_MASTER")
        return "PM", col
    raise HTTPException(400, f"bad split level source '{src}'")


def _level_clause(cur, src, col, val, is_unmapped, alias="A."):
    """' AND ...' scope fragment restricting the report to one level value (or its UNMAPPED
    bucket: NULL/blank on the plan table, or not-linked for ST_MASTER/PRODUCT_MASTER lookups).
    alias='A.' for the outer report WHERE, '' for the dedup inner (raw) WHERE."""
    if is_unmapped:
        if src == "A":
            return f" AND ({alias}{col} IS NULL OR LTRIM(RTRIM({alias}{col}))='')"
        if src == "M":
            return ("" if not _obj_exists(cur, "ST_MASTER") else
                    f" AND {alias}ST_CD NOT IN (SELECT ST_CD FROM ST_MASTER WITH(NOLOCK) WHERE {col} IS NOT NULL)")
        if src == "PM":
            return ("" if not _obj_exists(cur, "PRODUCT_MASTER") else
                    f" AND {alias}MAJ_CAT NOT IN (SELECT MAJ_CAT FROM PRODUCT_MASTER WITH(NOLOCK) WHERE {col} IS NOT NULL)")
        return ""
    v = str(val).strip().replace("'", "''")
    if src == "A":
        return f" AND LTRIM(RTRIM({alias}{col}))='{v}'"
    if src == "M":
        return ("" if not _obj_exists(cur, "ST_MASTER") else
                f" AND {alias}ST_CD IN (SELECT ST_CD FROM ST_MASTER WITH(NOLOCK) WHERE LTRIM(RTRIM({col}))='{v}')")
    if src == "PM":
        return ("" if not _obj_exists(cur, "PRODUCT_MASTER") else
                f" AND {alias}MAJ_CAT IN (SELECT MAJ_CAT FROM PRODUCT_MASTER WITH(NOLOCK) WHERE LTRIM(RTRIM({col}))='{v}')")
    return ""


def _part_scope(level, key, is_unmapped, rdcs):
    """Resolve a progressive split part's scope for an arbitrary `level` ('<src>:<COL>' or a
    legacy dim). Returns (rdcs_arg, extra_where_fn(cur), src_where_fn(cur)) — the same contract
    as before. The column allowlist is enforced lazily inside the fns (which receive `cur`).

    RDC level (M:RDC_CD) keeps its special case: narrow the top-bar rdcs to [key] and reuse the
    existing rdc_filter path (no extra WHERE) so behaviour + perf are byte-identical to before.
    Every other level keeps the top-bar RDC scope and AND-adds the level clause."""
    canon = _canon_level(level)
    if canon.upper() == "M:RDC_CD" and not is_unmapped:
        rdcs_arg = [key] if key else rdcs
        return rdcs_arg, (lambda cur: ""), (lambda cur: _bare(_rdc_clause(cur, rdcs_arg, alias="")))
    def extra(cur):
        src, col = _parse_level(cur, canon)
        return _level_clause(cur, src, col, key, is_unmapped, alias="A.")
    def srcw(cur):
        src, col = _parse_level(cur, canon)
        base = _level_clause(cur, src, col, key, is_unmapped, alias="")
        return _and_join(base, _rdc_clause(cur, rdcs, alias=""))
    return rdcs, extra, srcw


@router.post("/result")
def df_result(req: ReportReq):
    """Read-only: return stored rows for FY + selected week(s) (D-Report viewer)."""
    wks = _weeks_of(req)
    if not req.fy or not wks:
        raise HTTPException(400, "fy and at least one week are required")
    n = max(1, min(int(req.limit or 5000), 100000))
    inlist = ",".join(str(w) for w in wks)
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    try:
        # SNAPSHOT-ONLY mode: show the LATEST snapshot per week from SAVED (runs no longer
        # write the live TARGET). Same curated report SELECT / columns as the export.
        cur.execute(_report_sql(cur, req.fy, wks, req.rdcs, filters=req.filters, top=n, latest_saved=True, view=req.view))
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        # Count on the same per-row-latest snapshot scope (+ rdc / optional filters).
        rdc = _rdc_clause(cur, req.rdcs) + build_grid_filter(req.filters, "A.")
        where = f"WHERE A.FY_WEEK IN ({inlist}) AND A.FY_YEAR=?{rdc}"
        total = cur.execute(f"SELECT COUNT(*) FROM {_saved_latest_src(req.fy, wks)} A {where}", (req.fy,)).fetchone()[0]
    finally:
        conn.close()
    return {"fy": req.fy, "weeks": wks, "columns": cols, "rows": rows, "total": total, "shown": len(rows)}


@router.post("/result-export")
def df_result_export(req: FyWeekReq):
    """Stream the FULL result set for FY+Week as CSV (batched, not capped)."""
    if not req.fy or req.week is None:
        raise HTTPException(400, "Both fy and week are required")
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    try:
        # snapshot-only: stream the per-row-latest snapshot rows for FY+week (raw target cols).
        cols_sel = ", ".join(f"A.{c}" for c in _target_cols())
        cur.execute(f"SELECT {cols_sel} FROM {_saved_latest_src(req.fy, [req.week])} A")
        cols = [c[0] for c in cur.description]
    except Exception as e:
        conn.close()
        raise HTTPException(502, f"query failed: {e}")

    def generate():
        try:
            buf = io.StringIO(); writer = csv.writer(buf)
            writer.writerow(cols)
            yield buf.getvalue(); buf.seek(0); buf.truncate(0)
            while True:
                batch = cur.fetchmany(2000)
                if not batch:
                    break
                for r in batch:
                    writer.writerow(["" if v is None else v for v in r])
                yield buf.getvalue(); buf.seek(0); buf.truncate(0)
        finally:
            conn.close()

    filename = f"DWeeklyPlan_{req.fy}_WK{req.week}.csv"
    return StreamingResponse(generate(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{filename}"'})


# ── Report-format export — mirrors datav2 USP_GET_WK_WISE_AUTO_DISPLAY_PLAN ──
# Same column list / order / renames as that procedure, for the executed FY+Week.
# Optional joins (calendar / budget tables) are runtime-guarded so a missing table
# never errors — those columns just come through as 0 / NULL.
def _obj_exists(cur, name):
    try:
        return cur.execute("SELECT OBJECT_ID(?)", (name,)).fetchone()[0] is not None
    except Exception:
        return False


# ── Gap-report column groups (used to split D-Report vs D-Gap Report) ──
# The 9 AUTO-vs-* gap columns. D-Report ('plan') hides them; D-Gap Report ('gap') shows ONLY
# these + the identity keys below. Labels must match _report_spec's spec entries EXACTLY
# (note the double space in "AUTO  VS …").
_GAP_LABELS = {
    "AUTO  VS MODEL FIX GAP", "AUTO  VS MODEL % GAP", "MODEL GAP REMARKS",
    "AUTO  VS BGT FIX GAP", "AUTO  VS BGT % GAP", "BGT GAP REMARKS",
    "AUTO  VS LYSP SSN WK FIX GAP", "AUTO  VS LYSP SSN WK % GAP", "LYSP SSN WK GAP REMARKS",
}
# Identity/key columns kept as leading context in the D-Gap Report so each gap row is identifiable.
# DENSITY + ST_FIX are included so the formatted GAP template (MR-ST-STOCK-N-GND-PLAN_GAP) can
# populate its DENSITY column and its DIV-FIX drag formula (=ST_FIX*seg%).
_GAP_KEY_LABELS = [
    "FY_YEAR", "FY_WEEK", "WK_STRT", "WK_END", "ST_CD", "ST_NM", "CLUSTER",
    "RDC_CD", "RDC_NM", "REF_ST_CD", "STATUS", "FLR", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN",
    "DENSITY", "ST_FIX",
]


def _report_spec(cur, fy, weeks, rdcs=None, filters=None, src_table=None, session_id=None,
                 latest_saved=False, view=None, src_where=""):
    # Shared source of truth for the curated report: the ordered (expr, label) column
    # list + the FROM/WHERE/ORDER pieces. Consumed by _report_sql (view/xlsx/report,
    # aliased SELECT) and _report_csv_cols_sql (bcp CSV export).
    # src_table: read FROM this table instead of the live TARGET (used by the "D-Weekly
    #   Saved" feature, which points at the ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED snapshot).
    # session_id: when given, anchor the WHERE on A.SESSION_ID (a saved snapshot) instead
    #   of the live FY_WEEK scope; weeks (if any) further narrow within the session.
    # latest_saved: read from SAVED and restrict each week to its most-recent snapshot
    #   session (D-Report 'latest data per week from the snapshot').
    src = src_table or (SAVED if latest_saved else TARGET)
    # week start/end: prefer Store Calendar (STG_ST_CALENDAR), else DIM_CALENDER, else TRF_WEEK_CALENDAR.
    # STG_ST_CALENDAR is keyed by short FY (e.g. '2026-27') + fiscal week number (FY_FY_WK).
    if _obj_exists(cur, "STG_ST_CALENDAR"):
        cal = ("LEFT JOIN (SELECT FY, FY_FY_WK, MIN(FY_WK_ST_DT) AS WK_STRT, MAX(FY_WK_END_DT) AS WK_END "
               "FROM STG_ST_CALENDAR WITH(NOLOCK) GROUP BY FY, FY_FY_WK) B "
               "ON B.FY_FY_WK=A.FY_WEEK AND B.FY=CONCAT(LEFT(A.FY_YEAR,4),'-',RIGHT(A.FY_YEAR,2))")
        wk_strt, wk_end = "B.WK_STRT", "B.WK_END"
    elif _obj_exists(cur, "DIM_CALENDER"):
        cal = ("LEFT JOIN (SELECT FY_WEEK, FY_YEAR, MIN([DATE]) AS WK_STRT, MAX([DATE]) AS WK_END "
               "FROM DIM_CALENDER WITH(NOLOCK) GROUP BY FY_WEEK, FY_YEAR) B "
               "ON A.FY_WEEK=B.FY_WEEK AND A.FY_YEAR=B.FY_YEAR")
        wk_strt, wk_end = "B.WK_STRT", "B.WK_END"
    elif _obj_exists(cur, "TRF_WEEK_CALENDAR"):
        cal = ("LEFT JOIN (SELECT FY_WEEK, MIN(WK_ST_DT) AS WK_STRT, MAX(WK_END_DT) AS WK_END "
               "FROM TRF_WEEK_CALENDAR WITH(NOLOCK) GROUP BY FY_WEEK) B ON A.FY_WEEK=B.FY_WEEK")
        wk_strt, wk_end = "B.WK_STRT", "B.WK_END"
    else:
        cal, wk_strt, wk_end = "", "CAST(NULL AS DATE)", "CAST(NULL AS DATE)"

    # RDC link (ST_MASTER = Store Master) — RDC cols + the optional RDC filter.
    has_m = _obj_exists(cur, "ST_MASTER")
    m_join = "LEFT JOIN ST_MASTER M WITH(NOLOCK) ON A.ST_CD=M.ST_CD" if has_m else ""
    rdc_cd = "M.RDC_CD" if has_m else "CAST(NULL AS VARCHAR(50))"
    rdc_nm = "M.RDC_NM" if has_m else "CAST(NULL AS VARCHAR(100))"
    # Store CLUSTER (e.g. R3-01) — from Store Master (ST_MASTER); shown just before RDC_CD.
    cluster = "M.CLUSTER" if has_m else "CAST(NULL AS VARCHAR(50))"
    # STATUS / REF_ST_CD — from Store Master (ST_MASTER).
    e_join = ""
    if has_m:
        ref_st, status = "M.REF_ST_CD", "M.STATUS"
    else:
        ref_st, status = "CAST(NULL AS VARCHAR(50))", "CAST(NULL AS VARCHAR(50))"
    rdc_filter = (_rdc_clause(cur, rdcs) + build_grid_filter(filters, "A.")   # + optional State/Store/Category/hierarchy filters
                  + _cluster_clause(cur, (filters or {}).get("clusters"), "A."))   # + optional CLUSTER filter (ST_MASTER.CLUSTER)

    # ── Budget lookups: week-wise Sale & Display budget (wide WK_<n>_* tables) ──
    # Wide masters keyed by ST_CD + MAJ_CAT + FY, one column per week. This report can span
    # several weeks, so each row picks its own week's value via CASE A.FY_WEEK → WK_<week>_*.
    # Scoped to this report's FY (long + short form); missing table/row → 0 (runtime-guarded).
    #   Sale budget (ST_MAJ_CAT_WK_WISE_SALE_BUDGET):  WK_n_QTY → BGT SALE_BUDGET_QTY, WK_n_VALUE → BGT SALE_BUDGET_VAL
    #   Display budget (ST_MAJ_CAT_WK_WISE_DISP_BUDGET): WK_n_BGT_FIX → BGT FIX, WK_n_BGT_DISP_Q → BGT DISP-Q
    _fy_l = str(fy)
    _fy_s = f"{_fy_l[:4]}-{_fy_l[-2:]}" if re.match(r"^\d{4}-\d{4}$", _fy_l) else _fy_l
    _fy_in = f"'{_fy_l}','{_fy_s}'"
    def _wk_pick(alias, suffix):
        branches = " ".join(f"WHEN {w} THEN {alias}.WK_{w}_{suffix}" for w in range(1, 54))
        return f"ISNULL(CASE A.FY_WEEK {branches} END, 0)"
    # NOTE: the budget uploads can carry leading/trailing spaces in the key columns (the Display
    # budget currently does: FY=' 2026-27 ', ST_CD=' HM28 ', MAJ_CAT=' KI_PILLOW '), so the join
    # keys are LTRIM/RTRIM-normalised on the budget side (A is already clean). Without this the
    # padded keys never match the grid and every budget column comes through as 0.
    if _obj_exists(cur, "ST_MAJ_CAT_WK_WISE_SALE_BUDGET"):
        sb_join = ("LEFT JOIN ST_MAJ_CAT_WK_WISE_SALE_BUDGET SB WITH(NOLOCK) "
                   "ON LTRIM(RTRIM(SB.ST_CD))=A.ST_CD AND LTRIM(RTRIM(SB.MAJ_CAT))=A.MAJ_CAT "
                   f"AND LTRIM(RTRIM(SB.FY)) IN ({_fy_in})")
        bgt_sale_q, bgt_sale_v = _wk_pick("SB", "QTY"), _wk_pick("SB", "VALUE")
    else:
        sb_join, bgt_sale_q, bgt_sale_v = "", "0", "0"
    if _obj_exists(cur, "ST_MAJ_CAT_WK_WISE_DISP_BUDGET"):
        db_join = ("LEFT JOIN ST_MAJ_CAT_WK_WISE_DISP_BUDGET DB WITH(NOLOCK) "
                   "ON LTRIM(RTRIM(DB.ST_CD))=A.ST_CD AND LTRIM(RTRIM(DB.MAJ_CAT))=A.MAJ_CAT "
                   f"AND LTRIM(RTRIM(DB.FY)) IN ({_fy_in})")
        bgt_fix, bgt_disp_q = _wk_pick("DB", "BGT_FIX"), _wk_pick("DB", "BGT_DISP_Q")
    else:
        db_join, bgt_fix, bgt_disp_q = "", "0", "0"

    # ── Canonical ordered column spec (drives both the view and the export) ──
    # Each entry is (sql_expr over target alias A, display_label). {LY}/{CY} in a label are
    # replaced with the last-year / current-year short FY (e.g. 2025-26 / 2026-27).
    CY, LY = _fy_year_labels(fy)
    def z(c): return f"ISNULL(A.{c},0)"          # numeric → 0 when null
    def p(c): return f"A.{c}"                     # passthrough (text / already-safe numeric)
    # family block: LW/LW4/STW/LYSP_SSN/LYSP_WK share a 7-col shape; LYSP_MONTH adds STK_V & SALE_Q.
    def fam(P, RP, revlbl, full=False):
        rows = [(z(f"{P}_AVG_STK_Q"), f"{RP}_AVG_STK_Q")]
        if full:
            rows += [(z(f"{P}_AVG_STK_V"), f"{RP}_AVG_STK_V"), (z(f"{P}_AVG_SALE_Q"), f"{RP}_AVG_SALE_Q")]
        rows += [(z(f"{P}_AVG_SALE_V"), f"{RP}_AVG_SALE_V"),
                 (z(f"{P}_STK_BASE_FIX"), f"{RP}_STK_BASE_FIX"), (z(f"{P}_STR"), f"{RP}_STR"),
                 (z(f"{P}_ST_FLR_ACH_PCT"), f"{RP}_ST_FLR_ACH_PCT"),
                 (z(f"{P}_F_ST_FIX"), revlbl),
                 (z(f"{P}_AUTO_CONTRIBUTION_FIX"), f"{RP}_AUTO_CONTRIBUTION_FIX")]
        return rows

    # ── Gap-analysis helpers (AUTO = FINAL_FIX_ROUNDOFF; all gated on AUTO > 0) ──
    # Excel: FIX GAP = IF(AUTO>0, IFERROR(AUTO-other,0), 0)
    #        % GAP   = IF(AUTO>0, IFERROR(AUTO/other-1,0), 0)   (IFERROR → 0 when other=0)
    #        REMARKS = IF(OR(%GAP<-0.3, %GAP>0.3), "GAP REVIEW", "")
    _ffr = "ISNULL(A.FINAL_FIX_ROUNDOFF,0)"
    def _gap_fix(other):
        return f"CASE WHEN {_ffr}>0 THEN ISNULL(A.FINAL_FIX_ROUNDOFF - ({other}),0) ELSE 0 END"
    def _gap_pct(other):
        return f"CASE WHEN {_ffr}>0 THEN ISNULL(A.FINAL_FIX_ROUNDOFF/NULLIF(({other}),0) - 1,0) ELSE 0 END"
    def _gap_rem(pct):
        return f"CASE WHEN ({pct}) < -0.3 OR ({pct}) > 0.3 THEN 'GAP REVIEW' ELSE '' END"
    _model_pct = _gap_pct("A.FINAL_ST_MODEL_FIX")   # AUTO vs FINAL_ST_MODEL_FIX
    _bgt_pct   = _gap_pct(bgt_fix)                   # AUTO vs BGT FIX (week-wise display budget)
    _lysp_pct  = _gap_pct("A.LY_SSN_F_ST_FIX")       # AUTO vs LYSP_SSN_REVISED_FIX (= LY_SSN_F_ST_FIX)

    spec = [
        # ── identity / store keys ──
        (p("FY_YEAR"), "FY_YEAR"), (p("FY_WEEK"), "FY_WEEK"),
        (wk_strt, "WK_STRT"), (wk_end, "WK_END"),
        (p("ST_CD"), "ST_CD"), (p("ST_NM"), "ST_NM"),
        (cluster, "CLUSTER"),
        (rdc_cd, "RDC_CD"), (rdc_nm, "RDC_NM"),
        (ref_st, "REF_ST_CD"), (status, "STATUS"),
        ("ISNULL(A.FLR,'NA')", "FLR"),
        (p("SEG"), "SEG"), (p("DIV"), "DIV"), (p("SUB_DIV"), "SUB_DIV"),
        (p("MAJ_CAT"), "MAJ_CAT"), (p("SSN"), "SSN"),
        # ── fixture / national model ──
        (z("ST_FIX"), "ST_FIX"), (z("ST_AREA_SQ_FT"), "ST_AREA_SQ_FT"),
        (p("ST_FLR_FIX"), "ST_FLR_FIX"), (z("DENSITY"), "DENSITY"), (z("APF"), "APF"),
        (z("NAT_MIN"), "NAT_MIN"), (z("NAT_MAX"), "NAT_MAX"), (z("REV_MAX"), "REV_MAX"),
        (p("NAT_MODEL"), "NAT_MODEL"),
        (z("INI_ST_MODEL_FIX"), "INI_ST_MODEL_FIX"), (z("ST_MODEL_WITH_ROUNDOFF"), "ST_MODEL_WITH_ROUNDOFF"),
        (z("FINAL_ST_MODEL_FIX"), "FINAL_ST_MODEL_FIX"),
        # ── week-family blocks — 9 cols each (STK_Q, STK_V, SALE_Q, SALE_V, STK_BASE_FIX, STR, ST_FLR_ACH_PCT, REVISED_FIX, AUTO_CONTRIBUTION_FIX) ──
        *fam("LW",  "LW",  "LW_REVISED_FIX",  full=True),
        *fam("LW4", "LW4", "LW4_REVISED_FIX", full=True),
        *fam("STW", "STW", "STW_F_ST_FIX",    full=True),
        *fam("LY_SSN", "LYSP_SSN", "LYSP_SSN_REVISED_FIX", full=True),
        # LYSP_MONTH family hidden from view/export per request (source cols remain in the table).
        *fam("LYSP_WK", "LYSP_WK", "LYSP_WK_REVISED_FIX", full=True),
        # ── W/O CAP allocation set (fully-uncapped twins) — placed right after the families ──
        (z("MAX_FIX_WO_CAP"), "MAX_FIX W/O CAP"), (z("MIN_FIX_WO_CAP"), "MIN_FIX W/O CAP"),
        (z("BAL_FIX_WO_CAP"), "BAL_FIX W/O CAP"), (z("ST_FLR_BAL_WO_CAP"), "ST_FLR_BAL W/O CAP"),
        (z("ST_RMN_BAL_FIX_WO_CAP"), "ST_RMN_BAL_FIX W/O CAP"), (z("INI_FINAL_FIX_WO_CAP"), "INI_FINAL_FIX W/O CAP"),
        (z("FINAL_FIX_ROUNDOFF_WO_CAP"), "FINAL_FIX_ROUNDOFF W/O CAP"), (p("REF_REMARKS_WO_CAP"), "REF_REMARKS W/O CAP"),
        (z("DISPLAY_STK_WO_CAP"), "DISPLAY_STK W/O CAP"), (z("MIN_STR_WO_CAP"), "MIN_STR W/O CAP"),
        # ── balance / final fix ──
        (p("MAX_FIX"), "MAX_FIX"), (z("MIN_FIX"), "MIN_FIX"), (z("BAL_FIX"), "BAL_FIX"),
        (z("ST_FLR_BAL"), "ST_FLR_BAL"), (p("ST_RMN_BAL_FIX"), "ST_RMN_BAL_FIX"),
        (p("INI_FINAL_FIX"), "INI_FINAL_FIX"), (p("FINAL_FIX_ROUNDOFF"), "FINAL_FIX_ROUNDOFF"),
        (p("REF_REMARKS"), "REF_REMARKS"), (p("DISPLAY_STK"), "DISPLAY_STK"), (p("MIN_STR"), "MIN_STR"),
        # SALE_QTY_WEEK_TOTAL W/O CAP + SALE_QTY_PD W/O CAP — right after the capped MIN_STR (per request)
        (z("BGT_SALE_QTY_WO_CAP"), "SALE_QTY_WEEK_TOTAL W/O CAP"), (z("SALE_QTY_PD_WO_CAP"), "SALE_QTY_PD W/O CAP"),
        (p("BGT_SALE_QTY"), "SALE_QTY_WEEK_TOTAL"), (p("SALE_QTY_PD"), "SALE_QTY_PD"),
        # LYSP SSN AVG WK (last year)
        (z("LYSP_SSN_AVG_WK_SALE_Q"), "LYSP SSN AVG WK SALE-Q ({LY})"),
        (z("LYSP_SSN_AVG_WK_SALE_V"), "LYSP SSN AVG WK SALE-V ({LY})"),
        (z("LYSP_SSN_AVG_WK_GM_V"),   "LYSP SSN AVG WK GM-V ({LY})"),
        (z("LYSP_SSN_AVG_WK_GM_PCT"), "LYSP AVG WK GM% ({LY})"),
        (z("REV_LYSP_AVG_WK_SALE_Q"), "REV LYSP AVG WK SALE-Q ({LY})"),
        # ST YTD avg-week (LY / CY) + growth%
        (z("ST_YTD_AVG_WK_LY_SALE_Q"), "ST YTD AVG WK SALE-Q ({LY})"),
        (z("ST_YTD_AVG_WK_LY_SALE_V"), "ST YTD AVG WK SALE-V ({LY})"),
        (z("ST_YTD_AVG_WK_LY_GM_V"),   "ST YTD AVG WK GM-V ({LY})"),
        (z("ST_YTD_AVG_WK_LY_GM_PCT"), "ST YTD AVG WK GM% ({LY})"),
        (z("REV_ST_YTD_AVG_WK_LY_SALE_Q"), "REV ST YTD AVG WK SALE-Q ({LY})"),
        (z("ST_YTD_AVG_WK_CY_SALE_Q"), "ST YTD AVG WK SALE-Q ({CY})"),
        (z("ST_YTD_AVG_WK_CY_SALE_V"), "ST YTD AVG WK SALE-V ({CY})"),
        (z("ST_YTD_AVG_WK_CY_GM_V"),   "ST YTD AVG WK GM-V ({CY})"),
        (z("ST_YTD_AVG_WK_CY_GM_PCT"), "ST YTD AVG WK GM% ({CY})"),
        (z("REV_ST_YTD_AVG_WK_CY_SALE_Q"), "REV ST YTD AVG WK SALE-Q ({CY})"),
        (z("ST_YTD_AVG_WK_GR_PCT"), "ST YTD  AVG WK GR%"),
        # ST YTD MAJ-CAT avg-week (LY / CY) + growth%
        (z("ST_MAJ_YTD_AVG_WK_LY_SALE_Q"), "ST YTD MAJ-CAT WK AVG SALE -Q ({LY})"),
        (z("ST_MAJ_YTD_AVG_WK_LY_SALE_V"), "ST YTD MAJ-CAT WK AVG SALE -V ({LY})"),
        (z("ST_MAJ_YTD_AVG_WK_LY_GM_V"),   "ST YTD MAJ-CAT WK AVG GM-V ({LY})"),
        (z("ST_MAJ_YTD_AVG_WK_LY_GM_PCT"), "ST YTD MAJ-CAT WK AVG GM% ({LY})"),
        (z("REV_ST_MAJ_YTD_AVG_WK_LY_SALE_Q"), "REV ST YTD MAJ-CAT WK AVG SALE -Q ({LY})"),
        (z("ST_MAJ_YTD_AVG_WK_CY_SALE_Q"), "ST YTD MAJ-CAT WK AVG SALE-Q ({CY})"),
        (z("ST_MAJ_YTD_AVG_WK_CY_SALE_V"), "ST YTD MAJ-CAT WK AVG SALE-V ({CY})"),
        (z("ST_MAJ_YTD_AVG_WK_CY_GM_V"),   "ST YTD MAJ-CAT WK AVG GM-V ({CY})"),
        (z("ST_MAJ_YTD_AVG_WK_CY_GM_PCT"), "ST YTD MAJ-CAT WK AVG GM% ({CY})"),
        (z("REV_ST_MAJ_YTD_AVG_WK_CY_SALE_Q"), "REV ST YTD MAJ-CAT WK AVG SALE -Q ({CY})"),
        (z("ST_MAJ_YTD_AVG_WK_GR_PCT"), "YTD ST-MAJ-CAT WK AVG GR%"),
        # projected / final sale qty
        (z("REV_SALE_Q_BASE_ON_ST_GR"), "REV SALE-Q BASE ON ST GR%"),
        (z("REV_SALE_Q_BASE_ON_ST_MAJ_CAT"), "REV SALE-Q BASE ON ST-MAJ-CAT GR%"),
        (z("MIN_LYSP_WK_AVG_SALE_Q"), "MIN LYSP WK AVG SALE-Q (80%)"),
        (z("FINAL_SALE_Q"), "FINAL SALE -Q"),
        (z("FINAL_SALE_Q_WO_CAP"), "FINAL SALE -Q W/O CAP"),
        # budget — week-wise Sale (ST_MAJ_CAT_WK_WISE_SALE_BUDGET) & Display (ST_MAJ_CAT_WK_WISE_DISP_BUDGET)
        (bgt_sale_q, "BGT SALE_BUDGET_QTY"), (bgt_sale_v, "BGT SALE_BUDGET_VAL"),
        (bgt_fix, "BGT FIX"), (bgt_disp_q, "BGT DISP-Q"),
        # reference
        (z("REFERENCE_REVISED_FIX"), "REFERENCE_REVISED_FIX"),
        (z("REFERENCE_AUTO_CONTRIBUTION_FIX"), "REFERENCE_AUTO_CONTRIBUTION_FIX"),
        # ── gap analysis (AUTO vs MODEL / BGT / LYSP-SSN) ──
        (_gap_fix("A.FINAL_ST_MODEL_FIX"), "AUTO  VS MODEL FIX GAP"),
        (_model_pct, "AUTO  VS MODEL % GAP"),
        (_gap_rem(_model_pct), "MODEL GAP REMARKS"),
        (_gap_fix(bgt_fix), "AUTO  VS BGT FIX GAP"),
        (_bgt_pct, "AUTO  VS BGT % GAP"),
        (_gap_rem(_bgt_pct), "BGT GAP REMARKS"),
        (_gap_fix("A.LY_SSN_F_ST_FIX"), "AUTO  VS LYSP SSN WK FIX GAP"),
        (_lysp_pct, "AUTO  VS LYSP SSN WK % GAP"),
        (_gap_rem(_lysp_pct), "LYSP SSN WK GAP REMARKS"),
    ]

    _sub = lambda s: s.replace("{LY}", LY).replace("{CY}", CY)   # resolve FY-label tokens
    columns = [(expr, _sub(label)) for expr, label in spec]
    # Report-kind column filter: 'gap' → identity keys + the 9 gap cols only (keys first, in
    # _GAP_KEY_LABELS order, then the gap cols in spec order); 'plan' → everything EXCEPT the gap
    # cols; None → all columns (unchanged — used by every other caller, e.g. D-Weekly Saved).
    if view == "gap":
        keys = [c for lbl in _GAP_KEY_LABELS for c in columns if c[1] == lbl]
        gaps = [c for c in columns if c[1] in _GAP_LABELS]
        columns = keys + gaps
    elif view == "plan":
        columns = [c for c in columns if c[1] not in _GAP_LABELS]
    # latest_saved (no explicit session): source from a per-row dedup of SAVED so the report
    # shows only the newest snapshot of each row. Otherwise read the plain table `src A`.
    if latest_saved and not session_id:
        frm = (f"FROM {_saved_latest_src(fy, weeks, src_where=src_where)} A\n        {cal}\n        {sb_join}\n        {db_join}\n"
               f"        {e_join}\n        {m_join}")
    else:
        frm = (f"FROM {src} A WITH(NOLOCK)\n        {cal}\n        {sb_join}\n        {db_join}\n"
               f"        {e_join}\n        {m_join}")
    if session_id:
        sid = re.sub(r"[^A-Za-z0-9_\-]", "", str(session_id))[:60]
        wk_clause = (f" AND A.FY_WEEK IN ({','.join(str(int(w)) for w in weeks)})"
                     if weeks else "")
        where = (f"WHERE A.SESSION_ID='{sid}'{wk_clause} "
                 f"AND A.FY_YEAR='{fy}'{rdc_filter}")
    else:
        # For latest_saved the dedup subquery already scopes FY+weeks; the FY/week predicate
        # here is redundant-but-harmless and keeps the rdc/grid filters attached to A.
        where = (f"WHERE A.FY_WEEK IN ({','.join(str(int(w)) for w in weeks)}) "
                 f"AND A.FY_YEAR='{fy}'{rdc_filter}")
    return {"columns": columns, "rdc_cd": rdc_cd, "from": frm, "where": where,
            "order_tail": "A.FY_WEEK, A.ST_CD, A.MAJ_CAT"}


def _keep_columns(columns, keep):
    """Subset the curated (expr, label) list to `keep` — a list of DISPLAY LABELS chosen in the
    UI's export-column picker — preserving the spec order (never the caller's order, so the
    CSV column sequence stays predictable). An empty/None list, or one that matches nothing,
    returns the full set: a typo must never silently produce a column-less CSV."""
    if not keep:
        return columns
    want = {str(k).strip().upper() for k in keep if str(k).strip() != ""}
    if not want:
        return columns
    sel = [c for c in columns if str(c[1]).strip().upper() in want]
    return sel or columns


def _report_sql(cur, fy, weeks, rdcs=None, order_rdc_first=False, filters=None, top=None, extra_where="",
                src_table=None, session_id=None, offset=None, fetch=None, order_by=None,
                latest_saved=False, view=None, src_where="", cols_keep=None):
    """Curated report SELECT (view / xlsx / report-format export) — each column aliased to
    its display label. Column set & order come from the shared _report_spec.
    cols_keep: display labels to keep (export-column picker); None → every column. Only the
    SELECT list is trimmed — ORDER BY uses source expressions, so it can never break.
    RDC_CD is already a curated column, so the RDC splitter keys on it directly (no helper
    column). Ordering uses the qualified source expression rather than the bare alias so a
    matching output name can never make the ORDER BY ambiguous (SQL error 209).
    extra_where: extra ' AND ...' predicate folded into WHERE (before ORDER BY).
    src_table/session_id: point the SELECT at the D-Weekly Saved snapshot (see _report_spec).
    offset/fetch: OFFSET…FETCH paging (used by the saved detail grid)."""
    s = _report_spec(cur, fy, weeks, rdcs, filters, src_table=src_table, session_id=session_id,
                     latest_saved=latest_saved, view=view, src_where=src_where)
    select_items = [f"{expr} AS [{label.replace(']', ']]')}]"
                    for expr, label in _keep_columns(s["columns"], cols_keep)]
    # OFFSET…FETCH paging is mutually exclusive with TOP.
    paged = offset is not None and fetch is not None
    top_clause = "" if paged else (f"TOP {int(top)} " if top else "")
    rdc_order = f"{s['rdc_cd']}, " if order_rdc_first else ""
    page_tail = f"\n        OFFSET {int(offset)} ROWS FETCH NEXT {int(fetch)} ROWS ONLY" if paged else ""
    order_expr = order_by if order_by else f"{rdc_order}{s['order_tail']}"
    return f"""
        SELECT {top_clause}{", ".join(select_items)}
        {s['from']}
        {s['where']}{extra_where}
        ORDER BY {order_expr}{page_tail}"""


def _report_csv_cols_sql(cur, fy, weeks, rdcs=None, filters=None, latest_saved=False,
                         src_table=None, session_id=None, extra_where="", order_rdc_first=False, view=None,
                         src_where="", cols_keep=None):
    """Combined-CSV SELECT for native `bcp queryout`: every column emitted as a fully
    RFC-4180-quoted text field (commas / quotes / CR / LF made safe), so bcp joins them
    with a comma terminator into valid CSV with zero Python row conversion.
    src_table/session_id: point at the D-Weekly Saved snapshot (see _report_spec).
    extra_where: extra ' AND ...' predicate folded into WHERE (before ORDER BY).
    order_rdc_first: prepend RDC_CD to the ORDER BY so a flat dump can be split RDC-wise.
    Returns (sql, header_line)."""
    s = _report_spec(cur, fy, weeks, rdcs, filters, latest_saved=latest_saved,
                     src_table=src_table, session_id=session_id, view=view, src_where=src_where)
    def field(expr):
        # varchar(512) (NOT varchar(max)) — a sized type avoids per-cell LOB handling, which
        # is ~100× cheaper across 122 cols × ~250k rows. Report values are short (numbers,
        # codes, dates, store names) so 512 never truncates.
        inner = (f"REPLACE(REPLACE(REPLACE(ISNULL(CONVERT(varchar(512), {expr}), ''),"
                 f" '\"', '\"\"'), CHAR(13), ' '), CHAR(10), ' ')")
        return f"'\"' + {inner} + '\"'"
    # Header and SELECT must be built from the SAME (possibly trimmed) column list — bcp emits
    # values only, so a mismatch would silently mislabel every column.
    kept = _keep_columns(s["columns"], cols_keep)
    items = ", ".join(field(e) for e, _ in kept)
    rdc_order = f"{s['rdc_cd']}, " if order_rdc_first else ""
    sql = f"""
        SELECT {items}
        {s['from']}
        {s['where']}{extra_where}
        ORDER BY {rdc_order}{s['order_tail']}"""
    header = ",".join('"' + lbl.replace('"', '""') + '"' for _, lbl in kept)
    return sql, header


@router.post("/report-export")
def df_report_export(req: ReportReq):
    """Stream FY + selected week(s) as CSV in the USP_GET_WK_WISE_AUTO_DISPLAY_PLAN report format."""
    import re as _re
    wks = _weeks_of(req)
    if not req.fy or not wks:
        raise HTTPException(400, "fy and at least one week are required")
    if not _re.match(r"^\d{4}-\d{2,4}$", str(req.fy)):
        raise HTTPException(400, "bad fy")
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    try:
        sql = _report_sql(cur, req.fy, wks, req.rdcs, filters=req.filters, latest_saved=True, view=req.view)
        cur.execute(sql)
        cols = [c[0] for c in cur.description]
    except Exception as e:
        conn.close()
        raise HTTPException(502, f"report query failed: {e}")

    def generate():
        try:
            buf = io.StringIO(); writer = csv.writer(buf)
            writer.writerow(cols)
            yield buf.getvalue(); buf.seek(0); buf.truncate(0)
            while True:
                batch = cur.fetchmany(2000)
                if not batch:
                    break
                for r in batch:
                    writer.writerow(["" if v is None else v for v in r])
                yield buf.getvalue(); buf.seek(0); buf.truncate(0)
        finally:
            conn.close()

    wk_tag = f"WK{wks[0]}" if len(wks) == 1 else f"WK{wks[0]}-{wks[-1]}"
    filename = f"WK_WISE_AUTO_DISPLAY_PLAN_{req.fy}_{wk_tag}.csv"
    return StreamingResponse(generate(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{filename}"'})


# ── Background report export (job) — for large multi-week exports ─────────────
# The browser can't hold a 1-2 GB CSV in memory; instead we build the file
# server-side as a job, the UI polls /report-export-status, then downloads the
# ready file from /report-export-file (streamed straight from disk).
_EXPORT_JOBS: dict = {}            # job_id -> {state, rows, bytes, error, path, filename, started}
_EXPORT_DIR = os.path.join(tempfile.gettempdir(), "df_gandola_exports")
_EXPORT_TTL = 60 * 60             # keep finished files for 1 hour


def _ensure_export_dir():
    """(Re)create the export scratch dir. Windows temp cleanup (Storage Sense / Disk Cleanup)
    can delete it out from under a long-running server, after which every export dies with
    FileNotFoundError [Errno 2] until restart. Call this at each export entry point, not just
    once at import, so a transient temp sweep can't break exports."""
    os.makedirs(_EXPORT_DIR, exist_ok=True)
    return _EXPORT_DIR


_ensure_export_dir()


def _prune_export_jobs():
    """Drop finished jobs + their files once they age past the TTL (housekeeping)."""
    now = time.time()
    for jid, job in list(_EXPORT_JOBS.items()):
        if now - job.get("started", now) > _EXPORT_TTL:
            # Remove the primary file plus any multi-part xlsx workbooks.
            paths = [job.get("path")] + [p.get("path") for p in (job.get("parts") or [])]
            for pth in paths:
                try:
                    if pth and os.path.exists(pth):
                        os.remove(pth)
                except Exception:
                    pass
            _EXPORT_JOBS.pop(jid, None)


_EXPORT_BATCH = 100_000           # rows fetched/written per chunk (progress granularity)
_RDC_WEEK_MAX_ROWS = int(os.getenv("DF_RDC_WEEK_MAX_ROWS", "900000"))  # per-file row cap (< Excel's ~1.05M limit)


def _safe_name(s: str) -> str:
    """Filesystem/zip-safe token from an RDC code (keep alnum, dash, underscore)."""
    s = re.sub(r"[^A-Za-z0-9_\-]+", "_", str(s)).strip("_")
    return s or "NA"


def _try_remove(path):
    """Delete a file, ignoring any error (missing file, still-open handle, etc.)."""
    try:
        if path and os.path.exists(path):
            os.remove(path)
    except OSError:
        pass


# ── Native bcp export (combined CSV) — bypasses Python row conversion ─────────
def _bcp_exe():
    import shutil
    return (os.getenv("BCP_PATH") or shutil.which("bcp")
            or r"C:\Program Files\Microsoft SQL Server\Client SDK\ODBC\170\Tools\Binn\bcp.exe")


def _bcp_available():
    exe = _bcp_exe()
    return bool(exe) and os.path.exists(exe)


def _bcp_query_to_file(query, out_path):
    """`bcp <query> queryout out_path` in char/UTF-8 mode, comma field-terminator, CRLF rows.
    Returns rows copied; raises on non-zero exit so the caller can fall back to csv.writer.
    The query is passed as a single argv element, so quotes/brackets in it need no escaping."""
    import subprocess
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)  # temp dir may have been swept
    exe = _bcp_exe()
    server, database = os.getenv("DB_SERVER"), os.getenv("DB_DATABASE")
    user, pwd = os.getenv("DB_USER"), os.getenv("DB_PASSWORD")
    # Row terminator as explicit hex CRLF. NOTE: bcp's "\n" already expands to CRLF, so
    # passing "\r\n" produces "\r\r\n" (a blank line after every row → doubled rows). Hex
    # 0x0d0a is unambiguous.
    cmd = [exe, query, "queryout", out_path, "-c", "-C", "65001", "-t", ",", "-r", "0x0d0a",
           "-a", "32768",                       # larger network packets — steadier big pulls
           "-S", server, "-d", database]
    cmd += (["-U", user, "-P", pwd] if user else ["-T"])
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=3600)
    if r.returncode != 0:
        raise RuntimeError(f"bcp exit {r.returncode}: {(r.stdout or '')[-400:]} {(r.stderr or '')[-400:]}")
    m = re.search(r"(\d[\d,]*)\s+rows copied", r.stdout or "")
    return int(m.group(1).replace(",", "")) if m else -1


def _is_conn_drop(e):
    """True for a transient SQL Server connection reset (08S01 / 10054), worth retrying."""
    s = str(e)
    return "08S01" in s or "10054" in s or "Communication link failure" in s


def _combined_csv_via_bcp(job, cur, fy, weeks, rdcs, filters, view=None):
    """Build the combined single-CSV zip natively via bcp: prepend the display-label header
    (UTF-8 BOM for Excel), then stream the bcp data file into the zip member."""
    sql, header = _report_csv_cols_sql(cur, fy, weeks, rdcs, filters, latest_saved=True, view=view)
    tmp = job["path"] + ".bcpdata"
    rows = _bcp_query_to_file(sql, tmp)
    try:
        # compresslevel=1 — CSV compresses ~7× even at the fastest level; level 6 nearly
        # doubles the wall-clock for a marginally smaller file, not worth it for a data dump.
        with zipfile.ZipFile(job["path"], "w", zipfile.ZIP_DEFLATED, compresslevel=1) as zf:
            with zf.open(job["csv_name"], "w", force_zip64=True) as raw:
                raw.write(("﻿" + header + "\r\n").encode("utf-8"))
                with open(tmp, "rb") as fh:
                    for chunk in iter(lambda: fh.read(1 << 20), b""):
                        raw.write(chunk)
        job["rows"] = rows if rows and rows >= 0 else 0
        job["files"] = 1
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass


def _rdc_week_counts(cur, fy, weeks, rdcs, level="M:RDC_CD", filters=None):
    """Row count per (split-key, FY_WEEK) for the report's filter — used to pack whole weeks into
    ~capped files without splitting a week. Light COUNT over A ⋈ ST_MASTER/PRODUCT_MASTER (seeks on
    the FY_YEAR/FY_WEEK index). `level` ('<src>:<COL>') selects the split column: A.<COL> (plan),
    M.<COL> (ST_MASTER), or PM.<COL> (PRODUCT_MASTER). The top-bar RDC scope (rdcs) and the optional
    filters (incl. CLUSTER) still apply, so a filter enumerates only the matching parts. Returns
    {(key, week): count}; key is the trimmed level value, or 'UNMAPPED' when NULL/blank."""
    src, col = _parse_level(cur, level)
    has_m = _obj_exists(cur, "ST_MASTER")
    m_join = "LEFT JOIN ST_MASTER M WITH(NOLOCK) ON A.ST_CD=M.ST_CD" if has_m else ""
    pm_join = ""
    if src == "A":
        key_col = f"A.{col}"                                   # column lives on the plan table
    elif src == "M":
        key_col = f"M.{col}" if has_m else "CAST(NULL AS VARCHAR(50))"
    else:                                                     # PM → join PRODUCT_MASTER on MAJ_CAT
        has_pm = _obj_exists(cur, "PRODUCT_MASTER")
        pm_join = "LEFT JOIN PRODUCT_MASTER PM WITH(NOLOCK) ON A.MAJ_CAT=PM.MAJ_CAT" if has_pm else ""
        key_col = f"PM.{col}" if has_pm else "CAST(NULL AS VARCHAR(50))"
    rdc_filter = (_rdc_clause(cur, rdcs) + build_grid_filter(filters, "A.")
                  + _cluster_clause(cur, (filters or {}).get("clusters"), "A."))
    inlist = ",".join(str(int(w)) for w in weeks)
    # snapshot-only: count the per-row-latest snapshot (dedup source), then group by key/week.
    # Key trimmed (LTRIM/RTRIM) so it matches _level_clause and padded values collapse together.
    sql = (f"SELECT LTRIM(RTRIM({key_col})) AS SPLIT_KEY, A.FY_WEEK, COUNT(*) "
           f"FROM {_saved_latest_src(fy, weeks)} A {m_join} {pm_join} "
           f"WHERE A.FY_WEEK IN ({inlist}) AND A.FY_YEAR=?{rdc_filter} "
           f"GROUP BY LTRIM(RTRIM({key_col})), A.FY_WEEK")
    counts = {}
    for kv, wk, cnt in cur.execute(sql, (fy,)).fetchall():
        key = str(kv).strip() if kv is not None else ""
        if key == "":
            key = "UNMAPPED"
        counts[(key, int(wk))] = counts.get((key, int(wk)), 0) + int(cnt)
    return counts


def _pack_rdc_week_parts(counts, cap):
    """Greedily pack whole weeks per RDC into ~cap-sized files (never split a week).
    Returns part_map[(rdc_key, week)] -> member basename token (e.g. 'RDC001_WK13-16')."""
    per_rdc = {}
    for (key, wk) in counts:
        per_rdc.setdefault(key, []).append(wk)
    part_map = {}
    for key in sorted(per_rdc):
        part_weeks, part_rows = [], 0
        parts = []
        for wk in sorted(per_rdc[key]):
            cnt = counts[(key, wk)]
            if part_weeks and part_rows + cnt > cap:   # next week would overflow → new file
                parts.append(part_weeks); part_weeks, part_rows = [], 0
            part_weeks.append(wk); part_rows += cnt
        if part_weeks:
            parts.append(part_weeks)
        for pw in parts:
            lo, hi = pw[0], pw[-1]
            tag = f"WK{lo}" if lo == hi else f"WK{lo}-{hi}"
            token = f"{_safe_name(key)}_{tag}"
            for wk in pw:
                part_map[(key, wk)] = token
    return part_map


def _pack_rdc_week_parts_ordered(counts, cap):
    """Like _pack_rdc_week_parts, but consumes `counts` in its existing (SQL-sorted) iteration
    order and returns an ORDERED list of (member_token, total_rows). A flat bcp dump produced
    with the same ORDER BY (rdc, week) can then be split into these members by row count alone —
    no per-row parsing. Whole weeks per RDC, never split; a week that alone exceeds `cap` still
    gets its own member (matches _pack_rdc_week_parts)."""
    parts, cur_rdc, part_weeks, part_rows = [], None, [], 0
    def flush(key):
        nonlocal part_weeks, part_rows
        if part_weeks:
            lo, hi = part_weeks[0], part_weeks[-1]
            tag = f"WK{lo}" if lo == hi else f"WK{lo}-{hi}"
            parts.append((f"{_safe_name(key)}_{tag}", part_rows))
        part_weeks, part_rows = [], 0
    for (key, wk), cnt in counts.items():
        if key != cur_rdc:                         # RDC boundary → close current member
            flush(cur_rdc); cur_rdc = key
        elif part_weeks and part_rows + cnt > cap:  # next week would overflow → new member
            flush(key)
        part_weeks.append(wk); part_rows += cnt
    flush(cur_rdc)
    return parts


def _export_worker(job_id: str, fy: str, weeks: list, rdcs, split_mode: str = "", max_rows=None, filters=None, view=None):
    job = _EXPORT_JOBS[job_id]
    conn = None
    _ensure_export_dir()          # temp dir may have been swept since server start
    try:
        conn = pyodbc.connect(build_conn_str())
        cur = conn.cursor()
        mode = split_mode or ""
        cap = int(max_rows or _RDC_WEEK_MAX_ROWS)
        # 'rdc_week' packs whole weeks per RDC into ~cap-sized files — precompute the plan.
        part_map = None
        if mode == "rdc_week":
            part_map = _pack_rdc_week_parts(_rdc_week_counts(cur, fy, weeks, rdcs), cap)
        # Any split orders by RDC (+week) so each member's rows are contiguous — we can
        # write them to their own zip member in a single streaming pass (low memory).
        _split = mode in ("rdc", "rdc_week")
        # Combined single CSV → native `bcp queryout` (no Python row conversion). Retries a
        # transient connection drop, then falls back to the streaming csv.writer path below.
        if not _split and _bcp_available():
            for attempt in range(3):
                try:
                    _combined_csv_via_bcp(job, cur, fy, weeks, rdcs, filters, view=view)
                    job["bytes"] = os.path.getsize(job["path"])
                    job["state"] = "done"
                    logger.info("[df-gandola] export job %s done via bcp — %s rows, %.1f MB zip",
                                job_id, job["rows"], job["bytes"] / 1e6)
                    return
                except Exception as e:
                    if _is_conn_drop(e) and attempt < 2:
                        logger.warning("[df-gandola] bcp conn drop (attempt %d) — retrying", attempt + 1)
                        time.sleep(3)
                        continue
                    logger.warning("[df-gandola] bcp export failed (%s) — falling back to csv.writer", e)
                    break
        cur.execute(_report_sql(cur, fy, weeks, rdcs, order_rdc_first=_split, filters=filters, latest_saved=True, view=view))
        cols = [c[0] for c in cur.description]
        # Stream the CSV straight into a compressed .zip member — keeps disk + memory
        # low and shrinks a 1-2 GB CSV by ~10-20×. utf-8-sig so Excel reads it cleanly.
        with zipfile.ZipFile(job["path"], "w", zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
            if mode not in ("rdc", "rdc_week"):
                with zf.open(job["csv_name"], "w") as raw:
                    text = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
                    w = csv.writer(text)
                    w.writerow(cols)
                    while True:
                        batch = cur.fetchmany(_EXPORT_BATCH)
                        if not batch:
                            break
                        for r in batch:
                            w.writerow(["" if v is None else v for v in r])
                        job["rows"] += len(batch)
                    text.flush()
            else:
                # One member per RDC ('rdc') or per RDC-week-part ('rdc_week'). Rows are
                # ordered so each member's rows are contiguous — close the current member and
                # open the next whenever the target member name changes (only at week edges
                # for 'rdc_week', so a week is never split across files).
                base = job["base"]
                rdc_idx = cols.index("RDC_CD")
                wk_idx = cols.index("FY_WEEK") if mode == "rdc_week" else None
                cur_name, text, w, files = None, None, None, 0
                while True:
                    batch = cur.fetchmany(_EXPORT_BATCH)
                    if not batch:
                        break
                    for r in batch:
                        raw_key = r[rdc_idx]
                        key = str(raw_key) if raw_key not in (None, "") else "UNMAPPED"
                        if mode == "rdc_week":
                            token = part_map.get((key, int(r[wk_idx]))) or f"{_safe_name(key)}_MISC"
                            name = f"WK_WISE_AUTO_DISPLAY_PLAN_{fy}_{token}.csv"
                        else:
                            name = f"{base}_{_safe_name(key)}.csv"
                        if name != cur_name:
                            if text is not None:
                                text.flush(); text.close()   # finalize previous member
                            text = io.TextIOWrapper(zf.open(name, "w"), encoding="utf-8-sig", newline="")
                            w = csv.writer(text); w.writerow(cols)
                            cur_name, files = name, files + 1
                        w.writerow(["" if v is None else v for v in r])
                    job["rows"] += len(batch)
                if text is not None:
                    text.flush(); text.close()
                if files == 0:                                # no rows — emit a header-only file
                    with zf.open(f"{base}_EMPTY.csv", "w") as raw:
                        t = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
                        csv.writer(t).writerow(cols); t.flush()
                job["files"] = files
        job["bytes"] = os.path.getsize(job["path"])
        job["state"] = "done"
        logger.info("[df-gandola] export job %s done — %s rows, %s file(s), %.1f MB zip",
                    job_id, job["rows"], job.get("files", 1), job["bytes"] / 1e6)
    except Exception as e:
        job["state"] = "error"
        job["error"] = str(e)
        logger.exception("[df-gandola] export job %s failed", job_id)
    finally:
        if conn:
            conn.close()


# Excel per-sheet caps. We prefer to roll to a new sheet at a WEEK boundary once past the
# soft cap, so a single FY_WEEK is never split across Data1/Data2 (rows arrive week-ordered).
# The hard cap is a safety net: if one week alone would overflow Excel's 1,048,576-row limit
# (1 header + this many data rows) we split mid-week anyway to stay within Excel's cap.
_XLSX_SHEET_SOFT = 1_000_000
_XLSX_SHEET_HARD = 1_048_575
# Smaller than _EXPORT_BATCH: xlsxwriter is slower than csv, so tighter fetch cadence keeps
# the DB connection from lingering between fetches (avoids slow-consumer connection resets).
_XLSX_FETCH_BATCH = 20_000


def _xlsx_export_worker(job_id: str, fy: str, weeks: list, rdcs, split_mode: str = "", filters=None, view=None):
    """Build the report as .xlsx workbook(s) with Excel AutoFilter + a frozen header row so every
    column sorts/filters natively in Excel. Streams via XlsxWriter constant-memory mode (fast, low
    memory). Combined (split_mode='') → a SINGLE workbook, split further only if the row count would
    overflow Excel's 1M-row limit. 'rdc' → a SEPARATE workbook per RDC (rows are ordered RDC-first,
    so a new workbook starts whenever the RDC changes). Any single sheet that crosses the soft cap is
    rolled to a new workbook at a week boundary (so no FY_WEEK spans files), with _XLSX_SHEET_HARD as
    the hard-cap safety net. Part paths land in job['parts']; download names come from _xlsx_part_names.
    Retries a transient connection drop."""
    import xlsxwriter
    job = _EXPORT_JOBS[job_id]
    _ensure_export_dir()          # temp dir may have been swept since server start
    rdc_split = (split_mode or "") == "rdc"

    def _part_path(n):
        return os.path.join(_EXPORT_DIR, f"{job_id}_{n}.xlsx")

    def _build():
        # Clear any part files left by a prior failed attempt so a shorter retry can't leave orphans.
        for stale in glob.glob(_part_path("*")):
            try:
                os.remove(stale)
            except Exception:
                pass
        conn = pyodbc.connect(build_conn_str())
        try:
            cur = conn.cursor()
            cur.arraysize = 10000
            cur.execute(_report_sql(cur, fy, weeks, rdcs, order_rdc_first=True, filters=filters, latest_saved=True, view=view))
            cols = [c[0] for c in cur.description]
            ncol = len(cols)
            rdc_idx = cols.index("RDC_CD") if "RDC_CD" in cols else None
            wk_idx = cols.index("FY_WEEK") if "FY_WEEK" in cols else None
            prev_week = None    # week of the last row written (for the huge-RDC week-edge split)
            cur_rdc = None      # RDC key of the workbook currently open
            parts = []          # [{"idx", "path", "bytes", "rdc"}] — one separate workbook each
            wb = None; ws = None; rows_in_sheet = 0; total = 0

            # constant_memory flushes each row to disk as it's written (rows go top→bottom) —
            # far faster and lighter than building the whole workbook in memory.
            # use_zip64: the internal sheet XML for a full export can exceed the 4 GB zip limit.
            def _open_part(rdc_key):
                nonlocal wb, ws, rows_in_sheet
                path = _part_path(len(parts) + 1)
                wb = xlsxwriter.Workbook(path, {"constant_memory": True, "use_zip64": True})
                ws = wb.add_worksheet("Data")
                ws.freeze_panes(1, 0)           # keep the header row visible while scrolling
                ws.write_row(0, 0, cols)        # header row
                rows_in_sheet = 0
                parts.append({"idx": len(parts) + 1, "path": path, "bytes": 0, "rdc": rdc_key})

            def _close_part():
                ws.autofilter(0, 0, rows_in_sheet, ncol - 1)   # filter/sort dropdowns in Excel
                wb.close()
                parts[-1]["bytes"] = os.path.getsize(parts[-1]["path"])

            while True:
                batch = cur.fetchmany(_XLSX_FETCH_BATCH)
                if not batch:
                    break
                for r in batch:
                    raw_key = r[rdc_idx] if rdc_idx is not None else None
                    rdc_key = (str(raw_key) if raw_key not in (None, "") else "UNMAPPED") \
                        if rdc_idx is not None else ""
                    wk = r[wk_idx] if wk_idx is not None else None
                    at_week_boundary = (wk_idx is None) or (wk != prev_week)
                    # New workbook when: first row; ('rdc' layout only) the RDC changed;
                    # or a single sheet crosses the soft cap at a week edge / the hard cap.
                    need_new = (ws is None
                                or (rdc_split and rdc_idx is not None and rdc_key != cur_rdc)
                                or (rows_in_sheet >= _XLSX_SHEET_SOFT and at_week_boundary)
                                or rows_in_sheet >= _XLSX_SHEET_HARD)
                    if need_new:
                        if ws is not None:
                            _close_part()
                        # Combined layout tags parts with "" so _xlsx_part_names emits {base}.xlsx
                        # (a per-RDC name would falsely imply the file holds only that RDC's rows).
                        _open_part(rdc_key if rdc_split else "")
                        cur_rdc = rdc_key
                    ws.write_row(rows_in_sheet + 1, 0, ["" if v is None else v for v in r])
                    rows_in_sheet += 1
                    total += 1
                    prev_week = wk
                job["rows"] = total
            if ws is not None:
                _close_part()
            else:
                # No rows — emit a single header-only workbook so there's always a file to fetch.
                _open_part("EMPTY" if (rdc_split and rdc_idx is not None) else "")
                _close_part()
            job["parts"] = parts
            job["files"] = len(parts)
            job["bytes"] = sum(p["bytes"] for p in parts)
        finally:
            conn.close()

    try:
        for attempt in range(3):
            try:
                job["rows"] = 0
                _build()
                break
            except pyodbc.Error as e:
                if _is_conn_drop(e) and attempt < 2:
                    logger.warning("[df-gandola] xlsx conn drop (attempt %d) — retrying", attempt + 1)
                    time.sleep(3)
                    continue
                raise
        job["state"] = "done"
        logger.info("[df-gandola] xlsx export job %s done (xlsxwriter) — %s rows, %s file(s), %.1f MB",
                    job_id, job["rows"], job.get("files", 1), job["bytes"] / 1e6)
    except Exception as e:
        job["state"] = "error"
        job["error"] = str(e)
        logger.exception("[df-gandola] xlsx export job %s failed", job_id)


@router.post("/report-export-start")
def df_report_export_start(req: ReportReq):
    """Kick off a background CSV build (report format). Returns a job_id to poll."""
    wks = _weeks_of(req)
    if not req.fy or not wks:
        raise HTTPException(400, "fy and at least one week are required")
    if not re.match(r"^\d{4}-\d{2,4}$", str(req.fy)):
        raise HTTPException(400, "bad fy")
    _prune_export_jobs()
    job_id = uuid.uuid4().hex
    wk_tag = f"WK{wks[0]}" if len(wks) == 1 else f"WK{wks[0]}-{wks[-1]}"
    base = f"WK_WISE_AUTO_DISPLAY_PLAN_{req.fy}_{wk_tag}"
    fmt = (req.fmt or "csv").strip().lower()

    if fmt == "xlsx":
        # Excel: one .xlsx with AutoFilter + frozen header. Combined (default) = a single workbook,
        # split into more parts only if the row count exceeds Excel's 1M-row limit; 'rdc' layout =
        # one SEPARATE workbook per RDC.
        xmode = (req.split_mode or "").strip().lower()
        if xmode != "rdc":
            xmode = "rdc" if getattr(req, "split_rdc", False) else ""
        xlsx_name = f"{base}.xlsx"
        _EXPORT_JOBS[job_id] = {
            "state": "running", "rows": 0, "bytes": 0, "error": None,
            "path": os.path.join(_EXPORT_DIR, f"{job_id}.xlsx"),
            "filename": xlsx_name, "base": base, "started": time.time(),
        }
        threading.Thread(target=_xlsx_export_worker,
                         args=(job_id, req.fy, wks, req.rdcs, xmode, req.filters, req.view),
                         daemon=True).start()
        return {"job_id": job_id, "filename": xlsx_name, "weeks": wks}

    # CSV/zip. Export layout: explicit split_mode wins; else fall back to the legacy split_rdc flag.
    mode = (req.split_mode or "").strip().lower()
    if mode not in ("rdc", "rdc_week"):
        mode = "rdc" if getattr(req, "split_rdc", False) else ""
    zip_suffix = {"rdc": "_RDC_WISE", "rdc_week": "_WEEK_RDC_WISE"}.get(mode, "")
    zip_name = f"{base}{zip_suffix}.zip"
    _EXPORT_JOBS[job_id] = {
        "state": "running", "rows": 0, "bytes": 0, "error": None,
        "path": os.path.join(_EXPORT_DIR, f"{job_id}.zip"),
        "filename": zip_name, "csv_name": f"{base}.csv", "base": base, "started": time.time(),
    }
    threading.Thread(target=_export_worker,
                     args=(job_id, req.fy, wks, req.rdcs, mode, req.max_rows_per_file, req.filters, req.view),
                     daemon=True).start()
    return {"job_id": job_id, "filename": zip_name, "weeks": wks}


def _xlsx_part_names(base: str, parts: list) -> dict:
    """Map each part idx → download filename. One workbook per RDC → {base}_{RDC}.xlsx; if a
    single RDC was split further (too large for Excel), its files get _p1/_p2/… suffixes so
    they're obviously ordered. When RDC_CD is absent (rdc key ''), fall back to the plain
    {base}.xlsx / {base}_p{n}.xlsx form."""
    by_rdc = {}
    for p in parts:
        by_rdc.setdefault(p.get("rdc") or "", []).append(p["idx"])
    single = len(parts) == 1
    names = {}
    for rdc, idxs in by_rdc.items():
        for local, idx in enumerate(idxs, 1):
            if not rdc:
                names[idx] = f"{base}.xlsx" if single else f"{base}_p{idx}.xlsx"
            elif len(idxs) == 1:
                names[idx] = f"{base}_{_safe_name(rdc)}.xlsx"
            else:
                names[idx] = f"{base}_{_safe_name(rdc)}_p{local}.xlsx"
    return names


@router.get("/report-export-status")
def df_report_export_status(job_id: str):
    job = _EXPORT_JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "unknown or expired export job")
    resp = {"state": job["state"], "rows": job["rows"], "bytes": job["bytes"],
            "error": job["error"], "filename": job["filename"], "total": job.get("total")}
    # xlsx exports may produce several separate workbooks — expose them so the client can
    # auto-download each one-by-one (no single "Download file" click).
    parts = job.get("parts")
    if parts is not None:
        base = job.get("base") or os.path.splitext(job["filename"])[0]
        names = _xlsx_part_names(base, parts)
        resp["parts"] = [{"part": p["idx"], "bytes": p["bytes"],
                          "rdc": p.get("rdc") or None, "filename": names[p["idx"]]}
                         for p in parts]
    return resp


@router.get("/report-export-file")
def df_report_export_file(job_id: str, part: Optional[int] = None):
    job = _EXPORT_JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "unknown or expired export job")
    if job["state"] == "running":
        raise HTTPException(409, "export still building")
    if job["state"] == "error":
        raise HTTPException(502, f"export failed: {job.get('error')}")
    xlsx_media = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    # Multi-part xlsx: serve one workbook per request (?part=N, 1-based).
    parts = job.get("parts")
    if parts is not None:
        idx = int(part or 1)
        p = next((x for x in parts if x["idx"] == idx), None)
        if not p:
            raise HTTPException(404, f"unknown export part {idx}")
        if not os.path.exists(p["path"]):
            raise HTTPException(410, "export file no longer available — re-run the export")
        base = job.get("base") or os.path.splitext(job["filename"])[0]
        return FileResponse(p["path"], media_type=xlsx_media,
                            filename=_xlsx_part_names(base, parts)[idx])
    # Legacy single-file (csv zip) path.
    if not os.path.exists(job["path"]):
        raise HTTPException(410, "export file no longer available — re-run the export")
    name = str(job["filename"]).lower()
    media = (xlsx_media if name.endswith(".xlsx")
             else "text/csv" if name.endswith(".csv")
             else "application/zip")
    return FileResponse(job["path"], media_type=media, filename=job["filename"])


@router.get("/report-split-levels")
def df_report_split_levels():
    """Pickable split levels for the D-Report 'Level' dropdown: curated friendly levels first
    (only those whose column exists), then every char/varchar column of ST_MASTER (Store Master)
    and PRODUCT_MASTER. Each level key is '<src>:<COL>' (A=plan / M=ST_MASTER / PM=PRODUCT_MASTER)."""
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    try:
        st_cols = _table_text_cols(cur, "ST_MASTER")
        pm_cols = _table_text_cols(cur, "PRODUCT_MASTER")
    finally:
        conn.close()
    st_set, pm_set = {c.upper() for c in st_cols}, {c.upper() for c in pm_cols}
    def _exists(key):
        s, c = key.split(":", 1); c = c.upper()
        return (c in _PLAN_SPLIT_COLS) if s == "A" else (c in st_set) if s == "M" else (c in pm_set)
    friendly = [{"key": k, "label": lbl, "group": "Common"} for lbl, k in _FRIENDLY_LEVELS if _exists(k)]
    seen = {l["key"] for l in friendly}
    store = [{"key": f"M:{c}", "label": c, "group": "Store Master"} for c in st_cols if f"M:{c}" not in seen]
    prod  = [{"key": f"PM:{c}", "label": c, "group": "Product Master"} for c in pm_cols if f"PM:{c}" not in seen]
    return {"levels": friendly + store + prod, "default": "M:RDC_CD"}


# ── Progressive 'rdc_week' export — one fast query + CSV per (RDC, week-group) ──
# Instead of one big job that sorts all rows and builds a single zip, the client asks
# for the part PLAN, then pulls each part CSV on its own. Each part is a small, fast
# query (~cap rows) so the first file lands in seconds and downloads one-by-one.

@router.post("/report-export-plan")
def df_report_export_plan(req: ReportReq):
    """Return the ordered list of per-(RDC, week-group) parts for a 'rdc_week' export.
    Reuses the same packing the zip worker uses, so tokens/filenames match exactly."""
    wks = _weeks_of(req)
    if not req.fy or not wks:
        raise HTTPException(400, "fy and at least one week are required")
    if not re.match(r"^\d{4}-\d{2,4}$", str(req.fy)):
        raise HTTPException(400, "bad fy")
    cap = int(req.max_rows_per_file or _RDC_WEEK_MAX_ROWS)
    level = req.level or req.split_dim or "rdc"
    week_split = True if req.week_split is None else bool(req.week_split)
    # week_split OFF → one file per level-group with ALL selected weeks inside (use an unbounded cap
    # so every week of a group packs into a single member). ON → the usual ~cap-row week packing.
    eff_cap = cap if week_split else 10 ** 15
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    try:
        counts = _rdc_week_counts(cur, req.fy, wks, req.rdcs, level=level, filters=req.filters)
        part_map = _pack_rdc_week_parts(counts, eff_cap)
    finally:
        conn.close()
    # Invert part_map[(rdc_key, week)] -> token into one entry per token.
    by_token = {}
    for (rdc_key, wk), token in part_map.items():
        p = by_token.setdefault(token, {"token": token, "rdc": rdc_key, "weeks": [], "est_rows": 0})
        p["weeks"].append(wk)
        p["est_rows"] += counts.get((rdc_key, wk), 0)
    parts = sorted(by_token.values(), key=lambda p: (p["rdc"], min(p["weeks"])))
    for p in parts:
        p["weeks"].sort()
    return {"parts": parts, "total_rows": sum(counts.values()), "cap": cap}


@router.post("/report-export-part")
def df_report_export_part(req: ReportReq):
    """Stream a single part's CSV (report format) for the given RDC + week subset.
    Small enough (~cap rows) to build and download inline — no background job.
    Fast path: native `bcp queryout` to a temp file, then stream it (no Python row
    conversion — the same ~7× win the saved export uses). Falls back to a streaming
    csv.writer straight off the cursor if bcp is unavailable or fails."""
    wks = _weeks_of(req)
    if not req.fy or not wks:
        raise HTTPException(400, "fy and at least one week are required")
    if not re.match(r"^\d{4}-\d{2,4}$", str(req.fy)):
        raise HTTPException(400, "bad fy")
    rdc_key = (req.rdc or "").strip()   # the split key: the chosen level's value (RDC code, cluster, store, …)
    level = req.level or req.split_dim or "rdc"
    token = _safe_name(rdc_key or "ALL") + "_" + (f"WK{wks[0]}" if len(wks) == 1 else f"WK{wks[0]}-{wks[-1]}")
    filename = f"WK_WISE_AUTO_DISPLAY_PLAN_{req.fy}_{token}.csv"
    hdrs = {"Content-Disposition": f'attachment; filename="{filename}"'}
    is_unmapped = bool(rdc_key) and rdc_key.upper() == "UNMAPPED"
    part_rdcs, _part_extra, _part_srcw = _part_scope(level, rdc_key, is_unmapped, req.rdcs)

    # ── Fast path: bcp → temp file → stream the file (BOM + display-label header prepended) ──
    if _bcp_available():
        conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
        try:
            extra = _part_extra(cur)
            bsql, header = _report_csv_cols_sql(cur, req.fy, wks, part_rdcs, filters=req.filters,
                                                latest_saved=True, extra_where=extra, view=req.view,
                                                src_where=_part_srcw(cur), cols_keep=req.columns)
        finally:
            conn.close()
        _ensure_export_dir()      # temp dir may have been swept since server start
        fd = tempfile.NamedTemporaryFile(suffix=".csv", dir=_EXPORT_DIR, delete=False)
        tmp = fd.name; fd.close()
        try:
            _bcp_query_to_file(bsql, tmp)
        except Exception as e:
            _try_remove(tmp)
            logger.warning("[df-gandola] report part bcp failed (%s) — falling back to csv stream", e)
        else:
            def gen_file():
                try:
                    yield ("﻿" + header + "\r\n").encode("utf-8")   # UTF-8 BOM + header
                    with open(tmp, "rb") as fh:
                        for chunk in iter(lambda: fh.read(1 << 20), b""):
                            yield chunk
                finally:
                    _try_remove(tmp)
            return StreamingResponse(gen_file(), media_type="text/csv", headers=hdrs)

    # ── Fallback: streaming csv.writer straight from the cursor ──
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    try:
        extra = _part_extra(cur)
        sql = _report_sql(cur, req.fy, wks, part_rdcs, filters=req.filters,
                          extra_where=extra, latest_saved=True, view=req.view, src_where=_part_srcw(cur),
                          cols_keep=req.columns)
        cur.execute(sql)
        cols = [c[0] for c in cur.description]
    except Exception as e:
        conn.close()
        raise HTTPException(502, f"report query failed: {e}")

    def generate():
        try:
            buf = io.StringIO(); writer = csv.writer(buf)
            yield "﻿"                       # UTF-8 BOM so Excel opens it cleanly
            writer.writerow(cols)
            yield buf.getvalue(); buf.seek(0); buf.truncate(0)
            while True:
                batch = cur.fetchmany(2000)
                if not batch:
                    break
                for r in batch:
                    writer.writerow(["" if v is None else v for v in r])
                yield buf.getvalue(); buf.seek(0); buf.truncate(0)
        finally:
            conn.close()
    return StreamingResponse(generate(), media_type="text/csv", headers=hdrs)


@router.post("/report-export-xlsx-part")
def df_report_export_xlsx_part(req: ReportReq):
    """Build one part's .xlsx (report format) for the given RDC + week subset and return it.
    Small enough (~cap rows) to build inline — no background job. The client fires several of
    these in parallel (per-RDC-week-group) so each workbook downloads the moment it is ready.
    XLSX twin of /report-export-part; identical RDC/week SQL selection, XlsxWriter output."""
    import xlsxwriter
    wks = _weeks_of(req)
    if not req.fy or not wks:
        raise HTTPException(400, "fy and at least one week are required")
    if not re.match(r"^\d{4}-\d{2,4}$", str(req.fy)):
        raise HTTPException(400, "bad fy")
    rdc_key = (req.rdc or "").strip()   # split key: the chosen level's value (RDC code, cluster, store, …)
    level = req.level or req.split_dim or "rdc"
    is_unmapped = bool(rdc_key) and rdc_key.upper() == "UNMAPPED"
    part_rdcs, _part_extra, _part_srcw = _part_scope(level, rdc_key, is_unmapped, req.rdcs)
    tmp_path = None
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    cur.arraysize = 10000
    try:
        sql = _report_sql(cur, req.fy, wks, part_rdcs, filters=req.filters,
                          extra_where=_part_extra(cur), latest_saved=True, view=req.view,
                          src_where=_part_srcw(cur), cols_keep=req.columns)
        cur.execute(sql)
        cols = [c[0] for c in cur.description]
        ncol = len(cols)

        # Build to a temp file; constant_memory streams each row to disk as it's written.
        _ensure_export_dir()      # temp dir may have been swept since server start
        fd = tempfile.NamedTemporaryFile(suffix=".xlsx", dir=_EXPORT_DIR, delete=False)
        tmp_path = fd.name; fd.close()
        wb = xlsxwriter.Workbook(tmp_path, {"constant_memory": True, "use_zip64": True})
        ws = None; rows_in_sheet = 0; sheet_no = 0

        def _new_sheet():
            nonlocal ws, rows_in_sheet, sheet_no
            if ws is not None:
                ws.autofilter(0, 0, rows_in_sheet, ncol - 1)   # finalize the previous sheet
            sheet_no += 1
            ws = wb.add_worksheet("Data" if sheet_no == 1 else f"Data{sheet_no}")
            ws.freeze_panes(1, 0)           # keep the header row visible while scrolling
            ws.write_row(0, 0, cols)        # header row
            rows_in_sheet = 0

        _new_sheet()
        while True:
            batch = cur.fetchmany(_XLSX_FETCH_BATCH)
            if not batch:
                break
            for r in batch:
                # A part is one RDC's week-group (~cap rows) → fits one sheet. Roll to Data2…
                # only in the rare case a single week alone exceeds Excel's row limit.
                if rows_in_sheet >= _XLSX_SHEET_HARD:
                    _new_sheet()
                ws.write_row(rows_in_sheet + 1, 0, ["" if v is None else v for v in r])
                rows_in_sheet += 1
        ws.autofilter(0, 0, rows_in_sheet, ncol - 1)
        wb.close()
    except Exception as e:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except Exception:
                pass
        raise HTTPException(502, f"report xlsx part failed: {e}")
    finally:
        conn.close()

    token = _safe_name(rdc_key or "ALL") + "_" + (f"WK{wks[0]}" if len(wks) == 1 else f"WK{wks[0]}-{wks[-1]}")
    filename = f"WK_WISE_AUTO_DISPLAY_PLAN_{req.fy}_{token}.xlsx"
    xlsx_media = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    # BackgroundTask deletes the temp workbook once the response has been fully sent.
    return FileResponse(tmp_path, media_type=xlsx_media, filename=filename,
                        background=BackgroundTask(os.remove, tmp_path))


# ══════════════════════════════════════════════════════════════════════════════
# D-Weekly Saved — read / aggregate / custom / pivot / export over saved snapshots
# Detail rows reuse the exact curated report SELECT (_report_sql) pointed at the SAVED
# snapshot so columns match D-Report 1:1. Aggregations/custom/pivot operate on the raw
# snapshot columns (clean identifiers) for speed and injection safety.
# ══════════════════════════════════════════════════════════════════════════════

# Raw SAVED columns allowed as grouping dimensions / detail filters (clean identifiers).
_SAVED_DIMS = {
    "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "ST_CD", "ST_NM",
    "SSN", "NAT_MODEL", "FLR", "FY_WEEK", "FY_YEAR",
}
# Raw SAVED numeric columns allowed as summable metrics.
_SAVED_METRICS = {
    "ST_FIX", "ST_AREA_SQ_FT", "APF", "DENSITY", "NAT_MIN", "NAT_MAX", "REV_MAX",
    "INI_ST_MODEL_FIX", "ST_MODEL_WITH_ROUNDOFF", "FINAL_ST_MODEL_FIX",
    "MAX_FIX", "MIN_FIX", "BAL_FIX", "ST_FLR_BAL", "ST_RMN_BAL_FIX", "INI_FINAL_FIX",
    "FINAL_FIX_ROUNDOFF", "DISPLAY_STK", "MIN_STR",
    "BGT_SALE_QTY", "SALE_QTY_PD", "FINAL_SALE_Q",
    "FINAL_FIX_ROUNDOFF_WO_CAP", "DISPLAY_STK_WO_CAP", "MIN_STR_WO_CAP",
    "BGT_SALE_QTY_WO_CAP", "SALE_QTY_PD_WO_CAP", "FINAL_SALE_Q_WO_CAP",
    "LYSP_SSN_AVG_WK_SALE_Q", "LYSP_SSN_AVG_WK_SALE_V",
    "REV_SALE_Q_BASE_ON_ST_GR", "REV_SALE_Q_BASE_ON_ST_MAJ_CAT", "MIN_LYSP_WK_AVG_SALE_Q",
}
# Group-by → raw SAVED column(s) surfaced in the By-Seg / By-Store aggregation trees.
_AGG_GROUPCOLS = {
    "seg": ["SEG"], "div": ["DIV"], "subdiv": ["SUB_DIV"], "majcat": ["MAJ_CAT"],
    "store": ["ST_CD", "ST_NM"], "storelevel": ["ST_CD", "ST_NM"], "storesum": ["ST_CD", "ST_NM"],
}
# Drill-down equality filter keys → raw SAVED columns.
_AGG_FILTER_COLS = {"seg": "SEG", "div": "DIV", "sub_div": "SUB_DIV",
                    "maj_cat": "MAJ_CAT", "st_cd": "ST_CD"}


def _sid(v):
    """Sanitize a session id (only [A-Za-z0-9_-], max 60)."""
    return re.sub(r"[^A-Za-z0-9_\-]", "", str(v or ""))[:60]


def _q(v):
    """SQL string literal (single-quote escaped)."""
    return "'" + str(v).replace("'", "''") + "'"


def _wk_clause(weeks, alias="A."):
    ws = [int(w) for w in (weeks or []) if str(w).strip() != ""]
    return f" AND {alias}FY_WEEK IN ({','.join(str(w) for w in ws)})" if ws else ""


def _drill_clause(params, alias="A."):
    """AND-combined equality filters from a drill-down (seg/div/sub_div/maj_cat/st_cd)."""
    parts = []
    for key, col in _AGG_FILTER_COLS.items():
        val = (params or {}).get(key)
        if val not in (None, ""):
            parts.append(f"{alias}{col}={_q(val)}")
    return (" AND " + " AND ".join(parts)) if parts else ""


class SavedLogDeleteReq(BaseModel):
    ids: list


class SavedResultReq(BaseModel):
    session_id: str
    fy: str
    weeks: Optional[list] = None
    page: int = 1
    limit: int = 500
    sort_col: Optional[str] = None
    sort_dir: Optional[str] = "asc"
    col_filters: Optional[dict] = None    # {RAW_COL: [values]} on dimension columns
    filters: Optional[dict] = None        # optional hierarchy/store/state filters
    rdcs: Optional[list] = None


class SavedAggReq(BaseModel):
    session_id: str
    fy: str
    weeks: Optional[list] = None
    group_by: str = "seg"
    seg: Optional[str] = None
    div: Optional[str] = None
    sub_div: Optional[str] = None
    maj_cat: Optional[str] = None
    st_cd: Optional[str] = None


class SavedCustomReq(BaseModel):
    session_id: str
    fy: str
    weeks: Optional[list] = None
    group_cols: str = "SEG"               # CSV of _SAVED_DIMS
    metric_cols: Optional[str] = None     # CSV of _SAVED_METRICS


class SavedColValuesReq(BaseModel):
    session_id: str
    fy: str
    weeks: Optional[list] = None
    col: str


@router.get("/saved-log")
def df_saved_log():
    """List saved D-Weekly sessions (newest first)."""
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    try:
        _ensure_saved_tables(cur)
        cur.execute(f"""
            SELECT ID, SESSION_ID, FY, WEEKS, FILTER_JSON, ROW_COUNT, DURATION_MS,
                   SAVED_BY, SAVED_AT, GEN_START, GEN_END, RUN_KIND, STATUS
            FROM dbo.{SAVE_LOG} WITH (NOLOCK)
            ORDER BY SAVED_AT DESC, ID DESC""")
        cols = [c[0] for c in cur.description]
        out = [dict(zip(cols, r)) for r in cur.fetchall()]
    finally:
        conn.close()
    for row in out:                      # datetimes → ISO for JSON
        for k in ("SAVED_AT", "GEN_START", "GEN_END"):
            if isinstance(row.get(k), datetime):
                row[k] = row[k].isoformat()
    return out


@router.post("/saved-delete")
def df_saved_delete(req: SavedLogDeleteReq):
    """Delete saved sessions (log rows + their snapshot rows) by save-log ID."""
    ids = [int(i) for i in (req.ids or []) if str(i).strip().lstrip("-").isdigit()][:200]
    if not ids:
        raise HTTPException(400, "no ids")
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    try:
        _ensure_saved_tables(cur)
        inlist = ",".join(str(i) for i in ids)
        cur.execute(f"SELECT SESSION_ID FROM dbo.{SAVE_LOG} WHERE ID IN ({inlist})")
        sessions = [r[0] for r in cur.fetchall()]
        deleted = 0
        for sess in sessions:
            cur.execute(f"DELETE FROM dbo.{SAVED} WHERE SESSION_ID=?", (sess,))
            deleted += cur.rowcount
        cur.execute(f"DELETE FROM dbo.{SAVE_LOG} WHERE ID IN ({inlist})")
        conn.commit()
    finally:
        conn.close()
    return {"ok": True, "sessions": len(sessions), "rows_deleted": deleted}


@router.post("/saved-result")
def df_saved_result(req: SavedResultReq):
    """Paged detail grid for one saved session — the full curated report column set."""
    sid = _sid(req.session_id)
    if not sid or not req.fy:
        raise HTTPException(400, "session_id and fy are required")
    page = max(1, int(req.page or 1))
    limit = max(1, min(int(req.limit or 500), 2000))
    offset = (page - 1) * limit
    extra = ""                            # column filters (raw dimension columns only)
    for col, vals in (req.col_filters or {}).items():
        c = str(col).upper()
        if c in _SAVED_DIMS and isinstance(vals, list) and vals:
            extra += " AND A." + c + " IN (" + ",".join(_q(v) for v in vals) + ")"
    order_by = None                       # sort override
    sc = str(req.sort_col or "").upper()
    if sc in _SAVED_DIMS or sc in _SAVED_METRICS:
        d = "DESC" if str(req.sort_dir or "asc").lower() == "desc" else "ASC"
        order_by = f"A.{sc} {d}, A.FY_WEEK, A.ST_CD, A.MAJ_CAT"
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    try:
        sql = _report_sql(cur, req.fy, req.weeks, req.rdcs, filters=req.filters,
                          src_table=SAVED, session_id=sid, offset=offset, fetch=limit,
                          extra_where=extra, order_by=order_by)
        cur.execute(sql)
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        rdc = _rdc_clause(cur, req.rdcs) + build_grid_filter(req.filters, "A.")
        where = (f"WHERE A.SESSION_ID={_q(sid)}{_wk_clause(req.weeks)} "
                 f"AND A.FY_YEAR={_q(req.fy)}{rdc}{extra}")
        total = cur.execute(f"SELECT COUNT(*) FROM dbo.{SAVED} A WITH (NOLOCK) {where}").fetchone()[0]
    finally:
        conn.close()
    return {"columns": cols, "rows": rows, "total": total, "page": page, "shown": len(rows)}


@router.post("/saved-col-values")
def df_saved_col_values(req: SavedColValuesReq):
    """Distinct values of a dimension column for the detail-grid filter dropdown."""
    sid = _sid(req.session_id)
    col = str(req.col or "").upper()
    if not sid or col not in _SAVED_DIMS:
        raise HTTPException(400, "bad session_id or col")
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    try:
        cur.execute(f"""SELECT DISTINCT A.{col} FROM dbo.{SAVED} A WITH (NOLOCK)
            WHERE A.SESSION_ID={_q(sid)}{_wk_clause(req.weeks)} AND A.{col} IS NOT NULL
            ORDER BY A.{col}""")
        vals = [r[0] for r in cur.fetchall()]
    finally:
        conn.close()
    return vals


@router.post("/saved-agg")
def df_saved_agg(req: SavedAggReq):
    """Tree aggregation over a saved session — SEG → DIV → SUB_DIV → MAJ_CAT → Store."""
    sid = _sid(req.session_id)
    gb = str(req.group_by or "seg").lower()
    if not sid or gb not in _AGG_GROUPCOLS:
        raise HTTPException(400, "bad session_id or group_by")
    gcols = _AGG_GROUPCOLS[gb]
    drill = _drill_clause({"seg": req.seg, "div": req.div, "sub_div": req.sub_div,
                           "maj_cat": req.maj_cat, "st_cd": req.st_cd})
    sel = ", ".join(f"A.{c}" for c in gcols)
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    try:
        cur.execute(f"""
            SELECT {sel},
                   SUM(ISNULL(A.FINAL_ST_MODEL_FIX,0)) AS FIX_SUM,
                   SUM(ISNULL(A.DISPLAY_STK,0))        AS DISP_SUM,
                   SUM(ISNULL(A.BGT_SALE_QTY,0))       AS BGTQ_SUM,
                   SUM(ISNULL(A.SALE_QTY_PD,0))        AS SALEQ_SUM,
                   SUM(ISNULL(A.FINAL_SALE_Q,0))       AS FINALQ_SUM,
                   COUNT(DISTINCT A.ST_CD)             AS STORE_COUNT,
                   COUNT(DISTINCT A.MAJ_CAT)           AS CAT_COUNT
            FROM dbo.{SAVED} A WITH (NOLOCK)
            WHERE A.SESSION_ID={_q(sid)}{_wk_clause(req.weeks)}{drill}
            GROUP BY {sel}
            ORDER BY FIX_SUM DESC""")
        cols = [c[0] for c in cur.description]
        out = [dict(zip(cols, r)) for r in cur.fetchall()]
    finally:
        conn.close()
    return out


def _custom_query(cur, sid, fy, weeks, group_cols, metric_cols):
    """Shared builder for /saved-custom + its export. Returns (cols, rows, gcols, mcols)."""
    gcols = [c.strip().upper() for c in (group_cols or "").split(",") if c.strip().upper() in _SAVED_DIMS]
    mcols = [c.strip().upper() for c in (metric_cols or "").split(",") if c.strip().upper() in _SAVED_METRICS]
    if not gcols:
        gcols = ["SEG"]
    gsel = ", ".join(f"A.{c}" for c in gcols)
    msel = "".join(f", SUM(ISNULL(A.{m},0)) AS {m}" for m in mcols)
    cur.execute(f"""
        SELECT {gsel}, COUNT(*) AS ROW_COUNT{msel}
        FROM dbo.{SAVED} A WITH (NOLOCK)
        WHERE A.SESSION_ID={_q(sid)}{_wk_clause(weeks)} AND A.FY_YEAR={_q(fy)}
        GROUP BY {gsel}
        ORDER BY {gsel}""")
    cols = [c[0] for c in cur.description]
    rows = [list(r) for r in cur.fetchall()]
    return cols, rows, gcols, mcols


@router.post("/saved-custom")
def df_saved_custom(req: SavedCustomReq):
    """Dynamic group-by + metric aggregation (drives both the Custom and Pivot views)."""
    sid = _sid(req.session_id)
    if not sid or not req.fy:
        raise HTTPException(400, "session_id and fy are required")
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    try:
        cols, rows, _g, _m = _custom_query(cur, sid, req.fy, req.weeks, req.group_cols, req.metric_cols)
    finally:
        conn.close()
    return [dict(zip(cols, r)) for r in rows]


def _saved_rdc_week_counts(cur, fy, weeks, sid, rdcs, filters, extra):
    """Per-(RDC_CD, FY_WEEK) row counts for ONE saved session (+ the same RDC / hierarchy /
    column filters the export applies). Used to (a) decide whether the export overflows Excel
    and (b) pack whole weeks per RDC into <=cap-sized files. Returns {(rdc_key, week): count};
    rdc_key = str(RDC_CD) or 'UNMAPPED'."""
    has_m = _obj_exists(cur, "ST_MASTER")
    m_join = "LEFT JOIN ST_MASTER M WITH(NOLOCK) ON A.ST_CD=M.ST_CD" if has_m else ""
    rdc_cd = "M.RDC_CD" if has_m else "CAST(NULL AS VARCHAR(50))"
    rdc_filter = _rdc_clause(cur, rdcs) + build_grid_filter(filters, "A.")
    # ORDER BY rdc_cd, FY_WEEK so the returned (insertion-ordered) dict matches the row order
    # of the RDC-wise export SELECT — lets the bcp fast path split a flat dump by row count.
    sql = (f"SELECT {rdc_cd} AS RDC_CD, A.FY_WEEK, COUNT(*) "
           f"FROM dbo.{SAVED} A WITH(NOLOCK) {m_join} "
           f"WHERE A.SESSION_ID={_q(sid)}{_wk_clause(weeks)} AND A.FY_YEAR={_q(fy)}"
           f"{rdc_filter}{extra} "
           f"GROUP BY {rdc_cd}, A.FY_WEEK "
           f"ORDER BY {rdc_cd}, A.FY_WEEK")
    counts = {}
    for rdc, wk, cnt in cur.execute(sql).fetchall():
        key = str(rdc) if rdc not in (None, "") else "UNMAPPED"
        counts[(key, int(wk))] = int(cnt)
    return counts


class _ExportCancelled(Exception):
    """Raised inside a saved-export write loop when the job was cancelled by the user."""


def _write_saved_export(cur, path, fy, weeks, sid, rdcs, filters, extra, counts,
                        on_progress=None, should_cancel=None):
    """Write ONE saved session to `path`: a single CSV when <=cap rows, else an RDC-wise ZIP
    (whole weeks per RDC packed into <=cap-row members — a week is never split across files, so
    no member overflows Excel's ~1.05M-row sheet). Rows stream in RDC_CD → FY_WEEK order so each
    member's rows are contiguous. Calls on_progress(n_rows) after each batch (for job progress).
    Returns (download_filename, files_written, is_zip). Single source of truth for the split,
    shared by the sync endpoint and the background job worker."""
    _ensure_export_dir()          # temp dir may have been swept since server start
    base = f"DWeeklySaved_{fy}_{sid}"
    if sum(counts.values()) > _RDC_WEEK_MAX_ROWS:
        # Fast path: native `bcp queryout` the whole RDC-ordered result to one flat file, then
        # split it into zip members by ROW COUNT. Safe because every field has its CR/LF stripped
        # (so 1 line == 1 row) and the count query shares ORDER BY rdc,week with this dump — so
        # cumulative part counts line up with byte/line offsets. No Python row conversion at all.
        if _bcp_available():
            tmp = path + ".bcpdata"
            try:
                parts = _pack_rdc_week_parts_ordered(counts, _RDC_WEEK_MAX_ROWS)
                bsql, header = _report_csv_cols_sql(cur, fy, weeks, rdcs, filters=filters,
                                                    src_table=SAVED, session_id=sid,
                                                    extra_where=extra, order_rdc_first=True)
                _bcp_query_to_file(bsql, tmp)
                hdr_bytes = ("﻿" + header + "\r\n").encode("utf-8")   # BOM + display-label header
                files = 0
                with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as zf, \
                     open(tmp, "rb") as fh:
                    for token, nrows in parts:
                        with zf.open(f"{base}_{token}.csv", "w", force_zip64=True) as raw:
                            raw.write(hdr_bytes)
                            written = 0
                            while written < nrows:
                                line = fh.readline()   # 1 row (bcp row terminator = CRLF)
                                if not line:
                                    break
                                raw.write(line)
                                written += 1
                        files += 1
                        if on_progress:
                            on_progress(written)
                        if should_cancel and should_cancel():
                            raise _ExportCancelled()
                    if files == 0:                     # no rows → header-only file
                        with zf.open(f"{base}_EMPTY.csv", "w") as raw:
                            raw.write(hdr_bytes)
                _try_remove(tmp)
                return f"{base}_RDC_WISE.zip", files, True
            except _ExportCancelled:
                _try_remove(tmp); _try_remove(path); raise
            except Exception as e:
                _try_remove(tmp)
                logger.warning("[df-gandola] saved bcp zip export failed (%s) — falling back to csv.writer", e)
        part_map = _pack_rdc_week_parts(counts, _RDC_WEEK_MAX_ROWS)
        cur.execute(_report_sql(cur, fy, weeks, rdcs, order_rdc_first=True, filters=filters,
                                src_table=SAVED, session_id=sid, extra_where=extra))
        cols = [c[0] for c in cur.description]
        rdc_idx = cols.index("RDC_CD")
        wk_idx = cols.index("FY_WEEK")
        files = 0
        with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
            cur_name, text, w = None, None, None
            while True:
                batch = cur.fetchmany(_EXPORT_BATCH)
                if not batch:
                    break
                for r in batch:
                    raw_key = r[rdc_idx]
                    key = str(raw_key) if raw_key not in (None, "") else "UNMAPPED"
                    token = part_map.get((key, int(r[wk_idx]))) or f"{_safe_name(key)}_MISC"
                    name = f"{base}_{token}.csv"
                    if name != cur_name:
                        if text is not None:
                            text.flush(); text.close()
                        text = io.TextIOWrapper(zf.open(name, "w", force_zip64=True),
                                                encoding="utf-8-sig", newline="")
                        w = csv.writer(text); w.writerow(cols)
                        cur_name, files = name, files + 1
                    w.writerow(["" if v is None else v for v in r])
                if on_progress:
                    on_progress(len(batch))
                if should_cancel and should_cancel():
                    raise _ExportCancelled()
            if text is not None:
                text.flush(); text.close()
            if files == 0:                     # no rows → emit a header-only file
                with zf.open(f"{base}_EMPTY.csv", "w") as raw:
                    t = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
                    csv.writer(t).writerow(cols); t.flush()
        return f"{base}_RDC_WISE.zip", files, True
    # <=cap → a single plain CSV (utf-8-sig so Excel opens it cleanly).
    # Fast path: native `bcp queryout` skips all Python row conversion (~100× cheaper across
    # 122 cols × ~250k rows) — the same path the live report uses. On any bcp failure fall back
    # to the streaming csv.writer loop below.
    if _bcp_available():
        try:
            bsql, header = _report_csv_cols_sql(cur, fy, weeks, rdcs, filters=filters,
                                                src_table=SAVED, session_id=sid, extra_where=extra)
            tmp = path + ".bcpdata"
            rows = _bcp_query_to_file(bsql, tmp)
            try:
                with open(path, "wb") as out:
                    out.write(("﻿" + header + "\r\n").encode("utf-8"))   # BOM + header
                    with open(tmp, "rb") as fh:
                        for chunk in iter(lambda: fh.read(1 << 20), b""):
                            out.write(chunk)
            finally:
                _try_remove(tmp)
            if on_progress and rows and rows > 0:
                on_progress(rows)
            return f"{base}.csv", 1, False
        except _ExportCancelled:
            raise
        except Exception as e:
            logger.warning("[df-gandola] saved bcp export failed (%s) — falling back to csv.writer", e)
    cur.execute(_report_sql(cur, fy, weeks, rdcs, filters=filters,
                            src_table=SAVED, session_id=sid, extra_where=extra))
    cols = [c[0] for c in cur.description]
    with open(path, "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh); w.writerow(cols)
        while True:
            batch = cur.fetchmany(_EXPORT_BATCH)
            if not batch:
                break
            for r in batch:
                w.writerow(["" if v is None else v for v in r])
            if on_progress:
                on_progress(len(batch))
            if should_cancel and should_cancel():
                raise _ExportCancelled()
    return f"{base}.csv", 1, False


def _saved_export_rdc_zip(conn, cur, fy, weeks, sid, rdcs, filters, extra, counts, cap):
    """Sync wrapper: build the session export to a temp file and stream it, deleting it once
    sent. Only called when the count already exceeds the cap, so the result is always a ZIP."""
    _ensure_export_dir()          # temp dir may have been swept since server start
    fd = tempfile.NamedTemporaryFile(suffix=".zip", dir=_EXPORT_DIR, delete=False)
    tmp_path = fd.name; fd.close()
    try:
        filename, _files, _is_zip = _write_saved_export(cur, tmp_path, fy, weeks, sid, rdcs,
                                                         filters, extra, counts)
    except Exception:
        try:
            os.remove(tmp_path)
        except OSError:
            pass
        conn.close()
        raise
    conn.close()
    return FileResponse(tmp_path, media_type="application/zip", filename=filename,
                        background=BackgroundTask(os.remove, tmp_path))


def _saved_export_worker(job_id, fy, weeks, sid, rdcs, filters, extra):
    """Background job: build a saved-session export to disk, reporting progress via _EXPORT_JOBS
    so the UI can poll /report-export-status. Reuses the shared writer and the shared status /
    file endpoints (job dict shape matches the Plan report jobs)."""
    job = _EXPORT_JOBS[job_id]
    conn = None
    path = os.path.join(_EXPORT_DIR, job_id + ".out")   # ext irrelevant on disk; download name = filename
    try:
        conn = pyodbc.connect(build_conn_str())
        cur = conn.cursor()
        counts = _saved_rdc_week_counts(cur, fy, weeks, sid, rdcs, filters, extra)
        job["total"] = sum(counts.values())
        filename, files, _is_zip = _write_saved_export(
            cur, path, fy, weeks, sid, rdcs, filters, extra, counts,
            on_progress=lambda n: job.__setitem__("rows", job["rows"] + n),
            should_cancel=lambda: job.get("cancelled"))
        job["path"], job["filename"], job["files"] = path, filename, files
        job["bytes"] = os.path.getsize(path)
        job["state"] = "done"
        logger.info("[df-gandola] saved-export job %s done — %s/%s rows, %s file(s), %.1f MB",
                    job_id, job["rows"], job["total"], files, job["bytes"] / 1e6)
    except _ExportCancelled:
        job["state"] = "cancelled"
        _try_remove(path)
        logger.info("[df-gandola] saved-export job %s cancelled at %s rows", job_id, job["rows"])
    except Exception as e:
        job["state"] = "error"
        job["error"] = str(e)
        _try_remove(path)
        logger.exception("[df-gandola] saved-export job %s failed", job_id)
    finally:
        if conn:
            conn.close()


@router.post("/saved-export")
def df_saved_export(req: SavedResultReq):
    """Full curated report (report format) for a saved session. Streams a single CSV, but when
    the session exceeds the 500k row cap it is split RDC-wise into a ZIP (whole weeks per RDC,
    each file <=cap rows) so no file overflows Excel's row limit."""
    sid = _sid(req.session_id)
    if not sid or not req.fy:
        raise HTTPException(400, "session_id and fy are required")
    extra = ""
    for col, vals in (req.col_filters or {}).items():
        c = str(col).upper()
        if c in _SAVED_DIMS and isinstance(vals, list) and vals:
            extra += " AND A." + c + " IN (" + ",".join(_q(v) for v in vals) + ")"
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    # A single CSV silently loses everything past Excel's ~1.05M-row sheet limit. Above the
    # 500k cap, split RDC-wise into a ZIP instead. One light grouped count serves both the
    # threshold check and the whole-week packing plan; on any failure fall back to the CSV.
    try:
        _counts = _saved_rdc_week_counts(cur, req.fy, req.weeks, sid, req.rdcs, req.filters, extra)
        _total = sum(_counts.values())
    except Exception:
        _counts, _total = None, 0
    if _counts and _total > _RDC_WEEK_MAX_ROWS:
        try:
            return _saved_export_rdc_zip(conn, cur, req.fy, req.weeks, sid, req.rdcs,
                                         req.filters, extra, _counts, _RDC_WEEK_MAX_ROWS)
        except Exception as e:
            raise HTTPException(502, f"saved zip export failed: {e}")   # conn already closed by helper
    try:
        sql = _report_sql(cur, req.fy, req.weeks, req.rdcs, filters=req.filters,
                          src_table=SAVED, session_id=sid, extra_where=extra)
        cur.execute(sql)
        cols = [c[0] for c in cur.description]
    except Exception as e:
        conn.close()
        raise HTTPException(502, f"saved export query failed: {e}")

    def generate():
        try:
            buf = io.StringIO(); writer = csv.writer(buf)
            yield "﻿"                 # UTF-8 BOM so Excel opens it cleanly
            writer.writerow(cols)
            yield buf.getvalue(); buf.seek(0); buf.truncate(0)
            while True:
                batch = cur.fetchmany(2000)
                if not batch:
                    break
                for r in batch:
                    writer.writerow(["" if v is None else v for v in r])
                yield buf.getvalue(); buf.seek(0); buf.truncate(0)
        finally:
            conn.close()

    filename = f"DWeeklySaved_{req.fy}_{sid}.csv"
    return StreamingResponse(generate(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{filename}"'})


@router.post("/saved-export-start")
def df_saved_export_start(req: SavedResultReq):
    """Kick off a BACKGROUND build of a saved-session export (whole session). Returns a job_id;
    the UI polls /report-export-status for progress, then downloads from /report-export-file.
    The worker auto-picks a single CSV (<=900k rows) or an RDC-wise ZIP (larger)."""
    sid = _sid(req.session_id)
    if not sid or not req.fy:
        raise HTTPException(400, "session_id and fy are required")
    extra = ""
    for col, vals in (req.col_filters or {}).items():
        c = str(col).upper()
        if c in _SAVED_DIMS and isinstance(vals, list) and vals:
            extra += " AND A." + c + " IN (" + ",".join(_q(v) for v in vals) + ")"
    _prune_export_jobs()
    job_id = uuid.uuid4().hex
    _EXPORT_JOBS[job_id] = {
        "state": "running", "rows": 0, "total": None, "bytes": 0, "error": None,
        "path": None, "filename": f"DWeeklySaved_{req.fy}_{sid}.csv", "started": time.time(),
        "cancelled": False,
    }
    threading.Thread(target=_saved_export_worker,
                     args=(job_id, req.fy, req.weeks, sid, req.rdcs, req.filters, extra),
                     daemon=True).start()
    return {"job_id": job_id, "filename": _EXPORT_JOBS[job_id]["filename"]}


class ExportCancelReq(BaseModel):
    job_id: str


@router.post("/saved-export-cancel")
def df_saved_export_cancel(req: ExportCancelReq):
    """Signal a running saved-export job to stop. The worker checks this flag once per batch,
    then aborts and deletes its partial file (job state → 'cancelled')."""
    job = _EXPORT_JOBS.get(req.job_id)
    if not job:
        raise HTTPException(404, "unknown or expired export job")
    job["cancelled"] = True
    return {"ok": True, "job_id": req.job_id, "state": job.get("state")}


@router.post("/saved-custom-export")
def df_saved_custom_export(req: SavedCustomReq):
    """CSV of the custom aggregation for a saved session (opens in Excel)."""
    sid = _sid(req.session_id)
    if not sid or not req.fy:
        raise HTTPException(400, "session_id and fy are required")
    conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
    try:
        cols, rows, _g, _m = _custom_query(cur, sid, req.fy, req.weeks, req.group_cols, req.metric_cols)
    finally:
        conn.close()

    def generate():
        buf = io.StringIO(); writer = csv.writer(buf)
        yield "﻿"
        writer.writerow(cols)
        yield buf.getvalue(); buf.seek(0); buf.truncate(0)
        for r in rows:
            writer.writerow(["" if v is None else v for v in r])
            yield buf.getvalue(); buf.seek(0); buf.truncate(0)

    filename = f"DWeeklySaved_Custom_{req.fy}_{sid}.csv"
    return StreamingResponse(generate(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{filename}"'})
