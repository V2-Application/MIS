"""
Standalone worker script for Monthly TRF IN Plan computation.
Runs as a subprocess spawned by the FastAPI route.
Usage: python run_trf_in.py <job_id> <req_json>
"""
import sys
import os
import json
import time
import re
import shutil
import tempfile
import subprocess

# Add ml-engine root to path
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..'))

from dotenv import load_dotenv
load_dotenv(os.path.join(os.path.dirname(__file__), '..', '..', '.env'))

import pyodbc
from app.algorithms.transfer_in_month import compute_transfer_in_month, build_month_maps

DB_SERVER   = os.getenv('DB_SERVER')
DB_DATABASE = os.getenv('DB_DATABASE')
DB_USER     = os.getenv('DB_USER')
DB_PASSWORD = os.getenv('DB_PASSWORD')

CONN_STR = (
    f"DRIVER={{ODBC Driver 17 for SQL Server}};"
    f"SERVER={DB_SERVER};"
    f"DATABASE={DB_DATABASE};"
    f"UID={DB_USER};"
    f"PWD={DB_PASSWORD};"
    f"TrustServerCertificate=yes;"
)

# bcp utility for minimally-logged bulk load (heap + TABLOCK + SIMPLE recovery).
# Falls back to fast_executemany if bcp is unavailable or fails (e.g. on a server
# without the SQL Client tools).
BCP_EXE = (os.getenv('BCP_PATH') or shutil.which('bcp')
           or r"C:\Program Files\Microsoft SQL Server\Client SDK\ODBC\170\Tools\Binn\bcp.exe")

MTF_COLS = [
    'ST_CD','ST_NM','RDC_CD','MAJ_CAT','SSN',
    'MONTH_ID','MN_ST_DT','MN_END_DT','CAL_YEAR','CAL_MONTH','MONTH_NM',
    'BGT_DISP_CL_Q','BGT_DISP_OPT',
    'COVER_DAYS_CM1','COVER_DAYS_CM2','COVER_SALE_QTY',
    'BGT_ST_CL_MBQ','BGT_DISP_OPT_MBQ',
    'OP_STK','NT_ACT_Q','NET_BGT_CF',
    'CM_SALE_Q','CM1_SALE_Q','CM2_SALE_Q',
    'TRF_IN_STK_Q','TRF_IN_OPT_CNT','TRF_IN_OPT_MBQ','DC_MBQ',
    'BGT_CL_STK','BGT_NT_ACT_Q','NET_ST_CL_STK_Q',
    'ST_CL_EXCESS_Q','ST_CL_SHORT_Q',
    'CREATED_AT','CREATED_BY',
]


def to_dicts(cursor):
    cols = [col[0] for col in cursor.description]
    return [dict(zip(cols, row)) for row in cursor.fetchall()]


def _bulk_insert_fem(conn, rows, batch_size=5000):
    # Fallback: cursor.fast_executemany (~5-6k rows/s on this server). Used when
    # bcp is unavailable/fails.
    if not rows:
        return 0
    cur = conn.cursor()
    cur.fast_executemany = True
    ph  = ', '.join(['?' for _ in MTF_COLS])
    sql = f"INSERT INTO dbo.MTF_IN_PLAN ({', '.join(MTF_COLS)}) VALUES ({ph})"
    total = 0
    for i in range(0, len(rows), batch_size):
        batch  = rows[i:i + batch_size]
        params = [tuple(r.get(c) for c in MTF_COLS) for r in batch]
        cur.executemany(sql, params)
        conn.commit()
        total += len(batch)
    cur.close()
    return total


# ── bcp bulk-load path (minimally-logged; ~15-17k rows/s) ─────────────────
_PHYS_COLS = None   # [(name, data_type)] in physical order of MTF_IN_PLAN
_FMT_PATH  = None   # cached bcp format file


def _ensure_bcp_meta(conn):
    """Cache MTF_IN_PLAN's physical column order + a generated bcp format file."""
    global _PHYS_COLS, _FMT_PATH
    if _PHYS_COLS is None:
        cur = conn.cursor()
        cur.execute("""
            SELECT COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS
            WHERE TABLE_SCHEMA='dbo' AND TABLE_NAME='MTF_IN_PLAN'
            ORDER BY ORDINAL_POSITION
        """)
        _PHYS_COLS = [(r[0], r[1]) for r in cur.fetchall()]
        cur.close()
    if _FMT_PATH is None or not os.path.exists(_FMT_PATH):
        fmt = tempfile.mktemp(suffix='.fmt')
        r = subprocess.run(
            [BCP_EXE, f"{DB_DATABASE}.dbo.MTF_IN_PLAN", "format", "nul", "-c",
             "-t", "\t", "-r", "\n", "-f", fmt,
             "-S", DB_SERVER, "-U", DB_USER, "-P", DB_PASSWORD],
            capture_output=True, text=True)
        if r.returncode != 0 or not os.path.exists(fmt):
            raise RuntimeError(f"bcp format-file generation failed: {r.stdout} {r.stderr}")
        _FMT_PATH = fmt
    return _PHYS_COLS, _FMT_PATH


_INT_TYPES = ('int', 'bigint', 'smallint', 'tinyint')
_DEC_TYPES = ('decimal', 'numeric', 'money', 'smallmoney', 'float', 'real')


def _fmt_val(name, dtype, row):
    v = row.get(name)
    if v is None:
        return '0' if dtype in (_INT_TYPES + _DEC_TYPES) else ''
    if dtype in _DEC_TYPES:
        # 4dp matches the DECIMAL(18,4) scale — same value SQL Server would store,
        # and avoids long Python float reprs (e.g. 0.0024799999999999996) that
        # overflow the bcp char field ("String data, right truncation").
        return f"{float(v):.4f}"
    if dtype in _INT_TYPES:
        return str(int(v))
    if dtype == 'date':
        return v.strftime('%Y-%m-%d') if hasattr(v, 'strftime') else str(v)[:10]
    if dtype in ('datetime', 'datetime2', 'smalldatetime'):
        return v.strftime('%Y-%m-%d %H:%M:%S') if hasattr(v, 'strftime') else str(v)[:19]
    s = str(v)
    if '\t' in s or '\n' in s or '\r' in s:
        s = s.replace('\t', ' ').replace('\r', ' ').replace('\n', ' ')
    return s


def _bulk_insert_bcp(conn, rows):
    phys, fmt = _ensure_bcp_meta(conn)
    dat  = tempfile.mktemp(suffix='.dat')
    errf = dat + '.err'
    try:
        with open(dat, 'w', encoding='utf-8', newline='') as f:
            f.writelines('\t'.join(_fmt_val(n, t, r) for n, t in phys) + '\n' for r in rows)
        cmd = [BCP_EXE, f"{DB_DATABASE}.dbo.MTF_IN_PLAN", "in", dat, "-f", fmt, "-e", errf,
               "-S", DB_SERVER, "-U", DB_USER, "-P", DB_PASSWORD, "-h", "TABLOCK", "-b", "100000"]
        res = subprocess.run(cmd, capture_output=True, text=True)
        m = re.search(r'(\d+)\s+rows copied', res.stdout or '')
        copied = int(m.group(1)) if m else -1
        if res.returncode != 0 or copied != len(rows):
            err = ''
            try: err = open(errf).read()[:300]
            except Exception: pass
            raise RuntimeError(f"bcp loaded {copied}/{len(rows)} (rc={res.returncode}): "
                               f"{(res.stdout or '').strip()[-200:]} {err}")
        return copied
    finally:
        for p in (dat, errf):
            try: os.remove(p)
            except Exception: pass


def bulk_insert(conn, rows, batch_size=5000):
    # Prefer bcp (minimally-logged bulk load); fall back to fast_executemany on any
    # failure so the run always completes.
    if not rows:
        return 0
    try:
        return _bulk_insert_bcp(conn, rows)
    except Exception as e:
        print(f"[run_trf_in] bcp load failed ({e}); falling back to fast_executemany", file=sys.stderr)
        return _bulk_insert_fem(conn, rows, batch_size)


def upd(conn, job_id, **kw):
    sets = ', '.join(f"{k.upper()} = ?" for k in kw)
    vals = list(kw.values()) + [job_id]
    conn.cursor().execute(
        f"UPDATE dbo.MTF_COMPUTE_JOBS SET {sets}, UPDATED_AT = GETDATE() WHERE JOB_ID = ?", vals)
    conn.commit()


def safe(s):
    return str(s or '').replace("'", "''")


def main(job_id, req):
    t0 = time.time()

    start_month = req['startMonthId']
    end_month   = req['endMonthId']
    st_cd       = req.get('stCd')
    maj_cat     = req.get('majCat')
    created_by  = req.get('createdBy') or 'system'

    try:
        conn = pyodbc.connect(CONN_STR)
    except Exception as e:
        print(f"[run_trf_in] DB CONNECT ERROR: {e}", file=sys.stderr)
        try:
            conn2 = pyodbc.connect(CONN_STR)
            upd(conn2, job_id, status='error', error_msg=f'DB connect failed: {str(e)[:400]}')
            conn2.close()
        except Exception: pass
        return

    cursor = conn.cursor()
    try:
        upd(conn, job_id, stage='loading months', pct=2)
        cursor.execute(f"""
            SELECT MONTH_ID, CAL_YEAR, CAL_MONTH, MONTH_NM, MONTH_SEQ, MN_ST_DT, MN_END_DT
            FROM dbo.MTF_MONTH_CALENDAR
            WHERE MONTH_ID BETWEEN {start_month} AND {end_month}
            ORDER BY MONTH_ID
        """)
        months = to_dicts(cursor)
        if not months:
            upd(conn, job_id, status='error', error_msg='No months found in range'); return

        upd(conn, job_id, stage='loading combos', pct=5)
        store_f = f"AND s.ST_CD = '{safe(st_cd)}'" if st_cd else ''
        cat_f   = f"AND b.MAJ_CAT = '{safe(maj_cat)}'" if maj_cat else ''
        cursor.execute(f"""
            SELECT s.ST_CD, s.ST_NM, s.RDC_CD, s.RDC_NM, s.AREA, s.OP_DATE, s.STATUS,
                   b.MAJ_CAT, b.BIN_CAP, b.BIN_CAP_DC_TEAM,
                   ISNULL(ph.SSN, 'OC') AS SSN,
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
            upd(conn, job_id, status='error', error_msg='No store × category combos found'); return

        upd(conn, job_id, combos=len(combos), stage='loading sale/disp data', pct=12)

        cm_cols = ', '.join([f'CM_{n}' for n in range(12)])
        sale_parts = []
        if st_cd:   sale_parts.append(f"ST_CD = '{safe(st_cd)}'")
        if maj_cat: sale_parts.append(f"MAJ_CAT = '{safe(maj_cat)}'")
        w = ('WHERE ' + ' AND '.join(sale_parts)) if sale_parts else ''

        cursor.execute(f"SELECT ST_CD, MAJ_CAT, SSN, {cm_cols} FROM dbo.MTF_SALE_QTY {w}")
        sale_records = to_dicts(cursor)
        cursor.execute(f"SELECT ST_CD, MAJ_CAT, SSN, {cm_cols} FROM dbo.MTF_REVISED_DISP_QTY_WIDE {w}")
        disp_records = to_dicts(cursor)
        sale_map, disp_map = build_month_maps(sale_records, disp_records)

        upd(conn, job_id, stage='loading stock & cover days', pct=18)
        stk_w = []
        if st_cd:   stk_w.append(f"AND ST_CD = '{safe(st_cd)}'")
        if maj_cat: stk_w.append(f"AND MAJ_CAT = '{safe(maj_cat)}'")
        cursor.execute(f"""
            SELECT ST_CD, MAJ_CAT, STK_QTY FROM dbo.MTF_STORE_STOCK
            WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM dbo.MTF_STORE_STOCK)
            {' '.join(stk_w)}
        """)
        stk_map = {}
        for row in to_dicts(cursor):
            stk_map.setdefault(row['ST_CD'], {})[row['MAJ_CAT']] = float(row.get('STK_QTY') or 0)

        cov_w = (f"WHERE ST_CD = '{safe(st_cd)}'") if st_cd else ''
        cursor.execute(f"SELECT ST_CD, {cm_cols} FROM dbo.MTF_STORE_COVER_DAYS {cov_w}")
        cover_map = {}
        for row in to_dicts(cursor):
            cover_map[row['ST_CD']] = [float(row.get(f'CM_{n}') or 30) for n in range(12)]

        upd(conn, job_id, stage='clearing existing rows', pct=20)
        full_run = not st_cd and not maj_cat
        # A full run replaces the entire table, so TRUNCATE (minimally logged, near-instant)
        # instead of a fully-logged ~1 GB DELETE — but only when nothing falls outside the
        # requested month range. Partial-range or filtered runs keep the scoped DELETE so
        # other months / stores / categories are preserved.
        t_del = time.time()
        if full_run:
            cursor.execute(
                "SELECT COUNT(*) FROM dbo.MTF_IN_PLAN WHERE MONTH_ID NOT BETWEEN ? AND ?",
                [start_month, end_month])
            outside = cursor.fetchone()[0]
        else:
            outside = 1   # filtered run: never truncate
        if full_run and outside == 0:
            cursor.execute("TRUNCATE TABLE dbo.MTF_IN_PLAN")
            print("[run_trf_in] TRUNCATE MTF_IN_PLAN (full-table replace)")
        else:
            del_parts = [f"MONTH_ID BETWEEN {start_month} AND {end_month}"]
            if st_cd:   del_parts.append(f"ST_CD = '{safe(st_cd)}'")
            if maj_cat: del_parts.append(f"MAJ_CAT = '{safe(maj_cat)}'")
            cursor.execute(f"DELETE FROM dbo.MTF_IN_PLAN WHERE {' AND '.join(del_parts)}")
        conn.commit()
        print(f"[run_trf_in] clear stage: {time.time() - t_del:.1f}s")

        if full_run:
            upd(conn, job_id, stage='dropping index', pct=22)
            try:
                cursor.execute("DROP INDEX IF EXISTS IX_MTF_IN_PLAN_FILTER ON dbo.MTF_IN_PLAN")
                conn.commit()
                print("[run_trf_in] dropped IX_MTF_IN_PLAN_FILTER for bulk insert")
            except Exception as e:
                print(f"[run_trf_in] WARN: could not drop IX_MTF_IN_PLAN_FILTER ({e}) — inserts will maintain it", file=sys.stderr)

        upd(conn, job_id, stage='computing & inserting', pct=22)
        # Larger chunk so each bcp invocation loads ~48k rows (4000 combos x 12
        # months), amortizing bcp's per-call spawn overhead.
        CHUNK = 4000
        total = 0
        t_ins = time.time()
        for i in range(0, len(combos), CHUNK):
            chunk = combos[i:i + CHUNK]
            rows = compute_transfer_in_month(
                months=months, combos=chunk,
                sale_map=sale_map, disp_map=disp_map,
                stk_map=stk_map, cover_map=cover_map,
                created_by=created_by,
            )
            total += bulk_insert(conn, rows)
            pct = round(22 + 78 * (i + len(chunk)) / len(combos))
            upd(conn, job_id, rows_done=total, pct=pct)
        print(f"[run_trf_in] compute+insert stage: {time.time() - t_ins:.1f}s ({total} rows)")

        if full_run:
            upd(conn, job_id, stage='rebuilding index')
            t_idx = time.time()
            try:
                cursor.execute("CREATE INDEX IX_MTF_IN_PLAN_FILTER ON dbo.MTF_IN_PLAN (CAL_YEAR, CAL_MONTH, ST_CD, MAJ_CAT, RDC_CD)")
                conn.commit()
                print(f"[run_trf_in] rebuilt IX_MTF_IN_PLAN_FILTER: {time.time() - t_idx:.1f}s")
            except Exception as e:
                print(f"[run_trf_in] WARN: could not rebuild IX_MTF_IN_PLAN_FILTER ({e})", file=sys.stderr)

        elapsed = int((time.time() - t0) * 1000)
        upd(conn, job_id, status='done', stage='done', total_rows=total, rows_done=total, pct=100, elapsed_ms=elapsed)
        print(f"[run_trf_in] DONE — {total} rows in {elapsed}ms")

    except Exception as e:
        try: upd(conn, job_id, status='error', error_msg=str(e)[:500])
        except Exception: pass
        print(f"[run_trf_in] ERROR: {e}", file=sys.stderr)
    finally:
        try: cursor.close()
        except Exception: pass
        try: conn.close()
        except Exception: pass


if __name__ == '__main__':
    job_id   = sys.argv[1]
    req_dict = json.loads(sys.argv[2])
    main(job_id, req_dict)
