"""MIS -> Plans -> Day Wise Festival Split - ST-MJ (/api/mis-fest-split).
Port of mis-service/src/routes/akash/festSplit.js.

SOURCE, READ AS IS: V2RETAIL.PULSE.PLN_FEST_SPLIT - the stored copy of PULSE.V_PLN_FEST_SPLIT
kept by V2Pulse's SP_REFRESH_PLN_FEST_SPLIT. Nothing is created or written here.
Grain: store x maj-cat x month x STATUS (FESTIVAL / NON-FESTIVAL). Every request rolls it up to
the levels the page asks for, with Pulse's measure rules: DAYS = MAX, plan columns = SUM,
D GROWTH % = SUM(GR_FD)/SUM(GR_ND)-1, FEST SHARE % = festival plan / month plan.
"""
import os
import tempfile
import threading
import time

import xlsxwriter
from fastapi import APIRouter, Depends, Request
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask

from .common import esc, json_param, parallel, parse_int, q, q1
from .jsjson import JsRouter, to_js
from .security import require_permission

router = JsRouter()

# Its own page module since 03-Dec-2026 (was Plan Live 360's).
PERM = "sfwg_mis_fest_split:view"
PERM_EXPORT = "sfwg_mis_fest_split:export"
T = "V2RETAIL.PULSE.PLN_FEST_SPLIT"

# Levels: key -> group column, optional name column, sort expression, label.
DIMS = {
    "MONTH": {"col": "MONTH_YEAR", "ord": "MIN(MONTH_ID)", "label": "MONTH-YEAR"},
    "FY": {"col": "FY", "label": "FY"},
    "ZONE": {"col": "ZONE", "label": "ZONE"},
    "REG": {"col": "REG", "label": "REGION"},
    "STATE": {"col": "STATE", "label": "STATE"},
    "CLUSTER": {"col": "CLUSTER", "label": "CLUSTER"},
    "RDC": {"col": "RDC_CD", "name": "RDC_NM", "label": "RDC"},
    "ST": {"col": "ST_CD", "name": "ST_NM", "label": "ST-NM"},
    "ST_TYP": {"col": "ST_TYP", "label": "ST TYPE"},
    "OLD_NEW": {"col": "OLD_NEW", "label": "OLD / NEW"},
    "SEG": {"col": "SEG", "label": "SEGMENT"},
    "DIV": {"col": "DIV", "label": "DIVISION"},
    "SUB_DIV": {"col": "SUB_DIV", "label": "SUB-DIVISION"},
    "MAJ_CAT": {"col": "MAJ_CAT", "label": "MAJ-CAT"},
    "SSN": {"col": "SSN", "ord": "MIN(SSN_START)", "label": "SEASON"},
    "SSN_PERIOD": {"col": "SSN_PERIOD", "ord": "MIN(SSN_START)", "label": "SSN PERIOD"},
    "STATUS": {"col": "STATUS", "ord": "MIN(STATUS_ORD)", "label": "STATUS"},
    "FESTIVAL": {"col": "FESTIVAL_NAME", "label": "FESTIVAL-NAME"},
}


def _pct(num, den, minus=False):
    return f"(SUM({num}) / NULLIF(SUM({den}), 0){' - 1' if minus else ''}) * 100"


# Measures, as Pulse defines them. fmt: q = qty, v = value (Rs, scaled by the page), d = decimal, p = %.
MEAS = [
    {"id": "DAYS", "label": "DAY", "fmt": "q", "sql": "MAX(DAYS)"},
    {"id": "BGT_Q", "label": "BGT Q", "fmt": "q", "sql": "SUM(BGT_STR_SALE_Q)"},
    {"id": "BGT_V", "label": "BGT V", "fmt": "v", "sql": "SUM(BGT_STR_SALE_V)"},
    {"id": "AVG_BGT_Q", "label": "AVG BGT SALE Q", "fmt": "d", "sql": "SUM(AVG_BGT_SALE_Q)"},
    {"id": "AVG_BGT_V", "label": "AVG BGT SALE V", "fmt": "d", "sql": "SUM(AVG_BGT_SALE_V)"},
    {"id": "SSN_SALE_Q", "label": "SSN SALE Q", "fmt": "q", "sql": "SUM(SSN_SALE_Q)"},
    {"id": "SSN_SALE_V", "label": "SSN SALE V", "fmt": "v", "sql": "SUM(SSN_SALE_V)"},
    {"id": "SSN_AVG_Q", "label": "SSN AVG Q", "fmt": "d", "sql": "SUM(SSN_AVG_Q)"},
    {"id": "SSN_AVG_V", "label": "SSN AVG V", "fmt": "d", "sql": "SUM(SSN_AVG_V)"},
    {"id": "DG_Q", "label": "D GROWTH % Q", "fmt": "p", "sql": _pct("GR_FD_Q", "GR_ND_Q", True)},
    {"id": "DG_V", "label": "D GROWTH % V", "fmt": "p", "sql": _pct("GR_FD_V", "GR_ND_V", True)},
    # Off by default (Columns picker), as in Pulse.
    {"id": "FEST_DAYS", "label": "FESTIVAL DAYS", "fmt": "q", "sql": "MAX(FEST_DAYS)", "extra": True},
    {"id": "NF_DAYS", "label": "NON-FESTIVAL DAYS", "fmt": "q", "sql": "MAX(NF_DAYS)", "extra": True},
    {"id": "FEST_Q", "label": "FESTIVAL SALE Q", "fmt": "q", "sql": "SUM(FEST_Q)", "extra": True},
    {"id": "NF_Q", "label": "NON-FESTIVAL SALE Q", "fmt": "q", "sql": "SUM(NF_Q)", "extra": True},
    {"id": "FEST_SH_Q", "label": "FEST SHARE % Q", "fmt": "p", "sql": _pct("FEST_Q", "BGT_STR_SALE_Q"), "extra": True},
    {"id": "FEST_V", "label": "FESTIVAL SALE V", "fmt": "v", "sql": "SUM(FEST_V)", "extra": True},
    {"id": "NF_V", "label": "NON-FESTIVAL SALE V", "fmt": "v", "sql": "SUM(NF_V)", "extra": True},
    {"id": "FEST_SH_V", "label": "FEST SHARE % V", "fmt": "p", "sql": _pct("FEST_V", "BGT_STR_SALE_V"), "extra": True},
    {"id": "STORES", "label": "STORES", "fmt": "q", "sql": "COUNT(DISTINCT ST_CD)", "extra": True},
]
MEAS_SQL = ", ".join(f'{m["sql"]} AS "{m["id"]}"' for m in MEAS)


def dims_of(raw):
    out = []
    for s in str(raw or "").split(","):
        k = s.strip().upper()
        if k in DIMS and k not in out:
            out.append(k)
    return out[:12]


def where_of(raw_filters):
    """filters = JSON {DIMKEY: [values]} ; '' matches NULL."""
    f = json_param(raw_filters) if isinstance(raw_filters, (str, type(None))) else (raw_filters or {})
    if not isinstance(f, dict):
        f = {}
    parts = []
    for k, vals in f.items():
        d = DIMS.get(k)
        if not d or not isinstance(vals, list) or not vals:
            continue
        named = [f"'{esc(v, 200)}'" for v in [v for v in vals if v != "" and v is not None][:5000]]
        ors = []
        if named:
            ors.append(f"{d['col']} IN ({', '.join(named)})")
        if any(v == "" or v is None for v in vals):
            ors.append(f"{d['col']} IS NULL")
        if ors:
            parts.append(f"({' OR '.join(ors)})")
    return f"WHERE {' AND '.join(parts)}" if parts else ""


def _select_dims(dims):
    sel, grp, ord_ = [], [], []
    for i, k in enumerate(dims):
        d = DIMS[k]
        sel.append(f'{d["col"]} AS "{k}"')
        grp.append(d["col"])
        if d.get("name"):
            sel.append(f'MAX({d["name"]}) AS "{k}__NM"')
        sel.append(f'{d.get("ord") or "MIN(" + d["col"] + ")"} AS "_O{i}"')
        ord_.append(f'"_O{i}" NULLS LAST')
    return sel, grp, ord_


def _num(v):
    return None if v is None else to_js(v)


def clean(row, dims):
    out = {}
    for k in dims:
        v = row.get(k) if row else None
        out[k] = None if v is None else (to_js(v) if not isinstance(v, str) else v)
        if out[k] is not None and not isinstance(out[k], str):
            out[k] = str(out[k])
        if DIMS[k].get("name"):
            out[f"{k}__NM"] = row.get(f"{k}__NM") if row else None
    for m in MEAS:
        out[m["id"]] = _num(row.get(m["id"])) if row else None
    return out


def grouped_sql(dims, where, sort=None, dir_=None, limit=None, offset=None):
    sel, grp, ord_ = _select_dims(dims)
    sort_by = (f'"{sort}" {"DESC" if dir_ == "DESC" else "ASC"} NULLS LAST, '
               if any(m["id"] == sort for m in MEAS) or sort in dims else "")
    return (f"SELECT {', '.join([*sel, MEAS_SQL])} FROM {T} {where}\n"
            f"          {('GROUP BY ' + ', '.join(grp)) if grp else ''}\n"
            f"          {('ORDER BY ' + sort_by + ', '.join(ord_)) if grp else ''}\n"
            f"          {('LIMIT ' + str(limit) + ' OFFSET ' + str(offset or 0)) if limit else ''}")


_meta_cache: dict | None = None
_meta_lock = threading.Lock()


def _iso_utc(v):
    """new Date(x).toISOString() of the stored LOADED_AT."""
    if v is None:
        return None
    from datetime import timezone
    if v.tzinfo is None:
        # NTZ: the Node driver read it as the wall time of the process (TZ=Asia/Kolkata).
        import pytz
        v = pytz.timezone("Asia/Kolkata").localize(v)
    v = v.astimezone(timezone.utc)
    return f"{v:%Y-%m-%dT%H:%M:%S}.{v.microsecond // 1000:03d}Z"


@router.get("/meta")
def meta(user: dict = Depends(require_permission(PERM))):
    global _meta_cache
    head = q1(f"SELECT MAX(LOADED_AT) AS L, COUNT(*) AS N FROM {T}")
    loaded = _iso_utc(head["L"]) if head else None
    with _meta_lock:
        if not _meta_cache or _meta_cache["loaded"] != loaded:
            keys = ["MONTH", "FY", "ZONE", "REG", "STATE", "RDC", "ST", "ST_TYP", "OLD_NEW", "SEG", "DIV",
                    "SUB_DIV", "MAJ_CAT", "SSN", "SSN_PERIOD", "STATUS", "FESTIVAL"]

            def lister(k):
                d = DIMS[k]
                return lambda: q(f"""SELECT {d['col']} AS V, {('MAX(' + d['name'] + ')') if d.get('name') else 'NULL'} AS N, {d.get('ord') or 'MIN(' + d['col'] + ')'} AS O
                       FROM {T} GROUP BY {d['col']} ORDER BY O NULLS LAST, V LIMIT 5000""")
            lists = parallel(*[lister(k) for k in keys])
            values = {}
            for k, rows in zip(keys, lists):
                vals = []
                for r in rows:
                    v = r["V"]
                    sv = "" if v is None else (v if isinstance(v, str) else str(to_js(v)))
                    vals.append({"value": sv,
                                 "label": "(blank)" if v is None else (f"{sv} · {r['N']}" if r["N"] else sv)})
                values[k] = vals
            _meta_cache = {"loaded": loaded, "values": values}
        values = _meta_cache["values"]
    return {
        "loaded": loaded, "rows": int(head["N"] or 0) if head else 0, "source": T,
        "dims": [{"key": k, "label": d["label"], "named": bool(d.get("name"))} for k, d in DIMS.items()],
        "measures": [{"id": m["id"], "label": m["label"], "fmt": m["fmt"], "extra": bool(m.get("extra"))} for m in MEAS],
        "values": values,
    }


@router.get("/rows")
def rows(request: Request, user: dict = Depends(require_permission(PERM))):
    qs = request.query_params
    dims = dims_of(qs.get("dims"))
    where = where_of(qs.get("filters"))
    limit = min(2000, max(1, parse_int(qs.get("limit")) or 200))
    page = max(1, parse_int(qs.get("page")) or 1)
    dir_ = "DESC" if str(qs.get("dir") or "").upper() == "DESC" else "ASC"
    t0 = time.monotonic()

    count_sql = (f"SELECT COUNT(*) AS N FROM (SELECT 1 FROM {T} {where} GROUP BY "
                 f"{', '.join(DIMS[k]['col'] for k in dims)})") if dims else None
    data_rows, total, cnt = parallel(
        lambda: q(grouped_sql(dims, where, qs.get("sort"), dir_, limit, (page - 1) * limit)),
        lambda: q1(grouped_sql([], where)),
        lambda: q1(count_sql) if count_sql else {"N": 1},
    )
    data = [clean(r, dims) for r in data_rows]

    subtotals = None
    if qs.get("subtotal") == "1" and len(dims) > 1 and data:
        k = dims[0]
        vals = list(dict.fromkeys(r[k] if r[k] is not None else "" for r in data))
        f = json_param(qs.get("filters") or "{}")
        if not isinstance(f, dict):
            f = {}
        w2 = where_of({**f, k: vals})
        subtotals = [clean(r, [k]) for r in q(grouped_sql([k], w2))]
    return {"dims": dims, "data": data, "total": clean(total or {}, []), "count": int((cnt or {}).get("N") or 0),
            "page": page, "limit": limit, "subtotals": subtotals, "ms": int((time.monotonic() - t0) * 1000)}


@router.get("/export")
def export(request: Request, user: dict = Depends(require_permission(PERM_EXPORT))):
    qs = request.query_params
    dims = dims_of(qs.get("dims"))
    where = where_of(qs.get("filters"))
    want = [x for x in str(qs.get("measures") or "").split(",") if x]
    meas = [m for m in MEAS if m["id"] in want] if want else [m for m in MEAS if not m.get("extra")]
    data_rows, total = parallel(lambda: q(grouped_sql(dims, where, limit=1048000)),
                                lambda: q1(grouped_sql([], where)))

    fd, path = tempfile.mkstemp(suffix=".xlsx")
    os.close(fd)
    wb = xlsxwriter.Workbook(path, {"constant_memory": True})
    ws = wb.add_worksheet("FESTIVAL SPLIT")
    ws.freeze_panes(1, 0)
    hdr = wb.add_format({"bold": True, "bg_color": "#DCEFFA"})
    tot_fmt = {"bold": True, "bg_color": "#FFF3CD"}
    cols = []                                   # (header, key, width, numfmt)
    for k in dims:
        if DIMS[k].get("name"):
            cols.append(("ST-CD" if k == "ST" else f"{DIMS[k]['label']} CODE", k, 10, None))
        cols.append((DIMS[k]["label"], f"{k}__NM" if DIMS[k].get("name") else k, 40 if k == "FESTIVAL" else 14, None))
    for m in meas:
        cols.append((m["label"], m["id"], 15,
                     '0.0"%"' if m["fmt"] == "p" else "#,##0" if m["fmt"] == "q" else "#,##0.00"))
    body_fmts = [wb.add_format({"num_format": c[3]}) if c[3] else None for c in cols]
    tot_fmts = [wb.add_format({**tot_fmt, **({"num_format": c[3]} if c[3] else {})}) for c in cols]
    for i, c in enumerate(cols):
        ws.set_column(i, i, c[2], body_fmts[i])
        ws.write(0, i, c[0], hdr)

    tot = clean(total or {}, [])
    if dims:
        tot[f"{dims[0]}__NM" if DIMS[dims[0]].get("name") else dims[0]] = "TOTAL"
    for i, c in enumerate(cols):
        v = tot.get(c[1])
        ws.write(1, i, v, tot_fmts[i]) if v is not None else ws.write_blank(1, i, None, tot_fmts[i])
    for rn, r in enumerate(data_rows, start=2):
        row = clean(r, dims)
        for i, c in enumerate(cols):
            v = row.get(c[1])
            if v is not None:
                ws.write(rn, i, v, body_fmts[i])
    wb.close()
    return FileResponse(path, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        headers={"Content-Disposition": 'attachment; filename="DAY_WISE_FESTIVAL_SPLIT.xlsx"'},
                        background=BackgroundTask(os.unlink, path))
