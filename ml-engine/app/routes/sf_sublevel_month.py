"""
Snowflake D-MONTHLY — Sub-Level Plan (mounted at /sf-month-sublevel).

Month-grain twin of `sf_sublevel.py`. Distributes the LATEST saved Snowflake **D-MONTHLY**
plan (store × floor × maj-cat × month) across a sub-level dimension using the SAME uploaded
contribution tables the weekly page uses.

WHY the same masters: `ST_MAJ_CAT_<SUB>_CONT` is PERIOD-LESS — its only columns are
ST_CD / MAJ_CAT / SUB_VALUE / CONT, with no FY, week or month anywhere. A contribution mix is a
property of a store × maj-cat, not of a period, so the month twin reads the identical 8 tables
and needs NO new masters and NO new upload tabs. (Hence the `PFX` = `D_WEEKLY_` prefix below is
deliberate, even though the outputs live in the `D_MONTHLY_` family.)

WHY the distribution math is unchanged: it is a row-wise multiply — there is no SUM / AVG /
GROUP BY / window function / week-count divisor anywhere in the weekly file, so the expressions
are grain-invariant. The D-Monthly saved plan already carries real MONTHLY FINAL_SALE_Q /
SALE_QTY_PD / DISPLAY_STK (computed at month grain by the monthly engine, not rolled up from
weeks), so multiplying them by CONT gives a genuine monthly sub-level plan. The store×maj-cat
totals are carried alongside as BASE_* for reference.

What genuinely changes vs. the weekly file
  * SAVED source      → `sf_monthly._saved_latest_src` (partitions by FY_YEAR, FY_MONTH, ST_CD,
                        MAJ_CAT over ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED_MO).
  * period column     → `FY_WEEK NUMBER` becomes `FY_MONTH VARCHAR(10)`; WK_STRT/WK_END become
                        MONTH_STRT/MONTH_END (a TWO-level calendar aggregate: week → month name
                        + week bounds, then month → min/max).
  * validation        → the period is now TEXT inlined into SQL, so `int(w)` is no longer the
                        sanitiser. Every month value goes through `sf_monthly._month_arg` /
                        `_months_arg` (allow-list of the 12 fiscal months). A month is NEVER
                        inlined untrusted.
  * ORDER BY          → `sf_monthly._month_order` (fiscal DECODE). Alphabetical month names
                        (APR, AUG, DEC …) would be nonsense.
  * budget join       → the 53-branch `CASE A.FY_WEEK WHEN n THEN SB.WK_n_QTY` pick collapses to
                        a plain equality join on the LONG month masters
                        (`..._MONTH_WISE_SALE_BUDGET` QTY/VALUE, `..._MONTH_WISE_DISP_BUDGET`
                        BGT_DISP_Q). Those tables already hold the settled month semantics —
                        SALE budget = SUM of the month's weeks (a flow: the month total),
                        DISPLAY budget = MAX of the month's weeks (peak week: standing
                        capacity). This file only JOINS; it never re-aggregates.
  * output tables     → `ST_MAJ_CAT_<SUB>_PLAN`, one per sub-level, keyed FY_MONTH.
                        The weekly `D_WEEKLY_..._PLAN` tables are untouched (no grain column
                        was added to them).

**Generate** writes each sub-level into its OWN table: DELETE (this FY + the selected months)
+ INSERT ... SELECT, so re-running a month replaces that month in place and leaves the rest of
the FY alone. Runs as a background job, one level at a time.

The legacy SESSION_ID snapshot path (`/save`, `/saved-*`) that the weekly file still carries is
NOT reproduced here — it is dead in the UI, so the month twin never grows it.

NOTE on physical column names: the D-Monthly saved table keeps the D-Weekly PHYSICAL names
(`LW4_*`, `STW_*`, …); the `L30D_*` / `SSN_LM_*` wording is DISPLAY-only and lives in
`sf_monthly._report_spec`. Everything read here is a physical name, and `_assert_plan_cols`
fails loudly if one is missing rather than silently emitting zeros.

There is no `/params` — the page borrows `/sf-monthly/params` (which returns `months`).
"""
import time
import uuid
import logging
import threading
from datetime import datetime
from typing import Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..worker.auto_gandola_month_sf import (
    get_sf_connection, ensure_tables, PFX, SAVED as SAVED_SRC,
)
from .sf_gandola import (
    M_TBL, CAL_TBL,
    _rdc_clause, _cluster_clause, build_grid_filter,
    _obj_exists, _table_cols, _stream_csv, _q,
)
# Month-grain primitives — imported, never re-derived, so the month vocabulary has ONE source.
from .sf_monthly import (
    MSB_TBL, MDB_TBL,
    _saved_latest_src, _month_arg, _months_arg, _month_inlist, _month_order,
    _long_to_short_fy, _MONTH_IX,
)

logger = logging.getLogger(__name__)
router = APIRouter()

# slug → (contribution table, display label). SUB_VALUE holds the sub-level dimension value.
# The CONT tables are the SHARED, PERIOD-LESS D_WEEKLY_ masters (see the module docstring):
# identical list, identical labels as sf_sublevel.LEVELS. Note `vnd`'s table says VND while its
# label is M_VND_CD — which is exactly why `/levels` returns `plan_table` explicitly instead of
# letting the UI derive a table name from the label.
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

# Output family. Outputs get their own D_MONTHLY_ prefix; INPUTS stay on D_WEEKLY_ (same
# convention as auto_gandola_month_sf.MPFX vs. PFX).
# See auto_gandola_sf.PFX — prefixes are gone (db-script 260); month OUTPUTS end in _MO.
MPFX = ""

# Ordered output columns shared by the live view, the generated table and the Report View read:
#   (store_col, display_label, snowflake_type) — display_label matches the grid header;
#   for the SUB_VALUE column the display header is the level's label (filled in at runtime).
# Identical to the weekly _COLS except the three PERIOD columns.
_COLS = [
    ("FY_YEAR",           "FY_YEAR",            "VARCHAR(20)"),
    ("FY_MONTH",          "FY_MONTH",           "VARCHAR(10)"),
    ("MONTH_STRT",        "MONTH_STRT",         "DATE"),
    ("MONTH_END",         "MONTH_END",          "DATE"),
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
    # ── CARRIED AS-IS (NOT × CONT) ──────────────────────────────────────────────
    # These describe the store × floor × maj-cat row itself, not a quantity that belongs to the
    # sub-level: NAT MODEL CONT% is already a share (splitting a share by another share is
    # meaningless), and ST-DIV FIX / FINAL_ST_MODEL_FIX are the store-side capacity and model the
    # whole maj-cat row was allocated against. They repeat unchanged on every sub-value, exactly
    # like BASE FINAL SALE-Q — so a sub-level row can be read against the total it came out of.
    # FINAL DENSITY is a MAJ-CAT attribute (stock per fixture), so it is NOT divided by the
    # sub-level either — and the formatted Template export needs it: the client's sheet derives
    # its STK-V / MAP columns as <fixtures> × density off this column (J4).
    ("FINAL_DENSITY",     "FINAL DENSITY",      "NUMBER(18,4)"),
    ("NAT_MODEL_CONT_PCT", "NAT MODEL CONT%",   "NUMBER(18,10)"),
    ("ST_DIV_FIX",        "ST-DIV FIX",         "NUMBER(18,4)"),
    ("FINAL_ST_MODEL_FIX", "FINAL_ST_MODEL_FIX", "NUMBER(18,4)"),
    # ── DISTRIBUTED (× CONT) ────────────────────────────────────────────────────
    # Fixture/stock quantities, so the sub-values re-sum to the maj-cat total (CONT sums to 1).
    # They come out FRACTIONAL — 30 fixtures × 62.6% = 18.7760, not 19 — because the sub-level
    # split is a share of the maj-cat allocation, not a second rounding pass.
    ("ST_MODEL_WITH_ROUNDOFF", "ST_MODEL_WITH_ROUNDOFF", "NUMBER(18,4)"),
    # REV NAT FIX — distributed like the other fixture quantities, so the sub-values re-sum to
    # the maj-cat figure. NOTE the maj-cat value is itself branched (SEG='GM' -> INT FIX-3,
    # else NATIONAL REV MODEL x ST-DIV FIX); splitting it by CONT does not change that, it just
    # shares whichever branch produced it across the sub-values.
    ("REV_NAT_FIX",       "REV NAT FIX",        "NUMBER(18,4)"),
    # MODEL STK QTY (= REV NAT FIX ROUNDOFF x FINAL DENSITY at maj-cat, the RAW fix before
    # 2026-08-11) — distributed by CONT, NOT recomputed on the sub-row. Splitting the STORED product
    # keeps it consistent with every other distributed quantity and immune to a change in either
    # input; it is also why this file needed no edit when the plan switched to the rounded fix — a
    # re-Generate is all that is required.
    ("MODEL_STK_QTY",     "MODEL STK QTY",      "NUMBER(18,4)"),
    ("FINAL_FIX_ROUNDOFF", "FINAL_FIX_ROUNDOFF", "NUMBER(18,4)"),
    ("FINAL_FIX_ROUNDOFF_WO_CAP", "FINAL_FIX_ROUNDOFF W/O CAP", "NUMBER(18,4)"),
    ("DISPLAY_STK_WO_CAP", "DISPLAY_STK W/O CAP", "NUMBER(18,4)"),
    ("BASE_FINAL_SALE_Q", "BASE FINAL SALE-Q",  "NUMBER(18,4)"),
    ("FINAL_SALE_Q",      "FINAL SALE-Q",       "NUMBER(18,4)"),
    ("SALE_QTY_PD",       "SALE_QTY_PD",        "NUMBER(18,4)"),
    ("BASE_DISPLAY_STK",  "BASE DISPLAY_STK",   "NUMBER(18,4)"),
    ("DISPLAY_STK",       "DISPLAY_STK",        "NUMBER(18,4)"),
    ("BGT_FIX",           "BGT FIX",            "NUMBER(18,4)"),
    ("BGT_SALE_Q",        "BGT SALE-Q",         "NUMBER(18,4)"),
    ("BGT_SALE_V",        "BGT SALE-V",         "NUMBER(18,4)"),
    ("BGT_DISP_Q",        "BGT DISP-Q",         "NUMBER(18,4)"),
]

# Physical columns this recipe reads off the D-Monthly SAVED snapshot. Checked once per request
# so a renamed/missing engine column raises instead of quietly distributing zeros.
_REQUIRED_SAVED_COLS = [
    "FY_YEAR", "FY_MONTH", "ST_CD", "FLR", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN",
    "BK_FLD_STATUS", "FINAL_SALE_Q", "SALE_QTY_PD", "DISPLAY_STK",
    # fixture/model columns — carried as-is or distributed, see _COLS
    "FINAL_DENSITY", "NAT_MODEL_CONT_PCT", "ST_DIV_FIX", "FINAL_ST_MODEL_FIX", "ST_MODEL_WITH_ROUNDOFF",
    "FINAL_FIX_ROUNDOFF", "FINAL_FIX_ROUNDOFF_WO_CAP", "DISPLAY_STK_WO_CAP",
    "REV_NAT_FIX", "MODEL_STK_QTY",
]


def _level_cfg(level):
    cfg = LEVELS.get(str(level or "").strip().lower())
    if not cfg:
        raise HTTPException(400, f"Unknown sub-level '{level}'. Valid: {', '.join(LEVELS)}")
    return cfg


class SubLevelMonthReq(BaseModel):
    level: Optional[str] = None
    levels: Optional[list] = None          # generate only: several levels (or ["all"]) in one job
    fy: str
    month: Optional[str] = None
    months: Optional[list] = None
    rdcs: Optional[list] = None
    limit: int = 5000
    filters: Optional[dict] = None
    saved_by: Optional[str] = None


def _months_of(req):
    """Requested fiscal months, validated + fiscally ordered. `int()` no longer guards the
    inlining (the period is text now), so `_months_arg` / `_month_arg` are the sanitiser."""
    ms = _months_arg(req.months)
    if not ms and getattr(req, "month", None) is not None and str(req.month).strip() != "":
        ms = [_month_arg(req.month)]
    return ms


def _qa(label):
    return '"' + label.replace('"', '""') + '"'


_DISP_LABELS = {d for _s, d, _t in _COLS if d}


def _sub_header(label):
    """Grid/CSV header for the SUB_VALUE column = the level's label — except SEG, whose label
    collides with the SEG dimension column and would give the grid two same-named columns."""
    return f"{label} (SUB-LEVEL)" if label in _DISP_LABELS else label


def _assert_plan_cols(conn, src):
    """Fail loudly when the saved snapshot is missing a physical column the recipe multiplies.
    (Silently emitting 0 for FINAL_SALE_Q would look like a real, all-zero plan.)"""
    have = _table_cols(conn, src)
    if not have:                      # table absent / no INFORMATION_SCHEMA access — let SQL speak
        return
    missing = [c for c in _REQUIRED_SAVED_COLS if c not in have]
    if missing:
        logger.error("[sf-month-sublevel] %s is missing %s", src, ", ".join(missing))
        raise HTTPException(500, f"{src} is missing required column(s): {', '.join(missing)} — "
                                 "the D-Monthly plan cannot be distributed to a sub-level")


@router.get("/levels")
def sf_month_sublevel_levels():
    """The 8 sub-levels for the dropdown (key + display label + the tables behind them)."""
    return {"levels": [{"key": k, "label": lbl, "cont_table": t, "plan_table": plan_table(k)}
                       for k, (t, lbl) in LEVELS.items()]}


def _plan_parts(conn, level, fy):
    """Runtime joins + the live-view expression per output column, for one level/FY."""
    tbl, label = _level_cfg(level)
    fy_l = str(fy)
    fy_s = _long_to_short_fy(fy_l)
    fy_in = f"'{fy_l}','{fy_s}'"

    has_cal = _obj_exists(conn, CAL_TBL)
    if has_cal:
        # MONTH_STRT / MONTH_END = the outer bounds of the month's WEEKS — TWO levels of
        # aggregation (week → month name + week bounds, then month → min/max), unlike the
        # weekly file's single grouped calendar row. A week belongs to the month it STARTS in,
        # the same mapping /sf-monthly and /sf-month-plan use, so a straddling week is never
        # split. (Verbatim from sf_monthly._report_spec.)
        cal = (f"LEFT JOIN (SELECT FY, MONTH_NM, MIN(WK_STRT) AS MONTH_STRT, MAX(WK_END) AS MONTH_END "
               f"FROM (SELECT FY, FY_FY_WK, UPPER(LEFT(MONTHNAME(MIN(FY_WK_ST_DT)),3)) AS MONTH_NM, "
               f"MIN(FY_WK_ST_DT) AS WK_STRT, MAX(FY_WK_END_DT) AS WK_END "
               f"FROM {CAL_TBL} GROUP BY FY, FY_FY_WK) W GROUP BY FY, MONTH_NM) B "
               "ON B.MONTH_NM=A.FY_MONTH AND B.FY=CONCAT(LEFT(A.FY_YEAR,4),'-',RIGHT(A.FY_YEAR,2))")
        m_strt, m_end = "B.MONTH_STRT", "B.MONTH_END"
    else:
        cal, m_strt, m_end = "", "CAST(NULL AS DATE)", "CAST(NULL AS DATE)"

    has_m = _obj_exists(conn, M_TBL)
    m_join = f"LEFT JOIN {M_TBL} M ON A.ST_CD=M.ST_CD" if has_m else ""

    # ── budgets: LONG month masters, so a plain equality join replaces the weekly 53-branch
    # CASE pick. The month semantics are already baked into these tables (SALE = SUM of the
    # month's weeks, DISPLAY = MAX / peak week) — do NOT re-aggregate here.
    if _obj_exists(conn, MSB_TBL):
        sb_join = (f"LEFT JOIN {MSB_TBL} SB ON TRIM(SB.ST_CD)=A.ST_CD AND TRIM(SB.MAJ_CAT)=A.MAJ_CAT "
                   f"AND TRIM(SB.FY) IN ({fy_in}) AND UPPER(TRIM(SB.FY_MONTH))=A.FY_MONTH")
        bgt_q, bgt_v = "NVL(SB.QTY,0)", 'NVL(SB."VALUE",0)'
    else:
        sb_join, bgt_q, bgt_v = "", "0", "0"
    if _obj_exists(conn, MDB_TBL):
        db_join = (f"LEFT JOIN {MDB_TBL} DB ON TRIM(DB.ST_CD)=A.ST_CD AND TRIM(DB.MAJ_CAT)=A.MAJ_CAT "
                   f"AND TRIM(DB.FY) IN ({fy_in}) AND UPPER(TRIM(DB.FY_MONTH))=A.FY_MONTH")
        bgt_fix, bgt_disp_q = "NVL(DB.BGT_FIX,0)", "NVL(DB.BGT_DISP_Q,0)"
    else:
        db_join, bgt_fix, bgt_disp_q = "", "0", "0"

    cont = "NVL(C.CONT,0)"
    fsq, spd, dstk = "NVL(A.FINAL_SALE_Q,0)", "NVL(A.SALE_QTY_PD,0)", "NVL(A.DISPLAY_STK,0)"
    # fixture chain — same NVL-then-multiply shape as the demand measures above
    smwr  = "NVL(A.ST_MODEL_WITH_ROUNDOFF,0)"
    ffr   = "NVL(A.FINAL_FIX_ROUNDOFF,0)"
    ffrwo = "NVL(A.FINAL_FIX_ROUNDOFF_WO_CAP,0)"
    dstkwo = "NVL(A.DISPLAY_STK_WO_CAP,0)"
    st_nm   = "M.ST_NM"  if has_m else "CAST(NULL AS VARCHAR)"
    rdc_cd  = "M.RDC_CD" if has_m else "CAST(NULL AS VARCHAR)"
    rdc_nm  = "M.RDC_NM" if has_m else "CAST(NULL AS VARCHAR)"
    cluster = "M.CLUSTER" if has_m else "CAST(NULL AS VARCHAR)"
    status  = "M.STATUS" if has_m else "CAST(NULL AS VARCHAR)"

    expr = {
        "FY_YEAR": "A.FY_YEAR", "FY_MONTH": "A.FY_MONTH", "MONTH_STRT": m_strt, "MONTH_END": m_end,
        "ST_CD": "A.ST_CD", "ST_NM": st_nm, "CLUSTER": cluster, "RDC_CD": rdc_cd, "RDC_NM": rdc_nm,
        "STATUS": status, "FLR": "NVL(A.FLR,'NA')", "SEG": "A.SEG", "DIV": "A.DIV",
        "SUB_DIV": "A.SUB_DIV", "MAJ_CAT": "A.MAJ_CAT", "SSN": "A.SSN", "BK_FLD_STATUS": "A.BK_FLD_STATUS",
        "SUB_LEVEL": f"'{label}'", "SUB_VALUE": "C.SUB_VALUE", "CONT_PCT": cont,
        # as-is — no × CONT (see _COLS)
        "FINAL_DENSITY": "NVL(A.FINAL_DENSITY,0)",
        "NAT_MODEL_CONT_PCT": "NVL(A.NAT_MODEL_CONT_PCT,0)", "ST_DIV_FIX": "NVL(A.ST_DIV_FIX,0)",
        "FINAL_ST_MODEL_FIX": "NVL(A.FINAL_ST_MODEL_FIX,0)",
        # distributed
        "REV_NAT_FIX": f"NVL(A.REV_NAT_FIX,0)*{cont}",
        "MODEL_STK_QTY": f"NVL(A.MODEL_STK_QTY,0)*{cont}",
        "ST_MODEL_WITH_ROUNDOFF": f"{smwr}*{cont}", "FINAL_FIX_ROUNDOFF": f"{ffr}*{cont}",
        "FINAL_FIX_ROUNDOFF_WO_CAP": f"{ffrwo}*{cont}", "DISPLAY_STK_WO_CAP": f"{dstkwo}*{cont}",
        "BASE_FINAL_SALE_Q": fsq, "FINAL_SALE_Q": f"{fsq}*{cont}", "SALE_QTY_PD": f"{spd}*{cont}",
        "BASE_DISPLAY_STK": dstk, "DISPLAY_STK": f"{dstk}*{cont}",
        "BGT_FIX": f"({bgt_fix})*{cont}",
        "BGT_SALE_Q": f"({bgt_q})*{cont}", "BGT_SALE_V": f"({bgt_v})*{cont}",
        "BGT_DISP_Q": f"({bgt_disp_q})*{cont}",
    }
    joins = f"{cal}\n {m_join}\n {sb_join}\n {db_join}"
    return label, tbl, joins, expr


# Company-level store code used by the contribution extracts. Some sources (CLR) are pulled at
# company level only — every row carries ST_CD='CO', which matches no real store, so the per-store
# join yields nothing. Such a level falls back to joining on MAJ_CAT alone, i.e. the national mix
# is applied to every store. Detected per contribution table, not hard-coded per level — the
# masters are shared with the weekly page, so this transfers unchanged.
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


def _live_from_where(conn, tbl, joins, fy, months, rdcs, filters):
    ml = _month_inlist(months)                      # months already through _months_arg
    fyq = str(fy).replace("\\", "\\\\").replace("'", "''")
    rdc_filter = (_rdc_clause(conn, rdcs) + build_grid_filter(filters, "A.")
                  + _cluster_clause(conn, (filters or {}).get("clusters"), "A."))
    frm = f"FROM {_saved_latest_src(fy, months)} A\n {joins}\n {_cont_join(conn, tbl)}"
    where = f"WHERE A.FY_MONTH IN ({ml}) AND A.FY_YEAR='{fyq}'{rdc_filter}"
    return frm, where


def _sublevel_sql(conn, level, fy, months, rdcs=None, filters=None, top=None):
    label, tbl, joins, expr = _plan_parts(conn, level, fy)
    select_items = [f"{expr[store]} AS {_qa(disp if disp is not None else _sub_header(label))}"
                    for store, disp, _t in _COLS]
    frm, where = _live_from_where(conn, tbl, joins, fy, months, rdcs, filters)
    order = f"{_month_order('A.')}, A.ST_CD, A.MAJ_CAT, C.SUB_VALUE"
    tail = f"\n LIMIT {int(top)}" if top else ""
    return f"SELECT {', '.join(select_items)}\n {frm}\n {where}\n ORDER BY {order}{tail}"


def _count_sql(conn, level, fy, months, rdcs=None, filters=None):
    _label, tbl, joins, _expr = _plan_parts(conn, level, fy)
    frm, where = _live_from_where(conn, tbl, joins, fy, months, rdcs, filters)
    # COUNT doesn't need the descriptive joins, but reusing keeps the filter semantics identical.
    return f"SELECT COUNT(*)\n {frm}\n {where}"


@router.post("/result")
def sf_month_sublevel_result(req: SubLevelMonthReq):
    ms = _months_of(req)
    if not req.fy or not ms:
        raise HTTPException(400, "fy and at least one month are required")
    _level_cfg(req.level)
    n = max(1, min(int(req.limit or 5000), 100000))
    conn = get_sf_connection()
    try:
        ensure_tables(conn)
        _assert_plan_cols(conn, SAVED_SRC)
        cur = conn.cursor()
        cur.execute(_sublevel_sql(conn, req.level, req.fy, ms, req.rdcs, req.filters, top=n))
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        total = cur.execute(_count_sql(conn, req.level, req.fy, ms, req.rdcs, req.filters)).fetchone()[0]
    finally:
        conn.close()
    return {"fy": req.fy, "months": ms, "level": req.level, "columns": cols,
            "rows": rows, "total": total, "shown": len(rows)}


@router.post("/result-export")
def sf_month_sublevel_result_export(req: SubLevelMonthReq):
    ms = _months_of(req)
    if not req.fy or not ms:
        raise HTTPException(400, "fy and month(s) required")
    _level_cfg(req.level)
    conn = get_sf_connection()
    ensure_tables(conn)
    _assert_plan_cols(conn, SAVED_SRC)
    cur = conn.cursor()
    cur.execute(_sublevel_sql(conn, req.level, req.fy, ms, req.rdcs, req.filters))
    cols = [c[0] for c in cur.description]
    fname = f"SF_MONTH_SUBLEVEL_{str(req.level).upper()}_{req.fy}.csv"
    return _stream_csv(cur, cols, fname)


# ══════════════════════════════════════════════════════════════════════════════
# Generate — one persistent table per sub-level (no snapshots)
#   ST_MAJ_CAT_<SUB>_PLAN, replaced per (FY_YEAR, FY_MONTH) on each run.
# ══════════════════════════════════════════════════════════════════════════════
# The generated table carries the same columns as the live view (store_col names) plus who/when.
_GEN_EXTRA = [("GENERATED_BY", "VARCHAR(100)"), ("GENERATED_AT", "TIMESTAMP_NTZ")]
# CURRENT_TIMESTAMP() is the Snowflake account timezone (~12.5h behind IST), and the UI reads
# the NTZ string as-is — so stamp IST wall-clock to keep "last generated" readable.
_GEN_NOW = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ"

_GEN_JOBS = {}                # job_id → progress dict (in-process, same as sf-gandola run-all)
_GEN_JOBS_MAX = 40


def plan_table(level):
    """`ST_MAJ_CAT_FABRIC_2_CONT` → `ST_MAJ_CAT_FABRIC_2_PLAN_MO`.
    Suffix `_CONT` → `_PLAN` and prefix `D_WEEKLY_` → `D_MONTHLY_`, so the month outputs sit in
    their own family and the weekly `D_WEEKLY_..._PLAN` tables are never touched."""
    tbl, _label = _level_cfg(level)
    base = tbl[:-len("_CONT")] if tbl.endswith("_CONT") else tbl
    if base.startswith(PFX):
        base = MPFX + base[len(PFX):]
    return base + "_PLAN"


def _ensure_plan_table(conn, tbl):
    """Created lazily on first Generate for that sub-level (same as the weekly file).

    Tables generated before a column was added to `_COLS` are ALTERed in place rather than
    rebuilt — the INSERT names its columns explicitly, so a missing one is a hard failure, and
    dropping the table would throw away every already-generated month. Added columns land at the
    physical end; display order still follows `_COLS` because every read names its columns."""
    coldefs = ", ".join(f"{store} {typ}" for store, _disp, typ in _COLS)
    extra = ", ".join(f"{c} {t}" for c, t in _GEN_EXTRA)
    cur = conn.cursor()
    cur.execute(f"CREATE TABLE IF NOT EXISTS {tbl} ({coldefs}, {extra})")
    have = _table_cols(conn, tbl)
    if have:
        missing = [(s, t) for s, _d, t in _COLS if s not in have]
        for store, typ in missing:
            cur.execute(f"ALTER TABLE {tbl} ADD COLUMN IF NOT EXISTS {store} {typ}")
        if missing:
            logger.info("[sf-month-sublevel] %s: added %d column(s) — %s (existing months keep "
                        "NULL there until re-generated)",
                        tbl, len(missing), ", ".join(s for s, _t in missing))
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


def _generate_sql(conn, key, fy, months, rdcs, filters, generated_by):
    """The (DELETE, INSERT) pair for one level — built without executing, so it can be inspected."""
    tbl = plan_table(key)
    label, cont_tbl, joins, expr = _plan_parts(conn, key, fy)
    frm, where = _live_from_where(conn, cont_tbl, joins, fy, months, rdcs, filters)
    ml = _month_inlist(months)                   # quoted, allow-listed month literals
    store_cols = [c[0] for c in _COLS]
    sel = ", ".join(expr[s] for s in store_cols)
    del_sql = f"DELETE FROM {tbl} WHERE FY_YEAR={_q(fy)} AND FY_MONTH IN ({ml})"
    ins_sql = (f"INSERT INTO {tbl} ({', '.join(store_cols)}, GENERATED_BY, GENERATED_AT) "
               f"SELECT {sel}, {_q(generated_by)}, {_GEN_NOW}\n {frm}\n {where}")
    return tbl, label, cont_tbl, del_sql, ins_sql


def _generate_one(conn, key, fy, months, rdcs, filters, generated_by):
    """DELETE this FY+months from the level's own table, then INSERT ... SELECT them back."""
    tbl, label, cont_tbl, del_sql, ins_sql = _generate_sql(
        conn, key, fy, months, rdcs, filters, generated_by)
    _ensure_plan_table(conn, tbl)
    cur = conn.cursor()
    cur.execute(del_sql)
    deleted = cur.rowcount or 0
    cur.execute(ins_sql)
    inserted = cur.rowcount or 0
    cur.close()
    return {"level": key, "label": label, "table": tbl, "rows": inserted, "deleted": deleted,
            "cont_mode": _cont_mode(conn, cont_tbl)}


def _generate_worker(job_id, keys, fy, months, rdcs, filters, generated_by):
    job = _GEN_JOBS[job_id]
    for key in keys:
        label = LEVELS[key][1]
        job["current"] = label
        t0 = time.time()
        try:
            conn = get_sf_connection()
            try:
                ensure_tables(conn)
                _assert_plan_cols(conn, SAVED_SRC)
                res = _generate_one(conn, key, fy, months, rdcs, filters, generated_by)
            finally:
                conn.close()
            res["ms"] = int((time.time() - t0) * 1000)
            job["results"].append(res)
            job["rows"] += res["rows"]
            job["done"] += 1
        except Exception as e:
            logger.error("[sf-month-sublevel] generate job=%s level=%s failed: %s", job_id, key, e)
            job["results"].append({"level": key, "label": label, "table": plan_table(key),
                                   "rows": 0, "ms": int((time.time() - t0) * 1000), "error": str(e)[:500]})
            job["failed"] += 1
            job["errors"].append(f"{label}: {str(e)[:200]}")
    job["current"] = None
    job["status"] = "done" if not job["failed"] else ("error" if not job["done"] else "partial")
    job["ended"] = True
    job["ended_at"] = datetime.now().isoformat()


@router.post("/generate")
def sf_month_sublevel_generate(req: SubLevelMonthReq):
    """Start a background generate for one / several / all sub-levels for this FY + months."""
    ms = _months_of(req)
    if not req.fy or not ms:
        raise HTTPException(400, "fy and at least one month are required")
    keys = _levels_of(req)
    job_id = uuid.uuid4().hex[:16]
    if len(_GEN_JOBS) > _GEN_JOBS_MAX:                       # keep the newest jobs only
        for old in sorted(_GEN_JOBS, key=lambda j: _GEN_JOBS[j].get("started_at", ""))[:20]:
            if _GEN_JOBS[old].get("ended"):
                _GEN_JOBS.pop(old, None)
    _GEN_JOBS[job_id] = {
        "job_id": job_id, "status": "running", "fy": req.fy, "months": ms,
        "levels": [LEVELS[k][1] for k in keys], "total": len(keys), "done": 0, "failed": 0,
        "rows": 0, "current": None, "results": [], "errors": [], "ended": False,
        "started_at": datetime.now().isoformat(),
    }
    threading.Thread(target=_generate_worker, daemon=True,
                     args=(job_id, keys, req.fy, ms, req.rdcs, req.filters,
                           req.saved_by or "system")).start()
    return {"job_id": job_id, "total": len(keys), "levels": _GEN_JOBS[job_id]["levels"],
            "fy": req.fy, "months": ms}


@router.get("/generate-status/{job_id}")
def sf_month_sublevel_generate_status(job_id: str):
    job = _GEN_JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "unknown job")
    return job


@router.get("/generated-summary")
def sf_month_sublevel_generated_summary():
    """Per sub-level: does its table exist, how many rows, which FY/months, last generated.
    Months are counted DISTINCT and reported in FISCAL order (min/max computed in Python off
    the fiscal index — a SQL MIN/MAX on the month NAME would be alphabetical, i.e. wrong)."""
    out = []
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        for key, (cont_tbl, label) in LEVELS.items():
            tbl = plan_table(key)
            row = {"level": key, "label": label, "table": tbl, "exists": False,
                   "rows": 0, "months": 0, "months_list": [], "fys": "",
                   "min_month": None, "max_month": None,
                   "last_generated_at": None, "last_generated_by": None,
                   "cont_mode": _cont_mode(conn, cont_tbl)}
            if _obj_exists(conn, tbl):
                row["exists"] = True
                try:
                    r = cur.execute(
                        f"SELECT COUNT(*), COUNT(DISTINCT FY_MONTH), "
                        f"LISTAGG(DISTINCT FY_YEAR, ', '), MAX(GENERATED_AT), MAX(GENERATED_BY) "
                        f"FROM {tbl}").fetchone()
                    row.update(rows=int(r[0] or 0), months=int(r[1] or 0), fys=r[2] or "",
                               last_generated_at=r[3].isoformat() if isinstance(r[3], datetime) else r[3],
                               last_generated_by=r[4])
                    mons = [m[0] for m in cur.execute(
                        f"SELECT DISTINCT UPPER(TRIM(FY_MONTH)) FROM {tbl} "
                        f"WHERE FY_MONTH IS NOT NULL ORDER BY 1").fetchall() if m[0]]
                    mons = sorted(mons, key=lambda m: _MONTH_IX.get(m, 99))
                    row["months_list"] = mons
                    row["min_month"] = mons[0] if mons else None
                    row["max_month"] = mons[-1] if mons else None
                except Exception as e:
                    row["error"] = str(e)[:200]
            out.append(row)
    finally:
        conn.close()
    return {"tables": out}


# ── Report View — read back what Generate wrote (no re-join / re-compute) ──────
def _plan_read_sql(conn, level, fy, months, rdcs=None, filters=None, top=None):
    """SELECT over the level's own _PLAN table, same column labels as the live view."""
    _cont, label = _level_cfg(level)
    tbl = plan_table(level)
    items = [f"P.{store} AS {_qa(disp if disp is not None else _sub_header(label))}"
             for store, disp, _t in _COLS]
    ml = _month_inlist(months)
    filt = (_rdc_clause(conn, rdcs, "P.") + build_grid_filter(filters, "P.")
            + _cluster_clause(conn, (filters or {}).get("clusters"), "P."))
    where = f"WHERE P.FY_YEAR={_q(fy)} AND P.FY_MONTH IN ({ml}){filt}"
    tail = f"\n LIMIT {int(top)}" if top else ""
    sql = (f"SELECT {', '.join(items)} FROM {tbl} P\n {where}\n "
           f"ORDER BY {_month_order('P.')}, P.ST_CD, P.MAJ_CAT, P.SUB_VALUE{tail}")
    return sql, tbl, where


def _plan_col_labels(level):
    _cont, label = _level_cfg(level)
    return [(disp if disp is not None else _sub_header(label)) for _s, disp, _t in _COLS]


@router.post("/plan-result")
def sf_month_sublevel_plan_result(req: SubLevelMonthReq):
    """Report View grid — reads the generated table (Generate must have run for this FY/month)."""
    ms = _months_of(req)
    if not req.fy or not ms:
        raise HTTPException(400, "fy and at least one month are required")
    _level_cfg(req.level)
    n = max(1, min(int(req.limit or 5000), 100000))
    tbl = plan_table(req.level)
    conn = get_sf_connection()
    try:
        if not _obj_exists(conn, tbl):
            return {"fy": req.fy, "months": ms, "level": req.level, "table": tbl,
                    "columns": _plan_col_labels(req.level), "rows": [], "total": 0, "shown": 0,
                    "months_in_table": [], "generated_at": None, "generated_by": None,
                    "not_generated": True}
        sql, _t, where = _plan_read_sql(conn, req.level, req.fy, ms, req.rdcs, req.filters, top=n)
        cur = conn.cursor()
        cur.execute(sql)
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        total, gen_at, gen_by = cur.execute(
            f"SELECT COUNT(*), MAX(P.GENERATED_AT), MAX(P.GENERATED_BY) FROM {tbl} P\n {where}").fetchone()
        in_tbl = [r[0] for r in cur.execute(
            f"SELECT DISTINCT UPPER(TRIM(FY_MONTH)) FROM {tbl} WHERE FY_YEAR={_q(req.fy)} "
            f"AND FY_MONTH IS NOT NULL ORDER BY 1").fetchall() if r[0]]
        in_tbl = sorted(in_tbl, key=lambda m: _MONTH_IX.get(m, 99))
    finally:
        conn.close()
    return {"fy": req.fy, "months": ms, "level": req.level, "table": tbl, "columns": cols,
            "rows": rows, "total": int(total or 0), "shown": len(rows), "months_in_table": in_tbl,
            "generated_at": gen_at.isoformat() if isinstance(gen_at, datetime) else gen_at,
            "generated_by": gen_by, "not_generated": not in_tbl}


@router.post("/plan-result-export")
def sf_month_sublevel_plan_result_export(req: SubLevelMonthReq):
    """Report View CSV — streams straight out of the generated table."""
    ms = _months_of(req)
    if not req.fy or not ms:
        raise HTTPException(400, "fy and month(s) required")
    _level_cfg(req.level)
    tbl = plan_table(req.level)
    conn = get_sf_connection()
    if not _obj_exists(conn, tbl):
        conn.close()
        raise HTTPException(400, f"{tbl} does not exist yet — run Generate for this sub-level first")
    sql, _t, _w = _plan_read_sql(conn, req.level, req.fy, ms, req.rdcs, req.filters)
    cur = conn.cursor()
    cur.execute(sql)
    cols = [c[0] for c in cur.description]
    return _stream_csv(cur, cols, f"SF_MONTH_SUBLEVEL_{str(req.level).upper()}_{req.fy}.csv")
