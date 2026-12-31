"""Store master and product master columns as optional filters of an uploaded export list (31-Dec-2026).

An uploaded row is a set of conditions that must ALL hold; the rows of a list are added together. The main keys are
ST_CD, ARTICLE_NUMBER, GEN_ART_NUMBER and CLR; any column of the two masters can stand beside them or replace them
(ZONE + MAJ_CAT with no article at all). A column the report itself shows is compared with the report's own value, so
MAJ_CAT = L_JEANS never brings the same article's B-L_JEANS row; any other column is looked up in its master.

A list that uses only the main keys the way it always could stays a list of 4-tuples and never comes here. A row here
is (st, art, gen, clr, ((column, value), ...)) with None for "any".
"""
from __future__ import annotations

import re

STORE = {c: c for c in ("ZONE", "ZONE_RETAIL", "REG", "AREA", "STATE", "ST_NM", "ST_FULL_NM", "ST_PART", "ST_TYP", "ST_STAT",
                        "OLD_NEW", "RDC_CD", "RDC_NM")}
# Dates and costs are left out: Excel rewrites them, so an exact match would fail for no visible reason.
_NOT = {"ARTICLE_CREATION_DATE", "ARTICLE_COST", "MAJOR_CATEGORY_DESCRIPTION"}
_ALIAS = {"SEGMENT": "SEG", "DIVISION": "DIV", "SUB_DIVISION": "SUB_DIV", "SUBDIV": "SUB_DIV", "MAJOR_CATEGORY": "MAJ_CAT", "MAJCAT": "MAJ_CAT",
          "MAJOR_CATEGORY_DESCRIPTION": "MAJ_CAT", "REGION": "REG", "STORE_NAME": "ST_NM", "RANGE_SEGMENT": "REG_SEG", "RNG_SEG": "REG_SEG",
          "SEASON": "SSN", "SIZE": "NEW_SIZE_DESC", "GEN_ARTICLE_DESC": "GEN_ART_DESC", "ARTICLE_DESCRIPTION": "ARTICLE_DESC",
          "MERCHANDISE_CATEGORY_CODE": "MC_CODE", "MERCHANDISE_CATEGORY_DESCRIPTION": "MC_DESC", "ARTICLE_TYPE": "ART_TYPE",
          "M_MACRO_MVGR": "MACRO_MVGR", "M_MAIN_MVGR": "MAIN_MVGR"}
_NUM = {"MRP", "VENDOR_CODE", "MERGE_VENDOR_CODE", "MC_CODE", "MAJOR_CATEGORY_CODE", "SUB_CATEGORY_CODE", "PAK_SZ", "REF_ART"}
MAX_SHAPES = 40
MAX_VARIANT_ROWS = 10_000_000      # stock lines of the day for the articles given; the whole report is ~3 times that and never finishes


def product() -> dict:
    """{report column: product master column}"""
    from .routes import sf_mis_report as M
    b = M.base
    out = {"SEG": "SEGMENT", "MAJ_CAT": "MAJOR_CATEGORY_DESCRIPTION", "GEN_ART_DESC": "GEN_ARTICLE_DESC", "ARTICLE_DESC": "ARTICLE_DESCRIPTION",
           "NEW_SIZE_DESC": "NEW_SIZE_DESC", "NEW_COLOR_DESC": "NEW_COLOR_DESC"}
    for m in (b.PROD_ATTR_MAP, b.MAP_ATTR_MAP, b.REPORT_PROD_EXTRA):
        out.update({k: v for k, v in m.items() if k != b.NOM_COL and k not in _NOT and k not in out})
    return out


def column(heading) -> str | None:
    """The filter column a heading names, or None."""
    h = re.sub(r"[^A-Z0-9]+", "_", str(heading if heading is not None else "").upper()).strip("_")
    h = _ALIAS.get(h, h)
    return h if h in STORE or h in product() else None


def value(v) -> str | None:
    s = str(v if v is not None else "").strip().upper()
    return (s[:-2] if re.fullmatch(r"\d+\.0", s) else s) or None


def text(k) -> str:
    return ", ".join(f"{c} = {v}" for c, v in (k[4] if len(k) > 4 else ()))


# ── SQL ──────────────────────────────────────────────────────────────────────────────────────────
def norm(col: str, x: str) -> str:
    """One spelling for both sides: trimmed capitals, blank = NA (how exports print it), 499 = 499.00."""
    t = f"COALESCE(NULLIF(UPPER(TRIM({x}::VARCHAR)), ''), 'NA')"
    return f"COALESCE(TRY_TO_DECIMAL({t}, 38, 2)::VARCHAR, {t})" if col in _NUM else t


class Plan:
    """The uploaded rows in temporary tables, and the pieces of SQL made from them."""

    def __init__(self, cur, keys, table: str, variants: bool):
        from .routes import sf_mis_report as M
        from .variant_export import _COLOURS, _PM, ExportError
        self.cur, self.t, self.variants, self.prod = cur, table, variants, product()
        self.cols = sorted({c for k in keys for c, _v in k[4]})
        self.at = {c: f"F{i}" for i, c in enumerate(self.cols)}
        rows = []
        for i, k in enumerate(keys):
            x = dict(k[4])
            rows.append((i, *k[:4], *(x.get(c) for c in self.cols)))
        names = ["RID", "ST", "ART", "GEN", "CLR", *self.at.values()]
        cur.execute(f"CREATE TEMPORARY TABLE {table} (RID NUMBER, ST VARCHAR, ART NUMBER(38,0), GEN NUMBER(38,0), CLR VARCHAR"
                    + "".join(f", {f} VARCHAR" for f in self.at.values()) + ")")
        for i in range(0, len(rows), 5000):
            cur.executemany(f"INSERT INTO {table} ({', '.join(names)}) VALUES ({', '.join(['%s'] * len(names))})", rows[i:i + 5000])
        for c in self.cols:          # the same spelling as the masters and the report
            if c in _NUM:
                cur.execute(f"UPDATE {table} SET {self.at[c]} = {norm(c, self.at[c])} WHERE {self.at[c]} IS NOT NULL")
        shapes: dict = {}
        for k in keys:
            shape = tuple(n for n, v in zip(("ST", "ART", "GEN", "CLR"), k[:4]) if v is not None) + tuple(sorted(c for c, _v in k[4]))
            open_na = any(v == "NA" for c, v in k[4] if c in self.prod) or k[3] == "NA"
            shapes[shape] = shapes.get(shape, False) or open_na
        if len(shapes) > MAX_SHAPES:
            raise ExportError(400, f"The rows fill {len(shapes)} different combinations of columns - the limit is {MAX_SHAPES}. Split the file.")
        self.shapes = shapes
        self.stores_sql = "(SELECT UPPER(TRIM(ST_CD)) ST" + "".join(f", {norm(c, STORE[c])} {c}" for c in self.cols if c in STORE) + f" FROM {M.base.STORE_TBL})"
        self.prod_sql = ("(SELECT TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) GEN, TRY_TO_NUMBER(ARTICLE_NUMBER) ART, " + norm("", "NEW_COLOR_CODE") + " CODE"
                         + "".join(f", {norm(c, self.prod[c])} \"{c}\"" for c in self.cols if c in self.prod) + f" FROM {_PM})")
        self.clr_sql = f"(SELECT CODE NM, CODE FROM ({_COLOURS}) UNION SELECT NM, CODE FROM ({_COLOURS}))"

    def _where(self, shape):
        have = {"ST": "ST", "ART": "ART", "GEN": "GEN", "CLR": "CLR", **self.at}
        return " AND ".join(f"k.{f} IS {'NOT ' if c in shape else ''}NULL" for c, f in have.items())

    def _store_join(self, shape):
        on = (["s.ST = k.ST"] if "ST" in shape else []) + [f"s.{c} = k.{self.at[c]}" for c in shape if c in STORE]
        return f" JOIN {self.stores_sql} s ON {' AND '.join(on)}" if on else ""

    def _prod_join(self, shape):
        on = [f"p.{c} = k.{c}" for c in ("GEN", "ART") if c in shape] + [f"p.\"{c}\" = k.{self.at[c]}" for c in shape if c in self.prod]
        clr = f" JOIN {self.clr_sql} cl ON cl.NM = k.CLR" if "CLR" in shape else ""
        on += ["p.CODE = cl.CODE"] if clr else []
        return f"{clr} JOIN {self.prod_sql} p ON {' AND '.join(on)}" if on else ""

    def match(self, report_cols) -> str:
        """The exact rule for one result row `v`."""
        shown, out = set(report_cols), []
        for n, shape in enumerate(self.shapes):
            left, sel, joins = [], [], ""
            by_store = any(c in STORE and c not in shown for c in shape)
            by_prod = any(c in self.prod and c not in shown for c in shape)
            if by_store:
                joins += self._store_join(shape)
            if "ST" in shape or by_store:
                left.append("UPPER(TRIM(v.ST_CD))")
                sel.append("s.ST" if by_store else "k.ST")
            if by_prod:
                joins += self._prod_join(shape)
                pairs = [("v.ARTICLE_NUMBER", "p.ART")] if self.variants else [("v.GEN_ART_NUMBER", "p.GEN"), (norm("", "v.NEW_COLOR_CODE"), "p.CODE")]
                left += [a for a, _b in pairs]
                sel += [b for _a, b in pairs]
            for c, col in (("GEN", "GEN_ART_NUMBER"), ("ART", "ARTICLE_NUMBER")):
                if c in shape:
                    left.append(f"v.{col}")
                    sel.append(f"k.{c}")
            for c in shape:
                if c in self.at and c in shown:
                    left.append(norm(c, f'v."{c}"'))
                    sel.append(f"k.{self.at[c]}")
            ways = [(left, sel)]
            if "CLR" in shape and not by_prod:
                if self.variants:        # the report shows the code and the name: either may be written
                    ways = [(left + [norm("", f"v.{c}")], sel + ["k.CLR"]) for c in ("NEW_COLOR_CODE", "COLOR")]
                else:
                    joins += f" JOIN {self.clr_sql} cl ON cl.NM = k.CLR"
                    ways = [(left + [norm("", "v.NEW_COLOR_CODE")], sel + ["cl.CODE"])]
            for m, (lf, se) in enumerate(ways):
                pt = f"{self.t}_P{n}_{m}"
                cols = [f"C{i}" for i in range(len(se))]
                self.cur.execute(f"CREATE TEMPORARY TABLE {pt} AS SELECT DISTINCT {', '.join(f'{a} {b}' for a, b in zip(se, cols))} "
                                 f"FROM {self.t} k{joins} WHERE {self._where(shape)}")
                out.append(f"({', '.join(lf)}) IN (SELECT {', '.join(cols)} FROM {pt})")
        return "(" + " OR ".join(out) + ")"

    def reach(self) -> tuple[str | None, str | None]:
        """(table of the stores wanted, table of the generic articles wanted); None = any. For reading less, never for matching."""
        st, gen = [], []
        for shape, na in self.shapes.items():
            w = self._where(shape)
            j = self._store_join(shape)
            st.append(f"SELECT s.ST FROM {self.t} k{j} WHERE {w}" if j else None)
            j = self._prod_join(shape)
            if "GEN" in shape:
                gen.append(f"SELECT k.GEN FROM {self.t} k WHERE {w}")
            else:                       # NA: an article missing from the master shows as NA and cannot be listed
                gen.append(f"SELECT p.GEN FROM {self.t} k{j} WHERE {w} AND p.GEN IS NOT NULL" if j and not na else None)
        res = []
        for name, col, parts in (("ST", "ST", st), ("GN", "GEN", gen)):
            if None in parts:
                res.append(None)
                continue
            t = f"{self.t}_{name}"
            self.cur.execute(f"CREATE TEMPORARY TABLE {t} AS SELECT DISTINCT {col} FROM ({' UNION ALL '.join(parts)})")
            res.append(t)
        return res[0], res[1]

    def count(self, table) -> int | None:
        if not table:
            return None
        self.cur.execute(f"SELECT COUNT(*) FROM {table}")
        return int(self.cur.fetchone()[0])

    def unmatched(self) -> dict:
        """{row number: why it can match nothing}"""
        why: dict = {}
        for shape in self.shapes:
            for join, what in ((self._prod_join(shape), "no article has all these product values"), (self._store_join(shape), "no store has all these store values")):
                if join:
                    self.cur.execute(f"SELECT k.RID FROM {self.t} k WHERE {self._where(shape)} AND k.RID NOT IN (SELECT k.RID FROM {self.t} k{join} WHERE {self._where(shape)})")
                    why.update({int(r[0]): what for r in self.cur.fetchall()})
        if why:                         # name the value itself when it is in no row of its master
            for c in self.cols:
                src, master = (self.stores_sql, "store") if c in STORE else (self.prod_sql, "product")
                self.cur.execute(f"SELECT k.RID, k.{self.at[c]} FROM {self.t} k WHERE k.{self.at[c]} IS NOT NULL AND k.{self.at[c]} NOT IN (SELECT \"{c}\" FROM {src})")
                why.update({int(r[0]): f"{c} {r[1]} is not in the {master} master" for r in self.cur.fetchall()})
        return why
