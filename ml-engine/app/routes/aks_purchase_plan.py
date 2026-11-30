"""aks_purchase_plan.py — AKASH SIR MODULE (P4) : WEEKLY Purchase Plan on Snowflake.

Snowflake sibling of ``routes/purchase_plan.py``. The live MSSQL route is untouched.

  reads   V2RETAIL.AKS_SILVER.SLV_TRF_*  +  V2RETAIL.AKS_GOLD.TRF_IN_PLAN
  writes  V2RETAIL.AKS_GOLD.PURCHASE_PLAN
  algo    app.algorithms.purchase_plan.compute_purchase_plan  ← IMPORTED, NOT COPIED

────────────────────────────────────────────────────────────────────────────────
THE ONE READ THAT IS NOT FROM SILVER, AND WHY IT MATTERS
────────────────────────────────────────────────────────────────────────────────
Step 3 aggregates ``SUM(TRF_IN_Q)`` out of the WEEKLY TRANSFER IN PLAN — i.e.
this engine reads the OTHER engine's output. On SQL Server that is
``dbo.TRF_IN_PLAN``; here it is ``AKS_GOLD.TRF_IN_PLAN``. Leaving that one read
pointed at SQL Server (or at the wrong schema) is the single most dangerous
mistake available in this file: the run would succeed, the row count would look
right, and every purchase quantity would be derived from a different week's
store plan. Purchase Plan therefore REFUSES to run when the Gold transfer-in
plan holds no rows for the requested scope, rather than producing a plan whose
``TTL_TRF_OUT_Q`` is uniformly zero.

That check is an addition, not an algorithm change — the arithmetic on an empty
``trf_map`` is unchanged; it is simply never reached with an empty one.

────────────────────────────────────────────────────────────────────────────────
SOURCE-SCHEMA NOTE
────────────────────────────────────────────────────────────────────────────────
The original does ``SELECT *`` from ``dbo.TRF_GRT_CONTRIBUTION`` and then reads
``WK_1..WK_48`` off the result. ``SLV_TRF_GRT_CONTRIBUTION`` is
``SSN, WK_1..WK_48`` (49 columns, read from INFORMATION_SCHEMA), so the columns
are listed explicitly here. ``SELECT *`` would also work, but a column list is
what makes a later schema change a loud error instead of a silent zero.
"""
from __future__ import annotations

import logging
import time
from datetime import timedelta
from typing import Any, Optional

from fastapi import APIRouter
from pydantic import BaseModel

from .. import sfdb
from ..algorithms.purchase_plan import compute_purchase_plan  # noqa: F401  (MSSQL twin; re-exported)
# The weekly run's own algorithm since 2026-09-24 (client template DC-TRF OUT PLAN).
from ..algorithms.purchase_plan_aks import STORE_SUMS, compute_purchase_plan_aks
from .aks_transfer_in import (
    AKS_WEEK_NUMS,
    GLD,
    PLAN_KEY,
    QTY_UNIT,
    SLV,
    WEEK_COLS,
    MissingSourceError,
    as_float,
    algo_weeks,
    assert_no_duplicates,
    load_plan_weeks,
    plan_range,
    plan_scope,
    restore_real_weeks,
    backfill_grc_q,
    backfill_hierarchy,
    gold_delete,
    gold_write,
    WEEK_CAL,
    normalise_weeks,
    require_object,
    rows_to_dicts,
    scope_clause,
    ssn_out,
    week_calendar_sql,
)

logger = logging.getLogger(__name__)
router = APIRouter()

# TRF-OUT NEXT 4 WEEK = TRF-OUT of the weeks starting within this many days after
# the week's end (step 3b; the sheet's $K3+28).
NEXT_TRF_DAYS = 28

# Copied verbatim from routes/purchase_plan.py; verified against
# AKS_GOLD.PURCHASE_PLAN (39 columns, same order).
PP_COLS = [
    'RDC_CD', 'RDC_NM', 'MAJ_CAT', 'SSN', 'WEEK_ID', 'FY_WEEK', 'FY_YEAR', 'WK_ST_DT', 'WK_END_DT',
    'DC_STK_Q', 'GRT_STK_Q', 'W_GRT_STK_Q', 'BIN_CAP_DC_TEAM', 'BIN_CAP',
    'CW_TRF_OUT_Q', 'CW1_TRF_OUT_Q', 'CW2_TRF_OUT_Q', 'CW3_TRF_OUT_Q', 'CW4_TRF_OUT_Q', 'TTL_TRF_OUT_Q',
    'BGT_DC_MBQ_SALE', 'GRT_CONS_PCT', 'GRT_CONS_Q', 'DEL_PEND_Q', 'PP_NET_BGT_CF_STK_Q', 'BGT_DC_CL_MBQ',
    'POS_PO_RAISED', 'NEG_PO_RAISED', 'BGT_PUR_Q_INIT',
    'BGT_DC_CL_STK_Q', 'BGT_CO_CL_STK_Q', 'DC_STK_EXCESS_Q', 'DC_STK_SHORT_Q',
    'CO_STK_EXCESS_Q', 'CO_STK_SHORT_Q',
    'CREATED_AT', 'CREATED_BY', 'FY', 'YEAR_WEEK',
    # db-scripts/402 - the client template's new columns (compute_purchase_plan_aks).
    'BGT_DISP_CL_Q', 'CW_SALE_Q', 'DC_OP_STK_Q', 'NT_ACT_DC_Q', 'DC_CF_STK_Q',
    'TTL_GRT_STK_Q', 'OP_GRT_STK_Q', 'NT_ACT_GRT_Q', 'TRF_OUT_NEXT4_Q',
    'BGT_ST_CL_MBQ', 'BGT_ST_CL_STK_Q', 'NET_SSNL_CL_STK_Q',
    # db-scripts/407 - DC-MBQ, the stores' DC_MBQ summed (AG's formula before 2026-09-25).
    'DC_MBQ',
]


class PPRequest(BaseModel):
    startWeekId: int
    endWeekId: int
    rdcCd: Optional[str] = None
    majCat: Optional[str] = None
    createdBy: Optional[str] = 'system'
    # Escape hatch for the deliberate refusal described in the header. Off by
    # default: a zero-TRF purchase plan must not be the easy path.
    allowEmptyTrfIn: Optional[bool] = False
    # Pins which fiscal year startWeekId refers to (default: the FY containing
    # today, IST); see WEEK_CAL.
    fyYear: Optional[int] = None
    # Fiscal year of endWeekId, for a run that crosses a year (default fyYear).
    # See PLAN_KEY in aks_transfer_in.py: every map below is keyed by plan key.
    endFyYear: Optional[int] = None


def load_purchase_plan_inputs(req: PPRequest, conn) -> dict:
    """The seven reads of routes/purchase_plan.py, against AKS_SILVER + AKS_GOLD."""
    for obj in (WEEK_CAL, 'SLV_TRF_STORE_MASTER', 'SLV_DIM_PRODUCT',
                'SLV_TRF_BIN_CAPACITY',
                'V_AKS_TRF_DC_STOCK_FROM_MTF', 'AKS_TRF_DEL_PENDING_WK_DERIVED', 'SLV_TRF_GRT_CONTRIBUTION',
                'SLV_TRF_PRODUCT_HIERARCHY'):
        require_object(obj)
    require_object('TRF_IN_PLAN', schema='AKS_GOLD')

    # 1. Weeks in range, by plan key so the range may cross a fiscal year.
    sk, ek = plan_range(req, conn)
    weeks = load_plan_weeks(sk, ek, conn)
    week_where, rng = plan_scope(sk, ek)

    # 2. RDC × category combos. Note the original does NOT filter on STATUS here
    #    (unlike the weekly TRF combos query) — only RDC_CD IS NOT NULL. Kept.
    cp: dict[str, Any] = {}
    rdc_filter = cat_filter = ''
    if req.rdcCd:
        rdc_filter = 'AND s.RDC_CD = @rdc'; cp['rdc'] = req.rdcCd
    if req.majCat:
        cat_filter = 'AND p.MAJ_CAT = @mc'; cp['mc'] = req.majCat
    # Category universe = the PRODUCT MASTER, not SLV_TRF_BIN_CAPACITY; bin
    # capacity is a LEFT JOIN for its two numbers. Same reasoning and the same
    # measured drift as the weekly TRF combos - see aks_transfer_in.py. The PP
    # grid has to agree with the TRF grid about which categories exist.
    combos = rows_to_dicts(sfdb.query(f"""
        SELECT DISTINCT s.RDC_CD, s.RDC_NM, p.MAJ_CAT, b.BIN_CAP, b.BIN_CAP_DC_TEAM
        FROM {SLV}.SLV_TRF_STORE_MASTER s
        CROSS JOIN {SLV}.SLV_DIM_PRODUCT p
        LEFT JOIN {SLV}.SLV_TRF_BIN_CAPACITY b ON b.MAJ_CAT = p.MAJ_CAT
        WHERE s.RDC_CD IS NOT NULL
        {rdc_filter} {cat_filter}
    """, cp or None, conn=conn))

    # 3. TRF_IN_Q aggregated out of the Gold weekly transfer-in plan.
    tp = dict(rng)
    trf_parts = [week_where]
    if req.rdcCd:
        trf_parts.append('RDC_CD = @rdc'); tp['rdc'] = req.rdcCd
    if req.majCat:
        trf_parts.append('MAJ_CAT = @mc'); tp['mc'] = req.majCat
    trf_map: dict = {}
    # The template's store sums (SUMIFS on the ST-TRF-IN PLAN sheet by RDC x
    # MAJ_CAT), per week: transfer-out, DC_MBQ, MBQ, closing, display, sale,
    # excess, short. trf_map keeps the transfer-out alone for the empty-plan guard.
    store_sums: dict = {}
    sum_sql = ', '.join(f'SUM({c})::FLOAT AS {c}' for c in STORE_SUMS)
    for row in sfdb.query(f"""
        SELECT RDC_CD, MAJ_CAT, {PLAN_KEY} AS PKEY, SUM(TRF_IN_Q) AS TRF_OUT_Q, {sum_sql}
        FROM {GLD}.TRF_IN_PLAN
        WHERE {scope_clause(trf_parts)}
        GROUP BY RDC_CD, MAJ_CAT, PKEY
    """, tp, conn=conn):
        store_sums.setdefault(row['RDC_CD'] or '', {}).setdefault(row['MAJ_CAT'] or '', {})[
            int(row['PKEY'])] = {c: as_float(row.get(c)) for c in STORE_SUMS}
        rk = row['RDC_CD'] or ''
        ck = row['MAJ_CAT'] or ''
        # WEEK_ID must be a plain int: it is the dict key the algorithm looks up
        # with the calendar's already-normalised WEEK_ID.
        # Keyed by PLAN KEY (FY_YEAR*100 + WEEK_ID), the WEEK_ID the algorithm
        # is handed by algo_weeks() - so a cross-year CW+1..CW+4 look-ahead reads
        # next year's W1, not this year's.
        trf_map.setdefault(rk, {}).setdefault(ck, {})[int(row['PKEY'])] = \
            as_float(row['TRF_OUT_Q'])

    # 3b. TRF-OUT NEXT 4 WEEK (col AE of TRF_IN & PUR_PLAN.xlsb, sheet PURCHASE, row 3):
    #       =SUMIFS($AD:$AD, $A:$A,$A3, $F:$F,$F3, $J:$J,">"&$K3, $J:$J,"<="&($K3+28))
    #     i.e. the same RDC x MAJ_CAT's TRF-OUT CW (AD = the store sum of TRF_IN_Q) of
    #     every week whose WK_ST_DT is after this week's WK_END_DT and at most 28 days
    #     after it. Normally CW+1..CW+4; around the short weeks (W53 of 3 days, W1 of 4)
    #     the window holds 5 weeks, exactly as the sheet sums. Dates, not week numbers,
    #     so it runs across a fiscal year. The last plan weeks read TRF_IN_PLAN up to
    #     End Week's WK_END_DT + 28; a calendar week in a window that the Transfer In
    #     plan was never run for adds 0 and is reported as nextWeeksMissing.
    trf_by_dt: dict = {}      # {RDC: {MAJ_CAT: {WK_ST_DT: TRF-OUT}}}
    weeks_with_trf: set = set()
    next4_map: dict = {}      # {RDC: {MAJ_CAT: {plan key: TRF-OUT NEXT 4 WEEK}}}
    next_missing: list = []
    if weeks:
        win = timedelta(days=NEXT_TRF_DAYS)
        d0 = min(w['WK_ST_DT'] for w in weeks)
        d1 = max(w['WK_END_DT'] for w in weeks) + win
        dp3: dict[str, Any] = {'d0': d0, 'd1': d1}
        n_parts = ['WK_ST_DT > @d0', 'WK_ST_DT <= @d1']
        if req.rdcCd:
            n_parts.append('RDC_CD = @rdc'); dp3['rdc'] = req.rdcCd
        if req.majCat:
            n_parts.append('MAJ_CAT = @mc'); dp3['mc'] = req.majCat
        for row in sfdb.query(f"""
            SELECT RDC_CD, MAJ_CAT, WK_ST_DT, SUM(TRF_IN_Q)::FLOAT AS TRF_OUT_Q
            FROM {GLD}.TRF_IN_PLAN
            WHERE {scope_clause(n_parts)}
            GROUP BY RDC_CD, MAJ_CAT, WK_ST_DT
        """, dp3, conn=conn):
            weeks_with_trf.add(row['WK_ST_DT'])
            trf_by_dt.setdefault(row['RDC_CD'] or '', {}).setdefault(row['MAJ_CAT'] or '', {})[
                row['WK_ST_DT']] = as_float(row['TRF_OUT_Q'])
        # The calendar weeks each window should hold, for the coverage report.
        cal_starts = [r['WK_ST_DT'] for r in sfdb.query(f"""
            SELECT DISTINCT WK_ST_DT FROM {SLV}.{WEEK_CAL}
            WHERE WK_ST_DT > @d0 AND WK_ST_DT <= @d1
        """, {'d0': d0, 'd1': d1}, conn=conn)]

        def in_window(w, st):
            return w['WK_END_DT'] < st <= w['WK_END_DT'] + win

        for rk, cats in trf_by_dt.items():
            for ck, by_st in cats.items():
                next4_map.setdefault(rk, {})[ck] = {
                    w['KEY']: sum(q for st, q in by_st.items() if in_window(w, st)) for w in weeks}
        next_missing = [f"{w['FY_YEAR']}-W{w['WEEK_ID']}" for w in weeks
                        if any(in_window(w, st) and st not in weeks_with_trf for st in cal_starts)]

    # 4. DC opening stock — latest snapshot.
    dp: dict[str, Any] = {}
    dc_parts = []
    if req.rdcCd:
        dc_parts.append('AND RDC_CD = @rdc'); dp['rdc'] = req.rdcCd
    if req.majCat:
        dc_parts.append('AND MAJ_CAT = @mc'); dp['mc'] = req.majCat
    dc_extra = ' '.join(dc_parts)
    # From the MONTHLY upload (2026-09-24, db-scripts/396): Transfer In (Monthly) >
    # Bulk Upload > DC Stock, read through V_AKS_TRF_DC_STOCK_FROM_MTF. The view maps
    # the file's RDC NAME (FRKH/KOL) to the code this plan keys on (DH24/DW01) and
    # multiplies the MTF thousands back to units (divided again below: the weekly plan
    # is in thousands since 2026-09-24); W_GRT_STK_Q is 0 (not in the file).
    # It exposes the latest SNAP_DATE only. It replaced AKS_TRF_DC_STOCK_DERIVED
    # (LQUA + ET_STOCK_DATA), which is no longer read here.
    #
    # The derived table carried ~700 categories the merchandise plan does not know — CO_STICKER,
    # FA_HARD TAG, CO_CARRY_BAG-PAPER, FA_CLIP_HNG and the like. Those are consumables
    # and fixtures, not merchandise, and they are SUPPOSED to fall out here: the maps
    # below are keyed by RDC x MAJ_CAT and only the plan's own combos are ever looked
    # up, so a category outside the 383 in SLV_TRF_BIN_CAPACITY is simply never asked
    # for. That is why no filter is applied - dropping them here would just move the
    # same decision somewhere less visible.
    dc_stk_map: dict = {}
    for row in sfdb.query(f"""
        SELECT RDC_CD, MAJ_CAT, DC_STK_Q, GRT_STK_Q, W_GRT_STK_Q
        FROM {SLV}.V_AKS_TRF_DC_STOCK_FROM_MTF
        WHERE 1 = 1
        {dc_extra}
    """, dp or None, conn=conn):
        # The view is units (x 1000 of the upload); the plan is thousands (QTY_UNIT),
        # the unit TRF_IN_Q - this plan's transfer-out - is written in since 2026-09-24.
        dc_stk_map.setdefault(row['RDC_CD'], {})[row['MAJ_CAT']] = {
            'dc':   as_float(row.get('DC_STK_Q')) / QTY_UNIT,
            'grt':  as_float(row.get('GRT_STK_Q')) / QTY_UNIT,
            'wGrt': as_float(row.get('W_GRT_STK_Q')) / QTY_UNIT,
        }

    # 5. Delivery pending — latest snapshot, same filters.
    _del_wk_cols = ', '.join(f'WK_{n}' for n in range(1, 54))
    #
    # TOT_PEND_Q off the WEEK-WISE table, which replaced the EKPO-based RDC total. Two
    # reasons, both material: EKET carries WEMNG (received qty) so the figure is
    # ordered-minus-received (29.5 M, not 60.1 M), and EINDT dates each line so the same
    # rows also break down by week. As of 2026-08-25 this reads the WEEK COLUMNS, not
    # TOT_PEND_Q: the algorithm applied a single total to every week of the run, so a
    # delivery due in week 30 was counted as on hand from week 18 onward.
    del_map: dict = {}
    for row in sfdb.query(f"""
        SELECT FY_YEAR, RDC_CD, MAJ_CAT, {_del_wk_cols}
        FROM {SLV}.AKS_TRF_DEL_PENDING_WK_DERIVED
        WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM {SLV}.AKS_TRF_DEL_PENDING_WK_DERIVED)
        {dc_extra}
    """, dp or None, conn=conn):
        # {WEEK_ID: qty}, not a total. WK_n maps to fiscal week n because
        # SP_AKS_TRF_DEL_PENDING_WK_BUILD placed each schedule line by
        # V_AKS_TRF_WEEK_CALENDAR.WEEK_ID — the same grid `weeks` is built from,
        # so these keys line up with week['WEEK_ID'] in the algorithm.
        # Keyed by plan key of the SNAPSHOT's fiscal year: the snapshot holds one
        # FY, so a run week in another FY finds nothing and reads 0 - never the
        # same week number of the snapshot's year.
        base = int(row['FY_YEAR']) * 100
        # SAP schedule lines are units; the plan is thousands (QTY_UNIT).
        del_map.setdefault(row['RDC_CD'], {})[row['MAJ_CAT']] = {
            base + n: as_float(row.get(f'WK_{n}')) / QTY_UNIT for n in range(1, 54)
            if as_float(row.get(f'WK_{n}'))
        }

    run_fys = list(dict.fromkeys(w['FY_YEAR'] for w in weeks))

    # 6. GRT contribution % by season, WK_1..WK_53 (db-scripts/283).
    grt_map: dict = {}
    for row in sfdb.query(
        f"SELECT SSN, {', '.join(WEEK_COLS)} FROM {SLV}.SLV_TRF_GRT_CONTRIBUTION", conn=conn
    ):
        ssn = ssn_out(row.get('SSN'))
        if not ssn:
            continue                        # falsy-SSN skip, exactly as the original
        # A per-season profile by week NUMBER, not a dated series - so it repeats
        # for every fiscal year of the run, keyed by plan key (the FY_WEEK the
        # algorithm is handed).
        prof = {n: as_float(row.get(f'WK_{n}')) for n in AKS_WEEK_NUMS}
        grt_map[ssn] = {fy * 100 + n: v for fy in run_fys for n, v in prof.items()}

    # 7. SSN per category.
    hier_ssn = {}
    hier_map: dict = {}      # SEG drives the template's BIN CAP default (APP 35, else 70)
    for r in sfdb.query(
        f"SELECT MAJ_CAT_NM, SSN, SEG FROM {SLV}.SLV_TRF_PRODUCT_HIERARCHY", conn=conn
    ):
        if r.get('MAJ_CAT_NM'):
            hier_ssn[r['MAJ_CAT_NM']] = ssn_out(r.get('SSN')) or 'OC'
            hier_map[r['MAJ_CAT_NM']] = {'SSN': hier_ssn[r['MAJ_CAT_NM']], 'SEG': r.get('SEG')}

    return {'weeks': weeks, 'week_where': week_where, 'rng': rng,
            'combos': combos, 'trf_map': trf_map,
            'dc_stk_map': dc_stk_map, 'del_map': del_map,
            'grt_map': grt_map, 'hier_ssn': hier_ssn,
            'store_sums': store_sums, 'hier_map': hier_map,
            'next4_map': next4_map, 'next_missing': next_missing}


def _run_purchase_plan_untracked(req: PPRequest) -> dict:
    t0 = time.time()
    with sfdb.session(warehouse=sfdb.COMPUTE_WH) as conn:
        # 0. Scoped delete FIRST — the original deletes before it loads anything.
        #    Keyed on FY_YEAR too (plan_scope), so no other fiscal year is touched.
        week_where, dp = plan_scope(*plan_range(req, conn))
        del_parts = [week_where]
        if req.rdcCd:
            del_parts.append('RDC_CD = @rdc'); dp['rdc'] = req.rdcCd
        if req.majCat:
            del_parts.append('MAJ_CAT = @mc'); dp['mc'] = req.majCat
        where = scope_clause(del_parts)
        gold_delete(conn, 'PURCHASE_PLAN', where, dp)

        inp = load_purchase_plan_inputs(req, conn)
        weeks, combos = inp['weeks'], inp['combos']
        if not weeks:
            return {'ok': False, 'error': 'No weeks found in range'}
        if not combos:
            return {'ok': False, 'error': 'No RDC × category combos found'}

        if not inp['trf_map'] and not req.allowEmptyTrfIn:
            return {
                'ok': False,
                'error': (
                    f"AKS_GOLD.TRF_IN_PLAN has no rows for WEEK_ID "
                    f"{req.startWeekId}..{req.endWeekId} with the requested filters, so every "
                    f"TRF_OUT_Q would be zero and the whole purchase plan would be silently "
                    f"meaningless. Run the weekly Transfer In plan for this range first "
                    f"(POST /aks/compute/transfer-in), or pass allowEmptyTrfIn=true if a "
                    f"zero-transfer plan is genuinely what you want."
                ),
                'emptyTrfIn': True,
            }

        # compute_purchase_plan_aks: the client template's DC-TRF OUT PLAN sheet
        # (approved 2026-09-24). The MSSQL route keeps compute_purchase_plan.
        rows = list(compute_purchase_plan_aks(
            weeks=algo_weeks(weeks),
            combos=combos,
            store_sums=inp['store_sums'],
            next4_map=inp['next4_map'],
            dc_stk_map=inp['dc_stk_map'],
            del_map=inp['del_map'],
            hier_map=inp['hier_map'],
            created_by=req.createdBy,
        ))

        # Plan key -> real WEEK_ID / FY_WEEK before anything is written; FY back to
        # the template's '2026-2027' (restore_real_weeks sets '2026').
        restore_real_weeks(rows, weeks)
        for r in rows:
            r['FY'] = f"{r['FY_YEAR']}-{r['FY_YEAR'] + 1}"
        total = gold_write(conn, 'PURCHASE_PLAN', PP_COLS, rows)

        # GRC_Q and the product hierarchy (SEG / DIV / SUB_DIV / MAJ_CAT_NM),
        # joined in Snowflake instead of being carried through the shared
        # algorithm, and scoped to the rows this run just rewrote. These five are
        # columns of AKS_GOLD.PURCHASE_PLAN only - NOT in PP_COLS, which is what
        # compute_purchase_plan (shared with MSSQL) emits. GRC_Q is REPORTING
        # ONLY: actuals already in DC_STK_Q, so it is never added to stock.
        # Restored 2026-09-24 from 478afeb, which was never merged.
        backfill_grc_q(conn, 'PURCHASE_PLAN', where, dp, divisor=QTY_UNIT)
        backfill_hierarchy(conn, 'PURCHASE_PLAN', where, dp)
        assert_no_duplicates(conn, 'PURCHASE_PLAN', ['RDC_CD', 'MAJ_CAT', 'FY_YEAR', 'WEEK_ID'], where, dp)

    elapsed_ms = int((time.time() - t0) * 1000)
    logger.info("[aks-pp/execute] DONE — %s rows in %sms", total, elapsed_ms)
    nm = inp['next_missing']
    if nm:
        logger.warning("[aks-pp/execute] TRF-OUT NEXT 4 WEEK partial for %s week(s): %s - "
                       "TRF_IN_PLAN lacks a week of their 28-day window", len(nm), ', '.join(nm))
    return {'ok': True, 'rows': total, 'weeks': len(weeks),
            'combos': len(combos), 'elapsed_ms': elapsed_ms,
            'nextWeeksMissing': nm}


def run_purchase_plan(req) -> dict:
    """Purchase Plan with a run record in AKS_OPS.AKS_COMPUTE_JOBS
    (JOB_TYPE 'WK_PURCHASE'), so the weekly page's Live Data Status can show when it
    last ran, how long it took and whether it failed - the same monitor the monthly
    page has. The helpers never raise: a bookkeeping failure costs the history row,
    never the plan. Imported here, not at module top: aks_transfer_in_month imports
    this package, so a top-level import would be circular."""
    from .aks_transfer_in_month import job_begin, job_finish, job_scope_label
    t0 = time.time()
    jid = job_begin('WK_PURCHASE', job_scope_label('full' if not (req.rdcCd or req.majCat) else 'scoped', RDC_CD=req.rdcCd, MAJ_CAT=req.majCat, WEEKS=f"{req.fyYear or ''}:{req.startWeekId}-{req.endFyYear or ''}:{req.endWeekId}"))
    try:
        res = _run_purchase_plan_untracked(req)
    except Exception as exc:
        job_finish(jid, error=str(exc), elapsed_ms=int((time.time() - t0) * 1000))
        raise
    if res.get('ok'):
        job_finish(jid, rows=int(res.get('rows') or 0), combos=int(res.get('combos') or 0),
                   elapsed_ms=int(res.get('elapsed_ms') or (time.time() - t0) * 1000))
    else:
        job_finish(jid, error=str(res.get('error') or 'failed'),
                   elapsed_ms=int((time.time() - t0) * 1000))
    return res

@router.post('/purchase-plan')
def execute_purchase_plan(req: PPRequest):
    try:
        return run_purchase_plan(req)
    except MissingSourceError as exc:
        logger.error("[aks-pp/execute] MISSING SOURCE: %s", exc)
        return {'ok': False, 'error': str(exc), 'missingSource': True}
    except Exception as exc:
        logger.error("[aks-pp/execute] ERROR: %s", exc, exc_info=True)
        raise
