"""
aks_week_plan_rows.py — AKASH SIR MODULE (P2) : weekly Sale Plan compute on SNOWFLAKE.

Data-access port of ``routes/week_plan_rows.py``. The three write endpoints:
  POST /week-plan-save-rows      → compute from body rows + bulk load AKS_GOLD.GLD_WEEK_PLAN_RESULT
  POST /week-plan-stage          → same compute + bulk load AKS_SILVER.SLV_WEEK_PLAN_RESULT_STAGE
  POST /week-plan-stage-from-db  → in-Snowflake copy RESULT → STAGE (no rows over HTTP)

THE ALGORITHM IS NOT REIMPLEMENTED HERE.
Every formula, map, rounding rule and column order is IMPORTED from
``week_plan_rows`` / ``plan_formulas``:

    _compute_maps  _build_data_tuple  _norm_week_row  _area_psf  _to_d/_to_s/_to_date
    _parse_weeks   _norm_wk_entries   _norm_sql_b_entries
    _build_cap_base_maps  _build_min_rxl_map  _make_ref_flags_fn
    W_DAYS  _DATA_COLS  _ALL_FLAGS_ON  BATCH

That import IS the zero-drift guarantee: there is exactly one implementation of
the weekly plan mathematics in this repo and both targets run it. What this
module owns is only the two things a port is allowed to change — where the rows
are READ from and where they are WRITTEN to. ``app/utils/plan_formulas.py`` is
pure arithmetic with no database access, so it ports as-is; the JS helper
``planFormulas.js`` is NOT on the Python critical path (it serves the Node
weekly routes) and is untouched.

READS   DEMANFORCASTING.dbo.*        →  V2RETAIL.AKS_SILVER.SLV_*
WRITES  dbo.WEEK_PLAN_RESULT         →  V2RETAIL.AKS_GOLD.GLD_WEEK_PLAN_RESULT
        dbo.WEEK_PLAN_RESULT_STAGE   →  V2RETAIL.AKS_SILVER.SLV_WEEK_PLAN_RESULT_STAGE
        dbo.WEEK_PLAN_SAVE_LOG       →  V2RETAIL.AKS_OPS.WEEK_PLAN_SAVE_LOG

────────────────────────────────────────────────────────────────────────────────
FIVE THINGS THAT WERE MEASURED, NOT ASSUMED  (every one of them read out of
INFORMATION_SCHEMA or a live probe — see lesson 1 in the build-status doc)

1. THE STAGING TABLE IS ``SLV_WEEK_PLAN_RESULT_STAGE``, not ``SLV_WEEK_PLAN_STAGE``.
   The latter does not exist in AKS_SILVER. aksRegistry.saleplan.js is right and
   the shorter name in the task brief / plan document is wrong.

2. MSSQL ``AVG(decimal(18,4))`` TRUNCATES TO 6 DECIMALS. Snowflake's
   ``AVG(NUMBER(18,4))`` returns NUMBER(36,10). Left alone, every base-period
   average (B1..B4 LYSP/ACT) and every state average differs from SQL Server in
   the 7th decimal and the drift is then multiplied by act-qty. Verified over 7
   probe cases: TRUNC(AVG(x), 6) reproduces SQL Server EXACTLY; CAST(... AS
   NUMBER(38,6)) does NOT (it rounds where SQL Server truncates, e.g. 5/3 →
   1.666667 vs 1.666666). Every AVG below is therefore TRUNC(...,6).
   This is fidelity, not a formula change.

3. THE STORE STATE COLUMN IS ``REF_STATE``, NOT ``STATE``. SLV_DIM_STORE (like
   dbo.ST_MASTER) has BOTH. The Python original reads ISNULL(sm.REF_STATE,'')
   and that value feeds the state_avgs grouping, the AVG-MIX key and the STATE
   column of the result. Using sm.STATE would silently change NEW-store budgets.

4. SNOWFLAKE UPPER-CASES UNQUOTED ALIASES; the ported compute reads lowercase
   keys (``store_status``, ``lysp_qty``, ``week``, ``asp``, ``stat`` …). A plain
   ``AS store_status`` returns key ``STORE_STATUS`` and ``r.get('store_status')``
   is then None — the exact "plan column silently becomes zero" failure sfdb.Row
   was written for. ``_norm_week_row`` rebuilds a PLAIN dict by comprehension, so
   wrapping rows in sfdb.Row does not survive it. The fix has to be in the SQL:
   the final projection uses DOUBLE-QUOTED aliases so the result keys are
   byte-identical to the T-SQL original's.

5. ``GLD_WEEK_PLAN_RESULT.SESSION_ID`` IS ``NOT NULL``; dbo.WEEK_PLAN_RESULT's
   is nullable and /week-plan-save inserts NULL there. '' is used instead — and
   that is not a guess: the proxy's own landed-row probe is
   ``countSession(...) → WHERE SESSION_ID = @sid`` with ``String(sessionId || '')``,
   so '' is the value salePlan.js already expects to count. Documented deviation.

Plan reference: docs/AKASH_SIR_MODULE_Snowflake_Migration_Plan.xlsx sheets 06-08.
"""
from __future__ import annotations

import json
import logging
import random
import string
import threading
import time
from datetime import datetime as _datetime
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel

from .. import sfdb
# ── The algorithm. Imported, never copied. ────────────────────────────────────
from .week_plan_rows import (
    W_DAYS, BATCH, _ALL_FLAGS_ON, _DATA_COLS, _N_DATA,
    _make_ref_flags_fn, _parse_weeks, _norm_wk_entries, _norm_sql_b_entries,
    _norm_week_row, _build_cap_base_maps, _build_min_rxl_map,
    _compute_maps, _build_data_tuple, _to_weeks_str, _weeks_str,
)

logger = logging.getLogger(__name__)
router = APIRouter()

# ── Physical tables ───────────────────────────────────────────────────────────
# Read from sfdb so a database/schema override lands in one place.
SILVER = sfdb.SILVER
GOLD = sfdb.GOLD
OPS = sfdb.OPS

T_REF = f"{SILVER}.SLV_FCT_WK_REF"                 # dbo.AUTO_DISPLAY_PLAN_REF_DATA
# The PLANNING store universe, not the raw table: SLV_DIM_STORE also holds the 39
# non-store plants (RDCs, hubs, offices) as of db-script 337, and every one of them
# would otherwise arrive here as a store. The view is that table minus the plants.
T_STORE = f"{SILVER}.VW_DIM_STORE_PLANNING"      # dbo.ST_MASTER
T_PRODUCT = f"{SILVER}.SLV_DIM_PRODUCT"            # dbo.PRODUCT_MASTER
T_CAL = f"{SILVER}.SLV_DIM_CALENDAR"               # dbo.STG_ST_CALENDAR
T_WK_RXL = f"{SILVER}.SLV_STORE_WEEK_RXL"          # dbo.STORE_WEEK_RXL
T_WK_DISP = f"{SILVER}.SLV_STORE_WEEK_DISP"        # dbo.STORE_WEEK_DISP
T_REF_CONFIG = f"{SILVER}.SLV_WEEK_PLAN_REF_CONFIG"  # dbo.WEEK_PLAN_REF_CONFIG
T_RESULT = f"{GOLD}.GLD_WEEK_PLAN_RESULT"          # dbo.WEEK_PLAN_RESULT
T_STAGE = f"{SILVER}.SLV_WEEK_PLAN_RESULT_STAGE"   # dbo.WEEK_PLAN_RESULT_STAGE
T_SAVE_LOG = f"{OPS}.WEEK_PLAN_SAVE_LOG"           # dbo.WEEK_PLAN_SAVE_LOG

WK_MAX_STAGING = 3
_wk_stage_sem = threading.Semaphore(WK_MAX_STAGING)

# Column lists. Built from the SHARED _DATA_COLS so a column added to the
# algorithm cannot land in a different position here — column-order drift is the
# failure mode that produces plausible wrong numbers rather than an error.
_DATA_COL_LIST: List[str] = _DATA_COLS.split(',')
RESULT_COLS: List[str] = _DATA_COL_LIST + ['SAVED_BY', 'SESSION_ID', 'SAVED_AT']
STAGE_COLS: List[str] = ['STAGE_ID'] + _DATA_COL_LIST

# Positions of the uniqueness-key members inside the data tuple.
_IX_FY = _DATA_COL_LIST.index('FY')
_IX_FY_WEEK = _DATA_COL_LIST.index('FY_WEEK')
_IX_ST_CD = _DATA_COL_LIST.index('ST_CD')
_IX_MAJ_CAT = _DATA_COL_LIST.index('MAJ_CAT')

assert len(_DATA_COL_LIST) == _N_DATA, (
    f'aks_week_plan_rows: _DATA_COLS has {len(_DATA_COL_LIST)} names but _N_DATA={_N_DATA}')


# ── aks_target ────────────────────────────────────────────────────────────────
def _require_sf_target(aks_target) -> None:
    """Honour salePlan.js's ``aks_target`` flag.

    The write proxies stamp ``aks_target:'snowflake'`` and then count what landed
    (mlWriteThrough). The READ proxies (mlPassThrough) do NOT stamp anything, so
    absence of the flag cannot be treated as "wrong target" — this router is
    mounted on its own /aks/compute prefix and everything reaching it is meant
    for Snowflake. What must never be silent is an explicitly WRONG target.
    """
    t = str(aks_target or '').strip().lower()
    if t and t not in ('snowflake', 'sf'):
        raise HTTPException(
            400,
            f"aks_target={aks_target!r} was sent to the Snowflake weekly compute engine. "
            f"This router only writes V2RETAIL.AKS_* — refusing rather than writing the "
            f"wrong target under an AKASH heading. Use /compute/* for the SQL Server engine.")


# ── Request models ────────────────────────────────────────────────────────────
class WkBEntry(BaseModel):
    fy: str
    weeks: List[Any]


class AksWkSaveRowsRequest(BaseModel):
    fy: str
    weeks: List[Any]
    rows: List[Dict[str, Any]]
    session_id: Optional[str] = None
    all_weeks: Optional[List[Any]] = None
    b1_weeks: Optional[Any] = None
    b2_weeks: Optional[Any] = None
    b3_weeks: Optional[Any] = None
    b4_weeks: Optional[Any] = None
    b1_entries: Optional[List[WkBEntry]] = []
    b2_entries: Optional[List[WkBEntry]] = []
    b3_entries: Optional[List[WkBEntry]] = []
    b4_entries: Optional[List[WkBEntry]] = []
    cap_pct: Optional[float] = 200
    min_lysp_pct: Optional[float] = 80
    min_lysp_by_year_week_season: Optional[Dict] = {}
    min_lysp_default_pct: Optional[float] = None
    sale_q_cap_by_year_week_season: Optional[Dict] = {}
    sale_q_cap_default_pct: Optional[float] = None
    ref_pct: Optional[Dict[str, Dict[str, Any]]] = {}
    weekly_days: Optional[int] = 7
    lakh_factor: Optional[float] = 100000
    str_q_div: Optional[float] = 120
    bgt_avg_div: Optional[float] = 7
    bgt_special_stores: Optional[List[str]] = ['HO25']
    bgt_special_divs: Optional[List[str]] = ['KIDS']
    saved_by: Optional[str] = 'system'
    gen_start: Optional[str] = None
    aks_target: Optional[str] = None


class AksWkStageRequest(BaseModel):
    fy: str
    weeks: List[Any]
    rows: Optional[List[Dict[str, Any]]] = []
    stage_id: Optional[str] = None
    b1_entries: Optional[List[WkBEntry]] = []
    b2_entries: Optional[List[WkBEntry]] = []
    b3_entries: Optional[List[WkBEntry]] = []
    b4_entries: Optional[List[WkBEntry]] = []
    st_cds: Optional[List[str]] = []
    maj_cats: Optional[List[str]] = []
    segs: Optional[List[str]] = []
    divs: Optional[List[str]] = []
    sub_divs: Optional[List[str]] = []
    cap_pct: Optional[float] = 200
    min_lysp_pct: Optional[float] = 80
    min_lysp_by_year_week_season: Optional[Dict] = {}
    min_lysp_default_pct: Optional[float] = None
    sale_q_cap_by_year_week_season: Optional[Dict] = {}
    sale_q_cap_default_pct: Optional[float] = None
    ref_pct: Optional[Dict[str, Dict[str, Any]]] = {}
    weekly_days: Optional[int] = 7
    lakh_factor: Optional[float] = 100000
    str_q_div: Optional[float] = 120
    bgt_avg_div: Optional[float] = 7
    bgt_special_stores: Optional[List[str]] = ['HO25']
    bgt_special_divs: Optional[List[str]] = ['KIDS']
    saved_by: Optional[str] = 'system'
    aks_target: Optional[str] = None


class AksWkStageFromDbRequest(BaseModel):
    stage_id: str
    session_id: str = ''
    fy: str
    weeks: List[int]
    aks_target: Optional[str] = None


# ── Week Ref Config (Snowflake replacement for db.load_week_ref_active_flags) ──
def load_week_ref_active_flags_sf(fy) -> Dict[int, Dict[str, bool]]:
    """Per-week active flags from SLV_WEEK_PLAN_REF_CONFIG.

    Line-for-line equivalent of ``app.db.load_week_ref_active_flags``: same
    column map (BASE1..4 → b1..b4, RXL_GR → min_rxl, LYSP → min_lysp), same
    "active iff 1/true" rule, same "any error → {}" contract, and FY_WEEK is
    still used directly because it is already fiscal-relative.

    NOTE the flags are BOOLEAN in Snowflake (bit in MSSQL), so the driver hands
    back Python True/False rather than 1/0. ``on()`` accepts both, unchanged.

    A week that has NO row is absent from the result and the caller then treats
    it as all-active — so an EMPTY config table means "everything on", which is
    NOT the same as a table full of all-false rows. Getting these two states
    confused flips PLAN_QTY between "the real plan" and "zero for every row".
    """
    flags: Dict[int, Dict[str, bool]] = {}
    try:
        rows = sfdb.query(
            f"SELECT FY_WEEK, BASE1, BASE2, BASE3, BASE4, RXL_GR, LYSP "
            f"FROM {T_REF_CONFIG} WHERE FY = @fy",
            {'fy': str(fy)}, warehouse=sfdb.READ_WH)
        on = lambda v: v is True or v == 1
        for row in rows:
            wk = int(row['FY_WEEK'])
            flags[wk] = {
                'b1': on(row['BASE1']), 'b2': on(row['BASE2']),
                'b3': on(row['BASE3']), 'b4': on(row['BASE4']),
                'min_rxl': on(row['RXL_GR']), 'min_lysp': on(row['LYSP']),
            }
    except Exception as exc:
        logger.warning(f'[aks-week] week ref config read failed, treating all weeks active: {exc}')
        return {}
    return flags


# ── Weekly ref-data fetch (Snowflake translation of the T-SQL) ────────────────
def _avg_multi(entries, col: str) -> str:
    """Snowflake form of ``_mk_cond_multi``.

    ``TRUNC(..., 6)`` is what makes this identical to SQL Server rather than
    merely similar — see header note 2. The no-base placeholder keeps the
    NUMBER(18,4) type so the AVGs in state_avgs still type-check.
    """
    if not entries:
        return 'CAST(NULL AS NUMBER(18,4))'
    conds = ' OR '.join(
        f"(FY_YEAR='{f}' AND FY_WEEK IN ({','.join(str(w) for w in wks)}))"
        for f, wks in entries
    )
    return f'TRUNC(AVG(CASE WHEN {conds} THEN {col} END), 6)'


# The 24 base measure aliases, in the original's order.
_B_ALIASES = [
    ('LYSP_SALE_Q', 'lysp_qty'), ('LYSP_SALE_V', 'lysp_val'), ('LYSP_GM_VAL', 'lysp_gm'),
    ('ACT_SALE_Q', 'act_qty'), ('ACT_SALE_V', 'act_val'), ('GM_VAL', 'gm_val'),
]


def fetch_week_ref_rows_sf(fy_clean, main_wks, b1e, b2e, b3e, b4e,
                           st_cds, maj_cats, segs, divs, sub_divs) -> List[Dict[str, Any]]:
    """Snowflake port of ``week_plan_rows._fetch_week_ref_rows``.

    Structural conversions (plan sheet 07-08), nothing else:
      #fb temp table + 2 indexes + padding INSERT  →  fb_base / fb_pad / fb CTEs
      ISNULL                                       →  COALESCE
      (SELECT MAX(v) FROM (VALUES ...) x(v))       →  GREATEST(...)
      WITH (NOLOCK) / OPTION (RECOMPILE)           →  dropped (MVCC, no hints)
      AVG(decimal(18,4))                           →  TRUNC(AVG(...), 6)
      lower-case output aliases                    →  double-quoted

    ``hide_no_history`` is deliberately NOT honoured, because the original does
    not honour it either: the padding CTE always runs, so all stores appear for
    the plan weeks. (The Node ref-explorer DOES honour it — that endpoint has a
    different contract. Do not "align" them.)

    GREATEST vs MAX-over-VALUES: GREATEST returns NULL if ANY argument is NULL,
    which would be a silent behaviour change. It cannot fire here — every
    argument is a ``CASE ... ELSE 0``, a ``COALESCE(x,0)*0.80`` or the literal
    0.0 — and the trailing 0.0 keeps the floor at zero exactly as the VALUES
    list did.
    """
    all_base_wks = list({w for _, wks in b1e + b2e + b3e + b4e for w in wks})
    all_wks_set = sorted({*main_wks, *all_base_wks})
    all_wks_csv = ','.join(str(w) for w in all_wks_set)
    main_wks_csv = ','.join(str(w) for w in sorted(main_wks))
    all_fys = list({fy_clean, *(f for f, _ in b1e + b2e + b3e + b4e)})
    fy_in = ','.join(f"'{f}'" for f in all_fys)
    has_base = bool(b1e or b2e or b3e or b4e)

    def _san(v):
        return str(v).replace("'", "''")[:100]

    def _in_clause(col, vals):
        if not vals:
            return ''
        quoted = ','.join(f"'{_san(v)}'" for v in vals)
        return f'AND {col} IN ({quoted})'

    st_filt = _in_clause('r.ST_CD', st_cds)
    cat_filt = _in_clause('r.MAJ_CAT', maj_cats)
    seg_f = _in_clause('SEG', segs)
    div_f = _in_clause('DIV', divs)
    sub_f = _in_clause('SUB_DIV', sub_divs)
    pm_filt = f"WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> '' {seg_f} {div_f} {sub_f}"
    st_pad = _in_clause('sm.ST_CD', st_cds)

    b_list = [b1e, b2e, b3e, b4e]
    if has_base:
        base_cols = ',\n             '.join(
            f'{_avg_multi(be, col)} AS b{i}_{alias}'
            for i, be in enumerate(b_list, 1)
            for col, alias in _B_ALIASES
        )
        ab_cols = ',\n          '.join(
            f'ab.b{i}_{a}' for i in range(1, 5) for _, a in _B_ALIASES
        )
        ref_cols = ', '.join(
            f'{"COALESCE(ab.b" + str(i) + "_act_qty,0)" if b_list[i - 1] else "NULL"} AS ref{i}_qty'
            for i in range(1, 5)
        )
        all_bases_cte = f"""all_bases AS (
      SELECT ST_CD, MAJ_CAT,
             {base_cols}
      FROM fb
      GROUP BY ST_CD, MAJ_CAT
  ),"""
        base_join = 'LEFT JOIN all_bases ab ON ab.ST_CD=f.ST_CD AND ab.MAJ_CAT=f.MAJ_CAT'
    else:
        null4 = 'CAST(NULL AS NUMBER(18,4))'
        ab_cols = ',\n          '.join(
            f'{null4} AS b{i}_{a}' for i in range(1, 5) for _, a in _B_ALIASES
        )
        ref_cols = ', '.join(f'NULL AS ref{i}_qty' for i in range(1, 5))
        all_bases_cte = ''
        base_join = ''

    # step1's base columns are referenced by the aggregate/budget blocks below
    # under their unquoted (upper-cased) names; only the FINAL projection quotes
    # them, so the intermediate SQL stays readable.
    budget_qty = """CASE
            WHEN s.STORE_STATUS = 'OLD' THEN GREATEST(
                CASE WHEN COALESCE(s.B4_LYSP_VAL,0)>0 THEN COALESCE(s.LYSP_VAL,0)/s.B4_LYSP_VAL*COALESCE(s.ACT_QTY,0)       ELSE 0 END,
                CASE WHEN COALESCE(s.B4_LYSP_VAL,0)>0 THEN COALESCE(s.B1_LYSP_VAL,0)/s.B4_LYSP_VAL*COALESCE(s.B1_ACT_QTY,0) ELSE 0 END,
                CASE WHEN COALESCE(s.B4_LYSP_VAL,0)>0 THEN COALESCE(s.B2_LYSP_VAL,0)/s.B4_LYSP_VAL*COALESCE(s.B2_ACT_QTY,0) ELSE 0 END,
                CASE WHEN COALESCE(s.B4_LYSP_VAL,0)>0 THEN COALESCE(s.B3_LYSP_VAL,0)/s.B4_LYSP_VAL*COALESCE(s.B3_ACT_QTY,0) ELSE 0 END,
                COALESCE(s.B4_LYSP_QTY,0) * 0.80,
                COALESCE(s.B3_LYSP_QTY,0) * 0.80,
                0.0)
            ELSE GREATEST(
                CASE WHEN COALESCE(sa.AVG_LYSP_REF4,0)>0 THEN COALESCE(sa.AVG_LYSP_BASE,0)/sa.AVG_LYSP_REF4*COALESCE(sa.AVG_BASE_QTY,0) ELSE 0 END,
                CASE WHEN COALESCE(sa.AVG_LYSP_REF4,0)>0 THEN COALESCE(sa.AVG_LYSP_REF1,0)/sa.AVG_LYSP_REF4*COALESCE(sa.AVG_REF1_QTY,0) ELSE 0 END,
                CASE WHEN COALESCE(sa.AVG_LYSP_REF4,0)>0 THEN COALESCE(sa.AVG_LYSP_REF2,0)/sa.AVG_LYSP_REF4*COALESCE(sa.AVG_REF2_QTY,0) ELSE 0 END,
                CASE WHEN COALESCE(sa.AVG_LYSP_REF4,0)>0 THEN COALESCE(sa.AVG_LYSP_REF3,0)/sa.AVG_LYSP_REF4*COALESCE(sa.AVG_REF3_QTY,0) ELSE 0 END,
                0.0)
        END"""

    # Final projection. QUOTED aliases keep the result-dict keys byte-identical
    # to the T-SQL original's, which is what lets the imported compute read them.
    step1_out = ',\n           '.join([
        '"week"', 's.ST_CD', 's.MAJ_CAT',
        's.STORE_STATUS AS "store_status"', 's.STATE AS "state"',
        's.REF_GRP_NEW AS "ref_grp_new"', 's.REF_GRP_OLD AS "ref_grp_old"',
        's.ST_NM', 's.ST_OP_DATE AS "st_op_date"',
        's.FY_WK_ST_DT', 's.FY_WK_END_DT',
        's.LYSP_QTY AS "lysp_qty"', 's.LYSP_VAL AS "lysp_val"', 's.LYSP_GM AS "lysp_gm"',
        's.ACT_QTY AS "act_qty"', 's.ACT_VAL AS "act_val"', 's.ACT_GM AS "act_gm"',
    ] + [
        f's.B{i}_{a.upper()} AS "b{i}_{a}"' for i in range(1, 5) for _, a in _B_ALIASES
    ] + [
        f's.REF{i}_QTY AS "ref{i}_qty"' for i in range(1, 5)
    ])

    sql = f"""
WITH pm_cats AS (
    SELECT DISTINCT MAJ_CAT FROM {T_PRODUCT}
    {pm_filt}
),
fb_base AS (
    SELECT r.ST_CD, r.MAJ_CAT, r.FY_YEAR, r.FY_WEEK,
           UPPER(COALESCE(sm.STATUS,'OLD')) AS STORE_STATUS,
           COALESCE(sm.REF_STATE,'')        AS STATE,
           COALESCE(sm.REF_GRP_NEW, 0)      AS REF_GRP_NEW,
           COALESCE(sm.REF_GRP_OLD, 0)      AS REF_GRP_OLD,
           COALESCE(sm.ST_NM,'')            AS ST_NM,
           sm.OP_DATE                       AS ST_OP_DATE,
           r.WK_START_DT, r.WK_END_DT,
           r.LYSP_SALE_Q, r.LYSP_SALE_V, r.LYSP_GM_VAL,
           r.ACT_SALE_Q,  r.ACT_SALE_V,  r.GM_VAL
    FROM {T_REF} r
    INNER JOIN {T_STORE} sm ON sm.ST_CD = r.ST_CD
    INNER JOIN pm_cats pm   ON pm.MAJ_CAT = r.MAJ_CAT
    WHERE r.FY_YEAR IN ({fy_in}) AND r.FY_WEEK IN ({all_wks_csv}) {st_filt} {cat_filt}
),
fb_pad AS (
    SELECT sm.ST_CD, cats.MAJ_CAT, '{fy_clean}' AS FY_YEAR, wks.FY_WEEK,
           UPPER(COALESCE(sm.STATUS,'OLD')), COALESCE(sm.REF_STATE,''),
           COALESCE(sm.REF_GRP_NEW, 0), COALESCE(sm.REF_GRP_OLD, 0),
           COALESCE(sm.ST_NM,''), sm.OP_DATE,
           CAST(NULL AS DATE), CAST(NULL AS DATE),
           CAST(NULL AS NUMBER(18,4)), CAST(NULL AS NUMBER(18,4)), CAST(NULL AS NUMBER(18,4)),
           CAST(NULL AS NUMBER(18,4)), CAST(NULL AS NUMBER(18,4)), CAST(NULL AS NUMBER(18,4))
    FROM {T_STORE} sm
    CROSS JOIN (SELECT DISTINCT MAJ_CAT FROM fb_base) cats
    CROSS JOIN (SELECT DISTINCT FY_WEEK FROM fb_base
                WHERE FY_YEAR = '{fy_clean}' AND FY_WEEK IN ({main_wks_csv})) wks
    WHERE NOT EXISTS (
        SELECT 1 FROM fb_base f2
        WHERE f2.ST_CD = sm.ST_CD AND f2.MAJ_CAT = cats.MAJ_CAT
          AND f2.FY_YEAR = '{fy_clean}' AND f2.FY_WEEK = wks.FY_WEEK
    ) {st_pad}
),
fb AS (SELECT * FROM fb_base UNION ALL SELECT * FROM fb_pad),
cal AS (
    SELECT FY_FY_WK AS FY_WEEK,
           MIN(FY_WK_ST_DT)  AS FY_WK_ST_DT,
           MAX(FY_WK_END_DT) AS FY_WK_END_DT
    FROM {T_CAL}
    WHERE FY = '{fy_clean}'
    GROUP BY FY_FY_WK
),
{all_bases_cte}
step1 AS (
    SELECT
        f.FY_WEEK AS "week", f.ST_CD, f.MAJ_CAT,
        f.STORE_STATUS, f.STATE, f.REF_GRP_NEW, f.REF_GRP_OLD,
        f.ST_NM, f.ST_OP_DATE,
        cal.FY_WK_ST_DT, cal.FY_WK_END_DT,
        f.LYSP_SALE_Q AS LYSP_QTY, f.LYSP_SALE_V AS LYSP_VAL, f.LYSP_GM_VAL AS LYSP_GM,
        f.ACT_SALE_Q  AS ACT_QTY,  f.ACT_SALE_V  AS ACT_VAL,  f.GM_VAL      AS ACT_GM,
        {ab_cols},
        {ref_cols}
    FROM fb f
    LEFT JOIN cal ON cal.FY_WEEK = f.FY_WEEK
    {base_join}
    WHERE f.FY_YEAR = '{fy_clean}' AND f.FY_WEEK IN ({main_wks_csv})
),
state_avgs AS (
    SELECT "week" AS WEEK_NO, STATE, MAJ_CAT,
           TRUNC(AVG(COALESCE(ACT_QTY,0)),  6) AS AVG_BASE_QTY,
           TRUNC(AVG(COALESCE(LYSP_QTY,0)), 6) AS AVG_LYSP_BASE_QTY,
           TRUNC(AVG(COALESCE(LYSP_VAL,0)), 6) AS AVG_LYSP_BASE,
           TRUNC(AVG(B1_ACT_QTY),  6) AS AVG_REF1_QTY, TRUNC(AVG(B1_LYSP_VAL), 6) AS AVG_LYSP_REF1,
           TRUNC(AVG(B2_ACT_QTY),  6) AS AVG_REF2_QTY, TRUNC(AVG(B2_LYSP_VAL), 6) AS AVG_LYSP_REF2,
           TRUNC(AVG(B3_ACT_QTY),  6) AS AVG_REF3_QTY, TRUNC(AVG(B3_LYSP_VAL), 6) AS AVG_LYSP_REF3,
           TRUNC(AVG(B3_LYSP_QTY), 6) AS AVG_LYSP_REF3_QTY,
           TRUNC(AVG(B4_ACT_QTY),  6) AS AVG_REF4_QTY, TRUNC(AVG(B4_LYSP_VAL), 6) AS AVG_LYSP_REF4,
           TRUNC(AVG(B4_LYSP_QTY), 6) AS AVG_LYSP_REF4_QTY
    FROM step1
    WHERE STORE_STATUS = 'OLD' AND LYSP_QTY IS NOT NULL
    GROUP BY "week", STATE, MAJ_CAT
)
SELECT t.*,
       CASE WHEN COALESCE(t."asp",0) > 0 THEN ROUND(t."budget_qty" * t."asp", 0) ELSE NULL END AS "budget_val"
FROM (
    SELECT {step1_out},
           pm.SEG AS "seg", pm.DIV AS "div_cat", pm.SUB_DIV AS "sub_div",
           pm.SSN AS "ssn", pm.ASP AS "asp",
           wrxl.RXL_VALUE AS "rxl_value", CAST(NULL AS NUMBER(18,4)) AS "lysp_rxl_value",
           swd.DISP_VALUE AS "disp_value",
           sm_apf.APF AS "apf", pm.DENSITY_7FT AS "density_7ft",
           sm_apf.STATUS AS "stat",
           {budget_qty} AS "budget_qty"
    FROM step1 s
    LEFT JOIN {T_PRODUCT} pm ON pm.MAJ_CAT = s.MAJ_CAT
    LEFT JOIN state_avgs sa
           ON sa.WEEK_NO = s."week" AND sa.STATE = s.STATE AND sa.MAJ_CAT = s.MAJ_CAT
    LEFT JOIN {T_WK_RXL} wrxl
           ON wrxl.ST_CD = s.ST_CD AND wrxl.FY_YEAR = '{fy_clean}' AND wrxl.FY_WEEK = s."week"
    LEFT JOIN {T_WK_DISP} swd
           ON swd.ST_CD = s.ST_CD AND swd.MAJCAT = s.MAJ_CAT
          AND swd.FY_YEAR = '{fy_clean}' AND swd.FY_WEEK = s."week"
    LEFT JOIN {T_STORE} sm_apf ON sm_apf.ST_CD = s.ST_CD
) t
ORDER BY t.ST_CD, t.MAJ_CAT, t."week"
"""
    t0 = time.time()
    out: List[Dict[str, Any]] = []
    with sfdb.session(warehouse=sfdb.COMPUTE_WH) as conn:
        cur = conn.cursor()
        try:
            cur.execute(sql)
            cols = [d[0] for d in cur.description]
            while True:
                chunk = cur.fetchmany(20_000)
                if not chunk:
                    break
                out.extend(dict(zip(cols, r)) for r in chunk)
        except Exception as exc:
            logger.error(f'[aks-week] ref fetch failed: {exc}')
            raise
        finally:
            cur.close()
    logger.info(f'[aks-week] ref fetch {len(out)} rows in {int((time.time() - t0) * 1000)}ms '
                f'fy={fy_clean} weeks={sorted(main_wks)}')
    return out


# ── Write path ────────────────────────────────────────────────────────────────
def dedupe_by_key(tuples: List[tuple], key_ix: List[int], label: str):
    """Drop duplicate rows on the uniqueness key, keeping the FIRST occurrence.

    Snowflake enforces no UNIQUE constraint, so ``UQ_WPR_SESSION_KEY`` only
    survives as an assertion — and an assertion that fires AFTER the DML has
    already replaced the previous good plan is a bad trade (that exact ordering
    mistake is defect #1 in this project's own tally). De-duplicating BEFORE the
    load means the assertion is a verification rather than a post-mortem.

    A duplicate here is a symptom, never something to shrug at: it means a
    reference/master join fanned out (the disp-budget ×2 fan-out was a real
    shipped bug), so the drop is logged loudly and returned to the caller.
    """
    seen = set()
    kept: List[tuple] = []
    dropped = 0
    examples: List[tuple] = []
    for t in tuples:
        k = tuple(t[i] for i in key_ix)
        if k in seen:
            dropped += 1
            if len(examples) < 5:
                examples.append(k)
            continue
        seen.add(k)
        kept.append(t)
    if dropped:
        logger.error(
            f'[aks-week] {label}: DROPPED {dropped} duplicate rows on the uniqueness key '
            f'before load (kept {len(kept)}). This means a join fanned out — first keys: {examples}')
    return kept, dropped, examples


def assert_unique(table: str, key_cols: List[str], where: str, params: dict) -> dict:
    """Post-write uniqueness check — the replacement for the UNIQUE index.

    Runs against what is actually IN the table for this scope, not against the
    in-memory tuples, so it also catches rows a concurrent writer left behind.
    """
    keys = ', '.join(key_cols)
    row = sfdb.query_one(
        f"SELECT COUNT(*) AS DUP_GROUPS, COALESCE(SUM(N) - COUNT(*), 0) AS EXTRA_ROWS FROM ("
        f"  SELECT {keys}, COUNT(*) AS N FROM {table} WHERE {where} "
        f"  GROUP BY {keys} HAVING COUNT(*) > 1)",
        params, warehouse=sfdb.READ_WH)
    dup_groups = int((row and row['DUP_GROUPS']) or 0)
    extra = int((row and row['EXTRA_ROWS']) or 0)
    ok = dup_groups == 0
    if not ok:
        logger.error(f'[aks-week] UNIQUENESS ASSERTION FAILED on {table} ({keys}): '
                     f'{dup_groups} duplicate groups, {extra} extra rows')
    return {'name': f'unique:{table}', 'ok': ok, 'key': key_cols,
            'duplicate_groups': dup_groups, 'extra_rows': extra}


def _build_tuples(rows, fy_clean, P, extra_head=(), extra_tail=()):
    """Run the SHARED _build_data_tuple over every row, in order."""
    out = []
    for r in rows:
        data = _build_data_tuple(
            r, fy_clean, P['b1e'], P['b2e'], P['b3e'], P['b4e'],
            P['min_lysp_yws_map'], P['min_lysp_fallback'],
            P['m_lakh'], P['m_str_q_div'], P['m_days'],
            P['helpers'], P['m_plan_val'], P['m_avg_mix_val'], P['m_store_avg_mix_sum'],
            P['m_bgt_map'], P['m_store_bgt_val_sum'], P['m_store_bgt_sale_avg_sum'],
            fy_yr=P['fy_yr'], ref_flags_fn=P['ref_flags_fn'])
        out.append(tuple(extra_head) + data + tuple(extra_tail))
    return out


def _prep_maps(req, fy_clean, plan_weeks, rows) -> dict:
    """Parameter parsing + map building — identical call shape to the original."""
    m_lakh = float(req.lakh_factor or 100000)
    m_str_q_div = float(req.str_q_div or 120)
    m_days = float(req.bgt_avg_div or req.weekly_days or W_DAYS)
    m_spec_stores = list(req.bgt_special_stores or ['HO25'])
    m_spec_divs = list(req.bgt_special_divs or ['KIDS'])
    min_lysp_fallback = float(
        req.min_lysp_default_pct if req.min_lysp_default_pct is not None
        else (req.min_lysp_pct or 80))
    min_lysp_yws_map = {int(yr): {int(w): dict(s) for w, s in wks.items()}
                        for yr, wks in (req.min_lysp_by_year_week_season or {}).items()}
    fy_yr = int(fy_clean.split('-')[0]) if '-' in fy_clean else 0

    b1e = _norm_wk_entries(req.b1_entries)
    b2e = _norm_wk_entries(req.b2_entries)
    b3e = _norm_wk_entries(req.b3_entries)
    b4e = _norm_wk_entries(req.b4_entries)

    cap_yws_map, cap_fallback, base_yws_maps, base_fallbacks = _build_cap_base_maps(req)
    min_rxl_yws_map, min_rxl_fallback = _build_min_rxl_map(req)
    ref_flags_fn = _make_ref_flags_fn(load_week_ref_active_flags_sf(req.fy))

    (helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
     m_y_map, m_bgt_map, m_store_bgt_val_sum,
     m_store_bgt_sale_avg_sum) = _compute_maps(
        rows, b1e, b2e, b3e, b4e, min_lysp_yws_map, min_lysp_fallback,
        m_lakh, m_spec_stores, m_spec_divs, m_days, fy_yr=fy_yr,
        cap_yws_map=cap_yws_map, cap_fallback=cap_fallback,
        base_yws_maps=base_yws_maps, base_fallbacks=base_fallbacks, ref_flags_fn=ref_flags_fn,
        min_rxl_yws_map=min_rxl_yws_map, min_rxl_fallback=min_rxl_fallback)

    return dict(
        fy_clean=fy_clean, plan_weeks=plan_weeks,
        b1e=b1e, b2e=b2e, b3e=b3e, b4e=b4e,
        m_lakh=m_lakh, m_str_q_div=m_str_q_div, m_days=m_days,
        m_spec_stores=m_spec_stores, m_spec_divs=m_spec_divs,
        min_lysp_fallback=min_lysp_fallback, min_lysp_yws_map=min_lysp_yws_map,
        fy_yr=fy_yr, ref_flags_fn=ref_flags_fn, rows=rows,
        helpers=helpers, m_plan_val=m_plan_val, m_avg_mix_val=m_avg_mix_val,
        m_store_avg_mix_sum=m_store_avg_mix_sum, m_y_map=m_y_map, m_bgt_map=m_bgt_map,
        m_store_bgt_val_sum=m_store_bgt_val_sum,
        m_store_bgt_sale_avg_sum=m_store_bgt_sale_avg_sum,
    )


def upsert_save_log(*, session_id, fy_clean, weeks_str, row_count, duration_ms,
                    saved_by, base_weeks, algo_params_json, gen_start, conn=None):
    """AKS_OPS.WEEK_PLAN_SAVE_LOG upsert.

    T-SQL's ``IF EXISTS ... UPDATE ... ELSE INSERT`` becomes a MERGE, matching
    the idiom salePlan.js's upsertSaveLog already uses so the two writers cannot
    disagree about the shape of a log row. ID is app-assigned MAX+1 (identity
    columns are not migrated) and FILTER_JSON / ALGO_PARAMS_JSON are VARIANT, so
    they go in through TRY_PARSE_JSON.

    Non-fatal by contract: the original swallows a log failure so a good save is
    never reported as failed because of an audit row.
    """
    new_id = int(sfdb.scalar(f"SELECT COALESCE(MAX(ID),0)+1 FROM {T_SAVE_LOG}", conn=conn) or 1)
    sfdb.execute(
        f"""MERGE INTO {T_SAVE_LOG} t
            USING (SELECT @sid AS SESSION_ID) s ON t.SESSION_ID = s.SESSION_ID
            WHEN MATCHED THEN UPDATE SET
                t.ROW_COUNT        = COALESCE(t.ROW_COUNT, 0) + @rows,
                t.DURATION_MS      = COALESCE(t.DURATION_MS, 0) + @dur,
                t.ALGO_PARAMS_JSON = TRY_PARSE_JSON(@algo),
                t.GEN_START        = COALESCE(t.GEN_START, @gen_start)
            WHEN NOT MATCHED THEN
                INSERT (ID, SESSION_ID, FY, WEEKS, FILTER_JSON, ROW_COUNT, DURATION_MS,
                        SAVED_BY, SAVED_AT, B1_WEEKS, B2_WEEKS, B3_WEEKS, B4_WEEKS,
                        ALGO_PARAMS_JSON, GEN_START)
                VALUES (@nid, @sid, @fy, @weeks, TRY_PARSE_JSON('{{}}'), @rows, @dur,
                        @sby, CURRENT_TIMESTAMP(), @b1, @b2, @b3, @b4,
                        TRY_PARSE_JSON(@algo), @gen_start)""",
        {'sid': session_id, 'nid': new_id, 'fy': fy_clean, 'weeks': weeks_str,
         'rows': int(row_count), 'dur': int(duration_ms), 'sby': saved_by,
         'b1': base_weeks[0], 'b2': base_weeks[1], 'b3': base_weeks[2], 'b4': base_weeks[3],
         'algo': algo_params_json, 'gen_start': gen_start},
        conn=conn)


# ── POST /week-plan-save-rows ─────────────────────────────────────────────────
@router.post('/week-plan-save-rows')
def aks_week_plan_save_rows(req: AksWkSaveRowsRequest):
    """Snowflake port of ``week_plan_rows.week_plan_save_rows``.

    Same NDJSON progress contract (salePlan.js reads the LAST line as the
    result), same DELETE-by-(FY, weeks, SESSION_ID) then insert, same save-log
    upsert. The row-by-row executemany becomes ONE staged COPY INTO: on
    Snowflake a per-row INSERT costs ~100-300ms against ~1-5ms locally, so the
    batching loop is not a tuning choice, it is the difference between minutes
    and days.
    """
    _require_sf_target(req.aks_target)
    t0 = time.monotonic()

    if not req.fy or not req.weeks or not req.rows:
        raise HTTPException(400, 'fy, weeks and rows required')

    fy_clean = str(req.fy).replace("'", '')
    plan_weeks = _parse_weeks(req.weeks)
    if not plan_weeks:
        raise HTTPException(400, 'weeks contains no valid integers')
    saved_by = req.saved_by or 'system'
    # dbo.WEEK_PLAN_RESULT.SESSION_ID is nullable; GLD_WEEK_PLAN_RESULT's is NOT
    # NULL and the proxy counts landed rows with WHERE SESSION_ID = ''. See
    # header note 5.
    session_id = req.session_id or ''
    gen_start_dt = None
    if req.gen_start:
        try:
            gen_start_dt = _datetime.fromisoformat(req.gen_start.replace('Z', '+00:00'))
        except Exception:
            gen_start_dt = None

    rows = [_norm_week_row(r) for r in req.rows]
    logger.info(f'[aks-week-plan-save-rows] fy={fy_clean} weeks={plan_weeks} '
                f'rows={len(rows)} sid={session_id!r}')

    P = _prep_maps(req, fy_clean, plan_weeks, rows)
    logger.info(f'[aks-week-plan-save-rows] computation done: '
                f'{(time.monotonic() - t0) * 1000:.0f}ms rows={len(rows)}')

    weeks_csv = ','.join(str(w) for w in plan_weeks)
    saved_at = _datetime.now()

    def _stream():
        try:
            yield json.dumps({'status': 'computed', 'rows': len(rows)}) + '\n'

            params = _build_tuples(rows, fy_clean, P, extra_tail=(saved_by, session_id, saved_at))
            params, dropped, dup_keys = dedupe_by_key(
                params, [_IX_FY_WEEK, _IX_ST_CD, _IX_MAJ_CAT], 'GLD_WEEK_PLAN_RESULT')

            res = sfdb.write_rows(
                T_RESULT, RESULT_COLS, params,
                delete_where=f"FY = @fy AND FY_WEEK IN ({weeks_csv}) AND SESSION_ID = @sid",
                delete_params={'fy': fy_clean, 'sid': session_id},
                warehouse=sfdb.COMPUTE_WH)
            saved = res['rows_loaded']
            yield json.dumps({'status': 'saving', 'saved': saved, 'total': len(rows)}) + '\n'
            logger.info(f'[aks-week-plan-save-rows] load done: '
                        f'{(time.monotonic() - t0) * 1000:.0f}ms rows={saved}')

            # ── Save log (non-fatal — matches the original) ────────────────────
            try:
                dur = int((time.monotonic() - t0) * 1000)
                session_weeks = ','.join(
                    str(w) for w in (_parse_weeks(req.all_weeks) or plan_weeks))
                algo_params = json.dumps({
                    'min_lysp_pct': P['min_lysp_fallback'],
                    'cap_pct': req.cap_pct,
                    'str_q_div': req.str_q_div,
                    'bgt_special_stores': req.bgt_special_stores,
                    'bgt_special_divs': req.bgt_special_divs,
                    'b1_entries': [{'fy': e['fy'], 'weeks': e['weeks']} for e in P['b1e']],
                    'b2_entries': [{'fy': e['fy'], 'weeks': e['weeks']} for e in P['b2e']],
                    'b3_entries': [{'fy': e['fy'], 'weeks': e['weeks']} for e in P['b3e']],
                    'b4_entries': [{'fy': e['fy'], 'weeks': e['weeks']} for e in P['b4e']],
                })
                upsert_save_log(
                    session_id=session_id, fy_clean=fy_clean, weeks_str=session_weeks,
                    row_count=saved, duration_ms=dur, saved_by=saved_by,
                    base_weeks=[
                        _to_weeks_str(req.b1_weeks) or _weeks_str(P['b1e']),
                        _to_weeks_str(req.b2_weeks) or _weeks_str(P['b2e']),
                        _to_weeks_str(req.b3_weeks) or _weeks_str(P['b3e']),
                        _to_weeks_str(req.b4_weeks) or _weeks_str(P['b4e']),
                    ],
                    algo_params_json=algo_params, gen_start=gen_start_dt)
            except Exception as log_err:
                logger.warning(f'[aks-week-plan-save-rows] save log failed (non-fatal): {log_err}')

            assertion = assert_unique(
                T_RESULT, ['SESSION_ID', 'FY_WEEK', 'ST_CD', 'MAJ_CAT'],
                f"FY = @fy AND FY_WEEK IN ({weeks_csv}) AND SESSION_ID = @sid",
                {'fy': fy_clean, 'sid': session_id})

            duration_ms = int((time.monotonic() - t0) * 1000)
            logger.info(f'[aks-week-plan-save-rows] {saved} rows saved in {duration_ms}ms '
                        f'by {saved_by} target=snowflake')
            out = {'done': True, 'rows_saved': saved, 'session_id': session_id,
                   'duration_ms': duration_ms, 'target': 'snowflake',
                   'table': T_RESULT, 'assertion': assertion}
            if dropped:
                out['duplicates_dropped'] = dropped
                out['duplicate_keys'] = [list(map(str, k)) for k in dup_keys]
            if not assertion['ok']:
                out['error'] = (
                    f"{T_RESULT} failed its uniqueness assertion on "
                    f"(SESSION_ID, FY_WEEK, ST_CD, MAJ_CAT): {assertion['duplicate_groups']} "
                    f"duplicate groups. Snowflake does not enforce UNIQUE, so this assertion "
                    f"IS the replacement for UQ_WPR_SESSION_KEY. Treat as a FAILED save.")
                out.pop('done', None)
            yield json.dumps(out, default=str) + '\n'
        except Exception as exc:
            logger.error(f'[aks-week-plan-save-rows] stream error: {exc}', exc_info=True)
            yield json.dumps({'error': str(exc)}) + '\n'

    return StreamingResponse(_stream(), media_type='application/x-ndjson')


# ── POST /week-plan-stage ─────────────────────────────────────────────────────
@router.post('/week-plan-stage')
def aks_week_plan_stage(req: AksWkStageRequest):
    """Snowflake port of ``week_plan_rows.week_plan_stage``.

    Concurrency cap, generated STAGE_ID, DB-fetch-when-rows-empty fallback and
    NDJSON contract are all unchanged. ``stage_id`` is accepted from the body
    when supplied so the proxy's ``countStage(..., body.stage_id)`` probe looks
    at the STAGE_ID that was actually written; the original always generated one,
    and it still does when the body omits it.
    """
    _require_sf_target(req.aks_target)
    acquired = _wk_stage_sem.acquire(blocking=False)
    if not acquired:
        return JSONResponse(status_code=503,
                            content={'error': 'Server busy. Retry in 5s.', 'retry_after_ms': 5000})

    t0 = time.monotonic()
    try:
        if not req.fy or not req.weeks:
            raise HTTPException(400, 'fy and weeks required')

        fy_clean = str(req.fy).replace("'", '')
        plan_weeks = _parse_weeks(req.weeks)
        if not plan_weeks:
            raise HTTPException(400, 'weeks contains no valid integers')

        rand_suffix = ''.join(random.choices(string.digits + string.ascii_lowercase, k=6))
        stage_id = str(req.stage_id or f"{int(time.time() * 1000)}-{rand_suffix}")[:50]

        raw_rows = list(req.rows or [])
        if not raw_rows:
            logger.info(f'[aks-week-plan-stage] rows empty — fetching from Snowflake '
                        f'fy={fy_clean} weeks={plan_weeks}')
            raw_rows = fetch_week_ref_rows_sf(
                fy_clean, plan_weeks,
                _norm_sql_b_entries(req.b1_entries),
                _norm_sql_b_entries(req.b2_entries),
                _norm_sql_b_entries(req.b3_entries),
                _norm_sql_b_entries(req.b4_entries),
                list(req.st_cds or []), list(req.maj_cats or []),
                list(req.segs or []), list(req.divs or []), list(req.sub_divs or []))
            logger.info(f'[aks-week-plan-stage] fetch done: {len(raw_rows)} rows '
                        f'stage_id={stage_id}')

        rows = [_norm_week_row(r) for r in raw_rows]
        if not rows:
            raise HTTPException(400, 'No rows found for the specified FY/weeks — generate first')

        P = _prep_maps(req, fy_clean, plan_weeks, rows)
        logger.info(f'[aks-week-plan-stage] computation done: '
                    f'{(time.monotonic() - t0) * 1000:.0f}ms stage_id={stage_id}')

        def _stream():
            try:
                yield json.dumps({'status': 'computed', 'rows': len(rows)}) + '\n'

                params = _build_tuples(rows, fy_clean, P, extra_head=(stage_id,))
                key_ix = [1 + _IX_FY_WEEK, 1 + _IX_ST_CD, 1 + _IX_MAJ_CAT]  # STAGE_ID shifts by 1
                params, dropped, dup_keys = dedupe_by_key(
                    params, key_ix, 'SLV_WEEK_PLAN_RESULT_STAGE')

                res = sfdb.write_rows(
                    T_STAGE, STAGE_COLS, params,
                    delete_where='STAGE_ID = @stg', delete_params={'stg': stage_id},
                    warehouse=sfdb.COMPUTE_WH)
                staged = res['rows_loaded']
                yield json.dumps({'status': 'staging', 'staged': staged,
                                  'total': len(rows)}) + '\n'

                assertion = assert_unique(
                    T_STAGE, ['STAGE_ID', 'FY_WEEK', 'ST_CD', 'MAJ_CAT'],
                    'STAGE_ID = @stg', {'stg': stage_id})

                duration_ms = int((time.monotonic() - t0) * 1000)
                logger.info(f'[aks-week-plan-stage] {staged} rows staged in {duration_ms}ms '
                            f'stage_id={stage_id} target=snowflake')
                out = {'done': True, 'stage_id': stage_id, 'rows_staged': staged,
                       'duration_ms': duration_ms, 'target': 'snowflake', 'table': T_STAGE,
                       'assertion': assertion}
                if dropped:
                    out['duplicates_dropped'] = dropped
                    out['duplicate_keys'] = [list(map(str, k)) for k in dup_keys]
                if not assertion['ok']:
                    out['error'] = (f"{T_STAGE} failed its uniqueness assertion on "
                                    f"(STAGE_ID, FY_WEEK, ST_CD, MAJ_CAT). Treat as FAILED.")
                    out.pop('done', None)
                yield json.dumps(out, default=str) + '\n'
            except Exception as exc:
                logger.error(f'[aks-week-plan-stage] stream error: {exc}', exc_info=True)
                yield json.dumps({'error': str(exc)}) + '\n'
            finally:
                _wk_stage_sem.release()

        return StreamingResponse(_stream(), media_type='application/x-ndjson')

    except Exception:
        _wk_stage_sem.release()
        raise


# ── POST /week-plan-stage-from-db ─────────────────────────────────────────────
@router.post('/week-plan-stage-from-db')
def aks_week_plan_stage_from_db(body: AksWkStageFromDbRequest):
    """Snowflake port of ``week_plan_rows.week_plan_stage_from_db``.

    Still one INSERT-SELECT with no rows over the wire; ``SELECT TOP 1`` becomes
    ``LIMIT 1`` and ``@@ROWCOUNT`` becomes the driver's DML result. The "no data"
    early return keeps its warning shape so the caller can tell "nothing to
    stage" from "staging failed".
    """
    _require_sf_target(body.aks_target)
    t0 = time.monotonic()
    stage_id = str(body.stage_id)[:50]
    fy_clean = str(body.fy).replace("'", '')
    weeks = [int(w) for w in (body.weeks or [])]
    if not stage_id or not fy_clean or not weeks:
        raise HTTPException(400, 'stage_id, fy, weeks required')
    weeks_csv = ','.join(str(w) for w in weeks)
    data_cols = ','.join(_DATA_COL_LIST)

    try:
        with sfdb.session(warehouse=sfdb.COMPUTE_WH) as conn:
            sfdb.execute(f'DELETE FROM {T_STAGE} WHERE STAGE_ID = @stg',
                         {'stg': stage_id}, conn=conn)

            session_id_clean = str(body.session_id).replace("'", '')[:50] if body.session_id else ''
            if session_id_clean:
                row = sfdb.query_one(
                    f"SELECT SESSION_ID FROM {T_RESULT} "
                    f"WHERE FY = @fy AND FY_WEEK IN ({weeks_csv}) AND SESSION_ID = @sid "
                    f"ORDER BY SAVED_AT DESC LIMIT 1",
                    {'fy': fy_clean, 'sid': session_id_clean}, conn=conn)
            else:
                row = sfdb.query_one(
                    f"SELECT SESSION_ID FROM {T_RESULT} "
                    f"WHERE FY = @fy AND FY_WEEK IN ({weeks_csv}) "
                    f"ORDER BY SAVED_AT DESC LIMIT 1",
                    {'fy': fy_clean}, conn=conn)
            if not row:
                elapsed = int((time.monotonic() - t0) * 1000)
                return {'stage_id': stage_id, 'rows_staged': 0, 'duration_ms': elapsed,
                        'target': 'snowflake',
                        'warning': f'No data in {T_RESULT} for this FY/weeks — nothing staged'}
            latest_session = row['SESSION_ID']

            rows_staged = sfdb.execute(
                f"INSERT INTO {T_STAGE} (STAGE_ID,{data_cols}) "
                f"SELECT @stg,{data_cols} FROM {T_RESULT} "
                f"WHERE FY = @fy AND FY_WEEK IN ({weeks_csv}) AND SESSION_ID = @sid",
                {'stg': stage_id, 'fy': fy_clean, 'sid': latest_session}, conn=conn)
    except HTTPException:
        raise
    except Exception as exc:
        logger.error(f'[aks-week-plan-stage-from-db] error: {exc}', exc_info=True)
        raise HTTPException(500, f'Snowflake error during staging: {exc}')

    assertion = assert_unique(T_STAGE, ['STAGE_ID', 'FY_WEEK', 'ST_CD', 'MAJ_CAT'],
                              'STAGE_ID = @stg', {'stg': stage_id})
    elapsed = int((time.monotonic() - t0) * 1000)
    logger.info(f'[aks-week-plan-stage-from-db] rows={rows_staged} elapsed={elapsed}ms '
                f'stage_id={stage_id} target=snowflake')
    return {'stage_id': stage_id, 'rows_staged': int(rows_staged), 'duration_ms': elapsed,
            'target': 'snowflake', 'table': T_STAGE, 'assertion': assertion}
