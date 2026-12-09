"""[MERGED FROM V2PULSE - pulse/modules/mis_xl_format.py @78d1658; only the imports changed.]

Excel-style column formatting for the MIS explorers (V2Pulse addition, 6-Nov-2026).

A mis.admin formats COLUMNS (never single cells - the rows change with every build, filter and page), for everyone, from
the explorer's Format bar (pages/sx-format.js). It is kept in the explorer's config row next to the column set, names and
layout, as  config.formats = {column id: {cell, head, num, rules}}:

  cell / head   {b, i, u: 1, fc / bg: "#RRGGBB", al: "l"|"c"|"r"}         font, fill, alignment of the cells / heading
  num           {dec: 0-6, sep: "in"|"none", unit: "1"|"L"|"C", neg: "red"|"minus"|"paren"|"redparen", blank: "dash"|"zero"}
  rules         conditional formatting, in priority order (first wins on a clash, stop = stop if true):
                {t: "cell", op: gt|gte|lt|lte|eq|ne|between|nbetween|blank|notblank, v1, v2, s: style}
                {t: "cmp", op: gt|gte|lt|lte|eq|ne, col: other column id, s}     compare with another column, same row
                {t: "text", op: contains|ncontains|is|starts|ends|blank|notblank, v1, s}   store / product columns
                {t: "top"|"bottom", n, pct, s} · {t: "avg", above, s}
                {t: "scale", c: [2-3 colours]} · {t: "bar", c} · {t: "icons", set: arrows|traffic|flags|signs, rev}
                rule thresholds are in the data's own units (rupees for value columns, % for % columns)

CELLS AND ROWS (round 2): config.formats["@r"] = {row key: style} and config.formats["@c"] = {row key: {column id: style}}
(style = cell's {b, i, u, fc, bg, al}). A row key names the row's DATA, not its place on screen, so the format follows it
through sorting, filters, paging and every daily rebuild:  "D:" [+ pick value "|"] + the Detail grain values joined by "|"
(e.g. "D:HJ10|M_JEANS"),  "T:" + the tree path ("T:ZONE=EAST/ST=HJ10").  Priority, most specific last:
column < row < cell, and the conditional rules over all of them (as in Excel).

clean_formats() checks what the page sends; ColumnXL writes the same formatting into the explorers' Excel downloads as
real Excel number formats and conditional formatting, so the sheet behaves like one formatted by hand.
"""
import math
import re

_ID = re.compile(r"^[A-Za-z0-9_]{1,80}$")
_HEX = re.compile(r"^#[0-9A-Fa-f]{6}$")
CELL_OPS = {"gt", "gte", "lt", "lte", "eq", "ne", "between", "nbetween", "blank", "notblank"}
CMP_OPS = {"gt", "gte", "lt", "lte", "eq", "ne"}
TEXT_OPS = {"contains", "ncontains", "is", "starts", "ends", "blank", "notblank"}
ICON_SETS = {"arrows": "3_arrows", "traffic": "3_traffic_lights", "flags": "3_flags", "signs": "3_symbols_circled"}
XL_OP = {"gt": ">", "gte": ">=", "lt": "<", "lte": "<=", "eq": "==", "ne": "!="}


def _num(v):
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None
    return x if math.isfinite(x) else None


# Font group (6-Nov-2026): ff font name (from FONTS), fs size in points, bd border (a all, b bottom, t top, k thick box,
# d double bottom)
FONTS = ("Calibri", "Arial", "Arial Narrow", "Segoe UI", "Tahoma", "Verdana", "Cambria", "Times New Roman", "Consolas", "Courier New")
BORDERS = {"a": {"border": 1}, "b": {"bottom": 1}, "t": {"top": 1}, "k": {"border": 2}, "d": {"bottom": 6}}
# Format Cells (12-Nov-2026): s strikethrough, u 1 single / 2 double, va t/m/b, wr wrap, ind indent 0-10,
# bx side borders {t,r,b,l: line style} with bc their colour; num.cat category, num.sym currency symbol
LINES = {"thin": 1, "medium": 2, "dashed": 3, "dotted": 4, "thick": 5, "double": 6}
SIDES = {"t": "top", "r": "right", "b": "bottom", "l": "left"}
CATS = ("gen", "num", "cur", "acc", "pct", "sci", "txt")
SYMS = ("₹", "$", "€", "£", "none")


def _style(s):
    s = s if isinstance(s, dict) else {}
    out = {k: 1 for k in ("b", "i", "u", "s", "wr") if s.get(k)}
    if s.get("u") == 2:
        out["u"] = 2
    if s.get("va") in ("t", "m", "b"):
        out["va"] = s["va"]
    ind = _num(s.get("ind"))
    if ind is not None and 1 <= ind <= 10:
        out["ind"] = int(ind)
    bx = s.get("bx") if isinstance(s.get("bx"), dict) else {}
    bx = {k: v for k, v in bx.items() if k in SIDES and v in LINES}
    if bx:
        out["bx"] = bx
    if isinstance(s.get("bc"), str) and _HEX.match(s["bc"]):
        out["bc"] = s["bc"].upper()
    for k in ("fc", "bg"):
        if isinstance(s.get(k), str) and _HEX.match(s[k]):
            out[k] = s[k].upper()
    if s.get("al") in ("l", "c", "r"):
        out["al"] = s["al"]
    if s.get("ff") in FONTS:
        out["ff"] = s["ff"]
    fs = _num(s.get("fs"))
    if fs is not None and 6 <= fs <= 36:
        out["fs"] = round(fs * 2) / 2
    if s.get("bd") in BORDERS:
        out["bd"] = s["bd"]
    return out


def _rule(r):
    if not isinstance(r, dict):
        return None
    t, s, out = r.get("t"), _style(r.get("s")), None
    if t == "cell" and r.get("op") in CELL_OPS:
        out = {"t": t, "op": r["op"]}
        if r["op"] not in ("blank", "notblank"):
            v1 = _num(r.get("v1"))
            if v1 is None:
                return None
            out["v1"] = v1
            if r["op"] in ("between", "nbetween"):
                v2 = _num(r.get("v2"))
                if v2 is None:
                    return None
                out["v2"] = v2
        if isinstance(r.get("u"), str) and r["u"] in ("1", "L", "C"):
            out["u"] = r["u"]
    elif t == "cmp" and r.get("op") in CMP_OPS and _ID.match(str(r.get("col") or "")):
        out = {"t": t, "op": r["op"], "col": str(r["col"])}
    elif t == "text" and r.get("op") in TEXT_OPS:
        out = {"t": t, "op": r["op"], "v1": " ".join(str(r.get("v1") or "").split())[:100]}
    elif t in ("top", "bottom"):
        n = _num(r.get("n"))
        if n is None or n < 1:
            return None
        out = {"t": t, "n": int(min(n, 100 if r.get("pct") else 100000)), "pct": bool(r.get("pct"))}
    elif t == "avg":
        out = {"t": t, "above": bool(r.get("above"))}
    elif t == "scale":
        c = [x.upper() for x in (r.get("c") or []) if isinstance(x, str) and _HEX.match(x)]
        if len(c) not in (2, 3):
            return None
        return {"t": t, "c": c}
    elif t == "bar":
        c = r.get("c")
        return {"t": t, "c": c.upper()} if isinstance(c, str) and _HEX.match(c) else None
    elif t == "icons" and r.get("set") in ICON_SETS:
        return {"t": t, "set": r["set"], "rev": bool(r.get("rev"))}
    if out is None:
        return None
    if not s:
        return None          # a highlight rule without a format does nothing
    out["s"] = s
    if r.get("stop"):
        out["stop"] = True
    return out


_RK = re.compile(r"^[DT]:[^\x00-\x1f]{0,300}$")


def _clean_rows(rf):
    out = {}
    for rk, s in list((rf if isinstance(rf, dict) else {}).items())[:5000]:
        st = _style(s)
        if _RK.match(str(rk)) and st:
            out[str(rk)] = st
    return out


def _clean_cells(cf):
    out = {}
    for rk, cols in list((cf if isinstance(cf, dict) else {}).items())[:5000]:
        if not _RK.match(str(rk)) or not isinstance(cols, dict):
            continue
        row = {str(k): _style(s) for k, s in list(cols.items())[:200] if _ID.match(str(k)) and _style(s)}
        if row:
            out[str(rk)] = row
    return out


def clean_formats(fm):
    """What PUT /config may store as config.formats - anything unknown is dropped."""
    out = {}
    if not isinstance(fm, dict):
        return out
    rows, cells = _clean_rows(fm.get("@r")), _clean_cells(fm.get("@c"))
    if rows:
        out["@r"] = rows
    if cells:
        out["@c"] = cells
    for k, f in list(fm.items())[:600]:
        if not _ID.match(str(k)) or not isinstance(f, dict):
            continue
        e = {}
        for part in ("cell", "head"):
            s = _style(f.get(part))
            if s:
                e[part] = s
        n, num = f.get("num") if isinstance(f.get("num"), dict) else {}, {}
        d = _num(n.get("dec"))
        if d is not None:
            num["dec"] = int(max(0, min(6, d)))
        if n.get("sep") in ("in", "none"):
            num["sep"] = n["sep"]
        if n.get("unit") in ("1", "L", "C"):
            num["unit"] = n["unit"]
        if n.get("neg") in ("red", "minus", "paren", "redparen"):
            num["neg"] = n["neg"]
        if n.get("blank") in ("dash", "zero"):
            num["blank"] = n["blank"]
        if n.get("cat") in CATS:
            num["cat"] = n["cat"]
        if n.get("sym") in SYMS:
            num["sym"] = n["sym"]
        if num:
            e["num"] = num
        rules = [x for x in (_rule(r) for r in (f.get("rules") or [])[:20]) if x]
        if rules:
            e["rules"] = rules
        if e:
            out[str(k)] = e
    return out


# ══ Excel ══════════════════════════════════════════════════════════════════════════════════════════
def _xl_style(s, base=None):
    """A cell / rule style as xlsxwriter format properties."""
    p = dict(base or {})
    if s.get("b"):
        p["bold"] = True
    if s.get("i"):
        p["italic"] = True
    if s.get("u"):
        p["underline"] = 2 if s.get("u") == 2 else 1
    if s.get("s"):
        p["font_strikeout"] = True
    if s.get("va"):
        p["valign"] = {"t": "top", "m": "vcenter", "b": "bottom"}[s["va"]]
    if s.get("wr"):
        p["text_wrap"] = True
    if s.get("ind"):
        p["indent"] = int(s["ind"])
    if s.get("fc"):
        p["font_color"] = s["fc"]
    if s.get("bg"):
        p["bg_color"] = s["bg"]
        p["pattern"] = 1
    if s.get("al"):
        p["align"] = {"l": "left", "c": "center", "r": "right"}[s["al"]]
    if s.get("ff"):
        p["font_name"] = s["ff"]
    if s.get("fs"):
        p["font_size"] = s["fs"]
    if s.get("bd") in BORDERS and not s.get("bx"):
        p.update(BORDERS[s["bd"]])
    for sd, style in (s.get("bx") or {}).items():
        if sd in SIDES and style in LINES:
            p[SIDES[sd]] = LINES[style]
            if s.get("bc"):
                p[SIDES[sd] + "_color"] = s["bc"]
    return p


def _divisor(unit):
    return 1e7 if unit == "C" else 1e5 if unit == "L" else 1


class ColumnXL:
    """The formatting of one sheet's columns. `kinds` = {column id: page format letter} (v value, q quantity, p percent
    (data in %), x decimal, d days, t text); `unit` = the viewer's Rs / Lakh / Cr choice, used where a column has none."""

    def __init__(self, wb, formats, kinds, unit, hdr_props):
        self.wb, self.fm, self.kinds, self.unit, self.hdr_props = wb, formats or {}, kinds, unit or "1", hdr_props
        self._cache = {}

    def _fmt(self, props):
        key = repr(sorted(props.items()))
        if key not in self._cache:
            self._cache[key] = self.wb.add_format(props)
        return self._cache[key]

    def f(self, k):
        return self.fm.get(k) or {}

    def col_unit(self, k):
        """The column's Rs / L / Cr, or None for a column that is not a value."""
        if self.kinds.get(k) != "v":
            return None
        return (self.f(k).get("num") or {}).get("unit") or self.unit

    def factor(self, k):
        """Sheet value = data value / factor (value columns in their unit, % columns as Excel fractions)."""
        kind = self.kinds.get(k)
        if self._plain(k):
            return 1.0
        if kind == "v":
            return _divisor(self.col_unit(k))
        return 100.0 if kind == "p" else 1.0

    def _cat(self, k):
        return (self.f(k).get("num") or {}).get("cat") or "num"

    def _plain(self, k):
        """Text, or Percentage on a column that is not already a % - shown without the unit."""
        c = self._cat(k)
        return c == "txt" or (c == "pct" and self.kinds.get(k) != "p")

    def label(self, k, label):
        if self._plain(k):
            return label
        u = self.col_unit(k)
        return label + (" (Cr)" if u == "C" else " (L)" if u == "L" else "")

    def value(self, k, v):
        """The number to write, or None (leave the cell empty), or "–" (blank shown as a dash)."""
        x = _num(v)
        blank = (self.f(k).get("num") or {}).get("blank")
        if x is None:
            return 0.0 if blank == "zero" else ("–" if blank == "dash" else None)
        return x / self.factor(k)

    def num_format(self, k):
        kind, num = self.kinds.get(k), self.f(k).get("num") or {}
        if kind == "t":
            return None
        dec = num.get("dec")
        if dec is None:
            dec = {"p": 1, "x": 2, "d": 0}.get(kind, 0)
            if kind == "v" and _divisor(self.col_unit(k)) != 1:
                dec = 2
        cat = num.get("cat") or "num"
        if cat == "txt":
            return "@"
        if cat == "gen":
            return "General"
        d0 = "." + "0" * dec if dec else ""
        if cat == "sci":
            return "0" + d0 + "E+00"
        # "#,##0" groups the Indian way (1,23,456) on a PC set to India, as the V2 machines are
        body = ("0" if num.get("sep") == "none" else "#,##0") + d0
        if kind == "p" or cat == "pct":
            body += "%"
        sym = num.get("sym") or "₹"
        sym = "" if sym == "none" else sym
        pre, post = "", ""
        if cat == "cur" and sym:
            pre = '"%s"' % sym
        elif cat == "acc":
            pre, post = ('"%s"* ' % sym if sym else ""), "_)"
        neg = num.get("neg") or ("paren" if cat == "acc" else "red")
        pos = pre + body + post
        return {"red": pos + ";[Red]-" + pre + body + post, "minus": pos, "paren": pos + ";" + pre + "(" + body + ")",
                "redparen": pos + ";[Red]" + pre + "(" + body + ")"}[neg]

    def row_style(self, rk, k):
        """The row's and the cell's own style for column k of row rk (cell over row), {} when none."""
        if not rk:
            return {}
        s = dict((self.fm.get("@r") or {}).get(rk) or {})
        s.update(((self.fm.get("@c") or {}).get(rk) or {}).get(k) or {})
        return s

    def has_cells(self):
        return bool(self.fm.get("@r") or self.fm.get("@c"))

    def cell_format(self, k, bold=False, extra=None):
        st = dict(self.f(k).get("cell") or {})
        if extra:
            st.update(extra)
        p = _xl_style(st)
        nf = self.num_format(k)
        if nf:
            p["num_format"] = nf
        if bold:
            p["bold"] = True
        return self._fmt(p) if p else None

    def head_format(self, k):
        return self._fmt(_xl_style(self.f(k).get("head") or {}, self.hdr_props))

    def conditional(self, ws, k, col, first, last, col_of):
        """Write column k's rules as Excel conditional formatting over rows first..last (0-based) of sheet column col.
        col_of = {column id: sheet column} for compare-with-column rules."""
        from xlsxwriter.utility import xl_rowcol_to_cell
        if last < first:
            return
        fac = self.factor(k)
        for r in self.f(k).get("rules") or []:
            t, o = r["t"], None
            if t in ("cell", "cmp", "text", "top", "bottom", "avg"):
                o = {"format": self._fmt(_xl_style({x: y for x, y in (r.get("s") or {}).items() if x not in ("ff", "fs")}))}
            if t == "cell":
                if r["op"] in ("blank", "notblank"):
                    o["type"] = "blanks" if r["op"] == "blank" else "no_blanks"
                elif r["op"] in ("between", "nbetween"):
                    o.update(type="cell", criteria="between" if r["op"] == "between" else "not between",
                             minimum=min(r["v1"], r["v2"]) / fac, maximum=max(r["v1"], r["v2"]) / fac)
                else:
                    o.update(type="cell", criteria=XL_OP[r["op"]], value=r["v1"] / fac)
            elif t == "cmp":
                j = col_of.get(r["col"])
                if j is None:
                    continue
                a, b = xl_rowcol_to_cell(first, col, col_abs=True), xl_rowcol_to_cell(first, j, col_abs=True)
                op = {"eq": "=", "ne": "<>"}.get(r["op"], XL_OP[r["op"]])
                o.update(type="formula", criteria=f"=AND(ISNUMBER({a}),ISNUMBER({b}),{a}*{fac:g}{op}{b}*{self.factor(r['col']):g})")
            elif t == "text":
                q = r.get("v1") or ""
                if r["op"] in ("blank", "notblank"):
                    o["type"] = "blanks" if r["op"] == "blank" else "no_blanks"
                elif r["op"] == "is":
                    o.update(type="cell", criteria="==", value='"%s"' % q.replace('"', '""'))
                else:
                    o.update(type="text", value=q, criteria={"contains": "containing", "ncontains": "not containing",
                                                             "starts": "begins with", "ends": "ends with"}[r["op"]])
            elif t in ("top", "bottom"):
                o.update(type=t, value=r["n"])
                if r.get("pct"):
                    o["criteria"] = "%"
            elif t == "avg":
                o.update(type="average", criteria="above" if r.get("above") else "below")
            elif t == "scale":
                c = r["c"]
                o = ({"type": "2_color_scale", "min_color": c[0], "max_color": c[1]} if len(c) == 2 else
                     {"type": "3_color_scale", "min_color": c[0], "mid_color": c[1], "max_color": c[2]})
            elif t == "bar":
                o = {"type": "data_bar", "bar_color": r["c"]}
            elif t == "icons":
                o = {"type": "icon_set", "icon_style": ICON_SETS[r["set"]], "reverse_icons": bool(r.get("rev"))}
            if o is None:
                continue
            if r.get("stop"):
                o["stop_if_true"] = True
            try:
                ws.conditional_format(first, col, last, col, o)
            except Exception:  # noqa: BLE001 - an older xlsxwriter without stop_if_true: the rule without it
                o.pop("stop_if_true", None)
                ws.conditional_format(first, col, last, col, o)
