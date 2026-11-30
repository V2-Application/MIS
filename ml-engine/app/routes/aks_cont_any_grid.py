"""
aks_cont_any_grid.py — AKASH SIR MODULE : CONTRIBUTION % AT ANY GRID LEVEL

The Snowflake port of ``V-0018 ST_MAJ_CAT_SZ_CONT% (07-SEP-2026)-MENS,LADIES&GM.xlsb``.

────────────────────────────────────────────────────────────────────────────────
WHAT THE WORKBOOK IS, AND WHERE ITS ALGORITHM ACTUALLY LIVED
────────────────────────────────────────────────────────────────────────────────
Two sheets, one algorithm, two grains:

    NAT MAJ SIZE    RDC_CD x MAJ_CAT x SIZE     header rows 1/2/48/49, formulas on row 53
    ST  MAJ SIZE    ST_CD  x MAJ_CAT x SIZE     header rows 1/2/3/37/38/39, formulas on row 42

Row 2 of each sheet carries the SOURCE column name (ST_CD, MAJ_CAT, SZ, and for the
reference band ``SALE_Q|L7D``-style measure|window keys). Rows 48/49 (NAT) and
37/38/39 (ST) carry the custom DISPLAY names — the three-level header this module
reproduces. Underneath sits a single worked example row.

Everything below the formula row had been values-pasted: ``ST MAJ SIZE`` is 741,642
rows tall and column A ends at row 43. So the algorithm exists in exactly two rows
of that file — ST row 42 and NAT row 53 — and it is those two rows, not the data,
that this module is a port of. Both are reproduced verbatim in ALGO_STEPS below,
next to the SQL that replaces them, so the two can be diffed by eye forever.

Each sheet is three bands of columns, and the grid here keeps that shape because it
is the shape a planner reads:

    HIERARCHY   store + product identity, and the masters looked up onto it
    REFERENCE   REF-1..REF-n — history windows x 21 measures each. Seven by
                DEFAULT, matching the workbook, but the count is chosen per run:
                see resolve_windows() and MAX_WINDOWS.
    ALGO        32 numbered steps (ST) / 14 (NAT), ending in FINAL ST CONT%

────────────────────────────────────────────────────────────────────────────────
THE THREE DECISIONS THIS MODULE RESTS ON
────────────────────────────────────────────────────────────────────────────────
All three were put to the user before any of this was written.

1.  REFERENCE DATA IS DERIVED, AND AN UPLOAD OVERRIDES IT.
    The seven windows are measured from ``BRONZE.DAY_WISE_ST_VAR_SALE`` and
    ``..._STOCK`` joined to ``SILVER.VW_PRODUCT_MASTER`` — the same two facts the
    Any Grid tab measures its mix from. A row in ``SLV_CONT_REF_OVERRIDE`` REPLACES
    the derived raw measures for one (ST_CD, MAJ_CAT, SUB_VALUE, REF_NO); it does
    not add to them. Only the SEVEN RAW measures can be overridden — FIX, the
    averages, STR, the PSF chain and the four contribution columns are always
    re-derived — so an override cannot leave a block internally inconsistent.
    Every block carries ``R<n>_SRC`` saying which it was.

2.  EIGHT GRID LEVELS, NOT A HUNDRED.
    The dimensions are the eight that already have a ``ST_MAJ_CAT_<SUB>_CONT``
    master, so a number produced here can be compared against the uploaded one it
    is meant to replace. The Any Grid tab's ~108-column catalogue is deliberately
    NOT reused: this module writes a CONTRIBUTION, and a contribution nobody can
    check against an existing master is a number with no second opinion.

3.  OWN TABLES ONLY — NOTHING IS PROMOTED.
    ``GLD_CONT_ST_GRID`` / ``GLD_CONT_NAT_GRID``, keyed by RUN_ID. Nothing here
    writes to ``V2RETAIL.BRONZE.ST_MAJ_CAT_*_CONT``, so no Sub-Level Plan, no
    Transfer In and no Purchase Plan changes because somebody pressed Execute.
    Moving the numbers across is a separate, deliberate act that does not exist yet.

────────────────────────────────────────────────────────────────────────────────
RUN ORDER, AND WHY IT IS NOT NEGOTIABLE
────────────────────────────────────────────────────────────────────────────────
The two sheets are mutually referential, and the cycle is broken the same way the
workbook breaks it — by running them in this order:

    1. ST raw reference      measured from the facts, then overridden
    2. NAT raw reference     = SUM of (1) over the RDC's stores
                               (the workbook: NAT!BN53 = SUMIFS('ST MAJ SIZE'!CH:CH, ...))
    3. NAT derived + NAT algo   -> NAT FINAL CONT%   (AG)
    4. ST derived + ST algo     -> reads (3) as step 6, NAT AUTO-SZ CONT%
    5. NAT.ST_BTM_UP_AVG_CONT   -> an UPDATE reading (4) back
                               (the workbook: NAT!AI53 = AVERAGEIFS('ST MAJ SIZE'!BL:BL, ...))

Step 5 is the back-reference and it is a separate UPDATE for exactly that reason:
it is the only NAT column that cannot exist before the ST sheet does. Doing it
inline would mean either a circular CTE or a quietly stale column.

────────────────────────────────────────────────────────────────────────────────
GROUPS, AND THE ONE THING TO GET RIGHT
────────────────────────────────────────────────────────────────────────────────
Every SUMIFS in the workbook groups by ``$AC`` = ``ST_CD & MAJ_CAT`` (NAT: ``$R`` =
``RDC_CD & MAJ_CAT``). Here that is ``PARTITION BY ST_CD, MAJ_CAT``. A contribution
is a share of ONE store's ONE category, and every normalisation, every remainder and
every CHECK is over that partition. Get the partition wrong and every number is
plausible and none is right.

The workbook's SUMIFS ranges are written ``AN1:AN100`` — a 100-row window left over
from a template that was later filled to 741k rows. They are full-column sums in
intent and are implemented as full-partition sums here. That is the ONE place this
port deliberately does not copy what the cell literally says.
"""
from __future__ import annotations

import csv
import io
import json
import logging
import re
import threading
import time
import uuid
from datetime import date, datetime, timedelta
from typing import Any, Optional

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from .. import sfdb
from .sf_gandola import _q, _stream_csv

logger = logging.getLogger(__name__)
router = APIRouter()

DB = "V2RETAIL"
SILVER = f"{DB}.AKS_SILVER"
GOLD = f"{DB}.AKS_GOLD"
OPS = f"{DB}.AKS_OPS"

PROD_MASTER = f"{DB}.SILVER.VW_PRODUCT_MASTER"     # article -> attributes
DIM_PRODUCT = f"{SILVER}.SLV_DIM_PRODUCT"          # maj-cat -> SEG/DIV/SUB_DIV/SSN/density
DIM_STORE = f"{SILVER}.VW_DIM_STORE_PLANNING"      # the planning store universe
SALE_FACT = f"{DB}.BRONZE.DAY_WISE_ST_VAR_SALE"
STOCK_FACT = f"{DB}.BRONZE.DAY_WISE_ST_VAR_STOCK"

MIN_MASTER = f"{SILVER}.SLV_CONT_MIN_MASTER"
STORE_GRP = f"{SILVER}.SLV_CONT_STORE_GRP"
REF_OVERRIDE = f"{SILVER}.SLV_CONT_REF_OVERRIDE"
# PART-A / PART-B are read STRAIGHT from the store and product masters (user,
# 2026-10-26). The two hierarchy override uploaders (SLV_CONT_STORE_HIER /
# SLV_CONT_PROD_HIER) are retired; to change a store's STATUS or a category's SEG,
# edit /aks/store-master or /aks/product-master. The old tables are left in place,
# unread.
ST_GRID = f"{GOLD}.GLD_CONT_ST_GRID"
NAT_GRID = f"{GOLD}.GLD_CONT_NAT_GRID"
RUN_TBL = f"{OPS}.OPS_CONT_GRID_RUN"

# Interactive reads go to the extra-small warehouse; Execute is real compute and
# takes sfdb's COMPUTE_WH default. Every AKS warehouse is Small with
# max_cluster_count=1, so nothing here is ever run in parallel — it would only queue.
WH_READ = "AKS_WH_XS"

# CURRENT_TIMESTAMP() is the Snowflake account timezone (~12.5 h behind IST) and the
# UI prints the NTZ string as-is, so stamp IST wall-clock. See ref_aks_run_clock_split.
NOW_IST = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ"

# Anything interpolated into SQL is matched against these. A value that does not
# match is DROPPED, not escaped: a filter is a convenience, and a silently-dropped
# odd value beats an injection surface.
_SAFE = re.compile(r"^[A-Za-z0-9 _\-/&.()+',]{1,120}$")
_RUN_RE = re.compile(r"^[0-9a-f]{8,40}$")

# The numeric-key rule, in ONE place. _norm_key() interpolates the SQL form into
# every query that touches a level value; cast() on the upload path applies the
# Python form. Two spellings of one rule is how the STORED key and the QUERIED key
# come to disagree -- which is the exact failure _norm_key documents.
#
# Snowflake treats a backslash as an escape INSIDE a string literal, so both the
# pattern and the backreference are DOUBLED on the way into SQL and left alone on
# the way into re.compile(). Deriving one from the other beats writing the four
# escaped spellings out by hand, which is how they drift.
_NUM_KEY_PATTERN = r'^([0-9]+)\.0+$'
_NUM_KEY_REPL = r'\1'
_NUM_KEY_RE = re.compile(_NUM_KEY_PATTERN)


BACKSLASH = chr(92)


def _sql_lit(x: str) -> str:
    """A Snowflake string literal for a regex fragment: quote it and double every
    backslash."""
    return "'" + x.replace(BACKSLASH, BACKSLASH * 2).replace("'", "''") + "'"


_NUM_KEY_SQL = _sql_lit(_NUM_KEY_PATTERN) + ', ' + _sql_lit(_NUM_KEY_REPL)

# The extended-size rule, same reasoning. VW_PRODUCT_MASTER.SIZE1 spells the big
# sizes XXL / XXXL / XXXXL while the min master (and the planners) write 2XL / 3XL /
# 4XL. Unmatched, the sold size reads as inactive and gets 0 while the ACT size has
# no sale -- MEASURED 2026-09-28: L_H_CAPRI XXL was 29% of the NAT mix and came out
# 0; 76 categories carried the XXL/2XL split. Canonical form is the numbered one:
# a run of two or more X before the L becomes <count>XL. Plain XL and XS untouched.
_XL_KEY_PATTERN = r'^XX+L$'
_XL_KEY_RE = re.compile(r'^(X{2,})L$')

# The stock KPI tags this module measures. BRONZE.DAY_WISE_ST_VAR_STOCK carries
# three OVERLAPPING families — the plain LGORT tags, LQ_* and LQL_* — and each
# totals to the whole, so summing across them double-counts. '0001' is the tag the
# workbook's own "0001 OP-Q / 0001 CL-Q" columns are named after, and the one
# SP_AKS_DAY_REF_LOAD reads.
STOCK_TAGS = ("0001",)


# ═══════════════════════════════════════════════════════════════════════════════
# THE EIGHT GRID LEVELS
# ═══════════════════════════════════════════════════════════════════════════════
# slug -> the product-master column the sub-value is read from, the label the CONT
# master uses, and the existing uploaded master this run can be compared against.
#
# `src` is interpolated into SQL and is therefore taken ONLY from this dict, never
# from the request — that is this module's whole injection surface for the grain and
# it is closed here. A request names a SLUG; the slug picks the column.
LEVELS: dict[str, dict[str, str]] = {
    "sz":              {"src": "SIZE1",             "label": "SZ",
                        "cont": f"{DB}.BRONZE.ST_MAJ_CAT_SZ_CONT",
                        "title": "Size"},
    "seg":             {"src": "SEGMENT",           "label": "SEG",
                        "cont": f"{DB}.BRONZE.ST_MAJ_CAT_SEG_CONT",
                        "title": "Segment"},
    "clr":             {"src": "COLOR",             "label": "CLR",
                        "cont": f"{DB}.BRONZE.ST_MAJ_CAT_CLR_CONT",
                        "title": "Colour"},
    "fit":             {"src": "M_FIT",             "label": "FIT",
                        "cont": f"{DB}.BRONZE.ST_MAJ_CAT_FIT_CONT",
                        "title": "Fit"},
    # The CONT file's column is M_VND_CD; the product master's equivalent is
    # MERGE_VENDOR_CODE (the merged vendor, which is what the vendor sub-level
    # plan groups by). Named here rather than guessed at the call site.
    "vnd":             {"src": "MERGE_VENDOR_CODE", "label": "M_VND_CD",
                        "cont": f"{DB}.BRONZE.ST_MAJ_CAT_VND_CONT",
                        "title": "Vendor"},
    "fab_main_mvgr_1": {"src": "M_FAB_MAIN_MVGR_1", "label": "FAB_MAIN MVGR_1",
                        "cont": f"{DB}.BRONZE.ST_MAJ_CAT_FAB_MAIN_MVGR_1_CONT",
                        "title": "Fabric MVGR 1"},
    "fab_main_mvgr_2": {"src": "M_FAB_MAIN_MVGR_2", "label": "FAB_MAIN MVGR_2",
                        "cont": f"{DB}.BRONZE.ST_MAJ_CAT_FAB_MAIN_MVGR_2_CONT",
                        "title": "Fabric MVGR 2"},
    "fabric_2":        {"src": "M_FAB2",            "label": "FABRIC_2",
                        "cont": f"{DB}.BRONZE.ST_MAJ_CAT_FABRIC_2_CONT",
                        "title": "Fabric 2"},
}


# ═══════════════════════════════════════════════════════════════════════════════
# THE REFERENCE WINDOWS  (seven by default; the COUNT is a per-run choice)
# ═══════════════════════════════════════════════════════════════════════════════
# Seven by default. The workbook's row 3 labels them L7D / L30D / L3_MONTH (JUN-26 TO AUG-26) /
# FEB-26 TO AUG-26 / SEP-25 TO OCT-25 / NOV-25 TO JAN-26 / L12M. Four of those are
# absolute date ranges typed in by hand for one planning cycle, so they are
# expressed here as RULES relative to an anchor date and re-resolved on every run —
# otherwise the module would be correct in September 2026 and wrong thereafter.
#
# `days` is the STR / PSF divisor and is now DERIVED FROM THE WINDOW ITSELF, in the
# unit the block is measured in (win_days): a PER DAY block counts the calendar days
# it covers, both ends inclusive, so 01-Jun..31-Aug is 92; a PER MONTH block reports
# the average length of one of its months to the nearest day, so the same window is
# 31. The full span is days x span_months, which is what ref_div_days rebuilds.
#
# The workbook hard-codes 30 on blocks 1-5 and 31 on 6-7 (row 36 / row 47), which
# expresses every block per ~30-day month whatever it was measured over. That was
# ported as-is at first and then changed on the user's instruction, 2026-09-17: a
# 7-day window divided by 30 reports a stock-turn and a GP-PSF that no reader can tie
# back to the dates printed beside them.
#
# SAFE TO CHANGE, and this is why: STR and GP-PSF move, but GP-PSF ACH% divides PSF by
# PSF_MJ and BOTH carry the same divisor, so it cancels before the ALGO column -- the
# CONTRIBUTION is identical either way. Verified by re-running the same scope.
#
# The numbers below are kept only as the value a block falls back to when a span
# cannot be resolved, and any run may still send an explicit `days` to override.
#
# `role` is what the SSN switch in step 7 looks for — the season each window serves.
# ROLE FLAGS, not block numbers. Each window says what the ALGORITHM uses it for,
# so the blocks can be added, removed and reordered without any step silently
# pointing at the wrong months.
#
#   ssn       seasons this block serves in step 7 / step 19 (may be empty)
#   fallback  used when a season's own block measured nothing, AND for any season
#             not claimed above. EXACTLY ONE window must carry it.
#   newStore  step 19 takes the GREATEST of the blocks flagged here for a NEW store
#   gapStk    the block "STOCK CONT%" (gap col 34) is lifted from
#   gapLm     the block "BGT VS LM CONT%" compares against
#   gapL3m    the block "BGT VS L-3M CONT%" compares against
#   agg       'total' | 'avg' -- see HOW A BLOCK IS AGGREGATED below
#   basis     'day' | 'month' -- the unit an AVERAGE block is averaged over
#
# The defaults below reproduce the workbook EXACTLY — ST!AM42's season switch was
# W->6, PW->5, A/OC/S->4, else 7; step 19's NEW branch was MAX(REF-4, REF-1); the
# gap columns read CT (REF-1), DR (REF-2) and EM (REF-3).
#
# ── HOW A BLOCK IS AGGREGATED (user, 2026-09-18) ──────────────────────────────
# Until now every block was the window's TOTAL: sale, GM and stock summed (stock
# read on the window's first and last available day). A three-month window and a
# seven-day one therefore produced numbers of wildly different size, and a value
# that traded in one month out of three was measured as if it had traded in all
# three. Each block now says how it is measured, in two parts:
#
#   agg = 'total'  the window's total -- what the workbook does, and the default.
#                  Stock is the reading on the first / last day the feed has.
#   agg = 'avg'    the window's average, per `basis`:
#       basis 'day'    every flow measure divided by the block's own DAYS (the
#                      field on the card, i.e. the span unless it was overridden);
#                      stock is the MEAN of the daily readings across the window.
#       basis 'month'  averaged over the calendar months that actually MEASURED
#                      SOMETHING -- per measure, count only the months whose value
#                      is > 0. This is Excel's AVERAGEIF(range, ">0") and it is the
#                      whole point of the month basis: a size that sold in one month
#                      of three is not diluted by the two it was out of stock in.
#                      Stock is the mean of each month's mean daily stock.
#
# WHAT MOVES. On 'day' the divisor is one constant for every row in the block, so
# every share (STOCK CONT%, SALE CONT%, GP-PSF ACH%) is unchanged and so is the
# CONTRIBUTION -- only the printed magnitudes shrink to a per-day figure. On
# 'month' the divisor is PER ROW AND PER MEASURE, so the shares genuinely move,
# which is what the option exists for.
#
# STR and GP-PSF do NOT move either way: `_ref_derive` is handed `ref_div_days(w)`
# instead of the raw span, which is the span divided by whatever divisor was
# applied (the whole window for a total, 1 for a day-average, days-per-month for a
# month one). So "days of cover" stays days of cover and GP-PSF stays per-day.
#
# An UPLOADED reference override replaces the seven raw measures outright, so it is
# taken to be in whatever unit the block is set to -- the engine does not re-divide
# an override.
#
# Under 'avg' the OPENING and CLOSING stock columns carry the SAME figure, the
# window's mean stock. That is deliberate, not a bug: 0001 AVG-Q is defined as
# (OP+CL)/2, so writing the mean into both makes it come out as the mean and every
# derived formula below keeps working untouched.
WINDOWS: list[dict[str, Any]] = [
    {"no": 1, "code": "L7D",   "label": "L-7 DAY",  "rule": "last_days:7",
     "days": 30, "role": "recent",    "ssn": [], "newStore": True, "gapStk": True,
     "agg": "total", "basis": "day"},
    {"no": 2, "code": "L30D",  "label": "L30D",     "rule": "last_days:30",
     "days": 30, "role": "lm",        "ssn": [], "gapLm": True,
     "agg": "total", "basis": "day"},
    {"no": 3, "code": "L3M",   "label": "L3_MONTH", "rule": "last_months:3",
     "days": 30, "role": "l3m",       "ssn": [], "gapL3m": True,
     "agg": "total", "basis": "month"},
    {"no": 4, "code": "L7M",   "label": "L-7 MONTH", "rule": "last_months:7",
     "days": 30, "role": "autumn",    "ssn": ["A", "OC", "S"], "newStore": True,
     "agg": "total", "basis": "month"},
    {"no": 5, "code": "PW",    "label": "PRE-WINTER (LY)", "rule": "ly_months:9:10",
     "days": 30, "role": "prewinter", "ssn": ["PW"],
     "agg": "total", "basis": "month"},
    {"no": 6, "code": "W",     "label": "WINTER (LY)", "rule": "ly_months:11:1",
     "days": 31, "role": "winter",    "ssn": ["W"],
     "agg": "total", "basis": "month"},
    {"no": 7, "code": "L12M",  "label": "L-12M",    "rule": "last_months:12",
     "days": 31, "role": "base",      "ssn": [], "fallback": True,
     "agg": "total", "basis": "month"},
]
REF_NOS = [w["no"] for w in WINDOWS]

# Hard ceiling on how many blocks a run may define. Each one costs 21 columns on
# BOTH result tables and 7 CTE stages in each phase, so 40 blocks is 840 columns —
# past the point where the grid is readable or the query plans in reasonable time.
# A refusal, with the number in it, beats a run that takes an hour and produces a
# table nobody can open.
MAX_WINDOWS = 24


def ssn_pick(wins: list) -> dict:
    """season -> block number, derived from the windows themselves."""
    out = {}
    for w in wins:
        for code in (w.get("ssn") or []):
            out[str(code).strip().upper()] = w["no"]
    return out


def ssn_fallback(wins: list) -> int:
    """The block every unclaimed season uses, and every claimed one falls back to.

    Falls back to the LAST window rather than raising: a run whose fallback flag was
    lost should still produce numbers off its longest window, which is what the
    workbook's own MAX(HS42, 0) branch does."""
    for w in wins:
        if w.get("fallback"):
            return w["no"]
    return wins[-1]["no"] if wins else 1


def _flagged(wins: list, flag: str, default_first=True) -> int:
    for w in wins:
        if w.get(flag):
            return w["no"]
    return wins[0]["no"] if (wins and default_first) else ssn_fallback(wins)

# The 21 measures in every reference block, in the workbook's column order.
# kind: 'raw' — measured from the facts, and the only ones an upload may override
#       'derived' — computed from the raw ones by _ref_derive()
#       'meta' — provenance
# The 21 measures of every reference block, in the workbook's column order, each with
# THE FORMULA IT CAME FROM. `excel` is the cell as it stands in ST MAJ SIZE row 42 for
# block 1 (columns CD..CW); every other block is the same formula shifted 21 columns,
# which is why the engine generates them instead of carrying 147 copies.
#
# Nothing here is documentation-only: the Info page renders this list, so a measure
# cannot be computed without being described or described without being computed.
REF_MEASURES: list[dict[str, str]] = [
    {"col": "FIX", "label": "FIX", "kind": "derived", "fmt": "num2",
     "excel": "=+IFERROR(AVG_Q*10^3/AVG_DNSTY,0)",
     "note": "Fixtures the stock implies, at the category's 7-ft density. The 10^3 "
             "undoes the THOUSANDS the quantity arrives in."},
    {"col": "DISP_AREA", "label": "DISP AREA", "kind": "derived", "fmt": "num2",
     "excel": "=IFERROR(FIX*APF,0)",
     "note": "Floor area those fixtures occupy. The workbook's cell reads APF from the "
             "row BELOW (Y43 on a row-42 formula) -- a template slip, not a rule; this "
             "engine reads APF from the same row."},
    {"col": "AVG_Q", "label": "0001 AVG-Q", "kind": "derived", "fmt": "num2",
     "excel": "=+MAX(IF(AND(OP_Q>0,CL_Q>0),(OP_Q+CL_Q)/2,(OP_Q+CL_Q)),IF(SALE_Q>0,0.001,0))",
     "note": "Average stock across the window: the mean when both ends are present, "
             "otherwise whichever end there is. The 0.001 floor is not noise -- a value "
             "that SOLD but shows no stock would otherwise take a 0% stock share. The NAT "
             "sheet has no such floor."},
    {"col": "AVG_V", "label": "0001 AVG-V", "kind": "derived", "fmt": "num2",
     "excel": "=+IF(AND(OP_V>0,CL_V>0),(OP_V+CL_V)/2,(OP_V+CL_V))",
     "note": "The same average on value, with no floor -- nothing downstream divides by it."},
    {"col": "OP_STK_Q", "label": "0001 OP-Q", "kind": "raw", "fmt": "num2",
     "excel": "(input)",
     "note": "Stock quantity on the window's FIRST date that the fact actually has, taken "
             "globally rather than per key so every value's span matches. In THOUSANDS. "
             "On an AVERAGE block this carries the window's MEAN stock instead, the same "
             "figure as the closing column -- see `aggregation` below."},
    {"col": "OP_STK_V", "label": "0001 OP-V", "kind": "raw", "fmt": "num2",
     "excel": "(input)", "note": "Opening stock value, in LAKHS. The mean on an "
                                 "AVERAGE block."},
    {"col": "CL_STK_Q", "label": "0001 CL-Q", "kind": "raw", "fmt": "num2",
     "excel": "(input)", "note": "Stock quantity on the window's LAST available date. In "
                                 "THOUSANDS. The mean on an AVERAGE block."},
    {"col": "CL_STK_V", "label": "0001 CL-V", "kind": "raw", "fmt": "num2",
     "excel": "(input)", "note": "Closing stock value, in LAKHS. The mean on an "
                                 "AVERAGE block."},
    {"col": "SALE_Q", "label": "SALES-Q", "kind": "raw", "fmt": "num2",
     "excel": "(input)", "note": "Units sold across the whole window, in THOUSANDS -- or "
                                 "per day / per active month on an AVERAGE block."},
    {"col": "SALE_V", "label": "SALES-V", "kind": "raw", "fmt": "num2",
     "excel": "(input)",
     "note": "Sale value across the whole window, in LAKHS -- or per day / per active "
             "month on an AVERAGE block. This is what SALE CONT% -- and so the whole "
             "contribution -- is measured on, which is why the month basis is the one "
             "setting here that moves the answer."},
    {"col": "STR", "label": "STR", "kind": "derived", "fmt": "num2",
     "excel": "=+IFERROR(AVG_Q/SALE_Q,0)*DAYS",
     "note": "Stock turn: how many days of cover the average stock represents. DAYS is the "
             "window's own length (both ends inclusive -- one month's worth on a PER MONTH "
             "block, the whole span on a PER DAY one), so the figure ties back to the dates "
             "printed beside it -- and on an AVERAGE block it is that span divided by the "
             "divisor already applied, so this column reads the same either way."},
    {"col": "GM_V", "label": "GM-V", "kind": "raw", "fmt": "num2",
     "excel": "(input)", "note": "Gross margin value over the window, in LAKHS -- or per "
                                 "day / per active month on an AVERAGE block."},
    {"col": "GM_PCT", "label": "GM%", "kind": "derived", "fmt": "pct",
     "excel": "=+IFERROR(GM_V/SALE_V,0)",
     "note": "Margin rate. Both sides are in lakhs, so the scale cancels."},
    {"col": "PSF", "label": "GP-PSF @ LEVEL", "kind": "derived", "fmt": "num2",
     "excel": "=+IFERROR(GM_V*10^5/DISP_AREA,0)/DAYS",
     "note": "Gross profit per square foot for THIS value -- margin over the floor area "
             "its own stock occupies, per day-normalised month. The 10^5 undoes the LAKHS "
             "the value arrives in. This is the number the whole ALGO column is scored on. "
             "Like STR, it is invariant to TOTAL vs AVERAGE."},
    {"col": "PSF_MJ", "label": "GP-PSF @ MJ", "kind": "derived", "fmt": "num2",
     "excel": "=+IFERROR(SUMIFS(GM_V,grp)*10^5/SUMIFS(DISP_AREA,grp),0)/DAYS",
     "note": "The same figure for the whole store x category -- the benchmark. Summed "
             "first and divided second, so it is the category's true PSF and not an "
             "average of the values' PSFs."},
    {"col": "PSF_ACH", "label": "GP-PSF ACH%", "kind": "derived", "fmt": "pct",
     "excel": "=+IFERROR(MAX(PSF,0)/MAX(PSF_MJ,0),0)",
     "note": "How this value's productivity compares with its category's. Above 1 it earns "
             "more per square foot than its siblings, and step ALGO pulls its share up; "
             "below 1 it is pulled down. The scale cancels between the two."},
    {"col": "STOCK_CONT", "label": "STOCK CONT%", "kind": "derived", "fmt": "pct",
     "excel": "=IFERROR(MAX(AVG_Q,0)/SUMIFS(AVG_Q>0,grp),0)",
     "note": "This value's share of the category's average stock. Negative and zero stocks "
             "are excluded from the denominator, not just from the numerator."},
    {"col": "SALE_CONT", "label": "SALE CONT%", "kind": "derived", "fmt": "pct",
     "excel": "=IFERROR(MAX(SALE_V,0)/SUMIFS(SALE_V>0,grp),0)",
     "note": "This value's share of the category's sale VALUE -- the starting point of the "
             "contribution, before productivity is taken into account."},
    {"col": "ALGO", "label": "ALGO", "kind": "derived", "fmt": "pct",
     "excel": "=MAX(MIN(SALE_CONT*IF(SALE_CONT<5%,200%,150%),"
              "MAX(SALE_CONT*(1+(PSF_ACH-1)*50%),0)),SALE_CONT*50%,0)",
     "note": "Sale share pulled toward the value's GP-PSF achievement, then CLAMPED: never "
             "more than 200% of sale share below 5% (150% above it), never less than half. "
             "The NAT sheet uses 500%/300% with a 100% weight -- a national mix may move "
             "much further from raw sale share than one store's."},
    {"col": "INIT_CONT", "label": "INITIAL AUTO CONT%", "kind": "derived", "fmt": "pct",
     "excel": "=IFERROR(MAX(ALGO,0)/SUMIFS(ALGO>0,grp),0)",
     "note": "The block's answer, normalised to 1 across the store x category. THIS is the "
             "column step 7 picks up by season, and the only one of the 21 the algorithm "
             "reads."},
    {"col": "SRC", "label": "SOURCE", "kind": "meta", "fmt": "text",
     "excel": "(provenance)",
     "note": "'derived' when the block was measured from the facts, 'upload' when a "
             "reference override replaced its seven raw measures."},
]
RAW_MEASURES = [m["col"] for m in REF_MEASURES if m["kind"] == "raw"]

# ═══════════════════════════════════════════════════════════════════════════════
# THE REFERENCE BAND IS SCALED: QTY IN THOUSANDS, VALUE IN LAKHS
# ═══════════════════════════════════════════════════════════════════════════════
# The workbook does not hold raw units and rupees, and its own formulas say so:
#
#     FIX = 0001 AVG-Q * 10^3 / AVG_DNSTY          (ST!CD42)
#     GP-PSF = GM-V * 10^5 / DISP AREA / DAYS      (ST!CQ42)
#
# Multiplying by 1,000 and 100,000 only makes sense if the quantity arrived in
# THOUSANDS and the value in LAKHS -- and the worked example row bears that out:
# ST MAJ SIZE row 43 carries SALE_Q 0.0083 and SALE_V 0.0186 for a year, i.e. 8.3
# units and Rs 1,860, not 0.0083 units.
#
# BRONZE.DAY_WISE_ST_VAR_SALE / _STOCK are in raw units and rupees, so they are
# divided here, at the source, once. Every derived formula below then matches the
# workbook cell for cell instead of each one needing a correction factor.
#
# WHAT THIS CHANGES AND WHAT IT DOES NOT. FIX, DISP AREA, GP-PSF and GP-PSF @ MJ were
# out by 10^3 / 10^2 and are now right. The CONTRIBUTION does not move: STOCK CONT%,
# SALE CONT% and GP-PSF ACH% are all ratios taken within one store x category, so the
# scale cancels -- which is why the shares looked sane while FIX read 397 fixtures for
# a bathroom cleaner.
QTY_SCALE = 1_000        # units   -> thousands
VAL_SCALE = 100_000      # rupees  -> lakhs
_QTY_MEASURES = {"OP_STK_Q", "CL_STK_Q", "SALE_Q"}
_VAL_MEASURES = {"OP_STK_V", "CL_STK_V", "SALE_V", "GM_V"}


def _scale_of(measure: str) -> int:
    """The divisor for a RAW reference measure. Anything unrecognised is left alone
    rather than guessed at -- a silent 1000x is the bug this function exists to fix."""
    if measure in _QTY_MEASURES:
        return QTY_SCALE
    if measure in _VAL_MEASURES:
        return VAL_SCALE
    return 1


# ═══════════════════════════════════════════════════════════════════════════════
# HIERARCHY COLUMNS
# ═══════════════════════════════════════════════════════════════════════════════
# (col, label, band, type, fmt, source) — `source` is what the Info page prints as
# "where this comes from", and it is the workbook's own row-2 name wherever one
# exists so the two documents line up.
HIER_COLS: list[dict[str, str]] = [
    # PART-A — store hierarchy, all looked up from the planning store master by ST_CD
    ("ST_CD",        "ST-CD",           "PART-A (STORE HIERARCHY)", "VARCHAR(20)",  "text", "key"),
    ("ST_NM",        "ST-NM",           "PART-A (STORE HIERARCHY)", "VARCHAR(200)", "text", "store master"),
    ("RDC_CD",       "RDC",             "PART-A (STORE HIERARCHY)", "VARCHAR(20)",  "text", "store master"),
    ("STATUS",       "STATUS",          "PART-A (STORE HIERARCHY)", "VARCHAR(20)",  "text", "store master — OLD / NEW / UPC / OLD-1 drive the whole algorithm fork"),
    ("AREA",         "AREA",            "PART-A (STORE HIERARCHY)", "FLOAT",        "num0", "store master — the >= 13000 test in step 4"),
    ("OP_DATE",      "OP DATE",         "PART-A (STORE HIERARCHY)", "DATE",         "date", "store master"),
    ("OP_LM_MNTH",   "OP-LM MNTH",      "PART-A (STORE HIERARCHY)", "DATE",         "date", "DATE(YEAR(OP),MONTH(OP)-1,1)"),
    ("OP_1ST_MNTH",  "OP 1ST MNTH",     "PART-A (STORE HIERARCHY)", "DATE",         "date", "DATE(YEAR(OP),MONTH(OP),1)"),
    ("OP_2ND_MNTH",  "OP-2ND MNTH",     "PART-A (STORE HIERARCHY)", "DATE",         "date", "DATE(YEAR(OP),MONTH(OP)+1,1)"),
    ("REF_ST_CD",    "REF ST CD",       "PART-A (STORE HIERARCHY)", "VARCHAR(20)",  "text", "store master"),
    ("REF_ST_NM",    "REF ST NM",       "PART-A (STORE HIERARCHY)", "VARCHAR(200)", "text", "store master"),
    ("REF_GRP_NEW",  "REF ST GRP-NEW",  "PART-A (STORE HIERARCHY)", "FLOAT",        "num0", "store master — a NEW store's donor group, read in step 17"),
    ("REF_GRP_OLD",  "REF ST GRP-OLD",  "PART-A (STORE HIERARCHY)", "FLOAT",        "num0", "store master — an OLD store's group, matched against REF_GRP_NEW in step 17"),
    # PART-B — product hierarchy
    ("SEG",          "SEG",             "PART-B (PRODUCT HIERARCHY)", "VARCHAR(50)",  "text", "product master"),
    ("DIV",          "DIV",             "PART-B (PRODUCT HIERARCHY)", "VARCHAR(100)", "text", "product master"),
    ("SUB_DIV",      "SUB DIV",         "PART-B (PRODUCT HIERARCHY)", "VARCHAR(100)", "text", "product master"),
    ("MAJ_CAT",      "MAJCAT",          "PART-B (PRODUCT HIERARCHY)", "VARCHAR(100)", "text", "key"),
    ("SUB_VALUE",    "LEVEL VALUE",     "PART-B (PRODUCT HIERARCHY)", "VARCHAR(200)", "text", "key — the chosen grid level's value"),
    ("SIZE_GRP",     "LEVEL GRP",       "PART-B (PRODUCT HIERARCHY)", "VARCHAR(20)",  "text", "min-cont master — BIG / AVG / SMALL"),
    ("ST_SZ_GRP",    "ST-LEVEL GRP",    "PART-B (PRODUCT HIERARCHY)", "VARCHAR(20)",  "text", "store-group master — 'NA' when the store is absent"),
    ("MAT_CAT_STATUS", "MAT-CAT STATUS", "PART-B (PRODUCT HIERARCHY)", "VARCHAR(20)", "text", "product master"),
    ("SSN",          "SSN",             "PART-B (PRODUCT HIERARCHY)", "VARCHAR(20)",  "text", "product master — picks the reference window in step 7"),
    ("REV_SSN",      "REV SSN",         "PART-B (PRODUCT HIERARCHY)", "VARCHAR(20)",  "text", "product master"),
    ("APF",          "APF",             "PART-B (PRODUCT HIERARCHY)", "FLOAT",        "num2", "store master — area per fixture"),
    ("AVG_DNSTY",    "AVG DNSTY",       "PART-B (PRODUCT HIERARCHY)", "FLOAT",        "num2", "product master DENSITY_7FT — the FIX divisor"),
    ("PER_PC_AREA",  "PER PC AREA",     "PART-B (PRODUCT HIERARCHY)", "FLOAT",        "num4", "APF / AVG_DNSTY"),
    # COMB — the workbook's composite keys, kept because every SUMIFS names one
    ("K_ST_MAJ",     "ST_CD-MAJCAT",    "COMB", "VARCHAR(140)", "text", "ST_CD || MAJ_CAT — the group every share is taken over"),
    ("K_RDC_MAJ_SUB", "RDC-MAJCAT-LEVEL", "COMB", "VARCHAR(340)", "text", "RDC_CD || MAJ_CAT || SUB_VALUE — the NAT join key"),
    ("K_MAJ_SUB",    "MAJCAT-LEVEL",    "COMB", "VARCHAR(320)", "text", "MAJ_CAT || SUB_VALUE"),
]
HIER_COLS = [dict(zip(("col", "label", "band", "type", "fmt", "source"), c)) for c in HIER_COLS]


# ═══════════════════════════════════════════════════════════════════════════════
# THE ALGORITHM — ST GRAIN
# ═══════════════════════════════════════════════════════════════════════════════
# One entry per column of the workbook's ALGO band, in its order, carrying:
#
#   step  the number printed in the workbook's row 2 (blank for the gap columns)
#   col   this module's column name
#   label the workbook's display header (rows 37/38)
#   xl    THE FORMULA AS IT APPEARS IN ST MAJ SIZE ROW 42, unedited
#   sql   the Snowflake expression that replaces it
#   stage which CTE it is computed in — see _algo_sql(). A step may only read
#         columns from a STRICTLY EARLIER stage, because a window function cannot
#         be nested inside another window function.
#
# The Info page renders this list directly. There is no second copy of the
# algorithm anywhere — if the document and the engine ever disagree, it is because
# somebody edited a string, not because the code drifted.
G = "PARTITION BY ST_CD, MAJ_CAT"          # the group EVERY share is taken over
_OLD = "STATUS = 'OLD'"


def _floor_safe_norm(c: str) -> str:
    """Normalise `c` to sum to 1 over G without pushing any value under MIN_CONT.

    Only when the group is OVER 1 and the floors themselves fit (SUM(MIN_CONT) <= 1)
    does it differ from plain DIV0(c, SUM(c)): each value keeps its floor and the
    excess above the floors is scaled into what is left, 1 - SUM(MIN_CONT). That sums
    to exactly 1. MEASURED 2026-09-28: 14% of active OLD rows with valid floors came
    out below their floor (group sum 1.05 after the step-14 uplift). Over-subscribed
    floors are a master defect (step 12 note) and keep the plain normalisation."""
    ex = f"GREATEST({c} - MIN_CONT, 0)"
    return (f"IFF(SUM({c}) OVER ({G}) > 1 AND SUM(MIN_CONT) OVER ({G}) <= 1 "
            f"AND SUM({ex}) OVER ({G}) > 0, "
            f"MIN_CONT + {ex} * (1 - SUM(MIN_CONT) OVER ({G})) / SUM({ex}) OVER ({G}), "
            f"DIV0({c}, SUM({c}) OVER ({G})))")

ALGO_STEPS: list[dict[str, Any]] = [
    dict(step=1, col="ACT_INACT", label="ACT/INACT SIZE STS", fmt="text", stage=0,
         xl="=_xlfn.XLOOKUP($AE42,'NAT MAJ SIZE'!S:S,'NAT MAJ SIZE'!U:U,0,0,1)",
         sql="COALESCE(mm.ACT_INACT, 'IN')",
         note="The value's active/inactive status, keyed MAJ_CAT + LEVEL VALUE. "
              "Absent from the master reads as IN — an unknown value contributes nothing "
              "rather than silently taking a share."),
    dict(step=2, col="ACT_FLAG", label="ACT/INACT SIZE LIST", fmt="num0", stage=0,
         xl="=IF(AG42=\"ACT\",1,0)",
         sql="IFF(COALESCE(mm.ACT_INACT,'IN') = 'ACT', 1, 0)",
         note="The 0/1 gate. It multiplies eleven later steps, which is how an inactive "
              "value is kept out of every normalisation instead of being subtracted afterwards."),
    dict(step=3, col="ACT_COUNT", label="ACT SIZE COUNT", fmt="num0", stage=1,
         xl="=+COUNTIFS(AH1:AH100,1,AC1:AC100,AC42)",
         sql=f"SUM(ACT_FLAG) OVER ({G})",
         note="How many values in this store x category are active. When it is 1 the "
              "single survivor takes 100% (steps 16 and 26) — normalising one number "
              "against itself would work, but only by accident."),
    dict(step=4, col="MIN_CONT", label="MIN SZ CONT%", fmt="pct", stage=1,
         xl="=+IF($E42>=13000,XLOOKUP($Q42&$R42,'MIN SZ CONT%'!$E:$E,'MIN SZ CONT%'!J:J,0,0,1),"
            "XLOOKUP($Q42&$R42,'MIN SZ CONT%'!$E:$E,'MIN SZ CONT%'!K:K,0,0,1))*AH42",
         sql="IFF(AREA >= 13000, _MIN_BIG, _MIN_SMALL) * ACT_FLAG",
         note="The floor this value is guaranteed. TWO minimums live in the master and "
              "the STORE's area picks between them, so the same category floor differs "
              "between a 20,000 sq ft store and a 9,000 sq ft one."),
    dict(step=5, col="NAT_CONS", label="NAT CONS%", fmt="pct", stage=1,
         xl="=IF(OR(AND($S42=\"BIG\",$T42=\"BIG\"),AND($S42=\"AVG\",$T42=\"AVG\"),"
            "AND($S42=\"SMALL\",$T42=\"SMALL\")),80%,0)*0",
         sql="IFF(SIZE_GRP = ST_SZ_GRP AND SIZE_GRP IN ('BIG','AVG','SMALL'), 0.80, 0) * 0",
         note="TURNED OFF IN THE SOURCE. The workbook multiplies the whole test by 0, so "
              "this column is always zero and steps 8 and 14 read it as zero. Ported with "
              "the '* 0' intact rather than dropped: the rule is clearly meant to come back, "
              "and deleting it would lose what it was."),
    dict(step=6, col="NAT_AUTO", label="NAT AUTO-SZ CONT%", fmt="pct", stage=0,
         xl="=+_xlfn.XLOOKUP($AD42,'NAT MAJ SIZE'!$Q:$Q,'NAT MAJ SIZE'!AG:AG,0,0,1)",
         sql="COALESCE(nat.FINAL_CONT, 0)",
         note="The national mix for this RDC x category x value — FINAL CONT% off the NAT "
              "grain, which is why NAT is computed first."),
    dict(step=7, col="AUTO1", label="AUTO SZ CONT% 1", fmt="pct", stage=1,
         xl="=+IF($V42=\"W\",IF(GX42>0,GX42,HS42),IF($V42=\"PW\",IF(GC42>0,GC42,HS42),"
            "IF($V42=\"A\",IF(FH42>0,FH42,HS42),IF($V42=\"OC\",IF(FH42>0,FH42,HS42),"
            "IF($V42=\"S\",IF(FH42>0,FH42,HS42),MAX(HS42,0))))))",
         sql="__AUTO1__",          # built by _auto1_sql() from SSN_PICK / SSN_FALLBACK
         note="The store's own measured mix, taken from the reference window that matches "
              "the category's season: W -> REF-6 (last winter), PW -> REF-5 (last "
              "pre-winter), A/OC/S -> REF-4, anything else -> REF-7 (L12M). Each falls back "
              "to REF-7 when its own window measured nothing."),
    dict(step=8, col="AUTO2", label="AUTO SZ CONT% 2", fmt="pct", stage=2,
         xl="=IF($D42=\"OLD\",MAX($AL42*$AK42,AM42),0)*$AH42",
         sql=f"IFF({_OLD}, GREATEST(NAT_AUTO * NAT_CONS, AUTO1), 0) * ACT_FLAG",
         note="OLD stores only. The store's own mix, floored by the national mix scaled by "
              "NAT CONS% — which, with step 5 switched off, means it is just the store's "
              "own mix today."),
    dict(step=9, col="ALGO_GRP", label="ALGO", fmt="pct", stage=3,
         xl="=SUMIFS(AN1:AN100,$A1:$A100,$A42,$Q1:$Q100,$Q42)",
         sql=f"SUM(AUTO2) OVER ({G})",
         note="The group total of step 8. Not a result — it is the denominator steps 13 "
              "and 25 divide by, exposed as a column because the workbook exposes it."),
    dict(step=10, col="REM1", label="REM CONT% 1", fmt="pct", stage=3,
         xl="=IF($D42=\"OLD\",MAX(AN42-$AJ42,0)*$AH42,0)",
         sql=f"IFF({_OLD}, GREATEST(AUTO2 - MIN_CONT, 0) * ACT_FLAG, 0)",
         note="How much of this value's measured mix sits ABOVE its floor. Only that excess "
              "competes for what is left after every floor is paid."),
    dict(step=11, col="REM1_BTM", label="REM CONT% 1+BTM UP", fmt="pct", stage=4,
         xl="=IF($D42=\"OLD\",SUMIFS(AP1:AP100,$AC1:$AC100,$AC42),0)",
         sql=f"IFF({_OLD}, SUM(REM1) OVER ({G}), 0)",
         note="The group's total excess — the pool step 13 shares out."),
    dict(step=12, col="REM2", label="REM CONT% 2", fmt="pct", stage=4,
         xl="=IF($D42=\"OLD\",1-SUMIFS($AJ1:$AJ100,$AC1:$AC100,$AC42),0)",
         sql=f"IFF({_OLD}, 1 - SUM(MIN_CONT) OVER ({G}), 0)",
         note="What is actually left to share after every floor in the group is paid. Goes "
              "NEGATIVE when the floors over-subscribe the category, and that is left "
              "visible rather than clamped — a negative here is a defect in the min master, "
              "not in the run."),
    dict(step=13, col="OLD_AUTO", label="OLD-ST AUTO SZ CONT%", fmt="pct", stage=5,
         xl="=IF($D42=\"OLD\",$AJ42+IF(AND(AQ42>0,AQ42>=AR42-5%),IFERROR(AP42/AQ42,0)*AR42,"
            "IFERROR(AN42/SUMIFS(AN1:AN100,$AC1:$AC100,$AC42),0)*AR42),0)",
         sql=f"IFF({_OLD}, MIN_CONT + IFF(REM1_BTM > 0 AND REM1_BTM >= REM2 - 0.05, "
             "DIV0(REM1, REM1_BTM), DIV0(AUTO2, ALGO_GRP)) * REM2, 0)",
         note="Floor plus a share of the remainder. The share is taken on EXCESS (step 10) "
              "when there is enough excess to go round — within 5 percentage points of the "
              "remainder — and on the raw mix otherwise. The 5% tolerance is the workbook's."),
    dict(step=14, col="OLD_INC_MIN", label="SZ CONT% INC & MIN SZ CONT% (SMALL/AVG/BIG)",
         fmt="pct", stage=6,
         xl="=IF(OR(AND($S42=\"BIG\",$T42=\"BIG\"),AND($S42=\"AVG\",$T42=\"AVG\"),"
            "AND($S42=\"SMALL\",$T42=\"SMALL\")),MAX(AS42,AK42*AL42,IF(AN42<AJ42,AN42,AS42)"
            "*IF($AS42<=5%,125%,IF($AS42<=10%,120%,IF($AS42<=15%,115%,110%)))),$AS42)",
         sql="IFF(SIZE_GRP = ST_SZ_GRP AND SIZE_GRP IN ('BIG','AVG','SMALL'), "
             "GREATEST(OLD_AUTO, NAT_CONS * NAT_AUTO, "
             "IFF(AUTO2 < MIN_CONT, AUTO2, OLD_AUTO) * "
             "CASE WHEN OLD_AUTO <= 0.05 THEN 1.25 WHEN OLD_AUTO <= 0.10 THEN 1.20 "
             "WHEN OLD_AUTO <= 0.15 THEN 1.15 ELSE 1.10 END), OLD_AUTO)",
         note="The uplift band, and it applies ONLY where the value's group matches the "
              "store's group (a BIG size in a BIG store). The multiplier is the workbook's "
              "ALGO sheet: <=5% -> 125%, <=10% -> 120%, <=15% -> 115%, else 110% — small "
              "shares get lifted hardest. A store missing from the store-group master reads "
              "'NA', matches nothing, and skips the band entirely."),
    dict(step=15, col="OLD_REV", label="OLD-ST AUTO SZ CONT% (REV)", fmt="pct", stage=7,
         xl="=IF(AT42>0,AT42,MAX(1-SUMIFS(AT1:AT100,$AC1:$AC100,$AC42),0)"
            "*IFERROR(AS42/SUMIFS(AS1:AS100,AT1:AT100,\"=0\",$AC1:$AC100,$AC42),0)*$AH42)",
         sql=f"IFF(OLD_INC_MIN > 0, OLD_INC_MIN, GREATEST(1 - SUM(OLD_INC_MIN) OVER ({G}), 0) "
             f"* DIV0(OLD_AUTO, SUM(IFF(OLD_INC_MIN = 0, OLD_AUTO, 0)) OVER ({G})) * ACT_FLAG)",
         note="Rescues the values the band left at zero: whatever the banded values did not "
              "claim is shared among them in proportion to their step-13 figure. Without "
              "this, a group whose banded members sum under 1 would simply lose the balance."),
    dict(step=16, col="OLD_FINAL", label="OLD ST AUTO CONT% (FINAL)", fmt="pct", stage=8,
         xl="=+IF($AI42=1,100%*$AH42,IFERROR(AU42/SUMIFS(AU1:AU150,$AC1:$AC150,$AC42),0)*$AH42)",
         sql=f"IFF(ACT_COUNT = 1, 1.0 * ACT_FLAG, {_floor_safe_norm('OLD_REV')} * ACT_FLAG)",
         note="The OLD-store answer, normalised so the group sums to 1. A group with one "
              "active value short-circuits to 100%. DEPARTS FROM THE WORKBOOK in one case: "
              "when step 14's uplift pushes the group over 100%, the workbook scales every "
              "value down -- floors included, so a size landed below its MIN SZ CONT%. "
              "Here only the part ABOVE each floor is scaled down. A group at or under "
              "100% (scaling up, which never breaches a floor) is the workbook exactly."),
    dict(step=17, col="NEW_REF", label="NEW STORE REF CONT%", fmt="pct", stage=9,
         xl="=+IF($D42=\"OLD\",0,IFERROR(AVERAGEIFS($AV:$AV,$AE:$AE,$AE42,$M:$M,$L42,$AV:$AV,\">0\"),0))",
         sql=f"IFF({_OLD}, 0, COALESCE(DONOR_AVG, 0))",
         note="A store with no history borrows one. The donors are the OLD stores whose "
              "REF ST GRP-OLD equals THIS store's REF ST GRP-NEW, for the same category and "
              "value; the borrowed figure is the average of their step-16 results, counting "
              "only the non-zero ones. This is the single cross-store read in the algorithm."),
    dict(step=18, col="NEW_ALGO_CONT", label="ALGO CONT%", fmt="pct", stage=10,
         xl="=IFERROR(AW42/SUMIFS($AW1:$AW100,$A1:$A100,$A42,$Q1:$Q100,$Q42),0)",
         sql=f"DIV0(NEW_REF, SUM(NEW_REF) OVER ({G}))",
         note="The borrowed mix, normalised to 1 — the donors' averages do not sum to 1 on "
              "their own because each value averaged a different set of donors."),
    dict(step=19, col="NEW1", label="NEW ST CONT% 1", fmt="pct", stage=10,
         xl="=IF($D42=\"OLD\",0,IF($D42=\"OLD-1\",IF($V42=\"W\",MAX(IF(GX42>0,GX42,HS42),0),"
            "IF($V42=\"PW\",MAX(IF(GC42>0,GC42,HS42),0),IF($V42=\"S\",MAX(IF(FH42>0,FH42,HS42),0),"
            "IF($V42=\"A\",MAX(IF(FH42>0,FH42,HS42),0),IF($V42=\"OC\",MAX(IF(FH42>0,FH42,HS42),0),"
            "MAX(HS42,)))))),IF($D42=\"NEW\",MAX(FH42,CW42),0)))*$AH42",
         sql="__NEW1__",           # built by _new1_sql()
         note="What history a non-OLD store does have. OLD-1 (nearly a year trading) gets "
              "the same season-driven window as step 7. NEW gets the better of REF-4 and "
              "REF-1 — a long window and the last seven days — because a store open for "
              "weeks has nothing else. UPC gets nothing here and is handled in step 20."),
    dict(step=20, col="NEW2", label="NEW ST CONT% 2", fmt="pct", stage=11,
         xl="=IF($D42=\"OLD\",0,IF($D42=\"UPC\",AX42,IF(AY42>0,MAX(AY42,AX42*50%),AX42)))*$AH42",
         sql=f"IFF({_OLD}, 0, IFF(STATUS = 'UPC', NEW_ALGO_CONT, "
             "IFF(NEW1 > 0, GREATEST(NEW1, NEW_ALGO_CONT * 0.5), NEW_ALGO_CONT))) * ACT_FLAG",
         note="Blends the store's own thin history with the borrowed mix: its own figure "
              "wins, but never below half the borrowed one. An UPC (upcoming) store has no "
              "history at all and takes the borrowed mix outright."),
    dict(step=21, col="NEW_ALGO_GRP", label="ALGO", fmt="pct", stage=12,
         xl="=SUMIFS(AZ1:AZ100,$A1:$A100,$A42,$Q1:$Q100,$Q42)",
         sql=f"SUM(NEW2) OVER ({G})",
         note="Group total of step 20 — the denominator for step 25 and the test in step 27."),
    dict(step=22, col="NREM1", label="REM CONT% 1", fmt="pct", stage=12,
         xl="=IF($D42=\"OLD\",0,MAX(AZ42-$AJ42,0))*$AH42",
         sql=f"IFF({_OLD}, 0, GREATEST(NEW2 - MIN_CONT, 0)) * ACT_FLAG",
         note="The new-store twin of step 10 — excess over the floor."),
    dict(step=23, col="NREM1_BTM", label="REM CONT% 1+BTM UP", fmt="pct", stage=13,
         xl="=IF($D42=\"OLD\",0,SUMIFS(BB1:BB100,$AC1:$AC100,$AC42))",
         sql=f"IFF({_OLD}, 0, SUM(NREM1) OVER ({G}))",
         note="Twin of step 11."),
    dict(step=24, col="NREM2", label="REM CONT% 2", fmt="pct", stage=13,
         xl="=IF($D42=\"OLD\",0,1-SUMIFS($AJ1:$AJ100,$AC1:$AC100,$AC42))",
         sql=f"IFF({_OLD}, 0, 1 - SUM(MIN_CONT) OVER ({G}))",
         note="Twin of step 12."),
    dict(step=25, col="NEW_CONT2", label="NEW ST CONT% 2", fmt="pct", stage=14,
         xl="=IF($D42=\"OLD\",0,$AJ42+IF(BC42>0,IFERROR(BB42/SUMIFS(BB1:BB100,$AC1:$AC100,$AC42),0),"
            "IFERROR(AZ42/SUMIFS(AZ1:AZ100,$AC1:$AC100,$AC42),0))*BD42)",
         sql=f"IFF({_OLD}, 0, MIN_CONT + IFF(NREM1_BTM > 0, DIV0(NREM1, NREM1_BTM), "
             "DIV0(NEW2, NEW_ALGO_GRP)) * NREM2)",
         note="Twin of step 13, without the 5% tolerance — a new store's excess is shared "
              "whenever there is any."),
    dict(step=26, col="NEW_AUTO", label="NEW ST CONT% AUTO", fmt="pct", stage=15,
         xl="=+IF(AND(D42<>\"OLD\",$AI42=1),100%*$AH42,IFERROR(BE42/SUMIFS(BE1:BE100,$AC1:$AC100,$AC42),0))",
         sql=f"IFF(NOT ({_OLD}) AND ACT_COUNT = 1, 1.0 * ACT_FLAG, "
             f"DIV0(NEW_CONT2, SUM(NEW_CONT2) OVER ({G})))",
         note="Twin of step 16."),
    dict(step=27, col="NEW_AUTO_SZ", label="NEW-ST AUTO SZ CONT%", fmt="pct", stage=16,
         xl="=+IF($D42=\"OLD\",0,IF($D42=\"UPC\",AX42,IF(BA42>0,BF42,AX42)))",
         sql=f"IFF({_OLD}, 0, IFF(STATUS = 'UPC', NEW_ALGO_CONT, "
             "IFF(NEW_ALGO_GRP > 0, NEW_AUTO, NEW_ALGO_CONT)))",
         note="Falls back to the borrowed mix when step 21 found no measured history at all "
              "in the whole group. Carried for the audit trail — step 32 reads step 31, not "
              "this — and kept because the workbook carries it."),
    dict(step=28, col="NEW_AUTO_SZ2", label="NEW-ST AUTO SZ CONT%", fmt="pct", stage=14,
         xl="=IF($D42<>\"OLD\",$AJ42+IF(BC42>0,IFERROR(BB42/SUMIFS(BB1:BB100,$AC1:$AC100,$AC42),0),"
            "IFERROR(AZ42/SUMIFS(AZ1:AZ100,$AC1:$AC100,$AC42),0))*BD42,0)",
         sql=f"IFF(NOT ({_OLD}), MIN_CONT + IFF(NREM1_BTM > 0, DIV0(NREM1, NREM1_BTM), "
             "DIV0(NEW2, NEW_ALGO_GRP)) * NREM2, 0)",
         note="Identical arithmetic to step 25 — the workbook computes it twice under two "
              "names because step 29 bands THIS one while step 26 normalises that one. "
              "Kept as two columns so the two chains stay separable."),
    dict(step=29, col="NEW_INC_MIN", label="SZ CONT% INC & MIN SZ CONT% (SMALL/AVG/BIG)",
         fmt="pct", stage=15,
         xl="=IF(OR(AND($S42=\"BIG\",$T42=\"BIG\"),AND($S42=\"AVG\",$T42=\"AVG\"),"
            "AND($S42=\"SMALL\",$T42=\"SMALL\")),MAX(BH42,AK42*AL42,IF(AZ42<AJ42,AZ42,BH42)"
            "*IF($BH42<=5%,125%,IF($BH42<=10%,120%,IF($BH42<=15%,115%,110%)))),$BH42)",
         sql="IFF(SIZE_GRP = ST_SZ_GRP AND SIZE_GRP IN ('BIG','AVG','SMALL'), "
             "GREATEST(NEW_AUTO_SZ2, NAT_CONS * NAT_AUTO, "
             "IFF(NEW2 < MIN_CONT, NEW2, NEW_AUTO_SZ2) * "
             "CASE WHEN NEW_AUTO_SZ2 <= 0.05 THEN 1.25 WHEN NEW_AUTO_SZ2 <= 0.10 THEN 1.20 "
             "WHEN NEW_AUTO_SZ2 <= 0.15 THEN 1.15 ELSE 1.10 END), NEW_AUTO_SZ2)",
         note="Twin of step 14, on the new-store chain."),
    dict(step=30, col="NEW_REV", label="NEW-ST AUTO SZ CONT% (REV)", fmt="pct", stage=16,
         xl="=IF(BI42>0,BI42,MAX(1-SUMIFS(BI1:BI100,$AC1:$AC100,$AC42),0)"
            "*IFERROR(BH42/SUMIFS(BH1:BH100,BI1:BI100,\"=0\",$AC1:$AC100,$AC42),0))",
         sql=f"IFF(NEW_INC_MIN > 0, NEW_INC_MIN, GREATEST(1 - SUM(NEW_INC_MIN) OVER ({G}), 0) "
             f"* DIV0(NEW_AUTO_SZ2, SUM(IFF(NEW_INC_MIN = 0, NEW_AUTO_SZ2, 0)) OVER ({G})))",
         note="Twin of step 15. Note it does NOT re-apply the ACT gate — step 28 already "
              "carries it through NEW2."),
    dict(step=31, col="NEW_FINAL", label="NEW ST AUTO CONT% (FINAL)", fmt="pct", stage=17,
         xl="=IFERROR(BJ42/SUMIFS($BJ1:$BJ100,$A1:$A100,$A42,$Q1:$Q100,$Q42),0)",
         sql=_floor_safe_norm("NEW_REV"),
         note="The non-OLD answer, normalised to 1 -- floor-safe, as step 16."),
    dict(step=32, col="FINAL_CONT", label="FINAL ST CONT%", fmt="pct", stage=18,
         xl="=+IF($D42=\"OLD\",AV42,BK42)",
         sql=f"IFF({_OLD}, OLD_FINAL, NEW_FINAL)",
         note="THE ANSWER. The store's status picks which of the two chains it came down. "
              "This is the column that corresponds to CONT in ST_MAJ_CAT_<SUB>_CONT."),
    dict(step=33, col="CHECK_SUM", label="CHECK", fmt="pct", stage=19,
         xl="=IF($AC42=$AC41,BP41,SUMIFS(BL1:BL100,$AC1:$AC100,$AC42))",
         sql=f"SUM(FINAL_CONT) OVER ({G})",
         note="Must be 1.00 for every store x category that has any active value. The run "
              "summary reports the share of groups that pass at +/- 0.005 and the page ambers "
              "anything below 99%. A group of all-inactive values correctly sums to 0."),
    # ── the gap band — diagnostics, not inputs to anything ────────────────────
    dict(step=34, col="STOCK_CONT", label="STOCK CONT%", fmt="pct", stage=19, band="SIZE CONT% GAP",
         xl="=+CT42", sql="__GAP_STK__",
         note="REF-1's stock contribution, lifted next to the answer so the two can be "
              "compared without scrolling 80 columns right."),
    dict(step=35, col="BGT_VS_STK", label="BGT VS ACT STK CONT%", fmt="pct", stage=20,
         band="SIZE CONT% GAP",
         xl="=IFERROR(BL42/BR42-1,0)", sql="DIV0(FINAL_CONT, STOCK_CONT) - 1",
         note="How far the plan sits from the stock actually on the floor."),
    dict(step=36, col="BGT_VS_AUTO", label="BGT VS AUTO CONT%", fmt="pct", stage=20,
         band="SIZE CONT% GAP",
         xl="=IFERROR(AM42/BL42-1,0)", sql="DIV0(AUTO1, FINAL_CONT) - 1",
         note="Plan against the store's own raw measured mix. Note the workbook divides the "
              "OTHER way round here than in the three neighbours — AUTO/FINAL, not "
              "FINAL/AUTO. Preserved, because the GAP flag beside it is calibrated to it."),
    dict(step=37, col="BGT_VS_LM", label="BGT VS LM CONT%", fmt="pct", stage=20,
         band="SIZE CONT% GAP",
         xl="=IFERROR($BL42/DR42-1,0)*IF(RIGHT($V42,1)=\"W\",0,1)",
         sql="__GAP_LM__",
         note="Plan against last month (REF-2). ZEROED for any season ending in W — winter "
              "and pre-winter categories are not comparable to a 30-day window that may sit "
              "outside their season at all."),
    dict(step=38, col="BGT_VS_L3M", label="BGT VS L-3M CONT%", fmt="pct", stage=20,
         band="SIZE CONT% GAP",
         xl="=IFERROR($BL42/EM42-1,0)*IF(RIGHT($V42,1)=\"W\",0,1)",
         sql="__GAP_L3M__",
         note="Plan against the last three months (REF-3), same winter exclusion."),
    dict(step=None, col="GAP_STK", label="BGT VS ACT-STK GAP", fmt="text", stage=21,
         band="SIZE CONT% GAP",
         xl="=IF(BS42>30%,\"GAP\",IF(BS42<-30%,\"GAP\",\" \"))",
         sql="IFF(ABS(BGT_VS_STK) > 0.30, 'GAP', ' ')",
         note="The review flag. +/- 30% either way."),
    dict(step=None, col="GAP_AUTO", label="BGT VS AUTO GAP", fmt="text", stage=21,
         band="SIZE CONT% GAP",
         xl="=IF(BT42>30%,\"GAP\", IF(BT42<-30%,\"GAP\",\" \"))",
         sql="IFF(ABS(BGT_VS_AUTO) > 0.30, 'GAP', ' ')", note="As above."),
    dict(step=None, col="GAP_LM", label="BGT VS LM GAP", fmt="text", stage=21,
         band="SIZE CONT% GAP",
         xl="=IF(BU42>30%,\"GAP\", IF(BU42<-30%,\"GAP\",\" \"))",
         sql="IFF(ABS(BGT_VS_LM) > 0.30, 'GAP', ' ')", note="As above."),
    dict(step=None, col="GAP_L3M", label="BGT VS L-3M GAP", fmt="text", stage=21,
         band="SIZE CONT% GAP",
         xl="=IF(BV42>30%,\"GAP\", IF(BV42<-30%,\"GAP\",\" \"))",
         sql="IFF(ABS(BGT_VS_L3M) > 0.30, 'GAP', ' ')", note="As above."),
]
for _s in ALGO_STEPS:
    _s.setdefault("band", "ALGO")
MAX_STAGE = max(s["stage"] for s in ALGO_STEPS)


# ═══════════════════════════════════════════════════════════════════════════════
# THE ALGORITHM — NAT GRAIN
# ═══════════════════════════════════════════════════════════════════════════════
# Same shape, fourteen steps, grouped by (RDC_CD, MAJ_CAT). Formulas are NAT MAJ
# SIZE row 53. Two things differ from the ST sheet and both matter:
#   * only ONE minimum is read (column J — the big-store one), because an RDC has
#     no area; and
#   * the ALGO column's multipliers are 500%/300% against the ST sheet's 200%/150%,
#     and its PSF-ACH weight is 100% against 50%. A national mix is allowed to move
#     much further from raw sale share than a store's is. See _ref_derive().
GN = "PARTITION BY RDC_CD, MAJ_CAT"

NAT_STEPS: list[dict[str, Any]] = [
    dict(step=1, col="ACT_INACT", label="ACT/INACT SIZE LIST", fmt="text", stage=0,
         xl="(input column U)", sql="COALESCE(mm.ACT_INACT, 'IN')",
         note="Same master as the ST sheet's step 1 — this is where the ST sheet's XLOOKUP "
              "was pointing."),
    dict(step=2, col="ACT_FLAG", label="ACT/INACT SIZE LIST", fmt="num0", stage=0,
         xl="=+IF(U53=\"ACT\",1,0)", sql="IFF(COALESCE(mm.ACT_INACT,'IN') = 'ACT', 1, 0)",
         note="The 0/1 gate."),
    dict(step=3, col="ACT_COUNT", label="ACT SIZE COUNT", fmt="num0", stage=1,
         xl="=+COUNTIFS(V:V,1,R:R,R53)", sql=f"SUM(ACT_FLAG) OVER ({GN})",
         note="Active values in this RDC x category."),
    dict(step=4, col="MIN_CONT", label="MIN SZ%", fmt="pct", stage=1,
         xl="=XLOOKUP(F53&G53,'MIN SZ CONT%'!$E$4:$E$1048576,'MIN SZ CONT%'!$J$4:$J$1048576,0,0,1)*V53",
         sql="_MIN_BIG * ACT_FLAG",
         note="ONE minimum, not two. An RDC has no floor area, so the big-store column is "
              "used unconditionally — which is what the workbook does."),
    dict(step=5, col="AUTO1", label="AUTO SZ CONT% 1", fmt="pct", stage=1,
         xl="=+IF($J53=\"W\",IF(GD53>0,GD53,GY53),IF($J53=\"PW\",IF(FI53>0,FI53,GY53),"
            "IF($J53=\"A\",IF(EN53>0,EN53,GY53),IF($J53=\"OC\",IF(EN53>0,EN53,GY53),"
            "IF($J53=\"S\",IF(EN53>0,EN53,GY53),MAX(GY53,0))))))",
         sql="__AUTO1__",
         note="Identical season switch to the ST sheet's step 7, over the NAT reference "
              "blocks (which are the ST blocks summed up to the RDC)."),
    dict(step=6, col="AUTO2", label="AUTO SZ CONT% 2", fmt="pct", stage=2,
         xl="=+Y53*V53", sql="AUTO1 * ACT_FLAG", note="Gated."),
    dict(step=7, col="AUTO_MAJ", label="AUTO SZ CONT% (MAJ)", fmt="pct", stage=3,
         xl="=SUMIFS($Z:$Z,$R:$R,$R53)", sql=f"SUM(AUTO2) OVER ({GN})",
         note="Group total — the fallback denominator in step 11."),
    dict(step=8, col="REM1", label="REM SZ CONT%", fmt="pct", stage=3,
         xl="=MAX(Z53-X53,0)*V53", sql="GREATEST(AUTO2 - MIN_CONT, 0) * ACT_FLAG",
         note="Excess over the floor. No OLD/NEW fork here — an RDC is always 'OLD'."),
    dict(step=9, col="REM1_BTM", label="REM SZ BTM UP CONT%", fmt="pct", stage=4,
         xl="=SUMIFS($AB:$AB,$R:$R,$R53)", sql=f"SUM(REM1) OVER ({GN})",
         note="The pool."),
    dict(step=10, col="REM2", label="REM CONT%", fmt="pct", stage=4,
         xl="=1-SUMIFS($X:$X,$R:$R,$R53)*V53",
         sql=f"1 - SUM(MIN_CONT) OVER ({GN}) * ACT_FLAG",
         note="What is left after the floors. NOTE the '* ACT_FLAG' sits OUTSIDE the SUMIFS "
              "in the source, so an inactive row's REM2 is a flat 1 rather than 0 — it never "
              "reaches the answer because step 11 multiplies by the excess, which is 0 for "
              "an inactive row. Ported literally."),
    dict(step=11, col="AUTO_SZ2", label="AUTO SZ CONT% 2", fmt="pct", stage=5,
         xl="=X53+IFERROR(AB53/SUMIFS($AB:$AB,$R:$R,$R53),0)*MIN(AC53,AD53)",
         sql="MIN_CONT + DIV0(REM1, REM1_BTM) * LEAST(REM1_BTM, REM2)",
         note="Floor plus a share of the remainder — and the remainder is capped at the pool "
              "actually available (LEAST). The ST sheet has no such cap; this is the one "
              "place the two grains genuinely differ in method, not just in constants."),
    dict(step=12, col="FINAL_AUTO", label="FINAL AUTO CONT%", fmt="pct", stage=6,
         xl="=IF(W53=1,100%*V53,IFERROR(AE53/SUMIFS($AE:$AE,$R:$R,$R53),0))",
         sql=f"IFF(ACT_COUNT = 1, 1.0 * ACT_FLAG, DIV0(AUTO_SZ2, SUM(AUTO_SZ2) OVER ({GN})))",
         note="Normalised to 1 per RDC x category."),
    dict(step=13, col="FINAL_CONT", label="FINAL CONT%", fmt="pct", stage=7,
         xl="=+AF53", sql="FINAL_AUTO",
         note="THE NAT ANSWER, and the column the ST sheet's step 6 reads. A separate column "
              "from step 12 in the workbook because it is the hand-override point — somebody "
              "can type over FINAL CONT% without losing what the algorithm produced."),
    dict(step=14, col="CHECK_SUM", label="CHECK", fmt="pct", stage=8,
         xl="=IF($R53=$R52,AH52,SUMIFS(AG:AG,$R:$R,$R53))", sql=f"SUM(FINAL_CONT) OVER ({GN})",
         note="Must be 1.00 per RDC x category."),
]
for _s in NAT_STEPS:
    _s.setdefault("band", "ALGO")
NAT_MAX_STAGE = max(s["stage"] for s in NAT_STEPS)

NAT_HIER = [
    ("RDC_CD",     "RDC_CD",       "PART-A", "VARCHAR(20)",  "text", "key"),
    ("RDC_NM",     "RDC_NM",       "PART-A", "VARCHAR(100)", "text", "store master"),
    ("SEG",        "SEG",          "PART-B (PRODUCT HIERARCHY)", "VARCHAR(50)",  "text", "product master"),
    ("DIV",        "DIV",          "PART-B (PRODUCT HIERARCHY)", "VARCHAR(100)", "text", "product master"),
    ("SUB_DIV",    "SUB DIV",      "PART-B (PRODUCT HIERARCHY)", "VARCHAR(100)", "text", "product master"),
    ("MAJ_CAT",    "MAJCAT",       "PART-B (PRODUCT HIERARCHY)", "VARCHAR(100)", "text", "key"),
    ("SUB_VALUE",  "LEVEL VALUE",  "PART-B (PRODUCT HIERARCHY)", "VARCHAR(200)", "text", "key"),
    ("SIZE_GRP",   "LEVEL GRP",    "PART-B (PRODUCT HIERARCHY)", "VARCHAR(20)",  "text", "min-cont master"),
    ("SSN",        "SSN",          "PART-B (PRODUCT HIERARCHY)", "VARCHAR(20)",  "text", "product master"),
    ("REV_SSN",    "REV SSN",      "PART-B (PRODUCT HIERARCHY)", "VARCHAR(20)",  "text", "product master"),
    ("APF",        "APF",          "PART-B (PRODUCT HIERARCHY)", "FLOAT",        "num2", "store master, averaged over the RDC's stores"),
    ("AVG_DNSTY",  "AVG DNSTY",    "PART-B (PRODUCT HIERARCHY)", "FLOAT",        "num2", "product master DENSITY_7FT"),
    ("PER_PC_AREA", "PER PC AREA", "PART-B (PRODUCT HIERARCHY)", "FLOAT",        "num4", "APF / AVG_DNSTY"),
    ("K_RDC_MAJ",  "RDC-MAJCAT",   "COMB", "VARCHAR(140)", "text", "the group every NAT share is taken over"),
    ("K_MAJ_SUB",  "MAJCAT-LEVEL", "COMB", "VARCHAR(320)", "text", "MAJ_CAT || SUB_VALUE"),
]
NAT_HIER = [dict(zip(("col", "label", "band", "type", "fmt", "source"), c)) for c in NAT_HIER]

# The one NAT column that cannot exist until the ST grain does — written by a
# separate UPDATE after the ST insert. See the RUN ORDER note in the module header.
NAT_BACKREF = dict(
    step=None, col="ST_BTM_UP_AVG_CONT", label="ST-BTM UP AVG CONT%", fmt="pct",
    band="ALGO", stage=None,
    xl="=IFERROR(AVERAGEIFS('ST MAJ SIZE'!BL:BL,'ST MAJ SIZE'!$Q:$Q,$F53,"
       "'ST MAJ SIZE'!$R:$R,$G53,'ST MAJ SIZE'!BL:BL,\">0\"),0)",
    sql="AVG of GLD_CONT_ST_GRID.FINAL_CONT over (MAJ_CAT, SUB_VALUE) where FINAL_CONT > 0",
    note="What the stores actually came out at, averaged bottom-up, next to what the national "
         "mix said they should. The two are NOT expected to be equal — the national mix is an "
         "input to the stores, not a summary of them — and the gap is the point of the column.")


# ═══════════════════════════════════════════════════════════════════════════════
# COLUMN CATALOGUE — one definition, three consumers
# ═══════════════════════════════════════════════════════════════════════════════
def ref_col(n: int, measure: str) -> str:
    return f"R{n}_{measure}"


def st_columns(dim_label: str = "LEVEL", wins: list = None) -> list[dict[str, Any]]:
    """The full ordered ST grid spec: hierarchy, then ALGO, then REF-1..REF-7.

    Drives (a) the CREATE TABLE, (b) the grid's three-level header and (c) the Info
    page. One list, so a column cannot exist in the table and be missing from the
    document, or be documented and never written."""
    out: list[dict[str, Any]] = []
    for c in HIER_COLS:
        d = dict(c, group=c["band"], kind="hierarchy")
        if c["col"] == "SUB_VALUE":
            d["label"] = dim_label
        out.append(d)
    for s in ALGO_STEPS:
        out.append(dict(col=s["col"], label=s["label"], band=s["band"], group=s["band"],
                        type="FLOAT" if s["fmt"] != "text" else "VARCHAR(20)",
                        fmt=s["fmt"], kind="algo", step=s["step"],
                        xl=s["xl"], sql=_step_sql(s, wins), source=s["note"]))
    for w in (wins or WINDOWS):
        grp = f"REF-{w['no']} ({w['label']})"
        for m in REF_MEASURES:
            out.append(dict(col=ref_col(w["no"], m["col"]), label=m["label"], band="REFERENCE",
                            group=grp, type="VARCHAR(10)" if m["kind"] == "meta" else "FLOAT",
                            fmt=m["fmt"], kind="reference", refNo=w["no"], measure=m["col"],
                            measureKind=m["kind"]))
    return out


def nat_columns(dim_label: str = "LEVEL", wins: list = None) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for c in NAT_HIER:
        d = dict(c, group=c["band"], kind="hierarchy")
        if c["col"] == "SUB_VALUE":
            d["label"] = dim_label
        out.append(d)
    for s in NAT_STEPS + [NAT_BACKREF]:
        out.append(dict(col=s["col"], label=s["label"], band=s["band"], group=s["band"],
                        type="FLOAT" if s["fmt"] != "text" else "VARCHAR(20)",
                        fmt=s["fmt"], kind="algo", step=s["step"],
                        xl=s["xl"], sql=_step_sql(s, wins), source=s["note"]))
    for w in (wins or WINDOWS):
        grp = f"REF-{w['no']} ({w['label']})"
        for m in REF_MEASURES:
            out.append(dict(col=ref_col(w["no"], m["col"]), label=m["label"], band="REFERENCE",
                            group=grp, type="VARCHAR(10)" if m["kind"] == "meta" else "FLOAT",
                            fmt=m["fmt"], kind="reference", refNo=w["no"], measure=m["col"],
                            measureKind=m["kind"]))
    return out


# Provenance columns every result row carries, appended after the catalogue.
RUN_COLS = [("RUN_ID", "VARCHAR(40)"), ("DIM_COL", "VARCHAR(40)"),
            ("CREATED_AT", "TIMESTAMP_NTZ"), ("CREATED_BY", "VARCHAR(100)")]


# Tables this PROCESS has already reconciled against a given column set. ensure_table
# costs a CREATE, an INFORMATION_SCHEMA read and potentially a string of ALTERs, and
# the answer cannot change under us: the only thing that adds a column is this module,
# in this process. Measured at 7.3 s of a 53 s single-store run.
_ENSURED: set = set()


def ensure_table(table: str, cols: list[dict[str, Any]], conn) -> None:
    """CREATE IF NOT EXISTS, then ADD COLUMN IF NOT EXISTS for anything the
    catalogue has grown since. Same lazy-DDL contract as the sub-level family
    (db-scripts/93): the table follows the code, never the other way round."""
    sig = (table, tuple(c["col"] for c in cols))
    if sig in _ENSURED:
        return
    defs = ", ".join(f'"{c["col"]}" {c["type"]}' for c in cols)
    extra = ", ".join(f"{n} {t}" for n, t in RUN_COLS)
    sfdb.execute(f"CREATE TABLE IF NOT EXISTS {table} ({defs}, {extra})", conn=conn)
    schema, name = table.split(".")[-2], table.split(".")[-1]
    have = {r["COLUMN_NAME"].upper() for r in sfdb.columns_of(schema, name)}
    for c in cols:
        if c["col"].upper() not in have:
            sfdb.execute(f'ALTER TABLE {table} ADD COLUMN IF NOT EXISTS "{c["col"]}" {c["type"]}',
                         conn=conn)
    _ENSURED.add(sig)


# ═══════════════════════════════════════════════════════════════════════════════
# WINDOW RESOLUTION
# ═══════════════════════════════════════════════════════════════════════════════
def _month_start(d: date, back: int) -> date:
    y, m = d.year, d.month - back
    while m <= 0:
        m += 12
        y -= 1
    return date(y, m, 1)


def _month_end(d: date) -> date:
    return (date(d.year + (d.month == 12), (d.month % 12) + 1, 1) - timedelta(days=1))


def resolve_windows(anchor: date, windows: Optional[list[dict]] = None) -> list[dict]:
    """Turn window RULES into concrete (from, to, days) triples.

    `anchor` is the last date with facts, not today: a run made on a Monday whose
    stock feed last landed on Friday must measure the seven days to Friday, or
    "L7D" quietly becomes L5D.

    WHEN `windows` IS SUPPLIED IT IS THE COMPLETE DEFINITION, not a patch — the
    caller may hand over three blocks or twenty, in any order, with any labels. That
    is what makes the block COUNT a per-run choice rather than a constant. Each entry
    may carry:

        no        block number (1-based). Missing ones are numbered in order.
        code      short name, used in the CSV header
        label     what the grid and the Info page print
        rule      last_days:N | last_months:N | ly_months:M1:M2 — only used to
                  compute a default frm/to when they are not given outright
        frm / to  explicit dates, which override the rule
        days      the STR and GP-PSF divisor (NOT the window length — see WINDOWS)
        ssn       seasons this block serves in step 7
        fallback  the block every other season falls back to
        newStore  step 19's NEW branch takes the GREATEST of these
        gapStk / gapLm / gapL3m   which block each gap diagnostic reads
        agg       'total' (the window's total, the default) or 'avg'
        basis     'day' or 'month' — the unit an 'avg' block is averaged over.
                  Missing, it is taken from the rule: last_days:N is a day block,
                  everything else a month one.

    A block with no rule and no dates is REFUSED rather than silently measured over
    nothing: an all-zero reference block does not look like an error further down,
    it looks like a category that did not sell."""
    if windows:
        if len(windows) > MAX_WINDOWS:
            raise HTTPException(400, f"{len(windows)} reference blocks requested; the "
                                     f"limit is {MAX_WINDOWS}. Each block adds 21 columns "
                                     f"to both result tables.")
        by_no = {w["no"]: w for w in WINDOWS}
        out = []
        for i, o in enumerate(windows, start=1):
            no = int(o.get("no") or i)
            base = by_no.get(no, {})
            rec = {
                "no": no,
                "code": str(o.get("code") or base.get("code") or f"REF{no}")[:30],
                "label": str(o.get("label") or base.get("label") or f"REF-{no}")[:60],
                "rule": o.get("rule") or base.get("rule"),
                "role": o.get("role") or base.get("role") or "custom",
                # days is settled AFTER the dates are known, from the span -- an
                # explicitly supplied value still wins.
                "days": int(o["days"]) if o.get("days") else None,
                "ssn": [str(x).strip().upper() for x in (o.get("ssn") or []) if str(x).strip()],
                "fallback": bool(o.get("fallback")),
                "newStore": bool(o.get("newStore")),
                "gapStk": bool(o.get("gapStk")),
                "gapLm": bool(o.get("gapLm")),
                "gapL3m": bool(o.get("gapL3m")),
                "agg": _norm_agg(o.get("agg", base.get("agg"))),
                "basis": _basis_of(o, base),
            }
            frm, to = o.get("frm"), o.get("to")
            if not (frm and to):
                if not rec["rule"]:
                    raise HTTPException(400, f"reference block {no} ({rec['label']}) has "
                                             f"neither dates nor a rule to derive them from.")
                d_frm, d_to = _apply_rule(rec["rule"], anchor)
                frm, to = frm or str(d_frm), to or str(d_to)
            rec["frm"], rec["to"] = str(frm)[:10], str(to)[:10]
            # A MONTH BASIS expresses the window in WHOLE calendar months, so it is
            # widened to the ends of the months it touches -- total or average. The
            # editor picks months for such a block; this is the same guarantee for
            # anything posting the API directly, and the snapped dates go back in the
            # response and into the run record, so nothing is hidden.
            #
            # It matters most on an AVERAGE, where the divisor is a COUNT of months:
            # thirteen days of August and seventeen of September would otherwise be
            # divided by two and reported as a monthly figure. A block that never says
            # 'month' is never touched -- see _norm_basis on why a rule-less block
            # defaults to 'day' rather than being rounded on its owner's behalf.
            if rec["basis"] == "month":
                rec["frm"], rec["to"] = _iso_month_start(rec["frm"]), _iso_month_end(rec["to"])
            if not rec["days"]:
                rec["days"] = win_days(rec)
            if rec["frm"] > rec["to"]:
                raise HTTPException(400, f"reference block {no} ({rec['label']}) runs "
                                         f"backwards: {rec['frm']} to {rec['to']}.")
            rec["custom"] = True
            out.append(rec)
        # Exactly one fallback. Nothing downstream crashes without it — ssn_fallback()
        # takes the last block — but the run would silently measure unclaimed seasons
        # over whichever block happened to be last, so it is settled here and recorded.
        if not any(w["fallback"] for w in out):
            out[-1]["fallback"] = True
        else:
            seen = False
            for w in out:
                if w["fallback"] and seen:
                    w["fallback"] = False
                seen = seen or w["fallback"]
        return out

    out = []
    for w in WINDOWS:
        frm, to = _apply_rule(w["rule"], anchor)
        rec = dict(w)
        rec.update(frm=str(frm), to=str(to), custom=False)
        rec.setdefault("ssn", [])
        rec["agg"] = _norm_agg(rec.get("agg"))
        rec["basis"] = _norm_basis(rec.get("basis"), rec.get("rule"))
        if rec["basis"] == "month":
            # Same whole-month guarantee as the supplied-windows branch above. The
            # month-basis defaults are all resolved from last_months / ly_months rules
            # and are already whole months, so this changes none of them -- it is here
            # so that editing a date into WINDOWS cannot produce a half month.
            rec["frm"], rec["to"] = _iso_month_start(rec["frm"]), _iso_month_end(rec["to"])
        # After the basis is settled and the dates snapped, because win_days reads
        # both: a month block reports one month's length, not the window's.
        rec["days"] = win_days(rec)
        for f in ("fallback", "newStore", "gapStk", "gapLm", "gapL3m"):
            rec.setdefault(f, False)
        out.append(rec)
    return out


def _norm_agg(val) -> str:
    """'total' unless the caller clearly asked for an average.

    Anything unrecognised is TOTAL, deliberately: total is the workbook's behaviour
    and the one this module shipped with, so a typo or an older client that knows
    nothing about the field must not quietly change what a run measures."""
    return "avg" if str(val or "").strip().lower() in ("avg", "average", "mean") else "total"


def _norm_basis(val, rule=None) -> str:
    """'day' or 'month'.

    Unset, it follows the RULE the window was written with: `last_days:N` is a day
    block, `last_months:` / `ly_months:` a month one, so the seven defaults come out
    labelled the way their own names already read.

    A block with NEITHER a basis nor a rule is a raw pair of dates, and those get
    'day'. That is the conservative answer, and it matters because a month block's
    window is snapped out to whole months: defaulting a rule-less block to 'month'
    would widen dates its caller typed by hand and never asked to have rounded."""
    v = str(val or "").strip().lower()
    if v.startswith("m"):
        return "month"
    if v.startswith("d"):
        return "day"
    r = str(rule or "")
    return "month" if (r.startswith("last_months") or r.startswith("ly_months")) else "day"


def _basis_of(o: dict, base: dict) -> str:
    """The basis for ONE submitted window, in precedence order.

    A supplied block inherits what it does not say from the DEFAULT of the same block
    number (`base`) -- that is how code, label and rule already work. Basis cannot use
    that fallback blindly, because a caller who sends `{"no": 1, "rule": "last_months:3"}`
    would inherit block 1's `day` and get a day window out of a months rule. What the
    caller ACTUALLY SENT has to win over what the slot happens to default to:

        1. an explicit `basis`
        2. else an explicit `rule`, read for what it implies
        3. else the default block's basis, then its rule

    Only reachable through the API; the editor sends both fields on every block."""
    if o.get("basis"):
        return _norm_basis(o["basis"])
    if o.get("rule"):
        return _norm_basis(None, o["rule"])
    return _norm_basis(base.get("basis"), base.get("rule"))


def _iso_month_start(d) -> str:
    """'2026-08-19' -> '2026-08-01'. Pure string work: the input is already an ISO date
    and anything that is not is handed back untouched rather than guessed at.

    NOT `_month_start`, which is a different function taking a date and a month offset.
    Shadowing it broke every rule-resolved window with a TypeError -- caught only
    because the all-total equivalence test re-resolves the default windows."""
    s = str(d)[:10]
    return f"{s[:7]}-01" if len(s) == 10 else s


def _iso_month_end(d) -> str:
    """'2026-09-17' -> '2026-09-30'. Wraps `_month_end`, which works in dates."""
    try:
        return str(_month_end(date.fromisoformat(str(d)[:10])))
    except ValueError:
        return str(d)[:10]


def span_months(frm, to) -> int:
    """Calendar months a window touches, both ends INCLUSIVE.

    01-Jun..31-Aug is 3, and so is 15-Jun..02-Aug: this counts the months the window
    REACHES INTO, which is the same set `DATE_TRUNC('MONTH', DT)` groups the facts
    into. It is only used to express a month-average per day (see ref_div_days); the
    divisor the numbers are actually built on is the count of months that MEASURED
    something, and that one is per row and lives in SQL."""
    try:
        d0 = date.fromisoformat(str(frm)[:10])
        d1 = date.fromisoformat(str(to)[:10])
    except ValueError:
        return 1
    return max((d1.year - d0.year) * 12 + (d1.month - d0.month) + 1, 1)


def win_days(w: dict) -> int:
    """A block's own DAYS — the number the card shows and a run stores.

    It is read in the unit the block is measured in, because that is the unit
    everything else on the card is already in:

        per day    the calendar days the window covers (01-Jun..31-Aug = 92).
        per month  the AVERAGE LENGTH OF ONE OF ITS MONTHS, to the nearest whole
                   day. June, July and August is (30+31+31)/3 = 30.67, so the field
                   reads 31 — not 92.

    User, 2026-09-21: "if per day selection then count number of days but if select
    per month then month days average ... (30+31+30)/3=30.33 consider 30, suppose
    29.6 then consider 30". Rounded HALF UP, not to even: 30.5 is 31.

    The window's full length is not lost — it is this times `span_months`, which is
    what `ref_div_days` rebuilds for a total."""
    days = span_days(w["frm"], w["to"])
    if _norm_basis(w.get("basis"), w.get("rule")) != "month":
        return days
    return max(int(days / span_months(w["frm"], w["to"]) + 0.5), 1)


def ref_div_days(w: dict) -> float:
    """The DAYS that `_ref_derive` should divide STR and GP-PSF by, given how the
    block is aggregated.

    STR is AVG_Q / SALE_Q * DAYS and GP-PSF is GM_V / DISP_AREA / DAYS. Both are
    written against the window's TOTAL, so once the raw measures are divided by
    something, this has to be divided by the same thing or the two columns stop
    meaning "days of cover" and "profit per square foot per day".

        total        the whole window in days. On a month block DAYS is one month's
                     length, so it is put back over the months the window covers.
        avg / day    1 — the raws are already per day
        avg / month  DAYS itself, which on a month block already IS days per month —
                     the raws are per month, so this turns them back into per day

    Which is why neither column moves when the aggregation changes; only SALE CONT%
    and STOCK CONT% do, and only on the month basis.

    A month block's DAYS is a WHOLE number of days (see win_days), and rounding it
    must not drag STR and GP-PSF along with it: 92 days over three months displays
    as 31, and reading that back as 3 x 31 = 93 would move a diagnostic by a day for
    no reason anyone asked for. So an UNEDITED month block is put back over its real
    dates, exactly as before this field was rounded; only a DAYS somebody typed over
    is taken literally — which is what typing over it is for."""
    month = _norm_basis(w.get("basis"), w.get("rule")) == "month"
    derived = win_days(w)
    days = float(w.get("days") or derived)
    typed = month and int(days) != derived
    if _norm_agg(w.get("agg")) != "avg":
        if not month:
            return max(days, 1.0)
        return (max(days * span_months(w["frm"], w["to"]), 1.0) if typed
                else float(span_days(w["frm"], w["to"])))
    if month:
        return (max(days, 1.0) if typed
                else max(span_days(w["frm"], w["to"]) / span_months(w["frm"], w["to"]), 1.0))
    return 1.0


def span_days(frm, to) -> int:
    """Calendar days a window covers, both ends INCLUSIVE.

    01-Jun to 31-Aug is 92 days, not 91: a window that starts and ends on the same day
    is one day of trading, not zero. This is the STR and GP-PSF divisor -- see WINDOWS
    for why it used to be a constant and why it is not any more."""
    try:
        d0 = date.fromisoformat(str(frm)[:10])
        d1 = date.fromisoformat(str(to)[:10])
    except ValueError:
        return 30
    return max((d1 - d0).days + 1, 1)


def _apply_rule(rule: str, anchor: date):
    kind, *args = str(rule).split(":")
    if kind == "last_days":
        return anchor - timedelta(days=int(args[0]) - 1), anchor
    if kind == "last_months":
        n = int(args[0])
        to = _month_end(_month_start(anchor, 1))          # the last COMPLETE month
        return _month_start(to, n - 1), to
    if kind == "ly_months":
        m1, m2 = int(args[0]), int(args[1])
        y1 = anchor.year - 1
        # A window that wraps the new year (NOV -> JAN) ends in the following year.
        y2 = y1 + (1 if m2 < m1 else 0)
        return date(y1, m1, 1), _month_end(date(y2, m2, 1))
    raise HTTPException(400, f"unknown window rule '{rule}'")


# ═══════════════════════════════════════════════════════════════════════════════
# SQL BUILDERS
# ═══════════════════════════════════════════════════════════════════════════════
def _in_list(vals: Optional[list[str]]) -> Optional[str]:
    """Values for an IN-list, UPPER-CASED.

    Every column these are compared against is wrapped in TRIM(UPPER(...)) -- the
    module-wide rule for an AKS master filter (ref_aks_master_filter_case) -- so the
    literals have to be upper-cased too. Without it a planner typing 'hb05' gets a
    clean run over zero rows and nothing on screen says why.

    A value that does not match _SAFE is DROPPED, not escaped: a filter is a
    convenience, and a silently-dropped odd value beats an injection surface."""
    clean = [str(v).strip().upper() for v in (vals or [])
             if str(v).strip() and _SAFE.match(str(v).strip())]
    return ", ".join(_q(v) for v in clean) if clean else None



def _norm_key(expr: str) -> str:
    """Normalise a level VALUE so the same size is one key everywhere.

    THE PROBLEM THIS SOLVES, WHICH COSTS A WHOLE RUN WHEN IT IS MISSED.
    Excel stores a numeric size as a NUMBER, so every route out of a workbook renders
    it '32.0' while V2RETAIL.SILVER.VW_PRODUCT_MASTER (and BRONZE.ST_MAJ_CAT_SZ_CONT)
    say '32'. Nothing errors: the uploaded floor simply never meets the measured
    history, the value splits into two rows -- one with a floor and no sale, one with
    sale and no floor and therefore inactive -- and the run finishes green with every
    contribution equal to its min-cont floor. MEASURED on the first end-to-end run of
    this module: HB05 x M_JEANS came out 18.87 / 18.87 / 18.87 / 18.87 / 9.43 / 7.55 /
    7.55, which is the floors normalised and no sale history at all.

    '32.0' -> '32', and '10.00' -> '10'. A genuine fractional size ('3.5'), a lettered
    one ('XL', '2XL') and a range ('0-3M') are left exactly as they are.

    'XXL' -> '2XL', 'XXXL' -> '3XL' and so on (see _XL_KEY_PATTERN): the product
    master and the min master spell the extended sizes differently."""
    k = f"REGEXP_REPLACE(TRIM(UPPER(TO_VARCHAR({expr}))), {_NUM_KEY_SQL})"
    return (f"IFF(REGEXP_LIKE({k}, {_sql_lit(_XL_KEY_PATTERN)}), "
            f"TO_VARCHAR(LENGTH({k}) - 1) || 'XL', {k})")


def _raw_ref_wide(level: dict, wins: list, bounds: dict, st_in, mj_in, slug: str) -> str:
    """The whole reference band, RAW and already WIDE, in ONE pass over each fact.

    ─────────────────────────────────────────────────────────────────────────────
    WHY THIS IS SHAPED THE WAY IT IS. MEASURED, NOT ASSUMED.
    ─────────────────────────────────────────────────────────────────────────────
    The first version emitted one SELECT per window per fact and UNION ALL'd them:
    7 windows x 2 facts = 14 scans, then a long->wide pivot. A run for ONE STORE and
    ONE CATEGORY -- sixteen output rows -- took 291 SECONDS, and the count / NAT / ST
    phases each rebuilt the whole union, so the fact was scanned three times over.

    Two things were wrong, and the filter was not one of them: `ST_CD = 'HB05'` over a
    year of sale rows answers in 0.3 s, and wrapping it in TRIM(UPPER(...)) costs
    nothing measurable.

      1. SEVEN DATE RANGES OVER ONE FACT IS ONE SCAN, NOT SEVEN. Every window is a
         range over the same table, so the scan covers min(frm)..max(to) once and each
         window becomes a conditional SUM. For the default windows that span is about a
         year -- which is what the L12M window alone was already scanning.
      2. IT COMES OUT WIDE. The long form existed only to be pivoted back by
         `ref_wide`; building the columns directly removes the pivot and the
         intermediate entirely.

    The caller materialises the result ONCE per run (see `_run`), so the count, the NAT
    phase and the ST phase share it instead of each paying for it.

    ─────────────────────────────────────────────────────────────────────────────
    TOTAL vs AVERAGE, AND WHY THE SHAPE VARIES WITH THE WINDOWS
    ─────────────────────────────────────────────────────────────────────────────
    Each block says how it is measured (`agg` = total | avg, `basis` = day | month;
    see HOW A BLOCK IS AGGREGATED above the WINDOWS list), and the CTE chain is built
    to suit the blocks actually asked for rather than always paying for the heaviest
    form:

      every block agg='total'   exactly the query described above. Sale is one
                                conditional SUM per window; stock is `DT IN (...)`
                                over just the opening and closing days. This is the
                                default, so a run that does not ask for an average
                                costs precisely what it cost before.
      any block avg + month     sale gains a `sale_m` level grouped by
                                DATE_TRUNC('MONTH', DT), and `sale_w` aggregates it a
                                second time. That second pass is what makes "only the
                                months that are > 0" expressible at all:
                                COUNT_IF(month total > 0) is the divisor, per key and
                                PER MEASURE, which is Excel's AVERAGEIF(range, ">0").
      any block avg             stock can no longer be two date lookups -- an average
                                needs every day in the window -- so the stock scan
                                widens to the whole span and rolls up through
                                `stock_d` (one row per key per day). A month-average
                                block adds `stock_m` on top of it: the mean of each
                                month's mean daily stock, over the months that had any.

    A day-average divides the FLOW measures by the block's own DAYS (the field on the
    card), and averages STOCK over the days the feed actually has. Those are not the
    same divisor on purpose: sale that did not happen is a real zero, whereas a day
    with no stock row is a day the feed did not cover, and counting it as zero stock
    would report a level that never existed.

    MEASURED 2026-09-18, and it is why that distinction is not academic:
    `BRONZE.DAY_WISE_ST_VAR_STOCK` held TEN distinct dates in the 92-day window
    01-Jun..31-Aug-2026, all of them 21-Aug to 31-Aug -- it is a short-retention
    rolling feed, not a 92-day history. Dividing stock by the 92-day span would have
    reported a level about nine times too small, with nothing to show for it. The
    TOTAL path already lives with the same limit: `_stock_bounds` takes the first and
    last date the fact HAS inside the window, so an L3M block's "opening" stock is
    21-Aug, not 01-Jun. A month-average of stock is therefore usually one month's
    mean, because only one month has any.

    Under any average both the OPENING and CLOSING stock columns carry the same
    figure -- the window's mean. 0001 AVG-Q is defined as (OP+CL)/2, so writing the
    mean into both makes AVG-Q come out as the mean and every derived formula
    downstream keeps working untouched."""
    src = level["src"]
    dim = f"NULLIF({_norm_key(f'pm.{src}')}, '')"
    # ONLY THE TWO MASTERS DEFINE WHAT EXISTS (user, 2026-10-26: "consider only
    # product and store master"). The facts carry SAP's own MAJ_CAT stamp, which is
    # finer than the product master -- L_JEANS_BLU / _BLK / _COL, L_JEGGING ... --
    # 543 of 973 fact categories since Oct-25, 3.55% of sale qty. Those rows used to
    # get a contribution of their own with SEG/DIV blank; now they are out of scope,
    # as everywhere else in the module (feedback_aks_module_masters).
    where_extra = (f" AND TRIM(UPPER(f.MAJ_CAT)) IN (SELECT TRIM(UPPER(MAJ_CAT)) FROM {DIM_PRODUCT})"
                   f" AND TRIM(UPPER(f.ST_CD)) IN (SELECT TRIM(UPPER(ST_CD)) FROM {DIM_STORE})")
    if st_in:
        where_extra += f" AND TRIM(UPPER(f.ST_CD)) IN ({st_in})"
    if mj_in:
        where_extra += f" AND TRIM(UPPER(f.MAJ_CAT)) IN ({mj_in})"

    span_lo = min(w["frm"] for w in wins)
    span_hi = max(w["to"] for w in wins)
    keys = ("TRIM(UPPER(f.ST_CD)) AS ST_CD, TRIM(UPPER(f.MAJ_CAT)) AS MAJ_CAT, "
            f"{dim} AS SUB_VALUE")
    pm_join = f"JOIN {PROD_MASTER} pm ON pm.ARTICLE_NUMBER = f.ARTICLE_NUMBER"

    def mode(w):
        return _norm_agg(w.get("agg")), _norm_basis(w.get("basis"), w.get("rule"))

    mon_win = [w for w in wins if mode(w) == ("avg", "month")]
    avg_win = [w for w in wins if mode(w)[0] == "avg"]

    # ── sale and gross margin: one scan across the union of every window's span ──
    FLOW = ("SALE_Q", "SALE_V", "GM_V")
    sale_in, sale_out, sale_flat = [], [], []
    for w in wins:
        n, a, b = w["no"], _q(w["frm"]), _q(w["to"])
        rng = f"f.DT BETWEEN {a} AND {b}"
        agg, basis = mode(w)
        # Only ever used on a DAY average below, where DAYS is the window's own
        # span; a month block's DAYS is one month and never reaches this branch.
        div = float(w.get("days") or win_days(w))
        for m in FLOW:
            c, sc = ref_col(n, m), _scale_of(m)
            raw = f"SUM(IFF({rng}, TRY_TO_DOUBLE(TO_VARCHAR(f.{m})), 0))"
            sale_in.append(f"{raw} AS {c}")
            if agg == "avg" and basis == "month":
                # The divisor is the number of MONTHS this measure was > 0 in, for this
                # key -- not the months the window spans. A size that sold in one month
                # of three averages over that one month.
                sale_out.append(f"DIV0(SUM({c}), COUNT_IF({c} > 0)) / {sc} AS {c}")
            elif agg == "avg":
                sale_out.append(f"SUM({c}) / {div:g} / {sc} AS {c}")
                sale_flat.append(f"{raw} / {div:g} / {sc} AS {c}")
            else:
                sale_out.append(f"SUM({c}) / {sc} AS {c}")
                sale_flat.append(f"{raw} / {sc} AS {c}")

    if mon_win:
        sale_cte = f"""
    sale_m AS (
        SELECT {keys}, DATE_TRUNC('MONTH', f.DT) AS MM, {', '.join(sale_in)}
        FROM {SALE_FACT} f
        {pm_join}
        WHERE f.DT BETWEEN {_q(span_lo)} AND {_q(span_hi)}
          AND {dim} IS NOT NULL{where_extra}
        GROUP BY 1, 2, 3, 4
    ),
    sale_w AS (
        SELECT ST_CD, MAJ_CAT, SUB_VALUE, {', '.join(sale_out)}
        FROM sale_m GROUP BY 1, 2, 3
    )"""
    else:
        sale_cte = f"""
    sale_w AS (
        SELECT {keys}, {', '.join(sale_flat)}
        FROM {SALE_FACT} f
        {pm_join}
        WHERE f.DT BETWEEN {_q(span_lo)} AND {_q(span_hi)}
          AND {dim} IS NOT NULL{where_extra}
        GROUP BY 1, 2, 3
    )"""

    # ── stock ─────────────────────────────────────────────────────────────────
    tags = ", ".join(_q(t) for t in STOCK_TAGS)
    if not avg_win:
        # Every block is a TOTAL, so opening and closing are two specific days per
        # window and `DT IN (...)` over the whole set is one narrow scan.
        stock_cols, dts = [], set()
        for w in wins:
            n = w["no"]
            op, cl = bounds.get(n, (None, None))
            for dt, mq, mv in ((op, "OP_STK_Q", "OP_STK_V"), (cl, "CL_STK_Q", "CL_STK_V")):
                if dt:
                    dts.add(dt)
                    stock_cols.append(f"SUM(IFF(f.DT = {_q(dt)}, "
                                      f"TRY_TO_DOUBLE(TO_VARCHAR(f.STOCK_Q)), 0)) "
                                      f"/ {_scale_of(mq)} AS {ref_col(n, mq)}")
                    stock_cols.append(f"SUM(IFF(f.DT = {_q(dt)}, "
                                      f"TRY_TO_DOUBLE(TO_VARCHAR(f.STOCK_V)), 0)) "
                                      f"/ {_scale_of(mv)} AS {ref_col(n, mv)}")
                else:
                    # No stock in that window at all. The block still runs on sale and
                    # GM; its stock columns are zero rather than the block being dropped.
                    stock_cols.append(f"0::FLOAT AS {ref_col(n, mq)}")
                    stock_cols.append(f"0::FLOAT AS {ref_col(n, mv)}")
        day_list = ", ".join(_q(d) for d in sorted(dts)) or "'1900-01-01'"
        stock_cte = f"""
    stock_w AS (
        SELECT {keys}, {', '.join(stock_cols)}
        FROM {STOCK_FACT} f
        {pm_join}
        WHERE f.DT IN ({day_list}) AND f.KPI IN ({tags})
          AND {dim} IS NOT NULL{where_extra}
        GROUP BY 1, 2, 3
    )"""
    else:
        # At least one block is an average, which needs every day in its window, so the
        # scan widens to the span and rolls up to one row per key per day first. The
        # TOTAL blocks still read their two dates -- off `stock_d` now instead of the
        # fact, which is cheaper, not dearer.
        dw, mm, mw, mw_names = [], [], [], []
        for w in wins:
            n, a, b = w["no"], _q(w["frm"]), _q(w["to"])
            rng = f"DT BETWEEN {a} AND {b}"
            agg, basis = mode(w)
            if agg == "avg" and basis == "month":
                mm.append(f"AVG(IFF({rng}, SQ, NULL)) AS M{n}_Q")
                mm.append(f"AVG(IFF({rng}, SV, NULL)) AS M{n}_V")
                for meas, sfx in (("OP_STK_Q", "Q"), ("CL_STK_Q", "Q"),
                                  ("OP_STK_V", "V"), ("CL_STK_V", "V")):
                    c = ref_col(n, meas)
                    mw.append(f"COALESCE(AVG(IFF(M{n}_{sfx} > 0, M{n}_{sfx}, NULL)), 0)"
                              f" / {_scale_of(meas)} AS {c}")
                    mw_names.append(c)
            elif agg == "avg":
                for meas, v in (("OP_STK_Q", "SQ"), ("CL_STK_Q", "SQ"),
                                ("OP_STK_V", "SV"), ("CL_STK_V", "SV")):
                    dw.append(f"COALESCE(AVG(IFF({rng}, {v}, NULL)), 0)"
                              f" / {_scale_of(meas)} AS {ref_col(n, meas)}")
            else:
                op, cl = bounds.get(n, (None, None))
                for dt, mq, mv in ((op, "OP_STK_Q", "OP_STK_V"),
                                   (cl, "CL_STK_Q", "CL_STK_V")):
                    if dt:
                        dw.append(f"SUM(IFF(DT = {_q(dt)}, SQ, 0)) / {_scale_of(mq)} "
                                  f"AS {ref_col(n, mq)}")
                        dw.append(f"SUM(IFF(DT = {_q(dt)}, SV, 0)) / {_scale_of(mv)} "
                                  f"AS {ref_col(n, mv)}")
                    else:
                        dw.append(f"0::FLOAT AS {ref_col(n, mq)}")
                        dw.append(f"0::FLOAT AS {ref_col(n, mv)}")

        stock_cte = f"""
    stock_d AS (
        SELECT {keys}, f.DT AS DT,
               SUM(TRY_TO_DOUBLE(TO_VARCHAR(f.STOCK_Q))) AS SQ,
               SUM(TRY_TO_DOUBLE(TO_VARCHAR(f.STOCK_V))) AS SV
        FROM {STOCK_FACT} f
        {pm_join}
        WHERE f.DT BETWEEN {_q(span_lo)} AND {_q(span_hi)} AND f.KPI IN ({tags})
          AND {dim} IS NOT NULL{where_extra}
        GROUP BY 1, 2, 3, 4
    ),
    {'stock_dw' if mm else 'stock_w'} AS (
        SELECT ST_CD, MAJ_CAT, SUB_VALUE{(', ' + ', '.join(dw)) if dw else ''}
        FROM stock_d GROUP BY 1, 2, 3
    )"""
        if mm:
            stock_cte += f""",
    stock_m AS (
        SELECT ST_CD, MAJ_CAT, SUB_VALUE, DATE_TRUNC('MONTH', DT) AS MM, {', '.join(mm)}
        FROM stock_d GROUP BY 1, 2, 3, 4
    ),
    stock_mw AS (
        SELECT ST_CD, MAJ_CAT, SUB_VALUE, {', '.join(mw)}
        FROM stock_m GROUP BY 1, 2, 3
    ),
    stock_w AS (
        SELECT d.*, {', '.join(f'COALESCE(m.{c}, 0) AS {c}' for c in mw_names)}
        FROM stock_dw d
        LEFT JOIN stock_mw m ON m.ST_CD = d.ST_CD AND m.MAJ_CAT = d.MAJ_CAT
                            AND m.SUB_VALUE = d.SUB_VALUE
    )"""

    raw_all = [ref_col(w["no"], m) for w in wins for m in RAW_MEASURES]
    # Which side each measure actually comes from. sale_w has no stock columns and
    # stock_w has no sale ones, so a blanket COALESCE(s.x, k.x) over every measure
    # asks each CTE for columns it does not have.
    sale_only = set(FLOW)
    pick = {c: ("s" if m in sale_only else "k")
            for w in wins for m in RAW_MEASURES for c in [ref_col(w["no"], m)]}

    # ── the override, pivoted to the same shape ────────────────────────
    ovr_cols, ovr_src = [], []
    for w in wins:
        n = w["no"]
        for m in RAW_MEASURES:
            ovr_cols.append(f"MAX(IFF(REF_NO = {n}, {m}, NULL)) AS {ref_col(n, m)}")
        ovr_src.append(f"MAX(IFF(REF_NO = {n}, 1, 0)) AS {ref_col(n, 'HAS')}")

    # An override REPLACES a block; it never adds to one. COALESCE would be wrong --
    # a legitimate uploaded 0 must beat a derived 200, which is the point of being
    # able to override at all. So the choice is made per BLOCK on its presence flag.
    # It is also taken AS IT STANDS: an override on a block set to AVERAGE is read as
    # an average, because nothing here can know what a typed number was the total of.
    merged = []
    for w in wins:
        n = w["no"]
        for m in RAW_MEASURES:
            c = ref_col(n, m)
            merged.append(f"IFF(COALESCE(o.{ref_col(n, 'HAS')}, 0) = 1, "
                          f"COALESCE(o.{c}, 0), COALESCE(r.{c}, 0)) AS {c}")
        merged.append(f"IFF(COALESCE(o.{ref_col(n, 'HAS')}, 0) = 1, 'upload', 'derived') "
                      f"AS {ref_col(n, 'SRC')}")

    return f"""{sale_cte},{stock_cte},
    raw_w AS (
        SELECT COALESCE(s.ST_CD, k.ST_CD) AS ST_CD,
               COALESCE(s.MAJ_CAT, k.MAJ_CAT) AS MAJ_CAT,
               COALESCE(s.SUB_VALUE, k.SUB_VALUE) AS SUB_VALUE,
               {', '.join(f'COALESCE({pick[c]}.{c}, 0) AS {c}' for c in raw_all)}
        FROM sale_w s
        FULL OUTER JOIN stock_w k
          ON k.ST_CD = s.ST_CD AND k.MAJ_CAT = s.MAJ_CAT AND k.SUB_VALUE = s.SUB_VALUE
    ),
    ovr_w AS (
        SELECT TRIM(UPPER(ST_CD)) AS ST_CD, TRIM(UPPER(MAJ_CAT)) AS MAJ_CAT,
               {_norm_key('SUB_VALUE')} AS SUB_VALUE,
               {', '.join(ovr_cols)}, {', '.join(ovr_src)}
        FROM {REF_OVERRIDE} WHERE DIM_COL = {_q(slug)}
          AND TRIM(UPPER(MAJ_CAT)) IN (SELECT TRIM(UPPER(MAJ_CAT)) FROM {DIM_PRODUCT})
          AND TRIM(UPPER(ST_CD)) IN (SELECT TRIM(UPPER(ST_CD)) FROM {DIM_STORE})
        GROUP BY 1, 2, 3
    ),
    ref_wide AS (
        SELECT COALESCE(r.ST_CD, o.ST_CD) AS ST_CD,
               COALESCE(r.MAJ_CAT, o.MAJ_CAT) AS MAJ_CAT,
               COALESCE(r.SUB_VALUE, o.SUB_VALUE) AS SUB_VALUE,
               {', '.join(merged)}
        FROM raw_w r
        FULL OUTER JOIN ovr_w o
          ON o.ST_CD = r.ST_CD AND o.MAJ_CAT = r.MAJ_CAT AND o.SUB_VALUE = r.SUB_VALUE
    )"""


def _ref_derive(n: int, days: int, grp: str, nat: bool) -> list[str]:
    """The fourteen derived measures of ONE reference block, as SELECT expressions.

    Straight from the workbook's REF-1 columns (ST row 42 / NAT row 53); every
    block is the same formula shifted 21 columns, which is why this is a function
    and not 147 hand-written expressions.

    `nat` switches the two places the NAT sheet genuinely differs:
      * AVG-Q has no 0.001 floor (the ST sheet floors it so a value that sold with
        no recorded stock still gets a non-zero stock share);
      * DISP AREA is floored at 1 when there was any sale; and
      * ALGO's multipliers are 500%/300% with a 100% PSF-ACH weight, against the
        ST sheet's 200%/150% and 50%."""
    p = f"R{n}_"
    op_q, op_v = f"{p}OP_STK_Q", f"{p}OP_STK_V"
    cl_q, cl_v = f"{p}CL_STK_Q", f"{p}CL_STK_V"
    sale_q, sale_v, gm_v = f"{p}SALE_Q", f"{p}SALE_V", f"{p}GM_V"
    avg_q, avg_v = f"{p}AVG_Q", f"{p}AVG_V"
    fix, area = f"{p}FIX", f"{p}DISP_AREA"

    avg_q_expr = (f"IFF({op_q} > 0 AND {cl_q} > 0, ({op_q} + {cl_q}) / 2, {op_q} + {cl_q})")
    if nat:
        avg_q_expr = f"GREATEST({avg_q_expr}, 0)"
        area_expr = f"GREATEST(IFF({sale_v} > 0, 1, 0), {fix} * APF)"
        algo_lo, algo_hi, ach_w = "5.0", "3.0", "1.0"
    else:
        avg_q_expr = f"GREATEST({avg_q_expr}, IFF({sale_q} > 0, 0.001, 0))"
        area_expr = f"{fix} * APF"
        algo_lo, algo_hi, ach_w = "2.0", "1.5", "0.5"

    # `days` is ref_div_days(), which is a float on a month-average block (the span
    # over the months it covers). Formatted %g so the SQL reads 92 and 30.6667 rather
    # than 92.0 and 30.666666666666668.
    d = f"{float(days):g}"
    # Each inner list is ONE SELECT stage. A window function cannot be nested
    # inside another window function, and PSF_MJ / STOCK_CONT / SALE_CONT are
    # windows over columns that are themselves computed here -- so the block is
    # laid out as seven stages and the caller chains them as CTEs.
    return [
        [f"{avg_q_expr} AS {avg_q}",
         f"IFF({op_v} > 0 AND {cl_v} > 0, ({op_v} + {cl_v}) / 2, {op_v} + {cl_v}) AS {avg_v}"],
        [f"DIV0({avg_q} * 1000, AVG_DNSTY) AS {fix}",
         f"DIV0({avg_q}, {sale_q}) * {d} AS {p}STR",
         f"DIV0({gm_v}, {sale_v}) AS {p}GM_PCT"],
        [f"{area_expr} AS {area}"],
        [f"DIV0({gm_v} * 100000, {area}) / {d} AS {p}PSF",
         f"DIV0(SUM({gm_v}) OVER ({grp}) * 100000, SUM({area}) OVER ({grp})) / {d} AS {p}PSF_MJ",
         f"DIV0(GREATEST({avg_q}, 0), SUM(IFF({avg_q} > 0, {avg_q}, 0)) OVER ({grp})) AS {p}STOCK_CONT",
         f"DIV0(GREATEST({sale_v}, 0), SUM(IFF({sale_v} > 0, {sale_v}, 0)) OVER ({grp})) AS {p}SALE_CONT"],
        [f"DIV0(GREATEST({p}PSF, 0), GREATEST({p}PSF_MJ, 0)) AS {p}PSF_ACH"],
        [f"GREATEST(LEAST({p}SALE_CONT * IFF({p}SALE_CONT < 0.05, {algo_lo}, {algo_hi}), "
         f"GREATEST({p}SALE_CONT * (1 + ({p}PSF_ACH - 1) * {ach_w}), 0)), "
         f"{p}SALE_CONT * 0.5, 0) AS {p}ALGO"],
        [f"DIV0(GREATEST({p}ALGO, 0), SUM(IFF({p}ALGO > 0, {p}ALGO, 0)) OVER ({grp})) "
         f"AS {p}INIT_CONT"],
    ]


REF_STAGES = 7          # how many SELECT stages one reference block takes



def _ref_measure_sql(measure: str) -> str:
    """The Snowflake expression for ONE reference measure, lifted out of _ref_derive.

    Generated, not re-typed: _ref_derive builds block 1 for real and the block prefix is
    stripped off, so the Info page prints the expression the engine actually runs. A
    re-typed copy is a second definition, and a second definition of an algorithm is the
    thing this whole module is built to avoid."""
    if measure in RAW_MEASURES:
        return "measured from BRONZE.DAY_WISE_ST_VAR_SALE / _STOCK, then overridden"
    if measure == "SRC":
        return "IFF(<an override row exists for this block>, 'upload', 'derived')"
    want = f"R1_{measure}"
    for stage in _ref_derive(1, 30, G, False):
        for expr in stage:
            body, _, alias = expr.rpartition(" AS ")
            if alias.strip() == want:
                return body.strip().replace("R1_", "").replace(
                    "PARTITION BY ST_CD, MAJ_CAT", "PARTITION BY <the group>")
    return ""


def _auto1_sql(wins: list = None) -> str:
    """Step 7 / NAT step 5 — the season switch, built from the windows' own `ssn`
    flags so the blocks and the switch cannot disagree. Add a block tagged W and it
    becomes the winter window; remove it and winter falls back."""
    wins = wins or WINDOWS
    fb = f"R{ssn_fallback(wins)}_INIT_CONT"
    pick = ssn_pick(wins)
    if not pick:
        return f"GREATEST({fb}, 0)"
    cases = " ".join(
        f"WHEN SSN = {_q(sn)} THEN IFF(R{n}_INIT_CONT > 0, R{n}_INIT_CONT, {fb})"
        for sn, n in sorted(pick.items()))
    return f"CASE {cases} ELSE GREATEST({fb}, 0) END"


def _new1_sql(wins: list = None) -> str:
    """Step 19 — OLD-1 takes the season switch; NEW takes the GREATEST of every
    block flagged `newStore`; OLD and UPC take nothing."""
    wins = wins or WINDOWS
    news = [w["no"] for w in wins if w.get("newStore")] or [ssn_fallback(wins)]
    greatest = (f"R{news[0]}_INIT_CONT" if len(news) == 1
                else "GREATEST(" + ", ".join(f"R{n}_INIT_CONT" for n in news) + ")")
    return (f"IFF(STATUS = 'OLD', 0, "
            f"IFF(STATUS = 'OLD-1', GREATEST({_auto1_sql(wins)}, 0), "
            f"IFF(STATUS = 'NEW', {greatest}, 0))) * ACT_FLAG")


def _gap_sql(kind: str, wins: list = None) -> str:
    """The three gap diagnostics, pointed at blocks by ROLE rather than by number."""
    wins = wins or WINDOWS
    if kind == "stk":
        return f"R{_flagged(wins, 'gapStk')}_STOCK_CONT"
    n = _flagged(wins, 'gapLm' if kind == "lm" else 'gapL3m')
    # Zeroed for any season ending in W: a winter category is not comparable to a
    # recent window that may sit outside its season entirely.
    return (f"(DIV0(FINAL_CONT, R{n}_INIT_CONT) - 1) "
            f"* IFF(RIGHT(SSN,1) = 'W', 0, 1)")


def _universe_cte(st_in, mj_in, level_slug: str) -> str:
    """Which (ST_CD, MAJ_CAT, SUB_VALUE) rows exist at all.

    THREE SOURCES, and each is here because leaving it out loses real rows:

      1. every key the reference data measured -- the stores that actually traded;
      2. for a NON-OLD store, the categories its DONOR GROUP trades. A NEW store
         has no history of its own, so without this it would have no rows at all
         and step 17 would have nothing to borrow INTO;
      3. every value in the min-cont master for a category already in (1) or (2).
         A value with a guaranteed floor but no sale must still get a row, or its
         floor is never paid and the group's CHECK never reaches 1.00.

    This is deliberately NOT store-master x product-master. That cross join is
    hundreds of thousands of pairs, most of them empty, and it is the mistake the
    Any Grid tab records against itself (project_mtf_dyn_grid): deriving for pairs
    with no volume adds nothing but all-zero rows."""
    st_f = f" AND st.ST_CD IN ({st_in})" if st_in else ""
    mj_f = f" AND d.MAJ_CAT IN ({mj_in})" if mj_in else ""
    return f"""
    traded AS (SELECT ST_CD, MAJ_CAT FROM ref_wide GROUP BY 1, 2),
    donor_cats AS (
        SELECT s.REF_GRP_OLD AS GRP, t.MAJ_CAT
        FROM traded t JOIN store_m s ON s.ST_CD = t.ST_CD
        WHERE s.REF_GRP_OLD IS NOT NULL GROUP BY 1, 2
    ),
    store_cat AS (
        SELECT ST_CD, MAJ_CAT FROM traded
        UNION
        SELECT st.ST_CD, d.MAJ_CAT
        FROM store_m st JOIN donor_cats d ON d.GRP = st.REF_GRP_NEW
        WHERE st.STATUS <> 'OLD'{st_f}{mj_f}
    ),
    min_m AS (
        SELECT TRIM(UPPER(MAJ_CAT)) AS MAJ_CAT, {_norm_key('SUB_VALUE')} AS SUB_VALUE,
               MAX(SIZE_GRP) AS SIZE_GRP, MAX(ACT_INACT) AS ACT_INACT,
               MAX(MIN_BIG) AS MIN_BIG, MAX(MIN_SMALL) AS MIN_SMALL
        FROM {MIN_MASTER} WHERE DIM_COL = {_q(level_slug)} GROUP BY 1, 2
    ),
    keys AS (
        SELECT ST_CD, MAJ_CAT, SUB_VALUE FROM ref_wide GROUP BY 1, 2, 3
        UNION
        SELECT sc.ST_CD, sc.MAJ_CAT, mm.SUB_VALUE
        FROM store_cat sc JOIN min_m mm ON mm.MAJ_CAT = sc.MAJ_CAT
    )"""


# Which columns of each hierarchy band are read, and from which master column.
STORE_HIER_COLS = [
    ("ST_NM",       "MAX(m.ST_NM)",                  "VARCHAR(200)", "text"),
    ("RDC_CD",      "MAX(TRIM(UPPER(m.RDC_CD)))",    "VARCHAR(20)",  "text"),
    ("RDC_NM",      "MAX(m.RDC_NM)",                 "VARCHAR(100)", "text"),
    ("STATUS",      "MAX(UPPER(TRIM(m.STATUS)))",    "VARCHAR(20)",  "text"),
    ("AREA",        "MAX(m.AREA)",                   "FLOAT",        "num"),
    ("OP_DATE",     "MAX(m.OP_DATE)",                "DATE",         "date"),
    ("REF_ST_CD",   "MAX(m.REF_ST_CD)",              "VARCHAR(20)",  "text"),
    ("REF_ST_NM",   "MAX(m.REF_ST_NM)",              "VARCHAR(200)", "text"),
    ("REF_GRP_NEW", "MAX(m.REF_GRP_NEW)",            "FLOAT",        "num"),
    ("REF_GRP_OLD", "MAX(m.REF_GRP_OLD)",            "FLOAT",        "num"),
    ("APF",         "MAX(m.APF)",                    "FLOAT",        "num"),
]
PROD_HIER_COLS = [
    ("SEG",         "MAX(m.SEG)",                    "VARCHAR(50)",  "text"),
    ("DIV",         "MAX(m.DIV)",                    "VARCHAR(100)", "text"),
    ("SUB_DIV",     "MAX(m.SUB_DIV)",                "VARCHAR(100)", "text"),
    ("SSN",         "MAX(m.SSN)",                    "VARCHAR(20)",  "text"),
    # REV_SSN has no column in SLV_DIM_PRODUCT -- the master carries one season, so
    # the revised season mirrors SSN.
    ("REV_SSN",     "MAX(m.SSN)",                    "VARCHAR(20)",  "text"),
    ("MAJ_CAT_ST",  "MAX(m.MAJ_CAT_ST)",             "VARCHAR(20)",  "text"),
    ("AVG_DNSTY",   "MAX(m.DENSITY_7FT)",            "FLOAT",        "num"),
]


def _hier_cte(name, base_tbl, key, cols, base_where=""):
    """One hierarchy CTE = the master itself, one row per key.

    No override layer: the store / product master pages are where PART-A / PART-B
    are maintained. A category the facts or the min master carry but the product
    master does not reads blank SEG / DIV / SUB_DIV -- fix it on /aks/product-master."""
    sel = ", ".join(f"{base} AS {c}" for c, base, _t, _k in cols)
    return f"""
    {name} AS (
        SELECT TRIM(UPPER(m.{key})) AS {key}, {sel}
        FROM {base_tbl} m
        {base_where}GROUP BY 1
    )"""


def _store_master_cte(st_in) -> str:
    st_f = f"WHERE TRIM(UPPER(m.ST_CD)) IN ({st_in}) " if st_in else ""
    store_m = _hier_cte("store_m", DIM_STORE, "ST_CD", STORE_HIER_COLS, base_where=st_f)
    prod_m = _hier_cte("prod_m", DIM_PRODUCT, "MAJ_CAT", PROD_HIER_COLS)
    return f"""{store_m},{prod_m},
    st_grp AS (
        SELECT TRIM(UPPER(ST_CD)) AS ST_CD, MAX(UPPER(TRIM(ST_GRP))) AS ST_GRP
        FROM {STORE_GRP} GROUP BY 1
    )"""


# ── the hierarchy SELECT, and the stage-0 algo columns that need its join aliases ──
_HIER_EXPR: dict[str, str] = {
    "ST_CD": "k.ST_CD", "ST_NM": "st.ST_NM", "RDC_CD": "st.RDC_CD",
    # A store the master does not classify is treated as OLD -- it has history, and
    # calling an unclassified store NEW would send it down the donor chain and give
    # it somebody else's mix.
    "STATUS": "COALESCE(st.STATUS, 'OLD')",
    "AREA": "COALESCE(st.AREA, 0)", "OP_DATE": "st.OP_DATE",
    "OP_LM_MNTH": "DATE_TRUNC('MONTH', DATEADD('MONTH', -1, st.OP_DATE))",
    "OP_1ST_MNTH": "DATE_TRUNC('MONTH', st.OP_DATE)",
    "OP_2ND_MNTH": "DATE_TRUNC('MONTH', DATEADD('MONTH', 1, st.OP_DATE))",
    "REF_ST_CD": "st.REF_ST_CD", "REF_ST_NM": "st.REF_ST_NM",
    "REF_GRP_NEW": "st.REF_GRP_NEW", "REF_GRP_OLD": "st.REF_GRP_OLD",
    "SEG": "pr.SEG", "DIV": "pr.DIV", "SUB_DIV": "pr.SUB_DIV",
    "MAJ_CAT": "k.MAJ_CAT", "SUB_VALUE": "k.SUB_VALUE",
    "SIZE_GRP": "UPPER(TRIM(mm.SIZE_GRP))",
    # 'NA', not NULL. The workbook's XLOOKUP default is the string "NA", and step 14
    # tests SIZE_GRP = ST_SZ_GRP -- NULL = NULL is NULL in SQL, which would make an
    # unclassified store's band test unknown rather than false.
    "ST_SZ_GRP": "COALESCE(sg.ST_GRP, 'NA')",
    "MAT_CAT_STATUS": "pr.MAJ_CAT_ST", "SSN": "UPPER(TRIM(pr.SSN))",
    "REV_SSN": "UPPER(TRIM(pr.REV_SSN))",
    "APF": "COALESCE(st.APF, 0)", "AVG_DNSTY": "COALESCE(pr.AVG_DNSTY, 0)",
    "PER_PC_AREA": "DIV0(COALESCE(st.APF, 0), COALESCE(pr.AVG_DNSTY, 0))",
    "K_ST_MAJ": "k.ST_CD || k.MAJ_CAT",
    "K_RDC_MAJ_SUB": "COALESCE(st.RDC_CD, '') || k.MAJ_CAT || k.SUB_VALUE",
    "K_MAJ_SUB": "k.MAJ_CAT || k.SUB_VALUE",
}

_NAT_HIER_EXPR: dict[str, str] = {
    "RDC_CD": "k.RDC_CD", "RDC_NM": "rd.RDC_NM",
    "SEG": "pr.SEG", "DIV": "pr.DIV", "SUB_DIV": "pr.SUB_DIV",
    "MAJ_CAT": "k.MAJ_CAT", "SUB_VALUE": "k.SUB_VALUE",
    "SIZE_GRP": "UPPER(TRIM(mm.SIZE_GRP))", "SSN": "UPPER(TRIM(pr.SSN))",
    "REV_SSN": "UPPER(TRIM(pr.REV_SSN))", "APF": "k.APF",
    "AVG_DNSTY": "COALESCE(pr.AVG_DNSTY, 0)",
    "PER_PC_AREA": "DIV0(k.APF, COALESCE(pr.AVG_DNSTY, 0))",
    "K_RDC_MAJ": "k.RDC_CD || k.MAJ_CAT", "K_MAJ_SUB": "k.MAJ_CAT || k.SUB_VALUE",
}


def _chain(prev: str, carried: list, stages: list, tag: str):
    """Emit one CTE per non-empty stage, each carrying every earlier column forward.

    Returns (cte_texts, last_cte_name, carried_columns). `carried` is copied, never
    mutated in place -- the ST builder calls this three times off the same list."""
    carried = list(carried)
    ctes, i = [], 0
    for adds in stages:
        if not adds:
            continue
        name = f"{tag}_{i}"
        sel = ", ".join(f'"{c}"' for c in carried)
        ctes.append(f"{name} AS (SELECT {sel}, {', '.join(adds)} FROM {prev})")
        for a in adds:
            carried.append(a.rsplit(" AS ", 1)[1].strip().strip('"'))
        prev, i = name, i + 1
    return ctes, prev, carried


_PLACEHOLDERS = {
    "__AUTO1__":   lambda w: _auto1_sql(w),
    "__NEW1__":    lambda w: _new1_sql(w),
    "__GAP_STK__": lambda w: _gap_sql("stk", w),
    "__GAP_LM__":  lambda w: _gap_sql("lm", w),
    "__GAP_L3M__": lambda w: _gap_sql("l3m", w),
}


def _step_sql(s: dict, wins: list = None) -> str:
    """Resolve the expressions that are BUILT from the run's windows rather than
    typed out. Everything that would otherwise name a block number lives here, which
    is what lets the number of blocks change without any step pointing at the wrong
    months."""
    fn = _PLACEHOLDERS.get(s["sql"])
    return fn(wins or WINDOWS) if fn else s["sql"]


def _algo_stages(steps: list, max_stage: int, wins: list = None) -> list:
    """Stage 0 is folded into the base SELECT (its expressions use the join aliases),
    so this returns stages 1..max_stage only."""
    return [[f'{_step_sql(s, wins)} AS "{s["col"]}"' for s in steps if s["stage"] == stage]
            for stage in range(1, max_stage + 1)]


def _ref_block_stages(wins: list, grp: str, nat: bool) -> list:
    """Interleave all seven blocks' stages so the whole reference band costs
    REF_STAGES CTEs, not 7 x REF_STAGES."""
    per = [_ref_derive(w["no"], ref_div_days(w), grp, nat) for w in wins]
    return [[e for blk in per for e in blk[i]] for i in range(REF_STAGES)]


# ═══════════════════════════════════════════════════════════════════════════════
# THE TWO QUERIES, EACH IN TWO PHASES
# ═══════════════════════════════════════════════════════════════════════════════
# WHY THIS IS SPLIT, AND WHY IT IS NOT A PREMATURE OPTIMISATION.
#
# Written as one statement, the ST grain is a ~35-CTE chain carrying 219 columns
# forward at every step. MEASURED: Snowflake could not even EXPLAIN it inside the
# account's 300-second statement timeout -- the planner, not the data, ran out of
# time. A query that cannot be planned cannot be run, at any warehouse size, so
# this is a correctness limit rather than a speed one.
#
# The split is along the seam the algorithm already has:
#
#   PHASE 1 (reference)  facts -> raw measures -> overrides -> the 14 derived
#                        measures x 7 blocks, plus the hierarchy and the two
#                        floors. Materialised to a TRANSIENT table.
#   PHASE 2 (algorithm)  the 32 (or 14) numbered steps, read off that table.
#
# Each half plans in seconds. The intermediate is also worth having on its own:
# when a contribution looks wrong, the first question is always "what did the
# reference windows actually measure", and now that is a table you can select from
# rather than a CTE you would have to re-derive.
#
# Transient, not temporary: a TEMPORARY table dies with the connection, and the
# run is a background thread that may outlive any one pooled connection. It is
# dropped in the `finally` of _run().


def _ref_phase_common(level: dict, slug: str, wins: list, bounds, st_in, mj_in,
                      ref_tbl: Optional[str] = None) -> list:
    if ref_tbl:
        # The reference band was materialised once for this run; every later phase
        # reads it instead of scanning the facts again. This is the difference between
        # scanning the fact ONCE per run and three times (count, NAT, ST).
        return [f"ref_wide AS (SELECT * FROM {ref_tbl})",
                _store_master_cte(st_in).strip(),
                _min_master_cte(slug).strip()]
    return [_raw_ref_wide(level, wins, bounds, st_in, mj_in, slug).strip(),
            _store_master_cte(st_in).strip(),
            _min_master_cte(slug).strip()]


def _min_master_cte(slug: str) -> str:
    return f"""
    min_m AS (
        SELECT TRIM(UPPER(MAJ_CAT)) AS MAJ_CAT, {_norm_key('SUB_VALUE')} AS SUB_VALUE,
               MAX(SIZE_GRP) AS SIZE_GRP, MAX(ACT_INACT) AS ACT_INACT,
               MAX(MIN_BIG) AS MIN_BIG, MAX(MIN_SMALL) AS MIN_SMALL
        FROM {MIN_MASTER} WHERE DIM_COL = {_q(slug)} GROUP BY 1, 2
    )"""


def build_nat_ref_sql(level: dict, slug: str, wins: list, bounds, st_in, mj_in,
                      ref_tbl: Optional[str] = None):
    """PHASE 1, NAT grain. The raw reference here is the ST raw reference SUMMED UP
    to the RDC -- the workbook's
    NAT!BN53 = SUMIFS('ST MAJ SIZE'!CH:CH, 'ST MAJ SIZE'!$AD:$AD, $Q53).
    APF is averaged over the RDC's stores, because an RDC has no floor of its own."""
    raw_all = [ref_col(w["no"], m) for w in wins for m in RAW_MEASURES]
    # Straight SUM of the store rows, per block. The workbook's
    # NAT!BN53 = SUMIFS('ST MAJ SIZE'!CH:CH, 'ST MAJ SIZE'!$AD:$AD, $Q53) -- no
    # re-measure, the national figure IS the stores added up. APF is averaged, because
    # an RDC has no floor of its own.
    #
    # THIS STAYS A SUM WHEN A BLOCK IS AN AVERAGE. The national row is then the RDC's
    # total of its stores' per-day or per-active-month figures, not the RDC's own
    # average re-measured from the facts. That is deliberate: the workbook's rule is
    # that the national figure is the stores added up, and every NAT share is a ratio
    # taken across values inside one RDC x category, so a common per-store divisor
    # cancels out of it exactly as it does on the ST grain. Re-measuring at the RDC
    # would also give a DIFFERENT active-month count from its own stores', which is
    # the kind of gap nobody could reconcile between the two grids.
    nat_wide = f"""
    rdc_nm AS (SELECT RDC_CD, MAX(RDC_NM) AS RDC_NM FROM store_m GROUP BY 1),
    nat_keys AS (
        SELECT st.RDC_CD, w.MAJ_CAT, w.SUB_VALUE, COALESCE(AVG(st.APF), 0) AS APF,
               {', '.join(f'SUM(w.{c}) AS {c}' for c in raw_all)},
               {', '.join(f"MAX(w.{ref_col(x['no'], 'SRC')}) AS {ref_col(x['no'], 'SRC')}"
                          for x in wins)}
        FROM ref_wide w
        JOIN store_m st ON st.ST_CD = w.ST_CD
        WHERE st.RDC_CD IS NOT NULL
        GROUP BY 1, 2, 3
    )"""
    raw_carry = [ref_col(w["no"], m) for w in wins for m in RAW_MEASURES]
    src_carry = [ref_col(w["no"], "SRC") for w in wins]
    hier = [f'{_NAT_HIER_EXPR[c["col"]]} AS "{c["col"]}"' for c in NAT_HIER]
    stage0 = [f'{_step_sql(s)} AS "{s["col"]}"' for s in NAT_STEPS if s["stage"] == 0]
    base = f"""
    base AS (
        SELECT {', '.join(hier)},
               {', '.join(f'COALESCE(k.{c}, 0) AS {c}' for c in raw_carry)},
               {', '.join(f"COALESCE(k.{c}, 'derived') AS {c}" for c in src_carry)},
               COALESCE(mm.MIN_BIG, 0) AS "_MIN_BIG",
               COALESCE(mm.MIN_SMALL, mm.MIN_BIG, 0) AS "_MIN_SMALL",
               {', '.join(stage0)}
        FROM nat_keys k
        LEFT JOIN rdc_nm rd ON rd.RDC_CD = k.RDC_CD
        LEFT JOIN prod_m pr ON pr.MAJ_CAT = k.MAJ_CAT
        LEFT JOIN min_m mm  ON mm.MAJ_CAT = k.MAJ_CAT AND mm.SUB_VALUE = k.SUB_VALUE
    )"""
    # _MIN_BIG / _MIN_SMALL are INTERNAL: the min master's two floors, lifted out of
    # the base SELECT so step 4 can read them from a later stage (the `mm` alias does
    # not survive the CTE chain). Carried, but not catalogue columns, so _insert
    # never writes them.
    carried = [c["col"] for c in NAT_HIER] + raw_carry + src_carry + \
              ["_MIN_BIG", "_MIN_SMALL"] + \
              [s["col"] for s in NAT_STEPS if s["stage"] == 0]
    head = _ref_phase_common(level, slug, wins, bounds, st_in, mj_in, ref_tbl) + \
        [nat_wide.strip(), base.strip()]
    ref_ctes, prev, carried = _chain("base", carried, _ref_block_stages(wins, GN, True), "nref")
    sql = "WITH " + ",\n".join(head + ref_ctes) + f"\nSELECT * FROM {prev}"
    return sql, carried


def build_st_ref_sql(level: dict, slug: str, wins: list, bounds, st_in, mj_in, run_id: str,
                     ref_tbl: Optional[str] = None):
    """PHASE 1, ST grain."""
    raw_carry = [ref_col(w["no"], m) for w in wins for m in RAW_MEASURES]
    src_carry = [ref_col(w["no"], "SRC") for w in wins]
    hier = [f'{_HIER_EXPR[c["col"]]} AS "{c["col"]}"' for c in HIER_COLS]
    stage0 = [f'{_step_sql(s)} AS "{s["col"]}"' for s in ALGO_STEPS if s["stage"] == 0]

    # NAT is READ BACK from the table this same run just wrote, not recomputed. One
    # definition of the national mix per run, and the ST grid can then be audited
    # against the NAT grid row by row.
    nat_join = f"""
    nat_r AS (
        SELECT TRIM(UPPER(MAJ_CAT)) AS MAJ_CAT, TRIM(UPPER(SUB_VALUE)) AS SUB_VALUE,
               TRIM(UPPER(RDC_CD)) AS RDC_CD, MAX("FINAL_CONT") AS FINAL_CONT
        FROM {NAT_GRID} WHERE RUN_ID = {_q(run_id)} GROUP BY 1, 2, 3
    )"""
    base = f"""
    base AS (
        SELECT {', '.join(hier)},
               {', '.join(f'COALESCE(rw.{c}, 0) AS {c}' for c in raw_carry)},
               {', '.join(f"COALESCE(rw.{c}, 'derived') AS {c}" for c in src_carry)},
               COALESCE(mm.MIN_BIG, 0) AS "_MIN_BIG",
               COALESCE(mm.MIN_SMALL, mm.MIN_BIG, 0) AS "_MIN_SMALL",
               {', '.join(stage0)}
        FROM keys k
        LEFT JOIN store_m st  ON st.ST_CD = k.ST_CD
        LEFT JOIN prod_m pr   ON pr.MAJ_CAT = k.MAJ_CAT
        LEFT JOIN st_grp sg   ON sg.ST_CD = k.ST_CD
        LEFT JOIN min_m mm    ON mm.MAJ_CAT = k.MAJ_CAT AND mm.SUB_VALUE = k.SUB_VALUE
        LEFT JOIN ref_wide rw ON rw.ST_CD = k.ST_CD AND rw.MAJ_CAT = k.MAJ_CAT
                             AND rw.SUB_VALUE = k.SUB_VALUE
        LEFT JOIN nat_r nat   ON nat.MAJ_CAT = k.MAJ_CAT AND nat.SUB_VALUE = k.SUB_VALUE
                             AND nat.RDC_CD = st.RDC_CD
    )"""
    # See the note in build_nat_ref_sql -- internal, carried, never written.
    carried = [c["col"] for c in HIER_COLS] + raw_carry + src_carry + \
              ["_MIN_BIG", "_MIN_SMALL"] + \
              [s["col"] for s in ALGO_STEPS if s["stage"] == 0]
    head = _ref_phase_common(level, slug, wins, bounds, st_in, mj_in, ref_tbl) + \
        [_universe_cte(st_in, mj_in, slug).strip(), nat_join.strip(), base.strip()]
    ref_ctes, prev, carried = _chain("base", carried, _ref_block_stages(wins, G, False), "sref")
    sql = "WITH " + ",\n".join(head + ref_ctes) + f"\nSELECT * FROM {prev}"
    return sql, carried


def build_algo_sql(src: str, carried: list, steps: list, max_stage: int, donor: bool,
                   wins: list = None):
    """PHASE 2 -- the numbered steps, read off the phase-1 table.

    `donor` inserts the ST sheet's step 17: the one CROSS-STORE read in the whole
    algorithm. It is a JOIN and not a window because its partition
    (MAJ_CAT, SUB_VALUE, REF_GRP_OLD) is not this row's partition, and the rows it
    averages belong to OTHER stores. It has to land after step 16 produces
    OLD_FINAL and before step 17 reads it."""
    stages = _algo_stages(steps, max_stage, wins)
    if not donor:
        ctes, prev, carried = _chain(src, carried, stages, "nalgo")
        return "WITH " + ",\n".join(ctes), carried, prev

    donor_stage = next(s["stage"] for s in steps if s["col"] == "NEW_REF")
    pre, post = stages[:donor_stage - 1], stages[donor_stage - 1:]
    a1, prev, carried = _chain(src, carried, pre, "salgo")
    donor_cte = f"""
    donor AS (
        SELECT "MAJ_CAT" AS D_MAJ_CAT, "SUB_VALUE" AS D_SUB_VALUE,
               "REF_GRP_OLD" AS D_GRP, AVG("OLD_FINAL") AS DONOR_AVG
        FROM {prev}
        WHERE "STATUS" = 'OLD' AND "OLD_FINAL" > 0 AND "REF_GRP_OLD" IS NOT NULL
        GROUP BY 1, 2, 3
    ),
    withdonor AS (
        SELECT {', '.join(f'b."{c}"' for c in carried)}, d.DONOR_AVG
        FROM {prev} b
        LEFT JOIN donor d ON d.D_MAJ_CAT = b."MAJ_CAT" AND d.D_SUB_VALUE = b."SUB_VALUE"
                         AND d.D_GRP = b."REF_GRP_NEW"
    )"""
    a2, prev, carried = _chain("withdonor", carried + ["DONOR_AVG"], post, "salgo2")
    return "WITH " + ",\n".join(a1 + [donor_cte.strip()] + a2), carried, prev


# ═══════════════════════════════════════════════════════════════════════════════
# REQUESTS
# ═══════════════════════════════════════════════════════════════════════════════
class ExecuteRequest(BaseModel):
    level: str
    anchor: Optional[str] = None                 # YYYY-MM-DD; default = last fact date
    windows: Optional[list] = None               # [{no, frm, to, days}] per-window override
    stCd: Optional[list] = None
    majCat: Optional[list] = None
    createdBy: Optional[str] = "system"
    runInBackground: Optional[bool] = True
    # A refusal, not a truncation: a run bigger than this stops before writing
    # anything, rather than leaving half a dimension in AKS_GOLD looking complete.
    maxRows: Optional[int] = 40_000_000


class GridRequest(BaseModel):
    runId: Optional[str] = None
    grain: Optional[str] = "st"                  # 'st' | 'nat'
    filters: Optional[dict] = None
    refNos: Optional[list] = None                # which reference blocks to return
    bands: Optional[list] = None                 # which column bands to return
    limit: Optional[int] = 500
    offset: Optional[int] = 0
    orderBy: Optional[str] = None
    desc: Optional[bool] = False


class UploadRows(BaseModel):
    target: str                                  # 'min' | 'store_grp' | 'ref'
    level: Optional[str] = None
    columns: list
    rows: list
    mode: Optional[str] = "replace"              # 'replace' this level | 'merge'
    srcFile: Optional[str] = None
    uploadedBy: Optional[str] = "system"
    first: Optional[bool] = False                # first chunk -- honours `mode`


# ═══════════════════════════════════════════════════════════════════════════════
# THE DYNAMIC UPLOADER SPEC
# ═══════════════════════════════════════════════════════════════════════════════
# The upload page renders itself FROM THIS. It is not three hand-written uploaders
# with three hand-written column lists in the React file; it is one uploader that
# reads a spec and draws the header-mapping table, the required/optional badges,
# the sample row and the validation rules from it.
#
# `aliases` is what makes it user-friendly and is the part that earns its keep.
# Every one of these spellings has been seen on a real workbook -- the source file
# for the min master calls the key column 'MAJ-CAT' on one sheet and 'MAJCAT' on
# another, and the CONT folder's eight files disagree with each other about
# 'MAJ_CAT_CD' vs 'MAJ_CAT' (see ref_aks_cont_folder_sublevel, where an unaliased
# category header made 1.9M valid rows read as "no rows found"). Matching is
# case-insensitive and ignores spaces, underscores and hyphens, so a new spelling
# usually needs no entry at all.
UPLOAD_SPECS: dict[str, dict[str, Any]] = {
    "min": {
        "key": "min",
        "title": "Min Contribution % master",
        "table": MIN_MASTER,
        "perLevel": True,
        "source": "The workbook's 'MIN SZ CONT%' sheet.",
        "what": "The floor each value is guaranteed inside a store x category, the "
                "BIG/AVG/SMALL group it belongs to, and whether it is active at all. "
                "Read by algorithm steps 1, 2 and 4.",
        "fields": [
            {"col": "MAJ_CAT", "label": "Major category", "required": True, "type": "text",
             "aliases": ["MAJ_CAT", "MAJCAT", "MAJ CAT", "MAJ-CAT", "MAJ_CAT_CD",
                         "MAJOR_CATEGORY", "MAJOR CATEGORY CODE", "CATEGORY"]},
            {"col": "SUB_VALUE", "label": "Level value", "required": True, "type": "text",
             "aliases": ["SUB_VALUE", "SZ", "SIZE", "SIZE_1", "SEG", "SEGMENT", "CLR",
                         "COLOR", "COLOUR", "FIT", "VND", "M_VND_CD", "VENDOR",
                         "FABRIC_2", "FAB_MAIN MVGR_1", "FAB_MAIN MVGR_2", "VALUE",
                         "LEVEL VALUE"],
             "note": "Whatever the chosen grid level is called in your file -- SZ, SEG, "
                     "CLR and the rest are all accepted, so the same uploader takes all "
                     "eight levels without you renaming anything."},
            {"col": "MIN_BIG", "label": "Min cont% (store >= 13000 sq ft)", "required": True,
             "type": "pct",
             "aliases": ["MIN_BIG", "REV-SZ MN (>13000 SQ.FT)", "REV SZ MN >13000",
                         "MIN CONT% BIG", "MIN_CONT_BIG", "MIN%>13000"]},
            {"col": "MIN_SMALL", "label": "Min cont% (store < 13000 sq ft)", "required": False,
             "type": "pct",
             "aliases": ["MIN_SMALL", "REV-SZ MN (<13000 SQ.FT)", "REV SZ MN <13000",
                         "MIN CONT% SMALL", "MIN_CONT_SMALL", "MIN%<13000"],
             "note": "Left out, it falls back to the big-store figure -- which is what a "
                     "file carrying one minimum means."},
            {"col": "SIZE_GRP", "label": "Level group (BIG/AVG/SMALL)", "required": False,
             "type": "text",
             "aliases": ["SIZE_GRP", "SIZE GRP", "SZ GRP", "LEVEL GRP", "GRP", "GROUP"],
             "note": "Blank means this value never qualifies for the step-14 uplift band. "
                     "That is a real answer, not a gap."},
            {"col": "ACT_INACT", "label": "ACT / IN", "required": False, "type": "text",
             "aliases": ["ACT_INACT", "ACT/INACT", "CURRENT STATUS", "REV-SZ STATUS",
                         "STATUS", "ACT INACT", "SZ STATUS"],
             "note": "Blank reads as IN. An unknown value contributes nothing rather than "
                     "silently taking a share."},
            {"col": "DIV", "label": "Division", "required": False, "type": "text",
             "aliases": ["DIV", "DIVISION"]},
            {"col": "SUB_DIV", "label": "Sub division", "required": False, "type": "text",
             "aliases": ["SUB_DIV", "SUB DIV", "SUBDIVISION", "SUB-DIV"]},
        ],
        "rules": [
            "A percentage may be written 0.05 or 5%. Anything above 1 is read as a "
            "percentage and divided by 100 -- so 5 becomes 0.05, and a genuine 500% "
            "floor is refused rather than loaded as 5.00.",
            "Duplicate (MAJ_CAT, LEVEL VALUE) rows collapse to the LAST one read, "
            "matching how the contribution uploaders already resolve the gender-split "
            "workbooks (ref_st_cont_seg_stacked_file).",
            "The floors in one category may sum above 1. Nothing here refuses that, but "
            "step 12 will report a NEGATIVE remainder and the run summary will say so.",
        ],
    },
    "store_grp": {
        "key": "store_grp",
        "title": "Store size group",
        "table": STORE_GRP,
        "perLevel": False,
        "source": "The workbook's 'STORE SIZE ' sheet.",
        "what": "BIG / AVG / SMALL per store. Matched against the level's own group in "
                "steps 14 and 29 to decide whether the uplift band applies.",
        "fields": [
            {"col": "ST_CD", "label": "Store code", "required": True, "type": "text",
             "aliases": ["ST_CD", "ST-CD", "ST CD", "STORE", "STORE_CODE", "PLANT",
                         "SITE"]},
            {"col": "ST_GRP", "label": "Group", "required": True, "type": "text",
             "aliases": ["ST_GRP", "GRP", "GROUP", "STORE GRP", "SIZE GRP", "ST GRP"]},
            {"col": "REMARKS", "label": "Remarks", "required": False, "type": "text",
             "aliases": ["REMARKS", "REMARK", "NOTE", "NOTES"]},
        ],
        "rules": [
            "A store absent from this file reads as 'NA' and skips the uplift band. That "
            "is the workbook's behaviour (its own list covers 333 of 669 stores), so a "
            "short file is not an error.",
            "Values are upper-cased on load; BIG / AVG / SMALL are the three the band "
            "recognises and anything else behaves like NA.",
        ],
    },
    "ref": {
        "key": "ref",
        "title": "Reference window override",
        "table": REF_OVERRIDE,
        "perLevel": True,
        "source": "Optional. Nothing in the workbook -- this is the escape hatch for "
                  "history the facts do not carry.",
        "what": "REPLACES the seven raw measures of ONE reference block for one "
                "store x category x value. FIX, the averages, STR, the PSF chain and the "
                "four contribution columns are always re-derived from whatever is here, "
                "so an override cannot leave a block internally inconsistent.",
        "fields": [
            {"col": "ST_CD", "label": "Store code", "required": True, "type": "text",
             "aliases": ["ST_CD", "ST-CD", "STORE", "PLANT"]},
            {"col": "MAJ_CAT", "label": "Major category", "required": True, "type": "text",
             "aliases": ["MAJ_CAT", "MAJCAT", "MAJ CAT", "MAJ_CAT_CD"]},
            {"col": "SUB_VALUE", "label": "Level value", "required": True, "type": "text",
             "aliases": ["SUB_VALUE", "SZ", "SIZE", "SEG", "CLR", "COLOR", "FIT", "VND",
                         "VALUE", "LEVEL VALUE"]},
            {"col": "REF_NO", "label": "Reference block (1-7)", "required": True, "type": "int",
             "aliases": ["REF_NO", "REF", "REF NO", "BLOCK", "REF-NO", "WINDOW"],
             "note": "1 = L-7 DAY, 2 = L30D, 3 = L3 MONTH, 4 = L-7 MONTH, "
                     "5 = PRE-WINTER (LY), 6 = WINTER (LY), 7 = L-12M."},
            {"col": "OP_STK_Q", "label": "Opening stock qty", "required": False, "type": "num",
             "aliases": ["OP_STK_Q", "0001 OP-Q", "OP-Q", "OPENING QTY", "OP STK Q"]},
            {"col": "OP_STK_V", "label": "Opening stock value", "required": False, "type": "num",
             "aliases": ["OP_STK_V", "0001 OP-V", "OP-V", "OPENING VALUE", "OP STK V"]},
            {"col": "CL_STK_Q", "label": "Closing stock qty", "required": False, "type": "num",
             "aliases": ["CL_STK_Q", "0001 CL-Q", "CL-Q", "CLOSING QTY", "CL STK Q"]},
            {"col": "CL_STK_V", "label": "Closing stock value", "required": False, "type": "num",
             "aliases": ["CL_STK_V", "0001 CL-V", "CL-V", "CLOSING VALUE", "CL STK V"]},
            {"col": "SALE_Q", "label": "Sale qty", "required": False, "type": "num",
             "aliases": ["SALE_Q", "SALES-Q", "SALES Q", "SALE QTY"]},
            {"col": "SALE_V", "label": "Sale value", "required": False, "type": "num",
             "aliases": ["SALE_V", "SALES-V", "SALES V", "SALE VALUE"]},
            {"col": "GM_V", "label": "Gross margin value", "required": False, "type": "num",
             "aliases": ["GM_V", "GM-V", "GM VALUE", "MARGIN"]},
        ],
        "rules": [
            "UNITS: quantities are in THOUSANDS and values in LAKHS, matching the source "
            "workbook -- 8.3 units is 0.0083 and Rs 1,860 is 0.0186. The derived figures "
            "are scaled the same way at source, so an Export of this block and a paste "
            "from the workbook are both already in the right units. Typing raw units here "
            "overstates the block by 1,000x and raw rupees by 100,000x.",
            "A measure left blank on an override row loads as 0, not as 'keep the derived "
            "figure'. The row replaces the whole block -- a partial override would produce "
            "a block that is half measured and half typed, and nothing downstream could "
            "tell which.",
            "Only these seven measures may be overridden. There is deliberately no way to "
            "type a contribution % straight in: that would not be this module's output, it "
            "would be an upload wearing its name.",
        ],
    },
}


def _norm_header(h: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", str(h or "").upper())


def _alias_index(spec: dict) -> dict[str, str]:
    """Normalised alias -> target column. Built here rather than in the Node parser so
    the accepted spellings have ONE home."""
    out = {}
    for f in spec["fields"]:
        for a in [f["col"]] + list(f.get("aliases") or []):
            out[_norm_header(a)] = f["col"]
    return out


def _window_note(no: int, wins: list = None) -> str:
    """What the algorithm uses this window for — DERIVED from the window's own flags,
    so the Info page and the engine cannot drift apart."""
    wins = wins or WINDOWS
    w = next((x for x in wins if x["no"] == no), None)
    if not w:
        return ""
    bits = [_agg_note(w)]
    if w.get("ssn"):
        bits.append("step 7 picks it for SSN " + " / ".join(sorted(w["ssn"])))
    if w.get("newStore"):
        bits.append("step 19 reads it for a NEW store")
    if w.get("fallback"):
        bits.append("the fallback for every season whose own window measured nothing, "
                    "and the outright choice for any season no block claims")
    if w.get("gapStk"):
        bits.append("STOCK CONT% (gap col 34) is lifted from it")
    if w.get("gapLm"):
        bits.append("'BGT VS LM CONT%' compares against it")
    if w.get("gapL3m"):
        bits.append("'BGT VS L-3M CONT%' compares against it")
    if len(bits) == 1:
        bits.append("carried for reference; no algorithm step reads it")
    return "; ".join(b for b in bits if b)


def _agg_tag(w: dict) -> str:
    """Three words for a column header: 'total', 'avg/day' or 'avg/month'."""
    if _norm_agg(w.get("agg")) != "avg":
        return "total"
    return "avg/month" if _norm_basis(w.get("basis"), w.get("rule")) == "month" else "avg/day"


def _agg_note(w: dict) -> str:
    """One phrase saying how the block is measured, for the Info page and the grid
    header. A total and an average over the same two dates are otherwise
    indistinguishable in everything that prints a window."""
    agg = _norm_agg(w.get("agg"))
    if agg != "avg":
        return "measured as the window's TOTAL"
    if _norm_basis(w.get("basis"), w.get("rule")) == "month":
        return ("measured as a MONTHLY AVERAGE \u2014 each measure over the calendar "
                "months it was > 0 in, per store \u00d7 category \u00d7 value")
    return (f"measured as a DAILY AVERAGE \u2014 flows over the block's "
            f"{w.get('days') or span_days(w['frm'], w['to'])} days, stock over the days "
            f"the feed has")


# ═══════════════════════════════════════════════════════════════════════════════
# ENDPOINTS — selection and documentation
# ═══════════════════════════════════════════════════════════════════════════════
@router.get("/levels")
def get_levels():
    return {"levels": [{"slug": k, "label": v["label"], "title": v["title"],
                        "src": v["src"], "contTable": v["cont"]}
                       for k, v in LEVELS.items()]}


def _level_or_404(slug: str) -> dict:
    lv = LEVELS.get((slug or "").strip().lower())
    if not lv:
        raise HTTPException(400, f"unknown level '{slug}'. One of: {', '.join(LEVELS)}")
    return lv


@router.get("/params")
def get_params(level: Optional[str] = None):
    """What the Execute page needs to draw itself: the fact coverage, the resolved
    default windows, and how loaded each master is.

    The anchor is the LAST DATE WITH FACTS, not today. A run made on a Monday whose
    stock feed last landed on Friday must measure the seven days to Friday, or 'L7D'
    quietly becomes L5D and every recent-window contribution is measured over a
    short period without anything on screen saying so."""
    with sfdb.session(warehouse=WH_READ) as conn:
        sale_max = sfdb.scalar(f"SELECT MAX(DT) FROM {SALE_FACT}", conn=conn)
        stock_max = sfdb.scalar(f"SELECT MAX(DT) FROM {STOCK_FACT}", conn=conn)
        anchor = sfdb.scalar(_anchor_sql(), conn=conn) or date.today()
        masters = {}
        for key, spec in UPLOAD_SPECS.items():
            tbl = spec["table"]
            where = ""
            if spec["perLevel"] and level and level in LEVELS:
                where = f" WHERE DIM_COL = {_q(level)}"
            try:
                r = sfdb.query_one(
                    f"SELECT COUNT(*) AS N, MAX(UPDATED_AT) AS AT, MAX(UPDATED_BY) AS BY_,"
                    f" MAX(SRC_FILE) AS F FROM {tbl}{where}", conn=conn)
                masters[key] = {"rows": int(r["N"] or 0), "updatedAt": str(r["AT"] or "") or None,
                                "updatedBy": r["BY_"], "srcFile": r["F"]}
            except Exception as exc:                       # table not created yet
                masters[key] = {"rows": 0, "error": str(exc)[:200]}
        runs = []
        if sfdb.table_exists("AKS_OPS", "OPS_CONT_GRID_RUN"):
            runs = [dict(r) for r in sfdb.query(
                f"SELECT RUN_ID, DIM_COL, DIM_LABEL, STATUS, ST_ROWS, NAT_ROWS,"
                f" CHECK_OK_PCT, STARTED_AT, ENDED_AT, CREATED_BY, MESSAGE"
                f" FROM {RUN_TBL} ORDER BY STARTED_AT DESC LIMIT 25", conn=conn)]
    return {
        "anchor": str(anchor),
        "factMax": {"sale": str(sale_max or ""), "stock": str(stock_max or "")},
        "windows": resolve_windows(anchor),
        "masters": masters,
        "runs": runs,
        "levels": get_levels()["levels"],
    }


@router.get("/upload-specs")
def get_upload_specs():
    """Drives the uploader UI end to end -- fields, aliases, badges, rules."""
    return {"specs": list(UPLOAD_SPECS.values()),
            "levels": get_levels()["levels"]}


@router.get("/columns")
def get_columns(level: str = "sz", grain: str = "st", runId: Optional[str] = None):
    """The grid's three-level header, and the Info page's table of contents.

    When `runId` names a finished run, the REFERENCE groups are relabelled with the
    DATES that run actually measured -- 'REF-3 (L3_MONTH)' becomes
    'REF-3 (L3_MONTH - 01-Jun-2026 to 31-Aug-2026)'. Without that a reader has no
    way to know what the window meant on the day it ran, which is exactly what the
    workbook's row 3 is for."""
    lv = _level_or_404(level)
    wins = None
    if runId and _RUN_RE.match(runId or ""):
        r = sfdb.query_one(f"SELECT WINDOWS_JSON FROM {RUN_TBL} WHERE RUN_ID = @r",
                           {"r": runId}, warehouse=WH_READ)
        if r and r["WINDOWS_JSON"]:
            try:
                wins = json.loads(r["WINDOWS_JSON"])
            except Exception:
                wins = None
    # The RUN's windows, not the defaults — a run may have defined three blocks or
    # twenty, and a header built from the constant would label the wrong columns.
    cols = (nat_columns(lv["label"], wins) if grain == "nat"
            else st_columns(lv["label"], wins))
    if wins:
        by_no = {int(w["no"]): w for w in wins}
        for c in cols:
            if c.get("kind") == "reference":
                w = by_no.get(c["refNo"])
                if w:
                    c["group"] = (f"REF-{w['no']} ({w['label']} · {w['frm']} to "
                                  f"{w['to']} · {_agg_tag(w)})")
    bands: list[dict] = []
    for c in cols:
        if not bands or bands[-1]["label"] != c["band"]:
            bands.append({"label": c["band"], "span": 0})
        bands[-1]["span"] += 1
    return {"level": level, "grain": grain, "columns": cols, "bands": bands,
            "windows": wins or resolve_windows(date.today())}


@router.get("/algorithm")
def get_algorithm(level: str = "sz"):
    """THE COLUMN-BY-COLUMN ALGORITHM DOCUMENT, served from the same constants the
    engine runs on. There is no second copy: if this page and the numbers ever
    disagree it is because somebody edited a docstring, not because the code moved
    on without it."""
    lv = _level_or_404(level)
    _wins = resolve_windows(date.today())

    def doc(steps, grain, grp):
        return [{"step": s["step"], "col": s["col"], "label": s["label"],
                 "band": s["band"], "fmt": s["fmt"], "stage": s["stage"],
                 "excel": s["xl"], "sql": _step_sql(s, _wins), "note": s["note"],
                 "grain": grain, "group": grp} for s in steps]

    return {
        "level": level, "levelLabel": lv["label"], "levelTitle": lv["title"],
        "source": {
            "file": "V-0018 ST_MAJ_CAT_SZ_CONT% (07-SEP-2026)-MENS,LADIES&GM.xlsb",
            "stSheet": "ST MAJ SIZE", "stFormulaRow": 42,
            "stHeaderRows": [1, 2, 3, 37, 38, 39], "stSampleRow": 43,
            "natSheet": "NAT MAJ SIZE", "natFormulaRow": 53,
            "natHeaderRows": [1, 2, 48, 49], "natSampleRow": 54,
            "note": "Row 2 of each sheet holds the SOURCE column name; rows 37/38/39 (ST) "
                    "and 48/49 (NAT) hold the custom display names. Everything below the "
                    "formula row had been values-pasted -- column A of ST MAJ SIZE ends at "
                    "row 43 -- so the algorithm exists in exactly those two rows.",
        },
        "runOrder": [
            "ST raw reference — measured from DAY_WISE_ST_VAR_SALE / _STOCK, then overridden",
            "NAT raw reference — the ST figures summed up to the RDC",
            "NAT derived reference + the 14 NAT steps → NAT FINAL CONT%",
            "ST derived reference + the 32 ST steps — step 6 reads the NAT answer",
            "NAT ST-BTM UP AVG CONT% — an UPDATE reading the ST result back",
        ],
        "grouping": {
            "st": "PARTITION BY ST_CD, MAJ_CAT — the workbook's $AC (ST_CD & MAJCAT)",
            "nat": "PARTITION BY RDC_CD, MAJ_CAT — the workbook's $R (RDC_CD & MAJCAT)",
            "note": "Every SUMIFS, every normalisation, every remainder and every CHECK is "
                    "over this partition. The workbook writes its ranges as AN1:AN100 — a "
                    "100-row leftover from the template — and they are implemented here as "
                    "full-partition sums, which is the one place this port deliberately does "
                    "not copy what the cell literally says.",
        },
        "windows": [dict(w, note=_window_note(w["no"], _wins)) for w in _wins],
        "maxWindows": MAX_WINDOWS,
        "hierarchy": [dict(c) for c in HIER_COLS],
        "reference": {
            "measures": [dict(m, sql=_ref_measure_sql(m["col"])) for m in REF_MEASURES],
            "aggregation": {
                "note": "Every block says how it is measured. TOTAL is the window's total "
                        "and is what the workbook does. AVERAGE divides it: on a DAY basis "
                        "by the block's own DAYS (and stock is the mean of the daily "
                        "readings), on a MONTH basis by the number of calendar months that "
                        "measure was > 0 in for that store x category x value -- Excel's "
                        "AVERAGEIF(range, \">0\"), so a size that sold in one month of "
                        "three is averaged over that one month and not over three.",
                "contribution": "A DAY average divides every row in a block by the same "
                                "number, so every share -- and the CONTRIBUTION -- is "
                                "unchanged and only the printed magnitudes move. A MONTH "
                                "average divides per row and per measure, so SALE CONT% and "
                                "STOCK CONT% genuinely move. That is what the option is for.",
                "invariant": "STR and GP-PSF do not move either way: they are handed the "
                             "span divided by whatever divisor was applied (the whole window "
                             "for a total, 1 for a day average, days-per-month for a month "
                             "one), so 'days of cover' stays days of cover and GP-PSF stays "
                             "per day.",
                "stock": "Under any average the OPENING and CLOSING stock columns carry the "
                         "same figure, the window's mean stock. 0001 AVG-Q is (OP+CL)/2, so "
                         "writing the mean into both makes AVG-Q come out as the mean and "
                         "every formula below is untouched.",
                "nat": "The NAT grain still SUMS the store rows, so a national figure on an "
                       "average block is the RDC's total of its stores' per-day or "
                       "per-active-month figures rather than the RDC re-measured. The "
                       "workbook's rule is that the national figure is the stores added up, and "
                       "every NAT share is a ratio inside one RDC x category, so the divisor "
                       "cancels there too.",
                "override": "An uploaded reference override is taken as it stands. It "
                            "replaces the seven raw measures of its block, and nothing here "
                            "can know what a typed number was meant to be the total of.",
            },
            "note": "Every block is 21 measures. SEVEN are RAW -- measured from the facts, "
                    "and the only ones a reference override may replace; thirteen are "
                    "DERIVED from them by the same formula in every block, which is why "
                    "they are generated rather than written out 147 times; one is "
                    "provenance. The `excel` column is the cell as it stands in ST MAJ "
                    "SIZE row 42 for block 1 (columns CD..CW).",
            "units": "The whole band is SCALED: quantity in THOUSANDS, value in LAKHS. "
                     "That is what the workbook's own '*10^3' and '*10^5' imply, and its "
                     "worked row confirms it (SALE_Q 0.0083 for a year = 8.3 units). "
                     "BRONZE.DAY_WISE_ST_VAR_* hold raw units and rupees, so they are "
                     "divided once on the way in. It does NOT move the contribution: "
                     "STOCK CONT%, SALE CONT% and GP-PSF ACH% are ratios within one "
                     "store x category, so the scale cancels.",
        },
        "st": doc(ALGO_STEPS, "st", "ST_CD x MAJ_CAT"),
        "nat": doc(NAT_STEPS, "nat", "RDC_CD x MAJ_CAT") + [
            {"step": None, "col": NAT_BACKREF["col"], "label": NAT_BACKREF["label"],
             "band": "ALGO", "fmt": "pct", "stage": None, "excel": NAT_BACKREF["xl"],
             "sql": NAT_BACKREF["sql"], "note": NAT_BACKREF["note"],
             "grain": "nat", "group": "RDC_CD x MAJ_CAT"}],
        "masters": [{"key": k, "title": v["title"], "table": v["table"],
                     "source": v["source"], "what": v["what"], "rules": v["rules"],
                     "fields": v["fields"]} for k, v in UPLOAD_SPECS.items()],
        "notPromoted": (
            "This module writes GLD_CONT_ST_GRID and GLD_CONT_NAT_GRID only. It does NOT "
            "write V2RETAIL.BRONZE.ST_MAJ_CAT_<SUB>_CONT, so no Sub-Level Plan, Transfer In "
            "or Purchase Plan changes because somebody pressed Execute. Compare FINAL ST "
            "CONT% against the uploaded master by hand; moving it across is a separate, "
            "deliberate act that does not exist yet."),
    }


# ═══════════════════════════════════════════════════════════════════════════════
# GETTING A MASTER BACK OUT
# ═══════════════════════════════════════════════════════════════════════════════
# Two ways, and they answer different questions:
#
#   /master-export    what is loaded RIGHT NOW, as a file you can edit and re-upload
#   /master-template  the correct shape, empty — for a master you have not loaded yet
#
# Both emit the CANONICAL column names rather than any of the accepted aliases, so a
# file that came out of here always goes back in cleanly. The alias list exists for
# workbooks the business already has; a file this module produced should not need it.


def _spec_or_404(target: str) -> dict:
    spec = UPLOAD_SPECS.get((target or "").strip())
    if not spec:
        raise HTTPException(400, f"unknown master '{target}'. "
                                 f"One of: {', '.join(UPLOAD_SPECS)}")
    return spec


def _sample_sql(target: str, slug: str, n: int) -> Optional[str]:
    """SQL producing REAL sample rows for a master, in its spec's column order.

    Real rows, not invented ones. A template full of MAJCAT1 / SIZE1 teaches nobody
    what a major category looks like in this system, and the first thing anyone does
    with a made-up example is paste it in and wonder why it matched nothing. Every
    sample below is drawn from a table this module already reads, so the values are
    ones the engine will actually recognise — and a template can be uploaded back
    unchanged without doing any harm.

    Returns None when there is no honest source, and the caller falls back to a
    header-only file rather than inventing something."""
    lim = max(1, min(int(n), 200))
    if target == "min":
        # Real (category, value) pairs for THIS level, off the uploaded contribution
        # master — the same pairs a planner is about to set floors for. The floors
        # themselves are illustrative and flagged as such in the response headers;
        # there is no source for "the right minimum", that is the human judgement
        # this master exists to capture.
        #
        # TWO THINGS HERE ARE NOT INCIDENTAL.
        # The join to the product master is INNER. ST_MAJ_CAT_SZ_CONT carries 279 rows
        # across 33 "categories" that are bare numbers (1, 10, 95 - a column shift in
        # some upload), against 1,435,421 good rows. A LEFT join plus ORDER BY 1 put
        # exactly that junk at the top of the sample, which is the opposite of the
        # point. Requiring the category to exist in SLV_DIM_PRODUCT means every sampled
        # row is one the engine will actually match.
        # And the order is by ROW VOLUME, taking WHOLE categories rather than the
        # alphabetically-first few: a planner needs to see a complete size ladder for a
        # category they recognise, not one row each from three obscure ones.
        cont = LEVELS[slug]["cont"]
        return f"""
            WITH top_cat AS (
                SELECT TRIM(UPPER(c.MAJ_CAT)) AS MC, COUNT(*) AS N
                FROM {cont} c
                JOIN {DIM_PRODUCT} p ON TRIM(UPPER(p.MAJ_CAT)) = TRIM(UPPER(c.MAJ_CAT))
                GROUP BY 1 ORDER BY N DESC, 1 LIMIT 3
            )
            SELECT TRIM(UPPER(c.MAJ_CAT)) AS MAJ_CAT,
                   {_norm_key('c.SUB_VALUE')} AS SUB_VALUE,
                   0.05 AS MIN_BIG, 0.05 AS MIN_SMALL,
                   'AVG' AS SIZE_GRP, 'ACT' AS ACT_INACT,
                   MAX(p.DIV) AS DIV, MAX(p.SUB_DIV) AS SUB_DIV
            FROM {cont} c
            JOIN top_cat t ON t.MC = TRIM(UPPER(c.MAJ_CAT))
            JOIN {DIM_PRODUCT} p ON TRIM(UPPER(p.MAJ_CAT)) = TRIM(UPPER(c.MAJ_CAT))
            WHERE c.SUB_VALUE IS NOT NULL
            GROUP BY 1, 2 ORDER BY 1, 2 LIMIT {lim}"""
    if target == "store_grp":
        # Real store codes, with a group SUGGESTED from the store's own area so the
        # file reads plausibly. The real list is a merchandising decision, not an
        # area threshold — see the master's own note.
        return f"""
            SELECT TRIM(UPPER(ST_CD)) AS ST_CD,
                   IFF(AREA >= 20000, 'BIG', IFF(AREA >= 10000, 'AVG', 'SMALL')) AS ST_GRP,
                   '' AS REMARKS
            FROM {DIM_STORE} WHERE ST_CD IS NOT NULL ORDER BY ST_CD LIMIT {lim}"""
    if target == "ref":
        # The DERIVED reference block from the most recent completed run, which is
        # precisely what an override starts from: download what the engine measured,
        # change the rows the facts got wrong, upload it back. Needs a run to exist.
        run = sfdb.scalar(
            f"SELECT RUN_ID FROM {RUN_TBL} WHERE STATUS = 'done' AND DIM_COL = {_q(slug)}"
            f" ORDER BY STARTED_AT DESC LIMIT 1", warehouse=WH_READ)
        if not run:
            return None
        return f"""
            SELECT "ST_CD", "MAJ_CAT", "SUB_VALUE", 1 AS REF_NO,
                   "R1_OP_STK_Q" AS OP_STK_Q, "R1_OP_STK_V" AS OP_STK_V,
                   "R1_CL_STK_Q" AS CL_STK_Q, "R1_CL_STK_V" AS CL_STK_V,
                   "R1_SALE_Q" AS SALE_Q, "R1_SALE_V" AS SALE_V, "R1_GM_V" AS GM_V
            FROM {ST_GRID} WHERE RUN_ID = {_q(run)}
            ORDER BY "ST_CD", "MAJ_CAT", "SUB_VALUE" LIMIT {lim}"""
    return None


@router.get("/master-template")
def master_template(target: str, level: Optional[str] = None, rows: int = 20):
    """The canonical header row, plus real sample rows underneath.

    `rows=0` gives the header on its own, for somebody who just wants the shape.

    THE SAMPLES ARE REAL AND THEREFORE SAFE TO UPLOAD BACK. Every one is read from a
    table this module already uses, so the codes resolve and nothing invented can
    leak into a master. The one judgement call is in `min`, where the FLOORS are
    illustrative 0.05s -- there is no source for "the right minimum", which is the
    whole reason that master is uploaded rather than derived. The response says so in
    an X-Sample-Note header and the upload page repeats it next to the button."""
    spec = _spec_or_404(target)
    slug = (level or "").strip().lower()
    if spec["perLevel"] and slug:
        _level_or_404(slug)
    cols = [f["col"] for f in spec["fields"]]

    body, note = [cols], ""
    if rows:
        sql = None
        try:
            sql = _sample_sql(target, slug or "sz", rows)
        except Exception as exc:
            logger.warning("sample sql for %s: %s", target, exc)
        if sql:
            try:
                for r in sfdb.query(sql, warehouse=WH_READ):
                    body.append(["" if v is None else v for v in
                                 (r[c] for c in cols)])
            except Exception as exc:
                # A missing source table must not cost the user the template.
                logger.warning("sample rows for %s unavailable: %s", target, exc)
                note = f"sample rows unavailable ({str(exc)[:120]}); header only"
        else:
            note = ("no source for sample rows yet"
                    + (" - run the plan once and this will carry the measured "
                       "reference block" if target == "ref" else ""))
    if target == "min" and len(body) > 1:
        note = ("MAJ_CAT and the level values are REAL; the 0.05 floors are "
                "illustrative - replace them.")

    buf = io.StringIO()
    csv.writer(buf, lineterminator="\n").writerows(body)
    fname = f"{target}{('_' + slug) if (spec['perLevel'] and slug) else ''}_template.csv"
    return StreamingResponse(
        iter([buf.getvalue()]), media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{fname}"',
                 "X-Sample-Rows": str(max(len(body) - 1, 0)),
                 # latin-1, because that is all an HTTP header may carry: a stray
                 # em-dash in a note here raised UnicodeEncodeError at RESPONSE time,
                 # i.e. after the work was done and with nothing useful in the message.
                 "X-Sample-Note": (note or "sample rows are real data")
                 .encode("ascii", "replace").decode("ascii")})


@router.get("/master-export")
def master_export(target: str, level: Optional[str] = None):
    """Everything currently loaded for this master, streamed as CSV.

    The spec's own columns come first, in spec order, so the file re-uploads without
    editing. SRC_FILE / UPDATED_AT / UPDATED_BY follow: they are NOT in the alias
    index, so a re-upload reports them as ignored columns rather than trying to load
    them — you keep the provenance in the file without it becoming data.

    A per-level master is scoped to ONE level. Exporting all eight at once would put
    Size and Colour in one file with no column saying which is which, and re-uploading
    that under either level would be wrong in both directions."""
    spec = _spec_or_404(target)
    slug = (level or "").strip().lower()
    where = ""
    if spec["perLevel"]:
        _level_or_404(slug)
        where = f" WHERE DIM_COL = {_q(slug)}"

    cols = [f["col"] for f in spec["fields"]]
    tail = ["SRC_FILE", "UPDATED_AT", "UPDATED_BY"]
    sel = ", ".join(f'"{c}"' for c in cols + tail)
    order = ", ".join(f'"{f["col"]}"' for f in spec["fields"] if f["required"]) \
        or f'"{cols[0]}"'

    conn = sfdb.connect(warehouse=WH_READ)
    cur = conn.cursor()
    cur.execute(f"SELECT {sel} FROM {spec['table']}{where} ORDER BY {order}")
    name = f"{target}{('_' + slug) if slug else ''}.csv"
    return _stream_csv(cur, cols + tail, name)


@router.get("/filter-options")
def filter_options(level: str = "sz", runId: Optional[str] = None):
    """Values for the grid's filter pickers, read from the MASTERS -- not DISTINCTs
    over the result. Same source of truth as every other page, and no invalidation
    when the run changes (the lesson recorded in project_aks_sublevel_plans)."""
    _level_or_404(level)
    out: dict[str, Any] = {}
    with sfdb.session(warehouse=WH_READ) as conn:
        out["stores"] = [{"cd": r["ST_CD"], "nm": r["ST_NM"]} for r in sfdb.query(
            f"SELECT DISTINCT ST_CD, ST_NM FROM {DIM_STORE} ORDER BY ST_CD", conn=conn)]
        out["status"] = [r["STATUS"] for r in sfdb.query(
            f"SELECT DISTINCT UPPER(TRIM(STATUS)) AS STATUS FROM {DIM_STORE}"
            f" WHERE STATUS IS NOT NULL ORDER BY 1", conn=conn)]
        out["rdc"] = [r["RDC_CD"] for r in sfdb.query(
            f"SELECT DISTINCT RDC_CD FROM {DIM_STORE} WHERE RDC_CD IS NOT NULL ORDER BY 1",
            conn=conn)]
        for col in ("SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN"):
            out[col] = [r[col] for r in sfdb.query(
                f"SELECT DISTINCT {col} FROM {DIM_PRODUCT} WHERE {col} IS NOT NULL"
                f" ORDER BY 1", conn=conn)]
        out["SUB_VALUE"] = [r["V"] for r in sfdb.query(
            f"SELECT DISTINCT TRIM(UPPER(SUB_VALUE)) AS V FROM {MIN_MASTER}"
            f" WHERE DIM_COL = {_q(level)} AND SUB_VALUE IS NOT NULL ORDER BY 1 LIMIT 5000",
            conn=conn)]
    return out


# ═══════════════════════════════════════════════════════════════════════════════
# UPLOAD
# ═══════════════════════════════════════════════════════════════════════════════
class UploadKeys(BaseModel):
    majCat: list[str] = []
    stCd: list[str] = []


@router.post("/upload-validate")
def upload_validate(req: UploadKeys):
    """Which of a file's categories / stores the two masters do not know.

    Run by planning-service over the WHOLE file before the first chunk is written,
    so a bad file is refused outright instead of half-loading (user, 2026-10-26).
    Only the product master and the store master define what exists in this
    module; a key outside them would never reach a run anyway."""
    def unknown(vals, col, tbl):
        vals = sorted({str(v).strip().upper() for v in vals if v not in (None, "")})
        if not vals:
            return []
        known = set()
        for i in range(0, len(vals), 5000):
            part = ", ".join(_q(v) for v in vals[i:i + 5000])
            known |= {r["K"] for r in sfdb.query(
                f"SELECT DISTINCT TRIM(UPPER({col})) AS K FROM {tbl}"
                f" WHERE TRIM(UPPER({col})) IN ({part})", warehouse=WH_READ)}
        return [v for v in vals if v not in known]
    return {"majCat": unknown(req.majCat, "MAJ_CAT", DIM_PRODUCT),
            "stCd": unknown(req.stCd, "ST_CD", DIM_STORE)}


@router.post("/upload-rows")
def upload_rows(req: UploadRows):
    """Rows already parsed and header-mapped by planning-service, loaded in chunks.

    The parse stays in Node because that is where the streaming xlsx/xlsb readers
    and the shared contribution validator live; this end does the typing, the
    percentage normalisation and the write. Chunked because a reference override
    for a wide level is millions of rows and one JSON body is not a transport."""
    spec = UPLOAD_SPECS.get(req.target)
    if not spec:
        raise HTTPException(400, f"unknown upload target '{req.target}'")
    slug = (req.level or "").strip().lower()
    if spec["perLevel"]:
        _level_or_404(slug)

    want = [f["col"] for f in spec["fields"]]
    have = {c.upper(): i for i, c in enumerate(req.columns or [])}
    missing = [f["col"] for f in spec["fields"]
               if f["required"] and f["col"].upper() not in have]
    if missing:
        raise HTTPException(400, f"missing required column(s): {', '.join(missing)}")
    types = {f["col"]: f["type"] for f in spec["fields"]}

    def cast(col, v):
        t = types.get(col, "text")
        if v is None or v == "":
            return None
        if t == "date" and not str(v).replace(".", "").strip().isdigit():
            return str(v).strip()[:30]
        if t == "text":
            # Same normalisation the SQL side applies (see _norm_key): a numeric size
            # arrives from Excel as 32.0 and the product master says 32. Doing it here
            # too means the STORED key is already clean, so anything that reads this
            # table without going through the engine still matches.
            x = _NUM_KEY_RE.sub(_NUM_KEY_REPL, str(v).strip().upper())
            m = _XL_KEY_RE.match(x)
            return (f"{len(m.group(1))}XL" if m else x)[:200]
        try:
            x = float(str(v).replace("%", "").replace(",", "").strip())
        except ValueError:
            return None
        if t == "int":
            return int(x)
        if t == "date":
            # Excel hands a date over as a SERIAL (42770 = 28-Apr-2012), and the
            # epoch is 1899-12-30, not 1900-01-01 -- Excel's deliberate leap-year
            # bug. Anything outside the plausible serial range is left to
            # Snowflake's own date parsing, which handles the ISO strings a CSV
            # gives us.
            if 20000 < x < 80000:
                return str(date(1899, 12, 30) + timedelta(days=int(x)))
            return None
        if t == "pct":
            # 0.05 and 5% mean the same thing and both appear in real files. Anything
            # above 1 is read as a percentage; above 100 it is refused rather than
            # loaded, because a 500% floor is a typo and loading it as 5.00 would
            # quietly hand one value the whole category (ref_cont_upload_validation
            # calls the same shape OVER_ONE).
            if x > 100:
                raise HTTPException(400, f"{col}: {v} is above 100% — refusing the file")
            # A '%' sign is unambiguous: '1%' is 0.01. Without this the sign was
            # stripped, 1 failed the "> 1" test and loaded as 1.00 -- a 100% floor.
            # MEASURED 2026-09-28: 41 Size rows (4XL/5XL/3XL tails) stored as 100%.
            if "%" in str(v):
                return x / 100.0
            # A min floor of 100% is never a real answer (it would hand one value
            # the whole category), so on the min master a bare 1 is 1% too.
            if req.target == "min" and col in ("MIN_BIG", "MIN_SMALL") and x >= 1:
                return x / 100.0
            return x / 100.0 if x > 1 else x
        return x

    out_cols = want + ["SRC_FILE", "UPDATED_AT", "UPDATED_BY"]
    if spec["perLevel"]:
        out_cols = ["DIM_COL"] + out_cols
    stamp = datetime.now().isoformat(sep=" ", timespec="seconds")
    rows = []
    for r in (req.rows or []):
        rec = [cast(c, r[have[c.upper()]] if c.upper() in have and have[c.upper()] < len(r)
                    else None) for c in want]
        # MIN_SMALL absent means "one minimum" — fall back rather than load a 0 floor,
        # which would be a different and much worse answer.
        if req.target == "min":
            i_big, i_small = want.index("MIN_BIG"), want.index("MIN_SMALL")
            if rec[i_small] is None:
                rec[i_small] = rec[i_big]
        if any(v is None for v, f in zip(rec, spec["fields"]) if f["required"]):
            continue
        rec += [(req.srcFile or "")[:300], stamp, (req.uploadedBy or "system")[:100]]
        rows.append(([slug] + rec) if spec["perLevel"] else rec)

    del_where = None
    params = None
    if req.first and req.mode == "replace":
        # Scoped to THIS level, never a bare TRUNCATE: the min master holds all eight
        # levels in one table, and re-uploading Size must not delete Colour.
        if spec["perLevel"]:
            del_where, params = "DIM_COL = @d", {"d": slug}
        else:
            del_where, params = "1 = 1", None

    with sfdb.session() as conn:
        res = sfdb.write_rows(spec["table"], out_cols, rows,
                              delete_where=del_where, delete_params=params, conn=conn)
        total = sfdb.scalar(
            f"SELECT COUNT(*) FROM {spec['table']}"
            + (f" WHERE DIM_COL = {_q(slug)}" if spec["perLevel"] else ""), conn=conn)
    return {"ok": True, "target": req.target, "level": slug or None,
            "accepted": len(rows), "offered": len(req.rows or []),
            "skipped": len(req.rows or []) - len(rows),
            "written": res["rows_loaded"], "tableRows": int(total or 0),
            "replaced": bool(del_where)}


# ═══════════════════════════════════════════════════════════════════════════════
# EXECUTE
# ═══════════════════════════════════════════════════════════════════════════════
_JOBS: dict[str, dict] = {}
_JOBS_MAX = 40



def _anchor_sql() -> str:
    """The last date BOTH feeds have.

    Not today, and not the sale fact alone. A run made on a Monday whose stock feed
    last landed on Friday must measure the seven days to Friday, or 'L-7 DAY' quietly
    becomes L-5 DAY. Taking the EARLIER of the two means every window is fully covered
    on both sides; taking the later one would put half a window past the stock data and
    read the missing days as zero stock, which is not the same as no data.

    Used by /params, /preview and /execute alike -- a preview that resolved different
    windows from the run it is previewing is worse than no preview."""
    return (f"SELECT LEAST((SELECT COALESCE(MAX(DT), '1900-01-01') FROM {SALE_FACT}),"
            f" (SELECT COALESCE(MAX(DT), '1900-01-01') FROM {STOCK_FACT}))")


def _stock_bounds(wins: list, conn) -> dict:
    """The first and last date INSIDE each window that the stock fact actually has.

    Opening and closing stock are taken on those two dates for every key, GLOBALLY --
    not per key. A key that first appears halfway through the window must not take its
    own first day as "opening", or its opening and closing would cover a different span
    from its neighbours and the stock share between them would mean nothing.

    ONE query for every window, not one each. Seven round trips to answer seven
    two-number questions is most of a small run's wall clock: each carries Snowflake
    compile and queue time on a shared extra-small warehouse, and the work itself is
    metadata."""
    if not wins:
        return {}
    tags = ", ".join(_q(t) for t in STOCK_TAGS)
    lo = min(w["frm"] for w in wins)
    hi = max(w["to"] for w in wins)
    cols = []
    for w in wins:
        n, a, b = w["no"], _q(w["frm"]), _q(w["to"])
        rng = f"DT BETWEEN {a} AND {b}"
        cols.append(f"MIN(IFF({rng}, DT, NULL)) AS MN_{n}")
        cols.append(f"MAX(IFF({rng}, DT, NULL)) AS MX_{n}")
    row = sfdb.query_one(
        f"SELECT {', '.join(cols)} FROM {STOCK_FACT}"
        f" WHERE DT BETWEEN {_q(lo)} AND {_q(hi)} AND KPI IN ({tags})", conn=conn)
    out = {}
    for w in wins:
        n = w["no"]
        mn, mx = (row[f"MN_{n}"], row[f"MX_{n}"]) if row else (None, None)
        # No stock anywhere in the window. The block still runs -- sale, GM and every
        # share derived from them are real -- and its stock columns stay 0.
        out[n] = (str(mn), str(mx)) if (mn and mx) else (None, None)
    return out


def _count_sql(level: dict, slug: str, wins: list, bounds, st_in, mj_in,
               ref_tbl: Optional[str] = None) -> str:
    """Row count from the head CTEs and the universe only, without building either phase.

    Given `ref_tbl` this is a read of an already-materialised table and answers in
    seconds. Without it -- the /preview endpoint, which writes nothing -- it pays for
    the fact scan once."""
    head = _ref_phase_common(level, slug, wins, bounds, st_in, mj_in, ref_tbl) + \
        [_universe_cte(st_in, mj_in, slug).strip()]
    return "WITH " + ",\n".join(head) + "\nSELECT COUNT(*) AS N FROM keys"


def _insert(table: str, cols: list, sql: str, carried: list, last_cte: str,
            run_id: str, slug: str, by: str, conn) -> int:
    """INSERT ... SELECT in the TABLE's column order.

    The assertion is the point of this function. `carried` is what the CTE chain
    actually produced and `cols` is what the catalogue says the table holds; if a
    step is added to ALGO_STEPS and its stage is wrong, the column silently never
    gets computed and the table takes a NULL. Naming the gap here turns that into a
    startup-shaped failure instead of a column of blanks nobody notices for a month."""
    have = {c.upper() for c in carried}
    missing = [c["col"] for c in cols if c["col"].upper() not in have]
    if missing:
        raise RuntimeError(
            f"{table}: the query produced no column for {', '.join(missing)}. "
            f"A step's `stage` is probably wrong — a step may only read columns from a "
            f"strictly earlier stage.")
    sel = ", ".join(f'"{c["col"]}"' for c in cols)
    tgt = ", ".join(f'"{c["col"]}"' for c in cols) + ", RUN_ID, DIM_COL, CREATED_AT, CREATED_BY"
    return sfdb.execute(
        f"INSERT INTO {table} ({tgt})\n{sql}\nSELECT {sel}, {_q(run_id)}, {_q(slug)},"
        f" {NOW_IST}, {_q(by)} FROM {last_cte}", conn=conn)


def _run(job_id: str, req: ExecuteRequest, run_id: str) -> None:
    job = _JOBS[job_id]
    # Per-phase seconds, kept on the job and echoed in the run summary. A run that is
    # "slow" is not actionable; a run that spent 40 s reading facts and 3 s on the
    # algorithm is. This is the instrumentation that turned a 291 s mystery into a
    # one-line fix, so it stays in.
    # Per-phase seconds. mark() closes the phase that was running and opens the next,
    # so a number is the duration of the phase it is FILED UNDER -- crediting the
    # phase that is only just starting is an off-by-one that makes the slowest step
    # look like its neighbour.
    job["timings"] = {}
    _t = [time.time(), None]

    def mark(name: Optional[str]):
        now = time.time()
        if _t[1]:
            job["timings"][_t[1]] = round(now - _t[0], 1)
        _t[0], _t[1] = now, name
        if name:
            job["phase"] = name
    slug = req.level.strip().lower()
    level = LEVELS[slug]
    # Phase-1 scratch. TRANSIENT and not TEMPORARY: a temporary table dies with the
    # connection, and this runs on a background thread that may outlive any one
    # pooled connection. Dropped in the `finally` below -- and named per run, so two
    # levels running back to back cannot collide.
    ref_tmp = f"{OPS}.TMP_CONT_REF_{run_id}"
    nat_tmp = f"{OPS}.TMP_CONT_NAT_REF_{run_id}"
    st_tmp = f"{OPS}.TMP_CONT_ST_REF_{run_id}"
    try:
        with sfdb.session() as conn:
            mark("resolving windows")
            anchor = req.anchor or str(sfdb.scalar(_anchor_sql(), conn=conn))
            wins = resolve_windows(date.fromisoformat(anchor[:10]), req.windows)
            bounds = _stock_bounds(wins, conn)
            st_in, mj_in = _in_list(req.stCd), _in_list(req.majCat)

            # ── the fact scan, ONCE ──────────────────────────────────────────
            # The size check, the NAT phase and the ST phase all read this table.
            # Rebuilding it per phase is what made a sixteen-row run take 291 s; see
            # _raw_ref_wide for the measurement.
            mark("reading facts")
            ref_sql = ("WITH " + _raw_ref_wide(level, wins, bounds, st_in, mj_in, slug).strip()
                       + "\nSELECT * FROM ref_wide")
            sfdb.execute(f"CREATE OR REPLACE TRANSIENT TABLE {ref_tmp} AS {ref_sql}", conn=conn)

            mark("sizing")
            n = sfdb.scalar(_count_sql(level, slug, wins, bounds, st_in, mj_in, ref_tmp),
                            conn=conn)
            job["keys"] = int(n or 0)
            if req.maxRows and n and n > req.maxRows:
                raise RuntimeError(
                    f"{int(n):,} rows exceeds the {req.maxRows:,} limit for this run. "
                    f"Narrow it by store or category, or raise maxRows once you have "
                    f"measured it — nothing has been written.")

            mark("creating tables")
            nat_cols = nat_columns(level["label"], wins)
            st_cols = st_columns(level["label"], wins)
            ensure_table(NAT_GRID, nat_cols, conn)
            ensure_table(ST_GRID, st_cols, conn)
            # No DELETE for this RUN_ID. It is a fresh uuid4 on every execute, so
            # there is nothing of its own to clear, and two guaranteed-empty DELETEs
            # are two Snowflake round trips a small run can feel.

            # ── 1-3. the national mix ────────────────────────────────────────────
            # Phase 1 to a transient table, phase 2 off it. See the note above
            # build_nat_ref_sql: as one statement this could not even be PLANNED
            # inside the account's 300 s statement timeout.
            mark("NAT reference")
            nsql, ncarried = build_nat_ref_sql(level, slug, wins, bounds, st_in, mj_in,
                                               ref_tmp)
            sfdb.execute(f"CREATE OR REPLACE TRANSIENT TABLE {nat_tmp} AS {nsql}", conn=conn)

            mark("NAT grain")
            nalgo, ncarried, nlast = build_algo_sql(nat_tmp, ncarried, NAT_STEPS,
                                                   NAT_MAX_STAGE, donor=False, wins=wins)
            # ST_BTM_UP_AVG_CONT is written by the UPDATE in step 5, not by this insert.
            nat_ins = [c for c in nat_cols if c["col"] != NAT_BACKREF["col"]]
            nat_rows = _insert(NAT_GRID, nat_ins, nalgo, ncarried, nlast, run_id, slug,
                               req.createdBy or "system", conn)
            job["natRows"] = nat_rows

            # ── 4. the store mix, reading the national one back ──────────────────
            mark("ST reference")
            ssql, scarried = build_st_ref_sql(level, slug, wins, bounds, st_in, mj_in, run_id,
                                              ref_tmp)
            sfdb.execute(f"CREATE OR REPLACE TRANSIENT TABLE {st_tmp} AS {ssql}", conn=conn)

            mark("ST grain")
            salgo, scarried, slast = build_algo_sql(st_tmp, scarried, ALGO_STEPS,
                                                    MAX_STAGE, donor=True, wins=wins)
            st_rows = _insert(ST_GRID, st_cols, salgo, scarried, slast, run_id, slug,
                              req.createdBy or "system", conn)
            job["stRows"] = st_rows

            # ── 5. the back-reference ────────────────────────────────────────────
            mark("NAT bottom-up average")
            sfdb.execute(f"""
                UPDATE {NAT_GRID} n
                SET "{NAT_BACKREF['col']}" = s.AVG_CONT
                FROM (SELECT "MAJ_CAT" AS MAJ_CAT, "SUB_VALUE" AS SUB_VALUE,
                             AVG("FINAL_CONT") AS AVG_CONT
                      FROM {ST_GRID}
                      WHERE RUN_ID = {_q(run_id)} AND "FINAL_CONT" > 0
                      GROUP BY 1, 2) s
                WHERE n.RUN_ID = {_q(run_id)}
                  AND n."MAJ_CAT" = s.MAJ_CAT AND n."SUB_VALUE" = s.SUB_VALUE""", conn=conn)

            # ── the health figures the page ambers on ────────────────────────────
            mark("checking")
            # ONE query for all four figures. They are three scans of the same
            # table otherwise, and on a small run that is three lots of latency for
            # numbers that fit on one line.
            chk = sfdb.query_one(f"""
                WITH g AS (
                    SELECT "ST_CD", "MAJ_CAT", SUM("FINAL_CONT") AS S
                    FROM {ST_GRID} WHERE RUN_ID = {_q(run_id)} GROUP BY 1, 2
                )
                SELECT (SELECT COUNT(*) FROM g) AS GRPS,
                       (SELECT SUM(IFF(ABS(S - 1) <= 0.005, 1, 0)) FROM g) AS OK,
                       (SELECT SUM(IFF(S = 0, 1, 0)) FROM g) AS EMPTY_,
                       (SELECT COUNT(*) FROM {ST_GRID}
                         WHERE RUN_ID = {_q(run_id)} AND "REM2" < 0) AS NEG,
                       (SELECT COUNT(*) FROM {REF_OVERRIDE}
                         WHERE DIM_COL = {_q(slug)}) AS OVR""", conn=conn)
            grps = int(chk["GRPS"] or 0)
            ok = int(chk["OK"] or 0)
            empty = int(chk["EMPTY_"] or 0)
            neg = int(chk["NEG"] or 0)
            ovr = int(chk["OVR"] or 0)
            live = max(grps - empty, 0)
            pct = (ok / live) if live else 0.0

            msg = (f"{ok:,} of {live:,} live store x category groups sum to 1.00 "
                   f"(+/- 0.005); {empty:,} groups have no active value and correctly "
                   f"sum to 0.")
            if neg:
                msg += (f" {int(neg):,} rows have a NEGATIVE remainder (step 12) — the "
                        f"min-cont floors over-subscribe those categories.")
            mark(None)
            job.update(phase="done", ok=True, checkPct=pct, message=msg,
                       groups=grps, groupsOk=ok, groupsEmpty=empty, negRemainder=int(neg or 0))

            sfdb.execute(f"""
                UPDATE {RUN_TBL} SET STATUS = 'done', ST_ROWS = @st, NAT_ROWS = @nat,
                    CHECK_OK_PCT = @pct, OVERRIDE_ROWS = @ovr, MESSAGE = @msg,
                    ENDED_AT = {NOW_IST}
                WHERE RUN_ID = @r""",
                {"st": st_rows, "nat": nat_rows, "pct": pct, "ovr": int(ovr or 0),
                 "msg": msg[:4000], "r": run_id}, conn=conn)
    except Exception as exc:
        logger.exception("cont-any-grid run %s failed", run_id)
        job.update(phase="failed", ok=False, error=str(exc)[:2000])
        try:
            sfdb.execute(
                f"UPDATE {RUN_TBL} SET STATUS = 'failed', MESSAGE = @m, ENDED_AT = {NOW_IST}"
                f" WHERE RUN_ID = @r", {"m": str(exc)[:4000], "r": run_id})
        except Exception:
            pass
    finally:
        # The scratch tables are the biggest thing this run creates -- the ST one is
        # the full grain x 160 columns -- so they go whether the run worked or not.
        # A failure leaves the phase-1 SQL in the log, which is what a diagnosis
        # needs; it does not need the table kept alive at rest.
        for t in (ref_tmp, nat_tmp, st_tmp):
            try:
                sfdb.execute(f"DROP TABLE IF EXISTS {t}")
            except Exception:
                logger.warning("could not drop scratch table %s", t)
        job["ended"] = True


@router.post("/preview")
def preview(req: ExecuteRequest):
    """What a run would cost, before anything is written: the resolved windows, the
    stock dates each block will actually read, and the row count."""
    level = _level_or_404(req.level)
    slug = req.level.strip().lower()
    with sfdb.session(warehouse=WH_READ) as conn:
        anchor = req.anchor or str(sfdb.scalar(_anchor_sql(), conn=conn))
        wins = resolve_windows(date.fromisoformat(anchor[:10]), req.windows)
        bounds = _stock_bounds(wins, conn)
        st_in, mj_in = _in_list(req.stCd), _in_list(req.majCat)
        n = sfdb.scalar(_count_sql(level, slug, wins, bounds, st_in, mj_in), conn=conn)
        mins = sfdb.scalar(
            f"SELECT COUNT(*) FROM {MIN_MASTER} WHERE DIM_COL = {_q(slug)}", conn=conn)
        grps = sfdb.scalar(f"SELECT COUNT(*) FROM {STORE_GRP}", conn=conn)
    warn = []
    if not mins:
        warn.append("The min-contribution master is EMPTY for this level. Every floor "
                    "reads as 0 and every value reads as inactive, so the run will "
                    "produce all-zero contributions. Upload it first.")
    if not grps:
        warn.append("The store-group master is empty — every store reads as 'NA', so the "
                    "step-14 / step-29 uplift band never applies. The run is still valid; "
                    "it just has no band.")
    for w in wins:
        if bounds.get(w["no"], (None, None))[0] is None:
            warn.append(f"REF-{w['no']} ({w['label']}, {w['frm']} to {w['to']}) has no stock "
                        f"in the fact at all — its stock columns will be 0.")
    return {"level": slug, "anchor": anchor[:10], "windows": wins,
            "stockDates": {k: {"opening": v[0], "closing": v[1]} for k, v in bounds.items()},
            "rows": int(n or 0), "maxRows": req.maxRows,
            "wouldRefuse": bool(req.maxRows and n and n > req.maxRows),
            "minMasterRows": int(mins or 0), "storeGrpRows": int(grps or 0),
            "warnings": warn}


@router.post("/execute")
def execute(req: ExecuteRequest):
    level = _level_or_404(req.level)
    slug = req.level.strip().lower()
    run_id = uuid.uuid4().hex[:16]
    with sfdb.session() as conn:
        anchor = req.anchor or str(sfdb.scalar(_anchor_sql(), conn=conn))
        wins = resolve_windows(date.fromisoformat(anchor[:10]), req.windows)
        sfdb.execute(f"""
            INSERT INTO {RUN_TBL}
              (RUN_ID, DIM_COL, DIM_LABEL, STATUS, ST_FILTER, MAJ_CAT_FILTER,
               WINDOWS_JSON, MIN_SOURCE, STARTED_AT, CREATED_BY)
            SELECT @r, @d, @l, 'running', @st, @mj, @w, @ms, {NOW_IST}, @by""",
            {"r": run_id, "d": slug, "l": level["label"],
             "st": (", ".join(req.stCd or []))[:4000],
             "mj": (", ".join(req.majCat or []))[:4000],
             "w": json.dumps([{k: w[k] for k in ("no", "code", "label", "frm", "to", "days",
                                                 "agg", "basis", "custom")}
                              for w in wins])[:4000],
             "ms": MIN_MASTER.split(".")[-1], "by": (req.createdBy or "system")[:100]},
            conn=conn)

    if len(_JOBS) > _JOBS_MAX:
        for old in sorted(_JOBS, key=lambda j: _JOBS[j].get("startedAt", ""))[:20]:
            if _JOBS[old].get("ended"):
                _JOBS.pop(old, None)
    job_id = uuid.uuid4().hex[:12]
    _JOBS[job_id] = {"runId": run_id, "level": slug, "label": level["label"],
                     "phase": "queued", "startedAt": datetime.now().isoformat(),
                     "ended": False, "windows": wins}

    if req.runInBackground:
        threading.Thread(target=_run, daemon=True, args=(job_id, req, run_id)).start()
        return {"jobId": job_id, "runId": run_id, "background": True, "windows": wins}
    _run(job_id, req, run_id)
    return {"jobId": job_id, "runId": run_id, "background": False, **_JOBS[job_id]}


@router.get("/execute-status/{job_id}")
def execute_status(job_id: str):
    job = _JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "unknown job — ml-engine keeps the last 40 in memory and "
                                 "was probably restarted. The run itself is recorded in "
                                 "OPS_CONT_GRID_RUN; read it from /runs.")
    return job


@router.get("/runs")
def runs(limit: int = 30):
    if not sfdb.table_exists("AKS_OPS", "OPS_CONT_GRID_RUN"):
        return {"runs": []}
    rows = sfdb.query(
        f"SELECT RUN_ID, DIM_COL, DIM_LABEL, STATUS, ST_ROWS, NAT_ROWS, ST_FILTER,"
        f" MAJ_CAT_FILTER, WINDOWS_JSON, CHECK_OK_PCT, OVERRIDE_ROWS, MESSAGE,"
        f" STARTED_AT, ENDED_AT, CREATED_BY FROM {RUN_TBL}"
        f" ORDER BY STARTED_AT DESC LIMIT {max(1, min(int(limit), 200))}",
        warehouse=WH_READ)
    out = []
    for r in rows:
        d = dict(r)
        try:
            d["WINDOWS"] = json.loads(d.pop("WINDOWS_JSON") or "[]")
        except Exception:
            d["WINDOWS"] = []
        out.append(d)
    return {"runs": out}


# ═══════════════════════════════════════════════════════════════════════════════
# THE GRID
# ═══════════════════════════════════════════════════════════════════════════════
def _grid_parts(req: GridRequest):
    grain = "nat" if (req.grain or "st").lower() == "nat" else "st"
    table = NAT_GRID if grain == "nat" else ST_GRID
    if not sfdb.table_exists("AKS_GOLD", table.split(".")[-1]):
        return None
    run_id = (req.runId or "").strip()
    if run_id and not _RUN_RE.match(run_id):
        raise HTTPException(400, "bad runId")
    if not run_id:
        run_id = sfdb.scalar(
            f"SELECT RUN_ID FROM {RUN_TBL} WHERE STATUS = 'done'"
            f" ORDER BY STARTED_AT DESC LIMIT 1", warehouse=WH_READ)
        if not run_id:
            return None
    meta = sfdb.query_one(
        f"SELECT DIM_COL, WINDOWS_JSON FROM {RUN_TBL} WHERE RUN_ID = {_q(run_id)}",
        warehouse=WH_READ)
    lv = (meta and meta["DIM_COL"]) or "sz"
    label = LEVELS.get(lv, {}).get("label", "LEVEL")
    wins = None
    if meta and meta["WINDOWS_JSON"]:
        try:
            wins = json.loads(meta["WINDOWS_JSON"])
        except Exception:
            wins = None
    cols = nat_columns(label, wins) if grain == "nat" else st_columns(label, wins)
    if wins:
        by_no = {int(w["no"]): w for w in wins}
        for c in cols:
            if c.get("kind") == "reference":
                w = by_no.get(c["refNo"])
                if w:
                    c["group"] = (f"REF-{w['no']} ({w['label']} · {w['frm']} to "
                                  f"{w['to']} · {_agg_tag(w)})")

    # Column subsetting. 240-odd columns is the whole point of the grid, but a reader
    # usually wants two of the seven reference blocks — so the page picks and the
    # SELECT narrows, rather than the browser receiving all of them and hiding most.
    keep = cols
    if req.bands:
        want = {str(b).upper() for b in req.bands}
        keep = [c for c in cols if c["band"].upper() in want or c["col"] in
                ("ST_CD", "MAJ_CAT", "SUB_VALUE", "RDC_CD")]
    if req.refNos:
        nos = {int(n) for n in req.refNos if str(n).isdigit()}
        keep = [c for c in keep if c.get("kind") != "reference" or c.get("refNo") in nos]

    where = [f"RUN_ID = {_q(run_id)}"]
    valid = {c["col"] for c in cols}
    for col, vals in (req.filters or {}).items():
        if col not in valid:
            continue
        lst = _in_list(vals)
        if lst:
            where.append(f'TRIM(UPPER("{col}")) IN ({lst})')
    order = req.orderBy if req.orderBy in valid else ("ST_CD" if grain == "st" else "RDC_CD")
    return {"table": table, "cols": keep, "allCols": cols, "windows": wins,
            "where": " AND ".join(where),
            "order": f'"{order}" {"DESC" if req.desc else "ASC"}',
            "runId": run_id, "level": lv, "label": label, "grain": grain}


@router.post("/result")
def result(req: GridRequest):
    p = _grid_parts(req)
    if not p:
        return {"rows": [], "columns": [], "total": 0,
                "message": "Nothing has been run yet. Execute a level first."}
    sel = ", ".join(f'"{c["col"]}"' for c in p["cols"])
    lim = max(1, min(int(req.limit or 500), 5000))
    off = max(0, int(req.offset or 0))
    with sfdb.session(warehouse=WH_READ) as conn:
        total = sfdb.scalar(f"SELECT COUNT(*) FROM {p['table']} WHERE {p['where']}", conn=conn)
        rows = sfdb.query(
            f"SELECT {sel} FROM {p['table']} WHERE {p['where']}"
            f" ORDER BY {p['order']}, \"MAJ_CAT\", \"SUB_VALUE\""
            f" LIMIT {lim} OFFSET {off}", conn=conn)
    bands = []
    for c in p["cols"]:
        g = c.get("group") or c["band"]
        if not bands or bands[-1]["label"] != g:
            bands.append({"label": g, "band": c["band"], "span": 0})
        bands[-1]["span"] += 1
    return {"rows": [dict(r) for r in rows], "columns": p["cols"], "bands": bands,
            "total": int(total or 0), "limit": lim, "offset": off,
            "runId": p["runId"], "level": p["level"], "levelLabel": p["label"],
            "grain": p["grain"], "windows": p["windows"]}


@router.post("/result-export")
def result_export(req: GridRequest):
    """Streams the grid as CSV. No LIMIT — this is the whole grain, which for a wide
    level is millions of rows, and it is streamed off the cursor rather than
    materialised (the same reason sf_gandola streams its unloads)."""
    p = _grid_parts(req)
    if not p:
        raise HTTPException(400, "nothing has been run yet")
    sel = ", ".join(f'"{c["col"]}"' for c in p["cols"])
    conn = sfdb.connect(warehouse=WH_READ)
    cur = conn.cursor()
    cur.execute(f"SELECT {sel} FROM {p['table']} WHERE {p['where']}"
                f" ORDER BY {p['order']}, \"MAJ_CAT\", \"SUB_VALUE\"")
    # The workbook's own header is two rows (group then column); a CSV gets one, so
    # the group is prefixed onto the label where it carries information the label
    # alone does not — 'REF-3 (L3_MONTH) SALES-V' rather than seven columns all
    # called SALES-V.
    heads = [(f'{c["group"]} {c["label"]}'
              if c.get("kind") == "reference" else c["label"]) for c in p["cols"]]
    name = f"cont_{p['level']}_{p['grain']}_{p['runId'][:8]}.csv"
    return _stream_csv(cur, heads, name)


@router.get("/ping")
def ping():
    return {"ok": True, "module": "aks-cont-any-grid",
            "levels": list(LEVELS), "windows": len(WINDOWS),
            "stSteps": len(ALGO_STEPS), "natSteps": len(NAT_STEPS),
            "stColumns": len(st_columns()), "natColumns": len(nat_columns())}
