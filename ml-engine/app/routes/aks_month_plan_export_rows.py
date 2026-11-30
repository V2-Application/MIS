"""
aks_month_plan_export_rows.py — AKASH SIR MODULE (P2) : Snowflake port of
``month_plan_export_rows.py``.

    POST /compute/month-plan-export-rows  -> .xlsx from body rows, or from Snowflake

Read-only. The single-month formula maps (``_compute_sm_maps``) and the per-row
derivations (``_derived``) are IMPORTED from ``month_plan_export_rows`` and
called with the same arguments in the same order, so the sheet this produces is
the same arithmetic as the MSSQL one. What changed is the fallback fetch used
when the caller sends parameters instead of rows: it reads
V2RETAIL.AKS_SILVER.* through the shared query builder rather than building
#temp tables in DEMANFORCASTING.

Note the fallback deliberately uses a LEFT JOIN to the reference data regardless
of ``hide_no_history``. That is what the MSSQL original does — its
``_fetch_rows_from_db`` hardcodes ``LEFT JOIN #mfb`` even though the request
carries the flag — and "fix" is not this port's job.
"""

from __future__ import annotations

import logging
from io import BytesIO
from typing import Any, Dict, List, Optional

import openpyxl
from fastapi import APIRouter, HTTPException
from fastapi.responses import Response

from .. import sfdb
from . import aks_month_plan_algo as A
from . import aks_month_plan_finals as FIN
from . import month_plan_export_rows as MPER

# The algorithm, imported not re-implemented.
from .month_plan_export_rows import (
    ExportRowsRequest,
    _compute_sm_maps,
    _derived,
    _month_year_str_first,
    _norm_entries,
    _to_cell,
    _to_d,          # noqa: F401
)
from ..utils.plan_formulas import rev_lysp_qty_for_row, seg_pct, stat_min_lysp_pct
from datetime import date as dt_date

logger = logging.getLogger(__name__)
router = APIRouter()


class AksExportRowsRequest(ExportRowsRequest):
    aks_target: Optional[str] = None
    # Sale Growth % Cap for GM (absent = GM follows the APP cap).
    sale_q_cap_gm_by_year_month_season: Optional[Dict[int, Dict[int, Dict[str, float]]]] = {}
    sale_q_cap_gm_default_pct: Optional[float] = None
    # Algo Config "Zero Plan" pairs: [{st_cd, divs:[...]}] -> Plan Qty = 0.
    zero_plan_pairs: Optional[List[Dict[str, Any]]] = None
    # Min LYSP % for GM (absent = GM follows the APP grid).
    min_lysp_gm_by_year_month_season: Optional[Dict[int, Dict[int, Dict[str, float]]]] = {}
    min_lysp_gm_default_pct: Optional[float] = None


def _fetch_rows_from_snowflake(req) -> List[Dict[str, Any]]:
    """Re-read the grid from Snowflake when the caller sent no rows.

    Same query the agg route streams, materialised. ``hide_no_history`` is NOT
    honoured here, matching the MSSQL original — see the module docstring.
    """
    f = A.build_filters(req)
    sql = A.agg_sql(f, False)
    rows = A.rows_to_dicts(sfdb.query(sql, warehouse=sfdb.COMPUTE_WH))
    logger.info("[aks export-rows sf-fetch] rows=%d", len(rows))
    return rows


def export_rows_snowflake(req) -> Response:
    if not req.fy or not req.months:
        raise HTTPException(400, "fy and months required")

    fy_clean = str(req.fy).replace("'", "")
    plan_months = [int(m) for m in req.months]
    m_lakh = float(req.lakh_factor or 100000)
    # Special Stores / Divisions removed from the AKS monthly plan (2026-10-06):
    # no non-NEW store gets the space-based bgt_calc. Request values ignored.
    m_spec_stores, m_spec_divs = [], []
    m_days = int(req.monthly_days or 30)
    m_str_q_div = float(req.str_q_div or 120)
    min_lysp_yms_map = {int(yr): {int(m): dict(s) for m, s in months.items()}
                        for yr, months in (req.min_lysp_by_year_month_season or {}).items()}
    min_lysp_fallback = float(
        req.min_lysp_default_pct if req.min_lysp_default_pct is not None
        else (req.min_lysp_pct if req.min_lysp_pct is not None else 80))   # 0 is valid
    min_lysp_pct = min_lysp_fallback  # alias used in header labels
    cap_yms_map = {int(yr): {int(m): dict(s) for m, s in months.items()}
                   for yr, months in (req.sale_q_cap_by_year_month_season or {}).items()}
    A.attach_gm_cap(cap_yms_map, req)
    cap_fallback = float(req.sale_q_cap_default_pct if req.sale_q_cap_default_pct is not None else 200)
    _rp = req.ref_pct or {}
    base_yms_maps, base_fallbacks = {}, {}
    for _bi in (1, 2, 3, 4):
        _sl = _rp.get(f"B{_bi}") or {}
        _raw = _sl.get("by_year_month_season") or {}
        base_yms_maps[_bi] = {int(yr): {int(m): dict(s) for m, s in months.items()}
                              for yr, months in _raw.items()}
        base_fallbacks[_bi] = float(_sl.get("default_pct") if _sl.get("default_pct") is not None else 100)
    _mr = _rp.get("MIN_RXL_GR") or {}
    _mr_raw = _mr.get("by_year_month_season") or {}
    min_rxl_yms_map = {int(yr): {int(m): dict(s) for m, s in months.items()}
                       for yr, months in _mr_raw.items()}
    min_rxl_fallback = float(_mr.get("default_pct") if _mr.get("default_pct") is not None else 100)
    # APP / GM split of Base 1-4 %, Min RXL GR % and Min LYSP % (Configuration tabs).
    A.attach_gm_refs(req, base_maps=base_yms_maps, min_rxl_map=min_rxl_yms_map,
                     min_lysp_map=min_lysp_yms_map)

    def _lysp_pct_for_row(r):
        fy_str = str(r.get("FY") or r.get("fy") or "")
        fy_yr = int(fy_str.split("-")[0]) if "-" in fy_str else (int(fy_str) if fy_str.strip().isdigit() else 0)
        cal_m = int(r.get("FY_MONTH") or r.get("fy_month") or 0)
        fy_ord = (cal_m - 3) if cal_m >= 4 else (cal_m + 9)
        return stat_min_lysp_pct(r, seg_pct(min_lysp_yms_map, min_lysp_fallback, fy_yr, fy_ord,
                                            r.get("SSN") or r.get("ssn") or "", r.get("seg") or r.get("SEG")))

    b1e = _norm_entries(req.b1_entries)
    b2e = _norm_entries(req.b2_entries)
    b3e = _norm_entries(req.b3_entries)
    b4e = _norm_entries(req.b4_entries)

    rows = req.rows if req.rows is not None else _fetch_rows_from_snowflake(req)
    sheet_label = f"M{plan_months[0]}" if len(plan_months) == 1 else fy_clean
    month_year_str = _month_year_str_first(rows)

    ref_flags_fn = A.make_ref_flags_fn(A.load_ref_active_flags(req.fy), req.zero_plan_pairs)
    gr_tab_pct = FIN.make_gr_tab_pct_fn(req)     # Bn GR% Configuration tab (x Bn GR% QTY)

    helpers, m_plan_val, m_y_map, m_bgt_map, m_store_bgt_val_sum = _compute_sm_maps(
        rows, b1e, b2e, b3e, b4e, min_lysp_yms_map, min_lysp_fallback,
        m_lakh, m_spec_stores, m_spec_divs, m_days,
        cap_yms_map=cap_yms_map, cap_fallback=cap_fallback,
        base_yms_maps=base_yms_maps, base_fallbacks=base_fallbacks,
        ref_flags_fn=ref_flags_fn,
        min_rxl_yms_map=min_rxl_yms_map, min_rxl_fallback=min_rxl_fallback)

    b_entries = [b1e, b2e, b3e, b4e]
    b_labels = ["B1", "B2", "B3", "B4"]

    st_op_cache: Dict[str, str] = {}
    for r in rows:
        st = r.get("ST_CD", "")
        if st not in st_op_cache:
            sod = r.get("st_op_date")
            if sod and hasattr(sod, "year"):
                st_op_cache[st] = sod.strftime("%d %b %Y")
            elif sod and isinstance(sod, str) and len(sod) >= 10:
                try:
                    st_op_cache[st] = dt_date.fromisoformat(str(sod)[:10]).strftime("%d %b %Y")
                except Exception:
                    st_op_cache[st] = str(sod)
            else:
                st_op_cache[st] = ""

    rev_lysm_q1, rev_lysm_q2 = A.rev_lysm_fns(rows)
    # SALE REVIEW TEMPLATE finals (Plan Qty .. PSF + the 7 ADD columns). Base
    # Plan Qty straight from the engine, per row (m_plan_val here is keyed by
    # store x category only, so it would merge months on a multi-month export).
    fin = FIN.compute(
        rows,
        lambda i, r: helpers["plan_qty_for_row"](r),
        lambda i, r: (max(helpers["rev_lysp_qty2_for_row"](r) * (_lysp_pct_for_row(r) / 100), 0)
                      * A.listing_of(r)) if ref_flags_fn(r).get("min_lysp", True) else 0,
        m_lakh=m_lakh, m_str_q_div=m_str_q_div, m_days=m_days, ref_flags_fn=ref_flags_fn,
        # MIN LYSP VAL QTY x the Min LYSP grid % (0 when Min LYSP is off)
        min_lysp_pct=lambda i, r: _lysp_pct_for_row(r) if ref_flags_fn(r).get("min_lysp", True) else 0,
        # Plan Qty (BC) term: largest Bn GR% QTY of the bases on — as the save path
        gr_max=lambda i, r: FIN.gr_max_for_row(r, helpers, (b1e, b2e, b3e, b4e), ref_flags_fn,
                                               gr_tab_pct))
    _r1 = lambda v: None if v is None else round(v * 10) / 10
    rv2_cache: Dict[int, float] = {}
    for i, r in enumerate(rows):
        rv2_cache[i] = helpers["rev_lysp_qty2_for_row"](r)

    d_cache: Dict[int, Dict] = {}

    def get_d(i, r):
        if i not in d_cache:
            d_cache[i] = _derived(r, helpers, m_bgt_map, m_store_bgt_val_sum,
                                  m_lakh, min_lysp_yms_map, min_lysp_fallback,
                                  m_str_q_div, m_days)
        return d_cache[i]

    # SALE REVIEW TEMPLATE (Saved Plan) column order: identity, B1..B4 x 17,
    # LYSP / LYSM, STAT, LISTING, RXL / floors, Sale-Q, Plan .. PSF.
    headers = [
        "FY", "Month No", "Month", "Month-Year",
        "Store Code", "Store Name", "Status", "State", "ST OP DATE",
        "Ref Grp New", "Ref Grp Old", "Segment", "Division", "Sub Division",
        "Category", "Season", "REV SSN", "ASP",
    ]

    from .month_plan_rows import _month_year_str as _myr

    def base_cells(i, r):
        return [
            fy_clean, r.get("FY_MONTH"), r.get("MONTH_NAME"), _myr(r) or month_year_str,
            r.get("ST_CD"), r.get("ST_NM"), r.get("store_status"), r.get("state"),
            st_op_cache.get(r.get("ST_CD", ""), ""),
            r.get("REF_GRP_NEW"), r.get("REF_GRP_OLD"),
            r.get("seg"), r.get("div_cat"), r.get("sub_div"),
            r.get("MAJ_CAT"), r.get("ssn"), fin[i]["REV_SSN"], r.get("asp"),
        ]

    # Growth columns as fractions (ratio - 1): 0.25 = +25%, like GR% / VAL GR%.
    _g = lambda v: None if v is None else v
    _lakh = lambda v: None if v is None else v / 1e5

    def _b_block(r, bi):
        ac, ad = helpers["subdiv_ac_ad"](r, bi)
        return [
            _to_cell(r.get(f"b{bi}_lysp_qty")),
            _to_cell(r.get(f"b{bi}_lysp_val")),
            round((helpers["rev_bx_act_qty_for_row"](r, bi) or 0) * 10) / 10,
            _to_cell(r.get(f"b{bi}_act_qty")),
            _to_cell(r.get(f"b{bi}_act_val")),
            _to_cell(r.get(f"b{bi}_act_gm")),
            _to_cell(helpers["gr_qty_for_row"](r, bi)),
            _to_cell(helpers["gr_val_display_for_row"](r, bi)),
            _to_cell(helpers["z_gr"](r, bi)),                            # ST-MAJ_CAT OWN GR  [Z]
            _to_cell(helpers["aa_gr"](r, bi)),                           # AVG MAJ_CAT GR     [AA]
            _to_cell(helpers["st_majcat_gr_for_row"](r, bi) - 1),        # ST-MAJ_CAT GR      [AB]
            _to_cell(_lakh(ac)),                                         # -ACT-SUB DIV       [AC]
            _to_cell(_lakh(ad)),                                         # -LYSP-SUB DIV      [AD]
            _to_cell(helpers["ae_gr"](r, bi)),                           # SUB_DIV-SSN OWN GR [AE]
            _to_cell(helpers["af_gr"](r, bi)),                           # AVG SUB_DIV-SSN GR [AF]
            _to_cell(helpers["subdiv_gr_for_row"](r, bi) - 1),           # ST-SUB_DIV-SSN GR  [AG]
            _to_cell(helpers["internal_gr_for_row"](r, bi) - 1),         # Internal GR        [AH]
        ]

    b_headers_list: List[str] = []
    b_cell_fns = []
    for bi, (be, bl) in enumerate(zip(b_entries, b_labels), 1):
        if not be:
            continue
        b_headers_list += [
            f"{bl} LYSP Qty", f"{bl} LYSP Val", f"REV {bl} Act Qty",
            f"{bl} Act Qty", f"{bl} Act VAL", f"{bl} ACT GM_V",
            f"{bl} GR%", f"{bl} VAL GR%",
            f"{bl} ST-MAJ_CAT OWN GR", f"{bl} AVG MAJ_CAT GR", f"{bl} ST-MAJ_CAT GR",
            f"{bl}-ACT-SUB DIV", f"{bl}-LYSP-SUB DIV",
            f"{bl} SUB_DIV-SSN OWN GR", f"{bl} AVG SUB_DIV-SSN GR", f"{bl} ST-SUB_DIV-SSN GR",
            f"{bl} Internal GR",
        ]
        b_cell_fns.append(lambda i, r, bi=bi: ([None] * 17 if not ref_flags_fn(r).get(f"b{bi}", True)
                                               else _b_block(r, bi)))

    sale_q_headers: List[str] = []
    sale_q_fns = []
    # Bn GR% QTY (template BB), before the Sale-Q columns — blank when base n is off.
    def _gr_qty(i, r, bi):
        if not FIN.gr_on(r, bi, b_entries, ref_flags_fn):
            return None
        return FIN.gr_pct_qty(r.get("store_status"), rv2_cache[i],
                              helpers["gr_val_display_for_row"](r, bi), gr_tab_pct(r, bi))
    for bi, be in enumerate(b_entries, 1):
        if not be:
            continue
        sale_q_headers.append(f"B{bi} GR% QTY")
        sale_q_fns.append(lambda i, r, bi=bi: _r1(_gr_qty(i, r, bi)))
    # Bn GR% VAL = Bn GR% QTY x ASP (db-scripts/546) — blank when base n is off.
    for bi, be in enumerate(b_entries, 1):
        if not be:
            continue
        sale_q_headers.append(f"B{bi} GR% VAL")
        sale_q_fns.append(lambda i, r, bi=bi: _r1(FIN.gr_pct_val(_gr_qty(i, r, bi), r.get("asp"))))
    for bi, be in enumerate(b_entries, 1):
        if not be:
            continue
        sale_q_headers.append(f"B{bi} Sale-Q")
        sale_q_fns.append(lambda i, r, bi=bi: (None if not ref_flags_fn(r).get(f"b{bi}", True)
                                               else _to_cell(helpers["sale_q_for_row"](r, bi))))

    tail_headers = [
        "REV LYSP QTY-2", "REV LYSP QTY-1", "LYSP Qty", "LYSP Value", "LYSP GM",
        "REV LYSM QTY-2", "REV LYSM QTY-1", "LYSM Qty", "LYSM Value", "LYSM GM",
        "STAT", "LISTING", "BGT RXL", "LYSP RXL", "MIN RXL GR% QTY",
        "Min LYSP Qty", "Min LYSP Val QTY", "Min LYSP Val",
    ] + sale_q_headers + [
        "Plan Qty", "Plan Val", "AVG MIX VAL", "AVG MIX CNT%", "DISP-QTY", "DISP-VAL",
        "BGT Sale Avg Val", "BGT Sale Avg Qty",
        "Sale with Str Q", "Sale with Str V",
        "INTIAL SALE_V", "INTIAL SALE_Q",
        "Retail Final V", "Retail Final Q",
        "BGT W CONT%", "INT LYSM W CONT%", "LYSM W CONT%", "W-SALES", "SALE VAL WITH WINTER",
        "WO STR Final V", "WO STR Final Q",
        "With STR Final Q", "With STR Final V",
        "AREA", "PSF",
        # After the template's columns (operator, 06-Nov-2026): January revised
        # price (db-scripts/498), then STR SALE (db-scripts/520).
        "WO STR ACP", "WO STR REV-ASP", "WO STR GM%", "WO STR REV-QTY",
        "With STR ACP", "With STR REV-ASP", "With STR GM%", "With STR REV-QTY",
        "STR Sale Divisor", "STR Sale Q", "STR Sale V",
    ]

    all_headers = headers + b_headers_list + tail_headers

    def row_cells(i, r):
        asp = r.get("asp") or 0
        rv2 = rv2_cache[i]
        f = fin[i]

        tail_cells_1 = [
            round(rv2 * 10) / 10,
            round((helpers["rev_lysp_qty_for_row"](r) or 0) * 10) / 10,   # Excel QTY-1 on AKS
            _to_cell(r.get("LYSP_SALE_Q")),
            _to_cell(r.get("LYSP_SALE_V")),
            _to_cell(r.get("LYSP_GM_VAL")),
            round(rev_lysm_q2(r) * 10) / 10,
            round(rev_lysm_q1(r) * 10) / 10,
            _to_cell(r.get("LYSM_SALE_Q")),
            _to_cell(r.get("LYSM_SALE_V")),
            _to_cell(r.get("LYSM_GM_VAL")),
            r.get("stat"),
            A.listing_of(r),                       # LISTING (template AO)
            _to_cell(r.get("rxl_value")),
            _to_cell(r.get("lysp_rxl_value")),
            round((helpers["min_rxl_gr_qty_for_row"](r) or 0) * 10) / 10,
            max(rv2 * (_lysp_pct_for_row(r) / 100), 0) * A.listing_of(r),        # >= 0, x LISTING (AKS)
            _r1(f["MIN_LYSP_VAL_QTY"]),                                         # AZ
            _r1(f["MIN_LYSP_VAL"]),                                             # BA = MAX(AY, AZ) x ASP
        ]
        sale_q_cells = [fn(i, r) for fn in sale_q_fns]

        # SALE REVIEW TEMPLATE order (BC .. CA), all from aks_month_plan_finals.
        tail_cells_2 = [
            f["PLAN_QTY"], round(f["PLAN_VAL"]),
            _r1(f["AVG_MIX_VAL"]), f["AVG_MIX_CNT_PCT"],
            _to_cell(r.get("disp_value")), _to_cell(r.get("disp_val_money")),
            _r1(f["BGT_SALE_AVG_VAL"]), _r1(f["BGT_SALE_AVG_QTY"]),
            _r1(f["SALE_WITH_STR_Q"]), _r1(f["SALE_WITH_STR_V"]),
            _r1(f["INTIAL_SALE_V"]), _r1(f["INTIAL_SALE_Q"]),
            _r1(f["RETAIL_FINAL_V"]), _r1(f["RETAIL_FINAL_Q"]),
            f["BGT_W_CONT_PCT"], f["INT_LYSM_W_CONT_PCT"], f["LYSM_W_CONT_PCT"],
            _r1(f["W_SALES"]), _r1(f["SALE_VAL_WITH_WINTER"]),
            _r1(f["WO_STR_FINAL_V"]), _r1(f["WO_STR_FINAL_Q"]),
            _r1(f["WITH_STR_FINAL_Q"]), _r1(f["WITH_STR_FINAL_V"]),
            _to_cell(f["AREA"]), _to_cell(f["PSF"]),
            _r1(f["WO_STR_ACP"]), _r1(f["WO_STR_REV_ASP"]), f["WO_STR_GM_PCT"], _r1(f["WO_STR_REV_QTY"]),
            _r1(f["WITH_STR_ACP"]), _r1(f["WITH_STR_REV_ASP"]), f["WITH_STR_GM_PCT"], _r1(f["WITH_STR_REV_QTY"]),
            f["STR_SALE_DIV"], _r1(f["STR_SALE_Q"]), _r1(f["STR_SALE_V"]),
        ]

        b_cells_row = []
        for fn in b_cell_fns:
            b_cells_row.extend(fn(i, r))

        return base_cells(i, r) + b_cells_row + tail_cells_1 + sale_q_cells + tail_cells_2

    wb = openpyxl.Workbook(write_only=True)
    ws = wb.create_sheet(title="Month Plan")
    ws.append(all_headers)
    for i, r in enumerate(rows):
        ws.append(row_cells(i, r))

    buf = BytesIO()
    wb.save(buf)
    buf.seek(0)
    xlsx_bytes = buf.read()

    filename = f"MonthPlan_{fy_clean}_{sheet_label}.xlsx"
    logger.info("[aks month-plan-export-rows] %d rows -> %dKB xlsx",
                len(rows), len(xlsx_bytes) // 1024)
    return Response(
        content=xlsx_bytes,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.post("/month-plan-export-rows")
def month_plan_export_rows(req: AksExportRowsRequest):
    if not A.is_snowflake(req):
        return MPER.month_plan_export_rows(req)
    return export_rows_snowflake(req)
