"""Excel exports for the V2Pulse module (openpyxl, already a dependency of the app).

Master export: V2Pulse's department layout - row 1 title + date, row 3 blue wrapped headers, row 4 a
live row count (SUBTOTAL, follows the filter), row 5 the filter buttons, data from row 6, panes
frozen under the header.

Report visual export: the table as shown - bold header, the grouped rows, a yellow TOTAL row for the
sum / count measures (as on screen), Indian digit grouping (12,34,567) on the numbers.
"""
import io
from datetime import datetime, timezone, timedelta

IST = timezone(timedelta(hours=5, minutes=30))

# Indian grouping in Excel: crores, lakhs, thousands.
INDIAN_INT = '[>=10000000]##\\,##\\,##\\,##0;[>=100000]##\\,##\\,##0;##,##0'
INDIAN_DEC = '[>=10000000]##\\,##\\,##\\,##0.00;[>=100000]##\\,##\\,##0.00;##,##0.00'
TOTAL_AGGS = {"sum", "count"}


def _clean(v):
    from decimal import Decimal
    if isinstance(v, Decimal):
        return int(v) if v == v.to_integral_value() else float(v)
    if isinstance(v, str):
        v = v.strip()
        # never let a cell start a formula (CSV/Excel injection)
        return "'" + v if v[:1] in ("=", "+", "-", "@") and not _is_number(v) else v
    if isinstance(v, datetime) and v.tzinfo is not None:
        return v.replace(tzinfo=None)
    return v


def _is_number(s: str) -> bool:
    try:
        float(s)
        return True
    except ValueError:
        return False


def master_xlsx(m: dict, cols: list[dict], rows: list) -> bytes:
    from openpyxl import Workbook
    from openpyxl.cell import WriteOnlyCell
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
    from openpyxl.utils import get_column_letter as L

    wb = Workbook(write_only=True)
    ws = wb.create_sheet("DATA")
    thin = Side(style="thin", color="808080")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    centre = Alignment(horizontal="center", vertical="center", wrap_text=True)
    middle = Alignment(horizontal="center", vertical="center")
    n, last = len(cols), len(rows) + 5
    for i, c in enumerate(cols):
        longest = max((len(str(r[i]).strip()) for r in rows[:500] if r[i] is not None), default=0)
        label = c.get("label") or c["name"]
        ws.column_dimensions[L(i + 1)].width = min(max(longest + 2, max(len(w) for w in label.split() or [label]) + 2, 7), 40)
    ws.freeze_panes = "A6"
    ws.auto_filter.ref = "A5:%s%d" % (L(max(n, 1)), max(last, 5))

    def cell(v, **style):
        x = WriteOnlyCell(ws, value=v)
        for k, s in style.items():
            setattr(x, k, s)
        return x

    ws.append([cell("%s_%s" % (m["name"].upper(), datetime.now(IST).strftime("%d.%m.%Y")), font=Font(bold=True, size=12))])
    ws.append([])
    ws.append([cell(c.get("label") or c["name"], font=Font(bold=True), fill=PatternFill("solid", fgColor="BDD7EE"),
                    alignment=centre, border=border) for c in cols])
    count_col = 2 if n > 1 else 1
    pink = PatternFill("solid", fgColor="FCE4D6")
    ws.append([cell("=SUBTOTAL(3,%s6:%s%d)" % (L(i + 1), L(i + 1), max(last, 6))) if i + 1 == count_col
               else cell(None, fill=pink, border=border) for i in range(n)])
    ws.append([cell(None, border=border) for _ in range(n)])
    fmts = ["DD-MM-YYYY" if c.get("type") == "date" else "DD-MM-YYYY HH:MM" if c.get("type") == "datetime" else None
            for c in cols]
    for r in rows:
        out = []
        for v, f in zip(r, fmts):
            x = cell(_clean(v), alignment=middle, border=border)
            if f and not isinstance(x.value, str):
                x.number_format = f
            out.append(x)
        ws.append(out)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def visual_xlsx(title: str, report_name: str, columns: list[dict], rows: list, measures_by_key: dict,
                filters_note: str = "") -> bytes:
    """One report visual (table / matrix rows) as a sheet."""
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
    from openpyxl.utils import get_column_letter as L

    wb = Workbook()
    ws = wb.active
    ws.title = (title or "Report")[:31].replace("/", "-").replace("\\", "-").replace("?", "").replace("*", "") \
        .replace("[", "(").replace("]", ")").replace(":", "-") or "Report"
    thin = Side(style="thin", color="000000")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    ws.cell(row=1, column=1, value=_clean("%s - %s" % (report_name, title) if title else report_name)).font = Font(bold=True, size=12)
    ws.cell(row=2, column=1, value=_clean("As of %s%s" % (datetime.now(IST).strftime("%d-%m-%Y %H:%M IST"),
                                                         ("  |  " + filters_note) if filters_note else "")))
    hdr = 4
    for j, c in enumerate(columns, start=1):
        x = ws.cell(row=hdr, column=j, value=c.get("label") or c["key"])
        x.font = Font(bold=True)
        x.fill = PatternFill("solid", fgColor="BDD7EE")
        x.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        x.border = border
    totals = [0.0 if c["kind"] == "measure" and (measures_by_key.get(c["key"]) or {}).get("agg") in TOTAL_AGGS else None
              for c in columns]
    r_i = hdr
    for r in rows:
        r_i += 1
        for j, (c, v) in enumerate(zip(columns, r), start=1):
            x = ws.cell(row=r_i, column=j, value=_clean(v))
            x.border = border
            if c["kind"] == "measure" and isinstance(x.value, (int, float)):
                fmt = c.get("format")
                x.number_format = "0.0%" if fmt == "pct" else (INDIAN_INT if float(x.value).is_integer() else INDIAN_DEC)
                if totals[j - 1] is not None:
                    totals[j - 1] += float(x.value)
    if len(rows) > 1 and any(t is not None for t in totals):
        r_i += 1
        yellow = PatternFill("solid", fgColor="FFFF00")
        for j in range(1, len(columns) + 1):
            x = ws.cell(row=r_i, column=j, value="TOTAL" if j == 1 else None)
            x.font, x.fill, x.border = Font(bold=True), yellow, border
            t = totals[j - 1]
            if t is not None:
                x.value = int(t) if float(t).is_integer() else t
                x.number_format = INDIAN_INT if float(t).is_integer() else INDIAN_DEC
    for j, c in enumerate(columns, start=1):
        ws.column_dimensions[L(j)].width = min(max(len(str(c.get("label") or "")) + 2, 10), 45)
    ws.freeze_panes = ws.cell(row=hdr + 1, column=2 if columns and columns[0]["kind"] == "dim" else 1)
    ws.auto_filter.ref = "A%d:%s%d" % (hdr, L(max(len(columns), 1)), max(r_i, hdr))
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()
