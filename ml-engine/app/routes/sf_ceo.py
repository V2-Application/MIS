"""
Snowflake MIS — CEO COMMAND CENTER (mounted at /sf-ceo). Read-only, except /rebuild.

WHAT THIS IS
────────────
The leadership surface over the whole MIS module: one screen, D-1 numbers, read the way a retail
CEO reads them (growth, LFL, margin, productivity, stock health, supply). Plan and sign-off:
docs/CEO_COMMAND_CENTER_PLAN.md. Nothing in the existing MIS is changed - this module only reads
the snapshot that db-scripts/529_sf_mis_ceo_command_center.sql builds every morning:

    BRONZE.MIS_CEO_KPI     AS_OF x WIN x COHORT x geography node x merch node, 32 measures
    BRONZE.MIS_CEO_TREND   35-day and 13-month series (sparklines)
    BRONZE.MIS_CEO_PO      open PO book at company / SEG / DIV
    BRONZE.MIS_CEO_BUILD_LOG

so every screen call is a handful of indexed-by-cluster reads, never a scan of the day-wise facts.
The one exception is /tieout, which re-derives the headline numbers from the raw facts on purpose.

WHY SOME TILES BEND THE COMPARE THE USER PICKED
──────────────────────────────────────────────
  LFL growth   is always against LAST YEAR (LYSP, or LY when LY is picked) - "like-for-like vs last
               week" is not a thing anyone means.
  GM % / Disc  have no plan, so "vs Plan" falls back to LYSP and says so.
  Sale PSF     against LY / LYSP is computed on the LFL stores only: the area is TODAY's carpet,
               and dividing last year's 273-store sale by this year's 432-store area would report a
               productivity collapse that is really just new stores.
  Stock cover  is always against last week (D-8): the daily stock table keeps ~70 days, so there is
               no last-year stock to compare with (MONTH_WISE_ST_VAR_STOCK holds month SUMS of
               daily stock, not a closing stock, and cannot stand in for one).
  Open PO      is company-wide: 98% of the pending book sits at the DCs, not at the stores a
               geography filter selects.

KEYS. REG repeats across zones, so a region is addressed as "ZONE|REG" and an area as
"ZONE|REG|AREA". STATE is its own axis (a region spans up to 13 states).

CLOCK. "Yesterday" is an IST day, computed in Python - this account's CURRENT_DATE is Los Angeles.
"""
import hashlib
import logging
import os
import re
import threading
import time
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal

from fastapi import APIRouter, Body, HTTPException, Query

from ..worker.auto_gandola_sf import get_sf_connection, get_sf_read_connection

logger = logging.getLogger(__name__)
router = APIRouter()

KPI_TBL = "V2RETAIL.BRONZE.MIS_CEO_KPI"
TREND_TBL = "V2RETAIL.BRONZE.MIS_CEO_TREND"
PO_TBL = "V2RETAIL.BRONZE.MIS_CEO_PO"
LOG_TBL = "V2RETAIL.BRONZE.MIS_CEO_BUILD_LOG"
RUN_TBL = "V2RETAIL.BRONZE.MIS_LOAD_RUN"
PO_SRC_TBL = "V2RETAIL.GOLD.VW_PO_PENDING_DAILY_SNAP"  # 2026-11-05: was BRONZE.ST_VAR_PO
PLAN_TBL = "V2RETAIL.AKS_GOLD.GLD_MONTH_PLAN_DAY_WISE"
PLAN_LOG_TBL = "V2RETAIL.AKS_OPS.MONTH_PLAN_SAVE_LOG"
STORE_TBL = "V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER"
SALE_TBL = "V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE"
STOCK_TBL = "V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK"
BUILD_PROC = "V2RETAIL.BRONZE.SP_MIS_CEO_BUILD"

IST = timezone(timedelta(hours=5, minutes=30))
WINDOWS = ["TD", "MTD", "QTR", "YTD", "L7D", "L30D"]
CMPS = {
    "LYSP": ("LYSP_", "vs LYSP (festival-aligned)"),
    "LY": ("LY_", "vs LY same date"),
    "LW": ("LW_", "vs last week"),
    "LM": ("LM_", "vs last month"),
    "PLAN": (None, "vs Plan"),
}
COHORTS = ["ALL", "LFL", "NEW"]
DAYS_PER_MONTH = 30.4375
# A child below this share of its parent's compare base is too small to "drive" anything; ranking
# it would put a 3-store area at the top of every list on percentage noise.
MIN_CHILD_SHARE = 0.005
# A RATIO (GM bps, discount bps, cover days, PSF) is far noisier on a small base than a rupee delta,
# so ratio drivers need a real share: measured 30-Oct, a 0.6%-share store "led" Bihar GM at -1,429 bps.
MIN_RATIO_SHARE = 0.02
_KEY_RE = re.compile(r"^[A-Za-z0-9 _&|.\-/()]{1,80}$")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _env_int(name, default):
    try:
        return int(str(os.getenv(name, "")).strip() or default)
    except ValueError:
        return default


# ══════════════════════════════════════════════════════════════════════════════
# cache — a built AS_OF never changes until a rebuild, which clears it
# ══════════════════════════════════════════════════════════════════════════════
_CACHE = {}
_CACHE_LOCK = threading.Lock()


def _cached(key, ttl, fn):
    now = time.time()
    with _CACHE_LOCK:
        hit = _CACHE.get(key)
        if hit and now - hit[0] < ttl:
            return hit[1]
    val = fn()
    with _CACHE_LOCK:
        _CACHE[key] = (time.time(), val)
    return val


def _cache_clear():
    with _CACHE_LOCK:
        _CACHE.clear()


def _ttl_snapshot():
    return _env_int("SF_CEO_CACHE_SEC", 6 * 3600)


def _ttl_pulse():
    return _env_int("SF_CEO_PULSE_CACHE_SEC", 300)


# ══════════════════════════════════════════════════════════════════════════════
# small helpers
# ══════════════════════════════════════════════════════════════════════════════
def _conn(read=True):
    try:
        return get_sf_read_connection() if read else get_sf_connection()
    except Exception as e:                                    # noqa: BLE001
        logger.warning("[ceo] Snowflake connection failed: %s", e)
        raise HTTPException(503, f"Could not connect to Snowflake: {e}")


def _expand_in(sql, params):
    """`IN (%(k)s)` with a tuple/list value -> `IN (%(k__0)s, %(k__1)s, ...)`. Newer Snowflake connectors
    refuse to bind a tuple (255001 "Binding data in type (tuple) is not supported", 02-Nov-2026), which
    broke /kpis, /rows and the Ask assistant. Scalars pass through untouched."""
    if not params:
        return sql, {}
    out = {}
    for k, v in params.items():
        if isinstance(v, (tuple, list, set, frozenset)):
            vals = list(v) or [None]   # IN (NULL) matches nothing - same as an empty list
            names = [f"{k}__{i}" for i in range(len(vals))]
            sql = sql.replace(f"%({k})s", ", ".join(f"%({n})s" for n in names))
            out.update(zip(names, vals))
        else:
            out[k] = v
    return sql, out


def _rows(cur, sql, params=None):
    sql, params = _expand_in(sql, params)
    cur.execute(sql, params)
    cols = [c[0] for c in cur.description]
    return [dict(zip(cols, (_num(v) for v in r))) for r in cur.fetchall()]


def _num(v):
    return float(v) if isinstance(v, Decimal) else v


def _iso(v):
    if v is None:
        return None
    if isinstance(v, datetime):
        return v.isoformat()
    if isinstance(v, date):
        return v.isoformat()
    return str(v)


def _f(v):
    return float(v or 0)


def _div(a, b):
    a, b = _f(a), _f(b)
    return a / b if b else None


def _growth(a, b):
    a, b = _f(a), _f(b)
    return (a - b) / b if b > 0 else None


def _yesterday_ist():
    return (datetime.now(IST).date() - timedelta(days=1))


def _check_key(v, what):
    if v is None or v == "":
        return None
    v = str(v).strip()
    if not _KEY_RE.match(v):
        raise HTTPException(400, f"{what} has characters this page does not accept")
    return v


def _check_date(v):
    if not v:
        return None
    v = str(v).strip()
    if not _DATE_RE.match(v):
        raise HTTPException(400, "asof must be a date in YYYY-MM-DD form")
    return v


def _check_choice(v, allowed, what):
    v = (v or "").strip().upper()
    if v not in allowed:
        raise HTTPException(400, f"{what} must be one of {', '.join(allowed)}")
    return v


# ══════════════════════════════════════════════════════════════════════════════
# which node of the snapshot a filter set means
# ══════════════════════════════════════════════════════════════════════════════
def _geo(zone=None, reg=None, state=None, area=None, store=None):
    """(level, key) - the DEEPEST geography given. Keys: ZONE, ZONE|REG, ZONE|REG|AREA, STATE, ST_CD.
    State is its own axis (a region spans many states); the page never sends region + state."""
    if store:
        return ("STORE", store)
    if area:
        return ("AREA", area)
    if reg:
        return ("REG", reg)
    if state:
        return ("STATE", state)
    if zone:
        return ("ZONE", zone)
    return ("COMPANY", "ALL")


def _merch(seg=None, div=None, sub=None, mj=None):
    """(level, key) - the deepest merch node. Keys are PATHS: SEG, SEG|DIV, SEG|DIV|SUB_DIV, ...|MAJ_CAT."""
    if mj:
        return ("MAJ_CAT", mj)
    if sub:
        return ("SUB_DIV", sub)
    if div:
        return ("DIV", div)
    if seg:
        return ("SEG", seg)
    return ("ALL", "ALL")


# The snapshot NA-fills blanks before grouping, so membership must be computed the same way.
def _sm(col):
    return f"COALESCE(NULLIF(TRIM({col}), ''), 'NA')"


_STORES_OF = {
    "AREA": f"{_sm('ZONE')} || '|' || {_sm('REG')} || '|' || {_sm('AREA')}",
    "REG": f"{_sm('ZONE')} || '|' || {_sm('REG')}",
    "STATE": _sm("STATE"),
    "ZONE": _sm("ZONE"),
}
GEO_CHILD = {"COMPANY": "ZONE", "ZONE": "REG", "REG": "AREA", "AREA": "STORE", "STATE": "STORE"}
MERCH_CHILD = {"ALL": "SEG", "SEG": "DIV", "DIV": "SUB_DIV", "SUB_DIV": "MAJ_CAT"}
# The snapshot carries store x merch only at SEG and DIV (the store x category cross is 100x larger).
STORE_MERCH = {"ALL", "SEG", "DIV"}


def _available(geo, merch):
    if geo[0] == "STORE" and merch[0] not in STORE_MERCH:
        return "A single store is split by segment and division only - pick a division or above."
    return None


def _store_members(level, key, pname="ck"):
    """SQL + params selecting the stores of a geography node, matched on WHOLE keys (a LIKE 'EAST|R1%'
    would also take R10..R16)."""
    return (f"GEO_KEY IN (SELECT TRIM(ST_CD) FROM {STORE_TBL} WHERE {_STORES_OF[level]} = %({pname})s)",
            {pname: key})


def _geo_children(geo, merch):
    """(child level, SQL on GEO_*, params) one geography level down, or (None, reason)."""
    lvl, key = geo
    child = GEO_CHILD.get(lvl)
    if not child:
        return (None, "A store is the last geography level.", {})
    if child == "STORE" and merch[0] not in STORE_MERCH:
        return (None, "Stores can be listed by segment or division only - go up to a division to see stores.", {})
    if child == "ZONE":
        return ("ZONE", "GEO_LEVEL = 'ZONE'", {})
    if child in ("REG", "AREA"):
        return (child, f"GEO_LEVEL = '{child}' AND STARTSWITH(GEO_KEY, %(gp)s)", {"gp": key + "|"})
    sql, p = _store_members(lvl, key, "gp")
    return ("STORE", "GEO_LEVEL = 'STORE' AND " + sql, p)


def _merch_children(geo, merch):
    lvl, key = merch
    child = MERCH_CHILD.get(lvl)
    if not child:
        return (None, "A category is the last merchandise level.", {})
    if geo[0] == "STORE" and child not in STORE_MERCH:
        return (None, "A single store is split by segment and division only.", {})
    if child == "SEG":
        return ("SEG", "MERCH_LEVEL = 'SEG'", {})
    return (child, f"MERCH_LEVEL = '{child}' AND STARTSWITH(MERCH_KEY, %(mp)s)", {"mp": key + "|"})


def _child_filter(geo, merch=("ALL", "ALL")):
    """Back-compat shape for the P1 tiles: (level, 'AND ...' SQL, params) of the geography children."""
    lvl, sql, p = _geo_children(geo, merch)
    if not lvl:
        return ("NONE", "AND 1 = 0", {})
    return (lvl, "AND " + sql.split(" AND ", 1)[1] if " AND " in sql else "", p)


def _rank_filter(geo):
    """What the Yesterday strip ranks: regions for the company / a zone, the stores of anything below."""
    lvl, key = geo
    if lvl == "COMPANY":
        return ("REG", "", {})
    if lvl == "ZONE":
        return ("REG", "AND STARTSWITH(GEO_KEY, %(ck)s)", {"ck": key + "|"})
    if lvl == "STORE":
        return ("NONE", "AND 1 = 0", {})
    sql, p = _store_members(lvl, key)
    return ("STORE", "AND " + sql, p)


# ══════════════════════════════════════════════════════════════════════════════
# reads
# ══════════════════════════════════════════════════════════════════════════════
def _latest_asof(cur):
    r = _rows(cur, f"""SELECT MAX(l.AS_OF) A FROM {LOG_TBL} l
                        WHERE l.STATUS = 'SUCCESS'
                          AND EXISTS (SELECT 1 FROM {KPI_TBL} k WHERE k.AS_OF = l.AS_OF)""")
    return _iso(r[0]["A"]) if r and r[0]["A"] else None


def _with_cur(fn, read=True):
    conn = _conn(read)
    try:
        return fn(conn.cursor())
    finally:
        conn.close()


def _resolve_asof(asof):
    """The requested day, or the newest built one. Resolved from the cache before any connection is
    opened, so a cached screen costs no Snowflake login at all."""
    asof = _check_date(asof)
    if asof:
        return asof
    latest = _cached(("latest",), _ttl_pulse(), lambda: _with_cur(_latest_asof))
    if not latest:
        raise HTTPException(404, "No CEO snapshot has been built yet - run Rebuild, or wait for the "
                                 "06:00 IST build.")
    return latest


def _kpi(cur, asof, win, cohorts, geo, merch, child=None):
    """Rows of MIS_CEO_KPI for one node (or its children when `child` is given)."""
    params = {"asof": asof, "win": win, "cohorts": tuple(cohorts),
              "ml": merch[0], "mk": merch[1]}
    if child:
        lvl, extra, cp = child
        params.update(cp)
        params["gl"] = lvl
        where = f"GEO_LEVEL = %(gl)s {extra}"
    else:
        params.update({"gl": geo[0], "gk": geo[1]})
        where = "GEO_LEVEL = %(gl)s AND GEO_KEY = %(gk)s"
    return _rows(cur, f"""SELECT * FROM {KPI_TBL}
                           WHERE AS_OF = %(asof)s AND WIN = %(win)s AND COHORT IN (%(cohorts)s)
                             AND MERCH_LEVEL = %(ml)s AND MERCH_KEY = %(mk)s AND {where}""", params)


def _trend_node(geo, merch):
    """The trend table holds geography-only and merch-only nodes. Both filtered = no sparkline."""
    if geo[0] != "COMPANY" and merch[0] != "ALL":
        return None
    return geo, merch


def _trend(cur, asof, grain, geo, merch):
    node = _trend_node(geo, merch)
    if not node:
        return []
    (gl, gk), (ml, mk) = node
    return _rows(cur, f"""SELECT * FROM {TREND_TBL}
                           WHERE AS_OF = %(asof)s AND GRAIN = %(g)s AND GEO_LEVEL = %(gl)s
                             AND GEO_KEY = %(gk)s AND MERCH_LEVEL = %(ml)s AND MERCH_KEY = %(mk)s
                           ORDER BY PERIOD""",
                 {"asof": asof, "g": grain, "gl": gl, "gk": gk, "ml": ml, "mk": mk})


def _plan_span(cur, asof):
    def _load():
        r = _rows(cur, f"""SELECT l.PLAN_SESSION S, MIN(p.CAL_DATE) A, MAX(p.CAL_DATE) B, MAX(s.SAVED_AT) SAVED
                             FROM (SELECT PLAN_SESSION FROM {LOG_TBL}
                                    WHERE AS_OF = %(asof)s AND STATUS = 'SUCCESS'
                                    ORDER BY FINISHED_AT DESC LIMIT 1) l
                             LEFT JOIN {PLAN_TBL} p ON p.SESSION_ID = l.PLAN_SESSION
                             LEFT JOIN {PLAN_LOG_TBL} s ON s.SESSION_ID = l.PLAN_SESSION
                            GROUP BY 1""", {"asof": asof})
        if not r:
            return {"session": None, "from": None, "to": None, "savedAt": None}
        return {"session": r[0]["S"], "from": _iso(r[0]["A"]), "to": _iso(r[0]["B"]),
                "savedAt": _iso(r[0]["SAVED"])}
    return _cached(("plan_span", asof), _ttl_snapshot(), _load)


# ══════════════════════════════════════════════════════════════════════════════
# tile maths
# ══════════════════════════════════════════════════════════════════════════════
def _gm_pct(r, pre=""):
    return _div(r.get(pre + "GM_V"), r.get(pre + "SALE_V"))


def _disc_pct(r, pre=""):
    gross = _f(r.get(pre + "SALE_V")) + _f(r.get(pre + "DISC_V"))
    return _div(r.get(pre + "DISC_V"), gross)


def _cover(stk_q, l30_q):
    d = _f(l30_q) / 30.0
    return _f(stk_q) / d if d > 0 else None


def _psf(sale_v, area, days):
    area, days = _f(area), _f(days)
    if area <= 0 or days <= 0:
        return None
    return _f(sale_v) / area / (days / DAYS_PER_MONTH)


def _pick(rows, cohort):
    for r in rows:
        if r["COHORT"] == cohort:
            return r
    return None


def _label(r):
    return r.get("GEO_LABEL") or r.get("GEO_KEY")


def _drivers_sale(children, pre, base_total):
    """Children ranked by their rupee contribution to the change. Returns the biggest drag and lift."""
    out = []
    for c in children:
        cmp_v = _f(c.get(pre + "SALE_V")) if pre else _f(c.get("PLAN_V"))
        if base_total and cmp_v < MIN_CHILD_SHARE * base_total and _f(c.get("SALE_V")) < MIN_CHILD_SHARE * base_total:
            continue
        out.append({"key": c["GEO_KEY"], "label": _label(c), "deltaV": _f(c.get("SALE_V")) - cmp_v,
                    "growth": _growth(c.get("SALE_V"), cmp_v)})
    out.sort(key=lambda d: d["deltaV"])
    return {"drag": out[0] if out and out[0]["deltaV"] < 0 else None,
            "lift": out[-1] if out and out[-1]["deltaV"] > 0 else None}


def _extreme(children, fn, lowest, base_total=None, weight_col="SALE_V"):
    best = None
    for c in children:
        if base_total and _f(c.get(weight_col)) < MIN_RATIO_SHARE * base_total:
            continue
        v = fn(c)
        if v is None:
            continue
        if best is None or (v < best[1] if lowest else v > best[1]):
            best = (c, v)
    if not best:
        return None
    return {"key": best[0]["GEO_KEY"], "label": _label(best[0]), "value": best[1]}


def _spark(trend, fn):
    pts = []
    for t in trend:
        v = fn(t)
        pts.append({"p": _iso(t["PERIOD"]), "v": v})
    return pts if any(p["v"] is not None for p in pts) else []


def _tiles(asof, win, cmp_, cohort, geo, merch, rows, kids, kids_lfl, area_rows, trend_m, trend_d,
           po_rows, po_prev, plan_span):
    sel = _pick(rows, cohort) or {}
    allr = _pick(rows, "ALL") or {}
    lfl = _pick(rows, "LFL") or {}
    pre, cmp_label = CMPS[cmp_]
    plan_ok = bool(sel.get("PLAN_OK"))
    tiles = []

    # 1 ── Net Sale ───────────────────────────────────────────────────────────
    new_vs_ly = cohort == "NEW" and cmp_ in ("LY", "LYSP")
    if new_vs_ly:
        # New stores have (almost) no last year: a +46,888% "growth" is arithmetic, not news.
        c_v, delta = sel.get(pre + "SALE_V"), None
    elif pre:
        c_v = sel.get(pre + "SALE_V")
        delta = _growth(sel.get("SALE_V"), c_v)
    else:
        c_v = sel.get("PLAN_V") if plan_ok else None
        delta = (_div(sel.get("SALE_V"), c_v) - 1) if c_v else None
    base_total = _f(c_v) if c_v else _f(sel.get("SALE_V"))
    tiles.append({
        "key": "net_sale", "label": "Net Sale", "unit": "inr", "dir": "up",
        "value": _f(sel.get("SALE_V")), "cmpValue": c_v, "cmpLabel": cmp_label,
        "delta": delta, "deltaUnit": "pct", "good": None if delta is None else delta >= 0,
        "sub": {"stores": sel.get("N_TRADING"), "qty": _f(sel.get("SALE_Q"))},
        "na": ("New stores have no comparable last year - compare them vs Plan, LW or LM" if new_vs_ly
               else None if (pre or plan_ok) else _plan_na(plan_span)),
        "spark": _spark(trend_m, lambda t: _f(t["SALE_V"])), "sparkLabel": "Net sale, last 13 months",
        "driver": _drivers_sale(kids, pre, base_total) if (pre or plan_ok) and not new_vs_ly else None,
    })

    # 2 ── LFL growth (always vs last year) ────────────────────────────────────
    lpre = "LY_" if cmp_ == "LY" else "LYSP_"
    lfl_g = _growth(lfl.get("SALE_V"), lfl.get(lpre + "SALE_V"))
    head_g = _growth(allr.get("SALE_V"), allr.get(lpre + "SALE_V"))
    lfl_kids_total = sum(_f(k.get(lpre + "SALE_V")) for k in kids_lfl)
    tiles.append({
        "key": "lfl_growth", "label": "LFL Growth", "unit": "pct", "dir": "up",
        "value": lfl_g, "cmpValue": head_g, "cmpLabel": "LYSP (festival-aligned)" if lpre == "LYSP_" else "LY same date",
        "delta": None, "deltaUnit": None, "good": None if lfl_g is None else lfl_g >= 0,
        "sub": {"lflStores": lfl.get("N_TRADING"), "headline": head_g, "lflSale": _f(lfl.get("SALE_V")),
                "newShare": _div(_f(allr.get("SALE_V")) - _f(lfl.get("SALE_V")), allr.get("SALE_V"))},
        "na": None if lfl_g is not None else "No like-for-like stores in this selection",
        "spark": [], "sparkLabel": None,
        "driver": _drivers_sale(kids_lfl, lpre, lfl_kids_total),
    })

    # 3 ── Sale vs Plan ────────────────────────────────────────────────────────
    ach = _div(sel.get("SALE_V"), sel.get("PLAN_V")) if plan_ok else None
    tiles.append({
        "key": "plan_ach", "label": "Sale vs Plan", "unit": "pct", "dir": "up",
        "value": ach, "cmpValue": _f(sel.get("PLAN_V")) if plan_ok else None, "cmpLabel": "Plan",
        "delta": None if ach is None else ach - 1, "deltaUnit": "pp", "good": None if ach is None else ach >= 1,
        "sub": {"gap": (_f(sel.get("SALE_V")) - _f(sel.get("PLAN_V"))) if plan_ok else None},
        "na": None if plan_ok else _plan_na(plan_span),
        "spark": _spark(trend_m, lambda t: _div(t["SALE_V"], t["PLAN_V"])), "sparkLabel": "Monthly achievement",
        "driver": _extreme(kids, lambda c: _div(c.get("SALE_V"), c.get("PLAN_V")) if c.get("PLAN_OK") else None,
                           True, base_total, "PLAN_V") if plan_ok else None,
    })

    # 4 ── GM % (no plan GM: Plan falls back to LYSP) ──────────────────────────
    gpre = pre or "LYSP_"
    gm, gm_c = _gm_pct(sel), _gm_pct(sel, gpre)
    gm_d = (gm - gm_c) * 10000 if gm is not None and gm_c is not None and not new_vs_ly else None
    tiles.append({
        "key": "gm_pct", "label": "GM %", "unit": "pct", "dir": "up",
        "value": gm, "cmpValue": gm_c, "cmpLabel": cmp_label if pre else "vs LYSP (no plan GM)",
        "delta": gm_d, "deltaUnit": "bps", "good": None if gm_d is None else gm_d >= 0,
        "sub": {"gmV": _f(sel.get("GM_V"))},
        "na": None, "cmpNote": "New stores: no comparable last year" if new_vs_ly else None,
        "spark": _spark(trend_m, lambda t: _gm_pct(t)), "sparkLabel": "GM %, last 13 months",
        "driver": _extreme(kids, lambda c: (_gm_pct(c) - _gm_pct(c, gpre)) * 10000
                           if _gm_pct(c) is not None and _gm_pct(c, gpre) is not None else None,
                           True, _f(sel.get("SALE_V"))),
    })

    # 5 ── Discount % ──────────────────────────────────────────────────────────
    ds, ds_c = _disc_pct(sel), _disc_pct(sel, gpre)
    ds_d = (ds - ds_c) * 10000 if ds is not None and ds_c is not None and not new_vs_ly else None
    tiles.append({
        "key": "disc_pct", "label": "Discount %", "unit": "pct", "dir": "down",
        "value": ds, "cmpValue": ds_c, "cmpLabel": cmp_label if pre else "vs LYSP (no plan discount)",
        "delta": ds_d, "deltaUnit": "bps", "good": None if ds_d is None else ds_d <= 0,
        "sub": {"discV": _f(sel.get("DISC_V"))},
        "na": None, "cmpNote": "New stores: no comparable last year" if new_vs_ly else None,
        "spark": _spark(trend_m, lambda t: _disc_pct(t)), "sparkLabel": "Discount %, last 13 months",
        "driver": _extreme(kids, lambda c: (_disc_pct(c) - _disc_pct(c, gpre)) * 10000
                           if _disc_pct(c) is not None and _disc_pct(c, gpre) is not None else None,
                           False, _f(sel.get("SALE_V"))),
    })

    # 6 ── Sale per sq ft per month ────────────────────────────────────────────
    area_sel = _pick(area_rows, cohort) or {}
    area_lfl = _pick(area_rows, "LFL") or {}
    days = sel.get("DAYS")
    psf = _psf(sel.get("SALE_V"), area_sel.get("AREA_SQFT"), days)
    psf_basis, psf_c, lfl_now = None, None, None
    if cmp_ in ("LW", "LM"):
        psf_c = _psf(sel.get(pre + "SALE_V"), area_sel.get("AREA_SQFT"), days)
        psf_d = _growth(psf, psf_c) if psf_c else None
    elif cmp_ == "PLAN":
        psf_c = _psf(sel.get("PLAN_V"), area_sel.get("AREA_SQFT"), days) if plan_ok else None
        psf_d = (_div(psf, psf_c) - 1) if psf and psf_c else None
    else:
        psf_basis = "LFL"
        lfl_now = _psf(lfl.get("SALE_V"), area_lfl.get("AREA_SQFT"), days)
        psf_c = _psf(lfl.get(pre + "SALE_V"), area_lfl.get("AREA_SQFT"), days)
        psf_d = _growth(lfl_now, psf_c) if psf_c else None
    tiles.append({
        "key": "psf", "label": "Sale / sq ft / month", "unit": "inr_small", "dir": "up",
        "value": psf, "cmpValue": psf_c,
        "cmpLabel": cmp_label + (" · LFL stores, same area" if psf_basis else ""),
        "delta": psf_d, "deltaUnit": "pct", "good": None if psf_d is None else psf_d >= 0,
        # On the LFL basis the compare is LFL-last-year, so the like-for-like "now" travels with it:
        # the page must show LFL now vs LFL then, never the all-store value against an LFL compare.
        "sub": {"areaSqft": _f(area_sel.get("AREA_SQFT")), "fixtures": _f(area_sel.get("FIXTURES")),
                "perFixture": _div(sel.get("SALE_V"), area_sel.get("FIXTURES")),
                "basis": psf_basis, "basisValue": lfl_now},
        "na": None if psf is not None else "No carpet area for the trading stores in this selection",
        "spark": _spark(trend_m, lambda t: _psf(t["SALE_V"], t["AREA_SQFT"], t["DAYS"])),
        "sparkLabel": "Sale / sq ft / month, last 13 months",
        "driver": _extreme(kids, lambda c: _psf(c.get("SALE_V"), c.get("AREA_SQFT"), c.get("DAYS")),
                           True, _f(sel.get("SALE_V"))) if merch[0] == "ALL" else None,
    })

    # 7 ── Stock cover days (quantity; always vs last week) ─────────────────────
    cov = _cover(sel.get("STK_Q"), sel.get("L30_SALE_Q"))
    cov_c = _cover(sel.get("STK_LW_Q"), sel.get("L30LW_SALE_Q"))
    cov_d = (cov - cov_c) if cov is not None and cov_c is not None else None
    tiles.append({
        "key": "cover", "label": "Stock Cover", "unit": "days", "dir": "down",
        "value": cov, "cmpValue": cov_c, "cmpLabel": "vs last week (D-8)",
        "delta": cov_d, "deltaUnit": "days", "good": None if cov_d is None else cov_d <= 0,
        "sub": {"stkV": _f(sel.get("STK_V")), "stkQ": _f(sel.get("STK_Q")),
                "stkMoV": _f(sel.get("STK_MO_V")), "sellThru": _div(sel.get("SALE_Q"),
                                                                     _f(sel.get("SALE_Q")) + _f(sel.get("STK_Q")))},
        "na": None if cov is not None else "No stock or no sale in the last 30 days for this selection",
        "spark": _spark(trend_d, lambda t: _f(t["STK_V"]) or None), "sparkLabel": "Store stock value, 35 days",
        "driver": _extreme(kids, lambda c: _cover(c.get("STK_Q"), c.get("L30_SALE_Q")), False,
                           _f(sel.get("STK_V")), "STK_V"),
    })

    # 8 ── Open PO (company-wide by construction) ─────────────────────────────
    po = po_rows[0] if po_rows else {}
    prev = po_prev[0] if po_prev else {}
    po_d = _growth(po.get("OPEN_PO_V"), prev.get("OPEN_PO_V")) if prev else None
    tiles.append({
        "key": "open_po", "label": "Open PO", "unit": "inr", "dir": None,
        "value": _f(po.get("OPEN_PO_V")) if po else None, "cmpValue": prev.get("OPEN_PO_V"),
        "cmpLabel": f"vs {_iso(prev.get('AS_OF'))}" if prev else "first snapshot - no compare yet",
        "delta": po_d, "deltaUnit": "pct", "good": None,
        "sub": {"overdueV": _f(po.get("OVERDUE_V")), "overdueShare": _div(po.get("OVERDUE_V"), po.get("OPEN_PO_V")),
                "dcShare": _div(po.get("DC_PO_V"), po.get("OPEN_PO_V")), "dueCmV": _f(po.get("DUE_CM_V")),
                "dueNmV": _f(po.get("DUE_NM_V")), "nPo": po.get("N_PO"), "loadedAt": _iso(po.get("PO_LOADED_AT")),
                "companyWide": geo[0] != "COMPANY"},
        "na": None if po else "No open PO for this selection",
        "spark": [], "sparkLabel": None, "driver": None,
    })
    return tiles


def _plan_na(span):
    if not span or not span.get("session"):
        return "No accepted plan session"
    return f"Plan covers {span.get('from')} to {span.get('to')} only"


# ══════════════════════════════════════════════════════════════════════════════
# endpoints
# ══════════════════════════════════════════════════════════════════════════════
@router.get("/pulse")
def pulse(asof: str = None):
    """As-of, feed freshness, store counts, last build - what the top bar shows."""
    def _load():
        conn = _conn()
        try:
            cur = conn.cursor()
            latest = _latest_asof(cur)
            a = _check_date(asof) or latest
            dates = [_iso(r["A"]) for r in _rows(cur, f"""
                SELECT DISTINCT l.AS_OF A FROM {LOG_TBL} l
                 WHERE l.STATUS = 'SUCCESS' AND EXISTS (SELECT 1 FROM {KPI_TBL} k WHERE k.AS_OF = l.AS_OF)
                 ORDER BY 1 DESC LIMIT 400""")]
            feeds = _rows(cur, f"""
                SELECT KIND, MAX(TO_DT) TO_DT, MAX(FINISHED_AT) FIN FROM {RUN_TBL}
                 WHERE KIND IN ('sale', 'stock') AND STATUS = 'SUCCESS' GROUP BY KIND""")
            po = _rows(cur, f"SELECT MAX(LOADED_AT) L FROM {PO_SRC_TBL}")
            builds = _rows(cur, f"""
                SELECT RUN_ID, AS_OF, STATUS, TRIGGERED_BY, STARTED_AT, FINISHED_AT, DURATION_S,
                       ROWS_KPI, MSG FROM {LOG_TBL} ORDER BY STARTED_AT DESC LIMIT 5""")
            universe = _rows(cur, f"""SELECT COUNT(*) N FROM {STORE_TBL}
                                       WHERE ST_TYP = 'STORE' AND ST_STAT = 'ACT'""")
            counts = {}
            if a:
                for r in _rows(cur, f"""
                    SELECT COHORT, N_TRADING FROM {KPI_TBL}
                     WHERE AS_OF = %(a)s AND WIN = 'MTD' AND GEO_LEVEL = 'COMPANY' AND MERCH_LEVEL = 'ALL'""",
                        {"a": a}):
                    counts[r["COHORT"]] = r["N_TRADING"]
            span = _plan_span(cur, a) if a else None
        finally:
            conn.close()

        def _feed(name, d, at):
            d = _iso(d)
            status = "missing" if not d else ("ok" if a and d >= a else "late")
            return {"name": name, "asOf": d, "at": _iso(at), "status": status}

        by = {f["KIND"]: f for f in feeds}
        po_at = po[0]["L"] if po else None
        out_feeds = [
            _feed("Sale", by.get("sale", {}).get("TO_DT"), by.get("sale", {}).get("FIN")),
            _feed("Stock", by.get("stock", {}).get("TO_DT"), by.get("stock", {}).get("FIN")),
            {"name": "PO", "asOf": _iso(po_at)[:10] if po_at else None, "at": _iso(po_at),
             "status": "missing" if not po_at else ("ok" if a and _iso(po_at)[:10] >= a else "late")},
            {"name": "Plan", "asOf": span.get("to") if span else None, "at": span.get("savedAt") if span else None,
             "status": "ok" if span and span.get("session") else "missing",
             "detail": _plan_na(span) if span else None, "from": span.get("from") if span else None},
        ]
        return {
            "asOf": a, "latest": latest, "yesterday": _yesterday_ist().isoformat(), "dates": dates,
            "feeds": out_feeds,
            "stores": {"universe": universe[0]["N"] if universe else None, "tradingMtd": counts.get("ALL"),
                       "lflMtd": counts.get("LFL"), "newMtd": counts.get("NEW")},
            "builds": [{"runId": b["RUN_ID"], "asOf": _iso(b["AS_OF"]), "status": b["STATUS"],
                        "by": b["TRIGGERED_BY"], "startedAt": _iso(b["STARTED_AT"]),
                        "finishedAt": _iso(b["FINISHED_AT"]), "durationS": b["DURATION_S"],
                        "rows": b["ROWS_KPI"], "msg": b["MSG"]} for b in builds],
        }
    return _cached(("pulse", asof), _ttl_pulse(), _load)


@router.get("/options")
def options(asof: str = None):
    """Filter values: zones, regions, states (geography) and segments, divisions (merch), by sale."""
    a = _resolve_asof(asof)

    def _load(cur):
        rows = _rows(cur, f"""
            SELECT GEO_LEVEL, GEO_KEY, GEO_LABEL, MERCH_LEVEL, MERCH_KEY, SALE_V FROM {KPI_TBL}
             WHERE AS_OF = %(a)s AND WIN = 'MTD' AND COHORT = 'ALL'
               AND ((MERCH_LEVEL = 'ALL' AND GEO_LEVEL IN ('ZONE', 'REG', 'STATE'))
                 OR (GEO_LEVEL = 'COMPANY' AND MERCH_LEVEL IN ('SEG', 'DIV')))
             ORDER BY SALE_V DESC""", {"a": a})
        out = {"asOf": a, "zones": [], "regions": [], "states": [], "segs": [], "divs": []}
        for r in rows:
            if r["MERCH_LEVEL"] == "ALL":
                item = {"key": r["GEO_KEY"], "label": r["GEO_LABEL"], "saleV": r["SALE_V"]}
                if r["GEO_LEVEL"] == "ZONE":
                    out["zones"].append(item)
                elif r["GEO_LEVEL"] == "REG":
                    item["zone"] = r["GEO_KEY"].split("|")[0]
                    out["regions"].append(item)
                else:
                    out["states"].append(item)
            else:
                # Merch keys are paths (APP|MENS); the label is the last step, the parent the first.
                parts = r["MERCH_KEY"].split("|")
                item = {"key": r["MERCH_KEY"], "label": parts[-1], "seg": parts[0], "saleV": r["SALE_V"]}
                (out["segs"] if r["MERCH_LEVEL"] == "SEG" else out["divs"]).append(item)
        return out
    return _cached(("options", a), _ttl_snapshot(), lambda: _with_cur(_load))


def _nodes(zone=None, reg=None, state=None, area=None, store=None, seg=None, div=None, sub=None, mj=None):
    """Validated (geo, merch) for a filter set, refusing a cross the snapshot does not carry."""
    geo = _geo(_check_key(zone, "zone"), _check_key(reg, "reg"), _check_key(state, "state"),
               _check_key(area, "area"), _check_key(store, "store"))
    merch = _merch(_check_key(seg, "seg"), _check_key(div, "div"), _check_key(sub, "sub"), _check_key(mj, "mj"))
    why_not = _available(geo, merch)
    if why_not:
        raise HTTPException(400, why_not)
    return geo, merch


def _po_node(merch):
    """The PO book is keyed by the product master's own SEG / DIV (plain, not paths). Below a division
    the PO is shown for that division."""
    if merch[0] == "ALL":
        return ("ALL", "ALL")
    parts = merch[1].split("|")
    return ("SEG", parts[0]) if merch[0] == "SEG" else ("DIV", parts[1])


@router.get("/kpis")
def kpis(asof: str = None, win: str = "MTD", cmp: str = "LYSP", cohort: str = "ALL",
         zone: str = None, reg: str = None, state: str = None, area: str = None, store: str = None,
         seg: str = None, div: str = None, sub: str = None, mj: str = None):
    """The eight hero tiles for one selection."""
    win = _check_choice(win, WINDOWS, "win")
    cmp_ = _check_choice(cmp, list(CMPS), "cmp")
    cohort = _check_choice(cohort, COHORTS, "cohort")
    geo, merch = _nodes(zone, reg, state, area, store, seg, div, sub, mj)
    a = _resolve_asof(asof)

    def _load(cur):
        rows = _kpi(cur, a, win, COHORTS, geo, merch)
        if not rows:
            return {"asOf": a, "win": win, "cmp": cmp_, "cohort": cohort, "tiles": [], "empty": True,
                    "node": {"geoLevel": geo[0], "geoKey": geo[1], "merchLevel": merch[0], "merchKey": merch[1]}}
        child = _child_filter(geo, merch)
        kids = _kpi(cur, a, win, [cohort], geo, merch, child=child)
        kids_lfl = _kpi(cur, a, win, ["LFL"], geo, merch, child=child)
        # PSF needs the carpet area, which only the merch-ALL rows of the same geography carry.
        area_rows = rows if merch[0] == "ALL" else _kpi(cur, a, win, COHORTS, geo, ("ALL", "ALL"))
        trend_m = _trend(cur, a, "M", geo, merch)
        trend_d = _trend(cur, a, "D", geo, merch)
        pom = _po_node(merch)
        po_rows = _rows(cur, f"""SELECT * FROM {PO_TBL} WHERE AS_OF = %(a)s
                                  AND MERCH_LEVEL = %(ml)s AND MERCH_KEY = %(mk)s""",
                        {"a": a, "ml": pom[0], "mk": pom[1]})
        po_prev = _rows(cur, f"""SELECT * FROM {PO_TBL} WHERE AS_OF < %(a)s
                                  AND MERCH_LEVEL = %(ml)s AND MERCH_KEY = %(mk)s
                                  ORDER BY AS_OF DESC LIMIT 1""",
                        {"a": a, "ml": pom[0], "mk": pom[1]})
        span = _plan_span(cur, a)
        sel = _pick(rows, cohort) or {}
        return {
            "asOf": a, "win": win, "cmp": cmp_, "cohort": cohort,
            "node": {"geoLevel": geo[0], "geoKey": geo[1], "geoLabel": sel.get("GEO_LABEL"),
                     "merchLevel": merch[0], "merchKey": merch[1], "childLevel": child[0]},
            "days": sel.get("DAYS"), "planOk": bool(sel.get("PLAN_OK")), "plan": span,
            "sparkNote": None if _trend_node(geo, merch) else
                "Sparklines need a geography OR a merchandise filter, not both",
            "tiles": _tiles(a, win, cmp_, cohort, geo, merch, rows, kids, kids_lfl, area_rows,
                            trend_m, trend_d, po_rows, po_prev, span),
        }
    return _cached(("kpis", a, win, cmp_, cohort, geo, merch), _ttl_snapshot(), lambda: _with_cur(_load))


@router.get("/yesterday")
def yesterday(asof: str = None, zone: str = None, reg: str = None, state: str = None, area: str = None,
              store: str = None, seg: str = None, div: str = None, sub: str = None, mj: str = None):
    """The D-1 strip: yesterday vs LYSP / last week / plan, the month-end projection, top and bottom."""
    geo, merch = _nodes(zone, reg, state, area, store, seg, div, sub, mj)
    a = _resolve_asof(asof)

    def _load(cur):
        td = _pick(_kpi(cur, a, "TD", ["ALL"], geo, merch), "ALL") or {}
        mtd = _pick(_kpi(cur, a, "MTD", ["ALL"], geo, merch), "ALL") or {}
        rest = _pick(_kpi(cur, a, "MREST", ["ALL"], geo, merch), "ALL") or {}
        # Top / bottom: regions for the company or a zone (two zones is not a ranking), stores below.
        cl = _rank_filter(geo)
        kids = _kpi(cur, a, "TD", ["ALL"], geo, merch, child=cl)
        base = _f(td.get("LYSP_SALE_V"))
        ranked = []
        for k in kids:
            g = _growth(k.get("SALE_V"), k.get("LYSP_SALE_V"))
            if g is None or (base and _f(k.get("LYSP_SALE_V")) < MIN_CHILD_SHARE * base):
                continue
            ranked.append({"key": k["GEO_KEY"], "label": _label(k), "growth": g, "saleV": _f(k.get("SALE_V"))})
        ranked.sort(key=lambda r: r["growth"], reverse=True)

        plan_ok = bool(mtd.get("PLAN_OK")) and bool(rest.get("PLAN_OK") or not rest)
        ach = _div(mtd.get("SALE_V"), mtd.get("PLAN_V")) if plan_ok else None
        proj_plan = proj_lysp = None
        if ach is not None:
            proj_plan = _f(mtd.get("SALE_V")) + _f(rest.get("PLAN_V")) * ach
        pace = _div(mtd.get("SALE_V"), mtd.get("LYSP_SALE_V"))
        if pace is not None:
            proj_lysp = _f(mtd.get("SALE_V")) + _f(rest.get("LYSP_SALE_V")) * pace
        month_plan = (_f(mtd.get("PLAN_V")) + _f(rest.get("PLAN_V"))) if plan_ok else None
        return {
            "asOf": a, "rankLevel": cl[0],
            "day": {"saleV": _f(td.get("SALE_V")), "lyspV": _f(td.get("LYSP_SALE_V")),
                    "lwV": _f(td.get("LW_SALE_V")), "planV": _f(td.get("PLAN_V")) if td.get("PLAN_OK") else None,
                    "vsLysp": _growth(td.get("SALE_V"), td.get("LYSP_SALE_V")),
                    "vsLw": _growth(td.get("SALE_V"), td.get("LW_SALE_V")),
                    "vsPlan": _div(td.get("SALE_V"), td.get("PLAN_V")) if td.get("PLAN_OK") else None,
                    "gmPct": _gm_pct(td), "stores": td.get("N_TRADING")},
            "month": {"mtdV": _f(mtd.get("SALE_V")), "mtdPlanV": _f(mtd.get("PLAN_V")) if plan_ok else None,
                      "achievement": ach, "monthPlanV": month_plan,
                      "projectedV": proj_plan if proj_plan is not None else proj_lysp,
                      "projectedBasis": "plan" if proj_plan is not None else ("lysp" if proj_lysp else None),
                      "projectedVsPlan": _div(proj_plan, month_plan) if proj_plan is not None else None,
                      "projectedVsLysp": _div(proj_lysp, _f(mtd.get("LYSP_SALE_V")) + _f(rest.get("LYSP_SALE_V")))
                      if proj_lysp is not None else None,
                      "daysLeft": rest.get("DAYS") or 0},
            "top": ranked[:3], "bottom": list(reversed(ranked[-3:])) if len(ranked) > 3 else [],
        }
    return _cached(("yesterday", a, geo, merch), _ttl_snapshot(), lambda: _with_cur(_load))


# ══════════════════════════════════════════════════════════════════════════════
# P2 — drill, why, store card
# ══════════════════════════════════════════════════════════════════════════════
# Below this cover a plan shortfall reads as "short of stock" rather than "short of demand".
STOCK_SHORT_DAYS = 30


def _kpi_where(cur, asof, win, cohorts, geo_sql, merch_sql, params):
    p = {"asof": asof, "win": win, "cohorts": tuple(cohorts), **params}
    return _rows(cur, f"""SELECT * FROM {KPI_TBL}
                           WHERE AS_OF = %(asof)s AND WIN = %(win)s AND COHORT IN (%(cohorts)s)
                             AND {geo_sql} AND {merch_sql}""", p)


def _node_sql(geo, merch):
    return ("GEO_LEVEL = %(gl)s AND GEO_KEY = %(gk)s", "MERCH_LEVEL = %(ml)s AND MERCH_KEY = %(mk)s",
            {"gl": geo[0], "gk": geo[1], "ml": merch[0], "mk": merch[1]})


def _kids(cur, a, win, cohorts, geo, merch, by):
    """Children one level down, by 'geo' or 'merch'. -> (level, rows, reason)."""
    gsql, msql, p = _node_sql(geo, merch)
    if by == "geo":
        lvl, sql, cp = _geo_children(geo, merch)
        if not lvl:
            return None, [], sql
        return lvl, _kpi_where(cur, a, win, cohorts, sql, msql, {**p, **cp}), None
    lvl, sql, cp = _merch_children(geo, merch)
    if not lvl:
        return None, [], sql
    return lvl, _kpi_where(cur, a, win, cohorts, gsql, sql, {**p, **cp}), None


def _drill_params(level, key):
    """The URL params that select a node - every ancestor included, so the breadcrumb can rebuild."""
    parts = key.split("|")
    return {
        "ZONE": lambda: {"zone": key},
        "REG": lambda: {"zone": parts[0], "reg": key},
        "AREA": lambda: {"zone": parts[0], "reg": "|".join(parts[:2]), "area": key},
        "STATE": lambda: {"state": key},
        "STORE": lambda: {"store": key},
        "SEG": lambda: {"seg": key},
        "DIV": lambda: {"seg": parts[0], "div": key},
        "SUB_DIV": lambda: {"seg": parts[0], "div": "|".join(parts[:2]), "sub": key},
        "MAJ_CAT": lambda: {"seg": parts[0], "div": "|".join(parts[:2]), "sub": "|".join(parts[:3]), "mj": key},
    }[level]()


def _row_label(r, by):
    return _label(r) if by == "geo" else r["MERCH_KEY"].split("|")[-1]


def _metrics(r, cmp_):
    """Every per-row measure the drill table and the Why panel show, against the chosen compare."""
    pre = CMPS[cmp_][0]
    gpre = pre or "LYSP_"
    plan_ok = bool(r.get("PLAN_OK"))
    cmp_v = _f(r.get(pre + "SALE_V")) if pre else (_f(r.get("PLAN_V")) if plan_ok else None)
    gm, gm_c = _gm_pct(r), _gm_pct(r, gpre)
    ds, ds_c = _disc_pct(r), _disc_pct(r, gpre)
    return {
        "saleV": _f(r.get("SALE_V")), "saleQ": _f(r.get("SALE_Q")), "cmpV": cmp_v,
        "deltaV": (_f(r.get("SALE_V")) - cmp_v) if cmp_v is not None else None,
        "growth": (_growth(r.get("SALE_V"), cmp_v) if pre else
                   ((_div(r.get("SALE_V"), cmp_v) - 1) if cmp_v else None)),
        "planAch": _div(r.get("SALE_V"), r.get("PLAN_V")) if plan_ok else None,
        "gmPct": gm, "gmBps": (gm - gm_c) * 10000 if gm is not None and gm_c is not None else None,
        "discPct": ds, "discBps": (ds - ds_c) * 10000 if ds is not None and ds_c is not None else None,
        "psf": _psf(r.get("SALE_V"), r.get("AREA_SQFT"), r.get("DAYS")),
        "cover": _cover(r.get("STK_Q"), r.get("L30_SALE_Q")),
        "stkV": _f(r.get("STK_V")), "excessV": _f(r.get("EXCESS_V")), "nosaleV": _f(r.get("NOSALE_STK_V")),
        # The plan gap split exactly: the part in store x categories under 30 days of cover (short of
        # STOCK) and the rest (short of DEMAND - the stock was there and did not sell).
        "stockGapV": (_f(r.get("SHORT_SALE_V")) - _f(r.get("SHORT_PLAN_V"))) if plan_ok else None,
        "demandGapV": ((_f(r.get("SALE_V")) - _f(r.get("PLAN_V")))
                       - (_f(r.get("SHORT_SALE_V")) - _f(r.get("SHORT_PLAN_V")))) if plan_ok else None,
        "stores": r.get("N_TRADING"),
        # Sale & Stock - the value components and per-unit view of the same window.
        "grossV": _f(r.get("SALE_V")) + _f(r.get("DISC_V")), "gmV": _f(r.get("GM_V")), "discV": _f(r.get("DISC_V")),
        "asp": _div(r.get("SALE_V"), r.get("SALE_Q")),
        "qtyGrowth": _growth(r.get("SALE_Q"), r.get(pre + "SALE_Q")) if pre else None,
        "l30SaleV": _f(r.get("L30_SALE_V")),
        # Inventory - store stock today vs last week and the month start, and how much of it is stuck.
        "stkQ": _f(r.get("STK_Q")), "stkLwV": _f(r.get("STK_LW_V")),
        "stkWow": _growth(r.get("STK_V"), r.get("STK_LW_V")),
        "stkMoV": _f(r.get("STK_MO_V")), "stkMtd": _growth(r.get("STK_V"), r.get("STK_MO_V")),
        "sellThru": _div(r.get("SALE_Q"), _f(r.get("SALE_Q")) + max(_f(r.get("STK_Q")), 0.0))
        if _f(r.get("SALE_Q")) > 0 or _f(r.get("STK_Q")) > 0 else None,
        "excessQ": _f(r.get("EXCESS_Q")), "excessShare": _div(r.get("EXCESS_V"), r.get("STK_V")),
        "nosaleShare": _div(r.get("NOSALE_STK_V"), r.get("STK_V")),
        # Plans
        "planV": _f(r.get("PLAN_V")) if plan_ok else None, "planQ": _f(r.get("PLAN_Q")) if plan_ok else None,
        "planGapV": (_f(r.get("SALE_V")) - _f(r.get("PLAN_V"))) if plan_ok else None,
        "planQtyAch": _div(r.get("SALE_Q"), r.get("PLAN_Q")) if plan_ok else None,
        # Space
        "areaSqft": _f(r.get("AREA_SQFT")) or None, "fixtures": _f(r.get("FIXTURES")) or None,
        "perFixture": (_f(r.get("SALE_V")) / _f(r.get("FIXTURES")) / (_f(r.get("DAYS")) / DAYS_PER_MONTH))
        if _f(r.get("FIXTURES")) > 0 and _f(r.get("DAYS")) > 0 else None,
        "storesTotal": r.get("N_STORES"),
    }


def _lfl_growth(r, cmp_):
    lpre = "LY_" if cmp_ == "LY" else "LYSP_"
    return _growth(r.get("SALE_V"), r.get(lpre + "SALE_V")) if r else None


def _table(rows, lfl_rows, cmp_, by, level, parent_v):
    lfl = {r["GEO_KEY"] if by == "geo" else r["MERCH_KEY"]: r for r in lfl_rows}
    out = []
    for r in rows:
        key = r["GEO_KEY"] if by == "geo" else r["MERCH_KEY"]
        m = _metrics(r, cmp_)
        m.update({"key": key, "label": _row_label(r, by), "level": level, "drill": _drill_params(level, key),
                  "share": _div(r.get("SALE_V"), parent_v), "lflGrowth": _lfl_growth(lfl.get(key), cmp_)})
        out.append(m)
    out.sort(key=lambda m: -m["saleV"])
    return out


def _common(win, cmp, cohort):
    return (_check_choice(win, WINDOWS, "win"), _check_choice(cmp, list(CMPS), "cmp"),
            _check_choice(cohort, COHORTS, "cohort"))


@router.get("/drill")
def drill(by: str = "geo", asof: str = None, win: str = "MTD", cmp: str = "LYSP", cohort: str = "ALL",
          zone: str = None, reg: str = None, state: str = None, area: str = None, store: str = None,
          seg: str = None, div: str = None, sub: str = None, mj: str = None):
    """The node's children one level down - by geography or by merchandise - with every measure."""
    by = "merch" if str(by).lower() == "merch" else "geo"
    win, cmp_, cohort = _common(win, cmp, cohort)
    geo, merch = _nodes(zone, reg, state, area, store, seg, div, sub, mj)
    a = _resolve_asof(asof)

    def _load(cur):
        gsql, msql, p = _node_sql(geo, merch)
        node = _pick(_kpi_where(cur, a, win, [cohort], gsql, msql, p), cohort) or {}
        lvl, kids, reason = _kids(cur, a, win, [cohort], geo, merch, by)
        lfl = _kids(cur, a, win, ["LFL"], geo, merch, by)[1] if lvl else []
        total = _metrics(node, cmp_) if node else None
        return {"asOf": a, "by": by, "win": win, "cmp": cmp_, "cohort": cohort, "cmpLabel": CMPS[cmp_][1],
                "node": {"geoLevel": geo[0], "geoKey": geo[1], "geoLabel": node.get("GEO_LABEL"),
                         "merchLevel": merch[0], "merchKey": merch[1]},
                "childLevel": lvl, "reason": reason, "total": total,
                "rows": _table(kids, lfl, cmp_, by, lvl, node.get("SALE_V")) if lvl else []}
    return _cached(("drill", a, by, win, cmp_, cohort, geo, merch), _ttl_snapshot(), lambda: _with_cur(_load))


def _contrib(table, n=5):
    """Biggest drags and lifts by rupee change."""
    have = [r for r in table if r.get("deltaV") is not None]
    drags = sorted([r for r in have if r["deltaV"] < 0], key=lambda r: r["deltaV"])[:n]
    lifts = sorted([r for r in have if r["deltaV"] > 0], key=lambda r: -r["deltaV"])[:n]
    return {"drags": drags, "lifts": lifts}


def _mix_rate(rows, gpre):
    """GM % change split into MIX (sale shifted toward lower- or higher-margin children) and RATE (each
    child's own margin moved). Exact: mix + rate = total, whatever m0 is set to where a child had no
    compare sale - it is set to m1 so a new child adds mix only."""
    s1t = sum(_f(r.get("SALE_V")) for r in rows)
    s0t = sum(_f(r.get(gpre + "SALE_V")) for r in rows)
    if s1t <= 0 or s0t <= 0:
        return None
    mix = rate = 0.0
    per = []
    for r in rows:
        v1, v0 = _f(r.get("SALE_V")), _f(r.get(gpre + "SALE_V"))
        s1, s0 = v1 / s1t, v0 / s0t
        m1 = _div(r.get("GM_V"), v1)
        m0 = _div(r.get(gpre + "GM_V"), v0)
        m1 = m1 if m1 is not None else (m0 or 0.0)
        m0 = m0 if m0 is not None else m1
        mx, rt = (s1 - s0) * m0, s1 * (m1 - m0)
        mix += mx
        rate += rt
        per.append({"row": r, "mixBps": mx * 10000, "rateBps": rt * 10000, "share": s1, "gmPct": m1, "gmPrev": m0})
    return {"mixBps": mix * 10000, "rateBps": rate * 10000, "totalBps": (mix + rate) * 10000, "per": per}


@router.get("/why")
def why(tile: str, asof: str = None, win: str = "MTD", cmp: str = "LYSP", cohort: str = "ALL",
        zone: str = None, reg: str = None, state: str = None, area: str = None, store: str = None,
        seg: str = None, div: str = None, sub: str = None, mj: str = None):
    """Why a tile moved: the decomposition behind it, both ways down (geography and merchandise)."""
    tile = _check_choice(tile, ["NET_SALE", "LFL_GROWTH", "PLAN_ACH", "GM_PCT", "DISC_PCT", "PSF", "COVER", "OPEN_PO"],
                         "tile").lower()
    win, cmp_, cohort = _common(win, cmp, cohort)
    geo, merch = _nodes(zone, reg, state, area, store, seg, div, sub, mj)
    a = _resolve_asof(asof)

    def _load(cur):
        gsql, msql, p = _node_sql(geo, merch)
        rows = _kpi_where(cur, a, win, COHORTS, gsql, msql, p)
        sel, lfl_n = _pick(rows, cohort) or {}, _pick(rows, "LFL") or {}
        allr = _pick(rows, "ALL") or {}
        coh = "LFL" if tile == "lfl_growth" else cohort
        gl, gk, greason = _kids(cur, a, win, [coh], geo, merch, "geo")
        ml, mk, mreason = _kids(cur, a, win, [coh], geo, merch, "merch")
        g_lfl = _kids(cur, a, win, ["LFL"], geo, merch, "geo")[1] if gl else []
        m_lfl = _kids(cur, a, win, ["LFL"], geo, merch, "merch")[1] if ml else []
        geo_t = _table(gk, g_lfl, cmp_, "geo", gl, sel.get("SALE_V")) if gl else []
        mer_t = _table(mk, m_lfl, cmp_, "merch", ml, sel.get("SALE_V")) if ml else []
        pre = CMPS[cmp_][0]
        gpre = pre or "LYSP_"
        out = {"asOf": a, "tile": tile, "win": win, "cmp": cmp_, "cohort": cohort, "cmpLabel": CMPS[cmp_][1],
               "geoLevel": gl, "merchLevel": ml, "geoReason": greason, "merchReason": mreason,
               "node": _metrics(sel, cmp_) if sel else None}

        if tile == "net_sale":
            q1, v1 = _f(sel.get("SALE_Q")), _f(sel.get("SALE_V"))
            q0 = _f(sel.get(pre + "SALE_Q")) if pre else _f(sel.get("PLAN_Q"))
            v0 = _f(sel.get(pre + "SALE_V")) if pre else _f(sel.get("PLAN_V"))
            asp1, asp0 = _div(v1, q1), _div(v0, q0)
            vol = (q1 - q0) * asp0 if asp0 is not None else None
            price = (asp1 - asp0) * q1 if asp1 is not None and asp0 is not None else None
            newr = _pick(rows, "NEW") or {}
            split = None
            if pre and cohort == "ALL":
                split = {"lflDeltaV": _f(lfl_n.get("SALE_V")) - _f(lfl_n.get(pre + "SALE_V")),
                         "newDeltaV": _f(newr.get("SALE_V")) - _f(newr.get(pre + "SALE_V")),
                         "lflStores": lfl_n.get("N_TRADING"), "newStores": newr.get("N_TRADING")}
            out.update({"split": split,
                        "volPrice": {"qtyNow": q1, "qtyThen": q0, "aspNow": asp1, "aspThen": asp0,
                                     "volumeV": vol, "priceV": price, "totalV": v1 - v0},
                        "geo": _contrib(geo_t), "merch": _contrib(mer_t)})
        elif tile == "lfl_growth":
            out.update({"lflGrowth": _lfl_growth(lfl_n, cmp_), "headline": _lfl_growth(allr, cmp_),
                        "lflStores": lfl_n.get("N_TRADING"), "geo": _contrib(geo_t), "merch": _contrib(mer_t)})
        elif tile == "plan_ach":
            def _short(t):
                out_ = []
                for r in t:
                    if r["stockGapV"] is None:
                        continue
                    gap = r["stockGapV"] + r["demandGapV"]
                    out_.append({**r, "gapV": gap,
                                 "cause": "Short of stock" if r["stockGapV"] < r["demandGapV"] else "Short of demand"})
                return sorted(out_, key=lambda r: r["gapV"])
            nm = _metrics(sel, cmp_) if sel else {}
            out.update({"planOk": bool(sel.get("PLAN_OK")), "planV": _f(sel.get("PLAN_V")),
                        "geo": _short(geo_t)[:8], "merch": _short(mer_t)[:8],
                        "gapByCause": {"Short of stock": nm.get("stockGapV"), "Short of demand": nm.get("demandGapV")},
                        "stockShortDays": STOCK_SHORT_DAYS})
        elif tile == "gm_pct":
            base = mk if mk else gk
            mr = _mix_rate(base, gpre)
            per = []
            if mr:
                for x in mr["per"]:
                    r = x["row"]
                    lvl = ml if mk else gl
                    k = r["MERCH_KEY"] if mk else r["GEO_KEY"]
                    per.append({"key": k, "label": _row_label(r, "merch" if mk else "geo"), "level": lvl,
                                "drill": _drill_params(lvl, k), "share": x["share"], "gmPct": x["gmPct"],
                                "gmPrev": x["gmPrev"], "mixBps": x["mixBps"], "rateBps": x["rateBps"]})
            out.update({"by": "merch" if mk else "geo",
                        "mixBps": mr["mixBps"] if mr else None, "rateBps": mr["rateBps"] if mr else None,
                        "totalBps": mr["totalBps"] if mr else None,
                        "discBps": _metrics(sel, cmp_)["discBps"] if sel else None,
                        "worstRate": sorted(per, key=lambda x: x["rateBps"])[:6],
                        "worstMix": sorted(per, key=lambda x: x["mixBps"])[:6]})
        elif tile == "disc_pct":
            def _w(t):
                return sorted([r for r in t if r["discBps"] is not None and (r["share"] or 0) >= MIN_RATIO_SHARE],
                              key=lambda r: -r["discBps"])[:8]
            out.update({"geo": _w(geo_t), "merch": _w(mer_t)})
        elif tile == "psf":
            ranked = sorted([r for r in geo_t if r["psf"] is not None], key=lambda r: r["psf"])
            n = len(ranked)
            for i, r in enumerate(ranked):
                r["quartile"] = 1 + min(3, (4 * i) // max(n, 1))
            out.update({"geo": ranked, "median": ranked[n // 2]["psf"] if n else None,
                        "note": None if merch[0] == "ALL" else "Sale per sq ft is measured on the whole store; "
                                                                "clear the merchandise filter to compare floor productivity."})
        elif tile == "cover":
            def _x(t):
                return sorted([r for r in t if r["excessV"] > 0], key=lambda r: -r["excessV"])[:8]
            out.update({"stkV": _f(sel.get("STK_V")), "stkLwV": _f(sel.get("STK_LW_V")),
                        "stockChg": _growth(sel.get("STK_Q"), sel.get("STK_LW_Q")),
                        "saleRateChg": _growth(sel.get("L30_SALE_Q"), sel.get("L30LW_SALE_Q")),
                        "excessV": _f(sel.get("EXCESS_V")), "nosaleV": _f(sel.get("NOSALE_STK_V")),
                        "excessShare": _div(sel.get("EXCESS_V"), sel.get("STK_V")),
                        "geo": _x(geo_t), "merch": _x(mer_t)})
        elif tile == "open_po":
            pom = _po_node(merch)
            po = _rows(cur, f"SELECT * FROM {PO_TBL} WHERE AS_OF = %(a)s AND MERCH_LEVEL = %(ml)s AND MERCH_KEY = %(mk)s",
                       {"a": a, "ml": pom[0], "mk": pom[1]})
            divs = _rows(cur, f"""SELECT MERCH_KEY, OPEN_PO_V, OVERDUE_V, DUE_CM_V, DUE_NM_V FROM {PO_TBL}
                                   WHERE AS_OF = %(a)s AND MERCH_LEVEL = 'DIV' ORDER BY OVERDUE_V DESC LIMIT 10""",
                         {"a": a})
            b = po[0] if po else {}
            # The PO book names divisions the product master's way ("LADIES"); the dashboard drills by
            # path ("APP|LADIES"). Map each to its snapshot division so the name is clickable - one that
            # only exists in PO (FA, CO, CLN ...) gets no drill rather than a dead link.
            dkeys = {}
            for r in _rows(cur, f"""SELECT DISTINCT MERCH_KEY FROM {KPI_TBL} WHERE AS_OF = %(a)s AND WIN = 'MTD'
                                     AND COHORT = 'ALL' AND GEO_LEVEL = 'COMPANY' AND MERCH_LEVEL = 'DIV'""", {"a": a}):
                dkeys.setdefault(r["MERCH_KEY"].split("|")[-1], r["MERCH_KEY"])
            out.update({"buckets": [{"label": "Overdue", "v": _f(b.get("OVERDUE_V"))},
                                    {"label": "Due this month", "v": _f(b.get("DUE_CM_V"))},
                                    {"label": "Due next month", "v": _f(b.get("DUE_NM_V"))},
                                    {"label": "Later", "v": _f(b.get("DUE_LATER_V"))},
                                    {"label": "No date", "v": _f(b.get("NO_DATE_V"))}],
                        "openV": _f(b.get("OPEN_PO_V")), "loadedAt": _iso(b.get("PO_LOADED_AT")),
                        "divs": [{"label": d["MERCH_KEY"], "openV": d["OPEN_PO_V"], "overdueV": d["OVERDUE_V"],
                                  "dueCmV": d["DUE_CM_V"],
                                  "drill": _drill_params("DIV", dkeys[d["MERCH_KEY"]]) if d["MERCH_KEY"] in dkeys else None}
                                 for d in divs]})
        return out
    return _cached(("why", tile, a, win, cmp_, cohort, geo, merch), _ttl_snapshot(), lambda: _with_cur(_load))


GEO_LEVELS = ("ZONE", "REG", "AREA", "STATE", "STORE")
MERCH_LEVELS = ("SEG", "DIV", "SUB_DIV", "MAJ_CAT")


@router.get("/rows")
def rows_at(level: str, asof: str = None, win: str = "MTD", cmp: str = "LYSP", cohort: str = "ALL",
            zone: str = None, reg: str = None, state: str = None, area: str = None, store: str = None,
            seg: str = None, div: str = None, sub: str = None, mj: str = None, limit: int = 2000):
    """EVERY node at one level inside a scope, not just one level down - e.g. all stores of a zone x
    division. What the Ask assistant fills a user's Excel template from."""
    level = _check_choice(level, list(GEO_LEVELS + MERCH_LEVELS), "level")
    win, cmp_, cohort = _common(win, cmp, cohort)
    geo, merch = _nodes(zone, reg, state, area, store, seg, div, sub, mj)
    limit = max(1, min(int(limit or 2000), 5000))
    a = _resolve_asof(asof)
    is_geo = level in GEO_LEVELS
    if is_geo:
        if geo[0] == "STORE" or (level == "STATE" and geo[0] != "COMPANY"):
            raise HTTPException(400, f"{LEVEL_NAMES[level]} rows cannot be listed inside {LEVEL_NAMES[geo[0]]}.")
        if level == "STORE" and merch[0] not in STORE_MERCH:
            raise HTTPException(400, "Store rows exist by segment or division only.")
        if level in ("REG", "AREA") and geo[0] in ("ZONE", "REG"):
            gsql, gp = "GEO_LEVEL = %(gl)s AND STARTSWITH(GEO_KEY, %(gp)s)", {"gl": level, "gp": geo[1] + "|"}
        elif level == "STORE" and geo[0] != "COMPANY":
            s, gp = _store_members(geo[0], geo[1], "gp")
            gsql = "GEO_LEVEL = 'STORE' AND " + s
        elif geo[0] == "COMPANY" or (level == "ZONE"):
            gsql, gp = "GEO_LEVEL = %(gl)s", {"gl": level}
        else:
            raise HTTPException(400, f"{LEVEL_NAMES[level]} rows cannot be listed inside {LEVEL_NAMES[geo[0]]}.")
        msql, mp = "MERCH_LEVEL = %(ml)s AND MERCH_KEY = %(mk)s", {"ml": merch[0], "mk": merch[1]}
    else:
        if geo[0] == "STORE" and level not in STORE_MERCH:
            raise HTTPException(400, "A single store is split by segment and division only.")
        gsql, gp = "GEO_LEVEL = %(gl)s AND GEO_KEY = %(gk)s", {"gl": geo[0], "gk": geo[1]}
        if merch[0] == "ALL":
            msql, mp = "MERCH_LEVEL = %(ml)s", {"ml": level}
        else:
            msql, mp = "MERCH_LEVEL = %(ml)s AND STARTSWITH(MERCH_KEY, %(mp)s)", {"ml": level, "mp": merch[1] + "|"}

    def _load(cur):
        node = _pick(_kpi_where(cur, a, win, [cohort], *_node_sql(geo, merch)[:2], _node_sql(geo, merch)[2]), cohort) or {}
        rows = _kpi_where(cur, a, win, [cohort], gsql, msql, {**gp, **mp})
        lfl = _kpi_where(cur, a, win, ["LFL"], gsql, msql, {**gp, **mp})
        by = "geo" if is_geo else "merch"
        table = _table(rows, lfl, cmp_, by, level, node.get("SALE_V"))[:limit]
        total = _metrics(node, cmp_) if node else None
        # Purchase & Supply: the PO book is keyed by plain SEG / DIV and sits at the DCs, so it is attached
        # only to segment / division rows (geography rows would just repeat the company number).
        if level in ("SEG", "DIV") and table:
            po = {p["MERCH_KEY"]: p for p in _rows(cur, f"""SELECT * FROM {PO_TBL}
                    WHERE MERCH_LEVEL = %(ml)s
                      AND AS_OF = (SELECT MAX(AS_OF) FROM {PO_TBL} WHERE AS_OF <= %(a)s)""", {"ml": level, "a": a})}
            tot = {}
            for m in table:
                p = po.get(m["key"].split("|")[-1]) or {}
                vals = {"openPoV": _f(p.get("OPEN_PO_V")) if p else None, "openPoQ": _f(p.get("OPEN_PO_Q")) if p else None,
                        "overdueV": _f(p.get("OVERDUE_V")) if p else None, "dueCmV": _f(p.get("DUE_CM_V")) if p else None,
                        "dueNmV": _f(p.get("DUE_NM_V")) if p else None, "nPo": p.get("N_PO") if p else None}
                vals["poCover"] = _div(vals["openPoV"], m.get("l30SaleV")) * 30 if vals["openPoV"] and m.get("l30SaleV") else None
                m.update(vals)
                for k in ("openPoV", "openPoQ", "overdueV", "dueCmV", "dueNmV", "nPo"):
                    if vals[k] is not None:
                        tot[k] = tot.get(k, 0.0) + _f(vals[k])
            if total is not None and len(table) == len(rows):
                total.update(tot)
                if tot.get("openPoV") and total.get("l30SaleV"):
                    total["poCover"] = tot["openPoV"] / total["l30SaleV"] * 30
        return {"asOf": a, "level": level, "win": win, "cmp": cmp_, "cohort": cohort, "cmpLabel": CMPS[cmp_][1],
                "total": total, "rows": table}
    return _cached(("rows", level, a, win, cmp_, cohort, geo, merch), _ttl_snapshot(), lambda: _with_cur(_load))


LEVEL_NAMES = {"COMPANY": "the company", "ZONE": "Zone", "REG": "Region", "AREA": "Area", "STATE": "State",
               "STORE": "Store", "ALL": "all merchandise", "SEG": "Segment", "DIV": "Division",
               "SUB_DIV": "Sub-division", "MAJ_CAT": "Category"}


@router.get("/store/{st_cd}")
def store_card(st_cd: str, asof: str = None, win: str = "MTD", cmp: str = "LYSP"):
    """Store Card: the master facts, and where the store ranks inside its region."""
    st = _check_key(st_cd, "store")
    win, cmp_, _ = _common(win, cmp, "ALL")
    a = _resolve_asof(asof)

    def _load(cur):
        m = _rows(cur, f"""SELECT TRIM(ST_CD) ST_CD, ST_FULL_NM, ST_NM, ZONE, REG, AREA, STATE, ZONE_RETAIL,
                                  RDC_CD, RDC_NM, ST_PART, ST_TYP, ST_STAT, OLD_NEW, ST_OP_DT, ACT_ST_AREA,
                                  ST_AREA, ST_FIX, EXCESS_DAYS
                             FROM {STORE_TBL} WHERE TRIM(ST_CD) = %(st)s""", {"st": st})
        if not m:
            raise HTTPException(404, f"Store {st} is not in the MIS store master")
        m = m[0]
        reg_key = f"{(m['ZONE'] or 'NA').strip() or 'NA'}|{(m['REG'] or 'NA').strip() or 'NA'}"
        sql, p = _store_members("REG", reg_key)
        peers = _kpi_where(cur, a, win, ["ALL"], "GEO_LEVEL = 'STORE' AND " + sql,
                           "MERCH_LEVEL = 'ALL' AND MERCH_KEY = 'ALL'", p)
        mets = {r["GEO_KEY"]: _metrics(r, cmp_) for r in peers}

        def _rank(field, high_good=True):
            vals = sorted([(k, v[field]) for k, v in mets.items() if v[field] is not None],
                          key=lambda kv: -kv[1] if high_good else kv[1])
            pos = next((i for i, (k, _) in enumerate(vals) if k == st), None)
            return {"rank": pos + 1 if pos is not None else None, "of": len(vals)}
        opened = m["ST_OP_DT"]
        return {"asOf": a, "store": {
                    "code": m["ST_CD"], "name": m["ST_FULL_NM"], "short": m["ST_NM"], "zone": m["ZONE"],
                    "reg": m["REG"], "area": m["AREA"], "state": m["STATE"], "zoneRetail": m["ZONE_RETAIL"],
                    "rdc": m["RDC_NM"], "part": m["ST_PART"], "status": m["ST_STAT"], "oldNew": m["OLD_NEW"],
                    "opened": _iso(opened), "ageMonths": ((date.fromisoformat(a) - opened).days // 30) if opened else None,
                    "carpetSqft": m["ACT_ST_AREA"], "leasedSqft": m["ST_AREA"], "fixtures": m["ST_FIX"],
                    "excessDays": m["EXCESS_DAYS"]},
                "region": reg_key, "metrics": mets.get(st),
                "ranks": {"growth": _rank("growth"), "psf": _rank("psf"), "gmPct": _rank("gmPct"),
                          "cover": _rank("cover", high_good=False)}}
    return _cached(("store", st, a, win, cmp_), _ttl_snapshot(), lambda: _with_cur(_load))


# ══════════════════════════════════════════════════════════════════════════════
# P3 — insights (rule-based, scoped to the selection) and the Action Tracker
# ══════════════════════════════════════════════════════════════════════════════
ACTION_TBL = "V2RETAIL.BRONZE.MIS_CEO_ACTION"
OWNER_ROLES = ["Merchandising", "Buying", "Zone Ops", "Allocation", "Sourcing", "Space Planning"]
ACTION_STATUSES = ["OPEN", "IN_PROGRESS", "DONE", "DROPPED"]
SEVERITY_RANK = {"critical": 0, "warning": 1, "info": 2, "good": 3}
# Where the team acts - existing pages, opened as they are (each keeps its own permission).
LINKS = {
    "trend": ("/sf-mis-day-trend", "Day Wise Trend"),
    "alloc": ("/sf-alloc-report", "Allocation"),
    "po": ("/sf-mis-var-po-pend", "PO Pending"),
    "tna": ("/sf-mis-tna", "TNA Report"),
    "disp": ("/sf-mis-disp-vs-sale", "Disp vs Sale"),
    "plan": ("/aks/plan-store-live", "Plan Store Live"),
}
SCOPE_KEYS = ["zone", "reg", "area", "state", "store", "seg", "div", "sub", "mj"]
# Rule thresholds - CONFIG, so tuning a rule is an env change, not a code change.
TH_LFL_GAP = float(os.getenv("SF_CEO_TH_LFL_GAP", "0.05"))          # headline - LFL growth
TH_BPS = float(os.getenv("SF_CEO_TH_BPS", "50"))                     # GM / discount move
TH_EXCESS_SHARE = float(os.getenv("SF_CEO_TH_EXCESS_SHARE", "0.30"))  # excess / stock
TH_NOSALE_SHARE = float(os.getenv("SF_CEO_TH_NOSALE_SHARE", "0.01"))
TH_OVERDUE_SHARE = float(os.getenv("SF_CEO_TH_OVERDUE_SHARE", "0.05"))
TH_PROJECTION = float(os.getenv("SF_CEO_TH_PROJECTION", "0.95"))
TH_TD_DROP = float(os.getenv("SF_CEO_TH_TD_DROP", "-0.10"))


def _cr(v):
    return f"Rs {abs(_f(v)) / 1e7:,.1f} Cr" if abs(_f(v)) >= 1e7 else f"Rs {abs(_f(v)) / 1e5:,.1f} L"


def _pct(v, signed=True):
    if v is None:
        return "n/a"
    return f"{v * 100:+.1f}%" if signed else f"{v * 100:.1f}%"


def _scope_label(geo, merch, node_label=None):
    g = node_label if geo[0] != "COMPANY" and node_label else ("Company" if geo[0] == "COMPANY" else geo[1])
    m = "" if merch[0] == "ALL" else " · " + merch[1].split("|")[-1]
    return g + m


def _insight(rule, sev, lens, title, detail, impact, scope, metric, win, cmp_, value, action=None, drill=None):
    sid = re.sub(r"[^A-Za-z0-9|]", "", "|".join(f"{k}={scope.get(k) or ''}" for k in SCOPE_KEYS))
    # Stable across restarts (built-in hash() is salted per process), so "already assigned" keeps matching.
    iid = f"{rule}:{hashlib.sha1(f'{rule}|{sid}|{metric}'.encode()).hexdigest()[:12]}"
    return {"id": iid, "rule": rule, "severity": sev, "lens": lens, "title": title, "detail": detail,
            "impactV": impact, "scope": {k: scope.get(k) for k in SCOPE_KEYS}, "drill": drill,
            "metric": metric, "metricWin": win, "metricCmp": cmp_, "value": value, "action": action}


def _act(title, owner, link_key, playbook):
    path, label = LINKS[link_key] if link_key else (None, None)
    return {"title": title, "owner": owner, "link": path, "linkLabel": label, "playbook": playbook}


@router.get("/insights")
def insights(asof: str = None, win: str = "MTD", cmp: str = "LYSP",
             zone: str = None, reg: str = None, state: str = None, area: str = None, store: str = None,
             seg: str = None, div: str = None, sub: str = None, mj: str = None):
    """Ranked, rule-based insights for the selection - each with its rupee impact, a drill and a playbook
    action. Rules: LFL vs headline, LFL drag, merch drag, GM rate, discount, excess / no-sale stock,
    overdue PO, month projection, plan gap stock vs demand, yesterday, feed health, best performer."""
    win, cmp_, _ = _common(win, cmp, "ALL")
    geo, merch = _nodes(zone, reg, state, area, store, seg, div, sub, mj)
    a = _resolve_asof(asof)
    scope0 = {"zone": zone, "reg": reg, "state": state, "area": area, "store": store,
              "seg": seg, "div": div, "sub": sub, "mj": mj}
    pre = CMPS[cmp_][0] or "LYSP_"
    lpre = "LY_" if cmp_ == "LY" else "LYSP_"
    cmp_word = CMPS[cmp_][1].replace("vs ", "")

    def _load(cur):
        gsql, msql, p = _node_sql(geo, merch)
        rows = _kpi_where(cur, a, win, COHORTS, gsql, msql, p)
        allr, lfl = _pick(rows, "ALL") or {}, _pick(rows, "LFL") or {}
        if not allr:
            return []
        node_label = allr.get("GEO_LABEL")
        here = _scope_label(geo, merch, node_label)
        gl, gk, _ = _kids(cur, a, win, ["ALL"], geo, merch, "geo")
        ml, mk, _ = _kids(cur, a, win, ["ALL"], geo, merch, "merch")
        g_lfl = _kids(cur, a, win, ["LFL"], geo, merch, "geo")[1] if gl else []
        m_lfl = _kids(cur, a, win, ["LFL"], geo, merch, "merch")[1] if ml else []
        geo_t = _table(gk, g_lfl, cmp_, "geo", gl, allr.get("SALE_V")) if gl else []
        mer_t = _table(mk, m_lfl, cmp_, "merch", ml, allr.get("SALE_V")) if ml else []
        node_m = _metrics(allr, cmp_)
        out = []

        def child_scope(r):
            return {**scope0, **r["drill"]}

        # 1. Headline vs like-for-like
        g_lfl_v, g_head = _lfl_growth(lfl, cmp_), _lfl_growth(allr, cmp_)
        if g_lfl_v is not None and g_head is not None and g_head - g_lfl_v > TH_LFL_GAP:
            out.append(_insight(
                "lfl_vs_headline", "critical" if g_lfl_v < 0 else "warning", "Growth",
                f"Growth is coming from new stores - like-for-like is {_pct(g_lfl_v)}",
                f"{here}: headline {_pct(g_head)} vs LFL {_pct(g_lfl_v)} across {lfl.get('N_TRADING')} comparable stores "
                f"({win} {cmp_word}).",
                _f(lfl.get("SALE_V")) - _f(lfl.get(lpre + "SALE_V")), scope0, "lflGrowth", win, cmp_, g_lfl_v,
                _act("Recover same-store sale", "Merchandising", "trend",
                     "Pull the LFL drag list by region and division, fix range gaps and price points in the "
                     "worst three, and review weekly until LFL turns positive.")))
        # 2. Where the like-for-like loss sits (geography)
        drags = [r for r in geo_t if r.get("lflGrowth") is not None and r["lflGrowth"] < 0]
        if drags and lfl:
            # rupee LFL change per child, from the LFL child rows
            lfl_by = {r["GEO_KEY"]: _f(r.get("SALE_V")) - _f(r.get(lpre + "SALE_V")) for r in g_lfl}
            neg_total = sum(v for v in lfl_by.values() if v < 0)
            worst = min(drags, key=lambda r: lfl_by.get(r["key"], 0))
            d = lfl_by.get(worst["key"], 0)
            if d < 0 and neg_total < 0:
                out.append(_insight(
                    "lfl_drag_geo", "warning", "Growth",
                    f"{worst['label']} carries {_pct(d / neg_total, False)} of the same-store loss",
                    f"LFL {_pct(worst['lflGrowth'])} in {worst['label']} - {_cr(d)} below {cmp_word} on comparable stores.",
                    d, child_scope(worst), "lflGrowth", win, cmp_, worst["lflGrowth"],
                    _act(f"Same-store recovery plan for {worst['label']}", "Zone Ops", "trend",
                         "Store-by-store LFL review with the zone head: footfall, stock availability on the top 20 "
                         "lines, staff and display. Agree weekly targets."), worst["drill"]))
        # 3. Merchandise drag
        mdrag = [r for r in mer_t if r.get("deltaV") is not None and r["deltaV"] < 0 and (r.get("share") or 0) >= MIN_RATIO_SHARE]
        if mdrag:
            w = min(mdrag, key=lambda r: r["deltaV"])
            out.append(_insight(
                "merch_drag", "warning", "Growth", f"{w['label']} sale {_pct(w['growth'])} {cmp_word}",
                f"{w['label']} is {_cr(w['deltaV'])} below {cmp_word} ({win}), {_pct(w['share'], False)} of {here} sale.",
                w["deltaV"], child_scope(w), "growth", win, cmp_, w["growth"],
                _act(f"Review range, price and availability in {w['label']}", "Merchandising", "trend",
                     "Compare top sellers vs last year, check size and colour breaks, and plan a replenishment or "
                     "price action for the lines that lost the most."), w["drill"]))
        # 4. Margin rate
        gm_bad = [r for r in mer_t if r.get("gmBps") is not None and r["gmBps"] < -TH_BPS and (r.get("share") or 0) >= MIN_RATIO_SHARE]
        if gm_bad:
            w = min(gm_bad, key=lambda r: r["gmBps"] * r["saleV"])
            out.append(_insight(
                "gm_rate", "warning", "Margin", f"Margin down {abs(w['gmBps']):.0f} bps in {w['label']}",
                f"GM {_pct(w['gmPct'], False)} in {w['label']} - about {_cr(w['gmBps'] / 1e4 * w['saleV'])} of margin "
                f"lost {cmp_word} on its {win} sale.",
                w["gmBps"] / 1e4 * w["saleV"], child_scope(w), "gmPct", win, cmp_, w["gmPct"],
                _act(f"Check buying cost and discount depth in {w['label']}", "Buying", None,
                     "Split the margin drop into cost price vs selling price vs discount for the top 20 lines; "
                     "renegotiate or re-price where cost moved."), w["drill"]))
        # 5. Discounting
        d_bad = [r for r in geo_t if r.get("discBps") is not None and r["discBps"] > TH_BPS and (r.get("share") or 0) >= MIN_RATIO_SHARE]
        if d_bad:
            w = max(d_bad, key=lambda r: r["discBps"] * r["saleV"])
            out.append(_insight(
                "discount_rise", "warning", "Margin", f"Discounting up {w['discBps']:+.0f} bps in {w['label']}",
                f"Discount {_pct(w['discPct'], False)} of gross sale in {w['label']} ({win}, {cmp_word}).",
                -w["discBps"] / 1e4 * w["saleV"], child_scope(w), "discPct", win, cmp_, w["discPct"],
                _act(f"Review discount approvals in {w['label']}", "Zone Ops", None,
                     "List the stores and categories behind the rise; stop unapproved markdowns and move "
                     "clearance to the planned events."), w["drill"]))
        # 6. Excess stock
        stk = _f(allr.get("STK_V"))
        exc = _f(allr.get("EXCESS_V"))
        if stk > 0 and exc / stk > TH_EXCESS_SHARE:
            top = max(mer_t, key=lambda r: r["excessV"], default=None)
            out.append(_insight(
                "excess_stock", "critical" if exc / stk > 0.5 else "warning", "Inventory",
                f"{_cr(exc)} of stock is above the stores' own cover limit",
                f"{_pct(exc / stk, False)} of {here} store stock sits beyond each store's excess-days limit"
                + (f"; most in {top['label']} ({_cr(top['excessV'])})." if top else "."),
                -exc, scope0, "excessV", win, cmp_, exc,
                _act(f"Transfer or mark down excess{(' in ' + top['label']) if top else ''}", "Allocation", "alloc",
                     "Move excess to stores selling the same lines faster (inter-store transfer); mark down what "
                     "no store can sell within its cover limit."), top["drill"] if top else None))
        # 7. No-sale stock
        nos = _f(allr.get("NOSALE_STK_V"))
        if stk > 0 and nos / stk > TH_NOSALE_SHARE:
            out.append(_insight(
                "nosale_stock", "info", "Inventory", f"{_cr(nos)} of stock sold nothing in 30 days",
                f"Store x category lines in {here} with stock and zero sale in the last 30 days.",
                -nos, scope0, "nosaleV", win, cmp_, nos,
                _act("Liquidate non-moving lines", "Merchandising", "alloc",
                     "Pull them back to the DC or bundle them into a clearance event; stop replenishment on them.")))
        # 8. Overdue PO
        pom = _po_node(merch)
        po = _rows(cur, f"SELECT * FROM {PO_TBL} WHERE AS_OF = %(a)s AND MERCH_LEVEL = %(ml)s AND MERCH_KEY = %(mk)s",
                   {"a": a, "ml": pom[0], "mk": pom[1]})
        if po and geo[0] == "COMPANY":     # the PO book is company-wide: one insight, at company scope
            b = po[0]
            od, opn = _f(b.get("OVERDUE_V")), _f(b.get("OPEN_PO_V"))
            if opn > 0 and od / opn > TH_OVERDUE_SHARE:
                top = _rows(cur, f"""SELECT MERCH_KEY, OVERDUE_V FROM {PO_TBL} WHERE AS_OF = %(a)s AND MERCH_LEVEL = 'DIV'
                                      ORDER BY OVERDUE_V DESC LIMIT 1""", {"a": a}) if pom[0] == "ALL" else []
                out.append(_insight(
                    "po_overdue", "warning", "Supply", f"{_cr(od)} of PO is past its delivery date",
                    f"{_pct(od / opn, False)} of the open PO book{(' - most in ' + top[0]['MERCH_KEY']) if top else ''}"
                    " (company-wide; PO is placed at the DCs).",
                    -od, {k: (scope0.get(k) if k in ("seg", "div") else None) for k in SCOPE_KEYS},
                    "overduePoV", win, cmp_, od,
                    _act("Escalate overdue PO with vendors", "Sourcing", "po",
                         "Vendor-wise overdue list: confirm new dates, cancel what will land after the season, "
                         "re-place critical lines with alternate vendors.")))
        # 9. Month projection + 12. yesterday (Yesterday strip's own maths)
        try:
            y = yesterday(asof=a, zone=zone, reg=reg, state=state, area=area, store=store,
                          seg=seg, div=div, sub=sub, mj=mj)
        except HTTPException:
            y = None
        if y:
            mo = y["month"]
            if mo.get("projectedVsPlan") is not None and mo["projectedVsPlan"] < TH_PROJECTION:
                short = _f(mo["projectedV"]) - _f(mo["monthPlanV"])
                out.append(_insight(
                    "month_projection", "critical" if mo["projectedVsPlan"] < 0.85 else "warning", "Execution",
                    f"Month projected at {_pct(mo['projectedVsPlan'], False)} of plan",
                    f"At the current pace {here} closes the month at {_cr(mo['projectedV'])} against a "
                    f"{_cr(mo['monthPlanV'])} plan, {mo['daysLeft']} day(s) left.",
                    short, scope0, "planAch", "MTD", "PLAN", mo.get("achievement"),
                    _act("Sales push for the rest of the month", "Zone Ops", "plan",
                         "Daily store targets for the remaining days, focus on the divisions furthest behind plan, "
                         "and make sure top sellers are in stock.")))
            d = y["day"]
            if d.get("vsLysp") is not None and d["vsLysp"] < TH_TD_DROP:
                bot = (y.get("bottom") or [None])[0]
                out.append(_insight(
                    "yesterday_drop", "info", "Growth", f"Yesterday {_pct(d['vsLysp'])} vs LYSP",
                    f"{_cr(d['saleV'])} sale on {a}" + (f"; weakest {bot['label']} ({_pct(bot['growth'])})." if bot else "."),
                    _f(d["saleV"]) - _f(d["lyspV"]), scope0, "growth", "TD", "LYSP", d["vsLysp"]))
        # 10/11. Plan gap - stock-short vs demand, per division
        if node_m.get("stockGapV") is not None:
            ss = [r for r in mer_t if r.get("stockGapV") is not None and r["stockGapV"] < 0 and r["stockGapV"] < r["demandGapV"]]
            if ss:
                w = min(ss, key=lambda r: r["stockGapV"])
                out.append(_insight(
                    "plan_stock_short", "warning", "Execution", f"{w['label']}: {_cr(w['stockGapV'])} of plan lost to stock-outs",
                    f"Store x categories under 30 days of cover in {w['label']} are {_cr(w['stockGapV'])} behind plan ({win}).",
                    w["stockGapV"], child_scope(w), "stockGapV", win, "PLAN", w["stockGapV"],
                    _act(f"Replenish {w['label']}", "Allocation", "alloc",
                         "Push DC stock to the short stores now, chase the overdue PO for this division, and raise "
                         "the allocation priority until cover is back above 30 days."), w["drill"]))
            ds = [r for r in mer_t if r.get("demandGapV") is not None and r["demandGapV"] < 0 and r["demandGapV"] <= r["stockGapV"]]
            if ds:
                w = min(ds, key=lambda r: r["demandGapV"])
                out.append(_insight(
                    "plan_demand_short", "warning", "Execution", f"{w['label']}: {_cr(w['demandGapV'])} below plan with stock available",
                    f"The stock was in store - {w['label']} is short on demand, not availability ({win}).",
                    w["demandGapV"], child_scope(w), "demandGapV", win, "PLAN", w["demandGapV"],
                    _act(f"Demand action on {w['label']}", "Merchandising", "disp",
                         "Check display space vs plan, price points vs competition and promotion calendar; move "
                         "the slowest lines to front display or an event."), w["drill"]))
        # 13. Best performer (good news keeps the feed honest)
        good = [r for r in geo_t if r.get("lflGrowth") is not None and r["lflGrowth"] > 0.05 and (r.get("share") or 0) >= MIN_RATIO_SHARE]
        if good:
            b = max(good, key=lambda r: r["lflGrowth"])
            out.append(_insight(
                "best_lfl", "good", "Growth", f"{b['label']} like-for-like {_pct(b['lflGrowth'])}",
                f"The strongest comparable-store growth in {here} ({win} {cmp_word}) - worth copying.",
                b["deltaV"] or 0, child_scope(b), "lflGrowth", win, cmp_, b["lflGrowth"], None, b["drill"]))
        # 14. Feeds
        try:
            pl = pulse(asof=a)
            for f in pl.get("feeds", []):
                if f["status"] != "ok" and f["name"] in ("Sale", "Stock"):
                    out.append(_insight(
                        "feed_late", "critical", "Data", f"{f['name']} feed late - numbers as of {f.get('asOf') or 'n/a'}",
                        f"The {f['name'].lower()} load for {a} has not finished; {f['name'].lower()} figures may be a day old.",
                        0, scope0, None, win, cmp_, None))
        except Exception:                                     # noqa: BLE001
            pass
        out.sort(key=lambda i: (SEVERITY_RANK[i["severity"]], -abs(_f(i["impactV"]))))
        return out

    items = _cached(("insights", a, win, cmp_, geo, merch), _ttl_snapshot(), lambda: _with_cur(_load))
    # Live: which insights already have an open action (actions change all day; the snapshot does not).
    ids = [i["id"] for i in items]
    taken = {}
    if ids:
        conn = _conn()
        try:
            for r in _rows(conn.cursor(), f"""SELECT INSIGHT_ID, ACTION_ID, STATUS, OWNER_ROLE FROM {ACTION_TBL}
                                               WHERE INSIGHT_ID IN (%(ids)s) AND STATUS IN ('OPEN', 'IN_PROGRESS')""",
                           {"ids": tuple(ids)}):
                taken[r["INSIGHT_ID"]] = {"actionId": r["ACTION_ID"], "status": r["STATUS"], "owner": r["OWNER_ROLE"]}
        except Exception as e:                                # noqa: BLE001
            logger.warning("[ceo] action lookup failed: %s", e)
        finally:
            conn.close()
    return {"asOf": a, "win": win, "cmp": cmp_, "roles": OWNER_ROLES,
            "insights": [{**i, "assigned": taken.get(i["id"])} for i in items]}


def _metric_now(cur, a, scope, metric, win, cmp_):
    """Today's value of an action's KPI for its own scope - the 'now' beside the frozen base."""
    if not metric:
        return None
    try:
        geo, merch = _nodes(**{k: scope.get(k) for k in SCOPE_KEYS})
    except HTTPException:
        return None
    win = win if win in WINDOWS else "MTD"
    cmp_ = cmp_ if cmp_ in CMPS else "LYSP"
    if metric == "overduePoV":
        pom = _po_node(merch)
        r = _rows(cur, f"SELECT OVERDUE_V FROM {PO_TBL} WHERE AS_OF = %(a)s AND MERCH_LEVEL = %(ml)s AND MERCH_KEY = %(mk)s",
                  {"a": a, "ml": pom[0], "mk": pom[1]})
        return _f(r[0]["OVERDUE_V"]) if r else None
    gsql, msql, p = _node_sql(geo, merch)
    rows = _kpi_where(cur, a, win, ["ALL", "LFL"], gsql, msql, p)
    if metric == "lflGrowth":
        return _lfl_growth(_pick(rows, "LFL"), cmp_)
    allr = _pick(rows, "ALL")
    return _metrics(allr, cmp_).get(metric) if allr else None


def _action_out(r, now=None, today=None):
    import json as _json
    due = r.get("DUE_DATE")
    open_ = r.get("STATUS") in ("OPEN", "IN_PROGRESS")
    return {"id": r["ACTION_ID"], "createdAt": _iso(r.get("CREATED_AT")), "createdBy": r.get("CREATED_BY"),
            "title": r.get("TITLE"), "detail": r.get("DETAIL"), "ownerRole": r.get("OWNER_ROLE"),
            "ownerName": r.get("OWNER_NAME"), "due": _iso(due), "priority": r.get("PRIORITY"),
            "status": r.get("STATUS"), "insightId": r.get("INSIGHT_ID"), "rule": r.get("INSIGHT_RULE"),
            "scope": _json.loads(r["SCOPE_JSON"]) if r.get("SCOPE_JSON") else {}, "scopeLabel": r.get("SCOPE_LABEL"),
            "metric": r.get("METRIC"), "metricWin": r.get("METRIC_WIN"), "metricCmp": r.get("METRIC_CMP"),
            "baseValue": r.get("BASE_VALUE"), "baseAsOf": _iso(r.get("BASE_ASOF")), "nowValue": now,
            "link": r.get("LINK"), "notes": r.get("NOTES"), "updatedAt": _iso(r.get("UPDATED_AT")),
            "updatedBy": r.get("UPDATED_BY"), "closedAt": _iso(r.get("CLOSED_AT")),
            "overdue": bool(open_ and due and today and due < today)}


@router.get("/actions")
def actions_list(status: str = "open", asof: str = None):
    """The Action Tracker. Each action with its KPI as frozen at creation AND today."""
    a = _resolve_asof(asof)
    only_open = str(status).lower() != "all"
    conn = _conn()
    try:
        cur = conn.cursor()
        rows = _rows(cur, f"""SELECT * FROM {ACTION_TBL}
                               {"WHERE STATUS IN ('OPEN', 'IN_PROGRESS')" if only_open else ''}
                               ORDER BY IFF(STATUS IN ('OPEN', 'IN_PROGRESS'), 0, 1), DUE_DATE NULLS LAST, CREATED_AT DESC
                               LIMIT 500""")
        import json as _json
        now_cache = {}
        out = []
        today = _yesterday_ist() + timedelta(days=1)
        for r in rows:
            scope = _json.loads(r["SCOPE_JSON"]) if r.get("SCOPE_JSON") else {}
            k = (r.get("SCOPE_JSON"), r.get("METRIC"), r.get("METRIC_WIN"), r.get("METRIC_CMP"))
            if k not in now_cache:
                now_cache[k] = _metric_now(cur, a, scope, r.get("METRIC"), r.get("METRIC_WIN"), r.get("METRIC_CMP"))
            out.append(_action_out(r, now_cache[k], today))
    finally:
        conn.close()
    counts = {"open": sum(1 for x in out if x["status"] in ("OPEN", "IN_PROGRESS")),
              "overdue": sum(1 for x in out if x["overdue"])}
    return {"asOf": a, "roles": OWNER_ROLES, "statuses": ACTION_STATUSES, "counts": counts, "actions": out}


def _clean_text(v, n):
    return str(v or "").strip()[:n]


@router.post("/actions")
def action_create(body: dict = Body(...)):
    """Raise an action - normally from an insight. The KPI is frozen as BASE_VALUE / BASE_ASOF."""
    import json as _json
    import uuid as _uuid
    title = _clean_text(body.get("title"), 300)
    if not title:
        raise HTTPException(400, "An action needs a title.")
    role = body.get("ownerRole")
    if role not in OWNER_ROLES:
        raise HTTPException(400, f"Owner must be one of {', '.join(OWNER_ROLES)}.")
    due = _check_date(body.get("due"))
    if not due:
        raise HTTPException(400, "Pick a due date.")
    scope = {k: (_check_key(body.get("scope", {}).get(k), k) if body.get("scope", {}).get(k) else None) for k in SCOPE_KEYS}
    metric = body.get("metric") if re.match(r"^[A-Za-z]{1,30}$", str(body.get("metric") or "")) else None
    win = body.get("metricWin") if body.get("metricWin") in WINDOWS else "MTD"
    cmp_ = body.get("metricCmp") if body.get("metricCmp") in CMPS else "LYSP"
    a = _resolve_asof(body.get("asof"))
    user = re.sub(r"[^A-Za-z0-9_.@\-]", "", str(body.get("user") or "unknown"))[:60]
    link = body.get("link") if body.get("link") in {p for p, _ in LINKS.values()} else None
    aid = str(_uuid.uuid4())
    conn = _conn(read=False)
    try:
        cur = conn.cursor()
        base = _metric_now(cur, a, scope, metric, win, cmp_)
        note = _clean_text(body.get("note"), 2000)
        cur.execute(f"""INSERT INTO {ACTION_TBL} (ACTION_ID, CREATED_AT, CREATED_BY, TITLE, DETAIL, OWNER_ROLE, OWNER_NAME,
                          DUE_DATE, PRIORITY, STATUS, INSIGHT_ID, INSIGHT_RULE, SCOPE_JSON, SCOPE_LABEL, METRIC, METRIC_WIN,
                          METRIC_CMP, BASE_VALUE, BASE_ASOF, LINK, NOTES, UPDATED_AT, UPDATED_BY)
                        SELECT %(id)s, CURRENT_TIMESTAMP(), %(u)s, %(t)s, %(d)s, %(r)s, %(on)s, %(due)s, %(p)s, 'OPEN',
                               %(iid)s, %(rule)s, %(sj)s, %(sl)s, %(m)s, %(w)s, %(c)s, %(b)s, %(a)s, %(l)s, %(n)s,
                               CURRENT_TIMESTAMP(), %(u)s""",
                    {"id": aid, "u": user, "t": title, "d": _clean_text(body.get("detail"), 2000), "r": role,
                     "on": _clean_text(body.get("ownerName"), 120) or None, "due": due,
                     "p": body.get("priority") if body.get("priority") in ("High", "Medium", "Low") else "Medium",
                     "iid": _clean_text(body.get("insightId"), 80) or None, "rule": _clean_text(body.get("rule"), 40) or None,
                     "sj": _json.dumps(scope), "sl": _clean_text(body.get("scopeLabel"), 200) or None, "m": metric,
                     "w": win, "c": cmp_, "b": base, "a": a, "l": link,
                     "n": f"{datetime.now(IST):%d-%b %H:%M} {user}: {note}" if note else None})
        r = _rows(cur, f"SELECT * FROM {ACTION_TBL} WHERE ACTION_ID = %(id)s", {"id": aid})
    finally:
        conn.close()
    return _action_out(r[0], base, _yesterday_ist() + timedelta(days=1))


@router.post("/actions/{action_id}/update")
def action_update(action_id: str, body: dict = Body(...)):
    """Move an action on: status, due date, owner, and an appended note (the note log is never rewritten)."""
    if not re.match(r"^[0-9a-f-]{36}$", action_id):
        raise HTTPException(400, "Invalid action id")
    user = re.sub(r"[^A-Za-z0-9_.@\-]", "", str(body.get("user") or "unknown"))[:60]
    sets, p = ["UPDATED_AT = CURRENT_TIMESTAMP()", "UPDATED_BY = %(u)s"], {"id": action_id, "u": user}
    if body.get("status"):
        if body["status"] not in ACTION_STATUSES:
            raise HTTPException(400, f"Status must be one of {', '.join(ACTION_STATUSES)}.")
        sets.append("STATUS = %(s)s")
        sets.append("CLOSED_AT = IFF(%(s)s IN ('DONE', 'DROPPED'), CURRENT_TIMESTAMP(), NULL)")
        p["s"] = body["status"]
    if body.get("due"):
        sets.append("DUE_DATE = %(due)s")
        p["due"] = _check_date(body["due"])
    if body.get("ownerRole"):
        if body["ownerRole"] not in OWNER_ROLES:
            raise HTTPException(400, "Unknown owner role.")
        sets.append("OWNER_ROLE = %(r)s")
        p["r"] = body["ownerRole"]
    if "ownerName" in body:
        sets.append("OWNER_NAME = %(on)s")
        p["on"] = _clean_text(body.get("ownerName"), 120) or None
    note = _clean_text(body.get("note"), 2000)
    if note:
        sets.append("NOTES = IFF(NOTES IS NULL, %(n)s, NOTES || '\\n' || %(n)s)")
        p["n"] = f"{datetime.now(IST):%d-%b %H:%M} {user}: {note}"
    conn = _conn(read=False)
    try:
        cur = conn.cursor()
        cur.execute(f"UPDATE {ACTION_TBL} SET {', '.join(sets)} WHERE ACTION_ID = %(id)s", p)
        if not cur.rowcount:
            raise HTTPException(404, "Action not found")
        r = _rows(cur, f"SELECT * FROM {ACTION_TBL} WHERE ACTION_ID = %(id)s", {"id": action_id})
    finally:
        conn.close()
    return _action_out(r[0], None, _yesterday_ist() + timedelta(days=1))


# ══════════════════════════════════════════════════════════════════════════════
# Phase D — ANY level down to variant article (docs/CEO_COMMAND_CENTER_PLAN.md, Phase D)
# One nightly store x variant table (db-scripts/530, MIS_CEO_ST_VAR); every level / cross / attribute
# slice is a GROUP BY over it, joined to the store master and the product master. Column and table
# names come only from the whitelists below; every value is a bind.
# ══════════════════════════════════════════════════════════════════════════════
STVAR_TBL = "V2RETAIL.BRONZE.MIS_CEO_ST_VAR"
COHORT_TBL = "V2RETAIL.BRONZE.MIS_CEO_ST_COHORT"
# One product-master row per variant on hand - deduplicated nightly by SP_MIS_CEO_BUILD_ST_VAR, so no
# screen query re-ranks the whole product master view (that cost 5-30 s a query).
PM_DEDUP = "V2RETAIL.BRONZE.MIS_CEO_PM"
SM_U = (f"(SELECT TRIM(ST_CD) ST_CD, {_sm('ZONE')} ZONE, {_sm('REG')} REG, {_sm('AREA')} AREA, {_sm('STATE')} STATE, "
        f"{_sm('RDC_NM')} RDC_NM, {_sm('ZONE_RETAIL')} ZONE_RETAIL, {_sm('OLD_NEW')} OLD_NEW, "
        f"COALESCE(NULLIF(TRIM(ST_FULL_NM), ''), TRIM(ST_CD)) ST_FULL_NM FROM {STORE_TBL} "
        f"WHERE ST_TYP = 'STORE' AND ST_STAT = 'ACT')")
MRP_BAND = ("CASE WHEN pm.MRP IS NULL THEN 'NA' WHEN pm.MRP < 200 THEN '< 200' WHEN pm.MRP < 400 THEN '200-399' "
            "WHEN pm.MRP < 600 THEN '400-599' WHEN pm.MRP < 800 THEN '600-799' WHEN pm.MRP < 1000 THEN '800-999' "
            "WHEN pm.MRP < 1500 THEN '1000-1499' ELSE '1500+' END")
# level -> (key expr, label expr (aggregated), needs product master, axis, drill param)
DEEP_LEVELS = {
    "ZONE": ("sm.ZONE", "MAX(sm.ZONE)", False, "geo", "zone"),
    "REG": ("sm.ZONE || '|' || sm.REG", "MAX(sm.REG || ' · ' || sm.ZONE)", False, "geo", "reg"),
    "AREA": ("sm.ZONE || '|' || sm.REG || '|' || sm.AREA", "MAX(sm.AREA || ' · ' || sm.REG || ' · ' || sm.ZONE)", False, "geo", "area"),
    "STATE": ("sm.STATE", "MAX(sm.STATE)", False, "geo", "state"),
    "RDC": ("sm.RDC_NM", "MAX(sm.RDC_NM)", False, "geo", "rdc"),
    "ZONE_RETAIL": ("sm.ZONE_RETAIL", "MAX(sm.ZONE_RETAIL)", False, "geo", "zone_retail"),
    "OLD_NEW": ("sm.OLD_NEW", "MAX(sm.OLD_NEW)", False, "geo", "oldnew"),
    "STORE": ("v.ST_CD", "MAX(sm.ST_FULL_NM || ' (' || v.ST_CD || ')')", False, "geo", "store"),
    "SEG": ("v.SEG", "MAX(v.SEG)", False, "merch", "seg"),
    "DIV": ("v.SEG || '|' || v.\"DIV\"", "MAX(v.\"DIV\")", False, "merch", "div"),
    "SUB_DIV": ("v.SEG || '|' || v.\"DIV\" || '|' || v.SUB_DIV", "MAX(v.SUB_DIV)", False, "merch", "sub"),
    "MAJ_CAT": ("v.SEG || '|' || v.\"DIV\" || '|' || v.SUB_DIV || '|' || v.MAJ_CAT", "MAX(v.MAJ_CAT)", False, "merch", "mj"),
    "GEN_ART": ("v.GEN_ART_NUMBER", "MAX(COALESCE(NULLIF(TRIM(pm.GEN_ARTICLE_DESC), ''), v.MAJ_CAT || ' style') || ' (' || v.GEN_ART_NUMBER || ')')", True, "merch", "gen"),
    "VARIANT": ("TO_VARCHAR(v.ARTICLE_NUMBER)",
                "MAX(COALESCE(pm.CLR, 'NA') || ' · ' || COALESCE(pm.SZ, 'NA') || ' · ' || COALESCE(NULLIF(TRIM(pm.ARTICLE_DESCRIPTION), ''), v.MAJ_CAT) || ' (' || v.ARTICLE_NUMBER || ')')",
                True, "merch", "art"),
    "COLOR": ("pm.CLR", "MAX(pm.CLR)", True, "attr", "color"),
    "SIZE": ("pm.SZ", "MAX(pm.SZ)", True, "attr", "size"),
    "FABRIC": ("COALESCE(NULLIF(TRIM(pm.M_FAB), ''), 'NA')", "MAX(COALESCE(NULLIF(TRIM(pm.M_FAB), ''), 'NA'))", True, "attr", "fabric"),
    # YRN grid = M_FAB_MAIN_MVGR_2 (the Auto Sale sub-grid vocabulary; WVE = M_FAB is FABRIC above).
    "YARN": ("COALESCE(pm.YRN, 'NA')", "MAX(COALESCE(pm.YRN, 'NA'))", True, "attr", "yarn"),
    "FIT": ("COALESCE(NULLIF(TRIM(pm.M_FIT), ''), 'NA')", "MAX(COALESCE(NULLIF(TRIM(pm.M_FIT), ''), 'NA'))", True, "attr", "fit"),
    "VENDOR": ("COALESCE(NULLIF(TRIM(pm.VENDOR_NAME), ''), 'NA')", "MAX(COALESCE(NULLIF(TRIM(pm.VENDOR_NAME), ''), 'NA'))", True, "attr", "vendor"),
    "MRP_BAND": (MRP_BAND, f"MAX({MRP_BAND})", True, "attr", "mrp_band"),
    "SEASON": ("COALESCE(NULLIF(TRIM(pm.SSN), ''), 'NA')", "MAX(COALESCE(NULLIF(TRIM(pm.SSN), ''), 'NA'))", True, "attr", "season"),
    "RANGE_SEG": ("COALESCE(NULLIF(TRIM(pm.RANGE_SEGMENT), ''), 'NA')", "MAX(COALESCE(NULLIF(TRIM(pm.RANGE_SEGMENT), ''), 'NA'))", True, "attr", "range_seg"),
}
# filter param -> (SQL expr compared with =, needs product master)
DEEP_FILTERS = {
    "zone": ("sm.ZONE", False), "reg": ("sm.ZONE || '|' || sm.REG", False),
    "area": ("sm.ZONE || '|' || sm.REG || '|' || sm.AREA", False), "state": ("sm.STATE", False),
    "rdc": ("sm.RDC_NM", False), "zone_retail": ("sm.ZONE_RETAIL", False), "oldnew": ("sm.OLD_NEW", False),
    "store": ("v.ST_CD", False),
    "seg": ("v.SEG", False), "div": ("v.SEG || '|' || v.\"DIV\"", False),
    "sub": ("v.SEG || '|' || v.\"DIV\" || '|' || v.SUB_DIV", False),
    "mj": ("v.SEG || '|' || v.\"DIV\" || '|' || v.SUB_DIV || '|' || v.MAJ_CAT", False),
    "gen": ("v.GEN_ART_NUMBER", False), "art": ("TO_VARCHAR(v.ARTICLE_NUMBER)", False),
    "color": ("pm.CLR", True), "size": ("pm.SZ", True),
    "fabric": ("COALESCE(NULLIF(TRIM(pm.M_FAB), ''), 'NA')", True), "fit": ("COALESCE(NULLIF(TRIM(pm.M_FIT), ''), 'NA')", True),
    "vendor": ("COALESCE(NULLIF(TRIM(pm.VENDOR_NAME), ''), 'NA')", True), "mrp_band": (MRP_BAND, True),
    "season": ("COALESCE(NULLIF(TRIM(pm.SSN), ''), 'NA')", True),
    "range_seg": ("COALESCE(NULLIF(TRIM(pm.RANGE_SEGMENT), ''), 'NA')", True),
    "yarn": ("COALESCE(pm.YRN, 'NA')", True),
}
DEEP_SORTS = {"saleV", "saleQ", "deltaV", "growth", "lflGrowth", "gmPct", "gmBps", "discPct", "cover", "stkV",
              "sellThru", "ros", "storesSelling", "storesStocked", "ageDays", "excessCover"}
CMP_SET = {"LYSP": "LYSP", "LY": "LY", "LW": "LW", "LM": "LM", "PLAN": "LYSP"}
# The same measures as _deep_row, written over the grouped columns, so the sort and the page cut run in
# Snowflake - a store has ~200k variants and shipping them all to Python to sort took ~28 s.
DEEP_SORT_SQL = {
    "saleV": "SALE_V", "saleQ": "SALE_Q", "deltaV": "SALE_V - C_SALE_V",
    "growth": "IFF(C_SALE_V > 0, (SALE_V - C_SALE_V) / C_SALE_V, NULL)",
    "lflGrowth": "IFF(LFL_C_V > 0, (LFL_V - LFL_C_V) / LFL_C_V, NULL)",
    "gmPct": "GM_V / NULLIF(SALE_V, 0)",
    "gmBps": "GM_V / NULLIF(SALE_V, 0) - C_GM_V / NULLIF(C_SALE_V, 0)",
    "discPct": "DISC_V / NULLIF(SALE_V + DISC_V, 0)",
    "cover": "IFF(L30_Q > 0, STK_Q / (L30_Q / 30.0), NULL)",
    "excessCover": "IFF(L30_Q > 0, STK_Q / (L30_Q / 30.0), NULL)",
    "stkV": "STK_V", "sellThru": "IFF(SALE_Q > 0 OR STK_Q > 0, SALE_Q / NULLIF(SALE_Q + GREATEST(STK_Q, 0), 0), NULL)",
    "ros": "SALE_Q / NULLIF(N_SELLING, 0)", "storesSelling": "N_SELLING", "storesStocked": "N_STOCKED",
    "ageDays": "DATEDIFF(day, F_GRC, %(asof)s::DATE)",
}


def _deep_measures(w, cmp_):
    """SELECT list of sums for one period and comparison (+ LFL split, stock, breadth, age)."""
    s = CMP_SET[cmp_]
    ls = "LY" if cmp_ == "LY" else "LYSP"
    return (f"SUM(v.{w}_CY_SV) SALE_V, SUM(v.{w}_CY_SQ) SALE_Q, SUM(v.{w}_CY_GM) GM_V, SUM(v.{w}_CY_DS) DISC_V, "
            f"SUM(v.{w}_{s}_SV) C_SALE_V, SUM(v.{w}_{s}_SQ) C_SALE_Q, SUM(v.{w}_{s}_GM) C_GM_V, SUM(v.{w}_{s}_DS) C_DISC_V, "
            f"SUM(IFF(c.COHORT = 'LFL', v.{w}_CY_SV, 0)) LFL_V, SUM(IFF(c.COHORT = 'LFL', v.{w}_{ls}_SV, 0)) LFL_C_V, "
            f"SUM(v.STK_Q) STK_Q, SUM(v.STK_V) STK_V, SUM(v.STK_LW_Q) STK_LW_Q, SUM(v.L30D_CY_SQ) L30_Q, "
            f"COUNT(DISTINCT IFF(v.{w}_CY_SQ > 0, v.ST_CD, NULL)) N_SELLING, "
            f"COUNT(DISTINCT IFF(v.STK_Q > 0, v.ST_CD, NULL)) N_STOCKED, "
            f"COUNT(DISTINCT IFF(v.{w}_CY_SQ <> 0 OR v.STK_Q <> 0, v.ARTICLE_NUMBER, NULL)) N_VARIANTS, "
            f"MIN(v.F_GRC_DATE) F_GRC")


def _deep_row(r, cmp_, days, asof, total_v=None):
    sv, cv = _f(r.get("SALE_V")), _f(r.get("C_SALE_V"))
    sq, stq, l30 = _f(r.get("SALE_Q")), _f(r.get("STK_Q")), _f(r.get("L30_Q"))
    gm = _div(r.get("GM_V"), sv)
    gm_c = _div(r.get("C_GM_V"), cv)
    gross, gross_c = sv + _f(r.get("DISC_V")), cv + _f(r.get("C_DISC_V"))
    ds = _div(r.get("DISC_V"), gross)
    ds_c = _div(r.get("C_DISC_V"), gross_c)
    ns = r.get("N_SELLING") or 0
    fg = r.get("F_GRC")
    cover = _cover(stq, l30)
    return {
        "saleV": sv, "saleQ": sq, "cmpV": cv if cmp_ != "PLAN" else None,
        "deltaV": sv - cv if cmp_ != "PLAN" else None,
        # Below category a variant may not have existed last year: no compare base = "new", never +100%.
        "growth": (_growth(sv, cv) if cv > 0 else None) if cmp_ != "PLAN" else None,
        "isNew": cv <= 0 and sv > 0 and cmp_ in ("LY", "LYSP"),
        "lflGrowth": _growth(r.get("LFL_V"), r.get("LFL_C_V")),
        "gmPct": gm, "gmBps": (gm - gm_c) * 10000 if gm is not None and gm_c is not None else None,
        "discPct": ds, "discBps": (ds - ds_c) * 10000 if ds is not None and ds_c is not None else None,
        "stkV": _f(r.get("STK_V")), "stkQ": stq, "stkChg": _growth(stq, r.get("STK_LW_Q")),
        "cover": cover,
        # SAP can carry negative stock; it must not push sell-through above 100 %.
        "sellThru": _div(sq, sq + max(stq, 0.0)) if sq > 0 or stq > 0 else None,
        "ros": (sq / ns / days) if ns and days else None,
        "storesSelling": ns, "storesStocked": r.get("N_STOCKED") or 0, "variants": r.get("N_VARIANTS") or 0,
        "ageDays": (date.fromisoformat(asof) - fg).days if fg else None,
        "share": _div(sv, total_v) if total_v else None,
        "planNote": "Plan is set at category level" if cmp_ == "PLAN" else None,
    }


def _deep_sql(level, level2, filters, cohort, search):
    """FROM / JOIN / WHERE / GROUP BY for a deep query. Returns (select_keys, from_where, group_by, params, uses_pm)."""
    uses_pm = any(DEEP_FILTERS[k][1] for k in filters) or any(
        lv and DEEP_LEVELS[lv][2] for lv in (level, level2)) or bool(search)
    where = ["v.AS_OF = %(asof)s"]
    p = {}
    for k, v in filters.items():
        where.append(f"{DEEP_FILTERS[k][0]} = %(f_{k})s")
        p[f"f_{k}"] = v
    if cohort in ("LFL", "NEW"):
        where.append("c.COHORT = %(coh)s")
        p["coh"] = cohort
    keys, groups = [], []
    for n, lv in ((1, level), (2, level2)):
        if lv:
            kx, lx = DEEP_LEVELS[lv][0], DEEP_LEVELS[lv][1]
            keys.append(f"{kx} K{n}, {lx} L{n}")
            groups.append(kx)
    if search and level:
        where.append(f"({DEEP_LEVELS[level][0]} ILIKE %(q)s OR COALESCE(pm.ARTICLE_DESCRIPTION, '') ILIKE %(q)s "
                     f"OR COALESCE(pm.GEN_ARTICLE_DESC, '') ILIKE %(q)s OR sm.ST_FULL_NM ILIKE %(q)s)")
        p["q"] = f"%{search}%"
    frm = (f" FROM {STVAR_TBL} v JOIN {SM_U} sm ON sm.ST_CD = v.ST_CD"
           f" LEFT JOIN {COHORT_TBL} c ON c.AS_OF = v.AS_OF AND c.WIN = %(win)s AND c.ST_CD = v.ST_CD"
           + (f" LEFT JOIN {PM_DEDUP} pm ON pm.AN = v.ARTICLE_NUMBER" if uses_pm else "")
           + " WHERE " + " AND ".join(where))
    return ", ".join(keys), frm, ", ".join(groups), p


@router.get("/filter-options")
def filter_options(asof: str = None):
    """Every value the filter bar offers, by MTD sale: the full store hierarchy (zone > region > area >
    store, state, RDC, retail zone, old / new) and product hierarchy (segment > division > sub-division >
    category) plus the product attributes. Keys are exactly what /deep and the snapshot filter on."""
    def _load(cur):
        a = _deep_latest_asof(cur, asof)
        stores = _rows(cur, f"""
            SELECT sm.ST_CD, sm.ST_FULL_NM, sm.ZONE, sm.REG, sm.AREA, sm.STATE, sm.RDC_NM, sm.ZONE_RETAIL, sm.OLD_NEW,
                   COALESCE(x.SV, 0) SV
              FROM {SM_U} sm
              LEFT JOIN (SELECT ST_CD, SUM(MTD_CY_SV) SV FROM {STVAR_TBL} WHERE AS_OF = %(a)s GROUP BY 1) x ON x.ST_CD = sm.ST_CD
             ORDER BY SV DESC""", {"a": a})
        merch = _rows(cur, f"""
            SELECT SEG, "DIV" D, SUB_DIV, MAJ_CAT, SUM(MTD_CY_SV) SV FROM {STVAR_TBL}
             WHERE AS_OF = %(a)s GROUP BY 1, 2, 3, 4 ORDER BY SV DESC NULLS LAST""", {"a": a})
        attr_cols = {k: DEEP_FILTERS[k][0] for k in ("color", "size", "fabric", "yarn", "fit", "vendor", "mrp_band", "season", "range_seg")}
        sets = ", ".join(f"({e})" for e in attr_cols.values())
        sel = ", ".join(f"{e} A_{k.upper()}, GROUPING({e}) G_{k.upper()}" for k, e in attr_cols.items())
        attrs_rows = _rows(cur, f"""
            WITH x AS (SELECT ARTICLE_NUMBER, SUM(MTD_CY_SV) SV, SUM(STK_V) ST FROM {STVAR_TBL}
                        WHERE AS_OF = %(a)s GROUP BY 1)
            SELECT {sel}, SUM(x.SV) SV FROM x JOIN {PM_DEDUP} pm ON pm.AN = x.ARTICLE_NUMBER
             GROUP BY GROUPING SETS ({sets})
            HAVING SUM(x.SV) <> 0 OR SUM(x.ST) <> 0""", {"a": a})
        attrs = {k: [] for k in attr_cols}
        for r in attrs_rows:
            for k in attr_cols:
                if r[f"G_{k.upper()}"] == 0 and r[f"A_{k.upper()}"] is not None:
                    attrs[k].append({"key": r[f"A_{k.upper()}"], "label": r[f"A_{k.upper()}"], "saleV": _f(r["SV"])})
        for k in attrs:
            attrs[k].sort(key=lambda i: -i["saleV"])

        def _uniq(items):
            seen, out = set(), []
            for i in items:
                if i["key"] not in seen:
                    seen.add(i["key"]); out.append(i)
            return out
        st = [{"key": r["ST_CD"], "label": f"{r['ST_FULL_NM']} ({r['ST_CD']})", "zone": r["ZONE"],
               "reg": f"{r['ZONE']}|{r['REG']}", "area": f"{r['ZONE']}|{r['REG']}|{r['AREA']}", "state": r["STATE"],
               "rdc": r["RDC_NM"], "zoneRetail": r["ZONE_RETAIL"], "oldNew": r["OLD_NEW"], "saleV": _f(r["SV"])} for r in stores]
        return {
            "asOf": a,
            "stores": st,
            "areas": _uniq([{"key": x["area"], "label": f"{x['area'].split('|')[-1]} · {x['reg'].split('|')[-1]}",
                             "zone": x["zone"], "reg": x["reg"]} for x in st]),
            "rdcs": _uniq([{"key": x["rdc"], "label": x["rdc"]} for x in st if x["rdc"]]),
            "zoneRetails": _uniq([{"key": x["zoneRetail"], "label": x["zoneRetail"]} for x in st if x["zoneRetail"]]),
            "oldNew": _uniq([{"key": x["oldNew"], "label": x["oldNew"]} for x in st if x["oldNew"]]),
            "subs": _uniq([{"key": f"{r['SEG']}|{r['D']}|{r['SUB_DIV']}", "label": r["SUB_DIV"],
                            "div": f"{r['SEG']}|{r['D']}", "seg": r["SEG"]} for r in merch]),
            "mjs": [{"key": f"{r['SEG']}|{r['D']}|{r['SUB_DIV']}|{r['MAJ_CAT']}", "label": r["MAJ_CAT"],
                     "sub": f"{r['SEG']}|{r['D']}|{r['SUB_DIV']}", "div": f"{r['SEG']}|{r['D']}", "seg": r["SEG"],
                     "saleV": _f(r["SV"])} for r in merch],
            "attrs": attrs,
        }
    return _cached(("filter-options", asof), _ttl_snapshot(), lambda: _with_cur(_load))


def _deep_drill(level, key):
    if not level or key is None:
        return None
    param = DEEP_LEVELS[level][4]
    parts = str(key).split("|")
    if level == "REG":
        return {"zone": parts[0], "reg": key}
    if level == "AREA":
        return {"zone": parts[0], "reg": "|".join(parts[:2]), "area": key}
    if level in ("DIV", "SUB_DIV", "MAJ_CAT"):
        return _drill_params(level, key)
    return {param: key}


def _deep_latest_asof(cur, asof):
    if asof:
        return asof
    r = _rows(cur, f"SELECT MAX(AS_OF) A FROM V2RETAIL.BRONZE.MIS_CEO_ST_VAR_LOG WHERE STATUS = 'SUCCESS'")
    if not r or not r[0]["A"]:
        raise HTTPException(404, "The article-level data has not been built yet.")
    return _iso(r[0]["A"])


def _deep_parse(params):
    filters = {}
    for k in DEEP_FILTERS:
        v = params.get(k)
        if v not in (None, ""):
            filters[k] = _check_key(v, k) if k not in ("vendor", "fabric", "yarn", "fit", "season", "color", "size", "range_seg", "mrp_band") \
                else str(v).strip()[:120]
    if filters.get("store"):
        # A store is more specific than its geography - like the snapshot, ignore zone / region / area /
        # state then, so a stale zone in a saved link or report cannot blank the store.
        for k in ("zone", "reg", "area", "state"):
            filters.pop(k, None)
    return filters


@router.get("/deep")
def deep(level: str, level2: str = None, asof: str = None, win: str = "MTD", cmp: str = "LYSP", cohort: str = "ALL",
         sort: str = "saleV", desc: int = 1, limit: int = 100, offset: int = 0, q: str = None,
         zone: str = None, reg: str = None, area: str = None, state: str = None, rdc: str = None,
         zone_retail: str = None, oldnew: str = None, store: str = None, seg: str = None, div: str = None,
         sub: str = None, mj: str = None, gen: str = None, art: str = None, color: str = None, size: str = None,
         fabric: str = None, fit: str = None, vendor: str = None, mrp_band: str = None, season: str = None,
         range_seg: str = None, yarn: str = None, bulk: int = 0):
    """ANY level (store master or product master down to variant, or a product attribute), optionally crossed
    with a second level, inside ANY scope - top-N with paging, sorting and search, plus the scope total."""
    level = _check_choice(level, list(DEEP_LEVELS), "level")
    level2 = _check_choice(level2, list(DEEP_LEVELS), "level2") if level2 else None
    win, cmp_, cohort = _common(win, cmp, cohort)
    if sort not in DEEP_SORTS:
        sort = "saleV"
    # Screens page 100 at a time; an Excel export asks once for up to 50,000 (bulk=1).
    limit = max(1, min(int(limit or 100), 50000 if bulk else 5000))
    offset = max(0, int(offset or 0))
    search = (q or "").strip()[:60] or None
    filters = _deep_parse(locals())

    def _load(cur):
        a = _deep_latest_asof(cur, _check_date(asof))
        days = (date.fromisoformat(a) - _window_start(a, win)).days + 1
        keys, frm, grp, p = _deep_sql(level, level2, filters, cohort, search)
        p.update({"asof": a, "win": win})
        meas = _deep_measures(win, cmp_)
        # The scope total ignores the search box - search narrows the rows, never the KPI strip or row shares.
        _, frm_t, _, p_t = _deep_sql(level, level2, filters, cohort, None)
        p_t.update({"asof": a, "win": win})
        tot = _rows(cur, f"SELECT {meas}{frm_t}", p_t)
        total = _deep_row(tot[0], cmp_, days, a) if tot else None
        order = f"{DEEP_SORT_SQL[sort]} {'DESC' if desc else 'ASC'} NULLS LAST, K1"
        rows = _rows(cur, f"SELECT g.*, COUNT(*) OVER () N_ROWS FROM (SELECT {keys}, {meas}{frm} GROUP BY {grp}) g "
                          f"ORDER BY {order} LIMIT {int(limit)} OFFSET {int(offset)}", p)
        n_rows = int(rows[0]["N_ROWS"]) if rows else (0 if offset == 0 else int(
            _rows(cur, f"SELECT COUNT(*) N FROM (SELECT {keys}{frm} GROUP BY {grp})", p)[0]["N"]))
        out = []
        tv = total["saleV"] if total else None
        for r in rows:
            m = _deep_row(r, cmp_, days, a, tv)
            m.update({"key": r["K1"], "label": r["L1"], "drill": _deep_drill(level, r["K1"])})
            if level2:
                m.update({"key2": r["K2"], "label2": r["L2"], "drill2": _deep_drill(level2, r["K2"])})
            out.append(m)
        out.sort(key=lambda m: (m.get(sort) is None, -(m.get(sort) or 0) if desc else (m.get(sort) or 0)))
        return {"asOf": a, "level": level, "level2": level2, "win": win, "cmp": cmp_, "cohort": cohort,
                "cmpLabel": CMPS[cmp_][1], "days": days, "filters": filters, "total": total,
                "rowCount": n_rows, "offset": offset, "rows": out,
                "note": "Plan is set at category level - below it the compare is LYSP." if cmp_ == "PLAN" else None}
    key = ("deep", level, level2, asof, win, cmp_, cohort, tuple(sorted(filters.items())), search, sort, desc, limit, offset)
    return _cached(key, _ttl_snapshot(), lambda: _with_cur(_load))


def _window_start(a, win):
    d = date.fromisoformat(a)
    return {"TD": d, "MTD": d.replace(day=1),
            "QTR": date(d.year, ((d.month - 1) // 3) * 3 + 1, 1),
            "YTD": date(d.year if d.month >= 4 else d.year - 1, 4, 1),
            "L7D": d - timedelta(days=6), "L30D": d - timedelta(days=29)}[win]


@router.get("/article/{art}")
def article_card(art: str, asof: str = None, win: str = "MTD", cmp: str = "LYSP",
                 zone: str = None, reg: str = None, area: str = None, state: str = None, store: str = None):
    """Article Card: who the variant is (product master), how it sells and sits in stock, where (best / worst
    stores), and its siblings in the same style by colour and by size."""
    if not re.match(r"^\d{6,20}$", str(art)):
        raise HTTPException(400, "Article number must be digits")
    win, cmp_, _ = _common(win, cmp, "ALL")
    geo = {k: v for k, v in {"zone": zone, "reg": reg, "area": area, "state": state, "store": store}.items() if v}

    def _load(cur):
        pm = _rows(cur, f"""SELECT * FROM {PM_DEDUP} x WHERE x.AN = %(a)s""", {"a": int(art)})
        if not pm:
            raise HTTPException(404, f"Article {art} is not in the product master")
        pm = pm[0]
        base = dict(level="STORE", asof=asof, win=win, cmp=cmp_, cohort="ALL", sort="saleV", desc=1, limit=5000, offset=0, q=None)
        stores = deep(**base, **geo, art=art)
        total = stores["total"]
        gen_no = _rows(cur, f"SELECT MAX(GEN_ART_NUMBER) G FROM {STVAR_TBL} WHERE ARTICLE_NUMBER = %(a)s", {"a": int(art)})
        g = gen_no[0]["G"] if gen_no else None
        by_color = deep(**{**base, "level": "COLOR"}, **geo, gen=g)["rows"] if g else []
        by_size = deep(**{**base, "level": "SIZE"}, **geo, gen=g)["rows"] if g else []
        srows = stores["rows"]
        selling = [r for r in srows if r["saleQ"] > 0]
        return {"asOf": stores["asOf"], "win": win, "cmp": cmp_, "cmpLabel": CMPS[cmp_][1], "scope": geo,
                "article": {"number": art, "description": pm.get("ARTICLE_DESCRIPTION"), "genArticle": g,
                            "genDescription": pm.get("GEN_ARTICLE_DESC"), "color": pm.get("CLR"), "size": pm.get("SZ"),
                            "mrp": _num(pm.get("MRP")), "vendor": pm.get("VENDOR_NAME"), "fabric": pm.get("M_FAB"),
                            "fit": pm.get("M_FIT"), "season": pm.get("SSN"), "rangeSegment": pm.get("RANGE_SEGMENT"),
                            "created": _iso(pm.get("ARTICLE_CREATION_DATE"))},
                "total": total,
                "bestStores": selling[:10],
                "worstStores": sorted([r for r in srows if r["stkQ"] > 0], key=lambda r: (r["sellThru"] or 0))[:10],
                "stockNoSale": [r for r in srows if r["stkQ"] > 0 and r["saleQ"] <= 0][:20],
                "styleByColor": by_color, "styleBySize": by_size}
    return _cached(("article", art, asof, win, cmp_, tuple(sorted(geo.items()))), _ttl_snapshot(), lambda: _with_cur(_load))


# ══════════════════════════════════════════════════════════════════════════════
# P4 — My Reports (saved table definitions)
# ══════════════════════════════════════════════════════════════════════════════
VIEW_TBL = "V2RETAIL.BRONZE.MIS_CEO_VIEW"
REPORT_FIELDS = ["saleV", "saleQ", "cmpV", "deltaV", "growth", "lflGrowth", "planAch", "gmPct", "gmBps", "discPct",
                 "discBps", "psf", "cover", "stkV", "excessV", "nosaleV", "stores", "share", "stockGapV", "demandGapV",
                 # Phase D: article measures (filled when the rows come from the store x variant table)
                 "stkQ", "sellThru", "ros", "storesSelling", "storesStocked", "variants", "ageDays"]


def _user(v):
    return re.sub(r"[^A-Za-z0-9_.@\-]", "", str(v or "unknown"))[:60]


def _clean_def(d):
    """A report definition, validated field by field - nothing unknown is stored."""
    d = d or {}
    level = d.get("level")
    if level not in GEO_LEVELS + MERCH_LEVELS and level not in DEEP_LEVELS:
        raise HTTPException(400, "Pick what the rows are (zones, regions, stores, divisions, styles, colours ...).")
    fields = [f for f in (d.get("fields") or []) if f in REPORT_FIELDS]
    if not fields:
        raise HTTPException(400, "Pick at least one KPI column.")
    raw = d.get("scope") or {}
    scope = {k: (_check_key(raw.get(k), k) if raw.get(k) else None) for k in SCOPE_KEYS}
    deep_scope = {k: v for k, v in _deep_parse(raw).items() if k not in SCOPE_KEYS}
    snapshot = level in GEO_LEVELS + MERCH_LEVELS and not deep_scope and not (scope.get("store") and level not in ("SEG", "DIV"))
    if snapshot:
        _nodes(**scope)                                        # refuses a scope the snapshot does not carry
    # Anything the category snapshot cannot answer runs on the store x variant table (Phase D).
    return {"level": level, "fields": fields[:20], "scope": {**scope, **deep_scope}, "source": "snapshot" if snapshot else "deep",
            "followFilters": bool(d.get("followFilters")),
            "win": d.get("win") if d.get("win") in WINDOWS else "MTD",
            "cmp": d.get("cmp") if d.get("cmp") in CMPS else "LYSP",
            "cohort": d.get("cohort") if d.get("cohort") in COHORTS else "ALL",
            "sortBy": d.get("sortBy") if d.get("sortBy") in REPORT_FIELDS else "saleV",                
            "descending": d.get("descending") is not False,
            "topN": max(0, min(int(d.get("topN") or 0), 5000))}


def _view_out(r):
    import json as _json
    return {"id": r["VIEW_ID"], "name": r["NAME"], "owner": r["OWNER"], "shared": bool(r["SHARED"]),
            "def": _json.loads(r["DEF_JSON"]), "updatedAt": _iso(r.get("UPDATED_AT"))}


@router.get("/views")
def views_list(user: str = None):
    u = _user(user)
    conn = _conn()
    try:
        rows = _rows(conn.cursor(), f"""SELECT * FROM {VIEW_TBL} WHERE OWNER = %(u)s OR SHARED
                                        ORDER BY IFF(OWNER = %(u)s, 0, 1), NAME""", {"u": u})
    finally:
        conn.close()
    return {"fields": REPORT_FIELDS, "views": [_view_out(r) for r in rows]}


@router.post("/views")
def views_save(body: dict = Body(...)):
    """Create, or (with id) update a report the user owns. Explicit Save only - nothing autosaves."""
    import json as _json
    import uuid as _uuid
    u = _user(body.get("user"))
    name = str(body.get("name") or "").strip()[:80]
    if not name:
        raise HTTPException(400, "Name the report.")
    d = _clean_def(body.get("def"))
    vid = body.get("id")
    conn = _conn(read=False)
    try:
        cur = conn.cursor()
        if vid:
            if not re.match(r"^[0-9a-f-]{36}$", str(vid)):
                raise HTTPException(400, "Invalid report id")
            cur.execute(f"""UPDATE {VIEW_TBL} SET NAME = %(n)s, SHARED = %(s)s, DEF_JSON = %(d)s, UPDATED_AT = CURRENT_TIMESTAMP()
                            WHERE VIEW_ID = %(id)s AND OWNER = %(u)s""",
                        {"n": name, "s": bool(body.get("shared")), "d": _json.dumps(d), "id": vid, "u": u})
            if not cur.rowcount:
                raise HTTPException(403, "Only the owner can change this report - save a copy instead.")
        else:
            vid = str(_uuid.uuid4())
            cur.execute(f"""INSERT INTO {VIEW_TBL} (VIEW_ID, NAME, OWNER, SHARED, DEF_JSON, CREATED_AT, UPDATED_AT)
                            SELECT %(id)s, %(n)s, %(u)s, %(s)s, %(d)s, CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP()""",
                        {"id": vid, "n": name, "u": u, "s": bool(body.get("shared")), "d": _json.dumps(d)})
        r = _rows(cur, f"SELECT * FROM {VIEW_TBL} WHERE VIEW_ID = %(id)s", {"id": vid})
    finally:
        conn.close()
    return _view_out(r[0])


@router.delete("/views/{view_id}")
def views_delete(view_id: str, user: str = None):
    if not re.match(r"^[0-9a-f-]{36}$", view_id):
        raise HTTPException(400, "Invalid report id")
    conn = _conn(read=False)
    try:
        cur = conn.cursor()
        cur.execute(f"DELETE FROM {VIEW_TBL} WHERE VIEW_ID = %(id)s AND OWNER = %(u)s", {"id": view_id, "u": _user(user)})
        if not cur.rowcount:
            raise HTTPException(403, "Only the owner can delete this report.")
    finally:
        conn.close()
    return {"ok": True}


@router.post("/rebuild")
def rebuild(body: dict = Body(default={})):
    """Build (or re-build) one AS_OF now. Runs the same procedure as the 06:00 task, forced."""
    a = _check_date((body or {}).get("asof"))
    who = re.sub(r"[^A-Za-z0-9_.@\-]", "", str((body or {}).get("user") or "unknown"))[:60]
    conn = _conn(read=False)
    try:
        cur = conn.cursor()
        t0 = time.time()
        cur.execute(f"CALL {BUILD_PROC}(%(a)s, TRUE, %(by)s)", {"a": a, "by": f"MANUAL:{who}"})
        msg = cur.fetchone()[0]
    finally:
        conn.close()
    _cache_clear()
    ok = str(msg).startswith("SUCCESS")
    if not ok:
        raise HTTPException(500, f"Snapshot build did not succeed: {msg}")
    return {"ok": True, "message": msg, "seconds": round(time.time() - t0, 1)}


@router.post("/scheduled-build")
def scheduled_build(body: dict = Body(default={})):
    """The daily build, for the Dump Scheduler: the category snapshot, then the store x variant table.
    NOT forced - like the nightly task it was moved from: the snapshot returns WAITING until the day's
    sale and stock loads have landed (the scheduler retries) and SKIPs a day already built. `force`
    rebuilds anyway (the schedule's Run-now)."""
    force = bool((body or {}).get("force"))
    who = re.sub(r"[^A-Za-z0-9_.@\-]", "", str((body or {}).get("user") or "scheduler"))[:60]
    trig = f"SCHEDULER:{who}"
    conn = _conn(read=False)
    try:
        cur = conn.cursor()
        t0 = time.time()
        cur.execute(f"CALL {BUILD_PROC}(NULL, %(f)s, %(t)s)", {"f": force, "t": trig})
        snap = str(cur.fetchone()[0])
        t1 = time.time()
        detail = None
        if snap.startswith("SUCCESS") or snap.startswith("SKIP"):
            # NULL = the newest successful snapshot day; skips when that day's detail is already built.
            cur.execute("CALL V2RETAIL.BRONZE.SP_MIS_CEO_BUILD_ST_VAR(NULL, %(f)s, %(t)s)", {"f": force, "t": trig})
            detail = str(cur.fetchone()[0])
    finally:
        conn.close()
    _cache_clear()
    state = ("waiting" if snap.startswith("WAITING") else
             "failed" if snap.startswith("FAILED") or (detail and not (detail.startswith("SUCCESS") or detail.startswith("SKIP"))) else "done")
    return {"state": state, "snapshot": snap, "detail": detail,
            "snapshotSeconds": round(t1 - t0, 1), "detailSeconds": round(time.time() - t1, 1)}


@router.get("/tieout")
def tieout(asof: str = None, samples: int = 5):
    """Re-derive the headline from the RAW facts by a separate path and compare with the snapshot.
    Sale / GM / discount MTD at company, each zone and N sample stores; store stock D-1; store count."""
    samples = max(1, min(int(samples or 5), 20))
    a = _resolve_asof(asof)
    conn = _conn()
    try:
        cur = conn.cursor()
        d = date.fromisoformat(a)
        m0 = d.replace(day=1).isoformat()
        uni = f"(SELECT TRIM(ST_CD) ST_CD, TRIM(ZONE) ZONE FROM {STORE_TBL} WHERE ST_TYP = 'STORE' AND ST_STAT = 'ACT')"
        raw = _rows(cur, f"""
            SELECT COALESCE(u.ZONE, 'NA') ZONE, TRIM(f.ST_CD) ST_CD,
                   SUM(f.SALE_V) SALE_V, SUM(f.GM_V) GM_V, SUM(f.DISCOUNT_V) DISC_V
              FROM {SALE_TBL} f JOIN {uni} u ON u.ST_CD = TRIM(f.ST_CD)
             WHERE f.DT BETWEEN %(m0)s AND %(a)s GROUP BY 1, 2""", {"m0": m0, "a": a})
        stk = _rows(cur, f"""
            SELECT SUM(s.STOCK_V) STK_V FROM {STOCK_TBL} s JOIN {uni} u ON u.ST_CD = TRIM(s.ST_CD)
             WHERE s.DT = %(a)s AND s.KPI IN ('0001', '0006')""", {"a": a})
        snap = _rows(cur, f"""
            SELECT GEO_LEVEL, GEO_KEY, SALE_V, GM_V, DISC_V, STK_V, N_STORES FROM {KPI_TBL}
             WHERE AS_OF = %(a)s AND WIN = 'MTD' AND COHORT = 'ALL' AND MERCH_LEVEL = 'ALL'
               AND GEO_LEVEL IN ('COMPANY', 'ZONE', 'STORE')""", {"a": a})
        nuni = _rows(cur, f"SELECT COUNT(*) N FROM {uni} x")[0]["N"]
    finally:
        conn.close()

    sv = {(r["GEO_LEVEL"], r["GEO_KEY"]): r for r in snap}
    checks = []

    def _chk(name, raw_v, snap_v, tol=1.0):
        diff = _f(snap_v) - _f(raw_v)
        checks.append({"check": name, "raw": _f(raw_v), "snapshot": _f(snap_v), "diff": round(diff, 2),
                       "pass": abs(diff) <= tol})

    tot = {k: sum(_f(r[k]) for r in raw) for k in ("SALE_V", "GM_V", "DISC_V")}
    comp = sv.get(("COMPANY", "ALL"), {})
    for k in ("SALE_V", "GM_V", "DISC_V"):
        _chk(f"Company MTD {k}", tot[k], comp.get(k))
    zones = {}
    for r in raw:
        zones.setdefault(r["ZONE"], 0.0)
        zones[r["ZONE"]] += _f(r["SALE_V"])
    for z, v in sorted(zones.items()):
        _chk(f"Zone {z} MTD SALE_V", v, sv.get(("ZONE", z), {}).get("SALE_V"))
    for r in sorted(raw, key=lambda r: -_f(r["SALE_V"]))[:samples]:
        _chk(f"Store {r['ST_CD']} MTD SALE_V", r["SALE_V"], sv.get(("STORE", r["ST_CD"]), {}).get("SALE_V"))
    _chk("Company store stock D-1 (0001+0006)", stk[0]["STK_V"] if stk else 0, comp.get("STK_V"))
    checks.append({"check": "Active store universe", "raw": nuni,
                   "snapshot": len([1 for (lvl, _), _r in sv.items() if lvl == "STORE"]),
                   "diff": None, "pass": None,
                   "note": "Snapshot counts stores with any sale / stock / plan row; the universe also "
                           "holds stores with none of the three."})
    return {"asOf": a, "window": f"{m0}..{a}", "pass": all(c["pass"] is not False for c in checks),
            "checks": checks}


@router.post("/cache/clear")
def cache_clear():
    _cache_clear()
    return {"ok": True}
