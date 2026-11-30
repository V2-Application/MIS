"""
BOOKFOLD × MAJ-CAT PLAN — a national-grain AUTO-GANDOLA engine that plans at
**BK_FLD_STATUS × MAJ_CAT** (the store is dropped entirely). One run produces BOTH
bookfold segments; the two frontend pages (Normal / Bookfold) filter one segment each.

  grain: (FY_YEAR, FY_WEEK, BK_FLD_STATUS, MAJ_CAT)

It is a faithful MIRROR of `auto_gandola_division.py`, coarsened one level further — from
Store × Division up to a single national **bookfold segment** (all stores sharing a
`BK_FLD_STATUS`), planned per major-category:

  * fixture pool  : the whole SEGMENT's installed fixtures (SUM of every member store's
                    ST_TTL_FIX) is distributed across the segment's major-categories by
                    national-model share. Every per-store window (PARTITION BY ST_CD)
                    becomes a SEGMENT window (PARTITION BY BK_FLD_STATUS) — there is no store.
  * inputs        : DERIVED by aggregating the existing Maj-Cat masters — no new uploads.
                    KPI (6 families) SUMmed to (BK_FLD_STATUS, MAJ_CAT); GM% / STR recomputed
                    as ratios of the summed measures; STK_BASE_FIX = SUM(cat stock / cat
                    density); NAT_MODEL = SUM of the segment's stores' week model; NAT_MIN/MAX
                    = per-category MIN/MAX (MAX, a category constant); DENSITY = STW stock /
                    STW base-fix; APF = segment area / segment fixtures.
  * ref logic     : NEW/UPC ref-store borrowing has no meaning without a store — the ref
                    self-join collapses to the segment×maj-cat row itself (R = T). MAX_FIX is
                    the max weighted family fix for the segment×maj-cat; REF_REMARKS the winner.

The math (achievement %, national-model share + band rounding, MAX/MIN fix, balance
distribution, final round-off, DISPLAY_STK, STR, plan sale qty, and the **W/O-CAP**
fully-uncapped twin set) is identical to the parent — same helper functions, same per-step
decimal rounding.

Consumed ONLY through the Snowflake wrapper (auto_gandola_hier_sf → native stored
procedure): the statement builder is tokenised then translated by `to_snowflake`. It is not
run against MSSQL directly.
"""
import logging

# Reuse the parent engine's helpers verbatim so the shared math never diverges.
from .auto_gandola import (build_conn_str, _short_fy, build_grid_filter,  # noqa: F401
                           assert_kpi_data, grid_source_sql)
from .auto_gandola_fast import (_cast, _sc, _S2, _rev_qty,  # noqa: F401
                                _band_round_nm, _band_round_final, _fams)

logger = logging.getLogger(__name__)

TARGET = "ST_BKFLD_MAJCAT_AUTO_GANDOLA"
KEY = "MAJCAT"                                    # embedded in growth / GP-PSF / REV-base col names

# Every table this engine touches (besides the target). Store floor is NOT needed at this grain.
REQUIRED_TABLES = [
    "ST_MASTER",                        # BK_FLD_STATUS (segment key)
    "PRODUCT_MASTER",
    "ST_MAJCAT_DENSITY_MASTER",
    "SPACE_PLAN_STORE_FLOOR",           # per-store total fixtures (ST_TTL_FIX) + area → segment pool
    "ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA",
    "WK_WISE_WEIGHTAGE_REF",
]


def _out_fams(WK=0, WKCAL=0):
    """Families this engine computes + emits (drops the terminal LYSP_MONTH), like division."""
    return [f for f in _fams(WK, WKCAL) if f[0] != "LYSP_MONTH"]


def _target_cols():
    """Authoritative ordered output-column list for the BK_FLD_STATUS × MAJ_CAT plan.
    BK_FLD_STATUS + MAJ_CAT are the grain keys; SEG/DIV/SUB_DIV/SSN are descriptive. Each bookfold
    segment (NRML / BOOK-FOLD) is planned on its OWN fixture pool; both emitted, two rows per maj-cat."""
    cols = ["BK_FLD_STATUS", "MAJ_CAT", "SEG", "DIV", "SUB_DIV", "SSN", "FY_WEEK", "FY_YEAR",
            "ST_FIX", "ST_AREA_SQ_FT", "APF", "DENSITY", "NAT_MIN", "NAT_MAX", "NAT_MODEL"]
    for p, _t, _w in _out_fams(0, 0):
        cols += [f"{p}_AVG_STK_Q", f"{p}_AVG_STK_V", f"{p}_AVG_SALE_Q", f"{p}_AVG_SALE_V",
                 f"{p}_AVG_GM_V", f"{p}_GM_PCT", f"{p}_STK_BASE_FIX", f"{p}_AREA",
                 f"{p}_{KEY}_GP_PSF", f"{p}_ST_GP_PSF", f"{p}_ACH_PCT", f"{p}_F_ST_FIX", f"{p}_STR"]
    cols += ["LYSP_SSN_AVG_WK_SALE_Q", "LYSP_SSN_AVG_WK_SALE_V",
             "LYSP_SSN_AVG_WK_GM_V", "LYSP_SSN_AVG_WK_GM_PCT", "REV_LYSP_AVG_WK_SALE_Q"]
    for t in ("ST_YTD_AVG_WK_LY", "ST_YTD_AVG_WK_CY", "ST_MAJ_YTD_AVG_WK_LY", "ST_MAJ_YTD_AVG_WK_CY"):
        cols += [f"{t}_SALE_Q", f"{t}_SALE_V", f"{t}_GM_V", f"{t}_GM_PCT", f"REV_{t}_SALE_Q"]
    cols += ["ST_YTD_AVG_WK_GR_PCT", f"ST_{KEY}_YTD_AVG_WK_GR_PCT",
             "REV_SALE_Q_BASE_ON_ST_GR", f"REV_SALE_Q_BASE_ON_ST_{KEY}", "MIN_LYSP_WK_AVG_SALE_Q"]
    cols += ["INI_ST_MODEL_FIX", "ST_MODEL_WITH_ROUNDOFF", "FINAL_ST_MODEL_FIX",
             "MAX_FIX", "MIN_FIX", "ST_BAL", "BAL_FIX", "ST_RMN_BAL_FIX", "INI_FINAL_FIX",
             "FINAL_FIX_ROUNDOFF", "DISPLAY_STK", "REF_REMARKS", "MIN_STR"]
    for p, _t, _w in _out_fams(0, 0):
        cols += [f"{p}_AUTO_CONTRIBUTION_FIX"]
    cols += ["REFERENCE_REVISED_FIX", "SALE_QTY_PD", "FINAL_SALE_Q"]
    cols += ["MAX_FIX_WO_CAP", "MIN_FIX_WO_CAP", "BAL_FIX_WO_CAP", "ST_BAL_WO_CAP",
             "ST_RMN_BAL_FIX_WO_CAP", "INI_FINAL_FIX_WO_CAP", "FINAL_FIX_ROUNDOFF_WO_CAP",
             "REF_REMARKS_WO_CAP", "DISPLAY_STK_WO_CAP", "MIN_STR_WO_CAP",
             "BGT_SALE_QTY_WO_CAP", "SALE_QTY_PD_WO_CAP", "FINAL_SALE_Q_WO_CAP"]
    cols += ["ASP"]
    return cols


# String dimension columns; everything else is decimal(18, _sc(col)). FY_WEEK is INT.
_TXT_COLS = {
    "BK_FLD_STATUS": "VARCHAR(100)", "MAJ_CAT": "VARCHAR(100)", "SEG": "VARCHAR(100)",
    "DIV": "VARCHAR(100)", "SUB_DIV": "VARCHAR(100)", "SSN": "VARCHAR(20)", "FY_YEAR": "VARCHAR(20)",
    "REF_REMARKS": "VARCHAR(50)", "REF_REMARKS_WO_CAP": "VARCHAR(50)",
}


def _col_type(col):
    if col == "FY_WEEK":
        return "INT"
    if col in _TXT_COLS:
        return _TXT_COLS[col]
    return f"DECIMAL(18,{_sc(col)})"


def _kpi_cat(WK, WKCAL, FY):
    """Per-(ST_CD, MAJ_CAT) RAW KPI sums — identical to division; DENSITY is applied per
    category before rolling up to the segment in #g."""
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
                              has_wknat=False, has_mm=False, bk_fld=False):
    """Ordered SQL pipeline ending in the INSERT into `target`, at BK_FLD_STATUS × MAJ_CAT grain.
    Pipeline: #k (category KPI) → #g (segment grid + SUMmed inputs + segment fixture pool) →
    #c (ratios + model fix + MIN_FIX + W/O-CAP MIN) → #d (MAX_FIX/REF self, + W/O-CAP) →
    #e (balance + roundoff + contribution, capped + W/O-CAP) → INSERT (MIN_STR + sale qty + ASP)."""
    tgt = target or TARGET
    fams = _out_fams(WK, WKCAL)

    def per(fragments):
        return ", ".join(fragments)

    # ── NAT model / MIN-MAX joins (per category, then SUMmed to the segment in #g). ──
    # bk_fld=True (Snowflake only) matches each store's model to that store's own bookfold
    # status (A.BK_FLD_STATUS via grid_source_sql with_bk, == the M.BK_FLD_STATUS segment
    # key); no-match → NAT_MODEL 0.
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
        # per-maj-cat constant → MAX (not SUM) so it is not inflated across the segment's stores.
        nat_min_sum = "CAST(ISNULL(MAX(MMX.MIN_FIX),0) AS decimal(18,4)) AS NAT_MIN"
        nat_max_sum = "CAST(ISNULL(MAX(MMX.MAX_FIX),0) AS decimal(18,4)) AS NAT_MAX"
    else:
        mm_join = ""
        nat_min_sum = "CAST(0 AS decimal(18,4)) AS NAT_MIN"
        nat_max_sum = "CAST(0 AS decimal(18,4)) AS NAT_MAX"

    # ── #k: raw category KPI. ──
    kmk = f"SELECT * INTO #k FROM (\n{_kpi_cat(WK, WKCAL, FY)}\n) qk"

    # ── #g: roll grid × KPI up to (BK_FLD_STATUS, MAJ_CAT), SUMming every measure + STK_BASE_FIX.
    #        The fixture pool is each bookfold SEGMENT's installed fixtures (SEGFIX, per bookfold) —
    #        distributed across that segment's maj-cats by national-model share in #c. ──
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
    # YTD blocks — SUM all measures to the (segment, maj-cat). Growth% is a CY/LY ratio, so the
    # uniform roll-up preserves it; the absolute YTD columns are display-only (hidden in the view).
    ytd_sums = []
    for tag in ("ST_YTD_AVG_WK_CY", "ST_YTD_AVG_WK_LY", "ST_MAJ_YTD_AVG_WK_CY", "ST_MAJ_YTD_AVG_WK_LY"):
        for meas in ("SALE_Q", "SALE_V", "GM_V"):
            ytd_sums.append(f"CAST(ISNULL(SUM(K.{tag}_{meas}),0) AS decimal(18,4)) AS {tag}_{meas}")
    g = f"""
        SELECT
            M.BK_FLD_STATUS AS BK_FLD_STATUS, A.MAJ_CAT AS MAJ_CAT,
            MAX(A.SEG) AS SEG, MAX(A.DIV) AS DIV, MAX(A.SUB_DIV) AS SUB_DIV, MAX(A.SSN) AS SSN,
            CAST({WK} AS INT) AS FY_WEEK, CAST({FY} AS VARCHAR(20)) AS FY_YEAR,
            CAST(ISNULL(MAX(SEGFIX.SEG_FIX),0) AS decimal(18,4)) AS ST_FIX,
            CAST(ISNULL(MAX(SEGFIX.SEG_AREA),0) AS decimal(18,4)) AS ST_AREA_SQ_FT,
            CAST(ISNULL(MAX(SEGFIX.SEG_AREA)/NULLIF(MAX(SEGFIX.SEG_FIX),0),0) AS decimal(18,4)) AS APF,
            {nat_min_sum},
            {nat_max_sum},
            {nat_model_sum},
            {per(fam_sums)},
            {per(ytd_sums)}
        INTO #g
        FROM {grid_source_sql('A', with_bk=bk_fld)}
        LEFT JOIN #k K ON K.ST_CD=A.ST_CD AND K.MAJ_CAT=A.MAJ_CAT
        LEFT JOIN ST_MASTER M WITH (NOLOCK) ON M.ST_CD=A.ST_CD
        LEFT JOIN (SELECT M2.BK_FLD_STATUS AS BK_FLD_STATUS,
                          SUM(STT2.ST_TTL_FIX) AS SEG_FIX, SUM(STT2.ST_AREA_SPF) AS SEG_AREA
                   FROM (SELECT ST_CD, MAX(ST_TTL_FIX) AS ST_TTL_FIX, SUM(FL_AREA) AS ST_AREA_SPF
                         FROM SPACE_PLAN_STORE_FLOOR WITH (NOLOCK) GROUP BY ST_CD) STT2
                   JOIN ST_MASTER M2 WITH (NOLOCK) ON M2.ST_CD=STT2.ST_CD
                   GROUP BY M2.BK_FLD_STATUS) SEGFIX
               ON SEGFIX.BK_FLD_STATUS=M.BK_FLD_STATUS
        {wkn_join}
        {mm_join}
        WHERE 1=1{STFILT}
        GROUP BY M.BK_FLD_STATUS, A.MAJ_CAT"""

    # ── #c: ratios + area + STR + national-model share/rounding + FINAL_ST_MODEL_FIX + MIN_FIX. ──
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
             + [f"SUM({p}_AVG_GM_V) OVER (PARTITION BY BK_FLD_STATUS) AS segGM_{p}" for p, _, _ in fams]
             + [f"SUM({p}_AREA) OVER (PARTITION BY BK_FLD_STATUS) AS segAREA_{p}" for p, _, _ in fams]
             + ["SUM(NAT_MODEL) OVER (PARTITION BY BK_FLD_STATUS) AS TOTAL_NAT_MODEL"])
    stgp = []
    for p, _, _ in fams:
        src = "LW" if p == "LY_SSN" else p   # preserve the parent's LY_SSN→LW GP-PSF quirk
        stgp.append(_cast(f"ISNULL(segGM_{src} / NULLIF(segAREA_{src},0),0)", f"{p}_ST_GP_PSF") + f" AS {p}_ST_GP_PSF")
    c3 = per(stgp
             + ["(CAST(NAT_MODEL AS FLOAT)/NULLIF(TOTAL_NAT_MODEL,0))*ST_FIX AS NM_SHARE",
                "CAST(ISNULL(REV_LYSP_AVG_WK_SALE_Q * LEAST(3.0, 1 + ISNULL(ST_YTD_AVG_WK_GR_PCT,0) * 0.70),0) AS decimal(18,4)) AS REV_SALE_Q_BASE_ON_ST_GR",
                f"CAST(ISNULL(REV_LYSP_AVG_WK_SALE_Q * LEAST(3.0, 1 + ISNULL(ST_{KEY}_YTD_AVG_WK_GR_PCT,0) * 0.70),0) AS decimal(18,4)) AS REV_SALE_Q_BASE_ON_ST_{KEY}",
                "CAST(GREATEST(ISNULL(REV_LYSP_AVG_WK_SALE_Q,0) * 0.80, 0) AS decimal(18,4)) AS MIN_LYSP_WK_AVG_SALE_Q"])
    c4 = per([_cast(f"ISNULL({p}_{KEY}_GP_PSF / NULLIF({p}_ST_GP_PSF,0),0)", f"{p}_ACH_PCT") + f" AS {p}_ACH_PCT" for p, _, _ in fams]
             + [_cast("ISNULL(NM_SHARE,0)", "INI_ST_MODEL_FIX") + " AS INI_ST_MODEL_FIX",
                _cast(_band_round_nm("NM_SHARE"), "ST_MODEL_WITH_ROUNDOFF") + " AS ST_MODEL_WITH_ROUNDOFF"])
    s_final_model = _cast("CASE WHEN NAT_MODEL > 0 THEN GREATEST(NAT_MIN, LEAST(NAT_MAX, ST_MODEL_WITH_ROUNDOFF)) ELSE 0 END", "FINAL_ST_MODEL_FIX")
    s_min_fix = _cast("ISNULL(CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN GREATEST(NAT_MIN, "
                      f"LEAST(FINAL_ST_MODEL_FIX * (SELECT MAX([NAT MODEL]) FROM WK_WISE_WEIGHTAGE_REF "
                      f"WHERE [WEEK]={WK} AND [FISCAL YEAR]={FYS}))) END, 0)", "MIN_FIX")
    s_min_fix_wo = _cast("ISNULL(CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN GREATEST(NAT_MIN, FINAL_ST_MODEL_FIX) END, 0)",
                         "MIN_FIX_WO_CAP")
    c5 = per([_cast(f"{p}_STK_BASE_FIX * {p}_ACH_PCT", f"{p}_F_ST_FIX") + f" AS {p}_F_ST_FIX" for p, _, _ in fams]
             + [s_final_model + " AS FINAL_ST_MODEL_FIX"])
    c = f"""
        ;WITH s1 AS (SELECT *, {c1} FROM #g),
              s2 AS (SELECT *, {c2} FROM s1),
              s3 AS (SELECT *, {c3} FROM s2),
              s4 AS (SELECT *, {c4} FROM s3),
              s5 AS (SELECT *, {c5} FROM s4),
              s6 AS (SELECT *, {s_min_fix} AS MIN_FIX, {s_min_fix_wo} AS MIN_FIX_WO_CAP FROM s5)
        SELECT * INTO #c FROM s6"""

    # ── #d: MAX_FIX + REF_REMARKS (+ W/O-CAP twins). No store → the ref-store self-join collapses
    #        to the same (BK_FLD_STATUS, MAJ_CAT) row (R = T); NEW/UPC substitution is dropped. ──
    ref_on = "R.BK_FLD_STATUS = T.BK_FLD_STATUS AND R.MAJ_CAT = T.MAJ_CAT"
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
            {_cast(greatest6, "MAX_FIX")} AS MAX_FIX,
            {ref_remarks} AS REF_REMARKS,
            {_cast(greatest6_wo, "MAX_FIX_WO_CAP")} AS MAX_FIX_WO_CAP,
            {ref_remarks_wo} AS REF_REMARKS_WO_CAP
        INTO #d
        FROM #c T
        {weight_join}
        LEFT JOIN #c R ON {ref_on}"""

    # ── #e: balance distribution (SEGMENT partition) → roundoff → DISPLAY_STK → contribution. ──
    stbal = _cast("ISNULL(ST_FIX,0) - ISNULL(SUM(MIN_FIX) OVER (PARTITION BY BK_FLD_STATUS),0)", "ST_BAL")
    balfix = _cast("ISNULL(CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN CASE WHEN (MAX_FIX-MIN_FIX) < 0 THEN 0 ELSE (MAX_FIX-MIN_FIX) END END,0)", "BAL_FIX")
    rmn = _cast("ISNULL((BAL_FIX / NULLIF(SUM(BAL_FIX) OVER (PARTITION BY BK_FLD_STATUS),0)) * GREATEST(ST_BAL,0), 0)", "ST_RMN_BAL_FIX")
    inifin = _cast("CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN LEAST(MIN_FIX + ST_RMN_BAL_FIX, NAT_MAX) ELSE 0 END", "INI_FINAL_FIX")
    froff = _cast(_band_round_final("INI_FINAL_FIX"), "FINAL_FIX_ROUNDOFF")
    disp = _cast("FINAL_FIX_ROUNDOFF * DENSITY", "DISPLAY_STK")
    stbal_wo = _cast("ISNULL(ST_FIX,0) - ISNULL(SUM(MIN_FIX_WO_CAP) OVER (PARTITION BY BK_FLD_STATUS),0)", "ST_BAL_WO_CAP")
    balfix_wo = _cast("ISNULL(CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN CASE WHEN (MAX_FIX_WO_CAP-MIN_FIX_WO_CAP) < 0 THEN 0 ELSE (MAX_FIX_WO_CAP-MIN_FIX_WO_CAP) END END,0)", "BAL_FIX_WO_CAP")
    rmn_wo = _cast("ISNULL((BAL_FIX_WO_CAP / NULLIF(SUM(BAL_FIX_WO_CAP) OVER (PARTITION BY BK_FLD_STATUS),0)) * GREATEST(ST_BAL_WO_CAP,0), 0)", "ST_RMN_BAL_FIX_WO_CAP")
    inifin_wo = _cast("CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN (MIN_FIX_WO_CAP + ST_RMN_BAL_FIX_WO_CAP) ELSE 0 END", "INI_FINAL_FIX_WO_CAP")
    froff_wo = _cast(_band_round_final("INI_FINAL_FIX_WO_CAP"), "FINAL_FIX_ROUNDOFF_WO_CAP")
    disp_wo = _cast("FINAL_FIX_ROUNDOFF_WO_CAP * DENSITY", "DISPLAY_STK_WO_CAP")
    fam_contrib = ", ".join(
        _cast(f"ISNULL({p}_F_ST_FIX / NULLIF(SUM({p}_F_ST_FIX) OVER (PARTITION BY BK_FLD_STATUS),0),0)",
              f"{p}_AUTO_CONTRIBUTION_FIX") + f" AS {p}_AUTO_CONTRIBUTION_FIX"
        for p, _t, _w in fams)
    ref_rev = """CASE WHEN REF_REMARKS='LAST WEEK REF'     THEN LW_F_ST_FIX
                      WHEN REF_REMARKS='LAST 4 WEEK REF'   THEN LW4_F_ST_FIX
                      WHEN REF_REMARKS='SSN TILL WEEK REF' THEN STW_F_ST_FIX
                      WHEN REF_REMARKS='LASTYEAR SSN REF'  THEN LY_SSN_F_ST_FIX
                      WHEN REF_REMARKS='LYSP WK REF'       THEN LYSP_WK_F_ST_FIX
                      WHEN REF_REMARKS='ST MODEL REF'      THEN FINAL_ST_MODEL_FIX
                      ELSE 0 END"""
    e = f"""
        ;WITH a1 AS ( SELECT *, {stbal} AS ST_BAL, {balfix} AS BAL_FIX,
                              {stbal_wo} AS ST_BAL_WO_CAP, {balfix_wo} AS BAL_FIX_WO_CAP FROM #d ),
        a2 AS ( SELECT *, {rmn} AS ST_RMN_BAL_FIX, {rmn_wo} AS ST_RMN_BAL_FIX_WO_CAP FROM a1 ),
        a3 AS ( SELECT *, {inifin} AS INI_FINAL_FIX, {inifin_wo} AS INI_FINAL_FIX_WO_CAP FROM a2 ),
        a4 AS ( SELECT *, {froff} AS FINAL_FIX_ROUNDOFF, {froff_wo} AS FINAL_FIX_ROUNDOFF_WO_CAP FROM a3 ),
        a5 AS ( SELECT *, {disp} AS DISPLAY_STK, {disp_wo} AS DISPLAY_STK_WO_CAP FROM a4 ),
        a6 AS ( SELECT *, {_cast(ref_rev, "REFERENCE_REVISED_FIX")} AS REFERENCE_REVISED_FIX FROM a5 ),
        a7 AS ( SELECT *, {fam_contrib} FROM a6 )
        SELECT * INTO #e FROM a7"""

    # ── final INSERT: MIN_STR (+ W/O-CAP) + sale qty (+ W/O-CAP) + ASP. Ref self-join (R = T). ──
    str_pick = """CASE WHEN T.REF_REMARKS='LAST WEEK REF'     THEN T.LW_STR
                       WHEN T.REF_REMARKS='LAST 4 WEEK REF'   THEN T.LW4_STR
                       WHEN T.REF_REMARKS='SSN TILL WEEK REF' THEN T.STW_STR
                       WHEN T.REF_REMARKS='LASTYEAR SSN REF'  THEN T.LY_SSN_STR
                       WHEN T.REF_REMARKS='LYSP WK REF'       THEN T.LYSP_WK_STR
                       WHEN T.REF_REMARKS='ST MODEL REF'      THEN 45
                       ELSE 45 END"""
    min_str = _cast(f"ISNULL(CASE WHEN T.DISPLAY_STK > 0 THEN CASE WHEN {str_pick} < 10 THEN 10 ELSE {str_pick} END END, 0)", "MIN_STR")
    str_pick_wo = """CASE WHEN T.REF_REMARKS_WO_CAP='LAST WEEK REF'     THEN T.LW_STR
                          WHEN T.REF_REMARKS_WO_CAP='LAST 4 WEEK REF'   THEN T.LW4_STR
                          WHEN T.REF_REMARKS_WO_CAP='SSN TILL WEEK REF' THEN T.STW_STR
                          WHEN T.REF_REMARKS_WO_CAP='LASTYEAR SSN REF'  THEN T.LY_SSN_STR
                          WHEN T.REF_REMARKS_WO_CAP='LYSP WK REF'       THEN T.LYSP_WK_STR
                          WHEN T.REF_REMARKS_WO_CAP='ST MODEL REF'      THEN 45
                          ELSE 45 END"""
    min_str_wo = _cast(f"ISNULL(CASE WHEN T.DISPLAY_STK_WO_CAP > 0 THEN CASE WHEN {str_pick_wo} < 10 THEN 10 ELSE {str_pick_wo} END END, 0)", "MIN_STR_WO_CAP")
    asp = _cast("ISNULL(T.STW_AVG_SALE_V / NULLIF(T.STW_AVG_SALE_Q,0),0)", "ASP")
    sale = _cast("ISNULL((DISPLAY_STK / NULLIF(MIN_STR,0)),0)", "SALE_QTY_PD")
    final_q = _cast(f"GREATEST({sale}, REV_SALE_Q_BASE_ON_ST_GR, REV_SALE_Q_BASE_ON_ST_{KEY}, "
                    f"MIN_LYSP_WK_AVG_SALE_Q, 0)", "FINAL_SALE_Q")
    sale_wo = _cast("ISNULL((DISPLAY_STK_WO_CAP / NULLIF(MIN_STR_WO_CAP,0)),0)", "SALE_QTY_PD_WO_CAP")
    bgt_wo = _cast("ISNULL((DISPLAY_STK_WO_CAP / NULLIF(MIN_STR_WO_CAP,0)),0) * 7", "BGT_SALE_QTY_WO_CAP")
    final_q_wo = _cast(f"GREATEST({sale_wo}, REV_SALE_Q_BASE_ON_ST_GR, REV_SALE_Q_BASE_ON_ST_{KEY}, "
                       f"MIN_LYSP_WK_AVG_SALE_Q, 0)", "FINAL_SALE_Q_WO_CAP")

    cols = _target_cols()
    insert_cols = ", ".join(f"[{c}]" for c in cols)
    final_stage = {"MIN_STR", "MIN_STR_WO_CAP", "ASP", "SALE_QTY_PD", "FINAL_SALE_Q",
                   "BGT_SALE_QTY_WO_CAP", "SALE_QTY_PD_WO_CAP", "FINAL_SALE_Q_WO_CAP"}
    e_cols = [cn for cn in cols if cn not in final_stage]
    msx_sel = (", ".join(f"T.[{cn}]" for cn in e_cols)
               + f", {min_str} AS MIN_STR, {min_str_wo} AS MIN_STR_WO_CAP, {asp} AS ASP")
    m2_extra = (f"{sale} AS SALE_QTY_PD, {final_q} AS FINAL_SALE_Q, "
                f"{bgt_wo} AS BGT_SALE_QTY_WO_CAP, {sale_wo} AS SALE_QTY_PD_WO_CAP, "
                f"{final_q_wo} AS FINAL_SALE_Q_WO_CAP")
    outer_sel = ", ".join(f"[{cn}]" for cn in cols)
    final = f"""
        ;WITH msx AS (
            SELECT {msx_sel}
            FROM #e T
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
        "CREATE INDEX ixc ON #c (BK_FLD_STATUS, MAJ_CAT)",
        d,
        "CREATE INDEX ixd ON #d (BK_FLD_STATUS, MAJ_CAT)",
        e,
        "CREATE INDEX ixe ON #e (BK_FLD_STATUS, MAJ_CAT)",
        final,
    ]
