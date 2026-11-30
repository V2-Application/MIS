"""
Snowflake "Store Floor REV-SUBDIVISION" — read-only ROLL-UP report (mounted at /sf-flr-rev-subdivision).

Sibling of sf_flr_revdiv.py. Like it, this level does NOT run a coarsened AUTO-GANDOLA engine;
it is a pure aggregation VIEW that rolls the LATEST saved Snowflake maj-cat D-Weekly plan
(ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED_WK, grain FY×WK×ST_CD×MAJ_CAT) UP to grain
**ST_CD × FLR × REV-SUBDIV**, driven by the client's per-column recipe (WK16 xlsb row-2 tags):

  • SAME AS MAJ-CAT  → dimension / store-floor attribute carried up  (MAX; group keys stay keys)
  • SUMUP ST-FLR-DIV → summed bottom-up to the grain                 (SUM)
  • ALGO             → ratio/derived column recomputed at the grain  (from the summed inputs)
  • (blank)          → hidden

REV-SUBDIV is the derived revised sub-division (same rule as sf_gandola._report_spec's rev_sub_div):
    SEG='GM'  →  (DIV='LS' ? DIV : SEG)   ;   otherwise  SUB_DIV
(Only the ELSE arm differs from REV-DIV: SUB_DIV instead of DIV.)
Bookfold (NRML / BOOK-FOLD) is COLLAPSED — one row per ST_CD × FLR × REV-SUBDIV.

ST-DIV FIX caveat: the base plan has only a per-DIV constant `ST_DIV_FIX` (there is no
`ST_SUB_DIV_FIX`). At REV-SUBDIV grain one DIV contains many SUB_DIVs, so the two-stage
MAX-per-DIV → SUM-across-DIV aggregation surfaces each row's PARENT-DIV fixture value,
REPEATED on every subdiv row that shares that DIV. It is a per-DIV reference figure here,
NOT additive across subdiv rows. All other columns are SUM (additive) or MAX (constant),
which stay correct under the two-stage aggregation.
"""
import csv
import io
import os
import re
import tempfile
import logging

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse, FileResponse
from pydantic import BaseModel
from typing import Optional

from ..worker.auto_gandola_sf import get_sf_connection, SAVED, PFX, SF_SCHEMA
from .sf_gandola import sf_params as _sf_params, _saved_latest_src, M_TBL, CAL_TBL, _obj_exists, DB_TBL
from . import sf_rollup_store as _store

logger = logging.getLogger(__name__)
router = APIRouter()

_FILT_SAFE = re.compile(r"^[A-Za-z0-9_\-\.&/() ]+$")


def _san(vals):
    return [str(v).strip() for v in (vals or []) if str(v).strip() and _FILT_SAFE.match(str(v).strip())]


def _q(v):
    return "'" + str(v).replace("\\", "\\\\").replace("'", "''") + "'"


# REV-SUBDIV rule — identical to sf_gandola._report_spec's rev_sub_div (bare column names, no A. alias).
_GM = "CASE WHEN DIV='LS' THEN DIV ELSE SEG END"
_REV_SUB_DIV = f"CASE WHEN SEG='GM' THEN ({_GM}) ELSE SUB_DIV END"

# ── family prefixes: (engine prefix in the base plan, output label prefix) ──
_FAMS = [("LW", "LW"), ("LW4", "LW4"), ("STW", "STW"), ("LY_SSN", "LYSP_SSN"), ("LYSP_WK", "LYSP_WK")]
# The revised-fix output label per family (matches the WK16 file row-2 names exactly).
_FAM_REV = {"LW": "LW_REVISED_FIX", "LW4": "LW4_REVISED_FIX", "STW": "STW_F_ST_FIX",
            "LY_SSN": "LYSP_SSN_REVISED_FIX", "LYSP_WK": "LYSP_WK_REVISED_FIX"}
_FAM_SUM = ["AVG_STK_Q", "AVG_STK_V", "AVG_SALE_Q", "AVG_SALE_V", "AVG_GM_V", "STK_BASE_FIX"]
_FAM_MAX = ["ST_FLR_GP_PSF"]                                   # floor-wide GP-PSF (constant per floor)

# Non-family raw columns and how they aggregate.
_MAX_TEXT = ["ST_NM", "SEG", "DIV", "BK_FLD_STATUS", "DIMAPUR_MODEL_STORES"]
_MAX_NUM = ["ST_FIX", "ST_AREA_SQ_FT", "ST_INSTALLED_FIX", "ST_C_ART_FIX", "ST_B_SZ_FIX",
            "ST_FLR_FIX", "APF"]
_SUM_NUM = ["FINAL_NAT_MODEL", "FINAL_ST_MODEL_FIX", "FINAL_FIX_ROUNDOFF", "DISPLAY_STK",
            "FINAL_FIX_ROUNDOFF_WO_CAP", "DISPLAY_STK_WO_CAP"]
_DIVSUM_NUM = ["ST_DIV_FIX"]                                   # MAX per DIV (lvl1) → SUM across DIVs (lvl2)


def _saved_col_set(conn):
    try:
        cur = conn.cursor()
        cur.execute("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS "
                    "WHERE TABLE_SCHEMA=%s AND TABLE_NAME=%s", (SF_SCHEMA, SAVED))
        return {r[0].upper() for r in cur.fetchall()}
    except Exception:
        return set()


def _base_where(filters):
    """Filter predicate injected into _saved_latest_src's inner WHERE. Returns a BARE boolean
    expression (no leading AND) — _saved_latest_src wraps it as ` AND (<expr>)`."""
    f = filters or {}
    preds = []
    st = _san(f.get("st_cds"))
    if st:
        preds.append("ST_CD IN (" + ",".join(_q(v) for v in st) + ")")
    seg = _san(f.get("segs"))
    if seg:
        preds.append("SEG IN (" + ",".join(_q(v) for v in seg) + ")")
    div = _san(f.get("divs"))
    if div:
        preds.append("DIV IN (" + ",".join(_q(v) for v in div) + ")")
    states = _san(f.get("states"))
    if states:
        preds.append(f"ST_CD IN (SELECT ST_CD FROM {M_TBL} WHERE STATE IN (" + ",".join(_q(v) for v in states) + "))")
    statuses = _san(f.get("statuses"))
    if statuses:
        preds.append(f"ST_CD IN (SELECT ST_CD FROM {M_TBL} WHERE STATUS IN (" + ",".join(_q(v) for v in statuses) + "))")
    return " AND ".join(preds)


def _agg_core(conn, fy, weeks, filters=None, extra_where=""):
    """Build the WITH…SELECT that produces the rolled-up ST×FLR×REV-SUBDIV rows (no ORDER/LIMIT).
    Returns (sql_core, labels)."""
    have = _saved_col_set(conn)

    def gnum(c):  # numeric raw col, guarded (0 when absent from an old snapshot)
        return f"NVL({c},0)" if (not have or c.upper() in have) else "0"

    def gtxt(c):
        return c if (not have or c.upper() in have) else "NULL"

    _preds = [w for w in (_base_where(filters), (extra_where or "").strip()) if w]
    src = _saved_latest_src(fy, weeks, " AND ".join(_preds))

    # ── base: only the columns we need, guarded, with derived REV_SUB_DIV ──
    # DIV is still projected (needed for the per-DIV ST_DIV_FIX two-stage aggregation); SUB_DIV is
    # read directly by the _REV_SUB_DIV CASE from {src} A (SELECT * exposes it), no separate projection.
    base_cols = ["FY_YEAR", "FY_WEEK", "A.ST_CD AS ST_CD", "NVL(FLR,'NA') AS FLR",
                 f"({_REV_SUB_DIV}) AS REV_SUB_DIV", "DIV", "SEG"]
    for c in _MAX_TEXT:
        if c in ("SEG", "DIV"):
            continue
        base_cols.append(f"{gtxt(c)} AS {c}")
    for c in _MAX_NUM + _SUM_NUM + _DIVSUM_NUM:
        base_cols.append(f"{gnum(c)} AS {c}")
    for p, _rp in _FAMS:
        for s in _FAM_SUM + _FAM_MAX:
            base_cols.append(f"{gnum(f'{p}_{s}')} AS {p}_{s}")

    # ── display-budget (BGT FIX / BGT DISP-Q): NOT stored in the saved plan, so joined here per
    # maj-cat from DB_TBL and week-picked on this row's FY_WEEK (same source as sf_gandola._report_spec).
    # Additive per maj-cat → summed up through lvl1/lvl2 to the ST×FLR×REV-SUBDIV grain. Missing table → 0.
    _fy_l = str(fy)
    _fy_s = f"{_fy_l[:4]}-{_fy_l[-2:]}" if re.match(r"^\d{4}-\d{4}$", _fy_l) else _fy_l
    _fy_in = f"'{_fy_l}','{_fy_s}'"
    def _wk_pick(alias, suffix):
        branches = " ".join(f"WHEN {w} THEN {alias}.WK_{w}_{suffix}" for w in range(1, 54))
        return f"NVL(CASE A.FY_WEEK {branches} END, 0)"
    if _obj_exists(conn, DB_TBL):
        db_join = (f"LEFT JOIN {DB_TBL} DB ON TRIM(DB.ST_CD)=A.ST_CD AND TRIM(DB.MAJ_CAT)=A.MAJ_CAT "
                   f"AND TRIM(DB.FY) IN ({_fy_in})")
        _bgt_fix, _bgt_disp_q = _wk_pick("DB", "BGT_FIX"), _wk_pick("DB", "BGT_DISP_Q")
    else:
        db_join, _bgt_fix, _bgt_disp_q = "", "0", "0"
    base_cols.append(f"{_bgt_fix} AS BGT_FIX")
    base_cols.append(f"{_bgt_disp_q} AS BGT_DISP_Q")
    base = f"SELECT {', '.join(base_cols)} FROM {src} A {db_join}"

    # ── lvl1: group by …, REV_SUB_DIV, DIV (keeps DIV so ST_DIV_FIX aggregates per DIV) ──
    def _maxes():
        cols = [f"MAX({c}) AS {c}" for c in _MAX_TEXT if c != "DIV"]  # DIV is a group key at lvl1
        cols += [f"MAX({c}) AS {c}" for c in _MAX_NUM]
        for p, _rp in _FAMS:
            cols += [f"MAX({p}_{s}) AS {p}_{s}" for s in _FAM_MAX]
        return cols

    def _sums(agg="SUM"):
        cols = [f"SUM({c}) AS {c}" for c in _SUM_NUM]
        cols += ["SUM(BGT_FIX) AS BGT_FIX", "SUM(BGT_DISP_Q) AS BGT_DISP_Q"]  # budget: additive per maj-cat
        for p, _rp in _FAMS:
            cols += [f"SUM({p}_{s}) AS {p}_{s}" for s in _FAM_SUM]
        return cols

    lvl1_cols = (["FY_YEAR", "FY_WEEK", "ST_CD", "FLR", "REV_SUB_DIV", "DIV"]
                 + _maxes()
                 + [f"MAX({c}) AS {c}" for c in _DIVSUM_NUM]      # constant per DIV → MAX
                 + _sums())
    lvl1 = (f"SELECT {', '.join(lvl1_cols)} FROM base "
            f"GROUP BY FY_YEAR, FY_WEEK, ST_CD, FLR, REV_SUB_DIV, DIV")

    # ── lvl2: collapse DIV → SUM the per-DIV ST_DIV_FIX; everything else SUM/MAX again ──
    lvl2_cols = (["FY_YEAR", "FY_WEEK", "ST_CD", "FLR", "REV_SUB_DIV", "MAX(DIV) AS DIV"]
                 + _maxes()
                 + [f"SUM({c}) AS {c}" for c in _DIVSUM_NUM]      # sum across the distinct DIVs
                 + _sums())
    lvl2 = (f"SELECT {', '.join(lvl2_cols)} FROM lvl1 "
            f"GROUP BY FY_YEAR, FY_WEEK, ST_CD, FLR, REV_SUB_DIV")

    # ── calc: recompute the ALGO ratio columns from the summed inputs ──
    calc_extra = []
    for p, _rp in _FAMS:
        # STR = STK_V / (SALE_V − GM_V)   (guarded, ≥0 denominator)
        calc_extra.append(
            f"NVL({p}_AVG_STK_V / NULLIF(CASE WHEN ({p}_AVG_SALE_V - {p}_AVG_GM_V) > 0 "
            f"THEN ({p}_AVG_SALE_V - {p}_AVG_GM_V) ELSE 0 END, 0), 0) AS {p}_STR_C")
        # GP-PSF at rev-subdiv = GM_V / (STK_BASE_FIX × APF);  ACH% = GP-PSF ÷ floor GP-PSF
        _achc = (f"NVL(({p}_AVG_GM_V / NULLIF({p}_STK_BASE_FIX * NULLIF(APF,0), 0)) "
                 f"/ NULLIF({p}_ST_FLR_GP_PSF, 0), 0)")
        calc_extra.append(f"{_achc} AS {p}_ACH_C")
        # revised fix (F_ST_FIX) = STK_BASE_FIX × ACH%
        calc_extra.append(f"({p}_STK_BASE_FIX * {_achc}) AS {p}_FFIX_C")
    calc = f"SELECT lvl2.*, {', '.join(calc_extra)} FROM lvl2"

    # ── final: labels + windowed AUTO_CONTRIBUTION / ST-FLR BALANCE + master/calendar joins ──
    has_m = _obj_exists(conn, PFX + "ST_MASTER")
    has_cal = _obj_exists(conn, CAL_TBL)
    if has_cal:
        cal = (f"LEFT JOIN (SELECT FY, FY_FY_WK, MIN(FY_WK_ST_DT) AS WK_STRT, MAX(FY_WK_END_DT) AS WK_END "
               f"FROM {CAL_TBL} GROUP BY FY, FY_FY_WK) B "
               f"ON B.FY_FY_WK=C.FY_WEEK AND B.FY=CONCAT(LEFT(C.FY_YEAR,4),'-',RIGHT(C.FY_YEAR,2))")
        wk_strt, wk_end = "B.WK_STRT", "B.WK_END"
    else:
        cal, wk_strt, wk_end = "", "CAST(NULL AS DATE)", "CAST(NULL AS DATE)"
    m_join = f"LEFT JOIN {M_TBL} M ON M.ST_CD=C.ST_CD" if has_m else ""
    cluster = "M.CLUSTER" if has_m else "CAST(NULL AS VARCHAR)"
    rdc_cd = "M.RDC_CD" if has_m else "CAST(NULL AS VARCHAR)"
    rdc_nm = "M.RDC_NM" if has_m else "CAST(NULL AS VARCHAR)"
    ref_st = "M.REF_ST_CD" if has_m else "CAST(NULL AS VARCHAR)"
    status = "M.STATUS" if has_m else "CAST(NULL AS VARCHAR)"

    def col(expr, label):
        return f'{expr} AS "{label}"'

    sel = [
        col("C.FY_YEAR", "FY_YEAR"), col("C.FY_WEEK", "FY_WEEK"),
        col(wk_strt, "WK_STRT"), col(wk_end, "WK_END"),
        col("C.ST_CD", "ST_CD"), col("C.ST_NM", "ST_NM"),
        col(cluster, "CLUSTER"), col(rdc_cd, "RDC_CD"), col(rdc_nm, "RDC_NM"),
        col(ref_st, "REF_ST_CD"), col(status, "STATUS"),
        # DIV is NOT emitted (ambiguous for GM-collapsed rows), but the derived REV-DIV (parent of the
        # subdiv) IS shown alongside REV SUB-DIV. REV-DIV is functionally constant within each
        # REV-SUBDIV group, recomputed here from the carried SEG/DIV (same rule as sf_flr_revdiv).
        col("C.FLR", "FLR"), col("C.SEG", "SEG"),
        col("CASE WHEN C.SEG='GM' THEN (CASE WHEN C.DIV='LS' THEN C.DIV ELSE C.SEG END) ELSE C.DIV END", "REV-DIV"),
        col("C.REV_SUB_DIV", "REV SUB-DIV"),
        col("C.BK_FLD_STATUS", "BK_FLD_STATUS"),
        col("C.ST_FIX", "ST_FIX"), col("C.ST_AREA_SQ_FT", "ST_AREA_SQ_FT"),
        col("C.ST_INSTALLED_FIX", "ST-INSTALLED FIX"), col("C.ST_C_ART_FIX", "ST C-ART FIX"),
        col("C.ST_B_SZ_FIX", "ST B-SZ FIX"), col("C.ST_FLR_FIX", "ST_FLR / REM_FIX"),
        col("C.APF", "APF"), col("C.DIMAPUR_MODEL_STORES", "DIMAPUR MODEL STORES"),
        col("C.FINAL_NAT_MODEL", "FINAL NAT MODEL"), col("C.ST_DIV_FIX", "ST-DIV FIX"),
        col("C.FINAL_ST_MODEL_FIX", "FINAL_ST_MODEL_FIX"),
        col("(C.ST_FLR_FIX - SUM(C.FINAL_ST_MODEL_FIX) OVER (PARTITION BY C.ST_CD, C.FLR))", "ST-FLR BALANCE"),
    ]
    for p, rp in _FAMS:
        sel += [
            col(f"C.{p}_AVG_STK_Q", f"{rp}_AVG_STK_Q"), col(f"C.{p}_AVG_STK_V", f"{rp}_AVG_STK_V"),
            col(f"C.{p}_AVG_SALE_Q", f"{rp}_AVG_SALE_Q"), col(f"C.{p}_AVG_SALE_V", f"{rp}_AVG_SALE_V"),
            col(f"C.{p}_STK_BASE_FIX", f"{rp}_STK_BASE_FIX"), col(f"C.{p}_STR_C", f"{rp}_STR"),
            col(f"C.{p}_ACH_C", f"{rp}_ST_FLR_ACH_PCT"), col(f"C.{p}_FFIX_C", _FAM_REV[p]),
            col(f"NVL(C.{p}_FFIX_C / NULLIF(SUM(C.{p}_FFIX_C) OVER (PARTITION BY C.ST_CD, C.FLR),0),0)",
                f"{rp}_AUTO_CONTRIBUTION_FIX"),
        ]
    sel += [
        col("C.FINAL_FIX_ROUNDOFF_WO_CAP", "FINAL_FIX_ROUNDOFF W/O CAP"),
        col("C.DISPLAY_STK_WO_CAP", "DISPLAY_STK W/O CAP"),
        col("C.FINAL_FIX_ROUNDOFF", "FINAL_FIX_ROUNDOFF"), col("C.DISPLAY_STK", "DISPLAY_STK"),
        col("C.BGT_FIX", "BGT FIX"), col("C.BGT_DISP_Q", "BGT DISP-Q"),
    ]
    labels = [s.rsplit(' AS "', 1)[1][:-1] for s in sel]
    sql_core = (f"WITH base AS ({base}), lvl1 AS ({lvl1}), lvl2 AS ({lvl2}), calc AS ({calc}) "
                f"SELECT {', '.join(sel)} FROM calc C {m_join} {cal}")
    return sql_core, labels


_ORDER = 'ORDER BY C.ST_CD, C.FLR, C.REV_SUB_DIV'


# ── Generate & store (ST_FLR_REV_SUB_DIV_PLAN_WK) ─────────────────────────
# The roll-up above is minutes of Snowflake work per read, so it can be materialised once per
# FY+week into its own table and read back from there (`source:'table'`). See sf_rollup_store.py.
STORE = _store.RollupStore(
    slug="flr_rev_subdivision", label="Store Floor REV-Subdivision",
    table=PFX + "ST_FLR_REV_SUB_DIV_PLAN_WK",
    live=lambda conn, fy, weeks, filters, extra_where, view: _agg_core(
        conn, fy, weeks, filters=filters, extra_where=extra_where),
    live_order=_ORDER, table_order='ORDER BY C."ST_CD", C."FLR", C."REV SUB-DIV"', key="week")
_store.mount(router, STORE)


# ── request models ──────────────────────────────────────────────────────────────
class ResultReq(BaseModel):
    fy: str
    weeks: Optional[list] = None
    session_id: Optional[str] = None
    page: int = 1
    limit: int = 2000
    view: Optional[str] = "plan"
    filters: Optional[dict] = None
    col_filters: Optional[dict] = None
    source: Optional[str] = None          # 'table' → read the generated table; default = live


class ExportReq(BaseModel):
    fy: str
    weeks: Optional[list] = None
    session_id: Optional[str] = None
    split_dim: Optional[str] = None
    view: Optional[str] = "plan"
    filters: Optional[dict] = None
    source: Optional[str] = None


def _resolve(conn, req, extra_where=""):
    """Live aggregation or a read of the generated table, per req.source (see sf_rollup_store)."""
    return STORE.resolve(conn, req.fy, req.weeks, filters=req.filters,
                         extra_where=extra_where, source=req.source)


def _need_core(R):
    if R.not_generated:
        raise HTTPException(400, R.meta.get("reason") or "nothing generated for this selection")
    return R


# ── routes ──────────────────────────────────────────────────────────────────────
@router.get("/params")
def params():
    return _sf_params()


@router.post("/result")
def result(req: ResultReq):
    if not req.fy:
        raise HTTPException(400, "fy is required")
    limit = max(1, min(int(req.limit or 2000), 5000))
    page = max(1, int(req.page or 1))
    offset = (page - 1) * limit
    conn = get_sf_connection()
    try:
        R = _resolve(conn, req)
        if R.not_generated:
            return {"columns": R.labels, "rows": [], "total": 0, "page": page, "shown": 0,
                    **R.meta, **STORE.provenance(conn, req.fy)}
        cur = conn.cursor()
        cur.execute(f"{R.core} {R.order} LIMIT {limit} OFFSET {offset}")
        rows = [list(r) for r in cur.fetchall()]
        total = cur.execute(f"SELECT COUNT(*) FROM ({R.core}) t").fetchone()[0]
        meta = dict(R.meta)
        if R.from_table:
            meta.update(STORE.provenance(conn, req.fy, R.where))
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(502, f"sf-flr-rev-subdivision result failed: {e}")
    finally:
        conn.close()
    return {"columns": R.labels, "rows": rows, "total": total, "page": page,
            "shown": len(rows), **meta}


def _stream_csv(sql):
    def _gen():
        conn = get_sf_connection()
        try:
            cur = conn.cursor()
            cur.execute(sql)
            cols = [c[0] for c in cur.description]
            buf = io.StringIO(); w = csv.writer(buf)
            w.writerow(cols); yield buf.getvalue(); buf.seek(0); buf.truncate(0)
            while True:
                batch = cur.fetchmany(2000)
                if not batch:
                    break
                for r in batch:
                    w.writerow(["" if v is None else v for v in r])
                yield buf.getvalue(); buf.seek(0); buf.truncate(0)
        finally:
            conn.close()
    return _gen


@router.post("/result-export")
def result_export(req: ExportReq):
    if not req.fy:
        raise HTTPException(400, "fy is required")
    conn = get_sf_connection()
    try:
        R = _need_core(_resolve(conn, req))
        sql = f"{R.core} {R.order}"
    finally:
        conn.close()
    fn = f"sf_store_flr_rev_subdivision_plan_{req.fy}.csv"
    return StreamingResponse(_stream_csv(sql)(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{fn}"'})


@router.post("/result-export-xlsx")
def result_export_xlsx(req: ExportReq):
    if not req.fy:
        raise HTTPException(400, "fy is required")
    from openpyxl import Workbook
    conn = get_sf_connection()
    tmp = tempfile.NamedTemporaryFile(prefix="sf_flr_rev_subdivision_", suffix=".xlsx", delete=False)
    tmp.close()
    try:
        R = _need_core(_resolve(conn, req))
        cur = conn.cursor()
        cur.execute(f"{R.core} {R.order}")
        cols = [c[0] for c in cur.description]
        wb = Workbook(write_only=True); ws = wb.create_sheet("Data1")
        ws.append(cols)
        while True:
            batch = cur.fetchmany(4000)
            if not batch:
                break
            for r in batch:
                ws.append(["" if v is None else v for v in r])
        wb.save(tmp.name)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(502, f"sf-flr-rev-subdivision xlsx failed: {e}")
    finally:
        conn.close()
    fn = f"sf_store_flr_rev_subdivision_plan_{req.fy}.xlsx"
    return FileResponse(tmp.name, filename=fn,
                        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        background=_cleanup_bg(tmp.name))


@router.post("/result-split-export")
def result_split_export(req: ExportReq):
    """ZIP of one CSV per RDC (split_dim='rdc') or per CLUSTER (split_dim='cluster')."""
    import zipfile
    if not req.fy:
        raise HTTPException(400, "fy is required")
    dim = (req.split_dim or "rdc").lower()
    split_col = "RDC_CD" if dim == "rdc" else "CLUSTER"
    conn = get_sf_connection()
    tmp = tempfile.NamedTemporaryFile(prefix=f"sf_flr_rev_subdivision_{dim}_", suffix=".zip", delete=False)
    tmp.close()
    try:
        cur = conn.cursor()
        cur.execute(f"SELECT DISTINCT NVL(TRIM({split_col}),'NA') FROM {M_TBL} "
                    f"WHERE {split_col} IS NOT NULL ORDER BY 1")
        vals = [str(r[0]) for r in cur.fetchall() if r[0] is not None] or ["NA"]
        with zipfile.ZipFile(tmp.name, "w", zipfile.ZIP_DEFLATED) as zf:
            for v in vals:
                ew = f"ST_CD IN (SELECT ST_CD FROM {M_TBL} WHERE NVL(TRIM({split_col}),'NA')={_q(v)})"
                R = _need_core(_resolve(conn, req, extra_where=ew))
                cur.execute(f"{R.core} {R.order}")
                cols = [c[0] for c in cur.description]
                rows = cur.fetchall()
                if not rows:
                    continue
                buf = io.StringIO(); w = csv.writer(buf); w.writerow(cols)
                for r in rows:
                    w.writerow(["" if x is None else x for x in r])
                safe = re.sub(r"[^A-Za-z0-9_\-]", "_", v) or "NA"
                zf.writestr(f"sf_store_flr_rev_subdivision_{dim}_{safe}_{req.fy}.csv", buf.getvalue())
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(502, f"sf-flr-rev-subdivision split failed: {e}")
    finally:
        conn.close()
    fn = f"sf_store_flr_rev_subdivision_{dim}_split_{req.fy}.zip"
    return FileResponse(tmp.name, filename=fn, media_type="application/zip",
                        background=_cleanup_bg(tmp.name))


def _cleanup_bg(path):
    from starlette.background import BackgroundTask

    def _rm():
        try:
            os.unlink(path)
        except Exception:
            pass
    return BackgroundTask(_rm)
