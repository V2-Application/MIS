"""MIS report builder — saved report definitions over the day-wise variant facts.

A definition is {group_by, windows, measures, stock_tags, filters, name}. Nothing is stored per
report: every run re-aggregates from DAY_WISE_ST_VAR_SALE / _STOCK at the report's own grain.

WHY RE-AGGREGATE RATHER THAN ROLL UP THE FINISHED VARIANT REPORT
----------------------------------------------------------------
Grouping the 292-column variant output would break three column families at once:

  AVG_*        averages a group's DAILY total over the days it was active. Averaging the
               per-variant averages is an average of averages, which is not the average.
  *_DAYS       counts DAYS. Summing a variant's day count across a maj-cat multiplies the
               month by the number of variants in it.
  S_*          are CUMULATIVE per row - a 27-Aug and a 28-Aug row both contain 1-27 Aug - so
               adding them double-counts the overlap. This is the exact fault that once made an
               MTD column read 71 lakh where the truth was 5.5 lakh.

THE SHAPE THAT AVOIDS ALL THREE
-------------------------------
Aggregate to (dimensions, DT) FIRST, then apply the windows to those daily group totals:

    daily  = SELECT dims, DT, SUM(SALE_V) ... FROM fact JOIN masters GROUP BY dims, DT
    sale   = SELECT dims,
                    SUM  (CASE WHEN DT in window THEN SV END)                -- totals
                    AVG  (CASE WHEN DT in window AND SV > 0 THEN SV END)     -- true daily average
                    COUNT(CASE WHEN DT in window AND SQ > 0 THEN 1 END)      -- true day count
             FROM daily GROUP BY dims

At variant grain this reduces to exactly what the base report produces, so the two agree by
construction rather than by anyone remembering to keep them in step.

WHEN DT IS NOT A DIMENSION
--------------------------
The windows are anchored on ONE day - the To date - and the report is one row per group "as at"
that date. Anchoring every day in the range and unioning would emit a row per group per day while
claiming not to be grouped by day, and the duplicate rows would silently multiply any total taken
over the result.
"""
import json
import logging
import os
import re
import threading
import time
import uuid
from datetime import date, datetime, timedelta

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from typing import List, Optional

from .. import sf_cancel
from ..sf_gandola_conn import get_sf_read_connection
from .sf_gandola import _na_fixer, _stream_csv
from . import sf_var_combined as base
from . import mis_snapshot as _snap

logger = logging.getLogger(__name__)
router = APIRouter()

DEF_TBL = "V2RETAIL.BRONZE.MIS_REPORT_DEF"

# Dimensions a report may group by: the fact's own keys, then everything the two masters carry.
# Derived from the base report's lists, so a column added there is groupable here with no edit.
FACT_DIMS = ["DT", "ST_CD", "ARTICLE_NUMBER", "GEN_ART_NUMBER", "ARTICLE_DESC",
             "COLOR", "SIZE_1", "MAJ_CAT", "SEG"]
# PLANT_COL is appended rather than folded into base.STORE_ATTRS because it comes from a
# DIFFERENT table: STORE_ATTRS is the planning view (666 stores), PLANT_TYPE is the full master
# (705, the 39 DC/hub/office plants included). Grouping a report by it is the row-wise way to ask
# the question the 0099_DC stock tag answers column-wise.
# EVERY product-master column this builder can group by - base's catalogue PLUS the two
# rationalisation names db-scripts/379 added to the view (NEW_COLOR_DESC, NEW_SIZE_DESC).
#
# base keeps those two OUT of PROD_ATTR_MAP deliberately, so they land at the END of the Variant
# Article grid instead of shifting its every sale, stock and ref column two places right. That is
# a rule about ONE grid's column ORDER, and it has nothing to say about which columns are
# GROUPABLE - a builder that inherited it would simply be missing two dimensions for a reason that
# does not apply here. So they are merged back in and are product-master columns like any other:
# same `pv` join, same source name, same filter and distinct-value paths.
PROD_DIM_MAP = {**base.PROD_ATTR_MAP, **base.MAP_ATTR_MAP, **base.REPORT_PROD_EXTRA}


def _prod_from(used):
    """The product master to read: with the NOMINATION join only when `used` (column names or SQL
    predicates) names it, so every other report's SQL - and its snapshot / cache key - is unchanged."""
    return base.PROD_NOM_TBL if any(base.NOM_COL in str(u) for u in used) else base.PROD_TBL
PROD_DIMS = list(PROD_DIM_MAP)
# FLR (user 2026-11-19): the floor(s) of the row's DIVISION in the row's store, off the space plan's
# SLV_SP_FLOOR_DIV - see base.flr_sql. Joined on (store, live DIVISION), so _joins pulls in the
# product view whenever it is used. Listed under the store master in the catalogue.
# ART_TYPE_FINAL (user 2026-12-07): the ARS allocation's own article-type verdict (UNQ / L / MIX /
# WRL / RL / NL). It is NOT on the product master - only on the allocation extract
# BRONZE.ARS_ST_GEN_CLR - and it is per STORE, not per article: 13,377 of 57,734 gen articles carry
# different values at different stores in one run. So it is read off the LATEST run (see _alc_latest)
# on store x gen article x colour. The fact's COLOR is a description; the extract's CLR is the
# product master's NEW_COLOR_CODE (328,536 of 463,641 fact store x variant rows match on it; COLOR
# itself matches 990), so the join goes through pv. A store x gen the extract has but whose colour
# does not match takes the store x gen value when that store x gen has only one. Pairs the run never
# covered are blank. Several rows per key (one per MAJ_CAT) resolve to MAX, so the join never fans out.
ALC_TYPE_COL = "ART_TYPE_FINAL"
_ALC_TBL = "V2RETAIL.BRONZE.ARS_ST_GEN_CLR"
# WHICH RUN (23-Dec-2026): each MAJ_CAT's own newest session, not the table's. ARS is also run for one
# category at a time - 22-Dec's newest session held HF_FLC_BLANKET alone, and MAX(SESSION_ID) blanked
# the other 1,103 categories. Only runs within ALC_RUN_DAYS of the newest count: without that limit
# some 200 categories ARS has since dropped came back with values up to three months old.
# SESSION_ID is text, YYYYMMDD_HHMMSS_mmm; one that is not falls back to the newest session alone.
ALC_RUN_DAYS = 7
_ALC_SINCE = (f"(SELECT COALESCE(TO_VARCHAR(DATEADD(DAY, -{ALC_RUN_DAYS}, "
              f"TRY_TO_DATE(LEFT(MAX(SESSION_ID), 8), 'YYYYMMDD')), 'YYYYMMDD'), MAX(SESSION_ID)) "
              f"FROM {_ALC_TBL})")


def _alc_latest(a=""):
    """Predicate keeping each category's newest ARS run; `a` is the table's alias, if it has one."""
    x = f"{a}." if a else ""
    return (f"{x}SESSION_ID >= {_ALC_SINCE} AND (NVL({x}MAJ_CAT, ''), {x}SESSION_ID) IN "
            f"(SELECT NVL(MAJ_CAT, ''), MAX(SESSION_ID) FROM {_ALC_TBL} "
            f"WHERE SESSION_ID >= {_ALC_SINCE} GROUP BY 1)")


_ALC_RUN = (f"FROM {_ALC_TBL} WHERE {_alc_latest()} "
            f"AND NULLIF(TRIM(ART_TYPE_FINAL), '') IS NOT NULL")
_ALC_TYPE_CLR = (f"(SELECT UPPER(TRIM(ST_CD)) ST, TRY_TO_NUMBER(GEN_ART) GA, UPPER(TRIM(CLR)) C, "
                 f"MAX(TRIM(ART_TYPE_FINAL)) ATF {_ALC_RUN} GROUP BY 1, 2, 3)")
_ALC_TYPE_GEN = (f"(SELECT UPPER(TRIM(ST_CD)) ST, TRY_TO_NUMBER(GEN_ART) GA, "
                 f"MAX(TRIM(ART_TYPE_FINAL)) ATF {_ALC_RUN} GROUP BY 1, 2 "
                 f"HAVING COUNT(DISTINCT TRIM(ART_TYPE_FINAL)) = 1)")
DIM_COLS = (FACT_DIMS + ["GEN_ART_DESC"] + list(base.STORE_ATTRS) + PROD_DIMS
            + [base.PLANT_COL, base.FLR_COL, ALC_TYPE_COL])

# Plain stock tags, then the plant-type splits of the tags that have one. A split is just a tag
# here - it picks like one, saves like one, and yields K_<tag>__<measure> like one - which is why
# nothing below this line has to know the difference except the CASE that reads it.
# Composites last, so a total sits to the right of the parts it sums, and rule tags after those.
# A RULE TAG is a tag here too, and deliberately needs no special case: it picks, saves and yields
# K_<tag>__<measure> like every other one. The single thing that differs is that its CASE reads the
# row's ST_CD as well as its KPI - which base.tag_predicate builds off the `f.KPI` this file
# already passes, and which _joins already covers by asking base.tag_needs_plant().
#
# base.PICK_TAGS (MSA, GRT) ARE HERE TOO. Each is a PATTERN over the KPI - MSA is every LQUA
# storage type E<nn>, the same rack named per DC (E01 DH24, E03 DW01, E04 DK04, and whatever a new
# RDC gets) - summed. The members are disjoint by location, so the sum is right at every grain:
# one store's rack on a store row, each DC's rack added up on a MAJ_CAT row.
ALL_STOCK_TAGS = (list(base.STOCK_TAGS) + base.split_tag_names()
                  + list(base.COMPOSITE_TAGS) + list(base.RULE_TAGS) + list(base.PICK_TAGS))

SALE_MEASURES = list(base.WINDOW_MEASURES)
STOCK_MEASURES = ["STOCK_V", "STOCK_Q"]
WINDOWS = list(base.SALE_WINDOWS) + ["RANGE"]

# -- LAYOUT: the same numbers, turned ninety degrees -------------------------------------------
#
# horizontal  one row per GROUP; every value gets its own COLUMN - S_<win>__<meas>, K_<tag>__<meas>,
#             R_<win>__<meas>, P_<win>__<meas>. Nine windows x five measures is forty-five columns
#             and a horizontal scroll nobody reads past the third screen.
# vertical    one row per (GROUP, MEASURE); the WINDOWS become the columns. The measure names run
#             DOWN the page and TD / MTD / QTR run across it, which is how a management sheet is
#             read and why this was asked for.
# period      one row per PERIOD - TD, MTD, QTR, then each stock tag, then each plan month - and
#             the measure KINDS across the top: QTY, VALUE, GM. This is how a management sheet is
#             written by hand, and it is the turn asked for after the one above: vertical puts the
#             measure down the page and the windows across, which is this one's mirror image.
#
# ONE QUERY, NOT THREE. Both turns are the horizontal one turned inside out IN SNOWFLAKE -
# the wide result becomes a derived table and a small VALUES row-set fans it out. So a cell cannot
# read differently depending on which way round it is displayed, because there is only one
# aggregate underneath all three. The alternative - pivoting in the browser - has to pull rows x
# measures first, which is exactly what put the D-Weekly custom pivot at ~90s before it moved
# server-side.
#
# WHERE STOCK GOES. A stock tag has no window: it is a POSITION as at the To date, which is why it
# is its own column in the wide report rather than one per window. Repeating that one number under
# all nine window columns would be a lie told nine times, so a stock row carries its value in a
# column of its own - AS_AT - and NULL across the windows. Sale, Day Ref and Sale Plan rows are
# NULL in AS_AT for the mirror-image reason. The column only exists when the report has tags.
# WHY IT MERGES. QTY holds the sale quantity on a window row and the stock quantity on a tag row,
# because on that sheet they are the same COLUMN - "how many pieces" - read at a different period.
# A stock position has no gross margin, so the GM cell of a tag row is simply blank. The merge is
# by KIND and only for the three kinds below; a discount, a day count and a percentage keep a
# column of their own, because "VALUE" over a discount would be a column heading that lies.
#
# WHEN IT CANNOT MERGE IT SPLITS, and that is the whole safety of it: two measures of one kind that
# sit on the SAME row family - Sale Q and Avg Sale Q are both quantities of a window - have one
# cell between them and no way to share it. So that kind's column breaks into one column per
# measure, named after the measure. Nothing is ever dropped or silently summed to fit.
LAYOUTS = ["horizontal", "vertical", "period"]
VERT_BLOCK_COL, VERT_MEAS_COL, VERT_AS_AT_COL = "BLOCK", "MEASURE", "AS_AT"
# STOCK ON THE VERTICAL SHEET (05-Nov-2026) is a SAP-style stock list, the shape a stock dump comes
# out of SAP in: DATE | <grouping> | PLANT | SLOC | STK_Q | STK_V - ONE row per group per TAG, the
# quantity and the value side by side, and a tag with nothing in it for that group left out. It
# used to be one row per tag PER MEASURE with the number in AS_AT, so six tags gave every article
# twelve rows, most of them blank. DATE is the To date (the stock is a position as at it); it is
# skipped when DT is already in the grouping. PLANT is the plant the stock SITS IN, read off the
# tag (MSA_DK04_F1 -> DK04, F1) - not the row's own RDC_CD, which can differ under the V2R split -
# and is blank for a tag that is not tied to one plant (0001, LQ_E01 ...), whose SLOC is the tag.
VERT_DATE_COL, VERT_PLANT_COL, VERT_SLOC_COL = "DATE", "PLANT", "SLOC"
VERT_STK_Q_COL, VERT_STK_V_COL = "STK_Q", "STK_V"
# The measure axis is a ROW set now, so a report with hundreds of stock tags would fan every group
# out by hundreds. Capped rather than left to surprise someone at export time.
MAX_VERT_ROWS = 400

# The one label column of the period layout. It needs no BLOCK beside it, unlike the vertical
# sheet: a window row carries sale, Day Ref and Sale Plan measures at once, so there is no single
# block to name, and the period itself is already unique - the nine window codes, the stock tag
# names and the month tokens share no spelling between them.
PERIOD_COL = "PERIOD"
# The four ROW FAMILIES, which is what decides whether two measures can share a column: measures
# of different families never meet in a cell, because a row belongs to exactly one family.
#   WINDOW  TD / MTD / ... - sale, Day Ref, Sale Plan and GRC measures, read over a window's days
#   STOCK   one row per stock tag - a POSITION as at the To date, so it has no window
#   MONTH   one row per plan month - the whole of that month from the Plan Live 360 snapshot
#   PO      ONE row - the open purchase-order book as it stands now. See the PO block: that view
#           holds only lines still pending, so there is no history to put on any other axis.
FAM_WINDOW, FAM_STOCK, FAM_MONTH, FAM_PO = "WINDOW", "STOCK", "MONTH", "PO"
# PV - the PO / GRC (PO VARIANT) block's one row, the same shape as PO's.
FAM_PV = "PV"
# The kinds that merge, in the order the sheet wants them across the top. Everything not in here
# keeps its own column - see the note by LAYOUTS.
MERGE_KINDS = ["QTY", "VALUE", "GM"]
# WHICH KIND EACH MEASURE IS. Explicit rather than derived from the name, because the suffix does
# not carry it: GM_V and ACT_GM_VAL end in a value marker and are margins, ACT_AVG_STK_Q is a
# quantity of stock rather than of sale, and TRF_OP_STK ends in neither. A measure LEFT OUT of
# this map gets a column of its own, which is the safe default - DISCOUNT_V, the three day counts
# and LYSP_DAY_CONTRI are all deliberately absent.
_MEAS_KIND = {
    # Sale, over a window
    "SALE_Q": "QTY", "SALE_V": "VALUE", "GM_V": "GM",
    "AVG_SALE_Q": "QTY", "AVG_SALE_V": "VALUE", "AVG_GM_V": "GM",
    # Stock, as at the To date. The TAG is the row here, so the two measures are the whole block.
    "STOCK_Q": "QTY", "STOCK_V": "VALUE",
    # Day Ref - three families, each a sale pair, a margin and an average-stock pair
    "ACT_SALE_Q": "QTY", "ACT_SALE_V": "VALUE", "ACT_GM_VAL": "GM",
    "ACT_AVG_STK_Q": "QTY", "ACT_AVG_STK_V": "VALUE",
    "LYSP_SALE_Q": "QTY", "LYSP_SALE_V": "VALUE", "LYSP_GM_VAL": "GM",
    "LYSP_AVG_STK_Q": "QTY", "LYSP_AVG_STK_V": "VALUE",
    "LYSM_SALE_Q": "QTY", "LYSM_SALE_V": "VALUE", "LYSM_GM_VAL": "GM",
    "LYSM_AVG_STK_Q": "QTY", "LYSM_AVG_STK_V": "VALUE",
    # Sale Plan, over a window
    "SALE_PLAN_Q": "QTY", "SALE_PLAN_V": "VALUE",
    "SALE_WITH_STR_Q": "QTY", "SALE_WITH_STR_V": "VALUE",
    # GRC AND PO ARE DELIBERATELY ABSENT, and not by oversight - see the note by LAYOUTS for what
    # being absent buys. A kind SPLITS for the WHOLE SHEET the moment two of its slots share one
    # row family, so mapping GRC_Q, GRC_GRS_Q and GRC_RET_Q to QTY - three quantities of a WINDOW,
    # the same family sale measures sit in - would break the merged QTY column apart for sale and
    # stock too, and a report that had read QTY for a year would silently grow four columns the day
    # somebody ticked a GRC measure. The six PO quantities would do it again on their own.
    #
    # It is also the truer reading. These are not pieces of sale or pieces of stock: a GRC quantity
    # is pieces RECEIVED and a PO quantity is pieces ON ORDER, and a sheet that stacked all three
    # under one "QTY" heading would be inviting a column total that means nothing. Left out, each
    # keeps a column named after itself, which is the safe default this map already documents.
}
# The ONE month measure that is neither a quantity nor a value. Same single exception the grid's
# K / L divisor already carves out (MONTH_PLAIN in SfMisReports.jsx), and for the same reason:
# scaling 21 cover days would print them as 0.02.
_MONTH_DAY_MEAS = {"TRF_COVER_DAY"}

_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,60}$")
_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")

MAX_LIMIT = 5000
_SRC = {"SALE_V": "SV", "SALE_Q": "SQ", "GM_V": "GM", "DISCOUNT_V": "DV"}

# ── Day Ref, RECOMPUTED AT ARTICLE GRAIN ──────────────────────────────────────────────────────
#
# NOT a join to AKS_SILVER.SLV_FCT_DAY_REF. That table is the OUTPUT of SP_AKS_DAY_REF_LOAD, and
# its last step throws away the only thing this builder needs: the proc reads SAP_VBRP line by line
# at ARTICLE level and only collapses to MAJ_CAT in its final GROUP BY. So the article detail is
# not missing from the reference, it is discarded on the way out.
#
# This runs the proc's OWN logic and simply stops before that last collapse, which means the
# reference facts arrive at the same grain as the sale fact and can be aggregated to whatever the
# report groups by - DIV, COLOR, a store attribute, the article itself. Reading the finished
# category table instead could only ever repeat one number across a group, which is why an earlier
# version of this had to refuse every grouping finer than store x major category. That restriction
# is gone, and with it the whole class of "why can I not group this by division" question.
#
# TRANSCRIBED FROM db-scripts/250, SP_AKS_DAY_REF_LOAD. Held to it measurably:
#   * the calendar spine is SLV_LYSP_MASTER_PLANNING, so LYSP and LYSM read each store's OWN
#     LY date. That gap is 354-385 days and set per store - never a flat 364.
#   * sale is SAP_VBRP where FKART_ANA='FP'; quantity negates on SHKZG='X' while NETWR and WAVWR
#     already carry the credit sign; GM = NETWR - WAVWR.
#   * stock is ET_STOCK_DATA at LGORT 0001/0006, read on the exact date (the proc's default
#     P_LOCF_MAX_DAYS=0 - no carry-forward, so an unreported day is absent, not repeated).
#   * ACT stock alone also requires an active store in STORE_PLANT_MASTER; the LY branches do not.
#     That asymmetry is in the source and is kept.
#
# The article bridge is BRONZE.DIM_PRODUCT, not the proc's V_AKS_ART_MAJCAT, because only the
# former carries ARTICLE_NUMBER - and it has to be the same bridge the sale fact used or a report
# grouped by article would line two different vocabularies up against each other. Measured
# 12-Aug-2025 over all of VBRP: both bridges map Rs 6,19,30,068.29 of Rs 6,19,43,449.17, neither
# maps anything the other misses, and they disagree on MAJ_CAT for nothing at all. So the
# substitution costs no tie-out.
#
# IT TIES TO THE PENNY IN TOTAL, AND DELIBERATELY NOT PER CATEGORY. Measured, HB05, 01-Sep-2026:
# grand total LYSP Rs 11,28,908.04 here and Rs 11,28,908.04 in SLV_FCT_DAY_REF - exact. Per
# category it moves: M_JEANS reads Rs 36,264.52 against the table's Rs 38,738.78, and the
# Rs 2,474.26 is found intact under M_BLU_JEANS (Rs 1,475.22) and M_COL_JEANS (Rs 999.04).
#
# That is the LIVE master doing its job. The reference table froze each article's MAJ_CAT at the
# moment its loader ran; this report resolves the whole hierarchy live, from one row of one master
# (see PROD_KEY_MAP in sf_var_combined) - so a re-classified article files under the category it is
# in NOW. Matching the table per-category would mean reading the frozen stamp for Day Ref while
# reading the live one for sale, which would put the two halves of a single row on two different
# classifications. The total is what has to tie, and it does.
REF_CAL_TBL = "V2RETAIL.AKS_SILVER.SLV_LYSP_MASTER_PLANNING"
REF_VBRP = "V2RETAIL.BRONZE.SAP_VBRP"
REF_STOCK_TBL = "V2RETAIL.BRONZE.ET_STOCK_DATA"
REF_PLANT_TBL = "V2RETAIL.BRONZE.STORE_PLANT_MASTER"
REF_DIM_PROD = "V2RETAIL.BRONZE.DIM_PRODUCT"
# The proc's two storage locations. Not the report's stock tags - those are the day-wise stock
# fact's own, a different and much wider set. Narrowing here is what makes the number tie.
REF_STOCK_LGORT = ["0001", "0006"]
# VBRP stores the billing date as text in more than one shape; this is the proc's own coalesce.
REF_VBRP_DATE = ("COALESCE(TRY_TO_DATE(v.FKDAT_ANA, 'YYYYMMDD'), "
                 "TRY_TO_TIMESTAMP(v.FKDAT_ANA)::DATE)")

REF_MEASURES = list(base.REF_MEASURES) + ["LYSP_DAY_CONTRI"]
# HOW EACH ONE AGGREGATES ACROSS DAYS. The flows (sale, GM) SUM. The AVG_STK pair is a stock
# POSITION, so summing it across a window would give stock-days - the error the report's own stock
# block exists to avoid. It averages over the days that reported. Across the DIMENSION both sum;
# that is the inner step and it happens first.
_REF_AVG = {"ACT_AVG_STK_Q", "ACT_AVG_STK_V", "LYSP_AVG_STK_Q", "LYSP_AVG_STK_V",
            "LYSM_AVG_STK_Q", "LYSM_AVG_STK_V"}
# The three date families, and which column of the calendar spine each reads.
REF_KINDS = {"ACT": "CAL_DATE", "LYSP": "LYS_DATE", "LYSM": '"LYSM DATE"'}

# ── SALE PLAN: the Day Wise Plan's own distributed numbers, windowed like everything else ─────
#
# The AKS Day Wise Plan distributes a saved MONTH plan into calendar days, so it already has the
# shape this report wants: one row per day per store per category. WITH_STR_FINAL_V/_Q are the
# "with store" finals - the pair the Day Wise Plan grid itself shows and the pair weekly
# transfer-in reads (db-scripts/282, 342) - so a SALE_PLAN column here is the same number those
# already agree on, summed over a window instead of a fiscal week.
PLAN_TBL = "V2RETAIL.AKS_GOLD.GLD_MONTH_PLAN_DAY_WISE"
PLAN_LOG_TBL = "V2RETAIL.AKS_OPS.MONTH_PLAN_SAVE_LOG"
# The MONTH plan itself - the table the Month Plan Saved page reads. Only five of its ninety-odd
# measures were ever distributed into days, so anything else has to be landed on days here.
PLAN_MONTH_TBL = "V2RETAIL.AKS_GOLD.GLD_MONTH_PLAN_RESULT"
PLAN_MEASURES = ["SALE_PLAN_Q", "SALE_PLAN_V", "SALE_WITH_STR_Q", "SALE_WITH_STR_V"]

# TWO WAYS A PLAN MEASURE REACHES A DAY, and the difference is where the number already lives.
#
# DAY-NATIVE: the day-wise table carries the column already spread across the month's days
# (value x FINAL_DAY_CONTRI, done at Generate time), so the window just sums it. SALE_PLAN_Q/V
# keep their names rather than becoming WITH_STR_FINAL_* - nine saved reports and their published
# SILVER views name the column P_<WIN>__SALE_PLAN_V, and a rename would rewrite all of them.
PLAN_DAY_SRC = {"SALE_PLAN_Q": "WITH_STR_FINAL_Q", "SALE_PLAN_V": "WITH_STR_FINAL_V"}

# MONTH-SOURCED: the column exists only on the month plan, so it is joined on and multiplied by
# the day-wise row's own FINAL_DAY_CONTRI. That is the SAME curve the day-native pair was spread
# with, so a month-sourced column and SALE_PLAN_V are windowed identically and stay comparable.
#
# The join is 1:1 and cannot fan out: within one session GLD_MONTH_PLAN_RESULT is unique on
# PLAN_KEY (measured 12-Sep-2026: 2,298,366 rows = 2,298,366 distinct keys), and every one of the
# day-wise table's 303,030 Sep keys matches exactly one of them on plain equality - none of the
# seven key columns is ever NULL on either side.
#
# A key with FINAL_DAY_CONTRI NULL contributes NOTHING, exactly as it does for SALE_PLAN_V today.
# That is not a rounding matter: 195,373 of Sep-26's 328,338 store x category keys have no day
# contribution, so the day-wise total is 2,800,487,555.68 against the month plan's
# 3,253,589,075.60 - 13.9% of the plan has no day to sit on and is invisible to every window here.
# Spreading it evenly instead would invent a flat curve for those keys, so it is left out.
PLAN_MONTH_SRC = {"SALE_WITH_STR_Q": "SALE_WITH_STR_Q", "SALE_WITH_STR_V": "SALE_WITH_STR_V"}
PLAN_KEY = ["FY", "FY_MONTH", "ST_CD", "SEG", "DIV_CAT", "SUB_DIV", "MAJ_CAT"]

# THE PLAN STOPS AT THE CATEGORY. Its grain is ST_CD x SEG x DIV_CAT x SUB_DIV x MAJ_CAT x
# CAL_DATE - there is no article number in it, because nobody plans a colour in a size. So this
# block is emitted only when every grouped dimension is one the plan can actually resolve: its own
# four hierarchy levels, plus anything hanging off ST_CD (the store master and the plant type).
# Group the report by ARTICLE_NUMBER and the columns come back NULL rather than repeating the
# whole category against each of its articles or inventing a split - see PLAN_NOTE.
#
# Vocabulary verified 12-Sep-2026 against SILVER.VW_PRODUCT_MASTER: SEG 2/2, DIV_CAT 14/14,
# SUB_DIV 57/57 and MAJ_CAT 502/507 of the plan's distinct values match the master exactly, so
# these join the report's dimensions directly with no mapping table.
PLAN_OWN_DIMS = {"ST_CD": "ST_CD", "SEG": "SEG", "DIV": "DIV_CAT",
                 "SUB_DIV": "SUB_DIV", "MAJ_CAT": "MAJ_CAT"}
PLAN_DIMS = set(PLAN_OWN_DIMS) | set(base.STORE_ATTRS) | {base.PLANT_COL}
PLAN_NOTE = ("Sale Plan is planned at store x category. It is returned blank when the report "
             "groups or filters below that - pick ST_CD / SEG / DIV / SUB_DIV / MAJ_CAT or any "
             "store attribute.")

# WHICH SAVED PLAN. The db-scripts/342 rule, verbatim, because weekly transfer-in and the weekly
# purchase plan already read the plan this way and a third answer to "which plan is THE plan" is
# how two pages start quoting different numbers. STATUS NULL reads as ACCEPTED (pre-workflow
# sessions behave as before) and an explicit approval outranks every unreviewed session whenever
# it was saved. Without this the six sessions in the table would simply stack on top of each other.
PLAN_SESSION_SQL = f"""(SELECT d.SESSION_ID
      FROM (SELECT DISTINCT SESSION_ID FROM {PLAN_TBL}) d
      JOIN {PLAN_LOG_TBL} l ON l.SESSION_ID = d.SESSION_ID
     WHERE COALESCE(UPPER(TRIM(l.STATUS)), 'ACCEPTED') = 'ACCEPTED'
     ORDER BY IFF(UPPER(TRIM(l.STATUS)) = 'ACCEPTED', 0, 1) ASC, l.SAVED_AT DESC
     LIMIT 1)"""


def _plan_dim_expr(c):
    """Where a dimension comes from on the PLAN side - its own row, or the store masters."""
    if c in PLAN_OWN_DIMS:
        return f"f.{PLAN_OWN_DIMS[c]}"
    if c == base.PLANT_COL:
        return base.PLANT_FILT_EXPR
    return f"sm.{c}"


def _plan_joins(used):
    """The store masters, on the plan's ST_CD. Never the product view - the plan has no article."""
    sql = ""
    if any(c in base.STORE_ATTRS for c in used):
        sql += f" LEFT JOIN {base.STORE_TBL} sm ON TRIM(sm.ST_CD) = TRIM(f.ST_CD)"
    if base.PLANT_COL in used:
        sql += f" LEFT JOIN {base.plant_lookup_sql()} pt ON pt.ST_CD = TRIM(f.ST_CD)"
    return sql


# ── MONTH PLAN (360): the four monthly plans, read AS AT A PICKED MONTH ────────────────────────
#
# Everything above this line is a WINDOW over days. This block is not. The Space, Transfer In and
# Purchase plans are made once a MONTH and are never distributed into days - MTF_IN_PLAN's grain is
# (ST_CD, MAJ_CAT, MONTH_ID) and there is no day curve anywhere in it. So an "MTD" or "L7D" reading
# of a transfer-in quantity would be an invention, and the honest axis is the one the plan is
# actually written on: pick a MONTH and the column is that month's plan.
#
# That is why this has its own picker rather than joining the Sale Plan list. A Sale Plan column is
# one measure of one WINDOW; a Month Plan column is one measure of one MONTH, and the two axes are
# picked independently - a report can carry both.
#
# SOURCE: the Plan Live 360 SNAPSHOT, not the views behind it. db-scripts/357 measured one page of
# VW_PLAN_LIVE_360 at 4-5 s with the sort and the offset removed - the cost is BUILDING the view
# (a three-way join plus a UNION key spine over ~5M rows), paid on every read. A MIS report is also
# published as a SILVER view and pulled by the scheduled dumps, so that cost would be paid again on
# every one of them. The snapshot is the same numbers the Plan Live 360 page itself shows, which is
# the second reason to read it: a reader comparing the two pages must not find them disagreeing
# because one of them re-resolved a plan in between.
#
# The page owns the refresh button; nothing here rebuilds it. `monthSnapshot` in the catalogue
# carries the snapshot's timestamp so the builder can say which save these columns are from.
MPLAN_TBL = "V2RETAIL.AKS_GOLD.PLAN_LIVE_360_MAT"
MPLAN_RDC_TBL = "V2RETAIL.AKS_GOLD.PLAN_LIVE_360_RDC_MAT"
MPLAN_STATE_TBL = "V2RETAIL.AKS_OPS.PLAN_LIVE_360_STATE"

# The measures, in the Plan Live 360 grid's own order and under its own column names, so a number
# read here and a number read there are the same name as well as the same value.
#
# RAW UNITS. Every MTF quantity is stored in THOUSANDS and the 360 view multiplies it back by 1000
# (db-scripts/355 note (c)), so TRF_IN_STK_Q here is in pieces exactly as SPACE_DISP_Q and the sale
# plan are. Nothing is re-scaled in this file.
MPLAN_STORE_MEASURES = [
    "SALE_W_Q", "SALE_W_V", "SALE_WO_Q", "SALE_WO_V",
    "SPACE_DISP_Q",
    "TRF_SALE_Q", "TRF_COVER_SALE_Q", "TRF_DISP_CL_Q", "TRF_OP_STK", "TRF_IN_STK_Q",
    "TRF_CL_STK", "TRF_SHORT_Q", "TRF_EXCESS_Q", "TRF_COVER_DAY",
]
# The purchase plan. RDC x MAJ_CAT x MONTH and NOT spread across stores - 780 rows a month against
# transfer-in's 259,740. Allocating it by transfer-in share would produce a store-level "purchase
# quantity" nobody planned, so it keeps its own grain and blanks below it, exactly as the 360 page
# keeps it on a separate tab.
MPLAN_RDC_MEASURES = [
    "PP_BGT_PUR_Q", "PP_POS_PO_RAISED", "PP_NEG_PO_RAISED", "PP_DC_STK_Q", "PP_DC_CL_STK_Q",
    "PP_TTL_TRF_OUT_Q", "PP_CM_TRF_OUT_Q", "PP_DC_SHORT_Q", "PP_DC_EXCESS_Q", "PP_DEL_PEND_Q",
]
MONTH_MEASURES = MPLAN_STORE_MEASURES + MPLAN_RDC_MEASURES
# The picker's grouping. Four plans, named as the 360 page names them.
MONTH_MEASURE_GROUPS = {
    "Sale Plan": ["SALE_W_Q", "SALE_W_V", "SALE_WO_Q", "SALE_WO_V"],
    "Space Plan": ["SPACE_DISP_Q"],
    "Transfer In": ["TRF_SALE_Q", "TRF_COVER_SALE_Q", "TRF_DISP_CL_Q", "TRF_OP_STK",
                    "TRF_IN_STK_Q", "TRF_CL_STK", "TRF_SHORT_Q", "TRF_EXCESS_Q", "TRF_COVER_DAY"],
    "Purchase (RDC)": list(MPLAN_RDC_MEASURES),
}
# HOW EACH ONE AGGREGATES ACROSS THE DIMENSION. Every quantity and value SUMS - they are flows and
# stock positions at one month, and two categories' transfer-in adds up. COVER DAY does not: it is
# "how many days of cover this plan buys", a RATE, and summing it over 500 categories would produce
# a five-figure day count. It averages over the rows that carry one.
MPLAN_AVG = {"TRF_COVER_DAY"}
# COVER DAY IS EMPTY TODAY, and that is the source, not this block: MTF_IN_PLAN.COVER_DAY is NULL
# on all 2,337,660 of its rows across every month it holds (measured 14-Sep-2026), so the Plan Live
# 360 page's Cover Days column is blank as well. It is offered here for parity with that page - the
# day the transfer-in engine starts writing it, the column fills by itself.

# WHICH DIMENSIONS EACH HALF CAN RESOLVE, and the rule is the Sale Plan's rule for the same reason:
# the plan stops at the category and must not GUESS below it. Group by COLOR and the honest answer
# is a blank column, not the category's whole transfer-in stamped onto each of its colours.
#
# The store half knows ST_CD and MAJ_CAT of its own, and anything hanging off ST_CD through the
# store masters. It does NOT know SEG / DIV / SUB_DIV: unlike GLD_MONTH_PLAN_RESULT, the 360
# snapshot carries only MAJ_CAT, and deriving the parent levels here would mean a second, private
# answer to "which subdivision is this category in".
#
# Vocabulary measured 14-Sep-2026 against SILVER.VW_PRODUCT_MASTER: 512 of the snapshot's 520
# MAJ_CAT values match the live master; the eight that do not (HH_STEEL_CUTLERY, T_FUR_TOYS,
# CLN_FLOOR MOP, HF_QUILT, SI_LUDO, T_MT_PULL_ALONG_TOYS, CLN_P_DUSTPAN, CLN_NAPHTHALENE_BALLS)
# are categories the master no longer carries, and they simply find no row to join to.
MPLAN_OWN_DIMS = {"ST_CD": "ST_CD", "MAJ_CAT": "MAJ_CAT"}
MPLAN_DIMS = set(MPLAN_OWN_DIMS) | set(base.STORE_ATTRS) | {base.PLANT_COL}
# The purchase half has no store at all, so its resolvable set is its own three columns. RDC_NM is
# included because the snapshot carries the same two names the store master does (DH24 = FRKH,
# DW01 = KOL); the master's NULL-named stores simply find no purchase row, which is the truth.
MPLAN_RDC_OWN_DIMS = {"RDC_CD": "RDC_CD", "RDC_NM": "RDC_NM", "MAJ_CAT": "MAJ_CAT"}
MPLAN_RDC_DIMS = set(MPLAN_RDC_OWN_DIMS)
MONTH_NOTE = ("Month Plan is read at store x category from the Plan Live 360 snapshot. Sale, "
              "Space and Transfer In columns are returned blank when the report groups or filters "
              "below that - pick ST_CD / MAJ_CAT or any store attribute. Purchase has no store at "
              "all: it is planned at RDC x category and is blank unless the report groups only by "
              "RDC_CD / RDC_NM / MAJ_CAT.")

# ── WHICH MONTH. Relative to the report's anchor, or named outright ───────────────────────────
#
# RELATIVE tokens are the ones that survive being saved. A MIS report is published as a SILVER view
# and pulled by the scheduled dumps every month; a report pinned to 202609 would still be quoting
# September next March, and nobody would notice until someone reconciled it. CM is the calendar
# month of the report's anchor - the To date on screen, each grouped day when the report groups by
# DATE, and the previous month-end in a published view (base.MONTH_END_ANCHOR_SQL), which is the
# month-end close the business signs off.
#
# ABSOLUTE tokens - a plain YYYYMM - are for the report that genuinely is about one month: "the
# Oct-26 transfer-in plan". They freeze, and that is what they are for.
MONTH_OFFSETS = {"PM": -1, "CM": 0, "NM": 1, "M2": 2, "M3": 3}
MONTH_TOKENS = list(MONTH_OFFSETS)
_MONTH_ABS_RE = re.compile(r"^(?:19|20)\d{2}(?:0[1-9]|1[0-2])$")


def _month_id_expr(anchor, token, view_mode):
    """The MONTH_ID (YYYYMM) this token means for this anchor, as a literal or as SQL.

    An absolute token is already the answer. A relative one is a month offset from the anchor, and
    in view mode that has to stay an EXPRESSION - a published view takes no parameters, so the
    month has to re-resolve itself on every read exactly as the windows do.
    """
    if token not in MONTH_OFFSETS:
        return int(token)
    k = MONTH_OFFSETS[token]
    if view_mode:
        a = f"ADD_MONTHS({anchor}, {k})"
        return base.SqlExpr(f"(YEAR({a}) * 100 + MONTH({a}))")
    d = datetime.fromisoformat(str(anchor)).date()
    m = d.year * 12 + (d.month - 1) + k
    return (m // 12) * 100 + (m % 12) + 1


def _mplan_dim_expr(c, own):
    """Where a dimension comes from on a Month Plan row - the snapshot itself, or the store
    masters joined on its ST_CD. `own` is whichever half is being built."""
    if c in own:
        return f"f.{own[c]}"
    if c == base.PLANT_COL:
        return base.PLANT_FILT_EXPR
    return f"sm.{c}"


# ── WHICH MONTHS THE SNAPSHOT ACTUALLY HOLDS ──────────────────────────────────────────────────
#
# The picker lists the five relative tokens unconditionally - they are arithmetic on the anchor and
# need no data - and then the months the snapshot really has, so nobody ticks a month that could
# only ever come back blank. Measured 14-Sep-2026 that is 202607..202707, thirteen months.
#
# CACHED, because the catalogue is fetched on every page load of the builder and this is the only
# query in it. Two small reads (a 13-row GROUP BY and a one-row state table) against a snapshot
# that is rebuilt by hand every few days do not need to be re-asked every few seconds.
_MONTH_CACHE = {"at": 0.0, "months": [], "snapshot": None}
_MONTH_CACHE_TTL = 600


def _month_catalogue():
    """[{id, label}] for the months in the snapshot, plus when the snapshot was taken."""
    now = time.time()
    if _MONTH_CACHE["months"] and now - _MONTH_CACHE["at"] < _MONTH_CACHE_TTL:
        return _MONTH_CACHE["months"], _MONTH_CACHE["snapshot"]
    months, snap = [], None
    try:
        conn = base._conn()
        try:
            cur = conn.cursor()
            cur.execute(f"SELECT DISTINCT MONTH_ID FROM {MPLAN_TBL} ORDER BY 1")
            for (mid,) in cur.fetchall():
                mid = str(int(mid))
                months.append({"id": mid,
                               "label": f"{_MON_ABBR[int(mid[4:]) - 1]}-{mid[:4]}"})
            cur.execute(f"SELECT REFRESHED_AT, STATUS FROM {MPLAN_STATE_TBL} LIMIT 1")
            row = cur.fetchone()
            if row:
                snap = {"refreshedAt": base._fmt_str(row[0]), "status": row[1]}
        finally:
            conn.close()
    except Exception as e:                      # noqa: BLE001 - the picker degrades, the page does not
        # A catalogue that 500s would take the whole builder down with it, and the relative tokens
        # are still usable without this list. So the named months simply do not appear.
        logger.warning("month catalogue unavailable: %s", e)
        return [], None
    _MONTH_CACHE.update({"at": now, "months": months, "snapshot": snap})
    return months, snap


_MON_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


# ── PLAN STORE LIVE: the LIVE (approved) plans, one column per month the view HOLDS ───────────
#
# Asked for 22-Oct-2026 for DC-MJ and ST-MJ: VW_PLAN_STORE_LIVE (db-scripts/505, 506) - sale
# budget, gandola, display, transfer and purchase per store x MAJ_CAT x month - with the MONTHS
# RUNNING ACROSS and the column set growing by itself as months are synced.
#
# A DIFFERENT SOURCE FROM THE MONTH PLAN (360) BLOCK, and the two are kept apart on purpose. 360 is
# the Plan Live 360 snapshot (latest saves); this is the approved plans as at the last Plan Store
# Live Sync. Measured 22-Oct-2026 they disagree for the same month - Oct-26 sale ₹533 Cr in 360,
# NULL here because no Oct sale plan is approved - so one picker spanning both would put two
# answers to "the Oct plan" under one heading.
#
# THE MONTH AXIS IS DYNAMIC. A report saves `live_months` as either named months (YYYYMM, frozen)
# or one of two AUTO tokens that resolve against the months the view holds AT RUN TIME:
#   ALL   every month in the view
#   FWD   the current IST month and every month after it
# So a month that appears after the next Sync appends its columns with no edit to the report. A
# published SILVER view cannot grow by itself - its columns are fixed at CREATE - which is why the
# Sync on the Plan Store Live page calls /publish-live, republishing every report that uses this.
#
# RDC ACROSS (`live_rdc_split`). DC-MJ has no store column, so "which DC" is asked by putting each
# RDC beside the other: L_<month>_<RDC>__<measure>. The RDCs are the view's own RDC_CD values
# (identical to the MIS store master's, measured 22-Oct-2026: DH24 282 stores, DW01 236, NA 5,
# NULL 143 - the NULLs read as NA), narrowed to the RDC_CD values the report itself filters on.
#
# THE GRAIN STOPS AT THE CATEGORY, as both plan blocks before it do. The difference is that this
# one RESOLVES SEG / DIV / SUB_DIV, through a MAJ_CAT -> hierarchy map off the product master: all
# 463 of the view's categories that the master carries map to exactly ONE SEG, DIV and SUB_DIV
# (measured 22-Oct-2026), so rolling a category up cannot double count. The 40 it does not carry
# (M_HW_JKT_FS, M_HW_SWEATER_FS, ... ≈4% of sale budget) keep their own rows with a blank
# hierarchy, through the FULL OUTER JOIN that stitches every block - nothing is dropped.
#
# ART_TYPE IS A SCOPE, NOT A GRAIN. Every merchandise report carries an ART_TYPE filter, and both
# older plan blocks blank themselves on it - which is why ST-MJ's Sale Plan columns have always
# been empty. Here it narrows the CATEGORIES instead: a category is in when the master has at
# least one article of a picked type under it, or when the master does not carry it at all. Any OTHER filter below the category still blanks
# the block, because that one really would be a guess.
LIVE_TBL = "V2RETAIL.AKS_GOLD.VW_PLAN_STORE_LIVE"
LIVE_STATE_TBL = "V2RETAIL.AKS_OPS.PLAN_STORE_LIVE_STATE"
# The view's own names (db-scripts/506), in its own order. Raw units - pieces and rupees.
# AUTO_FIX_L7D / _MTD / _L30D: Auto Sale Live AUTO FIX per reference block (db-scripts/553, 17-Nov-2026,
# asked for the V2Pulse MRST = ST-MJ Explorer, which reads the st-mj report).
# SALE_V_RXL_CAP / SALE_Q_RXL_CAP: Auto Sale Live RXL-cap sale (value in Rs), db-scripts/591, 26-Nov-2026.
# GANDOLA / DISPLAY / DISPLAY_V / ST_MODEL_FIX: Master Data > Store BGT Fix (AKS_SILVER.SLV_STORE_BGT_FIX
# BGT_FIX / BGT_DISP_Q / BGT_DISP_V / ST_MODEL_FIX) since db-scripts/594, 30-Nov-2026 - blank for the
# months that table does not hold (was Fixture Core / Fix Override, DISPLAY_V = DISPLAY x budget ASP).
LIVE_MEASURES = ["SALE_BGT_Q", "SALE_BGT_V", "GANDOLA", "DISPLAY", "DISPLAY_V", "ST_MODEL_FIX",
                 "TRANSFER_QTY", "PURCHASE_QTY",
                 "AUTO_FIX_L7D", "AUTO_FIX_MTD", "AUTO_FIX_L30D", "SALE_V_RXL_CAP", "SALE_Q_RXL_CAP"]
LIVE_AUTO = {"ALL": "All months in the view", "FWD": "Current month onwards"}
LIVE_OWN_DIMS = {"ST_CD": "ST_CD", "MAJ_CAT": "MAJ_CAT"}
# SSN rides the same category map (asked 05-Nov-2026 for ST-MJ, which groups by it): every one of
# the 479 categories carrying a Nov-26 sale budget maps to exactly ONE SSN in the product master
# (measured 05-Nov-2026; 5 of the master's 1,898 categories span two, none of them planned), so a
# store x category plan number lands on one SSN row and never repeats. MIN, as for the rest, keeps a
# category that ever gained a second season on one fixed row rather than double counting it.
LIVE_HIER_DIMS = {"SEG": "SEGMENT", "DIV": "DIVISION", "SUB_DIV": "SUB_DIVISION", "SSN": "SSN"}
LIVE_DIMS = (set(LIVE_OWN_DIMS) | set(LIVE_HIER_DIMS) | set(base.STORE_ATTRS)
             | {base.PLANT_COL})
# The filters it narrows by rather than blanking on - see ART_TYPE above.
LIVE_SCOPE_DIMS = {"ART_TYPE"}
LIVE_RDC_EXPR = "COALESCE(NULLIF(TRIM(f.RDC_CD), ''), 'NA')"
LIVE_NOTE = ("Plan Store Live is planned at store x category. SEG / DIV / SUB_DIV / SSN are read off the "
             "category; anything finer (article, colour, size, vendor ...) blanks these columns. "
             "ART_TYPE narrows the categories instead of blanking.")

# ── DISP VS SALE: fixture, display and sale GAPS per month, from VW_MIS_DISP_VS_SALE ────────────
#
# Asked for 22-Oct-2026 for ST-MJ: the gaps the MIS > Disp vs Sale page shows (db-scripts/511,
# routes/akash/dispVsSale.js) as columns beside the report's sale and stock. Same axis as Plan Store
# Live - one column per MONTH across, ALL / FWD / named - and the same block underneath (_mv_block),
# so the two cannot differ in how they join, filter or scope a category.
#
# THE VIEW'S OWN SEG / DIV / SUB_DIV ARE NOT READ. It gives 526 hierarchy combinations to 502
# categories, 66 of them not the master's (22-Oct-2026), so grouping on them would put one category
# on two rows next to a sale side that resolves it once. The master map is used, as for Plan Store
# Live.
#
# A % IS RECOMPUTED, NEVER SUMMED: gap / base * 100 over the group's own totals - which at the
# view's own grain (store x category) is the view's number, and above it is the only correct one.
# FINAL_DENSITY likewise: AUTO_DISP_Q / AUTO_FIX, since the view builds one from the other.
#
# SALE VALUE COMES OUT OF THE VIEW IN LAKHS (FINAL_V / 100000) and goes back to RUPEES here, so it
# meets the report's other value columns, and the page's K / L toggle, in one unit.
#
# ST_INSTALLED_FIX IS NOT OFFERED. It is a STORE total repeated on every category row, so it does
# not add up across categories, and a column that is only right when grouped by store and nothing
# else would be wrong on most reports this builder makes.
DVS_TBL = "V2RETAIL.AKS_GOLD.VW_MIS_DISP_VS_SALE"
_DVS_SUMS = ["CURR_FIX", "MODEL_FIX", "LYSP_FIX", "AUTO_FIX",
             "CURR_MODEL_GAP", "CURR_AUTO_GAP", "CURR_LYSP_GAP",
             "CURR_DISP_Q", "MODEL_DISP_Q", "LYSP_DISP_Q", "AUTO_DISP_Q", "BGT_DISP_Q",
             "CURR_MODEL_DISP_GAP", "CURR_AUTO_DISP_GAP", "CURR_LYSP_DISP_GAP", "DISP_GAP_Q",
             "BGT_SALE_Q", "AUTO_SALE_Q", "SALE_GAP_Q"]
_DVS_LAKH = ["BGT_SALE_V", "AUTO_SALE_V", "SALE_GAP_V"]
# measure -> (numerator, denominator, scale) over the summed columns above
_DVS_RATIO = {
    "CURR_MODEL_GAP_PCT": ("CURR_MODEL_GAP", "MODEL_FIX", 100),
    "CURR_AUTO_GAP_PCT": ("CURR_AUTO_GAP", "AUTO_FIX", 100),
    "CURR_LYSP_GAP_PCT": ("CURR_LYSP_GAP", "LYSP_FIX", 100),
    "FINAL_DENSITY": ("AUTO_DISP_Q", "AUTO_FIX", 1),
    "CURR_MODEL_DISP_GAP_PCT": ("CURR_MODEL_DISP_GAP", "MODEL_DISP_Q", 100),
    "CURR_AUTO_DISP_GAP_PCT": ("CURR_AUTO_DISP_GAP", "AUTO_DISP_Q", 100),
    "CURR_LYSP_DISP_GAP_PCT": ("CURR_LYSP_DISP_GAP", "LYSP_DISP_Q", 100),
    "DISP_GAP_PCT": ("DISP_GAP_Q", "AUTO_DISP_Q", 100),
    "SALE_GAP_Q_PCT": ("SALE_GAP_Q", "AUTO_SALE_Q", 100),
    "SALE_GAP_V_PCT": ("SALE_GAP_V", "AUTO_SALE_V", 100),
}
# The picker's grouping, in the page's own order.
DVS_MEASURE_GROUPS = {
    "Fixtures": ["CURR_FIX", "MODEL_FIX", "LYSP_FIX", "AUTO_FIX",
                 "CURR_MODEL_GAP", "CURR_MODEL_GAP_PCT", "CURR_AUTO_GAP", "CURR_AUTO_GAP_PCT",
                 "CURR_LYSP_GAP", "CURR_LYSP_GAP_PCT", "FINAL_DENSITY"],
    "Display": ["CURR_DISP_Q", "MODEL_DISP_Q", "LYSP_DISP_Q", "AUTO_DISP_Q", "BGT_DISP_Q",
                "CURR_MODEL_DISP_GAP", "CURR_MODEL_DISP_GAP_PCT",
                "CURR_AUTO_DISP_GAP", "CURR_AUTO_DISP_GAP_PCT",
                "CURR_LYSP_DISP_GAP", "CURR_LYSP_DISP_GAP_PCT", "DISP_GAP_Q", "DISP_GAP_PCT"],
    "Sale": ["BGT_SALE_Q", "AUTO_SALE_Q", "SALE_GAP_Q", "SALE_GAP_Q_PCT",
             "BGT_SALE_V", "AUTO_SALE_V", "SALE_GAP_V", "SALE_GAP_V_PCT"],
}
DVS_MEASURES = [m for g in DVS_MEASURE_GROUPS.values() for m in g]
DVS_NOTE = ("Disp vs Sale is read at store x category for each month. Gap % and density are "
            "recomputed on the group's totals, never summed. Sale value is in rupees.")

# ── AUTO SALE (GEN-ART x COLOUR): the APPROVED Auto Sale Gen-Art Colour plan per month ─────────
#
# Asked for 03-Nov-2026: VW_AUTO_GENCLR_SLIM_LIVE (db-scripts/540; routes/akash/autoSaleGenClr.js)
# - AUTO_SALE_QTY of the approved run per month - as columns beside the report's sale and stock,
# on the same dynamic month axis (ALL / FWD / named) and the same block (_mv_block) as Plan Store
# Live and Disp vs Sale.
#
# THE GRAIN IS STORE x GENERIC ARTICLE x NEW_COLOR_CODE. The view's CLR is the product master's
# NEW_COLOR_CODE: all 4,153 (gen-art, CLR) pairs match it, against 1,142 for COLOR_CODE and 11 for
# COLOR (measured 03-Nov-2026). So it is offered as the NEW_COLOR_CODE dimension.
#
# RAW COLOR IS NOT RESOLVED. 89 of those pairs (8 % of the quantity) carry two or three COLORs under
# one NEW_COLOR_CODE, and splitting a plan quantity across them would be a guess - so COLOR, like
# the article, size or vendor, blanks the columns. Group by NEW_COLOR_CODE for colour rows.
#
# GEN_ART_DESC is the parent article's own description - the SAME lookup the sale side's `gp`
# join makes, so the two halves of a row cannot disagree on it. MAJ_CAT is the view's; SEG / DIV /
# SUB_DIV come off the master map, as for the other two blocks. MONTH_YEAR is text ('NOV-2026');
# the derived table gives it the MONTH_ID (YYYYMM) every month-view block keys on. Raw pieces.
ASG_TBL = ("(SELECT ST_CD, MAJ_CAT, TRY_TO_NUMBER(GEN_ART_NUMBER) GEN_ART_NUMBER, "
           "NVL(NULLIF(TRIM(CLR), ''), 'NA') NEW_COLOR_CODE, AUTO_SALE_QTY, "
           "TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) MONTH_ID "
           "FROM V2RETAIL.AKS_GOLD.VW_AUTO_GENCLR_SLIM_LIVE)")
ASG_MEASURES = ["AUTO_SALE_QTY"]
# dimension -> SQL over the source row `f` (and any alias its join below defines)
ASG_OWN_DIMS = {"GEN_ART_NUMBER": "f.GEN_ART_NUMBER", "NEW_COLOR_CODE": "f.NEW_COLOR_CODE",
                "GEN_ART_DESC": "gp.GEN_ART_DESC"}
ASG_OWN_JOINS = [({"GEN_ART_DESC"}, (
    " LEFT JOIN (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) GEN_ART_NUMBER, "
    f"ARTICLE_DESCRIPTION AS GEN_ART_DESC FROM {base.PROD_TBL} "
    "WHERE TRY_TO_NUMBER(ARTICLE_NUMBER) = TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) "
    "QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) "
    "ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1) gp "
    "ON gp.GEN_ART_NUMBER = f.GEN_ART_NUMBER"))]
ASG_NOTE = ("Auto Sale is the approved Gen-Art Colour plan, read at store x generic article x "
            "NEW_COLOR_CODE for each month. Group by NEW_COLOR_CODE (not COLOR) for colour rows; "
            "anything finer (article, COLOR, size, vendor ...) blanks these columns.")

# ── AUTO SALE LIVE: the APPROVED Auto Sale plan per month, store x category ───────────────────
#
# Asked for 03-Nov-2026 for ST-MJ: VW_AUTO_SALE_LIVE (routes/akash/autoSaleNew.js) - one approved
# run per MONTH_YEAR, one row per store x MAJ_CAT x month (measured 03-Nov-2026: 304,721 rows and
# as many store-category keys per month, so nothing below double counts). Same month axis and
# block (_mv_block) as Plan Store Live and Disp vs Sale; same grain, so it fills wherever they do.
#
# ONLY COLUMNS THAT ADD UP are offered - the Auto Sale page's own Level-view plan list
# (ASN_LV_PLAN), the run's FINAL / AUTO totals and the 18 Transfer In quantities less the two day
# counts. Ratios (GR %, ACH %, density, PSF, ASP), day counts and the as-of reference actuals
# (L-7 / MTD / L-30 - the report's own sale already says those) are left out.
#
# THE SHEET'S VALUE COLUMNS ARE STORED IN LAKHS (db-scripts/464) and go back to RUPEES here, so
# they meet the report's other value columns, and the page's K / L toggle, in one unit. FINAL_V
# and AUTO_V are already rupees. Base-month-only columns are NULL on later months, as on the page.
AUS_TBL = ("(SELECT *, TO_NUMBER(TO_CHAR(MONTH_DATE, 'YYYYMM')) MONTH_ID "
           "FROM V2RETAIL.AKS_GOLD.VW_AUTO_SALE_LIVE)")
_AUS_LAKH = {"SALE_V_RXL_CAP", "BTM_UP_RXL", "BGT_SALE_V", "BGT_SALE_V_PD", "TTL_MONTH_SALE_V",
             "TTL_REM_SALE_V", "AUTO_SALE_V_PD", "REM_BGT_SALE_V", "FINAL_REM_AVG_V",
             "FINAL_MONTH_AVG_V"}
AUS_MEASURE_GROUPS = {
    "Final / Auto": ["SALE_Q_RXL_CAP", "SALE_V_RXL_CAP", "FINAL_Q", "FINAL_V", "AUTO_Q", "AUTO_V",
                     "BTM_UP_RXL", "ALGO_SALES_Q"],
    "Budget": ["BGT_SALE_Q", "BGT_SALE_V", "BGT_SALE_Q_PD", "BGT_SALE_V_PD"],
    "Month / REM / per day": ["TTL_MONTH_SALE_Q", "TTL_MONTH_SALE_V", "TTL_REM_SALE_Q",
                              "TTL_REM_SALE_V", "AUTO_SALE_Q_PD", "AUTO_SALE_V_PD",
                              "REM_BGT_SALE_Q", "REM_BGT_SALE_V", "FINAL_REM_AVG_Q",
                              "FINAL_REM_AVG_V", "FINAL_MONTH_AVG_Q", "FINAL_MONTH_AVG_V"],
    "Transfer In": ["OP_STOCK", "BGT_DISP_CL", "MBQ", "COVER_SALE_QTY", "NT_ACT_QTY", "NET_BGT_CF",
                    "CM_SALE", "CM1_SALE", "CM2_SALE", "TRF_IN_QTY", "DC_MBQ", "BGT_CL_STOCK",
                    "BGT_NT_ACT", "NET_CL_STOCK", "EXCESS", "SHORT"],
}
AUS_MEASURES = [m for g in AUS_MEASURE_GROUPS.values() for m in g]
AUS_NOTE = ("Auto Sale Live is the approved Auto Sale plan, read at store x category for each month. "
            "SEG / DIV / SUB_DIV are read off the category; anything finer (article, colour, size, "
            "vendor ...) blanks these columns. Values are in rupees.")

# ── AUTO SALE VENDOR GRID: the APPROVED vendor sub-grid plan per month ─────────────────────────
#
# Asked for 03-Nov-2026 for ST-MJ-MERGE-VND: VW_AUTO_SALE_GRID_VND_LIVE (db-scripts/536) - the
# Auto Sale Sub-Grid at GRID_LEVEL 'VND', one approved run per month - on the same month axis and
# block (_mv_block) as the blocks above.
#
# THE GRAIN IS STORE x CATEGORY x VENDOR_CODE. GRID_VALUE is the product master's VENDOR_CODE
# (autoSaleGrid.js, 99 % sale-weighted; 1,610 of the Nov-26 run's 1,620 values, 03-Nov-2026).
# Every one of those vendors carries exactly ONE VENDOR_NAME, MERGE_VENDOR_CODE and
# MERGE_VENDOR_NAME in the master, so those four resolve through one vendor map and a merge
# vendor is an exact roll-up of its vendors - never a split. The 10 vendors the master does not
# carry (1 % of the quantity) keep their rows with the names blank. Anything finer (article,
# colour, size ...) blanks the columns.
#
# SALE_V_RXL_CAP is stored in LAKHS (the engine's sheet unit, as VW_AUTO_SALE_LIVE) and goes back
# to rupees here. MONTH_YEAR is text ('NOV-2026'); the derived table gives it the MONTH_ID.
VND_TBL = ("(SELECT ST_CD, MAJ_CAT, NVL(NULLIF(TRIM(GRID_VALUE), ''), 'NA') VENDOR_CODE, "
           "SALE_V_RXL_CAP, SALE_Q_RXL_CAP, "
           "TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) MONTH_ID "
           "FROM V2RETAIL.AKS_GOLD.VW_AUTO_SALE_GRID_VND_LIVE)")
VND_MEASURES = ["SALE_V_RXL_CAP", "SALE_Q_RXL_CAP"]
VND_OWN_DIMS = {"VENDOR_CODE": "f.VENDOR_CODE", "VENDOR_NAME": "vm.VENDOR_NAME",
                "MERGE_VENDOR_CODE": "vm.MERGE_VENDOR_CODE",
                "MERGE_VENDOR_NAME": "vm.MERGE_VENDOR_NAME"}
VND_OWN_JOINS = [({"VENDOR_NAME", "MERGE_VENDOR_CODE", "MERGE_VENDOR_NAME"}, (
    " LEFT JOIN (SELECT NVL(NULLIF(TRIM(VENDOR_CODE), ''), 'NA') VENDOR_CODE, "
    "MIN(VENDOR_NAME) VENDOR_NAME, MIN(MERGE_VENDOR_CODE) MERGE_VENDOR_CODE, "
    f"MIN(MERGE_VENDOR_NAME) MERGE_VENDOR_NAME FROM {base.PROD_TBL} "
    "GROUP BY 1) vm ON vm.VENDOR_CODE = f.VENDOR_CODE"))]
VND_NOTE = ("Auto Sale Vendor is the approved vendor grid, read at store x category x vendor for each "
            "month. VENDOR_CODE / NAME and MERGE_VENDOR_CODE / NAME resolve (a merge vendor is an "
            "exact roll-up); anything finer (article, colour, size ...) blanks these columns.")

# ── AUTO SALE YARN GRID: the APPROVED yarn (fabric MVGR) sub-grid plan per month ──────────────
#
# Asked for 03-Nov-2026 for ST-MJ-FAB-MVGR1: VW_AUTO_SALE_GRID_YRN_LIVE (db-scripts/536), GRID_LEVEL
# 'YRN', on the same month axis and block as the blocks above.
#
# THE GRAIN IS STORE x CATEGORY x M_FAB_MAIN_MVGR_2. GRID_VALUE is the master's M_FAB_MAIN_MVGR_2
# (autoSaleGrid.js; 99.6 % of the Nov-26 run's quantity matches it, 72 % M_FAB_MAIN_MVGR_1,
# 03-Nov-2026). MVGR_1 IS NOT RESOLVED: within a category 154 MVGR_2 values (4.5 % of the
# quantity) sit under more than one MVGR_1, so a roll-up to it would be a split - it blanks the
# columns like any other finer dimension. Value in lakhs -> rupees, as the vendor grid.
YRN_TBL = ("(SELECT ST_CD, MAJ_CAT, NVL(NULLIF(TRIM(GRID_VALUE), ''), 'NA') M_FAB_MAIN_MVGR_2, "
           "SALE_V_RXL_CAP, SALE_Q_RXL_CAP, "
           "TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) MONTH_ID "
           "FROM V2RETAIL.AKS_GOLD.VW_AUTO_SALE_GRID_YRN_LIVE)")
YRN_OWN_DIMS = {"M_FAB_MAIN_MVGR_2": "f.M_FAB_MAIN_MVGR_2"}
YRN_NOTE = ("Auto Sale Yarn is the approved yarn grid, read at store x category x M_FAB_MAIN_MVGR_2 "
            "for each month. Group by M_FAB_MAIN_MVGR_2 (not MVGR_1 - it does not roll up cleanly); "
            "anything finer (article, colour, size, vendor ...) blanks these columns.")

# ── AUTO SALE FIT GRID: the APPROVED fit sub-grid plan per month ──
#
# Asked for 03-Nov-2026: VW_AUTO_SALE_GRID_FIT_LIVE (db-scripts/536), GRID_LEVEL 'FIT', on the
# same month axis and block as the yarn and vendor grids. THE GRAIN IS STORE x CATEGORY x M_FIT:
# GRID_VALUE is the master's M_FIT (autoSaleGrid.js; 98.5 % of the Nov-26 run's quantity matches it per category, 19 % of it 'NA' - a blank fit is 'NA' on both sides, 03-Nov-2026). Anything finer blanks the columns. Value in lakhs -> rupees.
FIT_TBL = ("(SELECT ST_CD, MAJ_CAT, NVL(NULLIF(TRIM(GRID_VALUE), ''), 'NA') M_FIT, "
           "SALE_V_RXL_CAP, SALE_Q_RXL_CAP, "
           "TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) MONTH_ID "
           "FROM V2RETAIL.AKS_GOLD.VW_AUTO_SALE_GRID_FIT_LIVE)")
FIT_OWN_DIMS = {"M_FIT": "f.M_FIT"}
FIT_NOTE = ("Auto Sale Fit is the approved fit grid, read at store x category x M_FIT "
            "for each month. Anything finer (article, colour, size, vendor ...) blanks these columns.")

# ── AUTO SALE COLOUR GRID: the APPROVED colour sub-grid plan per month ──
#
# Asked for 03-Nov-2026: VW_AUTO_SALE_GRID_CLR_LIVE (db-scripts/536), GRID_LEVEL 'CLR', on the
# same month axis and block as the yarn and vendor grids. THE GRAIN IS STORE x CATEGORY x COLOR_CODE:
# GRID_VALUE is the master's COLOR_CODE (autoSaleGrid.js; 98.9 % of the Nov-26 run's quantity matches it per category, against 18 % for NEW_COLOR_CODE and far less for raw COLOR, 03-Nov-2026) - so group by COLOR_CODE, not COLOR. Anything finer blanks the columns. Value in lakhs -> rupees.
CLR_TBL = ("(SELECT ST_CD, MAJ_CAT, NVL(NULLIF(TRIM(GRID_VALUE), ''), 'NA') COLOR_CODE, "
           "SALE_V_RXL_CAP, SALE_Q_RXL_CAP, "
           "TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) MONTH_ID "
           "FROM V2RETAIL.AKS_GOLD.VW_AUTO_SALE_GRID_CLR_LIVE)")
CLR_OWN_DIMS = {"COLOR_CODE": "f.COLOR_CODE"}
CLR_NOTE = ("Auto Sale Colour is the approved colour grid, read at store x category x COLOR_CODE "
            "for each month. Anything finer (article, colour, size, vendor ...) blanks these columns.")

# ── BUDGET GRID SALE + DISPLAY: the LIVE grid budget per month, at SEVEN grid levels ───────────
#
# Asked for 08-Dec-2026, first for ST-MJ-CLR (colour), then for every level: the seven Grid Sale +
# Disp Plan Live views (AKS_GOLD.VW_GRID_SALE_DISP_<LVL>_LIVE, db-scripts/591) - budget grid SALE
# and DISPLAY, quantity and value, per store x MAJ_CAT x <grid value> x month - beside the report's
# sale and stock, on the same month axis (ALL / FWD / named) and block (_mv_block) as the grids
# above. The user picks the LEVELS, the KPIs and the months; each picked level is its own block and
# its own columns, B_<YYYYMM>_<LVL>__<measure>.
#
# EACH LEVEL FILLS WHERE ITS ROWS CAN: at store x category (every level sums to the category
# budget) and when the report groups by that level's own dimension. Group ST-MJ-CLR by
# NEW_COLOR_CODE and only the CLR level fills; the size grid there would be a guess, so it blanks.
#
# THE GRID VALUE -> MASTER COLUMN, measured 08-Dec-2026 on the Dec-26 sale budget, within category:
#   RNG_SEG  RANGE_SEGMENT (REG_SEG)  98.7 %     SZ   SIZE_1                       99.9 %
#   MVGR1    M_FAB_MAIN_MVGR_1        97 %       FIT  M_FIT       62 % + 38 % blank
#   MVGR2    M_FAB_MAIN_MVGR_2  77 % + 24 % blank CLR  NEW_COLOR_CODE              100 %
#   VND      VENDOR_CODE              99.1 %  (+ VENDOR_NAME / MERGE_VENDOR_* through the vendor map)
# The size grid covers fewer categories (1.08 Cr of the 1.37 Cr pcs) - a category it does not plan
# reads blank at size level, which is the truth.
#
# BLANK MEANS WHAT THE SALE SIDE MEANS. The sale side groups the master's raw value, and the master
# writes "none" as '' for RANGE_SEGMENT / MVGR / FIT but as NULL for NEW_COLOR_CODE / VENDOR_CODE;
# the grid writes it as 'NA' (or NULL). So each level maps the grid's 'NA' / '' / NULL to the
# master's own blank, and a blank budget lands on the same row as its blank sale.
#
# MEASURED ON ST-MJ-CLR's OWN FILTERS (CLR level, Dec-26): budget 1.364 Cr pcs against the view's
# 1.365 Cr (the rest is inactive / non-STORE stores); no sale row disagrees with its budget row on
# SEG / DIV / SUB_DIV / SSN, so nothing splits. RUPEES ALREADY (Nov-26 sale budget ₹527 Cr) -
# nothing is re-scaled. One row per key and month in each view, so summing cannot double count.
GSD_MEASURES = ["BGT_SALE_Q", "BGT_SALE_V", "BGT_DISP_Q", "BGT_DISP_V"]
# level -> (view suffix, grid column, report dimension, master blank: '' or NULL, label)
GSD_LEVELS = {
    "RNG_SEG": ("RNG_SEG", "RNG_SEG", "REG_SEG", "''", "Range Segment"),
    "MVGR1": ("MVGR1", "MVGR1", "M_FAB_MAIN_MVGR_1", "''", "Fab MVGR-1"),
    "MVGR2": ("MVGR2", "MVGR2", "M_FAB_MAIN_MVGR_2", "''", "Fab MVGR-2"),
    "SZ": ("SZ", "SZ", "SIZE_1", "''", "Size"),
    "FIT": ("FIT", "FIT", "M_FIT", "''", "Fit"),
    "CLR": ("CLR", "CLR", "NEW_COLOR_CODE", "NULL", "Colour"),
    "VND": ("VND", "VND", "VENDOR_CODE", "NULL", "Vendor"),
}


def _gsd_tbl(lvl):
    view, col, dim, blank, _l = GSD_LEVELS[lvl]
    return (f"(SELECT ST_CD, MAJ_CAT, IFF(NULLIF(NULLIF(TRIM({col}), ''), 'NA') IS NULL, {blank}, "
            f"TRIM({col})) {dim}, BGT_SALE_Q, BGT_SALE_V, BGT_DISP_Q, BGT_DISP_V, "
            f"TO_NUMBER(TO_CHAR(MONTH_DATE, 'YYYYMM')) MONTH_ID "
            f"FROM V2RETAIL.AKS_GOLD.VW_GRID_SALE_DISP_{view}_LIVE "
            # No grid value AND no budget is not a plan, only an empty row (the size view has
            # 88,306 of them in Dec-26, all zero) - so it is skipped. A zero against a value stays.
            f"WHERE NOT ({col} IS NULL AND NVL(BGT_SALE_Q, 0) = 0 AND NVL(BGT_SALE_V, 0) = 0 "
            f"AND NVL(BGT_DISP_Q, 0) = 0 AND NVL(BGT_DISP_V, 0) = 0))")


# SIZE -> NEW_SIZE_DESC (09-Dec-2026, ST-MJ-SZ groups by NEW_SIZE_DESC, not SIZE_1, so its Budget
# Grid and Auto Sale size columns came out blank). In the product master every SIZE1 maps to exactly
# ONE NEW_SIZE_DESC (921 sizes, 0 with two, 0 blank - measured 09-Dec-2026), so the size grid rolls
# up to it exactly; 99.9 % of the Dec-26 auto quantity finds its size there. Same raw column the
# report rows read (pv.NEW_SIZE_DESC), so the keys match.
SZ_OWN_DIMS = {"SIZE_1": "f.SIZE_1", "NEW_SIZE_DESC": "szm.NEW_SIZE_DESC"}
SZ_OWN_JOINS = [({"NEW_SIZE_DESC"}, (
    " LEFT JOIN (SELECT UPPER(TRIM(SIZE1)) SIZE_1, MIN(NEW_SIZE_DESC) NEW_SIZE_DESC "
    f"FROM {base.PROD_TBL} WHERE NULLIF(TRIM(SIZE1), '') IS NOT NULL "
    "GROUP BY 1) szm ON szm.SIZE_1 = UPPER(f.SIZE_1)"))]

# COLOUR, the same way (09-Dec-2026, ST-MJ-CLR / DC-MJ-CLR group by NEW_COLOR_CODE and NEW_COLOR_DESC).
# Measured 09-Dec-2026 in the product master: every COLOR_CODE maps to exactly ONE NEW_COLOR_CODE
# (745 codes, 0 with two, 0 blank) and every NEW_COLOR_CODE to ONE NEW_COLOR_DESC (203, 0 with two,
# 0 blank) - so both roll-ups are exact. The Budget Grid plans on NEW_COLOR_CODE and only needs the
# description; the Auto Sale (Ajay) grid plans on COLOR_CODE and needs both.
_CLR_MAP = ("SELECT UPPER(TRIM(COLOR_CODE)) COLOR_CODE, MIN(NEW_COLOR_CODE) NEW_COLOR_CODE, "
            f"MIN(NEW_COLOR_DESC) NEW_COLOR_DESC FROM {base.PROD_TBL} "
            "WHERE NULLIF(TRIM(COLOR_CODE), '') IS NOT NULL GROUP BY 1")
ASA_CLR_OWN_DIMS = {"COLOR_CODE": "f.COLOR_CODE", "NEW_COLOR_CODE": "clm.NEW_COLOR_CODE",
                    "NEW_COLOR_DESC": "clm.NEW_COLOR_DESC"}
ASA_CLR_OWN_JOINS = [({"NEW_COLOR_CODE", "NEW_COLOR_DESC"}, (
    f" LEFT JOIN ({_CLR_MAP}) clm ON clm.COLOR_CODE = UPPER(f.COLOR_CODE)"))]
GSD_CLR_OWN_DIMS = {"NEW_COLOR_CODE": "f.NEW_COLOR_CODE", "NEW_COLOR_DESC": "ncm.NEW_COLOR_DESC"}
GSD_CLR_OWN_JOINS = [({"NEW_COLOR_DESC"}, (
    " LEFT JOIN (SELECT UPPER(TRIM(NEW_COLOR_CODE)) NEW_COLOR_CODE, MIN(NEW_COLOR_DESC) NEW_COLOR_DESC "
    f"FROM {base.PROD_TBL} WHERE NULLIF(TRIM(NEW_COLOR_CODE), '') IS NOT NULL "
    "GROUP BY 1) ncm ON ncm.NEW_COLOR_CODE = UPPER(TRIM(f.NEW_COLOR_CODE))"))]


def _grid_joins(lvl, src):
    """The master joins a grid level needs to roll up to its related columns."""
    if lvl == "VND":
        return VND_OWN_JOINS
    if lvl == "SZ":
        return SZ_OWN_JOINS
    if lvl == "CLR":
        return ASA_CLR_OWN_JOINS if src == "asa" else GSD_CLR_OWN_JOINS
    return []


def _gsd_own(lvl):
    dim = GSD_LEVELS[lvl][2]
    if lvl == "VND":
        return dict(VND_OWN_DIMS)
    if lvl == "SZ":
        return dict(SZ_OWN_DIMS)
    if lvl == "CLR":
        return dict(GSD_CLR_OWN_DIMS)
    return {dim: f"f.{dim}"}


GSD_KEYS = [f"gsd_{lvl.lower()}" for lvl in GSD_LEVELS]
GSD_NOTE = ("Budget Grid is the live grid budget (sale and display), one block per grid level, read "
            "at store x category x that level's value for each month. Every level fills at store x "
            "category; below it, a level fills only when the report groups by its own column "
            "(REG_SEG, M_FAB_MAIN_MVGR_1/2, SIZE_1 or NEW_SIZE_DESC, M_FIT, NEW_COLOR_CODE / NEW_COLOR_DESC, VENDOR_CODE). Values in rupees.")

# ── AUTO SALE (AJAY): the approved Auto Sale run per month, at category and SEVEN grid levels ───
#
# Asked for 08-Dec-2026 beside the Budget Grid: the nine VW_AUTO_SALE_AJAY_* views (AKS_GOLD,
# db-scripts/609) - category (VW_AUTO_SALE_AJAY_AUTO_LIVE) and one per grid level
# (VW_AUTO_SALE_AJAY_GRID_AUTO_<LVL>_LIVE). The user picks the LEVELS, the KPIs and the months;
# each picked level is its own block, I_<YYYYMM>_<LVL>__<measure>, exactly as the Budget Grid.
#
# KPIs: the month's Auto Sale total (value, quantity) and the L-7 / MTD / L-30 auto FIX, QTY
# (= FIX x density) and VAL (QTY x category ACP). All of them add up. AUTO_SALE_VAL_TTL is stored
# in LAKHS and goes back to rupees here; the VAL_ACP columns are rupees already. The L7D / MTD /
# L30D figures are the run's as-of numbers, so every month of one run carries the same ones.
#
# THE GRID VALUE -> MASTER COLUMN, measured 08-Dec-2026 on the Dec-26 auto quantity, within category:
#   SEG  RANGE_SEGMENT (REG_SEG)  98.9 %     SZ   SIZE_1                         99.9 %
#   YRN  M_FAB_MAIN_MVGR_1        98.5 %     WVE  M_FAB_MAIN_MVGR_2  78 % + 22 % blank
#   FIT  M_FIT       65 % + 34 % blank      CLR  COLOR_CODE (not NEW_COLOR_CODE)  98.9 %
#   VND  VENDOR_CODE              98.1 %
# So the colour level fills a report grouped by COLOR_CODE, and (09-Dec-2026) also by NEW_COLOR_CODE /
# NEW_COLOR_DESC through the master roll-up ASA_CLR_OWN_JOINS - exact, see there.
# One row per key and month in every view (checked), so summing cannot double count.
ASA_MEASURES = ["AUTO_SALE_VAL_TTL", "AUTO_SALE_QTY_TTL",
                "L7D_AUTO_FIX", "L7D_AUTO_QTY", "L7D_AUTO_VAL_ACP",
                "MTD_AUTO_FIX", "MTD_AUTO_QTY", "MTD_AUTO_VAL_ACP",
                "L30D_AUTO_FIX", "L30D_AUTO_QTY", "L30D_AUTO_VAL_ACP"]
# level -> (view, report dimension or None for the category view, master blank, label)
ASA_LEVELS = {
    "MJ": ("VW_AUTO_SALE_AJAY_AUTO_LIVE", None, None, "Maj Cat"),
    "SEG": ("VW_AUTO_SALE_AJAY_GRID_AUTO_SEG_LIVE", "REG_SEG", "''", "Segment"),
    "SZ": ("VW_AUTO_SALE_AJAY_GRID_AUTO_SZ_LIVE", "SIZE_1", "''", "Size"),
    "VND": ("VW_AUTO_SALE_AJAY_GRID_AUTO_VND_LIVE", "VENDOR_CODE", "NULL", "Vendor"),
    "YRN": ("VW_AUTO_SALE_AJAY_GRID_AUTO_YRN_LIVE", "M_FAB_MAIN_MVGR_1", "''", "Fabric MVGR (Yarn)"),
    "WVE": ("VW_AUTO_SALE_AJAY_GRID_AUTO_WVE_LIVE", "M_FAB_MAIN_MVGR_2", "''", "Fabric MVGR (Weave)"),
    "FIT": ("VW_AUTO_SALE_AJAY_GRID_AUTO_FIT_LIVE", "M_FIT", "''", "Fit"),
    "CLR": ("VW_AUTO_SALE_AJAY_GRID_AUTO_CLR_LIVE", "COLOR_CODE", "NULL", "Colour"),
}


def _asa_tbl(lvl):
    view, dim, blank, _l = ASA_LEVELS[lvl]
    gv = (f"IFF(NULLIF(NULLIF(TRIM(GRID_VALUE), ''), 'NA') IS NULL, {blank}, TRIM(GRID_VALUE)) {dim}, "
          if dim else "")
    # A blank grid value with nothing planned on it is an empty row, not a plan - skipped, as the
    # Budget Grid does. A zero against a real value stays.
    skip = ("" if not dim else
            " WHERE NOT (NULLIF(NULLIF(TRIM(GRID_VALUE), ''), 'NA') IS NULL AND "
            + " AND ".join(f"NVL({m}, 0) = 0" for m in ASA_MEASURES) + ")")
    return (f"(SELECT ST_CD, MAJ_CAT, {gv}{', '.join(ASA_MEASURES)}, "
            f"TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) MONTH_ID "
            f"FROM V2RETAIL.AKS_GOLD.{view}{skip})")


def _asa_own(lvl):
    dim = ASA_LEVELS[lvl][1]
    if lvl == "VND":
        return dict(VND_OWN_DIMS)
    if lvl == "SZ":
        return dict(SZ_OWN_DIMS)
    if lvl == "CLR":
        return dict(ASA_CLR_OWN_DIMS)
    return {dim: f"f.{dim}"} if dim else {}


ASA_KEYS = [f"asa_{lvl.lower()}" for lvl in ASA_LEVELS]
ASA_NOTE = ("Auto Sale (Ajay) is the approved Auto Sale run, one block per level you pick, for each "
            "month: Maj Cat reads store x category; every grid level also fills at store x category "
            "and, below it, when the report groups by that level's own column (REG_SEG, SIZE_1 or NEW_SIZE_DESC, "
            "VENDOR_CODE, M_FAB_MAIN_MVGR_1 for yarn, M_FAB_MAIN_MVGR_2 for weave, M_FIT, COLOR_CODE / NEW_COLOR_CODE / NEW_COLOR_DESC). "
            "Values in rupees; FIX is fixtures.")

# ONE SPEC PER MONTH-VIEW BLOCK. Everything _mv_block needs to know about a source - which view,
# which column prefix, which definition keys, how each measure aggregates - so the block itself is
# written once. `sums` are the columns the CTE carries (name -> SQL over the view row `f`);
# `ratio` measures are picked as SUM(num) / SUM(den) * scale out of those.
_MV_SPECS = {
    "live": {"tbl": LIVE_TBL, "prefix": "L_", "cte": "live_plan", "alias": "l",
             "meas_key": "live_measures", "months_key": "live_months", "split_key": "live_rdc_split",
             "measures": LIVE_MEASURES, "rdc_expr": LIVE_RDC_EXPR,
             "sums": {m: f"f.{m}" for m in LIVE_MEASURES}, "ratio": {},
             "state_sql": f"SELECT SYNCED_AT, STATUS FROM {LIVE_STATE_TBL} LIMIT 1"},
    "dvs": {"tbl": DVS_TBL, "prefix": "D_", "cte": "dvs_plan", "alias": "v",
            "meas_key": "dvs_measures", "months_key": "dvs_months", "split_key": None,
            "measures": DVS_MEASURES, "rdc_expr": None,
            "sums": {**{m: f"f.{m}" for m in _DVS_SUMS},
                     **{m: f"f.{m} * 100000" for m in _DVS_LAKH}},
            "ratio": _DVS_RATIO, "state_sql": None},
    "asg": {"tbl": ASG_TBL, "prefix": "A_", "cte": "asg_plan", "alias": "asg",
            "meas_key": "asg_measures", "months_key": "asg_months", "split_key": None,
            "measures": ASG_MEASURES, "rdc_expr": None, "own_dims": ASG_OWN_DIMS,
            "own_joins": ASG_OWN_JOINS,
            "sums": {m: f"f.{m}" for m in ASG_MEASURES}, "ratio": {}, "state_sql": None},
    "aus": {"tbl": AUS_TBL, "prefix": "U_", "cte": "aus_plan", "alias": "aus",
            "meas_key": "aus_measures", "months_key": "aus_months", "split_key": None,
            "measures": AUS_MEASURES, "rdc_expr": None,
            "sums": {m: (f"f.{m} * 100000" if m in _AUS_LAKH else f"f.{m}") for m in AUS_MEASURES},
            "ratio": {}, "state_sql": None},
    "vnd": {"tbl": VND_TBL, "prefix": "N_", "cte": "vnd_plan", "alias": "vnd",
            "meas_key": "vnd_measures", "months_key": "vnd_months", "split_key": None,
            "measures": VND_MEASURES, "rdc_expr": None, "own_dims": VND_OWN_DIMS,
            "own_joins": VND_OWN_JOINS,
            "sums": {"SALE_V_RXL_CAP": "f.SALE_V_RXL_CAP * 100000",
                     "SALE_Q_RXL_CAP": "f.SALE_Q_RXL_CAP"},
            "ratio": {}, "state_sql": None},
    "yrn": {"tbl": YRN_TBL, "prefix": "Y_", "cte": "yrn_plan", "alias": "yrn",
            "meas_key": "yrn_measures", "months_key": "yrn_months", "split_key": None,
            "measures": VND_MEASURES, "rdc_expr": None, "own_dims": YRN_OWN_DIMS,
            "sums": {"SALE_V_RXL_CAP": "f.SALE_V_RXL_CAP * 100000",
                     "SALE_Q_RXL_CAP": "f.SALE_Q_RXL_CAP"},
            "ratio": {}, "state_sql": None},
    "fit": {"tbl": FIT_TBL, "prefix": "T_", "cte": "fit_plan", "alias": "fit",
            "meas_key": "fit_measures", "months_key": "fit_months", "split_key": None,
            "measures": VND_MEASURES, "rdc_expr": None, "own_dims": FIT_OWN_DIMS,
            "sums": {"SALE_V_RXL_CAP": "f.SALE_V_RXL_CAP * 100000",
                     "SALE_Q_RXL_CAP": "f.SALE_Q_RXL_CAP"},
            "ratio": {}, "state_sql": None},
    "clr": {"tbl": CLR_TBL, "prefix": "C_", "cte": "clr_plan", "alias": "clr",
            "meas_key": "clr_measures", "months_key": "clr_months", "split_key": None,
            "measures": VND_MEASURES, "rdc_expr": None, "own_dims": CLR_OWN_DIMS,
            "sums": {"SALE_V_RXL_CAP": "f.SALE_V_RXL_CAP * 100000",
                     "SALE_Q_RXL_CAP": "f.SALE_Q_RXL_CAP"},
            "ratio": {}, "state_sql": None},
}
# The seven Budget Grid levels: one spec each, sharing the KPI and month lists. `level` gates the
# block on the report's picked levels; `tag` puts the level into the column name; `axis` reads the
# month list once (CLR) - the seven views are one plan and hold the same months.
for _lvl in GSD_LEVELS:
    _MV_SPECS[f"gsd_{_lvl.lower()}"] = {
        "tbl": _gsd_tbl(_lvl), "prefix": "B_", "tag": _lvl, "level": _lvl, "axis": "gsd_clr",
        "cte": f"gsd_{_lvl.lower()}_plan", "alias": f"gsd_{_lvl.lower()}",
        "meas_key": "gsd_measures", "months_key": "gsd_months", "split_key": None,
        "measures": GSD_MEASURES, "rdc_expr": None, "own_dims": _gsd_own(_lvl),
        "own_joins": _grid_joins(_lvl, "gsd"),
        "sums": {m: f"f.{m}" for m in GSD_MEASURES}, "ratio": {}, "state_sql": None}
# The eight Auto Sale (Ajay) levels, the same way. The month list is read once, off the category
# view - it holds every month the grid views do (and April, which the grid run does not plan yet).
for _lvl in ASA_LEVELS:
    _MV_SPECS[f"asa_{_lvl.lower()}"] = {
        "tbl": _asa_tbl(_lvl), "prefix": "I_", "tag": _lvl, "level": _lvl, "levels_key": "asa_levels",
        "axis": "asa_mj", "cte": f"asa_{_lvl.lower()}_plan", "alias": f"asa_{_lvl.lower()}",
        "meas_key": "asa_measures", "months_key": "asa_months", "split_key": None,
        "measures": ASA_MEASURES, "rdc_expr": None, "own_dims": _asa_own(_lvl),
        "own_joins": _grid_joins(_lvl, "asa"),
        "sums": {m: (f"f.{m} * 100000" if m == "AUTO_SALE_VAL_TTL" else f"f.{m}")
                 for m in ASA_MEASURES},
        "ratio": {}, "state_sql": None}
_MV_CACHE = {}


_MV_REFRESHING = set()                          # keys with a background re-read in flight
_MV_LOCK = threading.Lock()


def _mv_axis(key, fresh=False):
    """(months, rdcs, state) - what a month-view source holds now. Cached like the month
    catalogue; the Sync hook passes fresh=True so a republish never builds against an old list.

    STALE-WHILE-REVALIDATE (10-Dec-2026). Past its TTL a cached list is still returned at once and
    re-read on a background thread. SELECT DISTINCT MONTH_ID over VW_MIS_DISP_VS_SALE takes 6-23 s
    (the view builds its whole join to answer it), and every TTL expiry used to make the next
    Reports page open - or report run - wait for it. A month list changes a few times a month, so
    one that is a few minutes old is right; only the very first read after a restart blocks, and
    warm_mv_axes() takes that one at startup."""
    key = _MV_SPECS[key].get("axis") or key      # specs reading one shared month list
    c = _MV_CACHE.get(key)
    # An EMPTY list read successfully is cached too (a failed read is never stored - see
    # _mv_axis_read): four of the grids hold no month yet, and re-reading them on every call put
    # four Snowflake round trips - each a fresh login while the pool was busy - on every open.
    if not fresh and c is not None:
        if time.time() - c["at"] >= _MONTH_CACHE_TTL:
            with _MV_LOCK:
                start = key not in _MV_REFRESHING
                _MV_REFRESHING.add(key)
            if start:
                threading.Thread(target=_mv_refresh_bg, args=(key,), daemon=True,
                                 name=f"mv-axis-{key}").start()
        return c["months"], c["rdcs"], c["state"]
    return _mv_axis_read(key)


def _mv_refresh_bg(key):
    try:
        _mv_axis_read(key)
    finally:
        with _MV_LOCK:
            _MV_REFRESHING.discard(key)


def warm_mv_axes():
    """Read every month list once, off the request path (startup). Best-effort: a failure is
    logged by _mv_axis_read and the first request reads it instead."""
    for k in {s.get("axis") or k for k, s in _MV_SPECS.items()}:
        _mv_axis_read(k)


def _mv_axis_read(key):
    """Read one month list from Snowflake and store it. On failure: the last good list, if any."""
    spec, now = _MV_SPECS[key], time.time()
    c = _MV_CACHE.get(key)
    try:
        conn = base._conn()
        try:
            cur = conn.cursor()
            cur.execute(f"SELECT DISTINCT MONTH_ID FROM {spec['tbl']} "
                        f"WHERE MONTH_ID IS NOT NULL ORDER BY 1")
            months = [str(int(r[0])) for r in cur.fetchall()]
            rdcs = []
            if spec["rdc_expr"]:
                cur.execute(f"SELECT DISTINCT {spec['rdc_expr']} FROM {spec['tbl']} f ORDER BY 1")
                rdcs = [str(r[0]) for r in cur.fetchall()]
            state = None
            if spec["state_sql"]:
                try:
                    cur.execute(spec["state_sql"])
                    row = cur.fetchone()
                    if row:
                        state = {"syncedAt": base._fmt_str(row[0]), "status": row[1]}
                except Exception:               # noqa: BLE001 - the state row is a nicety
                    pass
        finally:
            conn.close()
    except Exception as e:                      # noqa: BLE001 - see _month_catalogue
        logger.warning("%s month axis unavailable: %s", key, e)
        return (c or {}).get("months", []), (c or {}).get("rdcs", []), (c or {}).get("state")
    _MV_CACHE[key] = {"at": now, "months": months, "rdcs": rdcs, "state": state}
    return months, rdcs, state


def _live_axis(fresh=False):
    return _mv_axis("live", fresh)


def _live_label(mid):
    return f"{_MON_ABBR[int(mid[4:]) - 1]}-{mid[2:4]}"


def _live_rdc_scope(defn):
    """The RDC_CD values the report narrows itself to (Equals / is-any-of), or None for all."""
    vals = set()
    for v in (defn.get("filters") or {}).get("RDC_CD") or []:
        vals.add(str(v).strip().upper())
    for f in defn.get("dim_filters") or []:
        if f.get("col") == "RDC_CD" and f.get("op") == "eq" and f.get("v1") not in (None, ""):
            vals.add(str(f["v1"]).strip().upper())
        if f.get("col") == "RDC_CD" and f.get("op") == "in":
            vals |= {str(x).strip().upper() for x in _in_values(f)}
    return vals or None


def _mv_resolve(defn, key):
    """The concrete (months, rdcs) a month-view block's columns are built on.

    ONE function for the column list and the SQL, so the two cannot disagree. FWD reads TODAY'S
    IST month, not the report's To date: the column list is fixed before any date is known (a
    save, a published view), and a plan is about the months still to come - so "onwards" means
    from the month we are in.
    """
    spec = _MV_SPECS[key]
    toks = defn.get(spec["months_key"]) or []
    if not toks or not defn.get(spec["meas_key"]):
        return [], [None]
    # A Budget Grid level is in the report only when the report picked it.
    if spec.get("level") and spec["level"] not in (defn.get(spec.get("levels_key") or "gsd_levels") or []):
        return [], [None]
    held, rdcs_held, _ = _mv_axis(key)
    a = (datetime.utcnow() + timedelta(hours=5, minutes=30)).date()
    cm = a.year * 100 + a.month
    want = set()
    for t in toks:
        if t == "ALL":
            want |= set(held)
        elif t == "FWD":
            want |= {m for m in held if int(m) >= cm}
        else:
            want.add(t)
    months = sorted(want)
    if not (spec["split_key"] and defn.get(spec["split_key"])):
        return months, [None]
    scope = _live_rdc_scope(defn)
    rdcs = [r for r in rdcs_held if scope is None or r in scope]
    return months, rdcs


def _live_resolve(defn):
    return _mv_resolve(defn, "live")


def _mv_col(key, mid, rdc, m):
    tag = _MV_SPECS[key].get("tag")
    return f"{_MV_SPECS[key]['prefix']}{mid}{'_' + rdc if rdc else ''}{'_' + tag if tag else ''}__{m}"


def _live_col(mid, rdc, m):
    return _mv_col("live", mid, rdc, m)


def _mv_cols(defn, key):
    """The block's columns: month, then RDC, then measure - one month reads as one block."""
    months, rdcs = _mv_resolve(defn, key)
    meas = defn.get(_MV_SPECS[key]["meas_key"]) or []
    return [_mv_col(key, mid, r, m) for mid in months for r in rdcs for m in meas]


def _mv_block(key, defn, dims, dim_csv, anchors, by_day):
    """(cte_sql, block_sql, null_sel) for one month-view block - exactly one of block_sql and
    null_sel is set when the report has the block, both empty when it has not.

    Aggregate once to (dimensions, MONTH_ID[, RDC]), then pick each column out with a CASE - so
    fourteen months cost one scan, not fourteen. The months are ABSOLUTE (resolved before the
    query exists), so every anchor reads the same numbers; a by-day report repeats them per day,
    as a stock position would.
    """
    spec = _MV_SPECS[key]
    cols = _mv_cols(defn, key)
    if not cols:
        return None, None, []
    months, rdcs = _mv_resolve(defn, key)
    meas = defn.get(spec["meas_key"]) or []
    dconds = defn.get("dim_filters") or []
    # A source finer than store x category (the Auto Sale colour grid) names its extra grain
    # columns in `own_dims`; they resolve off the source row like ST_CD and MAJ_CAT do.
    own = spec.get("own_dims") or {}
    ok_dims = LIVE_DIMS | set(own)
    # A condition on ART_TYPE becomes the category scope below; any other dimension the source
    # cannot resolve blanks the block, exactly as the two older plan blocks do.
    unresolved = ([c for c in dims if c not in ok_dims]
                  + [c for c in defn["filters"]
                     if c not in ok_dims and c not in LIVE_SCOPE_DIMS]
                  + [f["col"] for f in dconds
                     if f["col"] not in ok_dims and f["col"] not in LIVE_SCOPE_DIMS])
    if unresolved:
        return None, None, [f'CAST(NULL AS FLOAT) AS "{c}"' for c in cols]

    def l_expr(c):
        if c in own:
            return own[c]
        if c in LIVE_OWN_DIMS:
            return f"f.{LIVE_OWN_DIMS[c]}"
        if c in LIVE_HIER_DIMS:
            return f"h.{c}"
        if c == base.PLANT_COL:
            return base.PLANT_FILT_EXPR
        return f"sm.{c}"

    l_used = set(dims) | set(defn["filters"]) | {f["col"] for f in dconds}
    l_hier = sorted(c for c in l_used if c in LIVE_HIER_DIMS)
    l_join = ""
    if l_hier:
        # MIN, not ANY_VALUE: the plan's own categories are all 1:1 with their hierarchy, but the
        # master is not (62 categories outside the plan span two subdivisions), and a map that
        # answered differently on two reads would be worse than a fixed one. `AS` is load-bearing:
        # DIV is a reserved word and only parses as an alias after AS.
        l_join += (" LEFT JOIN (SELECT MAJOR_CATEGORY_DESCRIPTION MAJ_CAT, "
                   + ", ".join(f"MIN({LIVE_HIER_DIMS[c]}) AS {c}" for c in l_hier)
                   + f" FROM {base.PROD_TBL} GROUP BY 1) h ON h.MAJ_CAT = f.MAJ_CAT")
    l_join += _plan_joins(l_used)
    for cs, j in spec.get("own_joins") or []:
        if cs & l_used:
            l_join += j
    l_where = ["f.MONTH_ID IN (" + ", ".join(months) + ")" if months else "FALSE"]
    split = rdcs != [None]
    if split:
        l_where.append(f"{spec['rdc_expr']} IN ("
                       + (", ".join(base._q(r) for r in rdcs) or "NULL") + ")")
    for k, vals in defn["filters"].items():
        if k in LIVE_SCOPE_DIMS:
            continue
        if not vals:
            l_where.append("FALSE")
        else:
            lits = ", ".join(base._q(str(v).strip().upper()) for v in vals)
            l_where.append(f"UPPER(TRIM(TO_VARCHAR({l_expr(k)}))) IN ({lits})")
    l_where += _dim_where([f for f in dconds if f["col"] not in LIVE_SCOPE_DIMS],
                          l_expr, ok_dims)
    # THE ART_TYPE SCOPE: keep a category when the master has an article of a picked type under
    # it. The same "is any of" and conditions the sale side applies per article, asked of the
    # master instead of the fact.
    sc_where = []
    for k in LIVE_SCOPE_DIMS:
        if k in defn["filters"]:
            vals = defn["filters"][k]
            lits = ", ".join(base._q(str(v).strip().upper()) for v in vals)
            sc_where.append(f"UPPER(TRIM(TO_VARCHAR(p2.{PROD_DIM_MAP[k]}))) IN ({lits})"
                            if vals else "FALSE")
    sc_where += _dim_where([f for f in dconds if f["col"] in LIVE_SCOPE_DIMS],
                           lambda c: f"p2.{PROD_DIM_MAP[c]}", LIVE_SCOPE_DIMS)
    # A category the master does not carry at all cannot be judged by its articles, so it STAYS:
    # those 40 (M_HW_JKT_FS alone is ₹39 Cr of sale budget) are planned merchandise under a newer
    # name, and a scope that silently dropped them would be the bigger lie. A JOINED FLAG, not
    # IN (...) OR NOT IN (...) - Snowflake refuses two subqueries under one OR ("Unsupported
    # subquery type"). No master row = NULL flag = kept.
    if sc_where:
        l_join += (f" LEFT JOIN (SELECT p2.MAJOR_CATEGORY_DESCRIPTION MAJ_CAT, "
                   f"MAX(IFF({' AND '.join(sc_where)}, 1, 0)) AS IN_SCOPE "
                   f"FROM {_prod_from(sc_where)} p2 GROUP BY 1) sc ON sc.MAJ_CAT = f.MAJ_CAT")
        l_where.append("COALESCE(sc.IN_SCOPE, 1) = 1")
    # What the CTE carries: each summed measure, plus the two sides of each ratio picked.
    need = []
    for m in meas:
        for c in ([m] if m in spec["sums"] else list(spec["ratio"][m][:2])):
            if c not in need:
                need.append(c)
    l_sel = ", ".join(f"{l_expr(c)} AS {c}" for c in dims)
    l_grp = ", ".join(l_expr(c) for c in dims)
    l_rdc = f", {spec['rdc_expr']} RDC" if split else ""
    l_rdc_g = f", {spec['rdc_expr']}" if split else ""
    # No COALESCE: the views keep "no plan here" as NULL, and so does every column below.
    cte = (f"{spec['cte']} AS (SELECT {l_sel + ', ' if dims else ''}f.MONTH_ID MID{l_rdc}, "
           + ", ".join(f"SUM({spec['sums'][c]}) {c}" for c in need)
           + f" FROM {spec['tbl']} f{l_join} WHERE {' AND '.join(l_where)} "
           f"GROUP BY {l_grp + ', ' if dims else ''}f.MONTH_ID{l_rdc_g})")
    pick = []
    for mid in months:
        for r in rdcs:
            on = f"MID = {int(mid)}" + (f" AND RDC = {base._q(r)}" if r else "")
            for m in meas:
                if m in spec["ratio"]:
                    num, den, k = spec["ratio"][m]
                    pick.append(f'ROUND(SUM(CASE WHEN {on} THEN {num} END) '
                                f'/ NULLIF(SUM(CASE WHEN {on} THEN {den} END), 0) * {k},4) '
                                f'AS "{_mv_col(key, mid, r, m)}"')
                else:
                    pick.append(f'ROUND(SUM(CASE WHEN {on} THEN {m} END),4) '
                                f'AS "{_mv_col(key, mid, r, m)}"')
    brs = []
    for anc in (anchors if by_day else anchors[:1]):
        head = ((f"{base._dt(anc)} AS DT, " if by_day else "")
                + (dim_csv + ", " if dims else ""))
        brs.append(f"SELECT {head}{', '.join(pick)} FROM {spec['cte']}"
                   + (f" GROUP BY {dim_csv}" if dims else ""))
    return cte, " UNION ALL ".join(brs), []


# ── DAY TREND WINDOWS: TD / L7D / L30D / MTD averages from the ST-MJ-TR day trend report ───────
#
# Asked for 23-Oct-2026 for ST-MJ: the window families SILVER.VW_DT_ST_MJ_TR carries (the Day Wise
# Trend report 'st-mj-tr', sf_day_trend.py) as columns beside the report's sale and stock -
# W_<window>__<kpi>, e.g. W_L7D__SALE_PSF.
#
# ONE ROW PER STORE x CATEGORY. The view also groups by ST_NM / SEG / DIV / SUB_DIV, and SEG / DIV
# come off the article, so 191 categories split one store-category over two or more rows (24,367
# pairs, 23-Oct-2026) - a LEFT JOIN on it would duplicate ST-MJ rows, and the PSF / STR averages
# cannot be added back together. So the copy is built from the SAME definition through the SAME
# engine (sf_day_trend.view_body) with the grouping cut to ST_CD x MAJ_CAT: the view's numbers,
# at the grain the join needs.
#
# READ FROM A STORED COPY, NEVER THE VIEW. The view recomputes thirty days of sale and stock at
# store x category on every read (minutes, for all stores), and ST-MJ already sits near the 300 s
# fetch limit. dtw_refresh copies the window columns into DTW_TBL once per newly loaded stock day;
# _dtw_kick starts that in the background when the stock fact moves past the copy's AS_OF.
#
# STORE x CATEGORY ONLY. The PSF / STR windows are averages of DAILY ratios, which cannot be
# re-added at a coarser grain, and a finer grain (colour, article) would repeat one category's number
# on every row under it. So the block fills only when the report groups by ST_CD and MAJ_CAT and by
# nothing finer than store and category attributes; otherwise its columns are blank.
DTW_SRC = "V2RETAIL.SILVER.VW_DT_ST_MJ_TR"
DTW_SLUG = "st-mj-tr"
DTW_TBL = "V2RETAIL.BRONZE.MIS_DT_ST_MJ_TR_WIN"
DTW_WINDOWS = ["TD", "L7D", "L30D", "MTD"]
# id -> the view's spelling after the window ("TD AVG-SALE-Q")
DTW_KPIS = {"AVG_SALE_Q": "AVG-SALE-Q", "AVG_SALE_V": "AVG-SALE-V", "AVG_STK_Q": "AVG-STK-Q",
            "AVG_STK_V": "AVG-STK-V", "AVG_GM_V": "AVG-GM-V", "AVG_AREA": "AVG-AREA",
            "SALE_PSF": "SALE-PSF", "GP_PSF": "GP-PSF", "STK_PSF": "STK-PSF", "STR": "STR"}
DTW_MEASURE_GROUPS = {f"{w} avg": [f"{w}__{k}" for k in DTW_KPIS] for w in DTW_WINDOWS}
DTW_MEASURES = [m for g in DTW_MEASURE_GROUPS.values() for m in g]
DTW_NOTE = ("Day Trend windows come from the ST-MJ-TR day trend report (VW_DT_ST_MJ_TR), copied "
            "once per loaded stock day. They fill only at store x category; any finer grouping "
            "blanks them. They are not narrowed by ART_TYPE.")
_DTW_CHECK_EVERY = 900
# A refresh takes ~1 min. One still "running" after this long is treated as hung (a Snowflake
# connect or statement that never returned) - without it a single stall blocked every later
# refresh until a restart, which is how the copy sat at 22-Oct until 04-Nov-2026.
_DTW_STALE_AFTER = 1800
_dtw = {"checked": 0.0, "running": False, "started": 0.0, "lock": threading.Lock()}


def _dtw_latest_day_sql():
    # D0 of the view - sf_day_trend's own anchor, so the copy's AS_OF is the day it was built on.
    return (f"(SELECT MAX(DT) FROM {base.STOCK_TBL} WHERE KPI IN ('0001','0006') "
            f"AND DT >= DATEADD(day, -60, CURRENT_DATE()))")


# ── STORE FLOOR FAMILY: the same window families, from the ST-FLR-TR day trend report ─────────
#
# Asked for 19-Nov-2026 for ST-MJ: what SILVER.VW_DT_ST_FLR_TR (Day Wise Trend report 'st-flr-tr',
# grouped ST_CD x FLR, its own filters - SEG = GM on 19-Nov-2026) shows for the FLOOR a row sits on,
# beside the row's own figures - Z_<window>__<kpi>, e.g. Z_L7D__SALE_PSF, plus L30D FINAL-AREA and
# the NOW gondola / floor snapshot.
#
# SAME MACHINERY AS DTW: a stored copy rebuilt through sf_day_trend.view_body once per newly loaded
# stock day (the view recomputes 30 days on every read - a plain COUNT over it did not return), with
# the grouping cut to ST_CD x FLR so it is exactly one row per store x floor.
#
# THE ROW'S FLOOR. The copy's FLR is base.flr_sql's floor list for the store x DIVISION (the space
# plan, e.g. "FF" or "FF,SF" for a division over two floors), so a report row finds its floor the
# same way: its own FLR when it groups by FLR; else its store x DIV; else its store x the category's
# division (MIN, as sf_day_trend's FINAL AREA maps it). The floor's figures repeat on every category
# row of that floor - they are the floor's, never re-added. Store / category attributes only, like
# DTW: anything finer, or DATE rows, blanks the columns.
FLF_SLUG = "st-flr-tr"
FLF_TBL = "V2RETAIL.BRONZE.MIS_DT_ST_FLR_TR_WIN"
FLF_EXTRA = {"L30D__FINAL_AREA": ("FINAL_AREA", "L30D FINAL-AREA"),
             "NOW__GND_ACTUAL_NEW": ("GND_ACTUAL_NEW", "NOW GND-ACTUAL_NEW"),
             "NOW__GND_BIG_SIZE_GND": ("GND_BIG_SIZE_GND", "NOW GND-BIG_SIZE_GND"),
             "NOW__FLR_INSTALLED_FIX": ("FLR_INSTALLED_FIX", "NOW FLR-INSTALLED_FIX"),
             "NOW__FLR_FL_AREA": ("FLR_FL_AREA", "NOW FLR-FL_AREA")}
# HERO / VILLAIN (asked 19-Nov-2026, ST-MJ-H-V-ALGO.xlsx): the row's own ST-MJ GP PSF (the DTW copy)
# against its floor's (the FLF copy), and a label off two windows of that ratio. Not copied - computed
# at run time from the two stored copies, so they fill exactly where BOTH families would (store x
# category grain). Excel's L-4WK is the L30D window.
#   <w>__GP_PSF_ACH_PCT  = ST-MJ GP PSF / floor GP PSF x 100, 0 when the floor's is 0 / blank
#                          (Excel IFERROR(..., 0)), for TD, L7D, L30D
#   TD_L7D__HV / L7D_L30D__HV  on (a, b) = (TD, L7D) / (L7D, L30D), only when 0001 STOCK Q > 0, else NA:
#       a <= 50 AND b <= 50 -> VV; a >= 150 OR b >= 150 -> HH; either in (130, 150) -> H;
#       either in (50, 70) -> V; otherwise NA. Evaluated in that order, as the Excel's nested IF.
FLF_HV_WINDOWS = ["TD", "L7D", "L30D"]
FLF_HV_ACH = [f"{w}__GP_PSF_ACH_PCT" for w in FLF_HV_WINDOWS]
FLF_HV_PAIRS = {"TD_L7D__HV": ("TD", "L7D"), "L7D_L30D__HV": ("L7D", "L30D")}
FLF_HV_STOCK_TAG = "0001"
FLF_DERIVED = set(FLF_HV_ACH) | set(FLF_HV_PAIRS)
FLF_MEASURE_GROUPS = {**{f"{w} avg": [f"{w}__{k}" for k in DTW_KPIS] for w in DTW_WINDOWS},
                      "L30D final area": ["L30D__FINAL_AREA"],
                      "Now (snapshot)": [k for k in FLF_EXTRA if k.startswith("NOW__")],
                      "ST-MJ vs floor GP PSF (Hero / Villain)": FLF_HV_ACH + list(FLF_HV_PAIRS)}
FLF_MEASURES = [m for g in FLF_MEASURE_GROUPS.values() for m in g]
FLF_NOTE = ("Store floor family comes from the ST-FLR-TR day trend report (VW_DT_ST_FLR_TR, store x "
            "floor, its own filters), copied once per loaded stock day. Each row reads the floor it "
            "sits on - its FLR, else its store x division's space-plan floor - repeated on every "
            "row of that floor. Store / category groupings only; finer ones blank it.")
_flf = {"checked": 0.0, "running": False, "started": 0.0, "lock": threading.Lock()}


def _win_spec(key):
    """What each stored copy is built from: (slug, table, the dimension beside ST_CD, columns as
    [(copy column, measure the definition must carry, the view's spelling)], state)."""
    win = [(f"{w}__{k}", k, f"{w} {lab}") for w in DTW_WINDOWS for k, lab in DTW_KPIS.items()]
    if key == "flf":
        return (FLF_SLUG, FLF_TBL, "FLR",
                win + [(c, m, v) for c, (m, v) in FLF_EXTRA.items()], _flf)
    return DTW_SLUG, DTW_TBL, "MAJ_CAT", win, _dtw


def _win_refresh(cur, key):
    """Rebuild one stored copy from its day trend report. CREATE OR REPLACE swaps it in one step,
    so a run reading it mid-refresh sees the old copy or the new one, never half of either.

    The copy asks for ITS OWN KPIs, whatever the report shows. It used to copy a KPI the saved report
    did not carry as NULL: both reports were re-saved with the SPACE SUMMARY (SP_X_*) KPIs around
    17-Dec-2026 and every W_ / Z_ column went blank. The report still decides everything else -
    filters, stock tags, plants."""
    from . import sf_day_trend as trend
    from . import sf_day_trend_report as dtr
    slug, tbl, dim2, cols, _st = _win_spec(key)
    cur.execute(f"SELECT DEF_JSON FROM {dtr.DEF_TBL} WHERE SLUG = {base._q(slug)} "
                f"AND IS_DELETED = FALSE")
    row = cur.fetchone()
    if not row:
        raise HTTPException(404, f"Day trend report '{slug}' not found")
    src = json.loads(row[0]) if row[0] else {}
    src["group_by"] = ["ST_CD", dim2]
    need = list(dict.fromkeys(m for _c, m, _v in cols))
    # A saved condition on a KPI needs that KPI in the build too.
    src["measures"] = need + ([m for m in src.get("measures") or [] if str(m).upper() not in need]
                              if src.get("col_filters") else [])
    sel = ", ".join(f'"{v}" AS {c}' for c, _m, v in cols)
    cur.execute(f"CREATE OR REPLACE TABLE {tbl} AS "
                f"SELECT UPPER(TRIM(ST_CD)) ST_CD, UPPER(TRIM({dim2})) {dim2}, {sel}, "
                f"{_dtw_latest_day_sql()} AS AS_OF, CURRENT_TIMESTAMP() LOADED_AT "
                f"FROM ({trend.view_body(src)})")
    cur.execute(f"SELECT COUNT(*), MAX(AS_OF) FROM {tbl}")
    n, as_of = cur.fetchone()
    return {"rows": int(n or 0), "asOf": base._fmt_str(as_of)}


def dtw_refresh(cur):
    return _win_refresh(cur, "dtw")


def flf_refresh(cur):
    return _win_refresh(cur, "flf")


def _dtw_kick(force=False):
    _win_kick("dtw", force)


def _flf_kick(force=False):
    _win_kick("flf", force)


def _win_kick(key, force=False):
    """At most every 15 minutes: when the stock fact has a newer day than the copy (or there is no
    copy), rebuild it on a background thread. Never raises - a stale copy is better than a failed
    report. `force` skips the 15-minute throttle: the daily stock load calls it right after it
    lands a day (sf_var_combined /load), so the copy no longer waits for someone to run a report."""
    _slug, tbl, _d2, _c, st = _win_spec(key)
    tag = f"[{key}]"
    now = time.time()
    with st["lock"]:
        if st["running"]:
            if now - st["started"] < _DTW_STALE_AFTER:
                return
            logger.warning("%s previous refresh still marked running after %.0fs; "
                           "treating it as hung and starting another", tag, now - st["started"])
        elif not force and now - st["checked"] < _DTW_CHECK_EVERY:
            return
        st["checked"] = now
        st["started"] = now
        st["running"] = True

    def run():
        conn = None
        try:
            conn = base._conn()
            cur = conn.cursor()
            try:
                cur.execute(f"SELECT MAX(AS_OF) FROM {tbl}")
                have = cur.fetchone()[0]
            except Exception:                   # noqa: BLE001 - no copy yet
                have = None
            cur.execute(f"SELECT {_dtw_latest_day_sql()}")
            latest = cur.fetchone()[0]
            if latest is not None and (have is None or latest > have):
                logger.info("%s stock day %s is newer than the copy (%s); rebuilding %s",
                            tag, latest, have, tbl)
                t0 = time.time()
                res = _win_refresh(cur, key)
                logger.info("%s refreshed %s for %s: %d rows in %.0fs",
                            tag, tbl, res["asOf"], res["rows"], time.time() - t0)
        except Exception as e:                  # noqa: BLE001
            logger.warning("%s refresh failed: %s", tag, e)
        finally:
            # Only the latest run clears the flag: a hung run that wakes up late must not mark a
            # newer, still-running refresh as finished.
            with st["lock"]:
                if st["started"] == now:
                    st["running"] = False
            if conn is not None:
                conn.close()

    threading.Thread(target=run, daemon=True, name=f"mis-{key}").start()


def _dtw_cols(defn):
    return [f"W_{m}" for m in defn.get("dtw_measures") or []]


def _dtw_fills(defn, dims, by_day):
    """True when the report's grain is exactly store x category (plus attributes of either)."""
    return (not by_day and "ST_CD" in dims and "MAJ_CAT" in dims
            and all(c in LIVE_DIMS for c in dims))


def _flf_cols(defn):
    return [f"Z_{m}" for m in defn.get("flf_measures") or []]


def _flf_fills(defn, dims, by_day):
    """True when every row can name ONE store and ONE floor: grouped by ST_CD and by FLR, DIV or
    MAJ_CAT, with nothing finer than store / category attributes."""
    return (not by_day and "ST_CD" in dims
            and any(c in dims for c in (base.FLR_COL, "DIV", "MAJ_CAT"))
            and all(c in LIVE_DIMS or c == base.FLR_COL for c in dims))


# ── V2R PER RDC: each V2R_* tag split into one column per DC plant ─────────────────────────────
#
# Asked for 22-Oct-2026 for RDC-MJ: one row per category, and each V2R storage type read per RDC
# side by side - K_V2R_V01_DH24__STOCK_Q beside K_V2R_V01_DW01__STOCK_Q - instead of RDC_CD
# splitting the ROWS. V2R is a warehouse NUMBER spanning 27 plants (see base.DC_ONLY_PRED), so the
# split is by the row's own plant, never by the store master's RDC_CD: DK04 (Bangalore) is typed
# DC but mapped under RDC_CD DH24, and reading it by RDC_CD would have folded it into DH24.
#
# THE PLANTS ARE A RULE, NOT A LIST: every plant the MIS master types DC with ST_STAT 'ACT' (DH24,
# DK04, DW01 on 22-Oct-2026 - SEDC is typed DC but carries status 'SEDC', the other six are IN-ACT).
# An RDC that opens gets its columns with no edit; one that closes drops out.
#
# ANY TAG, NOT ONLY V2R (`rdc_split_tags`, same day): DC-MJ also wanted the ET storage locations
# 0031-0044 read "where store code = RDC code" - stock at the RDC plants themselves, one column per
# RDC. Same mechanism, so V2R's switch and the explicit list share one helper and one column name.
# Like V2R, the split columns ignore the report's stores-only switch: DC-MJ has it ON, which is
# exactly why its plain 0031-0044 columns count stores and read near-empty.
#
# EACH SPLIT COLUMN IGNORES THE REPORT'S OWN V2R PICK (v2r_plants / dc_only / family_plants).
# Those narrow the COMBINED column, and ANDing them onto a single-plant column would blank every
# plant outside the pick - DK04 is not in RDC-MJ's v2r_plants, and is exactly the column wanted.
# The combined V2R_* columns are kept as they were, so the split adds columns and changes none.
def _v2r_split_plants():
    return sorted({r["cd"] for r in base.all_plants_catalogue()
                   if r.get("typ") == "DC" and r.get("stat") == "ACT"})


def _v2r_split_tags(defn):
    """[(tag, [plants])] for the picked tags split per RDC: every plain V2R_* tag when the V2R
    switch is on, plus whatever `rdc_split_tags` names - in the report's own tag order."""
    named = set(defn.get("rdc_split_tags") or [])
    tags = [t for t in defn.get("stock_tags") or []
            if t not in base.COMPOSITE_TAGS and t not in base.RULE_TAGS
            and (t in named or (defn.get("v2r_rdc_split") and base.plant_family(t) == "V2R"))]
    if not tags:
        return []
    plants = _v2r_split_plants()
    return [(t, plants) for t in tags]


# ── GRC: goods received, a DAY-WISE FLOW and therefore a window block ──────────────────────────
#
# VW_GRC_REPORT_AKA is a movement ledger: one row per goods-receipt line, stamped with the day it
# posted (POSTING_DATE_DT, a real DATE - the only date column in either of these two views that is
# not DD.MM.YYYY text). Measured 22-Sep-2026: 2,498,610 rows, 2021-12-25 to today, 506 plants.
#
# That is the same shape the sale fact has, so GRC goes on the SAME AXIS as sale - one column is
# one measure over one window - and G_MTD__GRC_V is the receipt for precisely the days
# S_MTD__SALE_V sold in. It needs no picker of its own beyond the measures.
#
# THE SIGNS ARE ALREADY IN THE DATA. Five movement types are present - 101 receipt, 102 its
# reversal, 122 return to vendor, 123 that return's reversal, 161 returns PO - and the reversing
# ones carry NEGATIVE GRC_QTY and GRC_VALUE. So a plain SUM is the NET receipt and needs no
# movement list at all.
#
# GROSS AND RETURNS ARE SPLIT BY THE ROW'S OWN SIGN, not by a hard-coded set of movement types.
# GREATEST(x,0) and LEAST(x,0) cannot go stale when SAP starts stamping a sixth movement, they
# need no taxonomy anybody has to maintain here, and they are exact by construction: gross minus
# returns IS net, for every measure, at every grain. Returns are NEGATED so the column reads as
# "how much came back" rather than as a minus sign the eye has to carry across the sheet.
GRC_TBL = base.GRC_TBL
# THE SIX SHARED MEASURES PLUS TWO THIS PAGE CAN AFFORD. base.GRC_MEASURES is the set the variant
# grid offers, where the row is one variant at one store on one day and a line or day count says
# nothing. A REPORT groups - by category, by division, by store - so "how many receipt lines" and
# "how many receipt days" are real questions here, and they are added rather than duplicated.
GRC_MEASURES = list(base.GRC_MEASURES) + ["GRC_LINES", "GRC_DAYS"]
# How each one is built from a day's rows. The six shared ones go through base.grc_sum, so the
# rule about which way up a return points has exactly one definition (base.GRC_SRC) - the variant
# grid wraps the same summand in a window CASE instead, and the two cannot disagree about the sign.
# GRC_DAYS is absent because it is not a sum of anything: it counts DAYS, and the window layer
# builds it exactly as it builds the sale block's SAL_DAYS.
GRC_DAY_AGG = {m: base.grc_sum(m, col=lambda c: f"f.{c}") for m in base.GRC_MEASURES}
GRC_DAY_AGG["GRC_LINES"] = "COUNT(*)"
# GRC_DAYS counts a day in if ANY receipt line posted on it, whichever way it went. "Days with a
# movement", not "days with a net positive receipt" - a day whose only rows were returns is still
# a day the goods desk worked, and a day whose receipts and returns happen to cancel is not a day
# nothing happened. GRC_LINES is the per-day carrier, so it is pulled in whenever DAYS is picked.
GRC_DAYS_SRC = "GRC_LINES"
GRC_NOTE = ("GRC is the goods-receipt ledger, summed over the same windows as sale. Reversals and "
            "returns carry their own negative sign in the source, so GRC Qty / Val are NET; Gross "
            "and Returns split the same rows by sign and always add back to it. It resolves every "
            "dimension the sale fact does - its own store and article are joined to the same two "
            "masters, so a GRC column groups by division, cluster or colour like any other.")

# ── RXL: the store x day RXL sale, a DAY-WISE PLAN and therefore a window block ────────────────
#
# Asked for 18-Nov-2026 for DAY-WISE-RXL-SUMMARY: VW_STORE_DAY_RXL_SALE (store x CAL_DATE, read off
# STORE_DAY_WISE_LIVE as of its last Sync) beside the report's own sale. Measured 18-Nov-2026: one row
# per store per day, no duplicate keys, 661 stores, Oct-2026 to Oct-2027 (Oct-26 and Oct-27 NULL).
#
# SAME AXIS AS SALE, the way GRC is: X_<window>__RXL_SALE_V is the RXL for exactly the days
# S_<window>__SALE_V sold in, so a report grouped by ST_CD x DATE with TD reads each store's RXL for
# each day next to what it actually sold. Two more measures read the CALENDAR MONTH of the anchor
# instead of a window - the whole month (FM) and what is left of it after the anchor (REM) - so the
# month target sits beside MTD. They carry the fixed period CM: X_CM__RXL_FM_V.
#
# STORE GRAIN ONLY. The view has no category or article, so a report grouped or filtered on anything
# but the store, its master attributes and DATE gets these columns blank - splitting a store's RXL
# across categories would be a guess. ART_TYPE included: RXL is the whole store, not one article type.
#
# VALUES ARE STORED IN LAKHS and go back to RUPEES here, so they meet SALE_V and the K / L toggle in
# one unit. RXL_PSF is RXL / store area recomputed on the group's totals, never summed: the window's
# RXL over the group's average daily area (the area of the stores with an RXL that day), so on one
# store-day it is that day's RXL per sq ft and over MTD it is the month-to-date RXL per sq ft.
# ── SALE ACH: MTD SALE ACH QTY% / VAL%, the month's run rate vs the month's sale budget ────────
#
# Asked for 19-Nov-2026, the same two columns the Variant Article page shows (base.ach_sql - ONE
# definition, so the two pages cannot disagree):
#   (MTD sale / MTD days x days in month) / Plan Store Live month sale budget, as a percent.
# Per anchor - the To date, or each DATE row when the report groups by DATE - MTD runs from the 1st.
#
# STORE x CATEGORY GRAIN, so it resolves what Plan Store Live resolves: the store, its master
# attributes, PLANT_TYPE, MAJ_CAT and the category's SEG / DIV / SUB_DIV / SSN (the same master map,
# LIVE_HIER_DIMS) - anything finer (article, colour, vendor, FLR ...) blanks the columns. ART_TYPE is
# a category SCOPE, exactly as there. A group is a RATIO OF SUMS - Σ projection / Σ budget over its
# budgeted store x categories - never an average of %s, so a ZONE row weighs each store by its budget.
#
# HORIZONTAL ONLY, like RXL's month readings: a % has no window to sit under in a turned layout.
ACH_MEASURES = ["MTD_SALE_ACH_QTY_PCT", "MTD_SALE_ACH_VAL_PCT"]
ACH_PERIOD = "MTD"
ACH_DIMS = ({"ST_CD", "MAJ_CAT", "DT"} | set(base.STORE_ATTRS) | {base.PLANT_COL}
            | set(LIVE_HIER_DIMS))
ACH_NOTE = ("MTD Sale ACH % is the month's run rate against the Plan Store Live sale budget: "
            "(MTD sale / MTD days x days in month) / month budget, per store x category and summed "
            "as a ratio up to the row. Anything finer than the category (article, colour, size, "
            "vendor ...) blanks these columns; ART_TYPE narrows the categories instead.")


def _ach_cols(defn):
    return [f"H_{ACH_PERIOD}__{m}" for m in (defn.get("ach_measures") or [])]


# ── GND: gondola actuals + the division's floor fixtures, the Variant page's GND button ────────
#
# Asked for 19-Nov-2026: the same four columns as Variant Article Data (base.gnd_sql / flf_sql - ONE
# definition each, so the two pages cannot disagree), both CURRENT snapshots with no date in them:
#   GND_ACTUAL_NEW, GND_BIG_SIZE_GND   latest GONDOLA_ACTUALS entry per store x category, SUMMED
#                                      over the group's store x categories.
#   FLR_INSTALLED_FIX, FLR_FL_AREA     SLV_SP_STORE_FLOOR over the space-plan floors of each store x
#                                      division, summed over the group's DISTINCT store x FLOORS - so a
#                                      ST_CD row counts each floor of the store once, a DIV row that
#                                      division's floors, and a ST_CD x MAJ_CAT row the category's
#                                      division floors (as the Variant page shows it).
#
# ENRICH ONLY - LEFT JOINed onto the rows the other blocks produce, never FULL OUTER like them. Both
# tables know store x categories the report has no sale or stock for, and as a block of its own GND
# would add every one of those as a row. Like the GRC dates (`gd`), it therefore needs at least one
# other measure, and a report of nothing but GND is refused with that sentence.
#
# Resolves what Plan Store Live resolves: the store, its master attributes, PLANT_TYPE, MAJ_CAT and
# the category's SEG / DIV / SUB_DIV / SSN (MIN off the master, one fixed hierarchy per category).
# Anything finer blanks it. ART_TYPE scopes the gondola's categories as there; the floors belong to
# the whole division, so ART_TYPE does not narrow them. A by-DATE report repeats the snapshot per day.
GND_MEASURES = ["GND_ACTUAL_NEW", "GND_BIG_SIZE_GND", "FLR_INSTALLED_FIX", "FLR_FL_AREA"]
GND_PERIOD = "NOW"
GND_DIMS = ({"ST_CD", "MAJ_CAT", "DT"} | set(base.STORE_ATTRS) | {base.PLANT_COL}
            | set(LIVE_HIER_DIMS))
GND_NOTE = ("GND is the store's latest gondola entry per category (ACTUAL_NEW, BIG_SIZE_GND - "
            "RETAIL_HUB.GONDOLA_ACTUALS) and the fixtures / area of the space-plan floors of each "
            "division (SLV_SP_STORE_FLOOR), as they stand now. Floors are counted once per store x "
            "floor. It fills the rows other measures produce, so pick at least one other measure; "
            "anything finer than the category blanks it.")
# ── ARTICLE H/V: the generic article's GP-PSF band vs its category, the Variant page's H/V ─────
#
# Asked 20-Nov-2026: the same label the Variant Article page's H/V button shows (base.hv_sql - ONE
# definition, so the two pages cannot disagree). TD / L7D / L4W GP-PSF of the GENERIC article
# against its category's, banded D / VV / V / N / H / HH / G when all three agree, else NA - the
# rules are spelt out over base.hv_sql. As at the To date, or each DATE row's own date.
#
# GENERIC-ARTICLE GRAIN. It fills only when the report groups by GEN_ART_NUMBER or ARTICLE_NUMBER
# (a variant reads its generic's label) and every other dimension is an attribute of the article -
# or of the store, when ST_CD is grouped too. With ST_CD: the generic in that store vs that store's
# category. Without: the generic across every store (a ST_CD filter narrows it; other store filters
# do not) vs the category across them. Anything else (store attributes without ST_CD, ...) blanks it.
#
# C_ART_STATUS (25-Nov-2026) rides the same family - the same shape: a text label per article key,
# LEFT JOINed onto finished rows, never summed. It is the Variant Article page's C-ART STATUS
# (base.cart_sql - DISPER of the latest BRONZE.ZDISC_ARTL row per store x variant), so it fills only
# when the report groups by BOTH ST_CD and ARTICLE_NUMBER (plus article / store attributes); any
# coarser row would hold many stores' or variants' statuses and blanks. A live master: the same
# value on every DATE row.
AHV_HV = "ARTICLE_HV"
AHV_CART = "C_ART_STATUS"
AHV_MEASURES = [AHV_HV, AHV_CART]
AHV_PERIOD = "NOW"
AHV_NOTE = ("ARTICLE H/V labels the GENERIC article by its GP-PSF against its category's over TD, "
            "last 7 days and last 4 weeks (D / VV / V / N / H / HH / G when all three land in one "
            "band, else NA) - the Variant Article page's H/V. Group by GEN_ART_NUMBER or "
            "ARTICLE_NUMBER (a variant reads its generic's label); add ST_CD for a per-store label. "
            "C-ART STATUS is DISPER of the latest ZDISC_ARTL row for the store x variant, as stored "
            "(0.5 = 50%, 250 = Rs 250 off MRP, B1G1); grouped by ST_CD + ARTICLE_NUMBER it is the "
            "variant's own status, grouped by ST_CD and coarser product keys (MAJ_CAT, DIV ...) it "
            "takes the value of the most recently updated variant row in that group; without "
            "ST_CD it is ONE value per MAJ_CAT x GEN_ART x colour (vendor, MRP ... do not split it) - the most recently "
            "updated store x variant status in the row's group, across the report's stores. Both fill the rows other measures produce, so pick at least one "
            "other measure.")


def _ahv_cols(defn):
    return [f"E_{AHV_PERIOD}__{m}" for m in (defn.get("ahv_measures") or [])]


def _ahv_fills(dims):
    """True when every row names ONE generic article (and ONE store, if it has store columns)."""
    if "GEN_ART_NUMBER" not in dims and "ARTICLE_NUMBER" not in dims:
        return False
    store_dims = {"ST_CD", base.PLANT_COL, base.FLR_COL} | set(base.STORE_ATTRS)
    return all(c in PV_ART_DIMS or (c in store_dims and "ST_CD" in dims)
               or (c == ALC_TYPE_COL and _alc_type_follows(dims)) for c in dims)


def _alc_type_follows(dims):
    """ART_TYPE_FINAL is per store x gen article x colour (see ALC_TYPE_COL), so with ST_CD and a
    gen / variant key in the grouping it adds no rows of its own - the row is still one store and
    one article, and H/V and C-ART still fill (10-Dec-2026: ST-MJ-GEN-CLR's C-ART went blank the
    day ART_TYPE_FINAL joined its grouping). Without those keys it splits rows by type, and a
    store-level label cannot be split the same way, so they stay blank."""
    return "ST_CD" in dims and ("GEN_ART_NUMBER" in dims or "ARTICLE_NUMBER" in dims)


def _cart_fills(dims):
    """True when every row names ONE store and ONE variant - C-ART STATUS's own grain."""
    return "ST_CD" in dims and "ARTICLE_NUMBER" in dims and _ahv_fills(dims)


def _cart_roll(dims):
    """True when a row holds MANY (store, variant) statuses: one store x many variants (store x
    MAJ_CAT, store x DIV ...) or - since 10-Dec-2026 - no store at all (DC-MJ-GEN-CLR: MAJ_CAT x
    GEN_ART x colour over every store, which used to blank because it has no ST_CD).

    C-ART STATUS is then rolled UP bottom-up: every (store, variant) status from cart_sql is mapped
    to the row's keys through the product / store masters, and the row takes ONE value - the status
    of the most recently updated row in the group (UDATE, ERDAT, VERSION), whichever store it is
    in. The report's store filters (RDC_CD, ST_STAT ...) narrow the stores it is picked from. Never
    summed - 0.5 is 50%, 150 is Rs 150 off MRP, B1G1 a scheme. One row per key, so no fan-out.
    """
    if _cart_fills(dims) or not any(c in PV_ART_DIMS for c in dims):
        return False
    store_dims = {"ST_CD", base.PLANT_COL, base.FLR_COL} | set(base.STORE_ATTRS)
    return all(c in PV_ART_DIMS or c in store_dims or c == "DT"
               or (c == ALC_TYPE_COL and _alc_type_follows(dims)) for c in dims)


CART_COL = f"E_{AHV_PERIOD}__{AHV_CART}"
# The product keys a C-ART roll-up picks its ONE value on (see the C-ART block in the builder).
_CART_ID_DIMS = {"MAJ_CAT", "GEN_ART_NUMBER", "ARTICLE_NUMBER", "NEW_COLOR_CODE", "COLOR_CODE",
                 "COLOR", "SIZE_1"}


def _cart_conds(defn):
    """The saved conditions on the C-ART STATUS column."""
    return [f for f in (defn.get("col_filters") or []) if f.get("col") == CART_COL]


def _cart_var_filter(defn, dims):
    """(extra joins, extra conds) applying a C-ART STATUS condition to each store x VARIANT row.

    On a rolled-up report (store x MAJ_CAT ... see _cart_roll) a condition on the C-ART column used
    to test the ROW: "is not blank" kept a category with any C-ART variant, but its sale and stock
    still summed every variant in it. Asked 25-Nov-2026: the condition should pick the VARIANTS -
    HA10 / FW_K_FUR_SLIPPER TD sale 333.32 (its C-ART variants), not 2,119 (all of them). So the
    same condition is tested on each fact row's own (store, variant) status, before any SUM: "is
    not blank" = C-ART variants only, "is blank" = the others, "= 0.5" = the 0.5 ones. A variant
    with no ZDISC_ARTL row has a NULL status. The roll-up's value is narrowed the same way (see the
    C-ART block), so the row-level test the condition still gets afterwards agrees with this one.
    """
    if not (_cart_roll(dims) and CART_COL in _ahv_cols(defn)):
        return "", []
    cc = _cart_conds(defn)
    if not cc:
        return "", []
    w = _col_where([CART_COL], cc, lambda _c: "czv.C_ART_STATUS")
    if not w:
        return "", []
    j = (f" LEFT JOIN {base.cart_sql()} czv ON czv.ST_CD = UPPER(TRIM(f.ST_CD)) "
         f"AND czv.ARTICLE_NUMBER = TRY_TO_NUMBER(TO_VARCHAR(f.ARTICLE_NUMBER))")
    return j, w


# measure -> (which lookup, source column)
_GND_MEAS_SRC = {"GND_ACTUAL_NEW": ("g", "ACTUAL_NEW"), "GND_BIG_SIZE_GND": ("g", "BIG_SIZE_GND"),
                 "FLR_INSTALLED_FIX": ("f", "INSTALLED_FIX"), "FLR_FL_AREA": ("f", "FL_AREA")}


def _gnd_cols(defn):
    return [f"J_{GND_PERIOD}__{m}" for m in (defn.get("gnd_measures") or [])]


def _gnd_cat_map(cats_only_app_gm=True):
    """UPPER(category) -> the master's own spelling and its hierarchy, one fixed row per category."""
    w = " WHERE TRIM(NVL(SEGMENT,'')) IN ('APP','GM')" if cats_only_app_gm else ""
    return (f"(SELECT UPPER(TRIM(MAJOR_CATEGORY_DESCRIPTION)) K, MIN(MAJOR_CATEGORY_DESCRIPTION) "
            f"AS MAJ_CAT, " + ", ".join(f"MIN({src}) AS {c}" for c, src in LIVE_HIER_DIMS.items())
            + f" FROM {base.PROD_TBL}{w} GROUP BY 1)")


def _gnd_blocks(defn, dims):
    """(gondola_sql | None, floor_sql | None, null_sel) - each lookup grouped to `dims` (DT never:
    a snapshot). None when the report does not pick that half; null_sel when it cannot resolve."""
    meas = defn.get("gnd_measures") or []
    cols = _gnd_cols(defn)
    if not cols:
        return None, None, []
    dconds = defn.get("dim_filters") or []
    used = set(dims) | set(defn["filters"]) | {f["col"] for f in dconds}
    if used - GND_DIMS - LIVE_SCOPE_DIMS:
        return None, None, [f'CAST(NULL AS FLOAT) AS "{c}"' for c in cols]

    def e(c):
        if c in ("ST_CD", "MAJ_CAT") or c in LIVE_HIER_DIMS:
            return f"f.{c}"
        if c == base.PLANT_COL:
            return base.PLANT_FILT_EXPR
        return f"sm.{c}"

    def where(scope_cats):
        w = []
        for k, vals in defn["filters"].items():
            if k == "DT" or k in LIVE_SCOPE_DIMS:
                continue
            if not vals:
                w.append("FALSE")
            else:
                lits = ", ".join(base._q(str(v).strip().upper()) for v in vals)
                w.append(f"UPPER(TRIM(TO_VARCHAR({e(k)}))) IN ({lits})")
        w += _dim_where([f for f in dconds if f["col"] not in LIVE_SCOPE_DIMS and f["col"] != "DT"],
                        e, GND_DIMS - {"DT"})
        join = ""
        if scope_cats:
            sc = []
            for k in LIVE_SCOPE_DIMS:
                if k in defn["filters"]:
                    vals = defn["filters"][k]
                    lits = ", ".join(base._q(str(v).strip().upper()) for v in vals)
                    sc.append(f"UPPER(TRIM(TO_VARCHAR(p2.{PROD_DIM_MAP[k]}))) IN ({lits})"
                              if vals else "FALSE")
            sc += _dim_where([f for f in dconds if f["col"] in LIVE_SCOPE_DIMS],
                             lambda c: f"p2.{PROD_DIM_MAP[c]}", LIVE_SCOPE_DIMS)
            if sc:
                join = (f" LEFT JOIN (SELECT UPPER(TRIM(p2.MAJOR_CATEGORY_DESCRIPTION)) K, "
                        f"MAX(IFF({' AND '.join(sc)}, 1, 0)) AS IN_SCOPE FROM {_prod_from(sc)} p2 "
                        f"GROUP BY 1) sc ON sc.K = UPPER(f.MAJ_CAT)")
                w.append("COALESCE(sc.IN_SCOPE, 1) = 1")
        return join, ((" WHERE " + " AND ".join(w)) if w else "")

    sel_d = ", ".join(f"{e(c)} AS {c}" for c in dims)
    grp_d = ", ".join(e(c) for c in dims)
    hier = ", ".join(f"cm.{c}" for c in LIVE_HIER_DIMS)
    g_sql = f_sql = None
    g_meas = [m for m in meas if _GND_MEAS_SRC[m][0] == "g"]
    f_meas = [m for m in meas if _GND_MEAS_SRC[m][0] == "f"]
    if g_meas:
        # The gondola's MC_DES under the master's spelling where the master knows it, so the key
        # meets the MAJ_CAT the sale side displays.
        base_g = (f"(SELECT g.ST_CD, COALESCE(cm.MAJ_CAT, g.MAJ_CAT) AS MAJ_CAT, {hier}, "
                  f"g.ACTUAL_NEW, g.BIG_SIZE_GND FROM {base.gnd_sql()} g "
                  f"LEFT JOIN {_gnd_cat_map(False)} cm ON cm.K = g.MAJ_CAT)")
        sc_join, w = where(True)
        g_sql = (f"SELECT {sel_d + ', ' if dims else ''}"
                 + ", ".join(f'ROUND(SUM(f.{_GND_MEAS_SRC[m][1]}),4) AS "J_{GND_PERIOD}__{m}"'
                             for m in g_meas)
                 + f" FROM {base_g} f{_plan_joins(used)}{sc_join}{w}"
                 + (f" GROUP BY {grp_d}" if dims else ""))
    if f_meas:
        # Category-level dims need the division's floors spread onto its categories; without them
        # the rows stay store x division. Either way DISTINCT (dims, store, floor) before the SUM,
        # so a floor two divisions share is counted once in any group that holds both.
        cat_level = bool(used & ({"MAJ_CAT", "SUB_DIV", "SSN"}))
        if cat_level:
            base_f = (f"(SELECT df.ST_CD, df.FL, cm.MAJ_CAT, {hier}, sf.INSTALLED_FIX, sf.FL_AREA "
                      f"FROM {base._div_floor_sql()} df JOIN {base._store_floor_sql()} sf "
                      f"ON sf.ST_CD = df.ST_CD AND sf.FL = df.FL "
                      f"JOIN {_gnd_cat_map()} cm ON UPPER(TRIM(cm.DIV)) = df.FL_DIV)")
        else:
            base_f = (f"(SELECT df.ST_CD, df.FL, CAST(NULL AS VARCHAR) AS MAJ_CAT, dm.SEG, "
                      f"dm.DIV, CAST(NULL AS VARCHAR) AS SUB_DIV, CAST(NULL AS VARCHAR) AS SSN, "
                      f"sf.INSTALLED_FIX, sf.FL_AREA "
                      f"FROM {base._div_floor_sql()} df JOIN {base._store_floor_sql()} sf "
                      f"ON sf.ST_CD = df.ST_CD AND sf.FL = df.FL "
                      f"LEFT JOIN (SELECT UPPER(TRIM(DIVISION)) K, MIN(DIVISION) AS DIV, "
                      f"MIN(SEGMENT) AS SEG FROM {base.PROD_TBL} "
                      f"WHERE TRIM(NVL(SEGMENT,'')) IN ('APP','GM') GROUP BY 1) dm "
                      f"ON dm.K = df.FL_DIV)")
        _j, w = where(False)
        inner = (f"SELECT DISTINCT {sel_d + ', ' if dims else ''}f.ST_CD AS GND_ST, f.FL AS GND_FL, "
                 f"f.INSTALLED_FIX, f.FL_AREA FROM {base_f} f{_plan_joins(used)}{w}")
        f_sql = (f"SELECT {', '.join(dims) + ', ' if dims else ''}"
                 + ", ".join(f'ROUND(SUM({_GND_MEAS_SRC[m][1]}),4) AS "J_{GND_PERIOD}__{m}"'
                             for m in f_meas)
                 + f" FROM ({inner})" + (f" GROUP BY {', '.join(dims)}" if dims else ""))
    return g_sql, f_sql, []


# ── ALLOCATION (ARS): the LATEST ARS run, store x gen article x colour ─────────────────────────
#
# Asked 03-Dec-2026 ("always pick latest version"): V2RETAIL.BRONZE.ARS_ST_GEN_CLR - the ARS
# allocation extract the Allocation > ARS Gen x Colour page reads (sf_ars_alloc.ARS_GEN_CLR) - as
# columns beside the report's sale and stock. ALWAYS EACH CATEGORY'S NEWEST RUN (_alc_latest): an
# allocation run is one decision at one instant, so there is no window or month axis, and a by-DATE
# report repeats the latest run on every day (like GND).
#
# ONLY THE ROW'S OWN QUANTITIES are offered - they add up at any grain. The roll-up blocks (ALC_QTY,
# the RNG_SEG / MVGR / FIT blocks, ALC_TTL, the MSA pool) are repeated onto every gen x colour row
# under their key and would be counted once per row here; read them on the Allocation page, which
# dedups them. Every column is TEXT in the bronze load and is cast with TRY_TO_DOUBLE.
#
# ENRICH ONLY, as GND: LEFT JOINed onto the rows the other measures produce. Resolves the store
# (ST_CD, its master attributes, ST_TYP), the category and its master SEG / DIV / SUB_DIV / SSN,
# GEN_ART_NUMBER and NEW_COLOR_CODE (the extract's CLR is the master's NEW_COLOR_CODE: 56,031 of
# 58,307 gen x colour pairs, against 24,778 for COLOR_CODE and 121 for COLOR - 03-Dec-2026).
# Anything finer or other (variant, COLOR, size, vendor, ART_TYPE ...) blanks the columns.
ALC_SRC_TBL = "V2RETAIL.BRONZE.ARS_ST_GEN_CLR"
ALC_PERIOD = "ALC"
ALC_MEASURE_GROUPS = {
    "Before / after the run": ["OPT_MBQ", "BEFORE_ST_TTL", "AFTER_STK_TTL_Q", "OPT_REQ",
                               "VAR_SHORT_BU", "PD_SALE"],
    "Allocated / hold": ["ALLOC_Q_MACHINE", "HOLD_QTY", "FROM_HOLD_QTY", "HOLD_Q_INIT",
                         "HOLD_Q_CLS"],
    "Warehouse / sizes": ["OPT_MBQ_WH", "OPT_REQ_WH", "BGT_SZ_COUNT", "SZ_COUNT_WITH_MSA",
                          "SZ_COUNT_AFTER_ALC"],
}
ALC_MEASURES = [m for g in ALC_MEASURE_GROUPS.values() for m in g]
ALC_DIMS = ({"ST_CD", "MAJ_CAT", "DT", "GEN_ART_NUMBER", "NEW_COLOR_CODE"} | set(base.STORE_ATTRS)
            | {base.PLANT_COL} | set(LIVE_HIER_DIMS))
ALC_NOTE = ("Allocation is each category's LATEST ARS run (BRONZE.ARS_ST_GEN_CLR, last 7 days), read at "
            "store x gen article x NEW_COLOR_CODE - the same on every DATE row. Only the row's own "
            "quantities, so they add up at any grain. It fills the rows other measures produce: pick "
            "at least one other measure. Group by NEW_COLOR_CODE (not COLOR). With GEN_ART_NUMBER and "
            "NEW_COLOR_CODE in the rows, article attributes (GEN_ART_DESC, MRP, REG_SEG, vendor, M_ "
            "attributes, an ART_TYPE filter ...) are fine: the quantity sits once per gen x colour "
            "(and store, if grouped), so totals stay right. Anything else outside these "
            "(variant, size, COLOR ...) blanks these columns.")


def _alc_cols(defn):
    return [f"Q_{ALC_PERIOD}__{m}" for m in (defn.get("alc_measures") or [])]


# ARTICLE DESCRIPTORS ON A GEN x COLOUR ROW (asked 03-Dec-2026 for DC-MJ-GEN-CLR, whose rows are gen
# article x NEW_COLOR_CODE but also carry MRP, REG_SEG, vendor, the M_ attributes ...). None of them
# is in the extract, and before this any one of them blanked the Allocation columns. When the report
# is AT LEAST gen article x colour, they are product-master attributes riding on that key: the block
# is read at the key the extract does resolve and joined on that key alone.
#
# COUNTED ONCE PER KEY. The master is per VARIANT, so a gen x colour can still split across rows -
# measured 03-Dec-2026 on the latest run: 6,742 of 56,669 gen x colour keys carry more than one
# RANGE_SEGMENT, 36 more than one MRP. Repeating the run's quantity on each of those rows would
# overstate every total above them, so it sits on ONE row per key (ordered by the descriptors) and
# the others read blank. Filters on a descriptor (ART_TYPE ...) are not re-applied inside the block:
# it only fills rows the other measures produced, which those filters have already narrowed.
#
# Only at gen x colour or finer: below that (say MAJ_CAT x REG_SEG) one row per key would hand a whole
# category's allocation to whichever segment sorts first - that is still blank.
ALC_ATTR_DIMS = set(base.PROD_ATTRS) | {"GEN_ART_DESC"}


def _alc_block(defn, dims):
    """(sql | None, null_sel, once_by): each category's latest ARS run grouped to the dims the extract
    resolves (never DT), or NULL columns when the report groups / filters on something it cannot.
    once_by: the article descriptors in `dims` (ALC_ATTR_DIMS) - non-empty means the block is keyed
    on the other dims only and must be placed once per key (see ALC_ATTR_DIMS)."""
    cols = _alc_cols(defn)
    if not cols:
        return None, [], []
    dconds = defn.get("dim_filters") or []
    used = set(dims) | set(defn["filters"]) | {f["col"] for f in dconds}
    extra = used - ALC_DIMS
    # ART_TYPE_FINAL is the extract's own value at store x gen x colour, so with ST_CD in the rows it
    # is a descriptor like the rest (23-Dec-2026: it blanked these columns on ST-MJ-GEN-CLR). Without
    # ST_CD one gen x colour has several types and the quantity cannot be split - still blank.
    attrs = ALC_ATTR_DIMS | ({ALC_TYPE_COL} if "ST_CD" in dims else set())
    if extra and not (extra <= attrs and {"GEN_ART_NUMBER", "NEW_COLOR_CODE"} <= set(dims)):
        return None, [f'CAST(NULL AS FLOAT) AS "{c}"' for c in cols], []
    # At gen x colour the hierarchy is a descriptor too: the row takes SEG / DIV / SUB_DIV / SSN off
    # the variant, the block off the category (MIN per MAJ_CAT), and 103 of 55,279 keys disagree on
    # SSN (03-Dec-2026) - joined on, they would lose their allocation. Filters on them still apply.
    desc = extra | (set(LIVE_HIER_DIMS) if extra else set())
    once_by = [c for c in dims if c in desc]
    dims = [c for c in dims if c not in desc]

    def e(c):
        if c in ("ST_CD", "MAJ_CAT", "GEN_ART_NUMBER", "NEW_COLOR_CODE") or c in LIVE_HIER_DIMS:
            return f"f.{c}"
        if c == base.PLANT_COL:
            return base.PLANT_FILT_EXPR
        return f"sm.{c}"

    w = []
    for k, vals in defn["filters"].items():
        if k == "DT" or k in extra:
            continue
        if not vals:
            w.append("FALSE")
        else:
            lits = ", ".join(base._q(str(v).strip().upper()) for v in vals)
            w.append(f"UPPER(TRIM(TO_VARCHAR({e(k)}))) IN ({lits})")
    w += _dim_where([f for f in dconds if f["col"] != "DT" and f["col"] not in extra], e,
                    ALC_DIMS - {"DT"})
    meas = defn.get("alc_measures") or []
    hier = ", ".join(f"cm.{c}" for c in LIVE_HIER_DIMS)
    # The category under the master's spelling where the master knows it (as GND), so the key meets
    # the MAJ_CAT the sale side displays; the hierarchy off the master, one fixed row per category.
    src = (f"(SELECT UPPER(TRIM(a.ST_CD)) AS ST_CD, COALESCE(cm.MAJ_CAT, a.MAJ_CAT) AS MAJ_CAT, "
           f"{hier}, TRY_TO_NUMBER(a.GEN_ART) AS GEN_ART_NUMBER, "
           f"NVL(NULLIF(TRIM(a.CLR), ''), 'NA') AS NEW_COLOR_CODE, "
           + ", ".join(f'TRY_TO_DOUBLE(a."{m}") AS "{m}"' for m in meas)
           + f" FROM {ALC_SRC_TBL} a LEFT JOIN {_gnd_cat_map(False)} cm "
           f"ON cm.K = UPPER(TRIM(a.MAJ_CAT)) "
           f"WHERE {_alc_latest('a')})")
    sel_d = ", ".join(f"{e(c)} AS {c}" for c in dims)
    grp_d = ", ".join(e(c) for c in dims)
    sql = (f"SELECT {sel_d + ', ' if dims else ''}"
           + ", ".join(f'ROUND(SUM(f."{m}"),4) AS "Q_{ALC_PERIOD}__{m}"' for m in meas)
           + f" FROM {src} f{_plan_joins(used - extra)}"
           + ((" WHERE " + " AND ".join(w)) if w else "")
           + (f" GROUP BY {grp_d}" if dims else ""))
    return sql, [], once_by


# ── ALLOC DISP: the display norm per store x category (asked 14-Dec-2026 for ST-MJ) ─────────────
#
# V2RETAIL.AKS_GOLD.VW_ALLOC_DESP_CUR_MONTH (live over AKS_OPS.ALLOC_DESP, Planning > Open Stock >
# Alloc Disp uploads): one row per ST_CD x MAJ_CAT x MONTH. The CURRENT calendar month (IST) is picked
# HERE (ADP_MONTH), never left to the view: on 22-Dec-2026 Planning recreated it with ALL months, name
# unchanged, and the report added DEC + JAN + FEB together (fixed 23-Dec-2026). Switched 22-Dec-2026 from VW_ALLOC_DESP + "latest MONTH_YEAR", which showed
# FEB-2027 in December once future months were uploaded. Measured then: DEC-2026, 354,879 rows, 642
# stores x 557 categories, no duplicate keys. EMPTY (blank columns) until the current month is
# uploaded. A by-DATE report repeats the norm on every day.
#
# ENRICH ONLY, as Allocation: LEFT JOINed onto the rows the other measures produce. Resolves the
# store (ST_CD, its master attributes, ST_TYP, plant) and the category with its master SEG / DIV /
# SUB_DIV / SSN. Grouping finer (article, colour, size, vendor ...) blanks the columns; a FILTER on
# such a column (ST-MJ's ART_TYPE list) is skipped inside the block - see _adp_block.
# DISP Q / DISP V / FIXTURE add up; DISP CONSIDERATION (a %) and ACC DENSITY are norms, so above
# store x category they read the simple AVERAGE of the store x category rows under the row.
ADP_VIEW = "V2RETAIL.AKS_GOLD.VW_ALLOC_DESP_CUR_MONTH"
ADP_MONTH = ("a.MONTH_ID = TO_NUMBER(TO_CHAR(CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP()), "
             "'YYYYMM'))")
ADP_PERIOD = "ADP"
ADP_SUM = ["DISP_Q", "DISP_V", "FIXTURE"]
ADP_AVG = ["DISP_CONSIDERATION", "ACC_DENSITY"]
ADP_MEASURES = ADP_SUM + ADP_AVG
ADP_MEASURE_GROUPS = {"Display (summed)": ADP_SUM,
                      "Norms (average above store x category)": ADP_AVG}
ADP_DIMS = ({"ST_CD", "MAJ_CAT", "DT"} | set(base.STORE_ATTRS) | {base.PLANT_COL}
            | set(LIVE_HIER_DIMS))
ADP_NOTE = ("Alloc Disp is VW_ALLOC_DESP_CUR_MONTH (Planning > Open Stock > Alloc Disp), the current "
            "month, per store x MAJ_CAT - the same on every DATE row, blank until that month is "
            "uploaded. DISP Q, DISP V and FIXTURE add up; DISP "
            "CONSIDERATION and ACC DENSITY are averaged above store x category. It fills the rows "
            "other measures produce: pick at least one other measure. Store, category and its "
            "SEG / DIV / SUB_DIV / SSN only - grouping on an article, colour, size, vendor ... blanks "
            "these columns; a filter on one (ART_TYPE ...) narrows the rows but not the norm.")


def _adp_cols(defn):
    return [f"Q_{ADP_PERIOD}__{m}" for m in (defn.get("adp_measures") or [])]


def _adp_block(defn, dims):
    """(sql | None, null_sel): the current Alloc Disp month grouped to the dims (never DT), or NULL
    columns when the report groups / filters on something it cannot resolve."""
    cols = _adp_cols(defn)
    if not cols:
        return None, []
    dconds = defn.get("dim_filters") or []
    if set(dims) - ADP_DIMS:
        return None, [f'CAST(NULL AS FLOAT) AS "{c}"' for c in cols]
    # A filter on a column the view cannot resolve (ST-MJ's ART_TYPE list ...) is not re-applied
    # inside the block: it only fills rows the other measures produced, already narrowed by it.
    used = (set(dims) | set(defn["filters"]) | {f["col"] for f in dconds}) & ADP_DIMS

    def e(c):
        if c in ("ST_CD", "MAJ_CAT") or c in LIVE_HIER_DIMS:
            return f"f.{c}"
        if c == base.PLANT_COL:
            return base.PLANT_FILT_EXPR
        return f"sm.{c}"

    w = []
    for k, vals in defn["filters"].items():
        if k == "DT" or k not in ADP_DIMS:
            continue
        if not vals:
            w.append("FALSE")
        else:
            lits = ", ".join(base._q(str(v).strip().upper()) for v in vals)
            w.append(f"UPPER(TRIM(TO_VARCHAR({e(k)}))) IN ({lits})")
    w += _dim_where([f for f in dconds if f["col"] != "DT" and f["col"] in ADP_DIMS], e,
                    ADP_DIMS - {"DT"})
    meas = defn.get("adp_measures") or []
    hier = ", ".join(f"cm.{c}" for c in LIVE_HIER_DIMS)
    src = (f"(SELECT UPPER(TRIM(a.ST_CD)) AS ST_CD, COALESCE(cm.MAJ_CAT, a.MAJ_CAT) AS MAJ_CAT, "
           f"{hier}, " + ", ".join(f'CAST(a."{m}" AS FLOAT) AS "{m}"' for m in meas)
           + f" FROM {ADP_VIEW} a LEFT JOIN {_gnd_cat_map(False)} cm "
           f"ON cm.K = UPPER(TRIM(a.MAJ_CAT)) WHERE {ADP_MONTH})")
    sel_d = ", ".join(f"{e(c)} AS {c}" for c in dims)
    grp_d = ", ".join(e(c) for c in dims)
    agg = lambda m: "AVG" if m in ADP_AVG else "SUM"
    sql = (f"SELECT {sel_d + ', ' if dims else ''}"
           + ", ".join(f'ROUND({agg(m)}(f."{m}"),4) AS "Q_{ADP_PERIOD}__{m}"' for m in meas)
           + f" FROM {src} f{_plan_joins(used)}"
           + ((" WHERE " + " AND ".join(w)) if w else "")
           + (f" GROUP BY {grp_d}" if dims else ""))
    return sql, []


RXL_TBL ="V2RETAIL.AKS_GOLD.VW_STORE_DAY_RXL_SALE"
RXL_WIN_MEASURES = ["RXL_SALE_V", "RXL_PSF"]
RXL_CM_MEASURES = ["RXL_FM_V", "RXL_REM_V"]
RXL_MEASURES = RXL_WIN_MEASURES + RXL_CM_MEASURES
RXL_PERIOD = "CM"
RXL_DIMS = {"ST_CD", "DT"} | set(base.STORE_ATTRS) | {base.PLANT_COL}
RXL_NOTE = ("RXL is the store x day RXL sale (VW_STORE_DAY_RXL_SALE), in rupees. RXL Sale V and PSF are "
            "summed over the same windows as sale; Full Month and Remaining Month read the calendar "
            "month of the To date. Store grain only: grouping or filtering on a category, article or "
            "any product column (ART_TYPE included) blanks these columns.")

# ── PO: the OPEN ORDER BOOK, a position and nothing else ───────────────────────────────────────
#
# VW_PO_PENDING_NEW IS PENDING-ONLY, and every column below is shaped by that one fact. Measured
# 22-Sep-2026: all 122,416 rows carry PENDING_PO_QUANTITY > 0. A PO line that has been received in
# full is not in the view - it has LEFT it. So the view is a POSITION AS IT STANDS NOW, in the same
# sense a stock tag is, and it has no history in it to put on any other axis.
#
# WHICH IS WHY THERE IS NO WINDOW HERE. The obvious-looking move is to window ACTUAL_PO_QUANTITY on
# DOC_DT and call the column "PO raised MTD". It would be wrong, and wrong in the direction nobody
# checks: the lines received during that very month have already dropped out of the view, so the
# column would shrink day by day while claiming to report a month that had finished. There is no
# way to read a flow out of a table that only keeps what has not happened yet. DOC_DT is offered
# as a FILTER on the block instead, where "raised since 1-Sep and still open" is exactly true.
#
# ONE COLUMN PER MEASURE, no axis token in the middle - but the wide name still spells
# O_PO__<measure>, with PO standing in for the period. That is not decoration: the vertical and
# period turns both build a cell as prefix + period + '__' + measure, uniformly across every
# family, and a block that spelled its columns differently would need a special case in each of
# them. See _period_slots.
PO_TBL = base.PO_TBL
# The one period this block has, and the label its row carries in the period layout. It cannot
# collide with a window code, a stock tag or a month token - none of them is spelled PO.
PO_PERIOD = "PO"
# The variant grid's ten, plus the distinct PO count - which only means something above the
# article, so that grid leaves it out. Same reasoning as GRC's two extras above.
PO_MEASURES = list(base.PO_MEASURES) + ["PO_COUNT"]
# WHAT EACH ONE IS, and every one of them is "over the lines that are still open" - that is the
# view's population and no measure here can escape it.
#
#   PEND   what is still to come                 PENDING_PO_QUANTITY / _VALUE
#   ORD    what those same lines were ordered at  ACTUAL_PO_QUANTITY / _VALUE. NOT "what was
#          ordered this year": a fully-received line is gone, so this is the ordered size of the
#          open book, and PEND / ORD is how much of it is still outstanding.
#   GR     what has already landed against them   GR_QTY. ORD - GR = PEND, by construction.
#   OVD    the part whose ex-factory date has passed. The overdue test is the block's one use of
#          a date, and EX_FAC_DT is DD.MM.YYYY TEXT - TRY_TO_DATE with the explicit format, never
#          the AUTO parse, which reads 01.02.2026 as a January date.
#   REL /  pending split by PO_STATS. Measured 22-Sep-2026 the book is 3,782 RELEASE lines against
#   UNREL  118,634 UNRELEASE, so the split is most of what anyone asks this table.
#   LINES  PO line count            COUNT(*)
#   COUNT  distinct purchase orders COUNT(DISTINCT PO_NUMBER). Safe here and nowhere else in this
#          file: this block is ONE aggregate straight off the view, with no daily rollup underneath
#          it for a distinct count to be taken twice over.
# base.po_sum, qualified onto this file's fact-shaped row - which aliases the view `f` so that
# _dim_expr, _joins and _filter_sql apply to it verbatim - plus the one measure that is this
# page's own.
PO_AGG = {m: base.po_sum(m, lambda c: f"f.{c}") for m in base.PO_SRC}
PO_AGG["PO_COUNT"] = "COUNT(DISTINCT f.PO_NUMBER)"
# The four that need a PREDICATE as well as a column: (source column, which test). The overdue
# test is completed at build time because it compares against the run's anchor, and in view mode
# that anchor is an EXPRESSION which has to re-resolve on every read of the published view.
#
# DD.MM.YYYY IS PASSED EXPLICITLY. Snowflake's AUTO date parse reads 01.02.2026 as 1-Feb by one
# convention and 2-Jan by another depending on what it has already seen in the column, and this
# column is text in exactly that ambiguous shape - which is the same trap the SRM TNA report walked
# into. TRY_TO_DATE with the format named leaves nothing to infer.
PO_DATE_FMT = base.PO_DATE_FMT
PO_COND_AGG = {m: (f"f.{src}", which) for m, (src, which) in base.PO_COND_AGG.items()}
PO_NOTE = ("PO is the OPEN order book as it stands now - that view holds only lines still pending, "
           "so a received line has left it. Every PO column is therefore a position, like a stock "
           "tag, and there is no window reading of it: 'PO raised MTD' cannot be read from a table "
           "that keeps only what has not arrived. It is also blank when the report groups by DATE, "
           "for the same reason - one live position stamped onto thirty days is the same number "
           "told thirty times. Filter DOC_DT for 'raised since X and still open'.")
# PO IS ALMOST ENTIRELY A DC BOOK. Measured 22-Sep-2026: DH24 61,794 lines and DW01 56,839 of
# 122,416, so 97% of it sits at the two big DCs and the stores carry a trickle. Grouping a PO
# report by store is legitimate and is not blocked - it simply returns what the book actually says,
# which is two large rows and a long tail. Said here so nobody reads the tail as a data fault.

# ── PO / GRC (PO VARIANT): the Variant Article page's 20 KPIs, in the builder (2026-10-26) ─────
#
# A block of its own beside GRC and PO (OPEN), which stay as they were - saved reports and their
# published views depend on them. Same sources, names and formulas as the Variant Article page
# (base.PO_COLS / GRC_COLS / ST311_COLS), all as at the report's anchor (the To date, or the
# view-mode expression):
#   CM..CM+5-DEL-PEND-PO-QTY/VAL  BRONZE.ST_VAR_PO pending on lines raised by the anchor, by
#                                 delivery month (EKET-EINDT); CM = the anchor's month
#   GRC-TD/MTD/YTD-QTY/VAL        BRONZE.ST_VAR_PO_GRC net receipts by GRC date
#   ST LAST / ST FIRST GRC DATE   latest / earliest store 311 receipt in the 365 days to the
#                                 anchor, stores only - MAX / MIN across whatever the report groups
# The KPI names carry their own window, so the WINDOWS picker does not touch them. Grouped by DATE
# (or with DATE filtered on) the GRC KPIs go per day; pending PO and the dates are blank, for the
# reason the PO (OPEN) block blanks.
#   F_GRC_DATE / L_GRC_DATE       the article's first / last goods-receipt date off
#                                 SILVER.VW_PRODUCT_MASTER (db-scripts/468) - a KPI, not a grouping:
#                                 MIN / MAX over the master's articles in each row's PRODUCT key,
#                                 LEFT JOINed onto the finished rows so it never adds one. Store keys
#                                 do not narrow it (the date is the article's, company-wide).
# The wide column is V_PV__<KPI>: the uniform prefix + period +
# '__' + measure every layout turn builds on. The two dates are horizontal-only - the turned
# layouts put every value into one numeric column, which a date cannot share.
PV_PERIOD = "PV"
PV_PO = list(base.PO_COLS)
PV_GRC = list(base.GRC_COLS)
PV_ST311 = list(base.ST311_COLS)
PV_ART_DATES = list(base.GRC_DATE_COLS)
PV_DATES = PV_ST311 + PV_ART_DATES
# STORE-HUB-SIT-QTY / -VAL: in transit TO the row's location (FINAL_DEST) per variant, off
# GOLD.HUB_INTRANSIT_HU_ART (FINAL_DEST x ARTICLE) - see base.SIT_COLS. A live snapshot like pending PO, so it blanks for
# the same reason when grouped by DATE. Appended last so a saved report's column order holds.
PV_SIT = list(base.SIT_COLS)
# STO_PEN_QTY: STO picking pending at the picking DC (PLANT) per variant, off
# BRONZE.ZWM_PICKING_PEN_PRD_RFC_SF.PEN_QTY - see base.STO_COLS. A snapshot like SIT, same blanking.
# ST_STO_PEN_QTY: the same PEN_QTY keyed on the receiving STORE instead of PLANT.
PV_STO = list(base.STO_COLS)
PV_MEASURES = PV_PO + PV_GRC + PV_DATES + PV_SIT + PV_STO
# The report dimensions an article-level row can resolve - the fact's product keys and the product
# master's attributes. The F / L GRC DATE join keys on whichever of these the report groups by.
PV_ART_DIMS = {"ARTICLE_NUMBER", "GEN_ART_NUMBER", "ARTICLE_DESC", "COLOR", "SIZE_1", "MAJ_CAT",
               "SEG", "GEN_ART_DESC"} | set(PROD_DIM_MAP)
PV_NOTE = ("PO / GRC (PO VARIANT) - the Variant Article page's KPIs off the PO Variant Article "
           "tables, as at the To date: pending PO by delivery month (CM = the To date's month; "
           "lines due earlier are in no band), net GRC TD / MTD / YTD by GRC date, and the store "
           "311 receipt dates (stores only, 365 days to the To date; latest / earliest across the "
           "group); F / L_GRC_DATE are the product master's first / last goods-receipt date per "
           "article, earliest / latest across the row's articles; STORE-HUB-SIT-QTY / VAL are "
           "what is in transit TO the row's location now (HUB_INTRANSIT_HU_ART, QTY / VALUE by "
           "FINAL_DEST - on a hub row that is stores' returns to the hub); STO_PEN_QTY is STO "
           "picking still pending at the picking DC (ZWM_PICKING_PEN_PRD_RFC_SF PEN_QTY by PLANT x "
           "variant - store rows blank); ST_STO_PEN_QTY is the same pending keyed on the RECEIVING "
           "store (STORE x variant) - never add the two, each is the whole book. Not affected by the Windows picker. Grouped by DATE, GRC goes per day and "
           "pending PO, SIT, STO and the dates are blank. The dates show in the Horizontal layout only.")

# BOTH VIEWS RESOLVE EVERY DIMENSION IN THE CATALOGUE, and that is measured, not assumed.
#
# Each carries a plant code and an article number, which is all the two masters need - so rather
# than a private dimension list with its own blanking rules (the Sale Plan and Month Plan blocks
# each need one, because the plan genuinely stops at the category), both blocks SHAPE THEIR ROWS
# TO LOOK LIKE THE SALE FACT and then hand them to _dim_expr, _joins and _filter_sql verbatim. One
# definition of what MAJ_CAT means, one of how CLUSTER is reached, no second copy to drift.
#
# Coverage against SILVER.VW_PRODUCT_MASTER - the master `pv` joins, and the one that decides
# whether a grouping resolves - measured 22-Sep-2026:
#   GRC, FY-to-date   916,773 rows, 0 unmatched, 0.000% of value unresolved
#   PO, whole book    122,563 rows, 0 unmatched, 0.000% of value unresolved
# Against the MIS store master, both are 0 rows with no plant. So neither block needs the blanking
# machinery, and a PO or GRC column grouped by SUB_DIV or NEW_COLOR_DESC is complete.
#
# NOT the BRONZE.DIM_PRODUCT bridge the Day Ref block uses. That one is filtered to rows with a
# non-blank MAJ_CAT and a GEN_ART_NUMBER, and against IT the same two views lose 4.6% and 36.8% of
# their value respectively - the PO book is full of articles bought for a season the narrower
# bridge has not got to yet. Day Ref must use it, because it has to tie to a proc that uses it;
# these two must not, and the difference is the whole of that 36.8%.
#
# The four variant columns the sale fact carries physically - GEN_ART_NUMBER, COLOR, SIZE_1 and the
# article description - are read off the master here, since neither view has them. They are joined
# ONLY when the report actually names one; a GRC report grouped by store and category never pays
# for it.
GP_ART_DIMS = {"GEN_ART_NUMBER", "COLOR", "SIZE_1", "ARTICLE_DESC", "GEN_ART_DESC"}
GP_ART_CTE = f"""gp_art AS (
    SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) AN, TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) GEN_ART_NUMBER,
           ARTICLE_DESCRIPTION AS GEN_ART_DESC,
           NVL(NULLIF(TRIM(COLOR),''),'NA') COLOR, NVL(NULLIF(TRIM(SIZE1),''),'NA') SIZE_1
      FROM {base.PROD_TBL}
    QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER)
                               ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)"""


def _gp_fact_cols(art):
    """The five columns a GRC / PO row needs in order to be read as a sale-fact row.

    `art` says whether the gp_art bridge was joined. When it was not, the four variant columns are
    NULL rather than absent: _dim_expr names f.COLOR whether or not the report groups by it (a
    filter or a condition can name it too), so the column has to EXIST on every shape of the row.
    Nothing reads a NULL one, because the only thing that would have is the grouping that caused
    the bridge to be joined in the first place.
    """
    if art:
        return ("a.GEN_ART_NUMBER, a.GEN_ART_DESC, a.COLOR, a.SIZE_1")
    return ("CAST(NULL AS NUMBER) GEN_ART_NUMBER, CAST(NULL AS VARCHAR) GEN_ART_DESC, "
            "CAST(NULL AS VARCHAR) COLOR, CAST(NULL AS VARCHAR) SIZE_1")


def _gp_art_join(art, key):
    """The bridge join, or nothing. `key` is the block's article expression."""
    return f" LEFT JOIN gp_art a ON a.AN = {key}" if art else ""


# ══════════════════════════════════════════════════════════════════════════════
# definition
# ══════════════════════════════════════════════════════════════════════════════
# ── COLUMN RENAMES: a saved definition still speaking the old master's vocabulary ─────────────
#
# db-scripts/377 renamed two columns on the MIS store master - PLANT_TYPE -> ST_TYP and
# STATUS -> ST_STAT - and a saved report is a STRING, so every definition written before that day
# still names the old ones.
#
# THIS FAILED SILENTLY, AND THAT IS THE WHOLE REASON IT IS HERE. _clean_def drops any column not
# in DIM_COLS rather than escaping it, which is right for an injection surface and wrong for a
# rename: the two conditions on RDC-MJ - STATUS <> 'IN-ACT' and PLANT_TYPE = 'STORE' - were
# discarded on every run, so a report meant to cover 537 trading STORES silently covered all 795
# plants. The DCs alone put Rs 165 Cr of DH24 warehouse stock into a store report, and nothing
# anywhere said a filter had been thrown away. Measured 16-Sep-2026: 2 of 11 saved reports affected
# (rdc-mj, rdc-var-article-rpt), both carrying exactly this pair.
#
# Applied on READ as well as on save, so the editor shows a migrated condition instead of a blank
# row it cannot match to its catalogue - which is what leads someone to re-pick it by hand and get
# the operator wrong. The stored JSON is left alone until the next ordinary save rewrites it.
#
# ADD A LINE HERE WHENEVER A DIM COLUMN IS RENAMED. It is append-only and costs nothing: a name
# that no longer appears in any definition simply never matches.
RENAMED_DIM_COLS = {
    "PLANT_TYPE": "ST_TYP",       # db-scripts/377
    "STATUS":     "ST_STAT",      # db-scripts/377
}


def _migrate_col(c):
    """One column name, moved to its current spelling. Unknown names pass through untouched -
    this maps renames, it does not validate; DIM_COLS still decides what survives."""
    c = str(c or "").strip().upper()
    return RENAMED_DIM_COLS.get(c, c)


def _migrate_def(d):
    """A saved definition with every dim column moved to its current spelling.

    Touches the four places a column name can be stored - group_by, filters, col_filters and
    dim_filters - because a rename lands in all of them and half a migration is worse than none.
    Returns a NEW dict; the caller's copy (and the row in MIS_REPORT_DEF) is not modified."""
    if not isinstance(d, dict):
        return d
    out = dict(d)
    if isinstance(d.get("group_by"), list):
        out["group_by"] = [_migrate_col(c) for c in d["group_by"]]
    if isinstance(d.get("filters"), dict):
        out["filters"] = {_migrate_col(k): v for k, v in d["filters"].items()}
    for key in ("col_filters", "dim_filters"):
        if isinstance(d.get(key), list):
            out[key] = [dict(f, col=_migrate_col(f.get("col")))
                        if isinstance(f, dict) else f for f in d[key]]
    return out


def _clean_def(d):
    """Validate a definition and return it normalised.

    Every list is filtered against the catalogue rather than escaped, because these values are
    interpolated into SQL. A column name that is not in DIM_COLS never reaches the query - it is
    dropped here, so there is no injection surface to get wrong later.
    """
    # BEFORE anything is matched against the catalogue: a column that was renamed out from under a
    # saved report is migrated, not dropped. See RENAMED_DIM_COLS.
    d = _migrate_def(d or {})
    seen, group_by = set(), []
    for c in (d.get("group_by") or []):
        c = str(c).strip().upper()
        if c in DIM_COLS and c not in seen:
            seen.add(c)
            group_by.append(c)

    want_w = {str(x).strip().upper() for x in (d.get("windows") or [])}
    want_m = {str(x).strip().upper() for x in (d.get("measures") or [])}
    want_t = {str(x).strip().upper() for x in (d.get("stock_tags") or [])}
    # Order follows the catalogue, never the request, so two reports with the same columns come
    # out in the same order and an export stays comparable.
    # NO SILENT DEFAULTS. These used to fall back to ["TD"] and ["SALE_V","SALE_Q","GM_V"] when the
    # caller sent an empty list, which meant deselecting every window and saving handed the windows
    # straight back - the editor reopened showing TD and three measures nobody had chosen.
    #
    # An empty selection is a legitimate report: drop every window and measure and you get a pure
    # STOCK report, dimensions plus stock tags, which is exactly what a report called
    # ARS_STOCK_REPORT wants. build_sql emits the stock-only shape for it.
    #
    # What is NOT legitimate is a report with no measures of any kind, so that is rejected below
    # rather than quietly filled in.
    want_r = {str(x).strip().upper() for x in (d.get("ref_measures") or [])}
    wins = [w for w in WINDOWS if w in want_w]
    meas = [m for m in SALE_MEASURES if m in want_m]
    tags = [t for t in ALL_STOCK_TAGS if t in want_t]
    ref = [m for m in REF_MEASURES if m in want_r]
    # SALE PLAN, MONTH, MONTH PLAN (360), GRC and PO (open) were REMOVED from the builder on
    # 2026-10-26. A saved definition that still lists them is not refused - those picks are
    # dropped here, so every block below sees them empty and builds nothing for them. GRC and PO
    # now come only from the PO / GRC (PO Variant) box (pv_measures).
    plan, mmeas, months, grc, po = [], [], [], [], []
    want_pv = {str(x).strip().upper() for x in (d.get("pv_measures") or [])}
    pvm = [m for m in PV_MEASURES if m in want_pv]
    # PLAN STORE LIVE. Its months are saved as the user picked them - the AUTO tokens stay tokens,
    # so ALL / FWD re-resolve on every run (_live_resolve) instead of freezing at save time.
    want_l = {str(x).strip().upper() for x in (d.get("live_measures") or [])}
    live = [m for m in LIVE_MEASURES if m in want_l]
    want_lm = {str(x).strip().upper() for x in (d.get("live_months") or [])}
    live_months = ([t for t in LIVE_AUTO if t in want_lm]
                   + sorted(t for t in want_lm if _MONTH_ABS_RE.match(t)))
    live_rdc_split = bool(d.get("live_rdc_split"))
    # DISP VS SALE - the same two lists on the same month axis.
    want_dv = {str(x).strip().upper() for x in (d.get("dvs_measures") or [])}
    dvs = [m for m in DVS_MEASURES if m in want_dv]
    want_dm = {str(x).strip().upper() for x in (d.get("dvs_months") or [])}
    dvs_months = ([t for t in LIVE_AUTO if t in want_dm]
                  + sorted(t for t in want_dm if _MONTH_ABS_RE.match(t)))
    # AUTO SALE (colour grid) - the same two lists on the same month axis.
    want_av = {str(x).strip().upper() for x in (d.get("asg_measures") or [])}
    asg = [m for m in ASG_MEASURES if m in want_av]
    want_am = {str(x).strip().upper() for x in (d.get("asg_months") or [])}
    asg_months = ([t for t in LIVE_AUTO if t in want_am]
                  + sorted(t for t in want_am if _MONTH_ABS_RE.match(t)))
    # AUTO SALE LIVE (store x category) - same again.
    want_uv = {str(x).strip().upper() for x in (d.get("aus_measures") or [])}
    aus = [m for m in AUS_MEASURES if m in want_uv]
    want_um = {str(x).strip().upper() for x in (d.get("aus_months") or [])}
    aus_months = ([t for t in LIVE_AUTO if t in want_um]
                  + sorted(t for t in want_um if _MONTH_ABS_RE.match(t)))
    # AUTO SALE VENDOR GRID - same again.
    want_nv = {str(x).strip().upper() for x in (d.get("vnd_measures") or [])}
    vnd = [m for m in VND_MEASURES if m in want_nv]
    want_nm = {str(x).strip().upper() for x in (d.get("vnd_months") or [])}
    vnd_months = ([t for t in LIVE_AUTO if t in want_nm]
                  + sorted(t for t in want_nm if _MONTH_ABS_RE.match(t)))
    # AUTO SALE YARN GRID - same again.
    want_yv = {str(x).strip().upper() for x in (d.get("yrn_measures") or [])}
    yrn = [m for m in VND_MEASURES if m in want_yv]
    want_ym = {str(x).strip().upper() for x in (d.get("yrn_months") or [])}
    yrn_months = ([t for t in LIVE_AUTO if t in want_ym]
                  + sorted(t for t in want_ym if _MONTH_ABS_RE.match(t)))
    # AUTO SALE FIT GRID - same again.
    want_fit_v = {str(x).strip().upper() for x in (d.get("fit_measures") or [])}
    fit = [m for m in VND_MEASURES if m in want_fit_v]
    want_fit_m = {str(x).strip().upper() for x in (d.get("fit_months") or [])}
    fit_months = ([t for t in LIVE_AUTO if t in want_fit_m]
                  + sorted(t for t in want_fit_m if _MONTH_ABS_RE.match(t)))
    # AUTO SALE COLOUR GRID - same again.
    want_clr_v = {str(x).strip().upper() for x in (d.get("clr_measures") or [])}
    clr = [m for m in VND_MEASURES if m in want_clr_v]
    want_clr_m = {str(x).strip().upper() for x in (d.get("clr_months") or [])}
    clr_months = ([t for t in LIVE_AUTO if t in want_clr_m]
                  + sorted(t for t in want_clr_m if _MONTH_ABS_RE.match(t)))
    # BUDGET GRID SALE + DISPLAY (COLOUR) - same again.
    want_gsd_v = {str(x).strip().upper() for x in (d.get("gsd_measures") or [])}
    gsd = [m for m in GSD_MEASURES if m in want_gsd_v]
    want_gsd_m = {str(x).strip().upper() for x in (d.get("gsd_months") or [])}
    gsd_months = ([t for t in LIVE_AUTO if t in want_gsd_m]
                  + sorted(t for t in want_gsd_m if _MONTH_ABS_RE.match(t)))
    want_gsd_l = {str(x).strip().upper() for x in (d.get("gsd_levels") or [])}
    gsd_levels = [lv for lv in GSD_LEVELS if lv in want_gsd_l]
    # AUTO SALE (AJAY) - levels, KPIs and months, as the Budget Grid.
    want_asa_v = {str(x).strip().upper() for x in (d.get("asa_measures") or [])}
    asa = [m for m in ASA_MEASURES if m in want_asa_v]
    want_asa_m = {str(x).strip().upper() for x in (d.get("asa_months") or [])}
    asa_months = ([t for t in LIVE_AUTO if t in want_asa_m]
                  + sorted(t for t in want_asa_m if _MONTH_ABS_RE.match(t)))
    want_asa_l = {str(x).strip().upper() for x in (d.get("asa_levels") or [])}
    asa_levels = [lv for lv in ASA_LEVELS if lv in want_asa_l]
    # DAY TREND WINDOWS - no axis; each id is already one window x one KPI.
    want_w = {str(x).strip().upper() for x in (d.get("dtw_measures") or [])}
    dtw = [m for m in DTW_MEASURES if m in want_w]
    # STORE FLOOR FAMILY - the same shape, read off the ST-FLR-TR copy.
    want_z = {str(x).strip().upper() for x in (d.get("flf_measures") or [])}
    flf = [m for m in FLF_MEASURES if m in want_z]
    # REPORT TREND - per section key; None (key absent) means all of the report's; see TREND_SETS.
    dctr = {}
    for tk in DCTR_DEF_KEYS:
        if d.get(tk) is not None:
            want_tr = {str(x).strip().upper() for x in (d.get(tk) or [])}
            dctr[tk] = [m for m in DCTR_MEASURES if m in want_tr]
    if any(m in FLF_HV_PAIRS for m in flf) and FLF_HV_STOCK_TAG not in tags:
        raise HTTPException(400, f"TD-7D-H/V and 7D/30D-H/V read the row's {FLF_HV_STOCK_TAG} stock "
                                 f"quantity (NA when it is 0) - add stock tag {FLF_HV_STOCK_TAG} "
                                 f"to the report.")
    # RXL - windowed like sale, plus the two calendar-month measures that need no window.
    want_x = {str(x).strip().upper() for x in (d.get("rxl_measures") or [])}
    rxl = [m for m in RXL_MEASURES if m in want_x]
    rxl_win = [m for m in rxl if m in RXL_WIN_MEASURES]
    want_h = {str(x).strip().upper() for x in (d.get("ach_measures") or [])}
    ach = [m for m in ACH_MEASURES if m in want_h]
    want_j = {str(x).strip().upper() for x in (d.get("gnd_measures") or [])}
    gnd = [m for m in GND_MEASURES if m in want_j]
    want_e = {str(x).strip().upper() for x in (d.get("ahv_measures") or [])}
    ahv = [m for m in AHV_MEASURES if m in want_e]
    want_q = {str(x).strip().upper() for x in (d.get("alc_measures") or [])}
    alc = [m for m in ALC_MEASURES if m in want_q]
    want_dp = {str(x).strip().upper() for x in (d.get("adp_measures") or [])}
    adp = [m for m in ADP_MEASURES if m in want_dp]
    if rxl_win and not wins:
        raise HTTPException(400, "RXL Sale V and RXL PSF need at least one window - each is summed "
                                 "over one window's days. Full Month and Remaining Month need none.")

    # Ref measures need a window for the same reason sale measures do: a column is one measure of
    # one window. Unlike sale they need no partner measure list, so this is a one-way check.
    if ref and not wins:
        raise HTTPException(400, "Day Ref measures need at least one window - a Day Ref column is "
                                 "one measure summed over one window.")
    # Same rule for the plan, and for the same reason: a plan column is one measure summed over
    # one window's days.
    if plan and not wins:
        raise HTTPException(400, "Sale Plan measures need at least one window - a Sale Plan "
                                 "column is one measure summed over one window.")
    # Same rule again for GRC, and for the same reason: the receipt ledger is a day-wise flow, so
    # a GRC column is one measure summed over one window's days. PO deliberately has no such
    # check - it is a position and needs no axis.
    if grc and not wins:
        raise HTTPException(400, "GRC measures need at least one window - a GRC column is one "
                                 "measure summed over one window's days.")
    # The Month Plan's two lists go together the way windows and measures do - one without the
    # other yields no columns at all, so say which half is missing rather than saving a report that
    # silently has nothing in it.
    if mmeas and not months:
        raise HTTPException(400, "Month Plan measures need at least one month - a Month Plan "
                                 "column is one measure of one month. Pick a month, or clear the "
                                 "measures.")
    if months and not mmeas:
        raise HTTPException(400, "A month on its own produces no column. Pick at least one Month "
                                 "Plan measure, or clear the months.")
    if live and not live_months:
        raise HTTPException(400, "Plan Store Live measures need at least one month - pick "
                                 "'All months', 'Current month onwards' or named months.")
    if live_months and not live:
        live_months = []
    if dvs and not dvs_months:
        raise HTTPException(400, "Disp vs Sale measures need at least one month - pick "
                                 "'All months', 'Current month onwards' or named months.")
    if dvs_months and not dvs:
        dvs_months = []
    if asg and not asg_months:
        raise HTTPException(400, "Auto Sale measures need at least one month - pick "
                                 "'All months', 'Current month onwards' or named months.")
    if asg_months and not asg:
        asg_months = []
    if aus and not aus_months:
        raise HTTPException(400, "Auto Sale Live measures need at least one month - pick "
                                 "'All months', 'Current month onwards' or named months.")
    if aus_months and not aus:
        aus_months = []
    if vnd and not vnd_months:
        raise HTTPException(400, "Auto Sale Vendor measures need at least one month - pick "
                                 "'All months', 'Current month onwards' or named months.")
    if vnd_months and not vnd:
        vnd_months = []
    if yrn and not yrn_months:
        raise HTTPException(400, "Auto Sale Yarn measures need at least one month - pick "
                                 "'All months', 'Current month onwards' or named months.")
    if yrn_months and not yrn:
        yrn_months = []
    if fit and not fit_months:
        raise HTTPException(400, "Auto Sale Fit measures need at least one month - pick "
                                 "'All months', 'Current month onwards' or named months.")
    if fit_months and not fit:
        fit_months = []
    if clr and not clr_months:
        raise HTTPException(400, "Auto Sale Colour measures need at least one month - pick "
                                 "'All months', 'Current month onwards' or named months.")
    if clr_months and not clr:
        clr_months = []
    if gsd and not gsd_months:
        raise HTTPException(400, "Budget Grid measures need at least one month - pick "
                                 "'All months', 'Current month onwards' or named months.")
    if gsd and not gsd_levels:
        # A definition saved by the first, colour-only release (08-Dec-2026, 8a81626) carries KPIs and
        # no level list - that block WAS the colour grid, so it stays the colour grid.
        gsd_levels = ["CLR"]
    if gsd_months and not gsd:
        gsd_months = []
    if not gsd:
        gsd_levels = []
    if asa and not asa_months:
        raise HTTPException(400, "Auto Sale (Ajay) measures need at least one month - pick "
                                 "'All months', 'Current month onwards' or named months.")
    if asa and not asa_levels:
        raise HTTPException(400, "Auto Sale (Ajay) measures need at least one level - pick Maj Cat "
                                 "or a grid level.")
    if not asa:
        asa_months, asa_levels = [], []

    # Sale columns are the CROSS PRODUCT of windows and measures, so one without the other yields
    # nothing - say so plainly instead of returning a report with only dimension columns.
    # Windows now serve TWO measure lists, so "windows but no measures" is only an error when the
    # Day Ref list is empty too - windows plus Day Ref measures alone is a perfectly good report.
    if (wins and not meas and not ref and not plan and not grc and not rxl_win) or (meas and not wins):
        raise HTTPException(400, "Windows and Measures go together - a sale column is one measure "
                                 "of one window. Pick at least one of each, or clear both for a "
                                 "stock-only report.")
    if not wins and not meas and not tags and not ref and not plan and not mmeas and not po and not pvm             and not live and not dvs and not dtw and not asg and not aus and not vnd and not yrn and not fit and not clr and not gsd and not asa and not rxl and not ach and not gnd and not flf and not ahv and not alc and not adp:
        raise HTTPException(400, "This report would have no measures at all. Pick some windows and "
                                 "measures, some stock tags, some Day Ref measures, some Sale "
                                 "Plan measures, some GRC measures, a Month Plan month and "
                                 "measure, or some PO measures.")

    # SAVED CONDITIONS, the report's own WHERE and HAVING.
    #
    # Two shapes, because they act at two different points in the query and always have:
    #   filters      {COL: [values]}  - dimension "is any of", applied INSIDE the scan (WHERE)
    #   col_filters  [{col,op,v1,v2}] - applied to the FINISHED columns, after the aggregation,
    #                                   which is what a HAVING clause is
    #
    # Only the shape is validated here. The COLUMN is deliberately not: col_filters name output
    # columns (S_TD__SALE_V, K_0001__STOCK_Q, ST_CD ...) whose existence depends on the windows,
    # measures and tags the same definition chooses, and those can change after a condition is
    # saved. _col_where re-validates against the run's ACTUAL columns and drops anything that no
    # longer exists - so a condition on a measure somebody later removed goes quiet instead of
    # failing the report.
    col_filters = []
    for f in (d.get("col_filters") or []):
        if not isinstance(f, dict):
            continue
        c = str(f.get("col") or "").strip()
        op = str(f.get("op") or "").strip().lower()
        if not c or op not in _SAVED_OPS:
            continue
        row = {"col": c, "op": op, "v1": f.get("v1"), "v2": f.get("v2")}
        # A ticked value list is carried through rather than flattened into v1: `in` accepts both
        # shapes, and dropping it here would turn a saved "is any of" into an empty condition.
        if isinstance(f.get("vals"), list):
            row["vals"] = [str(x) for x in f["vals"]][:MAX_IN_VALUES]
        col_filters.append(row)
        if len(col_filters) >= 50:      # a report with 50 conditions is a mistake, not a filter
            break

    filters = {}
    for k, v in (d.get("filters") or {}).items():
        k = str(k).strip().upper()
        if k in DIM_COLS and isinstance(v, list):
            vals = [str(x) for x in v if str(x).strip() != ""]
            if vals:
                filters[k] = vals[:500]

    # THE THIRD SHAPE: a condition on a dimension the report does NOT print.
    #
    # col_filters can only name an output column, so before this every condition had to sit on a
    # grouped column - the editor could offer nothing else without writing filters that would be
    # silently dropped at run time. These are applied inside the scan instead (_dim_where), so any
    # dimension in the catalogue can be filtered on whether or not the report groups by it.
    #
    # The COLUMN is validated here, unlike col_filters: a dimension is a fixed vocabulary that
    # cannot stop existing when the windows change, and this string is interpolated into the inner
    # scan. Anything outside DIM_COLS is dropped rather than escaped, the same rule as `filters`.
    dim_filters = []
    for f in (d.get("dim_filters") or []):
        if not isinstance(f, dict):
            continue
        c = str(f.get("col") or "").strip().upper()
        op = str(f.get("op") or "").strip().lower()
        if c not in DIM_COLS or op not in _SAVED_OPS:
            continue
        row = {"col": c, "op": op, "v1": f.get("v1"), "v2": f.get("v2")}
        if isinstance(f.get("vals"), list):
            row["vals"] = [str(x) for x in f["vals"]][:MAX_IN_VALUES]
        dim_filters.append(row)
        if len(dim_filters) >= 50:
            break

    # Anything not named in LAYOUTS is horizontal, so a definition saved before either turn
    # existed - and every report already in MIS_REPORT_DEF - reads back exactly as it always did.
    layout = _layout_of(d)

    # STORES ONLY, over the ET_STOCK_DATA family. See base.STORE_ONLY_PRED for what it restricts
    # and why it stops at that family.
    #
    # A REPORT PROPERTY, NOT A CONDITION, because it is not one: a condition removes ROWS, and this
    # report wants every plant's rows - its RDC totals and its sale windows are estate-wide - while
    # its shop-floor stock counts stores. Making it a dim_filter would have taken the DCs out of
    # the sale figures too, which is the thing that made the first three attempts at this wrong.
    #
    # Defaults FALSE, so every report saved before this reads back exactly as it did.
    store_only_stock = bool(d.get("store_only_stock"))
    # THE V2R TWIN OF IT, and a report property for the same reason: V2R is a warehouse NUMBER
    # spanning 4 DCs and 23 hubs, so V2R_* read plain is three times the DC stock somebody asking
    # for "the DCs" meant. It narrows the COLUMN, never the rows - the hubs keep their rows and
    # their sale. 'DC' and trading, from the master, which today is exactly DH24 / DW01 / DK04;
    # see DC_ONLY_PRED in sf_var_combined. Defaults FALSE, so every saved report reads back as it did.
    dc_only_stock = bool(d.get("dc_only_stock"))
    # THE PLANTS THE READER PICKED, which is the same narrowing said explicitly. A list WINS over
    # the rule above (see tag_predicate): the rule is a convenience the picker fills itself from,
    # and a reader who names DP01 means DP01. Codes only - they are keys, not text.
    v2r_plants = [str(x).strip().upper() for x in (d.get("v2r_plants") or [])
                  if str(x).strip()]
    # THE SAME PICK, PER TAG: {TAG: [ST_CD, ...]} - which plants count for THAT tag's columns.
    # v2r_plants above is the V2R family's version of this and stays, because every report saved
    # with it reads back unchanged; this is the general form, and the two AND together on a V2R
    # tag that carries both.
    #
    # The TAG is validated against the catalogue for the same reason a dimension is: it is
    # interpolated into the predicate. The CODES are not - they go through _q, and a plant that
    # does not exist simply matches nothing, which is the honest answer to picking it.
    tag_plants = {}
    for k, v in (d.get("tag_plants") or {}).items():
        k = str(k).strip().upper()
        if k not in ALL_STOCK_TAGS or not isinstance(v, list):
            continue
        codes = [str(x).strip().upper() for x in v if str(x).strip()]
        if codes:
            tag_plants[k] = codes[:2000]
        if len(tag_plants) >= 100:
            break
    # THE SAME PICK SAID ONCE FOR A WHOLE FAMILY - ET, SDC, V2R, V2S, LQ, LQL, LQB, PRD, HUBPRD
    # (base.plant_family). Somebody reading five V2S storage types means "the V2S stock at these
    # plants", not five identical lists, and a tag's own pick wins over its family's - see
    # tag_predicate. The FAMILY name is validated the same way a tag is: it is interpolated into
    # the predicate through plant_family, so anything the catalogue does not know is dropped.
    known_families = {f for f in (base.plant_family(t) for t in ALL_STOCK_TAGS) if f}
    family_plants = {}
    for k, v in (d.get("family_plants") or {}).items():
        k = str(k).strip().upper()
        if k not in known_families or not isinstance(v, list):
            continue
        codes = [str(x).strip().upper() for x in v if str(x).strip()]
        if codes:
            family_plants[k] = codes[:2000]
        if len(family_plants) >= 50:
            break

    return {"group_by": group_by, "windows": wins, "measures": meas,
            "stock_tags": tags, "ref_measures": ref, "plan_measures": plan,
            "plan_months": months, "month_measures": mmeas,
            "grc_measures": grc, "po_measures": po, "pv_measures": pvm,
            "live_measures": live, "live_months": live_months, "live_rdc_split": live_rdc_split,
            "dvs_measures": dvs, "dvs_months": dvs_months,
            "dtw_measures": dtw,
            "asg_measures": asg, "asg_months": asg_months,
            "aus_measures": aus, "aus_months": aus_months,
            "vnd_measures": vnd, "vnd_months": vnd_months,
            "yrn_measures": yrn, "yrn_months": yrn_months,
            "fit_measures": fit, "fit_months": fit_months,
            "clr_measures": clr, "clr_months": clr_months,
            "gsd_measures": gsd, "gsd_months": gsd_months, "gsd_levels": gsd_levels,
            "asa_measures": asa, "asa_months": asa_months, "asa_levels": asa_levels,
            "rxl_measures": rxl,
            "ach_measures": ach,
            "gnd_measures": gnd,
            "flf_measures": flf,
            **dctr,
            "ahv_measures": ahv,
            "alc_measures": alc,
            "adp_measures": adp,
            "v2r_rdc_split": bool(d.get("v2r_rdc_split")),
            # Only tags the report also picks - a split of a column the report does not show
            # would be an orphan.
            "rdc_split_tags": [t for t in tags
                               if t in {str(x).strip().upper() for x in d.get("rdc_split_tags") or []}],
            "filters": filters, "col_filters": col_filters, "dim_filters": dim_filters,
            "layout": layout, "store_only_stock": store_only_stock,
            "dc_only_stock": dc_only_stock, "v2r_plants": v2r_plants,
            "tag_plants": tag_plants, "family_plants": family_plants}


def _cols_for(defn):
    """The report's columns, in display order."""
    cols = list(defn["group_by"])
    for w in defn["windows"]:
        for m in defn["measures"]:
            cols.append(f"S_{w}__{m}")
    split = dict(_v2r_split_tags(defn))
    for t in defn["stock_tags"]:
        for m in STOCK_MEASURES:
            cols.append(f"K_{t}__{m}")
        # V2R per RDC: the tag's plants beside the tag itself, so V2R_V01 reads as one block.
        for pl in split.get(t) or []:
            for m in STOCK_MEASURES:
                cols.append(f"K_{t}_{pl}__{m}")
    # Day Ref last, so a report that gains them keeps every existing column in its existing place.
    for w in defn["windows"]:
        for m in defn.get("ref_measures") or []:
            cols.append(f"R_{w}__{m}")
    # Sale Plan after Day Ref, same reasoning - a report that gains it keeps every existing column
    # where it already was.
    for w in defn["windows"]:
        for m in defn.get("plan_measures") or []:
            cols.append(f"P_{w}__{m}")
    # Month Plan last, same reasoning again. MONTH first and measure second, so one month's four
    # plans read together as a block rather than one measure's months chasing each other across
    # the sheet - which is how the Plan Live 360 grid is laid out and how it is read.
    for t in defn.get("plan_months") or []:
        for m in defn.get("month_measures") or []:
            cols.append(f"M_{t}__{m}")
    # GRC then PO at the very end, the same append-only rule every block before them followed: a
    # report that gains either keeps every column it already had exactly where it was, so an export
    # taken last month still lines up with one taken today.
    for w in defn["windows"]:
        for m in defn.get("grc_measures") or []:
            cols.append(f"G_{w}__{m}")
    # PO has no axis, so PO_PERIOD stands in for one - see the PO block for why the name is still
    # spelled with a period in the middle.
    for m in defn.get("po_measures") or []:
        cols.append(f"O_{PO_PERIOD}__{m}")
    # Plan Store Live after everything, the same append-only rule. Month, then RDC, then measure,
    # so one month reads as one block - and a month the next Sync adds lands at the far right.
    cols += _mv_cols(defn, "live")
    # Disp vs Sale after it, same rule.
    cols += _mv_cols(defn, "dvs")
    # Day Trend windows, same rule.
    cols += _dtw_cols(defn)
    # PO / GRC (PO VARIANT) last, same rule.
    for m in defn.get("pv_measures") or []:
        cols.append(f"V_{PV_PERIOD}__{m}")
    # Auto Sale (colour grid) after everything, same rule.
    cols += _mv_cols(defn, "asg")
    # Auto Sale Live (store x category) after it, same rule.
    cols += _mv_cols(defn, "aus")
    # Auto Sale Vendor grid after it, same rule.
    cols += _mv_cols(defn, "vnd")
    # Auto Sale Yarn grid after it, same rule.
    cols += _mv_cols(defn, "yrn")
    # Auto Sale Fit grid after it, same rule.
    cols += _mv_cols(defn, "fit")
    # Auto Sale Colour grid after it, same rule.
    cols += _mv_cols(defn, "clr")
    # RXL after everything, same rule: the windowed pair per window, then the two month readings.
    cols += _rxl_cols(defn)
    # Sale ACH last of all, same append-only rule.
    cols += _ach_cols(defn)
    # GND after it, same rule.
    cols += _gnd_cols(defn)
    # Store floor family after it, same rule.
    cols += _flf_cols(defn)
    # Article H/V after it, same rule.
    cols += _ahv_cols(defn)
    # Allocation (latest ARS run) last of all, same rule.
    cols += _alc_cols(defn)
    # Alloc Disp after it, same rule.
    cols += _adp_cols(defn)
    # Budget Grid sale + display (colour) after it, same rule.
    for k in GSD_KEYS:
        cols += _mv_cols(defn, k)
    # Auto Sale (Ajay) after it, same rule.
    for k in ASA_KEYS:
        cols += _mv_cols(defn, k)
    return cols


def _rxl_cols(defn):
    rxl = defn.get("rxl_measures") or []
    return ([f"X_{w}__{m}" for w in defn["windows"] for m in rxl if m in RXL_WIN_MEASURES]
            + [f"X_{RXL_PERIOD}__{m}" for m in rxl if m in RXL_CM_MEASURES])


# ══════════════════════════════════════════════════════════════════════════════
# SQL
# ══════════════════════════════════════════════════════════════════════════════
def _dim_expr(c):
    """Where a dimension comes from: the fact row, the store master, or the product master."""
    if c == "GEN_ART_DESC":
        return "gp.GEN_ART_DESC"
    if c == "ARTICLE_DESC":
        return "f.GEN_ART_DESC"        # the fact column still carries the old physical name
    # MAJ_CAT and SEG are ON the fact but OWNED by the product master - see PROD_KEY_MAP in
    # sf_var_combined. The fact's copy is a snapshot of its load day, so a report grouped on
    # MAJ_CAT + SUB_DIV read the frozen category beside the live subdivision and split one category
    # across two subdivisions the moment SAP re-classified an article. Same expression as the base
    # report, so the two agree; COALESCEd to the stamp for the handful of articles with no master
    # row. This is why _joins now pulls in the product view for these two.
    if c in base.PROD_KEY_MAP:
        return f"COALESCE(pv.{base.PROD_KEY_MAP[c]}, f.{c})"
    if c in FACT_DIMS:
        return f"f.{c}"
    # Off `pt`, the FULL master - not sm. A report grouped on plant type against the planning view
    # could only ever return STORE and NA, so the DC and HUB rows would simply not exist.
    if c == base.PLANT_COL:
        return base.PLANT_FILT_EXPR
    if c == base.FLR_COL:
        return f"fl.{base.FLR_COL}"
    if c == ALC_TYPE_COL:
        return "COALESCE(atc.ATF, atg.ATF)"
    if c in base.STORE_ATTRS:
        return f"sm.{c}"
    return f"pv.{PROD_DIM_MAP[c]}"


def _joins(defn):
    """Only the masters this report's dimensions and filters actually need.

    A report grouped on ST_CD and DT alone then never touches the 3.6M-row product view, which is
    most of the difference between a fast report and a slow one.

    MAJ_CAT and SEG now COUNT as product-view columns even though they are physically on the fact:
    they are read from the master so the hierarchy cannot self-contradict (_dim_expr).

    THE PRODUCT SUBQUERY NAMES ITS COLUMNS - it used to be SELECT *, which dragged all 116 columns
    of a view that runs a RECURSIVE CTE over LFA1/BUT000 through a 3.7M-row window sort to reach the
    two or three anyone asked for. Measured on store-wise-var-article, 3 Sep, page 1: 277.6s with
    the star against 197.3s naming the columns - and 224.0s for the OLD build that did not join the
    product view at all. So naming them does not merely pay back the join MAJ_CAT now needs, it
    lands under where the report started.
    """
    # dim_filters count as USED even though they never reach the projection: a condition on
    # CLUSTER still needs the store master joined, or the clause names an alias nothing defined.
    # .get for the same reason stock_tags uses it - other pages call this with a synthetic
    # definition carrying only the two keys they are asking about.
    used = (set(defn["group_by"]) | set(defn["filters"])
            | {f["col"] for f in (defn.get("dim_filters") or [])})
    sql = ""
    if any(c in base.STORE_ATTRS for c in used):
        sql += f" LEFT JOIN {base.STORE_TBL} sm ON TRIM(sm.ST_CD) = TRIM(f.ST_CD)"
    # Also when a SPLIT TAG is picked: its CASE names pt, and a report grouped on nothing but
    # MAJ_CAT would otherwise reference an alias that was never joined. Both facts carry ST_CD, so
    # one join serves the sale block and the stock block - on a split-tag-only report the sale side
    # never reads it, which is a 777-row broadcast join against a 127M-row scan and not worth a
    # second, narrower _joins to avoid.
    #
    # .get, NOT ["stock_tags"]: this function is also called with a SYNTHETIC definition built by
    # another page - sf_mis_trend._joins narrows the dimensions before delegating, and its /values
    # probe passes {"group_by": [col], "filters": {}} - and those dicts carry only the two keys
    # this function is being asked about. A hard subscript here made every Sale Trend run 500 with
    # KeyError: 'stock_tags' the moment PLANT_TYPE was not among the grouped columns, which is
    # almost always (the `or` short-circuits when it IS, which is why it looked intermittent).
    # No tags means no rule tag, means no reason to join pt - so the empty default is also correct.
    # The switch puts `pt` into every ET tag's predicate, so it decides the join too - same .get
    # default as stock_tags, for the synthetic definitions described above.
    _so = bool(defn.get("store_only_stock"))
    _dc = bool(defn.get("dc_only_stock"))
    _vp = defn.get("v2r_plants") or []
    if base.PLANT_COL in used or any(base.tag_needs_plant(t, _so, _dc, _vp)
                                     for t in (defn.get("stock_tags") or [])):
        sql += f" LEFT JOIN {base.plant_lookup_sql()} pt ON pt.ST_CD = TRIM(f.ST_CD)"
    # Source names, because _dim_expr reads pv by the VIEW's column name, not the report's alias.
    # ARTICLE_CREATION_DATE is deliberately not forced in: QUALIFY orders on it before the
    # projection happens, so the window still sees it whether or not the report asked for it.
    want_flr = base.FLR_COL in used
    want_atf = ALC_TYPE_COL in used
    prod_used = sorted({PROD_DIM_MAP[c] for c in used if c in PROD_DIM_MAP}
                       | {base.PROD_KEY_MAP[c] for c in used if c in base.PROD_KEY_MAP}
                       | ({"DIVISION"} if want_flr else set())
                       | ({"NEW_COLOR_CODE"} if want_atf else set()))
    if prod_used:
        sql += (f" LEFT JOIN (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) AN, {', '.join(prod_used)} "
                f"FROM {_prod_from(prod_used)} "
                f"QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) "
                f"ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1) pv "
                f"ON pv.AN = f.ARTICLE_NUMBER")
    if want_flr:
        # One row per store x division (base.flr_sql), so this cannot fan the fact out.
        sql += (f" LEFT JOIN {base.flr_sql()} fl ON fl.ST_CD = UPPER(TRIM(f.ST_CD)) "
                f"AND fl.FL_DIV = UPPER(TRIM(pv.DIVISION))")
    if want_atf:
        # One row per key on both sides (GROUP BY), so neither join can fan the fact out.
        sql += (f" LEFT JOIN {_ALC_TYPE_CLR} atc ON atc.ST = UPPER(TRIM(f.ST_CD)) "
                f"AND atc.GA = TRY_TO_NUMBER(f.GEN_ART_NUMBER) "
                f"AND atc.C = UPPER(TRIM(pv.NEW_COLOR_CODE))"
                f" LEFT JOIN {_ALC_TYPE_GEN} atg ON atg.ST = UPPER(TRIM(f.ST_CD)) "
                f"AND atg.GA = TRY_TO_NUMBER(f.GEN_ART_NUMBER)")
    if "GEN_ART_DESC" in used:
        # The GENERIC description lives on the parent article's OWN row; the view repeats the
        # variant text in its GEN_ARTICLE_DESC column, so that field returns the wrong one.
        sql += (f" LEFT JOIN (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) GEN_ART_NUMBER, "
                f"ARTICLE_DESCRIPTION AS GEN_ART_DESC FROM {base.PROD_TBL} "
                f"WHERE TRY_TO_NUMBER(ARTICLE_NUMBER) = TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) "
                f"QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) "
                f"ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1) gp "
                f"ON gp.GEN_ART_NUMBER = f.GEN_ART_NUMBER")
    return sql


def _filter_sql(defn):
    """A clause per filtered dimension.

    An EMPTY value list is what _resolve leaves behind when a saved filter and a run filter on the
    same column do not overlap. The honest answer there is no rows - and it has to be spelled FALSE,
    because "IN ()" is a compilation error, which is how that combination used to fail.
    """
    out = []
    for k, vals in defn["filters"].items():
        if not vals:
            out.append("FALSE")
        elif k == "DT":
            # A date compares as a date: UPPER(TRIM(...)) around one would only turn it into text.
            out.append(f"{_dim_expr(k)} IN ({', '.join(base._q(v) for v in vals)})")
        else:
            # Matched case- and space-insensitively, the same as an Equals condition. Codes are
            # uppercase in the fact table and typed however the person typing them felt, and an
            # "is any of DB03" that returns nothing because it was typed "db03" reads exactly like
            # a store with no sale.
            lits = ", ".join(base._q(str(v).strip().upper()) for v in vals)
            out.append(f"UPPER(TRIM(TO_VARCHAR({_dim_expr(k)}))) IN ({lits})")
    # Everything the editor wrote on a dimension that is NOT a plain value list - Equals, Contains,
    # Between, Is none of, on a grouped column or on one the report never prints. Same scan, same
    # WHERE, so one filter mechanism covers both.
    out += _dim_where(defn.get("dim_filters"))
    return out


# Excel-style per-column conditions, chosen in the grid header rather than saved on the report.
#
# WHY THESE ARE NOT `filters`
# A dimension value list belongs in the INNER scan: it prunes the fact read and is also what an
# export split understands. A MEASURE does not exist until after the aggregation, so a condition on
# one can only be applied to the finished result. Text conditions ride the same outer WHERE because
# ILIKE is not a value list, and keeping one mechanism for both means one place to get the
# validation right.
#
# Nothing a caller sends is interpolated as text: the column must already be one THIS run produces,
# the operator comes from a fixed map, numbers go through float(), and patterns go through _q with
# the LIKE wildcards escaped.
# `eq` and `ne` are listed for _SAVED_OPS below, but _col_where handles them itself: equality is
# the one comparison that has to work on TEXT, and several `eq` on one column mean "any of".
_NUM_OPS = {"gt": ">", "gte": ">=", "lt": "<", "lte": "<=", "eq": "=", "ne": "<>"}
# The LIKE escape character. '!' rather than the usual backslash: whether a backslash inside a
# Snowflake string literal is an escape of its own depends on the driver and the session, and this
# query is assembled as TEXT - so the safe choice is the one character that needs no quoting.
# Confirmed against Snowflake: '%A!_B%' ESCAPE '!' matches A_B and not AXB.
_LIKE_ESC_CH = "!"
_LIKE_ESC = f" ESCAPE '{_LIKE_ESC_CH}'"
_TXT_OPS = {"contains": ("ILIKE", "%{}%"), "not_contains": ("NOT ILIKE", "%{}%"),
            "starts": ("ILIKE", "{}%"), "ends": ("ILIKE", "%{}")}
# RAW LIKE - the pattern is the person's own, wildcards and all.
#
# The four ops above BUILD the pattern and escape whatever is inside it, which is right for
# "contains DM_01" but leaves no way to write a real one: HB% , DM_1 , %KURTA%ST. So `like` passes
# the typed pattern through untouched. It is still a quoted literal, never interpolated - the only
# difference is that % and _ keep their meaning instead of being escaped away.
#
# ILIKE rather than LIKE, for the same reason `contains` is: nobody types a store code in the case
# the warehouse happens to store it in. ESCAPE '!' still applies, so a LITERAL percent is '!%'.
_RAW_LIKE_OPS = {"like": "ILIKE", "not_like": "NOT ILIKE"}
# Value lists on the FINISHED columns. `filters` already does "is any of" for a group-by dimension,
# inside the scan - this is the same idea for the two cases it cannot serve: a MEASURE, which does
# not exist until after the aggregation, and "is NONE of", which an IN list cannot express.
_LIST_OPS = {"in", "not_in"}
# Everything _col_where can actually execute. A definition may only store one of these, so a
# saved report can never carry an operator the engine would silently ignore at run time.
_SAVED_OPS = (set(_NUM_OPS) | set(_TXT_OPS) | set(_RAW_LIKE_OPS) | _LIST_OPS
              | {"blank", "nonblank", "between"})
# The most values one list condition may carry, matching the cap on a `filters` entry.
MAX_IN_VALUES = 500


def _num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _scalar(v):
    """A comparable SQL literal for a condition value: a number, or a DATE.

    Comparison and BETWEEN used to be float-only, so a date typed into a condition on DT parsed as
    None and the whole clause was dropped - a filter that silently did nothing, which is worse than
    one that refuses. A value that looks like YYYY-MM-DD becomes a real DATE literal instead.

    Returns None for anything that is neither, which still drops the clause - but now only for
    values that genuinely cannot be compared.
    """
    n = _num(v)
    if n is not None:
        return str(n)
    t = str(v or "").strip()
    if base._DATE_RE.match(t):
        return f"'{t}'::DATE"
    return None


def _like(v, shape):
    """A LIKE pattern for `v`, with the wildcards inside it made literal.

    Without this a store code containing an underscore would match any single character, so
    'contains DM_01' would quietly return rows that are not DM_01. Built character by character
    rather than by chained replaces, which have to be ordered right to avoid escaping an escape.
    """
    out = []
    for ch in str(v):
        if ch in (_LIKE_ESC_CH, "%", "_"):
            out.append(_LIKE_ESC_CH)
        out.append(ch)
    return shape.format("".join(out))


def _numsafe(e):
    """`e` as a NUMBER for an ordered comparison, with un-parseable text becoming NULL.

    A code column is TEXT even when every value in it reads as a number, and Snowflake answers
    `ART_TYPE BETWEEN 1110 AND 1518` by casting the WHOLE column to a number - so the six rows
    that still carry the SAP material type ('VERP', 'FERT') kill the query outright with
    "Numeric value 'VERP' is not recognized", and the report returns nothing at all. Those rows
    are not in the range the reader asked for; they should simply not match.

    TRY_TO_DECIMAL gives exactly that: the rows that parse compare as numbers, the rows that do
    not go NULL and drop out. 38,6 rather than a double because ARTICLE_NUMBER is longer than a
    double can hold exactly, and a rounded article number matches the wrong article. Wrapping a
    column that is ALREADY numeric costs a round trip through text and changes no answer, which is
    why this does not need to know which kind of column it was handed.
    """
    return f"TRY_TO_DECIMAL(TO_VARCHAR({e}), 38, 6)"


def _colref(c):
    """How a condition names a column AFTER the aggregation: the quoted output column.

    The other spelling is _dim_expr, which names the same dimension BEFORE it - `f.ST_CD`,
    `sm.CLUSTER`, `pv.SUB_DIVISION`. Both go through the same clause builders below, which is what
    lets one condition vocabulary serve a column the report prints and one it only filters on.
    """
    return f'"{c}"'


def _txt_eq(c, v, negate=False, ref=_colref):
    """A case- and space-insensitive equality test on a column holding TEXT.

    `eq` used to go through _scalar() alone, which returns None for anything that is not a number
    or a date - so "ST_CD Equals HB05" produced NO CLAUSE AT ALL and the report came back with
    every store in it, looking as though the condition had never been saved. A store code is the
    single most common thing anybody equates, so this is the path that has to work.

    Compared UPPER(TRIM(...)) on both sides for the same reason `contains` is an ILIKE: a code
    typed as "db03" means the DB03 in the data, and the fact table's own codes are padded in
    places. `ne` also has to admit NULL, which no comparison does on its own.
    """
    lit = base._q(str(v).strip().upper())
    e = ref(c)
    cl = f'UPPER(TRIM(TO_VARCHAR({e}))) {"<>" if negate else "="} {lit}'
    return f'({cl} OR {e} IS NULL)' if negate else cl


def _is_code(v):
    """True for a value that only LOOKS like a number: a storage tag 0001, a category code 0102.

    _scalar() parses those to 1.0 and 102.0, and an equality written that way is wrong twice over.
    It cannot match the text in the column ('0001' is not 1), and on a column that MIXES codes and
    words - KPI holds 0001 beside LQ_B05 - Snowflake coerces the whole column to a number to make
    the comparison and fails the query outright on the first non-numeric row.

    A LEADING ZERO is what says "code, not quantity": nobody writes a price as 0999. Everything
    else keeps the numeric comparison, which is what a condition on MRP or ARTICLE_NUMBER needs -
    matching those as text would miss 999 stored as 999.00.
    """
    t = str(v or "").strip()
    return len(t) > 1 and t[0] == "0" and not t.startswith("0.")


def _eq_clause(c, vals, ref=_colref):
    """One OR-ed clause for every `eq` condition saved on the SAME column.

    ANDing them is the only other reading and it is never the one anybody means: a column is one
    value per row, so "ST_CD Equals HB05 AND ST_CD Equals HD22" is a guaranteed empty report. Seven
    of those rows in the editor mean the seven stores, which is an IN list - so that is what they
    compile to. Conditions on DIFFERENT columns still AND, as they must.

    Numbers and dates keep the typed comparison; everything else goes through _txt_eq.
    """
    parts = []
    for v in vals:
        a = None if _is_code(v) else _scalar(v)
        if a is None:
            parts.append(_txt_eq(c, v, ref=ref))
        else:
            # _numsafe for the same reason BETWEEN needs it: ART_TYPE holds 1110 as TEXT beside a
            # handful of SAP material types, and a bare `= 1110` casts the column and fails the
            # whole query on them. A date literal compares against the column itself.
            e = _numsafe(ref(c)) if _num(v) is not None else ref(c)
            parts.append(f'{e} = {a}')
    if not parts:
        return None
    return parts[0] if len(parts) == 1 else "(" + " OR ".join(parts) + ")"


def _in_values(f):
    """The value list behind an `is any of` / `is none of` condition.

    Two shapes arrive here and both mean the same list: the grid header TICKS values and sends
    `vals`, the report editor types a comma-separated line into `v1`. Accepting both is what lets
    one operator serve the header and the saved report, rather than the editor having to build an
    array the header would only take apart again.

    De-duplicated and capped at MAX_IN_VALUES, the same as a `filters` entry.
    """
    raw = f.get("vals")
    if not isinstance(raw, list):
        raw = str(f.get("v1") or "").split(",")
    out = []
    for v in raw:
        t = str(v).strip()
        if t != "" and t not in out:
            out.append(t)
    return out[:MAX_IN_VALUES]


def _col_where(cols, conds, ref=_colref):
    """WHERE clauses for the header conditions, validated against THIS run's own columns.

    A column the run does not produce is DROPPED rather than escaped - the same rule _clean_def
    uses - so an unknown name never reaches the query.

    `ref` says HOW a column is named in the clause. The default is the finished output column, so
    this is a HAVING on the aggregated result. _dim_where passes _dim_expr instead and gets the
    same conditions written against the raw dimension - which is what lets a condition be applied
    to a column the report filters on but does not print. `cols` is the allowed vocabulary either
    way: this run's output columns for the default, DIM_COLS for a dimension condition.
    """
    out = []
    eq_by_col = {}                      # col -> [values], so same-column Equals rows OR together
    for f in (conds or []):
        if not isinstance(f, dict):
            continue
        c = str(f.get("col") or "").strip()
        op = str(f.get("op") or "").strip().lower()
        if c not in cols:
            continue
        e = ref(c)
        if op == "eq":
            # Collected rather than emitted: every Equals on this column becomes ONE clause below.
            # A placeholder holds the spot so the finished WHERE reads in the order it was written.
            if c not in eq_by_col:
                out.append(("EQ", c))
            eq_by_col.setdefault(c, []).append(f.get("v1"))
        elif op == "ne":
            a = None if _is_code(f.get("v1")) else _scalar(f.get("v1"))
            if a is None:
                out.append(_txt_eq(c, f.get("v1"), True, ref))
            else:
                # Negated through COALESCE so the rows the comparison cannot judge - a NULL
                # column, or text that is not a number - are KEPT. "Does not equal 1110" has to
                # return the VERP row; NOT NULL on its own would silently drop it.
                out.append(f'(NOT COALESCE({_eq_clause(c, [f.get("v1")], ref)}, FALSE))')
        elif op in _LIST_OPS:
            # Built from the same _eq_clause as Equals, so a list of one and a single Equals
            # compile to exactly the same SQL and a text value is matched the same way.
            cl = _eq_clause(c, _in_values(f), ref)
            if cl:
                # Same COALESCE as `ne`, and for the same reason - it also covers the NULL
                # column the old `OR {e} IS NULL` spelling was there for.
                out.append(cl if op == "in" else f'(NOT COALESCE({cl}, FALSE))')
        elif op in _RAW_LIKE_OPS:
            v = str(f.get("v1") or "")
            if v != "":
                cl = f'TO_VARCHAR({e}) {_RAW_LIKE_OPS[op]} {base._q(v)}' + _LIKE_ESC
                out.append(f'({cl} OR {e} IS NULL)' if op == "not_like" else cl)
        elif op == "blank":
            out.append(f'{e} IS NULL')
        elif op == "nonblank":
            out.append(f'{e} IS NOT NULL')
        elif op == "between":
            # Numbers are ordered here so 'between 500 and 100' still means what the reader meant.
            # Date literals are left in the order given: they are already SQL text by this point,
            # and swapping them would mean parsing them back out again for no real gain.
            n1, n2 = _num(f.get("v1")), _num(f.get("v2"))
            if n1 is not None and n2 is not None:
                out.append(f'{_numsafe(e)} BETWEEN {min(n1, n2)} AND {max(n1, n2)}')
            else:
                a, b = _scalar(f.get("v1")), _scalar(f.get("v2"))
                if a is not None and b is not None:
                    out.append(f'{e} BETWEEN {a} AND {b}')
        elif op in _NUM_OPS:
            a = _scalar(f.get("v1"))
            if a is not None:
                # Same cast as BETWEEN, and for the same reason - but only when the comparison
                # really is numeric. A date literal has to compare against the column itself.
                lhs = _numsafe(e) if _num(f.get("v1")) is not None else e
                out.append(f'{lhs} {_NUM_OPS[op]} {a}')
        elif op in _TXT_OPS:
            v = str(f.get("v1") or "")
            if v != "":
                kw, shape = _TXT_OPS[op]
                cl = f'TO_VARCHAR({e}) {kw} {base._q(_like(v, shape))}' + _LIKE_ESC
                out.append(f'({cl} OR {e} IS NULL)' if op == "not_contains" else cl)

    # Swap each placeholder for the one OR-ed clause its column's Equals rows add up to. A column
    # whose values were all unusable drops out entirely, the same as any other empty condition.
    return [x for x in (_eq_clause(y[1], eq_by_col[y[1]], ref) if isinstance(y, tuple) else y
                        for y in out) if x]


def _merged_conds(defn, req_conds):
    """The report's SAVED conditions plus whatever this run added, in that order.

    Saved first so a report always carries its own conditions - including in the nightly dump,
    which sends none of its own. The run's conditions are ADDED, never substituted: they are
    ANDed together downstream, so opening a saved report and filtering a column further narrows
    it rather than quietly discarding the condition the report was built with.

    De-duplicated on (col, op, v1, v2) so re-applying the same condition from the header - which
    is exactly what happens when the page shows a saved condition as a chip - does not emit the
    clause twice.
    """
    out, seen = [], set()
    for f in list(defn.get("col_filters") or []) + list(req_conds or []):
        if not isinstance(f, dict):
            continue
        key = (str(f.get("col") or ""), str(f.get("op") or ""),
               str(f.get("v1")), str(f.get("v2")), str(f.get("vals")))
        if key in seen:
            continue
        seen.add(key)
        out.append(f)
    return out


def _outer_conds(defn, req_conds):
    """The conditions to apply to the FINISHED result, once build_sql has handed it back.

    HORIZONTAL is what it always was: the saved conditions plus this run's own.

    EITHER TURN is only the run's own. The saved ones went in BEFORE the turn (see _finish)
    because they name wide columns a turned result no longer has - leaving them here would mean
    _col_where silently dropped every one and the report came back wider than it was saved. The
    run's header conditions belong out here for the mirror reason: they name TD / MEASURE / AS_AT,
    or PERIOD / QTY / VALUE, which is what the person clicking the header can actually see.
    """
    if _is_turned(defn):
        return list(req_conds or [])
    return _merged_conds(defn, req_conds)


def _col_where_sql(cols, conds):
    """The same clauses as one ' WHERE ...' fragment, or '' when nothing survived validation."""
    w = _col_where(cols, conds)
    return (" WHERE " + " AND ".join(w)) if w else ""


def _dim_where(conds, expr=_dim_expr, allowed=None):
    """Conditions on a DIMENSION, written for the INNER scan.

    WHY THIS EXISTS. A col_filter is validated against the columns the run produces, so a
    condition could only ever name a column the report also printed - which made the editor's
    condition list a copy of its Group-by list. That is backwards: "only the north cluster",
    "brand not CLEARANCE" are exactly the narrowings you want WITHOUT the column in the output,
    and adding it to the grouping to filter on it splits every row.

    So a dimension condition is applied where a dimension filter has always been applied - inside
    the scan, against `f.ST_CD` / `sm.CLUSTER` / `pv.SUB_DIVISION` rather than against an output
    column. Same operators, same validation, same escaping: _col_where does the work, `ref` only
    changes how the column is spelled.

    Cheaper as well as more capable: this prunes the fact read instead of testing rows that have
    already been aggregated. `filters` ("is any of") keeps its own path because the export split
    reads that map directly; everything else arrives here.
    """
    return _col_where(DIM_COLS if allowed is None else allowed, conds, expr)


def _coal(aliases, col):
    """`a.COL` for one alias, `COALESCE(a.COL, b.COL, ...)` for several.

    The single-alias case is spelled without COALESCE so a one-block report emits exactly the SQL
    it emitted before there were three blocks - which is what lets the refactor be proved by
    comparing strings rather than by reading them.
    """
    if len(aliases) == 1:
        return f"{aliases[0]}.{col}"
    return "COALESCE(" + ", ".join(f"{a}.{col}" for a in aliases) + ")"


def _anchor_month(anc, view_mode):
    """The calendar month containing an anchor, as the pair the contribution divides by.

    Calendar, not fiscal: the Day Ref page's own contribution partitions on YEAR/MONTH of
    CAL_DATE, and this has to agree with it or the same cell reads two different percentages on
    two pages.
    """
    if view_mode:
        return (base.SqlExpr(f"DATE_TRUNC('MONTH', {anc})"), base.SqlExpr(f"LAST_DAY({anc})"))
    d = datetime.fromisoformat(str(anc)).date()
    nxt = date(d.year + 1, 1, 1) if d.month == 12 else date(d.year, d.month + 1, 1)
    return (date(d.year, d.month, 1), nxt - timedelta(days=1))


def _layout_of(defn):
    """The layout this definition is set to, always one of LAYOUTS.

    Anything unrecognised reads as horizontal, which is what makes the two turns additive: a
    definition saved before either existed, and every report already in MIS_REPORT_DEF, comes
    back exactly as it always did.
    """
    v = str((defn or {}).get("layout") or "horizontal").strip().lower()
    return v if v in LAYOUTS else "horizontal"


def _is_period(defn):
    return _layout_of(defn) == "period"


def _is_turned(defn):
    """TRUE for either turn. The run, the export and the condition split care only about whether
    the result still carries the wide column names, and neither turn does - so they ask this
    rather than naming one layout and quietly leaving the other on the horizontal path."""
    return _layout_of(defn) != "horizontal"


def _vertical_rows(defn):
    """The measure AXIS - what becomes a row - in the same order _cols_for lays the wide columns
    out in. Sale, then stock, then Day Ref, then Sale Plan: turning the report on its side must not
    also reshuffle it, or the vertical and horizontal readings of one report stop looking alike.

    `prefix` is how the row finds its value for a given window - S_/R_/P_ + <window>__<measure>,
    the wide column name. `as_at` is the un-windowed alternative, and exactly one of the two is
    ever set.
    """
    rows = []
    for m in defn["measures"]:
        rows.append({"block": "SALE", "measure": m, "prefix": "S_", "as_at": None})
    for t in defn["stock_tags"]:
        # ONE row per TAG, its quantity and value side by side in STK_Q / STK_V - see the note by
        # VERT_STK_Q_COL. MEASURE carries the tag itself, which is what tells one stock row from
        # the next on a sheet that also has sale rows.
        plant, sloc = _tag_loc(t)
        rows.append({"block": "STOCK", "measure": t, "prefix": None, "as_at": None,
                     "tag": t, "plant": plant, "sloc": sloc})
    for m in defn.get("ref_measures") or []:
        rows.append({"block": "DAY_REF", "measure": m, "prefix": "R_", "as_at": None})
    for m in defn.get("plan_measures") or []:
        rows.append({"block": "SALE_PLAN", "measure": m, "prefix": "P_", "as_at": None})
    # A MONTH PLAN row has neither a window prefix nor an as-at column: its values live under the
    # MONTH columns, which are a third kind of value column on the vertical sheet. `month` says so,
    # and _vertical_sql reads M_<token>__<measure> off it the same way the others read their own.
    for m in defn.get("month_measures") or []:
        rows.append({"block": "MONTH_PLAN", "measure": m, "prefix": None, "as_at": None,
                     "month": True})
    for m in defn.get("grc_measures") or []:
        rows.append({"block": "GRC", "measure": m, "prefix": "G_", "as_at": None})
    # RXL's windowed measures sit under the windows like GRC. Its two calendar-month readings have
    # no window to sit under, so - like the month-view blocks - they are horizontal-only.
    for m in defn.get("rxl_measures") or []:
        if m in RXL_WIN_MEASURES:
            rows.append({"block": "RXL", "measure": m, "prefix": "X_", "as_at": None})
    # A PO row is an AS-AT row, exactly like a stock one: it has a single value and no window to
    # spread it across, so it goes in the AS_AT column rather than repeating itself under TD, MTD
    # and the rest. That is why AS_AT is now emitted for a PO report with no stock tags in it.
    for m in defn.get("po_measures") or []:
        rows.append({"block": "PO", "measure": m, "prefix": None,
                     "as_at": f"O_{PO_PERIOD}__{m}"})
    # PV the same way, less its two dates - AS_AT is one numeric column. See PV_PERIOD.
    for m in _pv_numeric(defn):
        rows.append({"block": "PV", "measure": m, "prefix": None,
                     "as_at": f"V_{PV_PERIOD}__{m}"})
    return rows


def _pv_numeric(defn):
    """The PV measures a TURNED layout can carry - everything but the two dates."""
    return [m for m in defn.get("pv_measures") or [] if m not in PV_DATES]


def _tag_loc(tag):
    """(plant, sloc) a stock tag reads as on the vertical sheet.

    A tag held to one plant (PICK_PLANT - MSA_<RDC>, MSA_<RDC>_F1 / _G1) loses the plant, which
    goes in PLANT, and its family prefix, so MSA_DK04_F1 reads DK04 / F1 and MSA_DK04 reads
    DK04 / MSA. Any other tag spans plants: PLANT is blank and SLOC is the tag as it is."""
    plant = base.PICK_PLANT.get(tag)
    if not plant:
        return None, tag
    toks = [p for p in tag.split("_") if p != plant]
    return plant, "_".join(toks[1:] if len(toks) > 1 else toks)


def _vert_has_other(defn):
    """TRUE when the vertical sheet has rows other than stock ones - only then does it need the
    BLOCK / MEASURE labels and the window columns. A stock-only report is the plain SAP list."""
    return any(r["block"] != "STOCK" for r in _vertical_rows(defn))


def _vertical_cols(defn):
    """The vertical report's columns, in display order: DATE, the grouping, then - when there is
    anything besides stock - BLOCK and MEASURE; then PLANT / SLOC / STK_Q / STK_V if there are
    stock tags; then one column per window and plan month; then AS_AT for PO / PV."""
    cols = ([] if "DT" in defn["group_by"] else [VERT_DATE_COL]) + list(defn["group_by"])
    other = _vert_has_other(defn)
    if other:
        cols += [VERT_BLOCK_COL, VERT_MEAS_COL]
    if defn["stock_tags"]:
        cols += [VERT_PLANT_COL, VERT_SLOC_COL, VERT_STK_Q_COL, VERT_STK_V_COL]
    if other:
        # The months are value columns beside the windows - a month is to a Month Plan row what TD
        # is to a sale row. They can never collide: a window is one of ten fixed names and a month
        # token is one of five short codes or a six-digit YYYYMM.
        cols += list(defn["windows"]) + list(defn.get("plan_months") or [])
    # PO and PV are positions with no window to sit under, so they keep the one AS_AT column.
    if (defn.get("po_measures") or []) or _pv_numeric(defn):
        cols.append(VERT_AS_AT_COL)
    return cols


def _vertical_meta(defn, as_at=None):
    """What the grid needs to label and filter the vertical sheet's stock columns: the To date
    DATE carries, and each tag's PLANT / SLOC (the tick-lists for those two columns)."""
    return {"as_at": as_at.isoformat() if as_at else None,
            "locs": {t: list(_tag_loc(t)) for t in defn["stock_tags"]}}


def _vertical_sql(wide_sql, defn, as_at=None):
    """Turn the finished wide result on its side, in Snowflake.

    The wide query becomes a derived table and is CROSS JOINed to a VALUES row-set holding one row
    per measure. That reads the aggregate ONCE and fans it out by the join, rather than UNIONing
    one SELECT per measure - which would re-read it once per measure and is how a ten-measure
    report would have paid for ten scans.

    "_ORD" rides along so the measures come back in catalogue order rather than alphabetically -
    GM V above Sale V is not the order anyone built the report in. It is deliberately NOT in
    _vertical_cols: the callers project the column list explicitly and ORDER BY it from outside,
    so it sorts the result without appearing in it.
    """
    rows = _vertical_rows(defn)
    if len(rows) > MAX_VERT_ROWS:
        raise HTTPException(400, f"This report has {len(rows)} measures, so the vertical layout "
                                 f"would give every group {len(rows)} rows - the cap is "
                                 f"{MAX_VERT_ROWS}. Drop some stock tags or measures, or read it "
                                 f"in the Horizontal layout.")
    # Every literal here is OURS - block names are fixed strings and measure/tag names came out of
    # the catalogue via _clean_def, never off the request - and _q quotes them anyway rather than
    # leaving that fact load-bearing.
    def _lit(v):
        return "CAST(NULL AS VARCHAR)" if v is None else base._q(v)
    vals = ", ".join(f"({i}, {base._q(r['block'])}, {base._q(r['measure'])}, "
                     f"{_lit(r.get('plant'))}, {_lit(r.get('sloc'))})"
                     for i, r in enumerate(rows))
    axis = (f'(SELECT * FROM (VALUES {vals}) AS v("_ORD", "{VERT_BLOCK_COL}", '
            f'"{VERT_MEAS_COL}", "{VERT_PLANT_COL}", "{VERT_SLOC_COL}")) r')
    cols = _vertical_cols(defn)

    sel = []
    if VERT_DATE_COL in cols:
        sel.append(f"CAST({base._q(as_at.isoformat()) if as_at else 'NULL'} AS DATE) "
                   f'AS "{VERT_DATE_COL}"')
    sel += [f'w."{c}" AS "{c}"' for c in defn["group_by"]]
    if VERT_BLOCK_COL in cols:
        sel += [f'r."{VERT_BLOCK_COL}"', f'r."{VERT_MEAS_COL}"']
    if defn["stock_tags"]:
        sel += [f'r."{VERT_PLANT_COL}"', f'r."{VERT_SLOC_COL}"']
        for out, m in ((VERT_STK_Q_COL, "STOCK_Q"), (VERT_STK_V_COL, "STOCK_V")):
            br = " ".join(f'WHEN {i} THEN w."K_{r["tag"]}__{m}"'
                          for i, r in enumerate(rows) if r.get("tag"))
            sel.append(f'CASE r."_ORD" {br} END AS "{out}"')
    for w in (defn["windows"] if VERT_BLOCK_COL in cols else []):
        br = " ".join(f'WHEN {i} THEN w."{r["prefix"]}{w}__{r["measure"]}"'
                      for i, r in enumerate(rows) if r["prefix"])
        # A report with windows but nothing windowed to put in them cannot get here - _clean_def
        # rejects it - but an all-NULL column is still a better answer than a SQL syntax error if
        # that ever stops being true.
        sel.append(f'CASE r."_ORD" {br} END AS "{w}"' if br
                   else f'CAST(NULL AS FLOAT) AS "{w}"')
    for t in (defn.get("plan_months") or [] if VERT_BLOCK_COL in cols else []):
        br = " ".join(f'WHEN {i} THEN w."M_{t}__{r["measure"]}"'
                      for i, r in enumerate(rows) if r.get("month"))
        sel.append(f'CASE r."_ORD" {br} END AS "{t}"' if br
                   else f'CAST(NULL AS FLOAT) AS "{t}"')
    if VERT_AS_AT_COL in cols:
        br = " ".join(f'WHEN {i} THEN w."{r["as_at"]}"'
                      for i, r in enumerate(rows) if r["as_at"])
        sel.append(f'CASE r."_ORD" {br} END AS "{VERT_AS_AT_COL}"')
    sel.append('r."_ORD"')
    sel.append(f'r."{VERT_BLOCK_COL}" AS "_BLK"')
    turned = f"SELECT {', '.join(sel)} FROM ({wide_sql}) w CROSS JOIN {axis}"
    if not defn["stock_tags"]:
        return turned
    # A tag with nothing in it for this group is not a line of the stock list - six tags would
    # otherwise give every article six rows, four of them blank. Zero and blank both go; a
    # negative quantity stays, it is a real (if awkward) stock position. Sale rows are untouched.
    return (f'SELECT * FROM ({turned}) WHERE NOT ("_BLK" = \'STOCK\' '
            f'AND COALESCE("{VERT_STK_Q_COL}", 0) = 0 AND COALESCE("{VERT_STK_V_COL}", 0) = 0)')


# ── THE PERIOD TURN: periods down the page, measure kinds across it ────────────────────
def _month_kind(m):
    """A Month Plan measure's kind. Derived rather than mapped because the four plans grow a
    measure at a time and a missing entry would silently give the new one a column of its own; the
    rule is the one the grid's K / L divisor already uses - _V is a value, everything else in the
    block is a quantity (TRF_OP_STK, TRF_CL_STK and PP_POS_PO_RAISED all are, despite the names),
    and cover days are the single exception."""
    if m in _MONTH_DAY_MEAS:
        return None
    return "VALUE" if m.endswith("_V") else "QTY"


def _period_slots(defn):
    """One slot per MEASURE the report picked, in the order _cols_for lays the wide columns out in:
    sale, stock, Day Ref, Sale Plan, Month Plan. Turning the report must not also reshuffle it.

    A slot is "a measure, and where to find it on a row of its family": `prefix` plus the row's own
    period plus the measure name IS the wide column, uniformly across all three families -
    S_TD__SALE_Q, K_0001__STOCK_Q, M_CM__SALE_W_Q - which is why this layout needs no per-family
    special case in the SQL below.

    THE STOCK BLOCK IS TWO SLOTS, NOT TWO PER TAG, because the tag is a ROW here. That is the whole
    difference from the vertical sheet, where the tag had to ride inside the measure name.
    """
    slots = []
    for m in defn["measures"]:
        slots.append({"family": FAM_WINDOW, "prefix": "S_", "measure": m,
                      "kind": _MEAS_KIND.get(m)})
    if defn["stock_tags"]:
        for m in STOCK_MEASURES:
            slots.append({"family": FAM_STOCK, "prefix": "K_", "measure": m,
                          "kind": _MEAS_KIND.get(m)})
    for m in defn.get("ref_measures") or []:
        slots.append({"family": FAM_WINDOW, "prefix": "R_", "measure": m,
                      "kind": _MEAS_KIND.get(m)})
    for m in defn.get("plan_measures") or []:
        slots.append({"family": FAM_WINDOW, "prefix": "P_", "measure": m,
                      "kind": _MEAS_KIND.get(m)})
    for m in defn.get("month_measures") or []:
        slots.append({"family": FAM_MONTH, "prefix": "M_", "measure": m,
                      "kind": _month_kind(m)})
    # GRC is a window family like sale; PO is its own, with one row. Both pass kind=None, which is
    # what keeps each of their measures in a column named after itself instead of splitting the
    # sheet's merged QTY column apart for everybody - see the note in _MEAS_KIND.
    for m in defn.get("grc_measures") or []:
        slots.append({"family": FAM_WINDOW, "prefix": "G_", "measure": m, "kind": None})
    for m in defn.get("rxl_measures") or []:
        if m in RXL_WIN_MEASURES:
            slots.append({"family": FAM_WINDOW, "prefix": "X_", "measure": m, "kind": None})
    for m in defn.get("po_measures") or []:
        slots.append({"family": FAM_PO, "prefix": "O_", "measure": m, "kind": None})
    for m in _pv_numeric(defn):
        slots.append({"family": FAM_PV, "prefix": "V_", "measure": m, "kind": None})
    return slots


def _period_plan(defn):
    """(slots, columns, rows) for the period layout - the whole shape of the sheet, decided once.

    THE MERGE AND THE SPLIT. A slot wants the column of its KIND (QTY / VALUE / GM). It gets it
    only if no OTHER slot of that kind shares its row family, because two slots on one row have one
    cell between them; when two do, that kind breaks into one column per measure, each named after
    its measure. So Sale Q and Stock Q merge into QTY - a window row and a tag row never meet -
    while Sale Q and Avg Sale Q, both quantities of a window, come back as SALE_Q and AVG_SALE_Q.
    Nothing is dropped and nothing is summed to make it fit.

    COLUMN ORDER is QTY, VALUE, GM first, because that is the order the sheet is read in, then
    whatever else the report picked in catalogue order. A kind that split keeps its slots in
    catalogue order too, so a column never moves for a reason the reader cannot see.

    ROW ORDER is the windows in catalogue order, then the stock tags, then the plan months - each
    family included only if some slot actually reads it, so a report with no windowed measure gets
    no blank TD row.
    """
    slots = _period_slots(defn)
    by_kind = {}
    for s in slots:
        if s["kind"] in MERGE_KINDS:
            by_kind.setdefault(s["kind"], []).append(s)
    # A kind splits when two of its slots share a family - i.e. when its families are fewer than
    # its slots.
    split = {k for k, ss in by_kind.items() if len({s["family"] for s in ss}) != len(ss)}
    for s in slots:
        s["col"] = (s["kind"] if s["kind"] in MERGE_KINDS and s["kind"] not in split
                    else s["measure"])

    cols, seen = [], set()
    for c in MERGE_KINDS + [s["col"] for s in slots]:
        if c not in seen and any(s["col"] == c for s in slots):
            seen.add(c)
            cols.append(c)

    fams = {s["family"] for s in slots}
    rows = []
    if FAM_WINDOW in fams:
        rows += [(w, FAM_WINDOW) for w in defn["windows"]]
    if FAM_STOCK in fams:
        rows += [(t, FAM_STOCK) for t in defn["stock_tags"]]
    if FAM_MONTH in fams:
        rows += [(t, FAM_MONTH) for t in defn.get("plan_months") or []]
    # The PO row, last and always exactly one - the block has a single period by construction.
    if FAM_PO in fams:
        rows.append((PO_PERIOD, FAM_PO))
    if FAM_PV in fams:
        rows.append((PV_PERIOD, FAM_PV))
    return slots, cols, rows


def _slot_at(slots, col, fam):
    """The one slot in this column on a row of this family, or None for a cell that has no value -
    the GM of a stock tag, a month measure on a window row. Unique by construction: that is exactly
    what the split in _period_plan guarantees."""
    for s in slots:
        if s["col"] == col and s["family"] == fam:
            return s
    return None


def _period_cols(defn):
    """The period report's columns, in display order: the grouping, the period label, then the
    measure columns."""
    _slots, cols, _rows = _period_plan(defn)
    return list(defn["group_by"]) + [PERIOD_COL] + cols


def _period_meta(defn):
    """What the GRID needs in order to format a period cell, computed here because the rule that
    built the columns lives here.

    A merged column holds different KINDS of number down the page - QTY is pieces of sale on a
    window row and pieces of stock on a tag row - so a cell can no more be formatted from its
    header than a vertical cell can. The vertical sheet solved that by having the browser rebuild
    the wide column name (vertRowKey); doing the same here would mean a second copy of _MEAS_KIND
    and of the split rule in JavaScript, which is two implementations of one decision and exactly
    how the two would drift. So the server sends the answer instead:

      rows  {period: family}            which family each row belongs to
      cols  {column: {family: wide}}    a REPRESENTATIVE wide column name per cell kind

    Representative is enough because no format rule reads the window, the tag or the month - only
    the prefix and the measure - which is the same reason vertRowKey can stand TD in for every
    window. A cell with no entry is a cell with no value.
    """
    slots, cols, rows = _period_plan(defn)
    rep = {}
    for period, fam in rows:
        rep.setdefault(fam, period)
    out = {}
    for c in cols:
        per_fam = {}
        for fam, period in rep.items():
            s = _slot_at(slots, c, fam)
            if s:
                per_fam[fam] = "%s%s__%s" % (s["prefix"], period, s["measure"])
        out[c] = per_fam
    return {"rows": {period: fam for period, fam in rows}, "cols": out}


def _period_sql(wide_sql, defn):
    """Turn the finished wide result on its side the other way, in Snowflake.

    Same mechanism as _vertical_sql and for the same reason: the wide query becomes a derived table
    and a small VALUES row-set - one row per PERIOD this time - fans it out by a CROSS JOIN, so the
    aggregate is read once however many rows it ends up spread over.

    "_ORD" rides along to keep the periods in catalogue order rather than alphabetical (MTD above TD
    is nobody's sheet) and is deliberately not in _period_cols, exactly as in the vertical turn.
    """
    slots, cols, rows = _period_plan(defn)
    # Not reachable through _clean_def, which rejects a report with no measures of any kind and a
    # measure family with no axis to read it over. Explicit anyway: the VALUES row-set below is not
    # valid SQL when empty, and a 400 that says what is missing beats a Snowflake syntax error.
    if not rows:
        raise HTTPException(400, "The period layout needs at least one period to put down the "
                                 "page - a window, a stock tag or a plan month. Pick one, or read "
                                 "this report in the Horizontal layout.")
    if len(rows) > MAX_VERT_ROWS:
        raise HTTPException(400, f"This report has {len(rows)} periods, so the period layout would "
                                 f"give every group {len(rows)} rows - the cap is {MAX_VERT_ROWS}. "
                                 f"Drop some stock tags, windows or months, or read it in the "
                                 f"Horizontal layout.")
    # Every literal here is OURS - the family names are fixed strings, and the periods and the
    # measures came out of the catalogue via _clean_def, never off the request - and _q quotes them
    # anyway rather than leaving that fact load-bearing.
    vals = ", ".join(f"({i}, {base._q(period)})" for i, (period, _fam) in enumerate(rows))
    axis = f'(SELECT * FROM (VALUES {vals}) AS v("_ORD", "{PERIOD_COL}")) r'

    sel = [f'w."{c}" AS "{c}"' for c in defn["group_by"]]
    sel.append(f'r."{PERIOD_COL}"')
    for c in cols:
        br = " ".join(f'WHEN {i} THEN w."{s["prefix"]}{period}__{s["measure"]}"'
                      for i, (period, fam) in enumerate(rows)
                      for s in [_slot_at(slots, c, fam)] if s)
        # A column that is blank on every row cannot arise - a column exists because some slot
        # wanted it, and that slot's family is in `rows` - but an all-NULL column still beats a
        # syntax error if that ever stops being true.
        sel.append(f'CASE r."_ORD" {br} END AS "{c}"' if br
                   else f'CAST(NULL AS FLOAT) AS "{c}"')
    sel.append('r."_ORD"')
    return f"SELECT {', '.join(sel)} FROM ({wide_sql}) w CROSS JOIN {axis}"


def _finish(wide_sql, keys, cols, defn, saved_conds, as_at=None):
    """The one exit both of build_sql's returns go through.

    HORIZONTAL is returned untouched, conditions and all - the callers apply those themselves and
    always have.

    EITHER TURN applies the report's SAVED conditions HERE, before the turn. They were written
    in the editor against wide column names (S_MTD__SALE_V), which neither turned result has, so
    applying them afterwards would mean _col_where dropped every one of them as unknown and a
    report narrowed to seven stores quietly came back with six hundred. Applying them first is also
    the right reading: ">= 1 lakh MTD" narrows the GROUPS, not the individual measure or period
    rows. The run's own header conditions stay outside, where they can name what is on screen.
    """
    if not _is_turned(defn):
        return wide_sql, keys, cols
    where = _col_where_sql(cols, saved_conds)
    # Wrapped, not appended: a WHERE on the wide SELECT cannot see that SELECT's own aliases.
    inner = f"SELECT * FROM ({wide_sql}){where}" if where else wide_sql
    if _is_period(defn):
        return _period_sql(inner, defn), keys, _period_cols(defn)
    return _vertical_sql(inner, defn, as_at), keys, _vertical_cols(defn)


# ATTRIBUTE LIFT (10-Dec-2026, store-wise-var-article). A wide report groups every block on every
# descriptive column it shows - 151 on that report: the store's REG / ZONE / AREA ... off the store
# master and ~90 M_* attributes off the product view, on top of ST_CD x ARTICLE_NUMBER. Each of
# those is FIXED per key (sm is one row per TRIM(ST_CD), 632/632; pv is ROW_NUMBER()=1 per
# ARTICLE_NUMBER), so grouping on them adds no rows - it only makes every aggregate carry 140 more
# columns. Measured: 48 GB read, 2.2 TB spilled locally + 1 TB remotely, 2 h timeout, every day.
# So: build on the KEYS, then put the attributes back with the same two joins, in the same column
# order. Only for horizontal date-run reports with many such columns, never the features whose
# logic branches on which descriptors are grouped (floor, gondola, allocation, H/V), and only when
# the lifted build blanks exactly the columns the full one does (see _lift_ok).
ATTR_LIFT_MIN = int(os.getenv("MIS_ATTR_LIFT_MIN") or 20)        # 0 turns the lift off
_NULL_COL_RE = re.compile(r'CAST\(NULL AS [A-Z_]+\) AS "([^"]+)"')


def _lift_plan(defn, anchor_sql):
    """The grouped columns to take out of the build, or [] to build as before."""
    if ATTR_LIFT_MIN <= 0 or anchor_sql is not None or _is_turned(defn):
        return []
    gb = list(defn["group_by"])
    if "ST_CD" not in gb or "ARTICLE_NUMBER" not in gb:
        return []
    if _flf_cols(defn) or _gnd_cols(defn) or _alc_cols(defn) or _adp_cols(defn) or _ahv_cols(defn):
        return []
    lift = [c for c in gb if c not in FACT_DIMS and c not in base.PROD_KEY_MAP
            and _dim_expr(c).startswith(("sm.", "pv."))]
    return lift if len(lift) >= ATTR_LIFT_MIN else []


# ── REPORT TREND (TR_): DC-MJ AND ST-MJ, EACH FROM ITS OWN TABLE ─────────────────────────────────
#
# Asked for 17-Dec-2026: the DC-MJ report (slug dc-mj, view SILVER.VW_MIS_DC_MJ) also shows the KPI
# of REPORTING.T_DC_MJ_TR - the Report Snapshots copy (#301, full refresh, daily) of the Day Wise
# Trend view VW_DT_DC_MJ_TR. The Day Trend windows (W_) DC-MJ already picks are the ST-MJ-TR copy and
# fill only at store x category, so on a report with no ST_CD they are blank; this table is the same
# family worked out at DC (category) grain.
# Asked for 18-Dec-2026: the same for the ST-MJ report (slug st-mj, view SILVER.VW_MIS_ST_MJ) from
# REPORTING.T_ST_MJ_TR - ONE ROW PER ST_CD x MAJ_CAT x SEG (247,667 / 247,667 on 18-Dec). 34 KPIs:
# all but L30D AVG-FIX-PER-PC. MTD PER-AVG-SALE-V and TD 0001-AVG-STR were added to the table 22-Dec-2026.
# Asked for 18-Dec-2026: ST-MJ-GEN-CLR (slug st-mj-gen-clr) from REPORTING.T_ST_MJ_GEN_CLR_TR - ONE ROW
# PER ST_CD x GEN_ART_NUMBER x NEW_COLOR_CODE x MAJ_CAT x SEG (9,688,335 / 9,688,335 on 18-Dec, a blank
# colour counted as its own value - 165,925 rows have none). 34 KPIs: all but TD 0001-AVG-STK-PSF, plus
# TD 0001-AVG-STR, and 8 ratio KPIs against ST-MJ's (DCTR_RATIOS).
#
# Asked for 22-Dec-2026: DC-MJ-GEN-CLR (slug dc-mj-gen-clr) from REPORTING.T_DC_MJ_GEN_CLR_TR - ONE ROW PER
# GEN_ART_NUMBER x NEW_COLOR_CODE x MAJ_CAT x SEG (247,595 / 247,595 on 22-Dec), 40 KPIs: all of them,
# the five in DCTR_TD_EXTRA only here, plus the 8 ratio KPIs against DC-MJ's (DCTR_RATIOS) - and DC-MJ's T_DC_MJ_TR as its second table (TC_).
#
# READ LIVE FROM THE VIEWS since 23-Dec-2026 (asked for): SILVER.VW_DT_<name>, not the daily copies
# REPORTING.T_<name> named above. Same KPI columns, so the TR_ / TS_ / TC_ names are unchanged; the views
# have no SNAPSHOT_DATE / LOAD_TS. Each read works the trend out again (VW_DT_ST_MJ_TR: 82 s, the copy 0.3 s).
#
# Not in the builder's catalogue: only the reports in TREND_SETS get it, each from its own table. The
# table is joined on that report's keys and its figures repeat on each SSN row under them - they are
# averages and PSF / STR ratios, never re-added. A run grouped without all the keys gets the columns
# blank. Columns are TR_<window>__<kpi> (TR_L7D__0001_AVG_STK_Q); the three without a window are
# TR_NOW__<kpi>. Picked per report in dctr_measures; a report's second table has its own prefix and key
# (see TREND_SETS). Horizontal layout only; a turned layout is returned as it was.
DCTR_SRC = ["AVG_FIXTURE", "AVG_DENSITY", "PER_PC_AREA",
            "TD 0001-AVG-STK-Q", "L7D 0001-AVG-STK-Q", "L30D 0001-AVG-STK-Q", "MTD 0001-AVG-STK-Q",
            "TD 0001-AVG-STK-V", "L7D 0001-AVG-STK-V", "L30D 0001-AVG-STK-V", "MTD 0001-AVG-STK-V",
            "L30D AVG-FIX-PER-PC", "TD TTL-AREA", "L7D TTL-AREA", "L30D TTL-AREA", "MTD TTL-AREA",
            "TD AVG-GP-PSF", "L7D AVG-GP-PSF", "L30D AVG-GP-PSF", "MTD AVG-GP-PSF",
            "TD AVG-SALE-PSF", "L7D AVG-SALE-PSF", "L30D AVG-SALE-PSF", "MTD AVG-SALE-PSF",
            "TD PER-AVG-SALE-V", "L7D PER-AVG-SALE-V", "L30D PER-AVG-SALE-V", "MTD PER-AVG-SALE-V",
            "TD PER-AVG-SALE-Q", "L7D PER-AVG-SALE-Q", "L30D PER-AVG-SALE-Q", "MTD PER-AVG-SALE-Q",
            "TD 0001-AVG-STK-PSF", "L7D 0001-AVG-STK-PSF", "L30D 0001-AVG-STK-PSF", "MTD 0001-AVG-STK-PSF",
            "TD 0001-AVG-STR", "L7D 0001-AVG-STR", "L30D 0001-AVG-STR", "MTD 0001-AVG-STR"]
# Only T_DC_MJ_GEN_CLR_TR and the _st_mj_attr / _dc_mj_attr views are read for these; every other set lists them as missing.
DCTR_TD_EXTRA = ("TD 0001-AVG-STK-Q", "TD 0001-AVG-STK-V", "TD TTL-AREA", "TD PER-AVG-SALE-V",
                 "TD PER-AVG-SALE-Q")
# Stored as TEXT in every table (the trend view formats them); read back as numbers.
DCTR_TEXT = {"TD 0001-AVG-STR", "L7D 0001-AVG-STR", "L30D 0001-AVG-STR", "MTD 0001-AVG-STR"}


def _dctr_id(src):
    """The KPI's id in dctr_measures - its column name without TR_ (L7D__0001_AVG_STK_Q)."""
    win, _, kpi = src.partition(" ")
    if not kpi:
        win, kpi = "NOW", src
    return f"{win}__" + re.sub(r"[^A-Z0-9]+", "_", kpi.upper()).strip("_")


DCTR_BY_ID = {_dctr_id(s): s for s in DCTR_SRC}
# RATIO KPIs, asked for 22-Dec-2026 on ST-MJ-GEN-CLR and DC-MJ-GEN-CLR, then 23-Dec-2026 on ST-MJ (its own
# T_ST_MJ_TR / T_DC_MJ_TR: the store's category against the same category over all stores): the row's trend KPI as a
# % of the same KPI of its category - 100 * T_ST_MJ_GEN_CLR_TR / T_ST_MJ_TR (per store), or 100 *
# T_DC_MJ_GEN_CLR_TR / T_DC_MJ_TR - blank when the category's is 0 or missing. Not a stored column: _dctr_one joins the second table itself, so it does not depend on
# which second-table (TS_ / TC_) KPIs are picked. Only a set given `ratio_to` has them.
DCTR_RATIOS = {f"{w}__AVG_{k}_PSF_PCT": f"{w} AVG-{k}-PSF"
               for w in ("TD", "L7D", "L30D", "MTD") for k in ("SALE", "GP")}
# H/V STATUS, asked for 22-Dec-2026 on DC-MJ-GEN-CLR (sheet New-Algo), then ST-MJ-GEN-CLR: a TEXT label off the row's
# AVG GP PSF % (the ratio KPIs above, as shown - 2 decimals) for TD, L7D and L30D. All three in ONE band ->
# <=25 D, <=50 VV, <=90 V, <=125 N, <=170 H, <=200 HH, >200 G; otherwise, or when any % is blank, NA. The
# same bands as the Variant page's H/V (base._hv_band), without its stock and low-GP gates.
# The formula is applied as given when the category's GP PSF is negative.
# ST-MJ-GEN-CLR ONLY has its own formula (hv="stock", asked for later on 22-Dec-2026), two rules before the bands:
#   1  the row's own 0001 STOCK Q <= 0 (or none)                     NA
#   2  TD, L7D and L30D AVG-GP-PSF all < 6 (blank counts as 0)       VV
# A row with no line in the trend table has no GP to judge: NA, not VV. A report without stock tag 0001: blank.
DCTR_HV_STK = "K_0001__STOCK_Q"
DCTR_HV_LOW_GP = 6
DCTR_HV = "NOW__HV_STATUS"
DCTR_HV_PCTS = [f"{w}__AVG_GP_PSF_PCT" for w in ("TD", "L7D", "L30D")]
# Every KPI any trend table has - what _clean_def keeps; each report then reads only its own.
DCTR_MEASURES = list(DCTR_BY_ID) + list(DCTR_RATIOS) + [DCTR_HV]
_DCTR_WINS = (("Now (no window)", "NOW"), ("TD", "TD"), ("L7D", "L7D"), ("L30D", "L30D"), ("MTD", "MTD"))


def _trend_set(label, table, keys, missing=(), prefix="TR_", key="dctr_measures",
               ratio_to=None, hv=None):
    ms = ([m for m in DCTR_BY_ID if DCTR_BY_ID[m] not in set(missing)] + (list(DCTR_RATIOS) if ratio_to else [])
          + ([DCTR_HV] if hv else []))              # hv needs ratio_to: it reads the ratio KPIs
    kx = " x ".join(keys)
    hv_first = (f"NA when the row's 0001 STOCK Q is 0 or less; VV when its AVG GP PSF is below {DCTR_HV_LOW_GP} for all of "
                "TD, L7D and L30D; otherwise " if hv == "stock" else "")
    return {"label": label, "table": table, "keys": keys, "measures": ms,
            # Its columns are <prefix><id>; the KPIs picked are kept in definition[key]. A definition
            # WITHOUT the key - the report as saved before the section existed - keeps all of them.
            "prefix": prefix, "key": key, "ratio_to": ratio_to, "hv": hv,
            "groups": {g: [m for m in ms if m.split("__")[0] == w] for g, w in _DCTR_WINS},
            "note": (f"From {table.split('.', 1)[1]} - the day trend report, worked out live, with "
                     f"its own filters - read for each row's {kx} and repeated on "
                     f"every row under it. Blank when the report is not grouped by all of {kx}."
                     + (f" The % KPIs are this trend's KPI / the same KPI in {ratio_to['label']} for the "
                        f"row's {' x '.join(ratio_to['keys'])} x 100, blank when that is 0." if ratio_to else "")
                     + ((f" H/V STATUS: {hv_first}by" if hv_first else " H/V STATUS labels the row by")
                        + " its AVG GP PSF % for TD, L7D and L30D: all three "
                        "<=25 D, <=50 VV, <=90 V, <=125 N, <=170 H, <=200 HH, >200 G, else NA." if hv else ""))}


_TS_ST_MJ = dict(label="ST-MJ Trend", table="V2RETAIL.SILVER.VW_DT_ST_MJ_TR",
                 keys=["ST_CD", "MAJ_CAT", "SEG"],
                 missing=("L30D AVG-FIX-PER-PC", *DCTR_TD_EXTRA))
_TS_DC_MJ = dict(label="DC-MJ Trend", table="V2RETAIL.SILVER.VW_DT_DC_MJ_TR",
                 keys=["DIV", "SUB_DIV", "MAJ_CAT", "SEG"],
                 missing=DCTR_TD_EXTRA)   # TD 0001-AVG-STR added to the snapshot 22-Dec-2026


def _st_mj_attr(name, view, col):
    """Asked for 23-Dec-2026: store x category x ONE attribute, from that report's own day trend view - all 40
    KPIs, and its PSFs as a % of the store's whole category in ST-MJ's trend (as ST-MJ-GEN-CLR does). DIV and SUB_DIV are keys because the views group by
    them: without them 466 of R-SEG's 701,084 rows repeat a key and one of the two would be picked at random."""
    return [_trend_set(f"{name} Trend", f"V2RETAIL.SILVER.{view}",
                       ["ST_CD", "DIV", "SUB_DIV", "MAJ_CAT", "SEG", col], ratio_to=_TS_ST_MJ)]


def _dc_mj_attr(name, view, col):
    """Asked for 23-Dec-2026: the same over all stores, its PSFs as a % of the category in DC-MJ's trend. These
    views do not group by DIV / SUB_DIV: a category under two sub-divisions shows one trend figure on both."""
    return [_trend_set(f"{name} Trend", f"V2RETAIL.SILVER.{view}", ["MAJ_CAT", "SEG", col], ratio_to=_TS_DC_MJ)]


# Report slug -> its trend tables, in column order. A report's FIRST table uses TR_ / dctr_measures;
# a second one needs its own prefix and key (ST-MJ-GEN-CLR also reads ST-MJ's: TS_ / stmj_tr_measures,
# asked for 18-Dec-2026 - store x category figures repeated on every gen article x colour under them;
# DC-MJ-GEN-CLR likewise reads DC-MJ's: TC_ / dcmj_tr_measures, asked for 22-Dec-2026).
TREND_SETS = {
    "dc-mj": [_trend_set(**_TS_DC_MJ)],
    "dc-mj-gen-clr": [_trend_set("DC-MJ-GEN-CLR Trend", "V2RETAIL.SILVER.VW_DT_DC_MJ_GEN_CLR_TR",
                                 ["GEN_ART_NUMBER", "NEW_COLOR_CODE", "MAJ_CAT", "SEG"], ratio_to=_TS_DC_MJ, hv="band"),
                      _trend_set(**_TS_DC_MJ, prefix="TC_", key="dcmj_tr_measures")],
    # % KPIs asked for 23-Dec-2026: ST-MJ / DC-MJ. Not / the store's floor (ST-FLR-TR): its PSFs read 0 (HA10, HB05).
    "st-mj": [_trend_set(**_TS_ST_MJ, ratio_to=_TS_DC_MJ)],
    "st-mj-gen-clr": [_trend_set("ST-MJ-GEN-CLR Trend", "V2RETAIL.SILVER.VW_DT_ST_MJ_GEN_CLR_TR",
                                 ["ST_CD", "GEN_ART_NUMBER", "NEW_COLOR_CODE", "MAJ_CAT", "SEG"],
                                 missing=("TD 0001-AVG-STK-PSF", *DCTR_TD_EXTRA), ratio_to=_TS_ST_MJ, hv="stock"),
                      _trend_set(**_TS_ST_MJ, prefix="TS_", key="stmj_tr_measures")],
    "st-mj-rng-seg": _st_mj_attr("ST-MJ-R-SEG", "VW_DT_ST_MJ_R_SEG_TR", "REG_SEG"),
    "st-mj-clr": _st_mj_attr("ST-MJ-CLR", "VW_DT_ST_MJ_CLR_LADIES_TR", "NEW_COLOR_CODE"),  # named so; no ladies filter
    "st-mj-fab-mvgr1": _st_mj_attr("ST-MJ-FAB-MVGR1", "VW_DT_ST_MJ_FAB_MVGR1_TR", "M_FAB_MAIN_MVGR_1"),
    "st-mj-fab-mvgr2": _st_mj_attr("ST-MJ-FAB-MVGR2", "VW_DT_ST_MJ_FAB_MVGR2_TR", "M_FAB_MAIN_MVGR_2"),
    "st-mj-fit": _st_mj_attr("ST-MJ-FIT", "VW_DT_ST_MJ_FIT_TR", "M_FIT"),
    "st-mj-merge-vnd": _st_mj_attr("ST-MJ-M-VND", "VW_DT_ST_MJ_M_VND_TR", "MERGE_VENDOR_CODE"),
    "st-mj-sz": _st_mj_attr("ST-MJ-SZ", "VW_DT_ST_MJ_SZ_TR", "NEW_SIZE_DESC"),
    "st-mj-mrp": _st_mj_attr("ST-MJ-MRP", "VW_DT_ST_MJ_MRP_TR", "MRP"),
    "st-mj-weave-01": _st_mj_attr("ST-MJ-WEAVE-01", "VW_DT_ST_MJ_WEAVE_01_TR", "M_WEAVE_01"),
    "st-mj-weave-02": _st_mj_attr("ST-MJ-WEAVE-02", "VW_DT_ST_MJ_WEAVE_02_TR", "M_WEAVE_02"),
    "dc-mj-body-style": _dc_mj_attr("DC-MJ-BODY-STYLE", "VW_DT_DC_MJ_BODY_STYLE_TR", "M_BODY_STYLE"),
    "dc-mj-clr": _dc_mj_attr("DC-MJ-CLR", "VW_DT_DC_MJ_CLR_TR", "NEW_COLOR_CODE"),
    "dc-mj-fab-mvgr-01": _dc_mj_attr("DC-MJ-FAB-MVGR-01", "VW_DT_DC_MJ_FAB_MVGR_01_TR", "M_FAB_MAIN_MVGR_1"),
    "dc-mj-fab-mvgr-02": _dc_mj_attr("DC-MJ-FAB-MVGR-02", "VW_DT_DC_MJ_FAB_MVGR_02_TR", "M_FAB_MAIN_MVGR_2"),
    "dc-mj-fit": _dc_mj_attr("DC-MJ-FIT", "VW_DT_DC_MJ_FIT_TR", "M_FIT"),
    "dc-mj-merge-vnd": _dc_mj_attr("DC-MJ-MERGE-VND", "VW_DT_DC_MJ_MERGE_VND_TR", "MERGE_VENDOR_CODE"),
    "dc-mj-mrp": _dc_mj_attr("DC-MJ-MRP", "VW_DT_DC_MJ_MRP_TR", "MRP"),
    "dc-mj-rng-seg": _dc_mj_attr("DC-MJ-RNG-SEG", "VW_DT_DC_MJ_RNG_SEG_TR", "REG_SEG"),
    "dc-mj-sz": _dc_mj_attr("DC-MJ-SZ", "VW_DT_DC_MJ_SZ_TR", "NEW_SIZE_DESC"),
    # M_WEAVE_01 / _02 are other attributes than M_WEAVE_1 / _2 (print types), which these trends first grouped by.
    "dc-mj-weave-01": _dc_mj_attr("DC-MJ-WEAVE-01", "VW_DT_DC_MJ_WEAVE_01_TR", "M_WEAVE_01"),
    "dc-mj-weave-02": _dc_mj_attr("DC-MJ-WEAVE-02", "VW_DT_DC_MJ_WEAVE_02_TR", "M_WEAVE_02"),
}
DCTR_SLUGS = set(TREND_SETS)
# Every definition key a trend section can write - _clean_def keeps each (absent stays absent).
DCTR_DEF_KEYS = sorted({ts["key"] for sets in TREND_SETS.values() for ts in sets})


def _dctr_picked(defn, ts):
    v = defn.get(ts["key"])
    return ts["measures"] if v is None else [m for m in ts["measures"] if m in set(v)]


def _dctr_latest(table, keys):
    """One row per key, so a repeated key can never fan out the report's rows. DCTR_HIT is 1 on each row:
    NULL after the LEFT JOIN means the report's row has no line in the trend view."""
    part = ", ".join(f't0."{k}"' for k in keys)
    return (f"SELECT t0.*, 1 AS DCTR_HIT FROM {table} t0 "
            f"QUALIFY ROW_NUMBER() OVER (PARTITION BY {part} ORDER BY 1) = 1")


def _dctr_on(a, keys):
    return " AND ".join(f"COALESCE(TRIM(f.\"{k}\"), '') = COALESCE(TRIM({a}.\"{k}\"), '')" for k in keys)


def _dctr_one(defn, ts, res):
    sql, keys, cols = res
    picked = _dctr_picked(defn, ts)
    if not picked:
        return res
    names = [ts["prefix"] + m for m in picked]
    tkeys = ts["keys"]
    if not all(k in cols for k in tkeys):
        sel = ", ".join(f'CAST(NULL AS {"VARCHAR" if m == DCTR_HV else "NUMBER(38,6)"}) AS "{n}"'
                        for m, n in zip(picked, names))
        return f"SELECT f.*, {sel} FROM ({sql}) f", keys, cols + names

    # The ratio's table can need a column the trend's own keys lack (DC-MJ's DIV / SUB_DIV): blank without it.
    rt = ts["ratio_to"] if any(m in DCTR_RATIOS or m == DCTR_HV for m in picked) else None
    if rt and not all(k in cols for k in rt["keys"]):
        rt = None

    def expr(m):
        if m == DCTR_HV:
            if not rt:
                return "CAST(NULL AS VARCHAR)"
            a, b7, b30 = (base._hv_band(expr(p)) for p in DCTR_HV_PCTS)
            any_null = " OR ".join(f"{expr(p)} IS NULL" for p in DCTR_HV_PCTS)
            first = ""
            if ts["hv"] == "stock":
                if DCTR_HV_STK not in cols:
                    return "CAST(NULL AS VARCHAR)"
                low = " AND ".join(f'NVL(t."{DCTR_RATIOS[p]}", 0) < {DCTR_HV_LOW_GP}' for p in DCTR_HV_PCTS)
                first = (f"WHEN NVL(f.\"{DCTR_HV_STK}\", 0) <= 0 OR t.DCTR_HIT IS NULL THEN 'NA' "
                         f"WHEN {low} THEN 'VV' ")
            return f"CASE {first}WHEN {any_null} THEN 'NA' WHEN {a} = {b7} AND {a} = {b30} THEN {a} ELSE 'NA' END"
        if m in DCTR_RATIOS:
            if not rt:
                return "CAST(NULL AS NUMBER(38,6))"
            s = DCTR_RATIOS[m]
            return f'ROUND(100 * t."{s}" / NULLIF(b."{s}", 0), 2)'
        s = DCTR_BY_ID[m]
        return f'TRY_TO_DECIMAL(TO_VARCHAR(t."{s}"), 38, 6)' if s in DCTR_TEXT else f't."{s}"'
    sel = ", ".join(f'{expr(m)} AS "{n}"' for m, n in zip(picked, names))
    join = f"LEFT JOIN ({_dctr_latest(ts['table'], tkeys)}) t ON {_dctr_on('t', tkeys)}"
    if rt:
        join += f" LEFT JOIN ({_dctr_latest(rt['table'], rt['keys'])}) b ON {_dctr_on('b', rt['keys'])}"
    return f"SELECT f.*, {sel} FROM ({sql}) f {join}", keys, cols + names


def _dctr_wrap(defn, res):
    """Append the trend columns to a TREND_SETS report's run (see REPORT TREND above); others unchanged."""
    sets = TREND_SETS.get(str(defn.get("_slug") or "").lower())
    if not sets or _is_turned(defn):
        return res
    for ts in sets:
        res = _dctr_one(defn, ts, res)
    return res


def build_sql(defn, from_date, to_date, anchor_sql=None, saved_conds=None):
    """Return (sql, keys, cols) for one run of this definition - see ATTRIBUTE LIFT and REPORT TREND."""
    return _dctr_wrap(defn, _build_sql_lift(defn, from_date, to_date, anchor_sql, saved_conds))


def _build_sql_lift(defn, from_date, to_date, anchor_sql=None, saved_conds=None):
    full = _build_sql_core(defn, from_date, to_date, anchor_sql, saved_conds)
    lift = _lift_plan(defn, anchor_sql)
    if not lift:
        return full
    full_sql, keys, cols = full
    lifted = set(lift)
    slim = {**defn, "group_by": [c for c in defn["group_by"] if c not in lifted]}
    try:
        in_sql, in_keys, in_cols = _build_sql_core(slim, from_date, to_date, anchor_sql, saved_conds)
    except HTTPException:
        return full
    # Same columns, and the same ones blanked: a block that decides from the grouping whether it
    # can fill (plan, PO, month plan ...) must decide the same way, or the values would differ.
    # `cols` is the whole output in order - the grouped columns first, then the measures.
    if ([c for c in cols if c not in lifted] != list(in_cols)
            or set(_NULL_COL_RE.findall(in_sql)) != set(_NULL_COL_RE.findall(full_sql))
            or [k for k in keys if k not in lifted] != list(in_keys)):
        logger.info("attr lift skipped: blanks or columns differ")
        return full
    sel = [f"{_dim_expr(c)} AS {c}" if c in lifted else f'f."{c}"' for c in cols]
    joins = _joins({"group_by": lift, "filters": {}})
    return (f"SELECT {', '.join(sel)} FROM ({in_sql}) f{joins}", keys, cols)


def _stack_parts(parts, keys):
    """The FULL OUTER JOIN of `parts` on `keys`, written as UNION ALL + GROUP BY keys - the same rows.

    Every block holds one row per key, so each measure has at most one value per key and MAX returns
    it; GROUP BY puts NULL keys together exactly as EQUAL_NULL does. What changes is that a filter on
    a key (WHERE GEN_ART_NUMBER = ...) reaches the source tables: it cannot pass the COALESCE of an
    outer join, so one article cost the whole report - 236 s against 20 s (16-Dec-2026)."""
    ks = ", ".join(keys)
    every = [c for _a, _s, cs in parts for c in cs]
    arms = [f"SELECT {ks}, " + ", ".join(f'"{c}"' if c in cs else f'NULL AS "{c}"' for c in every) + f" FROM ({s})"
            for _a, s, cs in parts]
    return (parts[0][0], f"SELECT {ks}, " + ", ".join(f'MAX("{c}") AS "{c}"' for c in every)
            + f" FROM ({' UNION ALL '.join(arms)}) GROUP BY {ks}", every)


_MOVE_RE = re.compile(r"FROM V2RETAIL\.SILVER\.VW_MATDOC_MOVEMENT m (JOIN .*?m\.BUDAT_D BETWEEN (.+?) AND (.+?) GROUP BY)")


def prune_moves(sql):
    """Read the goods movements of the report's own dates only. BUDAT is clustered, but the view offers it
    only converted to a date, which cannot skip partitions. Same rows: BUDAT is always YYYYMMDD text."""
    def one(m):
        lo, hi = (f"TO_CHAR({x}, 'YYYYMMDD')" for x in (m[2], m[3]))
        return ("FROM (SELECT MATNR, WERKS, BWART, CASE WHEN SHKZG='S' THEN 'RECEIPT' WHEN SHKZG='H' THEN 'ISSUE' END MOVE_DIR, "
                "TRY_TO_DATE(LEFT(REPLACE(BUDAT,'-',''),8),'YYYYMMDD') BUDAT_D FROM V2RETAIL.BRONZE.MATDOC "
                f"WHERE BUDAT BETWEEN {lo} AND {hi}) m {m[1]}")
    return _MOVE_RE.sub(one, sql)


def _build_sql_core(defn, from_date, to_date, anchor_sql=None, saved_conds=None):
    """Return (sql, keys, cols) for one run of this definition.

    VIEW MODE (`anchor_sql` given, and it must be a base.SqlExpr): every anchor and window bound
    becomes a SQL EXPRESSION instead of a literal date, so the query re-resolves its own dates every
    time it is read. That is what makes a report publishable as a view - a view takes no parameters,
    and a literal date baked in would freeze it on the day it was created.

    Only the date arithmetic branches. The dimension handling, the sale and stock assembly and the
    outer join below are shared, because a second copy of them is how the view and the grid would
    quietly stop agreeing.

    In view mode DT is dropped from the grouping: there is exactly one anchor, so a per-day column
    would be one value repeated. from_date / to_date are then ignored.
    """
    view_mode = anchor_sql is not None
    if view_mode:
        # A published view is a CONTRACT: something downstream SELECTs its columns by name, and
        # flipping a saved report to vertical must not silently reshape it under them. So the view
        # is always the wide shape, whatever the report is set to display as.
        defn = {**defn, "group_by": [c for c in defn["group_by"] if c != "DT"],
                "layout": "horizontal"}
        d0 = d1 = None
    else:
        a, b = base._range(from_date, to_date)
        d0, d1 = datetime.fromisoformat(a).date(), datetime.fromisoformat(b).date()

    by_day = (not view_mode) and "DT" in defn["group_by"]
    if by_day:
        span = (d1 - d0).days + 1
        if span > base.MAX_ANCHOR_DAYS:
            raise HTTPException(400, f"{span} days requested. Grouping by DATE gives each day its "
                                     f"own window set, so the range is capped at "
                                     f"{base.MAX_ANCHOR_DAYS} days - drop DATE from the grouping, "
                                     f"or narrow the dates.")
        anchors = [(d0 + timedelta(days=i)).isoformat() for i in range(span)]
    elif view_mode:
        anchors = [anchor_sql]
    else:
        anchors = [b]          # one row per group, as at the To date

    wins_by_anchor = {}
    for anc in anchors:
        if view_mode:
            w = base._window_exprs(anc)
            # RANGE is the caller's own From/To, and a view has no caller - so it collapses to the
            # anchor day, which is what the grid shows when From = To = the anchor.
            w["RANGE"] = (anc, anc)
        else:
            w = base._window_ranges(anc)
            w["RANGE"] = (d0, d1)
        wins_by_anchor[anc] = w

    if view_mode:
        # min()/max() over SQL text would compare strings, not dates. LEAST/GREATEST make Snowflake
        # do the comparison at read time, which is the only place the dates exist.
        bounds = [str(v) for w in wins_by_anchor.values() for pair in w.values() for v in pair]
        scan_lo = base.SqlExpr("LEAST(" + ", ".join(bounds) + ")")
        scan_hi = base.SqlExpr("GREATEST(" + ", ".join(bounds) + ")")
    else:
        scan_lo = min(v[0] for w in wins_by_anchor.values() for v in w.values())
        scan_hi = max(v[1] for w in wins_by_anchor.values() for v in w.values())

    dims = [c for c in defn["group_by"] if c != "DT"]
    dim_sel = ", ".join(f"{_dim_expr(c)} AS {c}" for c in dims)
    dim_csv = ", ".join(dims)
    # GROUP BY the QUALIFIED expressions, not the output aliases. ST_CD exists on the fact, on the
    # store master and on the stock pick, so a bare "GROUP BY ST_CD" is ambiguous the moment a
    # store attribute is used - it compiled fine for product-only reports and failed for store ones.
    dim_grp = ", ".join(_dim_expr(c) for c in dims)
    joins, conds = _joins(defn), _filter_sql(defn)
    # C-ART condition at VARIANT level (see _cart_var_filter): only the sale, stock and Day Ref
    # facts get it - each row there is one store x variant. cjoins / cconds = joins / conds + it.
    _cvj, _cvc = _cart_var_filter(defn, dims)
    cjoins, cconds = joins + _cvj, conds + _cvc

    # ---- daily group totals -----------------------------------------------------------------
    daily_where = [f"f.DT BETWEEN {base._dt(scan_lo)} AND {base._dt(scan_hi)}"] + cconds
    daily = (f"SELECT {dim_sel + ', ' if dims else ''}f.DT, "
             f"SUM(f.SALE_V) SV, SUM(f.SALE_Q) SQ, SUM(f.GM_V) GM, SUM(f.DISCOUNT_V) DV "
             f"FROM {base.SALE_TBL} f{cjoins} "
             f"WHERE {' AND '.join(daily_where)} "
             f"GROUP BY {dim_grp + ', ' if dims else ''}f.DT")

    # ---- windows over those daily totals -----------------------------------------------------
    branches = []
    for anc in anchors:
        sel = []
        for w in defn["windows"]:
            lo, hi = wins_by_anchor[anc][w]
            inw = f"DT BETWEEN {base._dt(lo)} AND {base._dt(hi)}"
            for meas in defn["measures"]:
                alias = f"S_{w}__{meas}"
                if meas.startswith("AVG_"):
                    col = _SRC[meas[4:]]
                    sel.append(f'ROUND(AVG(CASE WHEN {inw} AND {col} > 0 THEN {col} END),4) '
                               f'AS "{alias}"')
                elif meas == "SAL_DAYS":
                    sel.append(f'COUNT(CASE WHEN {inw} AND SQ > 0 THEN 1 END) AS "{alias}"')
                elif meas == "GM_DAYS":
                    sel.append(f'COUNT(CASE WHEN {inw} AND GM > 0 THEN 1 END) AS "{alias}"')
                elif meas == "DATA_DAYS":
                    sel.append(f'COUNT(CASE WHEN {inw} THEN 1 END) AS "{alias}"')
                else:
                    sel.append(f'ROUND(SUM(CASE WHEN {inw} THEN {_SRC[meas]} END),4) '
                               f'AS "{alias}"')
        head = (f"{base._dt(anc)} AS DT, " if by_day else "") + (dim_csv + ", " if dims else "")
        branches.append(f"SELECT {head}{', '.join(sel)} FROM daily"
                        + (f" GROUP BY {dim_csv}" if dims else ""))
    sale = " UNION ALL ".join(branches)

    keys = (["DT"] if by_day else []) + dims
    cols = _cols_for(defn)
    sale_cols = [c for c in cols if c.startswith("S_")]
    stock_cols = [c for c in cols if c.startswith("K_")]
    ref_cols = [c for c in cols if c.startswith("R_") and "__" in c]
    plan_cols = [c for c in cols if c.startswith("P_") and "__" in c]
    grc_cols = [c for c in cols if c.startswith("G_") and "__" in c]
    po_cols = [c for c in cols if c.startswith("O_") and "__" in c]
    live_cols = [c for c in cols if c.startswith("L_") and "__" in c]

    # ---- Day Ref: SP_AKS_DAY_REF_LOAD's logic, stopped one step short of its final collapse ----
    #
    # Same two-step shape as the sale block - aggregate to (dimensions, CAL_DATE) first, then apply
    # the windows to those daily group totals - and for the same reason: AVG_STK has to be summed
    # ACROSS the group and averaged ACROSS the days, in that order, or it becomes an average of
    # averages.
    #
    # The article-grain rows are shaped to look exactly like the sale fact, aliased `f`, so
    # _dim_expr, _joins and _filter_sql apply to them VERBATIM. That is the point of the shape:
    # a dimension resolves identically on both sides of the row, and there is no second copy of
    # the dimension logic to drift.
    ref_daily = ref_block = None
    ref_pre = []
    if ref_cols:
        r_measures = defn["ref_measures"]
        # THE CONTRIBUTION NEEDS THE WHOLE MONTH. It is a day's LYSP value as a share of its own
        # calendar month, so the scan has to reach the month's edges even when the window does not
        # - a 3-day window would otherwise divide by those 3 days and read ~10x too big. Only
        # widened when the measure is actually asked for; it is a wider read than any window.
        r_bounds = [v for w in wins_by_anchor.values() for pair in w.values() for v in pair]
        if "LYSP_DAY_CONTRI" in r_measures:
            for anc in anchors:
                r_bounds += list(_anchor_month(anc, view_mode))
        if view_mode:
            r_lo = base.SqlExpr("LEAST(" + ", ".join(str(v) for v in r_bounds) + ")")
            r_hi = base.SqlExpr("GREATEST(" + ", ".join(str(v) for v in r_bounds) + ")")
        else:
            r_lo, r_hi = min(r_bounds), max(r_bounds)
        d_lo, d_hi = base._dt(r_lo), base._dt(r_hi)

        # WHAT THE PICKED MEASURES ACTUALLY NEED. Everything below is built from this and nothing
        # else - the block used to emit all three run types and both source branches no matter
        # what was ticked, so a report wanting two LYSP stock columns still scanned VBRP for a
        # sale it never showed and walked the spine three times over.
        #
        # Measured 12-Sep-2026 on rdc-var-article-rpt (ref_measures = LYSP_AVG_STK_Q +
        # LYSP_AVG_STK_V, nothing else): the profile pushed 1.52 BILLION rows through the joins
        # and aggregates to return 34,440 rows, with 27% of the runtime in the ref_daily
        # aggregate computing fifteen measures in order to use two.
        #
        # LYSP_DAY_CONTRI is DERIVED, not stored: the window branch divides two LYSP_SALE_V sums,
        # so asking for it pulls in the LYSP sale that nothing else may have asked for.
        r_need = {m for m in r_measures if m in base.REF_MEASURES}
        if "LYSP_DAY_CONTRI" in r_measures:
            r_need.add("LYSP_SALE_V")
        r_kinds = {m.split("_", 1)[0] for m in r_need}
        r_fams = {m.split("_", 1)[1] for m in r_need}
        need_sale = bool(r_fams & {"SALE_Q", "SALE_V", "GM_VAL"})
        need_stk = bool(r_fams & {"AVG_STK_Q", "AVG_STK_V"})

        # The calendar spine, exploded to one row per (store, report day, WHICH year it reads).
        # The proc picks a single SRC_DATE per run because it is invoked once per run type; here
        # every run type WANTED is a row and the branch becomes a conditional sum. An equi-join on
        # SRC_DATE either way. Only the wanted kinds: an unasked-for kind is a third of the spine
        # and, for LYSM, a whole extra year of dates for ref_days to drag out of the sources.
        kinds = " UNION ALL ".join(
            f"SELECT ST_CD, CAL_DATE, {col} AS SRC_DATE, {base._q(k)} AS KIND FROM {REF_CAL_TBL} "
            f"WHERE CAL_DATE BETWEEN {d_lo} AND {d_hi}"
            + ("" if k == "ACT" else f" AND {col} IS NOT NULL")
            for k, col in REF_KINDS.items() if k in r_kinds)
        ref_pre.append(f"ref_cal AS ({kinds})")
        # One scan of VBRP and one of the stock snapshot, restricted to THE DATES THE SPINE ASKS
        # FOR - the set, not its MIN..MAX envelope.
        #
        # THE ENVELOPE WAS THE WHOLE COST OF THIS REPORT. The spine's dates arrive in TIGHT
        # CLUSTERS with a year-long hole in the middle: a month-end report wants ~62 ACT days this
        # year and ~62 LYSP/LYSM days last year, so MIN..MAX spans 426 days of which 302 are
        # wanted by nothing. Measured 12-Sep-2026 on the rdc-var-article-rpt view: 124 distinct
        # SRC_DATEs inside a 426-day envelope, and ET_STOCK_DATA is clustered on STOCK_DATE at
        # depth 1.09 - so the envelope assigned 1242/1242 partitions / 26.0 GB where a 13-date
        # probe assigns 63 / 1.4 GB. The whole view was reading 46.4 GB on an X-Small.
        #
        # Snowflake plans this as a SemiJoin and pushes a JoinFilter onto the ET_STOCK_DATA and
        # VBRP table scans, so the pruning is real - but it happens at RUNTIME, so EXPLAIN still
        # prints the full partition count. Read the query profile, not the plan.
        #
        # Equivalent by construction: ref_fact inner-joins both sources back to ref_cal on
        # `d = c.SRC_DATE`, so a row on any other date was always discarded one step later. This
        # replaces the span CTE, and with it three more scans of the LYSP master that existed only
        # to compute the envelope.
        ref_pre.append("ref_days AS (SELECT DISTINCT SRC_DATE FROM ref_cal)")
        # The article bridge, identical to the day-wise sale loader's _prod_d (db-scripts/298) so
        # the two vocabularies are the same one.
        ref_pre.append(f"""ref_prod AS (
            SELECT mat_key, ARTICLE_NUMBER, GEN_ART_NUMBER, GEN_ART_DESC, COLOR, SIZE_1, MAJ_CAT, SEG
              FROM (SELECT LTRIM(MATNR,'0') mat_key, TO_NUMBER(ARTICLE_NUMBER) ARTICLE_NUMBER,
                           TO_NUMBER(GEN_ART_NUMBER) GEN_ART_NUMBER, GEN_ART_DESC,
                           NVL(NULLIF(TRIM(COLOR),''),'NA') COLOR,
                           NVL(NULLIF(TRIM(SIZE_1),''),'NA') SIZE_1, MAJ_CAT, SEG,
                           ROW_NUMBER() OVER (PARTITION BY LTRIM(MATNR,'0')
                                              ORDER BY MODIFY_DATE DESC NULLS LAST) rn
                      FROM {REF_DIM_PROD}
                     WHERE MATNR IS NOT NULL AND TRIM(NVL(MAJ_CAT,'')) <> ''
                       AND ARTICLE_NUMBER IS NOT NULL AND GEN_ART_NUMBER IS NOT NULL)
             WHERE rn = 1)""")
        # The report's ST_CD scope, pushed INTO both source scans. The outer WHERE applies it
        # anyway, so this changes no result - only how much of VBRP and the stock snapshot is read
        # before it is thrown away. A one-store report was reading the whole estate.
        _sv = [str(x) for x in (defn["filters"].get("ST_CD") or []) if str(x).strip()]
        st_v = (" AND v.WERKS IN (" + ", ".join(base._q(x) for x in _sv) + ")") if _sv else ""
        st_s = (" AND s.WERKS IN (" + ", ".join(base._q(x) for x in _sv) + ")") if _sv else ""
        if need_sale:
          ref_pre.append(f"""ref_sale AS (
            SELECT v.WERKS st, {REF_VBRP_DATE} d, LTRIM(v.MATNR,'0') mk,
                   SUM(CASE WHEN NVL(v.SHKZG,'') = 'X'
                            THEN -TRY_TO_DOUBLE(TO_VARCHAR(v.FKIMG))
                            ELSE  TRY_TO_DOUBLE(TO_VARCHAR(v.FKIMG)) END) q,
                   SUM(TRY_TO_DOUBLE(TO_VARCHAR(v.NETWR))) val,
                   SUM(TRY_TO_DOUBLE(TO_VARCHAR(v.NETWR))
                     - TRY_TO_DOUBLE(TO_VARCHAR(v.WAVWR))) gm
              FROM {REF_VBRP} v
             WHERE v.FKART_ANA = 'FP'
               AND {REF_VBRP_DATE} IN (SELECT SRC_DATE FROM ref_days){st_v}
             GROUP BY 1, 2, 3)""")
        # Exact date, no carry-forward: the proc's P_LOCF_MAX_DAYS default of 0. A day the snapshot
        # does not hold produces no row rather than a repeated one.
        lg = ", ".join(base._q(t) for t in REF_STOCK_LGORT)
        if need_stk:
          ref_pre.append(f"""ref_stk AS (
            SELECT s.WERKS st, s.STOCK_DATE::DATE d, LTRIM(s.MATNR,'0') mk,
                   SUM(s.LABST) q, SUM(s.LABST_DMBTR) val
              FROM {REF_STOCK_TBL} s
             WHERE s.LGORT IN ({lg})
               AND s.STOCK_DATE::DATE IN (SELECT SRC_DATE FROM ref_days){st_s}
             GROUP BY 1, 2, 3)""")
        # Sale and stock rows in ONE fact-shaped stream, so the whole thing aggregates in a single
        # pass and every dimension is resolved once - but only the branches a picked measure reads.
        # A branch is not a column that goes unselected: it is a full scan of VBRP or of
        # ET_STOCK_DATA, joined to the spine and to the product bridge, and unioned into the row
        # count that every operator above it then carries.
        rf = []
        if need_sale:
            rf.append("""
            SELECT c.CAL_DATE DT, c.KIND, c.ST_CD, p.ARTICLE_NUMBER, p.GEN_ART_NUMBER,
                   p.GEN_ART_DESC, p.COLOR, p.SIZE_1, p.MAJ_CAT, p.SEG,
                   a.q SQ, a.val SV, a.gm SG, 0 KQ, 0 KV
              FROM ref_cal c
              JOIN ref_sale a ON a.st = c.ST_CD AND a.d = c.SRC_DATE
              JOIN ref_prod p ON p.mat_key = a.mk""")
        if need_stk:
            # ACT stock alone is restricted to an active store, which is the proc's own asymmetry
            # (its LY stock branches skip that check). With no ACT on the spine that test is
            # vacuously true for every row, so the correlated EXISTS is dropped rather than run
            # against each of them.
            plant = (f"""
             WHERE c.KIND <> 'ACT'
                OR EXISTS (SELECT 1 FROM {REF_PLANT_TBL} d
                            WHERE TRIM(d.ST_CD) = TRIM(c.ST_CD)
                              AND TRIM(d.ST_TYP) = 'STORE'
                              AND TRIM(d.ST_STAT) IN ('ACT', 'UPC'))""" if "ACT" in r_kinds else "")
            rf.append(f"""
            SELECT c.CAL_DATE DT, c.KIND, c.ST_CD, p.ARTICLE_NUMBER, p.GEN_ART_NUMBER,
                   p.GEN_ART_DESC, p.COLOR, p.SIZE_1, p.MAJ_CAT, p.SEG,
                   0 SQ, 0 SV, 0 SG, k.q KQ, k.val KV
              FROM ref_cal c
              JOIN ref_stk k ON k.st = c.ST_CD AND k.d = c.SRC_DATE
              JOIN ref_prod p ON p.mat_key = k.mk{plant}""")
        ref_pre.append("ref_fact AS (" + " UNION ALL ".join(rf) + ")")

        _RSRC = {"SALE_Q": "SQ", "SALE_V": "SV", "GM_VAL": "SG",
                 "AVG_STK_Q": "KQ", "AVG_STK_V": "KV"}
        rsel = []
        for m in base.REF_MEASURES:                       # ACT_SALE_Q ... LYSM_AVG_STK_V
            if m not in r_need:                           # r_need already carries the CONTRI's
                continue                                  # LYSP_SALE_V, which nothing selects
            kind, meas = m.split("_", 1)
            rsel.append(f"SUM(IFF(f.KIND = {base._q(kind)}, f.{_RSRC[meas]}, 0)) AS {m}")
        ref_daily = (f"SELECT {dim_sel + ', ' if dims else ''}f.DT, {', '.join(rsel)} "
                     f"FROM ref_fact f{cjoins} "
                     + ((" WHERE " + " AND ".join(cconds)) if cconds else "")
                     + f" GROUP BY {dim_grp + ', ' if dims else ''}f.DT")

        rbranches = []
        for anc in anchors:
            m_lo, m_hi = _anchor_month(anc, view_mode)
            sel = []
            for w in defn["windows"]:
                lo, hi = wins_by_anchor[anc][w]
                inw = f"DT BETWEEN {base._dt(lo)} AND {base._dt(hi)}"
                for m in r_measures:
                    alias = f"R_{w}__{m}"
                    if m == "LYSP_DAY_CONTRI":
                        # Recomputed at the GROUP's grain, not averaged from the source rows: the
                        # window's LYSP value over the month's, both for this group. A share of a
                        # share has no meaning, so the only correct move is to divide the two
                        # totals the group actually has.
                        inm = f"DT BETWEEN {base._dt(m_lo)} AND {base._dt(m_hi)}"
                        sel.append(
                            f'ROUND(SUM(CASE WHEN {inw} THEN GREATEST(LYSP_SALE_V, 0) END) '
                            f'/ NULLIF(SUM(CASE WHEN {inm} THEN GREATEST(LYSP_SALE_V, 0) END), 0)'
                            f', 6) AS "{alias}"')
                    elif m in _REF_AVG:
                        # ZEROS COUNT HERE, unlike the sale block's AVG_ measures. That rule
                        # ("average over the days that sold") answers what a typical SELLING day
                        # looked like, and a zero-sale day is not one. A stock position is the
                        # opposite: a category that held stock for 10 days of a month and nothing
                        # for the other 20 really did average low, and skipping the empty days
                        # would report it as though it were stocked all month. Days with no ROW at
                        # all are still excluded - that is "not reported", not "zero".
                        sel.append(f'ROUND(AVG(CASE WHEN {inw} THEN {m} END),4) AS "{alias}"')
                    else:
                        sel.append(f'ROUND(SUM(CASE WHEN {inw} THEN {m} END),4) AS "{alias}"')
            head = (f"{base._dt(anc)} AS DT, " if by_day else "") + (dim_csv + ", " if dims else "")
            rbranches.append(f"SELECT {head}{', '.join(sel)} FROM ref_daily"
                             + (f" GROUP BY {dim_csv}" if dims else ""))
        ref_block = " UNION ALL ".join(rbranches)

    # ---- stock: the position on each anchor day, then summed to the grain --------------------
    # The pick stays per (store, tag) even when the report does not group by store: a position
    # belongs to the day that store reported it, and only after picking is it safe to add up.
    stock = None
    if stock_cols:
        # The UNDERLYING KPIs, deduped: a split is a slice of a tag that is already in the fact,
        # and there is no KPI row stamped '0099_DC' for the pick to find. A RULE tag has no name
        # list at all and narrows by a prefix test instead - scan_filter returns whichever each
        # tag needs, ORed, so the pick reads exactly the rows the CASEs below can use.
        pick = base._stock_pick(anchors, where=base.scan_filter(defn["stock_tags"], "KPI"))
        # A PLANT-TYPE SPLIT NARROWS THE CASE, it does not add a scan. '0099_DC' reads the same
        # KPI as '0099' and simply also tests the row's plant type, so picking both costs one extra
        # conditional aggregate over rows already being read.
        #
        # UNLIKE the variant grid, this cannot be an outer re-projection: there the row IS a store,
        # so the split was the plain column passed through an IFF. Here the grain is whatever the
        # report groups by - group on MAJ_CAT alone and STORE / DC / HUB become three real columns
        # on one row, which is the reading that makes the split worth having.
        st_sel = []
        for t in defn["stock_tags"]:
            for m in STOCK_MEASURES:
                # base.tag_measure_sql, the same call the variant grid makes, so the two engines
                # cannot drift about what a tag's column IS - the conditional SUM written here
                # before, for a pick tag too (a KPI pattern, see base.PICK_TAGS).
                st_sel.append(
                    f'{base.tag_measure_sql(t, m, "f.KPI", defn.get("store_only_stock"), multi_store=True, dc_only=defn.get("dc_only_stock"), v2r_plants=defn.get("v2r_plants"), tag_plants=defn.get("tag_plants"), family_plants=defn.get("family_plants"))}'
                    f' AS "K_{t}__{m}"')
        # V2R per RDC - one plant each, with the report's own V2R pick deliberately not applied
        # (see _v2r_split_tags). A plant pick tests the fact's own ST_CD, so no `pt` is needed.
        for t, plants in _v2r_split_tags(defn):
            for pl in plants:
                for m in STOCK_MEASURES:
                    st_sel.append(
                        f'{base.tag_measure_sql(t, m, "f.KPI", False, multi_store=True, dc_only=False, v2r_plants=None, tag_plants={t: [pl]}, family_plants=None)}'
                        f' AS "K_{t}_{pl}__{m}"')
        st_cond = (" AND " + " AND ".join(cconds)) if cconds else ""
        stock = (f"SELECT p.ANCHOR_DT AS DT{', ' + dim_sel if dims else ''}, {', '.join(st_sel)} "
                 f"FROM {base.STOCK_TBL} f{cjoins} "
                 f"JOIN {pick} p ON p.ST_CD = f.ST_CD AND p.KPI = f.KPI AND p.DT = f.DT{st_cond} "
                 f"GROUP BY p.ANCHOR_DT{', ' + dim_grp if dims else ''}")

    # ---- sale plan: the Day Wise Plan's days, summed over the same windows ------------------
    #
    # Shaped exactly like the sale block - aggregate to (dimensions, CAL_DATE) first, then window
    # those daily totals - so the two are comparable cell for cell: P_TD__SALE_PLAN_V is the plan
    # for precisely the days S_TD__SALE_V actually sold in.
    plan_block, plan_null = None, []
    if plan_cols:
        # The plan cannot see below its own grain, and it must not GUESS. A dimension or a filter
        # it cannot resolve means the honest answer is nothing, not the category's whole plan
        # stamped onto each of its articles.
        dim_conds = defn.get("dim_filters") or []
        unresolved = ([c for c in dims if c not in PLAN_DIMS]
                      + [c for c in defn["filters"] if c not in PLAN_DIMS]
                      # A dimension CONDITION scopes the report exactly as a filter does, so one
                      # the plan cannot resolve has to blank the plan for the same reason: the
                      # plan would otherwise be the UNFILTERED plan sitting beside filtered sale.
                      + [f["col"] for f in dim_conds if f["col"] not in PLAN_DIMS])
        if unresolved:
            plan_null = [f'CAST(NULL AS FLOAT) AS "{c}"' for c in plan_cols]
        else:
            p_sel = ", ".join(f"{_plan_dim_expr(c)} AS {c}" for c in dims)
            p_grp = ", ".join(_plan_dim_expr(c) for c in dims)
            p_used = set(dims) | set(defn["filters"]) | {f["col"] for f in dim_conds}
            p_where = [f"f.SESSION_ID = {PLAN_SESSION_SQL}",
                       f"f.CAL_DATE BETWEEN {base._dt(scan_lo)} AND {base._dt(scan_hi)}"]
            for k, vals in defn["filters"].items():
                if not vals:
                    p_where.append("FALSE")
                else:
                    lits = ", ".join(base._q(str(v).strip().upper()) for v in vals)
                    p_where.append(
                        f"UPPER(TRIM(TO_VARCHAR({_plan_dim_expr(k)}))) IN ({lits})")
            # The same conditions against the PLAN's own columns. Every one of them resolves -
            # anything that did not is in `unresolved` above and blanked the block already.
            p_where += _dim_where(dim_conds, _plan_dim_expr, PLAN_DIMS)
            # One aggregate per picked measure, ALIASED AS THE MEASURE - so the window layer
            # below names the alias it wants instead of deciding by a _Q / _V suffix, which broke
            # the moment two measures shared a suffix.
            p_meas = []
            for m in defn["plan_measures"]:
                if m in PLAN_DAY_SRC:
                    p_meas.append(f"SUM(COALESCE(f.{PLAN_DAY_SRC[m]},0)) AS {m}")
                else:
                    p_meas.append(f"SUM(COALESCE(mp.{PLAN_MONTH_SRC[m]},0) "
                                  f"* COALESCE(f.FINAL_DAY_CONTRI,0)) AS {m}")
            p_from = f"{PLAN_TBL} f{_plan_joins(p_used)}"
            # The month plan is joined ONLY when something actually needs it, so a report that
            # picks the day-native pair alone builds the exact query it built before.
            m_cols = sorted({PLAN_MONTH_SRC[m] for m in defn["plan_measures"]
                             if m in PLAN_MONTH_SRC})
            if m_cols:
                on = " AND ".join(f"mp.{k} = f.{k}" for k in PLAN_KEY)
                # LEFT, so a day-wise key with no month row keeps its day and reads 0 rather than
                # vanishing and quietly shrinking the window's other columns.
                #
                # The month plan is narrowed to its session and to the columns actually picked
                # BEFORE the join rather than in the ON clause - the session is a scalar subquery
                # and belongs in a WHERE, and a derived table that projects seven keys plus what
                # was asked for is a far smaller build side than all ninety-eight columns.
                p_from += (f" LEFT JOIN (SELECT {', '.join(PLAN_KEY + m_cols)} "
                           f"FROM {PLAN_MONTH_TBL} "
                           f"WHERE SESSION_ID = {PLAN_SESSION_SQL}) mp ON {on}")
            plan_daily = (f"SELECT {p_sel + ', ' if dims else ''}f.CAL_DATE DT, "
                          + ", ".join(p_meas)
                          + f" FROM {p_from} "
                          f"WHERE {' AND '.join(p_where)} "
                          f"GROUP BY {p_grp + ', ' if dims else ''}f.CAL_DATE")
            pbranches = []
            for anc in anchors:
                sel = []
                for w in defn["windows"]:
                    lo, hi = wins_by_anchor[anc][w]
                    inw = f"DT BETWEEN {base._dt(lo)} AND {base._dt(hi)}"
                    for m in defn["plan_measures"]:
                        sel.append(f'ROUND(SUM(CASE WHEN {inw} THEN {m} END),4) '
                                   f'AS "P_{w}__{m}"')
                head = ((f"{base._dt(anc)} AS DT, " if by_day else "")
                        + (dim_csv + ", " if dims else ""))
                pbranches.append(f"SELECT {head}{', '.join(sel)} FROM plan_daily"
                                 + (f" GROUP BY {dim_csv}" if dims else ""))
            plan_block = " UNION ALL ".join(pbranches)

    # ---- month plan: the Plan Live 360 snapshot, read at the months the report picks ----------
    #
    # NOT windowed, and that is the whole point of the block. The Space, Transfer In and Purchase
    # plans exist once per month and have no day curve to spread along, so each column is one
    # measure of one MONTH - resolved per anchor, exactly as a window is, which is what keeps a
    # report grouped by DATE honest and what lets a published view re-resolve its own months.
    #
    # TWO HALVES, TWO GRAINS. The store snapshot carries Sale, Space and Transfer In at
    # ST_CD x MAJ_CAT; the RDC snapshot carries the Purchase plan at RDC_CD x MAJ_CAT and has no
    # store in it at all. They are built independently and each blanks on its own rule, so a report
    # grouped by store gets its transfer-in columns and honest blanks where purchase would be.
    month_toks = defn.get("plan_months") or []
    month_meas = defn.get("month_measures") or []
    mplan_ctes, mplan_parts, mplan_null = [], [], []

    def _month_half(tbl, own, ok_dims, meas, cte, join_store):
        """One half of the Month Plan block: (cte_sql, branch_sql, cols, null_sel).

        `own` is the columns this snapshot carries itself, `ok_dims` everything it can resolve.
        Exactly one of branch_sql and null_sel is ever non-empty - the half either builds or blanks.

        The shape is the Sale Plan block's, deliberately: aggregate to (dimensions, MONTH_ID) once,
        then pick each picked month out of that with a CASE - so N months cost one scan, not N.
        """
        cols_h = [f"M_{t}__{m}" for t in month_toks for m in meas]
        if not meas:
            return None, None, [], []
        # The snapshot cannot see below its own grain and must not GUESS. A dimension, a filter or
        # a condition it cannot resolve blanks this half - the alternative is the UNFILTERED plan
        # sitting beside filtered sale, or one category's plan repeated against each of its
        # articles, and both read as fact.
        dconds = defn.get("dim_filters") or []
        unresolved = ([c for c in dims if c not in ok_dims]
                      + [c for c in defn["filters"] if c not in ok_dims]
                      + [f["col"] for f in dconds if f["col"] not in ok_dims])
        if unresolved:
            return None, None, cols_h, [f'CAST(NULL AS FLOAT) AS "{c}"' for c in cols_h]

        def expr(c):
            return _mplan_dim_expr(c, own)

        h_sel = ", ".join(f"{expr(c)} AS {c}" for c in dims)
        h_grp = ", ".join(expr(c) for c in dims)
        # EVERY month this run can ask for, deduped by its SQL text. In view mode these are
        # expressions rather than numbers, so the IN list is what narrows a 3.7M-row snapshot to
        # the two or three months the report is actually about - and it re-narrows itself on every
        # read of the published view.
        ids, seen_id = [], set()
        for anc in anchors:
            for t in month_toks:
                mid = str(_month_id_expr(anc, t, view_mode))
                if mid not in seen_id:
                    seen_id.add(mid)
                    ids.append(mid)
        h_where = [f"f.MONTH_ID IN ({', '.join(ids)})"]
        for k, vals in defn["filters"].items():
            if not vals:
                h_where.append("FALSE")
            else:
                lits = ", ".join(base._q(str(v).strip().upper()) for v in vals)
                h_where.append(f"UPPER(TRIM(TO_VARCHAR({expr(k)}))) IN ({lits})")
        h_where += _dim_where(dconds, expr, ok_dims)
        # SUM across the dimension, AVG for the one measure that is a rate - see MPLAN_AVG. No
        # COALESCE anywhere: db-scripts/355 keeps "this plan has no row here" as NULL rather than
        # 0 on purpose, and turning it into a zero here would undo that one layer further on.
        h_agg = ", ".join(f"{'AVG' if m in MPLAN_AVG else 'SUM'}(f.{m}) AS {m}" for m in meas)
        joins_h = _plan_joins(set(dims) | set(defn["filters"])
                              | {f["col"] for f in dconds}) if join_store else ""
        cte_sql = (f"SELECT {h_sel + ', ' if dims else ''}f.MONTH_ID MID, {h_agg} "
                   f"FROM {tbl} f{joins_h} "
                   f"WHERE {' AND '.join(h_where)} "
                   f"GROUP BY {h_grp + ', ' if dims else ''}f.MONTH_ID")
        brs = []
        for anc in anchors:
            sel_a = []
            for t in month_toks:
                mid = _month_id_expr(anc, t, view_mode)
                for m in meas:
                    # One row per month per group reaches this, so the outer aggregate is only
                    # picking it out - SUM and AVG both return that single row's value, and both
                    # return NULL when the month has no row at all.
                    fn = "AVG" if m in MPLAN_AVG else "SUM"
                    sel_a.append(f'ROUND({fn}(CASE WHEN MID = {mid} THEN {m} END),4) '
                                 f'AS "M_{t}__{m}"')
            head = ((f"{base._dt(anc)} AS DT, " if by_day else "")
                    + (dim_csv + ", " if dims else ""))
            brs.append(f"SELECT {head}{', '.join(sel_a)} FROM {cte}"
                       + (f" GROUP BY {dim_csv}" if dims else ""))
        return cte_sql, " UNION ALL ".join(brs), cols_h, []

    if month_toks and month_meas:
        for tbl, own, ok, ms, cte, alias, jn in (
                (MPLAN_TBL, MPLAN_OWN_DIMS, MPLAN_DIMS,
                 [m for m in month_meas if m in MPLAN_STORE_MEASURES], "mplan_store", "m", True),
                (MPLAN_RDC_TBL, MPLAN_RDC_OWN_DIMS, MPLAN_RDC_DIMS,
                 [m for m in month_meas if m in MPLAN_RDC_MEASURES], "mplan_rdc", "n", False)):
            cte_sql, branch, cols_h, nulls = _month_half(tbl, own, ok, ms, cte, jn)
            if branch:
                mplan_ctes.append(f"{cte} AS ({cte_sql})")
                mplan_parts.append((alias, branch, cols_h))
            mplan_null += nulls

    # ---- GRC: the goods-receipt ledger, windowed exactly like sale ----------------------------
    #
    # Same two-step shape as the sale block - aggregate to (dimensions, DT) first, then apply the
    # windows to those daily group totals - so G_MTD__GRC_V is the receipt for precisely the days
    # S_MTD__SALE_V sold in, and GRC_DAYS counts days rather than multiplying one by the number of
    # articles in a category.
    #
    # The inner SELECT shapes a GRC row to look like a sale-fact row and aliases it `f`, so
    # _dim_expr, _joins and _filter_sql apply to it VERBATIM - the same trick the Day Ref block
    # uses, and for the same reason: one definition of what MAJ_CAT means, with no second copy to
    # drift out of step.
    grc_meas = defn.get("grc_measures") or []
    grc_daily = grc_block = None
    gp_pre = []
    if grc_cols:
        # WHAT TO CARRY PER DAY. GRC_DAYS is built by the window layer out of GRC_LINES, so
        # picking it alone still has to land the line count underneath - and picking both must not
        # land it twice.
        g_need = [m for m in GRC_MEASURES if m in grc_meas and m in GRC_DAY_AGG]
        if "GRC_DAYS" in grc_meas and GRC_DAYS_SRC not in g_need:
            g_need.append(GRC_DAYS_SRC)
        g_used = (set(dims) | set(defn["filters"])
                  | {f["col"] for f in (defn.get("dim_filters") or [])})
        g_art = bool(g_used & GP_ART_DIMS)
        if g_art:
            gp_pre.append(GP_ART_CTE)
        # THE SCAN IS THE PICKED WINDOWS' OWN ENVELOPE, not scan_lo..scan_hi. Those two span EVERY
        # window the anchor defines whether or not the report picked it, so they always reach back
        # through LYSP_SSN - fifteen months for a report asking only for TD and MTD. The sale block
        # pays that because its `daily` CTE is shared with other readers of the same anchors; this
        # block has one reader and can ask for exactly the days it will use.
        g_bounds = [v for anc in anchors for w in defn["windows"]
                    for v in wins_by_anchor[anc][w]]
        if view_mode:
            g_lo = base.SqlExpr("LEAST(" + ", ".join(str(v) for v in g_bounds) + ")")
            g_hi = base.SqlExpr("GREATEST(" + ", ".join(str(v) for v in g_bounds) + ")")
        else:
            g_lo, g_hi = min(g_bounds), max(g_bounds)
        g_row = (f"SELECT g.POSTING_DATE_DT DT, TRIM(g.STORE_CODE) ST_CD, "
                 f"TRY_TO_NUMBER(g.ARTICLE_NUMBER) ARTICLE_NUMBER, "
                 f"{_gp_fact_cols(g_art)}, "
                 # The view's OWN category is the fallback only - _dim_expr COALESCEs the live
                 # master over it, exactly as it does for the sale fact's frozen stamp. SEG the
                 # view has not got at all, so it is NULL and the master is the whole answer.
                 f"g.MAJOR_CATEGORY MAJ_CAT, CAST(NULL AS VARCHAR) SEG, "
                 f"g.GRC_QTY, g.GRC_VALUE "
                 f"FROM {GRC_TBL} g"
                 + _gp_art_join(g_art, "TRY_TO_NUMBER(g.ARTICLE_NUMBER)")
                 + f" WHERE g.POSTING_DATE_DT BETWEEN {base._dt(g_lo)} AND {base._dt(g_hi)}")
        g_agg = ", ".join(f"{GRC_DAY_AGG[m]} AS {m}" for m in g_need)
        grc_daily = (f"SELECT {dim_sel + ', ' if dims else ''}f.DT, {g_agg} "
                     f"FROM ({g_row}) f{joins} "
                     + ((" WHERE " + " AND ".join(conds)) if conds else "")
                     + f" GROUP BY {dim_grp + ', ' if dims else ''}f.DT")
        gbranches = []
        for anc in anchors:
            sel = []
            for w in defn["windows"]:
                lo, hi = wins_by_anchor[anc][w]
                inw = f"DT BETWEEN {base._dt(lo)} AND {base._dt(hi)}"
                for m in grc_meas:
                    alias = f"G_{w}__{m}"
                    if m == "GRC_DAYS":
                        sel.append(f'COUNT(CASE WHEN {inw} AND {GRC_DAYS_SRC} > 0 THEN 1 END) '
                                   f'AS "{alias}"')
                    else:
                        sel.append(f'ROUND(SUM(CASE WHEN {inw} THEN {m} END),4) AS "{alias}"')
            head = ((f"{base._dt(anc)} AS DT, " if by_day else "")
                    + (dim_csv + ", " if dims else ""))
            gbranches.append(f"SELECT {head}{', '.join(sel)} FROM grc_daily"
                             + (f" GROUP BY {dim_csv}" if dims else ""))
        grc_block = " UNION ALL ".join(gbranches)

    # ---- RXL: the store x day RXL sale, windowed exactly like sale - see RXL_TBL --------------
    #
    # The GRC shape again: a view row dressed as a sale-fact row (aliased `f`) so _dim_expr, _joins
    # and _filter_sql apply verbatim, aggregated to (dimensions, DT), then windowed per anchor. The
    # product columns exist on the row as NULLs only so that shape holds; any report that would read
    # one blanks the block before it is built.
    rxl_cols = [c for c in cols if c.startswith("X_") and "__" in c]
    rxl_meas = defn.get("rxl_measures") or []
    rxl_daily = rxl_block = None
    rxl_null = []
    if rxl_cols:
        x_used = (set(dims) | set(defn["filters"])
                  | {f["col"] for f in (defn.get("dim_filters") or [])})
        if x_used - RXL_DIMS:
            rxl_null = [f'CAST(NULL AS FLOAT) AS "{c}"' for c in rxl_cols]
        else:
            x_win = [m for m in rxl_meas if m in RXL_WIN_MEASURES]
            x_cm = [m for m in rxl_meas if m in RXL_CM_MEASURES]
            # The picked windows' envelope, widened to the anchor's whole month when FM / REM are
            # picked - the same "read only the days a column uses" rule as the GRC block.
            x_bounds = ([v for anc in anchors for w in defn["windows"]
                         for v in wins_by_anchor[anc][w]] if x_win else [])
            if x_cm:
                x_bounds += [v for anc in anchors for v in _anchor_month(anc, view_mode)]
            if view_mode:
                x_lo = base.SqlExpr("LEAST(" + ", ".join(str(v) for v in x_bounds) + ")")
                x_hi = base.SqlExpr("GREATEST(" + ", ".join(str(v) for v in x_bounds) + ")")
            else:
                x_lo, x_hi = min(x_bounds), max(x_bounds)
            # Lakhs to rupees. The area counts only where the day has an RXL, so a store with no
            # plan that day does not dilute the group's PSF.
            x_row = (f"SELECT r.CAL_DATE DT, TRIM(r.ST_CD) ST_CD, "
                     f"CAST(NULL AS NUMBER) ARTICLE_NUMBER, {_gp_fact_cols(False)}, "
                     f"CAST(NULL AS VARCHAR) MAJ_CAT, CAST(NULL AS VARCHAR) SEG, "
                     f"r.RXL_SALE_V_L * 100000 RXL_V, "
                     f"IFF(r.RXL_SALE_V_L IS NULL, NULL, r.ST_AREA_SQFT) RXL_AREA "
                     f"FROM {RXL_TBL} r "
                     f"WHERE r.CAL_DATE BETWEEN {base._dt(x_lo)} AND {base._dt(x_hi)}")
            rxl_daily = (f"SELECT {dim_sel + ', ' if dims else ''}f.DT, "
                         f"SUM(f.RXL_V) RXL_V, SUM(f.RXL_AREA) RXL_AREA "
                         f"FROM ({x_row}) f{joins} "
                         + ((" WHERE " + " AND ".join(conds)) if conds else "")
                         + f" GROUP BY {dim_grp + ', ' if dims else ''}f.DT")
            xbranches = []
            for anc in anchors:
                a_sql = base._dt(anc)
                sel = []
                for w in defn["windows"]:
                    lo, hi = wins_by_anchor[anc][w]
                    inw = f"DT BETWEEN {base._dt(lo)} AND {base._dt(hi)}"
                    for m in x_win:
                        alias = f'"X_{w}__{m}"'
                        if m == "RXL_PSF":
                            sel.append(f"ROUND(SUM(CASE WHEN {inw} THEN RXL_V END) "
                                       f"/ NULLIF(AVG(CASE WHEN {inw} THEN RXL_AREA END), 0),4) "
                                       f"AS {alias}")
                        else:
                            sel.append(f"ROUND(SUM(CASE WHEN {inw} THEN RXL_V END),4) AS {alias}")
                for m in x_cm:
                    lo = f"DATE_TRUNC('MONTH', {a_sql})" if m == "RXL_FM_V" \
                        else f"DATEADD(day, 1, {a_sql})"
                    sel.append(f"ROUND(SUM(CASE WHEN DT BETWEEN {lo} AND LAST_DAY({a_sql}) "
                               f'THEN RXL_V END),4) AS "X_{RXL_PERIOD}__{m}"')
                head = ((f"{a_sql} AS DT, " if by_day else "")
                        + (dim_csv + ", " if dims else ""))
                xbranches.append(f"SELECT {head}{', '.join(sel)} FROM rxl_daily"
                                 + (f" GROUP BY {dim_csv}" if dims else ""))
            rxl_block = " UNION ALL ".join(xbranches)

    # ---- SALE ACH: run rate vs the Plan Store Live budget - see ACH_MEASURES -----------------
    #
    # base.ach_sql gives one row per (anchor, store, category) with the projection and the budget;
    # this groups those rows to the report's dimensions and divides the SUMS. Its own expressions
    # (h_expr), not _dim_expr: the rows carry a store and a category, never an article, so the
    # hierarchy comes off the category map and the store attributes off the plan joins - the same
    # resolution Plan Store Live uses, so the budget here is the budget shown there.
    ach_cols = [c for c in cols if c.startswith("H_") and "__" in c]
    ach_block = None
    ach_null = []
    if ach_cols:
        dconds_h = defn.get("dim_filters") or []
        h_used = (set(dims) | set(defn["filters"]) | {f["col"] for f in dconds_h})
        if h_used - ACH_DIMS - LIVE_SCOPE_DIMS:
            ach_null = [f'CAST(NULL AS FLOAT) AS "{c}"' for c in ach_cols]
        else:
            def h_expr(c):
                if c in ("ST_CD", "MAJ_CAT"):
                    return f"f.{c}"
                if c in LIVE_HIER_DIMS:
                    return f"h.{c}"
                if c == base.PLANT_COL:
                    return base.PLANT_FILT_EXPR
                return f"sm.{c}"
            h_join = _plan_joins(h_used)
            h_hier = sorted(c for c in h_used if c in LIVE_HIER_DIMS)
            if h_hier:
                # MIN, as Plan Store Live: one fixed hierarchy per category. `AS` is load-bearing -
                # DIV only parses as an alias after it.
                h_join += (" LEFT JOIN (SELECT MAJOR_CATEGORY_DESCRIPTION MAJ_CAT, "
                           + ", ".join(f"MIN({LIVE_HIER_DIMS[c]}) AS {c}" for c in h_hier)
                           + f" FROM {base.PROD_TBL} GROUP BY 1) h ON h.MAJ_CAT = f.MAJ_CAT")
            # DT is the anchor itself, not a filter on these rows.
            h_where = []
            for k, vals in defn["filters"].items():
                if k in LIVE_SCOPE_DIMS or k == "DT":
                    continue
                if not vals:
                    h_where.append("FALSE")
                else:
                    lits = ", ".join(base._q(str(v).strip().upper()) for v in vals)
                    h_where.append(f"UPPER(TRIM(TO_VARCHAR({h_expr(k)}))) IN ({lits})")
            h_where += _dim_where([f for f in dconds_h
                                   if f["col"] not in LIVE_SCOPE_DIMS and f["col"] != "DT"],
                                  h_expr, ACH_DIMS - {"DT"})
            # ART_TYPE narrows the CATEGORIES, as Plan Store Live does - a category stays when the
            # master has an article of a picked type under it, or does not carry it at all.
            h_sc = []
            for k in LIVE_SCOPE_DIMS:
                if k in defn["filters"]:
                    vals = defn["filters"][k]
                    lits = ", ".join(base._q(str(v).strip().upper()) for v in vals)
                    h_sc.append(f"UPPER(TRIM(TO_VARCHAR(p2.{PROD_DIM_MAP[k]}))) IN ({lits})"
                                if vals else "FALSE")
            h_sc += _dim_where([f for f in dconds_h if f["col"] in LIVE_SCOPE_DIMS],
                               lambda c: f"p2.{PROD_DIM_MAP[c]}", LIVE_SCOPE_DIMS)
            if h_sc:
                h_join += (f" LEFT JOIN (SELECT p2.MAJOR_CATEGORY_DESCRIPTION MAJ_CAT, "
                           f"MAX(IFF({' AND '.join(h_sc)}, 1, 0)) AS IN_SCOPE "
                           f"FROM {_prod_from(h_sc)} p2 GROUP BY 1) sc ON sc.MAJ_CAT = f.MAJ_CAT")
                h_where.append("COALESCE(sc.IN_SCOPE, 1) = 1")
            src = {"MTD_SALE_ACH_QTY_PCT": ("PROJ_Q", "BGT_Q"), "MTD_SALE_ACH_VAL_PCT": ("PROJ_V", "BGT_V")}
            h_sel = ((["f.ANCHOR_DT AS DT"] if by_day else [])
                     + [f"{h_expr(c)} AS {c}" for c in dims]
                     + [f'ROUND(SUM(f.{src[c.split("__")[1]][0]}) '
                        f'/ NULLIF(SUM(f.{src[c.split("__")[1]][1]}), 0) * 100, 2) AS "{c}"'
                        for c in ach_cols])
            h_grp = (["f.ANCHOR_DT"] if by_day else []) + [h_expr(c) for c in dims]
            ach_block = (f"SELECT {', '.join(h_sel)} FROM {base.ach_sql(anchors)} f{h_join}"
                         + ((" WHERE " + " AND ".join(h_where)) if h_where else "")
                         + ((" GROUP BY " + ", ".join(h_grp)) if h_grp else ""))

    # ---- PO: the open order book, one aggregate and no axis -----------------------------------
    #
    # No daily rollup under this one, because there is no day in it: the view holds the lines that
    # are still pending AS OF NOW. So this is a single GROUP BY at the report's own grain, which is
    # also what makes PO_COUNT's COUNT(DISTINCT) safe here - there is no second aggregation step
    # for a distinct count to be taken across twice.
    #
    # BLANK WHEN THE REPORT GROUPS BY DATE. One live position stamped onto each of thirty days is
    # the same number told thirty times, and a reader totalling that column down the page would get
    # thirty times the open book. The Month Plan block blanks on the same principle when it cannot
    # resolve a grain; here the un-resolvable grain is always and only DATE.
    po_meas = defn.get("po_measures") or []
    po_block, po_null = None, []
    if po_cols:
        o_used = (set(dims) | set(defn["filters"])
                  | {f["col"] for f in (defn.get("dim_filters") or [])})
        # DATE IN ANY ROLE BLANKS THIS BLOCK, not only DATE in the grouping. The open book has no
        # day column to group by, to filter or to test a condition against - it is one position,
        # taken now - so `f.DT` would be an alias nothing on this row defines and the report would
        # fail to compile rather than return an honest blank. Same reasoning either way round: a
        # per-day reading of this view does not exist to be given.
        if by_day or "DT" in o_used:
            po_null = [f'CAST(NULL AS FLOAT) AS "{c}"' for c in po_cols]
        else:
            o_art = bool(o_used & GP_ART_DIMS)
            if o_art and GP_ART_CTE not in gp_pre:
                gp_pre.append(GP_ART_CTE)
            # ONE anchor by construction: by_day is the only thing that makes more than one, and
            # that branch blanked above. In view mode it is the month-end expression, so the
            # overdue test re-resolves itself on every read of the published view.
            anc = anchors[0]
            o_row = (f"SELECT TRIM(o.STORE_CODE) ST_CD, o.ARTICLE_NUMBER, "
                     f"{_gp_fact_cols(o_art)}, "
                     f"o.MAJOR_CATEGORY MAJ_CAT, CAST(NULL AS VARCHAR) SEG, "
                     f"o.PENDING_PO_QUANTITY, o.PENDING_PO_VALUE, o.ACTUAL_PO_QUANTITY, "
                     f"o.ACTUAL_PO_VALUE, o.GR_QTY, o.PO_NUMBER, o.EX_FAC_DT, o.PO_STATS "
                     f"FROM {PO_TBL} o"
                     + _gp_art_join(o_art, "o.ARTICLE_NUMBER"))
            # The three predicates the conditional measures test, resolved against this run's
            # anchor - an expression, not a date, in view mode. Built by base so the variant grid
            # and this one cannot come to disagree about what "overdue" or "released" means.
            o_pred = base.po_preds(base._dt(anc), lambda c: f"f.{c}")
            o_sel = []
            for m in po_meas:
                alias = f'"O_{PO_PERIOD}__{m}"'
                if m in PO_AGG:
                    o_sel.append(f"ROUND({PO_AGG[m]},4) AS {alias}")
                else:
                    col, which = PO_COND_AGG[m]
                    o_sel.append(f"ROUND(SUM(CASE WHEN {o_pred[which]} THEN {col} END),4) "
                                 f"AS {alias}")
            po_block = (f"SELECT {dim_sel + ', ' if dims else ''}{', '.join(o_sel)} "
                        f"FROM ({o_row}) f{joins} "
                        + ((" WHERE " + " AND ".join(conds)) if conds else "")
                        + (f" GROUP BY {dim_grp}" if dims else ""))

    # ---- PO / GRC (PO VARIANT): the Variant Article page's KPIs - see PV_PERIOD ---------------
    #
    # One row source per anchor, shaped like a sale-fact row (aliased `f`) so _dim_expr, _joins and
    # _filter_sql apply verbatim, exactly as the PO and GRC blocks do: the GRC lines over the YTD
    # envelope, the pending PO lines delivering CM..CM+5, and the store 311 dates already reduced
    # to one row per store x article. Each part is read only when one of its KPIs is picked.
    pv_all = defn.get("pv_measures") or []
    pv_meas = [m for m in pv_all if m not in PV_ART_DATES]
    pv_cols = [f"V_{PV_PERIOD}__{m}" for m in pv_meas]
    gd_meas = [m for m in pv_all if m in PV_ART_DATES]
    pv_block, pv_null = None, []
    if pv_cols:
        v_used = (set(dims) | set(defn["filters"])
                  | {f["col"] for f in (defn.get("dim_filters") or [])})
        # Pending PO and the 311 dates are positions as at the anchor, with no day in them.
        v_dated = by_day or "DT" in v_used
        want_vgrc = [m for m in pv_meas if m in PV_GRC]
        want_vpo = [] if v_dated else [m for m in pv_meas if m in PV_PO]
        want_vdt = [] if v_dated else [m for m in pv_meas if m in PV_ST311]
        want_vsit = [] if v_dated else [m for m in pv_meas if m in PV_SIT]
        want_vsto = [] if v_dated else [m for m in pv_meas if m in PV_STO]
        if not (want_vgrc or want_vpo or want_vdt or want_vsit or want_vsto):
            pv_null = [f'CAST(NULL AS {"DATE" if m in PV_ST311 else "FLOAT"}) AS "V_{PV_PERIOD}__{m}"'
                       for m in pv_meas]
        else:
            v_art = bool(v_used & GP_ART_DIMS)
            if v_art and GP_ART_CTE not in gp_pre:
                gp_pre.append(GP_ART_CTE)
            # Every part projects the same columns; a part lacking one carries a typed NULL.
            v_cols = [("DT", "DATE"), ("DLV_DT", "DATE"), ("PEND_Q", "FLOAT"), ("PEND_V", "FLOAT"),
                      ("GRC_Q", "FLOAT"), ("GRC_V", "FLOAT"), ("L311", "DATE"), ("F311", "DATE"),
                      ("SIT_Q", "FLOAT"), ("SIT_V", "FLOAT"), ("STO_Q", "FLOAT"),
                      ("STO_ST_Q", "FLOAT")]

            def v_part(src, own):
                vals = ", ".join(own.get(c, f"CAST(NULL AS {t})") + f" {c}" for c, t in v_cols)
                return (f"SELECT TRIM(x.ST_CD) ST_CD, x.ARTICLE_NUMBER, {_gp_fact_cols(v_art)}, "
                        f"CAST(NULL AS VARCHAR) MAJ_CAT, CAST(NULL AS VARCHAR) SEG, {vals} "
                        f"FROM {src} x" + _gp_art_join(v_art, "x.ARTICLE_NUMBER"))

            vbranches = []
            for anc in anchors:
                a_sql = base._dt(anc)
                cm = f"DATE_TRUNC('month', {a_sql})"
                w = wins_by_anchor[anc]
                parts_v = []
                if want_vgrc:
                    # Only the picked windows' envelope - a wider read adds rows blank in every
                    # picked column (an article received this year but not this month).
                    g_wins = sorted({m.split("-")[1] for m in want_vgrc})
                    g_lo = min(w[k][0] for k in g_wins) if not view_mode else \
                        base.SqlExpr("LEAST(" + ", ".join(str(w[k][0]) for k in g_wins) + ")")
                    parts_v.append(v_part(
                        f"(SELECT * FROM {base.VP_GRC_TBL} WHERE GRC_DATE BETWEEN "
                        f"{base._dt(g_lo)} AND {a_sql})",
                        {"DT": "x.GRC_DATE", "GRC_Q": "x.GRC_QTY", "GRC_V": "x.GRC_VAL"}))
                if want_vpo:
                    # Only the picked delivery months, for the same reason.
                    ks = sorted({0 if m.split("-DEL-")[0] == "CM" else int(m.split("-DEL-")[0][3:])
                                 for m in want_vpo})
                    dl = ", ".join(f"DATEADD('month', {k}, {cm})" for k in ks)
                    parts_v.append(v_part(
                        f"(SELECT * FROM {base.VP_PO_TBL} WHERE PEND_QTY > 0 "
                        f"AND PO_DATE <= {a_sql} AND DATE_TRUNC('month', DELIVERY_DATE) "
                        f"IN ({dl}))",
                        {"DLV_DT": "x.DELIVERY_DATE", "PEND_Q": "x.PEND_QTY",
                         "PEND_V": "x.PEND_VAL"}))
                if want_vdt:
                    parts_v.append(v_part(
                        base.st311_sql(a_sql),
                        {"L311": f'x."{base.ST311_LAST}"', "F311": f'x."{base.ST311_FIRST}"'}))
                if want_vsit:
                    # The snapshot as loaded - it has no day to anchor on, like pending PO.
                    parts_v.append(v_part(
                        f"(SELECT UPPER(TRIM(FINAL_DEST)) ST_CD, "
                        f"TRY_TO_NUMBER(TRIM(ARTICLE)) ARTICLE_NUMBER, "
                        f"QTY SIT_QTY, VALUE SIT_VAL FROM {base.SIT_TBL} "
                        f"WHERE TRY_TO_NUMBER(TRIM(ARTICLE)) IS NOT NULL)",
                        {"SIT_Q": "x.SIT_QTY", "SIT_V": "x.SIT_VAL"}))
                if base.STO_COLS[0] in want_vsto:
                    # Same snapshot treatment. LTRIM first: MATERIAL is 40 digits, past NUMBER(38).
                    parts_v.append(v_part(
                        f"(SELECT TRIM(PLANT) ST_CD, "
                        f"TRY_TO_NUMBER(LTRIM(TRIM(MATERIAL),'0')) ARTICLE_NUMBER, PEN_QTY "
                        f"FROM {base.STO_TBL} WHERE PEN_QTY > 0 "
                        f"AND TRY_TO_NUMBER(LTRIM(TRIM(MATERIAL),'0')) IS NOT NULL)",
                        {"STO_Q": "x.PEN_QTY"}))
                if base.STO_COLS[1] in want_vsto:
                    # ST_STO_PEN_QTY: the same PEN_QTY keyed on the RECEIVING store (STORE).
                    parts_v.append(v_part(
                        f"(SELECT TRIM(STORE) ST_CD, "
                        f"TRY_TO_NUMBER(LTRIM(TRIM(MATERIAL),'0')) ARTICLE_NUMBER, PEN_QTY "
                        f"FROM {base.STO_TBL} WHERE PEN_QTY > 0 AND NVL(TRIM(STORE),'') <> '' "
                        f"AND TRY_TO_NUMBER(LTRIM(TRIM(MATERIAL),'0')) IS NOT NULL)",
                        {"STO_ST_Q": "x.PEN_QTY"}))
                sel = []
                for m in pv_meas:
                    alias = f'"V_{PV_PERIOD}__{m}"'
                    if m in want_vgrc:
                        win = m.split("-")[1]
                        lo, hi = w[win]
                        src = "GRC_Q" if m.endswith("-QTY") else "GRC_V"
                        sel.append(f"ROUND(SUM(CASE WHEN f.DT BETWEEN {base._dt(lo)} AND "
                                   f"{base._dt(hi)} THEN f.{src} END),4) AS {alias}")
                    elif m in want_vpo:
                        band = m.split("-DEL-")[0]
                        k = 0 if band == "CM" else int(band[3:])
                        src = "PEND_Q" if m.endswith("-QTY") else "PEND_V"
                        sel.append(f"ROUND(SUM(CASE WHEN DATE_TRUNC('month', f.DLV_DT) = "
                                   f"DATEADD('month', {k}, {cm}) THEN f.{src} END),4) AS {alias}")
                    elif m in want_vdt:
                        fn, src = ("MAX", "L311") if m == base.ST311_LAST else ("MIN", "F311")
                        sel.append(f"{fn}(f.{src}) AS {alias}")
                    elif m in want_vsit:
                        src = "SIT_Q" if m.endswith("-QTY") else "SIT_V"
                        sel.append(f"ROUND(SUM(f.{src}),4) AS {alias}")
                    elif m in want_vsto:
                        src = "STO_Q" if m == base.STO_COLS[0] else "STO_ST_Q"
                        sel.append(f"ROUND(SUM(f.{src}),4) AS {alias}")
                    else:
                        sel.append(f'CAST(NULL AS {"DATE" if m in PV_ST311 else "FLOAT"}) AS {alias}')
                head = ((f"{a_sql} AS DT, " if by_day else "")
                        + (dim_sel + ", " if dims else ""))
                vbranches.append(
                    f"SELECT {head}{', '.join(sel)} FROM ({' UNION ALL '.join(parts_v)}) f{joins}"
                    + ((" WHERE " + " AND ".join(conds)) if conds else "")
                    + (f" GROUP BY {dim_grp}" if dims else ""))
            pv_block = " UNION ALL ".join(vbranches)

    # F / L GRC DATE: one row per value of the report's PRODUCT keys, off the master's articles,
    # LEFT JOINed onto the finished rows below (like the Day Trend block) so it never adds one.
    gd_block, gd_keys = None, []
    if gd_meas:
        gd_keys = [c for c in dims if c in PV_ART_DIMS]
        gd_defn = {**defn, "group_by": gd_keys, "stock_tags": [],
                   "filters": {k: v for k, v in defn["filters"].items() if k in PV_ART_DIMS},
                   "dim_filters": [f for f in (defn.get("dim_filters") or [])
                                   if f["col"] in PV_ART_DIMS]}
        gd_row = (f"SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) ARTICLE_NUMBER, "
                  f"CAST(NULL AS VARCHAR) ST_CD, "
                  f"TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) GEN_ART_NUMBER, "
                  f"ARTICLE_DESCRIPTION GEN_ART_DESC, NVL(NULLIF(TRIM(COLOR),''),'NA') COLOR, "
                  f"NVL(NULLIF(TRIM(SIZE1),''),'NA') SIZE_1, CAST(NULL AS VARCHAR) MAJ_CAT, "
                  f"CAST(NULL AS VARCHAR) SEG, F_GRC_DATE, L_GRC_DATE FROM {base.PROD_TBL} "
                  f"QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) "
                  f"ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1")
        gd_conds = _filter_sql(gd_defn)
        gd_sel = ([f"{_dim_expr(c)} AS {c}" for c in gd_keys]
                  + [f'{"MIN" if m == "F_GRC_DATE" else "MAX"}(f.{m}) AS "V_{PV_PERIOD}__{m}"'
                     for m in gd_meas])
        gd_block = (f"SELECT {', '.join(gd_sel)} FROM ({gd_row}) f{_joins(gd_defn)}"
                    + ((" WHERE " + " AND ".join(gd_conds)) if gd_conds else "")
                    + (f" GROUP BY {', '.join(_dim_expr(c) for c in gd_keys)}" if gd_keys else ""))

    # ---- month-view blocks: Plan Store Live (L_) and Disp vs Sale (D_) - see _mv_block ---------
    live_cte, live_block, live_null = _mv_block("live", defn, dims, dim_csv, anchors, by_day)
    dvs_cte, dvs_block, dvs_null = _mv_block("dvs", defn, dims, dim_csv, anchors, by_day)
    dvs_cols = [c for c in cols if c.startswith("D_") and "__" in c]
    asg_cte, asg_block, asg_null = _mv_block("asg", defn, dims, dim_csv, anchors, by_day)
    asg_cols = [c for c in cols if c.startswith("A_") and "__" in c]
    aus_cte, aus_block, aus_null = _mv_block("aus", defn, dims, dim_csv, anchors, by_day)
    aus_cols = [c for c in cols if c.startswith("U_") and "__" in c]
    vnd_cte, vnd_block, vnd_null = _mv_block("vnd", defn, dims, dim_csv, anchors, by_day)
    vnd_cols = [c for c in cols if c.startswith("N_") and "__" in c]
    yrn_cte, yrn_block, yrn_null = _mv_block("yrn", defn, dims, dim_csv, anchors, by_day)
    yrn_cols = [c for c in cols if c.startswith("Y_") and "__" in c]
    fit_cte, fit_block, fit_null = _mv_block("fit", defn, dims, dim_csv, anchors, by_day)
    fit_cols = [c for c in cols if c.startswith("T_") and "__" in c]
    clr_cte, clr_block, clr_null = _mv_block("clr", defn, dims, dim_csv, anchors, by_day)
    clr_cols = [c for c in cols if c.startswith("C_") and "__" in c]
    # Budget Grid: one block per picked level, each with its own CTE and columns.
    gsd_ctes, gsd_parts, gsd_null = [], [], []
    for k in GSD_KEYS:
        _c, _b, _n = _mv_block(k, defn, dims, dim_csv, anchors, by_day)
        if _c:
            gsd_ctes.append(_c)
        if _b:
            gsd_parts.append((k, _b, _mv_cols(defn, k)))
        gsd_null += _n
    gsd_cols = [c for k in GSD_KEYS for c in _mv_cols(defn, k)]
    # Auto Sale (Ajay): the same, one block per picked level.
    for k in ASA_KEYS:
        _c, _b, _n = _mv_block(k, defn, dims, dim_csv, anchors, by_day)
        if _c:
            gsd_ctes.append(_c)
        if _b:
            gsd_parts.append((k, _b, _mv_cols(defn, k)))
        gsd_null += _n
    asa_cols = [c for k in ASA_KEYS for c in _mv_cols(defn, k)]
    # ---- Day Trend windows (W_): LEFT JOINed onto the finished rows - see DTW_TBL -------------
    dtw_cols = _dtw_cols(defn)
    dtw_on = bool(dtw_cols) and _dtw_fills(defn, dims, by_day)
    dtw_null = [] if dtw_on else [f'CAST(NULL AS FLOAT) AS "{c}"' for c in dtw_cols]
    if dtw_cols:
        _dtw_kick()
    # ---- Store floor family (Z_): LEFT JOINed the same way - see FLF_TBL ----------------------
    flf_cols = _flf_cols(defn)
    flf_on = bool(flf_cols) and _flf_fills(defn, dims, by_day)
    # Hero / Villain (FLF_DERIVED) also reads the row's ST-MJ GP PSF off the DTW copy, so it fills
    # only where DTW would (store x category) - and blanks, rather than half-computes, elsewhere.
    hv_cols = [c for c in flf_cols if c[2:] in FLF_DERIVED]
    hv_on = flf_on and bool(hv_cols) and _dtw_fills(defn, dims, by_day)

    def _flf_null(c):
        return f'CAST(NULL AS {"VARCHAR" if c[2:] in FLF_HV_PAIRS else "FLOAT"}) AS "{c}"'
    flf_null = ([] if flf_on else [_flf_null(c) for c in flf_cols])
    if flf_cols:
        _flf_kick()
    if hv_cols:
        _dtw_kick()

    # ---- assemble whichever blocks this report actually has -----------------------------------
    #
    # Three independent aggregates now - sale, stock and Day Ref - and any subset of them is a
    # legitimate report: stock-only is what an ARS_STOCK_REPORT wants, and sale plus Day Ref with
    # no tags is the common comparison. Written as a LIST rather than as branches because three
    # optional blocks are eight combinations, and eight hand-written branches is where one of them
    # ends up subtly different from the other seven.
    #
    # The CTEs are only emitted for blocks that exist: `daily` scans the sale fact across the
    # widest window and `ref_daily` the reference table, so leaving an unused one in the query
    # would pay for a read nobody reads.
    parts = [p for p in ((("k", sale, sale_cols)) if sale_cols else None,
                         (("t", stock, stock_cols)) if stock_cols else None,
                         (("g", ref_block, ref_cols)) if ref_cols else None,
                         (("q", plan_block, plan_cols)) if plan_block else None,
                         (("c", grc_block, grc_cols)) if grc_block else None,
                         # `b`, not `o` - the PO block's own inner scan already aliases the view
                         # `o`, and two `o`s one scope apart is exactly the sort of thing that
                         # compiles until the day somebody adds a correlated reference.
                         (("b", po_block, po_cols)) if po_block else None) if p] + mplan_parts         + ([("l", live_block, live_cols)] if live_block else []) \
        + ([("v", dvs_block, dvs_cols)] if dvs_block else [])         + ([("pvb", pv_block, pv_cols)] if pv_block else [])         + ([("asg", asg_block, asg_cols)] if asg_block else []) \
        + ([("aus", aus_block, aus_cols)] if aus_block else []) \
        + ([("vnd", vnd_block, vnd_cols)] if vnd_block else []) \
        + ([("yrn", yrn_block, yrn_cols)] if yrn_block else []) \
        + ([("fit", fit_block, fit_cols)] if fit_block else []) \
        + ([("clr", clr_block, clr_cols)] if clr_block else [])         + gsd_parts \
        + ([("rxl", rxl_block, rxl_cols)] if rxl_block else []) \
        + ([("ach", ach_block, ach_cols)] if ach_block else [])
    # EVERY block blanked. A report whose ONLY measures are plan columns, grouped below the grain
    # the plan is made at, has nothing left to scan - there is no fact read to hang the dimensions
    # on and no vocabulary to invent rows from. It used to reach parts[0] and fail with an
    # IndexError; it fails here with the sentence that says what to change instead.
    if not parts and gd_block:
        raise HTTPException(400, "F_GRC_DATE / L_GRC_DATE describe the rows other KPIs produce - "
                                 "pick at least one other measure beside them.")
    # GND - enrich only (see GND_MEASURES): grouped to the dimensions, never to DT (a snapshot).
    gnd_g, gnd_f, gnd_null = _gnd_blocks(defn, dims)
    if not parts and _gnd_cols(defn):
        raise HTTPException(400, "The GND columns fill the rows other measures produce - pick at "
                                 "least one other measure (a sale window, a stock tag ...) beside them.")
    # ARTICLE H/V - enrich only, LEFT JOINed onto the finished rows below (see AHV_MEASURES).
    ahv_cols = _ahv_cols(defn)
    # Per measure: H/V and C-ART STATUS resolve at different grains (see _cart_fills).
    cart_roll = _cart_roll(dims)
    _ahv_ok = {AHV_HV: _ahv_fills(dims), AHV_CART: _cart_fills(dims) or cart_roll}
    ahv_live = [c for c in ahv_cols if _ahv_ok.get(c.split("__", 1)[1])]
    ahv_on = any(c.endswith(f"__{AHV_HV}") for c in ahv_live)
    cart_on = any(c.endswith(f"__{AHV_CART}") for c in ahv_live)
    ahv_null = [f'CAST(NULL AS VARCHAR) AS "{c}"' for c in ahv_cols if c not in ahv_live]
    ahv_sel = []
    if not parts and ahv_cols:
        raise HTTPException(400, "ARTICLE H/V fills the rows other measures produce - pick at least "
                                 "one other measure (a sale window, a stock tag ...) beside it.")
    gnd_sel = [f'{"jg" if _GND_MEAS_SRC[c.split("__")[1]][0] == "g" else "jf"}."{c}"'
               for c in _gnd_cols(defn)] if (gnd_g or gnd_f) else []
    # ALLOCATION - enrich only, like GND (see ALC_MEASURES): the latest ARS run grouped to the dims.
    alc_blk, alc_null, alc_once = _alc_block(defn, dims)
    alc_keys = [c for c in dims if c not in alc_once]
    if not parts and _alc_cols(defn):
        raise HTTPException(400, "The Allocation columns fill the rows other measures produce - pick "
                                 "at least one other measure (a sale window, a stock tag ...) beside them.")
    alc_sel = [f'alc."{c}" AS "{c}"' for c in _alc_cols(defn)] if alc_blk else []
    # ALLOC DISP - enrich only, like Allocation (see ADP_MEASURES): current month, store x category.
    adp_blk, adp_null = _adp_block(defn, dims)
    if not parts and _adp_cols(defn):
        raise HTTPException(400, "The Alloc Disp columns fill the rows other measures produce - pick "
                                 "at least one other measure (a sale window, a stock tag ...) beside them.")
    adp_sel = [f'adp."{c}" AS "{c}"' for c in _adp_cols(defn)] if adp_blk else []
    if not parts:
        raise HTTPException(400, "Every column in this report is a plan column the plan cannot "
                                 "resolve at this grouping, so there is nothing to read. "
                                 f"{PLAN_NOTE if plan_cols else PO_NOTE if po_cols else PV_NOTE if pv_cols else LIVE_NOTE if live_cols else DVS_NOTE if dvs_cols else ASG_NOTE if asg_cols else AUS_NOTE if aus_cols else VND_NOTE if vnd_cols else YRN_NOTE if yrn_cols else FIT_NOTE if fit_cols else CLR_NOTE if clr_cols else GSD_NOTE if gsd_cols else ASA_NOTE if asa_cols else RXL_NOTE if rxl_cols else DTW_NOTE if dtw_cols else FLF_NOTE if flf_cols else MONTH_NOTE}")
    # ref_pre holds the Day Ref scaffolding (the calendar spine, its span, the article bridge and
    # the two source scans) and MUST precede ref_daily, which reads all four.
    # gp_pre holds the article bridge the GRC and PO blocks share, and it goes FIRST because both
    # of them read it. It is emitted at most once however many of the two asked for it, and not at
    # all unless a report actually groups, filters or conditions on one of the four variant
    # columns neither view carries.
    ctes = list(gp_pre) \
        + ([f"daily AS ({daily})"] if sale_cols else []) \
        + ((ref_pre + [f"ref_daily AS ({ref_daily})"]) if ref_cols else []) \
        + ([f"plan_daily AS ({plan_daily})"] if plan_block else []) \
        + ([f"grc_daily AS ({grc_daily})"] if grc_block else []) \
        + mplan_ctes         + ([live_cte] if live_cte else []) \
        + ([dvs_cte] if dvs_cte else [])         + ([asg_cte] if asg_cte else []) \
        + ([aus_cte] if aus_cte else []) \
        + ([vnd_cte] if vnd_cte else []) \
        + ([yrn_cte] if yrn_cte else []) \
        + ([fit_cte] if fit_cte else []) \
        + ([clr_cte] if clr_cte else [])         + gsd_ctes \
        + ([f"rxl_daily AS ({rxl_daily})"] if rxl_block else [])
    with_sql = ("WITH " + ", ".join(ctes) + " ") if ctes else ""
    join_keys = keys if by_day else dims

    if not join_keys:
        # No dimensions at all: each block is one grand-total row, so a cross join is exactly right.
        sel = ", ".join([f'{a}."{c}"' for a, _s, cs in parts for c in cs]
                        + plan_null + mplan_null + po_null + live_null + dvs_null + dtw_null
                        + pv_null + asg_null + aus_null + vnd_null + yrn_null + fit_null + clr_null + gsd_null + rxl_null + ach_null + [f'gd."V_{PV_PERIOD}__{m}"' for m in gd_meas]
                        + gnd_sel + gnd_null + flf_null + ahv_null + alc_sel + alc_null + adp_sel + adp_null)
        frm = ", ".join([f"({s}) {a}" for a, s, _cs in parts]
                        + ([f"({gd_block}) gd"] if gd_block else [])
                        + ([f"({gnd_g}) jg"] if gnd_g else [])
                        + ([f"({gnd_f}) jf"] if gnd_f else [])
                        + ([f"({alc_blk}) alc"] if alc_blk else [])
                        + ([f"({adp_blk}) adp"] if adp_blk else []))
        return _finish(f"{with_sql}SELECT {sel} FROM {frm}", keys, cols, defn, saved_conds, d1)

    # FULL OUTER, not LEFT: only ~30% of keys carry both sale and stock, so either side alone would
    # drop a third of the report - the stock-no-sale and sale-no-stock populations. Day Ref joins
    # the same way and for the same reason, from the other direction: a store-category can have a
    # reference plan and no sale at all, and that row is exactly the one worth seeing.
    #
    # Each block after the first joins on the COALESCE of every block BEFORE it, not on the first
    # alone. With three blocks that is the difference between keeping and losing a key that stock
    # and Day Ref both have but sale does not - it would match neither side of a k-only predicate
    # and fall out of a report built to surface it.
    #
    # EQUAL_NULL, not `=`: a key column that is NULL on both sides (MERGE_VENDOR_CODE is NULL on
    # ~99% of articles) never matches under `=`, so the FULL OUTER JOIN kept the sale half and the
    # stock half as two rows that looked identical after the COALESCE - DC-GEN-CLR showed 163k
    # generic articles twice (e.g. 1110008198: one stock-only row, one sale-only row).
    if defn.get("_stack") and len(parts) > 1 and not flf_on:
        parts = [_stack_parts(parts, join_keys)]
    alias0 = parts[0][0]
    frm = f"({parts[0][1]}) {alias0}"
    prior = [alias0]
    for a, s, _cs in parts[1:]:
        on = " AND ".join(f"EQUAL_NULL({_coal(prior, c)}, {a}.{c})" for c in join_keys)
        frm += f" FULL OUTER JOIN ({s}) {a} ON {on}"
        prior.append(a)
    # One stored row per store x category, so a LEFT JOIN on the two keys adds columns and never
    # rows. TRIM matches dtw_refresh, which trims the copy's keys.
    if dtw_on or hv_on:
        frm += (f" LEFT JOIN {DTW_TBL} dtw ON dtw.ST_CD = UPPER(TRIM({_coal(prior, 'ST_CD')})) "
                f"AND dtw.MAJ_CAT = UPPER(TRIM({_coal(prior, 'MAJ_CAT')}))")
    dtw_sel = [f'ROUND(dtw.{c[2:]},4) AS "{c}"' for c in dtw_cols] if dtw_on else []
    # One stored row per store x floor. The row's floor: its own FLR, else the space plan's floor
    # list for its store x DIV, else for its store x the category's division - see FLF_TBL.
    if flf_on:
        z_st = f"UPPER(TRIM({_coal(prior, 'ST_CD')}))"
        if base.FLR_COL in dims:
            z_fl = f"UPPER(TRIM({_coal(prior, base.FLR_COL)}))"
        else:
            if "DIV" in dims:
                z_dv = f"UPPER(TRIM({_coal(prior, 'DIV')}))"
            else:
                frm += (f" LEFT JOIN (SELECT UPPER(TRIM(MAJOR_CATEGORY_DESCRIPTION)) K, "
                        f"MIN(UPPER(TRIM(DIVISION))) DV FROM {base.PROD_TBL} GROUP BY 1) zcd "
                        f"ON zcd.K = UPPER(TRIM({_coal(prior, 'MAJ_CAT')}))")
                z_dv = "zcd.DV"
            frm += f" LEFT JOIN {base.flr_sql()} zfl ON zfl.ST_CD = {z_st} AND zfl.FL_DIV = {z_dv}"
            z_fl = f"UPPER(zfl.{base.FLR_COL})"
        frm += f" LEFT JOIN {FLF_TBL} flf ON flf.ST_CD = {z_st} AND flf.FLR = {z_fl}"
    def _hv_pct(w):
        return f"COALESCE(100 * dtw.{w}__GP_PSF / NULLIF(flf.{w}__GP_PSF, 0), 0)"

    def _flf_expr(c):
        m = c[2:]
        if m not in FLF_DERIVED:
            return f'ROUND(flf.{m},4) AS "{c}"'
        if not hv_on:
            return _flf_null(c)
        if m in FLF_HV_PAIRS:
            a, b = (_hv_pct(w) for w in FLF_HV_PAIRS[m])
            # The stock block is `t` and always carries K_<tag>__STOCK_Q - _clean_def requires 0001.
            return (f"CASE WHEN COALESCE(t.\"K_{FLF_HV_STOCK_TAG}__STOCK_Q\", 0) > 0 THEN CASE "
                    f"WHEN {a} <= 50 AND {b} <= 50 THEN 'VV' "
                    f"WHEN {a} >= 150 OR {b} >= 150 THEN 'HH' "
                    f"WHEN ({b} > 130 AND {b} < 150) OR ({a} > 130 AND {a} < 150) THEN 'H' "
                    f"WHEN ({b} > 50 AND {b} < 70) OR ({a} > 50 AND {a} < 70) THEN 'V' "
                    f"ELSE 'NA' END ELSE 'NA' END AS \"{c}\"")
        return f'ROUND({_hv_pct(m.split("__")[0])}, 2) AS "{c}"'
    flf_sel = [_flf_expr(c) for c in flf_cols] if flf_on else []
    if gd_block:
        gd_on = " AND ".join(f"EQUAL_NULL({_coal(prior, c)}, gd.{c})" for c in gd_keys)
        frm += (f" LEFT JOIN ({gd_block}) gd ON {gd_on}" if gd_keys
                else f" CROSS JOIN ({gd_block}) gd")
    # GND, LEFT JOINed so it can only fill rows. Text keys compared UPPER / TRIM: the gondola's own
    # spelling and the master's can differ in case. DT is not a key - the snapshot repeats per day.
    for al, blk in (("jg", gnd_g), ("jf", gnd_f)):
        if not blk:
            continue
        if dims:
            on = " AND ".join(f"EQUAL_NULL(UPPER(TRIM(TO_VARCHAR({_coal(prior, c)}))), "
                              f"UPPER(TRIM(TO_VARCHAR({al}.{c}))))" for c in dims)
            frm += f" LEFT JOIN ({blk}) {al} ON {on}"
        else:
            frm += f" CROSS JOIN ({blk}) {al}"
    # ALLOCATION, LEFT JOINed the same way as GND: text keys UPPER / TRIM, never DT (one run).
    # Article descriptors in the grouping (alc_once, see ALC_DIMS): joined on the extract's own key
    # only, and the value kept on ONE row of each key (per day in a by-DATE run) - the rest blank.
    if alc_blk:
        if alc_keys:
            on = " AND ".join(f"EQUAL_NULL(UPPER(TRIM(TO_VARCHAR({_coal(prior, c)}))), "
                              f"UPPER(TRIM(TO_VARCHAR(alc.{c}))))" for c in alc_keys)
            frm += f" LEFT JOIN ({alc_blk}) alc ON {on}"
        else:
            frm += f" CROSS JOIN ({alc_blk}) alc"
        if alc_once:
            part = ", ".join(f"alc.{c}" for c in alc_keys)
            if by_day and "DT" in join_keys:
                part += f", {_coal(prior, 'DT')}"
            order = ", ".join(f"{_coal(prior, c)} NULLS LAST" for c in alc_once)
            first = f"ROW_NUMBER() OVER (PARTITION BY {part} ORDER BY {order}) = 1"
            alc_sel = [f'CASE WHEN {first} THEN alc."{c}" END AS "{c}"' for c in _alc_cols(defn)]
    # ALLOC DISP, LEFT JOINed the same way: text keys UPPER / TRIM, never DT (one month).
    if adp_blk:
        if dims:
            on = " AND ".join(f"EQUAL_NULL(UPPER(TRIM(TO_VARCHAR({_coal(prior, c)}))), "
                              f"UPPER(TRIM(TO_VARCHAR(adp.{c}))))" for c in dims)
            frm += f" LEFT JOIN ({adp_blk}) adp ON {on}"
        else:
            frm += f" CROSS JOIN ({adp_blk}) adp"
    # ARTICLE H/V on (generic[, store][, day]) - hv_sql is one row per key, so it only adds columns.
    # A variant row finds its generic through the product master.
    if ahv_on:
        st_vals = defn["filters"].get("ST_CD")
        hv_src = base.hv_sql(anchors, "store" if "ST_CD" in dims else "article",
                             {"ST_CD": st_vals} if st_vals else None)
        if "GEN_ART_NUMBER" in dims:
            ga = f"TRY_TO_NUMBER(TO_VARCHAR({_coal(prior, 'GEN_ART_NUMBER')}))"
        else:
            frm += (f" LEFT JOIN (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) AN, "
                    f"TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) GA FROM {base.PROD_TBL} "
                    f"WHERE TRY_TO_NUMBER(ARTICLE_NUMBER) IS NOT NULL "
                    f"QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) "
                    f"ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1) ahm "
                    f"ON ahm.AN = TRY_TO_NUMBER(TO_VARCHAR({_coal(prior, 'ARTICLE_NUMBER')}))")
            ga = "ahm.GA"
        on = [f"ahv.GEN_ART_NUMBER = {ga}"]
        if "ST_CD" in dims:
            on.append(f"ahv.ST_CD = UPPER(TRIM(TO_VARCHAR({_coal(prior, 'ST_CD')})))")
        if by_day:
            on.append(f"ahv.ANCHOR_DT = {_coal(prior, 'DT')}")
        frm += f" LEFT JOIN {hv_src} ahv ON {' AND '.join(on)}"
    # C-ART STATUS on (store, variant) - cart_sql is one row per key, so it only adds columns.
    # Coarser than store x variant: roll up bottom-up (see _cart_roll) - variant statuses mapped to
    # the row's keys through the product master, latest-updated one kept. One row per key.
    if cart_on and cart_roll:
        # ART_TYPE_FINAL is not a key here: it follows the row's store + article (see
        # _alc_type_follows) and cart_sql's rows cannot resolve it.
        ck = [c for c in dims if c not in ("DT", ALC_TYPE_COL)]
        c_store = {"ST_CD", base.PLANT_COL, base.FLR_COL} | set(base.STORE_ATTRS)
        # ARTICLE-KEYED rows pick on the article's IDENTITY only - the store columns grouped plus
        # MAJ_CAT / GEN_ART / variant / colour / size - never on descriptive attributes (vendor,
        # MRP, fabric, description ...). Asked 10-Dec-2026 on DC-MJ-GEN-CLR: one MAJ_CAT x GEN_ART x
        # colour = ONE C-ART value, even when a vendor or MRP split puts it on several rows.
        if "GEN_ART_NUMBER" in ck or "ARTICLE_NUMBER" in ck:
            ck = [c for c in ck if c in c_store or c in _CART_ID_DIMS]
        c_ok = PV_ART_DIMS | c_store
        c_defn = {**defn, "group_by": ck, "stock_tags": [],
                  "filters": {k: v for k, v in defn["filters"].items() if k in c_ok},
                  "dim_filters": [f for f in (defn.get("dim_filters") or []) if f["col"] in c_ok]}
        c_row = (f"SELECT c.ST_CD, c.ARTICLE_NUMBER, TRY_TO_NUMBER(p.GEN_ARTICLE_NUMBER) GEN_ART_NUMBER, "
                 f"p.ARTICLE_DESCRIPTION GEN_ART_DESC, NVL(NULLIF(TRIM(p.COLOR),''),'NA') COLOR, "
                 f"NVL(NULLIF(TRIM(p.SIZE1),''),'NA') SIZE_1, CAST(NULL AS VARCHAR) MAJ_CAT, "
                 f"CAST(NULL AS VARCHAR) SEG, c.C_ART_STATUS, c.C_UDATE, c.C_ERDAT, c.C_VER "
                 f"FROM {base.cart_sql()} c "
                 f"LEFT JOIN (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) AN, GEN_ARTICLE_NUMBER, "
                 f"ARTICLE_DESCRIPTION, COLOR, SIZE1 FROM {base.PROD_TBL} "
                 f"QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) "
                 f"ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1) p ON p.AN = c.ARTICLE_NUMBER "
                 f"WHERE c.C_ART_STATUS IS NOT NULL")
        # The C-ART conditions narrow the variants the value is taken from too, so a row kept by
        # _cart_var_filter carries a value that passes the same condition at row level.
        c_conds = _filter_sql(c_defn) + _col_where([CART_COL], _cart_conds(defn),
                                                   lambda _c: "f.C_ART_STATUS")
        # ONE value per row key: the status of the most recently updated (store, variant) row in
        # the group - UDATE, then ERDAT, then VERSION; the variant number only breaks exact ties.
        c_grp = ", ".join(_dim_expr(c) for c in ck)
        c_blk = (f"SELECT {', '.join(f'{_dim_expr(c)} AS {c}' for c in ck)}, f.C_ART_STATUS "
                 f"FROM ({c_row}) f{_joins(c_defn)}"
                 + ((" WHERE " + " AND ".join(c_conds)) if c_conds else "")
                 + f" QUALIFY ROW_NUMBER() OVER (PARTITION BY {c_grp} ORDER BY f.C_UDATE DESC NULLS LAST, "
                   f"f.C_ERDAT DESC NULLS LAST, f.C_VER DESC NULLS LAST, f.ARTICLE_NUMBER DESC) = 1")
        c_on = " AND ".join(f"EQUAL_NULL(UPPER(TRIM(TO_VARCHAR({_coal(prior, c)}))), "
                            f"UPPER(TRIM(TO_VARCHAR(cart.{c}))))" for c in ck)
        frm += f" LEFT JOIN ({c_blk}) cart ON {c_on}"
    elif cart_on:
        frm += (f" LEFT JOIN {base.cart_sql()} cart "
                f"ON cart.ST_CD = UPPER(TRIM(TO_VARCHAR({_coal(prior, 'ST_CD')}))) "
                f"AND cart.ARTICLE_NUMBER = TRY_TO_NUMBER(TO_VARCHAR({_coal(prior, 'ARTICLE_NUMBER')}))")
    # No key in hv_sql = nothing sold or held to classify - the formula's NA, not a blank.
    # Kept in ahv_cols order so the projection matches cols; blanked ones sit in ahv_null.
    ahv_sel = [(f'CAST(NULL AS VARCHAR) AS "{c}"' if c not in ahv_live
                else f"COALESCE(ahv.HV, 'NA') AS \"{c}\"" if c.endswith(f"__{AHV_HV}")
                else f'cart.C_ART_STATUS AS "{c}"') for c in ahv_cols]
    sel = ", ".join([f"{_coal([a for a, _s, _cs in parts], c)} AS {c}" for c in join_keys]
                    + [f'{a}."{c}"' for a, _s, cs in parts for c in cs] + plan_null + mplan_null + po_null + live_null + dvs_null
                    + dtw_sel + dtw_null + pv_null + asg_null + aus_null + vnd_null + yrn_null + fit_null + clr_null + gsd_null
                    + rxl_null + ach_null
                    + [f'gd."V_{PV_PERIOD}__{m}"' for m in gd_meas]
                    + gnd_sel + gnd_null + flf_sel + flf_null + ahv_sel + alc_sel + alc_null + adp_sel + adp_null)
    return _finish(f"{with_sql}SELECT {sel} FROM {frm}", keys, cols, defn, saved_conds, d1)


# ══════════════════════════════════════════════════════════════════════════════
# catalogue - what a report can be built from
# ══════════════════════════════════════════════════════════════════════════════
@router.get("/catalogue")
def mis_catalogue(refresh: int = 0):
    """Cached (app/ttl_cache.py, AKS_META_CACHE_TTL_S): every builder open asks for it, and it
    takes no input. refresh=1 bypasses the cache and stores the fresh answer. See
    _mis_catalogue_body."""
    from ..ttl_cache import CACHE, META_TTL_S, make_key
    return CACHE.get_or_compute(make_key("sf-mis-report/catalogue"), _mis_catalogue_body, META_TTL_S,
                                refresh=bool(refresh), cacheable=_catalogue_complete)


def _catalogue_complete(out):
    """Not cached when a sub-read fell back to an empty list (each logs and carries on), so a
    transient failure is retried on the next open rather than served for the whole TTL."""
    return bool(out.get("plants")) and bool(out.get("v2rPlants")) and bool(out.get("liveMonths"))


def _mis_catalogue_body():
    """Everything the builder needs to render its pickers.

    Dimensions are grouped by where they come from, because a flat list of 160 names is unusable:
    a person hunting for CLUSTER thinks "store attribute", not "column 47".
    """
    live_months, live_rdcs, live_state = _live_axis()
    return {
        "dims": {
            "Fact": FACT_DIMS + ["GEN_ART_DESC"],
            "Store master": list(base.STORE_ATTRS) + [base.PLANT_COL, base.FLR_COL],
            "Product master": PROD_DIMS,
            "Allocation (latest ARS run)": [ALC_TYPE_COL],
        },
        "windows": WINDOWS,
        "measures": SALE_MEASURES,
        "stockTags": ALL_STOCK_TAGS,
        "composites": {c: base.COMPOSITE_TAGS[c] for c in base.COMPOSITE_TAGS},
        "rules": list(base.RULE_TAGS),
        # PICKS, with the storage types each one matched. The page names them in the header note:
        # a pick is the same rack under a different storage type per DC, found by pattern, so
        # "which tags am I actually reading" is the one question the column cannot answer itself.
        "picks": {p: base.pick_members(p) for p in base.PICK_TAGS},
        # THE PLANTS UNDER V2R, each with what the master types it and whether it still trades -
        # so the picker can show "DH24 · DC" beside "DP01 · HUB" and offer "the DCs" as one click.
        # Read from the FACT (which plants actually carry V2R stock) joined to the master, never
        # from a list here: a warehouse is reorganised more often than this file is edited.
        "v2rPlants": base.v2r_plants_catalogue(),
        # EVERY PLANT, for the stock-plant pickers. Shipped here rather than fetched per picker:
        # it is one cached read of a 795-row master, and a menu that has to go to Snowflake before
        # it can draw itself is a menu somebody waits for every time they open one.
        "plants": base.all_plants_catalogue(),
        # WHICH PLANT FAMILY EACH TAG BELONGS TO. The builder groups its plant pickers by this, and
        # reading it off the catalogue is what stops a second copy of the prefix rules (ET vs
        # SDC / V2R / V2S vs LQ / LQL / LQB ...) living in JavaScript and drifting from the one in
        # base.plant_family that actually writes the SQL.
        "tagFamily": {t: base.plant_family(t) for t in ALL_STOCK_TAGS if base.plant_family(t)},
        "refMeasures": REF_MEASURES,
        # PO / GRC (PO VARIANT): the KPI names are the labels, as the user wrote them.
        "pvMeasures": PV_MEASURES,
        "pvDates": PV_DATES,
        "pvNote": PV_NOTE,
        "pvPeriod": PV_PERIOD,
        # PLAN STORE LIVE. `liveMonths` is what the view holds NOW - ALL / FWD resolve against
        # it on every run, so the builder lists it to show what those tokens currently mean.
        "liveMeasures": LIVE_MEASURES,
        "liveAuto": [{"id": k, "label": v} for k, v in LIVE_AUTO.items()],
        "liveMonths": [{"id": m, "label": _live_label(m)} for m in live_months],
        "liveRdcs": live_rdcs,
        "liveState": live_state,
        "liveDims": sorted(LIVE_DIMS | LIVE_SCOPE_DIMS),
        "liveNote": LIVE_NOTE,
        # DISP VS SALE, on the same month axis.
        "dvsMeasures": DVS_MEASURE_GROUPS,
        "dvsMonths": [{"id": m, "label": _live_label(m)} for m in _mv_axis("dvs")[0]],
        "dvsNote": DVS_NOTE,
        # AUTO SALE (colour grid), on the same month axis.
        "asgMeasures": ASG_MEASURES,
        "asgMonths": [{"id": m, "label": _live_label(m)} for m in _mv_axis("asg")[0]],
        "asgDims": sorted(LIVE_DIMS | set(ASG_OWN_DIMS) | LIVE_SCOPE_DIMS),
        "asgNote": ASG_NOTE,
        # AUTO SALE LIVE (store x category), on the same month axis.
        "ausMeasures": AUS_MEASURE_GROUPS,
        "ausMonths": [{"id": m, "label": _live_label(m)} for m in _mv_axis("aus")[0]],
        "ausNote": AUS_NOTE,
        # AUTO SALE VENDOR GRID, on the same month axis.
        "vndMeasures": VND_MEASURES,
        "vndMonths": [{"id": m, "label": _live_label(m)} for m in _mv_axis("vnd")[0]],
        "vndNote": VND_NOTE,
        # AUTO SALE YARN GRID, on the same month axis.
        "yrnMeasures": VND_MEASURES,
        "yrnMonths": [{"id": m, "label": _live_label(m)} for m in _mv_axis("yrn")[0]],
        "yrnNote": YRN_NOTE,
        # AUTO SALE FIT GRID, on the same month axis.
        "fitMeasures": VND_MEASURES,
        "fitMonths": [{"id": m, "label": _live_label(m)} for m in _mv_axis("fit")[0]],
        "fitNote": FIT_NOTE,
        # AUTO SALE COLOUR GRID, on the same month axis.
        "clrMeasures": VND_MEASURES,
        "clrMonths": [{"id": m, "label": _live_label(m)} for m in _mv_axis("clr")[0]],
        "clrNote": CLR_NOTE,
        # BUDGET GRID SALE + DISPLAY (COLOUR), on the same month axis.
        "gsdMeasures": GSD_MEASURES,
        "gsdMonths": [{"id": m, "label": _live_label(m)} for m in _mv_axis("gsd_clr")[0]],
        "gsdLevels": [{"id": k, "label": v[4], "dim": v[2]} for k, v in GSD_LEVELS.items()],
        "gsdNote": GSD_NOTE,
        # AUTO SALE (AJAY), on its own month axis.
        "asaMeasures": ASA_MEASURES,
        "asaMonths": [{"id": m, "label": _live_label(m)} for m in _mv_axis("asa_mj")[0]],
        "asaLevels": [{"id": k, "label": v[3], "dim": v[1] or "MAJ_CAT"} for k, v in ASA_LEVELS.items()],
        "asaNote": ASA_NOTE,
        # DAY TREND WINDOWS - fixed families, no axis.
        "dtwMeasures": DTW_MEASURE_GROUPS,
        "dtwNote": DTW_NOTE,
        "flfMeasures": FLF_MEASURE_GROUPS,
        "flfNote": FLF_NOTE,
        # Report trend (TR_) - per report: its section label, note and KPI groups.
        "dctrSets": {k: [{"label": ts["label"], "note": ts["note"], "measures": ts["groups"],
                          "prefix": ts["prefix"], "key": ts["key"]} for ts in v]
                     for k, v in TREND_SETS.items()},
        "dctrSlugs": sorted(DCTR_SLUGS),
        # RXL - windowed like sale, plus the two calendar-month readings.
        "rxlMeasures": {"Over the sale windows": RXL_WIN_MEASURES,
                        "Calendar month of the To date": RXL_CM_MEASURES},
        "rxlNote": RXL_NOTE,
        "rxlPeriod": RXL_PERIOD,
        # SALE ACH - run rate vs the Plan Store Live month budget, per anchor.
        "achMeasures": {"Month-to-date vs sale budget": ACH_MEASURES},
        "achNote": ACH_NOTE,
        # GND - gondola actuals and the division's floor fixtures, enrich-only.
        "gndMeasures": {"Gondola (latest entry)": GND_MEASURES[:2],
                        "Space-plan floors of the division": GND_MEASURES[2:]},
        "gndNote": GND_NOTE,
        "ahvMeasures": {"Generic article vs category GP-PSF": [AHV_HV],
                        "Store x variant markdown (ZDISC_ARTL)": [AHV_CART]},
        "ahvNote": AHV_NOTE,
        # ALLOCATION - the latest ARS run, store x gen article x colour, enrich-only.
        "alcMeasures": ALC_MEASURE_GROUPS,
        "alcNote": ALC_NOTE,
        # ALLOC DISP - VW_ALLOC_DESP_CUR_MONTH, current month, store x category, enrich-only.
        "adpMeasures": ADP_MEASURE_GROUPS,
        "adpNote": ADP_NOTE,
    }


# ══════════════════════════════════════════════════════════════════════════════
# definitions - list / save / delete
# ══════════════════════════════════════════════════════════════════════════════
class SaveReq(BaseModel):
    report_id: Optional[str] = None      # absent = create
    name: str
    slug: Optional[str] = None
    description: Optional[str] = None
    definition: dict
    is_shared: bool = False
    # Whether it gets a tab under MIS. Separate from is_shared: one decides who may see it, the
    # other where it is listed.
    show_in_sidebar: bool = True
    user: Optional[str] = None


def _slugify(name):
    s = re.sub(r"[^a-z0-9]+", "-", str(name).lower()).strip("-")[:60]
    return s or "report"


def _who(u):
    return (str(u or "").strip() or "unknown")[:120]


# Reports saved before 03-Dec-2026 carry CREATED_BY 'unknown' (the browser never sent a real name).
# They stay editable, and listed, for everyone who may manage reports; new ones belong to their
# real author (the API now always passes the signed-in user - security review 03-Dec-2026).
LEGACY_OWNER = "unknown"


def _may_edit(owner, me) -> bool:
    return owner == me or owner == LEGACY_OWNER


def _row_to_def(r):
    raw = r[4]
    return {"reportId": r[0], "slug": r[1], "name": r[2], "description": r[3],
            # Migrated on the way out too, so the editor shows a renamed condition rather than a
            # row it cannot match to its catalogue. The stored JSON is untouched until the next save.
            "definition": _migrate_def(json.loads(raw) if isinstance(raw, str) else (raw or {})),
            "isShared": bool(r[5]), "createdBy": r[6],
            "createdAt": base._fmt_str(r[7]), "updatedAt": base._fmt_str(r[8]),
            # Derived, not stored: _view_name is the ONE place the slug -> identifier rule lives
            # (dashes and every other non-identifier char to underscores, upper, capped at 100).
            # The UI shows this so you can paste it straight into a worksheet, and deriving it here
            # rather than in JS keeps the app's label and the view that actually exists from drifting.
            # Best-effort publish means the view may not exist yet; the name is still what it WOULD be.
            "view": _view_name(r[1]),
            # Defaults TRUE for a row written before the column existed.
            "showInSidebar": True if len(r) < 10 or r[9] is None else bool(r[9])}


@router.get("/reports")
def mis_list(user: Optional[str] = None):
    """Shared reports, plus this user's own private ones."""
    me = _who(user)
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(f"""SELECT REPORT_ID, SLUG, NAME, DESCRIPTION, TO_VARCHAR(DEF_JSON),
                               IS_SHARED, CREATED_BY, CREATED_AT, UPDATED_AT, SHOW_IN_SIDEBAR
                          FROM {DEF_TBL}
                         WHERE IS_DELETED = FALSE
                           AND (IS_SHARED = TRUE OR CREATED_BY IN ({base._q(me)}, 'unknown'))
                         ORDER BY NAME""")
        return {"reports": [_row_to_def(r) for r in cur.fetchall()]}
    finally:
        conn.close()


# ══════════════════════════════════════════════════════════════════════════════
# Every saved report is also published as a SILVER view
#
# WHY A VIEW AND NOT A TABLE. A table would be a snapshot, and a snapshot of a report whose whole
# premise is "never drifts from its source" is a contradiction - it is exactly what the RPT_* tables
# in MIS_REPORTS already are. A view stores only the SQL, costs nothing until read, and answers from
# the live facts every time.
#
# WHY THE ANCHOR IS AN EXPRESSION. A view takes no parameters. Baking today's date in would freeze
# the view on its creation day, so the anchor is SQL - the last day of the previous month, the
# month-end close - and the view re-resolves it on every read. It therefore rolls over by itself on
# the 1st of each month with nothing scheduled and nothing to forget.
#
# BEST EFFORT, DELIBERATELY. A view that fails to publish must not fail the save: the definition is
# the thing of record, and the report goes on working through the app either way. Failures are logged
# and returned in `view` so the caller can see them; they are never raised.
VIEW_SCHEMA = "V2RETAIL.SILVER"


def _view_name(slug):
    """VW_MIS_<slug>, with dashes to underscores - a slug is URL-shaped, an identifier is not."""
    ident = re.sub(r"[^A-Za-z0-9_]", "_", str(slug or "").strip().lower()).upper()[:100]
    return f"{VIEW_SCHEMA}.VW_MIS_{ident}"


# Views read by article rather than whole: published in the form a WHERE can reach into.
FAST_VIEW_SLUGS = {"st-mj-var-art-retail"}


def _view_sql(defn, fast=False):
    """The report's SQL with a self-resolving month-end anchor, and its saved conditions.

    The conditions have to be in here too. `filters` already were - build_sql puts them in the
    inner scan - but col_filters were not, so a report narrowed to seven stores published a view
    holding every store, and the two disagreed about what the report meant. A view is the one copy
    nobody re-runs to check.
    """
    sql, _keys, cols = build_sql({**defn, "_stack": True} if fast else defn, None, None, anchor_sql=base.MONTH_END_ANCHOR_SQL)
    if fast:
        sql = prune_moves(sql)
    where = _col_where_sql(cols, defn.get("col_filters"))
    return f"SELECT * FROM ({sql}){where}" if where else sql


def _sync_view(cur, slug, defn, old_slug=None):
    """CREATE OR REPLACE the report's view, dropping the previous name after a rename.

    The drop comes SECOND on purpose: if the create fails, the old view is still standing and still
    correct, rather than the rename having deleted the only working copy.
    """
    name = _view_name(slug)
    try:
        fast = str(slug).lower() in FAST_VIEW_SLUGS
        defn = {**defn, "_slug": str(slug).strip().lower()}
        cur.execute(f"CREATE OR REPLACE VIEW {name}{' COPY GRANTS' if fast else ''} AS {_view_sql(defn, fast)}")
        cur.execute(f"COMMENT ON VIEW {name} IS "
                    f"{base._q('Auto-published from BRONZE.MIS_REPORT_DEF slug ' + str(slug) + '. Anchored on the LAST DAY OF THE PREVIOUS MONTH, resolved at read time, so it rolls over by itself. Edit the report in the app - do not ALTER this view, it is replaced on every save.')}")
        if old_slug and str(old_slug).lower() != str(slug).lower():
            try:
                cur.execute(f"DROP VIEW IF EXISTS {_view_name(old_slug)}")
            except Exception as e:
                logger.warning("[mis-report] view rename left %s behind: %s", old_slug, e)
        logger.info("[mis-report] published view %s", name)
        return {"view": name, "ok": True}
    except Exception as e:
        logger.warning("[mis-report] could not publish view %s: %s", name, e)
        return {"view": name, "ok": False, "error": str(e)[:300]}


def _drop_view(cur, slug):
    name = _view_name(slug)
    try:
        cur.execute(f"DROP VIEW IF EXISTS {name}")
        logger.info("[mis-report] dropped view %s", name)
        return {"view": name, "ok": True}
    except Exception as e:
        logger.warning("[mis-report] could not drop view %s: %s", name, e)
        return {"view": name, "ok": False, "error": str(e)[:300]}


@router.post("/dtw/refresh")
def mis_dtw_refresh():
    """Rebuild the Day Trend window copy now - the manual repair; runs normally happen by themselves
    (_dtw_kick) once a newer stock day is loaded."""
    conn = base._conn()
    try:
        return dtw_refresh(conn.cursor())
    finally:
        conn.close()


@router.post("/flf/refresh")
def mis_flf_refresh():
    """Rebuild the Store floor family copy (ST-FLR-TR) now - the manual repair, as /dtw/refresh."""
    conn = base._conn()
    try:
        return flf_refresh(conn.cursor())
    finally:
        conn.close()


@router.post("/publish-live")
def mis_publish_live():
    """Republish the view of every report carrying Plan Store Live columns.

    Called by the Plan Store Live Sync (planning-service planStoreLive.js) once the snapshot is
    rebuilt. A published view's columns are fixed at CREATE, so without this a month the Sync adds
    would reach the grid and the exports but never the SILVER view. fresh=True re-reads the month
    list first, so the views are built against the snapshot that was just written."""
    _live_axis(fresh=True)
    _mv_axis("dvs", fresh=True)
    _mv_axis("asg", fresh=True)
    _mv_axis("aus", fresh=True)
    _mv_axis("vnd", fresh=True)
    _mv_axis("yrn", fresh=True)
    _mv_axis("fit", fresh=True)
    _mv_axis("clr", fresh=True)
    _mv_axis("gsd_clr", fresh=True)
    _mv_axis("asa_mj", fresh=True)
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(f"SELECT SLUG, DEF_JSON FROM {DEF_TBL} WHERE COALESCE(IS_DELETED, FALSE) = FALSE")
        out = []
        for slug, dj in cur.fetchall():
            try:
                defn = _clean_def(json.loads(dj) if dj else {})
            except HTTPException:
                continue
            if (defn.get("live_measures") or defn.get("dvs_measures")
                    or defn.get("asg_measures") or defn.get("aus_measures")
                    or defn.get("vnd_measures") or defn.get("yrn_measures")
                    or defn.get("fit_measures")
                    or defn.get("clr_measures")
                    or defn.get("gsd_measures")
                    or defn.get("asa_measures")):
                out.append({"slug": slug, **_sync_view(conn.cursor(), slug, defn)})
        return {"views": out}
    finally:
        conn.close()
        # A saved definition changed: drop cached /values and /catalogue answers built on it.
        from ..ttl_cache import CACHE as _CACHE
        _CACHE.invalidate("sf-mis-report/")


@router.post("/reports")
def mis_save(req: SaveReq):
    name = str(req.name or "").strip()[:120]
    if not name:
        raise HTTPException(400, "name is required")
    defn = _clean_def(req.definition)
    me = _who(req.user)
    slug = str(req.slug or "").strip().lower() or _slugify(name)
    if not _SLUG_RE.match(slug):
        raise HTTPException(400, f"the URL must be lowercase letters, digits and dashes (got '{slug}')")

    conn = base._conn()
    try:
        cur = conn.cursor()
        rid = str(req.report_id or "").strip()
        if rid and not _ID_RE.match(rid):
            raise HTTPException(400, "bad report_id")

        # The slug is the URL, so it must be unique among the living. Checked here because
        # Snowflake has no unique constraint to lean on.
        cur.execute(f"SELECT REPORT_ID FROM {DEF_TBL} WHERE IS_DELETED = FALSE "
                    f"AND SLUG = {base._q(slug)}")
        clash = [r[0] for r in cur.fetchall() if r[0] != rid]
        if clash:
            raise HTTPException(400, f"a report with the URL '{slug}' already exists")

        payload = base._q(json.dumps(defn))
        shared = "TRUE" if req.is_shared else "FALSE"
        in_bar = "TRUE" if req.show_in_sidebar else "FALSE"
        if rid:
            # Only the creator may edit. Without this, one person's saved definition could be
            # rewritten under another's name and nobody would know which numbers moved.
            cur.execute(f"SELECT CREATED_BY, SLUG FROM {DEF_TBL} WHERE REPORT_ID = {base._q(rid)} "
                        f"AND IS_DELETED = FALSE")
            row = cur.fetchone()
            if not row:
                raise HTTPException(404, "report not found")
            old_slug = row[1]
            if not _may_edit(row[0], me):
                raise HTTPException(403, f"'{row[0]}' created this report; only they can change it")
            cur.execute(f"""UPDATE {DEF_TBL}
                               SET NAME = {base._q(name)}, SLUG = {base._q(slug)},
                                   DESCRIPTION = {base._q(str(req.description or '')[:1000])},
                                   DEF_JSON = PARSE_JSON({payload}),
                                   IS_SHARED = {shared}, SHOW_IN_SIDEBAR = {in_bar},
                                   UPDATED_BY = {base._q(me)}, UPDATED_AT = CURRENT_TIMESTAMP()
                             WHERE REPORT_ID = {base._q(rid)}""")
        else:
            old_slug = None
            rid = uuid.uuid4().hex[:32]
            cur.execute(f"""INSERT INTO {DEF_TBL}
                              (REPORT_ID, SLUG, NAME, DESCRIPTION, DEF_JSON, IS_SHARED,
                               SHOW_IN_SIDEBAR, CREATED_BY)
                            SELECT {base._q(rid)}, {base._q(slug)}, {base._q(name)},
                                   {base._q(str(req.description or '')[:1000])},
                                   PARSE_JSON({payload}), {shared}, {in_bar}, {base._q(me)}""")
        logger.info("[mis-report] saved %s (%s) by %s", name, slug, me)
        view = _sync_view(cur, slug, defn, old_slug)
        return {"reportId": rid, "slug": slug, "name": name, "definition": defn, **view}
    finally:
        conn.close()
        # A saved definition changed: drop cached /values and /catalogue answers built on it.
        from ..ttl_cache import CACHE as _CACHE
        _CACHE.invalidate("sf-mis-report/")


@router.delete("/reports/{report_id}")
def mis_delete(report_id: str, user: Optional[str] = None):
    if not _ID_RE.match(report_id):
        raise HTTPException(400, "bad report_id")
    me = _who(user)
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(f"SELECT CREATED_BY, SLUG FROM {DEF_TBL} WHERE REPORT_ID = {base._q(report_id)} "
                    f"AND IS_DELETED = FALSE")
        row = cur.fetchone()
        if not row:
            raise HTTPException(404, "report not found")
        if not _may_edit(row[0], me):
            raise HTTPException(403, f"'{row[0]}' created this report; only they can delete it")
        # Soft delete: a shared report someone has bookmarked should stop appearing without its
        # definition evaporating, and a mis-click should be recoverable.
        cur.execute(f"UPDATE {DEF_TBL} SET IS_DELETED = TRUE, UPDATED_BY = {base._q(me)}, "
                    f"UPDATED_AT = CURRENT_TIMESTAMP() WHERE REPORT_ID = {base._q(report_id)}")
        # The VIEW is dropped for real, though. A soft-deleted report vanishes from the app, so a
        # view still answering under its name would be a dataset nobody can see the definition of -
        # and re-saving the report republishes it, so nothing is lost that a restore would want.
        view = _drop_view(cur, row[1])
        return {"deleted": report_id, **view}
    finally:
        conn.close()
        # A saved definition changed: drop cached /values and /catalogue answers built on it.
        from ..ttl_cache import CACHE as _CACHE
        _CACHE.invalidate("sf-mis-report/")


@router.get("/defs")
def mis_defs(slugs: str = ""):
    """Name + definition for a list of slugs, in the order asked, by URL rather than by owner.

    The multi-report workbook needs each report's NAME (the sheet tab) and GROUP-BY (the columns
    that stay text, so a plant code 0001 is not written as the number 1) before it streams a row.
    /run with limit 1 would give both, but at the price of a full Snowflake aggregation per report
    just to read a definition; /reports filters by owner, and a schedule has no user. This is one
    read of the definition table. An unknown slug is simply absent - the caller reports it."""
    want = [s.strip().lower() for s in str(slugs or "").split(",") if s.strip()][:100]
    if not want:
        return {"reports": []}
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(f"""SELECT REPORT_ID, SLUG, NAME, DESCRIPTION, TO_VARCHAR(DEF_JSON),
                               IS_SHARED, CREATED_BY, CREATED_AT, UPDATED_AT, SHOW_IN_SIDEBAR
                          FROM {DEF_TBL}
                         WHERE IS_DELETED = FALSE
                           AND SLUG IN ({", ".join(base._q(s) for s in want)})""")
        got = {r[1]: _row_to_def(r) for r in cur.fetchall()}
        return {"reports": [got[s] for s in want if s in got]}
    finally:
        conn.close()


def _load_def(cur, slug):
    cur.execute(f"""SELECT REPORT_ID, SLUG, NAME, DESCRIPTION, TO_VARCHAR(DEF_JSON),
                           IS_SHARED, CREATED_BY, CREATED_AT, UPDATED_AT, SHOW_IN_SIDEBAR
                      FROM {DEF_TBL} WHERE IS_DELETED = FALSE AND SLUG = {base._q(slug)}""")
    row = cur.fetchone()
    if not row:
        raise HTTPException(404, f"no report with the URL '{slug}'")
    return _row_to_def(row)


class DatedSqlReq(BaseModel):
    slug: str
    as_of: str


@router.post("/dated-sql")
def mis_dated_sql(req: DatedSqlReq):
    """The report's VIEW shape, but for ONE chosen day instead of the self-resolving month-end.

    For planning-service's AKS Master Data snapshots (routes/akash/varStockSnap.js), which let a
    person pick the as-of date and store a copy per date. Same shape the view has - wide, DT dropped
    from the grouping, the saved conditions applied - so a dated copy and the view's copy hold the
    same columns. Only the SQL is returned; the caller runs its own CTAS on its own warehouse.
    """
    conn = base._conn()
    try:
        cur = conn.cursor()
        d = _load_def(cur, str(req.slug).strip().lower())
    finally:
        conn.close()
    defn = _clean_def(d["definition"])
    defn = {**defn, "group_by": [c for c in defn["group_by"] if c != "DT"], "layout": "horizontal",
            "_slug": str(req.slug).strip().lower()}
    sql, _keys, cols = build_sql(defn, req.as_of, req.as_of)
    where = _col_where_sql(cols, defn.get("col_filters"))
    return {"name": d.get("name"), "columns": cols,
            "sql": f"SELECT * FROM ({sql}){where}" if where else sql}


# ══════════════════════════════════════════════════════════════════════════════
# run
# ══════════════════════════════════════════════════════════════════════════════
class RunReq(BaseModel):
    slug: Optional[str] = None
    definition: Optional[dict] = None     # unsaved, for the builder's live preview
    # Chosen on the report page for this run only - one store and all its maj-cats, one maj-cat
    # across every store, a handful of stores. NEVER written back to the saved definition: a
    # filter someone applied to look at one store must not silently become what the report means
    # for everyone else, or for the schedules that dump it.
    filters: Optional[dict] = None
    # /values only: which column to list. Its own field rather than smuggled through filters,
    # which would read as "filter on this" and mean the opposite.
    column: Optional[str] = None
    # /values only: several columns at once, for a COMBINATION split. Returns the pairs that
    # actually occur - ST_CD + MAJ_CAT is the maj-cats each store really sold, not every store
    # crossed with every maj-cat, which would ask for thousands of empty files.
    columns: Optional[List[str]] = None
    # /values only: also return how many rows each combination fills in the export, as `counts`
    # beside `combos`. The packed folder dump fills files with WHOLE level values up to Excel's
    # row ceiling and needs the sizes before it writes anything.
    with_counts: Optional[bool] = None
    from_date: str
    to_date: str
    page: int = 1
    limit: int = 200
    sort_col: Optional[str] = None
    sort_dir: Optional[str] = None
    # The grid header's Excel-style conditions - [{col, op, v1, v2}] - for THIS run only, same as
    # `filters`. A ">= 100" on a measure has to be applied AFTER the aggregation, so these are a
    # separate field rather than more entries in `filters`, which the engine puts in the inner scan.
    col_filters: Optional[List[dict]] = None
    # "horizontal" | "vertical" | "period", for THIS run only - the toggle above the grid. Never
    # written back to the saved definition, exactly like `filters`: somebody turning a report on
    # its side to read it must not change what that report means for everyone else, or for the
    # schedule that dumps it overnight. The report's own saved layout is what it opens as.
    layout: Optional[str] = None
    # /export only: output columns to sort on FIRST, ahead of the report's own keys. The folder
    # dump's level split asks for its levels here so ONE export comes back with each level value's
    # rows contiguous, and planning-service cuts the files out of that single stream. It used to
    # send one export per value instead - ~100 queries a run, each re-reading the full date range
    # (a 13-month window, ~50% of DAY_WISE_ST_VAR_SALE's partitions) to keep ~1% of it. That was
    # the largest single line on AKS_WH_L's bill (36 cr/week, Nov-2026 review).
    order_first: Optional[List[str]] = None
    # /export only: read the report's stored snapshot (routes/mis_snapshot.py) instead of
    # re-aggregating, WHEN a fresh one exists - /export never builds one itself, because a build can
    # outlast the export's 30-minute limit. The Dump Scheduler builds it first through /snapshot.
    # Without a snapshot the export runs live exactly as before.
    use_snapshot: Optional[bool] = None
    # /export-unload only: one file per combination of these output columns; empty = one file.
    split_by: Optional[List[str]] = None
    # The report page's "Rows by" chips (components/ReportToolbar.jsx, 30-Nov-2026): the saved
    # report's own grouping columns, reordered or with some removed, for THIS run only - never
    # written back, exactly like `filters` and `layout`. Only a subset of the SAVED group_by is
    # accepted, so a viewer can roll a report up or change its row order but never reach a column
    # the report was not built on.
    group_by: Optional[List[str]] = None


def _resolve(cur, req):
    """The definition to run: an unsaved one, or a saved one plus this run's own filters."""
    def _lay(defn):
        # An unrecognised value is ignored rather than defaulted, so a stale client cannot flip a
        # vertical report back to wide by sending "" - only an explicit choice moves it.
        v = str(req.layout or "").strip().lower()
        return {**defn, "layout": v} if v in LAYOUTS else defn

    if req.definition is not None:
        pv = _lay(_clean_def(req.definition))
        if req.slug:                       # the editor previewing a saved report keeps its own extras
            pv = {**pv, "_slug": str(req.slug).strip().lower()}
        return {"name": "Preview", "definition": pv}
    if not req.slug:
        raise HTTPException(400, "either slug or definition is required")
    d = _load_def(cur, str(req.slug).strip().lower())
    defn = _clean_def(d["definition"])
    if req.filters:
        # The run's filters go THROUGH _clean_def, so a column outside the catalogue is dropped
        # rather than reaching SQL - the same guarantee a saved definition gets.
        # ref_measures and plan_measures ride along even though only ["filters"] is read back:
        # _clean_def rejects a definition with no measures of any kind, so a REF-ONLY or
        # PLAN-ONLY report (windows plus one of those lists, no sale measures, no tags) would
        # fail this probe on the way to being filtered.
        extra = _clean_def({"group_by": defn["group_by"], "windows": defn["windows"],
                            "measures": defn["measures"], "stock_tags": defn["stock_tags"],
                            "ref_measures": defn.get("ref_measures") or [],
                            "plan_measures": defn.get("plan_measures") or [],
                            "plan_months": defn.get("plan_months") or [],
                            "month_measures": defn.get("month_measures") or [],
                            "grc_measures": defn.get("grc_measures") or [],
                            "po_measures": defn.get("po_measures") or [],
                            "pv_measures": defn.get("pv_measures") or [],
                            "live_measures": defn.get("live_measures") or [],
                            "live_months": defn.get("live_months") or [],
                            "dvs_measures": defn.get("dvs_measures") or [],
                            "dvs_months": defn.get("dvs_months") or [],
                            "asg_measures": defn.get("asg_measures") or [],
                            "asg_months": defn.get("asg_months") or [],
                            "aus_measures": defn.get("aus_measures") or [],
                            "aus_months": defn.get("aus_months") or [],
                            "vnd_measures": defn.get("vnd_measures") or [],
                            "vnd_months": defn.get("vnd_months") or [],
                            "yrn_measures": defn.get("yrn_measures") or [],
                            "yrn_months": defn.get("yrn_months") or [],
                            "fit_measures": defn.get("fit_measures") or [],
                            "fit_months": defn.get("fit_months") or [],
                            "clr_measures": defn.get("clr_measures") or [],
                            "clr_months": defn.get("clr_months") or [],
                            "gsd_measures": defn.get("gsd_measures") or [],
                            "gsd_months": defn.get("gsd_months") or [],
                            "gsd_levels": defn.get("gsd_levels") or [],
                            "asa_measures": defn.get("asa_measures") or [],
                            "asa_months": defn.get("asa_months") or [],
                            "asa_levels": defn.get("asa_levels") or [],
                            "rxl_measures": defn.get("rxl_measures") or [],
                            "ach_measures": defn.get("ach_measures") or [],
                            "gnd_measures": defn.get("gnd_measures") or [],
                            "flf_measures": defn.get("flf_measures") or [],
                            "ahv_measures": defn.get("ahv_measures") or [],
                            "alc_measures": defn.get("alc_measures") or [],
                            "adp_measures": defn.get("adp_measures") or [],
                            "filters": req.filters})["filters"]
        # A saved filter and a run filter on the same column INTERSECT rather than replace: the
        # report's own scope is part of what it means, and a viewer must not be able to widen it.
        merged = dict(defn["filters"])
        for k, v in extra.items():
            merged[k] = ([x for x in v if x in set(merged[k])] if k in merged else v)
        defn = {**defn, "filters": merged}
    gb = getattr(req, "group_by", None)
    saved = list(defn["group_by"])
    d["saved_group_by"] = saved
    if gb:
        pick = [c for c in dict.fromkeys(str(x) for x in gb) if c in saved]
        if pick and pick != saved:
            defn = {**defn, "group_by": pick}
    # _slug is never saved (_clean_def drops it); it is how build_sql adds a report's own extras.
    d["definition"] = {**_lay(defn), "_slug": str(req.slug).strip().lower()}
    return d


def _cancel_conn():
    """The session used to CANCEL a query, never to run one.

    Deliberately the READ warehouse. A cancel issued on the warehouse that is jammed would
    queue behind the very pile-up it was sent to clear - which is the one way this could make
    things worse instead of better.
    """
    return get_sf_read_connection()


def _mis_values_body(req: RunReq, guard):
    """The distinct values of one column - or the distinct COMBINATIONS of several.

    Asks the engine for a throwaway definition grouped on those columns alone - one row per value
    or per combination, which is cheap - rather than pulling the whole report and reducing it
    client-side. `columns` drives a combination split: the pairs returned are the ones that occur
    in the data, so a caller writing one file per pair never asks for a file that would be empty.
    """
    want = req.columns if req.columns else [req.column]
    cols_in = []
    for c in (want or []):
        c = str(c or "").strip().upper()
        if c not in DIM_COLS:
            raise HTTPException(400, f"'{c}' is not a column this report can filter on")
        if c not in cols_in:
            cols_in.append(c)
    if not cols_in:
        raise HTTPException(400, "column (or columns) is required")
    conn = base._conn()
    try:
        cur = conn.cursor()
        # `filters` travels into _resolve here on purpose: the folder dump asks for the level
        # combinations of an ALREADY-scoped definition, and combinations from outside that scope
        # would each cost an empty file. The report page's menu sends none, so its tick-lists
        # stay complete.
        meta = _resolve(cur, RunReq(slug=req.slug, definition=req.definition,
                                    filters=req.filters,
                                    from_date=req.from_date, to_date=req.to_date))
        defn = meta["definition"]
        # The definition's own SCOPE is kept, unlike its columns: a report scoped to one division
        # must not offer values from outside it, and a split that planned one would only write files
        # the export then comes back empty from. What is deliberately NOT applied is the per-run
        # header filter - a tick-list that hid the values you had just unticked would leave no way
        # to tick them back on, so callers that want that narrowing send the filters themselves.
        #
        # Scope is BOTH of the definition's condition fields. `filters` alone was not enough: the
        # report editor writes "ST_CD Equals HB05" as a col_filter, so a report narrowed to seven
        # stores still offered all 600 in its tick-list - the grid was filtered and the menu above
        # it was not, which reads as the conditions having been ignored.
        #
        # Only conditions on DIMENSIONS can be honoured. This probe is grouped on the picked columns
        # with one throwaway measure, so a condition on S_MTD__SALE_V names a column it does not
        # produce and _col_where drops it - the tick-list is then a little wider than the result,
        # which is the safe direction to be wrong in.
        scope = [f for f in (defn.get("col_filters") or [])
                 if str(f.get("col") or "").strip().upper() in DIM_COLS]
        # Their columns join the grouping, or _col_where would drop them for the same reason.
        grp = list(cols_in)
        for f in scope:
            c = str(f["col"]).strip().upper()
            if c not in grp:
                grp.append(c)
        # A DISTINCT over dimension values only, so every measure block is stripped - Day Ref, the
        # sale plan and the month plan would each add a scan that is paid for and thrown away.
        # HORIZONTAL whatever the report displays as: turning it on its side would multiply every
        # value by the measure count and then throw the duplicates away - and `scope` names wide
        # columns, which _col_where would drop.
        #
        # WHICH FACT IS SCANNED FOLLOWS THE REPORT, and that is why there can be two probes. The
        # universe used to be the SALE fact alone, so a value with stock and no sale could not be
        # offered: the 15xx article types (DIVISION FA/CO - fixtures, UPS units, pamphlets, screws)
        # are stocked in every store and have never been billed once, so a stock report's ART TYPE
        # panel showed 41 of the master's 95 and silently hid them. The report itself WOULD have
        # returned those rows - the blocks are stitched with FULL OUTER JOIN precisely so the
        # stock-no-sale population survives - so the menu was narrower than its own query.
        #
        # Sale measures therefore ask for the sale probe, stock tags for the stock probe, and a
        # report with both gets both, UNIONed: the dimension-side reading of that FULL OUTER. A
        # definition with neither - a new report, or one carrying only plan columns - keeps the
        # sale probe, which is what it has always done.
        tags = [t for t in (defn.get("stock_tags") or []) if t in ALL_STOCK_TAGS]
        shapes = []
        if defn.get("measures") or not tags:
            shapes.append({"windows": ["TD"], "measures": ["SALE_V"], "stock_tags": []})
        if tags:
            # No windows and no measures IS the stock-only shape, which _clean_def allows for this
            # exact reason - build_sql then emits the stock block and no `daily` CTE at all. ALL
            # the tags, not the first: they are one scan of the stock fact under a KPI filter, so
            # narrowing to one would drop values and save nothing.
            shapes.append({"windows": [], "measures": [], "stock_tags": tags})
        sel = ", ".join(f'"{c}"' for c in cols_in)
        order = ", ".join(str(i + 1) for i in range(len(cols_in)))
        if req.with_counts:
            return _mis_value_counts(cur, guard, req, defn, cols_in, scope, sel, order)
        selects = []
        for shape in shapes:
            probe = {**defn, "group_by": grp, "ref_measures": [], "plan_measures": [],
                     "plan_months": [], "month_measures": [],
                     # GRC and PO are stripped for the same reason every other block is: this
                     # probe asks which VALUES a dimension takes, and the answer must not depend
                     # on which measure blocks the report happens to carry - a PO-only report
                     # would otherwise offer only the plants that have an open order.
                     "grc_measures": [], "po_measures": [], "pv_measures": [],
                     "live_measures": [], "live_months": [],
                     "dvs_measures": [], "dvs_months": [], "dtw_measures": [], "flf_measures": [],
                     "ahv_measures": [],
                     "asg_measures": [], "asg_months": [],
                     "aus_measures": [], "aus_months": [],
                     "vnd_measures": [], "vnd_months": [],
                     "yrn_measures": [], "yrn_months": [],
                     "fit_measures": [], "fit_months": [],
                     "clr_measures": [], "clr_months": [], "gsd_measures": [], "gsd_months": [], "gsd_levels": [],
                     "asa_measures": [], "asa_months": [], "asa_levels": [],
                     "rxl_measures": [],
                     "filters": defn.get("filters") or {}, "layout": "horizontal", **shape}
            sql, _keys, cols = build_sql(_clean_def(probe), req.from_date, req.to_date)
            selects.append(f"SELECT DISTINCT {sel} FROM ({sql}){_col_where_sql(cols, scope)}")
        # UNION, not UNION ALL: the two probes overlap on everything that both sold and stocked.
        # Wrapped before the ORDER BY so the sort reads the whole union rather than binding to its
        # last leg.
        guard.execute(cur, f"SELECT * FROM ({' UNION '.join(selects)}) ORDER BY {order}")
        rows = [[base._fmt_str(v) for v in r] for r in cur.fetchall()]
        # `column`/`values` stay for the single-column callers (the filter pickers); `combos` is
        # the shape a multi-column split reads.
        out = {"columns": cols_in, "combos": rows}
        if len(cols_in) == 1:
            out.update({"column": cols_in[0], "values": [r[0] for r in rows]})
        return out
    finally:
        conn.close()


def _mis_value_counts(cur, guard, req, defn, cols_in, scope, sel, order):
    """The combinations WITH the number of export rows each one fills.

    Unlike the plain values probe this runs the REAL report, every block included: a plan-only or
    PO-only row is a row in the file too, and the caller packs files against Excel's ceiling, so a
    count from the sale/stock probes alone could come in low and overflow a file. Only the
    dimension conditions are applied - a condition on a measure can only remove rows, so the count
    is an upper bound, which is the safe direction for a ceiling.

    A turned layout gives every group one row per measure (vertical) or per period, so the count
    is multiplied by that fan-out.
    """
    snapped = _value_counts_from_snapshot(cur, guard, req, defn, cols_in, sel, order)
    if snapped is not None:
        return snapped
    full = _clean_def({**defn, "layout": "horizontal"})
    sql, _keys, cols = build_sql(full, req.from_date, req.to_date)
    missing = [c for c in cols_in if c not in cols]
    if missing:
        raise HTTPException(400, f"{', '.join(missing)} is not one of this report's own columns, "
                                 f"so it cannot size a split")
    fan = 1
    lay = _layout_of(defn)
    if lay == "vertical":
        fan = max(1, len(_vertical_rows(defn)))
    elif lay == "period":
        fan = max(1, len(_period_plan(defn)[2]))
    guard.execute(cur, f"SELECT {sel}, COUNT(*) FROM ({sql}){_col_where_sql(cols, scope)} "
                       f"GROUP BY {order} ORDER BY {order}")
    n = len(cols_in)
    combos, counts = [], []
    for r in cur.fetchall():
        combos.append([base._fmt_str(v) for v in r[:n]])
        counts.append(int(r[n] or 0) * fan)
    return {"columns": cols_in, "combos": combos, "counts": counts}


def _value_counts_from_snapshot(cur, guard, req, defn, cols_in, sel, order):
    """_mis_value_counts read off the dump's stored snapshot (use_snapshot), or None to run live.

    The packed dump sizes its files with these counts, and the live count above IS the horizontal
    report's rows under the dimension conditions - which is what the snapshot of a horizontal report
    holds. So the same conditions over the snapshot give the same numbers without re-aggregating.
    A turned layout is left live: its snapshot already carries the saved measure conditions, which
    the live upper-bound count does not, and the packing must not move.

    Dimension conditions come from the definition AND the request: the dump narrows a shared,
    all-divisions snapshot to its own division through col_filters (only dimension ones are sent).
    """
    if not req.use_snapshot or _is_turned(defn):
        return None
    try:
        sql, _keys, cols = build_sql(defn, req.from_date, req.to_date,
                                     saved_conds=defn.get("col_filters"))
        if any(c not in cols for c in cols_in):
            return None
        snap = _snap.existing(cur, sql)
    except Exception as e:  # noqa: BLE001 - no snapshot just means the live count, as before
        logger.warning("[mis-values] snapshot lookup failed, counting live: %s", e)
        return None
    if not snap:
        return None
    conds = [f for f in _merged_conds(defn, req.col_filters)
             if str(f.get("col") or "").strip().upper() in DIM_COLS]
    guard.execute(cur, f"SELECT {sel}, COUNT(*) FROM {snap}{_col_where_sql(cols, conds)} "
                       f"GROUP BY {order} ORDER BY {order}")
    n = len(cols_in)
    combos, counts = [], []
    for r in cur.fetchall():
        combos.append([base._fmt_str(v) for v in r[:n]])
        counts.append(int(r[n] or 0))
    return {"columns": cols_in, "combos": combos, "counts": counts}


@router.post("/values")
async def mis_values(req: RunReq, request: Request):
    """See _mis_values_body. Async only so the disconnect can be watched while the body
    blocks in a worker thread - see app/sf_cancel.py for why that matters.

    Cached on the WHOLE request body (app/ttl_cache.py, AKS_VALUES_CACHE_TTL_S); ?refresh=1
    bypasses. Only a dict answer is stored - an error raises, a disconnect returns a 499 Response."""
    from ..ttl_cache import CACHE, VALUES_TTL_S, is_refresh, make_key
    key = make_key("sf-mis-report/values", req)
    if not is_refresh(request.query_params.get("refresh")):
        hit, val = CACHE.get(key)
        if hit:
            return val
    out = await sf_cancel.guarded(
        request, lambda g: _mis_values_body(req, g), _cancel_conn, label="mis/values")
    if isinstance(out, dict):
        CACHE.set(key, out, VALUES_TTL_S)
    return out


# The value list of one dimension read straight off its MASTER - the store master or the product
# master - rather than off the report. The dump scheduler's "which values" pickers need a list in a
# second or two, and /values runs the report's own scan (minutes on a big one). The masters are
# exactly where _dim_expr reads these columns from, so a value offered here is one the report can
# be filtered to. Product columns are kept to the MIS universe (SEG APP / GM, category not blank) -
# the only articles any MIS loader keeps. Cached: a master changes when SAP or an upload does.
_MASTER_VALS_TTL_S = 30 * 60
_master_vals_cache = {}


def _master_source(c):
    """(table, column, where) for a dimension that lives on a master, else None."""
    if c == "ST_CD" or c in base.STORE_ATTRS or c == base.PLANT_COL:
        return base.STORE_TBL, c, ""
    if c == ALC_TYPE_COL:
        return (_ALC_TBL, c, f" WHERE {_alc_latest()}")
    prod = base.PROD_KEY_MAP.get(c) or PROD_DIM_MAP.get(c)
    if prod:
        return (base.PROD_NOM_TBL, prod,
                " WHERE TRIM(NVL(SEGMENT,'')) IN ('APP','GM') "
                "AND TRIM(NVL(MAJOR_CATEGORY_DESCRIPTION,'')) <> ''")
    return None


class MasterValuesReq(BaseModel):
    column: str
    refresh: Optional[bool] = None
    # The OTHER levels' picked values, {column: [values]}: the list is narrowed to rows of the same
    # master that carry them - so the Dump Scheduler's level pickers cascade both ways (a store ->
    # its zone; a zone -> its stores). A column on a different master (or none) cannot narrow this
    # one and is ignored; this column's own entry is ignored too, or a pick would hide its siblings.
    filters: Optional[dict] = None


def _master_filter_sql(c, tbl, filters):
    conds = []
    for k, vals in sorted((filters or {}).items()):
        ku = str(k or "").strip().upper()
        if ku == c:
            continue
        src = _master_source(ku)
        if not src or src[0] != tbl:
            continue
        clean = sorted({str(v) for v in (vals or []) if v is not None and str(v).strip() != ""})
        if not clean:
            continue
        conds.append(f'NULLIF(TRIM(TO_VARCHAR("{src[1]}")), \'\') IN ({", ".join(base._q(v) for v in clean)})')
    return conds


@router.post("/master-values")
def mis_master_values(req: MasterValuesReq):
    c = str(req.column or "").strip().upper()
    src = _master_source(c)
    if not src:
        # A fact-only column (DT, article number ...) has no master: the caller falls back to /values.
        return {"column": c, "values": None, "fromMaster": False}
    tbl, col, where = src
    extra = _master_filter_sql(c, tbl, req.filters)
    ckey = c + ("|" + " AND ".join(extra) if extra else "")
    hit = _master_vals_cache.get(ckey)
    if hit and not req.refresh and time.time() - hit[0] < _MASTER_VALS_TTL_S:
        return {"column": c, "values": hit[1], "fromMaster": True, "cached": True, "narrowed": bool(extra)}
    if extra:
        where = (where + " AND " if where else " WHERE ") + " AND ".join(extra)
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(f'SELECT DISTINCT NULLIF(TRIM(TO_VARCHAR("{col}")), \'\') v FROM {tbl}{where} '
                    f'ORDER BY 1')
        vals = [base._fmt_str(r[0]) for r in cur.fetchall() if r[0] is not None]
    finally:
        conn.close()
    if len(_master_vals_cache) > 500:          # narrowed lists are many and small; keep it bounded
        _master_vals_cache.clear()
    _master_vals_cache[ckey] = (time.time(), vals)
    return {"column": c, "values": vals, "fromMaster": True, "cached": False, "narrowed": bool(extra)}


def _mis_run_body(req: RunReq, guard):
    limit = max(1, min(int(req.limit or 200), MAX_LIMIT))
    page = max(1, int(req.page or 1))
    conn = base._conn()
    try:
        cur = conn.cursor()
        meta = _resolve(cur, req)
        defn = meta["definition"]
        sql, keys, cols = build_sql(defn, req.from_date, req.to_date,
                                    saved_conds=defn.get("col_filters"))
        sql = _snapshot_or(cur, sql, req.use_snapshot, "mis-run")
        where = _col_where_sql(cols, _outer_conds(defn, req.col_filters))

        # EITHER TURN projects the column list by name so that "_ORD" can sort the result without
        # appearing in it. HORIZONTAL keeps SELECT * - `cols` lists the grouping in the order it
        # was PICKED while the query emits DT first, so naming them here would quietly reorder
        # every existing report's columns.
        turned = _is_turned(defn)
        sel = ", ".join(f'"{c}"' for c in cols) if turned else "*"
        # Measures stay in catalogue order within each group, whatever the grid is sorted on - a
        # sort that scattered Sale V, Sale Q and GM V through each other would be unreadable, and
        # so would one that scattered TD, MTD and QTR.
        tail = ', "_ORD"' if turned else ""

        order = ""
        sc = str(req.sort_col or "")
        if sc in cols:
            direction = "DESC" if str(req.sort_dir or "").lower() == "desc" else "ASC"
            order = f' ORDER BY "{sc}" {direction} NULLS LAST{tail}'
        elif keys:
            order = " ORDER BY " + ", ".join(keys) + tail
        elif turned:
            order = ' ORDER BY "_ORD"'

        # The count is taken THROUGH the same WHERE, so the row total and the page numbering agree
        # with what the filter left - a count of the unfiltered result would page into emptiness.
        #
        # ONE QUERY, NOT TWO. This used to run SELECT COUNT(*) FROM (<report>) and then the page
        # query as a second statement, and the two texts differ, so the result cache never served
        # the second: every page view paid for the whole aggregation TWICE (Nov-2026 AKS_WH_L
        # review - single runs of 4-7 min, 200 GB spilled, each one doubled). COUNT(*) OVER () is
        # evaluated before LIMIT, so it is the same filtered total, read off the one result.
        guard.execute(cur, f"SELECT {sel}, COUNT(*) OVER () AS \"__MIS_TOTAL\" "
                           f"FROM ({sql}){where}{order} "
                           f"LIMIT {limit} OFFSET {(page - 1) * limit}")
        fetched = cur.fetchall()
        out_cols = [c[0] for c in cur.description][:-1]
        rows = [[base._fmt_str(v) for v in r[:-1]] for r in fetched]
        if fetched:
            total = int(fetched[0][-1] or 0)
        elif page == 1:
            total = 0
        else:
            # A page past the end returns no rows and so no total; only then is a count needed.
            guard.execute(cur, f"SELECT COUNT(*) FROM ({sql}){where}")
            total = int(cur.fetchone()[0] or 0)
        return {"name": meta["name"], "columns": out_cols, "keys": keys,
                # The saved report's grouping, so the "Rows by" chips can offer back a level this
                # run's group_by override removed (None for an unsaved preview).
                "savedGroupBy": meta.get("saved_group_by"),
                "rows": rows, "total": total, "page": page, "limit": limit,
                # The grid formats a TURNED cell from the ROW, not from its column header - one
                # "TD" column holds a value, a quantity and a day count depending on which row it
                # is, and so does one "QTY" column - so it has to be told which shape came back.
                "layout": _layout_of(defn),
                # ... and for the period turn, WHICH wide column each cell came from. The vertical
                # turn needs no equivalent: its two label columns carry the block and the measure
                # on every row, so the browser can rebuild that itself.
                "period": _period_meta(defn) if _is_period(defn) else None,
                # ... and for the vertical one, the To date DATE carries and each stock tag's
                # PLANT / SLOC, so the header menus can offer those values without a query.
                "vertical": (_vertical_meta(defn, datetime.fromisoformat(
                    base._range(req.from_date, req.to_date)[1]).date())
                    if _layout_of(defn) == "vertical" else None),
                "definition": defn}
    finally:
        conn.close()


@router.post("/run")
async def mis_run(req: RunReq, request: Request):
    """Run a saved report.

    THE RE-FIRE THAT MADE THIS ASYNC. The page reruns on every filter, sort, page and date
    change and aborts the previous fetch client-side; without the guard below, each abandoned
    run left its COUNT(*) and its page query executing on the compute warehouse. 84 of them
    in an hour on 2026-09-14 took AKS_WH_L to 40 queued and stalled an unrelated bulk upload
    for 512 seconds. See app/sf_cancel.py.
    """
    return await sf_cancel.guarded(
        request, lambda g: _mis_run_body(req, g), _cancel_conn, label="mis/run")


# THE EXPORT'S OWN STATEMENT LIMIT. Without it an export ran until the warehouse's 7,200 s cap.
# A scheduled store split (DUMP_SCHEDULE #89, ST-MJ-VAR-ART) sent one all-stores export daily at
# 15:30. planning-service gave up on it after 30 min (MIS_POST_TIMEOUT_MS) and fell back to
# per-store exports, but nothing here noticed the disconnect. The abandoned ~61 GB query kept
# AKS_WH_L busy for the full 2 h, about 4 credits a run, and produced no file (Nov-2026).
# A normal export takes 5-12 min. 1800 s matches the caller's own budget, so Snowflake stops at
# the same moment the caller does. The limit applies to execution only; streaming the result
# afterwards is not counted against it. It is safe to set per session: _conn() is a fresh login
# for this request, never a pooled one.
MIS_EXPORT_TIMEOUT_S = int(os.getenv("MIS_EXPORT_TIMEOUT_S", "1800"))


def _snapshot_or(cur, sql, use_snapshot, tag):
    """`sql`, or a read of its stored snapshot when the caller asked for one and a fresh one exists.

    The snapshot IS `sql`'s result (same text, hashed), so everything the caller wraps round it -
    the header conditions, the order, the page, the CSV - is unchanged and so is the output.
    Never builds: a build can outlast a request's limit. The Dump Scheduler builds via /snapshot.
    """
    if not use_snapshot:
        return sql
    try:
        snap = _snap.existing(cur, sql)
    except Exception as e:  # noqa: BLE001 - no snapshot just means the live query, as before
        logger.warning("[%s] snapshot lookup failed, running live: %s", tag, e)
        return sql
    return f"SELECT * FROM {snap}" if snap else sql


@router.post("/snapshot")
def mis_snapshot(req: RunReq):
    """Build (or reuse) the stored snapshot of one report run - see routes/mis_snapshot.py.

    Same inputs as /export (slug or definition, dates, filters). Returns the table, its columns and
    row count, and whether an existing build was reused. Called by the Dump Scheduler once per dump,
    before its exports; every export of that dump then reads the snapshot instead of the facts.
    """
    conn = base._conn()
    try:
        cur = conn.cursor()
        meta = _resolve(cur, req)
        defn = meta["definition"]
        sql, keys, _cols = build_sql(defn, req.from_date, req.to_date,
                                     saved_conds=defn.get("col_filters"))
        out = _snap.ensure(cur, sql, label=f"{meta.get('name') or ''} {req.from_date}..{req.to_date}")
        return {**out, "keys": keys}
    finally:
        conn.close()


# THE BUILDER PREVIEW'S EXCEL DOWNLOAD (asked 22-Dec-2026). Excel's own row limit, and a ceiling on
# cells: ST-MJ is 365k rows x 427 columns = 156M cells, a file no PC opens. Past either, CSV.
XLSX_MAX_ROWS = 1_048_575
XLSX_MAX_CELLS = int(os.getenv("MIS_XLSX_MAX_CELLS", "20000000"))


def _xlsx_response(cur, conn, sql, filename):
    """The query's whole result as one plain sheet: raw column names, blanks as in the CSV."""
    import tempfile
    import xlsxwriter
    path, ok = None, False
    try:
        cur.execute(sql)
        head = [c[0] for c in cur.description]
        total = int(cur.rowcount or 0)          # the SELECT's row count, known before any row is fetched
        if total > XLSX_MAX_ROWS or total * len(head) > XLSX_MAX_CELLS:
            raise HTTPException(400, f"{total:,} rows x {len(head)} columns is too big for one Excel file - "
                                     f"narrow the filters or pick fewer columns, or download it as CSV.")
        fd, path = tempfile.mkstemp(suffix=".xlsx", prefix="mis_report_")
        os.close(fd)
        # strings_to_*: a description starting with "=" or "http" is text, never a formula or a link.
        wb = xlsxwriter.Workbook(path, {"constant_memory": True, "use_zip64": True, "remove_timezone": True,
                                        "strings_to_formulas": False, "strings_to_urls": False,
                                        "nan_inf_to_errors": True, "default_date_format": "dd-mm-yyyy"})
        ws = wb.add_worksheet("REPORT")
        body = wb.add_format({"font_name": "Calibri", "font_size": 8})
        ws.set_column(0, max(0, len(head) - 1), 14, body)
        hf = wb.add_format({"bold": True, "font_name": "Calibri", "font_size": 8, "bg_color": "#DDEBF7"})
        for j, c in enumerate(head):
            ws.write_string(0, j, c, hf)
        ws.freeze_panes(1, 0)
        ws.autofilter(0, 0, max(total, 1), len(head) - 1)
        fix, r = _na_fixer(cur), 1
        while True:
            batch = cur.fetchmany(5000)
            if not batch:
                break
            for row in map(fix, batch):
                for j, v in enumerate(row):
                    if v is None:
                        continue
                    if isinstance(v, (date, datetime)):
                        ws.write_datetime(r, j, v)      # takes the workbook's date format
                    else:
                        ws.write(r, j, v, body)
                r += 1
        wb.close()
        ok = True
    finally:
        conn.close()
        if path and not ok:
            try:
                os.remove(path)
            except OSError:
                pass

    def stream():
        try:
            with open(path, "rb") as fh:
                while chunk := fh.read(1 << 20):
                    yield chunk
        finally:
            try:
                os.remove(path)
            except OSError:
                pass
    return StreamingResponse(stream(), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                             headers={"Content-Disposition": f'attachment; filename="{filename}"'})


@router.post("/export")
def mis_export(req: RunReq, fmt: str = "csv"):
    conn = base._conn()
    cur = conn.cursor()
    try:
        cur.execute(f"ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = {MIS_EXPORT_TIMEOUT_S}")
    except Exception as e:  # best-effort: a failed ALTER must not block the export itself
        logger.warning("[mis-export] could not set statement timeout: %s", e)
    meta = _resolve(cur, req)
    defn = meta["definition"]
    sql, keys, cols = build_sql(defn, req.from_date, req.to_date,
                                saved_conds=defn.get("col_filters"))
    sql = _snapshot_or(cur, sql, req.use_snapshot, "mis-export")
    # Same conditions the grid is showing: an export that quietly dropped them would hand back
    # more rows than the page it was clicked from.
    where = _col_where_sql(cols, _outer_conds(defn, req.col_filters))
    turned = _is_turned(defn)
    sel = ", ".join(f'"{c}"' for c in cols) if turned else "*"
    tail = ', "_ORD"' if turned else ""
    if keys:
        order = " ORDER BY " + ", ".join(keys) + tail
    elif turned:
        order = ' ORDER BY "_ORD"'
    else:
        order = ""
    # Level columns first (see RunReq.order_first). Only names that are real output columns are
    # accepted - they are quoted identifiers, so anything else is refused rather than interpolated.
    first = [str(c) for c in (req.order_first or []) if str(c)]
    if first:
        missing = [c for c in first if c not in cols]
        if missing:
            conn.close()
            raise HTTPException(400, f"order_first: not an output column of this report: "
                                     f"{', '.join(missing)}")
        lead = ", ".join(f'"{c}"' for c in first)
        order = f" ORDER BY {lead}" + (", " + order[len(" ORDER BY "):] if order else "")
    elif req.sort_col and str(req.sort_col) in cols:
        # The builder preview's own sort (only that screen sends one): the file reads as the grid does.
        direction = "DESC" if str(req.sort_dir or "").lower() == "desc" else "ASC"
        order = f' ORDER BY "{req.sort_col}" {direction} NULLS LAST{tail}'
    if fmt == "xlsx":
        a, b = base._range(req.from_date, req.to_date)
        return _xlsx_response(cur, conn, f"SELECT {sel} FROM ({sql}){where}{order}",
                              f"{_slugify(meta['name'])}_{a}_to_{b}.xlsx")
    cur.execute(f"SELECT {sel} FROM ({sql}){where}{order}")
    # RAW column names, matching the grid and the base report's own exports.
    hdr = [c[0] for c in cur.description]
    a, b = base._range(req.from_date, req.to_date)
    # The layout is in the FILENAME: the same report exports three different shapes now, and two
    # files called the same thing in one downloads folder is how the wrong one gets circulated.
    lay = "" if not turned else f"_{_layout_of(defn)}"
    return _stream_csv(cur, hdr, f"{_slugify(meta['name'])}{lay}_{a}_to_{b}.csv")


# FAST CSV FOR THE DUMP SCHEDULER (30-Dec-2026, per schedule: CONFIG fastCsv). ST-MJ-GEN-CLR: 18.1M rows
# read in under a minute, then 67-126 min in _stream_csv's row loop. Here Snowflake writes the CSV (COPY
# INTO a temporary stage, gzip, in parallel) and this only downloads, unzips and passes it on.
# Same as the normal file: header, NA for blank text, CRLF line ends, dates, fixed decimals.
# Different: text is in quotes, floats print Snowflake's way (1 not 1.0), row order is not guaranteed.
_UNLOAD_TYPES = {0, 1, 2, 3}     # FIXED, REAL, TEXT, DATE: the types whose text is known to match the row loop


def _unload_plan(meta, split):
    """(select list, [key expression per split column]) for a COPY of a result described by `meta`."""
    def q(n):
        return '"' + str(n).replace('"', '""') + '"'

    def out(m):
        c = q(m.name)
        return f"IFF(NULLIF(TRIM({c}, ' \\t\\r\\n'), '') IS NULL, 'NA', {c})" if m.type_code == _SF_TEXT_CODE else c

    odd = [m.name for m in meta if m.type_code not in _UNLOAD_TYPES]
    if odd:
        raise ValueError(f"column type not supported by fast CSV: {', '.join(odd[:5])}")
    by = {m.name: m for m in meta}
    bad = [c for c in split if c not in by or by[c].type_code != _SF_TEXT_CODE]
    if bad:
        raise ValueError(f"not a text column of this report: {', '.join(bad)}")
    return ", ".join(f"{out(m)} AS {q(m.name)}" for m in meta), [out(by[c]) for c in split]


@router.post("/export-unload")
def mis_export_unload(req: RunReq):
    """The report's CSV written by Snowflake, one file per `split_by` combination.

    Reads the stored snapshot only (409 without one). Everything that can fail early fails before the
    first byte, so the caller can fall back to /export. The response, all in one stream:
        {"header": [column names]}\\n
        per file:  {"values": [...], "rows": n}\\n, then blocks "<bytes>\\n<data>", closed by "0\\n"
        {"end": true}\\n
    Each file's gzip parts are downloaded just before they are sent and deleted straight after, so the
    server's disk holds one file's compressed parts at a time.
    """
    import gzip
    import shutil
    import tempfile
    from pathlib import Path

    split = [str(c) for c in (req.split_by or []) if str(c)]
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(f"ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = {MIS_EXPORT_TIMEOUT_S}")
        rep = _resolve(cur, req)
        defn = rep["definition"]
        if _is_turned(defn):
            raise HTTPException(400, "fast CSV is for the normal (horizontal) layout only")
        live, _keys, cols = build_sql(defn, req.from_date, req.to_date, saved_conds=defn.get("col_filters"))
        sql = _snapshot_or(cur, live, True, "mis-export-unload")
        if sql == live:
            raise HTTPException(409, "no stored snapshot of this report to read")
        body = f"SELECT * FROM ({sql}){_col_where_sql(cols, _outer_conds(defn, req.col_filters))}"
        meta = cur.describe(body)
        try:
            sel, keys = _unload_plan(meta, split)
        except ValueError as e:
            raise HTTPException(400, str(e))
        files = []                                       # [(values, stage folder, rows)]
        part = f"TO_VARCHAR(HASH({', '.join(keys)}))" if keys else ""
        if keys:
            nums = ", ".join(str(i + 1) for i in range(len(keys)))
            cur.execute(f"SELECT {', '.join(keys)}, {part}, COUNT(*) FROM ({body}) "
                        f"GROUP BY {nums}, {len(keys) + 1} ORDER BY {nums}")
            files = [(list(r[:-2]), str(r[-2]), int(r[-1])) for r in cur.fetchall()]
            if len({f[1] for f in files}) != len(files):
                raise HTTPException(500, "two values share one folder")
        else:
            cur.execute(f"SELECT COUNT(*) FROM ({body})")
            files = [([], "all", int(cur.fetchone()[0] or 0))]
        total = sum(f[2] for f in files)
        stg = f"{_snap.SNAP_SCHEMA}.MIS_EXP_{uuid.uuid4().hex[:12].upper()}"
        t0 = time.time()
        cur.execute(f"CREATE TEMPORARY STAGE {stg}")
        if total:
            cur.execute(f"COPY INTO @{stg}/{'' if keys else 'all/'} FROM (SELECT {sel} FROM ({body})) "
                        + (f"PARTITION BY ({part}) " if keys else "")
                        + "FILE_FORMAT = (TYPE = CSV COMPRESSION = GZIP FIELD_OPTIONALLY_ENCLOSED_BY = '\"' "
                          "RECORD_DELIMITER = '\\r\\n' NULL_IF = () EMPTY_FIELD_AS_NULL = FALSE) "
                          "HEADER = FALSE MAX_FILE_SIZE = 268435456")
            wrote = sum(int(r[0] or 0) for r in cur.fetchall())
            if wrote != total:
                raise HTTPException(500, f"Snowflake wrote {wrote:,} rows, the report has {total:,}")
        logger.info("[mis-export-unload] %s: %d file(s), %d rows written by Snowflake in %.0fs",
                    rep.get("name"), len(files), total, time.time() - t0)
    except Exception:
        conn.close()
        raise

    def line(o):
        return (json.dumps(o) + "\n").encode("utf-8")

    def gen():
        tmp = Path(tempfile.mkdtemp(prefix="mis_unload_"))
        try:
            yield line({"header": [m.name for m in meta]})
            for vals, folder, n in files:
                yield line({"values": vals, "rows": n})
                d = tmp / "f"
                d.mkdir()
                if n:
                    cur.execute(f"GET @{stg}/{folder}/ 'file://{d.as_posix()}/' PARALLEL = 8")
                for gz in sorted(d.glob("*.gz")):
                    with gzip.open(gz, "rb") as g:
                        while chunk := g.read(1 << 20):
                            yield b"%d\n" % len(chunk)
                            yield chunk
                    gz.unlink()
                yield b"0\n"
                shutil.rmtree(d, ignore_errors=True)
            yield line({"end": True})
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
            try:
                conn.close()          # also drops the temporary stage
            except Exception:  # noqa: BLE001
                pass
    return StreamingResponse(gen(), media_type="application/octet-stream")


# ══════════════════════════════════════════════════════════════════════════════
# Export the published view for an uploaded list of generic articles
#
# Reads the report's SILVER view (VW_MIS_<slug>) as-is, so the numbers are exactly what the
# scheduled dumps and worksheets see (anchored on the previous month-end), narrowed to the
# GEN_ART_NUMBERs supplied. The list comes either as `gen_arts` or as an uploaded file
# (xlsx / csv / txt, base64). The column is taken by header (GEN_ART_NUMBER, GEN_ART, GENERIC...)
# and otherwise the first column. Only all-digit values are kept, so the list reaches SQL as a JSON
# array of plain numbers and nothing user-typed is interpolated.
GEN_COL = "GEN_ART_NUMBER"
GEN_MAX = 50000
_GEN_HDR = ("GEN_ART_NUMBER", "GEN_ART_NO", "GEN_ART", "GENERIC_ARTICLE", "GENERIC", "GEN_ARTICLE",
            "GEN ART NUMBER", "GEN ART", "GENERIC ARTICLE")
# 14-Dec-2026 (user): every row needs ST_CD + GEN_ART_NUMBER; CLR is optional per row (blank = every
# colour of that store x generic article). Pasted text follows the same column order.
_ST_HDR = ("ST_CD", "STORE", "STORE_CODE", "STORE_CD", "ST", "SITE", "SITE_CODE", "ST_CODE", "STORE CODE")
_CLR_HDR = ("CLR", "COLOR", "COLOUR", "NEW_COLOR_CODE", "COLOR_CODE", "COLOUR_CODE", "CLR_CODE",
            "NEW_CLR", "NEW_COLOR")
_VIEW_CLR_COLS = ("NEW_COLOR_CODE", "CLR", "COLOR", "COLOR_CODE")
ST_COL = "ST_CD"


class GenExportReq(BaseModel):
    slug: str
    user: Optional[str] = None
    paste: Optional[str] = None
    file_b64: Optional[str] = None
    file_name: Optional[str] = None


def _gen_norm(v):
    s = str(v if v is not None else "").strip()
    if re.fullmatch(r"\d+\.0+", s):
        s = s.split(".")[0]
    return s if re.fullmatch(r"\d{1,18}", s) else None


def _st_norm(v):
    s = str(v if v is not None else "").strip().upper()
    if re.fullmatch(r"\d+\.0+", s):
        s = s.split(".")[0]
    return s if re.fullmatch(r"[A-Z0-9_\-]{1,20}", s) else None


def _clr_norm(v):
    s = str(v if v is not None else "").strip().upper()
    return s if s and len(s) <= 60 else None


def _hdr_idx(hdr, names):
    for i, h in enumerate(hdr):
        if h in names or h.replace(" ", "_") in names:
            return i
    return None


def _gen_from_rows(rows, what="file"):
    """(ST_CD, GEN_ART_NUMBER, CLR or None) keys from a 2-D list.

    Columns by header (ST_CD / GEN_ART_NUMBER / CLR); without a recognised header the order is
    ST_CD, GEN_ART_NUMBER, CLR. ST_CD and GEN_ART_NUMBER are mandatory on every row - a row
    missing either is an error (row numbers given), CLR blank means every colour."""
    rows = [list(r) for r in rows if r and any(str(c if c is not None else "").strip() for c in r)]
    if not rows:
        return []
    hdr = [str(c or "").strip().upper() for c in rows[0]]
    gcol = _hdr_idx(hdr, _GEN_HDR)
    scol = _hdr_idx(hdr, _ST_HDR)
    if gcol is not None or scol is not None:
        if gcol is None or scol is None:
            raise HTTPException(400, f"The {what} needs both an ST_CD and a GEN_ART_NUMBER column "
                                     "(CLR is optional)")
        ccol, start = _hdr_idx(hdr, _CLR_HDR), 1
    else:
        scol, gcol, ccol = 0, 1, 2
        start = 1 if (_gen_norm(rows[0][1] if len(rows[0]) > 1 else None) is None) else 0
    keys, bad = [], []
    for n, r in enumerate(rows[start:], start=start + 1):
        st = _st_norm(r[scol] if len(r) > scol else None)
        g = _gen_norm(r[gcol] if len(r) > gcol else None)
        if not st or not g:
            bad.append(n)
            continue
        c = _clr_norm(r[ccol]) if ccol is not None and len(r) > ccol else None
        keys.append((st, g, c))
    if bad:
        shown = ", ".join(str(x) for x in bad[:10]) + (" ..." if len(bad) > 10 else "")
        raise HTTPException(400, f"{len(bad)} row(s) of the {what} have no valid ST_CD or "
                                 f"GEN_ART_NUMBER (both are mandatory) - row {shown}")
    return keys


def _gen_from_paste(text):
    rows = [re.split(r"\t|,|;|\s+", ln.strip()) for ln in str(text or "").splitlines() if ln.strip()]
    return _gen_from_rows(rows, "pasted text")


def _gen_from_file(b64, name):
    import base64
    import csv
    import io
    try:
        raw = base64.b64decode(b64.split(",", 1)[-1])
    except Exception:
        raise HTTPException(400, "Could not read the uploaded file")
    nm = str(name or "").lower()
    if nm.endswith((".xlsx", ".xlsm")):
        from openpyxl import load_workbook
        try:
            wb = load_workbook(io.BytesIO(raw), read_only=True, data_only=True)
        except Exception as e:
            raise HTTPException(400, f"Not a readable Excel file: {str(e)[:120]}")
        rows = [list(r) for r in wb.worksheets[0].iter_rows(values_only=True)]
        wb.close()
        return _gen_from_rows(rows)
    if nm.endswith(".xls"):
        raise HTTPException(400, "Old .xls is not supported - save it as .xlsx or .csv")
    text = raw.decode("utf-8-sig", errors="replace")
    rows = list(csv.reader(io.StringIO(text), delimiter="\t" if "\t" in text else ","))
    return _gen_from_rows(rows)


def _gen_snapshot(cur, view, label=""):
    """The day's stored copy of `view` (routes/mis_snapshot.py), built on first use; None = read live.

    The Dump Scheduler's "build once, read many" (the V2Pulse way): the published view re-aggregates
    the day-wise facts on every read, so each Gen Art Export paid for the whole report - minutes -
    to keep a few hundred rows. The view's result is stored once per IST day / data load in
    MIS_SNAP and every later export filters that table in seconds.

    The snapshot is named from the view's own DDL: that text names the BRONZE base tables, so a new
    day-wise load (or a re-saved report, which replaces the view) gives a new name and a stale copy
    is never read. It is filled from `SELECT * FROM view`, so its rows are the view's by construction.
    """
    if not _snap.ENABLED:
        return None
    try:
        cur.execute(f"SELECT GET_DDL('VIEW', {base._q(view)})")
        ddl = str((cur.fetchone() or [""])[0] or "")
        if not ddl:
            return None
        out = _snap.ensure(cur, ddl, label=f"gen-export {label or view}",
                           build_sql=f"SELECT * FROM {view}")
        return out["table"]
    except Exception as e:  # noqa: BLE001 - no snapshot just means the live view, as before
        logger.warning("[mis-gen-export] snapshot of %s not used, reading the view live: %s", view, e)
        return None


# Big Gen Art Exports (11-Dec: 10,480 articles -> 2.15M rows x 149 columns, ~1 GB) spent ~15 min in
# the row-by-row CSV loop after a 4 s query. With this on, Snowflake writes the CSV itself (COPY
# INTO a temporary stage, gzip, in parallel), the service GETs the compressed files and streams
# them out decompressed. User-approved format change (11-Dec): text values are quoted and floats
# print Snowflake's way (1 not 1.0); NULL / blank text is still NA, other NULLs still empty.
GEN_UNLOAD = not re.match(r"^(0|false|no|off)$", (os.getenv("MIS_GEN_EXPORT_UNLOAD") or "1").strip(), re.I)
_SF_TEXT_CODE = 2   # connector type_code of VARCHAR / TEXT


def _gen_unload(conn, cur, src, where):
    """(rows, generator of CSV bytes) of `SELECT * FROM src v WHERE where`, written by Snowflake. Raises
    before anything is yielded if the unload or the download fails. The generator closes `conn`."""
    import gzip
    import shutil
    import tempfile
    from pathlib import Path

    cur.execute(f"SELECT * FROM {src} LIMIT 0")
    sel = []
    for d in cur.description:
        q = '"' + str(d[0]).replace('"', '""') + '"'
        code = getattr(d, "type_code", d[1] if len(d) > 1 else None)
        # Same NA rule as _stream_csv: NULL or blank text -> NA.
        sel.append(f"IFF(NULLIF(TRIM(v.{q}, ' \\t\\r\\n'), '') IS NULL, 'NA', v.{q}) AS {q}"
                   if code == _SF_TEXT_CODE else f"v.{q} AS {q}")
    stg = f"{_snap.SNAP_SCHEMA}.GEN_EXP_{uuid.uuid4().hex[:12].upper()}"
    t0 = time.time()
    cur.execute(f"CREATE TEMPORARY STAGE {stg}")
    cur.execute(f"COPY INTO @{stg}/part FROM (SELECT {', '.join(sel)} FROM {src} v WHERE {where}) "
                "FILE_FORMAT = (TYPE = CSV COMPRESSION = GZIP FIELD_OPTIONALLY_ENCLOSED_BY = '\"' "
                "NULL_IF = () EMPTY_FIELD_AS_NULL = FALSE) "
                "HEADER = TRUE MAX_FILE_SIZE = 268435456 OVERWRITE = TRUE")
    res = cur.fetchall()
    rows = sum(int(r[0] or 0) for r in res) if res else 0
    t1 = time.time()
    tmp = Path(tempfile.mkdtemp(prefix="gen_exp_"))
    try:
        cur.execute(f"GET @{stg} 'file://{tmp.as_posix()}/' PARALLEL = 8")
        files = sorted(tmp.glob("*.gz"))
    except Exception:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    logger.info("[mis-gen-export] unloaded %s rows in %.1fs, downloaded %d file(s) %.0f MB in %.1fs",
                rows, t1 - t0, len(files), sum(f.stat().st_size for f in files) / 1e6, time.time() - t1)

    def generate():
        try:
            if not files:     # no rows: COPY writes nothing - send just the header line
                yield (",".join('"' + str(d[0]).replace('"', '""') + '"' for d in cur.description)
                       + "\n").encode("utf-8")
            for i, f in enumerate(files):
                with gzip.open(f, "rb") as g:
                    if i:
                        g.readline()      # every part repeats the header
                    while True:
                        chunk = g.read(1 << 20)
                        if not chunk:
                            break
                        yield chunk
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
            try:
                conn.close()          # also drops the temporary stage
            except Exception:  # noqa: BLE001
                pass

    return rows, generate()


def _gen_unload_csv(conn, cur, src, where, fname):
    """The same as a download. Raises before anything is sent, so the caller can fall back."""
    _rows, chunks = _gen_unload(conn, cur, src, where)
    return StreamingResponse(chunks, media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{fname}"'})


# Background builds started by /gen-export/prepare: view -> {state, started, seconds, error}.
_gen_prep = {}
_gen_prep_lock = threading.Lock()


def _gen_report_view(cur, slug, user):
    cur.execute(f"""SELECT SLUG, NAME, TO_VARCHAR(DEF_JSON) FROM {DEF_TBL}
                     WHERE IS_DELETED = FALSE AND LOWER(SLUG) = LOWER({base._q(slug)})
                       AND (IS_SHARED = TRUE OR CREATED_BY IN ({base._q(_who(user))}, 'unknown'))""")
    row = cur.fetchone()
    if not row:
        raise HTTPException(404, f"Report {slug} not found")
    return _view_name(row[0]), row[1], _gen_is_variant(row[2])


def _gen_is_variant(def_json) -> bool:
    """True for a variant-level report (ARTICLE_NUMBER in its group-by): Gen Art Export refuses it.

    15-Dec-2026 (user): the Gen Art Export page lists every store + generic-article report, and
    picking one built the day's full copy of its view. For a variant-level report that copy is the
    whole store x variant table (store_wise_var_article: still building after 60 min, 155 GB read -
    cancelled). Reading the view live does not help either: its window functions / QUALIFYs stop
    Snowflake pushing the store + article filter down, so even 1 store x 2 generic articles hit the
    600 s timeout. Until those views can be filtered at their base tables, the export says so at once
    instead of running for an hour. The page shows these reports greyed out."""
    try:
        d = _migrate_def(json.loads(def_json) if def_json else {})
    except Exception:  # noqa: BLE001 - unreadable definition: keep the snapshot path
        return False
    return "ARTICLE_NUMBER" in {str(x).upper() for x in (d.get("group_by") or [])}


class GenPrepReq(BaseModel):
    slug: str
    user: Optional[str] = None


@router.post("/gen-export/prepare")
def mis_gen_export_prepare(req: GenPrepReq):
    """Start building today's stored copy of the report's view in the background, if it is not there.

    Called when the Gen Art Export page picks a report, so the one slow build of the day runs while
    the user is still choosing a file. Returns {state: ready | building | off, ...}. Poll it again
    to follow a build; /gen-export itself waits for a build in progress (the snapshot lock)."""
    if not _snap.ENABLED:
        return {"state": "off"}
    conn = base._conn()
    try:
        cur = conn.cursor()
        view, name, variant = _gen_report_view(cur, req.slug, req.user)
        if variant:
            return {"state": "unsupported", "view": view}
        cur.execute(f"SELECT GET_DDL('VIEW', {base._q(view)})")
        ddl = str((cur.fetchone() or [""])[0] or "")
        tbl = _snap.existing(cur, ddl) if ddl else None
    except HTTPException:
        raise
    except Exception as e:  # noqa: BLE001 - e.g. the view is not published: the export says why
        return {"state": "off", "view": _view_name(req.slug), "error": str(e)[:200]}
    finally:
        conn.close()
    if tbl:
        return {"state": "ready", "view": view, "table": tbl}
    with _gen_prep_lock:
        st = _gen_prep.get(view)
        if st and st.get("state") == "building":
            return {**st, "view": view, "elapsed": round(time.time() - st["started"])}
        st = _gen_prep[view] = {"state": "building", "started": time.time()}

    def work():
        c = None
        try:
            c = base._conn()
            out = _gen_snapshot(c.cursor(), view, name)
            st.update(state="ready" if out else "failed", table=out,
                      seconds=round(time.time() - st["started"]))
        except Exception as e:  # noqa: BLE001
            st.update(state="failed", error=str(e)[:200])
        finally:
            if c is not None:
                c.close()

    threading.Thread(target=work, name=f"gen-prep-{req.slug}", daemon=True).start()
    return {**st, "view": view, "elapsed": 0}


@router.post("/gen-export")
def mis_gen_export(req: GenExportReq):
    keys = []
    if req.file_b64:
        keys += _gen_from_file(req.file_b64, req.file_name)
    if (req.paste or "").strip():
        keys += _gen_from_paste(req.paste)
    keys = list(dict.fromkeys(keys))
    if not keys:
        raise HTTPException(400, "Nothing to export - upload a file (or paste rows) with ST_CD and "
                                 "GEN_ART_NUMBER, CLR optional")
    if len(keys) > GEN_MAX:
        raise HTTPException(400, f"{len(keys)} rows - the limit is {GEN_MAX}")
    gens = list(dict.fromkeys(g for _, g, _ in keys))
    stores = list(dict.fromkeys(st for st, _, _ in keys))
    sg = [[st, int(g)] for st, g, c in keys if not c]          # every colour
    sgc = [[st, int(g), c] for st, g, c in keys if c]          # that colour only

    conn = base._conn()
    cur = conn.cursor()
    try:
        view, rname, variant = _gen_report_view(cur, req.slug, req.user)
        if variant:
            raise HTTPException(400, f"{rname} is a variant-level report (ARTICLE_NUMBER) - too large for "
                                     "Gen Art Export. Pick a generic-article report such as ST-MJ-GEN-CLR.")
        try:
            cur.execute(f"SELECT * FROM {view} LIMIT 0")
        except Exception as e:
            raise HTTPException(409, f"{view} is not published yet - save the report once ({str(e)[:150]})")
        vcols = [c[0] for c in cur.description]
        if GEN_COL not in vcols:
            raise HTTPException(400, f"{view} has no {GEN_COL} column - group the report by it first")
        if ST_COL not in vcols:
            raise HTTPException(400, f"{view} has no {ST_COL} column - pick a store-level report")
        vclr = next((c for c in _VIEW_CLR_COLS if c in vcols), None)
        if sgc and not vclr:
            raise HTTPException(400, f"Rows have a CLR but {view} has no colour column "
                                     f"({' / '.join(_VIEW_CLR_COLS)}) - pick a GEN + colour report, "
                                     "or leave CLR blank to export every colour")
        try:
            cur.execute(f"ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = {MIS_EXPORT_TIMEOUT_S}")
        except Exception as e:
            logger.warning("[mis-gen-export] could not set statement timeout: %s", e)
        # Every list reaches SQL as a JSON string only; store / article / colour codes are never
        # interpolated. The plain GEN and store INs let Snowflake prune before the key match.
        def _flat(lst):
            return f"TABLE(FLATTEN(INPUT => PARSE_JSON({base._q(json.dumps(lst))}))) f"
        st_v = f"UPPER(TRIM(v.{ST_COL}))"
        where = (f"v.{GEN_COL} IN (SELECT f.VALUE::NUMBER(38,0) FROM {_flat([int(g) for g in gens])}) "
                 f"AND {st_v} IN (SELECT f.VALUE::STRING FROM {_flat(stores)})")
        ors = []
        if sg:
            ors.append(f"({st_v}, v.{GEN_COL}) IN (SELECT f.VALUE[0]::STRING, "
                       f"f.VALUE[1]::NUMBER(38,0) FROM {_flat(sg)})")
        if sgc:
            # Exports write a NULL colour as "NA" (_stream_csv), so a file built from one says NA
            # where Snowflake has NULL - match the two as the same colour.
            ors.append(f"({st_v}, v.{GEN_COL}, UPPER(TRIM(COALESCE(v.{vclr}, 'NA')))) IN ("
                       f"SELECT f.VALUE[0]::STRING, f.VALUE[1]::NUMBER(38,0), f.VALUE[2]::STRING "
                       f"FROM {_flat(sgc)})")
        where += " AND (" + " OR ".join(ors) + ")"
        src = _gen_snapshot(cur, view, rname) or view
        try:
            cur.execute(f"ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = {MIS_EXPORT_TIMEOUT_S}")
        except Exception:  # noqa: BLE001 - best effort, as above
            pass
        tag = f"ST_GEN_{len(keys)}"
        fname = f"{_slugify(rname)}_{tag}_{date.today().isoformat()}.csv"
        logger.info("[mis-gen-export] %s (from %s): %d store x gen rows (%d with a colour)",
                    view, src, len(keys), len(sgc))
        if GEN_UNLOAD:
            try:
                return _gen_unload_csv(conn, cur, src, where, fname)
            except Exception as e:  # noqa: BLE001 - the row-by-row stream below still works
                logger.warning("[mis-gen-export] unload failed, streaming rows instead: %s", e)
        cur.execute(f"SELECT v.* FROM {src} v WHERE {where}")
    except Exception:
        conn.close()
        raise
    hdr = [c[0] for c in cur.description]
    return _stream_csv(cur, hdr, fname)
