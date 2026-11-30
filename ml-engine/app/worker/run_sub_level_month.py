"""
Standalone worker script for Monthly Sub-Level Plan computation.
Runs as a subprocess spawned by POST /compute/sub-level-month (runInBackground=true).
Usage: python run_sub_level_month.py <job_id> <req_json>

Reuses the SAME dbo.MTF_COMPUTE_JOBS table as run_trf_in.py, so the header
notification bell (kind='trf_in' in the /api/saleplan/jobs aggregator) picks
up sub-level runs automatically with zero bell-side changes.
"""
import sys
import os
import json

# Add ml-engine root to path
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..'))

from dotenv import load_dotenv
load_dotenv(os.path.join(os.path.dirname(__file__), '..', '..', '.env'))

import pyodbc
from app.routes.sub_level_month_compute import SubLevelMonthRequest, _run_sub_level_compute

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


def upd(conn, job_id, **kw):
    sets = ', '.join(f"{k.upper()} = ?" for k in kw)
    vals = list(kw.values()) + [job_id]
    conn.cursor().execute(
        f"UPDATE dbo.MTF_COMPUTE_JOBS SET {sets}, UPDATED_AT = GETDATE() WHERE JOB_ID = ?", vals)
    conn.commit()


def main(job_id, req_dict):
    try:
        conn = pyodbc.connect(CONN_STR)
    except Exception as e:
        print(f"[run_sub_level_month] DB CONNECT ERROR: {e}", file=sys.stderr)
        try:
            conn2 = pyodbc.connect(CONN_STR)
            upd(conn2, job_id, status='error', error_msg=f'DB connect failed: {str(e)[:400]}')
            conn2.close()
        except Exception:
            pass
        return

    try:
        req = SubLevelMonthRequest(**req_dict)
        result = _run_sub_level_compute(
            req, conn,
            on_progress=lambda pct, stage: upd(conn, job_id, pct=pct, stage=stage),
        )
        if result.get('ok'):
            trf, pp = result.get('trfRows', 0), result.get('ppRows', 0)
            upd(conn, job_id, status='done', stage=f"done — trf={trf} pp={pp}",
                pct=100, rows_done=trf + pp, elapsed_ms=result.get('elapsed_ms'))
            print(f"[run_sub_level_month] DONE — trf={trf} pp={pp} in {result.get('elapsed_ms')}ms")
        else:
            upd(conn, job_id, status='error', error_msg=str(result.get('error'))[:500])
            print(f"[run_sub_level_month] ERROR: {result.get('error')}", file=sys.stderr)
    except Exception as e:
        try:
            upd(conn, job_id, status='error', error_msg=str(e)[:500])
        except Exception:
            pass
        print(f"[run_sub_level_month] ERROR: {e}", file=sys.stderr)
    finally:
        try:
            conn.close()
        except Exception:
            pass


if __name__ == '__main__':
    job_id_arg  = sys.argv[1]
    req_json    = json.loads(sys.argv[2])
    main(job_id_arg, req_json)
