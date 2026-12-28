"""
Snowflake MIS — VARIANT ARTICLE PO PENDING (mounted at /sf-var-po-pend).

The user's PO-PENDING sheet (PR-PO-FORMAT-NEW.xlsb), and nothing else on it:

    STORE_NM | STORE CODE | PO NUMBER | PO DOCUMENT DATE | PO DELIVERY DATE | VAR-ARTICLE
        || CM-TOTAL-PO-RAISED-QTY | CM-TOTAL-PO-RAISED-VAL | CM-DEL-PEND-PO-QTY | CM-DEL-PEND-PO-VAL

ITS OWN TAB over the PO Variant Article's table - BRONZE.ST_VAR_PO (db-scripts/515/517), loaded by
that page's Load from proc. No table, proc or load of its own: the same PO line can never show two
different pendings on two pages.

THE ROWS, as the user signed off (2026-10-26):
    * every ARTICLE PO type the table holds (all but STO ZSTO/ZUB1 and service ZSER)
    * only lines STILL PENDING - PEND_QTY > 0, EKPO-MENGE - EKET-WEMNG exactly as the field map
      (0 when delivery-complete), as at the table's load
    * raised on or before the To date (PO date = EKKO-BEDAT)
    * DUE BY THE END OF CM+15 (EKET-EINDT <= last day of the 15th month after the To date's)

THE MONTH-WISE COLUMNS (2026-11-10, user: "month wise pending PO Q V", "overdue separately"):
pending qty / val per block - OVERDUE (due before the 1st of the To date's month, still open), CM
(due in the To date's month, 1st to month end), CM+1 .. CM+15 (the picked ones) - then the TOTAL
block of four over them. Calendar months since 2026-11-23 (was: overdue = due before the To date).
Example, To date 10-Nov-26: due 15-Sep -> OVERDUE, due 31-Oct -> OVERDUE, due 05-Nov -> CM,
due 25-Nov -> CM, due 05-Dec -> CM+1.

THE COLUMNS (2026-10-27, user: "consider next 12 months as well", month-wise blocks; 15 months since 2026-12-28): one block per
EKET delivery month - CM (overdue + this month), then CM+1 .. CM+15 - and a TOTAL block over the
blocks shown. `months` picks which of CM+1..CM+15 are shown (default all fifteen); a line due in a
month not picked is left out of the rows too, so TOTAL is always the sum of what is on screen.

    <B>-TOTAL-PO-RAISED-QTY / VAL   EKPO-MENGE / EKPO-NETWR of the block's lines
    <B>-DEL-PEND-PO-QTY / VAL       MENGE - WEMNG / that x NETPR / PEINH
    TOTAL-PO-RAISED-QTY / VAL, TOTAL-DEL-PEND-PO-QTY / VAL   the same over every block shown

The default grain is the sheet's: one row per store x PO x variant (with its two dates). The grain
may drop any of the six to roll the four numbers up (store x article, store only, ...) and ADD the
store / product master hierarchy (SM_*, PM_*, MAJ_CAT, SEG ...) after them.
Filters reach the whole PO vocabulary of sf_var_po (PO_TYPE, PO_STATUS, VENDOR_NAME, the product and
store masters) - the GRC columns excepted, this sheet has no receipts.
"""
import logging
import time
from datetime import date, timedelta

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from typing import Optional

from . import sf_var_combined as base
from . import sf_var_po as po

logger = logging.getLogger(__name__)
router = APIRouter()

# (output column, the sf_var_po dimension it is) - the sheet's six, in the sheet's order.
SHEET_DIMS = [
    ("STORE_NM", "SM_ST_NM"),
    ("STORE CODE", "ST_CD"),
    ("PO NUMBER", "PO_NUMBER"),
    ("PO DOCUMENT DATE", "PO_DATE"),
    ("PO DELIVERY DATE", "DELIVERY_DATE"),
    ("VAR-ARTICLE", "ARTICLE_NUMBER"),
]
DIM_SRC = dict(SHEET_DIMS)
DIM_KEYS = [k for k, _s in SHEET_DIMS]
# The four numbers of a block: (suffix, source column).
BLOCK_NUMS = [("TOTAL-PO-RAISED-QTY", "PO_QTY"), ("TOTAL-PO-RAISED-VAL", "PO_VAL"),
              ("DEL-PEND-PO-QTY", "PEND_QTY"), ("DEL-PEND-PO-VAL", "PEND_VAL")]
# Delivery-month blocks after CM: CM+1 .. CM+15.
MAX_MONTHS = 15
ALL_MONTHS = list(range(1, MAX_MONTHS + 1))
TOTAL_COLS = ["TOTAL-PO-RAISED-QTY", "TOTAL-PO-RAISED-VAL", "TOTAL-DEL-PEND-PO-QTY",
              "TOTAL-DEL-PEND-PO-VAL"]


OVERDUE = -1                       # PEND_BAND of a line due before the 1st of the To date's month


def block_name(k):
    return "OVERDUE" if k == OVERDUE else "CM" if k == 0 else f"CM+{k}"


# The month-wise numbers (user 2026-11-10: "month wise pending PO Q V ... overdue separately"):
# pending qty and value per delivery block. TOTAL keeps all four.
BAND_NUMS = [("DEL-PEND-PO-QTY", "PEND_QTY"), ("DEL-PEND-PO-VAL", "PEND_VAL")]


def clean_months(months):
    """CM+k offsets to show, 1..15, sorted; absent = all fifteen, an empty list = CM only."""
    if months is None:
        return list(ALL_MONTHS)
    out = set()
    for m in months:
        try:
            k = int(m)
        except (TypeError, ValueError):
            continue
        if 1 <= k <= MAX_MONTHS:
            out.add(k)
    return sorted(out)


def measures(months=None):
    """[(output column, SQL over the scoped lines)]: pending qty / val for OVERDUE, CM and each
    picked CM+k (2026-11-10, replacing the TOTAL-only layout of 2026-10-29), then the TOTAL block
    of four over all of them."""
    out = []
    for k in [OVERDUE, 0] + clean_months(months):
        for suf, src in BAND_NUMS:
            out.append((f"{block_name(k)}-{suf}",
                        f"ROUND(SUM(IFF(t.PEND_BAND = {k}, t.{src}, 0)),2)"))
    for name, (_suf, src) in zip(TOTAL_COLS, BLOCK_NUMS):
        out.append((name, f"ROUND(SUM(t.{src}),2)"))
    return out


# Every column any request can carry - what a saved condition is checked against.
MEASURES = measures(ALL_MONTHS)
MEAS_SQL = dict(MEASURES)
# What a filter may name: the PO page's vocabulary less the receipts.
FILTER_DIMS = [d for d in po.ALL_DIMS if d not in po.GRC_DIMS]
# EXTRA columns the grain may carry after the sheet's six - the variant labels, the PO attributes
# and the whole store / product master hierarchy, by their sf_var_po names. Not the ones that ARE a
# sheet column under another name.
EXTRA_DIMS = [d for d in FILTER_DIMS if d not in set(DIM_SRC.values())]
EXTRA_GROUPS = [(g, [c for c in cols if c in EXTRA_DIMS]) for g, cols in po.DIM_GROUPS]
EXTRA_GROUPS = [(g, cols) for g, cols in EXTRA_GROUPS if cols]

MAX_LIMIT = 5_000
MAX_ROWS = 1_000_000
XLSX_MAX_ROWS = 1_048_575
_PARAMS_TTL_S = 10 * 60
_params_cache = {"at": 0.0, "data": None}


def cm_bounds(b):
    """(first, last) day of the To date's month - CM."""
    d = date.fromisoformat(b)
    first = d.replace(day=1)
    nxt = date(first.year + (first.month == 12), first.month % 12 + 1, 1)
    return first.isoformat(), (nxt - timedelta(days=1)).isoformat()


def month_end(b, k):
    """Last day of the k-th month after the To date's month."""
    d = date.fromisoformat(b).replace(day=1)
    y, m = divmod(d.month + k, 12)          # month index (0-based) of the month AFTER CM+k
    return (date(d.year + y, m + 1, 1) - timedelta(days=1)).isoformat()


def _scope(b, months=None):
    """The pending lines the sheet is about, in sf_var_po's row shape so its dimension SQL applies,
    plus PEND_BAND: -1 = OVERDUE (due BEFORE the 1st of the To date's month, any earlier month),
    0 = CM (due in the To date's month, 1st to month end), k = due in CM+k. Overdue, CM and the picked blocks are kept."""
    s, _e = cm_bounds(b)
    ks = clean_months(months)
    last = month_end(b, max(ks) if ks else 0)
    inner = po._branch("PO", [f"x.PO_DATE <= '{b}'::DATE",
                              f"x.DELIVERY_DATE <= '{last}'::DATE",
                              "x.PEND_QTY > 0"])
    # Calendar months (user, 23-Nov-2026: "previous month goes into overdue, and current month start
    # from 1st"): OVERDUE = due before the 1st of the To date's month, CM = that whole month. Was
    # overdue = due before the To date itself. DC Stock (dcStockLoc.js poSrcSql) uses the same cut.
    band = (f"IFF(s.DELIVERY_DATE < '{s}'::DATE, {OVERDUE}, "
            f"DATEDIFF('month', '{s}'::DATE, s.DELIVERY_DATE))")
    return (f"(SELECT s.*, {band} AS PEND_BAND FROM ({inner}) s "
            f"WHERE {band} IN ({', '.join(str(k) for k in [OVERDUE, 0] + ks)}))")


def clean_dims(requested):
    """The grain: the sheet's columns kept, in the SHEET's order, then any master / PO extras in the
    order they were picked. Unknown names are dropped."""
    want = [str(x).strip().upper() for x in (requested or [])]
    out = [k for k in DIM_KEYS if k.upper() in want]
    for d in want:
        if d in EXTRA_DIMS and d not in out:
            out.append(d)
    return out


def _dims(requested):
    if requested is None:
        return list(DIM_KEYS)
    out = clean_dims(requested)
    if not out:
        raise HTTPException(400, "Pick at least one column to group by")
    return out


def _filters(filters):
    """Only the dimensions this sheet can be filtered on; the rest of the contract is sf_var_po's."""
    return {k: v for k, v in (filters or {}).items() if str(k).strip().upper() in FILTER_DIMS}


class PendReq(BaseModel):
    group_by: Optional[list] = None        # the sheet's column names; default all six (line grain)
    filters: Optional[dict] = None         # {DIM: [values]} over sf_var_po's vocabulary
    conditions: Optional[list] = None      # [{field, op, value}] on the four numbers
    to_date: Optional[str] = None          # CM is this date's month; default today (IST)
    months: Optional[list] = None          # CM+k blocks to show, 1..15; default all fifteen
    search: Optional[str] = None
    page: int = 1
    limit: int = 200
    sort_col: Optional[str] = None
    sort_dir: Optional[str] = "asc"


def _build(req):
    dims = _dims(req.group_by)
    meas = measures(req.months)
    meas_sql = dict(meas)
    _a, b = po._anchor(None, req.to_date)
    need = {"sm": False, "pm": False}
    conds = po._filter_sql(_filters(req.filters), need) + po._search_sql(req.search, need)
    where = (" WHERE " + " AND ".join(conds)) if conds else ""

    cols, proj = [], []
    for k in dims:
        expr, sm, pm = po._dim_expr(DIM_SRC.get(k, k))
        need["sm"] = need["sm"] or sm
        need["pm"] = need["pm"] or pm
        cols.append(k)
        proj.append(f'{expr} AS "{k}"')
    for name, e in meas:
        cols.append(name)
        proj.append(f'{e} AS "{name}"')

    having = []
    for c in (req.conditions or []):
        field = str((c or {}).get("field") or "").strip()
        op = str((c or {}).get("op") or ">").strip()
        raw = (c or {}).get("value")
        if not field or raw in (None, ""):
            continue
        if op not in po._OPS:
            raise HTTPException(400, f"unknown operator '{op}'")
        if field not in meas_sql:
            raise HTTPException(400, f"'{field}' is not one of the sheet's numbers (is its month "
                                     f"block picked?)")
        try:
            val = float(raw)
        except (TypeError, ValueError):
            raise HTTPException(400, f"the condition on {field} needs a number, got '{raw}'")
        having.append(f"({meas_sql[field]}) {po._OPS[op]} {val}")
    having_sql = (" HAVING " + " AND ".join(having)) if having else ""

    grp = ", ".join(str(i + 1) for i in range(len(dims)))
    sc = str(req.sort_col or "")
    direction = "DESC" if str(req.sort_dir or "").lower() == "desc" else "ASC"
    dim_order = ", ".join(f'"{d}"' for d in dims)
    order = f'"{sc}" {direction} NULLS LAST, {dim_order}' if sc in cols else dim_order

    frm = f"FROM {_scope(b, req.months)} t{po._lookups(need)}{where}"
    body = f"{frm} GROUP BY {grp}{having_sql}"
    sql = f"SELECT {', '.join(proj)} {body} ORDER BY {order}"
    count_sql = f"SELECT COUNT(*) FROM (SELECT {', '.join(proj)} {body})"
    if having:
        tsel = ", ".join(f'SUM("{n}") AS "{n}"' for n, _e in meas)
        totals_sql = f"SELECT {tsel} FROM (SELECT {', '.join(proj)} {body})"
    else:
        tsel = ", ".join(f'{e} AS "{n}"' for n, e in meas)
        totals_sql = f"SELECT {tsel} {frm}"
    return sql, count_sql, totals_sql, cols, dims, b, [n for n, _e in meas]


@router.get("/params")
def pend_params(refresh: int = 0):
    if not refresh and _params_cache["data"] is not None \
            and (time.time() - _params_cache["at"]) < _PARAMS_TTL_S:
        return {**_params_cache["data"], "cached": True}
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(f"SELECT MAX(LOADED_AT), TO_VARCHAR(MAX(PO_DATE),'YYYY-MM-DD'), "
                    f"COUNT_IF(PEND_QTY > 0) FROM {po.TBL}")
        r = cur.fetchone() or []
    finally:
        conn.close()
    filter_groups = [{"label": g, "cols": [c for c in cols if c in FILTER_DIMS]}
                     for g, cols in po.DIM_GROUPS]
    out = {"table": po.TBL, "loadedAt": base._fmt_str(r[0]), "poTo": r[1],
           "openLines": int(r[2] or 0), "today": po._today(),
           "dims": DIM_KEYS,
           "extraGroups": [{"label": g, "cols": cols} for g, cols in EXTRA_GROUPS],
           "measures": [n for n, _e in MEASURES], "maxMonths": MAX_MONTHS,
           "filterGroups": [g for g in filter_groups if g["cols"]],
           "operators": list(po._OPS), "maxRows": MAX_ROWS}
    _params_cache["at"] = time.time()
    _params_cache["data"] = out
    return {**out, "cached": False}


@router.post("/result")
def pend_result(req: PendReq):
    page = max(1, int(req.page or 1))
    limit = max(1, min(int(req.limit or 200), MAX_LIMIT))
    sql, count_sql, totals_sql, cols, dims, b, num_cols = _build(req)
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(count_sql)
        total = int(cur.fetchone()[0] or 0)
        if total > MAX_ROWS:
            raise HTTPException(400, f"{total:,} rows - the page caps at {MAX_ROWS:,}. Narrow the "
                                     f"filters or group by fewer columns.")
        cur.execute(f"{sql} LIMIT {limit} OFFSET {(page - 1) * limit}")
        names = [c[0] for c in cur.description]
        rows = [[base._fmt_str(v) for v in r] for r in cur.fetchall()]
        totals = {}
        if total:
            cur.execute(totals_sql)
            tr = cur.fetchone() or []
            totals = {d[0]: base._f(v) for d, v in zip(cur.description, tr)}
    finally:
        conn.close()
    s, e = cm_bounds(b)
    ks = clean_months(req.months)
    return {"columns": names, "rows": rows, "total": total, "page": page, "limit": limit,
            "dims": dims, "numCols": num_cols, "totals": totals,
            "toDate": b, "cmFrom": s, "cmTo": e, "months": ks,
            "dueBy": month_end(b, max(ks) if ks else 0),
            "blocks": [{"block": block_name(OVERDUE), "month": None}]
                      + [{"block": block_name(k), "month": month_end(b, k)[:7]} for k in [0] + ks]}


class ValuesReq(BaseModel):
    dim: Optional[str] = None
    columns: Optional[list] = None         # folder dumps: the combinations that occur, with counts
    group_by: Optional[list] = None        # with count_grain: the sheet's grain (None = all six)
    count_grain: Optional[bool] = None     # counts = rows on the SHEET, not pending lines
    filters: Optional[dict] = None
    to_date: Optional[str] = None
    months: Optional[list] = None
    search: Optional[str] = None


def _pend_combos(cols, filters, to_date, months, grain=None, count_grain=False):
    """The combinations of `cols` among the sheet's own pending lines, with their line counts -
    under EVERY filter, the split columns' own included. A packed folder dump sizes its files off
    the counts (the Dump Scheduler's "Pack values into Excel-size files")."""
    for c in cols:
        if c not in FILTER_DIMS:
            raise HTTPException(400, f"cannot split on '{c}' here")
    _a, b = po._anchor(None, to_date)
    need = {"sm": False, "pm": False}
    conds = po._filter_sql(_filters(filters), need)
    exprs = []
    for c in cols:
        e, sm, pm = po._dim_expr(c)
        need["sm"] = need["sm"] or sm
        need["pm"] = need["pm"] or pm
        exprs.append(f"NVL(NULLIF({e},''),'(blank)')")
    # At the SHEET's grain when asked (count_grain): a grouped sheet has one row per grain tuple,
    # so a packed folder dump (Dump Scheduler "Pack values into Excel-size files") sizes its files
    # off COUNT(DISTINCT grain) - the rows each value becomes - not the PO lines behind them.
    count_sql = "COUNT(*)"
    if count_grain:
        gexprs = []
        for k in _dims(grain):
            e, sm, pm = po._dim_expr(DIM_SRC.get(k, k))
            need["sm"] = need["sm"] or sm
            need["pm"] = need["pm"] or pm
            gexprs.append(f"NVL(TO_VARCHAR({e}),'')")
        count_sql = f"COUNT(DISTINCT {', '.join(gexprs)})"
    order = ", ".join(str(i + 1) for i in range(len(cols)))
    where = (" WHERE " + " AND ".join(conds)) if conds else ""
    sql = (f"SELECT {', '.join(exprs)}, {count_sql} FROM {_scope(b, months)} t{po._lookups(need)}"
           f"{where} GROUP BY {order} ORDER BY {order}")
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(sql)
        rows = cur.fetchall()
    finally:
        conn.close()
    return {"columns": cols, "combos": [[base._fmt_str(v) for v in r[:-1]] for r in rows],
            "counts": [int(r[-1] or 0) for r in rows]}


@router.post("/values")
def pend_values(req: ValuesReq):
    """One filter dimension's values among the sheet's own lines, narrowed by the OTHER filters.
    With `columns` instead: the combinations that occur, with counts (folder dumps)."""
    cols = [str(c).strip().upper() for c in (req.columns or []) if str(c).strip()]
    if cols:
        return _pend_combos(cols, req.filters, req.to_date, req.months,
                            grain=req.group_by, count_grain=bool(req.count_grain))
    d = str(req.dim or "").strip().upper()
    if d not in FILTER_DIMS:
        raise HTTPException(400, f"cannot filter on '{d}' here")
    _a, b = po._anchor(None, req.to_date)
    others = {k: v for k, v in _filters(req.filters).items() if str(k).strip().upper() != d}
    need = {"sm": False, "pm": False}
    conds = po._filter_sql(others, need)
    expr, sm, pm = po._dim_expr(d)
    need["sm"] = need["sm"] or sm
    need["pm"] = need["pm"] or pm
    s = str(req.search or "").strip()
    if s:
        conds.append(f"UPPER(NVL({expr},'')) LIKE UPPER({base._q('%' + s + '%')})")
    where = (" WHERE " + " AND ".join(conds)) if conds else ""
    sql = (f"SELECT DISTINCT NVL(NULLIF({expr},''),'(blank)') V FROM {_scope(b, req.months)} t"
           f"{po._lookups(need)}{where} ORDER BY 1 LIMIT {po.MAX_VALUES + 1}")
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(sql)
        vals = [r[0] for r in cur.fetchall()]
    finally:
        conn.close()
    return {"dim": d, "values": vals[:po.MAX_VALUES], "truncated": len(vals) > po.MAX_VALUES,
            "cap": po.MAX_VALUES}


@router.post("/export")
def pend_export(req: PendReq, fmt: str = "xlsx"):
    """The whole selection with the sheet's own headers, one header row."""
    if fmt not in ("xlsx", "csv"):
        raise HTTPException(400, "fmt must be xlsx or csv")
    sql, count_sql, _t, cols, dims, b, _n = _build(req)
    conn = base._conn()
    cur = conn.cursor()
    if fmt == "csv":
        cur.execute(sql)
        from .sf_gandola import _stream_csv
        return _stream_csv(cur, list(cols), f"PO_PENDING_{b}.csv")

    import tempfile
    import os
    import xlsxwriter
    try:
        cur.execute(count_sql)
        total = int(cur.fetchone()[0] or 0)
        if total > XLSX_MAX_ROWS:
            raise HTTPException(400, f"{total:,} rows is past Excel's limit of {XLSX_MAX_ROWS:,} - "
                                     f"narrow the filters, or take it as CSV.")
        cur.execute(sql)
        fd, path = tempfile.mkstemp(suffix=".xlsx", prefix="po_pending_")
        os.close(fd)
        wb = xlsxwriter.Workbook(path, {"constant_memory": True, "use_zip64": True})
        ws = wb.add_worksheet("PO-PENDING")
        head_fmt = wb.add_format({"bold": True})
        for j, v in enumerate(cols):
            ws.write(0, j, v, head_fmt)
        ws.set_column(0, max(0, len(cols) - 1), 16)
        ws.freeze_panes(1, len(dims))
        r = 1
        while True:
            batch = cur.fetchmany(5000)
            if not batch:
                break
            for row in batch:
                for j, v in enumerate(row):
                    if v is not None:
                        ws.write(r, j, v)
                r += 1
        wb.close()
    finally:
        conn.close()

    def stream():
        try:
            with open(path, "rb") as fh:
                while True:
                    chunk = fh.read(1 << 20)
                    if not chunk:
                        break
                    yield chunk
        finally:
            try:
                os.remove(path)
            except OSError:
                pass

    return StreamingResponse(
        stream(), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="PO_PENDING_{b}.xlsx"'})
