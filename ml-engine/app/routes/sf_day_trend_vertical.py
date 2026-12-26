"""Day Wise Trend, VERTICAL layout: one row per grain tuple x DATE (asked for 26-Dec-2026, ST-MJ-GEN-CLR-TR-V).

The trend sheet puts the days side by side; this one puts them under each other: the grain, DATE, then the
columns of ONE day block. Same facts, filters, stock tags and formulas - the SPACE expressions are
sf_day_trend's own functions - so a cell here equals the same day's cell on the sheet.

- Day period only, and only what belongs to one day: the plain sale measures, the stock tags, the three
  per-row SPACE columns and the five per-day ones. The TD / L7D / L30D / MTD windows, PSF / STR / AVG, GND and
  FINAL AREA have no per-day row and are not offered (sf_day_trend_report._clean_def drops them).
- A row with no stock and no sale that day is left out (owner, 26-Dec-2026): article x colour x day is about
  70 lakh rows a day even so.
- The facts are grouped at grain x DT and joined once. No day is pivoted into columns and back.
"""
import os
import tempfile

from fastapi import HTTPException
from fastapi.responses import StreamingResponse

from . import sf_day_trend as T
from . import sf_var_combined as base

LAYOUT = "vertical"
DATE_COL = "DATE"
MEASURES = list(T.RAW_LABEL) + T.SPACE_ROW_KEYS + T.SPACE_DAY_KEYS


def is_vertical(req):
    return str(getattr(req, "layout", "") or "").strip().lower() == LAYOUT


def _narrowed(req):
    """Something picks rows IN. 'store status is not IN-ACT' alone leaves the whole estate, which on an
    article grain is 21 crore rows - minutes of counting only to be refused by the row cap."""
    if any(v for v in (req.filters or {}).values()) or str(req.search or "").strip():
        return True
    ops = [str((c or {}).get("op") or "").lower() for c in (req.dim_conds or [])]
    return any(o and o != "ne" and not o.startswith("not") and o != "nonblank" for o in ops)


def build(req, view=False):
    """(sql, count_sql, columns, key columns, days, tags, measures). `view=True`: the days are offsets from
    the latest loaded stock day and there is no ORDER BY, as in sf_day_trend._build."""
    if T._is_month(req):
        raise HTTPException(400, "The vertical layout is day-wise - pick Day.")
    a, b, days = T._span(req)
    dims = T._dims(req.group_by)
    tags = T._tags(req.stock_tags)
    meas = [m for m in T._measures(req.measures) if m in MEASURES] or list(T.DEFAULT_MEASURES)
    if req.meas_conds:
        raise HTTPException(400, "Conditions on a measure are not available in the vertical layout.")
    raw = [m for m in meas if m in T.RAW_LABEL]
    mode = T._stock_total_mode(req)

    need = {"sm": False, "pm": False}
    conds = (T._filter_sql(req.filters, need) + T._dim_cond_sql(req.dim_conds, need) + T._search_sql(req.search))
    sel = []
    for d in dims:
        expr, sm, pm = T._dim_expr(d)
        need["sm"], need["pm"] = need["sm"] or sm, need["pm"] or pm
        sel.append(f'{expr} AS "{d}"')
    if (set(dims) & T.ARTICLE_DIMS) and not view and not _narrowed(req):
        raise HTTPException(
            400, "This report has one row per article per day (about 70 lakh rows a day). Add a filter first - "
                 "a store, a category or a division. The whole report is in its Snowflake view and, when it "
                 "is on Report Snapshots, in its table.")

    if view:
        anchor = "(SELECT D FROM __ANCHOR)"
        span = f"f.DT BETWEEN DATEADD(day, -{len(days) - 1}, {anchor}) AND {anchor}"
    else:
        span = f"f.DT BETWEEN {base._q(a)}::DATE AND {base._q(b)}::DATE"
    where = span + "".join(f" AND {c}" for c in conds)
    joins = T._lookups(need)
    dim_csv = ", ".join(sel)
    grp = ", ".join(str(i + 1) for i in range(len(dims) + 1))

    # Always read the three the SPACE formulas and the empty-row test use, plus whatever else is picked.
    s_cols = list(dict.fromkeys(["SALE_Q", "SALE_V", "GM_V", *raw]))
    sale = (f'SELECT {dim_csv}, f.DT AS "__DT", ' + ", ".join(f'SUM(f.{c}) AS "__S_{c}"' for c in s_cols)
            + f" FROM {base.SALE_TBL} f{joins} WHERE {where} GROUP BY {grp}")

    store_only, dc_only = bool(req.store_only), bool(req.dc_only)
    v2r = req.v2r_plants
    t_sel = [f'{base.tag_measure_sql(t, c, "f.KPI", store_only, multi_store=True, dc_only=dc_only, v2r_plants=v2r)}'
             f' AS "__{k}_{i}"' for i, t in enumerate(tags) for k, c in (("Q", "STOCK_Q"), ("V", "STOCK_V"))]
    pt = (f" LEFT JOIN {base.plant_lookup_sql()} pt ON pt.ST_CD = TRIM(f.ST_CD)"
          if any(base.tag_needs_plant(t, store_only, dc_only, v2r) for t in tags) else "")
    stock = (f'SELECT {dim_csv}, f.DT AS "__DT", {", ".join(t_sel)} FROM {base.STOCK_TBL} f{joins}{pt} '
             f'WHERE {where}{base.scan_filter(tags, "f.KPI")} GROUP BY {grp}')

    def total(k):
        """The picked tags added up - blank when every one is blank (sf_day_trend.total_day)."""
        cs = [f'st."__{k}_{i}"' for i in range(len(tags))]
        if len(cs) == 1:
            return cs[0]
        return f"IFF(COALESCE({', '.join(cs)}) IS NULL, NULL, ROUND({' + '.join(f'NVL({c},0)' for c in cs)},4))"

    held = [f'sa."__S_{c}"' for c in s_cols] + [f'st."__{k}_{i}"' for i in range(len(tags)) for k in "QV"]
    on = " AND ".join([f'EQUAL_NULL(sa."{d}", st."{d}")' for d in dims] + ['sa."__DT" = st."__DT"'])
    rows = ("SELECT " + ", ".join(f'COALESCE(sa."{c}", st."{c}") AS "{c}"' for c in [*dims, "__DT"])
            + ", " + ", ".join(f'sa."__S_{c}"' for c in s_cols)
            + ", " + ", ".join(f'st."__{k}_{i}"' for i in range(len(tags)) for k in "QV")
            + f', {total("Q")} AS "__TQ", {total("V")} AS "__TV"'
            + f" FROM ({sale}) sa FULL OUTER JOIN ({stock}) st ON {on}"
            + " WHERE " + " OR ".join(f"NVL({c},0) <> 0" for c in held))

    proj = [(d, f'x."{d}"') for d in dims] + [(DATE_COL, 'x."__DT"')]
    extra = ""
    if any(m in T.SPACE_KEYS for m in meas):
        fix, den = T.space_inputs(req, dims)
        extra = T.space_joins(dims, lambda d: f'x."{d}"')
        row = T.space_row_sql(fix, den)
        proj += [(lab, row[k]) for k, lab, _v in T.SPACE_ROW if k in meas]
        ppc = f"NVL(DIV0({fix}, {den}), 0)"
        inp = [f'NVL(x."{c}",0)' for c in ("__S_SALE_Q", "__S_SALE_V", "__S_GM_V", "__TQ", "__TV")]
        proj += [(c, T.space_day_sql(c, *inp, ppc)) for k, c in T.SPACE_DAY.items() if k in meas]
    if mode != "only" or len(tags) == 1:
        proj += [(f"{t}-STK-{k}", f'x."__{k}_{i}"') for i, t in enumerate(tags) for k in "QV"]
    if mode in ("add", "only") and len(tags) > 1:
        proj += [(f"{T.STK_TOTAL}-STK-{k}", f'x."__T{k}"') for k in "QV"]
    proj += [(T.MEAS_LABEL[m], f'ROUND(x."__S_{m}",4)') for m in raw]

    cols = [c for c, _e in proj]
    keys = [*dims, DATE_COL]
    sql = "SELECT " + ", ".join(f'{e} AS "{c}"' for c, e in proj) + f" FROM ({rows}) x{extra}"
    if view:
        # D = the latest loaded stock day, read at query time (sf_day_trend._build's own anchor).
        return (f"WITH __ANCHOR AS (SELECT MAX(DT) AS D FROM {base.STOCK_TBL} "
                f"WHERE KPI IN ('0001','0006') AND DT >= DATEADD(day, -60, CURRENT_DATE())) {sql}",
                None, cols, keys, days, tags, meas)
    order = [f'"{DATE_COL}" DESC'] + [f'"{d}"' for d in dims]      # newest day first, as the sheet reads
    if req.sort_col in cols:
        order.insert(0, f'"{req.sort_col}" {"DESC" if str(req.sort_dir).lower() == "desc" else "ASC"} NULLS LAST')
    # Wrapped, so a sort names the finished columns and never a source column of the same name.
    return (f"SELECT * FROM ({sql}) ORDER BY {', '.join(order)}", f"SELECT COUNT(*) FROM ({rows})",
            cols, keys, days, tags, meas)


def result(req, page, limit):
    """/result, in the shape the page's banded table reads (the MRST layout's)."""
    sql, count_sql, cols, keys, days, tags, meas = build(req)
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(count_sql)
        total = int(cur.fetchone()[0] or 0)
        if total > T.MAX_ROWS:
            raise HTTPException(400, f"{total:,} rows at this grain x date - the page caps at {T.MAX_ROWS:,}. "
                                     "Narrow the filters or the dates.")
        cur.execute(f"{sql} LIMIT {limit} OFFSET {(page - 1) * limit}")
        rows = [[base._fmt_str(v) for v in r] for r in cur.fetchall()]
    finally:
        conn.close()
    vals = cols[len(keys):]
    return {"layout": LAYOUT, "columns": cols, "rows": rows, "total": total, "page": page, "limit": limit,
            "days": days, "dims": keys, "keyCols": keys, "stockTags": tags, "measures": meas,
            "bands": [{"label": "The day's own values", "cols": vals, "heads": vals}],
            "tagFamilies": {t: base.tag_family(t) for t in tags}}


def export(req, fmt):
    """/export. Row 1 is blank and row 2 the names, as in the owner's workbook."""
    import xlsxwriter
    sql, count_sql, cols, keys, days, _tags, _meas = build(req)
    name = "DAY_WISE_TREND_VERTICAL"
    conn = base._conn()
    cur = conn.cursor()
    if fmt == "csv":
        cur.execute(sql)
        return T._stream_csv_two_row(cur, [""] * len(cols), cols, f"{name}.csv")
    try:
        cur.execute(count_sql)
        total = int(cur.fetchone()[0] or 0)
        if total + 2 > T.XLSX_MAX_ROWS:
            raise HTTPException(400, f"{total:,} rows is past Excel's own limit of {T.XLSX_MAX_ROWS:,} - narrow "
                                     "the stores, the categories or the dates, or take it as CSV.")
        cur.execute(sql)
        k = cols.index(T.STR_K_COL) if T.STR_K_COL in cols else -1
        fd, path = tempfile.mkstemp(suffix=".xlsx", prefix="day_trend_v_")
        os.close(fd)
        wb = xlsxwriter.Workbook(path, {"constant_memory": True, "use_zip64": True,
                                        "default_date_format": "d-mmm-yy"})
        ws = wb.add_worksheet("Sheet1")
        head_fmt = wb.add_format({"bold": True, "font_size": 8})
        for j, v in enumerate(cols):
            ws.write(1, j, v, head_fmt)
        ws.set_column(0, len(cols) - 1, 12)
        ws.freeze_panes(2, len(keys))
        r = 2
        while True:
            batch = cur.fetchmany(5000)
            if not batch:
                break
            for row in batch:
                for j, v in enumerate(row):
                    if v is not None:
                        ws.write(r, j, T._k_num(v) if j == k else v)
                r += 1
        ws.autofilter(1, 0, max(r - 1, 1), len(cols) - 1)
        wb.close()
    finally:
        conn.close()

    def stream():
        try:
            with open(path, "rb") as fh:
                while chunk := fh.read(1 << 20):
                    yield chunk
        finally:
            try:
                os.remove(path)
            except OSError:
                pass

    return StreamingResponse(
        stream(), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{name}.xlsx"'})
