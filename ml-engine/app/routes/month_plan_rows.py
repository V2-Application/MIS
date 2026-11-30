"""
Month Plan Rows routes — Phase B (gap fill)
  POST /compute/month-plan-save-rows → compute from body rows + bulk insert to MONTH_PLAN_RESULT
  POST /compute/month-plan-stage     → same compute + bulk insert to MONTH_PLAN_RESULT_STAGE

Port of planning-service/src/routes/saleplan.js:
  month-plan-save-rows (lines 1619–2077)
  month-plan-stage     (lines 2080–2431)

Zero algorithm changes — identical formulas, identical output columns.
"""
import calendar
import json
import logging
import math
import threading
from datetime import date as dt_date
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from ..db import get_connection, load_ref_active_flags
from ..utils.plan_formulas import rev_lysp_qty_for_row, create_plan_helpers, stat_min_lysp_pct, seg_cap_pct, seg_pct

logger = logging.getLogger(__name__)
router = APIRouter()

# Month Ref Config default when a plan month has no config row → all terms active.
_ALL_FLAGS_ON = {'b1': True, 'b2': True, 'b3': True, 'b4': True, 'min_rxl': True, 'min_lysp': True}


def _make_ref_flags_fn(ref_active):
    """Build a per-row gating fn from a {fy_month: flags} map (months absent → all-active)."""
    def _fn(r):
        return ref_active.get(int(r.get('FY_MONTH') or 0), _ALL_FLAGS_ON)
    return _fn

_MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

MAX_STAGING = 3
_stage_sem = threading.Semaphore(MAX_STAGING)

BATCH = 5000


# ── Column definitions ─────────────────────────────────────────────────────────

# 81 data columns shared by both tables (same order as JS TVP add() calls)
_DATA_COLS = (
    'FY,FY_MONTH,ST_CD,ST_NM,ST_OP_DATE,MAJ_CAT,SEG,DIV_CAT,SUB_DIV,SSN,ASP,'
    'MONTH_NAME,MONTH_YEAR,STORE_STATUS,STATE,REF_GRP_NEW,REF_GRP_OLD,'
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
_N_DATA = 87  # 83 base + 4 B*_INTERNAL_GR

# MONTH_PLAN_RESULT: 87 data cols + SAVED_BY + SESSION_ID
_INSERT_RESULT = (
    f"INSERT INTO dbo.MONTH_PLAN_RESULT ({_DATA_COLS},SAVED_BY,SESSION_ID) "
    f"VALUES ({','.join(['?']*(_N_DATA + 2))})"
)

# MONTH_PLAN_RESULT_STAGE: STAGE_ID first, then 87 data cols, no SAVED_BY/SESSION_ID
_INSERT_STAGE = (
    f"INSERT INTO dbo.MONTH_PLAN_RESULT_STAGE (STAGE_ID,{_DATA_COLS}) "
    f"VALUES ({','.join(['?']*(_N_DATA + 1))})"
)


# ── Request models ─────────────────────────────────────────────────────────────

class BEntry(BaseModel):
    fy: str
    months: List[int]


class SaveRowsRequest(BaseModel):
    fy: str
    months: List[int]
    rows: List[Dict[str, Any]]
    session_id: Optional[str] = None
    all_months: Optional[List[int]] = None
    b1_months: Optional[Any] = None
    b2_months: Optional[Any] = None
    b3_months: Optional[Any] = None
    b4_months: Optional[Any] = None
    b1_entries: Optional[List[BEntry]] = []
    b2_entries: Optional[List[BEntry]] = []
    b3_entries: Optional[List[BEntry]] = []
    b4_entries: Optional[List[BEntry]] = []
    cap_pct: Optional[float] = 200
    min_lysp_pct: Optional[float] = 80
    min_lysp_by_year_month_season: Optional[Dict[int, Dict[int, Dict[str, float]]]] = {}
    min_lysp_default_pct: Optional[float] = None
    sale_q_cap_by_year_month_season: Optional[Dict[int, Dict[int, Dict[str, float]]]] = {}
    sale_q_cap_default_pct: Optional[float] = None
    ref_pct: Optional[Dict[str, Dict[str, Any]]] = {}
    monthly_days: Optional[int] = 30
    lakh_factor: Optional[float] = 100000
    str_q_div: Optional[float] = 120
    bgt_special_stores: Optional[List[str]] = ['HO25']
    bgt_special_divs: Optional[List[str]] = ['KIDS']
    saved_by: Optional[str] = 'system'
    gen_start: Optional[str] = None


class StageRequest(BaseModel):
    fy: str
    months: List[int]
    rows: List[Dict[str, Any]]
    b1_entries: Optional[List[BEntry]] = []
    b2_entries: Optional[List[BEntry]] = []
    b3_entries: Optional[List[BEntry]] = []
    b4_entries: Optional[List[BEntry]] = []
    cap_pct: Optional[float] = 200
    min_lysp_pct: Optional[float] = 80
    min_lysp_by_year_month_season: Optional[Dict[int, Dict[int, Dict[str, float]]]] = {}
    min_lysp_default_pct: Optional[float] = None
    sale_q_cap_by_year_month_season: Optional[Dict[int, Dict[int, Dict[str, float]]]] = {}
    sale_q_cap_default_pct: Optional[float] = None
    ref_pct: Optional[Dict[str, Dict[str, Any]]] = {}
    monthly_days: Optional[int] = 30
    lakh_factor: Optional[float] = 100000
    str_q_div: Optional[float] = 120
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


def _norm_entries(entries):
    """Port of JS normE."""
    if not entries:
        return []
    result = []
    for e in entries:
        if hasattr(e, 'fy'):
            fy = str(e.fy or '').replace("'", '')
            months = [int(m) for m in (e.months or []) if str(m).strip().lstrip('-').isdigit()]
        else:
            fy = str(e.get('fy', '') or '').replace("'", '')
            months = [int(m) for m in (e.get('months') or [])
                      if str(m).strip().lstrip('-').isdigit()]
        if fy and months:
            result.append({'fy': fy, 'months': months})
    return result


def _build_cap_base_maps(req):
    """Build the Sale-Q cap + Base{1..4} season-% maps from a request body.
    Returns (cap_yms_map, cap_fallback, base_yms_maps{1..4}, base_fallbacks{1..4})."""
    cap_yms = {int(yr): {int(m): dict(s) for m, s in months.items()}
               for yr, months in (req.sale_q_cap_by_year_month_season or {}).items()}
    cap_fb = float(req.sale_q_cap_default_pct if req.sale_q_cap_default_pct is not None else 200)
    rp = req.ref_pct or {}
    base_maps, base_fbs = {}, {}
    for bi in (1, 2, 3, 4):
        sl  = rp.get(f'B{bi}') or {}
        raw = sl.get('by_year_month_season') or {}
        base_maps[bi] = {int(yr): {int(m): dict(s) for m, s in months.items()}
                         for yr, months in raw.items()}
        base_fbs[bi]  = float(sl.get('default_pct') if sl.get('default_pct') is not None else 100)
    return cap_yms, cap_fb, base_maps, base_fbs


def _build_min_rxl_map(req):
    """Min RXL GR% season multiplier map from ref_pct.MIN_RXL_GR. Returns (yms_map, fallback)."""
    sl  = (req.ref_pct or {}).get('MIN_RXL_GR') or {}
    raw = sl.get('by_year_month_season') or {}
    m   = {int(yr): {int(mo): dict(s) for mo, s in months.items()} for yr, months in raw.items()}
    fb  = float(sl.get('default_pct') if sl.get('default_pct') is not None else 100)
    return m, fb


def _days_for_row(r, default=30):
    """Port of JS daysForRow — number of days in the month of MONTH_DATE."""
    md = r.get('MONTH_DATE')
    if not md:
        return default
    if hasattr(md, 'year'):
        return calendar.monthrange(md.year, md.month)[1]
    try:
        d = dt_date.fromisoformat(str(md)[:10])
        return calendar.monthrange(d.year, d.month)[1]
    except Exception:
        return default


def _month_year_str(r):
    """Port of JS monthYearForRow — e.g. 'Apr-2025'."""
    md = r.get('MONTH_DATE')
    if not md:
        return ''
    if hasattr(md, 'year'):
        return f"{_MONTH_NAMES[md.month - 1]}-{md.year}"
    try:
        d = dt_date.fromisoformat(str(md)[:10])
        return f"{_MONTH_NAMES[d.month - 1]}-{d.year}"
    except Exception:
        return ''


def _to_months_str(v):
    if isinstance(v, list):
        return ','.join(str(x) for x in v)
    return str(v or '')


# ── Shared computation (identical for save-rows and stage) ────────────────────

def _compute_maps(rows, b1e, b2e, b3e, b4e, min_lysp_yms_map, min_lysp_fallback,
                  m_lakh, m_spec_stores, m_spec_divs, m_days, fy_yr=0,
                  cap_yms_map=None, cap_fallback=200.0,
                  base_yms_maps=None, base_fallbacks=None, ref_flags_fn=None,
                  min_rxl_yms_map=None, min_rxl_fallback=100.0):
    """
    Build all formula maps from body rows.
    Returns (helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
             m_y_map, m_bgt_map, m_store_bgt_val_sum,
             m_init_sale_v_map, m_store_init_sale_v_sum).
    """
    # ── rgMap: ref-group averages keyed FY_MONTH|REF_GRP_OLD|MAJ_CAT ──────────
    rg_acc = {}
    for r in rows:
        if not r.get('REF_GRP_OLD') or r.get('store_status') != 'OLD':
            continue
        key = f"{r.get('FY_MONTH')}|{r['REF_GRP_OLD']}|{r.get('MAJ_CAT')}"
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

    # ── mCatLyspV / mCatRevLyspQ keyed FY_MONTH|MAJ_CAT ─────────────────────
    m_cat_lysp_v: Dict[str, float] = {}
    m_cat_rev_lysp_q: Dict[str, float] = {}
    for r in rows:
        key = f"{r.get('FY_MONTH')}|{r.get('MAJ_CAT')}"
        m_cat_lysp_v[key] = m_cat_lysp_v.get(key, 0.0) + (r.get('LYSP_SALE_V') or 0)
        m_cat_rev_lysp_q[key] = m_cat_rev_lysp_q.get(key, 0.0) + rev_lysp_qty_for_row(r)

    cap_yms_map     = cap_yms_map or {}
    base_yms_maps   = base_yms_maps or {}
    base_fallbacks  = base_fallbacks or {1: 100.0, 2: 100.0, 3: 100.0, 4: 100.0}
    min_rxl_yms_map = min_rxl_yms_map or {}

    # ── createPlanHelpers — multi-month key functions ─────────────────────────
    def _row_yr_ord_ssn(r):
        fy_str = str(r.get('FY') or r.get('fy') or '')
        row_yr = int(fy_str.split('-')[0]) if '-' in fy_str else (int(fy_str) if fy_str.strip().isdigit() else 0)
        if not row_yr:
            row_yr = fy_yr  # compact rows don't carry FY — fall back to request-level year
        cal_m = int(r.get('FY_MONTH') or r.get('fy_month') or 0)
        fy_ord = (cal_m - 3) if cal_m >= 4 else (cal_m + 9)  # calendar month → FY ordinal (Apr=1)
        return row_yr, fy_ord, (r.get('SSN') or r.get('ssn') or '')

    def _lysp_pct_fn(r):
        row_yr, fy_ord, ssn = _row_yr_ord_ssn(r)
        return stat_min_lysp_pct(r, seg_pct(min_lysp_yms_map, min_lysp_fallback, row_yr, fy_ord, ssn, r.get('seg') or r.get('SEG')))

    def _cap_pct_fn(r):
        row_yr, fy_ord, ssn = _row_yr_ord_ssn(r)
        return seg_cap_pct(cap_yms_map, cap_fallback, row_yr, fy_ord, ssn, r.get('seg') or r.get('SEG'))

    def _base_pct_fn(r, b_idx):
        row_yr, fy_ord, ssn = _row_yr_ord_ssn(r)
        return seg_pct(base_yms_maps.get(b_idx, {}), base_fallbacks.get(b_idx, 100.0), row_yr, fy_ord, ssn, r.get('seg') or r.get('SEG'))

    def _min_rxl_pct_fn(r):
        row_yr, fy_ord, ssn = _row_yr_ord_ssn(r)
        return seg_pct(min_rxl_yms_map, min_rxl_fallback, row_yr, fy_ord, ssn, r.get('seg') or r.get('SEG'))

    helpers = create_plan_helpers(
        rg_map, m_cat_lysp_v, m_cat_rev_lysp_q,
        b1e, b2e, b3e, b4e,
        _lysp_pct_fn,
        rg_key_fn=lambda r: f"{r.get('FY_MONTH')}|{r.get('REF_GRP_NEW')}|{r.get('MAJ_CAT')}",
        cat_key_fn=lambda r: f"{r.get('FY_MONTH')}|{r.get('MAJ_CAT')}",
        cap_pct_fn=_cap_pct_fn, base_pct_fn=_base_pct_fn, ref_flags_fn=ref_flags_fn,
        min_rxl_pct_fn=_min_rxl_pct_fn, rows=rows,
    )
    plan_qty_fn  = helpers['plan_qty_for_row']
    rev_lysp2_fn = helpers['rev_lysp_qty2_for_row']

    # ── mPlanValMap keyed FY_MONTH|ST_CD|MAJ_CAT ─────────────────────────────
    m_plan_val: Dict[str, Dict] = {}
    for r in rows:
        key = f"{r.get('FY_MONTH')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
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
            f"{r.get('FY_MONTH')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}") or {}).get('planVal', 0)
        if pv <= 0:
            continue
        k = (f"{r.get('FY_MONTH')}|{r.get('MAJ_CAT')}"
             f"|{r.get('REF_GRP_OLD') or ''}|{r.get('state') or ''}")
        if k not in m_avg_mix_acc:
            m_avg_mix_acc[k] = {'sum': 0.0, 'n': 0}
        m_avg_mix_acc[k]['sum'] += pv
        m_avg_mix_acc[k]['n'] += 1

    m_avg_mix_val: Dict[str, float] = {}
    for r in rows:
        k = (f"{r.get('FY_MONTH')}|{r.get('MAJ_CAT')}"
             f"|{r.get('REF_GRP_NEW') or ''}|{r.get('state') or ''}")
        a = m_avg_mix_acc.get(k)
        m_avg_mix_val[f"{r.get('FY_MONTH')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}"] = (
            a['sum'] / a['n'] if (a and a['n'] > 0) else 0)

    m_store_avg_mix_sum: Dict[str, float] = {}
    for r in rows:
        v = m_avg_mix_val.get(f"{r.get('FY_MONTH')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}", 0)
        sk = f"{r.get('FY_MONTH')}|{r.get('ST_CD')}"
        m_store_avg_mix_sum[sk] = m_store_avg_mix_sum.get(sk, 0.0) + v

    # ── mXAcc / mXMap / mStoreSumX / mYMap ───────────────────────────────────
    # Acc by OLD group; lookup by NEW group (same pattern as mAvgMix but no state key)
    m_x_acc: Dict[str, Dict] = {}
    for r in rows:
        if not r.get('REF_GRP_OLD'):
            continue
        pv = (m_plan_val.get(
            f"{r.get('FY_MONTH')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}") or {}).get('planVal', 0)
        if pv <= 0:
            continue
        k = f"{r.get('FY_MONTH')}|{r.get('REF_GRP_OLD')}|{r.get('MAJ_CAT')}"
        if k not in m_x_acc:
            m_x_acc[k] = {'sum': 0.0, 'n': 0}
        m_x_acc[k]['sum'] += pv
        m_x_acc[k]['n'] += 1

    m_x_map: Dict[str, float] = {}
    for r in rows:
        a = m_x_acc.get(f"{r.get('FY_MONTH')}|{r.get('REF_GRP_NEW')}|{r.get('MAJ_CAT')}")
        m_x_map[f"{r.get('FY_MONTH')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}"] = (
            a['sum'] / a['n'] if (a and a['n'] > 0) else 0)

    m_store_sum_x: Dict[str, float] = {}
    for r in rows:
        x = m_x_map.get(f"{r.get('FY_MONTH')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}", 0)
        sk = f"{r.get('FY_MONTH')}|{r.get('ST_CD')}"
        m_store_sum_x[sk] = m_store_sum_x.get(sk, 0.0) + x

    m_y_map: Dict[str, float] = {}
    for r in rows:
        key = f"{r.get('FY_MONTH')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
        if not r.get('REF_GRP_NEW'):
            m_y_map[key] = 0.0
            continue
        x = m_x_map.get(key, 0)
        sum_x = m_store_sum_x.get(f"{r.get('FY_MONTH')}|{r.get('ST_CD')}", 0)
        m_y_map[key] = x / sum_x if sum_x > 0 else 0.0

    # ── mBgtMap ───────────────────────────────────────────────────────────────
    m_bgt_map: Dict[str, float] = {}
    for r in rows:
        key = f"{r.get('FY_MONTH')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
        plan_qty = (m_plan_val.get(key) or {}).get('planQty', 0)
        y = m_y_map.get(key, 0)
        rxl_v = r.get('rxl_value') or 0
        asp = r.get('asp') or 0
        days = _days_for_row(r, m_days)
        bgt_calc = y * rxl_v * (m_lakh / (asp * days)) if (asp > 0 and days > 0) else 0
        is_spec = (r.get('ST_CD') in m_spec_stores) and (r.get('div_cat') in m_spec_divs)
        fy_str = str(r.get('FY') or r.get('fy') or '')
        fy_year = int(fy_str.split('-')[0]) if '-' in fy_str else (int(fy_str) if fy_str.strip().isdigit() else 0)
        cal_m = int(r.get('FY_MONTH') or r.get('fy_month') or 0)
        fy_ord = (cal_m - 3) if cal_m >= 4 else (cal_m + 9)
        ssn = r.get('SSN') or r.get('ssn') or ''
        row_lysp_pct = stat_min_lysp_pct(r, seg_pct(min_lysp_yms_map, min_lysp_fallback, fy_year, fy_ord, ssn, r.get('seg') or r.get('SEG')))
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
        key = f"{r.get('FY_MONTH')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
        bgt = m_bgt_map.get(key, 0)
        asp = r.get('asp') or 0
        sk = f"{r.get('FY_MONTH')}|{r.get('ST_CD')}"
        m_store_bgt_val_sum[sk] = (
            m_store_bgt_val_sum.get(sk, 0.0) + (bgt * asp if asp > 0 else 0))

    # ── mStoreBgtSaleAvgSum — SUM(BGT_SALE_AVG_VAL) per store (Retail Final V) ─
    # Uses BGT_SALE_AVG_VAL only (no SALE_WITH_STR_V fallback), matching the Excel formula:
    # SUMIFS(BGT_SALE_AVG_VAL, ST_CD, MONTH_YEAR)
    m_store_bgt_sale_avg_sum: Dict[str, float] = {}
    for r in rows:
        key = f"{r.get('FY_MONTH')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
        sk  = f"{r.get('FY_MONTH')}|{r.get('ST_CD')}"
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


def _build_data_tuple(r, fy_clean, b1e, b2e, b3e, b4e, min_lysp_yms_map, min_lysp_fallback,
                      m_lakh, m_str_q_div, m_days,
                      helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
                      m_bgt_map, m_store_bgt_val_sum,
                      m_store_bgt_sale_avg_sum, fy_yr=0, ref_flags_fn=None):
    """
    Build the 83-value data tuple for a single row.
    Column order matches _DATA_COLS exactly.
    """
    # Month Ref Config per-base gating: a base whose toggle is OFF for this plan month
    # is blanked (its B{k} reference + Sale-Q columns emit None) and excluded from Plan Qty.
    _flags = (ref_flags_fn(r) if ref_flags_fn else _ALL_FLAGS_ON) or _ALL_FLAGS_ON
    # AKS flags fn carries .nonneg: Min LYSP Qty/Val never negative there; MSSQL unchanged.
    _nn_base = (lambda v: max(v, 0)) if getattr(ref_flags_fn, 'nonneg', False) else (lambda v: v)
    # AKS also carries .listing (APP, or GM with DISP-QTY > 0): Min LYSP x LISTING.
    _lst = getattr(ref_flags_fn, 'listing', None)
    _nn = (lambda v: _nn_base(v) * _lst(r)) if _lst else _nn_base
    b1_on = bool(b1e) and _flags.get('b1', True)
    b2_on = bool(b2e) and _flags.get('b2', True)
    b3_on = bool(b3e) and _flags.get('b3', True)
    b4_on = bool(b4e) and _flags.get('b4', True)
    key = f"{r.get('FY_MONTH')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
    sk  = f"{r.get('FY_MONTH')}|{r.get('ST_CD')}"
    asp  = r.get('asp') or 0
    rxl_v = r.get('rxl_value') or 0
    fy_str_b = str(r.get('FY') or r.get('fy') or '')
    fy_year_b = int(fy_str_b.split('-')[0]) if '-' in fy_str_b else (int(fy_str_b) if fy_str_b.strip().isdigit() else 0)
    if not fy_year_b:
        fy_year_b = fy_yr  # compact rows don't carry FY — fall back to request-level year
    cal_m_b = int(r.get('FY_MONTH') or r.get('fy_month') or 0)
    fy_ord_b = (cal_m_b - 3) if cal_m_b >= 4 else (cal_m_b + 9)
    ssn = r.get('SSN') or r.get('ssn') or ''
    row_lysp_pct = stat_min_lysp_pct(r, seg_pct(min_lysp_yms_map, min_lysp_fallback, fy_year_b, fy_ord_b, ssn, r.get('seg') or r.get('SEG')))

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

    # ── finalRetV / finalRetQ ─────────────────────────────────────────────────
    # Excel: IFERROR(BGT_SALE_AVG_VAL/SUMIFS(BGT_SALE_AVG_VAL,ST_CD,MONTH_YEAR),0)
    #        × MAX(BGT_RXL×10^5, SUMIFS(BGT_SALE_AVG_VAL,ST_CD,MONTH_YEAR))
    bgt = m_bgt_map.get(key, 0)
    store_bgt_avg_sum = m_store_bgt_sale_avg_sum.get(sk, 0)
    if store_bgt_avg_sum == 0:
        final_ret_v = 0.0
    else:
        share = new_bgt_sale_avg_val / store_bgt_avg_sum
        final_ret_v = share * max(rxl_v * m_lakh, store_bgt_avg_sum, 0)
    final_ret_q = final_ret_v / asp if asp > 0 else 0.0

    # ── woStrV / woStrQ ───────────────────────────────────────────────────────
    # Excel: IF(BGT_RXL>0, MAX(IFERROR(BGT_SALE_AVG_VAL/SUMIFS(BGT_SALE_AVG_VAL,ST_CD,MONTH_YEAR),0)*MAX(BGT_RXL×10^5,0), Min LYSP Val), 0)
    rev2 = helpers['rev_lysp_qty2_for_row'](r)
    min_lys_v = rev2 * (row_lysp_pct / 100) * asp
    wo_str_share = new_bgt_sale_avg_val / store_bgt_avg_sum if store_bgt_avg_sum > 0 else 0.0
    wo_str_v = 0.0 if rxl_v <= 0 else max(wo_str_share * rxl_v * m_lakh, min_lys_v, 0)
    wo_str_q = wo_str_v / asp if asp > 0 else 0.0

    # ── saleStrQ / saleStrV / withStrQ / withStrV ─────────────────────────────
    # Excel: SALE_WITH_STR_Q = IF(BGT_SALE_AVG_QTY > 0, 0, 1) x (DISP_QTY / div x days),
    # and 0 whenever BGT_RXL is 0. A row that already carries budget qty takes nothing
    # from the display shelf, and a store-month with no RXL budget gets no plan at all
    # (WO_STR is already 0 there, so WITH_STR_FINAL_* goes to 0 with it).
    new_bgt_sale_avg_qty = new_bgt_sale_avg_val / asp if asp > 0 else 0.0
    row_days = _days_for_row(r, m_days)
    disp_v = r.get('disp_value') or 0
    sale_str_q = 0.0 if (new_bgt_sale_avg_qty > 0 or rxl_v <= 0) else (
        (disp_v / m_str_q_div if disp_v > 0 else 0.0) * row_days
    )
    sale_str_v = sale_str_q * asp
    with_str_q = max(sale_str_q, wo_str_q)
    with_str_v = max(wo_str_v, sale_str_v)

    # ── newInitSaleV ────────────────────────────────────────────────
    new_init_sale_v = new_bgt_sale_avg_val if new_bgt_sale_avg_val > 0 else sale_str_v
    new_init_sale_q = new_init_sale_v / asp if asp > 0 else 0.0

    rev1 = rev_lysp_qty_for_row(r)
    # AKS: BGT Sale Avg, INTIAL SALE, Retail / WO STR / With STR Final are x LISTING;
    # MSSQL (no .listing) x 1.
    _bgt_lst = _lst(r) if _lst else 1

    return (
        # ── base identity cols ────────────────────────────────────────────────
        fy_clean,
        r.get('FY_MONTH'),
        r.get('ST_CD'),
        _to_s(r.get('ST_NM')),
        r.get('st_op_date') or None,
        r.get('MAJ_CAT'),
        _to_s(r.get('seg')),
        _to_s(r.get('div_cat')),
        _to_s(r.get('sub_div')),
        _to_s(r.get('ssn')),
        _to_d(asp),
        _to_s(r.get('MONTH_NAME')),
        _to_s(_month_year_str(r)),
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
        # ── RXL / MIN LYSP ────────────────────────────────────────────────────
        # Month Ref Config gating: blank MIN RXL GR% / MIN LYSP columns when their
        # per-month flag is OFF (mirrors the BASE bN_on gating above). Plan Qty
        # already excludes these via plan_qty_for_row.
        _to_d(r.get('rxl_value')),
        _to_d(r.get('lysp_rxl_value')),
        _to_d(helpers['min_rxl_gr_qty_for_row'](r) if _flags.get('min_rxl', True) else None),
        _to_d(_nn(rev2 * (row_lysp_pct / 100)) if _flags.get('min_lysp', True) else None),
        _to_d(_nn(rev2 * (row_lysp_pct / 100) * asp) if _flags.get('min_lysp', True) else None),
        # ── Sale-Q per base ───────────────────────────────────────────────────
        _to_d(helpers['sale_q_for_row'](r, 1) if b1_on else None),
        _to_d(helpers['sale_q_for_row'](r, 2) if b2_on else None),
        _to_d(helpers['sale_q_for_row'](r, 3) if b3_on else None),
        _to_d(helpers['sale_q_for_row'](r, 4) if b4_on else None),
        # ── Plan ──────────────────────────────────────────────────────────────
        _to_d(plan_qty),
        _to_d(plan_qty * asp),                         # PLAN_VAL (0 when ASP = 0)
        _to_d(avg_mix_val),                            # AVG_MIX_VAL
        _to_d(avg_mix_cnt_pct),                        # AVG_MIX_CNT_PCT
        _to_d(disp_v),                                 # DISP_VALUE
        # ── BGT / STR / INTIAL ────────────────────────────────────────────────
        _to_d(new_bgt_sale_avg_qty * _bgt_lst),        # BGT_SALE_AVG_QTY (x LISTING on AKS)
        _to_d(new_bgt_sale_avg_val * _bgt_lst
              if new_bgt_sale_avg_val * _bgt_lst > 0 else None),  # BGT_SALE_AVG_VAL
        _to_d(sale_str_q),                             # SALE_WITH_STR_Q
        _to_d(sale_str_v),                             # SALE_WITH_STR_V
        # INTIAL / Retail / WO STR / With STR are x LISTING on AKS (x 1 elsewhere)
        _to_d(new_init_sale_q * _bgt_lst),             # INTIAL_SALE_Q
        _to_d(new_init_sale_v * _bgt_lst),             # INTIAL_SALE_V
        # ── Finals ────────────────────────────────────────────────────────────
        _to_d(final_ret_v * _bgt_lst),                 # RETAIL_FINAL_V
        _to_d(final_ret_q * _bgt_lst),                 # RETAIL_FINAL_Q
        _to_d(wo_str_v * _bgt_lst),                    # WO_STR_FINAL_V
        _to_d(wo_str_q * _bgt_lst),                    # WO_STR_FINAL_Q
        _to_d(with_str_q * _bgt_lst),                  # WITH_STR_FINAL_Q
        _to_d(with_str_v * _bgt_lst),                  # WITH_STR_FINAL_V
        # ── AREA / PSF ────────────────────────────────────────────────────────
        *_area_psf(r, disp_v, with_str_v * _bgt_lst),
    )


# ── Routes ────────────────────────────────────────────────────────────────────

@router.post('/month-plan-save-rows')
def month_plan_save_rows(req: SaveRowsRequest):
    """
    Fast-path save: accept pre-fetched rows (from NDJSON stream body),
    compute all formula maps, bulk insert to MONTH_PLAN_RESULT, write save log.
    Port of JS /month-plan-save-rows (lines 1619–2077).
    """
    t0 = __import__('time').monotonic()

    if not req.fy or not req.months or not req.rows:
        raise HTTPException(400, 'fy, months and rows required')

    fy_clean     = str(req.fy).replace("'", '')
    plan_months  = [int(m) for m in req.months]
    saved_by     = req.saved_by or 'system'
    session_id   = req.session_id or None
    gen_start_dt = None
    if req.gen_start:
        try:
            from datetime import datetime as _dt
            gen_start_dt = _dt.fromisoformat(req.gen_start.replace('Z', '+00:00'))
        except Exception:
            gen_start_dt = None
    m_lakh       = float(req.lakh_factor or 100000)
    m_spec_stores = list(req.bgt_special_stores or ['HO25'])
    m_spec_divs   = list(req.bgt_special_divs   or ['KIDS'])
    m_days        = int(req.monthly_days or 30)
    m_str_q_div   = float(req.str_q_div or 120)
    min_lysp_yms_map = {int(yr): {int(m): dict(s) for m, s in months.items()}
                        for yr, months in (req.min_lysp_by_year_month_season or {}).items()}
    min_lysp_fallback   = float(
        req.min_lysp_default_pct if req.min_lysp_default_pct is not None
        else (req.min_lysp_pct if req.min_lysp_pct is not None else 80))   # 0 is valid

    b1e = _norm_entries(req.b1_entries)
    b2e = _norm_entries(req.b2_entries)
    b3e = _norm_entries(req.b3_entries)
    b4e = _norm_entries(req.b4_entries)

    rows = req.rows
    logger.info(f'[month-plan-save-rows] fy={fy_clean} months={plan_months} rows={len(rows)} sid={session_id}')

    # ── JS computation ────────────────────────────────────────────────────────
    _fy_yr_save = int(str(req.fy).split('-')[0]) if req.fy and '-' in str(req.fy) else 0
    cap_yms_map, cap_fallback, base_yms_maps, base_fallbacks = _build_cap_base_maps(req)
    min_rxl_yms_map, min_rxl_fallback = _build_min_rxl_map(req)
    ref_flags_fn = _make_ref_flags_fn(load_ref_active_flags(req.fy))
    (helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
     m_y_map, m_bgt_map, m_store_bgt_val_sum,
     m_store_bgt_sale_avg_sum) = _compute_maps(
        rows, b1e, b2e, b3e, b4e, min_lysp_yms_map, min_lysp_fallback,
        m_lakh, m_spec_stores, m_spec_divs, m_days, fy_yr=_fy_yr_save,
        cap_yms_map=cap_yms_map, cap_fallback=cap_fallback,
        base_yms_maps=base_yms_maps, base_fallbacks=base_fallbacks, ref_flags_fn=ref_flags_fn,
        min_rxl_yms_map=min_rxl_yms_map, min_rxl_fallback=min_rxl_fallback)
    compute_ms = ((__import__('time').monotonic() - t0) * 1000)
    logger.info(f'[month-plan-save-rows] JS computation done: {compute_ms:.0f}ms')

    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.fast_executemany = True  # TDS batch mode — 10-50× faster bulk inserts

        # ── DELETE existing rows for this session+FY+months (idempotent retry) ─
        months_csv = ','.join(str(m) for m in plan_months)
        cur.execute(
            f"DELETE FROM dbo.MONTH_PLAN_RESULT "
            f"WHERE FY = ? AND FY_MONTH IN ({months_csv}) AND SESSION_ID = ?",
            (fy_clean, session_id or ''))

        # ── Bulk insert in batches ────────────────────────────────────────────
        for b_start in range(0, len(rows), BATCH):
            batch = rows[b_start: b_start + BATCH]
            params = []
            for r in batch:
                data = _build_data_tuple(
                    r, fy_clean, b1e, b2e, b3e, b4e, min_lysp_yms_map, min_lysp_fallback,
                    m_lakh, m_str_q_div, m_days,
                    helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
                    m_bgt_map, m_store_bgt_val_sum,
                    m_store_bgt_sale_avg_sum, fy_yr=_fy_yr_save, ref_flags_fn=ref_flags_fn)
                params.append(data + (saved_by, session_id))
            cur.executemany(_INSERT_RESULT, params)
        conn.commit()
        insert_ms = (__import__('time').monotonic() - t0) * 1000
        logger.info(f'[month-plan-save-rows] TVP insert done: {insert_ms:.0f}ms rows={len(rows)}')

        # ── Write save log ────────────────────────────────────────────────────
        duration_ms = int((__import__('time').monotonic() - t0) * 1000)
        session_months = ','.join(str(m) for m in (req.all_months or plan_months))
        algo_params = json.dumps({
            'min_lysp_pct':       min_lysp_fallback,
            'cap_pct':            req.cap_pct,
            'str_q_div':          req.str_q_div,
            'bgt_special_stores': req.bgt_special_stores,
            'bgt_special_divs':   req.bgt_special_divs,
            'b1_entries':         [{'fy': e['fy'], 'months': e['months']} for e in b1e],
            'b2_entries':         [{'fy': e['fy'], 'months': e['months']} for e in b2e],
            'b3_entries':         [{'fy': e['fy'], 'months': e['months']} for e in b3e],
            'b4_entries':         [{'fy': e['fy'], 'months': e['months']} for e in b4e],
        })
        # ── Save log (non-fatal — concurrent saves share session_id) ─────────────
        try:
            if session_id:
                cur.execute("""
                    IF EXISTS (SELECT 1 FROM dbo.MONTH_PLAN_SAVE_LOG WHERE SESSION_ID = ?)
                      UPDATE dbo.MONTH_PLAN_SAVE_LOG
                      SET ROW_COUNT        = ROW_COUNT + ?,
                          DURATION_MS      = DURATION_MS + ?,
                          ALGO_PARAMS_JSON = ?,
                          GEN_START        = COALESCE(GEN_START, ?)
                      WHERE SESSION_ID = ?
                    ELSE
                      INSERT INTO dbo.MONTH_PLAN_SAVE_LOG
                        (SESSION_ID,FY,MONTHS,FILTER_JSON,ROW_COUNT,DURATION_MS,
                         SAVED_BY,B1_MONTHS,B2_MONTHS,B3_MONTHS,B4_MONTHS,ALGO_PARAMS_JSON,GEN_START)
                      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
                """,
                    (session_id, len(rows), duration_ms, algo_params, gen_start_dt, session_id,
                     session_id, fy_clean, session_months, '{}', len(rows), duration_ms,
                     saved_by,
                     _to_months_str(req.b1_months), _to_months_str(req.b2_months),
                     _to_months_str(req.b3_months), _to_months_str(req.b4_months),
                     algo_params, gen_start_dt))
            else:
                cur.execute("""
                    INSERT INTO dbo.MONTH_PLAN_SAVE_LOG
                      (FY,MONTHS,FILTER_JSON,ROW_COUNT,DURATION_MS,
                       SAVED_BY,B1_MONTHS,B2_MONTHS,B3_MONTHS,B4_MONTHS,ALGO_PARAMS_JSON,GEN_START)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
                """,
                    (fy_clean, session_months, '{}', len(rows), duration_ms,
                     saved_by,
                     _to_months_str(req.b1_months), _to_months_str(req.b2_months),
                     _to_months_str(req.b3_months), _to_months_str(req.b4_months),
                     algo_params, gen_start_dt))
            conn.commit()
        except Exception as log_err:
            logger.warning(f'[month-plan-save-rows] save log failed (non-fatal): {log_err}')
            try:
                conn.rollback()
            except Exception:
                pass

    finally:
        conn.close()

    duration_ms = int((__import__('time').monotonic() - t0) * 1000)
    logger.info(f'[month-plan-save-rows] {len(rows)} rows saved in {duration_ms}ms by {saved_by}')
    return {'rows_saved': len(rows), 'duration_ms': duration_ms}


@router.post('/month-plan-stage')
def month_plan_stage(req: StageRequest):
    """
    Pre-compute plan rows and insert into MONTH_PLAN_RESULT_STAGE under a unique STAGE_ID.
    Concurrency: max MAX_STAGING=3 concurrent requests; 503 if exceeded.
    Port of JS /month-plan-stage (lines 2080–2431).
    """
    acquired = _stage_sem.acquire(blocking=False)
    if not acquired:
        return JSONResponse(
            status_code=503,
            content={'error': 'Server busy. Retry in 5s.', 'retry_after_ms': 5000})

    import random
    import string
    t0 = __import__('time').monotonic()

    try:
        if not req.fy or not req.months or not req.rows:
            raise HTTPException(400, 'fy, months and rows required')

        fy_clean      = str(req.fy).replace("'", '')
        plan_months   = [int(m) for m in req.months]
        m_lakh        = float(req.lakh_factor or 100000)
        m_spec_stores = list(req.bgt_special_stores or ['HO25'])
        m_spec_divs   = list(req.bgt_special_divs   or ['KIDS'])
        m_days        = int(req.monthly_days or 30)
        m_str_q_div   = float(req.str_q_div or 120)
        min_lysp_yms_map = {int(yr): {int(m): dict(s) for m, s in months.items()}
                        for yr, months in (req.min_lysp_by_year_month_season or {}).items()}
        min_lysp_fallback   = float(
            req.min_lysp_default_pct if req.min_lysp_default_pct is not None
            else (req.min_lysp_pct if req.min_lysp_pct is not None else 80))   # 0 is valid

        b1e = _norm_entries(req.b1_entries)
        b2e = _norm_entries(req.b2_entries)
        b3e = _norm_entries(req.b3_entries)
        b4e = _norm_entries(req.b4_entries)

        # stage_id mirrors JS: `${Date.now()}-${Math.random().toString(36).slice(2,8)}`
        rand_suffix = ''.join(random.choices(string.digits + string.ascii_lowercase, k=6))
        stage_id = f"{int(__import__('time').time() * 1000)}-{rand_suffix}"

        rows = req.rows
        logger.info(f'[month-plan-stage] fy={fy_clean} months={plan_months} rows={len(rows)} stage_id={stage_id}')

        # ── JS computation (identical to save-rows) ───────────────────────────
        _fy_yr_stage = int(str(req.fy).split('-')[0]) if req.fy and '-' in str(req.fy) else 0
        cap_yms_map, cap_fallback, base_yms_maps, base_fallbacks = _build_cap_base_maps(req)
        min_rxl_yms_map, min_rxl_fallback = _build_min_rxl_map(req)
        ref_flags_fn = _make_ref_flags_fn(load_ref_active_flags(req.fy))
        (helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
         m_y_map, m_bgt_map, m_store_bgt_val_sum,
         m_store_bgt_sale_avg_sum) = _compute_maps(
            rows, b1e, b2e, b3e, b4e, min_lysp_yms_map, min_lysp_fallback,
            m_lakh, m_spec_stores, m_spec_divs, m_days, fy_yr=_fy_yr_stage,
            cap_yms_map=cap_yms_map, cap_fallback=cap_fallback,
            base_yms_maps=base_yms_maps, base_fallbacks=base_fallbacks, ref_flags_fn=ref_flags_fn,
            min_rxl_yms_map=min_rxl_yms_map, min_rxl_fallback=min_rxl_fallback)
        compute_ms = (__import__('time').monotonic() - t0) * 1000
        logger.info(f'[month-plan-stage] JS computation done: {compute_ms:.0f}ms stage_id={stage_id}')

        conn = get_connection()
        try:
            cur = conn.cursor()
            cur.fast_executemany = True  # TDS batch mode — 10-50× faster bulk inserts

            # ── DELETE prior staging for this stage_id (idempotent) ──────────
            cur.execute(
                'DELETE FROM dbo.MONTH_PLAN_RESULT_STAGE WHERE STAGE_ID = ?',
                (stage_id,))

            # ── Bulk insert in batches ────────────────────────────────────────
            for b_start in range(0, len(rows), BATCH):
                batch = rows[b_start: b_start + BATCH]
                params = []
                for r in batch:
                    data = _build_data_tuple(
                        r, fy_clean, b1e, b2e, b3e, b4e, min_lysp_yms_map, min_lysp_fallback,
                        m_lakh, m_str_q_div, m_days,
                        helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
                        m_bgt_map, m_store_bgt_val_sum,
                        m_init_sale_v_map, m_store_init_sale_v_sum,
                        m_store_bgt_sale_avg_sum, fy_yr=_fy_yr_stage, ref_flags_fn=ref_flags_fn)
                    params.append((stage_id,) + data)
                cur.executemany(_INSERT_STAGE, params)
            conn.commit()

        finally:
            conn.close()

        duration_ms = int((__import__('time').monotonic() - t0) * 1000)
        logger.info(f'[month-plan-stage] {len(rows)} rows staged in {duration_ms}ms stage_id={stage_id}')
        return {'stage_id': stage_id, 'rows_staged': len(rows), 'duration_ms': duration_ms}

    finally:
        _stage_sem.release()


# ── DB-to-DB staging (no rows sent over HTTP) ──────────────────────────────────
# Copies MONTH_PLAN_RESULT → MONTH_PLAN_RESULT_STAGE via a single INSERT-SELECT.
# Called by the frontend instead of /compute/month-plan-stage to avoid sending
# 255 k rows in the POST body.  Pure SQL, completes in < 10 s for any row count.
# ═══════════════════════════════════════════════════════════════════════════════

class StageFromDbRequest(BaseModel):
    stage_id: str
    session_id: str = ''
    fy: str
    months: List[int]

@router.post('/month-plan-stage-from-db')
def month_plan_stage_from_db(body: StageFromDbRequest):
    t0 = __import__('time').monotonic()
    stage_id   = body.stage_id
    fy_clean   = str(body.fy).replace("'", '')
    months     = body.months
    months_csv = ','.join(str(m) for m in months)

    conn = get_connection()
    try:
        cur = conn.cursor()

        # Idempotent: remove any prior staging for this stage_id
        cur.execute('DELETE FROM dbo.MONTH_PLAN_RESULT_STAGE WHERE STAGE_ID = ?', (stage_id,))

        # MONTH_PLAN_RESULT may have rows from multiple sessions (concurrent saves).
        # Pick only the most recent SESSION_ID to avoid PK duplicates in STAGE.
        cur.execute(
            f"SELECT TOP 1 SESSION_ID FROM dbo.MONTH_PLAN_RESULT "
            f"WHERE FY = ? AND FY_MONTH IN ({months_csv}) "
            f"ORDER BY SAVED_AT DESC",
            (fy_clean,))
        row = cur.fetchone()
        if not row:
            conn.close()
            elapsed = int((__import__('time').monotonic() - t0) * 1000)
            return {'stage_id': stage_id, 'rows_staged': 0, 'duration_ms': elapsed,
                    'warning': 'No data in MONTH_PLAN_RESULT — nothing staged'}
        latest_session = row[0]

        # Single INSERT-SELECT filtered to latest session — runs entirely in SQL Server
        cur.execute(
            f"INSERT INTO dbo.MONTH_PLAN_RESULT_STAGE (STAGE_ID,{_DATA_COLS}) "
            f"SELECT ?,{_DATA_COLS} FROM dbo.MONTH_PLAN_RESULT "
            f"WHERE FY = ? AND FY_MONTH IN ({months_csv}) AND SESSION_ID = ?",
            (stage_id, fy_clean, latest_session))

        cur.execute('SELECT @@ROWCOUNT')
        rows_staged = cur.fetchone()[0]
        conn.commit()
    finally:
        conn.close()

    elapsed = int((__import__('time').monotonic() - t0) * 1000)
    logger.info(f'[month-plan-stage-from-db] rows={rows_staged} elapsed={elapsed}ms stage_id={stage_id}')
    return {'stage_id': stage_id, 'rows_staged': rows_staged, 'duration_ms': elapsed}
