"""Masters: server-side search / filter / sort / paging over one curated V2RETAIL.PULSE view.
Port of V2Pulse pulse/modules/masters.py (parse_filters / build_where / rows / values / export).

Columns come from the master definition and are checked against ^[A-Z_][A-Z0-9_]*$; the source object
against ^V2RETAIL.PULSE.<NAME>$; every value is a bind (@name). LIKE patterns are escaped.
"""
import json
import re

from .. import sfdb
from ..api.http import ApiError
from ..ttl_cache import TTLCache, make_key
from . import store

COL = re.compile(r"^[A-Z_][A-Z0-9_]*$")
SRC = re.compile(r"^V2RETAIL\.PULSE\.[A-Z0-9_]+$")
OPS = {"eq", "ne", "contains", "starts", "in", "empty", "notempty", "gt", "gte", "lt", "lte"}
BLANKS = "(Blanks)"
PAGE_SIZES = (25, 50, 100, 250, 500)
EXPORT_MAX_ROWS = 200_000

_RESULTS = TTLCache(max_entries=1500, enabled=True)


def cols(m: dict) -> list[dict]:
    return [c for c in m["columns"] if COL.match(str(c.get("name", "")))]


def _qi(name: str) -> str:
    if not COL.match(name or ""):
        raise ApiError(422, "Unknown column.")
    return '"%s"' % name


def _src(m: dict) -> str:
    s = str(m.get("source_object") or "")
    if not SRC.match(s):
        raise ApiError(500, "Bad source object in master definition.")
    return s


def _esc_like(v: str) -> str:
    return v.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def parse_filters(raw: str, m: dict) -> list[dict]:
    if not raw:
        return []
    try:
        fl = json.loads(raw)
        assert isinstance(fl, list) and len(fl) <= 20
    except (ValueError, AssertionError):
        raise ApiError(422, "Filters must be a JSON list of at most 20 conditions.")
    names = {c["name"]: c for c in cols(m)}
    out = []
    for f in fl:
        if not isinstance(f, dict) or f.get("col") not in names or f.get("op") not in OPS:
            raise ApiError(422, "Unknown filter column or operator.")
        v = f.get("value")
        if f["op"] in ("empty", "notempty"):
            v = None
        elif f["op"] == "in":
            if not isinstance(v, list) or not v or len(v) > 200:
                raise ApiError(422, "An 'in' filter needs 1 to 200 values.")
            v = [str(x)[:200] for x in v]
        else:
            if v is None or str(v) == "":
                raise ApiError(422, "Filter on %s needs a value." % names[f["col"]].get("label", f["col"]))
            v = str(v)[:200]
        out.append({"col": f["col"], "op": f["op"], "value": v, "type": names[f["col"]].get("type", "text")})
    return out


def build_where(m: dict, q: str, filters: list[dict]) -> tuple[str, dict]:
    parts, binds = [], {}
    q = (q or "").strip()
    if q:
        search = [c for c in cols(m) if c.get("searchable")]
        if search:
            binds["q"] = "%" + _esc_like(q.lower()) + "%"
            parts.append("(" + " or ".join("lower(to_varchar(%s)) like @q escape '\\\\'" % _qi(c["name"])
                                           for c in search) + ")")
    for i, f in enumerate(filters):
        col, k = _qi(f["col"]), "f%d" % i
        num = f["type"] == "number"
        if f["op"] == "empty":
            parts.append("(%s is null or to_varchar(%s) = '')" % (col, col))
        elif f["op"] == "notempty":
            parts.append("(%s is not null and to_varchar(%s) <> '')" % (col, col))
        elif f["op"] == "in":
            vals = [v for v in f["value"] if v != BLANKS]
            keys = []
            for j, v in enumerate(vals):
                binds["%s_%d" % (k, j)] = v
                keys.append("@%s_%d" % (k, j))
            ors = ["to_varchar(%s) in (%s)" % (col, ", ".join(keys))] if keys else []
            if len(vals) < len(f["value"]):
                ors.append("%s is null or to_varchar(%s) = ''" % (col, col))
            parts.append("(" + " or ".join(ors) + ")")
        elif f["op"] in ("contains", "starts"):
            binds[k] = ("%" if f["op"] == "contains" else "") + _esc_like(f["value"].lower()) + "%"
            parts.append("lower(to_varchar(%s)) like @%s escape '\\\\'" % (col, k))
        else:
            sym = {"eq": "=", "ne": "<>", "gt": ">", "gte": ">=", "lt": "<", "lte": "<="}[f["op"]]
            if num:
                try:
                    binds[k] = float(f["value"])
                except ValueError:
                    raise ApiError(422, "Filter value must be a number.")
                parts.append("%s %s @%s" % (col, sym, k))
            elif f["type"] in ("date", "datetime") and f["op"] in ("gt", "gte", "lt", "lte"):
                binds[k] = f["value"]
                parts.append("%s %s try_to_timestamp(@%s)" % (col, sym, k))
            elif f["op"] in ("eq", "ne"):
                binds[k] = f["value"].lower()
                parts.append("lower(to_varchar(%s)) %s @%s" % (col, sym, k))
            else:
                binds[k] = f["value"]
                parts.append("to_varchar(%s) %s @%s" % (col, sym, k))
    return (" and ".join(parts) or "1=1"), binds


def order_by(m: dict, sort: str, dir_: str) -> str:
    names = {c["name"] for c in cols(m)}
    keys = [c["name"] for c in cols(m) if c.get("key")]
    col = sort if sort in names else (m.get("default_sort") if m.get("default_sort") in names else (keys[0] if keys else None))
    if not col:
        return ""
    d = "desc" if dir_ == "desc" else "asc"
    tie = [k for k in keys if k != col]
    return " order by %s %s nulls last%s" % (_qi(col), d, "".join(", %s" % _qi(k) for k in tie))


def _val(v):
    from decimal import Decimal
    if isinstance(v, Decimal):
        if not v.is_finite():
            return None
        return int(v) if v == v.to_integral_value() else float(v)
    if hasattr(v, "isoformat"):
        return v.isoformat()
    return v


def rows(m: dict, q: str, filters: list[dict], sort: str, dir_: str, page: int, size: int) -> dict:
    size = size if size in PAGE_SIZES else 100
    page = max(1, min(int(page), 100_000))
    where, binds = build_where(m, q, filters)
    names = [c["name"] for c in cols(m)]
    if not names:
        raise ApiError(500, "This master has no columns.")
    sql = ('select %s, count(*) over () as "__TOTAL" from %s where %s%s limit %d offset %d'
           % (", ".join(_qi(n) for n in names), _src(m), where, order_by(m, sort, dir_), size, (page - 1) * size))
    key = make_key("v2p-mst", m["code"], m.get("updated_at") or "", q.strip().lower(), filters, sort, dir_, page, size)

    def go():
        res = sfdb.query(sql, binds, warehouse=store.WH)
        out, total = [], 0
        for r in res:
            low = {str(k).lower(): v for k, v in r.items()}
            total = low.get("__total") or total
            out.append({n: _val(low.get(n.lower())) for n in names})
        return {"rows": out, "total": int(total or 0)}

    res = _RESULTS.get_or_compute(key, go, int(m.get("cache_seconds") or 900))
    return {"data": res["rows"], "total": res["total"], "page": page, "size": size,
            "pages": max(1, -(-res["total"] // size))}


def values(m: dict, column: str, q: str, filters: list[dict]) -> list[dict]:
    col = next((c for c in cols(m) if c["name"] == column and c.get("filterable", True)), None)
    if not col:
        raise ApiError(422, "Unknown column.")
    where, binds = build_where(m, "", filters)
    if q.strip():
        binds["vq"] = "%" + _esc_like(q.strip().lower()) + "%"
        where += " and lower(to_varchar(%s)) like @vq escape '\\\\'" % _qi(column)
    c = _qi(column)
    binds["blk"] = BLANKS
    sql = ("select iff(%s is null or to_varchar(%s) = '', @blk, to_varchar(%s)) as \"VALUE\", count(*) as \"N\""
           ' from %s where %s group by 1 order by iff("VALUE" = @blk, 0, 1), 2 desc, 1 limit 100'
           % (c, c, c, _src(m), where))
    key = make_key("v2p-mstv", m["code"], m.get("updated_at") or "", column, q.strip().lower(), filters)

    def go():
        return [{"value": _val(r.get("VALUE")), "count": _val(r.get("N"))} for r in sfdb.query(sql, binds, warehouse=store.WH)]
    return _RESULTS.get_or_compute(key, go, max(int(m.get("cache_seconds") or 900), 1800))


def export_rows(m: dict, q: str, filters: list[dict], sort: str, dir_: str, wanted: list[str]) -> tuple[list[dict], list]:
    """(columns, rows) for an export: every matching row up to EXPORT_MAX_ROWS."""
    by = {c["name"]: c for c in cols(m)}
    use = [by[n] for n in wanted if n in by] or [c for c in cols(m) if not c.get("hidden")]
    where, binds = build_where(m, q, filters)
    sql = "select %s from %s where %s%s limit %d" % (", ".join(_qi(c["name"]) for c in use), _src(m), where,
                                                     order_by(m, sort, dir_), EXPORT_MAX_ROWS)
    res = sfdb.query(sql, binds, warehouse=store.WH)
    out = []
    for r in res:
        low = {str(k).lower(): v for k, v in r.items()}
        out.append([low.get(c["name"].lower()) for c in use])
    return use, out
