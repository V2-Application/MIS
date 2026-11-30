"""
Snowflake "Month Wise Plan" — read-only TIME roll-up (mounted at /sf-month-plan).

Sibling of sf_flr_seg.py / sf_flr_revdiv.py, but it rolls up the **time** axis instead of
the merchandise hierarchy. The base plan (ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED_WK) is
grain FY × WK × ST_CD × FLR × MAJ_CAT; this view collapses the weeks of a month into one
row per

    FY_YEAR × FY_MONTH × ST_CD × FLR × MAJ_CAT

so the merchandise grain is untouched — only WK → MONTH changes. Like the other roll-ups it
runs NO engine: it aggregates the LATEST saved snapshot per week.

Month comes from STG_ST_CALENDAR (`MONTHNAME` of the week's start date), the same
mapping the D-Report Month filter uses — so a fiscal week belongs to the month it STARTS in
(a week straddling a month boundary is not split).

Per-column recipe across the weeks of a month:

  • SUM  — flows. Quantities the store actually sells/ships in a week, so a month is their
           total: SALE_QTY_WEEK_TOTAL / SALE_QTY_PD / FINAL SALE-Q (+ W/O CAP twins), the
           REV SALE-Q chain, and the sale budget qty/value.
  • AVG  — stock & state. Fixture counts, DISPLAY_STK, the model/MIN/MAX/BAL chains and the
           LW/LW4/STW/LYSP "AVG WK" windows describe what is STANDING in the store during a
           week, not something that accumulates: a month is their average week. (Summing
           them would report 4-5x the store's real capacity.)
  • MAX  — store/product attributes that are constant across the weeks (ST_FIX, APF, area,
           densities, ST-DIV FIX, and the text dimensions).
  • ALGO — ratios recomputed FROM the aggregated inputs (never averaged): GM%, STR, GP-PSF,
           ST-FLR ACH%, the REVISED FIX / AUTO CONTRIBUTION chain, ST-FLR BALANCE, YTD GR%
           and the AUTO-vs-MODEL/BGT/LYSP gap columns.

Two stored percentages are AVG-ed rather than recomputed — NAT MODEL CONT% and REFERENCE
AUTO CONTRIBUTION — because their engine-side partition is not reproducible from the
snapshot alone; both are near-constant week to week, so the average is the honest figure.
"""
import csv
import io
import os
import re
import tempfile
import logging

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse, FileResponse
from pydantic import BaseModel
from typing import Optional

from ..worker.auto_gandola_sf import get_sf_connection, SAVED, PFX, SF_SCHEMA
from .sf_gandola import (sf_params as _sf_params, _saved_latest_src, _fy_year_labels,
                         MONTH_PERIOD, M_TBL, CAL_TBL, SB_TBL, DB_TBL, _obj_exists)
from . import sf_rollup_store as _store

logger = logging.getLogger(__name__)
router = APIRouter()

_FILT_SAFE = re.compile(r"^[A-Za-z0-9_\-\.&/() ]+$")

# Fiscal-year month order (APR = month 1 … MAR = 12) — drives MONTH_NO, which is what the
# grid and every export ORDER BY sorts on (alphabetical month names would be nonsense).
_FY_MONTHS = ["APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC", "JAN", "FEB", "MAR"]


def _san(vals):
    return [str(v).strip() for v in (vals or []) if str(v).strip() and _FILT_SAFE.match(str(v).strip())]


def _q(v):
    return "'" + str(v).replace("\\", "\\\\").replace("'", "''") + "'"


# ── per-column aggregation recipe ─────────────────────────────────────────────
# Text dimensions carried up (constant within ST × FLR × MAJ_CAT). BK_FLD_STATUS / SSN can in
# principle flip mid-month; MAX then reports the month's representative value.
_TXT_MAX = ["ST_NM", "SEG", "DIV", "SUB_DIV", "SSN", "BK_FLD_STATUS", "BOOK_FOLD_CAT",
            "DIMAPUR_MODEL_STORES", "REF_REMARKS", "REF_REMARKS_WO_CAP"]

# Numeric store/product attributes — constant across weeks, so MAX == the value itself.
_ATTR_MAX = ["ST_FIX", "ST_AREA_SQ_FT", "ST_INSTALLED_FIX", "ST_C_ART_FIX", "ST_B_SZ_FIX",
             "ST_FLR_FIX", "APF", "ST_DIV_FIX",
             "BOOK_FOLD_DENSITY", "NRML_DENSITY", "FINAL_DENSITY"]

# Stock / state / "AVG WK" reference columns — a month is their average week.
_AVG = [
    # model & min/max chain
    "NAT_MIN", "NAT_MAX", "MIN_FIX_REV", "MAX_FIX_REV", "NAT_MODEL", "NAT_MODEL_CONT_PCT",
    "DIMAPUR_MODEL", "NAT_NEW_MODEL", "FINAL_NAT_MODEL",
    "INT_FIX_1", "MIN_FIX_DIM", "MIN_FLR_DIV_FIX", "REM_FLR_DIV_FIX", "REM_FIX",
    "INT_FIX_2", "INT_FIX_3",
    "INI_ST_MODEL_FIX", "ST_MODEL_WITH_ROUNDOFF", "FINAL_ST_MODEL_FIX",
    # W/O CAP fixture chain
    "MAX_FIX_WO_CAP", "MIN_FIX_WO_CAP", "BAL_FIX_WO_CAP", "ST_FLR_BAL_WO_CAP",
    "ST_RMN_BAL_FIX_WO_CAP", "INI_FINAL_FIX_WO_CAP", "FINAL_FIX_ROUNDOFF_WO_CAP",
    "DISPLAY_STK_WO_CAP", "MIN_STR_WO_CAP",
    # capped fixture chain
    "MAX_FIX", "ST_MDL_MIN_FIX", "MIN_ST_FLR_DIV_FIX", "REM_ST_FLR_DIV_FIX", "REM_ST_FLR_FIX",
    "INT_ST_FIX_2", "INT_ST_FIX_3", "MIN_FIX", "BAL_FIX", "ST_FLR_BAL", "ST_RMN_BAL_FIX",
    "INI_FINAL_FIX", "FINAL_FIX_ROUNDOFF", "DISPLAY_STK", "MIN_STR",
    # LYSP / YTD weekly-average reference stats (already per-week averages → average them)
    "LYSP_SSN_AVG_WK_SALE_Q", "LYSP_SSN_AVG_WK_SALE_V", "LYSP_SSN_AVG_WK_GM_V",
    "REV_LYSP_AVG_WK_SALE_Q",
    "ST_YTD_AVG_WK_LY_SALE_Q", "ST_YTD_AVG_WK_LY_SALE_V", "ST_YTD_AVG_WK_LY_GM_V",
    "REV_ST_YTD_AVG_WK_LY_SALE_Q",
    "ST_YTD_AVG_WK_CY_SALE_Q", "ST_YTD_AVG_WK_CY_SALE_V", "ST_YTD_AVG_WK_CY_GM_V",
    "REV_ST_YTD_AVG_WK_CY_SALE_Q",
    "ST_MAJ_YTD_AVG_WK_LY_SALE_Q", "ST_MAJ_YTD_AVG_WK_LY_SALE_V", "ST_MAJ_YTD_AVG_WK_LY_GM_V",
    "REV_ST_MAJ_YTD_AVG_WK_LY_SALE_Q",
    "ST_MAJ_YTD_AVG_WK_CY_SALE_Q", "ST_MAJ_YTD_AVG_WK_CY_SALE_V", "ST_MAJ_YTD_AVG_WK_CY_GM_V",
    "REV_ST_MAJ_YTD_AVG_WK_CY_SALE_Q",
    # reference family pass-through
    "REFERENCE_REVISED_FIX", "REFERENCE_AUTO_CONTRIBUTION_FIX",
]

# Flows — a month is their total.
_SUM = ["BGT_SALE_QTY", "BGT_SALE_QTY_WO_CAP", "SALE_QTY_PD", "SALE_QTY_PD_WO_CAP",
        "FINAL_SALE_Q", "FINAL_SALE_Q_WO_CAP",
        "REV_SALE_Q_BASE_ON_ST_GR", "REV_SALE_Q_BASE_ON_ST_MAJ_CAT", "MIN_LYSP_WK_AVG_SALE_Q"]

# LW / LW4 / STW / LY_SSN / LYSP_WK families: (engine prefix, report label prefix).
_FAMS = [("LW", "LW"), ("LW4", "LW4"), ("STW", "STW"), ("LY_SSN", "LYSP_SSN"), ("LYSP_WK", "LYSP_WK")]
_FAM_REV = {"LW": "LW_REVISED_FIX", "LW4": "LW4_REVISED_FIX", "STW": "STW_F_ST_FIX",
            "LY_SSN": "LYSP_SSN_REVISED_FIX", "LYSP_WK": "LYSP_WK_REVISED_FIX"}
# Family members averaged across the weeks; the rest (GM%, STR, GP-PSF, ACH%, revised fix,
# contribution) are ALGO — recomputed in `calc` / the final SELECT from these.
_FAM_AVG = ["AVG_STK_Q", "AVG_STK_V", "AVG_SALE_Q", "AVG_SALE_V", "AVG_GM_V",
            "STK_BASE_FIX", "ST_FLR_GP_PSF"]

_GAP_LABELS = {
    "AUTO  VS MODEL FIX GAP", "AUTO  VS MODEL % GAP", "MODEL GAP REMARKS",
    "AUTO  VS BGT FIX GAP", "AUTO  VS BGT % GAP", "BGT GAP REMARKS",
    "AUTO  VS LYSP SSN WK FIX GAP", "AUTO  VS LYSP SSN WK % GAP", "LYSP SSN WK GAP REMARKS",
}
_GAP_KEY_LABELS = [
    "FY_YEAR", "FY_MONTH", "MONTH_PERIOD", "MONTH_STRT", "MONTH_END", "WEEKS", "WK_CNT",
    "ST_CD", "ST_NM", "CLUSTER", "RDC_CD", "RDC_NM", "REF_ST_CD", "STATUS", "FLR",
    "SEG", "DIV", "REV-DIV", "SUB_DIV", "REV SUB-DIV", "MAJ_CAT", "SSN",
    "BK_FLD_STATUS", "BOOK-FOLD CAT", "BOOK-FOLD DENSITY", "NRML DENSITY", "FINAL DENSITY",
    "ST_FIX",
]


def _saved_col_set(conn):
    try:
        cur = conn.cursor()
        cur.execute("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS "
                    "WHERE TABLE_SCHEMA=%s AND TABLE_NAME=%s", (SF_SCHEMA, SAVED))
        return {r[0].upper() for r in cur.fetchall()}
    except Exception:
        return set()


def _base_where(filters):
    """Filter predicate injected into _saved_latest_src's inner WHERE. Returns a BARE boolean
    expression (no leading AND) — _saved_latest_src wraps it as ` AND (<expr>)`."""
    f = filters or {}
    preds = []
    for key, col in (("st_cds", "ST_CD"), ("segs", "SEG"), ("divs", "DIV"),
                     ("sub_divs", "SUB_DIV"), ("maj_cats", "MAJ_CAT"), ("bk_flds", "BK_FLD_STATUS")):
        vals = _san(f.get(key))
        if vals:
            preds.append(f"{col} IN (" + ",".join(_q(v) for v in vals) + ")")
    for key, col in (("states", "STATE"), ("statuses", "STATUS")):
        vals = _san(f.get(key))
        if vals:
            preds.append(f"ST_CD IN (SELECT ST_CD FROM {M_TBL} WHERE {col} IN ("
                         + ",".join(_q(v) for v in vals) + "))")
    return " AND ".join(preds)


def _agg_core(conn, fy, weeks, filters=None, extra_where="", view=None):
    """Build the WITH…SELECT producing the month-rolled ST × FLR × MAJ_CAT rows (no ORDER/LIMIT).
    Returns (sql_core, labels)."""
    have = _saved_col_set(conn)

    def gnum(c):   # numeric raw col, guarded (0 when absent from an older snapshot)
        return f"NVL(A.{c},0)" if (not have or c.upper() in have) else "0"

    def gtxt(c):
        return f"A.{c}" if (not have or c.upper() in have) else "NULL"

    _preds = [w for w in (_base_where(filters), (extra_where or "").strip()) if w]
    src = _saved_latest_src(fy, weeks, " AND ".join(_preds))

    # ── week → month, from the fiscal calendar (a week belongs to the month it starts in) ──
    has_cal = _obj_exists(conn, CAL_TBL)
    if has_cal:
        cal_join = (
            f"LEFT JOIN (SELECT FY, FY_FY_WK, UPPER(LEFT(MONTHNAME(MIN(FY_WK_ST_DT)),3)) AS MONTH_NM, "
            f"MIN(FY_WK_ST_DT) AS WK_STRT, MAX(FY_WK_END_DT) AS WK_END "
            f"FROM {CAL_TBL} GROUP BY FY, FY_FY_WK) CAL "
            f"ON CAL.FY_FY_WK=A.FY_WEEK AND CAL.FY=CONCAT(LEFT(A.FY_YEAR,4),'-',RIGHT(A.FY_YEAR,2))")
        month_nm, wk_strt, wk_end = "NVL(CAL.MONTH_NM,'NA')", "CAL.WK_STRT", "CAL.WK_END"
    else:
        cal_join, month_nm = "", "'NA'"
        wk_strt, wk_end = "CAST(NULL AS DATE)", "CAST(NULL AS DATE)"
    month_no = ("DECODE(" + month_nm + ","
                + ",".join(f"'{m}',{i + 1}" for i, m in enumerate(_FY_MONTHS)) + ",99)")
    month_pd = ("DECODE(" + month_nm + ","
                + ",".join(f"'{m}',{_q(MONTH_PERIOD[m])}" for m in _FY_MONTHS) + ",'')")

    # ── sale / display budgets: not stored in the snapshot, so week-picked per maj-cat here
    # (same source & week-pick as sf_gandola._report_spec). Sale budget is a flow (SUM);
    # BGT FIX / BGT DISP-Q are weekly display targets, i.e. state (AVG).
    _fy_l = str(fy)
    _fy_s = f"{_fy_l[:4]}-{_fy_l[-2:]}" if re.match(r"^\d{4}-\d{4}$", _fy_l) else _fy_l
    _fy_in = f"'{_fy_l}','{_fy_s}'"

    def _wk_pick(alias, suffix):
        branches = " ".join(f"WHEN {w} THEN {alias}.WK_{w}_{suffix}" for w in range(1, 54))
        return f"NVL(CASE A.FY_WEEK {branches} END, 0)"

    if _obj_exists(conn, SB_TBL):
        sb_join = (f"LEFT JOIN {SB_TBL} SB ON TRIM(SB.ST_CD)=A.ST_CD AND TRIM(SB.MAJ_CAT)=A.MAJ_CAT "
                   f"AND TRIM(SB.FY) IN ({_fy_in})")
        bgt_sale_q, bgt_sale_v = _wk_pick("SB", "QTY"), _wk_pick("SB", "VALUE")
    else:
        sb_join, bgt_sale_q, bgt_sale_v = "", "0", "0"
    if _obj_exists(conn, DB_TBL):
        db_join = (f"LEFT JOIN {DB_TBL} DB ON TRIM(DB.ST_CD)=A.ST_CD AND TRIM(DB.MAJ_CAT)=A.MAJ_CAT "
                   f"AND TRIM(DB.FY) IN ({_fy_in})")
        bgt_fix, bgt_disp_q = _wk_pick("DB", "BGT_FIX"), _wk_pick("DB", "BGT_DISP_Q")
    else:
        db_join, bgt_fix, bgt_disp_q = "", "0", "0"

    # ── base: one row per source week, tagged with its month ──
    base_cols = [
        "A.FY_YEAR AS FY_YEAR", f"{month_nm} AS MONTH_NM", f"{month_no} AS MONTH_NO",
        f"{month_pd} AS MONTH_PD", "A.FY_WEEK AS FY_WEEK",
        f"{wk_strt} AS WK_STRT", f"{wk_end} AS WK_END",
        "A.ST_CD AS ST_CD", "NVL(A.FLR,'NA') AS FLR", "A.MAJ_CAT AS MAJ_CAT",
    ]
    base_cols += [f"{gtxt(c)} AS {c}" for c in _TXT_MAX]
    base_cols += [f"{gnum(c)} AS {c}" for c in _ATTR_MAX + _AVG + _SUM]
    for p, _rp in _FAMS:
        base_cols += [f"{gnum(f'{p}_{s}')} AS {p}_{s}" for s in _FAM_AVG]
    base_cols += [f"{bgt_sale_q} AS BGT_SALE_BUDGET_QTY", f"{bgt_sale_v} AS BGT_SALE_BUDGET_VAL",
                  f"{bgt_fix} AS BGT_FIX", f"{bgt_disp_q} AS BGT_DISP_Q"]
    base = f"SELECT {', '.join(base_cols)} FROM {src} A {cal_join} {sb_join} {db_join}"

    # ── agg: collapse the weeks of the month ──
    agg_cols = (
        ["FY_YEAR", "MONTH_NO", "MONTH_NM", "MONTH_PD", "ST_CD", "FLR", "MAJ_CAT",
         "MIN(WK_STRT) AS MONTH_STRT", "MAX(WK_END) AS MONTH_END",
         "COUNT(*) AS WK_CNT",
         "LISTAGG(TO_VARCHAR(FY_WEEK), ',') WITHIN GROUP (ORDER BY FY_WEEK) AS WEEKS"]
        + [f"MAX({c}) AS {c}" for c in _TXT_MAX + _ATTR_MAX]
        + [f"AVG({c}) AS {c}" for c in _AVG]
        + [f"SUM({c}) AS {c}" for c in _SUM]
        + ["SUM(BGT_SALE_BUDGET_QTY) AS BGT_SALE_BUDGET_QTY",
           "SUM(BGT_SALE_BUDGET_VAL) AS BGT_SALE_BUDGET_VAL",
           "AVG(BGT_FIX) AS BGT_FIX", "AVG(BGT_DISP_Q) AS BGT_DISP_Q"]
    )
    for p, _rp in _FAMS:
        agg_cols += [f"AVG({p}_{s}) AS {p}_{s}" for s in _FAM_AVG]
    agg = (f"SELECT {', '.join(agg_cols)} FROM base "
           f"GROUP BY FY_YEAR, MONTH_NO, MONTH_NM, MONTH_PD, ST_CD, FLR, MAJ_CAT")

    # ── calc: ALGO ratios rebuilt from the aggregated inputs ──
    calc_extra = []
    for p, _rp in _FAMS:
        calc_extra.append(f"NVL({p}_AVG_GM_V / NULLIF({p}_AVG_SALE_V,0),0) AS {p}_GM_PCT_C")
        # STR = STK_V / (SALE_V − GM_V), guarded on a non-positive denominator
        calc_extra.append(
            f"NVL({p}_AVG_STK_V / NULLIF(CASE WHEN ({p}_AVG_SALE_V - {p}_AVG_GM_V) > 0 "
            f"THEN ({p}_AVG_SALE_V - {p}_AVG_GM_V) ELSE 0 END, 0), 0) AS {p}_STR_C")
        _psf = f"NVL({p}_AVG_GM_V / NULLIF({p}_STK_BASE_FIX * NULLIF(APF,0), 0), 0)"
        calc_extra.append(f"{_psf} AS {p}_PSF_C")
        _ach = f"NVL(({_psf}) / NULLIF({p}_ST_FLR_GP_PSF, 0), 0)"
        calc_extra.append(f"{_ach} AS {p}_ACH_C")
        calc_extra.append(f"({p}_STK_BASE_FIX * ({_ach})) AS {p}_FFIX_C")
    # LYSP / YTD GM% and GR% — ratios of the aggregated value columns, never averaged.
    for src_p, out in (("LYSP_SSN_AVG_WK", "LYSP_SSN_GM_PCT_C"),
                       ("ST_YTD_AVG_WK_LY", "ST_YTD_LY_GM_PCT_C"),
                       ("ST_YTD_AVG_WK_CY", "ST_YTD_CY_GM_PCT_C"),
                       ("ST_MAJ_YTD_AVG_WK_LY", "ST_MAJ_YTD_LY_GM_PCT_C"),
                       ("ST_MAJ_YTD_AVG_WK_CY", "ST_MAJ_YTD_CY_GM_PCT_C")):
        calc_extra.append(f"NVL({src_p}_GM_V / NULLIF({src_p}_SALE_V,0),0) AS {out}")
    calc_extra.append("NVL(ST_YTD_AVG_WK_CY_SALE_Q / NULLIF(ST_YTD_AVG_WK_LY_SALE_Q,0) - 1, 0) "
                      "AS ST_YTD_GR_PCT_C")
    calc_extra.append("NVL(ST_MAJ_YTD_AVG_WK_CY_SALE_Q / NULLIF(ST_MAJ_YTD_AVG_WK_LY_SALE_Q,0) - 1, 0) "
                      "AS ST_MAJ_YTD_GR_PCT_C")
    calc = f"SELECT agg.*, {', '.join(calc_extra)} FROM agg"

    # ── final: labels, master join, and the window columns (contribution / floor balance) ──
    has_m = _obj_exists(conn, PFX + "ST_MASTER")
    m_join = f"LEFT JOIN {M_TBL} M ON M.ST_CD=C.ST_CD" if has_m else ""

    def mcol(c):
        return f"M.{c}" if has_m else "CAST(NULL AS VARCHAR)"

    CY, LY = _fy_year_labels(fy)
    _gm = "CASE WHEN C.DIV='LS' THEN C.DIV ELSE C.SEG END"
    rev_div = f"CASE WHEN C.SEG='GM' THEN ({_gm}) ELSE C.DIV END"
    rev_sub_div = f"CASE WHEN C.SEG='GM' THEN ({_gm}) ELSE C.SUB_DIV END"
    # Month-scoped floor window: same partition as the weekly plan, with the month added.
    _flr_part = "PARTITION BY C.ST_CD, C.FLR, C.MONTH_NO"

    _ffr = "C.FINAL_FIX_ROUNDOFF"
    def _gap_fix(other): return f"CASE WHEN {_ffr}>0 THEN NVL({_ffr} - ({other}),0) ELSE 0 END"
    def _gap_pct(other): return f"CASE WHEN {_ffr}>0 THEN NVL({_ffr}/NULLIF(({other}),0) - 1,0) ELSE 0 END"
    def _gap_rem(pct): return f"CASE WHEN ({pct}) < -0.3 OR ({pct}) > 0.3 THEN 'GAP REVIEW' ELSE '' END"
    _model_pct = _gap_pct("C.FINAL_ST_MODEL_FIX")
    _bgt_pct = _gap_pct("C.BGT_FIX")
    _lysp_pct = _gap_pct("C.LY_SSN_FFIX_C")

    def col(expr, label):
        return f'{expr} AS "{label}"'

    sel = [
        col("C.FY_YEAR", "FY_YEAR"), col("C.MONTH_NM", "FY_MONTH"), col("C.MONTH_PD", "MONTH_PERIOD"),
        col("C.MONTH_STRT", "MONTH_STRT"), col("C.MONTH_END", "MONTH_END"),
        col("C.WEEKS", "WEEKS"), col("C.WK_CNT", "WK_CNT"),
        col("C.ST_CD", "ST_CD"), col("C.ST_NM", "ST_NM"),
        col(mcol("CLUSTER"), "CLUSTER"), col(mcol("RDC_CD"), "RDC_CD"), col(mcol("RDC_NM"), "RDC_NM"),
        col(mcol("REF_ST_CD"), "REF_ST_CD"), col(mcol("STATUS"), "STATUS"),
        col("C.FLR", "FLR"),
        col("C.SEG", "SEG"), col("C.DIV", "DIV"), col(rev_div, "REV-DIV"),
        col("C.SUB_DIV", "SUB_DIV"), col(rev_sub_div, "REV SUB-DIV"),
        col("C.MAJ_CAT", "MAJ_CAT"), col("C.SSN", "SSN"),
        col("C.BK_FLD_STATUS", "BK_FLD_STATUS"), col("C.BOOK_FOLD_CAT", "BOOK-FOLD CAT"),
        col("C.ST_FIX", "ST_FIX"), col("C.ST_AREA_SQ_FT", "ST_AREA_SQ_FT"),
        col("C.ST_INSTALLED_FIX", "ST-INSTALLED FIX"), col("C.ST_C_ART_FIX", "ST C-ART FIX"),
        col("C.ST_B_SZ_FIX", "ST B-SZ FIX"), col("C.ST_FLR_FIX", "ST_FLR / REM_FIX"),
        col("C.BOOK_FOLD_DENSITY", "BOOK-FOLD DENSITY"), col("C.NRML_DENSITY", "NRML DENSITY"),
        col("C.FINAL_DENSITY", "FINAL DENSITY"), col("C.APF", "APF"),
        col("C.DIMAPUR_MODEL_STORES", "DIMAPUR MODEL STORES"),
        col("C.NAT_MIN", "NAT_MIN"), col("C.NAT_MAX", "NAT_MAX"),
        col("C.MIN_FIX_REV", "REV MIN-FIX 1"), col("C.MAX_FIX_REV", "REV MAX-FIX 1"),
        col("C.NAT_MODEL", "NAT_MODEL"), col("C.DIMAPUR_MODEL", "DIMAPUR MODEL"),
        col("C.NAT_NEW_MODEL", "NAT NEW MODEL"), col("C.FINAL_NAT_MODEL", "FINAL NAT MODEL"),
        col("C.NAT_MODEL_CONT_PCT", "NAT MODEL CONT%"), col("C.ST_DIV_FIX", "ST-DIV FIX"),
        col("C.INT_FIX_1", "INT FIX-1"), col("C.MIN_FIX_DIM", "MIN FIX"),
        col("C.MIN_FLR_DIV_FIX", "MIN FLR-DIV FIX"), col("C.REM_FLR_DIV_FIX", "REM FLR-DIV FIX"),
        col("C.REM_FIX", "REM FIX"), col("C.INT_FIX_2", "INT FIX-2"), col("C.INT_FIX_3", "INT FIX-3"),
        col("C.INI_ST_MODEL_FIX", "INI_ST_MODEL_FIX"),
        col("C.ST_MODEL_WITH_ROUNDOFF", "ST_MODEL_WITH_ROUNDOFF"),
        col("C.FINAL_ST_MODEL_FIX", "FINAL_ST_MODEL_FIX"),
        col(f"(C.ST_FLR_FIX - SUM(C.FINAL_ST_MODEL_FIX) OVER ({_flr_part}))", "ST-FLR BALANCE"),
    ]
    for p, rp in _FAMS:
        sel += [
            col(f"C.{p}_AVG_STK_Q", f"{rp}_AVG_STK_Q"), col(f"C.{p}_AVG_STK_V", f"{rp}_AVG_STK_V"),
            col(f"C.{p}_AVG_SALE_Q", f"{rp}_AVG_SALE_Q"), col(f"C.{p}_AVG_SALE_V", f"{rp}_AVG_SALE_V"),
            col(f"C.{p}_AVG_GM_V", f"{rp}_AVG_GM_V"), col(f"C.{p}_GM_PCT_C", f"{rp}_GM_PCT"),
            col(f"C.{p}_STK_BASE_FIX", f"{rp}_STK_BASE_FIX"), col(f"C.{p}_STR_C", f"{rp}_STR"),
            col(f"C.{p}_PSF_C", f"{rp}_ST_MAJ_CAT_GP_PSF"),
            col(f"C.{p}_ST_FLR_GP_PSF", f"{rp}_ST_FLR_GP_PSF"),
            col(f"C.{p}_ACH_C", f"{rp}_ST_FLR_ACH_PCT"), col(f"C.{p}_FFIX_C", _FAM_REV[p]),
            col(f"NVL(C.{p}_FFIX_C / NULLIF(SUM(C.{p}_FFIX_C) OVER ({_flr_part}),0),0)",
                f"{rp}_AUTO_CONTRIBUTION_FIX"),
        ]
    sel += [
        col("C.MAX_FIX_WO_CAP", "MAX_FIX W/O CAP"), col("C.MIN_FIX_WO_CAP", "MIN_FIX W/O CAP"),
        col("C.BAL_FIX_WO_CAP", "BAL_FIX W/O CAP"), col("C.ST_FLR_BAL_WO_CAP", "ST_FLR_BAL W/O CAP"),
        col("C.ST_RMN_BAL_FIX_WO_CAP", "ST_RMN_BAL_FIX W/O CAP"),
        col("C.INI_FINAL_FIX_WO_CAP", "INI_FINAL_FIX W/O CAP"),
        col("C.FINAL_FIX_ROUNDOFF_WO_CAP", "FINAL_FIX_ROUNDOFF W/O CAP"),
        col("C.REF_REMARKS_WO_CAP", "REF_REMARKS W/O CAP"),
        col("C.DISPLAY_STK_WO_CAP", "DISPLAY_STK W/O CAP"), col("C.MIN_STR_WO_CAP", "MIN_STR W/O CAP"),
        col("C.MAX_FIX", "MAX_FIX"),
        col("C.ST_MDL_MIN_FIX", "ST-MDL MIN FIX"), col("C.MIN_ST_FLR_DIV_FIX", "MIN ST-FLR-DIV FIX"),
        col("C.REM_ST_FLR_DIV_FIX", "REM ST-FLR-DIV FIX"), col("C.REM_ST_FLR_FIX", "REM ST-FLR FIX"),
        col("C.INT_ST_FIX_2", "INT ST-FIX-2"), col("C.INT_ST_FIX_3", "INT ST-FIX-3"),
        col("C.MIN_FIX", "MIN_FIX"), col("C.BAL_FIX", "BAL_FIX"),
        col("C.ST_FLR_BAL", "ST_FLR_BAL"), col("C.ST_RMN_BAL_FIX", "ST_RMN_BAL_FIX"),
        col("C.INI_FINAL_FIX", "INI_FINAL_FIX"), col("C.FINAL_FIX_ROUNDOFF", "FINAL_FIX_ROUNDOFF"),
        col("C.REF_REMARKS", "REF_REMARKS"), col("C.DISPLAY_STK", "DISPLAY_STK"),
        col("C.MIN_STR", "MIN_STR"),
        col("C.BGT_SALE_QTY_WO_CAP", "SALE_QTY_MONTH_TOTAL W/O CAP"),
        col("C.SALE_QTY_PD_WO_CAP", "SALE_QTY_PD W/O CAP"),
        col("C.BGT_SALE_QTY", "SALE_QTY_MONTH_TOTAL"), col("C.SALE_QTY_PD", "SALE_QTY_PD"),
        col("C.LYSP_SSN_AVG_WK_SALE_Q", f"LYSP SSN AVG WK SALE-Q ({LY})"),
        col("C.LYSP_SSN_AVG_WK_SALE_V", f"LYSP SSN AVG WK SALE-V ({LY})"),
        col("C.LYSP_SSN_AVG_WK_GM_V", f"LYSP SSN AVG WK GM-V ({LY})"),
        col("C.LYSP_SSN_GM_PCT_C", f"LYSP AVG WK GM% ({LY})"),
        col("C.REV_LYSP_AVG_WK_SALE_Q", f"REV LYSP AVG WK SALE-Q ({LY})"),
        col("C.ST_YTD_AVG_WK_LY_SALE_Q", f"ST YTD AVG WK SALE-Q ({LY})"),
        col("C.ST_YTD_AVG_WK_LY_SALE_V", f"ST YTD AVG WK SALE-V ({LY})"),
        col("C.ST_YTD_AVG_WK_LY_GM_V", f"ST YTD AVG WK GM-V ({LY})"),
        col("C.ST_YTD_LY_GM_PCT_C", f"ST YTD AVG WK GM% ({LY})"),
        col("C.REV_ST_YTD_AVG_WK_LY_SALE_Q", f"REV ST YTD AVG WK SALE-Q ({LY})"),
        col("C.ST_YTD_AVG_WK_CY_SALE_Q", f"ST YTD AVG WK SALE-Q ({CY})"),
        col("C.ST_YTD_AVG_WK_CY_SALE_V", f"ST YTD AVG WK SALE-V ({CY})"),
        col("C.ST_YTD_AVG_WK_CY_GM_V", f"ST YTD AVG WK GM-V ({CY})"),
        col("C.ST_YTD_CY_GM_PCT_C", f"ST YTD AVG WK GM% ({CY})"),
        col("C.REV_ST_YTD_AVG_WK_CY_SALE_Q", f"REV ST YTD AVG WK SALE-Q ({CY})"),
        col("C.ST_YTD_GR_PCT_C", "ST YTD  AVG WK GR%"),
        col("C.ST_MAJ_YTD_AVG_WK_LY_SALE_Q", f"ST YTD MAJ-CAT WK AVG SALE -Q ({LY})"),
        col("C.ST_MAJ_YTD_AVG_WK_LY_SALE_V", f"ST YTD MAJ-CAT WK AVG SALE -V ({LY})"),
        col("C.ST_MAJ_YTD_AVG_WK_LY_GM_V", f"ST YTD MAJ-CAT WK AVG GM-V ({LY})"),
        col("C.ST_MAJ_YTD_LY_GM_PCT_C", f"ST YTD MAJ-CAT WK AVG GM% ({LY})"),
        col("C.REV_ST_MAJ_YTD_AVG_WK_LY_SALE_Q", f"REV ST YTD MAJ-CAT WK AVG SALE -Q ({LY})"),
        col("C.ST_MAJ_YTD_AVG_WK_CY_SALE_Q", f"ST YTD MAJ-CAT WK AVG SALE-Q ({CY})"),
        col("C.ST_MAJ_YTD_AVG_WK_CY_SALE_V", f"ST YTD MAJ-CAT WK AVG SALE-V ({CY})"),
        col("C.ST_MAJ_YTD_AVG_WK_CY_GM_V", f"ST YTD MAJ-CAT WK AVG GM-V ({CY})"),
        col("C.ST_MAJ_YTD_CY_GM_PCT_C", f"ST YTD MAJ-CAT WK AVG GM% ({CY})"),
        col("C.REV_ST_MAJ_YTD_AVG_WK_CY_SALE_Q", f"REV ST YTD MAJ-CAT WK AVG SALE -Q ({CY})"),
        col("C.ST_MAJ_YTD_GR_PCT_C", "YTD ST-MAJ-CAT WK AVG GR%"),
        col("C.REV_SALE_Q_BASE_ON_ST_GR", "REV SALE-Q BASE ON ST GR%"),
        col("C.REV_SALE_Q_BASE_ON_ST_MAJ_CAT", "REV SALE-Q BASE ON ST-MAJ-CAT GR%"),
        col("C.MIN_LYSP_WK_AVG_SALE_Q", "MIN LYSP WK AVG SALE-Q (80%)"),
        col("C.FINAL_SALE_Q", "FINAL SALE -Q"), col("C.FINAL_SALE_Q_WO_CAP", "FINAL SALE -Q W/O CAP"),
        col("C.BGT_SALE_BUDGET_QTY", "BGT SALE_BUDGET_QTY"),
        col("C.BGT_SALE_BUDGET_VAL", "BGT SALE_BUDGET_VAL"),
        col("C.BGT_FIX", "BGT FIX"), col("C.BGT_DISP_Q", "BGT DISP-Q"),
        col("C.REFERENCE_REVISED_FIX", "REFERENCE_REVISED_FIX"),
        col("C.REFERENCE_AUTO_CONTRIBUTION_FIX", "REFERENCE_AUTO_CONTRIBUTION_FIX"),
        col(_gap_fix("C.FINAL_ST_MODEL_FIX"), "AUTO  VS MODEL FIX GAP"),
        col(_model_pct, "AUTO  VS MODEL % GAP"), col(_gap_rem(_model_pct), "MODEL GAP REMARKS"),
        col(_gap_fix("C.BGT_FIX"), "AUTO  VS BGT FIX GAP"),
        col(_bgt_pct, "AUTO  VS BGT % GAP"), col(_gap_rem(_bgt_pct), "BGT GAP REMARKS"),
        col(_gap_fix("C.LY_SSN_FFIX_C"), "AUTO  VS LYSP SSN WK FIX GAP"),
        col(_lysp_pct, "AUTO  VS LYSP SSN WK % GAP"), col(_gap_rem(_lysp_pct), "LYSP SSN WK GAP REMARKS"),
    ]
    if view == "gap":
        keys = [s for lbl in _GAP_KEY_LABELS for s in sel if s.rsplit(' AS "', 1)[1][:-1] == lbl]
        gaps = [s for s in sel if s.rsplit(' AS "', 1)[1][:-1] in _GAP_LABELS]
        sel = keys + gaps
    else:
        sel = [s for s in sel if s.rsplit(' AS "', 1)[1][:-1] not in _GAP_LABELS]

    labels = [s.rsplit(' AS "', 1)[1][:-1] for s in sel]
    sql_core = (f"WITH base AS ({base}), agg AS ({agg}), calc AS ({calc}) "
                f"SELECT {', '.join(sel)} FROM calc C {m_join}")
    return sql_core, labels


_ORDER = "ORDER BY C.MONTH_NO, C.ST_CD, C.FLR, C.MAJ_CAT"


# ── Generate & store (ST_FLR_MAJ_CAT_MONTH_PLAN) ───────────────────────
# The roll-up above is minutes of Snowflake work per read, so it can be materialised once per
# FY+month into its own table and read back from there (`source:'table'`). Keyed by FY_MONTH: a
# generate replaces whole months, so the weeks folded into a month are exactly the ones picked when
# it was generated (WEEKS / WK_CNT record them). See sf_rollup_store.py.
#
# Some labels embed the fiscal year ("ST YTD AVG WK SALE-Q (2026-27)"). They are stored under
# FY-agnostic "(CY)" / "(LY)" names and aliased back to the requested FY on read, so ONE table
# serves every FY. MONTH_NO isn't a report column, so a stored read re-derives the month order.
def _canon(label, fy):
    cy, ly = _fy_year_labels(fy)
    if cy:
        label = label.replace(f"({cy})", "(CY)")
    if ly:
        label = label.replace(f"({ly})", "(LY)")
    return label


_MONTH_ORDER_SQL = ("ORDER BY DECODE(C.\"FY_MONTH\","
                    + ",".join(f"'{m}',{i + 1}" for i, m in enumerate(_FY_MONTHS))
                    + ",99), C.\"ST_CD\", C.\"FLR\", C.\"MAJ_CAT\"")

STORE = _store.RollupStore(
    slug="month_plan", label="Month Wise Plan", table=PFX + "ST_FLR_MAJ_CAT_MONTH_PLAN",
    live=lambda conn, fy, weeks, filters, extra_where, view: _agg_core(
        conn, fy, weeks, filters=filters, extra_where=extra_where, view=view),
    live_order=_ORDER, table_order=_MONTH_ORDER_SQL, key="month", canon=_canon)
_store.mount(router, STORE)


# ── request models ──────────────────────────────────────────────────────────────
class ResultReq(BaseModel):
    fy: str
    weeks: Optional[list] = None
    session_id: Optional[str] = None
    page: int = 1
    limit: int = 2000
    view: Optional[str] = "plan"
    filters: Optional[dict] = None
    col_filters: Optional[dict] = None
    source: Optional[str] = None          # 'table' → read the generated table; default = live


class ExportReq(BaseModel):
    fy: str
    weeks: Optional[list] = None
    session_id: Optional[str] = None
    split_dim: Optional[str] = None
    view: Optional[str] = "plan"
    filters: Optional[dict] = None
    source: Optional[str] = None


def _resolve(conn, req, extra_where=""):
    """Live aggregation or a read of the generated table, per req.source (see sf_rollup_store)."""
    return STORE.resolve(conn, req.fy, req.weeks, filters=req.filters, extra_where=extra_where,
                         view=req.view, source=req.source)


def _need_core(R):
    if R.not_generated:
        raise HTTPException(400, R.meta.get("reason") or "nothing generated for this selection")
    return R


# ── routes ──────────────────────────────────────────────────────────────────────
@router.get("/params")
def params():
    return _sf_params()


@router.post("/result")
def result(req: ResultReq):
    if not req.fy:
        raise HTTPException(400, "fy is required")
    if not req.weeks:
        raise HTTPException(400, "pick at least one week — months are rolled up from the picked weeks")
    limit = max(1, min(int(req.limit or 2000), 5000))
    page = max(1, int(req.page or 1))
    offset = (page - 1) * limit
    conn = get_sf_connection()
    try:
        R = _resolve(conn, req)
        if R.not_generated:
            return {"columns": R.labels, "rows": [], "total": 0, "page": page, "shown": 0,
                    **R.meta, **STORE.provenance(conn, req.fy)}
        cur = conn.cursor()
        cur.execute(f"{R.core} {R.order} LIMIT {limit} OFFSET {offset}")
        rows = [list(r) for r in cur.fetchall()]
        total = cur.execute(f"SELECT COUNT(*) FROM ({R.core}) t").fetchone()[0]
        meta = dict(R.meta)
        if R.from_table:
            meta.update(STORE.provenance(conn, req.fy, R.where))
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(502, f"sf-month-plan result failed: {e}")
    finally:
        conn.close()
    return {"columns": R.labels, "rows": rows, "total": total, "page": page,
            "shown": len(rows), **meta}


def _stream_csv(sql):
    def _gen():
        conn = get_sf_connection()
        try:
            cur = conn.cursor()
            cur.execute(sql)
            cols = [c[0] for c in cur.description]
            buf = io.StringIO(); w = csv.writer(buf)
            w.writerow(cols); yield buf.getvalue(); buf.seek(0); buf.truncate(0)
            while True:
                batch = cur.fetchmany(2000)
                if not batch:
                    break
                for r in batch:
                    w.writerow(["" if v is None else v for v in r])
                yield buf.getvalue(); buf.seek(0); buf.truncate(0)
        finally:
            conn.close()
    return _gen


@router.post("/result-export")
def result_export(req: ExportReq):
    if not req.fy:
        raise HTTPException(400, "fy is required")
    conn = get_sf_connection()
    try:
        R = _need_core(_resolve(conn, req))
        sql = f"{R.core} {R.order}"
    finally:
        conn.close()
    fn = f"sf_month_plan_{req.fy}.csv"
    return StreamingResponse(_stream_csv(sql)(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{fn}"'})


@router.post("/result-export-xlsx")
def result_export_xlsx(req: ExportReq):
    if not req.fy:
        raise HTTPException(400, "fy is required")
    from openpyxl import Workbook
    conn = get_sf_connection()
    tmp = tempfile.NamedTemporaryFile(prefix="sf_month_plan_", suffix=".xlsx", delete=False)
    tmp.close()
    try:
        R = _need_core(_resolve(conn, req))
        cur = conn.cursor()
        cur.execute(f"{R.core} {R.order}")
        cols = [c[0] for c in cur.description]
        wb = Workbook(write_only=True); ws = wb.create_sheet("Data1")
        ws.append(cols)
        while True:
            batch = cur.fetchmany(4000)
            if not batch:
                break
            for r in batch:
                ws.append(["" if v is None else v for v in r])
        wb.save(tmp.name)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(502, f"sf-month-plan xlsx failed: {e}")
    finally:
        conn.close()
    fn = f"sf_month_plan_{req.fy}.xlsx"
    return FileResponse(tmp.name, filename=fn,
                        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        background=_cleanup_bg(tmp.name))


@router.post("/result-split-export")
def result_split_export(req: ExportReq):
    """ZIP of one CSV per RDC (split_dim='rdc') or per CLUSTER (split_dim='cluster')."""
    import zipfile
    if not req.fy:
        raise HTTPException(400, "fy is required")
    dim = (req.split_dim or "rdc").lower()
    split_col = "RDC_CD" if dim == "rdc" else "CLUSTER"
    conn = get_sf_connection()
    tmp = tempfile.NamedTemporaryFile(prefix=f"sf_month_plan_{dim}_", suffix=".zip", delete=False)
    tmp.close()
    try:
        cur = conn.cursor()
        cur.execute(f"SELECT DISTINCT NVL(TRIM({split_col}),'NA') FROM {M_TBL} "
                    f"WHERE {split_col} IS NOT NULL ORDER BY 1")
        vals = [str(r[0]) for r in cur.fetchall() if r[0] is not None] or ["NA"]
        with zipfile.ZipFile(tmp.name, "w", zipfile.ZIP_DEFLATED) as zf:
            for v in vals:
                ew = f"ST_CD IN (SELECT ST_CD FROM {M_TBL} WHERE NVL(TRIM({split_col}),'NA')={_q(v)})"
                R = _need_core(_resolve(conn, req, extra_where=ew))
                cur.execute(f"{R.core} {R.order}")
                cols = [c[0] for c in cur.description]
                rows = cur.fetchall()
                if not rows:
                    continue
                buf = io.StringIO(); w = csv.writer(buf); w.writerow(cols)
                for r in rows:
                    w.writerow(["" if x is None else x for x in r])
                safe = re.sub(r"[^A-Za-z0-9_\-]", "_", v) or "NA"
                zf.writestr(f"sf_month_plan_{dim}_{safe}_{req.fy}.csv", buf.getvalue())
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(502, f"sf-month-plan split failed: {e}")
    finally:
        conn.close()
    fn = f"sf_month_plan_{dim}_split_{req.fy}.zip"
    return FileResponse(tmp.name, filename=fn, media_type="application/zip",
                        background=_cleanup_bg(tmp.name))


def _cleanup_bg(path):
    from starlette.background import BackgroundTask

    def _rm():
        try:
            os.unlink(path)
        except Exception:
            pass
    return BackgroundTask(_rm)
