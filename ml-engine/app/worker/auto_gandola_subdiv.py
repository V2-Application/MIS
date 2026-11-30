"""
STORE FLR SUBDIVISION PLAN — an independent AUTO-GANDOLA-style engine that plans at
**Store × Floor × Sub-Division** grain (one level up from the D-Weekly Store × Floor ×
Maj-Cat plan, but — unlike the Division/Seg plans — it KEEPS the physical floor).

It is a faithful MIRROR of `auto_gandola_fast.py`, coarsened `MAJ_CAT → SUB_DIV` while
retaining the floor dimension:
  * grain        : (FY_YEAR, FY_WEEK, ST_CD, FLR, SUB_DIV)
  * fixture pool : the floor's installed fixtures (ST_FLR_FIX) are distributed across the
                   sub-divisions present on that floor — so every window op stays
                   PARTITION BY ST_CD, FLR (exactly like the parent floor engine).
  * inputs       : DERIVED by aggregating the existing Maj-Cat masters — no new uploads.
                   Per-category base quantities are computed as the parent does, then SUMmed
                   Maj-Cat → Sub-Division so the plan reconciles to the category plan:
                     - KPI (6 families) SUMmed to (ST_CD, FLR, SUB_DIV); GM%/STR recomputed
                     - STK_BASE_FIX = SUM(AVG_STK_Q_cat / DENSITY_cat) — per-cat, then summed
                     - NAT_MODEL/MIN/MAX = SUM of the sub-div's categories' values
                     - DENSITY = effective units-per-fix = STW stock / STW base fix
                     - APF / ST_FLR_FIX = floor-level from SPACE_PLAN_STORE_FLOOR (per ST_CD+FL)

FLR is resolved from WEEK_WISE_ST_FLOOR_MASTER keyed on ST_CD+SEG+DIV+SUB_DIV+week (already
sub-div-level, so no maj-cat fan-out on floor). The math (achievement %, national-model share
+ band rounding, MAX/MIN fix, floor balance distribution, final round-off, DISPLAY_STK, STR,
BGT/plan sale qty, NEW/UPC ref-store substitution, and the W/O-CAP fully-uncapped twin set) is
identical to the parent — same helpers, same per-step decimal rounding — with the ref-store
self-join keyed on ST_CD+SUB_DIV.

Adds planner ratios: SPACE_CONTRIBUTION_PCT / SALE_CONTRIBUTION_PCT (share of the FLOOR),
SALE_V (= FINAL_SALE_Q × ASP), SALE_PER_FIX, GM_PSF.

Target table: ST_FLR_SUBDIV_AUTO_GANDOLA (lazy-created by the route as a snapshot clone).
"""
import re
import logging
import pyodbc

from .auto_gandola import (build_conn_str, _short_fy, build_grid_filter,  # noqa: F401
                           assert_kpi_data, grid_source_sql)
from .auto_gandola_fast import (_cast, _sc, _S2, _rev_qty,  # noqa: F401
                                _band_round_nm, _band_round_final, _fams)

logger = logging.getLogger(__name__)

TARGET = "ST_FLR_SUBDIV_AUTO_GANDOLA"


def _out_fams(WK=0, WKCAL=0):
    """Families this engine computes + emits. LYSP_MONTH is dropped as a terminal
    (algorithm-unused) family. Shared _fams stays intact for the base D-Weekly engine."""
    return [f for f in _fams(WK, WKCAL) if f[0] != "LYSP_MONTH"]

REQUIRED_TABLES = [
    "ST_MASTER",
    "PRODUCT_MASTER",
    "ST_MAJCAT_DENSITY_MASTER",
    "SPACE_PLAN_STORE_FLOOR",           # floor installed fixtures + area → ST_FLR_FIX / APF
    "WEEK_WISE_ST_FLOOR_MASTER",        # resolves FLR per ST_CD+SEG+DIV+SUB_DIV+week
    "ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA",
    "WK_WISE_WEIGHTAGE_REF",
]


def check_tables(conn):
    cur = conn.cursor()
    missing = [t for t in REQUIRED_TABLES
               if cur.execute("SELECT OBJECT_ID(?, 'U')", (f"dbo.{t}",)).fetchone()[0] is None]
    cur.close()
    if missing:
        raise SystemExit("Aborting — required tables missing in DEMANFORCASTING: " + ", ".join(missing))
    logger.info("[subdiv] pre-flight: all %d required tables present.", len(REQUIRED_TABLES))


def _sf_chain_cols():
    """SF-only (bk_fld) WK16 columns ported from the base D-Weekly engine: store fixtures,
    the Dimapur model + REV-DIV allocation chains, and ST-FLR BALANCE. Display/reference; the
    only one that feeds the plan is INT_ST_FIX_3 (→ FINAL_FIX_ROUNDOFF on the SF path)."""
    return ["ST_INSTALLED_FIX", "ST_C_ART_FIX", "ST_B_SZ_FIX",
            "DIMAPUR_MODEL_STORES", "MIN_FIX_REV", "MAX_FIX_REV", "DIMAPUR_MODEL",
            "NAT_NEW_MODEL", "FINAL_NAT_MODEL", "NAT_MODEL_CONT_PCT", "ST_DIV_FIX",
            "INT_FIX_1", "MIN_FIX_DIM",
            "MIN_FLR_DIV_FIX", "REM_FLR_DIV_FIX", "REM_FIX", "INT_FIX_2", "INT_FIX_3",
            "ST_MDL_MIN_FIX", "MIN_ST_FLR_DIV_FIX", "REM_ST_FLR_DIV_FIX", "REM_ST_FLR_FIX",
            "INT_ST_FIX_2", "INT_ST_FIX_3", "ST_FLR_BALANCE"]


def _target_cols(bk_fld=False, level="SUB_DIV"):
    """Authoritative ordered output-column list for the Store × Floor × <LEVEL> plan.
    level="SUB_DIV" (default) is the Store×FLR×Sub-Division grain; level="DIV" is the
    Store×FLR×Division grain (floor kept, coarsened one level up — no SUB_DIV column, and
    the growth / GP-PSF / REV-base column names embed the DIV key).
    bk_fld=True (Snowflake) appends the WK16 store-fixture + Dimapur/allocation columns."""
    KEY = level                                   # "SUB_DIV" | "DIV"
    cols = ["ST_CD", "ST_NM", "FLR", "SEG", "DIV"] + (["SUB_DIV"] if level == "SUB_DIV" else []) + \
           ["SSN", "FY_WEEK", "FY_YEAR",
            "ST_FIX", "ST_AREA_SQ_FT", "ST_FLR_FIX", "APF", "DENSITY",
            "NAT_MIN", "NAT_MAX", "NAT_MODEL"]
    if bk_fld:
        cols += _sf_chain_cols()
    for p, _t, _w in _out_fams(0, 0):
        cols += [f"{p}_AVG_STK_Q", f"{p}_AVG_STK_V", f"{p}_AVG_SALE_Q", f"{p}_AVG_SALE_V",
                 f"{p}_AVG_GM_V", f"{p}_GM_PCT", f"{p}_STK_BASE_FIX", f"{p}_AREA",
                 f"{p}_{KEY}_GP_PSF", f"{p}_ST_FLR_GP_PSF", f"{p}_ST_FLR_ACH_PCT",
                 f"{p}_F_ST_FIX", f"{p}_STR"]
    cols += ["LYSP_SSN_AVG_WK_SALE_Q", "LYSP_SSN_AVG_WK_SALE_V",
             "LYSP_SSN_AVG_WK_GM_V", "LYSP_SSN_AVG_WK_GM_PCT", "REV_LYSP_AVG_WK_SALE_Q"]
    for t in ("ST_YTD_AVG_WK_LY", "ST_YTD_AVG_WK_CY", "ST_MAJ_YTD_AVG_WK_LY", "ST_MAJ_YTD_AVG_WK_CY"):
        cols += [f"{t}_SALE_Q", f"{t}_SALE_V", f"{t}_GM_V", f"{t}_GM_PCT", f"REV_{t}_SALE_Q"]
    cols += ["ST_YTD_AVG_WK_GR_PCT", f"ST_{KEY}_YTD_AVG_WK_GR_PCT",
             "REV_SALE_Q_BASE_ON_ST_GR", f"REV_SALE_Q_BASE_ON_ST_{KEY}", "MIN_LYSP_WK_AVG_SALE_Q"]
    # Allocation cascade. REV_MAX removed (terminal); INI_ST_MODEL_FIX restored.
    cols += ["INI_ST_MODEL_FIX", "ST_MODEL_WITH_ROUNDOFF", "FINAL_ST_MODEL_FIX",
             "MAX_FIX", "MIN_FIX", "ST_FLR_BAL", "BAL_FIX", "ST_RMN_BAL_FIX", "INI_FINAL_FIX",
             "FINAL_FIX_ROUNDOFF", "DISPLAY_STK", "FINAL_ST_FLR_BAL",
             "REF_REMARKS", "MIN_STR"]
    for p, _t, _w in _out_fams(0, 0):
        cols += [f"{p}_AUTO_CONTRIBUTION_FIX"]
    # REFERENCE_AUTO_CONTRIBUTION_FIX + BGT_SALE_QTY removed (terminal).
    cols += ["REFERENCE_REVISED_FIX", "SALE_QTY_PD", "FINAL_SALE_Q"]
    # ── W/O CAP twin set (floor-grain, same as the parent). ──
    cols += ["MAX_FIX_WO_CAP", "MIN_FIX_WO_CAP", "BAL_FIX_WO_CAP", "ST_FLR_BAL_WO_CAP",
             "ST_RMN_BAL_FIX_WO_CAP", "INI_FINAL_FIX_WO_CAP", "FINAL_FIX_ROUNDOFF_WO_CAP",
             "REF_REMARKS_WO_CAP", "DISPLAY_STK_WO_CAP", "MIN_STR_WO_CAP",
             "BGT_SALE_QTY_WO_CAP", "SALE_QTY_PD_WO_CAP", "FINAL_SALE_Q_WO_CAP"]
    # ASP kept (reference + feeds the agg's Sale-Val). Terminal ratios SALE_V /
    # SPACE_CONTRIBUTION_PCT / SALE_CONTRIBUTION_PCT / SALE_PER_FIX / GM_PSF removed.
    cols += ["ASP"]
    return cols


_TXT_COLS = {
    "ST_CD": "VARCHAR(20)", "ST_NM": "VARCHAR(255)", "FLR": "VARCHAR(50)",
    "SEG": "VARCHAR(100)", "DIV": "VARCHAR(100)", "SUB_DIV": "VARCHAR(100)",
    "SSN": "VARCHAR(20)", "FY_YEAR": "VARCHAR(20)",
    "REF_REMARKS": "VARCHAR(50)", "REF_REMARKS_WO_CAP": "VARCHAR(50)",
    "DIMAPUR_MODEL_STORES": "VARCHAR(50)",
}


def _col_type(col):
    if col == "FY_WEEK":
        return "INT"
    if col in _TXT_COLS:
        return _TXT_COLS[col]
    return f"DECIMAL(18,{_sc(col)})"


def create_table_ddl(name, tag_cols=False, level="SUB_DIV"):
    defs = []
    if tag_cols:
        defs += ["SESSION_ID VARCHAR(60) NULL", "SAVED_BY VARCHAR(100) NULL",
                 "SAVED_AT DATETIME NULL"]
    defs += [f"[{c}] {_col_type(c)} NULL" for c in _target_cols(level=level)]
    return f"CREATE TABLE dbo.{name} (\n    " + ",\n    ".join(defs) + "\n)"


def _kpi_cat(WK, WKCAL, FY):
    """Per-(ST_CD, MAJ_CAT) RAW KPI sums — density applied per category before rolling up."""
    fams = _out_fams(WK, WKCAL)
    sel = []
    for p, tag, wk in fams:
        def fs(meas, _t=tag, _w=wk):
            return f"SUM(CASE WHEN KPI='{_t}' AND B_FY_WEEK={_w} THEN {meas} END)"
        sel += [
            f"ISNULL({fs('AVG_STK_Q')},0) AS {p}_AVG_STK_Q",
            f"ISNULL({fs('AVG_STK_V')},0) AS {p}_AVG_STK_V",
            f"ISNULL({fs('AVG_SAL_Q')},0) AS {p}_AVG_SALE_Q",
            f"ISNULL({fs('AVG_SAL_V')},0) AS {p}_AVG_SALE_V",
            f"ISNULL({fs('AVG_GM_V')},0)  AS {p}_AVG_GM_V",
        ]
    def ys(tag, meas):
        return f"SUM(CASE WHEN KPI='{tag}' AND B_FY_WEEK={WK} THEN {meas} END)"
    for tag in ("ST_YTD_AVG_WK_CY", "ST_YTD_AVG_WK_LY", "ST_MAJ_YTD_AVG_WK_CY", "ST_MAJ_YTD_AVG_WK_LY"):
        sel += [
            f"ISNULL({ys(tag,'AVG_SAL_Q')},0) AS {tag}_SALE_Q",
            f"ISNULL({ys(tag,'AVG_SAL_V')},0) AS {tag}_SALE_V",
            f"ISNULL({ys(tag,'AVG_GM_V')},0)  AS {tag}_GM_V",
        ]
    return (f"SELECT ST_CD, MAJ_CAT, {', '.join(sel)} "
            f"FROM ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA WITH(NOLOCK) "
            f"WHERE B_FY_WEEK IN ({WK}, {WKCAL}) AND B_FY_YEAR={FY} "
            f"GROUP BY ST_CD, MAJ_CAT")


def build_setbased_statements(WK, FY, WKCAL, FYS, STFILT="", target=None,
                              has_wknat=False, has_mm=False, bk_fld=False, level="SUB_DIV"):
    """Ordered SQL pipeline ending in the INSERT into `target`. Store×FLR×<LEVEL> grain
    (level="SUB_DIV" default; level="DIV" coarsens Sub-Div → Division while KEEPING the floor
    — the floor is still resolved per maj-cat's sub-div, then aggregated to the division within
    each floor). #k (category KPI) → #g (floor×level grid + SUMmed inputs) → #c (ratios + model
    fix + MIN_FIX + W/O-CAP MIN) → #d (MAX_FIX/REF + W/O-CAP) → #e (floor balance + roundoff +
    contribution, capped + W/O-CAP) → INSERT (MIN_STR + sale qty + planner ratios)."""
    tgt = target or TARGET
    KEY = level                                   # "SUB_DIV" | "DIV"
    fams = _out_fams(WK, WKCAL)

    def per(fragments):
        return ", ".join(fragments)

    # bk_fld=True (Snowflake only) matches each store's model to that store's own bookfold
    # status (A.BK_FLD_STATUS via grid_source_sql with_bk); no-match → NAT_MODEL 0.
    if has_wknat:
        if bk_fld:
            wkn_join = (f"LEFT JOIN (SELECT ST_CD, MAJ_CAT, BK_FLD_STATUS, MAX(WK_{WK}) AS NAT_MODEL "
                        "FROM ST_MAJ_CAT_WK_WISE_NAT_MODEL_MASTER WITH (NOLOCK) "
                        f"WHERE FY IN ({FY},{FYS}) GROUP BY ST_CD, MAJ_CAT, BK_FLD_STATUS) WKN "
                        "ON WKN.ST_CD=A.ST_CD AND WKN.MAJ_CAT=A.MAJ_CAT "
                        "AND WKN.BK_FLD_STATUS=A.BK_FLD_STATUS")
        else:
            wkn_join = (f"LEFT JOIN (SELECT ST_CD, MAJ_CAT, MAX(WK_{WK}) AS NAT_MODEL "
                        "FROM ST_MAJ_CAT_WK_WISE_NAT_MODEL_MASTER WITH (NOLOCK) "
                        f"WHERE FY IN ({FY},{FYS}) GROUP BY ST_CD, MAJ_CAT) WKN "
                        "ON WKN.ST_CD=A.ST_CD AND WKN.MAJ_CAT=A.MAJ_CAT")
        nat_model_sum = "CAST(ISNULL(SUM(WKN.NAT_MODEL),0) AS decimal(18,4)) AS NAT_MODEL"
    else:
        wkn_join = ""
        nat_model_sum = "CAST(0 AS decimal(18,4)) AS NAT_MODEL"
    if has_mm:
        mm_join = ("LEFT JOIN (SELECT MAJ_CAT, MAX(MIN_FIX) AS MIN_FIX, MAX(MAX_FIX) AS MAX_FIX "
                   "FROM MAJ_CAT_MIN_MAX_MASTER WITH (NOLOCK) GROUP BY MAJ_CAT) MMX "
                   "ON MMX.MAJ_CAT=A.MAJ_CAT")
        nat_min_sum = "CAST(ISNULL(SUM(MMX.MIN_FIX),0) AS decimal(18,4)) AS NAT_MIN"
        nat_max_sum = "CAST(ISNULL(SUM(MMX.MAX_FIX),0) AS decimal(18,4)) AS NAT_MAX"
    else:
        mm_join = ""
        nat_min_sum = "CAST(0 AS decimal(18,4)) AS NAT_MIN"
        nat_max_sum = "CAST(0 AS decimal(18,4)) AS NAT_MAX"

    # ── SF-only (bk_fld) WK16 raw inputs for #g: store fixtures + Dimapur/ST-DIV joins.
    # DIMAPUR_MODEL is SUMmed maj-cat→sub-div (like NAT_MODEL); ST_DIV_FIX joined by
    # ST_CD+FLR+REV-DIV (REV-DIV derived from the grid SEG/DIV). Derived Dimapur columns are
    # computed post-GROUP-BY in #c (they need the summed NAT/DIMAPUR values). ──
    _revdiv_a = "CASE WHEN A.SEG='GM' THEN (CASE WHEN A.DIV='LS' THEN A.DIV ELSE A.SEG END) ELSE A.DIV END"
    if bk_fld:
        stt_agg = (", SUM(INSTALLED_FIX) AS ST_INSTALLED_FIX, "
                   "SUM(C_ART) AS ST_C_ART_FIX, SUM(BS) AS ST_B_SZ_FIX")
        dim_join = (
            "LEFT JOIN (SELECT ST_CD, MAX(IS_DIMAPUR_MODEL) AS IS_DIMAPUR_MODEL "
            "FROM ST_MASTER WITH (NOLOCK) GROUP BY ST_CD) SMD ON SMD.ST_CD=A.ST_CD "
            f"LEFT JOIN (SELECT MAJ_CAT, MAX(WK_{WK}) AS DIMAPUR_MODEL "
            "FROM ST_MAJ_CAT_WK_WISE_DIMAPUR_MODEL_MASTER WITH (NOLOCK) GROUP BY MAJ_CAT) DMM ON DMM.MAJ_CAT=A.MAJ_CAT "
            "LEFT JOIN (SELECT ST_CD, REV_DIV, FLR, MAX(ST_DIV_FIX) AS ST_DIV_FIX "
            "FROM ST_DIV_FIX_MASTER WITH (NOLOCK) GROUP BY ST_CD, REV_DIV, FLR) SDF "
            f"ON SDF.ST_CD=A.ST_CD AND LTRIM(RTRIM(SDF.REV_DIV))=LTRIM(RTRIM({_revdiv_a})) "
            "AND LTRIM(RTRIM(ISNULL(SDF.FLR,'NA')))=LTRIM(RTRIM(ISNULL(C.FLR,'NA')))")
        dim_grid_raw = (
            "CAST(ISNULL(MAX(STT.ST_INSTALLED_FIX),0) AS decimal(18,4)) AS ST_INSTALLED_FIX, "
            "CAST(ISNULL(MAX(STT.ST_C_ART_FIX),0) AS decimal(18,4)) AS ST_C_ART_FIX, "
            "CAST(ISNULL(MAX(STT.ST_B_SZ_FIX),0) AS decimal(18,4)) AS ST_B_SZ_FIX, "
            "MAX(CASE WHEN UPPER(LTRIM(RTRIM(ISNULL(SMD.IS_DIMAPUR_MODEL,'')))) IN "
            "('Y','YES','1','TRUE','T') THEN 1 ELSE 0 END) AS IS_DIMAPUR, "
            "CAST(ISNULL(SUM(DMM.DIMAPUR_MODEL),0) AS decimal(18,4)) AS DIMAPUR_MODEL_RAW, "
            "CAST(ISNULL(MAX(SDF.ST_DIV_FIX),0) AS decimal(18,4)) AS ST_DIV_FIX,")
    else:
        stt_agg = ""
        dim_join = ""
        dim_grid_raw = ""

    kmk = f"SELECT * INTO #k FROM (\n{_kpi_cat(WK, WKCAL, FY)}\n) qk"

    # ── #g: roll grid × KPI up to (ST_CD, FLR, <LEVEL>). FLR from WEEK_WISE master (still
    # resolved per maj-cat's sub-div); GROUP grain = the chosen KEY. ──
    fam_sums = []
    for p, _t, _w in fams:
        fam_sums += [
            _cast(f"SUM(ISNULL(K.{p}_AVG_STK_Q,0))", f"{p}_AVG_STK_Q") + f" AS {p}_AVG_STK_Q",
            _cast(f"SUM(ISNULL(K.{p}_AVG_STK_V,0))", f"{p}_AVG_STK_V") + f" AS {p}_AVG_STK_V",
            _cast(f"SUM(ISNULL(K.{p}_AVG_SALE_Q,0))", f"{p}_AVG_SALE_Q") + f" AS {p}_AVG_SALE_Q",
            _cast(f"SUM(ISNULL(K.{p}_AVG_SALE_V,0))", f"{p}_AVG_SALE_V") + f" AS {p}_AVG_SALE_V",
            _cast(f"SUM(ISNULL(K.{p}_AVG_GM_V,0))", f"{p}_AVG_GM_V") + f" AS {p}_AVG_GM_V",
            _cast(f"SUM(ISNULL(K.{p}_AVG_STK_Q,0) / NULLIF(A.DENSITY,0))", f"{p}_STK_BASE_FIX")
            + f" AS {p}_STK_BASE_FIX",
        ]
    # ST_YTD store-level → MAX; ST_MAJ_YTD maj-cat → SUM. SALE_Q/SALE_V/GM_V each.
    ytd_sums = []
    for tag, agg in (("ST_YTD_AVG_WK_CY", "MAX"), ("ST_YTD_AVG_WK_LY", "MAX"),
                     ("ST_MAJ_YTD_AVG_WK_CY", "SUM"), ("ST_MAJ_YTD_AVG_WK_LY", "SUM")):
        for meas in ("SALE_Q", "SALE_V", "GM_V"):
            ytd_sums.append(f"CAST(ISNULL({agg}(K.{tag}_{meas}),0) AS decimal(18,4)) AS {tag}_{meas}")
    # DIV level: DIV is the grain key (no SUB_DIV column). SUB_DIV level: DIV descriptive + SUB_DIV key.
    dim_sel = ("MAX(A.SEG) AS SEG, MAX(A.DIV) AS DIV, A.SUB_DIV" if level == "SUB_DIV"
               else "MAX(A.SEG) AS SEG, A.DIV")
    g = f"""
        SELECT
            A.ST_CD, MAX(A.ST_NM) AS ST_NM, ISNULL(C.FLR,'NA') AS FLR,
            {dim_sel},
            MAX(COALESCE(CAL.SSN, A.SSN)) AS SSN,
            CAST({WK} AS INT) AS FY_WEEK, CAST({FY} AS VARCHAR(20)) AS FY_YEAR,
            CAST(ISNULL(MAX(STT.ST_TTL_FIX),0) AS decimal(18,4)) AS ST_FIX,
            CAST(ISNULL(MAX(A.ST_AREA_SQ_FT),0) AS decimal(18,4)) AS ST_AREA_SQ_FT,
            CAST(ISNULL(MAX(SFF.INSTALLED_FIX),0) AS decimal(18,4)) AS ST_FLR_FIX,
            CAST(ISNULL(MAX(SFF.APF),0) AS decimal(18,4)) AS APF,
            {nat_min_sum},
            {nat_max_sum},
            {nat_model_sum},
            {dim_grid_raw}
            {per(fam_sums)},
            {per(ytd_sums)}
        INTO #g
        FROM {grid_source_sql('A', with_bk=bk_fld)}
        LEFT JOIN WEEK_WISE_ST_FLOOR_MASTER C
            ON LTRIM(RTRIM(A.ST_CD))=LTRIM(RTRIM(C.ST_CD))
           AND LTRIM(RTRIM(A.SEG))=LTRIM(RTRIM(C.SEG))
           AND LTRIM(RTRIM(A.DIV))=LTRIM(RTRIM(C.DIV))
           AND LTRIM(RTRIM(A.SUB_DIV))=LTRIM(RTRIM(C.SUB_DIV))
           AND LTRIM(RTRIM(C.FY))={FYS} AND C.FY_WEEK={WK}
        LEFT JOIN (
            SELECT ST_CD, MAX(SSN) AS SSN FROM STG_ST_CALENDAR WITH (NOLOCK)
            WHERE FY={FYS} AND FY_FY_WK={WK} GROUP BY ST_CD
        ) CAL ON CAL.ST_CD = A.ST_CD
        LEFT JOIN #k K ON K.ST_CD=A.ST_CD AND K.MAJ_CAT=A.MAJ_CAT
        LEFT JOIN SPACE_PLAN_STORE_FLOOR SFF WITH (NOLOCK)
               ON SFF.ST_CD = A.ST_CD
              AND LTRIM(RTRIM(SFF.FL)) = LTRIM(RTRIM(ISNULL(C.FLR,'NA')))
        LEFT JOIN (SELECT ST_CD, MAX(ST_TTL_FIX) AS ST_TTL_FIX{stt_agg}
                   FROM SPACE_PLAN_STORE_FLOOR WITH (NOLOCK) GROUP BY ST_CD) STT
               ON STT.ST_CD = A.ST_CD
        {wkn_join}
        {mm_join}
        {dim_join}
        WHERE 1=1{STFILT}
        GROUP BY A.ST_CD, ISNULL(C.FLR,'NA'), A.{KEY}"""

    # ── #c: ratios + area + STR + floor GP-PSF + NM share + model fix + MIN_FIX (+ W/O-CAP). ──
    c1 = per([_cast(f"ISNULL({p}_AVG_GM_V / NULLIF({p}_AVG_SALE_V,0),0)", f"{p}_GM_PCT") + f" AS {p}_GM_PCT" for p, _, _ in fams]
             + [_cast(f"{p}_STK_BASE_FIX * APF", f"{p}_AREA") + f" AS {p}_AREA" for p, _, _ in fams]
             + [_cast(f"ISNULL({p}_AVG_STK_V / NULLIF(CASE WHEN ({p}_AVG_SALE_V-{p}_AVG_GM_V)>0 "
                      f"THEN ({p}_AVG_SALE_V-{p}_AVG_GM_V) ELSE 0 END,0),0)", f"{p}_STR") + f" AS {p}_STR"
                for p, _, _ in fams]
             + [_cast("ISNULL(STW_AVG_STK_Q / NULLIF(STW_STK_BASE_FIX,0),0)", "DENSITY") + " AS DENSITY",
                _cast("LY_SSN_AVG_SALE_Q", "LYSP_SSN_AVG_WK_SALE_Q") + " AS LYSP_SSN_AVG_WK_SALE_Q",
                _cast("LY_SSN_AVG_SALE_V", "LYSP_SSN_AVG_WK_SALE_V") + " AS LYSP_SSN_AVG_WK_SALE_V",
                _cast("LY_SSN_AVG_GM_V", "LYSP_SSN_AVG_WK_GM_V") + " AS LYSP_SSN_AVG_WK_GM_V",
                _cast("ISNULL(LY_SSN_AVG_GM_V / NULLIF(LY_SSN_AVG_SALE_V,0),0)", "LYSP_SSN_AVG_WK_GM_PCT") + " AS LYSP_SSN_AVG_WK_GM_PCT",
                _cast("ISNULL(ST_YTD_AVG_WK_CY_SALE_Q / NULLIF(ST_YTD_AVG_WK_LY_SALE_Q,0) - 1,0)", "ST_YTD_AVG_WK_GR_PCT") + " AS ST_YTD_AVG_WK_GR_PCT",
                _cast("ISNULL(ST_MAJ_YTD_AVG_WK_CY_SALE_Q / NULLIF(ST_MAJ_YTD_AVG_WK_LY_SALE_Q,0) - 1,0)", f"ST_{KEY}_YTD_AVG_WK_GR_PCT") + f" AS ST_{KEY}_YTD_AVG_WK_GR_PCT"]
             + [_cast(f"ISNULL({t}_GM_V / NULLIF({t}_SALE_V,0),0)", f"{t}_GM_PCT") + f" AS {t}_GM_PCT"
                for t in ("ST_YTD_AVG_WK_CY", "ST_YTD_AVG_WK_LY", "ST_MAJ_YTD_AVG_WK_CY", "ST_MAJ_YTD_AVG_WK_LY")])
    c2 = per([f"CAST({_rev_qty('LYSP_SSN_AVG_WK')} AS decimal(18,4)) AS REV_LYSP_AVG_WK_SALE_Q"]
             + [f"CAST({_rev_qty(t)} AS decimal(18,4)) AS REV_{t}_SALE_Q"
                for t in ("ST_YTD_AVG_WK_CY", "ST_YTD_AVG_WK_LY", "ST_MAJ_YTD_AVG_WK_CY", "ST_MAJ_YTD_AVG_WK_LY")]
             + [_cast(f"ISNULL({p}_AVG_GM_V / NULLIF({p}_AREA,0),0)", f"{p}_{KEY}_GP_PSF") + f" AS {p}_{KEY}_GP_PSF" for p, _, _ in fams]
             + [f"SUM({p}_AVG_GM_V) OVER (PARTITION BY ST_CD, FLR) AS floorGM_{p}" for p, _, _ in fams]
             + [f"SUM({p}_AREA) OVER (PARTITION BY ST_CD, FLR) AS floorAREA_{p}" for p, _, _ in fams]
             + ["SUM(NAT_MODEL) OVER (PARTITION BY ST_CD, FLR) AS TOTAL_NAT_MODEL"])
    flr = []
    for p, _, _ in fams:
        src = "LW" if p == "LY_SSN" else p   # LY_SSN floor GP PSF reuses LW (proc quirk)
        flr.append(_cast(f"ISNULL(floorGM_{src} / NULLIF(floorAREA_{src},0),0)", f"{p}_ST_FLR_GP_PSF") + f" AS {p}_ST_FLR_GP_PSF")
    c3 = per(flr
             + ["(CAST(NAT_MODEL AS FLOAT)/NULLIF(TOTAL_NAT_MODEL,0))*ST_FLR_FIX AS NM_SHARE",
                "CAST(ISNULL(REV_LYSP_AVG_WK_SALE_Q * LEAST(3.0, 1 + ISNULL(ST_YTD_AVG_WK_GR_PCT,0) * 0.70),0) AS decimal(18,4)) AS REV_SALE_Q_BASE_ON_ST_GR",
                f"CAST(ISNULL(REV_LYSP_AVG_WK_SALE_Q * LEAST(3.0, 1 + ISNULL(ST_{KEY}_YTD_AVG_WK_GR_PCT,0) * 0.70),0) AS decimal(18,4)) AS REV_SALE_Q_BASE_ON_ST_{KEY}",
                "CAST(GREATEST(ISNULL(REV_LYSP_AVG_WK_SALE_Q,0) * 0.80, 0) AS decimal(18,4)) AS MIN_LYSP_WK_AVG_SALE_Q"])
    c4 = per([_cast(f"ISNULL({p}_{KEY}_GP_PSF / NULLIF({p}_ST_FLR_GP_PSF,0),0)", f"{p}_ST_FLR_ACH_PCT") + f" AS {p}_ST_FLR_ACH_PCT" for p, _, _ in fams]
             + [_cast("ISNULL(NM_SHARE,0)", "INI_ST_MODEL_FIX") + " AS INI_ST_MODEL_FIX",
                _cast(_band_round_nm("NM_SHARE"), "ST_MODEL_WITH_ROUNDOFF") + " AS ST_MODEL_WITH_ROUNDOFF"])
    s_final_model = _cast("CASE WHEN NAT_MODEL > 0 AND FLR <> 'NA' THEN GREATEST(NAT_MIN, LEAST(NAT_MAX, ST_MODEL_WITH_ROUNDOFF)) ELSE 0 END", "FINAL_ST_MODEL_FIX")
    s_min_fix = _cast("ISNULL(CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN GREATEST(NAT_MIN, "
                      f"LEAST(FINAL_ST_MODEL_FIX * (SELECT MAX([NAT MODEL]) FROM WK_WISE_WEIGHTAGE_REF "
                      f"WHERE [WEEK]={WK} AND [FISCAL YEAR]={FYS}))) END, 0)", "MIN_FIX")
    s_min_fix_wo = _cast("ISNULL(CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN GREATEST(NAT_MIN, FINAL_ST_MODEL_FIX) END, 0)",
                         "MIN_FIX_WO_CAP")
    c5 = per([_cast(f"{p}_STK_BASE_FIX * {p}_ST_FLR_ACH_PCT", f"{p}_F_ST_FIX") + f" AS {p}_F_ST_FIX" for p, _, _ in fams]
             + [s_final_model + " AS FINAL_ST_MODEL_FIX"])
    if bk_fld:
        # SF Dimapur base (post-aggregation, over the summed NAT/DIMAPUR values). Faithful to
        # the base engine, with MAJ_CAT→SUB_DIV grain and REV-DIV derived from SEG/DIV.
        _revdiv = "CASE WHEN SEG='GM' THEN (CASE WHEN DIV='LS' THEN DIV ELSE SEG END) ELSE DIV END"
        _min_fix_rev = ("CASE WHEN SSN IN ('OC','GM_W') THEN NAT_MIN "
                        "WHEN SEG='GM' THEN NAT_MIN "
                        "ELSE (CASE WHEN ST_FIX>=300 THEN 1 ELSE 0.5 END)*NAT_MIN END")
        _max_fix_rev = ("CASE WHEN SEG='GM' THEN NAT_MAX ELSE GREATEST("
                        "NAT_MODEL, NAT_MAX, CASE WHEN (NAT_MAX+NAT_MODEL)>0 THEN 0 ELSE 2 END) END")
        _nat_new = "CASE WHEN SEG='GM' AND IS_DIMAPUR=1 THEN DIMAPUR_MODEL_RAW ELSE NAT_MODEL END"
        _final_nat = f"CASE WHEN FLR='NA' THEN 0 ELSE {_nat_new} END"
        s7 = per([
            _cast(_min_fix_rev, "MIN_FIX_REV") + " AS MIN_FIX_REV",
            _cast(_max_fix_rev, "MAX_FIX_REV") + " AS MAX_FIX_REV",
            _cast("CASE WHEN IS_DIMAPUR=1 THEN DIMAPUR_MODEL_RAW ELSE 0 END", "DIMAPUR_MODEL") + " AS DIMAPUR_MODEL",
            _cast(_nat_new, "NAT_NEW_MODEL") + " AS NAT_NEW_MODEL",
            _cast(_final_nat, "FINAL_NAT_MODEL") + " AS FINAL_NAT_MODEL",
            "CAST(CASE WHEN IS_DIMAPUR=1 THEN ST_CD ELSE '' END AS VARCHAR(50)) AS DIMAPUR_MODEL_STORES",
        ])
        s8 = per([
            _cast(f"ISNULL(FINAL_NAT_MODEL / NULLIF(SUM(FINAL_NAT_MODEL) OVER (PARTITION BY ST_CD, FLR, {_revdiv}),0),0)",
                  "NAT_MODEL_CONT_PCT") + " AS NAT_MODEL_CONT_PCT",
            _cast("CASE WHEN FINAL_NAT_MODEL>0 THEN MIN_FIX_REV ELSE 0 END", "MIN_FIX_DIM") + " AS MIN_FIX_DIM",
        ])
        s9 = per([_cast("LEAST(MAX_FIX_REV, GREATEST(NAT_MODEL_CONT_PCT * ST_DIV_FIX, 0))", "INT_FIX_1") + " AS INT_FIX_1"])
        c = f"""
        ;WITH s1 AS (SELECT *, {c1} FROM #g),
              s2 AS (SELECT *, {c2} FROM s1),
              s3 AS (SELECT *, {c3} FROM s2),
              s4 AS (SELECT *, {c4} FROM s3),
              s5 AS (SELECT *, {c5} FROM s4),
              s6 AS (SELECT *, {s_min_fix} AS MIN_FIX, {s_min_fix_wo} AS MIN_FIX_WO_CAP FROM s5),
              s7 AS (SELECT *, {s7} FROM s6),
              s8 AS (SELECT *, {s8} FROM s7),
              s9 AS (SELECT *, {s9} FROM s8)
        SELECT * INTO #c FROM s9"""
    else:
        c = f"""
        ;WITH s1 AS (SELECT *, {c1} FROM #g),
              s2 AS (SELECT *, {c2} FROM s1),
              s3 AS (SELECT *, {c3} FROM s2),
              s4 AS (SELECT *, {c4} FROM s3),
              s5 AS (SELECT *, {c5} FROM s4),
              s6 AS (SELECT *, {s_min_fix} AS MIN_FIX, {s_min_fix_wo} AS MIN_FIX_WO_CAP FROM s5)
        SELECT * INTO #c FROM s6"""

    # ── #d: MAX_FIX + REF_REMARKS (+ W/O-CAP) — ref-store self-join (ST_CD+<LEVEL>). ──
    ref_on = ("R.ST_CD = CASE WHEN SM.STATUS IN ('NEW','UPC') THEN SM.REF_ST_CD ELSE T.ST_CD END "
              f"AND R.{KEY} = T.{KEY}")
    weight_join = ("LEFT JOIN WK_WISE_WEIGHTAGE_REF W WITH (NOLOCK) "
                   "ON T.FY_WEEK = W.[WEEK] AND CONCAT(LEFT(T.FY_YEAR,4),'-',RIGHT(T.FY_YEAR,2)) = W.[FISCAL YEAR]")
    greatest6 = """GREATEST(
            ISNULL(R.LW_F_ST_FIX,0)        * ISNULL(W.LW,0),
            ISNULL(R.LW4_F_ST_FIX,0)       * ISNULL(W.[L-4WK AVG],0),
            ISNULL(R.STW_F_ST_FIX,0)       * ISNULL(W.[SSN-TL-WK AVG],0),
            ISNULL(R.LY_SSN_F_ST_FIX,0)    * ISNULL(W.[LYSP-SSN-WK-AVG],0),
            ISNULL(R.FINAL_ST_MODEL_FIX,0) * ISNULL(W.[NAT MODEL],0),
            ISNULL(R.LYSP_WK_F_ST_FIX,0)   * ISNULL(W.[LYSP WK],0))"""
    ref_remarks = """CASE WHEN T.ST_MODEL_WITH_ROUNDOFF > 0 THEN
            CASE GREATEST(
                    ISNULL(ISNULL(R.LW_F_ST_FIX,0)        * ISNULL(W.LW,0),0),
                    ISNULL(ISNULL(R.LW4_F_ST_FIX,0)       * ISNULL(W.[L-4WK AVG],0),0),
                    ISNULL(ISNULL(R.STW_F_ST_FIX,0)       * ISNULL(W.[SSN-TL-WK AVG],0),0),
                    ISNULL(ISNULL(R.LY_SSN_F_ST_FIX,0)    * ISNULL(W.[LYSP-SSN-WK-AVG],0),0),
                    ISNULL(ISNULL(R.FINAL_ST_MODEL_FIX,0) * ISNULL(W.[NAT MODEL],0),0),
                    ISNULL(ISNULL(R.LYSP_WK_F_ST_FIX,0)   * ISNULL(W.[LYSP WK],0),0))
                WHEN ISNULL(ISNULL(R.LW_F_ST_FIX,0)        * ISNULL(W.LW,0),0)               THEN 'LAST WEEK REF'
                WHEN ISNULL(ISNULL(R.LW4_F_ST_FIX,0)       * ISNULL(W.[L-4WK AVG],0),0)      THEN 'LAST 4 WEEK REF'
                WHEN ISNULL(ISNULL(R.STW_F_ST_FIX,0)       * ISNULL(W.[SSN-TL-WK AVG],0),0)  THEN 'SSN TILL WEEK REF'
                WHEN ISNULL(ISNULL(R.LY_SSN_F_ST_FIX,0)    * ISNULL(W.[LYSP-SSN-WK-AVG],0),0) THEN 'LASTYEAR SSN REF'
                WHEN ISNULL(ISNULL(R.FINAL_ST_MODEL_FIX,0) * ISNULL(W.[NAT MODEL],0),0)      THEN 'ST MODEL REF'
                WHEN ISNULL(ISNULL(R.LYSP_WK_F_ST_FIX,0)   * ISNULL(W.[LYSP WK],0),0)        THEN 'LYSP WK REF'
                ELSE '' END
            ELSE '' END"""
    greatest6_wo = """GREATEST(
            ISNULL(R.LW_F_ST_FIX,0),
            ISNULL(R.LW4_F_ST_FIX,0),
            ISNULL(R.STW_F_ST_FIX,0),
            ISNULL(R.LY_SSN_F_ST_FIX,0),
            ISNULL(R.FINAL_ST_MODEL_FIX,0),
            ISNULL(R.LYSP_WK_F_ST_FIX,0))"""
    ref_remarks_wo = """CASE WHEN T.ST_MODEL_WITH_ROUNDOFF > 0 THEN
            CASE GREATEST(
                    ISNULL(R.LW_F_ST_FIX,0),
                    ISNULL(R.LW4_F_ST_FIX,0),
                    ISNULL(R.STW_F_ST_FIX,0),
                    ISNULL(R.LY_SSN_F_ST_FIX,0),
                    ISNULL(R.FINAL_ST_MODEL_FIX,0),
                    ISNULL(R.LYSP_WK_F_ST_FIX,0))
                WHEN ISNULL(R.LW_F_ST_FIX,0)        THEN 'LAST WEEK REF'
                WHEN ISNULL(R.LW4_F_ST_FIX,0)       THEN 'LAST 4 WEEK REF'
                WHEN ISNULL(R.STW_F_ST_FIX,0)       THEN 'SSN TILL WEEK REF'
                WHEN ISNULL(R.LY_SSN_F_ST_FIX,0)    THEN 'LASTYEAR SSN REF'
                WHEN ISNULL(R.FINAL_ST_MODEL_FIX,0) THEN 'ST MODEL REF'
                WHEN ISNULL(R.LYSP_WK_F_ST_FIX,0)   THEN 'LYSP WK REF'
                ELSE '' END
            ELSE '' END"""
    d = f"""
        SELECT T.*,
            CASE WHEN SM.ST_CD IS NULL THEN 0 ELSE {_cast(greatest6, "MAX_FIX")} END AS MAX_FIX,
            CASE WHEN SM.ST_CD IS NULL THEN NULL ELSE {ref_remarks} END AS REF_REMARKS,
            CASE WHEN SM.ST_CD IS NULL THEN 0 ELSE {_cast(greatest6_wo, "MAX_FIX_WO_CAP")} END AS MAX_FIX_WO_CAP,
            CASE WHEN SM.ST_CD IS NULL THEN NULL ELSE {ref_remarks_wo} END AS REF_REMARKS_WO_CAP
        INTO #d
        FROM #c T
        {weight_join}
        LEFT JOIN ST_MASTER SM WITH (NOLOCK) ON T.ST_CD = SM.ST_CD
        LEFT JOIN #c R ON {ref_on}"""

    # ── #e: floor balance distribution → roundoff → DISPLAY_STK → floor contribution. ──
    stflrbal = _cast("CASE WHEN FLR='NA' THEN 0 ELSE ISNULL(ST_FLR_FIX,0) - ISNULL(SUM(MIN_FIX) OVER (PARTITION BY ST_CD, FLR),0) END", "ST_FLR_BAL")
    balfix = _cast("ISNULL(CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN CASE WHEN (MAX_FIX-MIN_FIX) < 0 THEN 0 ELSE (MAX_FIX-MIN_FIX) END END,0)", "BAL_FIX")
    rmn = _cast("ISNULL((BAL_FIX / NULLIF(SUM(BAL_FIX) OVER (PARTITION BY ST_CD, FLR),0)) * GREATEST(ST_FLR_BAL,0), 0)", "ST_RMN_BAL_FIX")
    inifin = _cast("CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN LEAST(MIN_FIX + ST_RMN_BAL_FIX, NAT_MAX) ELSE 0 END", "INI_FINAL_FIX")
    # SF (bk_fld): FINAL_FIX_ROUNDOFF band-rounds INT_ST_FIX_3 (the chain-B capped final); MSSQL keeps INI_FINAL_FIX.
    froff = _cast(_band_round_final("INT_ST_FIX_3" if bk_fld else "INI_FINAL_FIX"), "FINAL_FIX_ROUNDOFF")
    disp = _cast("FINAL_FIX_ROUNDOFF * DENSITY", "DISPLAY_STK")
    fsfb = _cast("CASE WHEN FLR='NA' THEN ISNULL(ST_FLR_FIX,0) - ISNULL(SUM(FINAL_FIX_ROUNDOFF) OVER (PARTITION BY ST_CD, FLR),0) END", "FINAL_ST_FLR_BAL")
    stflrbal_wo = _cast("CASE WHEN FLR='NA' THEN 0 ELSE ISNULL(ST_FLR_FIX,0) - ISNULL(SUM(MIN_FIX_WO_CAP) OVER (PARTITION BY ST_CD, FLR),0) END", "ST_FLR_BAL_WO_CAP")
    balfix_wo = _cast("ISNULL(CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN CASE WHEN (MAX_FIX_WO_CAP-MIN_FIX_WO_CAP) < 0 THEN 0 ELSE (MAX_FIX_WO_CAP-MIN_FIX_WO_CAP) END END,0)", "BAL_FIX_WO_CAP")
    rmn_wo = _cast("ISNULL((BAL_FIX_WO_CAP / NULLIF(SUM(BAL_FIX_WO_CAP) OVER (PARTITION BY ST_CD, FLR),0)) * GREATEST(ST_FLR_BAL_WO_CAP,0), 0)", "ST_RMN_BAL_FIX_WO_CAP")
    inifin_wo = _cast("CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN (MIN_FIX_WO_CAP + ST_RMN_BAL_FIX_WO_CAP) ELSE 0 END", "INI_FINAL_FIX_WO_CAP")
    froff_wo = _cast(_band_round_final("INI_FINAL_FIX_WO_CAP"), "FINAL_FIX_ROUNDOFF_WO_CAP")
    disp_wo = _cast("FINAL_FIX_ROUNDOFF_WO_CAP * DENSITY", "DISPLAY_STK_WO_CAP")
    fam_contrib = ", ".join(
        _cast(f"ISNULL({p}_F_ST_FIX / NULLIF(SUM({p}_F_ST_FIX) OVER (PARTITION BY ST_CD, FLR),0),0)",
              f"{p}_AUTO_CONTRIBUTION_FIX") + f" AS {p}_AUTO_CONTRIBUTION_FIX"
        for p, _t, _w in fams)
    ref_rev = """CASE WHEN REF_REMARKS='LAST WEEK REF'     THEN LW_F_ST_FIX
                      WHEN REF_REMARKS='LAST 4 WEEK REF'   THEN LW4_F_ST_FIX
                      WHEN REF_REMARKS='SSN TILL WEEK REF' THEN STW_F_ST_FIX
                      WHEN REF_REMARKS='LASTYEAR SSN REF'  THEN LY_SSN_F_ST_FIX
                      WHEN REF_REMARKS='LYSP WK REF'       THEN LYSP_WK_F_ST_FIX
                      WHEN REF_REMARKS='ST MODEL REF'      THEN FINAL_ST_MODEL_FIX
                      ELSE 0 END"""
    # SF (bk_fld): fold the two REV-DIV allocation chains into #e (ch1–ch4) before the balance
    # chain, so FINAL_FIX_ROUNDOFF (a4) can band-round INT_ST_FIX_3. Same rules as the base engine.
    if bk_fld:
        _rd = "CASE WHEN SEG='GM' THEN (CASE WHEN DIV='LS' THEN DIV ELSE SEG END) ELSE DIV END"
        _pfld = f"PARTITION BY ST_CD, FLR, {_rd}"
        _pfl = "PARTITION BY ST_CD, FLR"
        _capA = "CASE WHEN SEG='GM' THEN GREATEST(MAX_FIX_REV,0) ELSE MAX_FIX_REV END"
        ch1 = per([
            _cast(f"ISNULL(ST_FLR_FIX,0) - ISNULL(SUM(FINAL_ST_MODEL_FIX) OVER ({_pfl}),0)", "ST_FLR_BALANCE") + " AS ST_FLR_BALANCE",
            _cast(f"SUM(MIN_FIX_DIM) OVER ({_pfld})", "MIN_FLR_DIV_FIX") + " AS MIN_FLR_DIV_FIX",
            _cast("GREATEST(INT_FIX_1 - MIN_FIX_DIM, 0)", "REM_FIX") + " AS REM_FIX",
            _cast("MIN_FIX_DIM", "ST_MDL_MIN_FIX") + " AS ST_MDL_MIN_FIX",
            _cast(f"SUM(MIN_FIX_DIM) OVER ({_pfld})", "MIN_ST_FLR_DIV_FIX") + " AS MIN_ST_FLR_DIV_FIX",
            _cast("GREATEST(MAX_FIX - MIN_FIX_DIM, 0)", "REM_ST_FLR_FIX") + " AS REM_ST_FLR_FIX",
        ])
        ch2 = per([
            _cast("GREATEST(ST_DIV_FIX - MIN_FLR_DIV_FIX, 0)", "REM_FLR_DIV_FIX") + " AS REM_FLR_DIV_FIX",
            _cast("GREATEST(ST_DIV_FIX - MIN_ST_FLR_DIV_FIX, 0)", "REM_ST_FLR_DIV_FIX") + " AS REM_ST_FLR_DIV_FIX",
        ])
        ch3 = per([
            _cast(f"ISNULL(REM_FIX / NULLIF(SUM(REM_FIX) OVER ({_pfld}),0),0) * REM_FLR_DIV_FIX", "INT_FIX_2") + " AS INT_FIX_2",
            _cast(f"ISNULL(REM_ST_FLR_FIX / NULLIF(SUM(REM_ST_FLR_FIX) OVER ({_pfld}),0),0) * REM_ST_FLR_DIV_FIX", "INT_ST_FIX_2") + " AS INT_ST_FIX_2",
        ])
        ch4 = per([
            _cast(f"LEAST({_capA}, MIN_FIX_DIM + INT_FIX_2)", "INT_FIX_3") + " AS INT_FIX_3",
            _cast(f"LEAST({_capA}, ST_MDL_MIN_FIX + INT_ST_FIX_2)", "INT_ST_FIX_3") + " AS INT_ST_FIX_3",
        ])
        e = f"""
        ;WITH ch1 AS ( SELECT *, {ch1} FROM #d ),
        ch2 AS ( SELECT *, {ch2} FROM ch1 ),
        ch3 AS ( SELECT *, {ch3} FROM ch2 ),
        ch4 AS ( SELECT *, {ch4} FROM ch3 ),
        a1 AS ( SELECT *, {stflrbal} AS ST_FLR_BAL, {balfix} AS BAL_FIX,
                          {stflrbal_wo} AS ST_FLR_BAL_WO_CAP, {balfix_wo} AS BAL_FIX_WO_CAP FROM ch4 ),
        a2 AS ( SELECT *, {rmn} AS ST_RMN_BAL_FIX, {rmn_wo} AS ST_RMN_BAL_FIX_WO_CAP FROM a1 ),
        a3 AS ( SELECT *, {inifin} AS INI_FINAL_FIX, {inifin_wo} AS INI_FINAL_FIX_WO_CAP FROM a2 ),
        a4 AS ( SELECT *, {froff} AS FINAL_FIX_ROUNDOFF, {froff_wo} AS FINAL_FIX_ROUNDOFF_WO_CAP FROM a3 ),
        a5 AS ( SELECT *, {disp} AS DISPLAY_STK, {disp_wo} AS DISPLAY_STK_WO_CAP FROM a4 ),
        a6 AS ( SELECT *, {fsfb} AS FINAL_ST_FLR_BAL FROM a5 ),
        a7 AS ( SELECT *, {_cast(ref_rev, "REFERENCE_REVISED_FIX")} AS REFERENCE_REVISED_FIX FROM a6 ),
        a8 AS ( SELECT *, {fam_contrib} FROM a7 )
        SELECT * INTO #e FROM a8"""
    else:
        e = f"""
        ;WITH a1 AS ( SELECT *, {stflrbal} AS ST_FLR_BAL, {balfix} AS BAL_FIX,
                              {stflrbal_wo} AS ST_FLR_BAL_WO_CAP, {balfix_wo} AS BAL_FIX_WO_CAP FROM #d ),
        a2 AS ( SELECT *, {rmn} AS ST_RMN_BAL_FIX, {rmn_wo} AS ST_RMN_BAL_FIX_WO_CAP FROM a1 ),
        a3 AS ( SELECT *, {inifin} AS INI_FINAL_FIX, {inifin_wo} AS INI_FINAL_FIX_WO_CAP FROM a2 ),
        a4 AS ( SELECT *, {froff} AS FINAL_FIX_ROUNDOFF, {froff_wo} AS FINAL_FIX_ROUNDOFF_WO_CAP FROM a3 ),
        a5 AS ( SELECT *, {disp} AS DISPLAY_STK, {disp_wo} AS DISPLAY_STK_WO_CAP FROM a4 ),
        a6 AS ( SELECT *, {fsfb} AS FINAL_ST_FLR_BAL FROM a5 ),
        a7 AS ( SELECT *, {_cast(ref_rev, "REFERENCE_REVISED_FIX")} AS REFERENCE_REVISED_FIX FROM a6 ),
        a8 AS ( SELECT *, {fam_contrib} FROM a7 )
        SELECT * INTO #e FROM a8"""

    # ── final INSERT: MIN_STR (+ W/O-CAP) + sale qty (+ W/O-CAP) + planner ratios. ──
    str_pick = """CASE WHEN R.REF_REMARKS='LAST WEEK REF'     THEN R.LW_STR
                       WHEN R.REF_REMARKS='LAST 4 WEEK REF'   THEN R.LW4_STR
                       WHEN R.REF_REMARKS='SSN TILL WEEK REF' THEN R.STW_STR
                       WHEN R.REF_REMARKS='LASTYEAR SSN REF'  THEN R.LY_SSN_STR
                       WHEN R.REF_REMARKS='LYSP WK REF'       THEN R.LYSP_WK_STR
                       WHEN R.REF_REMARKS='ST MODEL REF'      THEN 45
                       ELSE 45 END"""
    min_str = (f"CASE WHEN SM.ST_CD IS NULL THEN 0 ELSE "
               f"{_cast(f'ISNULL(CASE WHEN T.DISPLAY_STK > 0 THEN CASE WHEN {str_pick} < 10 THEN 10 ELSE {str_pick} END END, 0)', 'MIN_STR')} END")
    str_pick_wo = """CASE WHEN R.REF_REMARKS_WO_CAP='LAST WEEK REF'     THEN R.LW_STR
                          WHEN R.REF_REMARKS_WO_CAP='LAST 4 WEEK REF'   THEN R.LW4_STR
                          WHEN R.REF_REMARKS_WO_CAP='SSN TILL WEEK REF' THEN R.STW_STR
                          WHEN R.REF_REMARKS_WO_CAP='LASTYEAR SSN REF'  THEN R.LY_SSN_STR
                          WHEN R.REF_REMARKS_WO_CAP='LYSP WK REF'       THEN R.LYSP_WK_STR
                          WHEN R.REF_REMARKS_WO_CAP='ST MODEL REF'      THEN 45
                          ELSE 45 END"""
    min_str_wo = (f"CASE WHEN SM.ST_CD IS NULL THEN 0 ELSE "
                  f"{_cast(f'ISNULL(CASE WHEN T.DISPLAY_STK_WO_CAP > 0 THEN CASE WHEN {str_pick_wo} < 10 THEN 10 ELSE {str_pick_wo} END END, 0)', 'MIN_STR_WO_CAP')} END")
    asp = _cast("ISNULL(T.STW_AVG_SALE_V / NULLIF(T.STW_AVG_SALE_Q,0),0)", "ASP")
    sale = _cast("ISNULL((DISPLAY_STK / NULLIF(MIN_STR,0)),0)", "SALE_QTY_PD")
    final_q = _cast("GREATEST(" + sale + f", REV_SALE_Q_BASE_ON_ST_GR, REV_SALE_Q_BASE_ON_ST_{KEY}, "
                    "MIN_LYSP_WK_AVG_SALE_Q, 0)", "FINAL_SALE_Q")
    sale_wo = _cast("ISNULL((DISPLAY_STK_WO_CAP / NULLIF(MIN_STR_WO_CAP,0)),0)", "SALE_QTY_PD_WO_CAP")
    bgt_wo = _cast("ISNULL((DISPLAY_STK_WO_CAP / NULLIF(MIN_STR_WO_CAP,0)),0) * 7", "BGT_SALE_QTY_WO_CAP")
    final_q_wo = _cast("GREATEST(" + sale_wo + f", REV_SALE_Q_BASE_ON_ST_GR, REV_SALE_Q_BASE_ON_ST_{KEY}, "
                       "MIN_LYSP_WK_AVG_SALE_Q, 0)", "FINAL_SALE_Q_WO_CAP")

    cols = _target_cols(bk_fld, level=level)
    insert_cols = ", ".join(f"[{c}]" for c in cols)
    final_stage = {"MIN_STR", "MIN_STR_WO_CAP", "ASP", "SALE_QTY_PD", "FINAL_SALE_Q",
                   "BGT_SALE_QTY_WO_CAP", "SALE_QTY_PD_WO_CAP", "FINAL_SALE_Q_WO_CAP"}
    e_cols = [cn for cn in cols if cn not in final_stage]
    newupc_ref = {"REV_SALE_Q_BASE_ON_ST_GR", f"REV_SALE_Q_BASE_ON_ST_{KEY}", "MIN_LYSP_WK_AVG_SALE_Q"}

    def _isel(cn):
        if cn in newupc_ref:
            return f"CASE WHEN SM.STATUS IN ('NEW','UPC') THEN ISNULL(R.[{cn}],0) ELSE T.[{cn}] END AS [{cn}]"
        return f"T.[{cn}]"
    msx_sel = (", ".join(_isel(cn) for cn in e_cols)
               + f", {min_str} AS MIN_STR, {min_str_wo} AS MIN_STR_WO_CAP, {asp} AS ASP")
    # BGT_SALE_QTY (capped) + GM_PSF removed (terminal); W/O-CAP sale-qty twins kept.
    m2_extra = (f"{sale} AS SALE_QTY_PD, {final_q} AS FINAL_SALE_Q, "
                f"{bgt_wo} AS BGT_SALE_QTY_WO_CAP, {sale_wo} AS SALE_QTY_PD_WO_CAP, "
                f"{final_q_wo} AS FINAL_SALE_Q_WO_CAP")
    # NAT_MIN/NAT_MAX/NAT_MODEL/DENSITY are category-level masters with no sub-div-level source —
    # reported as 0 (the internal cascade still uses the real category models). Terminal ratios removed.
    outer_map = {
        "NAT_MIN":   "CAST(0 AS decimal(18,4))",
        "NAT_MAX":   "CAST(0 AS decimal(18,4))",
        "NAT_MODEL": "CAST(0 AS decimal(18,4))",
        "DENSITY":   "CAST(0 AS decimal(18,4))",
    }
    outer_sel = ", ".join((f"{outer_map[cn]} AS [{cn}]" if cn in outer_map else f"[{cn}]") for cn in cols)
    final = f"""
        ;WITH msx AS (
            SELECT {msx_sel}
            FROM #e T
            LEFT JOIN ST_MASTER SM WITH (NOLOCK) ON T.ST_CD = SM.ST_CD
            LEFT JOIN #e R ON {ref_on}
        ),
        m2 AS ( SELECT *, {m2_extra} FROM msx )
        INSERT INTO {tgt} ({insert_cols})
        SELECT {outer_sel}
        FROM m2"""

    return [
        "IF OBJECT_ID('tempdb..#k') IS NOT NULL DROP TABLE #k",
        "IF OBJECT_ID('tempdb..#g') IS NOT NULL DROP TABLE #g",
        "IF OBJECT_ID('tempdb..#c') IS NOT NULL DROP TABLE #c",
        "IF OBJECT_ID('tempdb..#d') IS NOT NULL DROP TABLE #d",
        "IF OBJECT_ID('tempdb..#e') IS NOT NULL DROP TABLE #e",
        kmk,
        "CREATE INDEX ixk ON #k (ST_CD, MAJ_CAT)",
        g, c,
        f"CREATE INDEX ixc ON #c (ST_CD, {KEY})",
        d,
        "CREATE INDEX ixd ON #d (ST_CD, FLR)",
        e,
        f"CREATE INDEX ixe ON #e (ST_CD, {KEY})",
        final,
    ]


def run_auto_gandola_subdiv(conn_str: str,
                            base_week: int,
                            base_fy_year: str = "2026-2027",
                            st_cd: str = "",
                            base_wk_cal: int = 13,
                            fy_year_short: str | None = None,
                            clear_existing: bool = True,
                            target: str | None = None,
                            filters: dict | None = None):
    """Compute the Store × Floor × Sub-Division plan for one FY + week into `target`."""
    WK = int(base_week)
    WKCAL = int(base_wk_cal)
    if not re.match(r"^\d{4}-\d{2,4}$", str(base_fy_year)):
        raise ValueError(f"base_fy_year looks wrong: {base_fy_year!r}")
    FY = f"'{base_fy_year}'"
    FYS = f"'{fy_year_short or _short_fy(base_fy_year)}'"
    st_cd = (st_cd or "").strip()
    if st_cd and not re.match(r"^[A-Za-z0-9_\-]+$", st_cd):
        raise ValueError(f"st_cd looks wrong: {st_cd!r}")
    st_grid = f" AND A.ST_CD = '{st_cd}'" if st_cd else ""
    st_del = f" AND ST_CD = '{st_cd}'" if st_cd else ""
    STFILT = st_grid + build_grid_filter(filters, "A.")
    DELFILT = st_del + build_grid_filter(filters, "")
    tgt = target or TARGET

    with pyodbc.connect(conn_str, autocommit=False) as conn:
        check_tables(conn)
        assert_kpi_data(conn, base_fy_year, {WK, WKCAL})
        cur = conn.cursor()
        has_wknat = cur.execute(
            "SELECT CASE WHEN OBJECT_ID('dbo.ST_MAJ_CAT_WK_WISE_NAT_MODEL_MASTER','U') IS NULL THEN 0 ELSE 1 END"
        ).fetchone()[0] == 1
        has_mm = cur.execute(
            "SELECT CASE WHEN OBJECT_ID('dbo.MAJ_CAT_MIN_MAX_MASTER','U') IS NULL THEN 0 ELSE 1 END"
        ).fetchone()[0] == 1
        stmts = build_setbased_statements(WK, FY, WKCAL, FYS, STFILT, target=tgt,
                                          has_wknat=has_wknat, has_mm=has_mm)
        try:
            if clear_existing:
                logger.info("[subdiv] clearing %s FY=%s week=%s (filtered=%s)", tgt, base_fy_year, WK, bool(DELFILT))
                cur.execute(f"DELETE FROM {tgt} WHERE FY_WEEK={WK} AND FY_YEAR={FY}{DELFILT}")
            logger.info("[subdiv] set-based pipeline — FY=%s week=%s", base_fy_year, WK)
            for s in stmts:
                cur.execute(s)
            conn.commit()
            logger.info("[subdiv] done — committed.")
        except Exception as exc:
            conn.rollback()
            logger.error("[subdiv] error — rolled back: %s", exc)
            raise
