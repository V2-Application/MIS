"""The MIS template machinery, ported from mis-service with ExcelJS's behaviour kept:

  saleplan.js            _tplRowNames, _tplBestHeaderRow, _lastValueRow, _tplTokens, _tplApplyTokens,
                         _tplSlideFormula, _tplPourInto, _tplPour, _streamRawTabs
  dReportClusterTemplate streamTabsIntoTemplate, retargetFormula, _tokenise and the theme-colour
                         resolution it uses (_parseThemePalette / _applyTint / _resolveStyleColors)

ExcelJS and openpyxl read a workbook differently in three places that decide what lands in a cell,
and each is reproduced here rather than "improved":
  * a merged range's SLAVE cells read as the master's value in ExcelJS (openpyxl: None), so a merged
    header names every column it spans, and a row holding only slaves of a merge above still counts
    as holding a value;
  * a cell with no style of its own (s=0, or no <c> at all) takes its ROW style, else its COLUMN
    style in ExcelJS - so poured data cells carry the template's column number format;
  * String(v) of a formula / hyperlink / error cell is "[object Object]" and of a date is JS
    Date.toString() - which is what a header name compares against.
Streaming uses openpyxl's write-only workbook (ExcelJS's WorkbookWriter): rows go to a temp file per
sheet, so memory stays flat whatever the row count, and rows past a sheet's ceiling continue on
'NAME (2)'.
"""
import copy
import io
import math
import re
from datetime import date, datetime, timezone

from openpyxl import Workbook, load_workbook
from openpyxl.cell import WriteOnlyCell
from openpyxl.styles import Font
from openpyxl.styles.colors import Color
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.cell_range import CellRange
from openpyxl.worksheet.dimensions import ColumnDimension, RowDimension
from openpyxl.workbook.properties import CalcProperties

try:  # openpyxl >= 3.1
    from openpyxl.cell.rich_text import CellRichText, TextBlock
except Exception:  # noqa: BLE001
    CellRichText = TextBlock = None

from .jscompat import UNDEF, js_str, num_str, slice_, to_number, trim

XL_MAX_ROWS = 1048576


# ── JS value helpers ──────────────────────────────────────────────────────────
def is_num(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def finite_num(v):
    """Number(v) when it is finite, else None (Number.isFinite failed)."""
    if v is None or v is UNDEF:
        n = to_number(v)
    elif isinstance(v, (list, dict)):
        n = to_number(v) if isinstance(v, list) else float("nan")
    else:
        n = to_number(v)
    if isinstance(n, float) and not math.isfinite(n):
        return None
    return n


def xl_num(n):
    """A JS number as ExcelJS writes it (String(n)) and openpyxl reads it back: integral text -> int."""
    s = num_str(n)
    if re.fullmatch(r"-?[0-9]+", s):
        return int(s)
    return float(n)


def _rich_text(v) -> str | None:
    if CellRichText is not None and isinstance(v, CellRichText):
        return "".join(x.text if isinstance(x, TextBlock) else str(x) for x in v)
    return None


def js_date_string(dt) -> str:
    """String(date) for a date ExcelJS read from a cell: the serial is taken as UTC, printed local."""
    if isinstance(dt, date) and not isinstance(dt, datetime):
        dt = datetime(dt.year, dt.month, dt.day)
    loc = dt.replace(tzinfo=timezone.utc).astimezone()
    off = loc.utcoffset()
    mins = int(off.total_seconds() // 60) if off is not None else 0
    sign = "+" if mins >= 0 else "-"
    mins = abs(mins)
    return (f"{loc:%a %b %d %Y %H:%M:%S} GMT{sign}{mins // 60:02d}{mins % 60:02d}"
            f" ({loc.tzname()})")


# ── Merge-aware cell values (ExcelJS: a merge slave reads as its master) ─────
class Sheet:
    """A loaded template worksheet with the lookups ExcelJS semantics need."""

    def __init__(self, ws, cached_ws=None):
        self.ws = ws
        self.cached = cached_ws          # the same sheet loaded data_only (cached formula results)
        self.master = {}                 # (r, c) of a slave -> (r, c) of its master
        for rng in ws.merged_cells.ranges:
            for r in range(rng.min_row, rng.max_row + 1):
                for c in range(rng.min_col, rng.max_col + 1):
                    if (r, c) != (rng.min_row, rng.min_col):
                        self.master[(r, c)] = (rng.min_row, rng.min_col)
        self.cols = {}                   # column index -> ColumnDimension (ranges expanded)
        for cd in ws.column_dimensions.values():
            lo, hi = cd.min or 0, cd.max or 0
            if not lo:
                continue
            for c in range(lo, hi + 1):
                self.cols[c] = cd

    def exists(self, r, c) -> bool:
        return (r, c) in self.ws._cells

    def raw(self, r, c):
        cell = self.ws._cells.get((r, c))
        return None if cell is None else cell

    def value(self, r, c):
        """ExcelJS cell.value: the master's for a merge slave."""
        rc = self.master.get((r, c), (r, c))
        cell = self.ws._cells.get(rc)
        if cell is None:
            return None
        return cell.value

    def kind(self, r, c):
        """'formula' | 'hyperlink' | 'error' | None, for the cell whose value value() returns."""
        rc = self.master.get((r, c), (r, c))
        cell = self.ws._cells.get(rc)
        if cell is None or cell.value is None:
            return None
        if cell.data_type == "f" or _is_formula_obj(cell.value):
            return "formula"
        if cell.data_type == "e":
            return "error"
        if getattr(cell, "hyperlink", None) is not None:
            return "hyperlink"
        return None

    def max_col(self) -> int:
        cells = self.ws._cells
        return max((c for (_r, c) in cells), default=0)

    def rows_with_cells(self):
        return sorted({r for (r, _c) in self.ws._cells})


def _is_formula_obj(v) -> bool:
    return type(v).__name__ in ("ArrayFormula", "DataTableFormula")


def cell_text(sheet: Sheet, r, c):
    """String(v) of a cell's ExcelJS value (rich text flattened); None for an empty cell."""
    v = sheet.value(r, c)
    if v is None:
        return None
    kind = sheet.kind(r, c)
    if kind in ("formula", "hyperlink", "error"):
        return "[object Object]"
    rt = _rich_text(v)
    if rt is not None:
        return rt
    if isinstance(v, bool):
        return "true" if v else "false"
    if is_num(v):
        return num_str(v)
    if isinstance(v, (datetime, date)):
        return js_date_string(v)
    return str(v)


def tpl_row_names(sheet: Sheet, n: int) -> list:
    """_tplRowNames: the filled, upper-cased cell texts of row n."""
    out = []
    for c in sorted(cc for (rr, cc) in sheet.ws._cells if rr == n):
        if sheet.value(n, c) is None:
            continue
        t = cell_text(sheet, n, c)
        if t is not None and trim(t) != "":
            out.append(trim(t).upper())
    return out


def tpl_best_header_row(sheet: Sheet, valid: set):
    """_tplBestHeaderRow: the row scoring best on matches minus strangers (3 matches minimum)."""
    best = None
    last = max(sheet.rows_with_cells(), default=0)
    for n in range(1, min(last, 40) + 1):
        ns = tpl_row_names(sheet, n)
        if not ns:
            continue
        hit = sum(1 for x in ns if x in valid)
        score = hit - (len(ns) - hit)
        if hit >= 3 and (best is None or score > best["score"]):
            best = {"row": n, "hit": hit, "of": len(ns), "score": score}
    return best


def last_value_row(sheet: Sheet, rich_blank_skips=True) -> int:
    """_lastValueRow: the last row holding a real value (formatting-only rows do not count)."""
    last = 0
    for (r, c) in sorted(sheet.ws._cells):
        v = sheet.value(r, c)
        if v is None:
            continue
        if isinstance(v, str) and sheet.kind(r, c) is None and trim(v) == "":
            continue
        rt = _rich_text(v)
        if rt is not None and rich_blank_skips and trim(rt) == "":
            continue
        if r > last:
            last = r
    return last


# ── Styles (ExcelJS cell.style semantics) ─────────────────────────────────────
_PARTS = ("numFmt", "font", "alignment", "border", "fill", "protection")


def unescape_fmt(fmt: str) -> str:
    """ExcelJS reads a number format with every backslash escape removed (numfmt-xform.js)."""
    return re.sub(r"\\(.)", r"\1", fmt) if "\\" in fmt else fmt


def _own_style(cell) -> dict:
    st = {}
    if cell.number_format and cell.number_format != "General":
        st["numFmt"] = unescape_fmt(cell.number_format)
    st["font"] = cell.font
    st["border"] = cell.border
    st["fill"] = cell.fill
    if cell.has_style and cell.alignment is not None and cell._style.alignmentId:
        st["alignment"] = cell.alignment
    if cell.has_style and cell._style.protectionId:
        st["protection"] = cell.protection
    return st


def _dim_style(dim) -> dict:
    if dim is None or not dim.has_style:
        return {}
    st = {}
    if dim.number_format and dim.number_format != "General":
        st["numFmt"] = unescape_fmt(dim.number_format)
    if dim._style.fontId:
        st["font"] = dim.font
    if dim._style.borderId:
        st["border"] = dim.border
    if dim._style.fillId:
        st["fill"] = dim.fill
    if dim._style.alignmentId:
        st["alignment"] = dim.alignment
    if dim._style.protectionId:
        st["protection"] = dim.protection
    return st


def effective_style(sheet: Sheet, r, c) -> dict:
    """ExcelJS cell.style: a cell's own xf when it has one (s > 0), else row style, else column."""
    cell = sheet.ws._cells.get((r, c))
    if cell is not None and cell.has_style:
        return _own_style(cell)
    if cell is not None and type(cell).__name__ != "MergedCell":
        return {}            # a <c> with no s: ExcelJS gives it no style of its own or inherited
    rd = sheet.ws.row_dimensions.get(r) if r in sheet.ws.row_dimensions else None
    row_st = _dim_style(rd) if rd is not None and getattr(rd, "customFormat", False) else {}
    col_st = _dim_style(sheet.cols.get(c))
    out = {}
    for k in _PARTS:
        v = row_st.get(k) or col_st.get(k)
        if v is not None:
            out[k] = v
    return out


def has_any_style(st: dict) -> bool:
    fill = st.get("fill")
    return bool(st.get("numFmt") or st.get("font") or st.get("alignment") or st.get("border")
                or (fill is not None and getattr(fill, "fill_type", None)))


def apply_style(cell, st: dict):
    if not st:
        return
    if "numFmt" in st:
        cell.number_format = st["numFmt"]
    for k, attr in (("font", "font"), ("alignment", "alignment"), ("border", "border"),
                    ("fill", "fill"), ("protection", "protection")):
        if st.get(k) is not None:
            setattr(cell, attr, copy.copy(st[k]))


# Theme colours -> explicit ARGB with the TEMPLATE's own palette (the output carries the default theme).
def parse_theme_palette(wb):
    try:
        xml = wb.loaded_theme
        if not xml:
            return None
        if isinstance(xml, bytes):
            xml = xml.decode("utf-8", errors="replace")
        scheme = re.search(r"<a:clrScheme[\s\S]*?</a:clrScheme>", xml)
        if not scheme:
            return None
        by = {}
        for n in ("dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5",
                  "accent6", "hlink", "folHlink"):
            el = re.search(f"<a:{n}>([\\s\\S]*?)</a:{n}>", scheme.group(0))
            if not el:
                continue
            srgb = re.search(r'<a:srgbClr val="([0-9A-Fa-f]{6})"', el.group(1))
            sysc = re.search(r'<a:sysClr[^>]*lastClr="([0-9A-Fa-f]{6})"', el.group(1))
            by[n] = (srgb and srgb.group(1)) or (sysc and sysc.group(1)) or None
        return [by.get(n) for n in ("lt1", "dk1", "lt2", "dk2", "accent1", "accent2", "accent3",
                                    "accent4", "accent5", "accent6", "hlink", "folHlink")]
    except Exception:  # noqa: BLE001
        return None


def _js_round(x):
    return math.floor(x + 0.5)


def apply_tint(hexs: str, tint) -> str:
    if not tint:
        return hexs.upper()
    r, g, b = (int(hexs[i:i + 2], 16) / 255 for i in (0, 2, 4))
    mx, mn = max(r, g, b), min(r, g, b)
    h = s = 0.0
    l = (mx + mn) / 2
    if mx != mn:
        d = mx - mn
        s = d / (2 - mx - mn) if l > 0.5 else d / (mx + mn)
        if mx == r:
            h = (g - b) / d + (6 if g < b else 0)
        elif mx == g:
            h = (b - r) / d + 2
        else:
            h = (r - g) / d + 4
        h /= 6
    l = l * (1 + tint) if tint < 0 else l * (1 - tint) + tint
    if s == 0:
        R = G = B = l
    else:
        def hue(p, q, t):
            if t < 0:
                t += 1
            if t > 1:
                t -= 1
            if t < 1 / 6:
                return p + (q - p) * 6 * t
            if t < 1 / 2:
                return q
            if t < 2 / 3:
                return p + (q - p) * (2 / 3 - t) * 6
            return p
        q = l * (1 + s) if l < 0.5 else l + s - l * s
        p = 2 * l - q
        R, G, B = hue(p, q, h + 1 / 3), hue(p, q, h), hue(p, q, h - 1 / 3)
    hx = lambda x: f"{_js_round(min(1, max(0, x)) * 255):02x}"  # noqa: E731
    return (hx(R) + hx(G) + hx(B)).upper()


def _resolve_color(col, palette):
    if col is None or not palette or getattr(col, "type", None) != "theme":
        return col
    try:
        base = palette[col.theme]
    except (IndexError, TypeError):
        return col
    if not base:
        return col
    return Color(rgb="FF" + apply_tint(base, col.tint or 0))


def resolve_style_colors(st: dict, palette) -> dict:
    if not st or not palette:
        return st
    st = dict(st)
    fill = st.get("fill")
    if fill is not None:
        fill = copy.copy(fill)
        if getattr(fill, "fill_type", None) is not None and hasattr(fill, "fgColor"):
            fill.fgColor = _resolve_color(fill.fgColor, palette)
            if fill.fill_type == "solid":
                fill.bgColor = Color()
            else:
                fill.bgColor = _resolve_color(fill.bgColor, palette)
        elif hasattr(fill, "stop"):
            for s in fill.stop:
                s.color = _resolve_color(s.color, palette)
        st["fill"] = fill
    font = st.get("font")
    if font is not None and font.color is not None:
        font = copy.copy(font)
        font.color = _resolve_color(font.color, palette)
        st["font"] = font
    border = st.get("border")
    if border is not None:
        border = copy.copy(border)
        for side in ("top", "bottom", "left", "right", "diagonal"):
            sd = getattr(border, side, None)
            if sd is not None and sd.color is not None:
                sd = copy.copy(sd)
                sd.color = _resolve_color(sd.color, palette)
                setattr(border, side, sd)
        st["border"] = border
    return st


# ── Formulas ──────────────────────────────────────────────────────────────────
def col_l2n(s: str) -> int:
    n = 0
    for ch in s.upper():
        n = n * 26 + (ord(ch) - 64)
    return n


def col_n2l(n: int) -> str:
    if n < 1 or n > 16384:
        raise ValueError(f"{n} is out of bounds. Excel supports columns from 1 to 16384")
    return get_column_letter(n)


def _decode(addr: str):
    m = re.fullmatch(r"\$?([A-Za-z]+)\$?([0-9]+)", addr)
    return col_l2n(m.group(1)), int(m.group(2))


_CAND = re.compile(r"(([a-z_\-0-9]*)!)?([a-z0-9_$]{2,})([(])?", re.I)
_CR = re.compile(r"^([$])?([a-z]+)([$])?([1-9][0-9]*)$", re.I)


def slide_formula(formula: str, from_cell: str, to_cell: str) -> str:
    """exceljs/lib/utils/shared-formula slideFormula."""
    oc, orow = _decode(from_cell)
    tc, trow = _decode(to_cell)

    def rep(m):
        ref, sheet, addr, paren = m.group(0), m.group(1), m.group(3), m.group(4)
        if paren:
            return ref
        mm = _CR.match(addr)
        if not mm:
            return ref
        cd, cs, rd, rs = mm.group(1), mm.group(2).upper(), mm.group(3), mm.group(4)
        if len(cs) > 3 or (len(cs) == 3 and cs > "XFD"):
            return ref
        col, row = col_l2n(cs), int(rs)
        if not cd:
            col += tc - oc
        if not rd:
            row += trow - orow
        return (sheet or "") + (cd or "") + col_n2l(col) + (rd or "") + str(row)

    return _CAND.sub(rep, formula)


def tpl_slide_formula(formula, from_cell, to_cell) -> str:
    """_tplSlideFormula: string literals cut out first; to-the-bottom ranges kept on row 1048576."""
    parts = re.split(r'("(?:[^"]|"")*")', str(formula))
    out = []
    for k, part in enumerate(parts):
        if k % 2:
            out.append(part)
        else:
            s = slide_formula(part, from_cell, to_cell)
            s = re.sub(r"([A-Z]{1,3}\$?)(\d{7,})",
                       lambda m: f"{m.group(1)}1048576" if int(m.group(2)) > XL_MAX_ROWS else m.group(0), s)
            out.append(s)
    return "".join(out)


def retarget_formula(formula: str, r: int, pat: int) -> str:
    """dReportClusterTemplate.retargetFormula: refs to the pattern row -> r, to the row above -> r-1."""
    rx = re.compile(r"([$]?[A-Z]{1,3}[$]?)(" + str(pat) + "|" + str(pat - 1) + r")(?![0-9])")
    return rx.sub(lambda m: m.group(1) + str(r if int(m.group(2)) == pat else r - 1), formula)


def _formula_text(cell):
    """ExcelJS cell.formula (no '='), translated for a shared child (openpyxl already translates)."""
    v = cell.value
    if isinstance(v, str) and cell.data_type == "f":
        return v[1:] if v.startswith("=") else v
    if _is_formula_obj(v):
        t = getattr(v, "text", None)
        if isinstance(t, str):
            return t[1:] if t.startswith("=") else t
    return None


_EXT_REF = re.compile(r"\[\d+\]")
_SHEET_REF = re.compile(r"(^|[^A-Za-z0-9_$])'?[^'!]*'?!")


# ── Tokens ────────────────────────────────────────────────────────────────────
_TOKEN = re.compile(r"\{([A-Za-z0-9_]+)\}")


def _sub(s: str, tokens: dict) -> str:
    def rep(m):
        k = m.group(1).upper()
        return js_str(tokens[k]) if k in tokens else m.group(0)
    return _TOKEN.sub(rep, s)


def tokenise(v, tokens):
    """_tokenise: {TOKEN} in a header value (strings and rich text)."""
    if isinstance(v, F):
        return v
    if isinstance(v, str):
        return _sub(v, tokens) if "{" in v else v
    if CellRichText is not None and isinstance(v, CellRichText):
        out = CellRichText()
        for x in v:
            if isinstance(x, TextBlock):
                out.append(TextBlock(x.font, _sub(x.text or "", tokens)))
            else:
                out.append(_sub(str(x), tokens))
        return out
    return v


def tpl_tokens(data: dict, extra: dict | None) -> dict:
    """_tplTokens: per-column tokens resolved from the rows a sheet holds, then the caller's own."""
    t = {}
    cols = data.get("columns") or []
    rows = data.get("rows") or []
    for i, c in enumerate(cols):
        first, many = None, False
        for r in rows:
            v = "" if i >= len(r) or r[i] is None else js_str(r[i])
            if first is None:
                first = v
            elif v != first:
                many = True
                break
        t[js_str(c).upper()] = "ALL" if many else ("" if first is None else first)
    if t.get("NAME1") and t["NAME1"] != "ALL":
        t["SITE"] = re.sub(r"^RDC[-_\s]*", "", t["NAME1"], flags=re.I) or t["NAME1"]
    elif t.get("NAME1"):
        t["SITE"] = "ALL"
    dv = data.get("date") or (extra.get("DATE") if extra else None) or ""
    day = slice_(js_str(dv), 0, 10)
    if day:
        t["DATE"] = day
        p = day.split("-")
        y, m, d = (p + [None, None, None])[:3]
        if y and m and d:
            t["DATE_DMY"] = f"{d}-{m}-{y}"
            t["DATE_MDY"] = f"{m}-{d}-{y}"
    t["ROWS"] = str(len(rows))
    return {**t, **(extra or {})}


def tpl_apply_tokens(sheet: Sheet, tokens: dict):
    ws = sheet.ws
    for (r, c) in sorted(ws._cells):
        if (r, c) in sheet.master:
            continue          # a slave's value IS its master's, which is visited first
        cell = ws._cells[(r, c)]
        v = cell.value
        if isinstance(v, str) and cell.data_type == "s":
            if "{" in v:
                cell.value = _sub(v, tokens)
        elif CellRichText is not None and isinstance(v, CellRichText):
            if any("{" in (x.text if isinstance(x, TextBlock) else str(x)) for x in v):
                cell.value = tokenise(v, tokens)


# ── The in-memory pour (_tplPour / _tplPourInto) ──────────────────────────────
def _set_value(sheet: Sheet, r, c, value):
    """ws.getRow(r).getCell(c).value = value - a new cell first takes its row / column style."""
    ws = sheet.ws
    fresh = (r, c) not in ws._cells
    st = effective_style(sheet, r, c) if fresh else None
    cell = ws.cell(row=r, column=c)
    if fresh and st:
        apply_style(cell, st)
    if isinstance(value, F):
        cell.value = "=" + str(value)
    elif isinstance(value, str):
        cell.value = _XML_DROP.sub("", value)
        if cell.value.startswith("="):
            cell.data_type = "s"
    else:
        cell.value = value
    return cell


def tpl_pour_into(sheet: Sheet, data: dict, extra_tokens: dict, rows: dict):
    ws = sheet.ws
    name_row, data_row = rows["nameRow"], rows["dataRow"]
    append = data_row == 0
    start_row = max(last_value_row(sheet) + 1, name_row + 1) if append else data_row
    pattern_row = 0 if append else data_row
    cols = data.get("columns") or []
    drows = data.get("rows") or []
    idx = {}
    for i, c in enumerate(cols):
        idx[js_str(c).upper()] = i                  # a later duplicate wins, as Map.set does
    col_for = []
    for c in sorted(cc for (rr, cc) in ws._cells if rr == name_row):
        if sheet.value(name_row, c) is None:
            continue
        t = cell_text(sheet, name_row, c)
        key = "" if t is None else trim(t).upper()
        if key in idx:
            col_for.append((c, idx[key]))
    numeric_src = {src for (_c, src) in col_for
                   if any(src < len(r) and is_num(r[src]) for r in drows)}
    mapped = {c for (c, _s) in col_for}
    drag, sample = [], []
    pat_cells = []
    if pattern_row:
        for c in sorted(cc for (rr, cc) in ws._cells if rr == pattern_row):
            if sheet.value(pattern_row, c) is None:
                continue
            if c in mapped:
                continue
            cell = ws._cells[(pattern_row, c)] if (pattern_row, c) not in sheet.master else \
                ws._cells[sheet.master[(pattern_row, c)]]
            f = _formula_text(cell) if (pattern_row, c) not in sheet.master else None
            if f:
                drag.append((c, f, f"{get_column_letter(c)}{pattern_row}"))
            else:
                sample.append(c)
        for c in sample:
            rc = sheet.master.get((pattern_row, c), (pattern_row, c))
            ws.cell(row=rc[0], column=rc[1]).value = None
        last_c = max((cc for (rr, cc) in ws._cells if rr == pattern_row), default=0)
        pat_cells = [(c, ws.cell(row=pattern_row, column=c)) for c in range(1, last_c + 1)]
    for i, row in enumerate(drows):
        tr = start_row + i
        for (c, f, frm) in drag:
            to = f"{get_column_letter(c)}{tr}"
            _set_value(sheet, tr, c, F(f if i == 0 else tpl_slide_formula(f, frm, to)))
        if pattern_row and i > 0:
            for c, pc in pat_cells:
                tgt = ws.cell(row=tr, column=c)
                if pc.has_style:
                    tgt._style = copy.copy(pc._style)
                else:
                    tgt._style = copy.copy(pc._style)
                    apply_style(tgt, effective_style(sheet, pattern_row, c))
        for (c, src) in col_for:
            v = row[src] if src < len(row) else UNDEF
            blank = v is None or v is UNDEF or (isinstance(v, str) and trim(v) == "")
            if blank:
                _set_value(sheet, tr, c, None if src in numeric_src else "NA")
                continue
            n = finite_num(v)
            _set_value(sheet, tr, c, xl_num(n) if n is not None else _cell_val(v))
    tpl_apply_tokens(sheet, tpl_tokens(data, extra_tokens))


def _cell_val(v):
    if isinstance(v, (list, dict)):
        return js_str(v)
    return v


def load_template(path, *, cached=False):
    wb = load_workbook(path, rich_text=True)
    cws = None
    if cached:
        cws = _CachedValues(path)
    return wb, cws


class _CachedValues:
    """The cached results of the template's formula cells (ExcelJS cell.value.result), read lazily
    in read-only mode - a second full load would double the cost of every export."""

    def __init__(self, path):
        self.path = path
        self._cells = None

    def get(self, rc):
        if self._cells is None:
            self._cells = {}
            try:
                wb = load_workbook(self.path, data_only=True, read_only=True)
                ws = wb.worksheets[0]
                for row in ws.iter_rows():
                    for cell in row:
                        if getattr(cell, "value", None) is not None:
                            self._cells[(cell.row, cell.column)] = (cell.value, cell.data_type)
                wb.close()
            except Exception:  # noqa: BLE001
                pass
        return self._cells.get(rc)


def tpl_pour(data: dict, extra_tokens: dict, file, rows: dict) -> bytes:
    """_tplPour: { columns, rows } poured into the template at `file`; the xlsx bytes."""
    wb, _ = load_template(file)
    for ws in wb.worksheets:              # ExcelJS writes back every format un-escaped
        for cell in ws._cells.values():
            nf = cell.number_format
            if nf and "\\" in nf:
                cell.number_format = unescape_fmt(nf)
    sheet = Sheet(wb.worksheets[0])
    tpl_pour_into(sheet, data, extra_tokens, rows)
    calc = wb.calculation or CalcProperties()
    calc.fullCalcOnLoad = True
    wb.calculation = calc
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


# ── Streaming writers ─────────────────────────────────────────────────────────
class NameSet:
    """The `used` tab-name set shared across raw and template tabs of one workbook."""

    def __init__(self):
        self.used = set()

    def name(self, label) -> str:
        s = "BLANK" if label is None or label == "" or label is UNDEF else js_str(label)
        n = slice_(trim(re.sub(r"[:\\/?*\[\]]+", "-", s)), 0, 31) or "BLANK"
        if n.upper() in self.used:
            i = 2
            while f"{slice_(n, 0, 28)}_{i}".upper() in self.used:
                i += 1
            n = f"{slice_(n, 0, 28)}_{i}"
        self.used.add(n.upper())
        return n


def new_writer():
    return Workbook(write_only=True)


def _iter_rows(rows, cancelled=None):
    if rows is None:
        return
    for r in rows:
        yield r


def _row_cells(ws, cells: dict):
    """A row for ws.append from {col: WriteOnlyCell|value}."""
    if not cells:
        return []
    last = max(cells)
    return [cells.get(c) for c in range(1, last + 1)]


def stream_raw_tabs(tabs, out_path=None, *, writer=None, used: NameSet | None = None):
    """_streamRawTabs: bold header + rows per tab, no template. Returns {tabs, sheets, rows}.

    As ExcelJS wrote it: the header row is bold and carries an autofilter over its columns. ExcelJS
    took `ws.views` AFTER the sheet was opened, which its streaming writer ignores - so the Node
    files have no frozen header row, and neither do these."""
    wb = writer or new_writer()
    used = used if used is not None else NameSet()
    MAX = XL_MAX_ROWS - 1
    tab_count = sheets = nrows = 0
    bold = Font(bold=True)
    for tab in tabs:
        cols = tab.get("columns") or []
        text_cols = tab.get("textCols") or set()
        state = {"part": 0, "ws": None, "in": 0}

        def open_():
            state["part"] += 1
            nm = tab.get("name") if state["part"] == 1 else f"{js_str(tab.get('name'))} ({state['part']})"
            ws = wb.create_sheet(used.name(nm))
            hdr = []
            for c in cols:
                cell = wcell(ws, _hdr_val(c))
                cell.font = bold
                hdr.append(cell)
            ws.append(hdr)
            if cols:
                ws.auto_filter.ref = f"A1:{get_column_letter(len(cols))}1"
            state["ws"], state["in"] = ws, 0
            return ws

        open_()
        sheets += 1
        tab_count += 1
        for rec in _iter_rows(tab.get("rows")):
            if state["in"] >= MAX:
                open_()
                sheets += 1
            vals = []
            for j, v in enumerate(rec):
                if v == "" or v is None or v is UNDEF:
                    vals.append(None)
                    continue
                if j in text_cols:
                    vals.append(_cell_val(v))
                else:
                    n = finite_num(v)
                    vals.append(xl_num(n) if n is not None and trim(js_str(v)) != "" else _cell_val(v))
                if needs_cell(vals[-1]):
                    vals[-1] = wcell(state["ws"], vals[-1])
            state["ws"].append(vals)
            state["in"] += 1
            nrows += 1
    if writer is None:
        wb.save(out_path)
    return {"tabs": tab_count, "sheets": sheets, "rows": nrows}


def _hdr_val(c):
    if c is None or c is UNDEF:
        return None
    if isinstance(c, str):
        return c
    if is_num(c):
        return xl_num(c)
    return js_str(c)


def stream_tabs_into_template(tabs, *, template_path, name_row=None, data_row=0, filename=None,
                              writer=None, used_names: NameSet | None = None, max_rows_per_sheet=None):
    """dReportClusterTemplate.streamTabsIntoTemplate. tabs: iterable of
    {name, columns, rows (iterable), tokens, textCols}. Returns {tabs, sheets, rows}."""
    if not template_path:
        raise ValueError("streamTabsIntoTemplate needs opts.templatePath")
    if not filename and writer is None:
        raise ValueError("streamTabsIntoTemplate needs opts.filename")
    twb, cws = load_template(template_path, cached=True)
    if not twb.worksheets:
        raise ValueError("the template workbook has no sheets")
    tws = twb.worksheets[0]
    sh = Sheet(tws, cws)
    palette = parse_theme_palette(twb)
    NAME_ROW = name_row or 1
    DATA_ROW = data_row or 0

    def read_style(r, c):
        st = effective_style(sh, r, c)
        out = {}
        if st.get("numFmt"):
            out["numFmt"] = st["numFmt"]
        for k in ("font", "alignment", "border"):
            if st.get(k) is not None:
                out[k] = st[k]
        if st.get("fill") is not None and getattr(st["fill"], "fill_type", None):
            out["fill"] = st["fill"]
        return resolve_style_colors(out, palette)

    max_col = max(sh.max_col(), 1)
    # ExcelJS: the last row holding a non-blank value (rich text counts, whatever it says).
    last_value = 0
    for (r, c) in sorted(tws._cells):
        v = sh.value(r, c)
        if v is None:
            continue
        if isinstance(v, str) and sh.kind(r, c) is None and trim(v) == "":
            continue
        last_value = max(last_value, r)

    append = not DATA_ROW
    header_last = last_value if append else DATA_ROW - 1
    first_data_row = max(header_last + 1, NAME_ROW + 1) if append else DATA_ROW

    tpl_names = {}
    for c in range(1, max_col + 1):
        t = None
        if sh.value(NAME_ROW, c) is not None:
            v = sh.value(NAME_ROW, c)
            rt = _rich_text(v)
            t = rt if rt is not None else cell_text(sh, NAME_ROW, c)
        tpl_names[c] = "" if t is None else trim(t).upper()

    def freeze(r, c):
        v = sh.value(r, c)
        rc = sh.master.get((r, c), (r, c))
        cell = tws._cells.get(rc)
        if cell is None or v is None:
            return v
        if not (cell.data_type == "f" or _is_formula_obj(v)):
            if cell.data_type == "e" or getattr(cell, "hyperlink", None) is not None:
                return v
            return v
        f = _formula_text(cell)
        reaches = any(int(m.group(1)) >= first_data_row
                      for m in re.finditer(r"[$]?[A-Z]{1,3}[$]?(\d+)", f or ""))
        bad = f is None or _EXT_REF.search(f) or _SHEET_REF.search(f) or not reaches
        if bad:
            res = None
            ok = False
            if cws is not None:
                cc = cws.get(rc)
                # ExcelJS drops a cached result whose <v> parses falsy (0, false, ''): no result.
                if cc is not None and cc[1] != "e" and not (cc[0] == 0 or cc[0] == ""):
                    res, ok = cc[0], True
            return res if ok else ""
        return F(f)

    header_rows = []
    for r in range(1, header_last + 1):
        cells = []
        for c in range(1, max_col + 1):
            st = effective_style(sh, r, c)
            if sh.value(r, c) is None and not has_any_style(st):
                continue
            cells.append((c, freeze(r, c), read_style(r, c)))
        rd = tws.row_dimensions[r] if r in tws.row_dimensions else None
        header_rows.append({"n": r, "height": rd.ht if rd is not None else None,
                            "outline": (rd.outlineLevel or 0) if rd is not None else 0,
                            "hidden": bool(rd.hidden) if rd is not None else False, "cells": cells})
    merges = []
    for rng in tws.merged_cells.ranges:
        if rng.max_row <= header_last:
            merges.append(rng.coord)

    col_props = {}
    for c in range(1, max_col + 1):
        cd = sh.cols.get(c)
        col_props[c] = {"width": cd.width if cd is not None and cd.customWidth else None,
                        "style": _dim_style(cd), "outline": (cd.outlineLevel or 0) if cd is not None else 0,
                        "hidden": bool(cd.hidden) if cd is not None else False}
    pat_style, pat_formula = {}, {}
    if not append:
        for c in range(1, max_col + 1):
            pat_style[c] = read_style(DATA_ROW, c)
            pc = tws._cells.get((DATA_ROW, c))
            if pc is not None and (pc.data_type == "f" or _is_formula_obj(pc.value)) \
                    and (DATA_ROW, c) not in sh.master:
                f = _formula_text(pc)
                if isinstance(f, str) and f != "" and not _EXT_REF.search(f) and not _SHEET_REF.search(f):
                    pat_formula[c] = f
    pat_rd = tws.row_dimensions[DATA_ROW] if (not append and DATA_ROW in tws.row_dimensions) else None
    pat_height = pat_rd.ht if pat_rd is not None else None

    start_row = first_data_row
    cap = XL_MAX_ROWS - (start_row - 1)
    if max_rows_per_sheet:
        cap = min(int(max_rows_per_sheet), cap)
    MAX_ROWS = max(1, cap)

    own = writer is None
    wb = writer or new_writer()
    used = used_names if used_names is not None else NameSet()
    tpl_filter = None
    ref = tws.auto_filter.ref if tws.auto_filter is not None else None
    if ref:
        m = re.fullmatch(r"([A-Z]+)(\d+):([A-Z]+)(\d+)", str(ref).replace("$", ""))
        if m:
            tpl_filter = (m.group(1), int(m.group(2)), m.group(3))

    proto_cache = {}

    def styled(ws, value, st):
        """A WriteOnlyCell wearing style `st` (style array built once per distinct style)."""
        cell = wcell(ws, value)
        if st:
            key = id(st)
            arr = proto_cache.get((id(ws.parent), key))
            if arr is None:
                apply_style(cell, st)
                proto_cache[(id(ws.parent), key)] = (copy.copy(cell._style), st)
            else:
                cell._style = copy.copy(arr[0])
        return cell

    def start_sheet(name, tokens):
        s = wb.create_sheet(name)
        fmt = tws.sheet_format
        s.sheet_format.defaultRowHeight = fmt.defaultRowHeight
        s.sheet_format.defaultColWidth = fmt.defaultColWidth
        s.sheet_format.outlineLevelRow = fmt.outlineLevelRow
        s.views = copy.deepcopy(tws.views)
        if tws.sheet_properties.outlinePr is not None:
            s.sheet_properties.outlinePr = copy.copy(tws.sheet_properties.outlinePr)
        for c in range(1, max_col + 1):
            cp = col_props[c]
            letter = get_column_letter(c)
            if cp["width"] is None and not cp["style"] and not cp["outline"] and not cp["hidden"]:
                continue
            cd = ColumnDimension(s, index=letter)
            if cp["width"] is not None:
                cd.width = cp["width"]
            if cp["style"]:
                apply_style(cd, cp["style"])
            if cp["outline"]:
                cd.outlineLevel = cp["outline"]
            if cp["hidden"]:
                cd.hidden = True
            s.column_dimensions[letter] = cd
        merged_slaves = set()
        for rng in merges:
            cr = CellRange(rng)
            if any(_intersects(x, cr) for x in s.merged_cells.ranges):
                continue
            s.merged_cells.add(cr)
            for r in range(cr.min_row, cr.max_row + 1):
                for c in range(cr.min_col, cr.max_col + 1):
                    if (r, c) != (cr.min_row, cr.min_col):
                        merged_slaves.add((r, c))
        row_no = 0
        for hr in header_rows:
            while row_no < hr["n"] - 1:
                row_no += 1
                s.append([])
            rdim = {}
            if hr["height"] is not None:
                rdim["ht"] = hr["height"]
            if hr["outline"]:
                rdim["outlineLevel"] = hr["outline"]
            if hr["hidden"]:
                rdim["hidden"] = True
            if rdim:
                s.row_dimensions[hr["n"]] = RowDimension(s, index=hr["n"], **rdim)
            cells = {}
            for (c, v, st) in hr["cells"]:
                val = v if v is not None else ""
                if tokens:
                    val = tokenise(val, tokens)
                    if st and isinstance(st.get("numFmt"), str) and "{" in st["numFmt"]:
                        st = {**st, "numFmt": tokenise(st["numFmt"], tokens)}
                if (hr["n"], c) in merged_slaves:
                    val = None
                cells[c] = styled(s, val, st)
            s.append(_row_cells(s, cells))
            row_no += 1
        return {"ws": s, "row": row_no}

    def finish_sheet(sw, filled):
        if tpl_filter:
            last = max(tpl_filter[1], start_row + filled - 1)
            sw["ws"].auto_filter.ref = f"{tpl_filter[0]}{tpl_filter[1]}:{tpl_filter[2]}{last}"

    total_rows = total_sheets = tab_count = 0
    for tab in tabs:
        if not tab:
            continue
        idx = {}
        for i, c in enumerate(tab.get("columns") or []):
            idx[js_str(c).upper()] = i
        wire = [(c, idx[tpl_names[c]]) for c in range(1, max_col + 1)
                if tpl_names.get(c) and tpl_names[c] in idx]
        text_cols = tab.get("textCols") or set()
        tname = tab.get("name")
        base = used.name(tname if tname is not None and tname != "" else tws.title)
        st_ = {"part": 0, "sw": None, "in": 0}

        def open_():
            st_["part"] += 1
            nm = base if st_["part"] == 1 else used.name(f"{base} ({st_['part']})")
            st_["sw"] = start_sheet(nm, tab.get("tokens"))
            st_["in"] = 0

        open_()
        total_sheets += 1
        tab_count += 1
        for rec in _iter_rows(tab.get("rows")):
            if st_["in"] >= MAX_ROWS:
                finish_sheet(st_["sw"], st_["in"])
                open_()
                total_sheets += 1
            sw = st_["sw"]
            r = start_row + st_["in"]
            ws = sw["ws"]
            while sw["row"] < r - 1:
                sw["row"] += 1
                ws.append([])
            if pat_height is not None:
                ws.row_dimensions[r] = RowDimension(ws, index=r, ht=pat_height)
            cells = {}
            for (c, src) in wire:
                if c in pat_formula:
                    continue
                raw = rec[src] if src < len(rec) else None
                num = None
                if not (raw == "" or raw is None or raw is UNDEF or src in text_cols):
                    num = finite_num(raw)
                if num is not None and trim(js_str(raw)) != "":
                    val = xl_num(num)
                else:
                    val = "" if raw is None or raw is UNDEF else _cell_val(raw)
                if append:
                    st = col_props[c]["style"] if c in col_props else None
                else:
                    st = pat_style.get(c)
                cells[c] = styled(ws, val, st)
            for c in pat_formula:
                st = pat_style.get(c)
                cells[c] = styled(ws, F(retarget_formula(pat_formula[c], r, DATA_ROW)), st)
            if append:
                # ExcelJS gives a new cell its column's style; apply_style above already did, but a
                # column with no style leaves the default.
                pass
            ws.append(_row_cells(ws, cells))
            sw["row"] = r
            st_["in"] += 1
            total_rows += 1
        finish_sheet(st_["sw"], st_["in"])

    if own:
        wb.save(filename)
    return {"tabs": tab_count, "sheets": total_sheets, "rows": total_rows}


def _intersects(a, b) -> bool:
    return not (a.max_row < b.min_row or b.max_row < a.min_row or a.max_col < b.min_col or b.max_col < a.min_col)


class F(str):
    """A live formula (text without '='), as opposed to a string that merely starts with '='."""


_XML_DROP = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def _out_val(v):
    if isinstance(v, F):
        return "=" + str(v)
    if isinstance(v, (datetime, date)) or v is None:
        return v
    if is_num(v):
        return xl_num(v)
    if isinstance(v, str):
        return _XML_DROP.sub("", v)
    return v


def wcell(ws, v, st=None):
    """A WriteOnlyCell holding v as ExcelJS wrote it: text stays text even when it starts with '='."""
    is_formula = isinstance(v, F)
    val = _out_val(v)
    cell = WriteOnlyCell(ws, value=val)
    if isinstance(val, str) and not is_formula and val.startswith("="):
        cell.data_type = "s"
    if st:
        apply_style(cell, st)
    return cell


def needs_cell(v) -> bool:
    return isinstance(v, str) and (v.startswith("=") or bool(_XML_DROP.search(v)))
