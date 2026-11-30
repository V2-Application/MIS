"""
Monthly Purchase Plan route — POST /compute/purchase-plan-month
Called by Node.js planning-service when frontend triggers POST /api/pp-month/execute.
Requires MTF_IN_PLAN to be populated first.
Aggregates TRF_IN_STK_Q, BGT_DISP_CL_Q, BGT_ST_CL_MBQ, NET_ST_CL_STK_Q,
ST_CL_EXCESS_Q, ST_CL_SHORT_Q from MTF_IN_PLAN by RDC × MAJ_CAT × MONTH_ID.
Loads one extra month beyond endMonthId to support JAN_TRF_OUT_Q.
"""
import logging
import time
import uuid
import threading
from typing import Optional

from fastapi import APIRouter
from pydantic import BaseModel

from ..db import get_connection
from ..algorithms.purchase_plan_month import compute_purchase_plan_month
from .transfer_in_month import _ensure_jobs_table  # reuse MTF_COMPUTE_JOBS table

logger = logging.getLogger(__name__)
router = APIRouter()

MTF_PP_COLS = [
    'RDC_CD','RDC_NM','MAJ_CAT','SSN',
    'MONTH_ID','MN_ST_DT','MN_END_DT','CAL_YEAR','CAL_MONTH','MONTH_NM',
    # algorithm columns — order matches DC PUR ALGO.xlsx PURCHASE sheet
    'DC_STK_Q','GRT_STK_Q','S_GRT_STK_Q',
    'BIN_CAP_DC_TEAM','BIN_CAP',
    'BGT_DISP_CL_Q',                                      # col 3
    'CM_SALE_Q','CM1_SALE_Q','CM2_SALE_Q','CM3_SALE_Q',   # col 4-7
    'BGT_ST_OP_MBQ',                                      # col 8
    'NET_ST_OP_STK_Q',                                    # col 9 (NEW)
    'BGT_DC_OP_STK_Q','NT_ACT_Q','BGT_CF_STK_Q',          # col 10-11
    'TTL_GRT_STK_Q','OP_GRT_STK_Q','NT_ACT_STK',           # col 12-14
    'GRT_CONS_PCT','GRT_CONS_Q',                          # col 15-16
    'PP_NET_BGT_CF_STK_Q',                                # col 17
    'CM_TRF_OUT_Q','CM+1_TRF_OUT_Q','TTL_TRF_OUT_Q',      # col 18-20
    'BGT_ST_CL_MBQ','NET_BGT_ST_CL_STK_Q',               # col 21-22
    'NET_SSNL_CL_STK_Q',                                  # col 23
    'BGT_DC_MBQ',                                         # col 24 (MBQ-SALE: 4-mo sum)
    'BGT_DC_CL_MBQ',                                      # col 25 (NEW: MIN(TRF, MBQ))
    'BGT_DC_CL_STK_Q','BGT_PUR_Q_INIT',                   # col 26-27
    'POS_PO_RAISED','NEG_PO_RAISED',                      # col 28-29
    'BGT_CO_CL_STK_Q',                                    # col 30 (NEW)
    'DC_STK_EXCESS_Q','DC_STK_SHORT_Q',                   # col 31-32
    'ST_STK_EXCESS_Q','ST_STK_SHORT_Q',                   # col 33-34
    'CO_STK_EXCESS_Q','CO_STK_SHORT_Q',                   # col 35-36 (NEW)
    'DEL_PEND_Q','GRT_BIN_REQ',
    'CREATED_AT','CREATED_BY',
]


class MtfPPRequest(BaseModel):
    startMonthId: int
    endMonthId: int
    rdcCd: Optional[str] = None
    majCat: Optional[str] = None
    createdBy: Optional[str] = 'system'
    async_job: Optional[bool] = False   # run in a background thread, tracked in MTF_COMPUTE_JOBS


def _safe_str(s):
    return str(s or '').replace("'", "''")


def _rows_to_dicts(cursor):
    cols = [col[0] for col in cursor.description]
    return [dict(zip(cols, row)) for row in cursor.fetchall()]


def _bulk_insert(conn, rows, batch_size=500):
    if not rows:
        return 0
    cursor = conn.cursor()
    placeholders = ', '.join(['?' for _ in MTF_PP_COLS])
    col_list = ', '.join(f'[{c}]' for c in MTF_PP_COLS)
    sql = f"INSERT INTO dbo.MTF_PP_PLAN ({col_list}) VALUES ({placeholders})"
    total = 0
    for i in range(0, len(rows), batch_size):
        batch = rows[i:i + batch_size]
        params = [tuple(r.get(c) for c in MTF_PP_COLS) for r in batch]
        cursor.executemany(sql, params)
        conn.commit()
        total += len(batch)
    cursor.close()
    return total


def _set_pp_job(job_id, **fields):
    conn = get_connection()
    try:
        sets = ', '.join(f"{k.upper()} = ?" for k in fields)
        vals = list(fields.values()) + [job_id]
        conn.cursor().execute(
            f"UPDATE dbo.MTF_COMPUTE_JOBS SET {sets}, UPDATED_AT = GETDATE() WHERE JOB_ID = ?", vals)
        conn.commit()
    finally:
        conn.close()


@router.post('/purchase-plan-month')
def execute_purchase_plan_month(req: MtfPPRequest):
    # Background mode: record a MTF_COMPUTE_JOBS row (JOB_TYPE='PURCHASE') and run in a
    # daemon thread so uvicorn stays responsive and the user can navigate away.
    if req.async_job:
        job_id = str(uuid.uuid4())
        conn = get_connection()
        try:
            _ensure_jobs_table(conn)
            conn.cursor().execute("""
                INSERT INTO dbo.MTF_COMPUTE_JOBS (JOB_ID, JOB_TYPE, STATUS, STAGE, PCT, ROWS_DONE, COMBOS)
                VALUES (?, 'PURCHASE', 'running', 'starting', 0, 0, 0)
            """, [job_id])
            conn.commit()
        finally:
            conn.close()

        def _worker():
            t0 = time.time()
            try:
                res = _run_pp(req)
                if res.get('ok'):
                    _set_pp_job(job_id, STATUS='done', STAGE='done', PCT=100,
                                ROWS_DONE=res.get('rows', 0), TOTAL_ROWS=res.get('rows', 0),
                                COMBOS=res.get('combos', 0), ELAPSED_MS=int((time.time() - t0) * 1000))
                else:
                    _set_pp_job(job_id, STATUS='error', STAGE='error', ERROR_MSG=str(res.get('error', 'failed'))[:4000])
            except Exception as e:
                logger.error(f"[mtf-pp/job {job_id}] failed: {e}", exc_info=True)
                _set_pp_job(job_id, STATUS='error', STAGE='error', ERROR_MSG=str(e)[:4000])

        threading.Thread(target=_worker, daemon=True).start()
        logger.info(f"[mtf-pp] background job started: job_id={job_id}")
        return {'ok': True, 'async': True, 'job_id': job_id}

    return _run_pp(req)


def _run_pp(req: MtfPPRequest):
    t0 = time.time()
    conn = get_connection()
    cursor = conn.cursor()

    try:
        # 1. Load months in range
        cursor.execute(f"""
            SELECT MONTH_ID, CAL_YEAR, CAL_MONTH, MONTH_NM, MN_ST_DT, MN_END_DT
            FROM dbo.MTF_MONTH_CALENDAR
            WHERE MONTH_ID BETWEEN {req.startMonthId} AND {req.endMonthId}
            ORDER BY MONTH_ID
        """)
        months = _rows_to_dicts(cursor)
        if not months:
            return {'ok': False, 'error': 'No months found in range'}

        month_ids = [m['MONTH_ID'] for m in months]
        month_id_list = ','.join(str(m) for m in month_ids)

        # 1b. Load one extra month (for JAN_TRF_OUT_Q — next month's TRF)
        cursor.execute(f"""
            SELECT TOP 1 MONTH_ID FROM dbo.MTF_MONTH_CALENDAR
            WHERE MONTH_ID > {req.endMonthId}
            ORDER BY MONTH_ID
        """)
        row = cursor.fetchone()
        next_month_id = row[0] if row else None
        extended_id_list = month_id_list
        if next_month_id:
            extended_id_list = month_id_list + f',{next_month_id}'

        # 2. Load RDC × category combos
        rdc_filter = f"AND s.RDC_CD = '{_safe_str(req.rdcCd)}'" if req.rdcCd else ''
        cat_filter  = f"AND b.MAJ_CAT = '{_safe_str(req.majCat)}'" if req.majCat else ''
        cursor.execute(f"""
            SELECT DISTINCT s.RDC_CD, s.RDC_NM, b.MAJ_CAT, b.BIN_CAP, b.BIN_CAP_DC_TEAM,
                   ph.SSN
            FROM dbo.TRF_STORE_MASTER s
            CROSS JOIN dbo.MTF_BIN_CAPACITY b
            LEFT JOIN dbo.TRF_PRODUCT_HIERARCHY ph ON ph.MAJ_CAT_NM = b.MAJ_CAT
            WHERE s.RDC_CD IS NOT NULL
            AND (s.STATUS IS NULL OR s.STATUS NOT IN ('CLOSED','INACTIVE'))
            {rdc_filter} {cat_filter}
        """)
        combos = _rows_to_dicts(cursor)
        if not combos:
            return {'ok': False, 'error': 'No RDC × category combos found'}

        # 3. Aggregate MTF_IN_PLAN → trf_agg_map {RDC: {CAT: {MONTH_ID: {trf,disp,mbq,net_cl,excess,short}}}}
        trf_filter = f"AND RDC_CD = '{_safe_str(req.rdcCd)}'" if req.rdcCd else ''
        cat_f2      = f"AND MAJ_CAT = '{_safe_str(req.majCat)}'" if req.majCat else ''
        cursor.execute(f"""
            SELECT RDC_CD, MAJ_CAT, MONTH_ID,
                SUM(ISNULL(TRF_IN_STK_Q,   0)) AS TRF_OUT_Q,
                SUM(ISNULL(BGT_DISP_CL_Q,  0)) AS AGG_DISP_CL_Q,
                SUM(ISNULL(BGT_ST_CL_MBQ,  0)) AS AGG_ST_CL_MBQ,
                SUM(ISNULL(NET_ST_CL_STK_Q,0)) AS AGG_NET_ST_CL,
                SUM(ISNULL(ST_CL_EXCESS_Q, 0)) AS AGG_ST_EXCESS,
                SUM(ISNULL(ST_CL_SHORT_Q,  0)) AS AGG_ST_SHORT,
                SUM(ISNULL(NET_BGT_CF,     0)) AS AGG_NET_OP_STK,
                SUM(ISNULL(DC_MBQ,         0)) AS AGG_DC_MBQ
            FROM dbo.MTF_IN_PLAN
            WHERE MONTH_ID IN ({extended_id_list})
            {trf_filter} {cat_f2}
            GROUP BY RDC_CD, MAJ_CAT, MONTH_ID
        """)
        trf_agg_map = {}
        for row in _rows_to_dicts(cursor):
            rdc = row['RDC_CD'] or ''
            cat = row['MAJ_CAT']
            mid = row['MONTH_ID']
            if rdc not in trf_agg_map: trf_agg_map[rdc] = {}
            if cat not in trf_agg_map[rdc]: trf_agg_map[rdc][cat] = {}
            trf_agg_map[rdc][cat][mid] = {
                'trf':    float(row.get('TRF_OUT_Q')      or 0),
                'disp':   float(row.get('AGG_DISP_CL_Q')  or 0),
                'mbq':    float(row.get('AGG_ST_CL_MBQ')  or 0),
                'net_cl': float(row.get('AGG_NET_ST_CL')  or 0),
                'excess': float(row.get('AGG_ST_EXCESS')  or 0),
                'short':  float(row.get('AGG_ST_SHORT')   or 0),
                'net_op': float(row.get('AGG_NET_OP_STK') or 0),
                'dc_mbq': float(row.get('AGG_DC_MBQ')    or 0),
            }

        # 4. RDC-level sale aggregated from stores
        cm_cols = ', '.join([f'SUM(ISNULL(sq.CM_{n}, 0)) AS CM_{n}' for n in range(12)])
        rdc_sale_filter = f"AND s.RDC_CD = '{_safe_str(req.rdcCd)}'" if req.rdcCd else ''
        cat_sale_filter = f"AND sq.MAJ_CAT = '{_safe_str(req.majCat)}'" if req.majCat else ''
        cursor.execute(f"""
            SELECT s.RDC_CD, sq.MAJ_CAT, {cm_cols}
            FROM dbo.MTF_SALE_QTY sq
            JOIN dbo.TRF_STORE_MASTER s ON s.ST_CD = sq.ST_CD
            WHERE s.RDC_CD IS NOT NULL
            AND (s.STATUS IS NULL OR s.STATUS NOT IN ('CLOSED','INACTIVE'))
            {rdc_sale_filter} {cat_sale_filter}
            GROUP BY s.RDC_CD, sq.MAJ_CAT
        """)
        sale_rdc_map = {}
        for row in _rows_to_dicts(cursor):
            rdc = row['RDC_CD'] or ''
            cat = row['MAJ_CAT']
            if rdc not in sale_rdc_map: sale_rdc_map[rdc] = {}
            sale_rdc_map[rdc][cat] = [float(row.get(f'CM_{n}') or 0) for n in range(12)]

        # 5. DC stock (latest snap per RDC × category)
        cursor.execute("""
            SELECT RDC_CD, MAJ_CAT, DC_STK_Q, GRT_STK_Q FROM dbo.MTF_DC_STOCK
            WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM dbo.MTF_DC_STOCK)
        """)
        dc_stk_map = {}
        for row in _rows_to_dicts(cursor):
            rdc = row['RDC_CD'] or ''
            cat = row['MAJ_CAT']
            if rdc not in dc_stk_map: dc_stk_map[rdc] = {}
            dc_stk_map[rdc][cat] = {
                'dc':  float(row.get('DC_STK_Q')  or 0),
                'grt': float(row.get('GRT_STK_Q') or 0),
            }

        # 6. GRT contribution → grt_map {SSN: [cm0…cm11]}
        cursor.execute("SELECT SSN, CM_0, CM_1, CM_2, CM_3, CM_4, CM_5, CM_6, CM_7, CM_8, CM_9, CM_10, CM_11 FROM dbo.MTF_GRT_CONTRIBUTION")
        grt_map = {}
        for row in _rows_to_dicts(cursor):
            ssn_key = (row['SSN'] or '').strip().upper()
            grt_map[ssn_key] = [float(row.get(f'CM_{n}') or 0) for n in range(12)]

        # 7. Delivery pending → del_pend_map {RDC: {CAT: [cm0…cm11]}}
        rdc_dp_filter = f"WHERE RDC_CD = '{_safe_str(req.rdcCd)}'" if req.rdcCd else ''
        cm_cols_dp = ', '.join([f'CM_{n}' for n in range(12)])
        cursor.execute(f"SELECT RDC_CD, MAJ_CAT, {cm_cols_dp} FROM dbo.MTF_DEL_PEND {rdc_dp_filter}")
        del_pend_map = {}
        for row in _rows_to_dicts(cursor):
            rdc = row['RDC_CD'] or ''
            cat = row['MAJ_CAT']
            if rdc not in del_pend_map: del_pend_map[rdc] = {}
            del_pend_map[rdc][cat] = [float(row.get(f'CM_{n}') or 0) for n in range(12)]

        # 8. Delete existing rows
        del_parts = [f"MONTH_ID BETWEEN {req.startMonthId} AND {req.endMonthId}"]
        if req.rdcCd:  del_parts.append(f"RDC_CD = '{_safe_str(req.rdcCd)}'")
        if req.majCat: del_parts.append(f"MAJ_CAT = '{_safe_str(req.majCat)}'")
        cursor.execute(f"DELETE FROM dbo.MTF_PP_PLAN WHERE {' AND '.join(del_parts)}")
        conn.commit()

        # 9. Compute algorithm
        rows = compute_purchase_plan_month(
            months=months,
            combos=combos,
            trf_agg_map=trf_agg_map,
            next_month_id=next_month_id,
            sale_rdc_map=sale_rdc_map,
            dc_stk_map=dc_stk_map,
            grt_map=grt_map,
            del_pend_map=del_pend_map,
            created_by=req.createdBy,
        )

        # 10. Bulk insert
        total_inserted = _bulk_insert(conn, rows)

        elapsed_ms = int((time.time() - t0) * 1000)
        logger.info(f"[mtf-pp/execute] DONE — {total_inserted} rows in {elapsed_ms}ms")
        return {
            'ok': True,
            'rows': total_inserted,
            'months': len(months),
            'combos': len(combos),
            'elapsed_ms': elapsed_ms,
        }

    except Exception as e:
        logger.error(f"[mtf-pp/execute] ERROR: {e}", exc_info=True)
        raise
    finally:
        cursor.close()
        conn.close()
