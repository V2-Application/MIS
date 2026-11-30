"""
Month Plan Export Rows route — Gap fill
  POST /compute/month-plan-export-rows → compute from body rows + return xlsx binary

Port of planning-service/src/routes/saleplan.js:
  month-plan-export-rows (lines 2586–2917)

Identical algorithm to month-plan-export but accepts pre-fetched body rows
instead of querying SQL.  Single-month key functions (no FY_MONTH prefix).
Excel format: xlsx (openpyxl) — xlsb not available in Python.
"""
import calendar
import logging
import math
import time
from datetime import date as dt_date
from decimal import Decimal
from io import BytesIO
from typing import Any, Dict, List, Optional

import openpyxl
from fastapi import APIRouter, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel

from ..db import get_connection, load_ref_active_flags
from ..utils.plan_formulas import rev_lysp_qty_for_row, create_plan_helpers, stat_min_lysp_pct, seg_cap_pct, seg_pct

logger = logging.getLogger(__name__)
router = APIRouter()

# Month Ref Config default when a plan month has no config row → all terms active.
_ALL_FLAGS_ON = {'b1': True, 'b2': True, 'b3': True, 'b4': True, 'min_rxl': True, 'min_lysp': True}


def _make_ref_flags_fn(ref_active):
    def _fn(r):
        return ref_active.get(int(r.get('FY_MONTH') or 0), _ALL_FLAGS_ON)
    return _fn

_MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']


# ── Request model ──────────────────────────────────────────────────────────────

class BEntry(BaseModel):
    fy: str
    months: List[int]


class ExportRowsRequest(BaseModel):
    fy: str
    months: List[int]
    rows: Optional[List[Dict[str, Any]]] = None  # if None, backend re-queries from DB
    b1_entries: Optional[List[BEntry]] = []
    b2_entries: Optional[List[BEntry]] = []
    b3_entries: Optional[List[BEntry]] = []
    b4_entries: Optional[List[BEntry]] = []
    # filter fields — needed when rows is None (server-side DB fetch)
    st_cds:    Optional[List[str]] = []
    maj_cats:  Optional[List[str]] = []
    segs:      Optional[List[str]] = []
    divs:      Optional[List[str]] = []
    sub_divs:  Optional[List[str]] = []
    hide_no_history: Optional[bool] = False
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


# ── Helpers ────────────────────────────────────────────────────────────────────

def _norm_entries(entries):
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


def _days_for_row(r, default=30):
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


def _month_year_str_first(rows):
    """Get 'Mon-YYYY' from the first row that has MONTH_DATE."""
    for r in rows:
        md = r.get('MONTH_DATE')
        if not md:
            continue
        if hasattr(md, 'year'):
            return f"{_MONTH_NAMES[md.month - 1]}-{md.year}"
        try:
            d = dt_date.fromisoformat(str(md)[:10])
            return f"{_MONTH_NAMES[d.month - 1]}-{d.year}"
        except Exception:
            pass
    return ''


def _to_d(v):
    if v is None:
        return None
    try:
        f = float(v)
        return None if not math.isfinite(f) else f
    except (TypeError, ValueError):
        return None


def _to_cell(v):
    """Port of JS toCell: null/undefined/non-finite → 0."""
    if v is None:
        return 0
    try:
        f = float(v)
        return 0 if not math.isfinite(f) else f
    except (TypeError, ValueError):
        return 0 if v is None else v


# ── Single-month formula maps (no FY_MONTH prefix) ────────────────────────────

def _compute_sm_maps(rows, b1e, b2e, b3e, b4e, min_lysp_yms_map, min_lysp_fallback,
                     m_lakh, m_spec_stores, m_spec_divs, m_days,
                     cap_yms_map=None, cap_fallback=200.0,
                     base_yms_maps=None, base_fallbacks=None, ref_flags_fn=None,
                     min_rxl_yms_map=None, min_rxl_fallback=100.0):
    """
    Single-month key variant of compute_maps — no FY_MONTH prefix on keys.
    Used by month-plan-export-rows (port of inline computation at lines 2636–2746).
    """
    cap_yms_map     = cap_yms_map or {}
    base_yms_maps   = base_yms_maps or {}
    base_fallbacks  = base_fallbacks or {1: 100.0, 2: 100.0, 3: 100.0, 4: 100.0}
    min_rxl_yms_map = min_rxl_yms_map or {}
    # ── rgMap: key = REF_GRP_OLD|MAJ_CAT ──────────────────────────────────────
    rg_acc = {}
    for r in rows:
        if not r.get('REF_GRP_OLD') or r.get('store_status') != 'OLD':
            continue
        key = f"{r['REF_GRP_OLD']}|{r.get('MAJ_CAT')}"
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

    rg_map = {k: {f: (acc['s'] / acc['n'] if acc['n'] else None) for f, acc in v.items()}
              for k, v in rg_acc.items()}

    # ── mCatLyspV / mCatRevLyspQ: key = MAJ_CAT ───────────────────────────────
    m_cat_lysp_v: Dict[str, float] = {}
    m_cat_rev_lysp_q: Dict[str, float] = {}
    for r in rows:
        key = r.get('MAJ_CAT')
        m_cat_lysp_v[key] = m_cat_lysp_v.get(key, 0.0) + (r.get('LYSP_SALE_V') or 0)
        m_cat_rev_lysp_q[key] = m_cat_rev_lysp_q.get(key, 0.0) + rev_lysp_qty_for_row(r)

    def _row_yr_ord_ssn(r):
        fy_str = str(r.get('FY') or r.get('fy') or '')
        fy_yr = int(fy_str.split('-')[0]) if '-' in fy_str else (int(fy_str) if fy_str.strip().isdigit() else 0)
        cal_m = int(r.get('FY_MONTH') or r.get('fy_month') or 0)
        fy_ord = (cal_m - 3) if cal_m >= 4 else (cal_m + 9)  # calendar month → FY ordinal (Apr=1)
        return fy_yr, fy_ord, (r.get('SSN') or r.get('ssn') or '')

    def _lysp_pct_fn(r):
        fy_yr, fy_ord, ssn = _row_yr_ord_ssn(r)
        return stat_min_lysp_pct(r, seg_pct(min_lysp_yms_map, min_lysp_fallback, fy_yr, fy_ord, ssn, r.get('seg') or r.get('SEG')))

    def _cap_pct_fn(r):
        fy_yr, fy_ord, ssn = _row_yr_ord_ssn(r)
        return seg_cap_pct(cap_yms_map, cap_fallback, fy_yr, fy_ord, ssn, r.get('seg') or r.get('SEG'))

    def _base_pct_fn(r, b_idx):
        fy_yr, fy_ord, ssn = _row_yr_ord_ssn(r)
        return seg_pct(base_yms_maps.get(b_idx, {}), base_fallbacks.get(b_idx, 100.0), fy_yr, fy_ord, ssn, r.get('seg') or r.get('SEG'))

    def _min_rxl_pct_fn(r):
        fy_yr, fy_ord, ssn = _row_yr_ord_ssn(r)
        return seg_pct(min_rxl_yms_map, min_rxl_fallback, fy_yr, fy_ord, ssn, r.get('seg') or r.get('SEG'))

    helpers = create_plan_helpers(
        rg_map, m_cat_lysp_v, m_cat_rev_lysp_q,
        b1e, b2e, b3e, b4e,
        _lysp_pct_fn,
        rg_key_fn=lambda r: f"{r.get('REF_GRP_NEW')}|{r.get('MAJ_CAT')}",
        cat_key_fn=lambda r: r.get('MAJ_CAT'),
        cap_pct_fn=_cap_pct_fn, base_pct_fn=_base_pct_fn, ref_flags_fn=ref_flags_fn,
        min_rxl_pct_fn=_min_rxl_pct_fn, rows=rows,
    )
    plan_qty_fn  = helpers['plan_qty_for_row']
    rev_lysp2_fn = helpers['rev_lysp_qty2_for_row']

    # ── mPlanValMap: key = ST_CD|MAJ_CAT ──────────────────────────────────────
    m_plan_val: Dict[str, Dict] = {}
    for r in rows:
        key = f"{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
        plan_qty = plan_qty_fn(r)
        asp = r.get('asp') or 0
        m_plan_val[key] = {'planQty': plan_qty, 'planVal': plan_qty * asp if asp > 0 else 0}

    # ── mXAcc / mXMap: key = REF_GRP_OLD/NEW|MAJ_CAT ─────────────────────────
    m_x_acc: Dict[str, Dict] = {}
    for r in rows:
        if not r.get('REF_GRP_OLD'):
            continue
        pv = (m_plan_val.get(f"{r.get('ST_CD')}|{r.get('MAJ_CAT')}") or {}).get('planVal', 0)
        if pv <= 0:
            continue
        k = f"{r.get('REF_GRP_OLD')}|{r.get('MAJ_CAT')}"
        if k not in m_x_acc:
            m_x_acc[k] = {'sum': 0.0, 'n': 0}
        m_x_acc[k]['sum'] += pv
        m_x_acc[k]['n'] += 1

    m_x_map: Dict[str, float] = {}
    for r in rows:
        a = m_x_acc.get(f"{r.get('REF_GRP_NEW')}|{r.get('MAJ_CAT')}")
        m_x_map[f"{r.get('ST_CD')}|{r.get('MAJ_CAT')}"] = (
            a['sum'] / a['n'] if (a and a['n'] > 0) else 0)

    m_store_sum_x: Dict[str, float] = {}
    for r in rows:
        x = m_x_map.get(f"{r.get('ST_CD')}|{r.get('MAJ_CAT')}", 0)
        m_store_sum_x[r.get('ST_CD')] = m_store_sum_x.get(r.get('ST_CD'), 0.0) + x

    m_y_map: Dict[str, float] = {}
    for r in rows:
        key = f"{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
        if not r.get('REF_GRP_NEW'):
            m_y_map[key] = 0.0
            continue
        x = m_x_map.get(key, 0)
        sum_x = m_store_sum_x.get(r.get('ST_CD'), 0)
        m_y_map[key] = x / sum_x if sum_x > 0 else 0.0

    # ── mBgtMap: key = ST_CD|MAJ_CAT ──────────────────────────────────────────
    m_bgt_map: Dict[str, float] = {}
    for r in rows:
        key = f"{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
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
        fy_ord = (cal_m - 3) if cal_m >= 4 else (cal_m + 9)  # calendar month → FY ordinal (Apr=1)
        ssn = r.get('SSN') or r.get('ssn') or ''
        row_lysp_pct = stat_min_lysp_pct(r, seg_pct(min_lysp_yms_map, min_lysp_fallback, fy_year, fy_ord, ssn, r.get('seg') or r.get('SEG')))
        min_lysp_qty = rev_lysp2_fn(r) * (row_lysp_pct / 100)
        if r.get('store_status') == 'UPC':
            raw_bgt = bgt_calc
        else:
            cand = bgt_calc if (r.get('store_status') == 'NEW' or is_spec) else 0
            raw_bgt = max(min_lysp_qty, cand, 0)
        m_bgt_map[key] = max(raw_bgt, plan_qty)

    # ── mStoreBgtValSum: key = ST_CD ───────────────────────────────────────────
    m_store_bgt_val_sum: Dict[str, float] = {}
    for r in rows:
        key = f"{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
        bgt = m_bgt_map.get(key, 0)
        asp = r.get('asp') or 0
        st = r.get('ST_CD')
        m_store_bgt_val_sum[st] = m_store_bgt_val_sum.get(st, 0.0) + (bgt * asp if asp > 0 else 0)

    return helpers, m_plan_val, m_y_map, m_bgt_map, m_store_bgt_val_sum


def _derived(r, helpers, m_bgt_map, m_store_bgt_val_sum, m_lakh, min_lysp_yms_map, min_lysp_fallback, m_str_q_div, m_days):
    """Per-row derived values for export (port of JS mDerived)."""
    key = f"{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
    asp  = r.get('asp') or 0
    rxl_v = r.get('rxl_value') or 0
    bgt  = m_bgt_map.get(key, 0)
    bgt_v = bgt * asp if asp > 0 else 0
    store_bgt_v_sum = m_store_bgt_val_sum.get(r.get('ST_CD'), 0)
    row_days = _days_for_row(r, m_days)
    disp_v = r.get('disp_value') or 0
    # Excel: SALE_WITH_STR_Q = IF(BGT_SALE_AVG_QTY > 0, 0, 1) x (DISP_QTY / div x days),
    # and 0 whenever BGT_RXL is 0. This path emits `bgt` as its BGT Sale Avg Qty cell,
    # so `bgt` is the budget-qty gate here.
    sale_str_q = (0.0 if (bgt > 0 or rxl_v <= 0)
                  else (disp_v / m_str_q_div if disp_v > 0 else 0) * row_days)
    if store_bgt_v_sum == 0:
        final_ret_v = 0.0
    else:
        final_ret_v = max(rxl_v, store_bgt_v_sum / m_lakh, 0) * (bgt_v / store_bgt_v_sum) * m_lakh
    final_ret_q = final_ret_v / asp if asp > 0 else 0.0
    rev2 = helpers['rev_lysp_qty2_for_row'](r)
    fy_str_d = str(r.get('FY') or r.get('fy') or '')
    fy_year_d = int(fy_str_d.split('-')[0]) if '-' in fy_str_d else (int(fy_str_d) if fy_str_d.strip().isdigit() else 0)
    cal_m_d = int(r.get('FY_MONTH') or r.get('fy_month') or 0)
    fy_ord_d = (cal_m_d - 3) if cal_m_d >= 4 else (cal_m_d + 9)  # calendar month → FY ordinal (Apr=1)
    ssn = r.get('SSN') or r.get('ssn') or ''
    row_lysp_pct = stat_min_lysp_pct(r, seg_pct(min_lysp_yms_map, min_lysp_fallback, fy_year_d, fy_ord_d, ssn, r.get('seg') or r.get('SEG')))
    min_lys_v = rev2 * (row_lysp_pct / 100) * asp
    wo_str_v = 0.0 if rxl_v <= 0 else max(final_ret_v, min_lys_v)
    wo_str_q = wo_str_v / asp if asp > 0 else 0.0
    sale_str_v = sale_str_q * asp
    with_str_q = max(sale_str_q, wo_str_q)
    with_str_v = max(wo_str_v, sale_str_v)
    return {
        'bgt': bgt, 'bgt_val': bgt_v,
        'sale_str_q': sale_str_q, 'sale_str_v': sale_str_v,
        'final_ret_v': final_ret_v, 'final_ret_q': final_ret_q,
        'wo_str_v': wo_str_v, 'wo_str_q': wo_str_q,
        'with_str_q': with_str_q, 'with_str_v': with_str_v,
    }


# ── Server-side DB fetch (avoids sending 100-200 MB JSON from browser) ─────────

def _fetch_rows_from_db(req: ExportRowsRequest) -> List[Dict[str, Any]]:
    """
    Re-query source data from DB using the same SQL as month-plan-agg.
    Called when req.rows is None — frontend sends only parameters, not the rows.
    """
    from .month_plan import _build_filters as _mp_bf, _mk_cond as _mp_mk

    f = _mp_bf(req)
    fy_clean       = f['fy_clean']
    plan_months    = f['plan_months']
    b1e, b2e, b3e, b4e = f['b1e'], f['b2e'], f['b3e'], f['b4e']
    has_base       = f['has_base']
    month_in_filt  = f['month_in_filt']
    fy_in          = f['fy_in']
    pm_filter      = f['pm_filter']
    st_filt        = f['st_filt']
    st_filt_sm     = f['st_filt_sm']
    cat_filt       = f['cat_filt']
    cat_filt_loc   = f['cat_filt_loc']
    seg_filt, div_filt, sub_filt = f['seg_filt'], f['div_filt'], f['sub_filt']

    def _mk(ents, col):
        return _mp_mk(ents, col)

    bases_stmt = f"""
        SELECT ST_CD, MAJ_CAT,
          {_mk(b1e,'LYSP_SALE_Q')} AS b1_lysp_qty, {_mk(b1e,'LYSP_SALE_V')} AS b1_lysp_val,
          {_mk(b1e,'LYSP_GM_VAL')} AS b1_lysp_gm,  {_mk(b1e,'ACT_SALE_Q')}  AS b1_act_qty,
          {_mk(b1e,'ACT_SALE_V')}  AS b1_act_val,  {_mk(b1e,'ACT_GM_VAL')}  AS b1_act_gm,
          {_mk(b2e,'LYSP_SALE_Q')} AS b2_lysp_qty, {_mk(b2e,'LYSP_SALE_V')} AS b2_lysp_val,
          {_mk(b2e,'LYSP_GM_VAL')} AS b2_lysp_gm,  {_mk(b2e,'ACT_SALE_Q')}  AS b2_act_qty,
          {_mk(b2e,'ACT_SALE_V')}  AS b2_act_val,  {_mk(b2e,'ACT_GM_VAL')}  AS b2_act_gm,
          {_mk(b3e,'LYSP_SALE_Q')} AS b3_lysp_qty, {_mk(b3e,'LYSP_SALE_V')} AS b3_lysp_val,
          {_mk(b3e,'LYSP_GM_VAL')} AS b3_lysp_gm,  {_mk(b3e,'ACT_SALE_Q')}  AS b3_act_qty,
          {_mk(b3e,'ACT_SALE_V')}  AS b3_act_val,  {_mk(b3e,'ACT_GM_VAL')}  AS b3_act_gm,
          {_mk(b4e,'LYSP_SALE_Q')} AS b4_lysp_qty, {_mk(b4e,'LYSP_SALE_V')} AS b4_lysp_val,
          {_mk(b4e,'LYSP_GM_VAL')} AS b4_lysp_gm,  {_mk(b4e,'ACT_SALE_Q')}  AS b4_act_qty,
          {_mk(b4e,'ACT_SALE_V')}  AS b4_act_val,  {_mk(b4e,'ACT_GM_VAL')}  AS b4_act_gm
        INTO #bases
        FROM #mfb GROUP BY ST_CD, MAJ_CAT;
        CREATE CLUSTERED INDEX IX_bases ON #bases (ST_CD, MAJ_CAT);
    """ if has_base else ''

    base_join_cols = (""",
           b.b1_lysp_qty, b.b1_lysp_val, b.b1_lysp_gm, b.b1_act_qty, b.b1_act_val, b.b1_act_gm,
           b.b2_lysp_qty, b.b2_lysp_val, b.b2_lysp_gm, b.b2_act_qty, b.b2_act_val, b.b2_act_gm,
           b.b3_lysp_qty, b.b3_lysp_val, b.b3_lysp_gm, b.b3_act_qty, b.b3_act_val, b.b3_act_gm,
           b.b4_lysp_qty, b.b4_lysp_val, b.b4_lysp_gm, b.b4_act_qty, b.b4_act_val, b.b4_act_gm"""
                     if has_base else '')

    pm_csv = ','.join(str(m) for m in plan_months)

    setup_sql = f"""
        SET NOCOUNT ON;
        DROP TABLE IF EXISTS #mfb; DROP TABLE IF EXISTS #month_meta;
        DROP TABLE IF EXISTS #rxl_plan; DROP TABLE IF EXISTS #smd_plan;
        {'DROP TABLE IF EXISTS #bases;' if has_base else ''}

        SELECT r.FY_YEAR, r.FY_MONTH, r.MONTH_NAME, r.MONTH_DATE, r.ST_CD, r.MAJ_CAT,
               ISNULL(sm.ST_NM,'')             AS ST_NM,
               UPPER(ISNULL(sm.STATUS,'OLD'))  AS store_status,
               ISNULL(sm.REF_STATE,'')          AS state,
               ISNULL(sm.REF_GRP_NEW,'')       AS REF_GRP_NEW,
               ISNULL(sm.REF_GRP_OLD,'')       AS REF_GRP_OLD,
               sm.OP_DATE                      AS st_op_date,
               sm.STATUS                       AS stat,
               r.LYSP_SALE_Q, r.LYSP_SALE_V, r.LYSP_GM_VAL,
               r.ACT_SALE_Q,  r.ACT_SALE_V,  r.ACT_GM_VAL
        INTO #mfb
        FROM dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA r WITH (NOLOCK)
        INNER JOIN dbo.ST_MASTER sm WITH (NOLOCK) ON sm.ST_CD = r.ST_CD
        INNER JOIN (SELECT DISTINCT MAJ_CAT FROM dbo.PRODUCT_MASTER WITH (NOLOCK) {pm_filter}) pm ON pm.MAJ_CAT = r.MAJ_CAT
        WHERE r.FY_YEAR IN ({fy_in}) {month_in_filt} {st_filt} {cat_filt};
        CREATE CLUSTERED INDEX IX_mfb ON #mfb (ST_CD, MAJ_CAT, FY_YEAR, FY_MONTH);

        SELECT DISTINCT FY_MONTH, MONTH_NAME, MONTH_DATE
        INTO #month_meta
        FROM dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA WITH (NOLOCK)
        WHERE FY_YEAR = '{fy_clean}' AND FY_MONTH IN ({pm_csv});
        CREATE CLUSTERED INDEX IX_month_meta ON #month_meta (FY_MONTH);

        SELECT rxl.ST_CD, mm.FY_MONTH, rxl.RXL_VALUE, rxl.LYSP_RXL
        INTO #rxl_plan
        FROM dbo.STORE_RXL rxl WITH (NOLOCK)
        INNER JOIN (
          SELECT FY_MONTH,
            UPPER(LEFT(DATENAME(MONTH, MONTH_DATE), 3)) + '-' + CAST(YEAR(MONTH_DATE) AS VARCHAR(4)) AS myr
          FROM #month_meta
        ) mm ON rxl.MONTH_YEAR = mm.myr;
        CREATE CLUSTERED INDEX IX_rxl_plan ON #rxl_plan (ST_CD, FY_MONTH);

        SELECT smd.ST_CD, smd.MAJCAT, smd.DISP_QTY, smd.DISP_VALUE, mm.FY_MONTH
        INTO #smd_plan
        FROM dbo.STORE_MONTH_DISP smd WITH (NOLOCK)
        INNER JOIN #month_meta mm ON
          smd.MONTH_YEAR = UPPER(LEFT(DATENAME(MONTH, mm.MONTH_DATE), 3)) + '-' + CAST(YEAR(mm.MONTH_DATE) AS VARCHAR(4));
        CREATE CLUSTERED INDEX IX_smd_plan ON #smd_plan (ST_CD, MAJCAT, FY_MONTH);

        {bases_stmt}
    """

    main_sql = f"""
        SET NOCOUNT ON;
        ;WITH
        plan_cats AS (
          SELECT DISTINCT MAJ_CAT
          FROM dbo.PRODUCT_MASTER WITH (NOLOCK)
          WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> '' {seg_filt} {div_filt} {sub_filt} {cat_filt_loc}
        ),
        plan_data AS (
          SELECT
            sm.ST_CD, ISNULL(sm.ST_NM,'') AS ST_NM, pc.MAJ_CAT,
            mm.FY_MONTH, mm.MONTH_NAME, mm.MONTH_DATE,
            UPPER(ISNULL(sm.STATUS,'OLD')) AS store_status,
            ISNULL(sm.REF_STATE,'') AS state,
            ISNULL(sm.REF_GRP_NEW,'') AS REF_GRP_NEW,
            ISNULL(sm.REF_GRP_OLD,'') AS REF_GRP_OLD,
            sm.OP_DATE AS st_op_date, sm.STATUS AS stat,
            sm.APF AS apf,
            mfb.LYSP_SALE_Q, mfb.LYSP_SALE_V, mfb.LYSP_GM_VAL,
            mfb.ACT_SALE_Q,  mfb.ACT_SALE_V,  mfb.ACT_GM_VAL
          FROM dbo.ST_MASTER sm WITH (NOLOCK)
          CROSS JOIN #month_meta mm
          CROSS JOIN plan_cats pc
          LEFT JOIN #mfb mfb
            ON  mfb.ST_CD    = sm.ST_CD
            AND mfb.FY_MONTH = mm.FY_MONTH
            AND mfb.MAJ_CAT  = pc.MAJ_CAT
            AND mfb.FY_YEAR  = '{fy_clean}'
          WHERE 1=1 {st_filt_sm}
        )
        SELECT p.*
               {base_join_cols}
               , prd.SEG AS seg, prd.DIV AS div_cat, prd.SUB_DIV AS sub_div
               , prd.SSN AS ssn, prd.ASP AS asp, prd.DENSITY_7FT AS density_7ft
               , rxl.RXL_VALUE AS rxl_value, rxl.LYSP_RXL AS lysp_rxl_value
               , smd.DISP_QTY AS disp_value
               , smd.DISP_VALUE AS disp_val_money
               , CAST(ISNULL(smd.DISP_QTY, 0) / 120.0 * DAY(EOMONTH(p.MONTH_DATE)) AS DECIMAL(18,4)) AS sale_with_str_q
               , CAST(ISNULL(smd.DISP_QTY, 0) / 120.0 * DAY(EOMONTH(p.MONTH_DATE)) * ISNULL(prd.ASP, 0) AS DECIMAL(18,4)) AS sale_with_str_v
        FROM plan_data p
        {('LEFT JOIN #bases b ON b.ST_CD=p.ST_CD AND b.MAJ_CAT=p.MAJ_CAT') if has_base else ''}
        LEFT JOIN dbo.PRODUCT_MASTER prd ON prd.MAJ_CAT = p.MAJ_CAT
        LEFT JOIN #rxl_plan rxl ON rxl.ST_CD = p.ST_CD AND rxl.FY_MONTH = p.FY_MONTH
        LEFT JOIN #smd_plan smd ON smd.ST_CD = p.ST_CD AND smd.MAJCAT = p.MAJ_CAT AND smd.FY_MONTH = p.FY_MONTH
        ORDER BY p.ST_CD, p.MAJ_CAT, p.FY_MONTH;
    """

    cleanup_sql = f"""
        SET NOCOUNT ON;
        DROP TABLE IF EXISTS #mfb; DROP TABLE IF EXISTS #month_meta;
        DROP TABLE IF EXISTS #rxl_plan; DROP TABLE IF EXISTS #smd_plan;
        {'DROP TABLE IF EXISTS #bases;' if has_base else ''}
    """

    conn = get_connection()
    cursor = conn.cursor()
    try:
        t0 = time.time()
        cursor.execute(setup_sql)
        while cursor.description is None:
            if not cursor.nextset():
                break
        cursor.execute(main_sql)
        while cursor.description is None:
            if not cursor.nextset():
                break
        cols = [d[0] for d in cursor.description]
        rows: List[Dict[str, Any]] = []
        for row in cursor:
            rows.append(dict(zip(cols, [
                v.isoformat() if hasattr(v, 'isoformat') else
                float(v) if isinstance(v, Decimal) else v
                for v in row
            ])))
        logger.info(f'[export-rows db-fetch] {int((time.time()-t0)*1000)}ms rows={len(rows)}')
        return rows
    finally:
        try:
            cursor.execute(cleanup_sql)
        except Exception:
            pass
        try: cursor.close()
        except Exception: pass
        try: conn.close()
        except Exception: pass


# ── Route ──────────────────────────────────────────────────────────────────────

@router.post('/month-plan-export-rows')
def month_plan_export_rows(req: ExportRowsRequest):
    """
    Export xlsx from pre-fetched body rows — same formula computation as
    month-plan-export but reads rows from body instead of SQL.
    Port of JS /month-plan-export-rows (lines 2586–2917).
    """
    if not req.fy or not req.months:
        raise HTTPException(400, 'fy and months required')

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
    min_lysp_pct = min_lysp_fallback  # alias used in header labels
    cap_yms_map = {int(yr): {int(m): dict(s) for m, s in months.items()}
                   for yr, months in (req.sale_q_cap_by_year_month_season or {}).items()}
    cap_fallback = float(req.sale_q_cap_default_pct if req.sale_q_cap_default_pct is not None else 200)
    _rp = req.ref_pct or {}
    base_yms_maps, base_fallbacks = {}, {}
    for _bi in (1, 2, 3, 4):
        _sl  = _rp.get(f'B{_bi}') or {}
        _raw = _sl.get('by_year_month_season') or {}
        base_yms_maps[_bi] = {int(yr): {int(m): dict(s) for m, s in months.items()}
                              for yr, months in _raw.items()}
        base_fallbacks[_bi] = float(_sl.get('default_pct') if _sl.get('default_pct') is not None else 100)
    _mr = _rp.get('MIN_RXL_GR') or {}
    _mr_raw = _mr.get('by_year_month_season') or {}
    min_rxl_yms_map = {int(yr): {int(m): dict(s) for m, s in months.items()}
                       for yr, months in _mr_raw.items()}
    min_rxl_fallback = float(_mr.get('default_pct') if _mr.get('default_pct') is not None else 100)

    def _lysp_pct_for_row(r):
        fy_str = str(r.get('FY') or r.get('fy') or '')
        fy_yr = int(fy_str.split('-')[0]) if '-' in fy_str else (int(fy_str) if fy_str.strip().isdigit() else 0)
        cal_m = int(r.get('FY_MONTH') or r.get('fy_month') or 0)
        fy_ord = (cal_m - 3) if cal_m >= 4 else (cal_m + 9)
        return stat_min_lysp_pct(r, seg_pct(min_lysp_yms_map, min_lysp_fallback, fy_yr, fy_ord,
                                            r.get('SSN') or r.get('ssn') or '', r.get('seg') or r.get('SEG')))

    b1e = _norm_entries(req.b1_entries)
    b2e = _norm_entries(req.b2_entries)
    b3e = _norm_entries(req.b3_entries)
    b4e = _norm_entries(req.b4_entries)

    rows = req.rows if req.rows is not None else _fetch_rows_from_db(req)
    sheet_label = f"M{plan_months[0]}" if len(plan_months) == 1 else fy_clean
    month_year_str = _month_year_str_first(rows)

    # ── Month Ref Config per-base gating (per plan month) ─────────────────────
    ref_flags_fn = _make_ref_flags_fn(load_ref_active_flags(req.fy))

    # ── Compute formula maps ──────────────────────────────────────────────────
    helpers, m_plan_val, m_y_map, m_bgt_map, m_store_bgt_val_sum = _compute_sm_maps(
        rows, b1e, b2e, b3e, b4e, min_lysp_yms_map, min_lysp_fallback,
        m_lakh, m_spec_stores, m_spec_divs, m_days,
        cap_yms_map=cap_yms_map, cap_fallback=cap_fallback,
        base_yms_maps=base_yms_maps, base_fallbacks=base_fallbacks, ref_flags_fn=ref_flags_fn,
        min_rxl_yms_map=min_rxl_yms_map, min_rxl_fallback=min_rxl_fallback)

    # ── Column definitions (same as JS cols list, lines 2796–2882) ────────────
    b_entries = [b1e, b2e, b3e, b4e]
    b_labels  = ['B1', 'B2', 'B3', 'B4']
    b_prefixes = ['b1', 'b2', 'b3', 'b4']

    # st_op_date formatting cache
    st_op_cache: Dict[str, str] = {}
    for r in rows:
        st = r.get('ST_CD', '')
        if st not in st_op_cache:
            sod = r.get('st_op_date')
            if sod and hasattr(sod, 'year'):
                st_op_cache[st] = sod.strftime('%d %b %Y')
            elif sod and isinstance(sod, str) and len(sod) >= 10:
                try:
                    d = dt_date.fromisoformat(str(sod)[:10])
                    st_op_cache[st] = d.strftime('%d %b %Y')
                except Exception:
                    st_op_cache[st] = str(sod)
            else:
                st_op_cache[st] = ''

    # rev2 cache (expensive, memoize)
    rv2_cache: Dict[int, float] = {}
    for i, r in enumerate(rows):
        rv2_cache[i] = helpers['rev_lysp_qty2_for_row'](r)

    # derived cache (memoize per row index)
    d_cache: Dict[int, Dict] = {}

    def get_d(i, r):
        if i not in d_cache:
            d_cache[i] = _derived(r, helpers, m_bgt_map, m_store_bgt_val_sum,
                                   m_lakh, min_lysp_yms_map, min_lysp_fallback, m_str_q_div, m_days)
        return d_cache[i]

    # Fixed base columns
    headers = [
        'Store Code', 'Store Name', 'Status', 'State', 'ST OP DATE',
        'Ref Grp New', 'Ref Grp Old', 'Segment', 'Division', 'Sub Division',
        'Category', 'Season', 'ASP', 'Month No', 'Month', 'Month-Year',
    ]
    def base_cells(i, r):
        return [
            r.get('ST_CD'), r.get('ST_NM'), r.get('store_status'), r.get('state'),
            st_op_cache.get(r.get('ST_CD', ''), ''),
            r.get('REF_GRP_NEW'), r.get('REF_GRP_OLD'),
            r.get('seg'), r.get('div_cat'), r.get('sub_div'),
            r.get('MAJ_CAT'), r.get('ssn'), r.get('asp'),
            r.get('FY_MONTH'), r.get('MONTH_NAME'), month_year_str,
        ]

    # Bx columns (conditional)
    b_headers_list = []
    b_cell_fns = []
    for bi, (be, bl, bp) in enumerate(zip(b_entries, b_labels, b_prefixes), 1):
        if not be:
            continue
        b_headers_list += [
            f'{bl} LYSP Qty', f'{bl} LYSP Val', f'REV {bl} Act Qty',
            f'{bl} Act Qty', f'{bl} Act VAL', f'{bl} ACT GM_V',
            f'{bl} GR%', f'{bl} VAL GR%', f'{bl} Internal GR',
        ]
        _bi = bi  # capture
        # Blank the whole B{bi} group when its toggle is OFF for the row's plan month.
        b_cell_fns.append(lambda i, r, bi=_bi: ([None] * 9 if not ref_flags_fn(r).get(f'b{bi}', True) else [
            _to_cell(r.get(f'b{bi}_lysp_qty')),
            _to_cell(r.get(f'b{bi}_lysp_val')),
            round((helpers['rev_bx_act_qty_for_row'](r, bi) or 0) * 10) / 10,
            _to_cell(r.get(f'b{bi}_act_qty')),
            _to_cell(r.get(f'b{bi}_act_val')),
            _to_cell(r.get(f'b{bi}_act_gm')),
            _to_cell(helpers['gr_qty_for_row'](r, bi)),
            _to_cell(helpers['gr_val_display_for_row'](r, bi)),
            _to_cell(helpers['internal_gr_for_row'](r, bi)),
        ]))

    # Sale-Q conditional
    sale_q_headers = []
    sale_q_fns = []
    for bi, be in enumerate(b_entries, 1):
        if not be:
            continue
        sale_q_headers.append(f'B{bi} Sale-Q')
        _bi = bi
        sale_q_fns.append(lambda i, r, bi=_bi: (None if not ref_flags_fn(r).get(f'b{bi}', True)
                                                else _to_cell(helpers['sale_q_for_row'](r, bi))))

    # Fixed tail headers
    tail_headers = [
        'REV LYSP QTY-2', 'REV LYSP QTY-1', 'LYSP Qty', 'LYSP Value', 'LYSP GM',
        'STAT', 'BGT RXL', 'LYSP RXL', 'MIN RXL GR% QTY',
        f'Min LYSP Qty ({min_lysp_pct}%)', f'Min LYSP Val ({min_lysp_pct}%)',
    ] + sale_q_headers + [
        'Plan Qty', 'Plan Val', 'DISP-QTY', 'DISP-VAL',
        'BGT Sale Avg Qty', 'BGT Sale Avg Val',
        'Sale with Str Q', 'Sale with Str V',
        'INTIAL SALE_Q', 'INTIAL SALE_V',
        'Retail Final V', 'Retail Final Q',
        'WO STR Final V', 'WO STR Final Q',
        'With STR Final V', 'With STR Final Q',
        'AREA', 'PSF',
    ]

    all_headers = headers + b_headers_list + tail_headers

    def row_cells(i, r):
        asp = r.get('asp') or 0
        rv2 = rv2_cache[i]
        pv = m_plan_val.get(f"{r.get('ST_CD')}|{r.get('MAJ_CAT')}") or {}
        plan_qty = pv.get('planQty', 0)
        d = get_d(i, r)

        # fixed tail cells (before sale_q)
        tail_cells_1 = [
            round(rv2 * 10) / 10,
            round((rev_lysp_qty_for_row(r) or 0) * 10) / 10,
            _to_cell(r.get('LYSP_SALE_Q')),
            _to_cell(r.get('LYSP_SALE_V')),
            _to_cell(r.get('LYSP_GM_VAL')),
            r.get('stat'),
            _to_cell(r.get('rxl_value')),
            _to_cell(r.get('lysp_rxl_value')),
            round((helpers['min_rxl_gr_qty_for_row'](r) or 0) * 10) / 10,
            rv2 * (_lysp_pct_for_row(r) / 100),
            rv2 * (_lysp_pct_for_row(r) / 100) * asp,             # 0 when ASP = 0
        ]
        sale_q_cells = [fn(i, r) for fn in sale_q_fns]

        tail_cells_2 = [
            round(plan_qty * 10) / 10,
            round(plan_qty * asp),
            _to_cell(r.get('disp_value')),
            _to_cell(r.get('disp_val_money')),
            round(d['bgt'] * 10) / 10,                            # BGT Sale Avg Qty
            round(d['bgt_val']),                                   # BGT Sale Avg Val
            round(d['sale_str_q'] * 10) / 10,                     # Sale with Str Q
            round(d['sale_str_v'] * 10) / 10,                     # Sale with Str V
            round(d['bgt'] * 10) / 10,                            # INTIAL SALE_Q (=bgt)
            round(d['bgt_val']),                                   # INTIAL SALE_V (=bgtVal)
            round(d['final_ret_v'] * 10) / 10,                    # Retail Final V
            round(d['final_ret_q'] * 10) / 10,                    # Retail Final Q
            round(d['wo_str_v'] * 10) / 10,                       # WO STR Final V
            round(d['wo_str_q'] * 10) / 10,                       # WO STR Final Q
            round(d['with_str_v'] * 10) / 10,                     # With STR Final V
            round(d['with_str_q'] * 10) / 10,                     # With STR Final Q
        ]

        # AREA = (APF / DENSITY_7FT) * disp_qty;  PSF = (WITH_STR_FINAL_V / AREA) / 30
        _density = r.get('density_7ft') or r.get('DENSITY_7FT')
        _apf     = r.get('apf') or r.get('APF')
        _disp_v  = r.get('disp_value') or 0
        _area    = None
        _psf     = None
        if _density and _apf:
            try:
                _d = float(_density)
                _a = float(_apf)
                if _d > 0:
                    _area = (_a / _d) * float(_disp_v)
                    if _area > 0:
                        _psf = (d['with_str_v'] / _area) / 30
            except (TypeError, ValueError):
                pass
        tail_cells_2 += [_to_cell(_area), _to_cell(_psf)]

        b_cells_row = []
        for fn in b_cell_fns:
            b_cells_row.extend(fn(i, r))

        return base_cells(i, r) + b_cells_row + tail_cells_1 + sale_q_cells + tail_cells_2

    # ── Build openpyxl workbook (write_only for performance) ─────────────────
    wb = openpyxl.Workbook(write_only=True)
    ws = wb.create_sheet(title='Month Plan')
    ws.append(all_headers)
    for i, r in enumerate(rows):
        ws.append(row_cells(i, r))

    buf = BytesIO()
    wb.save(buf)
    buf.seek(0)
    xlsx_bytes = buf.read()

    filename = f"MonthPlan_{fy_clean}_{sheet_label}.xlsx"
    logger.info(f'[month-plan-export-rows] {len(rows)} rows → {len(xlsx_bytes)//1024}KB xlsx')
    return Response(
        content=xlsx_bytes,
        media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        headers={'Content-Disposition': f'attachment; filename="{filename}"'},
    )
