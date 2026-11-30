"""aks_dyn_grid_month.py — AKASH SIR MODULE (P4) : MONTHLY Transfer In & Purchase
Plan at an ARBITRARY grain — ST_CD × MAJ_CAT × <any product-master column>.

  reads   V2RETAIL.SILVER.VW_PRODUCT_MASTER      (the dimension vocabulary)
          V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE   (or …_STOCK — the mix basis)
          V2RETAIL.AKS_SILVER.SLV_MTF_*          (the same monthly inputs the
                                                  store × maj-cat engine reads)
  writes  V2RETAIL.AKS_SILVER.SLV_MTF_DYN_CONT   (the derived mix, for audit)
          V2RETAIL.AKS_GOLD.MTF_IN_PLAN_DYN
          V2RETAIL.AKS_GOLD.MTF_PP_PLAN_DYN
  jobs    V2RETAIL.AKS_OPS.AKS_COMPUTE_JOBS      (JOB_TYPE = 'DYN_GRID')
  algo    app.algorithms.sub_level_plan_month.*  ← IMPORTED, NOT COPIED
  ddl     db-scripts/344_aks_mtf_dyn_grid.sql

════════════════════════════════════════════════════════════════════════════════
WHAT THIS IS, AND WHAT IT IS NOT
════════════════════════════════════════════════════════════════════════════════
The eight fixed sub-levels (MVGR, SZ, SEG, VND, YRN, WVE, FIT, CLR) each need
FOUR pieces of plumbing before they produce a number: an uploaded contribution
file, a generated wide sale table, a generated wide display table, and an
uploaded sub-level stock table. That is why there are eight of them and not
eighty — every new dimension costs five Snowflake tables, an uploader, a parser,
a Generate step and a tab.

This engine removes that cost. It takes a COLUMN NAME, derives the contribution
mix from actual sale history, and runs THE SAME TWO ALGORITHM FUNCTIONS the
fixed sub-levels run — ``compute_transfer_in_month_sub`` and
``compute_purchase_plan_month_sub``, imported, not re-implemented. So a row here
is not an approximation of a sub-level plan; it is a sub-level plan whose
dimension happened to be chosen at request time rather than at build time.

It is NOT a pro-rata split of the finished store × maj-cat plan. MBQ, the
cover-day cap, the option counts and excess/short are RE-DERIVED per dimension
value. The consequence is stated plainly because users will notice it and it
would otherwise read as a bug: SUM(dimension values) ≠ the store × maj-cat plan.
Rounding is the small part of that gap; the real part is that MBQ and the
seasonal cap are non-linear, so nine vendors each planned properly do not add up
to one category planned properly. The alternative — multiplying the parent row's
finished measures by a percentage — ties back exactly and is not a plan.

════════════════════════════════════════════════════════════════════════════════
WHERE THE CONTRIBUTION COMES FROM, AND THE TWO TIERS
════════════════════════════════════════════════════════════════════════════════
An arbitrary column cannot have an uploaded mix, so the mix is MEASURED, per
store × category × dimension value × CALENDAR month, over a history window the
caller picks (default: the last 12 months the sale fact holds). Basis is sale
quantity, sale value or stock quantity.

Two tiers, decided per store × category, recorded on every row as CONT_SOURCE:

  STORE  the store × category has history in the window. Slots with no history
         of their own fall back to that same store × category's FLAT mix over
         the whole window — a store that sold jeans in June but not in November
         still gets a November split.
  NAT    the store × category has NO history but DOES have plan volume. It
         inherits the national mix for that category (same internal flat fill).
         A brand-new store is the normal case here.

A store × category with plan volume and no mix at either tier is UNALLOCATED:
it produces no rows and the run REPORTS the count. It is never given a zero mix,
because a zero mix and "we could not measure this" look identical in a grid and
only one of them means "do not buy".

Only store × categories with actual PLAN VOLUME are considered at all — the
store master crossed with bin capacity is 666 × 390 = 259,740 pairs, and most of
them are empty in the plan. Inheriting a national mix for those would have added
several hundred thousand all-zero rows to describe nothing.

════════════════════════════════════════════════════════════════════════════════
ONE DELIBERATE DIVERGENCE FROM THE FIXED-LEVEL PIPELINE
════════════════════════════════════════════════════════════════════════════════
The fixed levels split the RAW display (``SLV_MTF_DISP_QTY``) and apply the
seasonal cap afterwards. This engine splits ``SLV_MTF_REVISED_DISP_QTY_WIDE`` —
the ALREADY-CAPPED wide series — and then re-applies the cap at the dimension
grain.

That is on purpose, and the reason is which number a user will hold it against.
This tab sits on the same page as the store × maj-cat plan, and
``SLV_MTF_REVISED_DISP_QTY_WIDE`` is exactly what that plan reads. Splitting the
raw series instead would make the dynamic grid disagree with the plan beside it
for a second, invisible reason on top of the non-linearity above. The re-cap can
only ever TIGHTEN a slot (it takes a min against the dimension value's own
rest-of-FY sale, which is a fraction of the category's), so nothing is inflated;
``dispSlotsRetightened`` reports how often it bit.

SEASONAL CAP WARNING, INHERITED: the cap depends on MAJ_CAT → SSN, and
``SLV_DIM_PRODUCT`` is empty on the live account, so the upstream cap in
``SLV_MTF_REVISED_DISP_QTY_WIDE`` may be switched off. That is not something this
engine can fix, and an uncapped input looks entirely plausible — see
aks_transfer_in_month.py's header. The run reports ``dispRowsRead`` for the same
reason it does there.

════════════════════════════════════════════════════════════════════════════════
WHY IT IS BATCHED BY STORE, AND WHY THAT IS NOT OPTIONAL
════════════════════════════════════════════════════════════════════════════════
Measured on the live account, 12 months of history: M_MACRO_MVGR yields 714,899
store × category × value combinations over 173,123 store × categories — 4.1
values apiece. A 12-month run is therefore ~8.6M output rows of 40 columns, and
COLOR is an order of magnitude worse than that.

Materialising all of it before the first write is how services in this project
have been OOM-killed before, so the compute walks the stores in batches: read
that batch's mix, run TRF, write, drop it. The Purchase Plan runs ONCE at the
end from an accumulator that is RDC-grain (2 RDCs) and stays small whatever the
dimension does.

``/dyn-grid/preview`` exists so the size is known BEFORE the run rather than
discovered as a stall, and ``maxRows`` refuses a run that would exceed it
instead of half-writing one.
"""
from __future__ import annotations

import json
import logging
import os
import re
import subprocess
import sys
import time
import uuid
from datetime import date, datetime
from typing import Any, Optional

from fastapi import APIRouter
from pydantic import BaseModel

from .. import sfdb
from .. import season_groups
from ..algo_params import load_algo_params
from ..algorithms.sub_level_plan_month import (
    MTF_COLS_SUB,
    MTF_PP_COLS_SUB,
    build_trf_agg_sub,
    compute_purchase_plan_month_sub,
    compute_transfer_in_month_sub,
)
from ..utils.mtf_window import WINDOW_SLOTS, load_window_start, slot_june_index
from . import sf_var_combined as prod
from .aks_transfer_in import (
    GLD,
    SLV,
    MissingSourceError,
    as_float,
    as_int,
    assert_no_duplicates,
    gold_delete,
    gold_write,
    normalise_months,
    require_object,
    rows_to_dicts,
    scope_clause,
    ssn_out,
)
from .aks_transfer_in_month import (
    CM_COLS,
    CM_NUMS,
    job_begin,
    job_finish,
    job_insert,
    job_scope_label,
    job_status,
    job_update,
)

logger = logging.getLogger(__name__)
router = APIRouter()

SLOTS = list(range(12))            # the mix's C0..C11: month-of-year, JUN=0 .. MAY=11
WSLOTS = list(range(WINDOW_SLOTS))  # the wide views' CM_0..: the calendar window (443)
CONT_TBL = f"{SLV}.SLV_MTF_DYN_CONT"
PROD_TBL = prod.PROD_TBL                     # AKS_SILVER.SLV_PRODUCT_MASTER_SNAP (copy of the view, db-scripts/543)
SALE_FACT = prod.SALE_TBL                    # V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE
STOCK_FACT = prod.STOCK_TBL                  # V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK

# The insert lists are the sub-level algorithm's OWN column lists with LEVEL
# swapped for DIM_COL and the provenance columns appended. Built from the
# constants rather than retyped: a column added to the sub-level algorithm then
# surfaces as a named COPY error against MTF_IN_PLAN_DYN, not as a silently
# missing measure. (MTF_COLS_SUB[0] is 'LEVEL' — asserted below.)
assert MTF_COLS_SUB[0] == 'LEVEL' and MTF_PP_COLS_SUB[0] == 'LEVEL', (
    'sub_level_plan_month column lists changed shape — aks_dyn_grid_month builds '
    'its insert lists by swapping their first entry and can no longer do so safely.'
)
_PROV_TRF = ['CONT_PCT', 'CONT_SOURCE', 'CONT_BASIS', 'CONT_FROM', 'CONT_TO']
_PROV_PP = ['CONT_BASIS', 'CONT_FROM', 'CONT_TO']
# CREATED_AT / CREATED_BY are the last two entries of both algorithm lists and
# have to STAY last in the table, so the provenance columns go in before them.
DYN_TRF_COLS = (['DIM_COL'] + MTF_COLS_SUB[1:-2] + _PROV_TRF + MTF_COLS_SUB[-2:])
DYN_PP_COLS = (['DIM_COL'] + MTF_PP_COLS_SUB[1:-2] + _PROV_PP + MTF_PP_COLS_SUB[-2:])

CONT_COLS = (['DIM_COL', 'ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'SSN', 'RDC_CD']
             + [f'C{i}' for i in SLOTS]
             + ['CONT_BASIS', 'CONT_FROM', 'CONT_TO', 'CONT_SOURCE', 'SRC_ROWS',
                'CREATED_AT', 'CREATED_BY'])


# ═══════════════════════════════════════════════════════════════════════════════
# THE DIMENSION CATALOGUE
# ═══════════════════════════════════════════════════════════════════════════════
# Derived from sf_var_combined.PROD_ATTR_MAP — the catalogue the MIS report
# already maintains over every column of VW_PRODUCT_MASTER — rather than typed
# out again. A column added to the product master and exposed there becomes a
# groupable grain here with NO edit to this file, which is the whole point of
# the tab.
#
# PLUS prod.MAP_ATTR_MAP — NEW_COLOR_DESC and NEW_SIZE_DESC, the SAP colour and
# size rationalisation db-scripts/379 joined into the view. They are master
# columns like any other and are deliberately kept OUT of PROD_ATTR_MAP, purely
# so they land at the END of the Variant Article grid rather than shifting its
# measure columns; that is a rule about one grid's column ORDER and says nothing
# about which columns make a grain. Merged back in here for the same reason
# sf_mis_report merges them: inheriting that exclusion would cost this tab two
# real grains for a reason that does not apply to it.
#
# NEITHER IS TAGGED HIGH-CARDINALITY. Measured 16-Sep-2026 over the APP/GM
# universe: COLOR 714 distinct collapses to 266 under NEW_COLOR_DESC, and SIZE1
# 181 to 178 under NEW_SIZE_DESC. So the rationalised colour is a THIRD the size
# of the raw one — 266 sits below M_FAB's 293, which carries no flag either —
# and the size map is close to an identity. COLOR keeps its flag; its
# replacement does not need one, which is most of the point of offering it.
#
# THREE KINDS OF COLUMN ARE REMOVED, each for a stated reason:
#   * the join keys and article identifiers — ARTICLE_NUMBER / GEN_ARTICLE_NUMBER
#     are not a grain, they are the article itself, and a plan at article grain
#     is the Article Planning module, not this one;
#   * ARTICLE_CREATION_DATE and ARTICLE_COST are CONTINUOUS. A "grid" over 3.6M
#     distinct costs is not a grid;
#   * MAJ_CAT, which is already the second axis of every row here. Offering it
#     would produce ST × MAJ_CAT × MAJ_CAT.
# MRP stays, because a price-point grid is a real planning question, but it is
# tagged high-cardinality so the page warns before a run.
_EXCLUDE = {
    'MAJ_CAT', 'MAJOR_CATEGORY_CODE', 'ARTICLE_CREATION_DATE', 'ARTICLE_COST',
    # The two map-extract stamps. They are CONSTANTS - one value across every row
    # of their source table - so a grid on either is a single bucket covering the
    # whole category. That is not a narrower plan, it is the same plan wearing a
    # dimension's name, which is worse than offering nothing. They stay on the
    # MIS pages, where a constant is a harmless provenance column.
    'COLOR_MAP_DATE', 'SIZE_MAP_DATE',
}
_HIGH_CARD = {'MRP', 'COLOR', 'SIZE_DIMENSION', 'VENDOR_DESIGN',
              'SUB_CATEGORY_CODE', 'SUB_CATEGORY_DESCRIPTION'}

# Friendly labels only where the column name is not already the answer. Anything
# absent is labelled automatically by _auto_label, so a new master column needs
# no entry here to be usable — only to read nicely.
_LABELS = {
    'MACRO_MVGR': 'Macro MVGR', 'MAIN_MVGR': 'Main MVGR',
    'M_FAB_MAIN_MVGR_1': 'Fabric MVGR 1', 'M_FAB_MAIN_MVGR_2': 'Fabric MVGR 2',
    'M_BTN_MAIN_MVGR': 'Button MVGR',
    'SEG': 'Segment', 'DIV': 'Division', 'SUB_DIV': 'Sub Division',
    'MC_CODE': 'Merch Category Code', 'MC_DESC': 'Merch Category',
    'REG_SEG': 'Range Segment', 'ART_TYPE': 'Article Type',
    'ART_STATUS': 'Article Status', 'SIZE_1': 'Size',
    'COLOR': 'Colour', 'MRP': 'MRP (price point)',
    # Spelled the way the MIS report and the Variant grid spell them, so the same
    # grain is not called three things across three pages.
    'NEW_COLOR_DESC': 'New Colour', 'NEW_SIZE_DESC': 'New Size',
    'COLOR_CODE': 'Colour Code', 'NEW_COLOR_CODE': 'New Colour Code',
    'M_FIT': 'Fit', 'M_FAB': 'Fabric', 'M_FAB2': 'Fabric 2',
    'M_YARN': 'Yarn', 'M_WEAVE_1': 'Weave 1', 'M_WEAVE_2': 'Weave 2',
    'M_WASH': 'Wash', 'M_SHADE': 'Shade', 'M_PATTERN': 'Pattern',
}

# Which master column each catalogue entry reads. The VALUE is interpolated into
# SQL, so it is validated against this dict and never taken from the request —
# that is the whole injection surface of this module and it is closed here.
_EXTRA_SRC = {
    'SEG': 'SEGMENT',
    'COLOR': 'COLOR',
    'SIZE_1': 'SIZE1',
}


def _auto_label(code: str) -> str:
    """'M_BLT_MAIN_STYLE' → 'Blt Main Style'. Used for every column with no
    hand-written label, so the catalogue can grow without this file changing."""
    s = re.sub(r'^M_', '', code).replace('_', ' ').strip()
    return ' '.join(w.capitalize() if w.isupper() and len(w) > 3 else w.title()
                    for w in s.split())


def _group_of(code: str, src: str) -> str:
    """A coarse bucket, for grouping the picker. Cosmetic only."""
    if code in ('SEG', 'DIV', 'SUB_DIV', 'MC_CODE', 'MC_DESC',
                'SUB_CATEGORY_CODE', 'SUB_CATEGORY_DESCRIPTION'):
        return 'Hierarchy'
    if 'VENDOR' in code or 'VENDOR' in src:
        return 'Vendor'
    if 'MVGR' in code:
        return 'MVGR'
    if code in ('COLOR', 'SIZE_1', 'SIZE_DIMENSION', 'MRP', 'REG_SEG', 'ART_TYPE',
                'ART_STATUS', 'NATURE_OF_ARTICLE',
                # beside the raw pair they replace, never in the catch-all bucket:
                # the picker is how anyone discovers that a tidier colour exists
                'NEW_COLOR_DESC', 'NEW_SIZE_DESC',
                'COLOR_CODE', 'NEW_COLOR_CODE'):
        return 'Article'
    return 'Attribute'


def build_catalogue() -> dict[str, dict]:
    out: dict[str, dict] = {}
    for code, src in {**prod.PROD_ATTR_MAP, **prod.MAP_ATTR_MAP, **_EXTRA_SRC}.items():
        if code in _EXCLUDE:
            continue
        out[code] = {
            'code': code,
            'label': _LABELS.get(code) or _auto_label(code),
            'src': src,
            'group': _group_of(code, src),
            'highCardinality': code in _HIGH_CARD,
        }
    return out


DIM_CATALOGUE = build_catalogue()

BASES = {
    'SALE_Q': {'fact': SALE_FACT, 'expr': 'TRY_TO_DOUBLE(TO_VARCHAR(s.SALE_Q))',
               'label': 'Sale quantity'},
    'SALE_V': {'fact': SALE_FACT, 'expr': 'TRY_TO_DOUBLE(TO_VARCHAR(s.SALE_V))',
               'label': 'Sale value'},
    # ONE stock family, not the sum of them. BRONZE.DAY_WISE_ST_VAR_STOCK carries
    # three OVERLAPPING KPI families — the plain LGORT tags, LQ_* (LQUA by
    # storage type) and LQL_* (the same LQUA stock by location) — and each totals
    # to the whole, so summing across them double-counts. '0001' and '0006' are
    # the two locations SP_AKS_DAY_REF_LOAD itself reads, which makes this mix
    # measured on the same stock the rest of the module reports.
    'STOCK_Q': {'fact': STOCK_FACT, 'expr': 'TRY_TO_DOUBLE(TO_VARCHAR(s.STOCK_Q))',
                'tags': ("'0001'", "'0006'"), 'label': 'Stock quantity'},
}


# ═══════════════════════════════════════════════════════════════════════════════
# REQUEST
# ═══════════════════════════════════════════════════════════════════════════════
class DynGridRequest(BaseModel):
    startMonthId: int
    endMonthId: int
    dimCol: str
    contBasis: Optional[str] = 'SALE_Q'
    contFrom: Optional[str] = None            # YYYY-MM-DD; default = 12m back
    contTo: Optional[str] = None              # YYYY-MM-DD; default = fact max
    stCd: Optional[str] = None
    majCat: Optional[str] = None
    alsoRunPP: Optional[bool] = True
    createdBy: Optional[str] = 'system'
    runInBackground: Optional[bool] = False
    storeBatch: Optional[int] = 60
    # A refusal, not a truncation: a run bigger than this stops before writing
    # anything rather than leaving a partial dimension in AKS_GOLD that looks
    # complete. 0 disables the check for a caller who has measured it.
    maxRows: Optional[int] = 25_000_000


class DynPreviewRequest(BaseModel):
    dimCol: str
    startMonthId: Optional[int] = None
    endMonthId: Optional[int] = None
    contBasis: Optional[str] = 'SALE_Q'
    contFrom: Optional[str] = None
    contTo: Optional[str] = None
    stCd: Optional[str] = None
    majCat: Optional[str] = None


def _dim(dim_col: str) -> dict:
    d = DIM_CATALOGUE.get(str(dim_col or '').strip().upper())
    if not d:
        raise ValueError(
            f"unknown dimension '{dim_col}'. It must be one of the "
            f"{len(DIM_CATALOGUE)} product-master columns GET /dyn-grid/dims lists. "
            f"The name is interpolated into SQL, so an unlisted one is refused "
            f"rather than escaped."
        )
    return d


def _basis(name: str) -> tuple[str, dict]:
    key = str(name or 'SALE_Q').strip().upper()
    b = BASES.get(key)
    if not b:
        raise ValueError(f"unknown contribution basis '{name}'. "
                         f"Choose one of {', '.join(BASES)}.")
    return key, b


def _default_window(basis_key: str, conn) -> tuple[str, str]:
    """The last 12 months the chosen fact actually holds.

    Anchored on the FACT'S OWN MAX DATE, not on CURRENT_DATE. The session
    timezone here is America/Los_Angeles, so CURRENT_DATE is a day behind IST
    for most of the Indian working day, and a window ending "today" would
    silently drop the freshest day for anyone running before 12:30 IST — and
    would drop several days whenever the loader is behind. Reading the fact
    means the window is always exactly as fresh as the data.
    """
    tbl = BASES[basis_key]['fact']
    row = sfdb.query_one(f"SELECT MAX(DT) AS MX FROM {tbl}", conn=conn)
    mx = row['MX'] if row else None
    if not mx:
        raise MissingSourceError(
            f"{tbl} is empty, so no contribution window can be derived from it. "
            f"The compute is refusing rather than measuring a mix over no rows."
        )
    if isinstance(mx, datetime):
        mx = mx.date()
    # 12 months back, inclusive of the anchor month's own start.
    y, m = mx.year, mx.month
    fy, fm = (y - 1, m + 1) if m < 12 else (y, 1)
    return date(fy, fm, 1).isoformat(), mx.isoformat()


# ═══════════════════════════════════════════════════════════════════════════════
# THE MIX — ONE SQL STATEMENT, DERIVED WIDE
# ═══════════════════════════════════════════════════════════════════════════════
def _fiscal_slot_sql(col: str = 's.DT') -> str:
    """Calendar month → the fiscal slot CM_0..CM_11 uses (JUN=0 … MAY=11).

    MOD(MONTH(dt) - 6 + 12, 12), matching _cal_to_fiscal in the algorithm
    module exactly. Getting this wrong is the one error that produces a
    complete, plausible plan built on the wrong months, so it is derived from
    the same expression in both places and never written as a lookup table.
    """
    return f"MOD(MONTH({col}) - 6 + 12, 12)"


def _plan_volume_select() -> str:
    """Store × category pairs that have something to allocate — the SELECT only.

    The plan universe is the store master × the product master — 315,684
    pairs — and the overwhelming majority carry no sale and no display. Deriving
    a mix for those would add hundreds of thousands of all-zero rows describing
    nothing. What matters is where the plan has VOLUME, which is exactly what
    the two wide inputs say.

    Returned WITHOUT its ``plan_vol AS ( … )`` wrapper so both callers — the
    derivation and the unallocated count — can name it themselves. It was
    originally returned wrapped and the second caller unwrapped it again by
    string slicing, which worked and was one edit away from silently producing
    a syntactically valid query over the wrong CTE.
    """
    cm_sum = ' + '.join(f'IFNULL({c}, 0)' for c in CM_COLS)
    return f"""
      SELECT TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT
        FROM {SLV}.SLV_MTF_SALE_QTY WHERE ({cm_sum}) > 0
      UNION
      SELECT TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT
        FROM {SLV}.SLV_MTF_REVISED_DISP_QTY_WIDE WHERE ({cm_sum}) > 0"""


def build_mix_ctes(dim: dict, basis_key: str, st_cd, maj_cat) -> tuple[str, dict]:
    """The contribution derivation as a CTE chain ending in ``mixed``.

    Returned as CTEs rather than a finished statement so that the two things
    which must agree about how wide a run is — the INSERT that derives the mix,
    and the /preview that promises a row count before anybody waits for it —
    are built from ONE definition.

    They were written separately first, and disagreed immediately: the preview
    counted every store × category × value in the history window while the
    derivation intersects that with the store × categories the plan actually has
    volume for, and then ADDS the ones inheriting the national mix. Measured on
    store HB05 / M_MACRO_MVGR, the preview promised 2,469 combinations against
    the run's real 2,077 — 19% high. Over-promising is the safer direction for a
    size gate, but it is still a wrong number on the screen that decides whether
    someone narrows a run they did not need to narrow.

    Lands WIDE — twelve slots on one row — for the reason the fixed sub-levels
    store their inputs wide: a long form is twelve times the rows over the wire,
    and the SEG level measured that at ~11M rows against ~920K.
    """
    b = BASES[basis_key]
    src = dim['src']                       # validated against the catalogue
    slot = _fiscal_slot_sql()
    binds: dict[str, Any] = {'d': dim['code'], 'bs': basis_key}

    tag_f = ''
    if 'tags' in b:
        tag_f = f"AND s.KPI IN ({', '.join(b['tags'])})"

    st_f = cat_f = st_f2 = cat_f2 = ''
    if st_cd:
        st_f = 'AND TRIM(s.ST_CD) = @st'
        st_f2 = 'AND p.ST_CD = @st'
        binds['st'] = st_cd
    if maj_cat:
        cat_f = 'AND COALESCE(pm.PM_MC, TRIM(s.MAJ_CAT)) = @mc'
        cat_f2 = 'AND p.MAJ_CAT = @mc'
        binds['mc'] = maj_cat

    v_pivot = ',\n             '.join(
        f"SUM(CASE WHEN SLOT = {i} THEN V END) AS V{i}" for i in SLOTS)
    v_sum = ',\n             '.join(f"SUM(V{i}) AS T{i}" for i in SLOTS)
    nat_pivot = ',\n             '.join(f"SUM(V{i}) AS V{i}" for i in SLOTS)

    # The per-slot mix with the flat fill. ONE expression, generated twice (store
    # tier and national tier) so the two tiers cannot drift apart.
    def mix(sub_alias: str, den_alias: str) -> str:
        return ',\n             '.join(
            f"CASE WHEN {den_alias}.T{i} > 0 THEN {sub_alias}.V{i} / {den_alias}.T{i} "
            f"WHEN {den_alias}.TF > 0 THEN {sub_alias}.VF / {den_alias}.TF "
            f"ELSE 0 END AS C{i}" for i in SLOTS)

    ctes = f"""
    WITH pm AS (
      /* ONE row per article, newest first — the same de-duplication the MIS
         report uses (sf_var_combined._build). Without QUALIFY an article with
         two master rows would double its own sale inside the mix. */
      SELECT TRY_TO_NUMBER(v.ARTICLE_NUMBER) AS ART,
             NVL(NULLIF(TRIM(TO_VARCHAR(v.{src})), ''), 'NA') AS SUB_VALUE,
             NVL(NULLIF(TRIM(v.MAJOR_CATEGORY_DESCRIPTION), ''), 'NA') AS PM_MC
        FROM {PROD_TBL} v
       WHERE TRY_TO_NUMBER(v.ARTICLE_NUMBER) IS NOT NULL
      QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(v.ARTICLE_NUMBER)
                                 ORDER BY v.ARTICLE_CREATION_DATE DESC NULLS LAST) = 1
    ),
    hist AS (
      /* MAJ_CAT comes from the MASTER, falling back to the fact's stamp. The
         stamp is a snapshot of its load day and 21,580 articles across the fact
         carry one the master no longer agrees with; reading the stamp would file
         a re-classified article's sale under a category the plan no longer has.
         Same rule as PROD_KEY_MAP in sf_var_combined. */
      SELECT TRIM(s.ST_CD) AS ST_CD,
             COALESCE(pm.PM_MC, TRIM(s.MAJ_CAT)) AS MAJ_CAT,
             pm.SUB_VALUE,
             {slot} AS SLOT,
             SUM({b['expr']}) AS V,
             COUNT(*) AS N
        FROM {b['fact']} s
        JOIN pm ON pm.ART = s.ARTICLE_NUMBER
       WHERE s.DT BETWEEN @cf AND @ct {tag_f} {st_f} {cat_f}
       GROUP BY 1, 2, 3, 4
      HAVING SUM({b['expr']}) > 0
    ),
    sub AS (
      SELECT ST_CD, MAJ_CAT, SUB_VALUE, SUM(N) AS N,
             {v_pivot},
             SUM(V) AS VF
        FROM hist GROUP BY 1, 2, 3
    ),
    sub_den AS (
      SELECT ST_CD, MAJ_CAT,
             {v_sum},
             SUM(VF) AS TF
        FROM sub GROUP BY 1, 2
    ),
    nat AS (
      SELECT MAJ_CAT, SUB_VALUE,
             {nat_pivot},
             SUM(VF) AS VF
        FROM sub GROUP BY 1, 2
    ),
    nat_den AS (
      SELECT MAJ_CAT,
             {v_sum},
             SUM(VF) AS TF
        FROM nat GROUP BY 1
    ),
    plan_vol AS ({_plan_volume_select()}
    ),
    /* Tier STORE — this store × category measured its own mix. Restricted to
       pairs the plan actually has volume for, so history for a category the
       plan does not carry cannot invent rows. */
    store_mix AS (
      SELECT s.ST_CD, s.MAJ_CAT, s.SUB_VALUE, 'STORE' AS CONT_SOURCE, s.N AS SRC_ROWS,
             {mix('s', 'd')}
        FROM sub s
        JOIN sub_den d ON d.ST_CD = s.ST_CD AND d.MAJ_CAT = s.MAJ_CAT
        JOIN plan_vol p ON p.ST_CD = s.ST_CD AND p.MAJ_CAT = s.MAJ_CAT
       WHERE 1 = 1 {st_f2} {cat_f2}
    ),
    /* Tier NAT — plan volume but no history of its own (a new store, or a
       category this store has never sold). Inherits the national mix. */
    need_nat AS (
      SELECT p.ST_CD, p.MAJ_CAT
        FROM plan_vol p
       WHERE NOT EXISTS (SELECT 1 FROM sub_den d
                          WHERE d.ST_CD = p.ST_CD AND d.MAJ_CAT = p.MAJ_CAT)
         {st_f2} {cat_f2}
    ),
    nat_mix AS (
      SELECT nn.ST_CD, n.MAJ_CAT, n.SUB_VALUE, 'NAT' AS CONT_SOURCE, 0 AS SRC_ROWS,
             {mix('n', 'nd')}
        FROM need_nat nn
        JOIN nat n      ON n.MAJ_CAT = nn.MAJ_CAT
        JOIN nat_den nd ON nd.MAJ_CAT = n.MAJ_CAT
    ),
    /* A mix of all zeros allocates nothing and would only add rows a reader has
       to filter out, so it is dropped HERE — inside the shared chain — and not
       in either caller. The store × categories it drops are counted separately
       as UNALLOCATED, from the plan-volume side. */
    mixed AS (
      SELECT * FROM (
        SELECT * FROM store_mix
        UNION ALL
        SELECT * FROM nat_mix
      )
      /* WHERE over a subquery, not QUALIFY over the UNION: Snowflake rejects a
         QUALIFY that contains no window function ("found QUALIFY clause but no
         window function"), and this predicate is a plain row filter. */
      WHERE ({' + '.join(f'IFNULL(C{i}, 0)' for i in SLOTS)}) > 0
    )"""
    return ctes, binds


def build_cont_sql(dim: dict, basis_key: str, st_cd, maj_cat) -> tuple[str, dict]:
    """The derivation, as the INSERT that materialises SLV_MTF_DYN_CONT."""
    ctes, binds = build_mix_ctes(dim, basis_key, st_cd, maj_cat)
    c_names = ', '.join(f'C{i}' for i in SLOTS)
    sql = f"""
    INSERT INTO {CONT_TBL} ({', '.join(CONT_COLS)})
    {ctes}
    SELECT @d, m.ST_CD, m.MAJ_CAT, m.SUB_VALUE,
           IFNULL(ph.SSN, 'OC') AS SSN, sm.RDC_CD,
           {c_names},
           @bs, @cf::DATE, @ct::DATE, m.CONT_SOURCE, m.SRC_ROWS,
           CURRENT_TIMESTAMP()::TIMESTAMP_NTZ, @by
      FROM mixed m
      LEFT JOIN {SLV}.SLV_TRF_STORE_MASTER sm ON TRIM(sm.ST_CD) = m.ST_CD
      LEFT JOIN (
        SELECT MAJ_CAT_NM, MAX(SSN) AS SSN
          FROM {SLV}.SLV_TRF_PRODUCT_HIERARCHY GROUP BY MAJ_CAT_NM
      ) ph ON ph.MAJ_CAT_NM = m.MAJ_CAT
    """
    return sql, binds


def build_preview_sql(dim: dict, basis_key: str, st_cd, maj_cat) -> tuple[str, dict]:
    """How wide a run would be, from the SAME chain the run itself uses.

    COMBOS is therefore the exact TRF row count per month, not an estimate of
    it: the derivation writes one mix row per store × category × value, and the
    compute emits one plan row per mix row per month.
    """
    ctes, binds = build_mix_ctes(dim, basis_key, st_cd, maj_cat)
    sql = f"""
    {ctes},
    per AS (SELECT ST_CD, MAJ_CAT, COUNT(*) AS N FROM mixed GROUP BY 1, 2)
    SELECT (SELECT COUNT(*) FROM mixed)                  AS COMBOS,
           (SELECT COUNT(DISTINCT SUB_VALUE) FROM mixed) AS DIM_VALUES,
           (SELECT COUNT(*) FROM mixed WHERE CONT_SOURCE = 'NAT') AS NAT_COMBOS,
           COUNT(*)                                      AS ST_CATS,
           MAX(N)                                        AS MAX_PER_ST_CAT
      FROM per
    """
    return sql, binds


def derive_contribution(conn, dim: dict, basis_key: str, cont_from: str, cont_to: str,
                        st_cd, maj_cat, created_by) -> dict:
    """Rebuild this dimension's mix for the requested scope, then describe it.

    The DELETE is scoped to (DIM_COL [, ST_CD] [, MAJ_CAT]) so two dimensions —
    or two stores of one dimension — never clear each other's audit rows.
    """
    require_object('SLV_MTF_DYN_CONT')
    for obj in ('SLV_MTF_SALE_QTY', 'SLV_MTF_REVISED_DISP_QTY_WIDE',
                'SLV_TRF_STORE_MASTER', 'SLV_TRF_PRODUCT_HIERARCHY'):
        require_object(obj)

    dp: dict[str, Any] = {'d': dim['code']}
    parts = ['DIM_COL = @d']
    if st_cd:
        parts.append('ST_CD = @st'); dp['st'] = st_cd
    if maj_cat:
        parts.append('MAJ_CAT = @mc'); dp['mc'] = maj_cat
    sfdb.execute(f"DELETE FROM {CONT_TBL} WHERE {scope_clause(parts)}", dp, conn=conn)

    sql, binds = build_cont_sql(dim, basis_key, st_cd, maj_cat)
    binds.update({'cf': cont_from, 'ct': cont_to, 'by': created_by or 'system'})
    t0 = time.time()
    sfdb.execute(sql, binds, conn=conn)

    stat = sfdb.query_one(f"""
        SELECT COUNT(*) AS ROWS_,
               COUNT(DISTINCT SUB_VALUE) AS VALUES_,
               COUNT(DISTINCT ST_CD || '|' || MAJ_CAT) AS ST_CATS,
               SUM(CASE WHEN CONT_SOURCE = 'NAT' THEN 1 ELSE 0 END) AS NAT_ROWS
          FROM {CONT_TBL} WHERE {scope_clause(parts)}
    """, dp, conn=conn) or {}

    # THE LEAKAGE, NAMED. A store × category that has plan volume but reached
    # neither tier gets no rows, so its volume is simply absent from the
    # dimension grid — and the only visible symptom would be that the grid's
    # total sale sits slightly under the store × maj-cat plan's, which reads as
    # a rounding artefact rather than as missing categories. Counting it here
    # turns "97% of the parent" into "48 of 390 store × categories could not be
    # split, here they are".
    up: dict[str, Any] = {'d': dim['code']}
    upf = []
    if st_cd:
        upf.append('AND p.ST_CD = @st'); up['st'] = st_cd
    if maj_cat:
        upf.append('AND p.MAJ_CAT = @mc'); up['mc'] = maj_cat
    unalloc = sfdb.query_one(f"""
        WITH plan_vol AS ({_plan_volume_select()}
        )
        SELECT COUNT(*) AS N FROM plan_vol p
         WHERE NOT EXISTS (SELECT 1 FROM {CONT_TBL} c
                            WHERE c.DIM_COL = @d AND c.ST_CD = p.ST_CD
                              AND c.MAJ_CAT = p.MAJ_CAT)
           {' '.join(upf)}
    """, up, conn=conn) or {}

    return {
        'contRows': as_int(stat.get('ROWS_')),
        'dimValues': as_int(stat.get('VALUES_')),
        'contStoreCats': as_int(stat.get('ST_CATS')),
        'contInheritedRows': as_int(stat.get('NAT_ROWS')),
        'unallocatedStoreCats': as_int(unalloc.get('N')),
        'contMs': int((time.time() - t0) * 1000),
    }


# ═══════════════════════════════════════════════════════════════════════════════
# THE STORE × MAJ-CAT INPUTS — read once, they are small
# ═══════════════════════════════════════════════════════════════════════════════
def load_base_inputs(conn, start_month: int, end_month: int, st_cd, maj_cat) -> dict:
    """Everything that is NOT per dimension value: the same reads the store ×
    maj-cat engine does. 666 × 474 at worst, so these stay in memory for the
    whole run and are never re-read per store batch."""
    for obj in ('SLV_MTF_MONTH_CALENDAR', 'SLV_TRF_STORE_MASTER', 'SLV_DIM_PRODUCT',
                'SLV_MTF_BIN_CAPACITY',
                'SLV_MTF_DENSITY', 'SLV_MTF_SALE_QTY', 'SLV_MTF_REVISED_DISP_QTY_WIDE',
                'SLV_MTF_STORE_STOCK', 'SLV_MTF_STORE_COVER_DAYS',
                'SLV_MTF_GRT_CONTRIBUTION'):
        require_object(obj)

    rng: dict[str, Any] = {'s': start_month, 'e': end_month}
    months = normalise_months(sfdb.query(f"""
        SELECT MONTH_ID, CAL_YEAR, CAL_MONTH, MONTH_NM, MONTH_SEQ, MN_ST_DT, MN_END_DT
          FROM {SLV}.SLV_MTF_MONTH_CALENDAR
         WHERE MONTH_ID BETWEEN @s AND @e ORDER BY MONTH_ID
    """, rng, conn=conn))

    nxt = sfdb.query_one(
        f"SELECT MONTH_ID FROM {SLV}.SLV_MTF_MONTH_CALENDAR WHERE MONTH_ID > @e "
        "ORDER BY MONTH_ID LIMIT 1", {'e': end_month}, conn=conn)
    next_month_id = as_int(nxt['MONTH_ID']) if nxt else None

    # Store × category combos — identical query to aks_transfer_in_month's, so
    # the dynamic grid plans exactly the universe the parent plan does. That
    # "identical" is load-bearing: the universe is the Store Master × the
    # Product Master, with bin capacity LEFT JOINed for its two numbers. Change
    # it here without changing it there and the grid silently stops matching the
    # plan it is drilling into. See PRODUCT MASTER IS THE UNIVERSE in the header
    # of aks_transfer_in_month.py.
    cp: dict[str, Any] = {}
    store_f = cat_f = ''
    if st_cd:
        store_f = 'AND s.ST_CD = @st'; cp['st'] = st_cd
    if maj_cat:
        cat_f = 'AND p.MAJ_CAT = @mc'; cp['mc'] = maj_cat
    combos = rows_to_dicts(sfdb.query(f"""
        SELECT s.ST_CD, s.ST_NM, s.RDC_CD, s.RDC_NM, s.AREA, s.OP_DATE, s.STATUS,
               p.MAJ_CAT, p.SEG, b.BIN_CAP, b.BIN_CAP_DC_TEAM,
               IFNULL(p.SSN, 'OC') AS SSN,
               IFNULL(d.ACC_DENSITY, 1) AS ACC_DENSITY,
               IFNULL(d.AVG_DENSITY, 0) AS AVG_DENSITY
          FROM {SLV}.SLV_TRF_STORE_MASTER s
         CROSS JOIN {SLV}.SLV_DIM_PRODUCT p
          LEFT JOIN {SLV}.SLV_MTF_BIN_CAPACITY b ON b.MAJ_CAT = p.MAJ_CAT
          LEFT JOIN {SLV}.SLV_MTF_DENSITY d      ON d.MAJ_CAT = p.MAJ_CAT
         WHERE (s.STATUS IS NULL OR s.STATUS NOT IN ('CLOSED','INACTIVE'))
         {store_f} {cat_f}
    """, cp or None, conn=conn))
    for c in combos:
        c['SSN'] = ssn_out(c.get('SSN')) or 'OC'

    cm_sel = ', '.join(CM_COLS)
    sw: dict[str, Any] = {}
    wparts = []
    if st_cd:
        wparts.append('ST_CD = @st'); sw['st'] = st_cd
    if maj_cat:
        wparts.append('MAJ_CAT = @mc'); sw['mc'] = maj_cat
    w = ('WHERE ' + ' AND '.join(wparts)) if wparts else ''

    def wide_map(table: str) -> dict:
        m: dict = {}
        for r in sfdb.query(
            f"SELECT ST_CD, MAJ_CAT, {cm_sel} FROM {SLV}.{table} {w}", sw or None, conn=conn
        ):
            m.setdefault((r['ST_CD'] or '').strip(), {})[(r['MAJ_CAT'] or '').strip()] = [
                as_float(r.get(f'CM_{n}')) for n in CM_NUMS]
        return m

    sale_map = wide_map('SLV_MTF_SALE_QTY')
    disp_map = wide_map('SLV_MTF_REVISED_DISP_QTY_WIDE')
    disp_rows = sum(len(v) for v in disp_map.values())

    stk_extra = ''.join(f' AND {c} = @{k}' for c, k in (('ST_CD', 'st'), ('MAJ_CAT', 'mc'))
                        if k in sw)
    stk_map: dict = {}
    for r in sfdb.query(f"""
        SELECT ST_CD, MAJ_CAT, STK_QTY FROM {SLV}.SLV_MTF_STORE_STOCK
         WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM {SLV}.SLV_MTF_STORE_STOCK)
         {stk_extra}
    """, sw or None, conn=conn):
        stk_map.setdefault((r['ST_CD'] or '').strip(), {})[
            (r['MAJ_CAT'] or '').strip()] = as_float(r.get('STK_QTY'))

    # Cover days. The 30-day default for a missing slot is the algorithm's
    # contract, not a convenience — same as the parent engine.
    cov_w = 'WHERE ST_CD = @st' if st_cd else ''
    cover_map: dict = {}
    for r in sfdb.query(
        f"SELECT ST_CD, {cm_sel} FROM {SLV}.SLV_MTF_STORE_COVER_DAYS {cov_w}",
        {'st': st_cd} if st_cd else None, conn=conn
    ):
        cover_map[(r['ST_CD'] or '').strip()] = [
            30.0 if r.get(f'CM_{n}') is None else as_float(r.get(f'CM_{n}'), 30)
            for n in CM_NUMS]

    grt_map: dict = {}
    for r in sfdb.query(
        f"SELECT SSN, {cm_sel} FROM {SLV}.SLV_MTF_GRT_CONTRIBUTION", conn=conn
    ):
        grt_map[(ssn_out(r['SSN']) or '').strip().upper()] = [
            as_float(r.get(f'CM_{n}')) for n in CM_NUMS]

    del_pend_rdc: dict = {}
    try:
        require_object('SLV_MTF_DEL_PEND')
        dp_w = 'WHERE MAJ_CAT = @mc' if maj_cat else ''
        for r in sfdb.query(
            f"SELECT RDC_CD, MAJ_CAT, {cm_sel} FROM {SLV}.SLV_MTF_DEL_PEND {dp_w}",
            {'mc': maj_cat} if maj_cat else None, conn=conn
        ):
            del_pend_rdc[((r['RDC_CD'] or '').strip(), (r['MAJ_CAT'] or '').strip())] = [
                as_float(r.get(f'CM_{n}')) for n in CM_NUMS]
    except MissingSourceError:
        logger.warning("[aks-dyn-grid] SLV_MTF_DEL_PEND absent — delivery-pending is 0")

    dc_stk_map: dict = {}
    try:
        require_object('SLV_MTF_DC_STOCK')
        for r in sfdb.query(f"""
            SELECT RDC_CD, MAJ_CAT, DC_STK_Q, GRT_STK_Q FROM {SLV}.SLV_MTF_DC_STOCK
             WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM {SLV}.SLV_MTF_DC_STOCK)
        """, conn=conn):
            dc_stk_map[((r['RDC_CD'] or '').strip(), (r['MAJ_CAT'] or '').strip())] = {
                'dc': as_float(r.get('DC_STK_Q')), 'grt': as_float(r.get('GRT_STK_Q'))}
    except MissingSourceError:
        logger.warning("[aks-dyn-grid] SLV_MTF_DC_STOCK absent — DC stock is 0")

    return {
        'months': months, 'next_month_id': next_month_id, 'combos': combos,
        'sale_map': sale_map, 'disp_map': disp_map, 'stk_map': stk_map,
        'cover_map': cover_map, 'grt_map': grt_map,
        'del_pend_rdc': del_pend_rdc, 'dc_stk_map': dc_stk_map,
        'dispRowsRead': disp_rows,
        # Slot 0 of the wide views (db-scripts/443, utils/mtf_window).
        'window_start': load_window_start(sfdb, SLV, conn),
    }


# ═══════════════════════════════════════════════════════════════════════════════
# SPLITTING ONE STORE BATCH DOWN TO THE DIMENSION
# ═══════════════════════════════════════════════════════════════════════════════
def _seasonal_recap(disp: list[float], sale: list[float], ssn: str) -> tuple[list[float], int]:
    """The seasonal cap, at the dimension grain.

    Transcribed from segRevDispWideSql (planning-service/routes/akash/
    transferInMonth.js): for a seasonal category the display a slot may hold is
    capped by the sale still to come in the REST OF THE FISCAL YEAR — slots
    i+1..11 of the same row, since slot 0 is June. Slot 11 has no rest-of-year
    and so caps to 0, which is what the pre-wide range join did too.

    Non-seasonal categories are passed through. Returns (series, times it bit)
    so the caller can report whether the re-cap did anything at all.
    """
    seasonal = str(ssn or '').strip().upper() in season_groups.disp_capped()  # SLV_SEASON_GROUP
    n = len(disp)
    out = [0.0] * n
    bit = 0
    for i in range(n):
        d = disp[i]
        if d <= 0:
            continue
        if not seasonal:
            out[i] = d
            continue
        # The rest of the WINDOW (443: anchored on the calendar's first month).
        rest = sum(sale[i + 1:]) if i < n - 1 else 0.0
        if rest > 0:
            out[i] = d if d < rest else rest
            if out[i] < d - 1e-9:
                bit += 1
        else:
            bit += 1          # capped to zero: no sale left this fiscal year
    return out, bit


def _prov_key(st, cat, sub) -> tuple:
    """The (store, category, value) key that ties a plan row to its mix row.

    ONE definition, used by split_batch when it records the mix and by
    _stamp_provenance when it looks it up. They were two inline tuples first,
    and they did not strip the same fields: the plan row's ST_CD and MAJ_CAT
    come from SLV_TRF_STORE_MASTER / SLV_MTF_BIN_CAPACITY while the mix row's
    came out of the fact already TRIMmed, so a single trailing space in either
    master would have missed the lookup and left CONT_PCT and CONT_SOURCE NULL
    on rows that have a perfectly good mix behind them — and a NULL there is
    indistinguishable from "this could not be allocated".
    """
    return ((st or '').strip(), (cat or '').strip(), str(sub or ''))


def split_batch(cont_rows: list[dict], base: dict, first_slot: int) -> dict:
    """Turn one store batch's mix rows into the three maps the algorithm wants.

    sale = store sale × C, display = store display × C then re-capped, opening
    stock = store stock × C at the FIRST month's slot. Stock is a single
    position, not a series, so it can only be split by ONE slot's mix; the
    opening month's is the only one that is about the moment the stock is held.
    """
    sale_map, disp_map, stk_map = base['sale_map'], base['disp_map'], base['stk_map']
    # Each window slot reads the mix of the calendar month it falls in: the
    # C0..C11 mix is a Jun..May seasonal profile, the CM slots a dated window.
    ws = base.get('window_start')
    moy = [slot_june_index(ws, s) if ws else s % 12 for s in WSLOTS]
    sale_sub: dict = {}
    disp_sub: dict = {}
    stk_sub: dict = {}
    cont_by_key: dict = {}
    recap_bit = 0

    for r in cont_rows:
        st = (r['ST_CD'] or '').strip()
        cat = (r['MAJ_CAT'] or '').strip()
        sub = str(r['SUB_VALUE'] or '')
        c = [as_float(r.get(f'C{i}')) for i in SLOTS]

        st_sale = (sale_map.get(st) or {}).get(cat) or [0.0] * WINDOW_SLOTS
        st_disp = (disp_map.get(st) or {}).get(cat) or [0.0] * WINDOW_SLOTS

        sub_sale = [st_sale[i] * c[moy[i]] for i in WSLOTS]
        sub_disp_raw = [st_disp[i] * c[moy[i]] for i in WSLOTS]
        sub_disp, bit = _seasonal_recap(sub_disp_raw, sub_sale, (ssn_out(r.get('SSN')) or 'OC'))
        recap_bit += bit

        sale_sub.setdefault(st, {}).setdefault(cat, {})[sub] = sub_sale
        disp_sub.setdefault(st, {}).setdefault(cat, {})[sub] = sub_disp

        st_stk = (stk_map.get(st) or {}).get(cat) or 0.0
        if st_stk:
            stk_sub.setdefault(st, {}).setdefault(cat, {})[sub] = st_stk * c[first_slot]

        cont_by_key[_prov_key(st, cat, sub)] = (c[first_slot], r.get('CONT_SOURCE') or '')

    return {'sale_sub': sale_sub, 'disp_sub': disp_sub, 'stk_sub': stk_sub,
            'cont_by_key': cont_by_key, 'recapBit': recap_bit}


def _stamp_provenance(rows: list[dict], dim_code: str, cont_by_key, basis_key,
                      cont_from, cont_to, *, store_grain: bool) -> None:
    """DIM_COL and the CONT_* columns, onto every row.

    The algorithm functions write LEVEL — they are shared with the eight fixed
    sub-levels and must not be forked just to learn a new column name — so
    DIM_COL is set here and LEVEL is simply not in this table's insert list.

    The mix lookup goes through ``_prov_key``, the same builder split_batch used
    to record it — see that function for why a second inline copy was a bug.
    """
    for r in rows:
        r['DIM_COL'] = dim_code
        r['CONT_BASIS'] = basis_key
        r['CONT_FROM'] = cont_from
        r['CONT_TO'] = cont_to
        if store_grain:
            pct, srcv = cont_by_key.get(
                _prov_key(r.get('ST_CD'), r.get('MAJ_CAT'), r.get('SUB_VALUE')), (None, None))
            r['CONT_PCT'] = pct
            r['CONT_SOURCE'] = srcv


# ═══════════════════════════════════════════════════════════════════════════════
# THE RUN
# ═══════════════════════════════════════════════════════════════════════════════
def run_dyn_grid(req: DynGridRequest, conn, on_progress=None) -> dict:
    """Derive the mix, then walk the stores in batches computing and writing.

    ``conn`` belongs to the caller, matching the sub-level engine.
    """
    def prog(pct, stage):
        if on_progress:
            try:
                on_progress(pct, stage)
            except Exception:
                logger.warning("[aks-dyn-grid] progress callback failed at %s%%", pct)

    t0 = time.time()
    dim = _dim(req.dimCol)
    basis_key, _b = _basis(req.contBasis)

    require_object('MTF_IN_PLAN_DYN', schema='AKS_GOLD')
    if req.alsoRunPP:
        require_object('MTF_PP_PLAN_DYN', schema='AKS_GOLD')

    cont_from = req.contFrom
    cont_to = req.contTo
    if not cont_from or not cont_to:
        d_from, d_to = _default_window(basis_key, conn)
        cont_from = cont_from or d_from
        cont_to = cont_to or d_to

    prog(3, 'loading months and store x category combos')
    base = load_base_inputs(conn, req.startMonthId, req.endMonthId, req.stCd, req.majCat)
    months, combos = base['months'], base['combos']
    if not months:
        return {'ok': False, 'error': 'No months found in range'}
    if not combos:
        return {'ok': False, 'error': 'No store × category combos found'}

    first_slot = (as_int(months[0]['CAL_MONTH']) - 6) % 12

    prog(8, f"deriving the {dim['label']} mix from {basis_key} "
            f"({cont_from} to {cont_to})")
    cont_stat = derive_contribution(conn, dim, basis_key, cont_from, cont_to,
                                   req.stCd, req.majCat, req.createdBy)
    if not cont_stat['contRows']:
        return {
            'ok': False,
            'error': (
                f"No contribution mix could be measured for {dim['label']} "
                f"({dim['src']}) from {basis_key} between {cont_from} and {cont_to}. "
                f"Either the history window holds no sale for the requested scope, or "
                f"every article's {dim['src']} is blank. Nothing was written — a plan "
                f"split by an unmeasurable mix would be complete, plausible and "
                f"meaningless."
            ),
            'emptyContribution': True, **cont_stat,
        }

    # THE SIZE CHECK, BEFORE THE FIRST WRITE. contRows is one row per
    # store × category × value, so × months is the exact TRF row count.
    est_rows = cont_stat['contRows'] * len(months)
    if req.maxRows and est_rows > req.maxRows:
        return {
            'ok': False,
            'error': (
                f"This run would write about {est_rows:,} rows "
                f"({cont_stat['contRows']:,} store × category × {dim['label']} "
                f"combinations × {len(months)} months), over the {req.maxRows:,} row "
                f"limit. Nothing was written. Narrow the store, the category or the "
                f"month range, choose a coarser dimension, or raise maxRows if you "
                f"have the warehouse time for it."
            ),
            'tooLarge': True, 'estimatedRows': est_rows, **cont_stat,
        }

    # Scoped clear-out of BOTH outputs. MTF_PP_PLAN_DYN is absent from this list
    # on a TRF-only run, deliberately: alsoRunPP=False must leave the purchase
    # plan exactly as it was, not recompute it empty.
    prog(14, 'clearing the previous run for this scope')
    scopes: dict = {}
    targets = [('MTF_IN_PLAN_DYN', True)]
    if req.alsoRunPP:
        targets.append(('MTF_PP_PLAN_DYN', False))
    for tbl, store_grain in targets:
        dp: dict[str, Any] = {'d': dim['code'], 's': req.startMonthId, 'e': req.endMonthId}
        parts = ['DIM_COL = @d', 'MONTH_ID BETWEEN @s AND @e']
        if req.majCat:
            parts.append('MAJ_CAT = @mc'); dp['mc'] = req.majCat
        if req.stCd and store_grain:
            parts.append('ST_CD = @st'); dp['st'] = req.stCd
        where = scope_clause(parts)
        scopes[tbl] = (where, dp)
        gold_delete(conn, tbl, where, dp)

    # ── TRF, batched by store ────────────────────────────────────────────────
    by_store: dict = {}
    for c in combos:
        by_store.setdefault(c['ST_CD'], []).append(c)
    store_list = sorted(by_store)
    batch_n = max(1, int(req.storeBatch or 60))

    trf_total = 0
    recap_bit = 0
    trf_agg: dict = {}
    sale_rdc_sub: dict = {}
    seen_values: set = set()
    store_rdc = {c['ST_CD']: (c.get('RDC_CD') or '') for c in combos}
    rdc_cat_info: dict = {}
    for c in combos:
        k = ((c.get('RDC_CD') or ''), c['MAJ_CAT'])
        if k not in rdc_cat_info:
            rdc_cat_info[k] = {
                'RDC_NM': c.get('RDC_NM') or '', 'SSN': c.get('SSN') or 'OC', 'SEG': c.get('SEG'),
                'BIN_CAP': c.get('BIN_CAP'), 'BIN_CAP_DC_TEAM': c.get('BIN_CAP_DC_TEAM'),
            }

    c_sel = ', '.join(f'C{i}' for i in SLOTS)
    from ..algorithms.transfer_in_month import full_cover_rule
    algo_params = load_algo_params(conn)   # same Algo Config as the MAJ CAT plan
    full_cover = full_cover_rule(algo_params)   # Cover Sale rule, None = off
    for bi in range(0, len(store_list), batch_n):
        batch = store_list[bi:bi + batch_n]
        pct = 18 + round(62 * bi / max(len(store_list), 1))
        prog(pct, f"transfer in — stores {bi + 1}-{bi + len(batch)} of {len(store_list)}")

        st_list = ', '.join(f"'{s}'" for s in (str(x).replace("'", "''") for x in batch))
        cp: dict[str, Any] = {'d': dim['code']}
        extra = ''
        if req.majCat:
            extra = 'AND MAJ_CAT = @mc'; cp['mc'] = req.majCat
        cont_rows = rows_to_dicts(sfdb.query(f"""
            SELECT ST_CD, MAJ_CAT, SUB_VALUE, SSN, CONT_SOURCE, {c_sel}
              FROM {CONT_TBL}
             WHERE DIM_COL = @d AND ST_CD IN ({st_list}) {extra}
        """, cp, conn=conn))
        if not cont_rows:
            continue

        split = split_batch(cont_rows, base, first_slot)
        recap_bit += split['recapBit']
        for cats in split['sale_sub'].values():
            for subs in cats.values():
                seen_values.update(subs)

        batch_combos = [c for s in batch for c in by_store.get(s, [])]
        rows = compute_transfer_in_month_sub(
            level=dim['code'], months=months, combos=batch_combos,
            sale_sub_map=split['sale_sub'], disp_sub_map=split['disp_sub'],
            sub_stk_map=split['stk_sub'], cover_map=base['cover_map'],
            created_by=req.createdBy, window_start=base['window_start'],
            full_cover=full_cover, params=algo_params,
        )
        if not rows:
            continue

        _stamp_provenance(rows, dim['code'], split['cont_by_key'], basis_key,
                          cont_from, cont_to, store_grain=True)
        trf_total += gold_write(conn, 'MTF_IN_PLAN_DYN', DYN_TRF_COLS, rows)

        if req.alsoRunPP:
            # Fold this batch into the RDC-grain accumulators. These are the ONLY
            # things that survive a batch, and they are 2 RDCs wide, so the peak
            # memory of the whole run is one batch plus this.
            for key, per_month in build_trf_agg_sub(rows).items():
                dst = trf_agg.setdefault(key, {})
                for mid, slot in per_month.items():
                    tgt = dst.setdefault(mid, {k: 0.0 for k in slot})
                    for k, v in slot.items():
                        tgt[k] = tgt.get(k, 0.0) + v
            for st, cats in split['sale_sub'].items():
                rdc = store_rdc.get(st, '')
                for cat, subs in cats.items():
                    for sub, arr in subs.items():
                        acc = sale_rdc_sub.setdefault((rdc, cat, str(sub)), [0.0] * WINDOW_SLOTS)
                        for i in WSLOTS:
                            acc[i] += arr[i]
        del split, rows, cont_rows

    # ── PP, once, from the accumulators ──────────────────────────────────────
    pp_total = 0
    if req.alsoRunPP and trf_agg:
        prog(84, 'purchase plan')

        # DC stock has no dimension breakdown anywhere, so it is split by the
        # RDC's own share of sale ACROSS THE WHOLE WINDOW (the flat mix) rather
        # than by one month's — a stock position at the DC is not attributable
        # to a single month, and using the opening month's mix would swing the
        # whole DC plan on one month's vendor mix.
        denom_flat: dict = {}
        for (rdc, cat, sub), arr in sale_rdc_sub.items():
            denom_flat[(rdc, cat)] = denom_flat.get((rdc, cat), 0.0) + sum(arr)
        dc_stk_sub: dict = {}
        for (rdc, cat, sub), arr in sale_rdc_sub.items():
            src = base['dc_stk_map'].get((rdc, cat))
            if not src:
                continue
            tot = denom_flat.get((rdc, cat), 0.0)
            share = (sum(arr) / tot) if tot else 0.0
            dc_stk_sub[(rdc, cat, sub)] = {'dc': src['dc'] * share,
                                           'grt': src['grt'] * share}

        # Delivery pending is RDC × category and splits by each month's OWN sale
        # share — it is a flow, unlike the stock position above. Same rule as the
        # fixed sub-level engine.
        denom_m: dict = {}
        for (rdc, cat, sub), arr in sale_rdc_sub.items():
            d = denom_m.setdefault((rdc, cat), [0.0] * WINDOW_SLOTS)
            for i in WSLOTS:
                d[i] += arr[i]
        del_pend_sub: dict = {}
        for (rdc, cat, sub), arr in sale_rdc_sub.items():
            dp_arr = base['del_pend_rdc'].get((rdc, cat))
            if not dp_arr:
                continue
            d = denom_m.get((rdc, cat), [0.0] * WINDOW_SLOTS)
            del_pend_sub[(rdc, cat, sub)] = [
                (dp_arr[i] * (arr[i] / d[i])) if d[i] else 0.0 for i in WSLOTS]

        combos_sub = []
        for (rdc, cat, sub) in trf_agg:
            info = rdc_cat_info.get((rdc, cat), {})
            combos_sub.append({
                'RDC_CD': rdc, 'RDC_NM': info.get('RDC_NM', ''), 'MAJ_CAT': cat,
                'SSN': info.get('SSN', 'OC'), 'SEG': info.get('SEG'), 'BIN_CAP': info.get('BIN_CAP'),
                'BIN_CAP_DC_TEAM': info.get('BIN_CAP_DC_TEAM'), 'SUB_VALUE': sub,
            })

        pp_rows = compute_purchase_plan_month_sub(
            level=dim['code'], months=months, combos_sub=combos_sub,
            trf_agg_map=trf_agg, next_month_id=base['next_month_id'],
            sale_rdc_sub_map=sale_rdc_sub, dc_stk_sub_map=dc_stk_sub,
            grt_map=base['grt_map'], del_pend_sub_map=del_pend_sub,
            created_by=req.createdBy, window_start=base['window_start'],
            params=algo_params,
        )
        _stamp_provenance(pp_rows, dim['code'], None, basis_key, cont_from, cont_to,
                          store_grain=False)
        pp_total = gold_write(conn, 'MTF_PP_PLAN_DYN', DYN_PP_COLS, pp_rows)

    prog(95, 'checking the grain')
    if trf_total:
        w, p = scopes['MTF_IN_PLAN_DYN']
        assert_no_duplicates(conn, 'MTF_IN_PLAN_DYN',
                             ['DIM_COL', 'ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'MONTH_ID'], w, p)
    if pp_total:
        w, p = scopes['MTF_PP_PLAN_DYN']
        assert_no_duplicates(conn, 'MTF_PP_PLAN_DYN',
                             ['DIM_COL', 'RDC_CD', 'MAJ_CAT', 'SUB_VALUE', 'MONTH_ID'], w, p)

    elapsed_ms = int((time.time() - t0) * 1000)
    prog(100, f'done — trf={trf_total} pp={pp_total}')
    return {
        'ok': True, 'dimCol': dim['code'], 'dimLabel': dim['label'],
        'dimSrc': dim['src'],
        'trfRows': trf_total, 'ppRows': pp_total,
        'months': len(months), 'combos': len(combos),
        'dimValuesUsed': len(seen_values),
        'contBasis': basis_key, 'contFrom': cont_from, 'contTo': cont_to,
        'dispRowsRead': base['dispRowsRead'],
        'dispSlotsRetightened': recap_bit,
        'elapsed_ms': elapsed_ms, **cont_stat,
    }


# ═══════════════════════════════════════════════════════════════════════════════
# ROUTES
# ═══════════════════════════════════════════════════════════════════════════════
@router.get('/dyn-grid/dims')
def list_dims():
    """The dimension catalogue. Grouped, labelled, and flagged for cardinality.

    Served from the same PROD_ATTR_MAP the MIS report maintains (plus
    MAP_ATTR_MAP, the rationalisation pair), so a column added to the product
    master and exposed there appears here with no edit.
    """
    dims = sorted(DIM_CATALOGUE.values(), key=lambda d: (d['group'], d['label']))
    return {
        'ok': True, 'count': len(dims), 'dims': dims,
        'bases': [{'code': k, 'label': v['label']} for k, v in BASES.items()],
        'source': PROD_TBL,
    }


@router.post('/dyn-grid/preview')
def preview_dyn_grid(req: DynPreviewRequest):
    """How big would this be, and is the mix measurable — WITHOUT writing.

    This exists because the honest answer to "can I plan by colour?" is a
    number, and the alternative to showing it beforehand is a run that stalls
    for twenty minutes and then refuses.

    It runs the RUN'S OWN mix chain (build_preview_sql → build_mix_ctes) and
    counts its output, so COMBOS is the exact TRF row count per month rather
        than a proxy for it. An earlier version counted the raw history instead
    and promised 2,469 combinations where the run produced 2,077.
    """
    try:
        dim = _dim(req.dimCol)
        basis_key, _b = _basis(req.contBasis)
    except ValueError as exc:
        return {'ok': False, 'error': str(exc)}

    try:
        with sfdb.session(warehouse=sfdb.COMPUTE_WH) as conn:
            cont_from, cont_to = req.contFrom, req.contTo
            if not cont_from or not cont_to:
                d_from, d_to = _default_window(basis_key, conn)
                cont_from = cont_from or d_from
                cont_to = cont_to or d_to

            n_months = 0
            if req.startMonthId and req.endMonthId:
                n_months = as_int(sfdb.scalar(
                    f"SELECT COUNT(*) FROM {SLV}.SLV_MTF_MONTH_CALENDAR "
                    "WHERE MONTH_ID BETWEEN @s AND @e",
                    {'s': req.startMonthId, 'e': req.endMonthId}, conn=conn) or 0)

            sql, binds = build_preview_sql(dim, basis_key, req.stCd, req.majCat)
            binds.update({'cf': cont_from, 'ct': cont_to})
            row = sfdb.query_one(sql, binds, conn=conn) or {}

            combos = as_int(row.get('COMBOS'))
            st_cats = as_int(row.get('ST_CATS'))
            return {
                'ok': True,
                'dimCol': dim['code'], 'dimLabel': dim['label'], 'dimSrc': dim['src'],
                'contBasis': basis_key, 'contFrom': cont_from, 'contTo': cont_to,
                'months': n_months,
                'combos': combos,
                'dimValues': as_int(row.get('DIM_VALUES')),
                'storeCats': st_cats,
                'maxValuesPerStoreCat': as_int(row.get('MAX_PER_ST_CAT')),
                'avgValuesPerStoreCat': round(combos / st_cats, 2) if st_cats else 0,
                # Exact, not estimated — one mix row per store x category x value,
                # one plan row per mix row per month. The name is kept for the
                # page's sake; the number is arithmetic.
                'estimatedTrfRows': combos * n_months if n_months else None,
                # How much of the grid would rest on an INHERITED national mix
                # rather than the store's own history. Free here (the same chain
                # already tags every row) and the other thing worth knowing
                # before committing to a run.
                'inheritedCombos': as_int(row.get('NAT_COMBOS')),
                'highCardinality': dim['highCardinality'],
            }
    except MissingSourceError as exc:
        return {'ok': False, 'error': str(exc), 'missingSource': True}
    except Exception as exc:
        logger.error("[aks-dyn-grid/preview] %s", exc, exc_info=True)
        return {'ok': False, 'error': str(exc)}


@router.post('/dyn-grid-month')
def execute_dyn_grid(req: DynGridRequest):
    try:
        dim = _dim(req.dimCol)
        _basis(req.contBasis)
    except ValueError as exc:
        return {'ok': False, 'error': str(exc)}

    job_type = 'DYN_GRID'

    if not req.runInBackground:
        t0 = time.time()
        jid = job_begin(job_type, job_scope_label(
            'foreground', DIM=dim['code'], ST_CD=req.stCd, MAJ_CAT=req.majCat,
            MONTHS=f"{req.startMonthId}-{req.endMonthId}"))
        try:
            with sfdb.session(warehouse=sfdb.COMPUTE_WH) as conn:
                res = run_dyn_grid(req, conn)
            ms = int((time.time() - t0) * 1000)
            if res.get('ok'):
                job_finish(jid, rows=(res.get('trfRows', 0) or 0) + (res.get('ppRows', 0) or 0),
                           combos=res.get('combos', 0), elapsed_ms=ms)
            else:
                job_finish(jid, error=str(res.get('error', 'failed')), elapsed_ms=ms)
            return res
        except MissingSourceError as exc:
            logger.error("[aks-dyn-grid] MISSING SOURCE: %s", exc)
            job_finish(jid, error=str(exc), elapsed_ms=int((time.time() - t0) * 1000))
            return {'ok': False, 'error': str(exc), 'missingSource': True}
        except Exception as exc:
            logger.error("[aks-dyn-grid] ERROR: %s", exc, exc_info=True)
            job_finish(jid, error=str(exc), elapsed_ms=int((time.time() - t0) * 1000))
            return {'ok': False, 'error': str(exc)}

    # Background — an isolated subprocess, as the monthly TRF and sub-level
    # engines use, so uvicorn's loop is never blocked by a multi-million-row run.
    job_id = str(uuid.uuid4())
    job_insert(job_id, job_type)
    script = os.path.normpath(os.path.join(
        os.path.dirname(__file__), '..', 'worker', 'aks_run_dyn_grid.py'))
    log_dir = os.path.join(os.path.dirname(__file__), '..', '..', 'logs')
    os.makedirs(log_dir, exist_ok=True)
    log_path = os.path.join(log_dir, f'aks_dyn_grid_{job_id}.log')
    log_fh = open(log_path, 'w')
    subprocess.Popen([sys.executable, script, job_id, json.dumps(req.dict())],
                     stdout=log_fh, stderr=log_fh)
    logger.info("[aks-dyn-grid] background run started: job_id=%s dim=%s log=%s",
                job_id, dim['code'], log_path)
    return {'ok': True, 'async': True, 'job_id': job_id}


@router.get('/dyn-grid-month/status/{job_id}')
def get_dyn_grid_status(job_id: str):
    return job_status(job_id)
