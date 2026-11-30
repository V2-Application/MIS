"""
aks_sublevel_month.py — AKASH SIR MODULE : Sub-Level Plan for the MONTHLY SALE PLAN
and the MONTHLY SPACE PLAN.

AKS twin of ``sf_sublevel_month.py`` (Snowflake D-Monthly — Sub-Level Plan). Same
idea, same two-tab shape, same contribution masters; two different plans underneath:

  module  page                      source                                 period key
  ------  ------------------------  -------------------------------------  ------------
  sale    Sale Plan > Monthly Plan  AKS_GOLD.GLD_MONTH_PLAN_RESULT,        FY + FY_MONTH
          > Sub-Level Plan          ONE saved session (newest for the FY,
                                    the same rule as VW_MONTH_PLAN_LIVE)
  space   Space Plan >              AKS_GOLD.SPACE_PLAN_<period>_<stamp>,  PLAN_MONTH
          Sub-Level Plan            the LATEST ACCEPTED save per month
                                    (the rule VW_SP_INITIAL_DISP_Q uses)

────────────────────────────────────────────────────────────────────────────────
THE CONTRIBUTION MASTERS ARE THE EXISTING ONES. NO NEW UPLOADERS.
────────────────────────────────────────────────────────────────────────────────
User decision, 2026-09-12: use the contribution table AS IS — the same eight
``V2RETAIL.BRONZE.ST_MAJ_CAT_<SUB>_CONT`` tables the D-Weekly and D-Monthly
Sub-Level pages already read, joined ST_CD + MAJ_CAT exactly as
``sf_sublevel_month`` joins them, with the automatic company-level fallback for a
table that carries no real stores (CLR is 5,164 rows, all ST_CD='CO').

That is sound for the same reason it is sound there, and the reason is worth
keeping written down: ``ST_MAJ_CAT_<SUB>_CONT`` is PERIOD-LESS and PLAN-LESS. Its
only columns are ST_CD / MAJ_CAT / SUB_VALUE / CONT — no FY, no week, no month, no
session, nothing that ties it to one engine's output. A contribution mix is a
property of a store x maj-cat, so the SAME master serves the D-Monthly plan, the
AKS month plan and the AKS space plan without a single new upload tab, and the
slugs/labels below are IMPORTED from sf_sublevel_month rather than re-typed so the
three pages cannot drift into two vocabularies.

``LEVELS`` here only re-qualifies those names to ``V2RETAIL.BRONZE.*``: the AKS
connection's default schema is AKS_SILVER, where an unqualified ST_MAJ_CAT_*_CONT
does not exist.

────────────────────────────────────────────────────────────────────────────────
WHAT IS MULTIPLIED BY CONT% AND WHAT IS NOT
────────────────────────────────────────────────────────────────────────────────
Also a user decision, and deliberately NARROW on both pages:

  sale   x CONT : PLAN_QTY/VAL, DISP_VALUE, BGT_SALE_AVG_QTY/VAL, SALE_WITH_STR_Q/V,
                  INTIAL_SALE_Q/V, RETAIL_FINAL_Q/V, WO_STR_FINAL_Q/V,
                  WITH_STR_FINAL_Q/V
         as-is  : ASP / AREA / PSF / AVG_MIX_* / every *_GR_PCT, and the whole
                  B1..B4 + LYSP reference block
  space  x CONT : "INITIAL DISP-Q", "FINAL DISP QTY"
         as-is  : everything else carried (densities, areas, fixtures, budgets)

A RATE IS NEVER DISTRIBUTED. ASP, PSF, every density and every GR% / ACH% is a
ratio; splitting a ratio by a share produces a number that means nothing and
re-sums to nonsense. Only quantities and values are split, and those re-sum to the
maj-cat total because CONT sums to 1 per store x maj-cat. They come out
FRACTIONAL on purpose — 264 disp-q x 62.6% = 165.264, not 165: the sub-level split
is a share of an allocation already made, not a second rounding pass.

Each distributed measure is carried TWICE: ``BASE_<X>`` is the untouched store x
maj-cat figure and ``<X>`` is the share, so a sub-level row can always be read
against the total it came out of (same convention as sf_sublevel_month's BASE_*).

THE SPACE PLAN ROW IS NOT CARRIED IN FULL. A per-save table is 169 columns wide,
most of them intermediate allocation working (the P1/P2/P3 sort + ALGO chain). The
curated set below keeps every identity, density, fixture and budget column a reader
needs; SAVE_ID + SOURCE_TABLE are stored on every row, so the full 169-column
original is one join away when someone wants more.

────────────────────────────────────────────────────────────────────────────────
GENERATE
────────────────────────────────────────────────────────────────────────────────
Each sub-level writes into its OWN table — ``GLD_MONTH_PLAN_SUB_<DIM>`` /
``GLD_SP_PLAN_SUB_<DIM>`` in AKS_GOLD — as DELETE (this period) + INSERT ... SELECT,
so re-running one month replaces that month in place and leaves the rest alone. The
whole distribution happens inside Snowflake; no plan row ever crosses the wire.
Runs as a background job, one level at a time, because every AKS warehouse is Small
with max_cluster_count=1 and parallel levels would only queue
(see ref_aks_wh_queueing).

Report View reads back what Generate wrote — no re-join, no re-compute — exactly
like the D-Monthly page. There is no SESSION_ID snapshot path; that one is dead in
the D-Monthly UI and is not reproduced here.
"""
from __future__ import annotations

import logging
import re
import threading
import time
import uuid
from datetime import datetime
from typing import Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .. import sfdb
# Slugs, labels and the company-level store code come from the D-Monthly page — ONE
# vocabulary for the sub-levels across every module that distributes by CONT%.
from .sf_sublevel_month import LEVELS as _SF_LEVELS, CO_CODE
from .sf_gandola import _q, _stream_csv

logger = logging.getLogger(__name__)

DB = "V2RETAIL"
GOLD = f"{DB}.AKS_GOLD"
OPS = f"{DB}.AKS_OPS"
SILVER = f"{DB}.AKS_SILVER"
CONT_SCHEMA = f"{DB}.BRONZE"

# slug -> (fully-qualified contribution table, display label). Names, not a copy: the
# only change from sf_sublevel_month.LEVELS is the schema qualification.
LEVELS = {k: (f"{CONT_SCHEMA}.{t.split('.')[-1]}", lbl) for k, (t, lbl) in _SF_LEVELS.items()}

# slug -> physical table-name fragment, e.g. 'fabric_2' -> 'FABRIC_2'. The output table
# is <prefix>_<DIM>, so the eight outputs line up 1:1 with the eight masters.
_DIM = {k: t.split(".")[-1][len("ST_MAJ_CAT_"):-len("_CONT")] for k, (t, _l) in LEVELS.items()}

_FY_RE = re.compile(r"^\d{4}-\d{2,4}$")
_SESSION_RE = re.compile(r"^[0-9A-Za-z._\-]{1,60}$")
# Per-save Space Plan tables are engine-generated, never typed by a user, but they are
# interpolated into SQL — checked, not trusted. Identical to SP_TABLE_RE in
# planning-service/src/routes/akash/spacePlan.js and src/db/spInitialDispQ.js.
_SP_TABLE_RE = re.compile(r"^SPACE_PLAN_[0-9A-Za-z_]+$")
# Values accepted inside a filter IN-list. Anything else is dropped rather than escaped:
# a filter is a convenience, and a silently-dropped odd value beats an injection surface.
_FILT_SAFE = re.compile(r"^[A-Za-z0-9 _\-/&.()+',]{1,120}$")

# CURRENT_TIMESTAMP() is the Snowflake account timezone (~12.5 h behind IST) and the UI
# prints the NTZ string as-is, so stamp IST wall-clock — see ref_aks_run_clock_split.
_GEN_NOW = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ"
_GEN_EXTRA = [("GENERATED_BY", "VARCHAR(100)"), ("GENERATED_AT", "TIMESTAMP_NTZ")]

# Generate is real compute and takes sfdb's COMPUTE_WH default; the dropdown and grid
# reads are interactive and go to the extra-small one.
WH_READ = "AKS_WH_XS"


def fiscal_month_order(alias=""):
    """Fiscal position of a CALENDAR month number, for ORDER BY.

    ``GLD_MONTH_PLAN_RESULT.FY_MONTH`` is a calendar month (9 = Sep), not an index
    into the fiscal year, and this module's sale plan runs APR -> MAR. So an
    ``ORDER BY FY_MONTH`` puts Jan-27, Feb-27, Mar-27 BEFORE Sep-26 inside one FY —
    a report that reads as if the year ran backwards. MOD(m + 8, 12) maps
    APR(4)->0 ... MAR(3)->11, which is the order a planner expects.

    (Not the same as the TRF module's slot convention, whose fiscal year starts in
    JUNE — that one indexes contribution slots M0..M11, and the two must not be
    confused. See ref_aks_cont_folder_sublevel.)"""
    return f"MOD({alias}FY_MONTH + 8, 12)"


# ══════════════════════════════════════════════════════════════════════════════
# Column-spec builders
#   out  — physical column on the generated table
#   disp — grid / CSV header (None on SUB_VALUE: it becomes the level's own label)
#   typ  — Snowflake type
#   expr — (alias, cont) -> SQL, so ONE spec drives the live preview SELECT, the
#          Generate INSERT and the Report View read.
# ══════════════════════════════════════════════════════════════════════════════
def _qi(name):
    """Quote a source identifier. The Space Plan save tables carry column names with
    spaces, hyphens, % and parentheses ("FINAL FIX (R-OFF)"), so nothing is ever bare."""
    return '"' + str(name).replace('"', '""') + '"'


def _col(out, disp, typ, expr):
    return {"out": out, "disp": disp, "typ": typ, "expr": expr}


def T(out, src=None, disp=None, typ="VARCHAR(200)"):
    """Text / date / dimension column, carried verbatim."""
    s = src or out
    return _col(out, disp or out, typ, lambda a, _c, s=s: f"{a}.{_qi(s)}")


def N(out, src=None, disp=None, typ="NUMBER(18,4)"):
    """Numeric carried AS-IS — a rate, a capacity or a reference figure. Never split."""
    s = src or out
    return _col(out, disp or out, typ, lambda a, _c, s=s: f"NVL({a}.{_qi(s)},0)")


def D(out, src=None, disp=None, typ="NUMBER(18,4)"):
    """Numeric DISTRIBUTED — multiplied by this sub-value's CONT%."""
    s = src or out
    return _col(out, disp or out, typ, lambda a, c, s=s: f"NVL({a}.{_qi(s)},0)*{c}")


def E(out, sql, disp=None, typ="VARCHAR(200)"):
    """Literal or computed expression (period stamps, provenance, SUB_LEVEL)."""
    return _col(out, disp or out, typ, lambda _a, _c, sql=sql: sql)


def _dist(out, src=None, disp=None):
    """A measure the user asked to split: BASE_<X> (untouched) + <X> (x CONT).
    Emitted as a PAIR so every share can be read against its own total."""
    s = src or out
    d = disp or out
    return [N(f"BASE_{out}", s, f"BASE {d}"), D(out, s, d)]


def _sub_head(label):
    """The three columns every sub-level row starts from, whatever the module."""
    return [
        E("SUB_LEVEL", _q(label), "SUB_LEVEL", "VARCHAR(40)"),
        _col("SUB_VALUE", None, "VARCHAR(200)", lambda _a, _c: "C.SUB_VALUE"),
        _col("CONT_PCT", "CONT%", "NUMBER(18,10)", lambda _a, c: c),
    ]


# ══════════════════════════════════════════════════════════════════════════════
# MONTHLY SALE PLAN — columns
# ══════════════════════════════════════════════════════════════════════════════
def _b_block(n):
    """One budget block's reference columns (B1..B4). Carried AS-IS, every one of them:
    they describe the store x maj-cat's own history and growth, not a quantity that
    belongs to a sub-value."""
    return [
        N(f"B{n}_LYSP_QTY"), N(f"B{n}_LYSP_VAL"),
        N(f"B{n}_ACT_QTY"), N(f"B{n}_ACT_VAL"), N(f"B{n}_ACT_GM"),
        N(f"REV_B{n}_ACT_QTY"), N(f"B{n}_SALE_Q"),
        N(f"B{n}_GR_PCT"), N(f"B{n}_VAL_GR_PCT"), N(f"B{n}_INTERNAL_GR"),
        N(f"B{n}_LYSP_STK_Q"), N(f"B{n}_LYSP_STK_V"),
    ]


def _sale_cols(_ctx, label):
    cols = [
        # ── keys / identity ────────────────────────────────────────────────────
        T("FY", typ="VARCHAR(20)"),
        N("FY_MONTH", typ="NUMBER(10,0)"),
        T("MONTH_NAME", typ="VARCHAR(20)"),
        T("MONTH_YEAR", typ="VARCHAR(20)"),
        T("SESSION_ID", typ="VARCHAR(50)"),
        T("ST_CD", typ="VARCHAR(10)"),
        T("ST_NM", typ="VARCHAR(100)"),
        T("ST_OP_DATE", typ="DATE"),
        T("STORE_STATUS", typ="VARCHAR(10)"),
        T("STAT", typ="VARCHAR(20)"),
        T("STATE", typ="VARCHAR(100)"),
        T("MAJ_CAT", typ="VARCHAR(100)"),
        T("SEG", typ="VARCHAR(50)"),
        T("DIV_CAT", typ="VARCHAR(50)"),
        T("SUB_DIV", typ="VARCHAR(50)"),
        T("SSN", typ="VARCHAR(10)"),
        T("REF_GRP_NEW", typ="VARCHAR(50)"),
        T("REF_GRP_OLD", typ="VARCHAR(50)"),
        *_sub_head(label),
        # ── carried AS-IS ──────────────────────────────────────────────────────
        # Rates and store-side attributes: ASP is a price, PSF is value per sq ft,
        # AREA is the store's own. Splitting any of them by a share is meaningless.
        N("ASP"), N("AREA"), N("PSF"),
        N("AVG_MIX_VAL"), N("AVG_MIX_CNT_PCT"),
        N("BGT_RXL"), N("LYSP_RXL"), N("MIN_RXL_GR_QTY"),
        N("LYSP_SALE_Q"), N("LYSP_SALE_V"), N("LYSP_GM_VAL"),
        N("MIN_LYSP_QTY"), N("MIN_LYSP_VAL"),
        N("REV_LYSP_QTY1"), N("REV_LYSP_QTY2"),
    ]
    for n in (1, 2, 3, 4):
        cols.extend(_b_block(n))
    # ── DISTRIBUTED (x CONT) — the final sale family, each with its BASE twin ───
    for out in ("PLAN_QTY", "PLAN_VAL", "DISP_VALUE",
                "BGT_SALE_AVG_QTY", "BGT_SALE_AVG_VAL",
                "SALE_WITH_STR_Q", "SALE_WITH_STR_V",
                "INTIAL_SALE_Q", "INTIAL_SALE_V",
                "RETAIL_FINAL_Q", "RETAIL_FINAL_V",
                "WO_STR_FINAL_Q", "WO_STR_FINAL_V",
                "WITH_STR_FINAL_Q", "WITH_STR_FINAL_V"):
        cols.extend(_dist(out))
    return cols


# ══════════════════════════════════════════════════════════════════════════════
# MONTHLY SPACE PLAN — columns
# ══════════════════════════════════════════════════════════════════════════════
def _space_cols(ctx, label):
    """ctx carries the per-month literals: the save this month resolved to. They are
    stamped onto every row so a reader can get back to the full 169-column original."""
    pm = _q(ctx.get("plan_month") or "")
    sid = str(int(ctx.get("save_id") or 0))
    src = _q(ctx.get("table") or "")
    return [
        # ── keys / provenance ─────────────────────────────────────────────────
        E("PLAN_MONTH", pm, "PLAN_MONTH", "VARCHAR(20)"),
        T("PLAN_DT", typ="DATE"),
        E("SAVE_ID", sid, "SAVE_ID", "NUMBER(19,0)"),
        E("SOURCE_TABLE", src, "SOURCE_TABLE", "VARCHAR(128)"),
        # ── identity ──────────────────────────────────────────────────────────
        T("ST_CD", typ="VARCHAR(10)"),
        T("ST_NM", typ="VARCHAR(200)"),
        T("ST_OP_DATE", typ="DATE"),
        T("FL", typ="VARCHAR(50)"),
        T("STAT", typ="VARCHAR(50)"),
        T("STATE", typ="VARCHAR(100)"),
        T("SEG", typ="VARCHAR(50)"),
        T("MODEL_STATUS", typ="VARCHAR(50)"),
        T("DIV", typ="VARCHAR(100)"),
        T("REV_DIV", "REV DIV", "REV DIV", "VARCHAR(100)"),
        T("SUB_DIV", typ="VARCHAR(100)"),
        T("REV_SUB_DIV", "REV SUB-DIV", "REV SUB-DIV", "VARCHAR(100)"),
        T("MAJ_CAT", typ="VARCHAR(100)"),
        T("SSN", typ="VARCHAR(50)"),
        T("MAJ_CAT_ST", typ="VARCHAR(100)"),
        T("BOOK_FOLD_CAT", typ="VARCHAR(100)"),
        T("HIGH_ROI_CAT", typ="VARCHAR(100)"),
        *_sub_head(label),
        # ── carried AS-IS: capacity, densities, fixtures, budgets ─────────────
        # Every one of these describes the store x floor x maj-cat row itself. The
        # fixture columns in particular are an allocation the whole maj-cat row won,
        # and the densities are stock-per-fixture rates — neither is divided by a
        # share. They repeat unchanged on every sub-value, like BASE_* does.
        N("INSTALLED_FIX"), N("FL_AREA"), N("ST_AREA"), N("ST_TTL_FIX"), N("APF"),
        N("MIN_FIX"), N("MAX_FIX"), N("MAX_FIX_REV", "Max Fix REV", "Max Fix REV"),
        N("ACP"), N("ASP"),
        N("DENSITY_7FT"), N("BOOK_FOLD_DENSITY"),
        N("FINAL_DENSITY", "FINAL DENSITY", "FINAL DENSITY"),
        N("ACC_DENSITY"),
        N("PER_FIX_STK_PSF", "PER FIX STK-PSF", "PER FIX STK-PSF"),
        N("NAT_MODEL", "NAT MODEL", "NAT MODEL"),
        N("NAT_MODEL_VAL"), N("DIMAPUR_MODEL"),
        N("MODEL_PCT", "MODEL %", "MODEL %"),
        N("STORE_FINAL_ROFF_MODEL"), N("STORE_FLOOR_BALANCE"),
        N("ALGO_FIX", "ALGO FIX", "ALGO FIX"),
        N("FINAL_ALGO_FIX", "FINAL ALGO FIX", "FINAL ALGO FIX"),
        N("FINAL_ALGO_FIX_ROFF", "FINAL ALGO FIX (ROFF)", "FINAL ALGO FIX (ROFF)"),
        N("FINAL_FIX_INT", "FINAL FIX-INT", "FINAL FIX-INT"),
        N("FINAL_FIX_ROFF", "FINAL FIX (R-OFF)", "FINAL FIX (R-OFF)"),
        N("FINAL_FIX_WITH_INC_PUR", "FINAL FIX WITH INC (PUR)", "FINAL FIX WITH INC (PUR)"),
        N("ST_FLR_BAL", "ST-FLR BAL", "ST-FLR BAL"),
        N("BGT_CUR_MNTH_SALE_Q"), N("BGT_NEXT_MNTH_SALE_Q"), N("BGT_NEXT1_MNTH_SALE_Q"),
        N("NEXT_4_TTL_BGT_SALE_BGT_Q"),
        N("BGT_FLR_ACH_PCT", "BGT FLR ACH%", "BGT FLR ACH%"),
        N("BGT_STR_PUR", "BGT STR PUR", "BGT STR PUR"),
        N("INITIAL_DENSITY_CONS_PCT", "INITIAL DENSITY CONS%", "INITIAL DENSITY CONS%"),
        N("FINAL_DENSITY_CONS_PCT", "FINAL DENSITY CONS%", "FINAL DENSITY CONS%"),
        N("DISP_PCT_OF_NM_SALES", "DISP% OF NM SALES", "DISP% OF NM SALES"),
        # ── DISTRIBUTED (x CONT) — the two display quantities, with BASE twins ──
        *_dist("INITIAL_DISP_Q", "INITIAL DISP-Q", "INITIAL DISP-Q"),
        *_dist("FINAL_DISP_QTY", "FINAL DISP QTY", "FINAL DISP QTY"),
    ]


# ══════════════════════════════════════════════════════════════════════════════
# Module specs
# ══════════════════════════════════════════════════════════════════════════════
SALE = {
    "key": "sale",
    "title": "Monthly Sale Plan",
    "out_prefix": f"{GOLD}.GLD_MONTH_PLAN_SUB",
    "period_col": "FY_MONTH",
    "period_label": "month",
    "cols": _sale_cols,
    "order": lambda a: f"{fiscal_month_order(a)}, {a}ST_CD, {a}MAJ_CAT, {a}SUB_VALUE",
    # filter key -> output column. Same names on the source and the generated table,
    # so ONE map serves the live preview and the Report View read.
    "filters": {"stores": "ST_CD", "maj_cats": "MAJ_CAT", "segs": "SEG",
                "divs": "DIV_CAT", "sub_divs": "SUB_DIV", "ssns": "SSN"},
    # The measure a coverage shortfall is reported against — the headline final.
    "coverage_measure": "WITH_STR_FINAL_Q",
}

SPACE = {
    "key": "space",
    "title": "Monthly Space Plan",
    "out_prefix": f"{GOLD}.GLD_SP_PLAN_SUB",
    "period_col": "PLAN_MONTH",
    "period_label": "plan month",
    "cols": _space_cols,
    "order": lambda a: f"{a}PLAN_DT, {a}ST_CD, {a}MAJ_CAT, {a}SUB_VALUE",
    "filters": {"stores": "ST_CD", "maj_cats": "MAJ_CAT", "segs": "SEG",
                "divs": "DIV", "sub_divs": "SUB_DIV", "floors": "FL", "ssns": "SSN"},
    "coverage_measure": "INITIAL DISP-Q",
}


def out_table(spec, level):
    _cfg(level)
    return f"{spec['out_prefix']}_{_DIM[level]}"


def _cfg(level):
    cfg = LEVELS.get(str(level or "").strip().lower())
    if not cfg:
        raise HTTPException(400, f"Unknown sub-level '{level}'. Valid: {', '.join(LEVELS)}")
    return cfg


def _qa(label):
    return '"' + str(label).replace('"', '""') + '"'


def _sub_header(spec, label):
    """Grid/CSV header for SUB_VALUE = the level's label — except when that label
    collides with a dimension column this module already prints (SEG does on both
    pages), which would give the grid two same-named columns."""
    taken = {c["disp"] for c in spec["cols"]({}, label) if c["disp"]}
    return f"{label} (SUB-LEVEL)" if label in taken else label


def _labels(spec, level):
    _t, label = _cfg(level)
    sub = _sub_header(spec, label)
    return [(c["disp"] if c["disp"] is not None else sub) for c in spec["cols"]({}, label)]


# ══════════════════════════════════════════════════════════════════════════════
# Contribution join — mirrors sf_sublevel_month._cont_mode / _cont_join, on sfdb
# ══════════════════════════════════════════════════════════════════════════════
def _cont_mode(tbl, conn=None):
    """'store' if the contribution table holds real per-store rows, else 'co' (a
    company-level-only table, i.e. a national mix). Detected per TABLE, never
    hard-coded per level, and never per row: a level with mostly per-store data does
    NOT gap-fill from CO."""
    try:
        n = sfdb.scalar(
            f"SELECT COUNT(*) FROM (SELECT 1 FROM {tbl} WHERE TRIM(ST_CD)<>{_q(CO_CODE)} LIMIT 1)",
            conn=conn, warehouse=WH_READ)
        if n:
            return "store"
        n = sfdb.scalar(
            f"SELECT COUNT(*) FROM (SELECT 1 FROM {tbl} WHERE TRIM(ST_CD)={_q(CO_CODE)} LIMIT 1)",
            conn=conn, warehouse=WH_READ)
        return "co" if n else "store"          # empty table -> nothing to fall back to
    except Exception:
        return "store"


def _cont_join(tbl, alias, conn=None):
    """The CONT join: per-store, or company-level-applied-to-every-store."""
    if _cont_mode(tbl, conn) == "co":
        return f"JOIN {tbl} C ON TRIM(C.ST_CD)={_q(CO_CODE)} AND TRIM(C.MAJ_CAT)={alias}.MAJ_CAT"
    return f"JOIN {tbl} C ON TRIM(C.ST_CD)={alias}.ST_CD AND TRIM(C.MAJ_CAT)={alias}.MAJ_CAT"


# ══════════════════════════════════════════════════════════════════════════════
# Validation — every literal below is inlined into SQL, so none of it is trusted
# ══════════════════════════════════════════════════════════════════════════════
def _fy_arg(fy):
    s = str(fy or "").strip()
    if not _FY_RE.match(s):
        raise HTTPException(400, f"fy must look like 2026-27 or 2026-2027 (got '{fy}')")
    return s


def _in_list(vals):
    return ", ".join(_q(v) for v in vals)


def _filter_sql(spec, filters, alias):
    """Optional dimension filters. Values that do not match _FILT_SAFE are DROPPED
    (not escaped) — a filter is a convenience, not a place to be clever."""
    out = ""
    for key, col in spec["filters"].items():
        raw = (filters or {}).get(key)
        vals = [str(v).strip() for v in (raw or []) if str(v).strip() and _FILT_SAFE.match(str(v).strip())]
        if vals:
            out += f" AND UPPER(TRIM({alias}.{_qi(col)})) IN ({_in_list([v.upper() for v in vals])})"
    return out


def _levels_of(req):
    raw = [str(x).strip().lower() for x in (req.levels or []) if str(x).strip()]
    if not raw and req.level:
        raw = [str(req.level).strip().lower()]
    if not raw:
        raise HTTPException(400, "level (or levels) is required")
    if "all" in raw:
        return list(LEVELS)
    for k in raw:
        _cfg(k)
    return list(dict.fromkeys(raw))


# ══════════════════════════════════════════════════════════════════════════════
# Source resolution — the ONE place each module decides which plan it distributes
# ══════════════════════════════════════════════════════════════════════════════
def _sale_session(fy, session_id=None, conn=None):
    """The saved session to distribute. Default = the NEWEST saved session for the FY,
    which is exactly the rule AKS_GOLD.VW_MONTH_PLAN_LIVE uses, so the sub-level plan
    and Month Plan Live are always looking at the same numbers. An explicit session_id
    is honoured but still has to exist in the log — it is inlined into SQL."""
    fy = _fy_arg(fy)
    if session_id:
        sid = str(session_id).strip()
        if not _SESSION_RE.match(sid):
            raise HTTPException(400, f"invalid session_id '{session_id}'")
        row = sfdb.query_one(
            f"SELECT SESSION_ID, FY, SAVED_AT, SAVED_BY, STATUS, MONTHS FROM {OPS}.MONTH_PLAN_SAVE_LOG "
            f"WHERE SESSION_ID={_q(sid)}", conn=conn, warehouse=WH_READ)
        if not row:
            raise HTTPException(404, f"session {sid} is not in MONTH_PLAN_SAVE_LOG")
    else:
        row = sfdb.query_one(
            f"SELECT SESSION_ID, FY, SAVED_AT, SAVED_BY, STATUS, MONTHS FROM {OPS}.MONTH_PLAN_SAVE_LOG "
            f"WHERE TRIM(FY)={_q(fy)} ORDER BY SAVED_AT DESC, ID DESC LIMIT 1",
            conn=conn, warehouse=WH_READ)
        if not row:
            raise HTTPException(400, f"no saved month plan for FY {fy} — save one on Month Plan first")
    return {
        "session_id": row["SESSION_ID"], "fy": str(row["FY"]).strip(),
        "saved_at": row["SAVED_AT"].isoformat() if isinstance(row["SAVED_AT"], datetime) else row["SAVED_AT"],
        "saved_by": row["SAVED_BY"],
        "status": (str(row["STATUS"]).strip().upper() if row["STATUS"] else "NOT REVIEWED"),
    }


def _sale_source(fy, months, session_id=None, conn=None):
    """(FROM-fragment, WHERE-fragment, meta) for one FY + month list."""
    ses = _sale_session(fy, session_id, conn)
    ms = sorted({int(m) for m in (months or [])})
    for m in ms:
        if not 1 <= m <= 12:
            raise HTTPException(400, f"month must be a calendar month number 1-12 (got {m})")
    if not ms:
        raise HTTPException(400, "at least one month is required")
    frm = f"{GOLD}.GLD_MONTH_PLAN_RESULT A"
    where = (f"WHERE A.SESSION_ID={_q(ses['session_id'])} AND TRIM(A.FY)={_q(ses['fy'])} "
             f"AND A.FY_MONTH IN ({', '.join(str(m) for m in ms)})")
    return frm, where, {**ses, "months": ms}


def _space_saves(plan_months=None, conn=None):
    """The LATEST ACCEPTED save per PLAN_MONTH — the same rule
    AKS_GOLD.VW_SP_INITIAL_DISP_Q publishes on, and for the same reason: a plan that
    has not passed vetting does not leave the module, so an unaccepted run must not
    reach a sub-level plan another team reads."""
    rows = sfdb.query(
        f"SELECT PLAN_MONTH, ID, TABLE_NAME, SAVED_AT, SAVED_BY, ROW_COUNT, PLAN_DT FROM ("
        f"  SELECT PLAN_MONTH, ID, TABLE_NAME, SAVED_AT, SAVED_BY, ROW_COUNT, PLAN_DT,"
        f"         ROW_NUMBER() OVER (PARTITION BY UPPER(TRIM(PLAN_MONTH))"
        f"                            ORDER BY SAVED_AT DESC, ID DESC) RN"
        f"  FROM {OPS}.SP_SAVE_LOG"
        f"  WHERE UPPER(TRIM(STATUS))='ACCEPTED' AND PLAN_MONTH IS NOT NULL AND TABLE_NAME IS NOT NULL"
        f") WHERE RN=1 ORDER BY PLAN_DT", conn=conn, warehouse=WH_READ)
    out = {}
    for r in rows:
        pm = str(r["PLAN_MONTH"]).strip().upper()
        tbl = str(r["TABLE_NAME"]).strip()
        if not _SP_TABLE_RE.match(tbl):
            logger.warning("[aks-sublevel/space] skipping %s: table name %r fails the guard", pm, tbl)
            continue
        out[pm] = {"plan_month": pm, "save_id": int(r["ID"]), "table": tbl,
                   "saved_at": r["SAVED_AT"].isoformat() if isinstance(r["SAVED_AT"], datetime) else r["SAVED_AT"],
                   "saved_by": r["SAVED_BY"], "rows": int(r["ROW_COUNT"] or 0),
                   "plan_dt": str(r["PLAN_DT"]) if r["PLAN_DT"] is not None else None}
    if plan_months is not None:
        want = [str(m).strip().upper() for m in plan_months if str(m).strip()]
        missing = [m for m in want if m not in out]
        if missing:
            raise HTTPException(
                400, f"no ACCEPTED Space Plan save for {', '.join(missing)} — accept the plan in "
                     f"Review & Export first (an unvetted plan cannot reach another team)")
        return [out[m] for m in want]
    return list(out.values())


def _space_source(save):
    frm = f"{GOLD}.{save['table']} A"
    return frm, "WHERE 1=1", save



# ══════════════════════════════════════════════════════════════════════════════
# SQL assembly
# ══════════════════════════════════════════════════════════════════════════════
def _select_sql(spec, level, ctx, frm, where, filters, top=None, headers=True, extra=None):
    """The distribution itself: <plan row> JOIN <contribution> and one expression per
    output column. ONE function serves the live preview (labelled headers) and the
    Generate INSERT (bare expressions + the two stamp columns in `extra`)."""
    cont_tbl, label = _cfg(level)
    cont = "NVL(C.CONT,0)"
    cols = spec["cols"](ctx, label)
    sub = _sub_header(spec, label)
    if headers:
        items = [f'{c["expr"]("A", cont)} AS {_qa(c["disp"] if c["disp"] is not None else sub)}'
                 for c in cols]
    else:
        items = [c["expr"]("A", cont) for c in cols]
    items += list(extra or [])
    sql = (f"SELECT {', '.join(items)}\n FROM {frm}\n {_cont_join(cont_tbl, 'A')}\n "
           f"{where}{_filter_sql(spec, filters, 'A')}")
    if top:
        sql += f"\n ORDER BY A.ST_CD, A.MAJ_CAT, C.SUB_VALUE\n LIMIT {int(top)}"
    return sql


def _count_sql(spec, level, frm, where, filters):
    cont_tbl, _label = _cfg(level)
    return (f"SELECT COUNT(*)\n FROM {frm}\n {_cont_join(cont_tbl, 'A')}\n "
            f"{where}{_filter_sql(spec, filters, 'A')}")


def _coverage(spec, level, unit, filters, conn):
    """How much of the plan this contribution table can actually break down.

    THE CONT JOIN IS INNER. A store x maj-cat that the contribution file never
    covered produces NO sub-level rows at all — and Generate reports a clean success
    while quietly dropping them. That is not hypothetical: the SZ extract covers 365
    of the plan's maj-cats and silently omits about a fifth of the sale
    (ref_aks_cont_folder_sublevel). So every run measures what it kept, weighted by
    the measure that matters, and the number is returned with the result instead of
    left for someone to discover later. A shortfall is a SOURCE limit — a wider
    extract, not a code change — but it has to be visible."""
    cont_tbl, _label = _cfg(level)
    flt = _filter_sql(spec, filters, "A")
    mc = _qi(spec["coverage_measure"])
    try:
        r = sfdb.query_one(
            f"SELECT (SELECT COUNT(DISTINCT A.ST_CD||'|'||A.MAJ_CAT) FROM {unit['frm']}\n"
            f"        {unit['where']}{flt}) AS KEYS_,\n"
            f"       (SELECT COUNT(DISTINCT A.ST_CD||'|'||A.MAJ_CAT) FROM {unit['frm']}\n"
            f"        {_cont_join(cont_tbl, 'A', conn)}\n {unit['where']}{flt}) AS MATCHED,\n"
            f"       (SELECT SUM(NVL(A.{mc},0)) FROM {unit['frm']}\n"
            f"        {unit['where']}{flt}) AS TOT,\n"
            f"       (SELECT SUM(NVL(A.{mc},0)*NVL(C.CONT,0)) FROM {unit['frm']}\n"
            f"        {_cont_join(cont_tbl, 'A', conn)}\n {unit['where']}{flt}) AS KEPT",
            conn=conn)
        tot, kept = float(r["TOT"] or 0), float(r["KEPT"] or 0)
        return {"measure": spec["coverage_measure"], "keys": int(r["KEYS_"] or 0),
                "matched_keys": int(r["MATCHED"] or 0), "total": tot, "covered": kept,
                "pct": round(100.0 * kept / tot, 3) if tot else None}
    except Exception as e:                       # a coverage probe must never fail a run
        logger.warning("[aks-sublevel/%s] coverage probe failed for %s: %s", spec["key"], level, e)
        return {"measure": spec["coverage_measure"], "error": str(e)[:200]}


def _read_sql(spec, level, period_where, filters, top=None):
    """Report View — a plain read of the generated table, same headers as the preview."""
    _t, label = _cfg(level)
    tbl = out_table(spec, level)
    sub = _sub_header(spec, label)
    cols = spec["cols"]({}, label)
    items = [f'P.{c["out"]} AS {_qa(c["disp"] if c["disp"] is not None else sub)}' for c in cols]
    where = f"WHERE {period_where}{_filter_sql(spec, filters, 'P')}"
    tail = f"\n LIMIT {int(top)}" if top else ""
    order = spec["order"]("P.")
    return (f"SELECT {', '.join(items)} FROM {tbl} P\n {where}\n ORDER BY {order}{tail}"), tbl, where


def _ensure_out_table(spec, level, label, conn):
    """Created lazily on first Generate for that sub-level.

    A table generated before a column was added to the spec is ALTERed in place, never
    rebuilt: the INSERT names its columns, so a missing one is a hard failure, and
    dropping the table would throw away every already-generated month. Added columns
    land at the physical end; display order still follows the spec because every read
    names its columns."""
    tbl = out_table(spec, level)
    cols = spec["cols"]({}, label)
    coldefs = ", ".join(f'{c["out"]} {c["typ"]}' for c in cols)
    extra = ", ".join(f"{c} {t}" for c, t in _GEN_EXTRA)
    sfdb.execute(f"CREATE TABLE IF NOT EXISTS {tbl} ({coldefs}, {extra})", conn=conn)
    have = {r["COLUMN_NAME"].upper() for r in sfdb.columns_of("AKS_GOLD", tbl.split(".")[-1])}
    if have:
        missing = [c for c in cols if c["out"].upper() not in have]
        for c in missing:
            sfdb.execute(f'ALTER TABLE {tbl} ADD COLUMN IF NOT EXISTS {c["out"]} {c["typ"]}', conn=conn)
        if missing:
            logger.info("[aks-sublevel/%s] %s: added %d column(s) — %s (existing periods keep NULL "
                        "there until re-generated)", spec["key"], tbl, len(missing),
                        ", ".join(c["out"] for c in missing))
    return tbl


# ══════════════════════════════════════════════════════════════════════════════
# Generate — background job, one level at a time
# ══════════════════════════════════════════════════════════════════════════════
_JOBS = {}
_JOBS_MAX = 40


class SubLevelReq(BaseModel):
    level: Optional[str] = None
    levels: Optional[list] = None
    fy: Optional[str] = None                 # sale only
    months: Optional[list] = None            # sale only  — calendar month numbers
    session_id: Optional[str] = None         # sale only  — defaults to the newest save
    plan_months: Optional[list] = None       # space only — 'SEP-26'
    filters: Optional[dict] = None
    limit: int = 5000
    saved_by: Optional[str] = None


def _periods(spec, req, conn=None):
    """Normalise the request's time axis into a list of (ctx, frm, where) units. One
    unit per month on BOTH modules — the space plan because each month is a different
    physical table, the sale plan because one DELETE per month is what makes a re-run
    replace that month and leave the rest of the FY alone."""
    if spec["key"] == "sale":
        frm, _w, meta = _sale_source(req.fy, req.months, req.session_id, conn)
        units = []
        for m in meta["months"]:
            where = (f"WHERE A.SESSION_ID={_q(meta['session_id'])} AND TRIM(A.FY)={_q(meta['fy'])} "
                     f"AND A.FY_MONTH={int(m)}")
            units.append({"ctx": {**meta, "month": m}, "frm": frm, "where": where,
                          "label": f"{meta['fy']} M{m}",
                          "del_where": f"TRIM(FY)={_q(meta['fy'])} AND FY_MONTH={int(m)}"})
        return units, meta
    if not [x for x in (req.plan_months or []) if str(x).strip()]:
        raise HTTPException(400, "at least one plan month is required")
    saves = _space_saves(req.plan_months, conn)
    if not saves:
        raise HTTPException(400, "no ACCEPTED Space Plan save to distribute")
    units = []
    for s in saves:
        frm, where, ctx = _space_source(s)
        units.append({"ctx": ctx, "frm": frm, "where": where, "label": s["plan_month"],
                      "del_where": f"UPPER(TRIM(PLAN_MONTH))={_q(s['plan_month'])}"})
    return units, {"saves": saves}


def _generate_one(spec, level, units, filters, by, conn):
    _t, label = _cfg(level)
    tbl = _ensure_out_table(spec, level, label, conn)
    out_cols = [c["out"] for c in spec["cols"]({}, label)]
    deleted = inserted = 0
    for u in units:
        # DELETE this period only, then INSERT it back. Re-running one month replaces
        # that month in place; every other month in the table is untouched.
        deleted += sfdb.execute(f"DELETE FROM {tbl} WHERE {u['del_where']}", conn=conn)
        sel = _select_sql(spec, level, u["ctx"], u["frm"], u["where"], filters,
                          headers=False, extra=[_q(by), _GEN_NOW])
        inserted += sfdb.execute(
            f"INSERT INTO {tbl} ({', '.join(out_cols)}, GENERATED_BY, GENERATED_AT)\n{sel}",
            conn=conn)
    cont_tbl, _l = _cfg(level)
    return {"level": level, "label": label, "table": tbl, "rows": inserted, "deleted": deleted,
            "periods": [u["label"] for u in units], "cont_mode": _cont_mode(cont_tbl, conn),
            "coverage": _coverage(spec, level, units[0], filters, conn)}


def _worker(spec, job_id, keys, req):
    job = _JOBS[job_id]
    for key in keys:
        label = LEVELS[key][1]
        job["current"] = label
        t0 = time.time()
        try:
            with sfdb.session() as conn:
                units, _meta = _periods(spec, req, conn)
                res = _generate_one(spec, key, units, req.filters, req.saved_by or "system", conn)
            res["ms"] = int((time.time() - t0) * 1000)
            job["results"].append(res)
            job["rows"] += res["rows"]
            job["done"] += 1
        except Exception as e:
            logger.error("[aks-sublevel/%s] generate job=%s level=%s failed: %s",
                         spec["key"], job_id, key, e)
            job["results"].append({"level": key, "label": label, "table": out_table(spec, key),
                                   "rows": 0, "ms": int((time.time() - t0) * 1000),
                                   "error": str(e)[:500]})
            job["failed"] += 1
            job["errors"].append(f"{label}: {str(e)[:200]}")
    job["current"] = None
    job["status"] = "done" if not job["failed"] else ("error" if not job["done"] else "partial")
    job["ended"] = True
    job["ended_at"] = datetime.now().isoformat()


# ══════════════════════════════════════════════════════════════════════════════
# Routers
# ══════════════════════════════════════════════════════════════════════════════
def mount(spec):
    router = APIRouter()

    @router.get("/levels")
    def levels():
        return {"module": spec["key"],
                "levels": [{"key": k, "label": lbl, "cont_table": t, "plan_table": out_table(spec, k)}
                           for k, (t, lbl) in LEVELS.items()]}

    @router.get("/params")
    def params():
        """What the selection bar can offer: the periods that actually have a plan."""
        if spec["key"] == "sale":
            rows = sfdb.query(
                f"SELECT TRIM(FY) FY, MAX(SAVED_AT) LAST_SAVED FROM {OPS}.MONTH_PLAN_SAVE_LOG "
                f"WHERE FY IS NOT NULL GROUP BY 1 ORDER BY 1 DESC", warehouse=WH_READ)
            fys = [{"fy": r["FY"],
                    "last_saved": r["LAST_SAVED"].isoformat()
                                  if isinstance(r["LAST_SAVED"], datetime) else r["LAST_SAVED"]}
                   for r in rows]
            out = {"module": "sale", "fys": fys, "sessions": []}
            if fys:
                out["sessions"] = sfdb.query(
                    f"SELECT SESSION_ID, TRIM(FY) FY, MONTHS, SAVED_AT, SAVED_BY, STATUS, ROW_COUNT "
                    f"FROM {OPS}.MONTH_PLAN_SAVE_LOG ORDER BY SAVED_AT DESC, ID DESC LIMIT 60",
                    warehouse=WH_READ)
            return out
        return {"module": "space", "plan_months": _space_saves()}

    @router.post("/months")
    def months(req: SubLevelReq):
        """Sale only: which months the chosen (or newest) session actually carries.
        FY_MONTH is a CALENDAR month number on this table — 9 is Sep, not the 9th
        fiscal month — so the page must label it from MONTH_NAME, never from an index."""
        if spec["key"] != "sale":
            raise HTTPException(400, "months applies to the Sale Plan module only")
        ses = _sale_session(req.fy, req.session_id)
        rows = sfdb.query(
            f"SELECT FY_MONTH, MAX(MONTH_NAME) MONTH_NAME, MAX(MONTH_YEAR) MONTH_YEAR, COUNT(*) ROWS_ "
            f"FROM {GOLD}.GLD_MONTH_PLAN_RESULT WHERE SESSION_ID={_q(ses['session_id'])} "
            f"GROUP BY 1 ORDER BY {fiscal_month_order()}", warehouse=WH_READ)
        return {"session": ses, "months": rows}

    @router.get("/filter-options")
    def filter_options():
        """Values for the Optional Filters pickers, read from the MASTERS.

        Not from the plan. An earlier cut derived these with DISTINCTs over the saved
        session, on the argument that "a value offered is a value present". That was the
        wrong trade and the masters settle it:

          * they are the single source of truth the rest of the app already filters on
            (Store Master, Product Master), so a category means the same thing here as
            on every other page;
          * 474 + 666 + 1,226 master rows instead of several DISTINCT passes over a
            2.2M-row session. Measured warm on AKS_WH_XS: product 0.30 s, stores 0.65 s,
            floors 0.72 s — about 1-1.7 s of query time against ~5 s for the session
            scan, on the warehouse every interactive read shares;
          * they do not move when the FY or plan month does, so the lists load ONCE and
            need no invalidation.

        Measured on the Sep-26 session: master and plan agree exactly on all five product
        dimensions (2 / 13 / 56 / 474 / 7), so nothing is lost by the switch.

        The dimension list is still driven by ``spec["filters"]`` — the SAME map that
        turns a picked value back into a WHERE clause — so a dropdown can never offer a
        dimension the filter cannot apply, or miss one it can."""
        want = set(spec["filters"])
        # Product Master carries all five product dimensions on one 474-row table.
        prod = {k: c for k, c in (("maj_cats", "MAJ_CAT"), ("segs", "SEG"), ("divs", "DIV"),
                                  ("sub_divs", "SUB_DIV"), ("ssns", "SSN")) if k in want}
        out = {}
        with sfdb.session(warehouse=WH_READ) as conn:
            if prod:
                agg = ", ".join(f"ARRAY_AGG(DISTINCT {c}) AS {k.upper()}" for k, c in prod.items())
                row = sfdb.query_one(f"SELECT {agg} FROM {SILVER}.SLV_DIM_PRODUCT", conn=conn)
                for k in prod:
                    vals = row[k.upper()] if row else None
                    if isinstance(vals, str):       # a VARIANT array arrives as JSON text
                        import json as _json
                        vals = _json.loads(vals)
                    # ARRAY_AGG keeps SQL NULLs, and a blank dimension is not a choice.
                    out[k] = sorted({str(v).strip() for v in (vals or [])
                                     if v is not None and str(v).strip()})
            if "stores" in want:
                # The PLANNING view, not SLV_DIM_STORE: this is a planning filter, and the
                # view exists precisely to hold the stores a plan is made for. Same 666
                # today; if the two ever diverge the view is the one that is right here.
                out["stores"] = [
                    {"cd": r["ST_CD"], "nm": r["ST_NM"]} for r in sfdb.query(
                        f"SELECT ST_CD, ST_NM FROM {SILVER}.VW_DIM_STORE_PLANNING "
                        f"WHERE ST_CD IS NOT NULL ORDER BY ST_CD", conn=conn) if r["ST_CD"]]
            if "floors" in want:
                fl = [r["FL"] for r in sfdb.query(
                    f"SELECT DISTINCT FL FROM {SILVER}.SLV_SP_STORE_FLOOR "
                    f"WHERE FL IS NOT NULL AND TRIM(FL)<>'' ORDER BY 1", conn=conn)]
                # 'NA' is the one floor value the master cannot hold: the engine writes it
                # when a store x maj-cat has no floor row at all. Isolating those rows is a
                # real question ("what lost its floor?"), so the option is offered even
                # though no master row produces it. See ref_dweekly_flr_na.
                out["floors"] = fl + ["NA"]
        return {"module": spec["key"], "source": "masters", "options": out}

    @router.post("/result")
    def result(req: SubLevelReq):
        """Live PREVIEW of the distribution, straight off the plan — no Generate needed.
        Capped, and deliberately unordered beyond the key so it stays cheap: it exists to
        show what a run will write, not to be read at scale."""
        _cfg(req.level)
        n = max(1, min(int(req.limit or 5000), 50000))
        with sfdb.session(warehouse=WH_READ) as conn:
            units, meta = _periods(spec, req, conn)
            u = units[0]
            sql = _select_sql(spec, req.level, u["ctx"], u["frm"], u["where"], req.filters, top=n)
            rows = sfdb.query(sql, conn=conn)
            total = sum(sfdb.scalar(_count_sql(spec, req.level, x["frm"], x["where"], req.filters),
                                    conn=conn) or 0 for x in units)
        cols = _labels(spec, req.level)
        return {"module": spec["key"], "level": req.level, "columns": cols,
                "rows": [[r[c] for c in cols] for r in rows],
                "total": int(total), "shown": len(rows), "preview_period": u["label"],
                "periods": [x["label"] for x in units], "source": meta}

    @router.post("/generate")
    def generate(req: SubLevelReq):
        keys = _levels_of(req)
        with sfdb.session() as conn:
            units, meta = _periods(spec, req, conn)       # validates before the job starts
        job_id = uuid.uuid4().hex[:16]
        if len(_JOBS) > _JOBS_MAX:
            for old in sorted(_JOBS, key=lambda j: _JOBS[j].get("started_at", ""))[:20]:
                if _JOBS[old].get("ended"):
                    _JOBS.pop(old, None)
        _JOBS[job_id] = {
            "job_id": job_id, "module": spec["key"], "status": "running",
            "levels": [LEVELS[k][1] for k in keys], "total": len(keys),
            "periods": [u["label"] for u in units], "source": meta,
            "done": 0, "failed": 0, "rows": 0, "current": None,
            "results": [], "errors": [], "ended": False,
            "started_at": datetime.now().isoformat(),
        }
        threading.Thread(target=_worker, daemon=True, args=(spec, job_id, keys, req)).start()
        return {"job_id": job_id, "total": len(keys), "levels": _JOBS[job_id]["levels"],
                "periods": _JOBS[job_id]["periods"], "source": meta}

    @router.get("/generate-status/{job_id}")
    def generate_status(job_id: str):
        job = _JOBS.get(job_id)
        if not job:
            raise HTTPException(404, "unknown job")
        return job

    @router.get("/generated-summary")
    def generated_summary():
        """Per sub-level: does its table exist, how many rows, which periods, last run."""
        out = []
        with sfdb.session(warehouse=WH_READ) as conn:
            for key, (cont_tbl, label) in LEVELS.items():
                tbl = out_table(spec, key)
                row = {"level": key, "label": label, "table": tbl, "exists": False, "rows": 0,
                       "periods": 0, "periods_list": [], "last_generated_at": None,
                       "last_generated_by": None, "cont_mode": _cont_mode(cont_tbl, conn)}
                if sfdb.table_exists("AKS_GOLD", tbl.split(".")[-1]):
                    row["exists"] = True
                    try:
                        pc = spec["period_col"]
                        r = sfdb.query_one(
                            f"SELECT COUNT(*) N, COUNT(DISTINCT {pc}) P, MAX(GENERATED_AT) G, "
                            f"MAX(GENERATED_BY) B FROM {tbl}", conn=conn)
                        row.update(rows=int(r["N"] or 0), periods=int(r["P"] or 0),
                                   last_generated_at=r["G"].isoformat()
                                   if isinstance(r["G"], datetime) else r["G"],
                                   last_generated_by=r["B"])
                        extra = ", FY" if spec["key"] == "sale" else ""
                        # Fiscally ordered, for the same reason the grid is.
                        p_order = fiscal_month_order() if spec["key"] == "sale" else "MIN(PLAN_DT)"
                        row["periods_list"] = [
                            dict(x) for x in sfdb.query(
                                f"SELECT {pc}{extra}, COUNT(*) ROWS_ FROM {tbl} "
                                f"GROUP BY {pc}{extra} ORDER BY {p_order}", conn=conn)]
                    except Exception as e:
                        row["error"] = str(e)[:200]
                out.append(row)
        return {"module": spec["key"], "tables": out}

    def _period_where(req):
        """Report View's period filter, over the GENERATED table."""
        if spec["key"] == "sale":
            fy = _fy_arg(req.fy)
            ms = sorted({int(m) for m in (req.months or [])})
            if not ms:
                raise HTTPException(400, "at least one month is required")
            return f"TRIM(P.FY)={_q(fy)} AND P.FY_MONTH IN ({', '.join(str(m) for m in ms)})"
        pms = [str(m).strip().upper() for m in (req.plan_months or []) if str(m).strip()]
        if not pms:
            raise HTTPException(400, "at least one plan month is required")
        return f"UPPER(TRIM(P.PLAN_MONTH)) IN ({_in_list(pms)})"

    @router.post("/plan-result")
    def plan_result(req: SubLevelReq):
        _cfg(req.level)
        n = max(1, min(int(req.limit or 5000), 100000))
        tbl = out_table(spec, req.level)
        cols = _labels(spec, req.level)
        if not sfdb.table_exists("AKS_GOLD", tbl.split(".")[-1]):
            return {"module": spec["key"], "level": req.level, "table": tbl, "columns": cols,
                    "rows": [], "total": 0, "shown": 0, "periods_in_table": [],
                    "generated_at": None, "generated_by": None, "not_generated": True}
        pw = _period_where(req)
        sql, _t, where = _read_sql(spec, req.level, pw, req.filters, top=n)
        with sfdb.session(warehouse=WH_READ) as conn:
            rows = sfdb.query(sql, conn=conn)
            agg = sfdb.query_one(
                f"SELECT COUNT(*) N, MAX(P.GENERATED_AT) G, MAX(P.GENERATED_BY) B "
                f"FROM {tbl} P\n {where}", conn=conn)
            pc = spec["period_col"]
            p_order = fiscal_month_order() if spec["key"] == "sale" else "MIN(PLAN_DT)"
            in_tbl = [r[pc] for r in sfdb.query(
                f"SELECT {pc} FROM {tbl} WHERE {pc} IS NOT NULL "
                f"GROUP BY {pc} ORDER BY {p_order}", conn=conn)]
        gen_at = agg["G"]
        return {"module": spec["key"], "level": req.level, "table": tbl, "columns": cols,
                "rows": [[r[c] for c in cols] for r in rows],
                "total": int(agg["N"] or 0), "shown": len(rows), "periods_in_table": in_tbl,
                "generated_at": gen_at.isoformat() if isinstance(gen_at, datetime) else gen_at,
                "generated_by": agg["B"], "not_generated": not in_tbl}

    @router.post("/plan-result-export")
    def plan_result_export(req: SubLevelReq):
        """Report View CSV — streamed straight out of the generated table."""
        _cfg(req.level)
        tbl = out_table(spec, req.level)
        if not sfdb.table_exists("AKS_GOLD", tbl.split(".")[-1]):
            raise HTTPException(400, f"{tbl} does not exist yet — run Generate for this sub-level first")
        sql, _t, _w = _read_sql(spec, req.level, _period_where(req), req.filters)
        conn = sfdb.connect(warehouse=WH_READ)
        cur = conn.cursor()
        cur.execute(sql)
        cols = [c[0] for c in cur.description]
        tag = (req.fy or "") if spec["key"] == "sale" else "-".join(
            str(m).upper() for m in (req.plan_months or []))
        fname = f"AKS_{spec['key'].upper()}_SUBLEVEL_{str(req.level).upper()}_{tag}.csv".replace(" ", "_")
        return _stream_csv(cur, cols, fname)

    return router


month_router = mount(SALE)
space_router = mount(SPACE)
