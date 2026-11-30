"""Snowflake MIS — ST-MJ GAP DASHBOARD (mounted at /sf-stmj-gap).

THE EXCEL THIS REPLACES
-----------------------
MRST-LINE-ITEM-WISE-DASHBOARD-REPORT.xlsb (asked for 19-Nov-2026). Its RUN macro (NEW_DASH /
NEW_DASH_2) opens the day's ST-MJ report, and for every gap column:
  1. filters the ST-MJ rows on the column's source field and threshold (row 4 / row 5 of the sheet),
  2. ALSO filters CM_BGT_DISP_Q > 0 - only categories the store has a display budget for this
     month count at all,
  3. pivots the surviving rows to a COUNT per store (sheet TEMPLATE) or per maj-cat (sheet ST-MAJ).
The "DRAG" columns beside each block are that count / TTL-MJ, and the TTL row is in thousands.
So every number on the sheet answers "how many of this store's budgeted categories are in this
problem bucket", and double-clicking one opened the source file filtered to exactly those rows.

WHAT IS BUILT, AND FROM WHERE
-----------------------------
The six gap blocks of the CURRENT sheet (TEMPLATE, Sep-2026), all of which VW_MIS_ST_MJ carries:

  block            Excel source        here                              buckets (strict, as Excel)
  STR (L-7D)       AVG_STR_7D          W_L7D__STR          (days)        < 15 , > 90
  STR (L-30D)      AVG_STR_30D         W_L30D__STR         (days)        < 15 , > 90
  PSF-ACH (L-7D)   7D-S-PSF-ACH        Z_L7D__GP_PSF_ACH_PCT  (0-100)    > 130 , < 70
  PSF-ACH (L-30D)  30D-S-PSF-ACH       Z_L30D__GP_PSF_ACH_PCT (0-100)    > 130 , < 70
  SALE ACH % Q/V   PD-MTD-ACH%         H_MTD__MTD_SALE_ACH_QTY/VAL_PCT   > 150 , < 70
  H/V  TD-L7D,     H/V                 Z_TD_L7D__HV, Z_L7D_L30D__HV      H / HH / V / VV / NA
       L7D-L30D

Decisions taken with the requester (19-Nov-2026): Sale ACH is shown for BOTH qty and value, H/V
for BOTH label pairs, and PSF-ACH is the GP PSF vs floor GP PSF ratio the view already has (the
one the H/V algo is built on) - so its header says GP-PSF, not S-PSF, and nobody is misled.

Not built: the older ST-MAJ sheet's BGT-STR, fill-rate, OPT and contribution blocks - VW_MIS_ST_MJ
has no such columns. That sheet also counted L-OPT-CONT under three different headers and copied
the MJ H/V counts into its SZ / MVGR / FAB / VND blocks; neither is reproduced.

ONE ENGINE, NOT A SECOND COPY OF THE FORMULAS
---------------------------------------------
The rows come from sf_mis_report.build_sql, run on the SAVED 'st-mj' definition (its filters,
ART_TYPE scope and store conditions) cut down to only the measures above. So a count here is a
count of exactly the values the ST-MJ report shows; change how the report computes STR and this
follows. VW_MIS_ST_MJ itself is never read - it recomputes every sale window on each read and
does not return inside an interactive timeout.

GROUPED BY STORE x CATEGORY ONLY. SEG / DIV come off the article in the engine, so grouping by them
splits one store x category over two rows (see DTW in sf_mis_report) and would count it twice. The
hierarchy is attached afterwards from the category master, one fixed row per category.

ONE FETCH, MANY VIEWS
---------------------
The budgeted rows (display budget > 0, ~100k) are fetched once per as-of day and held in memory.
Store, category, zone and region views, the drill-down to rows and the workbook are all cut from
that one copy in Python, so switching views or clicking a count never re-runs the query, and all
of them always agree with each other.
"""
import io
import logging
import os
import threading
import time
from datetime import date, datetime, timedelta
from typing import Dict, List, Optional

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from . import sf_var_combined as base
from . import sf_mis_report as mis

logger = logging.getLogger(__name__)
router = APIRouter()

SRC_SLUG = "st-mj"
# A built stock day is good until the next day lands (the auto-builder below replaces it then); a
# day's figures do not move once its copies are built. Refresh on the page forces a rebuild.
CACHE_TTL_S = int(os.getenv("STMJ_GAP_CACHE_TTL_S", "86400"))
AUTO_BUILD = os.getenv("STMJ_GAP_AUTO", "1") == "1"
AUTO_EVERY_S = int(os.getenv("STMJ_GAP_AUTO_EVERY_S", "900"))
QUERY_TIMEOUT_S = int(os.getenv("STMJ_GAP_TIMEOUT_S", "1500"))
DRILL_LIMIT = 5000


def _lt(x):
    return lambda v: v is not None and v < x


def _gt(x):
    return lambda v: v is not None and v > x


def _eq(s):
    return lambda v: v is not None and str(v).strip().upper() == s


# One entry per block. `buckets` = (key, header, predicate, shown as % too). Thresholds are the
# sheet's own row-4 filters; strict, as an AutoFilter "<15" is strict, and a blank never matches.
GAPS = [
    {"key": "STR_L7D", "group": "ST-MJ-0001-STR (GAP)", "title": "STR (L-7D)",
     "src": "W_L7D__STR", "unit": "days",
     "buckets": [("LT15", "< 15-D", _lt(15), True), ("GT90", "> 90-D", _gt(90), True)]},
    {"key": "STR_L30D", "group": "ST-MJ-0001-STR (GAP)", "title": "STR (L-30D)",
     "src": "W_L30D__STR", "unit": "days",
     "buckets": [("LT15", "< 15-D", _lt(15), True), ("GT90", "> 90-D", _gt(90), True)]},
    {"key": "PSF_L7D", "group": "ST-MJ-GP-PSF-ACH% (GAP)", "title": "GP-PSF-ACH% (L-7D)",
     "src": "Z_L7D__GP_PSF_ACH_PCT", "unit": "%",
     "buckets": [("GT130", ">130%", _gt(130), True), ("LT70", "<70%", _lt(70), True)]},
    {"key": "PSF_L30D", "group": "ST-MJ-GP-PSF-ACH% (GAP)", "title": "GP-PSF-ACH% (L-30D)",
     "src": "Z_L30D__GP_PSF_ACH_PCT", "unit": "%",
     "buckets": [("GT130", ">130%", _gt(130), True), ("LT70", "<70%", _lt(70), True)]},
    {"key": "ACH_Q", "group": "ST-MJ-SALE-ACH% (GAP)", "title": "SALE ACH % (MTD QTY)",
     "src": "H_MTD__MTD_SALE_ACH_QTY_PCT", "unit": "%",
     "buckets": [("GT150", ">150%", _gt(150), True), ("LT70", "<70%", _lt(70), True)]},
    {"key": "ACH_V", "group": "ST-MJ-SALE-ACH% (GAP)", "title": "SALE ACH % (MTD VAL)",
     "src": "H_MTD__MTD_SALE_ACH_VAL_PCT", "unit": "%",
     "buckets": [("GT150", ">150%", _gt(150), True), ("LT70", "<70%", _lt(70), True)]},
    {"key": "HV_TD_L7D", "group": "H/V-GAP", "title": "GP-PSF H/V (TD vs L-7D)",
     "src": "Z_TD_L7D__HV", "unit": "label",
     "buckets": [(k, k, _eq(k), k != "NA") for k in ("H", "HH", "V", "VV", "NA")]},
    {"key": "HV_L7D_L30D", "group": "H/V-GAP", "title": "GP-PSF H/V (L-7D vs L-30D)",
     "src": "Z_L7D_L30D__HV", "unit": "label",
     "buckets": [(k, k, _eq(k), k != "NA") for k in ("H", "HH", "V", "VV", "NA")]},
]
GAP_BY_KEY = {g["key"]: g for g in GAPS}

# The row's identity columns, in the order they are shown.
ID_COLS = ["ST_CD", "ST_NM", "ZONE", "REG", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"]
GRAINS = {
    "store":  ["ST_CD", "ST_NM", "ZONE", "REG"],
    "majcat": ["SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
    "div":    ["SEG", "DIV"],
    "region": ["ZONE", "REG"],
    "zone":   ["ZONE"],
}
GRAIN_LABEL = {"store": "Store", "majcat": "Category", "div": "Division", "region": "Region",
               "zone": "Zone"}
FILTER_COLS = set(ID_COLS)

_cache: Dict[str, dict] = {}
_locks: Dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def _ist_today():
    return (datetime.utcnow() + timedelta(hours=5, minutes=30)).date()


def _load_src_def(cur):
    cur.execute(f"SELECT DEF_JSON FROM {mis.DEF_TBL} WHERE SLUG = %s AND COALESCE(IS_DELETED, 0) = 0",
                (SRC_SLUG,))
    r = cur.fetchone()
    if not r:
        raise HTTPException(404, f"The saved MIS report '{SRC_SLUG}' was not found - the gap "
                                 f"report reads its filters and scope.")
    import json
    return json.loads(r[0]) if isinstance(r[0], str) else dict(r[0])


def _slim_def(saved, cm):
    """The saved ST-MJ definition, keeping what it MEANS (filters, scope, store conditions) and
    dropping every measure the gap report does not read."""
    return mis._clean_def({
        "group_by": ["ST_CD", "MAJ_CAT", "ST_NM", "ZONE", "REG"],
        "filters": saved.get("filters") or {},
        "dim_filters": saved.get("dim_filters") or [],
        "store_only_stock": bool(saved.get("store_only_stock", True)),
        "dc_only_stock": bool(saved.get("dc_only_stock", False)),
        "layout": "horizontal",
        # 0001 is required by the H/V labels (NA when the store holds none).
        "stock_tags": ["0001"],
        "dvs_measures": ["BGT_DISP_Q"], "dvs_months": [str(cm)],
        "dtw_measures": ["L7D__STR", "L30D__STR"],
        "flf_measures": ["L7D__GP_PSF_ACH_PCT", "L30D__GP_PSF_ACH_PCT",
                         "TD_L7D__HV", "L7D_L30D__HV"],
        "ach_measures": ["MTD_SALE_ACH_QTY_PCT", "MTD_SALE_ACH_VAL_PCT"],
    })


def _latest_day(cur):
    cur.execute(f"SELECT {mis._dtw_latest_day_sql()}")
    r = cur.fetchone()
    d = r[0] if r else None
    if isinstance(d, datetime):
        d = d.date()
    return d or (_ist_today() - timedelta(days=1))


def _num(v):
    if v is None or v == "":
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _fetch(as_of: Optional[str]):
    conn = base._conn()
    try:
        cur = conn.cursor()
        try:
            cur.execute(f"ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = {QUERY_TIMEOUT_S}")
        except Exception as e:  # best effort
            logger.warning("[stmj-gap] could not set statement timeout: %s", e)
        d = date.fromisoformat(as_of) if as_of else _latest_day(cur)
        cm = d.year * 100 + d.month
        defn = _slim_def(_load_src_def(cur), cm)
        sql, _keys, cols = mis.build_sql(defn, d.isoformat(), d.isoformat(),
                                         saved_conds=defn.get("col_filters"))
        disp = f"D_{cm}__BGT_DISP_Q"
        if disp not in cols:
            raise HTTPException(409, f"The display budget for {cm} is not loaded yet "
                                     f"(Disp vs Sale has no {cm} month) - CM_BGT_DISP_Q, the "
                                     f"base of every gap, cannot be read.")
        srcs = [g["src"] for g in GAPS]
        missing = [s for s in srcs if s not in cols]
        if missing:
            raise HTTPException(500, f"ST-MJ engine did not return {', '.join(missing)}")
        sel = ", ".join(f's."{c}"' for c in ["ST_CD", "ST_NM", "ZONE", "REG", "MAJ_CAT", disp] + srcs)
        q = (f"SELECT {sel}, cm.SEG, cm.DIV, cm.SUB_DIV FROM ({sql}) s "
             f"LEFT JOIN {mis._gnd_cat_map(False)} cm ON cm.K = UPPER(TRIM(s.MAJ_CAT)) "
             f"WHERE COALESCE(s.\"{disp}\", 0) > 0")
        t0 = time.time()
        cur.execute(q)
        names = [c[0] for c in cur.description]
        raw = cur.fetchall()
        logger.info("[stmj-gap] %s rows for %s in %.1fs", len(raw), d, time.time() - t0)
    finally:
        conn.close()

    num_cols = {g["src"] for g in GAPS if g["unit"] != "label"} | {disp}
    rows = []
    for r in raw:
        rec = dict(zip(names, r))
        o = {c: (str(rec.get(c)).strip() if rec.get(c) is not None else "") for c in ID_COLS}
        o["DISP_Q"] = _num(rec.get(disp))
        for g in GAPS:
            v = rec.get(g["src"])
            o[g["src"]] = _num(v) if g["src"] in num_cols else (str(v).strip() if v is not None else None)
        rows.append(o)
    return {"as_of": d.isoformat(), "month": cm, "rows": rows, "at": time.time()}


# THE BUILD RUNS IN THE BACKGROUND. Measured 19-Nov-2026: the engine query is ~200 s on AKS_WH_L
# (117 GB scanned - the same cost as running ST-MJ itself) and fetching 138k rows adds more, ~8 min
# end to end on a bad connection. No page should hold a request open that long, so /summary starts
# the build and answers "building"; the page polls. Keyed by the STOCK DAY it was built for, so a
# newly loaded day is simply a cache miss, and held for hours because a past day's figures do not
# move (Refresh forces a rebuild).
_latest = {"day": None, "at": 0.0}
_building: Dict[str, dict] = {}


def _resolve_day(as_of: Optional[str]) -> str:
    if as_of:
        return date.fromisoformat(as_of).isoformat()
    if _latest["day"] and time.time() - _latest["at"] < 300:
        return _latest["day"]
    conn = base._conn()
    try:
        d = _latest_day(conn.cursor()).isoformat()
    finally:
        conn.close()
    _latest.update(day=d, at=time.time())
    return d


def _build(day: str):
    st = _building[day]
    try:
        _cache[day] = _fetch(day)
        st.update(status="ready", error=None)
    except HTTPException as e:
        st.update(status="error", error=str(e.detail))
    except Exception as e:  # surfaced to the page, never swallowed
        logger.exception("[stmj-gap] build failed for %s", day)
        st.update(status="error", error=str(e)[:500])
    finally:
        st["ended"] = time.time()


def _state(as_of: Optional[str], refresh=False):
    """(data or None, status dict). Starts a background build when there is nothing usable."""
    day = _resolve_day(as_of)
    with _locks_guard:
        hit = _cache.get(day)
        fresh = hit and time.time() - hit["at"] < CACHE_TTL_S
        st = _building.get(day)
        running = st and st.get("status") == "building"
        if (refresh or not fresh) and not running:
            st = _building[day] = {"status": "building", "started": time.time(), "error": None}
            threading.Thread(target=_build, args=(day,), daemon=True,
                             name=f"stmj-gap-{day}").start()
            running = True
        if hit and not refresh:
            return hit, {"status": "ready", "day": day, "rebuilding": bool(running and not fresh)}
        if hit and refresh and running:
            return hit, {"status": "ready", "day": day, "rebuilding": True}
        return None, {"day": day, **(st or {}),
                      "elapsed": round(time.time() - (st or {}).get("started", time.time()))}


# ── AUTO BUILD: the day is ready before anyone opens the page ──────────────────────────────────
#
# Every 15 min: find the latest loaded stock day. If it is not built yet, check that BOTH stored
# copies the engine reads for STR / PSF-ACH / H/V (DTW = ST-MJ-TR, FLF = ST-FLR-TR) are already on
# that day - a build against yesterday's copies would count today's rows with yesterday's STR. If
# one lags, nudge its refresh (the same kick the daily stock load uses) and look again next tick;
# otherwise start the build. Also runs ~1 min after an ml-engine start, so a restart (which empties
# this in-memory cache) is back to ready within one build. Read-only: nothing is written to
# Snowflake by this module. Off with STMJ_GAP_AUTO=0.
_auto = {"last": None, "note": "", "at": 0.0}


def _copies_as_of(cur):
    out = {}
    for key in ("dtw", "flf"):
        tbl = mis._win_spec(key)[1]
        try:
            cur.execute(f"SELECT MAX(AS_OF) FROM {tbl}")
            v = cur.fetchone()[0]
            out[key] = v.date() if isinstance(v, datetime) else v
        except Exception:  # no copy yet
            out[key] = None
    return out


def _auto_tick():
    conn = base._conn()
    try:
        cur = conn.cursor()
        day = _latest_day(cur)
        _latest.update(day=day.isoformat(), at=time.time())
        hit = _cache.get(day.isoformat())
        st = _building.get(day.isoformat()) or {}
        if (hit and time.time() - hit["at"] < CACHE_TTL_S) or st.get("status") == "building":
            return
        lag = {k: v for k, v in _copies_as_of(cur).items() if v is None or v < day}
    finally:
        conn.close()
    if lag:
        for k in lag:
            mis._win_kick(k)
        _auto["note"] = f"waiting for {', '.join(k.upper() for k in lag)} copy to reach {day}"
        logger.info("[stmj-gap] auto: %s", _auto["note"])
        return
    _auto.update(last=day.isoformat(), note=f"auto build started for {day}")
    logger.info("[stmj-gap] auto: building %s", day)
    _state(day.isoformat())


def _auto_loop():
    time.sleep(60)  # let the app finish starting
    while True:
        try:
            _auto_tick()
        except Exception as e:  # never kill the loop
            logger.warning("[stmj-gap] auto tick failed: %s", e)
        _auto["at"] = time.time()
        time.sleep(AUTO_EVERY_S)


if AUTO_BUILD and not globals().get("_AUTO_STARTED"):
    _AUTO_STARTED = True
    threading.Thread(target=_auto_loop, daemon=True, name="stmj-gap-auto").start()


def _get(as_of: Optional[str]):
    data, st = _state(as_of)
    if data is None:
        if st.get("status") == "error":
            raise HTTPException(500, st.get("error") or "build failed")
        raise HTTPException(409, f"The gap data for {st['day']} is still being built "
                                 f"({st.get('elapsed', 0)} s so far) - try again in a minute.")
    return data


def _apply_filters(rows, filters):
    if not filters:
        return rows
    f = {k: {str(x).strip().upper() for x in v} for k, v in filters.items()
         if k in FILTER_COLS and v}
    if not f:
        return rows
    return [r for r in rows if all(str(r.get(k, "")).upper() in vals for k, vals in f.items())]


def _columns():
    """Flat column spec of the summary: per block TTL, each bucket count, each bucket %."""
    out = []
    for g in GAPS:
        out.append({"id": f"{g['key']}|TTL", "gap": g["key"], "bucket": None, "kind": "ttl",
                    "label": "TTL-MJ"})
        for bk, lab, _p, _pct in g["buckets"]:
            out.append({"id": f"{g['key']}|{bk}", "gap": g["key"], "bucket": bk, "kind": "cnt",
                        "label": lab})
        for bk, lab, _p, pct in g["buckets"]:
            if pct:
                out.append({"id": f"{g['key']}|{bk}|%", "gap": g["key"], "bucket": bk,
                            "kind": "pct", "label": f"{lab} %"})
    return out


def _aggregate(rows, grain):
    keys = GRAINS[grain]
    groups: Dict[tuple, dict] = {}
    tot = {"n": 0, "c": {}, "blank": {}}
    for r in rows:
        k = tuple(r.get(c, "") for c in keys)
        gp = groups.get(k)
        if gp is None:
            gp = groups[k] = {"n": 0, "c": {}}
        gp["n"] += 1
        tot["n"] += 1
        for g in GAPS:
            v = r.get(g["src"])
            if v is None or v == "":
                tot["blank"][g["key"]] = tot["blank"].get(g["key"], 0) + 1
            for bk, _lab, pred, _pct in g["buckets"]:
                if pred(v):
                    cid = f"{g['key']}|{bk}"
                    gp["c"][cid] = gp["c"].get(cid, 0) + 1
                    tot["c"][cid] = tot["c"].get(cid, 0) + 1

    def line(n, c):
        vals = []
        for col in _columns():
            if col["kind"] == "ttl":
                vals.append(n)
            elif col["kind"] == "cnt":
                vals.append(c.get(col["id"], 0))
            else:
                cnt = c.get(f"{col['gap']}|{col['bucket']}", 0)
                vals.append(round(cnt / n, 4) if n else 0)
        return vals

    out = [{"key": list(k), "values": line(v["n"], v["c"])} for k, v in groups.items()]
    out.sort(key=lambda x: (-x["values"][0], x["key"]))
    return out, {"key": ["TTL"] + [""] * (len(keys) - 1), "values": line(tot["n"], tot["c"])}, tot["blank"]


class SummaryReq(BaseModel):
    as_of: Optional[str] = None
    grain: str = "store"
    filters: Optional[Dict[str, List[str]]] = None
    refresh: bool = False


class RowsReq(BaseModel):
    as_of: Optional[str] = None
    grain: str = "store"
    key: Optional[List[str]] = None        # the group's key values; None / TTL = every row
    gap: Optional[str] = None              # None = every budgeted row of the group (the TTL cell)
    bucket: Optional[str] = None
    filters: Optional[Dict[str, List[str]]] = None


def _grain(g):
    if g not in GRAINS:
        raise HTTPException(400, f"grain must be one of {', '.join(GRAINS)}")
    return g


@router.get("/meta")
def stmj_gap_meta():
    return {"gaps": [{"key": g["key"], "group": g["group"], "title": g["title"], "src": g["src"],
                      "unit": g["unit"],
                      "buckets": [{"key": b[0], "label": b[1], "pct": b[3]} for b in g["buckets"]]}
                     for g in GAPS],
            "grains": [{"key": k, "label": GRAIN_LABEL[k], "cols": v} for k, v in GRAINS.items()],
            "source": SRC_SLUG}


@router.post("/summary")
def stmj_gap_summary(req: SummaryReq):
    grain = _grain(req.grain)
    data, st = _state(req.as_of, refresh=req.refresh)
    if data is None:
        if st.get("status") == "error":
            # Cleared so the next call retries instead of repeating a stale failure for ever.
            _building.pop(st["day"], None)
            raise HTTPException(500, st.get("error") or "build failed")
        return {"status": "building", "as_of": st["day"], "elapsed": st.get("elapsed", 0)}
    rows = _apply_filters(data["rows"], req.filters)
    groups, total, blank = _aggregate(rows, grain)
    # Values offered by the page's filters, off the full set so a filter never hides its own options.
    opts = {c: sorted({r[c] for r in data["rows"] if r.get(c)}) for c in ("ZONE", "REG", "SEG", "DIV")}
    return {"status": "ready", "rebuilding": st.get("rebuilding", False),
            "as_of": data["as_of"], "month": data["month"], "grain": grain,
            "key_cols": GRAINS[grain], "columns": _columns(), "total": total, "groups": groups,
            "blank": blank, "rows": len(rows), "options": opts,
            "cached_at": datetime.fromtimestamp(data["at"]).isoformat(timespec="seconds")}


def _drill(data, req: RowsReq):
    rows = _apply_filters(data["rows"], req.filters)
    keys = GRAINS[_grain(req.grain)]
    if req.key and req.key[0] != "TTL":
        want = [str(x) for x in req.key]
        rows = [r for r in rows if [r.get(c, "") for c in keys] == want]
    if req.gap:
        g = GAP_BY_KEY.get(req.gap)
        if not g:
            raise HTTPException(400, f"unknown gap {req.gap}")
        b = next((b for b in g["buckets"] if b[0] == req.bucket), None)
        if not b:
            raise HTTPException(400, f"unknown bucket {req.bucket} for {req.gap}")
        rows = [r for r in rows if b[2](r.get(g["src"]))]
    return rows


ROW_COLS = ID_COLS + ["DISP_Q"] + [g["src"] for g in GAPS]


@router.post("/rows")
def stmj_gap_rows(req: RowsReq):
    data = _get(req.as_of)
    rows = _drill(data, req)
    rows.sort(key=lambda r: (r["ST_CD"], r["SEG"], r["DIV"], r["SUB_DIV"], r["MAJ_CAT"]))
    return {"as_of": data["as_of"], "columns": ROW_COLS, "total": len(rows),
            "rows": [[r.get(c) for c in ROW_COLS] for r in rows[:DRILL_LIMIT]],
            "truncated": len(rows) > DRILL_LIMIT}


# ── WORKBOOK ─────────────────────────────────────────────────────────────────────────────────────
#
# The TEMPLATE sheet's own shape: a title line, then group / block / count-or-% / bucket header
# rows, the TTL row (in thousands, as the sheet shows it) and one line per group. Store-wise and
# category-wise are both written, plus the budgeted rows themselves - the Excel's double-click
# opened the source file filtered to a cell's rows; an AutoFilter on DATA is the same act.
def _write_summary(wb, ws, fm, data, grain, filters):
    rows = _apply_filters(data["rows"], filters)
    groups, total, _blank = _aggregate(rows, grain)
    keys = GRAINS[grain]
    cols = _columns()
    nk = len(keys)
    ws.write(0, 0, f"ST-MJ LINE-ITEM GAP DASHBOARD - {GRAIN_LABEL[grain].upper()} WISE - "
                   f"AS AT {data['as_of']}  (base: CM_BGT_DISP_Q {data['month']} > 0)", fm["title"])
    # header rows 2..5
    c0 = nk
    i = 0
    while i < len(cols):
        g = GAP_BY_KEY[cols[i]["gap"]]
        span = [c for c in cols if c["gap"] == g["key"]]
        n = len(span)
        ws.merge_range(3, c0 + i, 3, c0 + i + n - 1, g["title"], fm["blk"]) if n > 1 else ws.write(3, c0 + i, g["title"], fm["blk"])
        cnt = [c for c in span if c["kind"] != "pct"]
        pct = [c for c in span if c["kind"] == "pct"]
        if len(cnt) > 1:
            ws.merge_range(4, c0 + i, 4, c0 + i + len(cnt) - 1, "ST-MJ-CNT", fm["sub"])
        else:
            ws.write(4, c0 + i, "ST-MJ-CNT", fm["sub"])
        if pct:
            j = c0 + i + len(cnt)
            if len(pct) > 1:
                ws.merge_range(4, j, 4, j + len(pct) - 1, "ST-MJ-CNT%", fm["sub"])
            else:
                ws.write(4, j, "ST-MJ-CNT%", fm["sub"])
        for k, c in enumerate(span):
            ws.write(5, c0 + i + k, c["label"].replace(" %", ""), fm["hdr"])
        i += n
    # Group line spans every block of the group (STR L-7D and L-30D sit under one STR (GAP)).
    j = 0
    while j < len(cols):
        grp = GAP_BY_KEY[cols[j]["gap"]]["group"]
        e = j
        while e + 1 < len(cols) and GAP_BY_KEY[cols[e + 1]["gap"]]["group"] == grp:
            e += 1
        if e > j:
            ws.merge_range(2, c0 + j, 2, c0 + e, grp, fm["grp"])
        else:
            ws.write(2, c0 + j, grp, fm["grp"])
        j = e + 1
    for k, c in enumerate(keys):
        ws.merge_range(2, k, 5, k, c.replace("_", "\n"), fm["hdr"])
    ws.set_row(3, 30)
    # TTL row in thousands, as the sheet shows it
    r = 6
    ws.write(r, 0, "TTL", fm["ttl"])
    for k in range(1, nk):
        ws.write(r, k, "", fm["ttl"])
    for j, (c, v) in enumerate(zip(cols, total["values"])):
        ws.write_number(r, c0 + j, v if c["kind"] == "pct" else v / 1000,
                        fm["ttl_pct"] if c["kind"] == "pct" else fm["ttl_k"])
    for gi, gp in enumerate(groups):
        rr = r + 1 + gi
        for k, kv in enumerate(gp["key"]):
            ws.write(rr, k, kv, fm["txt"])
        for j, (c, v) in enumerate(zip(cols, gp["values"])):
            ws.write_number(rr, c0 + j, v, fm["pct"] if c["kind"] == "pct" else fm["int"])
    ws.freeze_panes(7, nk)
    ws.autofilter(5, 0, r + len(groups), nk + len(cols) - 1)
    for k in range(nk):
        ws.set_column(k, k, 26 if keys[k] in ("ST_NM", "MAJ_CAT") else 10)
    ws.set_column(nk, nk + len(cols) - 1, 8.5)
    # % columns red when high: one rule per % column, as the sheet's own colour scale
    for j, c in enumerate(cols):
        if c["kind"] == "pct":
            ws.conditional_format(r + 1, c0 + j, r + len(groups), c0 + j,
                                  {"type": "2_color_scale", "min_color": "#FFFFFF",
                                   "max_color": "#F8696B"})


def _write_rows(ws, fm, data, filters):
    rows = _apply_filters(data["rows"], filters)
    hdr = ID_COLS + [f"CM_BGT_DISP_Q ({data['month']})"] + [f"{g['title']}\n{g['src']}" for g in GAPS]
    for j, h in enumerate(hdr):
        ws.write(0, j, h, fm["hdr"])
    ws.set_row(0, 45)
    for i, r in enumerate(rows, start=1):
        for j, c in enumerate(ID_COLS):
            ws.write(i, j, r.get(c, ""))
        ws.write(i, len(ID_COLS), r.get("DISP_Q"))
        for k, g in enumerate(GAPS):
            v = r.get(g["src"])
            if v is None:
                continue
            col = len(ID_COLS) + 1 + k
            if isinstance(v, float):
                ws.write_number(i, col, v, fm["dec"])
            else:
                ws.write(i, col, v)
    ws.freeze_panes(1, 2)
    ws.autofilter(0, 0, max(len(rows), 1), len(hdr) - 1)
    ws.set_column(0, len(hdr) - 1, 11)
    ws.set_column(1, 1, 24)
    ws.set_column(7, 7, 22)


@router.get("/export")
def stmj_gap_export(as_of: Optional[str] = None, with_rows: int = Query(1),
                    zone: Optional[str] = None, reg: Optional[str] = None,
                    seg: Optional[str] = None, div: Optional[str] = None):
    import xlsxwriter
    data = _get(as_of)
    filters = {k: [x for x in str(v).split(",") if x] for k, v in
               {"ZONE": zone, "REG": reg, "SEG": seg, "DIV": div}.items() if v}
    buf = io.BytesIO()
    wb = xlsxwriter.Workbook(buf, {"in_memory": True, "constant_memory": False})
    base_f = {"font_name": "Calibri", "font_size": 9, "border": 1}
    fm = {
        "title": wb.add_format({"bold": True, "font_size": 12}),
        "grp": wb.add_format({**base_f, "bold": True, "align": "center", "bg_color": "#FFE699"}),
        "blk": wb.add_format({**base_f, "bold": True, "align": "center", "valign": "vcenter",
                              "text_wrap": True, "bg_color": "#DDEBF7"}),
        "sub": wb.add_format({**base_f, "align": "center", "bg_color": "#F2F2F2"}),
        "hdr": wb.add_format({**base_f, "bold": True, "align": "center", "valign": "vcenter",
                              "text_wrap": True, "bg_color": "#D9D9D9"}),
        "ttl": wb.add_format({**base_f, "bold": True, "bg_color": "#FCE4D6"}),
        "ttl_k": wb.add_format({**base_f, "bold": True, "bg_color": "#FCE4D6", "num_format": "0.000"}),
        "ttl_pct": wb.add_format({**base_f, "bold": True, "bg_color": "#FCE4D6", "num_format": "0%"}),
        "txt": wb.add_format(base_f),
        "int": wb.add_format({**base_f, "num_format": "#,##0"}),
        "pct": wb.add_format({**base_f, "num_format": "0%"}),
        "dec": wb.add_format({"num_format": "0.00"}),
    }
    for grain, name in (("store", "ST-WISE"), ("majcat", "MJ-WISE"), ("region", "REGION-WISE")):
        _write_summary(wb, wb.add_worksheet(name), fm, data, grain, filters)
    if with_rows:
        _write_rows(wb.add_worksheet("ST-MJ-DATA"), fm, data, filters)
    notes = wb.add_worksheet("NOTES")
    lines = [
        "ST-MJ LINE-ITEM GAP DASHBOARD",
        f"As at {data['as_of']}. Source: the saved MIS report '{SRC_SLUG}' (its filters and ART_TYPE scope), "
        f"recomputed through the MIS engine - the same values VW_MIS_ST_MJ shows.",
        f"TTL-MJ = store x categories with CM_BGT_DISP_Q ({data['month']}) > 0. Every gap counts within that base.",
        "TTL row is in thousands; % = count / TTL-MJ of the row.",
        "",
    ] + [f"{g['title']}: {g['src']} - " + ", ".join(b[1] for b in g["buckets"]) for g in GAPS] + [
        "",
        "Thresholds are strict (< and >), as the Excel AutoFilter. A blank value is never counted in a bucket.",
        "PSF-ACH is ST-MJ GP PSF / its floor's GP PSF x 100 (0 when the floor has none) - the ratio the H/V label uses.",
        "H/V: VV both windows <=50; HH either >=150; H either 130-150; V either 50-70; NA otherwise or no 0001 stock.",
        "ST-MJ-DATA holds every counted row - filter it to see the rows behind any cell.",
    ]
    for i, t in enumerate(lines):
        notes.write(i, 0, t)
    notes.set_column(0, 0, 140)
    wb.close()
    buf.seek(0)
    fname = f"ST-MJ-GAP-DASHBOARD-{data['as_of']}.xlsx"
    return StreamingResponse(buf, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                             headers={"Content-Disposition": f'attachment; filename="{fname}"'})
