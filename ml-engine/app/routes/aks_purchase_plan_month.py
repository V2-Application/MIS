"""aks_purchase_plan_month.py — AKASH SIR MODULE (P4) : MONTHLY Purchase Plan on Snowflake.

Snowflake sibling of ``routes/purchase_plan_month.py``. The live MSSQL route is
untouched.

  reads   V2RETAIL.AKS_SILVER.SLV_MTF_* / SLV_TRF_*  +  V2RETAIL.AKS_GOLD.MTF_IN_PLAN
  writes  V2RETAIL.AKS_GOLD.MTF_PP_PLAN
  jobs    V2RETAIL.AKS_OPS.AKS_COMPUTE_JOBS  (JOB_TYPE = 'PURCHASE')
  algo    app.algorithms.purchase_plan_month.compute_purchase_plan_month ← IMPORTED

────────────────────────────────────────────────────────────────────────────────
``CM+1_TRF_OUT_Q`` — A COLUMN NAME WITH A PLUS SIGN IN IT
────────────────────────────────────────────────────────────────────────────────
``MTF_PP_PLAN`` really does have a column called ``CM+1_TRF_OUT_Q``. Confirmed in
``INFORMATION_SCHEMA`` on the live account, not inferred. The MSSQL route writes
it as ``[CM+1_TRF_OUT_Q]``; square brackets do not exist in Snowflake — there
``[…]`` is an array subscript, so the bracketed form is a syntax error, and the
UNQUOTED form is worse: ``CM+1_TRF_OUT_Q`` parses as the expression
``CM + 1_TRF_OUT_Q``, which is either an unknown-identifier error or, in the
wrong context, arithmetic. It must be ``"CM+1_TRF_OUT_Q"`` with double quotes,
and because the identifier is quoted it is also CASE-SENSITIVE from then on.

``gold_write`` double-quotes EVERY column for exactly this reason: one column
needing special treatment, handled by a special case, is a rule waiting to be
forgotten on the next table.

────────────────────────────────────────────────────────────────────────────────
THE ONE READ FROM GOLD
────────────────────────────────────────────────────────────────────────────────
Step 3 aggregates ``AKS_GOLD.MTF_IN_PLAN`` — this engine consumes the monthly
transfer-in engine's output, and it reads ONE MONTH BEYOND ``endMonthId`` so
``CM+1_TRF_OUT_Q`` has a next month to look at. Same refusal as the weekly
purchase plan: an empty aggregation produces a complete, plausible, entirely
meaningless plan, so it is an error unless explicitly allowed.

────────────────────────────────────────────────────────────────────────────────
A FAN-OUT IN THE ORIGINAL THAT CAN NO LONGER HAPPEN (was: PRESERVED)
────────────────────────────────────────────────────────────────────────────────
The combos query used to LEFT JOIN ``TRF_PRODUCT_HIERARCHY`` directly
(``ph.MAJ_CAT_NM = b.MAJ_CAT``) instead of the ``MAX(SSN) GROUP BY MAJ_CAT_NM``
sub-select the monthly TRF engine used, so a category with two hierarchy rows
carrying different SSNs yielded TWO combos and two output rows — ``SELECT
DISTINCT`` does not collapse them, because SSN differs. That was the live MSSQL
behaviour and it was copied rather than corrected.

It is now unreachable. Since 2026-09-15 the universe is ``SLV_DIM_PRODUCT``
itself (see PRODUCT MASTER IS THE UNIVERSE in aks_transfer_in_month.py) and SSN
is read off that row, one row per MAJ_CAT by construction — merge-by-MAJ_CAT
upload with strictKey, measured 474/474 distinct. There is no second hierarchy
row to fan out from, and the hierarchy view is not joined at all any more.

The post-write assertion stays scoped to ``(RDC_CD, MAJ_CAT, SSN, MONTH_ID)``.
Tightening it to drop SSN would be correct today and is deliberately NOT done:
the assertion's job is to catch the engine producing a grain it did not intend,
and a narrower key would start failing on legitimately re-seasoned data rather
than on a real duplicate.
"""
from __future__ import annotations

import logging
import threading
import time
import uuid
from typing import Any, Optional

from fastapi import APIRouter
from pydantic import BaseModel

from .. import sfdb
from ..algo_params import load_algo_params
from ..algorithms.purchase_plan_month import compute_purchase_plan_month
from .aks_transfer_in import (
    GLD,
    SLV,
    MissingSourceError,
    as_float,
    as_int,
    assert_no_duplicates,
    gold_delete,
    gold_write,
    normalise_months,
    require_object,
    rows_to_dicts,
    scope_clause,
    ssn_out,
)
from ..utils.mtf_window import load_window_start
from .aks_transfer_in_month import (CM_COLS, CM_NUMS, job_begin, job_finish, job_insert,
                                    job_scope_label, job_update)

logger = logging.getLogger(__name__)
router = APIRouter()

# Verbatim from routes/purchase_plan_month.py. Every one of these exists in
# AKS_GOLD.MTF_PP_PLAN (56 columns there; the 2 not written — TRF_OUT_Q and
# GRT_CL_STK_Q — are legacy columns the algorithm never produced either).
MTF_PP_COLS = [
    'RDC_CD', 'RDC_NM', 'MAJ_CAT', 'SSN',
    'MONTH_ID', 'MN_ST_DT', 'MN_END_DT', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_NM',
    'DC_STK_Q', 'GRT_STK_Q', 'S_GRT_STK_Q',
    'BIN_CAP_DC_TEAM', 'BIN_CAP',
    'BGT_DISP_CL_Q',
    'CM_SALE_Q', 'CM1_SALE_Q', 'CM2_SALE_Q', 'CM3_SALE_Q',
    'BGT_ST_OP_MBQ',
    'NET_ST_OP_STK_Q',
    'BGT_DC_OP_STK_Q', 'NT_ACT_Q', 'BGT_CF_STK_Q',
    'TTL_GRT_STK_Q', 'OP_GRT_STK_Q', 'NT_ACT_STK',
    'GRT_CONS_PCT', 'GRT_CONS_Q',
    'PP_NET_BGT_CF_STK_Q',
    'CM_TRF_OUT_Q', 'CM+1_TRF_OUT_Q', 'TTL_TRF_OUT_Q',
    'BGT_ST_CL_MBQ', 'NET_BGT_ST_CL_STK_Q',
    'NET_SSNL_CL_STK_Q',
    'BGT_DC_MBQ',
    'BGT_DC_CL_MBQ',
    'BGT_DC_CL_STK_Q', 'BGT_PUR_Q_INIT',
    'POS_PO_RAISED', 'NEG_PO_RAISED',
    'BGT_CO_CL_STK_Q',
    'DC_STK_EXCESS_Q', 'DC_STK_SHORT_Q',
    'ST_STK_EXCESS_Q', 'ST_STK_SHORT_Q',
    'CO_STK_EXCESS_Q', 'CO_STK_SHORT_Q',
    'DEL_PEND_Q', 'GRT_BIN_REQ',
    'SUMMER_GRT_Q',                       # db-scripts/451: Σ store SUMMER_GRT_Q
    'CREATED_AT', 'CREATED_BY',
]


class MtfPPRequest(BaseModel):
    startMonthId: int
    endMonthId: int
    rdcCd: Optional[str] = None
    majCat: Optional[str] = None
    createdBy: Optional[str] = 'system'
    async_job: Optional[bool] = False
    allowEmptyTrfIn: Optional[bool] = False
    # "PO" switch on the Plan Management page (operator, 09-Oct-2026): off runs
    # the plan with DEL_PEND_Q = 0 for every RDC x MAJ_CAT x month (the
    # SLV_MTF_DEL_PEND upload is not read). On (default) = unchanged.
    useDelPend: Optional[bool] = True


def load_pp_month_inputs(req: MtfPPRequest, conn) -> dict:
    """The eight reads of routes/purchase_plan_month.py."""
    for obj in ('SLV_MTF_MONTH_CALENDAR', 'SLV_TRF_STORE_MASTER', 'SLV_DIM_PRODUCT',
                'SLV_MTF_BIN_CAPACITY', 'SLV_MTF_SALE_QTY', 'SLV_MTF_DC_STOCK',
                'SLV_MTF_GRT_CONTRIBUTION', 'SLV_MTF_DEL_PEND'):
        require_object(obj)
    require_object('MTF_IN_PLAN', schema='AKS_GOLD')

    rng: dict[str, Any] = {'s': req.startMonthId, 'e': req.endMonthId}

    # 1. Months in range.
    months = normalise_months(sfdb.query(f"""
        SELECT MONTH_ID, CAL_YEAR, CAL_MONTH, MONTH_NM, MN_ST_DT, MN_END_DT
        FROM {SLV}.SLV_MTF_MONTH_CALENDAR
        WHERE MONTH_ID BETWEEN @s AND @e
        ORDER BY MONTH_ID
    """, rng, conn=conn))
    month_ids = [m['MONTH_ID'] for m in months]

    # 1b. One extra month so CM+1_TRF_OUT_Q has a next month. TOP 1 → LIMIT 1.
    nxt = sfdb.query_one(f"""
        SELECT MONTH_ID FROM {SLV}.SLV_MTF_MONTH_CALENDAR
        WHERE MONTH_ID > @e ORDER BY MONTH_ID LIMIT 1
    """, {'e': req.endMonthId}, conn=conn)
    next_month_id = as_int(nxt['MONTH_ID']) if nxt else None
    extended_ids = list(month_ids) + ([next_month_id] if next_month_id else [])

    # 2. RDC × category combos. See the header on the deliberate fan-out.
    #    The category universe is SLV_DIM_PRODUCT — the Product Master page —
    #    not SLV_MTF_BIN_CAPACITY, which only supplies BIN_CAP / BIN_CAP_DC_TEAM
    #    and is therefore a LEFT JOIN. Same change as the monthly TRF engine;
    #    the long "PRODUCT MASTER IS THE UNIVERSE" note lives in the header of
    #    aks_transfer_in_month.py and covers why, and what it measured.
    #    A category with no bin-capacity row arrives with BIN_CAP NULL, which
    #    compute_purchase_plan_month already reads as `bin_cap_default` (1.0) —
    #    so no IFNULL here, or that parameter would stop having any effect.
    cp: dict[str, Any] = {}
    rdc_filter = cat_filter = ''
    if req.rdcCd:
        rdc_filter = 'AND s.RDC_CD = @rdc'; cp['rdc'] = req.rdcCd
    if req.majCat:
        cat_filter = 'AND p.MAJ_CAT = @mc'; cp['mc'] = req.majCat
    combos = rows_to_dicts(sfdb.query(f"""
        SELECT DISTINCT s.RDC_CD, s.RDC_NM, p.MAJ_CAT, b.BIN_CAP, b.BIN_CAP_DC_TEAM,
               p.SSN, p.SEG   -- SEG: one per MAJ_CAT; matches Season-End Excess lines
        FROM {SLV}.SLV_TRF_STORE_MASTER s
        CROSS JOIN {SLV}.SLV_DIM_PRODUCT p
        LEFT JOIN {SLV}.SLV_MTF_BIN_CAPACITY b ON b.MAJ_CAT = p.MAJ_CAT
        WHERE s.RDC_CD IS NOT NULL
        AND (s.STATUS IS NULL OR s.STATUS NOT IN ('CLOSED','INACTIVE'))
        {rdc_filter} {cat_filter}
    """, cp or None, conn=conn))
    for c in combos:
        c['SSN'] = ssn_out(c.get('SSN'))

    # 3. Aggregate the Gold monthly transfer-in plan.
    #    ISNULL(x,0) → IFNULL(x,0); the outer SUM already ignores NULLs, but the
    #    inner IFNULL is kept because it is what makes SUM() of an all-NULL group
    #    return 0 rather than NULL, and the loader then wraps it in float() —
    #    identical either way, copied so the SQL diffs to nothing.
    id_list = ', '.join(str(int(m)) for m in extended_ids) or 'NULL'
    tp: dict[str, Any] = {}
    trf_filter = cat_f2 = ''
    if req.rdcCd:
        trf_filter = 'AND RDC_CD = @rdc'; tp['rdc'] = req.rdcCd
    if req.majCat:
        cat_f2 = 'AND MAJ_CAT = @mc'; tp['mc'] = req.majCat
    trf_agg_map: dict = {}
    for row in sfdb.query(f"""
        SELECT RDC_CD, MAJ_CAT, MONTH_ID,
            SUM(IFNULL(TRF_IN_STK_Q,   0)) AS TRF_OUT_Q,
            SUM(IFNULL(BGT_DISP_CL_Q,  0)) AS AGG_DISP_CL_Q,
            SUM(IFNULL(BGT_ST_CL_MBQ,  0)) AS AGG_ST_CL_MBQ,
            SUM(IFNULL(NET_ST_CL_STK_Q,0)) AS AGG_NET_ST_CL,
            SUM(IFNULL(ST_CL_EXCESS_Q, 0)) AS AGG_ST_EXCESS,
            SUM(IFNULL(ST_CL_SHORT_Q,  0)) AS AGG_ST_SHORT,
            SUM(IFNULL(NET_BGT_CF,     0)) AS AGG_NET_OP_STK,
            SUM(IFNULL(DC_MBQ,         0)) AS AGG_DC_MBQ,
            SUM(IFNULL(SUMMER_GRT_Q,   0)) AS AGG_SUMMER_GRT
        FROM {GLD}.MTF_IN_PLAN
        WHERE MONTH_ID IN ({id_list})
        {trf_filter} {cat_f2}
        GROUP BY RDC_CD, MAJ_CAT, MONTH_ID
    """, tp or None, conn=conn):
        rdc = row['RDC_CD'] or ''
        cat = row['MAJ_CAT']
        mid = as_int(row['MONTH_ID'])
        trf_agg_map.setdefault(rdc, {}).setdefault(cat, {})[mid] = {
            'trf':    as_float(row.get('TRF_OUT_Q')),
            'disp':   as_float(row.get('AGG_DISP_CL_Q')),
            'mbq':    as_float(row.get('AGG_ST_CL_MBQ')),
            'net_cl': as_float(row.get('AGG_NET_ST_CL')),
            'excess': as_float(row.get('AGG_ST_EXCESS')),
            'short':  as_float(row.get('AGG_ST_SHORT')),
            'net_op': as_float(row.get('AGG_NET_OP_STK')),
            'dc_mbq': as_float(row.get('AGG_DC_MBQ')),
            'summer_grt': as_float(row.get('AGG_SUMMER_GRT')),
        }

    # 4. RDC-level sale, aggregated up from the stores.
    sp: dict[str, Any] = {}
    rdc_sale_filter = cat_sale_filter = ''
    if req.rdcCd:
        rdc_sale_filter = 'AND s.RDC_CD = @rdc'; sp['rdc'] = req.rdcCd
    if req.majCat:
        cat_sale_filter = 'AND sq.MAJ_CAT = @mc'; sp['mc'] = req.majCat
    cm_agg = ', '.join(f'SUM(IFNULL(sq.CM_{n}, 0)) AS CM_{n}' for n in CM_NUMS)
    sale_rdc_map: dict = {}
    for row in sfdb.query(f"""
        SELECT s.RDC_CD, sq.MAJ_CAT, {cm_agg}
        FROM {SLV}.SLV_MTF_SALE_QTY sq
        JOIN {SLV}.SLV_TRF_STORE_MASTER s ON s.ST_CD = sq.ST_CD
        WHERE s.RDC_CD IS NOT NULL
        AND (s.STATUS IS NULL OR s.STATUS NOT IN ('CLOSED','INACTIVE'))
        {rdc_sale_filter} {cat_sale_filter}
        GROUP BY s.RDC_CD, sq.MAJ_CAT
    """, sp or None, conn=conn):
        rdc = row['RDC_CD'] or ''
        sale_rdc_map.setdefault(rdc, {})[row['MAJ_CAT']] = [
            as_float(row.get(f'CM_{n}')) for n in CM_NUMS]

    # 5. DC stock, latest snapshot. NOTE the original applies NO rdc/cat filter
    #    to this read — the whole snapshot is loaded even for a filtered run.
    #    Kept: a filtered run must not see a different DC stock map.
    dc_stk_map: dict = {}
    for row in sfdb.query(f"""
        SELECT RDC_CD, MAJ_CAT, DC_STK_Q, GRT_STK_Q FROM {SLV}.SLV_MTF_DC_STOCK
        WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM {SLV}.SLV_MTF_DC_STOCK)
    """, conn=conn):
        rdc = row['RDC_CD'] or ''
        dc_stk_map.setdefault(rdc, {})[row['MAJ_CAT']] = {
            'dc': as_float(row.get('DC_STK_Q')), 'grt': as_float(row.get('GRT_STK_Q'))}

    # 6. GRT contribution % by season.
    grt_map: dict = {}
    for row in sfdb.query(
        f"SELECT SSN, {', '.join(CM_COLS)} FROM {SLV}.SLV_MTF_GRT_CONTRIBUTION", conn=conn
    ):
        key = (ssn_out(row['SSN']) or '').strip().upper()
        grt_map[key] = [as_float(row.get(f'CM_{n}')) for n in CM_NUMS]

    # 7. Delivery pending, RDC × category.
    dpp: dict[str, Any] = {}
    dp_where = ''
    if req.rdcCd:
        dp_where = 'WHERE RDC_CD = @rdc'; dpp['rdc'] = req.rdcCd
    del_pend_map: dict = {}
    # PO switch off → no delivery pending: compute_purchase_plan_month's
    # default for a missing RDC x MAJ_CAT is 0 in every month.
    rows_dp = [] if req.useDelPend is False else sfdb.query(
        f"SELECT RDC_CD, MAJ_CAT, {', '.join(CM_COLS)} FROM {SLV}.SLV_MTF_DEL_PEND {dp_where}",
        dpp or None, conn=conn
    )
    for row in rows_dp:
        rdc = row['RDC_CD'] or ''
        del_pend_map.setdefault(rdc, {})[row['MAJ_CAT']] = [
            as_float(row.get(f'CM_{n}')) for n in CM_NUMS]

    return {'months': months, 'combos': combos, 'trf_agg_map': trf_agg_map,
            'next_month_id': next_month_id, 'sale_rdc_map': sale_rdc_map,
            'dc_stk_map': dc_stk_map, 'grt_map': grt_map, 'del_pend_map': del_pend_map,
            # Slot 0 of the wide views (db-scripts/443) — see utils/mtf_window.
            'window_start': load_window_start(sfdb, SLV, conn)}


def run_pp_month(req: MtfPPRequest, *, track: bool = True) -> dict:
    """`track` writes the run into AKS_COMPUTE_JOBS for the page's monitor.

    The page runs PP synchronously (async_job=false) both on its own button and
    on "Also run Purchase Plan after", so without this the PP half of the plan
    had no run history at all - only the rare async run left a row. The async
    worker below already owns a row and passes track=False.
    """
    t0 = time.time()
    jid = job_begin('PURCHASE', job_scope_label(
        'scoped', RDC_CD=req.rdcCd, MAJ_CAT=req.majCat,
        MONTHS=f"{req.startMonthId}-{req.endMonthId}")) if track else None
    try:
        return _run_pp_month(req, t0, jid)
    except Exception as exc:
        job_finish(jid, error=str(exc), elapsed_ms=int((time.time() - t0) * 1000))
        raise


def _run_pp_month(req: MtfPPRequest, t0: float, jid) -> dict:
    with sfdb.session(warehouse=sfdb.COMPUTE_WH) as conn:
        inp = load_pp_month_inputs(req, conn)
        months, combos = inp['months'], inp['combos']
        if not months:
            job_finish(jid, error='No months found in range')
            return {'ok': False, 'error': 'No months found in range'}
        if not combos:
            job_finish(jid, error='No RDC × category combos found')
            return {'ok': False, 'error': 'No RDC × category combos found'}

        if not inp['trf_agg_map'] and not req.allowEmptyTrfIn:
            job_finish(jid, error=f"MTF_IN_PLAN is empty for MONTH_ID "
                                  f"{req.startMonthId}..{req.endMonthId} with these filters")
            return {
                'ok': False,
                'error': (
                    f"AKS_GOLD.MTF_IN_PLAN has no rows for MONTH_ID "
                    f"{req.startMonthId}..{req.endMonthId} with the requested filters. Every "
                    f"CM_TRF_OUT_Q / CM+1_TRF_OUT_Q / TTL_TRF_OUT_Q would be zero and the "
                    f"purchase plan would be complete, plausible and meaningless. Run the "
                    f"monthly Transfer In plan first (POST /aks/compute/transfer-in-month), "
                    f"or pass allowEmptyTrfIn=true."
                ),
                'emptyTrfIn': True,
            }

        # 8. Scoped delete.
        dp: dict[str, Any] = {'s': req.startMonthId, 'e': req.endMonthId}
        del_parts = ['MONTH_ID BETWEEN @s AND @e']
        if req.rdcCd:
            del_parts.append('RDC_CD = @rdc'); dp['rdc'] = req.rdcCd
        if req.majCat:
            del_parts.append('MAJ_CAT = @mc'); dp['mc'] = req.majCat
        where = scope_clause(del_parts)
        gold_delete(conn, 'MTF_PP_PLAN', where, dp)

        # 9. THE ALGORITHM.
        rows = compute_purchase_plan_month(
            months=months,
            combos=combos,
            trf_agg_map=inp['trf_agg_map'],
            next_month_id=inp['next_month_id'],
            sale_rdc_map=inp['sale_rdc_map'],
            dc_stk_map=inp['dc_stk_map'],
            grt_map=inp['grt_map'],
            del_pend_map=inp['del_pend_map'],
            created_by=req.createdBy,
            params=load_algo_params(conn),
            window_start=inp['window_start'],
        )

        # 10. One staged bulk load. "CM+1_TRF_OUT_Q" is double-quoted by gold_write.
        total = gold_write(conn, 'MTF_PP_PLAN', MTF_PP_COLS, rows)
        assert_no_duplicates(conn, 'MTF_PP_PLAN',
                             ['RDC_CD', 'MAJ_CAT', 'SSN', 'MONTH_ID'], where, dp)

    elapsed_ms = int((time.time() - t0) * 1000)
    job_finish(jid, rows=total, combos=len(combos), elapsed_ms=elapsed_ms)
    logger.info("[aks-mtf-pp/execute] DONE — %s rows in %sms", total, elapsed_ms)
    return {'ok': True, 'rows': total, 'months': len(months),
            'combos': len(combos), 'elapsed_ms': elapsed_ms}


@router.post('/purchase-plan-month')
def execute_purchase_plan_month(req: MtfPPRequest):
    if not req.async_job:
        try:
            return run_pp_month(req)
        except MissingSourceError as exc:
            logger.error("[aks-mtf-pp] MISSING SOURCE: %s", exc)
            return {'ok': False, 'error': str(exc), 'missingSource': True}
        except Exception as exc:
            logger.error("[aks-mtf-pp] ERROR: %s", exc, exc_info=True)
            raise

    # Background mode — a daemon thread, exactly as the original. This is the one
    # engine of the six that is thread-backed rather than subprocess-backed;
    # copied because the job row and the polling contract are what the header
    # notification bell reads, and a different lifecycle would change when a job
    # first appears.
    job_id = str(uuid.uuid4())
    job_insert(job_id, 'PURCHASE')

    def _worker():
        t0 = time.time()
        try:
            res = run_pp_month(req, track=False)
            if res.get('ok'):
                job_update(job_id, STATUS='done', STAGE='done', PCT=100,
                           ROWS_DONE=res.get('rows', 0), TOTAL_ROWS=res.get('rows', 0),
                           COMBOS=res.get('combos', 0),
                           ELAPSED_MS=int((time.time() - t0) * 1000))
            else:
                job_update(job_id, STATUS='error', STAGE='error',
                           ERROR_MSG=str(res.get('error', 'failed'))[:4000])
        except Exception as exc:
            logger.error("[aks-mtf-pp/job %s] failed: %s", job_id, exc, exc_info=True)
            try:
                job_update(job_id, STATUS='error', STAGE='error', ERROR_MSG=str(exc)[:4000])
            except Exception:
                logger.error("[aks-mtf-pp/job %s] could not even record the failure", job_id)

    threading.Thread(target=_worker, daemon=True).start()
    logger.info("[aks-mtf-pp] background job started: job_id=%s", job_id)
    return {'ok': True, 'async': True, 'job_id': job_id}


@router.get('/purchase-plan-month/status/{job_id}')
def get_pp_month_status(job_id: str):
    from .aks_transfer_in_month import job_status
    return job_status(job_id)
