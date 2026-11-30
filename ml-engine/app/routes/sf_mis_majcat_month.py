"""MIS -> MAJCAT Month MIS: the last N FULL months, one row per MAJ_CAT, months horizontal.

A fixed report (the business asked for one page with one download, not another builder): for every
MAJ_CAT, per calendar month,

    Sale Qty, Sale Value, GM Value     the MIS sale fact            (base.SALE_TBL)
    GRC Qty, GRC Value                 the MIS GRC source, NET      (base.GRC_TBL)

WHICH MONTHS. The window is always the N most recent COMPLETE months, ending on the last day of the
month before today, so it rolls forward by itself on the 1st and nobody edits a date. The running
month is deliberately left out - a part month next to full ones reads as a collapse.

THE SAME NUMBERS AS THE REST OF MIS.
  * MAJ_CAT is the LIVE product-master category, falling back to the stamp on the row - the same
    COALESCE the MIS report and the Sale Trend use, so a category re-mapped in the master moves its
    whole history with it.
  * GRC is a plain SUM: the reversing movements (102 / 122 / 123 / 161) already carry negative qty
    and value in the source (see base.GRC_SRC), so the sum IS the net receipt.

COST. One scan of ~18 months of the sale fact (~150M rows) plus the GRC view - roughly a minute on
the warehouse. Complete months do not change, so the result is cached in-process per window for
CACHE_TTL_S and shared by the page and the Excel download; ?refresh=1 rebuilds it.
"""
import io
import logging
import threading
import time
from datetime import date, timedelta

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import StreamingResponse

from . import sf_var_combined as base

logger = logging.getLogger(__name__)
router = APIRouter()

DEFAULT_MONTHS = 18
MAX_MONTHS = 36
CACHE_TTL_S = 6 * 3600

# Order is the column order everywhere - grid, JSON and Excel.
MEASURES = [
    {"key": "SALE_Q", "label": "Sale Qty"},
    {"key": "SALE_V", "label": "Sale Value"},
    {"key": "GM_V", "label": "GM Value"},
    {"key": "GRC_Q", "label": "GRC Qty"},
    {"key": "GRC_V", "label": "GRC Value"},
]

_cache = {}                 # (from, to) -> {"at": epoch, "data": {...}}
_locks = {}
_guard = threading.Lock()


def _window(n):
    """(first day, last day, [YYYYMM...]) of the n complete months before today."""
    today = date.today()
    hi = today.replace(day=1) - timedelta(days=1)            # last day of previous month
    y, m = hi.year, hi.month
    ids = []
    for _ in range(n):
        ids.append(f"{y}{m:02d}")
        m -= 1
        if m == 0:
            y, m = y - 1, 12
    ids.reverse()
    lo = date(int(ids[0][:4]), int(ids[0][4:]), 1)
    return lo, hi, ids


def _label(mid):
    return date(int(mid[:4]), int(mid[4:]), 1).strftime("%b-%y")


def _sql(lo, hi):
    return f"""
WITH cm AS (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) AN, MAJOR_CATEGORY_DESCRIPTION MAJ_CAT
              FROM {base.PROD_TBL} WHERE TRY_TO_NUMBER(ARTICLE_NUMBER) IS NOT NULL
            QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER)
                                       ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1),
-- Collapse the fact to (month, article, stamped category) BEFORE the master join: ~150M day x
-- store rows become a few million, and the join no longer runs once per store-day.
sa AS (SELECT DATE_TRUNC('month', DT) MD, ARTICLE_NUMBER AN, MAJ_CAT MC,
              SUM(SALE_Q) SQ, SUM(SALE_V) SV, SUM(GM_V) GM
         FROM {base.SALE_TBL}
        WHERE DT BETWEEN '{lo}'::DATE AND '{hi}'::DATE
        GROUP BY 1, 2, 3),
s AS (SELECT TO_CHAR(a.MD, 'YYYYMM') MID, UPPER(TRIM(COALESCE(cm.MAJ_CAT, a.MC))) MAJ_CAT,
             SUM(a.SQ) SQ, SUM(a.SV) SV, SUM(a.GM) GM, 0 GQ, 0 GV
        FROM sa a LEFT JOIN cm ON cm.AN = TRY_TO_NUMBER(a.AN)
       GROUP BY 1, 2),
ga AS (SELECT DATE_TRUNC('month', POSTING_DATE_DT) MD, TRY_TO_NUMBER(ARTICLE_NUMBER) AN,
              MAJOR_CATEGORY MC, SUM(GRC_QTY) GQ, SUM(GRC_VALUE) GV
         FROM {base.GRC_TBL}
        WHERE POSTING_DATE_DT BETWEEN '{lo}'::DATE AND '{hi}'::DATE
        GROUP BY 1, 2, 3),
g AS (SELECT TO_CHAR(a.MD, 'YYYYMM') MID, UPPER(TRIM(COALESCE(cm.MAJ_CAT, a.MC))) MAJ_CAT,
             0 SQ, 0 SV, 0 GM, SUM(a.GQ) GQ, SUM(a.GV) GV
        FROM ga a LEFT JOIN cm ON cm.AN = a.AN
       GROUP BY 1, 2)
SELECT MID, NVL(NULLIF(MAJ_CAT, ''), 'NA') MAJ_CAT,
       SUM(SQ), SUM(SV), SUM(GM), SUM(GQ), SUM(GV)
  FROM (SELECT * FROM s UNION ALL SELECT * FROM g)
 GROUP BY 1, 2"""


def _build(lo, hi, ids):
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(_sql(lo, hi))
        raw = cur.fetchall()
    finally:
        try:
            conn.close()
        except Exception:
            pass

    pos = {mid: i for i, mid in enumerate(ids)}
    nm = len(MEASURES)
    by_cat = {}
    for mid, cat, *vals in raw:
        i = pos.get(mid)
        if i is None:
            continue
        cells = by_cat.setdefault(cat, [[0.0] * nm for _ in ids])
        cells[i] = [round(float(v or 0), 2) for v in vals]

    total = [[0.0] * nm for _ in ids]
    rows = []
    for cat, cells in by_cat.items():
        tot = [round(sum(c[k] for c in cells), 2) for k in range(nm)]
        for i, c in enumerate(cells):
            total[i] = [a + b for a, b in zip(total[i], c)]
        rows.append({"maj_cat": cat, "cells": cells, "total": tot})
    # Biggest seller first; categories with GRC but no sale sink to the bottom.
    rows.sort(key=lambda r: (-r["total"][1], r["maj_cat"]))
    total = [[round(x, 2) for x in c] for c in total]
    grand = {"maj_cat": "GRAND TOTAL", "cells": total,
             "total": [round(sum(c[k] for c in total), 2) for k in range(nm)]}
    return {
        "from": lo.isoformat(), "to": hi.isoformat(),
        "months": [{"id": m, "label": _label(m)} for m in ids],
        "measures": MEASURES,
        "grand": grand,
        "rows": rows,
        "builtAt": time.strftime("%Y-%m-%d %H:%M:%S"),
    }


def get_data(n=DEFAULT_MONTHS, refresh=False):
    """Blocking build-or-cache. Used by scripts/tests; the HTTP endpoints use the async path."""
    if not 1 <= n <= MAX_MONTHS:
        raise HTTPException(400, f"months must be between 1 and {MAX_MONTHS}")
    lo, hi, ids = _window(n)
    key = (lo.isoformat(), hi.isoformat())
    with _guard:
        lock = _locks.setdefault(key, threading.Lock())
    with lock:                    # two clicks at once build it once; the second waits
        hit = _cache.get(key)
        if hit and not refresh and time.time() - hit["at"] < CACHE_TTL_S:
            return dict(hit["data"], cached=True)
        t0 = time.time()
        data = _build(lo, hi, ids)
        logger.info("majcat-month %s..%s built in %.1fs (%d cats)", lo, hi, time.time() - t0,
                    len(data["rows"]))
        _cache[key] = {"at": time.time(), "data": data}
        return dict(data, cached=False)


# ── async: the first build of a window can take minutes, longer than any proxy timeout, so the
# endpoint starts it on a thread and answers {"status": "building"}; the page polls until "ready".
_jobs = {}                  # (from, to) -> {"started": epoch, "error": str|None, "thread": Thread}


def _fresh(key):
    hit = _cache.get(key)
    return hit if hit and time.time() - hit["at"] < CACHE_TTL_S else None


def _start(n, key):
    job = _jobs.get(key)
    if job and job["thread"].is_alive():
        return job

    def run():
        try:
            get_data(n, refresh=True)
            _jobs[key]["error"] = None
        except Exception as e:                   # surfaced to the page on its next poll
            logger.exception("majcat-month build failed")
            _jobs[key]["error"] = str(e)[:500]

    job = {"started": time.time(), "error": None, "thread": threading.Thread(target=run, daemon=True)}
    _jobs[key] = job
    job["thread"].start()
    return job


@router.get("/data")
def majcat_month_data(months: int = Query(DEFAULT_MONTHS), refresh: bool = Query(False)):
    if not 1 <= months <= MAX_MONTHS:
        raise HTTPException(400, f"months must be between 1 and {MAX_MONTHS}")
    lo, hi, _ids = _window(months)
    key = (lo.isoformat(), hi.isoformat())
    with _guard:
        job = _jobs.get(key)
        running = bool(job and job["thread"].is_alive())
        hit = None if refresh else _fresh(key)
        if hit and not running:
            return dict(hit["data"], status="ready", cached=True)
        if job and not running and job.get("error") and not refresh:
            err = job["error"]
            _jobs.pop(key, None)                 # next call retries
            raise HTTPException(500, f"Build failed: {err}")
        if not running:
            job = _start(months, key)
    return {"status": "building", "from": key[0], "to": key[1],
            "elapsedS": round(time.time() - job["started"])}


# ── Excel ─────────────────────────────────────────────────────────────────────────────────────
# Sheet 1 is the business layout: per measure, every month, then that measure's N-month total -
# "Sale Qty" for all months first, then "Sale Value", ... One sheet per measure follows, and Notes.
_BLOCK_COLORS = ["1F4E78", "375623", "7030A0", "C65911", "833C0B"]


def _xlsx(d):
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
    from openpyxl.utils import get_column_letter

    months, meas, n = d["months"], d["measures"], len(d["months"])
    tot_lbl = f"{n}M Total"
    thin = Side(style="thin", color="BFBFBF")
    box = Border(left=thin, right=thin, top=thin, bottom=thin)
    white_b, bold = Font(bold=True, color="FFFFFF"), Font(bold=True)
    head_al = Alignment(horizontal="center", vertical="center", wrap_text=True)
    tot_fill = PatternFill("solid", fgColor="FFF2CC")
    num = "#,##0"

    def head(ws, col, text, color):
        c = ws.cell(1, col, text)
        c.font, c.fill, c.alignment, c.border = white_b, PatternFill("solid", fgColor=color), head_al, box

    def put(ws, r, c, v, is_bold=False):
        cell = ws.cell(r, c, v)
        cell.number_format, cell.border = num, box
        if is_bold:
            cell.font = bold

    wb = Workbook()
    ws = wb.active
    ws.title = "MAJCAT x Month"
    head(ws, 1, "MAJCAT", _BLOCK_COLORS[0])
    col = 2
    for k, m in enumerate(meas):
        for mo in months:
            head(ws, col, f"{mo['label']} {m['label']}", _BLOCK_COLORS[k])
            col += 1
        head(ws, col, f"{tot_lbl} {m['label']}", _BLOCK_COLORS[k])
        col += 1
    last = col - 1
    ws.row_dimensions[1].height = 32

    def row_all(r, row, fill=None):
        ws.cell(r, 1, row["maj_cat"]).border = box
        c = 2
        for k in range(len(meas)):
            for i in range(n):
                put(ws, r, c, row["cells"][i][k]); c += 1
            put(ws, r, c, row["total"][k], True); c += 1
        if fill:
            for cc in range(1, c):
                ws.cell(r, cc).fill, ws.cell(r, cc).font = fill, bold

    row_all(2, d["grand"], tot_fill)
    for j, row in enumerate(d["rows"]):
        row_all(3 + j, row)
    ws.column_dimensions["A"].width = 24
    for c in range(2, last + 1):
        ws.column_dimensions[get_column_letter(c)].width = 14
    ws.freeze_panes = "B2"

    for k, m in enumerate(meas):
        s = wb.create_sheet(m["label"])
        head(s, 1, "MAJCAT", _BLOCK_COLORS[k])
        for i, mo in enumerate(months):
            head(s, 2 + i, mo["label"], _BLOCK_COLORS[k])
        head(s, 2 + n, tot_lbl, _BLOCK_COLORS[k])
        for j, row in enumerate([d["grand"]] + d["rows"]):
            r = 2 + j
            s.cell(r, 1, row["maj_cat"]).border = box
            for i in range(n):
                put(s, r, 2 + i, row["cells"][i][k])
            put(s, r, 2 + n, row["total"][k], True)
            if j == 0:
                for cc in range(1, 3 + n):
                    s.cell(r, cc).fill, s.cell(r, cc).font = tot_fill, bold
        s.column_dimensions["A"].width = 24
        for c in range(2, 3 + n):
            s.column_dimensions[get_column_letter(c)].width = 14
        s.freeze_panes = "B2"

    nt = wb.create_sheet("Notes")
    for i, line in enumerate([
        f"MAJCAT Month MIS - last {n} complete months ({months[0]['label']} to {months[-1]['label']}, "
        f"{d['from']} to {d['to']})",
        f"Built {d['builtAt']}",
        "Sale Qty / Sale Value / GM Value: MIS sale fact (BRONZE.DAY_WISE_ST_VAR_SALE), all stores",
        "GRC Qty / GRC Value: MIS GRC source (SILVER.VW_GRC_REPORT_AKA), NET of reversals and vendor returns",
        "MAJCAT = live product-master category, falling back to the category on the row (same as MIS)",
        "Rows sorted by total sale value; categories with GRC but no sale are at the bottom",
    ], 1):
        nt.cell(i, 1, line)
    nt.column_dimensions["A"].width = 110

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return buf


@router.get("/export")
def majcat_month_export(months: int = Query(DEFAULT_MONTHS)):
    if not 1 <= months <= MAX_MONTHS:
        raise HTTPException(400, f"months must be between 1 and {MAX_MONTHS}")
    lo, hi, _ids = _window(months)
    hit = _fresh((lo.isoformat(), hi.isoformat()))
    if not hit:
        raise HTTPException(409, "The report is still being built. Open the page, wait for it to load, then download.")
    d = hit["data"]
    buf = _xlsx(d)
    name = f"MAJCAT_Month_MIS_{d['months'][0]['id']}_{d['months'][-1]['id']}.xlsx"
    return StreamingResponse(
        buf, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{name}"'})
