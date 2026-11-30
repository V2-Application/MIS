"""
aks_month_plan.py — AKASH SIR MODULE (P2) : Snowflake port of ``month_plan.py``.

    POST /compute/month-plan-agg     NDJSON stream of the monthly grid
    POST /compute/month-plan-export  .xlsx, one sheet per plan month
    POST /compute/month-plan-save    full compute + write to AKS_GOLD

DATA-ACCESS PORT ONLY
---------------------
``_compute_per_month`` and ``_derive_finals`` are IMPORTED from ``month_plan``
and called with the same arguments in the same order, so every formula, every
``round()``, every ``max()`` tie-break and the ``SAVE_COLS`` order are the same
code objects the MSSQL engine runs. What moved is the SQL (see
``aks_month_plan_algo.py``) and the write path.

TWO DEFECTS IN THE MSSQL ORIGINALS, FOUND WHILE PORTING
-------------------------------------------------------
1. ``/compute/month-plan-export`` and ``/compute/month-plan-save`` cannot run.
   They feed pyodbc rows straight into the formulas, and pyodbc returns
   ``decimal.Decimal`` for ``PRODUCT_MASTER.ASP`` (verified: ``Decimal('224.0000')``).
   The very first thing ``_compute_per_month`` does with it is
   ``plan_val_map[...] = {'planVal': asp_v * plan_qty}`` where ``plan_qty`` is a
   float from ``round(...)/10`` — and in Python ``Decimal * float`` is
   ``TypeError``, not a coercion (verified: ``Decimal('2.5') * 2.0`` raises).
   ``/compute/month-plan-agg`` escapes it only because it JSON-encodes with
   ``float(v) if isinstance(v, Decimal)`` before any formula sees a row, which is
   also why the live save path (``save-rows`` / ``stage``, fed from that stream)
   works. This port applies that same conversion on read — ``A.to_py`` — so both
   routes actually execute. That is the one deliberate behavioural difference
   from the originals on this path.

2. ``/compute/month-plan-save`` writes no ``SESSION_ID``. The Snowflake proxy
   verifies a write landed with ``SELECT COUNT(*) ... WHERE SESSION_ID = @sid``,
   so a session-less save would always look like "nothing landed" and answer 502.
   ``SESSION_ID`` is a real column on GLD_MONTH_PLAN_RESULT, so it is written
   when the caller supplies one and left NULL (original behaviour) when not.

DISPATCH
--------
Requests carrying ``aks_target: 'snowflake'`` are served here; everything else
falls through to the untouched pyodbc functions. This router must be mounted
BEFORE ``month_plan_router`` in main.py — FastAPI matches in registration order.
"""

from __future__ import annotations

import json
import logging
import time
from io import BytesIO
from typing import Any, Dict, List, Optional

from fastapi import APIRouter
from fastapi.responses import Response, StreamingResponse

from .. import sfdb
from . import aks_month_plan_algo as A
from . import aks_month_plan_finals as FIN
from . import month_plan as MP

# The algorithm, imported not re-implemented.
from .month_plan import (
    MonthPlanRequest,
    SAVE_COLS,
    _ALL_FLAGS_ON,
    _compute_per_month,
    _derive_finals,
    _days_for_row,
    _month_year_str,
    _san,
    _to_d,
    _to_s,
)
from ..utils.plan_formulas import rev_lysp_qty_for_row, stat_min_lysp_pct

logger = logging.getLogger(__name__)
router = APIRouter()


class AksMonthPlanRequest(MonthPlanRequest):
    aks_target: Optional[str] = None
    # Sale Growth % Cap for GM (absent = GM follows the APP cap).
    sale_q_cap_gm_by_year_month_season: Optional[Dict[int, Dict[int, Dict[str, float]]]] = {}
    sale_q_cap_gm_default_pct: Optional[float] = None
    # Algo Config "Zero Plan" pairs: [{st_cd, divs:[...]}] -> Plan Qty = 0.
    zero_plan_pairs: Optional[List[Dict[str, Any]]] = None
    # Not on MonthPlanRequest, and needed so the proxy's "did it land?" probe can
    # find the rows. See defect 2 in the module docstring.
    session_id: Optional[str] = None


# ── MONTH-PLAN-AGG ────────────────────────────────────────────────────────────
def _agg_stream(req):
    f = A.build_filters(req)
    ref_active = A.load_ref_active_flags(req.fy)
    has_base = f["has_base"]
    sql = A.agg_sql(f, bool(req.hide_no_history))

    def generate():
        t0 = time.time()
        row_count = 0
        try:
            yield json.dumps({"__meta": True}) + "\n"
            buf = ""
            FLUSH = 65536
            # Streamed, not materialised: the monthly grid is hundreds of
            # thousands of wide rows and holding them all has OOM-killed
            # services on this host before.
            for row in sfdb.iter_rows(sql):
                row_count += 1
                d = {k: A.json_safe(v) for k, v in row.items()}
                # Blank disabled bases for this row's month so the grid matches
                # the saved / exported plan.
                if has_base and ref_active:
                    fl = ref_active.get(int(d.get("FY_MONTH") or 0), _ALL_FLAGS_ON)
                    for k in (1, 2, 3, 4):
                        if not fl.get(f"b{k}", True):
                            for sfx in ("lysp_qty", "lysp_val", "lysp_gm",
                                        "act_qty", "act_val", "act_gm"):
                                d[f"b{k}_{sfx}"] = None
                buf += json.dumps(d) + "\n"
                if len(buf) >= FLUSH:
                    yield buf
                    buf = ""
            if buf:
                yield buf
            logger.info("[aks month-plan-agg] %dms rows=%d",
                        int((time.time() - t0) * 1000), row_count)
        except Exception as ex:  # noqa: BLE001 - the stream has already started
            logger.error("[aks month-plan-agg] ERROR: %s", ex, exc_info=True)
            yield json.dumps({"__error": str(ex)}) + "\n"

    return StreamingResponse(generate(),
                             media_type="application/x-ndjson; charset=utf-8")


@router.post("/month-plan-agg")
def month_plan_agg(req: AksMonthPlanRequest):
    if not A.is_snowflake(req):
        return MP.month_plan_agg(req)
    return _agg_stream(req)


# ── Shared per-month fetch for export and save ────────────────────────────────
def _fetch_bases(f) -> Dict[str, Dict[str, Any]]:
    """Base-period averages, keyed ST_CD|MAJ_CAT. Empty when no base is selected."""
    if not f["has_base"]:
        return {}
    out: Dict[str, Dict[str, Any]] = {}
    for b in A.rows_to_dicts(sfdb.query(A.bases_sql(f))):
        out[f"{b['ST_CD']}|{b['MAJ_CAT']}"] = b
    return out


def _merge_bases(rows, bases_map, keys):
    for r in rows:
        b = bases_map.get(f"{r['ST_CD']}|{r['MAJ_CAT']}", {})
        for bk in keys:
            r[bk] = b.get(bk)


_EXPORT_BASE_KEYS = A.BASE_MERGE_KEYS


# ── MONTH-PLAN-EXPORT ─────────────────────────────────────────────────────────
def export_snowflake(req) -> Response:
    from openpyxl import Workbook
    from openpyxl.utils import get_column_letter

    f = A.build_filters(req)
    fy_clean = f["fy_clean"]
    b1e, b2e, b3e, b4e = f["b1e"], f["b2e"], f["b3e"], f["b4e"]
    has_base = f["has_base"]

    m_lakh = float(req.lakh_factor or 100000)
    # Special Stores / Divisions removed from the AKS monthly plan (2026-10-06):
    # no non-NEW store gets the space-based bgt_calc. Request values ignored.
    m_spec_stores, m_spec_divs = [], []
    m_days = int(req.monthly_days or 30)
    m_str_q_div = float(req.str_q_div or 120)
    min_lysp_pct = float(req.min_lysp_pct if req.min_lysp_pct is not None else 80)   # 0 is valid
    cap_yms_map, cap_fallback, base_yms_maps, base_fallbacks = A.build_cap_base_maps(req)
    min_rxl_yms_map, min_rxl_fallback = A.build_min_rxl_map(req)
    ref_flags_fn = A.make_ref_flags_fn(A.load_ref_active_flags(req.fy), req.zero_plan_pairs)
    gr_tab_pct = FIN.make_gr_tab_pct_fn(req)     # Bn GR% Configuration tab (x Bn GR% QTY)

    bases_map = _fetch_bases(f)

    wb = Workbook()
    wb.remove(wb.active)
    t0 = time.time()

    for month in f["plan_months"]:
        sql = A.per_month_sql(
            fy_clean, month, f["pm_filter"],
            f["st_filt"], f["st_filt_sm"], f["cat_filt"],
            f["seg_filt"], f["div_filt"], f["sub_filt"], f["cat_filt_loc"],
        )
        rows = A.rows_to_dicts(sfdb.query(sql, warehouse=sfdb.COMPUTE_WH))
        if not rows:
            continue

        if has_base:
            _merge_bases(rows, bases_map, _EXPORT_BASE_KEYS)

        maps = _compute_per_month(rows, b1e, b2e, b3e, b4e, min_lysp_pct,
                                  m_lakh, m_spec_stores, m_spec_divs, m_str_q_div, m_days,
                                  month_keyed=False,
                                  cap_yms_map=cap_yms_map, cap_fallback=cap_fallback,
                                  base_yms_maps=base_yms_maps, base_fallbacks=base_fallbacks,
                                  ref_flags_fn=ref_flags_fn,
                                  min_rxl_yms_map=min_rxl_yms_map,
                                  min_rxl_fallback=min_rxl_fallback)

        r0 = rows[0]
        mn = r0.get("MONTH_NAME") or ""
        md = r0.get("MONTH_DATE")
        yr = md.year if md and hasattr(md, "year") else ""
        sname = f"{mn}-{yr}" if (mn and yr) else mn or f"M{month}"
        if len(f["plan_months"]) == 1:
            sname = "Month Plan"
        ws = wb.create_sheet(title=sname[:31])

        rev_lysp_qty2_for_row = maps["rev_lysp_qty2_for_row"]
        rev_bx_act_qty_for_row = maps["rev_bx_act_qty_for_row"]
        sale_q_for_row = maps["sale_q_for_row"]
        gr_qty_for_row = maps["gr_qty_for_row"]
        gr_val_display_for_row = maps["gr_val_display_for_row"]
        min_rxl_gr_qty_for_row = maps["min_rxl_gr_qty_for_row"]

        myr_str = _month_year_str(rows[0]) if rows else ""
        rev_lysm_q1, rev_lysm_q2 = A.rev_lysm_fns(rows)

        # SALE REVIEW TEMPLATE finals (Plan Qty .. PSF + the 7 ADD columns) for
        # the whole month — aks_month_plan_finals. Base Plan Qty = the engine's.
        _fl_on = lambda r, k: (ref_flags_fn(r) if ref_flags_fn else _ALL_FLAGS_ON).get(k, True)
        _pvm, _pk = maps["plan_val_map"], maps["_pkey"]
        _fin_list = FIN.compute(
            rows,
            lambda i, r: (_pvm.get(_pk(r)) or {}).get("planQty", 0),
            lambda i, r: (max((rev_lysp_qty2_for_row(r) or 0) * (stat_min_lysp_pct(r, min_lysp_pct) / 100), 0)
                          * A.listing_of(r)) if _fl_on(r, "min_lysp") else 0,
            m_lakh=m_lakh, m_str_q_div=m_str_q_div, m_days=m_days, ref_flags_fn=ref_flags_fn,
            # MIN LYSP VAL QTY x Min LYSP % (0 when Min LYSP is off)
            min_lysp_pct=lambda i, r: stat_min_lysp_pct(r, min_lysp_pct) if _fl_on(r, "min_lysp") else 0,
            # Plan Qty (BC) term: largest Bn GR% QTY of the bases on — as the save path
            gr_max=lambda i, r: FIN.gr_max_for_row(r, maps, (b1e, b2e, b3e, b4e), ref_flags_fn,
                                                   gr_tab_pct))
        _fin_by = {id(r): f for r, f in zip(rows, _fin_list)}
        _fin = lambda r: _fin_by[id(r)]
        _r1 = lambda v: None if v is None else round(v * 10) / 10

        # SALE REVIEW TEMPLATE (Saved Plan) column order.
        col_defs = [
            ("FY",           "FY",            lambda r: fy_clean),
            ("FY_MONTH",     "Month No",      lambda r: r.get("FY_MONTH")),
            ("MONTH_NAME",   "Month",         lambda r: r.get("MONTH_NAME")),
            ("month_year",   "Month-Year",    lambda r: myr_str),
            ("ST_CD",        "Store Code",    lambda r: r.get("ST_CD")),
            ("ST_NM",        "Store Name",    lambda r: r.get("ST_NM")),
            ("store_status", "Status",        lambda r: r.get("store_status")),
            ("state",        "State",         lambda r: r.get("state")),
            ("st_op_date",   "ST OP DATE",    lambda r: (r.get("st_op_date").strftime("%d %b %Y")
                                                         if r.get("st_op_date") and hasattr(r.get("st_op_date"), "strftime") else "")),
            ("REF_GRP_NEW",  "Ref Grp New",   lambda r: r.get("REF_GRP_NEW")),
            ("REF_GRP_OLD",  "Ref Grp Old",   lambda r: r.get("REF_GRP_OLD")),
            ("seg",          "Segment",       lambda r: r.get("seg")),
            ("div_cat",      "Division",      lambda r: r.get("div_cat")),
            ("sub_div",      "Sub Division",  lambda r: r.get("sub_div")),
            ("MAJ_CAT",      "Category",      lambda r: r.get("MAJ_CAT")),
            ("ssn",          "Season",        lambda r: r.get("ssn")),
            ("rev_ssn",      "REV SSN",       lambda r: _fin(r)["REV_SSN"]),
            ("asp",          "ASP",           lambda r: r.get("asp")),
        ]
        _h = maps["helpers"]
        _lakh = lambda v: None if v is None else v / 1e5
        for bi, be in ((1, b1e), (2, b2e), (3, b3e), (4, b4e)):
            if not be:
                continue
            col_defs += [
                (f"b{bi}_lysp_qty",   f"B{bi} LYSP Qty",    lambda r, bi=bi: r.get(f"b{bi}_lysp_qty")),
                (f"b{bi}_lysp_val",   f"B{bi} LYSP Val",    lambda r, bi=bi: r.get(f"b{bi}_lysp_val")),
                (f"rev_b{bi}_act_qty", f"REV B{bi} Act Qty", lambda r, bi=bi: round((rev_bx_act_qty_for_row(r, bi) or 0) * 10) / 10),
                (f"b{bi}_act_qty",    f"B{bi} Act Qty",     lambda r, bi=bi: r.get(f"b{bi}_act_qty")),
                (f"b{bi}_act_val",    f"B{bi} Act VAL",     lambda r, bi=bi: r.get(f"b{bi}_act_val")),
                (f"b{bi}_act_gm",     f"B{bi} ACT GM_V",    lambda r, bi=bi: r.get(f"b{bi}_act_gm")),
                (f"b{bi}_gr_pct",     f"B{bi} GR%",         lambda r, bi=bi: gr_qty_for_row(r, bi)),
                (f"b{bi}_val_gr_pct", f"B{bi} VAL GR%",     lambda r, bi=bi: gr_val_display_for_row(r, bi)),
                # template Z .. AH, growth as a fraction (ratio - 1)
                (f"b{bi}_majcat_own_gr",  f"B{bi} ST-MAJ_CAT OWN GR",  lambda r, bi=bi: _h["z_gr"](r, bi)),
                (f"b{bi}_majcat_peer_gr", f"B{bi} AVG MAJ_CAT GR",     lambda r, bi=bi: _h["aa_gr"](r, bi)),
                (f"b{bi}_st_majcat_gr",   f"B{bi} ST-MAJ_CAT GR",      lambda r, bi=bi: _h["st_majcat_gr_for_row"](r, bi) - 1),
                (f"b{bi}_subdiv_act",     f"B{bi}-ACT-SUB DIV",        lambda r, bi=bi: _lakh(_h["subdiv_ac_ad"](r, bi)[0])),
                (f"b{bi}_subdiv_lysp",    f"B{bi}-LYSP-SUB DIV",       lambda r, bi=bi: _lakh(_h["subdiv_ac_ad"](r, bi)[1])),
                (f"b{bi}_subdiv_own_gr",  f"B{bi} SUB_DIV-SSN OWN GR", lambda r, bi=bi: _h["ae_gr"](r, bi)),
                (f"b{bi}_subdiv_peer_gr", f"B{bi} AVG SUB_DIV-SSN GR", lambda r, bi=bi: _h["af_gr"](r, bi)),
                (f"b{bi}_st_subdiv_gr",   f"B{bi} ST-SUB_DIV-SSN GR",  lambda r, bi=bi: _h["subdiv_gr_for_row"](r, bi) - 1),
                (f"b{bi}_internal_gr",    f"B{bi} Internal GR",        lambda r, bi=bi: _h["internal_gr_for_row"](r, bi) - 1),
            ]

        _flag_on = lambda r, k: (ref_flags_fn(r) if ref_flags_fn else _ALL_FLAGS_ON).get(k, True)
        col_defs += [
            ("rev_lysp_qty_2", "REV LYSP QTY-2",  lambda r: round((rev_lysp_qty2_for_row(r) or 0) * 10) / 10),
            ("rev_lysp_qty",   "REV LYSP QTY-1",  lambda r: round((maps["helpers"]["rev_lysp_qty_for_row"](r) or 0) * 10) / 10),
            ("LYSP_SALE_Q",    "LYSP Qty",        lambda r: r.get("LYSP_SALE_Q")),
            ("LYSP_SALE_V",    "LYSP Value",      lambda r: r.get("LYSP_SALE_V")),
            ("LYSP_GM_VAL",    "LYSP GM",         lambda r: r.get("LYSP_GM_VAL")),
            # LYSP above = Final LYSP (Season Condition); LYSM shown beside it.
            ("rev_lysm_qty_2", "REV LYSM QTY-2",  lambda r: round(rev_lysm_q2(r) * 10) / 10),
            ("rev_lysm_qty",   "REV LYSM QTY-1",  lambda r: round(rev_lysm_q1(r) * 10) / 10),
            ("LYSM_SALE_Q",    "LYSM Qty",        lambda r: r.get("LYSM_SALE_Q")),
            ("LYSM_SALE_V",    "LYSM Value",      lambda r: r.get("LYSM_SALE_V")),
            ("LYSM_GM_VAL",    "LYSM GM",         lambda r: r.get("LYSM_GM_VAL")),
            ("stat",           "STAT",            lambda r: r.get("stat")),
            ("listing",        "LISTING",         lambda r: A.listing_of(r)),
            ("rxl_value",      "BGT RXL",         lambda r: r.get("rxl_value")),
            ("lysp_rxl_value", "LYSP RXL",        lambda r: r.get("lysp_rxl_value")),
            ("min_rxl_gr_qty", "MIN RXL GR% QTY", lambda r: round((min_rxl_gr_qty_for_row(r) or 0) * 10) / 10
                                                   if _flag_on(r, "min_rxl") else None),
            ("min_lysp_qty",   "Min LYSP Qty",
                               lambda r: max((rev_lysp_qty2_for_row(r) or 0) * (stat_min_lysp_pct(r, min_lysp_pct) / 100), 0) * A.listing_of(r)
                                         if _flag_on(r, "min_lysp") else None),
            ("min_lysp_val_qty", "Min LYSP Val QTY", lambda r: _r1(_fin(r)["MIN_LYSP_VAL_QTY"])),
            ("min_lysp_val",   "Min LYSP Val",     lambda r: _r1(_fin(r)["MIN_LYSP_VAL"])),
        ]
        # Bn GR% QTY (template BB), before the Sale-Q columns — blank when base n is off.
        def _gr_qty(r, bi):
            if not FIN.gr_on(r, bi, (b1e, b2e, b3e, b4e), ref_flags_fn):
                return None
            return FIN.gr_pct_qty(r.get("store_status"), rev_lysp_qty2_for_row(r) or 0,
                                  gr_val_display_for_row(r, bi), gr_tab_pct(r, bi))
        for bi, be in ((1, b1e), (2, b2e), (3, b3e), (4, b4e)):
            if be:
                col_defs.append((f"b{bi}_gr_pct_qty", f"B{bi} GR% QTY",
                                 lambda r, bi=bi: _r1(_gr_qty(r, bi))))
        # Bn GR% VAL = Bn GR% QTY x ASP (db-scripts/546) — blank when base n is off.
        for bi, be in ((1, b1e), (2, b2e), (3, b3e), (4, b4e)):
            if be:
                col_defs.append((f"b{bi}_gr_pct_val", f"B{bi} GR% VAL",
                                 lambda r, bi=bi: _r1(FIN.gr_pct_val(_gr_qty(r, bi), r.get("asp")))))
        if b1e: col_defs.append(("b1_sale_q", "B1 Sale-Q", lambda r: sale_q_for_row(r, 1)))
        if b2e: col_defs.append(("b2_sale_q", "B2 Sale-Q", lambda r: sale_q_for_row(r, 2)))
        if b3e: col_defs.append(("b3_sale_q", "B3 Sale-Q", lambda r: sale_q_for_row(r, 3)))
        if b4e: col_defs.append(("b4_sale_q", "B4 Sale-Q", lambda r: sale_q_for_row(r, 4)))

        pvm = maps["plan_val_map"]
        _pkey = maps["_pkey"]

        col_defs += [
            ("plan_qty", "Plan Qty", lambda r: _fin(r)["PLAN_QTY"]),
            ("plan_val", "Plan Val", lambda r: round(_fin(r)["PLAN_VAL"])),
            ("avg_mix_val", "AVG MIX VAL", lambda r: _r1(_fin(r)["AVG_MIX_VAL"])),
            ("avg_mix_cnt_pct", "AVG MIX CNT%", lambda r: _fin(r)["AVG_MIX_CNT_PCT"]),
            ("disp_value", "DISP-QTY", lambda r: r.get("disp_value")),
            ("disp_val_money", "DISP-VAL", lambda r: r.get("disp_val_money")),
        ]

        # SALE REVIEW TEMPLATE order (BI .. CA), every value from aks_month_plan_finals.
        col_defs += [
            ("bgt_avg_val",     "BGT Sale Avg Val",     lambda r: _r1(_fin(r)["BGT_SALE_AVG_VAL"])),
            ("bgt_avg_qty",     "BGT Sale Avg Qty",     lambda r: _r1(_fin(r)["BGT_SALE_AVG_QTY"])),
            ("sale_with_str_q", "Sale with Str Q",      lambda r: _r1(_fin(r)["SALE_WITH_STR_Q"])),
            ("sale_with_str_v", "Sale with Str V",      lambda r: _r1(_fin(r)["SALE_WITH_STR_V"])),
            ("intial_sale_v",   "INTIAL SALE_V",        lambda r: _r1(_fin(r)["INTIAL_SALE_V"])),
            ("intial_sale_q",   "INTIAL SALE_Q",        lambda r: _r1(_fin(r)["INTIAL_SALE_Q"])),
            ("ret_final_v",     "Retail Final V",       lambda r: _r1(_fin(r)["RETAIL_FINAL_V"])),
            ("ret_final_q",     "Retail Final Q",       lambda r: _r1(_fin(r)["RETAIL_FINAL_Q"])),
            ("bgt_w_cont",      "BGT W CONT%",          lambda r: _fin(r)["BGT_W_CONT_PCT"]),
            ("int_lysm_w_cont", "INT LYSM W CONT%",     lambda r: _fin(r)["INT_LYSM_W_CONT_PCT"]),
            ("lysm_w_cont",     "LYSM W CONT%",         lambda r: _fin(r)["LYSM_W_CONT_PCT"]),
            ("w_sales",         "W-SALES",              lambda r: _r1(_fin(r)["W_SALES"])),
            ("sale_val_winter", "SALE VAL WITH WINTER", lambda r: _r1(_fin(r)["SALE_VAL_WITH_WINTER"])),
            ("wo_str_v",        "WO STR Final V",       lambda r: _r1(_fin(r)["WO_STR_FINAL_V"])),
            ("wo_str_q",        "WO STR Final Q",       lambda r: _r1(_fin(r)["WO_STR_FINAL_Q"])),
            ("with_str_q",      "With STR Final Q",     lambda r: _r1(_fin(r)["WITH_STR_FINAL_Q"])),
            ("with_str_v",      "With STR Final V",     lambda r: _r1(_fin(r)["WITH_STR_FINAL_V"])),
            ("area",            "AREA",                 lambda r: _fin(r)["AREA"]),
            ("psf",             "PSF",                  lambda r: _fin(r)["PSF"]),
            # After the template's columns (operator, 06-Nov-2026):
            # January, W / PW: revised price on WO STR / With STR (V-0073 "ADD" columns)
            ("wo_str_acp",      "WO STR ACP",           lambda r: _r1(_fin(r)["WO_STR_ACP"])),
            ("wo_str_rev_asp",  "WO STR REV-ASP",       lambda r: _r1(_fin(r)["WO_STR_REV_ASP"])),
            ("wo_str_gm_pct",   "WO STR GM%",           lambda r: _fin(r)["WO_STR_GM_PCT"]),
            ("wo_str_rev_qty",  "WO STR REV-QTY",       lambda r: _r1(_fin(r)["WO_STR_REV_QTY"])),
            ("with_str_acp",    "With STR ACP",         lambda r: _r1(_fin(r)["WITH_STR_ACP"])),
            ("with_str_rev_asp", "With STR REV-ASP",    lambda r: _r1(_fin(r)["WITH_STR_REV_ASP"])),
            ("with_str_gm_pct", "With STR GM%",         lambda r: _fin(r)["WITH_STR_GM_PCT"]),
            ("with_str_rev_qty", "With STR REV-QTY",    lambda r: _r1(_fin(r)["WITH_STR_REV_QTY"])),
            # STR SALE V tab: DISP-QTY / the MAJ_CAT x month divisor x days (db-scripts/520)
            ("str_sale_div",    "STR Sale Divisor",     lambda r: _fin(r)["STR_SALE_DIV"]),
            ("str_sale_q",      "STR Sale Q",           lambda r: _r1(_fin(r)["STR_SALE_Q"])),
            ("str_sale_v",      "STR Sale V",           lambda r: _r1(_fin(r)["STR_SALE_V"])),
        ]

        ws.append([c[1] for c in col_defs])
        ws.column_dimensions[get_column_letter(1)].width = 12

        for r in rows:
            row_vals = []
            for _, _, fn in col_defs:
                try:
                    v = fn(r)
                    if v is None:
                        row_vals.append(None)
                    elif isinstance(v, float) and v != v:  # NaN
                        row_vals.append(None)
                    else:
                        row_vals.append(v)
                except Exception:  # noqa: BLE001 - one bad cell must not lose the sheet
                    row_vals.append(None)
            ws.append(row_vals)

        logger.info("[aks month-plan-export] M%s sheet: %d rows x %d cols",
                    month, len(rows), len(col_defs))

    label = f"M{f['plan_months'][0]}" if len(f["plan_months"]) == 1 else fy_clean
    fname = f"MonthPlan_{fy_clean}_{label}.xlsx"
    buf = BytesIO()
    wb.save(buf)
    buf.seek(0)
    logger.info("[aks month-plan-export] DONE %dms | %d months",
                int((time.time() - t0) * 1000), len(f["plan_months"]))
    return Response(
        content=buf.read(),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


@router.post("/month-plan-export")
def month_plan_export(req: AksMonthPlanRequest):
    if not A.is_snowflake(req):
        return MP.month_plan_export(req)
    return export_snowflake(req)


# ── MONTH-PLAN-SAVE ───────────────────────────────────────────────────────────
# SAVE_COLS is imported from month_plan (82 columns, SAVED_BY last). SESSION_ID
# is appended only when the caller supplies one — see defect 2.
def save_snowflake(req) -> dict:
    t0 = time.time()
    f = A.build_filters(req)
    fy_clean = f["fy_clean"]
    plan_months = f["plan_months"]
    b1e, b2e, b3e, b4e = f["b1e"], f["b2e"], f["b3e"], f["b4e"]
    has_base = f["has_base"]
    saved_by = req.saved_by or "system"
    session_id = getattr(req, "session_id", None) or None

    m_lakh = float(req.lakh_factor or 100000)
    # Special Stores / Divisions removed from the AKS monthly plan (2026-10-06):
    # no non-NEW store gets the space-based bgt_calc. Request values ignored.
    m_spec_stores, m_spec_divs = [], []
    m_days = int(req.monthly_days or 30)
    m_str_q_div = float(req.str_q_div or 120)
    min_lysp_pct = float(req.min_lysp_pct if req.min_lysp_pct is not None else 80)   # 0 is valid
    cap_yms_map, cap_fallback, base_yms_maps, base_fallbacks = A.build_cap_base_maps(req)
    min_rxl_yms_map, min_rxl_fallback = A.build_min_rxl_map(req)
    ref_flags_fn = A.make_ref_flags_fn(A.load_ref_active_flags(req.fy), req.zero_plan_pairs)
    gr_tab_pct = FIN.make_gr_tab_pct_fn(req)     # Bn GR% Configuration tab (x Bn GR% QTY)

    st_cds = req.st_cds or []
    maj_cats = req.maj_cats or []
    segs = req.segs or []
    divs = req.divs or []
    sub_divs = req.sub_divs or []

    pm_cat_filt = ("AND MAJ_CAT IN (" + ",".join(f"'{_san(c)}'" for c in maj_cats) + ")") if maj_cats else ""
    pm_filter_full = (f"WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> '' "
                      f"{f['seg_filt']} {f['div_filt']} {f['sub_filt']} {pm_cat_filt}")
    st_filt_sm_save = (("WHERE sm.ST_CD IN (" + ",".join(f"'{_san(s)}'" for s in st_cds) + ")")
                       if st_cds else "")

    bases_map = _fetch_bases(f)

    out_cols = list(SAVE_COLS) + (["SESSION_ID"] if session_id else []) + FIN.EXTRA_COLS
    months_csv = ",".join(str(m) for m in plan_months)

    # Same scope as the MSSQL original's DELETE: FY + plan months, NOT session
    # scoped. Re-running the same parameters therefore replaces the plan rather
    # than appending to it.
    sfdb.execute(
        f"DELETE FROM {A.T_RESULT} WHERE FY = @fy AND FY_MONTH IN ({months_csv})",
        {"fy": fy_clean})

    total_saved = 0
    total_dropped = 0
    for month in plan_months:
        sql = A.save_sql_for_month(fy_clean, month, pm_filter_full, st_filt_sm_save)
        rows = A.rows_to_dicts(sfdb.query(sql, warehouse=sfdb.COMPUTE_WH))
        if not rows:
            continue

        if has_base:
            _merge_bases(rows, bases_map, _EXPORT_BASE_KEYS)

        maps = _compute_per_month(rows, b1e, b2e, b3e, b4e, min_lysp_pct,
                                  m_lakh, m_spec_stores, m_spec_divs, m_str_q_div, m_days,
                                  month_keyed=True,
                                  cap_yms_map=cap_yms_map, cap_fallback=cap_fallback,
                                  base_yms_maps=base_yms_maps, base_fallbacks=base_fallbacks,
                                  ref_flags_fn=ref_flags_fn,
                                  min_rxl_yms_map=min_rxl_yms_map,
                                  min_rxl_fallback=min_rxl_fallback)

        batch_rows = []
        for r in rows:
            d = _derive_finals(r, maps, m_lakh, m_str_q_div, m_days, min_lysp_pct)
            asp_v = r.get("asp") or 0
            rev2 = d["rev2"]
            plan_qty = d["plan_qty"]
            plan_val = asp_v * plan_qty          # 0 when ASP = 0, never NULL
            myr = _month_year_str(r)
            _fl = (ref_flags_fn(r) if ref_flags_fn else _ALL_FLAGS_ON) or _ALL_FLAGS_ON

            tup = (
                fy_clean,
                r.get("FY_MONTH"),
                _to_s(r.get("ST_CD")),
                _to_s(r.get("ST_NM")),
                r.get("st_op_date") or None,
                _to_s(r.get("MAJ_CAT")),
                _to_s(r.get("seg")),
                _to_s(r.get("div_cat")),
                _to_s(r.get("sub_div")),
                _to_s(r.get("ssn")),
                _to_d(asp_v),
                _to_s(r.get("MONTH_NAME")),
                _to_s(myr),
                _to_s(r.get("store_status")),
                _to_s(r.get("state")),
                _to_s(r.get("REF_GRP_NEW")),
                _to_s(r.get("REF_GRP_OLD")),
                # B1
                _to_d(r.get("b1_lysp_qty") if b1e else None),
                _to_d(r.get("b1_lysp_val") if b1e else None),
                _to_d(r.get("b1_act_qty") if b1e else None),
                _to_d(r.get("b1_act_val") if b1e else None),
                _to_d(r.get("b1_act_gm") if b1e else None),
                _to_d(maps["rev_bx_act_qty_for_row"](r, 1) if b1e else None),
                _to_d(maps["gr_qty_for_row"](r, 1) if b1e else None),
                _to_d(maps["gr_val_display_for_row"](r, 1) if b1e else None),
                # B2
                _to_d(r.get("b2_lysp_qty") if b2e else None),
                _to_d(r.get("b2_lysp_val") if b2e else None),
                _to_d(r.get("b2_act_qty") if b2e else None),
                _to_d(r.get("b2_act_val") if b2e else None),
                _to_d(r.get("b2_act_gm") if b2e else None),
                _to_d(maps["rev_bx_act_qty_for_row"](r, 2) if b2e else None),
                _to_d(maps["gr_qty_for_row"](r, 2) if b2e else None),
                _to_d(maps["gr_val_display_for_row"](r, 2) if b2e else None),
                # B3
                _to_d(r.get("b3_lysp_qty") if b3e else None),
                _to_d(r.get("b3_lysp_val") if b3e else None),
                _to_d(r.get("b3_act_qty") if b3e else None),
                _to_d(r.get("b3_act_val") if b3e else None),
                _to_d(r.get("b3_act_gm") if b3e else None),
                _to_d(maps["rev_bx_act_qty_for_row"](r, 3) if b3e else None),
                _to_d(maps["gr_qty_for_row"](r, 3) if b3e else None),
                _to_d(maps["gr_val_display_for_row"](r, 3) if b3e else None),
                # B4
                _to_d(r.get("b4_lysp_qty") if b4e else None),
                _to_d(r.get("b4_lysp_val") if b4e else None),
                _to_d(r.get("b4_act_qty") if b4e else None),
                _to_d(r.get("b4_act_val") if b4e else None),
                _to_d(r.get("b4_act_gm") if b4e else None),
                _to_d(maps["rev_bx_act_qty_for_row"](r, 4) if b4e else None),
                _to_d(maps["gr_qty_for_row"](r, 4) if b4e else None),
                _to_d(maps["gr_val_display_for_row"](r, 4) if b4e else None),
                # REV LYSP
                _to_d(rev2),
                _to_d(maps["helpers"]["rev_lysp_qty_for_row"](r)),   # Excel QTY-1 on AKS
                _to_d(r.get("LYSP_SALE_Q")),
                _to_d(r.get("LYSP_SALE_V")),
                _to_d(r.get("LYSP_GM_VAL")),
                _to_s(r.get("stat")),
                _to_d(r.get("rxl_value")),
                _to_d(r.get("lysp_rxl_value")),
                _to_d(maps["min_rxl_gr_qty_for_row"](r) if _fl.get("min_rxl", True) else None),
                _to_d(max(rev2 * (stat_min_lysp_pct(r, min_lysp_pct) / 100), 0) * A.listing_of(r) if _fl.get("min_lysp", True) else None),
                _to_d(max(rev2 * (stat_min_lysp_pct(r, min_lysp_pct) / 100) * asp_v, 0) * A.listing_of(r) if _fl.get("min_lysp", True) else None),
                # Sale-Q per base
                _to_d(maps["sale_q_for_row"](r, 1) if b1e else None),
                _to_d(maps["sale_q_for_row"](r, 2) if b2e else None),
                _to_d(maps["sale_q_for_row"](r, 3) if b3e else None),
                _to_d(maps["sale_q_for_row"](r, 4) if b4e else None),
                # Plan
                _to_d(plan_qty),
                _to_d(plan_val),
                _to_d(d["avg_mix_v"]),
                _to_d(d["avg_mix_cnt_pct"]),
                _to_d(r.get("disp_value")),
                # BGT / SALE_WITH / INTIAL
                # BGT Sale Avg Qty / Val x LISTING
                _to_d(d["new_bgt_sale_avg_qty"] * A.listing_of(r)),
                _to_d(d["new_bgt_sale_avg_val"] * A.listing_of(r)
                      if d["new_bgt_sale_avg_val"] * A.listing_of(r) > 0 else None),
                _to_d(d["sale_str_q"]),
                _to_d(d["sale_str_v"]),
                # INTIAL + Finals x LISTING
                _to_d(d["new_init_sale_q"] * A.listing_of(r)),
                _to_d(d["new_init_sale_v"] * A.listing_of(r)),
                # Finals
                _to_d(d["final_ret_v"] * A.listing_of(r)),
                _to_d(d["final_ret_q"] * A.listing_of(r)),
                _to_d(d["wo_str_v"] * A.listing_of(r)),
                _to_d(d["wo_str_q"] * A.listing_of(r)),
                _to_d(d["with_str_q"] * A.listing_of(r)),
                _to_d(d["with_str_v"] * A.listing_of(r)),
                saved_by,
            )
            batch_rows.append(tup + ((session_id,) if session_id else ()))

        # SALE REVIEW TEMPLATE finals over the whole month (aks_month_plan_finals):
        # overrides Plan Qty .. With STR in place and appends the 7 ADD columns
        # (out_cols ends with FIN.EXTRA_COLS).
        batch_rows = FIN.apply_to_tuples(
            rows, batch_rows, out_cols[:len(out_cols) - len(FIN.EXTRA_COLS)],
            m_lakh=m_lakh, m_str_q_div=m_str_q_div, m_days=m_days,
            ref_flags_fn=ref_flags_fn, to_cell=_to_d,
            # MIN LYSP VAL QTY x Min LYSP % (0 when Min LYSP is off)
            min_lysp_pct=lambda i, r: (stat_min_lysp_pct(r, min_lysp_pct)
                                       if (ref_flags_fn(r) or {}).get("min_lysp", True) else 0),
            gr_tab_pct=gr_tab_pct,
            # Bn GR% QTY gated by the Month Ref Config Bn GR% switch (unset -> on)
            gr_val=FIN.gr_val_fn(maps["helpers"], (b1e, b2e, b3e, b4e), ref_flags_fn))

        key_idx = [out_cols.index(c) for c in ("FY_MONTH", "ST_CD", "MAJ_CAT")]
        batch_rows, dropped = A.dedupe(batch_rows, key_idx)
        total_dropped += dropped
        if dropped:
            logger.warning("[aks month-plan-save] month=%s dropped %d duplicate row(s)",
                           month, dropped)

        res = A.bulk_insert(A.T_RESULT, out_cols,
                            [[A.csv_cell(v) for v in t] for t in batch_rows])
        total_saved += res["rows_loaded"]
        logger.info("[aks month-plan-save] month=%s rows=%s", month, res["rows_loaded"])

    A.assert_unique(
        A.T_RESULT, ("SESSION_ID", "FY_MONTH", "ST_CD", "MAJ_CAT"),
        f"FY = @fy AND FY_MONTH IN ({months_csv})", {"fy": fy_clean})

    duration_ms = int((time.time() - t0) * 1000)
    A.upsert_save_log(
        session_id=session_id, fy=fy_clean, months_csv=months_csv,
        row_count=total_saved, duration_ms=duration_ms, saved_by=saved_by,
        b_months=("", "", "", ""),
        algo_params_json=json.dumps({"st_cds": st_cds, "maj_cats": maj_cats,
                                     "segs": segs, "divs": divs, "sub_divs": sub_divs}),
        gen_start=None)
    logger.info("[aks month-plan-save] %d rows in %dms by %s", total_saved, duration_ms, saved_by)
    return {"rows_saved": total_saved, "duration_ms": duration_ms,
            "target": "snowflake", "table": A.T_RESULT,
            **({"duplicates_dropped": total_dropped} if total_dropped else {})}


@router.post("/month-plan-save")
def month_plan_save(req: AksMonthPlanRequest):
    if not A.is_snowflake(req):
        return MP.month_plan_save(req)
    return save_snowflake(req)
