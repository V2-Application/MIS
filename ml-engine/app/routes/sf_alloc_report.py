"""
Snowflake MIS — ALLOCATION REPORTS (mounted at /sf-alloc-report).

Saved reports over the ARS allocation extract V2RETAIL.BRONZE.ARS_ST_GEN_CLR (the Allocation >
ARS Gen x Colour page, sf_ars_alloc.ARS_GEN_CLR) - asked for 03-Dec-2026 as a Report Builders
entry "like the other reports". A report is a DEFINITION, never stored rows:

    group_by      the rows: the extract's own columns, the MIS store master (SM_*, on ST_CD) and
                  the product master (PM_*, on the GEN article)
    measures      what each row shows (sums, averages, pooled figures counted once per key)
    filters       {COL: [values]} over any of the above
    conditions    [{field, op, value}] on a measure (HAVING)
    search / sort

ALWAYS THE LATEST RUN ("always pick latest version"): every run, export, dump and published view
reads MAX(SESSION_ID) at the moment it runs. A preview may name an older session; a saved report
never stores one.

THE MEASURES FOLLOW THE ALLOCATION PAGE'S FOUR RULES (sf_ars_alloc): the row's own quantities are
summed, ratios and attributes averaged, and a POOLED figure (a store x maj-cat / range-segment /
MVGR / fit roll-up, or a DC total) - repeated onto every gen x colour row under its key - is counted
ONCE per key inside each row of the report, never once per gen x colour row.

THE PRODUCT MASTER IS READ AT THE GEN ARTICLE: one representative row per GEN_ARTICLE_NUMBER (the
generic's own row where the master has one, else the newest variant). Gen-level attributes (DIV,
MC, vendor, MVGR, fabric ...) are exact; a variant attribute (colour, size) is that one variant's -
group by the extract's CLR for colour.

Every saved report is also a SILVER view, V2RETAIL.SILVER.VW_ALC_<SLUG>, whose SQL reads
MAX(SESSION_ID) itself - so the view follows the latest run with no republish.
"""
import io
import json
import logging
import re
import uuid
from typing import Optional

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from . import sf_var_combined as base
from . import sf_ars_alloc as alc
from . import sf_tna as _tna

logger = logging.getLogger(__name__)
router = APIRouter()

TBL = alc.ARS_GC_TBL
LVL = alc.ARS_GEN_CLR

# ── dimensions ───────────────────────────────────────────────────────────────────────────────
EXTRACT_GROUPS = [
    ("The run", ["SHIPPED", "ALLOC_FAMILY", "LISTED_REASON", "ALLOC_REASON", "ALLOC_REMARKS"]),
    ("Store", ["ST_CD", "RDC"]),
    ("Article", ["SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN", "SIZE_APPLICABLE", "GEN_ART",
                 "GEN_ART_DESC", "CLR", "RNG_SEG", "M_RNG_SEG", "FAB_MAIN_MVGR_1", "FAB_MAIN_MVGR_2",
                 "FAB", "FIT", "ALC_GRID", "ART_TYPE", "ART_TYPE_FINAL"]),
]
# Every text column of the extract is a row choice: one the lists above miss still shows, under Article.
_listed = {c for _g, cs in EXTRACT_GROUPS for c in cs}
EXTRACT_GROUPS[2][1].extend(c for c in alc._AG_TEXT if c not in _listed)
EXTRACT_DIMS = [c for _g, cs in EXTRACT_GROUPS for c in cs]
SM_MAP = alc.SM_MAP                                              # SM_ZONE -> ZONE (lookup column)
PM_MAP = {k: a for k, a in _tna.PROD_DIM_MAP.items()}            # PM_DIV -> DIV (lookup alias)
DIM_GROUPS = EXTRACT_GROUPS + [("Store master", list(SM_MAP)),
                               ("Product master (gen article)", list(PM_MAP))]
ALL_DIMS = [c for _g, cs in DIM_GROUPS for c in cs]
DEFAULT_DIMS = ["ST_CD", "MAJ_CAT"]

# ── measures ─────────────────────────────────────────────────────────────────────────────────
COUNT_MEASURES = {"ROWS": "COUNT(*)", "SHIPPED_ROWS": "COUNT_IF(COALESCE(t.\"ALLOC_Q_MACHINE\",0) > 0)",
                  "GEN_ARTS": "COUNT(DISTINCT t.\"GEN_ART\")", "STORES": "COUNT(DISTINCT t.\"ST_CD\")"}
SUM_MEASURES = list(alc._AG_SUM)
AVG_MEASURES = list(alc._AG_AVG)
POOL = dict(alc._AG_POOL)                                        # col -> (key tuple, 'sum')
MEASURE_GROUPS = [
    ("Counts", list(COUNT_MEASURES)),
    ("The row's own quantities (summed)", SUM_MEASURES),
    ("Averages", AVG_MEASURES),
    ("Store x maj-cat block (once per key)", alc._AG_BLOCKS[0][1]),
    ("Merge range segment block (once per key)", alc._AG_BLOCKS[1][1]),
    ("Range segment block (once per key)", alc._AG_BLOCKS[2][1]),
    ("MVGR 1 block (once per key)", alc._AG_BLOCKS[3][1]),
    ("Fit block (once per key)", alc._AG_BLOCKS[4][1]),
    ("DC / MSA pool (once per key)", ["EXTRA_MSA_QTY", "OP_MSA_QTY", "ALC_TTL", "HOLD_TTL",
                                      "FROM_HOLD_TTL"]),
]
ALL_MEASURES = [m for _g, ms in MEASURE_GROUPS for m in ms]
DEFAULT_MEASURES = ["ROWS", "OPT_MBQ", "BEFORE_ST_TTL", "OPT_REQ", "ALLOC_Q_MACHINE",
                    "AFTER_STK_TTL_Q", "HOLD_QTY"]
_OPS = {">": ">", ">=": ">=", "<": "<", "<=": "<=", "=": "=", "!=": "<>"}

MAX_LIMIT = 5_000
MAX_ROWS = 1_000_000
XLSX_MAX_ROWS = 1_048_575
MAX_VALUES = 2_000

# The source: the extract with its measures cast (sf_ars_alloc's derived table), one session.
_SM_LOOKUP = alc._SM_LOOKUP
_PM_LOOKUP = ("(SELECT TRY_TO_NUMBER(v.GEN_ARTICLE_NUMBER) GA, "
              + ", ".join(f"v.{src} AS {a}" for a, src in _tna.PROD_SRC.items())
              + f" FROM {base.PROD_TBL} v WHERE TRY_TO_NUMBER(v.GEN_ARTICLE_NUMBER) IS NOT NULL "
              "QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(v.GEN_ARTICLE_NUMBER) "
              "ORDER BY IFF(TRY_TO_NUMBER(v.ARTICLE_NUMBER) = TRY_TO_NUMBER(v.GEN_ARTICLE_NUMBER), 0, 1), "
              "v.ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)")


def _session_sql(session=None):
    if session:
        return f"t.SESSION_ID = {base._q(session)}"
    return f"t.SESSION_ID = (SELECT MAX(SESSION_ID) FROM {TBL})"


def _dim_expr(d):
    """(SQL, needs sm, needs pm). ::VARCHAR before TRIM - several master columns are DATE/NUMBER."""
    if d == "SHIPPED":
        return "IFF(COALESCE(t.\"ALLOC_Q_MACHINE\",0) > 0, 'YES', 'NO')", False, False
    if d == "ALLOC_FAMILY":
        return alc._ineligible_family_sql("ALLOC_REASON").replace('"ALLOC_REASON"',
                                                                   't."ALLOC_REASON"'), False, False
    if d in SM_MAP:
        return f"TRIM(sm.{SM_MAP[d]}::VARCHAR)", True, False
    if d in PM_MAP:
        return f"TRIM(pm.{PM_MAP[d]}::VARCHAR)", False, True
    if d in EXTRACT_DIMS:
        return f"TRIM(t.\"{d}\"::VARCHAR)", False, False
    raise HTTPException(400, f"unknown column '{d}'")


def _lookups(need):
    sql = ""
    if need["sm"]:
        sql += f" LEFT JOIN {_SM_LOOKUP} sm ON UPPER(sm.ST_CD) = UPPER(TRIM(t.\"ST_CD\"))"
    if need["pm"]:
        sql += f" LEFT JOIN {_PM_LOOKUP} pm ON pm.GA = TRY_TO_NUMBER(t.\"GEN_ART\")"
    return sql


def _filter_sql(filters, need, skip=None):
    out = []
    for d, vals in (filters or {}).items():
        du = str(d).strip().upper()
        if du not in ALL_DIMS or du == skip:
            continue
        clean = [str(v) for v in (vals or []) if str(v).strip() != ""]
        if not clean:
            continue
        e, sm, pm = _dim_expr(du)
        need["sm"] = need["sm"] or sm
        need["pm"] = need["pm"] or pm
        out.append(alc._in_vals(e, clean))
    return out


def _search_sql(search):
    s = str(search or "").strip()
    if not s:
        return []
    like = base._q("%" + s + "%")
    return ["(" + " OR ".join(f"UPPER(NVL(t.\"{c}\"::VARCHAR,'')) LIKE UPPER({like})"
                              for c in ("ST_CD", "GEN_ART", "GEN_ART_DESC", "CLR", "MAJ_CAT")) + ")"]


def clean_dims(v):
    want = [str(x).strip().upper() for x in (v or []) if str(x).strip()]
    out = []
    for d in want:                       # pick order is column order
        if d in ALL_DIMS and d not in out:
            out.append(d)
    return out


def clean_measures(v):
    want = {str(x).strip().upper() for x in (v or [])}
    return [m for m in ALL_MEASURES if m in want]


class AllocRepReq(BaseModel):
    group_by: Optional[list] = None
    measures: Optional[list] = None
    filters: Optional[dict] = None
    conditions: Optional[list] = None
    search: Optional[str] = None
    session: Optional[str] = None        # preview only - a saved report always reads the latest
    page: int = 1
    limit: int = 200
    sort_col: Optional[str] = None
    sort_dir: Optional[str] = "asc"


def _build(req, dims_override=None, with_having=True):
    """(sql, count_sql, cols, dims, measures). One pass: a CTE carries the row's dimensions, the
    pooled measures' keys and a ROW_NUMBER per (row dims + key), so a pooled figure is taken once
    per key inside each report row."""
    dims = clean_dims(req.group_by) if req.group_by is not None else list(DEFAULT_DIMS)
    if dims_override is not None:
        dims = dims_override
    meas = clean_measures(req.measures) if req.measures is not None else list(DEFAULT_MEASURES)
    if not meas:
        raise HTTPException(400, "Pick at least one measure")
    need = {"sm": False, "pm": False}
    where = [_session_sql(req.session)] + _filter_sql(req.filters, need) + _search_sql(req.search)

    dsel = []
    for i, d in enumerate(dims):
        e, sm, pm = _dim_expr(d)
        need["sm"] = need["sm"] or sm
        need["pm"] = need["pm"] or pm
        dsel.append(f"{e} AS \"_D{i}\"")
    pools = [m for m in meas if m in POOL]
    keys = {}
    for m in pools:
        keys.setdefault(POOL[m][0], []).append(m)
    keycols = sorted({k for ks in keys for k in ks})
    raw_cols = sorted({m for m in meas if m in POOL or m in SUM_MEASURES or m in AVG_MEASURES}
                      | set(keycols) | {"ALLOC_Q_MACHINE", "GEN_ART", "ST_CD"})
    part_d = [f"\"_D{i}\"" for i in range(len(dims))]
    rn = []
    for j, ks in enumerate(keys):
        part = ", ".join(part_d + [f"\"{k}\"" for k in ks])
        rn.append(f"ROW_NUMBER() OVER (PARTITION BY {part} ORDER BY {part}) AS \"_RN{j}\"")
    rn_of = {m: j for j, (_ks, ms) in enumerate(keys.items()) for m in ms}

    rawsel = [f't."{c}"' for c in raw_cols]
    inner = (f"SELECT {', '.join(dsel + rawsel)} "
             f"FROM {alc.ARS_GC_SRC} t{_lookups(need)} WHERE {' AND '.join(where)}")
    src = f"(SELECT b.*{', ' + ', '.join(rn) if rn else ''} FROM ({inner}) b) t"

    def mexpr(m):
        if m in COUNT_MEASURES:
            return COUNT_MEASURES[m]
        if m in POOL:
            return f"ROUND(SUM(IFF(t.\"_RN{rn_of[m]}\" = 1, t.\"{m}\", 0)),2)"
        if m in AVG_MEASURES:
            return f"ROUND(AVG(t.\"{m}\"),4)"
        return f"ROUND(SUM(t.\"{m}\"),2)"

    proj = [f"t.\"_D{i}\" AS \"{d}\"" for i, d in enumerate(dims)] + [f"{mexpr(m)} AS \"{m}\""
                                                                       for m in meas]
    having = []
    if with_having:
        msql = {m: mexpr(m) for m in meas}
        for c in req.conditions or []:
            f = str((c or {}).get("field") or "").strip().upper()
            op = str((c or {}).get("op") or ">").strip()
            raw = (c or {}).get("value")
            if not f or raw in (None, ""):
                continue
            if f not in msql:
                raise HTTPException(400, f"A condition names '{f}', which is not a measure of this report")
            if op not in _OPS:
                raise HTTPException(400, f"unknown operator '{op}'")
            try:
                val = float(raw)
            except (TypeError, ValueError):
                raise HTTPException(400, f"The condition on {f} needs a number, got '{raw}'")
            having.append(f"({msql[f]}) {_OPS[op]} {val}")
    grp = (" GROUP BY " + ", ".join(str(i + 1) for i in range(len(dims)))) if dims else ""
    hv = (" HAVING " + " AND ".join(having)) if having else ""
    body = f"SELECT {', '.join(proj)} FROM {src}{grp}{hv}"
    cols = dims + meas
    sc = str(req.sort_col or "").upper()
    direction = "DESC" if str(req.sort_dir or "").lower() == "desc" else "ASC"
    dord = ", ".join(f'"{d}"' for d in dims)
    order = (f' ORDER BY "{sc}" {direction} NULLS LAST' + (f", {dord}" if dord else "")
             if sc in cols else (f" ORDER BY {dord}" if dord else ""))
    return f"{body}{order}", f"SELECT COUNT(*) FROM ({body})", cols, dims, meas, bool(having)


def _latest(cur):
    cur.execute(f"SELECT SESSION_ID, MAX(APPROVED_AT), MAX(_LOADED_AT), COUNT(*) FROM {TBL} "
                f"WHERE SESSION_ID = (SELECT MAX(SESSION_ID) FROM {TBL}) GROUP BY 1")
    r = cur.fetchone()
    return ({"session": base._fmt_str(r[0]), "approvedAt": base._fmt_str(r[1]),
             "loadedAt": base._fmt_str(r[2]), "rows": int(r[3] or 0)} if r else {})


def _rule(m):
    return ("count" if m in COUNT_MEASURES else "dedup" if m in POOL
            else "avg" if m in AVG_MEASURES else "sum")


@router.get("/params")
def ar_params():
    conn = base._conn()
    try:
        latest = _latest(conn.cursor())
    finally:
        conn.close()
    return {"table": TBL, "latest": latest,
            "dimGroups": [{"label": g, "cols": cs} for g, cs in DIM_GROUPS],
            "measureGroups": [{"label": g, "cols": ms} for g, ms in MEASURE_GROUPS],
            "rules": {m: _rule(m) for m in ALL_MEASURES},
            "dedupKeys": {m: list(POOL[m][0]) for m in POOL},
            "defaultDims": DEFAULT_DIMS, "defaultMeasures": DEFAULT_MEASURES,
            "operators": list(_OPS), "maxRows": MAX_ROWS}


@router.post("/result")
def ar_result(req: AllocRepReq):
    page = max(1, int(req.page or 1))
    limit = max(1, min(int(req.limit or 200), MAX_LIMIT))
    sql, count_sql, cols, dims, meas, has_having = _build(req)
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(count_sql)
        total = int(cur.fetchone()[0] or 0)
        if total > MAX_ROWS:
            raise HTTPException(400, f"{total:,} rows - the page caps at {MAX_ROWS:,}. Group by fewer "
                                     f"columns or filter first.")
        cur.execute(f"{sql} LIMIT {limit} OFFSET {(page - 1) * limit}")
        rows = [[base._fmt_str(v) for v in r] for r in cur.fetchall()]
        totals = {}
        if total and dims:
            # Totals are the whole selection read at NO grain, so a pooled figure is counted once
            # per key overall (summing the report's rows would count it once per row). With
            # conditions, the rows that pass are what is totalled - pooled columns then add up rows.
            if has_having:
                agg = [(f'AVG("{m}")' if _rule(m) == "avg" else f'SUM("{m}")') for m in meas]
                cur.execute(f"SELECT {', '.join(agg)} FROM ({sql})")
            else:
                tsql = _build(req, dims_override=[], with_having=False)[0]
                cur.execute(tsql)
            tr = cur.fetchone() or []
            totals = {m: base._f(v) for m, v in zip(meas, tr)}
        ses = req.session or _latest(cur).get("session")
    finally:
        conn.close()
    return {"columns": cols, "rows": rows, "total": total, "page": page, "limit": limit,
            "dims": dims, "measures": meas, "totals": totals, "session": ses,
            "rules": {m: _rule(m) for m in meas}}


class ValuesReq(BaseModel):
    dim: Optional[str] = None
    columns: Optional[list] = None       # split dumps: the values that occur, with row counts
    filters: Optional[dict] = None
    search: Optional[str] = None
    session: Optional[str] = None


@router.post("/values")
def ar_values(req: ValuesReq):
    """One column's values in the latest run, narrowed by the OTHER filters (the cascade every
    filter panel here has). With `columns`: the values that occur, with source-row counts."""
    cols = [str(c).strip().upper() for c in (req.columns or []) if str(c).strip()]
    need = {"sm": False, "pm": False}
    if cols:
        exprs = []
        for c in cols:
            if c not in ALL_DIMS:
                raise HTTPException(400, f"cannot split on '{c}'")
            e, sm, pm = _dim_expr(c)
            need["sm"] = need["sm"] or sm
            need["pm"] = need["pm"] or pm
            exprs.append(f"NVL(NULLIF({e},''),'(blank)')")
        where = [_session_sql(req.session)] + _filter_sql(req.filters, need)
        order = ", ".join(str(i + 1) for i in range(len(cols)))
        sql = (f"SELECT {', '.join(exprs)}, COUNT(*) FROM {alc.ARS_GC_SRC} t{_lookups(need)} "
               f"WHERE {' AND '.join(where)} GROUP BY {order} ORDER BY {order}")
        conn = base._conn()
        try:
            cur = conn.cursor()
            cur.execute(sql)
            rows = cur.fetchall()
        finally:
            conn.close()
        return {"columns": cols, "combos": [[base._fmt_str(v) for v in r[:-1]] for r in rows],
                "counts": [int(r[-1] or 0) for r in rows]}
    d = str(req.dim or "").strip().upper()
    if d not in ALL_DIMS:
        raise HTTPException(400, f"cannot filter on '{d}'")
    e, sm, pm = _dim_expr(d)
    need["sm"], need["pm"] = sm, pm
    where = [_session_sql(req.session)] + _filter_sql(req.filters, need, skip=d)
    s = str(req.search or "").strip()
    if s:
        where.append(f"UPPER(NVL({e},'')) LIKE UPPER({base._q('%' + s + '%')})")
    sql = (f"SELECT DISTINCT NVL(NULLIF({e},''),'(blank)') FROM {alc.ARS_GC_SRC} t{_lookups(need)} "
           f"WHERE {' AND '.join(where)} ORDER BY 1 LIMIT {MAX_VALUES + 1}")
    conn = base._conn()
    try:
        cur = conn.cursor()
        cur.execute(sql)
        vals = [base._fmt_str(r[0]) for r in cur.fetchall()]
    finally:
        conn.close()
    return {"dim": d, "values": vals[:MAX_VALUES], "truncated": len(vals) > MAX_VALUES,
            "cap": MAX_VALUES}


@router.post("/export")
def ar_export(req: AllocRepReq, fmt: str = "xlsx", name: Optional[str] = None):
    """The whole report, raw column names as headers (as everywhere in MIS)."""
    if fmt not in ("xlsx", "csv"):
        raise HTTPException(400, "fmt must be xlsx or csv")
    sql, count_sql, cols, dims, _m, _h = _build(req)
    conn = base._conn()
    cur = conn.cursor()
    ses = req.session or _latest(cur).get("session") or "latest"
    stem = re.sub(r"[^A-Za-z0-9_-]+", "_", name or "ALLOCATION_REPORT").strip("_") or "ALLOCATION_REPORT"
    fname = f"{stem}_{ses}"
    if fmt == "csv":
        cur.execute(sql)
        from .sf_gandola import _stream_csv
        return _stream_csv(cur, list(cols), f"{fname}.csv")
    import os
    import tempfile
    import xlsxwriter
    try:
        cur.execute(count_sql)
        total = int(cur.fetchone()[0] or 0)
        if total > XLSX_MAX_ROWS:
            raise HTTPException(400, f"{total:,} rows is past Excel's limit - filter, or take it as CSV.")
        cur.execute(sql)
        fd, path = tempfile.mkstemp(suffix=".xlsx", prefix="alloc_report_")
        os.close(fd)
        wb = xlsxwriter.Workbook(path, {"constant_memory": True, "use_zip64": True})
        ws = wb.add_worksheet("ALLOCATION")
        hf = wb.add_format({"bold": True})
        for j, c in enumerate(cols):
            ws.write(0, j, c, hf)
        ws.freeze_panes(1, len(dims))
        r = 1
        while True:
            batch = cur.fetchmany(5000)
            if not batch:
                break
            for row in batch:
                for j, v in enumerate(row):
                    if v is not None:
                        ws.write(r, j, float(v) if hasattr(v, "as_integer_ratio") and not isinstance(v, bool) else v)
                r += 1
        wb.close()
    finally:
        conn.close()

    def stream():
        try:
            with open(path, "rb") as fh:
                while True:
                    ch = fh.read(1 << 20)
                    if not ch:
                        break
                    yield ch
        finally:
            try:
                os.remove(path)
            except OSError:
                pass
    return StreamingResponse(stream(), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                             headers={"Content-Disposition": f'attachment; filename="{fname}.xlsx"'})


# ══════════════════════════════════════════════════════════════════════════════
# saved definitions — BRONZE.MIS_ALLOC_REPORT_DEF (created on first use)
# ══════════════════════════════════════════════════════════════════════════════
DEF_TBL = "V2RETAIL.BRONZE.MIS_ALLOC_REPORT_DEF"
VIEW_SCHEMA = "V2RETAIL.SILVER"
_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,60}$")
_ddl = {"ok": False}


def _ensure(cur):
    if _ddl["ok"]:
        return
    cur.execute(f"""CREATE TABLE IF NOT EXISTS {DEF_TBL} (
        REPORT_ID VARCHAR(40) NOT NULL, SLUG VARCHAR(80) NOT NULL, NAME VARCHAR(200) NOT NULL,
        DESCRIPTION VARCHAR(1000), DEF_JSON VARIANT, IS_SHARED BOOLEAN DEFAULT FALSE,
        SHOW_IN_SIDEBAR BOOLEAN DEFAULT TRUE, CREATED_BY VARCHAR(100), CREATED_AT TIMESTAMP_NTZ,
        UPDATED_BY VARCHAR(100), UPDATED_AT TIMESTAMP_NTZ, IS_DELETED BOOLEAN DEFAULT FALSE)""")
    _ddl["ok"] = True


def _now():
    return "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ"


def _slugify(s):
    return (re.sub(r"[^a-z0-9]+", "-", str(s or "").lower()).strip("-"))[:60] or "report"


def _who(u):
    return str(u or "").strip() or "unknown"


# Reports saved before 03-Dec-2026 carry CREATED_BY 'unknown' (the browser never sent a real name).
# They stay editable, and listed, for everyone who may manage reports; new ones belong to their
# real author (the API now always passes the signed-in user - security review 03-Dec-2026).
LEGACY_OWNER = "unknown"


def _may_edit(owner, me) -> bool:
    return owner == me or owner == LEGACY_OWNER


def clean_def(d):
    """Only what the engine understands, checked against its own vocabulary. No session: a saved
    report always reads the latest run."""
    d = d or {}
    gb = clean_dims(d.get("group_by"))
    ms = clean_measures(d.get("measures"))
    if not ms:
        raise HTTPException(400, "Pick at least one measure")
    flt = {}
    for c, vals in (d.get("filters") or {}).items():
        cu = str(c).strip().upper()
        clean = [str(v) for v in (vals or []) if str(v).strip() != ""]
        if cu in ALL_DIMS and clean:
            flt[cu] = clean
    conds = []
    for c in d.get("conditions") or []:
        f = str((c or {}).get("field") or "").strip().upper()
        op = str((c or {}).get("op") or ">").strip()
        raw = (c or {}).get("value")
        if not f or raw in (None, ""):
            continue
        if f not in ms:
            raise HTTPException(400, f"A condition names '{f}', which is not one of the report's measures")
        if op not in _OPS:
            raise HTTPException(400, f"Unknown condition operator '{op}'")
        try:
            val = float(raw)
        except (TypeError, ValueError):
            raise HTTPException(400, f"The condition on {f} needs a number, got '{raw}'")
        conds.append({"field": f, "op": op, "value": val})
    return {"group_by": gb, "measures": ms, "filters": flt, "conditions": conds,
            "search": str(d.get("search") or "").strip()[:200] or None,
            "sort_col": str(d.get("sort_col") or "").strip().upper() or None,
            "sort_dir": "desc" if str(d.get("sort_dir") or "").lower() == "desc" else "asc"}


def resolve(defn):
    """A definition as a /result body (no session = the latest run)."""
    defn = defn or {}
    return {"group_by": defn.get("group_by") or [], "measures": defn.get("measures") or None,
            "filters": defn.get("filters") or None, "conditions": defn.get("conditions") or None,
            "search": defn.get("search") or None, "sort_col": defn.get("sort_col"),
            "sort_dir": defn.get("sort_dir") or "asc"}


def view_name(slug):
    return f"{VIEW_SCHEMA}.VW_ALC_{re.sub(r'[^A-Z0-9]+', '_', str(slug).upper()).strip('_')}"


def _publish(cur, slug, defn):
    name = view_name(slug)
    try:
        sql = _build(AllocRepReq(**resolve(defn)))[0]
        cur.execute(f"CREATE OR REPLACE VIEW {name} COPY GRANTS AS {sql}")
        cur.execute(f"COMMENT ON VIEW {name} IS " + base._q(
            f"Auto-published from BRONZE.MIS_ALLOC_REPORT_DEF slug {slug}. Reads the latest ARS session "
            f"(MAX(SESSION_ID)) on every query. Edit the report in the app - do not ALTER this view."))
        return name, None
    except Exception as e:                                       # noqa: BLE001 - best effort
        logger.warning("[alloc-report] could not publish %s: %s", name, e)
        return None, str(getattr(e, "detail", None) or e)[:500]


def _drop_view(cur, slug):
    try:
        cur.execute(f"DROP VIEW IF EXISTS {view_name(slug)}")
    except Exception as e:                                       # noqa: BLE001
        logger.warning("[alloc-report] could not drop %s: %s", view_name(slug), e)


_COLS = ("REPORT_ID, SLUG, NAME, DESCRIPTION, DEF_JSON, IS_SHARED, SHOW_IN_SIDEBAR, CREATED_BY, "
         "CREATED_AT, UPDATED_AT")


def _row(r):
    defn = json.loads(r[4]) if r[4] else {}
    return {"reportId": r[0], "slug": r[1], "name": r[2], "description": r[3], "definition": defn,
            "request": resolve(defn), "isShared": bool(r[5]), "showInSidebar": r[6] is not False,
            "createdBy": r[7], "createdAt": base._fmt_str(r[8]), "updatedAt": base._fmt_str(r[9]),
            "viewName": view_name(r[1])}


@router.get("/reports")
def ar_list(user: Optional[str] = None):
    conn = base._conn()
    try:
        cur = conn.cursor()
        _ensure(cur)
        cur.execute(f"SELECT {_COLS} FROM {DEF_TBL} WHERE IS_DELETED = FALSE "
                    f"AND (IS_SHARED = TRUE OR CREATED_BY IN ({base._q(_who(user))}, 'unknown')) ORDER BY UPPER(NAME)")
        return {"reports": [_row(r) for r in cur.fetchall()]}
    finally:
        conn.close()


class SaveReq(BaseModel):
    report_id: Optional[str] = None
    name: str
    slug: Optional[str] = None
    description: Optional[str] = None
    definition: dict
    is_shared: bool = False
    show_in_sidebar: bool = True
    user: Optional[str] = None


@router.post("/reports")
def ar_save(req: SaveReq):
    name = str(req.name or "").strip()
    if not name:
        raise HTTPException(400, "Report name is required")
    slug = _slugify(req.slug or name)
    if not _SLUG_RE.match(slug):
        raise HTTPException(400, f"URL '{slug}' must be 2-61 of a-z, 0-9 and '-'")
    user = _who(req.user)
    defn = clean_def(req.definition)
    conn = base._conn()
    try:
        cur = conn.cursor()
        _ensure(cur)
        cur.execute(f"SELECT REPORT_ID FROM {DEF_TBL} WHERE IS_DELETED = FALSE AND SLUG = {base._q(slug)}")
        if [r[0] for r in cur.fetchall() if r[0] != req.report_id]:
            raise HTTPException(409, f"Another Allocation report already uses the URL '{slug}'")
        dj = base._q(json.dumps(defn))
        old_slug = None
        if req.report_id:
            cur.execute(f"SELECT CREATED_BY, SLUG FROM {DEF_TBL} WHERE REPORT_ID = {base._q(req.report_id)} "
                        f"AND IS_DELETED = FALSE")
            r = cur.fetchone()
            if not r:
                raise HTTPException(404, "Report not found")
            if not _may_edit(r[0], user):
                raise HTTPException(403, f"Only {r[0]} can edit this report - Duplicate it to make your own")
            old_slug = r[1]
            cur.execute(f"""UPDATE {DEF_TBL} SET SLUG = {base._q(slug)}, NAME = {base._q(name)},
                               DESCRIPTION = {base._q(req.description or '')}, DEF_JSON = PARSE_JSON({dj}),
                               IS_SHARED = {bool(req.is_shared)}, SHOW_IN_SIDEBAR = {bool(req.show_in_sidebar)},
                               UPDATED_BY = {base._q(user)}, UPDATED_AT = {_now()}
                             WHERE REPORT_ID = {base._q(req.report_id)}""")
            rid = req.report_id
        else:
            rid = uuid.uuid4().hex
            cur.execute(f"""INSERT INTO {DEF_TBL} (REPORT_ID, SLUG, NAME, DESCRIPTION, DEF_JSON, IS_SHARED,
                               SHOW_IN_SIDEBAR, CREATED_BY, CREATED_AT, UPDATED_BY, UPDATED_AT, IS_DELETED)
                            SELECT {base._q(rid)}, {base._q(slug)}, {base._q(name)},
                                   {base._q(req.description or '')}, PARSE_JSON({dj}), {bool(req.is_shared)},
                                   {bool(req.show_in_sidebar)}, {base._q(user)}, {_now()}, {base._q(user)},
                                   {_now()}, FALSE""")
        cur.execute(f"SELECT {_COLS} FROM {DEF_TBL} WHERE REPORT_ID = {base._q(rid)}")
        row = _row(cur.fetchone())
        view, err = _publish(cur, slug, defn)
        if view and old_slug and old_slug != slug:
            _drop_view(cur, old_slug)
        return {"report": row, "view": view, "viewError": err}
    finally:
        conn.close()


@router.delete("/reports/{report_id}")
def ar_delete(report_id: str, user: Optional[str] = None):
    conn = base._conn()
    try:
        cur = conn.cursor()
        _ensure(cur)
        cur.execute(f"SELECT CREATED_BY, SLUG FROM {DEF_TBL} WHERE REPORT_ID = {base._q(report_id)} "
                    f"AND IS_DELETED = FALSE")
        r = cur.fetchone()
        if not r:
            raise HTTPException(404, "Report not found")
        if not _may_edit(r[0], _who(user)):
            raise HTTPException(403, f"Only {r[0]} can delete this report")
        cur.execute(f"UPDATE {DEF_TBL} SET IS_DELETED = TRUE, UPDATED_BY = {base._q(_who(user))}, "
                    f"UPDATED_AT = {_now()} WHERE REPORT_ID = {base._q(report_id)}")
        _drop_view(cur, r[1])
        return {"ok": True}
    finally:
        conn.close()


@router.get("/defs")
def ar_defs(slugs: str = ""):
    """Definitions by URL, for a caller with no user (the Dump Scheduler)."""
    want = [s.strip().lower() for s in str(slugs or "").split(",") if s.strip()][:100]
    if not want:
        return {"reports": []}
    conn = base._conn()
    try:
        cur = conn.cursor()
        _ensure(cur)
        cur.execute(f"SELECT {_COLS} FROM {DEF_TBL} WHERE IS_DELETED = FALSE "
                    f"AND SLUG IN ({', '.join(base._q(s) for s in want)})")
        got = {r[1]: _row(r) for r in cur.fetchall()}
    finally:
        conn.close()
    return {"reports": [got[s] for s in want if s in got]}
