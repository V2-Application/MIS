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
import gzip
import time
import uuid
import shutil
import zipfile
import logging
import threading
from urllib.parse import unquote
from datetime import datetime
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Optional

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from ..worker.auto_gandola_sf import (
    get_sf_connection, ensure_tables, assert_kpi_data, run_auto_gandola_sf, run_week_python,
    TARGET, SAVED, SCRATCH, SAVE_LOG, PFX, SF_SCHEMA,
)
from ..worker.auto_gandola_fast import _target_cols

logger = logging.getLogger(__name__)
router = APIRouter()

# Fiscal-month -> SPACE_PLAN_NAT_MODEL period. The National Model is now loaded PER MONTH
# (the importer writes PERIOD = the month, one copy per month ticked in the upload card), so this
# is an identity map: a month reads its own model. Kept as a map because /params ships it to the
# UI and sf_month builds a SQL DECODE from it. Legacy range-coded loads (JUL-SEP, FEB-JUN, ...)
# are no longer read — re-upload each file with its months ticked.
MONTH_PERIOD = {m: m for m in ("APR", "MAY", "JUN", "JUL", "AUG", "SEP",
                               "OCT", "NOV", "DEC", "JAN", "FEB", "MAR")}
_RUNALL_JOBS: dict = {}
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


# ── small helpers ─────────────────────────────────────────────────────────────
def _new_session_id() -> str:
    return "sfg_" + uuid.uuid4().hex[:20]


def _sid(v):
    return re.sub(r"[^A-Za-z0-9_\-]", "", str(v or ""))[:60]


def _q(v):
    return "'" + str(v).replace("\\", "\\\\").replace("'", "''") + "'"


def _san(vals):
    return [str(v).strip() for v in (vals or []) if str(v).strip() and _FILT_SAFE.match(str(v).strip())]


def _rows(cur, sql, params=None):
    cur.execute(sql, params) if params else cur.execute(sql)
    cols = [c[0] for c in cur.description]
    return cols, cur.fetchall()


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

_SAVED_DIMS = {"SEG", "DIV", "SUB_DIV", "MAJ_CAT", "ST_CD", "ST_NM", "SSN", "NAT_MODEL", "FLR", "FY_WEEK", "FY_YEAR"}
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


def _keep_columns(columns, keep):
    """Subset the curated (expr, label) list to `keep` — a list of DISPLAY LABELS chosen in the
    UI's export-column picker — preserving the spec order (never the caller's order, so the
    CSV column sequence stays predictable). An empty/None list, or one that matches nothing,
    returns the full set: a typo must never silently produce a column-less CSV."""
    if not keep:
        return columns
    want = {str(k).strip().upper() for k in keep if str(k).strip() != ""}
    if not want:
        return columns
    sel = [c for c in columns if str(c[1]).strip().upper() in want]
    return sel or columns


def _report_sql(conn, fy, weeks, rdcs=None, filters=None, top=None, extra_where="",
                src_table=None, session_id=None, offset=None, fetch=None, order_by=None,
                latest_saved=False, view=None, src_where="", order_rdc_first=False, no_order=False,
                cols_keep=None):
    s = _report_spec(conn, fy, weeks, rdcs, filters, src_table=src_table, session_id=session_id,
                     latest_saved=latest_saved, view=view, src_where=src_where)
    # cols_keep only trims the SELECT list. ORDER BY uses source expressions (A.<col>), never the
    # aliases, so dropping an output column can never break the ordering.
    select_items = [f"{expr} AS {_qalias(label)}" for expr, label in _keep_columns(s["columns"], cols_keep)]
    rdc_order = f"{s['rdc_cd']}, " if order_rdc_first else ""
    order_expr = order_by if order_by else f"{rdc_order}{s['order_tail']}"
    paged = offset is not None and fetch is not None
    tail = ""
    if paged:
        tail = f"\n LIMIT {int(fetch)} OFFSET {int(offset)}"
    elif top:
        tail = f"\n LIMIT {int(top)}"
    # no_order: omit the ORDER BY entirely. Used by the COPY-unload — an alias-qualified ORDER BY
    # (A.<col>) can't resolve at Snowflake's COPY … PARTITION BY layer (invalid identifier), and the
    # ordering is redundant there anyway (PARTITION BY splits into per-key files; row order is moot).
    order_clause = "" if no_order else f"\n ORDER BY {order_expr}"
    return f"SELECT {', '.join(select_items)}\n {s['from']}\n {s['where']}{extra_where}{order_clause}{tail}"


def _order_by_for_key(conn, order_key):
    """ORDER-BY expression that sorts by a split-level key FIRST, so a streamed full-scope
    export has every group's rows contiguous (used by the split-export dump). Column is
    whitelisted by _parse_level (injection-safe). Returns None (default order) when the key
    is absent or a PM: level (PRODUCT_MASTER isn't joined in _report_spec)."""
    if not order_key:
        return None
    try:
        src, col = _parse_level(conn, order_key)
    except HTTPException:
        return None
    if src == "A":
        lead = f"A.{col}"
    elif src == "M":
        lead = f"M.{col}"       # M (ST_MASTER) join is always present in _report_spec
    else:
        return None             # PM: needs a join not in _report_spec — out of scope
    tail = [t for t in ("A.FY_WEEK", "A.ST_CD", "A.MAJ_CAT") if t != lead]
    return ", ".join([lead] + tail)


# ══════════════════════════════════════════════════════════════════════════════
# params
# ══════════════════════════════════════════════════════════════════════════════
@router.get("/params")
def sf_params():
    conn = get_sf_connection(_WH.READ_WH)   # interactive read -> read warehouse (GET /params)
    ensure_tables(conn)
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


# ══════════════════════════════════════════════════════════════════════════════
# snapshot / save-log helpers
# ══════════════════════════════════════════════════════════════════════════════
def _snapshot_week(conn, session_id, fy, week, saved_by, src=None):
    source = src or TARGET
    collist = ", ".join(_target_cols())
    cur = conn.cursor()
    cur.execute(
        f"INSERT INTO {SAVED} (SESSION_ID, SAVED_BY, SAVED_AT, {collist}) "
        f"SELECT '{_sid(session_id)}', {_q(saved_by or 'system')}, CURRENT_TIMESTAMP(), {collist} "
        f"FROM {source} WHERE FY_WEEK={int(week)} AND FY_YEAR={_q(fy)}")
    n = cur.rowcount
    cur.close()
    return n


def _write_save_log(conn, session_id, fy, weeks, row_count, duration_ms, saved_by,
                    gen_start=None, run_kind="run", status="done", filter_json="{}"):
    weeks_csv = ",".join(str(int(w)) for w in sorted({int(x) for x in (weeks or [])}))
    gs = _q(gen_start.isoformat(sep=" ")) if isinstance(gen_start, datetime) else "NULL"
    cur = conn.cursor()
    cur.execute(
        f"INSERT INTO {SAVE_LOG} (SESSION_ID, FY, WEEKS, FILTER_JSON, ROW_COUNT, DURATION_MS, "
        f"SAVED_BY, SAVED_AT, GEN_START, GEN_END, RUN_KIND, STATUS) VALUES "
        f"({_q(session_id)}, {_q(fy)}, {_q(weeks_csv)}, {_q(filter_json or '{}')}, "
        f"{int(row_count or 0)}, {int(duration_ms or 0)}, {_q(saved_by or 'system')}, "
        f"CURRENT_TIMESTAMP(), {gs}, CURRENT_TIMESTAMP(), {_q(run_kind)}, {_q(status)})")
    cur.close()


# ══════════════════════════════════════════════════════════════════════════════
# run / delete
# ══════════════════════════════════════════════════════════════════════════════
class RunReq(BaseModel):
    fy: str
    week: int
    period: str = "FEB-JUN"
    st_cd: Optional[str] = ""
    wk_cal: Optional[int] = None
    limit: int = 5000
    engine: str = "fast"
    filters: Optional[dict] = None
    saved_by: Optional[str] = None


@router.post("/run")
def sf_run(req: RunReq):
    """Compute one FY+week in PYTHON — ml-engine sends the generated statements itself and only
    reads/writes Snowflake TABLES; there is no stored procedure any more (removed 2026-08-17).

    run_week_python does the same three things the retired proc did: compute the week into TARGET,
    snapshot the matching rows into SAVED under this SESSION_ID, and write the SAVE_LOG row. The
    optional filters narrow ONLY the snapshot — the whole week still computes into TARGET, so
    non-matching store×maj-cat keep their prior snapshot rows."""
    wk_cal = req.wk_cal if req.wk_cal is not None else 13
    session_id = _new_session_id()
    conn = get_sf_connection()
    try:
        ensure_tables(conn)
        try:
            assert_kpi_data(conn, req.fy, {req.week, wk_cal})
        except ValueError as e:
            raise HTTPException(400, str(e))
        try:
            run_week_python(conn, req.fy, int(req.week), wk_cal=wk_cal, period=req.period,
                            saved_by=req.saved_by or "system", session_id=session_id, do_log=True,
                            filter_sql=build_grid_filter(req.filters), st_cd=req.st_cd or "")
        except HTTPException:
            raise
        except Exception as e:
            raise HTTPException(502, f"RUN failed: {e}")
        cur = conn.cursor()
        n = max(1, min(int(req.limit or 5000), 50000))
        cur.execute(_report_sql(conn, req.fy, [req.week], filters=req.filters, latest_saved=True, top=n))
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        total = cur.execute(f"SELECT COUNT(*) FROM {SAVED} WHERE SESSION_ID={_q(session_id)}").fetchone()[0]
        cur.close()
    finally:
        conn.close()
    return {"fy": req.fy, "week": req.week, "columns": cols, "rows": rows,
            "total": total, "shown": len(rows), "session_id": session_id}


class FyWeekReq(BaseModel):
    fy: str
    week: int


@router.post("/delete")
def sf_delete(req: FyWeekReq):
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        cur.execute(f"DELETE FROM {TARGET} WHERE FY_WEEK={int(req.week)} AND FY_YEAR={_q(req.fy)}")
        deleted = cur.rowcount
    finally:
        conn.close()
    return {"ok": True, "deleted": deleted, "fy": req.fy, "week": req.week}


# ══════════════════════════════════════════════════════════════════════════════
# run-all / run-batch (threaded, snapshot each week)
# ══════════════════════════════════════════════════════════════════════════════
class RunAllReq(BaseModel):
    fy: str
    wk_cal: Optional[int] = None
    engine: str = "fast"
    concurrency: Optional[int] = None
    filters: Optional[dict] = None
    saved_by: Optional[str] = None


class RunBatchReq(BaseModel):
    fy: str
    weeks: list
    periods: Optional[dict] = None
    wk_cal: Optional[int] = None
    engine: str = "fast"
    concurrency: Optional[int] = None
    filters: Optional[dict] = None
    saved_by: Optional[str] = None


_DEFAULT_CONCURRENCY = int(os.getenv("SF_GANDOLA_CONCURRENCY", "3"))


def _run_one_week(job, lock, fy, wk, period, wk_cal, filters, session_id, saved_by):
    with lock:
        job["current_week"] = wk
    ok, snapped = False, 0
    for attempt in (1, 2):
        try:
            conn = get_sf_connection()
            try:
                # PYTHON compute + snapshot, no stored procedure (removed 2026-08-17).
                # do_log=False: no per-week log row — the aggregate one is written once after the
                # fan-out. Optional filters narrow only the snapshot (see sf_run).
                run_week_python(conn, fy, int(wk), wk_cal=(wk_cal if wk_cal is not None else 13),
                                period=period, saved_by=saved_by or "system",
                                session_id=session_id, do_log=False,
                                filter_sql=build_grid_filter(filters))
                cur = conn.cursor()
                snapped = cur.execute(f"SELECT COUNT(*) FROM {SAVED} WHERE SESSION_ID={_q(session_id)} "
                                      f"AND FY_WEEK={int(wk)}").fetchone()[0]
                ok = True
            finally:
                conn.close()
            break
        except Exception as e:
            logger.error("[sf-gandola] job=%s week=%s attempt=%s failed: %s", job["job_id"], wk, attempt, e)
    with lock:
        if ok:
            job["done"] += 1
            job["snap_rows"] = job.get("snap_rows", 0) + snapped
        else:
            job["failed"] += 1
            job["errors"].append(wk)
    return ok


def _runall_worker(job_id, fy, weeks_periods, wk_cal, concurrency, filters, session_id, saved_by):
    job = _RUNALL_JOBS[job_id]
    lock = threading.Lock()
    _t0 = time.time(); _gen_start = datetime.now()
    try:
        cc = get_sf_connection()          # ensure the input/output TABLES exist once before the fan-out
        try:
            ensure_tables(cc)   # no ensure_procedures: the compute is Python, not a stored proc
        finally:
            cc.close()
        with ThreadPoolExecutor(max_workers=max(1, min(int(concurrency or _DEFAULT_CONCURRENCY), 8))) as ex:
            list(ex.map(lambda wp: _run_one_week(job, lock, fy, wp[0], wp[1], wk_cal, filters, session_id, saved_by),
                        weeks_periods))
        conn = get_sf_connection()
        try:
            _write_save_log(conn, session_id, fy, [w for w, _ in weeks_periods], job.get("snap_rows", 0),
                            int((time.time() - _t0) * 1000), saved_by, gen_start=_gen_start,
                            run_kind="run-all", status="done" if not job["failed"] else "partial")
        finally:
            conn.close()
        job["status"] = "done" if not job["failed"] else "partial"
    except Exception as e:
        job["status"] = "error"
        job["errors"].append(str(e))
    job["ended"] = True


def _start_runall(fy, weeks_periods, wk_cal, concurrency, filters, saved_by, kind):
    job_id = uuid.uuid4().hex[:16]
    session_id = _new_session_id()
    _RUNALL_JOBS[job_id] = {"job_id": job_id, "session_id": session_id, "status": "running",
                            "total": len(weeks_periods), "done": 0, "failed": 0, "errors": [],
                            "snap_rows": 0, "current_week": None, "ended": False, "kind": kind}
    t = threading.Thread(target=_runall_worker, args=(job_id, fy, weeks_periods, wk_cal, concurrency,
                                                      filters, session_id, saved_by), daemon=True)
    t.start()
    return {"job_id": job_id, "session_id": session_id, "total": len(weeks_periods)}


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


@router.post("/run-all")
def sf_run_all(req: RunAllReq):
    conn = get_sf_connection()
    ensure_tables(conn)
    try:
        cur = conn.cursor()
        # Which weeks to run still comes from the floor master — that IS a fact about the data
        # (a week with no floor rows computes to zeros), and it is scoped to the run's own FY
        # rather than every FY in the table, which is what the old un-scoped DISTINCT did.
        # Matched against BOTH FY spellings: the floor master stores the SHORT form ('2026-27')
        # while req.fy arrives long ('2026-2027'). _fy_year_labels()[0] is that short form — reused
        # rather than adding a second converter alongside sf_monthly's _long_to_short_fy.
        cur.execute(f"SELECT DISTINCT FY_WEEK FROM {PFX}WEEK_WISE_ST_FLOOR_MASTER "
                    f"WHERE FY_WEEK IS NOT NULL AND TRIM(FY) IN (%s, %s) ORDER BY FY_WEEK",
                    (str(req.fy).strip(), _fy_year_labels(req.fy)[0]))
        weeks = [int(r[0]) for r in cur.fetchall()]
        # FY-SCOPED: this map decides each week's PERIOD, so the cross-FY collapse it replaces
        # could hand weeks 23/36/40 the wrong period for the year being run.
        wm = _week_month_map(cur, req.fy)
    finally:
        conn.close()
    if not weeks:
        raise HTTPException(400, "no weeks found in WEEK_WISE_ST_FLOOR_MASTER")
    wp = [(w, _fy_month_period(wm, w)) for w in weeks]
    return _start_runall(req.fy, wp, req.wk_cal, req.concurrency, req.filters, req.saved_by, "run-all")


@router.post("/run-batch")
def sf_run_batch(req: RunBatchReq):
    weeks = [int(w) for w in (req.weeks or []) if str(w).strip() != ""]
    if not weeks:
        raise HTTPException(400, "no weeks supplied")
    per = req.periods or {}
    wp = [(w, per.get(str(w), per.get(w, "FEB-JUN"))) for w in weeks]
    return _start_runall(req.fy, wp, req.wk_cal, req.concurrency, req.filters, req.saved_by, "run-batch")


@router.get("/run-all-status/{job_id}")
def sf_run_all_status(job_id: str):
    job = _RUNALL_JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "unknown job")
    return job


# ══════════════════════════════════════════════════════════════════════════════
# result / result-export (D-Report viewer + Plan grid)
# ══════════════════════════════════════════════════════════════════════════════
class ReportReq(BaseModel):
    fy: str
    week: Optional[int] = None
    weeks: Optional[list] = None
    rdcs: Optional[list] = None
    rdc: Optional[str] = None
    limit: int = 5000
    filters: Optional[dict] = None
    fmt: Optional[str] = "csv"
    view: Optional[str] = None
    level: Optional[str] = None
    week_split: Optional[bool] = True
    order_key: Optional[str] = None    # split-level key to ORDER BY first (contiguous groups for split-export)
    # Export-column picker (DReport.jsx → "Export cols"): DISPLAY LABELS to keep in the RAW
    # export. None/[] = every curated column (the historic behaviour). Ignored by the formatted
    # STOCK/SALE/GAP templates, whose column layout is fixed by the client's sheet.
    columns: Optional[list] = None


def _weeks_of(req):
    ws = [int(w) for w in (req.weeks or []) if str(w).strip() != ""]
    if not ws and getattr(req, "week", None) is not None:
        ws = [int(req.week)]
    return sorted(set(ws))


@router.post("/result")
def sf_result(req: ReportReq):
    wks = _weeks_of(req)
    if not req.fy or not wks:
        raise HTTPException(400, "fy and at least one week are required")
    n = max(1, min(int(req.limit or 5000), 100000))
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        cur.execute(_report_sql(conn, req.fy, wks, req.rdcs, filters=req.filters, top=n,
                                latest_saved=True, view=req.view))
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        rdc = _rdc_clause(conn, req.rdcs) + build_grid_filter(req.filters, "A.")
        inlist = ",".join(str(w) for w in wks)
        total = cur.execute(f"SELECT COUNT(*) FROM {_saved_latest_src(req.fy, wks)} A "
                            f"WHERE A.FY_WEEK IN ({inlist}) AND A.FY_YEAR={_q(req.fy)}{rdc}").fetchone()[0]
    finally:
        conn.close()
    return {"fy": req.fy, "weeks": wks, "columns": cols, "rows": rows, "total": total, "shown": len(rows)}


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


def _stream_csv(cur, cols, filename):
    text = _text_cols(cur)

    def generate():
        buf = io.StringIO(); w = csv.writer(buf)
        w.writerow(cols); yield buf.getvalue(); buf.seek(0); buf.truncate(0)
        while True:
            batch = cur.fetchmany(2000)
            if not batch:
                break
            for r in batch:
                w.writerow(_na_row(r, text))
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


@router.post("/result-export")
def sf_result_export(req: FyWeekReq):
    if not req.fy or req.week is None:
        raise HTTPException(400, "Both fy and week are required")
    conn = get_sf_connection()
    cur = conn.cursor()
    cols_sel = ", ".join(f"A.{c}" for c in _target_cols())
    cur.execute(f"SELECT {cols_sel} FROM {_saved_latest_src(req.fy, [req.week])} A")
    cols = [c[0] for c in cur.description]
    resp = _stream_csv(cur, cols, f"DWeeklyPlan_{req.fy}_WK{req.week}.csv")
    return resp


# ── report-format export (curated columns) ────────────────────────────────────
def _report_curated_cur(conn, fy, weeks, rdcs, filters, view, extra_where="", src_where="", order_by=None,
                        cols_keep=None):
    cur = conn.cursor()
    cur.execute(_report_sql(conn, fy, weeks, rdcs, filters=filters, latest_saved=True, view=view,
                            extra_where=extra_where, src_where=src_where, order_by=order_by,
                            cols_keep=cols_keep))
    return cur, [c[0] for c in cur.description]


@router.post("/report-export")
def sf_report_export(req: ReportReq):
    wks = _weeks_of(req)
    if not req.fy or not wks:
        raise HTTPException(400, "fy and week(s) required")
    conn = get_sf_connection()
    ob = _order_by_for_key(conn, req.order_key)   # split-level-first ordering for contiguous groups
    cur, cols = _report_curated_cur(conn, req.fy, wks, req.rdcs, req.filters, req.view, order_by=ob,
                                    cols_keep=req.columns)
    return _stream_csv(cur, cols, f"WK_WISE_AUTO_DISPLAY_PLAN_{req.fy}.csv")


# ── report-unload: Snowflake COPY-unload → one CSV per split group (FAST dump source) ──────────
# Replaces streaming ~10M wide rows through Node. Snowflake runs the SAME curated SELECT as
# /report-export (via _report_sql), COPY-unloads it to a TEMPORARY stage PARTITION BY the split-level
# key (one file-set per group), we GET the files locally (Python download — dodges the Node
# Snowflake-SSL-blob issue), then gunzip+concat to ONE plain CSV per group. planning-service consumes
# the manifest: raw → move the CSV; stock/sale/gap → build the xlsx from it. Same columns/dialect as
# the stream path so output stays byte-compatible (verified by a diff before go-live).
class UnloadReq(BaseModel):
    fy: str
    week: Optional[int] = None
    weeks: Optional[list] = None
    view: Optional[str] = None
    level: str
    # rdcs is a SEPARATE arg to _report_sql (build_grid_filter ignores it), so the Dump Scheduler's
    # RDC filter would silently no-op if it were only carried inside `filters`.
    rdcs: Optional[list] = None
    filters: Optional[dict] = None
    job_id: Optional[str] = None


def _ensure_unload_dir():
    d = os.getenv("DUMP_UNLOAD_DIR") or os.path.join(tempfile.gettempdir(), "sf_gandola_unload")
    os.makedirs(d, exist_ok=True)
    return d


@router.post("/report-unload")
def sf_report_unload(req: UnloadReq):
    wks = _weeks_of(req)
    if not req.fy or not wks:
        raise HTTPException(400, "fy and week(s) required")
    conn = get_sf_connection()
    try:
        src, col = _parse_level(conn, req.level)
        if src not in ("A", "M"):
            raise HTTPException(400, f"split level '{req.level}' not supported for unload")
        part_alias = _qalias(col)                       # output label == source col for the key columns
        # No ORDER BY: PARTITION BY already splits rows into one file per key, so ordering is redundant
        # here — AND an alias-qualified ORDER BY (A.<col>) is unresolvable inside the COPY … PARTITION BY
        # layer (Snowflake "invalid identifier"). Dropping it fixes the compile error and skips a sort.
        select_sql = _report_sql(conn, req.fy, wks, req.rdcs, filters=req.filters, latest_saved=True,
                                 view=req.view, no_order=True)
        select_sql = _na_select(conn, select_sql, keep=[col])      # blank text -> 'NA'
        job_id = re.sub(r"[^A-Za-z0-9_]+", "_", (req.job_id or uuid.uuid4().hex[:16]))
        safe_level = re.sub(r"[^A-Za-z0-9_]+", "_", req.level)
        out_dir = os.path.join(_ensure_unload_dir(), job_id, safe_level)
        shutil.rmtree(out_dir, ignore_errors=True)
        os.makedirs(out_dir, exist_ok=True)
        stage = f"SF_UNLOAD_{job_id}_{safe_level}"[:250]
        cur = conn.cursor()
        t0 = time.time()
        cur.execute(f"CREATE OR REPLACE TEMPORARY STAGE {stage}")
        # NULL_IF=('') → NULLs unloaded as empty string; blank TEXT is already 'NA' via _na_select, as in _stream_csv.
        cur.execute(
            f"COPY INTO @{stage}/ FROM ({select_sql})\n"
            f"PARTITION BY ('k=' || TO_VARCHAR(COALESCE({part_alias}, '__NULL__')))\n"
            "FILE_FORMAT=(TYPE=CSV COMPRESSION=GZIP FIELD_OPTIONALLY_ENCLOSED_BY='\"' NULL_IF=(''))\n"
            "HEADER=TRUE MAX_FILE_SIZE=268435456"
        )
        # ── Download one k=<key>/ prefix at a time, each into its OWN local subdir ──────────────
        # A single `GET '@stage/'` for the whole stage is NOT safe here. GET flattens directories,
        # and COPY … PARTITION BY only makes filenames unique WITHIN a partition dir — the same
        # data_<qid>_<worker>_<n>_0.csv.gz basename recurs across partitions (measured on a real
        # store-level unload: 666 staged files sharing just 128 distinct basenames). Flattening them
        # into one directory therefore (a) made the connector's parallel downloads race on the same
        # '<basename>.part' temp file → FileNotFoundError → opaque HTTP 500, and (b) far worse, when
        # it did succeed a basename→key lookup attributed surviving files to the WRONG key. Fetching
        # per prefix means basenames can never collide and each key's identity comes from the
        # directory we chose, not from a reverse basename lookup.
        cur.execute(f"LIST @{stage}")
        files_by_key = {}          # encoded 'k=<enc>' path segment -> [staged basename, ...]
        for row in cur.fetchall():
            m = re.search(r"/(k=[^/]*)/([^/]+\.csv\.gz)$", row[0])
            if m:
                files_by_key.setdefault(m.group(1), []).append(m.group(2))
        key_segs = sorted(files_by_key)

        def _fetch_key(idx_seg):
            idx, kseg = idx_seg
            key = unquote(kseg[2:])
            safe = re.sub(r"[^A-Za-z0-9_.\-]+", "_", key) or "ALL"
            # idx prefix keeps the staging dir and CSV unique even if two keys sanitise alike.
            sub = os.path.join(out_dir, f"_p{idx:05d}")
            os.makedirs(sub, exist_ok=True)
            dst = "file://" + sub.replace("\\", "/").rstrip("/") + "/"
            c = conn.cursor()                      # own cursor per thread
            try:
                c.execute(f"GET '@{stage}/{kseg}/' '{dst}'")
            finally:
                c.close()
            parts = sorted(glob.glob(os.path.join(sub, "*.csv.gz")))
            want = len(files_by_key[kseg])
            if len(parts) != want:
                raise RuntimeError(f"downloaded {len(parts)} of {want} file(s)")
            csv_path = os.path.join(out_dir, f"{idx:05d}_{safe}.csv")
            rows = 0
            with open(csv_path, "w", encoding="utf-8", newline="") as out:
                for i, p in enumerate(parts):
                    with gzip.open(p, "rt", encoding="utf-8", newline="") as gz:
                        if i > 0:
                            next(gz, None)              # drop the repeated header on extra parts
                        for line in gz:
                            out.write(line); rows += 1
            shutil.rmtree(sub, ignore_errors=True)
            return {"key": key, "csv_path": csv_path, "rows": max(0, rows - 1)}

        nthreads = max(1, min(int(os.getenv("DUMP_GET_THREADS") or 8), 32))
        groups, errs = [], []
        with ThreadPoolExecutor(max_workers=nthreads) as ex:
            futs = {ex.submit(_fetch_key, (i, k)): k for i, k in enumerate(key_segs)}
            for f in as_completed(futs):
                try:
                    groups.append(f.result())
                except Exception as e:                  # noqa: BLE001 — reported, not swallowed
                    errs.append(f"{futs[f]}: {type(e).__name__}: {e}")
        # Never return a partial set quietly: the caller would write a short dump and log it DONE.
        if errs:
            logger.error("[sf-gandola] unload GET failed for %s/%s key(s); first: %s",
                         len(errs), len(key_segs), errs[0])
            raise HTTPException(502, f"unload GET failed for {len(errs)}/{len(key_segs)} key(s) "
                                     f"[sfqid={cur.sfqid}]: {errs[0]}")
        if len(groups) != len(key_segs):
            raise HTTPException(502, f"unload produced {len(groups)} of {len(key_segs)} expected key file(s)")
        groups.sort(key=lambda g: g["key"])
        return {"ok": True, "out_dir": out_dir, "groups": groups,
                "total_groups": len(groups), "elapsed_ms": int((time.time() - t0) * 1000)}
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


def _level_values(conn, level, fy, weeks, rdcs, filters):
    """Distinct values of the split level within the report scope (for export-plan)."""
    src, col = _parse_level(conn, level)
    latest = _saved_latest_src(fy, weeks)
    if src == "A":
        sql = f"SELECT DISTINCT TRIM(A.{col}) FROM {latest} A WHERE A.{col} IS NOT NULL AND TRIM(A.{col})<>'' ORDER BY 1"
    elif src == "M":
        sql = (f"SELECT DISTINCT TRIM(M.{col}) FROM {latest} A JOIN {M_TBL} M ON A.ST_CD=M.ST_CD "
               f"WHERE M.{col} IS NOT NULL AND TRIM(M.{col})<>'' ORDER BY 1")
    else:
        sql = (f"SELECT DISTINCT TRIM(PM.{col}) FROM {latest} A JOIN {PM_TBL} PM ON A.MAJ_CAT=PM.MAJ_CAT "
               f"WHERE PM.{col} IS NOT NULL AND TRIM(PM.{col})<>'' ORDER BY 1")
    cur = conn.cursor()
    cur.execute(sql)
    return [r[0] for r in cur.fetchall()]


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


# ── progressive export: per-(level-value, week) counts → pack whole weeks into ~cap files ──
_RDC_WEEK_MAX_ROWS = int(os.getenv("SF_RDC_WEEK_MAX_ROWS", "200000"))


def _safe_name(s):
    return re.sub(r"[^A-Za-z0-9_\-]+", "_", str(s or "")).strip("_") or "ALL"


def _rdc_week_counts(conn, fy, weeks, rdcs, level, filters):
    src, col = _parse_level(conn, level)
    has_m = _obj_exists(conn, PFX + "ST_MASTER")
    m_join = f"LEFT JOIN {M_TBL} M ON A.ST_CD=M.ST_CD" if has_m else ""
    pm_join = ""
    if src == "A":
        key_col = f"A.{col}"
    elif src == "M":
        key_col = f"M.{col}" if has_m else "CAST(NULL AS VARCHAR(50))"
    else:
        has_pm = _obj_exists(conn, PFX + "PRODUCT_MASTER")
        pm_join = f"LEFT JOIN {PM_TBL} PM ON A.MAJ_CAT=PM.MAJ_CAT" if has_pm else ""
        key_col = f"PM.{col}" if has_pm else "CAST(NULL AS VARCHAR(50))"
    rdc_filter = (_rdc_clause(conn, rdcs) + build_grid_filter(filters, "A.")
                  + _cluster_clause(conn, (filters or {}).get("clusters"), "A."))
    inlist = ",".join(str(int(w)) for w in weeks)
    sql = (f"SELECT TRIM({key_col}) AS SPLIT_KEY, A.FY_WEEK, COUNT(*) "
           f"FROM {_saved_latest_src(fy, weeks)} A {m_join} {pm_join} "
           f"WHERE A.FY_WEEK IN ({inlist}) AND A.FY_YEAR={_q(fy)}{rdc_filter} "
           f"GROUP BY TRIM({key_col}), A.FY_WEEK")
    cur = conn.cursor(); cur.execute(sql)
    counts = {}
    for kv, wk, cnt in cur.fetchall():
        key = str(kv).strip() if kv is not None else ""
        if key == "":
            key = "UNMAPPED"
        counts[(key, int(wk))] = counts.get((key, int(wk)), 0) + int(cnt)
    return counts


def _pack_rdc_week_parts(counts, cap):
    per = {}
    for (key, wk) in counts:
        per.setdefault(key, []).append(wk)
    part_map = {}
    for key in sorted(per):
        pw, pr, groups = [], 0, []
        for wk in sorted(per[key]):
            cnt = counts[(key, wk)]
            if pw and pr + cnt > cap:
                groups.append(pw); pw, pr = [], 0
            pw.append(wk); pr += cnt
        if pw:
            groups.append(pw)
        for grp in groups:
            lo, hi = grp[0], grp[-1]
            tag = f"WK{lo}" if lo == hi else f"WK{lo}-{hi}"
            token = f"{_safe_name(key)}_{tag}"
            for wk in grp:
                part_map[(key, wk)] = token
    return part_map


@router.post("/report-export-plan")
def sf_report_export_plan(req: ReportReq):
    """Ordered per-(level-value, week-group) parts — same shape as df: {token, rdc, weeks, est_rows}."""
    wks = _weeks_of(req)
    if not req.fy or not wks:
        raise HTTPException(400, "fy and at least one week are required")
    cap = _RDC_WEEK_MAX_ROWS
    level = req.level or "M:RDC_CD"
    week_split = True if req.week_split is None else bool(req.week_split)
    eff_cap = cap if week_split else 10 ** 15
    conn = get_sf_connection()
    try:
        counts = _rdc_week_counts(conn, req.fy, wks, req.rdcs, level, req.filters)
        part_map = _pack_rdc_week_parts(counts, eff_cap)
    finally:
        conn.close()
    by_token = {}
    for (rdc_key, wk), token in part_map.items():
        p = by_token.setdefault(token, {"token": token, "rdc": rdc_key, "weeks": [], "est_rows": 0})
        p["weeks"].append(wk)
        p["est_rows"] += counts.get((rdc_key, wk), 0)
    parts = sorted(by_token.values(), key=lambda p: (p["rdc"], min(p["weeks"])))
    for p in parts:
        p["weeks"].sort()
    return {"parts": parts, "total_rows": sum(counts.values()), "cap": cap}


@router.post("/report-export-part")
def sf_report_export_part(req: ReportReq):
    wks = _weeks_of(req)
    if not req.fy or not wks:
        raise HTTPException(400, "fy and week(s) required")
    conn = get_sf_connection()
    extra = _level_where(conn, req.level, req.rdc, "A.") if (req.level and req.rdc) else ""
    cur, cols = _report_curated_cur(conn, req.fy, wks, req.rdcs, req.filters, req.view, extra_where=extra,
                                    cols_keep=req.columns)
    keyname = re.sub(r"[^A-Za-z0-9_\-]", "_", str(req.rdc or "part"))
    return _stream_csv(cur, cols, f"AUTO_DISPLAY_PLAN_{keyname}.csv")


@router.post("/report-export-xlsx-part")
def sf_report_export_xlsx_part(req: ReportReq):
    import openpyxl
    wks = _weeks_of(req)
    if not req.fy or not wks:
        raise HTTPException(400, "fy and week(s) required")
    conn = get_sf_connection()
    extra = _level_where(conn, req.level, req.rdc, "A.") if (req.level and req.rdc) else ""
    cur, cols = _report_curated_cur(conn, req.fy, wks, req.rdcs, req.filters, req.view, extra_where=extra,
                                    cols_keep=req.columns)
    wb = openpyxl.Workbook(write_only=True); ws = wb.create_sheet("PLAN")
    ws.append(cols)
    while True:
        batch = cur.fetchmany(2000)
        if not batch:
            break
        for r in batch:
            ws.append([("" if v is None else v) for v in r])
    conn.close()
    buf = io.BytesIO(); wb.save(buf); buf.seek(0)
    keyname = re.sub(r"[^A-Za-z0-9_\-]", "_", str(req.rdc or "part"))
    return StreamingResponse(buf, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                             headers={"Content-Disposition": f'attachment; filename="AUTO_DISPLAY_PLAN_{keyname}.xlsx"'})


# ══════════════════════════════════════════════════════════════════════════════
# Saved
# ══════════════════════════════════════════════════════════════════════════════
class SavedLogDeleteReq(BaseModel):
    ids: list


class SavedResultReq(BaseModel):
    session_id: str
    fy: str
    weeks: Optional[list] = None
    page: int = 1
    limit: int = 500
    sort_col: Optional[str] = None
    sort_dir: Optional[str] = "asc"
    col_filters: Optional[dict] = None
    filters: Optional[dict] = None
    rdcs: Optional[list] = None


class SavedAggReq(BaseModel):
    session_id: str
    fy: str
    weeks: Optional[list] = None
    group_by: str = "seg"
    seg: Optional[str] = None
    div: Optional[str] = None
    sub_div: Optional[str] = None
    maj_cat: Optional[str] = None
    st_cd: Optional[str] = None


class SavedCustomReq(BaseModel):
    session_id: str
    fy: str
    weeks: Optional[list] = None
    group_cols: str = "SEG"
    metric_cols: Optional[str] = None


class SavedColValuesReq(BaseModel):
    session_id: str
    fy: str
    weeks: Optional[list] = None
    col: str


@router.get("/saved-log")
def sf_saved_log():
    conn = get_sf_connection(_WH.READ_WH)   # interactive read -> read warehouse (GET /saved-log)
    ensure_tables(conn)
    try:
        cur = conn.cursor()
        cur.execute(f"SELECT ID, SESSION_ID, FY, WEEKS, FILTER_JSON, ROW_COUNT, DURATION_MS, "
                    f"SAVED_BY, SAVED_AT, GEN_START, GEN_END, RUN_KIND, STATUS FROM {SAVE_LOG} "
                    "ORDER BY SAVED_AT DESC, ID DESC")
        cols = [c[0] for c in cur.description]
        out = [dict(zip(cols, r)) for r in cur.fetchall()]
    finally:
        conn.close()
    for row in out:
        for k in ("SAVED_AT", "GEN_START", "GEN_END"):
            if isinstance(row.get(k), datetime):
                row[k] = row[k].isoformat()
    return out


@router.post("/saved-delete")
def sf_saved_delete(req: SavedLogDeleteReq):
    ids = [int(i) for i in (req.ids or []) if str(i).strip().lstrip("-").isdigit()][:200]
    if not ids:
        raise HTTPException(400, "no ids")
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        inlist = ",".join(str(i) for i in ids)
        cur.execute(f"SELECT SESSION_ID FROM {SAVE_LOG} WHERE ID IN ({inlist})")
        sessions = [r[0] for r in cur.fetchall()]
        deleted = 0
        for sess in sessions:
            cur.execute(f"DELETE FROM {SAVED} WHERE SESSION_ID={_q(sess)}")
            deleted += cur.rowcount
        cur.execute(f"DELETE FROM {SAVE_LOG} WHERE ID IN ({inlist})")
    finally:
        conn.close()
    return {"ok": True, "sessions": len(sessions), "rows_deleted": deleted}


@router.post("/saved-result")
def sf_saved_result(req: SavedResultReq):
    sid = _sid(req.session_id)
    if not sid or not req.fy:
        raise HTTPException(400, "session_id and fy are required")
    page = max(1, int(req.page or 1))
    limit = max(1, min(int(req.limit or 500), 2000))
    offset = (page - 1) * limit
    extra = ""
    for col, vals in (req.col_filters or {}).items():
        c = str(col).upper()
        if c in _SAVED_DIMS and isinstance(vals, list) and vals:
            extra += " AND A." + c + " IN (" + ",".join(_q(v) for v in vals) + ")"
    order_by = None
    sc = str(req.sort_col or "").upper()
    if sc in _SAVED_DIMS or sc in _SAVED_METRICS:
        d = "DESC" if str(req.sort_dir or "asc").lower() == "desc" else "ASC"
        order_by = f"A.{sc} {d}, A.FY_WEEK, A.ST_CD, A.MAJ_CAT"
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        cur.execute(_report_sql(conn, req.fy, req.weeks, req.rdcs, filters=req.filters, src_table=SAVED,
                                session_id=sid, offset=offset, fetch=limit, extra_where=extra, order_by=order_by))
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        rdc = _rdc_clause(conn, req.rdcs) + build_grid_filter(req.filters, "A.")
        where = f"WHERE A.SESSION_ID={_q(sid)}{_wk_clause(req.weeks)} AND A.FY_YEAR={_q(req.fy)}{rdc}{extra}"
        total = cur.execute(f"SELECT COUNT(*) FROM {SAVED} A {where}").fetchone()[0]
    finally:
        conn.close()
    return {"columns": cols, "rows": rows, "total": total, "page": page, "shown": len(rows)}


@router.post("/saved-col-values")
def sf_saved_col_values(req: SavedColValuesReq):
    sid = _sid(req.session_id)
    col = str(req.col or "").upper()
    if not sid or col not in _SAVED_DIMS:
        raise HTTPException(400, "bad session_id or col")
    conn = get_sf_connection(_WH.READ_WH)   # interactive read -> read warehouse (POST /saved-col-values (filter values))
    try:
        cur = conn.cursor()
        cur.execute(f"SELECT DISTINCT A.{col} FROM {SAVED} A WHERE A.SESSION_ID={_q(sid)}"
                    f"{_wk_clause(req.weeks)} AND A.{col} IS NOT NULL ORDER BY A.{col}")
        vals = [r[0] for r in cur.fetchall()]
    finally:
        conn.close()
    return vals


@router.post("/saved-agg")
def sf_saved_agg(req: SavedAggReq):
    sid = _sid(req.session_id)
    gb = str(req.group_by or "seg").lower()
    if not sid or gb not in _AGG_GROUPCOLS:
        raise HTTPException(400, "bad session_id or group_by")
    gcols = _AGG_GROUPCOLS[gb]
    parts = []
    for key, colv in _AGG_FILTER_COLS.items():
        val = getattr(req, key, None)
        if val not in (None, ""):
            parts.append(f"A.{colv}={_q(val)}")
    drill = (" AND " + " AND ".join(parts)) if parts else ""
    sel = ", ".join(f"A.{c}" for c in gcols)
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        cur.execute(f"""SELECT {sel},
                SUM(NVL(A.FINAL_ST_MODEL_FIX,0)) AS FIX_SUM,
                SUM(NVL(A.DISPLAY_STK,0)) AS DISP_SUM,
                SUM(NVL(A.BGT_SALE_QTY,0)) AS BGTQ_SUM,
                SUM(NVL(A.SALE_QTY_PD,0)) AS SALEQ_SUM,
                SUM(NVL(A.FINAL_SALE_Q,0)) AS FINALQ_SUM,
                COUNT(DISTINCT A.ST_CD) AS STORE_COUNT,
                COUNT(DISTINCT A.MAJ_CAT) AS CAT_COUNT
            FROM {SAVED} A WHERE A.SESSION_ID={_q(sid)}{_wk_clause(req.weeks)}{drill}
            GROUP BY {sel} ORDER BY FIX_SUM DESC""")
        cols = [c[0] for c in cur.description]
        out = [dict(zip(cols, r)) for r in cur.fetchall()]
    finally:
        conn.close()
    return out


def _custom_query(conn, sid, fy, weeks, group_cols, metric_cols):
    gcols = [c.strip().upper() for c in (group_cols or "").split(",") if c.strip().upper() in _SAVED_DIMS]
    mcols = [c.strip().upper() for c in (metric_cols or "").split(",") if c.strip().upper() in _SAVED_METRICS]
    if not gcols:
        gcols = ["SEG"]
    gsel = ", ".join(f"A.{c}" for c in gcols)
    msel = "".join(f", SUM(NVL(A.{m},0)) AS {m}" for m in mcols)
    cur = conn.cursor()
    cur.execute(f"SELECT {gsel}, COUNT(*) AS ROW_COUNT{msel} FROM {SAVED} A "
                f"WHERE A.SESSION_ID={_q(sid)}{_wk_clause(weeks)} AND A.FY_YEAR={_q(fy)} "
                f"GROUP BY {gsel} ORDER BY {gsel}")
    cols = [c[0] for c in cur.description]
    rows = [list(r) for r in cur.fetchall()]
    return cols, rows


@router.post("/saved-custom")
def sf_saved_custom(req: SavedCustomReq):
    sid = _sid(req.session_id)
    if not sid or not req.fy:
        raise HTTPException(400, "session_id and fy are required")
    conn = get_sf_connection()
    try:
        cols, rows = _custom_query(conn, sid, req.fy, req.weeks, req.group_cols, req.metric_cols)
    finally:
        conn.close()
    return [dict(zip(cols, r)) for r in rows]


@router.post("/saved-custom-export")
def sf_saved_custom_export(req: SavedCustomReq):
    sid = _sid(req.session_id)
    if not sid or not req.fy:
        raise HTTPException(400, "session_id and fy are required")
    conn = get_sf_connection()
    cols, rows = _custom_query(conn, sid, req.fy, req.weeks, req.group_cols, req.metric_cols)
    conn.close()

    def gen():
        buf = io.StringIO(); w = csv.writer(buf)
        w.writerow(cols); yield buf.getvalue(); buf.seek(0); buf.truncate(0)
        for r in rows:
            w.writerow(["" if v is None else v for v in r])
        yield buf.getvalue()
    return StreamingResponse(gen(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="sf_custom_{sid}.csv"'})


@router.post("/saved-export")
def sf_saved_export(req: SavedResultReq):
    """Full curated CSV for one saved session (all rows)."""
    sid = _sid(req.session_id)
    if not sid or not req.fy:
        raise HTTPException(400, "session_id and fy are required")
    conn = get_sf_connection()
    cur = conn.cursor()
    cur.execute(_report_sql(conn, req.fy, req.weeks, req.rdcs, filters=req.filters, src_table=SAVED, session_id=sid))
    cols = [c[0] for c in cur.description]
    return _stream_csv(cur, cols, f"DWeeklySaved_{sid}.csv")


# ══════════════════════════════════════════════════════════════════════════════
# Background export jobs (report-export-start / saved-export-start → poll → file).
# A tiny in-memory job store that writes one combined curated CSV to a temp file.
# ══════════════════════════════════════════════════════════════════════════════
import tempfile
from .. import sf_wh as _WH
_EXPORT_JOBS: dict = {}
_EXPORT_DIR = os.path.join(tempfile.gettempdir(), "sf_gandola_exports")


def _ensure_export_dir():
    os.makedirs(_EXPORT_DIR, exist_ok=True)
    return _EXPORT_DIR


def _export_worker(job_id, kind, payload):
    job = _EXPORT_JOBS[job_id]
    try:
        _ensure_export_dir()
        path = os.path.join(_EXPORT_DIR, f"{job_id}.csv")
        conn = get_sf_connection()
        try:
            cur = conn.cursor()
            if kind == "saved":
                sid = _sid(payload.get("session_id"))
                cur.execute(_report_sql(conn, payload["fy"], payload.get("weeks"), payload.get("rdcs"),
                                        filters=payload.get("filters"), src_table=SAVED, session_id=sid))
            else:
                cur.execute(_report_sql(conn, payload["fy"], payload.get("weeks") or [payload.get("week")],
                                        payload.get("rdcs"), filters=payload.get("filters"),
                                        latest_saved=True, view=payload.get("view")))
            cols = [c[0] for c in cur.description]
            n = 0
            with open(path, "w", newline="", encoding="utf-8") as f:
                w = csv.writer(f); w.writerow(cols)
                while True:
                    if job.get("cancel"):
                        job["status"] = "cancelled"; return
                    batch = cur.fetchmany(4000)
                    if not batch:
                        break
                    for r in batch:
                        w.writerow(["" if v is None else v for v in r])
                    n += len(batch); job["rows"] = n
        finally:
            conn.close()
        job.update(status="done", path=path, rows=n,
                   filename=("DWeeklySaved.csv" if kind == "saved" else f"WK_WISE_AUTO_DISPLAY_PLAN_{payload.get('fy')}.csv"))
    except Exception as e:
        job.update(status="error", error=str(e))


def _start_export(kind, payload):
    job_id = uuid.uuid4().hex[:16]
    _EXPORT_JOBS[job_id] = {"job_id": job_id, "status": "running", "rows": 0, "cancel": False}
    threading.Thread(target=_export_worker, args=(job_id, kind, payload), daemon=True).start()
    return {"job_id": job_id}


@router.post("/report-export-start")
def sf_report_export_start(req: ReportReq):
    return _start_export("report", {"fy": req.fy, "weeks": _weeks_of(req), "rdcs": req.rdcs,
                                    "filters": req.filters, "view": req.view})


@router.post("/saved-export-start")
def sf_saved_export_start(req: SavedResultReq):
    return _start_export("saved", {"fy": req.fy, "weeks": req.weeks, "rdcs": req.rdcs,
                                   "filters": req.filters, "session_id": req.session_id})


class ExportCancelReq(BaseModel):
    job_id: str


@router.post("/saved-export-cancel")
def sf_saved_export_cancel(req: ExportCancelReq):
    job = _EXPORT_JOBS.get(req.job_id)
    if job:
        job["cancel"] = True
    return {"ok": True}


@router.get("/report-export-status")
def sf_report_export_status(job_id: str):
    job = _EXPORT_JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "unknown job")
    # Emit the phase under BOTH keys — see the twin in sf_monthly.py. This dict calls it `status`,
    # but DWeeklySaved.jsx polls `s.state` (the shape df_gandola.py returns), so the Saved page's
    # "Export saved data" reported "Export failed: unknown" on its first poll and never offered the
    # Download button, even though the export completed. Pre-existing; additive fix.
    return {**{k: v for k, v in job.items() if k != "path"}, "state": job.get("status")}


@router.get("/report-export-file")
def sf_report_export_file(job_id: str):
    from fastapi.responses import FileResponse
    job = _EXPORT_JOBS.get(job_id)
    if not job or job.get("status") != "done" or not job.get("path"):
        raise HTTPException(404, "file not ready")
    return FileResponse(job["path"], media_type="text/csv", filename=job.get("filename", "export.csv"))
