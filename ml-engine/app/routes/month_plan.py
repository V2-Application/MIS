"""
Month Plan routes — Phase A
  POST /compute/month-plan-agg    → streaming NDJSON
  POST /compute/month-plan-export → xlsx binary download
  POST /compute/month-plan-save   → compute + bulk insert to MONTH_PLAN_RESULT

Port of planning-service/src/routes/saleplan.js:
  month-plan-agg    (lines 195–422)
  month-plan-export (lines 425–979)
  month-plan-save   (lines 982–1559)

Zero algorithm changes — same SQL, same formulas, same output columns.
Excel format: xlsx (openpyxl) instead of xlsb (SheetJS — not available in Python).
"""
import calendar
import json
import logging
import time
from io import BytesIO
from typing import Any, Dict, List, Optional

from fastapi import APIRouter
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel

from ..db import get_connection, load_ref_active_flags
from ..utils.plan_formulas import rev_lysp_qty_for_row, create_plan_helpers, stat_min_lysp_pct, seg_cap_pct, seg_pct
from ..utils.helpers import san_str

# Month Ref Config default when a plan month has no config row → all terms active.
_ALL_FLAGS_ON = {'b1': True, 'b2': True, 'b3': True, 'b4': True, 'min_rxl': True, 'min_lysp': True}


def _make_ref_flags_fn(ref_active):
    def _fn(r):
        return ref_active.get(int(r.get('FY_MONTH') or 0), _ALL_FLAGS_ON)
    return _fn

logger = logging.getLogger(__name__)
router = APIRouter()


# ── Request models ────────────────────────────────────────────────────────────

class BaseEntry(BaseModel):
    fy: str
    months: List[int]

class MonthPlanRequest(BaseModel):
    fy: str
    months: List[int]
    b1_entries: Optional[List[BaseEntry]] = []
    b2_entries: Optional[List[BaseEntry]] = []
    b3_entries: Optional[List[BaseEntry]] = []
    b4_entries: Optional[List[BaseEntry]] = []
    st_cds:    Optional[List[str]] = []
    maj_cats:  Optional[List[str]] = []
    segs:      Optional[List[str]] = []
    divs:      Optional[List[str]] = []
    sub_divs:  Optional[List[str]] = []
    hide_no_history: Optional[bool] = False
    # export / save params
    cap_pct:             Optional[float] = 200
    min_lysp_pct:        Optional[float] = 80
    sale_q_cap_by_year_month_season: Optional[Dict[int, Dict[int, Dict[str, float]]]] = {}
    sale_q_cap_default_pct: Optional[float] = None
    ref_pct:             Optional[Dict[str, Dict[str, Any]]] = {}
    monthly_days:        Optional[int]   = 30
    lakh_factor:         Optional[float] = 100000
    str_q_div:           Optional[float] = 120
    bgt_avg_div:         Optional[int]   = 31
    bgt_special_stores:  Optional[List[str]] = ['HO25']
    bgt_special_divs:    Optional[List[str]] = ['KIDS']
    seasonal_codes:      Optional[List[str]] = ['W', 'PW']
    # save-only
    saved_by: Optional[str] = 'system'


# ── SQL helpers (mirror JS helpers exactly) ───────────────────────────────────

def _san(v):
    return str(v).replace("'", "''")[:100]

def _norm_entries(entries):
    if not entries:
        return []
    result = []
    for e in entries:
        fy = str(e.fy or '').replace("'", '')
        months = [int(m) for m in (e.months or []) if str(m).strip().isdigit()]
        if fy and months:
            result.append({'fy': fy, 'months': months})
    return result

def _mk_cond(ents, col):
    if not ents:
        return 'CAST(NULL AS DECIMAL(18,4))'
    cases = ' OR '.join(
        f"(FY_YEAR='{e['fy']}' AND FY_MONTH IN ({','.join(str(m) for m in e['months'])}))"
        for e in ents
    )
    return f"AVG(CASE WHEN {cases} THEN {col} END)"

def _rows_to_dicts(cursor):
    cols = [d[0] for d in cursor.description]
    return [dict(zip(cols, row)) for row in cursor.fetchall()]

def _days_for_row(r, default=30):
    md = r.get('MONTH_DATE')
    if not md:
        return default
    if hasattr(md, 'year'):
        return calendar.monthrange(md.year, md.month)[1]
    return default

def _month_year_str(r):
    md = r.get('MONTH_DATE')
    if not md or not hasattr(md, 'year'):
        return ''
    months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
    return f"{months[md.month-1]}-{md.year}"

def _to_d(v):
    if v is None:
        return None
    try:
        f = float(v)
        if not (f == f):  # NaN
            return None
        return max(min(f, 9999999999999), -9999999999999)
    except (TypeError, ValueError):
        return None

def _to_s(v, maxlen=100):
    return None if v is None else str(v)[:maxlen]


def _build_filters(req):
    """Build all SQL filter fragments — same as JS."""
    fy_clean = str(req.fy).replace("'", '')
    plan_months = req.months

    b1e = _norm_entries(req.b1_entries)
    b2e = _norm_entries(req.b2_entries)
    b3e = _norm_entries(req.b3_entries)
    b4e = _norm_entries(req.b4_entries)

    all_needed_months = list({*plan_months,
                               *[m for e in b1e for m in e['months']],
                               *[m for e in b2e for m in e['months']],
                               *[m for e in b3e for m in e['months']],
                               *[m for e in b4e for m in e['months']]})
    month_in_filt = f"AND r.FY_MONTH IN ({','.join(str(m) for m in all_needed_months)})" if all_needed_months else ''

    all_fys = list({fy_clean,
                    *[e['fy'] for e in b1e],
                    *[e['fy'] for e in b2e],
                    *[e['fy'] for e in b3e],
                    *[e['fy'] for e in b4e]})
    fy_in = ','.join(f"'{f}'" for f in all_fys)

    st_cds    = req.st_cds or []
    maj_cats  = req.maj_cats or []
    segs      = req.segs or []
    divs      = req.divs or []
    sub_divs  = req.sub_divs or []

    st_filt     = ("AND r.ST_CD IN ("   + ','.join(f"'{_san(s)}'" for s in st_cds)   + ")")  if st_cds   else ''
    st_filt_sm  = ("AND sm.ST_CD IN (" + ','.join(f"'{_san(s)}'" for s in st_cds)   + ")")  if st_cds   else ''
    cat_filt    = ("AND r.MAJ_CAT IN (" + ','.join(f"'{_san(c)}'" for c in maj_cats) + ")") if maj_cats else ''
    cat_filt_loc= ("AND MAJ_CAT IN ("   + ','.join(f"'{_san(c)}'" for c in maj_cats) + ")") if maj_cats else ''
    seg_filt    = ("AND SEG IN ("       + ','.join(f"'{_san(s)}'" for s in segs)     + ")") if segs     else ''
    div_filt    = ("AND DIV IN ("       + ','.join(f"'{_san(d)}'" for d in divs)     + ")") if divs     else ''
    sub_filt    = ("AND SUB_DIV IN ("   + ','.join(f"'{_san(s)}'" for s in sub_divs) + ")") if sub_divs else ''
    pm_filter   = f"WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> '' {seg_filt} {div_filt} {sub_filt}"
    has_base    = bool(b1e or b2e or b3e or b4e)

    return dict(
        fy_clean=fy_clean, plan_months=plan_months,
        b1e=b1e, b2e=b2e, b3e=b3e, b4e=b4e,
        month_in_filt=month_in_filt, fy_in=fy_in,
        st_filt=st_filt, st_filt_sm=st_filt_sm,
        cat_filt=cat_filt, cat_filt_loc=cat_filt_loc,
        seg_filt=seg_filt, div_filt=div_filt, sub_filt=sub_filt,
        pm_filter=pm_filter, has_base=has_base,
    )


# ── Shared per-month computation (used by export and save) ────────────────────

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


def _compute_per_month(rows, b1e, b2e, b3e, b4e, min_lysp_pct,
                        m_lakh, m_spec_stores, m_spec_divs, m_str_q_div, m_days,
                        month_keyed,
                        cap_yms_map=None, cap_fallback=200.0,
                        base_yms_maps=None, base_fallbacks=None, ref_flags_fn=None,
                        min_rxl_yms_map=None, min_rxl_fallback=100.0):
    """
    Run all in-process formula computations for one month's rows.
    month_keyed: True for save route (keys include FY_MONTH prefix), False for export.
    Returns dict-of-maps used to derive each column value.
    """
    if not rows:
        return {}

    min_rxl_yms_map = min_rxl_yms_map or {}
    cap_yms_map    = cap_yms_map or {}
    base_yms_maps  = base_yms_maps or {}
    base_fallbacks = base_fallbacks or {1: 100.0, 2: 100.0, 3: 100.0, 4: 100.0}

    rg_key_fn  = (lambda r: f"{r.get('FY_MONTH')}|{r.get('REF_GRP_NEW')}|{r.get('MAJ_CAT')}"
                  if month_keyed else
                  lambda r: f"{r.get('REF_GRP_NEW')}|{r.get('MAJ_CAT')}")
    cat_key_fn = (lambda r: f"{r.get('FY_MONTH')}|{r.get('MAJ_CAT')}"
                  if month_keyed else
                  lambda r: r.get('MAJ_CAT'))

    # ── Ref-group avg map (OLD stores only) ──────────────────────────────────
    rg_acc = {}
    for r in rows:
        if not r.get('REF_GRP_OLD') or r.get('store_status') != 'OLD':
            continue
        key = (f"{r.get('FY_MONTH')}|{r.get('REF_GRP_OLD')}|{r.get('MAJ_CAT')}"
               if month_keyed else f"{r.get('REF_GRP_OLD')}|{r.get('MAJ_CAT')}")
        if key not in rg_acc:
            rg_acc[key] = {}
        def _add(d, f, v):
            if v is None:
                return
            if f not in d:
                d[f] = {'s': 0, 'n': 0}
            d[f]['s'] += float(v); d[f]['n'] += 1
        _add(rg_acc[key], 'lysp',    r.get('LYSP_SALE_V'))
        _add(rg_acc[key], 'b1_lysp', r.get('b1_lysp_val'))
        _add(rg_acc[key], 'b2_lysp', r.get('b2_lysp_val'))
        _add(rg_acc[key], 'b3_lysp', r.get('b3_lysp_val'))
        _add(rg_acc[key], 'b4_lysp', r.get('b4_lysp_val'))
    rg_map = {k: {f: (v['s']/v['n'] if v['n'] else None) for f, v in fields.items()}
              for k, fields in rg_acc.items()}

    # ── cat_lysp_v and cat_rev_lysp_q accumulators ───────────────────────────
    cat_lysp_v     = {}
    cat_rev_lysp_q = {}
    for r in rows:
        k = cat_key_fn(r)
        cat_lysp_v[k]     = (cat_lysp_v.get(k) or 0)     + (r.get('LYSP_SALE_V') or 0)
        cat_rev_lysp_q[k] = (cat_rev_lysp_q.get(k) or 0) + rev_lysp_qty_for_row(r)

    def _row_yr_ord_ssn(r):
        fy_str = str(r.get('FY') or r.get('fy') or '')
        row_yr = int(fy_str.split('-')[0]) if '-' in fy_str else (int(fy_str) if fy_str.strip().isdigit() else 0)
        cal_m = int(r.get('FY_MONTH') or r.get('fy_month') or 0)
        fy_ord = (cal_m - 3) if cal_m >= 4 else (cal_m + 9)  # calendar month → FY ordinal (Apr=1)
        return row_yr, fy_ord, (r.get('SSN') or r.get('ssn') or '')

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
        rg_map, cat_lysp_v, cat_rev_lysp_q,
        b1e, b2e, b3e, b4e, lambda r, _p=min_lysp_pct: stat_min_lysp_pct(r, _p),
        rg_key_fn, cat_key_fn,
        cap_pct_fn=_cap_pct_fn, base_pct_fn=_base_pct_fn, ref_flags_fn=ref_flags_fn,
        min_rxl_pct_fn=_min_rxl_pct_fn, rows=rows,
    )
    plan_qty_for_row        = helpers['plan_qty_for_row']
    rev_lysp_qty2_for_row   = helpers['rev_lysp_qty2_for_row']
    rev_bx_act_qty_for_row  = helpers['rev_bx_act_qty_for_row']
    sale_q_for_row          = helpers['sale_q_for_row']
    gr_qty_for_row          = helpers['gr_qty_for_row']
    gr_val_display_for_row  = helpers['gr_val_display_for_row']
    min_rxl_gr_qty_for_row  = helpers['min_rxl_gr_qty_for_row']

    # ── planValMap ───────────────────────────────────────────────────────────
    def _pkey(r):
        return (f"{r.get('FY_MONTH')}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
                if month_keyed else f"{r.get('ST_CD')}|{r.get('MAJ_CAT')}")

    plan_val_map = {}
    for r in rows:
        plan_qty = plan_qty_for_row(r)
        asp_v    = r.get('asp') or 0
        plan_val_map[_pkey(r)] = {'planQty': plan_qty, 'planVal': asp_v * plan_qty if asp_v > 0 else 0}

    # ── xMap: AVERAGEIFS(planVal, REF_GRP_OLD=myREF_GRP_NEW, MAJ_CAT) ───────
    def _xacc_key(r):
        return (f"{r.get('FY_MONTH')}|{r.get('REF_GRP_OLD')}|{r.get('MAJ_CAT')}"
                if month_keyed else f"{r.get('REF_GRP_OLD')}|{r.get('MAJ_CAT')}")
    def _xmap_key(r):
        return (f"{r.get('FY_MONTH')}|{r.get('REF_GRP_NEW')}|{r.get('MAJ_CAT')}"
                if month_keyed else f"{r.get('REF_GRP_NEW')}|{r.get('MAJ_CAT')}")

    x_acc = {}
    for r in rows:
        if not r.get('REF_GRP_OLD'):
            continue
        pv = (plan_val_map.get(_pkey(r)) or {}).get('planVal', 0)
        if pv <= 0:
            continue
        k = _xacc_key(r)
        if k not in x_acc:
            x_acc[k] = {'sum': 0, 'n': 0}
        x_acc[k]['sum'] += pv; x_acc[k]['n'] += 1

    x_map = {}
    for r in rows:
        a = x_acc.get(_xmap_key(r))
        x_map[_pkey(r)] = a['sum'] / a['n'] if (a and a['n'] > 0) else 0

    # ── yMap = X / SUMIFS(X by ST_CD) ────────────────────────────────────────
    def _sk(r):
        return f"{r.get('FY_MONTH')}|{r.get('ST_CD')}" if month_keyed else r.get('ST_CD')

    store_sum_x = {}
    for r in rows:
        x = x_map.get(_pkey(r), 0)
        k = _sk(r)
        store_sum_x[k] = (store_sum_x.get(k) or 0) + x

    y_map = {}
    for r in rows:
        if not r.get('REF_GRP_NEW'):
            y_map[_pkey(r)] = 0
            continue
        x    = x_map.get(_pkey(r), 0)
        sumx = store_sum_x.get(_sk(r), 0)
        y_map[_pkey(r)] = x / sumx if sumx > 0 else 0

    # ── bgtMap ───────────────────────────────────────────────────────────────
    bgt_map = {}
    for r in rows:
        pk       = _pkey(r)
        plan_qty = (plan_val_map.get(pk) or {}).get('planQty', 0)
        y        = y_map.get(pk, 0)
        rxl_v    = r.get('rxl_value') or 0
        asp_v    = r.get('asp') or 0
        row_days = _days_for_row(r, m_days)
        bgt_calc = y * rxl_v * (m_lakh / (asp_v * row_days)) if asp_v > 0 else 0
        is_spec  = r.get('ST_CD') in m_spec_stores and r.get('div_cat') in m_spec_divs
        min_lysp = rev_lysp_qty2_for_row(r) * (stat_min_lysp_pct(r, min_lysp_pct) / 100)
        if r.get('store_status') == 'UPC':
            raw_bgt = bgt_calc
        elif r.get('store_status') == 'NEW':
            raw_bgt = max(min_lysp, bgt_calc, 0)
        else:
            raw_bgt = max(min_lysp, bgt_calc if is_spec else 0, 0)
        bgt_map[pk] = max(raw_bgt, plan_qty)

    # ── woCapValMap + storeBgtValSum + storeWcvSum ────────────────────────────
    wo_cap_val_map    = {}
    store_bgt_val_sum = {}
    store_wcv_sum     = {}
    for r in rows:
        pk       = _pkey(r)
        bgt      = bgt_map.get(pk, 0)
        asp_v    = r.get('asp') or 0
        row_days = _days_for_row(r, m_days)
        wcv      = bgt * row_days * asp_v if asp_v > 0 else 0
        wo_cap_val_map[pk] = wcv
        sk = _sk(r)
        store_bgt_val_sum[sk] = (store_bgt_val_sum.get(sk) or 0) + (bgt * asp_v if asp_v > 0 else 0)
        store_wcv_sum[sk]     = (store_wcv_sum.get(sk) or 0) + wcv

    # ── avgMixValMap (save-route extra: AVERAGEIFS planVal by REF_GRP_OLD/MAJ_CAT/STATE) ──
    avg_mix_acc = {}
    for r in rows:
        pv = (plan_val_map.get(_pkey(r)) or {}).get('planVal', 0)
        if pv <= 0:
            continue
        k = (f"{r.get('FY_MONTH')}|{r.get('MAJ_CAT')}|{r.get('REF_GRP_OLD') or ''}|{r.get('state') or ''}"
             if month_keyed else
             f"{r.get('MAJ_CAT')}|{r.get('REF_GRP_OLD') or ''}|{r.get('state') or ''}")
        if k not in avg_mix_acc:
            avg_mix_acc[k] = {'sum': 0, 'n': 0}
        avg_mix_acc[k]['sum'] += pv; avg_mix_acc[k]['n'] += 1

    avg_mix_val_map = {}
    for r in rows:
        k = (f"{r.get('FY_MONTH')}|{r.get('MAJ_CAT')}|{r.get('REF_GRP_NEW') or ''}|{r.get('state') or ''}"
             if month_keyed else
             f"{r.get('MAJ_CAT')}|{r.get('REF_GRP_NEW') or ''}|{r.get('state') or ''}")
        a = avg_mix_acc.get(k)
        avg_mix_val_map[_pkey(r)] = a['sum'] / a['n'] if (a and a['n'] > 0) else 0

    store_avg_mix_sum = {}
    for r in rows:
        v  = avg_mix_val_map.get(_pkey(r), 0)
        k  = _sk(r)
        store_avg_mix_sum[k] = (store_avg_mix_sum.get(k) or 0) + v

    # ── storeBgtSaleAvgSum — SUM(BGT_SALE_AVG_VAL) per store (Retail Final V) ─
    # Excel: SUMIFS(BGT_SALE_AVG_VAL, ST_CD, MONTH_YEAR) — no SALE_WITH_STR_V fallback
    store_bgt_sale_avg_sum = {}
    for r in rows:
        pk = _pkey(r)
        sk = _sk(r)
        asp_v    = r.get('asp') or 0
        rxl_v    = r.get('rxl_value') or 0
        plan_val = (plan_val_map.get(pk) or {}).get('planVal', 0)
        avg_mix_v = avg_mix_val_map.get(pk, 0)
        st_avg    = store_avg_mix_sum.get(sk, 0)
        cnt_rxl   = (avg_mix_v / st_avg if st_avg > 0 else 0.0) * rxl_v * m_lakh
        st = r.get('store_status')
        if st == 'UPC':
            bsa = max(cnt_rxl, 0)
        elif st == 'OLD':
            bsa = plan_val
        else:
            bsa = max(plan_val, cnt_rxl)
        store_bgt_sale_avg_sum[sk] = (store_bgt_sale_avg_sum.get(sk) or 0) + bsa

    return dict(
        helpers=helpers,
        plan_val_map=plan_val_map,
        bgt_map=bgt_map,
        wo_cap_val_map=wo_cap_val_map,
        store_bgt_val_sum=store_bgt_val_sum,
        store_wcv_sum=store_wcv_sum,
        avg_mix_val_map=avg_mix_val_map,
        store_avg_mix_sum=store_avg_mix_sum,
        store_bgt_sale_avg_sum=store_bgt_sale_avg_sum,
        _pkey=_pkey, _sk=_sk,
        rev_lysp_qty2_for_row=rev_lysp_qty2_for_row,
        rev_bx_act_qty_for_row=rev_bx_act_qty_for_row,
        sale_q_for_row=sale_q_for_row,
        gr_qty_for_row=gr_qty_for_row,
        gr_val_display_for_row=gr_val_display_for_row,
        min_rxl_gr_qty_for_row=min_rxl_gr_qty_for_row,
        plan_qty_for_row=plan_qty_for_row,
    )


def _derive_finals(r, maps, m_lakh, m_str_q_div, m_days, min_lysp_pct):
    """Compute the final derived values for one row (used by both export and save)."""
    pk     = maps['_pkey'](r)
    sk     = maps['_sk'](r)
    asp_v  = r.get('asp') or 0
    rxl_v  = r.get('rxl_value') or 0
    bgt    = maps['bgt_map'].get(pk, 0)
    bgt_v  = asp_v * bgt if asp_v > 0 else 0
    row_days = _days_for_row(r, m_days)

    # ── BGT_SALE_AVG_VAL (computed first — needed for Retail Final V) ───────────
    plan_qty  = maps['plan_qty_for_row'](r)
    plan_val  = asp_v * plan_qty if asp_v > 0 else 0
    avg_mix_v = maps['avg_mix_val_map'].get(pk, 0)
    store_avg = maps['store_avg_mix_sum'].get(sk, 0)
    avg_mix_cnt_pct = avg_mix_v / store_avg if store_avg > 0 else 0
    cnt_rxl   = avg_mix_cnt_pct * rxl_v * m_lakh
    if r.get('store_status') == 'UPC':
        new_bgt_sale_avg_val = max(cnt_rxl, 0)
    elif r.get('store_status') == 'OLD':
        new_bgt_sale_avg_val = plan_val
    else:
        new_bgt_sale_avg_val = max(plan_val, cnt_rxl)

    # ── Retail Final V/Q ──────────────────────────────────────────────────────
    # Excel: IFERROR(BGT_SALE_AVG_VAL/SUMIFS(BGT_SALE_AVG_VAL,ST_CD,MONTH_YEAR),0)
    #        × MAX(BGT_RXL×10^5, SUMIFS(BGT_SALE_AVG_VAL,ST_CD,MONTH_YEAR))
    store_bgt_avg_sum = maps['store_bgt_sale_avg_sum'].get(sk, 0)
    if store_bgt_avg_sum == 0:
        final_ret_v = 0
    else:
        share = new_bgt_sale_avg_val / store_bgt_avg_sum
        final_ret_v = share * max(rxl_v * m_lakh, store_bgt_avg_sum, 0)
    final_ret_q = final_ret_v / asp_v if asp_v > 0 else 0

    rev2      = maps['rev_lysp_qty2_for_row'](r)
    min_lys_v = rev2 * (stat_min_lysp_pct(r, min_lysp_pct) / 100) * asp_v
    # Excel: IF(BGT_RXL>0, MAX(IFERROR(BGT_SALE_AVG_VAL/SUMIFS(...),0)*MAX(BGT_RXL×10^5,0), Min LYSP Val), 0)
    wo_str_share = new_bgt_sale_avg_val / store_bgt_avg_sum if store_bgt_avg_sum > 0 else 0.0
    wo_str_v  = 0 if rxl_v <= 0 else max(wo_str_share * rxl_v * m_lakh, min_lys_v, 0)
    wo_str_q  = wo_str_v / asp_v if asp_v > 0 else 0

    # Excel: SALE_WITH_STR_Q = IF(BGT_SALE_AVG_QTY > 0, 0, 1) x (DISP_QTY / div x days),
    # and 0 whenever BGT_RXL is 0. A row that already carries budget qty takes nothing
    # from the display shelf, and a store-month with no RXL budget gets no plan at all:
    # WO_STR is already 0 at BGT_RXL <= 0, so WITH_STR_FINAL_* now goes to 0 with it
    # instead of falling back to the shelf-turn number.
    new_bgt_sale_avg_qty = new_bgt_sale_avg_val / asp_v if asp_v > 0 else 0
    _disp_v = r.get('disp_value') or 0
    sale_str_q = 0 if (new_bgt_sale_avg_qty > 0 or rxl_v <= 0) else (
        _disp_v / m_str_q_div * row_days if _disp_v > 0 else 0
    )
    sale_str_v = sale_str_q * asp_v
    with_str_q = max(sale_str_q, wo_str_q)
    with_str_v = max(wo_str_v, sale_str_v)
    new_init_sale_v      = new_bgt_sale_avg_val if new_bgt_sale_avg_val > 0 else sale_str_v
    new_init_sale_q      = new_init_sale_v / asp_v if asp_v > 0 else 0

    return dict(
        plan_qty=plan_qty, rev2=rev2,
        bgt=bgt, bgt_v=bgt_v, row_days=row_days,
        sale_str_q=sale_str_q, sale_str_v=sale_str_v,
        final_ret_v=final_ret_v, final_ret_q=final_ret_q,
        wo_str_v=wo_str_v, wo_str_q=wo_str_q,
        with_str_q=with_str_q, with_str_v=with_str_v,
        avg_mix_v=avg_mix_v, avg_mix_cnt_pct=avg_mix_cnt_pct,
        new_bgt_sale_avg_qty=new_bgt_sale_avg_qty,
        new_bgt_sale_avg_val=new_bgt_sale_avg_val,
        new_init_sale_v=new_init_sale_v,
        new_init_sale_q=new_init_sale_q,
    )


# ── MONTH-PLAN-AGG — streaming NDJSON ────────────────────────────────────────

@router.post('/month-plan-agg')
def month_plan_agg(req: MonthPlanRequest):
    f = _build_filters(req)
    fy_clean      = f['fy_clean']
    plan_months   = f['plan_months']
    b1e, b2e, b3e, b4e = f['b1e'], f['b2e'], f['b3e'], f['b4e']
    has_base      = f['has_base']
    # Month Ref Config: per-month base enable flags. Disabled bases are blanked
    # below so the grid matches the saved/exported output (which already gate).
    ref_active    = load_ref_active_flags(req.fy)
    month_in_filt = f['month_in_filt']
    fy_in         = f['fy_in']
    pm_filter     = f['pm_filter']
    st_filt       = f['st_filt']
    st_filt_sm    = f['st_filt_sm']
    cat_filt      = f['cat_filt']
    cat_filt_loc  = f['cat_filt_loc']
    seg_filt, div_filt, sub_filt = f['seg_filt'], f['div_filt'], f['sub_filt']
    hide = 'INNER' if req.hide_no_history else 'LEFT'

    def _mk(ents, col):
        return _mk_cond(ents, col)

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

    base_join_cols = ""
    if has_base:
        base_join_cols = """,
           b.b1_lysp_qty, b.b1_lysp_val, b.b1_lysp_gm, b.b1_act_qty, b.b1_act_val, b.b1_act_gm,
           b.b2_lysp_qty, b.b2_lysp_val, b.b2_lysp_gm, b.b2_act_qty, b.b2_act_val, b.b2_act_gm,
           b.b3_lysp_qty, b.b3_lysp_val, b.b3_lysp_gm, b.b3_act_qty, b.b3_act_val, b.b3_act_gm,
           b.b4_lysp_qty, b.b4_lysp_val, b.b4_lysp_gm, b.b4_act_qty, b.b4_act_val, b.b4_act_gm"""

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
        WHERE FY_YEAR = '{fy_clean}' AND FY_MONTH IN ({','.join(str(m) for m in plan_months)});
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
            ISNULL(sm.REF_STATE,'')  AS state,
            ISNULL(sm.REF_GRP_NEW,'') AS REF_GRP_NEW,
            ISNULL(sm.REF_GRP_OLD,'') AS REF_GRP_OLD,
            sm.OP_DATE AS st_op_date,
            CASE WHEN sm.OP_DATE IS NULL THEN 'OLD'
                 WHEN EOMONTH(sm.OP_DATE,1) < EOMONTH(mm.MONTH_DATE,-12) THEN 'OLD'
                 WHEN EOMONTH(sm.OP_DATE,1) = EOMONTH(mm.MONTH_DATE,-12) THEN 'OLD-1'  -- STAT ALGO.xlsx col R
                 ELSE 'NEW' END AS stat,
            sm.APF AS apf,
            mfb.LYSP_SALE_Q, mfb.LYSP_SALE_V, mfb.LYSP_GM_VAL,
            mfb.ACT_SALE_Q,  mfb.ACT_SALE_V,  mfb.ACT_GM_VAL
          FROM dbo.ST_MASTER sm WITH (NOLOCK)
          CROSS JOIN #month_meta mm
          CROSS JOIN plan_cats pc
          {hide} JOIN #mfb mfb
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

    def generate():
        conn = get_connection()
        cursor = conn.cursor()
        try:
            t0 = time.time()
            cursor.execute(setup_sql)
            # advance past non-result set stmts
            while cursor.description is None:
                if not cursor.nextset():
                    break
            # main SELECT
            cursor.execute(main_sql)
            # skip until we have a result set
            while cursor.description is None:
                if not cursor.nextset():
                    break
            cols = [d[0] for d in cursor.description]
            row_count = 0
            yield json.dumps({'__meta': True}) + '\n'
            buf = ''
            FLUSH = 65536
            from decimal import Decimal
            for row in cursor:
                row_count += 1
                d = dict(zip(cols, [
                    v.isoformat() if hasattr(v, 'isoformat') else
                    float(v) if isinstance(v, Decimal) else v
                    for v in row
                ]))
                # Blank disabled bases for this row's month so the grid matches
                # the saved/exported plan (Plan Qty is already gated client-side).
                if has_base and ref_active:
                    fl = ref_active.get(int(d.get('FY_MONTH') or 0), _ALL_FLAGS_ON)
                    for k in (1, 2, 3, 4):
                        if not fl.get(f'b{k}', True):
                            for sfx in ('lysp_qty', 'lysp_val', 'lysp_gm', 'act_qty', 'act_val', 'act_gm'):
                                d[f'b{k}_{sfx}'] = None
                buf += json.dumps(d) + '\n'
                if len(buf) >= FLUSH:
                    yield buf
                    buf = ''
            if buf:
                yield buf
            logger.info(f'[month-plan-agg] {int((time.time()-t0)*1000)}ms rows={row_count}')
            try:
                cursor.execute(cleanup_sql)
            except Exception:
                pass
        except Exception as ex:
            logger.error(f'[month-plan-agg] ERROR: {ex}', exc_info=True)
            yield json.dumps({'__error': str(ex)}) + '\n'
        finally:
            try: cursor.close()
            except Exception: pass
            try: conn.close()
            except Exception: pass

    return StreamingResponse(generate(), media_type='application/x-ndjson; charset=utf-8')


# ── Per-month SQL for export and save ─────────────────────────────────────────

def _per_month_sql(fy_clean, month, pm_filter, st_filt, st_filt_sm, cat_filt,
                   seg_filt, div_filt, sub_filt, cat_filt_loc):
    return f"""
        SET NOCOUNT ON;
        DROP TABLE IF EXISTS #mfb_exp; DROP TABLE IF EXISTS #month_meta_exp;

        SELECT r.FY_YEAR, r.FY_MONTH,
               MIN(r.MONTH_NAME) AS MONTH_NAME, MIN(r.MONTH_DATE) AS MONTH_DATE,
               r.ST_CD, r.MAJ_CAT,
               MIN(ISNULL(sm.ST_NM,''))            AS ST_NM,
               MIN(UPPER(ISNULL(sm.STATUS,'OLD'))) AS store_status,
               MIN(ISNULL(sm.REF_STATE,''))        AS state,
               MIN(ISNULL(sm.REF_GRP_NEW,''))      AS REF_GRP_NEW,
               MIN(ISNULL(sm.REF_GRP_OLD,''))      AS REF_GRP_OLD,
               MIN(sm.OP_DATE)                     AS st_op_date,
               MIN(sm.STATUS)                      AS stat,
               SUM(ISNULL(r.LYSP_SALE_Q, 0)) AS LYSP_SALE_Q,
               SUM(ISNULL(r.LYSP_SALE_V, 0)) AS LYSP_SALE_V,
               SUM(ISNULL(r.LYSP_GM_VAL, 0)) AS LYSP_GM_VAL,
               SUM(ISNULL(r.ACT_SALE_Q,  0)) AS ACT_SALE_Q,
               SUM(ISNULL(r.ACT_SALE_V,  0)) AS ACT_SALE_V,
               SUM(ISNULL(r.ACT_GM_VAL,  0)) AS ACT_GM_VAL
        INTO #mfb_exp
        FROM dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA r WITH (NOLOCK)
        INNER JOIN dbo.ST_MASTER sm WITH (NOLOCK) ON sm.ST_CD = r.ST_CD
        INNER JOIN (SELECT DISTINCT MAJ_CAT FROM dbo.PRODUCT_MASTER WITH (NOLOCK) {pm_filter}) pm ON pm.MAJ_CAT = r.MAJ_CAT
        WHERE r.FY_YEAR = '{fy_clean}' AND r.FY_MONTH = {month} {st_filt} {cat_filt}
        GROUP BY r.FY_YEAR, r.FY_MONTH, r.ST_CD, r.MAJ_CAT;
        CREATE INDEX IX_MFB_EXP ON #mfb_exp (ST_CD, MAJ_CAT, FY_MONTH);

        SELECT DISTINCT FY_MONTH, MONTH_NAME, MONTH_DATE
        INTO #month_meta_exp
        FROM dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA WITH (NOLOCK)
        WHERE FY_YEAR = '{fy_clean}' AND FY_MONTH = {month};

        DECLARE @month_yr NVARCHAR(20) = (
          SELECT TOP 1 UPPER(LEFT(DATENAME(MONTH, MONTH_DATE), 3)) + '-' + CAST(YEAR(MONTH_DATE) AS VARCHAR(4))
          FROM #month_meta_exp WHERE MONTH_DATE IS NOT NULL
        );

        ;WITH
        plan_cats AS (
          SELECT DISTINCT MAJ_CAT FROM dbo.PRODUCT_MASTER WITH (NOLOCK)
          WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> '' {seg_filt} {div_filt} {sub_filt} {cat_filt_loc}
        ),
        plan_data AS (
          SELECT sm.ST_CD, ISNULL(sm.ST_NM,'') AS ST_NM, pc.MAJ_CAT,
                 mm.FY_MONTH, mm.MONTH_NAME, mm.MONTH_DATE,
                 UPPER(ISNULL(sm.STATUS,'OLD')) AS store_status,
                 ISNULL(sm.REF_STATE,'') AS state,
                 ISNULL(sm.REF_GRP_NEW,'') AS REF_GRP_NEW,
                 ISNULL(sm.REF_GRP_OLD,'') AS REF_GRP_OLD,
                 sm.OP_DATE AS st_op_date,
                 CASE WHEN sm.OP_DATE IS NULL THEN 'OLD'
                      WHEN EOMONTH(sm.OP_DATE,1) < EOMONTH(mm.MONTH_DATE,-12) THEN 'OLD'
                      WHEN EOMONTH(sm.OP_DATE,1) = EOMONTH(mm.MONTH_DATE,-12) THEN 'OLD-1'  -- STAT ALGO.xlsx col R
                      ELSE 'NEW' END AS stat,
                 mfb.LYSP_SALE_Q, mfb.LYSP_SALE_V, mfb.LYSP_GM_VAL,
                 mfb.ACT_SALE_Q,  mfb.ACT_SALE_V,  mfb.ACT_GM_VAL
          FROM dbo.ST_MASTER sm WITH (NOLOCK)
          CROSS JOIN plan_cats pc
          CROSS JOIN #month_meta_exp mm
          LEFT JOIN #mfb_exp mfb
            ON  mfb.ST_CD    = sm.ST_CD
            AND mfb.FY_MONTH = mm.FY_MONTH
            AND mfb.MAJ_CAT  = pc.MAJ_CAT
            AND mfb.FY_YEAR  = '{fy_clean}'
          WHERE 1=1 {st_filt_sm}
        )
        SELECT p.*, prd.SEG AS seg, prd.DIV AS div_cat, prd.SUB_DIV AS sub_div,
               prd.SSN AS ssn, prd.ASP AS asp,
               rxl.RXL_VALUE AS rxl_value, rxl.LYSP_RXL AS lysp_rxl_value,
               smd.DISP_QTY AS disp_value
        FROM plan_data p
        LEFT JOIN dbo.PRODUCT_MASTER prd ON prd.MAJ_CAT = p.MAJ_CAT
        LEFT JOIN dbo.STORE_RXL rxl ON rxl.ST_CD = p.ST_CD AND rxl.MONTH_YEAR = @month_yr
        LEFT JOIN dbo.STORE_MONTH_DISP smd ON smd.ST_CD = p.ST_CD AND smd.MAJCAT = p.MAJ_CAT
          AND smd.MONTH_YEAR = @month_yr;

        DROP TABLE IF EXISTS #mfb_exp; DROP TABLE IF EXISTS #month_meta_exp;
    """


# ── MONTH-PLAN-EXPORT — xlsx binary ──────────────────────────────────────────

@router.post('/month-plan-export')
def month_plan_export(req: MonthPlanRequest):
    from openpyxl import Workbook
    from openpyxl.utils import get_column_letter

    f = _build_filters(req)
    fy_clean = f['fy_clean']
    b1e, b2e, b3e, b4e = f['b1e'], f['b2e'], f['b3e'], f['b4e']
    has_base = f['has_base']

    m_lakh        = float(req.lakh_factor or 100000)
    m_spec_stores = list(req.bgt_special_stores or ['HO25'])
    m_spec_divs   = list(req.bgt_special_divs   or ['KIDS'])
    m_days        = int(req.monthly_days or 30)
    m_str_q_div   = float(req.str_q_div or 120)
    min_lysp_pct  = float(req.min_lysp_pct if req.min_lysp_pct is not None else 80)   # 0 is valid
    cap_yms_map, cap_fallback, base_yms_maps, base_fallbacks = _build_cap_base_maps(req)
    min_rxl_yms_map, min_rxl_fallback = _build_min_rxl_map(req)
    ref_flags_fn = _make_ref_flags_fn(load_ref_active_flags(req.fy))

    # Pre-fetch base period aggregates once
    bases_map = {}
    if has_base:
        conn = get_connection()
        cursor = conn.cursor()
        try:
            fy_in = f['fy_in']
            bases_sql = f"""
                SELECT ST_CD, MAJ_CAT,
                  {_mk_cond(b1e,'LYSP_SALE_Q')} AS b1_lysp_qty, {_mk_cond(b1e,'LYSP_SALE_V')} AS b1_lysp_val,
                  {_mk_cond(b1e,'ACT_SALE_Q')}  AS b1_act_qty,  {_mk_cond(b1e,'ACT_SALE_V')}  AS b1_act_val,
                  {_mk_cond(b1e,'ACT_GM_VAL')}  AS b1_act_gm,
                  {_mk_cond(b2e,'LYSP_SALE_Q')} AS b2_lysp_qty, {_mk_cond(b2e,'LYSP_SALE_V')} AS b2_lysp_val,
                  {_mk_cond(b2e,'ACT_SALE_Q')}  AS b2_act_qty,  {_mk_cond(b2e,'ACT_SALE_V')}  AS b2_act_val,
                  {_mk_cond(b2e,'ACT_GM_VAL')}  AS b2_act_gm,
                  {_mk_cond(b3e,'LYSP_SALE_Q')} AS b3_lysp_qty, {_mk_cond(b3e,'LYSP_SALE_V')} AS b3_lysp_val,
                  {_mk_cond(b3e,'ACT_SALE_Q')}  AS b3_act_qty,  {_mk_cond(b3e,'ACT_SALE_V')}  AS b3_act_val,
                  {_mk_cond(b3e,'ACT_GM_VAL')}  AS b3_act_gm,
                  {_mk_cond(b4e,'LYSP_SALE_Q')} AS b4_lysp_qty, {_mk_cond(b4e,'LYSP_SALE_V')} AS b4_lysp_val,
                  {_mk_cond(b4e,'ACT_SALE_Q')}  AS b4_act_qty,  {_mk_cond(b4e,'ACT_SALE_V')}  AS b4_act_val,
                  {_mk_cond(b4e,'ACT_GM_VAL')}  AS b4_act_gm
                FROM dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA WITH (NOLOCK)
                WHERE FY_YEAR IN ({fy_in})
                GROUP BY ST_CD, MAJ_CAT
            """
            cursor.execute(bases_sql)
            for b in _rows_to_dicts(cursor):
                bases_map[f"{b['ST_CD']}|{b['MAJ_CAT']}"] = b
        finally:
            cursor.close(); conn.close()

    wb = Workbook()
    wb.remove(wb.active)
    t0 = time.time()

    conn = get_connection()
    cursor = conn.cursor()
    try:
        for month in f['plan_months']:
            sql = _per_month_sql(
                fy_clean, month, f['pm_filter'],
                f['st_filt'], f['st_filt_sm'], f['cat_filt'],
                f['seg_filt'], f['div_filt'], f['sub_filt'], f['cat_filt_loc'],
            )
            cursor.execute(sql)
            # navigate to result set
            while cursor.description is None:
                if not cursor.nextset(): break
            rows = _rows_to_dicts(cursor)
            if not rows:
                continue

            # merge base data
            if has_base:
                for r in rows:
                    b = bases_map.get(f"{r['ST_CD']}|{r['MAJ_CAT']}", {})
                    for bk in ('b1_lysp_qty','b1_lysp_val','b1_act_qty','b1_act_val','b1_act_gm',
                               'b2_lysp_qty','b2_lysp_val','b2_act_qty','b2_act_val','b2_act_gm',
                               'b3_lysp_qty','b3_lysp_val','b3_act_qty','b3_act_val','b3_act_gm',
                               'b4_lysp_qty','b4_lysp_val','b4_act_qty','b4_act_val','b4_act_gm'):
                        r[bk] = b.get(bk)

            maps = _compute_per_month(rows, b1e, b2e, b3e, b4e, min_lysp_pct,
                                       m_lakh, m_spec_stores, m_spec_divs, m_str_q_div, m_days,
                                       month_keyed=False,
                                       cap_yms_map=cap_yms_map, cap_fallback=cap_fallback,
                                       base_yms_maps=base_yms_maps, base_fallbacks=base_fallbacks,
                                       ref_flags_fn=ref_flags_fn,
                                       min_rxl_yms_map=min_rxl_yms_map, min_rxl_fallback=min_rxl_fallback)

            # sheet name
            r0 = rows[0]
            mn = r0.get('MONTH_NAME') or ''
            md = r0.get('MONTH_DATE')
            yr = md.year if md and hasattr(md, 'year') else ''
            sname = f'{mn}-{yr}' if (mn and yr) else mn or f'M{month}'
            if len(f['plan_months']) == 1:
                sname = 'Month Plan'
            ws = wb.create_sheet(title=sname[:31])

            helpers = maps['helpers']
            rev_lysp_qty2_for_row  = maps['rev_lysp_qty2_for_row']
            rev_bx_act_qty_for_row = maps['rev_bx_act_qty_for_row']
            sale_q_for_row         = maps['sale_q_for_row']
            gr_qty_for_row         = maps['gr_qty_for_row']
            gr_val_display_for_row = maps['gr_val_display_for_row']
            min_rxl_gr_qty_for_row = maps['min_rxl_gr_qty_for_row']

            # month-year string (same for all rows in this month)
            myr_str = _month_year_str(rows[0]) if rows else ''

            # Build column definitions — same ordering as JS
            col_defs = [
                ('ST_CD',        'Store Code',    lambda r: r.get('ST_CD')),
                ('ST_NM',        'Store Name',    lambda r: r.get('ST_NM')),
                ('store_status', 'Status',        lambda r: r.get('store_status')),
                ('state',        'State',         lambda r: r.get('state')),
                ('st_op_date',   'ST OP DATE',    lambda r: (r.get('st_op_date').strftime('%d %b %Y') if r.get('st_op_date') and hasattr(r.get('st_op_date'),'strftime') else '')),
                ('REF_GRP_NEW',  'Ref Grp New',   lambda r: r.get('REF_GRP_NEW')),
                ('REF_GRP_OLD',  'Ref Grp Old',   lambda r: r.get('REF_GRP_OLD')),
                ('seg',          'Segment',       lambda r: r.get('seg')),
                ('div_cat',      'Division',      lambda r: r.get('div_cat')),
                ('sub_div',      'Sub Division',  lambda r: r.get('sub_div')),
                ('MAJ_CAT',      'Category',      lambda r: r.get('MAJ_CAT')),
                ('ssn',          'Season',        lambda r: r.get('ssn')),
                ('asp',          'ASP',           lambda r: r.get('asp')),
                ('FY_MONTH',     'Month No',      lambda r: r.get('FY_MONTH')),
                ('MONTH_NAME',   'Month',         lambda r: r.get('MONTH_NAME')),
                ('month_year',   'Month-Year',    lambda r: myr_str),
            ]
            if b1e:
                col_defs += [
                    ('b1_lysp_qty',   'B1 LYSP Qty',    lambda r: r.get('b1_lysp_qty')),
                    ('b1_lysp_val',   'B1 LYSP Val',    lambda r: r.get('b1_lysp_val')),
                    ('rev_b1_act_qty','REV B1 Act Qty', lambda r: round((rev_bx_act_qty_for_row(r,1) or 0)*10)/10),
                    ('b1_act_qty',    'B1 Act Qty',     lambda r: r.get('b1_act_qty')),
                    ('b1_act_val',    'B1 Act VAL',     lambda r: r.get('b1_act_val')),
                    ('b1_act_gm',     'B1 ACT GM_V',    lambda r: r.get('b1_act_gm')),
                    ('b1_gr_pct',     'B1 GR%',         lambda r: gr_qty_for_row(r,1)),
                    ('b1_val_gr_pct', 'B1 VAL GR%',     lambda r: gr_val_display_for_row(r,1)),
                ]
            if b2e:
                col_defs += [
                    ('b2_lysp_qty',   'B2 LYSP Qty',    lambda r: r.get('b2_lysp_qty')),
                    ('b2_lysp_val',   'B2 LYSP Val',    lambda r: r.get('b2_lysp_val')),
                    ('rev_b2_act_qty','REV B2 Act Qty', lambda r: round((rev_bx_act_qty_for_row(r,2) or 0)*10)/10),
                    ('b2_act_qty',    'B2 Act Qty',     lambda r: r.get('b2_act_qty')),
                    ('b2_act_val',    'B2 Act VAL',     lambda r: r.get('b2_act_val')),
                    ('b2_act_gm',     'B2 ACT GM_V',    lambda r: r.get('b2_act_gm')),
                    ('b2_gr_pct',     'B2 GR%',         lambda r: gr_qty_for_row(r,2)),
                    ('b2_val_gr_pct', 'B2 VAL GR%',     lambda r: gr_val_display_for_row(r,2)),
                ]
            if b3e:
                col_defs += [
                    ('b3_lysp_qty',   'B3 LYSP Qty',    lambda r: r.get('b3_lysp_qty')),
                    ('b3_lysp_val',   'B3 LYSP Val',    lambda r: r.get('b3_lysp_val')),
                    ('rev_b3_act_qty','REV B3 Act Qty', lambda r: round((rev_bx_act_qty_for_row(r,3) or 0)*10)/10),
                    ('b3_act_qty',    'B3 Act Qty',     lambda r: r.get('b3_act_qty')),
                    ('b3_act_val',    'B3 Act VAL',     lambda r: r.get('b3_act_val')),
                    ('b3_act_gm',     'B3 ACT GM_V',    lambda r: r.get('b3_act_gm')),
                    ('b3_gr_pct',     'B3 GR%',         lambda r: gr_qty_for_row(r,3)),
                    ('b3_val_gr_pct', 'B3 VAL GR%',     lambda r: gr_val_display_for_row(r,3)),
                ]
            if b4e:
                col_defs += [
                    ('b4_lysp_qty',   'B4 LYSP Qty',    lambda r: r.get('b4_lysp_qty')),
                    ('b4_lysp_val',   'B4 LYSP Val',    lambda r: r.get('b4_lysp_val')),
                    ('rev_b4_act_qty','REV B4 Act Qty', lambda r: round((rev_bx_act_qty_for_row(r,4) or 0)*10)/10),
                    ('b4_act_qty',    'B4 Act Qty',     lambda r: r.get('b4_act_qty')),
                    ('b4_act_val',    'B4 Act VAL',     lambda r: r.get('b4_act_val')),
                    ('b4_act_gm',     'B4 ACT GM_V',    lambda r: r.get('b4_act_gm')),
                    ('b4_gr_pct',     'B4 GR%',         lambda r: gr_qty_for_row(r,4)),
                    ('b4_val_gr_pct', 'B4 VAL GR%',     lambda r: gr_val_display_for_row(r,4)),
                ]
            # Month Ref Config gating: blank MIN RXL GR% / MIN LYSP cells when their
            # per-month flag is OFF (mirrors BASE gating). Plan Qty already excludes them.
            _flag_on = lambda r, k: (ref_flags_fn(r) if ref_flags_fn else _ALL_FLAGS_ON).get(k, True)
            col_defs += [
                ('rev_lysp_qty_2','REV LYSP QTY-2',  lambda r: round((rev_lysp_qty2_for_row(r) or 0)*10)/10),
                ('rev_lysp_qty',  'REV LYSP QTY-1',  lambda r: round((rev_lysp_qty_for_row(r) or 0)*10)/10),
                ('LYSP_SALE_Q',   'LYSP Qty',         lambda r: r.get('LYSP_SALE_Q')),
                ('LYSP_SALE_V',   'LYSP Value',       lambda r: r.get('LYSP_SALE_V')),
                ('LYSP_GM_VAL',   'LYSP GM',          lambda r: r.get('LYSP_GM_VAL')),
                ('stat',          'STAT',             lambda r: r.get('stat')),
                ('rxl_value',     'BGT RXL',          lambda r: r.get('rxl_value')),
                ('lysp_rxl_value','LYSP RXL',         lambda r: r.get('lysp_rxl_value')),
                ('min_rxl_gr_qty','MIN RXL GR% QTY',  lambda r: round((min_rxl_gr_qty_for_row(r) or 0)*10)/10
                                            if _flag_on(r, 'min_rxl') else None),
                ('min_lysp_qty',  f'Min LYSP Qty ({min_lysp_pct}%)',
                                  lambda r: (rev_lysp_qty2_for_row(r) or 0) * (stat_min_lysp_pct(r, min_lysp_pct) / 100)
                                            if _flag_on(r, 'min_lysp') else None),
                ('min_lysp_val',  f'Min LYSP Val ({min_lysp_pct}%)',
                                  lambda r: ((rev_lysp_qty2_for_row(r) or 0) * (stat_min_lysp_pct(r, min_lysp_pct) / 100) * (r.get('asp') or 0))
                                            if _flag_on(r, 'min_lysp') else None),
            ]
            if b1e: col_defs.append(('b1_sale_q','B1 Sale-Q', lambda r: sale_q_for_row(r,1)))
            if b2e: col_defs.append(('b2_sale_q','B2 Sale-Q', lambda r: sale_q_for_row(r,2)))
            if b3e: col_defs.append(('b3_sale_q','B3 Sale-Q', lambda r: sale_q_for_row(r,3)))
            if b4e: col_defs.append(('b4_sale_q','B4 Sale-Q', lambda r: sale_q_for_row(r,4)))

            pvm = maps['plan_val_map']
            _pkey = maps['_pkey']

            col_defs += [
                ('plan_qty', 'Plan Qty', lambda r: (pvm.get(_pkey(r)) or {}).get('planQty', 0)),
                ('plan_val', 'Plan Val', lambda r: round((pvm.get(_pkey(r)) or {}).get('planQty',0)*(r.get('asp') or 0))),
                ('disp_value','DISP-QTY', lambda r: r.get('disp_value')),
            ]

            # append derived finals columns via closure
            def _make_derived_cols(maps_, m_lakh_, m_str_q_div_, m_days_, min_lysp_pct_):
                def _d(r):
                    return _derive_finals(r, maps_, m_lakh_, m_str_q_div_, m_days_, min_lysp_pct_)
                return [
                    ('bgt_avg_qty',    'BGT Sale Avg Qty',  lambda r: round(_d(r)['bgt']*10)/10),
                    ('bgt_avg_val',    'BGT Sale Avg Val',  lambda r: (round(_d(r)['bgt_v']) if (r.get('asp') or 0) > 0 else None)),
                    ('sale_with_str_q','Sale with Str Q',   lambda r: round(_d(r)['sale_str_q']*10)/10),
                    ('sale_with_str_v','Sale with Str V',   lambda r: round(_d(r)['sale_str_v']*10)/10),
                    ('wo_cap_qty',     'INTIAL SALE_Q',     lambda r: round(_d(r)['bgt']*10)/10),
                    ('wo_cap_val',     'INTIAL SALE_V',     lambda r: (round(_d(r)['bgt_v']) if (r.get('asp') or 0) > 0 else None)),
                    ('ret_final_v',    'Retail Final V',    lambda r: round(_d(r)['final_ret_v']*10)/10),
                    ('ret_final_q',    'Retail Final Q',    lambda r: round(_d(r)['final_ret_q']*10)/10),
                    ('wo_str_v',       'WO STR Final V',    lambda r: round(_d(r)['wo_str_v']*10)/10),
                    ('wo_str_q',       'WO STR Final Q',    lambda r: round(_d(r)['wo_str_q']*10)/10),
                    ('with_str_v',     'With STR Final V',  lambda r: round(_d(r)['with_str_v']*10)/10),
                    ('with_str_q',     'With STR Final Q',  lambda r: round(_d(r)['with_str_q']*10)/10),
                ]
            col_defs += _make_derived_cols(maps, m_lakh, m_str_q_div, m_days, min_lysp_pct)

            # Write header row
            headers = [c[1] for c in col_defs]
            ws.append(headers)
            ws.column_dimensions[get_column_letter(1)].width = 12

            # Write data rows
            for r in rows:
                row_vals = []
                for _, _, fn in col_defs:
                    try:
                        v = fn(r)
                        if v is None:
                            row_vals.append(None)
                        elif isinstance(v, float) and (v != v or not (v == v)):  # NaN
                            row_vals.append(None)
                        else:
                            row_vals.append(v)
                    except Exception:
                        row_vals.append(None)
                ws.append(row_vals)

            logger.info(f'[month-plan-export] M{month} sheet: {len(rows)} rows x {len(col_defs)} cols')

    finally:
        try: cursor.close()
        except Exception: pass
        try: conn.close()
        except Exception: pass

    label = f'M{f["plan_months"][0]}' if len(f['plan_months']) == 1 else fy_clean
    fname = f'MonthPlan_{fy_clean}_{label}.xlsx'
    buf = BytesIO()
    wb.save(buf)
    buf.seek(0)
    elapsed = int((time.time()-t0)*1000)
    logger.info(f'[month-plan-export] DONE {elapsed}ms | {len(f["plan_months"])} months')
    return Response(
        content=buf.read(),
        media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        headers={'Content-Disposition': f'attachment; filename="{fname}"'},
    )


# ── MONTH-PLAN-SAVE — compute + bulk insert ───────────────────────────────────

SAVE_COLS = [
    'FY','FY_MONTH','ST_CD','ST_NM','ST_OP_DATE','MAJ_CAT','SEG','DIV_CAT','SUB_DIV','SSN','ASP',
    'MONTH_NAME','MONTH_YEAR','STORE_STATUS','STATE','REF_GRP_NEW','REF_GRP_OLD',
    'B1_LYSP_QTY','B1_LYSP_VAL','B1_ACT_QTY','B1_ACT_VAL','B1_ACT_GM','REV_B1_ACT_QTY','B1_GR_PCT','B1_VAL_GR_PCT',
    'B2_LYSP_QTY','B2_LYSP_VAL','B2_ACT_QTY','B2_ACT_VAL','B2_ACT_GM','REV_B2_ACT_QTY','B2_GR_PCT','B2_VAL_GR_PCT',
    'B3_LYSP_QTY','B3_LYSP_VAL','B3_ACT_QTY','B3_ACT_VAL','B3_ACT_GM','REV_B3_ACT_QTY','B3_GR_PCT','B3_VAL_GR_PCT',
    'B4_LYSP_QTY','B4_LYSP_VAL','B4_ACT_QTY','B4_ACT_VAL','B4_ACT_GM','REV_B4_ACT_QTY','B4_GR_PCT','B4_VAL_GR_PCT',
    'REV_LYSP_QTY2','REV_LYSP_QTY1',
    'LYSP_SALE_Q','LYSP_SALE_V','LYSP_GM_VAL',
    'STAT','BGT_RXL','LYSP_RXL','MIN_RXL_GR_QTY','MIN_LYSP_QTY','MIN_LYSP_VAL',
    'B1_SALE_Q','B2_SALE_Q','B3_SALE_Q','B4_SALE_Q',
    'PLAN_QTY','PLAN_VAL','AVG_MIX_VAL','AVG_MIX_CNT_PCT','DISP_VALUE',
    'BGT_SALE_AVG_QTY','BGT_SALE_AVG_VAL',
    'SALE_WITH_STR_Q','SALE_WITH_STR_V',
    'INTIAL_SALE_Q','INTIAL_SALE_V',
    'RETAIL_FINAL_V','RETAIL_FINAL_Q',
    'WO_STR_FINAL_V','WO_STR_FINAL_Q',
    'WITH_STR_FINAL_Q','WITH_STR_FINAL_V',
    'SAVED_BY',
]

def _save_sql_for_month(fy_clean, month, pm_filter_full, st_filt_sm_save):
    return f"""
        SET NOCOUNT ON;
        DROP TABLE IF EXISTS #mfbs; DROP TABLE IF EXISTS #base_combos_s;
        DROP TABLE IF EXISTS #month_meta_s; DROP TABLE IF EXISTS #month_data_s;
        DROP TABLE IF EXISTS #plan_months_s; DROP TABLE IF EXISTS #rxl_save;
        DROP TABLE IF EXISTS #smd_save;

        SELECT sm.ST_CD, pm.MAJ_CAT,
               ISNULL(sm.ST_NM,'')            AS ST_NM,
               UPPER(ISNULL(sm.STATUS,'OLD')) AS store_status,
               ISNULL(sm.REF_STATE,'')        AS state,
               ISNULL(sm.REF_GRP_NEW,'')      AS REF_GRP_NEW,
               ISNULL(sm.REF_GRP_OLD,'')      AS REF_GRP_OLD,
               sm.OP_DATE                     AS st_op_date,
               sm.STATUS                      AS stat
        INTO #base_combos_s
        FROM dbo.ST_MASTER sm WITH (NOLOCK)
        CROSS JOIN (SELECT DISTINCT MAJ_CAT FROM dbo.PRODUCT_MASTER WITH (NOLOCK) {pm_filter_full}) pm
        {st_filt_sm_save};
        CREATE CLUSTERED INDEX IX_base_combos_s ON #base_combos_s (ST_CD, MAJ_CAT);

        SELECT TOP 1 FY_MONTH, MONTH_NAME, MONTH_DATE
        INTO #month_meta_s
        FROM dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA WITH (NOLOCK)
        WHERE FY_YEAR = '{fy_clean}' AND FY_MONTH = {month};

        SELECT ST_CD, MAJ_CAT,
               SUM(ISNULL(LYSP_SALE_Q,0)) AS LYSP_SALE_Q,
               SUM(ISNULL(LYSP_SALE_V,0)) AS LYSP_SALE_V,
               SUM(ISNULL(LYSP_GM_VAL,0)) AS LYSP_GM_VAL,
               SUM(ISNULL(ACT_SALE_Q, 0)) AS ACT_SALE_Q,
               SUM(ISNULL(ACT_SALE_V, 0)) AS ACT_SALE_V,
               SUM(ISNULL(ACT_GM_VAL, 0)) AS ACT_GM_VAL
        INTO #month_data_s
        FROM dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA WITH (NOLOCK)
        WHERE FY_YEAR = '{fy_clean}' AND FY_MONTH = {month}
        GROUP BY ST_CD, MAJ_CAT;
        CREATE CLUSTERED INDEX IX_month_data_s ON #month_data_s (ST_CD, MAJ_CAT);

        SELECT bc.ST_CD, bc.ST_NM, bc.MAJ_CAT,
               mm.FY_MONTH, mm.MONTH_NAME, mm.MONTH_DATE,
               bc.store_status, bc.state, bc.REF_GRP_NEW, bc.REF_GRP_OLD, bc.st_op_date,
               CASE WHEN bc.st_op_date IS NULL THEN 'OLD'
                    WHEN EOMONTH(bc.st_op_date,1) < EOMONTH(mm.MONTH_DATE,-12) THEN 'OLD'
                    WHEN EOMONTH(bc.st_op_date,1) = EOMONTH(mm.MONTH_DATE,-12) THEN 'OLD-1'  -- STAT ALGO.xlsx col R
                    ELSE 'NEW' END AS stat,
               ISNULL(md.LYSP_SALE_Q,0) AS LYSP_SALE_Q, ISNULL(md.LYSP_SALE_V,0) AS LYSP_SALE_V,
               ISNULL(md.LYSP_GM_VAL,0) AS LYSP_GM_VAL, ISNULL(md.ACT_SALE_Q, 0) AS ACT_SALE_Q,
               ISNULL(md.ACT_SALE_V, 0) AS ACT_SALE_V,  ISNULL(md.ACT_GM_VAL, 0) AS ACT_GM_VAL
        INTO #mfbs
        FROM #base_combos_s bc
        CROSS JOIN #month_meta_s mm
        LEFT JOIN #month_data_s md ON md.ST_CD=bc.ST_CD AND md.MAJ_CAT=bc.MAJ_CAT;
        CREATE CLUSTERED INDEX IX_mfbs ON #mfbs (FY_MONTH, ST_CD, MAJ_CAT);

        DROP TABLE #base_combos_s; DROP TABLE #month_meta_s; DROP TABLE #month_data_s;

        SELECT DISTINCT FY_MONTH, MONTH_DATE INTO #plan_months_s FROM #mfbs WHERE MONTH_DATE IS NOT NULL;

        SELECT rxl.ST_CD, pm.FY_MONTH, rxl.RXL_VALUE, rxl.LYSP_RXL
        INTO #rxl_save
        FROM dbo.STORE_RXL rxl WITH (NOLOCK)
        INNER JOIN #plan_months_s pm ON
          YEAR(rxl.MONTH_DATE)=YEAR(pm.MONTH_DATE) AND MONTH(rxl.MONTH_DATE)=MONTH(pm.MONTH_DATE);
        CREATE CLUSTERED INDEX IX_rxl_save ON #rxl_save (ST_CD, FY_MONTH);

        SELECT smd.ST_CD, smd.MAJCAT, smd.DISP_QTY, pm.FY_MONTH
        INTO #smd_save
        FROM dbo.STORE_MONTH_DISP smd WITH (NOLOCK)
        INNER JOIN #plan_months_s pm ON
          smd.MONTH_YEAR = UPPER(LEFT(DATENAME(MONTH, pm.MONTH_DATE), 3)) + '-' + CAST(YEAR(pm.MONTH_DATE) AS VARCHAR(4));
        CREATE CLUSTERED INDEX IX_smd_save ON #smd_save (ST_CD, MAJCAT, FY_MONTH);

        SELECT p.ST_CD, p.ST_NM, p.MAJ_CAT, p.FY_MONTH, p.MONTH_NAME, p.MONTH_DATE,
               p.store_status, p.state, p.REF_GRP_NEW, p.REF_GRP_OLD, p.st_op_date, p.stat,
               p.LYSP_SALE_Q, p.LYSP_SALE_V, p.LYSP_GM_VAL, p.ACT_SALE_Q, p.ACT_SALE_V, p.ACT_GM_VAL,
               prd.SEG AS seg, prd.DIV AS div_cat, prd.SUB_DIV AS sub_div,
               prd.SSN AS ssn, prd.ASP AS asp,
               rxl.RXL_VALUE AS rxl_value, rxl.LYSP_RXL AS lysp_rxl_value,
               smd.DISP_QTY AS disp_value
        FROM #mfbs p
        LEFT JOIN dbo.PRODUCT_MASTER prd ON prd.MAJ_CAT = p.MAJ_CAT
        LEFT JOIN #rxl_save rxl ON rxl.ST_CD=p.ST_CD AND rxl.FY_MONTH=p.FY_MONTH
        LEFT JOIN #smd_save smd ON smd.ST_CD=p.ST_CD AND smd.MAJCAT=p.MAJ_CAT AND smd.FY_MONTH=p.FY_MONTH
        ORDER BY p.ST_CD, p.MAJ_CAT;

        DROP TABLE IF EXISTS #mfbs; DROP TABLE IF EXISTS #plan_months_s;
        DROP TABLE IF EXISTS #rxl_save; DROP TABLE IF EXISTS #smd_save;
    """


@router.post('/month-plan-save')
def month_plan_save(req: MonthPlanRequest):
    t0 = time.time()
    f  = _build_filters(req)
    fy_clean     = f['fy_clean']
    plan_months  = f['plan_months']
    b1e, b2e, b3e, b4e = f['b1e'], f['b2e'], f['b3e'], f['b4e']
    has_base     = f['has_base']
    saved_by     = req.saved_by or 'system'

    m_lakh        = float(req.lakh_factor or 100000)
    m_spec_stores = list(req.bgt_special_stores or ['HO25'])
    m_spec_divs   = list(req.bgt_special_divs   or ['KIDS'])
    m_days        = int(req.monthly_days or 30)
    m_str_q_div   = float(req.str_q_div or 120)
    min_lysp_pct  = float(req.min_lysp_pct if req.min_lysp_pct is not None else 80)   # 0 is valid
    cap_yms_map, cap_fallback, base_yms_maps, base_fallbacks = _build_cap_base_maps(req)
    min_rxl_yms_map, min_rxl_fallback = _build_min_rxl_map(req)
    ref_flags_fn = _make_ref_flags_fn(load_ref_active_flags(req.fy))

    st_cds   = req.st_cds or []
    maj_cats = req.maj_cats or []
    segs     = req.segs or []
    divs     = req.divs or []
    sub_divs = req.sub_divs or []

    pm_cat_filt = ("AND MAJ_CAT IN (" + ','.join(f"'{_san(c)}'" for c in maj_cats) + ")") if maj_cats else ''
    pm_filter_full = f"WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> '' {f['seg_filt']} {f['div_filt']} {f['sub_filt']} {pm_cat_filt}"
    st_filt_sm_save = (("WHERE sm.ST_CD IN (" + ','.join(f"'{_san(s)}'" for s in st_cds) + ")")
                       if st_cds else '')

    # Pre-fetch bases
    bases_map = {}
    if has_base:
        conn = get_connection(); cursor = conn.cursor()
        try:
            fy_in = f['fy_in']
            cursor.execute(f"""
                SELECT ST_CD, MAJ_CAT,
                  {_mk_cond(b1e,'LYSP_SALE_Q')} AS b1_lysp_qty, {_mk_cond(b1e,'LYSP_SALE_V')} AS b1_lysp_val,
                  {_mk_cond(b1e,'ACT_SALE_Q')}  AS b1_act_qty,  {_mk_cond(b1e,'ACT_SALE_V')}  AS b1_act_val,
                  {_mk_cond(b1e,'ACT_GM_VAL')}  AS b1_act_gm,
                  {_mk_cond(b2e,'LYSP_SALE_Q')} AS b2_lysp_qty, {_mk_cond(b2e,'LYSP_SALE_V')} AS b2_lysp_val,
                  {_mk_cond(b2e,'ACT_SALE_Q')}  AS b2_act_qty,  {_mk_cond(b2e,'ACT_SALE_V')}  AS b2_act_val,
                  {_mk_cond(b2e,'ACT_GM_VAL')}  AS b2_act_gm,
                  {_mk_cond(b3e,'LYSP_SALE_Q')} AS b3_lysp_qty, {_mk_cond(b3e,'LYSP_SALE_V')} AS b3_lysp_val,
                  {_mk_cond(b3e,'ACT_SALE_Q')}  AS b3_act_qty,  {_mk_cond(b3e,'ACT_SALE_V')}  AS b3_act_val,
                  {_mk_cond(b3e,'ACT_GM_VAL')}  AS b3_act_gm,
                  {_mk_cond(b4e,'LYSP_SALE_Q')} AS b4_lysp_qty, {_mk_cond(b4e,'LYSP_SALE_V')} AS b4_lysp_val,
                  {_mk_cond(b4e,'ACT_SALE_Q')}  AS b4_act_qty,  {_mk_cond(b4e,'ACT_SALE_V')}  AS b4_act_val,
                  {_mk_cond(b4e,'ACT_GM_VAL')}  AS b4_act_gm
                FROM dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA WITH (NOLOCK)
                WHERE FY_YEAR IN ({fy_in})
                GROUP BY ST_CD, MAJ_CAT
            """)
            for b in _rows_to_dicts(cursor):
                bases_map[f"{b['ST_CD']}|{b['MAJ_CAT']}"] = b
        finally:
            cursor.close(); conn.close()

    # DELETE existing rows for this FY + months
    conn = get_connection(); cursor = conn.cursor()
    try:
        cursor.execute(
            f"DELETE FROM dbo.MONTH_PLAN_RESULT WHERE FY=? AND FY_MONTH IN ({','.join(str(m) for m in plan_months)})",
            (fy_clean,)
        )
        conn.commit()

        total_saved = 0
        ph = ', '.join(['?'] * len(SAVE_COLS))
        insert_sql = f"INSERT INTO dbo.MONTH_PLAN_RESULT ({', '.join(SAVE_COLS)}) VALUES ({ph})"

        for month in plan_months:
            sql = _save_sql_for_month(fy_clean, month, pm_filter_full, st_filt_sm_save)
            cursor.execute(sql)
            # advance to result set
            while cursor.description is None:
                if not cursor.nextset(): break
            rows = _rows_to_dicts(cursor)
            if not rows:
                continue

            if has_base:
                for r in rows:
                    b = bases_map.get(f"{r['ST_CD']}|{r['MAJ_CAT']}", {})
                    for bk in ('b1_lysp_qty','b1_lysp_val','b1_act_qty','b1_act_val','b1_act_gm',
                               'b2_lysp_qty','b2_lysp_val','b2_act_qty','b2_act_val','b2_act_gm',
                               'b3_lysp_qty','b3_lysp_val','b3_act_qty','b3_act_val','b3_act_gm',
                               'b4_lysp_qty','b4_lysp_val','b4_act_qty','b4_act_val','b4_act_gm'):
                        r[bk] = b.get(bk)

            maps = _compute_per_month(rows, b1e, b2e, b3e, b4e, min_lysp_pct,
                                       m_lakh, m_spec_stores, m_spec_divs, m_str_q_div, m_days,
                                       month_keyed=True,
                                       cap_yms_map=cap_yms_map, cap_fallback=cap_fallback,
                                       base_yms_maps=base_yms_maps, base_fallbacks=base_fallbacks,
                                       ref_flags_fn=ref_flags_fn,
                                       min_rxl_yms_map=min_rxl_yms_map, min_rxl_fallback=min_rxl_fallback)

            batch_rows = []
            for r in rows:
                d = _derive_finals(r, maps, m_lakh, m_str_q_div, m_days, min_lysp_pct)
                asp_v    = r.get('asp') or 0
                rev2     = d['rev2']
                plan_qty = d['plan_qty']
                plan_val = asp_v * plan_qty      # 0 when ASP = 0, never NULL
                myr      = _month_year_str(r)
                # Month Ref Config gating for MIN RXL GR% / MIN LYSP output columns.
                _fl = (ref_flags_fn(r) if ref_flags_fn else _ALL_FLAGS_ON) or _ALL_FLAGS_ON

                batch_rows.append((
                    fy_clean,
                    r.get('FY_MONTH'),
                    _to_s(r.get('ST_CD')),
                    _to_s(r.get('ST_NM')),
                    r.get('st_op_date') or None,
                    _to_s(r.get('MAJ_CAT')),
                    _to_s(r.get('seg')),
                    _to_s(r.get('div_cat')),
                    _to_s(r.get('sub_div')),
                    _to_s(r.get('ssn')),
                    _to_d(asp_v),
                    _to_s(r.get('MONTH_NAME')),
                    _to_s(myr),
                    _to_s(r.get('store_status')),
                    _to_s(r.get('state')),
                    _to_s(r.get('REF_GRP_NEW')),
                    _to_s(r.get('REF_GRP_OLD')),
                    # B1
                    _to_d(r.get('b1_lysp_qty') if b1e else None),
                    _to_d(r.get('b1_lysp_val') if b1e else None),
                    _to_d(r.get('b1_act_qty')  if b1e else None),
                    _to_d(r.get('b1_act_val')  if b1e else None),
                    _to_d(r.get('b1_act_gm')   if b1e else None),
                    _to_d(maps['rev_bx_act_qty_for_row'](r, 1) if b1e else None),
                    _to_d(maps['gr_qty_for_row'](r, 1) if b1e else None),
                    _to_d(maps['gr_val_display_for_row'](r, 1) if b1e else None),
                    # B2
                    _to_d(r.get('b2_lysp_qty') if b2e else None),
                    _to_d(r.get('b2_lysp_val') if b2e else None),
                    _to_d(r.get('b2_act_qty')  if b2e else None),
                    _to_d(r.get('b2_act_val')  if b2e else None),
                    _to_d(r.get('b2_act_gm')   if b2e else None),
                    _to_d(maps['rev_bx_act_qty_for_row'](r, 2) if b2e else None),
                    _to_d(maps['gr_qty_for_row'](r, 2) if b2e else None),
                    _to_d(maps['gr_val_display_for_row'](r, 2) if b2e else None),
                    # B3
                    _to_d(r.get('b3_lysp_qty') if b3e else None),
                    _to_d(r.get('b3_lysp_val') if b3e else None),
                    _to_d(r.get('b3_act_qty')  if b3e else None),
                    _to_d(r.get('b3_act_val')  if b3e else None),
                    _to_d(r.get('b3_act_gm')   if b3e else None),
                    _to_d(maps['rev_bx_act_qty_for_row'](r, 3) if b3e else None),
                    _to_d(maps['gr_qty_for_row'](r, 3) if b3e else None),
                    _to_d(maps['gr_val_display_for_row'](r, 3) if b3e else None),
                    # B4
                    _to_d(r.get('b4_lysp_qty') if b4e else None),
                    _to_d(r.get('b4_lysp_val') if b4e else None),
                    _to_d(r.get('b4_act_qty')  if b4e else None),
                    _to_d(r.get('b4_act_val')  if b4e else None),
                    _to_d(r.get('b4_act_gm')   if b4e else None),
                    _to_d(maps['rev_bx_act_qty_for_row'](r, 4) if b4e else None),
                    _to_d(maps['gr_qty_for_row'](r, 4) if b4e else None),
                    _to_d(maps['gr_val_display_for_row'](r, 4) if b4e else None),
                    # REV LYSP
                    _to_d(rev2),
                    _to_d(rev_lysp_qty_for_row(r)),
                    _to_d(r.get('LYSP_SALE_Q')),
                    _to_d(r.get('LYSP_SALE_V')),
                    _to_d(r.get('LYSP_GM_VAL')),
                    _to_s(r.get('stat')),
                    _to_d(r.get('rxl_value')),
                    _to_d(r.get('lysp_rxl_value')),
                    _to_d(maps['min_rxl_gr_qty_for_row'](r) if _fl.get('min_rxl', True) else None),
                    _to_d((rev2 * (stat_min_lysp_pct(r, min_lysp_pct) / 100)) if _fl.get('min_lysp', True) else None),
                    _to_d((rev2 * (stat_min_lysp_pct(r, min_lysp_pct) / 100) * asp_v) if _fl.get('min_lysp', True) else None),
                    # Sale-Q per base
                    _to_d(maps['sale_q_for_row'](r, 1) if b1e else None),
                    _to_d(maps['sale_q_for_row'](r, 2) if b2e else None),
                    _to_d(maps['sale_q_for_row'](r, 3) if b3e else None),
                    _to_d(maps['sale_q_for_row'](r, 4) if b4e else None),
                    # Plan
                    _to_d(plan_qty),
                    _to_d(plan_val),
                    _to_d(d['avg_mix_v']),
                    _to_d(d['avg_mix_cnt_pct']),
                    _to_d(r.get('disp_value')),
                    # BGT / SALE_WITH / INTIAL
                    _to_d(d['new_bgt_sale_avg_qty']),
                    _to_d(d['new_bgt_sale_avg_val'] if d['new_bgt_sale_avg_val'] > 0 else None),
                    _to_d(d['sale_str_q']),
                    _to_d(d['sale_str_v']),
                    _to_d(d['new_init_sale_q']),
                    _to_d(d['new_init_sale_v']),
                    # Finals
                    _to_d(d['final_ret_v']),
                    _to_d(d['final_ret_q']),
                    _to_d(d['wo_str_v']),
                    _to_d(d['wo_str_q']),
                    _to_d(d['with_str_q']),
                    _to_d(d['with_str_v']),
                    saved_by,
                ))

            BATCH = 500
            for i in range(0, len(batch_rows), BATCH):
                cursor.executemany(insert_sql, batch_rows[i:i+BATCH])
                conn.commit()
            total_saved += len(batch_rows)
            logger.info(f'[month-plan-save] month={month} rows={len(batch_rows)}')

        # Save log
        duration_ms = int((time.time()-t0)*1000)
        cursor.execute(
            """INSERT INTO dbo.MONTH_PLAN_SAVE_LOG
               (FY, MONTHS, FILTER_JSON, ROW_COUNT, DURATION_MS, SAVED_BY)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (fy_clean,
             ','.join(str(m) for m in plan_months),
             json.dumps({'st_cds': st_cds, 'maj_cats': maj_cats,
                         'segs': segs, 'divs': divs, 'sub_divs': sub_divs}),
             total_saved, duration_ms, saved_by)
        )
        conn.commit()
        logger.info(f'[month-plan-save] {total_saved} rows in {duration_ms}ms by {saved_by}')
        return {'rows_saved': total_saved, 'duration_ms': duration_ms}

    except Exception as ex:
        logger.error(f'[month-plan-save] ERROR: {ex}', exc_info=True)
        raise
    finally:
        try: cursor.close()
        except Exception: pass
        try: conn.close()
        except Exception: pass
