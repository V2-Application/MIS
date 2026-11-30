"""aks_sub_level_compute.py — AKASH SIR MODULE (P4) : WEEKLY sub-level plan on Snowflake.

Snowflake sibling of ``routes/sub_level_compute.py``. The live MSSQL route is
untouched.

  reads   V2RETAIL.AKS_SILVER.SLV_TRF_CONT_* / SLV_TRF_SUB_ST_STK_* /
          SLV_TRF_SUB_DC_STK_* / V_AKS_TRF_SALE_QTY / V_AKS_TRF_REV_DISP_QTY /
          V_AKS_TRF_WEEK_CALENDAR / SLV_TRF_STORE_MASTER
          (display arrives already seasonally capped — the DISP_QTY constant is
          imported from aks_transfer_in, so this and the weekly plan cannot diverge;
          db-scripts/287)
  writes  V2RETAIL.AKS_GOLD.SUB_LEVEL_TRF_PLAN + SUB_LEVEL_PP_PLAN
  algo    app.algorithms.sub_level_plan.compute_sub_level_plan ← IMPORTED, NOT COPIED

────────────────────────────────────────────────────────────────────────────────
FOUR DIMENSIONS. NOT EIGHT.
────────────────────────────────────────────────────────────────────────────────
The weekly family has FOUR: MVGR, SZ, SEG, VND. YRN / FIT / CLR / WVE exist only
in the monthly family — there is no ``SLV_TRF_CONT_YRN``, and asking for one
would be a "table does not exist" at best and sixteen phantom tables at worst.
The list is not re-typed here: it is ``LEVEL_CFG.keys()`` from the shared
algorithm module, which is where the MSSQL route gets it too, so the two can
never drift apart.

The per-dimension sub-value COLUMN is likewise named after the dimension in this
family — ``MVGR_CD`` / ``SZ`` / ``SEG`` / ``VND_CD``, not ``SUB_VALUE`` — and it
comes from ``LEVEL_CFG[level]['subCol']`` for the same reason.

────────────────────────────────────────────────────────────────────────────────
THE DROP-AND-RECREATE BECOMES A TRUNCATE — DELIBERATE, AND EXPLAINED
────────────────────────────────────────────────────────────────────────────────
``routes/sub_level_compute.py`` DROPs and re-CREATEs both output tables on every
run (copying the JS ``ensureSubLevelTables``). Reproducing that on Snowflake
would destroy the AKS_GOLD DDL created by db-scripts along with its grants, and
recreate a table this module invented the shape of. The observable behaviour of
drop-then-create is "the table is empty"; ``TRUNCATE`` is that behaviour without
the collateral damage, and every row the run would have written is still written.

Consequence preserved on purpose: a run for ONE level still clears the OTHER
levels' rows, because the original's DROP did. This route is all-levels-at-once
by design — do not "improve" it into a scoped delete without checking the page,
or a user who runs SEG alone will silently lose MVGR.

────────────────────────────────────────────────────────────────────────────────
SOURCE-DATA REALITY, MEASURED 2026-08-11
────────────────────────────────────────────────────────────────────────────────
All four ``dbo.TRF_CONT_*`` tables are EMPTY on SQL Server (0 rows), and so are
the Silver mirrors. The shared algorithm ``continue``s a level with no
contribution rows, so both engines legitimately produce zero rows today. That is
parity, but it is not evidence — so the verification for this path was done on a
seeded scope and is reported with the numbers, never as "0 == 0, matches".
"""
from __future__ import annotations

import logging
import time
from typing import Any, List, Optional

from fastapi import APIRouter
from pydantic import BaseModel

from .. import sfdb
from ..algorithms.sub_level_plan import (
    LEVEL_CFG,
    PP_COLS,
    TRF_COLS,
    compute_sub_level_plan,
)
from .aks_transfer_in import (
    AKS_WEEK_NUMS,
    DISP_QTY,
    SLV,
    MissingSourceError,
    assert_no_duplicates,
    gold_truncate,
    gold_write,
    SALE_QTY,
    WEEK_CAL,
    normalise_weeks,
    require_object,
    rows_to_dicts,
    ssn_out,
    week_calendar_sql,
)

logger = logging.getLogger(__name__)
router = APIRouter()

# Silver mirrors carry the SLV_ prefix; the algorithm's LEVEL_CFG names the dbo
# tables. One place converts, so a dimension can never be spelled two ways.
def slv(table: str) -> str:
    return f"{SLV}.SLV_{table}"


class SubLevelRequest(BaseModel):
    startWeekId: int
    endWeekId: int
    levels: Optional[List[str]] = ['MVGR', 'SZ', 'SEG', 'VND']
    stCd: Optional[str] = None
    majCat: Optional[str] = None
    # Pins which fiscal year startWeekId/endWeekId refer to; see WEEK_CAL.
    fyYear: Optional[int] = None


def load_sub_level_inputs(req: SubLevelRequest, valid_levels: list[str], conn) -> dict:
    """Every read of routes/sub_level_compute.py, against AKS_SILVER."""
    for obj in (WEEK_CAL, 'SLV_TRF_STORE_MASTER',
                SALE_QTY, DISP_QTY):
        require_object(obj)

    rng: dict[str, Any] = {'s': req.startWeekId, 'e': req.endWeekId}

    # 2. Weeks. NOTE the original orders by WEEK_ID here, but by FY_YEAR, FY_WEEK
    #    in the main weekly TRF route. Both are kept as-is: the carry-forward
    #    chain follows list order, so "fixing" one to match the other would move
    #    every opening stock.
    weeks = normalise_weeks(sfdb.query(
        week_calendar_sql('WEEK_ID'),
        {**rng, 'fy': req.fyYear}, conn=conn))

    # 3. Store sale / display quantity.
    sw: dict[str, Any] = {}
    parts = []
    if req.stCd:
        parts.append('ST_CD = @st'); sw['st'] = req.stCd
    if req.majCat:
        parts.append('MAJ_CAT = @mc'); sw['mc'] = req.majCat
    # The two weekly tables can hold more than one fiscal year (db-scripts/518:
    # each Re-run replaces only its own FY), and WK_n means nothing without its
    # year, so read only the run's year when the run sits in one.
    run_fys = sorted({w['FY_YEAR'] for w in weeks if w.get('FY_YEAR') is not None})
    if len(run_fys) == 1:
        parts.append('FY_YEAR = @fyy'); sw['fyy'] = run_fys[0]
    sq_f = ('WHERE ' + ' AND '.join(parts)) if parts else ''
    # 53, not 48: the financial calendar has 53 fiscal weeks and the mirror's
    # wide tables were widened to WK_53 (db-scripts/283).
    week_cols_sql = ', '.join(f'WK_{n}' for n in AKS_WEEK_NUMS)

    sale_records = rows_to_dicts(sfdb.query(
        f"SELECT ST_CD, MAJ_CAT, {week_cols_sql} FROM {SLV}.{SALE_QTY} {sq_f}",
        sw or None, conn=conn))
    disp_records = rows_to_dicts(sfdb.query(
        f"SELECT ST_CD, MAJ_CAT, {week_cols_sql} FROM {SLV}.{DISP_QTY} {sq_f}",
        sw or None, conn=conn))

    # 4. Per-level data.
    level_data: dict[str, dict] = {}
    for level in valid_levels:
        cfg = LEVEL_CFG[level]
        sub_col = cfg['subCol']

        # A missing contribution table is a NAMED error. The original wraps the
        # two stock reads in bare `except: []` but NOT this one, and that is the
        # right split: no contribution rows means no plan at all, whereas a
        # missing stock snapshot legitimately means "opening stock is zero".
        require_object(f"SLV_{cfg['contTable']}")

        cp = dict(sw)
        st_f = 'AND c.ST_CD = @st' if req.stCd else ''
        mc_f = 'AND c.MAJ_CAT = @mc' if req.majCat else ''
        # ── ONE CORRECTED COLUMN, AND THE REASON ────────────────────────────
        # The original selects `sm.SSN` from the STORE master. That column does
        # not exist — verified on the live SQL Server:
        #
        #   dbo.TRF_STORE_MASTER = ST_CD, ST_NM, RDC_CD, RDC_NM, HUB_CD, HUB_NM,
        #   STATUS, OP_DATE, AREA, STATE, REF_ST_CD, REF_ST_NM, REF_GRP_NEW,
        #   REF_GRP_OLD.  No SSN.
        #
        # Running the original query against dbo returns
        #   [42S22] Invalid column name 'SSN'.
        # so POST /compute/sub-level CANNOT EVER HAVE COMPLETED. That is
        # consistent with what production holds: dbo.SUB_LEVEL_TRF_PLAN and
        # dbo.SUB_LEVEL_PP_PLAN are both 0 rows, and all four dbo.TRF_CONT_*
        # are 0 rows too.
        #
        # Copying the typo forward would reproduce a CRASH, not a behaviour —
        # the same call aksRegistry.transferin.js already made for
        # TRF_SUB_DC_STK_SEG ("the column that actually exists is used and the
        # fact is reported").
        #
        # SSN is genuinely needed: the algorithm reads it to pick the shrink
        # factor (1.0 for S/PS, else 0.5). Its real home is the PRODUCT
        # hierarchy, which is where every sibling engine in this family gets it
        # — weekly TRF via hier_map, monthly via exactly the MAX(SSN) GROUP BY
        # MAJ_CAT_NM sub-select used below. So this is not a new source, it is
        # the one the rest of the module already agrees on.
        cont_records = rows_to_dicts(sfdb.query(f"""
            SELECT c.ST_CD, c.MAJ_CAT,
                   CAST(c.{sub_col} AS VARCHAR(100)) AS SUB_VALUE,
                   c.CONT_PCT,
                   sm.ST_NM, sm.RDC_CD, sm.RDC_NM,
                   IFNULL(ph.SSN, 'OC') AS SSN
            FROM {slv(cfg['contTable'])} c
            INNER JOIN {SLV}.SLV_TRF_STORE_MASTER sm ON sm.ST_CD = c.ST_CD
            LEFT JOIN (
                SELECT MAJ_CAT_NM, MAX(SSN) AS SSN
                FROM {SLV}.SLV_TRF_PRODUCT_HIERARCHY
                GROUP BY MAJ_CAT_NM
            ) ph ON ph.MAJ_CAT_NM = c.MAJ_CAT
            WHERE (sm.STATUS IS NULL OR sm.STATUS NOT IN ('CLOSED','INACTIVE'))
            {st_f} {mc_f}
        """, cp or None, conn=conn))
        for r in cont_records:
            r['SSN'] = ssn_out(r.get('SSN'))

        # Sub-level store opening stock (latest snapshot). Tolerated-absent,
        # matching the original's try/except — but only ABSENCE is tolerated; a
        # real query error still propagates, because "the table exists and the
        # read failed" is not the same thing as "there is no snapshot".
        sub_stk_records: list[dict] = []
        if _exists(f"SLV_{cfg['stockTable']}"):
            stk_parts = [
                f"SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM {slv(cfg['stockTable'])})"]
            if req.stCd:
                stk_parts.append('ST_CD = @st')
            if req.majCat:
                stk_parts.append('MAJ_CAT = @mc')
            sub_stk_records = rows_to_dicts(sfdb.query(f"""
                SELECT ST_CD, MAJ_CAT, CAST(SUB_VALUE AS VARCHAR(100)) AS SUB_VALUE, STK_QTY
                FROM {slv(cfg['stockTable'])}
                WHERE {' AND '.join(stk_parts)}
            """, sw or None, conn=conn))
        else:
            logger.warning("[aks-sl/execute] %s: %s absent — opening stock treated as 0 "
                           "(same as the MSSQL route)", level, cfg['stockTable'])

        # Sub-level DC stock. Note: MAJ_CAT filter only — no store filter, since
        # the table is RDC-grained. Preserved.
        dc_stk_records: list[dict] = []
        if _exists(f"SLV_{cfg['dcStockTable']}"):
            dc_parts = [
                f"SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM {slv(cfg['dcStockTable'])})"]
            if req.majCat:
                dc_parts.append('MAJ_CAT = @mc')
            dc_stk_records = rows_to_dicts(sfdb.query(f"""
                SELECT RDC_CD, MAJ_CAT, CAST(SUB_VALUE AS VARCHAR(100)) AS SUB_VALUE, DC_STK_Q
                FROM {slv(cfg['dcStockTable'])}
                WHERE {' AND '.join(dc_parts)}
            """, {'mc': req.majCat} if req.majCat else None, conn=conn))
        else:
            logger.warning("[aks-sl/execute] %s: %s absent — DC stock treated as 0",
                           level, cfg['dcStockTable'])

        level_data[level] = {
            'cont_records': cont_records,
            'sub_stk_records': sub_stk_records,
            'dc_stk_records': dc_stk_records,
        }
        logger.info("[aks-sl/execute] %s: cont=%s sub_stk=%s dc_stk=%s", level,
                    len(cont_records), len(sub_stk_records), len(dc_stk_records))

    return {'weeks': weeks, 'sale_records': sale_records,
            'disp_records': disp_records, 'level_data': level_data}


def _exists(name: str) -> bool:
    try:
        require_object(name)
        return True
    except MissingSourceError:
        return False


def run_sub_level(req: SubLevelRequest) -> dict:
    t0 = time.time()
    valid_levels = [l for l in (req.levels or []) if l in LEVEL_CFG]
    if not valid_levels:
        return {'ok': False, 'error': 'No valid levels specified'}

    with sfdb.session(warehouse=sfdb.COMPUTE_WH) as conn:
        # 1. Empty both output tables — the TRUNCATE that stands in for the
        #    original's DROP + CREATE. See the header.
        require_object('SUB_LEVEL_TRF_PLAN', schema='AKS_GOLD')
        require_object('SUB_LEVEL_PP_PLAN', schema='AKS_GOLD')
        gold_truncate(conn, 'SUB_LEVEL_TRF_PLAN')
        gold_truncate(conn, 'SUB_LEVEL_PP_PLAN')

        inp = load_sub_level_inputs(req, valid_levels, conn)
        if not inp['weeks']:
            return {'ok': False, 'error': 'No weeks found in range'}

        # 5. THE ALGORITHM — same function object as the MSSQL route.
        trf_rows, pp_rows = compute_sub_level_plan(
            levels=valid_levels,
            weeks=inp['weeks'],
            sale_records=inp['sale_records'],
            disp_records=inp['disp_records'],
            level_data=inp['level_data'],
        )

        # 6. Two staged bulk loads.
        trf_total = gold_write(conn, 'SUB_LEVEL_TRF_PLAN', TRF_COLS, trf_rows)
        pp_total = gold_write(conn, 'SUB_LEVEL_PP_PLAN', PP_COLS, pp_rows)
        if trf_total:
            assert_no_duplicates(
                conn, 'SUB_LEVEL_TRF_PLAN',
                ['LEVEL', 'ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'WEEK_ID'], '1=1')
        if pp_total:
            assert_no_duplicates(
                conn, 'SUB_LEVEL_PP_PLAN',
                ['LEVEL', 'RDC_CD', 'MAJ_CAT', 'SUB_VALUE', 'WEEK_ID'], '1=1')

    elapsed_ms = int((time.time() - t0) * 1000)
    logger.info("[aks-sl/execute] DONE — trf=%s pp=%s in %sms", trf_total, pp_total, elapsed_ms)
    return {'ok': True, 'trf_rows': trf_total, 'pp_rows': pp_total,
            'weeks': len(inp['weeks']), 'elapsed_ms': elapsed_ms}


@router.post('/sub-level')
def execute_sub_level(req: SubLevelRequest):
    try:
        return run_sub_level(req)
    except MissingSourceError as exc:
        logger.error("[aks-sl/execute] MISSING SOURCE: %s", exc)
        return {'ok': False, 'error': str(exc), 'missingSource': True}
    except Exception as exc:
        logger.error("[aks-sl/execute] ERROR: %s", exc, exc_info=True)
        raise
