"""
Generate & store for the read-only Snowflake roll-up reports (mounted by each roll-up router).

The read-only roll-ups — Store×FLR×SEG (sf_flr_seg), Store×FLR×REV-DIV (sf_flr_revdiv),
Store×FLR×REV-SUBDIV (sf_flr_revsubdiv), the FY×MONTH time roll-up (sf_month) and the three
MONTH-grain store-floor twins (sf_flr_rollup_month) — re-aggregate their saved maj-cat plan on
EVERY read, which is minutes of Snowflake work for a wide selection. This module gives each of them
a persisted output table, the same way the Sub-Level Plan has one table per sub-level (see
sf_sublevel.py):

  • Generate — DELETE this FY + the selected week(s) / month(s) from the roll-up's own table, then
               INSERT … SELECT the aggregation back in. No snapshots / SESSION_IDs: re-running a
               week replaces that week in place and leaves the rest of the FY alone. It runs as a
               background job, one week (or one month) per step, so progress is visible and a
               failure is scoped to a single step.
  • Read     — the report + every export can then SELECT straight out of that table
               (`source:'table'`) instead of re-aggregating (`source:'live'` — still the default,
               so existing callers such as the Dump Scheduler are untouched).

Stored columns are the report's own display labels, quoted as-is ("ST-INSTALLED FIX", "BGT DISP-Q",
…), so a stored read returns byte-identical headers to a live one and every downstream consumer
(CSV / xlsx / the formatted MR-…-GND-PLAN template) keeps working unchanged. The month roll-up
embeds the fiscal year in some labels ("ST YTD AVG WK SALE-Q (2026-27)"); those are stored under
FY-agnostic names ("… (CY)" / "… (LY)") and aliased back to the requested FY on read, so a single
table serves every FY.

Semantics — a stored read is a row filter over what was generated; a live read re-aggregates from
scratch. On the grain keys (store / floor / the grain dimension) the two agree. Elsewhere they can
differ: the windowed columns (…_AUTO_CONTRIBUTION_FIX, ST-FLR BALANCE) are computed over the whole
floor at generate time, whereas a *filtered* live read recomputes them over only the filtered rows.
A filter the stored table cannot express at all (e.g. a DIV filter on a table that carries only
REV-DIV) falls back to the live roll-up, and the response reports `source:'live'`.
"""
import logging
import re
import threading
import time
import uuid
from datetime import datetime
from typing import Optional

from fastapi import HTTPException
from pydantic import BaseModel

from ..worker.auto_gandola_sf import get_sf_connection
from .sf_gandola import CAL_TBL, M_TBL, _obj_exists, _table_cols

logger = logging.getLogger(__name__)

try:                                                    # DDL type names for CREATE / ALTER
    from snowflake.connector.constants import FIELD_ID_TO_NAME
except Exception:                                       # pragma: no cover - connector layout change
    FIELD_ID_TO_NAME = {}

# CURRENT_TIMESTAMP() is the Snowflake account timezone (~12.5h behind IST) and the UI prints the
# NTZ string as-is, so stamp IST wall-clock to keep "last generated" readable (as sf_sublevel does).
_GEN_NOW = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ"
_GEN_COLS = [("GENERATED_BY", "VARCHAR(100)"), ("GENERATED_AT", "TIMESTAMP_NTZ")]

# Only the default (plan) column set is stored — a 'gap' view still re-aggregates live.
_STORED_VIEWS = {"plan", ""}

# Fiscal-month order (APR = 1 … MAR = 12) — the order sf_month sorts on.
FY_MONTHS = ["APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC", "JAN", "FEB", "MAR"]

# Optional-filter key → stored column label. A key is only usable against the stored table when the
# roll-up actually carries that column; anything else falls back to the live aggregation.
_DIRECT_FILTERS = {"st_cds": "ST_CD", "segs": "SEG", "divs": "DIV", "sub_divs": "SUB_DIV",
                   "maj_cats": "MAJ_CAT", "bk_flds": "BK_FLD_STATUS", "statuses": "STATUS",
                   "clusters": "CLUSTER", "rdcs": "RDC_CD"}
# Keys with no stored column of their own, answered through ST_MASTER on ST_CD.
_MASTER_FILTERS = {"states": "STATE", "statuses": "STATUS", "clusters": "CLUSTER", "rdcs": "RDC_CD"}

_FILT_SAFE = re.compile(r"^[A-Za-z0-9_\-\.&/() ]+$")

_JOBS = {}                       # job_id → progress dict (in-process, like sf-sublevel / run-all)
_JOBS_MAX = 60


def _q(v):
    return "'" + str(v).replace("\\", "\\\\").replace("'", "''") + "'"


def _qa(name):
    return '"' + str(name).replace('"', '""') + '"'


def _san(vals):
    """Filter values, safe charset only — mirrors each roll-up router's own _san."""
    return [str(v).strip() for v in (vals or [])
            if str(v).strip() and _FILT_SAFE.match(str(v).strip())]


def _col_type(desc):
    """Snowflake DDL type for one cursor-description entry (name, type_code, …, precision, scale)."""
    kind = FIELD_ID_TO_NAME.get(desc[1], "")
    if kind == "FIXED":
        prec = min(int(desc[4] or 38), 38)
        return f"NUMBER({prec},{min(int(desc[5] or 0), prec)})"
    return {"REAL": "FLOAT", "DATE": "DATE", "TIME": "TIME", "BOOLEAN": "BOOLEAN",
            "TIMESTAMP": "TIMESTAMP_NTZ", "TIMESTAMP_NTZ": "TIMESTAMP_NTZ",
            "TIMESTAMP_LTZ": "TIMESTAMP_LTZ", "TIMESTAMP_TZ": "TIMESTAMP_TZ",
            "VARIANT": "VARIANT", "OBJECT": "OBJECT", "ARRAY": "ARRAY",
            "BINARY": "BINARY"}.get(kind, "VARCHAR")


def _month_sort(m):
    return FY_MONTHS.index(m) if m in FY_MONTHS else 99


def _months_arg(vals):
    """Validate a list of fiscal months → deduped, in fiscal order. Only used by `input='month'`
    roll-ups, whose REQUEST carries months; a month reaches SQL as an inlined literal, so an
    unknown string is rejected here rather than quoted-and-hoped-for (same rule as
    sf_monthly._months_arg)."""
    out = set()
    for v in (vals or []):
        m = str(v or "").strip().upper()
        if m == "":
            continue
        if m not in FY_MONTHS:
            raise HTTPException(400, f"bad month '{v}' — expected one of {', '.join(FY_MONTHS)}")
        out.add(m)
    return sorted(out, key=_month_sort)


class Resolved:
    """Everything one report/export read needs: SQL core + labels + ORDER BY (+ the stored WHERE).
    `core is None` means the caller asked for the stored table and nothing has been generated."""

    def __init__(self, core, labels, order, meta, where=None):
        self.core, self.labels, self.order = core, labels, order
        self.meta, self.where = meta, where

    @property
    def not_generated(self):
        return self.core is None

    @property
    def from_table(self):
        return self.meta.get("source") == "table"


class RollupStore:
    """One roll-up's persisted output table + the live/stored read dispatcher.

    live(conn, fy, weeks, filters, extra_where, view) -> (sql_core, labels)  — the router's _agg_core
    live_order   ORDER BY for the live core (references its `C` alias)
    table_order  ORDER BY for a stored read (quoted stored column names, alias `C`)
    key          'week'  → one stored row set per FY_WEEK  (SEG / REV-DIV / REV-SUBDIV)
                 'month' → one per FY_MONTH                (the time roll-up, the month roll-ups)
    input        what the REQUEST selects — INDEPENDENT of `key`:
                 'week'  (default) → the request carries WEEKS. With key='month' the months are
                          DERIVED from them via months_of() — sf_month.py's semantics, unchanged.
                 'month' → the request carries MONTHS directly (the sf_flr_rollup_month.py family,
                          whose source table is already month-grain). No week→month derivation, and
                          the `weeks` argument threaded through resolve/steps_for/live IS the month
                          list. Requires key='month'.
    canon        label → stored column name (month: FY-specific labels → "(CY)" / "(LY)")
    live_only_filters
                 optional-filter KEYS this roll-up can never answer from its stored table, which
                 therefore force a live re-aggregation. Needed by the STORE-LESS roll-ups
                 (sf_flr_majcat_month): they emit an ST_CD column, but it holds the literal 'ALL',
                 so both filter paths below would happily compile `"ST_CD" IN ('S001')` /
                 `"ST_CD" IN (SELECT … FROM ST_MASTER …)` against it and return ZERO ROWS with no
                 error. Listing the store-ish keys here turns that silent-empty into the correct
                 live read. Empty (the default) leaves every existing roll-up unchanged.
    """

    def __init__(self, *, slug, label, table, live, live_order, table_order,
                 key="week", canon=None, input="week", live_only_filters=None):
        self.slug, self.label, self.table = slug, label, table
        self.live, self.live_order, self.table_order = live, live_order, table_order
        self.live_only_filters = {str(k) for k in (live_only_filters or ())}
        self.key = key
        self.key_col = "FY_WEEK" if key == "week" else "FY_MONTH"
        self.input = str(input or "week").lower()
        if self.input not in ("week", "month"):
            raise ValueError(f"RollupStore input must be 'week' or 'month', got {input!r}")
        if self.input == "month" and key != "month":
            raise ValueError("RollupStore input='month' requires key='month'")
        self._canon = canon or (lambda lbl, fy: lbl)

    # ── request periods → the stored key values ──────────────────────────────
    def periods(self, conn, fy, weeks):
        """The stored key values a request selects. `weeks` is the request's period list — real
        weeks for input='week', months for input='month'."""
        if self.input == "month":
            return _months_arg(weeks)                       # already months, just validated/sorted
        if self.key == "week":
            return sorted({int(w) for w in (weeks or [])})
        return list(self.months_of(conn, fy, weeks))         # week-input, month-keyed (sf_month)

    # ── labels ↔ stored column names ─────────────────────────────────────────
    def canon(self, label, fy):
        return self._canon(label, fy)

    def _store_cols(self, labels, fy):
        return [self.canon(l, fy) for l in labels]

    # ── schema: create the table, or add columns the recipe has since grown ───
    def _probe(self, conn, core, labels, fy):
        """(name, ddl_type) per stored column, from a metadata-only LIMIT 0 run of the core."""
        cur = conn.cursor()
        cur.execute(f"SELECT * FROM ({core}) LIMIT 0")
        # cur.description keeps the quoted aliases verbatim, so labels map 1:1; anything the probe
        # doesn't report (shouldn't happen) lands as VARCHAR rather than failing the generate.
        types = {d[0]: _col_type(d) for d in cur.description}
        cur.close()
        return [(self.canon(l, fy), types.get(l, "VARCHAR")) for l in labels]

    def ensure(self, conn, core, labels, fy):
        """Create the table if absent, else ALTER in any column the recipe has since added.
        Returns the names added (empty when the schema was already current)."""
        want = self._store_cols(labels, fy) + [c for c, _t in _GEN_COLS]
        have = _table_cols(conn, self.table) if _obj_exists(conn, self.table) else None
        if have is not None and all(c.upper() in have for c in want):
            return []
        cols = self._probe(conn, core, labels, fy) + list(_GEN_COLS)
        cur = conn.cursor()
        if have is None:
            cur.execute(f"CREATE TABLE IF NOT EXISTS {self.table} ("
                        + ", ".join(f"{_qa(n)} {t}" for n, t in cols) + ")")
            cur.close()
            logger.info("[%s] created %s (%d columns)", self.slug, self.table, len(cols))
            return []
        added = [(n, t) for n, t in cols if n.upper() not in have]
        for n, t in added:                       # widen in place — other FYs/weeks keep their rows
            cur.execute(f"ALTER TABLE {self.table} ADD COLUMN {_qa(n)} {t}")
        cur.close()
        if added:
            logger.info("[%s] %s: added %d column(s): %s", self.slug, self.table, len(added),
                        ", ".join(n for n, _t in added))
        return [n for n, _t in added]

    # ── week → month (only the time roll-up needs it) ────────────────────────
    def months_of(self, conn, fy, weeks):
        """{month: [weeks]} for the picked weeks, using the SAME mapping sf_month aggregates on
        (a fiscal week belongs to the month it STARTS in). Weeks the calendar can't place → 'NA'."""
        wl = sorted({int(w) for w in (weeks or [])})
        if not wl:
            return {}
        fy_l = str(fy)
        fy_s = f"{fy_l[:4]}-{fy_l[-2:]}" if re.match(r"^\d{4}-\d{4}$", fy_l) else fy_l
        wk_month = {}
        try:
            cur = conn.cursor()
            cur.execute(
                f"SELECT FY_FY_WK, UPPER(LEFT(MONTHNAME(MIN(FY_WK_ST_DT)),3)) FROM {CAL_TBL} "
                f"WHERE FY IN ({_q(fy_l)},{_q(fy_s)}) "
                f"AND FY_FY_WK IN ({','.join(str(w) for w in wl)}) GROUP BY FY_FY_WK")
            wk_month = {int(r[0]): (r[1] or "NA") for r in cur.fetchall() if r[0] is not None}
            cur.close()
        except Exception as e:
            logger.warning("[%s] week→month mapping failed (%s) — treating as 'NA'", self.slug, e)
        out = {}
        for w in wl:
            out.setdefault(wk_month.get(w, "NA"), []).append(w)
        return {m: out[m] for m in sorted(out, key=_month_sort)}

    # ── stored read ──────────────────────────────────────────────────────────
    def _where(self, fy, keys, filters, extra_where, labels_up):
        """WHERE for a stored read, or None when a requested filter can't be expressed here."""
        preds = [f"C.{_qa('FY_YEAR')}={_q(fy)}"]
        if keys:
            vals = (",".join(str(int(k)) for k in keys) if self.key == "week"
                    else ",".join(_q(k) for k in keys))
            preds.append(f"C.{_qa(self.key_col)} IN ({vals})")
        else:
            # No weeks picked → the live core also selects nothing (its FY_WEEK IN (NULL)); don't
            # silently hand back the whole FY just because this read comes from a table.
            preds.append("1=0")
        for key, vals in (filters or {}).items():
            vv = _san(vals)
            if not vv:
                continue
            if key in self.live_only_filters:
                return None                              # unstorable at this grain → live
            col = _DIRECT_FILTERS.get(key)
            if col and col.upper() in labels_up:
                preds.append(f"C.{_qa(col)} IN ({','.join(_q(v) for v in vv)})")
                continue
            mcol = _MASTER_FILTERS.get(key)
            # Only usable when the stored table really carries a store code to match ST_MASTER on;
            # a store-less roll-up has none (see live_only_filters) and must fall back to live.
            if mcol and "ST_CD" in labels_up:
                preds.append(f"C.{_qa('ST_CD')} IN (SELECT ST_CD FROM {M_TBL} WHERE {mcol} IN ("
                             + ",".join(_q(v) for v in vv) + "))")
                continue
            return None                                  # unsupported → caller falls back to live
        if (extra_where or "").strip():
            # The split-exports' extra_where is written against a bare ST_CD, which resolves to the
            # stored table's own ST_CD column here (the M_TBL sub-select has its own scope).
            preds.append(f"({extra_where.strip()})")
        return "WHERE " + " AND ".join(preds)

    def read_core(self, fy, keys, labels, filters=None, extra_where=""):
        """(sql, where) reading the stored table under the live report's labels, or (None, None)."""
        where = self._where(fy, keys, filters, extra_where, {str(l).upper() for l in labels})
        if where is None:
            return None, None
        items = ", ".join(f"C.{_qa(self.canon(l, fy))} AS {_qa(l)}" for l in labels)
        return f"SELECT {items} FROM {self.table} C\n {where}", where

    # ── the single entry point every report/export endpoint uses ─────────────
    def resolve(self, conn, fy, weeks, filters=None, extra_where="", view=None, source=None):
        """Pick the live aggregation or a read of the stored table. `source` in
        ('table','stored','db') asks for the stored table; anything else (incl. None) stays live."""
        core, labels = self.live(conn, fy, weeks, filters, extra_where, view)
        live = Resolved(core, labels, self.live_order, {"source": "live"})
        if str(source or "live").lower() not in ("table", "stored", "db"):
            return live
        if str(view or "plan").lower() not in _STORED_VIEWS:
            live.meta = {"source": "live", "fallback": f"the '{view}' view is not stored"}
            return live
        if not _obj_exists(conn, self.table):
            return Resolved(None, labels, self.table_order,
                            {"source": "table", "table": self.table, "not_generated": True,
                             "reason": f"{self.table} does not exist yet — run Generate first"})
        keys = self.periods(conn, fy, weeks)
        sql, where = self.read_core(fy, keys, labels, filters, extra_where)
        if sql is None:
            live.meta = {"source": "live",
                         "fallback": "a selected filter is not stored at this grain"}
            return live
        return Resolved(sql, labels, self.table_order,
                        {"source": "table", "table": self.table,
                         ("weeks" if self.key == "week" else "months"): keys}, where)

    def provenance(self, conn, fy, where=None):
        """Badge/hint fields for a stored selection — merged into the endpoint's response, so the
        row count is `stored_rows` (the payload's own `rows` is the grid data)."""
        out = {"stored_rows": 0, "generated_at": None, "generated_by": None, "in_table": []}
        if not _obj_exists(conn, self.table):
            return out
        cur = conn.cursor()
        try:
            if where:
                n, at, by = cur.execute(
                    f"SELECT COUNT(*), MAX(C.GENERATED_AT), MAX(C.GENERATED_BY) "
                    f"FROM {self.table} C\n {where}").fetchone()
                out.update(stored_rows=int(n or 0), generated_by=by,
                           generated_at=at.isoformat() if isinstance(at, datetime) else at)
            vals = [r[0] for r in cur.execute(
                f"SELECT DISTINCT {_qa(self.key_col)} FROM {self.table} "
                f"WHERE {_qa('FY_YEAR')}={_q(fy)} AND {_qa(self.key_col)} IS NOT NULL").fetchall()]
            out["in_table"] = (sorted(int(v) for v in vals) if self.key == "week"
                               else sorted((str(v) for v in vals), key=_month_sort))
        except Exception as e:
            out["error"] = str(e)[:200]
        finally:
            cur.close()
        return out

    # ── generate ─────────────────────────────────────────────────────────────
    def steps_for(self, conn, fy, weeks):
        """The generate steps as (stored key, period list to aggregate): one per week, or one per
        month. For input='month' the period list IS [that month] — nothing to derive."""
        if self.input == "month":
            return [(m, [m]) for m in _months_arg(weeks)]
        if self.key == "week":
            return [(w, [w]) for w in sorted({int(w) for w in weeks})]
        return list(self.months_of(conn, fy, weeks).items())

    def generate_step(self, conn, fy, key, weeks, filters, generated_by):
        """DELETE this FY + key from the table, then INSERT … SELECT the aggregation back in."""
        core, labels = self.live(conn, fy, weeks, filters, "", None)
        added = self.ensure(conn, core, labels, fy)
        cols = self._store_cols(labels, fy)
        key_pred = (f"{_qa(self.key_col)}={int(key)}" if self.key == "week"
                    else f"{_qa(self.key_col)}={_q(key)}")
        cur = conn.cursor()
        # DELETE + INSERT in ONE transaction. Snowflake autocommits each statement, so without this
        # a step that dies between the two (a dropped connection mid-INSERT — see the TLS note on
        # _connect_with_retry, or a query timeout on a big month) would leave the week/month
        # DELETED and never re-inserted: the job reports "1 failed" while the stored table has
        # silently LOST that period. Rolled back, a failed step is a no-op and the old rows stand.
        # ensure() above is DDL and must stay OUTSIDE the transaction — DDL implicitly commits.
        cur.execute("BEGIN")
        try:
            cur.execute(f"DELETE FROM {self.table} WHERE {_qa('FY_YEAR')}={_q(fy)} AND {key_pred}")
            deleted = cur.rowcount or 0
            cur.execute(
                f"INSERT INTO {self.table} ({', '.join(_qa(c) for c in cols)}, GENERATED_BY, GENERATED_AT) "
                f"SELECT {', '.join(_qa(l) for l in labels)}, {_q(generated_by)}, {_GEN_NOW} "
                f"FROM ({core}) X")
            inserted = cur.rowcount or 0
            cur.execute("COMMIT")
        except Exception:
            try:
                cur.execute("ROLLBACK")
            except Exception as re:                  # connection already gone → SF rolls back itself
                logger.warning("[%s] rollback after a failed generate step failed (%s) — Snowflake "
                               "aborts the open transaction on disconnect, so %s keeps its old rows",
                               self.slug, re, self.table)
            raise
        finally:
            cur.close()
        return {"key": str(key), self.period_field: weeks, "rows": inserted, "deleted": deleted,
                "columns_added": added}

    @property
    def period_field(self):
        """Response/job field name for the request's period list — 'weeks' for every existing
        consumer, 'months' only for an input='month' roll-up."""
        return "months" if self.input == "month" else "weeks"

    def summary(self, conn):
        """Row count / key coverage / last-generated for this roll-up's table."""
        row = {"slug": self.slug, "label": self.label, "table": self.table, "key": self.key,
               "exists": False, "rows": 0, "keys": 0, "fys": "", "key_values": "",
               "last_generated_at": None, "last_generated_by": None}
        if not _obj_exists(conn, self.table):
            return row
        row["exists"] = True
        try:
            cur = conn.cursor()
            r = cur.execute(
                f"SELECT COUNT(*), COUNT(DISTINCT {_qa(self.key_col)}), "
                f"LISTAGG(DISTINCT {_qa('FY_YEAR')}, ', '), MAX(GENERATED_AT), MAX(GENERATED_BY) "
                f"FROM {self.table}").fetchone()
            vals = [r0[0] for r0 in cur.execute(
                f"SELECT DISTINCT {_qa(self.key_col)} FROM {self.table} "
                f"WHERE {_qa(self.key_col)} IS NOT NULL").fetchall()]
            cur.close()
            vals = ([str(v) for v in sorted(int(v) for v in vals)] if self.key == "week"
                    else sorted((str(v) for v in vals), key=_month_sort))
            row.update(rows=int(r[0] or 0), keys=int(r[1] or 0), fys=r[2] or "",
                       key_values=", ".join(vals),
                       last_generated_at=r[3].isoformat() if isinstance(r[3], datetime) else r[3],
                       last_generated_by=r[4])
        except Exception as e:
            row["error"] = str(e)[:200]
        return row


# ══════════════════════════════════════════════════════════════════════════════
# Background generate job + the three routes every roll-up router mounts
# ══════════════════════════════════════════════════════════════════════════════
class GenerateReq(BaseModel):
    fy: str
    weeks: Optional[list] = None
    months: Optional[list] = None      # input='month' roll-ups; `weeks` is still accepted as alias
    filters: Optional[dict] = None
    saved_by: Optional[str] = None


# TLS to Snowflake from this network is intermittently flaky: the connector logs
#   SSLError("bad handshake: … 'packet length too long', 'record layer failure'")
# — the signature of a middlebox or an unstable path mangling the handshake — and gives up after
# its own 2 attempts (~4-5s) with "250001: Could not connect to Snowflake backend". Measured: a
# retry succeeds almost immediately, so the connector's budget is simply too small here.
#
# On a READ that costs the user a click. On GENERATE it aborts a multi-minute background job that
# may be several steps in, so the worker retries the CONNECT with backoff. Only connection
# establishment is retried — a failure inside a step is a real error and must surface (its
# DELETE+INSERT is transactional, so it leaves no half-written period).
_CONN_ATTEMPTS = 4
_CONN_BACKOFF = (2, 5, 10)          # seconds before attempts 2, 3, 4


def _connect_with_retry(slug, key):
    last = None
    for i in range(_CONN_ATTEMPTS):
        try:
            return get_sf_connection()
        except Exception as e:
            last = e
            if i == _CONN_ATTEMPTS - 1:
                break
            wait = _CONN_BACKOFF[min(i, len(_CONN_BACKOFF) - 1)]
            logger.warning("[%s] step %s: Snowflake connect failed (%s) — retrying in %ds "
                           "(attempt %d/%d)", slug, key, str(e)[:120], wait, i + 2, _CONN_ATTEMPTS)
            time.sleep(wait)
    raise last


def _worker(job_id, store, fy, steps, filters, generated_by):
    job = _JOBS[job_id]
    for key, wks in steps:
        job["current"] = str(key)
        t0 = time.time()
        try:
            conn = _connect_with_retry(store.slug, key)
            try:
                res = store.generate_step(conn, fy, key, wks, filters, generated_by)
            finally:
                conn.close()
            res["ms"] = int((time.time() - t0) * 1000)
            job["results"].append(res)
            job["rows"] += res["rows"]
            job["done"] += 1
        except Exception as e:
            logger.error("[%s] generate job=%s step=%s failed: %s", store.slug, job_id, key, e)
            job["results"].append({"key": str(key), store.period_field: wks, "rows": 0,
                                   "ms": int((time.time() - t0) * 1000), "error": str(e)[:500]})
            job["failed"] += 1
            job["errors"].append(f"{key}: {str(e)[:200]}")
    job["current"] = None
    job["status"] = "done" if not job["failed"] else ("error" if not job["done"] else "partial")
    job["ended"] = True
    job["ended_at"] = datetime.now().isoformat()


def mount(router, store):
    """Register /generate, /generate-status/{id} and /generated-summary for one roll-up."""

    pf = store.period_field                    # 'weeks', or 'months' for an input='month' roll-up

    @router.post("/generate")
    def _generate(req: GenerateReq):
        if store.input == "month":
            # The request already selects months — validate them, never int() them.
            wks = _months_arg(req.months if req.months else req.weeks)
            if not req.fy or not wks:
                raise HTTPException(400, "fy and at least one month are required")
        else:
            wks = sorted({int(w) for w in (req.weeks or []) if str(w).strip() != ""})
            if not req.fy or not wks:
                raise HTTPException(400, "fy and at least one week are required")
        conn = get_sf_connection()
        try:
            steps = store.steps_for(conn, req.fy, wks)
        finally:
            conn.close()
        if not steps:
            raise HTTPException(400, f"nothing to generate for the selected {pf}")
        if len(_JOBS) > _JOBS_MAX:                       # keep the newest jobs only
            for old in sorted(_JOBS, key=lambda j: _JOBS[j].get("started_at", ""))[:20]:
                if _JOBS[old].get("ended"):
                    _JOBS.pop(old, None)
        job_id = uuid.uuid4().hex[:16]
        _JOBS[job_id] = {
            "job_id": job_id, "status": "running", "slug": store.slug, "label": store.label,
            "table": store.table, "key": store.key, "fy": req.fy, pf: wks,
            "steps": [str(k) for k, _w in steps], "total": len(steps), "done": 0, "failed": 0,
            "rows": 0, "current": None, "results": [], "errors": [], "ended": False,
            "started_at": datetime.now().isoformat(),
        }
        threading.Thread(target=_worker, daemon=True,
                         args=(job_id, store, req.fy, steps, req.filters,
                               req.saved_by or "system")).start()
        return {"job_id": job_id, "total": len(steps), "table": store.table, "key": store.key,
                "steps": _JOBS[job_id]["steps"], "fy": req.fy, pf: wks}

    @router.get("/generate-status/{job_id}")
    def _status(job_id: str):
        job = _JOBS.get(job_id)
        if not job:
            raise HTTPException(404, "unknown job")
        return job

    @router.get("/generated-summary")
    def _summary():
        conn = get_sf_connection()
        try:
            return {"tables": [store.summary(conn)]}
        finally:
            conn.close()
