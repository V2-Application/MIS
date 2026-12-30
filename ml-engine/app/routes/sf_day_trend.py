"""
Snowflake MIS — DAY WISE SALE & STOCK TREND (mounted at /sf-day-trend).

The LAST-30-DAYS SALE-STOCK-TREND sheet, built from the same two day-wise facts every other MIS
page reads. One row per STORE x VARIANT ARTICLE, and one BLOCK OF SEVEN COLUMNS PER DAY:

    ST_CD | VAR_ART || 0001-STK-Q 0001-STK-V 0006-STK-Q 0006-STK-V SALE-Q SALE-V GM-V | (next day) ...

Newest day first, exactly as the workbook has it, so the two line up column for column.

WHY IT IS ITS OWN PAGE AND NOT A SAVED REPORT. The report builder's model is dimensions x sale
WINDOWS: the windows are overlapping lookbacks (MTD, QTR, YTD) anchored on one date, and every
measure is one column. This is the other shape - one column per DAY, the days side by side, with
stock and sale interleaved per day. Neither engine can express that without inventing a day
dimension that would multiply the rows instead of widening them.

THE GRAIN, THE STOCK TAGS AND THE MEASURES ARE PICKED, like the MIS report builder's. ST_CD x
VAR_ART with 0001 / 0006 stock and the day's sale is the DEFAULT - the workbook unchanged - but the
grain can be any set of fact, store-master or product-master dimensions, the stock tags are the
same catalogue the variant grid offers (composites, rule tags and picks included), and each
dimension carries a value filter. What does not move is the second axis: DAYS, one block of columns
each.

SCOPE IS ENFORCED BY THE GRAIN, NOT BY A RULE ABOUT FILTERS. Measured 17-Sep-2026, an article-deep
grain over 30 days is 1,52,27,699 rows across the estate - neither a grid nor a spreadsheet, since
Excel stops at 1,048,576. So an article-deep grain with nothing narrowing it is refused by name,
and every grain is capped at MAX_ROWS after the count. Grouping by MAJ_CAT alone is a few thousand
rows and needs no filter at all, which is why the old "always pick a store" rule was wrong.

STOCK IS WHAT THAT DAY REPORTED, NOT A CARRY-FORWARD. The variant grid carries each store's latest
position forward to the anchor, because it shows ONE date and a store that did not report that day
would read as empty. Thirty columns side by side is the opposite case: carrying forward paints a
flat line that looks like stock and is really the absence of a file. Measured over the last 30
days, 8 of them carry 1-3 stores (21-28 Aug), one is missing entirely (29 Aug) and 30-31 Aug carry
456 of 500 - so a carry-forward sheet would repeat 16-Aug positions across a third of its width.
Blank means "this store did not report that day", and /params returns the per-day store count so
the page can say which columns are thin BEFORE anyone reads a number off them.

SALE IS THE DAY'S OWN SALE - no windows, no anchoring. A day column is that calendar day, so the
columns add up across the sheet, unlike every window column on the variant grid.
"""
import io
import logging
import re
from datetime import datetime, timedelta

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from typing import Optional

from . import sf_var_combined as base
from . import dt_cache as _dtc

logger = logging.getLogger(__name__)
router = APIRouter()

# ── WHAT A DAY BLOCK HOLDS, and it is now the caller's choice ────────────────────────────────
#
# The workbook's own block is two ET storage locations and the day's sale, and that stays the
# DEFAULT - a sheet taken with nothing picked is the format unchanged. Everything below is a
# vocabulary to pick from, the same way the MIS report builder picks dimensions, windows and
# measures. The difference is the second axis: DAYS, one column block each, rather than
# overlapping windows anchored on one date.
DEFAULT_STK_TAGS = ["0001", "0006"]
DEFAULT_MEASURES = ["SALE_Q", "SALE_V", "GM_V"]
# The sale measures, and the workbook's spelling for each. DISCOUNT_V is offered because the fact
# carries it and discount beside sale is the obvious next question; it is not in the default
# because it is not in the workbook.
RAW_LABEL = {"SALE_Q": "SALE-Q", "SALE_V": "SALE-V", "GM_V": "GM-V", "DISCOUNT_V": "DISC-V"}

# THE SPACE KPIs, per day, inside each day's block after the sale - worked out live at whatever
# grain is picked, on the MRST PSF layout's own area (sf_day_trend_mrst, user 2026-11-13: "match
# MRST layout"), so the two layouts of this page show one PSF:
#
#   AREA  = (SALE-Q + the picked stock tags' qty) x PER-PC AREA            (sq ft)
#   PER-PC AREA = store master AVG_AREA_PER_FIX (sq ft / fixture) / SLV_DIM_PRODUCT DENSITY_7FT
#                 (pieces / fixture, per MAJ_CAT)                          (sq ft / piece)
#
# Until 2026-11-13 this was stock qty x PPA with PPA = space-plan FINAL DENSITY / APF - pieces per
# sq ft, so qty x PPA was not an area and every PSF read PPA^2 too small (HB05 M_JEANS 12-Nov TD
# GP-PSF 10.12; on this area 43.78, the MRST layout's figure). The numerator is summed only over rows
# that HAVE area, so a MAJ_CAT row does not divide unpriced stores' sale by priced stores' area. No
# area that day = blank, not 0.
PSF_MEAS = {"SALE_PSF": ("SALE_V", "sale"), "GP_PSF": ("GM_V", "sale"),
            "STK_PSF": ("STOCK_V", "stock")}
# STR, per day like the PSF columns and the proc's formula: the picked tags' stock value over the
# day's cost of sale (SALE-V - GM-V). Needs no area. Blank when the day had no cost of sale.
STR_MEAS = "STR"
# THE AVERAGES - no day columns, one column per WINDOW (below), ahead of the day blocks. Sale and
# GM divide by every day of the window (a day without a sale is a day the line sold 0); stock and
# area by the days they were above 0, since a day without a file reads as 0 here and is not a day
# held empty. AVG_AREA is the PSF columns' area ((SALE-Q + picked tags' qty) x PER-PC AREA, sq ft).
AVG_MEAS = {"AVG_SALE_Q": ("SALE_Q", "sale"), "AVG_SALE_V": ("SALE_V", "sale"),
            "AVG_STK_Q": ("STOCK_Q", "stock"), "AVG_STK_V": ("STOCK_V", "stock"),
            "AVG_GM_V": ("GM_V", "sale"), "AVG_AREA": ("AREA", "stock")}
# GND (user 2026-11-19) - the Variant page's GND button and the MIS builder's GND block, from the
# SAME lookups (base.gnd_sql / _div_floor_sql / _store_floor_sql): the store's latest gondola entry
# per category (ACTUAL_NEW, BIG_SIZE_GND) and the fixtures / area of the space-plan floors of each
# division. CURRENT SNAPSHOTS, so NO day columns: one column each in a 'GND' band after the window
# bands (summary_bands). A row is summed over the DISTINCT store x categories (gondola) or store x
# FLOORS (fixtures / area) the sheet's own scans read for it (same date span, filters and grain) -
# so a floor two divisions share is counted once per row. The division is the CATEGORY's (one fixed
# DIV per MAJ_CAT), the same map FINAL AREA's floor total uses.
GND_MEAS = {"GND_ACTUAL_NEW": ("g", "ACTUAL_NEW"), "GND_BIG_SIZE_GND": ("g", "BIG_SIZE_GND"),
            "FLR_INSTALLED_FIX": ("f", "INSTALLED_FIX"), "FLR_FL_AREA": ("f", "FL_AREA")}
GND_BAND = "NOW"
# FINAL AREA (user 2026-11-19) - the row's L30D AVG-AREA, capped so a floor never holds more than it has:
#
#   FINAL AREA = MIN(D, STORE-FLR-AREA) x AVG-AREA(L30D) / D
#   D          = SUMIFS(L30D AVG-AREA, STORE = this store, FLR = this FLR) over the WHOLE floor
#
# i.e. AVG-AREA x MIN(1, floor area / demand): untouched while the floor set has room, every row
# scaled by the same factor once it is over-full, so the floor's rows add back to its real area.
# IFERROR(...,0): no demand on the floor (D = 0) reads 0.
#   FLR / STORE-FLR-AREA  the space plan's floor set for the row's store x division (base.flr_sql)
#                         and that set's area (SLV_SP_STORE_FLOOR FL_AREA summed, base.flf_sql).
#   D is the WHOLE FLOOR - every store x category on that store + FLR, whatever the report's filters
#     (user's pick): the floor is shared by all of them, so a filtered sheet gives the same number.
#     Built at store x MAJ_CAT with the page's own AVG-AREA rule (daily (SALE-Q + picked tags' qty) x
#     PER-PC AREA, averaged over the days above 0), categories mapped to their division's FLR.
#   A row needs ONE store and ONE FLR (ST_CD x VAR_ART, ST_CD x MAJ_CAT, ST_CD x FLR ...); a row
#     spanning several (MAJ_CAT alone, ST_CD alone) is blank. Day mode only, like AVG-AREA, which
#     picking it adds to the sheet as its input.
FINAL_MEAS = "FINAL_AREA"
FINAL_COL = "FINAL-AREA L30D"
# SPACE (user 2026-12-10, on DC-MJ-CLR-TR) - three row constants in one 'SPACE' band, FIRST after
# the grain, no day or window in them (so Day and Month alike):
#   AVG-FIXTURE  = with ST_CD in the grain, the store master's AVG_AREA_PER_FIX for the row's store
#                  (user 2026-12-16); without it - and for a store the master has at 0 or not at
#                  all (hubs, DCs, closed stores) - the report's own number, default 22
#                  (TrendReq.avg_fixture / definition)
#   AVG-DENSITY  = the CO density master BRONZE.BUDGET_AVG_DENST_CO_DENST.AVG_DENSCITY by MAJ_CAT
#                  (one row per MJ; the latest ID wins where a MJ is listed twice)
#   PER-PC-AREA  = IFERROR(AVG-FIXTURE / AVG-DENSITY, 0)
# Density needs MAJ_CAT in the grain; without it AVG-DENSITY is blank and PER-PC-AREA 0. In a view
# the columns are AVG_FIXTURE / AVG_DENSITY / PER_PC_AREA.
SPACE_MEAS = "SPACE_MST"
SPACE_BAND = "MST"
SPACE_COLS = [("AVG-FIXTURE", "AVG_FIXTURE"), ("AVG-DENSITY", "AVG_DENSITY"),
              ("PER-PC-AREA", "PER_PC_AREA")]
CO_DENSITY_TBL = "V2RETAIL.BRONZE.BUDGET_AVG_DENST_CO_DENST"
DEFAULT_AVG_FIXTURE = 22
# SPACE DAY COLUMNS (user 2026-12-10) - five more columns at the START of every day's block, on the
# SPACE band's PER-PC-AREA (so picking them turns the SPACE band on). Day mode only. TOTAL STOCK =
# the picked stock tags added up (0001 + 0006 on DC-MJ-CLR-TR). Every "isnull(..., 0)" reads 0:
#   SALE_AREA   = (SALE-Q + TOTAL STOCK Q) x PER-PC-AREA
#   SALE_PSF    = SALE-V / SALE_AREA          GP_PSF = GM-V / SALE_AREA
#   TTL_STK_PSF = TOTAL STOCK V / SALE_AREA
#   STR_K       = 0 when TOTAL STOCK V <= 0, else 'K' when SALE-V <= 0, else
#                 TOTAL STOCK V / (SALE-V - GM-V), 0 when that divides by 0
#                 (text, because of the K; the Excel export writes the numbers as numbers)
# THE OWNER'S WORKBOOK IS THE SPEC (MRDC_MJ-PSF_09.xlsx, 2026-12-14, the row-3 DRAG / DRAG1
# columns): each day block opens STR (DAY-WISE), SALE-PSF, 0001-PSF, GP-PSF, 1+6-STK+SALE AREA -
# so SPACE_DAY_COLS is in that order and day_cols() puts them first. STR there is
# =IF(STK<=0,0,IF(SALE<=0,"K",IFERROR(STK/(SALE-GM),0))).
# Underscored names so they never collide with the store-space-plan SALE-PSF / GP-PSF / STR.
SPACE_DAY_MEAS = "SPACE_DAY"
SPACE_DAY_COLS = ["STR_K", "SALE_PSF", "TTL_STK_PSF", "GP_PSF", "SALE_AREA"]
STR_K_COL = "STR_K"
# EACH SPACE COLUMN IS ITS OWN PICK (user 2026-12-10: "separate radio button"). SP_ keys, because
# SALE_PSF / GP_PSF are already the store-space-plan measures' keys. SPACE_MST / SPACE_DAY above are
# the earlier group picks and still mean "all three" / "all five" (expand_space).
SPACE_ROW = [("SP_AVG_FIXTURE", "AVG-FIXTURE", "AVG_FIXTURE"),
             ("SP_AVG_DENSITY", "AVG-DENSITY", "AVG_DENSITY"),
             ("SP_PER_PC_AREA", "PER-PC-AREA", "PER_PC_AREA")]
SPACE_ROW_KEYS = [k for k, _l, _v in SPACE_ROW]
SPACE_DAY = {f"SP_{c}": c for c in SPACE_DAY_COLS}
SPACE_DAY_KEYS = list(SPACE_DAY)
# SPACE SUMMARY - the owner's workbook columns T..BP (MRDC_MJ-PSF_09.xlsx, row 3 DRAG_2,
# 2026-12-14): one band per measure, right after the SPACE band, each with TD / 7-DAYS / 30-DAYS /
# MTD (AVG-FIX-PER-PC: one 30-DAYS column). Built on the same per-day numbers as the day blocks -
# SALE-Q / SALE-V / GM-V and the picked tags' TOTAL stock - and the day's
# AREA = (SALE-Q + TOTAL STOCK Q) x PER-PC-AREA. With "avg>0" = the average over the days it was
# above 0 (AVERAGEIFS ">0") and every IFERROR reading 0:
#   0001-AVG-STK-Q / -V    TD the day's stock;  window avg>0 of the daily stock
#   AVG-FIX-PER-PC         30-day avg>0 stock qty / AVG DENSITY
#   TTL-AREA               TD the day's area;   window avg>0 of the daily area
#   TTL-GM-V / TTL-SALES-V / TTL-SALES-Q   TD the day's;  window the sum
#   AVG-GP-PSF / AVG-SALE-PSF   TD value / area;  window sum / sum of the area on days it was > 0
#   PER-AVG-SALE-V / -Q    TD the day's;  window sum / count of days with area > 0
#   0001-AVG-STK-PSF       avg>0 stock value / avg>0 area (TD: the day's)
#   0001-AVG-STR           TD the day's STR_K; window K when avg>0 stock V > 0 and no day sold,
#                          else avg>0 stock V / ((sum SALE-V - sum GM-V) / days with area > 0).
#                          The workbook divides by MIN(those days, MAX(N - store closed days, ...));
#                          with no closed-days source (its ST_CL_DAYS columns read 0) that is
#                          exactly the days with area.
#                          NO day with area (the MAJ_CAT has no density, so PER-PC-AREA is 0):
#                          the window shows the TD value instead of 0 (user 2026-12-16).
# "0001" is the workbook's name; the number is the picked tags' TOTAL (0001 + 0006 there too).
# 30-DAYS is the L30D window (30 days to the To date), MTD the 1st of its month to it.
SPACE_SUM = [("SP_X_STK_Q", "0001-AVG-STK-Q"), ("SP_X_STK_V", "0001-AVG-STK-V"),
             ("SP_X_FIX", "AVG-FIX-PER-PC"), ("SP_X_AREA", "TTL-AREA"),
             ("SP_X_GM_V", "TTL-GM-V"), ("SP_X_GP_PSF", "AVG-GP-PSF"),
             ("SP_X_SALE_V", "TTL-SALES-V"), ("SP_X_SALE_PSF", "AVG-SALE-PSF"),
             ("SP_X_PA_SALE_V", "PER-AVG-SALE-V"), ("SP_X_SALE_Q", "TTL-SALES-Q"),
             ("SP_X_PA_SALE_Q", "PER-AVG-SALE-Q"), ("SP_X_STK_PSF", "0001-AVG-STK-PSF"),
             ("SP_X_STR", "0001-AVG-STR")]
SPACE_SUM_LABEL = dict(SPACE_SUM)
SPACE_SUM_KEYS = list(SPACE_SUM_LABEL)
SPACE_SUM_WIN = {"TD": "TD", "L7D": "7-DAYS", "L30D": "30-DAYS", "MTD": "MTD"}
SPACE_KEYS = SPACE_ROW_KEYS + SPACE_DAY_KEYS + SPACE_SUM_KEYS


def space_sum_cols(meas):
    """[(key, band label, [(window, page / export name '0001-AVG-STK-Q 7-DAYS')])], picked only."""
    have = set(meas)
    out = []
    for k, lab in SPACE_SUM:
        if k in have:
            ws = ["L30D"] if k == "SP_X_FIX" else list(SPACE_SUM_WIN)
            out.append((k, lab, [(w, f"{lab} {SPACE_SUM_WIN[w]}") for w in ws]))
    return out


def summ_short(label, col):
    """A summary column's header-row text: the window under a SPACE SUMMARY band, else win_short."""
    return col[len(label) + 1:] if col.startswith(f"{label} ") else win_short(col)


def k_index(dims, sbands, days, blocks):
    """Positions of the text STR columns (a number or 'K'), so Excel gets the numbers as numbers."""
    full = (list(dims) + [c for _l, cs, _s in sbands for c in cs]
            + [c for _d in days for c in blocks])
    pre = f"{SPACE_SUM_LABEL['SP_X_STR']} "
    return {j for j, h in enumerate(full) if h == STR_K_COL or h.startswith(pre)}


def expand_space(keys):
    """The group picks SPACE_MST / SPACE_DAY as their columns' own keys, order kept."""
    out = []
    for k in keys:
        for x in (SPACE_ROW_KEYS if k == SPACE_MEAS else SPACE_DAY_KEYS if k == SPACE_DAY_MEAS else [k]):
            if x not in out:
                out.append(x)
    return out
MEAS_LABEL = {**RAW_LABEL,
              **{m: m.replace("_", "-") for m in [*PSF_MEAS, STR_MEAS, *AVG_MEAS]},
              "GND_ACTUAL_NEW": "GND-ACTUAL_NEW", "GND_BIG_SIZE_GND": "GND-BIG_SIZE_GND",
              "FLR_INSTALLED_FIX": "FLR-INSTALLED_FIX", "FLR_FL_AREA": "FLR-FL_AREA",
              FINAL_MEAS: "FINAL-AREA",
              **{k: v.replace("_", " ") for k, _l, v in SPACE_ROW},
              **{k: c for k, c in SPACE_DAY.items()},
              **SPACE_SUM_LABEL}


def avg_fixture(v):
    """The AVG-FIXTURE number: a positive number, else the default 22."""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return DEFAULT_AVG_FIXTURE
    if not (f > 0) or f > 1e6:
        return DEFAULT_AVG_FIXTURE
    return int(f) if f == int(f) else round(f, 4)


def space_cols(meas):
    """The SPACE band's picked columns: [(key, page / export name 'AVG-FIXTURE MST', view name)]."""
    have = set(meas)
    return [(k, f"{lab} {SPACE_BAND}", v) for k, lab, v in SPACE_ROW if k in have]
# THE WINDOWS every averaged KPI gets, the proc's own (TD / MTD / L7D / 30D) and anchored the same
# way - on the LAST day, which here is the picked To date. A window always reads its whole span,
# even when From is later: L30D means thirty days whatever the sheet shows, so the query reaches
# back for it. One header band per window, in this order.
WINDOWS = ("TD", "L7D", "L30D", "MTD")
# What gets the four windows, in the order a band lists them: the AVG_* measures, which exist ONLY
# as windows, then the per-day PSF / STR columns (average of the day's value over the days it was
# above 0 - the proc's SALE_PSF_L7D).
WIN_MEAS = [*AVG_MEAS, *PSF_MEAS, STR_MEAS]
SALE_MEASURES = list(MEAS_LABEL)

# ── THE GRAIN, also the caller's choice ──────────────────────────────────────────────────────
#
# THREE FAMILIES, and which one a dimension belongs to decides what has to be joined:
#
#   fact     stamped on BOTH day-wise facts, so grouping by one costs nothing at all
#   store    the MIS store master, joined on ST_CD            (sm)
#   product  VW_PRODUCT_MASTER, joined on ARTICLE_NUMBER      (pm)
#
# Both lookups QUALIFY down to ONE row per key, so every join is 1:1 and no dimension here can fan
# a measure out. That is the property the month-wise predecessor lost when it joined two multi-row
# tables at once and inflated sale by 20.7%, and it is worth re-stating each time a join is added
# to an aggregate.
FACT_DIMS = {
    "ST_CD": "ST_CD",
    # VAR_ART is the workbook's name for the 13-digit article. The column keeps that name rather
    # than the fact's ARTICLE_NUMBER so a sheet still lines up with the file it replaces.
    "VAR_ART": "ARTICLE_NUMBER",
    "GEN_ART_NUMBER": "GEN_ART_NUMBER",
    "GEN_ART_DESC": "GEN_ART_DESC",
    "COLOR": "COLOR",
    "SIZE_1": "SIZE_1",
    "MAJ_CAT": "MAJ_CAT",
    "SEG": "SEG",
}
# EVERY COLUMN OF BOTH MASTERS (user 2026-10-29: the picker did not match the master pages). base's
# lists leave some out for the Variant grid's sake - ST_TYP comes off `pt` there, and adding to
# PROD_ATTR_MAP would shift that grid's export - so the rest are appended HERE only. Not offered:
# SN / UPDATED_AT (load bookkeeping), ST_CD / ARTICLE_NUMBER (the join keys, already Fact), and the
# master's GEN_ARTICLE_NUMBER / GEN_ARTICLE_DESC / COLOR / SIZE1 / SEGMENT, which the Fact group
# already carries as GEN_ART_NUMBER / GEN_ART_DESC / COLOR / SIZE_1 / SEG.
STORE_EXTRA = ["ST_TYP"]
PROD_EXTRA = {"ARTICLE_DESCRIPTION": "ARTICLE_DESCRIPTION",
              "F_GRC_DATE": "F_GRC_DATE", "L_GRC_DATE": "L_GRC_DATE"}
PROD_SRC = {**base.PROD_ATTR_MAP, **base.MAP_ATTR_MAP, **base.REPORT_PROD_EXTRA, **PROD_EXTRA}
STORE_DIMS = list(base.STORE_ATTRS) + STORE_EXTRA
PROD_DIMS = list(PROD_SRC)
ALL_DIMS = list(FACT_DIMS) + STORE_DIMS + PROD_DIMS
# FLR - the floor(s) the space plan gives the row's store x DIVISION (base.flr_sql), the same column
# the Variant grid and the MIS builder carry. Needs the product master for DIV, so it rides `pm`.
SPACE_DIMS = [base.FLR_COL]
ALL_DIMS = ALL_DIMS + SPACE_DIMS
DIM_GROUPS = [("Fact", list(FACT_DIMS)), ("Store master", STORE_DIMS),
              ("Product master", PROD_DIMS), ("Space plan", SPACE_DIMS)]
DEFAULT_DIMS = ["ST_CD", "VAR_ART"]

# THE DIMENSIONS THAT MAKE THE GRAIN ARTICLE-DEEP. Grouping by any of these puts one row per
# article (or finer) on the sheet: 1,52,27,699 rows across the estate over 30 days, measured
# 17-Sep-2026. Grouping by MAJ_CAT alone is a few thousand. So the scope rule below asks for a
# filter only when the grain is actually deep, instead of demanding one from a report that would
# have returned four hundred rows.
ARTICLE_DIMS = {"VAR_ART", "GEN_ART_NUMBER", "GEN_ART_DESC", "COLOR", "SIZE_1",
                "ARTICLE_DESCRIPTION"}

KEY_COLS = ["ST_CD", "VAR_ART"]          # the default grain, for the page's first render

# 31, the same ceiling the variant grid carries and for the same reason: each day is its own set of
# conditional aggregates over both facts, so the width and the work grow together. The workbook
# wants 30.
MAX_DAYS = 31
# "Last N days" runs From = To - N, the way Excel subtracts dates, so the default 30 reads 31 days
# (user ask 2026-10-29: 28-Oct - 29-Sep is 29 in Excel). N is capped at MAX_DAYS - 1 for that reason.
DEFAULT_DAYS = 30
MAX_LIMIT = 5_000
# The result cap, applied to the COUNT before a row is paged or written. Well under Excel's 10.4
# lakh on purpose: a sheet this wide is unreadable long before then, and the message names the
# number so the reader knows what to narrow.
MAX_ROWS = 400_000
XLSX_MAX_ROWS = 1_048_574
# What a filter panel offers. Capped because MAJ_CAT alone has 2,901 values and a tick-list is not
# a search engine; the reply says when a list was cut.
MAX_VALUES = 2_000

_COL_RE = re.compile(r"^[A-Z0-9_]+$")


def _dim_expr(d):
    """(SQL expression, needs store master, needs product master) for one dimension."""
    if d in FACT_DIMS:
        return f"f.{FACT_DIMS[d]}", False, False
    if d in STORE_DIMS:
        return f"sm.{d}", True, False
    if d in PROD_DIMS:
        return f"pm.{d}", False, True
    if d == base.FLR_COL:
        return f"fl.{base.FLR_COL}", False, True
    raise HTTPException(400, f"unknown dimension '{d}'")


def _dims(requested):
    """The caller's grain, in CATALOGUE order - never request order.

    Column POSITION is what a spreadsheet built on this sheet depends on, so two runs that pick the
    same dimensions in a different sequence have to produce the same file."""
    want = [str(d).strip().upper() for d in (requested or []) if str(d).strip()]
    if not want:
        return list(DEFAULT_DIMS)
    unknown = [d for d in want if d not in ALL_DIMS]
    if unknown:
        raise HTTPException(400, f"unknown dimension(s): {', '.join(unknown)}")
    return [d for d in ALL_DIMS if d in set(want)]


def _tags(requested):
    """The stock tags, validated against the SAME catalogue the variant grid uses - so a composite
    (TOTAL_STORE_STOCK), a rule tag (LQ_V02) and a pick (MSA, GRT) all work here too and mean
    exactly what they mean there."""
    if not requested:
        return list(DEFAULT_STK_TAGS)
    return base._tags(requested)


def _measures(requested):
    if not requested:
        return list(DEFAULT_MEASURES)
    want = set(expand_space([str(m).strip().upper() for m in requested]))
    picked = [m for m in SALE_MEASURES if m in want]
    # SPACE is its own section: picked alone, the sheet keeps the default sale measures.
    if picked and set(picked) <= set(SPACE_KEYS):
        picked = list(DEFAULT_MEASURES) + picked
    if not picked:
        raise HTTPException(400, f"unknown sale measure(s); expected some of {SALE_MEASURES}")
    return picked


# The combined stock column's name. TOTAL rather than the tag list, because the tags are the
# caller's pick and a name built from them ("0001+0006-STK-Q") would change every time the pick
# does - which is exactly the sort of moving column name a spreadsheet pointed at this file cannot
# survive.
STK_TOTAL = "TOTAL"
# What the combined column does with the picked tags. 'add' keeps each tag AND totals them, 'only'
# is the total by itself, 'off' is the tags alone - the shape this page had before.
STOCK_TOTAL_MODES = ("add", "only", "off")


def day_cols(tags, meas, stock_total="add"):
    """The measure names inside one day's block, in the workbook's order: stock, then sale.

    THE COMBINED COLUMN IS THE PICKED TAGS ADDED UP - pick 0001 and 0006 and TOTAL-STK-Q is the
    shop floor plus the back room, per day, which is the one number most of this sheet's readers
    actually want. It goes at the END of the stock half so the per-tag columns keep their
    positions; 'only' drops them instead, for a sheet that wants the total and the sale and
    nothing else.

    IT IS AN ADDITION, SO THE PICK HAS TO BE ADDABLE. 0001 + 0006 are two ET storage locations and
    disjoint, so their sum is a real number. 0001 + LQ_V01 is NOT: the LQUA families regroup stock
    the ET tags already report, so adding them counts the same garment twice. This module cannot
    refuse the pick - a reader may have a reason - but /result reports the families behind the
    total so the page can say so above the numbers. See tag_family in sf_var_combined."""
    stk = [f"{t}-STK-{m}" for t in tags for m in ("Q", "V")]
    if stock_total == "only" and len(tags) > 1:
        stk = []
    if stock_total in ("add", "only") and len(tags) > 1:
        stk += [f"{STK_TOTAL}-STK-Q", f"{STK_TOTAL}-STK-V"]
    # The space day columns OPEN the block, as in the owner's workbook (see SPACE_DAY_COLS).
    return ([c for k, c in SPACE_DAY.items() if k in meas] + stk
            + [MEAS_LABEL[m] for m in meas
               if m not in AVG_MEAS and m not in GND_MEAS
               and m not in (FINAL_MEAS, SPACE_MEAS, SPACE_DAY_MEAS) and m not in SPACE_KEYS])


def window_days(to_date):
    """{window: [iso days]} ending on `to_date` (iso)."""
    d1 = datetime.fromisoformat(to_date).date()
    span = {"TD": 1, "MTD": d1.day, "L7D": 7, "L30D": 30}
    return {w: [(d1 - timedelta(days=i)).isoformat() for i in range(n)] for w, n in span.items()}


def win_col(m, w):
    return f"{MEAS_LABEL[m]} {w}"


def summary_bands(meas, to_date):
    """[(band label 'AVG L7D', [column names], the days it spans)], one band per window, between
    the grain and the first day block. Empty when nothing picked has windows.

    The column NAMES carry the window ('SALE-PSF L7D') because sort and conditions need them
    unique; the sheet's header row shows them without it (win_short), under the band - the same
    two-row shape as the day blocks."""
    picked = [m for m in WIN_MEAS if m in set(meas)]
    out = []
    # SPACE first, right after the grain: row constants, not a window.
    row = [n for _k, n, _v in space_cols(meas)]
    if row:
        out.append(("SPACE", row, "master"))
    ssum = space_sum_cols(meas)
    if ssum:
        wd = window_days(to_date)
        # The span the widest window reads (30-DAYS); each column's own header names its window.
        span = f"{_fmt_day(wd['L30D'][-1])} to {_fmt_day(wd['TD'][0])}"
        for k, lab, cs in ssum:
            out.append((lab, [c for _w, c in cs], span))
    if picked:
        wd = window_days(to_date)
        for w in WINDOWS:
            lo, hi = _fmt_day(wd[w][-1]), _fmt_day(wd[w][0])
            out.append((f"AVG {w}", [win_col(m, w) for m in picked],
                        hi if lo == hi else f"{lo} to {hi}"))
    # FINAL AREA after the windows - one L30D column (see FINAL_MEAS).
    if FINAL_MEAS in set(meas):
        wd30 = window_days(to_date)["L30D"]
        out.append(("FINAL AREA", [FINAL_COL], f"{_fmt_day(wd30[-1])} to {_fmt_day(wd30[0])}"))
    # GND last, after the windows: a snapshot, not a window - so its span says "now".
    gnd = [m for m in GND_MEAS if m in set(meas)]
    if gnd:
        out.append(("GND", [f"{MEAS_LABEL[m]} {GND_BAND}" for m in gnd], "current snapshot"))
    return out


def win_short(col):
    """'SALE-PSF L7D' -> 'SALE-PSF', the header-row spelling."""
    return col.rsplit(" ", 1)[0]


def summary_cols(meas, to_date):
    return [c for _l, cs, _s in summary_bands(meas, to_date) for c in cs]


def _stock_total_mode(req):
    m = str(getattr(req, "stock_total", "add") or "add").strip().lower()
    return m if m in STOCK_TOTAL_MODES else "add"


def day_col(d, meas):
    """The column name for one (day, measure) pair - '2026-09-16 SALE-Q'.

    One space, because the grid and both exports split on it to rebuild the workbook's two header
    rows, and because that is what an Excel formula pointing at this sheet will read."""
    return f"{d} {meas}"


def _days(from_date, to_date):
    a, b = base._range(from_date, to_date)
    d0, d1 = datetime.fromisoformat(a).date(), datetime.fromisoformat(b).date()
    span = (d1 - d0).days + 1
    if span > MAX_DAYS:
        raise HTTPException(
            400, f"{span} days requested. Every day is its own block of columns and its own "
                 f"aggregates, so the range is capped at {MAX_DAYS} - narrow the dates.")
    # NEWEST FIRST, like the workbook. The sheet is read left to right as "today, yesterday, the
    # day before", so the SQL builds them in that order and nothing downstream re-sorts.
    return a, b, [(d1 - timedelta(days=i)).isoformat() for i in range(span)]


# ── MONTH MODE ────────────────────────────────────────────────────────────────────────────────
# The user's choice beside DAY, which stays exactly as it was: one block of columns per CALENDAR
# MONTH instead of per day. Sale is the month's total; stock is the month's daily readings SUMMED
# (the user's rule), read from MONTH_WISE_ST_VAR_STOCK. The running month is month-to-date. The
# PSF / STR / AVG_* measures are day-window ideas (TD, L7D, MTD over daily stock) and are not
# offered here - a month block carries the plain sale measures and the stock tags.
def _is_month(req):
    return str(getattr(req, "period", "day") or "day").strip().lower() == "month"


def _months(from_date, to_date):
    """(first day of the oldest month, the To date capped at today, [month starts newest first]).

    The request still carries two DATES - the page sends the 1st of the From month and the end of
    the To month - so /values, the dump and the saved reports keep one shape for both modes."""
    today = datetime.now().date()
    try:
        d0 = datetime.fromisoformat(str(from_date or "")[:10]).date() if from_date else None
        d1 = datetime.fromisoformat(str(to_date or "")[:10]).date() if to_date else None
    except ValueError:
        raise HTTPException(400, "dates must be YYYY-MM-DD")
    d1 = min(d1 or today, today)
    d0 = d0 or d1
    if d0 > d1:
        d0, d1 = d1, d0
    m, lo, out = d1.replace(day=1), d0.replace(day=1), []
    while m >= lo:
        out.append(m.isoformat())
        m = (m - timedelta(days=1)).replace(day=1)
    if len(out) > MAX_MONTHS + 1:
        raise HTTPException(
            400, f"{len(out)} months requested - Month mode reaches the current month and "
                 f"{MAX_MONTHS} before it. Narrow the months.")
    return out[-1], d1.isoformat(), out


def _span(req):
    return _months(req.from_date, req.to_date) if _is_month(req) else _days(req.from_date, req.to_date)


def _month_label(d):
    return d[:7]


class TrendReq(BaseModel):
    # 'day' (default - the page as it always was) or 'month'.
    period: str = "day"
    # 'trend' (default) or 'mrst' - the MRST_MAJ_GEN_ART-CLR-PSF workbook's layout at store x
    # variant article (sf_day_trend_mrst). Day range only; group_by / measures do not apply.
    # 'vertical' - one row per grain tuple x DATE instead of a block per day (sf_day_trend_vertical).
    layout: Optional[str] = None
    from_date: Optional[str] = None
    to_date: Optional[str] = None
    group_by: Optional[list] = None        # dimensions; default ST_CD + VAR_ART
    stock_tags: Optional[list] = None      # default 0001 + 0006
    measures: Optional[list] = None        # default SALE_Q, SALE_V, GM_V
    # {DIM: [values]} - ANDed across dimensions, ORed within one, which is the contract the report
    # builder's dimension filters already carry.
    filters: Optional[dict] = None
    # "V2R: the DCs only" - narrows the V2R_* stock COLUMNS to the trading DCs (DH24 / DW01 / DK04
    # today) and leaves every row, every other tag and all the sale alone. See DC_ONLY_PRED.
    # "ET stock: stores only" - the same switch the MIS report builder carries. The ET LGORT tags
    # (0001 ... PSA1) count plants typed STORE and nothing else, so a sheet whose ROWS span the
    # estate can still have shop-floor stock that means the shop floor. Columns only: no row is
    # dropped, and the LQUA / PRD / PTL / HUBPRD families are untouched, because that stock lives
    # at DCs and hubs by nature and restricting it to STORE would blank it rather than move it.
    # 'add' (default) = each picked tag AND their total; 'only' = the total alone; 'off' = the
    # tags alone, which is what this page did before the total existed.
    stock_total: str = "add"
    # The SPACE band's AVG-FIXTURE (see SPACE_MEAS); None = 22. With ST_CD grouped it is only the
    # fallback for stores without an AVG_AREA_PER_FIX.
    avg_fixture: Optional[float] = None
    store_only: bool = False
    dc_only: bool = False
    # The same narrowing said explicitly: the plants to count for the V2R_* columns. A list wins
    # over dc_only, because a reader who names plants means those plants.
    v2r_plants: Optional[list] = None
    search: Optional[str] = None
    # CONDITIONS, the MIS Reports panel's shape ({col, op, v1, v2, vals}). dim_conds name any
    # dimension (grouped or not) and go into both facts' WHERE; meas_conds name a measure id from
    # meas_cond_ids() and filter the finished rows - see _meas_cond_sql.
    dim_conds: Optional[list] = None
    meas_conds: Optional[list] = None
    page: int = 1
    limit: int = 200
    sort_col: Optional[str] = None
    sort_dir: Optional[str] = "asc"
    # /export-split only: the dimensions to cut the folder dump on. See trend_export_split.
    split_by: Optional[list] = None
    # Dump Scheduler only: read the shared snapshot (see _snapshot_read) instead of building live.
    use_snapshot: Optional[bool] = None
    # Dump Scheduler only, CSV split from a snapshot: Snowflake writes the files (_split_unload).
    unload: Optional[bool] = None


class ValuesReq(BaseModel):
    # ONE dimension for a filter panel's tick-list, or SEVERAL for a folder dump, which needs the
    # combinations that actually OCCUR rather than the cross product - crossing two dimensions
    # blindly orders files that are mostly empty. Exactly the shape Bin Wise's /values carries.
    dim: Optional[str] = None
    columns: Optional[list] = None
    period: str = "day"
    from_date: Optional[str] = None
    to_date: Optional[str] = None
    filters: Optional[dict] = None
    search: Optional[str] = None
    dim_conds: Optional[list] = None
    # With `columns`: the sheet's grain (the export's group_by; [] = the default grain). Given,
    # each combination's count is the ROWS it becomes on the sheet, not the fact lines behind it.
    group_by: Optional[list] = None


def _dim_cond_sql(conds, need):
    """The dimension CONDITIONS (contains / begins with / between / is none of ...) as WHERE terms,
    and what they force into the FROM. Same operators and SQL as the Inventory Reports engine."""
    from .sf_vert_inv_art import _cond
    out = []
    for c in conds or []:
        d = str((c or {}).get("col") or "").strip().upper()
        if d not in ALL_DIMS:
            raise HTTPException(400, f"A condition names '{d}', which is not a dimension here")
        expr, sm, pm = _dim_expr(d)
        need["sm"] = need["sm"] or sm
        need["pm"] = need["pm"] or pm
        sql = _cond(expr, c, False)
        if sql:
            out.append(f"({sql})")
    return out


# MEASURE CONDITIONS. A day block has thirty columns per measure, so a condition names one number
# per ROW instead: a sale measure's TOTAL over the window, or a stock tag's reading on the LAST day
# of it (stock does not add up across days). Ids: 'SALE_Q' ... and 'STK_Q:<tag>' / 'STK_V:<tag>'
# ('STK_Q:TOTAL' = the picked tags added up). A windowed average is already one number per row, so
# each (KPI, window) is its own id - 'SALE_PSF@L7D' - tested exactly as shown.
def meas_cond_ids(tags, meas):
    out = [(m, f"{MEAS_LABEL[m]} (window total)") for m in meas if m in RAW_LABEL]
    out += [(f"{m}@{w}", win_col(m, w)) for w in WINDOWS for m in WIN_MEAS if m in meas]
    for t in list(tags) + ([STK_TOTAL] if len(tags) > 1 else []):
        for m in ("Q", "V"):
            out.append((f"STK_{m}:{t}", f"{t}-STK-{m} (last day)"))
    return out


def _meas_cond_sql(conds, meas, tags, avg_expr=None):
    """(outer WHERE over the joined result, extra sale-side selects, extra stock-side selects).
    NVL(...,0): a row that did not sell at all has SALE-Q 0, so 'SALE-Q = 0' finds it.
    `avg_expr` = {'<KPI>@<window>': its projected expression}; a window is tested as it is shown."""
    from .sf_vert_inv_art import _cond
    ok = {i for i, _l in meas_cond_ids(tags, meas)}
    parts, need_sale, need_stk = [], [], []
    for c in conds or []:
        col = str((c or {}).get("col") or "").strip().upper()
        if col not in ok:
            raise HTTPException(400, f"A condition names '{col}', which is not one of this run's measures")
        if col in (avg_expr or {}):
            sql = _cond(avg_expr[col], c, True)
            if sql:
                parts.append(f"({sql})")
            continue
        alias = "__C_" + "".join(ch if ch.isalnum() else "_" for ch in col)
        ref = f'{"sa" if col in meas else "st"}."{alias}"'
        (need_sale if col in meas else need_stk).append((col, alias))
        op = str(c.get("op") or "").lower()
        sql = _cond(ref if op in ("blank", "nonblank") else f"NVL({ref},0)", c, True)
        if sql:
            parts.append(f"({sql})")
    return parts, list(dict.fromkeys(need_sale)), list(dict.fromkeys(need_stk))


def _filter_sql(filters, need):
    """The WHERE terms for {DIM: [values]}, and what they force into the FROM.

    '(blank)' is a real choice, exactly as it is in the Bin Wise tick-lists, and it has to mean
    IS NULL / '' rather than the literal text nobody has."""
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
            parts.append(f"TRIM({expr}::VARCHAR) IN (" + ", ".join(base._q(v) for v in lits) + ")")
        if "(blank)" in clean:
            parts.append(f"NVL(TRIM({expr}::VARCHAR),'') = ''")
        out.append("(" + " OR ".join(parts) + ")")
    return out


def _search_sql(search):
    s = str(search or "").strip()
    if not s:
        return []
    like = base._q("%" + s + "%")
    return [f"(f.ARTICLE_NUMBER::VARCHAR LIKE {like} "
            f"OR UPPER(NVL(f.GEN_ART_DESC,'')) LIKE UPPER({like}))"]


def _pm_sql():
    """The product master as `pm` joins it: one row per article (newest creation date wins).
    Its own function so routes/dt_cache.py can diff it per article - see that module."""
    cols = ", ".join(f"v.{src} AS {alias}" for alias, src in PROD_SRC.items())
    return (f"(SELECT TRY_TO_NUMBER(v.ARTICLE_NUMBER) ARTICLE_NUMBER, {cols} "
            f"FROM {base.PROD_NOM_TBL} v WHERE TRY_TO_NUMBER(v.ARTICLE_NUMBER) IS NOT NULL "
            f"QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(v.ARTICLE_NUMBER) "
            f"ORDER BY v.ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)")


def _lookups(need):
    """The master joins - and only the ones the grain or the filters actually named.

    Both QUALIFY down to ONE row per key, so every join here is 1:1 and no dimension can fan a
    measure out. That is the property that matters most when a join is added to an aggregate."""
    sql = ""
    if need["sm"]:
        sql += (f" LEFT JOIN (SELECT TRIM(ST_CD) ST_CD, {', '.join(STORE_DIMS)} "
                f"FROM {base.STORE_TBL} QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) "
                f"ORDER BY UPDATED_AT DESC NULLS LAST) = 1) sm ON sm.ST_CD = TRIM(f.ST_CD)")
    if need["pm"]:
        sql += f" LEFT JOIN {_pm_sql()} pm ON pm.ARTICLE_NUMBER = f.ARTICLE_NUMBER"
        # FLR rides every product join: one row per store x division (a few thousand), so it is a
        # negligible broadcast, and it saves threading a third flag through every caller of `need`.
        sql += (f" LEFT JOIN {base.flr_sql()} fl ON fl.ST_CD = UPPER(TRIM(f.ST_CD)) "
                f"AND fl.FL_DIV = UPPER(TRIM(pm.DIV))")
    return sql


# THE SPACE PLAN THE PSF COLUMNS PRICE AREA WITH: the current month's (IST) newest non-empty
# AKS_GOLD.SPACE_PLAN_<MON>_<yyyymmdd>_<hhmmss> - the same pick USP_BUILD_TREND_GRID_TABLES makes,
# so the two agree. Falls back to the newest plan of any month rather than refusing a PSF column at
# the turn of a month. Cached: the lookup is an INFORMATION_SCHEMA scan, and a new plan lands a few
# times a month.
_SP_CACHE = {"at": 0.0, "tbl": None}
_SP_TTL = 600


def _space_plan_tbl():
    import time
    if _SP_CACHE["tbl"] and time.time() - _SP_CACHE["at"] < _SP_TTL:
        return _SP_CACHE["tbl"]
    conn = base._conn()
    try:
        cur = conn.cursor()
        # This month's first, newest by the timestamp in the name (the proc's MAX(TABLE_NAME));
        # any other month only by CREATED, since month names do not sort by date.
        cur.execute("""
            SELECT TABLE_NAME FROM (
                SELECT TABLE_NAME, CREATED,
                       STARTSWITH(TABLE_NAME, 'SPACE_PLAN_' || UPPER(TO_CHAR(CONVERT_TIMEZONE(
                           'Asia/Kolkata', CURRENT_TIMESTAMP())::DATE, 'MON')) || '_') AS CUR
                  FROM V2RETAIL.INFORMATION_SCHEMA.TABLES
                 WHERE TABLE_SCHEMA = 'AKS_GOLD' AND ROW_COUNT > 0
                   AND REGEXP_LIKE(TABLE_NAME, 'SPACE_PLAN_[A-Z]{3}_[0-9]{8}_[0-9]{6}'))
             ORDER BY IFF(CUR, 0, 1), IFF(CUR, TABLE_NAME, NULL) DESC NULLS LAST, CREATED DESC
             LIMIT 1""")
        row = cur.fetchone()
    finally:
        conn.close()
    if not row:
        raise HTTPException(400, "The PSF columns need a space plan, and AKS_GOLD has no "
                                 "SPACE_PLAN_<MON>_<timestamp> table with rows.")
    _SP_CACHE.update(at=time.time(), tbl=f"V2RETAIL.AKS_GOLD.{row[0]}")
    return _SP_CACHE["tbl"]


def _space_plan_join():
    """Kept for callers outside the PSF columns; the PSF columns use _area_join (MRST's area)."""
    t = _space_plan_tbl()
    ppa = 'DIV0NULL(d."FINAL DENSITY", s.APF)'
    return (f" LEFT JOIN (SELECT TRIM(d.ST_CD) ST_CD, TRIM(d.MAJ_CAT) MAJ_CAT, {ppa} PPA, "
            f"IFF({ppa} > 0, 1, NULL) HAS_AREA FROM {t} d "
            f"JOIN (SELECT TRIM(ST_CD) ST_CD, MAX(APF) APF FROM {t} GROUP BY 1) s "
            f"ON s.ST_CD = TRIM(d.ST_CD) "
            f'QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(d.ST_CD), TRIM(d.MAJ_CAT) '
            f'ORDER BY d."FINAL DENSITY" DESC NULLS LAST) = 1) sp '
            f"ON sp.ST_CD = TRIM(f.ST_CD) AND sp.MAJ_CAT = TRIM(f.MAJ_CAT)")


def _area_join():
    """PER-PC AREA (sq ft per piece) per store x MAJ_CAT - the MRST layout's masters, one row per
    key: the store master's AVG_AREA_PER_FIX over SLV_DIM_PRODUCT's DENSITY_7FT. HAS_AREA is 1 or
    NULL so a measure multiplied by it drops out of a SUM wherever the row has no area."""
    from .sf_day_trend_mrst import DIM_PRODUCT
    ppc = "DIV0NULL(a.APF, d.DEN)"
    return (f" LEFT JOIN (SELECT a.ST_CD, d.MK, {ppc} PPC, IFF({ppc} > 0, 1, NULL) HAS_AREA "
            f"FROM (SELECT TRIM(ST_CD) ST_CD, AVG_AREA_PER_FIX APF FROM {base.STORE_TBL} "
            f"QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) "
            f"ORDER BY UPDATED_AT DESC NULLS LAST) = 1) a "
            f"CROSS JOIN (SELECT UPPER(TRIM(MAJ_CAT)) MK, MAX(DENSITY_7FT) DEN FROM {DIM_PRODUCT} "
            f"WHERE NULLIF(TRIM(MAJ_CAT), '') IS NOT NULL GROUP BY 1) d) sp "
            f"ON sp.ST_CD = TRIM(f.ST_CD) AND sp.MK = UPPER(TRIM(f.MAJ_CAT))")


# The SPACE SUMMARY windows besides TD (TD is the day's own value, from the per-day columns).
XW_WINDOWS = ("L7D", "L30D", "MTD")


def space_sum_exprs(xl, fix, den, key, wd, in_mtd):
    """{column: SQL} for the SPACE SUMMARY bands (see SPACE_SUM). TD reads the hidden per-day
    __XSQ / __XSV / __XGM (sale side) and __XTQ / __XTV (the picked tags' TOTAL, stock side); a
    window reads its stage-side totals __XW_* - except the day's AREA, which needs both sides on
    the same day, so its count / sum over the window's days is spelled out here. AREA > 0 is
    (SALE-Q + TOTAL STOCK Q) > 0 times PER-PC-AREA, so with no PER-PC-AREA no day has area."""
    ppc = f"NVL(DIV0({fix}, {den}), 0)"

    def v(x):
        al = "sa" if x in ("SQ", "SV", "GM") else "st"
        return lambda d: f'NVL({al}."__X{x}_{key[d]}",0)'
    SQ, SV, GM, TQ, TV = (v(x) for x in ("SQ", "SV", "GM", "TQ", "TV"))
    U = lambda d: f"({SQ(d)} + {TQ(d)})"                  # the day's AREA / PER-PC-AREA

    def g(w, d, e):                     # a view's MTD keeps only the days in D0's month
        return in_mtd(d, e) if w == "MTD" else e

    def cnt_u(w):
        return "(" + " + ".join(f"IFF({g(w, d, U(d))} > 0, 1, 0)" for d in wd[w]) + ")"

    def sum_u(w):
        return "(" + " + ".join(f"IFF({g(w, d, U(d))} > 0, {U(d)}, 0)" for d in wd[w]) + ")"

    def tot(side, k, w):
        return f'NVL({side}."__XW_{k}_{w}",0)'

    def avg_stk(k, w):
        return f"DIV0({tot('st', f'T{k}S', w)}, {tot('st', f'T{k}C', w)})"

    num = lambda e: f"ROUND({e}, 4)"
    d0 = wd["TD"][0]
    td_str = (f"IFF({TV(d0)} <= 0, '0', IFF({SV(d0)} <= 0, 'K', "
              f"TO_VARCHAR(ROUND(DIV0({TV(d0)}, {SV(d0)} - {GM(d0)}), 4))))")
    out = {}
    for k, _lab, cs in xl:
        for w, col in cs:
            if w == "TD":
                area = f"({U(d0)} * {ppc})"
                e = {"SP_X_STK_Q": TQ(d0), "SP_X_STK_V": TV(d0), "SP_X_AREA": area,
                     "SP_X_GM_V": GM(d0), "SP_X_SALE_V": SV(d0), "SP_X_SALE_Q": SQ(d0),
                     "SP_X_GP_PSF": f"DIV0({GM(d0)}, {area})",
                     "SP_X_SALE_PSF": f"DIV0({SV(d0)}, {area})",
                     "SP_X_PA_SALE_V": SV(d0), "SP_X_PA_SALE_Q": SQ(d0),
                     "SP_X_STK_PSF": f"DIV0({TV(d0)}, {area})"}.get(k)
                if k == "SP_X_STR":
                    out[col] = td_str
                else:
                    out[col] = num(e)
                continue
            n_area = f"IFF({ppc} > 0, {cnt_u(w)}, 0)"          # days with area > 0
            avg_area = f"({ppc} * DIV0({sum_u(w)}, {cnt_u(w)}))"
            sum_area = f"({ppc} * {sum_u(w)})"
            if k == "SP_X_STK_Q":
                e = avg_stk("Q", w)
            elif k == "SP_X_STK_V":
                e = avg_stk("V", w)
            elif k == "SP_X_FIX":
                e = f"DIV0({avg_stk('Q', w)}, NVL({den},0))"
            elif k == "SP_X_AREA":
                e = avg_area
            elif k in ("SP_X_GM_V", "SP_X_SALE_V", "SP_X_SALE_Q"):
                e = tot("sa", {"SP_X_GM_V": "GM", "SP_X_SALE_V": "SV", "SP_X_SALE_Q": "SQ"}[k], w)
            elif k in ("SP_X_GP_PSF", "SP_X_SALE_PSF"):
                e = f"DIV0({tot('sa', 'GM' if k == 'SP_X_GP_PSF' else 'SV', w)}, {sum_area})"
            elif k in ("SP_X_PA_SALE_V", "SP_X_PA_SALE_Q"):
                e = f"DIV0({tot('sa', 'SV' if k == 'SP_X_PA_SALE_V' else 'SQ', w)}, {n_area})"
            elif k == "SP_X_STK_PSF":
                e = f"DIV0({avg_stk('V', w)}, {avg_area})"
            else:                       # SP_X_STR
                atv = avg_stk("V", w)
                # No day with area (no density for the MAJ_CAT): the TD value, not a 0.
                out[col] = (f"IFF({atv} > 0 AND {tot('sa', 'SVC', w)} = 0, 'K', "
                            f"IFF({n_area} = 0, {td_str}, TO_VARCHAR(ROUND(DIV0({atv}, DIV0({tot('sa', 'SV', w)} - "
                            f"{tot('sa', 'GM', w)}, {n_area})), 4))))")
                continue
            out[col] = num(e)
    return out


def space_inputs(req, dims):
    """(AVG-FIXTURE, AVG-DENSITY) of a row as SQL; they read the fx / cd joins of space_joins."""
    fix = avg_fixture(getattr(req, "avg_fixture", None))
    if "ST_CD" in dims:                  # the row's own store (the fx join)
        fix = f"NVL(fx.APF, {fix})"
    return fix, ("cd.DEN" if "MAJ_CAT" in dims else "NULL::NUMBER(18,4)")


def space_row_sql(fix, den):
    """{SPACE_ROW key: SQL} - the three per-row SPACE columns."""
    return {"SP_AVG_FIXTURE": f"{fix}::NUMBER(18,4)", "SP_AVG_DENSITY": den,
            "SP_PER_PC_AREA": f"IFF(NVL({den},0) = 0, 0, ROUND({fix} / {den}, 6))"}


def space_joins(dims, ref):
    """The fx (store) and cd (MAJ_CAT) joins; `ref(dim)` is the row's own value of a dimension."""
    out = ""
    if "ST_CD" in dims:
        # One row per store, so this cannot fan a row out either. 0 = not set in the master.
        out += (f" LEFT JOIN (SELECT UPPER(TRIM(ST_CD)) SK, "
                f"IFF(AVG_AREA_PER_FIX > 0, AVG_AREA_PER_FIX, NULL)::NUMBER(18,6) APF "
                f"FROM {base.STORE_TBL} QUALIFY ROW_NUMBER() OVER (PARTITION BY "
                f"UPPER(TRIM(ST_CD)) ORDER BY UPDATED_AT DESC NULLS LAST) = 1) fx "
                f'ON fx.SK = UPPER(TRIM({ref("ST_CD")}))')
    if "MAJ_CAT" in dims:
        # One row per MAJ_CAT, so the LEFT JOIN cannot fan a row out (or change the count).
        out += (f" LEFT JOIN (SELECT UPPER(TRIM(MJ)) MK, "
                f"TRY_TO_NUMBER(AVG_DENSCITY::VARCHAR) DEN FROM {CO_DENSITY_TBL} "
                f"WHERE NULLIF(TRIM(MJ), '') IS NOT NULL QUALIFY ROW_NUMBER() OVER "
                f"(PARTITION BY UPPER(TRIM(MJ)) ORDER BY TRY_TO_NUMBER(ID::VARCHAR) DESC "
                f"NULLS LAST) = 1) cd "
                f'ON cd.MK = UPPER(TRIM({ref("MAJ_CAT")}))')
    return out


def space_day_sql(c, sq, sv, gm, tq, tv, ppc):
    """One SPACE day column from that day's sale qty / value / GM and total stock qty / value."""
    area = f"(({sq} + {tq}) * {ppc})"
    if c == "SALE_AREA":
        return f"ROUND({area}, 4)"
    if c == STR_K_COL:
        return (f"IFF({tv} <= 0, '0', IFF({sv} <= 0, 'K', "
                f"TO_VARCHAR(ROUND(DIV0({tv}, {sv} - {gm}), 4))))")
    num = {"SALE_PSF": sv, "GP_PSF": gm, "TTL_STK_PSF": tv}[c]
    return f"IFF({area} > 0, ROUND({num} / {area}, 4), 0)"


def _build(req, view=False, stage1=None):
    """(sql, count_sql, columns, days, dims, tags, measures).

    `stage1`, when given, is routes/dt_cache.ensure bound to a cursor: each fact's stage-1 query
    (grain x day) is offered to it as a template, and a stored table it returns is read in place
    of the fact. Day period only, never a view - anything else runs the facts live as always.

    `view=True` is the SILVER.VW_DT_<slug> body (publish_view): no literal date anywhere - every
    day is an offset from the latest loaded stock day (__ANCHOR), the day columns are D0 (that day),
    D1 (the day before) ..., the windows are 'TD SALE-PSF' ..., MTD counts from the 1st of D0's
    month, and there is no ORDER BY. The request's dates are a NOMINAL range ending on a 31st, so
    every offset (and a 31-day MTD) exists; only the offsets survive into the SQL.

    ONE ROW PER GRAIN TUPLE, one block of columns per day. The two facts are aggregated to the
    grain separately and FULL OUTER JOINed on it: a row belongs on the sheet if it SOLD in the
    range OR was HELD in it, and an inner join would drop everything that sold out and everything
    sitting unsold - between them most of the sheet.

    EQUAL_NULL, not '=', on the join keys. A dimension can be NULL (an article the product master
    has no row for), and '=' on two NULLs is NULL - so the sale side and the stock side of one
    tuple would land on two half-blank rows and every column would read twice.
    """
    month = _is_month(req)
    a, b, days = _span(req)
    dims = _dims(req.group_by)
    tags = _tags(req.stock_tags)
    meas = _measures(req.measures)
    if month:
        # A month block carries the plain sale measures; the day-window KPIs are dropped (see
        # _is_month). A pick of nothing else falls back to the default sale measures.
        meas = ([m for m in meas if m in RAW_LABEL] or list(DEFAULT_MEASURES))             + [m for m in meas if m in GND_MEAS or m in SPACE_ROW_KEYS]
    # FINAL AREA is built on AVG-AREA L30D, so picking it puts its input on the sheet too.
    final = FINAL_MEAS in meas
    if final and "AVG_AREA" not in meas:
        meas = meas + ["AVG_AREA"]
    raw = [m for m in meas if m in RAW_LABEL]
    psf = [m for m in meas if m in PSF_MEAS]
    avgs = [m for m in meas if m in AVG_MEAS]
    wins = [m for m in WIN_MEAS if m in meas]           # band order, as summary_bands lists them
    want_str = STR_MEAS in meas
    need_area = bool(psf) or "AVG_AREA" in avgs
    space_day = any(k in meas for k in SPACE_DAY_KEYS) and not month
    xl = [] if month else space_sum_cols(meas)          # SPACE SUMMARY bands (workbook T..BP)
    need_x = space_day or bool(xl)
    store_only = bool(getattr(req, "store_only", False))
    dc_only = bool(getattr(req, "dc_only", False))
    v2r = getattr(req, "v2r_plants", None)
    # The windows end on the To date and read their whole span, so the hidden per-day columns cover
    # the shown days AND every window day (at most 31 - MTD on the 31st), and the facts are read
    # from the earliest of them.
    wd = window_days(b) if (wins or xl) else {}
    hid_days = sorted(set(days).union(*wd.values()), reverse=True)
    a = min(a, hid_days[-1])
    key = {d: d.replace("-", "") for d in hid_days}
    b_date = datetime.fromisoformat(b).date()
    anchor = "(SELECT D FROM __ANCHOR)"

    def off(d):
        dd = datetime.fromisoformat(d).date()
        if month:
            return (b_date.year * 12 + b_date.month) - (dd.year * 12 + dd.month)
        return (b_date - dd).days

    def dq(d):
        """One day as SQL: a literal, or in a view its offset from the latest loaded day. In Month
        mode a period is its month's 1st, and a view counts whole months back from D0's month."""
        if view and month:
            return f"DATEADD(month, -{off(d)}, DATE_TRUNC('MONTH', {anchor}))"
        return f"DATEADD(day, -{off(d)}, {anchor})" if view else f"{base._q(d)}::DATE"

    def lab(d):
        """A period's name in a column: the day, or in Month mode 'YYYY-MM'."""
        return _month_label(d) if month else d

    def in_mtd(d, v):
        """A view's MTD reads all 31 offsets and keeps those inside D0's month."""
        return f"IFF({dq(d)} >= DATE_TRUNC('MONTH', {anchor}), {v}, NULL)" if view else v

    def area_of(d):
        """The day's AREA: sale-qty part (sale side) + stock part (stock side), blank when both are."""
        sq, sk = f'sa."__ASQ_{key[d]}"', f'st."__AREA_{key[d]}"'
        return f"IFF(COALESCE({sk}, {sq}) IS NULL, NULL, NVL({sk},0) + NVL({sq},0))"

    def day_kpi(m, d):
        """One day's PSF / STR value, from the hidden columns. Blank when it has no denominator."""
        if m == STR_MEAS:
            cogs = f'sa."__COGS_{key[d]}"'
            return f'IFF(NVL({cogs},0) <> 0, ROUND(NVL(st."__STKV_{key[d]}",0) / {cogs}, 4), NULL)'
        area = area_of(d)
        num = f'{"sa" if PSF_MEAS[m][1] == "sale" else "st"}."__PSF_{m}_{key[d]}"'
        return f"IFF({area} > 0, ROUND(NVL({num},0) / {area}, 4), NULL)"

    def pos_avg(vals):
        """The proc's average: the values above 0, over how many there were."""
        num = " + ".join(f"IFF({v} > 0, {v}, 0)" for v in vals)
        den = " + ".join(f"IFF({v} > 0, 1, 0)" for v in vals)
        return f"ROUND(DIV0NULL({num}, {den}), 4)"

    # Every window column as projected - also what a condition on one of them tests.
    # PSF / STR: TD is the day's own value; the rest average the daily values above 0.
    # AVG_* sale: the window's total over its calendar days. AVG_* stock / area: the daily totals
    # above 0, averaged.
    avg_expr = {}
    for w in WINDOWS if wins else ():
        for m in wins:
            gate = in_mtd if w == "MTD" else (lambda _d, v: v)
            if m in AVG_MEAS and AVG_MEAS[m][1] == "sale":
                n = f"DAY({anchor})" if view and w == "MTD" else len(wd[w])
                e = f'ROUND(NVL(sa."__W_{m}_{w}",0) / {n}, 4)'
            elif m in AVG_MEAS:
                e = pos_avg([gate(d, area_of(d) if m == "AVG_AREA"
                                  else f'st."__AVG_{m}_{key[d]}"') for d in wd[w]])
            elif w == "TD":
                e = day_kpi(m, wd[w][0])
            else:
                e = pos_avg([gate(d, day_kpi(m, d)) for d in wd[w]])
            avg_expr[f"{m}@{w}"] = e

    need = {"sm": False, "pm": False}
    conds = (_filter_sql(req.filters, need) + _dim_cond_sql(req.dim_conds, need)
             + _search_sql(req.search))
    mc_where, mc_sale, mc_stk = _meas_cond_sql(req.meas_conds, meas, tags, avg_expr)
    for d in dims:
        _e, sm, pm = _dim_expr(d)
        need["sm"] = need["sm"] or sm
        need["pm"] = need["pm"] or pm

    # THE SCOPE RULE, and it is about the GRAIN rather than about having a filter at all. An
    # article-deep grain with nothing narrowing it is 1.52 crore rows; MAJ_CAT alone is a few
    # thousand and needs no filter to be readable.
    # Not for a view: it stores only SQL, and its reader brings the WHERE.
    if (set(dims) & ARTICLE_DIMS) and not conds and not view:
        raise HTTPException(
            400, "This grain is one row per article. Add a filter - a store, a category, a "
                 "division - or group by something above the article: unfiltered, the estate is "
                 "about 1.52 crore rows over 30 days, past what a sheet or a grid can hold.")

    dim_sel, _ = [], None
    for d in dims:
        expr, _sm, _pm = _dim_expr(d)
        dim_sel.append(f'{expr} AS "{d}"')
    dim_csv = ", ".join(dim_sel)
    grp = ", ".join(str(i + 1) for i in range(len(dims)))
    where = f"f.DT BETWEEN {dq(a)} AND {dq(b)}"
    if view:
        # The nominal range carries a 31-day MTD; read only as far back as today's windows reach,
        # so a view has the same rows as an export of the same days.
        lo = [dq(days[-1])] + ([f"DATEADD(day, -29, {anchor})", f"DATE_TRUNC('MONTH', {anchor})"]
                               if wins else [])
        where = f"f.DT BETWEEN {('LEAST(' + ', '.join(lo) + ')') if len(lo) > 1 else lo[0]} AND {dq(b)}"
    stk_where = where
    if month:
        # Sale reads its days from the oldest month's 1st to the To date (the running month is
        # month-to-date); stock reads the monthly table, whose DT is each month's 1st.
        hi = anchor if view else dq(b)
        where = f"f.DT BETWEEN {dq(days[-1])} AND {hi}"
        stk_where = f"f.DT BETWEEN {dq(days[-1])} AND {dq(days[0])}"
    period_expr = "DATE_TRUNC('MONTH', f.DT)" if month else "f.DT"
    stk_tbl = MONTH_STOCK_TBL if month else base.STOCK_TBL
    cond_sql = (" AND " + " AND ".join(conds)) if conds else ""
    joins = _lookups(need)
    sp_join = _area_join() if need_area else ""

    # TWO STAGES PER FACT. The fact is read ONCE at grain x day with a handful of plain aggregates
    # (g = one row per grain tuple per day), and only then pivoted into day columns - so the
    # hundreds of per-day CASEs run over grain x 31 rows instead of the raw fact. Store x MAJ_CAT
    # over 30 days is 7.6M grouped rows against 408M stock rows; pivoting straight off the fact,
    # once the PSF / STR / window columns were added, ran past 25 minutes. Same numbers: every
    # stage-1 aggregate is the old expression minus its day test, grouped by that day instead.
    gdims = ", ".join(f'g."{d}"' for d in dims)
    dgrp = ", ".join(str(i + 1) for i in range(len(dims) + 1))

    def on_day(d):
        return f'g."__DT" = {dq(d)}'

    # Shown per-day sale: the shown days only. The raw-measure condition is a window total over the
    # SHOWN range, as before - the facts may now be read further back for the windows.
    shown = f'g."__DT" BETWEEN {dq(days[-1])} AND {dq(b)}'
    s_cols = list(dict.fromkeys([*raw, *(c for c, _al in mc_sale),
                                 *(["SALE_Q", "SALE_V", "GM_V"] if need_x else []),
                                 *(AVG_MEAS[m][0] for m in avgs if AVG_MEAS[m][1] == "sale")]))
    s1 = [f'SUM(f.{c}) AS "__S_{c}"' for c in s_cols]
    s1 += [f'SUM(CASE WHEN sp.HAS_AREA = 1 THEN f.{PSF_MEAS[m][0]} END) AS "__H_{m}"'
           for m in psf if PSF_MEAS[m][1] == "sale"]
    if want_str:
        s1.append('SUM(f.SALE_V - NVL(f.GM_V,0)) AS "__COGS"')
    if need_area:
        # The SALE-Q half of the MRST area (what left the floor that day stood on it too).
        s1.append('SUM(f.SALE_Q * sp.PPC) AS "__ASQ"')
    sale_sel = [f'ROUND(SUM(CASE WHEN {on_day(d)} THEN g."__S_{m}" END),4) '
                f'AS "{day_col(lab(d), MEAS_LABEL[m])}"'
                for d in days for m in raw]
    sale_sel += [f'SUM(CASE WHEN {shown} THEN g."__S_{c}" END) AS "{al}"' for c, al in mc_sale]
    x_days = hid_days if xl else days
    if need_x:
        # The SPACE day columns' inputs, per shown day (and every window day for the SPACE
        # SUMMARY bands): sale qty, sale value, GM.
        sale_sel += [f'SUM(CASE WHEN {on_day(d)} THEN g."__S_{c}" END) AS "__X{k}_{key[d]}"'
                     for d in x_days for c, k in (("SALE_Q", "SQ"), ("SALE_V", "SV"), ("GM_V", "GM"))]
    # Hidden, per shown-or-window day: the PSF numerators (only where the row has area) and the cost
    # of sale STR divides; per window: the AVG_* sale totals.
    sale_sel += [f'SUM(CASE WHEN {on_day(d)} THEN g."__H_{m}" END) AS "__PSF_{m}_{key[d]}"'
                 for d in hid_days for m in psf if PSF_MEAS[m][1] == "sale"]
    if want_str:
        sale_sel += [f'SUM(CASE WHEN {on_day(d)} THEN g."__COGS" END) AS "__COGS_{key[d]}"'
                     for d in hid_days]
    if need_area:
        sale_sel += [f'SUM(CASE WHEN {on_day(d)} THEN g."__ASQ" END) AS "__ASQ_{key[d]}"'
                     for d in hid_days]
    for w in WINDOWS if wins else ():
        lo = (f"DATE_TRUNC('MONTH', {anchor})" if view and w == "MTD" else dq(wd[w][-1]))
        span = f'g."__DT" BETWEEN {lo} AND {dq(b)}'
        sale_sel += [f'SUM(CASE WHEN {span} THEN g."__S_{AVG_MEAS[m][0]}" END) AS "__W_{m}_{w}"'
                     for m in avgs if AVG_MEAS[m][1] == "sale"]

    def xw_span(w):
        lo = (f"DATE_TRUNC('MONTH', {anchor})" if view and w == "MTD" else dq(wd[w][-1]))
        return f'g."__DT" BETWEEN {lo} AND {dq(b)}'
    # SPACE SUMMARY, per window, aggregated here over the grain x day rows (one row per day) so the
    # projection does not spell out 30 days per column: the sale / GM / qty totals and how many
    # days sold (the K test).
    for w in XW_WINDOWS if xl else ():
        sp_ = xw_span(w)
        sale_sel += [f'SUM(CASE WHEN {sp_} THEN g."__S_{c}" END) AS "__XW_{k}_{w}"'
                     for c, k in (("SALE_Q", "SQ"), ("SALE_V", "SV"), ("GM_V", "GM"))]
        sale_sel.append(f'COUNT_IF({sp_} AND g."__S_SALE_V" > 0) AS "__XW_SVC_{w}"')
    if not s1:
        s1 = ['COUNT(*) AS "__N"']
    if not sale_sel:
        sale_sel = ['COUNT(*) AS "__N"']
    use_stage = stage1 is not None and not view and not month

    def stage_src(tpl, fact_tbl, live_where, label):
        """The stage-1 subquery: the stored day-wise table when dt_cache has it, else the fact."""
        if use_stage:
            tbl = stage1(tpl, fact_tbl, a, b, label)
            if tbl:
                return f'SELECT * FROM {tbl} WHERE "__DT" BETWEEN {dq(a)} AND {dq(b)}'
        return tpl.replace(_dtc.RANGE, live_where)

    sale_tpl = (f"SELECT {dim_csv}, {period_expr} AS \"__DT\", {', '.join(s1)} FROM {base.SALE_TBL} f{joins}"
                f"{sp_join} WHERE {_dtc.RANGE}{cond_sql} GROUP BY {dgrp}")
    sale = (f"(SELECT {gdims}, {', '.join(sale_sel)} FROM "
            f"({stage_src(sale_tpl, base.SALE_TBL, where, 'sale')}) g GROUP BY {grp})")

    # base.tag_measure_sql, so a composite / rule / pick tag means here exactly what it means on
    # the variant grid - a pick is a KPI pattern summed, right at any grain (see PICK_TAGS in
    # sf_var_combined). Stage 1 is already one day per row, so the tag's own CASE needs no day test
    # - which keeps a pick tag choosing per day, never across the range.
    def tag_sql(t, col):
        return base.tag_measure_sql(t, col, "f.KPI", store_only, multi_store=True,
                                    dc_only=dc_only, v2r_plants=v2r)

    # Stage 1, per tag (index i): qty, value, and - when asked - area and the area-only value.
    k1 = [("Q", "STOCK_Q"), ("V", "STOCK_V")]
    if need_area:
        k1.append(("A", "STOCK_Q * sp.PPC"))
    if "STK_PSF" in psf:
        k1.append(("AV", "STOCK_V * sp.HAS_AREA"))
    t1 = [f'{tag_sql(t, col)} AS "__{k}_{i}"' for i, t in enumerate(tags) for k, col in k1]

    def tag_day(k, i, d):
        return f'SUM(CASE WHEN {on_day(d)} THEN g."__{k}_{i}" END)'

    def total_day(k, d, idx=None):
        """The picked tags (or one) added up for one day - blank when every one is blank, rather than
        a 0 that reads as "counted, and it was zero"."""
        exprs = [tag_day(k, i, d) for i in (idx if idx is not None else range(len(tags)))]
        if len(exprs) == 1:
            return exprs[0]
        body = " + ".join(f"NVL({e},0)" for e in exprs)
        return f"IFF(COALESCE({', '.join(exprs)}) IS NULL, NULL, ROUND({body},4))"

    stk_sel = []
    mode = _stock_total_mode(req)
    for d in days:
        for m in ("Q", "V"):
            if mode != "only" or len(tags) == 1:
                for i, t in enumerate(tags):
                    stk_sel.append(f'{tag_day(m, i, d)} AS "{day_col(lab(d), f"{t}-STK-{m}")}"')
            if mode in ("add", "only") and len(tags) > 1:
                stk_sel.append(f'{total_day(m, d)} AS "{day_col(lab(d), f"{STK_TOTAL}-STK-{m}")}"')
    # The measure conditions' hidden stock columns: the tag (or the total) on the LAST day.
    if need_x:
        # ... and the picked tags' TOTAL stock qty / value, per shown (or window) day.
        for d in x_days:
            stk_sel.append(f'{total_day("Q", d)} AS "__XTQ_{key[d]}"')
            stk_sel.append(f'{total_day("V", d)} AS "__XTV_{key[d]}"')
    for w in XW_WINDOWS if xl else ():
        # ... and the TOTAL stock's average over the days it was above 0, as its sum and count.
        sp_ = xw_span(w)
        for k in ("Q", "V"):
            tot = " + ".join(f'NVL(g."__{k}_{i}",0)' for i in range(len(tags)))
            stk_sel.append(f'SUM(IFF({sp_} AND ({tot}) > 0, {tot}, 0)) AS "__XW_T{k}S_{w}"')
            stk_sel.append(f'COUNT_IF({sp_} AND ({tot}) > 0) AS "__XW_T{k}C_{w}"')
    for cid, al in mc_stk:
        kind, t = cid.split(":", 1)
        idx = range(len(tags)) if t == STK_TOTAL else [tags.index(t)]
        stk_sel.append(f'{total_day("Q" if kind == "STK_Q" else "V", days[0], idx)} AS "{al}"')
    # Hidden, per shown-or-window day: the area (picked tags' qty / PPA), the STK-PSF numerator,
    # the picked tags' total for each stock average, and the stock value STR divides.
    for d in hid_days:
        if need_area:
            stk_sel.append(f'{total_day("A", d)} AS "__AREA_{key[d]}"')
        if want_str:
            stk_sel.append(f'{total_day("V", d)} AS "__STKV_{key[d]}"')
        if "STK_PSF" in psf:
            stk_sel.append(f'{total_day("AV", d)} AS "__PSF_STK_PSF_{key[d]}"')
        for m in avgs:
            if AVG_MEAS[m][1] == "stock" and m != "AVG_AREA":
                k = "Q" if AVG_MEAS[m][0] == "STOCK_Q" else "V"
                stk_sel.append(f'{total_day(k, d)} AS "__AVG_{m}_{key[d]}"')
    needs_plant = any(base.tag_needs_plant(t, store_only, dc_only, v2r) for t in tags)
    pt_join = (f" LEFT JOIN {base.plant_lookup_sql()} pt ON pt.ST_CD = TRIM(f.ST_CD)"
               if needs_plant else "")
    kpi_scan = base.scan_filter(tags, "f.KPI")
    stk_tpl = (f"SELECT {dim_csv}, f.DT AS \"__DT\", {', '.join(t1)} FROM {stk_tbl} f{joins}"
               f"{pt_join}{sp_join} WHERE {_dtc.RANGE}{kpi_scan}{cond_sql} GROUP BY {dgrp}")
    stk = (f"(SELECT {gdims}, {', '.join(stk_sel)} FROM "
           f"({stage_src(stk_tpl, stk_tbl, stk_where, 'stock')}) g "
           f"GROUP BY {grp})")

    on = " AND ".join(f'EQUAL_NULL(sa."{d}", st."{d}")' for d in dims)
    cols = list(dims)
    proj = [f'COALESCE(sa."{d}", st."{d}") AS "{d}"' for d in dims]
    # Every shown measure column's expression, by name - the projection and the sort both read it.
    expr_of = {}
    # SPACE first (summary_bands' order): the fixture number, the CO density master by MAJ_CAT,
    # and IFERROR(fixture / density, 0).
    space = any(k in meas for k in SPACE_KEYS)
    if space:
        fix, den = space_inputs(req, dims)
        row_expr = space_row_sql(fix, den)
        for k, n, _v in space_cols(meas):
            expr_of[n] = row_expr[k]
        if xl:
            expr_of.update(space_sum_exprs(xl, fix, den, key, wd, in_mtd))
    expr_of.update({win_col(m, w): avg_expr[f"{m}@{w}"]
                    for w in (WINDOWS if wins else ()) for m in wins})
    # FINAL AREA, then GND, after the windows and before the day blocks - summary_bands' order.
    if final:
        row_aa = avg_expr["AVG_AREA@L30D"]
        expr_of[FINAL_COL] = (f"IFF(fa.OK, IFF(NVL(fa.D,0) > 0, "
                              f"ROUND(LEAST(fa.D, fa.FA) * NVL({row_aa},0) / fa.D, 4), 0), NULL)")
    gnd = [m for m in GND_MEAS if m in meas]
    for m in gnd:
        expr_of[f"{MEAS_LABEL[m]} {GND_BAND}"] = (f'{"gg" if GND_MEAS[m][0] == "g" else "gf"}.'
                                                 f'"{MEAS_LABEL[m]} {GND_BAND}"')
    blocks = day_cols(tags, meas, mode)
    sale_set = {MEAS_LABEL[m] for m in raw}
    kpi_of = {MEAS_LABEL[m]: m for m in [*psf, *([STR_MEAS] if want_str else [])]}
    if space_day:
        ppc = f"NVL(DIV0({fix}, {den}), 0)"          # PER-PC-AREA, unrounded

    def space_day_expr(c, d):
        k = key[d]
        sq, sv, gm = (f'NVL(sa."__X{x}_{k}",0)' for x in ("SQ", "SV", "GM"))
        tq, tv = (f'NVL(st."__X{x}_{k}",0)' for x in ("TQ", "TV"))
        return space_day_sql(c, sq, sv, gm, tq, tv, ppc)

    for d in days:
        for c in blocks:
            name = day_col(lab(d), c)
            if space_day and c in SPACE_DAY_COLS:   # the picked ones only (day_cols)
                expr_of[name] = space_day_expr(c, d)
            elif c in kpi_of:
                expr_of[name] = day_kpi(kpi_of[c], d)
            else:
                expr_of[name] = f'{"sa" if c in sale_set else "st"}."{name}"'
    # A view's names hold still from one day to the next: 'D0 SALE-Q', 'TD SALE-PSF'.
    vname = {}
    if view:
        if space:
            vname.update({n: v for _k, n, v in space_cols(meas)})
            vname.update({c: f"{w} {lab}" for _k, lab, cs in xl for w, c in cs})
        vname.update({win_col(m, w): f"{w} {MEAS_LABEL[m]}" for w in (WINDOWS if wins else ())
                      for m in wins})
        vname.update({day_col(lab(d), c): f"{'M' if month else 'D'}{off(d)} {c}"
                      for d in days for c in blocks})
        # FINAL AREA and GND follow the window columns' view rule - period first, 'L30D FINAL-AREA',
        # 'NOW GND-ACTUAL_NEW' - so a view reader meets one naming scheme.
        if final:
            vname[FINAL_COL] = f"L30D {MEAS_LABEL[FINAL_MEAS]}"
        vname.update({f"{MEAS_LABEL[m]} {GND_BAND}": f"{GND_BAND} {MEAS_LABEL[m]}" for m in gnd})
    for name, e in expr_of.items():
        cols.append(vname.get(name, name))
        proj.append(f'{e} AS "{vname.get(name, name)}"')

    joined = f"{sale} sa FULL OUTER JOIN {stk} st ON {on}"
    count_from = joined
    if space:
        joined += space_joins(dims, lambda d: f'COALESCE(sa."{d}", st."{d}")')
    if gnd or final:
        # WHICH store x categories / store x divisions each row covers: every one the sheet's own
        # scans read - the SAME date span (the windows reach back up to 30 days) and the same grain
        # expressions, filters and conditions - so every row on the sheet has its keys, and nothing
        # else does. The division comes off the CATEGORY (one fixed DIV per MAJ_CAT, the map the
        # FINAL AREA floor total uses), so a row's FLR and its floor's total cannot disagree.
        mem_joins = _lookups(need)
        mem_cols = f'{dim_csv}, TRIM(f.ST_CD) AS "__ST", UPPER(TRIM(f.MAJ_CAT)) AS "__MC"'
        mem_raw = (f"SELECT DISTINCT {mem_cols} FROM {base.SALE_TBL} f{mem_joins} "
                   f"WHERE {where}{cond_sql} UNION "
                   f"SELECT DISTINCT {mem_cols} FROM {stk_tbl} f{mem_joins}{pt_join} "
                   f"WHERE {stk_where}{kpi_scan}{cond_sql}")
        cat_div = (f"(SELECT UPPER(TRIM(MAJOR_CATEGORY_DESCRIPTION)) K, "
                   f"MIN(UPPER(TRIM(DIVISION))) DV FROM {base.PROD_TBL} GROUP BY 1)")
        mem = (f'SELECT r.*, cd.DV AS "__DV" FROM ({mem_raw}) r '
               f'LEFT JOIN {cat_div} cd ON cd.K = r."__MC"')
        mdims = ", ".join(f'm."{d}"' for d in dims)
        on_g = lambda al: " AND ".join(f'EQUAL_NULL(COALESCE(sa."{d}", st."{d}"), {al}."{d}")'
                                       for d in dims)
        g_m = [m for m in gnd if GND_MEAS[m][0] == "g"]
        f_m = [m for m in gnd if GND_MEAS[m][0] == "f"]
        if g_m:
            gg = (f"(SELECT {mdims}, "
                  + ", ".join(f'ROUND(SUM(g.{GND_MEAS[m][1]}),4) AS "{MEAS_LABEL[m]} {GND_BAND}"'
                              for m in g_m)
                  + f' FROM (SELECT DISTINCT {mdims}, m."__ST", m."__MC" FROM ({mem}) m) m '
                  f'JOIN {base.gnd_sql()} g ON g.ST_CD = UPPER(m."__ST") AND g.MAJ_CAT = m."__MC" '
                  f"GROUP BY {mdims})")
            joined += f" LEFT JOIN {gg} gg ON {on_g('gg')}"
        if f_m:
            # DISTINCT (row, store, FLOOR) before the SUM: a floor two divisions share counts once.
            fdims = ", ".join(f'x."{d}"' for d in dims)
            gf = (f"(SELECT {fdims}, "
                  + ", ".join(f'ROUND(SUM(x.{GND_MEAS[m][1]}),4) AS "{MEAS_LABEL[m]} {GND_BAND}"'
                              for m in f_m)
                  + f" FROM (SELECT DISTINCT {mdims}, sf.ST_CD AS GST, sf.FL AS GFL, "
                  f"sf.INSTALLED_FIX, sf.FL_AREA "
                  f'FROM (SELECT DISTINCT {mdims}, m."__ST", m."__DV" FROM ({mem}) m) m '
                  f'JOIN {base._div_floor_sql()} df ON df.ST_CD = UPPER(m."__ST") '
                  f'AND df.FL_DIV = m."__DV" '
                  f"JOIN {base._store_floor_sql()} sf ON sf.ST_CD = df.ST_CD AND sf.FL = df.FL) x "
                  f"GROUP BY {fdims})")
            joined += f" LEFT JOIN {gf} gf ON {on_g('gf')}"
        if final:
            # THE ROW'S store, FLR and floor-set area - OK only when it has exactly one of each.
            rk = (f"(SELECT {mdims}, MAX(m.\"__ST\") AS RST, MAX(fl.FLR) AS RFLR, "
                  f"MAX(flf.FL_AREA) AS FA, COUNT(DISTINCT m.\"__ST\") = 1 "
                  f"AND COUNT(DISTINCT fl.FLR) = 1 AS OK "
                  f'FROM (SELECT DISTINCT {mdims}, m."__ST", m."__DV" FROM ({mem}) m) m '
                  f'LEFT JOIN {base.flr_sql()} fl ON fl.ST_CD = UPPER(m."__ST") AND fl.FL_DIV = m."__DV" '
                  f'LEFT JOIN {base.flf_sql()} flf ON flf.ST_CD = UPPER(m."__ST") '
                  f'AND flf.FL_DIV = m."__DV" GROUP BY {mdims})')
            # D, THE WHOLE FLOOR: AVG-AREA L30D per store x MAJ_CAT, the page's rule, unfiltered
            # but for a store pick (which only skips other stores' floors).
            lo30 = dq(window_days(b)["L30D"][-1])
            st_pick = base._store_pred(req.filters, "TRIM(f.ST_CD)")
            a_join = _area_join()
            k_area = " + ".join(f"NVL({tag_sql(t, 'STOCK_Q * sp.PPC')},0)" for t in tags)
            day_s = (f"SELECT f.DT, TRIM(f.ST_CD) ST, UPPER(TRIM(f.MAJ_CAT)) MC, "
                     f"SUM(f.SALE_Q * sp.PPC) A FROM {base.SALE_TBL} f{a_join} "
                     f"WHERE f.DT BETWEEN {lo30} AND {dq(b)}{st_pick} GROUP BY 1, 2, 3")
            day_k = (f"SELECT f.DT, TRIM(f.ST_CD) ST, UPPER(TRIM(f.MAJ_CAT)) MC, {k_area} A "
                     f"FROM {base.STOCK_TBL} f{pt_join}{a_join} "
                     f"WHERE f.DT BETWEEN {lo30} AND {dq(b)}{kpi_scan}{st_pick} GROUP BY 1, 2, 3")
            daily = (f"SELECT COALESCE(s.ST, k.ST) ST, COALESCE(s.MC, k.MC) MC, "
                     f"IFF(COALESCE(k.A, s.A) IS NULL, NULL, NVL(k.A,0) + NVL(s.A,0)) A "
                     f"FROM ({day_s}) s FULL OUTER JOIN ({day_k}) k "
                     f"ON k.DT = s.DT AND k.ST = s.ST AND k.MC = s.MC")
            dem = (f"(SELECT a.ST, fl.FLR, SUM(a.AA) AS D FROM "
                   f"(SELECT ST, MC, SUM(IFF(A > 0, A, 0)) / NULLIF(COUNT_IF(A > 0), 0) AA "
                   f"FROM ({daily}) GROUP BY 1, 2) a "
                   f"JOIN {cat_div} cd ON cd.K = a.MC "
                   f"JOIN {base.flr_sql()} fl ON fl.ST_CD = UPPER(a.ST) AND fl.FL_DIV = cd.DV "
                   f"GROUP BY 1, 2)")
            fa = (f"(SELECT r.*, dm.D FROM {rk} r LEFT JOIN {dem} dm "
                  f"ON dm.ST = r.RST AND dm.FLR = r.RFLR)")
            joined += f" LEFT JOIN {fa} fa ON {on_g('fa')}"
    if mc_where:
        joined += " WHERE " + " AND ".join(mc_where)
        count_from += " WHERE " + " AND ".join(mc_where)
    sc = str(req.sort_col or "")
    direction = "DESC" if str(req.sort_dir or "").lower() == "desc" else "ASC"
    dim_order = ", ".join(f'COALESCE(sa."{d}", st."{d}")' for d in dims)
    if sc in expr_of:
        # NULLS LAST: most cells on this sheet are blank (a line sells on a few of its thirty
        # days), and Snowflake sorts DESC nulls-first - so "biggest day first" would open on a page
        # of dashes and read as an empty report.
        order = f'{expr_of[sc]} {direction} NULLS LAST, {dim_order}'
    elif sc in dims:
        order = f'COALESCE(sa."{sc}", st."{sc}") {direction} NULLS LAST, {dim_order}'
    else:
        order = dim_order
    split = [str(c) for c in (getattr(req, "split_by", None) or [])]
    if split:
        missing = [c for c in split if c not in dims]
        if missing:
            raise HTTPException(400, f"cannot split on {', '.join(missing)} - not a grouped column "
                                     f"of this sheet")
        order = ", ".join(_split_key_sql(c) for c in split) + ", " + order

    if view:
        # D0 = the latest loaded stock day, read at query time - /params' own rule ('latest').
        sql = (f"WITH __ANCHOR AS (SELECT MAX(DT) AS D FROM {base.STOCK_TBL} "
               f"WHERE KPI IN ('0001','0006') AND DT >= DATEADD(day, -60, CURRENT_DATE())) "
               f"SELECT {', '.join(proj)} FROM {joined}")
        return sql, None, cols, [lab(d) for d in days], dims, tags, meas
    sql = f"SELECT {', '.join(proj)} FROM {joined} ORDER BY {order}"
    # Counted WITHOUT the GND joins: they are LEFT JOINs on unique keys, so they cannot change it.
    count_sql = f"SELECT COUNT(*) FROM {count_from}"
    # Days come back as the column names spell them - 'YYYY-MM' in Month mode - since the grid and
    # both exports split each column on its first space and match the part before it to these.
    return sql, count_sql, cols, [lab(d) for d in days], dims, tags, meas


# ── SILVER.VW_DT_<SLUG>: a saved report as a view ────────────────────────────────────────────
# The day columns are offsets (D0 = latest loaded day), so the column list holds still and a
# reader (Power BI, Excel, SQL) survives tomorrow's load. Only SQL is stored; a read costs what an
# export of the same report costs. The space plan is the one table name a view cannot resolve at
# read time, so the body pins the current plan and republish_views_if_plan_changed() rewrites
# every view when a newer plan lands.
VIEW_SCHEMA = "V2RETAIL.SILVER"
VIEW_NOMINAL_TO = "2026-01-31"           # any 31st: every offset and a 31-day MTD exist


def view_name(slug):
    return f"{VIEW_SCHEMA}.VW_DT_{re.sub(r'[^A-Z0-9]+', '_', str(slug).upper()).strip('_')}"


def view_body(defn):
    """The CREATE VIEW body for a saved report's definition (sf_day_trend_report's shape)."""
    to = datetime.fromisoformat(VIEW_NOMINAL_TO).date()
    period = "month" if str(defn.get("period") or "day").lower() == "month" else "day"
    if period == "month":
        # M0 = the latest loaded day's month (month-to-date), M1 the month before ...
        k = max(1, min(int(defn.get("months") or DEFAULT_MONTHS), MAX_MONTHS + 1))
        lo = to.replace(day=1)
        for _ in range(k - 1):
            lo = (lo - timedelta(days=1)).replace(day=1)
        frm = lo.isoformat()
    else:
        n = max(1, min(int(defn.get("days") or DEFAULT_DAYS), MAX_DAYS - 1))
        frm = (to - timedelta(days=n)).isoformat()      # last N days = To - N (see DEFAULT_DAYS)
    req = TrendReq(period=period, from_date=frm, to_date=VIEW_NOMINAL_TO, layout=defn.get("layout"),
                   group_by=defn.get("group_by"), stock_tags=defn.get("stock_tags"),
                   measures=defn.get("measures"), filters=defn.get("filters") or None,
                   v2r_plants=defn.get("v2r_plants") or None,
                   store_only=bool(defn.get("store_only")),
                   stock_total=defn.get("stock_total") or "add",
                   avg_fixture=defn.get("avg_fixture"),
                   dim_conds=defn.get("dim_filters") or None,
                   meas_conds=defn.get("col_filters") or None)
    from . import sf_day_trend_vertical as vert
    if vert.is_vertical(req):
        return vert.build(req, view=True)[0]
    return _build(req, view=True)[0]


def publish_view(cur, slug, defn):
    """CREATE OR REPLACE the report's view. Returns its name; raises on a Snowflake error."""
    name = view_name(slug)
    cur.execute(f"CREATE OR REPLACE VIEW {name} COPY GRANTS AS {view_body(defn)}")
    return name


def drop_view(cur, slug):
    cur.execute(f"DROP VIEW IF EXISTS {view_name(slug)}")


# ── MONTH-WISE STOCK: BRONZE.MONTH_WISE_ST_VAR_STOCK (db-scripts/525) ───────────────────────
# Month mode's stock side. The day-wise fact starts 21-Aug-2026 and is ~800M rows a month, so 18
# months of it is not a table anyone can keep; this one is a row per month x store x article x KPI,
# the month's daily readings ALREADY SUMMED (the user's rule: a month is its days added up).
# ET tags come from ET_STOCK_DATA with the day-wise loader's own product key, so a month equals the
# day-wise ET rows summed; the other families come from the day-wise fact itself, since their SAP
# sources keep ~2 days and the fact is the only history they have.
MONTH_STOCK_TBL = "V2RETAIL.BRONZE.MONTH_WISE_ST_VAR_STOCK"
MONTH_STOCK_DDL = f"""
CREATE TABLE IF NOT EXISTS {MONTH_STOCK_TBL} (
    DT DATE, ST_CD VARCHAR(20), ARTICLE_NUMBER NUMBER(38,0), GEN_ART_NUMBER NUMBER(38,0),
    GEN_ART_DESC VARCHAR(100), COLOR VARCHAR(35), SIZE_1 VARCHAR(35), MAJ_CAT VARCHAR(100),
    SEG VARCHAR(10), KPI VARCHAR(50), SRC VARCHAR(50), STOCK_V NUMBER(38,4),
    STOCK_Q NUMBER(38,4), DAYS NUMBER(5,0), LOG_DATE TIMESTAMP_NTZ(9))"""

_MONTH_ET_SQL = """
INSERT INTO {tbl}
    (DT, ST_CD, ARTICLE_NUMBER, GEN_ART_NUMBER, GEN_ART_DESC, COLOR, SIZE_1, MAJ_CAT, SEG,
     KPI, SRC, STOCK_V, STOCK_Q, DAYS, LOG_DATE)
WITH p AS (
    SELECT LTRIM(v.ARTICLE_NUMBER,'0')                      mat_key,
           TRY_TO_NUMBER(v.ARTICLE_NUMBER)                  ARTICLE_NUMBER,
           TRY_TO_NUMBER(v.GEN_ARTICLE_NUMBER)              GEN_ART_NUMBER,
           NVL(NULLIF(TRIM(v.ARTICLE_DESCRIPTION),''),
               NULLIF(TRIM(v.GEN_ARTICLE_DESC),''))         GEN_ART_DESC,
           NVL(NULLIF(TRIM(v.COLOR),''),'NA')               COL,
           NVL(NULLIF(TRIM(v.SIZE1),''),'NA')               SZ,
           TRIM(v.MAJOR_CATEGORY_DESCRIPTION)               MAJ_CAT,
           TRIM(v.SEGMENT)                                  SEG
    FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER v
    WHERE TRY_TO_NUMBER(v.ARTICLE_NUMBER) IS NOT NULL
      AND TRY_TO_NUMBER(v.GEN_ARTICLE_NUMBER) IS NOT NULL
      AND TRIM(NVL(v.MAJOR_CATEGORY_DESCRIPTION,'')) <> ''
    QUALIFY ROW_NUMBER() OVER (PARTITION BY LTRIM(v.ARTICLE_NUMBER,'0')
                               ORDER BY v.ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)
SELECT {m0}::DATE, s.WERKS, p.ARTICLE_NUMBER, p.GEN_ART_NUMBER, p.GEN_ART_DESC,
       p.COL, p.SZ, p.MAJ_CAT, p.SEG,
       TRIM(s.LGORT), 'ET_STOCK_DATA',
       ROUND(SUM(s.LABST_DMBTR),4), ROUND(SUM(s.LABST),4),
       COUNT(DISTINCT s.STOCK_DATE::DATE), CURRENT_TIMESTAMP()
FROM V2RETAIL.BRONZE.ET_STOCK_DATA s
JOIN p ON LTRIM(s.MATNR,'0') = p.mat_key
WHERE s.STOCK_DATE >= {m0}::DATE AND s.STOCK_DATE < DATEADD(day, 1, {m1}::DATE)
  AND NVL(TRIM(s.LGORT),'') <> ''
GROUP BY s.WERKS, p.ARTICLE_NUMBER, p.GEN_ART_NUMBER, p.GEN_ART_DESC, p.COL, p.SZ, p.MAJ_CAT,
         p.SEG, TRIM(s.LGORT)
"""

_MONTH_OTHER_SQL = """
INSERT INTO {tbl}
    (DT, ST_CD, ARTICLE_NUMBER, GEN_ART_NUMBER, GEN_ART_DESC, COLOR, SIZE_1, MAJ_CAT, SEG,
     KPI, SRC, STOCK_V, STOCK_Q, DAYS, LOG_DATE)
SELECT {m0}::DATE, f.ST_CD, f.ARTICLE_NUMBER, ANY_VALUE(f.GEN_ART_NUMBER), ANY_VALUE(f.GEN_ART_DESC),
       ANY_VALUE(f.COLOR), ANY_VALUE(f.SIZE_1), ANY_VALUE(f.MAJ_CAT), ANY_VALUE(f.SEG),
       f.KPI, ANY_VALUE(f.SRC), ROUND(SUM(f.STOCK_V),4), ROUND(SUM(f.STOCK_Q),4),
       COUNT(DISTINCT f.DT), CURRENT_TIMESTAMP()
FROM {day_tbl} f
WHERE f.DT BETWEEN {m0}::DATE AND {m1}::DATE AND f.SRC <> 'ET_STOCK_DATA'
GROUP BY f.ST_CD, f.ARTICLE_NUMBER, f.KPI
"""

MAX_MONTHS = 18                 # the user's reach: the current month and 18 before it
DEFAULT_MONTHS = 3


class MonthLoadReq(BaseModel):
    # Either a range of months ('2025-05' .. '2026-10'), or `months_back` = the current month and
    # that many before it (the scheduler's shape: 1 = this month and last).
    from_month: Optional[str] = None
    to_month: Optional[str] = None
    months_back: Optional[int] = None
    triggered_by: Optional[str] = "manual"


def _month_starts(from_month, to_month):
    """['2026-10-01', '2026-09-01', ...] newest first, validated and capped."""
    def first(s):
        s = str(s or "").strip()[:7]
        try:
            return datetime.strptime(s, "%Y-%m").date()
        except ValueError:
            raise HTTPException(400, f"month must be YYYY-MM (got '{s}')")
    a, b = first(from_month), first(to_month)
    if a > b:
        a, b = b, a
    out, m = [], b
    while m >= a:
        out.append(m.isoformat())
        m = (m - timedelta(days=1)).replace(day=1)
    if len(out) > MAX_MONTHS + 1:
        raise HTTPException(400, f"{len(out)} months requested - at most {MAX_MONTHS + 1} "
                                 f"(the current month and {MAX_MONTHS} before it)")
    return out


def _month_end(m0):
    d = datetime.fromisoformat(m0).date()
    nxt = (d.replace(day=28) + timedelta(days=4)).replace(day=1)
    return min(nxt - timedelta(days=1), datetime.now().date()).isoformat()


@router.post("/month-load")
def month_stock_load(req: MonthLoadReq):
    """Rebuild BRONZE.MONTH_WISE_ST_VAR_STOCK for the picked months: per month, DELETE its rows and
    re-insert both blocks in ONE transaction, so a reader never sees a half-loaded month. Safe to
    re-run. The daily 06:00 schedule sends months_back=1 - this month (month-to-date) and last
    month, which catches an ET file that landed late on the 1st."""
    import time
    from .. import mis_run_log
    if req.months_back is not None:
        n = max(0, min(int(req.months_back), MAX_MONTHS))
        today = datetime.now().date().replace(day=1)
        lo = today
        for _ in range(n):
            lo = (lo - timedelta(days=1)).replace(day=1)
        months = _month_starts(lo.isoformat(), today.isoformat())
    else:
        if not req.from_month or not req.to_month:
            raise HTTPException(400, "send from_month + to_month, or months_back")
        months = _month_starts(req.from_month, req.to_month)
    trig = (req.triggered_by or "manual").strip().lower()
    if trig not in ("manual", "scheduled", "monitor"):
        trig = "manual"
    run_group = mis_run_log.new_id()
    done = []
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(MONTH_STOCK_DDL)
        for m0 in months:
            m1 = _month_end(m0)
            run_id = mis_run_log.start(run_group=run_group, kind="stock_mon", from_dt=m0, to_dt=m1,
                                       stores=[], triggered_by=trig)
            t0 = time.time()
            try:
                cur.execute("BEGIN")
                cur.execute(f"DELETE FROM {MONTH_STOCK_TBL} WHERE DT = {base._q(m0)}::DATE")
                deleted = int((cur.fetchone() or [0])[0] or 0)
                cur.execute(_MONTH_ET_SQL.format(tbl=MONTH_STOCK_TBL, m0=base._q(m0), m1=base._q(m1)))
                n_et = int((cur.fetchone() or [0])[0] or 0)
                cur.execute(_MONTH_OTHER_SQL.format(tbl=MONTH_STOCK_TBL, day_tbl=base.STOCK_TBL,
                                                    m0=base._q(m0), m1=base._q(m1)))
                n_ot = int((cur.fetchone() or [0])[0] or 0)
                cur.execute("COMMIT")
            except Exception as e:
                try:
                    cur.execute("ROLLBACK")
                except Exception:
                    pass
                mis_run_log.finish(run_id, status="FAILED", error=e,
                                   started_ms=(time.time() - t0) * 1000)
                raise HTTPException(500, f"month stock load failed on {m0[:7]}: {e}")
            secs = round(time.time() - t0, 1)
            # "N deleted, M ... inserted" is the shape mis_run_log.parse_counts reads.
            msg = (f"month-wise STOCK {m0[:7]}: {deleted} deleted, {n_et + n_ot} inserted "
                   f"(ET {n_et}, other {n_ot})")
            mis_run_log.finish(run_id, status="SUCCESS", proc_msg=msg, started_ms=secs * 1000)
            logger.info("[sf-day-trend] %s in %ss", msg, secs)
            done.append({"month": m0[:7], "to": m1, "deleted": deleted, "et": n_et,
                         "other": n_ot, "secs": secs})
    finally:
        conn.close()
        # The cached /params and /values answers describe what was loaded: drop them too.
        from ..ttl_cache import CACHE
        CACHE.invalidate("sf-day-trend/")
    _MONTH_COV["at"] = 0.0
    return {"status": "OK", "months": done}


# Per-month coverage for the page's chips: the most days any row summed, and how many stores
# reported 0001 / 0006. Cached because it reads the whole table.
_MONTH_COV = {"at": 0.0, "data": None}


def _month_coverage(cur):
    import time
    if _MONTH_COV["data"] is not None and time.time() - _MONTH_COV["at"] < 600:
        return _MONTH_COV["data"]
    try:
        cur.execute(f"""
            SELECT TO_CHAR(DT,'YYYY-MM'), MAX(DAYS), COUNT(DISTINCT ST_CD)
              FROM {MONTH_STOCK_TBL} WHERE KPI IN ('0001','0006')
             GROUP BY 1 ORDER BY 1 DESC""")
        data = [{"month": r[0], "days": int(r[1] or 0), "stores": int(r[2] or 0)}
                for r in cur.fetchall()]
    except Exception as e:                      # table not created yet = nothing loaded
        logger.info("[sf-day-trend] month coverage unavailable: %s", e)
        data = []
    _MONTH_COV.update(at=time.time(), data=data)
    return data


@router.get("/params")
def trend_params(refresh: int = 0):
    """Cached (app/ttl_cache.py, AKS_META_CACHE_TTL_S): the page asks for this on every open.
    refresh=1 bypasses the cache and stores the fresh answer. See _trend_params_body."""
    from ..ttl_cache import CACHE, META_TTL_S, make_key
    return CACHE.get_or_compute(make_key("sf-day-trend/params"), _trend_params_body, META_TTL_S,
                                refresh=bool(refresh), cacheable=_params_complete)


def _params_complete(out):
    """Not cached when a sub-read fell back to an empty list (it logs and carries on), so a
    transient failure is retried on the next open rather than served for the whole TTL."""
    return bool(out.get("stockDays")) and bool(out.get("v2rPlants")) and bool(out.get("monthCoverage"))


def _trend_params_body():
    """What is loaded, and how thin each day is.

    THE PER-DAY STORE COUNT IS THE POINT, not decoration. A day column can be blank because the
    store held nothing or because the extract did not run, and only this tells the two apart - so
    the page prints it above the grid rather than leaving a reader to infer it."""
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(f"""
            SELECT DT::VARCHAR, COUNT(DISTINCT ST_CD)
              FROM {base.STOCK_TBL}
             WHERE DT >= DATEADD(day, -60, CURRENT_DATE()) AND KPI IN ('0001','0006')
             GROUP BY 1 ORDER BY 1 DESC""")
        stock_days = [{"day": r[0], "stores": int(r[1] or 0)} for r in cur.fetchall()]
        cur.execute(f"""
            SELECT DT::VARCHAR, COUNT(DISTINCT ST_CD)
              FROM {base.SALE_TBL}
             WHERE DT >= DATEADD(day, -60, CURRENT_DATE())
             GROUP BY 1 ORDER BY 1 DESC""")
        sale_days = [{"day": r[0], "stores": int(r[1] or 0)} for r in cur.fetchall()]

        cur.execute(f"SELECT DISTINCT TRIM(ST_CD) FROM {base.STOCK_TBL} "
                    f"WHERE DT >= DATEADD(day, -30, CURRENT_DATE()) ORDER BY 1")
        stores = [r[0] for r in cur.fetchall()]
        cur.execute(f"SELECT DISTINCT TRIM(MAJ_CAT) FROM {base.STOCK_TBL} "
                    f"WHERE DT >= DATEADD(day, -30, CURRENT_DATE()) "
                    f"AND NVL(TRIM(MAJ_CAT),'') <> '' ORDER BY 1")
        maj_cats = [r[0] for r in cur.fetchall()]
        cur.execute(f"SELECT DISTINCT TRIM(SEG) FROM {base.STOCK_TBL} "
                    f"WHERE DT >= DATEADD(day, -30, CURRENT_DATE()) "
                    f"AND NVL(TRIM(SEG),'') <> '' ORDER BY 1")
        segs = [r[0] for r in cur.fetchall()]
        month_cov = _month_coverage(cur)
    finally:
        conn.close()

    latest = stock_days[0]["day"] if stock_days else None
    lo = None
    if latest:
        lo = (datetime.fromisoformat(latest).date() - timedelta(days=DEFAULT_DAYS)).isoformat()
    return {"stockDays": stock_days, "saleDays": sale_days,
            "latest": latest, "defaultFrom": lo, "defaultTo": latest,
            "stores": stores, "majCats": maj_cats, "segs": segs,
            # THE PICKER VOCABULARIES, grouped exactly as the panels draw them. Published rather
            # than hard-coded on the page for the reason every other list here is: a dimension
            # added to the master shows up in the picker without a frontend change, and the two
            # cannot disagree about what a dimension is called.
            "dims": [{"label": g, "cols": cols} for g, cols in DIM_GROUPS],
            "allDims": ALL_DIMS, "defaultDims": DEFAULT_DIMS,
            "articleDims": sorted(ARTICLE_DIMS),
            "measures": [m for m in SALE_MEASURES
                         if m not in (SPACE_MEAS, SPACE_DAY_MEAS) and m not in SPACE_KEYS], "measureLabels": MEAS_LABEL,
            "defaultMeasures": DEFAULT_MEASURES,
            # The SAME stock-tag catalogue the variant grid offers, composites, rule tags and
            # picks included - so TOTAL_STORE_STOCK or MSA can be a column here too.
            "stockTags": (list(base.STOCK_TAGS) + list(base.COMPOSITE_TAGS)
                          + list(base.RULE_TAGS) + list(base.PICK_TAGS)),
            "defaultStockTags": DEFAULT_STK_TAGS,
            # The plants under V2R, each with what the master types it - so this page can offer
            # the same "which plants count" pick the report builder does, from the same list.
            "v2rPlants": base.v2r_plants_catalogue(),
            "dayCols": day_cols(DEFAULT_STK_TAGS, DEFAULT_MEASURES), "keyCols": KEY_COLS,
            "maxDays": MAX_DAYS, "defaultDays": DEFAULT_DAYS, "maxRows": MAX_ROWS,
            # MONTH MODE: how far back it reaches, which measures a month block carries, and per
            # month how many days of stock were summed - before Apr-2026 that is ONE month-end
            # reading, which the page has to say beside the numbers.
            "maxMonths": MAX_MONTHS, "defaultMonths": DEFAULT_MONTHS,
            "monthMeasures": list(RAW_LABEL) + list(GND_MEAS),
            # What the vertical layout (a row per date) can show: sf_day_trend_vertical.MEASURES.
            "verticalMeasures": list(RAW_LABEL) + SPACE_ROW_KEYS + SPACE_DAY_KEYS,
            "monthCoverage": month_cov,
            "spaceMeasure": SPACE_MEAS, "spaceDayMeasure": SPACE_DAY_MEAS,
            "spaceDayCols": SPACE_DAY_COLS, "defaultAvgFixture": DEFAULT_AVG_FIXTURE,
            # One pick per SPACE column: once per row, and per day.
            "spaceRowKeys": SPACE_ROW_KEYS, "spaceDayKeys": SPACE_DAY_KEYS,
            "spaceSumKeys": SPACE_SUM_KEYS}


@router.post("/result")
def trend_result(req: TrendReq):
    page = max(1, int(req.page or 1))
    limit = max(1, min(int(req.limit or 200), MAX_LIMIT))
    from . import sf_day_trend_mrst as mrst
    if mrst.is_mrst(req):
        return _mrst_result(req, page, limit)
    from . import sf_day_trend_vertical as vert
    if vert.is_vertical(req):
        return vert.result(req, page, limit)
    sql, count_sql, cols, days, dims, tags, meas = _build(req)
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(count_sql)
        total = int(cur.fetchone()[0] or 0)
        # THE CAP IS CHECKED BEFORE THE PAGE IS READ, so a grain nobody meant to ask for costs one
        # aggregate rather than a page of a million-row sort. The number is in the message because
        # "too many rows" without it leaves the reader guessing what to narrow.
        if total > MAX_ROWS:
            raise HTTPException(
                400, f"{total:,} rows at this grain - the page caps at {MAX_ROWS:,}. Narrow the "
                     f"filters, or group by something above the article.")
        cur.execute(f"{sql} LIMIT {limit} OFFSET {(page - 1) * limit}")
        names = [c[0] for c in cur.description]
        rows = [[base._fmt_str(v) for v in r] for r in cur.fetchall()]
    finally:
        conn.close()
    return {"columns": names, "rows": rows, "total": total, "page": page, "limit": limit,
            "days": days, "dims": dims, "stockTags": tags, "measures": meas,
            "dayCols": day_cols(tags, meas, _stock_total_mode(req)), "keyCols": dims,
            # The range averages, between the grain and the first day block.
            "summaryCols": summary_cols(meas, days[0]),
            "summaryBands": [{"label": l, "cols": cs, "span": s}
                             for l, cs, s in summary_bands(meas, days[0])],
            "stockTotal": _stock_total_mode(req), "stockTotalCol": STK_TOTAL,
            # The families behind the total, so the page can warn when a pick is not addable -
            # 0001 + 0006 are two disjoint ET locations; 0001 + LQ_V01 counts the same stock twice.
            "tagFamilies": {t: base.tag_family(t) for t in tags}}


def _mrst_result(req, page, limit):
    """/result for the MRST PSF layout - see sf_day_trend_mrst."""
    from . import sf_day_trend_mrst as mrst
    if _is_month(req):
        raise HTTPException(400, "The MRST PSF layout is day-wise - pick Day.")
    sql, count_sql, layout, str_cols, days, tags = mrst.build(req)
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(count_sql)
        total = int(cur.fetchone()[0] or 0)
        if total > MAX_ROWS:
            raise HTTPException(
                400, f"{total:,} rows at store x article - the page caps at {MAX_ROWS:,}. Narrow "
                     f"the filters.")
        cur.execute(f"{sql} LIMIT {limit} OFFSET {(page - 1) * limit}")
        names = [c[0] for c in cur.description]
        rows = [[base._fmt_str(v) for v in r] for r in cur.fetchall()]
    finally:
        conn.close()
    return {"layout": mrst.LAYOUT, "columns": names, "rows": rows, "total": total, "page": page,
            "limit": limit, "days": days, "dims": mrst.INFO, "keyCols": mrst.INFO,
            "bands": layout[1:], "strCols": sorted(str_cols), "stockTags": tags,
            "asOf": days[-1],
            "condCols": [{"id": i, "label": l} for i, l in mrst.cond_ids(layout)],
            "tagFamilies": {t: base.tag_family(t) for t in tags}}


def _value_src(a, b, month):
    """(stock table, WHERE) a filter panel / folder dump reads its values from. Month mode reads the
    monthly table, since the day-wise fact holds only the last few weeks."""
    if month:
        return (MONTH_STOCK_TBL,
                f"f.DT BETWEEN DATE_TRUNC('MONTH', {base._q(a)}::DATE) AND {base._q(b)}::DATE")
    return base.STOCK_TBL, f"f.DT BETWEEN {base._q(a)}::DATE AND {base._q(b)}::DATE"


def _combos(a, b, cols, filters, dim_conds=None, month=False, grain=None):
    """The distinct COMBINATIONS of the split columns that actually occur, with a row count each.

    A folder dump asks this before it writes anything, so it plans one file per combination that
    EXISTS rather than crossing every value of every level - two levels crossed blindly order
    hundreds of files that are nearly all empty. The count rides along in the same GROUP BY so a
    caller can refuse a slice it cannot deliver whole, instead of discovering it file by file.

    THE STOCK FACT, like the single-dimension list above: it is the wider of the two, so a
    combination that exists only on unsold stock still gets its file."""
    for c in cols:
        if c not in ALL_DIMS:
            raise HTTPException(400, f"cannot split on '{c}' - it is not a dimension here")
    need = {"sm": False, "pm": False}
    conds = _filter_sql(filters, need) + _dim_cond_sql(dim_conds, need)
    exprs = []
    for c in cols:
        e, sm, pm = _dim_expr(c)
        need["sm"] = need["sm"] or sm
        need["pm"] = need["pm"] or pm
        exprs.append(f"NVL(NULLIF(TRIM({e}::VARCHAR),''),'(blank)')")
    # THE COUNT, AT THE SHEET'S GRAIN when the caller gives it (`grain`, the export's group_by):
    # the sheet has ONE row per grain tuple - the days are columns - so the rows a value becomes
    # is COUNT(DISTINCT grain), not COUNT(*) of fact lines. COUNT(*) is store x article x day:
    # 61M for SEG=GM against a sheet of a few hundred thousand rows, which made a packed dump
    # (Dump Scheduler "Pack values into Excel-size files") write every value alone.
    count_sql = "COUNT(*)"
    if grain is not None:
        gexprs = []
        for g in _dims(grain):
            e, sm, pm = _dim_expr(g)
            need["sm"] = need["sm"] or sm
            need["pm"] = need["pm"] or pm
            gexprs.append(f"NVL(TRIM({e}::VARCHAR),'')")
        count_sql = f"COUNT(DISTINCT {', '.join(gexprs)})"
    tbl, where = _value_src(a, b, month)
    cond_sql = (" AND " + " AND ".join(conds)) if conds else ""
    order = ", ".join(str(i + 1) for i in range(len(cols)))
    sql = (f"SELECT {', '.join(exprs)}, {count_sql} FROM {tbl} f{_lookups(need)} "
           f"WHERE {where}{cond_sql} GROUP BY {order} ORDER BY {order}")
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(sql)
        rows = cur.fetchall()
    finally:
        conn.close()
    return {"columns": cols,
            "combos": [[base._fmt_str(v) for v in r[:-1]] for r in rows],
            "counts": [int(r[-1] or 0) for r in rows]}


@router.post("/values")
def trend_values(req: ValuesReq, refresh: int = 0):
    """Cached on the WHOLE request body (app/ttl_cache.py, AKS_VALUES_CACHE_TTL_S); refresh=1
    bypasses. See _trend_values_body."""
    from ..ttl_cache import CACHE, VALUES_TTL_S, make_key
    return CACHE.get_or_compute(make_key("sf-day-trend/values", req), lambda: _trend_values_body(req),
                                VALUES_TTL_S, refresh=bool(refresh))


def _trend_values_body(req: ValuesReq):
    """The values a filter panel offers for one dimension, within the range and the OTHER filters.

    NARROWED BY THE FILTERS ALREADY SET, minus this dimension's own - which is what makes the
    panels usable in sequence: pick a division and the category list is that division's categories,
    not all 2,901. Excluding its own filter is what lets you widen a choice you have already made
    without clearing it first."""
    month = _is_month(req)
    a, b, _days_ = _span(req)
    cols = [str(c).strip().upper() for c in (req.columns or []) if str(c).strip()]
    if cols:
        return _combos(a, b, cols, req.filters, req.dim_conds, month, grain=req.group_by)
    d = str(req.dim or "").strip().upper()
    if d not in ALL_DIMS:
        raise HTTPException(400, f"unknown dimension '{d}'")
    others = {k: v for k, v in (req.filters or {}).items() if str(k).strip().upper() != d}
    need = {"sm": False, "pm": False}
    conds = _filter_sql(others, need)
    expr, sm, pm = _dim_expr(d)
    need["sm"] = need["sm"] or sm
    need["pm"] = need["pm"] or pm
    s = str(req.search or "").strip()
    if s:
        conds.append(f"UPPER({expr}::VARCHAR) LIKE UPPER({base._q('%' + s + '%')})")
    tbl, where = _value_src(a, b, month)
    cond_sql = (" AND " + " AND ".join(conds)) if conds else ""
    # THE STOCK FACT, not the sale one: it is the wider of the two (every line held, not only the
    # lines that sold), so a value that exists only on unsold stock still reaches the picker.
    sql = (f"SELECT DISTINCT NVL(NULLIF(TRIM({expr}::VARCHAR),''),'(blank)') V "
           f"FROM {tbl} f{_lookups(need)} WHERE {where}{cond_sql} "
           f"ORDER BY 1 LIMIT {MAX_VALUES + 1}")
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(sql)
        vals = [r[0] for r in cur.fetchall()]
    finally:
        conn.close()
    return {"dim": d, "values": vals[:MAX_VALUES], "truncated": len(vals) > MAX_VALUES,
            "cap": MAX_VALUES}


def _fmt_day(d):
    """'2026-09-16' -> '16-Sep-26', the spelling the workbook's date band uses; a Month-mode
    period '2026-09' -> 'Sep-26'."""
    if len(d) == 7:
        return datetime.strptime(d, "%Y-%m").strftime("%b-%y")
    return datetime.fromisoformat(d).strftime("%d-%b-%y")


def _strip_order(sql):
    """_build's sheet SQL without its closing ORDER BY (the last one - inner ones sit in OVER())."""
    return sql.rsplit(" ORDER BY ", 1)[0]


def _snapshot_read(req, cur):
    """DUMP SCHEDULER ONLY (req.use_snapshot): (sql, count_sql) reading the shared snapshot, or None
    to run live exactly as before.

    ONE BUILD, MANY FILES. The -TR dumps of one grain differ only in a filter on a column of that
    grain (ST-MJ-MRP-KIDS / LADIES / MENS / GM-TR = DIV), and a split or packed dump exports the same
    sheet once per value. A filter on a GROUPED column drops whole rows and nothing else - every row
    is one grain tuple, aggregated on its own - so the sheet built WITHOUT those filters and then
    cut by them is row for row the sheet built with them. That unfiltered sheet is stored once
    (routes/mis_snapshot.py: named by its SQL, the IST day and the facts' LAST_ALTERED) and every
    export of every sibling reads its slice, in the same order /export would write it.

    Filters on columns outside the grain, conditions, search and a sort stay in the build (or run
    live), because they act before the aggregation. The snapshot itself is filled through the
    stored day-wise stage (routes/dt_cache.py) when that can vouch for its days."""
    from . import mis_snapshot as S
    if not getattr(req, "use_snapshot", None) or not S.ENABLED or req.sort_col or req.search             or _is_month(req):
        return None
    try:
        dims = _dims(req.group_by)
        lift, rest = {}, {}
        for d, vals in (req.filters or {}).items():
            (lift if str(d).strip().upper() in dims else rest)[d] = vals
        base_req = req.model_copy(update={"filters": rest or None, "sort_col": None,
                                          "split_by": None, "use_snapshot": None})
        key_sql = _strip_order(_build(base_req)[0])

        def fill():
            return _strip_order(_build(base_req, stage1=lambda tpl, fact, a, b, lb: _dtc.ensure(
                cur, tpl, fact, a, b, pm_sql=_pm_sql(), prod_tbl=base.PROD_TBL,
                label=f"day-trend {lb}"))[0])

        snap = S.ensure(cur, key_sql, label="day-trend", build_sql=fill)
    except HTTPException:
        return None     # e.g. the article-grain scope rule once the filters are lifted
    except Exception as e:  # noqa: BLE001 - the live export is always there
        logger.warning("[sf-day-trend] snapshot unavailable (%s) - exporting live", e)
        return None
    conds = []
    for d, vals in lift.items():
        clean = [str(v) for v in (vals or []) if str(v).strip() != ""]
        if not clean:
            continue
        col = f'"{str(d).strip().upper()}"'
        lits = [v for v in clean if v != "(blank)"]
        parts = []
        if lits:   # _filter_sql's own tests, on the grouped column instead of its source expression
            parts.append(f"TRIM({col}::VARCHAR) IN (" + ", ".join(base._q(v) for v in lits) + ")")
        if "(blank)" in clean:
            parts.append(f"NVL(TRIM({col}::VARCHAR),'') = ''")
        conds.append("(" + " OR ".join(parts) + ")")
    where = (" WHERE " + " AND ".join(conds)) if conds else ""
    split = [str(c).strip().upper() for c in (req.split_by or []) if str(c).strip()]
    order = [f"NVL(NULLIF(TRIM(\"{c}\"::VARCHAR),''),'(blank)')" for c in split]         + [f'"{d}"' for d in dims]
    tbl = snap["table"]
    logger.info("[sf-day-trend] export from snapshot %s (%s rows, %s)", tbl.rsplit(".", 1)[1],
                snap.get("rows"), "reused" if snap.get("reused") else f"built in {snap.get('seconds')}s")
    return (f"SELECT * FROM {tbl}{where} ORDER BY {', '.join(order)}",
            f"SELECT COUNT(*) FROM {tbl}{where}")


@router.post("/export")
def trend_export(req: TrendReq, fmt: str = "xlsx"):
    """The whole scoped selection, in the workbook's own two-row header.

    ROW 1 IS THE DATE BAND - merged across its seven columns in xlsx - AND ROW 2 THE MEASURE NAMES,
    the same shape as LAST-30-DAYS SALE-STOCK-TREND FORMAT.xlsb, so a sheet taken here drops into
    the place that file came from. CSV writes the identical two rows unmerged, which is all a CSV
    can carry and is what Excel shows the same way.

    ROW 2 CARRIES EXCEL'S OWN AUTOFILTER across every column, grain and measure alike, so the
    sheet opens ready to be narrowed to a store, a category or a segment without anyone adding
    the filter by hand. It sits on the measure-name row rather than the date band, because a
    merged cell cannot be a filter header.

    XLSXWRITER IN CONSTANT-MEMORY MODE, not openpyxl, and that is a size decision rather than a
    preference: one store over thirty days is ~30,000 rows x 212 columns = 6.4M cells, which
    openpyxl holds in memory as objects. Constant memory flushes each row to disk as it is written
    - see df_gandola.py, which learned the same lesson. Rows must therefore be written strictly
    top to bottom, which is why both header rows and every merge are done before the first data
    row.
    """
    if fmt not in ("xlsx", "csv"):
        raise HTTPException(400, "fmt must be xlsx or csv")
    from . import sf_day_trend_mrst as mrst
    if mrst.is_mrst(req):
        return _mrst_export(req, fmt)
    from . import sf_day_trend_vertical as vert
    if vert.is_vertical(req):
        return vert.export(req, fmt)
    sql, count_sql, cols, days, dims, tags, meas = _build(req)
    blocks = day_cols(tags, meas, _stock_total_mode(req))
    sbands = summary_bands(meas, days[0])
    summ = [summ_short(_l, c) for _l, cs, _s in sbands for c in cs]
    band = [""] * len(dims)
    for label, cs, _s in sbands:
        band += [label] + [""] * (len(cs) - 1)
    for d in days:
        band += [_fmt_day(d)] + [""] * (len(blocks) - 1)
    head = list(dims) + summ + [c for _d in days for c in blocks]

    conn = base._conn()
    cur = conn.cursor()
    snapped = _snapshot_read(req, cur)
    if snapped:
        sql, count_sql = snapped
    if fmt == "csv":
        # The connection stays open behind the generator - the same shape _stream_csv has
        # everywhere else in this service. Closing it here would end the cursor mid-stream.
        if snapped and req.unload:
            try:
                return _file_unload(conn, cur, sql, band, head)
            except Exception as e:  # noqa: BLE001 - the row loop below still works
                logger.warning("[sf-day-trend] file unload failed, writing rows instead: %s", e)
        cur.execute(sql)
        return _stream_csv_two_row(cur, band, head, "DAY_WISE_SALE_STOCK_TREND.csv")

    import tempfile
    import os
    import xlsxwriter
    try:
        cur.execute(count_sql)
        total = int(cur.fetchone()[0] or 0)
        if total > XLSX_MAX_ROWS:
            raise HTTPException(
                400, f"{total:,} rows is past Excel's own limit of {XLSX_MAX_ROWS:,} - narrow the "
                     f"stores or the categories, or take it as CSV.")
        cur.execute(sql)
        k_idx = k_index(dims, sbands, days, blocks)
        fd, path = tempfile.mkstemp(suffix=".xlsx", prefix="day_trend_")
        os.close(fd)
        wb = xlsxwriter.Workbook(path, {"constant_memory": True, "use_zip64": True})
        ws = wb.add_worksheet("Sheet1")
        band_fmt = wb.add_format({"bold": True, "align": "center", "bg_color": "#DDEBF7",
                                  "font_size": 8})
        head_fmt = wb.add_format({"bold": True, "font_size": 8})
        # ROW 0 BEFORE ROW 1, and both before any data. Constant memory flushes a row to disk the
        # moment the next one is touched, so a write back to an earlier row is silently DROPPED -
        # which is exactly how the date band came out blank the first time this ran.
        bands = [(len(dims) + len(summ) + i * len(blocks), len(blocks), _fmt_day(d))
                 for i, d in enumerate(days)]
        c0 = len(dims)
        for i, (label, cs, _s) in enumerate(sbands):
            bands.insert(i, (c0, len(cs), label))
            c0 += len(cs)
        for c0, width, text in bands:
            # merge_range needs at least two cells; a single-measure band is a plain write, which
            # is a real case now that the block is picked rather than fixed at seven.
            if width > 1:
                ws.merge_range(0, c0, 0, c0 + width - 1, text, band_fmt)
            else:
                ws.write(0, c0, text, band_fmt)
        for j, v in enumerate(head):
            ws.write(1, j, v, head_fmt)
        ws.set_column(0, len(head) - 1, 12)
        # Freeze below the two header rows and to the right of the grain columns, whatever the
        # grain turned out to be - "2, 2" was the two key columns of the fixed layout.
        ws.freeze_panes(2, len(dims))
        r = 2
        while True:
            batch = cur.fetchmany(5000)
            if not batch:
                break
            for row in batch:
                for j, v in enumerate(row):
                    if v is not None:
                        ws.write(r, j, _k_num(v) if j in k_idx else v)
                r += 1
        # COLUMN-WISE FILTER DROPDOWNS, on ROW 1 - the measure-name row, not the merged date band
        # above it. It is set AFTER the data because the range needs the last row, and that is safe
        # in constant memory: autofilter records a range on the worksheet and is written into the
        # sheet XML at close, so unlike a cell write it does not reach back into a flushed row.
        # Row 1 to row 1 when nothing came back is a valid header-only filter, not an error.
        ws.autofilter(1, 0, max(r - 1, 1), len(head) - 1)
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
        headers={"Content-Disposition":
                 'attachment; filename="DAY_WISE_SALE_STOCK_TREND.xlsx"'})


def _mrst_export(req, fmt):
    """/export for the MRST PSF layout: the workbook's two header rows (metric / date band merged
    above, TD / 7-DAYS / 30-DAYS / MTD or the day's measure names below), same streaming and
    constant-memory rules as trend_export."""
    import os
    import tempfile
    import xlsxwriter
    from . import sf_day_trend_mrst as mrst
    if _is_month(req):
        raise HTTPException(400, "The MRST PSF layout is day-wise - pick Day.")
    sql, count_sql, layout, str_cols, days, _tags_ = mrst.build(req)
    band, head, merges = mrst.header_rows(layout)
    cols = [c for b in layout for c in b["cols"]]
    is_str = [c in str_cols for c in cols]
    fname = f"MRST_ST_ART_PSF_{days[-1]}"
    conn = base._conn()
    cur = conn.cursor()
    if fmt == "csv":
        cur.execute(sql)
        return _stream_csv_two_row(cur, band, head, f"{fname}.csv")
    try:
        cur.execute(count_sql)
        total = int(cur.fetchone()[0] or 0)
        if total > XLSX_MAX_ROWS:
            raise HTTPException(
                400, f"{total:,} rows is past Excel's own limit of {XLSX_MAX_ROWS:,} - narrow the "
                     f"stores or the categories, or take it as CSV.")
        cur.execute(sql)
        fd, path = tempfile.mkstemp(suffix=".xlsx", prefix="mrst_")
        os.close(fd)
        wb = xlsxwriter.Workbook(path, {"constant_memory": True, "use_zip64": True})
        ws = wb.add_worksheet("DATA")
        band_fmt = wb.add_format({"bold": True, "align": "center", "bg_color": "#DDEBF7",
                                  "font_size": 8, "text_wrap": True})
        head_fmt = wb.add_format({"bold": True, "font_size": 8, "text_wrap": True})
        for c0, width, text in merges:
            if width > 1:
                ws.merge_range(0, c0, 0, c0 + width - 1, text, band_fmt)
            else:
                ws.write(0, c0, text, band_fmt)
        for j, v in enumerate(head):
            ws.write(1, j, v, head_fmt)
        ws.set_column(0, len(head) - 1, 11)
        ws.freeze_panes(2, mrst.INFO.index("VAR_ART") + 1)
        r = 2
        while True:
            batch = cur.fetchmany(5000)
            if not batch:
                break
            for row in batch:
                for j, v in enumerate(row):
                    if v is not None:
                        ws.write(r, j, mrst.xl_value(v, is_str[j]))
                r += 1
        ws.autofilter(1, 0, max(r - 1, 1), len(head) - 1)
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
        headers={"Content-Disposition": f'attachment; filename="{fname}.xlsx"'})


def _split_key_sql(d):
    """A split column's value, spelled as _combos spells it - so the ORDER BY groups exactly the
    rows one /values combination would select, and NULL, '' and '  ' sort together as (blank)."""
    return f"NVL(NULLIF(TRIM(COALESCE(sa.\"{d}\", st.\"{d}\")::VARCHAR),''),'(blank)')"


def _split_key_py(v):
    """The same spelling, for a value already fetched."""
    if v is None:
        return "(blank)"
    t = str(base._fmt_str(v)).strip()
    return t or "(blank)"


def _k_num(v):
    """An STR_K cell for Excel: 'K' stays text, a number is written as a number."""
    try:
        return float(v)
    except (TypeError, ValueError):
        return v


class _XlsxSheet:
    """One workbook in /export's exact layout: merged date band, measure-name row carrying Excel's
    autofilter, panes frozen under the header and right of the grain. Constant memory - see
    trend_export for why every row goes strictly top to bottom."""

    def __init__(self, path, dims, head, sbands, days, blocks, summ):
        import xlsxwriter
        self.wb = xlsxwriter.Workbook(path, {"constant_memory": True, "use_zip64": True})
        self.ws = ws = self.wb.add_worksheet("Sheet1")
        band_fmt = self.wb.add_format({"bold": True, "align": "center", "bg_color": "#DDEBF7",
                                       "font_size": 8})
        head_fmt = self.wb.add_format({"bold": True, "font_size": 8})
        bands = [(len(dims) + len(summ) + i * len(blocks), len(blocks), _fmt_day(d))
                 for i, d in enumerate(days)]
        c0 = len(dims)
        for i, (label, cs, _s) in enumerate(sbands):
            bands.insert(i, (c0, len(cs), label))
            c0 += len(cs)
        for c0, width, text in bands:
            if width > 1:
                ws.merge_range(0, c0, 0, c0 + width - 1, text, band_fmt)
            else:
                ws.write(0, c0, text, band_fmt)
        for j, v in enumerate(head):
            ws.write(1, j, v, head_fmt)
        ws.set_column(0, len(head) - 1, 12)
        ws.freeze_panes(2, len(dims))
        self.width = len(head)
        self.k_idx = k_index(dims, sbands, days, blocks)
        self.r = 2

    def add(self, row):
        for j, v in enumerate(row):
            if v is not None:
                self.ws.write(self.r, j, _k_num(v) if j in self.k_idx else v)
        self.r += 1

    def close(self):
        self.ws.autofilter(1, 0, max(self.r - 1, 1), self.width - 1)
        self.wb.close()


def _split_unload(conn, cur, sql, split, band, head):
    """/export-split's CSV, written by Snowflake: one COPY INTO a temporary stage, PARTITION BY the
    split value, gzip, in parallel - then the same wire format as the row loop below.

    WHY. ST-MJ-GEN-CLR-TR (11-Dec): 9.7M rows read from its snapshot in 0.1 s, then ~70 min in the
    row-by-row csv.writer loop. Opt-in per schedule (CONFIG fastCsv), because the file format moves
    a little (owner OK 11-Dec, as for Gen Art Export): text is quoted and floats print Snowflake's
    way (1 not 1.0). NULL / blank text is still NA and other NULLs empty, the two header rows are
    the same, and each value's rows still land in their own file. Row ORDER inside a file is not
    guaranteed (parallel unload). Raises before sending anything if it fails - the caller falls back.
    """
    import csv
    import gzip
    import io
    import json
    import shutil
    import tempfile
    import time
    import uuid
    from pathlib import Path
    from . import mis_snapshot as S

    body = _strip_order(sql)
    meta = cur.describe(body)

    def q(n):
        return '"' + str(n).replace('"', '""') + '"'

    def out_expr(m, src=""):
        c = f"{src}{q(m.name)}"
        return f"IFF(NULLIF(TRIM({c}, ' \\t\\r\\n'), '') IS NULL, 'NA', {c})" if m.type_code == 2 else c

    by = {m.name.upper(): m for m in meta}
    if any(c not in by for c in split):
        raise ValueError(f"split column not in the sheet: {split}")
    raw = {by[c].name for c in split}
    # Split columns go out RAW so the partition can tell a literal 'NA' from a blank (both print NA
    # after the NA rule - 11-Dec REG had 1.5M 'NA' rows and 2,301 blank ones, two files). A blank
    # value's file is therefore written by the row loop (_na_row), exactly as before.
    cols = ", ".join(f"{q(m.name) if m.name in raw else out_expr(m)} AS {q(m.name)}" for m in meta)
    part = "TO_VARCHAR(HASH(" + ", ".join(q(by[c].name) for c in split) + "))"
    keys = [f"NVL(NULLIF(TRIM({q(by[c].name)}::VARCHAR),''),'(blank)')" for c in split]
    cur.execute(f"SELECT {', '.join(keys)}, {part}, COUNT(*) FROM ({body}) "
                f"GROUP BY {', '.join(str(i + 1) for i in range(len(keys) + 1))} "
                f"ORDER BY {', '.join(str(i + 1) for i in range(len(keys)))}")
    groups = {}            # key values -> [partition ids], rows  (' R1' and 'R1' are one file)
    for r in cur.fetchall():
        g = groups.setdefault(tuple(r[:len(keys)]), [[], 0])
        g[0].append(str(r[len(keys)]))
        g[1] += int(r[-1])

    stg = f"{S.SNAP_SCHEMA}.DT_SPLIT_{uuid.uuid4().hex[:12].upper()}"
    t0 = time.time()
    cur.execute(f"CREATE TEMPORARY STAGE {stg}")
    cur.execute(f"COPY INTO @{stg}/ FROM (SELECT {cols} FROM ({body})) PARTITION BY ({part}) "
                "FILE_FORMAT = (TYPE = CSV COMPRESSION = GZIP FIELD_OPTIONALLY_ENCLOSED_BY = '\"' "
                "NULL_IF = () EMPTY_FIELD_AS_NULL = FALSE) HEADER = FALSE MAX_FILE_SIZE = 268435456")
    t1 = time.time()
    tmp = Path(tempfile.mkdtemp(prefix="dt_split_"))
    try:
        for vals, (pids, _n) in groups.items():
            if "(blank)" in vals:
                continue
            for pid in pids:
                d = tmp / pid
                d.mkdir()
                cur.execute(f"GET @{stg}/{pid}/ 'file://{d.as_posix()}/' PARALLEL = 8")
    except Exception:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    mb = sum(f.stat().st_size for f in tmp.rglob("*.gz")) / 1e6
    logger.info("[sf-day-trend] split unload: %d values, %d rows in %.1fs, %.0f MB gz downloaded in %.1fs",
                len(groups), sum(g[1] for g in groups.values()), t1 - t0, mb, time.time() - t1)
    hb = io.StringIO()
    w = csv.writer(hb)
    w.writerow(band)
    w.writerow(head)
    head_bytes = hb.getvalue().encode("utf-8")

    def write_rows(f, vals):
        """A blank value's file, the row loop's way (_na_row)."""
        from .sf_gandola import _na_row, _text_cols
        where = " AND ".join(f"{k} = {base._q(v)}" for k, v in zip(keys, vals))
        cur.execute(f"SELECT * FROM ({body}) WHERE {where}")
        text = _text_cols(cur)
        with open(f, "a", newline="", encoding="utf-8") as fh:
            wr = csv.writer(fh)
            while True:
                batch = cur.fetchmany(5000)
                if not batch:
                    break
                wr.writerows(_na_row(r, text) for r in batch)

    def gen():
        try:
            for vals, (pids, n) in groups.items():
                f = tmp / "out.csv"
                with open(f, "wb") as out:
                    out.write(head_bytes)
                    if "(blank)" not in vals:
                        for pid in pids:
                            for gz in sorted((tmp / pid).glob("*.gz")):
                                with gzip.open(gz, "rb") as g:
                                    shutil.copyfileobj(g, out, 1 << 20)
                if "(blank)" in vals:
                    write_rows(f, vals)
                size = f.stat().st_size
                yield (json.dumps({"values": list(vals), "rows": n, "size": size, "error": None})
                       + "\n").encode("utf-8")
                with open(f, "rb") as fh:
                    while True:
                        chunk = fh.read(1 << 20)
                        if not chunk:
                            break
                        yield chunk
                f.unlink()
                for pid in pids:
                    shutil.rmtree(tmp / pid, ignore_errors=True)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
            try:
                conn.close()          # also drops the temporary stage
            except Exception:  # noqa: BLE001
                pass

    return StreamingResponse(gen(), media_type="application/octet-stream")


def _file_unload(conn, cur, sql, band, head):
    """/export's one CSV written by Snowflake (30-Dec-2026): single-file and packed -TR dumps with
    CONFIG fastCsv. Same format as sf_mis_report.mis_export_unload. Raises before anything is sent."""
    import csv
    import gzip
    import io
    import shutil
    import tempfile
    import time
    import uuid
    from pathlib import Path
    from . import mis_snapshot as S
    from .sf_mis_report import _unload_plan

    body = _strip_order(sql)
    sel, _keys = _unload_plan(cur.describe(body), [])
    cur.execute(f"SELECT COUNT(*) FROM ({body})")
    total = int(cur.fetchone()[0] or 0)
    stg = f"{S.SNAP_SCHEMA}.DT_FILE_{uuid.uuid4().hex[:12].upper()}"
    t0 = time.time()
    tmp = Path(tempfile.mkdtemp(prefix="dt_file_"))
    try:
        if total:
            cur.execute(f"CREATE TEMPORARY STAGE {stg}")
            cur.execute(f"COPY INTO @{stg}/part FROM (SELECT {sel} FROM ({body})) "
                        "FILE_FORMAT = (TYPE = CSV COMPRESSION = GZIP FIELD_OPTIONALLY_ENCLOSED_BY = '\"' "
                        "RECORD_DELIMITER = '\\r\\n' NULL_IF = () EMPTY_FIELD_AS_NULL = FALSE) "
                        "HEADER = FALSE MAX_FILE_SIZE = 268435456")
            wrote = sum(int(r[0] or 0) for r in cur.fetchall())
            if wrote != total:
                raise ValueError(f"Snowflake wrote {wrote:,} rows, the sheet has {total:,}")
            cur.execute(f"GET @{stg} 'file://{tmp.as_posix()}/' PARALLEL = 8")
        parts = sorted(tmp.glob("*.gz"))
        if total and not parts:
            raise ValueError("nothing was downloaded")
    except Exception:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    logger.info("[sf-day-trend] file unload: %d rows in %.1fs", total, time.time() - t0)
    hb = io.StringIO()
    w = csv.writer(hb)
    w.writerow(band)
    w.writerow(head)

    def gen():
        try:
            yield hb.getvalue().encode("utf-8")
            for gz in parts:
                with gzip.open(gz, "rb") as g:
                    while chunk := g.read(1 << 20):
                        yield chunk
                gz.unlink()
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
            try:
                conn.close()          # also drops the temporary stage
            except Exception:  # noqa: BLE001
                pass
    return StreamingResponse(gen(), media_type="text/csv",
                             headers={"Content-Disposition": 'attachment; filename="DAY_WISE_SALE_STOCK_TREND.csv"'})


@router.post("/export-split")
def trend_export_split(req: TrendReq, fmt: str = "xlsx"):
    """The folder dump's level split in ONE query: every combination's file, built here as the
    rows stream past and sent back one after another.

    WHY. planning-service used to ask /values for the combinations and then call /export once per
    combination - each call re-running the whole sale x stock build for the window to keep one
    store's rows (454 exports a week, ~15 credits, Nov-2026 AKS_WH_L review). Here the build runs
    once, ordered by the split columns first, so each combination's rows arrive together.

    Each file matches what /export returns for that combination: the same two-row header, the same
    columns, the same row order (inside one combination the split columns are constant, so what is
    left is the sheet's own order).

    WIRE FORMAT, so the caller streams files straight to disk without holding them: per file, one
    JSON line {"values": [...], "rows": n, "size": bytes, "error": null|text} and then exactly
    `size` bytes of file. A combination past Excel's row limit sends its frame with size 0 and the
    error, as /export would have refused it, and the stream carries on with the next. Values are
    spelled as /values spells a combination, so the caller's filenames do not move. A failure
    part-way through ends the response early; the caller sees a short read and discards what it
    staged."""
    import csv
    import json
    import os
    import tempfile
    from .sf_gandola import _na_row, _text_cols
    if fmt not in ("xlsx", "csv"):
        raise HTTPException(400, "fmt must be xlsx or csv")
    from . import sf_day_trend_mrst as mrst
    if mrst.is_mrst(req):
        raise HTTPException(400, "The MRST PSF layout is not offered for split dumps - export it "
                                 "from the Day Wise Trend page.")
    from . import sf_day_trend_vertical as vert
    if vert.is_vertical(req):
        raise HTTPException(400, "A vertical report is not offered for one-pass split dumps - export "
                                 "it once per value.")
    split = [str(c).strip().upper() for c in (req.split_by or []) if str(c).strip()]
    if not split:
        raise HTTPException(400, "split_by is required")
    # sort_col dropped: the split order is the whole point, and /export ignores it for a dump too.
    req = req.model_copy(update={"split_by": split, "sort_col": None})

    # Same header build as trend_export.
    sql, _count_sql, cols, days, dims, tags, meas = _build(req)
    blocks = day_cols(tags, meas, _stock_total_mode(req))
    sbands = summary_bands(meas, days[0])
    summ = [summ_short(_l, c) for _l, cs, _s in sbands for c in cs]
    band = [""] * len(dims)
    for label, cs, _s in sbands:
        band += [label] + [""] * (len(cs) - 1)
    for d in days:
        band += [_fmt_day(d)] + [""] * (len(blocks) - 1)
    head = list(dims) + summ + [c for _d in days for c in blocks]
    idx = [dims.index(c) for c in split]

    conn = base._conn()
    cur = conn.cursor()
    try:
        snapped = _snapshot_read(req, cur)
        if snapped:
            sql = snapped[0]
        if fmt == "csv" and snapped and req.unload:
            try:
                return _split_unload(conn, cur, sql, split, band, head)
            except Exception as e:  # noqa: BLE001 - the row-by-row split below still works
                logger.warning("[sf-day-trend] split unload failed, writing rows instead: %s", e)
        cur.execute(sql)
    except Exception:
        conn.close()
        raise
    text = _text_cols(cur)

    def gen():
        tmpdir = tempfile.mkdtemp(prefix="day_trend_split_")
        path = os.path.join(tmpdir, f"f.{fmt}")
        st = {"key": None, "rows": 0, "sheet": None, "fh": None, "w": None}

        def start(key):
            st.update(key=key, rows=0)
            if fmt == "xlsx":
                st["sheet"] = _XlsxSheet(path, dims, head, sbands, days, blocks, summ)
            else:
                fh = open(path, "w", newline="", encoding="utf-8")
                w = csv.writer(fh)
                w.writerow(band)
                w.writerow(head)
                st.update(fh=fh, w=w)

        def finish():
            if fmt == "xlsx":
                st["sheet"].close()
                st["sheet"] = None
            else:
                st["fh"].close()
                st.update(fh=None, w=None)
            size, err = os.path.getsize(path), None
            if fmt == "xlsx" and st["rows"] > XLSX_MAX_ROWS:
                err = (f"{st['rows']:,} rows is past Excel's own limit of {XLSX_MAX_ROWS:,} - "
                       f"narrow the stores or the categories, or take it as CSV.")
                size = 0
            meta = {"values": list(st["key"]), "rows": st["rows"], "size": size, "error": err}
            yield (json.dumps(meta) + "\n").encode("utf-8")
            if size:
                with open(path, "rb") as fh:
                    while True:
                        chunk = fh.read(1 << 20)
                        if not chunk:
                            break
                        yield chunk
            os.remove(path)

        try:
            while True:
                batch = cur.fetchmany(5000)
                if not batch:
                    break
                for row in batch:
                    key = tuple(_split_key_py(row[i]) for i in idx)
                    if key != st["key"]:
                        if st["key"] is not None:
                            yield from finish()
                        start(key)
                    st["rows"] += 1
                    if fmt == "xlsx":
                        # Past the limit the file is refused whole (finish() says so); stop
                        # writing cells nobody will receive.
                        if st["rows"] <= XLSX_MAX_ROWS:
                            st["sheet"].add(row)
                    else:
                        st["w"].writerow(_na_row(row, text))
            if st["key"] is not None:
                yield from finish()
        finally:
            if st["sheet"] is not None:
                try:
                    st["sheet"].wb.close()
                except Exception:
                    pass
            if st["fh"] is not None:
                st["fh"].close()
            try:
                for f in os.listdir(tmpdir):
                    os.remove(os.path.join(tmpdir, f))
                os.rmdir(tmpdir)
            except OSError:
                pass
            conn.close()

    return StreamingResponse(gen(), media_type="application/octet-stream")


def _stream_csv_two_row(cur, band, head, filename):
    """The service's _stream_csv, with the workbook's date band written above the column names."""
    import csv
    from .sf_gandola import _na_row, _text_cols
    text = _text_cols(cur)

    def generate():
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(band)
        w.writerow(head)
        yield buf.getvalue()
        buf.seek(0)
        buf.truncate(0)
        while True:
            batch = cur.fetchmany(2000)
            if not batch:
                break
            for r in batch:
                w.writerow(_na_row(r, text))
            yield buf.getvalue()
            buf.seek(0)
            buf.truncate(0)

    return StreamingResponse(generate(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{filename}"'})
