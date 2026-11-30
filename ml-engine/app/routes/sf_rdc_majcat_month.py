"""
RDC-wise month roll-up: the Snowflake D-Monthly plan pooled per RDC, at
FY_YEAR × FY_MONTH × RDC_CD × MAJ_CAT.

Mounted at /sf-month-rdc-majcat.

WHAT THIS IS
------------
The D-Monthly report is one row per STORE × MAJ-CAT (≈666 stores × 443 maj-cats ≈ 295k rows a
month). This roll-up replaces the store with the RDC it is served from and drops the floor, so a
maj-cat's plan for each distribution centre is one row: 2 RDCs × ≈443 maj-cats ≈ 886 rows a month.
Every column of the D-Monthly report is carried over — see "ALL COLUMNS, BY CONSTRUCTION" below.

It is the closest sibling of the STORE-LESS Floor × Maj-Cat roll-up (sf_flr_majcat_month): both
collapse the ~666 stores and keep MAJ-CAT, so the aggregation recipe is nearly the same. The two
differences, and everything in this module that follows from them:

  * The store is replaced by its RDC rather than removed entirely, so RDC_CD is a GROUP KEY and
    RDC_NM rides along as a MAX carry. Both stay real values instead of the 'ALL' literal that
    module writes, and — unlike every other store-ish dimension here — an RDC optional filter can
    therefore be answered straight from the stored table (see _LIVE_ONLY_FILTERS).
  * The FLOOR IS COLLAPSED TOO. That module keeps it, because pooling stores makes the floor
    multi-valued (the same maj-cat sits on floor 0 in one store and floor 1 in another) and worth
    seeing. Here the client asked for the RDC total, so FLR / REV-FLR become 'ALL' literals kept
    IN SLOT for column parity, and every column that was "per floor" in that module becomes
    "per RDC": the …_ST_FLR_GP_PSF family, ST-FLR BALANCE, NAT MODEL CONT% and the
    …_AUTO_CONTRIBUTION_FIX windows all re-partition from FLR onto RDC_CD.

Only TWO RDCs exist (DH24 / FRKH — 346 stores, DW01 / KOL — 320 stores), which is why this grain
is so much coarser than its siblings and why a Generate run is cheap.

ALL COLUMNS, BY CONSTRUCTION (the load-bearing design choice)
------------------------------------------------------------
The base CTE is sf_monthly's OWN report SQL (`_report_spec(..., latest_saved=True, view=None,
for_export=True)`) — the exact SELECT the D-Monthly report/export runs, with the exact same joins
(calendar, ST_MASTER, the two month budget masters, SPACE_PLAN_REF), the exact same expressions and
the exact same quoted output labels. This module then only says HOW EACH LABEL AGGREGATES.
Consequences worth knowing:

  * A column added to sf_monthly._report_spec appears here automatically — and _rules() RAISES
    until it is classified, so the roll-up can never silently emit a wrong aggregate (or drop a
    column) after someone widens the report. That loud failure is the point; do not replace it
    with a default.
  * Labels are byte-identical to the D-Monthly report's, so the CSV / xlsx headers line up
    column-for-column with the store-level report and anything mapping by header keeps working.
  * view='plan', 'lean' and 'gap' are all served from the same aggregate: every view's columns are
    computed, then the requested view's label list is projected. The GAP columns need
    FINAL_FIX_ROUNDOFF / FINAL_ST_MODEL_FIX / BGT FIX / the LYSP-SSN revised fix as INPUTS while
    emitting none of them, which is exactly why the aggregate is built over the unfiltered
    (view=None) label set and filtered last.

THE RDC KEY
-----------
RDC_CD is already a D-Monthly report column (`M.RDC_CD` off ST_MASTER), so it needs no extra join —
it is read straight off the base and grouped on. It is wrapped in
`NVL(NULLIF(TRIM(...),''),'NA')` even though all 666 snapshot stores currently carry an RDC
(measured on FY 2026-2027: 0 stores missing from ST_MASTER, 0 with a blank RDC): a store loaded
into a snapshot before its master row would otherwise form a silent blank group that no filter can
name. 'NA' is the same marker the floor roll-ups use for a missing floor.

CAPACITY DE-DUPLICATION STILL NEEDS THE FLOOR
--------------------------------------------
Even though the floor is not a grain key, the floor-capacity columns cannot be totalled without
it. `ST_FLR / REM_FIX` is the whole FLOOR's capacity repeated on every maj-cat of that store ×
floor, so the RDC's real capacity is a sum over DISTINCT (store, floor) pairs — which is what the
`rdc` CTE computes (RDC_CAP) and what ST-FLR BALANCE and the GP-PSF denominator use.

That de-duplication keys on the REVISED floor (REV_FLR) taken from the SNAPSHOT, not on the base's
own "REV-FLR" output column. That column is `NVL(A.REV_FLR,'0')`, which turns a NULL revised floor
into the string '0' — a REAL floor. REV_FLR is NULL on ~4.4% of rows, so reading it off the base
would fold every one of those into floor 0's de-dup group and, where their floor capacity differs,
double-count or drop it. Same expression and same 1:1 snapshot join as sf_flr_majcat_month; the
key lives in the private FLR_KEY column and is never emitted.

READING THE STORE-LEVEL COLUMNS (the one thing to tell a planner)
----------------------------------------------------------------
The capacity columns are RDC TOTALS over the stores behind the row — de-duplication is free
because each store contributes exactly ONE row to an (RDC_CD, MAJ_CAT) group (the D-Monthly grain
is store × maj-cat). But they are totals of a COARSER-GRAIN figure repeated per maj-cat, so they
are NOT additive DOWN the report:

  * ST_FLR / REM_FIX  — the whole floor's capacity in each of those stores. Summing this column
    over the maj-cats of an RDC multiplies it by the maj-cat count. ST-FLR BALANCE therefore does
    NOT use it; it uses RDC_CAP, the same figure de-duplicated per store × floor (see the `rdc`
    CTE).
  * ST-DIV FIX / ST-SEG GND FIX — likewise per store × floor × REV-DIV and per store × SEG.
  * ST_FIX / ST_AREA_SQ_FT — per STORE, so these are "the total fixtures / area of the stores that
    carry this maj-cat", counted once per store within the row but repeated across the RDC's rows.
  * ST_CNT (added column) is what makes all of the above readable: how many stores are behind the
    row. It is inserted after ST_NM — the END of the store-identity block — so no existing column
    shifts position.

APF IS A WEIGHTED MEAN, NOT A RATIO OF TOTALS
---------------------------------------------
APF is picked per store × FLOOR straight from SPACE_PLAN_STORE_FLOOR (auto_gandola_fast: "APF is
picked DIRECTLY from SPACE_PLAN_STORE_FLOOR at the floor level -- NOT a store-level MAX"), so it
is neither additive nor derivable from ST_AREA_SQ_FT / ST_FIX (those are store-level; a floor's
area is not stored anywhere). It rolls up as the fixture-weighted mean

    APF = SUM(APF × ST_FLR / REM_FIX) / SUM(ST_FLR / REM_FIX)

which is dimensionally sq-ft-per-fixture and, unlike SUM(area)/SUM(fixtures), reproduces the
store's own APF exactly when a single store sits behind the row — the tie-back property every
other column here has. When the weight is 0 it falls back to a plain mean of the plan's own
non-zero APFs, NOT to store area/fixtures (sf_flr_majcat_month measured that deriving APF from
store area ÷ fixtures fabricated values up to 33.1 on rows whose plan APF is legitimately 0, and
because …_ST_MAJ_CAT_GP_PSF divides by APF the error then leaked into the GP-PSF columns).

AVERAGES ARE AVERAGED, TOTALS ARE SUMMED (the KPI blocks)
---------------------------------------------------------
Client rule, 2026-08-21. Every {FAM}_AVG_* column on the KPI feed is an average over the days that
measure was > 0 — AVG_SALE_Q is "the average day's sale", not the month's. Summing it over the
stores behind the row produced a number that reads like a period total and is not one, so the
AVG_* columns of all 7 families and all 6 raw blocks now aggregate with AVG, over exactly the rows
ST_CNT counts. The db-script 275 {FAM}_TOT_* columns ARE the period totals and keep the SUM, which
is what makes the pair readable: TOT_ is the whole, AVG_ is the typical store's day.

The fix chain did NOT change with them. GP-PSF is GM-V per square foot over the whole group and
STR is stock value over cost of sales, so both must read the POOLED figures; they and everything
downstream (ACH%, the revised fix, AUTO_CONTRIBUTION_FIX) read private _H_<FAM>_<measure> sums
that are never emitted. GM% and STR are identical under either aggregate anyway — n cancels in a
ratio of two averages taken over the same rows. STK_BASE_FIX is a fixture count, not an average,
and stays SUM.

RATIOS ARE RECOMPUTED FROM THE SUMMED INPUTS (never averaged)
------------------------------------------------------------
Same rule as the other roll-ups' ALGO columns. Three are worth spelling out:

  * MIN_STR is days of cover, and the plan defines SALE_QTY_PD = DISPLAY_STK / MIN_STR. So
    MIN_STR = SUM(DISPLAY_STK) / SUM(SALE_QTY_PD) — the display-weighted harmonic mean, which is
    the only aggregate that keeps DISPLAY_STK / MIN_STR = SALE_QTY_PD true at this grain.
  * NAT MODEL CONT% is FINAL_NAT_MODEL ÷ SUM over (ST_CD, FLR, REV-DIV) in the engine. Here it is
    the same formula with ST_CD and FLR dropped from the partition, i.e. the maj-cat's share of
    the RDC × REV-DIV model pot.
  * The …_ST_FLR_GP_PSF family keeps its label (column parity) but is now an RDC-level GP-PSF: the
    RDC's total GM-V over (its total base fixtures × its fixture-weighted APF). It cannot be
    carried up as MAX the way the store-level roll-ups carry it — floor GP-PSF is constant per
    store × floor, not across stores, let alone across floors.

NOT OFFERED AT THIS GRAIN
-------------------------
  * /result-split-export (per-RDC / per-CLUSTER ZIP) — a split needs a store on the row, and a
    per-RDC split of a report that is already one row per RDC is meaningless.
  * A formatted Template export — there is no RDC-grain template.
  * Store / state / status / cluster OPTIONAL FILTERS still work, as INPUT filters that choose
    which stores feed the totals, but they force a LIVE read: the stored table has no ST_CD to
    filter on (its ST_CD literal is 'ALL'). RollupStore's `live_only_filters` enforces that —
    without it a stored read would filter 'ALL' against a store code and return zero rows
    silently. The RDC filter is the exception and IS answered from the stored table, because
    RDC_CD is a real stored column here.
"""
import csv
import io
import logging
import tempfile

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse, FileResponse
from pydantic import BaseModel
from typing import Optional

from ..worker.auto_gandola_month_sf import get_sf_connection, MPFX, FY_MONTHS
from ._plan_routes import _fy_year_labels
from . import sf_monthly as _m
from . import sf_rollup_store as _store

logger = logging.getLogger(__name__)

TAG = "sf-month-rdc-majcat"
STEM = "sf_month_rdc_majcat"
SLUG = "month_rdc_majcat"
LABEL = "Month RDC MajCat"
TABLE = MPFX + "RDC_MAJ_CAT_PLAN_MO"

# Dimensions that do not survive the roll-up. Meaningless as row values but kept IN SLOT so the
# column layout still matches the D-Monthly report (templates and eyeballs both map by header).
# FLR / REV-FLR join this list — unlike sf_flr_majcat_month, this grain collapses the floor.
_LIT = {
    "ST_CD": "'ALL'", "ST_NM": "'ALL STORES'", "CLUSTER": "'ALL'",
    "REF_ST_CD": "'ALL'", "STATUS": "'ALL'",
    "FLR": "'ALL'", "REV-FLR": "'ALL'",
}

# The one column this roll-up ADDS: how many stores are behind the row. Without it none of the
# RDC totals can be interpreted. Placed at the end of the store-identity block.
_ST_CNT = "ST_CNT"
_ST_CNT_AFTER = "ST_NM"

# Optional-filter keys that can never be answered from the stored table (it has no ST_CD) and must
# therefore force a live re-aggregation. See RollupStore(live_only_filters=…).
# NOTE 'rdcs' is deliberately ABSENT: RDC_CD is a real stored column at this grain, so an RDC
# filter is a plain row filter over the stored table (sf_rollup_store._DIRECT_FILTERS maps it).
_LIVE_ONLY_FILTERS = {"st_cds", "states", "statuses", "clusters"}

# Group keys. RDC_CD is read off the base (M.RDC_CD from ST_MASTER) and NVL'd — see the docstring.
_KEYS = ["FY_YEAR", "FY_MONTH", "MAJ_CAT"]
_RDC = "RDC_CD"

# ── MAX: constant across the stores folding into one (RDC_CD, MAJ_CAT) row ──────────────────────
# Same classification as sf_flr_majcat_month (verified there on FY 2026-2027 / FEB:
# COUNT(DISTINCT …) per MAJ_CAT over all 666 stores = 1) for the dimensions, densities,
# NAT_MIN/NAT_MAX, NATIONAL REV MODEL and REV-DIV RANKING. RDC_NM is added here: it is the grain
# key's own name, so it is constant per RDC_CD by definition.
# BK_FLD_STATUS is the exception: it measured 2 distinct (a maj-cat can be NRML in one store and
# BOOK-FOLD in another), so MAX picks a representative — the same convention the store-level
# roll-ups use when they collapse bookfold. FINAL DENSITY likewise measured 2 (bookfold stores use
# BOOK_FOLD_DENSITY); it is a per-maj-cat master attribute, not a derived ratio, so it is carried
# rather than back-derived from DISPLAY_STK ÷ fixtures.
_MAX = {
    "MONTH_STRT", "MONTH_END",
    "RDC_NM",
    "SEG", "DIV", "REV-DIV", "SUB_DIV", "REV SUB-DIV", "SSN",
    "BK_FLD_STATUS", "BOOK-FOLD CAT",
    "BOOK-FOLD DENSITY", "NRML DENSITY", "FINAL DENSITY",
    "DIMAPUR MODEL STORES",
    "NAT_MIN", "NAT_MAX",
    "NATIONAL REV MODEL",
    "REV-DIV RANKING",
    # Free-text per store; MAX surfaces one representative remark rather than a fabricated merge.
    "REF_REMARKS", "REF_REMARKS W/O CAP",
}

# ── the 7 KPI families (13 columns each) ────────────────────────────────────────────────────────
# (output prefix, the family's revised-fix label). Prefixes are the DISPLAY ones sf_monthly emits
# at month grain (LW4→L30D, STW→SSN_LM), because the base CTE is sf_monthly's own SELECT.
_FAMS = [("LW", "LW_REVISED_FIX"), ("L30D", "L30D_REVISED_FIX"), ("SSN_LM", "SSN_LM_F_ST_FIX"),
         ("LYSP_SSN", "LYSP_SSN_REVISED_FIX"), ("LYSP_MONTH", "LYSP_MONTH_REVISED_FIX"),
         ("LYSP_WK", "LYSP_WK_REVISED_FIX"), ("L6M", "L6M_REVISED_FIX")]
# HOW THE MEASURES AGGREGATE — an AVERAGE IS AVERAGED, A TOTAL IS SUMMED (client rule, 2026-08-21).
# Every AVG_* column on the KPI feed is an average over the days that measure was > 0, so summing
# it over the stores behind the row publishes a period-total-looking number that is not one. Its
# TOT_* sibling (db-script 275) IS the period total and keeps the SUM. STK_BASE_FIX is a fixture
# count, not an average, so it stays SUM too.
_FAM_AVG = ["AVG_STK_Q", "AVG_STK_V", "AVG_SALE_Q", "AVG_SALE_V", "AVG_GM_V"]
_FAM_SUM = ["STK_BASE_FIX"]
# The same measures kept as PRIVATE totals, because the ratio / fix chain has to pool them: GP-PSF
# is GM-V per square foot over the WHOLE group and STR is stock value over cost of sales, so their
# inputs must be the pooled figures, not the mean store's. Feeding them the averages instead would
# rescale every ACH%, revised fix and AUTO_CONTRIBUTION_FIX on the report by ~1/ST_CNT. Because the
# chain reads these and not the emitted columns, switching the AVG_* columns to AVG did not move a
# single planned fixture. GM% and STR are unchanged either way (n cancels in a ratio of averages).
_FAM_MATH_SUM = ["AVG_STK_V", "AVG_SALE_V", "AVG_GM_V"]

# The RAW (non-family) KPI blocks: 6 columns each, no revised-fix / STR / GP-PSF. TD + QTR_TD are
# on-screen; MTD + the three TD_L#### storage-location splits are export-only (db-script 265).
_RAW_FAMS = ["TD", "QTR_TD", "MTD", "TD_L0001", "TD_L0006", "TD_L0017"]
_RAW_AVG = ["AVG_STK_Q", "AVG_STK_V", "AVG_SALE_Q", "AVG_SALE_V", "AVG_GM_V"]
_RAW_MATH_SUM = ["AVG_SALE_V", "AVG_GM_V"]     # GM% pools its pair, same reason as the families

# db-script 275's day counts. They are the exact denominators the AVG_* columns divided by, so they
# follow the averages: see the block in _rules that classifies them.
_DAY_SUFFIXES = ("_STK_DAYS", "_SAL_DAYS", "_GM_DAYS", "_DATA_DAYS")

# Private (non-emitted) aggregates the ALGO expressions read. Never projected in the final SELECT
# and therefore never stored — the final SELECT only ever names report labels.
_H_APF_NUM = "_H_APF_NUM"
_H_APF_AVG = "_H_APF_AVG"
_H_LYSP_REV = "_H_LYSP_SSN_REVISED_FIX"

# The private floor key used ONLY to de-duplicate store × floor capacity in the `rdc` CTE.
_FLR_KEY = "FLR_KEY"


def _q(v):
    return "'" + str(v).replace("\\", "\\\\").replace("'", "''") + "'"


def _qa(name):
    return '"' + str(name).replace('"', '""') + '"'


def _canon(label, fy):
    """Report label → FY-agnostic stored column name, so ONE table serves every FY (same trick as
    sf_month._canon: "ST YTD AVG WK SALE-Q (2026-27)" is stored as "… (CY)")."""
    cy, ly = _fy_year_labels(fy)
    if cy:
        label = label.replace(f"({cy})", "(CY)")
    if ly:
        label = label.replace(f"({ly})", "(LY)")
    return label


def _nz(expr):
    """Ratio guard: NULL / divide-by-zero → 0, matching every other roll-up's ALGO columns."""
    return f"NVL({expr},0)"


def _ratio(num, den):
    return _nz(f"({num}) / NULLIF(({den}),0)")


def _h(P, s):
    """Name of a family's PRIVATE pooled total — see _FAM_MATH_SUM. Never emitted: the final
    SELECT only ever names report labels, so these die with the aggregate CTE."""
    return f"_H_{P}_{s}"


# ── the drift guard's tripwire (see the end of _rules) ──────────────────────────────────────────
# An unclassified label matching any of these is REFUSED instead of summed: summing a ratio, a
# percentage or a text column silently publishes a wrong number, whereas summing a flow is right.
_DERIVED_HINTS = ("%", "PCT", "_STR", "MIN_STR", "GP_PSF", "GP-PSF", "ACH",
                  "REMARKS", "DENSITY", "RANKING", "APF", "CONT")
# Audited exceptions: additive QUANTITIES whose client-given name happens to contain '%'. Each was
# checked against auto_gandola_fast — they are sale quantities derived from a growth rate, not the
# rate itself, so SUM is correct.
_SUM_DESPITE_NAME = {
    "MIN LYSP AVG SALE-Q (80%)", "MIN LYSP WK AVG SALE-Q (80%)",
    "REV SALE-Q BASE ON ST GR%", "REV SALE-Q BASE ON ST-MAJ-CAT GR%",
}


def _looks_derived(label):
    u = str(label).upper()
    return any(h in u for h in _DERIVED_HINTS)


def _pick(labels, *cands):
    """The first candidate label that actually exists in the report's own label list.

    Used for the handful of labels whose spelling is not mechanical — sf_monthly's YTD MAJ-CAT
    block writes "… AVG SALE -Q (2025-26)" for LY but "… AVG SALE-Q (2026-27)" for CY (a stray
    space in the client's column names). Looking the name up instead of reconstructing it means a
    spelling fix upstream surfaces as a clear error here rather than a silently-missing input."""
    have = set(labels)
    for c in cands:
        if c in have:
            return c
    raise HTTPException(
        500, f"{TAG}: none of {cands!r} is a D-Monthly report column — the report's column names "
             f"changed; update this roll-up's recipe.")


# ══════════════════════════════════════════════════════════════════════════════
# the recipe: label → how it aggregates
# ══════════════════════════════════════════════════════════════════════════════
def _rules(labels, fy):
    """Classify every base label. Returns (agg, algo1, algo2, algo3, algo4):

      agg    name → aggregate expression over the row-level `grid` CTE (alias G). Includes the
             private _H_* helpers, which are read by the ALGO stages and never emitted.
      algo1  label → expression over `agg` (alias G) + the RDC CTE (alias F); may use windows
      algo2  label → expression over `calc1` (alias C) — needs an algo1 column
      algo3  label → expression over `calc2` (alias C) — needs an algo2 column
      algo4  label → expression over `calc3` (alias C) — needs an algo3 column, then windows it

    The staging exists because SQL cannot reference a column defined in the same SELECT: ACH% needs
    the recomputed RDC GP-PSF, the revised fix needs ACH%, and AUTO_CONTRIBUTION_FIX needs a
    window over the revised fix. Four dependency levels, four CTEs.

    RAISES on any label it does not recognise — see the module docstring: this is the guard that
    stops a newly-added D-Monthly column from being silently summed (or dropped)."""
    CY, LY = _fy_year_labels(fy)
    g = lambda l: f"G.{_qa(l)}"          # a grid (in agg) or agg (in algo1) column
    c = lambda l: f"C.{_qa(l)}"          # a previous-stage column
    # Every window that was "over the floor" in sf_flr_majcat_month is "over the RDC" here.
    over_rdc = f"OVER (PARTITION BY G.{_qa(_RDC)})"

    agg, algo1, algo2, algo3, algo4 = {}, {}, {}, {}, {}

    # ── the group keys and the identity block ───────────────────────────────────────────────
    for l in _KEYS:
        agg[l] = g(l)                                     # emitted straight from the GROUP BY
    agg[_RDC] = g(_RDC)                                   # the RDC key (already NVL'd in `grid`)
    for l, lit in _LIT.items():
        agg[l] = lit
    agg[_ST_CNT] = f'COUNT(DISTINCT {g("ST_CD")})'

    for l in _MAX:
        agg[l] = f"MAX({g(l)})"

    # ── APF: fixture-weighted mean (see the module docstring) ───────────────────────────────
    # The fallback when the fixture weight is 0 is a PLAIN MEAN OF THE PLAN'S OWN non-zero APFs —
    # never SUM(ST_AREA_SQ_FT)/SUM(ST_FIX), which fabricates a value for the stores whose plan APF
    # is legitimately 0 (no SPACE_PLAN_STORE_FLOOR row) and leaks that error into the GP-PSF
    # columns, which divide by APF. A missing APF must stay 0 here exactly as it is 0 in the
    # store-level report.
    agg[_H_APF_NUM] = f'SUM({g("APF")} * {g("ST_FLR / REM_FIX")})'
    agg[_H_APF_AVG] = f'AVG(NULLIF({g("APF")},0))'
    algo1["APF"] = _nz(
        f'CASE WHEN {g("ST_FLR / REM_FIX")} > 0 THEN {g(_H_APF_NUM)} / {g("ST_FLR / REM_FIX")} '
        f'ELSE {g(_H_APF_AVG)} END')
    _apf = algo1["APF"]                                   # inlined where APF is needed in calc1

    # ── the KPI families ────────────────────────────────────────────────────────────────────
    for P, rev in _FAMS:
        for s in _FAM_AVG:                                # an average stays an average
            agg[f"{P}_{s}"] = f"AVG({g(f'{P}_{s}')})"
        for s in _FAM_SUM:
            agg[f"{P}_{s}"] = f"SUM({g(f'{P}_{s}')})"
        for s in _FAM_MATH_SUM:                           # private pooled totals for the fix chain
            agg[_h(P, s)] = f"SUM({g(f'{P}_{s}')})"
        gm, sale, stk = g(_h(P, "AVG_GM_V")), g(_h(P, "AVG_SALE_V")), g(_h(P, "AVG_STK_V"))
        base_fix = g(f"{P}_STK_BASE_FIX")
        algo1[f"{P}_GM_PCT"] = _ratio(gm, sale)
        # STR = stock value ÷ cost of sales, denominator floored at 0 exactly as the other roll-ups
        algo1[f"{P}_STR"] = _nz(
            f"{stk} / NULLIF(CASE WHEN ({sale} - {gm}) > 0 THEN ({sale} - {gm}) ELSE 0 END, 0)")
        # maj-cat GP-PSF = GM-V ÷ (base fixtures × APF)
        algo1[f"{P}_ST_MAJ_CAT_GP_PSF"] = _ratio(gm, f"{base_fix} * NULLIF({_apf},0)")
        # …_ST_FLR_GP_PSF keeps the label for column parity but is now the RDC's GP-PSF:
        # RECOMPUTED, not carried — floor GP-PSF is constant per store × floor, not across stores
        # or floors. RDC totals are windows over the group sums (GM-V and base fixtures are both
        # additive); the RDC's APF is its own fixture-weighted mean from the `rdc` CTE.
        algo1[f"{P}_ST_FLR_GP_PSF"] = _ratio(
            f"SUM({gm}) {over_rdc}",
            f"(SUM({base_fix}) {over_rdc}) * NULLIF(F.RDC_APF_NUM / NULLIF(F.RDC_CAP,0),0)")
        algo2[f"{P}_ST_FLR_ACH_PCT"] = _ratio(c(f"{P}_ST_MAJ_CAT_GP_PSF"), c(f"{P}_ST_FLR_GP_PSF"))
        algo3[rev] = f"({c(f'{P}_STK_BASE_FIX')} * {c(f'{P}_ST_FLR_ACH_PCT')})"
        algo4[f"{P}_AUTO_CONTRIBUTION_FIX"] = _ratio(
            c(rev), f"SUM({c(rev)}) OVER (PARTITION BY C.{_qa(_RDC)})")

    # ── the RAW KPI blocks ──────────────────────────────────────────────────────────────────
    for P in _RAW_FAMS:
        for s in _RAW_AVG:
            agg[f"{P}_{s}"] = f"AVG({g(f'{P}_{s}')})"
        for s in _RAW_MATH_SUM:
            agg[_h(P, s)] = f"SUM({g(f'{P}_{s}')})"
        algo1[f"{P}_GM_PCT"] = _ratio(g(_h(P, "AVG_GM_V")), g(_h(P, "AVG_SALE_V")))

    # ── db-script 275's day counts: AVERAGED, for the same reason the AVG_* columns are ─────
    # {FAM}_STK_DAYS / _SAL_DAYS / _GM_DAYS / _DATA_DAYS count the days a measure was live on the
    # row they came from. Summed they stop being days at all (666 stores x 31 = 20,646); averaged
    # they stay a day count — the mean number of live days per store behind the row, which is also
    # the denominator that pairs with the now-averaged AVG_* columns. Their TOT_* siblings are
    # period totals and keep the SUM default below, exactly as the client asked.
    for l in labels:
        if l.endswith(_DAY_SUFFIXES) and l not in agg:
            agg[l] = f"AVG({g(l)})"

    # ── derived non-family columns ──────────────────────────────────────────────────────────
    # NAT MODEL CONT% — the engine's own formula with ST_CD and FLR dropped from the partition, so
    # it is the maj-cat's share of the RDC × REV-DIV model pot.
    algo1["NAT MODEL CONT%"] = _ratio(
        g("FINAL NAT MODEL"),
        f'SUM({g("FINAL NAT MODEL")}) OVER (PARTITION BY G.{_qa(_RDC)}, G."REV-DIV")')
    # ST-FLR BALANCE — RDC_CAP (per-store × floor-de-duplicated capacity), NOT the row's summed
    # ST_FLR / REM_FIX, which repeats each floor's total once per maj-cat.
    algo1["ST-FLR BALANCE"] = f'(F.RDC_CAP - SUM({g("REV NAT FIX ROUNDOFF")}) {over_rdc})'
    # MIN_STR — display-weighted harmonic mean; keeps DISPLAY_STK / MIN_STR = SALE_QTY_PD true.
    algo1["MIN_STR"] = _ratio(g("DISPLAY_STK"), g("SALE_QTY_PD"))
    algo1["MIN_STR W/O CAP"] = _ratio(g("DISPLAY_STK W/O CAP"), g("SALE_QTY_PD W/O CAP"))
    algo1["REFERENCE_AUTO_CONTRIBUTION_FIX"] = _ratio(
        g("REFERENCE_REVISED_FIX"), f'SUM({g("REFERENCE_REVISED_FIX")}) {over_rdc}')

    # LYSP / YTD margin percentages and growth percentages — ratios of their own summed pair.
    # Every input name is looked up with _pick rather than reconstructed (see _pick's docstring).
    _l_gmv = _pick(labels, f"LYSP SSN AVG MTH GM-V ({LY})")
    _l_salev = _pick(labels, f"LYSP SSN AVG MTH SALE-V ({LY})")
    algo1[_pick(labels, f"LYSP AVG MTH GM% ({LY})")] = _ratio(g(_l_gmv), g(_l_salev))
    for yr in (LY, CY):
        algo1[_pick(labels, f"ST YTD AVG WK GM% ({yr})")] = _ratio(
            g(_pick(labels, f"ST YTD AVG WK GM-V ({yr})")),
            g(_pick(labels, f"ST YTD AVG WK SALE-V ({yr})")))
        algo1[_pick(labels, f"ST YTD MAJ-CAT WK AVG GM% ({yr})")] = _ratio(
            g(_pick(labels, f"ST YTD MAJ-CAT WK AVG GM-V ({yr})")),
            g(_pick(labels, f"ST YTD MAJ-CAT WK AVG SALE-V ({yr})",
                    f"ST YTD MAJ-CAT WK AVG SALE -V ({yr})")))
    algo1[_pick(labels, "ST YTD  AVG WK GR%", "ST YTD AVG WK GR%")] = _nz(
        f'{g(_pick(labels, f"ST YTD AVG WK SALE-Q ({CY})"))} '
        f'/ NULLIF({g(_pick(labels, f"ST YTD AVG WK SALE-Q ({LY})"))},0) - 1')
    algo1[_pick(labels, "YTD ST-MAJ-CAT WK AVG GR%")] = _nz(
        f'{g(_pick(labels, f"ST YTD MAJ-CAT WK AVG SALE-Q ({CY})", f"ST YTD MAJ-CAT WK AVG SALE -Q ({CY})"))} '
        f'/ NULLIF({g(_pick(labels, f"ST YTD MAJ-CAT WK AVG SALE -Q ({LY})", f"ST YTD MAJ-CAT WK AVG SALE-Q ({LY})"))},0) - 1')

    # ── the GAP view's 9 columns — recomputed from the summed inputs, same formulas as
    # sf_monthly._report_spec (_gap_fix / _gap_pct / _gap_rem), gated on FINAL_FIX_ROUNDOFF > 0.
    # The LYSP-SSN comparison reads the SUMMED SNAPSHOT value (_H_LYSP_REV), not this roll-up's
    # recomputed LYSP_SSN_REVISED_FIX: the engine compared each store's own revised fix, so the
    # faithful RDC gap is against the sum of those, and the recomputed column is an algo3 value
    # that does not exist yet at this stage anyway.
    agg[_H_LYSP_REV] = f'SUM({g("LYSP_SSN_REVISED_FIX")})'
    _ffr = g("FINAL_FIX_ROUNDOFF")
    for fixlbl, pctlbl, remlbl, other in (
            ("AUTO  VS MODEL FIX GAP", "AUTO  VS MODEL % GAP", "MODEL GAP REMARKS",
             g("FINAL_ST_MODEL_FIX")),
            ("AUTO  VS BGT FIX GAP", "AUTO  VS BGT % GAP", "BGT GAP REMARKS", g("BGT FIX")),
            ("AUTO  VS LYSP SSN WK FIX GAP", "AUTO  VS LYSP SSN WK % GAP",
             "LYSP SSN WK GAP REMARKS", g(_H_LYSP_REV))):
        pct = f"CASE WHEN {_ffr}>0 THEN " + _nz(f"{_ffr}/NULLIF(({other}),0) - 1") + " ELSE 0 END"
        algo1[_pick(labels, fixlbl)] = (
            f"CASE WHEN {_ffr}>0 THEN " + _nz(f"{_ffr} - ({other})") + " ELSE 0 END")
        algo1[_pick(labels, pctlbl)] = pct
        algo1[_pick(labels, remlbl)] = (
            f"CASE WHEN ({pct}) < -0.3 OR ({pct}) > 0.3 THEN 'GAP REVIEW' ELSE '' END")

    # ── everything not classified above defaults to SUM, EXCEPT anything that looks derived ──
    # SUM is the right default: the overwhelming majority of the report is additive flows
    # (fixtures, quantities, values, budgets), and defaulting them keeps this recipe to the ~90
    # columns that genuinely need a decision instead of all 268.
    #
    # But SUM is silently WRONG for a ratio, a percentage or a text column, and those are exactly
    # the columns a future D-Monthly addition is likely to be. So an unclassified label whose NAME
    # looks derived is refused rather than summed — that is the drift guard the module docstring
    # promises. It fires on the name, so it also catches a renamed column whose rule then stops
    # matching. `_SUM_DESPITE_NAME` holds the audited exceptions: quantities that merely carry a
    # '%' in their client-given name.
    #
    # The families' revised-fix labels live in algo3, so they are correctly skipped here; their
    # summed snapshot counterpart is only materialised for LYSP-SSN (the gap input above).
    #
    # OF THE 117 EXPORT-ONLY TOTAL/DAY COLUMNS (db-scripts/275) only the TOTALS land here:
    #   {FAM}_TOT_STK_Q / _TOT_STK_V / _TOT_SALE_Q / _TOT_SALE_V / _TOT_GM_V  -> period totals,
    #       genuinely additive across stores. SUM is right, and with the AVG_* columns now averaged
    #       these are the only columns on the row that answer "how much in total".
    #   {FAM}_STK_DAYS / _SAL_DAYS / _GM_DAYS / _DATA_DAYS are classified ABOVE as AVG, so they
    #       stay a day count instead of becoming store-days. TOT / (AVG x DAYS) still reconciles —
    #       through ST_CNT now: SUM(TOT) ~ AVG(AVG) x AVG(DAYS) x ST_CNT.
    known = set(agg) | set(algo1) | set(algo2) | set(algo3) | set(algo4)
    unclassified = [l for l in labels if l not in known]
    suspicious = [l for l in unclassified
                  if l not in _SUM_DESPITE_NAME and _looks_derived(l)]
    if suspicious:
        raise HTTPException(
            500, f"{TAG}: {len(suspicious)} D-Monthly column(s) look like ratios / percentages / "
                 f"text but have no aggregation rule ({', '.join(suspicious[:12])}"
                 f"{' …' if len(suspicious) > 12 else ''}). SUMming a ratio publishes a wrong "
                 f"number, so classify them in sf_rdc_majcat_month._rules() — as an ALGO "
                 f"recompute, as MAX (a carried constant), or in _SUM_DESPITE_NAME if the name is "
                 f"misleading and the column really is additive.")
    for l in unclassified:
        agg[l] = f"SUM({g(l)})"

    # ── every emitted label must be produced exactly once ───────────────────────────────────
    produced = {}
    for stage, d in (("agg", agg), ("algo1", algo1), ("algo2", algo2), ("algo3", algo3),
                     ("algo4", algo4)):
        for l in d:
            if l in produced:
                raise HTTPException(500, f"{TAG}: label {l!r} is produced twice "
                                         f"({produced[l]} and {stage}) — recipe bug.")
            produced[l] = stage
    missing = [l for l in labels if l not in produced]
    if missing:                                    # unreachable while the SUM default stands
        raise HTTPException(
            500, f"{TAG}: {len(missing)} D-Monthly column(s) have no aggregation rule "
                 f"({', '.join(missing[:12])}{' …' if len(missing) > 12 else ''}).")
    return agg, algo1, algo2, algo3, algo4


# ══════════════════════════════════════════════════════════════════════════════
# the aggregation
# ══════════════════════════════════════════════════════════════════════════════
def _agg_core(conn, fy, months, filters=None, extra_where="", view=None):
    """Build the WITH…SELECT producing the RDC × MAJ_CAT rows for the picked fiscal MONTHS (no
    ORDER/LIMIT). Returns (sql_core, labels) — labels in the D-Monthly report's own order, with
    ST_CNT inserted after ST_NM."""
    months = _m._months_arg(months)
    # The FULL label set (plan ∪ gap ∪ export-only): the aggregate has to carry every view's
    # columns because a view's own outputs are not a superset of its inputs (see the docstring).
    # Built WITH the request's filters, so this one spec supplies both the label list and the
    # row-level SELECT below — _report_sql would only re-derive the same thing at the cost of
    # another ~10 INFORMATION_SCHEMA round-trips.
    spec_all = _m._report_spec(conn, fy, months, filters=filters, latest_saved=True, view=None,
                              for_export=True)
    all_labels = [l for _e, l in spec_all["columns"]]

    tail = (extra_where or "").strip()
    base = ("SELECT " + ", ".join(f"{e} AS {_qa(l)}" for e, l in spec_all["columns"])
            + f"\n {spec_all['from']}\n {spec_all['where']}"
            + (f" AND ({tail})" if tail else ""))

    # ── the de-dup floor key, straight off the snapshot (NOT the base's '0'-defaulted "REV-FLR") ──
    # The floor is NOT a grain key here, but the capacity de-duplication in the `rdc` CTE below
    # needs one row per store × floor, so the key is still carried — privately, as FLR_KEY.
    # LEFT JOIN + NVL so a (structurally impossible) miss falls back to the physical floor rather
    # than dropping the row. Both sides are one-row-per-key — the base's FROM is the same
    # _saved_latest_src QUALIFY — so the join cannot fan out.
    src = _m._saved_latest_src(fy, months)
    flr_key = "NVL(NULLIF(LTRIM(RTRIM(S.REV_FLR)),''), NVL(S.FLR,'NA'))"
    # The RDC grain key: NVL'd so a store missing its ST_MASTER row lands in a named 'NA' group
    # instead of a silent blank one (see the docstring).
    rdc_key = f'NVL(NULLIF(LTRIM(RTRIM(B.{_qa(_RDC)})),\'\'),\'NA\')'
    keep = [f"B.{_qa(l)}" for l in all_labels if l != _RDC]
    grid = (f'SELECT {", ".join(keep)}, {rdc_key} AS {_qa(_RDC)}, '
            f'NVL({flr_key}, NVL(B."FLR",\'NA\')) AS {_FLR_KEY}\n'
            f'  FROM ({base}) B\n'
            f'  LEFT JOIN {src} S ON S.FY_YEAR=B."FY_YEAR" AND S.FY_MONTH=B."FY_MONTH" '
            f'AND S.ST_CD=B."ST_CD" AND S.MAJ_CAT=B."MAJ_CAT"')

    agg, algo1, algo2, algo3, algo4 = _rules(all_labels, fy)

    # ── the RDC CTE: capacity de-duplicated per store × floor + the RDC's weighted APF ──
    # SELECT DISTINCT over (RDC, store, floor, APF, floor fix) collapses the maj-cat repetition, so
    # a store × floor contributes its capacity ONCE. This is what ST-FLR BALANCE and the RDC GP-PSF
    # denominator must use; the row-level ST_FLR / REM_FIX column cannot serve, because it repeats
    # each floor's total on every maj-cat of that floor.
    rdc = (f'SELECT {_qa(_RDC)}, SUM(APF_V * FLR_FIX) AS RDC_APF_NUM, SUM(FLR_FIX) AS RDC_CAP '
           f'FROM (SELECT DISTINCT {_qa(_RDC)}, {_qa("ST_CD")} AS ST_CD, {_FLR_KEY}, '
           f'{_qa("APF")} AS APF_V, {_qa("ST_FLR / REM_FIX")} AS FLR_FIX FROM grid) '
           f'GROUP BY {_qa(_RDC)}')

    group_by = ", ".join(f"G.{_qa(l)}" for l in _KEYS + [_RDC])
    agg_sql = (f"SELECT {', '.join(f'{e} AS {_qa(n)}' for n, e in agg.items())} "
               f"FROM grid G GROUP BY {group_by}")

    def _stage(prev, alias, rules, extra_from=""):
        if not rules:
            return f"SELECT {alias}.* FROM {prev} {alias}{extra_from}"
        cols = ", ".join(f"{e} AS {_qa(n)}" for n, e in rules.items())
        return f"SELECT {alias}.*, {cols} FROM {prev} {alias}{extra_from}"

    calc1 = _stage("agg", "G", algo1, f' LEFT JOIN rdc F ON F.{_qa(_RDC)} = G.{_qa(_RDC)}')
    calc2 = _stage("calc1", "C", algo2)
    calc3 = _stage("calc2", "C", algo3)
    calc4 = _stage("calc3", "C", algo4)

    # ── the requested view's columns, in the report's own order, + ST_CNT ──
    # view=None (what RollupStore.generate_step passes) emits ALL labels, so the STORED table is a
    # superset of every view — a stored 'plan' read then projects its own list, and no view can ask
    # the table for a column that was never generated. Re-uses spec_all when the view is already the
    # unfiltered one, so the common Generate path costs no extra metadata round-trips.
    spec = (spec_all if not view else
            _m._report_spec(conn, fy, months, filters=filters, latest_saved=True,
                            view=view, for_export=True))
    out = [l for _e, l in spec["columns"]]
    if _ST_CNT_AFTER in out:
        out.insert(out.index(_ST_CNT_AFTER) + 1, _ST_CNT)
    else:                                     # a view that hides ST_NM — append rather than lose it
        out.append(_ST_CNT)
    sel = ", ".join(f"C.{_qa(l)} AS {_qa(l)}" for l in out)

    sql_core = (f"WITH grid AS ({grid}), rdc AS ({rdc}), agg AS ({agg_sql}), "
                f"calc1 AS ({calc1}), calc2 AS ({calc2}), calc3 AS ({calc3}), "
                f"calc4 AS ({calc4}) SELECT {sel} FROM calc4 C")
    return sql_core, out


# ══════════════════════════════════════════════════════════════════════════════
# router
# ══════════════════════════════════════════════════════════════════════════════
router = APIRouter()

_LIVE_ORDER = (f'ORDER BY {_m._month_order("C.")}, C.{_qa(_RDC)}, C.{_qa("MAJ_CAT")}')
_TABLE_ORDER = ('ORDER BY DECODE(C."FY_MONTH",'
                + ",".join(f"'{m}',{i + 1}" for i, m in enumerate(FY_MONTHS))
                + f',99), C.{_qa(_RDC)}, C.{_qa("MAJ_CAT")}')

STORE = _store.RollupStore(
    slug=SLUG, label=LABEL, table=TABLE,
    live=lambda conn, fy, months, filters, extra_where, view: _agg_core(
        conn, fy, months, filters=filters, extra_where=extra_where, view=view),
    live_order=_LIVE_ORDER, table_order=_TABLE_ORDER, key="month", input="month",
    canon=_canon, live_only_filters=_LIVE_ONLY_FILTERS)
_store.mount(router, STORE)


class ResultReq(BaseModel):
    fy: str
    months: Optional[list] = None
    weeks: Optional[list] = None          # accepted alias: the generic page POSTs `weeks`
    session_id: Optional[str] = None
    page: int = 1
    limit: int = 2000
    view: Optional[str] = "plan"
    filters: Optional[dict] = None
    col_filters: Optional[dict] = None
    source: Optional[str] = None          # 'table' → read the generated table; default = live


class ExportReq(BaseModel):
    fy: str
    months: Optional[list] = None
    weeks: Optional[list] = None
    session_id: Optional[str] = None
    split_dim: Optional[str] = None
    view: Optional[str] = "plan"
    filters: Optional[dict] = None
    source: Optional[str] = None


def _req_months(req):
    return _m._months_arg(req.months if req.months else req.weeks)


def _resolve(req):
    conn = get_sf_connection()
    try:
        R = STORE.resolve(conn, req.fy, _req_months(req), filters=req.filters,
                          view=req.view, source=req.source)
    except Exception:
        conn.close()
        raise
    return conn, R


def _need_core(R):
    if R.not_generated:
        raise HTTPException(400, R.meta.get("reason") or "nothing generated for this selection")
    return R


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


def _cleanup_bg(path):
    import os
    from starlette.background import BackgroundTask

    def _rm():
        try:
            os.unlink(path)
        except Exception:
            pass
    return BackgroundTask(_rm)


@router.get("/params")
def params():
    """Identical payload to /sf-d-monthly/params (FY list + month availability) — the page needs the
    same FY/Month pickers and the same optional-filter option lists."""
    return _m.sf_params()


@router.post("/result")
def result(req: ResultReq):
    if not req.fy:
        raise HTTPException(400, "fy is required")
    if not _req_months(req):
        raise HTTPException(400, "pick at least one month")
    limit = max(1, min(int(req.limit or 2000), 5000))
    page = max(1, int(req.page or 1))
    offset = (page - 1) * limit
    conn, R = _resolve(req)
    try:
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
        raise HTTPException(502, f"{TAG} result failed: {e}")
    finally:
        conn.close()
    return {"columns": R.labels, "rows": rows, "total": total, "page": page,
            "shown": len(rows), **meta}


@router.post("/result-export")
def result_export(req: ExportReq):
    if not req.fy:
        raise HTTPException(400, "fy is required")
    conn, R = _resolve(req)
    try:
        _need_core(R)
        sql = f"{R.core} {R.order}"
    finally:
        conn.close()
    fn = f"{STEM}_plan_{req.fy}.csv"
    return StreamingResponse(_stream_csv(sql)(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{fn}"'})


@router.post("/result-export-xlsx")
def result_export_xlsx(req: ExportReq):
    if not req.fy:
        raise HTTPException(400, "fy is required")
    from openpyxl import Workbook
    tmp = tempfile.NamedTemporaryFile(prefix=f"{STEM}_", suffix=".xlsx", delete=False)
    tmp.close()
    conn, R = _resolve(req)
    try:
        _need_core(R)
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
        raise HTTPException(502, f"{TAG} xlsx failed: {e}")
    finally:
        conn.close()
    fn = f"{STEM}_plan_{req.fy}.xlsx"
    return FileResponse(tmp.name, filename=fn,
                        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        background=_cleanup_bg(tmp.name))


router.rollup_store = STORE
