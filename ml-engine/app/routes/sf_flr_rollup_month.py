"""
MONTH-grain twins of the three Snowflake "Store Floor" roll-ups — ONE factory, three routers.

Mounted at
    /sf-month-flr-segment          → router_seg          (ST_CD × FLR × SEG)
    /sf-month-flr-rev-division     → router_revdiv       (ST_CD × FLR × REV-DIV)
    /sf-month-flr-rev-subdivision  → router_revsubdiv    (ST_CD × FLR × REV-SUBDIV)

Each is the month-grain sibling of sf_flr_seg.py / sf_flr_revdiv.py / sf_flr_revsubdiv.py: a
read-only aggregation VIEW (no coarsened AUTO-GANDOLA engine), driven by the SAME per-column
recipe (WK16 xlsb row-2 tags):

  • SAME AS MAJ-CAT  → dimension / store-floor attribute carried up  (MAX; group keys stay keys)
  • SUMUP ST-FLR-DIV → summed bottom-up to the grain                 (SUM)
  • ALGO             → ratio/derived column recomputed at the grain  (from the summed inputs)
  • (blank)          → hidden

SOURCE: THE MONTH-GRAIN ENGINE, NOT WEEKS FOLDED INTO MONTHS
------------------------------------------------------------
These roll-ups read ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED_MO — the D-Monthly engine's own
snapshot, grain FY_YEAR × FY_MONTH × ST_CD × MAJ_CAT — NOT the weekly saved plan re-bucketed by
month (that is what /sf-month-plan does). This is the whole reason the recipe transfers over
UNCHANGED: the monthly engine already produced month-grain metrics, so there is

  * no AVG-over-weeks vs SUM-over-weeks decision per column,
  * no WEEKS LISTAGG / WK_CNT provenance column and no week-count divisor,
  * no two-dimensional (hierarchy × time) recipe — only the hierarchy roll-up remains.

THE GRAIN FLOOR IS THE REVISED FLOOR
------------------------------------
One thing besides the period axis DOES differ from the weekly siblings: the floor these roll-ups
group by is the D-Monthly plan's REVISED floor (REV_FLR), not the physical FLR. The maj-cat plan
underneath is computed per REV_FLR, so grouping by the physical floor would never tie back to what
was allocated to a floor, and would mix floors inside a bucket — the capacity columns
(ST_FLR_FIX, ST_INSTALLED_FIX, ST_C_ART_FIX, ST_B_SZ_FIX, ST_DIV_FIX) hold revised-floor values and
carry up as MAX. The emitted column is still LABELLED FLR (the stored …_PLAN tables use display
labels as physical names, and the templates map by header). See the comment on base_cols.

Otherwise the only thing that changes versus the weekly siblings is the period axis:
FY_WEEK/WK_STRT/WK_END become FY_MONTH/MONTH_STRT/MONTH_END, the request is driven by a MONTH
picker, and the display-budget master is the LONG month table (a plain equality join instead of
D-Weekly's 53-branch `CASE A.FY_WEEK WHEN n THEN WK_n_BGT_FIX` pick).

PHYSICAL vs DISPLAY NAMES (correctness trap)
--------------------------------------------
The D-Monthly saved table keeps the D-Weekly PHYSICAL column names (LW4_*, STW_*, LY_SSN_*);
sf_monthly's L30D_* / SSN_LM_* wording is a DISPLAY-label map applied at the end of its
_report_spec and changes no stored column. This module therefore reads the physical names, and
emits the same output labels as its weekly siblings so the two reports line up column-for-column.

Because a missing source column would otherwise be substituted with 0/NULL and the roll-up would
fail SILENTLY AS ZEROS, every column the recipe needs is asserted present up front
(_assert_saved_cols) — a snapshot that predates a column raises instead of quietly zeroing it.

WHAT IS AND IS NOT FEATURE-SPECIFIC
-----------------------------------
The three levels differ only in the cfg dict below (grain expression, carried dimension columns,
labels, table name) plus ONE genuine semantic knob — `divsum_agg`, the lvl2 aggregate for
ST_DIV_FIX:

  * REV-DIV → MAX. ST_DIV_FIX_MASTER is keyed ST_CD+FLR+REV_DIV, so every DIV folding into a
    REV-DIV carries the SAME value; SUM would multiply it (GM folds ~8 divisions → 8×).
  * SEG → SUM. A segment folds genuinely-distinct DIVs, so their fixtures are additive.
  * REV-SUBDIV → SUM of the per-DIV value, which surfaces each row's PARENT-DIV fixture
    REPEATED on every subdiv row of that DIV (there is no ST_SUB_DIV_FIX). It is a per-DIV
    reference figure at this grain, NOT additive across subdiv rows.

Everything else is SUM (additive) or MAX (constant), which stay correct under the two-stage
MAX-per-DIV → aggregate-across-DIV aggregation.
"""
import csv
import io
import os
import re
import tempfile
import logging
import zipfile

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse, FileResponse
from pydantic import BaseModel
from typing import Optional

from ..worker.auto_gandola_month_sf import get_sf_connection, SAVED, MPFX, FY_MONTHS
from ..worker.auto_gandola_sf import SF_SCHEMA
from .sf_gandola import M_TBL, CAL_TBL, _obj_exists
# Reused from the D-Monthly router rather than re-derived: the LATEST-snapshot source, month
# validation (a month value is INLINED into SQL, so this is mandatory), the fiscal DECODE order
# (alphabetical month names would sort APR/AUG/DEC first), the FY short form and the month /params.
from .sf_monthly import (
    sf_params as _sf_params, _saved_latest_src, _months_arg, _month_order,
    _long_to_short_fy, MDB_TBL,
)
from . import sf_rollup_store as _store

logger = logging.getLogger(__name__)

_FILT_SAFE = re.compile(r"^[A-Za-z0-9_\-\.&/() ]+$")


def _san(vals):
    return [str(v).strip() for v in (vals or []) if str(v).strip() and _FILT_SAFE.match(str(v).strip())]


def _q(v):
    return "'" + str(v).replace("\\", "\\\\").replace("'", "''") + "'"


# ── the recipe (identical to the weekly roll-ups) ────────────────────────────────
# family prefixes: (physical prefix in the D-Monthly saved plan, output label prefix)
# (physical prefix in the saved plan, OUTPUT LABEL). The physical names stay weekly — the D-Monthly
# engine writes LW4_*/STW_* columns — but the LABELS are month-worded so these roll-ups agree with the
# D-Monthly report, which renames the same two families. Showing LW4_ here and L30D_ there for the same
# monthly number is the exact confusion the month wording was introduced to remove.
#   LW4 -> L30D    reads KPI tag L30D (MONTH_END - 29 days), not last-4-weeks
#   STW -> SSN_LM  reads SSN_AVG_LAST_MONTH (season start -> END OF THE PREVIOUS MONTH)
# LW keeps its name: the monthly proc's LW really is a 7-day window (LW_START = LW_END - 6).
# LYSP_WK keeps its name too — it is structurally all-zero at month grain (no monthly tag), and
# renaming an empty family would advertise data that does not exist.
#
# LYSP_MONTH is present here but NOT in the weekly roll-up recipe. At month grain it is the genuinely
# monthly last-year reference and IS populated, whereas LYSP_WK (kept in slot for weekly column parity)
# can never be populated. Carrying the empty family while omitting the full one would have been the
# wrong way round for a monthly view; this also matches the D-Monthly report's family set.
_FAMS = [("LW", "LW"), ("LW4", "L30D"), ("STW", "SSN_LM"), ("LY_SSN", "LYSP_SSN"),
         ("LYSP_MONTH", "LYSP_MONTH"), ("LYSP_WK", "LYSP_WK")]
# The revised-fix output label per family (matches the WK16 file row-2 names, month-worded to match).
_FAM_REV = {"LW": "LW_REVISED_FIX", "LW4": "L30D_REVISED_FIX", "STW": "SSN_LM_F_ST_FIX",
            "LY_SSN": "LYSP_SSN_REVISED_FIX", "LYSP_MONTH": "LYSP_MONTH_REVISED_FIX",
            "LYSP_WK": "LYSP_WK_REVISED_FIX"}
# POOLED internally, at both aggregation levels. Nothing here is emitted raw: the four AVG_*
# members are divided by MC_CNT at the final projection (see _FAM_AVG_OUT), AVG_GM_V is never
# emitted at all, and STK_BASE_FIX is a fixture count that really is a sum.
_FAM_SUM = ["AVG_STK_Q", "AVG_STK_V", "AVG_SALE_Q", "AVG_SALE_V", "AVG_GM_V", "STK_BASE_FIX"]
# AN AVERAGE IS AVERAGED, A TOTAL IS SUMMED (client rule, 2026-08-21). Every AVG_* column on the
# KPI feed is an average over the days that measure was > 0, so summing it across the maj-cats
# folding into one grain row published a period-total-looking number that is not one. These four
# are emitted as SUM / MC_CNT — the mean over the maj-cat rows behind the row.
#
# The division happens ONCE, at the very end, deliberately: the ratio / fix chain in `calc`
# (STR, GP-PSF, ACH%, the revised fix and the AUTO_CONTRIBUTION window) must read the POOLED
# GM-V / stock / base fixtures — GP-PSF is GM-V per square foot over the whole group, not the mean
# maj-cat's — so averaging any earlier would rescale every planned fixture on the report. Dividing
# at projection time leaves all of that byte-identical. STR and GM% would be unchanged either way:
# n cancels in a ratio of two averages taken over the same rows.
_FAM_AVG_OUT = ["AVG_STK_Q", "AVG_STK_V", "AVG_SALE_Q", "AVG_SALE_V"]
# Row count carried through lvl1 -> lvl2 so the projection knows what to divide by: the number of
# MAJ-CAT rows folding into the grain row. COUNT at lvl1, SUM of those counts at lvl2 — a second
# COUNT(*) would count DIV groups, not maj-cats.
_MC_CNT = "MC_CNT"
_FAM_MAX = ["ST_FLR_GP_PSF"]                                   # floor-wide GP-PSF (constant per floor)

# Non-family raw columns and how they aggregate.
_MAX_TEXT = ["ST_NM", "SEG", "DIV", "BK_FLD_STATUS", "DIMAPUR_MODEL_STORES"]
_MAX_NUM = ["ST_FIX", "ST_AREA_SQ_FT", "ST_INSTALLED_FIX", "ST_C_ART_FIX", "ST_B_SZ_FIX",
            "ST_FLR_FIX", "APF"]
_SUM_NUM = ["FINAL_NAT_MODEL", "FINAL_ST_MODEL_FIX", "FINAL_FIX_ROUNDOFF", "DISPLAY_STK",
            "FINAL_FIX_ROUNDOFF_WO_CAP", "DISPLAY_STK_WO_CAP",
            # INT FIX-3 — chain A's final per maj-cat, rolled up BOTTOM-UP (SUMUP ST-FLR-DIV).
            # Aggregated for every level (one extra SUM, negligible) but only EMITTED by the
            # REV-Division report — see the cfg-gated entry in the output spec.
            "INT_FIX_3",
            # REV NAT FIX — the national/GM curve fixture figure per maj-cat, also SUMUP.
            # Emitted by ALL THREE levels. Note the maj-cat value is itself branched
            # (SEG='GM' -> INT FIX-3, else NATIONAL REV MODEL x ST-DIV FIX), so a group total
            # mixes both branches wherever a bucket spans GM and apparel — which at SEG grain
            # it never does, and at REV-DIV / REV-SUBDIV grain it also never does, since the
            # GM/LS split follows SEG. NATIONAL REV MODEL itself is deliberately NOT rolled up:
            # it is a share, and a sum of shares across maj-cats has no meaning at this grain.
            "REV_NAT_FIX",
            # MODEL STK QTY (= REV NAT FIX ROUNDOFF x FINAL DENSITY per maj-cat, the RAW fix before
            # 2026-08-11) — SUMUP as well. Summing the per-maj-cat products is the only correct
            # roll-up: DENSITY differs by maj-cat, so re-deriving it at group level as
            # SUM(<the fix>) x <some density> would be wrong. Formula-agnostic — this carries
            # whatever the plan stored, so a re-Generate is what picks the new product up.
            "MODEL_STK_QTY",
            # REV NAT FIX ROUNDOFF — aggregated because ST-FLR BALANCE is now
            # ST_FLR / REM_FIX - SUM(REV NAT FIX ROUNDOFF) over store x floor, and this roll-up
            # RECOMPUTES that window itself (see the output spec). Summing bottom-up then windowing
            # the bucket sums reproduces the maj-cat plan's floor total exactly. Not emitted as a
            # column of its own here — it is an input to the balance at this grain.
            "REV_NAT_FIX_ROUNDOFF"]
_DIVSUM_NUM = ["ST_DIV_FIX"]                                   # MAX per DIV (lvl1) → cfg agg (lvl2)

# Grain keys always read straight off the snapshot.
_KEY_COLS = ["FY_YEAR", "FY_MONTH", "ST_CD", "MAJ_CAT", "FLR", "REV_FLR", "SEG", "DIV"]

# GM/LS transform — identical to sf_monthly._report_spec's rev_div / rev_sub_div. Every reference
# is `A.`-qualified because the `base` CTE joins the month display-budget master, which carries its
# OWN FY / FY_MONTH / ST_CD / MAJ_CAT columns (the weekly siblings could get away with bare names
# only because the WIDE week budget table has no FY_WEEK column to collide with).
_GM = "CASE WHEN A.DIV='LS' THEN A.DIV ELSE A.SEG END"


# ══════════════════════════════════════════════════════════════════════════════
# cfg contract for make_month_rollup_router()
# ══════════════════════════════════════════════════════════════════════════════
#   slug        RollupStore slug (job/summary identity)
#   label       human label for the stored-table summary
#   table       stored output table (D_MONTHLY_* — created by RollupStore.ensure on first Generate)
#   grain       internal grain column name at lvl1/lvl2 ("SEG" / "REV_DIV" / "REV_SUB_DIV")
#   grain_sql   SQL expression producing `grain` in the `base` CTE, or None when `grain` is a raw
#               snapshot column (SEG) that needs no derivation
#   grain_label output display label of the grain column ("SEG" / "REV-DIV" / "REV SUB-DIV")
#   dim_cols    [(expr, label)] emitted after FLR — the grain plus any sibling dimension shown
#               alongside it (REV-SUBDIV also shows its recomputed parent REV-DIV)
#   divsum_agg  lvl2 aggregate for ST_DIV_FIX: "SUM" or "MAX" (see the module docstring)
#   needs       extra physical snapshot columns `grain_sql` reads (asserted present)
#   tag         error-message / route identity, e.g. "sf-month-flr-segment"
#   stem        export filename stem, e.g. "sf_month_store_flr_segment"
#
# NOT cfg because they are DERIVED: the lvl1/lvl2 _MAX_TEXT exclusion is exactly
# {grain, "DIV"} ∩ _MAX_TEXT (SEG is a group key only when it IS the grain), and both ORDER BYs
# come from `grain` / `grain_label`.
CFG_SEG = {
    "slug": "month_flr_segment", "label": "Month Store Floor Segment",
    "table": MPFX + "ST_FLR_SEG_PLAN_MO",
    "grain": "SEG", "grain_sql": None, "grain_label": "SEG",
    "dim_cols": [("C.SEG", "SEG")],
    "divsum_agg": "SUM", "needs": [],
    "tag": "sf-month-flr-segment", "stem": "sf_month_store_flr_segment",
}

CFG_REV_DIV = {
    "slug": "month_flr_rev_division", "label": "Month Store Floor REV-Division",
    "table": MPFX + "ST_FLR_REV_DIV_PLAN_MO",
    "grain": "REV_DIV", "grain_sql": f"CASE WHEN A.SEG='GM' THEN ({_GM}) ELSE A.DIV END",
    "grain_label": "REV-DIV",
    "dim_cols": [("C.SEG", "SEG"), ("C.REV_DIV", "REV-DIV")],
    # ST_DIV_FIX_MASTER is keyed ST_CD+FLR+REV_DIV → constant across the DIVs of a REV-DIV, so MAX.
    "divsum_agg": "MAX", "needs": [],
    "tag": "sf-month-flr-rev-division", "stem": "sf_month_store_flr_rev_division",
}

CFG_REV_SUB_DIV = {
    "slug": "month_flr_rev_subdivision", "label": "Month Store Floor REV-Subdivision",
    "table": MPFX + "ST_FLR_REV_SUB_DIV_PLAN_MO",
    "grain": "REV_SUB_DIV", "grain_sql": f"CASE WHEN A.SEG='GM' THEN ({_GM}) ELSE A.SUB_DIV END",
    "grain_label": "REV SUB-DIV",
    "dim_cols": [
        ("C.SEG", "SEG"),
        # The parent REV-DIV is functionally constant within a REV-SUBDIV group; recomputed here
        # from the carried SEG/DIV (same rule as the REV-DIV level) rather than carried separately.
        ("CASE WHEN C.SEG='GM' THEN (CASE WHEN C.DIV='LS' THEN C.DIV ELSE C.SEG END) ELSE C.DIV END",
         "REV-DIV"),
        ("C.REV_SUB_DIV", "REV SUB-DIV"),
    ],
    "divsum_agg": "SUM", "needs": ["SUB_DIV"],
    "tag": "sf-month-flr-rev-subdivision", "stem": "sf_month_store_flr_rev_subdivision",
}


# ══════════════════════════════════════════════════════════════════════════════
# source-column guard
# ══════════════════════════════════════════════════════════════════════════════
def _saved_col_set(conn):
    cur = conn.cursor()
    try:
        cur.execute("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS "
                    "WHERE TABLE_SCHEMA=%s AND TABLE_NAME=%s", (SF_SCHEMA, SAVED))
        return {r[0].upper() for r in cur.fetchall()}
    finally:
        cur.close()


def _needed_cols(cfg):
    """Every PHYSICAL D-Monthly snapshot column this recipe reads."""
    cols = list(_KEY_COLS) + list(cfg.get("needs") or [])
    cols += _MAX_TEXT + _MAX_NUM + _SUM_NUM + _DIVSUM_NUM
    for p, _rp in _FAMS:
        cols += [f"{p}_{s}" for s in _FAM_SUM + _FAM_MAX]
    seen, out = set(), []
    for c in cols:
        if c.upper() not in seen:
            seen.add(c.upper())
            out.append(c)
    return out


def _assert_saved_cols(conn, cfg):
    """Fail LOUDLY when the snapshot lacks a recipe column.

    The weekly siblings substitute 0/NULL for an absent column, which turns a stale snapshot into
    a report full of plausible-looking zeros. At month grain we refuse instead: a missing column
    means the D-Monthly plan must be re-run/re-saved so the snapshot table is widened."""
    have = _saved_col_set(conn)
    if not have:
        raise HTTPException(502, f"{cfg['tag']}: could not read the column list of "
                                 f"{SF_SCHEMA}.{SAVED} — does the D-Monthly saved table exist?")
    missing = [c for c in _needed_cols(cfg) if c.upper() not in have]
    if missing:
        logger.error("[%s] %s is missing %d recipe column(s): %s", cfg["slug"], SAVED,
                     len(missing), ", ".join(missing))
        raise HTTPException(
            502, f"{cfg['tag']}: {SAVED} is missing {len(missing)} column(s) this roll-up needs "
                 f"({', '.join(missing[:12])}{' …' if len(missing) > 12 else ''}). Re-run + save "
                 f"the D-Monthly plan so the snapshot is widened — reading them as zeros would "
                 f"produce a silently wrong report.")
    return have


# ══════════════════════════════════════════════════════════════════════════════
# filters
# ══════════════════════════════════════════════════════════════════════════════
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


# ══════════════════════════════════════════════════════════════════════════════
# the aggregation
# ══════════════════════════════════════════════════════════════════════════════
def _agg_core(conn, cfg, fy, months, filters=None, extra_where=""):
    """Build the WITH…SELECT that produces the rolled-up ST×FLR×<grain> rows for the picked
    fiscal MONTHS (no ORDER/LIMIT). Returns (sql_core, labels)."""
    _assert_saved_cols(conn, cfg)                  # every recipe column verified present
    grain, grain_sql = cfg["grain"], cfg["grain_sql"]

    _preds = [w for w in (_base_where(filters), (extra_where or "").strip()) if w]
    src = _saved_latest_src(fy, months, " AND ".join(_preds))

    # ── base: only the columns we need. `carried` are the dimensions projected verbatim (the
    # derived grain when there is one, plus SEG and DIV — DIV is needed for the per-DIV
    # ST_DIV_FIX two-stage aggregation, SEG for the GM/LS transform and the SEG display column).
    # Everything is A.-qualified: the budget join below brings its own FY / FY_MONTH / ST_CD /
    # MAJ_CAT, so a bare `FY_MONTH` would be an ambiguous-column compile error.
    carried = ([grain] if grain_sql else []) + [c for c in ("SEG", "DIV") if c != grain or not grain_sql]
    # THE GRAIN FLOOR IS THE *REVISED* FLOOR (REV_FLR), not the physical one.
    # The D-Monthly maj-cat plan is computed per REV_FLR — the 'NA' gates, every store×floor window
    # and the floor capacity a row is allocated against (ST_DIV_FIX / ST_FLR_FIX / ST_INSTALLED_FIX
    # / ST_C_ART_FIX / ST_B_SZ_FIX are all read for REV_FLR). Bucketing this roll-up by the physical
    # FLR would (a) never tie back to what was allocated to a floor, and (b) mix floors inside one
    # bucket: those capacity columns carry up as MAX (_MAX_NUM), so a FLR=1 bucket holding rows that
    # moved to floor 0 would take floor 0's larger capacity and inflate ST_FLR / REM_FIX and
    # ST-FLR BALANCE. Keying on REV_FLR makes each bucket single-floor, which fixes both at once and
    # is why _MAX_NUM / _DIVSUM_NUM need no change.
    # The emitted column keeps the name FLR on purpose: the stored …_PLAN tables use the display
    # labels as physical column names and the .xlsx templates map by header, so renaming it would
    # mean recreating three tables for no functional gain. The NVL falls back to the physical floor
    # for snapshot ROWS written before REV_FLR was populated (a missing COLUMN is caught earlier by
    # _needed_cols, which lists REV_FLR). The weekly siblings stay on the physical floor — D-Weekly
    # has no REV_FLR at all.
    base_cols = ["A.FY_YEAR AS FY_YEAR", "A.FY_MONTH AS FY_MONTH", "A.ST_CD AS ST_CD",
                 "NVL(NULLIF(LTRIM(RTRIM(A.REV_FLR)),''), NVL(A.FLR,'NA')) AS FLR"]
    for c in carried:
        base_cols.append(f"({grain_sql}) AS {grain}" if c == grain and grain_sql else f"A.{c} AS {c}")
    for c in _MAX_TEXT:
        if c in carried:
            continue
        base_cols.append(f"A.{c} AS {c}")
    for c in _MAX_NUM + _SUM_NUM + _DIVSUM_NUM:
        base_cols.append(f"NVL(A.{c},0) AS {c}")
    for p, _rp in _FAMS:
        for s in _FAM_SUM + _FAM_MAX:
            base_cols.append(f"NVL(A.{p}_{s},0) AS {p}_{s}")

    # ── display-budget (BGT FIX / BGT DISP-Q): NOT stored in the saved plan, so joined here per
    # maj-cat from the LONG MONTH master. Unlike D-Weekly's WIDE table (WK_1_BGT_FIX … WK_53_*,
    # picked with a 53-branch CASE) this is one row per ST_CD × MAJ_CAT × FY × FY_MONTH, so the
    # pick collapses to a plain equality join (same padded-key TRIM hardening + NVL(...,0) shape as
    # sf_monthly._report_spec). Additive per maj-cat → summed up to the grain. Missing table → 0.
    _fy_l = str(fy)
    _fy_in = f"'{_fy_l}','{_long_to_short_fy(_fy_l)}'"
    if _obj_exists(conn, MDB_TBL):
        db_join = (f"LEFT JOIN {MDB_TBL} DB ON TRIM(DB.ST_CD)=A.ST_CD AND TRIM(DB.MAJ_CAT)=A.MAJ_CAT "
                   f"AND TRIM(DB.FY) IN ({_fy_in}) AND UPPER(TRIM(DB.FY_MONTH))=A.FY_MONTH")
        _bgt_fix, _bgt_disp_q = "NVL(DB.BGT_FIX,0)", "NVL(DB.BGT_DISP_Q,0)"
    else:
        db_join, _bgt_fix, _bgt_disp_q = "", "0", "0"
    base_cols.append(f"{_bgt_fix} AS BGT_FIX")
    base_cols.append(f"{_bgt_disp_q} AS BGT_DISP_Q")
    base = f"SELECT {', '.join(base_cols)} FROM {src} A {db_join}"

    # Text/constant columns that are NOT group keys at either level. SEG is a group key only when
    # it IS the grain (the SEG level); elsewhere it is carried up as MAX.
    _key_dims = {grain, "DIV"}

    def _maxes():
        cols = [f"MAX({c}) AS {c}" for c in _MAX_TEXT if c not in _key_dims]
        cols += [f"MAX({c}) AS {c}" for c in _MAX_NUM]
        for p, _rp in _FAMS:
            cols += [f"MAX({p}_{s}) AS {p}_{s}" for s in _FAM_MAX]
        return cols

    def _sums():
        cols = [f"SUM({c}) AS {c}" for c in _SUM_NUM]
        cols += ["SUM(BGT_FIX) AS BGT_FIX", "SUM(BGT_DISP_Q) AS BGT_DISP_Q"]  # additive per maj-cat
        for p, _rp in _FAMS:
            cols += [f"SUM({p}_{s}) AS {p}_{s}" for s in _FAM_SUM]
        return cols

    # ── lvl1: group by …, <grain>, DIV (keeps DIV so ST_DIV_FIX aggregates per DIV) ──
    lvl1_keys = ["FY_YEAR", "FY_MONTH", "ST_CD", "FLR", grain, "DIV"]
    if grain == "DIV":                                       # defensive: never duplicate a key
        lvl1_keys = lvl1_keys[:-1]
    lvl1_cols = (lvl1_keys + _maxes()
                 + [f"MAX({c}) AS {c}" for c in _DIVSUM_NUM]  # constant per DIV → MAX
                 + _sums() + [f"COUNT(*) AS {_MC_CNT}"])      # maj-cat rows behind the group
    lvl1 = (f"SELECT {', '.join(lvl1_cols)} FROM base "
            f"GROUP BY {', '.join(lvl1_keys)}")

    # ── lvl2: collapse DIV. ST_DIV_FIX aggregates per cfg['divsum_agg'] (see module docstring);
    #    everything else SUM/MAX again. ──
    dagg = str(cfg["divsum_agg"]).upper()
    if dagg not in ("SUM", "MAX"):
        raise HTTPException(500, f"{cfg['tag']}: bad divsum_agg {cfg['divsum_agg']!r}")
    lvl2_keys = ["FY_YEAR", "FY_MONTH", "ST_CD", "FLR", grain]
    lvl2_cols = (lvl2_keys + ["MAX(DIV) AS DIV"] + _maxes()
                 + [f"{dagg}({c}) AS {c}" for c in _DIVSUM_NUM]
                 + _sums() + [f"SUM({_MC_CNT}) AS {_MC_CNT}"])   # NOT COUNT(*): that counts DIVs
    lvl2 = (f"SELECT {', '.join(lvl2_cols)} FROM lvl1 "
            f"GROUP BY {', '.join(lvl2_keys)}")

    # ── calc: recompute the ALGO ratio columns from the summed inputs ──
    calc_extra = []
    for p, _rp in _FAMS:
        # STR = STK_V / (SALE_V − GM_V)   (guarded, ≥0 denominator)
        calc_extra.append(
            f"NVL({p}_AVG_STK_V / NULLIF(CASE WHEN ({p}_AVG_SALE_V - {p}_AVG_GM_V) > 0 "
            f"THEN ({p}_AVG_SALE_V - {p}_AVG_GM_V) ELSE 0 END, 0), 0) AS {p}_STR_C")
        # GP-PSF at the grain = GM_V / (STK_BASE_FIX × APF);  ACH% = GP-PSF ÷ floor GP-PSF
        _achc = (f"NVL(({p}_AVG_GM_V / NULLIF({p}_STK_BASE_FIX * NULLIF(APF,0), 0)) "
                 f"/ NULLIF({p}_ST_FLR_GP_PSF, 0), 0)")
        calc_extra.append(f"{_achc} AS {p}_ACH_C")
        # revised fix (F_ST_FIX) = STK_BASE_FIX × ACH%
        calc_extra.append(f"({p}_STK_BASE_FIX * {_achc}) AS {p}_FFIX_C")
    calc = f"SELECT lvl2.*, {', '.join(calc_extra)} FROM lvl2"

    # ── final: labels + windowed AUTO_CONTRIBUTION / ST-FLR BALANCE + master/calendar joins ──
    has_m = _obj_exists(conn, M_TBL)
    if _obj_exists(conn, CAL_TBL):
        # MONTH_STRT / MONTH_END = the outer bounds of the month's WEEKS — two levels of
        # aggregation (week → month name + week start/end, then month → min/max), because a month
        # is not a single calendar row the way a week is. A week belongs to the month it STARTS in,
        # the same mapping sf_monthly / the D-Report Month filter use.
        cal = (f"LEFT JOIN (SELECT FY, MONTH_NM, MIN(WK_STRT) AS MONTH_STRT, MAX(WK_END) AS MONTH_END "
               f"FROM (SELECT FY, FY_FY_WK, UPPER(LEFT(MONTHNAME(MIN(FY_WK_ST_DT)),3)) AS MONTH_NM, "
               f"MIN(FY_WK_ST_DT) AS WK_STRT, MAX(FY_WK_END_DT) AS WK_END "
               f"FROM {CAL_TBL} GROUP BY FY, FY_FY_WK) W GROUP BY FY, MONTH_NM) B "
               f"ON B.MONTH_NM=C.FY_MONTH AND B.FY=CONCAT(LEFT(C.FY_YEAR,4),'-',RIGHT(C.FY_YEAR,2))")
        m_strt, m_end = "B.MONTH_STRT", "B.MONTH_END"
    else:
        cal, m_strt, m_end = "", "CAST(NULL AS DATE)", "CAST(NULL AS DATE)"
    m_join = f"LEFT JOIN {M_TBL} M ON M.ST_CD=C.ST_CD" if has_m else ""
    cluster = "M.CLUSTER" if has_m else "CAST(NULL AS VARCHAR)"
    rdc_cd = "M.RDC_CD" if has_m else "CAST(NULL AS VARCHAR)"
    rdc_nm = "M.RDC_NM" if has_m else "CAST(NULL AS VARCHAR)"
    ref_st = "M.REF_ST_CD" if has_m else "CAST(NULL AS VARCHAR)"
    status = "M.STATUS" if has_m else "CAST(NULL AS VARCHAR)"

    def col(expr, label):
        return f'{expr} AS "{label}"'

    sel = [
        # The ONLY period change vs the weekly siblings.
        col("C.FY_YEAR", "FY_YEAR"), col("C.FY_MONTH", "FY_MONTH"),
        col(m_strt, "MONTH_STRT"), col(m_end, "MONTH_END"),
        col("C.ST_CD", "ST_CD"), col("C.ST_NM", "ST_NM"),
        col(cluster, "CLUSTER"), col(rdc_cd, "RDC_CD"), col(rdc_nm, "RDC_NM"),
        col(ref_st, "REF_ST_CD"), col(status, "STATUS"),
        # DIV itself is NOT emitted — it is ambiguous once many divisions fold into one grain row
        # (MAX(DIV) would be an arbitrary representative); it is kept internally only to aggregate
        # ST-DIV FIX.
        col("C.FLR", "FLR"),
    ]
    sel += [col(e, l) for e, l in cfg["dim_cols"]]
    sel += [
        col("C.BK_FLD_STATUS", "BK_FLD_STATUS"),
        col("C.ST_FIX", "ST_FIX"), col("C.ST_AREA_SQ_FT", "ST_AREA_SQ_FT"),
        col("C.ST_INSTALLED_FIX", "ST-INSTALLED FIX"), col("C.ST_C_ART_FIX", "ST C-ART FIX"),
        col("C.ST_B_SZ_FIX", "ST B-SZ FIX"), col("C.ST_FLR_FIX", "ST_FLR / REM_FIX"),
        col("C.APF", "APF"), col("C.DIMAPUR_MODEL_STORES", "DIMAPUR MODEL STORES"),
        col("C.FINAL_NAT_MODEL", "FINAL NAT MODEL"), col("C.ST_DIV_FIX", "ST-DIV FIX"),
    ]
    # INT FIX-3, summed bottom-up from the maj-cat rows. REV-Division only, on request; the slot
    # mirrors the maj-cat report, where INT FIX-3 sits between ST-DIV FIX and the model columns.
    # To surface it on Segment / REV-Subdivision too, drop the slug test.
    if cfg["slug"] == "month_flr_rev_division":
        sel.append(col("C.INT_FIX_3", "INT FIX-3"))
    sel += [
        col("C.FINAL_ST_MODEL_FIX", "FINAL_ST_MODEL_FIX"),
        # REV NAT FIX — summed bottom-up from the maj-cat rows, on every level. Slot mirrors the
        # maj-cat report, where it sits just after FINAL_ST_MODEL_FIX.
        col("C.REV_NAT_FIX", "REV NAT FIX"),
        # MODEL STK QTY — bottom-up sum of the maj-cat products, on every level. Sits right after
        # REV NAT FIX, same as in the maj-cat report.
        col("C.MODEL_STK_QTY", "MODEL STK QTY"),
        # ST-FLR BALANCE = ST_FLR / REM_FIX - SUM(REV NAT FIX ROUNDOFF) over STORE x FLOOR, the
        # same definition the maj-cat plan now uses at month grain (it used to subtract
        # FINAL_ST_MODEL_FIX). C.FLR here IS the revised floor (aliased from REV_FLR in base_cols),
        # so this partition matches the plan's (ST_CD, REV_FLR) window and the two agree row for row.
        col("(C.ST_FLR_FIX - SUM(C.REV_NAT_FIX_ROUNDOFF) OVER (PARTITION BY C.ST_CD, C.FLR))", "ST-FLR BALANCE"),
    ]
    for p, rp in _FAMS:
        sel += [
            # the AVG_* measures: pooled through lvl1/lvl2, divided here — see _FAM_AVG_OUT
            *[col(f"NVL(C.{p}_{s} / NULLIF(C.{_MC_CNT},0),0)", f"{rp}_{s}") for s in _FAM_AVG_OUT],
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


def _qa(name):
    return '"' + str(name).replace('"', '""') + '"'


def _cleanup_bg(path):
    from starlette.background import BackgroundTask

    def _rm():
        try:
            os.unlink(path)
        except Exception:
            pass
    return BackgroundTask(_rm)


# ── request models (shared by all three routers) ────────────────────────────────
class ResultReq(BaseModel):
    fy: str
    months: Optional[list] = None
    weeks: Optional[list] = None          # accepted alias: a month-picker page may POST `weeks`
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
    """Validated fiscal months for one request. `months` wins; `weeks` is accepted as an alias so
    the generic frontend page can keep POSTing its existing field name."""
    return _months_arg(req.months if req.months else req.weeks)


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


# ══════════════════════════════════════════════════════════════════════════════
# the factory
# ══════════════════════════════════════════════════════════════════════════════
def make_month_rollup_router(cfg):
    """One APIRouter for one month roll-up level. Route names match the weekly siblings exactly
    (/params, /result, /result-export, /result-export-xlsx, /result-split-export + the three
    sf_rollup_store.mount adds), so the generic frontend page is reusable as-is."""
    router = APIRouter()
    tag, stem, grain = cfg["tag"], cfg["stem"], cfg["grain"]

    live_order = f"ORDER BY {_month_order('C.')}, C.ST_CD, C.FLR, C.{grain}"
    table_order = (f"ORDER BY DECODE(C.{_qa('FY_MONTH')},"
                   + ",".join(f"'{m}',{i + 1}" for i, m in enumerate(FY_MONTHS))
                   + f",99), C.{_qa('ST_CD')}, C.{_qa('FLR')}, C.{_qa(cfg['grain_label'])}")

    # Generate & store. `key="month"` → one stored row set per FY_MONTH; `input="month"` → the
    # REQUEST supplies months directly (no week→month derivation). See sf_rollup_store.py. The
    # stored table is built from the query's own result metadata on the first Generate.
    store = _store.RollupStore(
        slug=cfg["slug"], label=cfg["label"], table=cfg["table"],
        live=lambda conn, fy, months, filters, extra_where, view: _agg_core(
            conn, cfg, fy, months, filters=filters, extra_where=extra_where),
        live_order=live_order, table_order=table_order, key="month", input="month")
    _store.mount(router, store)

    def _resolve(conn, req, extra_where=""):
        """Live aggregation or a read of the generated table, per req.source (sf_rollup_store)."""
        return store.resolve(conn, req.fy, _req_months(req), filters=req.filters,
                             extra_where=extra_where, source=req.source)

    def _need_core(R):
        if R.not_generated:
            raise HTTPException(400, R.meta.get("reason") or "nothing generated for this selection")
        return R

    # ── routes ──────────────────────────────────────────────────────────────────
    @router.get("/params")
    def params():
        return _sf_params()

    @router.post("/result")
    def result(req: ResultReq):
        if not req.fy:
            raise HTTPException(400, "fy is required")
        if not _req_months(req):
            raise HTTPException(400, "pick at least one month")
        limit = max(1, min(int(req.limit or 2000), 5000))
        page = max(1, int(req.page or 1))
        offset = (page - 1) * limit
        conn = get_sf_connection()
        try:
            R = _resolve(conn, req)
            if R.not_generated:
                return {"columns": R.labels, "rows": [], "total": 0, "page": page, "shown": 0,
                        **R.meta, **store.provenance(conn, req.fy)}
            cur = conn.cursor()
            cur.execute(f"{R.core} {R.order} LIMIT {limit} OFFSET {offset}")
            rows = [list(r) for r in cur.fetchall()]
            total = cur.execute(f"SELECT COUNT(*) FROM ({R.core}) t").fetchone()[0]
            meta = dict(R.meta)
            if R.from_table:
                meta.update(store.provenance(conn, req.fy, R.where))
        except HTTPException:
            raise
        except Exception as e:
            raise HTTPException(502, f"{tag} result failed: {e}")
        finally:
            conn.close()
        return {"columns": R.labels, "rows": rows, "total": total, "page": page,
                "shown": len(rows), **meta}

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
        fn = f"{stem}_plan_{req.fy}.csv"
        return StreamingResponse(_stream_csv(sql)(), media_type="text/csv",
                                 headers={"Content-Disposition": f'attachment; filename="{fn}"'})

    @router.post("/result-export-xlsx")
    def result_export_xlsx(req: ExportReq):
        if not req.fy:
            raise HTTPException(400, "fy is required")
        from openpyxl import Workbook
        conn = get_sf_connection()
        tmp = tempfile.NamedTemporaryFile(prefix=f"{stem}_", suffix=".xlsx", delete=False)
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
            raise HTTPException(502, f"{tag} xlsx failed: {e}")
        finally:
            conn.close()
        fn = f"{stem}_plan_{req.fy}.xlsx"
        return FileResponse(tmp.name, filename=fn,
                            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                            background=_cleanup_bg(tmp.name))

    @router.post("/result-split-export")
    def result_split_export(req: ExportReq):
        """ZIP of one CSV per RDC (split_dim='rdc') or per CLUSTER (split_dim='cluster')."""
        if not req.fy:
            raise HTTPException(400, "fy is required")
        dim = (req.split_dim or "rdc").lower()
        split_col = "RDC_CD" if dim == "rdc" else "CLUSTER"
        conn = get_sf_connection()
        tmp = tempfile.NamedTemporaryFile(prefix=f"{stem}_{dim}_", suffix=".zip", delete=False)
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
                    zf.writestr(f"{stem}_{dim}_{safe}_{req.fy}.csv", buf.getvalue())
        except HTTPException:
            raise
        except Exception as e:
            raise HTTPException(502, f"{tag} split failed: {e}")
        finally:
            conn.close()
        fn = f"{stem}_{dim}_split_{req.fy}.zip"
        return FileResponse(tmp.name, filename=fn, media_type="application/zip",
                            background=_cleanup_bg(tmp.name))

    router.rollup_store = store       # handy for tests / a future cross-level summary endpoint
    router.rollup_cfg = cfg
    return router


# ── the three routers (mounted by main.py) ──────────────────────────────────────
router_seg = make_month_rollup_router(CFG_SEG)                    # /sf-month-flr-segment
router_revdiv = make_month_rollup_router(CFG_REV_DIV)             # /sf-month-flr-rev-division
router_revsubdiv = make_month_rollup_router(CFG_REV_SUB_DIV)      # /sf-month-flr-rev-subdivision
