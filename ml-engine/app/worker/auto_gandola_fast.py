"""
AUTO GANDOLA — "fast engine": the 33-step pipeline as a handful of set-based
passes using materialized #temp tables, instead of 33 sequential full-table
UPDATEs. Same math / same SQL functions / same DEMANFORCASTING tables → output
identical to auto_gandola.run_auto_gandola, but far fewer passes and the data
never leaves the DB.

Two things make it byte-identical to the stepped pipeline:
  1. #temp materialization — SQL Server does NOT materialize CTEs, so a CTE
     referenced twice (the NEW/UPC ref-store self-join) would be recomputed.
     Materializing each stage once (SELECT … INTO #t + index) keeps it fast AND
     lets the self-joins hit indexed data.
  2. Per-step decimal rounding — the stepped pipeline stores each intermediate in
     a decimal(18,4) / decimal(18,2) column, so values are ROUNDED to that scale
     between steps. We replicate that by CASTing every computed column to its exact
     target scale and chaining the next step off the rounded column.

Pipeline (each = one set-based pass):
  #g  : seed grid (master + FLR + NAT) ⨝ 5 KPI aggregates           (Steps 0-5)
  #c  : base fix, area, GP PSF, floor GP PSF, ach%, revised fix,
        NAT-model share + rounding, FINAL_ST_MODEL_FIX, MIN_FIX, STR (Steps 6-13,15,23-27)
  #d  : MAX_FIX, REF_REMARKS — ref-store self-join + weightage       (Steps 14,29)
  #e  : ST_FLR_BAL … FINAL_FIX_ROUNDOFF, DISPLAY_STK, FINAL_ST_FLR_BAL (Steps 16-22,28)
  INSERT: MIN_STR (ref-store self-join) + BGT_SALE_QTY + SALE_QTY_PD (Steps 30-32)

Stores absent from ST_MASTER (Store Master) keep MAX_FIX=0 / REF_REMARKS=NULL /
MIN_STR=0 (the stepped INNER JOIN simply doesn't update them → they stay at the
column default) — replicated via LEFT JOIN + `CASE WHEN SM.ST_CD IS NULL`.
"""
import re
import logging
import pyodbc

from .auto_gandola import build_conn_str, check_tables, TARGET, _short_fy, build_grid_filter, assert_kpi_data, grid_source_sql  # noqa: F401

logger = logging.getLogger(__name__)

# Columns stored at decimal(18,2); everything else computed is decimal(18,4).
_S2 = {"INI_ST_MODEL_FIX", "ST_MODEL_WITH_ROUNDOFF", "FINAL_ST_MODEL_FIX",
       "LYSP_MONTH_AVG_STK_Q", "LYSP_MONTH_AVG_STK_V", "LYSP_MONTH_AVG_SALE_Q",
       "LYSP_MONTH_AVG_SALE_V", "LYSP_MONTH_AVG_GM_V", "LYSP_MONTH_GM_PCT"}


# Columns stored at decimal(18,10) — GM MODEL carries a raw contribution fraction that
# goes as low as ~3.5e-05, which decimal(18,4) would round straight to zero.
_S10 = {"GM_MODEL", "NATIONAL_REV_MODEL"}


def _sc(col):
    if col in _S10:
        return 10
    return 2 if col in _S2 else 4


def _cast(expr, col):
    """CAST expr to the target column's decimal scale (mirrors the stepped store)."""
    return f"CAST({expr} AS decimal(18,{_sc(col)}))"


def _rev_qty(pfx):
    """Margin-protected revised qty from {pfx}_SALE_Q/_SALE_V/_GM_V/_GM_PCT:
        MAX( IF(GM% >= 30%, SALE_Q,
                SALE_Q * MAX(30%, IFERROR(SALE_V/((SALE_V-GM_V)/(1-30%)), 0))), 0 )
    GREATEST = MAX; ISNULL(x/NULLIF(y,0),0) = IFERROR(x/y,0)."""
    return (f"GREATEST(CASE WHEN {pfx}_GM_PCT >= 0.30 THEN {pfx}_SALE_Q "
            f"ELSE {pfx}_SALE_Q * GREATEST(0.30, ISNULL({pfx}_SALE_V / "
            f"NULLIF(({pfx}_SALE_V - {pfx}_GM_V)/(1-0.30),0),0)) END, 0)")


# YTD KPI families for the store / store-maj-cat year-to-date avg-week columns.
# (column prefix == KPI tag)
_YTD_FAMS = ["ST_YTD_AVG_WK_LY", "ST_YTD_AVG_WK_CY",
             "ST_MAJ_YTD_AVG_WK_LY", "ST_MAJ_YTD_AVG_WK_CY"]


def _kpi_block(WK, WKCAL, FY, grain="week", MONTH=None):
    """Single-pass KPI aggregation feeding #g. Replaces the former 8 separate per-tag
    aggregations (6 families + LSAW + YTD) with ONE GROUP BY over the KPI table for
    weeks {WK, WKCAL}, then cheap arithmetic wraps (k1→k3) for GM%/REV/GR% — no extra
    table access. Column names & values match the prior 8-join output exactly (family &
    LSAW GM% from raw sums; YTD GM% from the casted cols; REV via _rev_qty; GR% as before).
    Returns (select_cols, join_sql). See db-scripts/52_kpi_data_index.sql for the index.

    grain='month' swaps the source to MONTH_WISE_ST_MJ_FIX_KPI_DATA and the row predicate from
    `B_FY_WEEK IN (WK, WKCAL)` to `MONTH_NO = MONTH` — MONTH being the CALENDAR month number
    (7 = July). The emitted column list is identical either way."""
    month = grain == "month"
    fams = _fams(WK, WKCAL, grain)
    # Per-row predicate on the KPI table. Weekly picks a family's own week; monthly has one row
    # per month, so every family shares the same MONTH_NO.
    per = (lambda _w: f"MONTH_NO={MONTH}") if month else (lambda _w: f"B_FY_WEEK={_w}")

    # ── k0: one GROUP BY → all raw sums (+ family & LSAW GM% from raw sums) ──
    k0 = []
    for p, tag, wk in fams:
        s = _sc(f"{p}_AVG_STK_Q")   # 2 for LYSP_MONTH, else 4
        def fs(meas, _t=tag, _w=wk):
            return f"SUM(CASE WHEN KPI='{_t}' AND {per(_w)} THEN {meas} END)"
        k0 += [
            f"CAST(ISNULL({fs('AVG_STK_Q')},0) AS decimal(18,{s})) AS {p}_AVG_STK_Q",
            f"CAST(ISNULL({fs('AVG_STK_V')},0) AS decimal(18,{s})) AS {p}_AVG_STK_V",
            f"CAST(ISNULL({fs('AVG_SAL_Q')},0) AS decimal(18,{s})) AS {p}_AVG_SALE_Q",
            f"CAST(ISNULL({fs('AVG_SAL_V')},0) AS decimal(18,{s})) AS {p}_AVG_SALE_V",
            f"CAST(ISNULL({fs('AVG_GM_V')},0)  AS decimal(18,{s})) AS {p}_AVG_GM_V",
            f"CAST(ISNULL({fs('AVG_GM_V')}/NULLIF({fs('AVG_SAL_V')},0),0) AS decimal(18,{s})) AS {p}_GM_PCT",
        ]
    def ls(meas):   # LSAW (last-year same-period season avg-week), source week = WK
        return f"SUM(CASE WHEN KPI='{_LSAW_TAG['month' if month else 'week']}' AND {per(WK)} THEN {meas} END)"
    k0 += [
        f"CAST(ISNULL({ls('AVG_SAL_Q')},0) AS decimal(18,4)) AS LYSP_SSN_AVG_WK_SALE_Q",
        f"CAST(ISNULL({ls('AVG_SAL_V')},0) AS decimal(18,4)) AS LYSP_SSN_AVG_WK_SALE_V",
        f"CAST(ISNULL({ls('AVG_GM_V')},0)  AS decimal(18,4)) AS LYSP_SSN_AVG_WK_GM_V",
        f"CAST(ISNULL({ls('AVG_GM_V')}/NULLIF({ls('AVG_SAL_V')},0),0) AS decimal(18,4)) AS LYSP_SSN_AVG_WK_GM_PCT",
    ]
    for t in _YTD_FAMS:         # YTD raw (GM% computed in k1 from casted cols)
        # No monthly YTD tags exist, so at month grain these sums find nothing → 0 (accepted gap).
        def ys(meas, _t=t):
            return f"SUM(CASE WHEN KPI='{_t}' AND {per(WK)} THEN {meas} END)"
        k0 += [
            f"CAST(ISNULL({ys('AVG_SAL_Q')},0) AS decimal(18,4)) AS {t}_SALE_Q",
            f"CAST(ISNULL({ys('AVG_SAL_V')},0) AS decimal(18,4)) AS {t}_SALE_V",
            f"CAST(ISNULL({ys('AVG_GM_V')},0)  AS decimal(18,4)) AS {t}_GM_V",
        ]
    # MONTH-ONLY raw pass-through tags (TD / QTR_TD) — 6 columns each, straight off the KPI
    # table. See _MONTH_RAW_FAMS: no fix math, so they are emitted here and nowhere else. The
    # whole block is skipped at week grain, which is what keeps the shared MSSQL engine's SQL
    # byte-identical.
    if month:
        for p, tag in _MONTH_RAW_FAMS:
            def ms(meas, _t=tag):
                return f"SUM(CASE WHEN KPI='{_t}' AND {per(WK)} THEN {meas} END)"
            k0 += [
                f"CAST(ISNULL({ms('AVG_STK_Q')},0) AS decimal(18,4)) AS {p}_AVG_STK_Q",
                f"CAST(ISNULL({ms('AVG_STK_V')},0) AS decimal(18,4)) AS {p}_AVG_STK_V",
                f"CAST(ISNULL({ms('AVG_SAL_Q')},0) AS decimal(18,4)) AS {p}_AVG_SALE_Q",
                f"CAST(ISNULL({ms('AVG_SAL_V')},0) AS decimal(18,4)) AS {p}_AVG_SALE_V",
                f"CAST(ISNULL({ms('AVG_GM_V')},0)  AS decimal(18,4)) AS {p}_AVG_GM_V",
                f"CAST(ISNULL({ms('AVG_GM_V')}/NULLIF({ms('AVG_SAL_V')},0),0) AS decimal(18,4)) AS {p}_GM_PCT",
            ]

        # 275 TOTALS — emitted AFTER every existing column, including the raw block above, so no
        # stored D_MONTHLY column shifts position and ensure_columns' ALTER order still matches
        # _target_cols. Day counts are whole days: decimal(18,0), and NOT scaled anywhere.
        # A month whose KPI load predates db-script 275 has NULL in these table columns, so
        # SUM(NULL) -> ISNULL(...,0) -> 0 until that month is reloaded.
        for p, tag in _month_tot_fams():
            def ts(meas, _t=tag):
                return f"SUM(CASE WHEN KPI='{_t}' AND {per(WK)} THEN {meas} END)"
            for suf in _MONTH_TOT_SUFFIXES:
                dec = 0 if suf.endswith("_DAYS") else 4
                k0.append(f"CAST(ISNULL({ts(_MONTH_TOT_SRC[suf])},0) "
                          f"AS decimal(18,{dec})) AS {p}_{suf}")

    # k1: YTD GM% (from casted k0 cols) + REV_LSAW (needs LSAW GM% from k0)
    k1 = [f"CAST(ISNULL({t}_GM_V/NULLIF({t}_SALE_V,0),0) AS decimal(18,4)) AS {t}_GM_PCT" for t in _YTD_FAMS]
    k1.append(f"CAST({_rev_qty('LYSP_SSN_AVG_WK')} AS decimal(18,4)) AS REV_LYSP_AVG_WK_SALE_Q")
    # k2: YTD REV (needs k1 GM%) + maj-cat GR% (raw CY/LY − 1)
    k2 = [f"CAST({_rev_qty(t)} AS decimal(18,4)) AS REV_{t}_SALE_Q" for t in _YTD_FAMS]
    k2.append("CAST(ISNULL(ST_MAJ_YTD_AVG_WK_CY_SALE_Q/NULLIF(ST_MAJ_YTD_AVG_WK_LY_SALE_Q,0)-1,0) "
              "AS decimal(18,4)) AS ST_MAJ_YTD_AVG_WK_GR_PCT")
    # k3: store GR% (needs k2 REV qtys, CY/LY − 1)
    k3 = ["CAST(ISNULL(REV_ST_YTD_AVG_WK_CY_SALE_Q/NULLIF(REV_ST_YTD_AVG_WK_LY_SALE_Q,0)-1,0) "
          "AS decimal(18,4)) AS ST_YTD_AVG_WK_GR_PCT"]

    # Full aggregation (ST_CD, MAJ_CAT + all family/LSAW/YTD cols). Materialized once into #k.
    k_inner = f"""
        SELECT k2.*, {", ".join(k3)}
        FROM ( SELECT k1.*, {", ".join(k2)}
               FROM ( SELECT k0.*, {", ".join(k1)}
                      FROM ( SELECT ST_CD, MAJ_CAT, {", ".join(k0)}
                             FROM {_MONTH_KPI_TABLE if month else "ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA"} WITH(NOLOCK)
                             WHERE {f"MONTH_NO={MONTH}" if month else f"B_FY_WEEK IN ({WK}, {WKCAL})"} AND B_FY_YEAR={FY}
                             GROUP BY ST_CD, MAJ_CAT ) k0
                    ) k1
             ) k2"""
    # KEPT = columns the fix/model math needs downstream → ride #g → #c → #e.
    kept = []
    for p, _t, _w in fams:
        kept += [f"{p}_AVG_STK_Q", f"{p}_AVG_STK_V", f"{p}_AVG_SALE_Q",
                 f"{p}_AVG_SALE_V", f"{p}_AVG_GM_V", f"{p}_GM_PCT"]
    kept += ["REV_LYSP_AVG_WK_SALE_Q", "ST_YTD_AVG_WK_GR_PCT", "ST_MAJ_YTD_AVG_WK_GR_PCT"]
    # DEFERRED = pure-output columns (never used by #c/#d/#e) → joined back at the final INSERT,
    # so the wide window-sort stages stay narrow.
    deferred = ["LYSP_SSN_AVG_WK_SALE_Q", "LYSP_SSN_AVG_WK_SALE_V",
                "LYSP_SSN_AVG_WK_GM_V", "LYSP_SSN_AVG_WK_GM_PCT"]
    for t in _YTD_FAMS:
        deferred += [f"{t}_SALE_Q", f"{t}_SALE_V", f"{t}_GM_V", f"{t}_GM_PCT", f"REV_{t}_SALE_Q"]
    if month:
        deferred += _month_raw_cols()
        # 275 totals: output-only, same as the raw block. Being on the DEFERRED path is what
        # makes "wired into nothing" structural rather than a promise — the fix/model stages
        # (#c/#d/#e) never see these columns at all.
        deferred += _month_tot_cols()
    return k_inner, kept, deferred


def _fams(WK, WKCAL, grain="week"):
    if grain == "month":
        return _fams_month()
    return _fams_week(WK, WKCAL)


def _fams_week(WK, WKCAL):
    return [
        ("LW",         "LW",         WKCAL),
        ("LW4",        "L4W",        WKCAL),
        ("STW",        "SSN",        WK),
        ("LY_SSN",     "LYSP_SSN_AVG_WK", WK),
        ("LYSP_MONTH", "LYSP_MONTH", WK),
        ("LYSP_WK",      "LYSP_WK",    WK),
    ]


# ── MONTH grain (D-MONTHLY) ──────────────────────────────────────────────────────────────────
# The month-wise KPI proc (SP_MONTH_WISE_ST_MJ_FIX_KPI) emits its OWN five reference tags, of
# which only LW and LYSP_MONTH share a name with the weekly ten. Keep the engine's column
# PREFIXES identical so every downstream stage, window partition and output column is unchanged —
# only the KPI tag string each prefix matches differs:
#
#   prefix       weekly tag          monthly tag            note
#   LW           LW                  LW
#   LW4          L4W                 L30D                   last-4-weeks -> last-30-days
#   STW          SSN                 SSN_AVG_LAST_MONTH      season-till-week -> season-to-prev-month-end
#   LY_SSN       LYSP_SSN_AVG_WK     LYSP_SSN
#   LYSP_MONTH   LYSP_MONTH          LYSP_MONTH
#   LYSP_WK      LYSP_WK             (none)                 -> always 0, 'LYSP WK REF' can never win
#
# and ONE family that exists ONLY at month grain (there is no weekly prefix to reuse):
#
#   L6M          (none)              L6M                    LAST 6 MONTH AVERAGE
#
# _YTD_FAMS has no monthly equivalent either, so the four YTD columns and the two
# REV_SALE_Q_BASE_ON_* growth columns resolve to 0 at month grain (an accepted gap). The FIXTURE
# chain is unaffected: it feeds off the families above, which the monthly proc does supply.
_NO_TAG = "__NO_MONTHLY_TAG__"       # matches nothing -> SUM(NULL) -> ISNULL(...,0) -> 0
_MONTH_TAG = {
    "LW": "LW",
    "LW4": "L30D",
    "STW": "SSN_AVG_LAST_MONTH",
    "LY_SSN": "LYSP_SSN",
    "LYSP_MONTH": "LYSP_MONTH",
    "LYSP_WK": _NO_TAG,              # the monthly proc emits no LYSP_WK
}
# ── MONTH-ONLY 7th family: LAST 6 MONTH AVERAGE ──────────────────────────────────────────────
# Added on the client's request as a sixth *selectable* reference beside LW / L30D /
# SSN_AVG_LAST_MONTH / LYSP_SSN / NAT MODEL. The KPI tag L6M is emitted by
# SP_MONTH_WISE_ST_MJ_FIX_KPI (db-scripts/117) over the window
#     first day of (plan month - 6 months)  ..  last day of the PREVIOUS month
# i.e. six FULLY COMPLETED months, sharing SSN_AVG_LAST_MONTH's end anchor. For AUG-2026 that is
# 01-Feb-2026 .. 31-Jul-2026.
#
# It is deliberately WEEK-GRAIN-ABSENT: _fams_week() does not list it, so the MSSQL D-Weekly
# engine's generated SQL, its target columns and its report are all byte-identical to before.
# Everything that fans out per family (the #k pivot, the s1-s6 chain, AUTO_CONTRIBUTION, the
# GREATEST/REF_REMARKS selector) picks it up automatically from _fams(..., "month").
_L6M = ("L6M", "L6M", None)
# The weight column that scales it in the MAX-FIX / REF_REMARKS GREATEST. Lives on
# MONTH_WISE_WEIGHTAGE_REF (and, so the week->month "Build from weeks (MAX)" derive carries it,
# on WK_WISE_WEIGHTAGE_REF too — the weekly ENGINE never reads it). Bracketed T-SQL form;
# auto_gandola_sf.to_snowflake() rewrites [x] -> "x".
_L6M_WGT = "[L-6MTH AVG]"
# W/O CAP exception (client instruction, 2026-08-11): the W/O CAP chain drops every weightage
# factor — that is what "W/O CAP" means, and all six older families compete there at 100%. L6M is
# the ONE family that is still scaled there, at a flat 80%, because the client wants the last-six-
# month average discounted even in the uncapped view. Hardcoded rather than read from the weightage
# master on purpose: the whole point of the W/O CAP chain is that it does NOT join the weight
# table, and this must not become a per-month knob.
_L6M_WO_CAP_WGT = "0.80"
# The REF_REMARKS literal this family wins with. Month-only, so unlike 'LAST 4 WEEK REF' /
# 'SSN TILL WEEK REF' it needs no entry in _MONTH_REF_REMARKS — it is already month-worded.
_L6M_REF = "'LAST 6 MONTH REF'"
# The LSAW ("last-year same-period season avg week") block is a SEPARATE aggregation from the
# families and hardcodes its own tag; at month grain it reads the same LYSP_SSN the LY_SSN family
# does. Without this remap REV_LYSP_AVG_WK_SALE_Q -> 0, which would also zero
# MIN_LYSP_WK_AVG_SALE_Q and drop a live term out of FINAL SALE-Q.
_LSAW_TAG = {"week": "LYSP_SSN_AVG_WK", "month": "LYSP_SSN"}
# ── MONTH-ONLY RAW pass-through tags: (column prefix, KPI tag) ────────────────────────────────
# TD      = the single day today - 1 (yesterday).
# QTR_TD  = the FISCAL quarter to date (APR-JUN / JUL-SEP / OCT-DEC / JAN-MAR), i.e. the quarter's
#           first day through today - 1. On 13-Aug-2026 that is 01-Jul-2026 .. 12-Aug-2026.
# Both are CLAMPED per month exactly like L30D (db-script 123): a COMPLETED month keeps its own
# end (TD = its last day, QTR_TD = quarter start .. that month end) and only the current/future
# months fall back to yesterday.
#
# DELIBERATELY NOT A FAMILY. These are NOT in _fams_month(), so they get NO STK_BASE_FIX / AREA /
# GP_PSF / ACH% / F_ST_FIX / STR / AUTO_CONTRIBUTION columns, take no part in the MAX_FIX or
# REF_REMARKS GREATEST, and cannot move a single planned fixture. Six RAW columns each
# ({pfx}_AVG_STK_Q/_AVG_STK_V/_AVG_SALE_Q/_AVG_SALE_V/_AVG_GM_V/_GM_PCT), carried through the
# DEFERRED path in _kpi_block and surfaced on the report — "open the columns in the raw file"
# (client request, 2026-08-13). Wiring either one into the algorithm is a separate decision.
#
# (column_prefix, KPI tag). Four more added 2026-08-18 — same raw, unwired treatment:
#   MTD        month-to-date: the month's 1st .. TD_END (for AUG on 18-Aug: 01..17-Aug)
#   TD_L0001   TD (one day) restricted to storage location LGORT 0001
#   TD_L0006   ditto 0006
#   TD_L0017   ditto 0017 — LGORT 0017 is EXCLUDED from every other KPI (the KPI proc filters
#              0001+0006), so this family surfaces stock nothing else counts
# Computed by SP_MONTH_WISE_ST_MJ_FIX_KPI_EXT (db-script 265), which is ADDITIVE to the proc that
# emits the original 8 tags — those are computed by untouched SQL and provably unchanged.
# Prefixes are shortened (TD_L0001, not TD_LGORT_0001) only to keep the 6 column names per family
# readable; the KPI TAG on the right is the real value stored in the KPI table.
#
# MEASURED CAVEAT on the three LGORT families: LGORT is a STOCK dimension here. Their stock
# reconciles with the existing TD to within 2%, but their SALES capture only ~47% of TD sales,
# because 29% of sales value carries a BLANK LGORT and 0017 has no sales lines at all. Trust the
# stock measures; see the header of db-scripts/265 for the numbers.
_MONTH_RAW_FAMS = [("TD", "TD"), ("QTR_TD", "QTR_TD"),
                   ("MTD", "MTD"),
                   ("TD_L0001", "TD_LGORT_0001"),
                   ("TD_L0006", "TD_LGORT_0006"),
                   ("TD_L0017", "TD_LGORT_0017")]
_MONTH_RAW_SUFFIXES = ("AVG_STK_Q", "AVG_STK_V", "AVG_SALE_Q", "AVG_SALE_V", "AVG_GM_V", "GM_PCT")


def _month_raw_cols():
    """The MONTH-ONLY raw pass-through column names, in emit order. ONE definition, read by both
    _kpi_block (which computes them) and _target_cols (which stores them), so the two can never
    drift into an INSERT/column-list mismatch."""
    return [f"{p}_{s}" for p, _t in _MONTH_RAW_FAMS for s in _MONTH_RAW_SUFFIXES]


# ── MONTH-ONLY TOTALS (db-scripts/275) ───────────────────────────────────────────────────────
# Every KPI measure on MONTH_WISE_ST_MJ_FIX_KPI_DATA is an AVG_* over the days that measure was
# > 0, which reads like a period total and is not one. Measured on GEN_ART 1124014051 / WHT /
# AUG-2026 at the article twin's grain: AVG_SAL_Q pooled = 495 against 3,648 actually billed, the
# ratio being the ~7 days an average store sold it on. db-script 275 added the SUMs and the day
# counts to the maj-cat KPI table; these columns carry them onto the D-MONTHLY output.
#
# WIRED INTO NOTHING — deliberately, on instruction. They ride the DEFERRED path exactly like
# _MONTH_RAW_FAMS: no STK_BASE_FIX / AREA / GP_PSF / ACH% / F_ST_FIX / STR / AUTO_CONTRIBUTION
# column is derived from them, they take no part in the MAX_FIX or REF_REMARKS GREATEST, and they
# cannot move a planned fixture. They are output, and only output.
#
# EVERY month-grain family gets them: the seven _fams_month() prefixes AND the six raw ones, 9
# columns each = 117. Two blocks are deliberately EXCLUDED:
#   * _YTD_FAMS  — no monthly KPI tag exists, so every column would be a hard 0.
#   * the LSAW block — at month grain it reads the same LYSP_SSN tag the LY_SSN family reads
#     (_LSAW_TAG), so its totals would duplicate LY_SSN_TOT_* under a second name.
# LYSP_WK IS included even though its monthly tag is _NO_TAG (so its totals are 0), because every
# per-family loop in this engine emits that prefix and skipping it here alone would make this the
# one block whose prefix list differs from all the others.
_MONTH_TOT_SUFFIXES = ("TOT_STK_Q", "TOT_STK_V", "TOT_SALE_Q", "TOT_SALE_V", "TOT_GM_V",
                       "STK_DAYS", "SAL_DAYS", "GM_DAYS", "DATA_DAYS")
# Engine column suffix -> KPI TABLE column. The table spells sale SAL_, every engine column since
# the first D-Weekly build spells it SALE_, and that mismatch is why this map exists rather than an
# f-string: AVG_SAL_Q -> {p}_AVG_SALE_Q is the same rename the AVG block does inline.
_MONTH_TOT_SRC = {"TOT_STK_Q": "TOT_STK_Q", "TOT_STK_V": "TOT_STK_V",
                  "TOT_SALE_Q": "TOT_SAL_Q", "TOT_SALE_V": "TOT_SAL_V",
                  "TOT_GM_V": "TOT_GM_V",
                  "STK_DAYS": "STK_DAYS", "SAL_DAYS": "SAL_DAYS",
                  "GM_DAYS": "GM_DAYS", "DATA_DAYS": "DATA_DAYS"}


def _month_tot_fams():
    """(column prefix, KPI tag) for every family that gets total columns, in emit order."""
    return [(p, t) for p, t, _w in _fams_month()] + list(_MONTH_RAW_FAMS)


def _month_tot_cols():
    """The MONTH-ONLY total/day column names, in emit order. Same one-definition contract as
    _month_raw_cols: read by _kpi_block (computes) and _target_cols (stores)."""
    return [f"{p}_{s}" for p, _t in _month_tot_fams() for s in _MONTH_TOT_SUFFIXES]
# Month KPI table: no D_WEEKLY_ prefix (the loader proc owns the name), keyed MONTH_NO (CALENDAR
# month: 7 = July) and B_FY_YEAR in the LONG 'YYYY-YYYY' form.
_MONTH_KPI_TABLE = "MONTH_WISE_ST_MJ_FIX_KPI_DATA"


def _fams_month():
    """The six weekly prefixes remapped to their monthly KPI tags, plus the month-only L6M family
    LAST. The third element is unused at month grain (the predicate is MONTH_NO, not a per-family
    week) but kept so callers can unpack uniformly.

    L6M is APPENDED, never inserted: every per-family loop emits columns in this order, so keeping
    it last means no existing D_MONTHLY column changes position, and in the REF_REMARKS
    CASE-GREATEST-WHEN ladder the new reference only wins a tie that no older reference took."""
    return [(p, _MONTH_TAG[p], None) for p, _t, _w in _fams_week(1, 1)] + [_L6M]


def _target_cols(bk_fld=False, grain="week"):
    """Authoritative output column list. grain='month' swaps the period column FY_WEEK -> FY_MONTH
    in place, so the D-MONTHLY target keeps the identical column ORDER as D-Weekly."""
    cols = ["ST_CD", "ST_NM", "FLR", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN",
            "ST_FIX", "ST_AREA_SQ_FT", "ST_FLR_FIX", "DENSITY", "APF",
            "NAT_MIN", "NAT_MAX", "NAT_MODEL",
            "FY_MONTH" if grain == "month" else "FY_WEEK", "FY_YEAR"]
    # Snowflake bookfold columns — stored so the saved plan freezes them. DENSITY (above)
    # already carries FINAL_DENSITY on the bk_fld path.
    if bk_fld:
        cols += ["BK_FLD_STATUS", "BOOK_FOLD_CAT", "BOOK_FOLD_DENSITY", "NRML_DENSITY", "FINAL_DENSITY"]
        # SF-only Dimapur / revised-MIN-MAX columns. Gated on bk_fld (the exclusive Snowflake
        # marker, so MSSQL D-Weekly is untouched). Physical position here is irrelevant — the
        # report/grid order is set by sf_gandola._report_spec; these just need to EXIST so they
        # flow through the DDL / compute INSERT / native-proc snapshot. Computed in
        # build_setbased_statements' #g SELECT (dim_grid_cols). See ref_wk_wise_dimapur_model_uploader.
        cols += ["DIMAPUR_MODEL_STORES", "MIN_FIX_REV", "MAX_FIX_REV",
                 "DIMAPUR_MODEL", "NAT_NEW_MODEL", "FINAL_NAT_MODEL",
                 # Dimapur re-allocation chain (after FINAL NAT MODEL): NAT MODEL CONT% → ST-DIV FIX
                 # (uploaded master) → INT FIX-1 → MIN FIX. Display/reference; no rounding.
                 "NAT_MODEL_CONT_PCT", "ST_DIV_FIX", "INT_FIX_1", "MIN_FIX_DIM",
                 # GM MODEL — the maj-cat's uploaded contribution for the gandola-range band
                 # (MAJ_CAT_GM_MODEL_MASTER). WEEK grain bands on the row's own ST-DIV FIX;
                 # MONTH grain bands on ST_SEG_GND_FIX (below) and feeds INT FIX-1's GM branch.
                 "GM_MODEL"]
        if grain == "month":
            # REV-DIV RANKING (D-MONTHLY only) — the maj-cat's merchandising rank within its
            # REV-DIV, from MAJ_CAT_DIV_WISE_GM_RANKING_MASTER. Listed FIRST in this block so it
            # sits immediately after GM_MODEL in the stored column order, matching where the
            # report shows it. Only GM-segment rows carry a rank: REV-DIV 'GM' or 'LS' → the
            # number, everything else (MENS / LADIES / KIDS) → the text 'NA'. VARCHAR, not a
            # number, precisely because 'NA' is a value it must be able to hold — see the #c rnk
            # CTE for the full rule.
            # REV ST FIX (D-MONTHLY only) — the ST-DIV FIX pot handed out in REV-DIV RANKING
            # order, each maj-cat taking its GM MODEL in full or nothing. Sits next to the
            # ranking that drives it. Numeric, so no _TEXT_COLS entry: an apparel row is 0
            # (not applicable) rather than 'NA', because unlike the rank this IS a quantity and
            # it has to stay summable across a floor.
            cols += ["REV_DIV_RANKING", "REV_ST_FIX"]
            # REV-FLR (D-MONTHLY only) — the REVISED floor: in a 3+-floor store a clubbed maj-cat
            # moves to the floor of its clubbed apparel division (MAJ_CAT_CLUBBED_DIV_MASTER),
            # otherwise it keeps FLR. Computed in the #c chain (needs grid-wide aggregates) — see
            # the flrq / club / rf CTEs. Typed like FLR itself (VARCHAR, via
            # auto_gandola_sf._TEXT_COLS) because it carries floor labels ('0', '1', 'NA', …).
            cols += ["REV_FLR"]
            # NATIONAL REV MODEL / REV NAT FIX (D-MONTHLY only):
            #   NATIONAL REV MODEL = MAJ_CAT_REV_NAT_CONT_MASTER.REV_NAT_CONT for this maj-cat — a
            #     store-less national contribution share (sums to 1.0 per apparel DIV and 1.0 across
            #     the GM segment). Missing maj-cat -> 0.
            #   REV NAT FIX        = NATIONAL REV MODEL x ST-DIV FIX — that share applied to the
            #     row's division fixture pot. ST_DIV_FIX is the REVISED floor's pot at month grain,
            #     so this is computed in the #c chain after it resolves (rf2/rf3), not in #g.
            #   REV NAT FIX ROUNDOFF = the same value put through ST_MODEL_WITH_ROUNDOFF's banded
            #     rounding ladder (_band_round_nm), so the curve's fixture figure can be read as a
            #     stockable count instead of a raw fraction. Raw REV NAT FIX is kept beside it.
            #   MODEL STK QTY      = REV NAT FIX ROUNDOFF x FINAL DENSITY — the stock the model
            #     fixture count implies (the DISPLAY_STK formula with the model's fixture figure).
            #     Reads the ROUNDED fix (client change, 2026-08-11), so both it and DISPLAY_STK
            #     multiply a banded count and the column ties back to the ROUNDOFF beside it.
            cols += ["NATIONAL_REV_MODEL", "REV_NAT_FIX", "REV_NAT_FIX_ROUNDOFF", "MODEL_STK_QTY"]
            # ST-SEG GND FIX (D-MONTHLY only) — the store's GM gandola total: SUM(DISTINCT ST_DIV_FIX)
            # per store × SEG, read from the grid's own ST-DIV FIX values. DISTINCT is by VALUE, so
            # two floors/divisions holding the same fixture count collapse to one (the client's
            # "sum(distinct ST-DIV FIX)"). Bands GM MODEL. Computed in the #c chain, not #g — it
            # needs a grid-wide aggregate, which cannot be a sibling window in #g's own SELECT.
            cols += ["ST_SEG_GND_FIX"]
        # SF-only store-level fixtures — summed per store from SPACE_PLAN_STORE_FLOOR
        # (installed / cart / back-of-store size), surfaced as display columns. WK16 algo file.
        cols += ["ST_INSTALLED_FIX", "ST_C_ART_FIX", "ST_B_SZ_FIX"]
        # Two parallel REFERENCE allocation chains (WK16 algo file). DISPLAY/REFERENCE ONLY —
        # computed in the #f stage from existing #e outputs via store×floor×REV-DIV window sums;
        # they do NOT feed the core model / MIN_FIX / DISPLAY_STK. See build_setbased_statements #f.
        #   Chain A (off ST-DIV FIX + INT FIX-1): MIN FLR-DIV → REM FLR-DIV → REM FIX → INT FIX-2/3
        #   Chain B (off MAX_FIX):                ST-MDL MIN → MIN ST-FLR-DIV → REM ST-FLR-DIV → REM ST-FLR FIX → INT ST-FIX-2/3
        #   ST-FLR BALANCE = ST_FLR_FIX − SUM(<claim>) over (store, floor), where <claim> is
        #     FINAL_ST_MODEL_FIX at WEEK grain and REV_NAT_FIX_ROUNDOFF at MONTH grain (see #e).
        cols += ["MIN_FLR_DIV_FIX", "REM_FLR_DIV_FIX", "REM_FIX", "INT_FIX_2", "INT_FIX_3",
                 "ST_MDL_MIN_FIX", "MIN_ST_FLR_DIV_FIX", "REM_ST_FLR_DIV_FIX", "REM_ST_FLR_FIX",
                 "INT_ST_FIX_2", "INT_ST_FIX_3", "ST_FLR_BALANCE"]
    # grain-aware: month grain carries the extra L6M family (13 columns here + its
    # AUTO_CONTRIBUTION below). Week grain returns exactly the six families it always did.
    for p, _t, _w in _fams(0, 0, grain):
        cols += [f"{p}_AVG_STK_Q", f"{p}_AVG_STK_V", f"{p}_AVG_SALE_Q", f"{p}_AVG_SALE_V",
                 f"{p}_AVG_GM_V", f"{p}_GM_PCT",
                 f"{p}_STK_BASE_FIX", f"{p}_AREA", f"{p}_ST_MAJ_CAT_GP_PSF",
                 f"{p}_ST_FLR_GP_PSF", f"{p}_ST_FLR_ACH_PCT", f"{p}_F_ST_FIX", f"{p}_STR"]
    # LYSP SSN AVG WK — pass-through KPI (display/report only; no fixture/model math)
    # + REV_LYSP_AVG_WK_SALE_Q: margin-protected revised qty derived from those columns.
    cols += ["LYSP_SSN_AVG_WK_SALE_Q", "LYSP_SSN_AVG_WK_SALE_V",
             "LYSP_SSN_AVG_WK_GM_V", "LYSP_SSN_AVG_WK_GM_PCT",
             "REV_LYSP_AVG_WK_SALE_Q"]
    # ST / ST-MAJ-CAT YTD avg-week — 12 raw pass-through + GM%/REV/GR% computed.
    for p in _YTD_FAMS:
        cols += [f"{p}_SALE_Q", f"{p}_SALE_V", f"{p}_GM_V", f"{p}_GM_PCT", f"REV_{p}_SALE_Q"]
    cols += ["ST_YTD_AVG_WK_GR_PCT", "ST_MAJ_YTD_AVG_WK_GR_PCT",
             "REV_SALE_Q_BASE_ON_ST_GR", "REV_SALE_Q_BASE_ON_ST_MAJ_CAT",
             "MIN_LYSP_WK_AVG_SALE_Q"]
    cols += ["INI_ST_MODEL_FIX", "ST_MODEL_WITH_ROUNDOFF", "FINAL_ST_MODEL_FIX",
             "MAX_FIX", "MIN_FIX", "ST_FLR_BAL", "BAL_FIX", "ST_RMN_BAL_FIX",
             "INI_FINAL_FIX", "REV_MAX", "FINAL_FIX_ROUNDOFF", "DISPLAY_STK",
             "FINAL_ST_FLR_BAL", "REF_REMARKS", "MIN_STR",
             # auto-contribution = revised fix ÷ store-division total (kept before BGT/SALE).
             # Generated from the same grain-aware family list as the block above and in the same
             # order, so the six weekly names are emitted exactly as they were listed by hand and
             # month grain gains L6M_AUTO_CONTRIBUTION_FIX at the end.
             *[f"{p}_AUTO_CONTRIBUTION_FIX" for p, _t, _w in _fams(0, 0, grain)],
             "REFERENCE_REVISED_FIX", "REFERENCE_AUTO_CONTRIBUTION_FIX",
             "BGT_SALE_QTY", "SALE_QTY_PD",
             # FINAL SALE-Q depends on SALE_QTY_PD → computed in the final SELECT, kept last.
             "FINAL_SALE_Q"]
    # ── W/O CAP (fully-uncapped) parallel allocation set — appended at the very end ──
    # Same algo as above but weightage = 100% (no WK_WISE_WEIGHTAGE_REF, no MIN_FIX
    # REF_WGT_PCT) and no NAT_MAX ceiling in INI_FINAL_FIX. See #c/#d/#e + final SELECT.
    cols += ["MAX_FIX_WO_CAP", "MIN_FIX_WO_CAP", "BAL_FIX_WO_CAP", "ST_FLR_BAL_WO_CAP",
             "ST_RMN_BAL_FIX_WO_CAP", "INI_FINAL_FIX_WO_CAP", "FINAL_FIX_ROUNDOFF_WO_CAP",
             "REF_REMARKS_WO_CAP", "DISPLAY_STK_WO_CAP", "MIN_STR_WO_CAP",
             # the three sale-qty outputs (computed in the final SELECT, like their capped twins)
             "BGT_SALE_QTY_WO_CAP", "SALE_QTY_PD_WO_CAP", "FINAL_SALE_Q_WO_CAP"]
    # ── MONTH-ONLY raw KPI pass-through (TD / QTR_TD) — LAST of all ──────────────────────────
    # Appended after every existing column, including the W/O CAP block, so ensure_columns' ALTER
    # order matches this list's order and no stored column shifts position. They feed nothing:
    # see _MONTH_RAW_FAMS.
    if grain == "month":
        cols += _month_raw_cols()
        # ── MONTH-ONLY TOTALS + day counts (db-scripts/275) — LAST OF ALL ────────────────────
        # 117 columns: 9 per family x 13 month-grain families. Appended after even the raw block
        # for the same reason it was appended after W/O CAP — every stored column keeps the exact
        # position it had before, so ensure_columns only ever ALTERs new columns onto the end and
        # an export taken before this change still lines up column-for-column as far as it goes.
        # They feed nothing: see _MONTH_TOT_SUFFIXES and the DEFERRED path in _kpi_block.
        cols += _month_tot_cols()
    return cols


def _band_round_nm(v, mid=3, nmin="NAT_MIN"):
    # `mid` is the upper bound of the 0.5-multiple band. Default 3 (the s5 seed keeps the
    # original client band). ST_MODEL_WITH_ROUNDOFF's display override passes mid=2 (client's
    # WK16 MROUND ladder: <=2 -> 0.5, else <=10 -> 1).
    # `nmin` is the column the smallest rung snaps to. Default NAT_MIN (week grain / MSSQL);
    # D-MONTHLY passes MIN_FIX_REV ("REV MIN-FIX 1") — see _NMIN in run(). Callers that need a
    # table-qualified reference pass e.g. nmin="T.NAT_MIN".
    return f"""ISNULL(ROUND(
        CASE
            WHEN ({v}) < 0.25 THEN ROUND(({v})/NULLIF({nmin},0),0)*{nmin}
            WHEN ({v}) <= 0.25 THEN ROUND(({v})/0.125,0)*0.125
            WHEN ({v}) <= 0.5  THEN ROUND(({v})/0.25,0)*0.25
            WHEN ({v}) <= {mid}    THEN ROUND(({v})/0.5,0)*0.5
            WHEN ({v}) <= 10   THEN ROUND(({v})/1,0)*1
            ELSE FLOOR(({v}))
        END, 3), 0)"""


def _band_round_final(v, nmin="NAT_MIN"):
    # `nmin` — same contract as _band_round_nm above: NAT_MIN everywhere except D-MONTHLY,
    # which snaps the sub-0.125 rung to MIN_FIX_REV ("REV MIN-FIX 1").
    return f"""ISNULL(
        CASE
            WHEN ({v}) < 0.125 THEN ROUND(({v})/NULLIF({nmin},0),0)*{nmin}
            WHEN ({v}) < 0.25  THEN ROUND(({v})/0.125,0)*0.125
            WHEN ({v}) < 0.5   THEN ROUND(({v})/0.25,0)*0.25
            WHEN ({v}) < 3     THEN ROUND(({v})/0.5,0)*0.5
            ELSE                    ROUND(({v})/1,0)*1
        END, 0)"""


def _gm_model_bands():
    """GM MODEL master turned into explicit (RNG_LO, RNG_HI] bands, ready to join.

    MAJ_CAT_GM_MODEL_MASTER lists one CONT per gandola-range CEILING (50 / 70 / 100 / 150 / 177 in
    the current file), so a value's band is (previous range, this range]: 0-50 takes the 50 row,
    51-70 the 70 row, and so on. The largest range is open-ended at the top (RNG_HI forced high) so
    a store bigger than every listed range keeps the top CONT. The inner GROUP BY de-dupes
    (MAJ_CAT, GND_RNG) so a double-uploaded master can never fan out the grid.

    Used twice: the #g join (WEEK grain, banding the row's own ST-DIV FIX) and the #c join
    (MONTH grain, banding the store's ST_SEG_GND_FIX total)."""
    return ("SELECT MAJ_CAT, GND_RNG, CONT, "
            "ISNULL(LAG(GND_RNG) OVER (PARTITION BY MAJ_CAT ORDER BY GND_RNG), -1) AS RNG_LO, "
            "CASE WHEN GND_RNG = MAX(GND_RNG) OVER (PARTITION BY MAJ_CAT) "
            "THEN 1000000000 ELSE GND_RNG END AS RNG_HI "
            "FROM (SELECT MAJ_CAT, GND_RNG, MAX(CONT) AS CONT "
            "FROM MAJ_CAT_GM_MODEL_MASTER WITH (NOLOCK) WHERE GND_RNG IS NOT NULL "
            "GROUP BY MAJ_CAT, GND_RNG) GM0")


def build_setbased_statements(WK, FY, WKCAL, FYS, PERIOD, STFILT="", target=None, has_wknat=False, has_mm=False,
                              ssn_from_product=False, bk_fld=False,
                              grain="week", MONTH=None, MONTH_NO=None, DAYS="7"):
    """Return an ordered list of SQL statements (temp-table pipeline ending in the
    INSERT into `target`). Every computed column is CAST to its decimal scale so the
    output matches the stepped pipeline's per-step rounding exactly.

    SPACE_PLAN_NAT_MODEL is NOT used by this (D-Weekly Plan) pipeline — NAT bounds and the
    national model come solely from the two masters below, with no fallback:
      has_wknat: when True (table exists), NAT_MODEL = the week-wise store×maj-cat master
        (ST_MAJ_CAT_WK_WISE_NAT_MODEL_MASTER) WK_<week> value; a store×maj-cat/week missing
        there → 0. When False (table absent) → NAT_MODEL 0 for every row.
      has_mm:    when True (table exists), NAT_MIN/NAT_MAX = the maj-cat MIN/MAX master
        (MAJ_CAT_MIN_MAX_MASTER); a maj-cat missing there → 0/0. When False → 0/0.
    PERIOD is retained for signature compatibility but no longer referenced (it only fed the
    removed SPACE_PLAN_NAT_MODEL join).

    grain='month' (the D-MONTHLY engine, Snowflake only) keeps the algorithm and every output
    column identical and swaps only the period axis:
      * KPI source/predicate  -> MONTH_WISE_ST_MJ_FIX_KPI_DATA on MONTH_NO (see _kpi_block)
      * floor master          -> MONTH_WISE_ST_FLOOR_MASTER on FY_MONTH (MODE of the month's weeks)
      * weightage ref         -> MONTH_WISE_WEIGHTAGE_REF on FY_MONTH (same weight column names)
      * nat / dimapur model   -> the LONG month masters on FY_MONTH (see the callers' joins)
      * period column         -> FY_MONTH instead of FY_WEEK
      * DAYS                  -> days in the period, 7 for a week and 28/35 for a 4/5-week month;
                                 BGT_SALE_QTY is a per-day rate x DAYS, so leaving it at 7 would
                                 report a week's budget on a monthly plan.
    MONTH is the quoted fiscal month literal (e.g. "'JUL'"); MONTH_NO the CALENDAR month number."""
    tgt = target or TARGET
    month = grain == "month"
    fams = _fams(WK, WKCAL, grain)

    # ── The floor the MATH runs on — plain FLR at every grain ─────────────────────────────
    # Client's revised spec: D-MONTHLY plans on the row's OWN floor, exactly like D-Weekly.
    # REV_FLR is still DERIVED and REPORTED (the rf CTE in #c, and it stays in _target_cols), but
    # nothing computes against it any more. _FLR is therefore "FLR" everywhere; it is kept as a
    # name rather than inlined so the swap is one line if the clubbing is ever reinstated.
    #
    # This governs three families of REV_FLR reference, all now on FLR:
    #   1. the 'NA' gates (FINAL_NAT_MODEL, ST_FLR_BAL, FINAL_ST_FLR_BAL, FINAL_ST_MODEL_FIX)
    #   2. every store×floor / store×floor×REV-DIV window partition (_pfl / _pfld and the
    #      floor GP-PSF sums, TOTAL_NAT_MODEL, NAT MODEL CONT%, the balance chain)
    #   3. the per-floor INPUT lookups in the #c rf2 layer — ST-DIV FIX from ST_DIV_FIX_MASTER
    #      (sdf) and the four SPACE_PLAN_STORE_FLOOR columns ST_FLR_FIX / ST_INSTALLED_FIX /
    #      ST_C_ART_FIX / ST_B_SZ_FIX (sff). A row is once again allocated against the capacity
    #      of the floor it actually sits on.
    # APF always came from the row's own floor, so it is unaffected.
    #
    # `_month_sf` (month AND bk_fld) still marks the D-MONTHLY Snowflake SHAPE — the rf/rf2 chain,
    # the REV_FLR column itself, and the REV min/max band below. It no longer picks the floor.
    # D-Weekly and MSSQL are untouched: _FLR was already "FLR" there.
    _month_sf = month and bk_fld
    _FLR = "FLR"

    # ── D-MONTHLY min/max band: REV MIN-FIX 1 / REV MAX-FIX 1 in place of NAT_MIN / NAT_MAX ──
    # Client's revised spec: at MONTH grain every min/max bound in the plan is the REVISED pair
    # (MIN_FIX_REV / MAX_FIX_REV, reported as "REV MIN-FIX 1" / "REV MAX-FIX 1"), not the raw
    # maj-cat master pair. _NMIN/_NMAX are threaded through every site that used to name NAT_MIN /
    # NAT_MAX in a FORMULA:
    #     the two band-round ladders (_band_round_nm / _band_round_final, via their nmin arg)
    #     ST_MODEL_WITH_ROUNDOFF · FINAL_ST_MODEL_FIX · MIN_FIX · MIN_FIX_WO_CAP
    #     INI_FINAL_FIX · REV_MAX · FINAL_FIX_ROUNDOFF(+_WO_CAP) · REV_NAT_FIX_ROUNDOFF
    # and therefore, transitively, DISPLAY_STK and the sale quantities.
    #
    # NOT swapped — the DEFINITIONS of MIN_FIX_REV / MAX_FIX_REV themselves (see the #g block
    # below), which are DERIVED from NAT_MIN / NAT_MAX. Swapping those would be circular.
    # NAT_MIN / NAT_MAX remain stored and reported as their own columns, unchanged.
    #
    # Gate is `month and bk_fld` (_month_sf): MIN_FIX_REV / MAX_FIX_REV only exist when bk_fld
    # (they come from dim_grid_cols), and week grain must stay byte-identical. Kept as its own
    # name because it is a different decision from the floor one above.
    _revband = _month_sf
    _NMIN = "MIN_FIX_REV" if _revband else "NAT_MIN"
    _NMAX = "MAX_FIX_REV" if _revband else "NAT_MAX"

    # NAT_MODEL source: week-wise (per store × maj-cat × week) master ONLY — SPACE_PLAN_NAT_MODEL
    # is no longer used in the D-Weekly Plan. Missing table/row → NAT_MODEL 0 (silent, no fallback).
    if has_wknat:
        # Wide master: one row per store × maj-cat × FY, one column per week (WK_1..WK_53).
        # This week's model is the WK_<week> column (was long FY_WEEK/NAT_MODEL pre-57).
        # bk_fld=True (Snowflake only) adds BK_FLD_STATUS as a 4th key so each store's model
        # is matched to that store's own bookfold status (A.BK_FLD_STATUS from ST_MASTER);
        # a store with no matching (ST_CD,MAJ_CAT,FY,BK_FLD_STATUS) row → NAT_MODEL 0 (hard, no fallback).
        #
        # grain='month' reads the LONG month master instead: one row per store × maj-cat × FY ×
        # BK_FLD_STATUS × FY_MONTH with a single NAT_MODEL column, so the week selector becomes a
        # FY_MONTH predicate. Same alias (WKN) and same output column, so nothing downstream moves.
        nat_tbl = ("ST_MAJ_CAT_MONTH_WISE_NAT_MODEL_MASTER" if month
                   else "ST_MAJ_CAT_WK_WISE_NAT_MODEL_MASTER")
        nat_val = "MAX(NAT_MODEL)" if month else f"MAX(WK_{WK})"
        nat_per = f" AND FY_MONTH={MONTH}" if month else ""
        if bk_fld:
            wkn_join = (f"LEFT JOIN (SELECT ST_CD, MAJ_CAT, BK_FLD_STATUS, {nat_val} AS NAT_MODEL "
                        f"FROM {nat_tbl} WITH (NOLOCK) "
                        f"WHERE FY IN ({FY},{FYS}){nat_per} GROUP BY ST_CD, MAJ_CAT, BK_FLD_STATUS) WKN "
                        "ON WKN.ST_CD=A.ST_CD AND WKN.MAJ_CAT=A.MAJ_CAT "
                        "AND WKN.BK_FLD_STATUS=A.BK_FLD_STATUS")
        else:
            wkn_join = (f"LEFT JOIN (SELECT ST_CD, MAJ_CAT, {nat_val} AS NAT_MODEL "
                        f"FROM {nat_tbl} WITH (NOLOCK) "
                        f"WHERE FY IN ({FY},{FYS}){nat_per} GROUP BY ST_CD, MAJ_CAT) WKN "
                        "ON WKN.ST_CD=A.ST_CD AND WKN.MAJ_CAT=A.MAJ_CAT")
        nat_model_expr = "CAST(ISNULL(WKN.NAT_MODEL,0) AS decimal(18,4)) AS NAT_MODEL"
    else:
        # wk-master absent → NAT_MODEL 0 for every row (no SPACE_PLAN_NAT_MODEL fallback).
        wkn_join = ""
        nat_model_expr = "CAST(0 AS decimal(18,4)) AS NAT_MODEL"

    # NAT_MIN/NAT_MAX source: maj-cat MIN/MAX master ONLY — SPACE_PLAN_NAT_MODEL is no longer used.
    # Missing table/row → NAT_MIN/NAT_MAX 0 (silent, no fallback).
    if has_mm:
        # alias MMX (not MM — that is already the ST_MASTER join for AREA/APF).
        mm_join = ("LEFT JOIN (SELECT MAJ_CAT, MAX(MIN_FIX) AS MIN_FIX, MAX(MAX_FIX) AS MAX_FIX "
                   "FROM MAJ_CAT_MIN_MAX_MASTER WITH (NOLOCK) GROUP BY MAJ_CAT) MMX "
                   "ON MMX.MAJ_CAT=A.MAJ_CAT")
        nat_min_expr = "CAST(ISNULL(MMX.MIN_FIX,0) AS decimal(18,4)) AS NAT_MIN"
        nat_max_expr = "CAST(ISNULL(MMX.MAX_FIX,0) AS decimal(18,4)) AS NAT_MAX"
    else:
        # MIN/MAX master absent → NAT_MIN/NAT_MAX 0 (no SPACE_PLAN_NAT_MODEL fallback).
        mm_join = ""
        nat_min_expr = "CAST(0 AS decimal(18,4)) AS NAT_MIN"
        nat_max_expr = "CAST(0 AS decimal(18,4)) AS NAT_MAX"

    # ── SF-only (bk_fld) Dimapur-model + revised MIN/MAX display columns ──────────────
    # All reference the underlying JOIN columns (not the sibling SELECT aliases), so they can be
    # computed in the SAME #g SELECT. Gated on bk_fld → MSSQL D-Weekly never sees them.
    #   DIMAPUR MODEL STORES = ST_CD when the store's IS_DIMAPUR_MODEL flag is set, else '' (blank)
    #   MIN-FIX (REV)  = IF(SSN in OC/GM_W, NAT_MIN; SEG=GM → NAT_MIN; else IF(ST_FIX>=300,1,0.5)*NAT_MIN)
    #   MAX-FIX (REV)  = IF(SEG=GM, NAT_MAX; else GREATEST(NAT_MODEL, NAT_MAX, NAT_MAX, IF(NAT_MAX+NAT_MODEL>0,0,2)))
    #   DIMAPUR MODEL  = dimapur week-wise master value (by MAJ_CAT) when flag set, else 0
    #   NAT NEW MODEL  = IF(SEG=GM AND dimapur-store, DIMAPUR MODEL, NAT_MODEL)
    #   FINAL NAT MODEL= IF(FLR='NA', 0, NAT NEW MODEL)      -- display-only; core math still uses NAT_MODEL
    if bk_fld:
        _nmin = "ISNULL(MMX.MIN_FIX,0)" if has_mm else "0"
        _nmax = "ISNULL(MMX.MAX_FIX,0)" if has_mm else "0"
        _nmod = "ISNULL(WKN.NAT_MODEL,0)" if has_wknat else "0"
        _stfix = "ISNULL(STT.ST_TTL_FIX,0)"
        _dimraw = "ISNULL(DMM.DIMAPUR_MODEL,0)"
        # flag accepts Y / YES / 1 / TRUE / T (case/space-insensitive); everything else = not-Dimapur
        _dimflag = "CASE WHEN UPPER(LTRIM(RTRIM(ISNULL(SMD.IS_DIMAPUR_MODEL,'')))) IN ('Y','YES','1','TRUE','T') THEN 1 ELSE 0 END"
        _flr = "ISNULL(C.FLR,'NA')"
        # REV-DIV (Excel port, from grid SEG/DIV): GM stores collapse to SEG (LS→DIV), else DIV.
        _revdiv_a = "CASE WHEN A.SEG='GM' THEN (CASE WHEN A.DIV='LS' THEN A.DIV ELSE A.SEG END) ELSE A.DIV END"
        _st_div_fix = "ISNULL(SDF.ST_DIV_FIX,0)"
        # Dimapur-store flag: scoped join to ST_MASTER.IS_DIMAPUR_MODEL (one row per store) — kept
        # LOCAL to this D-Weekly engine so the shared grid_source_sql / the other SF plans don't
        # take on the IS_DIMAPUR_MODEL dependency. store-less Dimapur week-wise master (keyed by
        # MAJ_CAT only) supplies this week's WK_<n> value. ST-DIV FIX = uploaded per
        # store×FLR×REV-DIV fixture master (ST_DIV_FIX_MASTER), matched on the store's
        # resolved FLR (C.FLR, else 'NA') AND its REV-DIV.
        dim_join = (
            "LEFT JOIN (SELECT ST_CD, MAX(IS_DIMAPUR_MODEL) AS IS_DIMAPUR_MODEL "
            "FROM ST_MASTER WITH (NOLOCK) GROUP BY ST_CD) SMD ON SMD.ST_CD=A.ST_CD "
            # month grain: the LONG month master (MAJ_CAT × SSN × FY × FY_MONTH × DIMAPUR_MODEL).
            # Its FY comes from the calendar (the week-wise source has no FY column), so filter on
            # FY_MONTH + FY here; same alias/column so nothing downstream changes.
            + (f"LEFT JOIN (SELECT MAJ_CAT, MAX(DIMAPUR_MODEL) AS DIMAPUR_MODEL "
               "FROM ST_MAJ_CAT_MONTH_WISE_DIMAPUR_MODEL_MASTER WITH (NOLOCK) "
               f"WHERE FY IN ({FY},{FYS}) AND FY_MONTH={MONTH} "
               "GROUP BY MAJ_CAT) DMM ON DMM.MAJ_CAT=A.MAJ_CAT " if month else
               f"LEFT JOIN (SELECT MAJ_CAT, MAX(WK_{WK}) AS DIMAPUR_MODEL "
               "FROM ST_MAJ_CAT_WK_WISE_DIMAPUR_MODEL_MASTER WITH (NOLOCK) "
               "GROUP BY MAJ_CAT) DMM ON DMM.MAJ_CAT=A.MAJ_CAT ") +
            # WEEK grain only. At MONTH grain the same lookup lives in the #c chain (the sdf CTE),
            # alongside the sff fixture lookup — same keys (ST_CD, REV_DIV, FLR), same 0-on-miss
            # rule, just resolved after the grid is materialised.
            ("" if month else
               "LEFT JOIN (SELECT ST_CD, REV_DIV, FLR, MAX(ST_DIV_FIX) AS ST_DIV_FIX "
               "FROM ST_DIV_FIX_MASTER WITH (NOLOCK) GROUP BY ST_CD, REV_DIV, FLR) SDF "
               f"ON SDF.ST_CD=A.ST_CD AND LTRIM(RTRIM(SDF.REV_DIV))=LTRIM(RTRIM({_revdiv_a})) "
               f"AND LTRIM(RTRIM(ISNULL(SDF.FLR,'NA')))=LTRIM(RTRIM({_flr}))")
            # GM MODEL (WEEK grain only) — banded lookup into the uploaded MAJ_CAT × GND_RNG
            # contribution master on the ROW's own ST-DIV FIX (one floor × one REV-DIV pot).
            # See _gm_model_bands() for the band construction; a maj-cat absent from the master →
            # no match → GM MODEL 0. NOTE ST-DIV FIX = 0 falls into the FIRST band here.
            #
            # MONTH grain deliberately omits this join: D-MONTHLY bands on the store's
            # SUM(DISTINCT ST-DIV FIX) total instead, which is a grid-wide aggregate and therefore
            # computed in the #c chain (see the ST_SEG_GND_FIX / GM_MODEL layers below).
            + ("" if month else
               f" LEFT JOIN ({_gm_model_bands()}) GMM "
               f"ON GMM.MAJ_CAT=A.MAJ_CAT AND {_st_div_fix} > GMM.RNG_LO "
               f"AND {_st_div_fix} <= GMM.RNG_HI"))
        _min_fix_rev = (
            f"CASE WHEN A.SSN IN ('OC','GM_W') THEN {_nmin} "
            f"WHEN A.SEG='GM' THEN CASE WHEN {_stfix}<=300 AND {_nmin}>0 "
            f"THEN GREATEST({_nmin}, CASE WHEN {_nmin}<=0.0625 THEN {_nmin} ELSE {_nmin} END) ELSE {_nmin} END "
            f"ELSE (CASE WHEN {_stfix}>=300 THEN 1 ELSE 0.5 END)*{_nmin} END")
        _max_fix_rev = (
            f"CASE WHEN A.SEG='GM' THEN {_nmax} ELSE GREATEST("
            f"(CASE WHEN {_nmod}>10 THEN 1 WHEN {_nmod}>5 THEN 1 ELSE 1 END)*{_nmod}, "
            f"{_nmax}, "
            f"(CASE WHEN A.ST_AREA_SQ_FT>=13500 THEN 1.00 ELSE 1.00 END)*{_nmax}, "
            f"CASE WHEN ({_nmax}+{_nmod})>0 THEN 0 ELSE 2 END) END")
        _dim_model = f"CASE WHEN {_dimflag}=1 THEN {_dimraw} ELSE 0 END"
        _nat_new = f"CASE WHEN A.SEG='GM' AND {_dimflag}=1 THEN {_dimraw} ELSE {_nmod} END"
        _final_nat = f"CASE WHEN {_flr}='NA' THEN 0 ELSE {_nat_new} END"
        # MIN FIX = IF(FINAL NAT MODEL>0, MIN-FIX(REV), 0). Both inputs are grid-level → compute in #g.
        _min_fix_dim = f"CASE WHEN ({_final_nat})>0 THEN {_min_fix_rev} ELSE 0 END"
        dim_grid_cols = (
            # REV-FLR is NOT emitted here: it needs grid-wide aggregates (the store's floor count and
            # the clubbed division's floor), so it is built in the #c chain — like GM_MODEL at month
            # grain. See the rf/flrq/club CTEs below.
            f"CAST(CASE WHEN {_dimflag}=1 THEN A.ST_CD ELSE '' END AS VARCHAR(200)) AS DIMAPUR_MODEL_STORES, "
            f"{_cast(_min_fix_rev, 'MIN_FIX_REV')} AS MIN_FIX_REV, "
            f"{_cast(_max_fix_rev, 'MAX_FIX_REV')} AS MAX_FIX_REV, "
            f"{_cast(_dim_model, 'DIMAPUR_MODEL')} AS DIMAPUR_MODEL, "
            f"{_cast(_nat_new, 'NAT_NEW_MODEL')} AS NAT_NEW_MODEL, "
            # FINAL_NAT_MODEL / MIN_FIX_DIM gate on FLR='NA' at BOTH grains. At month grain they
            # are emitted from the #c rf2/rf3 layers instead of here (same pattern as GM_MODEL),
            # so they sit beside ST_DIV_FIX and the sff lookups. NAT_NEW_MODEL + MIN_FIX_REV,
            # their two inputs, are plain #g columns and stay here.
            + ("" if month else f"{_cast(_final_nat, 'FINAL_NAT_MODEL')} AS FINAL_NAT_MODEL, ")
            # ST_DIV_FIX likewise: at month grain the pot is looked up in the #c chain.
            + ("" if month else f"{_cast(_st_div_fix, 'ST_DIV_FIX')} AS ST_DIV_FIX, ")
            # week grain only — at month grain GM_MODEL is produced by the #c chain instead
            + ("" if month else f"{_cast('ISNULL(GMM.CONT,0)', 'GM_MODEL')} AS GM_MODEL, ")
            + ("" if month else f"{_cast(_min_fix_dim, 'MIN_FIX_DIM')} AS MIN_FIX_DIM,"))
        # Month grain: the same two expressions, moved to the #c rf CTE. They live there rather
        # than in #g only because ST_DIV_FIX / the sff lookups now share that layer — the 'NA'
        # test is on plain FLR, identical to the #g week-grain version above.
        # MUST be r.-qualified: this is evaluated in the rf2 projection, whose FROM joins `sdf SD`
        # — and ST_DIV_FIX_MASTER has an FLR column too, so a bare FLR is ambiguous. (The previous
        # REV_FLR version needed no qualifier because that name existed only in rf.)
        _final_nat_rev = "CASE WHEN r.FLR='NA' THEN 0 ELSE r.NAT_NEW_MODEL END"
        _min_fix_dim_rev = "CASE WHEN (FINAL_NAT_MODEL)>0 THEN MIN_FIX_REV ELSE 0 END"
    else:
        dim_join = ""
        dim_grid_cols = ""

    # SF-only store-level fixtures (INSTALLED / C-ART / B-SZ) — summed per store from
    # SPACE_PLAN_STORE_FLOOR and surfaced as display columns (WK16 algo file). bk_fld-gated so
    # MSSQL D-Weekly (whose SPACE_PLAN_STORE_FLOOR may lack C_ART/BS) is untouched.
    if bk_fld:
        stt_agg = (", SUM(INSTALLED_FIX) AS ST_INSTALLED_FIX, "
                   "SUM(C_ART) AS ST_C_ART_FIX, SUM(BS) AS ST_B_SZ_FIX")
        # Display cols at STORE-FLOOR grain — the resolved floor's own row value (SFF join),
        # NOT a per-store SUM/MAX. ST-INSTALLED FIX = SFF.INSTALLED_FIX (same source as ST_FLR /
        # REM_FIX), ST C-ART FIX = SFF.C_ART, ST B-SZ FIX = SFF.BS. Missing floor row → 0.
        stfix_grid_cols = ("CAST(ISNULL(SFF.INSTALLED_FIX,0) AS decimal(18,4)) AS ST_INSTALLED_FIX, "
                           "CAST(ISNULL(SFF.C_ART,0) AS decimal(18,4)) AS ST_C_ART_FIX, "
                           "CAST(ISNULL(SFF.BS,0) AS decimal(18,4)) AS ST_B_SZ_FIX,")
        # WK16 algo file: store total ST_FIX = SUM(INSTALLED_FIX) across the store's floors
        # (i.e. ST_INSTALLED_FIX) — NOT MAX(ST_TTL_FIX), and NOT + BS/C_ART.
        # Snowflake-only (bk_fld); MSSQL keeps ST_TTL_FIX. Display/reference col only — the MIN-FIX(REV)
        # ST_FIX>=300 test (_stfix, above) intentionally stays on ST_TTL_FIX.
        st_fix_src = "ISNULL(STT.ST_INSTALLED_FIX,0)"
        # WK16 algo file: ST_FLR / REM_FIX = the floor row's ST_TTL_FIX (store total, repeated per
        # floor), NOT INSTALLED_FIX. Drives NM_SHARE + the floor-balance chain (ST_FLR_BAL /
        # ST_FLR_BALANCE / FINAL_ST_FLR_BAL) — allocation computes against this value.
        st_flr_fix_src = "ISNULL(SFF.ST_TTL_FIX,0)"
    else:
        stt_agg = ""
        stfix_grid_cols = ""
        st_fix_src = "ISNULL(STT.ST_TTL_FIX,0)"
        st_flr_fix_src = "ISNULL(SFF.INSTALLED_FIX,0)"   # MSSQL D-Weekly unchanged: floor installed

    # SSN source. Default: Store Calendar first, else product master (MSSQL parity). When
    # ssn_from_product=True (Snowflake D-Weekly), SSN comes PURELY from PRODUCT_MASTER by
    # MAJ_CAT (A.SSN) — the store calendar is ignored (its SSN there is unreliable, e.g.
    # the literal text "NULL"). The CAL join is dropped so STG_ST_CALENDAR isn't scanned.
    if ssn_from_product:
        ssn_expr = "A.SSN AS SSN"
        cal_join = ""
    else:
        ssn_expr = "COALESCE(CAL.SSN, A.SSN) AS SSN"
        cal_join = (f"""LEFT JOIN (
            SELECT ST_CD, MAX(SSN) AS SSN FROM STG_ST_CALENDAR WITH (NOLOCK)
            WHERE FY={FYS} AND FY_FY_WK={WK} GROUP BY ST_CD
        ) CAL ON CAL.ST_CD = A.ST_CD""")

    def per(fragments):
        return ", ".join(fragments)

    # ── #k: single-pass KPI aggregation, materialized once (keyed ST_CD×MAJ_CAT). ──
    # #g pulls only the KEPT cols (needed by the fix/model math); the DEFERRED pure-output
    # cols join back at the final INSERT so #c/#d/#e window-sorts stay narrow.
    k_inner, kept, deferred = _kpi_block(WK, WKCAL, FY, grain, MONTH_NO)
    kmk = f"SELECT * INTO #k FROM (\n{k_inner}\n) qk"
    kpi_cols = [f"K.{c}" for c in kept]
    kpi_join = " LEFT JOIN #k K ON K.ST_CD=A.ST_CD AND K.MAJ_CAT=A.MAJ_CAT"

    # Snowflake (bk_fld): carry the bookfold status + density breakdown into the grid so they
    # are stored/frozen in the snapshot and shown in the report. DENSITY (= A.DENSITY) already
    # equals FINAL_DENSITY on this path (see grid_source_sql), so DISPLAY_STK / STK_BASE_FIX
    # use FINAL DENSITY with no further change.
    bk_grid_cols = (
        "A.BK_FLD_STATUS, A.BOOK_FOLD_CAT, "
        "CAST(A.BOOK_FOLD_DENSITY AS decimal(18,4)) AS BOOK_FOLD_DENSITY, "
        "CAST(A.NRML_DENSITY AS decimal(18,4)) AS NRML_DENSITY, "
        "CAST(A.FINAL_DENSITY AS decimal(18,4)) AS FINAL_DENSITY,"
    ) if bk_fld else ""

    # Period axis: FY_WEEK + the week-wise floor master, or FY_MONTH + the month-wise one (whose
    # FLR is the MODE of that month's weeks). Everything downstream keys off the resolved FLR, so
    # only these three fragments differ.
    if month:
        period_col = f"CAST({MONTH} AS VARCHAR(10)) AS FY_MONTH"
        flr_tbl, flr_period = "MONTH_WISE_ST_FLOOR_MASTER", f"C.FY_MONTH={MONTH}"
    else:
        period_col = f"CAST({WK} AS INT) AS FY_WEEK"
        flr_tbl, flr_period = "WEEK_WISE_ST_FLOOR_MASTER", f"C.FY_WEEK={WK}"
    g = f"""
        SELECT
            A.ST_CD, A.ST_NM, ISNULL(C.FLR,'NA') AS FLR,
            A.SEG, A.DIV, A.SUB_DIV, A.MAJ_CAT,
            -- SSN: see ssn_expr above (calendar-first, or product-master-only for Snowflake)
            {ssn_expr},
            -- ST_FIX / ST_FLR_FIX now sourced from SPACE_PLAN_STORE_FLOOR (installed-fixture
            -- master): store total = ST_TTL_FIX (per ST_CD), floor = INSTALLED_FIX (per ST_CD+FL).
            -- Hard-replace: a store/floor absent from that master resolves to 0.
            -- ST_FIX: bk_fld (Snowflake) = SUM(INSTALLED_FIX)+SUM(BS)+SUM(C_ART) store total;
            -- MSSQL = MAX(ST_TTL_FIX). See st_fix_src above.
            -- ST_FLR_FIX ("ST_FLR / REM_FIX"): bk_fld = SFF.ST_TTL_FIX (WK16); MSSQL = SFF.INSTALLED_FIX.
            -- See st_flr_fix_src above. On the SF path this feeds NM_SHARE + the floor-balance chain.
            CAST({st_fix_src} AS decimal(18,4)) AS ST_FIX,
            -- area / DENSITY now come from the derived grid A (grid_source_sql):
            -- area from ST_MASTER.AREA; DENSITY = per-store ST_MAJCAT_DENSITY_MASTER (MSSQL) OR
            -- FINAL_DENSITY from PRODUCT_MASTER when bk_fld (Snowflake). APF is picked DIRECTLY
            -- from SPACE_PLAN_STORE_FLOOR at the floor level (per ST_CD+FL, same SFF join as
            -- ST_FLR_FIX) -- NOT a store-level MAX. Missing -> 0.
            CAST(A.ST_AREA_SQ_FT AS decimal(18,4)) AS ST_AREA_SQ_FT,
            {"" if month else f"CAST({st_flr_fix_src} AS decimal(18,4)) AS ST_FLR_FIX,"}
            CAST(A.DENSITY AS decimal(18,4)) AS DENSITY,
            CAST(ISNULL(SFF.APF,0) AS decimal(18,4)) AS APF,
            {bk_grid_cols}
            {"" if month else stfix_grid_cols}
            {nat_min_expr},
            {nat_max_expr},
            {nat_model_expr},
            {dim_grid_cols}
            {period_col}, CAST({FY} AS VARCHAR(20)) AS FY_YEAR,
            {", ".join(kpi_cols)}
        INTO #g
        FROM {grid_source_sql('A', with_bk=bk_fld)}
        LEFT JOIN {flr_tbl} C
            -- trim string keys (matches the SFF join below) so trailing-space / format drift
            -- in SEG/DIV/SUB_DIV/FY between PRODUCT_MASTER and WEEK_WISE cannot silently → FLR='NA'
            ON LTRIM(RTRIM(A.ST_CD))=LTRIM(RTRIM(C.ST_CD))
           AND LTRIM(RTRIM(A.SEG))=LTRIM(RTRIM(C.SEG))
           AND LTRIM(RTRIM(A.DIV))=LTRIM(RTRIM(C.DIV))
           AND LTRIM(RTRIM(A.SUB_DIV))=LTRIM(RTRIM(C.SUB_DIV))
           AND LTRIM(RTRIM(C.FY))={FYS} AND {flr_period}
        {cal_join}
        -- Store Floor Master (SPACE_PLAN_STORE_FLOOR): floor installed fixtures by ST_CD+FL,
        -- matched to the resolved FLR; store total fixtures collapsed to one row per ST_CD.
        LEFT JOIN SPACE_PLAN_STORE_FLOOR SFF WITH (NOLOCK)
               ON SFF.ST_CD = A.ST_CD
              AND LTRIM(RTRIM(SFF.FL)) = LTRIM(RTRIM(ISNULL(C.FLR,'NA')))
        LEFT JOIN (SELECT ST_CD, MAX(ST_TTL_FIX) AS ST_TTL_FIX{stt_agg}
                   FROM SPACE_PLAN_STORE_FLOOR WITH (NOLOCK) GROUP BY ST_CD) STT
               ON STT.ST_CD = A.ST_CD
        {wkn_join}
        {mm_join}
        {dim_join}
        {kpi_join}
        WHERE 1=1{STFILT}"""

    # ── #c: Steps 6-13, 15, 23-27 — each layer references the prior rounded col ──
    s1 = per([_cast(f"ISNULL({p}_AVG_STK_Q / NULLIF(DENSITY,0), 0)", f"{p}_STK_BASE_FIX") + f" AS {p}_STK_BASE_FIX" for p, _, _ in fams]
             + [_cast(f"ISNULL((ISNULL({p}_AVG_STK_V,0) / NULLIF(CASE WHEN ({p}_AVG_SALE_V-{p}_AVG_GM_V)>0 "
                      f"THEN ({p}_AVG_SALE_V-{p}_AVG_GM_V) ELSE 0 END,0)),0)", f"{p}_STR") + f" AS {p}_STR"
                for p, _, _ in fams]
             # REV LYSP projected forward by store / maj-cat growth (capped at 300%), and the 80% floor.
             + ["CAST(ISNULL(REV_LYSP_AVG_WK_SALE_Q * LEAST(3.0, 1 + ISNULL(ST_YTD_AVG_WK_GR_PCT,0) * 0.70),0) AS decimal(18,4)) AS REV_SALE_Q_BASE_ON_ST_GR",
                "CAST(ISNULL(REV_LYSP_AVG_WK_SALE_Q * LEAST(3.0, 1 + ISNULL(ST_MAJ_YTD_AVG_WK_GR_PCT,0) * 0.70),0) AS decimal(18,4)) AS REV_SALE_Q_BASE_ON_ST_MAJ_CAT",
                "CAST(GREATEST(ISNULL(REV_LYSP_AVG_WK_SALE_Q,0) * 0.80, 0) AS decimal(18,4)) AS MIN_LYSP_WK_AVG_SALE_Q"])
    s2 = per([_cast(f"{p}_STK_BASE_FIX * APF", f"{p}_AREA") + f" AS {p}_AREA" for p, _, _ in fams])
    s3 = per([_cast(f"{p}_AVG_GM_V / NULLIF({p}_AREA,0)", f"{p}_ST_MAJ_CAT_GP_PSF") + f" AS {p}_ST_MAJ_CAT_GP_PSF" for p, _, _ in fams]
             + [f"SUM({p}_AVG_GM_V) OVER (PARTITION BY ST_CD, {_FLR}) AS floorGM_{p}" for p, _, _ in fams]
             + [f"SUM({p}_AREA) OVER (PARTITION BY ST_CD, {_FLR}) AS floorAREA_{p}" for p, _, _ in fams]
             + [f"SUM(NAT_MODEL) OVER (PARTITION BY ST_CD, {_FLR}) AS TOTAL_NAT_MODEL"])
    flr = []
    for p, _, _ in fams:
        src = "LW" if p == "LY_SSN" else p   # LY_SSN floor GP PSF reuses LW (proc quirk)
        flr.append(_cast(f"floorGM_{src} / NULLIF(floorAREA_{src},0)", f"{p}_ST_FLR_GP_PSF") + f" AS {p}_ST_FLR_GP_PSF")
    s4 = per(flr + [f"(CAST(NAT_MODEL AS FLOAT)/NULLIF(TOTAL_NAT_MODEL,0))*ST_FLR_FIX AS NM_SHARE"])
    s5 = per([_cast(f"{p}_ST_MAJ_CAT_GP_PSF / NULLIF({p}_ST_FLR_GP_PSF,0)", f"{p}_ST_FLR_ACH_PCT") + f" AS {p}_ST_FLR_ACH_PCT" for p, _, _ in fams]
             + [_cast("ISNULL(NM_SHARE,0)", "INI_ST_MODEL_FIX") + " AS INI_ST_MODEL_FIX",
                _cast(_band_round_nm("NM_SHARE", nmin=_NMIN), "ST_MODEL_WITH_ROUNDOFF") + " AS ST_MODEL_WITH_ROUNDOFF"])
    s6 = per([_cast(f"{p}_STK_BASE_FIX * {p}_ST_FLR_ACH_PCT", f"{p}_F_ST_FIX") + f" AS {p}_F_ST_FIX" for p, _, _ in fams]
             + [_cast(f"CASE WHEN NAT_MODEL > 0 AND {_FLR} <> 'NA' THEN GREATEST({_NMIN}, LEAST({_NMAX}, ST_MODEL_WITH_ROUNDOFF)) ELSE 0 END",
                      "FINAL_ST_MODEL_FIX") + " AS FINAL_ST_MODEL_FIX"])
    # MIN_FIX weight now comes from WK_WISE_WEIGHTAGE_REF.[NAT MODEL] (per-week, keyed by WEEK+FY),
    # NOT the old static NAT_MODEL_MASTER REF_WGT_PCT. No fallback: a week with no WK_WISE_WEIGHTAGE_REF
    # row → NULL weight → LEAST(NULL)=NULL → GREATEST(NAT_MIN, NULL)=NAT_MIN (MIN_FIX floors to NAT_MIN).
    # Month grain uses the month-wise ref keyed FY_MONTH; the weight COLUMN names are identical
    # in both tables on purpose (see MONTH_WISE_WEIGHTAGE_REF's DDL comment), so only the table
    # name and the period predicate change here and in weight_join below.
    wgt_tbl = "MONTH_WISE_WEIGHTAGE_REF" if month else "WK_WISE_WEIGHTAGE_REF"
    wgt_period = f"[FY_MONTH]={MONTH}" if month else f"[WEEK]={WK}"
    s7 = _cast(f"ISNULL(CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN GREATEST({_NMIN}, "
               f"LEAST(FINAL_ST_MODEL_FIX * (SELECT MAX([NAT MODEL]) FROM {wgt_tbl} "
               f"WHERE {wgt_period} AND [FISCAL YEAR]={FYS}))) END, 0)",
               "MIN_FIX") + " AS MIN_FIX"
    # W/O CAP: REF_WGT_PCT → 1.0 (so LEAST(x*1)=x → GREATEST(_NMIN, FINAL_ST_MODEL_FIX)).
    s7_wo = _cast(f"ISNULL(CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN GREATEST({_NMIN}, FINAL_ST_MODEL_FIX) END, 0)",
                  "MIN_FIX_WO_CAP") + " AS MIN_FIX_WO_CAP"
    # SF-only (bk_fld) Dimapur re-allocation columns, computed after the s1-s7 chain because they
    # need a store×REV-DIV window over FINAL_NAT_MODEL (a #g column):
    #   NAT MODEL CONT% = FINAL_NAT_MODEL / SUM(FINAL_NAT_MODEL) over (ST_CD, REV-DIV)   [0 if none]
    #   INT FIX-1       = MIN( MAX-FIX(REV), MAX(NAT MODEL CONT% × ST-DIV FIX, 0) )        [no rounding]
    #
    # MONTH grain (D-MONTHLY) additionally computes the GM branch here — see the s8b/s8c layers:
    #   ST-SEG GND FIX = SUM(DISTINCT ST-DIV FIX) per store × SEG   (the store's gandola total)
    #   GM MODEL       = the maj-cat's CONT for the band that total falls in   [SEG='GM' only]
    #   INT FIX-1      = SEG<>'GM' ? the formula above : GM MODEL   (raw CONT, no cap/floor)
    if bk_fld:
        _revdiv = "CASE WHEN SEG='GM' THEN (CASE WHEN DIV='LS' THEN DIV ELSE SEG END) ELSE DIV END"
        # WK16 algo file: NAT MODEL CONT% = FINAL_NAT_MODEL ÷ SUM over (ST_CD, FLR, REV-DIV) —
        # FLR is part of the group (SUMIFS keyed E=ST_CD, L=FLR, O=REV-DIV, B=week).
        s8 = _cast(f"ISNULL(FINAL_NAT_MODEL / NULLIF(SUM(FINAL_NAT_MODEL) OVER (PARTITION BY ST_CD, {_FLR}, {_revdiv}),0), 0)",
                   "NAT_MODEL_CONT_PCT") + " AS NAT_MODEL_CONT_PCT"
        _int_fix_1_app = "LEAST(MAX_FIX_REV, GREATEST(NAT_MODEL_CONT_PCT * ST_DIV_FIX, 0))"
        if month:
            # ── D-MONTHLY: the store's GM gandola total, then the banded CONT, then INT FIX-1 ──
            # `tot` re-reads #g (already materialised) as a plain aggregate: SELECT DISTINCT collapses
            # BOTH the maj-cat repetition and equal values on different floors/divisions, which is
            # exactly SUM(DISTINCT ST-DIV FIX) per store × SEG. Done this way (not as a window)
            # because Snowflake allows neither DISTINCT inside a window aggregate nor a window
            # nested in another window's argument.
            # GM MODEL is gated on SEG='GM' and on a NON-ZERO total: a store with no gandola pot at
            # all gets 0 rather than falling into the smallest band (unlike the week-grain #g join).
            # INT_FIX_1 is CAST to decimal(18,10) here — it now carries a raw CONT (as low as
            # ~3.5e-05) on GM rows, which the shared scale-4 cast would round to zero. The monthly
            # tables declare INT_FIX_1 NUMBER(18,10) to match (auto_gandola_month_sf._tgt_col_type_m).
            s8b = (_cast("ISNULL(T.ST_SEG_GND_FIX,0)", "ST_SEG_GND_FIX") + " AS ST_SEG_GND_FIX")
            s8c = "CAST(ISNULL(G.CONT,0) AS decimal(18,10)) AS GM_MODEL"
            s9 = ("CAST(CASE WHEN UPPER(LTRIM(RTRIM(SEG))) <> 'GM' "
                  f"THEN {_int_fix_1_app} ELSE GM_MODEL END AS decimal(18,10)) AS INT_FIX_1")
            # ── REV ST FIX — rank-ordered GREEDY fill of the ST-DIV FIX pot ────────────────
            # Within each store × floor × REV-DIV group, walk the maj-cats in REV-DIV RANKING
            # order and hand each its GM MODEL *in full* while the pot lasts:
            #     remaining = ST-DIV FIX
            #     for each row in rank order:
            #         if GM MODEL <= remaining -> REV ST FIX = GM MODEL; remaining -= GM MODEL
            #         else                     -> REV ST FIX = 0        (SKIP, do not stop)
            # ALL-OR-NOTHING, and a non-fitting row does NOT end the walk: a later, smaller
            # maj-cat can still be served from what is left. Worked example from the client's
            # sheet (HA10 floor 0 GM, pot 8): rank1 X needs 5 -> 5 (3 left); rank2 XZ needs 4 ->
            # 0; rank2 XZA needs 5 -> 0; rank3 Y needs 4 -> 0; rank4 XZA1 needs 2 -> 2 (1 left).
            # Alloted 7, LEFT 1.
            #
            # WHY A RECURSIVE CTE. Every other distribution in this engine is pro-rata
            # (x / SUM(x) OVER (…) * pot — see ch1..ch4), which one window function computes.
            # This one cannot be: whether a row is served depends on which EARLIER rows were
            # actually served, not on the running total of all candidates. A plain cumulative
            # SUM would zero XZA1 above (cum 20 > 8) instead of giving it 2. So the walk is a
            # genuine recursion, seeded at RN=1 and stepping RN -> RN+1 carrying `REM`.
            #
            # SCOPED TO GM/LS. The pot is only ranked for the GM segment, and the scope also
            # bounds the recursion depth: GM/LS groups top out at 85 maj-cats, comfortably under
            # Snowflake's CTE_MAX_ITERATIONS. Left unscoped, KIDS groups reach 184 rows and would
            # blow the limit. Apparel rows simply get 0 (their GM MODEL is 0 anyway).
            #
            # `ord` GROUPs BY the full key rather than reading s9 row-for-row. That is deliberate
            # defence, not tidying: a duplicated floor-master row fans the grid out (the known
            # (ST_CD, SEG, DIV, SUB_DIV, month) duplicate), and without the collapse those copies
            # would each consume the pot AND the join back would multiply #c's row count.
            #
            # UNRANKED ROWS ARE IGNORED. REV_DIV_RANKING is VARCHAR (it holds 'NA'), so it is
            # TRY_TO_NUMBER'd and anything that does not yield a number is EXCLUDED from the walk
            # entirely — it never competes for the pot and lands on 0. That covers all three ways
            # a GM/LS row can be unranked: 'NA', a maj-cat absent from the ranking master, or one
            # present with a NULL rank. A rank-based hand-out has nowhere to place a row with no
            # rank, so it does not get served merely for being last in the list.
            #
            # REPEATED RANKS ALL COMPETE. Ranks are NOT unique within a group (GM averages 22
            # ranked rows over ~16 distinct ranks). Every row sharing a rank is walked before the
            # next rank is reached, and one that does not fit does not block its tied siblings —
            # each is tested against the pot in turn. MAJ_CAT orders rows *within* a rank so the
            # result is reproducible; without it the outcome could vary run to run.
            #
            # FLOORLESS ROWS ARE IGNORED. FLR 'NA' (or blank) means the section had no row in the
            # floor master, so there is no floor to stock and no pot to hand out — those rows are
            # left out of the walk entirely and land on 0, the same treatment FINAL_ST_MODEL_FIX,
            # ST_FLR_BAL and FINAL_ST_FLR_BAL already give them. Without the gate an 'NA' floor
            # carrying an ST-DIV FIX row of its own would quietly distribute a pot against a floor
            # that does not exist. Tested against the blank string too: #g maps a missing floor to
            # 'NA', but a floor master holding '' would otherwise slip through.
            #
            # The pot is never overrun: a row is served only when NEED <= REM, so the group's
            # total allotment is <= ST-DIV FIX by construction.
            _rd9 = ("CASE WHEN s9.SEG='GM' THEN (CASE WHEN s9.DIV='LS' THEN s9.DIV ELSE s9.SEG END) "
                    "ELSE s9.DIV END")
            _rev_st_fix_ctes = f"""              ord AS (SELECT ST_CD, {_FLR} AS FLRK, {_revdiv} AS RDK, MAJ_CAT,
                             MAX(ISNULL(GM_MODEL,0))             AS NEED,
                             MAX(ISNULL(ST_DIV_FIX,0))           AS POT,
                             MIN(TRY_TO_NUMBER(REV_DIV_RANKING)) AS RK
                      FROM s9
                      WHERE ({_revdiv}) IN ('GM','LS')
                        AND TRY_TO_NUMBER(REV_DIV_RANKING) IS NOT NULL
                        AND UPPER(LTRIM(RTRIM(ISNULL({_FLR},'NA')))) NOT IN ('NA','')
                      GROUP BY ST_CD, {_FLR}, {_revdiv}, MAJ_CAT),
              ordr AS (SELECT o.*, ROW_NUMBER() OVER (
                             PARTITION BY o.ST_CD, o.FLRK, o.RDK
                             ORDER BY o.RK, o.MAJ_CAT) AS RN
                       FROM ord o),
              alloc AS (SELECT ST_CD, FLRK, RDK, MAJ_CAT, RN,
                               CASE WHEN NEED > 0 AND NEED <= POT THEN NEED ELSE 0 END AS ALLOT,
                               POT - CASE WHEN NEED > 0 AND NEED <= POT THEN NEED ELSE 0 END AS REM
                        FROM ordr WHERE RN = 1
                        UNION ALL
                        SELECT o.ST_CD, o.FLRK, o.RDK, o.MAJ_CAT, o.RN,
                               CASE WHEN o.NEED > 0 AND o.NEED <= a.REM THEN o.NEED ELSE 0 END,
                               a.REM - CASE WHEN o.NEED > 0 AND o.NEED <= a.REM THEN o.NEED ELSE 0 END
                        FROM alloc a
                        JOIN ordr o ON o.ST_CD = a.ST_CD AND o.FLRK = a.FLRK
                                   AND o.RDK = a.RDK AND o.RN = a.RN + 1),
              s10 AS (SELECT s9.*, CAST(ISNULL(AL.ALLOT,0) AS decimal(18,4)) AS REV_ST_FIX
                      FROM s9 LEFT JOIN alloc AL
                        ON AL.ST_CD = s9.ST_CD AND AL.MAJ_CAT = s9.MAJ_CAT
                       AND AL.FLRK = s9.{_FLR} AND AL.RDK = ({_rd9}))"""
            # ── REV-FLR (revised floor) ────────────────────────────────────────────────────
            # In a store with 3+ distinct FLR values ('NA' counts as one), a maj-cat that is
            # clubbed under an apparel division (MAJ_CAT_CLUBBED_DIV_MASTER → LADIES/MENS/KIDS)
            # is planned on the floor where THAT division sits in THAT store. Everything else
            # keeps its own FLR: non-qualifying stores, maj-cats absent from the master (which is
            # GM-only, so every APP row falls through), and — deliberately — any case where the
            # clubbed division is split across 2+ floors, because then there is no single floor
            # to move to. A division sitting only on 'NA' is not a target either: pushing a row
            # from a real floor to 'NA' would strip its floor rather than revise it.
            #   flrq  = the store's distinct-FLR count       (Snowflake has no COUNT(DISTINCT) window)
            #   club  = (store, apparel REV-DIV) → its ONE real floor, else absent (HAVING COUNT=1)
            _clubdiv = "CASE WHEN SEG='GM' THEN (CASE WHEN DIV='LS' THEN DIV ELSE SEG END) ELSE DIV END"
            # _revdiv, r.-qualified for the rf2 projection (rf2 joins sdf, which has its own DIV-ish
            # columns, so every column reference in that layer is qualified).
            _rd_r = "CASE WHEN r.SEG='GM' THEN (CASE WHEN r.DIV='LS' THEN r.DIV ELSE r.SEG END) ELSE r.DIV END"
            rf = ("CAST(ISNULL(CASE WHEN Q.N_FLR >= 3 THEN CL.CLUB_FLR END, FLR) AS VARCHAR(200))"
                  " AS REV_FLR")
            # rf2 finishes what rf started: everything that needed REV_FLR to exist first.
            #   ST_FLR_FIX + the three ST_* fixture columns = SPACE_PLAN_STORE_FLOOR read for the
            #                     row's OWN floor (sff keyed on FLR). Missing floor row → 0.
            #   FINAL_NAT_MODEL / MIN_FIX_DIM = the #g expressions, gated on FLR='NA'.
            #   ST_DIV_FIX      = the uploaded pot for (store, REV-DIV, the row's own floor).
            #                     No match (that division has no pot on that floor) → 0, same
            #                     silent rule as the week-grain join.
            # These live here rather than in #g only because ST_DIV_FIX_MASTER and the sff
            # aggregate are cheaper to resolve once the grid is materialised; the keys are the
            # same ones #g uses at week grain.
            rf2 = ", ".join([
                _cast("ISNULL(SF.ST_FLR_FIX,0)", "ST_FLR_FIX") + " AS ST_FLR_FIX",
                _cast("ISNULL(SF.ST_INSTALLED_FIX,0)", "ST_INSTALLED_FIX") + " AS ST_INSTALLED_FIX",
                _cast("ISNULL(SF.ST_C_ART_FIX,0)", "ST_C_ART_FIX") + " AS ST_C_ART_FIX",
                _cast("ISNULL(SF.ST_B_SZ_FIX,0)", "ST_B_SZ_FIX") + " AS ST_B_SZ_FIX",
                _cast(_final_nat_rev, "FINAL_NAT_MODEL") + " AS FINAL_NAT_MODEL",
                _cast("ISNULL(SD.ST_DIV_FIX,0)", "ST_DIV_FIX") + " AS ST_DIV_FIX",
                _cast("ISNULL(RNC.REV_NAT_CONT,0)", "NATIONAL_REV_MODEL") + " AS NATIONAL_REV_MODEL",
                # ── REV-DIV RANKING ────────────────────────────────────────────────────────────
                # The maj-cat's merchandising rank within its REV-DIV, from the uploaded
                # MAJ_CAT_DIV_WISE_GM_RANKING_MASTER. The master covers the GM SEGMENT ONLY, so:
                #     REV-DIV 'GM' or 'LS' -> the rank, as text
                #     anything else (MENS / LADIES / KIDS) -> 'NA', i.e. not applicable
                # The REV-DIV test is _revdiv verbatim (r.-qualified), so this column can never
                # disagree with the REV-DIV the rest of the pipeline groups on.
                #
                # 'NA' also covers the two ways a GM/LS row can have no number: the maj-cat is
                # absent from the master, or it is present with a NULL rank (the master's three
                # SSNL rows). Both mean "no rank", and folding them into one label keeps the
                # column readable — 0 could not be used for either, because 0 is a REAL rank here
                # (13 maj-cats carry it) and would sort them to the top of their division.
                # For the same reason the column is VARCHAR: it holds a rank OR the word 'NA'.
                #
                # Joined by MAJ_CAT alone, not (REV_DIV, MAJ_CAT): MAJ_CAT is unique across the
                # master, and the GM/LS gate above already comes from the PLAN row's own REV-DIV,
                # so a master row filed under the other division cannot leak a rank onto this row.
                # MAX + trimmed GROUP BY mirrors the rnc join — a double-uploaded master cannot
                # fan out the grid.
                ("CAST(CASE WHEN (" + _rd_r + ") IN ('GM','LS') "
                 "THEN ISNULL(CAST(RK.DIV_WISE_RANKING AS VARCHAR(20)), 'NA') "
                 "ELSE 'NA' END AS VARCHAR(200)) AS REV_DIV_RANKING")])
            c = f"""
        ;WITH RECURSIVE flrq AS (SELECT ST_CD, COUNT(DISTINCT FLR) AS N_FLR FROM #g GROUP BY ST_CD),
              club AS (SELECT ST_CD, RD, MAX(FLR) AS CLUB_FLR
                       FROM (SELECT DISTINCT ST_CD, {_clubdiv} AS RD, FLR FROM #g
                             WHERE {_clubdiv} IN ('LADIES','MENS','KIDS')) dv
                       GROUP BY ST_CD, RD
                       HAVING COUNT(*) = 1 AND MAX(FLR) <> 'NA'),
              sff AS (SELECT ST_CD, LTRIM(RTRIM(FL)) AS FL, MAX(ST_TTL_FIX) AS ST_FLR_FIX,
                             MAX(INSTALLED_FIX) AS ST_INSTALLED_FIX, MAX(C_ART) AS ST_C_ART_FIX,
                             MAX(BS) AS ST_B_SZ_FIX
                      FROM SPACE_PLAN_STORE_FLOOR WITH (NOLOCK) GROUP BY 1, 2),
              rnc AS (SELECT LTRIM(RTRIM(MAJ_CAT)) AS MAJ_CAT, MAX(REV_NAT_CONT) AS REV_NAT_CONT
                      FROM MAJ_CAT_REV_NAT_CONT_MASTER WITH (NOLOCK) GROUP BY 1),
              rnk AS (SELECT LTRIM(RTRIM(MAJ_CAT)) AS MAJ_CAT, MAX(DIV_WISE_RANKING) AS DIV_WISE_RANKING
                      FROM MAJ_CAT_DIV_WISE_GM_RANKING_MASTER WITH (NOLOCK) GROUP BY 1),
              sdf AS (SELECT ST_CD, LTRIM(RTRIM(REV_DIV)) AS REV_DIV,
                             LTRIM(RTRIM(ISNULL(FLR,'NA'))) AS FLR, MAX(ST_DIV_FIX) AS ST_DIV_FIX
                      FROM ST_DIV_FIX_MASTER WITH (NOLOCK) GROUP BY 1, 2, 3),
              rf AS (SELECT g.*, {rf} FROM #g g
                     LEFT JOIN flrq Q ON Q.ST_CD = g.ST_CD
                     LEFT JOIN MAJ_CAT_CLUBBED_DIV_MASTER CDM WITH (NOLOCK)
                            ON LTRIM(RTRIM(CDM.MAJ_CAT)) = LTRIM(RTRIM(g.MAJ_CAT))
                     LEFT JOIN club CL ON CL.ST_CD = g.ST_CD
                            AND UPPER(LTRIM(RTRIM(CL.RD))) = UPPER(LTRIM(RTRIM(CDM.CLUBBED_DIV)))),
              rf2 AS (SELECT r.*, {rf2} FROM rf r
                      LEFT JOIN sff SF ON SF.ST_CD = r.ST_CD AND SF.FL = LTRIM(RTRIM(r.FLR))
                      LEFT JOIN sdf SD ON SD.ST_CD = r.ST_CD
                             AND SD.REV_DIV = LTRIM(RTRIM(CASE WHEN r.SEG='GM'
                                   THEN (CASE WHEN r.DIV='LS' THEN r.DIV ELSE r.SEG END) ELSE r.DIV END))
                             AND SD.FLR = LTRIM(RTRIM(r.FLR))
                      LEFT JOIN rnc RNC ON RNC.MAJ_CAT = LTRIM(RTRIM(r.MAJ_CAT))
                      LEFT JOIN rnk RK  ON RK.MAJ_CAT  = LTRIM(RTRIM(r.MAJ_CAT))),
              rf3 AS (SELECT *, {_cast(_min_fix_dim_rev, 'MIN_FIX_DIM')} AS MIN_FIX_DIM FROM rf2),
              s1 AS (SELECT *, {s1} FROM rf3),
              s2 AS (SELECT *, {s2} FROM s1),
              s3 AS (SELECT *, {s3} FROM s2),
              s4 AS (SELECT *, {s4} FROM s3),
              s5 AS (SELECT *, {s5} FROM s4),
              s6 AS (SELECT *, {s6} FROM s5),
              s7 AS (SELECT *, {s7}, {s7_wo} FROM s6),
              s8 AS (SELECT *, {s8} FROM s7),
              tot AS (SELECT ST_CD, SEG, SUM(ST_DIV_FIX) AS ST_SEG_GND_FIX
                      FROM (SELECT DISTINCT ST_CD, SEG, ST_DIV_FIX FROM rf2) d
                      GROUP BY ST_CD, SEG),
              s8b AS (SELECT s8.*, {s8b} FROM s8
                      LEFT JOIN tot T ON T.ST_CD = s8.ST_CD AND T.SEG = s8.SEG),
              s8c AS (SELECT s8b.*, {s8c} FROM s8b
                      LEFT JOIN ({_gm_model_bands()}) G
                        ON G.MAJ_CAT = s8b.MAJ_CAT
                       AND UPPER(LTRIM(RTRIM(s8b.SEG))) = 'GM'
                       AND s8b.ST_SEG_GND_FIX > G.RNG_LO
                       AND s8b.ST_SEG_GND_FIX <= G.RNG_HI
                       AND s8b.ST_SEG_GND_FIX > 0),
              s9 AS (SELECT *, {s9} FROM s8c),
{_rev_st_fix_ctes}
        SELECT * INTO #c FROM s10"""
        else:
            s9 = _cast(_int_fix_1_app, "INT_FIX_1") + " AS INT_FIX_1"
            c = f"""
        ;WITH s1 AS (SELECT *, {s1} FROM #g),
              s2 AS (SELECT *, {s2} FROM s1),
              s3 AS (SELECT *, {s3} FROM s2),
              s4 AS (SELECT *, {s4} FROM s3),
              s5 AS (SELECT *, {s5} FROM s4),
              s6 AS (SELECT *, {s6} FROM s5),
              s7 AS (SELECT *, {s7}, {s7_wo} FROM s6),
              s8 AS (SELECT *, {s8} FROM s7),
              s9 AS (SELECT *, {s9} FROM s8)
        SELECT * INTO #c FROM s9"""
    else:
        c = f"""
        ;WITH s1 AS (SELECT *, {s1} FROM #g),
              s2 AS (SELECT *, {s2} FROM s1),
              s3 AS (SELECT *, {s3} FROM s2),
              s4 AS (SELECT *, {s4} FROM s3),
              s5 AS (SELECT *, {s5} FROM s4),
              s6 AS (SELECT *, {s6} FROM s5),
              s7 AS (SELECT *, {s7}, {s7_wo} FROM s6)
        SELECT * INTO #c FROM s7"""

    ref_on = ("R.ST_CD = CASE WHEN SM.STATUS IN ('NEW','UPC') THEN SM.REF_ST_CD ELSE T.ST_CD END "
              "AND R.MAJ_CAT = T.MAJ_CAT")
    weight_join = (f"LEFT JOIN {wgt_tbl} W WITH (NOLOCK) "
                   f"ON T.{'FY_MONTH = W.[FY_MONTH]' if month else 'FY_WEEK = W.[WEEK]'} "
                   "AND CONCAT(LEFT(T.FY_YEAR,4),'-',RIGHT(T.FY_YEAR,2)) = W.[FISCAL YEAR]")
    # ── the reference selector — MAX_FIX and the REF_REMARKS winner ──────────────────────────
    # MONTH grain adds a 7th candidate, the LAST 6 MONTH AVERAGE family (L6M). Each fragment below
    # is EMPTY at week grain, so the generated MSSQL D-Weekly text is character-for-character what
    # it was. L6M is appended LAST in every list on purpose:
    #   * GREATEST is order-independent, so MAX_FIX is unaffected by the position; but
    #   * the CASE GREATEST(...) WHEN ladder takes the FIRST branch that equals the max, so a tie
    #     between L6M and an older reference still resolves to the OLDER one. The new reference can
    #     only win where it is strictly the largest.
    _l6m_g  = (",\n            ISNULL(R.L6M_F_ST_FIX,0)       * ISNULL(W." + _L6M_WGT + ",0)") if month else ""
    _l6m_k  = (",\n                    ISNULL(ISNULL(R.L6M_F_ST_FIX,0)       * ISNULL(W." + _L6M_WGT + ",0),0)") if month else ""
    _l6m_w  = ("\n                WHEN ISNULL(ISNULL(R.L6M_F_ST_FIX,0)       * ISNULL(W." + _L6M_WGT + ",0),0) THEN " + _L6M_REF) if month else ""
    # W/O CAP L6M term — the one weighted candidate in an otherwise unweighted GREATEST
    # (see _L6M_WO_CAP_WGT). The expression MUST be byte-identical in all three fragments:
    # the ladder is `CASE GREATEST(...) WHEN <expr> THEN ...`, so a WHEN that differs from its
    # GREATEST term by even the factor would never match and 'LAST 6 MONTH REF' could not win.
    _l6m_wo = "ISNULL(R.L6M_F_ST_FIX,0) * " + _L6M_WO_CAP_WGT
    _l6m_gw = (",\n            " + _l6m_wo) if month else ""
    _l6m_kw = (",\n                    " + _l6m_wo) if month else ""
    _l6m_ww = ("\n                WHEN " + _l6m_wo + "       THEN " + _L6M_REF) if month else ""
    greatest6 = f"""GREATEST(
            ISNULL(R.LW_F_ST_FIX,0)        * ISNULL(W.LW,0),
            ISNULL(R.LW4_F_ST_FIX,0)       * ISNULL(W.[L-4WK AVG],0),
            ISNULL(R.STW_F_ST_FIX,0)       * ISNULL(W.[SSN-TL-WK AVG],0),
            ISNULL(R.LY_SSN_F_ST_FIX,0)    * ISNULL(W.[LYSP-SSN-WK-AVG],0),
            ISNULL(R.FINAL_ST_MODEL_FIX,0) * ISNULL(W.[NAT MODEL],0),
            ISNULL(R.LYSP_WK_F_ST_FIX,0)     * ISNULL(W.[LYSP WK],0){_l6m_g})"""
    ref_remarks = f"""CASE WHEN T.ST_MODEL_WITH_ROUNDOFF > 0 THEN
            CASE GREATEST(
                    ISNULL(ISNULL(R.LW_F_ST_FIX,0)        * ISNULL(W.LW,0),0),
                    ISNULL(ISNULL(R.LW4_F_ST_FIX,0)       * ISNULL(W.[L-4WK AVG],0),0),
                    ISNULL(ISNULL(R.STW_F_ST_FIX,0)       * ISNULL(W.[SSN-TL-WK AVG],0),0),
                    ISNULL(ISNULL(R.LY_SSN_F_ST_FIX,0)    * ISNULL(W.[LYSP-SSN-WK-AVG],0),0),
                    ISNULL(ISNULL(R.FINAL_ST_MODEL_FIX,0) * ISNULL(W.[NAT MODEL],0),0),
                    ISNULL(ISNULL(R.LYSP_WK_F_ST_FIX,0)     * ISNULL(W.[LYSP WK],0),0){_l6m_k})
                WHEN ISNULL(ISNULL(R.LW_F_ST_FIX,0)        * ISNULL(W.LW,0),0)         THEN 'LAST WEEK REF'
                WHEN ISNULL(ISNULL(R.LW4_F_ST_FIX,0)       * ISNULL(W.[L-4WK AVG],0),0)      THEN 'LAST 4 WEEK REF'
                WHEN ISNULL(ISNULL(R.STW_F_ST_FIX,0)       * ISNULL(W.[SSN-TL-WK AVG],0),0)  THEN 'SSN TILL WEEK REF'
                WHEN ISNULL(ISNULL(R.LY_SSN_F_ST_FIX,0)    * ISNULL(W.[LYSP-SSN-WK-AVG],0),0) THEN 'LASTYEAR SSN REF'
                WHEN ISNULL(ISNULL(R.FINAL_ST_MODEL_FIX,0) * ISNULL(W.[NAT MODEL],0),0) THEN 'ST MODEL REF'
                WHEN ISNULL(ISNULL(R.LYSP_WK_F_ST_FIX,0)     * ISNULL(W.[LYSP WK],0),0)    THEN 'LYSP WK REF'{_l6m_w}
                ELSE '' END
            ELSE '' END"""
    # W/O CAP: same GREATEST / winner logic but with weightage = 100% (drop the * W.* factors).
    # SOLE exception: the month-only L6M term carries a flat 0.80 (_L6M_WO_CAP_WGT) — it is the one
    # family the client wants discounted even here. No W.* join is added; the factor is a literal.
    greatest6_wo = f"""GREATEST(
            ISNULL(R.LW_F_ST_FIX,0),
            ISNULL(R.LW4_F_ST_FIX,0),
            ISNULL(R.STW_F_ST_FIX,0),
            ISNULL(R.LY_SSN_F_ST_FIX,0),
            ISNULL(R.FINAL_ST_MODEL_FIX,0),
            ISNULL(R.LYSP_WK_F_ST_FIX,0){_l6m_gw})"""
    ref_remarks_wo = f"""CASE WHEN T.ST_MODEL_WITH_ROUNDOFF > 0 THEN
            CASE GREATEST(
                    ISNULL(R.LW_F_ST_FIX,0),
                    ISNULL(R.LW4_F_ST_FIX,0),
                    ISNULL(R.STW_F_ST_FIX,0),
                    ISNULL(R.LY_SSN_F_ST_FIX,0),
                    ISNULL(R.FINAL_ST_MODEL_FIX,0),
                    ISNULL(R.LYSP_WK_F_ST_FIX,0){_l6m_kw})
                WHEN ISNULL(R.LW_F_ST_FIX,0)        THEN 'LAST WEEK REF'
                WHEN ISNULL(R.LW4_F_ST_FIX,0)       THEN 'LAST 4 WEEK REF'
                WHEN ISNULL(R.STW_F_ST_FIX,0)       THEN 'SSN TILL WEEK REF'
                WHEN ISNULL(R.LY_SSN_F_ST_FIX,0)    THEN 'LASTYEAR SSN REF'
                WHEN ISNULL(R.FINAL_ST_MODEL_FIX,0) THEN 'ST MODEL REF'
                WHEN ISNULL(R.LYSP_WK_F_ST_FIX,0)   THEN 'LYSP WK REF'{_l6m_ww}
                ELSE '' END
            ELSE '' END"""
    # Store status (OLD / NEW / UPC) carried into the chain purely so the #e a2 layer can branch on
    # it — REV_NAT_FIX_ROUNDOFF takes FINAL_ST_MODEL_FIX on UPC rows. SM is already joined here for
    # MAX_FIX / REF_REMARKS, so this costs no extra join, and ch1..a8 are all SELECT * so it reaches
    # a2 untouched. Aliased ST_STATUS, not STATUS: it is NOT in _target_cols, so the final
    # projection drops it and no target-table DDL changes. A store missing from ST_MASTER gets NULL,
    # which falls through to the non-UPC branch. MONTH grain only — week grain has no consumer and
    # its SQL stays byte-identical.
    _st_status_col = ",\n            SM.STATUS AS ST_STATUS" if month else ""
    d = f"""
        SELECT T.*,
            CASE WHEN SM.ST_CD IS NULL THEN 0 ELSE {_cast(greatest6, "MAX_FIX")} END AS MAX_FIX,
            CASE WHEN SM.ST_CD IS NULL THEN NULL ELSE {ref_remarks} END AS REF_REMARKS,
            CASE WHEN SM.ST_CD IS NULL THEN 0 ELSE {_cast(greatest6_wo, "MAX_FIX_WO_CAP")} END AS MAX_FIX_WO_CAP,
            CASE WHEN SM.ST_CD IS NULL THEN NULL ELSE {ref_remarks_wo} END AS REF_REMARKS_WO_CAP{_st_status_col}
        INTO #d
        FROM #c T
        {weight_join}
        LEFT JOIN ST_MASTER SM WITH (NOLOCK) ON T.ST_CD = SM.ST_CD
        LEFT JOIN #c R ON {ref_on}"""

    stflrbal = _cast(f"CASE WHEN {_FLR}='NA' THEN 0 ELSE ISNULL(ST_FLR_FIX,0) - ISNULL(SUM(MIN_FIX) OVER (PARTITION BY ST_CD, {_FLR}),0) END", "ST_FLR_BAL")
    balfix = _cast("ISNULL(CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN CASE WHEN (MAX_FIX-MIN_FIX) < 0 THEN 0 ELSE (MAX_FIX-MIN_FIX) END END,0)", "BAL_FIX")
    rmn = _cast(f"ISNULL((BAL_FIX / NULLIF(SUM(BAL_FIX) OVER (PARTITION BY ST_CD, {_FLR}),0)) * GREATEST(ST_FLR_BAL,0), 0)", "ST_RMN_BAL_FIX")
    inifin = _cast(f"CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN LEAST(MIN_FIX + ST_RMN_BAL_FIX, {_NMAX}) ELSE 0 END", "INI_FINAL_FIX")
    revmax = _cast(f"CASE WHEN SEG='GM' THEN {_NMAX} WHEN ST_AREA_SQ_FT > 13500 THEN {_NMAX}*1.35 ELSE {_NMAX} END", "REV_MAX")
    # Snowflake (bk_fld): FINAL_FIX_ROUNDOFF band-rounds INT_ST_FIX_3 (the ST-DIV-FIX/MAX-FIX
    # reference chain's capped final) instead of INI_FINAL_FIX. MSSQL keeps INI_FINAL_FIX.
    # NOTE: INT_ST_FIX_3 is NOT gated on FINAL_ST_MODEL_FIX>0 the way INI_FINAL_FIX was, so
    # rows with no store-model but nonzero MAX_FIX/ST-DIV capacity can now receive a fixture.
    _froff_src = "INT_ST_FIX_3" if bk_fld else "INI_FINAL_FIX"
    froff = _cast(_band_round_final(_froff_src, nmin=_NMIN), "FINAL_FIX_ROUNDOFF")
    disp = _cast("FINAL_FIX_ROUNDOFF * DENSITY", "DISPLAY_STK")
    fsfb = _cast(f"CASE WHEN {_FLR}='NA' THEN ISNULL(ST_FLR_FIX,0) - ISNULL(SUM(FINAL_FIX_ROUNDOFF) OVER (PARTITION BY ST_CD, {_FLR}),0) END", "FINAL_ST_FLR_BAL")
    # ── W/O CAP balance chain — mirrors the capped one on MAX_FIX_WO_CAP / MIN_FIX_WO_CAP,
    #    with NO max ceiling in INI_FINAL_FIX_WO_CAP (fully uncapped). ──
    stflrbal_wo = _cast(f"CASE WHEN {_FLR}='NA' THEN 0 ELSE ISNULL(ST_FLR_FIX,0) - ISNULL(SUM(MIN_FIX_WO_CAP) OVER (PARTITION BY ST_CD, {_FLR}),0) END", "ST_FLR_BAL_WO_CAP")
    balfix_wo = _cast("ISNULL(CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN CASE WHEN (MAX_FIX_WO_CAP-MIN_FIX_WO_CAP) < 0 THEN 0 ELSE (MAX_FIX_WO_CAP-MIN_FIX_WO_CAP) END END,0)", "BAL_FIX_WO_CAP")
    rmn_wo = _cast(f"ISNULL((BAL_FIX_WO_CAP / NULLIF(SUM(BAL_FIX_WO_CAP) OVER (PARTITION BY ST_CD, {_FLR}),0)) * GREATEST(ST_FLR_BAL_WO_CAP,0), 0)", "ST_RMN_BAL_FIX_WO_CAP")
    inifin_wo = _cast("CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN (MIN_FIX_WO_CAP + ST_RMN_BAL_FIX_WO_CAP) ELSE 0 END", "INI_FINAL_FIX_WO_CAP")
    froff_wo = _cast(_band_round_final("INI_FINAL_FIX_WO_CAP", nmin=_NMIN), "FINAL_FIX_ROUNDOFF_WO_CAP")
    disp_wo = _cast("FINAL_FIX_ROUNDOFF_WO_CAP * DENSITY", "DISPLAY_STK_WO_CAP")
    # auto-contribution = (family) revised fix ÷ store-division total of that revised fix
    fam_contrib = ", ".join(
        _cast(f"ISNULL({p}_F_ST_FIX / NULLIF(SUM({p}_F_ST_FIX) OVER (PARTITION BY ST_CD, DIV),0),0)",
              f"{p}_AUTO_CONTRIBUTION_FIX") + f" AS {p}_AUTO_CONTRIBUTION_FIX"
        for p, _t, _w in fams)
    # REFERENCE_REVISED_FIX / MIN_STR read the WINNING family's own column, so each has to learn
    # the new REF_REMARKS value too — otherwise a row that picks 'LAST 6 MONTH REF' would fall
    # through to the ELSE and report REFERENCE_REVISED_FIX = 0 / MIN_STR = 45.
    _l6m_rev = (f"\n                      WHEN REF_REMARKS={_L6M_REF}  THEN L6M_F_ST_FIX") if month else ""
    _l6m_str = (f"\n                       WHEN R.REF_REMARKS={_L6M_REF}  THEN R.L6M_STR") if month else ""
    _l6m_str_wo = (f"\n                          WHEN R.REF_REMARKS_WO_CAP={_L6M_REF}  THEN R.L6M_STR") if month else ""
    ref_rev = f"""CASE WHEN REF_REMARKS='LAST WEEK REF'     THEN LW_F_ST_FIX
                      WHEN REF_REMARKS='LAST 4 WEEK REF'   THEN LW4_F_ST_FIX
                      WHEN REF_REMARKS='SSN TILL WEEK REF' THEN STW_F_ST_FIX
                      WHEN REF_REMARKS='LASTYEAR SSN REF'  THEN LY_SSN_F_ST_FIX
                      WHEN REF_REMARKS='LYSP WK REF'       THEN LYSP_WK_F_ST_FIX
                      WHEN REF_REMARKS='ST MODEL REF'      THEN FINAL_ST_MODEL_FIX{_l6m_rev}
                      ELSE 0 END"""
    ref_contrib = _cast("ISNULL(REFERENCE_REVISED_FIX / NULLIF(SUM(REFERENCE_REVISED_FIX) OVER (PARTITION BY ST_CD, DIV),0),0)",
                        "REFERENCE_AUTO_CONTRIBUTION_FIX")
    # ── SF-only (bk_fld) REFERENCE allocation chains (WK16 algo file), folded into #e as CTE
    # layers ch1..ch4 BEFORE the balance chain so FINAL_FIX_ROUNDOFF can band-round INT_ST_FIX_3.
    # Two parallel chains distributing store×floor capacity across REV-DIV, plus ST-FLR BALANCE.
    # Window over (ST_CD, FLR, REV-DIV); read only #d columns.
    if bk_fld:
        _rd   = "CASE WHEN SEG='GM' THEN (CASE WHEN DIV='LS' THEN DIV ELSE SEG END) ELSE DIV END"
        _pfld = f"PARTITION BY ST_CD, {_FLR}, {_rd}"  # store × floor × REV-DIV (SUMIFS E,L,O)
        _pfl  = f"PARTITION BY ST_CD, {_FLR}"         # store × floor       (SUMIFS E,L)
        # REV NAT FIX (D-MONTHLY only) — the fixture figure the national/GM curves imply:
        #     SEG='GM'  -> INT FIX-3 (chain A's final, which for GM equals its GM MODEL count)
        #     otherwise -> NATIONAL REV MODEL x ST-DIV FIX
        # Computed HERE in #e, not in the #c rf3 layer where it started, because INT_FIX_3 is only
        # created in ch4. The GM branch exists because NATIONAL REV MODEL's denominator is the whole
        # GM SEGMENT (GM + LS together) while ST-DIV FIX is a single REV-DIV's pot, so share x pot
        # could only ever fill a GM pot to ~0.33 and an LS pot to ~0.67. Apparel is unaffected:
        # there the contribution group IS the REV-DIV, so share x pot fills the pot to 1.0.
        # A GM row therefore TAKES ITS INT FIX-3 AS-IS — no scaling to the division pot.
        # Deliberate, and reverted from a pro-rata variant on 2026-08-04: scaling by
        # pot / SUM(INT FIX-3) over (ST_CD, REV-FLR, REV-DIV) made every GM/LS bucket total exactly
        # its ST-DIV FIX, but because the factor was uncapped it INFLATED rows whenever bucket
        # demand fell short of the pot (e.g. HA10/AUG floor 1: pot 105 vs demand 53.875 -> 1.949x,
        # so a GM MODEL of 10 was emitted as 19.4896; up to 7.3x for GM and 26x for LS). Reading
        # REV NAT FIX as "the fixtures the national/GM curve justifies" makes that wrong, so the
        # raw curve value stands and the bucket total is free to sit under or over ST-DIV FIX.
        # Consequence to expect: INT FIX-3 is banded on ST-SEG GND FIX (the STORE's whole GM
        # gandola total, e.g. 189) whereas ST-DIV FIX is one floor x REV-DIV pot, so a GM bucket
        # sum can exceed its pot (measured: GM 0.80x of pot on average but up to 6.4x, LS 1.40x up
        # to 7.7x). That over/under is now surfaced rather than normalised away.
        _rev_nat_fix = (", " + _cast(
            "CASE WHEN UPPER(LTRIM(RTRIM(SEG)))='GM' "
            "THEN INT_FIX_3 "
            "ELSE NATIONAL_REV_MODEL * ST_DIV_FIX END", "REV_NAT_FIX")
                        + " AS REV_NAT_FIX") if month else ""
        # REV NAT FIX ROUNDOFF (D-MONTHLY only), two branches on the store's STATUS:
        #
        #   STATUS = 'UPC' (upcoming store) -> FINAL_ST_MODEL_FIX, taken AS-IS.
        #     An upcoming store has no trading history for the national/GM curve to speak about, so
        #     the client's rule is to fall back on the store model. NOT re-rounded: FINAL_ST_MODEL_FIX
        #     is ALREADY a banded value clamped into the min/max band (it wraps
        #     ST_MODEL_WITH_ROUNDOFF = _band_round_nm(NM_SHARE), see s5/s6), so pushing it through
        #     the ladder a second time would be a double-round. At month grain that clamp is on
        #     MIN_FIX_REV / MAX_FIX_REV (_NMIN/_NMAX), so this branch lands inside the SAME revised
        #     band as the other one — no reconciliation gap between the two.
        #
        #   otherwise -> REV NAT FIX through the SAME banded rounding ladder as
        #     ST_MODEL_WITH_ROUNDOFF — _band_round_nm at its default mid=3, i.e.
        #       < 0.25 -> multiple of REV MIN-FIX 1 | <= 0.5 -> 0.25 | <= 3 -> 0.5
        #       | <= 10 -> 1 | else FLOOR
        #     so the curve's fixture figure reads as a count a floor can actually hold instead of a
        #     raw fraction (0.42 -> 0.5, 2.7 -> 2.5, 11.6 -> 11).
        #
        # ST_STATUS is the #d passthrough of ST_MASTER.STATUS. Normalised with UPPER/TRIM to match
        # the SEG test on the line above and to survive padded values loaded from the client's
        # sheets — note the older SM.STATUS IN ('NEW','UPC') tests in this file (ref_on, newupc_ref)
        # are still bare comparisons and would disagree on a padded value.
        #
        # Emitted in the a2 layer because REV_NAT_FIX is created in a1 and a SELECT cannot reference
        # an alias from its own projection — the same reason MODEL STK QTY, which reads THIS column,
        # now sits one layer further down in a3. FINAL_ST_MODEL_FIX comes
        # from #c (s6), so it is available here. Kept at the default scale 4 (not
        # ST_MODEL_WITH_ROUNDOFF's scale 2), because the ladder's smallest steps — 0.125 and
        # REV MIN-FIX 1 multiples — need the third decimal that scale 2 would round away; the raw
        # REV NAT FIX beside it is scale 4 too.
        _rev_nat_fix_roff = (", " + _cast(
            "CASE WHEN UPPER(LTRIM(RTRIM(ST_STATUS)))='UPC' THEN FINAL_ST_MODEL_FIX "
            f"ELSE {_band_round_nm('REV_NAT_FIX', nmin=_NMIN)} END", "REV_NAT_FIX_ROUNDOFF")
                             + " AS REV_NAT_FIX_ROUNDOFF") if month else ""
        # MODEL STK QTY (D-MONTHLY only) = REV NAT FIX ROUNDOFF x FINAL DENSITY — the stock quantity
        # the model fixture count implies, i.e. the exact counterpart of
        #     DISPLAY_STK = FINAL_FIX_ROUNDOFF x DENSITY
        # with the model's fixture figure substituted for the allocated one. Both sides now multiply
        # a BANDED-ROUNDED fixture count, so the pair is comparable step-for-step.
        #
        # Reads the ROUNDED fix, changed from the raw REV_NAT_FIX on 2026-08-11 (client request).
        # Consequences to expect:
        #   * a row whose raw REV NAT FIX rounds UP (0.42 -> 0.5) now reports MORE stock, one that
        #     rounds DOWN (11.6 -> 11) reports less; the column no longer moves continuously with
        #     NATIONAL REV MODEL / GM MODEL.
        #   * on a 'UPC' store the roundoff branch is FINAL_ST_MODEL_FIX, so MODEL STK QTY there is
        #     now the STORE MODEL's stock, not the national curve's.
        #   * MODEL STK QTY / DENSITY now ties back exactly to the REV NAT FIX ROUNDOFF column
        #     shown beside it — which is what it did NOT do before.
        #
        # DENSITY is used rather than the FINAL_DENSITY column because on the bk_fld (Snowflake)
        # path A.DENSITY already IS FINAL_DENSITY (see grid_source_sql / the #g DENSITY comment) —
        # so the two are the same number, and reusing DENSITY keeps MODEL STK QTY and DISPLAY_STK on
        # one density source.
        # Emitted in the a3 layer (was a2): REV_NAT_FIX_ROUNDOFF is created in a2 and a SELECT
        # cannot reference an alias defined in its own projection. a3 is where _stflrbalance_m
        # already reads that column. Position in the stored table is unaffected — column order
        # comes from _target_cols, not from the projection order.
        _model_stk_qty = (", " + _cast("REV_NAT_FIX_ROUNDOFF * DENSITY", "MODEL_STK_QTY")
                          + " AS MODEL_STK_QTY") if month else ""
        _capA = "CASE WHEN SEG='GM' THEN GREATEST(MAX_FIX_REV,0) ELSE MAX_FIX_REV END"
        # Chain A's final at MONTH grain — the client's spec is a straight IF, NOT a cap folded
        # into the LEAST:
        #     IF(SEG='GM', MAX(INT FIX-1, 0), MIN(REV MAX-FIX 1, MIN FIX + INT FIX-2))
        # So a GM row simply TAKES its own INT FIX-1 (its GM MODEL contribution) — the
        # MIN FIX + INT FIX-2 top-up does not apply to it at all, and is not allowed to floor it
        # either. Only the non-GM branch keeps the LEAST against the revised national max.
        # Chain B (INT ST-FIX-3, which feeds FINAL_FIX_ROUNDOFF) deliberately keeps the original
        # _capA — only INT FIX-3 was re-specified. D-Weekly keeps the old shape on both chains.
        _int_fix_3 = ("CASE WHEN SEG='GM' THEN GREATEST(INT_FIX_1,0) "
                      "ELSE LEAST(MAX_FIX_REV, MIN_FIX_DIM + INT_FIX_2) END"
                      if month else f"LEAST({_capA}, MIN_FIX_DIM + INT_FIX_2)")
        # ── ST-FLR BALANCE — the floor's fixture capacity less what the plan claims on that floor,
        #    over STORE x FLOOR (the REVISED floor at month grain, like every other window here).
        #      WEEK grain : ST_FLR / REM_FIX - SUM(FINAL_ST_MODEL_FIX)   — the national store model
        #      MONTH grain: ST_FLR / REM_FIX - SUM(REV NAT FIX ROUNDOFF) — the rounded national/GM
        #                   curve figure, per the client's revised spec.
        #    The month version cannot live in ch1: REV_NAT_FIX_ROUNDOFF is created in #e's a2 layer
        #    and ch1..ch4 all run BEFORE a1/a2, so at month grain the column is emitted in the a3
        #    layer instead (a3 reads a2, where the roundoff exists). Position in the stored table is
        #    unaffected — column order comes from _target_cols, not from the projection order.
        _stflrbalance_wk = [] if month else [
            _cast(f"ISNULL(ST_FLR_FIX,0) - ISNULL(SUM(FINAL_ST_MODEL_FIX) OVER ({_pfl}),0)",
                  "ST_FLR_BALANCE") + " AS ST_FLR_BALANCE"]
        _stflrbalance_m = (", " + _cast(
            f"ISNULL(ST_FLR_FIX,0) - ISNULL(SUM(REV_NAT_FIX_ROUNDOFF) OVER ({_pfl}),0)",
            "ST_FLR_BALANCE") + " AS ST_FLR_BALANCE") if month else ""
        # level 1 — window sums + simple diffs (ST_MDL_MIN_FIX == MIN_FIX_DIM by formula)
        ch1 = per(_stflrbalance_wk + [
            _cast(f"SUM(MIN_FIX_DIM) OVER ({_pfld})", "MIN_FLR_DIV_FIX") + " AS MIN_FLR_DIV_FIX",
            _cast("GREATEST(INT_FIX_1 - MIN_FIX_DIM, 0)", "REM_FIX") + " AS REM_FIX",
            _cast("MIN_FIX_DIM", "ST_MDL_MIN_FIX") + " AS ST_MDL_MIN_FIX",
            _cast(f"SUM(MIN_FIX_DIM) OVER ({_pfld})", "MIN_ST_FLR_DIV_FIX") + " AS MIN_ST_FLR_DIV_FIX",
            _cast("GREATEST(MAX_FIX - MIN_FIX_DIM, 0)", "REM_ST_FLR_FIX") + " AS REM_ST_FLR_FIX",
        ])
        # level 2 — remaining floor-div capacity after the MIN allocations
        ch2 = per([
            _cast("GREATEST(ST_DIV_FIX - MIN_FLR_DIV_FIX, 0)", "REM_FLR_DIV_FIX") + " AS REM_FLR_DIV_FIX",
            _cast("GREATEST(ST_DIV_FIX - MIN_ST_FLR_DIV_FIX, 0)", "REM_ST_FLR_DIV_FIX") + " AS REM_ST_FLR_DIV_FIX",
        ])
        # level 3 — pro-rata split of remaining capacity by each row's remaining fix
        ch3 = per([
            _cast(f"ISNULL(REM_FIX / NULLIF(SUM(REM_FIX) OVER ({_pfld}),0),0) * REM_FLR_DIV_FIX", "INT_FIX_2") + " AS INT_FIX_2",
            _cast(f"ISNULL(REM_ST_FLR_FIX / NULLIF(SUM(REM_ST_FLR_FIX) OVER ({_pfld}),0),0) * REM_ST_FLR_DIV_FIX", "INT_ST_FIX_2") + " AS INT_ST_FIX_2",
        ])
        # level 4 — capped final (min of the REV-MAX cap and MIN + pro-rata top-up)
        ch4 = per([
            _cast(_int_fix_3, "INT_FIX_3") + " AS INT_FIX_3",
            _cast(f"LEAST({_capA}, ST_MDL_MIN_FIX + INT_ST_FIX_2)", "INT_ST_FIX_3") + " AS INT_ST_FIX_3",
        ])
        e = f"""
        ;WITH ch1 AS ( SELECT *, {ch1} FROM #d ),
        ch2 AS ( SELECT *, {ch2} FROM ch1 ),
        ch3 AS ( SELECT *, {ch3} FROM ch2 ),
        ch4 AS ( SELECT *, {ch4} FROM ch3 ),
        a1 AS ( SELECT *, {stflrbal} AS ST_FLR_BAL, {balfix} AS BAL_FIX,
                          {stflrbal_wo} AS ST_FLR_BAL_WO_CAP, {balfix_wo} AS BAL_FIX_WO_CAP{_rev_nat_fix} FROM ch4 ),
        a2 AS ( SELECT *, {rmn} AS ST_RMN_BAL_FIX, {rmn_wo} AS ST_RMN_BAL_FIX_WO_CAP{_rev_nat_fix_roff} FROM a1 ),
        a3 AS ( SELECT *, {inifin} AS INI_FINAL_FIX, {revmax} AS REV_MAX, {inifin_wo} AS INI_FINAL_FIX_WO_CAP{_stflrbalance_m}{_model_stk_qty} FROM a2 ),
        a4 AS ( SELECT *, {froff} AS FINAL_FIX_ROUNDOFF, {froff_wo} AS FINAL_FIX_ROUNDOFF_WO_CAP FROM a3 ),
        a5 AS ( SELECT *, {disp} AS DISPLAY_STK, {disp_wo} AS DISPLAY_STK_WO_CAP FROM a4 ),
        a6 AS ( SELECT *, {fsfb} AS FINAL_ST_FLR_BAL FROM a5 ),
        a7 AS ( SELECT *, {_cast(ref_rev, "REFERENCE_REVISED_FIX")} AS REFERENCE_REVISED_FIX FROM a6 ),
        a8 AS ( SELECT *, {fam_contrib}, {ref_contrib} AS REFERENCE_AUTO_CONTRIBUTION_FIX FROM a7 )
        SELECT * INTO #e FROM a8"""
    else:
        e = f"""
        ;WITH a1 AS ( SELECT *, {stflrbal} AS ST_FLR_BAL, {balfix} AS BAL_FIX,
                              {stflrbal_wo} AS ST_FLR_BAL_WO_CAP, {balfix_wo} AS BAL_FIX_WO_CAP FROM #d ),
        a2 AS ( SELECT *, {rmn} AS ST_RMN_BAL_FIX, {rmn_wo} AS ST_RMN_BAL_FIX_WO_CAP FROM a1 ),
        a3 AS ( SELECT *, {inifin} AS INI_FINAL_FIX, {revmax} AS REV_MAX, {inifin_wo} AS INI_FINAL_FIX_WO_CAP FROM a2 ),
        a4 AS ( SELECT *, {froff} AS FINAL_FIX_ROUNDOFF, {froff_wo} AS FINAL_FIX_ROUNDOFF_WO_CAP FROM a3 ),
        a5 AS ( SELECT *, {disp} AS DISPLAY_STK, {disp_wo} AS DISPLAY_STK_WO_CAP FROM a4 ),
        a6 AS ( SELECT *, {fsfb} AS FINAL_ST_FLR_BAL FROM a5 ),
        a7 AS ( SELECT *, {_cast(ref_rev, "REFERENCE_REVISED_FIX")} AS REFERENCE_REVISED_FIX FROM a6 ),
        a8 AS ( SELECT *, {fam_contrib}, {ref_contrib} AS REFERENCE_AUTO_CONTRIBUTION_FIX FROM a7 )
        SELECT * INTO #e FROM a8"""
    src_final = "#e"

    str_pick = f"""CASE WHEN R.REF_REMARKS='LAST WEEK REF'     THEN R.LW_STR
                       WHEN R.REF_REMARKS='LAST 4 WEEK REF'   THEN R.LW4_STR
                       WHEN R.REF_REMARKS='SSN TILL WEEK REF' THEN R.STW_STR
                       WHEN R.REF_REMARKS='LASTYEAR SSN REF'  THEN R.LY_SSN_STR
                       WHEN R.REF_REMARKS='LYSP WK REF'       THEN R.LYSP_WK_STR
                       WHEN R.REF_REMARKS='ST MODEL REF'      THEN 45{_l6m_str}
                       ELSE 45 END"""
    min_str = (f"CASE WHEN SM.ST_CD IS NULL THEN 0 ELSE "
               f"{_cast(f'ISNULL(CASE WHEN T.DISPLAY_STK > 0 THEN CASE WHEN {str_pick} < 10 THEN 10 ELSE {str_pick} END END, 0)', 'MIN_STR')} END")
    # W/O CAP MIN_STR — same, keyed on the un-weighted REF_REMARKS_WO_CAP + gated on DISPLAY_STK_WO_CAP.
    str_pick_wo = f"""CASE WHEN R.REF_REMARKS_WO_CAP='LAST WEEK REF'     THEN R.LW_STR
                          WHEN R.REF_REMARKS_WO_CAP='LAST 4 WEEK REF'   THEN R.LW4_STR
                          WHEN R.REF_REMARKS_WO_CAP='SSN TILL WEEK REF' THEN R.STW_STR
                          WHEN R.REF_REMARKS_WO_CAP='LASTYEAR SSN REF'  THEN R.LY_SSN_STR
                          WHEN R.REF_REMARKS_WO_CAP='LYSP WK REF'       THEN R.LYSP_WK_STR
                          WHEN R.REF_REMARKS_WO_CAP='ST MODEL REF'      THEN 45{_l6m_str_wo}
                          ELSE 45 END"""
    min_str_wo = (f"CASE WHEN SM.ST_CD IS NULL THEN 0 ELSE "
                  f"{_cast(f'ISNULL(CASE WHEN T.DISPLAY_STK_WO_CAP > 0 THEN CASE WHEN {str_pick_wo} < 10 THEN 10 ELSE {str_pick_wo} END END, 0)', 'MIN_STR_WO_CAP')} END")

    # SALE_QTY_PD is a PER-DAY rate (DISPLAY_STK ÷ MIN_STR, MIN_STR being days of cover), so the
    # period budget is that rate × the days in the period: 7 for a week, 28/35 for a 4/5-week
    # fiscal month. Hard-coding 7 would report one week's budget on a monthly plan.
    bgt = _cast(f"ISNULL((DISPLAY_STK / NULLIF(MIN_STR,0)),0) * {DAYS}", "BGT_SALE_QTY")
    sale = _cast("ISNULL((DISPLAY_STK / NULLIF(MIN_STR,0)),0)", "SALE_QTY_PD")
    # FINAL SALE-Q = MAX(SALE_QTY_PD, REV BASE ON ST GR%, REV BASE ON ST-MAJ-CAT, MIN LYSP WK AVG, 0)
    final_q = _cast(f"GREATEST({sale}, REV_SALE_Q_BASE_ON_ST_GR, REV_SALE_Q_BASE_ON_ST_MAJ_CAT, "
                    f"MIN_LYSP_WK_AVG_SALE_Q, 0)", "FINAL_SALE_Q")
    # W/O CAP sale-qty twins (off the uncapped DISPLAY_STK_WO_CAP / MIN_STR_WO_CAP).
    bgt_wo = _cast(f"ISNULL((DISPLAY_STK_WO_CAP / NULLIF(MIN_STR_WO_CAP,0)),0) * {DAYS}", "BGT_SALE_QTY_WO_CAP")
    sale_wo = _cast("ISNULL((DISPLAY_STK_WO_CAP / NULLIF(MIN_STR_WO_CAP,0)),0)", "SALE_QTY_PD_WO_CAP")
    final_q_wo = _cast(f"GREATEST({sale_wo}, REV_SALE_Q_BASE_ON_ST_GR, REV_SALE_Q_BASE_ON_ST_MAJ_CAT, "
                       f"MIN_LYSP_WK_AVG_SALE_Q, 0)", "FINAL_SALE_Q_WO_CAP")

    cols = _target_cols(bk_fld, grain)
    insert_cols = ", ".join(cols)
    # These sale-qty cols reference DISPLAY_STK/MIN_STR (and their WO twins), so they're computed
    # in the OUTER select from the msx CTE (where those columns are materialised), not inside #e.
    computed = {"BGT_SALE_QTY": bgt, "SALE_QTY_PD": sale, "FINAL_SALE_Q": final_q,
                "BGT_SALE_QTY_WO_CAP": bgt_wo, "SALE_QTY_PD_WO_CAP": sale_wo, "FINAL_SALE_Q_WO_CAP": final_q_wo}
    # ST_MODEL_WITH_ROUNDOFF has TWO definitions, and only one of them drives the plan:
    #
    #   SEED (always, every grain/engine) — s5 in #c: band_round_nm(NM_SHARE), mid=3. This is what
    #     FINAL_ST_MODEL_FIX (s6) clamps, and therefore what MIN_FIX, MAX_FIX, REF_REMARKS,
    #     ST-FLR BALANCE, chain B, FINAL_FIX_ROUNDOFF, DISPLAY_STK and the sale qtys are all
    #     computed from, in #c/#d/#e.
    #   DISPLAY (month grain + bk_fld, SEG='GM' rows only) — the EMITTED value is replaced at the
    #     final projection with band_round_nm(INT_FIX_3, mid=2), the client's WK16 MROUND ladder
    #     with the 0.5-band capped at 2, so a GM row shows the model its GM MODEL curve produced.
    #     See _model_disp_gm below. SF WEEKLY has NO override: its emitted column is the seed.
    #
    # Consequence on the month/GM path: FINAL_ST_MODEL_FIX no longer equals
    # clamp(NAT_MIN, NAT_MAX, the DISPLAYED ST_MODEL_WITH_ROUNDOFF) — it still derives from the
    # seed. Reconciling that column against the fixture columns will not tie on GM rows.
    #
    # Why the seed is not simply re-pointed at INT_FIX_3 — NOT circularity, contrary to an earlier
    # version of this comment. Chain A's transitive inputs are INT_FIX_1, MIN_FIX_DIM, ST_DIV_FIX
    # and MAX_FIX_REV; none of them touch MAX_FIX or FINAL_ST_MODEL_FIX, so chain A is fully
    # independent of chain B and there is no cycle. The two real obstacles are:
    #   1. ORDER — INT_FIX_3 is materialised in #e, downstream of where the seed is consumed in
    #      #c/#d, so using it as the seed means hoisting chain A into #c ahead of s5.
    #   2. IMPACT — it would move MIN_FIX / MAX_FIX / chain B / FINAL_FIX_ROUNDOFF / DISPLAY_STK
    #      on every GM row, i.e. re-plan the GM segment.
    # It is a doable restructure, not an impossibility.
    inner = [cn for cn in cols if cn not in computed]
    # DEFERRED pure-output KPI cols were kept out of #c/#d/#e — pull them here from #k (KK).
    deferred_set = set(deferred)
    # For NEW/UPC stores, the two REV…BASE-ON-GR% qtys + the 80% MIN LYSP floor take the
    # REFERENCE store's value as-is (R = the ref-store row via ref_on, same as MAX_FIX);
    # OLD stores keep their own (R=self).
    newupc_ref = {"REV_SALE_Q_BASE_ON_ST_GR", "REV_SALE_Q_BASE_ON_ST_MAJ_CAT", "MIN_LYSP_WK_AVG_SALE_Q"}
    # ST_MODEL_WITH_ROUNDOFF at MONTH grain, GM segment: show the model the GM MODEL curve
    # actually gave the row — band-round(INT FIX-3) — instead of band-round(NM_SHARE).
    # NM_SHARE is the store-model split of the floor's fixtures and knows nothing about the GM
    # curve, which is why this column never moved when INT FIX-1 / INT FIX-3 changed.
    # DISPLAY ONLY, applied at the final projection: the s5 seed still drives FINAL_ST_MODEL_FIX,
    # MIN_FIX / MAX_FIX, chain B and therefore FINAL_FIX_ROUNDOFF. Re-pointing those at INT_FIX_3
    # is not blocked by circularity (chain A never reads MAX_FIX or FINAL_ST_MODEL_FIX) but by
    # ORDER — INT_FIX_3 lives in #e, downstream of the seed's consumers — and by the fact that it
    # would re-plan the GM segment. See the fuller note above _isel.
    # Non-GM rows keep the seed. Both INT_FIX_3 and the ladder's min column (_NMIN — NAT_MIN at
    # week grain, MIN_FIX_REV at month grain) are columns of src_final, so the expression resolves
    # here; it is passed table-qualified because this projection aliases src_final as T.
    _model_disp_gm = (f"CASE WHEN UPPER(LTRIM(RTRIM(T.SEG)))='GM' "
                      f"THEN {_band_round_nm('T.INT_FIX_3', mid=2, nmin='T.' + _NMIN)} "
                      f"ELSE T.ST_MODEL_WITH_ROUNDOFF END")

    def _isel(cn):
        if cn == "MIN_STR":          return f"{min_str} AS MIN_STR"
        if cn == "MIN_STR_WO_CAP":   return f"{min_str_wo} AS MIN_STR_WO_CAP"
        if cn == "ST_MODEL_WITH_ROUNDOFF" and month and bk_fld:
            return _cast(_model_disp_gm, "ST_MODEL_WITH_ROUNDOFF") + " AS ST_MODEL_WITH_ROUNDOFF"
        if cn in newupc_ref:         return f"CASE WHEN SM.STATUS IN ('NEW','UPC') THEN ISNULL(R.{cn},0) ELSE T.{cn} END AS {cn}"
        if cn in deferred_set:       return f"KK.{cn} AS {cn}"
        return "T." + cn
    inner_sel = ", ".join(_isel(cn) for cn in inner)
    # Outer SELECT iterates the full target-col list so INSERT positions match exactly:
    # computed cols emit their expression; everything else comes bare from msx.
    outer_sel = ", ".join(f"{computed[cn]} AS {cn}" if cn in computed else cn for cn in cols)
    final = f"""
        ;WITH msx AS (
            SELECT {inner_sel}
            FROM {src_final} T
            LEFT JOIN ST_MASTER SM WITH (NOLOCK) ON T.ST_CD = SM.ST_CD
            LEFT JOIN {src_final} R ON {ref_on}
            LEFT JOIN #k KK ON KK.ST_CD = T.ST_CD AND KK.MAJ_CAT = T.MAJ_CAT
        )
        INSERT INTO {tgt} ({insert_cols})
        SELECT {outer_sel}
        FROM msx"""

    stmts = [
        "IF OBJECT_ID('tempdb..#k') IS NOT NULL DROP TABLE #k",
        "IF OBJECT_ID('tempdb..#g') IS NOT NULL DROP TABLE #g",
        "IF OBJECT_ID('tempdb..#c') IS NOT NULL DROP TABLE #c",
        "IF OBJECT_ID('tempdb..#d') IS NOT NULL DROP TABLE #d",
        "IF OBJECT_ID('tempdb..#e') IS NOT NULL DROP TABLE #e",
        kmk,
        "CREATE INDEX ixk ON #k (ST_CD, MAJ_CAT)",
        g, c,
        "CREATE INDEX ixc ON #c (ST_CD, MAJ_CAT)",
        d,
        "CREATE INDEX ixd ON #d (ST_CD, FLR)",
        e,
        "CREATE INDEX ixe ON #e (ST_CD, MAJ_CAT)",
        final,
    ]
    if month:
        stmts = [_month_ref_remarks(s) for s in stmts]
    return stmts


# Two REF_REMARKS values are week-worded but describe MONTH-grain windows once grain='month':
#   'LAST 4 WEEK REF'   -> the LW4 family reads KPI tag L30D, window = MONTH_END - 29 days
#   'SSN TILL WEEK REF' -> the STW family reads SSN_AVG_LAST_MONTH, window = season start to the
#                          END OF THE PREVIOUS MONTH
# The other four are already accurate at month grain and are left alone — in particular
# 'LAST WEEK REF', because the monthly proc's LW really is a 7-day window (LW_START = LW_END - 6).
#
# REF_REMARKS is not just a display string: REVISED_FIX (ref_rev) and MIN_STR (str_pick /
# str_pick_wo) SELECT ON ITS VALUE. So the emitted literal and all three comparisons have to move
# together or the reference pick silently falls through to its ELSE branch (MIN_STR = 45). Doing the
# swap once over the ASSEMBLED statements — on the quoted form, which appears nowhere else —
# makes that lockstep structural rather than something four edits have to remember.
_MONTH_REF_REMARKS = {
    "'LAST 4 WEEK REF'":   "'LAST 30 DAY REF'",
    "'SSN TILL WEEK REF'": "'SSN TILL LAST MTH REF'",
}


def _month_ref_remarks(sql: str) -> str:
    for wk, mo in _MONTH_REF_REMARKS.items():
        sql = sql.replace(wk, mo)
    return sql


def run_auto_gandola_fast(conn_str: str,
                          base_week: int,
                          base_fy_year: str = "2026-2027",
                          st_cd: str = "",
                          base_wk_cal: int = 13,
                          fy_year_short: str | None = None,
                          nat_model_period: str = "FEB-JUN",
                          clear_existing: bool = True,
                          target: str | None = None,
                          filters: dict | None = None):
    """Set-based equivalent of run_auto_gandola (auto_gandola.py) — identical output."""
    WK = int(base_week)
    WKCAL = int(base_wk_cal)
    if not re.match(r"^\d{4}-\d{2,4}$", str(base_fy_year)):
        raise ValueError(f"base_fy_year looks wrong: {base_fy_year!r}")
    FY = f"'{base_fy_year}'"
    FYS = f"'{fy_year_short or _short_fy(base_fy_year)}'"
    st_cd = (st_cd or "").strip()
    if st_cd and not re.match(r"^[A-Za-z0-9_\-]+$", st_cd):
        raise ValueError(f"st_cd looks wrong: {st_cd!r}")
    # STFILT scopes the compute (grid alias A.), DELFILT scopes the clear (target cols).
    st_grid = f" AND A.ST_CD = '{st_cd}'" if st_cd else ""
    st_del  = f" AND ST_CD = '{st_cd}'" if st_cd else ""
    STFILT  = st_grid + build_grid_filter(filters, "A.")
    DELFILT = st_del  + build_grid_filter(filters, "")
    if not re.match(r"^[A-Za-z0-9_\- ]+$", str(nat_model_period)):
        raise ValueError(f"nat_model_period looks wrong: {nat_model_period!r}")
    PERIOD = f"'{nat_model_period}'"
    tgt = target or TARGET

    with pyodbc.connect(conn_str, autocommit=False) as conn:
        check_tables(conn)
        assert_kpi_data(conn, base_fy_year, {WK, WKCAL})
        cur = conn.cursor()
        # Prefer the week-wise store×maj-cat national model when its table exists (else SPACE_PLAN_NAT_MODEL).
        has_wknat = cur.execute(
            "SELECT CASE WHEN OBJECT_ID('dbo.ST_MAJ_CAT_WK_WISE_NAT_MODEL_MASTER','U') IS NULL THEN 0 ELSE 1 END"
        ).fetchone()[0] == 1
        # Prefer the maj-cat MIN/MAX master when its table exists — hard-replaces the SPACE_PLAN_NAT_MODEL bounds.
        has_mm = cur.execute(
            "SELECT CASE WHEN OBJECT_ID('dbo.MAJ_CAT_MIN_MAX_MASTER','U') IS NULL THEN 0 ELSE 1 END"
        ).fetchone()[0] == 1
        stmts = build_setbased_statements(WK, FY, WKCAL, FYS, PERIOD, STFILT, target=tgt, has_wknat=has_wknat, has_mm=has_mm)
        try:
            if clear_existing:
                logger.info("[fast] clearing %s for FY=%s week=%s (filtered=%s)", tgt, base_fy_year, WK, bool(DELFILT))
                cur.execute(f"DELETE FROM {tgt} WHERE FY_WEEK={WK} AND FY_YEAR={FY}{DELFILT}")
            logger.info("[fast] set-based pipeline — FY=%s week=%s period=%s", base_fy_year, WK, nat_model_period)
            for s in stmts:
                cur.execute(s)
            conn.commit()
            logger.info("[fast] done — committed.")
        except Exception as exc:
            conn.rollback()
            logger.error("[fast] error — rolled back: %s", exc)
            raise
