"""
aks_week_plan_export_rows.py — AKASH SIR MODULE (P2) : weekly xlsx from body rows.

Data-access port of ``routes/week_plan_export_rows.py``:
  POST /week-plan-export-rows → xlsx built from pre-fetched body rows, or from
                                Snowflake when ``rows`` is null.

Read-only. The only line that changed from the original is which function
fetches the fallback rows: ``_fetch_week_ref_rows`` (SQL Server) became
``fetch_week_ref_rows_sf`` (Snowflake). The sheet builder, the compute maps and
the parameter parsing are all imported, so an edit to the weekly spreadsheet
lands here automatically instead of needing to be remembered twice.
"""
from __future__ import annotations

import logging
import time
from io import BytesIO
from typing import Any, Dict, List, Optional

import openpyxl
from fastapi import APIRouter, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel

from .week_plan_rows import _parse_weeks, _norm_sql_b_entries, _norm_week_row
from .week_plan import _build_week_sheet
from .aks_week_plan_rows import _require_sf_target, _prep_maps, fetch_week_ref_rows_sf

logger = logging.getLogger(__name__)
router = APIRouter()


class WkBEntry(BaseModel):
    fy: str
    weeks: List[Any]


class AksWkExportRowsRequest(BaseModel):
    fy: str
    weeks: List[Any]
    rows: Optional[List[Dict[str, Any]]] = None  # None → read from Snowflake
    b1_entries: Optional[List[WkBEntry]] = []
    b2_entries: Optional[List[WkBEntry]] = []
    b3_entries: Optional[List[WkBEntry]] = []
    b4_entries: Optional[List[WkBEntry]] = []
    st_cds: Optional[List[str]] = []
    maj_cats: Optional[List[str]] = []
    segs: Optional[List[str]] = []
    divs: Optional[List[str]] = []
    sub_divs: Optional[List[str]] = []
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
    aks_target: Optional[str] = None


@router.post('/week-plan-export-rows')
def aks_week_plan_export_rows(req: AksWkExportRowsRequest):
    """xlsx from body rows — identical maths to /week-plan-export, different input.

    ``rows is not None`` (including an empty list) means "use exactly these";
    only ``null`` triggers the Snowflake read. That distinction is the original's
    and it matters: an empty list is a legitimate "nothing matched the filter".
    """
    _require_sf_target(req.aks_target)
    if not req.fy or not req.weeks:
        raise HTTPException(400, 'fy and weeks required')

    fy_clean = str(req.fy).replace("'", '')
    plan_weeks = _parse_weeks(req.weeks)

    if req.rows is not None:
        raw_rows = req.rows
    else:
        raw_rows = fetch_week_ref_rows_sf(
            fy_clean, plan_weeks,
            _norm_sql_b_entries(req.b1_entries),
            _norm_sql_b_entries(req.b2_entries),
            _norm_sql_b_entries(req.b3_entries),
            _norm_sql_b_entries(req.b4_entries),
            list(req.st_cds or []), list(req.maj_cats or []),
            list(req.segs or []), list(req.divs or []), list(req.sub_divs or []))
    rows = [_norm_week_row(r) for r in raw_rows]

    P = _prep_maps(req, fy_clean, plan_weeks, rows)
    min_lysp_fallback = P['min_lysp_fallback']

    b_entries = [P['b1e'], P['b2e'], P['b3e'], P['b4e']]
    b_labels = ['B1', 'B2', 'B3', 'B4']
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
    logger.info(f'[aks-week-plan-export-rows] {len(rows)} rows → {len(xlsx_bytes) // 1024}KB '
                f'xlsx ({int((time.time() - t0) * 1000)}ms)')
    return Response(
        content=xlsx_bytes,
        media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        headers={'Content-Disposition': f'attachment; filename="{filename}"'})
