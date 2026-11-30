"""aks_sub_level_month_compute.py — AKASH SIR MODULE (P4) : MONTHLY sub-level plan
on Snowflake.

Snowflake sibling of ``routes/sub_level_month_compute.py``. The live MSSQL route
is untouched.

  reads   V2RETAIL.AKS_SILVER.SLV_MTF_REV_SALE_QTY_*_W / SLV_MTF_REV_DISP_QTY_*_W /
          SLV_MTF_SUB_ST_STK_* / SLV_MTF_SUB_DC_STK_* + the shared monthly inputs
  writes  V2RETAIL.AKS_GOLD.MTF_IN_PLAN_SUB + MTF_PP_PLAN_SUB
  jobs    V2RETAIL.AKS_OPS.AKS_COMPUTE_JOBS  (JOB_TYPE = 'SUB_LEVEL …')
  algo    app.algorithms.sub_level_plan_month.*  ← IMPORTED, NOT COPIED

────────────────────────────────────────────────────────────────────────────────
EIGHT DIMENSIONS HERE. FOUR IN THE WEEKLY FAMILY. THEY ARE NOT THE SAME LIST.
────────────────────────────────────────────────────────────────────────────────
Monthly: MVGR, SZ, SEG, VND, YRN, FIT, CLR, WVE.
Weekly:  MVGR, SZ, SEG, VND.

``SEG_W`` is NOT a ninth dimension — it is the WIDE base table of SEG
(``MTF_CONT_SEG_W``). Treating it as one produces ``MTF_CONT_SEG_W_W`` and a set
of tables nothing reads. As in the weekly module the list is taken from the
shared ``LEVEL_CFG`` rather than re-typed, so the two families cannot drift.

────────────────────────────────────────────────────────────────────────────────
WHY THE _W TABLES AND NOT THE LONG VIEWS
────────────────────────────────────────────────────────────────────────────────
Copied from the original, and the reason is worth keeping: one row per key with
12 slots instead of 12 rows means a full SEG run pulls ~920K rows over the wire
rather than ~11M. The long compatibility VIEWs (``SLV_MTF_REV_SALE_QTY_SEG``,
no ``_W``) exist for ad-hoc queries; nothing here needs them.

Both are read with the ``M``/``R`` slot prefixes the original uses:
sale from ``M0..M11``, display from ``R0..R11`` — R being the SEASONALLY CAPPED
series, M the uncapped one. Reading M from the display table would silently
uncap every seasonal category, which is precisely the failure that
``SLV_DIM_PRODUCT`` being empty already causes upstream. Do not "simplify" the
two prefixes into one.

────────────────────────────────────────────────────────────────────────────────
THE OUTPUT TABLES ARE NOT CREATED HERE
────────────────────────────────────────────────────────────────────────────────
The original runs ``_ensure_output_tables()`` (CREATE TABLE IF absent) on every
call. ``AKS_GOLD.MTF_IN_PLAN_SUB`` and ``MTF_PP_PLAN_SUB`` already exist, created
by db-scripts with their grants; re-declaring their shape from inside a compute
route is how two definitions of one table start to diverge. Their ABSENCE is
therefore a named error instead — the compute refuses rather than inventing a
table and filling it.

────────────────────────────────────────────────────────────────────────────────
TRF-ONLY RUNS, AND WHAT THEY MUST NOT DELETE
────────────────────────────────────────────────────────────────────────────────
``alsoRunPP=False`` computes TRF only and MUST leave ``MTF_PP_PLAN_SUB``
completely untouched — not "recompute it empty". Preserved exactly: the PP table
is not even in the delete list on such a run.
"""
from __future__ import annotations
from ..algorithms.transfer_in_month import full_cover_rule

import json
import logging
import os
import subprocess
import sys
import time
import uuid
from typing import Any, List, Optional

from fastapi import APIRouter
from pydantic import BaseModel

from .. import sfdb
from ..algo_params import load_algo_params
from ..algorithms.sub_level_plan_month import (
    LEVEL_CFG,
    MTF_COLS_SUB,
    MTF_PP_COLS_SUB,
    build_sub_fiscal_map_wide,
    build_trf_agg_sub,
    compute_purchase_plan_month_sub,
    compute_transfer_in_month_sub,
)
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
from ..utils.mtf_window import WINDOW_SLOTS, load_window_start
from .aks_transfer_in_month import (CM_COLS, CM_NUMS, job_begin, job_finish, job_insert,
                                    job_scope_label, job_update)

logger = logging.getLogger(__name__)
router = APIRouter()


def slv(table: str) -> str:
    """dbo name → Silver mirror. One conversion point, as in the weekly module."""
    return f"{SLV}.SLV_{table}"


# Levels whose TRANSFER-IN no longer computes (user, 06-Nov-2026). VND: its generated
# sale / display tables are ~8.2M rows each (7-13x any other level) and every full
# run died of MemoryError in "computing transfer-in" after ~11-14 min, taking the
# host's RAM with it. Its PURCHASE plan still runs — see CONT_SPLIT_LEVELS.
# CLR joins it (user, 10-Nov-2026: "make it like VND"): its CO-only colour mix spread to
# every store left the per-store run hanging, so Colour is purchase-only as well.
TRF_DISABLED_LEVELS = {'VND', 'CLR'}

# ── NATIONAL-CONTRIBUTION LEVELS (user, 10-Nov-2026) ──────────────────────────────
# Vendor and Colour have NO store / RDC contribution: their MTF_CONT_<lvl>_W holds
# only the company mix (RDC_CD = 'CO', month-wise, sums to 1.00 per MAJ_CAT x month —
# measured 5,628 / 5,124 groups, all within 0.0004). Running the store-level
# purchase engine on them buys nothing but RAM: the purchase of a vendor / colour IS
# the category's purchase times that national share.
#
# So for these levels MTF_PP_PLAN_SUB is a SET-BASED split of the MAJ CAT purchase
# plan (AKS_GOLD.MTF_PP_PLAN, RDC x MAJ_CAT x month):
#     sub qty = MAJ CAT qty x CONT_PCT(MAJ_CAT, SUB_VALUE, that month)
# every quantity column scaled, ratios / capacities (GRT_CONS_PCT, BIN_CAP,
# BIN_CAP_DC_TEAM) copied. The mix is renormalised to exactly 1.00 per category x
# month so the sub rows add back to the MAJ CAT row. A category with no national
# mix gets no sub rows and is reported (unsplitCats), never silently dropped.
# Re-run the MAJ CAT purchase plan first: this reads whatever MTF_PP_PLAN holds,
# including the PO (DEL PEND) setting it was run with.
CONT_SPLIT_LEVELS = {'VND', 'CLR'}
NATIONAL_RDC = 'CO'
# MTF_PP_PLAN columns carried over unchanged (keys, labels, ratios, capacities).
_PP_SPLIT_COPY = {'RDC_CD', 'RDC_NM', 'MAJ_CAT', 'SSN', 'MONTH_ID', 'MN_ST_DT', 'MN_END_DT',
                  'CAL_YEAR', 'CAL_MONTH', 'MONTH_NM', 'GRT_CONS_PCT', 'BIN_CAP',
                  'BIN_CAP_DC_TEAM'}
_PP_SPLIT_SKIP = {'LEVEL', 'SUB_VALUE', 'CREATED_AT', 'CREATED_BY'}


def _q(col: str) -> str:
    """Quote a column only when it needs it (CM+1_TRF_OUT_Q)."""
    return col if col.replace('_', '').isalnum() and not col[0].isdigit() else f'"{col}"'


def split_pp_by_national_cont(conn, level: str, s: int, e: int, maj_cat: Optional[str],
                              created_by: str) -> dict:
    """Rewrite MTF_PP_PLAN_SUB for one national-contribution level from MTF_PP_PLAN.

    Scoped exactly like the engine path: LEVEL + month range (+ MAJ_CAT). Caller
    owns the connection and the write-phase bookkeeping.
    """
    require_object('MTF_PP_PLAN', schema='AKS_GOLD')
    cont_view = f"SLV_{LEVEL_CFG[level]['contTable']}"   # long view over MTF_CONT_<lvl>_W
    require_object(cont_view)

    src = {r['COLUMN_NAME']: r for r in sfdb.columns_of('AKS_GOLD', 'MTF_PP_PLAN')}
    dst = sfdb.columns_of('AKS_GOLD', 'MTF_PP_PLAN_SUB')
    ins_cols, sel = ['LEVEL', 'SUB_VALUE', 'CREATED_AT', 'CREATED_BY'], \
                    ['@lvl', 'c.SUB_VALUE', 'SYSDATE()', '@by']
    for r in dst:
        col = r['COLUMN_NAME']
        if col in _PP_SPLIT_SKIP or col not in src:
            continue
        ins_cols.append(col)
        if col in _PP_SPLIT_COPY or src[col]['DATA_TYPE'] != 'NUMBER':
            sel.append(f'p.{_q(col)}')
        else:
            scale = int(r['NUMERIC_SCALE'] or 0)
            sel.append(f'ROUND(p.{_q(col)} * c.CONT_PCT, {scale})')

    params: dict[str, Any] = {'lvl': level, 's': s, 'e': e, 'by': created_by or 'system',
                              'co': NATIONAL_RDC}
    pp_where = ['p.MONTH_ID BETWEEN @s AND @e']
    del_parts = ['LEVEL = @lvl', 'MONTH_ID BETWEEN @s AND @e']
    if maj_cat:
        pp_where.append('p.MAJ_CAT = @mc'); del_parts.append('MAJ_CAT = @mc')
        params['mc'] = maj_cat

    # SSN is part of the contribution key (VND has groups that differ only by SSN),
    # so the mix is summed to SUB_VALUE before it is renormalised.
    cont_cte = f"""
        c0 AS (
            SELECT MAJ_CAT, SUB_VALUE, MONTH_DATE, SUM(CONT_PCT) AS CONT_PCT
            FROM {SLV}.{cont_view}
            WHERE TRIM(RDC_CD) = @co AND CONT_PCT > 0
            GROUP BY 1, 2, 3),
        c AS (
            SELECT MAJ_CAT, SUB_VALUE, MONTH_DATE,
                   CONT_PCT / NULLIF(SUM(CONT_PCT) OVER (PARTITION BY MAJ_CAT, MONTH_DATE), 0)
                       AS CONT_PCT
            FROM c0)"""

    unsplit = sfdb.query(f"""
        WITH {cont_cte}
        SELECT DISTINCT p.MAJ_CAT FROM {GLD}.MTF_PP_PLAN p
        WHERE {' AND '.join(pp_where)}
          AND NOT EXISTS (SELECT 1 FROM c WHERE c.MAJ_CAT = p.MAJ_CAT
                                            AND c.MONTH_DATE = p.MN_ST_DT)
        ORDER BY 1
    """, params, conn=conn)
    unsplit_cats = [r['MAJ_CAT'] for r in unsplit]

    where = scope_clause(del_parts)
    gold_delete(conn, 'MTF_PP_PLAN_SUB', where, params)
    n = sfdb.execute(f"""
        INSERT INTO {GLD}.MTF_PP_PLAN_SUB ({', '.join(_q(c) for c in ins_cols)})
        WITH {cont_cte}
        SELECT {', '.join(sel)}
        FROM {GLD}.MTF_PP_PLAN p
        JOIN c ON c.MAJ_CAT = p.MAJ_CAT AND c.MONTH_DATE = p.MN_ST_DT
        WHERE {' AND '.join(pp_where)}
    """, params, conn=conn)
    if n:
        assert_no_duplicates(conn, 'MTF_PP_PLAN_SUB',
                             ['LEVEL', 'RDC_CD', 'MAJ_CAT', 'SUB_VALUE', 'MONTH_ID'], where, params)
    if unsplit_cats:
        logger.warning("[aks-sl-month] %s: %d MAJ_CAT(s) have no national mix, purchase not "
                       "split: %s", level, len(unsplit_cats), ', '.join(unsplit_cats[:20]))
    return {'pp': int(n or 0), 'unsplitCats': unsplit_cats}


class SubLevelMonthRequest(BaseModel):
    startMonthId: int
    endMonthId: int
    levels: Optional[List[str]] = ['MVGR', 'SZ', 'SEG', 'YRN', 'FIT', 'CLR', 'WVE', 'VND']
    stCd: Optional[str] = None
    majCat: Optional[str] = None
    createdBy: Optional[str] = 'system'
    runInBackground: Optional[bool] = False
    alsoRunPP: Optional[bool] = True
    # PO switch (operator, 09-Oct-2026), same as the MAJ CAT purchase plan:
    # off → DEL_PEND_Q = 0 for every sub-level row. On (default) = unchanged.
    useDelPend: Optional[bool] = True


def _has_rows(table_fq: str, conn) -> bool:
    """``SELECT TOP 1 1`` → ``LIMIT 1``.

    The original swallows every exception here and reads that as "no rows",
    which conflates "the table is empty" with "the table does not exist" and
    with "the read failed". Split apart: absence is answered by
    ``require_object`` with a named error, and only emptiness lands here.
    """
    return sfdb.query_one(f"SELECT 1 AS X FROM {table_fq} LIMIT 1", conn=conn) is not None


def _exists(name: str) -> bool:
    try:
        require_object(name)
        return True
    except MissingSourceError:
        return False


def run_sub_level_month_compute(req: SubLevelMonthRequest, conn, on_progress=None,
                                control=None) -> dict:
    """Core compute — shared by the synchronous route and the background worker.

    ``conn`` lifecycle belongs to the CALLER, exactly as in the original.
    ``on_progress(pct, stage)`` is called at the same coarse checkpoints.
    ``control`` (utils.job_control.JobControl, background runs only) makes every
    progress point a SAFE STOP: pause blocks there, cancel raises JobCancelled.
    No progress point sits between a level's scoped DELETE and its reload.
    """
    def prog(pct, stage):
        if on_progress:
            try:
                on_progress(pct, stage)
            except Exception:
                logger.warning("[aks-sl-month] progress callback failed at %s%%", pct)
        if control:
            control.checkpoint(stage)

    t0 = time.time()
    valid_levels = [l for l in (req.levels or []) if l in LEVEL_CFG]
    if not valid_levels:
        return {'ok': False, 'error': 'No valid levels specified'}

    s, e = req.startMonthId, req.endMonthId
    st_cd, maj_cat = req.stCd, req.majCat

    require_object('MTF_IN_PLAN_SUB', schema='AKS_GOLD')
    if req.alsoRunPP:
        require_object('MTF_PP_PLAN_SUB', schema='AKS_GOLD')
    for obj in ('SLV_MTF_MONTH_CALENDAR', 'SLV_TRF_STORE_MASTER', 'SLV_DIM_PRODUCT',
                'SLV_MTF_DENSITY', 'SLV_MTF_BIN_CAPACITY',
                'SLV_MTF_STORE_COVER_DAYS', 'SLV_MTF_GRT_CONTRIBUTION'):
        require_object(obj)

    prog(2, 'loading months')
    rng: dict[str, Any] = {'s': s, 'e': e}
    months = normalise_months(sfdb.query(f"""
        SELECT MONTH_ID, CAL_YEAR, CAL_MONTH, MONTH_NM, MONTH_SEQ, MN_ST_DT, MN_END_DT
        FROM {SLV}.SLV_MTF_MONTH_CALENDAR
        WHERE MONTH_ID BETWEEN @s AND @e
        ORDER BY MONTH_ID
    """, rng, conn=conn))
    if not months:
        return {'ok': False, 'error': 'No months found in range'}

    nxt = sfdb.query_one(
        f"SELECT MONTH_ID FROM {SLV}.SLV_MTF_MONTH_CALENDAR WHERE MONTH_ID > @e "
        "ORDER BY MONTH_ID LIMIT 1", {'e': e}, conn=conn)
    next_month_id = as_int(nxt['MONTH_ID']) if nxt else None

    # Universe = Store Master × Product Master, matching the parent monthly TRF
    # plan exactly; bin capacity is LEFT JOINed for BIN_CAP / BIN_CAP_DC_TEAM and
    # decides nothing. A category with no row there arrives NULL, which
    # compute_sub_level_plan_month already reads as 1. See PRODUCT MASTER IS THE
    # UNIVERSE in the header of aks_transfer_in_month.py.
    prog(5, 'loading store x category combos')
    cp: dict[str, Any] = {}
    store_f = cat_f = ''
    if st_cd:
        store_f = 'AND s.ST_CD = @st'; cp['st'] = st_cd
    if maj_cat:
        cat_f = 'AND p.MAJ_CAT = @mc'; cp['mc'] = maj_cat
    combos = rows_to_dicts(sfdb.query(f"""
        SELECT s.ST_CD, s.ST_NM, s.RDC_CD, s.RDC_NM, p.SSN, s.OP_DATE, s.STATUS,
               p.MAJ_CAT, p.SEG, b.BIN_CAP, b.BIN_CAP_DC_TEAM,
               IFNULL(d.ACC_DENSITY, 1) AS ACC_DENSITY
        FROM {SLV}.SLV_TRF_STORE_MASTER s
        CROSS JOIN {SLV}.SLV_DIM_PRODUCT p
        LEFT JOIN {SLV}.SLV_MTF_BIN_CAPACITY b ON b.MAJ_CAT = p.MAJ_CAT
        LEFT JOIN {SLV}.SLV_MTF_DENSITY d      ON d.MAJ_CAT = p.MAJ_CAT
        WHERE (s.STATUS IS NULL OR s.STATUS NOT IN ('CLOSED','INACTIVE'))
        {store_f} {cat_f}
    """, cp or None, conn=conn))
    if not combos:
        return {'ok': False, 'error': 'No store × category combos found'}
    for c in combos:
        c['SSN'] = ssn_out(c.get('SSN'))

    store_rdc = {c['ST_CD']: (c.get('RDC_CD') or '') for c in combos}
    rdc_cat_info: dict = {}
    for c in combos:
        k = (c.get('RDC_CD') or '', c['MAJ_CAT'])
        if k not in rdc_cat_info:
            rdc_cat_info[k] = {
                'RDC_NM': c.get('RDC_NM') or '', 'SSN': c.get('SSN') or 'OC', 'SEG': c.get('SEG'),
                'BIN_CAP': c.get('BIN_CAP'), 'BIN_CAP_DC_TEAM': c.get('BIN_CAP_DC_TEAM'),
            }

    prog(10, 'loading cover days, GRT %, delivery-pending')
    cov_w = 'WHERE ST_CD = @st' if st_cd else ''
    cover_map: dict = {}
    for row in sfdb.query(
        f"SELECT ST_CD, {', '.join(CM_COLS)} FROM {SLV}.SLV_MTF_STORE_COVER_DAYS {cov_w}",
        {'st': st_cd} if st_cd else None, conn=conn
    ):
        cover_map[row['ST_CD']] = [
            30.0 if row.get(f'CM_{n}') is None else as_float(row.get(f'CM_{n}'), 30)
            for n in CM_NUMS]

    grt_map: dict = {}
    for row in sfdb.query(
        f"SELECT SSN, {', '.join(CM_COLS)} FROM {SLV}.SLV_MTF_GRT_CONTRIBUTION", conn=conn
    ):
        grt_map[(ssn_out(row['SSN']) or '').strip().upper()] = [
            as_float(row.get(f'CM_{n}')) for n in CM_NUMS]

    # Delivery pending is RDC-keyed, so no store filter — preserved from the
    # original, where applying one would have silently emptied the map.
    del_pend_rdc: dict = {}
    if req.useDelPend is False:
        logger.info("[aks-sl-month] PO switch off — delivery-pending taken as 0")
    elif _exists('SLV_MTF_DEL_PEND'):
        dp_w = 'WHERE MAJ_CAT = @mc' if maj_cat else ''
        for row in sfdb.query(
            f"SELECT RDC_CD, MAJ_CAT, {', '.join(CM_COLS)} FROM {SLV}.SLV_MTF_DEL_PEND {dp_w}",
            {'mc': maj_cat} if maj_cat else None, conn=conn
        ):
            del_pend_rdc[(row['RDC_CD'] or '', row['MAJ_CAT'])] = [
                as_float(row.get(f'CM_{n}')) for n in CM_NUMS]
    else:
        logger.warning("[aks-sl-month] SLV_MTF_DEL_PEND absent — delivery-pending is empty")

    # Same Algo Config as the MAJ CAT plan (AKS_OPS.MTF_ALGO_PARAMS), read once.
    algo_params = load_algo_params(conn)

    # Slot 0 of the wide views and of the sub-level arrays (db-scripts/443).
    window_start = load_window_start(sfdb, SLV, conn)
    W = WINDOW_SLOTS

    trf_grand = 0
    pp_grand = 0
    # Time spent on the PURCHASE side (national split, PP compute, PP delete + write +
    # checks). The run monitor shows TRF IN first, then PURCHASE: TRF = elapsed - PP.
    pp_secs = 0.0
    # Per level, for runs that compute several levels: (start offset, TRF secs, PP secs).
    # The first level's TRF includes the shared setup above, so its offset is 0.
    lvl_times: dict = {}
    per_level: dict = {}
    n_levels = len(valid_levels)

    for li, level in enumerate(valid_levels):
        _lv_t0 = t0 if li == 0 else time.time()
        _lv_pp0 = pp_secs
        base = 15 + 80 * li / n_levels
        span = 80 / n_levels
        tag = f'{level} ({li + 1}/{n_levels})'
        prog(round(base), f'computing {tag}')
        cfg = LEVEL_CFG[level]

        # National-contribution levels: purchase is the MAJ CAT purchase split by
        # the national mix (set-based, no engine). Done FIRST and independent of the
        # sale tables, so a level whose transfer-in is off or not generated still
        # gets its purchase plan.
        split_pp = level in CONT_SPLIT_LEVELS and req.alsoRunPP
        split_res: dict = {}
        if split_pp:
            prog(round(base + span * 0.05), f'{tag}: splitting MAJ CAT purchase by national mix')
            if control:
                control.phase('write')
                control.checkpoint(f'{tag}: before purchase split')
            _tp = time.time()
            split_res = split_pp_by_national_cont(conn, level, s, e, maj_cat, req.createdBy)
            pp_secs += time.time() - _tp
            if control:
                control.phase('read')
            pp_grand += split_res['pp']
        if level in TRF_DISABLED_LEVELS:
            per_level[level] = {'trf': 0, 'pp': split_res.get('pp', 0), 'trfDisabled': True,
                                'unsplitCats': split_res.get('unsplitCats', [])}
            _lv_pp = pp_secs - _lv_pp0
            lvl_times[level] = (round(_lv_t0 - t0), round(max(0.0, time.time() - _lv_t0 - _lv_pp)), round(_lv_pp))
            prog(round(base + span), f"{level} done — trf=0 pp={split_res.get('pp', 0)}")
            continue

        engine_pp = req.alsoRunPP and not split_pp
        sale_w = f"SLV_{cfg['saleTable']}_W"
        disp_w = f"SLV_{cfg['dispTable']}_W"

        # A level whose generated sale table does not exist, or exists and is
        # empty, is SKIPPED — the original's behaviour, and correct: these are
        # outputs of the Node /generate-seg-qty step, so "not generated yet" is a
        # normal state, not a fault. It is reported per level, never as success.
        if not _exists(sale_w):
            logger.info("[aks-sl-month] %s: %s does not exist, skipping", level, sale_w)
            per_level[level] = {'trf': 0, 'pp': split_res.get('pp', 0), 'skipped': True,
                                'reason': 'table absent'}
            continue
        if not _has_rows(f"{SLV}.{sale_w}", conn):
            logger.info("[aks-sl-month] %s: no data in %s, skipping", level, sale_w)
            per_level[level] = {'trf': 0, 'pp': split_res.get('pp', 0), 'skipped': True,
                                'reason': 'no rows'}
            continue
        require_object(disp_w)

        qp: dict[str, Any] = {}
        qf = []
        if st_cd:
            qf.append('ST_CD = @st'); qp['st'] = st_cd
        if maj_cat:
            qf.append('MAJ_CAT = @mc'); qp['mc'] = maj_cat
        qw = ('WHERE ' + ' AND '.join(qf)) if qf else ''

        m_slots = ', '.join(f'M{i}' for i in range(12))
        r_slots = ', '.join(f'R{i}' for i in range(12))

        sale_records = rows_to_dicts(sfdb.query(
            f"SELECT ST_CD, MAJ_CAT, SUB_VALUE, FIRST_MONTH_DATE, {m_slots} "
            f"FROM {SLV}.{sale_w} {qw}", qp or None, conn=conn))
        sale_sub_map = build_sub_fiscal_map_wide(sale_records, 'M', window_start=window_start)
        prog(round(base + span * 0.10), f'{tag}: loading display qty')

        disp_records = rows_to_dicts(sfdb.query(
            f"SELECT ST_CD, MAJ_CAT, SUB_VALUE, FIRST_MONTH_DATE, {r_slots} "
            f"FROM {SLV}.{disp_w} {qw}", qp or None, conn=conn))
        disp_sub_map = build_sub_fiscal_map_wide(disp_records, 'R', window_start=window_start)
        prog(round(base + span * 0.20), f'{tag}: loading store stock')

        # Sub-level store opening stock (latest snapshot). Absence tolerated
        # (opening stock is then zero); a read error is not swallowed.
        sub_stk_map: dict = {}
        st_stk = f"SLV_{cfg['stStkTable']}"
        if _exists(st_stk):
            stk_parts = [f"SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM {SLV}.{st_stk})"]
            if st_cd:
                stk_parts.append('ST_CD = @st')
            if maj_cat:
                stk_parts.append('MAJ_CAT = @mc')
            for r in sfdb.query(f"""
                SELECT ST_CD, MAJ_CAT, CAST(SUB_VALUE AS VARCHAR(100)) AS SUB_VALUE, STK_QTY
                FROM {SLV}.{st_stk} WHERE {' AND '.join(stk_parts)}
            """, qp or None, conn=conn):
                sub_stk_map.setdefault(r['ST_CD'], {}).setdefault(r['MAJ_CAT'], {})[
                    str(r['SUB_VALUE'] or '')] = as_float(r.get('STK_QTY'))
        else:
            logger.warning("[aks-sl-month] %s: %s absent — sub opening stock is 0",
                           level, st_stk)

        # ── TRF sub-level ──
        prog(round(base + span * 0.30), f'{tag}: computing transfer-in')
        trf_rows = compute_transfer_in_month_sub(
            level=level, months=months, combos=combos,
            sale_sub_map=sale_sub_map, disp_sub_map=disp_sub_map,
            sub_stk_map=sub_stk_map, cover_map=cover_map, created_by=req.createdBy,
            window_start=window_start, params=algo_params,
        )

        pp_rows = []
        if engine_pp:
            prog(round(base + span * 0.55), f'{tag}: computing purchase plan')
            _tp = time.time()
            trf_agg = build_trf_agg_sub(trf_rows)

            sale_rdc_sub: dict = {}
            for st, cats in sale_sub_map.items():
                rdc = store_rdc.get(st, '')
                for cat, subs in cats.items():
                    for sub, arr in subs.items():
                        acc = sale_rdc_sub.setdefault((rdc, cat, str(sub)), [0.0] * W)
                        for i in range(W):
                            acc[i] += arr[i]

            dc_stk_sub: dict = {}
            dc_stk = f"SLV_{cfg['dcStkTable']}"
            if _exists(dc_stk):
                dc_parts = [f"SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM {SLV}.{dc_stk})"]
                if maj_cat:
                    dc_parts.append('MAJ_CAT = @mc')
                for r in sfdb.query(f"""
                    SELECT RDC_CD, MAJ_CAT, CAST(SUB_VALUE AS VARCHAR(100)) AS SUB_VALUE,
                           DC_STK_Q, GRT_STK_Q
                    FROM {SLV}.{dc_stk} WHERE {' AND '.join(dc_parts)}
                """, {'mc': maj_cat} if maj_cat else None, conn=conn):
                    dc_stk_sub[(r['RDC_CD'] or '', r['MAJ_CAT'], str(r['SUB_VALUE'] or ''))] = {
                        'dc': as_float(r.get('DC_STK_Q')), 'grt': as_float(r.get('GRT_STK_Q'))}
            else:
                logger.warning("[aks-sl-month] %s: %s absent — sub DC stock is 0",
                               level, dc_stk)

            # Split RDC×CAT delivery-pending down to sub by per-month sale share.
            denom: dict = {}
            for (rdc, cat, sub), arr in sale_rdc_sub.items():
                d = denom.setdefault((rdc, cat), [0.0] * W)
                for i in range(W):
                    d[i] += arr[i]
            del_pend_sub: dict = {}
            for (rdc, cat, sub), arr in sale_rdc_sub.items():
                dp = del_pend_rdc.get((rdc, cat))
                if not dp:
                    continue
                d = denom.get((rdc, cat), [0.0] * W)
                del_pend_sub[(rdc, cat, sub)] = [
                    (dp[i] * (arr[i] / d[i])) if d[i] else 0.0 for i in range(W)]

            combos_sub = []
            for (rdc, cat, sub) in trf_agg.keys():
                info = rdc_cat_info.get((rdc, cat), {})
                combos_sub.append({
                    'RDC_CD': rdc, 'RDC_NM': info.get('RDC_NM', ''), 'MAJ_CAT': cat,
                    'SSN': info.get('SSN', 'OC'), 'SEG': info.get('SEG'), 'BIN_CAP': info.get('BIN_CAP'),
                    'BIN_CAP_DC_TEAM': info.get('BIN_CAP_DC_TEAM'), 'SUB_VALUE': sub,
                })

            pp_rows = compute_purchase_plan_month_sub(
                level=level, months=months, combos_sub=combos_sub,
                trf_agg_map=trf_agg, next_month_id=next_month_id,
                sale_rdc_sub_map=sale_rdc_sub, dc_stk_sub_map=dc_stk_sub,
                grt_map=grt_map, del_pend_sub_map=del_pend_sub, created_by=req.createdBy,
                window_start=window_start, params=algo_params,
            )
            pp_secs += time.time() - _tp

        # ── Scoped delete for this level, then load ──
        # WRITE PHASE: from here to the reload there is NO stop point — a cancel or
        # pause waits until the level is fully rewritten. phase() is set BEFORE the
        # last checkpoint so the API never hard-kills between DELETE and INSERT.
        prog(round(base + span * 0.75), f'{tag}: writing to Snowflake')
        if control:
            control.phase('write')
            control.checkpoint(f'{tag}: before write')
        # MTF_PP_PLAN_SUB is absent from this list on a TRF-only run, on purpose.
        tables_to_touch = [('MTF_IN_PLAN_SUB', 'ST_CD')]
        if engine_pp:   # a split level's PP was already rewritten above
            tables_to_touch.append(('MTF_PP_PLAN_SUB', 'RDC_CD'))
        scopes: dict = {}
        for tbl, key_col in tables_to_touch:
            dp2: dict[str, Any] = {'lvl': level, 's': s, 'e': e}
            dparts = ['LEVEL = @lvl', 'MONTH_ID BETWEEN @s AND @e']
            if maj_cat:
                dparts.append('MAJ_CAT = @mc'); dp2['mc'] = maj_cat
            if st_cd and key_col == 'ST_CD':
                dparts.append('ST_CD = @st'); dp2['st'] = st_cd
            where = scope_clause(dparts)
            scopes[tbl] = (where, dp2)
            _tp = time.time()
            gold_delete(conn, tbl, where, dp2)
            if tbl == 'MTF_PP_PLAN_SUB':
                pp_secs += time.time() - _tp

        trf_n = gold_write(conn, 'MTF_IN_PLAN_SUB', MTF_COLS_SUB, trf_rows)
        _tp = time.time()
        pp_n = gold_write(conn, 'MTF_PP_PLAN_SUB', MTF_PP_COLS_SUB, pp_rows) \
            if engine_pp else 0
        pp_secs += time.time() - _tp

        if trf_n:
            w, p = scopes['MTF_IN_PLAN_SUB']
            assert_no_duplicates(conn, 'MTF_IN_PLAN_SUB',
                                 ['LEVEL', 'ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'MONTH_ID'], w, p)
        if pp_n:
            _tp = time.time()
            w, p = scopes['MTF_PP_PLAN_SUB']
            assert_no_duplicates(conn, 'MTF_PP_PLAN_SUB',
                                 ['LEVEL', 'RDC_CD', 'MAJ_CAT', 'SUB_VALUE', 'MONTH_ID'], w, p)
            pp_secs += time.time() - _tp

        if control:
            control.phase('read')
        trf_grand += trf_n
        pp_grand += pp_n                 # engine rows; split rows were added above
        pp_n += split_res.get('pp', 0)
        per_level[level] = {'trf': trf_n, 'pp': pp_n}
        if split_pp:
            per_level[level]['unsplitCats'] = split_res.get('unsplitCats', [])
        _lv_pp = pp_secs - _lv_pp0
        lvl_times[level] = (round(_lv_t0 - t0), round(max(0.0, time.time() - _lv_t0 - _lv_pp)), round(_lv_pp))
        logger.info("[aks-sl-month] %s: trf=%s pp=%s", level, trf_n, pp_n)
        prog(round(base + span), f'{level} done — trf={trf_n} pp={pp_n}')

    elapsed_ms = int((time.time() - t0) * 1000)
    pp_ms = min(elapsed_ms, int(pp_secs * 1000))
    return {'ok': True, 'trfRows': trf_grand, 'ppRows': pp_grand,
            'months': len(months), 'perLevel': per_level, 'elapsed_ms': elapsed_ms,
            'trfMs': elapsed_ms - pp_ms, 'ppMs': pp_ms,
            # "SZ@0:312/189;SEG@501:280/170" — level@startOffsetSec:trfSec/ppSec
            'levelTimes': ';'.join(f'{lv}@{o}:{t}/{p}' for lv, (o, t, p) in lvl_times.items())}


def done_stage(res: dict) -> str:
    """Final STAGE text: row counts, the TRF / PURCHASE time split, and per level
    (lv=…) when it fits the 200-char column — the page reads all three."""
    base = (f"done — trf={res.get('trfRows', 0)} pp={res.get('ppRows', 0)}"
            f" trfMs={res.get('trfMs', 0)} ppMs={res.get('ppMs', 0)}")
    lv = res.get('levelTimes') or ''
    full = f"{base} lv={lv}" if lv else base
    return full if len(full) <= 200 else base[:200]


@router.post('/sub-level-month')
def execute_sub_level_month(req: SubLevelMonthRequest):
    levels_label = '+'.join(req.levels or [])
    job_type = f'SUB_LEVEL {levels_label}'.strip()[:30]

    if not req.runInBackground:
        # A foreground run returns its result inline and hands back no job_id, so
        # without a row of its own it would leave the page's run monitor showing
        # the last BACKGROUND run - a level could be recomputed all morning and
        # the monitor would still name yesterday's job.
        t0 = time.time()
        jid = job_begin(job_type, job_scope_label(
            'foreground', ST_CD=req.stCd, MAJ_CAT=req.majCat,
            MONTHS=f"{req.startMonthId}-{req.endMonthId}"))
        try:
            with sfdb.session(warehouse=sfdb.COMPUTE_WH) as conn:
                res = run_sub_level_month_compute(req, conn)
            ms = int((time.time() - t0) * 1000)
            if res.get('ok'):
                job_finish(jid, rows=(res.get('trfRows', 0) or 0) + (res.get('ppRows', 0) or 0),
                           elapsed_ms=ms)
                try:   # TRF IN / PURCHASE split for the run monitor (see the worker)
                    job_update(jid, STAGE=done_stage(res))
                except Exception:
                    pass
            else:
                job_finish(jid, error=str(res.get('error', 'failed')), elapsed_ms=ms)
            return res
        except MissingSourceError as exc:
            logger.error("[aks-sl-month] MISSING SOURCE: %s", exc)
            job_finish(jid, error=str(exc), elapsed_ms=int((time.time() - t0) * 1000))
            return {'ok': False, 'error': str(exc), 'missingSource': True}
        except Exception as exc:
            logger.error("[aks-sl-month] ERROR: %s", exc, exc_info=True)
            job_finish(jid, error=str(exc), elapsed_ms=int((time.time() - t0) * 1000))
            return {'ok': False, 'error': str(exc)}

    job_id = str(uuid.uuid4())
    job_insert(job_id, job_type)

    script = os.path.normpath(os.path.join(
        os.path.dirname(__file__), '..', 'worker', 'aks_run_sub_level_month.py'))
    req_json = json.dumps(req.dict())
    log_dir = os.path.join(os.path.dirname(__file__), '..', '..', 'logs')
    os.makedirs(log_dir, exist_ok=True)
    log_path = os.path.join(log_dir, f'aks_sub_level_{job_id}.log')
    log_fh = open(log_path, 'w')
    subprocess.Popen([sys.executable, script, job_id, req_json], stdout=log_fh, stderr=log_fh)
    logger.info("[aks-sl-month] Background run started: job_id=%s, log=%s", job_id, log_path)
    return {'ok': True, 'async': True, 'job_id': job_id}


@router.get('/sub-level-month/status/{job_id}')
def get_sub_level_job_status(job_id: str):
    from .aks_transfer_in_month import job_status
    return job_status(job_id)


class JobControlRequest(BaseModel):
    action: str


@router.post('/sub-level-month/control/{job_id}')
def control_sub_level_job(job_id: str, req: JobControlRequest):
    """Pause / resume / cancel a BACKGROUND sub-level run.

    pause   the worker stops at its next safe point and the job reads 'paused'.
    resume  it carries on from where it stopped.
    cancel  before a level's DELETE has started (phase 'read') the worker
            process is terminated at once - nothing has been changed for that
            level. During the write it finishes that level first, then stops.
            Levels already completed in a multi-level run stay written.
    """
    from ..utils.job_control import control_job
    from .aks_transfer_in_month import job_status
    return control_job(job_id, req.action, job_status, job_update, logger)
