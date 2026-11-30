"""
Snowflake national MAJ-CAT router — one plan per major-category across ALL stores (bookfold
formats pooled), purely on Snowflake.

A store-less sibling of sf_hier.make_router. Grain (FY_YEAR, FY_WEEK, MAJ_CAT); a single run
computes the whole national plan. (Internal identifiers keep the historical "bkfld" names —
mount /sf-bkfld-majcat, tables ST_BKFLD_MAJCAT_*, proc BKFLD_MAJCAT_RUN — for
continuity; the bookfold dimension itself was merged away.)

  * compute = native stored procedure BKFLD_MAJCAT_RUN (CALL)
  * reads   = the D_WEEKLY_* SAVED snapshot (latest-per-key via QUALIFY on MAJ_CAT)
  * report  = the shared curated template (_report_columns, level="BKFLD"): MAJ_CAT is the real
              key, store attrs blank (no ST_MASTER join).

Mounted at /sf-bkfld-majcat (see main.py). Endpoint surface matches the hierarchy family so the
reused frontend page (_StorePlanPage) works with the sf-bkfld-majcat-* api functions.
"""
import csv
import io
import re
import uuid
import zipfile
import logging
import threading
from datetime import datetime
from concurrent.futures import ThreadPoolExecutor
from typing import Optional

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from ..worker.auto_gandola_hier_sf import LEVELS, ensure_tables, run_level_python
from ..worker.auto_gandola_sf import get_sf_connection, PFX
from .sf_gandola import sf_params as _sf_params, _q, _sid, _wk_clause, _stream_csv
from ._plan_routes import _report_columns
from .sf_hier import _sfx, _cal_join

logger = logging.getLogger(__name__)

_ENG = LEVELS["BKFLD"]
TARGET, SAVED, SAVE_LOG, PROC = _ENG["target"], _ENG["saved"], _ENG["log"], _ENG["proc"]
KEY_COLS = ["BK_FLD_STATUS", "MAJ_CAT"]
KEY_LIST = ", ".join(KEY_COLS)
ORDER_BY = "A.MAJ_CAT, A.BK_FLD_STATUS"          # keep a maj-cat's NRML / BOOK-FOLD rows together
SID_PREFIX = "sfbk_"
PREFIX = "sf-bkfld-majcat"
colset = set(_ENG["cols"]())

# aggregation trees (bookfold + maj-cat grain; no store dimension)
_AGG_GROUPCOLS = {"bkfld": ["BK_FLD_STATUS"], "majcat": ["MAJ_CAT"], "seg": ["SEG"],
                  "div": ["SEG", "DIV"], "subdiv": ["SEG", "DIV", "SUB_DIV"]}
_AGG_FILTER_COLS = {"seg": "SEG", "div": "DIV", "sub_div": "SUB_DIV", "maj_cat": "MAJ_CAT",
                    "bk_fld": "BK_FLD_STATUS"}
_DIMS = ["BK_FLD_STATUS", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN"]
_METRICS = ["FINAL_ST_MODEL_FIX", "FINAL_FIX_ROUNDOFF", "DISPLAY_STK", "MAX_FIX", "MIN_FIX",
            "FINAL_SALE_Q", "SALE_QTY_PD"]
_RUNALL_JOBS: dict = {}

router = APIRouter()


def _filt_clause(filters):
    """Optional read-time filters — maj-cat basis. Only grain-relevant dims apply (maj-cat, plus
    its descriptive seg/div/sub-div); store-level filters have no meaning here."""
    if not filters:
        return ""

    def inlist(col, vals):
        vv = [v for v in (vals or []) if str(v).strip() != ""]
        return f" AND A.{col} IN ({','.join(_q(v) for v in vv)})" if vv else ""
    return (inlist("BK_FLD_STATUS", filters.get("bk_flds")) + inlist("MAJ_CAT", filters.get("maj_cats"))
            + inlist("SEG", filters.get("segs")) + inlist("DIV", filters.get("divs"))
            + inlist("SUB_DIV", filters.get("sub_divs")))


def _latest_src(fy, weeks):
    wl = ",".join(str(int(w)) for w in weeks) if weeks else "NULL"
    return (f"(SELECT * FROM {SAVED} WHERE FY_YEAR={_q(fy)} AND FY_WEEK IN ({wl}) "
            f"QUALIFY ROW_NUMBER() OVER (PARTITION BY FY_YEAR, FY_WEEK, {KEY_LIST} "
            f"ORDER BY SAVED_AT DESC, SESSION_ID DESC)=1)")


def _from(fy, weeks, session_id, filters=None):
    joins = _cal_join()                          # calendar only — no store / budget join
    tail = _filt_clause(filters)
    if session_id:
        return (f"{SAVED} A {joins} WHERE A.SESSION_ID={_q(_sid(session_id))}"
                f"{_wk_clause(weeks)} AND A.FY_YEAR={_q(fy)}{tail}")
    return f"{_latest_src(fy, weeks)} A {joins} WHERE 1=1{tail}"


def _report_sql(fy, weeks, session_id=None, top=None, order_by=None, extra="", view="plan", filters=None):
    cols = ", ".join(f'{_sfx(e)} AS "{l}"' for e, l in _report_columns("BKFLD", colset, fy, view, include_bk=True))
    frm = _from(fy, weeks, session_id, filters)
    tail = f" LIMIT {int(top)}" if top else ""
    return f"SELECT {cols} FROM {frm}{extra} ORDER BY {order_by or ORDER_BY}{tail}"


# ── request models ──
class RunReq(BaseModel):
    fy: str; week: int; st_cd: Optional[str] = ""; wk_cal: Optional[int] = None
    limit: int = 5000; filters: Optional[dict] = None; saved_by: Optional[str] = None


class RunAllReq(BaseModel):
    fy: str; weeks: Optional[list] = None; wk_cal: Optional[int] = None
    concurrency: Optional[int] = None; filters: Optional[dict] = None; saved_by: Optional[str] = None


class ResultReq(BaseModel):
    fy: str; weeks: Optional[list] = None; session_id: Optional[str] = None
    page: int = 1; limit: int = 500; view: Optional[str] = "plan"; filters: Optional[dict] = None


class AggReq(BaseModel):
    fy: str; weeks: Optional[list] = None; session_id: Optional[str] = None
    group_by: str = ""; seg: Optional[str] = None; div: Optional[str] = None
    sub_div: Optional[str] = None; maj_cat: Optional[str] = None; bk_fld: Optional[str] = None


class ColValuesReq(BaseModel):
    fy: str; weeks: Optional[list] = None; session_id: Optional[str] = None; col: str


class CustomReq(BaseModel):
    fy: str; weeks: Optional[list] = None; session_id: Optional[str] = None
    group_cols: Optional[str] = None; metric_cols: Optional[str] = None


class SaveLogDeleteReq(BaseModel):
    ids: list


# ── params ──
@router.get("/params")
def params():
    return _sf_params()


def _new_sid():
    return SID_PREFIX + uuid.uuid4().hex[:20]


def _weeks_of(req):
    return sorted({int(w) for w in (req.weeks or []) if str(w).strip() != ""})


# ── run (native proc, snapshot + log) ──
@router.post("/run")
def run(req: RunReq):
    wk_cal = req.wk_cal if req.wk_cal is not None else 13
    sid = _new_sid()
    conn = get_sf_connection()
    try:
        ensure_tables(conn)   # PYTHON compute — no stored procedure (retired 2026-08-17)
        try:
            run_level_python(conn, "BKFLD", req.fy, int(req.week), wk_cal=wk_cal,
                             saved_by=req.saved_by or "system", session_id=sid, do_log=True)
        except HTTPException:
            raise
        except Exception as e:
            raise HTTPException(502, f"BKFLD run failed: {e}")
        cur = conn.cursor()
        n = max(1, min(int(req.limit or 5000), 50000))
        cur.execute(_report_sql(req.fy, [req.week], session_id=sid, top=n, filters=req.filters))
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        total = cur.execute(f"SELECT COUNT(*) FROM {_from(req.fy, [req.week], session_id=sid, filters=req.filters)}").fetchone()[0]
    finally:
        conn.close()
    return {"fy": req.fy, "week": req.week, "columns": cols, "rows": rows,
            "total": total, "shown": len(rows), "session_id": sid}


# ── run-all / run-batch (threaded per-week CALL under one session) ──
def _worker(job, lock, fy, weeks, wk_cal, sid, saved_by, conc):
    def one(wk):
        with lock:
            job["current_week"] = wk
        ok = False
        for _ in (1, 2):
            try:
                c = get_sf_connection()
                try:
                    run_level_python(c, "BKFLD", fy, int(wk), wk_cal=wk_cal,
                                     saved_by=saved_by or "system", session_id=sid, do_log=False)
                    ok = True
                finally:
                    c.close()
                break
            except Exception as e:
                logger.error("[%s] week %s failed: %s", PROC, wk, e)
        with lock:
            job["done" if ok else "failed"] += 1
            if not ok:
                job["errors"].append(wk)
        return ok
    try:
        with ThreadPoolExecutor(max_workers=max(1, min(int(conc or 3), 8))) as ex:
            list(ex.map(one, weeks))
        c = get_sf_connection()
        try:
            tot = c.cursor().execute(f"SELECT COUNT(*) FROM {SAVED} WHERE SESSION_ID={_q(sid)}").fetchone()[0]
            c.cursor().execute(
                f"INSERT INTO {SAVE_LOG} (SESSION_ID,FY,WEEKS,ROW_COUNT,SAVED_BY,SAVED_AT,GEN_START,GEN_END,RUN_KIND,STATUS) "
                f"VALUES ({_q(sid)},{_q(fy)},{_q(','.join(str(w) for w in weeks))},{int(tot)},"
                f"{_q(saved_by or 'system')},CURRENT_TIMESTAMP(),CURRENT_TIMESTAMP(),CURRENT_TIMESTAMP(),'run-all',"
                f"{_q('done' if not job['failed'] else 'partial')})")
        finally:
            c.close()
        job["status"] = "done" if not job["failed"] else "partial"
    except Exception as e:
        job["status"] = "error"; job["errors"].append(str(e))
    job["ended"] = True


def _start(fy, weeks, wk_cal, conc, saved_by):
    job_id = uuid.uuid4().hex[:16]; sid = _new_sid()
    _RUNALL_JOBS[job_id] = {"job_id": job_id, "session_id": sid, "status": "running",
                            "total": len(weeks), "done": 0, "failed": 0, "errors": [],
                            "current_week": None, "ended": False}
    conn = get_sf_connection()
    try:
        ensure_tables(conn)   # PYTHON compute — no stored procedure
    finally:
        conn.close()
    job = _RUNALL_JOBS[job_id]
    threading.Thread(target=_worker, args=(job, threading.Lock(), fy, weeks,
                     (wk_cal if wk_cal is not None else 13), sid, saved_by, conc), daemon=True).start()
    return {"job_id": job_id, "session_id": sid, "total": len(weeks)}


@router.post("/run-all")
def run_all(req: RunAllReq):
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        cur.execute(f"SELECT DISTINCT FY_WEEK FROM {PFX}WEEK_WISE_ST_FLOOR_MASTER WHERE FY_WEEK IS NOT NULL ORDER BY FY_WEEK")
        weeks = [int(r[0]) for r in cur.fetchall()]
    finally:
        conn.close()
    if not weeks:
        raise HTTPException(400, "no weeks found")
    return _start(req.fy, weeks, req.wk_cal, req.concurrency, req.saved_by)


@router.post("/run-batch")
def run_batch(req: RunAllReq):
    weeks = [int(w) for w in (req.weeks or []) if str(w).strip() != ""]
    if not weeks:
        raise HTTPException(400, "no weeks supplied")
    return _start(req.fy, weeks, req.wk_cal, req.concurrency, req.saved_by)


@router.get("/run-all-status/{job_id}")
def run_all_status(job_id: str):
    job = _RUNALL_JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "unknown job")
    return job


# ── result ──
@router.post("/result")
def result(req: ResultReq):
    wks = _weeks_of(req)
    sid = _sid(req.session_id) if req.session_id else None
    if not req.fy or (not wks and not sid):
        raise HTTPException(400, "fy + weeks (or session_id) required")
    page = max(1, int(req.page or 1)); limit = max(1, min(int(req.limit or 500), 5000))
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        base = _report_sql(req.fy, wks, session_id=sid, view=req.view, filters=req.filters)
        cur.execute(f"{base} LIMIT {limit} OFFSET {(page-1)*limit}")
        cols = [c[0] for c in cur.description]; rows = [list(r) for r in cur.fetchall()]
        frm = _from(req.fy, wks, sid, req.filters)
        total = cur.execute(f"SELECT COUNT(*) FROM {frm}").fetchone()[0]
    finally:
        conn.close()
    return {"columns": cols, "rows": rows, "total": total, "page": page, "shown": len(rows)}


@router.post("/result-export")
def result_export(req: ResultReq):
    wks = _weeks_of(req); sid = _sid(req.session_id) if req.session_id else None
    conn = get_sf_connection(); cur = conn.cursor()
    cur.execute(_report_sql(req.fy, wks, session_id=sid, view=req.view, filters=req.filters))
    cols = [c[0] for c in cur.description]
    return _stream_csv(cur, cols, f"{PREFIX}_{req.fy}.csv")


@router.post("/result-export-xlsx")
def result_export_xlsx(req: ResultReq):
    import openpyxl
    wks = _weeks_of(req); sid = _sid(req.session_id) if req.session_id else None
    conn = get_sf_connection(); cur = conn.cursor()
    cur.execute(_report_sql(req.fy, wks, session_id=sid, view=req.view, filters=req.filters))
    cols = [c[0] for c in cur.description]
    wb = openpyxl.Workbook(write_only=True); ws = wb.create_sheet("PLAN"); ws.append(cols)
    while True:
        batch = cur.fetchmany(2000)
        if not batch:
            break
        for r in batch:
            ws.append([("" if v is None else v) for v in r])
    conn.close()
    buf = io.BytesIO(); wb.save(buf); buf.seek(0)
    return StreamingResponse(buf, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                             headers={"Content-Disposition": f'attachment; filename="{PREFIX}_{req.fy}.xlsx"'})


@router.post("/result-split-export")
def result_split_export(req: ResultReq):
    # ZIP: one CSV per bookfold segment — split on BK_FLD_STATUS (no store/RDC at this grain).
    wks = _weeks_of(req); sid = _sid(req.session_id) if req.session_id else None
    split_col = "BK_FLD_STATUS"
    conn = get_sf_connection(); cur = conn.cursor()
    cur.execute(_report_sql(req.fy, wks, session_id=sid, view=req.view, filters=req.filters))
    cols = [c[0] for c in cur.description]
    try:
        ci = cols.index(split_col)
    except ValueError:
        ci = None
    buckets = {}
    for r in cur.fetchall():
        k = str(r[ci]) if (ci is not None and r[ci] not in (None, "")) else "UNMAPPED"
        buckets.setdefault(k, []).append(r)
    conn.close()
    mem = io.BytesIO()
    with zipfile.ZipFile(mem, "w", zipfile.ZIP_DEFLATED) as z:
        for k, rows in sorted(buckets.items()):
            sbuf = io.StringIO(); w = csv.writer(sbuf); w.writerow(cols)
            for r in rows:
                w.writerow(["" if v is None else v for v in r])
            z.writestr(f"{PREFIX}_{req.fy}_{re.sub(r'[^A-Za-z0-9_-]+','_',k)}.csv", sbuf.getvalue())
    mem.seek(0)
    return StreamingResponse(mem, media_type="application/zip",
                             headers={"Content-Disposition": f'attachment; filename="{PREFIX}_{req.fy}_split.zip"'})


# ── saved ──
@router.get("/saved-log")
def saved_log():
    conn = get_sf_connection(); ensure_tables(conn)
    try:
        cur = conn.cursor()
        cur.execute(f"SELECT ID,SESSION_ID,FY,WEEKS,FILTER_JSON,ROW_COUNT,DURATION_MS,SAVED_BY,"
                    f"SAVED_AT,GEN_START,GEN_END,RUN_KIND,STATUS FROM {SAVE_LOG} ORDER BY SAVED_AT DESC, ID DESC")
        c = [d[0] for d in cur.description]; out = [dict(zip(c, r)) for r in cur.fetchall()]
    finally:
        conn.close()
    for row in out:
        for k in ("SAVED_AT", "GEN_START", "GEN_END"):
            if isinstance(row.get(k), datetime):
                row[k] = row[k].isoformat()
    return out


@router.post("/saved-delete")
def saved_delete(req: SaveLogDeleteReq):
    ids = [int(i) for i in (req.ids or []) if str(i).strip().lstrip("-").isdigit()][:200]
    if not ids:
        raise HTTPException(400, "no ids")
    conn = get_sf_connection()
    try:
        cur = conn.cursor(); inlist = ",".join(str(i) for i in ids)
        cur.execute(f"SELECT SESSION_ID FROM {SAVE_LOG} WHERE ID IN ({inlist})")
        sessions = [r[0] for r in cur.fetchall()]; deleted = 0
        for s in sessions:
            cur.execute(f"DELETE FROM {SAVED} WHERE SESSION_ID={_q(s)}"); deleted += cur.rowcount
        cur.execute(f"DELETE FROM {SAVE_LOG} WHERE ID IN ({inlist})")
    finally:
        conn.close()
    return {"ok": True, "sessions": len(sessions), "rows_deleted": deleted}


@router.post("/saved-agg")
def saved_agg(req: AggReq):
    gb = str(req.group_by or "").lower()
    gcols = _AGG_GROUPCOLS.get(gb)
    if not gcols:
        raise HTTPException(400, "bad group_by")
    sid = _sid(req.session_id) if req.session_id else None
    drill = ""
    for key, col in _AGG_FILTER_COLS.items():
        val = getattr(req, key, None)
        if val not in (None, ""):
            drill += f" AND A.{col}={_q(val)}"
    where = (f"WHERE A.SESSION_ID={_q(sid)}" if sid else
             f"WHERE A.FY_YEAR={_q(req.fy)} AND A.FY_WEEK IN ({','.join(str(int(w)) for w in _weeks_of(req)) or 'NULL'})")
    src = SAVED if sid else _latest_src(req.fy, _weeks_of(req))
    sel = ", ".join(f"A.{c}" for c in gcols)
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        cur.execute(f"SELECT {sel}, SUM(NVL(A.FINAL_ST_MODEL_FIX,0)) AS FIX_SUM, "
                    f"SUM(NVL(A.DISPLAY_STK,0)) AS DISP_SUM, SUM(NVL(A.FINAL_SALE_Q,0)) AS FINALQ_SUM, "
                    f"COUNT(*) AS ROW_COUNT FROM {src} A {where}{drill} "
                    f"GROUP BY {sel} ORDER BY FIX_SUM DESC")
        c = [d[0] for d in cur.description]; out = [dict(zip(c, r)) for r in cur.fetchall()]
    finally:
        conn.close()
    return out


@router.post("/saved-col-values")
def saved_col_values(req: ColValuesReq):
    col = str(req.col or "").upper()
    if col not in {c for cc in _AGG_GROUPCOLS.values() for c in cc} | set(_DIMS):
        raise HTTPException(400, "bad col")
    sid = _sid(req.session_id) if req.session_id else None
    src = SAVED if sid else _latest_src(req.fy, _weeks_of(req))
    where = f"WHERE A.SESSION_ID={_q(sid)}" if sid else f"WHERE A.FY_YEAR={_q(req.fy)}"
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        cur.execute(f"SELECT DISTINCT A.{col} FROM {src} A {where} AND A.{col} IS NOT NULL ORDER BY A.{col}")
        vals = [r[0] for r in cur.fetchall()]
    finally:
        conn.close()
    return vals


def _custom(conn, req):
    dims = {c for cc in _AGG_GROUPCOLS.values() for c in cc} | set(_DIMS)
    gcols = [c.strip().upper() for c in (req.group_cols or "").split(",") if c.strip().upper() in dims] or ["MAJ_CAT"]
    mcols = [c.strip().upper() for c in (req.metric_cols or "").split(",") if c.strip().upper() in set(_METRICS)]
    sid = _sid(req.session_id) if req.session_id else None
    src = SAVED if sid else _latest_src(req.fy, _weeks_of(req))
    where = (f"WHERE A.SESSION_ID={_q(sid)}" if sid else
             f"WHERE A.FY_YEAR={_q(req.fy)} AND A.FY_WEEK IN ({','.join(str(int(w)) for w in _weeks_of(req)) or 'NULL'})")
    gsel = ", ".join(f"A.{c}" for c in gcols)
    msel = "".join(f", SUM(NVL(A.{m},0)) AS {m}" for m in mcols)
    cur = conn.cursor()
    cur.execute(f"SELECT {gsel}, COUNT(*) AS ROW_COUNT{msel} FROM {src} A {where} GROUP BY {gsel} ORDER BY {gsel}")
    return [d[0] for d in cur.description], [list(r) for r in cur.fetchall()]


@router.post("/saved-custom")
def saved_custom(req: CustomReq):
    conn = get_sf_connection()
    try:
        cols, rows = _custom(conn, req)
    finally:
        conn.close()
    return [dict(zip(cols, r)) for r in rows]


@router.post("/saved-custom-export")
def saved_custom_export(req: CustomReq):
    conn = get_sf_connection()
    cols, rows = _custom(conn, req); conn.close()

    def gen():
        buf = io.StringIO(); w = csv.writer(buf); w.writerow(cols); yield buf.getvalue()
        for r in rows:
            buf.seek(0); buf.truncate(0); w.writerow(["" if v is None else v for v in r]); yield buf.getvalue()
    return StreamingResponse(gen(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{PREFIX}_custom_{req.fy}.csv"'})
