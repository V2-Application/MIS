"""
MIS MONITOR — DATA FRESHNESS (mounted at /mis-freshness).

One question, asked of every source the reports read directly: "has last night's data landed?"
Built 14-Dec-2026 (user: "MIS dashboard should be a monitor system ... main tables like VBRP,
ET_STOCK_DATA ... check overall application last loaded date time").

TWO NUMBERS PER TABLE, AND WHY NEITHER IS A PLAIN MAX()
-------------------------------------------------------
* DATA DAY  - the newest business day IN the data, read from the table's own date column, capped
  at today. Measured on the day this was written, a plain MAX() would have lied twice:
      BRONZE.VBRP  MAX(_BUSINESS_DATE) = 2029-02-23 (one bad row) and MAX(_LOADED_AT) = Jul-2026
                   (the loader stopped filling it), while the table had in fact loaded 13-Dec at
                   447 stores that morning.
      AKS_SILVER.SLV_FCT_DAY_REF holds calendar rows to 2027 - its max date means nothing.
  So each entry names the expression the LOADERS use (VBRP's two text formats exactly as
  SP_DAY_WISE_ST_VAR_SALE_LOAD parses them), reads only a recent window (cheap: date-pruned), and
  counts future-dated rows separately as a warning instead of letting them win the MAX.
* LAST CHANGED - INFORMATION_SCHEMA.TABLES.LAST_ALTERED, a TIMESTAMP_LTZ. The tables' own load
  columns are in four time zones (-0800, -0700, IST, none) and some are no longer written; the
  catalogue stamp is the one value that is always right. A VIEW's own stamp is its DDL time, so
  views borrow the stamp of the base table that actually moves (ALTER_OF).

WHAT IS WATCHED
---------------
The tables the report pages READ TODAY - not the historical list. BRONZE.ST_VAR_PO / ST_VAR_PO_GRC
have not changed since 05-Nov, which looked like a broken load until the code showed every PO page
moved to GOLD.*_DAILY_SNAP that day (sf_var_po.py). Watching the old table would raise a red that
nobody can act on, which is how a monitor teaches people to ignore it. Keep SOURCES in step with
what the routes read; tests/test_mis_freshness.py checks the shape of every entry.

STATUS
------
  OK     data day >= the day it should hold by now, and the day is not short
  LATE   one day behind, or that day has noticeably fewer stores / rows than the 7 before it
  STALE  two or more days behind (or, for a table with no date, older than twice its allowance)
  INFO   informational entries - never go red (an optional fast path, a slow-moving master)
  ERROR  the check itself failed - shown, never hidden: an empty monitor reads as "all fine"
"Should hold by now" is an IST rule: after DUE (HH:MM IST) the table should have today - LAG;
before DUE, one day less. Snowflake's CURRENT_DATE is America/Los_Angeles and would cry wolf
every morning, so today is always computed here in IST.

DAILY RUN: a Dump Scheduler job, kind 'mis_freshness_check' (user, 14-Dec-2026: "daily check
automatic through dump scheduler"). It calls POST /scheduled: a fresh check, an optional email to
the recipients kept IN THE SCHEDULE, and a run that turns red when a source is late or stale. The
scheduler runs a job on one host only, so the mail goes out once however many servers are up.
"Email now" on the page sends to MIS_MONITOR_EMAIL_TO, else to whoever pressed it.
"""
import datetime as dt
import html
import logging
import os
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from fastapi import APIRouter, HTTPException

from ..sf_gandola_conn import get_sf_read_connection

logger = logging.getLogger(__name__)
router = APIRouter()

IST = dt.timezone(dt.timedelta(hours=5, minutes=30))
DB = "V2RETAIL"
WINDOW_DAYS = 10          # recent window read for the day profile (latest + the 7 before it)
FALLBACK_DAYS = 120       # when nothing is in the window, how far back to look for the last day
STORE_SHORT = 0.90        # stores on the judged day below 90% of the prior 7-day average = LATE
ROWS_SHORT = 0.40         # rows below 40% of the average = LATE (sale swings ~1.8x on weekends)

# Report pages, by path, so the page can link "what this breaks".
P = {
    "cc": ("Command Center", "/sf-mis-command-center"),
    "rep": ("Reports", "/sf-mis"),
    "var": ("Variant Article Data", "/sf-mis-variant-article"),
    "dtr": ("Day Wise Trend", "/sf-mis-day-trend"),
    "st": ("Sale Trend", "/sf-mis-sale-trend"),
    "mj": ("MAJCAT Month MIS", "/sf-mis-majcat-month"),
    "stk": ("Stock Trend", "/sf-mis-stock-trend"),
    "bin": ("Bin Wise", "/sf-bin-report"),
    "vinv": ("Vertical Inventory (Article)", "/sf-mis-vert-inventory-article"),
    "idash": ("Inventory Dashboard", "/sf-mis-inv-dashboard"),
    "irep": ("Inventory Reports", "/sf-mis-inv-reports"),
    "po": ("PO Variant Article", "/sf-mis-var-po"),
    "pop": ("Variant Article PO Pending", "/sf-mis-var-po-pend"),
    "tna": ("TNA Report", "/sf-mis-tna"),
    "scm": ("SCM Report", "/sf-mis-scm"),
    "gen": ("Gen Art Export", "/gen-art-export"),
    "alloc": ("Allocation Reports", "/sf-alloc-reports"),
    "gap": ("ST-MJ Gap Dashboard", "/sf-stmj-gap"),
    "pm": ("Product Master", "/sf-mis-product-master"),
    "sm": ("Store Master", "/sf-mis-store-master"),
}

# VBRP's billing date is TEXT in two shapes; this is SP_DAY_WISE_ST_VAR_SALE_LOAD's own parse.
_VBRP_DAY = "COALESCE(TRY_TO_DATE(FKDAT_ANA,'YYYYMMDD'), TRY_TO_TIMESTAMP(FKDAT_ANA)::date)"


def _text_ymd(col):
    """(day expression, prefilter) for a TEXT YYYYMMDD column. The prefilter compares text, so
    the table is pruned before anything is parsed."""
    return f"TRY_TO_DATE({col},'YYYYMMDD')", lambda since: f"{col} >= '{since.strftime('%Y%m%d')}'"


def _date(col):
    return f"{col}::date", lambda since: f"{col} >= '{since.isoformat()}'"


def S(key, group, table, *, day=None, store=None, where=None, lag=1, due="06:00", max_age_h=None,
      alter_of=None, info=False, volume=True, every_day=False, feed=None, pages=(), note=""):
    """One watched source. `day` is (expression, prefilter-builder) or None for a table that
    carries no usable business date - those are judged on LAST CHANGED against max_age_h.

    volume    - compare each recent day's rows / stores with the window's median. Off for tables
                whose date is an EVENT date (an HU's date, a posting to a DC), where the count
                swings by nature - measured ZWM_HU_BIN 15..23 plants a day, 99k..360k rows.
    every_day - a snapshot or fact that must hold EVERY calendar day, so a day missing inside the
                window is reported, not just a late newest day.
    feed      - (table, date column) an every_day table is copied from. A missing day is asked of the
                feed: empty there too = nothing happened that day, a remark and not a problem. A
                low day is asked too: every feed row present = a quiet day, also a remark."""
    return {"key": key, "group": group, "table": table, "day": day, "store": store, "where": where,
            "lag": lag, "due": due, "max_age_h": max_age_h, "alter_of": alter_of or table,
            "info": info, "volume": volume, "every_day": every_day, "feed": feed,
            "pages": [P[p] for p in pages], "note": note}


SOURCES = [
    # ── SALE ────────────────────────────────────────────────────────────────────────────────
    S("vbrp", "Sale", "BRONZE.VBRP", store="WERKS", due="06:00", every_day=True,
      day=(_VBRP_DAY, lambda s: f"(FKDAT_ANA >= '{s.strftime('%Y%m%d')}' OR FKDAT_ANA >= '{s.isoformat()}')"),
      where="FKART_ANA = 'FP'", pages=("cc", "rep", "var", "idash"),
      note="SAP billing lines (FP). Billing date parsed exactly as the sale loader parses it."),
    S("dw_sale", "Sale", "BRONZE.DAY_WISE_ST_VAR_SALE", day=_date("DT"), every_day=True, store="ST_CD", due="09:00",
      pages=("rep", "var", "dtr", "st", "mj", "cc"),
      note="Day-wise sale fact every sale window is summed from. Built from VBRP each morning."),
    S("ceo_kpi", "Sale", "BRONZE.MIS_CEO_KPI", day=_date("AS_OF"), every_day=True, due="09:00", pages=("cc",),
      note="Command Center's stored KPIs, one AS_OF a day."),
    # ── STOCK ───────────────────────────────────────────────────────────────────────────────
    S("et_stock", "Stock", "BRONZE.ET_STOCK_DATA", day=_date("STOCK_DATE"), every_day=True, store="WERKS", due="07:00",
      pages=("var", "stk", "dtr", "vinv", "idash", "irep", "rep"),
      note="SAP store stock by storage location, one STOCK_DATE a day."),
    S("dw_stock", "Stock", "BRONZE.DAY_WISE_ST_VAR_STOCK", day=_date("DT"), every_day=True, store="ST_CD", due="09:00",
      pages=("rep", "var", "stk", "cc"), note="Day-wise stock fact, built from ET_STOCK_DATA and the WH sources."),
    S("vinv", "Stock", "BRONZE.MIS_VERT_INV_ART", day=_date("AS_OF_DATE"), every_day=True, store="ST_CD", due="10:00",
      pages=("vinv", "idash", "irep"), note="Vertical Inventory (Article) stored build, one AS_OF_DATE a day."),
    S("lqua", "Stock", "BRONZE.LQUA_SNAPSHOT", day=_date("SNAP_DATE"), every_day=True, due="06:00", pages=("var", "vinv"),
      note="Warehouse bin stock, dated snapshot (feeds the LQ_ tags)."),
    S("ptl", "Stock", "BRONZE.ET_ZWM_PTL_STK_RFC", day=_date("PUR_DATE"), due="06:00", pages=("var", "vinv"),
      note="Put-to-light stock (PTL tag)."),
    S("prd_bcg", "Stock", "BRONZE.ET_ZWM_PRD_BCG_REP_RFC", day=_date("PRD_DATE"), due="06:00",
      pages=("var", "vinv"), note="Packed, awaiting dispatch (<VSTEL>_PRD tags)."),
    S("prd_hub", "Stock", "BRONZE.ZWM_PRD_HUB", day=_date("PUR_DATE"), due="06:00", pages=("var", "vinv"),
      note="Hub PRD (F_HUBPRD / G_HUBPRD tags)."),
    S("picking", "Stock", "BRONZE.ZWM_PICKING_PEN_PRD_RFC_SF", day=_date("PUR_DATE"), due="06:00",
      pages=("var", "vinv", "scm", "rep"), note="Picking pending."),
    S("sit", "Stock", "BRONZE.YWM_SIT1_BCG_RFC", day=_text_ymd("RUN_DATE"), due="06:00",
      note="Stock in transit (old source). No page reads it: they moved to GOLD.HUB_INTRANSIT_HU_ART on "
           "03-Dec-2026. Only the STORE-HUB-SIT columns of SILVER.VW_MIS_* views in Snowflake still do."),
    S("hub_transit", "Stock", "GOLD.HUB_INTRANSIT_HU_ART", max_age_h=30, pages=("var", "rep"),
      note="Hub in-transit HUs. No business date - judged on when it last changed."),
    S("mbew", "Stock", "BRONZE.MBEW", max_age_h=30, pages=("var", "idash", "stk"),
      note="Moving average price - values warehouse stock. No business date."),
    # ── WAREHOUSE ───────────────────────────────────────────────────────────────────────────
    S("bin_moc", "Warehouse", "BRONZE.ET_ZPBI_ZWM_BIN_MOC", day=_date("PUR_DATE"), volume=False,
      due="06:00", pages=("bin", "cc"), note="Bin-wise stock."),
    S("hu_bin", "Warehouse", "BRONZE.ZWM_HU_BIN", day=_text_ymd("STDATE"), volume=False, due="06:00",
      pages=("scm",), note="HU by bin (SCM Report)."),
    S("lagp", "Warehouse", "BRONZE.LAGP", max_age_h=30, pages=("var", "vinv"),
      note="Storage bin master (bin types F1 / G1). No business date."),
    # ── PO / GRC ────────────────────────────────────────────────────────────────────────────
    S("po_snap", "PO & GRC", "GOLD.PO_PENDING_DAILY_SNAP", day=_date("SNAP_DATE"), every_day=True, store="STORE_CODE",
      due="03:00", pages=("po", "pop", "cc", "rep"),
      note="Open PO book, Snowflake task 02:15 IST. Replaced BRONZE.ST_VAR_PO on 05-Nov-2026."),
    S("grc_snap", "PO & GRC", "GOLD.GRC_DAILY_SNAP", day=_date("SNAP_DATE"), every_day=True, due="05:00",
      feed=("SILVER.GRC_LIVE_HR", "POSTING_DATE_DT"),
      pages=("po", "rep"), note="GRC lines, Snowflake task 04:00 IST. Replaced BRONZE.ST_VAR_PO_GRC. "
                                "A day with no vendor GRC (20-Dec-2026) has no rows, and is not late."),
    S("grc_mis", "PO & GRC", "BRONZE.MATDOC", day=_text_ymd("BUDAT"), store="WERKS", due="06:00",
      pages=("rep", "mj", "cc", "var"),
      note="Material documents - the source of SILVER.VW_GRC_REPORT_AKA (MIS GRC) and store 311 receipts."),
    S("ekpo", "PO & GRC", "BRONZE.EKPO", max_age_h=30, pages=("rep",),
      note="PO lines - the source of SILVER.VW_PO_PENDING_NEW (report builder PO (OPEN)). No business date."),
    # ── TNA / ALLOCATION ────────────────────────────────────────────────────────────────────
    S("tna", "TNA & Allocation", "BRONZE.SRM_TNA_REPORT", max_age_h=30, pages=("tna",),
      note="SRM time-and-action. No business date."),
    S("ars_gen", "TNA & Allocation", "BRONZE.ARS_ST_GEN_CLR", max_age_h=30, pages=("gen", "alloc", "rep"),
      note="ARS store x gen-colour allocation. No business date."),
    S("ars_grid", "TNA & Allocation", "BRONZE.ARS_GRID_MJ", max_age_h=30, pages=("alloc", "gap"),
      note="ARS grid by MAJ_CAT. No business date."),
    # ── MASTERS ─────────────────────────────────────────────────────────────────────────────
    S("mara", "Masters", "BRONZE.MARA", max_age_h=30, pages=("pm", "rep", "var"),
      note="Article master - the base of SILVER.VW_PRODUCT_MASTER, which every page scopes by."),
    S("zdisc", "Masters", "BRONZE.ZDISC_ARTL", day=_date("_BUSINESS_DATE"), due="06:00", pages=("rep", "var"),
      note="Article discounts."),
    S("store_master", "Masters", "AKS_SILVER.SLV_MIS_STORE_MASTER", max_age_h=48, info=True, pages=("sm",),
      note="MIS store master. Changes only when stores change - shown, never red."),
]


# ══════════════════════════════════════════════════════════════════════════════
# plumbing
# ══════════════════════════════════════════════════════════════════════════════
def _env_int(name, default):
    try:
        return int(str(os.getenv(name, "")).strip() or default)
    except ValueError:
        return default


def _now():
    return dt.datetime.now(IST)


def _fq(table):
    return f"{DB}.{table}"


def _rows(cur, sql):
    cur.execute(sql)
    cols = [c[0] for c in cur.description]
    return [dict(zip(cols, r)) for r in cur.fetchall()]


def _median(xs):
    xs = sorted(xs)
    n = len(xs)
    return 0 if not n else (xs[n // 2] if n % 2 else (xs[n // 2 - 1] + xs[n // 2]) / 2)


def expected_day(src, now):
    """The newest day `src` should hold at `now` (IST): today - LAG once DUE has passed, a day
    less before it."""
    hh, mm = (int(x) for x in src["due"].split(":"))
    due_passed = (now.hour, now.minute) >= (hh, mm)
    return now.date() - dt.timedelta(days=src["lag"] + (0 if due_passed else 1))


def profile_sql(src, today):
    """Per-day rows (and stores) over the recent window, future-dated days included so they can be
    counted rather than silently winning a MAX."""
    expr, pre = src["day"]
    since = today - dt.timedelta(days=WINDOW_DAYS - 1)
    st = f", COUNT(DISTINCT {src['store']}) ST" if src["store"] else ", NULL ST"
    sel_st = f", {src['store']}" if src["store"] else ""
    where = " AND ".join(w for w in (src["where"], pre(since)) if w)
    return (f"WITH x AS (SELECT {expr} D{sel_st} FROM {_fq(src['table'])} WHERE {where}) "
            f"SELECT D, COUNT(*) N{st} FROM x WHERE D >= '{since.isoformat()}' GROUP BY D ORDER BY D")


def fallback_sql(src, today):
    expr, pre = src["day"]
    since = today - dt.timedelta(days=FALLBACK_DAYS)
    where = " AND ".join(w for w in (src["where"], pre(since)) if w)
    return (f"SELECT MAX(D) D FROM (SELECT {expr} D FROM {_fq(src['table'])} WHERE {where}) "
            f"WHERE D <= '{today.isoformat()}'")


def feed_sql(src, today):
    table, col = src["feed"]
    since = today - dt.timedelta(days=WINDOW_DAYS - 1)
    return (f"SELECT {col}::date D, COUNT(*) N FROM {_fq(table)} "
            f"WHERE {col} >= '{since.isoformat()}' AND {col} <= '{today.isoformat()}' GROUP BY 1")


def judge(src, now, *, days=None, last_changed=None, fallback_day=None, error=None, feed_days=None):
    """Turn what was read into a verdict. Pure - no Snowflake - so it is what the tests exercise.

    days: list of {"d": date, "n": int, "st": int|None} from profile_sql, any order.
    feed_days: {date: rows} the feed holds, or None when it was not (or could not be) read - then a
    missing or low day stays a problem.
    """
    today = now.date()
    out = {"status": "OK", "reasons": [], "dataDay": None, "expectedDay": None, "behindDays": None,
           "rows": None, "stores": None, "avgStores": None, "avgRows": None, "futureRows": 0,
           "ageHours": None, "badDays": 0}
    if last_changed is not None:
        out["ageHours"] = round((now - last_changed).total_seconds() / 3600, 1)
    if error:
        out["status"] = "ERROR"
        out["reasons"].append(f"Check failed: {error}")
        return out

    if src["day"]:
        days = days or []
        past = sorted((r for r in days if r["d"] <= today), key=lambda r: r["d"])
        out["futureRows"] = sum(r["n"] for r in days if r["d"] > today)
        exp = expected_day(src, now)
        out["expectedDay"] = exp.isoformat()
        latest = past[-1]["d"] if past else fallback_day
        out["dataDay"] = latest.isoformat() if latest else None
        if latest is None:
            out["status"] = "STALE"
            out["reasons"].append(f"No data in the last {FALLBACK_DAYS} days")
        else:
            behind = (exp - latest).days
            quiet = []                                        # days empty at the feed as well
            # Only ONE empty newest day is excused: two in a row may be the feed itself stopped.
            if behind == 1 and feed_days and not feed_days.get(exp):
                quiet.append(exp)
                behind = 0
            out["behindDays"] = max(behind, 0)
            if behind >= 2:
                out["status"] = "STALE"
                out["reasons"].append(f"{behind} days behind - should hold {exp:%d-%b} by now")
            elif behind == 1:
                out["status"] = "LATE"
                out["reasons"].append(f"Should hold {exp:%d-%b} by {src['due']} IST - still at {latest:%d-%b}")
            # The newest day that SHOULD be complete, never a part-loaded today.
            judged = next((r for r in reversed(past) if r["d"] <= exp), None)
            if judged:
                prior = [r for r in past if r["d"] < judged["d"]][-7:]
                out["rows"], out["stores"] = judged["n"], judged["st"]
                if prior:
                    out["avgRows"] = round(sum(r["n"] for r in prior) / len(prior))
                    if src["store"]:
                        out["avgStores"] = round(sum(r["st"] or 0 for r in prior) / len(prior))
            # Every recent complete day, not only the newest: on 14-Dec-2026 MIS_VERT_INV_ART held
            # 12-Dec at 74,865 rows against ~25M every other day, and a check of the newest day
            # alone stops seeing that the moment 13-Dec lands.
            recent = [r for r in past if r["d"] <= exp][-8:]
            bad, low = [], []                                 # low = few rows, but all the feed has
            if src["volume"] and len(recent) >= 3:
                med_n = _median([r["n"] for r in recent])
                med_s = _median([r["st"] or 0 for r in recent]) if src["store"] else None
                for r in recent:
                    parts = []
                    if med_s and (r["st"] or 0) < STORE_SHORT * med_s:
                        parts.append(f"{r['st']} stores (usual ~{med_s:.0f})")
                    if med_n and r["n"] < ROWS_SHORT * med_n:
                        # GRC_DAILY_SNAP 27-Dec-2026 (a Sunday): 50 rows, and 50 at the feed.
                        if 0 < (feed_days or {}).get(r["d"], 0) <= r["n"]:
                            low.append(f"{r['d']:%d-%b} has {r['n']:,} rows (usual ~{med_n:,.0f}) - "
                                       "all the source has, a quiet day")
                        else:
                            parts.append(f"{r['n']:,} rows (usual ~{med_n:,.0f})")
                    if parts:
                        bad.append(f"{r['d']:%d-%b} has " + " and ".join(parts))
            if src["every_day"] and recent:
                have = {r["d"] for r in past}
                start = max(recent[0]["d"], exp - dt.timedelta(days=7))
                d = start
                while d <= min(exp, latest):
                    if d not in have:
                        if feed_days and not feed_days.get(d):
                            quiet.append(d)
                        else:
                            n = (feed_days or {}).get(d)
                            bad.append(f"{d:%d-%b} is missing" + (f" ({n:,} rows at source)" if n else ""))
                    d += dt.timedelta(days=1)
            if bad:
                out["reasons"].extend(bad)
                out["badDays"] = len(bad)
                if out["status"] == "OK":
                    out["status"] = "LATE"
            out["reasons"].extend(low)
            out["reasons"].extend(f"{d:%d-%b} has no rows at source either - nothing to load" for d in sorted(quiet))
        if out["futureRows"]:
            out["reasons"].append(f"{out['futureRows']:,} rows dated after today (ignored)")
    else:
        lim = src["max_age_h"] or 30
        age = out["ageHours"]
        if age is None:
            out["status"] = "ERROR"
            out["reasons"].append("Table not found in the catalogue")
        elif age > 2 * lim:
            out["status"] = "STALE"
            out["reasons"].append(f"Not changed for {age / 24:.1f} days (expected within {lim} h)")
        elif age > lim:
            out["status"] = "LATE"
            out["reasons"].append(f"Not changed for {age:.0f} h (expected within {lim} h)")

    if src["info"] and out["status"] in ("LATE", "STALE"):
        out["status"] = "INFO"
    return out


# ══════════════════════════════════════════════════════════════════════════════
# the check
# ══════════════════════════════════════════════════════════════════════════════
def _last_changed(cur):
    """LAST_ALTERED for every watched base table, in one catalogue read."""
    pairs = sorted({tuple(s["alter_of"].split(".")) for s in SOURCES})
    cond = " OR ".join(f"(TABLE_SCHEMA='{a}' AND TABLE_NAME='{b}')" for a, b in pairs)
    rows = _rows(cur, f"SELECT TABLE_SCHEMA, TABLE_NAME, LAST_ALTERED, ROW_COUNT "
                      f"FROM {DB}.INFORMATION_SCHEMA.TABLES WHERE {cond}")
    out = {}
    for r in rows:
        ts = r["LAST_ALTERED"]
        if ts is not None and ts.tzinfo is None:
            ts = ts.replace(tzinfo=dt.timezone.utc)
        out[f"{r['TABLE_SCHEMA']}.{r['TABLE_NAME']}"] = {
            "at": ts.astimezone(IST) if ts else None,
            "rows": None if r["ROW_COUNT"] is None else int(r["ROW_COUNT"])}
    return out


def _probe(src, today):
    """Read one source's day profile on its own pooled connection. Never raises."""
    t0 = time.time()
    try:
        conn = get_sf_read_connection()
        try:
            cur = conn.cursor()
            rows = _rows(cur, profile_sql(src, today))
            days = [{"d": r["D"] if isinstance(r["D"], dt.date) else dt.date.fromisoformat(str(r["D"])[:10]),
                     "n": int(r["N"] or 0), "st": None if r["ST"] is None else int(r["ST"])}
                    for r in rows if r["D"] is not None]
            fb = None
            if not any(d["d"] <= today for d in days):
                r = _rows(cur, fallback_sql(src, today))
                fb = r[0]["D"] if r and r[0]["D"] else None
            feed = None
            if src["feed"]:
                try:
                    feed = {r["D"]: int(r["N"]) for r in _rows(cur, feed_sql(src, today))}
                except Exception as e:                        # noqa: BLE001 - the day then stays flagged
                    logger.warning("[mis-freshness] %s feed check failed: %s", src["table"], e)
        finally:
            conn.close()
        return {"days": days, "fallback": fb, "feed": feed, "ms": round((time.time() - t0) * 1000)}
    except Exception as e:                                    # noqa: BLE001
        logger.warning("[mis-freshness] %s probe failed: %s", src["table"], e)
        return {"error": str(e)[:240], "ms": round((time.time() - t0) * 1000)}


def run_check():
    now = _now()
    today = now.date()
    conn = get_sf_read_connection()
    try:
        changed = _last_changed(conn.cursor())
    finally:
        conn.close()

    dated = [s for s in SOURCES if s["day"]]
    with ThreadPoolExecutor(max_workers=_env_int("MIS_FRESHNESS_WORKERS", 6)) as ex:
        probes = dict(zip([s["key"] for s in dated], ex.map(lambda s: _probe(s, today), dated)))

    items = []
    for s in SOURCES:
        lc = changed.get(s["alter_of"])
        p = probes.get(s["key"], {})
        v = judge(s, now, days=p.get("days"), fallback_day=p.get("fallback"),
                  last_changed=lc["at"] if lc else None,
                  error=p.get("error"), feed_days=p.get("feed"))
        items.append({
            "key": s["key"], "group": s["group"], "table": s["table"],
            "changedOf": s["alter_of"] if s["alter_of"] != s["table"] else None,
            "lastChanged": lc["at"].isoformat() if lc and lc["at"] else None,
            "tableRows": lc["rows"] if lc else None,
            "due": s["due"] if s["day"] else None, "maxAgeHours": None if s["day"] else (s["max_age_h"] or 30),
            "hasDay": bool(s["day"]), "info": s["info"], "note": s["note"],
            "pages": [{"label": a, "path": b} for a, b in s["pages"]],
            "probeMs": p.get("ms"), **v,
        })
    tally = {k: 0 for k in ("OK", "LATE", "STALE", "INFO", "ERROR")}
    for it in items:
        tally[it["status"]] += 1
    return {"checkedAt": now.isoformat(), "todayIst": today.isoformat(), "tally": tally,
            "problems": tally["LATE"] + tally["STALE"] + tally["ERROR"], "items": items}


_CACHE = {"at": 0.0, "val": None}
_LOCK = threading.Lock()


def get_cached(refresh=False):
    """The check, recomputed at most every MIS_FRESHNESS_CACHE_SEC (default 15 min). One check at a
    time: a second caller waits for the first instead of starting its own 27 queries."""
    ttl = _env_int("MIS_FRESHNESS_CACHE_SEC", 900)
    with _LOCK:
        if not refresh and _CACHE["val"] and time.time() - _CACHE["at"] < ttl:
            return {**_CACHE["val"], "cached": True, "cachedAgeSec": round(time.time() - _CACHE["at"])}
        try:
            val = run_check()
        except Exception as e:                                # noqa: BLE001
            if _CACHE["val"]:
                logger.warning("[mis-freshness] refresh failed (%s) - serving cached copy", e)
                return {**_CACHE["val"], "cached": True, "stale": True, "error": str(e)[:300],
                        "cachedAgeSec": round(time.time() - _CACHE["at"])}
            raise HTTPException(503, f"Freshness check failed: {e}")
        _CACHE.update(at=time.time(), val=val)
        return {**val, "cached": False}


@router.get("")
def freshness(refresh: int = 0):
    return get_cached(bool(refresh))


@router.get("/summary")
def summary():
    """The small version for the Home tile: counts and the problem rows only."""
    v = get_cached(False)
    return {"checkedAt": v["checkedAt"], "tally": v["tally"], "problems": v["problems"],
            "items": [{"table": i["table"], "status": i["status"], "dataDay": i["dataDay"],
                       "reason": (i["reasons"] or [""])[0]}
                      for i in v["items"] if i["status"] in ("LATE", "STALE", "ERROR")]}


# ══════════════════════════════════════════════════════════════════════════════
# daily email
# ══════════════════════════════════════════════════════════════════════════════
_TONE = {"OK": "#059669", "LATE": "#d97706", "STALE": "#dc2626", "INFO": "#6b7280", "ERROR": "#dc2626"}


def _fmt_dt(iso):
    if not iso:
        return "—"
    return dt.datetime.fromisoformat(iso).astimezone(IST).strftime("%d-%b %H:%M")


def _fmt_day(iso):
    return dt.date.fromisoformat(iso).strftime("%d-%b") if iso else "—"


def email_html(v):
    t = v["tally"]
    head = ("All sources are up to date." if not v["problems"] else
            f"{t['STALE']} stale, {t['LATE']} late, {t['ERROR']} could not be checked.")
    order = {"STALE": 0, "ERROR": 1, "LATE": 2, "INFO": 3, "OK": 4}
    rows = []
    for i in sorted(v["items"], key=lambda i: (order[i["status"]], i["group"], i["table"])):
        rows.append(
            "<tr>"
            f"<td style='padding:3px 8px;color:{_TONE[i['status']]};font-weight:bold'>{i['status']}</td>"
            f"<td style='padding:3px 8px'>{html.escape(i['group'])}</td>"
            f"<td style='padding:3px 8px;font-family:Consolas,monospace'>{html.escape(i['table'])}</td>"
            f"<td style='padding:3px 8px'>{_fmt_day(i['dataDay']) if i['hasDay'] else '—'}</td>"
            f"<td style='padding:3px 8px'>{_fmt_dt(i['lastChanged'])}</td>"
            f"<td style='padding:3px 8px'>{html.escape('; '.join(i['reasons']))}</td>"
            "</tr>")
    return ("<div style='font-family:Calibri,Arial,sans-serif;font-size:13px'>"
            f"<p><b>MIS data freshness — {_fmt_dt(v['checkedAt'])} IST</b><br>{html.escape(head)}</p>"
            "<table style='border-collapse:collapse;font-size:12px' border='1' bordercolor='#ddd'>"
            "<tr style='background:#f3f4f6'><th>Status</th><th>Area</th><th>Table</th>"
            "<th>Data day</th><th>Last changed (IST)</th><th>Why</th></tr>"
            + "".join(rows) + "</table>"
            "<p style='color:#6b7280'>Sent by V2 MIS · Masters &amp; Admin → MIS Monitor</p></div>")


_EMAIL_RE = re.compile(r"^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$")


def parse_recipients(raw):
    """'a@x.com; b@y.com' / a list -> ['a@x.com', 'b@y.com']; raises ValueError on a bad one."""
    items = raw if isinstance(raw, list) else re.split(r"[,;\s]+", str(raw or ""))
    out = []
    for x in (str(i).strip() for i in items):
        if not x:
            continue
        if not _EMAIL_RE.match(x):
            raise ValueError(f"Not an email address: {x}")
        if x.lower() not in (o.lower() for o in out):
            out.append(x)
    return out


def send_email(refresh=True, to=None, v=None, cc=None):
    """Mail the summary to `to` (list or text), copying `cc`. Raises HTTPException with a readable reason."""
    from ..api import mailer
    try:
        rcpt = parse_recipients(to)
        cc_list = [a for a in parse_recipients(cc) if a.lower() not in {r.lower() for r in rcpt}]
    except ValueError as e:
        raise HTTPException(400, str(e))
    if not rcpt:
        raise HTTPException(400, "No recipient")
    if not mailer.mail_configured():
        raise HTTPException(400, "SMTP is not configured on this server (SMTP_USER / SMTP_PASS)")
    to = ", ".join(rcpt)
    v = v or get_cached(refresh)
    t = v["tally"]
    subj = (f"MIS data freshness {_now():%d-%b}: all OK" if not v["problems"] else
            f"MIS data freshness {_now():%d-%b}: {t['STALE']} stale, {t['LATE']} late"
            + (f", {t['ERROR']} unchecked" if t["ERROR"] else ""))
    try:
        mailer.send_mail(to, subj, email_html(v), cc=cc_list or None)
    except mailer.MailError as e:
        raise HTTPException(502, f"Mail not sent: {mailer.error_text(e)}")
    return {"sent": True, "to": to, "cc": ", ".join(cc_list), "subject": subj}


@router.post("/email")
def email_now(body: dict | None = None):
    """The page's "Email now": MIS_MONITOR_EMAIL_TO if this server has one, else the person who
    pressed it (the proxy passes their address as fallbackTo)."""
    to = (os.getenv("MIS_MONITOR_EMAIL_TO") or "").strip() or (body or {}).get("fallbackTo")
    if not (to or "").strip():
        raise HTTPException(400, "No recipient: MIS_MONITOR_EMAIL_TO is not set on this server "
                                 "and your user has no email address")
    return send_email(refresh=False, to=to)


@router.post("/scheduled")
def scheduled(body: dict | None = None):
    """The Dump Scheduler job (kind mis_freshness_check). Always a FRESH check - a scheduled run
    that answered from a 14-minute-old cache could report a load as missing that has since landed.

    body: emailTo / emailCc (text or list, optional), onlyProblems (bool) - mail only when something is wrong.
    Returns the tally and one line per problem; the scheduler decides whether that fails the run.
    """
    b = body or {}
    v = get_cached(True)
    lines = [f"{i['status']} {i['table']}: {'; '.join(i['reasons']) or i['status'].lower()}"
             for i in sorted(v["items"], key=lambda i: (i["status"] != "STALE", i["status"] != "ERROR", i["table"]))
             if i["status"] in ("LATE", "STALE", "ERROR")]
    out = {"checkedAt": v["checkedAt"], "tally": v["tally"], "problems": v["problems"],
           "total": len(v["items"]), "lines": lines, "emailed": None, "emailError": None}
    to = b.get("emailTo")
    if to and (v["problems"] or not b.get("onlyProblems")):
        try:
            r = send_email(to=to, v=v, cc=b.get("emailCc"))
            out["emailed"] = r["to"] + (f" (cc {r['cc']})" if r["cc"] else "")
        except HTTPException as e:
            out["emailError"] = str(e.detail)
            logger.warning("[mis-freshness] scheduled email failed: %s", e.detail)
    return out
