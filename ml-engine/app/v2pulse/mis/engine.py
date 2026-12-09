"""[MERGED FROM V2PULSE - pulse/modules/mis_explorer_engine.py @78d1658. Changes: imports point at compat.py;
the viewers' presets are kept in this app's V2PULSE_EXPLORER_VIEWS (V2Pulse's own shared presets still listed, read-only);
column config writes / Rebuild are off unless V2PULSE_MIS_ADMIN_WRITES (see compat.py); the linked-table builder
(link_tick) is V2Pulse's worker job and is never started here.]

The drill-down explorer engine behind the MIS explorers built on one Snowflake table (V2Pulse addition).

ST-MJ Explorer (mis_stmj_explorer.py), Vertical Explorer and ALL-GRID Explorer (mis_inv_vert_explorer.py) are one
engine with three specs. A spec says WHICH table (or a SELECT over it), its levels, the column catalogue and how each
column rolls up, the masthead tiles, the Detail view's grain; the engine does everything else the same way for all of
them: the tree (/nodes, one GROUP BY GROUPING SETS per click), the flat Detail view (/rows, /col-values, /rows-export),
slicer values, jump-to search, the admin's column set / names / layout (/config, one row in the spec's config table),
the tree's Excel outline (/export) and Rebuild.

A spec's meta() returns {"ready": {build_id, as_of, finished_at, ...} | None, "latest", "history", "cat"} where cat is
{"groups": [{group, cols: [{id, label, fmt, sql}]}], "byId", "cols": [table column names]}. build_id goes into every
cache key, so a new build is never served from the old one's cache.

A spec may carry a PICK: a required single-value filter that is not a drill level (the ALL-GRID view stores each grid
attribute - vendor, MRP, colour... - as its own rows, so exactly one attribute must be in force or every total counts
the same stock nine times). Requests carry it in filters[<pick key>]; missing or several values -> the default.
"""
import collections
import hashlib
import io
import json
import queue
import re
import threading
import time
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel

from .compat import Ctx, require, IST, NOW_IST, ExportReq, _cached, _num, VIEWS_TABLE
from .xl_format import ColumnXL, _xl_style, clean_formats

VIEW, EXPORT, ADMIN = "mis.view", "mis.export", "mis.admin"
# 18-Nov-2026: every Explorer made, in order (the MIS Preset Library - mis_preset_library.py - reads all their presets)
REGISTRY = []
_TIME_KEYS = {"FY", "QTR", "MON", "WK", "DAY", "FEST", "FEST_YR", "SSN_W", "SSN_YR"}   # 24-Nov-2026: the time levels (TIME_LEVELS) - kept in the TOTAL row
COMPANY_SQL = "'COM'"   # the Company level's value: COM = the whole company (all stores)


def make_reader(module_tag):
    """read(sql, params) -> (names, rows) on a small pool of interactive connections, and connect(compute).

    10-Nov-2026: a pooled connection left idle overnight comes back with "390114 Authentication token has expired"
    (or a dropped network link), and the first page opens of the morning failed one after another. Now a pooled
    connection older than POOL_MAX_AGE is not reused, and a query that fails because its CONNECTION is dead is run
    once more on a fresh connection (a real SQL error is reported as before)."""
    pool: "queue.LifoQueue" = queue.LifoQueue(maxsize=4)

    def connect(compute=False):
        from .compat import sf_connect
        return sf_connect(profile="mis", warehouse="compute" if compute else "read", tag={"module": module_tag})

    def _close(conn):
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass

    def _take():
        while True:
            try:
                conn, born = pool.get_nowait()
            except queue.Empty:
                return connect(), time.time()
            if time.time() - born < POOL_MAX_AGE:
                return conn, born
            _close(conn)   # too old: its session token may have expired

    def _once(sql, params):
        conn, born = _take()
        try:
            cur = conn.cursor()
            cur.execute(sql, params or None)
            names = [c[0] for c in cur.description]
            rows = cur.fetchall()
        except Exception:
            _close(conn)
            raise
        try:
            pool.put_nowait((conn, born))
        except queue.Full:
            _close(conn)
        return names, rows

    def read(sql, params=None):
        try:
            return _once(sql, params)
        except Exception as e:  # noqa: BLE001
            if not _dead_connection(e):
                raise
            # the connection was dead, not the query wrong: empty the pool (its siblings are as old) and retry once
            while True:
                try:
                    _close(pool.get_nowait()[0])
                except queue.Empty:
                    break
            return _once(sql, params)
    return read, connect


POOL_MAX_AGE = 2 * 3600   # seconds a pooled Snowflake connection is reused
_DEAD = ("390114", "authentication token has expired", "390112", "session no longer exists", "08001",
         "connection is closed", "250001", "250002", "250003", "ssl", "connection reset", "connection aborted",
         "max retries exceeded", "remote end closed")


def _dead_connection(e) -> bool:
    """True when the error says the CONNECTION is gone (expired token, closed, network / SSL), not the SQL."""
    t = f"{getattr(e, 'errno', '')} {getattr(e, 'sqlstate', '')} {e}".lower()
    return any(k in t for k in _DEAD)


# ── request bodies (the same for every explorer) ───────────────────────────────────────────────────────
# Detail Group by: how many levels a user may pick (their order is the rows' order)
# 11-Nov-2026: 128 (was 16) - the DFS saved reports opened as presets group by up to ~100 article attributes
GBY_MAX = 128

class NodesReq(BaseModel):
    path: list[dict] = []          # [{level, value}] - the node being expanded, root first
    level: str                     # the level to list under it
    filters: dict = {}             # {level: [values]} - slicers
    sort: str | None = None
    desc: bool = True
    limit: int = 200
    offset: int = 0
    col_filters: list[dict] = []   # [{col, op, v1, v2}] - conditions on a column, applied to every row (not the total)
    cols: list[str] = []           # a preset's own value columns (empty = the admin's) - see Explorer._own_cols
    calcs: list[dict] = []         # calculated columns [{id, expr}] - see _calc_terms


class RollupReq(BaseModel):
    """/rollup (opt-in per explorer, 13-Nov-2026): every level of a drill path in ONE query - the grand total, each
    level's rows and their subtotals, instead of one /nodes call per opened row."""
    levels: list[str]              # the drill path, top first
    filters: dict = {}
    col_filters: list[dict] = []   # applied to every row but the grand total (as /nodes does to the children)
    cols: list[str] = []
    calcs: list[dict] = []


class RowsReq(BaseModel):
    filters: dict = {}
    col_filters: list[dict] = []
    group_by: list[str] = []       # Detail "Group by" (level keys, up to GBY_MAX, in the user's order): one row per group
    cols: list[str] = []           # a preset's own value columns (empty = the admin's) - see Explorer._own_cols
    calcs: list[dict] = []         # calculated columns [{id, expr}] - see _calc_terms
    sort: str | None = None
    desc: bool = True
    page: int = 1
    limit: int = 200


class ColValuesReq(BaseModel):
    col: str                       # a Detail column: store / product column name, or a value column id
    cols: list[str] = []           # a preset's own value columns (empty = the admin's)
    calcs: list[dict] = []         # calculated columns [{id, expr}] - see _calc_terms
    filters: dict = {}
    col_filters: list[dict] = []   # the other columns' filters (the page leaves this column's own out)
    q: str | None = None
    group_by: list[str] = []


class RowsExportReq(RowsReq):
    columns: list[dict] = []       # [{key, label, fmt}] measures in the order shown, with the names shown
    dims: list[dict] = []          # [{key, label}] store / product columns in the order shown, with the names shown
    seq: list[dict] = []           # [{key, kind d|m, label, group, fmt, f}] every column as on screen, headings included
    unit: str = "1"                # the viewer's Rs / Lakh / Cr - value columns without their own unit are written in it
    formats: dict | None = None    # a preset's own formatting (None = the admin's config.formats)
    # 27-Nov-2026 (T&A GRC, Pinku: "download Excel opens the same as V2Pulse, with colour"): opt-in sheet extras -
    # {totals: bool, noTot: [ids], dec1: [ids], filterRow: bool, freeze: n, blockFill: "#RRGGBB", totFill: "#RRGGBB",
    #  dates: bool, rowH: bool}. seq items may carry div (a quantity unit: 1000 = in 000).
    xl: dict | None = None


class TreeExportReq(ExportReq):
    unit: str = "1"                # as RowsExportReq.unit; values come raw (rupees, % as 0-100), columns carry f
    formats: dict | None = None    # a preset's own formatting (None = the admin's config.formats)


class ValuesReq(BaseModel):
    level: str
    filters: dict = {}
    q: str | None = None


class SearchReq(BaseModel):
    q: str
    filters: dict = {}             # only the pick is read from it (search ignores the slicers)


class ViewsReq(BaseModel):
    views: list[dict] = []         # [{name, state, saved_at}] - a viewer's own presets (the page's grid state)
    default: str | None = None     # the preset that opens at each new login (None = the standard report)


MAX_VIEWS = 50


def _login_tag(ctx) -> str | None:
    """A short tag for this sign-in: changes at every new login, so the page knows to open the viewer's default preset."""
    sid = getattr(ctx, "session_id", None)
    return hashlib.sha1(str(sid).encode()).hexdigest()[:16] if sid else None


class ConfigReq(BaseModel):
    cols: list[str] | None = None  # None = keep what is saved
    labels: dict | None = None     # {column id: display name} - an admin's own names, shown to everyone
    layout: dict | None = None     # the admin's grid layout everyone starts from: {order: [ids], frozen: {id: 1}, widths: {id: px}}
    formats: dict | None = None    # the admin's Excel-style column formatting (pulse/modules/mis_xl_format.py)
    calcs: list | None = None      # the admin's calculated / blank columns, for everyone (see _clean_calcs)


# ── CALCULATED COLUMNS (12-Nov-2026, user: "add blank column or BODMAS calculation") ──
# A formula over the report's own value columns: numbers, + - * / ^ %, brackets, comparisons, Excel functions (IF, ROUND,
# MIN, MAX, SUM, AVERAGE, IFERROR, AND, OR, NOT, ABS, INT, SQRT, POWER, MOD, ROUNDUP, ROUNDDOWN), column ids in braces.
# BODMAS by a small recursive-descent parser that only ever emits those tokens (nothing from the user reaches SQL
# except checked column names and numbers); a / b -> a / NULLIF(b, 0), so a zero gives a blank, not an error.
# The terms sit in an outer SELECT over the grouped columns, so a group's value is the formula of its totals
# (GM % of a group = its GM / its sale, not an average of %), and sort / filters / the value list / Excel work on it.
_CALC_ID = re.compile(r"^[CB]_[A-Z0-9_]{1,40}$")
_CALC_TOK = re.compile(r"\s*(?:(\d+(?:\.\d+)?)|\{([A-Za-z0-9_]{1,80})\}|([A-Za-z][A-Za-z0-9_.]{0,20})|(<=|>=|<>|[-+*/^%(),=<>]))")
# EXCEL FUNCTIONS (12-Nov-2026, user: "not only BODMAS - formula like Excel"): name -> (min args, max args)
_CALC_FN = {"IF": (2, 3), "IFERROR": (2, 2), "AND": (1, 30), "OR": (1, 30), "NOT": (1, 1), "ROUND": (1, 2),
            "ROUNDUP": (1, 2), "ROUNDDOWN": (1, 2), "INT": (1, 1), "ABS": (1, 1), "SQRT": (1, 1), "POWER": (2, 2),
            "MOD": (2, 2), "MIN": (1, 30), "MAX": (1, 30), "SUM": (1, 30), "AVERAGE": (1, 30)}
_CALC_CMP = {"=": "=", "<>": "<>", "<": "<", ">": ">", "<=": "<=", ">=": ">="}


def _calc_sql(expr, keys):
    """SQL for one formula, or None when it is not valid (unknown column / function, bad syntax, too long).
    Excel's order: brackets, then % and ^, then * /, then + -, then the comparisons (= <> < > <= >=); functions as above.
    Each part is typed: a comparison / AND / OR / NOT is a condition; used as a number it is 1 / 0 (as Excel's TRUE)."""
    expr = str(expr or "")
    if not expr.strip() or len(expr) > 1000:
        return None
    toks, pos = [], 0
    while pos < len(expr):
        if expr[pos:].strip() == "":
            break
        mt = _CALC_TOK.match(expr, pos)
        if not mt:
            return None
        pos = mt.end()
        if mt.group(1) is not None:
            toks.append(("n", mt.group(1)))
        elif mt.group(2) is not None:
            if mt.group(2) not in keys:
                return None
            toks.append(("c", mt.group(2)))
        elif mt.group(3) is not None:
            if mt.group(3).upper() not in _CALC_FN:
                return None
            toks.append(("f", mt.group(3).upper()))
        else:
            toks.append(("o", mt.group(4)))
    if not toks or len(toks) > 400:
        return None
    i = [0]

    def peek():
        return toks[i[0]] if i[0] < len(toks) else (None, None)

    def take():
        t = peek(); i[0] += 1; return t

    def need(t):
        if take() != t:
            raise ValueError("expected " + str(t))

    def num(x):   # a condition used as a number: 1 / 0
        return x[0] if x[1] == "n" else f"IFF({x[0]}, 1, 0)"

    def cond(x):  # a number used as a condition: not 0
        return x[0] if x[1] == "b" else f"({x[0]} <> 0)"

    def compare(d):
        if d > 40:
            raise ValueError("too deep")
        a = add(d)
        if peek()[0] == "o" and peek()[1] in _CALC_CMP:
            op = _CALC_CMP[take()[1]]
            b = add(d)
            return (f"({num(a)} {op} {num(b)})", "b")
        return a

    def add(d):
        a = mul(d)
        while peek() in (("o", "+"), ("o", "-")):
            op = take()[1]
            a = (f"({num(a)} {op} {num(mul(d))})", "n")
        return a

    def mul(d):
        a = pw(d)
        while peek() in (("o", "*"), ("o", "/")):
            op = take()[1]
            b = pw(d)
            a = (f"({num(a)} * {num(b)})", "n") if op == "*" else (f"({num(a)} / NULLIF({num(b)}, 0))", "n")
        return a

    def pw(d):
        a = unary(d)
        while peek() == ("o", "^"):
            take()
            a = (f"POWER({num(a)}, {num(unary(d))})", "n")
        return a

    def unary(d):
        if peek() in (("o", "-"), ("o", "+")):
            op = take()[1]
            return (f"({op}{num(unary(d + 1))})", "n")
        a = primary(d)
        while peek() == ("o", "%"):
            take()
            a = (f"({num(a)} / 100)", "n")
        return a

    def args(d, name):
        need(("o", "("))
        out = []
        if peek() != ("o", ")"):
            out.append(compare(d + 1))
            while peek() == ("o", ","):
                take()
                out.append(compare(d + 1))
        need(("o", ")"))
        lo, hi = _CALC_FN[name]
        if not lo <= len(out) <= hi:
            raise ValueError("arguments")
        return out

    def scale(x):   # the digits of ROUND & co: a plain whole number, -10..10
        if not re.match(r"^\(?-?\d+\)?$", x[0].replace(" ", "")):
            raise ValueError("digits")
        n = int(x[0].replace("(", "").replace(")", "").replace(" ", ""))
        if not -10 <= n <= 10:
            raise ValueError("digits")
        return n

    def func(name, a):
        if name == "IF":
            return (f"IFF({cond(a[0])}, {num(a[1])}, {num(a[2]) if len(a) > 2 else '0'})", "n")
        if name == "IFERROR":
            return (f"COALESCE({num(a[0])}, {num(a[1])})", "n")
        if name in ("AND", "OR"):
            return ("(" + f" {name} ".join(cond(x) for x in a) + ")", "b")
        if name == "NOT":
            return (f"(NOT {cond(a[0])})", "b")
        if name in ("ROUND", "ROUNDUP", "ROUNDDOWN"):
            n, x = (scale(a[1]) if len(a) > 1 else 0), num(a[0])
            if name == "ROUND":
                return (f"ROUND({x}, {n})", "n")
            up, dn = (f"CEIL({x}, {n})", f"FLOOR({x}, {n})")
            return (f"IFF({x} >= 0, {up}, {dn})" if name == "ROUNDUP" else f"IFF({x} >= 0, {dn}, {up})", "n")
        if name == "INT":
            return (f"FLOOR({num(a[0])})", "n")
        if name == "ABS":
            return (f"ABS({num(a[0])})", "n")
        if name == "SQRT":
            x = num(a[0])
            return (f"IFF({x} < 0, NULL, SQRT({x}))", "n")
        if name == "POWER":
            return (f"POWER({num(a[0])}, {num(a[1])})", "n")
        if name == "MOD":
            return (f"MOD({num(a[0])}, NULLIF({num(a[1])}, 0))", "n")
        xs = [num(x) for x in a]
        if name == "MIN":
            return (f"LEAST_IGNORE_NULLS({', '.join(xs)})" if len(xs) > 1 else xs[0], "n")
        if name == "MAX":
            return (f"GREATEST_IGNORE_NULLS({', '.join(xs)})" if len(xs) > 1 else xs[0], "n")
        if name == "SUM":   # blanks count as nothing; all blank -> blank (as Excel shows 0, a blank cell reads better)
            return ("(" + " + ".join(f"NVL({x}, 0)" for x in xs) + ")", "n")
        if name == "AVERAGE":
            cnt = " + ".join(f"IFF({x} IS NULL, 0, 1)" for x in xs)
            return ("((" + " + ".join(f"NVL({x}, 0)" for x in xs) + f") / NULLIF({cnt}, 0))", "n")
        raise ValueError("function")

    def primary(d):
        k, v = take()
        if k == "n":
            return (v, "n")
        if k == "c":
            return (f'"{v}"', "n")
        if k == "f":
            return func(v, args(d, v))
        if (k, v) == ("o", "("):
            a = compare(d + 1)
            need(("o", ")"))
            return a
        raise ValueError("token")
    try:
        out = compare(0)
    except (ValueError, IndexError):
        return None
    return num(out) if i[0] == len(toks) else None


def _calc_terms(calcs, keys):
    """[(id, sql)] for the request's calculated columns that are valid against the columns being selected."""
    out, seen = [], set()
    for c in (calcs or [])[:100]:
        if not isinstance(c, dict):
            continue
        cid = str(c.get("id") or "")
        if not cid.startswith("C_") or not _CALC_ID.match(cid) or cid in seen or cid in keys:
            continue
        q = _calc_sql(c.get("expr"), set(keys))
        if q:
            out.append((cid, f"CAST({q} AS DOUBLE)"))
            seen.add(cid)
    return out


def _calc_sum_ids(calcs, calc):
    """20-Nov-2026 (user: "set formula in column but in sub total / total showing zero"): the calculated columns whose
    TOTAL / SUB TOTAL / subtotal rows are the SUM of the rows below (tot = "sum", what Excel's SUBTOTAL gives) - a
    MAX( x, 0 ) or IF( … ) column worked out again on a total row's own figures is not the sum of its rows. The others
    (tot = "calc": a ratio such as {GM} / {SALE}) stay worked out on the total's own figures."""
    ok = {cid for cid, _q in calc}
    return [str(c.get("id")) for c in (calcs or []) if isinstance(c, dict) and c.get("tot") == "sum" and str(c.get("id")) in ok]


def _clean_calcs(calcs):
    """The admin's calculated (C_) and blank (B_) column definitions as saved in the config."""
    out, seen = [], set()
    for c in (calcs or [])[:100]:
        if not isinstance(c, dict):
            continue
        cid = str(c.get("id") or "")
        if not _CALC_ID.match(cid) or cid in seen:
            continue
        d = {"id": cid, "name": " ".join(str(c.get("name") or "").split())[:60]}
        if cid.startswith("C_"):
            d["expr"] = str(c.get("expr") or "")[:600]
            d["f"] = c.get("f") if c.get("f") in ("q", "x", "p", "v") else "x"
            if c.get("tot") in ("sum", "calc"):
                d["tot"] = c.get("tot")
        out.append(d)
        seen.add(cid)
    return out


COND_OPS = {"gt": ">", "gte": ">=", "lt": "<", "lte": "<=", "eq": "=", "ne": "<>"}
# text conditions on a store / product column of the Detail view: op -> (SQL, how the value is wrapped)
TEXT_OPS = {"contains": ("ILIKE", "%{}%"), "ncontains": ("NOT ILIKE", "%{}%"), "starts": ("ILIKE", "{}%"),
            "is": ("ILIKE", "{}"), "isnot": ("NOT ILIKE", "{}")}
_ID = re.compile(r"^[A-Za-z0-9_]{1,80}$")
# MONTH COLUMNS (10-Nov-2026): Plan Store Live (L_<yyyymm>__*) and Disp vs Sale (D_<yyyymm>__*), also J_-prefixed in
# ST-ARTICLE. An admin's tick on one month stands for that measure in EVERY month the table has, so the page's two month
# slots (CM, NM, LM... relative to the as-of day) can show any month and roll over by themselves.
_MON_COL = re.compile(r"^((?:J_)?[LDU])_\d{6}__(.+)$")   # 16-Nov-2026: U_ = DFS purchase plan (PO Variant / ST-ARTICLE)


def _col_conds(filters, keys, text_cols=()):
    """HAVING-style conditions on the grouped rows, over the columns being shown (and, in the Detail view, the
    store / product columns as text)."""
    conds, params = [], []
    for f in (filters or [])[:30]:
        col, op = str(f.get("col") or ""), str(f.get("op") or "")
        # "nin" (26-Nov-2026, T&A GRC testing "column filters not working"): Excel's untick-a-few = every value EXCEPT these.
        # The page sends it when fewer values are unticked than ticked, or when the value list was cut at 5,000 - a long
        # "in" list of only the loaded values dropped every row whose value was not loaded (and "in" is cut at 3,000 here).
        if op in ("in", "nin"):
            vals = list(f.get("vals") or [])[:3000]
            if col not in text_cols and col not in keys:
                continue
            blank = any(v is None or str(v) == "" or v == "(blank)" for v in vals)
            real = [v for v in vals if not (v is None or str(v) == "" or v == "(blank)")]
            ref = f'TO_VARCHAR("{col}")' if col in text_cols else f'"{col}"'
            parts = []
            if real:
                if col in text_cols:
                    parts.append(f"TRIM({ref}) IN ({', '.join(['%s'] * len(real))})")
                    params.extend(str(v) for v in real)
                else:
                    nums = []
                    for v in real:
                        try:
                            nums.append(float(v))
                        except (TypeError, ValueError):
                            pass
                    if nums:
                        # the list shows each value rounded to 4 places (the view's own precision) - match it so
                        parts.append(f"ROUND({ref}, 4) IN ({', '.join(['%s'] * len(nums))})")
                        params.extend(round(x, 4) for x in nums)
            if blank:
                parts.append(f"({ref} IS NULL" + (f" OR TRIM({ref}) = '')" if col in text_cols else ")"))
            if op == "nin":
                conds.append("NOT COALESCE((" + " OR ".join(parts) + "), FALSE)" if parts else "TRUE")
            else:
                conds.append("(" + " OR ".join(parts) + ")" if parts else "FALSE")
            continue
        if col in text_cols:
            ref = f'TO_VARCHAR("{col}")'
            if op == "tblank":
                conds.append(f"({ref} IS NULL OR TRIM({ref}) = '')")
            elif op == "tnotblank":
                conds.append(f"({ref} IS NOT NULL AND TRIM({ref}) <> '')")
            elif op in TEXT_OPS and str(f.get("v1") or "").strip():
                sql_op, shape = TEXT_OPS[op]
                v = str(f.get("v1")).strip()[:200].replace("!", "!!").replace("%", "!%").replace("_", "!_")
                conds.append(f"NVL({ref}, '') {sql_op} %s ESCAPE '!'")
                params.append(shape.format(v))
            continue
        if col not in keys:
            continue
        ref = f'"{col}"'
        if op == "blank":
            conds.append(f"({ref} IS NULL OR {ref} = 0)")
            continue
        if op == "notblank":
            conds.append(f"({ref} IS NOT NULL AND {ref} <> 0)")
            continue
        try:
            v1 = float(f.get("v1"))
        except (TypeError, ValueError):
            continue
        if op == "between":
            try:
                v2 = float(f.get("v2"))
            except (TypeError, ValueError):
                continue
            conds.append(f"{ref} BETWEEN %s AND %s")
            params += [min(v1, v2), max(v1, v2)]
        elif op in COND_OPS:
            conds.append(f"{ref} {COND_OPS[op]} %s")
            params.append(v1)
    return conds, params


def _clean_layout(lay):
    lay = lay if isinstance(lay, dict) else {}
    order = [str(k) for k in (lay.get("order") or []) if _ID.match(str(k))][:800]
    frozen = {str(k): 1 for k, v in (lay.get("frozen") or {}).items() if v and _ID.match(str(k))}
    widths = {}
    for k, v in (lay.get("widths") or {}).items():
        try:
            if _ID.match(str(k)):
                widths[str(k)] = max(20, min(3000, int(v)))
        except (TypeError, ValueError):
            pass
    # OUTLINE (Excel's column grouping, 6-Nov-2026): {column id: 1} - the columns that fold away under a group's [-]
    outline = {str(k): 1 for k, v in list((lay.get("outline") or {}).items())[:800] if v and _ID.match(str(k))}
    groups = []
    for g in (lay.get("groups") or [])[:60]:
        if not isinstance(g, dict):
            continue
        name = " ".join(str(g.get("name") or "").split())[:90]   # "BLOCK / SUB-BLOCK" = two heading tiers
        cols = [str(k) for k in (g.get("cols") or []) if _ID.match(str(k))][:300]
        if name and cols:
            groups.append({"name": name, "cols": cols})
    return {"order": order, "frozen": frozen, "widths": widths, "groups": groups, "outline": outline}


def _tree_xlsx(req, formats):
    """The tree as on screen, as an Excel outline (rows grouped by depth, so Excel's +/- expands them), with the admin's
    column formatting (mis_xl_format.py). Was the Variant Explorer's export; the explorers have their own since 6-Nov-2026
    because the page now sends raw values (rupees, % as 0-100) and each column's format letter f."""
    import xlsxwriter
    if len(req.rows) > 100_000:
        raise HTTPException(422, "Too many rows to export - collapse some of the tree first.")
    buf = io.BytesIO()
    wb = xlsxwriter.Workbook(buf, {"in_memory": True})
    ws = wb.add_worksheet("Explorer")
    hdr_p = {"bold": False, "font_name": "Calibri", "font_size": 8, "bg_color": "#DBEEF4", "font_color": "#000000", "border": 1, "align": "center", "valign": "vcenter", "text_wrap": True}   # the MR-ST-ART template's headings
    hdr = wb.add_format(hdr_p)
    bold = wb.add_format({"bold": True})
    ws.write(0, 0, req.title, wb.add_format({"bold": True, "font_size": 14}))
    ws.write(1, 0, req.subtitle)
    cols = req.columns
    old_f = {"pct": "p", "int": "q", "dec": "x"}
    kinds = {c.get("key"): c.get("f") or old_f.get(c.get("fmt") or "int", "q") for c in cols[1:]}
    xl = ColumnXL(wb, formats, kinds, req.unit, hdr_p)
    ws.write(3, 0, cols[0].get("label") or cols[0].get("key"), hdr)
    for j, c in enumerate(cols[1:], start=1):
        k = c.get("key")
        ws.write(3, j, xl.label(k, c.get("label") or k), xl.head_format(k))
    ws.set_column(0, 0, 48)
    ws.set_column(1, max(1, len(cols) - 1), 14)
    for j, c in enumerate(cols[1:], start=1):   # the page's outline (Excel grouping) and widths
        lvl = 1 if c.get("level") else 0
        prev = cols[j - 1] if j > 1 else {}
        after_fold = not lvl and prev.get("level") and prev.get("hidden")
        if lvl or c.get("w") or after_fold:
            ws.set_column(j, j, round(float(c["w"]) / 7, 1) if c.get("w") else 14, None,
                          {"level": lvl, "hidden": bool(lvl and c.get("hidden"))} if lvl else ({"collapsed": True} if after_fold else None))
    ws.outline_settings(True, False, True, False)
    cf = {c.get("key"): (xl.cell_format(c.get("key")), xl.cell_format(c.get("key"), bold=True)) for c in cols[1:]}
    first_row = None
    for i, r in enumerate(req.rows):
        row = 4 + i
        depth = max(0, min(int(r.get("depth") or 0), 7))
        ws.set_row(row, None, bold if depth == 0 else None, {"level": depth})
        if depth > 0 and first_row is None:
            first_row = row
        rk = r.get("rk") if isinstance(r.get("rk"), str) else None
        rs = xl.row_style(rk, "") if rk else {}
        ws.write(row, 0, ("    " * depth) + str(r.get("label") or ""), wb.add_format(_xl_style(rs, {"bold": True} if depth == 0 else {})) if rs else None)
        vals = r.get("values") or {}
        for j, c in enumerate(cols[1:], start=1):
            k = c.get("key")
            x = xl.value(k, vals.get(k))
            ex_st = xl.row_style(rk, k) if rk else None
            f = xl.cell_format(k, bold=depth == 0, extra=ex_st) if ex_st else cf[k][1 if depth == 0 else 0]
            if x is None:
                if ex_st:
                    ws.write_blank(row, j, None, f)
                continue
            if isinstance(x, str):
                ws.write_string(row, j, x, f)
            else:
                ws.write_number(row, j, x, f)
    # the rules cover the rows under the total, as on screen (the total row is never highlighted)
    if first_row is not None:
        col_of = {c.get("key"): j for j, c in enumerate(cols) if j}
        for j, c in enumerate(cols[1:], start=1):
            xl.conditional(ws, c.get("key"), j, first_row, 4 + len(req.rows) - 1, col_of)
    ws.freeze_panes(4, 1)
    wb.close()
    return buf.getvalue()


# ══ LINKED COLUMNS (23-Nov-2026, user: "any user, any preset can take a column from anywhere") ══════════════════════
# An explorer that declares link_keys (canonical key -> its column: ST store, MJ maj-cat, ART article, DATE as-of day)
# and link_grain (the keys that make one of its rows) can show the columns of every other explorer whose keys cover
# its grain (same grain or finer - e.g. Display Gap / Sales Gap rows show ST-ARTICLE and ST-MJ columns). The source's
# column is split into its aggregates (split_aggregates), those are summed up once per build at the target's keys into
# V2RETAIL.PULSE.XLINK_<SOURCE>_<KEYS> (link_tick, from the worker) and the target joins that table: the column's own
# formula then runs over the pre-aggregated parts, so rows, subtotals, totals and tree nodes are all exact (a ratio is
# the group's ratio, a SUM the group's SUM - never a sum of ratios).
_SA_KINDS = frozenset(("SUM", "MAX", "MIN", "COUNT"))
# aggregate / window functions a linked column may not use (their result cannot be rebuilt from per-key parts)
_SA_OTHER = frozenset("""AVG MEDIAN MODE COUNT_IF ANY_VALUE LISTAGG ARRAY_AGG ARRAY_UNIQUE_AGG OBJECT_AGG STDDEV STDDEV_POP
    STDDEV_SAMP VARIANCE VARIANCE_POP VARIANCE_SAMP VAR_POP VAR_SAMP CORR COVAR_POP COVAR_SAMP KURTOSIS SKEW PERCENTILE_CONT
    PERCENTILE_DISC APPROX_COUNT_DISTINCT APPROX_PERCENTILE APPROX_TOP_K HLL BITAND_AGG BITOR_AGG BITXOR_AGG BOOLAND_AGG
    BOOLOR_AGG BOOLXOR_AGG MAX_BY MIN_BY GROUPING GROUPING_ID ROW_NUMBER RANK DENSE_RANK LAG LEAD FIRST_VALUE LAST_VALUE
    NTH_VALUE NTILE CUME_DIST PERCENT_RANK RATIO_TO_REPORT CONDITIONAL_CHANGE_EVENT CONDITIONAL_TRUE_EVENT REGR_AVGX
    REGR_AVGY REGR_COUNT REGR_INTERCEPT REGR_R2 REGR_SLOPE REGR_SXX REGR_SXY REGR_SYY MINHASH SUM_REAL""".split())
# bare words allowed OUTSIDE the aggregates (anything else outside them is a column of the source - not linkable)
_SA_WORDS = frozenset("""NULL AND OR NOT IS IN TRUE FALSE CASE WHEN THEN ELSE END BETWEEN LIKE ILIKE DAY DAYS WEEK MONTH
    QUARTER YEAR HOUR MINUTE SECOND FLOAT DOUBLE REAL NUMBER NUMERIC DECIMAL INT INTEGER BIGINT VARCHAR STRING TEXT DATE
    TIMESTAMP TIMESTAMP_NTZ BOOLEAN""".split())
_SA_TOK = re.compile(r"'(?:[^']|'')*'|\"(?:[^\"]|\"\")*\"|[A-Za-z_][A-Za-z0-9_$]*|\d+(?:\.\d*)?(?:[eE][-+]?\d+)?|\.\d+"
                     r"|\s+|::|<=|>=|<>|!=|\|\||.", re.S)
_SA_ALIAS = re.compile(r"\bXA_[0-9A-F]{10}\b")


def split_aggregates(expr):
    """Split a catalogue column's group SQL into per-key pre-aggregates (linked columns, 23-Nov-2026).

    Returns (rewritten_expr, terms) or None when the column cannot be linked. terms = [(alias, kind, inner_sql)], in the
    order first met, one per distinct (kind, inner) - the same part used twice shares one alias. Each top-level
    SUM(x) / MAX(x) / MIN(x) becomes SUM(alias) / MAX(alias) / MIN(alias) and its term pre-aggregates x the same way;
    COUNT(x) / COUNT(*) is pre-aggregated as a COUNT and becomes SUM(alias) (counts add up). The alias is "XA_" + the
    first 10 hex digits (upper case) of sha1("<KIND>|<normalised inner>") - the same column gives the same alias in
    every build and every process. x is any row expression (string literals and quoted names respected).
    None for: COUNT(DISTINCT ...) / SUM(DISTINCT ...) (any DISTINCT), AVG, MEDIAN and every other aggregate, window
    functions (OVER / WITHIN GROUP), nested aggregates, a subquery, a column used outside an aggregate, unbalanced
    brackets or quotes, an expression with no aggregate at all - anything not parsed with confidence.

    >>> split_aggregates("100 * SUM(a) / NULLIF(SUM(b), 0)")
    ('100 * SUM(XA_4873E698A0) / NULLIF(SUM(XA_5068DE3FDC), 0)', [('XA_4873E698A0', 'SUM', 'a'), ('XA_5068DE3FDC', 'SUM', 'b')])
      (the aliases are sha1 of "SUM|A" / "SUM|B")
    >>> split_aggregates("IFF(COUNT(c) = 1, MAX(c), SUM(c))")       # -> 'IFF(SUM(XA_1) = 1, MAX(XA_2), SUM(XA_3))',
    ...                                                               #    terms COUNT c, MAX c, SUM c
    >>> split_aggregates("SUM(a) / SUM( a )")                         # one term: 'SUM(XA_1) / SUM(XA_1)'
    >>> split_aggregates("IFF(COUNT(DISTINCT ST_CD, MAJ_CAT) = 1, MAX(x), 0)") is None
    True
    >>> split_aggregates("AVG(x)") is None, split_aggregates("SUM(SUM(x))") is None, split_aggregates("SUM(x) + y") is None
    (True, True, True)
    """
    if not isinstance(expr, str) or not expr.strip() or len(expr) > 20000:
        return None
    toks = _SA_TOK.findall(expr)
    if "".join(toks) != expr:
        return None
    if any(t in ("'", '"') for t in toks):   # an unterminated literal / quoted name
        return None

    def nxt(i):   # index of the next token that is not white space, or len(toks)
        while i < len(toks) and toks[i].isspace():
            i += 1
        return i

    def is_id(t):
        return bool(t) and (t[0].isalpha() or t[0] == "_")

    out, terms, seen = [], [], {}
    i, depth = 0, 0
    while i < len(toks):
        t = toks[i]
        if t.startswith('"'):
            return None   # a quoted column outside an aggregate
        if not is_id(t):
            if t == "(":
                depth += 1
            elif t == ")":
                depth -= 1
                if depth < 0:
                    return None
            out.append(t)
            i += 1
            continue
        up = t.upper()
        j = nxt(i + 1)
        call = j < len(toks) and toks[j] == "("
        if up in _SA_KINDS and call:
            d, k = 0, j
            while k < len(toks):   # the matching ")" (literals are single tokens, so their brackets do not count)
                if toks[k] == "(":
                    d += 1
                elif toks[k] == ")":
                    d -= 1
                    if d == 0:
                        break
                k += 1
            if k >= len(toks):
                return None
            after = nxt(k + 1)
            if after < len(toks) and toks[after].upper() in ("OVER", "WITHIN"):
                return None   # a window / ordered-set use
            inner_t = toks[j + 1:k]
            sig = [x for x in inner_t if not x.isspace()]
            if not sig or sig[0].upper() in ("DISTINCT", "ALL"):
                return None
            for p, x in enumerate(inner_t):
                if is_id(x):
                    xu = x.upper()
                    q = p + 1
                    while q < len(inner_t) and inner_t[q].isspace():
                        q += 1
                    if xu in ("OVER", "SELECT", "DISTINCT", "WITHIN"):
                        return None
                    if q < len(inner_t) and inner_t[q] == "(" and (xu in _SA_KINDS or xu in _SA_OTHER):
                        return None   # nested aggregate
            star = len(sig) == 1 and sig[0] == "*"
            if star and up != "COUNT":
                return None
            inner = "".join(inner_t).strip()
            norm = " ".join(x.upper() if is_id(x) else x for x in sig)
            key = (up, norm)
            alias = seen.get(key)
            if alias is None:
                alias = "XA_" + hashlib.sha1(f"{up}|{norm}".encode()).hexdigest()[:10].upper()
                seen[key] = alias
                terms.append((alias, up, inner))
            out.append(f"{'SUM' if up == 'COUNT' else up}({alias})")
            i = k + 1
            continue
        if up in _SA_OTHER and call:
            return None
        if up in ("OVER", "SELECT", "DISTINCT", "WITHIN", "FROM"):
            return None
        if not call and up not in _SA_WORDS:
            return None   # a bare column outside the aggregates (or an unknown word)
        out.append(t)
        i += 1
    if depth != 0 or not terms:
        return None
    return "".join(out), terms


_LINK_SCH = "V2RETAIL.PULSE"
XLINK_META = f"{_LINK_SCH}.XLINK_META"
_LINK_ORDER = ["ST", "MJ", "ART"]   # canonical key order in link table names (others after, alphabetically)
LINK_KEEP_DAYS = 10
LINK_STALE_MIN = 60
_LK_ID = re.compile(r"^[A-Za-z0-9_]{1,80}$")


def _canon(keys):
    keys = [str(k).upper() for k in keys if str(k).upper() != "DATE"]
    return [k for k in _LINK_ORDER if k in keys] + sorted(k for k in keys if k not in _LINK_ORDER)


def link_col_id(src_key, col_id):
    """The id a source column has in a target's catalogue: K__<SRC>__<id> (hashed tail when longer than 80)."""
    cid = f"K__{src_key.upper()}__{col_id}"
    if _LK_ID.match(cid):
        return cid
    h = hashlib.sha1(str(col_id).encode()).hexdigest()[:8]
    return f"K__{src_key.upper()}__{re.sub(r'[^A-Za-z0-9_]', '_', str(col_id))[:50]}_{h}"


def _short(name):
    return re.sub(r"\s+Explorer$", "", str(name or ""))


def _dlabel(d):
    """'2026-11-22' -> '22-Nov'."""
    try:
        return datetime.strptime(str(d)[:10], "%Y-%m-%d").strftime("%d-%b")
    except ValueError:
        return str(d)


_KEY_WORD = {"ST": "store", "MJ": "maj-cat", "ART": "article"}


def _link_day(st, tday, dated):
    """(day the join reads or None, day served, the link table's good days) - a dated target joins each row's own day."""
    days = (st or {}).get("days") or {}
    ok_days = sorted(d for d, v in days.items() if v["status"] == "OK")
    if dated:
        return None, (tday if tday in ok_days else None), ok_days
    day = tday if tday in ok_days else (ok_days[-1] if ok_days else None)
    return day, day, ok_days


def _link_extras(s):
    """Explicit columns every link table of source s carries besides the parts (23-Nov-2026, parent links): XN_ROWS = the
    source's rows per key (the XN of a parent link onto s) and, when s allocates a parent (link_alloc), XS_<col> = the
    key's total of each share column, clipped at 0 per row (so shares are 0..1 and add up to 1)."""
    out = collections.OrderedDict([("XN_ROWS", "COUNT(*)")])
    for c in (s.link_alloc or {}).get("share") or []:
        if re.match(r"^[A-Z0-9_]+$", c):
            out[f"XS_{c}"] = f"SUM(GREATEST(NVL({c}, 0), 0))"
    return out


class Explorer:
    """One explorer: a spec plus the routes. Keyword arguments:
      key           cache-key prefix ("stmj")
      prefix        API prefix ("/api/v1/mis/stmj-explorer")
      name          what the page and messages call it ("ST-MJ Explorer")
      read, connect from make_reader()
      meta          meta(refresh: bool) -> {ready, latest, history, cat} (see the module docstring)
      source        source(ready) -> the FROM: a table name or a parenthesised SELECT
      source_label  the DFS view named on the page
      levels        OrderedDict key -> (label, value column, label column or None)
      presets       {"store": [level keys], "product": [...]}
      cfg_table     the one-row config table (admin's columns / names / layout)
      default_cols  the column set until an admin saves one
      tile_sql      {tile key: aggregate SQL} - always read, for the masthead tiles
      grain         the Detail view's GROUP BY columns (one row of the view per combination)
      first_dims    [(column, label)] the Detail view's leading store / product columns
      search        [level keys] the jump-to box looks in
      rank_sql      the aggregate slicer values and search hits are ordered by (largest first)
      sort_re       regex of the column ids the server sorts by when nothing is picked (first match)
      rebuild       rebuild(ctx) -> dict, or None (no Rebuild button)
      pick          {"key", "col", "label", "default", "options": [{value, label}]} or None
      file_stem     Excel file names: <stem>_EXPLORER_*.xlsx, <stem>_DETAIL_*.xlsx
      link_keys     LINKED COLUMNS (23-Nov-2026, opt-in): {canonical key: column of the source} - ST store, MJ maj-cat,
                    ART article, DATE the as-of day column (none = a one-day table: its ready as_of is the day)
      link_grain    the canonical keys (no DATE) that make one row - other explorers whose link_keys cover them link in
      link_rank     ORDER BY (the source's columns) choosing which row of a key that has several carries the linked
                    values (a split store x maj-cat: the row with the fullest hierarchy, as the ST-MJ build does)
      link_unique   True when the source has exactly one row per link_grain (+ DATE): no such guard needed
      link_source   False = never offered as a source to other explorers (Display / Sales Gap)
      link_gate     objects (tables) whose change means a new build may be ready - lets link_tick skip warehouse time
      link_parent   PARENT LINKS (23-Nov-2026, coarse -> fine): True = offered as a "parent" source to every explorer whose
                    grain strictly contains this one's (Display / Sales Gap store x maj-cat -> ST-ARTICLE store x article)
      link_name     what linked families / notices call this source (default: name without " Explorer")
      link_alloc    this explorer (a TARGET) splits a parent's additive columns over its rows by a share - see _alloc_cols:
                    {"src": parent source key, "group": family name, "share": [row columns, first with a pair total > 0
                    wins, else 1 / rows of the pair], "cols": [(id, label or None, parent column id)], "derived":
                    [(id, label, fmt, group SQL over this explorer's columns, {<alloc id>} = the row's allocated value)]}
    """

    def __init__(self, *, key, prefix, name, read, connect, meta, source, source_label, levels, presets, cfg_table,
                 default_cols, tile_sql, grain, first_dims, search, rank_sql, sort_re, file_stem, rebuild=None,
                 pick=None, unique_grain=False, detail_levels=None, level_order=None, lead_dims=None,
                 rollup=False, level_extras=None, link_keys=None, link_grain=None, link_rank=None, link_unique=False, link_part=None,
                 link_source=True, link_gate=(), link_parent=False, link_name=None, link_alloc=None, grain_order=None, weigh=None, sort_as=None):
        self.key, self.name, self.read, self.connect, self.meta_fn, self.source = key, name, read, connect, meta, source
        # LINKED COLUMNS (23-Nov-2026): every route reads meta_fn, so wrapping it once gives them all the same catalogue
        # (the spec's own + the linked sources' families); _meta_raw is the spec's catalogue alone - what a SOURCE serves
        self._meta_raw = meta
        self.link_keys = {str(k).upper(): v for k, v in (link_keys or {}).items()}
        self.link_grain = _canon(link_grain or [])
        self.link_rank, self.link_unique, self.link_source = link_rank, bool(link_unique), bool(link_source)
        # 02-Dec-2026: extra columns the split guard partitions by (Sales Gap: GRID - each grid is its own set of rows,
        # and a partition column lets the pick filter reach below the window)
        self.link_part = [c for c in (link_part or []) if re.match(r"^[A-Z0-9_]+$", c)]
        # WEIGHTED DISTINCT SUMS (03-Dec-2026, Sales Gap by range segment / grid: 36 SUM(DISTINCT) pairs took 30-90 s on
        # X-Small): weigh = (key column, rewrite fn). Where a query knows its GROUP BY (Group-by rows, TOTAL / SUB TOTAL,
        # each tree level) the FROM gets _W = 1 / rows of that key in the group (after the WHERE) and fn rewrites the
        # spec's marked distinct-sum terms into SUM(x * _W) - exact, one pass. Every other query keeps the terms as they are.
        self.weigh = weigh if weigh and re.match(r"^[A-Z0-9_]+$", weigh[0]) else None
        self.link_gate = tuple(link_gate or ())
        self.link_parent, self.link_name = bool(link_parent), link_name or _short(name)
        self.link_alloc = dict(link_alloc) if link_alloc else None
        self._lk_cat = {"key": None, "val": None}          # this explorer as a source: its linkable columns
        self._lk_aug = {"key": None, "val": None}          # this explorer as a target: the augmented meta
        if self.link_keys:
            self.meta_fn = self._meta_linked
        try:   # 16-Nov-2026: source(ready, keys) - a spec may pick its FROM by the columns the query uses
            import inspect
            self._src_keys = len(inspect.signature(source).parameters) >= 2
        except (TypeError, ValueError):
            self._src_keys = False
        self.source_label, self.levels, self.presets, self.cfg_table = source_label, levels, presets, cfg_table
        self.default_cols, self.tile_sql, self.grain, self.first_dims = default_cols, tile_sql, grain, first_dims
        self.search_levels, self.rank_sql, self.sort_re, self.file_stem = search, rank_sql, re.compile(sort_re), file_stem
        self.rebuild_fn, self.pick = rebuild, pick
        # COMPANY (6-Nov-2026, users: "company, then stores, and all"): the top store level of every explorer - one value
        # for all stores; a level whose column is a quoted constant needs no column in the table
        self.levels = collections.OrderedDict([("COMPANY", ("Company", COMPANY_SQL, None))] + list(levels.items()))
        # unique_grain: the table has exactly one row per grain (checked by the spec's build) - the Detail view then
        # reads rows as they are instead of grouping crores of rows for every page
        self.unique_grain = unique_grain
        # OPT-IN per explorer (12-Nov-2026, T&A routing explorer; None = the behaviour every other explorer has):
        #   detail_levels  [level keys] the Detail view adds after first_dims as columns (None = every level). The other
        #                  levels stay slicers / drill levels, just not Detail columns.
        #   level_order    {level key: ORDER BY of the slicer values query} (K = value, L = label, e.g. "1" or
        #                  "ANY_VALUE(DIVISION), 1"); a level not listed keeps rank_sql (largest first)
        #   lead_dims      [(column, label)] shown before the Group by levels' columns on grouped rows (MAX per group)
        #                  and returned per child row by /nodes ("lead"); meant for columns with one value per group,
        #                  e.g. T&A's DEPT / SUB DEPT
        self.detail_levels, self.level_order = detail_levels, dict(level_order or {})
        # 27-Nov-2026: {column: ORDER BY expression} for the flat rows' tie-break order (e.g. a status in DFS's row order
        # instead of A-Z); opt-in per explorer, the column must be in the rows query (a grain or group-by column)
        self.grain_order = dict(grain_order or {})
        # 3-Dec-2026 (ROLLING GAP, user: "remove the no and sort it month wisely"): {column: SQL template with {c}} - a column whose
        # text does not sort in its real order (e.g. 'DEC-26' month labels) sorts by this expression instead, both on a heading
        # click and in its funnel value list; opt-in per explorer, None = A-Z as before
        self.sort_as = dict(sort_as or {})
        self.lead_dims = list(lead_dims or [])
        #   rollup         True = the /rollup route answers (a whole drill path in one call); off = 404
        self.rollup = bool(rollup)
        #   level_extras   {level key: [(column, label)]} (18-Nov-2026, Day Trend's store area): columns that belong to a
        #                  level - one value per member - shown after its code / name on rows grouped by that level (MAX)
        self.level_extras = dict(level_extras or {})
        self._cfg_cache = {"at": 0.0, "val": None}
        self.router = APIRouter(prefix=prefix, tags=["mis"])
        self.prefix = prefix
        self._routes()
        REGISTRY.append(self)

    # ── config: the admin's columns, names and layout ──
    def config(self, refresh=False):
        """The admin-set column list (default_cols until one is saved), cached for a minute."""
        cc = self._cfg_cache
        if not refresh and cc["val"] is not None and time.time() - cc["at"] < 60:
            return cc["val"]
        val = {"cols": self.default_cols, "labels": {}, "layout": {}, "formats": {}, "calcs": [], "updated_by": None, "updated_at": None}
        try:
            _n, rows = self.read(f"SELECT TO_VARCHAR(CONFIG), UPDATED_BY, UPDATED_AT FROM {self.cfg_table} WHERE ID = 1")
            if rows:
                cfg = json.loads(rows[0][0]) or {}
                if isinstance(cfg.get("cols"), list):
                    val = {"cols": [str(c) for c in cfg["cols"]], "labels": dict(cfg.get("labels") or {}),
                           "layout": dict(cfg.get("layout") or {}), "formats": dict(cfg.get("formats") or {}),
                           "calcs": list(cfg.get("calcs") or []),
                           "updated_by": rows[0][1],
                           "updated_at": rows[0][2].isoformat() if rows[0][2] is not None else None}
        except Exception as e:  # noqa: BLE001 - the table does not exist before the first save
            if "does not exist" not in str(e) and "not authorized" not in str(e):
                raise
        cc.update(at=time.time(), val=val)
        return val

    # ── SQL pieces ──
    def _ready(self):
        m = self.meta_fn(False)
        if not m["ready"]:
            raise HTTPException(409, f"The {self.name} table has not been built yet."
                                + (" A MIS admin can build it now." if self.rebuild_fn else ""))
        return m

    def _col(self, level):
        if level not in self.levels:
            raise HTTPException(422, f"Unknown level '{level}'.")
        return self.levels[level]

    def _pick_value(self, filters):
        vals = [str(v) for v in ((filters or {}).get(self.pick["key"]) or [])]
        ok = {o["value"] for o in self.pick["options"]}
        return vals[0] if len(vals) == 1 and vals[0] in ok else self.pick["default"]

    def _pick_values(self, filters):
        """17-Nov-2026: a pick marked "multi" (allocation explorers: several ARS sessions at once) takes every valid value
        sent, in the options' order; any other pick stays single-valued (_pick_value)."""
        if not self.pick.get("multi"):
            return [self._pick_value(filters)]
        sent = {str(v) for v in ((filters or {}).get(self.pick["key"]) or [])}
        vals = [o["value"] for o in self.pick["options"] if o["value"] in sent]
        return vals or [self.pick["default"]]

    def _where(self, path, filters):
        conds, params = [], []
        filters = dict(filters or {})
        if self.pick:
            pvs = self._pick_values(filters)
            filters.pop(self.pick["key"], None)
            conds.append(f"{self.pick['col']} = %s" if len(pvs) == 1 else f"{self.pick['col']} IN ({', '.join(['%s'] * len(pvs))})")
            params.extend(pvs)
        for p in path:
            _lab, col, _lc = self._col(str(p.get("level")))
            v = p.get("value")
            if v is None or v == "(blank)":
                conds.append(f"({col} IS NULL OR TO_VARCHAR({col}) = '')")
            else:
                conds.append(f"TO_VARCHAR({col}) = %s")
                params.append(str(v))
        for k, vals in filters.items():
            if not vals:
                continue
            _lab, col, _lc = self._col(str(k))
            vals = [str(x) for x in vals][:2000]
            real = [x for x in vals if x != "(blank)"]
            parts = []
            if real:
                parts.append(f"TO_VARCHAR({col}) IN ({', '.join(['%s'] * len(real))})")
                params.extend(real)
            if len(real) < len(vals):
                parts.append(f"({col} IS NULL OR TO_VARCHAR({col}) = '')")
            conds.append("(" + " OR ".join(parts) + ")")
        return conds, params

    def _cfg_cols(self, cat):
        """The admin's columns, a month column widened to its measure in every month of the table (see _MON_COL)."""
        cols = list(self.config()["cols"])
        want = {(m.group(1), m.group(2)) for m in (_MON_COL.match(c) for c in cols) if m}
        if want and cat:
            have = set(cols)
            for g in cat.get("groups") or []:
                for c in g["cols"]:
                    m = _MON_COL.match(c["id"])
                    if m and (m.group(1), m.group(2)) in want and c["id"] not in have:
                        cols.append(c["id"])
                        have.add(c["id"])
        return cols

    def _own_cols(self, cat, cols):
        """PRESET COLUMNS (12-Nov-2026, user: "copy the columns each report selects"): a preset may carry its own value
        columns (the DFS saved reports' picks). Only catalogue ids count; a month column widens to its measure in every
        month of the table, as the admin's do. Nothing valid -> the admin's columns."""
        by = (cat or {}).get("byId") or {}
        out, seen = [], set()
        for c in (cols or [])[:3000]:
            if isinstance(c, str) and c in by and c not in seen:
                out.append(c)
                seen.add(c)
        want = {(m.group(1), m.group(2)) for m in (_MON_COL.match(c) for c in out) if m}
        if want:
            for g in cat.get("groups") or []:
                for c in g["cols"]:
                    m = _MON_COL.match(c["id"])
                    if m and (m.group(1), m.group(2)) in want and c["id"] not in seen:
                        out.append(c["id"])
                        seen.add(c["id"])
        return out or self._cfg_cols(cat)

    def _measure_sql(self, cat, cols=None):
        """SELECT terms for the admin-set columns (the same set for everyone), or a preset's own (cols)."""
        sel, keys = [], []
        for cid in (self._own_cols(cat, cols) if cols else self._cfg_cols(cat)):
            c = cat["byId"].get(cid)
            if c:
                sel.append(f"{c['sql']} AS \"{cid}\"")
                keys.append(cid)
        have = {c["id"] for g in cat["groups"] for c in g["cols"]} | set(cat["cols"])
        for k, expr in self.tile_sql.items():
            if all(col in have for col in re.findall(r"SUM\((\w+)\)", expr)):
                sel.append(f"{expr} AS \"{k}\"")
                keys.append(k)
        return sel, keys

    @staticmethod
    def _rowify(term):
        """A column's group expression for ONE row: SUM(x) / MAX(x) / MIN(x) -> x, COUNT(x) -> 1 when x is there.
        The catalogue only builds expressions out of these, so on a single row each gives the row's own value."""
        t = re.sub(r"\bCOUNT\(DISTINCT (?:[^()]|\([^()]*\))*\)", "1", term)   # 16-Nov-2026: one nested ( ) allowed
        t = re.sub(r"\b(SUM|MAX|MIN|AVG)\(DISTINCT ", "(", t)   # 16-Nov-2026: the PO plan's distinct-key totals
        t = re.sub(r"\bCOUNT\((\w+)\)", r"IFF(\1 IS NULL, 0, 1)", t)
        # 27-Nov-2026: AVG too (T&A GRC ageing columns: TOTAL / SUB TOTAL = the average; one row = its own value)
        return re.sub(r"\b(SUM|MAX|MIN|AVG)\(", "(", t)

    def src_for(self, m, keys=None):
        """The FROM for a query showing `keys` (column ids) - the spec's source(ready[, keys]); with linked columns
        among the keys (23-Nov-2026), that FROM joined to their link tables (see _link_from)."""
        keys = list(keys or [])
        own = [k for k in keys if not str(k).startswith("K__")]
        base = self.source(m["ready"], own) if self._src_keys else self.source(m["ready"])
        lk = [k for k in keys if str(k).startswith("K__")]
        return self._link_from(m, base, lk) if lk and self.link_keys else base

    def _wsrc(self, m, keys, parts, where):
        """src_for + the WHERE, with _W (see weigh) partitioned by the weigh key + the query's GROUP BY expressions."""
        p = ", ".join([self.weigh[0]] + list(parts))
        return f"(SELECT *, 1::FLOAT / COUNT(*) OVER (PARTITION BY {p}) AS _W FROM {self.src_for(m, keys)}{where}) _wq"

    def _wsel(self, sel):
        return [self.weigh[1](t) for t in sel]

    def _first_sort(self, keys, fallback):
        return next((k for k in keys if self.sort_re.match(k)), keys[0] if keys else fallback)

    def detail_dims(self, cat):
        """[(column, label)] for the flat view - the spec's leading columns, then every other level the table has."""
        have, out = set(cat["cols"]), list(self.first_dims)
        for _k, (lab, col, lab_col) in self.levels.items():
            if self.detail_levels is not None and _k not in self.detail_levels:
                continue
            for c, lb in ((col, lab), (lab_col, lab + " name")):
                if c and c in have and c not in [x[0] for x in out]:
                    out.append((c, lb))
        return [d for d in out if d[0] in have]

    def _group_by(self, req, cat):
        """The Detail 'Group by' levels that exist in this table (a constant level such as Company is left out)."""
        out = []
        for k in (getattr(req, "group_by", None) or [])[:GBY_MAX]:
            if k in self.levels and self.levels[k][1] in cat["cols"] and k not in out:
                out.append(k)
        return out

    def _rows_sql(self, req, m):
        cat = m["cat"]
        dims = self.detail_dims(cat)
        sel, keys = self._measure_sql(cat, getattr(req, "cols", None))
        conds, params = self._where([], req.filters)
        where = (" WHERE " + " AND ".join(conds)) if conds else ""
        grain = [g for g in self.grain if g in cat["cols"]]
        gb = self._group_by(req, cat)
        if gb:
            # GROUP BY (the user's radio choice): one row per value of the chosen level(s) - their code and name are the
            # row's store / product columns; every value column and KPI is the group's own (the catalogue's group SQL)
            grain, dims = [], []
            for k in gb:
                lab, col, lab_col = self.levels[k]
                grain.append(col); dims.append((col, lab))
                if lab_col and lab_col in cat["cols"]:
                    dims.append((lab_col, lab + " name"))
                dims += [(c, lb) for c, lb in self.level_extras.get(k, []) if c in cat["cols"] and c not in [x[0] for x in dims]]
            dims = [d for d in self.lead_dims if d[0] in cat["cols"] and d[0] not in grain] + dims
            dsel = ", ".join(grain + [f"MAX({c}) AS {c}" for c, _l in dims if c not in grain])
            if self.weigh:
                inner = f"SELECT {dsel}, {', '.join(self._wsel(sel))} FROM {self._wsrc(m, keys, grain, where)} GROUP BY {', '.join(grain)}"
            else:
                inner = f"SELECT {dsel}, {', '.join(sel)} FROM {self.src_for(m, keys)}{where} GROUP BY {', '.join(grain)}"
        elif self.unique_grain:
            dsel = ", ".join(grain + [c for c, _l in dims if c not in grain])
            inner = f"SELECT {dsel}, {', '.join(self._rowify(t) for t in sel)} FROM {self.src_for(m, keys)}{where}"
        else:
            dsel = ", ".join(grain + [f"MAX({c}) AS {c}" for c, _l in dims if c not in grain])
            inner = f"SELECT {dsel}, {', '.join(sel)} FROM {self.src_for(m, keys)}{where} GROUP BY {', '.join(grain)}"
        calc = _calc_terms(getattr(req, "calcs", None), keys)
        if calc:
            inner = f"SELECT *, {', '.join(q + ' AS ' + chr(34) + cid + chr(34) for cid, q in calc)} FROM ({inner})"
            keys = keys + [cid for cid, _q in calc]
        hconds, hparams = _col_conds(req.col_filters, keys, [c for c, _l in dims])
        outer_where = (" WHERE " + " AND ".join(hconds)) if hconds else ""
        dim_cols = [c for c, _l in dims]
        sort = req.sort if req.sort in keys or req.sort in dim_cols else self._first_sort(keys, grain[0])
        skey = self.sort_as[sort].format(c=f'"{sort}"') if sort in self.sort_as else f'"{sort}"'
        order = f"{skey} {'DESC' if req.desc else 'ASC'} NULLS LAST, {', '.join(self.grain_order.get(g, g) for g in grain)}"
        return dims, keys, inner, outer_where, order, params + hparams

    def _ck(self, kind, m, *rest):
        # 23-Nov-2026: + the link tables' state - a linked column's answer changes when its link table gets a new day
        xs = [m["_xl_sig"]] if m.get("_xl_sig") else []
        return json.dumps([f"{self.key}-{kind}", m["ready"]["build_id"], *xs, *rest], sort_keys=True, default=str)

    # ── LINKED COLUMNS (23-Nov-2026) ──
    def link_catalog(self, m):
        """This explorer as a SOURCE: {"groups": [{group, cols: [{id, label, fmt, expr, aliases}]}], "terms": {alias:
        (kind, inner)}, "skipped": {id: sql}} - its catalogue columns split_aggregates can link (cached per catalogue)."""
        cat = (m or {}).get("cat")
        if not cat or not (m or {}).get("ready"):
            return None
        key = (m["ready"].get("build_id"), id(cat))
        if self._lk_cat["key"] == key:
            return self._lk_cat["val"]
        groups, terms, skipped = [], {}, {}
        for g in cat.get("groups") or []:
            cols = []
            for c in g["cols"]:
                r = split_aggregates(c.get("sql") or "")
                if not r:
                    skipped[c["id"]] = c.get("sql") or ""
                    continue
                expr, tl = r
                for a, kind, inner in tl:
                    terms.setdefault(a, (kind, inner))
                cols.append({"id": c["id"], "label": c["label"], "fmt": c.get("fmt"), "expr": expr,
                             "aliases": [a for a, _k, _i in tl]})
            if cols:
                groups.append({"group": g["group"], "cols": cols})
        val = {"groups": groups, "terms": terms, "skipped": skipped}
        self._lk_cat.update(key=key, val=val)
        return val

    def link_sources(self):
        """[(source explorer, canonical keys, link table)] this explorer (a TARGET) shows columns of."""
        return [(s, keys, tbl) for t, s, keys, tbl in _link_pairs() if t is self]

    def link_parents(self):
        """PARENT LINKS (23-Nov-2026): [(parent source, its canonical keys, its link table, this explorer's own link table
        at those keys - XN_ROWS = this explorer's rows per parent key)] - coarser sources shown on this explorer's rows."""
        return [(s, keys, tbl, xn) for t, s, keys, tbl, xn in _link_parents() if t is self]

    def _meta_linked(self, refresh=False):
        """meta_fn of a target: the spec's meta + one catalogue family per linked source family, + "links" and the
        freshness notices. Never fails the page: on any error the spec's own meta is served."""
        m = self._meta_raw(refresh)
        if not m or not m.get("cat") or not m.get("ready"):
            return m
        try:
            srcs = [(s, keys, tbl, None) for s, keys, tbl in self.link_sources()] + self.link_parents()
            if not srcs:
                return m
            state = _xlink_state(refresh)
            parts = []
            for s, keys, tbl, xn in srcs:
                sm = _src_meta(s, state.get(tbl), refresh)
                parts.append((s, keys, tbl, xn, sm, s.link_catalog(sm) if sm else None))
            sig = json.dumps([[tbl, ((sm or {}).get("ready") or {}).get("build_id"), id(lc), (state.get(tbl) or {}).get("sig")]
                              + ([(state.get(xn) or {}).get("sig")] if xn else [])
                              for s, keys, tbl, xn, sm, lc in parts], default=str)
            ak = (id(m), id(m["cat"]), sig)
            if not refresh and self._lk_aug["key"] == ak:
                return self._lk_aug["val"]
            cat = m["cat"]
            groups, by_id = list(cat["groups"]), dict(cat["byId"])
            tday = str(m["ready"].get("as_of") or "")[:10]
            dated = "DATE" in self.link_keys
            xl, links, notices = {}, [], list(m.get("notices") or [])
            for s, keys, tbl, xn, sm, lc in parts:
                st = state.get(tbl) or {}
                days = st.get("days") or {}
                day, served, ok_days = _link_day(st, tday, dated)
                parent = xn is not None
                nm = s.link_name if parent else _short(s.name)
                pref = f"LK_{s.key.upper()}_"
                xl[s.key] = {"tbl": tbl, "keys": keys, "day": day, "dated": dated, "pref": pref,
                             "have": set(st.get("cols") or ()), "any": bool(ok_days), "parent": parent}
                src_day = str(((sm or {}).get("ready") or {}).get("as_of") or "")[:10]
                status, why = "ok", ""
                if served != tday:
                    if not src_day or src_day < tday:
                        status, why = "waiting", f"{nm} has not been built for {_dlabel(tday)} yet"
                    elif (days.get(tday) or {}).get("status") == "FAILED":
                        status, why = "failed", "could not be prepared - tried again within the hour"
                    else:
                        status, why = "building", "being prepared"
                    notices.append(f"Linked {nm} columns are for {_dlabel(served)} ({why})." if served
                                   else f"Linked {nm} columns are blank for {_dlabel(tday)} ({why}).")
                link = {"src": s.key, "name": s.name, "table": tbl, "as_of": served, "status": status,
                        "src_as_of": src_day or None, "days": ok_days[-LINK_KEEP_DAYS:]}
                if parent:
                    # this explorer's rows per parent key (+ its share totals) come from its OWN link table at those keys
                    xst = state.get(xn) or {}
                    xday, xserved, xok = _link_day(xst, tday, dated)
                    xl[s.key]["xn"] = {"tbl": xn, "day": xday, "have": set(xst.get("cols") or ()), "any": bool(xok)}
                    if served and (xserved != tday or "XN_ROWS" not in xl[s.key]["xn"]["have"]):
                        notices.append(f"Linked {nm} figures over several {' x '.join(_KEY_WORD.get(k, k) for k in keys)}"
                                       f" (and the allocated family) are blank until {_short(self.name)}'s counts per"
                                       f" {' x '.join(_KEY_WORD.get(k, k) for k in keys)} are prepared for {_dlabel(tday)}.")
                    link.update(level="parent", name=nm, rows_table=xn)
                links.append(link)
                if not lc:
                    continue
                if parent:
                    fams = self._parent_cols(s, lc, pref, keys, by_id)
                    al = self._alloc_cols(s, lc, pref, keys, by_id)
                    if al:
                        fams.append((self.link_alloc.get("group") or "Allocated", al, "alloc"))
                else:
                    fams = []
                    for g in lc["groups"]:
                        cols = []
                        for c in g["cols"]:
                            cid = link_col_id(s.key, c["id"])
                            if cid in by_id:
                                continue
                            cols.append({"id": cid, "label": c["label"], "fmt": c["fmt"],
                                         "sql": _SA_ALIAS.sub(lambda mt, p=pref: p + mt.group(0), c["expr"]),
                                         "lk": (s.key, list(c["aliases"]), "fine")})
                        fams.append((g["group"], cols, None))
                for fam, cols, level in fams:
                    for col in cols:
                        by_id[col["id"]] = col
                    if not cols:
                        continue
                    if level:   # ⤓ = a coarser (parent) source's figure on these rows; ↗ = a finer source summed up
                        groups.append({"group": f"⤓ {nm} · {fam}", "cols": cols,
                                       "src": {"key": s.key, "name": nm, "level": level}})
                    else:
                        groups.append({"group": f"↗ {nm} · {fam}", "cols": cols, "src": {"key": s.key, "name": s.name}})
            m2 = dict(m)
            m2["cat"] = dict(cat, groups=groups, byId=by_id)
            m2["notices"], m2["links"], m2["_xl"] = notices, links, xl
            m2["_xl_sig"] = hashlib.sha1(sig.encode()).hexdigest()[:12]
            self._lk_aug.update(key=ak, val=m2)
            return m2
        except Exception as e:  # noqa: BLE001 - linked columns never take the explorer down
            print(f"{self.name}: linked columns left out ({str(e)[:200]})", flush=True)
            return m

    def _parent_cols(self, s, lc, pref, keys, by_id):
        """PARENT LINKS: [(family, cols, "parent")]. Every row of this explorer carries its parent key's parts (LK_<SRC>_XA_..)
        and XN = this explorer's rows under that key. A group within ONE parent key shows the key's own figure (each
        SUM(part) -> MAX(part): the same value on every row); a group over several keys counts each key once (SUM(part) ->
        SUM(part / XN)). Known limit: a group that takes only SOME rows of several keys (colour BLACK across all stores)
        gets each key in proportion to its rows there."""
        one = self._one_key(keys)
        part = re.compile(r"\bSUM\((" + re.escape(pref) + r"XA_[0-9A-F]{10})\)")
        whole = lambda mt: "MAX(" + mt.group(1) + ")"   # noqa: E731
        share = lambda mt: "SUM(" + mt.group(1) + " / NULLIF(" + pref + "XN, 0))"   # noqa: E731
        out = []
        for g in lc["groups"]:
            cols = []
            for c in g["cols"]:
                cid = link_col_id(s.key, c["id"])
                if cid in by_id:
                    continue
                e = _SA_ALIAS.sub(lambda mt: pref + mt.group(0), c["expr"])
                cols.append({"id": cid, "label": c["label"], "fmt": c["fmt"],
                             "sql": f"IFF({one}, {part.sub(whole, e)}, {part.sub(share, e)})",
                             "lk": (s.key, list(c["aliases"]), "parent")})
            out.append((g["group"], cols, "parent"))
        return out

    def _one_key(self, keys):
        """The group condition "these rows lie in ONE parent key" (+ one day on a dated target)."""
        grain = [self.link_keys[k] for k in keys] + ([self.link_keys["DATE"]] if "DATE" in self.link_keys else [])
        return f"COUNT(DISTINCT {', '.join(grain)}) = 1"

    def _alloc_cols(self, s, lc, pref, keys, by_id):
        """ALLOCATED family (link_alloc, 23-Nov-2026): a parent's additive column (one SUM) split over this explorer's rows,
        row value = the key's value x the row's share LK_<SRC>_W (see _link_from: shares add up to 1 over a key's rows),
        so every level is a plain SUM. "derived" formulas (group SQL over this explorer's columns) may use {<alloc id>} =
        the row's allocated value, {ONE} = the group lies in one parent key, {PAIR:<parent column id>} = that additive
        parent column with each key counted once (SUM(part / XN))."""
        a = self.link_alloc
        if not a or a.get("src") != s.key:
            return []
        src_cols = {c["id"]: c for g in lc["groups"] for c in g["cols"]}
        row, cols = {}, []
        for aid, label, pid in a.get("cols") or []:
            c = src_cols.get(pid) or {}
            mt = re.fullmatch(r"SUM\((XA_[0-9A-F]{10})\)", c.get("expr") or "")
            if not mt:
                continue   # not one plain SUM: not additive, cannot be split
            v = f"({pref}{mt.group(1)} * {pref}W)"
            row[aid] = (v, mt.group(1))
            cols.append({"id": link_col_id(s.key, aid), "label": label or c["label"], "fmt": c["fmt"], "sql": f"SUM({v})",
                         "lk": (s.key, [mt.group(1)], "alloc")})
        for c in src_cols.values():   # {PAIR:<id>}: an additive parent column, each key once
            mt = re.fullmatch(r"SUM\((XA_[0-9A-F]{10})\)", c.get("expr") or "")
            if mt:
                row["PAIR:" + c["id"]] = (f"SUM({pref}{mt.group(1)} / NULLIF({pref}XN, 0))", mt.group(1))
        row["ONE"] = (self._one_key(keys), None)
        for did, label, fmt, q in a.get("derived") or []:
            refs = re.findall(r"\{([\w:]+)\}", q)
            if not refs or any(r not in row for r in refs):
                continue
            cols.append({"id": link_col_id(s.key, did), "label": label, "fmt": fmt,
                         "sql": re.sub(r"\{([\w:]+)\}", lambda mt: row[mt.group(1)][0], q),
                         "lk": (s.key, list(dict.fromkeys(row[r][1] for r in refs if row[r][1])), "alloc")})
        return [c for c in cols if c["id"] not in by_id]

    def _link_from(self, m, base, lk_ids):
        """`base` (the spec's FROM) LEFT JOINed to the link table of each source the linked ids come from, carrying only
        the parts those columns use, as LK_<SRC>_<alias>. A target key with several rows (a split store x maj-cat) gets
        the values on ONE of them (link_rank), so a total counts them once. A part the link table does not have yet
        (never built / a newer source column) reads NULL instead of failing the query.
        A PARENT source's parts sit on every row of its key (no such guard), with LK_<SRC>_XN (this explorer's rows under
        the key, from this explorer's own link table at the parent's keys - no window over the rows) and, for allocated
        columns, LK_<SRC>_W (the row's share of the key: link_alloc's first share column whose key total > 0, else 1 / XN)."""
        by_id, xl = m["cat"]["byId"], m.get("_xl") or {}
        need = collections.OrderedDict()
        for k in lk_ids:
            c = by_id.get(k)
            if c and c.get("lk"):
                mode = c["lk"][2] if len(c["lk"]) > 2 else "fine"
                nd = need.setdefault(c["lk"][0], {"aliases": [], "xn": False, "w": False})
                nd["aliases"] += [a for a in c["lk"][1] if a not in nd["aliases"]]
                nd["xn"] = nd["xn"] or mode == "parent"
                nd["w"] = nd["w"] or mode == "alloc"
        if not need:
            return base
        kc = self.link_keys
        share = [c for c in ((self.link_alloc or {}).get("share") or []) if re.match(r"^[A-Z0-9_]+$", c)]
        joins, sel, guard = [], [], False
        for i, (sk, nd) in enumerate(need.items()):
            aliases = nd["aliases"]
            info = xl.get(sk)
            pref = info["pref"] if info else f"LK_{sk.upper()}_"
            usable = bool(info) and (info["any"] if info["dated"] else info["day"] is not None)
            got = [a for a in aliases if usable and a in info["have"]]
            sel += [f"l{i}.{a} AS {pref}{a}" if a in got else f"NULL::FLOAT AS {pref}{a}" for a in aliases]
            parent = bool(info) and info.get("parent")
            if nd["xn"] or nd["w"]:
                x = (info or {}).get("xn") or {}
                xn_ok = bool(got) and bool(x) and (x["any"] if info["dated"] else x["day"] is not None) and "XN_ROWS" in x["have"]
                w_ok = nd["w"] and xn_ok and all(f"XS_{c}" in x["have"] for c in share)
                sel.append(f"x{i}.XN_ROWS AS {pref}XN" if xn_ok else f"NULL::FLOAT AS {pref}XN")
                if nd["w"]:
                    w = " ".join(f"WHEN x{i}.XS_{c} > 0 THEN GREATEST(NVL(t.{c}, 0), 0) / x{i}.XS_{c}" for c in share)
                    sel.append(f"CASE {w} ELSE 1 / NULLIF(x{i}.XN_ROWS, 0) END AS {pref}W" if w_ok else f"NULL::FLOAT AS {pref}W")
                if xn_ok:
                    xon = [f"x{i}.XK_{k} = TRIM(TO_VARCHAR(t.{kc[k]}))" for k in info["keys"]]
                    if info["dated"]:
                        xon.append(f"x{i}.XL_AS_OF = t.{kc['DATE']}")
                        xw = ""
                    else:
                        xw = f" WHERE XL_AS_OF = '{x['day']}'::DATE"
                    xc = ", ".join([f"XK_{k}" for k in info["keys"]] + ["XL_AS_OF", "XN_ROWS"]
                                   + ([f"XS_{c}" for c in share] if w_ok else []))
                    joins.append(f" LEFT JOIN (SELECT {xc} FROM {x['tbl']}{xw}) x{i} ON {' AND '.join(xon)}")
            if not got:
                continue
            on = [f"l{i}.XK_{k} = TRIM(TO_VARCHAR(t.{kc[k]}))" for k in info["keys"]]
            if info["dated"]:
                on.append(f"l{i}.XL_AS_OF = t.{kc['DATE']}")
                lwhere = ""
            else:
                lwhere = f" WHERE XL_AS_OF = '{info['day']}'::DATE"
            if not self.link_unique and not parent:
                on.append("t.XL_RN = 1")
                guard = True
            lcols = ", ".join([f"XK_{k}" for k in info["keys"]] + ["XL_AS_OF"] + got)
            joins.append(f" LEFT JOIN (SELECT {lcols} FROM {info['tbl']}{lwhere}) l{i} ON {' AND '.join(on)}")
        t_from = base
        if guard:
            part = [f"TRIM(TO_VARCHAR({kc[k]}))" for k in self.link_grain] + ([kc["DATE"]] if "DATE" in kc else []) + self.link_part
            t_from = (f"(SELECT t0.*, ROW_NUMBER() OVER (PARTITION BY {', '.join(part)} ORDER BY {self.link_rank or '1'})"
                      f" AS XL_RN FROM {base} t0)")
        return f"(SELECT t.*, {', '.join(sel)} FROM {t_from} t{''.join(joins)})"

    # ── routes ──
    def _routes(self):
        r, ex = self.router, self

        @r.get("/meta")
        def meta(refresh: int = 0, ctx: Ctx = Depends(require(VIEW))):
            m = ex.meta_fn(bool(refresh))
            cat = m["cat"] or {"groups": [], "cols": []}
            strip = [dict({"group": g["group"], "cols": [{k: c[k] for k in ("id", "label", "fmt")} for c in g["cols"]]},
                          **({"src": g["src"]} if g.get("src") else {}))   # 23-Nov-2026: a linked family names its source
                     for g in cat["groups"]]
            return {"ready": m["ready"], "latest": m["latest"], "history": m["history"],
                    "levels": [{"key": k, "label": v[0], "col": v[1], "lc": v[2] if v[2] in cat["cols"] else None}
                               for k, v in ex.levels.items() if v[1] in cat["cols"] or v[1].startswith("'")],
                    "presets": ex.presets, "columns": strip, "source": ex.source_label, "config": dict(ex.config(bool(refresh)), cols=ex._cfg_cols(m["cat"])) if m["cat"] else ex.config(bool(refresh)),
                    "dims": [{"k": c, "l": lab} for c, lab in ex.detail_dims(cat)] if m["cat"] else [],
                    "grain": [g for g in ex.grain if g in cat["cols"]], "gby_max": GBY_MAX,
                    "pick": ex.pick, "notices": m.get("notices") or [], "links": m.get("links") or [], "nin": True,   # 26-Nov-2026: server knows "nin"
                    "can": {"export": ctx.can(EXPORT), "rebuild": bool(ex.rebuild_fn) and ctx.can(ADMIN),
                            "columns": ctx.can(ADMIN)}}

        @r.put("/config")
        def set_config(req: ConfigReq, ctx: Ctx = Depends(require(ADMIN))):
            """Set the columns everyone sees, what they are called and how the grid is laid out (mis.admin). A field left
            out keeps what is saved, so saving the layout does not touch the column set or the names, and the other way."""
            cur_cfg = ex.config(refresh=True)
            src_cols = req.cols if req.cols is not None else cur_cfg["cols"]
            cols = [c.strip()[:80] for c in src_cols if isinstance(c, str) and _ID.match(c.strip())][:500]
            if not cols:
                raise HTTPException(422, "Pick at least one column.")
            src_labels = req.labels if req.labels is not None else cur_cfg.get("labels") or {}
            labels = {str(k): "\n".join(" ".join(ln.split()) for ln in str(v).splitlines() if ln.strip())[:60] for k, v in src_labels.items()   # 16-Nov: Alt+Enter line breaks kept
                      if (str(k) in cols or re.match(r"^_d_[A-Z0-9_]{1,40}$", str(k)) or re.match(r"^M[12]__[A-Z0-9_]{1,70}$", str(k)) or _CALC_ID.match(str(k)))
                  and isinstance(v, str) and v.strip()}   # M1__ / M2__: the page's month columns
            layout = _clean_layout(req.layout if req.layout is not None else cur_cfg.get("layout"))
            formats = clean_formats(req.formats if req.formats is not None else cur_cfg.get("formats"))
            calcs = _clean_calcs(req.calcs if req.calcs is not None else cur_cfg.get("calcs"))
            conn = ex.connect(compute=False)
            try:
                cur = conn.cursor()
                cur.execute(f"CREATE TABLE IF NOT EXISTS {ex.cfg_table} (ID NUMBER, CONFIG VARIANT, UPDATED_BY VARCHAR,"
                            f" UPDATED_AT TIMESTAMP_NTZ)")
                cur.execute(f"MERGE INTO {ex.cfg_table} t USING (SELECT 1 AS ID, PARSE_JSON(%s) AS CONFIG, %s AS BY_) s"
                            f" ON t.ID = s.ID"
                            f" WHEN MATCHED THEN UPDATE SET CONFIG = s.CONFIG, UPDATED_BY = s.BY_, UPDATED_AT = {NOW_IST}"
                            f" WHEN NOT MATCHED THEN INSERT (ID, CONFIG, UPDATED_BY, UPDATED_AT)"
                            f" VALUES (s.ID, s.CONFIG, s.BY_, {NOW_IST})",
                            (json.dumps({"cols": cols, "labels": labels, "layout": layout, "formats": formats, "calcs": calcs}),
                             ctx.emp_code))
            finally:
                conn.close()
            return ex.config(refresh=True)

        # ── MY PRESETS (10-Nov-2026): each viewer's own saved reports + the one that opens at login ──
        def views_table():
            return f"{ex.cfg_table}_VIEWS"

        def read_views(emp):
            try:
                _n, rows = ex.read(f"SELECT TO_VARCHAR(VIEWS) FROM {VIEWS_TABLE} WHERE EXPLORER = %s AND EMP_CODE = %s",
                                   [ex.cfg_table, emp])
            except Exception:   # nobody has saved a preset yet: the table is made on the first save
                return [], None
            d = json.loads(rows[0][0]) if rows and rows[0][0] else {}
            return list(d.get("views") or []), d.get("default")

        # SHARED (10-Nov-2026, user: "presets show to every user"): every viewer sees everyone's presets; only the
        # owner changes or deletes theirs (anyone can copy one into their own). A viewer's default may be someone
        # else's preset: "@<emp code>:<name>".
        def shared_views(emp):
            rows = []
            for sql, args in ((f"SELECT EMP_CODE, TO_VARCHAR(VIEWS) FROM {VIEWS_TABLE} WHERE EXPLORER = %s AND EMP_CODE <> %s",
                               [ex.cfg_table, emp]),
                              (f"SELECT EMP_CODE, TO_VARCHAR(VIEWS) FROM {views_table()}", None)):   # V2Pulse's (read only)
                try:
                    rows += ex.read(sql, args)[1]
                except Exception:   # no presets saved there yet
                    pass
            out = []
            for e, raw in rows:
                d = json.loads(raw) if raw else {}
                for v in d.get("views") or []:
                    out.append({"name": v.get("name"), "state": v.get("state") or {}, "saved_at": v.get("saved_at") or "",
                                "owner": e, "owner_name": d.get("owner_name") or e})
            return sorted(out, key=lambda x: (str(x["owner_name"]).lower(), str(x["name"]).lower()))

        @r.get("/my-views")
        def my_views(ctx: Ctx = Depends(require(VIEW))):
            views, dflt = read_views(ctx.emp_code)
            return {"views": views, "default": dflt, "shared": shared_views(ctx.emp_code), "login": _login_tag(ctx)}

        @r.put("/my-views")
        def set_my_views(req: ViewsReq, ctx: Ctx = Depends(require(VIEW))):
            views = []
            for v in req.views:
                name = " ".join(str((v or {}).get("name") or "").split())[:60]
                state = v.get("state") if isinstance(v.get("state"), dict) else None
                if not name or state is None or any(x["name"] == name for x in views):
                    continue
                views.append({"name": name, "state": state, "saved_at": str(v.get("saved_at") or "")[:30]})
            if len(views) > MAX_VIEWS:
                raise HTTPException(422, f"Up to {MAX_VIEWS} presets - delete one first.")
            shared = shared_views(ctx.emp_code)
            dflt = req.default if (any(x["name"] == req.default for x in views)
                                   or any(f"@{x['owner']}:{x['name']}" == req.default for x in shared)) else None
            blob = json.dumps({"views": views, "default": dflt, "owner_name": getattr(ctx, "display_name", None) or ctx.emp_code})
            if len(blob) > 4_000_000:
                raise HTTPException(422, "The presets are too big to save - delete some.")
            conn = ex.connect(compute=False)
            try:
                cur = conn.cursor()
                cur.execute(f"MERGE INTO {VIEWS_TABLE} t USING (SELECT %s AS EXPLORER, %s AS EMP_CODE, %s AS VIEWS) s"
                            f" ON t.EXPLORER = s.EXPLORER AND t.EMP_CODE = s.EMP_CODE"
                            f" WHEN MATCHED THEN UPDATE SET VIEWS = s.VIEWS, UPDATED_AT = {NOW_IST}"
                            f" WHEN NOT MATCHED THEN INSERT (EXPLORER, EMP_CODE, VIEWS, UPDATED_AT)"
                            f" VALUES (s.EXPLORER, s.EMP_CODE, s.VIEWS, {NOW_IST})",
                            (ex.cfg_table, ctx.emp_code, blob))
            finally:
                conn.close()
            return {"views": views, "default": dflt, "shared": shared, "login": _login_tag(ctx)}

        @r.post("/nodes")
        def nodes(req: NodesReq, ctx: Ctx = Depends(require(VIEW))):
            """The children of one node at `level`, plus the node's own total (GROUPING SETS: one query)."""
            m = ex._ready()
            _lab, col, lab_col = ex._col(req.level)
            conds, params = ex._where(req.path, req.filters)
            sel, keys = ex._measure_sql(m["cat"], req.cols)
            calc = _calc_terms(req.calcs, keys)
            keys = keys + [cid for cid, _q in calc]
            limit = max(1, min(int(req.limit or 200), 1000))
            offset = max(0, int(req.offset or 0))
            where = (" WHERE " + " AND ".join(conds)) if conds else ""
            kexpr = f"NVL(NULLIF(TO_VARCHAR({col}), ''), '(blank)')"
            lexpr = f"ANY_VALUE({lab_col})" if lab_col else "NULL"
            sort = req.sort if req.sort in keys or req.sort == "label" else ex._first_sort(keys, "label")
            hconds, hparams = _col_conds(req.col_filters, keys)
            having = f" WHERE G = 1 OR ({' AND '.join(hconds)})" if hconds else ""
            params = params + hparams
            order = (f"K {'DESC' if req.desc else 'ASC'}" if sort == "label"
                     else f"\"{sort}\" {'DESC' if req.desc else 'ASC'} NULLS LAST, K")
            csel = "".join(f', {q} AS "{cid}"' for cid, q in calc)
            lead = [c for c, _l in ex.lead_dims if c in m["cat"]["cols"]]   # opt-in: one value per child row
            lsel = "".join(f', ANY_VALUE({c}) AS "LD_{c}"' for c in lead)
            sql = (f"WITH g0 AS (SELECT GROUPING({kexpr}) AS G, {kexpr} AS K, {lexpr} AS L, COUNT(*) AS N_ROWS{lsel}, {', '.join(sel)}"
                   f" FROM {ex.src_for(m, keys)}{where} GROUP BY GROUPING SETS (({kexpr}), ())),"
                   f" g AS (SELECT *{csel} FROM g0)"
                   f" SELECT * FROM g{having} ORDER BY G DESC, {order} LIMIT {limit + 2} OFFSET {offset if offset == 0 else offset + 1}")
            ck = ex._ck("n", m, keys, req.model_dump())

            def run():
                t0 = time.time()
                names, rows = ex.read(sql, params)
                recs = [dict(zip(names, x)) for x in rows]
                total = next((x for x in recs if x["G"] == 1), None)
                kids = [x for x in recs if x["G"] == 0]
                more = len(kids) > limit
                kids = kids[:limit]

                def pack(x):
                    out = {"value": x["K"], "label": x["L"], "values": {k: _num(x.get(k)) for k in keys + ["N_ROWS"]}}
                    if lead:
                        out["lead"] = {c: x.get("LD_" + c) for c in lead}
                    return out
                return {"level": req.level, "total": pack(total)["values"] if total else None, "rows": [pack(x) for x in kids],
                        "more": more, "offset": offset, "ms": int((time.time() - t0) * 1000)}
            out = dict(_cached(ck, run))
            out["asOf"] = m["ready"]["as_of"]
            return out

        def _rollup_data(req):
            """Grand total + every row of every level of the path in one call (one query per level, side by side). Rows come back flat
            with their depth (1 = first level) and their keys down to that depth; the page builds the tree."""
            m = ex._ready()
            levels = [k for k in (req.levels or []) if k in ex.levels and ex.levels[k][1] in m["cat"]["cols"]][:6]
            if not levels:
                raise HTTPException(422, "No level to roll up.")
            conds, params = ex._where([], req.filters)
            sel, keys = ex._measure_sql(m["cat"], req.cols)
            calc = _calc_terms(req.calcs, keys)
            keys = keys + [cid for cid, _q in calc]
            where = (" WHERE " + " AND ".join(conds)) if conds else ""
            kx = [f"NVL(NULLIF(TO_VARCHAR({ex.levels[k][1]}), ''), '(blank)')" for k in levels]
            lx = [f"ANY_VALUE({ex.levels[k][2]})" if ex.levels[k][2] else "NULL" for k in levels]
            lead = [c for c, _l in ex.lead_dims if c in m["cat"]["cols"]]
            n = len(levels)
            hconds, hparams = _col_conds(req.col_filters, keys)
            src = ex.src_for(m, keys)
            csel = "".join(f', {q} AS "{cid}"' for cid, q in calc)
            # one plain GROUP BY per level + one for the grand total, run side by side (13-Nov-2026: GROUPING SETS
            # doubled Snowflake's compile time - ~11 s vs ~5 s for the T&A columns - and compile is most of the wait)
            wq = (lambda d: ex._wsrc(m, keys, kx[:d], where)) if ex.weigh else (lambda d: src + where)   # noqa: E731
            wsel = ", ".join(ex._wsel(sel) if ex.weigh else sel)
            sqls = [(0, f"WITH g AS (SELECT 0 AS D, COUNT(*) AS N_ROWS, {wsel} FROM {wq(0)})"
                        f" SELECT *{csel} FROM g", params)]
            for d in range(1, n + 1):
                ksel = ", ".join(f"{kx[i]} AS K{i}" for i in range(d))
                lsel = "".join(f', ANY_VALUE({c}) AS "LD_{c}"' for c in lead)
                having = f" WHERE {' AND '.join(hconds)}" if hconds else ""
                sqls.append((d, f"WITH g0 AS (SELECT {d} AS D, {ksel}, {lx[d - 1]} AS L{d - 1}, COUNT(*) AS N_ROWS{lsel},"
                                f" {wsel} FROM {wq(d)} GROUP BY {', '.join(kx[:d])}),"
                                f" g AS (SELECT *{csel} FROM g0) SELECT * FROM g{having} LIMIT 20001", params + hparams))
            # 19-Nov-2026: keyed by the SQL itself - two requests that come out as the same queries (an empty slicer
            # left after removing a filter, another viewer) share one answer instead of compiling again (~5-8 s)
            ck = ex._ck("rq", m, [q for _d, q, _p in sqls], [list(pp) for _d, _q, pp in sqls])

            def run():
                from concurrent.futures import ThreadPoolExecutor
                t0 = time.time()
                with ThreadPoolExecutor(max_workers=len(sqls)) as tp:
                    got = list(tp.map(lambda x: (x[0], ex.read(x[1], x[2])), sqls))
                total, out, more = None, [], False
                for d, (names, rows) in got:
                    more = more or len(rows) > 20000
                    for x in rows[:20000]:
                        x = dict(zip(names, x))
                        vals = {k: _num(x.get(k)) for k in keys + ["N_ROWS"]}
                        if d == 0:
                            total = vals
                            continue
                        row = {"depth": d, "keys": [x[f"K{i}"] for i in range(d)], "label": x.get(f"L{d - 1}"), "values": vals}
                        if lead:
                            row["lead"] = {c: x.get("LD_" + c) for c in lead}
                        out.append(row)
                out.sort(key=lambda r: r["depth"])
                sids = _calc_sum_ids(req.calcs, calc)
                if sids and not more:
                    acc = {}
                    for r0 in out:
                        if r0["depth"] != n:
                            continue
                        for d in range(0, n):
                            a = acc.setdefault((d, tuple(r0["keys"][:d])), {})
                            for cid in sids:
                                v = r0["values"].get(cid)
                                if v is not None:
                                    a[cid] = (a.get(cid) or 0) + v
                    for r0 in out:
                        if r0["depth"] < n:
                            a = acc.get((r0["depth"], tuple(r0["keys"])), {})
                            for cid in sids:
                                r0["values"][cid] = a.get(cid)
                    if total is not None:
                        a = acc.get((0, ()), {})
                        for cid in sids:
                            total[cid] = a.get(cid)
                return {"levels": levels, "total": total, "rows": out, "more": more, "ms": int((time.time() - t0) * 1000)}
            res = dict(_cached(ck, run))
            res["asOf"] = m["ready"]["as_of"]
            return res
        ex.rollup_data = _rollup_data   # also for an explorer's own warm-up (T&A, 19-Nov-2026)

        @r.post("/rollup")
        def rollup(req: RollupReq, ctx: Ctx = Depends(require(VIEW))):
            if not ex.rollup:
                raise HTTPException(404, "Not available for this explorer.")
            return _rollup_data(req)

        @r.post("/rows")
        def rows(req: RowsReq, ctx: Ctx = Depends(require(VIEW))):
            """One page of the flat rows, with the admin's columns, slicers, column filters and sort."""
            m = ex._ready()
            dims, keys, inner, ow, order, params = ex._rows_sql(req, m)
            flat = ex.unique_grain and not ex._group_by(req, m["cat"])   # one row per table row: no GROUP BY to pay for
            limit = max(1, min(int(req.limit or 200), 1000))
            page = max(1, int(req.page or 1))
            # the masthead tiles: totals over every matching row, not just this page
            tot = "".join(f', SUM("{k}") OVER () AS "_{k}"' for k in ex.tile_sql if k in keys)
            sql = (f"SELECT *, COUNT(*) OVER () AS _N{tot} FROM ({inner}){ow} ORDER BY {order}"
                   f" LIMIT {limit} OFFSET {(page - 1) * limit}")
            ck = ex._ck("r", m, keys, req.model_dump())

            if flat:
                # one row per grain: the page is a plain top-N sort, the count and tiles one small aggregate
                sql = f"SELECT * FROM ({inner}){ow} ORDER BY {order} LIMIT {limit} OFFSET {(page - 1) * limit}"
                tsum = "".join(f', SUM("{k}") AS "_{k}"' for k in ex.tile_sql if k in keys)
                csql = f"SELECT COUNT(*) AS _N{tsum} FROM ({inner}){ow}"

            def run():
                t0 = time.time()
                names, rs = ex.read(sql, params)
                recs = [dict(zip(names, x)) for x in rs]
                if flat:
                    cn, cr = ex.read(csql, params)
                    agg = dict(zip(cn, cr[0])) if cr else {}
                    total = int(agg.get("_N") or 0)
                    for x in recs:
                        x.update({k: v for k, v in agg.items() if k != "_N"})
                else:
                    total = int(recs[0]["_N"]) if recs else 0
                if not recs and page > 1 and not flat:
                    _n, cnt = ex.read(f"SELECT COUNT(*) FROM ({inner}){ow}", params)
                    total = int(cnt[0][0])
                return {"dims": [{"k": c, "l": lab} for c, lab in dims], "total": total, "page": page, "limit": limit,
                        "rows": [{"d": {c: x.get(c) for c, _l in dims}, "v": {k: _num(x.get(k)) for k in keys}} for x in recs],
                        "tiles": {k: _num(recs[0].get("_" + k)) for k in ex.tile_sql if k in keys} if recs else None,
                        "ms": int((time.time() - t0) * 1000)}
            out = dict(_cached(ck, run))
            out["asOf"] = m["ready"]["as_of"]
            return out

        @r.post("/totals")
        def totals(req: RowsReq, ctx: Ctx = Depends(require(VIEW))):
            """17-Nov-2026 (user: "in the top row show total and sub total"): the Detail grid's TOTAL (every row of the
            report - the pick only) and SUB TOTAL (the rows the slicers and column filters leave). Each column is its own
            SQL over the source rows, so a ratio (GR%, ACH%, fill %) is the group's ratio, not a sum of the rows' ratios."""
            m = ex._ready()
            cat = m["cat"]
            sel, keys = ex._measure_sql(cat, req.cols)
            calc = _calc_terms(req.calcs, keys)
            src = ex.src_for(m, keys)

            def agg(conds):
                w = (" WHERE " + " AND ".join(conds)) if conds else ""
                q = (f"SELECT {', '.join(ex._wsel(sel))} FROM {ex._wsrc(m, keys, [], w)}" if ex.weigh
                     else f"SELECT {', '.join(sel)} FROM {src}" + w)
                if calc:
                    q = f"SELECT *, {', '.join(c + ' AS ' + chr(34) + cid + chr(34) for cid, c in calc)} FROM ({q})"
                return q

            # 24-Nov-2026: TOTAL keeps the TIME selection (day / week / month / quarter / year). The snapshot reports (Display /
            # Sales Gap, DC Maj-cat / Generic) keep ~10 built days; a TOTAL over "every row" added every kept day, so with two
            # days built it was twice the SUB TOTAL. TOTAL = the whole report for the chosen time; SUB TOTAL = what the other
            # slicers and column filters leave.
            g_filt = {k: v for k, v in (req.filters or {}).items() if k in _TIME_KEYS and v}
            g_conds, g_params = ex._where([], g_filt)
            s_conds, s_params = ex._where([], dict(req.filters or {}))
            _dims, _k, inner, ow, _order, rparams = ex._rows_sql(req, m)
            if ow:   # column filters: the rows the grid shows, by their grain (or the Group by levels)
                gb = ex._group_by(req, cat)
                gcols = [ex.levels[k][1] for k in gb] if gb else [g for g in ex.grain if g in cat["cols"]]
                tup = ", ".join(gcols)
                s_conds = s_conds + [f"({tup}) IN (SELECT {tup} FROM ({inner}){ow})"]
                s_params = s_params + list(rparams)
            same = not ow and not any(v for k, v in (req.filters or {}).items() if k not in g_filt)
            ck = ex._ck("t", m, keys, req.model_dump())
            sids = _calc_sum_ids(req.calcs, calc)
            sumsel = ", ".join(f'SUM("{cid}") AS "{cid}"' for cid in sids)
            if sids:   # the sum of the grid's rows (every row / the rows the filters leave)
                _d, _k, g_inner, _gow, _o, g_rp = ex._rows_sql(req.model_copy(update={"filters": g_filt, "col_filters": []}), m)
                g_sum = (f"SELECT {sumsel} FROM ({g_inner})", list(g_rp))
                s_sum = (f"SELECT {sumsel} FROM ({inner}){ow}", list(rparams))

            def sums(q):
                nn, rr = ex.read(q[0], q[1])
                return {k: _num(v) for k, v in zip(nn, rr[0])} if rr else {}

            def run():
                t0 = time.time()
                n1, r1 = ex.read(agg(g_conds), g_params)
                grand = {k: _num(v) for k, v in zip(n1, r1[0])} if r1 else {}
                if sids:
                    grand.update(sums(g_sum))
                if same:
                    sub = grand
                else:
                    n2, r2 = ex.read(agg(s_conds), s_params)
                    sub = {k: _num(v) for k, v in zip(n2, r2[0])} if r2 else {}
                    if sids:
                        sub.update(sums(s_sum))
                return {"grand": grand, "sub": sub, "filtered": not same, "ms": int((time.time() - t0) * 1000)}
            return dict(_cached(ck, run))
        ex.rows_data, ex.totals_data = rows, totals   # also for an explorer's own warm-up (T&A GRC, 19-Nov-2026)

        @r.post("/col-values")
        def col_values(req: ColValuesReq, ctx: Ctx = Depends(require(VIEW))):
            """Excel-style filter list: the distinct values of one column over the rows the other filters leave, with
            how many rows have each (up to 1,000; a search narrows it)."""
            m = ex._ready()
            rr = RowsReq(filters=req.filters, col_filters=[f for f in req.col_filters if f.get("col") != req.col], group_by=req.group_by,
                         cols=req.cols, calcs=req.calcs)
            dims, keys, inner, ow, _order, params = ex._rows_sql(rr, m)
            dim_cols = [c for c, _l in dims]
            if req.col in dim_cols:
                expr, text = f'NULLIF(TRIM(TO_VARCHAR("{req.col}")), \'\')', True
            elif req.col in keys:
                expr, text = f'ROUND("{req.col}", 4)', False
            else:
                raise HTTPException(422, f"Unknown column '{req.col}'.")
            where = ow
            if req.q and req.q.strip():
                where += (" AND " if where else " WHERE ") + f"TO_VARCHAR({expr}) ILIKE %s"
                params = params + [f"%{req.q.strip()[:100]}%"]
            vord = ex.sort_as[req.col].format(c="V") if req.col in ex.sort_as else "1"   # 3-Dec-2026: month labels in month order
            sql = f"SELECT {expr} AS V, COUNT(*) AS N FROM ({inner}){where} GROUP BY 1 ORDER BY {vord} NULLS FIRST LIMIT 5001"   # 16-Nov-2026: 1,000 cut maj-cat lists short
            ck = ex._ck("cv", m, keys, req.model_dump())
            rows_ = _cached(ck, lambda: ex.read(sql, params)[1])
            more = len(rows_) > 5000
            return {"text": text, "more": more,
                    "values": [{"v": (x[0] if text else _num(x[0])), "n": int(x[1])} for x in rows_[:5000]]}

        @r.post("/rows-export")
        def rows_export(req: RowsExportReq, ctx: Ctx = Depends(require(EXPORT))):
            """Every row of the Detail view (not just the page) as an Excel sheet, in the order and names on screen."""
            import xlsxwriter
            m = ex._ready()
            dims, keys, inner, ow, order, params = ex._rows_sql(req, m)
            cols = [c for c in req.columns if c.get("key") in keys] or [{"key": k, "label": k, "fmt": "dec"} for k in keys
                                                                       if not k.startswith("T_")]
            dl = dict(dims)
            if req.dims:
                dims = [(d["key"], d.get("label") or dl[d["key"]]) for d in req.dims if d.get("key") in dl] or dims
            conn = ex.connect(compute=True)
            try:
                cur = conn.cursor()
                cur.execute(f"SELECT COUNT(*) FROM ({inner}){ow}", params)
                n = cur.fetchone()[0]
                if n > 1_000_000:
                    raise HTTPException(422, f"{n:,} rows - add a slicer or a column filter first (Excel holds about 10 lakh).")
                cur.execute(f"SELECT * FROM ({inner}){ow} ORDER BY {order}", params)
                names = [d[0] for d in cur.description]
                buf = io.BytesIO()
                wb = xlsxwriter.Workbook(buf, {"in_memory": True, "constant_memory": True})
                ws = wb.add_worksheet(f"{ex.file_stem.replace('_', '-')} detail"[:31])
                xo = req.xl or {}
                _hex = re.compile(r"^#[0-9A-Fa-f]{6}$")
                hdr_p = {"bold": False, "font_name": "Calibri", "font_size": 8, "bg_color": "#DBEEF4", "font_color": "#000000", "border": 1, "align": "center", "valign": "vcenter", "text_wrap": True}   # the MR-ST-ART template's headings
                if _hex.match(str(xo.get("blockFill") or "")):
                    hdr_p["bg_color"] = xo["blockFill"]
                hdr = wb.add_format(hdr_p)
                idx = {nm: i for i, nm in enumerate(names)}
                # the columns in the page's order; without a sequence from the page: store / product first, then values
                seq = [c for c in (req.seq or []) if (c.get("kind") == "d" and c.get("key") in dl)
                       or (c.get("kind") == "m" and c.get("key") in keys) or (c.get("kind") == "b" and _CALC_ID.match(str(c.get("key") or "")))]
                if not seq:
                    seq = ([{"key": c, "kind": "d", "label": lab, "group": ""} for c, lab in dims]
                           + [{**c, "kind": "m", "group": ""} for c in cols])
                # THE ADMIN'S FORMATTING (config.formats): number format, font / fill / alignment and conditional rules per
                # column, written as real Excel formatting. Format ids: a value column's id, "_d_<column>" for store /
                # product columns. A column without f (an older page) is read from its fmt (pct / dec / int).
                old_f = {"pct": "p", "int": "q", "dec": "x"}
                fid = [("_d_" + c["key"]) if c["kind"] == "d" else c["key"] for c in seq]
                kinds = {fid[j]: ("t" if c["kind"] == "d" else c.get("f") or old_f.get(c.get("fmt") or "dec", "x"))
                         for j, c in enumerate(seq)}
                xl = ColumnXL(wb, clean_formats(req.formats) if req.formats is not None else ex.config().get("formats"), kinds, req.unit, hdr_p)
                # 27-Nov-2026 (xl.excel, T&A GRC: "the download in the MIS Excel's own format"): every cell Calibri 8, rows
                # 11.25 high; numbers as the Excel keeps them - pieces and rupees, General (no unit, no " (L)" on the
                # heading); only TOTAL / SUB TOTAL are in 000 / lakh (xl.totDiv)
                if xo.get("excel"):
                    _f0 = xl._fmt
                    # + a thin border on every cell, as the grid on screen (Excel's "All Borders")
                    xl._fmt = lambda props, _f0=_f0: _f0(dict({"font_name": "Calibri", "font_size": 8, "border": 1}, **props))
                    xl.factor = lambda k, _x=xl: 100.0 if _x.kinds.get(k) == "p" else 1.0
                    _nf0 = xl.num_format
                    xl.num_format = lambda k, _x=xl, _nf0=_nf0: ("General" if _x.kinds.get(k) in ("v", "q", "x", "d") and not (_x.f(k).get("num") or {}).get("dec") else _nf0(k))
                    xl.label = lambda k, label: label
                    ws.set_default_row(11.25)
                cfmt = [xl.cell_format(fid[j]) or (xl._fmt({}) if xo.get("excel") else None) for j in range(len(seq))]
                # a row's own key (as the page builds it) for the admin's cell / row formats
                grain_i = [idx[g] for g in ex.grain if g in idx]
                rk_pre = "D:" + (str(ex._pick_value(req.filters)) + "|" if ex.pick else "")
                cells_on = xl.has_cells() and len(grain_i) > 0
                hfmt = [xl.head_format(fid[j]) for j in range(len(seq))]
                lab = [xl.label(fid[j], c.get("label") or c["key"]) for j, c in enumerate(seq)]
                # OUTLINE + WIDTHS first (constant-memory mode writes <cols> before any row): the page sends each
                # column's width (px), outline level and whether this viewer had its group folded
                for j, c in enumerate(seq):
                    w, lvl = c.get("w"), 1 if c.get("level") else 0
                    # the column right after a folded group carries Excel's "collapsed" mark, so its button shows [+]
                    after_fold = not lvl and j > 0 and seq[j - 1].get("level") and seq[j - 1].get("hidden")
                    if w or lvl or after_fold:
                        ws.set_column(j, j, round(float(w) / 7, 1) if w else None, None,
                                      {"level": lvl, "hidden": bool(lvl and c.get("hidden"))} if lvl else ({"collapsed": True} if after_fold else None))
                ws.outline_settings(True, False, True, False)   # +/- above the column AFTER a group, as the template
                # HEADINGS: up to two tiers ("BLOCK / SUB-BLOCK"), each merged over its columns; the column names below.
                # Row by row, because the sheet is written in constant-memory mode.
                tiers = [[t.strip() for t in str(c.get("group") or "").split(" / ") if t.strip()][:2] for c in seq]
                depth = max((len(t) for t in tiers), default=0)
                # xl.title (27-Nov-2026): the MIS Excel's first row - "T&A-GRC-PENDING-REPORT-<date>", bold 11, merged
                top = 0
                if xo.get("title"):
                    tf = wb.add_format({"bold": True, "font_name": "Calibri", "font_size": 11, "align": "center", "valign": "vcenter"})
                    ws.set_row(0, 15)
                    span = max(0, min(len(seq), 12) - 1)
                    if span:
                        ws.merge_range(0, 0, 0, span, str(xo["title"])[:200], tf)
                    else:
                        ws.write(0, 0, str(xo["title"])[:200], tf)
                    top = 1
                for r in range(depth):
                    r0 = r + top
                    j = 0
                    while j < len(seq):
                        key = " / ".join(tiers[j][:r + 1]) if len(tiers[j]) > r else ""
                        k = j
                        while k + 1 < len(seq) and (" / ".join(tiers[k + 1][:r + 1]) if len(tiers[k + 1]) > r else "") == key:
                            k += 1
                        if key and k > j:
                            ws.merge_range(r0, j, r0, k, tiers[j][r], hdr)
                        else:
                            for x in range(j, k + 1):
                                ws.write(r0, x, tiers[x][r] if len(tiers[x]) > r else "", hdr)
                        j = k + 1
                if xo.get("rowH"):   # headings with their own line breaks (2 words a line): tall enough for every line
                    ws.set_row(depth + top, 11 * max((str(x).count("\n") + 1 for x in lab), default=1) + 4)
                for j, c in enumerate(seq):
                    ws.write(depth + top, j, lab[j], hfmt[j])
                two = depth > 0
                first = rr = depth + top + 1
                # 27-Nov-2026 (xl opt-in, T&A GRC): quantity columns in the page's unit (000) and the screen's 2 decimals;
                # dates as real Excel dates DD-MM-YYYY
                from datetime import date as _date
                _dre = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
                qdiv = {}
                for j, c in enumerate(seq):
                    try:
                        d_ = float(c.get("div") or 1)
                    except (TypeError, ValueError):
                        d_ = 1
                    if c["kind"] == "m" and d_ > 1:
                        qdiv[j] = d_
                        p_ = _xl_style(xl.f(fid[j]).get("cell") or {}, {"font_name": "Calibri", "font_size": 8})
                        p_["num_format"] = "#,##0.00"
                        cfmt[j] = wb.add_format(p_)
                dfmt = {}

                def _dfmt(j):
                    if j not in dfmt:
                        p_ = _xl_style(xl.f(fid[j]).get("cell") or {})
                        p_["num_format"] = "dd-mm-yyyy"
                        dfmt[j] = xl._fmt(p_)   # (xl.excel: Calibri 8 too)
                    return dfmt[j]
                # TOTAL / SUB TOTAL rows as on screen: TOTAL = every row, SUB TOTAL = SUBTOTAL() so it follows Excel's own
                # filter; each column's function is its own (SUM / AVERAGE / MAX / MIN as the grid works it out)
                if xo.get("totals") and n:
                    _fn = {"SUM": ("SUM", 109), "AVG": ("AVERAGE", 101), "MAX": ("MAX", 104), "MIN": ("MIN", 105), "COUNT": ("SUM", 109)}
                    no_tot, dec1 = set(xo.get("noTot") or []), set(xo.get("dec1") or [])
                    tfill = xo.get("totFill") if _hex.match(str(xo.get("totFill") or "")) else "#FCE4D6"
                    tbase = {"bold": not xo.get("excel"), "font_name": "Calibri", "font_size": 8, "bg_color": tfill, "border": 1, "bottom": 1}
                    tdiv = {str(k_): float(v_) for k_, v_ in (xo.get("totDiv") or {}).items() if isinstance(v_, (int, float)) and v_ > 0}
                    t_txt = wb.add_format(dict(tbase, font_color="#000000"))
                    t_fmt = {}
                    lo_ = first + (3 if xo.get("filterRow") else 2)
                    hi_ = lo_ + n - 1
                    from xlsxwriter.utility import xl_rowcol_to_cell
                    for ti, tl in enumerate(("TOTAL", "SUB TOTAL")):
                        named = False
                        for j, c in enumerate(seq):
                            k = c["key"]
                            if c["kind"] != "m" or k in no_tot:
                                ws.write(first + ti, j, "" if named or c["kind"] != "d" else tl, t_txt)
                                if c["kind"] == "d":
                                    named = True
                                continue
                            sql = str((m["cat"]["byId"].get(k) or {}).get("sql") or "")
                            mm = re.match(r"\s*(SUM|AVG|MAX|MIN|COUNT)\(", sql)
                            fx, code = _fn.get(mm.group(1) if mm else "SUM", ("SUM", 109))
                            rng = xl_rowcol_to_cell(lo_, j) + ":" + xl_rowcol_to_cell(hi_, j)
                            dv_ = ("/%g" % tdiv[k]) if k in tdiv else ""   # the MIS Excel: qty total /1000, value /100000
                            nf = "0.00" if dv_ else "#,##0.0" if k in dec1 else (xl.num_format(fid[j]) or "#,##0.00")
                            if nf == "General":
                                nf = "#,##0"
                            if nf not in t_fmt:
                                t_fmt[nf] = wb.add_format(dict(tbase, num_format=nf))
                            ws.write_formula(first + ti, j, (f"={fx}({rng})" if ti == 0 else f"=SUBTOTAL({code},{rng})") + dv_, t_fmt[nf])
                    first += 2
                    rr = first
                if xo.get("filterRow"):   # Excel's AutoFilter arrows on their own row under SUB TOTAL, as on screen
                    f_fmt = wb.add_format({"font_name": "Calibri", "font_size": 8, "border": 1, "bottom": 2})
                    for j in range(len(seq)):
                        ws.write_blank(first, j, None, f_fmt)
                    ws.autofilter(first, 0, first + max(n, 1), len(seq) - 1)
                    first += 1
                    rr = first
                while True:
                    chunk = cur.fetchmany(20000)
                    if not chunk:
                        break
                    for row in chunk:
                        rk = (rk_pre + "|".join("" if row[i] is None else str(row[i]) for i in grain_i)) if cells_on else None
                        for j, c in enumerate(seq):
                            if c["kind"] == "b":
                                if xo.get("excel"):
                                    ws.write_blank(rr, j, None, cfmt[j])
                                continue   # a blank column: its heading only
                            v = row[idx[c["key"]]]
                            ex_st = xl.row_style(rk, fid[j]) if rk else None
                            cf_j = xl.cell_format(fid[j], extra=ex_st) if ex_st else cfmt[j]
                            if c["kind"] == "d":
                                if v is not None and xo.get("dates") and not ex_st:
                                    dv = v if isinstance(v, _date) else None
                                    if dv is None and isinstance(v, str):
                                        mt = _dre.match(v)
                                        if mt:
                                            try:
                                                dv = _date(int(mt.group(1)), int(mt.group(2)), int(mt.group(3)))
                                            except ValueError:
                                                dv = None
                                    if dv is not None:
                                        ws.write_datetime(rr, j, datetime(dv.year, dv.month, dv.day), _dfmt(j))
                                        continue
                                if v is not None:
                                    ws.write(rr, j, v if isinstance(v, (int, float, str)) else str(v), cf_j)
                                elif ex_st or xo.get("excel"):   # xl.excel: empty cells keep their border
                                    ws.write_blank(rr, j, None, cf_j)
                                continue
                            x = xl.value(fid[j], v)
                            if j in qdiv and isinstance(x, (int, float)):
                                x = x / qdiv[j]
                            if x is None:
                                if ex_st or xo.get("excel"):   # xl.excel: empty cells keep their border
                                    ws.write_blank(rr, j, None, cf_j)
                                continue
                            if isinstance(x, str):
                                ws.write_string(rr, j, x, cf_j)
                            else:
                                ws.write_number(rr, j, x, cf_j)
                        rr += 1
                col_of = {fid[j]: j for j in range(len(seq))}
                for j in range(len(seq)):
                    xl.conditional(ws, fid[j], j, first, rr - 1, col_of)
                fz = xo.get("freeze")
                ws.freeze_panes(first, int(fz) if isinstance(fz, int) and 0 <= fz < len(seq) else (sum(1 for c in seq if c["kind"] == "d") and 1))
                wb.close()
            finally:
                conn.close()
            name = "%s_DETAIL_%s.xlsx" % (ex.file_stem, datetime.now(IST).strftime("%Y%m%d_%H%M"))
            return Response(buf.getvalue(), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                            headers={"Content-Disposition": f'attachment; filename="{name}"'})

        @r.post("/values")
        def values(req: ValuesReq, ctx: Ctx = Depends(require(VIEW))):
            """Slicer values for one level, narrowed by the other slicers (largest first by the spec's rank)."""
            m = ex._ready()
            _lab, col, lab_col = ex._col(req.level)
            others = {k: v for k, v in (req.filters or {}).items() if k != req.level}
            conds, params = ex._where([], others)
            if req.q:
                q = f"%{req.q.strip().upper()}%"
                conds.append(f"(UPPER(TO_VARCHAR({col})) LIKE %s" + (f" OR UPPER({lab_col}) LIKE %s)" if lab_col else ")"))
                params += [q, q] if lab_col else [q]
            where = (" WHERE " + " AND ".join(conds)) if conds else ""
            kexpr = f"NVL(NULLIF(TO_VARCHAR({col}), ''), '(blank)')"
            sql = (f"SELECT {kexpr} AS K, {('ANY_VALUE(' + lab_col + ')') if lab_col else 'NULL'} AS L"
                   f" FROM {ex.source(m['ready'])}{where} GROUP BY 1 ORDER BY"
                   f" {ex.level_order.get(req.level) or (ex.rank_sql + ' DESC NULLS LAST, 1')} LIMIT 500")
            ck = ex._ck("v", m, req.model_dump())
            return _cached(ck, lambda: {"values": [{"value": x[0], "label": x[1]} for x in ex.read(sql, params)[1]]})

        @r.post("/search")
        def search(req: SearchReq, ctx: Ctx = Depends(require(VIEW))):
            """Jump-to: values of the spec's search levels matching the text (up to 30)."""
            m = ex._ready()
            q = (req.q or "").strip().upper()
            if len(q) < 2:
                return {"results": []}
            like = f"%{q}%"
            pk = {ex.pick["key"]: ex._pick_values(req.filters)} if ex.pick else {}
            base, bparams = ex._where([], pk)
            sqls, params = [], []
            for lvl in ex.search_levels:
                if lvl not in ex.levels or ex.levels[lvl][1] not in m["cat"]["cols"]:
                    continue
                _l, col, lab = ex.levels[lvl]
                cond = f"(UPPER(TO_VARCHAR({col})) LIKE %s" + (f" OR UPPER({lab}) LIKE %s)" if lab else ")")
                params += bparams + ([like, like] if lab else [like])
                sqls.append(f"(SELECT '{lvl}' AS LV, TO_VARCHAR({col}) AS K, {('ANY_VALUE(' + lab + ')') if lab else 'NULL'} AS L,"
                            f" {ex.rank_sql} AS S FROM {ex.source(m['ready'])} WHERE {' AND '.join(base + [cond])}"
                            f" GROUP BY 2 ORDER BY S DESC NULLS LAST LIMIT 8)")
            if not sqls:
                return {"results": []}
            ck = ex._ck("s", m, q, pk)
            rows_ = _cached(ck, lambda: ex.read(" UNION ALL ".join(sqls), params)[1])
            return {"results": [{"level": x[0], "levelLabel": ex.levels[x[0]][0], "value": x[1], "label": x[2]}
                                for x in rows_][:30]}

        @r.post("/rebuild")
        def rebuild(ctx: Ctx = Depends(require(ADMIN))):
            if not ex.rebuild_fn:
                raise HTTPException(404, "This explorer has no rebuild.")
            return ex.rebuild_fn(ctx)

        @r.post("/export")
        def export(req: TreeExportReq, ctx: Ctx = Depends(require(EXPORT))):
            """The tree as on screen, as an Excel outline (the Variant Explorer's export, own file name)."""
            buf = _tree_xlsx(req, clean_formats(req.formats) if req.formats is not None else ex.config().get("formats"))
            name = "%s_EXPLORER_%s.xlsx" % (ex.file_stem, datetime.now(IST).strftime("%Y%m%d_%H%M"))
            return Response(buf, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                            headers={"Content-Disposition": f'attachment; filename="{name}"'})


# ══ LINK TABLES (23-Nov-2026): built by the worker (link_tick), read by every target explorer ══════════════════════
# V2RETAIL.PULSE.XLINK_<SOURCE KEY>_<KEYS> (e.g. XLINK_START_ST_MJ): one row per as-of day x target key (XK_ST, XK_MJ),
# XL_BUILD = the source build it came from, one column per pre-aggregated part (XA_<10 hex>, see split_aggregates) of
# every linkable source column. One table per source and key set, shared by every target with that grain; the last
# LINK_KEEP_DAYS days are kept (a day is deleted and inserted again in one transaction). XLINK_META logs each build.
_xl_read, _xl_connect = make_reader("mis-xlink")
_XL_STATE = {"at": 0.0, "val": None}
_XL_SRC = {}                 # source key -> {"at", "m", "bid"}: the sources' metas as the targets see them
_LINK_THREADS = {}           # link table -> its build thread (this process)
_LINK_LOCK = threading.Lock()
XLINK_META_DDL = (f"CREATE TABLE IF NOT EXISTS {XLINK_META} (TBL VARCHAR, AS_OF DATE, SRC_BUILD NUMBER, STATUS VARCHAR,"
                  f" STARTED_AT TIMESTAMP_NTZ, FINISHED_AT TIMESTAMP_NTZ, ROWS_N NUMBER, SECONDS NUMBER, ERROR VARCHAR,"
                  f" COLS VARCHAR, BY_WHO VARCHAR)")


def _link_pairs():
    """[(target, source, canonical keys, link table)] for every compatible pair: both declare link_keys, the source is
    offered (link_source), and the source's keys cover the target's grain (same grain or finer - summed up to it)."""
    out, exs = [], {}
    for e in REGISTRY:
        exs.setdefault(e.key, e)   # first registration of a key wins
    for t in exs.values():
        if not t.link_keys or not t.link_grain or not set(t.link_grain) <= set(t.link_keys):
            continue
        for s in exs.values():
            if s is t or not s.link_keys or not s.link_source:
                continue
            if set(t.link_grain) <= set(s.link_keys) - {"DATE"}:
                keys = _canon(t.link_grain)
                out.append((t, s, keys, f"{_LINK_SCH}.XLINK_{s.key.upper()}_{'_'.join(keys)}"))
    return out


def _link_parents():
    """PARENT LINKS (23-Nov-2026, coarse -> fine): [(target, parent source, the parent's canonical keys, the parent's link
    table, the target's own link table at those keys)] for every source declaring link_parent whose grain keys are all
    keys of the target while the target's grain is finer (not covered by them): each target row lies in ONE parent key
    (Display / Sales Gap store x maj-cat -> ST-ARTICLE store x article, which also carries its maj-cat). The parent's table is its rows summed per key - the same build as any link table."""
    out, exs = [], {}
    for e in REGISTRY:
        exs.setdefault(e.key, e)
    for t in exs.values():
        if not t.link_keys or not t.link_grain:
            continue
        for s in exs.values():
            if s is t or not s.link_parent or not s.link_keys or not s.link_grain:
                continue
            pg = set(s.link_grain)
            if pg <= set(t.link_keys) - {"DATE"} and not set(t.link_grain) <= pg and pg <= set(s.link_keys):
                keys = _canon(s.link_grain)
                out.append((t, s, keys, f"{_LINK_SCH}.XLINK_{s.key.upper()}_{'_'.join(keys)}",
                            f"{_LINK_SCH}.XLINK_{t.key.upper()}_{'_'.join(keys)}"))
    return out


def _xlink_state(refresh=False):
    """{link table: {"days": {as_of: {status, src_build, finished, error}}, "cols": [aliases of its newest good build],
    "src_build": newest good source build, "sig": a token that changes with each good build}} - cached a minute."""
    cc = _XL_STATE
    if not refresh and cc["val"] is not None and time.time() - cc["at"] < 60:
        return cc["val"]
    try:
        _n, rows = _xl_read(
            f"SELECT TBL, TO_VARCHAR(AS_OF), SRC_BUILD, STATUS, TO_VARCHAR(FINISHED_AT), ERROR,"
            f" IFF(STATUS = 'OK' AND ROW_NUMBER() OVER (PARTITION BY TBL, STATUS ORDER BY FINISHED_AT DESC NULLS LAST) = 1, COLS, NULL)"
            f" FROM {XLINK_META} WHERE STARTED_AT > DATEADD(day, -60, {NOW_IST}) ORDER BY TBL, STARTED_AT DESC")
    except Exception as e:  # noqa: BLE001 - before the first link build the table does not exist
        if "does not exist" not in str(e) and "not authorized" not in str(e):
            print(f"link state not read ({str(e)[:160]})", flush=True)
        rows = []
    val = {}
    for tbl, as_of, sb, status, fin, err, cols in rows:
        st = val.setdefault(tbl, {"days": {}, "cols": None, "src_build": 0, "ok": []})
        d = st["days"].get(as_of)
        if d is None or (status == "OK" and d["status"] != "OK"):   # rows come newest first; a day with a good build is good
            st["days"][as_of] = {"status": status, "src_build": sb, "finished": fin, "error": err}
        if status == "OK":
            st["src_build"] = max(st["src_build"], int(sb or 0))
            st["ok"].append(f"{as_of}:{sb}:{fin}")
        if cols and st["cols"] is None:
            st["cols"] = [c for c in cols.split(",") if c]
    for st in val.values():
        ok = sorted((d for d, v in st["days"].items() if v["status"] == "OK"), reverse=True)
        for d in ok[LINK_KEEP_DAYS:]:   # days the table no longer keeps
            st["days"].pop(d, None)
        st["sig"] = hashlib.sha1("|".join(sorted(st.pop("ok"))).encode()).hexdigest()[:12]
    cc.update(at=time.time(), val=val)
    return val


def _src_meta(s, st, refresh=False):
    """A source's own meta (its catalogue, not augmented), re-read at most every 10 minutes - or at once when the
    link table shows a newer source build - so a target's page does not pay for the source's catalogue every minute."""
    hit = _XL_SRC.get(s.key)
    newer = bool(st) and int(st.get("src_build") or 0) > int((hit or {}).get("bid") or 0)
    if hit and not newer and time.time() - hit["at"] < 600:
        return hit["m"]
    try:
        m = s._meta_raw(False)
    except Exception as e:  # noqa: BLE001 - a source down: its linked columns go, the target stays
        print(f"link source {s.name} meta failed ({str(e)[:160]})", flush=True)
        return hit["m"] if hit else None
    r = (m or {}).get("ready") or {}
    try:
        bid = int(r.get("build_id") or 0)
    except (TypeError, ValueError):
        bid = 0
    _XL_SRC[s.key] = {"at": time.time(), "m": m, "bid": bid}
    return m


def _link_build(s, keys, tbl, as_of, bid, who="schedule"):
    """Build one day of a link table from source explorer s (blocking): the source's linkable parts summed up to `keys`."""
    t0 = time.time()
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", str(as_of)):
        raise ValueError(f"bad as-of day {as_of!r}")
    stg = f"{tbl}_STG"
    conn = s.connect(compute=True)
    try:
        cur = conn.cursor()
        sm = s._meta_raw(False)
        lc = s.link_catalog(sm)
        if not lc or not lc["terms"]:
            raise RuntimeError(f"{s.name} has no linkable column")
        ids = [c["id"] for g in lc["groups"] for c in g["cols"]]
        src = s.src_for(sm, ids)
        kx = [f"TRIM(TO_VARCHAR({s.link_keys[k]}))" for k in keys]
        aliases = sorted(lc["terms"])
        aggs = ", ".join(f"{lc['terms'][a][0]}({lc['terms'][a][1]}) AS {a}" for a in aliases)
        ext = _link_extras(s)   # 23-Nov-2026: XN_ROWS (+ XS_ share totals) - see _link_extras
        aggs += "".join(f", {q} AS {c}" for c, q in ext.items())
        aliases = aliases + list(ext)
        where = f" WHERE {s.link_keys['DATE']} = '{as_of}'::DATE" if "DATE" in s.link_keys else ""
        cur.execute(f"CREATE OR REPLACE TRANSIENT TABLE {stg} AS SELECT '{as_of}'::DATE AS XL_AS_OF,"
                    f" {', '.join(f'{x} AS XK_{k}' for x, k in zip(kx, keys))}, {int(bid)}::NUMBER AS XL_BUILD, {aggs}"
                    f" FROM {src}{where} GROUP BY {', '.join(kx)}")
        # column types: numbers as FLOAT (a later day's scale never truncates), dates / text as they come
        cur.execute(f"DESC TABLE {stg}")
        typ = {}
        for r in cur.fetchall():
            n, ty = str(r[0]).upper(), str(r[1]).upper()
            typ[n] = ("FLOAT" if ty.startswith(("NUMBER", "FLOAT", "DECIMAL", "DOUBLE", "REAL", "INT")) else
                      "VARCHAR" if ty.startswith(("VARCHAR", "TEXT", "STRING")) else ty)
        cols = ["XL_AS_OF"] + [f"XK_{k}" for k in keys] + ["XL_BUILD"] + aliases
        typ.update({"XL_AS_OF": "DATE", "XL_BUILD": "NUMBER", **{f"XK_{k}": "VARCHAR" for k in keys}})
        cur.execute(f"CREATE TABLE IF NOT EXISTS {tbl} ({', '.join(f'{c} {typ[c]}' for c in cols)})")
        cur.execute(f"DESC TABLE {tbl}")
        have = {str(r[0]).upper() for r in cur.fetchall()}
        add = [c for c in cols if c not in have]
        for i in range(0, len(add), 200):   # a source column added since the last build: its part becomes a column
            cur.execute(f"ALTER TABLE {tbl} ADD COLUMN {', '.join(f'{c} {typ[c]}' for c in add[i:i + 200])}")
        cl = ", ".join(cols)
        cur.execute("BEGIN")
        cur.execute(f"DELETE FROM {tbl} WHERE XL_AS_OF = %s", (as_of,))
        cur.execute(f"INSERT INTO {tbl} ({cl}) SELECT {cl} FROM {stg}")
        n = cur.rowcount
        cur.execute(f"DELETE FROM {tbl} WHERE XL_AS_OF NOT IN (SELECT XL_AS_OF FROM {tbl} GROUP BY 1 ORDER BY 1 DESC"
                    f" LIMIT {LINK_KEEP_DAYS})")
        cur.execute("COMMIT")
        cur.execute(f"DROP TABLE IF EXISTS {stg}")
        secs = int(time.time() - t0)
        cur.execute(f"UPDATE {XLINK_META} SET STATUS = 'OK', FINISHED_AT = {NOW_IST}, ROWS_N = %s, SECONDS = %s, COLS = %s"
                    f" WHERE TBL = %s AND STATUS = 'BUILDING' AND SRC_BUILD = %s", (n, secs, ",".join(aliases), tbl, bid))
        _XL_STATE["val"] = None
        return {"table": tbl, "as_of": as_of, "rows": n, "parts": len(aliases), "seconds": secs}
    except Exception as e:
        try:
            cur = conn.cursor()
            cur.execute("ROLLBACK")
            cur.execute(f"UPDATE {XLINK_META} SET STATUS = 'FAILED', FINISHED_AT = {NOW_IST}, SECONDS = %s, ERROR = %s"
                        f" WHERE TBL = %s AND STATUS = 'BUILDING' AND SRC_BUILD = %s",
                        (int(time.time() - t0), str(e)[:4000], tbl, bid))
        except Exception:  # noqa: BLE001
            pass
        raise
    finally:
        conn.close()


def _link_bg(s, keys, tbl, as_of, bid, who):
    try:
        print("link table built: %s" % _link_build(s, keys, tbl, as_of, bid, who), flush=True)
    except Exception as e:  # noqa: BLE001
        print("link table %s build FAILED: %s" % (tbl, str(e)[:500]), flush=True)


def link_tick() -> dict:
    """Worker job (rides on the ST-MJ / ST-ARTICLE build jobs): for every source x key set, when the source has a good
    build newer than the link table's newest for that day, build that day in a background thread (one at a time per
    table; a BUILDING row older than LINK_STALE_MIN minutes is marked FAILED; a failed build is retried after an hour).
    Asks Snowflake first, without a warehouse, whether XLINK_META or a source's build log changed (wake_gate)."""
    try:   # the explorers that declare link keys register themselves on import
        from . import mis_mrst_gap, mis_st_art_explorer, mis_stmj_explorer  # noqa: F401
        _ = (mis_mrst_gap, mis_st_art_explorer, mis_stmj_explorer)
    except Exception as e:  # noqa: BLE001
        print(f"link_tick: explorer import failed ({str(e)[:200]})", flush=True)
    jobs = collections.OrderedDict()
    for _t, s, keys, tbl in _link_pairs():
        jobs.setdefault(tbl, (s, keys))
    for t, s, keys, tbl, xn in _link_parents():   # 23-Nov-2026: the parent's table + the target's own at its keys
        jobs.setdefault(tbl, (s, keys))
        jobs.setdefault(xn, (t, keys))
    if not jobs:
        return {"no_links": True}
    if not _LINK_LOCK.acquire(blocking=False):
        return {"busy": True}
    try:
        gate = [XLINK_META] + [o for s, _k in jobs.values() for o in s.link_gate]
        gated = all(s.link_gate for s, _k in jobs.values())
        toks = None
        if gated:
            from ..data import wake_gate
            skip, toks = wake_gate.check("xlink", tuple(dict.fromkeys(gate)), "x")
            if skip:
                return {"no_change": True}
        out, busy = {}, False
        conn = _xl_connect(compute=False)
        try:
            cur = conn.cursor()
            cur.execute(XLINK_META_DDL)
            cur.execute(f"UPDATE {XLINK_META} SET STATUS = 'FAILED', FINISHED_AT = {NOW_IST},"
                        f" ERROR = 'stopped answering (worker restarted?)'"
                        f" WHERE STATUS = 'BUILDING' AND DATEDIFF(minute, STARTED_AT, {NOW_IST}) > {LINK_STALE_MIN}")
            for tbl, (s, keys) in jobs.items():
                name = tbl.split(".")[-1]
                th = _LINK_THREADS.get(tbl)
                if th is not None and th.is_alive():
                    out[name], busy = "building", True
                    continue
                r = ((s._meta_raw(False) or {}).get("ready")) or {}
                try:
                    bid, as_of = int(r.get("build_id") or 0), str(r.get("as_of") or "")[:10]
                except (TypeError, ValueError):
                    bid, as_of = 0, ""
                if not bid or not re.match(r"^\d{4}-\d{2}-\d{2}$", as_of):
                    out[name] = "no_source_build"
                    continue
                cur.execute(f"SELECT STATUS, SRC_BUILD, DATEDIFF(minute, NVL(FINISHED_AT, STARTED_AT), {NOW_IST})"
                            f" FROM {XLINK_META} WHERE TBL = %s ORDER BY STARTED_AT DESC LIMIT 1", (tbl,))
                last = cur.fetchone()
                if last and last[0] == "BUILDING":
                    out[name], busy = "building_elsewhere", True
                    continue
                cur.execute(f"SELECT MAX(SRC_BUILD), MAX_BY(COLS, FINISHED_AT) FROM {XLINK_META}"
                            f" WHERE TBL = %s AND AS_OF = %s AND STATUS = 'OK'", (tbl, as_of))
                done, dcols = cur.fetchone()
                # a build made before a column of _link_extras existed (XN_ROWS, XS_) is built again once
                full = set(_link_extras(s)) <= set(str(dcols or "").split(","))
                if done is not None and int(done) >= bid and full:
                    out[name] = f"up_to_date {as_of}"
                    continue
                if last and last[0] == "FAILED" and int(last[1] or 0) == bid and (last[2] or 0) < 60:
                    out[name] = "failed_recently"
                    continue
                cur.execute(f"INSERT INTO {XLINK_META} (TBL, AS_OF, SRC_BUILD, STATUS, STARTED_AT, BY_WHO)"
                            f" SELECT %s, %s, %s, 'BUILDING', {NOW_IST}, 'link_tick'", (tbl, as_of, bid))
                th = threading.Thread(target=_link_bg, args=(s, keys, tbl, as_of, bid, "link_tick"),
                                      name=f"xlink-{name.lower()}", daemon=True)
                _LINK_THREADS[tbl] = th
                th.start()
                out[name], busy = f"started {as_of} (build {bid})", True
        finally:
            conn.close()
        if gated:
            from ..data import wake_gate
            if busy or any(v == "failed_recently" for v in out.values()):
                wake_gate.busy("xlink")
            else:
                wake_gate.idle("xlink", toks, "x")
        _XL_STATE["val"] = None
        return out
    finally:
        _LINK_LOCK.release()
