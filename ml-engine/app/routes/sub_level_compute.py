"""
Sub-Level Plan route — POST /compute/sub-level
Port of planning-service/src/routes/transferInPlan.js POST /execute-sublevel
Computes SUB_LEVEL_TRF_PLAN and SUB_LEVEL_PP_PLAN for given levels.
"""
import logging
import time
from typing import List, Optional

from fastapi import APIRouter
from pydantic import BaseModel

from ..db import get_connection
from ..algorithms.sub_level_plan import (
    compute_sub_level_plan,
    LEVEL_CFG, TRF_COLS, PP_COLS,
)
from ..utils.helpers import san_str

logger = logging.getLogger(__name__)
router = APIRouter()


class SubLevelRequest(BaseModel):
    startWeekId: int
    endWeekId: int
    levels: Optional[List[str]] = ['MVGR', 'SZ', 'SEG', 'VND']
    stCd:   Optional[str] = None
    majCat: Optional[str] = None


def _rows_to_dicts(cursor):
    cols = [col[0] for col in cursor.description]
    return [dict(zip(cols, row)) for row in cursor.fetchall()]


def _bulk_insert_trf(conn, rows, batch_size=500):
    if not rows:
        return 0
    cursor = conn.cursor()
    ph  = ', '.join(['?' for _ in TRF_COLS])
    sql = f"INSERT INTO dbo.SUB_LEVEL_TRF_PLAN ({', '.join(TRF_COLS)}) VALUES ({ph})"
    total = 0
    for i in range(0, len(rows), batch_size):
        batch = rows[i:i + batch_size]
        cursor.executemany(sql, [tuple(r.get(c) for c in TRF_COLS) for r in batch])
        conn.commit()
        total += len(batch)
    cursor.close()
    return total


def _bulk_insert_pp(conn, rows, batch_size=500):
    if not rows:
        return 0
    cursor = conn.cursor()
    ph  = ', '.join(['?' for _ in PP_COLS])
    sql = f"INSERT INTO dbo.SUB_LEVEL_PP_PLAN ({', '.join(PP_COLS)}) VALUES ({ph})"
    total = 0
    for i in range(0, len(rows), batch_size):
        batch = rows[i:i + batch_size]
        cursor.executemany(sql, [tuple(r.get(c) for c in PP_COLS) for r in batch])
        conn.commit()
        total += len(batch)
    cursor.close()
    return total


@router.post('/sub-level')
def execute_sub_level(req: SubLevelRequest):
    t0 = time.time()

    valid_levels = [l for l in (req.levels or []) if l in LEVEL_CFG]
    if not valid_levels:
        return {'ok': False, 'error': 'No valid levels specified'}

    s = req.startWeekId
    e = req.endWeekId
    st_f  = f"AND c.ST_CD = '{san_str(req.stCd)}'"   if req.stCd   else ''
    mc_f  = f"AND c.MAJ_CAT = '{san_str(req.majCat)}'" if req.majCat else ''
    mc_f2 = f"AND MAJ_CAT = '{san_str(req.majCat)}'"   if req.majCat else ''
    sq_w  = []
    if req.stCd:   sq_w.append(f"ST_CD = '{san_str(req.stCd)}'")
    if req.majCat: sq_w.append(f"MAJ_CAT = '{san_str(req.majCat)}'")
    sq_f = ('WHERE ' + ' AND '.join(sq_w)) if sq_w else ''

    week_cols_sql = ', '.join(f'WK_{n}' for n in range(1, 49))

    conn = get_connection()
    cursor = conn.cursor()

    try:
        # 1. Recreate output tables (same as JS ensureSubLevelTables)
        cursor.execute("""
            IF OBJECT_ID('dbo.SUB_LEVEL_TRF_PLAN','U') IS NOT NULL
              DROP TABLE dbo.SUB_LEVEL_TRF_PLAN
        """)
        conn.commit()
        cursor.execute("""
            CREATE TABLE dbo.SUB_LEVEL_TRF_PLAN (
              LEVEL              NVARCHAR(10),
              ST_CD              NVARCHAR(20),  ST_NM      NVARCHAR(100),
              RDC_CD             NVARCHAR(20),  RDC_NM     NVARCHAR(100),
              MAJ_CAT            NVARCHAR(50),  SSN        NVARCHAR(10),
              WEEK_ID            INT,           FY_YEAR    INT,           FY_WEEK    INT,
              WK_ST_DT           DATE,          WK_END_DT  DATE,          YEAR_WEEK  NVARCHAR(10),
              SUB_VALUE          NVARCHAR(100), CONT_PCT   DECIMAL(18,6),
              BGT_DISP_CL_Q      DECIMAL(18,4),
              CM_BGT_SALE_Q      DECIMAL(18,4),
              CM1_BGT_SALE_Q     DECIMAL(18,4),
              TRF_IN_STK_Q       DECIMAL(18,4),
              DC_MBQ             DECIMAL(18,4),
              BGT_TTL_CF_OP_STK_Q DECIMAL(18,4),
              BGT_TTL_CF_CL_STK_Q DECIMAL(18,4),
              BGT_ST_CL_MBQ      DECIMAL(18,4),
              ST_CL_EXCESS_Q     DECIMAL(18,4),
              ST_CL_SHORT_Q      DECIMAL(18,4),
              CREATED_AT         DATETIME DEFAULT GETDATE()
            )
        """)
        conn.commit()

        cursor.execute("""
            IF OBJECT_ID('dbo.SUB_LEVEL_PP_PLAN','U') IS NOT NULL
              DROP TABLE dbo.SUB_LEVEL_PP_PLAN
        """)
        conn.commit()
        cursor.execute("""
            CREATE TABLE dbo.SUB_LEVEL_PP_PLAN (
              LEVEL              NVARCHAR(10),
              SUB_VALUE          NVARCHAR(100), RDC_CD      NVARCHAR(20),  RDC_NM     NVARCHAR(100),
              MAJ_CAT            NVARCHAR(50),  SSN         NVARCHAR(10),
              WEEK_ID            INT,           FY_YEAR     INT,           FY_WEEK    INT,
              WK_ST_DT           DATE,          WK_END_DT   DATE,          YEAR_WEEK  NVARCHAR(10),
              BGT_DISP_CL_Q      DECIMAL(18,4),
              CW_BGT_SALE_Q      DECIMAL(18,4),
              CW1_BGT_SALE_Q     DECIMAL(18,4),
              CW2_BGT_SALE_Q     DECIMAL(18,4),
              CW3_BGT_SALE_Q     DECIMAL(18,4),
              CW4_BGT_SALE_Q     DECIMAL(18,4),
              BGT_PUR_Q_INIT     DECIMAL(18,4),
              BGT_DC_CL_STK_Q    DECIMAL(18,4),
              BGT_DC_CL_MBQ      DECIMAL(18,4),
              BGT_DC_MBQ_SALE    DECIMAL(18,4),
              DC_STK_EXCESS_Q    DECIMAL(18,4),
              DC_STK_SHORT_Q     DECIMAL(18,4),
              CREATED_AT         DATETIME DEFAULT GETDATE()
            )
        """)
        conn.commit()

        # 2. Load weeks
        cursor.execute(f"""
            SELECT WEEK_ID, FY_WEEK, FY_YEAR, YEAR_WEEK, WK_ST_DT, WK_END_DT
            FROM dbo.TRF_WEEK_CALENDAR
            WHERE WEEK_ID BETWEEN {s} AND {e}
            ORDER BY WEEK_ID
        """)
        weeks = _rows_to_dicts(cursor)
        if not weeks:
            return {'ok': False, 'error': 'No weeks found in range'}

        # 3. Load sale/disp qty (WK_1..WK_48 columns)
        cursor.execute(f"""
            SELECT ST_CD, MAJ_CAT, {week_cols_sql}
            FROM dbo.TRF_SALE_QTY {sq_f}
        """)
        sale_records = _rows_to_dicts(cursor)

        cursor.execute(f"""
            SELECT ST_CD, MAJ_CAT, {week_cols_sql}
            FROM dbo.TRF_DISP_QTY {sq_f}
        """)
        disp_records = _rows_to_dicts(cursor)

        # 4. Load per-level data
        level_data = {}
        for level in valid_levels:
            cfg = LEVEL_CFG[level]
            cont_table  = cfg['contTable']
            sub_col     = cfg['subCol']
            stk_table   = cfg['stockTable']
            dc_stk_tbl  = cfg['dcStockTable']

            # Contribution rows × store master
            cursor.execute(f"""
                SELECT c.ST_CD, c.MAJ_CAT,
                       CAST(c.{sub_col} AS NVARCHAR(100)) AS SUB_VALUE,
                       c.CONT_PCT,
                       sm.ST_NM, sm.RDC_CD, sm.RDC_NM, sm.SSN
                FROM dbo.{cont_table} c
                INNER JOIN dbo.TRF_STORE_MASTER sm ON sm.ST_CD = c.ST_CD
                WHERE (sm.STATUS IS NULL OR sm.STATUS NOT IN ('CLOSED','INACTIVE'))
                {st_f} {mc_f}
            """)
            cont_records = _rows_to_dicts(cursor)

            # Sub store opening stock
            stkwh = [f"SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM dbo.{stk_table})"]
            if req.stCd:   stkwh.append(f"ST_CD = '{san_str(req.stCd)}'")
            if req.majCat: stkwh.append(f"MAJ_CAT = '{san_str(req.majCat)}'")
            try:
                cursor.execute(f"""
                    SELECT ST_CD, MAJ_CAT,
                           CAST(SUB_VALUE AS NVARCHAR(100)) AS SUB_VALUE,
                           STK_QTY
                    FROM dbo.{stk_table}
                    WHERE {' AND '.join(stkwh)}
                """)
                sub_stk_records = _rows_to_dicts(cursor)
            except Exception:
                sub_stk_records = []

            # DC sub stock
            dcwh = [f"SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM dbo.{dc_stk_tbl})"]
            if req.majCat: dcwh.append(f"MAJ_CAT = '{san_str(req.majCat)}'")
            try:
                cursor.execute(f"""
                    SELECT RDC_CD, MAJ_CAT,
                           CAST(SUB_VALUE AS NVARCHAR(100)) AS SUB_VALUE,
                           DC_STK_Q
                    FROM dbo.{dc_stk_tbl}
                    WHERE {' AND '.join(dcwh)}
                """)
                dc_stk_records = _rows_to_dicts(cursor)
            except Exception:
                dc_stk_records = []

            level_data[level] = {
                'cont_records':    cont_records,
                'sub_stk_records': sub_stk_records,
                'dc_stk_records':  dc_stk_records,
            }
            logger.info(f"[sl/execute] {level}: cont={len(cont_records)} sub_stk={len(sub_stk_records)}")

        cursor.close()

        # 5. Run algorithm
        trf_rows, pp_rows = compute_sub_level_plan(
            levels=valid_levels,
            weeks=weeks,
            sale_records=sale_records,
            disp_records=disp_records,
            level_data=level_data,
        )

        # 6. Bulk insert
        trf_total = _bulk_insert_trf(conn, trf_rows)
        pp_total  = _bulk_insert_pp(conn, pp_rows)

        elapsed_ms = int((time.time() - t0) * 1000)
        logger.info(f"[sl/execute] DONE — trf={trf_total} pp={pp_total} in {elapsed_ms}ms")

        return {
            'ok':         True,
            'trf_rows':   trf_total,
            'pp_rows':    pp_total,
            'weeks':      len(weeks),
            'elapsed_ms': elapsed_ms,
        }

    except Exception as ex:
        logger.error(f"[sl/execute] ERROR: {ex}", exc_info=True)
        raise
    finally:
        try:
            conn.close()
        except Exception:
            pass
