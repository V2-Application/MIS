"""
Transfer In Plan route — POST /compute/transfer-in
Called by Node.js planning-service when frontend triggers POST /api/trfin/execute.
All output columns and algorithm logic identical to the original JS implementation.
"""
import logging
import time
from datetime import datetime
from typing import Optional

from fastapi import APIRouter
from pydantic import BaseModel

from ..db import get_connection
from ..algorithms.transfer_in_plan import compute_transfer_in, build_maps_from_records, WEEK_NUMS

logger = logging.getLogger(__name__)
router = APIRouter()

WEEK_COLS = [f'WK_{n}' for n in WEEK_NUMS]

TIP_COLS = [
    'ST_CD','ST_NM','RDC_CD','RDC_NM','HUB_CD','HUB_NM','AREA','MAJ_CAT','SSN',
    'WEEK_ID','WK_ST_DT','WK_END_DT','FY_YEAR','FY_WEEK',
    'SEG','DIV','SUB_DIV','MAJ_CAT_NM',
    'OP_STK','SHRINKAGE','NET_CF','SALE_Q','DISP_Q_NEXT','MBQ',
    'TRF_IN_Q','CL_STK','BGT_DISP_CL_Q','NET_ST_CL_STK_Q','ST_CL_EXCESS_Q','ST_CL_SHORT_Q',
    'CREATED_AT','CREATED_BY','FY',
    'YEAR_WEEK','COVER_DAYS_CM1','COVER_DAYS_CM2',
]


class TrfInRequest(BaseModel):
    startWeekId: int
    endWeekId: int
    stCd: Optional[str] = None
    majCat: Optional[str] = None
    createdBy: Optional[str] = 'system'
    coverDaysCm1: float = 14
    coverDaysCm2: float = 0


def _safe_str(s):
    return str(s or '').replace("'", "''")


def _rows_to_dicts(cursor):
    cols = [col[0] for col in cursor.description]
    return [dict(zip(cols, row)) for row in cursor.fetchall()]


def _bulk_insert(conn, rows, batch_size=500):
    """Bulk insert TRF_IN_PLAN rows using executemany."""
    if not rows:
        return 0

    cursor = conn.cursor()

    placeholders = ', '.join(['?' for _ in TIP_COLS])
    col_list = ', '.join(TIP_COLS)
    sql = f"INSERT INTO dbo.TRF_IN_PLAN ({col_list}) VALUES ({placeholders})"

    total = 0
    for i in range(0, len(rows), batch_size):
        batch = rows[i:i + batch_size]
        params = [tuple(r.get(c) for c in TIP_COLS) for r in batch]
        cursor.executemany(sql, params)
        conn.commit()
        total += len(batch)

    cursor.close()
    return total


@router.post('/transfer-in')
def execute_transfer_in(req: TrfInRequest):
    t0 = time.time()
    conn = get_connection()
    cursor = conn.cursor()

    try:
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

        # 2. Load store × category combos
        store_filter = f"AND s.ST_CD = '{_safe_str(req.stCd)}'" if req.stCd else ''
        cat_filter   = f"AND b.MAJ_CAT = '{_safe_str(req.majCat)}'" if req.majCat else ''
        cursor.execute(f"""
            SELECT s.ST_CD, s.ST_NM, s.RDC_CD, s.RDC_NM, s.HUB_CD, s.HUB_NM,
                   s.AREA, s.STATE, b.MAJ_CAT, b.BIN_CAP, b.BIN_CAP_DC_TEAM
            FROM dbo.TRF_STORE_MASTER s
            CROSS JOIN dbo.TRF_BIN_CAPACITY b
            WHERE (s.STATUS IS NULL OR s.STATUS NOT IN ('CLOSED','INACTIVE'))
            {store_filter} {cat_filter}
        """)
        combos = _rows_to_dicts(cursor)
        if not combos:
            return {'ok': False, 'error': 'No store × category combos found'}

        # 3. Load sale qty & disp qty (WK_1..WK_48)
        sale_filter_parts = []
        if req.stCd:   sale_filter_parts.append(f"ST_CD = '{_safe_str(req.stCd)}'")
        if req.majCat: sale_filter_parts.append(f"MAJ_CAT = '{_safe_str(req.majCat)}'")
        where_sale = ('WHERE ' + ' AND '.join(sale_filter_parts)) if sale_filter_parts else ''

        wk_select = ', '.join(WEEK_COLS)
        cursor.execute(f"SELECT ST_CD, MAJ_CAT, {wk_select} FROM dbo.TRF_SALE_QTY {where_sale}")
        sale_records = _rows_to_dicts(cursor)

        cursor.execute(f"SELECT ST_CD, MAJ_CAT, {wk_select} FROM dbo.TRF_DISP_QTY {where_sale}")
        disp_records = _rows_to_dicts(cursor)

        sale_map, disp_map = build_maps_from_records(sale_records, disp_records)

        # 4. Load opening stock (latest snap per store × category)
        stk_where_parts = []
        if req.stCd:   stk_where_parts.append(f"AND ST_CD = '{_safe_str(req.stCd)}'")
        if req.majCat: stk_where_parts.append(f"AND MAJ_CAT = '{_safe_str(req.majCat)}'")
        stk_where = ' '.join(stk_where_parts)
        cursor.execute(f"""
            SELECT ST_CD, MAJ_CAT, STK_QTY FROM dbo.TRF_STORE_STOCK
            WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM dbo.TRF_STORE_STOCK)
            {stk_where}
        """)
        stk_records = _rows_to_dicts(cursor)
        stk_map = {}
        for row in stk_records:
            st = row['ST_CD']
            cat = row['MAJ_CAT']
            if st not in stk_map:
                stk_map[st] = {}
            stk_map[st][cat] = float(row.get('STK_QTY') or 0)

        # 5. Load product hierarchy
        cursor.execute("SELECT SEG, DIV, SUB_DIV, MAJ_CAT_NM, SSN FROM dbo.TRF_PRODUCT_HIERARCHY")
        hier_records = _rows_to_dicts(cursor)
        hier_map = {r['MAJ_CAT_NM']: r for r in hier_records if r.get('MAJ_CAT_NM')}

        # 6. Delete existing rows for this range/filter
        del_parts = [f"WEEK_ID BETWEEN {req.startWeekId} AND {req.endWeekId}"]
        if req.stCd:   del_parts.append(f"ST_CD = '{_safe_str(req.stCd)}'")
        if req.majCat: del_parts.append(f"MAJ_CAT = '{_safe_str(req.majCat)}'")
        cursor.execute(f"DELETE FROM dbo.TRF_IN_PLAN WHERE {' AND '.join(del_parts)}")
        conn.commit()

        # 7. Compute algorithm
        rows = compute_transfer_in(
            weeks=weeks,
            combos=combos,
            sale_map=sale_map,
            disp_map=disp_map,
            stk_map=stk_map,
            hier_map=hier_map,
            cm1_days=req.coverDaysCm1,
            cm2_days=req.coverDaysCm2,
            created_by=req.createdBy,
            fy_label=fy_label,
        )

        # 8. Bulk insert
        total_inserted = _bulk_insert(conn, rows)

        elapsed_ms = int((time.time() - t0) * 1000)
        logger.info(f"[trfin/execute] DONE — {total_inserted} rows in {elapsed_ms}ms")
        return {
            'ok': True,
            'rows': total_inserted,
            'weeks': len(weeks),
            'combos': len(combos),
            'elapsed_ms': elapsed_ms,
        }

    except Exception as e:
        logger.error(f"[trfin/execute] ERROR: {e}", exc_info=True)
        raise
    finally:
        cursor.close()
        conn.close()
