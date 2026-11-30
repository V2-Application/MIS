"""
Purchase Plan route — POST /compute/purchase-plan
Called by Node.js planning-service when frontend triggers POST /api/pp/execute.
All output columns and algorithm logic identical to the original JS implementation.
"""
import logging
import time
from typing import Optional

from fastapi import APIRouter
from pydantic import BaseModel

from ..db import get_connection
from ..algorithms.purchase_plan import compute_purchase_plan

logger = logging.getLogger(__name__)
router = APIRouter()

PP_COLS = [
    'RDC_CD','RDC_NM','MAJ_CAT','SSN','WEEK_ID','FY_WEEK','FY_YEAR','WK_ST_DT','WK_END_DT',
    'DC_STK_Q','GRT_STK_Q','W_GRT_STK_Q','BIN_CAP_DC_TEAM','BIN_CAP',
    'CW_TRF_OUT_Q','CW1_TRF_OUT_Q','CW2_TRF_OUT_Q','CW3_TRF_OUT_Q','CW4_TRF_OUT_Q','TTL_TRF_OUT_Q',
    'BGT_DC_MBQ_SALE','GRT_CONS_PCT','GRT_CONS_Q','DEL_PEND_Q','PP_NET_BGT_CF_STK_Q','BGT_DC_CL_MBQ',
    'POS_PO_RAISED','NEG_PO_RAISED','BGT_PUR_Q_INIT',
    'BGT_DC_CL_STK_Q','BGT_CO_CL_STK_Q','DC_STK_EXCESS_Q','DC_STK_SHORT_Q','CO_STK_EXCESS_Q','CO_STK_SHORT_Q',
    'CREATED_AT','CREATED_BY','FY','YEAR_WEEK',
]


class PPRequest(BaseModel):
    startWeekId: int
    endWeekId: int
    rdcCd: Optional[str] = None
    majCat: Optional[str] = None
    createdBy: Optional[str] = 'system'


def _safe_str(s):
    return str(s or '').replace("'", "''")


def _rows_to_dicts(cursor):
    cols = [col[0] for col in cursor.description]
    return [dict(zip(cols, row)) for row in cursor.fetchall()]


def _bulk_insert(conn, rows, batch_size=500):
    if not rows:
        return 0
    cursor = conn.cursor()
    placeholders = ', '.join(['?' for _ in PP_COLS])
    col_list = ', '.join(PP_COLS)
    sql_stmt = f"INSERT INTO dbo.PURCHASE_PLAN ({col_list}) VALUES ({placeholders})"
    total = 0
    for i in range(0, len(rows), batch_size):
        batch = rows[i:i + batch_size]
        params = [tuple(r.get(c) for c in PP_COLS) for r in batch]
        cursor.executemany(sql_stmt, params)
        conn.commit()
        total += len(batch)
    cursor.close()
    return total


@router.post('/purchase-plan')
def execute_purchase_plan(req: PPRequest):
    t0 = time.time()
    conn = get_connection()
    cursor = conn.cursor()

    try:
        # 0. Delete existing rows for this week range
        del_parts = [f"WEEK_ID BETWEEN {req.startWeekId} AND {req.endWeekId}"]
        if req.rdcCd:  del_parts.append(f"RDC_CD = '{_safe_str(req.rdcCd)}'")
        if req.majCat: del_parts.append(f"MAJ_CAT = '{_safe_str(req.majCat)}'")
        cursor.execute(f"DELETE FROM dbo.PURCHASE_PLAN WHERE {' AND '.join(del_parts)}")
        conn.commit()

        # 1. Load weeks in range
        cursor.execute(f"""
            SELECT WEEK_ID, FY_WEEK, FY_YEAR, YEAR_WEEK, WK_ST_DT, WK_END_DT
            FROM dbo.TRF_WEEK_CALENDAR
            WHERE WEEK_ID BETWEEN {req.startWeekId} AND {req.endWeekId}
            ORDER BY FY_YEAR, FY_WEEK
        """)
        weeks = _rows_to_dicts(cursor)
        if not weeks:
            return {'ok': False, 'error': 'No weeks found in range'}

        fy_label = str(weeks[0]['FY_YEAR']) if weeks[0].get('FY_YEAR') else ''

        # 2. Load RDC × category combos
        rdc_filter = f"AND s.RDC_CD = '{_safe_str(req.rdcCd)}'" if req.rdcCd else ''
        cat_filter = f"AND b.MAJ_CAT = '{_safe_str(req.majCat)}'" if req.majCat else ''
        cursor.execute(f"""
            SELECT DISTINCT s.RDC_CD, s.RDC_NM, b.MAJ_CAT, b.BIN_CAP, b.BIN_CAP_DC_TEAM
            FROM dbo.TRF_STORE_MASTER s
            CROSS JOIN dbo.TRF_BIN_CAPACITY b
            WHERE s.RDC_CD IS NOT NULL
            {rdc_filter} {cat_filter}
        """)
        combos = _rows_to_dicts(cursor)
        if not combos:
            return {'ok': False, 'error': 'No RDC × category combos found'}

        # 3. Aggregate TRF_IN_Q from TRF_IN_PLAN by (RDC_CD, MAJ_CAT, WEEK_ID)
        trf_parts = [f"WEEK_ID BETWEEN {req.startWeekId} AND {req.endWeekId}"]
        if req.rdcCd:  trf_parts.append(f"RDC_CD = '{_safe_str(req.rdcCd)}'")
        if req.majCat: trf_parts.append(f"MAJ_CAT = '{_safe_str(req.majCat)}'")
        cursor.execute(f"""
            SELECT RDC_CD, MAJ_CAT, WEEK_ID, SUM(TRF_IN_Q) AS TRF_OUT_Q
            FROM dbo.TRF_IN_PLAN
            WHERE {' AND '.join(trf_parts)}
            GROUP BY RDC_CD, MAJ_CAT, WEEK_ID
        """)
        trf_records = _rows_to_dicts(cursor)
        trf_map = {}
        for row in trf_records:
            rk = row['RDC_CD'] or ''
            ck = row['MAJ_CAT'] or ''
            if rk not in trf_map: trf_map[rk] = {}
            if ck not in trf_map[rk]: trf_map[rk][ck] = {}
            trf_map[rk][ck][row['WEEK_ID']] = float(row['TRF_OUT_Q'] or 0)

        # 4. Load DC opening stock
        dc_rdc_f = f"AND RDC_CD = '{_safe_str(req.rdcCd)}'" if req.rdcCd else ''
        dc_cat_f = f"AND MAJ_CAT = '{_safe_str(req.majCat)}'" if req.majCat else ''
        cursor.execute(f"""
            SELECT RDC_CD, MAJ_CAT, DC_STK_Q, GRT_STK_Q, W_GRT_STK_Q
            FROM dbo.TRF_DC_STOCK
            WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM dbo.TRF_DC_STOCK)
            {dc_rdc_f} {dc_cat_f}
        """)
        dc_stk_map = {}
        for row in _rows_to_dicts(cursor):
            rk = row['RDC_CD']
            ck = row['MAJ_CAT']
            if rk not in dc_stk_map: dc_stk_map[rk] = {}
            dc_stk_map[rk][ck] = {
                'dc':   float(row.get('DC_STK_Q') or 0),
                'grt':  float(row.get('GRT_STK_Q') or 0),
                'wGrt': float(row.get('W_GRT_STK_Q') or 0),
            }

        # 5. Load delivery pending
        cursor.execute(f"""
            SELECT RDC_CD, MAJ_CAT, DEL_PEND_Q
            FROM dbo.TRF_DEL_PENDING
            WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM dbo.TRF_DEL_PENDING)
            {dc_rdc_f} {dc_cat_f}
        """)
        del_map = {}
        for row in _rows_to_dicts(cursor):
            rk = row['RDC_CD']
            ck = row['MAJ_CAT']
            if rk not in del_map: del_map[rk] = {}
            del_map[rk][ck] = float(row.get('DEL_PEND_Q') or 0)

        # 6. Load GRT contribution % (SSN × FY_WEEK cols WK_1..WK_48)
        cursor.execute("SELECT * FROM dbo.TRF_GRT_CONTRIBUTION")
        grt_records = _rows_to_dicts(cursor)
        grt_map = {}
        for row in grt_records:
            ssn = row.get('SSN')
            if not ssn: continue
            grt_map[ssn] = {}
            for n in range(1, 49):
                grt_map[ssn][n] = float(row.get(f'WK_{n}') or 0)

        # 7. Load SSN from product hierarchy
        cursor.execute("SELECT MAJ_CAT_NM, SSN FROM dbo.TRF_PRODUCT_HIERARCHY")
        hier_ssn = {r['MAJ_CAT_NM']: r.get('SSN') or 'OC'
                    for r in _rows_to_dicts(cursor) if r.get('MAJ_CAT_NM')}

        # 8. Compute algorithm
        rows = compute_purchase_plan(
            weeks=weeks,
            combos=combos,
            trf_map=trf_map,
            dc_stk_map=dc_stk_map,
            del_map=del_map,
            grt_map=grt_map,
            hier_ssn=hier_ssn,
            created_by=req.createdBy,
            fy_label=fy_label,
        )

        # 9. Bulk insert
        total_inserted = _bulk_insert(conn, rows)

        elapsed_ms = int((time.time() - t0) * 1000)
        logger.info(f"[pp/execute] DONE — {total_inserted} rows in {elapsed_ms}ms")
        return {
            'ok': True,
            'rows': total_inserted,
            'weeks': len(weeks),
            'combos': len(combos),
            'elapsed_ms': elapsed_ms,
        }

    except Exception as e:
        logger.error(f"[pp/execute] ERROR: {e}", exc_info=True)
        raise
    finally:
        cursor.close()
        conn.close()
