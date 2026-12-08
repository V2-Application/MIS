"""
Snowflake MIS — COMMAND CENTER · OPERATIONS BAND (mounted at /sf-ceo/ops). Read-only.

WHAT THIS IS
────────────
The Command Center's Key Numbers come from one morning snapshot (BRONZE.MIS_CEO_*) and answer
sale, margin, store stock, the sale plan and the open PO book. Everything ELSE the MIS menu holds -
the ARS run and its gap checks, TNA, the SCM views, DC bins, the inventory dashboard, Disp vs Sale,
the four live plans, the festival split, the ST-MJ gaps, receipts, data health and the masters -
had no number on it. This band gives each of those modules ONE card: a headline, three or four
supporting lines, a status (ok / watch / alert) with the reason in words, and the page to open.

EVERY CARD READS WHAT ITS OWN PAGE READS, so a card can never disagree with the page it links to:
  alloc      sf_ars_alloc._summary_body (maj_cat, latest session) - the Allocation page's headline
  alloc_gap  sf_alloc_gap.counts (latest session, cached per session by that module)
             (both OFF since 08-Dec-2026: the Allocation folder was taken out of the menu - see CARDS)
  stmj       sf_stmj_gap's in-memory day build (never started from here - see _card_stmj)
  inventory  sf_inv_dash.dash_data on the LATEST day already built (never triggers a build)
  monitor    sf_mis_monitor.overview (same cache key as the page)
  the rest   one small aggregate over the page's own table / view (TNA, SCM, Bin, Disp vs Sale,
             Plan Store Live, Festival Split, GRC, store / product masters)

COST. Nothing here scans the day-wise facts. The cards are computed together in a background
thread, at most 4 at a time, and kept for CACHE_TTL_S (2 h); a page view inside that window costs no
Snowflake at all. The page polls while a build is running and fills cards as they land; one card
failing shows its error on that card and never blocks the others.

The engine returns every card. The /api/saleplan/ceo/ops layer drops the cards whose page the
signed-in user cannot open (one permission per page), and adds the per-user Dump Scheduler card.

DOES NOT FOLLOW THE PAGE'S FILTERS. The band is company-wide on purpose: most of these modules
have no store x merchandise grain to filter on (a DC bin, a gate pass, a PO stage), and half a
band that moves with a zone filter would be worse than a band that says plainly it is company-wide.
"""
import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal

from fastapi import APIRouter

from ..sf_gandola_conn import get_sf_read_connection

logger = logging.getLogger(__name__)
router = APIRouter()

IST = timezone(timedelta(hours=5, minutes=30))
CACHE_TTL_S = 2 * 60 * 60     # the sources move once or twice a day; SCM alone is ~1 min of warehouse

TNA_TBL = "V2RETAIL.BRONZE.SRM_TNA_REPORT"
SCM = "V2RETAIL.SILVER"
BIN_TBL = "V2RETAIL.BRONZE.ET_ZPBI_ZWM_BIN_MOC"
PSL_VIEW = "V2RETAIL.AKS_GOLD.VW_PLAN_STORE_LIVE"
PSL_STATE = "V2RETAIL.AKS_OPS.PLAN_STORE_LIVE_STATE"
FEST_TBL = "V2RETAIL.PULSE.PLN_FEST_SPLIT"
GRC_TBL = "V2RETAIL.SILVER.VW_GRC_REPORT_AKA"
STORE_TBL = "V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER"
PROD_VIEW = "V2RETAIL.SILVER.VW_PRODUCT_MASTER"


# ── helpers ──────────────────────────────────────────────────────────────────────────────────────
def _today():
    return datetime.now(IST).date()


def _f(v):
    try:
        return None if v is None else float(v)
    except (TypeError, ValueError):
        return None


def _div(a, b):
    a, b = _f(a), _f(b)
    return a / b if a is not None and b else None


def _iso(v):
    if v is None:
        return None
    if isinstance(v, (datetime, date)):
        return v.isoformat()[:10]
    s = str(v)
    if len(s) == 8 and s.isdigit():                       # YYYYMMDD run dates
        return f"{s[:4]}-{s[4:6]}-{s[6:]}"
    return s[:10]


def _rows(sql):
    conn = get_sf_read_connection()
    try:
        cur = conn.cursor()
        cur.execute(sql)
        names = [d[0] for d in cur.description]
        return [dict(zip(names, r)) for r in cur.fetchall()]
    finally:
        conn.close()


def _row(sql):
    r = _rows(sql)
    return r[0] if r else {}


def M(label, value, kind="int", hint=None):
    """One line of a card. kind: inr | int | qty | pct | spct | days | date | text."""
    if isinstance(value, (Decimal, int)) and not isinstance(value, bool):
        value = float(value)
    elif kind not in ("text", "date") and isinstance(value, str):
        value = _f(value)
    return {"label": label, "value": value, "kind": kind, **({"hint": hint} if hint else {})}


def _worst(*levels):
    order = {"ok": 0, "info": 0, "watch": 1, "alert": 2}
    return max(levels or ("ok",), key=lambda s: order.get(s, 0))


# ── the cards ────────────────────────────────────────────────────────────────────────────────────
# Each returns {headline, lines, status, reason, asOf}. Title, page and permission live in CARDS.

def _card_alloc():
    from . import sf_ars_alloc as ars
    from ..sf_cancel import QueryGuard
    res = ars._summary_body(ars.AllocReq(level="maj_cat"), QueryGuard("ops/alloc"))
    h = res.get("headline") or {}
    closed = h.get("gapClosedPct")
    status = "ok" if closed is None or closed >= 0.6 else ("watch" if closed >= 0.4 else "alert")
    return {
        "headline": M("Shortfall closed by the run", closed, "pct"),
        "lines": [M("Allocated qty", h.get("allocated"), "qty"),
                  M("Short before → after", f"{_fmt_q(h.get('shortBefore'))} → {_fmt_q(h.get('shortAfter'))}", "text"),
                  M("Excess after run", h.get("excessAfter"), "qty"),
                  M("Hold qty", h.get("hold"), "qty")],
        "status": status,
        "reason": (None if status == "ok" else
                   f"The run closed only {round((closed or 0) * 100)}% of the store shortfall"),
        "asOf": f"Session {res.get('session')}",
    }


def _fmt_q(v):
    v = _f(v)
    if v is None:
        return "—"
    if abs(v) >= 1e5:
        return f"{v / 1e5:.1f} L"
    if abs(v) >= 1e3:
        return f"{v / 1e3:.1f} K"
    return f"{v:.0f}"


def _card_alloc_gap():
    from . import sf_alloc_gap as ag
    res = ag.counts(session=None, refresh=0)
    rows = res.get("counts") or []
    hit = sorted([r for r in rows if (r.get("gaps") or 0) > 0], key=lambda r: -(r.get("gaps") or 0))
    errs = [r for r in rows if r.get("error")]
    total_gaps = sum(r.get("gaps") or 0 for r in rows)
    # Never red: most of the 27 checks flag some rows on every run, so the count is the signal.
    status = "ok" if not hit else "watch"
    lines = [M(r["title"], r.get("gaps"), "int") for r in hit[:3]]
    if errs:
        lines.append(M("Checks that could not run", len(errs), "int"))
    return {
        "headline": M("Checks with a gap", len(hit), "int", hint=f"of {len(rows)}"),
        "lines": [M("Gap rows in all checks", total_gaps, "int"), *lines],
        "status": status,
        "reason": None if not hit else f"{len(hit)} of {len(rows)} checks flag rows on the latest run",
        "asOf": f"Session {res.get('session')}",
    }


def _card_tna():
    r = _row(f"""
        SELECT COUNT(*) LINES, SUM(PEND_PO_QTY) Q, SUM(PEND_PO_VALUE) V,
               COUNT_IF(DEL_OVR_AGING > 0) OVR_N, SUM(IFF(DEL_OVR_AGING > 0, PEND_PO_VALUE, 0)) OVR_V,
               AVG(IFF(DEL_OVR_AGING > 0, DEL_OVR_AGING, NULL)) OVR_AGE,
               COUNT_IF(MAX_STAGE_DELAY > 0) DELAYED_N
          FROM {TNA_TBL}""")
    share = _div(r.get("OVR_V"), r.get("V"))
    status = "ok" if not share or share < 0.02 else ("watch" if share < 0.05 else "alert")
    return {
        "headline": M("Pending PO value", _f(r.get("V")), "inr"),
        "lines": [M("Pending PO lines", r.get("LINES"), "int"),
                  M("Past delivery date", _f(r.get("OVR_V")), "inr", hint=f"{int(r.get('OVR_N') or 0):,} lines"),
                  M("Avg days overdue", _f(r.get("OVR_AGE")), "days"),
                  M("Lines late at a stage", r.get("DELAYED_N"), "int")],
        "status": status,
        "reason": None if status == "ok" else f"{round((share or 0) * 100, 1)}% of the pending PO value is past its delivery date",
        "asOf": "SRM extract",
    }


def _card_scm():
    r = _row(f"""
        WITH s AS (SELECT * FROM {SCM}.V_IN_TRANSIT_SIT1
                    WHERE RUN_DATE = (SELECT MAX(RUN_DATE) FROM {SCM}.V_IN_TRANSIT_SIT1)),
             p AS (SELECT * FROM {SCM}.V_PRD_REPORT
                    WHERE RUN_DATE = (SELECT MAX(RUN_DATE) FROM {SCM}.V_PRD_REPORT))
        SELECT (SELECT MAX(RUN_DATE) FROM s) SIT_RUN, (SELECT SUM(HU_COUNT) FROM s) SIT_HU,
               (SELECT SUM(NET_QTY) FROM s) SIT_Q, (SELECT SUM(TRANSFER_VALUE) FROM s) SIT_V,
               (SELECT AVG(GOODS_ISSUE_AGEING) FROM s) SIT_AGE,
               (SELECT SUM(HU_COUNT) FROM p) PRD_HU, (SELECT SUM(TRF_VAL) FROM p) PRD_V,
               (SELECT SUM(PENDING_QTY) FROM {SCM}.V_PICKING_VS_PENDING) PICK_PEND,
               (SELECT SUM("V01 PEND QTY AFTER PUTAWAY") FROM {SCM}.V_GRC_VS_PUTAWAY
                 WHERE "GRC DATE" >= DATEADD(day, -30, CURRENT_DATE)) PUTAWAY_PEND""")
    age = _f(r.get("SIT_AGE"))
    status = "ok" if age is None or age <= 5 else ("watch" if age <= 10 else "alert")
    return {
        "headline": M("Stock in transit to stores", _f(r.get("SIT_V")), "inr"),
        "lines": [M("In-transit HUs", r.get("SIT_HU"), "int", hint=f"{_fmt_q(r.get('SIT_Q'))} pcs"),
                  M("Avg days since goods issue", age, "days"),
                  M("PRD outstanding HUs", r.get("PRD_HU"), "int", hint=_inr_short(r.get("PRD_V"))),
                  M("DC picking pending qty", r.get("PICK_PEND"), "qty"),
                  M("V01 awaiting putaway (30 d)", r.get("PUTAWAY_PEND"), "qty")],
        "status": status,
        "reason": None if status == "ok" else f"In-transit stock is {age:.1f} days old on average",
        "asOf": _iso(r.get("SIT_RUN")),
    }


def _inr_short(v):
    v = _f(v)
    if v is None:
        return None
    return f"₹{v / 1e7:.2f} Cr" if abs(v) >= 1e7 else f"₹{v / 1e5:.1f} L"


def _card_bin():
    r = _row(f"""
        SELECT MAX(PUR_DATE)::DATE D, COUNT(*) BINS, COUNT_IF(CURR_STK > 0) FULL_BINS,
               SUM(CURR_STK) STK, SUM(PICK_PEN) PICK, COUNT(DISTINCT WERKS) DCS
          FROM {BIN_TBL} WHERE PUR_DATE = (SELECT MAX(PUR_DATE) FROM {BIN_TBL})""")
    util = _div(r.get("FULL_BINS"), r.get("BINS"))
    status = "ok" if util is None or util < 0.85 else ("watch" if util < 0.95 else "alert")
    return {
        "headline": M("DC bins in use", util, "pct"),
        "lines": [M("Bins with stock", r.get("FULL_BINS"), "int", hint=f"of {int(r.get('BINS') or 0):,}"),
                  M("Stock in bins", r.get("STK"), "qty"),
                  M("Picking pending", r.get("PICK"), "qty"),
                  M("Warehouses", r.get("DCS"), "int")],
        "status": status,
        "reason": None if status == "ok" else f"{round((util or 0) * 100)}% of DC bins hold stock",
        "asOf": _iso(r.get("D")),
    }


def _card_inventory():
    from . import sf_inv_dash as inv
    d = _row(f"SELECT MAX(AS_OF_DATE) D FROM {inv.LOG_TBL}").get("D")
    if not d:
        return {"headline": M("Store shelf stock", None, "inr"), "lines": [], "status": "watch",
                "reason": "The inventory dashboard has not been built yet - open it once to build it", "asOf": None}
    res = inv.dash_data(inv.DashReq(as_of=_iso(d)))
    t = res.get("total") or {}
    shelf = _f(t.get("SV")) or _f(t.get("SHELF_V"))
    aged = (_f(t.get("DEAD_V")) or 0) + (_f(t.get("SLOW_V")) or 0)
    aged_share = _div(aged, shelf)
    status = "ok" if aged_share is None or aged_share < 0.35 else ("watch" if aged_share < 0.5 else "alert")
    return {
        "headline": M("Total stock (all locations)", _f(t.get("CL_V")), "inr"),
        "lines": [M("DC / hub stock", (_f(t.get("DC_V")) or 0) + (_f(t.get("HUB_V")) or 0), "inr"),
                  M("In transit", _f(t.get("TR_V")), "inr"),
                  M("Slow + dead shelf stock", aged, "inr", hint=f"{round((aged_share or 0) * 100)}% of shelf"),
                  M("Excess over 60 days cover", _f(t.get("EXV")), "inr"),
                  M("Out of stock (store × option)", t.get("OOS_N"), "int"),
                  M("Negative stock", _f(t.get("NEG_V")), "inr")],
        "status": status,
        "reason": None if status == "ok" else f"{round((aged_share or 0) * 100)}% of store shelf stock has not sold in 30+ days",
        "asOf": res.get("asOf"),
    }


def _card_disp():
    from ..api import disp_vs_sale as dvs
    mid = int(_today().strftime("%Y%m"))
    r = _row(f"""
        WITH B AS (SELECT * FROM ({dvs.base_sql('MTD')}) WHERE MONTH_ID = {mid})
        SELECT SUM(BGT_DISP_Q) BGT_DISP_Q, SUM(AUTO_DISP_Q) AUTO_DISP_Q, SUM(MODEL_FIX) MODEL_FIX,
               SUM(AUTO_FIX) AUTO_FIX, SUM(CURR_FIX) CURR_FIX,
               SUM(BGT_SALE_V) BGT_SALE_V, SUM(AUTO_SALE_V) AUTO_SALE_V, MAX(MONTH_YEAR) MY FROM B""")
    sale_gap = _div((_f(r.get("AUTO_SALE_V")) or 0) - (_f(r.get("BGT_SALE_V")) or 0), r.get("BGT_SALE_V"))
    disp_gap = _div((_f(r.get("AUTO_DISP_Q")) or 0) - (_f(r.get("BGT_DISP_Q")) or 0), r.get("BGT_DISP_Q"))
    worst = min([g for g in (sale_gap, disp_gap) if g is not None], default=None)
    status = "ok" if worst is None or worst > -0.05 else ("watch" if worst > -0.15 else "alert")
    return {
        "headline": M("Auto sale vs budget sale", sale_gap, "spct"),
        "lines": [M("Budget sale (month)", (_f(r.get("BGT_SALE_V")) or 0) * 1e5, "inr"),
                  M("Auto sale run-rate", (_f(r.get("AUTO_SALE_V")) or 0) * 1e5, "inr"),
                  M("Auto display vs budget display", disp_gap, "spct"),
                  M("Fixtures: current / model", f"{_fmt_q(r.get('CURR_FIX'))} / {_fmt_q(r.get('MODEL_FIX'))}", "text")],
        "status": status,
        "reason": None if status == "ok" else "The month's display or sale run-rate is below budget",
        "asOf": f"{r.get('MY') or ''} · MTD fixtures",
    }


def _card_plans():
    mid = int(_today().strftime("%Y%m"))
    r = _row(f"""
        SELECT MAX(MONTH_YEAR) MY, COUNT(DISTINCT ST_CD) ST, SUM(SALE_BGT_V) SALE_V, SUM(SALE_BGT_Q) SALE_Q,
               SUM(ST_MODEL_FIX) MODEL_FIX, SUM(AUTO_FIX_MTD) AUTO_FIX, SUM(TRANSFER_QTY) TRF,
               SUM(PURCHASE_QTY) PUR, SUM(DISPLAY) DISP
          FROM {PSL_VIEW} WHERE MONTH_ID = {mid}""")
    try:
        st = _row(f"SELECT STATUS, SYNCED_AT FROM {PSL_STATE} WHERE ID = 1")
    except Exception:                                    # noqa: BLE001 - the state row is optional
        st = {}
    missing = [n for n, k in (("sale", "SALE_V"), ("transfer-in", "TRF"), ("purchase", "PUR"),
                              ("space", "MODEL_FIX")) if not _f(r.get(k))]
    status = "alert" if len(missing) >= 2 else ("watch" if missing or (st.get("STATUS") not in (None, "DONE")) else "ok")
    reason = None
    if missing:
        reason = f"No {', '.join(missing)} plan for {r.get('MY') or 'this month'}"
    elif status == "watch":
        reason = f"Last Plan Store Live sync ended {st.get('STATUS')}"
    return {
        "headline": M("Sale plan this month", _f(r.get("SALE_V")), "inr"),
        "lines": [M("Transfer-in plan qty", r.get("TRF"), "qty"),
                  M("Purchase plan qty", r.get("PUR"), "qty"),
                  M("Fixtures: model / auto (MTD)", f"{_fmt_q(r.get('MODEL_FIX'))} / {_fmt_q(r.get('AUTO_FIX'))}", "text"),
                  M("Stores planned", r.get("ST"), "int")],
        "status": status, "reason": reason,
        "asOf": f"{r.get('MY') or ''}" + (f" · synced {str(st.get('SYNCED_AT'))[:16]}" if st.get("SYNCED_AT") else ""),
    }


def _card_fest():
    t = _today()
    mid = int(t.strftime("%Y%m"))
    nxt = int((t.replace(day=1) + timedelta(days=32)).strftime("%Y%m"))
    rows = _rows(f"""
        SELECT MONTH_ID, MAX(MONTH_YEAR) MY, MAX(FEST_DAYS) FD, SUM(BGT_STR_SALE_V) BGT_V, SUM(FEST_V) FEST_V,
               MAX(LOADED_AT) L
          FROM {FEST_TBL} WHERE MONTH_ID IN ({mid}, {nxt}) GROUP BY 1 ORDER BY 1""")
    cur = next((r for r in rows if int(r["MONTH_ID"]) == mid), {})
    nx = next((r for r in rows if int(r["MONTH_ID"]) == nxt), {})
    return {
        "headline": M(f"Festival share of {cur.get('MY') or 'this month'}'s plan", _div(cur.get("FEST_V"), cur.get("BGT_V")), "pct"),
        "lines": [M("Festival days this month", cur.get("FD"), "int"),
                  M("Festival-day sale plan", _f(cur.get("FEST_V")), "inr"),
                  M(f"Festival days in {nx.get('MY') or 'next month'}", nx.get("FD"), "int"),
                  M("Next month's festival share", _div(nx.get("FEST_V"), nx.get("BGT_V")), "pct")],
        "status": "info" if cur else "watch",
        "reason": None if cur else "No festival split loaded for this month",
        "asOf": _iso(cur.get("L") or nx.get("L")),
    }


def _card_stmj():
    """Reads the ST-MJ Gap page's in-memory build for today if it is there; never starts one (that
    module's own 15-minute auto-builder does, and starting a second from here would double the cost)."""
    from . import sf_stmj_gap as sg
    day = sg._resolve_day(None)
    hit = sg._cache.get(day)
    if not hit:
        return {"headline": M("Store × MJ below 15 days cover", None, "int"), "lines": [], "status": "info",
                "reason": "Today's ST-MJ gap build is still running - it fills in on its own", "asOf": str(day),
                "pending": True}
    rows = hit["rows"]
    n = len(rows)

    def cnt(src, pred):
        c = 0
        for r in rows:
            v = _f(r.get(src))
            if v is not None and pred(v):
                c += 1
        return c
    lt15 = cnt("W_L30D__STR", lambda v: v < 15)
    gt90 = cnt("W_L30D__STR", lambda v: v > 90)
    ach_lo = cnt("H_MTD__MTD_SALE_ACH_VAL_PCT", lambda v: v < 70)
    psf_lo = cnt("Z_L30D__GP_PSF_ACH_PCT", lambda v: v < 70)
    share = lt15 / n if n else None
    status = "ok" if not share or share < 0.1 else ("watch" if share < 0.2 else "alert")
    return {
        "headline": M("Store × MJ below 15 days cover", lt15, "int", hint=f"of {n:,}"),
        "lines": [M("Over 90 days cover", gt90, "int"),
                  M("MTD sale below 70% of plan", ach_lo, "int"),
                  M("GP per sq ft below 70% (L30D)", psf_lo, "int")],
        "status": status,
        "reason": None if status == "ok" else f"{round((share or 0) * 100)}% of store × major-category lines are under 15 days of cover",
        "asOf": hit.get("as_of"),
    }


def _card_grc():
    y = _today() - timedelta(days=1)
    m0 = y.replace(day=1)
    ly_y = y.replace(year=y.year - 1) if not (y.month == 2 and y.day == 29) else y.replace(year=y.year - 1, day=28)
    ly_m0 = m0.replace(year=m0.year - 1)
    r = _row(f"""
        SELECT SUM(IFF(POSTING_DATE_DT BETWEEN '{m0}' AND '{y}', GRC_VALUE, 0)) MTD_V,
               SUM(IFF(POSTING_DATE_DT BETWEEN '{m0}' AND '{y}', GRC_QTY, 0)) MTD_Q,
               SUM(IFF(POSTING_DATE_DT BETWEEN '{ly_m0}' AND '{ly_y}', GRC_VALUE, 0)) LY_V,
               SUM(IFF(POSTING_DATE_DT = '{y}', GRC_VALUE, 0)) TD_V,
               MAX(POSTING_DATE_DT) MX
          FROM {GRC_TBL} WHERE POSTING_DATE_DT >= '{ly_m0}'""")
    g = _div((_f(r.get("MTD_V")) or 0) - (_f(r.get("LY_V")) or 0), r.get("LY_V"))
    return {
        "headline": M("Goods received MTD", _f(r.get("MTD_V")), "inr"),
        "lines": [M("vs same days last year", g, "spct"),
                  M("Received qty MTD", r.get("MTD_Q"), "qty"),
                  M("Received yesterday", _f(r.get("TD_V")), "inr"),
                  M("Last posting date", _iso(r.get("MX")), "date")],
        "status": "info",
        "reason": None,
        "asOf": str(y),
    }


def _card_monitor():
    from . import sf_mis_monitor as mon
    ov = mon.overview(days=60, refresh=0)
    fresh = ov.get("freshestSoundDay") or {}
    y = (_today() - timedelta(days=1)).isoformat()
    lag = [k for k in ("sale", "stock") if (fresh.get(k) or "") < y]
    stale = ov.get("staleRuns") or []
    runs = ov.get("lastRuns") or {}
    failed = [k for k, v in runs.items() if str(v.get("status") or "").upper() in ("FAILED", "ERROR")]
    status = "alert" if lag or failed else ("watch" if stale else "ok")
    reason = None
    if lag:
        reason = f"{' and '.join(lag).capitalize()} not fully loaded for {y}"
    elif failed:
        reason = f"Last {', '.join(failed)} load failed"
    elif stale:
        reason = f"{len(stale)} load run(s) look stuck"
    tally = ov.get("tally") or {}
    return {
        "headline": M("Latest complete sale day", fresh.get("sale"), "date"),
        "lines": [M("Latest complete stock day", fresh.get("stock"), "date"),
                  M("Incomplete sale days (60 d)", _bad_days(tally.get("sale")), "int"),
                  M("Incomplete stock days (60 d)", _bad_days(tally.get("stock")), "int"),
                  M("Stuck load runs", len(stale), "int")],
        "status": status, "reason": reason,
        "asOf": ov.get("todayIst"),
    }


def _bad_days(t):
    """Days that could have loaded and are missing or partial (the monitor's own 'actionable')."""
    return t.get("actionable") if isinstance(t, dict) else None


def _card_masters():
    r = _row(f"""
        SELECT (SELECT COUNT(DISTINCT TRIM(ST_CD)) FROM {STORE_TBL}) STORES,
               (SELECT MAX(UPDATED_AT) FROM {STORE_TBL}) ST_UPD,
               (SELECT COUNT(*) FROM {PROD_VIEW}) ARTICLES""")
    return {
        "headline": M("Stores in the MIS store master", r.get("STORES"), "int"),
        "lines": [M("Store master last changed", _iso(r.get("ST_UPD")), "date"),
                  M("Articles in the product master", r.get("ARTICLES"), "int")],
        "status": "info", "reason": None, "asOf": None,
    }


# key, title, module group (menu folder), page, permission, builder
CARDS = [
    # The Allocation folder left the menu on 08-Dec-2026 (user's request), so its two cards are off
    # too; _card_alloc / _card_alloc_gap are tested and come back by restoring these two lines:
    # ("alloc", "Allocation run", "Allocation", "/sf-alloc-report", "sfwg_mis_alloc:view", _card_alloc),
    # ("alloc_gap", "Allocation gaps", "Allocation", "/sf-alloc-gap", "sfwg_mis_alloc_gap:view", _card_alloc_gap),
    ("stmj", "ST-MJ gaps", "Report Builders", "/sf-stmj-gap", "sfwg_mis_stmj_gap:view", _card_stmj),
    ("inventory", "Inventory health", "Inventory", "/sf-mis-inv-dashboard", "sfwg_mis_inv_dash:view", _card_inventory),
    ("disp", "Display vs sale", "Sale & Stock", "/sf-mis-disp-vs-sale", "sfwg_mis_disp_sale:view", _card_disp),
    ("plans", "Live plans", "Plans", "/aks/plan-store-live", "aks_plan_store_live:view", _card_plans),
    ("fest", "Festival split", "Plans", "/mis/fest-split", "sfwg_mis_fest_split:view", _card_fest),
    ("tna", "Production (TNA)", "Purchase & Supply", "/sf-mis-tna", "sfwg_mis_tna:view", _card_tna),
    ("grc", "Receipts (GRC)", "Sale & Stock", "/sf-mis-majcat-month", "sfwg_mis_majcat_month:view", _card_grc),
    ("scm", "Supply chain", "Purchase & Supply", "/sf-mis-scm", "sfwg_mis_scm:view", _card_scm),
    ("bin", "DC bins", "Sale & Stock", "/sf-bin-report", "sfwg_mis_bin:view", _card_bin),
    ("monitor", "Data health", "Masters & Admin", "/sf-mis-monitor", "sfwg_mis_monitor:view", _card_monitor),
    ("masters", "Masters", "Masters & Admin", "/sf-mis-store-master", "sfwg_mis_store_master:view", _card_masters),
]
CARD_META = {k: {"key": k, "title": t, "group": g, "to": to, "perm": p} for k, t, g, to, p, _fn in CARDS}

_lock = threading.Lock()
_state = {"cards": {}, "started": None, "finished": None, "running": False}


def _run_one(key, fn):
    t0 = time.time()
    try:
        out = fn()
        out["ms"] = int((time.time() - t0) * 1000)
        out["at"] = datetime.now(IST).isoformat(timespec="seconds")
        out["ok"] = True
    except Exception as e:                               # noqa: BLE001 - shown on the card, not raised
        detail = getattr(e, "detail", None) or str(e)
        logger.warning("[sf-ceo/ops] card %s failed: %s", key, detail)
        out = {"ok": False, "error": str(detail).splitlines()[0][:240], "status": "watch",
               "ms": int((time.time() - t0) * 1000), "at": datetime.now(IST).isoformat(timespec="seconds")}
    with _lock:
        _state["cards"][key] = out


def _build_all():
    try:
        with ThreadPoolExecutor(max_workers=4, thread_name_prefix="cc-ops") as ex:
            for key, _t, _g, _to, _p, fn in CARDS:
                ex.submit(_run_one, key, fn)
    finally:
        with _lock:
            _state["running"] = False
            _state["finished"] = time.time()


def _kick(force=False):
    with _lock:
        if _state["running"]:
            return
        fresh = _state["finished"] and time.time() - _state["finished"] < CACHE_TTL_S
        pending = any((c or {}).get("pending") for c in _state["cards"].values())
        # A card still waiting on another module's build (ST-MJ) is retried after 2 min, not 30.
        if fresh and not force and not (pending and time.time() - _state["finished"] > 120):
            return
        _state["running"] = True
        _state["started"] = time.time()
        if force:
            _state["cards"] = {}
    threading.Thread(target=_build_all, daemon=True, name="cc-ops-build").start()


@router.get("/ops")
def ops(refresh: int = 0):
    _kick(force=bool(refresh))
    with _lock:
        cards = []
        for key, *_rest in CARDS:
            c = _state["cards"].get(key)
            cards.append({**CARD_META[key], **(c or {"loading": True})})
        return {
            "building": _state["running"],
            "builtAt": (datetime.fromtimestamp(_state["finished"], IST).isoformat(timespec="seconds")
                        if _state["finished"] else None),
            "cards": cards,
        }
