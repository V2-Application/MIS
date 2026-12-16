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

SAVED LISTS live in APP_OPS.VARIANT_EXPORT_LIST / _ROW. A list's schedule is an ordinary Dump Scheduler row of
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
MAX_ROWS = 50_000
KIND = "mis_report"
TZ = "Asia/Kolkata"
DATE_RULES = ("yesterday", "last_month")
MAX_WAIT_MIN = 600
_YMD = re.compile(r"^\d{4}-\d{2}-\d{2}$")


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


def parse_rows(rows) -> tuple[list[tuple], int]:
    """([(ST_CD|None, ARTICLE|None, GEN, CLR)], duplicates dropped) from a 2-D list.

    Columns by header, else in the order ST_CD, ARTICLE_NUMBER, GEN_ART_NUMBER, CLR (or just GEN, CLR).
    Nothing is skipped quietly: a row that cannot be used refuses the file, with its row number."""
    from .routes import sf_mis_report as M
    src = [(n, list(r)) for n, r in enumerate(rows, 1) if r and any(str(c if c is not None else "").strip() for c in r)]
    if not src:
        return [], 0
    hdr = [str(c if c is not None else "").strip().upper() for c in src[0][1]]
    g, c = M._hdr_idx(hdr, GEN_HDR), M._hdr_idx(hdr, M._CLR_HDR)
    s, a = M._hdr_idx(hdr, M._ST_HDR), M._hdr_idx(hdr, ART_HDR)
    if any(x is not None for x in (g, c, s, a)):
        if g is None or c is None:
            raise ExportError(400, "The first row needs the headings GEN_ART_NUMBER and CLR (ST_CD and ARTICLE_NUMBER are optional).")
        src = src[1:]
    elif max(len(r) for _, r in src) == 2:
        g, c = 0, 1
    elif max(len(r) for _, r in src) >= 4:
        s, a, g, c = 0, 1, 2, 3
    else:
        raise ExportError(400, "Add a heading row: ST_CD, ARTICLE_NUMBER, GEN_ART_NUMBER, CLR.")

    def cell(r, i):
        v = r[i] if i is not None and i < len(r) else None
        return "" if v is None else str(v).strip()

    out, bad = [], []
    for n, r in src:
        raw_s, raw_a, raw_g, raw_c = cell(r, s), cell(r, a), cell(r, g), cell(r, c)
        st, art, gen, clr = M._st_norm(raw_s), M._gen_norm(raw_a), M._gen_norm(raw_g), M._clr_norm(raw_c)
        why = ("GEN_ART_NUMBER is missing" if not raw_g else "GEN_ART_NUMBER is not a number" if not gen else
               "CLR is missing" if not raw_c else "CLR is too long" if not clr else
               "ARTICLE_NUMBER is not a number" if raw_a and not art else
               "ST_CD is not a store code" if raw_s and not st else None)
        if why:
            if re.search(r"\dE\+?\d", f"{raw_a} {raw_g}", re.I):
                why += " (Excel shortened it, e.g. 1.21E+12: format the column as a number and save again)"
            bad.append(f"row {n}: {why}")
            continue
        out.append((st, int(art) if art else None, int(gen), clr))
    if bad:
        raise ExportError(400, f"{len(bad)} row(s) cannot be used - " + "; ".join(bad[:5]) + ("; ..." if len(bad) > 5 else ""))
    uniq = list(dict.fromkeys(out))
    if len(uniq) > MAX_ROWS:
        raise ExportError(400, f"{len(uniq):,} rows - the limit is {MAX_ROWS:,}.")
    return uniq, len(out) - len(uniq)


def _split_text(text: str) -> list[list[str]]:
    """Tab, semicolon or comma separated. Never on spaces: a colour can be DARK GREY, and a blank first
    cell must stay a cell."""
    first = next((ln for ln in text.splitlines() if ln.strip()), "")
    sep = "\t" if "\t" in first else ";" if ";" in first else ","
    return list(csv.reader(io.StringIO(text), delimiter=sep))


def parse_upload(body: dict) -> tuple[list[tuple], int]:
    """Rows from {file_b64, file_name} or {paste}."""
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
    keys, dup = parse_rows(rows)
    if not keys:
        raise ExportError(400, "No rows found - upload a file or paste rows with GEN_ART_NUMBER and CLR.")
    return keys, dup


def summary(keys) -> dict:
    return {"rows": len(keys), "stores": len({k[0] for k in keys if k[0]}), "allStoreRows": sum(1 for k in keys if not k[0]),
            "articles": len({k[1] for k in keys if k[1]}), "generics": len({k[2] for k in keys}),
            "colours": len({k[3] for k in keys})}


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


def narrow(sql: str, keys: str, by_store: bool) -> tuple[str, int]:
    """The report's SQL with the key table applied inside its big sources; and how many were narrowed."""
    gen = f"GEN_ART_NUMBER IN (SELECT GEN FROM {keys})"
    arts = (f"SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) FROM {_PM} WHERE TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) IN (SELECT GEN FROM {keys})")

    def st(col):
        return f" AND UPPER(TRIM({col})) IN (SELECT ST FROM {keys})" if by_store else ""
    hits = 0
    for table, alias, where in (
            ("V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE", "f", gen + st("ST_CD")),
            ("V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK", "f", gen + st("ST_CD")),
            ("V2RETAIL.SILVER.VW_MATDOC_MOVEMENT", "m", f"TRY_TO_NUMBER(LTRIM(MATNR,'0')) IN ({arts})" + st("WERKS"))):
        new = f"FROM (SELECT * FROM {table} WHERE {where}) {alias}"
        sql, n = re.subn(rf"FROM {re.escape(table)} {alias}\b", lambda _m, new=new: new, sql)
        hits += n
    # The goods movements already cut to the report's dates (prune_moves): the articles go beside the dates.
    moves = f"TRY_TO_NUMBER(LTRIM(MATNR,'0')) IN ({arts})" + st("WERKS")
    raw = "FROM V2RETAIL.BRONZE.MATDOC WHERE BUDAT BETWEEN "
    hits += sql.count(raw)
    return sql.replace(raw, f"FROM V2RETAIL.BRONZE.MATDOC WHERE {moves} AND BUDAT BETWEEN "), hits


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


def unknown(keys) -> dict:
    """Uploaded rows that cannot match anything: no such generic article + colour (+ variant), or store."""
    from .routes import sf_mis_report as M
    conn = M.base._conn()
    try:
        cur = conn.cursor()
        t = _key_table(cur, keys)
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
             GROUP BY q.ST, q.ART, q.GEN, q.CLR HAVING WHY IS NOT NULL ORDER BY q.GEN, q.CLR""")
        rows = cur.fetchall()
    finally:
        conn.close()
    return {"unknownCount": len(rows), "unknown": [
        {"st": r[0], "article": int(r[1]) if r[1] is not None else None, "gen": int(r[2]), "clr": r[3], "why": r[4]} for r in rows[:100]]}


def run_export(keys, as_of: str):
    """(rows, a generator of CSV bytes) of the report as at `as_of`, for these keys only."""
    from .routes import sf_mis_report as M
    conn = M.base._conn()
    try:
        cur = conn.cursor()
        cur.execute(f"ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = {M.MIS_EXPORT_TIMEOUT_S}")
        try:
            defn = M._load_def(cur, SLUG)["definition"]
        except HTTPException:
            raise ExportError(404, f"The report {SLUG} was deleted or renamed in Report Builders.") from None
        sql = M.build_sql(M._clean_def(defn), as_of, as_of)[0]
        t = _key_table(cur, keys)
        sql, hits = narrow(M.prune_moves(sql), t, all(k[0] for k in keys))
        if hits < 3:
            log.warning("[variant-export] only %d of 3 sources narrowed - %s was edited, this run will be slow", hits, SLUG)
        out = t.replace("VX_KEYS_", "VX_OUT_")
        cur.execute(f"CREATE TEMPORARY TABLE {out} AS SELECT v.* FROM ({sql}) v WHERE {match_sql(t)} ORDER BY v.ST_CD, v.GEN_ART_NUMBER, v.ARTICLE_NUMBER")
        cur.execute(f"SELECT COUNT(*) FROM {out}")
        n = int(cur.fetchone()[0])
        if not n:
            conn.close()
            return 0, iter(())
        _rows, chunks = M._gen_unload(conn, cur, out, "TRUE")      # closes conn when it has been read
        log.info("[variant-export] %s as at %s: %d keys -> %d rows", SLUG, as_of, len(keys), n)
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
SCHEMA = os.getenv("VARIANT_EXPORT_SCHEMA") or "V2RETAIL.APP_OPS"
T_LIST, T_ROW = f"{SCHEMA}.VARIANT_EXPORT_LIST", f"{SCHEMA}.VARIANT_EXPORT_LIST_ROW"
SEQ = f"{SCHEMA}.SEQ_VARIANT_EXPORT_LIST"
_ready = False
_ready_lock = threading.Lock()
_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.\-]{1,79}$")


def ensure_tables() -> None:
    global _ready
    with _ready_lock:
        if _ready:
            return
        sfdb.execute(f"CREATE SEQUENCE IF NOT EXISTS {SEQ}")
        sfdb.execute(f"""CREATE TABLE IF NOT EXISTS {T_LIST} (LIST_ID NUMBER(38,0) NOT NULL, NAME VARCHAR(80) NOT NULL,
            FILE_NAME VARCHAR(255), ROW_COUNT NUMBER(38,0), STORE_COUNT NUMBER(38,0), GEN_COUNT NUMBER(38,0), VERSION NUMBER(38,0) NOT NULL,
            CREATED_BY VARCHAR(100), CREATED_AT TIMESTAMP_LTZ, UPDATED_BY VARCHAR(100), UPDATED_AT TIMESTAMP_LTZ)""")
        sfdb.execute(f"""CREATE TABLE IF NOT EXISTS {T_ROW} (LIST_ID NUMBER(38,0) NOT NULL, VERSION NUMBER(38,0) NOT NULL,
            ST_CD VARCHAR(20), ARTICLE_NUMBER NUMBER(38,0), GEN_ART_NUMBER NUMBER(38,0) NOT NULL, CLR VARCHAR(60) NOT NULL)""")
        _ready = True


def get_list(list_id: int) -> dict:
    ensure_tables()
    r = sfdb.query_one(f"SELECT * FROM {T_LIST} WHERE LIST_ID = @id", {"id": int(list_id)})
    if not r:
        raise ExportError(404, "This list no longer exists - it was deleted on the Variant Art Export page.")
    return dict(r)


def list_rows(row: dict) -> list[tuple]:
    rs = sfdb.query(f"""SELECT ST_CD, ARTICLE_NUMBER, GEN_ART_NUMBER, CLR FROM {T_ROW} WHERE LIST_ID = @id AND VERSION = @v
                        ORDER BY GEN_ART_NUMBER, CLR, ST_CD, ARTICLE_NUMBER""", {"id": row["LIST_ID"], "v": row["VERSION"]})
    keys = [(r["ST_CD"], int(r["ARTICLE_NUMBER"]) if r["ARTICLE_NUMBER"] is not None else None, int(r["GEN_ART_NUMBER"]), r["CLR"]) for r in rs]
    if len(keys) != int(row["ROW_COUNT"]):
        raise ExportError(409, f"List {row['NAME']} has {len(keys)} of its {row['ROW_COUNT']} rows - upload the file again.")
    return keys


def _clean_name(name) -> str:
    n = re.sub(r"\s+", " ", str(name or "")).strip()
    if not _NAME.match(n):
        raise ExportError(400, "Give the list a name of 2 to 80 letters, numbers, spaces, - or _.")
    return n


def _write_rows(list_id, version, keys) -> None:
    sfdb.write_rows(T_ROW, ["LIST_ID", "VERSION", "ST_CD", "ARTICLE_NUMBER", "GEN_ART_NUMBER", "CLR"],
                    ((list_id, version, *k) for k in keys))


def create_list(name, file_name, keys, who) -> int:
    ensure_tables()
    name = _clean_name(name)
    if sfdb.query_one(f"SELECT 1 X FROM {T_LIST} WHERE UPPER(NAME) = UPPER(@n)", {"n": name}):
        raise ExportError(409, f"A list named {name} already exists. Use another name, or replace that list's file.")
    list_id = int(sfdb.scalar(f"SELECT {SEQ}.NEXTVAL"))
    _write_rows(list_id, 1, keys)            # rows first: a list is only visible once it is complete
    s = summary(keys)
    sfdb.execute(f"""INSERT INTO {T_LIST} (LIST_ID, NAME, FILE_NAME, ROW_COUNT, STORE_COUNT, GEN_COUNT, VERSION, CREATED_BY, CREATED_AT, UPDATED_BY, UPDATED_AT)
                     VALUES (@id, @n, @f, @r, @s, @g, 1, @w, CURRENT_TIMESTAMP(), @w, CURRENT_TIMESTAMP())""",
                 {"id": list_id, "n": name, "f": (str(file_name)[:255] if file_name else None), "r": s["rows"], "s": s["stores"], "g": s["generics"], "w": who})
    return list_id


def replace_rows(row: dict, file_name, keys, who) -> None:
    """New rows under a new version, then one UPDATE switches to them - a run sees the old list or the new one."""
    v, s = int(row["VERSION"]) + 1, summary(keys)
    sfdb.execute(f"DELETE FROM {T_ROW} WHERE LIST_ID = @id AND VERSION <> @v", {"id": row["LIST_ID"], "v": row["VERSION"]})
    _write_rows(row["LIST_ID"], v, keys)
    sfdb.execute(f"""UPDATE {T_LIST} SET FILE_NAME = @f, ROW_COUNT = @r, STORE_COUNT = @s, GEN_COUNT = @g, VERSION = @v, UPDATED_BY = @w,
                     UPDATED_AT = CURRENT_TIMESTAMP() WHERE LIST_ID = @id""",
                 {"f": (str(file_name)[:255] if file_name else None), "r": s["rows"], "s": s["stores"], "g": s["generics"], "v": v, "w": who, "id": row["LIST_ID"]})


def delete_list(list_id: int) -> None:
    sfdb.execute(f"DELETE FROM {T_LIST} WHERE LIST_ID = @id", {"id": int(list_id)})
    sfdb.execute(f"DELETE FROM {T_ROW} WHERE LIST_ID = @id", {"id": int(list_id)})


# ── schedules (Dump Scheduler rows) ──────────────────────────────────────────────────────────────
def _config(row) -> dict:
    try:
        c = json.loads(row.get("CONFIG_JSON") or "{}")
        return c if isinstance(c, dict) else {}
    except ValueError:
        return {}


def _sched_rows() -> dict:
    from .api import dump_scheduler as DS
    DS.ensure_cols()
    out: dict = {}
    for row in DS.D.query(f"SELECT {DS.sched_cols()} FROM {DS.D.T['SCHEDULE']} WHERE VIEW_KIND=@k AND CONTAINS(CONFIG_JSON, 'exportListId') ORDER BY ID", {"k": KIND}):
        lid = _config(row).get("exportListId")
        if isinstance(lid, int) and not isinstance(lid, bool):
            out.setdefault(lid, row)
    return out


def _iso(v):
    return v.isoformat() if hasattr(v, "isoformat") else (str(v) if v is not None else None)


def all_lists() -> list[dict]:
    """Every saved list with its schedule and last run."""
    from .api import dump_sched_rules as R
    from .api import dump_scheduler as DS
    ensure_tables()
    rows, sched, runs = sfdb.query(f"SELECT * FROM {T_LIST} ORDER BY UPPER(NAME)"), _sched_rows(), {}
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


def save_schedule(user: dict, row: dict, body: dict) -> None:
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
    old = _sched_rows().get(int(row["LIST_ID"]))
    b = {"name": f"VARIANT LIST - {row['NAME']}", "viewKind": KIND, "cronExpr": body.get("cronExpr"), "timezone": TZ, "enabled": body["enabled"],
         "startAt": body.get("startAt"), "endAt": body.get("endAt"), "runOnce": body.get("runOnce") is True, "timeoutMin": body.get("timeoutMin"),
         "runHost": RUN_HOST, "description": (old or {}).get("DESCRIPTION") or "Uploaded articles only. Set on the Variant Art Export page.",
         "config": {"slug": SLUG, "slugs": [SLUG], "dateRule": rule, "format": "raw", "base": base, "levels": [],
                    "exportListId": int(row["LIST_ID"]), "waitMinutes": wait}}
    res = DS._update(user, old["ID"], b) if old else DS._create(user, {**b, "folder": "Variant Art Export"})
    status = getattr(res, "status_code", 200)
    if status >= 400:
        raise ExportError(status, json.loads(res.body).get("error") or "The schedule was not saved.")


def remove_schedule(user: dict, list_id: int) -> bool:
    """Through the Dump Scheduler's own delete, so only its owner or an administrator can."""
    from .api import dump_scheduler as DS
    old = _sched_rows().get(int(list_id))
    if not old:
        return False
    res = DS._delete(user, old["ID"])
    status = getattr(res, "status_code", 200)
    if status >= 400:
        raise ExportError(status, json.loads(res.body).get("error") or "The schedule was not removed.")
    return True
