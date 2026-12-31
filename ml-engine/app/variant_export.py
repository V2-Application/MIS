"""Variant Art Export: only the uploaded rows of ST-MJ-VAR-ART-RETAIL, downloaded or dumped daily (16-Dec-2026).

The user uploads rows of ST_CD (optional), ARTICLE_NUMBER (optional), GEN_ART_NUMBER and CLR. A blank ST_CD
means every store, a blank ARTICLE_NUMBER every variant of that generic article + colour.

WHY NOT READ THE VIEW. SILVER.VW_MIS_ST_MJ_VAR_ART_RETAIL (a) is always as at the last day of the previous
month, so a daily file from it would not change for a month, and (b) aggregates every store x variant before a
filter on it applies: 1 store x 2 articles ran past the 600 s limit. So the SAME saved report is built here for
the wanted date, with the uploaded articles / stores applied INSIDE its three big sources (sale, stock, goods
movement), and the exact row match applied to the finished result. The inner filters only remove rows the
outer match would drop, so they change the time (about 45 s) and never a number. If the report is edited and a
source is no longer recognised, the result is still right, only slower.

GEN ART EXPORT (18-Dec-2026) is the same thing one level up, on ST-MJ-GEN-CLR-RETAIL: rows of ST_CD (optional),
GEN_ART_NUMBER (optional) and CLR (needed). A blank GEN_ART_NUMBER means every generic article in that colour. That
report also has a 28-day sale-per-area block that compares each article with its major category in the store, so
that block is narrowed to the categories of the uploaded articles, not to the articles (`deep_narrow`): 2 articles
64 s against 485 s, every row identical (checked 18-Dec-2026). The two pages differ only in their `Profile`.

THE DAY'S SNAPSHOT (31-Dec-2026). For "yesterday" the generic page reads REPORTING.T_ST_MJ_GEN_CLR, the copy of
ST-MJ-GEN-CLR stored every morning, instead of calculating: same report, plus columns this one does not have. Any
doubt - other date, today's copy not there yet, a report edited since, a column missing - and it calculates as
before (`from_snapshot`). The allocation columns are then the morning's, like the morning dumps, not the latest ARS run's. No variant-level snapshot exists (too big to build daily), so that page always calculates.
VARIANT_EXPORT_SNAPSHOT=0 turns it off.

SAVED LISTS live in APP_OPS.VARIANT_EXPORT_LIST / _ROW (GEN_EXPORT_LIST / _ROW for the generic page). A list's schedule is an ordinary Dump Scheduler row of
kind `mis_report` with `exportListId` in its config - deliberately not a new kind: the Planning app shares the
scheduler tables and fires every kind that is missing from its own list of MIS kinds.
"""
from __future__ import annotations

import csv
import datetime as dt
import io
import json
import logging
import os
import re
import threading
import uuid

from fastapi import HTTPException

from . import sfdb

log = logging.getLogger("variant-export")

SLUG = "st-mj-var-art-retail"
VIEW = "V2RETAIL.SILVER.VW_MIS_ST_MJ_VAR_ART_RETAIL"
GEN_SLUG = "st-mj-gen-clr-retail"
MAX_ROWS = 200_000             # lines in one list; what one list can really cover is export_filters.MAX_VARIANT_ROWS
KIND = "mis_report"
TZ = "Asia/Kolkata"
DATE_RULES = ("yesterday", "last_month")
MAX_WAIT_MIN = 600
_YMD = re.compile(r"^\d{4}-\d{2}-\d{2}$")


SCHEMA = os.getenv("VARIANT_EXPORT_SCHEMA") or "V2RETAIL.APP_OPS"


class Profile:
    """What differs between the Variant Art Export and the Gen Art Export page."""

    def __init__(self, key, slug, view, page, table, sched_name, variants, sources, snap=None):
        self.key, self.slug, self.view, self.page = key, slug, view, page
        self.variants = variants                   # ARTICLE_NUMBER in the upload and the report; GEN_ART_NUMBER needed
        self.sources = sources                     # how many sources narrow() should find in the report
        self.t_list, self.t_row, self.seq = f"{SCHEMA}.{table}", f"{SCHEMA}.{table}_ROW", f"{SCHEMA}.SEQ_{table}"
        self.sched_name = sched_name
        self.snap = snap                           # (report it is a copy of, its daily snapshot table) or None

    def __repr__(self):
        return f"Profile({self.key})"


VAR = Profile("var", SLUG, VIEW, "Variant Art Export", "VARIANT_EXPORT_LIST", "VARIANT LIST", True, 3)
GEN = Profile("gen", GEN_SLUG, "V2RETAIL.SILVER.VW_MIS_ST_MJ_GEN_CLR_RETAIL", "Gen Art Export", "GEN_EXPORT_LIST", "GEN LIST", False, 5,
              snap=("st-mj-gen-clr", "V2RETAIL.REPORTING.T_ST_MJ_GEN_CLR"))
PROFILES = {VAR.slug: VAR, GEN.slug: GEN}


def profile_for(slug) -> Profile:
    p = PROFILES.get(str(slug or "").strip().lower())
    if not p:
        raise ExportError(400, f"{slug} is not an uploaded-list report.")
    return p


class ExportError(Exception):
    """A refusal the user should read. `status` is the HTTP code."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# ── the upload ───────────────────────────────────────────────────────────────────────────────────
ART_HDR = ("ARTICLE_NUMBER", "VARIANT_ARTICLE", "VARIANT_ARTICLE_NUMBER", "VARIANT_ART", "VAR_ARTICLE", "VAR_ART",
           "VARIANT", "ARTICLE", "ARTICLE_NO")
GEN_HDR = ("GEN_ART_NUMBER", "GENERIC_ARTICLE", "GENRIC_ARTICLE", "GENERIC_ARTICLE_NUMBER", "GEN_ARTICLE",
           "GEN_ARTICLE_NUMBER", "GEN_ART", "GEN_ART_NO", "GENERIC", "GENRIC")


def _headings(first, p: Profile):
    """({main key: column number}, {column number: master column}, [headings not used]) of a heading row."""
    from . import export_filters as F
    from .routes import sf_mis_report as M
    hdr = [str(c if c is not None else "").strip().upper() for c in first]
    hdr = [re.sub(r"[^A-Z0-9]+", "_", h).strip("_") for h in hdr]          # GEN-ART, Gen Art. = GEN_ART
    main = {"s": M._hdr_idx(hdr, M._ST_HDR), "a": M._hdr_idx(hdr, ART_HDR), "g": M._hdr_idx(hdr, GEN_HDR), "c": M._hdr_idx(hdr, M._CLR_HDR)}
    extra, ignored = {}, []
    for i, h in enumerate(hdr):
        if i in main.values() or not h:
            continue
        col = F.column(h)
        if col and col in extra.values():
            raise ExportError(400, f"Two columns are both {col} ({h}) - remove one.")
        if col:
            extra[i] = col
        else:
            ignored.append(h)
    return main, extra, ignored


def ignored_headings(rows, p: Profile = VAR) -> list[str]:
    first = next((r for r in rows if r and any(str(c if c is not None else "").strip() for c in r)), [])
    main, extra, ignored = _headings(first, p)
    return ignored if extra or any(x is not None for x in main.values()) else []


def parse_rows(rows, p: Profile = VAR) -> tuple[list[tuple], int]:
    """([(ST_CD|None, ARTICLE|None, GEN|None, CLR)], duplicates dropped) from a 2-D list.

    Columns by heading; without headings ST_CD, ARTICLE_NUMBER, GEN_ART_NUMBER, CLR on the variant page and ST_CD,
    GEN_ART_NUMBER, CLR on the generic one (or just GEN, CLR). Any column can be blank as long as the row has a value.
    When a row uses a master column (export_filters), or leaves out CLR (or GEN on the variant page), every row gets a
    fifth part: its master columns. Nothing is skipped quietly: a row that cannot be used refuses the file."""
    from . import export_filters as F
    from .routes import sf_mis_report as M
    src = [(n, list(r)) for n, r in enumerate(rows, 1) if r and any(str(c if c is not None else "").strip() for c in r)]
    if not src:
        return [], 0
    main, extra, _ignored = _headings(src[0][1], p)
    if main["a"] is not None and not p.variants:
        raise ExportError(400, "This page is at generic article level - remove the ARTICLE_NUMBER (variant) column, or use Variant Art Export.")
    if extra or any(x is not None for x in main.values()):
        src = src[1:]
    else:
        width = max(len(r) for _, r in src)
        if width == 1 and all(M._gen_norm(r[0]) for _, r in src):
            main.update(g=0)                 # a bare column of generic articles: every colour
        elif width == 2:
            main.update(g=0, c=1)
        elif p.variants and width >= 4:
            main.update(s=0, a=1, g=2, c=3)
        elif not p.variants and width == 3:
            main.update(s=0, g=1, c=2)
        else:
            raise ExportError(400, "Add a heading row: " + ("ST_CD, ARTICLE_NUMBER, GEN_ART_NUMBER, CLR." if p.variants else "ST_CD, GEN_ART_NUMBER, CLR.")
                              + " Store master and product master columns can be added beside them.")

    def cell(r, i):
        v = r[i] if i is not None and i < len(r) else None
        return "" if v is None else str(v).strip()

    out, bad = [], []
    for n, r in src:
        raw_s, raw_a, raw_g, raw_c = (cell(r, main[x]) for x in "sagc")
        st, art, gen, clr = M._st_norm(raw_s), M._gen_norm(raw_a), M._gen_norm(raw_g), M._clr_norm(raw_c)
        more = tuple(sorted((c, v) for i, c in extra.items() if (v := F.value(cell(r, i)))))
        why = ("GEN_ART_NUMBER is not a number" if raw_g and not gen else "CLR is too long" if raw_c and not clr else
               "ARTICLE_NUMBER is not a number" if raw_a and not art else
               "ST_CD is not a store code" if raw_s and not st else
               None if st or art or gen or clr or more else "every column this page uses is blank")
        if why:
            if re.search(r"\dE\+?\d", f"{raw_a} {raw_g}", re.I):
                why += " (Excel shortened it, e.g. 1.21E+12: format the column as a number and save again)"
            bad.append(f"row {n}: {why}")
            continue
        out.append((st, int(art) if art else None, int(gen) if gen else None, clr, more))
    if bad:
        raise ExportError(400, f"{len(bad)} row(s) cannot be used - " + "; ".join(bad[:5]) + ("; ..." if len(bad) > 5 else ""))
    uniq = list(dict.fromkeys(out))
    if len(uniq) > MAX_ROWS:
        raise ExportError(400, f"{len(uniq):,} rows - the limit is {MAX_ROWS:,}.")
    return _plain(uniq, p), len(out) - len(uniq)


def _plain(keys, p: Profile) -> list[tuple]:
    """4-tuples when every row uses only the main keys, with those the page always needed; else as they are."""
    if all(k[3] and not k[4] and (k[2] or not p.variants) for k in keys):
        return [k[:4] for k in keys]
    return keys


def is_filtered(keys) -> bool:
    return bool(keys) and len(keys[0]) > 4


def _split_text(text: str) -> list[list[str]]:
    """Tab, semicolon or comma separated. Never on spaces: a colour can be DARK GREY, and a blank first
    cell must stay a cell."""
    first = next((ln for ln in text.splitlines() if ln.strip()), "")
    sep = "\t" if "\t" in first else ";" if ";" in first else ","
    return list(csv.reader(io.StringIO(text), delimiter=sep))


def read_rows(body: dict) -> list:
    """The cells of {file_b64, file_name} or {paste}."""
    import base64
    if body.get("file_b64"):
        try:
            raw = base64.b64decode(str(body["file_b64"]).split(",", 1)[-1])
        except Exception:  # noqa: BLE001
            raise ExportError(400, "Could not read the uploaded file.") from None
        name = str(body.get("file_name") or "").lower()
        if name.endswith((".xlsx", ".xlsm")):
            from openpyxl import load_workbook
            try:
                wb = load_workbook(io.BytesIO(raw), read_only=True, data_only=True)
                rows = [list(r) for r in wb.worksheets[0].iter_rows(values_only=True)]
                wb.close()
            except Exception as e:  # noqa: BLE001
                raise ExportError(400, f"Not a readable Excel file: {str(e)[:120]}") from None
        elif name.endswith(".xls"):
            raise ExportError(400, "Old .xls files are not supported - save it as .xlsx or .csv.")
        else:
            rows = _split_text(raw.decode("utf-8-sig", errors="replace"))
    else:
        rows = _split_text(str(body.get("paste") or ""))
    return rows


def parse_upload(body: dict, p: Profile = VAR, rows=None) -> tuple[list[tuple], int]:
    keys, dup = parse_rows(read_rows(body) if rows is None else rows, p)
    if not keys:
        raise ExportError(400, "No rows found - upload a file or paste rows with at least one filled column.")
    return keys, dup


def summary(keys) -> dict:
    return {"rows": len(keys), "stores": len({k[0] for k in keys if k[0]}), "allStoreRows": sum(1 for k in keys if not k[0]),
            "articles": len({k[1] for k in keys if k[1]}), "generics": len({k[2] for k in keys if k[2]}),
            "allGenericRows": sum(1 for k in keys if not k[2]), "colours": len({k[3] for k in keys if k[3]}),
            "allColourRows": sum(1 for k in keys if not k[3]), "filters": sorted({c for k in keys if len(k) > 4 for c, _v in k[4]})}


# ── the date ─────────────────────────────────────────────────────────────────────────────────────
def _today() -> dt.date:
    return (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=5, minutes=30)).date()


def resolve_date(rule) -> str:
    """'yesterday', 'last_month' (the published view's own date: last day of the previous month) or YYYY-MM-DD."""
    r, today = str(rule or "yesterday").strip(), _today()
    if r == "yesterday":
        return (today - dt.timedelta(days=1)).isoformat()
    if r == "last_month":
        return (today.replace(day=1) - dt.timedelta(days=1)).isoformat()
    try:
        d = dt.date.fromisoformat(r) if _YMD.match(r) else None
    except ValueError:
        d = None
    if not d:
        raise ExportError(400, "Date must be yesterday, last month end or a date.")
    if d >= today:
        raise ExportError(400, "Pick a date before today - today's data is not complete.")
    return d.isoformat()


# ── the SQL ──────────────────────────────────────────────────────────────────────────────────────
_PM = "V2RETAIL.AKS_SILVER.SLV_PRODUCT_MASTER_SNAP"


def narrow(sql: str, keys: str, by_store: bool, gens: str | None = "") -> tuple[str, int]:
    """The report's SQL with the key table applied inside its big sources; and how many were narrowed.

    `gens` is a table of the generic articles wanted (column GEN): by default the key table itself; None when
    every article may be wanted (then only the stores narrow, or nothing does)."""
    gens = keys if gens == "" else gens

    def where(*conds):
        return " AND ".join(c for c in conds if c)

    def st(col):
        return f"UPPER(TRIM({col})) IN (SELECT ST FROM {keys})" if by_store else ""
    gen = f"GEN_ART_NUMBER IN (SELECT GEN FROM {gens})" if gens else ""
    arts = (f"TRY_TO_NUMBER(LTRIM(MATNR,'0')) IN (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) FROM {_PM} "
            f"WHERE TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) IN (SELECT GEN FROM {gens}))") if gens else ""
    hits = 0
    for table, alias, cond in (
            ("V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE", "f", where(gen, st("ST_CD"))),
            ("V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK", "f", where(gen, st("ST_CD"))),
            ("V2RETAIL.SILVER.VW_MATDOC_MOVEMENT", "m", where(arts, st("WERKS")))):
        if not cond:
            continue
        new = f"FROM (SELECT * FROM {table} WHERE {cond}) {alias}"
        sql, n = re.subn(rf"FROM {re.escape(table)} {alias}\b", lambda _m, new=new: new, sql)
        hits += n
    # The goods movements already cut to the report's dates (prune_moves): the articles go beside the dates.
    moves = where(arts, st("WERKS"))
    raw = "FROM V2RETAIL.BRONZE.MATDOC WHERE BUDAT BETWEEN "
    if not moves:
        return sql, hits
    hits += sql.count(raw)
    return sql.replace(raw, f"FROM V2RETAIL.BRONZE.MATDOC WHERE {moves} AND BUDAT BETWEEN "), hits


def _cte(sql: str, name: str):
    """The body of `name AS (SELECT ...)` in a WITH list, or None."""
    m = re.search(rf"\b{name} AS \((SELECT .*?)\),\s+\w+ AS \(", sql, re.S)
    return m[1] if m else None


_U_FROM = "FROM u LEFT JOIN cm ON cm.AN = u.ARTICLE_NUMBER"
_K_FROM = "FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK s JOIN"


def deep_narrow(cur, sql: str, keys: str, by_store: bool, gens: str | None, tmp: str) -> tuple[str, int]:
    """The 28-day sale-per-area block of the generic report (CTEs u, cm ... k), narrowed too.

    It rates each article against the average of its MAJOR CATEGORY in the store (CTE c), so its sale and
    stock (u) cannot be cut to the uploaded articles: it is cut to every row that can fall in one of their
    categories - the article's category in the product master, or the row's own when the master has none,
    exactly as the block picks it. The stock on the day (k) is per store + article and is cut to the articles."""
    if not gens and not by_store:
        return sql, 0
    hits = 0
    st = f" AND UPPER(TRIM(ST_CD)) IN (SELECT ST FROM {keys})" if by_store else ""
    if gens and _K_FROM in sql:
        sql = sql.replace(_K_FROM, f"FROM (SELECT * FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK WHERE GEN_ART_NUMBER IN (SELECT GEN FROM {gens}){st}) s JOIN")
        hits += 1
    elif by_store and _K_FROM in sql:
        sql = sql.replace(_K_FROM, f"FROM (SELECT * FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK WHERE TRUE{st}) s JOIN")
        hits += 1
    u, cm = _cte(sql, "u"), _cte(sql, "cm")
    if _U_FROM not in sql or not u or not cm:
        return sql, hits
    cond = "TRUE"
    if gens:
        mc = f"{tmp}_MC"
        cur.execute(f"""CREATE TEMPORARY TABLE {mc} AS SELECT DISTINCT UPPER(TRIM(COALESCE(cm.MAJ_CAT, u.MAJ_CAT))) MC
                        FROM ({u}) u LEFT JOIN ({cm}) cm ON cm.AN = u.ARTICLE_NUMBER WHERE u.GEN_ART_NUMBER IN (SELECT GEN FROM {gens})""")
        cond = (f"(UPPER(TRIM(MAJ_CAT)) IN (SELECT MC FROM {mc}) OR ARTICLE_NUMBER IN (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) FROM {_PM} "
                f"WHERE UPPER(TRIM(MAJOR_CATEGORY_DESCRIPTION)) IN (SELECT MC FROM {mc})))")
    sql = sql.replace(_U_FROM, f"FROM (SELECT * FROM u WHERE {cond}{st}) u LEFT JOIN cm ON cm.AN = u.ARTICLE_NUMBER")
    return sql, hits + 1


_COLOURS = (f"SELECT DISTINCT UPPER(TRIM(COALESCE(NULLIF(TRIM(NEW_COLOR_CODE), ''), 'NA'))) CODE, "
            f"UPPER(TRIM(COALESCE(NULLIF(TRIM(COLOR), ''), 'NA'))) NM FROM {_PM}")


def gen_keys(cur, keys: str) -> tuple[str, str | None]:
    """(key table with the colour as a CODE, table of the generic articles wanted or None for all) - generic page.

    The report shows the colour code only, so a colour name (ASSORTED MIX) is turned into its code(s) here.
    A row without a generic article wants every article that has a variant in that colour."""
    kc, g = keys.replace("VX_KEYS_", "VX_KC_"), keys.replace("VX_KEYS_", "VX_GEN_")
    cur.execute(f"""CREATE TEMPORARY TABLE {kc} AS SELECT q.ST, q.GEN, q.CLR CODE FROM {keys} q
                    UNION SELECT q.ST, q.GEN, c.CODE FROM {keys} q JOIN ({_COLOURS}) c ON c.NM = q.CLR""")
    cur.execute(f"SELECT COUNT_IF(GEN IS NULL), COUNT_IF(GEN IS NULL AND CODE = 'NA') FROM {kc}")
    any_clr, na = cur.fetchone()
    if na:               # an article missing from the product master shows as NA: it cannot be listed in advance
        return kc, None
    cur.execute(f"""CREATE TEMPORARY TABLE {g} AS SELECT GEN FROM {kc} WHERE GEN IS NOT NULL
                    UNION SELECT TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) FROM {_PM}
                     WHERE {'TRUE' if any_clr else 'FALSE'} AND UPPER(TRIM(COALESCE(NULLIF(TRIM(NEW_COLOR_CODE), ''), 'NA'))) IN (SELECT CODE FROM {kc} WHERE GEN IS NULL)
                       AND TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) IS NOT NULL""")
    return kc, g


def gen_match_sql(kc: str) -> str:
    return (f"EXISTS (SELECT 1 FROM {kc} q WHERE (q.GEN IS NULL OR q.GEN = v.GEN_ART_NUMBER) "
            "AND (q.ST IS NULL OR q.ST = UPPER(TRIM(v.ST_CD))) "
            "AND q.CODE = UPPER(TRIM(COALESCE(NULLIF(TRIM(v.NEW_COLOR_CODE), ''), 'NA'))))")


def match_sql(keys: str) -> str:
    """The exact rule for one result row `v`. CLR matches the colour code (A_MIX) or the colour name
    (ASSORTED); a blank colour is NA, which is how exports print it."""
    return (f"EXISTS (SELECT 1 FROM {keys} q WHERE q.GEN = v.GEN_ART_NUMBER "
            "AND (q.ST IS NULL OR q.ST = UPPER(TRIM(v.ST_CD))) AND (q.ART IS NULL OR q.ART = v.ARTICLE_NUMBER) "
            "AND (q.CLR = UPPER(TRIM(NVL(v.NEW_COLOR_CODE, 'NA'))) OR q.CLR = UPPER(TRIM(NVL(v.COLOR, 'NA')))))")


def _key_table(cur, keys) -> str:
    from .routes import mis_snapshot as SNAP
    t = f"{SNAP.SNAP_SCHEMA}.VX_KEYS_{uuid.uuid4().hex[:12].upper()}"
    cur.execute(f"CREATE TEMPORARY TABLE {t} (ST VARCHAR, ART NUMBER(38,0), GEN NUMBER(38,0), CLR VARCHAR)")
    for i in range(0, len(keys), 5000):
        cur.executemany(f"INSERT INTO {t} (ST, ART, GEN, CLR) VALUES (%s, %s, %s, %s)", keys[i:i + 5000])
    return t


def _unknown_filtered(keys, p: Profile, limit: int = 100) -> dict:
    from . import export_filters as F
    from .routes import mis_snapshot as SNAP
    from .routes import sf_mis_report as M
    conn = M.base._conn()
    try:
        plan = F.Plan(conn.cursor(), keys, f"{SNAP.SNAP_SCHEMA}.VX_KEYS_{uuid.uuid4().hex[:12].upper()}", p.variants)
        why = plan.unmatched()
        stores, gens = plan.reach()
        found = {"foundStores": plan.count(stores), "foundGenerics": plan.count(gens)}
    finally:
        conn.close()
    return {**found, "unknownCount": len(why), "unknown": [
        {"st": keys[i][0], "article": keys[i][1], "gen": keys[i][2], "clr": keys[i][3], "filters": F.text(keys[i]), "why": w} for i, w in sorted(why.items())[:limit]]}


def unknown(keys, p: Profile = VAR, limit: int = 100) -> dict:
    """Uploaded rows that cannot match anything: no such generic article + colour (+ variant), or store."""
    from .routes import sf_mis_report as M
    if is_filtered(keys):
        return _unknown_filtered(keys, p, limit)
    conn = M.base._conn()
    try:
        cur = conn.cursor()
        t = _key_table(cur, keys)
        extra = []
        if any(k[2] is None for k in keys):          # generic page: a colour alone
            cur.execute(f"""WITH c AS (SELECT CODE C FROM ({_COLOURS}) UNION SELECT NM FROM ({_COLOURS})),
                                 s AS (SELECT DISTINCT UPPER(TRIM(ST_CD)) S FROM {M.base.STORE_TBL})
                SELECT q.ST, q.ART, q.GEN, q.CLR, CASE WHEN c.C IS NULL THEN 'colour not found' WHEN q.ST IS NOT NULL AND s.S IS NULL THEN 'store not found' END WHY
                  FROM {t} q LEFT JOIN c ON c.C = q.CLR LEFT JOIN s ON s.S = q.ST WHERE q.GEN IS NULL AND WHY IS NOT NULL ORDER BY q.CLR""")
            extra = cur.fetchall()
        cur.execute(f"""WITH p AS (SELECT TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) G, TRY_TO_NUMBER(ARTICLE_NUMBER) A,
                          UPPER(TRIM(COALESCE(NULLIF(TRIM(NEW_COLOR_CODE), ''), 'NA'))) C1, UPPER(TRIM(COALESCE(NULLIF(TRIM(COLOR), ''), 'NA'))) C2
                          FROM {_PM} WHERE TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) IN (SELECT GEN FROM {t})),
                        s AS (SELECT DISTINCT UPPER(TRIM(ST_CD)) S FROM {M.base.STORE_TBL})
            SELECT q.ST, q.ART, q.GEN, q.CLR,
                   CASE WHEN COUNT(p.G) = 0 THEN 'generic article not found'
                        WHEN COUNT_IF(q.CLR IN (p.C1, p.C2)) = 0 THEN 'colour not found for this article'
                        WHEN q.ART IS NOT NULL AND COUNT_IF(q.CLR IN (p.C1, p.C2) AND p.A = q.ART) = 0 THEN 'variant not found for this article + colour'
                        WHEN q.ST IS NOT NULL AND COUNT(s.S) = 0 THEN 'store not found' END WHY
              FROM {t} q LEFT JOIN p ON p.G = q.GEN LEFT JOIN s ON s.S = q.ST
             WHERE q.GEN IS NOT NULL GROUP BY q.ST, q.ART, q.GEN, q.CLR HAVING WHY IS NOT NULL ORDER BY q.GEN, q.CLR""")
        rows = extra + cur.fetchall()
    finally:
        conn.close()
    return {"unknownCount": len(rows), "unknown": [
        {"st": r[0], "article": int(r[1]) if r[1] is not None else None, "gen": int(r[2]) if r[2] is not None else None, "clr": r[3], "why": r[4]} for r in rows[:limit]]}


# Add-on columns: they never change which rows a report has nor its other figures.
_ADD_ONS = ("dtw_measures", "dctr_measures", "stmj_tr_measures")


def from_snapshot(cur, M, defn, cols, as_of: str, p: Profile) -> str | None:
    """SELECT of the report's own columns from today's stored copy, or None when it must be calculated."""
    if not p.snap or (os.getenv("VARIANT_EXPORT_SNAPSHOT") or "1").strip().lower() in ("0", "false", "no", "off"):
        return None
    slug, table = p.snap
    today = _today()
    if as_of != (today - dt.timedelta(days=1)).isoformat():
        return None                                 # the copy of day D holds the figures as at D-1
    try:
        full = M._clean_def(M._load_def(cur, slug)["definition"])
        if {k: v for k, v in full.items() if k not in _ADD_ONS} != {k: v for k, v in defn.items() if k not in _ADD_ONS}:
            why = "the two reports differ"
        else:
            cur.execute(f"SELECT * FROM {table} LIMIT 0")
            have = [d[0] for d in cur.description]
            cur.execute(f"""SELECT COUNT(*), MIN(LOAD_TS) >= (SELECT MAX(UPDATED_AT)::TIMESTAMP_LTZ FROM {M.DEF_TBL}
                              WHERE IS_DELETED = FALSE AND SLUG IN ('{slug}', '{p.slug}'))
                              FROM {table} WHERE SNAPSHOT_DATE = '{today.isoformat()}'::DATE""")
            n, newer = cur.fetchone()
            missing = [c for c in cols if c not in have]
            why = ("today's copy is not there yet" if not n else "a report was edited after the copy" if not newer
                   else f"column {missing[0]} is not in it" if missing else "")
    except Exception as e:  # noqa: BLE001 - never a reason to fail an export
        why = str(getattr(e, "detail", None) or e).split("\n")[0][:200]
    if why:
        log.info("[variant-export] %s calculated, not read from %s: %s", p.slug, table, why)
        return None
    names = ", ".join('"' + c.replace('"', '""') + '"' for c in have if c in set(cols))   # the calculated file's order
    return f"SELECT {names} FROM {table} WHERE SNAPSHOT_DATE = '{today.isoformat()}'::DATE"


def _variant_limit(cur, as_of: str, gens, stores) -> None:
    from . import export_filters as F
    size = 10 ** 9
    if gens or stores:
        cur.execute(f"SELECT COUNT(*) FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK WHERE DT = '{as_of}'"
                    + (f" AND GEN_ART_NUMBER IN (SELECT GEN FROM {gens})" if gens else "")
                    + (f" AND ST_CD IN (SELECT ST FROM {stores})" if stores else ""))
        size = int(cur.fetchone()[0])
    if size > F.MAX_VARIANT_ROWS:
        raise ExportError(400, f"These articles have {'too many' if size == 10 ** 9 else f'about {size:,}'} store + variant stock lines; one list can cover "
                               f"about {F.MAX_VARIANT_ROWS:,}. Give the articles in two or more lists, or add a ST_CD column.")


def _filtered(cur, M, defn, sql, cols, keys, as_of: str, p: Profile):
    """run_export's (key table, sql, match, order, sources narrowed) for rows with master columns or without CLR."""
    from . import export_filters as F
    from .routes import mis_snapshot as SNAP
    t = f"{SNAP.SNAP_SCHEMA}.VX_KEYS_{uuid.uuid4().hex[:12].upper()}"
    plan = F.Plan(cur, keys, t, p.variants)
    order = "v.ST_CD, v.GEN_ART_NUMBER, " + ("v.ARTICLE_NUMBER" if p.variants else "v.NEW_COLOR_CODE")
    stored = from_snapshot(cur, M, defn, cols, as_of, p)
    if stored:
        return t, stored, plan.match(cols), order, p.sources
    stores, gens = plan.reach()
    if p.variants:                      # nothing stored at this level: refuse before an hour of calculating
        _variant_limit(cur, as_of, gens, stores)
    out, hits = narrow(M.prune_moves(sql), stores or t, bool(stores), gens)
    if not p.variants:
        out, more = deep_narrow(cur, out, stores or t, bool(stores), gens, t)
        hits += more
    return t, out, plan.match(cols), order, hits


# Both pages hold C-ART records only (owner, 31-Dec-2026): table, downloads and scheduled files. The generic report
# has the status itself; the variant one does not, so run_export joins it (alias ca) as the last column.
GEN_CART = "E_NOW__C_ART_STATUS"
CART_ONLY = {"var": "ca.C_ART_STATUS IS NOT NULL", "gen": f'v."{GEN_CART}" IS NOT NULL'}


def cart_rule(cols, p: Profile) -> str:
    if GEN_CART not in cols:             # never fall back to every row
        raise ExportError(409, f"{p.slug.upper()} no longer has the C-ART STATUS column - add it back in Report Builders.")
    return CART_ONLY[p.key]


def file_stem(p: Profile) -> str:
    return "VARIANT_ART" if p.variants else "GEN_ART"


def run_export(keys, as_of: str, p: Profile = VAR, keep: str | None = None):
    """(rows, a generator of CSV bytes) of the report as at `as_of`, for these keys only.
    With `keep` the rows stay in that transient table instead and the second part is None (export_table.py).
    Only C-ART rows are ever returned (CART_ONLY)."""
    from .routes import sf_mis_report as M
    conn = M.base._conn()
    try:
        cur = conn.cursor()
        cur.execute(f"ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = {M.MIS_EXPORT_TIMEOUT_S}")
        try:
            defn = M._load_def(cur, p.slug)["definition"]
        except HTTPException:
            raise ExportError(404, f"The report {p.slug} was deleted or renamed in Report Builders.") from None
        defn = M._clean_def(defn)
        sql, _keys, cols = M.build_sql(defn, as_of, as_of)
        if is_filtered(keys):
            t, sql, match, order, hits = _filtered(cur, M, defn, sql, cols, keys, as_of, p)
        else:
            t = _key_table(cur, keys)
        by_store = all(k[0] for k in keys)
        if is_filtered(keys):
            pass
        elif p.variants:
            _variant_limit(cur, as_of, t, t if by_store else None)
            sql, hits = narrow(M.prune_moves(sql), t, by_store)
            match, order = match_sql(t), "v.ST_CD, v.GEN_ART_NUMBER, v.ARTICLE_NUMBER"
        else:
            kc, gens = gen_keys(cur, t)
            stored = from_snapshot(cur, M, defn, cols, as_of, p)
            if stored:
                sql, hits = stored, p.sources
            else:
                sql, hits = narrow(M.prune_moves(sql), t, by_store, gens)
                sql, more = deep_narrow(cur, sql, t, by_store, gens, t)
                hits += more
            match, order = gen_match_sql(kc), "v.ST_CD, v.GEN_ART_NUMBER, v.NEW_COLOR_CODE"
        if hits < p.sources:
            log.warning("[variant-export] only %d of %d sources narrowed - %s was edited, or the rows name no article: this run will be slow",
                        hits, p.sources, p.slug)
        out = t.replace("VX_KEYS_", "VX_OUT_")
        more, join = "", ""
        if p.variants:                   # one row per store + variant, so it can never repeat a row of the report
            more = ", ca.C_ART_STATUS"
            join = f" LEFT JOIN {M.base.cart_sql()} ca ON ca.ST_CD = UPPER(TRIM(v.ST_CD)) AND ca.ARTICLE_NUMBER = v.ARTICLE_NUMBER"
            match = f"{match} AND {CART_ONLY[p.key]}"
        else:
            match = f"{match} AND {cart_rule(cols, p)}"
        kind = "TEMPORARY TABLE"
        if keep:
            from .routes import mis_snapshot as SNAP
            SNAP.ensure_schema(cur)
            SNAP._cleanup(cur)
            out, kind = keep, "TRANSIENT TABLE"
        cur.execute(f"CREATE {kind} {out} {'DATA_RETENTION_TIME_IN_DAYS = 0 ' if keep else ''}AS SELECT v.*{more} FROM ({sql}) v{join} WHERE {match} ORDER BY {order}")
        cur.execute(f"SELECT COUNT(*) FROM {out}")
        n = int(cur.fetchone()[0])
        if keep:
            conn.close()
            return n, None
        if not n:
            conn.close()
            return 0, iter(())
        _rows, chunks = M._gen_unload(conn, cur, out, "TRUE")      # closes conn when it has been read
        log.info("[variant-export] %s as at %s: %d keys -> %d rows", p.slug, as_of, len(keys), n)
        return n, chunks
    except BaseException:
        conn.close()
        raise


# ── more rows than one Excel sheet holds ─────────────────────────────────────────────────────────
PART_ROWS = 1_000_000      # a sheet holds 1,048,576


def split_parts(chunks, limit: int = 0):
    """(part number, bytes) of a CSV byte stream, at most `limit` rows a part, each with the heading row.

    A part ends only at a line end outside quotes, so a line break inside a description never cuts a row
    (it counts as a row, which can only make a part slightly shorter)."""
    limit = limit or PART_ROWS
    head, buf, part, rows, quoted, start = None, b"", 1, 0, False, True      # start = at the start of a line
    for ch in chunks:
        if head is None:
            buf += ch
            i = buf.find(b"\n")
            if i < 0:
                continue
            head, ch, buf = buf[:i + 1], buf[i + 1:], b""
            yield 1, head
        while ch:
            if rows >= limit and start and not quoted:         # more data, and this part is full
                part, rows = part + 1, 0
                yield part, head
            n = ch.count(b"\n")
            if rows + n < limit:
                rows, quoted, start = rows + n, quoted ^ bool(ch.count(b'"') & 1), ch.endswith(b"\n")
                yield part, ch
                break
            at = -1
            for _ in range(max(limit - rows, 1)):
                at = ch.find(b"\n", at + 1)
            if at < 0:                               # full, but the last row is not finished yet
                quoted, start = quoted ^ bool(ch.count(b'"') & 1), False
                yield part, ch
                break
            piece, ch = ch[:at + 1], ch[at + 1:]
            start = True
            rows, quoted = rows + piece.count(b"\n"), quoted ^ bool(piece.count(b'"') & 1)
            yield part, piece
    if head is None and buf:
        yield 1, buf


def zip_parts(chunks, stem: str, limit: int = 0):
    """The parts as one ZIP, streamed: <stem>_PART1.csv, <stem>_PART2.csv ..."""
    import zipfile

    class Sink:                                      # no seek(): zipfile then writes a streamable archive
        def __init__(self):
            self.b = bytearray()

        def write(self, d):
            self.b += d
            return len(d)

        def flush(self):
            pass

        def take(self):
            out, self.b = bytes(self.b), bytearray()
            return out

    sink, entry, cur = Sink(), None, 0
    try:
        with zipfile.ZipFile(sink, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as z:
            for part, data in split_parts(chunks, limit):
                if part != cur:
                    if entry:
                        entry.close()
                    entry, cur = z.open(f"{stem}_PART{part}.csv", "w", force_zip64=True), part
                entry.write(data)
                if len(sink.b) > 1 << 18:
                    yield sink.take()
            if entry:
                entry.close()
        yield sink.take()
    finally:
        getattr(chunks, "close", lambda: None)()     # a cancelled download still frees its files and session


# ── saved lists ──────────────────────────────────────────────────────────────────────────────────
T_LIST, T_ROW, SEQ = VAR.t_list, VAR.t_row, VAR.seq
_ready: set = set()
_ready_lock = threading.Lock()
_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.\-]{1,79}$")


def ensure_tables(p: Profile = VAR) -> None:
    with _ready_lock:
        if p.key in _ready:
            return
        sfdb.execute(f"CREATE SEQUENCE IF NOT EXISTS {p.seq}")
        sfdb.execute(f"""CREATE TABLE IF NOT EXISTS {p.t_list} (LIST_ID NUMBER(38,0) NOT NULL, NAME VARCHAR(80) NOT NULL,
            FILE_NAME VARCHAR(255), ROW_COUNT NUMBER(38,0), STORE_COUNT NUMBER(38,0), GEN_COUNT NUMBER(38,0), VERSION NUMBER(38,0) NOT NULL,
            CREATED_BY VARCHAR(100), CREATED_AT TIMESTAMP_LTZ, UPDATED_BY VARCHAR(100), UPDATED_AT TIMESTAMP_LTZ)""")
        sfdb.execute(f"""CREATE TABLE IF NOT EXISTS {p.t_row} (LIST_ID NUMBER(38,0) NOT NULL, VERSION NUMBER(38,0) NOT NULL,
            ST_CD VARCHAR(20), ARTICLE_NUMBER NUMBER(38,0), GEN_ART_NUMBER NUMBER(38,0){' NOT NULL' if p.variants else ''}, CLR VARCHAR(60) NOT NULL)""")
        # 31-Dec-2026: rows may leave out the article or colour and carry master columns (JSON) instead.
        sfdb.execute(f"ALTER TABLE {p.t_row} ADD COLUMN IF NOT EXISTS EXTRA VARCHAR")
        sfdb.execute(f"ALTER TABLE {p.t_row} ALTER COLUMN CLR DROP NOT NULL")
        sfdb.execute(f"ALTER TABLE {p.t_row} ALTER COLUMN GEN_ART_NUMBER DROP NOT NULL")
        _ready.add(p.key)


def get_list(list_id: int, p: Profile = VAR) -> dict:
    ensure_tables(p)
    r = sfdb.query_one(f"SELECT * FROM {p.t_list} WHERE LIST_ID = @id", {"id": int(list_id)})
    if not r:
        raise ExportError(404, f"This list no longer exists - it was deleted on the {p.page} page.")
    return dict(r)


def list_rows(row: dict, p: Profile = VAR) -> list[tuple]:
    rs = sfdb.query(f"""SELECT ST_CD, ARTICLE_NUMBER, GEN_ART_NUMBER, CLR, EXTRA FROM {p.t_row} WHERE LIST_ID = @id AND VERSION = @v
                        ORDER BY GEN_ART_NUMBER, CLR, ST_CD, ARTICLE_NUMBER, EXTRA""", {"id": row["LIST_ID"], "v": row["VERSION"]})
    keys = [(r["ST_CD"], int(r["ARTICLE_NUMBER"]) if r["ARTICLE_NUMBER"] is not None else None,
             int(r["GEN_ART_NUMBER"]) if r["GEN_ART_NUMBER"] is not None else None, r["CLR"],
             tuple((c, v) for c, v in json.loads(r["EXTRA"] or "[]"))) for r in rs]
    if len(keys) != int(row["ROW_COUNT"]):
        raise ExportError(409, f"List {row['NAME']} has {len(keys)} of its {row['ROW_COUNT']} rows - upload the file again.")
    return _plain(keys, p)


def _clean_name(name) -> str:
    n = re.sub(r"\s+", " ", str(name or "")).strip()
    if not _NAME.match(n):
        raise ExportError(400, "Give the list a name of 2 to 80 letters, numbers, spaces, - or _.")
    return n


def _write_rows(list_id, version, keys, p: Profile = VAR) -> None:
    sfdb.write_rows(p.t_row, ["LIST_ID", "VERSION", "ST_CD", "ARTICLE_NUMBER", "GEN_ART_NUMBER", "CLR", "EXTRA"],
                    ((list_id, version, *k[:4], json.dumps(k[4]) if len(k) > 4 and k[4] else None) for k in keys))


def create_list(name, file_name, keys, who, p: Profile = VAR) -> int:
    ensure_tables(p)
    name = _clean_name(name)
    if sfdb.query_one(f"SELECT 1 X FROM {p.t_list} WHERE UPPER(NAME) = UPPER(@n)", {"n": name}):
        raise ExportError(409, f"A list named {name} already exists. Use another name, or replace that list's file.")
    list_id = int(sfdb.scalar(f"SELECT {p.seq}.NEXTVAL"))
    _write_rows(list_id, 1, keys, p)            # rows first: a list is only visible once it is complete
    s = summary(keys)
    sfdb.execute(f"""INSERT INTO {p.t_list} (LIST_ID, NAME, FILE_NAME, ROW_COUNT, STORE_COUNT, GEN_COUNT, VERSION, CREATED_BY, CREATED_AT, UPDATED_BY, UPDATED_AT)
                     VALUES (@id, @n, @f, @r, @s, @g, 1, @w, CURRENT_TIMESTAMP(), @w, CURRENT_TIMESTAMP())""",
                 {"id": list_id, "n": name, "f": (str(file_name)[:255] if file_name else None), "r": s["rows"], "s": s["stores"], "g": s["generics"], "w": who})
    return list_id


def replace_rows(row: dict, file_name, keys, who, p: Profile = VAR) -> None:
    """New rows under a new version, then one UPDATE switches to them - a run sees the old list or the new one."""
    v, s = int(row["VERSION"]) + 1, summary(keys)
    sfdb.execute(f"DELETE FROM {p.t_row} WHERE LIST_ID = @id AND VERSION <> @v", {"id": row["LIST_ID"], "v": row["VERSION"]})
    _write_rows(row["LIST_ID"], v, keys, p)
    sfdb.execute(f"""UPDATE {p.t_list} SET FILE_NAME = @f, ROW_COUNT = @r, STORE_COUNT = @s, GEN_COUNT = @g, VERSION = @v, UPDATED_BY = @w,
                     UPDATED_AT = CURRENT_TIMESTAMP() WHERE LIST_ID = @id""",
                 {"f": (str(file_name)[:255] if file_name else None), "r": s["rows"], "s": s["stores"], "g": s["generics"], "v": v, "w": who, "id": row["LIST_ID"]})


def delete_list(list_id: int, p: Profile = VAR) -> None:
    sfdb.execute(f"DELETE FROM {p.t_list} WHERE LIST_ID = @id", {"id": int(list_id)})
    sfdb.execute(f"DELETE FROM {p.t_row} WHERE LIST_ID = @id", {"id": int(list_id)})


# ── schedules (Dump Scheduler rows) ──────────────────────────────────────────────────────────────
def _config(row) -> dict:
    try:
        c = json.loads(row.get("CONFIG_JSON") or "{}")
        return c if isinstance(c, dict) else {}
    except ValueError:
        return {}


def _sched_rows(p: Profile = VAR) -> dict:
    """{list id: its Dump Scheduler row}. The report (config slug) tells the two pages' lists apart."""
    from .api import dump_scheduler as DS
    DS.ensure_cols()
    out: dict = {}
    for row in DS.D.query(f"SELECT {DS.sched_cols()} FROM {DS.D.T['SCHEDULE']} WHERE CONTAINS(CONFIG_JSON, 'exportListId') ORDER BY ID"):
        c = _config(row)
        lid = c.get("exportListId")
        if isinstance(lid, int) and not isinstance(lid, bool) and str(c.get("slug") or "").lower() == p.slug:
            out.setdefault(lid, row)
    return out


def _iso(v):
    return v.isoformat() if hasattr(v, "isoformat") else (str(v) if v is not None else None)


def all_lists(p: Profile = VAR) -> list[dict]:
    """Every saved list with its schedule and last run."""
    from .api import dump_sched_rules as R
    from .api import dump_scheduler as DS
    ensure_tables(p)
    rows, sched, runs = sfdb.query(f"SELECT * FROM {p.t_list} ORDER BY UPPER(NAME)"), _sched_rows(p), {}
    ids = [int(r["LAST_RUN_ID"]) for r in sched.values() if r.get("LAST_RUN_ID")]
    if ids:
        runs = {int(r["ID"]): r for r in DS.D.query(f"SELECT ID, ERROR_MSG, DURATION_MS FROM {DS.D.T['RUN']} WHERE ID IN ({','.join(map(str, ids))})")}
    out = []
    for r in rows:
        r = {k: (_iso(v) if k.endswith("_AT") else int(v) if k.endswith(("_ID", "_COUNT", "VERSION")) and v is not None else v) for k, v in dict(r).items()}
        s = sched.get(r["LIST_ID"])
        if s:
            s, c = R.with_next_run(s), _config(s)
            run = runs.get(int(s.get("LAST_RUN_ID") or 0), {})
            r["schedule"] = {
                **{k: s.get(k) for k in ("ID", "NAME", "CRON_EXPR", "LAST_STATUS", "RUN_HOST", "TIMEOUT_MIN")},
                **{k: _iso(s.get(k)) for k in ("CREATED_AT", "UPDATED_AT", "START_AT", "END_AT", "LAST_RUN_AT", "NEXT_RUN", "PREV_RUN")},
                "ENABLED": bool(s.get("ENABLED")), "RUN_ONCE": bool(s.get("RUN_ONCE")), "base": c.get("base"), "dateRule": c.get("dateRule") or "yesterday",
                "WAIT_MINUTES": int(c.get("waitMinutes") or 0), "LAST_ERROR": run.get("ERROR_MSG"), "LAST_DURATION_MS": run.get("DURATION_MS")}
        out.append(r)
    return out


def check_folder(base) -> str:
    from .api import dumps
    b = str(base or "").strip()
    if not b:
        raise ExportError(400, "Enter the folder the file should be written to.")
    if not dumps.out_dir_allowed(b):
        raise ExportError(400, f"{b} is not an allowed dump folder. Use a folder under: " + "; ".join(dumps._dump_roots()))
    return b


def save_schedule(user: dict, row: dict, body: dict, p: Profile = VAR) -> None:
    """Create or change the list's schedule: {cronExpr, startAt, endAt, runOnce, timeoutMin, enabled, waitMinutes, base, dateRule}."""
    from .api import dump_scheduler as DS
    from .report_snapshot.schedule import RUN_HOST      # the live MIS server's real name
    base, rule, wait = check_folder(body.get("base")), body.get("dateRule") or "yesterday", body.get("waitMinutes", 0)
    if rule not in DATE_RULES:
        raise ExportError(400, "Data date must be yesterday or last month end.")
    if isinstance(wait, bool) or not isinstance(wait, int) or not 0 <= wait <= MAX_WAIT_MIN:
        raise ExportError(400, f"Wait must be 0 to {MAX_WAIT_MIN} minutes.")
    if not isinstance(body.get("enabled"), bool):
        raise ExportError(400, "enabled must be true or false.")
    old = _sched_rows(p).get(int(row["LIST_ID"]))
    b = {"name": f"{p.sched_name} - {row['NAME']}", "viewKind": KIND, "cronExpr": body.get("cronExpr"), "timezone": TZ, "enabled": body["enabled"],
         "startAt": body.get("startAt"), "endAt": body.get("endAt"), "runOnce": body.get("runOnce") is True, "timeoutMin": body.get("timeoutMin"),
         "runHost": RUN_HOST, "description": (old or {}).get("DESCRIPTION") or f"Uploaded articles only. Set on the {p.page} page.",
         "config": {"slug": p.slug, "slugs": [p.slug], "dateRule": rule, "format": "raw", "base": base, "levels": [],
                    "exportListId": int(row["LIST_ID"]), "waitMinutes": wait}}
    res = DS._update(user, old["ID"], b) if old else DS._create(user, {**b, "folder": p.page})
    status = getattr(res, "status_code", 200)
    if status >= 400:
        raise ExportError(status, json.loads(res.body).get("error") or "The schedule was not saved.")


def remove_schedule(user: dict, list_id: int, p: Profile = VAR) -> bool:
    """Through the Dump Scheduler's own delete, so only its owner or an administrator can."""
    from .api import dump_scheduler as DS
    old = _sched_rows(p).get(int(list_id))
    if not old:
        return False
    res = DS._delete(user, old["ID"])
    status = getattr(res, "status_code", 200)
    if status >= 400:
        raise ExportError(status, json.loads(res.body).get("error") or "The schedule was not removed.")
    return True
