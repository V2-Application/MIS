"""Dynamic-report query engine: port of V2Pulse pulse/modules/bi.py (build_query / run_query / values).

A query names dimensions and measures of a governed dataset; SQL is built ONLY from the dataset
definition. Every column identifier is checked against ^[A-Z_][A-Z0-9_]*$ and double-quoted, the
source object against ^V2RETAIL.PULSE.<NAME>$, every value is a bind (@name -> the connector's own
escaping), and limits are integers. Nothing from the request reaches the SQL text except keys that
are looked up in the definition.

A snapshot dataset (each date is a full as-of picture, e.g. MTD sales) defaults to its latest date,
so figures are never summed across snapshots by accident - the same rule as V2Pulse, so the numbers
match it. Not ported: Pulse Mart (V2Pulse's Postgres copies) and store-level row scope (phase 1 is
company-wide, like an all-stores V2Pulse user).
"""
import re

from pydantic import BaseModel, Field

from .. import sfdb
from ..api.http import ApiError
from ..ttl_cache import TTLCache, make_key
from . import store

COL = re.compile(r"^[A-Z_][A-Z0-9_]*$")
SRC = re.compile(r"^V2RETAIL\.PULSE\.[A-Z0-9_]+$")
KEY = re.compile(r"^[a-z][a-z0-9_]{0,40}$")
AGGS = {"sum", "avg", "min", "max", "count", "count_distinct", "ratio", "growth"}
VISUALS = {"kpi", "column", "bar", "line", "area", "donut", "table", "matrix"}
OPS = {"in", "not_in", "between", "gte", "lte", "last_days"}
HAVING_OPS = {"gt": ">", "ge": ">=", "lt": "<", "le": "<=", "eq": "=", "ne": "<>"}
MAX_ROWS = 5000

GRAINS = {
    "day": "%s",
    "week": "date_trunc('week', %s)",
    "month": "date_trunc('month', %s)",
    "quarter": "date_trunc('quarter', %s)",
    "year": "date_trunc('year', %s)",
    "fq": "dateadd(month, 3, date_trunc('quarter', dateadd(month, -3, %s)))",
    "fy": "dateadd(month, 3, date_trunc('year', dateadd(month, -3, %s)))",
    "dow": "dayofweekiso(%s)",
}
DEFAULT_WINDOW = {"day": 30, "week": 91, "dow": 91, "month": 365, "quarter": 730, "fq": 730, "year": None, "fy": None}

# Results are cached per (dataset version, query) for the dataset's cache_seconds, as in V2Pulse.
_RESULTS = TTLCache(max_entries=1500, enabled=True)


class Filter(BaseModel):
    dim: str
    op: str = "in"
    values: list = Field(default_factory=list, max_length=500)


class Having(BaseModel):
    measure: str
    op: str = "gt"
    value: float = 0


class Query(BaseModel):
    dataset: str
    dims: list[str] = Field(default_factory=list, max_length=25)
    measures: list[str] = Field(default_factory=list, max_length=40)
    filters: list[Filter] = Field(default_factory=list, max_length=30)
    having: list[Having] = Field(default_factory=list, max_length=5)
    sort: dict | None = None
    limit: int = Field(500, ge=1, le=MAX_ROWS)


def _qi(c: str) -> str:
    if not COL.match(c or ""):
        raise ApiError(500, "Bad column in dataset definition.")
    return '"%s"' % c


def _src(d: dict) -> str:
    s = str(d.get("source_object") or "")
    if not SRC.match(s):
        raise ApiError(500, "Bad source object in dataset definition.")
    return s


def dim_sql(dim: dict) -> str:
    grain = dim.get("grain") or "day"
    if grain not in GRAINS:
        raise ApiError(500, "Bad time grain in dataset definition.")
    return GRAINS[grain] % _qi(dim["col"])


def _text_sql(dim: dict) -> str:
    return "to_varchar(%s)" % dim_sql(dim)


def _days_back_sql(col: str, days: int, src: str) -> str:
    return "%s >= dateadd(day, -%d, (select max(%s) from %s))" % (col, int(days), col, src)


def _is_time(dim: dict, d: dict) -> bool:
    return bool(dim.get("grain")) or dim["key"] == d.get("snapshot_dim")


def _measure_sql(m: dict, bykey: dict, snap_col: str | None = None, depth: int = 0) -> str:
    agg = m.get("agg")
    if agg in ("ratio", "growth"):
        num, den = bykey.get(m.get("num")), bykey.get(m.get("den"))
        if depth or not num or not den or num.get("agg") in ("ratio", "growth") or den.get("agg") in ("ratio", "growth"):
            raise ApiError(500, "Bad ratio measure %s." % m.get("key"))
        expr = "(%s) / nullif(%s, 0)" % (_measure_sql(num, bykey, snap_col, 1), _measure_sql(den, bykey, snap_col, 1))
        return expr + (" - 1" if agg == "growth" else "")
    if agg not in AGGS:
        raise ApiError(500, "Bad aggregation in dataset definition.")
    col = _qi(m["col"])
    if snap_col and m.get("time_agg") == "last":
        col = 'case when %s = "__pend" then %s end' % (snap_col, col)
    return {"sum": "sum(%s)", "avg": "avg(%s)", "min": "min(%s)", "max": "max(%s)", "count": "count(%s)",
            "count_distinct": "count(distinct %s)"}[agg] % col


def build_query(d: dict, q: Query) -> tuple[str, dict, list[dict]]:
    """(sql with @binds, binds, column descriptors). Same SQL shape as V2Pulse, so same numbers."""
    dims = {x["key"]: x for x in d["dimensions"]}
    meas = {x["key"]: x for x in d["measures"]}
    for k in q.dims:
        if k not in dims:
            raise ApiError(422, "Unknown field %s." % k)
    for k in q.measures:
        if k not in meas:
            raise ApiError(422, "Unknown measure %s." % k)
    if not q.dims and not q.measures:
        raise ApiError(422, "Pick at least one field or measure.")
    src = _src(d)
    binds: dict = {}
    where: list[str] = []
    snap = d.get("snapshot_dim")
    if snap and snap not in dims:
        snap = None
    snap_col = _qi(dims[snap]["col"]) if snap else None
    time_filtered = False
    for i, f in enumerate(q.filters):
        if f.dim not in dims:
            raise ApiError(422, "Unknown filter field %s." % f.dim)
        if f.op not in OPS:
            raise ApiError(422, "Unknown filter operator %s." % f.op)
        col, k = dim_sql(dims[f.dim]), "f%d" % i
        vals = [str(v)[:200] for v in f.values if v is not None and str(v) != ""]
        if _is_time(dims[f.dim], d):
            time_filtered = True
        if f.op in ("in", "not_in"):
            if not vals:
                continue
            keys = []
            for j, v in enumerate(vals):
                binds["%s_%d" % (k, j)] = v
                keys.append("@%s_%d" % (k, j))
            where.append("%s %s (%s)" % (_text_sql(dims[f.dim]), "in" if f.op == "in" else "not in", ", ".join(keys)))
        elif f.op == "between":
            if len(vals) != 2:
                raise ApiError(422, "A range needs two values.")
            binds[k + "_a"], binds[k + "_b"] = vals
            where.append("%s between @%s_a and @%s_b" % (col, k, k))
        elif f.op in ("gte", "lte"):
            if len(vals) != 1:
                raise ApiError(422, "Give one value.")
            binds[k] = vals[0]
            where.append("%s %s @%s" % (col, ">=" if f.op == "gte" else "<=", k))
        elif f.op == "last_days":
            try:
                n = max(1, min(int(vals[0]), 1500))
            except (ValueError, IndexError):
                raise ApiError(422, "last_days needs a number of days.")
            where.append(_days_back_sql(_qi(dims[f.dim]["col"]), n - 1, src))
    time_dims = [dims[k] for k in q.dims if _is_time(dims[k], d)]
    if snap and not time_filtered:
        if time_dims:
            windows = [DEFAULT_WINDOW.get(x.get("grain") or "day") for x in time_dims]
            days = None if any(w is None for w in windows) else min(windows)
            if days:
                where.append(_days_back_sql(snap_col, days - 1, src))
        else:
            where.append("%s = (select max(%s) from %s)" % (snap_col, snap_col, src))
    rollup = bool(snap) and (any(x.get("grain") not in (None, "day") for x in time_dims) or (time_filtered and not time_dims))
    select, cols = [], []
    for k in q.dims:
        select.append('%s as "d_%s"' % (dim_sql(dims[k]), k))
        cols.append({"key": k, "label": dims[k].get("label") or k, "kind": "dim", "type": dims[k].get("type", "text"),
                     "grain": dims[k].get("grain")})
    for k in q.measures:
        select.append('%s as "m_%s"' % (_measure_sql(meas[k], meas, snap_col if rollup else None), k))
        cols.append({"key": k, "label": meas[k].get("label") or k, "kind": "measure", "format": meas[k].get("format", "num")})
    if snap:
        select.append('max(%s) as "__asof"' % snap_col)
    cond = " and ".join(where) or "1=1"
    if rollup:
        part = ", ".join(dim_sql(x) for x in time_dims if x.get("grain") not in (None, "day"))
        inner = 'select s.*, max(s.%s) over (%s) as "__pend" from %s s where %s' % (
            snap_col, "partition by " + part if part else "", src, cond)
        sql = "select %s from (%s) t" % (", ".join(select), inner)
    else:
        sql = "select %s from %s where %s" % (", ".join(select), src, cond)
    if q.dims:
        sql += " group by %s" % ", ".join(str(i + 1) for i in range(len(q.dims)))
    hv = []
    for i, h in enumerate(q.having):
        if h.measure not in meas:
            raise ApiError(422, "Unknown measure %s." % h.measure)
        if h.op not in HAVING_OPS:
            raise ApiError(422, "Unknown condition %s." % h.op)
        binds["h%d" % i] = float(h.value)
        hv.append("coalesce(%s, 0) %s @h%d" % (_measure_sql(meas[h.measure], meas, snap_col if rollup else None),
                                               HAVING_OPS[h.op], i))
    if hv:
        sql += " having " + " and ".join(hv)
    sort = q.sort or {}
    by, dir_ = sort.get("by"), "desc" if sort.get("dir") == "desc" else "asc"
    if by in q.dims:
        sql += ' order by "d_%s" %s nulls last' % (by, dir_)
    elif by in q.measures:
        sql += ' order by "m_%s" %s nulls last' % (by, dir_)
    elif q.dims:
        sql += " order by 1"
    sql += " limit %d" % int(q.limit)
    return sql, binds, cols


def _json_val(v):
    """Snowflake values -> JSON-friendly (Decimal -> int/float, dates -> ISO text)."""
    from decimal import Decimal
    if isinstance(v, Decimal):
        if not v.is_finite():
            return None
        return int(v) if v == v.to_integral_value() else float(v)
    if hasattr(v, "isoformat"):
        return v.isoformat()
    return v


def run_query(d: dict, q: Query) -> dict:
    sql, binds, cols = build_query(d, q)
    key = make_key("v2p-bi", d["code"], d.get("updated_at") or "", q.model_dump())

    def go():
        rows = sfdb.query(sql, binds, warehouse=store.WH)
        out, asof = [], None
        for r in rows:
            low = {str(k).lower(): v for k, v in r.items()}
            out.append([_json_val(low.get(("d_" if c["kind"] == "dim" else "m_") + c["key"])) for c in cols])
            a = low.get("__asof")
            if a is not None:
                a = str(_json_val(a))
                asof = a if not asof or a > asof else asof
        return {"rows": out, "snapshot": asof}

    res = _RESULTS.get_or_compute(key, go, int(d.get("cache_seconds") or 900))
    return {"columns": cols, "rows": res["rows"], "snapshot": res["snapshot"], "truncated": len(res["rows"]) >= q.limit}


def values(d: dict, dim: str, q: str = "") -> list:
    """Values of one field for slicers (most recent first for a snapshot date)."""
    dims = {x["key"]: x for x in d["dimensions"]}
    if dim not in dims:
        raise ApiError(422, "Unknown field.")
    if _is_time(dims[dim], d) and d.get("snapshot_dim"):
        body = Query(dataset=d["code"], dims=[dim], measures=[], sort={"by": dim, "dir": "desc"}, limit=1000,
                     filters=[Filter(dim=d["snapshot_dim"], op="last_days", values=["1100"])])
    else:
        body = Query(dataset=d["code"], dims=[dim], measures=[], sort={"by": dim, "dir": "asc"}, limit=MAX_ROWS)
    res = run_query(d, body)
    s = q.strip().lower()
    return [r[0] for r in res["rows"] if r[0] is not None and (not s or s in str(r[0]).lower())][:MAX_ROWS]


def shape_dataset(d: dict) -> dict:
    """What the page may see of a dataset: never the source object or the measure columns."""
    return {"code": d["code"], "name": d["name"], "description": d.get("description") or "",
            "dimensions": [{k: x.get(k) for k in ("key", "label", "type", "group", "grain")} for x in d["dimensions"]],
            "measures": [{k: m.get(k) for k in ("key", "label", "agg", "format", "time_agg")} for m in d["measures"]],
            "snapshot_dim": d.get("snapshot_dim"), "refresh_note": d.get("refresh_note") or "",
            "status": d.get("status")}
