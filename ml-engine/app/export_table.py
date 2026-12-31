"""Gen Art Export and Variant Art Export: the C-ART rows of the articles a user gives, filtered, then downloaded.

31-Dec-2026 (redesign). One flow on both pages: the list (generic article + colour) -> `prepare` puts its C-ART rows in
a table of their own (from the morning's stored copy on the generic page, calculated on the variant page) and says which
articles have none -> `page` / `values` filter that table -> `export` downloads exactly what is left. The table lives
beside the MIS snapshots under a random name; their cleanup drops it after MIS_SNAP_KEEP_H.
"""
from __future__ import annotations

import re
import uuid

from . import export_filters as F
from . import sfdb
from . import variant_export as V

MAX_VALUES = 5000
MAX_PAGE = 500
MAX_MISSING = V.MAX_ROWS       # every one of them: the user downloads this list
XLSX_ROWS = 50_000             # a real .xlsx up to here (a minute to write); above it CSV workbooks, far faster
_TOKEN = re.compile(r"^[0-9A-F]{24}$")


def _mis():
    from .routes import sf_mis_report as M
    return M


def _name(p: V.Profile, token: str) -> str:
    from .routes import mis_snapshot as SNAP
    return f"{SNAP.SNAP_SCHEMA}.{SNAP.SNAP_PREFIX}VX_{p.key.upper()}_{token}"


def _connect(light: bool = True):
    conn = _mis().base._conn()
    if light:
        try:
            conn.cursor().execute(f"USE WAREHOUSE {sfdb.READ_WH}")
        except BaseException:
            conn.close()
            raise
    return conn


def source(token, p: V.Profile) -> str:
    if not _TOKEN.match(str(token or "")):
        raise V.ExportError(400, "Give the articles again.")
    return _name(p, token)


def describe(cur, src: str, p: V.Profile) -> list[dict]:
    M = _mis()
    dims = set(M._clean_def(M._load_def(cur, p.slug)["definition"]).get("group_by") or [])
    try:
        cur.execute(f"SELECT * FROM {src} LIMIT 0")
    except Exception as e:  # noqa: BLE001
        if "does not exist" in str(e):
            raise V.ExportError(409, "This data was opened too long ago - give the articles again.") from None
        raise
    return [{"name": d[0], "dim": d[0] in dims, "num": d[1] in (0, 1)} for d in cur.description]


def where(cols, conds) -> str:
    """' WHERE ...' of the column filters. A filter that cannot be applied is refused, never left out: the file would
    hold far more rows than the screen said."""
    M, names, parts = _mis(), {c["name"] for c in cols}, []
    for c in conds or []:
        col = str((c or {}).get("col") or "")
        if len(c.get("vals") or []) > 500:
            raise V.ExportError(400, f"{col}: at most 500 values can be ticked.")
        w = M._col_where(names, [c])
        if len(w) != 1:
            raise V.ExportError(400, f"The filter on {col or 'a column'} could not be applied - set it again.")
        parts += w
    return " WHERE " + " AND ".join(parts) if parts else ""


def _missing(cur, table: str, keys, p: V.Profile) -> list[tuple]:
    """The given articles that have no row in the result."""
    keys = [k for k in keys if k[1] or k[2]]
    shapes = {(k[0] is not None, k[1] is not None, k[2] is not None, k[3] is not None) for k in keys}
    st = "UPPER(TRIM(ST_CD))" if any(x[0] for x in shapes) else "NULL"
    art, name = ("ARTICLE_NUMBER", F.norm("", "COLOR")) if p.variants else ("NULL", "NULL")
    cur.execute(f"SELECT DISTINCT {st}, {art}, GEN_ART_NUMBER, {F.norm('', 'NEW_COLOR_CODE')}, {name} FROM {table}")
    have = set()
    for s, a, g, code, nm in cur.fetchall():
        a, g = int(a) if a is not None else None, int(g) if g is not None else None
        for x in shapes:
            for c in ((code, nm) if x[3] else (None,)):
                have.add((s if x[0] else None, a if x[1] else None, g if x[2] else None, c))
    left = [k for k in keys if tuple(k[:4]) not in have]
    if left and not p.variants and any(k[3] for k in left):          # the generic report shows codes; a name was written
        cur.execute(V._COLOURS)
        codes: dict = {}
        for code, nm in cur.fetchall():
            codes.setdefault(nm, []).append(code)
        left = [k for k in left if not any((*k[:3], c) in have for c in codes.get(k[3], ()))]
    return left


def prepare(keys, as_of: str, p: V.Profile) -> dict:
    """The C-ART rows of these articles as a table of their own, and the articles that have none (with the reason)."""
    token = uuid.uuid4().hex[:24].upper()
    n, _ = V.run_export(keys, as_of, p, keep=_name(p, token))
    conn = _connect()
    try:
        left = _missing(conn.cursor(), _name(p, token), keys, p)
    finally:
        conn.close()
    why = {(u["st"], u["article"], u["gen"], u["clr"]): u["why"] for u in V.unknown(left, p, MAX_MISSING)["unknown"]} if left else {}
    named = sum(1 for k in keys if k[1] or k[2])
    return {"token": token, "asOf": as_of, "total": n, "given": len(keys), "named": named, "found": named - len(left), "missingCount": len(left),
            "missing": [{"st": k[0], "article": k[1], "gen": k[2], "clr": k[3], "why": why.get(tuple(k[:4]), "no C-ART record")} for k in left[:MAX_MISSING]]}


def page(token, as_of, conds, p, number=1, limit=100, sort=None, desc=False) -> dict:
    limit, number = max(1, min(int(limit or 100), MAX_PAGE)), max(1, int(number or 1))
    M, conn = _mis(), _connect()
    try:
        cur = conn.cursor()
        src = source(token, p)
        cols = describe(cur, src, p)
        w = where(cols, conds)
        names = [c["name"] for c in cols]
        keys = [c for c in ("ST_CD", "GEN_ART_NUMBER", "ARTICLE_NUMBER", "NEW_COLOR_CODE") if c in names]
        order = ([f'"{sort}" {"DESC" if desc else "ASC"} NULLS LAST'] if sort in names else []) + [f'"{c}"' for c in keys if c != sort]
        cur.execute(f"SELECT COUNT(*) FROM {src} v{w}")          # on its own: it reads only the filtered columns
        total = int(cur.fetchone()[0])
        cur.execute(f"SELECT * FROM {src} v{w} ORDER BY {', '.join(order)} LIMIT {limit} OFFSET {(number - 1) * limit}")
        rows = [[M.base._fmt_str(x) for x in r] for r in cur.fetchall()]
    finally:
        conn.close()
    return {"columns": cols, "rows": rows, "total": total, "page": number, "limit": limit, "partRows": V.PART_ROWS, "xlsxRows": min(XLSX_ROWS, xlsx_rows(len(cols)))}


def xlsx_rows(ncols: int) -> int:
    M = _mis()
    return min(M.XLSX_MAX_ROWS, M.XLSX_MAX_CELLS // max(ncols, 1))


def values(token, as_of, column, conds, p) -> dict:
    """The different values of a column in the rows the OTHER filters leave, like Excel."""
    M, conn = _mis(), _connect()
    try:
        cur = conn.cursor()
        src = source(token, p)
        cols = describe(cur, src, p)
        if column not in {c["name"] for c in cols}:
            raise V.ExportError(400, "Unknown column.")
        w = where(cols, [c for c in conds or [] if c.get("col") != column])
        cur.execute(f'SELECT DISTINCT "{column}" X FROM {src} v{w} ORDER BY 1 LIMIT {MAX_VALUES + 1}')
        vals = [M.base._fmt_str(r[0]) for r in cur.fetchall()]
    finally:
        conn.close()
    if len(vals) > MAX_VALUES:
        raise V.ExportError(400, f"More than {MAX_VALUES:,} different values. Use Equals or Contains, or filter another column first.")
    return {"values": ["" if v is None else v for v in vals]}


def choices() -> dict:
    """Store and category values of the masters, for the filters shown before any article is given. Each list holds the
    combinations that exist, so the page can narrow one dropdown by the others."""
    M, conn = _mis(), _connect()
    prod = F.product()
    out = {}
    try:
        cur = conn.cursor()
        for key, cols, table in (("store", {"ST_CD": "ST_CD", "REG": "REG"}, M.base.STORE_TBL),
                                 ("product", {c: prod[c] for c in ("SEG", "DIV", "SUB_DIV", "MAJ_CAT")}, V._PM)):
            cur.execute("SELECT DISTINCT " + ", ".join(F.norm("", x) for x in cols.values()) + f" FROM {table}")
            out[key] = {"columns": list(cols), "rows": sorted([list(r) for r in cur.fetchall()])}
    finally:
        conn.close()
    return out


def export(token, as_of, conds, p, fmt="csv"):
    """("xlsx", response) or ("csv", rows, chunks) of the filtered rows."""
    M, conn = _mis(), _connect(light=False)
    try:
        cur = conn.cursor()
        cur.execute(f"ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = {M.MIS_EXPORT_TIMEOUT_S}")
        src = source(token, p)
        cols = describe(cur, src, p)
        w = where(cols, conds)
        if fmt == "xlsx":
            keys = [f'"{c}"' for c in ("ST_CD", "GEN_ART_NUMBER", "ARTICLE_NUMBER") if c in {x["name"] for x in cols}]
            return "xlsx", M._xlsx_response(cur, conn, f"SELECT * FROM {src} v{w} ORDER BY {', '.join(keys)}", f"{V.file_stem(p)}_{as_of}.xlsx"), None
        n, chunks = M._gen_unload(conn, cur, src, w[7:] or "TRUE")
        return "csv", n, chunks
    except BaseException:
        conn.close()
        raise
