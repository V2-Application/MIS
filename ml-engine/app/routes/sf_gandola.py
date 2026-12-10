"""
Snowflake D-Weekly — FastAPI router (mounted at /sf-gandola).

A purely-Snowflake sibling of routes/df_gandola.py. Same endpoints, same request/
response shapes (so the SAME frontend pages can be reused with variant='sf'), but
every query runs on Snowflake (V2RETAIL.BRONZE) against the self-contained
D_WEEKLY_* tables and the compute is app/worker/auto_gandola_sf.py.

Design: compute a week into the D_WEEKLY target, snapshot it into the SAVED table
under one SESSION_ID (+ a GANDOLA_SAVE_LOG row), and read the report from the
LATEST snapshot per week — mirroring df_gandola's snapshot history semantics.
"""
import csv
import io
import os
import re
import glob
import time
import logging
from datetime import datetime
from concurrent.futures import ThreadPoolExecutor, as_completed

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from ..sf_gandola_conn import get_sf_connection, TARGET, SAVED, PFX, SF_SCHEMA

logger = logging.getLogger(__name__)
router = APIRouter()

# Fiscal-month -> SPACE_PLAN_NAT_MODEL period. The National Model is now loaded PER MONTH
# (the importer writes PERIOD = the month, one copy per month ticked in the upload card), so this
# is an identity map: a month reads its own model. Kept as a map because /params ships it to the
# UI and sf_month builds a SQL DECODE from it. Legacy range-coded loads (JUL-SEP, FEB-JUN, ...)
# are no longer read — re-upload each file with its months ticked.
MONTH_PERIOD = {m: m for m in ("APR", "MAY", "JUN", "JUL", "AUG", "SEP",
                               "OCT", "NOV", "DEC", "JAN", "FEB", "MAR")}
_FILT_SAFE = re.compile(r"^[A-Za-z0-9_\-\.&/() ]+$")

# Store master / product hierarchy tables (D_WEEKLY_*) used by report joins/filters.
M_TBL = PFX + "ST_MASTER"
PM_TBL = PFX + "PRODUCT_MASTER"
# The store x day calendar (a view over AKS_SILVER.SLV_LYSP_MASTER_PLANNING, the single store
# calendar). Per-STORE facts only — LYS_DATE, festivals, a store's own week dates.
CAL_TBL = PFX + "STG_ST_CALENDAR"
# The store-less DATE DIMENSION: one row per date with FY_YEAR (long form, '2026-2027'), FY_WEEK,
# MONTH_NAME, FY_QUARTER, SEASON. 1,095 rows against the calendar's 550,932.
#
# This is the authority for the FY / week / month DOMAINS. Which fiscal week a date belongs to, and
# which month that week starts in, are properties of the CALENDAR — not of a store, and not of
# whatever a derived floor master happens to contain. Both mattered here:
#   * FY and the week list used to come from WEEK_WISE_ST_FLOOR_MASTER, a derived table, so the
#     pickers reflected the last "Build from weeks" rather than the fiscal calendar.
#   * week -> month came from the store x day calendar with GROUP BY FY_FY_WK and NO FY, which
#     collapsed the same week number across fiscal years and took the earliest one. Measured on
#     the live calendar, 3 of 53 weeks genuinely differ: wk 23 is SEP in 2025-26 but AUG in
#     2026-27, wk 36 DEC vs NOV, wk 40 JAN in 2024-25 vs DEC after. That map is not cosmetic —
#     _fy_month_period() turns it into the PERIOD each week is computed with.
CAL_DIM = PFX + "DIM_CALENDAR"
SB_TBL = PFX + "ST_MAJ_CAT_WK_WISE_SALE_BUDGET"
DB_TBL = PFX + "ST_MAJ_CAT_WK_WISE_DISP_BUDGET"


def _sid(v):
    return re.sub(r"[^A-Za-z0-9_\-]", "", str(v or ""))[:60]


def _q(v):
    return "'" + str(v).replace("\\", "\\\\").replace("'", "''") + "'"


def _san(vals):
    return [str(v).strip() for v in (vals or []) if str(v).strip() and _FILT_SAFE.match(str(v).strip())]


def _obj_exists(conn, name):
    try:
        cur = conn.cursor()
        n = cur.execute("SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES "
                        "WHERE TABLE_SCHEMA=%s AND TABLE_NAME=%s", (SF_SCHEMA, name)).fetchone()[0]
        cur.close()
        return n > 0
    except Exception:
        return False


def _table_cols(conn, name):
    """Uppercase set of column names on a table (empty on any error). Lets the report
    degrade gracefully — newly-added engine columns not yet ALTER-ed onto an old table
    fall back to a literal instead of raising 'invalid identifier'."""
    try:
        cur = conn.cursor()
        rows = cur.execute("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS "
                           "WHERE TABLE_SCHEMA=%s AND TABLE_NAME=%s", (SF_SCHEMA, name)).fetchall()
        cur.close()
        return {r[0].upper() for r in rows}
    except Exception:
        return set()


def _short_to_long_fy(fy: str) -> str:
    s = str(fy or "")
    m = re.match(r"^(\d{4})-(\d{2})$", s)
    return f"{m.group(1)}-20{m.group(2)}" if m else s


def _fy_year_labels(fy: str):
    m = re.match(r"^(\d{4})-(\d{2,4})$", str(fy or ""))
    if not m:
        return str(fy or ""), ""
    y1 = int(m.group(1))
    return f"{y1}-{str(y1 + 1)[-2:]}", f"{y1 - 1}-{str(y1)[-2:]}"


def build_grid_filter(filters, alias=""):
    """AND-combined WHERE fragment from optional filters (ST_MASTER for state/status)."""
    if not filters:
        return ""
    a = alias or ""
    parts = []

    def inlist(col, vals):
        vs = _san(vals)
        if vs:
            parts.append(f"{a}{col} IN (" + ",".join("'" + v + "'" for v in vs) + ")")

    inlist("ST_CD", filters.get("st_cds"))
    inlist("MAJ_CAT", filters.get("maj_cats"))
    inlist("SEG", filters.get("segs"))
    inlist("DIV", filters.get("divs"))
    inlist("SUB_DIV", filters.get("sub_divs"))
    states = _san(filters.get("states"))
    if states:
        parts.append(f"{a}ST_CD IN (SELECT ST_CD FROM {M_TBL} WHERE STATE IN ("
                     + ",".join("'" + v + "'" for v in states) + "))")
    statuses = _san(filters.get("statuses"))
    if statuses:
        parts.append(f"{a}ST_CD IN (SELECT ST_CD FROM {M_TBL} WHERE STATUS IN ("
                     + ",".join("'" + v + "'" for v in statuses) + "))")
    return (" AND " + " AND ".join(parts)) if parts else ""


def _rdc_clause(conn, rdcs, alias="A."):
    codes = [c for c in (_san(rdcs)) if re.match(r"^[A-Za-z0-9_\- ]+$", c)]
    if not codes or not _obj_exists(conn, PFX + "ST_MASTER"):
        return ""
    inlist = ",".join("'" + c + "'" for c in codes)
    return f" AND {alias}ST_CD IN (SELECT ST_CD FROM {M_TBL} WHERE RDC_CD IN ({inlist}))"


def _cluster_clause(conn, clusters, alias="A."):
    codes = [c for c in (_san(clusters)) if re.match(r"^[A-Za-z0-9_\- ]+$", c)]
    if not codes or not _obj_exists(conn, PFX + "ST_MASTER"):
        return ""
    inlist = ",".join("'" + c + "'" for c in codes)
    return f" AND {alias}ST_CD IN (SELECT ST_CD FROM {M_TBL} WHERE TRIM(CLUSTER) IN ({inlist}))"


def _wk_clause(weeks, alias="A."):
    ws = [int(w) for w in (weeks or []) if str(w).strip() != ""]
    return f" AND {alias}FY_WEEK IN ({','.join(str(w) for w in ws)})" if ws else ""


def _saved_latest_src(fy, weeks, src_where=""):
    """LATEST snapshot row per (FY_YEAR,FY_WEEK,ST_CD,MAJ_CAT) from SAVED (Snowflake QUALIFY)."""
    fyq = str(fy).replace("\\", "\\\\").replace("'", "''")
    wl = ",".join(str(int(w)) for w in weeks) if weeks else "NULL"
    inner = f" AND ({src_where})" if src_where else ""
    return (f"(SELECT * FROM {SAVED} WHERE FY_YEAR='{fyq}' AND FY_WEEK IN ({wl}){inner} "
            f"QUALIFY ROW_NUMBER() OVER (PARTITION BY FY_YEAR,FY_WEEK,ST_CD,MAJ_CAT "
            f"ORDER BY SAVED_AT DESC, SESSION_ID DESC)=1)")


# ── Gap column groups (identical labels to df_gandola) ────────────────────────
_GAP_LABELS = {
    "AUTO  VS MODEL FIX GAP", "AUTO  VS MODEL % GAP", "MODEL GAP REMARKS",
    "AUTO  VS BGT FIX GAP", "AUTO  VS BGT % GAP", "BGT GAP REMARKS",
    "AUTO  VS LYSP SSN WK FIX GAP", "AUTO  VS LYSP SSN WK % GAP", "LYSP SSN WK GAP REMARKS",
}
_GAP_KEY_LABELS = [
    "FY_YEAR", "FY_WEEK", "WK_STRT", "WK_END", "ST_CD", "ST_NM", "CLUSTER",
    "RDC_CD", "RDC_NM", "REF_ST_CD", "STATUS", "FLR", "SEG", "DIV", "REV-DIV",
    "SUB_DIV", "REV SUB-DIV", "MAJ_CAT", "SSN",
    "BK_FLD_STATUS", "BOOK-FOLD CAT",
    "BOOK-FOLD DENSITY", "NRML DENSITY", "FINAL DENSITY", "DENSITY", "ST_FIX",
]

_SAVED_METRICS = {
    "ST_FIX", "ST_AREA_SQ_FT", "APF", "DENSITY", "NAT_MIN", "NAT_MAX", "REV_MAX",
    "INI_ST_MODEL_FIX", "ST_MODEL_WITH_ROUNDOFF", "FINAL_ST_MODEL_FIX",
    "MAX_FIX", "MIN_FIX", "BAL_FIX", "ST_FLR_BAL", "ST_RMN_BAL_FIX", "INI_FINAL_FIX",
    "FINAL_FIX_ROUNDOFF", "DISPLAY_STK", "MIN_STR",
    "BGT_SALE_QTY", "SALE_QTY_PD", "FINAL_SALE_Q",
    "FINAL_FIX_ROUNDOFF_WO_CAP", "DISPLAY_STK_WO_CAP", "MIN_STR_WO_CAP",
    "BGT_SALE_QTY_WO_CAP", "SALE_QTY_PD_WO_CAP", "FINAL_SALE_Q_WO_CAP",
    "LYSP_SSN_AVG_WK_SALE_Q", "LYSP_SSN_AVG_WK_SALE_V",
    "REV_SALE_Q_BASE_ON_ST_GR", "REV_SALE_Q_BASE_ON_ST_MAJ_CAT", "MIN_LYSP_WK_AVG_SALE_Q",
}
_AGG_GROUPCOLS = {"seg": ["SEG"], "div": ["DIV"], "subdiv": ["SUB_DIV"], "majcat": ["MAJ_CAT"],
                  "store": ["ST_CD", "ST_NM"], "storelevel": ["ST_CD", "ST_NM"], "storesum": ["ST_CD", "ST_NM"]}
_AGG_FILTER_COLS = {"seg": "SEG", "div": "DIV", "sub_div": "SUB_DIV", "maj_cat": "MAJ_CAT", "st_cd": "ST_CD"}

_PLAN_SPLIT_COLS = {"ST_CD", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN", "FLR"}
_LEGACY_DIM_LEVEL = {"rdc": "M:RDC_CD", "cluster": "M:CLUSTER", "subdiv": "A:SUB_DIV"}
_FRIENDLY_LEVELS = [
    ("RDC", "M:RDC_CD"), ("Cluster", "M:CLUSTER"), ("Store", "A:ST_CD"),
    ("State", "M:STATE"), ("Status", "M:STATUS"), ("Sub Div", "A:SUB_DIV"),
    ("Division", "A:DIV"), ("Segment", "A:SEG"), ("Major Cat", "A:MAJ_CAT"),
    ("Season", "A:SSN"), ("Floor", "A:FLR"),
]


# ── curated report spec (Snowflake dialect) ───────────────────────────────────
def _report_spec(conn, fy, weeks, rdcs=None, filters=None, src_table=None, session_id=None,
                 latest_saved=False, view=None, src_where=""):
    src = src_table or (SAVED if latest_saved else TARGET)
    has_cal = _obj_exists(conn, CAL_TBL)
    if has_cal:
        cal = (f"LEFT JOIN (SELECT FY, FY_FY_WK, MIN(FY_WK_ST_DT) AS WK_STRT, MAX(FY_WK_END_DT) AS WK_END "
               f"FROM {CAL_TBL} GROUP BY FY, FY_FY_WK) B "
               "ON B.FY_FY_WK=A.FY_WEEK AND B.FY=CONCAT(LEFT(A.FY_YEAR,4),'-',RIGHT(A.FY_YEAR,2))")
        wk_strt, wk_end = "B.WK_STRT", "B.WK_END"
    else:
        cal, wk_strt, wk_end = "", "CAST(NULL AS DATE)", "CAST(NULL AS DATE)"

    has_m = _obj_exists(conn, PFX + "ST_MASTER")
    m_join = f"LEFT JOIN {M_TBL} M ON A.ST_CD=M.ST_CD" if has_m else ""
    rdc_cd = "M.RDC_CD" if has_m else "CAST(NULL AS VARCHAR(50))"
    rdc_nm = "M.RDC_NM" if has_m else "CAST(NULL AS VARCHAR(100))"
    cluster = "M.CLUSTER" if has_m else "CAST(NULL AS VARCHAR(50))"
    ref_st = "M.REF_ST_CD" if has_m else "CAST(NULL AS VARCHAR(50))"
    status = "M.STATUS" if has_m else "CAST(NULL AS VARCHAR(50))"
    # Book-fold status + category + densities + FINAL_DENSITY are now STORED in the snapshot
    # (computed & frozen at run time by the engine; FINAL_DENSITY is the density that drove
    # DISPLAY_STK). Read them straight from A — no PRODUCT_MASTER / ST_MASTER join needed.
    bk_fld = "A.BK_FLD_STATUS"
    bfc  = "A.BOOK_FOLD_CAT"
    bfd  = "A.BOOK_FOLD_DENSITY"
    nrmd = "A.NRML_DENSITY"
    final_density = "A.FINAL_DENSITY"
    # Derived display columns (Excel-formula ports; from stored SEG/DIV/SUB_DIV).
    _gm = "CASE WHEN A.DIV='LS' THEN A.DIV ELSE A.SEG END"
    rev_div     = f"CASE WHEN A.SEG='GM' THEN ({_gm}) ELSE A.DIV END"
    rev_sub_div = f"CASE WHEN A.SEG='GM' THEN ({_gm}) ELSE A.SUB_DIV END"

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

    CY, LY = _fy_year_labels(fy)

    def z(c): return f"NVL(A.{c},0)"
    def p(c): return f"A.{c}"
    # Guarded numeric col — falls back to 0 when the (newly-added) column isn't on `src` yet
    # (e.g. viewing an old snapshot before the post-deploy Plan run ALTER-ed the table).
    _src_cols = _table_cols(conn, src)
    def zc(c): return f"NVL(A.{c},0)" if c.upper() in _src_cols else "0"

    def fam(P, RP, revlbl, full=False):
        rows = [(z(f"{P}_AVG_STK_Q"), f"{RP}_AVG_STK_Q")]
        if full:
            rows += [(z(f"{P}_AVG_STK_V"), f"{RP}_AVG_STK_V"), (z(f"{P}_AVG_SALE_Q"), f"{RP}_AVG_SALE_Q")]
        rows += [(z(f"{P}_AVG_SALE_V"), f"{RP}_AVG_SALE_V"),
                 (z(f"{P}_AVG_GM_V"), f"{RP}_AVG_GM_V"), (z(f"{P}_GM_PCT"), f"{RP}_GM_PCT"),
                 (z(f"{P}_STK_BASE_FIX"), f"{RP}_STK_BASE_FIX"), (z(f"{P}_STR"), f"{RP}_STR"),
                 (z(f"{P}_ST_MAJ_CAT_GP_PSF"), f"{RP}_ST_MAJ_CAT_GP_PSF"),
                 (z(f"{P}_ST_FLR_GP_PSF"), f"{RP}_ST_FLR_GP_PSF"),
                 (z(f"{P}_ST_FLR_ACH_PCT"), f"{RP}_ST_FLR_ACH_PCT"),
                 (z(f"{P}_F_ST_FIX"), revlbl),
                 (z(f"{P}_AUTO_CONTRIBUTION_FIX"), f"{RP}_AUTO_CONTRIBUTION_FIX")]
        return rows

    _ffr = "NVL(A.FINAL_FIX_ROUNDOFF,0)"
    def _gap_fix(other): return f"CASE WHEN {_ffr}>0 THEN NVL(A.FINAL_FIX_ROUNDOFF - ({other}),0) ELSE 0 END"
    def _gap_pct(other): return f"CASE WHEN {_ffr}>0 THEN NVL(A.FINAL_FIX_ROUNDOFF/NULLIF(({other}),0) - 1,0) ELSE 0 END"
    def _gap_rem(pct): return f"CASE WHEN ({pct}) < -0.3 OR ({pct}) > 0.3 THEN 'GAP REVIEW' ELSE '' END"
    _model_pct, _bgt_pct, _lysp_pct = _gap_pct("A.FINAL_ST_MODEL_FIX"), _gap_pct(bgt_fix), _gap_pct("A.LY_SSN_F_ST_FIX")

    spec = [
        (p("FY_YEAR"), "FY_YEAR"), (p("FY_WEEK"), "FY_WEEK"),
        (wk_strt, "WK_STRT"), (wk_end, "WK_END"),
        (p("ST_CD"), "ST_CD"), (p("ST_NM"), "ST_NM"),
        (cluster, "CLUSTER"), (rdc_cd, "RDC_CD"), (rdc_nm, "RDC_NM"),
        (ref_st, "REF_ST_CD"), (status, "STATUS"),
        ("NVL(A.FLR,'NA')", "FLR"),
        (p("SEG"), "SEG"), (p("DIV"), "DIV"), (rev_div, "REV-DIV"),
        (p("SUB_DIV"), "SUB_DIV"), (rev_sub_div, "REV SUB-DIV"),
        (p("MAJ_CAT"), "MAJ_CAT"), (p("SSN"), "SSN"),
        (bk_fld, "BK_FLD_STATUS"), (bfc, "BOOK-FOLD CAT"),
        (z("ST_FIX"), "ST_FIX"), (z("ST_AREA_SQ_FT"), "ST_AREA_SQ_FT"),
        (zc("ST_INSTALLED_FIX"), "ST-INSTALLED FIX"), (zc("ST_C_ART_FIX"), "ST C-ART FIX"),
        (zc("ST_B_SZ_FIX"), "ST B-SZ FIX"),
        (p("ST_FLR_FIX"), "ST_FLR / REM_FIX"),
        (bfd, "BOOK-FOLD DENSITY"), (nrmd, "NRML DENSITY"), (final_density, "FINAL DENSITY"),
        (z("APF"), "APF"),
        ("NVL(A.DIMAPUR_MODEL_STORES,'')", "DIMAPUR MODEL STORES"),
        (z("NAT_MIN"), "NAT_MIN"), (z("NAT_MAX"), "NAT_MAX"),
        (z("MIN_FIX_REV"), "REV MIN-FIX 1"), (z("MAX_FIX_REV"), "REV MAX-FIX 1"),
        (p("NAT_MODEL"), "NAT_MODEL"),
        (z("DIMAPUR_MODEL"), "DIMAPUR MODEL"), (z("NAT_NEW_MODEL"), "NAT NEW MODEL"),
        (z("FINAL_NAT_MODEL"), "FINAL NAT MODEL"),
        (z("NAT_MODEL_CONT_PCT"), "NAT MODEL CONT%"), (z("ST_DIV_FIX"), "ST-DIV FIX"),
        (zc("GM_MODEL"), "GM MODEL"),
        (z("INT_FIX_1"), "INT FIX-1"), (z("MIN_FIX_DIM"), "MIN FIX"),
        (zc("MIN_FLR_DIV_FIX"), "MIN FLR-DIV FIX"), (zc("REM_FLR_DIV_FIX"), "REM FLR-DIV FIX"),
        (zc("REM_FIX"), "REM FIX"), (zc("INT_FIX_2"), "INT FIX-2"), (zc("INT_FIX_3"), "INT FIX-3"),
        (z("INI_ST_MODEL_FIX"), "INI_ST_MODEL_FIX"), (z("ST_MODEL_WITH_ROUNDOFF"), "ST_MODEL_WITH_ROUNDOFF"),
        (z("FINAL_ST_MODEL_FIX"), "FINAL_ST_MODEL_FIX"),
        (zc("ST_FLR_BALANCE"), "ST-FLR BALANCE"),
        *fam("LW", "LW", "LW_REVISED_FIX", full=True),
        *fam("LW4", "LW4", "LW4_REVISED_FIX", full=True),
        *fam("STW", "STW", "STW_F_ST_FIX", full=True),
        *fam("LY_SSN", "LYSP_SSN", "LYSP_SSN_REVISED_FIX", full=True),
        *fam("LYSP_WK", "LYSP_WK", "LYSP_WK_REVISED_FIX", full=True),
        (z("MAX_FIX_WO_CAP"), "MAX_FIX W/O CAP"), (z("MIN_FIX_WO_CAP"), "MIN_FIX W/O CAP"),
        (z("BAL_FIX_WO_CAP"), "BAL_FIX W/O CAP"), (z("ST_FLR_BAL_WO_CAP"), "ST_FLR_BAL W/O CAP"),
        (z("ST_RMN_BAL_FIX_WO_CAP"), "ST_RMN_BAL_FIX W/O CAP"), (z("INI_FINAL_FIX_WO_CAP"), "INI_FINAL_FIX W/O CAP"),
        (z("FINAL_FIX_ROUNDOFF_WO_CAP"), "FINAL_FIX_ROUNDOFF W/O CAP"), (p("REF_REMARKS_WO_CAP"), "REF_REMARKS W/O CAP"),
        (z("DISPLAY_STK_WO_CAP"), "DISPLAY_STK W/O CAP"), (z("MIN_STR_WO_CAP"), "MIN_STR W/O CAP"),
        (p("MAX_FIX"), "MAX_FIX"),
        (zc("ST_MDL_MIN_FIX"), "ST-MDL MIN FIX"), (zc("MIN_ST_FLR_DIV_FIX"), "MIN ST-FLR-DIV FIX"),
        (zc("REM_ST_FLR_DIV_FIX"), "REM ST-FLR-DIV FIX"), (zc("REM_ST_FLR_FIX"), "REM ST-FLR FIX"),
        (zc("INT_ST_FIX_2"), "INT ST-FIX-2"), (zc("INT_ST_FIX_3"), "INT ST-FIX-3"),
        (z("MIN_FIX"), "MIN_FIX"), (z("BAL_FIX"), "BAL_FIX"),
        (z("ST_FLR_BAL"), "ST_FLR_BAL"), (p("ST_RMN_BAL_FIX"), "ST_RMN_BAL_FIX"),
        (p("INI_FINAL_FIX"), "INI_FINAL_FIX"), (p("FINAL_FIX_ROUNDOFF"), "FINAL_FIX_ROUNDOFF"),
        (p("REF_REMARKS"), "REF_REMARKS"), (p("DISPLAY_STK"), "DISPLAY_STK"), (p("MIN_STR"), "MIN_STR"),
        (z("BGT_SALE_QTY_WO_CAP"), "SALE_QTY_WEEK_TOTAL W/O CAP"), (z("SALE_QTY_PD_WO_CAP"), "SALE_QTY_PD W/O CAP"),
        (p("BGT_SALE_QTY"), "SALE_QTY_WEEK_TOTAL"), (p("SALE_QTY_PD"), "SALE_QTY_PD"),
        (z("LYSP_SSN_AVG_WK_SALE_Q"), "LYSP SSN AVG WK SALE-Q ({LY})"),
        (z("LYSP_SSN_AVG_WK_SALE_V"), "LYSP SSN AVG WK SALE-V ({LY})"),
        (z("LYSP_SSN_AVG_WK_GM_V"), "LYSP SSN AVG WK GM-V ({LY})"),
        (z("LYSP_SSN_AVG_WK_GM_PCT"), "LYSP AVG WK GM% ({LY})"),
        (z("REV_LYSP_AVG_WK_SALE_Q"), "REV LYSP AVG WK SALE-Q ({LY})"),
        (z("ST_YTD_AVG_WK_LY_SALE_Q"), "ST YTD AVG WK SALE-Q ({LY})"),
        (z("ST_YTD_AVG_WK_LY_SALE_V"), "ST YTD AVG WK SALE-V ({LY})"),
        (z("ST_YTD_AVG_WK_LY_GM_V"), "ST YTD AVG WK GM-V ({LY})"),
        (z("ST_YTD_AVG_WK_LY_GM_PCT"), "ST YTD AVG WK GM% ({LY})"),
        (z("REV_ST_YTD_AVG_WK_LY_SALE_Q"), "REV ST YTD AVG WK SALE-Q ({LY})"),
        (z("ST_YTD_AVG_WK_CY_SALE_Q"), "ST YTD AVG WK SALE-Q ({CY})"),
        (z("ST_YTD_AVG_WK_CY_SALE_V"), "ST YTD AVG WK SALE-V ({CY})"),
        (z("ST_YTD_AVG_WK_CY_GM_V"), "ST YTD AVG WK GM-V ({CY})"),
        (z("ST_YTD_AVG_WK_CY_GM_PCT"), "ST YTD AVG WK GM% ({CY})"),
        (z("REV_ST_YTD_AVG_WK_CY_SALE_Q"), "REV ST YTD AVG WK SALE-Q ({CY})"),
        (z("ST_YTD_AVG_WK_GR_PCT"), "ST YTD  AVG WK GR%"),
        (z("ST_MAJ_YTD_AVG_WK_LY_SALE_Q"), "ST YTD MAJ-CAT WK AVG SALE -Q ({LY})"),
        (z("ST_MAJ_YTD_AVG_WK_LY_SALE_V"), "ST YTD MAJ-CAT WK AVG SALE -V ({LY})"),
        (z("ST_MAJ_YTD_AVG_WK_LY_GM_V"), "ST YTD MAJ-CAT WK AVG GM-V ({LY})"),
        (z("ST_MAJ_YTD_AVG_WK_LY_GM_PCT"), "ST YTD MAJ-CAT WK AVG GM% ({LY})"),
        (z("REV_ST_MAJ_YTD_AVG_WK_LY_SALE_Q"), "REV ST YTD MAJ-CAT WK AVG SALE -Q ({LY})"),
        (z("ST_MAJ_YTD_AVG_WK_CY_SALE_Q"), "ST YTD MAJ-CAT WK AVG SALE-Q ({CY})"),
        (z("ST_MAJ_YTD_AVG_WK_CY_SALE_V"), "ST YTD MAJ-CAT WK AVG SALE-V ({CY})"),
        (z("ST_MAJ_YTD_AVG_WK_CY_GM_V"), "ST YTD MAJ-CAT WK AVG GM-V ({CY})"),
        (z("ST_MAJ_YTD_AVG_WK_CY_GM_PCT"), "ST YTD MAJ-CAT WK AVG GM% ({CY})"),
        (z("REV_ST_MAJ_YTD_AVG_WK_CY_SALE_Q"), "REV ST YTD MAJ-CAT WK AVG SALE -Q ({CY})"),
        (z("ST_MAJ_YTD_AVG_WK_GR_PCT"), "YTD ST-MAJ-CAT WK AVG GR%"),
        (z("REV_SALE_Q_BASE_ON_ST_GR"), "REV SALE-Q BASE ON ST GR%"),
        (z("REV_SALE_Q_BASE_ON_ST_MAJ_CAT"), "REV SALE-Q BASE ON ST-MAJ-CAT GR%"),
        (z("MIN_LYSP_WK_AVG_SALE_Q"), "MIN LYSP WK AVG SALE-Q (80%)"),
        (z("FINAL_SALE_Q"), "FINAL SALE -Q"),
        (z("FINAL_SALE_Q_WO_CAP"), "FINAL SALE -Q W/O CAP"),
        (bgt_sale_q, "BGT SALE_BUDGET_QTY"), (bgt_sale_v, "BGT SALE_BUDGET_VAL"),
        (bgt_fix, "BGT FIX"), (bgt_disp_q, "BGT DISP-Q"),
        (z("REFERENCE_REVISED_FIX"), "REFERENCE_REVISED_FIX"),
        (z("REFERENCE_AUTO_CONTRIBUTION_FIX"), "REFERENCE_AUTO_CONTRIBUTION_FIX"),
        (_gap_fix("A.FINAL_ST_MODEL_FIX"), "AUTO  VS MODEL FIX GAP"),
        (_model_pct, "AUTO  VS MODEL % GAP"), (_gap_rem(_model_pct), "MODEL GAP REMARKS"),
        (_gap_fix(bgt_fix), "AUTO  VS BGT FIX GAP"),
        (_bgt_pct, "AUTO  VS BGT % GAP"), (_gap_rem(_bgt_pct), "BGT GAP REMARKS"),
        (_gap_fix("A.LY_SSN_F_ST_FIX"), "AUTO  VS LYSP SSN WK FIX GAP"),
        (_lysp_pct, "AUTO  VS LYSP SSN WK % GAP"), (_gap_rem(_lysp_pct), "LYSP SSN WK GAP REMARKS"),
    ]
    _sub = lambda s: s.replace("{LY}", LY).replace("{CY}", CY)
    columns = [(expr, _sub(label)) for expr, label in spec]
    if view == "gap":
        keys = [c for lbl in _GAP_KEY_LABELS for c in columns if c[1] == lbl]
        gaps = [c for c in columns if c[1] in _GAP_LABELS]
        columns = keys + gaps
    elif view == "plan":
        columns = [c for c in columns if c[1] not in _GAP_LABELS]

    rdc_filter = (_rdc_clause(conn, rdcs) + build_grid_filter(filters, "A.")
                  + _cluster_clause(conn, (filters or {}).get("clusters"), "A."))
    if latest_saved and not session_id:
        frm = f"FROM {_saved_latest_src(fy, weeks, src_where=src_where)} A\n {cal}\n {sb_join}\n {db_join}\n {m_join}"
    else:
        frm = f"FROM {src} A\n {cal}\n {sb_join}\n {db_join}\n {m_join}"
    if session_id:
        sid = _sid(session_id)
        wk_clause = f" AND A.FY_WEEK IN ({','.join(str(int(w)) for w in weeks)})" if weeks else ""
        where = f"WHERE A.SESSION_ID='{sid}'{wk_clause} AND A.FY_YEAR={_q(fy)}{rdc_filter}"
    else:
        where = f"WHERE A.FY_WEEK IN ({','.join(str(int(w)) for w in weeks)}) AND A.FY_YEAR={_q(fy)}{rdc_filter}"
    return {"columns": columns, "rdc_cd": rdc_cd, "from": frm, "where": where,
            "order_tail": "A.FY_WEEK, A.ST_CD, A.MAJ_CAT"}


def _qalias(label):
    return '"' + label.replace('"', '""') + '"'


# ══════════════════════════════════════════════════════════════════════════════
# params
# ══════════════════════════════════════════════════════════════════════════════
@router.get("/params")
def sf_params():
    # Read-only: the D-Weekly ensure_tables() DDL that used to run here belongs to the planning
    # app, which owns those tables; MIS only reads the calendar and the two masters below.
    conn = get_sf_connection(_WH.READ_WH)   # interactive read -> read warehouse (GET /params)
    cur = conn.cursor()
    fys = weeks = periods = states = statuses = clusters = categories = segments = divisions = subdivs = []
    bk_flds = []
    week_months, rdcs, stores = {}, [], []
    store_tree = product_tree = None

    def _distinct(sql):
        try:
            cur.execute(sql)
            return [r[0] for r in cur.fetchall() if r[0] not in (None, "")]
        except Exception:
            return []
    try:
        # FY and the week list come from the DATE DIMENSION, not the floor master — see CAL_DIM.
        # FY_YEAR is already long form there, so _short_to_long_fy() is no longer needed here.
        fys = _distinct(
            f"SELECT DISTINCT TRIM(FY_YEAR) FROM {CAL_DIM} "
            "WHERE FY_YEAR IS NOT NULL AND TRIM(FY_YEAR) <> '' ORDER BY 1 DESC")
        weeks = _distinct(f"SELECT DISTINCT FY_WEEK FROM {CAL_DIM} "
                          "WHERE FY_WEEK IS NOT NULL ORDER BY FY_WEEK")
        # PER-FY, because week -> month genuinely differs between fiscal years (wk 23/36/40).
        # `week_months_by_fy` is the authoritative shape; `week_months` stays as a flat map for the
        # LATEST FY so existing callers keep working — and latest is what the pickers default to,
        # so the flat map is now right for the default selection instead of wrong for it.
        week_months_by_fy = {fy: _week_month_map(cur, fy) for fy in fys}
        week_months = week_months_by_fy.get(fys[0], {}) if fys else {}
        try:
            cur.execute(f"SELECT RDC_CD, MAX(RDC_NM) FROM {M_TBL} WHERE RDC_CD IS NOT NULL GROUP BY RDC_CD ORDER BY RDC_CD")
            rdcs = [{"cd": r[0], "nm": r[1]} for r in cur.fetchall()]
        except Exception:
            rdcs = []
        states = _distinct(f"SELECT DISTINCT STATE FROM {M_TBL} WHERE STATE IS NOT NULL ORDER BY STATE")
        statuses = _distinct(f"SELECT DISTINCT STATUS FROM {M_TBL} WHERE STATUS IS NOT NULL ORDER BY STATUS")
        clusters = _distinct(f"SELECT DISTINCT TRIM(CLUSTER) FROM {M_TBL} WHERE CLUSTER IS NOT NULL AND TRIM(CLUSTER)<>'' ORDER BY 1")
        categories = _distinct(f"SELECT DISTINCT MAJ_CAT FROM {PM_TBL} WHERE MAJ_CAT IS NOT NULL ORDER BY MAJ_CAT")
        segments = _distinct(f"SELECT DISTINCT SEG FROM {PM_TBL} WHERE SEG IS NOT NULL ORDER BY SEG")
        divisions = _distinct(f"SELECT DISTINCT DIV FROM {PM_TBL} WHERE DIV IS NOT NULL ORDER BY DIV")
        subdivs = _distinct(f"SELECT DISTINCT SUB_DIV FROM {PM_TBL} WHERE SUB_DIV IS NOT NULL ORDER BY SUB_DIV")
        bk_flds = _distinct(f"SELECT DISTINCT BK_FLD_STATUS FROM {M_TBL} WHERE BK_FLD_STATUS IS NOT NULL AND TRIM(BK_FLD_STATUS)<>'' ORDER BY 1")
        try:
            cur.execute(f"SELECT ST_CD, MAX(ST_NM), MAX(STATE) FROM {M_TBL} WHERE ST_CD IS NOT NULL GROUP BY ST_CD ORDER BY ST_CD")
            stores = [{"cd": r[0], "nm": r[1], "state": r[2]} for r in cur.fetchall()]
        except Exception:
            stores = []
        # The two hierarchies as distinct ROWS, so a client can cascade the filter boxes both ways
        # (pick an RDC -> its stores; pick a store -> its RDC/state/cluster). Column names are the
        # filter wire keys; values use the SAME expressions as the flat lists above so they match.
        try:
            cur.execute(f"SELECT DISTINCT RDC_CD, STATE, STATUS, NULLIF(TRIM(CLUSTER), ''), ST_CD "
                        f"FROM {M_TBL} WHERE ST_CD IS NOT NULL")
            store_tree = {"cols": ["rdcs", "states", "statuses", "clusters", "st_cds"],
                          "rows": [list(r) for r in cur.fetchall()]}
        except Exception:
            store_tree = None
        try:
            cur.execute(f"SELECT DISTINCT SEG, DIV, SUB_DIV, MAJ_CAT FROM {PM_TBL}")
            product_tree = {"cols": ["segs", "divs", "sub_divs", "maj_cats"],
                            "rows": [list(r) for r in cur.fetchall()]}
        except Exception:
            product_tree = None
    finally:
        conn.close()
    return {"fys": fys, "weeks": weeks, "periods": periods, "week_months": week_months,
            "week_months_by_fy": week_months_by_fy,
            "month_period": MONTH_PERIOD, "rdcs": rdcs, "states": states, "statuses": statuses,
            "categories": categories, "segments": segments, "divisions": divisions,
            "subDivisions": subdivs, "bkFldStatuses": bk_flds, "stores": stores, "clusters": clusters,
            "storeTree": store_tree, "productTree": product_tree}


def _fy_month_period(week_months, wk):
    return MONTH_PERIOD.get((week_months or {}).get(str(wk), ""), "FEB-JUN")


def _week_month_map(cur, fy):
    """{ '1': 'APR', ... } for ONE fiscal year — the month each fiscal week STARTS in.

    Scoped to `fy` on purpose. The previous version grouped the store x day calendar by
    FY_FY_WK alone, so week 23 of 2026-27 inherited 2025-26's month (see the CAL_DIM note).
    ROW_NUMBER over DATE reproduces the old MONTHNAME(MIN(FY_WK_ST_DT)) semantics — the month of
    the week's earliest date — while staying inside one FY and off the per-store table.
    Returns {} on any failure, which _fy_month_period turns into the FEB-JUN default, exactly as
    before: a missing calendar must not stop a run.
    """
    try:
        cur.execute(
            f"SELECT FY_WEEK, UPPER(LEFT(MONTH_NAME, 3)) FROM ("
            f"  SELECT FY_WEEK, MONTH_NAME,"
            f"         ROW_NUMBER() OVER (PARTITION BY FY_WEEK ORDER BY DATE) AS RN"
            f"    FROM {CAL_DIM}"
            f"   WHERE FY_WEEK IS NOT NULL AND TRIM(FY_YEAR) = %s"
            f") WHERE RN = 1", (str(fy).strip(),))
        return {str(r[0]): r[1] for r in cur.fetchall()}
    except Exception:
        logger.warning("week->month map unavailable for FY %s", fy, exc_info=True)
        return {}


# ── Blank text cells are written as 'NA' in every report file (= ISNULL(col,'NA')) ─────────────
# Only TEXT columns: a numeric NULL stays empty, because 'NA' in a number cell turns the templates'
# own formulas (GAP = A - B, …) into #VALUE! and Excel SUMs would silently skip it.
NA = "NA"
_SF_TEXT = 2          # snowflake-connector FIELD type code of VARCHAR/TEXT


def _text_cols(cur):
    """Per result column: is it TEXT? Read off the cursor's description (after execute)."""
    return [getattr(d, "type_code", d[1] if len(d) > 1 else None) == _SF_TEXT
            for d in (getattr(cur, "description", None) or [])]


def _na_row(r, text):
    """A result row with NULL/blank text cells as 'NA'; numeric NULLs as ''."""
    out = []
    for i, v in enumerate(r):
        if v is None:
            out.append(NA if i < len(text) and text[i] else "")
        elif v.__class__ is str and not v.strip():
            out.append(NA)
        else:
            out.append(v)
    return out


def _na_select(conn, select_sql, keep=()):
    """For a COPY INTO unload (NULL_IF applies to every column alike): re-select `select_sql` with
    its NULL/blank TEXT columns as 'NA'. `keep` = column names left untouched (the PARTITION BY
    keys, whose NULL already has its own '__NULL__' file)."""
    meta = conn.cursor().describe(select_sql)
    keep = {str(k).strip('"') for k in keep}
    cols = []
    for m in meta:
        q = '"' + m.name.replace('"', '""') + '"'
        cols.append(f"IFF(NULLIF(TRIM({q}), '') IS NULL, 'NA', {q}) AS {q}"
                    if m.type_code == _SF_TEXT and m.name not in keep else q)
    return f"SELECT {', '.join(cols)} FROM ({select_sql})"


# Field type codes whose values arrive as str: TEXT, VARIANT, OBJECT, ARRAY. Only these can hold a
# blank string, so only these need _na_row's check; every other cell is written as it is.
_SF_STR_TYPES = {_SF_TEXT, 5, 9, 10}


def _na_fixer(cur):
    """A row -> row function with exactly _na_row's output, touching only the cells that can change.

    csv.writer already writes None as an empty cell, which is what _na_row gives a non-TEXT NULL, so
    only the str-typed columns are visited. Byte-identical files, ~25% less CPU on a 149-column
    export (10-Dec: ST-MJ-GEN-CLR, 16M rows, is written by this loop).
    """
    desc = getattr(cur, "description", None) or []
    codes = [getattr(d, "type_code", d[1] if len(d) > 1 else None) for d in desc]
    text_ix = [i for i, c in enumerate(codes) if c == _SF_TEXT]
    str_ix = [i for i, c in enumerate(codes) if c in _SF_STR_TYPES and c != _SF_TEXT]

    def fix(r):
        r = list(r)
        for i in text_ix:
            v = r[i]
            if v is None or (v.__class__ is str and not v.strip()):
                r[i] = NA
        for i in str_ix:
            v = r[i]
            if v.__class__ is str and not v.strip():
                r[i] = NA
        return r
    return fix


def _stream_csv(cur, cols, filename):
    fix = _na_fixer(cur)

    def generate():
        buf = io.StringIO(); w = csv.writer(buf)
        w.writerow(cols); yield buf.getvalue(); buf.seek(0); buf.truncate(0)
        while True:
            batch = cur.fetchmany(2000)
            if not batch:
                break
            w.writerows(map(fix, batch))
            yield buf.getvalue(); buf.seek(0); buf.truncate(0)
    return StreamingResponse(generate(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{filename}"'})


# ── warehouse resize (used by the report-dump to scale V2_WH up for the heavy sort/stream) ──
# `size` is whitelisted → the value interpolated into ALTER is always a fixed literal (injection-safe).
_WH_SIZE_MAP = {
    "XSMALL": "XSMALL", "X-SMALL": "XSMALL", "XS": "XSMALL",
    "SMALL": "SMALL", "S": "SMALL",
    "MEDIUM": "MEDIUM", "M": "MEDIUM",
    "LARGE": "LARGE", "L": "LARGE",
    "XLARGE": "XLARGE", "X-LARGE": "XLARGE", "XL": "XLARGE",
    "XXLARGE": "XXLARGE", "2X-LARGE": "XXLARGE", "2XL": "XXLARGE",
}

# ── Size ceiling for EVERY resize this service performs ─────────────────────────────────────
# The application is standardised on SMALL. Callers are NOT rewritten to ask for it: the dump
# path still requests its historical LARGE, and this clamps that request down instead of
# rejecting it, so the caller keeps working and no code path can quietly re-escalate the
# warehouse past the agreed size. That is the point of a ceiling rather than an edit at each
# call site — a new caller added later inherits the policy without knowing it exists.
# Shared with sf_monthly.py, which imports _clamp_wh_size rather than repeating the rule.
# To change the policy, move SF_MAX_WAREHOUSE_SIZE — never special-case a caller.
_WH_SIZE_ORDER = ["XSMALL", "SMALL", "MEDIUM", "LARGE", "XLARGE", "XXLARGE"]
_WH_MAX_SIZE = _WH_SIZE_MAP.get(
    re.sub(r"\s+", "", os.getenv("SF_MAX_WAREHOUSE_SIZE", "SMALL").upper())) or "SMALL"


def _clamp_wh_size(size: str) -> str:
    """Return `size`, or the configured ceiling when `size` is larger than it."""
    try:
        if _WH_SIZE_ORDER.index(size) > _WH_SIZE_ORDER.index(_WH_MAX_SIZE):
            return _WH_MAX_SIZE
    except ValueError:      # unknown name — fall back to the ceiling rather than guessing
        return _WH_MAX_SIZE
    return size


class WhSizeReq(BaseModel):
    size: str


@router.post("/warehouse-size")
def sf_warehouse_size(req: WhSizeReq):
    wh = _WH.UNLOAD_WH          # dumps/exports run on the unload warehouse (app/sf_wh.py)
    if not re.match(r"^[A-Za-z0-9_]+$", wh):
        raise HTTPException(400, "bad warehouse name")
    size = _WH_SIZE_MAP.get(re.sub(r"\s+", "", (req.size or "").upper()))
    if not size:
        raise HTTPException(400, f"bad warehouse size '{req.size}'")
    requested, size = size, _clamp_wh_size(size)
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        prev = None
        exists = None       # None = SHOW failed, so try the ALTER as before
        try:
            cur.execute(f"SHOW WAREHOUSES LIKE '{wh}'")
            rows = cur.fetchall(); cols = [d[0] for d in cur.description]
            exists = bool(rows)
            if rows and "size" in cols:
                prev = rows[0][cols.index("size")]
        except Exception:
            pass
        if exists is False:
            # The unload default AKS_WH_XL was dropped on 25-Aug, and the ALTER then failed
            # every morning (002003). The dump caller treats any non-200 as "not resized",
            # which is what happened before, just without the failed query.
            raise HTTPException(404, f"warehouse {wh} does not exist")
        cur.execute(f"ALTER WAREHOUSE {wh} SET WAREHOUSE_SIZE = '{size}'")
        # `requested` is reported so a clamped call is visible in the dump log rather than
        # looking like the resize silently did nothing.
        return {"ok": True, "warehouse": wh, "previous": prev, "current": size,
                "requested": requested, "clamped": requested != size, "max": _WH_MAX_SIZE}
    finally:
        conn.close()


# ── dynamic split levels ──────────────────────────────────────────────────────
def _table_text_cols(conn, table):
    try:
        cur = conn.cursor()
        cur.execute("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=%s AND TABLE_NAME=%s "
                    "AND DATA_TYPE IN ('TEXT','VARCHAR','CHAR','STRING') ORDER BY ORDINAL_POSITION", (SF_SCHEMA, table))
        return [r[0] for r in cur.fetchall()]
    except Exception:
        return []


@router.get("/report-split-levels")
def sf_report_split_levels():
    conn = get_sf_connection(_WH.READ_WH)   # interactive read -> read warehouse (GET /report-split-levels)
    try:
        st_cols = _table_text_cols(conn, PFX + "ST_MASTER")
        pm_cols = _table_text_cols(conn, PFX + "PRODUCT_MASTER")
    finally:
        conn.close()
    st_set, pm_set = {c.upper() for c in st_cols}, {c.upper() for c in pm_cols}

    def _exists(key):
        s, c = key.split(":", 1); c = c.upper()
        return (c in _PLAN_SPLIT_COLS) if s == "A" else (c in st_set) if s == "M" else (c in pm_set)
    friendly = [{"key": k, "label": lbl, "group": "Common"} for lbl, k in _FRIENDLY_LEVELS if _exists(k)]
    seen = {l["key"] for l in friendly}
    store = [{"key": f"M:{c}", "label": c, "group": "Store Master"} for c in st_cols if f"M:{c}" not in seen]
    prod = [{"key": f"PM:{c}", "label": c, "group": "Product Master"} for c in pm_cols if f"PM:{c}" not in seen]
    return {"levels": friendly + store + prod, "default": "M:RDC_CD"}


def _canon_level(level):
    lv = (level or "").strip()
    return _LEGACY_DIM_LEVEL.get(lv.lower(), lv) or "M:RDC_CD"


def _parse_level(conn, level):
    lv = _canon_level(level)
    if ":" not in lv:
        raise HTTPException(400, f"bad split level '{level}'")
    src, col = lv.split(":", 1)
    src, col = src.strip().upper(), col.strip().upper()
    if not re.match(r"^[A-Za-z0-9_]+$", col):
        raise HTTPException(400, f"bad split level column '{col}'")
    if src == "A" and col in _PLAN_SPLIT_COLS:
        return "A", col
    if src == "M" and col in {c.upper() for c in _table_text_cols(conn, PFX + "ST_MASTER")}:
        return "M", col
    if src == "PM" and col in {c.upper() for c in _table_text_cols(conn, PFX + "PRODUCT_MASTER")}:
        return "PM", col
    raise HTTPException(400, f"bad split level '{level}'")


def _level_where(conn, level, key, alias="A."):
    src, col = _parse_level(conn, level)
    if str(key).strip().upper() == "UNMAPPED":
        if src == "A":
            return f" AND ({alias}{col} IS NULL OR TRIM({alias}{col})='')"
        if src == "M":
            return f" AND {alias}ST_CD NOT IN (SELECT ST_CD FROM {M_TBL} WHERE {col} IS NOT NULL)"
        return f" AND {alias}MAJ_CAT NOT IN (SELECT MAJ_CAT FROM {PM_TBL} WHERE {col} IS NOT NULL)"
    v = str(key).strip().replace("\\", "\\\\").replace("'", "''")
    if src == "A":
        return f" AND TRIM({alias}{col})='{v}'"
    if src == "M":
        return f" AND {alias}ST_CD IN (SELECT ST_CD FROM {M_TBL} WHERE TRIM({col})='{v}')"
    return f" AND {alias}MAJ_CAT IN (SELECT MAJ_CAT FROM {PM_TBL} WHERE TRIM({col})='{v}')"


def _safe_name(s):
    return re.sub(r"[^A-Za-z0-9_\-]+", "_", str(s or "")).strip("_") or "ALL"


from .. import sf_wh as _WH


