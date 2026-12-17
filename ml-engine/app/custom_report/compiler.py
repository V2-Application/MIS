"""Custom report model -> one SELECT (pure: no Snowflake, unit-tested).

Only call this with a model that passed model.validate() with no errors: every dataset is a catalogue
object (its fqn was checked when it was added), every column exists in its metadata, every value fits its
column's type. Even so, nothing here trusts the input: names are quoted identifiers (quotes doubled) and
values are literals with quotes and backslashes escaped - a view definition cannot hold bind parameters.
"""
from __future__ import annotations

from decimal import Decimal

from ..report_snapshot import sqlguard as G
from . import model as M


def q(name: str) -> str:
    return G.col(name)


def text_lit(v: str) -> str:
    """A Snowflake string literal. Backslash is an escape character in Snowflake strings, so it is doubled
    as well as the quote."""
    return "'" + str(v).replace("\\", "\\\\").replace("'", "''") + "'"


def lit(fam: str, v: str) -> str:
    if fam == "NUMBER":
        return str(Decimal(v))
    if fam in ("DATE", "TIMESTAMP"):
        return f"{text_lit(v)}::DATE"
    if fam == "BOOLEAN":
        return "TRUE" if str(v).upper() == "TRUE" else "FALSE"
    return text_lit(v)


def condition(f: dict, fam: str) -> str:
    """One filter as SQL. Dates and timestamps are compared by day."""
    col = f"{f['alias']}.{q(f['column'])}"
    if fam == "TIMESTAMP":
        col = f"CAST({col} AS DATE)"
    v = [x for x in f["values"] if x != ""]
    op = f["op"]
    L = lambda x: lit(fam, x)  # noqa: E731
    if op == "EQ":
        return f"{col} = {L(v[0])}"
    if op == "NE":
        return f"({col} <> {L(v[0])} OR {col} IS NULL)"
    if op == "IN":
        return f"{col} IN ({', '.join(L(x) for x in v)})"
    if op == "NOT_IN":
        return f"({col} NOT IN ({', '.join(L(x) for x in v)}) OR {col} IS NULL)"
    if op in ("GT", "GE", "LT", "LE"):
        return f"{col} {dict(GT='>', GE='>=', LT='<', LE='<=')[op]} {L(v[0])}"
    if op == "BETWEEN":
        return f"{col} BETWEEN {L(v[0])} AND {L(v[1])}"
    if op == "CONTAINS":
        return f"CONTAINS(LOWER({col}), LOWER({text_lit(v[0])}))"
    if op == "STARTS_WITH":
        return f"STARTSWITH(LOWER({col}), LOWER({text_lit(v[0])}))"
    if op == "IS_EMPTY":
        return f"({col} IS NULL OR TRIM({col}::VARCHAR) = '')" if fam == "TEXT" else f"{col} IS NULL"
    if op == "NOT_EMPTY":
        return f"({col} IS NOT NULL AND TRIM({col}::VARCHAR) <> '')" if fam == "TEXT" else f"{col} IS NOT NULL"
    if op == "TODAY":
        return f"{col} = CURRENT_DATE()"
    if op == "YESTERDAY":
        return f"{col} = DATEADD(day, -1, CURRENT_DATE())"
    if op == "LAST_N_DAYS":
        return f"{col} >= DATEADD(day, -{int(v[0])}, CURRENT_DATE())"
    if op == "THIS_MONTH":
        return f"{col} >= DATE_TRUNC('month', CURRENT_DATE())"
    raise ValueError(f"unknown filter op {op}")


def _aliases(m: dict) -> dict:
    out = {m["base"]["alias"]: m["base"]["dataset"]}
    for j in m["joins"]:
        out[j["alias"]] = j["dataset"]
    return out


def compile_sql(m: dict, meta: dict) -> str:
    al = _aliases(m)
    fam = lambda a, c: meta[al[a]]["columns"][c]  # noqa: E731
    sel = ",\n       ".join(f"{c['alias']}.{q(c['column'])} AS {q(c['as'])}" for c in m["columns"])
    lines = [f"SELECT {sel}", f"  FROM {meta[m['base']['dataset']]['fqn']} {m['base']['alias']}"]
    for j in m["joins"]:
        on = " AND ".join(
            f"{M.key_sql(j['alias'] + '.' + q(p['right']), fam(j['alias'], p['right']), fam(p['leftAlias'], p['left']))} = "
            f"{M.key_sql(p['leftAlias'] + '.' + q(p['left']), fam(p['leftAlias'], p['left']), fam(j['alias'], p['right']))}"
            for p in j["on"])
        lines.append(f"  {j['type']} JOIN {meta[j['dataset']]['fqn']} {j['alias']} ON {on}")
    conds = [condition(f, fam(f["alias"], f["column"])) for f in m["filters"]]
    if conds:
        lines.append(" WHERE " + "\n   AND ".join(conds))
    return "\n".join(lines)


def alias_source(m: dict, meta: dict, alias: str) -> str:
    """`(SELECT * FROM <dataset> <alias> WHERE <that alias's own filters>)` - one side of a key check."""
    al = _aliases(m)
    ds = meta[al[alias]]
    conds = [condition(f, ds["columns"][f["column"]]) for f in m["filters"] if f["alias"] == alias]
    where = (" WHERE " + " AND ".join(conds)) if conds else ""
    return f"(SELECT * FROM {ds['fqn']} {alias}{where})"


def view_name_for(report_name: str) -> str:
    import re
    return ("V_CR_" + re.sub(r"[^A-Z0-9]+", "_", str(report_name or "").upper()).strip("_"))[:200]
