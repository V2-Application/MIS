"""
Monthly Transfer In Plan route — POST /compute/transfer-in-month

For full runs (all stores × all cats × 12 months ≈ 3M rows), the job
runs in a background subprocess so uvicorn's event loop is never blocked.
Status is tracked in DB (dbo.MTF_COMPUTE_JOBS) — no shared in-memory state.

Small / filtered runs (stCd or majCat specified) run synchronously.
"""
import logging
import time
import subprocess
import sys
import json
import os
import uuid
from typing import Optional

from fastapi import APIRouter
from pydantic import BaseModel

from ..db import get_connection
from ..algorithms.transfer_in_month import compute_transfer_in_month, build_month_maps

logger = logging.getLogger(__name__)
router = APIRouter()

MTF_COLS = [
    'ST_CD','ST_NM','RDC_CD','MAJ_CAT','SSN',
    'MONTH_ID','MN_ST_DT','MN_END_DT','CAL_YEAR','CAL_MONTH','MONTH_NM',
    'COVER_DAY',
    'BGT_DISP_CL_Q','BGT_DISP_OPT',
    'COVER_DAYS_CM1','COVER_DAYS_CM2',
    'COVER_SALE_QTY',
    'BGT_ST_CL_MBQ','BGT_DISP_OPT_MBQ',
    'OP_STK','NT_ACT_Q','NET_BGT_CF',
    'CM_SALE_Q','CM1_SALE_Q','CM2_SALE_Q',
    'TRF_IN_STK_Q','TRF_IN_OPT_CNT','TRF_IN_OPT_MBQ',
    'DC_MBQ',
    'BGT_CL_STK','BGT_NT_ACT_Q','NET_ST_CL_STK_Q',
    'ST_CL_EXCESS_Q','ST_CL_SHORT_Q',
    'CREATED_AT','CREATED_BY',
]


class MtfInRequest(BaseModel):
    startMonthId: int
    endMonthId: int
    stCd: Optional[str] = None
    majCat: Optional[str] = None
    createdBy: Optional[str] = 'system'


def _safe_str(s):
    return str(s or '').replace("'", "''")


def _rows_to_dicts(cursor):
    cols = [col[0] for col in cursor.description]
    return [dict(zip(cols, row)) for row in cursor.fetchall()]


def _bulk_insert(conn, rows, batch_size=5000):
    # cursor.fast_executemany sends each batch as a single bulk TDS operation
    # (~6,800 rows/s on this server vs ~1,700 for multi-row VALUES). Keeps the
    # sync filtered-run path in parity with the async worker (run_trf_in.py).
    if not rows:
        return 0
    cursor = conn.cursor()
    cursor.fast_executemany = True
    placeholders = ', '.join(['?' for _ in MTF_COLS])
    col_list = ', '.join(MTF_COLS)
    sql = f"INSERT INTO dbo.MTF_IN_PLAN ({col_list}) VALUES ({placeholders})"
    total = 0
    for i in range(0, len(rows), batch_size):
        batch = rows[i:i + batch_size]
        params = [tuple(r.get(c) for c in MTF_COLS) for r in batch]
        cursor.executemany(sql, params)
        conn.commit()
        total += len(batch)
    cursor.close()
    return total


def _ensure_jobs_table(conn):
    conn.cursor().execute("""
        IF OBJECT_ID('dbo.MTF_COMPUTE_JOBS','U') IS NULL
        CREATE TABLE dbo.MTF_COMPUTE_JOBS (
            JOB_ID      NVARCHAR(50) NOT NULL PRIMARY KEY,
            JOB_TYPE    NVARCHAR(20) NOT NULL DEFAULT 'TRF_IN',
            STATUS      NVARCHAR(20) NOT NULL DEFAULT 'running',
            STAGE       NVARCHAR(200),
            PCT         INT DEFAULT 0,
            ROWS_DONE   INT DEFAULT 0,
            COMBOS      INT DEFAULT 0,
            TOTAL_ROWS  INT DEFAULT 0,
            ELAPSED_MS  INT,
            ERROR_MSG   NVARCHAR(MAX),
            STARTED_AT  DATETIME2 DEFAULT GETDATE(),
            UPDATED_AT  DATETIME2 DEFAULT GETDATE()
        )
    """)
    conn.commit()


def _update_job(conn, job_id, **kwargs):
    sets = ', '.join(f"{k.upper()} = ?" for k in kwargs)
    vals = list(kwargs.values()) + [job_id]
    conn.cursor().execute(
        f"UPDATE dbo.MTF_COMPUTE_JOBS SET {sets}, UPDATED_AT = GETDATE() WHERE JOB_ID = ?",
        vals
    )
    conn.commit()


def run_full_computation(job_id: str, req_dict: dict):
    """Entry point called in a subprocess. req_dict = dict of MtfInRequest fields."""
    import pyodbc
    from dotenv import load_dotenv
    load_dotenv()
    conn_str = (
        f"DRIVER={{ODBC Driver 17 for SQL Server}};"
        f"SERVER={os.getenv('DB_SERVER')};"
        f"DATABASE={os.getenv('DB_DATABASE')};"
        f"UID={os.getenv('DB_USER')};"
        f"PWD={os.getenv('DB_PASSWORD')};"
        f"TrustServerCertificate=yes;"
    )
    conn = pyodbc.connect(conn_str)
    cursor = conn.cursor()
    t0 = time.time()

    start_month  = req_dict['startMonthId']
    end_month    = req_dict['endMonthId']
    st_cd        = req_dict.get('stCd')
    maj_cat      = req_dict.get('majCat')
    created_by   = req_dict.get('createdBy') or 'system'

    def safe(s): return str(s or '').replace("'", "''")
    def to_dicts(cur):
        cols = [col[0] for col in cur.description]
        return [dict(zip(cols, row)) for row in cur.fetchall()]

    def upd(**kw):
        sets = ', '.join(f"{k.upper()} = ?" for k in kw)
        vals = list(kw.values()) + [job_id]
        conn.cursor().execute(
            f"UPDATE dbo.MTF_COMPUTE_JOBS SET {sets}, UPDATED_AT = GETDATE() WHERE JOB_ID = ?", vals)
        conn.commit()

    try:
        upd(stage='loading months')
        cursor.execute(f"""
            SELECT MONTH_ID, CAL_YEAR, CAL_MONTH, MONTH_NM, MONTH_SEQ, MN_ST_DT, MN_END_DT
            FROM dbo.MTF_MONTH_CALENDAR
            WHERE MONTH_ID BETWEEN {start_month} AND {end_month}
            ORDER BY MONTH_ID
        """)
        months = to_dicts(cursor)
        if not months:
            upd(status='error', error_msg='No months found in range'); return

        upd(stage='loading combos')
        store_f = f"AND s.ST_CD = '{safe(st_cd)}'" if st_cd else ''
        cat_f   = f"AND b.MAJ_CAT = '{safe(maj_cat)}'" if maj_cat else ''
        cursor.execute(f"""
            SELECT s.ST_CD, s.ST_NM, s.RDC_CD, s.RDC_NM, ph.SSN, s.AREA, s.STATUS,
                   b.MAJ_CAT, b.BIN_CAP, b.BIN_CAP_DC_TEAM,
                   ISNULL(d.ACC_DENSITY, 1) AS ACC_DENSITY,
                   ISNULL(d.AVG_DENSITY, 0) AS AVG_DENSITY
            FROM dbo.TRF_STORE_MASTER s
            CROSS JOIN dbo.MTF_BIN_CAPACITY b
            LEFT JOIN dbo.MTF_DENSITY d ON d.MAJ_CAT = b.MAJ_CAT
            LEFT JOIN (
                SELECT MAJ_CAT_NM, MAX(SSN) AS SSN
                FROM dbo.TRF_PRODUCT_HIERARCHY
                GROUP BY MAJ_CAT_NM
            ) ph ON ph.MAJ_CAT_NM = b.MAJ_CAT
            WHERE (s.STATUS IS NULL OR s.STATUS NOT IN ('CLOSED','INACTIVE'))
            {store_f} {cat_f}
        """)
        combos = to_dicts(cursor)
        if not combos:
            upd(status='error', error_msg='No store × category combos found'); return

        upd(combos=len(combos), stage='loading sale/disp data')

        cm_cols = ', '.join([f'CM_{n}' for n in range(12)])
        sale_parts = []
        if st_cd:   sale_parts.append(f"ST_CD = '{safe(st_cd)}'")
        if maj_cat: sale_parts.append(f"MAJ_CAT = '{safe(maj_cat)}'")
        w_sale = ('WHERE ' + ' AND '.join(sale_parts)) if sale_parts else ''

        cursor.execute(f"SELECT ST_CD, MAJ_CAT, SSN, {cm_cols} FROM dbo.MTF_SALE_QTY {w_sale}")
        sale_map, disp_map = build_month_maps(
            to_dicts(cursor),
            (cursor.execute(f"SELECT ST_CD, MAJ_CAT, SSN, {cm_cols} FROM dbo.MTF_REVISED_DISP_QTY_WIDE {w_sale}") or to_dicts(cursor))
        )

        upd(stage='loading stock & cover days')

        stk_w_parts = []
        if st_cd:   stk_w_parts.append(f"AND ST_CD = '{safe(st_cd)}'")
        if maj_cat: stk_w_parts.append(f"AND MAJ_CAT = '{safe(maj_cat)}'")
        cursor.execute(f"""
            SELECT ST_CD, MAJ_CAT, STK_QTY FROM dbo.MTF_STORE_STOCK
            WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM dbo.MTF_STORE_STOCK)
            {' '.join(stk_w_parts)}
        """)
        stk_map = {}
        for row in to_dicts(cursor):
            stk_map.setdefault(row['ST_CD'], {})[row['MAJ_CAT']] = float(row.get('STK_QTY') or 0)

        cov_w = (f"WHERE ST_CD = '{safe(st_cd)}'") if st_cd else ''
        cursor.execute(f"SELECT ST_CD, {', '.join([f'CM_{n}' for n in range(12)])} FROM dbo.MTF_STORE_COVER_DAYS {cov_w}")
        cover_map = {}
        for row in to_dicts(cursor):
            cover_map[row['ST_CD']] = [float(row.get(f'CM_{n}') or 30) for n in range(12)]

        upd(stage='deleting existing rows')
        del_parts = [f"MONTH_ID BETWEEN {start_month} AND {end_month}"]
        if st_cd:   del_parts.append(f"ST_CD = '{safe(st_cd)}'")
        if maj_cat: del_parts.append(f"MAJ_CAT = '{safe(maj_cat)}'")
        cursor.execute(f"DELETE FROM dbo.MTF_IN_PLAN WHERE {' AND '.join(del_parts)}")
        conn.commit()

        full_run = not st_cd and not maj_cat
        if full_run:
            upd(stage='dropping index for bulk insert')
            try:
                cursor.execute("DROP INDEX IF EXISTS IX_MTF_IN_PLAN_FILTER ON dbo.MTF_IN_PLAN")
                conn.commit()
            except Exception: pass

        upd(stage='computing & inserting')
        COMBO_CHUNK = 500
        total = 0
        for i in range(0, len(combos), COMBO_CHUNK):
            chunk = combos[i:i + COMBO_CHUNK]
            rows = compute_transfer_in_month(
                months=months, combos=chunk,
                sale_map=sale_map, disp_map=disp_map,
                stk_map=stk_map, cover_map=cover_map,
                created_by=created_by,
            )
            total += _bulk_insert(conn, rows)
            pct = round(100 * (i + len(chunk)) / len(combos))
            upd(rows_done=total, pct=pct)

        if full_run:
            upd(stage='rebuilding index')
            try:
                cursor.execute("CREATE INDEX IX_MTF_IN_PLAN_FILTER ON dbo.MTF_IN_PLAN (CAL_YEAR, CAL_MONTH, ST_CD, MAJ_CAT, RDC_CD)")
                conn.commit()
            except Exception: pass

        elapsed = int((time.time() - t0) * 1000)
        upd(status='done', stage='done', total_rows=total, rows_done=total, pct=100, elapsed_ms=elapsed)

    except Exception as e:
        upd(status='error', error_msg=str(e)[:500])
    finally:
        cursor.close()
        conn.close()


@router.post('/transfer-in-month')
def execute_transfer_in_month(req: MtfInRequest):
    conn = get_connection()
    _ensure_jobs_table(conn)

    is_full_run = not req.stCd and not req.majCat

    if not is_full_run:
        # Filtered run — execute synchronously (small data set, < 5 min)
        t0 = time.time()
        cursor = conn.cursor()
        try:
            cursor.execute(f"""
                SELECT MONTH_ID, CAL_YEAR, CAL_MONTH, MONTH_NM, MONTH_SEQ, MN_ST_DT, MN_END_DT
                FROM dbo.MTF_MONTH_CALENDAR
                WHERE MONTH_ID BETWEEN {req.startMonthId} AND {req.endMonthId}
                ORDER BY MONTH_ID
            """)
            months = _rows_to_dicts(cursor)
            if not months:
                return {'ok': False, 'error': 'No months found in range'}

            store_f = f"AND s.ST_CD = '{_safe_str(req.stCd)}'" if req.stCd else ''
            cat_f   = f"AND b.MAJ_CAT = '{_safe_str(req.majCat)}'" if req.majCat else ''
            cursor.execute(f"""
                SELECT s.ST_CD, s.ST_NM, s.RDC_CD, s.RDC_NM, ph.SSN, s.AREA, s.OP_DATE, s.STATUS,
                       b.MAJ_CAT, b.BIN_CAP, b.BIN_CAP_DC_TEAM,
                       ISNULL(d.ACC_DENSITY, 1) AS ACC_DENSITY,
                       ISNULL(d.AVG_DENSITY, 0) AS AVG_DENSITY
                FROM dbo.TRF_STORE_MASTER s
                CROSS JOIN dbo.MTF_BIN_CAPACITY b
                LEFT JOIN dbo.MTF_DENSITY d ON d.MAJ_CAT = b.MAJ_CAT
                LEFT JOIN (
                    SELECT MAJ_CAT_NM, MAX(SSN) AS SSN
                    FROM dbo.TRF_PRODUCT_HIERARCHY
                    GROUP BY MAJ_CAT_NM
                ) ph ON ph.MAJ_CAT_NM = b.MAJ_CAT
                WHERE (s.STATUS IS NULL OR s.STATUS NOT IN ('CLOSED','INACTIVE'))
                {store_f} {cat_f}
            """)
            combos = _rows_to_dicts(cursor)
            if not combos:
                return {'ok': False, 'error': 'No store × category combos found'}

            cm_cols = ', '.join([f'CM_{n}' for n in range(12)])
            sale_parts = []
            if req.stCd:   sale_parts.append(f"ST_CD = '{_safe_str(req.stCd)}'")
            if req.majCat: sale_parts.append(f"MAJ_CAT = '{_safe_str(req.majCat)}'")
            w = ('WHERE ' + ' AND '.join(sale_parts)) if sale_parts else ''
            cursor.execute(f"SELECT ST_CD, MAJ_CAT, SSN, {cm_cols} FROM dbo.MTF_SALE_QTY {w}")
            sale_records = _rows_to_dicts(cursor)
            cursor.execute(f"SELECT ST_CD, MAJ_CAT, SSN, {cm_cols} FROM dbo.MTF_REVISED_DISP_QTY_WIDE {w}")
            disp_records = _rows_to_dicts(cursor)
            sale_map, disp_map = build_month_maps(sale_records, disp_records)

            stk_w = []
            if req.stCd:   stk_w.append(f"AND ST_CD = '{_safe_str(req.stCd)}'")
            if req.majCat: stk_w.append(f"AND MAJ_CAT = '{_safe_str(req.majCat)}'")
            cursor.execute(f"""
                SELECT ST_CD, MAJ_CAT, STK_QTY FROM dbo.MTF_STORE_STOCK
                WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM dbo.MTF_STORE_STOCK)
                {' '.join(stk_w)}
            """)
            stk_map = {}
            for row in _rows_to_dicts(cursor):
                stk_map.setdefault(row['ST_CD'], {})[row['MAJ_CAT']] = float(row.get('STK_QTY') or 0)

            cov_w = (f"WHERE ST_CD = '{_safe_str(req.stCd)}'") if req.stCd else ''
            cursor.execute(f"SELECT ST_CD, {', '.join([f'CM_{n}' for n in range(12)])} FROM dbo.MTF_STORE_COVER_DAYS {cov_w}")
            cover_map = {}
            for row in _rows_to_dicts(cursor):
                cover_map[row['ST_CD']] = [float(row.get(f'CM_{n}') or 30) for n in range(12)]

            del_parts = [f"MONTH_ID BETWEEN {req.startMonthId} AND {req.endMonthId}"]
            if req.stCd:   del_parts.append(f"ST_CD = '{_safe_str(req.stCd)}'")
            if req.majCat: del_parts.append(f"MAJ_CAT = '{_safe_str(req.majCat)}'")
            cursor.execute(f"DELETE FROM dbo.MTF_IN_PLAN WHERE {' AND '.join(del_parts)}")
            conn.commit()

            rows = compute_transfer_in_month(
                months=months, combos=combos,
                sale_map=sale_map, disp_map=disp_map,
                stk_map=stk_map, cover_map=cover_map,
                created_by=req.createdBy,
            )
            inserted = _bulk_insert(conn, rows)
            elapsed = int((time.time() - t0) * 1000)
            return {'ok': True, 'rows': inserted, 'months': len(months), 'combos': len(combos), 'elapsed_ms': elapsed}
        finally:
            cursor.close()
            conn.close()

    # Full run — spawn subprocess so uvicorn stays responsive
    job_id = str(uuid.uuid4())
    cursor = conn.cursor()
    cursor.execute("""
        INSERT INTO dbo.MTF_COMPUTE_JOBS (JOB_ID, JOB_TYPE, STATUS, STAGE, PCT, ROWS_DONE, COMBOS)
        VALUES (?, 'TRF_IN', 'running', 'starting', 0, 0, 0)
    """, [job_id])
    conn.commit()
    cursor.close()
    conn.close()

    # Spawn a separate Python process — completely isolated from uvicorn
    script = os.path.join(os.path.dirname(__file__), '..', 'worker', 'run_trf_in.py')
    script = os.path.normpath(script)
    req_json = json.dumps({
        'startMonthId': req.startMonthId,
        'endMonthId':   req.endMonthId,
        'stCd':         req.stCd,
        'majCat':       req.majCat,
        'createdBy':    req.createdBy,
    })
    log_dir = os.path.join(os.path.dirname(__file__), '..', '..', 'logs')
    os.makedirs(log_dir, exist_ok=True)
    log_path = os.path.join(log_dir, f'trf_in_{job_id}.log')
    log_fh = open(log_path, 'w')
    subprocess.Popen(
        [sys.executable, script, job_id, req_json],
        stdout=log_fh,
        stderr=log_fh,
    )
    logger.info(f"[mtf-trfin] Full run started: job_id={job_id}, log={log_path}")
    return {'ok': True, 'async': True, 'job_id': job_id}


@router.get('/transfer-in-month/status/{job_id}')
def get_job_status(job_id: str):
    conn = get_connection()
    try:
        _ensure_jobs_table(conn)
        cursor = conn.cursor()
        cursor.execute("""
            SELECT STATUS, STAGE, PCT, ROWS_DONE, COMBOS, TOTAL_ROWS, ELAPSED_MS, ERROR_MSG
            FROM dbo.MTF_COMPUTE_JOBS WHERE JOB_ID = ?
        """, [job_id])
        row = cursor.fetchone()
        if not row:
            return {'ok': False, 'error': 'Job not found'}
        cols = ['status','stage','pct','rows_done','combos','rows','elapsed_ms','error']
        job = dict(zip(cols, row))
        return {'ok': True, **job}
    finally:
        conn.close()
