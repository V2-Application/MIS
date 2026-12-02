"""Small helpers shared by the ported /api route modules: JS-compatible parsing of query values,
SQL literal escaping, and running independent Snowflake reads in parallel (Node's Promise.all).
"""
import json
import re
from concurrent.futures import ThreadPoolExecutor

from .. import sfdb

# Node's default warehouse for these reads was SF_WAREHOUSE (AKS_WH_L); keep the same sizing.
APP_WH = sfdb.COMPUTE_WH

_POOL = ThreadPoolExecutor(max_workers=16, thread_name_prefix="api-par")


def parallel(*fns):
    """Run independent zero-arg callables at once; results in order. The first error is raised."""
    futs = [_POOL.submit(f) for f in fns]
    return [f.result() for f in futs]


def q(sql, params=None, **kw):
    kw.setdefault("warehouse", APP_WH)
    return sfdb.query(sql, params, **kw)


def q1(sql, params=None, **kw):
    rows = q(sql, params, **kw)
    return rows[0] if rows else None


def scalar(sql, params=None, **kw):
    r = q1(sql, params, **kw)
    return None if r is None else next(iter(r.values()), None)


def esc(s, length: int = 150) -> str:
    """The Node routes' literal escaping: backslash first, then quote."""
    return str(s)[:length].replace("\\", "\\\\").replace("'", "''")


def js_str(v) -> str:
    """String(v) for the values that reach it (query params, already-text columns)."""
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v)


_LEAD_INT = re.compile(r"^\s*([+-]?\d+)")


def parse_int(v):
    """parseInt(v, 10): leading integer digits, else None (NaN)."""
    if v is None:
        return None
    m = _LEAD_INT.match(str(v))
    return int(m.group(1)) if m else None


def js_number(v):
    """Number(v) for a query string: '' -> 0, junk -> None (NaN), '12' -> 12, '1.5' -> 1.5."""
    if v is None:
        return None
    s = str(v).strip()
    if s == "":
        return 0
    try:
        f = float(s)
    except ValueError:
        return None
    return int(f) if f.is_integer() else f


def json_param(raw, default=None):
    """JSON.parse of a query param with the routes' 'malformed means none' rule."""
    if raw is None or raw == "":
        return {} if default is None else default
    if not isinstance(raw, str):
        return raw
    try:
        return json.loads(raw)
    except ValueError:
        return {} if default is None else default


def qp(request, name, default=None):
    """One query parameter as Express would give it (first value of a repeated key)."""
    return request.query_params.get(name, default)
