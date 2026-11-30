"""
Week Plan Export Rows route — port of month_plan_export_rows.py at FY_WEEK granularity
  POST /compute/week-plan-export-rows → compute from body rows + return xlsx binary

Accepts pre-fetched body rows OR re-queries the DB (same SQL as week-plan-agg) when
rows is None. Builds one xlsx sheet per week, weekly headers (Week / Week Label, no
Month No/Month/Month-Year), no DISP-VAL money column. Excel format: xlsx (openpyxl).
Reuses the canonical week compute (_compute_maps / _build_data_tuple) and the sheet
builder from week_plan.py — single source of truth, zero algorithm drift.
"""
import logging
import time
from io import BytesIO
from typing import Any, Dict, List, Optional

import openpyxl
from fastapi import APIRouter, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel

from ..db import load_week_ref_active_flags
from .week_plan_rows import (
    W_DAYS, _make_ref_flags_fn,
    _parse_weeks, _norm_wk_entries, _norm_sql_b_entries, _norm_week_row,
    _fetch_week_ref_rows, _build_cap_base_maps, _build_min_rxl_map,
    _compute_maps,
)
from .week_plan import _build_week_sheet

logger = logging.getLogger(__name__)
router = APIRouter()


class WkBEntry(BaseModel):
    fy: str
    weeks: List[Any]


class WkExportRowsRequest(BaseModel):
    fy: str
    weeks: List[Any]
    rows: Optional[List[Dict[str, Any]]] = None  # if None, backend re-queries from DB
    b1_entries: Optional[List[WkBEntry]] = []
    b2_entries: Optional[List[WkBEntry]] = []
    b3_entries: Optional[List[WkBEntry]] = []
    b4_entries: Optional[List[WkBEntry]] = []
    # filter fields — needed when rows is None (server-side DB fetch)
    st_cds:    Optional[List[str]] = []
    maj_cats:  Optional[List[str]] = []
    segs:      Optional[List[str]] = []
    divs:      Optional[List[str]] = []
    sub_divs:  Optional[List[str]] = []
    hide_no_history: Optional[bool] = False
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


@router.post('/week-plan-export-rows')
def week_plan_export_rows(req: WkExportRowsRequest):
    """
    Export xlsx from pre-fetched body rows — same formula computation as
    week-plan-export but reads rows from body instead of SQL (DB-fetch fallback
    when rows is None). Port of JS /month-plan-export-rows.
    """
    if not req.fy or not req.weeks:
        raise HTTPException(400, 'fy and weeks required')

    fy_clean   = str(req.fy).replace("'", '')
    plan_weeks = _parse_weeks(req.weeks)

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

    cap_yws_map, cap_fallback, base_yws_maps, base_fallbacks = _build_cap_base_maps(req)
    min_rxl_yws_map, min_rxl_fallback = _build_min_rxl_map(req)
    ref_flags_fn = _make_ref_flags_fn(load_week_ref_active_flags(req.fy))

    b1e = _norm_wk_entries(req.b1_entries)
    b2e = _norm_wk_entries(req.b2_entries)
    b3e = _norm_wk_entries(req.b3_entries)
    b4e = _norm_wk_entries(req.b4_entries)

    if req.rows is not None:
        raw_rows = req.rows
    else:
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
    rows = [_norm_week_row(r) for r in raw_rows]

    (helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
     m_y_map, m_bgt_map, m_store_bgt_val_sum,
     m_store_bgt_sale_avg_sum) = _compute_maps(
        rows, b1e, b2e, b3e, b4e, min_lysp_yws_map, min_lysp_fallback,
        m_lakh, m_spec_stores, m_spec_divs, m_days, fy_yr=_fy_yr,
        cap_yws_map=cap_yws_map, cap_fallback=cap_fallback,
        base_yws_maps=base_yws_maps, base_fallbacks=base_fallbacks, ref_flags_fn=ref_flags_fn,
        min_rxl_yws_map=min_rxl_yws_map, min_rxl_fallback=min_rxl_fallback)

    # Bundle the maps the same way _prep() does so _build_week_sheet can consume them.
    P = dict(
        fy_clean=fy_clean, plan_weeks=plan_weeks,
        b1e=b1e, b2e=b2e, b3e=b3e, b4e=b4e,
        m_lakh=m_lakh, m_str_q_div=m_str_q_div, m_days=m_days,
        min_lysp_fallback=min_lysp_fallback, min_lysp_yws_map=min_lysp_yws_map,
        fy_yr=_fy_yr, ref_flags_fn=ref_flags_fn,
        helpers=helpers, m_plan_val=m_plan_val, m_avg_mix_val=m_avg_mix_val,
        m_store_avg_mix_sum=m_store_avg_mix_sum, m_bgt_map=m_bgt_map,
        m_store_bgt_val_sum=m_store_bgt_val_sum,
        m_store_bgt_sale_avg_sum=m_store_bgt_sale_avg_sum,
    )

    b_entries  = [b1e, b2e, b3e, b4e]
    b_labels   = ['B1', 'B2', 'B3', 'B4']
    b_prefixes = ['b1', 'b2', 'b3', 'b4']

    t0 = time.time()
    wb = openpyxl.Workbook(write_only=True)

    by_week: Dict[int, List[Dict]] = {}
    for r in rows:
        wk = int(r.get('FY_WEEK') or r.get('week') or 0)
        by_week.setdefault(wk, []).append(r)

    for wk in sorted(by_week.keys()):
        title = f"WK-{str(wk).zfill(2)}"
        ws = wb.create_sheet(title=title[:31])
        _build_week_sheet(ws, by_week[wk], P, b_entries, b_labels, b_prefixes, min_lysp_fallback)

    if not by_week:
        wb.create_sheet(title='Week Plan')

    buf = BytesIO()
    wb.save(buf)
    buf.seek(0)
    xlsx_bytes = buf.read()

    label = f"W{plan_weeks[0]}" if len(plan_weeks) == 1 else fy_clean
    filename = f"WeekPlan_{fy_clean}_{label}.xlsx"
    logger.info(f'[week-plan-export-rows] {len(rows)} rows → {len(xlsx_bytes)//1024}KB '
                f'xlsx ({int((time.time()-t0)*1000)}ms)')
    return Response(
        content=xlsx_bytes,
        media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        headers={'Content-Disposition': f'attachment; filename="{filename}"'},
    )
