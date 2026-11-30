"""
Snowflake D-Monthly — FastAPI router (mounted at /sf-monthly).

The MONTH-grain twin of routes/sf_gandola.py (Snowflake D-Weekly). Same endpoints, same
request/response shapes, same curated column labels — so the SAME frontend page components
(Plan / Report / Gap / Plan Info / Saved) and the SAME 175-col WK16 template line up. The
only axis that changes is the period: `FY_WEEK INT` becomes `FY_MONTH VARCHAR(10)` (the
3-letter FISCAL month, APR = month 1 … MAR = 12).

WHY a separate router rather than a `grain` flag on sf_gandola: every period touch point is
structurally different, not parametrically different —

  * the period key is text, not an int, so it must be validated against FY_MONTHS before it
    can be inlined into SQL (see _months_arg — a month value is NEVER taken on trust);
  * ORDER BY has to use FISCAL month order (DECODE(FY_MONTH,'APR',1,…)), because alphabetical
    month names would put APR/AUG/DEC first and read as nonsense;
  * MONTH_STRT / MONTH_END are a two-level aggregate over the calendar (min/max of the WEEK
    boundaries of the month's weeks), not a single calendar row like WK_STRT / WK_END;
  * the budget masters change LAYOUT, not just key: the week tables are WIDE (WK_1_QTY …
    WK_53_QTY, picked with a 53-branch CASE), the month tables are LONG (one row per
    ST_CD × MAJ_CAT × FY × FY_MONTH), so the 53-branch pick collapses to a plain join;
  * the native procedure has a different signature (MONTH / MONTH_NO / DAYS instead of
    WK / WK_CAL).

Inputs are SHARED with D-Weekly (PFX == "D_WEEKLY_"): store master, product master, calendar
and the store/hierarchy filters are the same tables, so build_grid_filter / _rdc_clause /
_cluster_clause / _parse_level are imported straight from sf_gandola rather than re-derived.
Only the OUTPUT tables are D_MONTHLY_* (TARGET / SAVED / SAVE_LOG).

Design (unchanged from D-Weekly): compute a month into the D_MONTHLY target, snapshot it into
the SAVED table under one SESSION_ID (+ a GANDOLA_SAVE_LOG_MO row), and read the report
from the LATEST snapshot per month.

WHAT IS AND IS NOT COMPUTED AT MONTH GRAIN
------------------------------------------
The FIXTURE chain is fully computed at month grain — NAT MODEL → INI/ROUNDOFF/FINAL_ST_MODEL_FIX
→ MAX_FIX → MIN_FIX → BAL_FIX → ST_FLR_BAL → INI_FINAL_FIX → FINAL_FIX_ROUNDOFF → DISPLAY_STK →
MIN_STR, both the capped and the W/O-CAP twin, plus the two REFERENCE allocation chains and
ST-FLR BALANCE. Those columns are real monthly numbers straight from the engine, NOT a roll-up
of weekly rows (contrast /sf-month-plan, which averages the saved weekly plan).

The YTD-GROWTH block, however, resolves to 0 at this grain. The monthly KPI procedure emits only
five period tags — LW, L30D, SSN_AVG_LAST_MONTH, LYSP_MONTH, LYSP_SSN — and has no year-to-date
accumulator, so every

    ST_YTD_AVG_WK_* / ST_MAJ_YTD_AVG_WK_* / REV_*_YTD_* / ST_YTD_AVG_WK_GR_PCT /
    ST_MAJ_YTD_AVG_WK_GR_PCT / REV_SALE_Q_BASE_ON_ST_GR / REV_SALE_Q_BASE_ON_ST_MAJ_CAT

column is 0. They are deliberately still SELECTed (guarded with NVL/zc) so they keep their slot
in the 175-col layout and no template column shifts — a zero in a known-empty column is honest;
a missing column would silently re-align every column to its right.

The five KPI families keep their D-Weekly column NAMES (LW / LW4 / STW / LY_SSN / LYSP_WK) but
carry the monthly tags: LW→LW, LW4→L30D, STW→SSN_AVG_LAST_MONTH, LY_SSN→LYSP_SSN. LYSP_WK has no
monthly tag, so that family is 0 and can never win the GREATEST — see the weightage note in
auto_gandola_sf.input_ddl().

The engine also fills a SIXTH family, LYSP_MONTH_*, from the fifth monthly tag (LYSP_MONTH) —
last year's same period at MONTH grain. D-Weekly's curated 175-col layout has no slot for it
(LYSP_WK occupies that position), so the report SPEC here adds it explicitly after LYSP_SSN.
Without that line the month report showed the all-zero LYSP_WK family and hid the populated one.
The month roll-ups (sf_flr_rollup_month._FAMS) carry the same six in the same order.

TWO RAW pass-through references sit at the very END of the report: TD (today − 1, a single day) and
QTR_TD (the FISCAL quarter — APR-JUN / JUL-SEP / OCT-DEC / JAN-MAR — from its first day through
today − 1, i.e. quarter till date). Six columns each, straight off the KPI table (db-script 123).
They are NOT families and NOT part of the algorithm: no STK_BASE_FIX / GP_PSF / ACH% / REVISED_FIX /
STR / AUTO_CONTRIBUTION and no seat in the MAX_FIX or REF_REMARKS GREATEST, so they cannot move a
planned fixture — see auto_gandola_fast._MONTH_RAW_FAMS. Opening the columns in the raw file was the
whole request; wiring either one in is a separate decision.

Because those windows are monthly, the DISPLAY LABELS that said "week" are relabelled to month
wording (LW4_*→L30D_*, STW_*→SSN_LM_*, SALE_QTY_WEEK_TOTAL→SALE_QTY_MONTH_TOTAL, "AVG WK"→
"AVG MTH" on the LYSP-SSN block). That is a LABEL-only map applied at the end of _report_spec —
see _MONTH_LABEL_RENAMES for the full rationale and for the labels deliberately left as week
wording (LW_*, LYSP_WK_*, the YTD blocks). No physical column, table or computation changes.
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
import logging
import tempfile
import threading
from urllib.parse import unquote
from datetime import datetime
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Optional

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from ..worker.auto_gandola_month_sf import (
    get_sf_connection, ensure_tables, ensure_procedures, assert_kpi_data, assert_month_inputs, month_days,
    run_month_python,
    TARGET, SAVED, SAVE_LOG, PFX, FY_MONTHS, MONTH_TO_CAL,
)
from ..worker.auto_gandola_fast import _target_cols, _month_raw_cols, _month_tot_cols
# Shared with D-Weekly because the INPUT tables are shared (PFX == "D_WEEKLY_"): dropdown
# metadata sources, store/hierarchy filter builders, the split-level whitelist and the CSV
# streamer are identical at month grain, so they are imported rather than re-derived.
from .sf_gandola import (
    _q, _sid, _obj_exists, _table_cols, _short_to_long_fy, _stream_csv,
    build_grid_filter, _rdc_clause, _cluster_clause, _qalias, _safe_name, _na_select,
    _parse_level, _level_where,
    sf_report_split_levels as _sf_report_split_levels,
    M_TBL, PM_TBL, CAL_TBL, MONTH_PERIOD, _WH_SIZE_MAP, _clamp_wh_size, _WH_MAX_SIZE,
    _AGG_GROUPCOLS, _AGG_FILTER_COLS, _SAVED_METRICS,
)
# Canonical gap/hide column vocabulary — one definition for the whole plan family.
from ._plan_routes import _HIDE_LABELS, _GAP_KEYS, _GAP_LABELS, _fy_year_labels
from .. import sf_query_tag as _sf_tag
from .. import sf_wh as _WH

logger = logging.getLogger(__name__)
router = APIRouter()

_RUNALL_JOBS: dict = {}

# Month-grain masters. NOTE: the floor master is the source of truth for which FLOORS a
# store×section occupies in a month — NOT for which FYs or months exist. That domain comes from
# CAL_DIM below; sourcing it here is what made the FY picker show one year while the week master
# held two. See the long note in sf_params().
MFLR_TBL = PFX + "MONTH_WISE_ST_FLOOR_MASTER"
# The store-less DATE DIMENSION — one row per calendar date with FY_YEAR (long form, '2026-2027'),
# FY_WEEK, MONTH, MONTH_NAME, FY_QUARTER, SEASON. 1,095 rows. This is the authority for the FY and
# month domains on every filter panel. Deliberately NOT the store×day calendar
# (SLV_LYSP_MASTER_PLANNING / its STG_ST_CALENDAR view): which month a date falls in has nothing
# to do with stores, and that table is 500x bigger.
CAL_DIM = PFX + "DIM_CALENDAR"

# EXPORT-ONLY raw KPI columns (db-script 265): MTD, plus TD split by storage location.
# Derived from the ENGINE's own family list so the report and the compute cannot disagree about
# which columns exist — _MONTH_RAW_FAMS is the single definition of the raw pass-through families,
# and _month_raw_cols() already names them in emit order. TD and QTR_TD are long-standing
# on-screen columns, so only the four families added 2026-08-18 are export-only.
_EXPORT_ONLY_PREFIXES = ("MTD", "TD_L0001", "TD_L0006", "TD_L0017")
_EXPORT_ONLY_RAW_COLS = [c for c in _month_raw_cols()
                         if any(c.startswith(p + "_") for p in _EXPORT_ONLY_PREFIXES)]
# ── The 117 TOTAL / day-count columns (db-scripts/275) — EXPORT-ONLY, every family ────────────
# 9 measures x 13 month-grain families. Export-only for a practical reason, not a policy one: the
# on-screen grid already carries ~250 columns and adding 117 more would make it unreadable, while
# the export is exactly where a reader reconciling a period total needs them. Same single-source
# contract as the raw block — the names come from the engine's _month_tot_cols(), so this list and
# the columns the engine actually writes cannot drift apart.
#
# WHY THEY EXIST: every AVG_* column is an average over the days that measure was > 0, which reads
# like a period total and is not one. TOT_* is the period total; the *_DAYS columns are the exact
# denominators the averages used, so AVG x DAYS reconciles on the row.
# WIRED INTO NOTHING: they ride auto_gandola_fast's DEFERRED path, so no fix / model / budget
# figure is derived from them (verified: the algorithm-facing `kept` list is unchanged).
_EXPORT_ONLY_TOT_COLS = _month_tot_cols()
_EXPORT_ONLY_LABELS = set(_EXPORT_ONLY_RAW_COLS) | set(_EXPORT_ONLY_TOT_COLS)
# LONG budget masters: one row per ST_CD × MAJ_CAT × FY × FY_MONTH (vs. the week tables' 53
# WK_<n>_* column pairs), so the 53-branch CASE pick becomes a plain equality join.
SP_REF_TBL = "SPACE_PLAN_REF"   # MSSQL space-plan columns, staged (db-script 116)
MSB_TBL = PFX + "ST_MAJ_CAT_MONTH_WISE_SALE_BUDGET"
MDB_TBL = PFX + "ST_MAJ_CAT_MONTH_WISE_DISP_BUDGET"

# Fiscal month order, 1-based (APR = 1 … MAR = 12) — used for both the SQL DECODE and for
# sorting month lists in Python. FY_MONTHS is the authority; this is just its index.
_MONTH_IX = {m: i + 1 for i, m in enumerate(FY_MONTHS)}


# ── column vocabulary ─────────────────────────────────────────────────────────
# Gap view keys = the shared _GAP_KEYS list with the three PERIOD keys swapped for their month
# equivalents, plus the extra identity columns the Snowflake D-Weekly gap view carries (the
# hierarchy plans don't have them, so they are not in _GAP_KEYS). Order matters: the gap view
# emits columns in THIS order. Labels absent from the spec are simply skipped.
_PERIOD_KEYS = {"FY_WEEK": "FY_MONTH", "WK_STRT": "MONTH_STRT", "WK_END": "MONTH_END"}
_GAP_EXTRA_AFTER = {
    "SUB_DIV": ["REV SUB-DIV"],
    "BK_FLD_STATUS": ["BOOK-FOLD CAT", "BOOK-FOLD DENSITY", "NRML DENSITY",
                      "FINAL DENSITY", "DENSITY", "ST_FIX"],
}
_GAP_KEY_LABELS = []
for _k in _GAP_KEYS:
    _GAP_KEY_LABELS.append(_PERIOD_KEYS.get(_k, _k))
    _GAP_KEY_LABELS += _GAP_EXTRA_AFTER.get(_k, [])

# Sortable / filterable snapshot columns on the Saved page — FY_WEEK swapped for FY_MONTH.
_SAVED_DIMS = {"SEG", "DIV", "SUB_DIV", "MAJ_CAT", "ST_CD", "ST_NM", "SSN", "NAT_MODEL",
               "FLR", "FY_MONTH", "FY_YEAR"}


# ── month wording for the DISPLAY LABELS ──────────────────────────────────────
# DISPLAY LABELS ONLY. Nothing below renames a physical column: the Snowflake table
# ST_FLR_MAJ_CAT_AUTO_GANDOLA_MO and every column in it keep their D-Weekly names
# (the engine, the SAVED snapshot and the KPI procedure are untouched). This map is applied
# as the LAST step of _report_spec — AFTER the gap/lean/plan view selection has already run
# against the ORIGINAL labels — so _GAP_KEY_LABELS / _GAP_LABELS / _HIDE_LABELS membership,
# the column ORDER and the column COUNT are all unchanged by it. The label becomes both the
# grid header and the SQL alias (_report_sql does `<expr> AS "<label>"`), so header and
# emitted column name always agree, in the grid, /report-export(-part), the xlsx part export,
# the COPY unload and the Saved reads alike.
#
# WHY each rename is correct at MONTH grain (verified against the monthly KPI procedure —
# please do NOT "fix" these back to week wording):
#   * LW4_*  reads KPI tag `L30D`, whose window is MONTH_END - 29 days. That is a rolling
#            LAST-30-DAYS window, not "last 4 weeks" → prefix LW4_ becomes L30D_.
#   * STW_*  reads `SSN_AVG_LAST_MONTH`: season start → end of the PREVIOUS month. It is a
#            season-to-last-MONTH average, not "season till week" → prefix STW_ becomes SSN_LM_.
#   * SALE_QTY_WEEK_TOTAL is BGT_SALE_QTY, which at this grain is a per-DAY rate × days-in-month
#            (28 / 35), i.e. a MONTH total → WEEK_TOTAL becomes MONTH_TOTAL (capped + W/O CAP).
#   * the "LYSP SSN AVG WK …" / "MIN LYSP WK AVG …" labels read the monthly tag `LYSP_SSN`,
#            so their per-period average is a MONTHLY average → WK becomes MTH (and the
#            redundant WK drops out of the MIN LYSP label).
# DELIBERATELY NOT RENAMED:
#   * LW_*   genuinely IS a 7-day window even at month grain (LW_START = LW_END - 6) — week
#            wording is accurate there.
#   * LYSP_WK_*  has no monthly KPI tag, so that family is always 0 here. The columns are kept
#            (in-slot, so no template column shifts) but NOT relabelled — month wording would
#            advertise monthly data that does not exist. The REAL last-year-same-period MONTH
#            figures live in the LYSP_MONTH_* family, which is emitted alongside it (see the
#            fam() list in _report_spec) and already reads as month wording.
#   * "ST YTD … AVG WK …" / "ST YTD MAJ-CAT WK AVG …"  same story: no YTD accumulator at month
#            grain, so they are always 0 and must not claim to be month figures.
#   * FY_MONTH / MONTH_STRT / MONTH_END are already month-correct.
#
# Exact-string renames (matched on the RAW label, i.e. before {LY}/{CY} substitution, so the
# generated FY suffix keeps being generated).
_MONTH_LABEL_RENAMES = {
    "SALE_QTY_WEEK_TOTAL":               "SALE_QTY_MONTH_TOTAL",
    "SALE_QTY_WEEK_TOTAL W/O CAP":       "SALE_QTY_MONTH_TOTAL W/O CAP",
    "LYSP SSN AVG WK SALE-Q ({LY})":     "LYSP SSN AVG MTH SALE-Q ({LY})",
    "LYSP SSN AVG WK SALE-V ({LY})":     "LYSP SSN AVG MTH SALE-V ({LY})",
    "LYSP SSN AVG WK GM-V ({LY})":       "LYSP SSN AVG MTH GM-V ({LY})",
    "LYSP AVG WK GM% ({LY})":            "LYSP AVG MTH GM% ({LY})",
    "REV LYSP AVG WK SALE-Q ({LY})":     "REV LYSP AVG MTH SALE-Q ({LY})",
    "MIN LYSP WK AVG SALE-Q (80%)":      "MIN LYSP AVG SALE-Q (80%)",
}
# Prefix renames, applied to EVERY member of the family (13 columns each) with the suffix
# preserved — so LW4_AVG_STK_Q → L30D_AVG_STK_Q, LW4_STK_BASE_FIX → L30D_STK_BASE_FIX,
# LW4_REVISED_FIX → L30D_REVISED_FIX, STW_F_ST_FIX → SSN_LM_F_ST_FIX, etc. Ordered list, first
# match wins. "LW4_"/"STW_" can never collide with the untouched "LW_"/"LYSP_WK_" families.
_MONTH_LABEL_PREFIXES = [
    ("LW4_", "L30D_"),
    ("STW_", "SSN_LM_"),
]


def _month_label(lbl: str) -> str:
    """Week wording → month wording for ONE display label (see the block above). Anything not
    covered by the two maps is returned untouched."""
    if lbl in _MONTH_LABEL_RENAMES:
        return _MONTH_LABEL_RENAMES[lbl]
    for old, new in _MONTH_LABEL_PREFIXES:
        if lbl.startswith(old):
            return new + lbl[len(old):]
    return lbl


# ── small helpers ─────────────────────────────────────────────────────────────
def _new_session_id() -> str:
    return "sfm_" + uuid.uuid4().hex[:20]


def _long_to_short_fy(fy: str) -> str:
    """'2026-2027' → '2026-27' (the form the calendar / budget masters store)."""
    s = str(fy or "")
    m = re.match(r"^(\d{4})-\d{2}(\d{2})$", s)
    return f"{m.group(1)}-{m.group(2)}" if m else s


def _month_arg(v, what="month"):
    """Validate ONE fiscal month. Every month value reaches SQL as an inlined literal, so an
    unknown string is rejected here rather than quoted-and-hoped-for."""
    m = str(v or "").strip().upper()
    if m not in _MONTH_IX:
        raise HTTPException(400, f"bad {what} '{v}' — expected one of {', '.join(FY_MONTHS)}")
    return m


def _months_arg(vals):
    """Validate a LIST of fiscal months → deduped, in fiscal order. Empty in → empty out."""
    out = {_month_arg(v) for v in (vals or []) if str(v).strip() != ""}
    return sorted(out, key=lambda m: _MONTH_IX[m])


def _month_inlist(months):
    return ",".join("'" + m + "'" for m in months)


def _month_order(alias="A."):
    """FISCAL month ordering expression. Alphabetical month names (APR, AUG, DEC, …) would be
    meaningless, so every ORDER BY sorts on this DECODE instead (idiom from sf_month.py)."""
    branches = ",".join(f"'{m}',{i + 1}" for i, m in enumerate(FY_MONTHS))
    return f"DECODE({alias}FY_MONTH,{branches},99)"


def _month_clause(months, alias="A."):
    ms = _months_arg(months)
    return f" AND {alias}FY_MONTH IN ({_month_inlist(ms)})" if ms else ""


def _saved_latest_src(fy, months, src_where=""):
    """LATEST snapshot row per (FY_YEAR,FY_MONTH,ST_CD,MAJ_CAT) from SAVED (Snowflake QUALIFY)."""
    fyq = str(fy).replace("\\", "\\\\").replace("'", "''")
    ms = _months_arg(months)
    ml = _month_inlist(ms) if ms else "NULL"
    inner = f" AND ({src_where})" if src_where else ""
    return (f"(SELECT * FROM {SAVED} WHERE FY_YEAR='{fyq}' AND FY_MONTH IN ({ml}){inner} "
            f"QUALIFY ROW_NUMBER() OVER (PARTITION BY FY_YEAR,FY_MONTH,ST_CD,MAJ_CAT "
            f"ORDER BY SAVED_AT DESC, SESSION_ID DESC)=1)")


# ── curated report spec (Snowflake dialect) ───────────────────────────────────
def _report_spec(conn, fy, months, rdcs=None, filters=None, src_table=None, session_id=None,
                 latest_saved=False, view=None, src_where="", for_export=False):
    src = src_table or (SAVED if latest_saved else TARGET)
    months = _months_arg(months)
    has_cal = _obj_exists(conn, CAL_TBL)
    if has_cal:
        # MONTH_STRT / MONTH_END = the outer bounds of the month's WEEKS. Two levels of
        # aggregation: week → (month name, week start/end), then month → min/max. A week
        # belongs to the month it STARTS in — the same mapping the D-Report Month filter and
        # /sf-month-plan use, so a week straddling a boundary is never split.
        cal = (f"LEFT JOIN (SELECT FY, MONTH_NM, MIN(WK_STRT) AS MONTH_STRT, MAX(WK_END) AS MONTH_END "
               f"FROM (SELECT FY, FY_FY_WK, UPPER(LEFT(MONTHNAME(MIN(FY_WK_ST_DT)),3)) AS MONTH_NM, "
               f"MIN(FY_WK_ST_DT) AS WK_STRT, MAX(FY_WK_END_DT) AS WK_END "
               f"FROM {CAL_TBL} GROUP BY FY, FY_FY_WK) W GROUP BY FY, MONTH_NM) B "
               "ON B.MONTH_NM=A.FY_MONTH AND B.FY=CONCAT(LEFT(A.FY_YEAR,4),'-',RIGHT(A.FY_YEAR,2))")
        m_strt, m_end = "B.MONTH_STRT", "B.MONTH_END"
    else:
        cal, m_strt, m_end = "", "CAST(NULL AS DATE)", "CAST(NULL AS DATE)"

    has_m = _obj_exists(conn, PFX + "ST_MASTER")
    m_join = f"LEFT JOIN {M_TBL} M ON A.ST_CD=M.ST_CD" if has_m else ""
    rdc_cd = "M.RDC_CD" if has_m else "CAST(NULL AS VARCHAR(50))"
    rdc_nm = "M.RDC_NM" if has_m else "CAST(NULL AS VARCHAR(100))"
    cluster = "M.CLUSTER" if has_m else "CAST(NULL AS VARCHAR(50))"
    ref_st = "M.REF_ST_CD" if has_m else "CAST(NULL AS VARCHAR(50))"
    status = "M.STATUS" if has_m else "CAST(NULL AS VARCHAR(50))"
    # Book-fold status + category + densities + FINAL_DENSITY are STORED in the snapshot
    # (computed & frozen at run time by the engine; FINAL_DENSITY is the density that drove
    # DISPLAY_STK). Read them straight from A — no PRODUCT_MASTER / ST_MASTER join needed.
    bk_fld = "A.BK_FLD_STATUS"
    bfc = "A.BOOK_FOLD_CAT"
    bfd = "A.BOOK_FOLD_DENSITY"
    nrmd = "A.NRML_DENSITY"
    final_density = "A.FINAL_DENSITY"
    # Derived display columns (Excel-formula ports; from stored SEG/DIV/SUB_DIV).
    _gm = "CASE WHEN A.DIV='LS' THEN A.DIV ELSE A.SEG END"
    rev_div = f"CASE WHEN A.SEG='GM' THEN ({_gm}) ELSE A.DIV END"
    rev_sub_div = f"CASE WHEN A.SEG='GM' THEN ({_gm}) ELSE A.SUB_DIV END"

    _fy_l = str(fy)
    _fy_s = _long_to_short_fy(_fy_l)
    _fy_in = f"'{_fy_l}','{_fy_s}'"

    # ── budgets: LONG month tables, so a plain LEFT JOIN on (store, maj-cat, FY, month)
    # replaces D-Weekly's 53-branch `CASE A.FY_WEEK WHEN n THEN SB.WK_n_QTY` pick. Same
    # padded-key hardening (TRIM on every master-side key) and the same NVL(...,0) wrapper,
    # so a store with no budget row reads 0 rather than NULL. Labels are unchanged.
    if _obj_exists(conn, MSB_TBL):
        sb_join = (f"LEFT JOIN {MSB_TBL} SB ON TRIM(SB.ST_CD)=A.ST_CD AND TRIM(SB.MAJ_CAT)=A.MAJ_CAT "
                   f"AND TRIM(SB.FY) IN ({_fy_in}) AND UPPER(TRIM(SB.FY_MONTH))=A.FY_MONTH")
        bgt_sale_q, bgt_sale_v = "NVL(SB.QTY,0)", 'NVL(SB."VALUE",0)'
    else:
        sb_join, bgt_sale_q, bgt_sale_v = "", "0", "0"
    if _obj_exists(conn, MDB_TBL):
        db_join = (f"LEFT JOIN {MDB_TBL} DB ON TRIM(DB.ST_CD)=A.ST_CD AND TRIM(DB.MAJ_CAT)=A.MAJ_CAT "
                   f"AND TRIM(DB.FY) IN ({_fy_in}) AND UPPER(TRIM(DB.FY_MONTH))=A.FY_MONTH")
        bgt_fix, bgt_disp_q = "NVL(DB.BGT_FIX,0)", "NVL(DB.BGT_DISP_Q,0)"
    else:
        db_join, bgt_fix, bgt_disp_q = "", "0", "0"

    # ── SPACE PLAN ref (MSSQL DEMANDFORCASTING -> Snowflake, db-script 116) ──────────────────
    # Two columns the planners read off the saved Space Plan, joined onto the monthly plan by
    # STORE x MAJ-CAT: "FINAL FIX WITH INC (PUR)" and "INITIAL DISP-Q". The values come from the
    # LATEST save for that PLAN_MONTH ('AUG-26'), staged into SPACE_PLAN_REF by
    # space_plan_ref_sync — a cross-database join is impossible in one statement, and joining here
    # rather than post-processing a CSV is what gives every surface the columns at once (grid,
    # Export CSV, Download All (Raw), STOCK template, Dump Scheduler).
    # PLAN_MONTH is rebuilt from the plan's own period: 'AUG' + FY 2026-2027 -> 'AUG-26', while
    # JAN/FEB/MAR take the FY's SECOND year -> 'JAN-27'. Verified unique on (PLAN_MONTH, ST_CD,
    # MAJ_CAT), so this cannot fan the plan out; a store-cat on two floors repeats the value.
    # Un-synced month -> no match -> NVL(...,0), never a wrong number.
    _pm_expr = ("A.FY_MONTH || '-' || CASE WHEN A.FY_MONTH IN ('JAN','FEB','MAR') "
                "THEN RIGHT(A.FY_YEAR,2) ELSE SUBSTR(A.FY_YEAR,3,2) END")
    if _obj_exists(conn, SP_REF_TBL):
        sp_join = (f"LEFT JOIN {SP_REF_TBL} SP ON TRIM(SP.ST_CD)=A.ST_CD "
                   f"AND TRIM(SP.MAJ_CAT)=A.MAJ_CAT AND UPPER(TRIM(SP.PLAN_MONTH))={_pm_expr}")
        sp_final_fix_pur = "NVL(SP.FINAL_FIX_WITH_INC_PUR,0)"
        sp_initial_disp_q = "NVL(SP.INITIAL_DISP_Q,0)"
    else:
        sp_join, sp_final_fix_pur, sp_initial_disp_q = "", "0", "0"

    CY, LY = _fy_year_labels(fy)

    def z(c): return f"NVL(A.{c},0)"
    def p(c): return f"A.{c}"
    # Guarded numeric col — falls back to 0 when the (newly-added) column isn't on `src` yet
    # (e.g. viewing an old snapshot before the post-deploy Plan run ALTER-ed the table). This
    # is also what keeps the YTD-growth block harmless at month grain: absent → 0, in-slot.
    _src_cols = _table_cols(conn, src)
    def zc(c): return f"NVL(A.{c},0)" if c.upper() in _src_cols else "0"
    # Guarded TEXT col — same idea as zc() but with a string default, so NVL doesn't mix a
    # VARCHAR column with a numeric fallback (which Snowflake would refuse to coerce).
    def zct(c, d): return f"NVL(A.{c},'{d}')" if c.upper() in _src_cols else f"'{d}'"

    def fam(P, RP, revlbl, full=False, guarded=False):
        # guarded=True uses zc() instead of z() for every member, so a family whose columns are
        # NEWER than the snapshot being read (an old SAVED session, or TARGET before the next run
        # ALTERs it) reports 0 in-slot instead of failing the whole SELECT on an unknown column.
        # Used by L6M; the six older families are on every snapshot that exists.
        g = zc if guarded else z
        rows = [(g(f"{P}_AVG_STK_Q"), f"{RP}_AVG_STK_Q")]
        if full:
            rows += [(g(f"{P}_AVG_STK_V"), f"{RP}_AVG_STK_V"), (g(f"{P}_AVG_SALE_Q"), f"{RP}_AVG_SALE_Q")]
        rows += [(g(f"{P}_AVG_SALE_V"), f"{RP}_AVG_SALE_V"),
                 (g(f"{P}_AVG_GM_V"), f"{RP}_AVG_GM_V"), (g(f"{P}_GM_PCT"), f"{RP}_GM_PCT"),
                 (g(f"{P}_STK_BASE_FIX"), f"{RP}_STK_BASE_FIX"), (g(f"{P}_STR"), f"{RP}_STR"),
                 (g(f"{P}_ST_MAJ_CAT_GP_PSF"), f"{RP}_ST_MAJ_CAT_GP_PSF"),
                 (g(f"{P}_ST_FLR_GP_PSF"), f"{RP}_ST_FLR_GP_PSF"),
                 (g(f"{P}_ST_FLR_ACH_PCT"), f"{RP}_ST_FLR_ACH_PCT"),
                 (g(f"{P}_F_ST_FIX"), revlbl),
                 (g(f"{P}_AUTO_CONTRIBUTION_FIX"), f"{RP}_AUTO_CONTRIBUTION_FIX")]
        return rows

    _ffr = "NVL(A.FINAL_FIX_ROUNDOFF,0)"
    def _gap_fix(other): return f"CASE WHEN {_ffr}>0 THEN NVL(A.FINAL_FIX_ROUNDOFF - ({other}),0) ELSE 0 END"
    def _gap_pct(other): return f"CASE WHEN {_ffr}>0 THEN NVL(A.FINAL_FIX_ROUNDOFF/NULLIF(({other}),0) - 1,0) ELSE 0 END"
    def _gap_rem(pct): return f"CASE WHEN ({pct}) < -0.3 OR ({pct}) > 0.3 THEN 'GAP REVIEW' ELSE '' END"
    _model_pct, _bgt_pct, _lysp_pct = _gap_pct("A.FINAL_ST_MODEL_FIX"), _gap_pct(bgt_fix), _gap_pct("A.LY_SSN_F_ST_FIX")

    spec = [
        # ── the ONLY genuine period change: FY_WEEK/WK_STRT/WK_END → FY_MONTH/MONTH_STRT/MONTH_END
        (p("FY_YEAR"), "FY_YEAR"), (p("FY_MONTH"), "FY_MONTH"),
        (m_strt, "MONTH_STRT"), (m_end, "MONTH_END"),
        (p("ST_CD"), "ST_CD"), (p("ST_NM"), "ST_NM"),
        (cluster, "CLUSTER"), (rdc_cd, "RDC_CD"), (rdc_nm, "RDC_NM"),
        (ref_st, "REF_ST_CD"), (status, "STATUS"),
        ("NVL(A.FLR,'NA')", "FLR"),
        # REV-FLR — placeholder, always '0' (revises FLR the way REV-DIV revises DIV; no logic
        # yet). Same VARCHAR type as FLR itself, so it is a text '0', not a number.
        (zct("REV_FLR", "0"), "REV-FLR"),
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
        # ST-SEG GND FIX = SUM(DISTINCT ST-DIV FIX) per store × SEG (the store's gandola total).
        # D-MONTHLY only — it is what GM MODEL bands on here, so it sits right before it.
        (zc("ST_SEG_GND_FIX"), "ST-SEG GND FIX"),
        (zc("GM_MODEL"), "GM MODEL"),
        # REV-DIV RANKING — the maj-cat's merchandising rank within its REV-DIV
        # (MAJ_CAT_DIV_WISE_GM_RANKING_MASTER). GM-segment only: REV-DIV 'GM' or 'LS' shows the
        # rank, every apparel row shows 'NA'. zct (not zc) because it is a TEXT column — 'NA' is a
        # real value, and defaulting it to 0 would read as the top rank instead of "not ranked".
        (zct("REV_DIV_RANKING", "NA"), "REV-DIV RANKING"),
        # REV ST FIX — the ST-DIV FIX pot handed out in REV-DIV RANKING order, each maj-cat
        # taking its GM MODEL in full or nothing (see the recursive `alloc` CTE in
        # auto_gandola_fast). Numeric, so zc() not zct(): an apparel row is 0, not 'NA'.
        (zc("REV_ST_FIX"), "REV ST FIX"),
        (z("INT_FIX_1"), "INT FIX-1"), (z("MIN_FIX_DIM"), "MIN FIX"),
        (zc("MIN_FLR_DIV_FIX"), "MIN FLR-DIV FIX"), (zc("REM_FLR_DIV_FIX"), "REM FLR-DIV FIX"),
        (zc("REM_FIX"), "REM FIX"), (zc("INT_FIX_2"), "INT FIX-2"), (zc("INT_FIX_3"), "INT FIX-3"),
        (z("INI_ST_MODEL_FIX"), "INI_ST_MODEL_FIX"), (z("ST_MODEL_WITH_ROUNDOFF"), "ST_MODEL_WITH_ROUNDOFF"),
        (z("FINAL_ST_MODEL_FIX"), "FINAL_ST_MODEL_FIX"),
        # NATIONAL REV MODEL = the maj-cat's uploaded national contribution share
        # (MAJ_CAT_REV_NAT_CONT_MASTER); REV NAT FIX = that share × the row's ST-DIV FIX pot.
        # D-MONTHLY only, placed immediately after FINAL_ST_MODEL_FIX on request.
        (zc("NATIONAL_REV_MODEL"), "NATIONAL REV MODEL"),
        (zc("REV_NAT_FIX"), "REV NAT FIX"),
        # REV NAT FIX ROUNDOFF = REV NAT FIX through ST_MODEL_WITH_ROUNDOFF's banded rounding
        # ladder, so the curve's figure reads as a stockable fixture count. D-MONTHLY only.
        (zc("REV_NAT_FIX_ROUNDOFF"), "REV NAT FIX ROUNDOFF"),
        # MODEL STK QTY = REV NAT FIX ROUNDOFF × FINAL DENSITY (DISPLAY_STK's formula on the model's
        # fixture count instead of the allocated one — both sides band-round first, so this column
        # ÷ DENSITY ties back to the ROUNDOFF above it). Was the RAW fix until 2026-08-11.
        # D-MONTHLY only.
        (zc("MODEL_STK_QTY"), "MODEL STK QTY"),
        (zc("ST_FLR_BALANCE"), "ST-FLR BALANCE"),
        *fam("LW", "LW", "LW_REVISED_FIX", full=True),
        *fam("LW4", "LW4", "LW4_REVISED_FIX", full=True),
        *fam("STW", "STW", "STW_F_ST_FIX", full=True),
        *fam("LY_SSN", "LYSP_SSN", "LYSP_SSN_REVISED_FIX", full=True),
        # MONTH-ONLY family. `LYSP_MONTH` is one of the five tags the monthly KPI proc actually
        # emits, so these 13 columns carry real data at this grain — unlike LYSP_WK below, which
        # has no monthly tag and is all zeros. D-Weekly never showed LYSP_MONTH (the client's
        # 175-col layout has LYSP_WK in that slot), so the family is ADDED here rather than
        # swapped in: LYSP_WK keeps its slot for column parity and LYSP_MONTH sits beside it,
        # matching the three month roll-ups' _FAMS order in sf_flr_rollup_month.py.
        *fam("LYSP_MONTH", "LYSP_MONTH", "LYSP_MONTH_REVISED_FIX", full=True),
        *fam("LYSP_WK", "LYSP_WK", "LYSP_WK_REVISED_FIX", full=True),
        # MONTH-ONLY family, added last so no existing column changes position. Reads the KPI tag
        # `L6M` — the average over the six FULLY COMPLETED months ending at the previous month end
        # (db-scripts/117). Labels are already month-worded, so _month_label leaves them alone.
        # guarded: these 13 columns only exist on snapshots written after the deploy.
        *fam("L6M", "L6M", "L6M_REVISED_FIX", full=True, guarded=True),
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
        # Spec labels stay in D-Weekly wording here (they are the keys _HIDE_LABELS/_GAP_LABELS
        # are written against); _month_label rewrites them to month wording on the way out —
        # SALE_QTY_WEEK_TOTAL → SALE_QTY_MONTH_TOTAL, LYSP "AVG WK" → "AVG MTH".
        (z("BGT_SALE_QTY_WO_CAP"), "SALE_QTY_WEEK_TOTAL W/O CAP"), (z("SALE_QTY_PD_WO_CAP"), "SALE_QTY_PD W/O CAP"),
        (p("BGT_SALE_QTY"), "SALE_QTY_WEEK_TOTAL"), (p("SALE_QTY_PD"), "SALE_QTY_PD"),
        (z("LYSP_SSN_AVG_WK_SALE_Q"), "LYSP SSN AVG WK SALE-Q ({LY})"),
        (z("LYSP_SSN_AVG_WK_SALE_V"), "LYSP SSN AVG WK SALE-V ({LY})"),
        (z("LYSP_SSN_AVG_WK_GM_V"), "LYSP SSN AVG WK GM-V ({LY})"),
        (z("LYSP_SSN_AVG_WK_GM_PCT"), "LYSP AVG WK GM% ({LY})"),
        (z("REV_LYSP_AVG_WK_SALE_Q"), "REV LYSP AVG WK SALE-Q ({LY})"),
        # ── YTD-growth block: computed by the WEEKLY engine only. The monthly KPI proc has no
        # YTD accumulator (tags: LW / L30D / SSN_AVG_LAST_MONTH / LYSP_MONTH / LYSP_SSN), so
        # every column below resolves to 0 here. Kept in-slot so the 175-col layout holds.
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
        # ── SPACE PLAN (MSSQL DEMANDFORCASTING, staged — see the sp_join comment above) ──
        # Appended LAST on purpose: the formatted templates map their sheet columns by header, so
        # adding these at the end cannot shift any existing column's position. Labels are the
        # source column names verbatim, which is what the planners match on.
        (sp_final_fix_pur, "FINAL FIX WITH INC (PUR)"),
        (sp_initial_disp_q, "INITIAL DISP-Q"),
        # ── TD / QTR-TD: RAW KPI references, MONTH grain only (db-script 123) ──────────────
        # TD     = today - 1 (a single day). QTR_TD = the FISCAL quarter (APR-JUN / JUL-SEP /
        # OCT-DEC / JAN-MAR) from its first day through today - 1 — "July till date" on
        # 13-Aug-2026. Both windows are clamped per month like L30D, so a COMPLETED month keeps
        # its own last day / quarter-to-month-end.
        # DELIBERATELY RAW: six columns each, straight off the KPI table, and NOT a family —
        # no STK_BASE_FIX / GP_PSF / ACH% / REVISED_FIX / STR / AUTO_CONTRIBUTION, no seat in the
        # MAX_FIX or REF_REMARKS GREATEST (see auto_gandola_fast._MONTH_RAW_FAMS). Appended after
        # every existing column — including the SPACE PLAN pair above — so no template column can
        # shift, and zc()-guarded so a snapshot written before the deploy reads 0 in-slot rather
        # than failing the whole SELECT.
        (zc("TD_AVG_STK_Q"), "TD_AVG_STK_Q"), (zc("TD_AVG_STK_V"), "TD_AVG_STK_V"),
        (zc("TD_AVG_SALE_Q"), "TD_AVG_SALE_Q"), (zc("TD_AVG_SALE_V"), "TD_AVG_SALE_V"),
        (zc("TD_AVG_GM_V"), "TD_AVG_GM_V"), (zc("TD_GM_PCT"), "TD_GM_PCT"),
        (zc("QTR_TD_AVG_STK_Q"), "QTR_TD_AVG_STK_Q"), (zc("QTR_TD_AVG_STK_V"), "QTR_TD_AVG_STK_V"),
        (zc("QTR_TD_AVG_SALE_Q"), "QTR_TD_AVG_SALE_Q"), (zc("QTR_TD_AVG_SALE_V"), "QTR_TD_AVG_SALE_V"),
        (zc("QTR_TD_AVG_GM_V"), "QTR_TD_AVG_GM_V"), (zc("QTR_TD_GM_PCT"), "QTR_TD_GM_PCT"),
        # The 4 EXPORT-ONLY families (db-script 265): MTD and TD split by storage location.
        # Generated from _EXPORT_ONLY_RAW rather than written out 24 times, so the label list and
        # the engine's _MONTH_RAW_FAMS cannot drift apart. zc() means each one reads 0 until the
        # next D-Monthly run ALTERs the columns onto the snapshot, instead of failing the SELECT.
        *[(zc(c), c) for c in _EXPORT_ONLY_RAW_COLS],
        # The 117 TOTAL / day-count columns (db-scripts/275) — LAST of all, export-only, and
        # zc()-guarded so a snapshot written before the deploy reads 0 in-slot instead of failing
        # the whole SELECT. See _EXPORT_ONLY_TOT_COLS.
        *[(zc(c), c) for c in _EXPORT_ONLY_TOT_COLS],
    ]
    # EXPORT-ONLY columns are dropped unless this call is building an export. Applied BEFORE the
    # view filters so a gap/lean/plan view can never resurrect them. `for_export` is threaded from
    # the export entry points only; the on-screen grid (/result) leaves it False and therefore
    # never sees these 24 columns — which is the whole point of "show column only in export".
    if not for_export:
        spec = [c for c in spec if c[1] not in _EXPORT_ONLY_LABELS]
    # View selection happens on the RAW labels (still carrying {LY}/{CY}) because _HIDE_LABELS
    # is keyed that way; substitution is the last step.
    if view == "gap":
        keys = [c for lbl in _GAP_KEY_LABELS for c in spec if c[1] == lbl]
        spec = keys + [c for c in spec if c[1] in _GAP_LABELS]
    elif view == "lean":
        # Shared lean layout (_plan_routes._HIDE_LABELS) — the same trimmed column set the
        # hierarchy plans expose. Additive: D-Weekly's frontend never asks for it.
        spec = [c for c in spec if c[1] not in _HIDE_LABELS]
    elif view == "plan":
        spec = [c for c in spec if c[1] not in _GAP_LABELS]
    # THE one place display labels are finalised (every consumer — /result, /report-export,
    # /report-export-part, /report-export-xlsx-part, /report-unload, the Saved reads — goes
    # through _report_spec, and _report_sql turns each label into the SQL alias). Order is
    # load-bearing: _month_label runs on the RAW label so its keys can carry {LY}, and it runs
    # AFTER the view filtering above so no gap/hide membership check ever sees a renamed string.
    _sub = lambda s: s.replace("{LY}", LY).replace("{CY}", CY)
    columns = [(expr, _sub(_month_label(label))) for expr, label in spec]

    rdc_filter = (_rdc_clause(conn, rdcs) + build_grid_filter(filters, "A.")
                  + _cluster_clause(conn, (filters or {}).get("clusters"), "A."))
    if latest_saved and not session_id:
        frm = f"FROM {_saved_latest_src(fy, months, src_where=src_where)} A\n {cal}\n {sb_join}\n {db_join}\n {m_join}\n {sp_join}"
    else:
        frm = f"FROM {src} A\n {cal}\n {sb_join}\n {db_join}\n {m_join}\n {sp_join}"
    # An empty month list is legal on the session path (a whole saved session) — never inline
    # `IN ()`, which is a Snowflake syntax error.
    m_in = f" AND A.FY_MONTH IN ({_month_inlist(months)})" if months else ""
    if session_id:
        where = f"WHERE A.SESSION_ID='{_sid(session_id)}'{m_in} AND A.FY_YEAR='{fy}'{rdc_filter}"
    else:
        where = f"WHERE {m_in[5:] if m_in else '1=1'} AND A.FY_YEAR='{fy}'{rdc_filter}"
    return {"columns": columns, "rdc_cd": rdc_cd, "from": frm, "where": where,
            "order_tail": f"{_month_order('A.')}, A.ST_CD, A.MAJ_CAT"}


def _keep_columns(columns, keep):
    """Subset the curated (expr, label) list to `keep` — a list of DISPLAY LABELS chosen in the
    UI's export-column picker — preserving the spec order (never the caller's order, so the
    template/CSV column sequence stays predictable). An empty/None list, or one that matches
    nothing, returns the full set: a typo must never silently produce a column-less CSV."""
    if not keep:
        return columns
    want = {str(k).strip().upper() for k in keep if str(k).strip() != ""}
    if not want:
        return columns
    sel = [c for c in columns if str(c[1]).strip().upper() in want]
    return sel or columns


def _report_sql(conn, fy, months, rdcs=None, filters=None, top=None, extra_where="",
                src_table=None, session_id=None, offset=None, fetch=None, order_by=None,
                latest_saved=False, view=None, src_where="", order_rdc_first=False, no_order=False,
                cols_keep=None, for_export=False):
    s = _report_spec(conn, fy, months, rdcs, filters, src_table=src_table, session_id=session_id,
                     latest_saved=latest_saved, view=view, src_where=src_where,
                     for_export=for_export)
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
    tail = [t for t in (_month_order("A."), "A.ST_CD", "A.MAJ_CAT") if t != lead]
    return ", ".join([lead] + tail)


# ══════════════════════════════════════════════════════════════════════════════
# params
# ══════════════════════════════════════════════════════════════════════════════
# /params used to pay for the whole DDL sweep on every page load. MEASURED 2026-08-20 on this
# machine: get_sf_connection 1.57s, ensure_tables **12.27s**, and all TWELVE dropdown queries
# together 1.43s — the FY list itself is 0.13s. So ~85% of a 14-second page load was
# CREATE TABLE IF NOT EXISTS / ALTER statements re-run to answer a read-only question.
#
# The DDL is idempotent and only ever has anything to do after a code deploy adds a column — and a
# deploy restarts the process. So once per PROCESS is exactly the right frequency: the first
# /params after a restart still creates/alters everything, every later one skips it. Nothing is
# weakened, because every WRITE path (/run, /run-all, /run-batch, /rebuild-all, the export
# snapshot) calls ensure_tables itself and is deliberately left alone — that is where the
# guarantee actually matters.
_PARAMS_DDL_DONE = False


@router.get("/params")
def sf_params():
    """Same payload as /sf-gandola/params, with `months` where D-Weekly returns `weeks`.
    FY list + month availability come from the MONTH-grain floor master (the month twin of
    WEEK_WISE_ST_FLOOR_MASTER)."""
    global _PARAMS_DDL_DONE
    conn = get_sf_connection()
    if not _PARAMS_DDL_DONE:
        ensure_tables(conn)
        _PARAMS_DDL_DONE = True
    cur = conn.cursor()
    fys = months = periods = states = statuses = clusters = categories = segments = divisions = subdivs = []
    bk_flds = []
    rdcs, stores = [], []

    def _distinct(sql):
        try:
            cur.execute(sql)
            return [r[0] for r in cur.fetchall() if r[0] not in (None, "")]
        except Exception:
            return []
    try:
        # FY and MONTH come from the DATE DIMENSION, not from the month floor master.
        #
        # They used to read MONTH_WISE_ST_FLOOR_MASTER, which is DERIVED (built from the week
        # floor master by a MODE vote through the calendar). That made "which years can I plan?"
        # answered by "when did someone last press Build from weeks": the picker showed ONE fy
        # while the week master held two, and 9 of 12 months for the FY it did show. A filter's
        # domain has to come from the dimension that defines it.
        #
        # DIM_CALENDAR is the right source on every count: store-less and 1,095 rows (against
        # 263,853 in the floor master, or 550,932 in the store x day calendar) so this is a
        # metadata-scale scan on every page load; it carries all 12 months for every FY; and its
        # FY_YEAR is ALREADY the long '2026-2027' form the UI renders, which is why
        # _short_to_long_fy() is gone from here — one less FY-format conversion to get wrong.
        #
        # TRADE-OFF, deliberately taken: the dimension can offer an FY/month with no floor rows,
        # which computes to zeros. That is better than the alternative it replaces — silently
        # HIDING the year, which is what sent someone hunting for the missing FY. Availability
        # belongs in a warning, not in the absence of an option.
        fys = _distinct(
            f"SELECT DISTINCT TRIM(FY_YEAR) FROM {CAL_DIM} "
            "WHERE FY_YEAR IS NOT NULL AND TRIM(FY_YEAR) <> '' ORDER BY 1 DESC")
        # FY_MONTHS is already in fiscal order (APR…MAR); intersecting keeps that order rather
        # than the calendar's. Every FY in the dimension carries all 12, so this is FY-independent
        # and the payload stays one flat list.
        avail = {str(m).strip().upper() for m in _distinct(
            f"SELECT DISTINCT UPPER(LEFT(MONTH_NAME, 3)) FROM {CAL_DIM} WHERE MONTH_NAME IS NOT NULL")}
        months = [m for m in FY_MONTHS if m in avail] or list(FY_MONTHS)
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
    finally:
        conn.close()
    return {"fys": fys, "months": months, "periods": periods,
            "month_period": MONTH_PERIOD, "rdcs": rdcs, "states": states, "statuses": statuses,
            "categories": categories, "segments": segments, "divisions": divisions,
            "subDivisions": subdivs, "bkFldStatuses": bk_flds, "stores": stores, "clusters": clusters}


# ══════════════════════════════════════════════════════════════════════════════
# save-log helpers
# ══════════════════════════════════════════════════════════════════════════════
def _log_period_col(conn):
    """The SAVE_LOG period column. D-Weekly names it WEEKS; the D-Monthly table may name it
    MONTHS. Detected instead of assumed so either DDL works, and always ALIASED back to WEEKS
    on read so the shared Saved-log grid keeps rendering."""
    return "MONTHS" if "MONTHS" in _table_cols(conn, SAVE_LOG) else "WEEKS"


def _write_save_log(conn, session_id, fy, months, row_count, duration_ms, saved_by,
                    gen_start=None, run_kind="run", status="done", filter_json="{}"):
    months_csv = ",".join(_months_arg(months))
    gs = _q(gen_start.isoformat(sep=" ")) if isinstance(gen_start, datetime) else "NULL"
    pcol = _log_period_col(conn)
    cur = conn.cursor()
    cur.execute(
        f"INSERT INTO {SAVE_LOG} (SESSION_ID, FY, {pcol}, FILTER_JSON, ROW_COUNT, DURATION_MS, "
        f"SAVED_BY, SAVED_AT, GEN_START, GEN_END, RUN_KIND, STATUS) VALUES "
        f"({_q(session_id)}, {_q(fy)}, {_q(months_csv)}, {_q(filter_json or '{}')}, "
        f"{int(row_count or 0)}, {int(duration_ms or 0)}, {_q(saved_by or 'system')}, "
        f"CURRENT_TIMESTAMP(), {gs}, CURRENT_TIMESTAMP(), {_q(run_kind)}, {_q(status)})")
    cur.close()


# ══════════════════════════════════════════════════════════════════════════════
# run / delete
# ══════════════════════════════════════════════════════════════════════════════
# RUNNER — which of the two equivalent execution paths computes the month. Both are generated
# from the SAME auto_gandola_fast statements (see run_month_python's header for the full
# comparison), so the numbers must not differ; only who sends the SQL does.
#   'python'    (default) ml-engine sends each statement itself — always the current code, one
#               QUERY_HISTORY row per step.
#   'procedure' CALL RUN — one round trip, survives an ml-engine restart, but runs
#               whatever was last deployed by ensure_procedures().
# Only ONE runner survives: the stored procedures were retired 2026-08-17 and the compute is
# Python end to end, reading and writing Snowflake TABLES only. 'procedure' is still ACCEPTED so a
# stale client, a saved preset or a bookmarked request does not start failing — it is silently
# served by the Python path, which produces the same numbers from the same generated statements.
# The `runner == "procedure"` branches below are consequently unreachable; they are left in place
# rather than surgically removed so the diff stays reviewable.
_RUNNERS = ("python", "procedure")


def _runner(v):
    r = str(v or "python").strip().lower()
    if r not in _RUNNERS:
        raise HTTPException(400, f"bad runner {v!r} — expected one of {', '.join(_RUNNERS)}")
    if r == "procedure":
        logger.info("[sfm] runner='procedure' requested — serving with the Python path "
                    "(stored procedures retired 2026-08-17)")
    return "python"


class RunReq(BaseModel):
    fy: str
    month: str
    period: str = "FEB-JUN"
    st_cd: Optional[str] = ""
    wk_cal: Optional[int] = None      # accepted for request-shape parity; MONTH_NO is derived
    days: Optional[int] = None        # optional override of the month's day count
    limit: int = 5000
    engine: str = "fast"
    runner: str = "python"            # 'python' | 'procedure' — see _RUNNERS
    filters: Optional[dict] = None
    saved_by: Optional[str] = None


@router.post("/run")
def sf_run(req: RunReq):
    """Compute one FY+month — either from Python (default) or by calling the native Snowflake
    stored procedure RUN — then read the grid back."""
    month = _month_arg(req.month)
    runner = _runner(req.runner)
    session_id = _new_session_id()
    conn = get_sf_connection()
    try:
        ensure_tables(conn)
        if runner == "procedure":     # only the CALL path needs the deployed proc to be current
            ensure_procedures(conn)
        try:
            assert_kpi_data(conn, req.fy, [month])
            # ALSO check the two DERIVED month masters. Without the month floor master every row
            # resolves FLR='NA' and the whole plan computes to zeros; without the month weightage the
            # reference selector picks nothing. Either way the run "succeeds" and writes a full
            # 259,740-row all-zero snapshot logged STATUS='done' — far worse than an error naming the
            # button that fixes it (Bulk Upload → Reference → Build from weeks).
            assert_month_inputs(conn, _long_to_short_fy(req.fy), [month])
        except ValueError as e:
            raise HTTPException(400, str(e))
        # Days in the fiscal month (28 or 35) — the per-day divisor for SALE_QTY_PD. Taken from
        # the calendar, not from the calendar-month length: a fiscal month is 4 or 5 whole weeks.
        try:
            days = int(req.days) if req.days else int(month_days(conn, _long_to_short_fy(req.fy), month))
        except Exception as e:
            raise HTTPException(400, f"cannot resolve day count for {req.fy} {month}: {e}")
        if days <= 0:
            raise HTTPException(400, f"no calendar weeks for {req.fy} {month} — day count is 0")
        cur = conn.cursor()
        try:
            # compute + snapshot(+log). Optional filters narrow the snapshot (whole month still
            # computes into TARGET, but only matching rows are saved under this session —
            # non-matching store×maj-cat keep their prior snapshot). Identical in both runners.
            filt = build_grid_filter(req.filters)
            if runner == "python":
                run_month_python(conn, req.fy, month, int(MONTH_TO_CAL[month]), days,
                                 saved_by=req.saved_by or "system", session_id=session_id,
                                 do_log=True, filter_sql=filt)
            else:
                cur.execute("CALL AUTO_GANDOLA_RUN_MO(%s,%s,%s,%s,%s,%s,TRUE,%s)",
                            (req.fy, month, int(MONTH_TO_CAL[month]), days,
                             req.saved_by or "system", session_id, filt))
                cur.fetchone()
        except HTTPException:
            raise
        except Exception as e:
            raise HTTPException(502, f"D-Monthly run ({runner}) failed: {e}")
        n = max(1, min(int(req.limit or 5000), 50000))
        cur.execute(_report_sql(conn, req.fy, [month], filters=req.filters, latest_saved=True, top=n))
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        total = cur.execute(f"SELECT COUNT(*) FROM {SAVED} WHERE SESSION_ID={_q(session_id)}").fetchone()[0]
        cur.close()
    finally:
        conn.close()
    return {"fy": req.fy, "month": month, "days": days, "columns": cols, "rows": rows,
            "total": total, "shown": len(rows), "session_id": session_id, "runner": runner}


class FyMonthReq(BaseModel):
    fy: str
    month: str


@router.post("/delete")
def sf_delete(req: FyMonthReq):
    month = _month_arg(req.month)
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        cur.execute(f"DELETE FROM {TARGET} WHERE FY_MONTH={_q(month)} AND FY_YEAR={_q(req.fy)}")
        deleted = cur.rowcount
    finally:
        conn.close()
    return {"ok": True, "deleted": deleted, "fy": req.fy, "month": month}


# ══════════════════════════════════════════════════════════════════════════════
# run-all / run-batch (threaded, snapshot each month)
# ══════════════════════════════════════════════════════════════════════════════
class RunAllReq(BaseModel):
    fy: str
    wk_cal: Optional[int] = None
    engine: str = "fast"
    runner: str = "python"            # 'python' | 'procedure' — see _RUNNERS
    concurrency: Optional[int] = None
    filters: Optional[dict] = None
    saved_by: Optional[str] = None


class RunBatchReq(BaseModel):
    fy: str
    months: list
    periods: Optional[dict] = None
    wk_cal: Optional[int] = None
    engine: str = "fast"
    runner: str = "python"            # 'python' | 'procedure' — see _RUNNERS
    concurrency: Optional[int] = None
    filters: Optional[dict] = None
    saved_by: Optional[str] = None


_DEFAULT_CONCURRENCY = int(os.getenv("SF_MONTHLY_CONCURRENCY", "3"))


def _run_one_month(job, lock, fy, month, period, filters, session_id, saved_by, runner="python",
                   tag=None):
    # Re-bind the QUERY_TAG inside this pool thread: ContextVars do not cross a
    # ThreadPoolExecutor boundary, so without this every fan-out month's Snowflake session
    # would land in the Cost Monitor as untagged.
    if tag:
        _sf_tag.bind({**tag, "ep": f"run-month:{month}"})
    with lock:
        # current_month is canonical; current_week mirrors it so the shared progress UI
        # (written against the D-Weekly job dict) still shows the running period.
        job["current_month"] = month
        job["current_week"] = month
    ok, snapped = False, 0
    for attempt in (1, 2):
        try:
            conn = get_sf_connection()
            try:
                cur = conn.cursor()
                # Same pre-flight as the single-month sf_run. A multi-month Execute / Run All used to
                # skip BOTH guards, so a missing KPI month or an unbuilt month master produced a
                # full all-zero snapshot per month with the aggregate log still saying 'done'. Raising
                # here marks only THIS month failed (job["errors"] carries the name) and leaves the
                # other months to succeed, which is the right granularity for a fan-out.
                assert_kpi_data(conn, fy, [month])
                assert_month_inputs(conn, _long_to_short_fy(fy), [month])
                days = int(month_days(conn, _long_to_short_fy(fy), month))
                if days <= 0:
                    raise ValueError(f"no calendar weeks for {fy} {month}")
                # compute + snapshot (no per-month log — aggregate log written once after).
                # Optional filters narrow the snapshot to matching rows (see sf_run). Each month
                # holds its OWN connection, so the python runner's session temp tables cannot
                # collide across the fan-out.
                filt = build_grid_filter(filters)
                if runner == "python":
                    run_month_python(conn, fy, month, int(MONTH_TO_CAL[month]), days,
                                     saved_by=saved_by or "system", session_id=session_id,
                                     do_log=False, filter_sql=filt)
                else:
                    cur.execute("CALL AUTO_GANDOLA_RUN_MO(%s,%s,%s,%s,%s,%s,FALSE,%s)",
                                (fy, month, int(MONTH_TO_CAL[month]), days,
                                 saved_by or "system", session_id, filt))
                    cur.fetchone()
                snapped = cur.execute(f"SELECT COUNT(*) FROM {SAVED} WHERE SESSION_ID={_q(session_id)} "
                                      f"AND FY_MONTH={_q(month)}").fetchone()[0]
                ok = True
            finally:
                conn.close()
            break
        except Exception as e:
            logger.error("[sf-monthly] job=%s month=%s attempt=%s failed: %s", job["job_id"], month, attempt, e)
    with lock:
        if ok:
            job["done"] += 1
            job["snap_rows"] = job.get("snap_rows", 0) + snapped
        else:
            job["failed"] += 1
            job["errors"].append(month)
    return ok


def _runall_worker(job_id, fy, months_periods, concurrency, filters, session_id, saved_by,
                   runner="python", tag=None):
    job = _RUNALL_JOBS[job_id]
    if tag:
        _sf_tag.bind(tag)                  # this is a bare Thread — context does not carry over
    lock = threading.Lock()
    _t0 = time.time(); _gen_start = datetime.now()
    try:
        cc = get_sf_connection()          # tables once before the fan-out (+ the proc, if it is the runner)
        try:
            ensure_tables(cc)
            if runner == "procedure":
                ensure_procedures(cc)
        finally:
            cc.close()
        with ThreadPoolExecutor(max_workers=max(1, min(int(concurrency or _DEFAULT_CONCURRENCY), 8))) as ex:
            list(ex.map(lambda mp: _run_one_month(job, lock, fy, mp[0], mp[1], filters, session_id,
                                                  saved_by, runner, tag),
                        months_periods))
        conn = get_sf_connection()
        try:
            _write_save_log(conn, session_id, fy, [m for m, _ in months_periods], job.get("snap_rows", 0),
                            int((time.time() - _t0) * 1000), saved_by, gen_start=_gen_start,
                            run_kind="run-all", status="done" if not job["failed"] else "partial")
        finally:
            conn.close()
        job["status"] = "done" if not job["failed"] else "partial"
    except Exception as e:
        job["status"] = "error"
        job["errors"].append(str(e))
    job["ended"] = True


def _start_runall(fy, months_periods, concurrency, filters, saved_by, kind, runner="python"):
    job_id = uuid.uuid4().hex[:16]
    session_id = _new_session_id()
    _RUNALL_JOBS[job_id] = {"job_id": job_id, "session_id": session_id, "status": "running",
                            "total": len(months_periods), "done": 0, "failed": 0, "errors": [],
                            "snap_rows": 0, "current_month": None, "current_week": None,
                            "ended": False, "kind": kind, "runner": runner}
    # Capture the request's tag now, on the request thread, and hand it to the worker.
    tag = {**(_sf_tag.current() or _sf_tag.for_module("d-monthly")), "ep": f"{kind}:{fy}"}
    t = threading.Thread(target=_runall_worker, args=(job_id, fy, months_periods, concurrency,
                                                      filters, session_id, saved_by, runner, tag),
                         daemon=True)
    t.start()
    return {"job_id": job_id, "session_id": session_id, "total": len(months_periods),
            "runner": runner}


@router.post("/run-all")
def sf_run_all(req: RunAllReq):
    """Every month the MONTH-grain floor master carries, in fiscal order (the twin of
    D-Weekly's "every week in WEEK_WISE_ST_FLOOR_MASTER")."""
    conn = get_sf_connection()
    ensure_tables(conn)
    try:
        cur = conn.cursor()
        cur.execute(f"SELECT DISTINCT UPPER(TRIM(FY_MONTH)) FROM {MFLR_TBL} WHERE FY_MONTH IS NOT NULL")
        avail = {str(r[0]).strip().upper() for r in cur.fetchall()}
    finally:
        conn.close()
    months = [m for m in FY_MONTHS if m in avail]
    if not months:
        raise HTTPException(400, f"no months found in {MFLR_TBL}")
    mp = [(m, MONTH_PERIOD.get(m, "FEB-JUN")) for m in months]
    return _start_runall(req.fy, mp, req.concurrency, req.filters, req.saved_by, "run-all",
                         _runner(req.runner))


@router.post("/run-batch")
def sf_run_batch(req: RunBatchReq):
    months = _months_arg(req.months)
    if not months:
        raise HTTPException(400, "no months supplied")
    per = req.periods or {}
    mp = [(m, per.get(m, MONTH_PERIOD.get(m, "FEB-JUN"))) for m in months]
    return _start_runall(req.fy, mp, req.concurrency, req.filters, req.saved_by, "run-batch",
                         _runner(req.runner))


# ═══════════════════════════════════════════════════════════════════════════════
# Rebuild All — one button for every DOWNSTREAM artefact of the D-Monthly plan
# ═══════════════════════════════════════════════════════════════════════════════
# The three Store Floor roll-ups and the eight Sub-Level plans all read
# ..._AUTO_GANDOLA_SAVED, and each is generated ONE MONTH AT A TIME into its own table. Keeping
# them current by hand is 3x12 + 8x12 = 132 clicks, and any month missed leaves a table that
# silently mixes algorithm versions. This runs the lot as ONE ordered background job.
#
# ORDER MATTERS and is fixed here so the dependency cannot be got wrong:
#     (optional) plan for all 12 months  ->  roll-ups  ->  sub-levels
# Regenerating a roll-up off a stale plan just propagates stale numbers, which is exactly the
# trap this endpoint exists to remove.
#
# `truncate` empties each target table ONCE before its first month, so columns added since the
# last full build cannot leave half the FY holding NULLs. Without it each month is still
# DELETEd+re-INSERTed individually (the generators do that anyway), so rows for months NOT in
# this FY survive.
_REBUILD_JOBS: dict = {}


def _rebuild_worker(job_id, fy, months, do_plan, truncate, saved_by, runner="python", tag=None):
    job = _REBUILD_JOBS[job_id]
    if tag:
        _sf_tag.bind(tag)                  # bare Thread — see _runall_worker
    try:
        from . import sf_flr_rollup_month as _roll
        from . import sf_sublevel_month as _sub
        from ..worker.auto_gandola_month_sf import get_sf_connection as _conn
        conn = _conn()
        try:
            # ── 1. the plan itself, every month under ONE session ──
            # procedure: RUN_ALL loops the 12 months inside Snowflake.
            # python:    the same loop here, sequentially (this job is already a background
            #            worker, and the roll-ups downstream are the slow part).
            if do_plan:
                job["phase"] = "plan"
                if runner == "python":
                    ensure_tables(conn)
                    sid = _new_session_id()
                    job["plan_session"] = sid
                    for m in months:
                        if job.get("cancel"):
                            job["status"] = "cancelled"
                            return
                        job["current"] = f"plan / {m}"
                        # A month that cannot run (no KPI rows, no calendar weeks) fails ALONE —
                        # the other months and the whole roll-up phase still go ahead.
                        try:
                            run_month_python(conn, fy, m, saved_by=saved_by, session_id=sid,
                                             do_log=False)
                        except Exception as e:
                            job["failed"] += 1
                            job["errors"].append(f"plan / {m}: {e}")
                    # one aggregate log row for the whole plan phase, as RUN_ALL writes
                    n = conn.cursor().execute(
                        f"SELECT COUNT(*) FROM {SAVED} WHERE SESSION_ID={_q(sid)}").fetchone()[0]
                    _write_save_log(conn, sid, fy, months, n, 0, saved_by, run_kind="run-all")
                else:
                    job["current"] = "RUN_ALL"
                    ensure_procedures(conn)
                    cur = conn.cursor()
                    cur.execute(f"CALL AUTO_GANDOLA_RUN_ALL_MO({_q(fy)}, {_q(saved_by)})")
                    job["plan_session"] = (cur.fetchone() or [None])[0]
                    cur.close()
                job["done"] += 1

            # ── 2. the three Store Floor roll-ups, month by month ──
            job["phase"] = "rollups"
            for name in ("router_seg", "router_revdiv", "router_revsubdiv"):
                store = getattr(vars(_roll)[name], "rollup_store")
                if truncate:
                    try:
                        c2 = conn.cursor()
                        c2.execute(f"TRUNCATE TABLE IF EXISTS {store.table}")
                        c2.close()
                        job["truncated"].append(store.table)
                    except Exception as e:            # a table that does not exist yet is fine
                        logger.info("[rebuild-all] truncate %s: %s", store.table, e)
                for m in months:
                    if job.get("cancel"):
                        job["status"] = "cancelled"
                        return
                    job["current"] = f"{name.replace('router_', '')} / {m}"
                    try:
                        r = store.generate_step(conn, fy, m, [m], None, saved_by)
                        job["rows"] += int(r.get("rows") or 0)
                    except Exception as e:
                        job["failed"] += 1
                        job["errors"].append(f"{job['current']}: {e}")
                    job["done"] += 1

            # ── 3. every sub-level, month by month ──
            job["phase"] = "sublevels"
            for key in list(_sub.LEVELS):
                if truncate:
                    try:
                        c3 = conn.cursor()
                        c3.execute(f"TRUNCATE TABLE IF EXISTS {_sub.plan_table(key)}")
                        c3.close()
                        job["truncated"].append(_sub.plan_table(key))
                    except Exception as e:
                        logger.info("[rebuild-all] truncate %s: %s", key, e)
                for m in months:
                    if job.get("cancel"):
                        job["status"] = "cancelled"
                        return
                    job["current"] = f"{key} / {m}"
                    try:
                        r = _sub._generate_one(conn, key, fy, [m], [], {}, saved_by)
                        job["rows"] += int(r.get("rows") or 0)
                    except Exception as e:
                        job["failed"] += 1
                        job["errors"].append(f"{job['current']}: {e}")
                    job["done"] += 1
        finally:
            try: conn.close()
            except Exception: pass
        job["status"] = "done" if not job["failed"] else "done_with_errors"
    except Exception as e:
        job["status"] = "failed"
        job["errors"].append(str(e))
    finally:
        job["current"] = None
        job["ended"] = True


class RebuildAllReq(BaseModel):
    fy: str
    months: Optional[list] = None      # default: all 12 fiscal months
    plan: Optional[bool] = True        # re-run the D-Monthly plan first
    truncate: Optional[bool] = False   # empty each target table before its first month
    runner: str = "python"             # plan phase only — 'python' | 'procedure', see _RUNNERS
    saved_by: Optional[str] = None


@router.post("/rebuild-all")
def sf_rebuild_all(req: RebuildAllReq):
    """Rebuild every downstream artefact of the D-Monthly plan for one FY, in dependency order.

    Long-running (measured: roll-ups ~10 s per level-month, sub-levels far more — the whole FY is
    tens of minutes), so it returns a job_id immediately; poll /rebuild-all-status/{job_id}."""
    from . import sf_sublevel_month as _sub
    if not req.fy:
        raise HTTPException(400, "fy is required")
    ms = _months_arg(req.months) if req.months else list(FY_MONTHS)
    do_plan = True if req.plan is None else bool(req.plan)
    runner = _runner(req.runner)
    steps = (1 if do_plan else 0) + 3 * len(ms) + len(_sub.LEVELS) * len(ms)
    job_id = uuid.uuid4().hex[:16]
    _REBUILD_JOBS[job_id] = {"job_id": job_id, "status": "running", "phase": "starting",
                             "total": steps, "done": 0, "failed": 0, "rows": 0,
                             "errors": [], "truncated": [], "current": None, "ended": False,
                             "fy": req.fy, "months": ms, "plan": do_plan,
                             "truncate": bool(req.truncate), "runner": runner}
    rb_tag = {**(_sf_tag.current() or _sf_tag.for_module("d-monthly")), "ep": f"rebuild-all:{req.fy}"}
    threading.Thread(target=_rebuild_worker,
                     args=(job_id, req.fy, ms, do_plan, bool(req.truncate),
                           req.saved_by or "rebuild-all", runner, rb_tag), daemon=True).start()
    return {"job_id": job_id, "total": steps, "months": ms, "plan": do_plan, "runner": runner}


@router.get("/rebuild-all-status/{job_id}")
def sf_rebuild_all_status(job_id: str):
    job = _REBUILD_JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "unknown job")
    return job


@router.post("/rebuild-all-cancel/{job_id}")
def sf_rebuild_all_cancel(job_id: str):
    job = _REBUILD_JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "unknown job")
    job["cancel"] = True
    return {"job_id": job_id, "cancel": True}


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
    month: Optional[str] = None
    months: Optional[list] = None
    # Legacy alias: callers that echo a part descriptor back (see /report-export-plan, whose
    # parts carry both `months` and a `weeks` mirror) can post it unchanged. Validated against
    # FY_MONTHS like any other month value, so a stray week NUMBER is rejected, not coerced.
    weeks: Optional[list] = None
    rdcs: Optional[list] = None
    rdc: Optional[str] = None
    limit: int = 5000
    filters: Optional[dict] = None
    fmt: Optional[str] = "csv"
    view: Optional[str] = None
    level: Optional[str] = None
    # MUST default to None, not True: the resolver below falls back to `week_split` only when this is
    # None, and DReport.jsx sends the checkbox as `week_split`. Defaulting to True meant month_split
    # was never None, week_split was never consulted, and UNCHECKING "Month-wise split" still
    # produced one file per month. The `split = True if split is None else …` line keeps ON as the
    # effective default when neither key is sent.
    month_split: Optional[bool] = None
    week_split: Optional[bool] = None   # legacy alias of month_split
    order_key: Optional[str] = None    # split-level key to ORDER BY first (contiguous groups for split-export)
    # Export-column picker (DReport.jsx → "Export cols"): DISPLAY LABELS to keep in the RAW
    # export. None/[] = every curated column (the historic behaviour). Ignored by the formatted
    # STOCK/SALE templates, whose column layout is fixed by the client's sheet.
    columns: Optional[list] = None


def _months_of(req):
    ms = list(getattr(req, "months", None) or [])
    if not ms and getattr(req, "month", None):
        ms = [req.month]
    if not ms:
        ms = list(getattr(req, "weeks", None) or [])
    return _months_arg(ms)


@router.post("/result")
def sf_result(req: ReportReq):
    ms = _months_of(req)
    if not req.fy or not ms:
        raise HTTPException(400, "fy and at least one month are required")
    n = max(1, min(int(req.limit or 5000), 100000))
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        cur.execute(_report_sql(conn, req.fy, ms, req.rdcs, filters=req.filters, top=n,
                                latest_saved=True, view=req.view))
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        rdc = _rdc_clause(conn, req.rdcs) + build_grid_filter(req.filters, "A.")
        total = cur.execute(f"SELECT COUNT(*) FROM {_saved_latest_src(req.fy, ms)} A "
                            f"WHERE A.FY_MONTH IN ({_month_inlist(ms)}) "
                            f"AND A.FY_YEAR={_q(req.fy)}{rdc}").fetchone()[0]
    finally:
        conn.close()
    return {"fy": req.fy, "months": ms, "columns": cols, "rows": rows, "total": total, "shown": len(rows)}


# ── warehouse resize (used by the report-dump to scale V2_WH up for the heavy sort/stream) ──
# `size` is whitelisted (_WH_SIZE_MAP) → the value interpolated into ALTER is always a fixed
# literal (injection-safe).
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
    # Same SMALL ceiling as the weekly endpoint — imported, not re-derived, so the two twins
    # cannot drift into resizing the one shared warehouse to two different limits.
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
        return {"ok": True, "warehouse": wh, "previous": prev, "current": size,
                "requested": requested, "clamped": requested != size, "max": _WH_MAX_SIZE}
    finally:
        conn.close()


@router.post("/result-export")
def sf_result_export(req: FyMonthReq):
    """Raw target-column dump of one month's latest snapshot (not the curated report)."""
    if not req.fy or not req.month:
        raise HTTPException(400, "Both fy and month are required")
    month = _month_arg(req.month)
    conn = get_sf_connection()
    cur = conn.cursor()
    cols_sel = ", ".join(f"A.{c}" for c in _target_cols(grain="month"))
    cur.execute(f"SELECT {cols_sel} FROM {_saved_latest_src(req.fy, [month])} A")
    cols = [c[0] for c in cur.description]
    return _stream_csv(cur, cols, f"DMonthlyPlan_{req.fy}_{month}.csv")


# ── report-format export (curated columns) ────────────────────────────────────
def _report_curated_cur(conn, fy, months, rdcs, filters, view, extra_where="", src_where="", order_by=None,
                        cols_keep=None, for_export=True):
    # for_export defaults TRUE here: every caller of this helper is an export / unload path
    # (/report-export, /report-export-part, /report-export-xlsx-part, /report-unload). The
    # on-screen grid does not come through here — it calls _report_sql directly.
    cur = conn.cursor()
    cur.execute(_report_sql(conn, fy, months, rdcs, filters=filters, latest_saved=True, view=view,
                            extra_where=extra_where, src_where=src_where, order_by=order_by,
                            cols_keep=cols_keep, for_export=for_export))
    return cur, [c[0] for c in cur.description]


@router.post("/report-export")
def sf_report_export(req: ReportReq):
    ms = _months_of(req)
    if not req.fy or not ms:
        raise HTTPException(400, "fy and month(s) required")
    conn = get_sf_connection()
    ob = _order_by_for_key(conn, req.order_key)   # split-level-first ordering for contiguous groups
    cur, cols = _report_curated_cur(conn, req.fy, ms, req.rdcs, req.filters, req.view, order_by=ob,
                                    cols_keep=req.columns)
    return _stream_csv(cur, cols, f"MONTH_WISE_AUTO_DISPLAY_PLAN_{req.fy}.csv")


# ── report-unload: Snowflake COPY-unload → one CSV per split group (FAST dump source) ──────────
# Replaces streaming millions of wide rows through Node. Snowflake runs the SAME curated SELECT as
# /report-export (via _report_sql), COPY-unloads it to a TEMPORARY stage PARTITION BY the split-level
# key (one file-set per group), we GET the files locally (Python download — dodges the Node
# Snowflake-SSL-blob issue), then gunzip+concat to ONE plain CSV per group. planning-service consumes
# the manifest: raw → move the CSV; stock/sale/gap → build the xlsx from it. Same columns/dialect as
# the stream path so output stays byte-compatible.
class UnloadReq(BaseModel):
    fy: str
    month: Optional[str] = None
    months: Optional[list] = None
    weeks: Optional[list] = None       # legacy alias (see ReportReq.weeks)
    view: Optional[str] = None
    level: str
    # rdcs is a SEPARATE arg to _report_sql (build_grid_filter ignores it), so the Dump Scheduler's
    # RDC filter would silently no-op if it were only carried inside `filters`.
    rdcs: Optional[list] = None
    filters: Optional[dict] = None
    job_id: Optional[str] = None


def _ensure_unload_dir():
    """Own staging root, so a D-Monthly unload can never land in a D-Weekly job's directory."""
    base = os.getenv("DUMP_UNLOAD_DIR")
    d = os.path.join(base, "monthly") if base else os.path.join(tempfile.gettempdir(), "sf_monthly_unload")
    os.makedirs(d, exist_ok=True)
    return d


@router.post("/report-unload")
def sf_report_unload(req: UnloadReq):
    ms = _months_of(req)
    if not req.fy or not ms:
        raise HTTPException(400, "fy and month(s) required")
    conn = get_sf_connection()
    try:
        src, col = _parse_level(conn, req.level)
        if src not in ("A", "M"):
            raise HTTPException(400, f"split level '{req.level}' not supported for unload")
        part_alias = _qalias(col)                       # output label == source col for the key columns
        # ── Why the month is part of the PARTITION KEY, and why there is still no ORDER BY ───────
        # An ORDER BY here does NOT produce an APR→MAR file. COPY runs parallel workers that each
        # write their own slice, so source order survives neither across the files of a partition
        # nor reliably within one: measured on FY 2026-2027 at RDC level, 66 files / 31,066,227 rows
        # came back with 19,379 places where the fiscal month index went BACKWARDS. (The older note
        # here blamed a compile error on alias-qualified ORDER BY inside COPY — that was wrong, both
        # `ORDER BY A.FY_MONTH` and an output-label ORDER BY compile fine. They just do not order.)
        # Sorting the concatenated CSV afterwards would mean an external sort over millions of rows
        # per group, for output we can get for free instead:
        #   put the month IN the partition key, so a file physically CANNOT hold two months, and the
        #   assembly order becomes ours to choose. The segment is prefixed with the zero-padded
        #   FISCAL index — 'm=01_APR' … 'm=12_MAR' — so plain lexical name order IS fiscal order and
        #   the concat below needs no month lookup at all.
        # ORDER BY therefore stays off: it would only buy a sort nothing reads.
        _mon_q = _qalias("FY_MONTH")
        _mon_ix = ("DECODE(" + _mon_q + ","
                   + ",".join(f"'{m}',{i + 1}" for i, m in enumerate(FY_MONTHS)) + ",99)")
        select_sql = _report_sql(conn, req.fy, ms, req.rdcs, filters=req.filters, latest_saved=True,
                                 view=req.view, no_order=True, for_export=True)
        select_sql = _na_select(conn, select_sql, keep=[col, "FY_MONTH"])   # blank text -> 'NA'
        job_id = re.sub(r"[^A-Za-z0-9_]+", "_", (req.job_id or uuid.uuid4().hex[:16]))
        safe_level = re.sub(r"[^A-Za-z0-9_]+", "_", req.level)
        out_dir = os.path.join(_ensure_unload_dir(), job_id, safe_level)
        shutil.rmtree(out_dir, ignore_errors=True)
        os.makedirs(out_dir, exist_ok=True)
        stage = f"SF_MUNLOAD_{job_id}_{safe_level}"[:250]
        cur = conn.cursor()
        t0 = time.time()
        cur.execute(f"CREATE OR REPLACE TEMPORARY STAGE {stage}")
        # NULL_IF=('') → NULLs unloaded as empty string; blank TEXT is already 'NA' via _na_select, as in _stream_csv.
        cur.execute(
            f"COPY INTO @{stage}/ FROM ({select_sql})\n"
            f"PARTITION BY ('k=' || TO_VARCHAR(COALESCE({part_alias}, '__NULL__'))\n"
            f"              || '/m=' || LPAD(TO_VARCHAR({_mon_ix}), 2, '0') || '_' || TO_VARCHAR({_mon_q}))\n"
            "FILE_FORMAT=(TYPE=CSV COMPRESSION=GZIP FIELD_OPTIONALLY_ENCLOSED_BY='\"' NULL_IF=(''))\n"
            "HEADER=TRUE MAX_FILE_SIZE=268435456"
        )
        # ── Download one k=<key>/m=<nn_MON>/ LEAF at a time, each into its OWN local subdir ──────
        # A single `GET '@stage/'` for the whole stage is NOT safe here. GET flattens directories,
        # and COPY … PARTITION BY only makes filenames unique WITHIN a partition dir — the same
        # data_<qid>_<worker>_<n>_0.csv.gz basename recurs across partitions. Flattening them into
        # one directory therefore (a) makes the connector's parallel downloads race on the same
        # '<basename>.part' temp file → FileNotFoundError → opaque HTTP 500, and (b) far worse, when
        # it does succeed a basename→key lookup attributes surviving files to the WRONG key. Fetching
        # per prefix means basenames can never collide and each key's identity comes from the
        # directory we chose, not from a reverse basename lookup.
        # Now that the month is in the partition key, the leaf IS 'k=…/m=…' — so the GET has to be
        # per LEAF, not per key. A `GET '@stage/k=HN21/'` would flatten twelve month dirs into one
        # local dir and hit exactly the collision described above, one level down.
        cur.execute(f"LIST @{stage}")
        files_by_leaf = {}         # ('k=<enc>', 'm=<nn_MON>') -> [staged basename, ...]
        for row in cur.fetchall():
            m = re.search(r"/(k=[^/]*)/(m=[^/]*)/([^/]+\.csv\.gz)$", row[0])
            if m:
                files_by_leaf.setdefault((m.group(1), m.group(2)), []).append(m.group(3))
        # Months per key, lexically sorted — which is fiscal order, because the segment carries the
        # zero-padded fiscal index ('m=01_APR' … 'm=12_MAR'). This list drives the concat order.
        leaves_by_key = {}
        for kseg, mseg in files_by_leaf:
            leaves_by_key.setdefault(kseg, []).append(mseg)
        for kseg in leaves_by_key:
            leaves_by_key[kseg].sort()
        key_segs = sorted(leaves_by_key)
        key_idx = {k: i for i, k in enumerate(key_segs)}

        def _leaf_dir(kseg, mseg):
            # idx prefix keeps the staging dir and CSV unique even if two keys sanitise alike.
            return os.path.join(out_dir, f"_p{key_idx[kseg]:05d}", mseg)

        def _fetch_leaf(leaf):
            """Download ONE (key, month) partition dir. Parallel over leaves, so a level with only
            two RDCs still uses the whole pool instead of two threads doing twelve months each."""
            kseg, mseg = leaf
            sub = _leaf_dir(kseg, mseg)
            os.makedirs(sub, exist_ok=True)
            dst = "file://" + sub.replace("\\", "/").rstrip("/") + "/"
            c = conn.cursor()                      # own cursor per thread
            try:
                c.execute(f"GET '@{stage}/{kseg}/{mseg}/' '{dst}'")
            finally:
                c.close()
            parts = sorted(glob.glob(os.path.join(sub, "*.csv.gz")))
            want = len(files_by_leaf[leaf])
            if len(parts) != want:
                raise RuntimeError(f"downloaded {len(parts)} of {want} file(s)")
            return leaf

        def _assemble(kseg):
            """One CSV per split-level group, months concatenated APR→MAR. Same output contract as
            before the month went into the partition key — planning-service sees no difference."""
            idx = key_idx[kseg]
            key = unquote(kseg[2:])
            safe = re.sub(r"[^A-Za-z0-9_.\-]+", "_", key) or "ALL"
            csv_path = os.path.join(out_dir, f"{idx:05d}_{safe}.csv")
            rows, header_written = 0, False
            with open(csv_path, "w", encoding="utf-8", newline="") as out:
                for mseg in leaves_by_key[kseg]:               # fiscal order, by construction
                    for pth in sorted(glob.glob(os.path.join(_leaf_dir(kseg, mseg), "*.csv.gz"))):
                        with gzip.open(pth, "rt", encoding="utf-8", newline="") as gz:
                            head = next(gz, None)              # every part repeats the header
                            if head is not None and not header_written:
                                out.write(head); header_written = True
                            for line in gz:
                                out.write(line); rows += 1
            shutil.rmtree(os.path.join(out_dir, f"_p{idx:05d}"), ignore_errors=True)
            if not header_written:
                raise RuntimeError(f"assembled an empty CSV for {kseg} (no header in any part)")
            return {"key": key, "csv_path": csv_path, "rows": rows}

        nthreads = max(1, min(int(os.getenv("DUMP_GET_THREADS") or 8), 32))
        errs = []
        with ThreadPoolExecutor(max_workers=nthreads) as ex:
            futs = {ex.submit(_fetch_leaf, lf): lf for lf in files_by_leaf}
            for f in as_completed(futs):
                try:
                    f.result()
                except Exception as e:                  # noqa: BLE001 — reported, not swallowed
                    errs.append(f"{futs[f][0]}/{futs[f][1]}: {type(e).__name__}: {e}")
        # Never return a partial set quietly: the caller would write a short dump and log it DONE.
        if errs:
            logger.error("[sf-monthly] unload GET failed for %s/%s partition(s); first: %s",
                         len(errs), len(files_by_leaf), errs[0])
            raise HTTPException(502, f"unload GET failed for {len(errs)}/{len(files_by_leaf)} "
                                     f"partition(s) [sfqid={cur.sfqid}]: {errs[0]}")
        # Assembly is serial on purpose: it is pure local I/O against files already on disk, and
        # doing it after every GET has landed keeps the month order deterministic.
        groups = [_assemble(k) for k in key_segs]
        if not groups:
            raise HTTPException(502, "unload produced no partitions — nothing to assemble")
        groups.sort(key=lambda g: g["key"])
        return {"ok": True, "out_dir": out_dir, "groups": groups,
                "total_groups": len(groups), "elapsed_ms": int((time.time() - t0) * 1000)}
    finally:
        conn.close()


# ── dynamic split levels ──────────────────────────────────────────────────────
@router.get("/report-split-levels")
def sf_report_split_levels():
    """Identical to the D-Weekly levels: they enumerate ST_MASTER / PRODUCT_MASTER, which are
    the SAME (D_WEEKLY_*) tables at month grain."""
    return _sf_report_split_levels()


# ── progressive export: per-(level-value, month) counts → pack whole months into ~cap files ──
# Rows per export part. Falls back to the D-Weekly variable so an existing deployment's tuning
# applies to both families until a month-specific cap is set.
_RDC_MONTH_MAX_ROWS = int(os.getenv("SF_RDC_MONTH_MAX_ROWS", os.getenv("SF_RDC_WEEK_MAX_ROWS", "200000")))


def _rdc_month_counts(conn, fy, months, rdcs, level, filters):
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
    sql = (f"SELECT TRIM({key_col}) AS SPLIT_KEY, A.FY_MONTH, COUNT(*) "
           f"FROM {_saved_latest_src(fy, months)} A {m_join} {pm_join} "
           f"WHERE A.FY_MONTH IN ({_month_inlist(months)}) AND A.FY_YEAR={_q(fy)}{rdc_filter} "
           f"GROUP BY TRIM({key_col}), A.FY_MONTH")
    cur = conn.cursor(); cur.execute(sql)
    counts = {}
    for kv, mo, cnt in cur.fetchall():
        key = str(kv).strip() if kv is not None else ""
        if key == "":
            key = "UNMAPPED"
        mo = str(mo or "").strip().upper()
        counts[(key, mo)] = counts.get((key, mo), 0) + int(cnt)
    return counts


def _pack_rdc_month_parts(counts, cap):
    """Pack whole months per level-value into parts of at most `cap` rows, in FISCAL order —
    an alphabetical walk would group APR with AUG and label the part 'APR-AUG'."""
    per = {}
    for (key, mo) in counts:
        per.setdefault(key, []).append(mo)
    part_map = {}
    for key in sorted(per):
        pm, pr, groups = [], 0, []
        for mo in sorted(set(per[key]), key=lambda m: _MONTH_IX.get(m, 99)):
            cnt = counts[(key, mo)]
            if pm and pr + cnt > cap:
                groups.append(pm); pm, pr = [], 0
            pm.append(mo); pr += cnt
        if pm:
            groups.append(pm)
        for grp in groups:
            lo, hi = grp[0], grp[-1]
            tag = f"{lo}" if lo == hi else f"{lo}-{hi}"
            token = f"{_safe_name(key)}_{tag}"
            for mo in grp:
                part_map[(key, mo)] = token
    return part_map


@router.post("/report-export-plan")
def sf_report_export_plan(req: ReportReq):
    """Ordered per-(level-value, month-group) parts. Each part carries `months`; `weeks` mirrors
    it so a caller that posts the descriptor straight back (ReportReq.weeks) still works."""
    ms = _months_of(req)
    if not req.fy or not ms:
        raise HTTPException(400, "fy and at least one month are required")
    cap = _RDC_MONTH_MAX_ROWS
    level = req.level or "M:RDC_CD"
    split = req.month_split if req.month_split is not None else req.week_split
    split = True if split is None else bool(split)
    eff_cap = cap if split else 10 ** 15
    conn = get_sf_connection()
    try:
        counts = _rdc_month_counts(conn, req.fy, ms, req.rdcs, level, req.filters)
        part_map = _pack_rdc_month_parts(counts, eff_cap)
    finally:
        conn.close()
    by_token = {}
    for (rdc_key, mo), token in part_map.items():
        p = by_token.setdefault(token, {"token": token, "rdc": rdc_key, "months": [], "est_rows": 0})
        p["months"].append(mo)
        p["est_rows"] += counts.get((rdc_key, mo), 0)
    parts = sorted(by_token.values(),
                   key=lambda p: (p["rdc"], min(_MONTH_IX.get(m, 99) for m in p["months"])))
    for p in parts:
        p["months"].sort(key=lambda m: _MONTH_IX.get(m, 99))
        p["weeks"] = list(p["months"])
    return {"parts": parts, "total_rows": sum(counts.values()), "cap": cap}


@router.post("/report-export-part")
def sf_report_export_part(req: ReportReq):
    ms = _months_of(req)
    if not req.fy or not ms:
        raise HTTPException(400, "fy and month(s) required")
    conn = get_sf_connection()
    extra = _level_where(conn, req.level, req.rdc, "A.") if (req.level and req.rdc) else ""
    cur, cols = _report_curated_cur(conn, req.fy, ms, req.rdcs, req.filters, req.view, extra_where=extra,
                                    cols_keep=req.columns)
    keyname = re.sub(r"[^A-Za-z0-9_\-]", "_", str(req.rdc or "part"))
    return _stream_csv(cur, cols, f"AUTO_DISPLAY_PLAN_{keyname}.csv")


@router.post("/report-export-xlsx-part")
def sf_report_export_xlsx_part(req: ReportReq):
    import openpyxl
    ms = _months_of(req)
    if not req.fy or not ms:
        raise HTTPException(400, "fy and month(s) required")
    conn = get_sf_connection()
    extra = _level_where(conn, req.level, req.rdc, "A.") if (req.level and req.rdc) else ""
    cur, cols = _report_curated_cur(conn, req.fy, ms, req.rdcs, req.filters, req.view, extra_where=extra,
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
    months: Optional[list] = None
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
    months: Optional[list] = None
    group_by: str = "seg"
    seg: Optional[str] = None
    div: Optional[str] = None
    sub_div: Optional[str] = None
    maj_cat: Optional[str] = None
    st_cd: Optional[str] = None


class SavedCustomReq(BaseModel):
    session_id: str
    fy: str
    months: Optional[list] = None
    group_cols: str = "SEG"
    metric_cols: Optional[str] = None


class SavedColValuesReq(BaseModel):
    session_id: str
    fy: str
    months: Optional[list] = None
    col: str


# ══════════════════════════════════════════════════════════════════════════════
#  SPACE PLAN ref — stage two MSSQL columns so the report/exports can join them
# ══════════════════════════════════════════════════════════════════════════════
class SpaceRefReq(BaseModel):
    fy: str
    months: Optional[list] = None      # None = all 12 fiscal months


@router.post("/space-plan-ref/sync")
def sf_space_plan_ref_sync(req: SpaceRefReq):
    """Refresh SPACE_PLAN_REF from MSSQL for the given month(s).

    Per month: PLAN_MONTH ('AUG-26') -> the LATEST dbo.SPACE_PLAN_SAVE_LOG.TABLE_NAME -> its
    DISTINCT (ST_CD, MAJ_CAT, [FINAL FIX WITH INC (PUR)], [INITIAL DISP-Q]). Replaces that month
    only, so a partially-planned FY syncs what exists. ~184k rows/month via PUT + COPY."""
    from ..worker import space_plan_ref_sync as spr
    try:
        return spr.sync(req.fy, req.months)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        logger.exception("[sp-ref] sync failed")
        raise HTTPException(502, f"space-plan ref sync failed: {e}")


@router.get("/space-plan-ref/status")
def sf_space_plan_ref_status():
    """What is staged per PLAN_MONTH — row count, source save table, when it was synced."""
    from ..worker import space_plan_ref_sync as spr
    try:
        return {"months": spr.status()}
    except Exception as e:
        raise HTTPException(502, f"could not read the space-plan ref table: {e}")


@router.get("/saved-log")
def sf_saved_log():
    """Same rows as the D-Weekly saved log. The period column is emitted under BOTH keys —
    MONTHS (canonical) and WEEKS (what the shared Saved grid reads)."""
    conn = get_sf_connection()
    ensure_tables(conn)
    try:
        pcol = _log_period_col(conn)
        cur = conn.cursor()
        cur.execute(f"SELECT ID, SESSION_ID, FY, {pcol} AS MONTHS, FILTER_JSON, ROW_COUNT, DURATION_MS, "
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
        row["WEEKS"] = row.get("MONTHS")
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
    months = _months_arg(req.months)
    extra = ""
    for col, vals in (req.col_filters or {}).items():
        c = str(col).upper()
        if c in _SAVED_DIMS and isinstance(vals, list) and vals:
            extra += " AND A." + c + " IN (" + ",".join(_q(v) for v in vals) + ")"
    order_by = None
    sc = str(req.sort_col or "").upper()
    if sc in _SAVED_DIMS or sc in _SAVED_METRICS:
        d = "DESC" if str(req.sort_dir or "asc").lower() == "desc" else "ASC"
        order_by = f"A.{sc} {d}, {_month_order('A.')}, A.ST_CD, A.MAJ_CAT"
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        cur.execute(_report_sql(conn, req.fy, months, req.rdcs, filters=req.filters, src_table=SAVED,
                                session_id=sid, offset=offset, fetch=limit, extra_where=extra, order_by=order_by))
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        rdc = _rdc_clause(conn, req.rdcs) + build_grid_filter(req.filters, "A.")
        where = f"WHERE A.SESSION_ID={_q(sid)}{_month_clause(months)} AND A.FY_YEAR={_q(req.fy)}{rdc}{extra}"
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
    order = _month_order("A.") if col == "FY_MONTH" else f"A.{col}"
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        cur.execute(f"SELECT DISTINCT A.{col} FROM {SAVED} A WHERE A.SESSION_ID={_q(sid)}"
                    f"{_month_clause(req.months)} AND A.{col} IS NOT NULL ORDER BY {order}")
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
            FROM {SAVED} A WHERE A.SESSION_ID={_q(sid)}{_month_clause(req.months)}{drill}
            GROUP BY {sel} ORDER BY FIX_SUM DESC""")
        cols = [c[0] for c in cur.description]
        out = [dict(zip(cols, r)) for r in cur.fetchall()]
    finally:
        conn.close()
    return out


def _custom_query(conn, sid, fy, months, group_cols, metric_cols):
    gcols = [c.strip().upper() for c in (group_cols or "").split(",") if c.strip().upper() in _SAVED_DIMS]
    mcols = [c.strip().upper() for c in (metric_cols or "").split(",") if c.strip().upper() in _SAVED_METRICS]
    if not gcols:
        gcols = ["SEG"]
    gsel = ", ".join(f"A.{c}" for c in gcols)
    # FY_MONTH must sort fiscally even in the ad-hoc pivot.
    gord = ", ".join((_month_order("A.") if c == "FY_MONTH" else f"A.{c}") for c in gcols)
    msel = "".join(f", SUM(NVL(A.{m},0)) AS {m}" for m in mcols)
    cur = conn.cursor()
    cur.execute(f"SELECT {gsel}, COUNT(*) AS ROW_COUNT{msel} FROM {SAVED} A "
                f"WHERE A.SESSION_ID={_q(sid)}{_month_clause(months)} AND A.FY_YEAR={_q(fy)} "
                f"GROUP BY {gsel} ORDER BY {gord}")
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
        cols, rows = _custom_query(conn, sid, req.fy, req.months, req.group_cols, req.metric_cols)
    finally:
        conn.close()
    return [dict(zip(cols, r)) for r in rows]


@router.post("/saved-custom-export")
def sf_saved_custom_export(req: SavedCustomReq):
    sid = _sid(req.session_id)
    if not sid or not req.fy:
        raise HTTPException(400, "session_id and fy are required")
    conn = get_sf_connection()
    cols, rows = _custom_query(conn, sid, req.fy, req.months, req.group_cols, req.metric_cols)
    conn.close()

    def gen():
        buf = io.StringIO(); w = csv.writer(buf)
        w.writerow(cols); yield buf.getvalue(); buf.seek(0); buf.truncate(0)
        for r in rows:
            w.writerow(["" if v is None else v for v in r])
        yield buf.getvalue()
    return StreamingResponse(gen(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="sf_month_custom_{sid}.csv"'})


@router.post("/saved-export")
def sf_saved_export(req: SavedResultReq):
    """Full curated CSV for one saved session (all rows)."""
    sid = _sid(req.session_id)
    if not sid or not req.fy:
        raise HTTPException(400, "session_id and fy are required")
    conn = get_sf_connection()
    cur = conn.cursor()
    cur.execute(_report_sql(conn, req.fy, _months_arg(req.months), req.rdcs, filters=req.filters,
                            src_table=SAVED, session_id=sid, for_export=True))
    cols = [c[0] for c in cur.description]
    return _stream_csv(cur, cols, f"DMonthlySaved_{sid}.csv")


# ══════════════════════════════════════════════════════════════════════════════
# Background export jobs (report-export-start / saved-export-start → poll → file).
# A tiny in-memory job store that writes one combined curated CSV to a temp file.
# ══════════════════════════════════════════════════════════════════════════════
_EXPORT_JOBS: dict = {}
_EXPORT_DIR = os.path.join(tempfile.gettempdir(), "sf_monthly_exports")


def _ensure_export_dir():
    """Re-created at every entry point on purpose: %TEMP% is swept by Windows and a mid-run
    sweep otherwise surfaces as '[Errno 2] …\\*.out' (see ref_dweekly_export_dir)."""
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
                cur.execute(_report_sql(conn, payload["fy"], payload.get("months"), payload.get("rdcs"),
                                        filters=payload.get("filters"), src_table=SAVED, session_id=sid,
                                        for_export=True))
            else:
                cur.execute(_report_sql(conn, payload["fy"], payload.get("months"),
                                        payload.get("rdcs"), filters=payload.get("filters"),
                                        latest_saved=True, view=payload.get("view"),
                                        for_export=True))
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
                   filename=("DMonthlySaved.csv" if kind == "saved"
                             else f"MONTH_WISE_AUTO_DISPLAY_PLAN_{payload.get('fy')}.csv"))
    except Exception as e:
        job.update(status="error", error=str(e))


def _start_export(kind, payload):
    job_id = uuid.uuid4().hex[:16]
    _EXPORT_JOBS[job_id] = {"job_id": job_id, "status": "running", "rows": 0, "cancel": False}
    threading.Thread(target=_export_worker, args=(job_id, kind, payload), daemon=True).start()
    return {"job_id": job_id}


@router.post("/report-export-start")
def sf_report_export_start(req: ReportReq):
    return _start_export("report", {"fy": req.fy, "months": _months_of(req), "rdcs": req.rdcs,
                                    "filters": req.filters, "view": req.view})


@router.post("/saved-export-start")
def sf_saved_export_start(req: SavedResultReq):
    return _start_export("saved", {"fy": req.fy, "months": _months_arg(req.months), "rdcs": req.rdcs,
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
    # Emit the phase under BOTH keys. The job dict calls it `status`, but DWeeklySaved.jsx polls
    # `s.state` (df_gandola.py's shape) — reading only `status` gave it undefined on the very first
    # poll, so it fell straight through to the else branch and reported "Export failed: unknown"
    # while the export was in fact running fine, leaving the Download button unreachable.
    return {**{k: v for k, v in job.items() if k != "path"}, "state": job.get("status")}


@router.get("/report-export-file")
def sf_report_export_file(job_id: str):
    from fastapi.responses import FileResponse
    job = _EXPORT_JOBS.get(job_id)
    if not job or job.get("status") != "done" or not job.get("path"):
        raise HTTPException(404, "file not ready")
    return FileResponse(job["path"], media_type="text/csv", filename=job.get("filename", "export.csv"))
