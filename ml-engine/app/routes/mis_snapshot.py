"""MIS report snapshots - V2Pulse's "build once, read many" for the Dump Scheduler.

WHY THIS EXISTS
---------------
Every MIS export used to re-aggregate the day-wise facts (BRONZE.DAY_WISE_ST_VAR_SALE / _STOCK) from
scratch, and a split dump could do it hundreds of times. DUMP_SCHEDULE #89 (ST-MJ-VAR-ART, split by
ST_CD) tried one all-stores export, hit the 30-min limit, then fell back to 467 per-store exports -
5 to 38 hours a run, often killed by a service restart. Over the 30 days to 03-Dec-2026
POST /sf-mis-report/export cost 194 credits on AKS_WH_L and resource monitor AKS_RM (700 cr/month)
suspended both MIS warehouses at 150%. V2Pulse reads the same data for about 128 credits a month for
everything, because it builds each report ONCE into a table and every later read is a cheap scan.

WHAT A SNAPSHOT IS
------------------
The finished result of build_sql() - the exact text the export and the grid wrap as
`SELECT ... FROM (<sql>) WHERE ... ORDER BY ...` - stored as a transient table. Reading
`SELECT * FROM <snapshot>` in place of `(<sql>)` therefore returns the same rows BY CONSTRUCTION:
nothing here re-implements a single measure.

The table name is a hash of (sql text, IST date, newest LAST_ALTERED of the base tables the sql
names; for the two day-wise facts their contents instead, see FACT_SIG). The same report with the same dates and filters on the same data maps to the same table,
so a split dump, its fallbacks, a retry and a second schedule on the same report all reuse one
build. A new day-wise load changes the fingerprint and therefore the name - a stale copy is never
picked up, it just ages out. Views cannot be fingerprinted (their LAST_ALTERED is DDL time), so a
snapshot is also never reused past MIS_SNAP_MAX_AGE_MIN (default one day: one build per IST day).
"""
import hashlib
import logging
import os
import re
import threading
import time
from datetime import datetime, timedelta, timezone

logger = logging.getLogger(__name__)

# Its own schema, created by the app's own role on first use (so that role owns it - an object made
# from an admin console would be owned by ACCOUNTADMIN and the app could not replace it). TRANSIENT,
# no time travel: these are throw-away copies, rebuilt daily, and should cost no fail-safe storage.
SNAP_SCHEMA = os.getenv("MIS_SNAP_SCHEMA") or "V2RETAIL.MIS_SNAP"
_schema_ready = False
SNAP_PREFIX = "MIS_SNAP_"
# Reuse window. Dumps run between ~05:30 and ~18:00 IST on "yesterday". The name already carries the
# IST day (and the base tables' load time), so one build serves every schedule of the day - the
# "build once each morning" rule (14-Dec-2026: the old 6-hour window rebuilt view-based reports for
# the afternoon dumps, e.g. 10-Dec 06:30 and again 15:01). Trade-off, accepted by the owner: a plan
# change made during the day shows in the dumps from the next morning. MIS_SNAP_MAX_AGE_MIN=360
# brings the old window back.
MAX_AGE_MIN = int(os.getenv("MIS_SNAP_MAX_AGE_MIN", "1440"))
# Old snapshots are dropped after this many hours (they are transient tables: no fail-safe cost).
KEEP_H = int(os.getenv("MIS_SNAP_KEEP_H", "36"))
# The build's own statement limit. One build replaces what used to be hundreds of exports, so it
# gets the warehouse's full allowance rather than the export's 30 minutes.
BUILD_TIMEOUT_S = int(os.getenv("MIS_SNAP_TIMEOUT_S", "7200"))
# SCHEMA.TABLE names refreshed during the day that must not force a rebuild (see _fingerprint).
FP_IGNORE = {n.strip().upper() for n in
             (os.getenv("MIS_SNAP_FP_IGNORE")
              # The article-creation portal (NOMINATION, see sf_var_combined.NOM_TBL) writes all day.
              or "GOLD.HUB_INTRANSIT_HU_ART,BRONZE.ARTICLE_CREATION_EXTRACTION_RESULTS_FLAT").split(",") if n.strip()}
# Snowflake's background upkeep moves LAST_ALTERED without touching a row (documented). 31-Dec-2026 07:44:59
# it moved on the stock fact, and ST-MJ-GEN-CLR (32 min) was built a second time for the 07:51 dump. So these
# two tables, which every MIS report reads, are compared by what they hold: row count, newest load stamp and
# totals. Any load, reload, delete or correction moves at least one of them; upkeep moves none.
# Unchanged data answers from Snowflake's result cache. MIS_SNAP_FACT_SIG=0 goes back to LAST_ALTERED.
FACT_SIG = {} if re.match(r"^(0|false|no|off)$", (os.getenv("MIS_SNAP_FACT_SIG") or "1").strip(), re.I) else {
    "BRONZE.DAY_WISE_ST_VAR_STOCK": ("STOCK_Q", "STOCK_V"),
    "BRONZE.DAY_WISE_ST_VAR_SALE": ("SALE_Q", "SALE_V", "GM_V", "DISCOUNT_V"),
}
ENABLED = not re.match(r"^(0|false|no|off)$", (os.getenv("MIS_DUMP_SNAPSHOT") or "1").strip(), re.I)

_IST = timezone(timedelta(hours=5, minutes=30))
_TBL_RE = re.compile(r"\bV2RETAIL\.([A-Z0-9_$]+)\.([A-Z0-9_$]+)\b", re.I)
_locks = {}
_locks_guard = threading.Lock()


def _lock(name):
    with _locks_guard:
        lk = _locks.get(name)
        if lk is None:
            lk = _locks[name] = threading.Lock()
        return lk


def _fact_signature(cur, name):
    """What a day-wise fact holds, as text - or None when it cannot be read (LAST_ALTERED is used then)."""
    sums = ", ".join(f"SUM({c})" for c in FACT_SIG[name])
    try:
        cur.execute(f"SELECT COUNT(*), MAX(LOG_DATE), MAX(UPDATE_DT), {sums} FROM V2RETAIL.{name}")
        row = cur.fetchone()
        return "|".join(str(v) for v in row) if row else None
    except Exception as e:  # noqa: BLE001
        logger.warning("[mis-snap] contents check of %s failed, using its LAST_ALTERED: %s", name, e)
        return None


def _fingerprint(cur, sql):
    """Newest LAST_ALTERED among the BASE TABLES the query names (DML moves it), plus the contents
    signature of the day-wise facts (FACT_SIG); '' if unknown.

    Tables refreshed all day long (FP_IGNORE) are left out: a snapshot is the day's ONE build, made
    after the morning load (the V2Pulse way, 03-Dec owner). Counting them rebuilt the whole report for
    every later dump - 10-Dec ST-MJ-GEN-CLR (16M rows) was built at 06:30 and again at 07:38 for
    ST-MJ-GEN-CLR-MKT only because GOLD.HUB_INTRANSIT_HU_ART had been refreshed in between.
    MAX_AGE_MIN still bounds how old a reused build can be.
    """
    names = {f"{s.upper()}.{t.upper()}" for s, t in _TBL_RE.findall(sql)
             if not t.upper().startswith(SNAP_PREFIX)} - FP_IGNORE
    if not names:
        return ""
    sigs = {n: _fact_signature(cur, n) for n in sorted(names & set(FACT_SIG))}
    sigs = {n: v for n, v in sigs.items() if v is not None}
    parts = [f"{n}={v}" for n, v in sigs.items()]
    rest = sorted(names - set(sigs))
    if rest:
        lits = ", ".join("'" + n.replace("'", "''") + "'" for n in rest)
        try:
            cur.execute("SELECT TO_VARCHAR(MAX(LAST_ALTERED)) FROM V2RETAIL.INFORMATION_SCHEMA.TABLES "
                        "WHERE TABLE_TYPE = 'BASE TABLE' "
                        f"AND TABLE_SCHEMA || '.' || TABLE_NAME IN ({lits})")
            row = cur.fetchone()
            parts.insert(0, str(row[0] or "") if row else "")
        except Exception as e:  # noqa: BLE001 - a missing fingerprint only shortens reuse to the IST day
            logger.warning("[mis-snap] fingerprint failed: %s", e)
    return "\n".join(p for p in parts if p)


def table_name(sql, fp, day):
    h = hashlib.sha1(f"{day}\n{fp}\n{sql}".encode("utf-8")).hexdigest()[:24].upper()
    return f"{SNAP_SCHEMA}.{SNAP_PREFIX}{h}"


def _show(cur, like):
    """[(name, created_on datetime, rows)] for snapshot tables matching `like`."""
    cur.execute(f"SHOW TABLES LIKE '{like}' IN SCHEMA {SNAP_SCHEMA}")
    idx = {d[0].lower(): i for i, d in enumerate(cur.description)}
    out = []
    for r in cur.fetchall():
        out.append((r[idx["name"]], r[idx["created_on"]], r[idx["rows"]] if "rows" in idx else None))
    return out


def _age_min(created):
    if created is None:
        return 1e9
    if created.tzinfo is None:
        created = created.replace(tzinfo=timezone.utc)
    return (datetime.now(timezone.utc) - created).total_seconds() / 60


def _columns(cur, tbl):
    cur.execute(f"SELECT * FROM {tbl} LIMIT 0")
    return [d[0] for d in cur.description]


def _cleanup(cur):
    """Drop snapshots older than KEEP_H. Best effort: a failure here never fails a build."""
    try:
        for name, created, _rows in _show(cur, f"{SNAP_PREFIX}%"):
            if _age_min(created) > KEEP_H * 60:
                cur.execute(f"DROP TABLE IF EXISTS {SNAP_SCHEMA}.{name}")
    except Exception as e:  # noqa: BLE001
        logger.warning("[mis-snap] cleanup failed: %s", e)


def ensure_schema(cur):
    """CREATE the snapshot schema once per process (the app's own role then owns it)."""
    global _schema_ready
    if not _schema_ready:
        cur.execute(f"CREATE TRANSIENT SCHEMA IF NOT EXISTS {SNAP_SCHEMA} DATA_RETENTION_TIME_IN_DAYS = 0 "
                    "COMMENT = 'MIS report snapshots (ml-engine routes/mis_snapshot.py): one build per "
                    "report run, read by every export of a dump; dropped after MIS_SNAP_KEEP_H hours'")
        _schema_ready = True


def ensure(cur, sql, label="", build_sql=None):
    """The snapshot of `sql`: reused when a fresh one exists, built otherwise.

    `build_sql`, when given, is what the table is filled from instead of `sql` - a query that returns
    the same rows by a cheaper route (the Day Trend's stored day-wise stage, routes/dt_cache.py).
    The NAME still comes from `sql`, so the two routes share one snapshot.

    Returns {table, columns, rows, reused, seconds}. Raises on a failed build - the caller decides
    whether to fall back to the live query.
    """
    ensure_schema(cur)
    fp = _fingerprint(cur, sql)
    day = datetime.now(_IST).date().isoformat()
    tbl = table_name(sql, fp, day)
    short = tbl.rsplit(".", 1)[1]
    t0 = time.time()
    with _lock(tbl):
        hit = [x for x in _show(cur, short) if x[0].upper() == short]
        if hit and _age_min(hit[0][1]) <= MAX_AGE_MIN:
            logger.info("[mis-snap] reuse %s (%s, %s rows, %.0f min old)",
                        short, label, hit[0][2], _age_min(hit[0][1]))
            return {"table": tbl, "columns": _columns(cur, tbl), "rows": int(hit[0][2] or 0),
                    "reused": True, "seconds": round(time.time() - t0, 1)}
        cur.execute(f"ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = {BUILD_TIMEOUT_S}")
        # CREATE OR REPLACE swaps in one step: a reader sees the old table or the new one, never half.
        cur.execute(f"CREATE OR REPLACE TRANSIENT TABLE {tbl} DATA_RETENTION_TIME_IN_DAYS = 0 "
                    f"AS SELECT * FROM ({build_sql() if callable(build_sql) else (build_sql or sql)})")
        cur.execute(f"SELECT COUNT(*) FROM {tbl}")
        n = int(cur.fetchone()[0] or 0)
        cols = _columns(cur, tbl)
    secs = round(time.time() - t0, 1)
    logger.info("[mis-snap] built %s (%s): %s rows in %.0fs", short, label, n, secs)
    _cleanup(cur)
    return {"table": tbl, "columns": cols, "rows": n, "reused": False, "seconds": secs}


def existing(cur, sql):
    """The fresh snapshot of `sql` if one is there, else None. Never builds."""
    fp = _fingerprint(cur, sql)
    tbl = table_name(sql, fp, datetime.now(_IST).date().isoformat())
    short = tbl.rsplit(".", 1)[1]
    hit = [x for x in _show(cur, short) if x[0].upper() == short]
    return tbl if hit and _age_min(hit[0][1]) <= MAX_AGE_MIN else None
