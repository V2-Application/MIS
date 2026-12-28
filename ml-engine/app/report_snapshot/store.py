"""Report Snapshots: the registry, DDL history, audit, batch and run-log tables (V2RETAIL.APP_OPS).

Every value goes in as a bind parameter (sfdb's @name binds). The only text placed into SQL is the
table names below, which are constants. Tables are created on first use from
deploy/snowflake/report_snapshots.sql, the same file an admin can run by hand.
"""
from __future__ import annotations

import json
import logging
import os
import threading
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path

from .. import sfdb
from . import SnapError
from . import sqlguard as G

log = logging.getLogger("report-snap")

SCHEMA = os.getenv("REPORT_SNAP_SCHEMA") or "V2RETAIL.APP_OPS"
T = {
    "CONFIG": f"{SCHEMA}.REPORT_SNAPSHOT_CONFIG",
    "HISTORY": f"{SCHEMA}.REPORT_VIEW_DDL_HISTORY",
    "BATCH": f"{SCHEMA}.REPORT_SNAPSHOT_BATCH",
    "LOG": f"{SCHEMA}.REPORT_SNAPSHOT_RUN_LOG",
    "LOCK": f"{SCHEMA}.REPORT_SNAPSHOT_LOCK",
    "AUDIT": f"{SCHEMA}.REPORT_SNAPSHOT_AUDIT",
}
SEQ_CONFIG = f"{SCHEMA}.SEQ_REPORT_SNAPSHOT_CONFIG"
SEQ_BATCH = f"{SCHEMA}.SEQ_REPORT_SNAPSHOT_BATCH"
_WH = sfdb.READ_WH

LOAD_MODES = ("FULL_REFRESH", "DAILY_SNAPSHOT", "INCREMENTAL")
VIEW_MODES = ("MANAGED", "EXISTING")
CONFIG_COLS = """REPORT_ID, REPORT_NAME, CATEGORY, DESCRIPTION, VIEW_MODE, VIEW_DATABASE, VIEW_SCHEMA,
    VIEW_NAME, DDL_VERSION, TARGET_DATABASE, TARGET_SCHEMA, TARGET_TABLE, LOAD_MODE, SNAPSHOT_DATE_COLUMN,
    INCREMENTAL_KEYS, SELECTED_COLUMNS, RETENTION_DAYS, SCHEDULE_GROUP, RUN_ORDER, DEPENDS_ON_REPORT_ID, IS_ACTIVE,
    CREATED_BY, CREATED_ON, UPDATED_BY, UPDATED_ON"""

_DDL_FILE = Path(__file__).resolve().parents[3] / "deploy" / "snowflake" / "report_snapshots.sql"
_ready = False
_ready_lock = threading.Lock()
# One row of the LOCK table per batch that may run at once, on all servers together (28-Dec-2026: two, was one).
# 'BATCH' stays the first name: a server still on the old code takes that row only. 1 = the old behaviour.
SLOTS = max(1, min(int(os.getenv("REPORT_SNAP_PARALLEL") or 2), 4))
LOCK_NAMES = ["BATCH"] + [f"BATCH_{i}" for i in range(2, SLOTS + 1)]


# ── setup ────────────────────────────────────────────────────────────────────────────────────────
def _ddl_statements() -> list[str]:
    text = _DDL_FILE.read_text(encoding="utf-8")
    if SCHEMA != "V2RETAIL.APP_OPS":
        text = text.replace("V2RETAIL.APP_OPS.", f"{SCHEMA}.")
    body = "\n".join(ln for ln in text.splitlines() if not ln.lstrip().startswith("--"))
    return [s.strip() for s in body.split(";") if s.strip()]


def ensure_tables() -> None:
    """Run the idempotent DDL once per process (retried on the next call after a failure)."""
    global _ready
    if _ready:
        return
    with _ready_lock:
        if _ready:
            return
        for stmt in _ddl_statements():
            sfdb.execute(stmt, warehouse=_WH)
        sfdb.execute(f"""MERGE INTO {T['LOCK']} t USING (SELECT COLUMN1 AS LOCK_NAME
                                                       FROM VALUES {", ".join(f"('{n}')" for n in LOCK_NAMES)}) s
                         ON t.LOCK_NAME = s.LOCK_NAME
                         WHEN NOT MATCHED THEN INSERT (LOCK_NAME) VALUES (s.LOCK_NAME)""", warehouse=_WH)
        _ready = True
        log.info("[report-snap] tables ready in %s", SCHEMA)


# ── JSON-friendly rows ───────────────────────────────────────────────────────────────────────────
def plain(v):
    if isinstance(v, datetime):
        return v.isoformat()
    if isinstance(v, date):
        return v.isoformat()
    if isinstance(v, Decimal):
        return int(v) if v == v.to_integral_value() else float(v)
    if isinstance(v, (bytes, bytearray)):
        return v.hex()
    return v


def as_dict(row) -> dict:
    return {str(k).upper(): plain(v) for k, v in dict(row).items()}


def _q(sql, params=None):
    ensure_tables()
    return [as_dict(r) for r in sfdb.query(sql, params or {}, warehouse=_WH)]


def _x(sql, params=None) -> int:
    ensure_tables()
    return sfdb.execute(sql, params or {}, warehouse=_WH)


# ── registry ─────────────────────────────────────────────────────────────────────────────────────
def list_reports(include_inactive: bool = True) -> list[dict]:
    """Every report with its latest overall run (STEP = 'REPORT')."""
    where = "c.IS_DELETED = FALSE" + ("" if include_inactive else " AND c.IS_ACTIVE = TRUE")
    return _q(f"""
        WITH last AS (
            SELECT REPORT_ID, STATUS, START_TIME, END_TIME, DURATION_SEC, ROWS_INSERTED, ROWS_DELETED,
                   ERROR_MESSAGE, BATCH_ID, SNAPSHOT_DATE
              FROM {T['LOG']} WHERE STEP = 'REPORT'
            QUALIFY ROW_NUMBER() OVER (PARTITION BY REPORT_ID ORDER BY START_TIME DESC, LOG_ID DESC) = 1)
        SELECT {", ".join("c." + c.strip() for c in CONFIG_COLS.split(","))},
               l.STATUS AS LAST_STATUS, l.START_TIME AS LAST_START, l.END_TIME AS LAST_END,
               l.DURATION_SEC AS LAST_DURATION_SEC, l.ROWS_INSERTED AS LAST_ROWS, l.ERROR_MESSAGE AS LAST_ERROR,
               l.BATCH_ID AS LAST_BATCH_ID, l.SNAPSHOT_DATE AS LAST_SNAPSHOT_DATE
          FROM {T['CONFIG']} c LEFT JOIN last l ON l.REPORT_ID = c.REPORT_ID
         WHERE {where}
         ORDER BY c.RUN_ORDER, c.REPORT_NAME""")


def get_report(report_id: int, *, with_ddl: bool = True) -> dict:
    cols = CONFIG_COLS + (", VIEW_DDL" if with_ddl else "")
    rows = _q(f"SELECT {cols} FROM {T['CONFIG']} WHERE REPORT_ID = @id AND IS_DELETED = FALSE",
              {"id": int(report_id)})
    if not rows:
        raise SnapError(404, f"Report {report_id} not found.")
    return rows[0]


def reports_for_run(report_ids=None, group=None) -> list[dict]:
    """Explicit ids run even when inactive (a deliberate Run Now); otherwise only active reports."""
    cols = CONFIG_COLS + ", VIEW_DDL"
    if report_ids:
        ids = [int(i) for i in report_ids]
        binds = {f"i{n}": v for n, v in enumerate(ids)}
        inlist = ", ".join(f"@i{n}" for n in range(len(ids)))
        return _q(f"SELECT {cols} FROM {T['CONFIG']} WHERE IS_DELETED = FALSE AND REPORT_ID IN ({inlist})", binds)
    if group:
        return _q(f"""SELECT {cols} FROM {T['CONFIG']} WHERE IS_DELETED = FALSE AND IS_ACTIVE = TRUE
                      AND SCHEDULE_GROUP = @g""", {"g": str(group).upper()})
    return _q(f"SELECT {cols} FROM {T['CONFIG']} WHERE IS_DELETED = FALSE AND IS_ACTIVE = TRUE")


def _name_taken(name: str, exclude_id) -> bool:
    rows = _q(f"""SELECT REPORT_ID FROM {T['CONFIG']} WHERE IS_DELETED = FALSE AND UPPER(REPORT_NAME) = UPPER(@n)
                  AND (@x IS NULL OR REPORT_ID <> @x)""", {"n": name, "x": exclude_id})
    return bool(rows)


def _object_owner(kind: str, db: str, schema: str, name: str, exclude_id):
    """Another live report already using this view / target table, or None."""
    if kind in ("view", "source"):
        managed = "AND VIEW_MODE = 'MANAGED'" if kind == "view" else ""
        sql = f"""SELECT REPORT_ID, REPORT_NAME FROM {T['CONFIG']} WHERE IS_DELETED = FALSE {managed}
                  AND VIEW_DATABASE = @d AND VIEW_SCHEMA = @s AND VIEW_NAME = @n AND (@x IS NULL OR REPORT_ID <> @x)"""
    else:
        sql = f"""SELECT REPORT_ID, REPORT_NAME FROM {T['CONFIG']} WHERE IS_DELETED = FALSE
                  AND TARGET_DATABASE = @d AND TARGET_SCHEMA = @s AND TARGET_TABLE = @n AND (@x IS NULL OR REPORT_ID <> @x)"""
    rows = _q(sql, {"d": db, "s": schema, "n": name, "x": exclude_id})
    return rows[0] if rows else None


def object_type(db: str, schema: str, name: str):
    """'VIEW' / 'BASE TABLE' / ... for an existing object, or None. Names are checked identifiers."""
    db = G.database(db)
    rows = sfdb.query(f"""SELECT TABLE_TYPE FROM {db}.INFORMATION_SCHEMA.TABLES
                          WHERE TABLE_SCHEMA = @s AND TABLE_NAME = @n""",
                      {"s": G.ident(schema, "Schema"), "n": G.ident(name, "Object name")}, warehouse=_WH)
    return rows[0]["TABLE_TYPE"] if rows else None


def _dependency_cycle(report_id, depends_on) -> bool:
    if not depends_on:
        return False
    parents = {int(r["REPORT_ID"]): r["DEPENDS_ON_REPORT_ID"] for r in
               _q(f"SELECT REPORT_ID, DEPENDS_ON_REPORT_ID FROM {T['CONFIG']} WHERE IS_DELETED = FALSE")}
    seen, cur = set(), int(depends_on)
    while cur is not None:
        if report_id is not None and cur == int(report_id):
            return True
        if cur in seen:
            return True
        seen.add(cur)
        nxt = parents.get(cur)
        cur = int(nxt) if nxt is not None else None
    return False


MAX_COLUMNS = 5000


def parse_columns(value) -> list[str] | None:
    """The columns picked for the static table: a list, its JSON text, or 'A, B'. None / '' / 'ALL' = every
    column of the view (and the table follows the view). An empty list is refused - a table needs a column.
    Names are matched against the view's own column names at save and at every run, and always quoted."""
    if value is None:
        return None
    if isinstance(value, str):
        v = value.strip()
        if not v or v.upper() == "ALL":
            return None
        if v.startswith("["):
            try:
                value = json.loads(v)
            except ValueError:
                raise SnapError(400, "Selected columns are not a valid list.") from None
        else:
            value = v.split(",")
    if not isinstance(value, (list, tuple)):
        raise SnapError(400, "Selected columns must be a list of column names.")
    out, seen = [], set()
    for c in value:
        n = str(c if c is not None else "").strip()
        if not n:
            continue
        if len(n) > 255 or any(ord(ch) < 32 for ch in n):
            raise SnapError(400, f"Column name '{n[:60]}' is not allowed.")
        if n not in seen:
            seen.add(n)
            out.append(n)
    if not out:
        raise SnapError(400, "Pick at least one column to copy.")
    if len(out) > MAX_COLUMNS:
        raise SnapError(400, f"At most {MAX_COLUMNS} columns.")
    return out


def normalise(body: dict, existing: dict | None) -> dict:
    """Check and clean a create / update body. Returns the CONFIG values (VIEW_DDL = the checked body)."""
    b = dict(body or {})
    cur = existing or {}

    def pick(k, default=None):
        v = b.get(k)
        return cur.get(k, default) if v is None else v

    name = str(pick("REPORT_NAME", "") or "").strip()
    if not name or len(name) > 120:
        raise SnapError(400, "Report name is required (up to 120 characters).")
    rid = cur.get("REPORT_ID")
    if _name_taken(name, rid):
        raise SnapError(409, f"A report called '{name}' already exists.")

    view_mode = str(pick("VIEW_MODE", "MANAGED") or "MANAGED").upper()
    if view_mode not in VIEW_MODES:
        raise SnapError(400, "View mode must be MANAGED or EXISTING.")
    vdb = G.database(pick("VIEW_DATABASE", "V2RETAIL"))
    vsch = G.ident(pick("VIEW_SCHEMA", "REPORTING"), "View schema")
    vname = G.ident(pick("VIEW_NAME"), "View name")
    tdb = G.database(pick("TARGET_DATABASE", "V2RETAIL"))
    tsch = G.ident(pick("TARGET_SCHEMA", "REPORTING"), "Target schema")
    tname = G.ident(pick("TARGET_TABLE"), "Target table")
    G.writable(tdb, tsch, "The target table")
    if (vdb, vsch, vname) == (tdb, tsch, tname):
        raise SnapError(400, "The view and the target table cannot have the same name.")

    ddl = None
    if view_mode == "MANAGED":
        G.writable(vdb, vsch, "A managed view")
        ddl = G.view_body(pick("VIEW_DDL"))
        other = _object_owner("view", vdb, vsch, vname, rid)
        if other:
            raise SnapError(409, f"View {vdb}.{vsch}.{vname} is already managed by report '{other['REPORT_NAME']}'.")
        changed_name = (vdb, vsch, vname) != (cur.get("VIEW_DATABASE"), cur.get("VIEW_SCHEMA"), cur.get("VIEW_NAME"))
        if changed_name and object_type(vdb, vsch, vname):
            raise SnapError(409, f"{vdb}.{vsch}.{vname} already exists in Snowflake and is not managed by this "
                                 "page. Pick another name, or register it with View mode EXISTING.")
    else:
        # EXISTING: a Report Builder view, a master table / view, or any other view or table - copied as it is.
        if object_type(vdb, vsch, vname) is None:
            raise SnapError(400, f"{vdb}.{vsch}.{vname} does not exist (or this app cannot see it).")
        other = _object_owner("source", vdb, vsch, vname, rid)
        if other:
            raise SnapError(409, f"{vdb}.{vsch}.{vname} is already copied by report '{other['REPORT_NAME']}'.")

    other = _object_owner("table", tdb, tsch, tname, rid)
    if other:
        raise SnapError(409, f"Target {tdb}.{tsch}.{tname} is already loaded by report '{other['REPORT_NAME']}'.")
    ttype = object_type(tdb, tsch, tname)
    if ttype and ttype != "BASE TABLE":
        raise SnapError(409, f"{tdb}.{tsch}.{tname} exists and is a {ttype}, not a table.")

    load_mode = str(pick("LOAD_MODE", "DAILY_SNAPSHOT") or "").upper()
    if load_mode not in LOAD_MODES:
        raise SnapError(400, f"Load mode must be one of {', '.join(LOAD_MODES)}.")
    snap_col = G.ident(pick("SNAPSHOT_DATE_COLUMN", "SNAPSHOT_DATE") or "SNAPSHOT_DATE", "Snapshot date column")
    if snap_col == "LOAD_TS":
        raise SnapError(400, "LOAD_TS is the load-time audit column; pick another snapshot date column name.")
    keys = G.key_list(pick("INCREMENTAL_KEYS", ""))
    if load_mode == "INCREMENTAL" and not keys:
        raise SnapError(400, "INCREMENTAL needs key column(s): the rows with these keys are replaced on each run.")
    cols = parse_columns(b["SELECTED_COLUMNS"] if "SELECTED_COLUMNS" in b else cur.get("SELECTED_COLUMNS"))
    if cols is not None:
        clash = [c for c in cols if c in (snap_col, "LOAD_TS")]
        if clash:
            raise SnapError(400, f"Column(s) {', '.join(clash)} clash with the columns the static table adds itself.")
        if load_mode == "INCREMENTAL":
            out = [k for k in keys if k not in cols]
            if out:
                raise SnapError(400, "Key column(s) must be among the copied columns: " + ", ".join(out))

    def as_int(k, default, lo, hi, label):
        v = pick(k, default)
        try:
            v = int(v)
        except (TypeError, ValueError):
            raise SnapError(400, f"{label} must be a whole number.") from None
        if not lo <= v <= hi:
            raise SnapError(400, f"{label} must be between {lo} and {hi}.")
        return v

    retention = as_int("RETENTION_DAYS", 0, 0, 3650, "Retention days")
    run_order = as_int("RUN_ORDER", 100, 0, 100000, "Run order")
    group = G.ident(pick("SCHEDULE_GROUP", "DAILY") or "DAILY", "Schedule group")
    dep = b.get("DEPENDS_ON_REPORT_ID", cur.get("DEPENDS_ON_REPORT_ID"))
    dep = int(dep) if dep not in (None, "", 0, "0") else None
    if dep is not None:
        if rid is not None and dep == int(rid):
            raise SnapError(400, "A report cannot depend on itself.")
        get_report(dep, with_ddl=False)
        if _dependency_cycle(rid, dep):
            raise SnapError(400, "That dependency would make a loop (A depends on B depends on A).")
    active = b.get("IS_ACTIVE", cur.get("IS_ACTIVE", True))
    category = str(pick("CATEGORY", "") or "").strip()[:60] or None
    desc = str(pick("DESCRIPTION", "") or "").strip()[:1000] or None
    return {
        "REPORT_NAME": name, "CATEGORY": category, "DESCRIPTION": desc, "VIEW_MODE": view_mode,
        "VIEW_DATABASE": vdb, "VIEW_SCHEMA": vsch, "VIEW_NAME": vname, "VIEW_DDL": ddl,
        "TARGET_DATABASE": tdb, "TARGET_SCHEMA": tsch, "TARGET_TABLE": tname, "LOAD_MODE": load_mode,
        "SNAPSHOT_DATE_COLUMN": snap_col, "INCREMENTAL_KEYS": ", ".join(keys) or None,
        "SELECTED_COLUMNS": json.dumps(cols) if cols is not None else None,
        "RETENTION_DAYS": retention, "SCHEDULE_GROUP": group, "RUN_ORDER": run_order,
        "DEPENDS_ON_REPORT_ID": dep, "IS_ACTIVE": bool(active),
    }


_WRITE_COLS = ("REPORT_NAME", "CATEGORY", "DESCRIPTION", "VIEW_MODE", "VIEW_DATABASE", "VIEW_SCHEMA", "VIEW_NAME",
               "VIEW_DDL", "TARGET_DATABASE", "TARGET_SCHEMA", "TARGET_TABLE", "LOAD_MODE", "SNAPSHOT_DATE_COLUMN",
               "INCREMENTAL_KEYS", "SELECTED_COLUMNS", "RETENTION_DAYS", "SCHEDULE_GROUP", "RUN_ORDER", "DEPENDS_ON_REPORT_ID", "IS_ACTIVE")


def _latest_version(report_id: int):
    rows = _q(f"""SELECT VERSION_NO, DDL_HASH FROM {T['HISTORY']} WHERE REPORT_ID = @id
                  ORDER BY VERSION_NO DESC LIMIT 1""", {"id": report_id})
    return rows[0] if rows else None


def _add_version(report_id: int, ddl: str, user: str, note: str | None) -> int:
    """A new history row when the definition really changed; returns the current version number."""
    h = G.ddl_hash(ddl)
    last = _latest_version(report_id)
    if last and last["DDL_HASH"] == h:
        return int(last["VERSION_NO"])
    ver = (int(last["VERSION_NO"]) if last else 0) + 1
    _x(f"""INSERT INTO {T['HISTORY']} (REPORT_ID, VERSION_NO, VIEW_DDL, DDL_HASH, CHANGE_NOTE, SAVED_BY)
           SELECT @id, @v, @ddl, @h, @note, @by""",
       {"id": report_id, "v": ver, "ddl": ddl, "h": h, "note": (note or "")[:500] or None, "by": user})
    return ver


def create_report(body: dict, user: str, ip: str | None = None) -> dict:
    vals = normalise(body, None)
    rid = int(sfdb.scalar(f"SELECT {SEQ_CONFIG}.NEXTVAL AS ID", warehouse=_WH))
    cols = ", ".join(("REPORT_ID",) + _WRITE_COLS + ("CREATED_BY", "UPDATED_BY", "UPDATED_ON"))
    binds = ", ".join(["@REPORT_ID"] + [f"@{c}" for c in _WRITE_COLS] + ["@BY", "@BY", "CURRENT_TIMESTAMP()"])
    _x(f"INSERT INTO {T['CONFIG']} ({cols}) SELECT {binds}", {**vals, "REPORT_ID": rid, "BY": user})
    if vals["VIEW_DDL"]:
        ver = _add_version(rid, vals["VIEW_DDL"], user, body.get("CHANGE_NOTE") or "created")
        _x(f"UPDATE {T['CONFIG']} SET DDL_VERSION = @v WHERE REPORT_ID = @id", {"v": ver, "id": rid})
    audit(rid, "CREATE", user, ip, None, vals)
    return get_report(rid)


def update_report(report_id: int, body: dict, user: str, ip: str | None = None) -> dict:
    old = get_report(report_id)
    vals = normalise(body, old)
    ver = int(old.get("DDL_VERSION") or 0)
    if vals["VIEW_DDL"]:
        ver = _add_version(int(report_id), vals["VIEW_DDL"], user, body.get("CHANGE_NOTE"))
    sets = ", ".join(f"{c} = @{c}" for c in _WRITE_COLS)
    _x(f"""UPDATE {T['CONFIG']} SET {sets}, DDL_VERSION = @VER, UPDATED_BY = @BY, UPDATED_ON = CURRENT_TIMESTAMP()
           WHERE REPORT_ID = @ID""", {**vals, "VER": ver, "BY": user, "ID": int(report_id)})
    audit(report_id, "UPDATE", user, ip, old, vals)
    return get_report(report_id)


def set_active(report_id: int, active: bool, user: str, ip: str | None = None) -> dict:
    old = get_report(report_id, with_ddl=False)
    _x(f"""UPDATE {T['CONFIG']} SET IS_ACTIVE = @a, UPDATED_BY = @by, UPDATED_ON = CURRENT_TIMESTAMP()
           WHERE REPORT_ID = @id""", {"a": bool(active), "by": user, "id": int(report_id)})
    audit(report_id, "ACTIVATE" if active else "DEACTIVATE", user, ip,
          {"IS_ACTIVE": old.get("IS_ACTIVE")}, {"IS_ACTIVE": bool(active)})
    return get_report(report_id, with_ddl=False)


def delete_report(report_id: int, user: str, ip: str | None = None) -> None:
    """Soft delete: the registry row is hidden, its history and run log stay. The view and the static
    table in Snowflake are NOT dropped - data is never removed from here."""
    old = get_report(report_id, with_ddl=False)
    deps = _q(f"""SELECT REPORT_NAME FROM {T['CONFIG']} WHERE IS_DELETED = FALSE AND DEPENDS_ON_REPORT_ID = @id""",
              {"id": int(report_id)})
    if deps:
        raise SnapError(409, "Other reports depend on this one: " + ", ".join(r["REPORT_NAME"] for r in deps))
    _x(f"""UPDATE {T['CONFIG']} SET IS_DELETED = TRUE, IS_ACTIVE = FALSE, UPDATED_BY = @by,
           UPDATED_ON = CURRENT_TIMESTAMP() WHERE REPORT_ID = @id""", {"by": user, "id": int(report_id)})
    audit(report_id, "DELETE", user, ip, old, None)


def register_sources(items: list, defaults: dict, user: str, ip: str | None = None) -> dict:
    """Register picked Report Builder views / masters (VIEW_MODE EXISTING), one by one: a bad item is reported
    and the others still go in. Each item: {name, schema, object[, category, description, target, columns]};
    columns = the picked column names (none = all)."""
    if not isinstance(items, list) or not items:
        raise SnapError(400, "Pick at least one report.")
    if len(items) > 200:
        raise SnapError(400, "Register at most 200 reports at a time.")
    created, failed = [], []
    for it in items:
        it = it if isinstance(it, dict) else {}
        name = str(it.get("name") or "").strip()
        body = {"REPORT_NAME": name, "CATEGORY": it.get("category") or defaults.get("CATEGORY"),
                "DESCRIPTION": it.get("description"), "VIEW_MODE": "EXISTING",
                "SELECTED_COLUMNS": it.get("columns"),
                "VIEW_DATABASE": it.get("database") or "V2RETAIL", "VIEW_SCHEMA": it.get("schema"),
                "VIEW_NAME": it.get("object"), "TARGET_DATABASE": "V2RETAIL", "TARGET_SCHEMA": "REPORTING",
                "TARGET_TABLE": it.get("target") or ("T_" + "".join(ch if ch.isalnum() else "_" for ch in name.upper())),
                **{k: defaults[k] for k in ("LOAD_MODE", "RETENTION_DAYS", "SCHEDULE_GROUP", "RUN_ORDER", "IS_ACTIVE")
                   if defaults.get(k) is not None}}
        try:
            created.append(create_report(body, user, ip))
        except SnapError as e:
            failed.append({"name": name or "(no name)", "error": e.message})
    return {"created": created, "failed": failed}


def new_table(report_id: int, user: str, ip: str | None = None) -> dict:
    """Accept changed columns: rename the static table to <TABLE>_OLD_<yyyymmdd_hhmmss> (all its snapshots are
    kept there) so the next run creates a fresh table from the source's current columns. Nothing is dropped."""
    from datetime import datetime
    rep = get_report(report_id, with_ddl=False)
    tdb, tsch, tname = rep["TARGET_DATABASE"], rep["TARGET_SCHEMA"], rep["TARGET_TABLE"]
    G.writable(tdb, tsch, "The target table")
    if object_type(tdb, tsch, tname) != "BASE TABLE":
        raise SnapError(409, f"{tdb}.{tsch}.{tname} does not exist yet - the next run creates it.")
    old_name = G.ident(f"{tname}_OLD_{datetime.now().strftime('%Y%m%d_%H%M%S')}"[:255], "Old table name")
    sfdb.execute(f"ALTER TABLE {G.fqn(tdb, tsch, tname)} RENAME TO {G.fqn(tdb, tsch, old_name)}", warehouse=_WH)
    audit(report_id, "NEW_TABLE", user, ip, {"TARGET_TABLE": tname}, {"KEPT_AS": old_name})
    return {"keptAs": f"{tdb}.{tsch}.{old_name}", "table": f"{tdb}.{tsch}.{tname}"}


def versions(report_id: int) -> list[dict]:
    return _q(f"""SELECT VERSION_NO, DDL_HASH, CHANGE_NOTE, SAVED_BY, SAVED_ON, LENGTH(VIEW_DDL) AS DDL_CHARS
                  FROM {T['HISTORY']} WHERE REPORT_ID = @id ORDER BY VERSION_NO DESC""", {"id": int(report_id)})


def version(report_id: int, version_no: int) -> dict:
    rows = _q(f"""SELECT VERSION_NO, VIEW_DDL, CHANGE_NOTE, SAVED_BY, SAVED_ON FROM {T['HISTORY']}
                  WHERE REPORT_ID = @id AND VERSION_NO = @v""", {"id": int(report_id), "v": int(version_no)})
    if not rows:
        raise SnapError(404, f"Version {version_no} not found.")
    return rows[0]


def rollback(report_id: int, version_no: int, user: str, ip: str | None = None) -> dict:
    """Save an old version's SQL again as the newest version. The view itself is recreated by the next run."""
    old = get_report(report_id)
    if old.get("VIEW_MODE") != "MANAGED":
        raise SnapError(400, "Only a managed view has versions to roll back to.")
    v = version(report_id, version_no)
    body = G.view_body(v["VIEW_DDL"])
    ver = _add_version(int(report_id), body, user, f"rollback to v{int(version_no)}")
    _x(f"""UPDATE {T['CONFIG']} SET VIEW_DDL = @ddl, DDL_VERSION = @ver, UPDATED_BY = @by,
           UPDATED_ON = CURRENT_TIMESTAMP() WHERE REPORT_ID = @id""",
       {"ddl": body, "ver": ver, "by": user, "id": int(report_id)})
    audit(report_id, "ROLLBACK", user, ip, {"DDL_VERSION": old.get("DDL_VERSION")},
          {"DDL_VERSION": ver, "FROM_VERSION": int(version_no)})
    return get_report(report_id)


# ── audit ────────────────────────────────────────────────────────────────────────────────────────
def audit(report_id, action: str, user: str, ip, old, new) -> None:
    """Never raises: a failed audit insert must not fail the change it records (it is logged)."""
    try:
        _x(f"""INSERT INTO {T['AUDIT']} (REPORT_ID, ACTION, ACTED_BY, IP, OLD_JSON, NEW_JSON)
               SELECT @r, @a, @u, @ip, @o, @n""",
           {"r": int(report_id) if report_id is not None else None, "a": action[:40], "u": user,
            "ip": (ip or "")[:64] or None,
            "o": json.dumps(old, default=str) if old is not None else None,
            "n": json.dumps(new, default=str) if new is not None else None})
    except Exception as e:  # noqa: BLE001
        log.error("[report-snap] audit %s on %s failed: %s", action, report_id, e)


def audit_trail(report_id: int, limit: int = 100) -> list[dict]:
    return _q(f"""SELECT AUDIT_ID, ACTION, ACTED_BY, ACTED_ON, OLD_JSON, NEW_JSON FROM {T['AUDIT']}
                  WHERE REPORT_ID = @id ORDER BY ACTED_ON DESC LIMIT {int(limit)}""", {"id": int(report_id)})


# ── run log, batches, dashboard ──────────────────────────────────────────────────────────────────
def log_step(*, batch_id, run_id, report, run_type, triggered_by, step, status, snapshot_date,
             started, ended=None, rows_inserted=None, rows_deleted=None, query_id=None, error=None) -> None:
    dur = (ended - started).total_seconds() if (ended and started) else None
    try:
        _x(f"""INSERT INTO {T['LOG']} (BATCH_ID, RUN_ID, REPORT_ID, REPORT_NAME, RUN_TYPE, TRIGGERED_BY, STEP, STATUS,
                   SNAPSHOT_DATE, DDL_VERSION, START_TIME, END_TIME, DURATION_SEC, ROWS_INSERTED, ROWS_DELETED,
                   SNOWFLAKE_QUERY_ID, ERROR_MESSAGE)
               SELECT @b, @run, @rid, @rn, @rt, @tb, @step, @st, @sd, @ver, @t0, @t1, @dur, @ins, @del, @qid, @err""",
           {"b": batch_id, "run": run_id, "rid": int(report["REPORT_ID"]), "rn": report.get("REPORT_NAME"),
            "rt": run_type, "tb": triggered_by, "step": step, "st": status, "sd": snapshot_date,
            "ver": report.get("DDL_VERSION"), "t0": started, "t1": ended, "dur": dur,
            "ins": rows_inserted, "del": rows_deleted, "qid": query_id,
            "err": (str(error)[:4000] if error else None)})
    except Exception as e:  # noqa: BLE001
        log.error("[report-snap] run-log insert (%s %s %s) failed: %s", run_id, step, status, e)


def finish_report_row(run_id: str, status: str, ended, rows_inserted, rows_deleted, error, query_id=None) -> None:
    """Close the report's overall row. Its query id is the LOAD's (the insert), the one worth looking up."""
    try:
        _x(f"""UPDATE {T['LOG']} SET STATUS = @st, END_TIME = @t1,
                   DURATION_SEC = DATEDIFF('millisecond', START_TIME, @t1) / 1000,
                   ROWS_INSERTED = @ins, ROWS_DELETED = @del, ERROR_MESSAGE = @err, SNOWFLAKE_QUERY_ID = @qid
               WHERE RUN_ID = @run AND STEP = 'REPORT'""",
           {"st": status, "t1": ended, "ins": rows_inserted, "del": rows_deleted,
            "err": (str(error)[:4000] if error else None), "qid": query_id, "run": run_id})
    except Exception as e:  # noqa: BLE001
        log.error("[report-snap] run-log update (%s) failed: %s", run_id, e)


def history(*, date_from=None, date_to=None, report_id=None, status=None, step=None, batch_id=None,
            limit: int = 500) -> list[dict]:
    where, p = ["1 = 1"], {}
    if date_from:
        where.append("START_TIME::DATE >= @f")
        p["f"] = str(date_from)
    if date_to:
        where.append("START_TIME::DATE <= @t")
        p["t"] = str(date_to)
    if report_id:
        where.append("REPORT_ID = @r")
        p["r"] = int(report_id)
    if status:
        where.append("STATUS = @s")
        p["s"] = str(status).upper()
    if step:
        where.append("STEP = @step")
        p["step"] = str(step).upper()
    if batch_id:
        where.append("BATCH_ID = @b")
        p["b"] = int(batch_id)
    lim = max(1, min(int(limit or 500), 5000))
    return _q(f"""SELECT LOG_ID, BATCH_ID, RUN_ID, REPORT_ID, REPORT_NAME, RUN_TYPE, TRIGGERED_BY, STEP, STATUS,
                         SNAPSHOT_DATE, DDL_VERSION, START_TIME, END_TIME, DURATION_SEC, ROWS_INSERTED, ROWS_DELETED,
                         SNOWFLAKE_QUERY_ID, ERROR_MESSAGE
                    FROM {T['LOG']} WHERE {' AND '.join(where)}
                   ORDER BY START_TIME DESC, LOG_ID DESC LIMIT {lim}""", p)


def batches(limit: int = 20) -> list[dict]:
    return _q(f"""SELECT * FROM {T['BATCH']} ORDER BY BATCH_ID DESC LIMIT {max(1, min(int(limit), 200))}""")


def batch(batch_id: int) -> dict | None:
    rows = _q(f"SELECT * FROM {T['BATCH']} WHERE BATCH_ID = @b", {"b": int(batch_id)})
    return rows[0] if rows else None


def dashboard() -> dict:
    """Today (IST): success / failed / skipped / running reports, active reports not run yet, slowest five."""
    today = _q(f"""SELECT STATUS, COUNT(DISTINCT REPORT_ID) AS N FROM (
                      SELECT REPORT_ID, STATUS FROM {T['LOG']}
                       WHERE STEP = 'REPORT' AND START_TIME::DATE = CURRENT_DATE()
                      QUALIFY ROW_NUMBER() OVER (PARTITION BY REPORT_ID ORDER BY START_TIME DESC, LOG_ID DESC) = 1)
                   GROUP BY STATUS""")
    counts = {r["STATUS"]: int(r["N"]) for r in today}
    pending = _q(f"""SELECT COUNT(*) AS N FROM {T['CONFIG']} c WHERE c.IS_DELETED = FALSE AND c.IS_ACTIVE = TRUE
                     AND NOT EXISTS (SELECT 1 FROM {T['LOG']} l WHERE l.REPORT_ID = c.REPORT_ID AND l.STEP = 'REPORT'
                                     AND l.START_TIME::DATE = CURRENT_DATE())""")
    slowest = _q(f"""SELECT REPORT_ID, REPORT_NAME, STATUS, DURATION_SEC, ROWS_INSERTED, START_TIME FROM {T['LOG']}
                     WHERE STEP = 'REPORT' AND START_TIME::DATE = CURRENT_DATE() AND DURATION_SEC IS NOT NULL
                     QUALIFY ROW_NUMBER() OVER (PARTITION BY REPORT_ID ORDER BY DURATION_SEC DESC) = 1
                     ORDER BY DURATION_SEC DESC LIMIT 5""")
    last = batches(1)
    return {"success": counts.get("SUCCESS", 0), "failed": counts.get("FAILED", 0),
            "skipped": counts.get("SKIPPED", 0), "running": counts.get("RUNNING", 0),
            "pending": int(pending[0]["N"]) if pending else 0, "slowest": slowest,
            "lastBatch": last[0] if last else None}
