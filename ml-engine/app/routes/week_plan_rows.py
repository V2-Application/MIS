"""
Week Plan Rows routes — faithful port of month_plan_rows.py at FY_WEEK granularity
  POST /compute/week-plan-save-rows → compute from body rows + bulk insert to WEEK_PLAN_RESULT
  POST /compute/week-plan-stage     → same compute + bulk insert to WEEK_PLAN_RESULT_STAGE
  POST /compute/week-plan-stage-from-db → DB-to-DB copy (no rows over HTTP)

Ported 1:1 from month_plan_rows.py (the proven monthly 14-step pipeline), with the
weekly data-shape substitutions:
  FY_MONTH -> FY_WEEK ; MONTH_NAME,MONTH_YEAR -> WEEK_LABEL (86 data cols)
  W_DAYS = 7 constant (configurable via weekly_days / bgt_avg_div) instead of calendar days
  Period key = int(FY_WEEK) directly (NO calendar->ordinal conversion — FY_WEEK is fiscal-relative)
  RXL: STORE_WEEK_RXL has no LYSP_RXL -> lysp_rxl = NULL
  DISP: STORE_WEEK_DISP exposes only DISP_VALUE -> disp_value; no DISP-VAL money column
  Source table dbo.AUTO_DISPLAY_PLAN_REF_DATA ; ACT_GM_VAL -> GM_VAL

Zero algorithm changes vs monthly — identical formulas, identical column order, all four
season callables (cap_pct_fn, base_pct_fn, ref_flags_fn, min_rxl_pct_fn) wired through.
"""
import json
import logging
import math
import random
import string
import threading
import time
from datetime import date as _date, datetime as _datetime
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel

from ..db import get_connection, load_week_ref_active_flags
from ..utils.plan_formulas import rev_lysp_qty_for_row, create_plan_helpers

logger = logging.getLogger(__name__)
router = APIRouter()

# Week Ref Config default when a plan week has no config row → all terms active.
_ALL_FLAGS_ON = {'b1': True, 'b2': True, 'b3': True, 'b4': True, 'min_rxl': True, 'min_lysp': True}


def _make_ref_flags_fn(ref_active):
    """Build a per-row gating fn from a {fy_week: flags} map (weeks absent → all-active)."""
    def _fn(r):
        return ref_active.get(int(r.get('FY_WEEK') or r.get('week') or 0), _ALL_FLAGS_ON)
    return _fn


W_DAYS = 7          # weekly plan always uses 7 days (not calendar-month days)
WK_MAX_STAGING = 3
_wk_stage_sem = threading.Semaphore(WK_MAX_STAGING)
BATCH = 5000


# ── Column definitions ─────────────────────────────────────────────────────────

# 86 data columns — monthly _DATA_COLS with FY_MONTH->FY_WEEK and
# MONTH_NAME,MONTH_YEAR collapsed to a single WEEK_LABEL.
_DATA_COLS = (
    'FY,FY_WEEK,ST_CD,ST_NM,ST_OP_DATE,MAJ_CAT,SEG,DIV_CAT,SUB_DIV,SSN,ASP,'
    'WEEK_LABEL,STORE_STATUS,STATE,REF_GRP_NEW,REF_GRP_OLD,'
    'B1_LYSP_QTY,B1_LYSP_VAL,B1_ACT_QTY,B1_ACT_VAL,B1_ACT_GM,REV_B1_ACT_QTY,B1_GR_PCT,B1_VAL_GR_PCT,B1_INTERNAL_GR,'
    'B2_LYSP_QTY,B2_LYSP_VAL,B2_ACT_QTY,B2_ACT_VAL,B2_ACT_GM,REV_B2_ACT_QTY,B2_GR_PCT,B2_VAL_GR_PCT,B2_INTERNAL_GR,'
    'B3_LYSP_QTY,B3_LYSP_VAL,B3_ACT_QTY,B3_ACT_VAL,B3_ACT_GM,REV_B3_ACT_QTY,B3_GR_PCT,B3_VAL_GR_PCT,B3_INTERNAL_GR,'
    'B4_LYSP_QTY,B4_LYSP_VAL,B4_ACT_QTY,B4_ACT_VAL,B4_ACT_GM,REV_B4_ACT_QTY,B4_GR_PCT,B4_VAL_GR_PCT,B4_INTERNAL_GR,'
    'REV_LYSP_QTY2,REV_LYSP_QTY1,LYSP_SALE_Q,LYSP_SALE_V,LYSP_GM_VAL,STAT,'
    'BGT_RXL,LYSP_RXL,MIN_RXL_GR_QTY,MIN_LYSP_QTY,MIN_LYSP_VAL,'
    'B1_SALE_Q,B2_SALE_Q,B3_SALE_Q,B4_SALE_Q,'
    'PLAN_QTY,PLAN_VAL,AVG_MIX_VAL,AVG_MIX_CNT_PCT,DISP_VALUE,'
    'BGT_SALE_AVG_QTY,BGT_SALE_AVG_VAL,SALE_WITH_STR_Q,SALE_WITH_STR_V,'
    'INTIAL_SALE_Q,INTIAL_SALE_V,RETAIL_FINAL_V,RETAIL_FINAL_Q,'
    'WO_STR_FINAL_V,WO_STR_FINAL_Q,WITH_STR_FINAL_Q,WITH_STR_FINAL_V,'
    'AREA,PSF'
)
_N_DATA = 86  # 82 base + 4 B*_INTERNAL_GR

# WEEK_PLAN_RESULT: 86 data cols + SAVED_BY + SESSION_ID
_INSERT_RESULT = (
    f"INSERT INTO dbo.WEEK_PLAN_RESULT ({_DATA_COLS},SAVED_BY,SESSION_ID) "
    f"VALUES ({','.join(['?']*(_N_DATA + 2))})"
)

# WEEK_PLAN_RESULT_STAGE: STAGE_ID first, then 86 data cols, no SAVED_BY/SESSION_ID
_INSERT_STAGE = (
    f"INSERT INTO dbo.WEEK_PLAN_RESULT_STAGE (STAGE_ID,{_DATA_COLS}) "
    f"VALUES ({','.join(['?']*(_N_DATA + 1))})"
)


# ── Request models ─────────────────────────────────────────────────────────────

def _parse_weeks(raw) -> List[int]:
    """Accept integer or string weeks (e.g. 5 or 'WK-5') → list[int]."""
    result = []
    for w in (raw or []):
        if isinstance(w, int):
            result.append(w)
        else:
            s = str(w).replace('WK-', '').replace('wk-', '').strip()
            try:
                result.append(int(s))
            except ValueError:
                pass
    return result


class WkBEntry(BaseModel):
    fy: str
    weeks: List[Any]  # accept "WK-N" strings or ints


class WkSaveRowsRequest(BaseModel):
    fy: str
    weeks: List[Any]  # accept "WK-N" strings or ints; parsed in handler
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
    min_lysp_by_year_week_season: Optional[Dict] = {}   # {yr: {wk: {season: pct}}}
    min_lysp_default_pct: Optional[float] = None
    sale_q_cap_by_year_week_season: Optional[Dict] = {}  # {yr: {wk: {season: pct}}}
    sale_q_cap_default_pct: Optional[float] = None
    ref_pct: Optional[Dict[str, Dict[str, Any]]] = {}
    weekly_days: Optional[int] = 7                       # weekly plan day count (constant)
    lakh_factor: Optional[float] = 100000
    str_q_div: Optional[float] = 120
    bgt_avg_div: Optional[float] = 7                     # weekly BGT formula divisor (default = W_DAYS)
    bgt_special_stores: Optional[List[str]] = ['HO25']
    bgt_special_divs: Optional[List[str]] = ['KIDS']
    saved_by: Optional[str] = 'system'
    gen_start: Optional[str] = None


class WkStageRequest(BaseModel):
    fy: str
    weeks: List[Any]  # accept "WK-N" strings or ints; parsed in handler
    rows: Optional[List[Dict[str, Any]]] = []  # optional — stage fetches from SQL if empty
    b1_entries: Optional[List[WkBEntry]] = []
    b2_entries: Optional[List[WkBEntry]] = []
    b3_entries: Optional[List[WkBEntry]] = []
    b4_entries: Optional[List[WkBEntry]] = []
    # filter params forwarded from frontend explorePayload (used when rows is empty)
    st_cds:   Optional[List[str]] = []
    maj_cats: Optional[List[str]] = []
    segs:     Optional[List[str]] = []
    divs:     Optional[List[str]] = []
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


# ── Scalar helpers ─────────────────────────────────────────────────────────────

def _to_d(v):
    """Port of JS toD: null/non-finite → None."""
    if v is None:
        return None
    try:
        f = float(v)
        return None if not math.isfinite(f) else f
    except (TypeError, ValueError):
        return None


def _to_s(v, maxlen=100):
    """Port of JS toS."""
    return None if v is None else str(v)[:maxlen]


def _to_date(v):
    """Convert ISO datetime string or date object to Python date for pyodbc DATE columns."""
    if v is None:
        return None
    if isinstance(v, _date):
        return v
    s = str(v).strip()
    if not s:
        return None
    s = s[:10]  # strip ISO time/zone suffix
    try:
        return _datetime.strptime(s, '%Y-%m-%d').date()
    except ValueError:
        return None


def _norm_wk_entries(entries):
    """Port of JS normE for weekly entries (weeks not months). Accepts 'WK-N' strings or ints."""
    if not entries:
        return []
    result = []
    for e in entries:
        raw_weeks = (e.weeks if hasattr(e, 'fy') else e.get('weeks')) or []
        fy = str((e.fy if hasattr(e, 'fy') else e.get('fy', '')) or '').replace("'", '')
        weeks = _parse_weeks(raw_weeks)
        if fy and weeks:
            result.append({'fy': fy, 'weeks': weeks})
    return result


def _norm_sql_b_entries(entries):
    """Convert WkBEntry list → list of (fy_str, [int_week, ...]) tuples for SQL builder."""
    if not entries:
        return []
    result = []
    for e in entries:
        fy = str((e.fy if hasattr(e, 'fy') else e.get('fy', '')) or '').replace("'", '')
        raw_wks = (e.weeks if hasattr(e, 'weeks') else e.get('weeks')) or []
        wks = [int(str(w).replace('WK-', '')) for w in raw_wks
               if str(w).replace('WK-', '').isdigit()]
        if fy and wks:
            result.append((fy, wks))
    return result


def _to_weeks_str(v):
    if isinstance(v, list):
        return ','.join(str(x) for x in v)
    return str(v or '')


def _weeks_str(entries):
    """Flatten all weeks from all normalized entries → comma-separated string (for save log)."""
    weeks: List[int] = []
    for e in (entries or []):
        if isinstance(e, dict):
            weeks.extend(e.get('weeks') or [])
        else:
            weeks.extend(getattr(e, 'weeks', []) or [])
    return ','.join(str(w) for w in weeks)


def _build_cap_base_maps(req):
    """Build the Sale-Q cap + Base{1..4} season-% maps from a request body.
    Weekly keys: {year: {week: {season: pct}}} — NO ordinal conversion.
    Returns (cap_yws_map, cap_fallback, base_yws_maps{1..4}, base_fallbacks{1..4})."""
    cap_yws = {int(yr): {int(w): dict(s) for w, s in wks.items()}
               for yr, wks in (req.sale_q_cap_by_year_week_season or {}).items()}
    cap_fb = float(req.sale_q_cap_default_pct if req.sale_q_cap_default_pct is not None else 200)
    rp = req.ref_pct or {}
    base_maps, base_fbs = {}, {}
    for bi in (1, 2, 3, 4):
        sl  = rp.get(f'B{bi}') or {}
        raw = sl.get('by_year_week_season') or {}
        base_maps[bi] = {int(yr): {int(w): dict(s) for w, s in wks.items()}
                         for yr, wks in raw.items()}
        base_fbs[bi]  = float(sl.get('default_pct') if sl.get('default_pct') is not None else 100)
    return cap_yws, cap_fb, base_maps, base_fbs


def _build_min_rxl_map(req):
    """Min RXL GR% season multiplier map from ref_pct.MIN_RXL_GR. Returns (yws_map, fallback)."""
    sl  = (req.ref_pct or {}).get('MIN_RXL_GR') or {}
    raw = sl.get('by_year_week_season') or {}
    m   = {int(yr): {int(w): dict(s) for w, s in wks.items()} for yr, wks in raw.items()}
    fb  = float(sl.get('default_pct') if sl.get('default_pct') is not None else 100)
    return m, fb


def _f(v):
    """Coerce pyodbc Decimal / None to float (0.0 if falsy)."""
    try:
        return float(v) if v is not None else 0.0
    except (TypeError, ValueError):
        return 0.0


def _fn(v):
    """Coerce pyodbc Decimal / None to float or None."""
    try:
        return float(v) if v is not None else None
    except (TypeError, ValueError):
        return None


def _norm_week_row(r):
    """
    Canonical row-key remapper — aligns the weekly pipeline to the MONTHLY
    row-key contract (the convention the frontend + create_plan_helpers expect),
    with FY_MONTH→FY_WEEK and MONTH_NAME/MONTH_YEAR→WEEK_LABEL.

    Accepts EITHER:
      • a DB row from _fetch_week_ref_rows (lowercase/short SQL aliases:
        week, lysp_qty/val/gm, ref_grp_new/old, b{i}_gm_val …), or
      • a frontend compactForStage row (already monthly-cased:
        FY_WEEK, LYSP_SALE_Q/V, LYSP_GM_VAL, REF_GRP_NEW/OLD, b{i}_act_gm …).
    For each monthly key it prefers an existing monthly-cased value and falls
    back to the lowercase SQL alias, so both inputs converge on the same shape.
    Also coerces pyodbc Decimal types to float.
    """
    decimal_cls = __import__('decimal').Decimal
    out = {k: (_fn(v) if isinstance(v, decimal_cls) else v) for k, v in r.items()}

    def _pick(monthly, legacy):
        return out[monthly] if out.get(monthly) is not None else r.get(legacy)

    # FY_WEEK (monthly FY_MONTH analogue) + WEEK_LABEL (monthly MONTH_NAME/YEAR)
    fy_week = out.get('FY_WEEK') if out.get('FY_WEEK') is not None else r.get('week')
    out['FY_WEEK'] = fy_week
    if out.get('WEEK_LABEL') in (None, ''):
        try:
            out['WEEK_LABEL'] = f"WK-{int(fy_week):02d}" if fy_week is not None else None
        except (TypeError, ValueError):
            out['WEEK_LABEL'] = None

    out['LYSP_SALE_V'] = _f(_pick('LYSP_SALE_V', 'lysp_val'))
    out['LYSP_SALE_Q'] = _f(_pick('LYSP_SALE_Q', 'lysp_qty'))
    out['LYSP_GM_VAL'] = _f(_pick('LYSP_GM_VAL', 'lysp_gm'))
    out['REF_GRP_OLD'] = _pick('REF_GRP_OLD', 'ref_grp_old') or ''
    out['REF_GRP_NEW'] = _pick('REF_GRP_NEW', 'ref_grp_new') or ''
    out['b1_act_gm'] = _fn(_pick('b1_act_gm', 'b1_gm_val'))
    out['b2_act_gm'] = _fn(_pick('b2_act_gm', 'b2_gm_val'))
    out['b3_act_gm'] = _fn(_pick('b3_act_gm', 'b3_gm_val'))
    out['b4_act_gm'] = _fn(_pick('b4_act_gm', 'b4_gm_val'))
    return out


def _area_psf(r, disp_v, with_str_v):
    """Return (AREA, PSF) as a 2-tuple using:
       AREA = (APF / DENSITY_7FT) * disp_qty
       PSF  = (WITH_STR_FINAL_V / AREA) / 30
    """
    density = r.get('density_7ft') or r.get('DENSITY_7FT')
    apf     = r.get('apf') or r.get('APF')
    if density and apf:
        try:
            d = float(density)
            a = float(apf)
            if d > 0:
                area = (a / d) * float(disp_v or 0)
                psf  = ((float(with_str_v) / area) / 30) if area > 0 else None
                return (_to_d(area), _to_d(psf))
        except (TypeError, ValueError):
            pass
    return (None, None)


# ── Weekly ref-data fetch (correct source table + week-date joins) ─────────────

def _mk_cond_multi(entries, col):
    """Port of JS mkCondMulti: AVG(CASE WHEN (FY=X AND WEEK IN (...)) THEN col END)."""
    if not entries:
        return 'CAST(NULL AS DECIMAL(18,4))'
    conds = ' OR '.join(
        f"(FY_YEAR='{f}' AND FY_WEEK IN ({','.join(str(w) for w in wks)}))"
        for f, wks in entries
    )
    return f'AVG(CASE WHEN {conds} THEN {col} END)'


def _fetch_week_ref_rows(fy_clean, main_wks, b1e, b2e, b3e, b4e,
                         st_cds, maj_cats, segs, divs, sub_divs):
    """
    Run ref-data-explore-agg T-SQL (no FETCH limit) via Python DB connection.
    Source table dbo.AUTO_DISPLAY_PLAN_REF_DATA; weekly RXL/DISP joins on
    (ST_CD, FY_YEAR, FY_WEEK). STORE_WEEK_RXL has no LYSP_RXL (NULL); STORE_WEEK_DISP
    exposes only DISP_VALUE. Returns list of dicts.
    """
    all_base_wks = list({w for _, wks in b1e + b2e + b3e + b4e for w in wks})
    all_wks_set  = sorted({*main_wks, *all_base_wks})
    all_wks_csv  = ','.join(str(w) for w in all_wks_set)
    main_wks_csv = ','.join(str(w) for w in sorted(main_wks))
    all_fys      = list({fy_clean, *(f for f, _ in b1e + b2e + b3e + b4e)})
    fy_in        = ','.join(f"'{f}'" for f in all_fys)
    has_base     = bool(b1e or b2e or b3e or b4e)

    def _san(v): return str(v).replace("'", "''")[:100]
    def _in_clause(col, vals):
        if not vals:
            return ''
        quoted = ','.join(f"'{_san(v)}'" for v in vals)
        return f'AND {col} IN ({quoted})'

    st_filt  = _in_clause('r.ST_CD',   st_cds)
    cat_filt = _in_clause('r.MAJ_CAT', maj_cats)
    seg_f    = _in_clause('SEG',       segs)
    div_f    = _in_clause('DIV',       divs)
    sub_f    = _in_clause('SUB_DIV',   sub_divs)
    pm_filt  = f"WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> '' {seg_f} {div_f} {sub_f}"
    st_pad   = _in_clause('sm.ST_CD',  st_cds)

    if has_base:
        b_list    = [b1e, b2e, b3e, b4e]
        base_cols = ',\n             '.join(
            f'{_mk_cond_multi(be, col)} b{i}_{alias}'
            for i, be in enumerate(b_list, 1)
            for col, alias in [
                ('LYSP_SALE_Q', 'lysp_qty'), ('LYSP_SALE_V', 'lysp_val'), ('LYSP_GM_VAL', 'lysp_gm'),
                ('ACT_SALE_Q',  'act_qty'),  ('ACT_SALE_V',  'act_val'),  ('GM_VAL',       'gm_val'),
            ]
        )
        ab_cols = ',\n          '.join(
            f'ab.b{i}_{a}' for i in range(1, 5)
            for a in ['lysp_qty', 'lysp_val', 'lysp_gm', 'act_qty', 'act_val', 'gm_val']
        )
        ref_cols = ', '.join(
            f'{"ISNULL(ab.b"+str(i)+"_act_qty,0)" if b_list[i-1] else "NULL"} AS ref{i}_qty'
            for i in range(1, 5)
        )
        all_bases_cte = f"""  all_bases AS (
      SELECT ST_CD, MAJ_CAT,
             {base_cols}
      FROM #fb
      GROUP BY ST_CD, MAJ_CAT
  ),"""
        base_join = 'LEFT JOIN all_bases ab ON ab.ST_CD=f.ST_CD AND ab.MAJ_CAT=f.MAJ_CAT'
    else:
        null4         = 'CAST(NULL AS DECIMAL(18,4))'
        ab_cols       = ',\n          '.join(
            f'{null4} b{i}_{a}' for i in range(1, 5)
            for a in ['lysp_qty', 'lysp_val', 'lysp_gm', 'act_qty', 'act_val', 'gm_val']
        )
        ref_cols      = ', '.join(f'NULL AS ref{i}_qty' for i in range(1, 5))
        all_bases_cte = ''
        base_join     = ''

    tsql = f"""
SET NOCOUNT ON;
IF OBJECT_ID('tempdb..#fb') IS NOT NULL DROP TABLE #fb;
SELECT r.ST_CD, r.MAJ_CAT, r.FY_YEAR, r.FY_WEEK,
       UPPER(ISNULL(sm.STATUS,'OLD')) store_status,
       ISNULL(sm.REF_STATE,'')        state,
       ISNULL(sm.REF_GRP_NEW,'')      ref_grp_new,
       ISNULL(sm.REF_GRP_OLD,'')      ref_grp_old,
       ISNULL(sm.ST_NM,'')            ST_NM,
       sm.OP_DATE                     st_op_date,
       r.WK_START_DT, r.WK_END_DT,
       r.LYSP_SALE_Q, r.LYSP_SALE_V, r.LYSP_GM_VAL,
       r.ACT_SALE_Q,  r.ACT_SALE_V,  r.GM_VAL
INTO #fb
FROM dbo.AUTO_DISPLAY_PLAN_REF_DATA r WITH (NOLOCK)
INNER JOIN dbo.ST_MASTER sm WITH (NOLOCK) ON sm.ST_CD = r.ST_CD
INNER JOIN (SELECT DISTINCT MAJ_CAT FROM dbo.PRODUCT_MASTER WITH (NOLOCK)
           {pm_filt}) pm ON pm.MAJ_CAT = r.MAJ_CAT
WHERE r.FY_YEAR IN ({fy_in}) AND r.FY_WEEK IN ({all_wks_csv}) {st_filt} {cat_filt};

CREATE CLUSTERED INDEX    CIX_fb     ON #fb (ST_CD, MAJ_CAT);
CREATE NONCLUSTERED INDEX IX_fb_week ON #fb (FY_WEEK, FY_YEAR);

INSERT INTO #fb (ST_CD, MAJ_CAT, FY_YEAR, FY_WEEK, store_status, state,
                 ref_grp_new, ref_grp_old, ST_NM, st_op_date,
                 WK_START_DT, WK_END_DT,
                 LYSP_SALE_Q, LYSP_SALE_V, LYSP_GM_VAL,
                 ACT_SALE_Q, ACT_SALE_V, GM_VAL)
SELECT sm.ST_CD, cats.MAJ_CAT, '{fy_clean}', wks.FY_WEEK,
       UPPER(ISNULL(sm.STATUS,'OLD')), ISNULL(sm.REF_STATE,''),
       ISNULL(sm.REF_GRP_NEW,''), ISNULL(sm.REF_GRP_OLD,''),
       ISNULL(sm.ST_NM,''), sm.OP_DATE,
       NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
FROM dbo.ST_MASTER sm WITH (NOLOCK)
CROSS JOIN (SELECT DISTINCT MAJ_CAT FROM #fb) cats
CROSS JOIN (SELECT DISTINCT FY_WEEK FROM #fb
            WHERE FY_YEAR = '{fy_clean}' AND FY_WEEK IN ({main_wks_csv})) wks
WHERE NOT EXISTS (
    SELECT 1 FROM #fb f2
    WHERE f2.ST_CD = sm.ST_CD AND f2.MAJ_CAT = cats.MAJ_CAT
      AND f2.FY_YEAR = '{fy_clean}' AND f2.FY_WEEK = wks.FY_WEEK
){st_pad};

;WITH
cal AS (
    SELECT FY_FY_WK AS FY_WEEK,
           MIN(FY_WK_ST_DT)  AS FY_WK_ST_DT,
           MAX(FY_WK_END_DT) AS FY_WK_END_DT
    FROM dbo.STG_ST_CALENDAR WITH (NOLOCK)
    WHERE FY = '{fy_clean}'
    GROUP BY FY_FY_WK
),
{all_bases_cte}
step1 AS (
    SELECT
        f.FY_WEEK AS week, f.ST_CD, f.MAJ_CAT,
        f.store_status, f.state, f.ref_grp_new, f.ref_grp_old,
        f.ST_NM, f.st_op_date,
        cal.FY_WK_ST_DT, cal.FY_WK_END_DT,
        f.LYSP_SALE_Q lysp_qty, f.LYSP_SALE_V lysp_val, f.LYSP_GM_VAL lysp_gm,
        f.ACT_SALE_Q  act_qty,  f.ACT_SALE_V  act_val,  f.GM_VAL      act_gm,
        {ab_cols},
        {ref_cols}
    FROM #fb f
    LEFT JOIN cal ON cal.FY_WEEK = f.FY_WEEK
    {base_join}
    WHERE f.FY_YEAR = '{fy_clean}' AND f.FY_WEEK IN ({main_wks_csv})
),
state_avgs AS (
    SELECT week, state, MAJ_CAT,
           AVG(ISNULL(act_qty,0))  avg_base_qty,
           AVG(ISNULL(lysp_qty,0)) avg_lysp_base_qty,
           AVG(ISNULL(lysp_val,0)) avg_lysp_base,
           AVG(b1_act_qty)  avg_ref1_qty, AVG(b1_lysp_val) avg_lysp_ref1,
           AVG(b2_act_qty)  avg_ref2_qty, AVG(b2_lysp_val) avg_lysp_ref2,
           AVG(b3_act_qty)  avg_ref3_qty, AVG(b3_lysp_val) avg_lysp_ref3,
           AVG(b3_lysp_qty) avg_lysp_ref3_qty,
           AVG(b4_act_qty)  avg_ref4_qty, AVG(b4_lysp_val) avg_lysp_ref4,
           AVG(b4_lysp_qty) avg_lysp_ref4_qty
    FROM step1
    WHERE store_status = 'OLD' AND lysp_qty IS NOT NULL
    GROUP BY week, state, MAJ_CAT
)
SELECT t.*, CASE WHEN ISNULL(t.asp,0)>0 THEN ROUND(t.budget_qty*t.asp,0) ELSE NULL END AS budget_val
FROM (
    SELECT s.*, pm.SEG AS seg, pm.DIV AS div_cat, pm.SUB_DIV AS sub_div,
           pm.SSN AS ssn, pm.ASP asp,
           wrxl.RXL_VALUE AS rxl_value, CAST(NULL AS DECIMAL(18,4)) AS lysp_rxl_value,
           swd.DISP_VALUE AS disp_value,
           sm_apf.APF AS apf, pm.DENSITY_7FT AS density_7ft,
           sm_apf.STATUS AS stat,
        CASE
            WHEN s.store_status = 'OLD' THEN
                (SELECT MAX(v) FROM (VALUES
                    (CASE WHEN ISNULL(s.b4_lysp_val,0)>0 THEN ISNULL(s.lysp_val,0)/s.b4_lysp_val*ISNULL(s.act_qty,0)       ELSE 0 END),
                    (CASE WHEN ISNULL(s.b4_lysp_val,0)>0 THEN ISNULL(s.b1_lysp_val,0)/s.b4_lysp_val*ISNULL(s.b1_act_qty,0) ELSE 0 END),
                    (CASE WHEN ISNULL(s.b4_lysp_val,0)>0 THEN ISNULL(s.b2_lysp_val,0)/s.b4_lysp_val*ISNULL(s.b2_act_qty,0) ELSE 0 END),
                    (CASE WHEN ISNULL(s.b4_lysp_val,0)>0 THEN ISNULL(s.b3_lysp_val,0)/s.b4_lysp_val*ISNULL(s.b3_act_qty,0) ELSE 0 END),
                    (ISNULL(s.b4_lysp_qty,0) * 0.80),
                    (ISNULL(s.b3_lysp_qty,0) * 0.80),
                    (0.0)) x(v))
            ELSE
                (SELECT MAX(v) FROM (VALUES
                    (CASE WHEN ISNULL(sa.avg_lysp_ref4,0)>0 THEN ISNULL(sa.avg_lysp_base,0)/sa.avg_lysp_ref4*ISNULL(sa.avg_base_qty,0) ELSE 0 END),
                    (CASE WHEN ISNULL(sa.avg_lysp_ref4,0)>0 THEN ISNULL(sa.avg_lysp_ref1,0)/sa.avg_lysp_ref4*ISNULL(sa.avg_ref1_qty,0) ELSE 0 END),
                    (CASE WHEN ISNULL(sa.avg_lysp_ref4,0)>0 THEN ISNULL(sa.avg_lysp_ref2,0)/sa.avg_lysp_ref4*ISNULL(sa.avg_ref2_qty,0) ELSE 0 END),
                    (CASE WHEN ISNULL(sa.avg_lysp_ref4,0)>0 THEN ISNULL(sa.avg_lysp_ref3,0)/sa.avg_lysp_ref4*ISNULL(sa.avg_ref3_qty,0) ELSE 0 END),
                    (0.0)) x(v))
        END AS budget_qty
    FROM step1 s
    LEFT JOIN dbo.PRODUCT_MASTER pm ON pm.MAJ_CAT = s.MAJ_CAT
    LEFT JOIN state_avgs sa ON sa.week=s.week AND sa.state=s.state AND sa.MAJ_CAT=s.MAJ_CAT
    LEFT JOIN dbo.STORE_WEEK_RXL wrxl
           ON wrxl.ST_CD=s.ST_CD AND wrxl.FY_YEAR='{fy_clean}' AND wrxl.FY_WEEK=s.week
    LEFT JOIN dbo.STORE_WEEK_DISP swd
           ON swd.ST_CD=s.ST_CD AND swd.MAJCAT=s.MAJ_CAT AND swd.FY_YEAR='{fy_clean}' AND swd.FY_WEEK=s.week
    LEFT JOIN dbo.ST_MASTER sm_apf WITH (NOLOCK) ON sm_apf.ST_CD = s.ST_CD
) t
ORDER BY t.ST_CD, t.MAJ_CAT, t.week
OPTION (RECOMPILE)
"""
    conn = get_connection()
    try:
        cur  = conn.cursor()
        cur.execute(tsql)
        cols = [d[0] for d in cur.description]
        return [dict(zip(cols, row)) for row in cur.fetchall()]
    finally:
        conn.close()


# ── Shared computation (faithful port of month_plan_rows._compute_maps) ────────

def _compute_maps(rows, b1e, b2e, b3e, b4e, min_lysp_yws_map, min_lysp_fallback,
                  m_lakh, m_spec_stores, m_spec_divs, m_days, fy_yr=0,
                  cap_yws_map=None, cap_fallback=200.0,
                  base_yws_maps=None, base_fallbacks=None, ref_flags_fn=None,
                  min_rxl_yws_map=None, min_rxl_fallback=100.0):
    """
    Build all formula maps from body rows — keyed by r['week'] (FY_WEEK).
    m_days is the weekly day count (constant 7 / bgt_avg_div), used wherever the
    monthly version called _days_for_row.
    Returns (helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
             m_y_map, m_bgt_map, m_store_bgt_val_sum, m_store_bgt_sale_avg_sum).
    """
    # ── rgMap: ref-group averages keyed week|REF_GRP_OLD|MAJ_CAT ───────────────
    rg_acc = {}
    for r in rows:
        if not r.get('REF_GRP_OLD') or r.get('store_status') != 'OLD':
            continue
        key = f"{r.get('FY_WEEK')}|{r['REF_GRP_OLD']}|{r.get('MAJ_CAT')}"
        if key not in rg_acc:
            rg_acc[key] = {}
        for field, val in [('lysp',     r.get('LYSP_SALE_V')),
                            ('b1_lysp', r.get('b1_lysp_val')),
                            ('b2_lysp', r.get('b2_lysp_val')),
                            ('b3_lysp', r.get('b3_lysp_val')),
                            ('b4_lysp', r.get('b4_lysp_val'))]:
            if val is None:
                continue
            if field not in rg_acc[key]:
                rg_acc[key][field] = {'s': 0.0, 'n': 0}
            rg_acc[key][field]['s'] += float(val)
            rg_acc[key][field]['n'] += 1

    rg_map = {
        k: {f: (acc['s'] / acc['n'] if acc['n'] else None) for f, acc in v.items()}
        for k, v in rg_acc.items()
    }

    # ── mCatLyspV / mCatRevLyspQ keyed week|MAJ_CAT ──────────────────────────
    m_cat_lysp_v: Dict[str, float] = {}
    m_cat_rev_lysp_q: Dict[str, float] = {}
    for r in rows:
        key = f"{r.get('FY_WEEK')}|{r.get('MAJ_CAT')}"
        m_cat_lysp_v[key] = m_cat_lysp_v.get(key, 0.0) + (r.get('LYSP_SALE_V') or 0)
        m_cat_rev_lysp_q[key] = m_cat_rev_lysp_q.get(key, 0.0) + rev_lysp_qty_for_row(r)

    cap_yws_map     = cap_yws_map or {}
    base_yws_maps   = base_yws_maps or {}
    base_fallbacks  = base_fallbacks or {1: 100.0, 2: 100.0, 3: 100.0, 4: 100.0}
    min_rxl_yws_map = min_rxl_yws_map or {}

    # ── per-row season key: (year, week, season) — week used directly (no ordinal) ──
    def _row_yr_wk_ssn(r):
        fy_str = str(r.get('FY') or r.get('fy') or '')
        row_yr = int(fy_str.split('-')[0]) if '-' in fy_str else (int(fy_str) if fy_str.strip().isdigit() else 0)
        if not row_yr:
            row_yr = fy_yr  # compact rows don't carry FY — fall back to request-level year
        wk = int(r.get('FY_WEEK') or r.get('week') or 0)
        return row_yr, wk, (r.get('SSN') or r.get('ssn') or '')

    def _lysp_pct_fn(r):
        row_yr, wk, ssn = _row_yr_wk_ssn(r)
        return min_lysp_yws_map.get(row_yr, {}).get(wk, {}).get(ssn, min_lysp_fallback)

    def _cap_pct_fn(r):
        row_yr, wk, ssn = _row_yr_wk_ssn(r)
        return cap_yws_map.get(row_yr, {}).get(wk, {}).get(ssn, cap_fallback)

    def _base_pct_fn(r, b_idx):
        row_yr, wk, ssn = _row_yr_wk_ssn(r)
        return base_yws_maps.get(b_idx, {}).get(row_yr, {}).get(wk, {}).get(
            ssn, base_fallbacks.get(b_idx, 100.0))

    def _min_rxl_pct_fn(r):
        row_yr, wk, ssn = _row_yr_wk_ssn(r)
        return min_rxl_yws_map.get(row_yr, {}).get(wk, {}).get(ssn, min_rxl_fallback)

    helpers = create_plan_helpers(
        rg_map, m_cat_lysp_v, m_cat_rev_lysp_q,
        b1e, b2e, b3e, b4e,
        _lysp_pct_fn,
        rg_key_fn=lambda r: f"{r.get('FY_WEEK')}|{r.get('REF_GRP_NEW')}|{r.get('MAJ_CAT')}",
        cat_key_fn=lambda r: f"{r.get('FY_WEEK')}|{r.get('MAJ_CAT')}",
        cap_pct_fn=_cap_pct_fn, base_pct_fn=_base_pct_fn, ref_flags_fn=ref_flags_fn,
        min_rxl_pct_fn=_min_rxl_pct_fn,
    )
    plan_qty_fn  = helpers['plan_qty_for_row']
    rev_lysp2_fn = helpers['rev_lysp_qty2_for_row']

    # ── mPlanValMap keyed week|ST_CD|MAJ_CAT ─────────────────────────────────
    m_plan_val: Dict[str, Dict] = {}
    for r in rows:
        key = f"{r.get('FY_WEEK')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
        plan_qty = plan_qty_fn(r)
        asp = r.get('asp') or 0
        m_plan_val[key] = {
            'planQty': plan_qty,
            'planVal': plan_qty * asp if asp > 0 else 0,
        }

    # ── mAvgMixAcc / mAvgMixValMap ────────────────────────────────────────────
    # Acc by OLD group; lookup by NEW group (mirrors JS AVERAGEIFS with REF_GRP_OLD col)
    m_avg_mix_acc: Dict[str, Dict] = {}
    for r in rows:
        pv = (m_plan_val.get(
            f"{r.get('FY_WEEK')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}") or {}).get('planVal', 0)
        if pv <= 0:
            continue
        k = (f"{r.get('FY_WEEK')}|{r.get('MAJ_CAT')}"
             f"|{r.get('REF_GRP_OLD') or ''}|{r.get('state') or ''}")
        if k not in m_avg_mix_acc:
            m_avg_mix_acc[k] = {'sum': 0.0, 'n': 0}
        m_avg_mix_acc[k]['sum'] += pv
        m_avg_mix_acc[k]['n'] += 1

    m_avg_mix_val: Dict[str, float] = {}
    for r in rows:
        k = (f"{r.get('FY_WEEK')}|{r.get('MAJ_CAT')}"
             f"|{r.get('REF_GRP_NEW') or ''}|{r.get('state') or ''}")
        a = m_avg_mix_acc.get(k)
        m_avg_mix_val[f"{r.get('FY_WEEK')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}"] = (
            a['sum'] / a['n'] if (a and a['n'] > 0) else 0)

    m_store_avg_mix_sum: Dict[str, float] = {}
    for r in rows:
        v = m_avg_mix_val.get(f"{r.get('FY_WEEK')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}", 0)
        sk = f"{r.get('FY_WEEK')}|{r.get('ST_CD')}"
        m_store_avg_mix_sum[sk] = m_store_avg_mix_sum.get(sk, 0.0) + v

    # ── mXAcc / mXMap / mStoreSumX / mYMap ───────────────────────────────────
    # Acc by OLD group; lookup by NEW group (same pattern as mAvgMix but no state key)
    m_x_acc: Dict[str, Dict] = {}
    for r in rows:
        if not r.get('REF_GRP_OLD'):
            continue
        pv = (m_plan_val.get(
            f"{r.get('FY_WEEK')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}") or {}).get('planVal', 0)
        if pv <= 0:
            continue
        k = f"{r.get('FY_WEEK')}|{r.get('REF_GRP_OLD')}|{r.get('MAJ_CAT')}"
        if k not in m_x_acc:
            m_x_acc[k] = {'sum': 0.0, 'n': 0}
        m_x_acc[k]['sum'] += pv
        m_x_acc[k]['n'] += 1

    m_x_map: Dict[str, float] = {}
    for r in rows:
        a = m_x_acc.get(f"{r.get('FY_WEEK')}|{r.get('REF_GRP_NEW')}|{r.get('MAJ_CAT')}")
        m_x_map[f"{r.get('FY_WEEK')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}"] = (
            a['sum'] / a['n'] if (a and a['n'] > 0) else 0)

    m_store_sum_x: Dict[str, float] = {}
    for r in rows:
        x = m_x_map.get(f"{r.get('FY_WEEK')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}", 0)
        sk = f"{r.get('FY_WEEK')}|{r.get('ST_CD')}"
        m_store_sum_x[sk] = m_store_sum_x.get(sk, 0.0) + x

    m_y_map: Dict[str, float] = {}
    for r in rows:
        key = f"{r.get('FY_WEEK')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
        if not r.get('REF_GRP_NEW'):
            m_y_map[key] = 0.0
            continue
        x = m_x_map.get(key, 0)
        sum_x = m_store_sum_x.get(f"{r.get('FY_WEEK')}|{r.get('ST_CD')}", 0)
        m_y_map[key] = x / sum_x if sum_x > 0 else 0.0

    # ── mBgtMap — weekly: bgtCalc uses m_days (constant 7 / bgt_avg_div) ──────
    m_bgt_map: Dict[str, float] = {}
    for r in rows:
        key = f"{r.get('FY_WEEK')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
        plan_qty = (m_plan_val.get(key) or {}).get('planQty', 0)
        y = m_y_map.get(key, 0)
        rxl_v = r.get('rxl_value') or 0
        asp = r.get('asp') or 0
        days = m_days
        bgt_calc = y * rxl_v * (m_lakh / (asp * days)) if (asp > 0 and days > 0) else 0
        is_spec = (r.get('ST_CD') in m_spec_stores) and (r.get('div_cat') in m_spec_divs)
        fy_str = str(r.get('FY') or r.get('fy') or '')
        fy_year = int(fy_str.split('-')[0]) if '-' in fy_str else (int(fy_str) if fy_str.strip().isdigit() else 0)
        if not fy_year:
            fy_year = fy_yr
        wk = int(r.get('FY_WEEK') or r.get('week') or 0)
        ssn = r.get('SSN') or r.get('ssn') or ''
        row_lysp_pct = min_lysp_yws_map.get(fy_year, {}).get(wk, {}).get(ssn, min_lysp_fallback)
        min_lysp_qty = rev_lysp2_fn(r) * (row_lysp_pct / 100)
        if r.get('store_status') == 'UPC':
            raw_bgt = bgt_calc
        else:
            cand = bgt_calc if (r.get('store_status') == 'NEW' or is_spec) else 0
            raw_bgt = max(min_lysp_qty, cand, 0)
        m_bgt_map[key] = max(raw_bgt, plan_qty)

    # ── mStoreBgtValSum ───────────────────────────────────────────────────────
    m_store_bgt_val_sum: Dict[str, float] = {}
    for r in rows:
        key = f"{r.get('FY_WEEK')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
        bgt = m_bgt_map.get(key, 0)
        asp = r.get('asp') or 0
        sk = f"{r.get('FY_WEEK')}|{r.get('ST_CD')}"
        m_store_bgt_val_sum[sk] = (
            m_store_bgt_val_sum.get(sk, 0.0) + (bgt * asp if asp > 0 else 0))

    # ── mStoreBgtSaleAvgSum — SUM(BGT_SALE_AVG_VAL) per store (Retail Final V) ─
    m_store_bgt_sale_avg_sum: Dict[str, float] = {}
    for r in rows:
        key = f"{r.get('FY_WEEK')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
        sk  = f"{r.get('FY_WEEK')}|{r.get('ST_CD')}"
        asp = r.get('asp') or 0
        rxl_v = r.get('rxl_value') or 0
        plan_val = (m_plan_val.get(key) or {}).get('planVal', 0)
        avg_mix_v = m_avg_mix_val.get(key, 0)
        store_avg = m_store_avg_mix_sum.get(sk, 0)
        cnt_rxl   = (avg_mix_v / store_avg if store_avg > 0 else 0.0) * rxl_v * m_lakh
        st = r.get('store_status')
        if st == 'UPC':
            bsa = max(cnt_rxl, 0)
        elif st == 'OLD':
            bsa = plan_val
        else:
            bsa = max(plan_val, cnt_rxl)
        m_store_bgt_sale_avg_sum[sk] = m_store_bgt_sale_avg_sum.get(sk, 0.0) + bsa

    return (helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
            m_y_map, m_bgt_map, m_store_bgt_val_sum, m_store_bgt_sale_avg_sum)


def _build_data_tuple(r, fy_clean, b1e, b2e, b3e, b4e, min_lysp_yws_map, min_lysp_fallback,
                      m_lakh, m_str_q_div, m_days,
                      helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
                      m_bgt_map, m_store_bgt_val_sum,
                      m_store_bgt_sale_avg_sum, fy_yr=0, ref_flags_fn=None):
    """
    Build the 86-value data tuple for a single weekly row.
    Column order matches _DATA_COLS exactly (monthly order: Finals V before Q).
    """
    # Week Ref Config per-base gating: a base whose toggle is OFF for this plan week
    # is blanked (its B{k} reference + Sale-Q columns emit None) and excluded from Plan Qty.
    _flags = (ref_flags_fn(r) if ref_flags_fn else _ALL_FLAGS_ON) or _ALL_FLAGS_ON
    b1_on = bool(b1e) and _flags.get('b1', True)
    b2_on = bool(b2e) and _flags.get('b2', True)
    b3_on = bool(b3e) and _flags.get('b3', True)
    b4_on = bool(b4e) and _flags.get('b4', True)
    wk  = r.get('FY_WEEK')
    key = f"{wk}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
    sk  = f"{wk}|{r.get('ST_CD')}"
    asp  = r.get('asp') or 0
    rxl_v = r.get('rxl_value') or 0
    fy_str_b = str(r.get('FY') or r.get('fy') or '')
    fy_year_b = int(fy_str_b.split('-')[0]) if '-' in fy_str_b else (int(fy_str_b) if fy_str_b.strip().isdigit() else 0)
    if not fy_year_b:
        fy_year_b = fy_yr  # compact rows don't carry FY — fall back to request-level year
    wk_int = int(wk or r.get('FY_WEEK') or 0)
    ssn = r.get('SSN') or r.get('ssn') or ''
    row_lysp_pct = min_lysp_yws_map.get(fy_year_b, {}).get(wk_int, {}).get(ssn, min_lysp_fallback)
    wk_label = f"WK-{str(wk_int).zfill(2)}"

    # ── planQty / planVal / avgMix / BGT_SALE_AVG_VAL (needed before Retail Final V) ──
    plan_qty = helpers['plan_qty_for_row'](r)
    plan_val = plan_qty * asp if asp > 0 else 0.0
    avg_mix_val = m_avg_mix_val.get(key, 0)
    store_sum = m_store_avg_mix_sum.get(sk, 0)
    avg_mix_cnt_pct = avg_mix_val / store_sum if store_sum > 0 else 0.0
    cnt_rxl = avg_mix_cnt_pct * rxl_v * m_lakh
    st = r.get('store_status')
    if st == 'UPC':
        new_bgt_sale_avg_val = max(cnt_rxl, 0)
    elif st == 'OLD':
        new_bgt_sale_avg_val = plan_val
    else:
        new_bgt_sale_avg_val = max(plan_val, cnt_rxl)

    # ── finalRetV / finalRetQ (monthly share formula) ─────────────────────────
    store_bgt_avg_sum = m_store_bgt_sale_avg_sum.get(sk, 0)
    if store_bgt_avg_sum == 0:
        final_ret_v = 0.0
    else:
        share = new_bgt_sale_avg_val / store_bgt_avg_sum
        final_ret_v = share * max(rxl_v * m_lakh, store_bgt_avg_sum, 0)
    final_ret_q = final_ret_v / asp if asp > 0 else 0.0

    # ── woStrV / woStrQ (monthly share formula) ───────────────────────────────
    rev2 = helpers['rev_lysp_qty2_for_row'](r)
    min_lys_v = rev2 * (row_lysp_pct / 100) * asp
    wo_str_share = new_bgt_sale_avg_val / store_bgt_avg_sum if store_bgt_avg_sum > 0 else 0.0
    wo_str_v = 0.0 if rxl_v <= 0 else max(wo_str_share * rxl_v * m_lakh, min_lys_v, 0)
    wo_str_q = wo_str_v / asp if asp > 0 else 0.0

    # ── saleStrQ / saleStrV / withStrQ / withStrV — weekly uses m_days (=7) ───
    disp_v = r.get('disp_value') or 0
    sale_str_q = (disp_v / m_str_q_div if disp_v > 0 else 0) * m_days
    sale_str_v = sale_str_q * asp
    with_str_q = max(sale_str_q, wo_str_q)
    with_str_v = max(wo_str_v, sale_str_v)

    # ── newBgtSaleAvgQty / newInitSaleV ──────────────────────────────────────
    new_bgt_sale_avg_qty = new_bgt_sale_avg_val / asp if asp > 0 else 0.0
    new_init_sale_v = new_bgt_sale_avg_val if new_bgt_sale_avg_val > 0 else sale_str_v
    new_init_sale_q = new_init_sale_v / asp if asp > 0 else 0.0

    rev1 = rev_lysp_qty_for_row(r)

    return (
        # ── base identity cols ────────────────────────────────────────────────
        fy_clean,
        wk,
        r.get('ST_CD'),
        _to_s(r.get('ST_NM')),
        _to_date(r.get('st_op_date')),
        r.get('MAJ_CAT'),
        _to_s(r.get('seg')),
        _to_s(r.get('div_cat')),
        _to_s(r.get('sub_div')),
        _to_s(r.get('ssn')),
        _to_d(asp),
        _to_s(wk_label),
        _to_s(r.get('store_status')),
        _to_s(r.get('state')),
        _to_s(r.get('REF_GRP_NEW')),
        _to_s(r.get('REF_GRP_OLD')),
        # ── B1 ────────────────────────────────────────────────────────────────
        _to_d(r.get('b1_lysp_qty') if b1_on else None),
        _to_d(r.get('b1_lysp_val') if b1_on else None),
        _to_d(r.get('b1_act_qty')  if b1_on else None),
        _to_d(r.get('b1_act_val')  if b1_on else None),
        _to_d(r.get('b1_act_gm')   if b1_on else None),
        _to_d(helpers['rev_bx_act_qty_for_row'](r, 1) if b1_on else None),
        _to_d(helpers['gr_qty_for_row'](r, 1)         if b1_on else None),
        _to_d(helpers['gr_val_display_for_row'](r, 1) if b1_on else None),
        _to_d(helpers['internal_gr_for_row'](r, 1)    if b1_on else None),
        # ── B2 ────────────────────────────────────────────────────────────────
        _to_d(r.get('b2_lysp_qty') if b2_on else None),
        _to_d(r.get('b2_lysp_val') if b2_on else None),
        _to_d(r.get('b2_act_qty')  if b2_on else None),
        _to_d(r.get('b2_act_val')  if b2_on else None),
        _to_d(r.get('b2_act_gm')   if b2_on else None),
        _to_d(helpers['rev_bx_act_qty_for_row'](r, 2) if b2_on else None),
        _to_d(helpers['gr_qty_for_row'](r, 2)         if b2_on else None),
        _to_d(helpers['gr_val_display_for_row'](r, 2) if b2_on else None),
        _to_d(helpers['internal_gr_for_row'](r, 2)    if b2_on else None),
        # ── B3 ────────────────────────────────────────────────────────────────
        _to_d(r.get('b3_lysp_qty') if b3_on else None),
        _to_d(r.get('b3_lysp_val') if b3_on else None),
        _to_d(r.get('b3_act_qty')  if b3_on else None),
        _to_d(r.get('b3_act_val')  if b3_on else None),
        _to_d(r.get('b3_act_gm')   if b3_on else None),
        _to_d(helpers['rev_bx_act_qty_for_row'](r, 3) if b3_on else None),
        _to_d(helpers['gr_qty_for_row'](r, 3)         if b3_on else None),
        _to_d(helpers['gr_val_display_for_row'](r, 3) if b3_on else None),
        _to_d(helpers['internal_gr_for_row'](r, 3)    if b3_on else None),
        # ── B4 ────────────────────────────────────────────────────────────────
        _to_d(r.get('b4_lysp_qty') if b4_on else None),
        _to_d(r.get('b4_lysp_val') if b4_on else None),
        _to_d(r.get('b4_act_qty')  if b4_on else None),
        _to_d(r.get('b4_act_val')  if b4_on else None),
        _to_d(r.get('b4_act_gm')   if b4_on else None),
        _to_d(helpers['rev_bx_act_qty_for_row'](r, 4) if b4_on else None),
        _to_d(helpers['gr_qty_for_row'](r, 4)         if b4_on else None),
        _to_d(helpers['gr_val_display_for_row'](r, 4) if b4_on else None),
        _to_d(helpers['internal_gr_for_row'](r, 4)    if b4_on else None),
        # ── REV LYSP ──────────────────────────────────────────────────────────
        _to_d(rev2),
        _to_d(rev1),
        _to_d(r.get('LYSP_SALE_Q')),
        _to_d(r.get('LYSP_SALE_V')),
        _to_d(r.get('LYSP_GM_VAL')),
        _to_s(r.get('stat')),
        # ── RXL / MIN LYSP (Week Ref Config gating) ──────────────────────────
        _to_d(r.get('rxl_value')),
        _to_d(r.get('lysp_rxl_value')),
        _to_d(helpers['min_rxl_gr_qty_for_row'](r) if _flags.get('min_rxl', True) else None),
        _to_d((rev2 * (row_lysp_pct / 100)) if _flags.get('min_lysp', True) else None),
        _to_d((rev2 * (row_lysp_pct / 100) * asp) if (_flags.get('min_lysp', True) and asp > 0) else None),
        # ── Sale-Q per base ───────────────────────────────────────────────────
        _to_d(helpers['sale_q_for_row'](r, 1) if b1_on else None),
        _to_d(helpers['sale_q_for_row'](r, 2) if b2_on else None),
        _to_d(helpers['sale_q_for_row'](r, 3) if b3_on else None),
        _to_d(helpers['sale_q_for_row'](r, 4) if b4_on else None),
        # ── Plan ──────────────────────────────────────────────────────────────
        _to_d(plan_qty),
        _to_d(plan_qty * asp if asp > 0 else None),   # PLAN_VAL
        _to_d(avg_mix_val),                            # AVG_MIX_VAL
        _to_d(avg_mix_cnt_pct),                        # AVG_MIX_CNT_PCT
        _to_d(disp_v),                                 # DISP_VALUE
        # ── BGT / STR / INTIAL ────────────────────────────────────────────────
        _to_d(new_bgt_sale_avg_qty),                   # BGT_SALE_AVG_QTY
        _to_d(new_bgt_sale_avg_val if new_bgt_sale_avg_val > 0 else None),  # BGT_SALE_AVG_VAL
        _to_d(sale_str_q),                             # SALE_WITH_STR_Q
        _to_d(sale_str_v),                             # SALE_WITH_STR_V
        _to_d(new_init_sale_q),                        # INTIAL_SALE_Q
        _to_d(new_init_sale_v),                        # INTIAL_SALE_V
        # ── Finals (V before Q — monthly order) ───────────────────────────────
        _to_d(final_ret_v),                            # RETAIL_FINAL_V
        _to_d(final_ret_q),                            # RETAIL_FINAL_Q
        _to_d(wo_str_v),                               # WO_STR_FINAL_V
        _to_d(wo_str_q),                               # WO_STR_FINAL_Q
        _to_d(with_str_q),                             # WITH_STR_FINAL_Q
        _to_d(with_str_v),                             # WITH_STR_FINAL_V
        # ── AREA / PSF ────────────────────────────────────────────────────────
        *_area_psf(r, disp_v, with_str_v),
    )


# ── Routes ────────────────────────────────────────────────────────────────────

@router.post('/week-plan-save-rows')
def week_plan_save_rows(req: WkSaveRowsRequest):
    """
    Fast-path save: accept pre-fetched rows from frontend, compute all formula maps,
    bulk insert to WEEK_PLAN_RESULT, write save log. Streams NDJSON progress.
    Faithful port of month_plan_rows.month_plan_save_rows at FY_WEEK granularity.
    """
    t0 = time.monotonic()

    if not req.fy or not req.weeks or not req.rows:
        raise HTTPException(400, 'fy, weeks and rows required')

    fy_clean      = str(req.fy).replace("'", '')
    plan_weeks    = _parse_weeks(req.weeks)
    if not plan_weeks:
        raise HTTPException(400, 'weeks contains no valid integers')
    saved_by      = req.saved_by or 'system'
    session_id    = req.session_id or None
    gen_start_dt  = None
    if req.gen_start:
        try:
            gen_start_dt = _datetime.fromisoformat(req.gen_start.replace('Z', '+00:00'))
        except Exception:
            gen_start_dt = None
    m_lakh        = float(req.lakh_factor or 100000)
    m_str_q_div   = float(req.str_q_div or 120)
    m_days        = float(req.bgt_avg_div or req.weekly_days or W_DAYS)
    m_spec_stores = list(req.bgt_special_stores or ['HO25'])
    m_spec_divs   = list(req.bgt_special_divs   or ['KIDS'])
    min_lysp_fallback = float(
        req.min_lysp_default_pct if req.min_lysp_default_pct is not None
        else (req.min_lysp_pct or 80))
    min_lysp_yws_map = {int(yr): {int(w): dict(s) for w, s in wks.items()}
                        for yr, wks in (req.min_lysp_by_year_week_season or {}).items()}
    _fy_yr = int(fy_clean.split('-')[0]) if '-' in fy_clean else 0

    b1e = _norm_wk_entries(req.b1_entries)
    b2e = _norm_wk_entries(req.b2_entries)
    b3e = _norm_wk_entries(req.b3_entries)
    b4e = _norm_wk_entries(req.b4_entries)

    # Normalize weekly field names → uppercase aliases expected by plan_formulas
    rows = [_norm_week_row(r) for r in req.rows]
    logger.info(f'[week-plan-save-rows] fy={fy_clean} weeks={plan_weeks} rows={len(rows)} sid={session_id}')

    cap_yws_map, cap_fallback, base_yws_maps, base_fallbacks = _build_cap_base_maps(req)
    min_rxl_yws_map, min_rxl_fallback = _build_min_rxl_map(req)
    ref_flags_fn = _make_ref_flags_fn(load_week_ref_active_flags(req.fy))
    (helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
     m_y_map, m_bgt_map, m_store_bgt_val_sum,
     m_store_bgt_sale_avg_sum) = _compute_maps(
        rows, b1e, b2e, b3e, b4e, min_lysp_yws_map, min_lysp_fallback,
        m_lakh, m_spec_stores, m_spec_divs, m_days, fy_yr=_fy_yr,
        cap_yws_map=cap_yws_map, cap_fallback=cap_fallback,
        base_yws_maps=base_yws_maps, base_fallbacks=base_fallbacks, ref_flags_fn=ref_flags_fn,
        min_rxl_yws_map=min_rxl_yws_map, min_rxl_fallback=min_rxl_fallback)
    compute_ms = (time.monotonic() - t0) * 1000
    logger.info(f'[week-plan-save-rows] computation done: {compute_ms:.0f}ms rows={len(rows)}')

    weeks_csv = ','.join(str(w) for w in plan_weeks)

    def _stream():
        yield json.dumps({'status': 'computed', 'rows': len(rows)}) + '\n'
        conn = get_connection()
        try:
            cur = conn.cursor()
            cur.fast_executemany = True

            cur.execute(
                f"DELETE FROM dbo.WEEK_PLAN_RESULT "
                f"WHERE FY = ? AND FY_WEEK IN ({weeks_csv}) AND SESSION_ID = ?",
                (fy_clean, session_id or ''))

            saved = 0
            for b_start in range(0, len(rows), BATCH):
                batch = rows[b_start: b_start + BATCH]
                params = []
                for r in batch:
                    data = _build_data_tuple(
                        r, fy_clean, b1e, b2e, b3e, b4e, min_lysp_yws_map, min_lysp_fallback,
                        m_lakh, m_str_q_div, m_days,
                        helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
                        m_bgt_map, m_store_bgt_val_sum,
                        m_store_bgt_sale_avg_sum, fy_yr=_fy_yr, ref_flags_fn=ref_flags_fn)
                    params.append(data + (saved_by, session_id))
                cur.executemany(_INSERT_RESULT, params)
                saved += len(batch)
                yield json.dumps({'status': 'saving', 'saved': saved, 'total': len(rows)}) + '\n'

            conn.commit()
            insert_ms = (time.monotonic() - t0) * 1000
            logger.info(f'[week-plan-save-rows] insert done: {insert_ms:.0f}ms rows={saved}')

            # ── Save log (non-fatal — concurrent saves share session_id) ────────
            try:
                dur = int((time.monotonic() - t0) * 1000)
                session_weeks = ','.join(str(w) for w in (_parse_weeks(req.all_weeks) or plan_weeks))
                algo_params = json.dumps({
                    'min_lysp_pct':       min_lysp_fallback,
                    'cap_pct':            req.cap_pct,
                    'str_q_div':          req.str_q_div,
                    'bgt_special_stores': req.bgt_special_stores,
                    'bgt_special_divs':   req.bgt_special_divs,
                    'b1_entries':         [{'fy': e['fy'], 'weeks': e['weeks']} for e in b1e],
                    'b2_entries':         [{'fy': e['fy'], 'weeks': e['weeks']} for e in b2e],
                    'b3_entries':         [{'fy': e['fy'], 'weeks': e['weeks']} for e in b3e],
                    'b4_entries':         [{'fy': e['fy'], 'weeks': e['weeks']} for e in b4e],
                })
                if session_id:
                    cur.execute("""
                        IF EXISTS (SELECT 1 FROM dbo.WEEK_PLAN_SAVE_LOG WHERE SESSION_ID = ?)
                          UPDATE dbo.WEEK_PLAN_SAVE_LOG
                          SET ROW_COUNT        = ROW_COUNT + ?,
                              DURATION_MS      = DURATION_MS + ?,
                              ALGO_PARAMS_JSON = ?,
                              GEN_START        = COALESCE(GEN_START, ?)
                          WHERE SESSION_ID = ?
                        ELSE
                          INSERT INTO dbo.WEEK_PLAN_SAVE_LOG
                            (SESSION_ID,FY,WEEKS,FILTER_JSON,ROW_COUNT,DURATION_MS,
                             SAVED_BY,B1_WEEKS,B2_WEEKS,B3_WEEKS,B4_WEEKS,ALGO_PARAMS_JSON,GEN_START)
                          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
                    """,
                        (session_id, saved, dur, algo_params, gen_start_dt, session_id,
                         session_id, fy_clean, session_weeks, '{}', saved, dur,
                         saved_by,
                         _to_weeks_str(req.b1_weeks) or _weeks_str(b1e),
                         _to_weeks_str(req.b2_weeks) or _weeks_str(b2e),
                         _to_weeks_str(req.b3_weeks) or _weeks_str(b3e),
                         _to_weeks_str(req.b4_weeks) or _weeks_str(b4e),
                         algo_params, gen_start_dt))
                else:
                    cur.execute("""
                        INSERT INTO dbo.WEEK_PLAN_SAVE_LOG
                          (FY,WEEKS,FILTER_JSON,ROW_COUNT,DURATION_MS,
                           SAVED_BY,B1_WEEKS,B2_WEEKS,B3_WEEKS,B4_WEEKS,ALGO_PARAMS_JSON,GEN_START)
                        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
                    """,
                        (fy_clean, session_weeks, '{}', saved, dur,
                         saved_by,
                         _weeks_str(b1e), _weeks_str(b2e),
                         _weeks_str(b3e), _weeks_str(b4e),
                         algo_params, gen_start_dt))
                conn.commit()
            except Exception as log_err:
                logger.warning(f'[week-plan-save-rows] save log failed (non-fatal): {log_err}')
                try:
                    conn.rollback()
                except Exception:
                    pass

            duration_ms = int((time.monotonic() - t0) * 1000)
            logger.info(f'[week-plan-save-rows] {saved} rows saved in {duration_ms}ms by {saved_by}')
            yield json.dumps({'done': True, 'rows_saved': saved,
                              'session_id': session_id, 'duration_ms': duration_ms}) + '\n'
        except Exception as exc:
            logger.error(f'[week-plan-save-rows] stream error: {exc}', exc_info=True)
            yield json.dumps({'error': str(exc)}) + '\n'
        finally:
            conn.close()

    return StreamingResponse(_stream(), media_type='application/x-ndjson')


@router.post('/week-plan-stage')
def week_plan_stage(req: WkStageRequest):
    """
    Pre-compute weekly plan rows and insert into WEEK_PLAN_RESULT_STAGE.
    Concurrency: max WK_MAX_STAGING=3 concurrent requests; 503 if exceeded.
    Streams NDJSON progress lines; final line: {"done":true,"stage_id":...}.
    Faithful port of month_plan_rows.month_plan_stage at FY_WEEK granularity.
    """
    acquired = _wk_stage_sem.acquire(blocking=False)
    if not acquired:
        return JSONResponse(
            status_code=503,
            content={'error': 'Server busy. Retry in 5s.', 'retry_after_ms': 5000})

    t0 = time.monotonic()
    try:
        if not req.fy or not req.weeks:
            raise HTTPException(400, 'fy and weeks required')

        fy_clean      = str(req.fy).replace("'", '')
        plan_weeks    = _parse_weeks(req.weeks)
        if not plan_weeks:
            raise HTTPException(400, 'weeks contains no valid integers')
        m_lakh        = float(req.lakh_factor or 100000)
        m_str_q_div   = float(req.str_q_div or 120)
        m_days        = float(req.bgt_avg_div or req.weekly_days or W_DAYS)
        m_spec_stores = list(req.bgt_special_stores or ['HO25'])
        m_spec_divs   = list(req.bgt_special_divs   or ['KIDS'])
        min_lysp_fallback = float(
            req.min_lysp_default_pct if req.min_lysp_default_pct is not None
            else (req.min_lysp_pct or 80))
        min_lysp_yws_map = {int(yr): {int(w): dict(s) for w, s in wks.items()}
                            for yr, wks in (req.min_lysp_by_year_week_season or {}).items()}
        _fy_yr = int(fy_clean.split('-')[0]) if '-' in fy_clean else 0

        b1e = _norm_wk_entries(req.b1_entries)
        b2e = _norm_wk_entries(req.b2_entries)
        b3e = _norm_wk_entries(req.b3_entries)
        b4e = _norm_wk_entries(req.b4_entries)

        rand_suffix = ''.join(random.choices(string.digits + string.ascii_lowercase, k=6))
        stage_id = f"{int(time.time() * 1000)}-{rand_suffix}"

        raw_rows = list(req.rows or [])
        if not raw_rows:
            logger.info(
                f'[week-plan-stage] rows empty — fetching from SQL fy={fy_clean} weeks={plan_weeks}')
            raw_rows = _fetch_week_ref_rows(
                fy_clean, plan_weeks,
                _norm_sql_b_entries(req.b1_entries),
                _norm_sql_b_entries(req.b2_entries),
                _norm_sql_b_entries(req.b3_entries),
                _norm_sql_b_entries(req.b4_entries),
                list(req.st_cds   or []), list(req.maj_cats or []),
                list(req.segs     or []), list(req.divs     or []),
                list(req.sub_divs or []),
            )
            logger.info(f'[week-plan-stage] SQL fetch done: {len(raw_rows)} rows stage_id={stage_id}')

        rows = [_norm_week_row(r) for r in raw_rows]
        if not rows:
            raise HTTPException(400, 'No rows found for the specified FY/weeks — generate first')
        logger.info(
            f'[week-plan-stage] fy={fy_clean} weeks={plan_weeks} rows={len(rows)} stage_id={stage_id}')

        cap_yws_map, cap_fallback, base_yws_maps, base_fallbacks = _build_cap_base_maps(req)
        min_rxl_yws_map, min_rxl_fallback = _build_min_rxl_map(req)
        ref_flags_fn = _make_ref_flags_fn(load_week_ref_active_flags(req.fy))
        (helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
         m_y_map, m_bgt_map, m_store_bgt_val_sum,
         m_store_bgt_sale_avg_sum) = _compute_maps(
            rows, b1e, b2e, b3e, b4e, min_lysp_yws_map, min_lysp_fallback,
            m_lakh, m_spec_stores, m_spec_divs, m_days, fy_yr=_fy_yr,
            cap_yws_map=cap_yws_map, cap_fallback=cap_fallback,
            base_yws_maps=base_yws_maps, base_fallbacks=base_fallbacks, ref_flags_fn=ref_flags_fn,
            min_rxl_yws_map=min_rxl_yws_map, min_rxl_fallback=min_rxl_fallback)
        compute_ms = (time.monotonic() - t0) * 1000
        logger.info(f'[week-plan-stage] computation done: {compute_ms:.0f}ms stage_id={stage_id}')

        def _stream():
            yield json.dumps({'status': 'computed', 'rows': len(rows)}) + '\n'
            conn = get_connection()
            try:
                cur = conn.cursor()
                cur.fast_executemany = True

                # Idempotent: remove prior staging rows other than this stage_id
                cur.execute(
                    'DELETE FROM dbo.WEEK_PLAN_RESULT_STAGE WHERE STAGE_ID = ?',
                    (stage_id,))

                staged = 0
                for b_start in range(0, len(rows), BATCH):
                    batch = rows[b_start: b_start + BATCH]
                    params = []
                    for r in batch:
                        data = _build_data_tuple(
                            r, fy_clean, b1e, b2e, b3e, b4e, min_lysp_yws_map, min_lysp_fallback,
                            m_lakh, m_str_q_div, m_days,
                            helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
                            m_bgt_map, m_store_bgt_val_sum,
                            m_store_bgt_sale_avg_sum, fy_yr=_fy_yr, ref_flags_fn=ref_flags_fn)
                        params.append((stage_id,) + data)
                    cur.executemany(_INSERT_STAGE, params)
                    staged += len(batch)
                    yield json.dumps({'status': 'staging', 'staged': staged, 'total': len(rows)}) + '\n'

                conn.commit()
                duration_ms = int((time.monotonic() - t0) * 1000)
                logger.info(
                    f'[week-plan-stage] {staged} rows staged in {duration_ms}ms stage_id={stage_id}')
                yield json.dumps({'done': True, 'stage_id': stage_id,
                                  'rows_staged': staged, 'duration_ms': duration_ms}) + '\n'
            except Exception as exc:
                logger.error(f'[week-plan-stage] stream error: {exc}', exc_info=True)
                yield json.dumps({'error': str(exc)}) + '\n'
            finally:
                conn.close()
                _wk_stage_sem.release()

        return StreamingResponse(_stream(), media_type='application/x-ndjson')

    except Exception:
        _wk_stage_sem.release()
        raise


# ── DB-to-DB staging (no rows sent over HTTP) ─────────────────────────────────
# Copies WEEK_PLAN_RESULT → WEEK_PLAN_RESULT_STAGE via a single INSERT-SELECT.

class WkStageFromDbRequest(BaseModel):
    stage_id:   str
    session_id: str = ''
    fy:         str
    weeks:      List[int]


@router.post('/week-plan-stage-from-db')
def week_plan_stage_from_db(body: WkStageFromDbRequest):
    t0         = time.monotonic()
    stage_id   = body.stage_id
    fy_clean   = str(body.fy).replace("'", '')
    weeks      = body.weeks
    weeks_csv  = ','.join(str(w) for w in weeks)

    conn = get_connection()
    try:
        cur = conn.cursor()

        # Idempotent: clear any prior rows for this stage_id
        cur.execute('DELETE FROM dbo.WEEK_PLAN_RESULT_STAGE WHERE STAGE_ID = ?', (stage_id,))

        # Use the provided session_id if given; fall back to most recent for this FY/weeks
        session_id_clean = str(body.session_id).replace("'", '')[:50] if body.session_id else ''
        if session_id_clean:
            cur.execute(
                f"SELECT TOP 1 SESSION_ID FROM dbo.WEEK_PLAN_RESULT "
                f"WHERE FY = ? AND FY_WEEK IN ({weeks_csv}) AND SESSION_ID = ? "
                f"ORDER BY SAVED_AT DESC",
                (fy_clean, session_id_clean))
        else:
            cur.execute(
                f"SELECT TOP 1 SESSION_ID FROM dbo.WEEK_PLAN_RESULT "
                f"WHERE FY = ? AND FY_WEEK IN ({weeks_csv}) "
                f"ORDER BY SAVED_AT DESC",
                (fy_clean,))
        row = cur.fetchone()
        if not row:
            elapsed = int((time.monotonic() - t0) * 1000)
            return {'stage_id': stage_id, 'rows_staged': 0, 'duration_ms': elapsed,
                    'warning': 'No data in WEEK_PLAN_RESULT for this FY/weeks — nothing staged'}
        latest_session = row[0]

        # Single INSERT-SELECT — runs entirely in SQL Server
        cur.execute(
            f"INSERT INTO dbo.WEEK_PLAN_RESULT_STAGE (STAGE_ID,{_DATA_COLS}) "
            f"SELECT ?,{_DATA_COLS} FROM dbo.WEEK_PLAN_RESULT "
            f"WHERE FY = ? AND FY_WEEK IN ({weeks_csv}) AND SESSION_ID = ?",
            (stage_id, fy_clean, latest_session))

        cur.execute('SELECT @@ROWCOUNT')
        rows_staged = cur.fetchone()[0]
        conn.commit()
    except Exception as exc:
        logger.error(f'[week-plan-stage-from-db] error: {exc}', exc_info=True)
        raise HTTPException(500, f'DB error during staging: {exc}')
    finally:
        conn.close()

    elapsed = int((time.monotonic() - t0) * 1000)
    logger.info(f'[week-plan-stage-from-db] rows={rows_staged} elapsed={elapsed}ms stage_id={stage_id}')
    return {'stage_id': stage_id, 'rows_staged': rows_staged, 'duration_ms': elapsed}
