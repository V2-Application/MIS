"""
New Algo Week Plan — runs the AUTO DISPLAY PLAN (gandola) pipeline AS-IS against a
separate 'datav2' database (its own connection string), SQL-processor style.

Endpoints (mounted under /datav2):
  GET  /datav2/tables          → the calc tables (+ row counts) for the grid
  GET  /datav2/params          → distinct FY_YEAR / FY_WEEK available (for the dropdowns)
  POST /datav2/preview {table} → first N rows of a calc table (popup)
  POST /datav2/run    {fy,week} → EXEC dbo.usp_update_auto_gandola, then return the result rows

Connection comes from DATAV2_DB_* env vars (set in ml-engine/.env).
"""
import os
import csv
import io
import logging
from typing import Optional

import pyodbc
from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

logger = logging.getLogger(__name__)
router = APIRouter()

# Tables involved in the calculation — also the preview allowlist (no arbitrary SQL).
CALC_TABLES = [
    "ST_FLR_MAJ_CAT_AUTO_GANDOLA",       # target (written by the pipeline)
    "ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA",   # KPI source
    "NAT_MODEL_MASTER",
    "PLANNING_STORE_PLANT_MASTER",
    "WK_WISE_WEIGHTAGE_REF",
]
TARGET = "ST_FLR_MAJ_CAT_AUTO_GANDOLA"


def datav2_conn_str():
    server   = os.getenv("DATAV2_DB_SERVER")
    database = os.getenv("DATAV2_DB_DATABASE")
    user     = os.getenv("DATAV2_DB_USER")
    pwd      = os.getenv("DATAV2_DB_PASSWORD")
    if not (server and database):
        raise HTTPException(500, "datav2 not configured — set DATAV2_DB_SERVER / DATAV2_DB_DATABASE (and USER/PASSWORD) in ml-engine/.env")
    cs = ("DRIVER={ODBC Driver 17 for SQL Server};"
          f"SERVER={server};DATABASE={database};")
    cs += (f"UID={user};PWD={pwd or ''};" if user else "Trusted_Connection=yes;")
    cs += "TrustServerCertificate=yes;"
    return cs


def _connect():
    try:
        return pyodbc.connect(datav2_conn_str())
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(502, f"datav2 connection failed: {e}")


@router.get("/tables")
def datav2_tables():
    conn = _connect(); cur = conn.cursor()
    out = []
    try:
        for t in CALC_TABLES:
            exists = cur.execute("SELECT OBJECT_ID(?, 'U')", (f"dbo.{t}",)).fetchone()[0] is not None
            cnt = None
            if exists:
                try:
                    cnt = cur.execute(f"SELECT COUNT(*) FROM dbo.{t} WITH (NOLOCK)").fetchone()[0]
                except Exception:
                    cnt = None
            out.append({"table": t, "exists": exists, "rows": cnt, "target": t == TARGET})
    finally:
        conn.close()
    return out


PARAMS_TABLE = "ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA"


@router.get("/params")
def datav2_params():
    conn = _connect(); cur = conn.cursor()
    fys, weeks = [], []
    try:
        if cur.execute("SELECT OBJECT_ID(?, 'U')", (f"dbo.{PARAMS_TABLE}",)).fetchone()[0] is not None:
            cur.execute(f"SELECT DISTINCT B_FY_YEAR FROM dbo.{PARAMS_TABLE} WITH (NOLOCK) WHERE B_FY_YEAR IS NOT NULL ORDER BY B_FY_YEAR DESC")
            fys = [r[0] for r in cur.fetchall()]
            cur.execute(f"SELECT DISTINCT B_FY_WEEK FROM dbo.{PARAMS_TABLE} WITH (NOLOCK) WHERE B_FY_WEEK IS NOT NULL ORDER BY B_FY_WEEK")
            weeks = [r[0] for r in cur.fetchall()]
    finally:
        conn.close()
    return {"fys": fys, "weeks": weeks}


class PreviewReq(BaseModel):
    table: str
    limit: int = 20


@router.post("/preview")
def datav2_preview(req: PreviewReq):
    if req.table not in CALC_TABLES:
        raise HTTPException(400, "Unknown table")
    n = max(1, min(int(req.limit or 20), 200))
    conn = _connect(); cur = conn.cursor()
    try:
        cur.execute(f"SELECT TOP {n} * FROM dbo.{req.table} WITH (NOLOCK)")
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
    finally:
        conn.close()
    return {"table": req.table, "columns": cols, "rows": rows}


class RunReq(BaseModel):
    fy: str
    week: int
    wk_cal: Optional[int] = None
    limit: int = 5000


@router.post("/run")
def datav2_run(req: RunReq):
    # Guard: never wipe the whole target — both FY and Week are required to scope the delete.
    if not req.fy or req.week is None:
        raise HTTPException(400, "Both fy and week are required")
    cs = datav2_conn_str()
    # 1. Clear any previously stored rows for this FY + Week so the run replaces them.
    del_conn = pyodbc.connect(cs)
    try:
        del_cur = del_conn.cursor()
        del_cur.execute(f"DELETE FROM dbo.{TARGET} WHERE FY_WEEK=? AND FY_YEAR=?", (req.week, req.fy))
        cleared = del_cur.rowcount
        del_conn.commit()
    finally:
        del_conn.close()
    logger.info("[datav2/run] cleared %s existing rows for fy=%s week=%s", cleared, req.fy, req.week)
    # 2. Run the stored procedure AS-IS against datav2 (writes ST_FLR_MAJ_CAT_AUTO_GANDOLA).
    #    The proc signature is (@BASE_WEEK INT, @BASE_FY_YEAR VARCHAR, @ST_CD VARCHAR='').
    #    @ST_CD is left at its '' default so it runs for every store.
    logger.info("[datav2/run] EXEC USP_UPDATE_AUTO_GANDOLA week=%s fy=%s", req.week, req.fy)
    proc_conn = pyodbc.connect(cs)
    try:
        proc_cur = proc_conn.cursor()
        proc_cur.execute("EXEC dbo.USP_UPDATE_AUTO_GANDOLA @BASE_WEEK=?, @BASE_FY_YEAR=?", (req.week, req.fy))
        # Drain any result sets the proc emits so the UPDATEs commit cleanly.
        while proc_cur.nextset():
            pass
        proc_conn.commit()
    except Exception as e:
        proc_conn.rollback()
        raise HTTPException(502, f"usp_update_auto_gandola failed: {e}")
    finally:
        proc_conn.close()
    # 2. Read back the computed rows for the grid / export.
    n = max(1, min(int(req.limit or 5000), 50000))
    conn = pyodbc.connect(cs); cur = conn.cursor()
    try:
        cur.execute(f"SELECT TOP {n} * FROM dbo.{TARGET} WITH (NOLOCK) WHERE FY_WEEK=? AND FY_YEAR=?", (req.week, req.fy))
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        total = cur.execute(f"SELECT COUNT(*) FROM dbo.{TARGET} WITH (NOLOCK) WHERE FY_WEEK=? AND FY_YEAR=?", (req.week, req.fy)).fetchone()[0]
    finally:
        conn.close()
    return {"fy": req.fy, "week": req.week, "columns": cols, "rows": rows, "total": total, "shown": len(rows)}


# ── Result viewer — read-only browse of the GANDOLA target table ─────────────
@router.get("/result-params")
def datav2_result_params():
    # FY / Week dropdown options sourced from the GANDOLA table itself, so the
    # viewer only offers weeks that actually have stored results.
    conn = _connect(); cur = conn.cursor()
    fys, weeks = [], []
    try:
        if cur.execute("SELECT OBJECT_ID(?, 'U')", (f"dbo.{TARGET}",)).fetchone()[0] is not None:
            cur.execute(f"SELECT DISTINCT FY_YEAR FROM dbo.{TARGET} WITH (NOLOCK) WHERE FY_YEAR IS NOT NULL ORDER BY FY_YEAR DESC")
            fys = [r[0] for r in cur.fetchall()]
            cur.execute(f"SELECT DISTINCT FY_WEEK FROM dbo.{TARGET} WITH (NOLOCK) WHERE FY_WEEK IS NOT NULL ORDER BY FY_WEEK")
            weeks = [r[0] for r in cur.fetchall()]
    finally:
        conn.close()
    return {"fys": fys, "weeks": weeks}


class ResultReq(BaseModel):
    fy: str
    week: int
    limit: int = 5000


@router.post("/result")
def datav2_result(req: ResultReq):
    if not req.fy or req.week is None:
        raise HTTPException(400, "Both fy and week are required")
    n = max(1, min(int(req.limit or 5000), 50000))
    conn = _connect(); cur = conn.cursor()
    try:
        cur.execute(f"SELECT TOP {n} * FROM dbo.{TARGET} WITH (NOLOCK) WHERE FY_WEEK=? AND FY_YEAR=?", (req.week, req.fy))
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        total = cur.execute(f"SELECT COUNT(*) FROM dbo.{TARGET} WITH (NOLOCK) WHERE FY_WEEK=? AND FY_YEAR=?", (req.week, req.fy)).fetchone()[0]
    finally:
        conn.close()
    return {"fy": req.fy, "week": req.week, "columns": cols, "rows": rows, "total": total, "shown": len(rows)}


@router.post("/result-export")
def datav2_result_export(req: ResultReq):
    # Streams the FULL result set for the selected FY + Week (not capped by the
    # grid's display limit) as CSV, batched so 250k+ rows never sit in memory.
    if not req.fy or req.week is None:
        raise HTTPException(400, "Both fy and week are required")
    conn = _connect(); cur = conn.cursor()
    try:
        cur.execute(f"SELECT * FROM dbo.{TARGET} WITH (NOLOCK) WHERE FY_WEEK=? AND FY_YEAR=?", (req.week, req.fy))
        cols = [c[0] for c in cur.description]
    except Exception as e:
        conn.close()
        raise HTTPException(502, f"datav2 query failed: {e}")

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

    filename = f"AutoGandola_{req.fy}_WK{req.week}.csv"
    return StreamingResponse(
        generate(), media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


class DeleteReq(BaseModel):
    fy: str
    week: int


@router.post("/delete")
def datav2_delete(req: DeleteReq):
    # Remove the stored result rows for the selected FY + Week only.
    conn = _connect(); cur = conn.cursor()
    try:
        cur.execute(f"DELETE FROM dbo.{TARGET} WHERE FY_WEEK=? AND FY_YEAR=?", (req.week, req.fy))
        deleted = cur.rowcount
        conn.commit()
    finally:
        conn.close()
    logger.info("[datav2/delete] fy=%s week=%s deleted=%s", req.fy, req.week, deleted)
    return {"ok": True, "deleted": deleted, "fy": req.fy, "week": req.week}
