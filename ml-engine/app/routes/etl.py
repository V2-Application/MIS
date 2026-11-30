"""
ETL route — Phase 4
POST /etl/refresh-sale-agg  — call sp_RefreshEtSaleAgg stored proc
GET  /etl/sale-agg          — query ET_SALE_AGG (or DataV2 fallback)
Mirrors planning-service/src/utils/salePlanCompute.js: refreshEtSaleAgg + getSaleAgg
"""
import logging
import time

from fastapi import APIRouter
from pydantic import BaseModel
from typing import Optional

from ..db import get_connection

logger = logging.getLogger(__name__)
router = APIRouter()


class RefreshRequest(BaseModel):
    fy: str


def _rows_to_dicts(cursor):
    cols = [col[0] for col in cursor.description]
    return [dict(zip(cols, row)) for row in cursor.fetchall()]


@router.post('/refresh-sale-agg')
def refresh_sale_agg(req: RefreshRequest):
    """Port of refreshEtSaleAgg — calls sp_RefreshEtSaleAgg(fy)."""
    t0 = time.time()
    conn = get_connection()
    cursor = conn.cursor()
    try:
        logger.info(f"[etl/refresh-sale-agg] FY={req.fy}")
        cursor.execute("{call dbo.sp_RefreshEtSaleAgg(?)}", (req.fy,))
        conn.commit()
        elapsed_ms = int((time.time() - t0) * 1000)
        logger.info(f"[etl/refresh-sale-agg] DONE in {elapsed_ms}ms")
        return {'ok': True, 'fy': req.fy, 'elapsed_ms': elapsed_ms}
    except Exception as e:
        logger.error(f"[etl/refresh-sale-agg] ERROR: {e}", exc_info=True)
        raise
    finally:
        cursor.close()
        conn.close()


@router.get('/sale-agg')
def get_sale_agg(st_dt: str, end_dt: str):
    """
    Port of getSaleAgg — cache-first: ET_SALE_AGG → DataV2 fallback.
    Returns { map: { 'STORE_CODE||MAJ_CAT': {qty, val, gm} } }
    """
    if not st_dt or not end_dt:
        return {'ok': False, 'error': 'st_dt and end_dt are required'}

    conn = get_connection()
    cursor = conn.cursor()
    try:
        # Check if ET_SALE_AGG has data for this range
        cursor.execute(
            "SELECT COUNT(*) AS cnt FROM dbo.ET_SALE_AGG WHERE WK_ST_DT BETWEEN ? AND ?",
            (st_dt, end_dt)
        )
        cnt = cursor.fetchone()[0]

        if cnt > 0:
            cursor.execute("""
                SELECT ST_CD AS STORE_CODE, MAJ_CAT,
                       SUM(SALE_QTY) AS QTY, SUM(NET_VAL) AS VAL, SUM(GM) AS GM
                FROM dbo.ET_SALE_AGG
                WHERE WK_ST_DT BETWEEN ? AND ?
                GROUP BY ST_CD, MAJ_CAT
            """, (st_dt, end_dt))
        else:
            cursor.execute("""
                SELECT s.STORE_CODE, p.MAJ_CAT,
                       SUM(s.SALE_QTY)            AS QTY,
                       SUM(s.NET_VAL)             AS VAL,
                       SUM(s.NET_VAL - s.NET_MAP) AS GM
                FROM DataV2.dbo.VIEW_ET_SALES_DATA s WITH (NOLOCK)
                JOIN DataV2.dbo.DIM_PRODUCT        p WITH (NOLOCK)
                     ON s.ARTICLE_NUMBER = p.ARTICLE_NUMBER
                WHERE s.SALES_DATE BETWEEN ? AND ? AND s.SALE_QTY > 0
                GROUP BY s.STORE_CODE, p.MAJ_CAT
            """, (st_dt, end_dt))

        rows = _rows_to_dicts(cursor)
        agg_map = {}
        for row in rows:
            key = f"{row['STORE_CODE']}||{row['MAJ_CAT']}"
            agg_map[key] = {
                'qty': float(row['QTY'] or 0),
                'val': float(row['VAL'] or 0),
                'gm':  float(row['GM']  or 0),
            }
        return {'ok': True, 'map': agg_map, 'source': 'ET_SALE_AGG' if cnt > 0 else 'DataV2'}
    except Exception as e:
        logger.error(f"[etl/sale-agg] ERROR: {e}", exc_info=True)
        raise
    finally:
        cursor.close()
        conn.close()
