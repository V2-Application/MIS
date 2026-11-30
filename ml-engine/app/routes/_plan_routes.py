"""
Shared route FACTORY for the Store-hierarchy plans (Division / Seg / FLR-Subdivision).

`make_router(cfg)` returns a fully-wired FastAPI APIRouter that runs one of the coarsened
AUTO-GANDOLA engines in SNAPSHOT-ONLY mode — identical shape to df_gandola / df_division:
each run computes into a SCRATCH clone, snapshots the week into a SAVED table under one
SESSION_ID (+ a SAVE_LOG row), then cleans scratch. Reads resolve the LATEST snapshot per
grain key. All three levels differ only by the `cfg` dict, so the read/run/saved/export
logic lives here once.

Parity surface: run / run-all / run-batch / run-all-status / result (paged) /
result-export (CSV) / result-export-xlsx / result-split-export (per-RDC or per-cluster ZIP)
/ saved-agg / saved-col-values / saved-log / saved-delete. FY/Week/filter dropdowns are
shared verbatim with D-Weekly via df_gandola.df_params.

cfg keys:
  prefix        str   — log tag only ("df-division")
  sid_prefix    str   — session-id prefix ("dfd_")
  target/scratch/saved/save_log  str — table names
  key_cols      list  — grain keys after FY_YEAR/FY_WEEK (e.g. ["ST_CD","DIV"])
  dims          set   — dimension cols allowed in detail filters / col-values
  agg_groupcols dict  — {alias: [cols]} for the aggregation trees
  agg_filter_cols dict— {req_field: col} drill filters
  order_by      str   — default ORDER BY for result/export (e.g. "A.ST_CD, A.DIV")
  export_name   str   — download filename stem ("store_division_plan")
  run           callable(**kw) — the engine runner (target=SCRATCH forced by us)
  target_cols   callable() -> list[str]
  create_ddl    callable(name, tag_cols=bool) -> str
"""
import csv
import io
import os
import re
import time
import uuid
import zipfile
import logging
import threading
import tempfile
from datetime import datetime
from concurrent.futures import ThreadPoolExecutor
from typing import Optional

import pyodbc
from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse, FileResponse
from pydantic import BaseModel

from ..worker.auto_gandola import build_conn_str
from .df_gandola import df_params as _df_params, _fy_year_labels    # shared dropdown metadata + FY labels

logger = logging.getLogger(__name__)

# ST_MASTER descriptive columns (used for the per-RDC/cluster split enumeration).
_DESC_COLS = ["CLUSTER", "RDC_CD", "RDC_NM", "REF_ST_CD", "STATUS"]
_DESC_SET = set(_DESC_COLS)

# Week-calendar join (WK_STRT / WK_END) — STG_ST_CALENDAR keyed by short-FY + fiscal week.
_CAL_JOIN = ("LEFT JOIN (SELECT FY, FY_FY_WK, MIN(FY_WK_ST_DT) AS WK_STRT, MAX(FY_WK_END_DT) AS WK_END "
             "FROM STG_ST_CALENDAR WITH(NOLOCK) GROUP BY FY, FY_FY_WK) B "
             "ON B.FY_FY_WK=A.FY_WEEK AND B.FY=CONCAT(LEFT(A.FY_YEAR,4),'-',RIGHT(A.FY_YEAR,2))")


def _bgt_wk_pick(sfx):
    """Pick this row's week value from the aggregated display-budget derived table DB
    (BGT_FIX / BGT_DISP_Q), per A.FY_WEEK — mirrors df_gandola's week-wise budget pick."""
    branches = " ".join(f"WHEN {w} THEN DB.WK_{w}_{sfx}" for w in range(1, 54))
    return f"ISNULL(CASE A.FY_WEEK {branches} END, 0)"


def _bgt_join(fy, key_col):
    """Bottom-up display budget: the store×maj-cat wk-wise DISP budget summed to the plan grain
    (ST_CD, <key_col>) via PRODUCT_MASTER MAJ_CAT→level. One SUM per WK_n_BGT_FIX/WK_n_BGT_DISP_Q."""
    fy_l = str(fy)
    fy_s = f"{fy_l[:4]}-{fy_l[-2:]}" if re.match(r"^\d{4}-\d{4}$", fy_l) else fy_l
    sums = ", ".join(f"SUM(ISNULL(b.WK_{w}_{sfx},0)) AS WK_{w}_{sfx}"
                     for w in range(1, 54) for sfx in ("BGT_FIX", "BGT_DISP_Q"))
    # NOTE: the budget upload pads its key columns (ST_CD=' HD22 ', MAJ_CAT, FY) — trim ALL
    # join keys (incl. ST_CD) or the store join silently misses and every budget cell is 0.
    return (f"LEFT JOIN (SELECT LTRIM(RTRIM(b.ST_CD)) AS ST_CD, LTRIM(RTRIM(PM.{key_col})) AS LVL, {sums} "
            f"FROM ST_MAJ_CAT_WK_WISE_DISP_BUDGET b WITH(NOLOCK) "
            f"JOIN (SELECT DISTINCT MAJ_CAT, {key_col} FROM PRODUCT_MASTER WITH(NOLOCK)) PM "
            f"ON LTRIM(RTRIM(PM.MAJ_CAT))=LTRIM(RTRIM(b.MAJ_CAT)) "
            f"WHERE LTRIM(RTRIM(b.FY)) IN ('{fy_l}','{fy_s}') "
            f"GROUP BY LTRIM(RTRIM(b.ST_CD)), LTRIM(RTRIM(PM.{key_col}))) DB "
            f"ON DB.ST_CD=LTRIM(RTRIM(A.ST_CD)) AND DB.LVL=LTRIM(RTRIM(A.{key_col}))")


# Columns removed from the view + export per user request (they remain computed/stored in the
# table). Keyed by the display LABEL (pre-{LY}/{CY} substitution). Removes the capped allocation
# block, model/NAT/DENSITY inputs, the LYSP-SSN + growth block, and REFERENCE_* — while the
# W/O-CAP twins, the YTD LY/CY detail blocks, families, budget and gap columns stay.
_HIDE_LABELS = {
    "DENSITY", "NAT_MIN", "NAT_MAX", "NAT_MODEL", "REV_MAX",
    "INI_ST_MODEL_FIX", "ST_MODEL_WITH_ROUNDOFF",
    "MIN_FIX", "ST_FLR_BAL", "BAL_FIX", "ST_RMN_BAL_FIX", "INI_FINAL_FIX",
    "FINAL_FIX_ROUNDOFF", "DISPLAY_STK", "REF_REMARKS", "MIN_STR",
    "REFERENCE_REVISED_FIX", "REFERENCE_AUTO_CONTRIBUTION_FIX",
    "SALE_QTY_WEEK_TOTAL", "SALE_QTY_PD", "FINAL SALE -Q",
    "LYSP SSN AVG WK SALE-Q ({LY})", "LYSP SSN AVG WK SALE-V ({LY})",
    "LYSP SSN AVG WK GM-V ({LY})", "LYSP AVG WK GM% ({LY})", "REV LYSP AVG WK SALE-Q ({LY})",
    "ST YTD  AVG WK GR%", "YTD ST-MAJ-CAT WK AVG GR%",
    "REV SALE-Q BASE ON ST GR%", "REV SALE-Q BASE ON ST-MAJ-CAT GR%",
    "MIN LYSP WK AVG SALE-Q (80%)",
    # ── 2nd removal round ──
    "FLR", "SUB_DIV", "MAJ_CAT", "SSN", "ST_FLR_FIX", "ST_FLR / REM_FIX",
    "MIN_FIX W/O CAP", "BAL_FIX W/O CAP", "ST_FLR_BAL W/O CAP", "ST_RMN_BAL_FIX W/O CAP",
    "INI_FINAL_FIX W/O CAP", "FINAL_FIX_ROUNDOFF W/O CAP", "REF_REMARKS W/O CAP", "MIN_STR W/O CAP",
    "SALE_QTY_WEEK_TOTAL W/O CAP", "SALE_QTY_PD W/O CAP", "FINAL SALE -Q W/O CAP",
    "BGT SALE_BUDGET_QTY", "BGT SALE_BUDGET_VAL",
    # full ST YTD + ST-MAJ-CAT YTD LY/CY detail blocks
    "ST YTD AVG WK SALE-Q ({LY})", "ST YTD AVG WK SALE-V ({LY})", "ST YTD AVG WK GM-V ({LY})",
    "ST YTD AVG WK GM% ({LY})", "REV ST YTD AVG WK SALE-Q ({LY})",
    "ST YTD AVG WK SALE-Q ({CY})", "ST YTD AVG WK SALE-V ({CY})", "ST YTD AVG WK GM-V ({CY})",
    "ST YTD AVG WK GM% ({CY})", "REV ST YTD AVG WK SALE-Q ({CY})",
    "ST YTD MAJ-CAT WK AVG SALE -Q ({LY})", "ST YTD MAJ-CAT WK AVG SALE -V ({LY})",
    "ST YTD MAJ-CAT WK AVG GM-V ({LY})", "ST YTD MAJ-CAT WK AVG GM% ({LY})",
    "REV ST YTD MAJ-CAT WK AVG SALE -Q ({LY})",
    "ST YTD MAJ-CAT WK AVG SALE-Q ({CY})", "ST YTD MAJ-CAT WK AVG SALE-V ({CY})",
    "ST YTD MAJ-CAT WK AVG GM-V ({CY})", "ST YTD MAJ-CAT WK AVG GM% ({CY})",
    "REV ST YTD MAJ-CAT WK AVG SALE -Q ({CY})",
    # all 9 gap columns
    "AUTO  VS MODEL FIX GAP", "AUTO  VS MODEL % GAP", "MODEL GAP REMARKS",
    "AUTO  VS BGT FIX GAP", "AUTO  VS BGT % GAP", "BGT GAP REMARKS",
    "AUTO  VS LYSP SSN WK FIX GAP", "AUTO  VS LYSP SSN WK % GAP", "LYSP SSN WK GAP REMARKS",
}


# Gap view = these identity keys (present-only) + the 9 gap columns.
_GAP_KEYS = ["FY_YEAR", "FY_WEEK", "WK_STRT", "WK_END", "ST_CD", "ST_NM", "CLUSTER",
             "RDC_CD", "RDC_NM", "REF_ST_CD", "STATUS", "FLR", "SEG", "DIV", "REV-DIV", "SUB_DIV",
             "MAJ_CAT", "SSN", "BK_FLD_STATUS"]
_GAP_LABELS = {
    "AUTO  VS MODEL FIX GAP", "AUTO  VS MODEL % GAP", "MODEL GAP REMARKS",
    "AUTO  VS BGT FIX GAP", "AUTO  VS BGT % GAP", "BGT GAP REMARKS",
    "AUTO  VS LYSP SSN WK FIX GAP", "AUTO  VS LYSP SSN WK % GAP", "LYSP SSN WK GAP REMARKS",
}

# Canonical column sequence = the Snowflake D-Weekly base report (WK16 175-col layout, in
# sf_gandola._report_spec order). The hierarchy plan/report output is reordered to match this
# so every plan (Store Division / Seg / FLR-Subdivision / MajCat) shows columns in the same
# sequence as D-Weekly. Labels carry {LY}/{CY} placeholders (substituted per FY before return);
# any hierarchy label not listed here sorts to the end, preserving its relative order.
_DWEEKLY_COL_ORDER = [
    'FY_YEAR', 'FY_WEEK', 'WK_STRT', 'WK_END', 'ST_CD', 'ST_NM', 'CLUSTER', 'RDC_CD', 'RDC_NM',
    'REF_ST_CD', 'STATUS', 'FLR', 'SEG', 'DIV', 'REV-DIV', 'SUB_DIV', 'REV SUB-DIV', 'MAJ_CAT',
    'SSN', 'BK_FLD_STATUS', 'BOOK-FOLD CAT', 'ST_FIX', 'ST_AREA_SQ_FT', 'ST-INSTALLED FIX',
    'ST C-ART FIX', 'ST B-SZ FIX', 'ST_FLR / REM_FIX', 'BOOK-FOLD DENSITY', 'NRML DENSITY',
    'FINAL DENSITY', 'APF', 'DIMAPUR MODEL STORES', 'NAT_MIN', 'NAT_MAX', 'REV MIN-FIX 1',
    'REV MAX-FIX 1', 'NAT_MODEL', 'DIMAPUR MODEL', 'NAT NEW MODEL', 'FINAL NAT MODEL',
    'NAT MODEL CONT%', 'ST-DIV FIX', 'INT FIX-1', 'MIN FIX', 'MIN FLR-DIV FIX', 'REM FLR-DIV FIX',
    'REM FIX', 'INT FIX-2', 'INT FIX-3', 'INI_ST_MODEL_FIX', 'ST_MODEL_WITH_ROUNDOFF',
    'FINAL_ST_MODEL_FIX', 'ST-FLR BALANCE', 'LW_AVG_STK_Q', 'LW_AVG_STK_V', 'LW_AVG_SALE_Q',
    'LW_AVG_SALE_V', 'LW_STK_BASE_FIX', 'LW_STR', 'LW_ST_FLR_ACH_PCT', 'LW_REVISED_FIX',
    'LW_AUTO_CONTRIBUTION_FIX', 'LW4_AVG_STK_Q', 'LW4_AVG_STK_V', 'LW4_AVG_SALE_Q', 'LW4_AVG_SALE_V',
    'LW4_STK_BASE_FIX', 'LW4_STR', 'LW4_ST_FLR_ACH_PCT', 'LW4_REVISED_FIX', 'LW4_AUTO_CONTRIBUTION_FIX',
    'STW_AVG_STK_Q', 'STW_AVG_STK_V', 'STW_AVG_SALE_Q', 'STW_AVG_SALE_V', 'STW_STK_BASE_FIX',
    'STW_STR', 'STW_ST_FLR_ACH_PCT', 'STW_F_ST_FIX', 'STW_AUTO_CONTRIBUTION_FIX', 'LYSP_SSN_AVG_STK_Q',
    'LYSP_SSN_AVG_STK_V', 'LYSP_SSN_AVG_SALE_Q', 'LYSP_SSN_AVG_SALE_V', 'LYSP_SSN_STK_BASE_FIX',
    'LYSP_SSN_STR', 'LYSP_SSN_ST_FLR_ACH_PCT', 'LYSP_SSN_REVISED_FIX', 'LYSP_SSN_AUTO_CONTRIBUTION_FIX',
    'LYSP_WK_AVG_STK_Q', 'LYSP_WK_AVG_STK_V', 'LYSP_WK_AVG_SALE_Q', 'LYSP_WK_AVG_SALE_V',
    'LYSP_WK_STK_BASE_FIX', 'LYSP_WK_STR', 'LYSP_WK_ST_FLR_ACH_PCT', 'LYSP_WK_REVISED_FIX',
    'LYSP_WK_AUTO_CONTRIBUTION_FIX', 'MAX_FIX W/O CAP', 'MIN_FIX W/O CAP', 'BAL_FIX W/O CAP',
    'ST_FLR_BAL W/O CAP', 'ST_RMN_BAL_FIX W/O CAP', 'INI_FINAL_FIX W/O CAP', 'FINAL_FIX_ROUNDOFF W/O CAP',
    'REF_REMARKS W/O CAP', 'DISPLAY_STK W/O CAP', 'MIN_STR W/O CAP', 'MAX_FIX', 'ST-MDL MIN FIX',
    'MIN ST-FLR-DIV FIX', 'REM ST-FLR-DIV FIX', 'REM ST-FLR FIX', 'INT ST-FIX-2', 'INT ST-FIX-3',
    'MIN_FIX', 'BAL_FIX', 'ST_FLR_BAL', 'ST_RMN_BAL_FIX', 'INI_FINAL_FIX', 'FINAL_FIX_ROUNDOFF',
    'REF_REMARKS', 'DISPLAY_STK', 'MIN_STR', 'SALE_QTY_WEEK_TOTAL W/O CAP', 'SALE_QTY_PD W/O CAP',
    'SALE_QTY_WEEK_TOTAL', 'SALE_QTY_PD', 'LYSP SSN AVG WK SALE-Q ({LY})', 'LYSP SSN AVG WK SALE-V ({LY})',
    'LYSP SSN AVG WK GM-V ({LY})', 'LYSP AVG WK GM% ({LY})', 'REV LYSP AVG WK SALE-Q ({LY})',
    'ST YTD AVG WK SALE-Q ({LY})', 'ST YTD AVG WK SALE-V ({LY})', 'ST YTD AVG WK GM-V ({LY})',
    'ST YTD AVG WK GM% ({LY})', 'REV ST YTD AVG WK SALE-Q ({LY})', 'ST YTD AVG WK SALE-Q ({CY})',
    'ST YTD AVG WK SALE-V ({CY})', 'ST YTD AVG WK GM-V ({CY})', 'ST YTD AVG WK GM% ({CY})',
    'REV ST YTD AVG WK SALE-Q ({CY})', 'ST YTD  AVG WK GR%', 'ST YTD MAJ-CAT WK AVG SALE -Q ({LY})',
    'ST YTD MAJ-CAT WK AVG SALE -V ({LY})', 'ST YTD MAJ-CAT WK AVG GM-V ({LY})',
    'ST YTD MAJ-CAT WK AVG GM% ({LY})', 'REV ST YTD MAJ-CAT WK AVG SALE -Q ({LY})',
    'ST YTD MAJ-CAT WK AVG SALE-Q ({CY})', 'ST YTD MAJ-CAT WK AVG SALE-V ({CY})',
    'ST YTD MAJ-CAT WK AVG GM-V ({CY})', 'ST YTD MAJ-CAT WK AVG GM% ({CY})',
    'REV ST YTD MAJ-CAT WK AVG SALE -Q ({CY})', 'YTD ST-MAJ-CAT WK AVG GR%', 'REV SALE-Q BASE ON ST GR%',
    'REV SALE-Q BASE ON ST-MAJ-CAT GR%', 'MIN LYSP WK AVG SALE-Q (80%)', 'FINAL SALE -Q',
    'FINAL SALE -Q W/O CAP', 'BGT SALE_BUDGET_QTY', 'BGT SALE_BUDGET_VAL', 'BGT FIX', 'BGT DISP-Q',
    'REFERENCE_REVISED_FIX', 'REFERENCE_AUTO_CONTRIBUTION_FIX', 'AUTO  VS MODEL FIX GAP',
    'AUTO  VS MODEL % GAP', 'MODEL GAP REMARKS', 'AUTO  VS BGT FIX GAP', 'AUTO  VS BGT % GAP',
    'BGT GAP REMARKS', 'AUTO  VS LYSP SSN WK FIX GAP', 'AUTO  VS LYSP SSN WK % GAP', 'LYSP SSN WK GAP REMARKS',
]
_DWEEKLY_ORDER_IX = {lbl: i for i, lbl in enumerate(_DWEEKLY_COL_ORDER)}


def _report_columns(level, colset, fy, view="plan", include_bk=False):
    """Curated (expr, label) list mirroring the base Store-FLR-MajCat D-Report — the full
    131-column template, in the same order, with the same labels. A column emits real data
    when the level's engine produces it (name in `colset`); otherwise it emits 0 / '' (blank)
    — so absent-at-grain columns (budget, MAJ_CAT, FLR/SUB_DIV on div/seg, YTD blocks the engine
    hasn't computed) still occupy their slot with no gap. Derived cols (SALE_QTY_WEEK_TOTAL,
    REFERENCE_AUTO_CONTRIBUTION_FIX, the gap block) are computed here from existing columns."""
    CY, LY = _fy_year_labels(fy)
    is_sub = (level == "SUBDIV")
    is_flrdiv = (level == "FLRDIV")                          # Store × FLR × Division (floor kept)
    is_floor = is_sub or is_flrdiv                           # any floor-grain plan
    is_majcat = (level == "BKFLD")                           # BK_FLD_STATUS × MAJ_CAT national grain
    ach = "ST_FLR_ACH_PCT" if is_floor else "ACH_PCT"        # engine col name per grain
    bal = "ST_FLR_BAL" if is_floor else "ST_BAL"
    part = ("A.ST_CD, A.FLR" if is_floor else               # contribution partition
            "A.BK_FLD_STATUS" if is_majcat else "A.ST_CD")   # maj-cat plan → per-bookfold segment
    partclause = f"PARTITION BY {part}" if part else ""
    key = ("SUB_DIV" if is_sub else                          # engine growth/base col key
           "MAJCAT" if is_majcat else
           "DIV" if is_flrdiv else level)

    def num(c):  # numeric → real value if produced, else 0
        return f"ISNULL(A.[{c}],0)" if c in colset else "CAST(0 AS decimal(18,4))"

    def txt(c, dflt="''"):  # text dimension → value if present, else blank
        return f"A.[{c}]" if c in colset else dflt

    flr_expr = "ISNULL(A.[FLR],'NA')" if "FLR" in colset else "''"

    # Dimension block. Subdivision shows SUB_DIV + FLR right after DIV (both un-hidden below);
    # Division / Seg keep the base order (FLR/SUB_DIV/MAJ_CAT hidden anyway).
    if is_majcat:
        # Maj-Cat national grain: MAJ_CAT is the real key; no store/floor. SEG/DIV/SUB_DIV/SSN descriptive.
        dims = [("''", "FLR"), (txt("SEG"), "SEG"), (txt("DIV"), "DIV"),
                (txt("SUB_DIV"), "SUB_DIV"), (txt("MAJ_CAT"), "MAJ_CAT"), (txt("SSN"), "SSN")]
    elif is_sub or is_flrdiv:
        # Floor grain — show SEG/DIV/FLR. Subdivision also shows SUB_DIV (its key); Floor Division
        # has no SUB_DIV grain so it emits blank (kept in slot for canonical order). Floor Division
        # also emits REV-DIV (GM → SEG, except LS keeps DIV) for the MR-ST_FLR_DIV template.
        _rd = "CASE WHEN A.[SEG]='GM' THEN (CASE WHEN A.[DIV]='LS' THEN A.[DIV] ELSE A.[SEG] END) ELSE A.[DIV] END"
        dims = [(txt("SEG"), "SEG"), (txt("DIV"), "DIV")]
        if is_flrdiv:
            dims += [(_rd, "REV-DIV")]
        dims += [(txt("SUB_DIV"), "SUB_DIV"), (flr_expr, "FLR"), ("''", "MAJ_CAT"), (txt("SSN"), "SSN")]
    else:
        # SF Store Division: show REV-DIV (GM → SEG, except LS which keeps DIV) ALONGSIDE the raw
        # DIV column — matching the base D-Weekly layout (DIV then REV-DIV). Seg/MSSQL keep plain DIV.
        _rd = "CASE WHEN A.[SEG]='GM' THEN (CASE WHEN A.[DIV]='LS' THEN A.[DIV] ELSE A.[SEG] END) ELSE A.[DIV] END"
        dims = [(flr_expr, "FLR"), (txt("SEG"), "SEG"), (txt("DIV"), "DIV")]
        if include_bk and level == "DIV":
            dims += [(_rd, "REV-DIV")]
        dims += [(txt("SUB_DIV"), "SUB_DIV"), ("''", "MAJ_CAT"), (txt("SSN"), "SSN")]
    # BK_FLD_STATUS — for the maj-cat grain it is a real engine grain column (A.), visible so each
    # maj-cat shows its NRML / BOOK-FOLD rows; for the store levels it is a store attribute from the
    # ST_MASTER (M) join, gated by include_bk.
    if is_majcat:
        dims = dims + [(txt("BK_FLD_STATUS"), "BK_FLD_STATUS")]
    elif include_bk:
        dims = dims + [("M.[BK_FLD_STATUS]", "BK_FLD_STATUS")]

    # gap helpers (AUTO = FINAL_FIX_ROUNDOFF, gated on AUTO>0) — mirror the base report
    ffr = num("FINAL_FIX_ROUNDOFF")
    def gap_fix(other): return f"CASE WHEN {ffr}>0 THEN ISNULL({ffr} - ({other}),0) ELSE 0 END"
    def gap_pct(other): return f"CASE WHEN {ffr}>0 THEN ISNULL({ffr}/NULLIF(({other}),0) - 1,0) ELSE 0 END"
    def gap_rem(pct):   return f"CASE WHEN ({pct}) < -0.3 OR ({pct}) > 0.3 THEN 'GAP REVIEW' ELSE '' END"
    model_pct = gap_pct(num("FINAL_ST_MODEL_FIX"))
    bgt_pct   = gap_pct("0")                                  # no grain-level budget → 0
    lysp_pct  = gap_pct(num("LY_SSN_F_ST_FIX"))

    def fam(P, RP, revlbl):
        return [
            (num(f"{P}_AVG_STK_Q"), f"{RP}_AVG_STK_Q"), (num(f"{P}_AVG_STK_V"), f"{RP}_AVG_STK_V"),
            (num(f"{P}_AVG_SALE_Q"), f"{RP}_AVG_SALE_Q"), (num(f"{P}_AVG_SALE_V"), f"{RP}_AVG_SALE_V"),
            (num(f"{P}_STK_BASE_FIX"), f"{RP}_STK_BASE_FIX"), (num(f"{P}_STR"), f"{RP}_STR"),
            (num(f"{P}_{ach}"), f"{RP}_ST_FLR_ACH_PCT"),
            (num(f"{P}_F_ST_FIX"), revlbl),
            (num(f"{P}_AUTO_CONTRIBUTION_FIX"), f"{RP}_AUTO_CONTRIBUTION_FIX"),
        ]

    # Identity block. The maj-cat national grain has no store, and its read joins no ST_MASTER (M),
    # so the store columns emit blank rather than referencing A.ST_CD / M.*.
    if is_majcat:
        idblock = [("A.[FY_YEAR]", "FY_YEAR"), ("A.[FY_WEEK]", "FY_WEEK"),
                   ("B.WK_STRT", "WK_STRT"), ("B.WK_END", "WK_END"),
                   ("''", "ST_CD"), ("''", "ST_NM"), ("''", "CLUSTER"), ("''", "RDC_CD"),
                   ("''", "RDC_NM"), ("''", "REF_ST_CD"), ("''", "STATUS")]
    else:
        idblock = [("A.[FY_YEAR]", "FY_YEAR"), ("A.[FY_WEEK]", "FY_WEEK"),
                   ("B.WK_STRT", "WK_STRT"), ("B.WK_END", "WK_END"),
                   ("A.[ST_CD]", "ST_CD"), ("A.[ST_NM]", "ST_NM"),
                   ("M.[CLUSTER]", "CLUSTER"), ("M.[RDC_CD]", "RDC_CD"), ("M.[RDC_NM]", "RDC_NM"),
                   ("M.[REF_ST_CD]", "REF_ST_CD"), ("M.[STATUS]", "STATUS")]
    # Budget columns need the store×maj-cat DISP-budget join, which the maj-cat grain doesn't add → 0.
    bgt_fix_expr = "CAST(0 AS decimal(18,4))" if is_majcat else _bgt_wk_pick("BGT_FIX")
    bgt_dq_expr = "CAST(0 AS decimal(18,4))" if is_majcat else _bgt_wk_pick("BGT_DISP_Q")

    # SF-only (Snowflake) WK16 store-fixture + Dimapur/allocation columns — ported to the
    # DIV and SUBDIV engines only (Seg/MajCat/MSSQL don't produce them, so they're omitted
    # here rather than shown as zeros). Placed right after FINAL_ST_MODEL_FIX.
    sf_extra = []
    if include_bk and level in ("DIV", "SUBDIV", "FLRDIV"):
        sf_extra = [
            (num("ST_INSTALLED_FIX"), "ST-INSTALLED FIX"), (num("ST_C_ART_FIX"), "ST C-ART FIX"),
            (num("ST_B_SZ_FIX"), "ST B-SZ FIX"),
            (txt("DIMAPUR_MODEL_STORES"), "DIMAPUR MODEL STORES"),
            (num("MIN_FIX_REV"), "REV MIN-FIX 1"), (num("MAX_FIX_REV"), "REV MAX-FIX 1"),
            (num("DIMAPUR_MODEL"), "DIMAPUR MODEL"), (num("NAT_NEW_MODEL"), "NAT NEW MODEL"),
            (num("FINAL_NAT_MODEL"), "FINAL NAT MODEL"), (num("NAT_MODEL_CONT_PCT"), "NAT MODEL CONT%"),
            (num("ST_DIV_FIX"), "ST-DIV FIX"), (num("INT_FIX_1"), "INT FIX-1"), (num("MIN_FIX_DIM"), "MIN FIX"),
            (num("MIN_FLR_DIV_FIX"), "MIN FLR-DIV FIX"), (num("REM_FLR_DIV_FIX"), "REM FLR-DIV FIX"),
            (num("REM_FIX"), "REM FIX"), (num("INT_FIX_2"), "INT FIX-2"), (num("INT_FIX_3"), "INT FIX-3"),
            (num("ST_MDL_MIN_FIX"), "ST-MDL MIN FIX"), (num("MIN_ST_FLR_DIV_FIX"), "MIN ST-FLR-DIV FIX"),
            (num("REM_ST_FLR_DIV_FIX"), "REM ST-FLR-DIV FIX"), (num("REM_ST_FLR_FIX"), "REM ST-FLR FIX"),
            (num("INT_ST_FIX_2"), "INT ST-FIX-2"), (num("INT_ST_FIX_3"), "INT ST-FIX-3"),
            (num("ST_FLR_BALANCE"), "ST-FLR BALANCE"),
        ]

    spec = [
        *idblock,
        *dims,
        (num("ST_FIX"), "ST_FIX"), (num("ST_AREA_SQ_FT"), "ST_AREA_SQ_FT"),
        (num("ST_FLR_FIX"), "ST_FLR_FIX"), (num("DENSITY"), "DENSITY"), (num("APF"), "APF"),
        # Floor Division also emits the base D-Report's "ST_FLR / REM_FIX" label (= ST_FLR_FIX)
        # so the MR-ST_FLR_DIV template's row-4 name binds. Hidden in the lean views (see _HIDE_LABELS).
        *([(num("ST_FLR_FIX"), "ST_FLR / REM_FIX")] if is_flrdiv else []),
        (num("NAT_MIN"), "NAT_MIN"), (num("NAT_MAX"), "NAT_MAX"), (num("REV_MAX"), "REV_MAX"),
        (num("NAT_MODEL"), "NAT_MODEL"),
        (num("INI_ST_MODEL_FIX"), "INI_ST_MODEL_FIX"), (num("ST_MODEL_WITH_ROUNDOFF"), "ST_MODEL_WITH_ROUNDOFF"),
        (num("FINAL_ST_MODEL_FIX"), "FINAL_ST_MODEL_FIX"),
        *sf_extra,
        *fam("LW", "LW", "LW_REVISED_FIX"),
        *fam("LW4", "LW4", "LW4_REVISED_FIX"),
        *fam("STW", "STW", "STW_F_ST_FIX"),
        *fam("LY_SSN", "LYSP_SSN", "LYSP_SSN_REVISED_FIX"),
        *fam("LYSP_WK", "LYSP_WK", "LYSP_WK_REVISED_FIX"),
        # W/O CAP block
        (num("MAX_FIX_WO_CAP"), "MAX_FIX W/O CAP"), (num("MIN_FIX_WO_CAP"), "MIN_FIX W/O CAP"),
        (num("BAL_FIX_WO_CAP"), "BAL_FIX W/O CAP"), (num(f"{bal}_WO_CAP"), "ST_FLR_BAL W/O CAP"),
        (num("ST_RMN_BAL_FIX_WO_CAP"), "ST_RMN_BAL_FIX W/O CAP"), (num("INI_FINAL_FIX_WO_CAP"), "INI_FINAL_FIX W/O CAP"),
        (num("FINAL_FIX_ROUNDOFF_WO_CAP"), "FINAL_FIX_ROUNDOFF W/O CAP"), (txt("REF_REMARKS_WO_CAP"), "REF_REMARKS W/O CAP"),
        (num("DISPLAY_STK_WO_CAP"), "DISPLAY_STK W/O CAP"), (num("MIN_STR_WO_CAP"), "MIN_STR W/O CAP"),
        # capped block
        (num("MAX_FIX"), "MAX_FIX"), (num("MIN_FIX"), "MIN_FIX"), (num("BAL_FIX"), "BAL_FIX"),
        (num(bal), "ST_FLR_BAL"), (num("ST_RMN_BAL_FIX"), "ST_RMN_BAL_FIX"),
        (num("INI_FINAL_FIX"), "INI_FINAL_FIX"), (num("FINAL_FIX_ROUNDOFF"), "FINAL_FIX_ROUNDOFF"),
        (txt("REF_REMARKS"), "REF_REMARKS"), (num("DISPLAY_STK"), "DISPLAY_STK"), (num("MIN_STR"), "MIN_STR"),
        # sale-qty (capped SALE_QTY_WEEK_TOTAL = SALE_QTY_PD*7, derived here)
        (num("BGT_SALE_QTY_WO_CAP"), "SALE_QTY_WEEK_TOTAL W/O CAP"), (num("SALE_QTY_PD_WO_CAP"), "SALE_QTY_PD W/O CAP"),
        (f"{num('SALE_QTY_PD')}*7", "SALE_QTY_WEEK_TOTAL"), (num("SALE_QTY_PD"), "SALE_QTY_PD"),
        # LYSP SSN (LY)
        (num("LYSP_SSN_AVG_WK_SALE_Q"), "LYSP SSN AVG WK SALE-Q ({LY})"),
        (num("LYSP_SSN_AVG_WK_SALE_V"), "LYSP SSN AVG WK SALE-V ({LY})"),
        (num("LYSP_SSN_AVG_WK_GM_V"),   "LYSP SSN AVG WK GM-V ({LY})"),
        (num("LYSP_SSN_AVG_WK_GM_PCT"), "LYSP AVG WK GM% ({LY})"),
        (num("REV_LYSP_AVG_WK_SALE_Q"), "REV LYSP AVG WK SALE-Q ({LY})"),
        # ST YTD (LY / CY)
        (num("ST_YTD_AVG_WK_LY_SALE_Q"), "ST YTD AVG WK SALE-Q ({LY})"),
        (num("ST_YTD_AVG_WK_LY_SALE_V"), "ST YTD AVG WK SALE-V ({LY})"),
        (num("ST_YTD_AVG_WK_LY_GM_V"),   "ST YTD AVG WK GM-V ({LY})"),
        (num("ST_YTD_AVG_WK_LY_GM_PCT"), "ST YTD AVG WK GM% ({LY})"),
        (num("REV_ST_YTD_AVG_WK_LY_SALE_Q"), "REV ST YTD AVG WK SALE-Q ({LY})"),
        (num("ST_YTD_AVG_WK_CY_SALE_Q"), "ST YTD AVG WK SALE-Q ({CY})"),
        (num("ST_YTD_AVG_WK_CY_SALE_V"), "ST YTD AVG WK SALE-V ({CY})"),
        (num("ST_YTD_AVG_WK_CY_GM_V"),   "ST YTD AVG WK GM-V ({CY})"),
        (num("ST_YTD_AVG_WK_CY_GM_PCT"), "ST YTD AVG WK GM% ({CY})"),
        (num("REV_ST_YTD_AVG_WK_CY_SALE_Q"), "REV ST YTD AVG WK SALE-Q ({CY})"),
        (num("ST_YTD_AVG_WK_GR_PCT"), "ST YTD  AVG WK GR%"),
        # ST YTD MAJ-CAT (LY / CY)
        (num("ST_MAJ_YTD_AVG_WK_LY_SALE_Q"), "ST YTD MAJ-CAT WK AVG SALE -Q ({LY})"),
        (num("ST_MAJ_YTD_AVG_WK_LY_SALE_V"), "ST YTD MAJ-CAT WK AVG SALE -V ({LY})"),
        (num("ST_MAJ_YTD_AVG_WK_LY_GM_V"),   "ST YTD MAJ-CAT WK AVG GM-V ({LY})"),
        (num("ST_MAJ_YTD_AVG_WK_LY_GM_PCT"), "ST YTD MAJ-CAT WK AVG GM% ({LY})"),
        (num("REV_ST_MAJ_YTD_AVG_WK_LY_SALE_Q"), "REV ST YTD MAJ-CAT WK AVG SALE -Q ({LY})"),
        (num("ST_MAJ_YTD_AVG_WK_CY_SALE_Q"), "ST YTD MAJ-CAT WK AVG SALE-Q ({CY})"),
        (num("ST_MAJ_YTD_AVG_WK_CY_SALE_V"), "ST YTD MAJ-CAT WK AVG SALE-V ({CY})"),
        (num("ST_MAJ_YTD_AVG_WK_CY_GM_V"),   "ST YTD MAJ-CAT WK AVG GM-V ({CY})"),
        (num("ST_MAJ_YTD_AVG_WK_CY_GM_PCT"), "ST YTD MAJ-CAT WK AVG GM% ({CY})"),
        (num("REV_ST_MAJ_YTD_AVG_WK_CY_SALE_Q"), "REV ST YTD MAJ-CAT WK AVG SALE -Q ({CY})"),
        (num(f"ST_{key}_YTD_AVG_WK_GR_PCT"), "YTD ST-MAJ-CAT WK AVG GR%"),
        # projected / final sale qty
        (num("REV_SALE_Q_BASE_ON_ST_GR"), "REV SALE-Q BASE ON ST GR%"),
        (num(f"REV_SALE_Q_BASE_ON_ST_{key}"), "REV SALE-Q BASE ON ST-MAJ-CAT GR%"),
        (num("MIN_LYSP_WK_AVG_SALE_Q"), "MIN LYSP WK AVG SALE-Q (80%)"),
        (num("FINAL_SALE_Q"), "FINAL SALE -Q"), (num("FINAL_SALE_Q_WO_CAP"), "FINAL SALE -Q W/O CAP"),
        # budget — Sale budget has no grain source (→0); Display budget (FIX / DISP-Q) is
        # summed bottom-up from the store×maj-cat wk-wise DISP budget (see _bgt_join).
        ("CAST(0 AS decimal(18,4))", "BGT SALE_BUDGET_QTY"), ("CAST(0 AS decimal(18,4))", "BGT SALE_BUDGET_VAL"),
        (bgt_fix_expr, "BGT FIX"), (bgt_dq_expr, "BGT DISP-Q"),
        # reference (AUTO_CONTRIBUTION derived here via a store[-floor] window)
        (num("REFERENCE_REVISED_FIX"), "REFERENCE_REVISED_FIX"),
        (f"ISNULL({num('REFERENCE_REVISED_FIX')}/NULLIF(SUM({num('REFERENCE_REVISED_FIX')}) OVER ({partclause}),0),0)",
         "REFERENCE_AUTO_CONTRIBUTION_FIX"),
        # gap analysis
        (gap_fix(num("FINAL_ST_MODEL_FIX")), "AUTO  VS MODEL FIX GAP"),
        (model_pct, "AUTO  VS MODEL % GAP"), (gap_rem(model_pct), "MODEL GAP REMARKS"),
        (gap_fix("0"), "AUTO  VS BGT FIX GAP"),
        (bgt_pct, "AUTO  VS BGT % GAP"), (gap_rem(bgt_pct), "BGT GAP REMARKS"),
        (gap_fix(num("LY_SSN_F_ST_FIX")), "AUTO  VS LYSP SSN WK FIX GAP"),
        (lysp_pct, "AUTO  VS LYSP SSN WK % GAP"), (gap_rem(lysp_pct), "LYSP SSN WK GAP REMARKS"),
    ]
    sub = lambda s: s.replace("{LY}", LY).replace("{CY}", CY)
    if view == "gap":
        # D-Gap style: identity keys (in _GAP_KEYS order) + the 9 gap columns.
        keys = [(e, sub(l)) for k in _GAP_KEYS for (e, l) in spec if l == k]
        gaps = [(e, sub(l)) for (e, l) in spec if l in _GAP_LABELS]
        return keys + gaps
    # plan / report: the lean curated view (drops _HIDE_LABELS, incl. the gap cols).
    # Subdivision keeps SUB_DIV + FLR visible (its grain); the maj-cat grain keeps MAJ_CAT visible.
    if is_sub:
        hide = _HIDE_LABELS - {"SUB_DIV", "FLR"}
    elif is_flrdiv:
        hide = _HIDE_LABELS - {"FLR"}           # keep FLR (its grain); SUB_DIV stays hidden
    elif is_majcat:
        hide = _HIDE_LABELS - {"MAJ_CAT"}
    else:
        hide = _HIDE_LABELS
    # view='full' emits the WHOLE curated spec (no _HIDE_LABELS) — used by the formatted MR-ST_FLR_DIV
    # template export, which needs the capped block (FINAL_FIX_ROUNDOFF / DISPLAY_STK / REF_REMARKS …).
    # The SF store-hierarchy plans (include_bk=True: DIV/SEG/SUBDIV/FLRDIV) also show the FULL column
    # layout in the SF D-Weekly sequence — parity with /sf-gandola. The lean _HIDE_LABELS view now
    # applies only to the MSSQL df-* family (include_bk=False). Week-independent (same cols every week).
    if view == "full" or (include_bk and level in ("DIV", "SEG", "SUBDIV", "FLRDIV")):
        hide = frozenset()
    kept = [(expr, label) for expr, label in spec if label not in hide]
    # Reorder to the canonical D-Weekly sequence so every plan matches the base column order
    # (stable sort — labels absent from the canonical list keep their relative order at the end).
    kept.sort(key=lambda el: _DWEEKLY_ORDER_IX.get(el[1], len(_DWEEKLY_ORDER_IX)))
    return [(expr, sub(label)) for expr, label in kept]



# ── request models (shared across levels) ────────────────────────────────────────
class RunReq(BaseModel):
    fy: str
    week: int
    st_cd: Optional[str] = ""
    wk_cal: Optional[int] = None
    limit: int = 5000
    filters: Optional[dict] = None
    saved_by: Optional[str] = None


class RunAllReq(BaseModel):
    fy: str
    weeks: Optional[list] = None
    wk_cal: Optional[int] = None
    concurrency: Optional[int] = None
    filters: Optional[dict] = None
    saved_by: Optional[str] = None


class ResultReq(BaseModel):
    fy: str
    weeks: Optional[list] = None
    session_id: Optional[str] = None
    page: int = 1
    limit: int = 500
    sort_col: Optional[str] = None
    sort_dir: Optional[str] = "asc"
    col_filters: Optional[dict] = None
    view: Optional[str] = "plan"           # "plan" (lean) | "gap"


class ExportReq(BaseModel):
    fy: str
    weeks: Optional[list] = None
    session_id: Optional[str] = None
    split_dim: Optional[str] = None       # None | "rdc" | "cluster"
    view: Optional[str] = "plan"           # "plan" (lean) | "gap"


class AggReq(BaseModel):
    fy: str
    weeks: Optional[list] = None
    session_id: Optional[str] = None
    group_by: str = ""
    seg: Optional[str] = None
    div: Optional[str] = None
    sub_div: Optional[str] = None
    flr: Optional[str] = None
    st_cd: Optional[str] = None


class ColValuesReq(BaseModel):
    fy: str
    weeks: Optional[list] = None
    session_id: Optional[str] = None
    col: str


class CustomReq(BaseModel):
    fy: str
    weeks: Optional[list] = None
    session_id: Optional[str] = None
    group_cols: Optional[str] = None       # CSV of dims
    metric_cols: Optional[str] = None       # CSV of metrics


class SaveLogDeleteReq(BaseModel):
    ids: list


def make_router(cfg: dict) -> APIRouter:
    router = APIRouter()

    TARGET   = cfg["target"]
    SAVED    = cfg["saved"]
    SAVE_LOG = cfg["save_log"]
    SCRATCH  = cfg["scratch"]
    KEY_COLS = cfg["key_cols"]                 # e.g. ["ST_CD","DIV"]
    DIMS     = cfg["dims"]
    METRICS  = set(cfg.get("metrics") or [])   # summable cols allowed in Custom
    AGG_GROUPCOLS = cfg["agg_groupcols"]
    AGG_FILTER_COLS = cfg["agg_filter_cols"]
    ORDER_BY = cfg["order_by"]
    EXPORT_NAME = cfg["export_name"]
    SID_PREFIX = cfg["sid_prefix"]
    PREFIX = cfg["prefix"]
    LEVEL = cfg["level"]                       # "DIV" | "SEG" | "SUBDIV"
    run_engine = cfg["run"]
    target_cols = cfg["target_cols"]
    create_ddl = cfg["create_ddl"]

    _RUNALL_JOBS: dict = {}
    _KEY_JOIN = " AND ".join(f"K.{c}=S.{c}" for c in KEY_COLS)
    _KEY_LIST = ", ".join(KEY_COLS)

    # ── helpers ──────────────────────────────────────────────────────────────────
    def _new_session_id():
        return SID_PREFIX + uuid.uuid4().hex[:20]

    def _sid(v):
        return re.sub(r"[^A-Za-z0-9_\-]", "", str(v or ""))[:60]

    def _q(v):
        return "'" + str(v).replace("'", "''") + "'"

    def _wk_clause(weeks, alias="A."):
        ws = [int(w) for w in (weeks or []) if str(w).strip() != ""]
        return f" AND {alias}FY_WEEK IN ({','.join(str(w) for w in ws)})" if ws else ""

    def _obj_exists(cur, name):
        return cur.execute("SELECT OBJECT_ID(?, 'U')", (f"dbo.{name}",)).fetchone()[0] is not None

    def _ensure_tables(cur):
        if not _obj_exists(cur, SCRATCH):
            cur.execute(create_ddl(SCRATCH))
            cur.execute(f"CREATE CLUSTERED INDEX CIX_{SCRATCH}_WK ON dbo.{SCRATCH}(FY_YEAR, FY_WEEK)")
        if not _obj_exists(cur, SAVED):
            cur.execute(create_ddl(SAVED, tag_cols=True))
            cur.execute(f"CREATE CLUSTERED INDEX CIX_{SAVED}_SID ON dbo.{SAVED}(SESSION_ID, FY_WEEK)")
            cur.execute(f"CREATE INDEX IX_{SAVED}_LATEST ON dbo.{SAVED}(FY_YEAR, FY_WEEK, {_KEY_LIST}) "
                        f"INCLUDE (SAVED_AT)")
        cur.execute(f"""
            IF OBJECT_ID('dbo.{SAVE_LOG}','U') IS NULL
            CREATE TABLE dbo.{SAVE_LOG} (
                ID           INT IDENTITY(1,1) PRIMARY KEY,
                SESSION_ID   VARCHAR(60)   NOT NULL,
                FY           VARCHAR(20)   NULL,
                WEEKS        VARCHAR(1000) NULL,
                FILTER_JSON  VARCHAR(MAX)  NULL,
                ROW_COUNT    INT           NULL,
                DURATION_MS  BIGINT        NULL,
                SAVED_BY     VARCHAR(100)  NULL,
                SAVED_AT     DATETIME      NULL DEFAULT GETDATE(),
                GEN_START    DATETIME      NULL,
                GEN_END      DATETIME      NULL,
                RUN_KIND     VARCHAR(20)   NULL,
                STATUS       VARCHAR(20)   NULL
            )""")
        cur.connection.commit()

    def _snapshot_week(cur, session_id, fy, week, saved_by):
        cols = target_cols()
        collist = ", ".join(f"[{c}]" for c in cols)
        cur.execute(
            f"INSERT INTO dbo.{SAVED} (SESSION_ID, SAVED_BY, SAVED_AT, {collist}) "
            f"SELECT ?, ?, GETDATE(), {collist} FROM dbo.{SCRATCH} WITH (NOLOCK) "
            f"WHERE FY_WEEK=? AND FY_YEAR=?",
            (session_id, (saved_by or "system"), int(week), fy))
        n = cur.rowcount
        cur.connection.commit()
        return n

    def _clean_scratch_week(cur, fy, week):
        try:
            cur.execute(f"DELETE FROM dbo.{SCRATCH} WHERE FY_WEEK=? AND FY_YEAR=?", (int(week), fy))
            cur.connection.commit()
        except Exception:
            pass

    def _latest_src(fy, weeks, src_where=""):
        """Derived table yielding the LATEST snapshot row per (FY_YEAR, FY_WEEK, <key cols>)."""
        fyq = str(fy).replace("'", "''")
        wl = ",".join(str(int(w)) for w in weeks) if weeks else "NULL"
        inner = f" AND ({src_where})" if src_where else ""
        return (
            f"(SELECT S.* FROM dbo.{SAVED} S WITH (NOLOCK) JOIN ("
            f"SELECT FY_YEAR, FY_WEEK, {_KEY_LIST}, SESSION_ID FROM ("
            f"SELECT FY_YEAR, FY_WEEK, {_KEY_LIST}, SESSION_ID, ROW_NUMBER() OVER ("
            f"PARTITION BY FY_YEAR, FY_WEEK, {_KEY_LIST} "
            f"ORDER BY SAVED_AT DESC, SESSION_ID DESC) AS _RN "
            f"FROM dbo.{SAVED} WITH (NOLOCK) "
            f"WHERE FY_YEAR='{fyq}' AND FY_WEEK IN ({wl}){inner}"
            f") z WHERE z._RN = 1) K "
            f"ON K.FY_YEAR=S.FY_YEAR AND K.FY_WEEK=S.FY_WEEK AND {_KEY_JOIN} "
            f"AND K.SESSION_ID=S.SESSION_ID)"
        )

    def _write_save_log(cur, session_id, fy, weeks, row_count, duration_ms, saved_by,
                        gen_start=None, run_kind="run", status="done", filter_json="{}"):
        weeks_csv = ",".join(str(int(w)) for w in sorted({int(x) for x in (weeks or [])}))
        cur.execute(f"""
            IF EXISTS (SELECT 1 FROM dbo.{SAVE_LOG} WHERE SESSION_ID=?)
                UPDATE dbo.{SAVE_LOG}
                   SET WEEKS=?, ROW_COUNT=?, DURATION_MS=?, GEN_END=GETDATE(), STATUS=?
                 WHERE SESSION_ID=?
            ELSE
                INSERT INTO dbo.{SAVE_LOG}
                   (SESSION_ID, FY, WEEKS, FILTER_JSON, ROW_COUNT, DURATION_MS, SAVED_BY,
                    GEN_START, GEN_END, RUN_KIND, STATUS)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, GETDATE(), ?, ?)""",
            (session_id, weeks_csv, int(row_count or 0), int(duration_ms or 0), status, session_id,
             session_id, fy, weeks_csv, (filter_json or "{}"), int(row_count or 0),
             int(duration_ms or 0), (saved_by or "system"), gen_start, run_kind, status))
        cur.connection.commit()

    _BGT_KEY = "SUB_DIV" if LEVEL == "SUBDIV" else LEVEL   # PRODUCT_MASTER col to roll budget up to

    def _from_clause(fy, weeks, session_id, extra_where, needs_budget=True):
        """Plan rows (specific session or latest-per-key) LEFT JOINed to ST_MASTER (M) for
        CLUSTER/RDC/…, the week calendar (B) for WK_STRT/WK_END, and (only when the view shows
        BGT FIX / BGT DISP-Q) the bottom-up display budget (DB)."""
        joins = f"LEFT JOIN ST_MASTER M WITH (NOLOCK) ON M.ST_CD=A.ST_CD {_CAL_JOIN}"
        if needs_budget:
            joins += f" {_bgt_join(fy, _BGT_KEY)}"
        if session_id:
            return (f"dbo.{SAVED} A WITH (NOLOCK) {joins} "
                    f"WHERE A.SESSION_ID={_q(_sid(session_id))}{_wk_clause(weeks)} "
                    f"AND A.FY_YEAR={_q(fy)}{extra_where}")
        return (f"{_latest_src(fy, weeks)} A {joins} WHERE 1=1{extra_where}")

    def _result_sql(fy, weeks, session_id=None, top=None, order_by=None, extra_where="", view="plan"):
        """Curated report template for the grid AND exports. view='plan' → lean curated set;
        view='gap' → identity keys + the 9 gap columns (D-Gap style)."""
        cols = ", ".join(f"{expr} AS [{label}]"
                         for expr, label in _report_columns(LEVEL, set(target_cols()), fy, view))
        top_c = f"TOP {int(top)} " if top else ""
        ob = order_by or ORDER_BY
        frm = _from_clause(fy, weeks, session_id, extra_where, needs_budget=(view != "gap"))
        return f"SELECT {top_c}{cols} FROM {frm} ORDER BY {ob}"

    # Exports use the identical curated template.
    def _report_sql(fy, weeks, session_id=None, order_by=None, extra_where="", view="plan"):
        return _result_sql(fy, weeks, session_id=session_id, order_by=order_by,
                           extra_where=extra_where, view=view)

    # ── routes ─────────────────────────────────────────────────────────────────
    @router.get("/params")
    def params():
        return _df_params()

    @router.post("/run")
    def run(req: RunReq):
        wk_cal = req.wk_cal if req.wk_cal is not None else 13
        logger.info("[%s/run] fy=%s week=%s", PREFIX, req.fy, req.week)
        _t0 = time.time(); _gen_start = datetime.now()
        session_id = _new_session_id()
        conn0 = pyodbc.connect(build_conn_str()); cur0 = conn0.cursor()
        try:
            _ensure_tables(cur0)
        finally:
            conn0.close()
        try:
            run_engine(conn_str=build_conn_str(), base_week=req.week, base_fy_year=req.fy,
                       st_cd=(req.st_cd or ""), base_wk_cal=wk_cal, clear_existing=True,
                       filters=req.filters, target=SCRATCH)
        except SystemExit as e:
            raise HTTPException(400, str(e))
        except ValueError as e:
            raise HTTPException(400, str(e))
        except Exception as e:
            raise HTTPException(502, f"{PREFIX} engine failed: {e}")
        n = max(1, min(int(req.limit or 5000), 50000))
        conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
        try:
            snap = _snapshot_week(cur, session_id, req.fy, req.week, req.saved_by)
            _clean_scratch_week(cur, req.fy, req.week)
            cur.execute(_result_sql(req.fy, [req.week], session_id=session_id, top=n))
            cols = [c[0] for c in cur.description]
            rows = [list(r) for r in cur.fetchall()]
            _write_save_log(cur, session_id, req.fy, [req.week], snap,
                            int((time.time() - _t0) * 1000), req.saved_by,
                            gen_start=_gen_start, run_kind="run", status="done")
        finally:
            conn.close()
        return {"fy": req.fy, "week": req.week, "columns": cols, "rows": rows,
                "total": snap, "shown": len(rows), "session_id": session_id}

    def _run_one_week(job, lock, fy, wk, wk_cal, filters, session_id, saved_by):
        with lock:
            job["current_week"] = wk
        ok, last_err = False, None
        for _attempt in (1, 2, 3):
            try:
                run_engine(conn_str=build_conn_str(), base_week=wk, base_fy_year=fy,
                           base_wk_cal=(wk_cal if wk_cal is not None else 13),
                           clear_existing=True, filters=filters, target=SCRATCH)
                ok = True
                break
            except Exception as e:
                last_err = str(e)
                logger.error("[%s] job=%s week=%s failed: %s", PREFIX, job["job_id"], wk, e)
        snapped = 0
        if ok and session_id:
            try:
                c = pyodbc.connect(build_conn_str()); cur = c.cursor()
                try:
                    snapped = _snapshot_week(cur, session_id, fy, wk, saved_by)
                    _clean_scratch_week(cur, fy, wk)
                finally:
                    c.close()
            except Exception as e:
                logger.warning("[%s] job=%s week=%s snapshot failed: %s", PREFIX, job["job_id"], wk, e)
        with lock:
            if ok:
                job["done"] += 1
                job["snap_rows"] = job.get("snap_rows", 0) + snapped
            else:
                job["failed"].append({"week": wk, "error": last_err})
        return ok

    def _runall_worker(job_id, fy, weeks, wk_cal, concurrency, filters, session_id, saved_by, run_kind):
        job = _RUNALL_JOBS[job_id]
        lock = threading.Lock()
        n = max(1, min(int(concurrency or 4), 8))
        job["concurrency"] = n
        _t0 = time.time(); _gen_start = datetime.now()
        try:
            c = pyodbc.connect(build_conn_str()); cur = c.cursor()
            try:
                _ensure_tables(cur)
                _write_save_log(cur, session_id, fy, weeks, 0, 0, saved_by,
                                gen_start=_gen_start, run_kind=run_kind, status="running")
            finally:
                c.close()
        except Exception as e:
            logger.warning("[%s] job=%s save-log init failed: %s", PREFIX, job_id, e)
            session_id = None
        try:
            with ThreadPoolExecutor(max_workers=n) as ex:
                for wk in weeks:
                    ex.submit(_run_one_week, job, lock, fy, wk, wk_cal, filters, session_id, saved_by)
        except Exception as e:
            logger.error("[%s] job=%s pool error: %s", PREFIX, job_id, e)
            job["error"] = str(e)
        job["current_week"] = None
        job["status"] = "done" if not job["failed"] else "done_with_errors"
        if session_id:
            try:
                c = pyodbc.connect(build_conn_str()); cur = c.cursor()
                try:
                    _write_save_log(cur, session_id, fy, weeks, job.get("snap_rows", 0),
                                    int((time.time() - _t0) * 1000), saved_by,
                                    gen_start=_gen_start, run_kind=run_kind, status=job["status"])
                finally:
                    c.close()
            except Exception as e:
                logger.warning("[%s] job=%s save-log finalize failed: %s", PREFIX, job_id, e)

    def _start_batch(req, weeks, run_kind):
        job_id = uuid.uuid4().hex[:12]
        session_id = _new_session_id()
        _RUNALL_JOBS[job_id] = {
            "job_id": job_id, "fy": req.fy, "total": len(weeks), "done": 0,
            "current_week": None, "status": "running", "error": None, "failed": [],
            "concurrency": None, "session_id": session_id, "snap_rows": 0,
        }
        threading.Thread(target=_runall_worker,
                         args=(job_id, req.fy, weeks, req.wk_cal, req.concurrency,
                               req.filters, session_id, req.saved_by, run_kind),
                         daemon=True).start()
        return {"job_id": job_id, "total": len(weeks), "fy": req.fy, "session_id": session_id}

    @router.post("/run-all")
    def run_all(req: RunAllReq):
        conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
        try:
            cur.execute("SELECT FY_WEEK FROM TRF_WEEK_CALENDAR WHERE FY_WEEK IS NOT NULL ORDER BY FY_WEEK")
            weeks = [int(r[0]) for r in cur.fetchall()]
        finally:
            conn.close()
        if not weeks:
            raise HTTPException(400, "TRF_WEEK_CALENDAR has no weeks — cannot run all.")
        return _start_batch(req, weeks, "run-all")

    @router.post("/run-batch")
    def run_batch(req: RunAllReq):
        weeks = [int(w) for w in (req.weeks or []) if str(w).strip() != ""]
        if not weeks:
            raise HTTPException(400, "weeks is required for run-batch.")
        return _start_batch(req, weeks, "run-batch")

    @router.get("/run-all-status/{job_id}")
    def run_all_status(job_id: str):
        job = _RUNALL_JOBS.get(job_id)
        if not job:
            raise HTTPException(404, "unknown job_id")
        return job

    def _detail_where(col_filters):
        extra = ""
        for col, vals in (col_filters or {}).items():
            c = str(col).upper()
            if c in DIMS and isinstance(vals, list) and vals:
                extra += " AND A.[" + c + "] IN (" + ",".join(_q(v) for v in vals) + ")"
        return extra

    @router.post("/result")
    def result(req: ResultReq):
        if not req.fy:
            raise HTTPException(400, "fy is required")
        page = max(1, int(req.page or 1))
        limit = max(1, min(int(req.limit or 500), 5000))
        offset = (page - 1) * limit
        extra = _detail_where(req.col_filters)
        order_by = None
        sc = str(req.sort_col or "").upper()
        if sc in {c.upper() for c in target_cols()}:
            d = "DESC" if str(req.sort_dir or "asc").lower() == "desc" else "ASC"
            order_by = f"A.[{sc}] {d}, {ORDER_BY}"
        base = _result_sql(req.fy, req.weeks, session_id=req.session_id,
                           order_by=order_by, extra_where=extra, view=(req.view or "plan"))
        sql = f"{base} OFFSET {offset} ROWS FETCH NEXT {limit} ROWS ONLY"
        conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
        try:
            cur.execute(sql)
            cols = [c[0] for c in cur.description]
            rows = [list(r) for r in cur.fetchall()]
            if req.session_id:
                cnt_where = (f"WHERE A.SESSION_ID={_q(_sid(req.session_id))}{_wk_clause(req.weeks)} "
                             f"AND A.FY_YEAR={_q(req.fy)}{extra}")
                total = cur.execute(f"SELECT COUNT(*) FROM dbo.{SAVED} A WITH (NOLOCK) {cnt_where}").fetchone()[0]
            else:
                total = cur.execute(f"SELECT COUNT(*) FROM {_latest_src(req.fy, req.weeks)} A WHERE 1=1{extra}").fetchone()[0]
        finally:
            conn.close()
        return {"columns": cols, "rows": rows, "total": total, "page": page, "shown": len(rows)}

    def _stream_csv(sql, header=None):
        def _gen():
            conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
            try:
                cur.execute(sql)
                cols = [c[0] for c in cur.description]
                buf = io.StringIO(); w = csv.writer(buf)
                w.writerow(header or cols); yield buf.getvalue(); buf.seek(0); buf.truncate(0)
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
        # CSV export uses the same curated (hidden-columns-removed) set as Excel / split.
        sql = _report_sql(req.fy, req.weeks, session_id=req.session_id, view=(req.view or "plan"))
        fn = f"{EXPORT_NAME}_{req.fy}.csv"
        return StreamingResponse(_stream_csv(sql)(), media_type="text/csv",
                                 headers={"Content-Disposition": f'attachment; filename="{fn}"'})

    @router.post("/result-export-xlsx")
    def result_export_xlsx(req: ExportReq):
        if not req.fy:
            raise HTTPException(400, "fy is required")
        from openpyxl import Workbook
        sql = _report_sql(req.fy, req.weeks, session_id=req.session_id, view=(req.view or "plan"))
        tmp = tempfile.NamedTemporaryFile(prefix=f"{EXPORT_NAME}_", suffix=".xlsx", delete=False)
        tmp.close()
        conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
        SHEET_MAX = 1_000_000
        try:
            cur.execute(sql)
            cols = [c[0] for c in cur.description]
            wb = Workbook(write_only=True)
            ws = wb.create_sheet("Data1"); sheet_n = 1; ncols = len(cols)
            ws.append(cols)
            n_in_sheet = 0
            while True:
                batch = cur.fetchmany(4000)
                if not batch:
                    break
                for r in batch:
                    if n_in_sheet >= SHEET_MAX:
                        ws.freeze_panes = "A2"
                        ws.auto_filter.ref = f"A1:{_xl_col(ncols)}1"
                        sheet_n += 1; ws = wb.create_sheet(f"Data{sheet_n}"); ws.append(cols); n_in_sheet = 0
                    ws.append(["" if v is None else v for v in r]); n_in_sheet += 1
            ws.freeze_panes = "A2"
            ws.auto_filter.ref = f"A1:{_xl_col(ncols)}1"
            wb.save(tmp.name)
        finally:
            conn.close()
        fn = f"{EXPORT_NAME}_{req.fy}.xlsx"
        return FileResponse(tmp.name, filename=fn,
                            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                            background=_cleanup_bg(tmp.name))

    @router.post("/result-split-export")
    def result_split_export(req: ExportReq):
        """ZIP of one CSV per RDC (split_dim='rdc') or per CLUSTER (split_dim='cluster')."""
        if not req.fy:
            raise HTTPException(400, "fy is required")
        dim = (req.split_dim or "rdc").lower()
        split_col = "RDC_CD" if dim == "rdc" else "CLUSTER"
        # enumerate distinct split values present for this run
        conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
        try:
            if req.session_id:
                enum = (f"SELECT DISTINCT ISNULL(M.[{split_col}],'NA') FROM dbo.{SAVED} A WITH (NOLOCK) "
                        f"LEFT JOIN ST_MASTER M WITH (NOLOCK) ON M.ST_CD=A.ST_CD "
                        f"WHERE A.SESSION_ID={_q(_sid(req.session_id))}{_wk_clause(req.weeks)} AND A.FY_YEAR={_q(req.fy)}")
            else:
                enum = (f"SELECT DISTINCT ISNULL(M.[{split_col}],'NA') FROM {_latest_src(req.fy, req.weeks)} A "
                        f"LEFT JOIN ST_MASTER M WITH (NOLOCK) ON M.ST_CD=A.ST_CD")
            cur.execute(enum)
            vals = [str(r[0]) for r in cur.fetchall() if r[0] is not None]
        finally:
            conn.close()
        if not vals:
            raise HTTPException(400, "no data for this run")

        tmp = tempfile.NamedTemporaryFile(prefix=f"{EXPORT_NAME}_{dim}_", suffix=".zip", delete=False)
        tmp.close()
        conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
        try:
            with zipfile.ZipFile(tmp.name, "w", zipfile.ZIP_DEFLATED) as zf:
                for v in vals:
                    part_where = f" AND ISNULL(M.[{split_col}],'NA')={_q(v)}"
                    sql = _report_sql(req.fy, req.weeks, session_id=req.session_id, extra_where=part_where, view=(req.view or "plan"))
                    cur.execute(sql)
                    cols = [c[0] for c in cur.description]
                    buf = io.StringIO(); w = csv.writer(buf); w.writerow(cols)
                    for r in cur.fetchall():
                        w.writerow(["" if x is None else x for x in r])
                    safe = re.sub(r"[^A-Za-z0-9_\-]", "_", v) or "NA"
                    zf.writestr(f"{EXPORT_NAME}_{dim}_{safe}_{req.fy}.csv", buf.getvalue())
        finally:
            conn.close()
        fn = f"{EXPORT_NAME}_{dim}_split_{req.fy}.zip"
        return FileResponse(tmp.name, filename=fn, media_type="application/zip",
                            background=_cleanup_bg(tmp.name))

    @router.post("/saved-agg")
    def saved_agg(req: AggReq):
        gb = str(req.group_by or next(iter(AGG_GROUPCOLS))).lower()
        if gb not in AGG_GROUPCOLS:
            raise HTTPException(400, "bad group_by")
        gcols = AGG_GROUPCOLS[gb]
        drill = ""
        for key, col in AGG_FILTER_COLS.items():
            val = getattr(req, key, None)
            if val not in (None, ""):
                drill += f" AND A.{col}={_q(val)}"
        sel = ", ".join(f"A.{c}" for c in gcols)
        src = (f"dbo.{SAVED} A WITH (NOLOCK) WHERE A.SESSION_ID={_q(_sid(req.session_id))}"
               f"{_wk_clause(req.weeks)} AND A.FY_YEAR={_q(req.fy)}"
               if req.session_id else
               f"{_latest_src(req.fy, req.weeks)} A WHERE 1=1")
        conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
        try:
            cur.execute(f"""
                SELECT {sel},
                       SUM(ISNULL(A.FINAL_FIX_ROUNDOFF,0))         AS FIX_SUM,
                       SUM(ISNULL(A.DISPLAY_STK,0))                AS DISP_SUM,
                       SUM(ISNULL(A.FINAL_SALE_Q,0))               AS SALEQ_SUM,
                       SUM(ISNULL(A.FINAL_SALE_Q,0)*ISNULL(A.ASP,0)) AS SALEV_SUM,
                       SUM(ISNULL(A.ST_FIX,0))                     AS STFIX_SUM,
                       COUNT(DISTINCT A.ST_CD)                     AS STORE_COUNT
                FROM {src}{drill}
                GROUP BY {sel}
                ORDER BY FIX_SUM DESC""")
            cols = [c[0] for c in cur.description]
            out = [dict(zip(cols, r)) for r in cur.fetchall()]
        finally:
            conn.close()
        return out

    @router.post("/saved-col-values")
    def saved_col_values(req: ColValuesReq):
        col = str(req.col or "").upper()
        if col not in DIMS:
            raise HTTPException(400, "bad col")
        src = (f"dbo.{SAVED} A WITH (NOLOCK) WHERE A.SESSION_ID={_q(_sid(req.session_id))}"
               f"{_wk_clause(req.weeks)}"
               if req.session_id else
               f"{_latest_src(req.fy, req.weeks)} A WHERE 1=1")
        conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
        try:
            cur.execute(f"SELECT DISTINCT A.[{col}] FROM {src} AND A.[{col}] IS NOT NULL ORDER BY A.[{col}]")
            vals = [r[0] for r in cur.fetchall()]
        finally:
            conn.close()
        return vals

    def _custom_sql(req):
        """SELECT <group_cols>, COUNT(*) ROW_COUNT, SUM(metric)… GROUP BY <group_cols>."""
        gcols = [c.strip().upper() for c in str(req.group_cols or "").split(",") if c.strip()]
        gcols = [c for c in gcols if c in DIMS]
        if not gcols:
            gcols = [next((d for d in ("SEG", "DIV", "SUB_DIV", "ST_CD") if d in DIMS), list(DIMS)[0])]
        mcols = [c.strip().upper() for c in str(req.metric_cols or "").split(",") if c.strip()]
        mcols = [c for c in mcols if c in METRICS]
        if not mcols:
            mcols = [m for m in ("FINAL_FIX_ROUNDOFF", "DISPLAY_STK", "FINAL_SALE_Q") if m in METRICS][:3]
        gsel = ", ".join(f"A.[{c}]" for c in gcols)
        msel = ", ".join(f"SUM(ISNULL(A.[{c}],0)) AS [{c}]" for c in mcols)
        src = (f"dbo.{SAVED} A WITH (NOLOCK) WHERE A.SESSION_ID={_q(_sid(req.session_id))}"
               f"{_wk_clause(req.weeks)} AND A.FY_YEAR={_q(req.fy)}"
               if req.session_id else
               f"{_latest_src(req.fy, req.weeks)} A WHERE 1=1")
        sql = (f"SELECT {gsel}, COUNT(*) AS ROW_COUNT{(', ' + msel) if msel else ''} "
               f"FROM {src} GROUP BY {gsel} ORDER BY {gsel}")
        return sql, gcols + ["ROW_COUNT"] + mcols

    @router.post("/saved-custom")
    def saved_custom(req: CustomReq):
        if not req.fy:
            raise HTTPException(400, "fy is required")
        sql, _cols = _custom_sql(req)
        conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
        try:
            cur.execute(sql)
            cols = [c[0] for c in cur.description]
            out = [dict(zip(cols, r)) for r in cur.fetchall()]
        finally:
            conn.close()
        return out

    @router.post("/saved-custom-export")
    def saved_custom_export(req: CustomReq):
        if not req.fy:
            raise HTTPException(400, "fy is required")
        sql, _cols = _custom_sql(req)
        fn = f"{EXPORT_NAME}_custom_{req.fy}.csv"
        return StreamingResponse(_stream_csv(sql)(), media_type="text/csv",
                                 headers={"Content-Disposition": f'attachment; filename="{fn}"'})

    @router.get("/saved-log")
    def saved_log():
        conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
        try:
            _ensure_tables(cur)
            cur.execute(f"""
                SELECT ID, SESSION_ID, FY, WEEKS, FILTER_JSON, ROW_COUNT, DURATION_MS,
                       SAVED_BY, SAVED_AT, GEN_START, GEN_END, RUN_KIND, STATUS
                FROM dbo.{SAVE_LOG} WITH (NOLOCK)
                ORDER BY SAVED_AT DESC, ID DESC""")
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
    def saved_delete(req: SaveLogDeleteReq):
        ids = [int(i) for i in (req.ids or []) if str(i).strip().lstrip("-").isdigit()][:200]
        if not ids:
            raise HTTPException(400, "no ids")
        conn = pyodbc.connect(build_conn_str()); cur = conn.cursor()
        try:
            _ensure_tables(cur)
            inlist = ",".join(str(i) for i in ids)
            cur.execute(f"SELECT SESSION_ID FROM dbo.{SAVE_LOG} WHERE ID IN ({inlist})")
            sessions = [r[0] for r in cur.fetchall()]
            deleted = 0
            for sess in sessions:
                cur.execute(f"DELETE FROM dbo.{SAVED} WHERE SESSION_ID=?", (sess,))
                deleted += cur.rowcount
            cur.execute(f"DELETE FROM dbo.{SAVE_LOG} WHERE ID IN ({inlist})")
            conn.commit()
        finally:
            conn.close()
        return {"ok": True, "sessions": len(sessions), "rows_deleted": deleted}

    return router


# ── module-level helpers (no closure state) ──────────────────────────────────────
def _xl_col(n):
    """1-based column index → Excel column letters (1→A, 27→AA)."""
    s = ""
    while n > 0:
        n, r = divmod(n - 1, 26)
        s = chr(65 + r) + s
    return s


def _cleanup_bg(path):
    from starlette.background import BackgroundTask

    def _rm():
        try:
            os.unlink(path)
        except Exception:
            pass
    return BackgroundTask(_rm)
