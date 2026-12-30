"""Report Snapshots: the batch that turns each dynamic report (VIEW) into its daily static copy (TABLE).

Per report, in RUN_ORDER, on its own Snowflake session (a transaction needs a private connection):

  1. VIEW_RECREATE  MANAGED views only: CREATE OR REPLACE VIEW ... COPY GRANTS AS <stored SELECT>.
                    Atomic: readers see the old view or the new one, never no view. The stored SQL is
                    re-checked by sqlguard on every run, not only when it was saved.
  2. VALIDATE       SELECT * FROM view LIMIT 0 (no rows read) gives the view's columns. When the report
                    has SELECTED_COLUMNS only those are copied (in the view's order): a column the
                    view adds later is ignored, a picked column the view drops is left out
                    (noted in the run log); only when none is left does the report fail.
                    Target missing  -> CREATE TABLE ... AS SELECT <view columns>, SNAPSHOT_DATE, LOAD_TS
                                       FROM view WHERE 1 = 0
                    Columns differ  -> (17-Dec-2026 owner) the table is DROPPED AND CREATED AGAIN in LOAD with
                                       the current columns: CREATE OR REPLACE TABLE ... COPY GRANTS AS SELECT,
                                       one atomic statement - if it fails the old table is untouched, readers
                                       never see a missing table, grants are kept. Past snapshot days go with
                                       the old table (Snowflake Time Travel can still UNDROP it for a while).
  3. LOAD           BEGIN; delete what this run replaces; INSERT INTO target (<explicit columns>)
                    SELECT <explicit columns>, <snapshot date>, CURRENT_TIMESTAMP() FROM view; COMMIT.
                    ROLLBACK on any error. Deleting the same snapshot date / keys first makes a re-run
                    the same day replace its rows instead of doubling them.
                      FULL_REFRESH    delete every row (DELETE, not TRUNCATE: TRUNCATE commits on its own)
                      DAILY_SNAPSHOT  delete rows of this SNAPSHOT_DATE
                      INCREMENTAL     the view is read ONCE into a temp table; delete target rows whose
                                      INCREMENTAL_KEYS appear in it; insert it
  4. PURGE          RETENTION_DAYS > 0 (not FULL_REFRESH): delete snapshots older than that.

Every step writes a run-log row with its Snowflake query id. A failed report does not stop the batch;
reports that DEPEND on a failed or skipped report are SKIPPED. Independent reports run in parallel, up
to REPORT_SNAP_CONCURRENCY at a time (default 2: the loads share one Small warehouse).

Only one batch runs at a time across every server sharing this Snowflake account: the LOCK row is taken
with a conditional UPDATE (Snowflake serialises UPDATEs on a table) and kept alive by a heartbeat; a
holder silent for REPORT_SNAP_STALE_MIN minutes is assumed dead and taken over. Runs such a holder left
RUNNING are closed as FAILED 'Interrupted' by close_interrupted().
"""
from __future__ import annotations

import concurrent.futures as cf
import logging
import os
import socket
import threading
import time
import uuid
from datetime import date, datetime, timedelta, timezone

from .. import sf_busy, sfdb, sf_wh
from . import SnapError
from . import sqlguard as G
from . import store as S

log = logging.getLogger("report-snap")

IST = timezone(timedelta(hours=5, minutes=30))
WAREHOUSE = os.getenv("REPORT_SNAP_WAREHOUSE") or sf_wh.COMPUTE_WH
CONCURRENCY = max(1, min(int(os.getenv("REPORT_SNAP_CONCURRENCY") or 2), 8))
STATEMENT_TIMEOUT_S = int(os.getenv("REPORT_SNAP_STMT_TIMEOUT_S") or 3600)
STALE_MIN = int(os.getenv("REPORT_SNAP_STALE_MIN") or 20)
HEARTBEAT_S = 60
INTERRUPTED = "Interrupted"          # how the error of a run closed by close_interrupted() starts (the page reads it)
LOAD_TS = "LOAD_TS"
HOST = socket.gethostname()

# Snowflake result-metadata type code -> family. Only a change of FAMILY counts as drift: a view's
# NUMBER(18,2) against the table's NUMBER(38,2), or VARCHAR(50) against VARCHAR(16777216), loads fine.
_FAMILY = {0: "NUMBER", 1: "NUMBER", 2: "TEXT", 3: "DATE", 4: "TIMESTAMP", 5: "VARIANT", 6: "TIMESTAMP",
           7: "TIMESTAMP", 8: "TIMESTAMP", 9: "OBJECT", 10: "ARRAY", 11: "BINARY", 12: "TIME", 13: "BOOLEAN",
           14: "GEOGRAPHY", 15: "GEOMETRY", 16: "VECTOR"}

_live: dict[int, dict] = {}          # batch_id -> live state, for the page's progress view
_live_lock = threading.Lock()
_proc_slots = threading.BoundedSemaphore(S.SLOTS)     # batches in this process (the Snowflake locks cover other servers)


def now_ist() -> datetime:
    """Naive IST wall time: the app's Snowflake sessions run in Asia/Kolkata, so this binds correctly."""
    return datetime.now(IST).replace(tzinfo=None)


def today_ist() -> date:
    return datetime.now(IST).date()


# ── the day a copy is taken for ──────────────────────────────────────────────────────────────────
# A MIS report's published view (SILVER.VW_MIS_*) always reads the PREVIOUS MONTH END, so a daily copy of it
# held 30-Nov all through December. Those reports are copied for YESTERDAY instead, like the folder dumps: the
# same report SQL with that date in it (the two GEN-CLR reports from 23-Dec-2026, every MIS report from
# 26-Dec-2026). The shared views are not touched, and the other builders' views are copied as they are.
MIS_VIEW_PREFIX = "V2RETAIL.SILVER.VW_MIS_"


def mis_slug_of(view: str) -> str | None:
    """The saved MIS report that publishes `view` (V2RETAIL.SILVER.VW_MIS_<slug>), None when no report does."""
    from ..routes.sf_mis_report import DEF_TBL, _view_name
    rows = sfdb.query(f"SELECT SLUG FROM {DEF_TBL} WHERE IS_DELETED = FALSE", warehouse=sfdb.READ_WH)
    return next((r["SLUG"] for r in rows if _view_name(r["SLUG"]) == view), None)


def source_of(rep: dict, view: str, snap_date: date) -> tuple[str, str | None]:
    """(what to read FROM, the sale / stock day it is for - None when the view decides for itself)."""
    name = ".".join(str(rep[k]).upper() for k in ("VIEW_DATABASE", "VIEW_SCHEMA", "VIEW_NAME"))
    if rep.get("VIEW_MODE") == "MANAGED" or not name.startswith(MIS_VIEW_PREFIX):
        return view, None
    slug = mis_slug_of(name)
    if not slug:
        return view, None
    from ..routes.sf_mis_report import DatedSqlReq, mis_dated_sql
    day = (snap_date - timedelta(days=1)).isoformat()
    return f"({mis_dated_sql(DatedSqlReq(slug=slug, as_of=day))['sql']})", day


def shared_copy(cur, src: str, label: str) -> str:
    """The day's one stored build of a MIS report (routes/mis_snapshot.py), to read instead of `src`.

    The folder dump of the same report runs the very same SQL text for the same day, so until 28-Dec-2026
    every report here was aggregated from the day-wise facts twice each morning. Whichever of the two comes
    first builds the copy, the other reads it; new base data changes the copy's name, so an old one is not
    picked up. Built on the MIS engine's own connection: a table made by this module's role could not be
    read or replaced by the dumps. A failed build fails the report, as a failed live query does - running it
    again live would double the cost. Only a copy this role may not read falls back to the live query."""
    from ..routes import mis_snapshot as M
    if not M.ENABLED:
        return src
    from ..routes import sf_var_combined as base
    conn = base._conn()
    try:
        out = M.ensure(conn.cursor(), src[1:-1], label=f"report snapshot {label}")
    finally:
        conn.close()
    try:
        describe(cur, out["table"])
    except Exception as e:  # noqa: BLE001
        log.warning("[report-snap] %s: cannot read %s, running live: %s", label, out["table"], _short(e))
        return src
    log.info("[report-snap] %s reads %s (%s)", label, out["table"], "reused" if out["reused"] else "built")
    return out["table"]


# ── columns ──────────────────────────────────────────────────────────────────────────────────────
def describe(cur, sql_from: str) -> list[dict]:
    """[{name, type, family}] of `SELECT * FROM <sql_from> LIMIT 0` - metadata only, no rows."""
    from snowflake.connector.constants import FIELD_ID_TO_NAME
    cur.execute(f"SELECT * FROM {sql_from} LIMIT 0")
    return [{"name": d.name, "type": FIELD_ID_TO_NAME.get(d.type_code, str(d.type_code)),
             "family": _FAMILY.get(d.type_code, str(d.type_code)), "scale": d.scale} for d in cur.description]


def _create_expr(c: dict) -> str:
    """A column of the CREATE TABLE ... AS SELECT. Text and fixed-point columns are widened: a view's
    'a' is VARCHAR(1) and its 1 is NUMBER(1,0), and a table copied with those widths would refuse the
    next day's longer value. The FAMILY stays the same, so the drift check is unaffected."""
    q = G.col(c["name"])
    if c["family"] == "TEXT":
        return f"CAST({q} AS VARCHAR) AS {q}"
    if c["type"] == "FIXED":
        return f"CAST({q} AS NUMBER(38, {int(c.get('scale') or 0)})) AS {q}"
    return q


def drift(view_cols: list[dict], table_cols: list[dict], snap_col: str) -> list[str]:
    """Human-readable differences between what the view returns and what the table holds."""
    want = {c["name"]: c for c in view_cols}
    want[snap_col] = {"name": snap_col, "family": "DATE"}
    want[LOAD_TS] = {"name": LOAD_TS, "family": "TIMESTAMP"}
    have = {c["name"]: c for c in table_cols}
    out = []
    for n in want:
        if n not in have:
            out.append(f"column {n} is in the view but not in the table")
    for n in have:
        if n not in want:
            out.append(f"column {n} is in the table but no longer in the view")
    for n, c in want.items():
        h = have.get(n)
        if h and c["family"] != h["family"]:
            out.append(f"column {n} is {c['family']} in the view but {h['family']} in the table")
    return out


def pick_columns(vcols: list[dict], selected: list[str] | None) -> tuple[list[dict], list[str]]:
    """(the view columns to copy, in the view's order; picked names the view no longer returns).
    selected None = every column."""
    if not selected:
        return list(vcols), []
    want = set(selected)
    have = {c["name"] for c in vcols}
    return [c for c in vcols if c["name"] in want], [n for n in selected if n not in have]


def source_columns(db: str, schema: str, name: str) -> dict:
    """The columns of an existing view / table, for the column picker (LIMIT 0: compiled, no rows read)."""
    src = G.fqn(G.database(db), G.ident(schema, "Schema"), G.ident(name, "Object name"))
    with sfdb.session(warehouse=sfdb.READ_WH) as conn:
        cur = conn.cursor()
        try:
            cur.execute(f"ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = {min(STATEMENT_TIMEOUT_S, 600)}")
            cols = describe(cur, src)
        except Exception as e:  # noqa: BLE001
            if "does not exist" in str(e) or "not authorized" in str(e):
                raise SnapError(404, f"{src} does not exist (or this app cannot see it).") from None
            raise SnapError(400, f"Snowflake could not read the columns of {src}: {_short(e)}") from None
    return {"source": src, "columns": cols}


def table_columns(db: str, schema: str, name: str, snap_col: str) -> list[str] | None:
    """The data columns of an existing static table (without the snapshot date and LOAD_TS), or None."""
    with sfdb.session(warehouse=sfdb.READ_WH) as conn:
        cur = conn.cursor()
        cur.execute(f"SELECT TABLE_TYPE FROM {G.database(db)}.INFORMATION_SCHEMA.TABLES "
                    "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s", (schema, name))
        row = cur.fetchone()
        if not row or row[0] != "BASE TABLE":
            return None
        return [c["name"] for c in describe(cur, G.fqn(db, schema, name)) if c["name"] not in (snap_col, LOAD_TS)]


def validate_sql(sql_text: str) -> dict:
    """The 'Validate SQL' button: guard the text, then compile it with LIMIT 0 and return its columns."""
    body = G.view_body(sql_text)
    with sfdb.session(warehouse=sfdb.READ_WH) as conn:
        cur = conn.cursor()
        try:
            cur.execute(f"ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = {min(STATEMENT_TIMEOUT_S, 600)}")
            cols = describe(cur, f"(\n{body}\n)")
            qid = cur.sfqid
        except SnapError:
            raise
        except Exception as e:  # noqa: BLE001
            raise SnapError(400, f"Snowflake could not compile the SQL: {_short(e)}") from None
    names = [c["name"] for c in cols]
    dups = sorted({n for n in names if names.count(n) > 1})
    reserved = [n for n in names if n in ("SNAPSHOT_DATE", LOAD_TS)]
    warnings = []
    if dups:
        warnings.append("Duplicate column names: " + ", ".join(dups) + " - give each an alias.")
    if reserved:
        warnings.append("Column(s) " + ", ".join(reserved) + " clash with the audit columns the static table adds.")
    return {"ok": not dups, "columns": cols, "queryId": qid, "warnings": warnings, "body": body}


def _short(e) -> str:
    """The error in one line. Snowflake puts WHAT is wrong on the 2nd line ("invalid identifier 'X'")."""
    s = str(e).strip()
    return " ".join(ln.strip() for ln in s.splitlines()[:3] if ln.strip())[:800] if s else type(e).__name__


# ── one report ───────────────────────────────────────────────────────────────────────────────────
def run_report(rep: dict, ctx: dict) -> dict:
    """Recreate -> validate -> load -> purge for one report. Never raises; returns its result."""
    run_id = f"{ctx['batch_id']}-{rep['REPORT_ID']}"
    snap_date = ctx["snapshot_date"]
    t0 = now_ist()
    common = dict(batch_id=ctx["batch_id"], run_id=run_id, report=rep, run_type=ctx["run_type"],
                  triggered_by=ctx["triggered_by"], snapshot_date=snap_date)
    S.log_step(**common, step="REPORT", status="RUNNING", started=t0)
    res = {"status": "FAILED", "rowsInserted": None, "rowsDeleted": None, "error": None, "step": None}

    view = G.fqn(rep["VIEW_DATABASE"], rep["VIEW_SCHEMA"], rep["VIEW_NAME"])
    target = G.fqn(rep["TARGET_DATABASE"], rep["TARGET_SCHEMA"], rep["TARGET_TABLE"])
    snap_col = G.ident(rep.get("SNAPSHOT_DATE_COLUMN") or "SNAPSHOT_DATE", "Snapshot date column")
    mode = rep["LOAD_MODE"]

    def step(name, fn):
        res["step"] = name
        ctx["progress"](rep, name)
        s0 = now_ist()
        try:
            out = fn() or {}
        except Exception as e:  # noqa: BLE001
            S.log_step(**common, step=name, status="FAILED", started=s0, ended=now_ist(),
                       query_id=getattr(e, "sfqid", None) or getattr(cur, "sfqid", None), error=_short(e))
            raise
        S.log_step(**common, step=name, status=out.get("status", "SUCCESS"), started=s0, ended=now_ist(),
                   rows_inserted=out.get("ins"), rows_deleted=out.get("del"), query_id=out.get("qid"),
                   error=out.get("note"))
        return out

    cur = None
    try:
        G.writable(rep["TARGET_DATABASE"], rep["TARGET_SCHEMA"], "The target table")
        with sfdb.session(warehouse=WAREHOUSE) as conn:
            cur = conn.cursor()
            cur.execute(f"ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = {STATEMENT_TIMEOUT_S}")

            # 1 ── view
            if rep["VIEW_MODE"] == "MANAGED":
                def recreate():
                    G.writable(rep["VIEW_DATABASE"], rep["VIEW_SCHEMA"], "A managed view")
                    body = G.view_body(rep.get("VIEW_DDL"))
                    cur.execute(f"CREATE OR REPLACE VIEW {view} COPY GRANTS AS\n{body}")
                    return {"qid": cur.sfqid, "note": f"v{rep.get('DDL_VERSION') or 0}"}
                step("VIEW_RECREATE", recreate)

            # 2 ── columns
            state = {}

            def validate():
                state["src"], state["day"] = source_of(rep, view, snap_date)
                try:
                    vcols = describe(cur, state["src"])
                except Exception as e:  # noqa: BLE001
                    if "does not exist" in str(e) or "not authorized" in str(e):
                        raise SnapError(404, f"The source {view} no longer exists - its report may have been "
                                             "deleted or renamed in its builder. Switch this report off or "
                                             "point it at the new view.") from None
                    raise
                qid = cur.sfqid
                picked = S.parse_columns(rep.get("SELECTED_COLUMNS"))
                vcols, gone = pick_columns(vcols, picked)
                if gone and not vcols:
                    raise SnapError(409, "None of the columns picked for this copy are in the view any more ("
                                         + ", ".join(gone[:20]) + "). The table was NOT changed. Pick its columns again.")
                names = [c["name"] for c in vcols]
                dups = sorted({n for n in names if names.count(n) > 1})
                if dups:
                    raise SnapError(400, "The view returns duplicate column names: " + ", ".join(dups))
                clash = [n for n in names if n in (snap_col, LOAD_TS)]
                if clash:
                    raise SnapError(400, f"The view already has column(s) {', '.join(clash)}, which the static "
                                         "table adds itself. Rename them in the view or change the snapshot column.")
                keys = G.key_list(rep.get("INCREMENTAL_KEYS"))
                missing = [k for k in keys if k not in names]
                if mode == "INCREMENTAL" and missing:
                    raise SnapError(400, "Key column(s) not among the copied columns: " + ", ".join(missing))
                note = None
                cur.execute(f"SELECT TABLE_TYPE FROM {G.ident(rep['TARGET_DATABASE'])}.INFORMATION_SCHEMA.TABLES "
                            "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s",
                            (rep["TARGET_SCHEMA"], rep["TARGET_TABLE"]))
                row = cur.fetchone()
                if row and row[0] != "BASE TABLE":
                    raise SnapError(409, f"{target} is a {row[0]}, not a table.")
                if not row:
                    sel = ", ".join(_create_expr(c) for c in vcols)
                    cur.execute(f"CREATE TABLE {target} AS SELECT {sel}, CAST(NULL AS DATE) AS {G.col(snap_col)}, "
                                f"CAST(NULL AS TIMESTAMP_LTZ) AS {LOAD_TS} FROM {state['src']} WHERE 1 = 0")
                    qid = cur.sfqid
                    note = f"created {target} ({len(names)} columns)"
                else:
                    diff = drift(vcols, describe(cur, target), snap_col)
                    if diff:
                        state["rebuild"] = diff
                        note = f"columns changed, table is dropped and created again in LOAD: {'; '.join(diff)}"
                if gone:
                    note = f"picked but no longer in the view (left out): {', '.join(gone)}" + (f" | {note}" if note else "")
                if state["day"]:
                    note = f"sale and stock as of {state['day']}" + (f" | {note}" if note else "")
                note = note[:3900] if note else None
                state["names"], state["keys"], state["vcols"] = names, keys, vcols
                return {"qid": qid, "note": note}
            step("VALIDATE", validate)

            # 3 ── load, in one transaction (or, after a column change, one CREATE OR REPLACE)
            def rebuild():
                cur.execute(f"SELECT COUNT(*) FROM {target}")
                old_rows = int(cur.fetchone()[0] or 0)
                sel = ", ".join(_create_expr(c) for c in state["vcols"])
                cur.execute(f"CREATE OR REPLACE TABLE {target} COPY GRANTS AS SELECT {sel}, "
                            f"%s::DATE AS {G.col(snap_col)}, CAST(CURRENT_TIMESTAMP() AS TIMESTAMP_LTZ) AS {LOAD_TS} "
                            f"FROM {state['src'].replace('%', '%%')}", (snap_date,))
                qid = cur.sfqid
                cur.execute(f"SELECT COUNT(*) FROM {target}")
                inserted = int(cur.fetchone()[0] or 0)
                res["rowsInserted"], res["rowsDeleted"], res["queryId"] = inserted, old_rows, qid
                return {"ins": inserted, "del": old_rows, "qid": qid,
                        "note": f"table dropped and created again with {len(state['names'])} columns "
                                f"({old_rows} old row(s) dropped)"}

            def load():
                cols = ", ".join(G.col(n) for n in state["names"])
                ins_cols = f"{cols}, {G.col(snap_col)}, {LOAD_TS}"
                source = state["src"].replace("%", "%%")       # goes into a statement with %s binds
                if mode == "INCREMENTAL":
                    tmp = f"RS_TMP_{rep['REPORT_ID']}_{uuid.uuid4().hex[:8]}".upper()
                    cur.execute(f"CREATE TEMPORARY TABLE {tmp} AS SELECT {cols} FROM {state['src']}")
                    source = tmp
                cur.execute("BEGIN")
                try:
                    if mode == "FULL_REFRESH":
                        cur.execute(f"DELETE FROM {target}")
                    elif mode == "DAILY_SNAPSHOT":
                        cur.execute(f"DELETE FROM {target} WHERE {G.col(snap_col)} = %s", (snap_date,))
                    else:
                        on = " AND ".join(f"t.{G.col(k)} IS NOT DISTINCT FROM s.{G.col(k)}" for k in state["keys"])
                        keys = ", ".join(G.col(k) for k in state["keys"])
                        cur.execute(f"DELETE FROM {target} t USING (SELECT DISTINCT {keys} FROM {source}) s WHERE {on}")
                    deleted = cur.rowcount or 0
                    cur.execute(f"INSERT INTO {target} ({ins_cols}) SELECT {cols}, %s::DATE, CURRENT_TIMESTAMP() "
                                f"FROM {source}", (snap_date,))
                    inserted, qid = cur.rowcount or 0, cur.sfqid
                    cur.execute("COMMIT")
                except Exception:
                    try:
                        cur.execute("ROLLBACK")
                    except Exception:  # noqa: BLE001
                        pass
                    raise
                res["rowsInserted"], res["rowsDeleted"], res["queryId"] = inserted, deleted, qid
                return {"ins": inserted, "del": deleted, "qid": qid}
            def fill():
                # Scheduled MIS reports share the dumps' build. "Run now" always recalculates: it is pressed
                # after a correction (a plan, a master) that the shared copy may not know about.
                if state["day"] and ctx["run_type"] == "SCHEDULED":
                    live = state["src"]
                    state["src"] = shared_copy(cur, live, rep["REPORT_NAME"])
                    out = (rebuild if state.get("rebuild") else load)()
                    if state["src"] != live:
                        out["note"] = " | ".join(x for x in (out.get("note"), f"read from the day's shared copy {state['src']}") if x)
                    return out
                return (rebuild if state.get("rebuild") else load)()
            step("LOAD", fill)

            # 4 ── purge
            days = int(rep.get("RETENTION_DAYS") or 0)
            if days > 0 and mode != "FULL_REFRESH":
                def purge():
                    cur.execute(f"DELETE FROM {target} WHERE {G.col(snap_col)} < DATEADD(day, %s, %s::DATE)",
                                (-days, snap_date))
                    n = cur.rowcount or 0
                    res["rowsDeleted"] = (res["rowsDeleted"] or 0) + n
                    return {"del": n, "qid": cur.sfqid, "note": f"kept {days} day(s)"}
                step("PURGE", purge)
        res["status"] = "SUCCESS"
    except Exception as e:  # noqa: BLE001
        res["error"] = (e.message if isinstance(e, SnapError) else _short(e))
        log.error("[report-snap] %s (%s) failed at %s: %s", rep["REPORT_NAME"], run_id, res["step"], res["error"])
    S.finish_report_row(run_id, res["status"], now_ist(), res["rowsInserted"], res["rowsDeleted"],
                        f"{res['step']}: {res['error']}" if res["error"] else None, res.get("queryId"))
    res["durationSec"] = round((now_ist() - t0).total_seconds(), 1)
    return res


# ── the batch ────────────────────────────────────────────────────────────────────────────────────
def plan_order(reports: list[dict]) -> list[dict]:
    return sorted(reports, key=lambda r: (int(r.get("RUN_ORDER") or 0), int(r["REPORT_ID"])))


def slots_for(report_ids) -> int:
    """One report takes one slot. A batch of several (Run all, a group) takes them all: it loads CONCURRENCY
    reports at a time by itself, and may include a report another batch would be loading."""
    return 1 if report_ids is not None and len(report_ids) == 1 else S.SLOTS


def _acquire_lock(batch_id: int, holder: str, need: int = 1) -> bool:
    """Take `need` rows of the lock table, or none."""
    got = 0
    try:
        for name in S.LOCK_NAMES:
            got += sfdb.execute(f"""UPDATE {S.T['LOCK']} SET BATCH_ID = @b, HOLDER = @h, ACQUIRED_AT = CURRENT_TIMESTAMP(),
                                 HEARTBEAT_AT = CURRENT_TIMESTAMP()
                             WHERE LOCK_NAME = @n AND (BATCH_ID IS NULL
                                   OR HEARTBEAT_AT < DATEADD(minute, -{STALE_MIN}, CURRENT_TIMESTAMP()))""",
                                {"b": batch_id, "h": holder, "n": name}, warehouse=sfdb.READ_WH)
            if got >= need:
                return True
    except BaseException:
        _release_lock(batch_id)
        raise
    if got:
        _release_lock(batch_id)
    return False


def _same_report_running(batch_id: int, report_id) -> str | None:
    """The other live batch that loads this report, if any: two loads of one table must never overlap.
    Asked AFTER taking a slot, so of two that start together at least one sees the other. A holder without
    a #report tag is a server still on the old code, which could be loading anything."""
    rows = S._q(f"""SELECT HOLDER FROM {S.T['LOCK']} WHERE BATCH_ID IS NOT NULL AND BATCH_ID <> @b
                      AND HEARTBEAT_AT >= DATEADD(minute, -{STALE_MIN}, CURRENT_TIMESTAMP())""", {"b": batch_id})
    for r in rows:
        h = str(r.get("HOLDER") or "")
        if " #" not in h or h.rsplit(" #", 1)[1] == str(int(report_id)):
            return h or "another server"
    return None


def _release_lock(batch_id: int) -> None:
    try:
        sfdb.execute(f"""UPDATE {S.T['LOCK']} SET BATCH_ID = NULL, HOLDER = NULL, HEARTBEAT_AT = NULL
                         WHERE BATCH_ID = @b""", {"b": batch_id}, warehouse=sfdb.READ_WH)
    except Exception as e:  # noqa: BLE001
        log.error("[report-snap] could not release the lock of batch %s: %s (it expires in %s min)",
                  batch_id, e, STALE_MIN)


def current_lock() -> dict | None:
    rows = S._q(f"""SELECT BATCH_ID, HOLDER, ACQUIRED_AT, HEARTBEAT_AT FROM {S.T['LOCK']}
                    WHERE BATCH_ID IS NOT NULL
                      AND HEARTBEAT_AT >= DATEADD(minute, -{STALE_MIN}, CURRENT_TIMESTAMP())""")
    return rows[0] if rows else None


def close_interrupted() -> int:
    """Close runs whose server died (restart, new deploy): nothing is left to finish their rows, so the page
    showed RUNNING for ever and kept Run now disabled. A batch counts as dead by the same rule that lets its
    lock be taken over: no heartbeat for STALE_MIN minutes. If it was alive after all, its own finish
    overwrites this. Returns the number of report rows closed; never raises."""
    with _live_lock:
        mine = [int(b) for b, s in _live.items() if s["status"] == "RUNNING"]
    dead = f"""b.HEARTBEAT_AT < DATEADD(minute, -{STALE_MIN}, CURRENT_TIMESTAMP())"""
    if mine:
        dead += f" AND b.BATCH_ID NOT IN ({', '.join(map(str, mine))})"
    try:
        # END_TIME = the last sign of life; no duration, so it never ranks among the slowest reports.
        n = S._x(f"""UPDATE {S.T['LOG']} l SET STATUS = 'FAILED', END_TIME = GREATEST(b.HEARTBEAT_AT, l.START_TIME),
                         ERROR_MESSAGE = @a || COALESCE(b.HOST_NAME, 'the server') || @m
                       FROM {S.T['BATCH']} b
                      WHERE b.BATCH_ID = l.BATCH_ID AND l.STEP = 'REPORT' AND l.STATUS = 'RUNNING' AND {dead}""",
                 {"a": INTERRUPTED + ": the app on ",
                  "m": " stopped during this run (restart or new deploy). Snowflake may still have finished the "
                       "load - check Preview, or run it again."})
        S._x(f"""UPDATE {S.T['BATCH']} b SET STATUS = 'FAILED', END_TIME = b.HEARTBEAT_AT, SUMMARY = @m
                  WHERE b.STATUS = 'RUNNING' AND {dead}""",
             {"m": INTERRUPTED + ": the app stopped during this batch (restart or new deploy)."})
    except Exception as e:  # noqa: BLE001
        log.error("[report-snap] could not close interrupted runs: %s", e)
        return 0
    if n:
        log.warning("[report-snap] closed %s interrupted run(s)", n)
    return n


def list_reports() -> list[dict]:
    """The page's list. Interrupted runs are closed first; that costs a write only when a report has been
    RUNNING for longer than STALE_MIN."""
    rows = S.list_reports()
    if any(_overdue(r) for r in rows) and close_interrupted():
        rows = S.list_reports()
    return rows


def _overdue(r: dict) -> bool:
    if r.get("LAST_STATUS") != "RUNNING" or not r.get("LAST_START"):
        return False
    t = datetime.fromisoformat(str(r["LAST_START"]))
    if t.tzinfo is None:
        t = t.replace(tzinfo=IST)
    return datetime.now(IST) - t > timedelta(minutes=STALE_MIN)


def _begin(report_ids, run_type: str, triggered_by: str, group) -> dict:
    """Take the locks and write the batch row. Raises SnapError(409) when no slot is free."""
    S.ensure_tables()
    need = slots_for(report_ids)
    held_here = 0
    while held_here < need and _proc_slots.acquire(blocking=False):
        held_here += 1
    if held_here < need:
        if held_here:
            _proc_slots.release(held_here)
        raise SnapError(409, "A snapshot batch is already running on this server.")
    try:
        batch_id = int(sfdb.scalar(f"SELECT {S.SEQ_BATCH}.NEXTVAL AS ID", warehouse=sfdb.READ_WH))
        tag = f" #{int(report_ids[0])}" if need == 1 and report_ids else ""
        if not _acquire_lock(batch_id, f"{HOST} {triggered_by}"[:180] + tag, need):
            held = current_lock() or {}
            raise SnapError(409, f"A snapshot batch is already running (batch {held.get('BATCH_ID', '?')} "
                                 f"on {held.get('HOLDER', 'another server')}). Try again when it finishes.")
        try:
            busy = _same_report_running(batch_id, report_ids[0]) if tag else None
            if busy:
                raise SnapError(409, f"This report is already being loaded by {busy}. Try again when it finishes.")
            close_interrupted()                # what a dead holder left RUNNING, now that its lock is ours
            reports = plan_order(S.reports_for_run(report_ids, group))
            snap = today_ist()
            sfdb.execute(f"""INSERT INTO {S.T['BATCH']} (BATCH_ID, RUN_TYPE, TRIGGERED_BY, SCHEDULE_GROUP, HOST_NAME,
                                 STATUS, SNAPSHOT_DATE, REPORTS_TOTAL, HEARTBEAT_AT)
                             SELECT @b, @rt, @tb, @g, @h, 'RUNNING', @d, @n, CURRENT_TIMESTAMP()""",
                         {"b": batch_id, "rt": run_type, "tb": triggered_by, "g": group, "h": HOST, "d": snap,
                          "n": len(reports)}, warehouse=sfdb.READ_WH)
        except BaseException:
            _release_lock(batch_id)
            raise
    except BaseException:
        _proc_slots.release(need)
        raise
    state = {"batchId": batch_id, "status": "RUNNING", "runType": run_type, "triggeredBy": triggered_by,
             "snapshotDate": snap.isoformat(), "startedAt": now_ist().isoformat(), "total": len(reports),
             "finished": 0, "cancel": False,
             "reports": {int(r["REPORT_ID"]): {"name": r["REPORT_NAME"], "status": "PENDING", "step": None}
                         for r in reports}}
    with _live_lock:
        _live[batch_id] = state
        for old in sorted(_live)[:-20]:
            _live.pop(old, None)
    return {"batch_id": batch_id, "reports": reports, "snapshot_date": snap, "state": state, "slots": need}


def _execute(b: dict, run_type: str, triggered_by: str, on_progress=None, cancelled=None) -> dict:
    batch_id, reports, state = b["batch_id"], b["reports"], b["state"]
    stop_beat = threading.Event()

    def beat():
        while not stop_beat.wait(HEARTBEAT_S):
            try:
                with sf_busy.quiet():
                    wh = sf_busy.background_wh(sfdb.READ_WH)
                    sfdb.execute(f"UPDATE {S.T['LOCK']} SET HEARTBEAT_AT = CURRENT_TIMESTAMP() "
                                 "WHERE BATCH_ID = @b", {"b": batch_id}, warehouse=wh)
                    sfdb.execute(f"UPDATE {S.T['BATCH']} SET HEARTBEAT_AT = CURRENT_TIMESTAMP() WHERE BATCH_ID = @b",
                                 {"b": batch_id}, warehouse=wh)
            except Exception as e:  # noqa: BLE001
                log.warning("[report-snap] heartbeat of batch %s failed: %s", batch_id, e)
            if on_progress:
                on_progress(state, beat=True)
    threading.Thread(target=beat, name=f"report-snap-beat-{batch_id}", daemon=True).start()

    def progress(rep, step_name):
        r = state["reports"].get(int(rep["REPORT_ID"]))
        if r:
            r["status"], r["step"] = "RUNNING", step_name
        if on_progress:
            on_progress(state)

    ctx = {"batch_id": batch_id, "snapshot_date": b["snapshot_date"], "run_type": run_type,
           "triggered_by": triggered_by, "progress": progress}
    results: dict[int, dict] = {}
    in_batch = {int(r["REPORT_ID"]) for r in reports}
    pending = list(reports)
    running: dict[cf.Future, dict] = {}

    def skip(rep, why):
        rid = int(rep["REPORT_ID"])
        results[rid] = {"status": "SKIPPED", "error": why}
        t = now_ist()
        S.log_step(batch_id=batch_id, run_id=f"{batch_id}-{rid}", report=rep, run_type=run_type,
                   triggered_by=triggered_by, snapshot_date=b["snapshot_date"], step="REPORT", status="SKIPPED",
                   started=t, ended=t, error=why)
        state["reports"][rid].update(status="SKIPPED", error=why)
        state["finished"] += 1

    try:
        with cf.ThreadPoolExecutor(max_workers=CONCURRENCY, thread_name_prefix=f"report-snap-{batch_id}") as pool:
            while pending or running:
                stop = state["cancel"] or bool(cancelled and cancelled())
                progressed = False
                for rep in list(pending):
                    dep = rep.get("DEPENDS_ON_REPORT_ID")
                    dep = int(dep) if dep is not None else None
                    if stop:
                        pending.remove(rep)
                        skip(rep, "batch stopped by user before this report started")
                        progressed = True
                        continue
                    if dep is not None and dep in in_batch:
                        d = results.get(dep)
                        if d is None:
                            continue                       # dependency still pending or running
                        if d["status"] != "SUCCESS":
                            pending.remove(rep)
                            dep_name = state["reports"].get(dep, {}).get("name", dep)
                            skip(rep, f"depends on '{dep_name}', which {d['status'].lower()}")
                            progressed = True
                            continue
                    if len(running) >= CONCURRENCY:
                        break
                    pending.remove(rep)
                    running[pool.submit(run_report, rep, ctx)] = rep
                    progressed = True
                if not running:
                    if pending and not progressed:
                        for rep in list(pending):          # only unresolvable dependencies are left
                            pending.remove(rep)
                            skip(rep, "dependency loop - check DEPENDS_ON")
                    continue
                done, _ = cf.wait(list(running), timeout=5, return_when=cf.FIRST_COMPLETED)
                for fut in done:
                    rep = running.pop(fut)
                    rid = int(rep["REPORT_ID"])
                    try:
                        r = fut.result()
                    except Exception as e:  # noqa: BLE001 - run_report never raises; belt and braces
                        r = {"status": "FAILED", "error": _short(e)}
                    results[rid] = r
                    state["reports"][rid].update(status=r["status"], step=None, error=r.get("error"),
                                                 rows=r.get("rowsInserted"), durationSec=r.get("durationSec"))
                    state["finished"] += 1
                    if on_progress:
                        on_progress(state)
    finally:
        stop_beat.set()
        ok = sum(1 for r in results.values() if r["status"] == "SUCCESS")
        failed = sum(1 for r in results.values() if r["status"] == "FAILED")
        skipped = sum(1 for r in results.values() if r["status"] == "SKIPPED")
        if state["cancel"] or (cancelled and cancelled()):
            status = "CANCELLED"
        elif failed == 0 and skipped == 0:
            status = "SUCCESS"
        elif ok:
            status = "PARTIAL"
        else:
            status = "FAILED"
        lines = [f"{ok} loaded, {failed} failed, {skipped} skipped of {len(reports)}"]
        for rid, r in results.items():
            if r["status"] != "SUCCESS":
                lines.append(f"{state['reports'][rid]['name']}: {r['status']} - {r.get('error') or ''}")
        summary = " | ".join(lines)[:4000]
        try:
            sfdb.execute(f"""UPDATE {S.T['BATCH']} SET STATUS = @st, END_TIME = CURRENT_TIMESTAMP(), REPORTS_SUCCESS = @ok,
                                 REPORTS_FAILED = @f, REPORTS_SKIPPED = @s, SUMMARY = @sum WHERE BATCH_ID = @b""",
                         {"st": status, "ok": ok, "f": failed, "s": skipped, "sum": summary, "b": batch_id},
                         warehouse=sfdb.READ_WH)
        except Exception as e:  # noqa: BLE001
            log.error("[report-snap] could not close batch %s: %s", batch_id, e)
        _release_lock(batch_id)
        _proc_slots.release(b["slots"])
        state.update(status=status, summary=summary, endedAt=now_ist().isoformat())
        log.info("[report-snap] batch %s %s: %s", batch_id, status, summary)
    return {"batchId": batch_id, "status": status, "success": ok, "failed": failed, "skipped": skipped,
            "total": len(reports), "summary": summary}


def run_batch(report_ids=None, run_type: str = "SCHEDULED", triggered_by: str = "scheduler", group=None,
              on_progress=None, cancelled=None, began=None) -> dict:
    """Run synchronously (the Dump Scheduler job calls this). Raises SnapError(409) when no slot is free.
    began() is called once the batch holds its slot."""
    b = _begin(report_ids, run_type, triggered_by, group)
    if began:
        began()
    return _execute(b, run_type, triggered_by, on_progress, cancelled)


def start_batch(report_ids=None, run_type: str = "MANUAL", triggered_by: str = "", group=None) -> int:
    """Run Now from the page: take the lock here (so a conflict is answered at once), run in the background."""
    b = _begin(report_ids, run_type, triggered_by, group)
    threading.Thread(target=_execute, args=(b, run_type, triggered_by), name=f"report-snap-{b['batch_id']}",
                     daemon=True).start()
    return b["batch_id"]


def live(batch_id: int | None = None) -> dict | None:
    with _live_lock:
        if batch_id is None:
            running = [s for s in _live.values() if s["status"] == "RUNNING"]
            return running[-1] if running else None
        return _live.get(int(batch_id))


def cancel(batch_id: int) -> bool:
    """Stop starting new reports; the ones already running finish (a load is one transaction)."""
    with _live_lock:
        s = _live.get(int(batch_id))
        if not s or s["status"] != "RUNNING":
            return False
        s["cancel"] = True
        return True


# ── preview ──────────────────────────────────────────────────────────────────────────────────────
def preview(rep: dict, limit: int = 100) -> dict:
    """Top `limit` rows of the latest copy in the static table. The live view is never queried here: it is
    slow and is not what the page shows. Columns are listed explicitly, never SELECT * into the app."""
    limit = max(1, min(int(limit), 500))
    out = {"static": None}
    target = G.fqn(rep["TARGET_DATABASE"], rep["TARGET_SCHEMA"], rep["TARGET_TABLE"])
    snap_col = G.ident(rep.get("SNAPSHOT_DATE_COLUMN") or "SNAPSHOT_DATE")
    with sfdb.session(warehouse=sfdb.READ_WH) as conn:
        cur = conn.cursor()
        cur.execute("ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = 300")
        try:
            cur.execute(f"SELECT TABLE_TYPE FROM {G.ident(rep['TARGET_DATABASE'])}.INFORMATION_SCHEMA.TABLES "
                        "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s", (rep["TARGET_SCHEMA"], rep["TARGET_TABLE"]))
            if not cur.fetchone():
                out["static"] = {"error": f"{target} does not exist yet - it is created by the first run."}
            else:
                cols = describe(cur, target)
                sel = ", ".join(G.col(c["name"]) for c in cols)
                cur.execute(f"SELECT MAX({G.col(snap_col)}) FROM {target}")
                latest = cur.fetchone()[0]
                cur.execute(f"SELECT {sel} FROM {target} WHERE {G.col(snap_col)} = %s LIMIT {limit}", (latest,))
                out["static"] = {"columns": [c["name"] for c in cols], "snapshotDate": S.plain(latest),
                                 "rows": [[S.plain(v) for v in r] for r in cur.fetchall()], "queryId": cur.sfqid}
        except Exception as e:  # noqa: BLE001
            out["static"] = {"error": _short(e)}
    return out
