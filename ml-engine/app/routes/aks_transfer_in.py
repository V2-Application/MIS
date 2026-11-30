"""aks_transfer_in.py — AKASH SIR MODULE (P4) : WEEKLY Transfer In Plan on Snowflake.

Snowflake sibling of ``routes/transfer_in.py``. The live MSSQL route is untouched.

  reads   V2RETAIL.AKS_SILVER.SLV_TRF_*
  writes  V2RETAIL.AKS_GOLD.TRF_IN_PLAN
  algo    app.algorithms.transfer_in_plan.compute_transfer_in  ← IMPORTED, NOT COPIED

────────────────────────────────────────────────────────────────────────────────
THE ONE RULE, AND HOW THIS FILE HONOURS IT
────────────────────────────────────────────────────────────────────────────────
The algorithm must not change. It therefore is not re-typed here: the same
``compute_transfer_in`` function the MSSQL route calls is imported and called
with the same keyword arguments. Every formula, cap, carry-forward and rounding
is byte-identical by construction, not by inspection. What this module replaces
is exactly two things:

  1. the eight ``cursor.execute`` reads   → ``sfdb.query`` against AKS_SILVER
  2. the ``executemany`` INSERT loop      → ``sfdb.write_rows`` (staged CSV + COPY)

────────────────────────────────────────────────────────────────────────────────
FACTS MEASURED AGAINST THE LIVE ACCOUNT (2026-08-11) — NOT taken from any doc
────────────────────────────────────────────────────────────────────────────────
* The output tables are ``AKS_GOLD.TRF_IN_PLAN`` / ``PURCHASE_PLAN`` /
  ``SUB_LEVEL_TRF_PLAN`` / ``SUB_LEVEL_PP_PLAN`` — with NO ``GLD_`` prefix,
  unlike the Sale Plan and OPT PR families (``GLD_WEEK_PLAN_RESULT`` …). Read
  from ``INFORMATION_SCHEMA`` and cross-checked against what
  ``routes/akash/transferIn.js`` actually SELECTs, because a plausible-but-wrong
  table name is the failure mode this migration keeps producing.
* ``AKS_GOLD.TRF_IN_PLAN`` has exactly the 36 columns of ``TIP_COLS``, in the
  same order. ``PURCHASE_PLAN`` has exactly the 39 of ``PP_COLS``. An explicit
  column list is still emitted on every write — positional column drift is the
  bug that yields plausible wrong numbers instead of an error.
* ``SLV_TRF_STORE_MASTER`` and ``SLV_TRF_PRODUCT_HIERARCHY`` are VIEWs (owned by
  Master Data / P1), not tables. Selected from identically.
* Weekly dimensions are FOUR: MVGR, SZ, SEG, VND. YRN / FIT / CLR / WVE exist
  only monthly. ``SEG_W`` is not a dimension — it is SEG's wide base table.

────────────────────────────────────────────────────────────────────────────────
WHY BIND PARAMETERS INSTEAD OF THE ORIGINAL'S INLINE LITERALS
────────────────────────────────────────────────────────────────────────────────
The MSSQL routes interpolate ``'{_safe_str(stCd)}'`` into the SQL text. The
values are identical either way, so this is a data-access change, not an
algorithm change — and ``sfdb.bind_named`` raises on an unknown ``@name``, so a
typo'd filter fails loudly instead of silently widening the scope, which would
recompute (and overwrite) rows the caller never asked for.

────────────────────────────────────────────────────────────────────────────────
MOUNTING (this file does not touch main.py — see the report)
────────────────────────────────────────────────────────────────────────────────
    from .routes.aks_transfer_in import router as aks_transfer_in_router
    app.include_router(aks_transfer_in_router, prefix="/aks/compute", tags=["aks-transfer-in"])

so that ``AKS_ML_ENGINE_URL=http://127.0.0.1:8088/aks`` makes the Node proxy's
hard-coded ``/compute/transfer-in`` resolve here and nowhere near SQL Server.
"""
from __future__ import annotations

import logging
import threading
import time
from datetime import timedelta
from typing import Any, Iterable, Optional, Sequence

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from .. import sfdb
from ..algorithms.transfer_in_plan import (
    WEEK_NUMS,
    build_maps_from_records,
    compute_transfer_in,
)
# The weekly run's own algorithm since 2026-09-24 (client template, see its header).
# compute_transfer_in above stays imported for the modules that re-export it.
from ..algorithms.transfer_in_plan_aks import compute_transfer_in_aks

logger = logging.getLogger(__name__)
router = APIRouter()

SLV = sfdb.SILVER
GLD = sfdb.GOLD

# The MIRROR's wide tables carry WK_1..WK_53 (db-scripts/283) because the financial
# calendar has 53 fiscal weeks; dbo.* still carries 48, which is why the shared
# WEEK_NUMS stays at 48 and this module declares its own range. Read the note on
# transfer_in_plan.week_nums_of before changing either.
AKS_WEEK_NUMS = list(range(1, 54))
WEEK_COLS = [f"WK_{n}" for n in AKS_WEEK_NUMS]

# Copied verbatim from routes/transfer_in.py. Verified column-for-column and
# order-for-order against AKS_GOLD.TRF_IN_PLAN's INFORMATION_SCHEMA.
TIP_COLS = [
    'ST_CD', 'ST_NM', 'RDC_CD', 'RDC_NM', 'HUB_CD', 'HUB_NM', 'AREA', 'MAJ_CAT', 'SSN',
    'WEEK_ID', 'WK_ST_DT', 'WK_END_DT', 'FY_YEAR', 'FY_WEEK',
    'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT_NM',
    'OP_STK', 'SHRINKAGE', 'NET_CF', 'SALE_Q', 'DISP_Q_NEXT', 'MBQ',
    'TRF_IN_Q', 'CL_STK', 'BGT_DISP_CL_Q', 'NET_ST_CL_STK_Q', 'ST_CL_EXCESS_Q', 'ST_CL_SHORT_Q',
    'CREATED_AT', 'CREATED_BY', 'FY',
    'YEAR_WEEK', 'COVER_DAYS_CM1', 'COVER_DAYS_CM2',
    # db-scripts/395 - Snowflake only.
    'RAW_DISP_Q_NEXT',
    # db-scripts/400 - the client template's new columns (compute_transfer_in_aks).
    'OP_DATE', 'STORE_STATUS', 'ACT_OP_STK', 'NT_ACT_Q', 'CW1_SALE_Q', 'CW2_SALE_Q',
    # db-scripts/401 - CW+3..CW+6 budget sale.
    'DC_MBQ',
]


# ═══════════════════════════════════════════════════════════════════════════════
# SHARED HELPERS — imported by the other five aks_* compute modules
# ═══════════════════════════════════════════════════════════════════════════════

# The blank-season sentinel, and it is NOT a nicety. The shared load format
# FF_AKS_CSV is EMPTY_FIELD_AS_NULL = TRUE with NULL_IF = ('', 'NULL', …), so a
# blank text field cannot survive a COPY INTO — it lands as NULL. But '' is a
# REAL key value in the source (MTF_CONT_*_W.SSN is NOT NULL DEFAULT ''), so the
# Node layer stores the sentinel 'NA' and maps it back to '' on every read
# (routes/akash/transferInMonth.js SSN_BLANK / ssnIn / ssnOut).
#
# This module follows THE SAME convention in both directions or the two layers
# disagree about what a row means:
#   ssn_out  on every SSN read from Silver  → the in-memory value the MSSQL
#            engine would have had, so the algorithm sees identical input
#   ssn_in   on every SSN written to Gold   → what routes/akash reads back and
#            un-maps with ssnOutRows() (verified: transferInMonth.js:1214/1245)
SSN_BLANK = 'NA'


def ssn_out(v):
    """Silver → memory. 'NA' means "the source held a blank season"."""
    return '' if v == SSN_BLANK else v


def ssn_in(v):
    """Memory → Gold. A blank season must be stored as the sentinel."""
    return SSN_BLANK if (v is None or str(v).strip() == '') else v


class MissingSourceError(RuntimeError):
    """A required Silver/Gold object does not exist.

    Deliberately its own type with the object name in the message. Only 3 of the
    19 ``V2RETAIL.GOLD`` objects this module's family depends on actually exist,
    so "the source isn't there" is a live, common condition — and a compute that
    answers it with zeros is far worse than one that refuses. Never soften this
    into a default.
    """


def require_object(name: str, *, schema: str = 'AKS_SILVER') -> None:
    """Raise MissingSourceError unless ``schema.name`` exists (table OR view)."""
    n = sfdb.scalar(
        "SELECT COUNT(*) FROM V2RETAIL.INFORMATION_SCHEMA.TABLES "
        "WHERE TABLE_SCHEMA = @s AND TABLE_NAME = @t",
        {'s': schema.split('.')[-1].upper(), 't': name.upper()},
    )
    if not int(n or 0):
        raise MissingSourceError(
            f"required source object V2RETAIL.{schema.split('.')[-1].upper()}.{name.upper()} "
            f"does not exist. The compute is refusing rather than treating the missing "
            f"input as zero — a plan built on a silently-absent table is indistinguishable "
            f"from a correct one in the UI."
        )


def rows_to_dicts(rows: Iterable[sfdb.Row]) -> list[dict]:
    """``sfdb.Row`` → plain dict.

    The shared algorithm modules receive exactly the shape they receive from
    pyodbc today. Row's case-insensitive lookup is a safety net, not a licence to
    hand the algorithms a different type than the one they were written against.
    """
    return [r.as_dict() if isinstance(r, sfdb.Row) else dict(r) for r in rows]


def as_int(v):
    """Snowflake NUMBER → int.

    Every integer-ish column arrives as ``decimal.Decimal``; pyodbc gives ``int``.
    ``Decimal(5) == 5`` and the two hash alike, so dict lookups would in fact
    work either way — but the value is also WRITTEN back out, and
    ``str(Decimal('2026'))`` can be ``'2026'`` or ``'2.026E+3'`` depending on how
    the value was constructed. Normalising at the read boundary keeps the output
    identical to the MSSQL engine's.
    """
    if v is None:
        return None
    try:
        return int(v)
    except (TypeError, ValueError):
        return v


def as_float(v, default=0.0):
    if v is None:
        return default
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


def normalise_weeks(rows) -> list[dict]:
    """Week calendar rows with the integer columns as real ints."""
    out = []
    for r in rows_to_dicts(rows):
        r['WEEK_ID'] = as_int(r.get('WEEK_ID'))
        r['FY_WEEK'] = as_int(r.get('FY_WEEK'))
        r['FY_YEAR'] = as_int(r.get('FY_YEAR'))
        out.append(r)
    return out


# ── Weekly week source ───────────────────────────────────────────────────────
# WAS SLV_TRF_WEEK_CALENDAR: a standalone 52-row table on a Fri->Thu cycle, and the
# only calendar in the estate that disagreed with the store calendar. NOW the STORE
# calendar, via AKS_SILVER.V_AKS_TRF_WEEK_CALENDAR — a week-grain view over
# SLV_LYSP_MASTER_PLANNING, created by db-scripts/281.
#
# This CHANGES PLAN OUTPUT and is meant to. Measured for FY 2026-27:
#     old  week 1 = 2026-04-03 .. 04-09  (Fri->Thu, 52 weeks in the year)
#     new  week 1 = 2026-04-01 .. 04-05  (Mon->Sun, 53 weeks, 5-day opening stub)
# Every week's date range moves by ~2 days and a 53rd week appears. The store
# calendar is the one the KPI procs, the D-Monthly week->month mapping, the AKS Week
# Plan and Day Wise Contribution already read, so this makes the weekly Transfer In /
# Purchase Plan agree with the rest of the system instead of standing apart.
#
# Collapsing the view's day grain to one row per week is LOSSLESS, verified rather
# than assumed: for every fiscal year the number of distinct (week, start, end)
# combinations equals the number of weeks across all 693 stores.
#
# WEEK_ID is the FISCAL WEEK NUMBER, so it repeats every fiscal year and a bare
# `WEEK_ID BETWEEN` would silently union three years. Every read therefore pins
# FY_YEAR: `fyYear` from the request when supplied, else the fiscal year containing
# today (IST), else the latest year the calendar holds.
WEEK_CAL = 'V_AKS_TRF_WEEK_CALENDAR'

# Weekly Sale Qty source. WAS SLV_TRF_SALE_QTY, an uploaded wide table. NOW DERIVED
# from the Day Wise Plan: GLD_MONTH_PLAN_DAY_WISE.WITH_STR_FINAL_Q summed per
# store x maj-cat into the financial calendar's fiscal weeks and pivoted to
# WK_1..WK_48 by AKS_SILVER.V_AKS_TRF_SALE_QTY (db-scripts/282). Same columns, same
# shape, so nothing downstream of the read changes.
#
# Two things the view cannot help with, both worth knowing before reading a plan:
#   * It is scoped to the LATEST saved month-plan session. Summing across sessions
#     would multiply, and orphaned day-wise rows whose save-log entry was deleted
#     are excluded by the join.
#   * Only the weeks the month plan COVERS carry quantity, and a week straddling a
#     month boundary is PARTIAL. Generate every month before trusting week totals.
SALE_QTY = 'AKS_TRF_SALE_QTY_DERIVED'   # snapshot, not the view — see below

# Weekly Display Qty source. WAS SLV_TRF_DISP_QTY, an uploaded wide table. NOW DERIVED
# from the Space Plan: Fixture Core's "FINAL DISP QTY", summed off floor and sub-div to
# store x maj-cat, then spread across fiscal weeks by the month rule
#   weeks 1-2 of a month -> THAT month's value;  weeks 3+ -> the NEXT month's
# because the display is reset partway through a month for the month ahead.
#
# NOT a view: the Space Plan writes a fresh SPACE_PLAN_<period>_<timestamp> table per
# run, and a view cannot follow a rotating name. AKS_SILVER.SP_AKS_TRF_DISP_QTY_FROM_
# SPACE_PLAN resolves the latest ACCEPTED run per plan month from AKS_OPS.SP_SAVE_LOG
# and refreshes this table (db-scripts/284). CONSEQUENCE: it is a snapshot, not live —
# re-run the proc after each Fixture Core run.
#
# FINAL DISP QTY is a LEVEL (how much is on the floor), not a flow, so every week of a
# source month carries the FULL month value. It is not divided between the weeks.
#
# A month with no ACCEPTED run contributes 0, deliberately, so the gap shows rather
# than being papered over with a stale month.
#
# NOW READ THROUGH THE SEASONAL CAP (db-scripts/287). V_AKS_TRF_REV_DISP_QTY is a view
# over AKS_TRF_DISP_QTY_DERIVED that applies the same rule the MONTHLY family has always
# applied in recomputeRevised() (planning-service/src/routes/akash/transferInMonth.js):
#
#     SSN IN ('OC','W','PW')  ->  MAX( MIN(DISP_wk, sale over wk+1 .. WK_53), 0 )
#     otherwise               ->  MAX( DISP_wk, 0 )
#
# so a seasonal category is never given more floor display than it can still sell before
# the year ends. Every other season passes through untouched — measured, the non-seasonal
# total is identical to the raw display to the rupee.
#
# THE WINDOW IS THE REST OF THE FISCAL YEAR, not a rolling 52 weeks: the weekly sale view
# is one fiscal year wide, so a "next 52 weeks" window would silently truncate at WK_53
# while still calling itself 52 weeks. It follows that WK_53 has no sale ahead of it and
# every seasonal category reads 0 there, which is the same edge the monthly rule has at
# its own last slot.
#
# CONSEQUENCE WORTH KNOWING BEFORE READING A PLAN: the cap is only as good as the Month
# Plan behind V_AKS_TRF_SALE_QTY. A store with no saved month plan has no sale ahead, so
# its seasonal categories revise to 0 and the weekly plan under-transfers them. Measured
# 2026-08-24 that was 452 of 454 stores. Generate the Month Plan for every store and this
# follows; it is deliberately not softened into "fall back to raw display", for the same
# reason a month with no Fixture Core run reads 0 rather than reusing a stale month.
#
# Same shape and same columns as the table it caps, so nothing downstream of the read
# changes. REVERTING is this one constant.
# The SNAPSHOT, not V_AKS_TRF_REV_DISP_QTY. That view aggregates with FLOAT SUM, and
# in a parallel engine float addition is order-dependent: measured 2026-08-24, the view
# MINUS ITSELF returned 5,085 of 191,588 rows in a single query. Reading it directly meant
# the weekly plan consumed slightly different display quantities on every run, which no
# amount of re-running could reconcile. SP_AKS_TRF_REV_DISP_QTY_BUILD freezes one
# evaluation; the view remains the definition of the seasonal cap.
DISP_QTY = 'AKS_TRF_REV_DISP_QTY_DERIVED'

# Store opening stock. WAS SLV_TRF_STORE_STOCK, an uploaded snapshot. NOW DERIVED at
# the PREVIOUS MONTH'S CLOSING date — as-of August reads 31 July, never the latest
# available date — by SP_AKS_TRF_STORE_STOCK_FROM_STOCK_DATA (db-scripts/286):
#
#   STK_QTY = SUM(ET_STOCK_DATA.LABST) over LGORT 0001,0002,0004,0005,0006,0008,
#             0009,0017,0099   (0099 restricted to real stores)
#           + SUM(ZWM_PRD_HUB.QTY) by destination store, all hubs pooled
#           + SUM(LQUA.VERME) where LGTYP='V04' and bin='IN-TRANSIT'   <- SIGNED
#
# THREE THINGS THAT LOOK WRONG AND ARE NOT:
#   * There is NO separate in-transit term. LGORT 0099 IS the in-transit stock —
#     GOLD.INV_TRANSIT_CURRENT is a mart over it and matched on 7,67,866 of 7,68,199
#     shared keys, so adding both would double ~1.1 crore units.
#   * V04_TRANSIT_Q is NEGATIVE (-87.8 lakh). That is the data, not a defect, and it
#     makes STK_QTY negative on ~6,200 rows. The three component columns are stored
#     so a negative total is always traceable to its term.
#   * Only the ET term is back-dated. ZWM_PRD_HUB holds ONE date and LQUA is current
#     state, so those two are as-of-now. SOURCE_NOTE records it on every row.
#
# SUPERSEDED 2026-09-24: the engine now reads the MONTHLY upload (Transfer In
# (Monthly) > Bulk Upload > Store Stock) through V_AKS_TRF_STORE_STOCK_FROM_MTF
# (db-scripts/397), which multiplies the MTF thousands back to units and exposes the
# latest SNAP_DATE only. The derived table above is still there, unread.
STORE_STOCK = 'V_AKS_TRF_STORE_STOCK_FROM_MTF'

# ── Weekly Sale / Display source: WEEK WISE PLAN LIVE (2026-09-23) ──────────────
# The main weekly Transfer In run no longer reads SALE_QTY / DISP_QTY above; it
# reads AKS_GOLD.GLD_MONTH_PLAN_WEEK_WISE (db-scripts/390, 394, 395), the table
# the Week Wise Plan Live page and the Bulk Upload "Week Wise Plan Live" view
# show, so the plan is built on the numbers the planners look at:
#
#     SALE_Q          WITH_STR_FINAL_Q x COALESCE(QTY_DIV, 1) / QTY_UNIT  (thousands)
#     DISP_Q_NEXT     PUR_REV_DISP_QTY, as stored, of the NEXT week
#     RAW_DISP_Q_NEXT PUR_DISP_QTY,     as stored, of the next week (reference)
#
# CHANGED 2026-09-24 (user decision, client template): the display is the
# PURCHASE Rev Disp Qty - the display of week W + purchase lead + 1, stored on
# week W by the roll-up - in place of REV_DISP_QTY, and it is no longer x 1000.
# The paragraph below on units is why x 1000 existed: the display columns hold
# MTF thousands while sale was in units. Since 2026-09-24 the whole weekly plan is
# in thousands (QTY_UNIT), so display, sale and stock share one unit again.
#
# UNITS. The roll-up stores sale qty / 1,000 from 2026-09-23 and stamps that
# divisor as QTY_DIV; NULL = rolled up earlier = raw units. The two display
# columns are copied from SLV_MTF_DISP_QTY / SLV_MTF_REVISED_DISP_QTY, which hold
# THOUSANDS (the MTF convention), so they are always x1000. Measured W30 FY
# 2026-27: DISP_QTY 28,667 -> 2.87 crore units against 36.5 lakh units of sale.
#
# DISPLAY IS A MONTH LEVEL. Every week of a month carries that month's display
# (keyed on the week's majority month) - the same "level, not a flow" the Fixture
# Core source had.
#
# ONE SESSION PER WEEK, never a sum: several saved sessions can hold the same
# days. Same order as the page (WeekWisePlanLive.jsx): a session whose month
# plan still exists, then one with values, then the most days, then newest.
#
# Purchase Plan follows without a change of its own: it sums this run's TRF_IN_Q.
# Sub-level (aks_sub_level_compute.py) still reads SALE_QTY / DISP_QTY.
WEEK_WISE = 'GLD_MONTH_PLAN_WEEK_WISE'
MTF_QTY_SCALE = 1000

# PLAN UNIT = THOUSANDS (user decision 2026-09-24, client template): the weekly
# Transfer In and Purchase Plan hold every quantity in thousands, as the template
# and the MTF uploads do - no x 1000 anywhere. Sources in units are divided by it:
# Week Wise sale (x QTY_DIV = units, then / QTY_UNIT), the store / DC stock views
# (which x 1000 the uploads), delivery pending and GRC (SAP units). Display
# (PUR_REV_DISP_QTY) is already thousands and is read as stored.
QTY_UNIT = 1000

# SALE COVER (client template col P): the Monthly Store Cover Days upload.
COVER_DAYS = 'SLV_MTF_STORE_COVER_DAYS_LONG'
# Weeks read past End Week: CW+1 / CW+2 and the next week's display (template),
# and CW+3..CW+6 for DC_MBQ (db-scripts/401).
LOOKAHEAD_WEEKS = 6


def fy_label_of(fy_year: int) -> str:
    """2026 -> '2026-27', the FY spelling of the Day / Week Wise tables."""
    return f"{fy_year}-{(fy_year + 1) % 100:02d}"


def load_week_wise_into(fy_year: int, nums: Sequence[int], sw: dict, conn,
                        sale_map: dict, disp_map: dict, raw_map: dict) -> int:
    """Sale, capped display and raw display for one fiscal year, written straight
    into the three {ST_CD: {MAJ_CAT: {plan key: qty}}} maps (keyed like
    algo_weeks()). Returns the number of store x category rows read.

    Pivoted in SQL (long form is ~1 crore rows a year), and only for ``nums`` -
    the weeks of this fiscal year the run covers - cast to FLOAT and streamed.
    It used to fetchall all 53 weeks x 3 measures as Decimals (~100 bytes each)
    and copy them into three lists: ~4 GB per fiscal year, so a cross-year run
    hit 12 GB before the algorithm started (2026-09-24)."""
    if not nums:
        return 0
    parts = ['w.FY = @fy']
    if 'st' in sw:
        parts.append('w.ST_CD = @st')
    if 'mc' in sw:
        parts.append('w.MAJ_CAT = @mc')

    def piv(prefix, expr):
        return ', '.join(
            f"SUM(IFF(w.FY_WEEK = '{n}', {expr}, 0))::FLOAT AS {prefix}_{n}" for n in nums)

    # Units (QTY_DIV undoes the roll-up's / 1000; NULL = a raw-units row), then
    # thousands. Rolled up with QTY_DIV 1000 this is the stored value itself.
    sale = f'w.WITH_STR_FINAL_Q * COALESCE(w.QTY_DIV, 1) / {QTY_UNIT}'
    base = int(fy_year) * 100
    n_rows = 0
    for r in sfdb.iter_rows(f"""
        WITH pick AS (
          SELECT FY_WEEK, SESSION_ID FROM (
            SELECT w.FY_WEEK, w.SESSION_ID,
                   IFF(MAX(l.SESSION_ID) IS NULL, 1, 0) AS ORPHAN,
                   IFF(COUNT(w.WEEK_CONTRI) > 0, 1, 0)  AS HAS_VALUES,
                   MAX(w.DAYS_IN_WEEK) AS DAYS, MAX(w.UPDATE_DT) AS LAST_UPD
            FROM {GLD}.{WEEK_WISE} w
            -- A multi-FY day-wise session (db-scripts/515) has no save-log row of
            -- its own: it is live when the month plan it was cut from still is.
            LEFT JOIN (SELECT SESSION_ID FROM V2RETAIL.AKS_OPS.MONTH_PLAN_SAVE_LOG
                       UNION
                       SELECT d.SESSION_ID
                         FROM {GLD}.GLD_MONTH_PLAN_DAY_WISE d
                         JOIN V2RETAIL.AKS_OPS.MONTH_PLAN_SAVE_LOG s
                           ON s.SESSION_ID = d.SOURCE_SESSION_ID
                        WHERE d.SOURCE_SESSION_ID IS NOT NULL
                          AND d.SESSION_ID IN (SELECT DISTINCT SESSION_ID FROM {GLD}.{WEEK_WISE}
                                                WHERE FY = @fy)) l
              ON l.SESSION_ID = w.SESSION_ID
            WHERE w.FY = @fy
            GROUP BY w.FY_WEEK, w.SESSION_ID)
          QUALIFY ROW_NUMBER() OVER (PARTITION BY FY_WEEK
                    ORDER BY ORPHAN, HAS_VALUES DESC, DAYS DESC, LAST_UPD DESC) = 1
        )
        SELECT w.ST_CD, w.MAJ_CAT,
               {piv('S', sale)},
               {piv('D', 'w.PUR_REV_DISP_QTY')},
               {piv('R', 'w.PUR_DISP_QTY')}
        FROM {GLD}.{WEEK_WISE} w
        JOIN pick p ON p.FY_WEEK = w.FY_WEEK AND p.SESSION_ID = w.SESSION_ID
        WHERE {' AND '.join(parts)}
        GROUP BY w.ST_CD, w.MAJ_CAT
    """, {'fy': fy_label_of(fy_year), **sw}, conn=conn):
        n_rows += 1
        st, mc = r['ST_CD'], r['MAJ_CAT']
        for m, prefix in ((sale_map, 'S'), (disp_map, 'D'), (raw_map, 'R')):
            cell = m.setdefault(st, {}).setdefault(mc, {})
            for n in nums:
                v = r.get(f'{prefix}_{n}')
                cell[base + n] = float(v) if v is not None else 0.0
    return n_rows


def week_calendar_sql(order_by: str) -> str:
    """The weeks-in-range read, shared by the weekly TRF, Purchase Plan and
    Sub-Level loaders.

    `order_by` is a parameter because the callers genuinely differ: the sub-level
    route orders by WEEK_ID and the weekly TRF route by FY_YEAR, FY_WEEK. The
    carry-forward chain follows list order, so unifying them would move every
    opening stock. Kept as-is.
    """
    return f"""
        SELECT WEEK_ID, FY_WEEK, FY_YEAR, YEAR_WEEK, WK_ST_DT, WK_END_DT
        FROM {SLV}.{WEEK_CAL}
        WHERE WEEK_ID BETWEEN @s AND @e
          AND FY_YEAR = COALESCE(
                @fy,
                -- the fiscal year containing today (IST); MAX only if the
                -- calendar does not cover today. Plain MAX picked FY 2027 once
                -- the calendar was loaded a year ahead (2026-09-24).
                (SELECT MAX(FY_YEAR) FROM {SLV}.{WEEK_CAL}
                  WHERE CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::DATE
                        BETWEEN WK_ST_DT AND WK_END_DT),
                (SELECT MAX(FY_YEAR) FROM {SLV}.{WEEK_CAL}))
        ORDER BY {order_by}
    """


# ── Runs that cross a fiscal year ────────────────────────────────────────────
# Week Wise Plan Live spans fiscal years (2026-09-24: 2026-27 W23 .. 2027-28 W23),
# and a plan run may too: fyYear+startWeekId .. endFyYear+endWeekId. WEEK_ID and
# FY_WEEK are week NUMBERS that repeat every year, and the shared algorithms key
# every lookup on them (sale / display by FY_WEEK, transfer-out and delivery
# pending by WEEK_ID, GRT % by FY_WEEK). So the Snowflake routes hand the
# algorithm a PLAN KEY instead - FY_YEAR * 100 + week (202653, 202701) - in both
# WEEK_ID and FY_WEEK, key every map the same way, and restore the real values on
# the rows before the write. The algorithms themselves are untouched, so the
# MSSQL engines stay byte-identical, and the carry-forward chain (closing stock ->
# next opening, next week's display, CW+1..CW+4) runs straight across the year
# boundary. A single-FY run is just the one-year case of the same path.
PLAN_KEY = '(FY_YEAR * 100 + WEEK_ID)'

CURRENT_FY_SQL = f"""
    SELECT COALESCE(
        (SELECT MAX(FY_YEAR) FROM {SLV}.{WEEK_CAL}
          WHERE CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::DATE
                BETWEEN WK_ST_DT AND WK_END_DT),
        (SELECT MAX(FY_YEAR) FROM {SLV}.{WEEK_CAL}))
"""


def plan_range(req, conn) -> tuple[int, int]:
    """(start key, end key) of a request. fyYear defaults to the fiscal year
    containing today (IST); endFyYear defaults to fyYear."""
    fy = as_int(req.fyYear) if req.fyYear else as_int(sfdb.scalar(CURRENT_FY_SQL, conn=conn))
    efy = as_int(getattr(req, 'endFyYear', None)) or fy
    return fy * 100 + int(req.startWeekId), efy * 100 + int(req.endWeekId)


def plan_scope(sk: int, ek: int) -> tuple[str, dict]:
    """The week predicate of a run, for its reads, delete and backfills. Keyed
    on FY_YEAR as well: the old `WEEK_ID BETWEEN` alone deleted the same week
    numbers of every other fiscal year in the table."""
    return f'{PLAN_KEY} BETWEEN @sk AND @ek', {'sk': sk, 'ek': ek}


def load_plan_weeks(sk: int, ek: int, conn) -> list[dict]:
    """Calendar weeks from key sk to ek, in plan order, each with its 'KEY'."""
    where, binds = plan_scope(sk, ek)
    weeks = normalise_weeks(sfdb.query(f"""
        SELECT WEEK_ID, FY_WEEK, FY_YEAR, YEAR_WEEK, WK_ST_DT, WK_END_DT
        FROM {SLV}.{WEEK_CAL}
        WHERE {where}
        ORDER BY FY_YEAR, FY_WEEK
    """, binds, conn=conn))
    for w in weeks:
        w['KEY'] = w['FY_YEAR'] * 100 + w['WEEK_ID']
    return weeks


def algo_weeks(weeks: list[dict]) -> list[dict]:
    """The weeks as the algorithm sees them: the plan key in WEEK_ID and FY_WEEK.
    YEAR_WEEK stays real, so the algorithm's label needs no repair."""
    return [{**w, 'WEEK_ID': w['KEY'], 'FY_WEEK': w['KEY']} for w in weeks]


def restore_real_weeks(rows: list[dict], weeks: list[dict]) -> None:
    """In place: plan key -> real WEEK_ID / FY_WEEK, and FY per row (the
    algorithm stamps one fy_label on every row, which is wrong across a year)."""
    real = {w['KEY']: (w['WEEK_ID'], w['FY_WEEK'], str(w['FY_YEAR'])) for w in weeks}
    for r in rows:
        wid, fwk, fy = real[r['WEEK_ID']]
        r['WEEK_ID'] = wid
        r['FY_WEEK'] = fwk
        r['FY'] = fy


def normalise_months(rows) -> list[dict]:
    out = []
    for r in rows_to_dicts(rows):
        for c in ('MONTH_ID', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_SEQ'):
            if c in r:
                r[c] = as_int(r.get(c))
        out.append(r)
    return out


def gold_delete(conn, table: str, where: str, params: dict | None = None) -> int:
    """Scoped DELETE on an AKS_GOLD plan table. Runs on the caller's connection."""
    return sfdb.execute(f"DELETE FROM {GLD}.{table} WHERE {where}", params, conn=conn)


def gold_truncate(conn, table: str) -> None:
    sfdb.execute(f"TRUNCATE TABLE {GLD}.{table}", conn=conn)


_SCALE_CACHE: dict[str, dict[str, int]] = {}


def numeric_scales(table: str) -> dict[str, int]:
    """Decimal scale of each NUMBER column of an AKS_GOLD table, cached.

    Needed because of a real divergence between the two write paths, measured on
    live data (3 rows in 3064 on the weekly Purchase Plan):

      * pyodbc hands SQL Server the BINARY DOUBLE. ``CAST(x AS DECIMAL(18,4))``
        then rounds the true binary value — 1.18455 is really
        1.1845499999999999, so it stores 1.1845.
      * ``write_rows`` stages a CSV, so the value crosses as the TEXT
        "1.18455". Snowflake parses that as an EXACT decimal, sees a genuine
        half-way case, rounds half-up, and stores 1.1846.

    Both databases agree when given the same float — verified directly:
    ``CAST(CAST(1.18455 AS FLOAT) AS DECIMAL(18,4))`` and
    ``1.18455::FLOAT::NUMBER(18,4)`` both give 1.1845. The disagreement is
    purely an artefact of serialising through text. Rounding each float to its
    OWN column's scale before staging removes it: the CSV then carries the value
    the column would have held anyway.

    Per-column, not a flat 4: GRT_CONS_PCT and CONT_PCT are scale 6, and
    flattening them to 4 would quietly truncate a contribution percentage.
    """
    key = table.upper()
    if key not in _SCALE_CACHE:
        rows = sfdb.query(
            "SELECT COLUMN_NAME, NUMERIC_SCALE FROM V2RETAIL.INFORMATION_SCHEMA.COLUMNS "
            "WHERE TABLE_SCHEMA = 'AKS_GOLD' AND TABLE_NAME = @t AND DATA_TYPE = 'NUMBER'",
            {'t': key})
        _SCALE_CACHE[key] = {
            r['COLUMN_NAME']: int(r['NUMERIC_SCALE'])
            for r in rows if r['NUMERIC_SCALE'] is not None
        }
    return _SCALE_CACHE[key]


def gold_write(
    conn,
    table: str,
    columns: Sequence[str],
    rows: Sequence[dict],
    *,
    ssn_col: str | None = 'SSN',
) -> int:
    """Bulk-load plan rows into AKS_GOLD.

    Replaces ``cursor.executemany`` / bcp. Row-by-row INSERT through the
    connector is 100-300 ms per statement here; a 2.4M-row plan would never
    finish. Columns are quoted so ``CM+1_TRF_OUT_Q`` — a real column name, with
    a plus sign — survives. MSSQL spells that ``[CM+1_TRF_OUT_Q]``; brackets do
    not exist in Snowflake and would be parsed as an array subscript.

    Returns rows loaded, and ``sfdb.write_rows`` already raises if COPY loaded a
    different count than was staged.
    """
    if not rows:
        return 0
    quoted = [f'"{c}"' for c in columns]
    ssn_idx = columns.index(ssn_col) if (ssn_col and ssn_col in columns) else None
    scales = numeric_scales(table)
    # (index, scale) for the columns that need quantising. Precomputed once, not
    # per row — this runs millions of times on a full monthly plan.
    rounders = [(i, scales[c]) for i, c in enumerate(columns) if c in scales]

    def _tuples():
        for r in rows:
            t = [r.get(c) for c in columns]
            if ssn_idx is not None:
                t[ssn_idx] = ssn_in(t[ssn_idx])
            for i, sc in rounders:
                v = t[i]
                # Only floats. A Decimal is already exact, and int/str/date must
                # not be touched.
                if type(v) is float:
                    t[i] = round(v, sc)
            yield t

    res = sfdb.write_rows(f"{GLD}.{table}", quoted, _tuples(), conn=conn)
    return int(res['rows_loaded'])


# The week-wise GRC snapshot (db-scripts/288), read by the backfill below.
GRC_SRC = 'AKS_TRF_GRC_WK_DERIVED'


def backfill_grc_q(conn, table: str, where: str, params: dict | None = None,
                   divisor: int = 1) -> int:
    """Fill GRC_Q on an AKS_GOLD plan table from the week-wise GRC snapshot.

    A SET-BASED UPDATE after the plan write, deliberately, and NOT a new key on
    the algorithm's row dicts. Two structural reasons:

      * ``compute_transfer_in`` and ``compute_purchase_plan`` are the SAME
        function objects the MSSQL routes call - see this module's header.
        Emitting a new column there would change BOTH engines, and only the
        Snowflake mirror has this table column.
      * An all-stores weekly run already holds 13.5 M row tuples in this process
        before the COPY, and that has OOM-killed the service (see the
        single-flight note further down). One more key per dict is 13.5 M more
        entries for a value Snowflake can join in one statement.

    GRC IS RDC-GRAIN. On TRF_IN_PLAN, which is store-grain, the RDC's figure is
    REPEATED onto every store of that RDC. It is not a store quantity: summing it
    across stores multiplies the RDC total by the store count.

    Matched on FY_YEAR as well as WEEK_ID. The snapshot holds ONE fiscal year at a
    time (SP_AKS_TRF_GRC_WK_BUILD truncates and rebuilds), and WEEK_ID is a week
    NUMBER that repeats every year, so matching on WEEK_ID alone would silently
    attach one year's receipts to another year's plan.

    Left NULL where the snapshot has no row for that RDC x category - a real
    distinction from the 0 it does carry for a week in which nothing arrived.
    """
    wk = ', '.join(f'WK_{n}' for n in AKS_WEEK_NUMS)
    # The joined columns are renamed G_*, which is not cosmetic. `where` arrives as
    # bare predicates from the caller's scope_clause - 'WEEK_ID BETWEEN @s AND @e',
    # 'MAJ_CAT = @mc' - and the snapshot has WEEK_ID and MAJ_CAT of its own, so
    # unprefixed names made the statement fail with "ambiguous column name
    # 'WEEK_ID'". Renaming leaves exactly one candidate for each bare name: the
    # target table. Qualifying `where` by string surgery at every call site would
    # have been the fragile way to fix the same thing.
    return sfdb.execute(f"""
        UPDATE {GLD}.{table} t
        SET GRC_Q = g.G_Q / {int(divisor)}
        FROM (
            SELECT FY_YEAR AS G_FY, RDC_CD AS G_RDC, MAJ_CAT AS G_CAT,
                   TRY_TO_NUMBER(SUBSTR(WK, 4)) AS G_WEEK, Q AS G_Q
            FROM (SELECT FY_YEAR, RDC_CD, MAJ_CAT, {wk}
                  FROM {SLV}.{GRC_SRC}
                  WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM {SLV}.{GRC_SRC}))
            UNPIVOT (Q FOR WK IN ({wk}))
        ) g
        WHERE t.RDC_CD  = g.G_RDC
          AND t.MAJ_CAT = g.G_CAT
          AND t.WEEK_ID = g.G_WEEK
          AND t.FY_YEAR = g.G_FY
          AND {where}
    """, params, conn=conn)


def backfill_hierarchy(conn, table: str, where: str, params: dict | None = None) -> int:
    """Fill SEG / DIV / SUB_DIV / MAJ_CAT_NM from SLV_TRF_PRODUCT_HIERARCHY.

    TRF_IN_PLAN has carried the hierarchy since it was built; PURCHASE_PLAN never
    did - measured 2026-08-25 it had 39 columns and SSN was the only one of the
    five - so a Purchase Plan export had nothing to group or pivot on. Added the
    same way GRC_Q is, and for the same reason: the algorithm is shared with the
    MSSQL route.

    THE JOIN IS h.MAJ_CAT_NM = t.MAJ_CAT, which reads wrong and is not: the
    hierarchy view's MAJ_CAT_NM column holds the value the plan carries as
    MAJ_CAT. That is exactly how the weekly engine reads it - ``hier_map`` is
    keyed by ``r['MAJ_CAT_NM']`` and looked up with ``hier_map.get(MAJ_CAT)`` -
    and mirroring it keeps the two plans agreeing about the same category.

    The second statement reproduces the algorithm's
    ``hier.get('MAJ_CAT_NM') or MAJ_CAT`` fallback. UPDATE ... FROM is an inner
    join, so a category the hierarchy does not list would otherwise keep NULL
    here where TRF_IN_PLAN shows the code.
    """
    # Renamed H_* for the same ambiguity reason as backfill_grc_q above.
    n = sfdb.execute(f"""
        UPDATE {GLD}.{table} t
        SET SEG = h.H_SEG, DIV = h.H_DIV, SUB_DIV = h.H_SUB_DIV, MAJ_CAT_NM = h.H_CAT_NM
        FROM (SELECT SEG AS H_SEG, DIV AS H_DIV, SUB_DIV AS H_SUB_DIV,
                     MAJ_CAT_NM AS H_CAT_NM
              FROM {SLV}.SLV_TRF_PRODUCT_HIERARCHY) h
        WHERE h.H_CAT_NM = t.MAJ_CAT
          AND {where}
    """, params, conn=conn)
    sfdb.execute(f"""
        UPDATE {GLD}.{table}
        SET MAJ_CAT_NM = MAJ_CAT
        WHERE MAJ_CAT_NM IS NULL
          AND {where}
    """, params, conn=conn)
    return n


def assert_no_duplicates(conn, table: str, key_cols: Sequence[str], where: str,
                         params: dict | None = None) -> None:
    """Post-write uniqueness assertion.

    Snowflake enforces no UNIQUE constraint, so this IS the constraint (build
    status lesson 10). Runs AFTER the load but the load is scoped by the same
    DELETE, so a failure names the colliding group rather than leaving a
    half-truth in place silently.
    """
    keys = ', '.join(f'"{c}"' for c in key_cols)
    dup = sfdb.query_one(
        f"SELECT {keys}, COUNT(*) AS N FROM {GLD}.{table} WHERE {where} "
        f"GROUP BY {keys} HAVING COUNT(*) > 1 LIMIT 1",
        params, conn=conn,
    )
    if dup:
        raise RuntimeError(
            f"{table}: duplicate rows for key ({', '.join(key_cols)}) — first colliding "
            f"group {dup.as_dict()}. The compute wrote a grain it does not own."
        )


def scope_clause(parts: list[str]) -> str:
    return ' AND '.join(parts)


# ═══════════════════════════════════════════════════════════════════════════════
# WEEKLY TRANSFER IN
# ═══════════════════════════════════════════════════════════════════════════════
class TrfInRequest(BaseModel):
    startWeekId: int
    endWeekId: int
    stCd: Optional[str] = None
    majCat: Optional[str] = None
    createdBy: Optional[str] = 'system'
    coverDaysCm1: float = 14
    coverDaysCm2: float = 0
    # Pins which fiscal year startWeekId refers to (default: the FY containing
    # today, IST). WEEK_ID is a fiscal week number and repeats yearly.
    fyYear: Optional[int] = None
    # Fiscal year of endWeekId, for a run that crosses a year (default fyYear).
    endFyYear: Optional[int] = None


def load_trf_in_inputs(req: TrfInRequest, conn) -> dict:
    """The eight reads of routes/transfer_in.py, against AKS_SILVER.

    Split out so the parity harness can diff the loaded inputs against the MSSQL
    loader's before the algorithm ever runs — if the inputs match and the
    algorithm is the same object, the outputs cannot differ.
    """
    for obj in (WEEK_CAL, 'SLV_TRF_STORE_MASTER', 'SLV_DIM_PRODUCT',
                'SLV_TRF_BIN_CAPACITY',
                STORE_STOCK, 'SLV_TRF_PRODUCT_HIERARCHY', COVER_DAYS):
        require_object(obj)
    require_object(WEEK_WISE, schema='AKS_GOLD')

    # 1. Weeks in range — ORDER BY FY_YEAR, FY_WEEK exactly as the original, now
    #    by plan key so the range may cross a fiscal year (see PLAN_KEY).
    sk, ek = plan_range(req, conn)
    weeks = load_plan_weeks(sk, ek, conn)
    # 1b. The LOOKAHEAD_WEEKS calendar weeks after End Week (they may be in the
    #     next FY): the template's CW+1 / CW+2 sale, the next week's display and
    #     DC_MBQ's CW+3..CW+6 of the last plan weeks are read from them. They are
    #     looked up, never written.
    ahead = normalise_weeks(sfdb.query(f"""
        SELECT WEEK_ID, FY_WEEK, FY_YEAR FROM {SLV}.{WEEK_CAL}
        WHERE {PLAN_KEY} > @ek
        ORDER BY FY_YEAR, FY_WEEK
        LIMIT {LOOKAHEAD_WEEKS}
    """, {'ek': ek}, conn=conn))
    for w in ahead:
        w['KEY'] = w['FY_YEAR'] * 100 + w['WEEK_ID']
    # The week's majority month (its 4th day of 7), the month SALE COVER is read for.
    for w in weeks:
        st = w.get('WK_ST_DT')
        w['COVER_MONTH'] = (st + timedelta(days=3)).replace(day=1) if st else None

    # 2. Store × category combos.
    cp: dict[str, Any] = {}
    store_filter = cat_filter = ''
    if req.stCd:
        store_filter = 'AND s.ST_CD = @st'
        cp['st'] = req.stCd
    if req.majCat:
        cat_filter = 'AND p.MAJ_CAT = @mc'
        cp['mc'] = req.majCat
    # WHO GETS PLANNED IS THE TWO MASTER PAGES AND NOTHING ELSE - the store
    # master (via SLV_TRF_STORE_MASTER) x the PRODUCT master. This used to
    # CROSS JOIN SLV_TRF_BIN_CAPACITY, which made an upload file the category
    # master; measured 2026-09-15 that planned 23 categories the product master
    # does not define and silently skipped 114 that it does (383 vs 474).
    # Bin capacity owns two numbers the master does not carry, so it is a LEFT
    # JOIN: a category with no row there is still planned, with BIN_CAP NULL.
    # Same change as the monthly family - see aks_transfer_in_month.py.
    combos = rows_to_dicts(sfdb.query(f"""
        SELECT s.ST_CD, s.ST_NM, s.RDC_CD, s.RDC_NM, s.HUB_CD, s.HUB_NM,
               s.AREA, s.STATE, s.OP_DATE, s.STATUS, p.MAJ_CAT, b.BIN_CAP, b.BIN_CAP_DC_TEAM
        FROM {SLV}.SLV_TRF_STORE_MASTER s
        CROSS JOIN {SLV}.SLV_DIM_PRODUCT p
        LEFT JOIN {SLV}.SLV_TRF_BIN_CAPACITY b ON b.MAJ_CAT = p.MAJ_CAT
        WHERE (s.STATUS IS NULL OR s.STATUS NOT IN ('CLOSED','INACTIVE'))
        {store_filter} {cat_filter}
    """, cp or None, conn=conn))

    # AREA is NUMBER in SLV_TRF_STORE_MASTER but VARCHAR in TRF_IN_PLAN, and the
    # algorithm passes it straight through. Decimal('1234.00') would be stored as
    # "1234.00" where the MSSQL engine stored "1234"; normalise at the boundary.
    for c in combos:
        if c.get('AREA') is not None:
            a = c['AREA']
            try:
                c['AREA'] = str(int(a)) if float(a) == int(float(a)) else str(float(a))
            except (TypeError, ValueError):
                c['AREA'] = str(a)

    # 3. Sale / display quantity (WK_1..WK_53), from Week Wise Plan Live - see
    #    WEEK_WISE. One read per fiscal year the run touches, merged into maps
    #    keyed by plan key (load_week_wise_into), so W1 of one year is never W1 of
    #    another.
    sw: dict[str, Any] = {}
    sale_parts = []
    if req.stCd:
        sale_parts.append('ST_CD = @st')
        sw['st'] = req.stCd
    if req.majCat:
        sale_parts.append('MAJ_CAT = @mc')
        sw['mc'] = req.majCat
    # Only the run's own weeks are read (the algorithm reads sale at week i and
    # display at week i+1, both inside the range).
    sale_map: dict = {}
    disp_map: dict = {}
    raw_disp_map: dict = {}
    n_read = 0
    for fy in dict.fromkeys(w['FY_YEAR'] for w in weeks):
        nums = sorted({int(w['WEEK_ID']) for w in weeks if w['FY_YEAR'] == fy})
        n_read += load_week_wise_into(fy, nums, sw, conn, sale_map, disp_map, raw_disp_map)
    # has_sale judges the plan weeks only; the lookahead weeks are read after it.
    has_sale = n_read > 0
    for fy in dict.fromkeys(w['FY_YEAR'] for w in ahead):
        nums = sorted({int(w['WEEK_ID']) for w in ahead if w['FY_YEAR'] == fy})
        load_week_wise_into(fy, nums, sw, conn, sale_map, disp_map, raw_disp_map)

    # 4. Opening stock — latest snapshot per store × category.
    stk_where = ''.join(
        f' AND {c} = @{k}' for c, k in (('ST_CD', 'st'), ('MAJ_CAT', 'mc')) if k in sw)
    stk_map: dict = {}
    for row in sfdb.query(f"""
        SELECT ST_CD, MAJ_CAT, STK_QTY FROM {SLV}.{STORE_STOCK}
        WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM {SLV}.{STORE_STOCK})
        {stk_where}
    """, sw or None, conn=conn):
        # The view is units (x 1000 of the upload); the plan is thousands.
        stk_map.setdefault(row['ST_CD'], {})[row['MAJ_CAT']] = as_float(row.get('STK_QTY')) / QTY_UNIT

    # 5. Product hierarchy. SSN mapped out of the sentinel so the algorithm sees
    #    what the MSSQL engine sees.
    hier_records = rows_to_dicts(sfdb.query(
        f"SELECT SEG, DIV, SUB_DIV, MAJ_CAT_NM, SSN FROM {SLV}.SLV_TRF_PRODUCT_HIERARCHY",
        conn=conn))
    for r in hier_records:
        r['SSN'] = ssn_out(r.get('SSN'))
    hier_map = {r['MAJ_CAT_NM']: r for r in hier_records if r.get('MAJ_CAT_NM')}

    # 6. SALE COVER: the Monthly Store Cover Days upload, store x month. Shown on
    #    the row (COVER_DAYS_CM1); the template's MBQ does not use it.
    months = sorted({w['COVER_MONTH'] for w in weeks if w.get('COVER_MONTH')})
    cover_map: dict = {}
    if months:
        cv = {'m0': months[0], 'm1': months[-1]}
        if req.stCd:
            cv['st'] = req.stCd
        for row in sfdb.query(f"""
            SELECT ST_CD, MONTH_DATE, MAX(COVER_DAYS) AS COVER_DAYS
            FROM {SLV}.{COVER_DAYS}
            WHERE MONTH_DATE BETWEEN @m0 AND @m1 {'AND ST_CD = @st' if req.stCd else ''}
            GROUP BY ST_CD, MONTH_DATE
        """, cv, conn=conn):
            if row.get('COVER_DAYS') is not None:
                cover_map.setdefault(row['ST_CD'], {})[row['MONTH_DATE']] = int(round(float(row['COVER_DAYS'])))

    return {
        'weeks': weeks, 'ahead': ahead, 'sk': sk, 'ek': ek, 'combos': combos,
        'sale_map': sale_map, 'disp_map': disp_map, 'raw_disp_map': raw_disp_map,
        'stk_map': stk_map, 'hier_map': hier_map, 'cover_map': cover_map,
        'has_sale': has_sale,
    }


# Combos per algorithm batch: 2,000 x 54 weeks ~ 108k row dicts (~200 MB) held
# at once, instead of the whole plan.
TRF_COMBO_BATCH = 2000


def _run_transfer_in_untracked(req: TrfInRequest) -> dict:
    t0 = time.time()
    with sfdb.session(warehouse=sfdb.COMPUTE_WH) as conn:
        inp = load_trf_in_inputs(req, conn)
        weeks, combos = inp['weeks'], inp['combos']
        if not weeks:
            return {'ok': False, 'error': 'No weeks found in range'}
        if not combos:
            return {'ok': False, 'error': 'No store × category combos found'}
        # Refuse rather than plan on zero sale: an empty Week Wise table for this
        # FY would otherwise write a full plan of display-only transfers.
        if not inp['has_sale']:
            return {'ok': False, 'error':
                    f"Week Wise Plan Live holds no rows for FY {fy_label_of(weeks[0]['FY_YEAR'])}"
                    + (f" / {req.stCd}" if req.stCd else '')
                    + " - roll up the live plan on the Week Wise Plan Live page first."}

        aweeks = algo_weeks(weeks)

        # 6. Scoped delete: the original's predicate, with the week range keyed on
        #    FY_YEAR too (plan_scope) so no other fiscal year's rows are touched.
        week_where, dp = plan_scope(inp['sk'], inp['ek'])
        del_parts = [week_where]
        if req.stCd:
            del_parts.append('ST_CD = @st'); dp['st'] = req.stCd
        if req.majCat:
            del_parts.append('MAJ_CAT = @mc'); dp['mc'] = req.majCat
        where = scope_clause(del_parts)
        gold_delete(conn, 'TRF_IN_PLAN', where, dp)

        # 7. THE ALGORITHM - compute_transfer_in_aks (client template, approved
        #    2026-09-24), run over batches of combos and streamed into the staged
        #    CSV. Each combo's carry-forward chain is independent of every other
        #    combo, so batching changes no number. It exists because the whole
        #    plan as dicts - 666 x 383 x 54 weeks = 13.8 M rows - does not fit in
        #    this box's RAM (MemoryError at transfer_in_plan.py:92, 2026-09-24).
        #    The MSSQL route keeps compute_transfer_in.
        ahead_keys = [w['KEY'] for w in inp['ahead']]

        def plan_rows():
            for i in range(0, len(combos), TRF_COMBO_BATCH):
                rows = list(compute_transfer_in_aks(
                    weeks=aweeks,
                    lookahead=ahead_keys,
                    combos=combos[i:i + TRF_COMBO_BATCH],
                    sale_map=inp['sale_map'],
                    disp_map=inp['disp_map'],
                    raw_disp_map=inp['raw_disp_map'],
                    stk_map=inp['stk_map'],
                    hier_map=inp['hier_map'],
                    cover_map=inp['cover_map'],
                    created_by=req.createdBy,
                ))
                # Plan key -> real WEEK_ID / FY_WEEK before anything is written;
                # FY back to the template's '2026-2027' (restore_real_weeks sets '2026').
                restore_real_weeks(rows, weeks)
                for r in rows:
                    r['FY'] = f"{r['FY_YEAR']}-{r['FY_YEAR'] + 1}"
                yield from rows

        # 8. One staged bulk load.
        total = gold_write(conn, 'TRF_IN_PLAN', TIP_COLS, plan_rows())

        # 8b. GRC_Q, joined in Snowflake rather than carried through the algorithm.
        #     Scoped to exactly the rows just written, so it cannot touch another
        #     week range or store that this run did not rewrite. Restored
        #     2026-09-24: written on feat/aks-upload-perf-and-derived-inputs
        #     (478afeb) but never merged, so GRC_Q had been NULL on every row.
        backfill_grc_q(conn, 'TRF_IN_PLAN', where, dp, divisor=QTY_UNIT)
        assert_no_duplicates(conn, 'TRF_IN_PLAN', ['ST_CD', 'MAJ_CAT', 'FY_YEAR', 'WEEK_ID'], where, dp)

    elapsed_ms = int((time.time() - t0) * 1000)
    logger.info("[aks-trfin/execute] DONE — %s rows in %sms", total, elapsed_ms)
    return {'ok': True, 'rows': total, 'weeks': len(weeks),
            'combos': len(combos), 'elapsed_ms': elapsed_ms}


def run_transfer_in(req) -> dict:
    """Transfer In with a run record in AKS_OPS.AKS_COMPUTE_JOBS
    (JOB_TYPE 'WK_TRF_IN'), so the weekly page's Live Data Status can show when it
    last ran, how long it took and whether it failed - the same monitor the monthly
    page has. The helpers never raise: a bookkeeping failure costs the history row,
    never the plan. Imported here, not at module top: aks_transfer_in_month imports
    this package, so a top-level import would be circular."""
    from .aks_transfer_in_month import job_begin, job_finish, job_scope_label
    t0 = time.time()
    jid = job_begin('WK_TRF_IN', job_scope_label('full' if not (req.stCd or req.majCat) else 'scoped', ST_CD=req.stCd, MAJ_CAT=req.majCat, WEEKS=f"{req.fyYear or ''}:{req.startWeekId}-{req.endFyYear or ''}:{req.endWeekId}"))
    try:
        res = _run_transfer_in_untracked(req)
    except Exception as exc:
        job_finish(jid, error=str(exc), elapsed_ms=int((time.time() - t0) * 1000))
        raise
    if res.get('ok'):
        job_finish(jid, rows=int(res.get('rows') or 0), combos=int(res.get('combos') or 0),
                   elapsed_ms=int(res.get('elapsed_ms') or (time.time() - t0) * 1000))
    else:
        job_finish(jid, error=str(res.get('error') or 'failed'),
                   elapsed_ms=int((time.time() - t0) * 1000))
    return res

# ── Single-flight guard ───────────────────────────────────────────────────────
# WHY THIS EXISTS (measured 2026-08-24, not hypothetical).
#
# An all-stores run holds the ENTIRE plan in this process's memory before the
# COPY: 666 stores x 383 categories x 53 weeks = 13,519,134 row tuples, and it
# takes ~869 s. The caller could not see that, because the proxy used to give up
# at undici's 300 s headersTimeout and report HTTP 502 "ml-engine unreachable"
# on a run that was still going and would go on to succeed. So the operator
# clicked Execute again — twice — and each re-click entered load_trf_in_inputs()
# on the SAME uvicorn process while run #1 still held its 13.5 M rows. Both died
# on `cur.fetchall()` of the 255,078-row store x category cross join with
# MemoryError, which FastAPI surfaced as a bare 500 "Internal Server Error":
#
#   10:26:38  502 at 301.6 s   run #1 — the PROXY timing out, not the engine
#   10:31:30  500 MemoryError  run #2 — re-click, no memory left
#   10:34:56  500 MemoryError  run #3 — re-click, no memory left
#   10:36:06  ok, 13,519,134 rows in 869,148 ms   run #1, all along
#
# The failure was never a data or SQL fault: it was two runs of a memory-bound
# engine in one address space. 409 says what is actually true — a run is already
# going — instead of a MemoryError that reads like corruption. Non-blocking on
# purpose: queueing the second run would hold an HTTP connection open for
# another 15 min to produce what run #1 is already producing.
_RUN_LOCK = threading.Lock()
_RUNNING: dict[str, Any] = {}


def _claim_run(label: str, **what):
    """Take the single run slot.

    Returns None when the slot is ours (the caller MUST ``_release_run()`` in a
    finally), or a ready-to-return 409 JSONResponse when a run is already going.

    A FLAT body, not HTTPException: HTTPException nests everything under
    ``detail``, and both callers — routes/akash/transferIn.js's proxy and
    TrfInPlanManagement.jsx's ``err.response.data.error`` — read ``error`` at the
    top level. Nesting it would surface "Request failed with status code 409"
    and hide the one sentence that says what to do.
    """
    if not _RUN_LOCK.acquire(blocking=False):
        held = dict(_RUNNING)
        secs = int(time.time() - held.get('t0', time.time()))
        logger.warning("[aks-trfin/%s] REJECTED — %s has been running %ss",
                       label, held.get('label', 'a run'), secs)
        return JSONResponse(status_code=409, content={
            'ok': False,
            'alreadyRunning': True,
            'error': (f"A Transfer In run is already in progress "
                      f"(weeks {held.get('startWeekId')}-{held.get('endWeekId')}, "
                      f"store={held.get('stCd') or 'ALL'}, running {secs}s). "
                      f"It is still going and will finish on its own — wait for it "
                      f"rather than starting a second run. An all-stores run is "
                      f"~15 min and holds the whole plan in memory, so a second "
                      f"one exhausts it and dies with MemoryError."),
            'running': {k: v for k, v in held.items() if k != 't0'},
            'elapsedSec': secs,
        })
    _RUNNING.clear()
    _RUNNING.update({'t0': time.time(), 'label': label, **what})
    return None


def _release_run():
    _RUNNING.clear()
    _RUN_LOCK.release()


@router.post('/transfer-in')
def execute_transfer_in(req: TrfInRequest):
    busy = _claim_run('execute', startWeekId=req.startWeekId, endWeekId=req.endWeekId,
                      stCd=req.stCd, majCat=req.majCat)
    if busy is not None:
        return busy
    try:
        return run_transfer_in(req)
    except MissingSourceError as exc:
        logger.error("[aks-trfin/execute] MISSING SOURCE: %s", exc)
        return {'ok': False, 'error': str(exc), 'missingSource': True}
    except MemoryError as exc:
        # Named explicitly so the operator is not left reading "Internal Server
        # Error" for an out-of-memory condition — which is what happened on
        # 2026-08-24 and sent the diagnosis chasing a SQL or data fault.
        logger.error("[aks-trfin/execute] OUT OF MEMORY: %s", exc, exc_info=True)
        return JSONResponse(status_code=507, content={
            'ok': False, 'outOfMemory': True,
            'error': ('The engine ran out of memory building this plan. Narrow the '
                      'run — a single Store Code, or a shorter week range — or run '
                      'it when no other compute is going.'),
        })
    except Exception as exc:
        logger.error("[aks-trfin/execute] ERROR: %s", exc, exc_info=True)
        raise
    finally:
        _release_run()


# ═══════════════════════════════════════════════════════════════════════════════
# /run-all-plans — what /execute-full proxies to
# ═══════════════════════════════════════════════════════════════════════════════
class RunAllRequest(BaseModel):
    """Defaults copied from transferInPlan.js POST /execute-full."""
    startWeekId: int = 1
    endWeekId: int = 52
    coverDaysCm1: float = 14
    coverDaysCm2: float = 0
    createdBy: Optional[str] = 'system'
    fyYear: Optional[int] = None
    endFyYear: Optional[int] = None


@router.post('/run-all-plans')
def execute_run_all_plans(req: RunAllRequest):
    """TRF IN then Purchase Plan for the same week range.

    REPORTED DEVIATION, not a silent invention. ``/execute-full`` in
    routes/akash/transferIn.js proxies to ``/compute/run-all-plans`` — a route
    that DOES NOT EXIST in the ml-engine, and never did (`grep -rn
    run-all-plans app/` finds nothing). In the original the button called the
    Snowflake stored procedure ``SF_SP_RUN_ALL_PLANS(start, end, NULL, cm1,
    cm2)`` in the OTHER team's GOLD schema, whose name and argument list say it
    runs both weekly plans over one week range.

    So this composes the two already-ported engines in that order — PP must run
    second because it aggregates TRF_IN_PLAN.TRF_IN_Q. No formula is introduced;
    if the stored procedure turns out to do more, this is the one route to
    revisit, and it is called out in the report for exactly that reason.
    """
    from .aks_purchase_plan import PPRequest, run_purchase_plan

    # Same run slot as /transfer-in. This entry point calls run_transfer_in()
    # directly, so guarding only the endpoint would leave Execute and Start Full
    # Run free to collide — the identical two-runs-one-process OOM by another door.
    busy = _claim_run('run-all-plans', startWeekId=req.startWeekId,
                      endWeekId=req.endWeekId, stCd=None, majCat=None)
    if busy is not None:
        return busy
    try:
        trf = run_transfer_in(TrfInRequest(
            startWeekId=req.startWeekId, endWeekId=req.endWeekId,
            fyYear=req.fyYear, endFyYear=req.endFyYear,
            createdBy=req.createdBy,
            coverDaysCm1=req.coverDaysCm1, coverDaysCm2=req.coverDaysCm2,
        ))
    finally:
        _release_run()
    if not trf.get('ok'):
        return {'ok': False, 'error': f"transfer-in failed: {trf.get('error')}", 'trf': trf}

    pp = run_purchase_plan(PPRequest(
        startWeekId=req.startWeekId, endWeekId=req.endWeekId, createdBy=req.createdBy,
        fyYear=req.fyYear, endFyYear=req.endFyYear,
    ))
    return {'ok': bool(pp.get('ok')), 'trf': trf, 'pp': pp,
            'rows': trf.get('rows', 0) + pp.get('rows', 0)}
