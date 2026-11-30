"""MIS Sale Trend / Stock Trend — the same day-wise facts, read along the TIME axis.

WHAT THIS IS, AND WHY IT IS NOT A REPORT DEFINITION
---------------------------------------------------
sf_mis_report answers "what does this grouping look like AS AT a date" — nine named windows
anchored on the To date, one row per group. This answers the other question: "how did it MOVE
across the range" — the range chopped into buckets, one value per bucket.

They cannot be the same query. A window is a fixed lookback from one anchor and the windows
overlap (MTD is inside YTD); a trend bucket is a partition of the range and the buckets do not
overlap, which is the only shape that can be summed back to the range total or drawn as a line.

THE TWO LAYOUTS ARE THE SAME NUMBERS
------------------------------------
    long ("unpivot")   one row per (dimensions, PERIOD), a column per measure.
    pivot              one row per (dimensions), a column per (PERIOD x measure).

Both are built from ONE inner aggregate, `per`, so a cell cannot read differently depending on
which way round it is displayed. The pivot is a CASE fan-out over that same CTE — done in
Snowflake, never in the browser: a client-side pivot has to pull every long row first, which is
the row count multiplied by the period count, and that is what put the D-Weekly custom pivot at
~90s before it moved server-side.

THE PERIOD LIST IS GENERATED, NOT DISCOVERED
--------------------------------------------
Bucket labels come from the REQUESTED RANGE in Python, not from a DISTINCT over the fact. Two
reasons, and the second is the one that matters:

  * it costs no round trip, and
  * a bucket with NO DATA still gets a column. A week the stores did not sell is a fact about the
    business; a week that silently vanishes from the middle of a trend is a fact about the query,
    and the reader cannot tell them apart.

The week bucket is ISO (DATEADD over DAYOFWEEKISO), not DATE_TRUNC('WEEK', ...): DATE_TRUNC reads
the session's WEEK_START parameter, so the same range would bucket differently on a session that
had it set. Python's weekday() and DAYOFWEEKISO agree by construction.

SALE SUMS. STOCK DOES NOT.
--------------------------
Sale, GM and discount are FLOWS: a bucket total is the sum of its days, and the buckets add back
up to the range. Stock is a POSITION, and adding two days of it gives stock-days, which is the
exact fault the report's own stock block exists to avoid. So stock offers two honest readings and
no third:

  close   the position on the LAST DAY EACH STORE REPORTED inside the bucket, per storage tag.
          Per (ST_CD, KPI), because ET_STOCK_DATA and the ZWM extracts have different day
          coverage — one store-wide MAX(DT) would let whichever source reported latest decide the
          day for both, and every tag from the other source would read empty.
  avg     the daily group total, averaged over the days that REPORTED. A day with no row is
          absent, not zero: the day-wise loader carries no forward fill, so "not reported" and
          "nothing in stock" are different facts and only one of them is in the table.

There is no TOTAL column on a close-basis stock trend. Summing closing positions across buckets
is meaningless and an "Avg" of them is not what anyone would read it as, so the column is simply
not emitted rather than emitted with a footnote.
"""
import hashlib
import json
import logging
import threading
import time
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from typing import List, Optional

from .sf_gandola import _stream_csv
from . import sf_var_combined as base
from . import sf_mis_report as rep

logger = logging.getLogger(__name__)
router = APIRouter()

# The trend's own dimension list: the report's, minus DT. The bucket IS the time axis, so grouping
# by the raw day as well would emit one row per day inside each bucket and label them all with the
# bucket — the same value repeated, and a "total" that multiplies by the days in the bucket.
DIM_COLS = [c for c in rep.DIM_COLS if c != "DT"]
# Stock only. Physically on the stock fact and meaningless on the sale one, so it is added per kind
# rather than to the shared list. It is what lets a stock trend be broken out BY storage location
# instead of only filtered to a set of them.
STOCK_DIM = "KPI"

def _allowed(kind):
    """The dimensions one kind may group or filter on. KPI is on the stock fact only."""
    return DIM_COLS + ([STOCK_DIM] if str(kind or "").strip().lower() == "stock" else [])


SALE_MEASURES = ["SALE_V", "SALE_Q", "GM_V", "DISCOUNT_V"]
STOCK_MEASURES = ["STOCK_V", "STOCK_Q"]

BUCKETS = ["day", "week", "month", "quarter", "year"]
STOCK_BASES = ["close", "avg"]

# Where a stock trend reads its positions from.
#   fact   BRONZE.DAY_WISE_ST_VAR_STOCK - every tag family (LQ_, PRD, PTL, HUB ...), but only the
#          days the loader has run for, which is daily from Aug-2026 and almost nothing before.
#   sap    rebuilt per call straight from SAP: BRONZE.ET_STOCK_DATA where a snapshot exists that
#          day, otherwise the store's NEXT snapshot walked back through BRONZE.MATDOC. Any date,
#          article grain, storage locations (LGORT) only - see _sap_per_cte.
STOCK_SOURCES = ["fact", "sap"]
# The page sends no source: "auto" reads SAP directly whenever every picked tag is a storage location
# SAP holds, and the loaded fact only when a tag exists nowhere else (LQ_, PRD, PTL, HUB ...).
SAP_STOCK_TBL = "V2RETAIL.BRONZE.ET_STOCK_DATA"
SAP_MOVE_TBL = "V2RETAIL.BRONZE.MATDOC"
# How far past the To date to look for the snapshot that anchors its last days. Before Apr-2026
# ET_STOCK_DATA is month-end only, so the next snapshot is at most ~31 days out.
SAP_ANCHOR_LOOKAHEAD = 62

# THE RUN CACHE (SAP source). Rebuilding stock from SAP takes about a minute, and before this every
# sort, page, header tick-list and export ran that rebuild again: ticking HB05 under ST_CD re-read
# the whole estate to show one store. Now a run stores its `per` (one row per grouping x period) in
# a transient table, and everything that only reshapes or narrows the answer reads that.
# A new definition (dates, bucket, basis, grouping, measures, tags, conditions panel) or the Refresh
# button is a new SAP read. `per` is stored BEFORE the pivot, so Pivot <-> Unpivot reuses it too.
CACHE_SCHEMA = "V2RETAIL.BRONZE"
CACHE_PREFIX = "TMP_SF_TREND_"
CACHE_TTL_MIN = 30
_cache_locks = {}
_cache_guard = threading.Lock()
_last_sweep = [0.0]

# A trend is a shape you read, and past a few hundred columns there is no shape left — only a
# spreadsheet nobody scrolls to the end of. Both caps name the two ways out (coarser bucket, fewer
# measures) rather than just refusing.
MAX_PERIODS = 400
MAX_PIVOT_COLS = 1500
MAX_LIMIT = 5000
# Enough for every store, every maj-cat, every colour. A dimension with more distinct values than
# this is one nobody is picking from a tick-list anyway.
MAX_VALUES = 5000


# ══════════════════════════════════════════════════════════════════════════════
# buckets
# ══════════════════════════════════════════════════════════════════════════════
def _bucket(b):
    b = str(b or "day").strip().lower()
    if b not in BUCKETS:
        raise HTTPException(400, f"bucket must be one of {BUCKETS}")
    return b


def _period_expr(col, bucket):
    """The bucket label, as SQL over a date column.

    Every label sorts LEXICOGRAPHICALLY into chronological order — YYYY-MM-DD, YYYY-MM, YYYY-Qn,
    YYYY — so the period needs no separate sort key travelling beside it, and an ORDER BY on the
    displayed column is already the right order.
    """
    if bucket == "day":
        return f"TO_CHAR({col}, 'YYYY-MM-DD')"
    if bucket == "week":
        # ISO Monday. NOT DATE_TRUNC('WEEK', ...) — see the module docstring.
        return f"TO_CHAR(DATEADD(day, -(DAYOFWEEKISO({col}) - 1), {col}), 'YYYY-MM-DD')"
    if bucket == "month":
        return f"TO_CHAR({col}, 'YYYY-MM')"
    if bucket == "quarter":
        return f"TO_CHAR({col}, 'YYYY') || '-Q' || TO_CHAR(QUARTER({col}))"
    return f"TO_CHAR({col}, 'YYYY')"


def _period_of(d, bucket):
    """The same label, in Python. Kept next to _period_expr because the two MUST agree: the pivot
    asks SQL for `PERIOD = <label>` using labels this function generated."""
    if bucket == "day":
        return d.isoformat()
    if bucket == "week":
        return (d - timedelta(days=d.weekday())).isoformat()
    if bucket == "month":
        return f"{d.year:04d}-{d.month:02d}"
    if bucket == "quarter":
        return f"{d.year:04d}-Q{(d.month - 1) // 3 + 1}"
    return f"{d.year:04d}"


def _periods(a, b, bucket):
    """Every bucket the range touches, in order — including the empty ones.

    Walked a day at a time rather than stepped by bucket: a month step has to special-case the
    31st, a week step has to know where the week started, and a day walk over even a decade is
    3,650 cheap iterations. The dedupe is what turns it into buckets.
    """
    d0, d1 = datetime.fromisoformat(a).date(), datetime.fromisoformat(b).date()
    out, seen = [], set()
    d = d0
    while d <= d1:
        p = _period_of(d, bucket)
        if p not in seen:
            seen.add(p)
            out.append(p)
        d += timedelta(days=1)
    return out


# ══════════════════════════════════════════════════════════════════════════════
# request validation
# ══════════════════════════════════════════════════════════════════════════════
class TrendReq(BaseModel):
    kind: str = "sale"                       # sale | stock
    from_date: str
    to_date: str
    bucket: str = "day"
    layout: str = "pivot"                    # pivot | long  ("unpivot")
    group_by: Optional[List[str]] = None
    measures: Optional[List[str]] = None
    stock_tags: Optional[List[str]] = None   # stock: which storage locations are IN SCOPE
    stock_basis: str = "close"               # stock: close | avg
    stock_source: str = "auto"               # stock: auto | fact | sap  (see STOCK_SOURCES)
    filters: Optional[dict] = None           # {COL: [values]} — inside the scan
    col_filters: Optional[List[dict]] = None  # Excel-style, on the finished columns
    dim_filters: Optional[List[dict]] = None  # the conditions panel — inside the scan, any dim
    page: int = 1
    limit: int = 200
    sort_col: Optional[str] = None
    sort_dir: Optional[str] = None
    column: Optional[str] = None             # /values only
    refresh: bool = False                    # SAP source: re-read SAP even if a stored run exists


def _clean(req):
    """The request, normalised to something that can be interpolated into SQL.

    Same rule as the report builder's _clean_def and for the same reason: every name is FILTERED
    against a catalogue rather than escaped, so a column that is not in the list never reaches the
    query and there is no injection surface further down to get right.
    """
    kind = str(req.kind or "sale").strip().lower()
    if kind not in ("sale", "stock"):
        raise HTTPException(400, "kind must be 'sale' or 'stock'")
    bucket = _bucket(req.bucket)
    layout = "long" if str(req.layout or "pivot").strip().lower() == "long" else "pivot"

    allowed = DIM_COLS + ([STOCK_DIM] if kind == "stock" else [])
    seen, dims = set(), []
    for c in (req.group_by or []):
        c = str(c).strip().upper()
        if c == "DT":
            raise HTTPException(400, "DATE is the trend's own axis — pick a bucket (day / week / "
                                     "month) instead of grouping by DT.")
        if c in allowed and c not in seen:
            seen.add(c)
            dims.append(c)

    cat = SALE_MEASURES if kind == "sale" else STOCK_MEASURES
    want = {str(m).strip().upper() for m in (req.measures or [])}
    # Catalogue order, never the request's, so two runs with the same measures come out with the
    # same column order and yesterday's export still lines up with today's.
    meas = [m for m in cat if m in want] or list(cat)

    tags = []
    if kind == "stock":
        tags = base._tags(req.stock_tags)          # validated + canonically ordered
    basis = str(req.stock_basis or "close").strip().lower()
    if basis not in STOCK_BASES:
        raise HTTPException(400, f"stock_basis must be one of {STOCK_BASES}")
    source = str(req.stock_source or "auto").strip().lower()
    if source == "auto":
        source = "sap" if tags and all(t in set(base.ET_LGORT_TAGS) for t in tags) else "fact"
    if source not in STOCK_SOURCES:
        raise HTTPException(400, f"stock_source must be one of {STOCK_SOURCES}")
    if kind == "stock" and source == "sap":
        # SAP carries storage locations only; an LQ_ / PRD / HUB tag has nothing behind it there.
        tags = [t for t in tags if t in set(base.ET_LGORT_TAGS)]
        if not tags:
            raise HTTPException(400, "The SAP stock source carries storage locations only "
                                     "(0001, 0006, 0017 ...). Pick at least one of those.")

    filters = {}
    for k, v in (req.filters or {}).items():
        k = str(k).strip().upper()
        if k in allowed and isinstance(v, list):
            vals = [str(x) for x in v if str(x).strip() != ""]
            if vals:
                filters[k] = vals[:500]

    # THE CONDITIONS PANEL. The same third shape the report builder has, for the same reason: a
    # col_filter can only name a column the run PRODUCES, so a condition could otherwise sit only
    # on a grouped dimension — and the usual thing anyone wants from a filter ("only the north
    # cluster") is exactly the one that should NOT add a column and split every row.
    #
    # Applied inside the scan by rep._dim_where, against the raw column. The COLUMN is validated
    # here, unlike col_filters: this string is interpolated into the inner scan, so anything
    # outside the catalogue is dropped rather than escaped — the same rule as `filters`.
    dim_filters = []
    for f in (req.dim_filters or []):
        if not isinstance(f, dict):
            continue
        c = str(f.get("col") or "").strip().upper()
        op = str(f.get("op") or "").strip().lower()
        if c not in allowed or op not in rep._SAVED_OPS:
            continue
        row = {"col": c, "op": op, "v1": f.get("v1"), "v2": f.get("v2")}
        if isinstance(f.get("vals"), list):
            row["vals"] = [str(x) for x in f["vals"]][:rep.MAX_IN_VALUES]
        dim_filters.append(row)
        if len(dim_filters) >= 50:      # 50 conditions is a mistake, not a filter
            break

    return {"kind": kind, "bucket": bucket, "layout": layout, "group_by": dims,
            "measures": meas, "stock_tags": tags, "stock_basis": basis,
            "stock_source": source if kind == "stock" else "fact", "filters": filters,
            "dim_filters": dim_filters}


# ══════════════════════════════════════════════════════════════════════════════
# SQL
# ══════════════════════════════════════════════════════════════════════════════
def _expr(c):
    """Where a dimension comes from. KPI is the stock fact's own storage tag; everything else is
    the report builder's mapping verbatim, so a dimension resolves identically on both pages."""
    if c == STOCK_DIM:
        return "f.KPI"
    return rep._dim_expr(c)


def _conds(defn):
    """A clause per filtered dimension, matched the way the report matches them.

    Case- and space-insensitive, because codes are uppercase in the fact and typed however the
    person typing them felt — an "is any of DB03" that returns nothing because it was typed
    "db03" reads exactly like a store with no sale.
    """
    out = []
    for k, vals in defn["filters"].items():
        lits = ", ".join(base._q(str(v).strip().upper()) for v in vals)
        out.append(f"UPPER(TRIM(TO_VARCHAR({_expr(k)}))) IN ({lits})")
    # Everything the conditions panel wrote — Equals, Contains, Between, Is none of, on a grouped
    # dimension or on one this trend never prints. Same scan, same WHERE, and rep._col_where does
    # the escaping, so there is one condition engine on both pages rather than two to keep in step.
    out += rep._dim_where(defn.get("dim_filters"), _expr, _allowed(defn.get("kind")))
    return out


def _joins(defn):
    """The masters this run needs. KPI lives on the fact, so it is dropped before asking the
    report builder — which would otherwise look it up in a map it is not in.

    The tags are FORWARDED, not dropped: rep._joins reads them to decide whether a rule tag needs
    the plant lookup, and handing it a definition without them is what made every run 500 with
    KeyError: 'stock_tags'. `.get` because /values builds a probe definition with dimensions only,
    and a sale-kind run has no tags at all."""
    used = [c for c in defn["group_by"] if c != STOCK_DIM]
    fl = {k: v for k, v in defn["filters"].items() if k != STOCK_DIM}
    # A condition on a store or product attribute needs that master joined even though the column
    # is never projected — rep._joins counts dim_filters as USED for exactly this.
    df = [f for f in (defn.get("dim_filters") or []) if f.get("col") != STOCK_DIM]
    return rep._joins({"group_by": used, "filters": fl, "dim_filters": df,
                       "stock_tags": defn.get("stock_tags") or []})


def _per_cte(defn, a, b):
    """`per` — one row per (dimensions, PERIOD), a column per measure.

    THE ONE aggregate. Both layouts read it, which is what makes the pivot and the long view the
    same numbers by construction rather than by anyone remembering to keep two queries in step.
    """
    dims = defn["group_by"]
    dim_sel = ", ".join(f"{_expr(c)} AS {c}" for c in dims)
    # GROUP BY the QUALIFIED expressions, not the output aliases: ST_CD exists on the fact AND on
    # the store master, so a bare "GROUP BY ST_CD" is ambiguous the moment a store attribute is
    # used — it compiles for product-only groupings and fails for store ones.
    dim_grp = ", ".join(_expr(c) for c in dims)
    lead = (dim_sel + ", ") if dims else ""
    grp = (dim_grp + ", ") if dims else ""
    joins, conds = _joins(defn), _conds(defn)

    if defn["kind"] == "sale":
        pe = _period_expr("f.DT", defn["bucket"])
        sel = ", ".join(f'ROUND(SUM(f.{m}), 4) AS "{m}"' for m in defn["measures"])
        where = " AND ".join([f"f.DT BETWEEN '{a}'::DATE AND '{b}'::DATE"] + conds)
        return (f"per AS (SELECT {lead}{pe} AS PERIOD, {sel} "
                f"FROM {base.SALE_TBL} f{joins} WHERE {where} "
                f"GROUP BY {grp}{pe})")

    if defn.get("stock_source") == "sap":
        return _sap_per_cte(defn, a, b)

    tag_lits = ", ".join(base._q(t) for t in defn["stock_tags"])
    if defn["stock_basis"] == "close":
        # The pick is per (ST_CD, KPI) and NOT joined to the masters: it only has to name the last
        # reported day, and dragging the 3.7M-row product view through it would pay for the join
        # twice. The masters are applied on the fact side, where the dimensions are read.
        pe_pick = _period_expr("DT", defn["bucket"])
        pick = (f"(SELECT ST_CD, KPI, {pe_pick} AS P, MAX(DT) AS DT FROM {base.STOCK_TBL} "
                f"WHERE DT BETWEEN '{a}'::DATE AND '{b}'::DATE AND KPI IN ({tag_lits}) "
                f"GROUP BY 1, 2, 3)")
        sel = ", ".join(f'ROUND(SUM(f.{m}), 4) AS "{m}"' for m in defn["measures"])
        where = (" WHERE " + " AND ".join(conds)) if conds else ""
        return (f"per AS (SELECT {lead}p.P AS PERIOD, {sel} "
                f"FROM {base.STOCK_TBL} f{joins} "
                f"JOIN {pick} p ON p.ST_CD = f.ST_CD AND p.KPI = f.KPI AND p.DT = f.DT"
                f"{where} GROUP BY {grp}p.P)")

    # avg: total ACROSS the dimension first, average ACROSS the days second. In that order, or it
    # becomes an average of averages — the same rule the report's AVG_STK columns follow.
    pe = _period_expr("f.DT", defn["bucket"])
    day_sel = ", ".join(f"SUM(f.{m}) AS {m}" for m in defn["measures"])
    where = " AND ".join([f"f.DT BETWEEN '{a}'::DATE AND '{b}'::DATE",
                          f"f.KPI IN ({tag_lits})"] + conds)
    dim_csv = ", ".join(dims)
    lead2 = (dim_csv + ", ") if dims else ""
    out_sel = ", ".join(f'ROUND(AVG({m}), 4) AS "{m}"' for m in defn["measures"])
    return (f"per_day AS (SELECT {lead}{pe} AS PERIOD, f.DT, {day_sel} "
            f"FROM {base.STOCK_TBL} f{joins} WHERE {where} "
            f"GROUP BY {grp}{pe}, f.DT), "
            f"per AS (SELECT {lead2}PERIOD, {out_sel} FROM per_day "
            f"GROUP BY {lead2}PERIOD)")


# ══════════════════════════════════════════════════════════════════════════════
# SAP source — stock rebuilt per call from ET_STOCK_DATA + MATDOC
# ══════════════════════════════════════════════════════════════════════════════
def _sap_prepare(cur, defn, a, b):
    """Snapshot days and the anchor for the range's tail, read before the main query is built.

    ET_STOCK_DATA is month-end only before Apr-2026 and near-daily after, so which days are READ
    and which are REBUILT is a property of the range, and the page says so. `sap_hi` is the first
    snapshot on or after the To date: every day after the last snapshot inside the range is walked
    back from it. No snapshot after the To date (a range ending today) leaves those days blank —
    there is nothing to walk back from.
    """
    if defn.get("kind") != "stock" or defn.get("stock_source") != "sap":
        return
    end = (datetime.fromisoformat(b).date() + timedelta(days=SAP_ANCHOR_LOOKAHEAD)).isoformat()
    cur.execute(f"SELECT DISTINCT STOCK_DATE::DATE FROM {SAP_STOCK_TBL} "
                f"WHERE STOCK_DATE >= '{a}'::TIMESTAMP_NTZ "
                f"AND STOCK_DATE < DATEADD(day, 1, '{end}'::DATE)::TIMESTAMP_NTZ ORDER BY 1")
    snaps = [r[0].isoformat() for r in cur.fetchall() if r[0] is not None]
    after = [d for d in snaps if d >= b]
    defn["sap_hi"] = after[0] if after else b
    in_range = [d for d in snaps if a <= d <= b]
    defn["sap_snap_days"] = in_range
    # Days after the last snapshot that exists at all: nothing to walk back from, so blank.
    last = snaps[-1] if snaps else None
    defn["sap_no_anchor"] = [d for d in _periods(a, b, "day") if last is None or d > last]


def _sap_info(defn, a, b):
    """What the page prints above a SAP-sourced grid: how many days were read, how many rebuilt."""
    if defn.get("stock_source") != "sap":
        return None
    snap = defn.get("sap_snap_days") or []
    tail = defn.get("sap_no_anchor") or []
    n = len(_periods(a, b, "day"))
    return {"snapshotDays": snap, "snapshot": len(snap), "rebuilt": n - len(snap) - len(tail),
            "noAnchorDays": tail, "anchor": defn.get("sap_hi"), "days": n}


def _sap_per_cte(defn, a, b):
    """`per` for the SAP source — the same shape _per_cte returns, so both layouts read it unchanged.

    THE REBUILD (db-scripts/399, verified there on 0001+0006+0017: 303 of 309 stores exact on qty)
        snapshot day      STK(d) = ET_STOCK_DATA on d, quantity AND value as SAP holds them
        any other day     STK_Q(d) = Q(S) - movements posted on (d, S]    S = the store's NEXT snapshot
                          STK_V(d) = STK_Q(d) x the article's rate on S, per article
    Per storage location: a 0001 -> 0017 transfer is two MATDOC lines with different LGORTs, so
    walking each location back on its own lines keeps the split right.

    VALUE on a rebuilt day is rebuilt quantity x a rate, per article, because SAP's day-by-day
    moving price is not in Snowflake (no MBEWH). Rate: the article's value/qty on S over its
    positive lines; sold out on S, MBEW's current VERPR at that plant. Measured on 30-Nov-2025
    rebuilt from 31-Dec: 0001 707.37 Cr vs 707.63 actual, 0002 / 0006 within 0.01%. 0013 reads
    ~13% low - it carries negative lines, which SAP values its own way.

    AGGREGATE FIRST, EXPAND SECOND. Every step is linear, so snapshots and movements are summed to
    the GROUPING (plus store and location, which the anchor needs) before the day grid is built.
    A store x MAJ_CAT trend never expands 30k articles x every day; an article trend does, which
    is what it asked for. Conditions are applied on the article rows, before that sum.
    """
    dims, meas = defn["group_by"], defn["measures"]
    hi = defn.get("sap_hi") or b
    n_days = (datetime.fromisoformat(hi).date() - datetime.fromisoformat(a).date()).days + 1
    tag_lits = ", ".join(base._q(t) for t in defn["stock_tags"])
    joins, conds = _joins(defn), _conds(defn)
    where = (" WHERE " + " AND ".join(conds)) if conds else ""
    dim_sel = "".join(f", {_expr(c)} AS {c}" for c in dims)
    dcols = "".join(f", {c}" for c in dims)
    pcols = lambda al: "".join(f", {al}.{c}" for c in dims)
    nulleq = lambda l, r: "".join(f" AND EQUAL_NULL({l}.{c}, {r}.{c})" for c in dims)
    a8, hi8 = a.replace("-", ""), hi.replace("-", "")
    prod_cols = ("p.ARTICLE_NUMBER, p.GEN_ART_NUMBER, p.GEN_ART_DESC, p.COLOR, p.SIZE_1, "
                 "p.MAJ_CAT, p.SEG")

    ctes = [
        # The loader's _prod_k, so a SAP row and a loaded row carry the same attributes.
        f"""s_pk AS (SELECT LTRIM(v.ARTICLE_NUMBER,'0') MK,
       TRY_TO_NUMBER(v.ARTICLE_NUMBER) ARTICLE_NUMBER,
       TRY_TO_NUMBER(v.GEN_ARTICLE_NUMBER) GEN_ART_NUMBER,
       NVL(NULLIF(TRIM(v.ARTICLE_DESCRIPTION),''), NULLIF(TRIM(v.GEN_ARTICLE_DESC),'')) GEN_ART_DESC,
       NVL(NULLIF(TRIM(v.COLOR),''),'NA') COLOR, NVL(NULLIF(TRIM(v.SIZE1),''),'NA') SIZE_1,
       TRIM(v.MAJOR_CATEGORY_DESCRIPTION) MAJ_CAT, TRIM(v.SEGMENT) SEG
  FROM {base.PROD_TBL} v
 WHERE TRY_TO_NUMBER(v.ARTICLE_NUMBER) IS NOT NULL
   AND TRY_TO_NUMBER(v.GEN_ARTICLE_NUMBER) IS NOT NULL
   AND TRIM(NVL(v.MAJOR_CATEGORY_DESCRIPTION,'')) <> ''
QUALIFY ROW_NUMBER() OVER (PARTITION BY LTRIM(v.ARTICLE_NUMBER,'0')
                           ORDER BY v.ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)""",
        # Which days each STORE has a snapshot — read unfiltered, so a condition that happens to
        # leave a store no rows on its snapshot day cannot move that store's anchor.
        f"""s_snapd AS (SELECT DISTINCT TRIM(WERKS) ST_CD, STOCK_DATE::DATE DT FROM {SAP_STOCK_TBL}
 WHERE STOCK_DATE >= '{a}'::TIMESTAMP_NTZ
   AND STOCK_DATE < DATEADD(day, 1, '{hi}'::DATE)::TIMESTAMP_NTZ)""",
        f"""s_days AS (SELECT DATEADD(day, ROW_NUMBER() OVER (ORDER BY SEQ4()) - 1, '{a}'::DATE) DT
  FROM TABLE(GENERATOR(ROWCOUNT => {int(n_days)})))""",
        # Per store-day, S = the first snapshot ON or AFTER it (the day itself on a snapshot day).
        """s_spine AS (SELECT s.ST_CD, d.DT, (sd.DT IS NOT NULL) IS_SNAP,
       MIN(sd.DT) OVER (PARTITION BY s.ST_CD ORDER BY d.DT
                        ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING) S
  FROM (SELECT DISTINCT ST_CD FROM s_snapd) s CROSS JOIN s_days d
  LEFT JOIN s_snapd sd ON sd.ST_CD = s.ST_CD AND sd.DT = d.DT)""",
        # Only anchors that serve a rebuilt day INSIDE the range need rates and movements.
        f"""s_anc AS (SELECT DISTINCT ST_CD, S FROM s_spine
 WHERE NOT IS_SNAP AND S IS NOT NULL AND DT <= '{b}'::DATE)""",
        f"""s_et AS (SELECT f.DT, f.ST_CD K_ST, f.KPI K_KPI, f.ARTICLE_NUMBER K_AN{dim_sel},
       f.STOCK_Q Q, f.STOCK_V V
  FROM (SELECT s.STOCK_DATE::DATE DT, TRIM(s.WERKS) ST_CD, {prod_cols}, TRIM(s.LGORT) KPI,
               SUM(s.LABST) STOCK_Q, SUM(s.LABST_DMBTR) STOCK_V
          FROM {SAP_STOCK_TBL} s JOIN s_pk p ON p.MK = LTRIM(s.MATNR,'0')
         WHERE s.STOCK_DATE >= '{a}'::TIMESTAMP_NTZ
           AND s.STOCK_DATE < DATEADD(day, 1, '{hi}'::DATE)::TIMESTAMP_NTZ
           AND TRIM(s.LGORT) IN ({tag_lits})
         GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10) f{joins}{where})""",
        # BUDAT is YYYYMMDD text: the string range prunes, the date is parsed after.
        f"""s_mv AS (SELECT f.DT, f.ST_CD K_ST, f.KPI K_KPI, f.ARTICLE_NUMBER K_AN{dim_sel},
       f.MQ
  FROM (SELECT TRY_TO_DATE(m.BUDAT, 'YYYYMMDD') DT, TRIM(m.WERKS) ST_CD, {prod_cols},
               TRIM(m.LGORT) KPI,
               SUM(IFF(m.SHKZG = 'S', 1, -1) * m.MENGE) MQ
          FROM {SAP_MOVE_TBL} m JOIN s_pk p ON p.MK = LTRIM(m.MATNR,'0')
         WHERE m.BUDAT > '{a8}' AND m.BUDAT <= '{hi8}'
           AND m.SHKZG IN ('S', 'H') AND TRIM(m.LGORT) IN ({tag_lits})
         GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10) f{joins}{where})""",
        # The article's rate on its anchor snapshot, across locations, from its POSITIVE lines
        # only: a negative or near-zero line drags SUM(V)/SUM(Q) anywhere (measured 30-Nov-2025,
        # all-lines rate put 0001 at 847 Cr against 708 actual; positive-only lands at 707.4).
        """s_rate AS (SELECT e.K_ST, e.DT S, e.K_AN,
       SUM(IFF(e.Q > 0, e.V, 0)) / NULLIF(SUM(IFF(e.Q > 0, e.Q, 0)), 0) R
  FROM s_et e JOIN s_anc x ON x.ST_CD = e.K_ST AND x.S = e.DT
 GROUP BY 1, 2, 3)""",
        # Sold out on S: MBEW's current moving price at that plant (the loader's _px rule).
        # Driven by the (store, article) pairs this run actually rates, JOINED rather than
        # IN-filtered: the loader's QUALIFY ROW_NUMBER() — and an IN-subquery after it — ran over
        # all 73M MBEW rows before narrowing (63% of a one-store run). A join lets the scan be
        # filtered on the way in. MAX keeps the loader's "highest VERPR wins" for a duplicate
        # valuation type.
        """s_px AS (SELECT n.MK, n.BWKEY,
       MAX(TRY_TO_DECIMAL(m.VERPR,38,4) / NVL(NULLIF(TRY_TO_DECIMAL(m.PEINH,38,4), 0), 1)) P
  FROM (SELECT DISTINCT TO_VARCHAR(K_AN) MK, K_ST BWKEY FROM s_mv
        UNION SELECT TO_VARCHAR(e.K_AN), e.K_ST FROM s_et e
                JOIN s_anc x ON x.ST_CD = e.K_ST AND x.S = e.DT) n
  JOIN V2RETAIL.BRONZE.MBEW m ON TRIM(m.BWKEY) = n.BWKEY AND LTRIM(m.MATNR,'0') = n.MK
 GROUP BY 1, 2)""",
        # Snapshot days are printed as SAP holds them, value included.
        f"""s_snap_g AS (SELECT DT, K_ST, K_KPI{dcols}, SUM(Q) Q, SUM(V) V
  FROM s_et GROUP BY DT, K_ST, K_KPI{dcols})""",
        # The anchor, RE-VALUED at the rate: a rebuilt day is quantity x rate, so its starting
        # point must be too. Subtracting rated movements from SAP's own V(S) is what put 0001
        # +20% out — a sold-out or negative line valued one way on S and another in the walk.
        f"""s_anc_g AS (SELECT e.DT S, e.K_ST, e.K_KPI{pcols('e')}, SUM(e.Q) Q,
       SUM(e.Q * COALESCE(r.R, px.P, 0)) V
  FROM s_et e
  JOIN s_anc x ON x.ST_CD = e.K_ST AND x.S = e.DT
  LEFT JOIN s_rate r ON r.K_ST = e.K_ST AND r.S = e.DT AND r.K_AN = e.K_AN
  LEFT JOIN s_px px ON px.MK = TO_VARCHAR(e.K_AN) AND px.BWKEY = e.K_ST
 GROUP BY e.DT, e.K_ST, e.K_KPI{pcols('e')})""",
        f"""s_mv_g AS (SELECT sp.S, f.DT, f.K_ST, f.K_KPI{pcols('f')}, SUM(f.MQ) MQ,
       SUM(f.MQ * COALESCE(r.R, px.P, 0)) MV
  FROM s_mv f
  JOIN s_spine sp ON sp.ST_CD = f.K_ST AND sp.DT = f.DT
  JOIN s_anc x ON x.ST_CD = sp.ST_CD AND x.S = sp.S
  LEFT JOIN s_rate r ON r.K_ST = f.K_ST AND r.S = sp.S AND r.K_AN = f.K_AN
  LEFT JOIN s_px px ON px.MK = TO_VARCHAR(f.K_AN) AND px.BWKEY = f.K_ST
 GROUP BY sp.S, f.DT, f.K_ST, f.K_KPI{pcols('f')})""",
        # Every group that holds stock on an anchor or moved inside its segment.
        f"""s_pairs AS (SELECT S, K_ST, K_KPI{dcols} FROM s_anc_g
 UNION SELECT S, K_ST, K_KPI{dcols} FROM s_mv_g)""",
        # The segment's days INCLUDING S itself, so a movement posted on S is subtracted too.
        f"""s_grid AS (SELECT p.S, p.K_ST, p.K_KPI{pcols('p')}, sp.DT,
       NVL(m.MQ, 0) MQ, NVL(m.MV, 0) MV
  FROM s_pairs p
  JOIN s_spine sp ON sp.ST_CD = p.K_ST AND sp.S = p.S
  LEFT JOIN s_mv_g m ON m.K_ST = p.K_ST AND m.K_KPI = p.K_KPI AND m.S = p.S
                    AND m.DT = sp.DT{nulleq('m', 'p')})""",
        f"""s_der AS (SELECT g.DT, g.S, g.K_ST, g.K_KPI{pcols('g')},
       NVL(k.Q, 0) - NVL(SUM(g.MQ) OVER (PARTITION BY g.K_ST, g.K_KPI{pcols('g')}, g.S
                 ORDER BY g.DT DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) STOCK_Q,
       NVL(k.V, 0) - NVL(SUM(g.MV) OVER (PARTITION BY g.K_ST, g.K_KPI{pcols('g')}, g.S
                 ORDER BY g.DT DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) STOCK_V
  FROM s_grid g
  LEFT JOIN s_anc_g k ON k.K_ST = g.K_ST AND k.K_KPI = g.K_KPI AND k.S = g.S{nulleq('k', 'g')})""",
        f"""s_stk AS (SELECT DT, K_ST, K_KPI{dcols}, Q STOCK_Q, V STOCK_V FROM s_snap_g
 WHERE DT BETWEEN '{a}'::DATE AND '{b}'::DATE
 UNION ALL
SELECT DT, K_ST, K_KPI{dcols}, STOCK_Q, STOCK_V FROM s_der
 WHERE DT < S AND DT BETWEEN '{a}'::DATE AND '{b}'::DATE)""",
    ]

    # From here the two bases read exactly as they do on the loaded fact.
    lead = ", ".join(dims) + ", " if dims else ""
    if defn["stock_basis"] == "close":
        pe = _period_expr("DT", defn["bucket"])
        sel = ", ".join(f'ROUND(SUM(t.STOCK_{m[6:]}), 4) AS "{m}"' for m in meas)
        tlead = "".join(f"t.{c}, " for c in dims)
        ctes.append(f"s_pick AS (SELECT K_ST, K_KPI, {pe} P, MAX(DT) DT FROM s_stk GROUP BY 1, 2, 3)")
        ctes.append(f"per AS (SELECT {tlead}p.P AS PERIOD, {sel} FROM s_stk t "
                    f"JOIN s_pick p ON p.K_ST = t.K_ST AND p.K_KPI = t.K_KPI AND p.DT = t.DT "
                    f"GROUP BY {tlead}p.P)")
    else:
        pe = _period_expr("DT", defn["bucket"])
        day_sel = ", ".join(f"SUM(STOCK_{m[6:]}) AS {m}" for m in meas)
        out_sel = ", ".join(f'ROUND(AVG({m}), 4) AS "{m}"' for m in meas)
        ctes.append(f"per_day AS (SELECT {lead}{pe} AS PERIOD, DT, {day_sel} FROM s_stk "
                    f"GROUP BY {lead}{pe}, DT)")
        ctes.append(f"per AS (SELECT {lead}PERIOD, {out_sel} FROM per_day GROUP BY {lead}PERIOD)")
    return ", ".join(ctes)


# ══════════════════════════════════════════════════════════════════════════════
# the SAP run cache
# ══════════════════════════════════════════════════════════════════════════════
def _cache_split(defn):
    """Header tick-lists on GROUPED dimensions are applied to the stored result; anything else that
    narrows the scan (the conditions panel, a tick-list on a column not in the result) is part of
    what was read, so it stays inside and in the cache key."""
    outer = {k: v for k, v in defn["filters"].items() if k in defn["group_by"]}
    inner = dict(defn, filters={k: v for k, v in defn["filters"].items() if k not in outer})
    return inner, outer


def _cache_name(inner, a, b):
    key = {k: inner.get(k) for k in ("kind", "bucket", "group_by", "measures", "stock_tags",
                                     "stock_basis", "stock_source", "filters", "dim_filters",
                                     "sap_hi")}
    key.update(a=a, b=b)
    h = hashlib.sha1(json.dumps(key, sort_keys=True, default=str).encode()).hexdigest()[:24]
    return f"{CACHE_PREFIX}{h.upper()}"


def _sweep(cur):
    """Drop stored runs past their TTL. At most every 10 minutes — SHOW TABLES is cheap, not free."""
    if time.time() - _last_sweep[0] < 600:
        return
    _last_sweep[0] = time.time()
    try:
        cur.execute(f"SHOW TABLES LIKE '{CACHE_PREFIX}%' IN SCHEMA {CACHE_SCHEMA}")
        cols = [c[0] for c in cur.description]
        old = datetime.now(timezone.utc) - timedelta(minutes=CACHE_TTL_MIN)
        for r in cur.fetchall():
            row = dict(zip(cols, r))
            if row["created_on"] < old:
                cur.execute(f"DROP TABLE IF EXISTS {CACHE_SCHEMA}.{row['name']}")
    except Exception as e:                      # a failed sweep must never fail a run
        logger.warning("trend cache sweep failed: %s", e)


def _ensure(cur, name, select_sql, refresh):
    """Build CACHE_SCHEMA.<name> from `select_sql` unless a copy younger than the TTL exists.
    Returns (created_at, built). One lock per table, so the two requests a page fires at once
    (StrictMode, or a click while the first is in flight) build it ONCE; the second waits."""
    with _cache_guard:
        lock = _cache_locks.setdefault(name, threading.Lock())
    with lock:
        cur.execute(f"SHOW TABLES LIKE '{name}' IN SCHEMA {CACHE_SCHEMA}")
        cols = [c[0] for c in cur.description]
        hit = [dict(zip(cols, r)) for r in cur.fetchall()]
        created = hit[0]["created_on"] if hit else None
        stale = created is None or created < (datetime.now(timezone.utc)
                                              - timedelta(minutes=CACHE_TTL_MIN))
        if refresh or stale:
            cur.execute(f"CREATE OR REPLACE TRANSIENT TABLE {CACHE_SCHEMA}.{name} "
                        f"DATA_RETENTION_TIME_IN_DAYS = 0 AS {select_sql}")
            return datetime.now(timezone.utc), True
        return created, False


def _cached_sql(cur, defn, a, b, refresh=False):
    """(sql, keys, cols, periods, info) for a SAP-source run, read from the stored run.

    Two tables per run: `per` (the SAP read — about a minute) and, for the pivot layout, the
    pivot itself. The pivot is stored too because Snowflake spends ~7s just COMPILING a 368-column
    CASE fan-out; reading a stored pivot with a WHERE is a sub-second compile. The header
    tick-lists on grouped dimensions are applied on top of whichever table is read."""
    inner, outer = _cache_split(defn)
    per_name = _cache_name(inner, a, b)
    created, built = _ensure(cur, per_name, f"WITH {_per_cte(inner, a, b)} SELECT * FROM per",
                             refresh)
    per_tbl = f"{CACHE_SCHEMA}.{per_name}"
    where = " AND ".join(
        f"UPPER(TRIM(TO_VARCHAR({c}))) IN ({', '.join(base._q(str(v).strip().upper()) for v in vals)})"
        for c, vals in outer.items())
    where = f" WHERE {where}" if where else ""
    if defn["layout"] == "pivot":
        # Built from the WHOLE stored run, so one pivot serves every header filter.
        full_sql, keys, cols, periods = build_sql(defn, a, b, f"SELECT * FROM {per_tbl}")
        _ensure(cur, f"{per_name}_P", full_sql, built)     # a re-read `per` rebuilds its pivot
        sql = f"SELECT * FROM {CACHE_SCHEMA}.{per_name}_P{where}"
    else:
        sql, keys, cols, periods = build_sql(defn, a, b, f"SELECT * FROM {per_tbl}{where}")
    _sweep(cur)
    return sql, keys, cols, periods, {"readAt": created.isoformat(), "fresh": built,
                                      "expiresInMin": CACHE_TTL_MIN}


def _total_agg(defn):
    """How the TOTAL column adds a measure up across the buckets, or None for no total column.

    sale        SUM — the buckets partition the range, so they add back up to it exactly.
    stock/avg   AVG — an average of the bucket averages. Labelled "Avg" on screen, never "Total".
    stock/close nothing. See the module docstring: a sum of closing positions is stock-days and
                an average of them is not what the word Total means.
    """
    if defn["kind"] == "sale":
        return "SUM"
    return "AVG" if defn["stock_basis"] == "avg" else None


def build_sql(defn, a, b, per_sql=None):
    """Return (sql, keys, cols, periods) for one run.

    `per_sql` replaces the aggregate with an already-built one (the SAP run cache) — the layouts
    below only ever read `per`, so they cannot tell the difference."""
    dims = defn["group_by"]
    periods = _periods(a, b, defn["bucket"])
    if len(periods) > MAX_PERIODS:
        raise HTTPException(400, f"{len(periods)} {defn['bucket']} buckets in this range — the cap "
                                 f"is {MAX_PERIODS}. Pick a coarser bucket (week, month) or a "
                                 f"narrower range.")
    cte = f"per AS ({per_sql})" if per_sql else _per_cte(defn, a, b)
    dim_csv = ", ".join(dims)

    if defn["layout"] == "long":
        cols = dims + ["PERIOD"] + defn["measures"]
        sel = ", ".join(list(dims) + ["PERIOD"] + [f'"{m}"' for m in defn["measures"]])
        return f"WITH {cte} SELECT {sel} FROM per", dims + ["PERIOD"], cols, periods

    total = _total_agg(defn)
    n_cols = len(periods) * len(defn["measures"]) + (len(defn["measures"]) if total else 0)
    if n_cols > MAX_PIVOT_COLS:
        raise HTTPException(400, f"{len(periods)} buckets x {len(defn['measures'])} measures is "
                                 f"{n_cols} columns — the cap is {MAX_PIVOT_COLS}. Pick a coarser "
                                 f"bucket, fewer measures, or switch to the Unpivot layout.")
    cols = list(dims)
    sel = list(dims)
    for p in periods:
        for m in defn["measures"]:
            alias = f"P_{p}__{m}"
            cols.append(alias)
            # The period labels are GENERATED here (_period_of), never caller text, so the literal
            # is ours; _q quotes it anyway rather than leaving that fact load-bearing.
            sel.append(f'ROUND(SUM(CASE WHEN PERIOD = {base._q(p)} THEN "{m}" END), 4) '
                       f'AS "{alias}"')
    if total:
        for m in defn["measures"]:
            alias = f"TOTAL__{m}"
            cols.append(alias)
            sel.append(f'ROUND({total}("{m}"), 4) AS "{alias}"')
    grp = f" GROUP BY {dim_csv}" if dims else ""
    return f"WITH {cte} SELECT {', '.join(sel)} FROM per{grp}", list(dims), cols, periods


# ══════════════════════════════════════════════════════════════════════════════
# endpoints
# ══════════════════════════════════════════════════════════════════════════════
@router.get("/catalogue")
def trend_catalogue():
    """Everything the two pages need to render their pickers.

    Dimensions are grouped by where they come from, because a flat list of 160 names is unusable:
    somebody hunting for CLUSTER thinks "store attribute", not "column 47".
    """
    return {
        "dims": {
            "Fact": [c for c in rep.FACT_DIMS if c != "DT"] + ["GEN_ART_DESC"],
            # The report builder's own lists - this page resolves every dimension through rep, so
            # anything less here (it once lacked ST_TYP and the colour / size map columns) only
            # hides dimensions the engine already answers.
            "Store master": list(base.STORE_ATTRS) + [base.PLANT_COL],
            "Product master": list(rep.PROD_DIMS),
        },
        "stockDim": STOCK_DIM,
        "saleMeasures": SALE_MEASURES,
        "stockMeasures": STOCK_MEASURES,
        "stockTags": list(base.STOCK_TAGS),
        "buckets": BUCKETS,
        "stockBases": STOCK_BASES,
        "stockSources": STOCK_SOURCES,
        # The tags the SAP source can answer: storage locations only (_clean drops the rest).
        "sapTags": list(base.ET_LGORT_TAGS),
        "maxPeriods": MAX_PERIODS,
    }


def _order(cols, keys, sort_col, sort_dir):
    sc = str(sort_col or "")
    if sc in cols:
        direction = "DESC" if str(sort_dir or "").lower() == "desc" else "ASC"
        return f' ORDER BY "{sc}" {direction} NULLS LAST'
    return (" ORDER BY " + ", ".join(f'"{k}"' for k in keys)) if keys else ""


@router.post("/run")
def trend_run(req: TrendReq):
    defn = _clean(req)
    a, b = base._range(req.from_date, req.to_date)
    limit = max(1, min(int(req.limit or 200), MAX_LIMIT))
    page = max(1, int(req.page or 1))
    conn = base._conn()
    try:
        cur = conn.cursor()
        _sap_prepare(cur, defn, a, b)
        if defn.get("stock_source") == "sap":
            sql, keys, cols, periods, cache = _cached_sql(cur, defn, a, b, req.refresh)
        else:
            (sql, keys, cols, periods), cache = build_sql(defn, a, b), None
        # The header conditions run on the FINISHED columns — a measure does not exist until after
        # the aggregation, and in pivot layout neither does a period column.
        where = rep._col_where_sql(cols, req.col_filters)
        # ONE query for the page AND the total. Counted THROUGH the same WHERE, so the row total
        # and the page numbering agree with what the filter left. It used to be a separate COUNT(*)
        # first, which ran the whole aggregate twice per click — tolerable on the loaded fact, a
        # second MATDOC walk on the SAP source.
        cur.execute(f'SELECT q.*, COUNT(*) OVER () AS "__TOTAL" FROM (SELECT * FROM ({sql}){where}) q'
                    f"{_order(cols, keys, req.sort_col, req.sort_dir)} "
                    f"LIMIT {limit} OFFSET {(page - 1) * limit}")
        out_cols = [c[0] for c in cur.description][:-1]
        fetched = cur.fetchall()
        rows = [[base._fmt_str(v) for v in r[:-1]] for r in fetched]
        if fetched:
            total = int(fetched[0][-1] or 0)
        else:
            # A page past the end returns no row to carry the total; only then count separately.
            cur.execute(f"SELECT COUNT(*) FROM ({sql}){where}")
            total = int(cur.fetchone()[0] or 0)
        return {"columns": out_cols, "keys": keys, "rows": rows, "total": total,
                "page": page, "limit": limit, "periods": periods,
                "totalAgg": _total_agg(defn), "definition": defn,
                "sap": _sap_info(defn, a, b), "cache": cache, "from": a, "to": b}
    finally:
        conn.close()


@router.post("/export")
def trend_export(req: TrendReq):
    """The grid, unpaged, as CSV — with the same conditions applied.

    An export that quietly dropped the header filters would hand back more rows than the page it
    was clicked from, which is the one thing a download must never do.
    """
    defn = _clean(req)
    a, b = base._range(req.from_date, req.to_date)
    conn = base._conn()
    cur = conn.cursor()
    _sap_prepare(cur, defn, a, b)
    if defn.get("stock_source") == "sap":
        sql, keys, cols, _p, _c = _cached_sql(cur, defn, a, b)
    else:
        sql, keys, cols, _p = build_sql(defn, a, b)
    where = rep._col_where_sql(cols, req.col_filters)
    cur.execute(f"SELECT * FROM ({sql}){where}{_order(cols, keys, req.sort_col, req.sort_dir)}")
    hdr = [c[0] for c in cur.description]
    name = f"{defn['kind']}_trend_{defn['bucket']}_{defn['layout']}_{a}_to_{b}.csv"
    return _stream_csv(cur, hdr, name)


@router.post("/values")
def trend_values(req: TrendReq):
    """The distinct values of one dimension over this range, for the header's tick-list.

    Read straight off the fact rather than through the trend aggregate: the question is "what
    values EXIST here", and the buckets and measures have no bearing on the answer. The run's own
    filters are deliberately NOT applied — a tick-list that hid the values you had just unticked
    would leave no way to tick them back on.
    """
    defn = _clean(req)
    col = str(req.column or "").strip().upper()
    allowed = DIM_COLS + ([STOCK_DIM] if defn["kind"] == "stock" else [])
    if col not in allowed:
        raise HTTPException(400, f"'{col}' is not a column this trend can filter on")
    a, b = base._range(req.from_date, req.to_date)
    tbl = base.SALE_TBL if defn["kind"] == "sale" else base.STOCK_TBL
    probe = {"group_by": [col], "filters": {}}
    conn = base._conn()
    try:
        cur = conn.cursor()
        if defn["kind"] == "stock" and defn["stock_source"] == "sap":
            # The loaded fact has nothing for most of an old range, so its value list would be
            # empty. Read ONE snapshot instead — the last inside the range, else the anchor after
            # it: a whole day of every store and article, without scanning every day of a range.
            _sap_prepare(cur, defn, a, b)
            day = (defn["sap_snap_days"] or [defn["sap_hi"]])[-1]
            # Fact-shaped, so _expr / _joins read it exactly as they read the loaded fact.
            sql = (f"SELECT DISTINCT {_expr(col)} AS V FROM ("
                   f"SELECT DISTINCT TRIM(s.WERKS) ST_CD, TRIM(s.LGORT) KPI, "
                   f"TRY_TO_NUMBER(v.ARTICLE_NUMBER) ARTICLE_NUMBER, "
                   f"TRY_TO_NUMBER(v.GEN_ARTICLE_NUMBER) GEN_ART_NUMBER, "
                   f"NVL(NULLIF(TRIM(v.ARTICLE_DESCRIPTION),''), "
                   f"NULLIF(TRIM(v.GEN_ARTICLE_DESC),'')) GEN_ART_DESC, "
                   f"NVL(NULLIF(TRIM(v.COLOR),''),'NA') COLOR, "
                   f"NVL(NULLIF(TRIM(v.SIZE1),''),'NA') SIZE_1, "
                   f"TRIM(v.MAJOR_CATEGORY_DESCRIPTION) MAJ_CAT, TRIM(v.SEGMENT) SEG "
                   f"FROM {SAP_STOCK_TBL} s JOIN {base.PROD_TBL} v "
                   f"ON LTRIM(v.ARTICLE_NUMBER,'0') = LTRIM(s.MATNR,'0') "
                   f"WHERE s.STOCK_DATE = '{day}'::TIMESTAMP_NTZ) f{_joins(probe)} "
                   f"ORDER BY 1 LIMIT {MAX_VALUES}")
        else:
            sql = (f"SELECT DISTINCT {_expr(col)} AS V FROM {tbl} f{_joins(probe)} "
                   f"WHERE f.DT BETWEEN '{a}'::DATE AND '{b}'::DATE "
                   f"ORDER BY 1 LIMIT {MAX_VALUES}")
        cur.execute(sql)
        return {"column": col, "values": [base._fmt_str(r[0]) for r in cur.fetchall()]}
    finally:
        conn.close()
