"""Report Snapshots: the optional file dump after a report's copy (18-Dec-2026).

A report's schedule may also write the copy it just loaded to a folder, as the Dump Scheduler does for its
reports. It is off unless the schedule's "Also dump to a folder" box is ticked; then CONFIG_JSON.dump holds

    {"base": "<folder>", "format": "raw" | "template", "filters": {"<COLUMN>": ["value", ...], ...}}

- The file is read from the static table (today's copy), never from the view, so a dump costs one cheap read.
- Filters narrow the FILE only, like the Dump Scheduler's Optional Filters: the table always keeps every row.
  No filters = the full data.
- raw = CSV (Snowflake writes it; _PART1, _PART2 ... past an Excel sheet). template = the report's uploaded
  format template (MIS / Inventory Reports, the same template the Dump Scheduler uses); a report with no
  template gets CSV and the run says so.
- Files land in <base>/YYYY_MM_DD/<REPORT>_<snapshot date>.csv|xlsx.
"""
from __future__ import annotations

import os
import re

from .. import sfdb
from . import SnapError
from . import sqlguard as G
from . import store as S

FORMATS = ("raw", "template")
MAX_FILTER_COLS = 20
MAX_VALUES = 2000
VALUES_LIMIT = 1000
_COL_RE = re.compile(r"^[A-Za-z0-9_$ .#/()%&+-]{1,255}\Z")


# ── config ───────────────────────────────────────────────────────────────────────────────────────
def clean(cfg) -> dict | None:
    """The dump part of a schedule, checked. None/False/{} or on=False = no dump."""
    if not cfg or not isinstance(cfg, dict) or cfg.get("on") is False:
        return None
    base = str(cfg.get("base") or "").strip()
    if not base:
        raise SnapError(400, "Dump folder is required when \"Also dump to a folder\" is ticked")
    if len(base) > 500 or "\x00" in base:
        raise SnapError(400, "Dump folder is too long")
    fmt = str(cfg.get("format") or "raw").strip().lower()
    if fmt not in FORMATS:
        raise SnapError(400, "Format must be raw or template")
    raw = cfg.get("filters") or {}
    if not isinstance(raw, dict):
        raise SnapError(400, "Filters must be column -> list of values")
    filters = {}
    for c, vals in raw.items():
        c = str(c or "").strip()
        if not isinstance(vals, list):
            raise SnapError(400, f"Filter {c}: values must be a list")
        vals = list(dict.fromkeys(str(v) for v in vals if v is not None and str(v) != ""))
        if not vals:
            continue                       # a filter row left blank is no filter
        if not _COL_RE.match(c):
            raise SnapError(400, f"Filter column '{c}' is not a column name")
        if len(vals) > MAX_VALUES:
            raise SnapError(400, f"Filter {c}: at most {MAX_VALUES} values")
        filters[c] = vals
    if len(filters) > MAX_FILTER_COLS:
        raise SnapError(400, f"At most {MAX_FILTER_COLS} filter columns")
    return {"base": base, "format": fmt, "filters": filters}


# ── SQL ──────────────────────────────────────────────────────────────────────────────────────────
def lit(v: str) -> str:
    """A Snowflake string literal (backslash is an escape there too)."""
    return "'" + str(v).replace("\\", "\\\\").replace("'", "''") + "'"


def where_sql(filters: dict, columns: list[str]) -> tuple[str, list[str]]:
    """(AND-ed conditions, filter columns no longer in the table). Values match on their text."""
    have = set(columns)
    parts, gone = [], []
    for c, vals in (filters or {}).items():
        if c not in have:
            gone.append(c)
            continue
        parts.append(f"TO_VARCHAR({G.col(c)}) IN ({', '.join(lit(v) for v in vals)})")
    return (" AND ".join(parts) or "TRUE"), gone


def _target(rep):
    return (G.fqn(rep["TARGET_DATABASE"], rep["TARGET_SCHEMA"], rep["TARGET_TABLE"]),
            G.ident(rep.get("SNAPSHOT_DATE_COLUMN") or "SNAPSHOT_DATE"))


def _data_columns(cur, target, snap_col) -> list[str]:
    from .engine import LOAD_TS, describe
    return [c["name"] for c in describe(cur, target) if c["name"] not in (snap_col, LOAD_TS)]


def table_columns(rep: dict) -> dict:
    """The columns a filter can use: the static table's own (metadata only, never the slow view). None = no table yet."""
    from .engine import table_columns as tc
    return {"columns": tc(rep["TARGET_DATABASE"], rep["TARGET_SCHEMA"], rep["TARGET_TABLE"],
                          G.ident(rep.get("SNAPSHOT_DATE_COLUMN") or "SNAPSHOT_DATE"))}


def column_values(rep: dict, column: str, q: str = "") -> dict:
    """Distinct values of one column in the latest copy, for the filter picker. Reads the static table only."""
    target, snap_col = _target(rep)
    with sfdb.session(warehouse=sfdb.READ_WH) as conn:
        cur = conn.cursor()
        cur.execute("ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = 120")
        cur.execute(f"SELECT 1 FROM {G.ident(rep['TARGET_DATABASE'])}.INFORMATION_SCHEMA.TABLES "
                    "WHERE TABLE_SCHEMA = %s AND TABLE_NAME = %s", (rep["TARGET_SCHEMA"], rep["TARGET_TABLE"]))
        if not cur.fetchone():
            raise SnapError(409, f"{target} does not exist yet - run the report once, then pick filter values.")
        cols = _data_columns(cur, target, snap_col)
        if column not in cols:
            raise SnapError(400, f"{column} is not a column of {target}")
        like = f" AND TO_VARCHAR({G.col(column)}) ILIKE {lit('%' + q + '%')}" if q else ""
        cur.execute(f"SELECT DISTINCT TO_VARCHAR({G.col(column)}) AS V FROM {target} "
                    f"WHERE {G.col(snap_col)} = (SELECT MAX({G.col(snap_col)}) FROM {target}) "
                    f"AND {G.col(column)} IS NOT NULL{like} ORDER BY 1 LIMIT {VALUES_LIMIT + 1}")
        vals = [r[0] for r in cur.fetchall()]
    return {"values": vals[:VALUES_LIMIT], "more": len(vals) > VALUES_LIMIT}


# ── template ─────────────────────────────────────────────────────────────────────────────────────
def template_of(rep: dict):
    """(template path, {nameRow, dataRow}) of the report's builder template, or None when it has none."""
    from ..api import dumps as DM
    from .sources import BUILDERS, DB, VIEW_SCHEMA
    if rep.get("VIEW_DATABASE") != DB or rep.get("VIEW_SCHEMA") != VIEW_SCHEMA:
        return None
    for key, _label, tbl, prefix, ident, _heavy in BUILDERS:
        if key not in ("mis", "inv") or not str(rep.get("VIEW_NAME") or "").startswith(prefix):
            continue
        for d in sfdb.query(f"SELECT SLUG FROM {tbl} WHERE IS_DELETED = FALSE", warehouse=sfdb.READ_WH):
            if prefix + ident(d["SLUG"]) == rep["VIEW_NAME"]:
                path, rows = ((DM.mis_tpl_path(d["SLUG"]), DM.mis_tpl_rows) if key == "mis"
                              else (DM.inv_tpl_path(d["SLUG"]), DM.inv_tpl_rows))
                return (path, rows(d["SLUG"])) if os.path.exists(path) else None
    return None


# ── the dump ─────────────────────────────────────────────────────────────────────────────────────
def write(rep: dict, cfg: dict, job: dict) -> dict:
    """Write today's copy of the report (narrowed by the filters) to <base>/YYYY_MM_DD/. Returns
    {files, rows, note}. Raises when nothing could be written."""
    from ..api import dumps as DM
    from ..routes import sf_mis_report as M
    out_dir = os.path.join(cfg["base"], DM.date_stamp())
    DM.ensure_out_dir(out_dir)
    target, snap_col = _target(rep)
    notes = []
    tpl = template_of(rep) if cfg["format"] == "template" else None
    if cfg["format"] == "template" and not tpl:
        notes.append("no format template uploaded for this report - wrote CSV instead")

    conn = M.base._conn()
    try:
        cur = conn.cursor()
        cur.execute("ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = 3600")
        cur.execute(f"SELECT MAX({G.col(snap_col)}) FROM {target}")
        day = cur.fetchone()[0]
        if not day:
            raise SnapError(409, f"{target} holds no copy to dump")
        cols = _data_columns(cur, target, snap_col)
        cond, gone = where_sql(cfg.get("filters"), cols)
        if gone:
            notes.append("filter column(s) no longer in the report, ignored: " + ", ".join(gone))
        where = f"{G.col(snap_col)} = {lit(str(day))}::DATE AND {cond}"
        sel = ", ".join(G.col(c) for c in cols)
        cur.execute(f"SELECT COUNT(*) FROM {target} WHERE {where}")
        n = int(cur.fetchone()[0] or 0)
        if not n:
            raise SnapError(409, f"No rows in {rep['REPORT_NAME']} for {day}" + (" with these filters" if cfg.get("filters") else ""))
        stem = os.path.join(out_dir, f"{DM.mis_safe(rep['REPORT_NAME'])}_{day}")
        job["current"] = f"dumping {DM.locale(n)} rows of {rep['REPORT_NAME']}"

        if tpl:
            path, meta = tpl
            cur.execute(f"SELECT {sel} FROM {target} WHERE {where}")

            def rows():
                while True:
                    batch = cur.fetchmany(10000)
                    if not batch:
                        return
                    DM.beat(job)
                    yield from ([S.plain(v) for v in r] for r in batch)
            tokens = {"DATE": str(day), "REPORT": rep["REPORT_NAME"], "ROWS": str(n)}
            for c, vals in (cfg.get("filters") or {}).items():
                if len(vals) == 1:
                    tokens[c] = vals[0]
            out = f"{stem}.xlsx"
            DM.T.stream_tabs_into_template([{"name": None, "columns": cols, "rows": rows(), "tokens": tokens}],
                                           template_path=path, name_row=meta["nameRow"], data_row=meta["dataRow"],
                                           filename=f"{out}.part", max_rows_per_sheet=1_000_000)
            DM.fs_rename(f"{out}.part", out)
            files = [out]
            conn.close()
        else:
            _rows, chunks = M._gen_unload(conn, cur, f"(SELECT {sel} FROM {target} WHERE {where})", "TRUE")   # closes conn
            files = DM.write_csv_parts(job, stem, n, chunks)
            if files is None:
                raise SnapError(409, "Stopped by user while writing the dump")
    except BaseException:
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass
        raise
    flt = f", filtered on {', '.join(cfg['filters'])}" if cfg.get("filters") else ", full data"
    note = f"dumped {DM.locale(n)} rows to {len(files)} file(s) in {out_dir}{flt}" + (f" ({'; '.join(notes)})" if notes else "")
    return {"files": files, "rows": n, "note": note}
