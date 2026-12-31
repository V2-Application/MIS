"""
Snowflake MIS — PO VARIANT ARTICLE (mounted at /sf-var-po).

SOURCE since 2026-11-05: V2RETAIL.GOLD.VW_PO_PENDING_DAILY_SNAP (one row per OPEN PO line, as of
last night's snapshot) and V2RETAIL.GOLD.VW_GRC_DAILY_SNAP (one row per GRC line) - see TBL below.
Before that: BRONZE.ST_VAR_PO / ST_VAR_PO_GRC (db-scripts/515, 517) loaded by procedure.

    ST_CD | ARTICLE_NUMBER | ... || TD: PO-Q PO-V PEND-Q PEND-V | LW: ... | MTD: ... | YTD: ... || OPEN BOOK

ITS OWN PAGE AND ITS OWN TABLE, MIXED INTO NOTHING. The user asked for PO as a separate tab, so this
is not a block of the Variant Article page and not a family of the MIS report builder - those keep
reading SILVER.VW_PO_PENDING_NEW untouched. Only the two masters and the small helpers come from
sf_var_combined, the same way sf_tna borrows them.

TWO KINDS OF COLUMN, and the difference is the whole design:

    WINDOWS     TD / LW / MTD / YTD / RANGE on the PO DATE (EKKO.BEDAT), anchored on the To date.
                "TD PO-Q" is what was ORDERED that day; "MTD PEND-Q" is how much of what was ordered
                this month is still to come. A window is a set of PO lines picked by when they were
                raised - every measure in it is about those lines and nothing else.
    OPEN BOOK   every line raised on or before the To date that is still pending, whatever its PO
                date: the position, not a flow. Overdue is the part whose delivery date (EKET.EINDT)
                is before the To date.

PENDING IS AS AT THE SNAPSHOT. PEND / GR on every row - and the whole OPEN BOOK - are as at the
view's LOADED_AT (the snapshot time), not as at the To date. Picking a past To date
moves which lines are in a window; it does not rewind receipts. The page says so beside the stamp.

LW IS THE 7 DAYS ENDING ON THE TO DATE - the same rolling week the Variant Article page calls
LAST_7DAYS - not a fiscal week. One definition, read from base._window_ranges.

THE DEFAULT GRAIN IS THE VARIANT AT A SITE (ST_CD x ARTICLE_NUMBER plus its master labels), which is
what "variant article level" means on the sibling page. ST_CD is the RECEIVING plant: a purchase
order lands on a DC far more often than on a shop, and SM_ST_TYP says which.

GRC (db-scripts/517) - BRONZE.ST_VAR_PO_GRC, one row per goods-receipt line of the PO history (EKBE
VGABE = 1), signed by SHKZG, carrying its PO line's site, article and vendor. It is a second FLOW,
so its window measures range on the GRC DATE (EKBE.BUDAT), not the PO date: "MTD GRC-Q" is what was
received this month against ANY PO, however old - which is why the GRC table is loaded by receipt
date, separately from the PO table.

THE TWO TABLES MEET IN ONE UNION, never a join (_src). A PO line received in three GRCs is one PO row
and three GRC rows sharing its keys, so every grain - a variant, a vendor, one PO, one GRC number -
sums each side exactly once. Grouping by a GRC column (GRC_NUMBER, MOVEMENT) puts the PO rows in a
blank bucket, correctly: an order is not a receipt.
"""
import logging
import re
import time
from datetime import date, datetime, timedelta, timezone

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from typing import Optional

from . import sf_var_combined as base

logger = logging.getLogger(__name__)
router = APIRouter()

# SOURCE (2026-11-05, user: "change source of po and grc use this view"): the two GOLD daily-snapshot
# views, BRONZE.ST_VAR_PO / ST_VAR_PO_GRC column names over GOLD.PO_PENDING_DAILY_SNAP (Snowflake
# task 02:15 IST, latest SNAP_DATE only) and GOLD.GRC_DAILY_SNAP (task 04:00 IST). No load procedure
# any more - Snowflake refreshes both. Measured against the old tables the same day:
#   PO   OPEN LINES ONLY (PEND_QTY > 0). 121,141 open lines match the old table to the paisa; the
#        old table carried 5,743 more (Rs 66 Cr) that EKBE shows fully received but EKET-WEMNG had
#        not caught up on - the view takes GREATEST(EKBE, WEMNG), so it is the truer book. Scope is
#        EKORG 1100, BSART ZFAR/ZMKT/ZMNB/ZMNT/ZATD/ZFAB/ZSUB, lines created in the last 12 months.
#        So every "PO RAISED" measure (PO-Q / PO-V, TD/MTD/TOTAL-PO-RAISED) counts only lines still
#        open. PO_TYPE / MC_CODE / UOM are NULL, DLV_COMPLETE is always 'NO'.
#   GRC  98.5% of lines identical. PO_DATE / DELIVERY_DATE / PO_TYPE / PURCH_ORG / PGR / VENDOR_NAME /
#        PO_STATUS / DLV_COMPLETE are NULL on a receipt. ZSUB values include components.
TBL = "V2RETAIL.GOLD.VW_PO_PENDING_DAILY_SNAP"
GRC_TBL = "V2RETAIL.GOLD.VW_GRC_DAILY_SNAP"
# The Snowflake tasks that refresh them - shown on the page in place of the old load procedures.
PO_TASK = "V2RETAIL.GOLD.TASK_PO_PENDING_DAILY_SNAP (02:15 IST)"
GRC_TASK = "V2RETAIL.GOLD.TASK_GRC_DAILY_SNAP (04:00 IST)"
_IST = timezone(timedelta(hours=5, minutes=30))

# ── THE DIMENSIONS ────────────────────────────────────────────────────────────────────────────
#
# The table's own columns, and the variant labels read LIVE off the product master - the same rule
# the Variant Article page follows (see base.PROD_KEY_MAP): a re-classified article files under its
# category today, however long ago the PO was raised.
PO_DATE_DIMS = {"PO_DATE", "DELIVERY_DATE", "GRC_DATE"}
# (master column) for the variant labels. NOT prefixed PM_: on this page they ARE the grain, and the
# sibling page shows them under exactly these names, so an export of one lines up with the other.
VARIANT_PM = {
    "GEN_ART_NUMBER": "GEN_ARTICLE_NUMBER",
    # The generic's own description (2026-10-27, user: "article description is there then where
    # is generic description").
    "GEN_ART_DESC": "GEN_ARTICLE_DESC",
    "ARTICLE_DESC": "ARTICLE_DESCRIPTION",
    "COLOR": "COLOR",
    "SIZE_1": "SIZE1",
    "MAJ_CAT": "MAJOR_CATEGORY_DESCRIPTION",
    "SEG": "SEGMENT",
}
OWN_GROUPS = [
    # GEN_ARTICLE is the PO line's own generic (EKPO-SATNR); GEN_ART_NUMBER is the master's. They
    # agree wherever both exist - SATNR is blank for an article with no generic.
    ("Variant", ["ST_CD", "ARTICLE_NUMBER", "GEN_ARTICLE"] + list(VARIANT_PM)),
    ("PO", ["PO_NUMBER", "PO_LINE", "PO_TYPE", "PO_STATUS", "DLV_COMPLETE", "PO_DATE",
            "DELIVERY_DATE", "PURCH_ORG", "PGR", "MC_CODE", "UOM"]),
    ("GRC", ["GRC_DATE", "GRC_NUMBER", "GRC_LINE", "MOVEMENT"]),
    ("Vendor", ["VENDOR_CODE", "VENDOR_NAME"]),
]
OWN_DIMS = [c for _g, cols in OWN_GROUPS for c in cols if c not in VARIANT_PM]

# The two masters, prefixed as sf_tna prefixes them - SM_ on ST_CD, PM_ on ARTICLE_NUMBER - so a
# master column can never be mistaken for one of the PO's own (VENDOR_NAME is on both, and they are
# not the same vendor: the PO's is who it was placed with).
STORE_SRC_COLS = list(base.STORE_ATTRS) + ["ST_TYP"]
STORE_DIM_MAP = {f"SM_{a}": a for a in STORE_SRC_COLS}
# The product-master columns the shared base.PROD_ATTRS does not carry, so that every column of
# VW_PRODUCT_MASTER is offered here (user 2026-10-27: "show column all from store master and product
# master"). Kept local: base's list feeds the MIS builder, which treats F_/L_GRC_DATE as KPIs.
PROD_EXTRA = {"SSN": "SSN", "PAK_SZ": "PAK_SZ", "REF_ART": "REF_ART", "ATT_TYP": "ATT_TYP",
              "F_GRC_DATE": "F_GRC_DATE", "L_GRC_DATE": "L_GRC_DATE"}
PROD_DIM_MAP = {f"PM_{a}": a for a in (list(base.PROD_ATTRS) + list(base.MAP_COLS) + list(PROD_EXTRA))}
STORE_DIMS = list(STORE_DIM_MAP)
PROD_DIMS = list(PROD_DIM_MAP)

DIM_GROUPS = OWN_GROUPS + [("Store master", STORE_DIMS), ("Product master", PROD_DIMS)]
ALL_DIMS = []
for _g, _cols in DIM_GROUPS:
    for _c in _cols:
        if _c not in ALL_DIMS:
            ALL_DIMS.append(_c)

DEFAULT_DIMS = ["ST_CD", "ARTICLE_NUMBER", "GEN_ART_NUMBER", "ARTICLE_DESC", "COLOR", "SIZE_1",
                "MAJ_CAT", "SEG"]
# The page's Store / Article switch: Article is the same grain without the site.
ARTICLE_DIMS = [d for d in DEFAULT_DIMS if d != "ST_CD"]
LINE_DIMS = {"PO_NUMBER", "PO_LINE", "GRC_NUMBER", "GRC_LINE"}
GRC_DIMS = {"GRC_DATE", "GRC_NUMBER", "GRC_LINE", "MOVEMENT"}

# ── THE WINDOWS, on the PO date ───────────────────────────────────────────────────────────────
WINDOWS = ["TD", "LW", "MTD", "YTD", "RANGE"]
DEFAULT_WINDOWS = ["TD", "LW", "MTD", "YTD"]
WINDOW_NOTE = {
    "TD": "the To date itself (PO measures on the PO date, GRC measures on the GRC date)",
    "LW": "the 7 days ending on the To date",
    "MTD": "1st of the To date's month -> To date",
    "YTD": "1-Apr (fiscal year start) -> To date",
    "RANGE": "From -> To, exactly as picked",
}
# (SQL over the window's rows, label, which side). The window predicate is wrapped in by _win_sql -
# on PO_DATE for a PO measure, on GRC_DATE for a GRC one, and always on the row's own side (REC), so
# a GRC row can never be counted as a PO line. Counts stay BLANK rather than 0 where a key had no row
# in the window, so "nothing ordered" reads differently from a stored zero.
WIN_MEASURES = {
    "PO_Q":      ("t.PO_QTY", "PO-Q", "PO"),
    "PO_V":      ("t.PO_VAL", "PO-V", "PO"),
    "GR_Q":      ("t.GR_QTY", "GR-Q", "PO"),
    "PEND_Q":    ("t.PEND_QTY", "PEND-Q", "PO"),
    "PEND_V":    ("t.PEND_VAL", "PEND-V", "PO"),
    "LINES":     (None, "LINES", "PO"),
    "POS":       ("t.PO_NUMBER", "POS", "PO"),
    "GRC_Q":     ("t.GRC_QTY", "GRC-Q", "GRC"),
    "GRC_V":     ("t.GRC_VAL", "GRC-V", "GRC"),
    "GRC_LINES": (None, "GRC-LINES", "GRC"),
    "GRC_DOCS":  ("t.GRC_NUMBER || '/' || t.GRC_YEAR", "GRC-DOCS", "GRC"),
}
WIN_MEASURE_KEYS = list(WIN_MEASURES)
DEFAULT_WIN_MEASURES = ["PO_Q", "PO_V", "PEND_Q", "PEND_V", "GRC_Q", "GRC_V"]
SIDE_DATE = {"PO": "PO_DATE", "GRC": "GRC_DATE"}

# ── THE OPEN BOOK, the position as at the load ────────────────────────────────────────────────
# Every line raised ON OR BEFORE the To date with something still pending. OVD = the part whose
# delivery date is before the To date. The two dates are MIN / MAX by name.
OPEN_PERIOD = "OPEN"
OPEN_MEASURES = {
    "PEND_Q":      "SUM(IFF(t.PEND_QTY > 0, t.PEND_QTY, NULL))",
    "PEND_V":      "SUM(IFF(t.PEND_QTY > 0, t.PEND_VAL, NULL))",
    "OVD_Q":       "SUM(IFF(t.PEND_QTY > 0 AND t.DELIVERY_DATE < {to}, t.PEND_QTY, NULL))",
    "OVD_V":       "SUM(IFF(t.PEND_QTY > 0 AND t.DELIVERY_DATE < {to}, t.PEND_VAL, NULL))",
    "LINES":       "SUM(IFF(t.PEND_QTY > 0, 1, NULL))",
    "POS":         "COUNT(DISTINCT IFF(t.PEND_QTY > 0, t.PO_NUMBER, NULL))",
    "NEXT_DEL_DT": "TO_VARCHAR(MIN(IFF(t.PEND_QTY > 0, t.DELIVERY_DATE, NULL)), 'YYYY-MM-DD')",
    "LAST_PO_DT":  "TO_VARCHAR(MAX(IFF(t.REC = 'PO', t.PO_DATE, NULL)), 'YYYY-MM-DD')",
}
OPEN_LABEL = {"PEND_Q": "PEND-Q", "PEND_V": "PEND-V", "OVD_Q": "OVERDUE-Q", "OVD_V": "OVERDUE-V",
              "LINES": "LINES", "POS": "POS", "NEXT_DEL_DT": "NEXT-DEL-DT",
              "LAST_PO_DT": "LAST-PO-DT"}
OPEN_MEASURE_KEYS = list(OPEN_MEASURES)
DEFAULT_OPEN_MEASURES = ["PEND_Q", "PEND_V", "OVD_Q", "NEXT_DEL_DT"]
# The two that are DATES - never a condition, never totalled.
OPEN_TEXT = {"NEXT_DEL_DT", "LAST_PO_DT"}

# ── THE DELIVERY-MONTH SHEET (layout MONTHS, the page's default) ──────────────────────────────
#
# The user's own column list, horizontally: a band per DELIVERY month, CM (the To date's month) and
# the 11 after it, each with the same 8 columns, and the GRC TD / MTD band right after CM.
#
#   CM+k-TD-PO-RAISED-*    lines RAISED on the To date (PO date)            delivering in month k
#   CM+k-MTD-PO-RAISED-*   lines RAISED 1st of the To month -> To date       delivering in month k
#   CM+k-DEL-PEND-PO-*     still pending (MENGE - WEMNG, as at the load)    delivering in month k
#   CM+k-TOTAL-PO-RAISED-* everything raised by the To date, any PO date    delivering in month k
#   GRC-TD / GRC-MTD-*     receipts POSTED on the To date / this month (GRC date) - current month only
#
# A month is the DELIVERY date's month (EKET-EINDT), the raised split is on the PO date (EKKO-BEDAT),
# exactly as asked. A line due BEFORE the current month is in no band - the WINDOWS layout's open
# book still shows it as overdue.
LAYOUTS = ["MONTHS", "MONTHS_V", "WINDOWS"]
DEFAULT_LAYOUT = "MONTHS"
# MONTHS_V (user 2026-12-11) = the same sheet turned: one ROW per group x delivery month (BAND /
# DEL_MONTH after the group-by), the band's columns without their CM+k- prefix. Built on the MONTHS
# SQL itself, so each cell is exactly the horizontal sheet's. GRC is the current month's, so only the
# CM row carries it. A group x month with nothing in it (no PO, no plan) is not a row.
MONTH_LAYOUTS = ("MONTHS", "MONTHS_V")
V_DIMS = ["BAND", "DEL_MONTH"]
# month_label = MMM-YY (user 2026-12-31): the vertical sheet names its month DEC-26 / JAN-27 in DEL_MONTH and
# drops BAND. Off unless the report asks: V2Pulse reads VW_VAR_PO_PR_PO_MJ_RPT_V by BAND / DEL_MONTH.
MONTH_LABELS = ("MMM-YY",)
_MON = ("JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC")
MAX_DEL_MONTHS = 12
# (column suffix, the PO column summed, the PO-date window it is narrowed to - None = any PO date)
DM_MEASURES = [
    ("TD-PO-RAISED-QTY", "PO_QTY", "TD"),
    ("MTD-PO-RAISED-QTY", "PO_QTY", "MTD"),
    ("TD-PO-RAISED-VAL", "PO_VAL", "TD"),
    ("MTD-PO-RAISED-VAL", "PO_VAL", "MTD"),
    ("DEL-PEND-PO-QTY", "PEND_QTY", None),
    ("DEL-PEND-PO-VAL", "PEND_VAL", None),
    ("TOTAL-PO-RAISED-QTY", "PO_QTY", None),
    ("TOTAL-PO-RAISED-VAL", "PO_VAL", None),
]
DM_GRC_BAND = "GRC"
DM_GRC = [
    ("GRC-TD-QTY", "GRC_QTY", "TD"),
    ("GRC-MTD-QTY", "GRC_QTY", "MTD"),
    ("GRC-TD-VAL", "GRC_VAL", "TD"),
    ("GRC-MTD-VAL", "GRC_VAL", "MTD"),
]


# ── THE PLAN COLUMNS (MONTHS layout; user 2026-11-13) ─────────────────────────────────────────
#
# The user's PR-PO-MJ-RPT sheet (2026-11-13). Per delivery band, around the 8 PO columns:
#
#   <band>-INT-PR-Q    (band start) approved Purchase Plan (Monthly) LIVE, BGT_PUR_Q_INIT -
#                      AKS_GOLD.VW_MTF_PP_PLAN[_<LVL>]_LIVE ("INT" = BGT-PUR-Q-INITIAL)
#   <band>-AUTO-PR-Q   (band start) Auto PR, newest DONE run per month - AKS_GOLD.VW_AUTO_PR_<LVL>_LIVE
#   AUTO-GRC-Q / -V    (GRC block, after GRC-MTD-QTY) placeholders, 0 - user: "just create column
#                      default value is 0"
#   <band>-OTB-Q       (band end; CM's after the GRC block) open-to-buy against INT-PR
#   <band>-AUTO-OTB-Q  the same against AUTO-PR
#
#   CM-OTB-Q        = INT-PR - DEL-PEND - MAX(GRC-MTD, 0)        receipts this month cover this month
#   CM-AUTO-OTB-Q   = AUTO-PR - DEL-PEND - MAX(AUTO-GRC-Q, 0)
#   CM+k-OTB-Q      = MIN(CM+(k-1)-OTB-Q, 0) + INT-PR - DEL-PEND  only an EXCESS carries forward
#                     (user: MIN(U,0)); a month still short keeps its need in its own month
#
# BGT_PUR_Q_INIT is the GROSS need: the engine adds the month's DEL_PEND back in
# (algorithms/purchase_plan_month.py col 27), so subtracting today's pending is its own PO-to-raise
# (col 28/29) against the live book.
#
# The plan is RDC 'CO' (company) x MAJ_CAT (x one level value) x month, in THOUSANDS (x1000 here).
# It is REPEATED on every row (user's choice): a row carries the plan of each distinct plan key its
# lines fall in - a variant row its category's (or category x size's ...) plan. So the plan columns
# do NOT add down the sheet; the totals strip sums the DISTINCT keys in scope instead. DEL-PEND and
# GRC-MTD inside OTB are taken at the same key, company-wide and unfiltered - never the row's own,
# or a variant row would read category plan minus one variant's PO. At MAJ CAT grain with no filter
# they ARE the row's own K / P columns, exactly the sheet's formula.
#
# Level -> product-master column the plan's value is keyed on (the Auto Sale grid's own columns,
# planning-service autoSaleGrid.js LEVELS; % of pending qty whose key the plan has, Dec-26 bands):
# MAJ 90, SZ NEW_SIZE_DESC 90, SEG RANGE_SEGMENT 89, VND VENDOR_CODE 57 PP / 81 PR, YRN 77, FIT 76,
# CLR COLOR_CODE 51 PP / 60 PR. WEAVE is left out (M_FAB matches 12-18%) until its column is fixed.
PLAN_PP_TBL = "V2RETAIL.AKS_GOLD.VW_MTF_PP_PLAN_LIVE"
PLAN_PP_SUB_TBL = "V2RETAIL.AKS_GOLD.VW_MTF_PP_PLAN_SUB_LIVE"
PLAN_PR_TBL = "V2RETAIL.AKS_GOLD.VW_AUTO_PR_LIVE"
PLAN_UNIT = 1000


def _nv(e):
    return f"COALESCE(NULLIF(UPPER(TRIM(({e})::VARCHAR)), ''), 'NA')"


def _gac(ga, clr):
    """planning-service utils/gacKey.js gacSql - the key Auto PR's GAC level is saved on."""
    return f"UPPER(LTRIM(TRIM(({ga})::VARCHAR), '0')) || ' | ' || {_nv(clr)}"


# level: (label, PO-side key value over pm, PP has it)
PLAN_LEVELS = {
    "MAJ": ("MAJ CAT", None, True),
    "SZ":  ("Size", _nv("pm.NEW_SIZE_DESC"), True),
    "SEG": ("Segment", _nv("pm.REG_SEG"), True),
    "VND": ("Vendor", f"LTRIM({_nv('pm.VENDOR_CODE')}, '0')", True),
    "YRN": ("Fabric MVGR (Yarn)", _nv("pm.M_FAB_MAIN_MVGR_2"), True),
    "FIT": ("Fit", _nv("pm.M_FIT"), True),
    "CLR": ("Colour", _nv("pm.COLOR_CODE"), True),
    "GAC": ("Gen-Art x Colour", _gac("pm.GEN_ART_NUMBER", "pm.COLOR_CODE"), False),
}
PLAN_OFF = "OFF"
# (column suffix, plan CTE prefix). HEAD before a band's PO columns, TAIL after (CM's after GRC).
PLAN_HEAD = [("INT-PR-Q", "PP"), ("AUTO-PR-Q", "PR")]
# User 2026-12-11: the sheet's full OTB tail. OTB-Q (= OTB-QTY) and AUTO-OTB-Q (= AUTO-OTB-QTY) are
# real; the rest are placeholders, 0 ("ZERO"), until their formulas are given.
PLAN_TAIL = [("OTB-Q", "OP"), ("OTB-MAP", "ZERO"), ("OTB-VAL", "ZERO"), ("OPT-CNT", "ZERO"),
             ("AUTO-OTB-Q", "OR"), ("AUTO-OTB-VAL", "ZERO"), ("AUTO-OPT-CNT", "ZERO"),
             ("DC-SHORT-QTY", "ZERO"), ("DC-SHORT-VAL", "ZERO"), ("DC-SH-OPT-CNT", "ZERO")]
# The GRC block's two placeholders, inserted after GRC-MTD-QTY; "ZERO" = a literal 0.
PLAN_GRC = [("AUTO-GRC-Q", "ZERO"), ("AUTO-GRC-V", "ZERO")]
PLAN_GRC_AFTER = "GRC-MTD-QTY"
AUTO_GRC_Q = 0   # what CM-AUTO-OTB-Q subtracts - the AUTO-GRC-Q placeholder's value


def _plan_key_po(lvl):
    """The PO line's plan key, or NULL when the master has no category (it then carries no plan)."""
    mc = "UPPER(TRIM(pm.MAJ_CAT::VARCHAR))"
    v = PLAN_LEVELS[lvl][1]
    return f"NULLIF({mc}, '')" if v is None else f"NULLIF({mc}, '') || '|' || {v}"


def _plan_cte(lvl, b, bands, mtd_lo):
    """`plan` CTE: one row per plan key - per band PP_i / PR_i (plan) KP_i (pending due), KG (GRC
    posted this month), and the OTB chain OP_i / OR_i, all in units."""
    mc = "UPPER(TRIM(MAJ_CAT))"
    vkey = (lambda c: mc) if lvl == "MAJ" else (
        lambda c: f"{mc} || '|' || " + (f"LTRIM({_nv(c)}, '0')" if lvl == "VND" else _nv(c)))
    parts = []
    if PLAN_LEVELS[lvl][2]:
        if lvl == "MAJ":
            parts.append(f"SELECT 'PP' S, {vkey(None)} K, MONTH_DATE M, BGT_PURCHASE_INITIAL * {PLAN_UNIT} Q "
                         f"FROM {PLAN_PP_TBL}")
        else:
            parts.append(f"SELECT 'PP' S, {vkey('SUB_VALUE')} K, MONTH_DATE M, "
                         f"BGT_PURCHASE_INITIAL * {PLAN_UNIT} Q FROM {PLAN_PP_SUB_TBL} WHERE LEVEL = '{lvl}'")
    pr_key = vkey(None) if lvl == "MAJ" else (
        f"{mc} || '|' || UPPER(TRIM(GRID_VALUE))" if lvl == "GAC" else vkey("GRID_VALUE"))
    parts.append(f"SELECT 'PR' S, {pr_key} K, MONTH_DATE M, BGT_PUR_Q_INIT * {PLAN_UNIT} Q "
                 f"FROM {PLAN_PR_TBL} WHERE GRID_LEVEL = '{lvl}'")
    parts.append(f"SELECT 'KP' S, {_plan_key_po(lvl)} K, DATE_TRUNC('MONTH', t.DELIVERY_DATE) M, "
                 f"t.PEND_QTY Q FROM {TBL} t{_lookups({'sm': False, 'pm': True})} "
                 f"WHERE t.PEND_QTY > 0 AND t.PO_DATE <= '{b}'::DATE AND t.DELIVERY_DATE "
                 f"BETWEEN '{bands[0][1]}'::DATE AND '{bands[-1][2]}'::DATE")
    parts.append(f"SELECT 'KG' S, {_plan_key_po(lvl)} K, NULL::DATE M, t.GRC_QTY Q "
                 f"FROM {GRC_TBL} t{_lookups({'sm': False, 'pm': True})} "
                 f"WHERE t.GRC_DATE BETWEEN '{mtd_lo}'::DATE AND '{b}'::DATE")
    piv = ["SUM(IFF(S = 'KG', Q, NULL)) AS KG"]
    for i, (_band, s, _e) in enumerate(bands):
        for src in ("PP", "PR", "KP"):
            piv.append(f"SUM(IFF(S = '{src}' AND M = '{s}'::DATE, Q, NULL)) AS {src}_{i}")
    inner = (f"SELECT K, {', '.join(piv)} FROM ({' UNION ALL '.join(parts)}) "
             f"WHERE K IS NOT NULL GROUP BY K")
    # OTB per KEY, so over-buying one size never hides a shortage in another. A key the plan has no
    # line for is plan 0 (pending on it = bought outside the plan, negative OTB) - but only in a month
    # the source planned at all (N<src>_i, counted over every key); a month nobody planned (Auto PR
    # past its horizon) stays blank.
    flags = ", ".join(f"COUNT({src}_{i}) OVER () AS N{src}_{i}"
                      for i in range(len(bands)) for src in ("PP", "PR"))
    otb = []
    for i in range(len(bands)):
        for src, out, grc in (("PP", "OP", "GREATEST(NVL(KG, 0), 0)"), ("PR", "OR", str(AUTO_GRC_Q))):
            # CM: plan - pending - MAX(GRC, 0); CM+k: MIN(prev OTB, 0) + plan - pending.
            carry = grc if i == 0 else f"-LEAST(NVL({out}_{i - 1}, 0), 0)"
            otb.append(f"IFF(N{src}_{i} > 0, NVL({src}_{i}, 0) - NVL(KP_{i}, 0) - {carry}, NULL) "
                       f"AS {out}_{i}")
    inner = f"SELECT p.*, {flags} FROM ({inner}) p"
    # Each OTB reads the previous one by its alias - Snowflake resolves an alias defined earlier in
    # the same SELECT list.
    return f"plan AS (SELECT p.*, {', '.join(otb)} FROM ({inner}) p)"


def _plan_level(req):
    lv = str(getattr(req, "plan_level", None) or PLAN_OFF).strip().upper()
    if lv != PLAN_OFF and lv not in PLAN_LEVELS:
        raise HTTPException(400, f"unknown plan level '{lv}' - {' / '.join([PLAN_OFF] + list(PLAN_LEVELS))}")
    return lv


def _month_add(d, k):
    y, m = divmod(d.month - 1 + k, 12)
    return date(d.year + y, m + 1, 1)


def dm_bands(b, months):
    """[(band, first day, last day)] - CM, CM+1 ... CM+(months-1), on the To date's month."""
    cm = date.fromisoformat(b).replace(day=1)
    out = []
    for k in range(months):
        s = _month_add(cm, k)
        e = _month_add(cm, k + 1) - timedelta(days=1)
        out.append(("CM" if k == 0 else f"CM+{k}", s.isoformat(), e.isoformat()))
    return out

SEARCH_OWN = ["PO_NUMBER", "VENDOR_NAME", "VENDOR_CODE"]

MAX_LIMIT = 5_000
MAX_ROWS = 500_000
XLSX_MAX_ROWS = 1_048_574
MAX_VALUES = 2_000
# The load is a delete + insert over a ~0.9M-line year in ~6 s, so the cap is about a typo, not cost.
MAX_LOAD_DAYS = 800
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_OPS = {">": ">", ">=": ">=", "<": "<", "<=": "<=", "=": "=", "!=": "<>"}
_PARAMS_TTL_S = 10 * 60
_params_cache = {"at": 0.0, "data": None}


def _today():
    return datetime.now(_IST).date().isoformat()


def _yesterday():
    """The default To date: the last full day the nightly snapshot covers."""
    return (datetime.now(_IST).date() - timedelta(days=1)).isoformat()


def col_name(period, m):
    """'MTD PO-Q' - the window, one space, the measure label. One space because the export and the
    page both split on it to band the window above its block, exactly as sf_tna bands a stage."""
    lab = OPEN_LABEL[m] if period == OPEN_PERIOD else WIN_MEASURES[m][1]
    return f"{period} {lab}"


def _dim_expr(d):
    """(SQL, needs store master, needs product master) for one dimension."""
    if d in PO_DATE_DIMS:
        return f"TO_VARCHAR(t.{d}, 'YYYY-MM-DD')", False, False
    if d in VARIANT_PM:
        return f"TRIM(pm.{d}::VARCHAR)", False, True
    if d in STORE_DIM_MAP:
        return f"TRIM(sm.{STORE_DIM_MAP[d]}::VARCHAR)", True, False
    if d in PROD_DIM_MAP:
        return f"TRIM(pm.{PROD_DIM_MAP[d]}::VARCHAR)", False, True
    if d in OWN_DIMS:
        return f"TRIM(t.{d}::VARCHAR)", False, False
    raise HTTPException(400, f"unknown dimension '{d}'")


def _lookups(need):
    """The master joins the request actually names - each QUALIFYed to one row per key, so no join
    can fan a PO quantity out."""
    sql = ""
    if need["sm"]:
        sql += (f" LEFT JOIN (SELECT TRIM(ST_CD) ST_CD, {', '.join(STORE_SRC_COLS)} "
                f"FROM {base.STORE_TBL} QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) "
                f"ORDER BY UPDATED_AT DESC NULLS LAST) = 1) sm ON sm.ST_CD = t.ST_CD")
    if need["pm"]:
        cols = ", ".join(f"v.{src} AS {alias}" for alias, src in
                         {**VARIANT_PM, **base.PROD_ATTR_MAP, **base.MAP_ATTR_MAP,
                          **PROD_EXTRA}.items())
        sql += (f" LEFT JOIN (SELECT TRY_TO_NUMBER(v.ARTICLE_NUMBER) ARTICLE_NUMBER, {cols} "
                f"FROM {base.PROD_NOM_TBL} v WHERE TRY_TO_NUMBER(v.ARTICLE_NUMBER) IS NOT NULL "
                f"QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(v.ARTICLE_NUMBER) "
                f"ORDER BY v.ARTICLE_CREATION_DATE DESC NULLS LAST) = 1) pm "
                f"ON pm.ARTICLE_NUMBER = t.ARTICLE_NUMBER")
    return sql


def _pick(requested, universe, default):
    if requested is None:
        return list(default)
    want = {str(x).strip().upper() for x in requested}
    return [x for x in universe if x in want]


def _dims(requested):
    """The grain in PICK order - the page's Group by is ordered, and the sibling page keeps the
    reader's order too."""
    want = []
    for d in requested or []:
        du = str(d).strip().upper()
        if du and du not in want:
            want.append(du)
    if not want:
        return list(DEFAULT_DIMS)
    unknown = [d for d in want if d not in ALL_DIMS]
    if unknown:
        raise HTTPException(400, f"unknown dimension(s): {', '.join(unknown)}")
    return want


def _anchor(from_date, to_date):
    """(from, to) as ISO strings. To defaults to YESTERDAY (IST) - the snapshot is taken at 02:15
    IST, so today's POs are never in it yet and a today anchor showed TD PO raised as blank
    (user 2026-11-11). From defaults to the To date's FY start, so a bare page load is a real YTD
    rather than a one-day sliver."""
    b = str(to_date or "").strip() or _yesterday()
    if not _DATE_RE.match(b):
        raise HTTPException(400, "toDate must be a date in YYYY-MM-DD form")
    a = str(from_date or "").strip() or base._window_ranges(b)["YTD"][0].isoformat()
    if not _DATE_RE.match(a):
        raise HTTPException(400, "fromDate must be a date in YYYY-MM-DD form")
    if a > b:
        raise HTTPException(400, f"fromDate ({a}) is after toDate ({b})")
    return a, b


def window_ranges(a, b):
    """{window: (start, end)} as ISO strings. TD / LW / MTD / YTD are the sibling page's own
    arithmetic (base._window_ranges - LW is its LAST_7DAYS), RANGE is the picked From -> To."""
    w = base._window_ranges(b)
    out = {"TD": w["TD"], "LW": w["LAST_7DAYS"], "MTD": w["MTD"], "YTD": w["YTD"]}
    out = {k: (s.isoformat(), e.isoformat()) for k, (s, e) in out.items()}
    out["RANGE"] = (a, b)
    return out


def _win_sql(m, lo, hi):
    src, _lab, side = WIN_MEASURES[m]
    pred = (f"t.REC = '{side}' AND t.{SIDE_DATE[side]} BETWEEN '{lo}'::DATE AND '{hi}'::DATE")
    if src is None:
        return f"SUM(IFF({pred}, 1, NULL))"
    if m in ("POS", "GRC_DOCS"):
        return f"COUNT(DISTINCT IFF({pred}, {src}, NULL))"
    return f"ROUND(SUM(IFF({pred}, {src}, NULL)),2)"


def _open_sql(m, b):
    e = OPEN_MEASURES[m].replace("{to}", f"'{b}'::DATE")
    return e if m in OPEN_TEXT or m in ("LINES", "POS") else f"ROUND({e},2)"


def _filter_sql(filters, need):
    """{DIM: [values]} as WHERE terms - ANDed across dimensions, ORed within one, '(blank)' meaning
    empty. The MIS contract, as sf_tna carries it."""
    out = []
    for d, vals in (filters or {}).items():
        du = str(d).strip().upper()
        if du not in ALL_DIMS:
            continue
        clean = [str(v) for v in (vals or []) if str(v).strip() != ""]
        if not clean:
            continue
        expr, sm, pm = _dim_expr(du)
        need["sm"] = need["sm"] or sm
        need["pm"] = need["pm"] or pm
        lits = [v for v in clean if v != "(blank)"]
        parts = []
        if lits:
            parts.append(f"{expr} IN (" + ", ".join(base._q(v) for v in lits) + ")")
        if "(blank)" in clean:
            parts.append(f"NVL({expr},'') = ''")
        out.append("(" + " OR ".join(parts) + ")")
    return out


def _search_sql(search, need):
    """Free text over the article number, its description and the PO / vendor - the description is
    the master's, so a search pulls the product master in."""
    s = str(search or "").strip()
    if not s:
        return []
    need["pm"] = True
    like = base._q("%" + s + "%")
    cols = ["t.ARTICLE_NUMBER::VARCHAR", "pm.ARTICLE_DESC", "pm.GEN_ART_NUMBER::VARCHAR"] \
        + [f"t.{c}::VARCHAR" for c in SEARCH_OWN]
    return ["(" + " OR ".join(f"UPPER(NVL({c},'')) LIKE UPPER({like})" for c in cols) + ")"]


# The columns both sides of the union carry, in one order. A side lacking one projects a typed NULL.
_SRC_KEYS = ["ST_CD", "ARTICLE_NUMBER", "GEN_ARTICLE", "PO_NUMBER", "PO_TYPE", "PO_STATUS",
             "DLV_COMPLETE", "PO_DATE", "DELIVERY_DATE", "PURCH_ORG", "PGR", "MC_CODE", "UOM",
             "VENDOR_CODE", "VENDOR_NAME"]
_PO_ONLY = {"PO_QTY": "NUMBER(18,3)", "PO_VAL": "NUMBER(18,2)", "GR_QTY": "NUMBER(18,3)",
            "PEND_QTY": "NUMBER(18,3)", "PEND_VAL": "NUMBER(18,2)"}
_GRC_ONLY = {"GRC_DATE": "DATE", "GRC_NUMBER": "VARCHAR", "GRC_YEAR": "VARCHAR",
             "GRC_LINE": "NUMBER(6,0)", "MOVEMENT": "VARCHAR", "GRC_QTY": "NUMBER(18,3)",
             "GRC_VAL": "NUMBER(18,2)"}


def _branch(side, where):
    tbl = TBL if side == "PO" else GRC_TBL
    cols = [f"'{side}' AS REC"] + [f"x.{c}" for c in _SRC_KEYS] + ["x.PO_ITEM AS PO_LINE"]
    for c, typ in _PO_ONLY.items():
        cols.append(f"x.{c}" if side == "PO" else f"NULL::{typ} AS {c}")
    for c, typ in _GRC_ONLY.items():
        cols.append(f"x.{c}" if side == "GRC" else f"NULL::{typ} AS {c}")
    return f"SELECT {', '.join(cols)} FROM {tbl} x WHERE {' AND '.join(where)}"


def _src(a, b, wins, meas, open_meas):
    """The row source, as one aliasable subquery: the PO lines and the GRC lines the request needs,
    each narrowed to its own date before the union - so a TD-only page never reads the year.

      PO side   raised by the To date, and inside the widest PO window or (open book) still pending
      GRC side  posted inside the widest window, only when a GRC measure is picked"""
    rng = window_ranges(a, b)
    lo = min(rng[w][0] for w in wins) if wins else None
    po_m = [m for m in meas if WIN_MEASURES[m][2] == "PO"] if wins else []
    grc_m = [m for m in meas if WIN_MEASURES[m][2] == "GRC"] if wins else []
    parts = []
    if po_m or open_meas or not grc_m:
        w = [f"x.PO_DATE <= '{b}'::DATE"]
        alt = []
        if po_m:
            alt.append(f"x.PO_DATE >= '{lo}'::DATE")
        if open_meas:
            alt.append("x.PEND_QTY > 0")
        if alt:
            w.append("(" + " OR ".join(alt) + ")")
        parts.append(_branch("PO", w))
    if grc_m:
        parts.append(_branch("GRC", [f"x.GRC_DATE BETWEEN '{lo}'::DATE AND '{b}'::DATE"]))
    return "(" + " UNION ALL ".join(parts) + ")"


def _src_all(b):
    """Both sides up to the To date - what a filter panel lists values from."""
    return ("(" + _branch("PO", [f"x.PO_DATE <= '{b}'::DATE"]) + " UNION ALL "
            + _branch("GRC", [f"x.GRC_DATE <= '{b}'::DATE"]) + ")")


def _dm_src(b, bands, mtd_lo):
    """The MONTHS layout's rows: PO lines raised by the To date that DELIVER inside the bands, and the
    GRC lines posted this month (the only GRC the sheet shows)."""
    return ("(" + _branch("PO", [f"x.PO_DATE <= '{b}'::DATE",
                                 f"x.DELIVERY_DATE BETWEEN '{bands[0][1]}'::DATE "
                                 f"AND '{bands[-1][2]}'::DATE"])
            + " UNION ALL "
            + _branch("GRC", [f"x.GRC_DATE BETWEEN '{mtd_lo}'::DATE AND '{b}'::DATE"]) + ")")


def _dm_columns(b, months, rng):
    """(blocks, [(name, sql)], ranges) for the MONTHS layout, in the user's column order."""
    bands = dm_bands(b, months)
    blocks, out, ranges = {}, [], {}
    for i, (band, s, e) in enumerate(bands):
        blocks[band] = []
        ranges[band] = (s, e)
        for suf, colm, win in DM_MEASURES:
            pred = f"t.REC = 'PO' AND t.DELIVERY_DATE BETWEEN '{s}'::DATE AND '{e}'::DATE"
            if win:
                lo, hi = rng[win]
                pred += f" AND t.PO_DATE BETWEEN '{lo}'::DATE AND '{hi}'::DATE"
            name = f"{band}-{suf}"
            blocks[band].append(name)
            out.append((name, f"ROUND(SUM(IFF({pred}, t.{colm}, NULL)),2)"))
        if i == 0:
            blocks[DM_GRC_BAND] = []
            ranges[DM_GRC_BAND] = rng["MTD"]
            for name, colm, win in DM_GRC:
                lo, hi = rng[win]
                pred = f"t.REC = 'GRC' AND t.GRC_DATE BETWEEN '{lo}'::DATE AND '{hi}'::DATE"
                blocks[DM_GRC_BAND].append(name)
                out.append((name, f"ROUND(SUM(IFF({pred}, t.{colm}, NULL)),2)"))
    return blocks, out, ranges, bands


class PoReq(BaseModel):
    layout: Optional[str] = None           # MONTHS (the delivery-month sheet) / WINDOWS
    months: Optional[int] = None           # MONTHS: how many delivery months, CM first; default 12
    month_label: Optional[str] = None      # MONTHS_V: MMM-YY = one month column, DEC-26; default BAND + 2026-12
    plan_level: Optional[str] = None       # MONTHS: OFF (default - old reports unchanged) / MAJ / SZ ...
    group_by: Optional[list] = None        # default ST_CD x the variant labels
    windows: Optional[list] = None         # default TD / LW / MTD / YTD
    measures: Optional[list] = None        # per window; default PO-Q PO-V PEND-Q PEND-V GRC-Q GRC-V
    open_measures: Optional[list] = None   # the open book; default PEND / OVERDUE / next delivery
    filters: Optional[dict] = None         # {DIM: [values]}
    conditions: Optional[list] = None      # [{field, op, value}] - HAVING on a shown number
    from_date: Optional[str] = None        # RANGE start; default the To date's FY start
    to_date: Optional[str] = None          # the anchor; default today (IST)
    search: Optional[str] = None
    page: int = 1
    limit: int = 200
    sort_col: Optional[str] = None
    sort_dir: Optional[str] = "asc"


class ValuesReq(BaseModel):
    dim: Optional[str] = None
    columns: Optional[list] = None         # several = the combinations that occur (folder dumps)
    group_by: Optional[list] = None        # with count_grain: the sheet's grain (None = default)
    count_grain: Optional[bool] = None     # counts = rows on the SHEET, not PO lines
    filters: Optional[dict] = None
    from_date: Optional[str] = None
    to_date: Optional[str] = None
    search: Optional[str] = None


def layout_of(req):
    """MONTHS unless asked otherwise - but a request that names windows / open-book columns and no
    layout (a report saved before the sheet existed) keeps the WINDOWS grid it was built on."""
    lay = str(getattr(req, "layout", None) or "").strip().upper()
    if lay in LAYOUTS:
        return lay
    if lay:
        raise HTTPException(400, f"unknown layout '{lay}' - {' / '.join(LAYOUTS)}")
    if req.windows or req.measures or req.open_measures:
        return "WINDOWS"
    return DEFAULT_LAYOUT


def _mmm_yy(iso):
    """'2026-12-01' -> 'DEC-26'."""
    return f"{_MON[int(iso[5:7]) - 1]}-{iso[2:4]}"


def _build_v(req):
    """MONTHS_V: the MONTHS sheet (no conditions, no sort) as a CTE, unpivoted a band per row. The
    conditions, sort and paging then run on the turned rows, over the band-less column names."""
    inner_req = req.model_copy(update={"layout": "MONTHS", "conditions": None,
                                       "sort_col": None, "sort_dir": "asc"})
    isql, _c, itotals, _cols, dims, iblocks, inum, a, b, irng, _w = _build(inner_req)
    bands = [w for w in iblocks if w != DM_GRC_BAND]
    plan_on = _plan_level(req) != PLAN_OFF
    q = lambda n: '"' + n + '"'  # noqa: E731

    # The turned columns, in the band's own order: plan head, the 8 PO columns, GRC (CM only), OTB.
    head = [s for s, _p in PLAN_HEAD] if plan_on else []
    po_cols = [s for s, _c2, _w2 in DM_MEASURES]
    grc_cols = list(iblocks.get(DM_GRC_BAND, []))
    tail = [s for s, _p in PLAN_TAIL] if plan_on else []
    if plan_on:   # CM's OTB sits in the GRC block in MONTHS; here it is the OTB block's
        grc_cols = [c for c in grc_cols if c not in {f"CM-{s}" for s in tail}]
    blocks = {}
    if head:
        blocks["PLAN"] = head
    blocks["PO"] = po_cols
    if grc_cols:
        blocks[DM_GRC_BAND] = grc_cols
    if tail:
        blocks["OTB"] = tail
    meas = [c for blk in blocks.values() for c in blk]
    zero = {n for n, _p in PLAN_GRC} | {n for n, p in PLAN_TAIL if p == "ZERO"}

    # One read of h, crossed with the month list - h is the whole plan sheet, and a UNION of twelve
    # SELECTs over it made Snowflake build it twelve times.
    named = str(req.month_label or "").strip().upper() in MONTH_LABELS
    mtext = _mmm_yy if named else (lambda iso: iso[:7])
    v_dims = ["DEL_MONTH"] if named else V_DIMS
    mlist = ", ".join(f"({i}, '{band}', '{mtext(irng[band][0])}')" for i, band in enumerate(bands))
    sel = [f"h.{q(d)}" for d in dims] + ['m.B AS "BAND"', 'm.D AS "DEL_MONTH"', 'm.I AS "__MI"']
    for c in meas:
        if c in grc_cols:
            sel.append(f"IFF(m.I = 0, h.{q(c)}, NULL) AS {q(c)}")
        else:
            sel.append("DECODE(m.I, " + ", ".join(f"{i}, h.{q(f'{band}-{c}')}"
                                                  for i, band in enumerate(bands)) + f") AS {q(c)}")
    months = [f"SELECT {', '.join(sel)} FROM h CROSS JOIN (VALUES {mlist}) m(I, B, D)"]
    # Keep a group x month only when something in it is there (the AUTO-GRC zeros do not count).
    live = [c for c in meas if c not in zero]
    keep = "(" + " OR ".join(f"{q(c)} IS NOT NULL" for c in live) + ")"

    where = [keep]
    for c in (req.conditions or []):
        field = str((c or {}).get("field") or "").strip()
        op = str((c or {}).get("op") or ">").strip()
        raw = (c or {}).get("value")
        if not field or raw in (None, ""):
            continue
        if op not in _OPS:
            raise HTTPException(400, f"unknown operator '{op}'")
        if field not in meas:
            raise HTTPException(400, f"'{field}' is not a number on this sheet - a condition tests "
                                     f"one of the month columns shown.")
        try:
            val = float(raw)
        except (TypeError, ValueError):
            raise HTTPException(400, f"the condition on {field} needs a number, got '{raw}'")
        where.append(f"NVL({q(field)}, 0) {_OPS[op]} {val}")   # blank reads as 0, as shown

    out_dims = list(dims) + v_dims
    cols = out_dims + meas
    with_ = f"WITH h AS ({isql}), v AS ({' UNION ALL '.join(months)})"
    frm = f"FROM v WHERE {' AND '.join(where)}"
    sc = str(req.sort_col or "")
    direction = "DESC" if str(req.sort_dir or "").lower() == "desc" else "ASC"
    base_order = ", ".join([q(d) for d in dims] + ['"__MI"'])
    if sc == "DEL_MONTH" or sc == "BAND":
        order = f'"__MI" {direction}, ' + ", ".join(q(d) for d in dims)
    elif sc in cols:
        order = f"{q(sc)} {direction} NULLS LAST, {base_order}"
    else:
        order = base_order
    # User 2026-12-11: an empty cell reads 0, never blank (page and export alike). The keep test above
    # still runs on the raw NULLs, so a month with nothing in it is still no row.
    out_sel = [q(d) for d in out_dims] + [f"NVL({q(c)}, 0) AS {q(c)}" for c in meas]
    sql = f"{with_} SELECT {', '.join(out_sel)} {frm} ORDER BY {order}"
    count_sql = f"{with_} SELECT COUNT(*) {frm}"

    # TOTALS. The PO / GRC columns are sums, so the total is the sum of the turned rows. The plan
    # columns repeat on every row of their key, so theirs is the MONTHS sheet's distinct-key total
    # (its last totals query), added up across the bands.
    plan_set = set(head + tail)
    flow = [c for c in meas if c not in plan_set and c not in zero]
    totals = [f"{with_} SELECT " + ", ".join(f"ROUND(SUM({q(c)}), 2) AS {q(c)}" for c in flow)
              + f" {frm}"]
    if plan_on and itotals:
        ptot = ", ".join(
            "ROUND(" + " + ".join(f"NVL(t.{q(f'{band}-{c}')}, 0)" for band in bands) + f", 2) AS {q(c)}"
            for c in head + tail)
        totals.append(f"WITH t AS ({itotals[-1]}) SELECT {ptot}, "
                      + ", ".join(f"0 AS {q(n)}" for n, _p in PLAN_GRC) + " FROM t")
    rng = {"PLAN": (irng[bands[0]][0], irng[bands[-1]][1]),
           "PO": (irng[bands[0]][0], irng[bands[-1]][1]),
           DM_GRC_BAND: irng[DM_GRC_BAND],
           "OTB": (irng[bands[0]][0], irng[bands[-1]][1])}
    return sql, count_sql, totals, cols, out_dims, blocks, meas, a, b, rng, list(blocks)


def _build(req):
    """(sql, count_sql, totals_sql, columns, dims, blocks, numeric columns, a, b, ranges, bands).
    MONTHS blocks carry the full column names; WINDOWS blocks the labels under '<window> '."""
    if layout_of(req) == "MONTHS_V":
        return _build_v(req)
    dims = _dims(req.group_by)
    layout = layout_of(req)
    a, b = _anchor(req.from_date, req.to_date)
    rng = window_ranges(a, b)
    plan_lvl = _plan_level(req) if layout == "MONTHS" else PLAN_OFF
    bands = []
    if layout == "MONTHS":
        wins, meas, omeas = [], [], []
        months = max(1, min(int(req.months or MAX_DEL_MONTHS), MAX_DEL_MONTHS))
        dm_blocks, dm_cols, dm_rng, bands = _dm_columns(b, months, rng)
        src = _dm_src(b, bands, rng["MTD"][0])
    else:
        wins = _pick(req.windows, WINDOWS, DEFAULT_WINDOWS)
        meas = _pick(req.measures, WIN_MEASURE_KEYS, DEFAULT_WIN_MEASURES)
        omeas = _pick(req.open_measures, OPEN_MEASURE_KEYS, DEFAULT_OPEN_MEASURES)
        if not (wins and meas) and not omeas:
            raise HTTPException(400, "Nothing to show beside the grain - pick a window and a "
                                     "measure, or an open-book column.")
        if not meas:
            wins = []
        src = _src(a, b, wins, meas, omeas)

    need = {"sm": False, "pm": plan_lvl != PLAN_OFF}
    conds = _filter_sql(req.filters, need) + _search_sql(req.search, need)
    where = (" WHERE " + " AND ".join(conds)) if conds else ""

    cols, proj, num_cols = [], [], []
    sel = {}
    for d in dims:
        expr, sm, pm = _dim_expr(d)
        need["sm"] = need["sm"] or sm
        need["pm"] = need["pm"] or pm
        cols.append(d)
        proj.append(f'{expr} AS "{d}"')
    blocks = {}
    plan_names = []   # (column, band index, plan CTE prefix)
    if layout == "MONTHS":
        blocks = dm_blocks
        for name, e in dm_cols:
            cols.append(name)
            proj.append(f'{e} AS "{name}"')
            sel[name] = e
            num_cols.append(name)
        rng = dm_rng
        wins = list(dm_blocks)
        if plan_lvl != PLAN_OFF:
            # The sheet's order (PR-PO-MJ-RPT): INT-PR / AUTO-PR open each band, its OTB closes it -
            # CM's after the GRC block, which also gets AUTO-GRC-Q / -V after GRC-MTD-QTY. Inside the
            # blocks, so the band header (page and export) spans them; the final SELECT follows them.
            def add(name, i, pre):
                plan_names.append((name, i, pre))
                num_cols.append(name)
                return name
            for i, (band, _s, _e) in enumerate(bands):
                blocks[band][:0] = [add(f"{band}-{suf}", i, pre) for suf, pre in PLAN_HEAD]
                tail = [add(f"{band}-{suf}", i, pre) for suf, pre in PLAN_TAIL]
                if i == 0:
                    g = blocks[DM_GRC_BAND]
                    at = g.index(PLAN_GRC_AFTER) + 1 if PLAN_GRC_AFTER in g else len(g)
                    g[at:at] = [add(n, 0, pre) for n, pre in PLAN_GRC]
                    g.extend(tail)
                else:
                    blocks[band].extend(tail)
    for w in wins if layout != "MONTHS" else []:
        lo, hi = rng[w]
        blocks[w] = []
        for m in meas:
            name = col_name(w, m)
            e = _win_sql(m, lo, hi)
            cols.append(name)
            proj.append(f'{e} AS "{name}"')
            sel[name] = e
            num_cols.append(name)
            blocks[w].append(WIN_MEASURES[m][1])
    if omeas:
        blocks[OPEN_PERIOD] = []
        for m in omeas:
            name = col_name(OPEN_PERIOD, m)
            e = _open_sql(m, b)
            cols.append(name)
            proj.append(f'{e} AS "{name}"')
            blocks[OPEN_PERIOD].append(OPEN_LABEL[m])
            if m not in OPEN_TEXT:
                sel[name] = e
                num_cols.append(name)

    having, plan_where = [], []
    plan_set = {n for n, _i, _p in plan_names}
    for c in (req.conditions or []):
        field = str((c or {}).get("field") or "").strip()
        op = str((c or {}).get("op") or ">").strip()
        raw = (c or {}).get("value")
        if not field or raw in (None, ""):
            continue
        if op not in _OPS:
            raise HTTPException(400, f"unknown operator '{op}'")
        if field in plan_set:
            try:
                val = float(raw)
            except (TypeError, ValueError):
                raise HTTPException(400, f"the condition on {field} needs a number, got '{raw}'")
            plan_where.append(f'("{field}") {_OPS[op]} {val}')
            continue
        if field not in sel:
            raise HTTPException(400, f"'{field}' is not a number on this sheet - a condition tests "
                                     f"one of the window or open-book quantities shown.")
        try:
            val = float(raw)
        except (TypeError, ValueError):
            raise HTTPException(400, f"the condition on {field} needs a number, got '{raw}'")
        having.append(f"({sel[field]}) {_OPS[op]} {val}")
    having_sql = (" HAVING " + " AND ".join(having)) if having else ""

    grp = ", ".join(str(i + 1) for i in range(len(dims)))
    sc = str(req.sort_col or "")
    direction = "DESC" if str(req.sort_dir or "").lower() == "desc" else "ASC"
    dim_order = ", ".join(f'"{d}"' for d in dims)
    order = f'"{sc}" {direction} NULLS LAST, {dim_order}' if sc in cols else dim_order

    frm = f"FROM {src} t{_lookups(need)}{where}"
    body = f"{frm} GROUP BY {grp}{having_sql}"
    sql = f"SELECT {', '.join(proj)} {body} ORDER BY {order}"
    count_sql = f"SELECT COUNT(*) FROM (SELECT {', '.join(proj)} {body})"
    # THE TOTALS STRIP. With no conditions it is the measures over the whole scope UNGROUPED, so a
    # distinct PO count is the real number of POs rather than a sum of per-row counts. A condition
    # narrows which ROWS count, so then it has to be the sum of the surviving rows.
    po_num_cols = [c for c in num_cols if c in sel]   # the plan columns total separately, below
    if po_num_cols:
        if having:
            tsel = ", ".join(f'SUM("{c}") AS "{c}"' for c in po_num_cols)
            totals_sql = f"SELECT {tsel} FROM (SELECT {', '.join(proj)} {body})"
        else:
            tsel = ", ".join(f'{sel[c]} AS "{c}"' for c in po_num_cols)
            totals_sql = f"SELECT {tsel} {frm}"
    else:
        totals_sql = None
    totals = [totals_sql] if totals_sql else []

    if plan_names:
        # THE PLAN JOIN. g = the sheet as above, plus the distinct plan keys of each row's lines and a
        # row id; pa = each row's plan summed over its keys; fin = the row with its plan columns.
        q = lambda n: '"' + n + '"'  # noqa: E731
        pk = _plan_key_po(plan_lvl)
        g_sql = (f"SELECT {', '.join(proj)}, ARRAY_UNIQUE_AGG({pk}) AS \"__PK\", "
                 f"ROW_NUMBER() OVER (ORDER BY NULL) AS \"__RID\" {body}")
        joined = [(n, i, pre) for n, i, pre in plan_names if pre != "ZERO"]
        pa_aggs = ", ".join(f"SUM(p.{pre}_{i}) AS {q(n)}" for n, i, pre in joined)
        pa = (f"pa AS (SELECT g.\"__RID\", {pa_aggs} FROM g, LATERAL FLATTEN(input => g.\"__PK\") f "
              f"JOIN plan p ON p.K = f.value::VARCHAR GROUP BY 1)")
        fin_cols = ", ".join((f"0::NUMBER(18,2) AS {q(n)}" if pre == "ZERO"
                              else f"ROUND(pa.{q(n)}, 2) AS {q(n)}") for n, _i, pre in plan_names)
        pw = (" WHERE " + " AND ".join(plan_where)) if plan_where else ""
        fin = (f"fin AS (SELECT * FROM (SELECT g.*, {fin_cols} FROM g "
               f"LEFT JOIN pa ON pa.\"__RID\" = g.\"__RID\"){pw})")
        with_ = f"WITH {_plan_cte(plan_lvl, b, bands, rng[DM_GRC_BAND][0])}, g AS ({g_sql}), {pa}, {fin}"
        cols = list(dims) + [n for w in blocks for n in blocks[w]]
        order = f'"{sc}" {direction} NULLS LAST, {dim_order}' if sc in cols else dim_order
        sql = f"{with_} SELECT {', '.join(q(c) for c in cols)} FROM fin ORDER BY {order}"
        if plan_where:
            count_sql = f"{with_} SELECT COUNT(*) FROM fin"
        po_num = [c for c in num_cols if c not in plan_set]
        if plan_where and po_num:
            totals = [f"{with_} SELECT " + ", ".join(f"SUM({q(c)}) AS {q(c)}" for c in po_num)
                      + " FROM fin"]
        # The plan's total is over the DISTINCT keys in scope - the rows repeat it, so their sum
        # would count a category once per variant.
        totals.append(
            f"{with_} SELECT " + ", ".join((f"0 AS {q(n)}" if pre == "ZERO"
                                            else f"ROUND(SUM(p.{pre}_{i}), 2) AS {q(n)}")
                                           for n, i, pre in plan_names)
            + " FROM (SELECT DISTINCT f.value::VARCHAR K FROM fin, "
              "LATERAL FLATTEN(input => fin.\"__PK\") f) k JOIN plan p ON p.K = k.K")
    return sql, count_sql, totals, cols, dims, blocks, num_cols, a, b, rng, wins


def _stats(cur):
    cur.execute(f"""
        SELECT COUNT(*), COUNT(DISTINCT PO_NUMBER), COUNT(DISTINCT ARTICLE_NUMBER),
               COUNT(DISTINCT ST_CD), COUNT(DISTINCT VENDOR_CODE),
               TO_VARCHAR(MIN(PO_DATE),'YYYY-MM-DD'), TO_VARCHAR(MAX(PO_DATE),'YYYY-MM-DD'),
               MIN(LOADED_AT), MAX(LOADED_AT),
               ROUND(SUM(PO_QTY),2), ROUND(SUM(PO_VAL),2), ROUND(SUM(PEND_QTY),2),
               ROUND(SUM(PEND_VAL),2), COUNT_IF(PEND_QTY > 0)
          FROM {TBL}""")
    r = cur.fetchone() or []
    return {"rows": int(r[0] or 0), "pos": int(r[1] or 0), "articles": int(r[2] or 0),
            "sites": int(r[3] or 0), "vendors": int(r[4] or 0),
            "poFrom": r[5], "poTo": r[6],
            "loadedFrom": base._fmt_str(r[7]), "loadedAt": base._fmt_str(r[8]),
            "poQty": base._f(r[9]), "poValue": base._f(r[10]),
            "pendQty": base._f(r[11]), "pendValue": base._f(r[12]),
            "openLines": int(r[13] or 0)}


def _grc_stats(cur):
    cur.execute(f"""
        SELECT COUNT(*), COUNT(DISTINCT GRC_NUMBER || '/' || GRC_YEAR),
               TO_VARCHAR(MIN(GRC_DATE),'YYYY-MM-DD'), TO_VARCHAR(MAX(GRC_DATE),'YYYY-MM-DD'),
               MAX(LOADED_AT), ROUND(SUM(GRC_QTY),2), ROUND(SUM(GRC_VAL),2)
          FROM {GRC_TBL}""")
    r = cur.fetchone() or []
    return {"grcRows": int(r[0] or 0), "grcDocs": int(r[1] or 0), "grcFrom": r[2], "grcTo": r[3],
            "grcLoadedAt": base._fmt_str(r[4]), "grcQty": base._f(r[5]), "grcValue": base._f(r[6])}


def _months(cur):
    """What is loaded, a row per month with each side's own load stamp - PO lines by the month they
    were RAISED, GRC lines by the month they were POSTED. A month loaded last week shows last week's
    pending, and that is the one thing the grid cannot tell a reader by itself."""
    cur.execute(f"""
        WITH p AS (SELECT TO_VARCHAR(DATE_TRUNC('MONTH', PO_DATE), 'YYYY-MM') M, COUNT(*) N,
                          COUNT(DISTINCT PO_DATE) D, MIN(LOADED_AT) L0, MAX(LOADED_AT) L1
                     FROM {TBL} GROUP BY 1),
             g AS (SELECT TO_VARCHAR(DATE_TRUNC('MONTH', GRC_DATE), 'YYYY-MM') M, COUNT(*) N,
                          COUNT(DISTINCT GRC_DATE) D, MAX(LOADED_AT) L1
                     FROM {GRC_TBL} GROUP BY 1)
        SELECT COALESCE(p.M, g.M), p.N, p.D, p.L0, p.L1, g.N, g.D, g.L1
          FROM p FULL OUTER JOIN g ON g.M = p.M ORDER BY 1 DESC""")
    return [{"month": r[0], "lines": int(r[1] or 0), "days": int(r[2] or 0),
             "loadedFrom": base._fmt_str(r[3]), "loadedAt": base._fmt_str(r[4]),
             "grcLines": int(r[5] or 0), "grcDays": int(r[6] or 0),
             "grcLoadedAt": base._fmt_str(r[7])}
            for r in cur.fetchall()]


@router.get("/params")
def po_params(refresh: int = 0):
    if not refresh and _params_cache["data"] is not None \
            and (time.time() - _params_cache["at"]) < _PARAMS_TTL_S:
        return {**_params_cache["data"], "cached": True}
    conn = base._conn()
    try:
        cur = conn.cursor()
        stats = {**_stats(cur), **_grc_stats(cur)}
        months = _months(cur)
        cur.execute(f"""
            SELECT NVL(NULLIF(TRIM(sm.ST_TYP),''),'(unknown)'), COUNT(*), COUNT(DISTINCT t.ST_CD)
              FROM {TBL} t{_lookups({'sm': True, 'pm': False})}
             GROUP BY 1 ORDER BY 2 DESC""")
        plant_mix = [{"type": r[0], "lines": int(r[1] or 0), "plants": int(r[2] or 0)}
                     for r in cur.fetchall()]
    finally:
        conn.close()
    out = {"table": TBL, "grcTable": GRC_TBL, "poTask": PO_TASK, "grcTask": GRC_TASK,
           "openOnly": True,
           "stats": stats, "months": months,
           "plantMix": plant_mix, "today": _today(),
           "dims": [{"label": g, "cols": cols} for g, cols in DIM_GROUPS],
           "allDims": ALL_DIMS, "defaultDims": DEFAULT_DIMS, "articleDims": ARTICLE_DIMS,
           "lineDims": sorted(LINE_DIMS), "storeDims": STORE_DIMS, "prodDims": PROD_DIMS,
           "windows": WINDOWS, "defaultWindows": DEFAULT_WINDOWS, "windowNotes": WINDOW_NOTE,
           "measures": WIN_MEASURE_KEYS, "measureLabels": {k: v[1] for k, v in WIN_MEASURES.items()},
           "measureSide": {k: v[2] for k, v in WIN_MEASURES.items()},
           "grcDims": sorted(GRC_DIMS),
           "defaultMeasures": DEFAULT_WIN_MEASURES,
           "openMeasures": OPEN_MEASURE_KEYS, "openLabels": OPEN_LABEL,
           "defaultOpenMeasures": DEFAULT_OPEN_MEASURES, "openText": sorted(OPEN_TEXT),
           "operators": list(_OPS), "maxRows": MAX_ROWS, "maxLoadDays": MAX_LOAD_DAYS,
           "layouts": LAYOUTS, "defaultLayout": DEFAULT_LAYOUT, "maxDelMonths": MAX_DEL_MONTHS,
           "dmMeasures": [m[0] for m in DM_MEASURES], "dmGrc": [m[0] for m in DM_GRC],
           "planLevels": [{"key": PLAN_OFF, "label": "Off"}]
                         + [{"key": k, "label": v[0], "pp": v[2]} for k, v in PLAN_LEVELS.items()],
           "planCols": [s for s, _p in PLAN_HEAD + PLAN_TAIL] + [n for n, _p in PLAN_GRC],
           "planViews": {"pp": PLAN_PP_TBL, "ppSub": PLAN_PP_SUB_TBL, "pr": PLAN_PR_TBL}}
    _params_cache["at"] = time.time()
    _params_cache["data"] = out
    return {**out, "cached": False}


@router.post("/result")
def po_result(req: PoReq):
    page = max(1, int(req.page or 1))
    limit = max(1, min(int(req.limit or 200), MAX_LIMIT))
    sql, count_sql, totals_sql, cols, dims, blocks, num_cols, a, b, rng, wins = _build(req)
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(count_sql)
        total = int(cur.fetchone()[0] or 0)
        if total > MAX_ROWS:
            raise HTTPException(
                400, f"{total:,} rows at this grain - the page caps at {MAX_ROWS:,}. Narrow the "
                     f"filters, or switch to Article level.")
        cur.execute(f"{sql} LIMIT {limit} OFFSET {(page - 1) * limit}")
        names = [c[0] for c in cur.description]
        rows = [[base._fmt_str(v) for v in r] for r in cur.fetchall()]
        totals = {}
        for tq in (totals_sql if total else []):
            cur.execute(tq)
            tr = cur.fetchone() or []
            totals.update({d[0]: base._f(v) for d, v in zip(cur.description, tr)})
    finally:
        conn.close()
    return {"columns": names, "rows": rows, "total": total, "page": page, "limit": limit,
            "dims": dims, "blocks": blocks, "numCols": num_cols, "totals": totals,
            "fromDate": a, "toDate": b,
            "ranges": {w: list(rng[w]) for w in wins},
            "lineGrain": bool(set(dims) & LINE_DIMS), "layout": layout_of(req),
            "planLevel": _plan_level(req) if layout_of(req) in MONTH_LAYOUTS else PLAN_OFF}


def _combos(cols, filters, from_date, to_date, grain=None, count_grain=False):
    for c in cols:
        if c not in ALL_DIMS:
            raise HTTPException(400, f"cannot split on '{c}' - it is not a dimension here")
    a, b = _anchor(from_date, to_date)
    need = {"sm": False, "pm": False}
    conds = _filter_sql(filters, need)
    exprs = []
    for c in cols:
        e, sm, pm = _dim_expr(c)
        need["sm"] = need["sm"] or sm
        need["pm"] = need["pm"] or pm
        exprs.append(f"NVL(NULLIF({e},''),'(blank)')")
    # At the SHEET's grain when asked (count_grain): a grouped sheet has one row per grain tuple,
    # so a packed folder dump (Dump Scheduler "Pack values into Excel-size files") sizes its files
    # off COUNT(DISTINCT grain) - the rows each value becomes - not the PO lines behind them.
    count_sql = "COUNT(*)"
    if count_grain:
        gexprs = []
        for g in _dims(grain):
            e, sm, pm = _dim_expr(g)
            need["sm"] = need["sm"] or sm
            need["pm"] = need["pm"] or pm
            gexprs.append(f"NVL(TO_VARCHAR({e}),'')")
        count_sql = f"COUNT(DISTINCT {', '.join(gexprs)})"
    order = ", ".join(str(i + 1) for i in range(len(cols)))
    where = (" WHERE " + " AND ".join(conds)) if conds else ""
    sql = (f"SELECT {', '.join(exprs)}, {count_sql} FROM {_src_all(b)} t{_lookups(need)}{where} "
           f"GROUP BY {order} ORDER BY {order}")
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(sql)
        rows = cur.fetchall()
    finally:
        conn.close()
    return {"columns": cols, "combos": [[base._fmt_str(v) for v in r[:-1]] for r in rows],
            "counts": [int(r[-1] or 0) for r in rows]}


@router.post("/values")
def po_values(req: ValuesReq):
    """One dimension's values for a filter panel - narrowed by the OTHER filters, never its own, so
    a pick can be widened without clearing it first."""
    cols = [str(c).strip().upper() for c in (req.columns or []) if str(c).strip()]
    if cols:
        return _combos(cols, req.filters, req.from_date, req.to_date,
                       grain=req.group_by, count_grain=bool(req.count_grain))
    d = str(req.dim or "").strip().upper()
    if d not in ALL_DIMS:
        raise HTTPException(400, f"unknown dimension '{d}'")
    _a, b = _anchor(req.from_date, req.to_date)
    others = {k: v for k, v in (req.filters or {}).items() if str(k).strip().upper() != d}
    need = {"sm": False, "pm": False}
    conds = _filter_sql(others, need)
    expr, sm, pm = _dim_expr(d)
    need["sm"] = need["sm"] or sm
    need["pm"] = need["pm"] or pm
    s = str(req.search or "").strip()
    if s:
        conds.append(f"UPPER(NVL({expr},'')) LIKE UPPER({base._q('%' + s + '%')})")
    where = (" WHERE " + " AND ".join(conds)) if conds else ""
    sql = (f"SELECT DISTINCT NVL(NULLIF({expr},''),'(blank)') V FROM {_src_all(b)} t{_lookups(need)}"
           f"{where} ORDER BY 1 LIMIT {MAX_VALUES + 1}")
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(sql)
        vals = [r[0] for r in cur.fetchall()]
    finally:
        conn.close()
    return {"dim": d, "values": vals[:MAX_VALUES], "truncated": len(vals) > MAX_VALUES,
            "cap": MAX_VALUES}


class LoadReq(BaseModel):
    from_date: Optional[str] = None
    to_date: Optional[str] = None


@router.post("/load")
def po_load(req: LoadReq):
    """Retired 2026-11-05: the page reads the GOLD snapshot views, which Snowflake's own tasks
    refresh nightly, so there is nothing to load. Kept so an old caller gets a clear answer."""
    _params_cache["at"] = 0.0
    _params_cache["data"] = None
    raise HTTPException(410, f"No load needed - PO and GRC are read from {TBL} and {GRC_TBL}, "
                             f"refreshed by {PO_TASK} and {GRC_TASK}.")


def _bands(dims, blocks):
    """(band row, [(first col, width, text)]) - the window over its block, as sf_tna bands a stage."""
    band = [""] * len(dims)
    spans = []
    at = len(dims)
    for w, labels in blocks.items():
        if not labels:
            continue
        text = "OPEN BOOK" if w == OPEN_PERIOD else w
        spans.append((at, len(labels), text))
        band += [text] + [""] * (len(labels) - 1)
        at += len(labels)
    return band, spans


@router.post("/export")
def po_export(req: PoReq, fmt: str = "xlsx"):
    """The whole scoped selection, two header rows: the window banded over its block, the full
    column names beneath (raw 'MTD PO-Q', so a header is exactly the column the grid sorted on)."""
    if fmt not in ("xlsx", "csv"):
        raise HTTPException(400, "fmt must be xlsx or csv")
    sql, count_sql, _t, cols, dims, blocks, _n, a, b, _r, _w = _build(req)
    band, spans = _bands(dims, blocks)
    conn = base._conn()
    cur = conn.cursor()
    if fmt == "csv":
        cur.execute(sql)
        from .sf_tna import _stream_csv_two_row
        return _stream_csv_two_row(cur, band, list(cols), f"PO_VARIANT_{b}.csv")

    import tempfile
    import os
    import xlsxwriter
    try:
        cur.execute(count_sql)
        total = int(cur.fetchone()[0] or 0)
        if total > XLSX_MAX_ROWS:
            raise HTTPException(400, f"{total:,} rows is past Excel's limit of {XLSX_MAX_ROWS:,} - "
                                     f"narrow the filters, or take it as CSV.")
        cur.execute(sql)
        fd, path = tempfile.mkstemp(suffix=".xlsx", prefix="po_variant_")
        os.close(fd)
        wb = xlsxwriter.Workbook(path, {"constant_memory": True, "use_zip64": True})
        ws = wb.add_worksheet("PO")
        band_fmt = wb.add_format({"bold": True, "align": "center", "bg_color": "#DDEBF7",
                                  "font_size": 8})
        head_fmt = wb.add_format({"bold": True, "font_size": 8})
        # Both header rows before any data: constant memory drops a write back to an earlier row.
        for c0, width, text in spans:
            if width > 1:
                ws.merge_range(0, c0, 0, c0 + width - 1, text, band_fmt)
            else:
                ws.write(0, c0, text, band_fmt)
        for j, v in enumerate(cols):
            ws.write(1, j, v, head_fmt)
        ws.set_column(0, max(0, len(cols) - 1), 13)
        ws.freeze_panes(2, len(dims))
        r = 2
        while True:
            batch = cur.fetchmany(5000)
            if not batch:
                break
            for row in batch:
                for j, v in enumerate(row):
                    if v is not None:
                        ws.write(r, j, v)
                r += 1
        wb.close()
    finally:
        conn.close()

    def stream():
        try:
            with open(path, "rb") as fh:
                while True:
                    chunk = fh.read(1 << 20)
                    if not chunk:
                        break
                    yield chunk
        finally:
            try:
                os.remove(path)
            except OSError:
                pass

    return StreamingResponse(
        stream(), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="PO_VARIANT_{b}.xlsx"'})
