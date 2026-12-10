"""Day Wise Trend - the stored day-wise stage ("add one day, not thirty").

WHY THIS EXISTS
---------------
Every Day Wise Trend (-TR) dump reads 30-31 days of BRONZE.DAY_WISE_ST_VAR_SALE / _STOCK (the
stock fact is ~32M rows a day) and groups them to its grain x day before pivoting the days into
columns (sf_day_trend._build, "TWO STAGES PER FACT"). Tomorrow's dump re-reads 30 of those 31 days
unchanged. This module keeps stage 1 - the grain x day aggregates - in a table per grain ("shape")
and on each run computes only the days whose inputs moved, so a daily dump reads one new day of the
facts instead of thirty.

SAME NUMBERS BY CONSTRUCTION
----------------------------
The stored rows are the output of the stage-1 query TEXT itself (sf_day_trend builds it; nothing is
re-implemented here), run for some days at a time. Stage 1 groups by day, so a day's rows depend
only on that day's facts and on the lookups the query joins. A stored day is therefore kept only
while ALL of these still hold, and recomputed otherwise:

* FACT  - the day's HASH_AGG(*) over the fact table is the one it was built from (DTC_FACT_FP holds
          the per-day fingerprints, recomputed only after the table's LAST_ALTERED moves - ~5 s for
          31 days of stock). A reload of any day (the -2 day re-loads) is caught here.
* MASTERS - every other base table the query names (store master, area, floors ...) has the same
          LAST_ALTERED as when the shape was built; any change rebuilds the whole shape.
* PRODUCT MASTER - it is rebuilt every morning with thousands of new articles, so LAST_ALTERED
          would throw the cache away daily. Instead the shape keeps, per article, a hash of exactly
          the product columns its query reads (DTC_<shape>_PM). Articles whose hash changed (new,
          dropped or edited) are looked up in the fact, and only the days they appear on are
          recomputed. A new article has no history, so it costs nothing.

Anything this module cannot vouch for (a view, a volatile function, an error) returns None and the
caller runs the stage-1 query live, exactly as before. MIS_DT_STAGE_CACHE=0 turns it off.
"""
import hashlib
import json
import logging
import os
import re
import threading
import time
from datetime import date, timedelta

from . import mis_snapshot as S

logger = logging.getLogger(__name__)

ENABLED = not re.match(r"^(0|false|no|off)$", (os.getenv("MIS_DT_STAGE_CACHE") or "1").strip(), re.I)
# The placeholder sf_day_trend puts where the stage-1 query's day range goes.
RANGE = "__DTC_RANGE__"
# Days kept per shape. A 31-day window plus its MTD reach is at most ~62 days back from D0, but the
# dumps use 30; keep a margin so a dump on a slightly older To date still hits.
KEEP_DAYS = int(os.getenv("MIS_DT_STAGE_KEEP_DAYS", "45"))
BUILD_TIMEOUT_S = int(os.getenv("MIS_SNAP_TIMEOUT_S", "7200"))

META = f"{S.SNAP_SCHEMA}.DTC_META"        # SHAPE, DT, FP, BUILT_AT - one row per stored day
SHAPES = f"{S.SNAP_SCHEMA}.DTC_SHAPE"     # SHAPE, LOOKUP_FP, FACT_TBL, N_ROWS, UPDATED_AT
FACT_FP = f"{S.SNAP_SCHEMA}.DTC_FACT_FP"  # TBL, DT, FP, TBL_ALTERED

_TBL_RE = re.compile(r"\bV2RETAIL\.([A-Z0-9_$]+)\.([A-Z0-9_$]+)\b", re.I)
_PM_COL_RE = re.compile(r'\bpm\.("?)([A-Za-z0-9_]+)\1')
_VOLATILE_RE = re.compile(r"\b(CURRENT_DATE|CURRENT_TIMESTAMP|CURRENT_TIME|SYSDATE|GETDATE|LOCALTIMESTAMP|"
                          r"RANDOM|UUID_STRING|SEQ\d)\b", re.I)
_meta_ready = False
_locks = {}
_guard = threading.Lock()
# Last run's account per shape, for logs and the dump's note: {shape: {...}}.
LAST = {}


def _lock(name):
    with _guard:
        lk = _locks.get(name)
        if lk is None:
            lk = _locks[name] = threading.Lock()
        return lk


def _q(v):
    return "'" + str(v).replace("'", "''") + "'"


def _days(a, b):
    d0, d1 = date.fromisoformat(a[:10]), date.fromisoformat(b[:10])
    return [(d0 + timedelta(days=i)).isoformat() for i in range((d1 - d0).days + 1)]


def _in_days(days):
    return "(" + ", ".join(f"{_q(d)}::DATE" for d in days) + ")"


def _ensure_meta(cur):
    global _meta_ready
    if _meta_ready:
        return
    S.ensure_schema(cur)
    cur.execute(f"CREATE TRANSIENT TABLE IF NOT EXISTS {META} (SHAPE VARCHAR, DT DATE, FP VARCHAR, "
                "BUILT_AT TIMESTAMP_LTZ) DATA_RETENTION_TIME_IN_DAYS = 0")
    cur.execute(f"CREATE TRANSIENT TABLE IF NOT EXISTS {SHAPES} (SHAPE VARCHAR, LOOKUP_FP VARCHAR, "
                "FACT_TBL VARCHAR, N_ROWS NUMBER, UPDATED_AT TIMESTAMP_LTZ) DATA_RETENTION_TIME_IN_DAYS = 0")
    cur.execute(f"CREATE TRANSIENT TABLE IF NOT EXISTS {FACT_FP} (TBL VARCHAR, DT DATE, FP VARCHAR, "
                "TBL_ALTERED VARCHAR) DATA_RETENTION_TIME_IN_DAYS = 0")
    _meta_ready = True


def _objects(cur, names):
    """{SCHEMA.NAME: (TABLE_TYPE, LAST_ALTERED text)} for the given V2RETAIL objects."""
    if not names:
        return {}
    lits = ", ".join(_q(n) for n in sorted(names))
    cur.execute("SELECT TABLE_SCHEMA || '.' || TABLE_NAME, TABLE_TYPE, TO_VARCHAR(LAST_ALTERED) "
                "FROM V2RETAIL.INFORMATION_SCHEMA.TABLES "
                f"WHERE TABLE_SCHEMA || '.' || TABLE_NAME IN ({lits})")
    return {r[0]: (r[1], r[2]) for r in cur.fetchall()}


def _short(full):
    return full.split(".", 1)[1].upper() if full.upper().startswith("V2RETAIL.") else full.upper()


_fp_lock = threading.Lock()


def _fact_fps(cur, fact_tbl, days):
    """({day: fingerprint}, fact LAST_ALTERED) - from DTC_FACT_FP while the table has not moved,
    recomputed in one GROUP BY over the range when it has."""
    key = _short(fact_tbl)
    with _fp_lock:
        alt = (_objects(cur, [key]).get(key) or (None, None))[1]
        if not alt:
            raise RuntimeError(f"{fact_tbl}: no LAST_ALTERED")
        cur.execute(f"SELECT TO_VARCHAR(DT), FP, TBL_ALTERED FROM {FACT_FP} WHERE TBL = {_q(key)} "
                    f"AND DT IN {_in_days(days)}")
        have = {r[0]: (r[1], r[2]) for r in cur.fetchall()}
        if all(d in have and have[d][1] == alt for d in days):
            return {d: have[d][0] for d in days}, alt
        cur.execute(f"SELECT TO_VARCHAR(DT), TO_VARCHAR(COUNT(*)) || ':' || TO_VARCHAR(HASH_AGG(*)) "
                    f"FROM {fact_tbl} WHERE DT IN {_in_days(days)} GROUP BY DT")
        got = {r[0]: r[1] for r in cur.fetchall()}
        fps = {d: got.get(d, "empty") for d in days}
        cur.execute(f"DELETE FROM {FACT_FP} WHERE TBL = {_q(key)} AND DT IN {_in_days(days)}")
        cur.execute(f"INSERT INTO {FACT_FP} (TBL, DT, FP, TBL_ALTERED) VALUES "
                    + ", ".join(f"({_q(key)}, {_q(d)}::DATE, {_q(fps[d])}, {_q(alt)})" for d in days))
        return fps, alt


def _table_exists(cur, full):
    schema, name = full.rsplit(".", 1)
    cur.execute(f"SHOW TABLES LIKE {_q(name)} IN SCHEMA {schema}")
    return any(str(r[1]).upper() == name.upper() for r in cur.fetchall())


def ensure(cur, template, fact_tbl, a, b, pm_sql=None, prod_tbl=None, label=""):
    """The stored stage-1 table holding `template`'s rows for every day a..b, or None (run live).

    `template` is the stage-1 query with RANGE where its day predicate goes. `pm_sql` is the product
    master subquery the template joins as `pm` (sf_day_trend._pm_sql) and `prod_tbl` its table."""
    if not ENABLED or RANGE not in template or _VOLATILE_RE.search(template):
        return None
    shape = hashlib.sha1(f"{fact_tbl}\n{template}".encode("utf-8")).hexdigest()[:24].upper()
    tbl = f"{S.SNAP_SCHEMA}.DTC_{shape}"
    pm_tbl = f"{tbl}_PM"
    days = _days(a, b)
    t0 = time.time()
    try:
        with _lock(shape):
            _ensure_meta(cur)
            cur.execute(f"ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = {BUILD_TIMEOUT_S}")
            names = {f"{s.upper()}.{t.upper()}" for s, t in _TBL_RE.findall(template)
                     if s.upper() != S.SNAP_SCHEMA.split(".")[-1].upper()}
            fact_key = _short(fact_tbl)
            names.discard(fact_key)
            pm_cols = None
            if pm_sql and prod_tbl:
                pk = _short(prod_tbl)
                # Only when the product master is read through `pm` and nowhere else can it be
                # diffed per article; otherwise it is an ordinary master (LAST_ALTERED below).
                if template.upper().count(prod_tbl.upper()) == 1 and pm_sql in template:
                    pm_cols = sorted({m[1].upper() for m in _PM_COL_RE.findall(template)
                                      if m[1].upper() != "ARTICLE_NUMBER"})
                    names.discard(pk)
                    # Every table INSIDE pm_sql too (the NOMINATION portal table, base.NOM_TBL):
                    # pm_hash re-reads it per article, so a write there re-runs only the changed
                    # articles' days instead of forcing a full rebuild through LAST_ALTERED.
                    names -= {f"{s.upper()}.{t.upper()}" for s, t in _TBL_RE.findall(pm_sql)}
            watch = names | {fact_key} | ({_short(prod_tbl)} if pm_cols else set())
            objs = _objects(cur, watch)
            if any(n not in objs or objs[n][0] != "BASE TABLE" for n in names | {fact_key}):
                logger.info("[dt-cache] %s: a view or unknown object in the query - live", label)
                return None
            lookup_fp = hashlib.sha1(json.dumps(
                {"m": sorted((n, objs[n][1]) for n in names), "pm": pm_cols}).encode()).hexdigest()
            fps, fact_alt = _fact_fps(cur, fact_tbl, days)

            cur.execute(f"SELECT LOOKUP_FP FROM {SHAPES} WHERE SHAPE = {_q(shape)}")
            row = cur.fetchone()
            exists = _table_exists(cur, tbl)
            full = not exists or not row or row[0] != lookup_fp
            if pm_cols and not full and not _table_exists(cur, pm_tbl):
                full = True
            built = {}
            if not full:
                cur.execute(f"SELECT TO_VARCHAR(DT), FP FROM {META} WHERE SHAPE = {_q(shape)}")
                built = {r[0]: r[1] for r in cur.fetchall()}
            todo = set(days) if full else {d for d in days if built.get(d) != fps[d]}
            pm_changed, pm_days = 0, set()
            pm_hash = (f"SELECT p.ARTICLE_NUMBER, HASH({', '.join('p.' + c for c in pm_cols)}) H "
                       f"FROM {pm_sql} p") if pm_cols else None
            if pm_cols and not full:
                cur.execute(f"CREATE OR REPLACE TEMPORARY TABLE DTC_PM_CHANGED AS "
                            f"SELECT COALESCE(n.ARTICLE_NUMBER, o.ARTICLE_NUMBER) A FROM ({pm_hash}) n "
                            f"FULL OUTER JOIN {pm_tbl} o ON o.ARTICLE_NUMBER = n.ARTICLE_NUMBER "
                            f"WHERE NOT EQUAL_NULL(n.H, o.H)")
                cur.execute("SELECT COUNT(*) FROM DTC_PM_CHANGED")
                pm_changed = int(cur.fetchone()[0] or 0)
                rest = [d for d in days if d not in todo]
                if pm_changed and rest:
                    cur.execute(f"SELECT DISTINCT TO_VARCHAR(f.DT) FROM {fact_tbl} f "
                                f"WHERE f.DT IN {_in_days(rest)} "
                                f"AND f.ARTICLE_NUMBER IN (SELECT A FROM DTC_PM_CHANGED)")
                    pm_days = {r[0] for r in cur.fetchall()}
                    todo |= pm_days

            if full:
                cur.execute(f"CREATE OR REPLACE TRANSIENT TABLE {tbl} DATA_RETENTION_TIME_IN_DAYS = 0 AS "
                            + template.replace(RANGE, f"f.DT IN {_in_days(days)}"))
                cur.execute(f"DELETE FROM {META} WHERE SHAPE = {_q(shape)}")
            elif todo:
                ds = sorted(todo)
                cur.execute("BEGIN")
                try:
                    cur.execute(f'DELETE FROM {tbl} WHERE "__DT" IN {_in_days(ds)}')
                    cur.execute(f"INSERT INTO {tbl} " + template.replace(RANGE, f"f.DT IN {_in_days(ds)}"))
                    cur.execute("COMMIT")
                except Exception:
                    cur.execute("ROLLBACK")
                    raise
            if pm_cols and (full or pm_changed):
                cur.execute(f"CREATE OR REPLACE TRANSIENT TABLE {pm_tbl} DATA_RETENTION_TIME_IN_DAYS = 0 "
                            f"AS {pm_hash}")
            cutoff = (date.fromisoformat(b[:10]) - timedelta(days=KEEP_DAYS)).isoformat()
            cur.execute(f'DELETE FROM {tbl} WHERE "__DT" < {_q(cutoff)}::DATE')

            # Nothing moved underneath while this ran? A load landing mid-build could mix days.
            objs2 = _objects(cur, watch)
            moved = [n for n in watch if objs2.get(n, (None, None))[1] != objs.get(n, (None, None))[1]]
            if moved:
                cur.execute(f"DELETE FROM {META} WHERE SHAPE = {_q(shape)}")
                cur.execute(f"DELETE FROM {SHAPES} WHERE SHAPE = {_q(shape)}")
                logger.warning("[dt-cache] %s: %s changed during the build - live, rebuilt next time",
                               label, ", ".join(moved))
                return None

            if todo:
                ds = sorted(todo)
                cur.execute(f"DELETE FROM {META} WHERE SHAPE = {_q(shape)} AND DT IN {_in_days(ds)}")
                cur.execute(f"INSERT INTO {META} (SHAPE, DT, FP, BUILT_AT) VALUES "
                            + ", ".join(f"({_q(shape)}, {_q(d)}::DATE, {_q(fps[d])}, CURRENT_TIMESTAMP())"
                                        for d in ds))
            cur.execute(f"DELETE FROM {META} WHERE SHAPE = {_q(shape)} AND DT < {_q(cutoff)}::DATE")
            cur.execute(f"DELETE FROM {SHAPES} WHERE SHAPE = {_q(shape)}")
            cur.execute(f"INSERT INTO {SHAPES} (SHAPE, LOOKUP_FP, FACT_TBL, UPDATED_AT) VALUES "
                        f"({_q(shape)}, {_q(lookup_fp)}, {_q(fact_key)}, CURRENT_TIMESTAMP())")
        info = {"shape": shape, "label": label, "days": len(days), "computed": len(todo), "full": full,
                "pm_changed": pm_changed, "pm_days": len(pm_days), "seconds": round(time.time() - t0, 1)}
        LAST[shape] = info
        logger.info("[dt-cache] %s %s: %s of %s day(s) computed%s (product-master changes %s -> %s day(s)) "
                    "in %.0fs", label, shape, len(todo), len(days), " (full build)" if full else "",
                    pm_changed, len(pm_days), info["seconds"])
        return tbl
    except Exception as e:  # noqa: BLE001 - the stage runs live; the caller's numbers never depend on this
        logger.warning("[dt-cache] %s: stored stage unavailable (%s) - live", label, e)
        return None
