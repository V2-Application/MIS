"""
Snowflake D-Weekly — Sub-Level Plan (mounted at /sf-sublevel).

Distributes the LATEST saved Snowflake D-Weekly plan (store × floor × maj-cat) across a
sub-level dimension using an uploaded contribution table. Each sub-level has its own
ST_MAJ_CAT_<SUB>_CONT table (ST_CD × MAJ_CAT × SUB_VALUE × CONT, CONT summing to
1.0 per store×maj-cat). The demand measures (FINAL SALE-Q / SALE_QTY_PD / DISPLAY_STK plus
the week-wise budgets) are multiplied by CONT to give the sub-level plan; the store×maj-cat
totals are carried alongside as BASE_* for reference.

The live view is a read-only join over the same SAVED snapshot the Report/Gap pages read.

**Generate** (the persisted output) writes each sub-level into its OWN single table
ST_MAJ_CAT_<SUB>_PLAN — no snapshots / SESSION_IDs. A generate is a plain
DELETE (this FY + the selected weeks) + INSERT ... SELECT, so re-running a week replaces
that week in place and leaves the rest of the FY alone. Runs as a background job (one level
at a time) because a full-FY generate across 8 levels is minutes of Snowflake work.

The older SESSION_ID snapshot table (ST_MAJ_CAT_SUBLEVEL_SAVED_WK + SAVE_LOG) and its
/save /saved-* endpoints are kept for backwards compatibility but are no longer used by the UI.
The store×maj-cat CONT is applied to every floor row (grain kept).
"""
import re
import time
import uuid
import logging
import threading
from datetime import datetime
from typing import Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..worker.auto_gandola_sf import get_sf_connection, ensure_tables, PFX
from .sf_gandola import (
    M_TBL, CAL_TBL, SB_TBL, DB_TBL,
    _saved_latest_src, _rdc_clause, _cluster_clause, build_grid_filter,
    _obj_exists, _stream_csv, _q, _sid,
)

logger = logging.getLogger(__name__)
router = APIRouter()

# slug → (contribution table, display label). SUB_VALUE holds the sub-level dimension value.
LEVELS = {
    "fabric_2":        (PFX + "ST_MAJ_CAT_FABRIC_2_CONT",        "FABRIC_2"),
    "fit":             (PFX + "ST_MAJ_CAT_FIT_CONT",             "FIT"),
    "sz":              (PFX + "ST_MAJ_CAT_SZ_CONT",              "SZ"),
    "vnd":             (PFX + "ST_MAJ_CAT_VND_CONT",             "M_VND_CD"),
    "clr":             (PFX + "ST_MAJ_CAT_CLR_CONT",             "CLR"),
    "fab_main_mvgr_1": (PFX + "ST_MAJ_CAT_FAB_MAIN_MVGR_1_CONT", "FAB_MAIN MVGR_1"),
    "fab_main_mvgr_2": (PFX + "ST_MAJ_CAT_FAB_MAIN_MVGR_2_CONT", "FAB_MAIN MVGR_2"),
    "seg":             (PFX + "ST_MAJ_CAT_SEG_CONT",             "SEG"),
}
_LABEL_TO_KEY = {lbl: k for k, (_t, lbl) in LEVELS.items()}

# Saved snapshot + save-log (fixed schema; the sub-level value is normalised to SUB_VALUE).
SAVED = PFX + "ST_MAJ_CAT_SUBLEVEL_SAVED_WK"
SAVE_LOG = PFX + "SUBLEVEL_SAVE_LOG_WK"

# Ordered output columns shared by the live view, the save, and the saved-read:
#   (save_col, display_label, snowflake_type)  — display_label matches the live-view grid header;
#   for the SUB_VALUE column the display header is the level's label (filled in at runtime).
_COLS = [
    ("FY_YEAR",           "FY_YEAR",            "VARCHAR(20)"),
    ("FY_WEEK",           "FY_WEEK",            "NUMBER"),
    ("WK_STRT",           "WK_STRT",            "DATE"),
    ("WK_END",            "WK_END",             "DATE"),
    ("ST_CD",             "ST_CD",              "VARCHAR(50)"),
    ("ST_NM",             "ST_NM",              "VARCHAR(200)"),
    ("CLUSTER",           "CLUSTER",            "VARCHAR(50)"),
    ("RDC_CD",            "RDC_CD",             "VARCHAR(50)"),
    ("RDC_NM",            "RDC_NM",             "VARCHAR(100)"),
    ("STATUS",            "STATUS",             "VARCHAR(50)"),
    ("FLR",               "FLR",                "VARCHAR(50)"),
    ("SEG",               "SEG",                "VARCHAR(100)"),
    ("DIV",               "DIV",                "VARCHAR(100)"),
    ("SUB_DIV",           "SUB_DIV",            "VARCHAR(100)"),
    ("MAJ_CAT",           "MAJ_CAT",            "VARCHAR(100)"),
    ("SSN",               "SSN",                "VARCHAR(100)"),
    ("BK_FLD_STATUS",     "BK_FLD_STATUS",      "VARCHAR(50)"),
    ("SUB_LEVEL",         "SUB_LEVEL",          "VARCHAR(40)"),
    ("SUB_VALUE",         None,                 "VARCHAR(200)"),   # display header = level label
    ("CONT_PCT",          "CONT%",              "NUMBER(18,10)"),
    ("BASE_FINAL_SALE_Q", "BASE FINAL SALE-Q",  "NUMBER(18,4)"),
    ("FINAL_SALE_Q",      "FINAL SALE-Q",       "NUMBER(18,4)"),
    ("SALE_QTY_PD",       "SALE_QTY_PD",        "NUMBER(18,4)"),
    ("BASE_DISPLAY_STK",  "BASE DISPLAY_STK",   "NUMBER(18,4)"),
    ("DISPLAY_STK",       "DISPLAY_STK",        "NUMBER(18,4)"),
    ("BGT_SALE_Q",        "BGT SALE-Q",         "NUMBER(18,4)"),
    ("BGT_SALE_V",        "BGT SALE-V",         "NUMBER(18,4)"),
    ("BGT_DISP_Q",        "BGT DISP-Q",         "NUMBER(18,4)"),
]


def _level_cfg(level):
    cfg = LEVELS.get(str(level or "").strip().lower())
    if not cfg:
        raise HTTPException(400, f"Unknown sub-level '{level}'. Valid: {', '.join(LEVELS)}")
    return cfg


class SubLevelReq(BaseModel):
    level: Optional[str] = None
    levels: Optional[list] = None          # generate only: several levels (or ["all"]) in one job
    fy: str
    week: Optional[int] = None
    weeks: Optional[list] = None
    rdcs: Optional[list] = None
    limit: int = 5000
    filters: Optional[dict] = None
    saved_by: Optional[str] = None


class SavedResultReq(BaseModel):
    session_id: str
    limit: int = 5000


class SavedDeleteReq(BaseModel):
    ids: Optional[list] = None


def _weeks_of(req):
    ws = [int(w) for w in (req.weeks or []) if str(w).strip() != ""]
    if not ws and getattr(req, "week", None) is not None:
        ws = [int(req.week)]
    return sorted(set(ws))


def _qa(label):
    return '"' + label.replace('"', '""') + '"'


_DISP_LABELS = {d for _s, d, _t in _COLS if d}


def _sub_header(label):
    """Grid/CSV header for the SUB_VALUE column = the level's label — except SEG, whose label
    collides with the SEG dimension column and would give the grid two same-named columns."""
    return f"{label} (SUB-LEVEL)" if label in _DISP_LABELS else label


@router.get("/levels")
def sf_sublevel_levels():
    """The 8 sub-levels for the dropdown (key + display label + the tables behind them)."""
    return {"levels": [{"key": k, "label": lbl, "cont_table": t, "plan_table": plan_table(k)}
                       for k, (t, lbl) in LEVELS.items()]}


def _plan_parts(conn, level, fy):
    """Runtime joins + the live-view expression per save-column, for one level/FY."""
    tbl, label = _level_cfg(level)
    fy_l = str(fy)
    fy_s = f"{fy_l[:4]}-{fy_l[-2:]}" if re.match(r"^\d{4}-\d{4}$", fy_l) else fy_l
    fy_in = f"'{fy_l}','{fy_s}'"

    has_cal = _obj_exists(conn, CAL_TBL)
    if has_cal:
        cal = (f"LEFT JOIN (SELECT FY, FY_FY_WK, MIN(FY_WK_ST_DT) AS WK_STRT, MAX(FY_WK_END_DT) AS WK_END "
               f"FROM {CAL_TBL} GROUP BY FY, FY_FY_WK) B "
               "ON B.FY_FY_WK=A.FY_WEEK AND B.FY=CONCAT(LEFT(A.FY_YEAR,4),'-',RIGHT(A.FY_YEAR,2))")
        wk_strt, wk_end = "B.WK_STRT", "B.WK_END"
    else:
        cal, wk_strt, wk_end = "", "CAST(NULL AS DATE)", "CAST(NULL AS DATE)"

    has_m = _obj_exists(conn, M_TBL)
    m_join = f"LEFT JOIN {M_TBL} M ON A.ST_CD=M.ST_CD" if has_m else ""

    def _wk_pick(alias, suffix):
        branches = " ".join(f"WHEN {w} THEN {alias}.WK_{w}_{suffix}" for w in range(1, 54))
        return f"NVL(CASE A.FY_WEEK {branches} END, 0)"

    if _obj_exists(conn, SB_TBL):
        sb_join = (f"LEFT JOIN {SB_TBL} SB ON TRIM(SB.ST_CD)=A.ST_CD AND TRIM(SB.MAJ_CAT)=A.MAJ_CAT "
                   f"AND TRIM(SB.FY) IN ({fy_in})")
        bgt_q, bgt_v = _wk_pick("SB", "QTY"), _wk_pick("SB", "VALUE")
    else:
        sb_join, bgt_q, bgt_v = "", "0", "0"
    if _obj_exists(conn, DB_TBL):
        db_join = (f"LEFT JOIN {DB_TBL} DB ON TRIM(DB.ST_CD)=A.ST_CD AND TRIM(DB.MAJ_CAT)=A.MAJ_CAT "
                   f"AND TRIM(DB.FY) IN ({fy_in})")
        bgt_disp_q = _wk_pick("DB", "BGT_DISP_Q")
    else:
        db_join, bgt_disp_q = "", "0"

    cont = "NVL(C.CONT,0)"
    fsq, spd, dstk = "NVL(A.FINAL_SALE_Q,0)", "NVL(A.SALE_QTY_PD,0)", "NVL(A.DISPLAY_STK,0)"
    st_nm   = "M.ST_NM"  if has_m else "CAST(NULL AS VARCHAR)"
    rdc_cd  = "M.RDC_CD" if has_m else "CAST(NULL AS VARCHAR)"
    rdc_nm  = "M.RDC_NM" if has_m else "CAST(NULL AS VARCHAR)"
    cluster = "M.CLUSTER" if has_m else "CAST(NULL AS VARCHAR)"
    status  = "M.STATUS" if has_m else "CAST(NULL AS VARCHAR)"

    expr = {
        "FY_YEAR": "A.FY_YEAR", "FY_WEEK": "A.FY_WEEK", "WK_STRT": wk_strt, "WK_END": wk_end,
        "ST_CD": "A.ST_CD", "ST_NM": st_nm, "CLUSTER": cluster, "RDC_CD": rdc_cd, "RDC_NM": rdc_nm,
        "STATUS": status, "FLR": "NVL(A.FLR,'NA')", "SEG": "A.SEG", "DIV": "A.DIV",
        "SUB_DIV": "A.SUB_DIV", "MAJ_CAT": "A.MAJ_CAT", "SSN": "A.SSN", "BK_FLD_STATUS": "A.BK_FLD_STATUS",
        "SUB_LEVEL": f"'{label}'", "SUB_VALUE": "C.SUB_VALUE", "CONT_PCT": cont,
        "BASE_FINAL_SALE_Q": fsq, "FINAL_SALE_Q": f"{fsq}*{cont}", "SALE_QTY_PD": f"{spd}*{cont}",
        "BASE_DISPLAY_STK": dstk, "DISPLAY_STK": f"{dstk}*{cont}",
        "BGT_SALE_Q": f"({bgt_q})*{cont}", "BGT_SALE_V": f"({bgt_v})*{cont}",
        "BGT_DISP_Q": f"({bgt_disp_q})*{cont}",
    }
    joins = f"{cal}\n {m_join}\n {sb_join}\n {db_join}"
    return label, tbl, joins, expr


# Company-level store code used by the contribution extracts. Some sources (CLR) are pulled at
# company level only — every row carries ST_CD='CO', which matches no real store, so the per-store
# join yields nothing. Such a level falls back to joining on MAJ_CAT alone, i.e. the national mix
# is applied to every store. Detected per contribution table, not hard-coded per level.
CO_CODE = "CO"


def _cont_mode(conn, tbl):
    """'store' if the contribution table holds real per-store rows, else 'co' (company-level only)."""
    try:
        cur = conn.cursor()
        has_store = cur.execute(
            f"SELECT COUNT(*) FROM (SELECT 1 FROM {tbl} WHERE TRIM(ST_CD)<>{_q(CO_CODE)} LIMIT 1)"
        ).fetchone()[0]
        if has_store:
            return "store"
        has_co = cur.execute(
            f"SELECT COUNT(*) FROM (SELECT 1 FROM {tbl} WHERE TRIM(ST_CD)={_q(CO_CODE)} LIMIT 1)"
        ).fetchone()[0]
        return "co" if has_co else "store"          # empty table → nothing to fall back to
    except Exception:
        return "store"


def _cont_join(conn, tbl):
    """The CONT join, per-store or company-level-for-every-store."""
    if _cont_mode(conn, tbl) == "co":
        return (f"JOIN {tbl} C ON TRIM(C.ST_CD)={_q(CO_CODE)} AND TRIM(C.MAJ_CAT)=A.MAJ_CAT")
    return f"JOIN {tbl} C ON TRIM(C.ST_CD)=A.ST_CD AND TRIM(C.MAJ_CAT)=A.MAJ_CAT"


def _live_from_where(conn, tbl, joins, fy, weeks, rdcs, filters):
    wl = ",".join(str(int(w)) for w in weeks)
    fyq = str(fy).replace("\\", "\\\\").replace("'", "''")
    rdc_filter = (_rdc_clause(conn, rdcs) + build_grid_filter(filters, "A.")
                  + _cluster_clause(conn, (filters or {}).get("clusters"), "A."))
    frm = f"FROM {_saved_latest_src(fy, weeks)} A\n {joins}\n {_cont_join(conn, tbl)}"
    where = f"WHERE A.FY_WEEK IN ({wl}) AND A.FY_YEAR='{fyq}'{rdc_filter}"
    return frm, where


def _sublevel_sql(conn, level, fy, weeks, rdcs=None, filters=None, top=None):
    label, tbl, joins, expr = _plan_parts(conn, level, fy)
    select_items = [f"{expr[save]} AS {_qa(disp if disp is not None else _sub_header(label))}"
                    for save, disp, _t in _COLS]
    frm, where = _live_from_where(conn, tbl, joins, fy, weeks, rdcs, filters)
    order = "A.FY_WEEK, A.ST_CD, A.MAJ_CAT, C.SUB_VALUE"
    tail = f"\n LIMIT {int(top)}" if top else ""
    return f"SELECT {', '.join(select_items)}\n {frm}\n {where}\n ORDER BY {order}{tail}"


def _count_sql(conn, level, fy, weeks, rdcs=None, filters=None):
    _label, tbl, joins, _expr = _plan_parts(conn, level, fy)
    frm, where = _live_from_where(conn, tbl, joins, fy, weeks, rdcs, filters)
    # COUNT doesn't need the descriptive joins, but reusing keeps the filter semantics identical.
    return f"SELECT COUNT(*)\n {frm}\n {where}"


@router.post("/result")
def sf_sublevel_result(req: SubLevelReq):
    wks = _weeks_of(req)
    if not req.fy or not wks:
        raise HTTPException(400, "fy and at least one week are required")
    _level_cfg(req.level)
    n = max(1, min(int(req.limit or 5000), 100000))
    conn = get_sf_connection()
    try:
        ensure_tables(conn)
        cur = conn.cursor()
        cur.execute(_sublevel_sql(conn, req.level, req.fy, wks, req.rdcs, req.filters, top=n))
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        total = cur.execute(_count_sql(conn, req.level, req.fy, wks, req.rdcs, req.filters)).fetchone()[0]
    finally:
        conn.close()
    return {"fy": req.fy, "weeks": wks, "level": req.level, "columns": cols,
            "rows": rows, "total": total, "shown": len(rows)}


@router.post("/result-export")
def sf_sublevel_result_export(req: SubLevelReq):
    wks = _weeks_of(req)
    if not req.fy or not wks:
        raise HTTPException(400, "fy and week(s) required")
    _level_cfg(req.level)
    conn = get_sf_connection()
    ensure_tables(conn)
    cur = conn.cursor()
    cur.execute(_sublevel_sql(conn, req.level, req.fy, wks, req.rdcs, req.filters))
    cols = [c[0] for c in cur.description]
    fname = f"SF_SUBLEVEL_{str(req.level).upper()}_{req.fy}.csv"
    return _stream_csv(cur, cols, fname)


# ══════════════════════════════════════════════════════════════════════════════
# Generate — one persistent table per sub-level (no snapshots)
#   ST_MAJ_CAT_<SUB>_PLAN, replaced per (FY_YEAR, FY_WEEK) on each run.
# ══════════════════════════════════════════════════════════════════════════════
# The generated table carries the same columns as the live view (save_col names) plus who/when.
_GEN_EXTRA = [("GENERATED_BY", "VARCHAR(100)"), ("GENERATED_AT", "TIMESTAMP_NTZ")]
# CURRENT_TIMESTAMP() is the Snowflake account timezone (~12.5h behind IST), and the UI reads
# the NTZ string as-is — so stamp IST wall-clock to keep "last generated" readable.
_GEN_NOW = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ"

_GEN_JOBS = {}                # job_id → progress dict (in-process, same as sf-gandola run-all)
_GEN_JOBS_MAX = 40


def plan_table(level):
    """`ST_MAJ_CAT_FABRIC_2_CONT` → `ST_MAJ_CAT_FABRIC_2_PLAN_WK`."""
    tbl, _label = _level_cfg(level)
    return tbl[:-len("_CONT")] + "_PLAN" if tbl.endswith("_CONT") else tbl + "_PLAN"


def _ensure_plan_table(conn, tbl):
    coldefs = ", ".join(f"{save} {typ}" for save, _disp, typ in _COLS)
    extra = ", ".join(f"{c} {t}" for c, t in _GEN_EXTRA)
    cur = conn.cursor()
    cur.execute(f"CREATE TABLE IF NOT EXISTS {tbl} ({coldefs}, {extra})")
    cur.close()


def _levels_of(req):
    """Requested level keys: `levels` (["all"] → every level) else the single `level`."""
    raw = [str(x).strip().lower() for x in (req.levels or []) if str(x).strip()]
    if not raw and req.level:
        raw = [str(req.level).strip().lower()]
    if not raw:
        raise HTTPException(400, "level (or levels) is required")
    if "all" in raw:
        return list(LEVELS)
    for k in raw:
        _level_cfg(k)
    return list(dict.fromkeys(raw))


def _generate_one(conn, key, fy, weeks, rdcs, filters, generated_by):
    """DELETE this FY+weeks from the level's own table, then INSERT ... SELECT them back."""
    tbl = plan_table(key)
    _ensure_plan_table(conn, tbl)
    label, cont_tbl, joins, expr = _plan_parts(conn, key, fy)
    frm, where = _live_from_where(conn, cont_tbl, joins, fy, weeks, rdcs, filters)
    wl = ",".join(str(int(w)) for w in weeks)
    save_cols = [c[0] for c in _COLS]
    sel = ", ".join(expr[s] for s in save_cols)
    cur = conn.cursor()
    cur.execute(f"DELETE FROM {tbl} WHERE FY_YEAR={_q(fy)} AND FY_WEEK IN ({wl})")
    deleted = cur.rowcount or 0
    cur.execute(
        f"INSERT INTO {tbl} ({', '.join(save_cols)}, GENERATED_BY, GENERATED_AT) "
        f"SELECT {sel}, {_q(generated_by)}, {_GEN_NOW}\n {frm}\n {where}")
    inserted = cur.rowcount or 0
    cur.close()
    return {"level": key, "label": label, "table": tbl, "rows": inserted, "deleted": deleted,
            "cont_mode": _cont_mode(conn, cont_tbl)}


def _generate_worker(job_id, keys, fy, weeks, rdcs, filters, generated_by):
    job = _GEN_JOBS[job_id]
    for key in keys:
        label = LEVELS[key][1]
        job["current"] = label
        t0 = time.time()
        try:
            conn = get_sf_connection()
            try:
                ensure_tables(conn)
                res = _generate_one(conn, key, fy, weeks, rdcs, filters, generated_by)
            finally:
                conn.close()
            res["ms"] = int((time.time() - t0) * 1000)
            job["results"].append(res)
            job["rows"] += res["rows"]
            job["done"] += 1
        except Exception as e:
            logger.error("[sf-sublevel] generate job=%s level=%s failed: %s", job_id, key, e)
            job["results"].append({"level": key, "label": label, "table": plan_table(key),
                                   "rows": 0, "ms": int((time.time() - t0) * 1000), "error": str(e)[:500]})
            job["failed"] += 1
            job["errors"].append(f"{label}: {str(e)[:200]}")
    job["current"] = None
    job["status"] = "done" if not job["failed"] else ("error" if not job["done"] else "partial")
    job["ended"] = True
    job["ended_at"] = datetime.now().isoformat()


@router.post("/generate")
def sf_sublevel_generate(req: SubLevelReq):
    """Start a background generate for one / several / all sub-levels for this FY + weeks."""
    wks = _weeks_of(req)
    if not req.fy or not wks:
        raise HTTPException(400, "fy and at least one week are required")
    keys = _levels_of(req)
    job_id = uuid.uuid4().hex[:16]
    if len(_GEN_JOBS) > _GEN_JOBS_MAX:                       # keep the newest jobs only
        for old in sorted(_GEN_JOBS, key=lambda j: _GEN_JOBS[j].get("started_at", ""))[:20]:
            if _GEN_JOBS[old].get("ended"):
                _GEN_JOBS.pop(old, None)
    _GEN_JOBS[job_id] = {
        "job_id": job_id, "status": "running", "fy": req.fy, "weeks": wks,
        "levels": [LEVELS[k][1] for k in keys], "total": len(keys), "done": 0, "failed": 0,
        "rows": 0, "current": None, "results": [], "errors": [], "ended": False,
        "started_at": datetime.now().isoformat(),
    }
    threading.Thread(target=_generate_worker, daemon=True,
                     args=(job_id, keys, req.fy, wks, req.rdcs, req.filters,
                           req.saved_by or "system")).start()
    return {"job_id": job_id, "total": len(keys), "levels": _GEN_JOBS[job_id]["levels"],
            "fy": req.fy, "weeks": wks}


@router.get("/generate-status/{job_id}")
def sf_sublevel_generate_status(job_id: str):
    job = _GEN_JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "unknown job")
    return job


@router.get("/generated-summary")
def sf_sublevel_generated_summary():
    """Per sub-level: does its table exist, how many rows, which FY/weeks, last generated."""
    out = []
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        for key, (cont_tbl, label) in LEVELS.items():
            tbl = plan_table(key)
            row = {"level": key, "label": label, "table": tbl, "exists": False,
                   "rows": 0, "weeks": 0, "fys": "", "min_week": None, "max_week": None,
                   "last_generated_at": None, "last_generated_by": None,
                   "cont_mode": _cont_mode(conn, cont_tbl)}
            if _obj_exists(conn, tbl):
                row["exists"] = True
                try:
                    r = cur.execute(
                        f"SELECT COUNT(*), COUNT(DISTINCT FY_WEEK), MIN(FY_WEEK), MAX(FY_WEEK), "
                        f"LISTAGG(DISTINCT FY_YEAR, ', '), MAX(GENERATED_AT), MAX(GENERATED_BY) "
                        f"FROM {tbl}").fetchone()
                    row.update(rows=int(r[0] or 0), weeks=int(r[1] or 0),
                               min_week=r[2], max_week=r[3], fys=r[4] or "",
                               last_generated_at=r[5].isoformat() if isinstance(r[5], datetime) else r[5],
                               last_generated_by=r[6])
                except Exception as e:
                    row["error"] = str(e)[:200]
            out.append(row)
    finally:
        conn.close()
    return {"tables": out}


# ── Report View — read back what Generate wrote (no re-join / re-compute) ──────
def _plan_read_sql(conn, level, fy, weeks, rdcs=None, filters=None, top=None):
    """SELECT over the level's own _PLAN table, same column labels as the live view."""
    _cont, label = _level_cfg(level)
    tbl = plan_table(level)
    items = [f"P.{save} AS {_qa(disp if disp is not None else _sub_header(label))}" for save, disp, _t in _COLS]
    wl = ",".join(str(int(w)) for w in weeks)
    filt = (_rdc_clause(conn, rdcs, "P.") + build_grid_filter(filters, "P.")
            + _cluster_clause(conn, (filters or {}).get("clusters"), "P."))
    where = f"WHERE P.FY_YEAR={_q(fy)} AND P.FY_WEEK IN ({wl}){filt}"
    tail = f"\n LIMIT {int(top)}" if top else ""
    sql = (f"SELECT {', '.join(items)} FROM {tbl} P\n {where}\n "
           f"ORDER BY P.FY_WEEK, P.ST_CD, P.MAJ_CAT, P.SUB_VALUE{tail}")
    return sql, tbl, where


def _plan_col_labels(level):
    _cont, label = _level_cfg(level)
    return [(disp if disp is not None else _sub_header(label)) for _s, disp, _t in _COLS]


@router.post("/plan-result")
def sf_sublevel_plan_result(req: SubLevelReq):
    """Report View grid — reads the generated table (Generate must have run for this FY/week)."""
    wks = _weeks_of(req)
    if not req.fy or not wks:
        raise HTTPException(400, "fy and at least one week are required")
    _level_cfg(req.level)
    n = max(1, min(int(req.limit or 5000), 100000))
    tbl = plan_table(req.level)
    conn = get_sf_connection()
    try:
        if not _obj_exists(conn, tbl):
            return {"fy": req.fy, "weeks": wks, "level": req.level, "table": tbl,
                    "columns": _plan_col_labels(req.level), "rows": [], "total": 0, "shown": 0,
                    "weeks_in_table": [], "generated_at": None, "generated_by": None,
                    "not_generated": True}
        sql, _t, where = _plan_read_sql(conn, req.level, req.fy, wks, req.rdcs, req.filters, top=n)
        cur = conn.cursor()
        cur.execute(sql)
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        total, gen_at, gen_by = cur.execute(
            f"SELECT COUNT(*), MAX(P.GENERATED_AT), MAX(P.GENERATED_BY) FROM {tbl} P\n {where}").fetchone()
        in_tbl = [int(r[0]) for r in cur.execute(
            f"SELECT DISTINCT FY_WEEK FROM {tbl} WHERE FY_YEAR={_q(req.fy)} AND FY_WEEK IS NOT NULL "
            f"ORDER BY FY_WEEK").fetchall()]
    finally:
        conn.close()
    return {"fy": req.fy, "weeks": wks, "level": req.level, "table": tbl, "columns": cols,
            "rows": rows, "total": int(total or 0), "shown": len(rows), "weeks_in_table": in_tbl,
            "generated_at": gen_at.isoformat() if isinstance(gen_at, datetime) else gen_at,
            "generated_by": gen_by, "not_generated": not in_tbl}


@router.post("/plan-result-export")
def sf_sublevel_plan_result_export(req: SubLevelReq):
    """Report View CSV — streams straight out of the generated table."""
    wks = _weeks_of(req)
    if not req.fy or not wks:
        raise HTTPException(400, "fy and week(s) required")
    _level_cfg(req.level)
    tbl = plan_table(req.level)
    conn = get_sf_connection()
    if not _obj_exists(conn, tbl):
        conn.close()
        raise HTTPException(400, f"{tbl} does not exist yet — run Generate for this sub-level first")
    sql, _t, _w = _plan_read_sql(conn, req.level, req.fy, wks, req.rdcs, req.filters)
    cur = conn.cursor()
    cur.execute(sql)
    cols = [c[0] for c in cur.description]
    return _stream_csv(cur, cols, f"SF_SUBLEVEL_{str(req.level).upper()}_{req.fy}.csv")


# ══════════════════════════════════════════════════════════════════════════════
# Saved — LEGACY snapshot path (SESSION_ID based); superseded by /generate above,
# kept so older saved snapshots stay readable/exportable.
# ══════════════════════════════════════════════════════════════════════════════
def _ensure_saved(conn):
    coldefs = ", ".join(f"{save} {typ}" for save, _disp, typ in _COLS)
    cur = conn.cursor()
    cur.execute(f"""CREATE TABLE IF NOT EXISTS {SAVED} (
  SESSION_ID VARCHAR(60), LEVEL VARCHAR(40), SAVED_BY VARCHAR(100), SAVED_AT TIMESTAMP_NTZ,
  {coldefs}
)""")
    cur.execute(f"""CREATE TABLE IF NOT EXISTS {SAVE_LOG} (
  ID NUMBER AUTOINCREMENT, SESSION_ID VARCHAR(60), LEVEL VARCHAR(40), LEVEL_LABEL VARCHAR(60),
  FY VARCHAR(20), WEEKS VARCHAR(200), ROW_COUNT NUMBER, SAVED_BY VARCHAR(100), SAVED_AT TIMESTAMP_NTZ
)""")
    cur.close()


@router.post("/save")
def sf_sublevel_save(req: SubLevelReq):
    wks = _weeks_of(req)
    if not req.fy or not wks:
        raise HTTPException(400, "fy and at least one week are required")
    _level_cfg(req.level)                      # validate before opening a connection
    key = str(req.level).strip().lower()
    conn = get_sf_connection()
    try:
        ensure_tables(conn)
        _ensure_saved(conn)
        label, tbl, joins, expr = _plan_parts(conn, req.level, req.fy)
        frm, where = _live_from_where(conn, tbl, joins, req.fy, wks, req.rdcs, req.filters)
        sid = "sfsub_" + uuid.uuid4().hex[:18]
        saved_by = (req.saved_by or "system")
        save_cols = [c[0] for c in _COLS]
        sel = ", ".join(expr[s] for s in save_cols)
        cur = conn.cursor()
        cur.execute(
            f"INSERT INTO {SAVED} (SESSION_ID, LEVEL, SAVED_BY, SAVED_AT, {', '.join(save_cols)}) "
            f"SELECT {_q(sid)}, {_q(key)}, {_q(saved_by)}, CURRENT_TIMESTAMP(), {sel}\n {frm}\n {where}")
        n = cur.rowcount
        weeks_csv = ",".join(str(int(w)) for w in wks)
        cur.execute(
            f"INSERT INTO {SAVE_LOG} (SESSION_ID, LEVEL, LEVEL_LABEL, FY, WEEKS, ROW_COUNT, SAVED_BY, SAVED_AT) "
            f"VALUES ({_q(sid)}, {_q(key)}, {_q(label)}, {_q(req.fy)}, {_q(weeks_csv)}, "
            f"{int(n or 0)}, {_q(saved_by)}, CURRENT_TIMESTAMP())")
    finally:
        conn.close()
    return {"ok": True, "session_id": sid, "rows": n, "level": key, "fy": req.fy, "weeks": wks}


@router.get("/saved-log")
def sf_sublevel_saved_log():
    conn = get_sf_connection()
    try:
        ensure_tables(conn)
        _ensure_saved(conn)
        cur = conn.cursor()
        cur.execute(f"SELECT ID, SESSION_ID, LEVEL, LEVEL_LABEL, FY, WEEKS, ROW_COUNT, SAVED_BY, SAVED_AT "
                    f"FROM {SAVE_LOG} ORDER BY SAVED_AT DESC, ID DESC")
        cols = [c[0] for c in cur.description]
        out = [dict(zip(cols, r)) for r in cur.fetchall()]
    finally:
        conn.close()
    for row in out:
        if isinstance(row.get("SAVED_AT"), datetime):
            row["SAVED_AT"] = row["SAVED_AT"].isoformat()
    return out


@router.post("/saved-delete")
def sf_sublevel_saved_delete(req: SavedDeleteReq):
    ids = [int(i) for i in (req.ids or []) if str(i).strip().lstrip("-").isdigit()][:200]
    if not ids:
        raise HTTPException(400, "no ids")
    conn = get_sf_connection()
    try:
        _ensure_saved(conn)
        cur = conn.cursor()
        inlist = ",".join(str(i) for i in ids)
        cur.execute(f"SELECT SESSION_ID FROM {SAVE_LOG} WHERE ID IN ({inlist})")
        sessions = [r[0] for r in cur.fetchall()]
        deleted = 0
        for sess in sessions:
            cur.execute(f"DELETE FROM {SAVED} WHERE SESSION_ID={_q(sess)}")
            deleted += cur.rowcount
        cur.execute(f"DELETE FROM {SAVE_LOG} WHERE ID IN ({inlist})")
    finally:
        conn.close()
    return {"ok": True, "sessions": len(sessions), "rows_deleted": deleted}


def _saved_select(session_id, label, top=None):
    sid = _sid(session_id)
    items = [f"{save} AS {_qa(disp if disp is not None else _sub_header(label))}" for save, disp, _t in _COLS]
    tail = f"\n LIMIT {int(top)}" if top else ""
    return (f"SELECT {', '.join(items)} FROM {SAVED} WHERE SESSION_ID={_q(sid)}\n "
            f"ORDER BY FY_WEEK, ST_CD, MAJ_CAT, SUB_VALUE{tail}"), sid


def _saved_label(cur, sid):
    r = cur.execute(f"SELECT MAX(LEVEL_LABEL) FROM {SAVE_LOG} WHERE SESSION_ID={_q(sid)}").fetchone()
    if r and r[0]:
        return r[0]
    r = cur.execute(f"SELECT MAX(LEVEL) FROM {SAVED} WHERE SESSION_ID={_q(sid)}").fetchone()
    key = (r[0] if r else "") or ""
    return LEVELS.get(key, ("", key))[1]


@router.post("/saved-result")
def sf_sublevel_saved_result(req: SavedResultReq):
    sid = _sid(req.session_id)
    if not sid:
        raise HTTPException(400, "session_id is required")
    n = max(1, min(int(req.limit or 5000), 100000))
    conn = get_sf_connection()
    try:
        _ensure_saved(conn)
        cur = conn.cursor()
        label = _saved_label(cur, sid)
        sql, _ = _saved_select(sid, label, top=n)
        cur.execute(sql)
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        total = cur.execute(f"SELECT COUNT(*) FROM {SAVED} WHERE SESSION_ID={_q(sid)}").fetchone()[0]
    finally:
        conn.close()
    return {"session_id": sid, "columns": cols, "rows": rows, "total": total, "shown": len(rows)}


@router.post("/saved-export")
def sf_sublevel_saved_export(req: SavedResultReq):
    sid = _sid(req.session_id)
    if not sid:
        raise HTTPException(400, "session_id is required")
    conn = get_sf_connection()
    _ensure_saved(conn)
    cur = conn.cursor()
    label = _saved_label(cur, sid)
    sql, _ = _saved_select(sid, label)
    cur.execute(sql)
    cols = [c[0] for c in cur.description]
    return _stream_csv(cur, cols, f"SF_SUBLEVEL_SAVED_{sid}.csv")
