"""MIS Store Master (/api/aks-upload/mis-store-master*) and /api/aks-upload/last-load.

Port of the 'mis-store-master' slug of mis-service/src/routes/akash/masterData.js - the generic
grid / distinct / export / template / upload / delete handlers specialised to the one table the
MIS page (/sf-mis-store-master, StoreMaster.jsx variant 'mis') uses - plus the shared /last-load.
The other Master Data slugs are AKASH-module pages and are not ported.

    GET    /mis-store-master            grid  { data, total, page, limit }
    GET    /mis-store-master/distinct   one column's filter values { values, capped }
    GET    /mis-store-master-export     .xlsx of the filtered grid
    GET    /mis-store-master-sample     template (.xlsx, header only unless filtered by search)
    POST   /mis-store-master            upload: parse -> Bronze COPY -> MERGE into Silver
    DELETE /mis-store-master            truncate Silver AND Bronze
    GET    /last-load                   { slug: { at, file, via, rows, by } } for the caller's grants

Table: AKS_SILVER.SLV_MIS_STORE_MASTER, loaded from AKS_BRONZE.BRZ_MIS_STORE_MASTER (db-scripts/353,
377). Everything a request can name (column, sort) is resolved against INFORMATION_SCHEMA first.
"""
import io
import json
import logging
import math
import re
import time
from datetime import date, datetime, time as dtime, timedelta

from fastapi import Depends, Request
from fastapi.responses import Response

from .. import sfdb
from . import aks_ops_log as ops
from . import aks_promote as promote
from .aks_promote import qid
from .common import js_str, parse_int, parallel
from .http import ApiError
from .jsjson import JsRouter, JsJSONResponse, to_js
from .security import require_auth, require_permission

log = logging.getLogger(__name__)
router = JsRouter()

SLUG = "mis-store-master"
PERM = "sfwg_mis_store_master:view"
# Role Management -> Store Master (03-Dec-2026): each write has its own switch.
PERM_EXPORT = "sfwg_mis_store_master:export"
PERM_UPLOAD = "sfwg_mis_store_master:upload"
PERM_DELETE = "sfwg_mis_store_master:delete"
C = {
    "slug": SLUG, "logical": "MIS_STORE_MASTER", "perm": PERM,
    "searchCols": ["ST_CD", "ST_NM", "ST_FULL_NM", "STATE"], "orderBy": "ST_CD",
    "sheet": "MIS Store Master",
    "values": {
        "ST_TYP": ["STORE", "NA", "DC", "HUB", "OFFICE-OLD", "OFFICE-NEW", "PLANT", "ZONAL_OFFICE"],
        "ST_STAT": ["ACT", "IN-ACT", "UPC", "NA", "SEDC", "SEST"],
        "ZONE": ["NORTH", "EAST", "NA"],
    },
    "naBlank": True,
    "del": {"kind": "all", "message": "All MIS store master records deleted"},
}
SPEC = promote.spec(C["logical"])
SILVER_FQ = f"{sfdb.SILVER}.{SPEC['silver']}"
BRONZE_FQ = f"{sfdb.BRONZE}.{SPEC['bronze']}"
RWH = sfdb.READ_WH        # Node's db/snowflake.js default warehouse (AKS_WH_XS)

# /last-load spans every Master Data slug in Node's TABLES: (slug, logical, perm, readOnly).
# Only the map is needed here - each entry is shown to callers holding that slug's grant.
LAST_LOAD_TABLES = [
    ("store-master", "ST_MASTER", "aks_md_store:view", False),
    ("product-master", "PRODUCT_MASTER", "aks_md_product:view", False),
    ("article-master", "ART_MASTER", "aks_article:view", False),
    ("store-floor", "SPACE_PLAN_STORE_FLOOR", "aks_md_floor:view", False),
    ("store-rxl", "STORE_RXL", "aks_md_mrxl:view", False),
    ("store-week-rxl", "STORE_WEEK_RXL", "aks_md_wrxl:view", True),
    ("store-month-disp", "STORE_MONTH_DISP", "aks_md_mdisp:view", False),
    ("store-bgt-fix", "STORE_BGT_FIX", "aks_md_mdisp:view", False),
    ("store-week-disp", "STORE_WEEK_DISP", "aks_md_wdisp:view", True),
    ("ref-data", "AUTO_DISPLAY_PLAN_REF_DATA", "aks_md_wkref:view", False),
    ("month-ref-data", "AUTO_DISP_PLAN_MONTH_WISE_REF_DATA", "aks_md_mref:view", False),
    ("day-ref-data", "AUTO_DISP_PLAN_DAY_WISE_REF_DATA", "aks_md_dref:view", False),
    ("lysp-master", "LYSP_MASTER_PLANNING", "aks_md_lysp:view", False),
    ("bgt-data", "SALE_BGT_DATA", "aks_md_review:view", False),
    ("national-model", "SPACE_PLAN_NAT_MODEL", "aks_md_review:view", False),
    ("gm-min-max", "SPACE_PLAN_GM_MIN_MAX_MONTH", "aks_md_review:view", False),
    ("mis-store-master", "MIS_STORE_MASTER", "sfwg_mis_store_master:view", False),
]

XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
DISTINCT_CAP, DISTINCT_MAX = 200, 5000
TEMPLATE_MAX_ROWS = 25000


def _q(sql, params=None):
    return sfdb.query(sql, params or None, warehouse=RWH)


def _scalar(sql, params=None):
    return sfdb.scalar(sql, params or None, warehouse=RWH)


def _qs(request: Request, name):
    """req.query[name] as Express gives it: a repeated key is an array (joined by toString())."""
    vals = request.query_params.getlist(name)
    if not vals:
        return None
    return vals[0] if len(vals) == 1 else ",".join(vals)


# ── JS number / string formatting ───────────────────────────────────────────────────────────
def js_num_str(v) -> str:
    """String(n) for a JS number."""
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, int):
        return str(v)
    f = float(v)
    if math.isnan(f):
        return "NaN"
    if math.isinf(f):
        return "Infinity" if f > 0 else "-Infinity"
    if f == 0:
        return "0"
    if f.is_integer() and abs(f) < 1e21:
        return str(int(f))
    r = repr(f)
    if "e" not in r:
        return r
    # Python switches to exponent form earlier than JS (1e16 / 1e-5); JS uses it from 1e21 / 1e-7.
    mant, exp = r.split("e")
    e = int(exp)
    if -7 < e < 21:
        from decimal import Decimal
        return format(Decimal(r), "f")
    digits = mant
    return f"{digits}e{'+' if e > 0 else '-'}{abs(e)}"


def js_string(v) -> str:
    """String(v) for a parsed cell value."""
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return js_num_str(v)
    return str(v)


def indian(n: int) -> str:
    """n.toLocaleString('en-IN')."""
    s = str(abs(int(n)))
    if len(s) > 3:
        head, tail = s[:-3], s[-3:]
        parts = []
        while len(head) > 2:
            parts.insert(0, head[-2:])
            head = head[:-2]
        if head:
            parts.insert(0, head)
        s = ",".join(parts) + "," + tail
    return ("-" if n < 0 else "") + s


# ── Column list, WHERE, ORDER BY (buildWhere / colFilterClauses / orderByOf) ────────────────
_cols_cache: list | None = None


def silver_cols() -> list:
    global _cols_cache
    if _cols_cache is None:
        _cols_cache = [r["COLUMN_NAME"] for r in sfdb.columns_of("AKS_SILVER", SPEC["silver"])]
    return _cols_cache


def real_col(cols, name):
    if not name:
        return None
    want = str(name).upper()
    return next((x for x in cols if x.upper() == want), None)


def _col_filter_clauses(raw, cols, binds, exclude=None):
    if not raw:
        return []
    try:
        parsed = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError:
        return []
    if not parsed or not isinstance(parsed, dict):
        return []
    out, n = [], 0
    skip = str(exclude).upper() if exclude else None
    for name, vals in parsed.items():
        col = real_col(cols, name)
        if not col or (skip and col.upper() == skip):
            continue
        if not isinstance(vals, list) or not vals:
            continue
        lst = ["" if v is None else _json_val_str(v) for v in vals]
        blank = any(v == "" for v in lst)
        real = [v for v in lst if v != ""]
        bits = []
        if real:
            ph = []
            for v in real:
                k = f"cf{n}"
                n += 1
                binds[k] = v
                ph.append(f"@{k}")
            bits.append(f"CAST({qid(col)} AS VARCHAR) IN ({', '.join(ph)})")
        if blank:
            bits.append(f"({qid(col)} IS NULL OR CAST({qid(col)} AS VARCHAR) = '')")
        if bits:
            out.append(f"({' OR '.join(bits)})")
    return out


def _json_val_str(v) -> str:
    """String(v) for a value that came out of JSON.parse."""
    if isinstance(v, (dict, list)):
        if isinstance(v, list):
            return ",".join("" if x is None else _json_val_str(x) for x in v)
        return "[object Object]"
    return js_string(v)


def build_where(request: Request, cols, exclude=None):
    parts, binds = [], {}
    search = _qs(request, "search") or ""
    if search:
        parts.append("(" + " OR ".join(f"{qid(c)} ILIKE @s{i}" for i, c in enumerate(C["searchCols"])) + ")")
        for i in range(len(C["searchCols"])):
            binds[f"s{i}"] = f"%{search}%"
    # The slug declares no filters / exprFilters / rangeFilters.
    parts.extend(_col_filter_clauses(_qs(request, "col_filters"), cols, binds, exclude))
    return (f"WHERE {' AND '.join(parts)}" if parts else ""), binds


def order_by(cols, request: Request):
    col = real_col(cols, _qs(request, "sort"))
    if col:
        return f"{qid(col)} {'DESC' if str(_qs(request, 'dir')).lower() == 'desc' else 'ASC'}"
    return ", ".join(qid(x.strip()) for x in C["orderBy"].split(","))


# ── GET /mis-store-master — the grid ────────────────────────────────────────────────────────
@router.get(f"/{SLUG}")
def grid(request: Request, user: dict = Depends(require_permission(PERM))):
    page = max(1, parse_int(_qs(request, "page")) or 1)
    limit = min(5000, max(1, parse_int(_qs(request, "limit")) or 50))
    offset = (page - 1) * limit
    cols = silver_cols()
    where, binds = build_where(request, cols)
    order = order_by(cols, request)
    total, data = parallel(
        lambda: _scalar(f"SELECT COUNT(*) FROM {SILVER_FQ} {where}", binds),
        lambda: _q(f"""SELECT * FROM {SILVER_FQ} {where}
     ORDER BY {order}
     LIMIT {limit} OFFSET {offset}""", binds))
    return {"data": [dict(r) for r in data], "total": int(total or 0), "page": page, "limit": limit}


# ── GET /mis-store-master/distinct — one column's filter values ─────────────────────────────
@router.get(f"/{SLUG}/distinct")
def distinct(request: Request, user: dict = Depends(require_permission(PERM))):
    cols = silver_cols()
    col = real_col(cols, _qs(request, "col"))
    if not col:
        return {"values": [], "capped": False}
    where, binds = build_where(request, cols, exclude=col)
    expr = f"CAST({qid(col)} AS VARCHAR)"
    qv = (_qs(request, "q") or "").strip()
    clause = where
    if qv:
        binds["dq"] = f"%{qv}%"
        clause = f"{where} AND {expr} ILIKE @dq" if where else f"WHERE {expr} ILIKE @dq"
    asked = parse_int(_qs(request, "limit"))
    cap = min(asked if asked is not None and asked > 0 else DISTINCT_CAP, DISTINCT_MAX)
    rows = _q(f"""SELECT DISTINCT COALESCE({expr}, '') AS V FROM {SILVER_FQ} {clause}
     ORDER BY 1 LIMIT {cap + 1}""", binds)
    values = [("" if r["V"] is None else r["V"]) for r in rows]
    return {"values": values[:cap], "capped": len(values) > cap}


# ── GET /last-load — "Last loaded …" captions, for the slugs the caller may open ────────────
@router.get("/last-load")
def last_load(user: dict = Depends(require_auth)):
    perms = set(user.get("permissions") or [])
    slugs = [(s, lg) for s, lg, p, ro in LAST_LOAD_TABLES if lg and not ro and (not p or p in perms)]
    by_logical = ops.last_loads([lg for _, lg in slugs])
    out = {}
    for s, lg in slugs:
        info = by_logical.get(str(lg).upper())
        if info:
            out[s] = info
    return out


# ── GET /mis-store-master-export — .xlsx of the filtered, sorted grid ───────────────────────
def _en_in_date(v):
    """Date.prototype.toLocaleDateString('en-IN') in the Node process zone (Asia/Kolkata).
    The Node driver hands DATE back as UTC midnight and TIMESTAMP_NTZ as its wall time read as
    UTC, so the local (IST) calendar day is that value + 5:30."""
    if isinstance(v, datetime):
        if v.tzinfo is not None:
            from datetime import timezone
            v = v.astimezone(timezone(timedelta(hours=5, minutes=30))).replace(tzinfo=None)
        else:
            v = v + timedelta(hours=5, minutes=30)
        d = v.date()
    else:
        d = v
    return f"{d.day}/{d.month}/{d.year}"


def _export_cell(v):
    if v is None:
        return ""
    if isinstance(v, (date, datetime)):
        return _en_in_date(v)
    return to_js(v)


@router.get(f"/{SLUG}-export")
def export(request: Request, user: dict = Depends(require_permission(PERM_EXPORT))):
    from openpyxl import Workbook
    from openpyxl.utils import get_column_letter
    cols = silver_cols()
    where, binds = build_where(request, cols)
    file_cols = cols        # the slug declares no fileCols
    rows = _q(f"""SELECT {', '.join(qid(c) for c in file_cols)} FROM {SILVER_FQ} {where}
     ORDER BY {order_by(cols, request)}""", binds)
    keys = [c.upper() for c in file_cols]
    wb = Workbook(write_only=True)
    ws = wb.create_sheet(C["sheet"])
    for i in range(len(file_cols)):
        ws.column_dimensions[get_column_letter(i + 1)].width = 16
    ws.append(list(file_cols))
    for r in rows:
        ws.append([_export_cell(r.get(k)) for k in keys])
    buf = io.BytesIO()
    wb.save(buf)
    name = C["sheet"].replace(" ", "_")
    return Response(buf.getvalue(), media_type=XLSX,
                    headers={"Content-Disposition": f'attachment; filename="{name}.xlsx"'})


# ── GET /mis-store-master-sample — the Template ─────────────────────────────────────────────
@router.get(f"/{SLUG}-sample")
def sample(request: Request, user: dict = Depends(require_permission(PERM_UPLOAD))):
    from openpyxl import Workbook
    from openpyxl.utils import get_column_letter
    bronze_info, silver_list = parallel(lambda: sfdb.columns_of("AKS_BRONZE", SPEC["bronze"]), silver_cols)
    silver_set = {n.upper() for n in silver_list}
    SKIP = {"LOAD_ID", "LOAD_TS", "SRC_FILE", "LOADED_BY", "CREATED_AT", "UPDATED_AT"}
    cols = [x["COLUMN_NAME"] for x in bronze_info
            if x["COLUMN_NAME"].upper() not in SKIP and x["COLUMN_NAME"].upper() in silver_set]
    date_cols = {x["COLUMN_NAME"].upper() for x in bronze_info if str(x["DATA_TYPE"] or "").upper() == "DATE"}

    # Only `search` scopes this slug (it declares no filters).
    scoped = bool((_qs(request, "search") or "").strip())
    rows = []
    if scoped:
        where, binds = build_where(request, silver_list)
        total = int(_scalar(f"SELECT COUNT(*) FROM {SILVER_FQ} {where}", binds) or 0)
        if total > TEMPLATE_MAX_ROWS:
            raise ApiError(400, f"That filter matches {indian(total)} rows; the template is capped at "
                                f"{indian(TEMPLATE_MAX_ROWS)}. Narrow it (a fiscal year and a store "
                                f"code, say) and download again.")
        data = _q(f"""SELECT {', '.join(qid(c) for c in cols)} FROM {SILVER_FQ} {where}
       ORDER BY {order_by(silver_list, request)}
       LIMIT {TEMPLATE_MAX_ROWS}""", binds)

        def cell(col, v):
            if v is None:
                return ""
            if isinstance(v, datetime):
                return (v + timedelta(hours=5, minutes=30)).date().isoformat() if v.tzinfo is None \
                    else v.date().isoformat()
            if isinstance(v, date):
                return v.isoformat()
            if col.upper() in date_cols:
                s = str(v).strip()
                m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", s, re.A)
                return f"{m[1]}-{m[2]}-{m[3]}" if m else s
            return to_js(v)
        rows = [[cell(c, r.get(c.upper())) for c in cols] for r in data]

    wb = Workbook()
    ws = wb.active
    ws.title = C["sheet"]
    for i in range(len(cols)):
        ws.column_dimensions[get_column_letter(i + 1)].width = 18
    ws.append(list(cols))
    for r in rows:
        ws.append(r)
    buf = io.BytesIO()
    wb.save(buf)
    base = C["sheet"].replace(" ", "_")
    name = f"{base}_{len(rows)}_ROWS.xlsx" if rows else f"{base}_TEMPLATE.xlsx"
    return Response(buf.getvalue(), media_type=XLSX, headers={
        "Content-Disposition": f'attachment; filename="{name}"',
        "X-Aks-Template-Rows": str(len(rows)),
    })


# ════════════════════════════════════════════════════════════════════════════════════════════
# UPLOAD — parse -> header match -> coerce -> validate -> COPY INTO Bronze -> MERGE into Silver
# ════════════════════════════════════════════════════════════════════════════════════════════
_JS_WS = ("\t\n\v\f\r              "
          "    　﻿")


def js_trim(s: str) -> str:
    return s.strip(_JS_WS)


_WS_DASH = re.compile("[" + re.escape(_JS_WS) + r"\-]+")


def norm_header(v) -> str:
    """masterData.js normHeader: trim, upper-case, whitespace/hyphen runs -> '_', drop [ ]."""
    s = js_trim(js_string(v)).upper()
    return _WS_DASH.sub("_", s).replace("[", "").replace("]", "")


NA_TOKENS = {"NA", "N/A", "#N/A", "NIL", "NONE", "-", "--"}
_JS_DEC = re.compile(r"^[+-]?(?:\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)$", re.A)


def js_to_number(s):
    """Number(string): None stands for NaN."""
    t = js_trim(str(s))
    if t == "":
        return 0
    if _JS_DEC.match(t):
        f = float(t)
        return int(f) if f.is_integer() and abs(f) < 2 ** 53 else f
    m = re.match(r"^0([xXoObB])([0-9a-fA-F]+)$", t, re.A)
    if m:
        try:
            return int(m[2], {"x": 16, "o": 8, "b": 2}[m[1].lower()])
        except ValueError:
            return None
    if t in ("Infinity", "+Infinity"):
        return float("inf")
    if t == "-Infinity":
        return float("-inf")
    return None


class BadRequest(Exception):
    status = 400


_EXCEL_EPOCH = datetime(1899, 12, 30)


def _xlsx_value(cell):
    if cell.data_type == "e":
        return None                          # SheetJS sheet_to_json gives an error cell no value
    v = cell.value
    if isinstance(v, dtime):
        return datetime.combine(_EXCEL_EPOCH.date(), v)
    if isinstance(v, timedelta):
        return _EXCEL_EPOCH + v
    if isinstance(v, date) and not isinstance(v, datetime):
        return datetime(v.year, v.month, v.day)
    return v


def _grid_from_cells(cells):
    """cells {(row, col): value} -> SheetJS sheet_to_json(header: 1, raw, defval: null,
    blankrows: false) over the bounding box of the stored cells."""
    if not cells:
        return []
    rs = [k[0] for k in cells]
    cs = [k[1] for k in cells]
    r0, r1, c0, c1 = min(rs), max(rs), min(cs), max(cs)
    by_row = {}
    for (r, c), v in cells.items():
        by_row.setdefault(r, {})[c] = v
    out = []
    for r in range(r0, r1 + 1):
        row = by_row.get(r)
        if not row:
            continue
        arr = [row.get(c) for c in range(c0, c1 + 1)]
        if all(x is None for x in arr):
            continue
        out.append(arr)
    return out


def _parse_xlsx(buf: bytes):
    from openpyxl import load_workbook
    wb = load_workbook(io.BytesIO(buf), data_only=True)
    ws = wb.worksheets[0]
    cells = {}
    for (r, c), cell in ws._cells.items():         # stored cells only, like SheetJS
        if cell.value is None:
            continue
        cells[(r, c)] = _xlsx_value(cell)
    return _grid_from_cells(cells), ws.title


def _parse_xlsb(buf: bytes):
    import os
    import tempfile
    from pyxlsb import open_workbook
    fd, path = tempfile.mkstemp(suffix=".xlsb")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(buf)
        with open_workbook(path) as wb:
            name = wb.sheets[0]
            cells = {}
            with wb.get_sheet(1) as sh:
                for row in sh.rows(sparse=True):
                    for c in row:
                        if c.v is None:
                            continue
                        v = c.v
                        if isinstance(v, float) and v.is_integer():
                            v = int(v)
                        cells[(c.r, c.c)] = v
        return _grid_from_cells(cells), name
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


def _csv_split(line):
    out, cur, q, i, n = [], [], False, 0, len(line)
    while i < n:
        ch = line[i]
        if q:
            if ch == '"' and i + 1 < n and line[i + 1] == '"':
                cur.append('"')
                i += 1
            elif ch == '"':
                q = False
            else:
                cur.append(ch)
        elif ch == '"':
            q = True
        elif ch == ",":
            out.append("".join(cur))
            cur = []
        else:
            cur.append(ch)
        i += 1
    out.append("".join(cur))
    return out


def _parse_csv(buf: bytes):
    text = buf.decode("utf-8", errors="replace")
    if text.startswith("﻿"):
        text = text[1:]
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    lines = [ln for ln in text.split("\n") if js_trim(ln) != ""]
    if not lines:
        return [], [], "csv"
    return [norm_header(h) for h in _csv_split(lines[0])], [_csv_split(ln) for ln in lines[1:]], "csv"


def _parse_text_sheet(buf: bytes):
    text = buf.decode("utf-8", errors="replace")
    if text.startswith("﻿"):
        text = text[1:]
    head = text[:1024]
    counts = {",": head.count(","), "\t": head.count("\t"), ";": head.count(";")}
    sep = max((",", "\t", ";"), key=lambda k: counts[k])     # ties keep the comma
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    rows = []
    for ln in text.split("\n"):
        cells = _csv_split(ln.replace(sep, ",") if sep != "," else ln)
        cells = [None if c == "" else c for c in cells]
        if any(c is not None for c in cells):
            rows.append(cells)
    if not rows:
        return [], [], "Sheet1"
    headers = [norm_header(h) for h in rows[0]]
    return headers, [r for r in rows[1:] if any(v is not None and v != "" for v in r)], "Sheet1"


def parse_buffer(buf: bytes, file_name: str):
    """masterData.js parseBuffer: CSV by extension, otherwise the first sheet of the workbook."""
    if re.search(r"\.csv$", file_name or "", re.I):
        return _parse_csv(buf)
    import zipfile
    is_xlsb = False
    if buf[:2] == b"PK":
        try:
            with zipfile.ZipFile(io.BytesIO(buf)) as z:
                is_xlsb = any(n.lower() == "xl/workbook.bin" for n in z.namelist())
        except zipfile.BadZipFile:
            pass
    if buf[:2] != b"PK" and buf[:4] != b"\xd0\xcf\x11\xe0":
        # Plain text under a non-.csv name: SheetJS reads it as a delimited sheet (separator
        # guessed from comma / tab / semicolon), so a stray .txt is judged on its headers.
        return _parse_text_sheet(buf)
    try:
        grid_rows, sheet = _parse_xlsb(buf) if is_xlsb else _parse_xlsx(buf)
    except Exception as e:  # noqa: BLE001
        raise BadRequest(f"Could not read {file_name} as an Excel workbook (.xlsx / .xlsb) or CSV: {e}. "
                         f"Save it as .xlsx and upload again.")
    if not grid_rows:
        return [], [], sheet
    headers = [norm_header(h) for h in grid_rows[0]]
    body = [r for r in grid_rows[1:] if any(v is not None and v != "" for v in r)]
    return headers, body, sheet


def clean_cell(v):
    if v is None:
        return None
    if isinstance(v, str):
        t = js_trim(v)
        return None if t == "" else t
    return v


_MONTHS = {"jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
           "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12}


def normalize_date(val):
    """masterData.js normalizeDate (day-first; 2-digit years 50+ are 19xx)."""
    if val is None:
        return None
    s = js_trim(js_string(val))
    if not s:
        return None
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s, re.A):
        return s
    if re.match(r"^\d{4}-\d{2}-\d{2}T", s, re.A):
        return s[:10]
    m = re.fullmatch(r"(\d{1,2})[-/](\d{1,2})[-/](\d{4})", s, re.A)
    if m:
        return f"{m[3]}-{m[2].zfill(2)}-{m[1].zfill(2)}"
    m = re.fullmatch(r"(\d{1,2})[-/](\d{1,2})[-/](\d{2})", s, re.A)
    if m:
        year = f"19{m[3]}" if int(m[3]) >= 50 else f"20{m[3]}"
        return f"{year}-{m[2].zfill(2)}-{m[1].zfill(2)}"
    m = re.fullmatch(r"(\d{1,2})[-\s]([a-zA-Z]{3})[-\s](\d{2,4})", s, re.A)
    if m:
        mo = _MONTHS.get(m[2].lower())
        if mo:
            y = m[3]
            year = (f"19{y}" if int(y) >= 50 else f"20{y}") if len(y) == 2 else y
            return f"{year}-{str(mo).zfill(2)}-{m[1].zfill(2)}"
    return None


def is_real_date(iso) -> bool:
    m = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})", iso or "", re.A)
    if not m:
        return False
    y, mo, d = int(m[1]), int(m[2]), int(m[3])
    if y < 1900 or y > 2100:
        return False
    try:
        date(y, mo, d)
        return True
    except ValueError:
        return False


def edit_distance(a: str, b: str) -> int:
    if abs(len(a) - len(b)) > 3:
        return 4
    prev = list(range(len(b) + 1))
    for i in range(1, len(a) + 1):
        cur = [i]
        for j in range(1, len(b) + 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (0 if a[i - 1] == b[j - 1] else 1)))
        prev = cur
    return prev[len(b)]


def csv_cell(v):
    """db/snowflake.js csvCell, minus the quoting (the csv writer quotes [",\\r\\n] the same way)."""
    if v is None:
        return None
    if isinstance(v, datetime):
        d = f"{v.year:04d}-{v.month:02d}-{v.day:02d}"
        if not (v.hour or v.minute or v.second or v.microsecond // 1000):
            return d
        return f"{d} {v.hour:02d}:{v.minute:02d}:{v.second:02d}.{v.microsecond // 1000:03d}"
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, (int, float)):
        return js_num_str(v) if not (isinstance(v, float) and not math.isfinite(v)) else ""
    return str(v)


NUMERIC_TYPES = {"NUMBER", "DECIMAL", "NUMERIC", "INT", "INTEGER", "BIGINT", "SMALLINT", "TINYINT",
                 "BYTEINT", "FLOAT", "FLOAT4", "FLOAT8", "DOUBLE", "REAL"}
_TS_RE = re.compile(r"^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?$", re.A)
IGNORABLE = {"UPDATED_AT", "CREATED_AT", "LOAD_ID", "LOAD_TS", "SRC_FILE", "LOADED_BY"}


def _snap_day(d: datetime) -> date:
    return (d + timedelta(hours=12)).date()


def _snap_min(d: datetime) -> datetime:
    base = d.replace(second=0, microsecond=0)
    return base + timedelta(minutes=1) if (d - base) >= timedelta(seconds=30) else base


def _run_upload(buf: bytes, file_name: str, user_name, load_id, xlsb: bool):
    """Steps 1-4 of masterData.js handleUpload. Returns the success body; raises on refusal."""
    started_ms = None  # noqa: F841 (kept for symmetry; the caller times the request)
    headers, rows, sheet_name = parse_buffer(buf, file_name)
    if not headers:
        raise BadRequest("The file has no header row.")
    if not rows:
        raise BadRequest("The file has a header but no data rows.")

    bronze_info = sfdb.columns_of("AKS_BRONZE", SPEC["bronze"])
    bronze_cols = [x["COLUMN_NAME"].upper() for x in bronze_info]
    bronze_set = set(bronze_cols)
    bronze_type = {x["COLUMN_NAME"].upper(): str(x["DATA_TYPE"] or "").upper() for x in bronze_info}

    mapped = list(headers)                         # the slug declares no headerAlias
    use_idx, use_cols = [], []
    for i, h in enumerate(mapped):
        if h in bronze_set and h not in use_cols:
            use_idx.append(i)
            use_cols.append(h)
    if not use_cols:
        raise BadRequest(
            f"None of the file's columns match {SPEC['bronze']}. "
            f"File has: {', '.join(mapped[:15])}. "
            f"Table expects: {', '.join([x for x in bronze_cols if x not in ('LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY')][:15])}")

    unmatched = [(h, headers[i]) for i, h in enumerate(mapped) if h and h not in use_cols and h not in IGNORABLE]
    if unmatched:
        spare = [b for b in bronze_cols if b not in use_cols and b not in
                 ("LOAD_ID", "LOAD_TS", "SRC_FILE", "LOADED_BY", "CREATED_AT", "UPDATED_AT")]
        raise BadRequest(
            f"Upload rejected -- {len(unmatched)} column(s) in the file do not exist in "
            f"{SPEC['bronze']} and would have loaded as blank: {', '.join(chr(34) + o + chr(34) for _, o in unmatched)}. "
            + (f"Unused table column(s): {', '.join(spare)}. " if spare else "")
            + "Rename the header(s) to match, or download a fresh sample file.")

    key_cols = [k.upper() for k in SPEC["key"]]
    missing = [k for k in key_cols if k not in use_cols]
    if missing:
        raise BadRequest(
            f"The file is missing key column(s) {', '.join(missing)}, which {C['logical']} "
            f"is keyed on ({', '.join(SPEC['key'])}). Add them and re-upload.")

    now = datetime.now()                            # the Node clock: local (IST) wall time
    audit = [(c, v) for c, v in (("LOAD_ID", load_id), ("LOAD_TS", now), ("SRC_FILE", file_name),
                                 ("LOADED_BY", user_name)) if c in bronze_set]
    load_cols = use_cols + [c for c, _ in audit]
    audit_vals = [v for _, v in audit]

    bad = []

    def reject(row_no, col, v, want):
        if len(bad) < 12:
            bad.append(f'row {row_no}: {col} = "{js_string(v)}" (expected {want})')
        return None

    def coerce(v, col, row_no):
        if v is None:
            return None
        t = bronze_type.get(col) or "TEXT"
        is_dt = t == "DATE" or t.startswith("TIMESTAMP")
        if xlsb and is_dt and isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0:
            v = _EXCEL_EPOCH + timedelta(days=float(v))     # SheetJS cellDates gives a Date here
        if C["naBlank"] and (is_dt or t in NUMERIC_TYPES) and js_trim(js_string(v)).upper() in NA_TOKENS:
            return None
        if C["naBlank"] and is_dt and not isinstance(v, datetime) and js_to_number(js_string(v)) == 0:
            return None
        if t == "DATE":
            if isinstance(v, datetime):
                return _snap_day(v).isoformat()
            iso = normalize_date(v)
            if not iso or not is_real_date(iso):
                return reject(row_no, col, v, "a real date: DD-MMM-YYYY, DD-MM-YYYY or YYYY-MM-DD")
            return iso
        if t.startswith("TIMESTAMP"):
            if isinstance(v, datetime):
                return _snap_min(v).strftime("%Y-%m-%d %H:%M:%S")
            s = js_trim(js_string(v))
            if _TS_RE.match(s):
                return s.replace("T", " ", 1)
            iso = normalize_date(s)
            if not iso:
                return reject(row_no, col, v, "a timestamp: YYYY-MM-DD HH:MM:SS")
            return iso
        if t in NUMERIC_TYPES:
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                return v if math.isfinite(v) else reject(row_no, col, v, "a number")
            s = js_trim(js_string(v)).replace(",", "")
            n = js_to_number(s)
            if s == "":
                return None
            if n is None or (isinstance(n, float) and not math.isfinite(n)):
                return reject(row_no, col, v, "a number")
            return n
        return v

    data_rows = []
    for ri, r in enumerate(rows):
        vals = [coerce(clean_cell(r[i] if i < len(r) else None), use_cols[k], ri + 2)
                for k, i in enumerate(use_idx)]
        data_rows.append(vals + audit_vals)

    if bad:
        many = len(bad) >= 12
        raise BadRequest(
            f"Upload rejected -- {'at least 12' if many else len(bad)} cell(s) do not match the "
            f"column type in {SPEC['bronze']}. Nothing was loaded. "
            f"{'; '.join(bad)}{' ... (first 12 shown)' if many else ''}")

    vbad = []

    def vpush(m):
        if len(vbad) < 12:
            vbad.append(m)

    key_idx = [use_cols.index(k) for k in key_cols]
    seen = {}
    for ri, row in enumerate(data_rows):
        row_no = ri + 2
        parts = ["" if row[i] is None else js_trim(js_string(row[i])) for i in key_idx]
        if any(p == "" for p in parts):
            vpush(f"row {row_no}: {' / '.join(key_cols)} is blank")
            continue
        k = " ".join(parts).upper()
        if k in seen:
            vpush(f"row {row_no}: {', '.join(key_cols)} = {', '.join(parts)} -- already used on row {seen[k]}")
        else:
            seen[k] = row_no
    if vbad:
        raise BadRequest(
            f"Upload rejected -- the file repeats or omits its key ({', '.join(SPEC['key'])}), which must "
            f"be unique on every row. Nothing was loaded. {'; '.join(vbad)}"
            f"{' ... (first 12 shown)' if len(vbad) >= 12 else ''}")

    vocab = C["values"]
    for col, allowed in vocab.items():
        if col not in use_cols:
            continue
        ci = use_cols.index(col)
        ok = {a.upper() for a in allowed}
        offenders = {}
        for ri, row in enumerate(data_rows):
            raw = row[ci]
            if raw is None or js_trim(js_string(raw)) == "":
                continue
            v = js_trim(js_string(raw)).upper()
            if v not in ok and v not in offenders:
                offenders[v] = ri + 2
        for v, row_no in offenders.items():
            pre = [a for a in allowed if a.upper().startswith(v) or v.startswith(a.upper())]
            near = pre if pre else [a for a in allowed if edit_distance(v, a.upper()) <= 2]
            vpush(f'row {row_no}: {col} = "{v}"' + (f" -- did you mean {' or '.join(near)}?" if near else ""))
        if len(vbad) >= 12:
            break
    if vbad:
        listed = [col for col in vocab if col in use_cols]
        many = len(vbad) >= 12
        raise BadRequest(
            f"Upload rejected -- {'at least 12' if many else len(vbad)} value(s) are not ones "
            f"{SPEC['silver']} accepts. Nothing was loaded. {'; '.join(vbad)}"
            f"{' ... (first 12 shown)' if many else ''}. "
            f"Allowed: {'; '.join(f'{col} = ' + ' / '.join(vocab[col]) for col in listed)}.")

    # ── 3. COPY INTO Bronze. Warehouse as bulkLoad picks it: a small file on the interactive one.
    import os
    out_rows = [[csv_cell(v) for v in r] for r in data_rows]
    approx = sum(len(x or "") + 1 for r in out_rows for x in r)
    small = int(os.getenv("AKS_SF_SMALL_LOAD_BYTES") or 8 * 1024 * 1024)
    wh = os.getenv("AKS_SF_LOAD_WAREHOUSE") or (sfdb.READ_WH if approx <= small else "AKS_WH_L")
    load = sfdb.write_rows(BRONZE_FQ, [qid(c) for c in load_cols], out_rows, warehouse=wh)
    rows_loaded = load["rows_loaded"]

    # ── 4. promote to Silver, synchronously, scoped to this load ──
    try:
        report = promote.promote(C["logical"], load_id=load_id, by=user_name, loaded_cols=use_cols)
        promote_id = ops.promote_log(report, triggered_by="upload", load_id=load_id, operator=user_name)
    except Exception as perr:  # noqa: BLE001
        prep = getattr(perr, "report", None)
        promote_id = ops.promote_log(prep or {"table": C["logical"]}, triggered_by="upload", load_id=load_id,
                                     operator=user_name, status="FAILED", error=str(perr))
        e = UploadFailure(str(perr), 422)
        e.report = prep
        e.promote_id = promote_id
        raise e
    return {"rows": len(rows), "rows_loaded": rows_loaded, "promote_id": promote_id, "report": report,
            "sheet": sheet_name, "use_cols": use_cols, "mapped": mapped}


class UploadFailure(Exception):
    def __init__(self, msg, status):
        super().__init__(msg)
        self.status = status
        self.report = None
        self.promote_id = None


# ── POST /mis-store-master — upload ─────────────────────────────────────────────────────────
@router.post(f"/{SLUG}")
async def upload(request: Request, user: dict = Depends(require_permission(PERM_UPLOAD))):
    from starlette.datastructures import UploadFile as _UF
    import anyio
    form = await request.form()
    f = form.get("file")
    if not isinstance(f, _UF):
        return JsJSONResponse({"error": 'No file uploaded (field name must be "file")'}, status_code=400)
    _cap = 50 * 1024 * 1024                     # a store master is a few hundred KB; never read more than this
    buf = await f.read(_cap + 1)
    if len(buf) > _cap:
        return JsJSONResponse({"error": "File too large (50 MB max)"}, status_code=413)
    file_name = f.filename
    user_name = user.get("username") or None
    started = time.time()
    load_id = await anyio.to_thread.run_sync(lambda: ops.upload_start(
        logical_table=C["logical"], module="master_data", file_name=file_name,
        file_bytes=len(buf), uploaded_by=user_name))
    xlsb = False
    if buf[:2] == b"PK" and not re.search(r"\.csv$", file_name or "", re.I):
        import zipfile
        try:
            with zipfile.ZipFile(io.BytesIO(buf)) as z:
                xlsb = "xl/workbook.bin" in [n.lower() for n in z.namelist()]
        except zipfile.BadZipFile:
            pass
    try:
        out = await anyio.to_thread.run_sync(lambda: _run_upload(buf, file_name, user_name, load_id, xlsb))
    except Exception as err:  # noqa: BLE001
        await anyio.to_thread.run_sync(lambda: ops.upload_finish(
            load_id, status="FAILED", error=str(err), started_ms=int(started * 1000)))
        status = getattr(err, "status", None) or 500
        if status >= 500:
            log.exception("[mis-store-master] upload failed")
        body = {"error": str(err), "loadId": load_id}
        if getattr(err, "report", None):
            body["report"] = err.report
        if getattr(err, "promote_id", None):
            body["promoteId"] = err.promote_id
        sfqid = getattr(err, "sfqid", None)
        if sfqid:
            body["sfqid"] = sfqid
        return JsJSONResponse(body, status_code=status)

    await anyio.to_thread.run_sync(lambda: ops.upload_finish(
        load_id, status="SUCCESS", rows_parsed=out["rows"], rows_loaded=out["rows_loaded"],
        promote_id=out["promote_id"], started_ms=int(started * 1000)))
    report = out["report"]
    preserved = report.get("preservedColumns") or []
    n = out["rows_loaded"]
    return {
        "success": True,
        "message": f"{n} row(s) loaded and promoted to Silver."
                   + (f" {len(preserved)} column(s) not in the file were left unchanged on those rows."
                      if preserved else ""),
        "rowsProcessed": n,
        "rowsInserted": n,
        "aks": {
            "loadId": load_id, "promoteId": out["promote_id"], "sheetName": out["sheet"],
            "columnsMatched": len(out["use_cols"]),
            "columnsIgnored": [h for h in out["mapped"] if h not in out["use_cols"]],
            "columnsPreserved": preserved,
            "bronze": report["bronze"], "silver": report["silver"], "mode": report["mode"],
            "sourceRows": report["sourceRows"], "silverRowsAfter": report["silverRowsAfter"],
            "replacedScopes": report.get("replacedScopes"),
            "assertions": report["assertions"],
            "ms": int((time.time() - started) * 1000),
        },
    }


# ── DELETE /mis-store-master — truncate Silver AND Bronze ───────────────────────────────────
@router.delete(f"/{SLUG}")
def delete_all(user: dict = Depends(require_permission(PERM_DELETE))):
    n = int(_scalar(f"SELECT COUNT(*) FROM {SILVER_FQ}") or 0)
    # Node's sf.batch: both statements in order on one connection (not a transaction).
    with sfdb.session(warehouse=RWH) as conn:
        sfdb.execute(f"DELETE FROM {SILVER_FQ}", conn=conn)
        sfdb.execute(f"DELETE FROM {BRONZE_FQ}", conn=conn)
    return {"success": True, "message": C["del"]["message"], "deleted": n}
