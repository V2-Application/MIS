"""
month_plan_algo.py — Shared algorithm helpers for Month Plan routes.

Imported by both month_plan.py (generate/export/save via SQL) and
month_plan_rows.py (save-rows/stage via POST body).

Any change to the core formula lives here once and applies everywhere.
"""
import calendar
import math
from datetime import date as dt_date

_MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']


# ── Scalar helpers ─────────────────────────────────────────────────────────────

def _to_d(v):
    """Coerce to float; return None for null/non-finite."""
    if v is None:
        return None
    try:
        f = float(v)
        return None if not math.isfinite(f) else f
    except (TypeError, ValueError):
        return None


def _to_s(v, maxlen=100):
    return None if v is None else str(v)[:maxlen]


def _days_for_row(r, default=30):
    """Number of calendar days in the month of MONTH_DATE."""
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
    """Return e.g. 'Apr-2025' from MONTH_DATE."""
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


def _norm_entries(entries):
    """Normalise base-period entries (handles both Pydantic models and plain dicts)."""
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


# ── Core per-row finals computation ───────────────────────────────────────────

def compute_row_finals(rxl_v, bgt_sale_avg_val, store_bgt_avg_sum,
                       asp, min_lys_v, disp_v, row_days,
                       plan_qty, avg_mix_v, store_avg,
                       stat, m_lakh, m_str_q_div,
                       suppress_sale_str=False):
    """
    Compute all final derived columns for one row.

    Parameters
    ----------
    rxl_v                : BGT RXL value (in lakhs)
    bgt_sale_avg_val     : BGT_SALE_AVG_VAL for this row (absolute ₹, no fallback)
    store_bgt_avg_sum    : SUMIFS(BGT_SALE_AVG_VAL, ST_CD, MONTH_YEAR) — used by both Retail Final V and WO STR Final V
    asp                  : ASP for this row
    min_lys_v            : min LYSP value floor (rev_lysp2 × lysp_pct% × ASP)
    disp_v               : DISP_QTY for this row
    row_days             : calendar days in plan month
    plan_qty             : PLAN_QTY
    avg_mix_v            : avg mix value (AVERAGEIFS planVal by REF_GRP/MAJ_CAT/STATE)
    store_avg            : sum of avg_mix_v across all categories for this store-month
    stat                 : effective store status ('OLD', 'NEW', 'UPC')
    m_lakh               : lakh factor (100000)
    m_str_q_div          : str qty divisor (120)
    suppress_sale_str    : if True, force sale_str_q/v to 0 (all ref_cfg flags off)

    Returns dict with all computed values.
    """
    # ── Retail Final V/Q ──────────────────────────────────────────────────────
    # Excel: IFERROR(BGT_SALE_AVG_VAL/SUMIFS(BGT_SALE_AVG_VAL,ST_CD,MONTH_YEAR),0)
    #        × MAX(BGT_RXL×10^5, SUMIFS(BGT_SALE_AVG_VAL,ST_CD,MONTH_YEAR))
    if store_bgt_avg_sum == 0:
        final_ret_v = 0.0
    else:
        share = bgt_sale_avg_val / store_bgt_avg_sum
        final_ret_v = share * max(rxl_v * m_lakh, store_bgt_avg_sum, 0)
    final_ret_q = final_ret_v / asp if asp > 0 else 0.0

    # ── WO STR Final V/Q ──────────────────────────────────────────────────────
    # Excel: IF(BGT_RXL>0, MAX(IFERROR(BGT_SALE_AVG_VAL/SUMIFS(BGT_SALE_AVG_VAL,ST_CD,MONTH_YEAR),0)*MAX(BGT_RXL×10^5,0), Min LYSP Val), 0)
    wo_str_share = (bgt_sale_avg_val / store_bgt_avg_sum) if store_bgt_avg_sum > 0 else 0.0
    wo_str_v = 0.0 if rxl_v <= 0 else max(wo_str_share * rxl_v * m_lakh, min_lys_v, 0)
    wo_str_q = wo_str_v / asp if asp > 0 else 0.0

    # ── Sale STR / With STR ───────────────────────────────────────────────────
    # Excel: SALE_WITH_STR_Q = IF(BGT_SALE_AVG_QTY > 0, 0, 1) x (DISP_QTY / div x days),
    # and 0 whenever BGT_RXL is 0 (WO_STR is already 0 there — see above).
    new_bgt_sale_avg_qty = bgt_sale_avg_val / asp if asp > 0 else 0.0
    if suppress_sale_str or new_bgt_sale_avg_qty > 0 or rxl_v <= 0:
        sale_str_q = 0.0
        sale_str_v = 0.0
    else:
        sale_str_q = (disp_v / m_str_q_div if disp_v > 0 else 0.0) * row_days
        sale_str_v = sale_str_q * asp
    with_str_q = max(sale_str_q, wo_str_q)
    with_str_v = max(wo_str_v, sale_str_v)

    # ── BGT Sale Avg / Initial Sale ───────────────────────────────────────────
    avg_mix_cnt_pct = avg_mix_v / store_avg if store_avg > 0 else 0.0
    new_init_sale_v = bgt_sale_avg_val if bgt_sale_avg_val > 0 else sale_str_v
    new_init_sale_q = new_init_sale_v / asp if asp > 0 else 0.0

    return dict(
        final_ret_v=final_ret_v,
        final_ret_q=final_ret_q,
        wo_str_v=wo_str_v,
        wo_str_q=wo_str_q,
        sale_str_q=sale_str_q,
        sale_str_v=sale_str_v,
        with_str_q=with_str_q,
        with_str_v=with_str_v,
        avg_mix_cnt_pct=avg_mix_cnt_pct,
        new_bgt_sale_avg_val=bgt_sale_avg_val,
        new_bgt_sale_avg_qty=new_bgt_sale_avg_qty,
        new_init_sale_v=new_init_sale_v,
        new_init_sale_q=new_init_sale_q,
    )
