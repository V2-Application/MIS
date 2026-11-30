"""
Snowflake D-Monthly — ARTICLE KPI report (mounted at /sf-art-kpi).

Read-only reporting front end for V2RETAIL.BRONZE.MONTH_WISE_ST_ART_FIX_KPI_DATA, the
article-grain twin of MONTH_WISE_ST_MJ_FIX_KPI_DATA created by db-scripts/269:

    FY x MONTH x ST_CD x GEN_ART_NUMBER x COLOR x KPI   (MAJ_CAT / SEG / desc are attributes)

with all twelve month-wise KPI families — the eight from SP_MONTH_WISE_ST_ART_FIX_KPI (LW, L30D,
LYSP_SSN, LYSP_MONTH, SSN_AVG_LAST_MONTH, L6M, TD, QTR_TD) and the four from its _EXT twin (MTD,
TD_LGORT_0001 / _0006 / _0017).

WHY THIS IS A SEPARATE MODULE FROM sf_kpi.py
--------------------------------------------
sf_kpi.py is a RUNNER: it CALLs the KPI procs into a per-job scratch table and every read is
scoped to a JOB_ID or a saved SESSION_ID. Nothing here runs a proc. The rows are already
persisted by the loader procs (the "Load from proc" button on Gandola Bulk Upload, or the Dump
Scheduler's month_art_kpi_load), so this module is pure SELECT over a permanent table and needs
none of that machinery — no jobs, no scratch, no cancel, no save. Bolting it into sf_kpi.py would
have meant threading a third source shape through _resolve / _key_cols_for / _tags_for / _hier_for
for no shared behaviour.

NO SELECTION REQUIRED — THE DEFAULT GRAIN POOLS THE STORE AWAY
--------------------------------------------------------------
The stored table is ~54M rows a month (measured: 54,289,010 for AUG-2026, all 446 stores), which
is why the store-level grain has to be paged and filtered to be usable at all. But the question
this report exists to answer is "what did this article, in this colour, do" — and that does not
need the store. So `group_by='article'` (the DEFAULT) pools every store into one row and the whole
month collapses to ~300k rows: one per article x colour, with all twelve families beside it. There
is nothing to pick — fy + month are still required by /result, but the page fills them in from the
newest loaded month on its own.

`group_by='store'` restores ST_CD for when the store IS the question. Every other filter (store /
maj-cat / segment / colour / article / KPI) is OPTIONAL in both grains and narrows from there; in
the pooled grain a store filter chooses which stores feed the totals rather than splitting them
out.

Snowflake takes no bind variables inside the pivot's CASE expressions, and the KPI tag list is
read from table DATA, so everything inlined is either matched against _COL_RE (identifier shape)
or passed through _q() (single-quote doubling). The two are the only escaping in this file.
"""
import io
import logging
import re
from datetime import date, datetime
from typing import Optional, List

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from ..worker.auto_gandola_sf import get_sf_connection
from .sf_gandola import _stream_csv

logger = logging.getLogger(__name__)
router = APIRouter()

# ── constants ───────────────────────────────────────────────────────────────
ART_TBL = "V2RETAIL.BRONZE.MONTH_WISE_ST_ART_FIX_KPI_DATA"
DIMCAL = "V2RETAIL.BRONZE.DIM_CALENDAR"
# Merchandising attributes per (article, colour) — db-scripts/273. LEFT JOINed at report time
# rather than stored, so changing a column here does not mean re-running a ~17-minute load and the
# 54M-row-per-month fact stays narrow. Its key columns are named A_GEN_ART / A_COLOR precisely so
# nothing in this file has to qualify column names to avoid a collision.
ATTR_VIEW = "V2RETAIL.BRONZE.V_ART_COLOUR_ATTR"
# Order is the order they appear in the grid, right after the SEG the fact table already carries.
# MRP is numeric; every other one is a short code and may be NULL where the master never recorded
# it (measured: FIT on 55.6% of keys, BODY on 30.5%) — a NULL is "not recorded", not zero.
ATTR_COLS = ["DIV", "SUB_DIV", "MRP", "RNG_SEG",
             "FAB_MAIN_MVGR_1", "FAB_MAIN_MVGR_2", "FIT", "WEAVE_01", "WEAVE_02", "BODY"]

# The twelve families, in load order: the eight original then the four added by db-script 265's
# article twin. Order is STABLE and only ever appended to, so a pivot exported today lines up
# column-for-column with one exported before the next family arrives.
ART_KPI_TAGS = ["LW", "L30D", "SSN_AVG_LAST_MONTH", "LYSP_MONTH", "LYSP_SSN", "L6M",
                "TD", "QTR_TD",
                "MTD", "TD_LGORT_0001", "TD_LGORT_0006", "TD_LGORT_0017"]
AVG_METRICS = ["AVG_STK_Q", "AVG_STK_V", "AVG_SAL_Q", "AVG_SAL_V", "AVG_GM_V"]
# db-scripts/274. The SAME five measures summed over every day in the window instead of averaged
# over the days they were > 0, plus the day counts the averages divided by. They exist because
# AVG_SAL_Q reads like a period total and is not one: measured on GEN_ART 1124014051 / 'WHT' /
# AUG-2026, AVG_SAL_Q pooled = 495 against 3,648 actually billed, the ratio being the ~7 days an
# average store sold it on. TOT_* is additive across articles, colours and stores; AVG_* is not.
TOT_METRICS = ["TOT_STK_Q", "TOT_STK_V", "TOT_SAL_Q", "TOT_SAL_V", "TOT_GM_V"]
# Pooled with SUM like everything else, so at group_by='article' these read as STORE-days (the
# 2,239 in the example above), not calendar days. That is the number that explains the gap.
DAY_METRICS = ["STK_DAYS", "SAL_DAYS", "GM_DAYS", "DATA_DAYS"]
# Order is STABLE and only ever APPENDED to — the five averages keep the positions they had
# before 274, so a pivot exported earlier still lines up column-for-column.
KPI_METRICS = AVG_METRICS + TOT_METRICS + DAY_METRICS


def _metrics_for(which):
    """Which measure block(s) the caller wants: 'avg' | 'total' | 'both' (default).

    A pivot is one column per KPI tag x metric, so twelve families x fourteen metrics is 168
    columns — fine to export, a lot to read. Rather than always building all of them and hiding
    some in the browser, the caller names the block and the SQL only builds that, which keeps the
    aggregate narrow as well as the grid.
    """
    w = str(which or "both").strip().lower()
    if w in ("avg", "average"):
        return AVG_METRICS
    if w in ("total", "totals", "tot"):
        return TOT_METRICS + DAY_METRICS
    if w in ("both", "all", ""):
        return KPI_METRICS
    raise HTTPException(400, "metrics must be 'avg', 'total' or 'both'")

# Grain columns, in report order. GEN_ART_NUMBER *and COLOR* are the key — 14.2% of generic
# articles span more than one colour, so colour is a grain column, not a description of the
# article (db-scripts/269). GEN_ART_DESC / MAJ_CAT / SEG are the attributes.
STORE_KEYS = ["B_FY_YEAR", "MONTH_NO", "MONTH_DATE", "ST_CD",
              "GEN_ART_NUMBER", "GEN_ART_DESC", "COLOR", "MAJ_CAT", "SEG"]
# The DEFAULT grain: the same thing with the store pooled away, so one row is one article in one
# colour with all twelve families beside it.
ART_KEYS = ["B_FY_YEAR", "MONTH_NO", "MONTH_DATE",
            "GEN_ART_NUMBER", "GEN_ART_DESC", "COLOR", "MAJ_CAT", "SEG"]
KEY_COLS = STORE_KEYS + ATTR_COLS   # widest set: "is this a descriptive column, not a measure?"

# Columns a caller may filter on. GEN_ART_DESC is excluded on purpose — it is free text, so it
# belongs to the `search` parameter (a LIKE) rather than to an IN list. COLOR is here: it is the
# reason this grain exists, so filtering to one colour across every store is a first-class ask.
_FILT_COLS = {"ST_CD", "MAJ_CAT", "SEG", "GEN_ART_NUMBER", "COLOR", "KPI",
              # from the attribute view; usable as filters for the same reason they are shown
              "DIV", "SUB_DIV", "RNG_SEG", "FIT", "BODY",
              "FAB_MAIN_MVGR_1", "FAB_MAIN_MVGR_2", "WEAVE_01", "WEAVE_02"}
_COL_RE = re.compile(r"^[A-Za-z0-9_]+$")
_FY_RE = re.compile(r"^\d{4}-\d{4}$")

MAX_LIMIT = 5000


def _f(v):
    """float(v) but None stays None.

    The 274 columns are NULL on every row written before they existed, and a NULL total is a
    different statement from a zero one — "this month has not been reloaded" against "it sold
    nothing". Coercing with `float(v or 0)` the way the AVG columns can afford to would erase that
    distinction at the one moment a reader needs it.
    """
    return None if v is None else float(v)


def _conn():
    """get_sf_connection() behind a readable error.

    Called directly, a connection failure (expired credentials, a TLS blip, the warehouse being
    unreachable) raises out of the endpoint and FastAPI answers a bare 500 whose body is the string
    'Internal Server Error'. That is exactly what the page then displays — no cause, and it looks
    like the report itself is broken rather than the link to Snowflake. 503 + the real reason is
    the difference between "try again / check the warehouse" and a bug hunt.
    """
    try:
        return get_sf_connection()
    except Exception as e:
        logger.warning("[sf-art-kpi] Snowflake connection failed: %s", e)
        raise HTTPException(503, f"Could not connect to Snowflake: {e}")


def _q(v):
    """Single-quoted SQL literal with quote doubling — the only string escaping in this module."""
    return "'" + str(v).replace("\\", "\\\\").replace("'", "''") + "'"


def _fmt_str(v):
    if isinstance(v, (date, datetime)):
        return v.isoformat()
    return "" if v is None else v


def _check_fy(fy):
    fy = str(fy or "").strip()
    if not _FY_RE.match(fy):
        raise HTTPException(400, "fy must be in 'YYYY-YYYY' form, e.g. 2026-2027")
    return fy


def _check_month(month):
    """CALENDAR month 1..12 (7 = July), matching MONTH_NO in the table and DIM_CALENDAR."MONTH".

    Named _check_month rather than _check_fy_month as a reminder that April — fiscal month 1 — is
    4 here, the same trap sf_kpi.py documents for P_MONTH_NO.
    """
    try:
        n = int(month)
    except (TypeError, ValueError):
        raise HTTPException(400, "month must be a calendar month number 1..12 (7 = July)")
    if not 1 <= n <= 12:
        raise HTTPException(400, "month must be a calendar month number 1..12 (7 = July)")
    return n


# ══════════════════════════════════════════════════════════════════════════════
# params — what has actually been loaded, plus the filter option lists
# ══════════════════════════════════════════════════════════════════════════════
@router.get("/params")
def sf_art_kpi_params():
    """FY + month combinations PRESENT IN THE TABLE, and the dimension values within them.

    Read from the data, not from DIM_CALENDAR: at ~48M rows a month the months that exist are the
    only ones worth offering, and offering a month that was never loaded would look like a bug in
    the report rather than a load that has not been run.
    """
    conn = _conn()
    try:
        cur = conn.cursor()
        loaded, stores, maj_cats, segs, colors, tags = [], [], [], [], [], []
        attrs = {}
        try:
            cur.execute(
                f"""SELECT B_FY_YEAR, MONTH_NO, MIN(MONTH_DATE) MONTH_DATE, COUNT(*) N,
                           COUNT(DISTINCT ST_CD) N_ST, COUNT(DISTINCT GEN_ART_NUMBER) N_ART,
                           COUNT(DISTINCT COLOR) N_COL,
                           COUNT(DISTINCT KPI) N_KPI, MAX(UPDATE_DT) LAST_UPD
                      FROM {ART_TBL}
                     GROUP BY B_FY_YEAR, MONTH_NO
                     ORDER BY B_FY_YEAR DESC, MONTH_NO DESC""")
            loaded = [{"fy": r[0], "month": int(r[1]) if r[1] is not None else None,
                       "monthDate": _fmt_str(r[2]), "rows": int(r[3] or 0),
                       "stores": int(r[4] or 0), "articles": int(r[5] or 0),
                       "colors": int(r[6] or 0),
                       "kpis": int(r[7] or 0), "lastUpdate": _fmt_str(r[8])}
                      for r in cur.fetchall()]
            # Dimension lists come from the table too, so they can never offer a store or category
            # that has no rows. Cheap: these are metadata-ish DISTINCTs on a clustered-by-load
            # table, not a scan of the measures.
            cur.execute(f"SELECT DISTINCT ST_CD FROM {ART_TBL} WHERE ST_CD IS NOT NULL ORDER BY 1")
            stores = [r[0] for r in cur.fetchall()]
            cur.execute(f"SELECT DISTINCT MAJ_CAT FROM {ART_TBL} WHERE MAJ_CAT IS NOT NULL ORDER BY 1")
            maj_cats = [r[0] for r in cur.fetchall()]
            cur.execute(f"SELECT DISTINCT SEG FROM {ART_TBL} WHERE SEG IS NOT NULL ORDER BY 1")
            segs = [r[0] for r in cur.fetchall()]
            # 'NA' sorts in with the rest deliberately — it is a real bucket (a variant with no
            # colour recorded), not an error state to be hidden from the picker.
            cur.execute(f"SELECT DISTINCT COLOR FROM {ART_TBL} WHERE COLOR IS NOT NULL ORDER BY 1")
            colors = [r[0] for r in cur.fetchall()]
            # Attribute pickers, SCOPED TO THE MONTH THE PAGE WILL OPEN ON (the newest loaded one,
            # `loaded[0]`). Listing them straight from the view instead is one line shorter and
            # wrong in a way that wastes the reader's time: the view describes every article that
            # has ever existed, so the FIT picker offered 'A-LINE' — alphabetically first across
            # the master, present in no article this month — and picking it returned zero rows.
            # An option that cannot match anything is worse than a missing option.
            #
            # One pass, not five: the distinct keys are computed once in `k` and every attribute
            # is unioned off the same scan.
            if loaded:
                _fy, _mn = loaded[0]["fy"], loaded[0]["month"]
                _cols = ("DIV", "SUB_DIV", "RNG_SEG", "FIT", "BODY")
                cur.execute(
                    "WITH k AS (SELECT DISTINCT GEN_ART_NUMBER g, COLOR c "
                    f"             FROM {ART_TBL} "
                    f"            WHERE B_FY_YEAR={_q(_fy)} AND MONTH_NO={int(_mn)}), "
                    f"     a AS (SELECT DISTINCT v.* FROM k "
                    f"             JOIN {ATTR_VIEW} v ON v.A_GEN_ART = k.g AND v.A_COLOR = k.c) "
                    + " UNION ALL ".join(
                        f"SELECT {_q(c)} AS COL_, {c} AS VAL_ FROM a WHERE {c} IS NOT NULL"
                        for c in _cols))
                attrs = {c: [] for c in _cols}
                for col_, val_ in cur.fetchall():
                    attrs.setdefault(col_, []).append(val_)
                for c in attrs:
                    attrs[c] = sorted(set(attrs[c]))
            cur.execute(f"SELECT DISTINCT KPI FROM {ART_TBL} WHERE KPI IS NOT NULL ORDER BY 1")
            tags = [r[0] for r in cur.fetchall()]
        except Exception as e:
            # A missing table means db-script 269 has not been applied. Say so instead of 500ing —
            # the page renders an empty state with this message.
            logger.warning("[sf-art-kpi] params unavailable: %s", e)
            return {"loaded": [], "stores": [], "majCats": [], "segs": [], "colors": [],
                    "kpis": [], "attrs": {}, "attrCols": ATTR_COLS,
                    "tagOrder": ART_KPI_TAGS, "metrics": KPI_METRICS,
                    "error": f"{ART_TBL} is not readable — apply db-scripts/269 and 272. ({e})"}
    finally:
        conn.close()
    return {"loaded": loaded, "stores": stores, "majCats": maj_cats, "segs": segs,
            "colors": colors, "kpis": tags, "attrs": attrs, "attrCols": ATTR_COLS,
            "tagOrder": ART_KPI_TAGS, "metrics": KPI_METRICS}


# ══════════════════════════════════════════════════════════════════════════════
# result — filtered, paged, pivot or long
# ══════════════════════════════════════════════════════════════════════════════
def _check_group_by(g):
    """'article' (default, store pooled away) | 'store'. Anything else is a typo, not a grain."""
    g = str(g or "article").strip().lower()
    if g not in ("article", "store"):
        raise HTTPException(400, "group_by must be 'article' or 'store'")
    return g


class ArtKpiResultReq(BaseModel):
    fy: str
    month: int
    group_by: str = "article"      # article (default, all stores pooled) | store
    layout: str = "pivot"          # pivot (one row per key) | long (one row per KPI)
    metrics: str = "both"          # avg | total | both — see _metrics_for (db-scripts/274)
    page: int = 1
    limit: int = 200
    sort_col: Optional[str] = None
    sort_dir: Optional[str] = "asc"
    col_filters: Optional[dict] = None   # {ST_CD, MAJ_CAT, SEG, COLOR, GEN_ART_NUMBER, KPI}
    search: Optional[str] = None         # matches GEN_ART_NUMBER or GEN_ART_DESC


def _filter_clause(col_filters, search):
    parts = []
    for col, vals in (col_filters or {}).items():
        cu = str(col).upper()
        if cu not in _FILT_COLS or not _COL_RE.match(cu):
            continue
        clean = [str(v) for v in (vals or []) if str(v).strip() != ""]
        if clean:
            parts.append(f"{cu} IN ({', '.join(_q(v) for v in clean)})")
    s = str(search or "").strip()
    if s:
        # An article number typed in full should match exactly; anything else is a description
        # search. TO_VARCHAR on the number rather than TRY_TO_NUMBER on the text, so a partial
        # number ("4001") still matches as a prefix instead of silently returning nothing.
        parts.append(f"(TO_VARCHAR(GEN_ART_NUMBER) LIKE {_q(s + '%')} "
                     f"OR UPPER(GEN_ART_DESC) LIKE UPPER({_q('%' + s + '%')}))")
    return (" AND " + " AND ".join(parts)) if parts else ""


def _present_tags(cur, fy, month, filt):
    """The KPI tags actually present in this slice, in ART_KPI_TAGS order.

    Reading them from the data matters twice over: a family whose load has not been run yet gets
    no dead columns, and a family added to the procs later appears here without a code change
    (appended, so existing column positions do not move). Tags are inlined into the pivot, so
    anything unexpected is identifier-shape checked first.
    """
    cur.execute(f"SELECT DISTINCT KPI FROM {_from_clause()} "
                f"WHERE B_FY_YEAR={_q(fy)} AND MONTH_NO={month}{filt}")
    have = {r[0] for r in cur.fetchall()}
    extra = sorted(t for t in (have - set(ART_KPI_TAGS)) if t and _COL_RE.match(str(t)))
    return [t for t in ART_KPI_TAGS if t in have] + extra


def _from_clause():
    """The fact LEFT JOINed to its attributes.

    LEFT, not INNER: a (article, colour) with no attribute row must still report its KPIs rather
    than vanish from the report. Measured today every key resolves, but that is a property of the
    masters on one day, not a guarantee — an inner join would turn a future master gap into
    silently missing rows.
    """
    return (f"{ART_TBL} LEFT JOIN {ATTR_VIEW} "
            f"ON A_GEN_ART = GEN_ART_NUMBER AND A_COLOR = COLOR")


def _keys_for(group_by):
    """Key columns for a grain. 'article' drops ST_CD and pools every store into one row.

    That is the DEFAULT, because the question this report answers is "what did this article in
    this colour do", and per-store detail is 446x more rows to scroll for an answer that does not
    need them. 'store' keeps ST_CD for when the store IS the question.
    """
    return (ART_KEYS if group_by == "article" else STORE_KEYS) + ATTR_COLS


def _build_sql(cur, fy, month, layout, col_filters, search, sort_col, sort_dir,
               group_by="article", metrics="both"):
    """Return (data_sql, count_sql, cols). No bind params — see the module docstring on escaping.

    THE AGGREGATE DEPENDS ON THE GRAIN, and getting it backwards is silent:
      * group_by='store'   — the stored grain. At most ONE row per (key, KPI), so the pivot uses
        MAX, which leaves a family that was never loaded NULL instead of turning it into a 0 that
        reads as a real measured zero.
      * group_by='article' — many stores collapse into one row, so every measure must SUM. MAX
        here would silently report the single largest store instead of the country.
    SUM is the right pooling operator for these measures for the same reason sf_kpi.py's /agg uses
    it: AVG_* is an average PER STORE over the days it was > 0, so adding two stores gives the
    combined average-day figure. It is NOT an average of averages and must not be divided by the
    store count. TOT_* and the *_DAYS counts (db-scripts/274) pool the same way and mean exactly
    what the sum says: a period total, and a count of store-days.
    """
    meas = _metrics_for(metrics)
    filt = _filter_clause(col_filters, search)
    where = f"WHERE B_FY_YEAR={_q(fy)} AND MONTH_NO={month}{filt}"
    direction = "DESC" if str(sort_dir or "").lower() == "desc" else "ASC"
    src = _from_clause()
    keys = _keys_for(group_by)
    pooled = group_by == "article"
    grp = ", ".join(keys)
    dflt_order = ("GEN_ART_NUMBER, COLOR" if pooled else "ST_CD, GEN_ART_NUMBER, COLOR")

    if layout == "long":
        cols = keys + ["KPI"] + meas
        upper = {c.upper() for c in cols}
        order_col = sort_col.upper() if (sort_col and _COL_RE.match(sort_col)
                                         and sort_col.upper() in upper) else None
        order = f"{order_col} {direction}" if order_col else f"{dflt_order}, KPI"
        if not pooled:
            # The count reads the SAME joined source, not the bare fact: `where` may reference an
            # attribute column (FIT, DIV, …) that only exists on the join, and counting against
            # ART_TBL alone would fail the moment anyone used one of those filters.
            return (f"SELECT {', '.join(cols)} FROM {src} {where} ORDER BY {order}",
                    f"SELECT COUNT(*) FROM {src} {where}", cols)
        sel = ", ".join(keys + ["KPI"] + [f"SUM({m}) AS {m}" for m in meas])
        return (f"SELECT {sel} FROM {src} {where} GROUP BY {grp}, KPI ORDER BY {order}",
                f"SELECT COUNT(*) FROM (SELECT {grp}, KPI FROM {src} {where} "
                f"GROUP BY {grp}, KPI)", cols)

    # pivot: one row per key, a column per KPI x metric
    tags = _present_tags(cur, fy, month, filt)
    agg = "SUM" if pooled else "MAX"
    pivot_cols, pivot_sel = [], []
    for t in tags:
        for m in meas:
            alias = f"{t}__{m}"
            pivot_cols.append(alias)
            pivot_sel.append(f"{agg}(CASE WHEN KPI={_q(t)} THEN {m} END) AS \"{alias}\"")
    cols = keys + pivot_cols
    key_upper = {c.upper() for c in keys}
    if sort_col and sort_col.upper() in key_upper:
        order = f"{sort_col.upper()} {direction}"
    elif sort_col and sort_col in pivot_cols:
        order = f"\"{sort_col}\" {direction}"
    else:
        order = dflt_order
    return (f"SELECT {grp}, {', '.join(pivot_sel)} FROM {src} {where} "
            f"GROUP BY {grp} ORDER BY {order}",
            f"SELECT COUNT(*) FROM (SELECT {grp} FROM {src} {where} GROUP BY {grp})",
            cols)


@router.post("/result")
def sf_art_kpi_result(req: ArtKpiResultReq):
    fy = _check_fy(req.fy)
    month = _check_month(req.month)
    layout = "long" if req.layout == "long" else "pivot"
    group_by = _check_group_by(req.group_by)
    page = max(1, int(req.page or 1))
    limit = max(1, min(int(req.limit or 200), MAX_LIMIT))
    conn = _conn()
    try:
        cur = conn.cursor()
        data_sql, count_sql, _cols = _build_sql(cur, fy, month, layout, req.col_filters,
                                                 req.search, req.sort_col, req.sort_dir,
                                                 group_by, req.metrics)
        total = cur.execute(count_sql).fetchone()[0]
        cur.execute(f"{data_sql} LIMIT {limit} OFFSET {(page - 1) * limit}")
        columns = [c[0] for c in cur.description]
        rows = [[_fmt_str(v) for v in r] for r in cur.fetchall()]
    finally:
        conn.close()
    return {"fy": fy, "month": month, "layout": layout, "groupBy": group_by,
            "columns": columns, "rows": rows,
            "total": total, "page": page, "limit": limit, "shown": len(rows)}


# ══════════════════════════════════════════════════════════════════════════════
# summary — the totals bar above the grid
# ══════════════════════════════════════════════════════════════════════════════
class ArtKpiSummaryReq(BaseModel):
    fy: str
    month: int
    col_filters: Optional[dict] = None
    search: Optional[str] = None


@router.post("/summary")
def sf_art_kpi_summary(req: ArtKpiSummaryReq):
    """Per-family totals for the current filter — the honest way to show a 48M-row slice.

    The AVG_* figures are SUMS OF PER-ARTICLE AVERAGES and are NOT comparable with the maj-cat
    table's figures: AVG_* averages over the days a measure was > 0, so a finer grain averages over
    fewer days and totals higher, by a margin that grows with the window (measured on the full
    AUG-2026 load: TD -0.2%, LW +4.3%, L30D +22.3%, L6M +85.1% — see db-scripts/269). The UI labels
    them accordingly; do not present them as category totals.

    The TOT_* figures returned beside them (db-scripts/274) ARE plain period totals and DO compare
    with anything else measuring the same window, which is the whole reason they were added. SAL_DAYS
    is returned too because it is the bridge between the two: it is the count of STORE-days behind
    the average, so TOT_SAL_Q / SAL_DAYS is the average day and AVG_SAL_Q is that same figure summed
    per store. A card showing both plus the day count cannot be misread the way one showing only the
    average was.
    """
    fy = _check_fy(req.fy)
    month = _check_month(req.month)
    filt = _filter_clause(req.col_filters, req.search)
    conn = _conn()
    try:
        cur = conn.cursor()
        cur.execute(
            f"""SELECT KPI, COUNT(*) N, COUNT(DISTINCT ST_CD) N_ST,
                       COUNT(DISTINCT GEN_ART_NUMBER) N_ART, COUNT(DISTINCT COLOR) N_COL,
                       SUM(AVG_STK_Q) STK_Q, SUM(AVG_STK_V) STK_V,
                       SUM(AVG_SAL_Q) SAL_Q, SUM(AVG_SAL_V) SAL_V, SUM(AVG_GM_V) GM_V,
                       SUM(TOT_STK_Q) T_STK_Q, SUM(TOT_STK_V) T_STK_V,
                       SUM(TOT_SAL_Q) T_SAL_Q, SUM(TOT_SAL_V) T_SAL_V, SUM(TOT_GM_V) T_GM_V,
                       SUM(SAL_DAYS) SAL_DAYS, SUM(DATA_DAYS) DATA_DAYS,
                       -- What FRACTION of the rows in this slice actually carry totals. A
                       -- part-reloaded month would otherwise SUM to a small real-looking number
                       -- (only the stores reloaded since 274) with nothing to say so. 1.0 once
                       -- the month has been reloaded; the UI flags anything less as partial.
                       AVG(IFF(TOT_SAL_Q IS NULL, 0, 1)) TOT_COV
                  FROM {_from_clause()}
                 WHERE B_FY_YEAR={_q(fy)} AND MONTH_NO={month}{filt}
                 GROUP BY KPI""")
        by_tag = {r[0]: {"rows": int(r[1] or 0), "stores": int(r[2] or 0), "articles": int(r[3] or 0),
                         "colors": int(r[4] or 0),
                         "AVG_STK_Q": float(r[5] or 0), "AVG_STK_V": float(r[6] or 0),
                         "AVG_SAL_Q": float(r[7] or 0), "AVG_SAL_V": float(r[8] or 0),
                         "AVG_GM_V": float(r[9] or 0),
                         # NULL until the month is reloaded post-274 — kept as None rather than
                         # coerced to 0.0 so the page can say "reload needed" instead of "zero".
                         "TOT_STK_Q": _f(r[10]), "TOT_STK_V": _f(r[11]),
                         "TOT_SAL_Q": _f(r[12]), "TOT_SAL_V": _f(r[13]),
                         "TOT_GM_V": _f(r[14]),
                         "SAL_DAYS": _f(r[15]), "DATA_DAYS": _f(r[16]),
                         "totCoverage": _f(r[17])}
                    for r in cur.fetchall()}
    finally:
        conn.close()
    order = [t for t in ART_KPI_TAGS if t in by_tag] + sorted(set(by_tag) - set(ART_KPI_TAGS))
    return {"fy": fy, "month": month, "tags": order, "byTag": by_tag}


# ══════════════════════════════════════════════════════════════════════════════
# export — CSV (streamed) or xlsx
# ══════════════════════════════════════════════════════════════════════════════
class ArtKpiExportReq(BaseModel):
    fy: str
    month: int
    group_by: str = "article"
    layout: str = "pivot"
    metrics: str = "both"
    fmt: str = "csv"
    sort_col: Optional[str] = None
    sort_dir: Optional[str] = "asc"
    col_filters: Optional[dict] = None
    search: Optional[str] = None


# Excel's hard row cap is 1,048,576. openpyxl in write-only mode streams, so the limit is the
# FILE, not memory — the same split sf_gandola's xlsx export uses.
_XLSX_SHEET_MAX = 1_000_000


@router.post("/export")
def sf_art_kpi_export(req: ArtKpiExportReq):
    fy = _check_fy(req.fy)
    month = _check_month(req.month)
    layout = "long" if req.layout == "long" else "pivot"
    conn = _conn()
    cur = conn.cursor()
    data_sql, _count_sql, _cols = _build_sql(cur, fy, month, layout, req.col_filters,
                                              req.search, req.sort_col, req.sort_dir,
                                              _check_group_by(req.group_by), req.metrics)
    cur.execute(data_sql)
    cols = [c[0] for c in cur.description]
    base = f"ART_KPI_{fy}_M{month:02d}_{_check_group_by(req.group_by)}_{layout}"
    if req.fmt == "xlsx":
        import openpyxl
        wb = openpyxl.Workbook(write_only=True)
        ws = wb.create_sheet("Data1")
        ws.append(cols)
        n, sheet = 0, 1
        while True:
            batch = cur.fetchmany(2000)
            if not batch:
                break
            for r in batch:
                if n and n % _XLSX_SHEET_MAX == 0:
                    sheet += 1
                    ws = wb.create_sheet(f"Data{sheet}")
                    ws.append(cols)
                ws.append([_fmt_str(v) for v in r])
                n += 1
        conn.close()
        buf = io.BytesIO(); wb.save(buf); buf.seek(0)
        return StreamingResponse(
            buf, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={"Content-Disposition": f'attachment; filename="{base}.xlsx"'})
    # csv — streamed; the connection stays open until the generator is drained
    return _stream_csv(cur, cols, f"{base}.csv")
