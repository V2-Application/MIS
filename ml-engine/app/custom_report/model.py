"""The custom report model and its static checks (no Snowflake).

    {
      "base":    {"dataset": 12, "alias": "A"},
      "joins":   [{"dataset": 15, "alias": "B", "type": "LEFT",
                   "on": [{"leftAlias": "A", "left": "ST_CD", "right": "ST_CD"}]}],
      "columns": [{"alias": "A", "column": "ST_CD", "as": "ST_CD"}],
      "filters": [{"alias": "A", "column": "ZONE", "op": "IN", "values": ["NORTH"]}]
    }

Column names are kept as Snowflake returns them (the builders' views have names like "D0 SALE-Q"), so a
column is always (alias, column), never a dotted string. A join's left side may be any earlier alias.

`meta` is {dataset_id: {"fqn", "label", "heavy", "columns": {name: family}}} from the catalogue.
validate() returns issues - it never raises - so the wizard can show every message at its step.
"""
from __future__ import annotations

import hashlib
import json
import re
from datetime import date
from decimal import Decimal, InvalidOperation

ALIAS_RE = re.compile(r"^[A-Z][A-Z0-9_]{0,9}$")
JOIN_TYPES = ("LEFT", "INNER")
RESERVED = ("SNAPSHOT_DATE", "LOAD_TS")
MAX_JOINS, MAX_COLUMNS, MAX_FILTERS, MAX_VALUES = 8, 1000, 50, 1000
WIDE_COLUMNS = 500

# op -> (label, families it applies to (None = any), how many values)
OPS = {
    "EQ": ("equals", None, 1), "NE": ("not equal to", None, 1),
    "IN": ("is one of", None, "many"), "NOT_IN": ("is not one of", None, "many"),
    "GT": (">", ("NUMBER", "DATE", "TIMESTAMP"), 1), "GE": (">=", ("NUMBER", "DATE", "TIMESTAMP"), 1),
    "LT": ("<", ("NUMBER", "DATE", "TIMESTAMP"), 1), "LE": ("<=", ("NUMBER", "DATE", "TIMESTAMP"), 1),
    "BETWEEN": ("between", ("NUMBER", "DATE", "TIMESTAMP"), 2),
    "CONTAINS": ("contains", ("TEXT",), 1), "STARTS_WITH": ("starts with", ("TEXT",), 1),
    "IS_EMPTY": ("is empty", None, 0), "NOT_EMPTY": ("is not empty", None, 0),
    "TODAY": ("is today", ("DATE", "TIMESTAMP"), 0), "YESTERDAY": ("is yesterday", ("DATE", "TIMESTAMP"), 0),
    "LAST_N_DAYS": ("in the last N days", ("DATE", "TIMESTAMP"), 1),
    "THIS_MONTH": ("in this month", ("DATE", "TIMESTAMP"), 0),
}

# The family each Snowflake data type belongs to; two key columns join only within one family.
_TYPE_FAMILY = {"NUMBER": "NUMBER", "DECIMAL": "NUMBER", "NUMERIC": "NUMBER", "INT": "NUMBER", "INTEGER": "NUMBER",
                "BIGINT": "NUMBER", "SMALLINT": "NUMBER", "FLOAT": "NUMBER", "DOUBLE": "NUMBER", "REAL": "NUMBER",
                "FIXED": "NUMBER", "TEXT": "TEXT", "VARCHAR": "TEXT", "CHAR": "TEXT", "STRING": "TEXT",
                "DATE": "DATE", "TIMESTAMP_NTZ": "TIMESTAMP", "TIMESTAMP_LTZ": "TIMESTAMP",
                "TIMESTAMP_TZ": "TIMESTAMP", "TIMESTAMP": "TIMESTAMP", "DATETIME": "TIMESTAMP",
                "BOOLEAN": "BOOLEAN", "TIME": "TIME"}


def family(data_type: str) -> str:
    t = str(data_type or "").upper().split("(")[0].strip()
    return _TYPE_FAMILY.get(t, t or "OTHER")


def key_compat(a: str, b: str) -> str | None:
    """How two key columns compare: 'same' (one family), 'text' (text with number: the number side is compared as
    text - ARTICLE_NUMBER is TEXT in the Product Master but NUMBER in some stock tables), None = cannot join."""
    if a == b:
        return "same"
    return "text" if {a, b} == {"TEXT", "NUMBER"} else None


def key_sql(col_sql: str, fam: str, other_fam: str) -> str:
    """The SQL for one side of a key comparison (see key_compat)."""
    return f"TO_VARCHAR({col_sql})" if fam == "NUMBER" and other_fam == "TEXT" else col_sql


def model_hash(model: dict) -> str:
    return hashlib.sha256(json.dumps(model, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()


def issue(code: str, severity: str, step: str, message: str, fix: str = "", **extra) -> dict:
    """severity ERROR blocks publishing; WARNING must be acknowledged; INFO is a result."""
    return {"code": code, "severity": severity, "step": step, "message": message, "fix": fix, **extra}


def normalise(raw) -> dict:
    """The model with only known keys, upper-case aliases and trimmed strings (column names keep their case)."""
    m = raw if isinstance(raw, dict) else {}

    def txt(v, n=255):
        return str(v if v is not None else "").strip()[:n]

    def ds(v):
        try:
            return int(v)
        except (TypeError, ValueError):
            return None

    base = m.get("base") if isinstance(m.get("base"), dict) else {}
    out = {"base": {"dataset": ds(base.get("dataset")), "alias": txt(base.get("alias") or "A", 10).upper()},
           "joins": [], "columns": [], "filters": []}
    for j in (m.get("joins") or [])[:MAX_JOINS + 1]:
        if not isinstance(j, dict):
            continue
        out["joins"].append({
            "dataset": ds(j.get("dataset")), "alias": txt(j.get("alias"), 10).upper(),
            "type": txt(j.get("type") or "LEFT", 10).upper(),
            "on": [{"leftAlias": txt(p.get("leftAlias"), 10).upper(), "left": txt(p.get("left")), "right": txt(p.get("right"))}
                   for p in (j.get("on") or [])[:10] if isinstance(p, dict)]})
    for c in (m.get("columns") or [])[:MAX_COLUMNS + 1]:
        if isinstance(c, dict):
            out["columns"].append({"alias": txt(c.get("alias"), 10).upper(), "column": txt(c.get("column")),
                                   "as": txt(c.get("as") or c.get("column"))})
    for f in (m.get("filters") or [])[:MAX_FILTERS + 1]:
        # A row added and left blank (no column, condition or value) is no filter at all - ignored, not
        # an error. Filters are optional unless a dataset is HEAVY (HEAVY_NO_FILTER below).
        if isinstance(f, dict) and not (txt(f.get("column")) or txt(f.get("op"), 20)
                                        or any(txt(v, 1000) for v in (f.get("values") or []) if isinstance(f.get("values"), list))):
            continue
        if isinstance(f, dict):
            vals = f.get("values") if isinstance(f.get("values"), list) else ([] if f.get("values") in (None, "") else [f.get("values")])
            out["filters"].append({"alias": txt(f.get("alias"), 10).upper(), "column": txt(f.get("column")),
                                   "op": txt(f.get("op"), 20).upper(), "values": [txt(v, 1000) for v in vals[:MAX_VALUES + 1]]})
    return out


def literal_ok(fam: str, v: str) -> bool:
    if fam == "NUMBER":
        try:
            Decimal(v)
            return True
        except InvalidOperation:
            return False
    if fam in ("DATE", "TIMESTAMP"):
        try:
            date.fromisoformat(v)
            return True
        except ValueError:
            return False
    if fam == "BOOLEAN":
        return v.upper() in ("TRUE", "FALSE")
    return True


def validate(m: dict, meta: dict) -> list[dict]:
    """Every static problem of the model, each with the wizard step it belongs to."""
    out: list[dict] = []
    aliases: dict[str, int] = {}

    def cols_of(alias):
        d = meta.get(aliases.get(alias))
        return (d or {}).get("columns") or {}

    # 2 base dataset
    b = m["base"]
    if b["dataset"] is None or b["dataset"] not in meta:
        out.append(issue("BASE_MISSING", "ERROR", "base", "Pick the base dataset.",
                         "Choose the dataset whose rows the report lists (one row of the report per row of it)."))
        return out
    if not ALIAS_RE.match(b["alias"]):
        out.append(issue("ALIAS_BAD", "ERROR", "base", f"Alias '{b['alias']}' is not allowed.", "Use A, B, C ..."))
    aliases[b["alias"]] = b["dataset"]

    # 3 joins
    if len(m["joins"]) > MAX_JOINS:
        out.append(issue("JOINS_TOO_MANY", "ERROR", "joins", f"At most {MAX_JOINS} joined datasets.",
                         "Split the report, or ask for a prepared dataset that already holds these columns."))
    for n, j in enumerate(m["joins"][:MAX_JOINS], start=1):
        where = f"Join {n}"
        if j["dataset"] is None or j["dataset"] not in meta:
            out.append(issue("JOIN_DATASET", "ERROR", "joins", f"{where}: pick a dataset.", "", join=n))
            continue
        label = meta[j["dataset"]]["label"]
        if not ALIAS_RE.match(j["alias"]) or j["alias"] in aliases:
            out.append(issue("ALIAS_BAD", "ERROR", "joins", f"{where} ({label}): alias '{j['alias']}' is empty or used twice.",
                             "Each dataset needs its own alias (A, B, C ...).", join=n))
            continue
        if j["type"] not in JOIN_TYPES:
            out.append(issue("JOIN_TYPE", "ERROR", "joins", f"{where} ({label}): join type must be LEFT or INNER.", "", join=n))
        if not j["on"]:
            out.append(issue("JOIN_NO_KEY", "ERROR", "joins", f"{where} ({label}): no key columns mapped.",
                             "Map at least one key column (e.g. ST_CD = ST_CD). Without keys every row would meet every row.",
                             join=n))
        right_cols = meta[j["dataset"]]["columns"]
        for p in j["on"]:
            lc, rc = cols_of(p["leftAlias"]), right_cols
            if p["leftAlias"] not in aliases:
                out.append(issue("KEY_LEFT_ALIAS", "ERROR", "joins", f"{where} ({label}): '{p['leftAlias']}' is not an earlier dataset.",
                                 "A key can only point at the base or a dataset joined before this one.", join=n))
                continue
            if p["left"] not in lc:
                out.append(issue("KEY_LEFT_COL", "ERROR", "joins", f"{where} ({label}): {p['leftAlias']}.{p['left']} does not exist.", "", join=n))
                continue
            if p["right"] not in rc:
                out.append(issue("KEY_RIGHT_COL", "ERROR", "joins", f"{where} ({label}): {j['alias']}.{p['right']} does not exist.", "", join=n))
                continue
            compat = key_compat(lc[p["left"]], rc[p["right"]])
            if compat == "text":
                out.append(issue("KEY_AS_TEXT", "WARNING", "joins",
                                 f"{where} ({label}): {p['leftAlias']}.{p['left']} is {lc[p['left']]} and {j['alias']}.{p['right']} is "
                                 f"{rc[p['right']]} - they are compared as text.",
                                 "Fine for codes such as article numbers; the match rate in Validate shows whether the values line up.", join=n))
            elif compat is None:
                out.append(issue("KEY_TYPE", "ERROR", "joins",
                                 f"{where} ({label}): {p['leftAlias']}.{p['left']} is {lc[p['left']]} but {j['alias']}.{p['right']} is {rc[p['right']]}.",
                                 "Key columns must hold the same kind of value (text with text, number with number). "
                                 "Pick matching columns, or ask for a dataset that stores the key the same way.", join=n))
        aliases[j["alias"]] = j["dataset"]

    # 4 columns
    if not m["columns"]:
        out.append(issue("COLUMNS_NONE", "ERROR", "columns", "No columns picked.", "Pick the columns the report shows."))
    if len(m["columns"]) > MAX_COLUMNS:
        out.append(issue("COLUMNS_TOO_MANY", "ERROR", "columns", f"At most {MAX_COLUMNS} columns.", ""))
    elif len(m["columns"]) > WIDE_COLUMNS:
        out.append(issue("COLUMNS_WIDE", "WARNING", "columns", f"{len(m['columns'])} columns - a very wide report is slow to open and export.",
                         "Keep the columns people really use."))
    seen: dict[str, str] = {}
    for c in m["columns"][:MAX_COLUMNS]:
        if c["alias"] not in aliases:
            out.append(issue("COL_ALIAS", "ERROR", "columns", f"Column {c['column']}: dataset '{c['alias']}' is not in the report.", ""))
            continue
        if c["column"] not in cols_of(c["alias"]):
            out.append(issue("COL_MISSING", "ERROR", "columns", f"{c['alias']}.{c['column']} no longer exists in its dataset.",
                             "Untick it, or pick the column it was renamed to."))
        name = c["as"]
        if not name or len(name) > 255 or '"' in name or any(ord(ch) < 32 for ch in name):
            out.append(issue("COL_NAME_BAD", "ERROR", "columns", f"Output name '{name[:60]}' is not allowed.",
                             "Use letters, digits, spaces, _ or - (no double quotes)."))
            continue
        key = name.upper()
        if key in RESERVED:
            out.append(issue("COL_RESERVED", "ERROR", "columns", f"Output name {name} is reserved for the daily table.",
                             "Rename it (e.g. SRC_" + name + ")."))
        if key in seen:
            out.append(issue("COL_DUP", "ERROR", "columns", f"Two columns are called '{name}' ({seen[key]} and {c['alias']}.{c['column']}).",
                             "Rename one of them in the 'Output name' box."))
        seen[key] = f"{c['alias']}.{c['column']}"

    # 5 filters
    if len(m["filters"]) > MAX_FILTERS:
        out.append(issue("FILTERS_TOO_MANY", "ERROR", "filters", f"At most {MAX_FILTERS} filters.", ""))
    filtered = set()
    for n, f in enumerate(m["filters"][:MAX_FILTERS], start=1):
        where = f"Filter {n}"
        cols = cols_of(f["alias"])
        if f["alias"] not in aliases or f["column"] not in cols:
            out.append(issue("FILTER_COL", "ERROR", "filters", f"{where}: pick an existing column.", "", filter=n))
            continue
        fam = cols[f["column"]]
        op = OPS.get(f["op"])
        if not op:
            out.append(issue("FILTER_OP", "ERROR", "filters", f"{where}: pick a condition.", "", filter=n))
            continue
        label, fams, count = op
        if fams and fam not in fams:
            out.append(issue("FILTER_OP_TYPE", "ERROR", "filters", f"{where}: '{label}' does not apply to {f['column']} ({fam}).", "", filter=n))
            continue
        vals = [v for v in f["values"] if v != ""]
        if count == "many" and not 1 <= len(vals) <= MAX_VALUES:
            out.append(issue("FILTER_VALUES", "ERROR", "filters", f"{where}: give 1 to {MAX_VALUES} values.", "", filter=n))
            continue
        if isinstance(count, int) and len(vals) != count:
            out.append(issue("FILTER_VALUES", "ERROR", "filters", f"{where}: '{label}' needs {count} value(s).", "", filter=n))
            continue
        if f["op"] == "LAST_N_DAYS":
            if not vals[0].isdigit() or not 1 <= int(vals[0]) <= 3650:
                out.append(issue("FILTER_VALUE_TYPE", "ERROR", "filters", f"{where}: N must be a whole number from 1 to 3650.", "", filter=n))
                continue
        elif f["op"] not in ("CONTAINS", "STARTS_WITH"):
            bad = [v for v in vals if not literal_ok(fam, v)]
            if bad:
                hint = {"NUMBER": "a number", "DATE": "a date as YYYY-MM-DD", "TIMESTAMP": "a date as YYYY-MM-DD",
                        "BOOLEAN": "TRUE or FALSE"}.get(fam, "a value")
                out.append(issue("FILTER_VALUE_TYPE", "ERROR", "filters", f"{where}: '{bad[0][:40]}' is not {hint} ({f['column']} is {fam}).",
                                 "", filter=n))
                continue
        filtered.add(f["alias"])

    for alias, dsid in aliases.items():
        if meta[dsid].get("heavy") and alias not in filtered:
            out.append(issue("HEAVY_NO_FILTER", "ERROR", "filters",
                             f"{meta[dsid]['label']} ({alias}) is a heavy dataset and has no filter.",
                             "Add at least one filter on it (e.g. a date in the last N days, a division), so the report does not read all of it."))
    return out


def errors(issues: list[dict]) -> list[dict]:
    return [i for i in issues if i["severity"] == "ERROR"]
