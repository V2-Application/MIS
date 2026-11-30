"""
aks_month_plan_algo.py — AKASH SIR MODULE (P2) : Snowflake data access for the
monthly Sale Plan compute engine.

WHAT THIS FILE IS
-----------------
The monthly plan mathematics live in Python and STAY in Python. This module is
the data-access layer that the three ported route modules share:

    aks_month_plan.py             agg / export / save
    aks_month_plan_rows.py        save-rows / stage / stage-from-db
    aks_month_plan_export_rows.py export-rows

Every formula helper is imported unchanged from the existing modules:

    app.utils.plan_formulas        create_plan_helpers, rev_lysp_qty_for_row
    app.routes.month_plan_algo     compute_row_finals and the scalar helpers

Nothing in this file computes a plan number. What changed relative to the MSSQL
originals is exactly three things: WHERE the rows come from, HOW they are
written, and the T-SQL -> Snowflake dialect. The formulas, the rounding, the
column order and the edge cases are byte-identical by construction, because they
are the same code objects.

TABLE MAP — every name below was read from V2RETAIL.INFORMATION_SCHEMA, never
from the plan document (lesson 1). The surprises are called out inline.

    dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA -> AKS_SILVER.SLV_FCT_MTH_REF
    dbo.ST_MASTER                          -> AKS_SILVER.SLV_DIM_STORE
    dbo.PRODUCT_MASTER                     -> AKS_SILVER.SLV_DIM_PRODUCT
    dbo.STORE_RXL                          -> AKS_SILVER.SLV_STORE_RXL
    dbo.STORE_MONTH_DISP                   -> AKS_SILVER.SLV_STORE_MONTH_DISP
    dbo.MONTH_PLAN_REF_CONFIG              -> AKS_SILVER.SLV_MONTH_PLAN_REF_CONFIG
    dbo.MONTH_PLAN_RESULT                  -> AKS_GOLD.GLD_MONTH_PLAN_RESULT
    dbo.MONTH_PLAN_RESULT_STAGE            -> AKS_SILVER.SLV_MONTH_PLAN_RESULT_STAGE
    dbo.MONTH_PLAN_SAVE_LOG                -> AKS_OPS.MONTH_PLAN_SAVE_LOG

FIVE THINGS THAT WOULD HAVE SILENTLY CHANGED THE NUMBERS
--------------------------------------------------------
1. ``FY`` vs ``FY_YEAR``. The plan tables spell the fiscal year ``FY``; the
   Master Data reference tables spell it ``FY_YEAR``. Both appear in one query:
   SLV_FCT_MTH_REF is read on FY_YEAR, GLD_MONTH_PLAN_RESULT is written on FY.
   Neither is "fixed".

2. ``ISNULL(int_col, '')`` IS NOT ``COALESCE(int_col, '')``. T-SQL's ISNULL
   returns the type of its FIRST argument, so ``ISNULL(sm.REF_GRP_NEW, '')`` on
   an ``int`` column converts '' to **0** and yields int 0 — verified live:
   ``SELECT ISNULL(CAST(NULL AS INT), '')`` -> ``(0, 'int')``. SLV_DIM_STORE
   types REF_GRP_NEW / REF_GRP_OLD as NUMBER(10,0), so the faithful translation
   is ``COALESCE(sm.REF_GRP_NEW, 0)``. Writing ``COALESCE(..., '')`` would be a
   type error, and "fixing" it to ``COALESCE(TO_VARCHAR(...), '')`` would store
   '' where MSSQL stores '0' — a difference no assertion would catch, because
   both are falsy and both format identically inside the map keys.

3. ``AVG`` OVER A DECIMAL DOES NOT MEAN THE SAME THING IN THE TWO ENGINES.
   MSSQL ``AVG(decimal(18,4))`` returns ``decimal(38,6)`` and **truncates**;
   Snowflake returns ``NUMBER(38,10)`` and keeps the digits. Verified live on
   AVG of (1.0001, 0, 0): MSSQL ``0.333366``, Snowflake ``0.3333666667``. Left
   alone that is a 1e-7 relative error injected into every base-period average,
   which then propagates through REV Bx Act Qty into Plan Qty. ``_mk_cond``
   therefore wraps every AVG in ``TRUNCATE(..., 6)``. See _AVG_SCALE.

4. UPPERCASE KEYS. Snowflake returns ``{'MAJ_CAT': ...}``. The engine reads
   lower-case aliases like ``r.get('asp')`` and ``r.get('rxl_value')``, which
   would come back None and turn a plan column into zero. Two defences: the
   SELECTs alias with quoted lower-case identifiers so the shape matches the
   T-SQL result exactly, and ``sfdb.Row`` is case-insensitive anyway.

5. ``Decimal`` AND ``float`` DO NOT MIX. pyodbc and the Snowflake connector both
   return ``decimal.Decimal`` for a NUMBER/decimal column, and the engine
   multiplies those by floats (``asp_v * plan_qty``). In Python that is a
   TypeError, not a coercion — which is why the two DB-reading MSSQL routes
   cannot currently run (see the note on ``to_py``). Every row this module reads
   goes through ``to_py`` first, exactly as the live NDJSON path already did by
   accident of JSON encoding.
"""

from __future__ import annotations

import json
import logging
import re
from datetime import date as _dt_date, datetime as _dt_datetime
from decimal import Decimal
from typing import Any, Dict, Iterable, List, Sequence

from .. import sfdb
from ..utils.plan_formulas import GM_CAP_KEY

# The algorithm. Imported, never reimplemented — month_plan_algo.py is pure
# Python with no DB access, so it ports by import.
from .month_plan_algo import (  # noqa: F401  (re-exported for the route modules)
    compute_row_finals,
    _MONTH_NAMES,
)

logger = logging.getLogger(__name__)


# ── Physical table names ──────────────────────────────────────────────────────
SILVER = sfdb.SILVER
GOLD = sfdb.GOLD
OPS = sfdb.OPS

T_MTH_REF = f"{SILVER}.SLV_FCT_MTH_REF"
# The PLANNING store universe, not the raw table: SLV_DIM_STORE also holds the 39
# non-store plants (RDCs, hubs, offices) as of db-script 337, and every one of them
# would otherwise arrive here as a store. The view is that table minus the plants.
T_DIM_STORE = f"{SILVER}.VW_DIM_STORE_PLANNING"
T_DIM_PRODUCT = f"{SILVER}.SLV_DIM_PRODUCT"
T_STORE_RXL = f"{SILVER}.SLV_STORE_RXL"
T_STORE_MONTH_DISP = f"{SILVER}.SLV_STORE_MONTH_DISP"
T_REF_CONFIG = f"{SILVER}.SLV_MONTH_PLAN_REF_CONFIG"

# NOT "SLV_MONTH_PLAN_STAGE". The plan document and the P2 brief both call the
# staging table that; INFORMATION_SCHEMA says SLV_MONTH_PLAN_RESULT_STAGE, and
# aksRegistry.saleplan.js explains why (Silver names are derived from the source
# object, so an invented shorter name is one more thing that can drift). The
# physical object is what this module talks to.
T_STAGE = f"{SILVER}.SLV_MONTH_PLAN_RESULT_STAGE"

T_RESULT = f"{GOLD}.GLD_MONTH_PLAN_RESULT"
T_DAY_WISE = f"{GOLD}.GLD_MONTH_PLAN_DAY_WISE"
T_SAVE_LOG = f"{OPS}.MONTH_PLAN_SAVE_LOG"

# MSSQL AVG(decimal(18,4)) -> decimal(38,6), truncated. Verified live; see the
# module docstring item 3. Changing this number changes every base average.
_AVG_SCALE = 6


# ── aks_target ────────────────────────────────────────────────────────────────
def is_snowflake(req) -> bool:
    """True when planning-service asked for the Snowflake target.

    ``routes/akash/salePlan.js`` posts ``aks_target: 'snowflake'`` and then
    COUNTS what landed in AKS_GOLD / AKS_SILVER, answering 502 if nothing did.
    Anything else (a plain request from the live MSSQL frontend) must reach the
    untouched pyodbc engine, so the dispatchers in the route modules fall
    through rather than guessing.
    """
    v = getattr(req, "aks_target", None)
    if v is None and isinstance(req, dict):
        v = req.get("aks_target")
    return str(v or "").strip().lower() == "snowflake"


# ── Value coercion ────────────────────────────────────────────────────────────
def to_py(v):
    """Normalise one Snowflake cell to what the engine expects.

    ``Decimal`` -> ``float``, everything else untouched (``date`` stays a
    ``date`` because ``_days_for_row`` / ``_month_year_str`` branch on
    ``hasattr(md, 'year')``, and ``int`` stays ``int``).

    THIS IS NOT A COSMETIC CHOICE. The engine does ``asp_v * plan_qty`` where
    ``plan_qty`` is a float from ``round(...)/10``; with ``asp_v`` left as a
    ``Decimal`` that is ``TypeError: unsupported operand type(s) for *:
    'decimal.Decimal' and 'float'``. The MSSQL ``/compute/month-plan-agg`` route
    never hit it because it JSON-encodes with ``float(v) if isinstance(v,
    Decimal)`` before the rows reach any formula, and the live save path
    (``save-rows`` / ``stage``) receives those already-floated rows back over
    HTTP. The two routes that go straight from pyodbc into the formulas —
    ``month-plan-export`` and ``month-plan-save`` — do NOT have that conversion
    and raise on the first row with a non-null ASP. Reproduced live:
    ``Decimal('2.5') * 2.0 -> TypeError``, and ``PRODUCT_MASTER.ASP`` comes back
    as ``Decimal('224.0000')``.

    So this port applies the conversion the working path already relied on. That
    is the one deliberate behavioural difference from the MSSQL originals, and it
    is reported as a defect found rather than a change made.
    """
    if isinstance(v, Decimal):
        return float(v)
    return v


def rows_to_dicts(rows: Iterable[sfdb.Row]) -> List[Dict[str, Any]]:
    """Materialise Snowflake rows as plain dicts with engine-ready values."""
    return [{k: to_py(v) for k, v in r.items()} for r in rows]


def json_safe(v):
    """Value shaped for the NDJSON stream — mirrors the MSSQL agg encoder."""
    if isinstance(v, Decimal):
        return float(v)
    if hasattr(v, "isoformat"):
        return v.isoformat()
    return v


# ── Month Ref Config ──────────────────────────────────────────────────────────
def load_ref_active_flags(fy) -> Dict[int, Dict[str, bool]]:
    """Snowflake port of ``app.db.load_ref_active_flags``.

    Returns ``{calendar_month(1-12): {'b1','b2','b3','b4','min_rxl','min_lysp'}}``.

    THE ORDINAL CONVERSION IS THE POINT OF THIS FUNCTION AND IT IS NOT A BUG.
    ``SLV_MONTH_PLAN_REF_CONFIG.FY_MONTH`` is the FISCAL ordinal (Apr=1 .. Mar=12).
    ``SLV_FCT_MTH_REF.FY_MONTH`` — same column name, different table family — is
    the CALENDAR month. The plan rows carry the calendar month, so the config key
    is converted here (ord 1-9 -> +3 = Apr..Dec, ord 10-12 -> -9 = Jan..Mar) and
    neither column is renamed.

    A term is active iff its flag is truthy; 0 / NULL / FALSE are off. Months
    absent from the result have no config row and the caller treats them as
    all-active. Any error returns {} — same contract as the MSSQL original, so a
    Snowflake hiccup degrades to "no gating" instead of failing the save.
    """
    flags: Dict[int, Dict[str, bool]] = {}
    try:
        # B1_GR..B4_GR (db-scripts/545) are TRI-STATE: True / False / None, where
        # None = unset = ON (aks_month_plan_finals.gr_on). A table without
        # them yet falls back to the old SELECT, so a missing migration cannot
        # silently switch the whole Month Ref Config off.
        try:
            rows = sfdb.query(
                f"SELECT FY_MONTH, BASE1, BASE2, BASE3, BASE4, MIN_RXL_GR, MIN_LYSP, "
                f"B1_GR, B2_GR, B3_GR, B4_GR "
                f"FROM {T_REF_CONFIG} WHERE FY = @fy",
                {"fy": str(fy)},
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("[aks-month-plan] ref config B1_GR..B4_GR unreadable (treated as on): %s", exc)
            rows = sfdb.query(
                f"SELECT FY_MONTH, BASE1, BASE2, BASE3, BASE4, MIN_RXL_GR, MIN_LYSP "
                f"FROM {T_REF_CONFIG} WHERE FY = @fy",
                {"fy": str(fy)},
            )
        # The MSSQL bit column arrives as True/1; Snowflake types these BOOLEAN.
        # Accept both spellings so the predicate does not depend on the driver.
        def on(v):
            return v is True or v == 1

        for row in rows:
            ordm = int(row["FY_MONTH"])
            cal_m = ordm + 3 if ordm <= 9 else ordm - 9
            flags[cal_m] = {
                "b1": on(row["BASE1"]), "b2": on(row["BASE2"]),
                "b3": on(row["BASE3"]), "b4": on(row["BASE4"]),
                "min_rxl": on(row["MIN_RXL_GR"]), "min_lysp": on(row["MIN_LYSP"]),
            }
            for n in (1, 2, 3, 4):
                v = row.get(f"B{n}_GR")
                flags[cal_m][f"b{n}_gr"] = None if v is None else on(v)
    except Exception as exc:  # noqa: BLE001 - same swallow as the MSSQL original
        logger.warning("[aks-month-plan] ref config load failed (all terms active): %s", exc)
        return {}
    return flags


_ALL_FLAGS_ON = {"b1": True, "b2": True, "b3": True, "b4": True,
                 "min_rxl": True, "min_lysp": True}


def make_ref_flags_fn(ref_active, zero_plan_pairs=None):
    def _fn(r):
        return ref_active.get(int(r.get("FY_MONTH") or 0), _ALL_FLAGS_ON)
    # Algo Config "Zero Plan — Store x Division": Plan Qty = 0 for these pairs in
    # every plan month. plan_formulas.plan_qty_for_row reads it as .zero_plan.
    # Non-negative plan columns on every AKS path (plan_formulas reads .nonneg).
    _fn.nonneg = True
    # LISTING on every AKS path (plan_formulas reads .listing).
    _fn.listing = listing_of
    # Internal GR = template AH blend for APP (plan_formulas reads .subdiv_blend).
    _fn.subdiv_blend = True
    # MIN RXL GR% QTY = REV LYSP QTY-2 x (1 + RXL_GR x Min RXL GR% season %).
    _fn.rxl_share = True
    # REV LYSP QTY-1 / QTY-2 cell-for-cell as the SALE REVIEW TEMPLATE (floor 0,
    # QTY-2 only when QTY-1 > 0 and LYSP Value > 0).
    _fn.excel_rev = True
    pairs = norm_zero_plan_pairs(zero_plan_pairs)
    if pairs:
        def _zero(r):
            st = str(r.get("ST_CD") or r.get("st_cd") or "").strip().upper()
            divs = pairs.get(st)
            if not divs:
                return False
            div = str(r.get("div_cat") or r.get("DIV_CAT") or "").strip().upper()
            return div in divs
        _fn.zero_plan = _zero
    return _fn


def listing_of(r):
    """SALE REVIEW TEMPLATE col AO: 1 for APP; 1 for GM only when the store
    displays the category (DISP-QTY > 0); 0 otherwise."""
    seg = str(r.get("seg") or r.get("SEG") or "").strip().upper()
    if seg == "APP":
        return 1
    if seg == "GM":
        try:
            return 1 if float(r.get("disp_value") or 0) > 0 else 0
        except (TypeError, ValueError):
            return 0
    return 0


def norm_zero_plan_pairs(raw):
    """[{st_cd, divs:[...]}, ...] -> {ST_CD: {DIV, ...}} (upper-cased, blanks dropped)."""
    out = {}
    for p in raw or []:
        if not isinstance(p, dict):
            continue
        st = str(p.get("st_cd") or "").strip().upper()
        divs = {str(d).strip().upper() for d in (p.get("divs") or []) if str(d or "").strip()}
        if st and divs:
            out.setdefault(st, set()).update(divs)
    return out


# ── Season-% parameter maps (verbatim from the originals) ──────────────────────
def attach_gm_cap(cap_yms, req):
    """Sale Growth % Cap for GM — carried inside the cap map (see
    plan_formulas.GM_CAP_KEY) so the shared lookups resolve it per row's SEG.
    Neither field sent -> nothing attached -> GM uses the APP cap, as before."""
    raw = getattr(req, 'sale_q_cap_gm_by_year_month_season', None) or {}
    gm_def = getattr(req, 'sale_q_cap_gm_default_pct', None)
    if raw or gm_def is not None:
        cap_yms[GM_CAP_KEY] = {
            'by_ym': {int(yr): {int(m): dict(s) for m, s in months.items()}
                      for yr, months in raw.items()},
            'default': float(gm_def) if gm_def is not None else None,
        }
    return cap_yms


def attach_gm(yms, raw, gm_def):
    """The GM grid of ANY month x season % map, carried inside it under
    GM_CAP_KEY exactly as the cap's is, so plan_formulas.seg_pct resolves it per
    row's SEG. Nothing sent -> nothing attached -> GM uses the APP value."""
    raw = raw or {}
    if raw or gm_def is not None:
        yms[GM_CAP_KEY] = {
            'by_ym': {int(yr): {int(m): dict(s) for m, s in months.items()}
                      for yr, months in raw.items()},
            'default': float(gm_def) if gm_def is not None else None,
        }
    return yms


def attach_gm_refs(req, base_maps=None, min_rxl_map=None, min_lysp_map=None):
    """APP / GM split of Base 1-4 %, Min RXL GR % and Min LYSP % (Configuration
    tabs, AKS only): the GM grids travel in ref_pct.<TYPE>.gm_* and in
    min_lysp_gm_*. Attached into the maps the shared lookups already receive,
    so no shared signature changes and a SQL Server request (no GM keys) is
    resolved exactly as before."""
    rp = getattr(req, 'ref_pct', None) or {}
    for bi, m in (base_maps or {}).items():
        sl = rp.get(f"B{bi}") or {}
        attach_gm(m, sl.get("gm_by_year_month_season"), sl.get("gm_default_pct"))
    if min_rxl_map is not None:
        sl = rp.get("MIN_RXL_GR") or {}
        attach_gm(min_rxl_map, sl.get("gm_by_year_month_season"), sl.get("gm_default_pct"))
    if min_lysp_map is not None:
        attach_gm(min_lysp_map, getattr(req, 'min_lysp_gm_by_year_month_season', None),
                  getattr(req, 'min_lysp_gm_default_pct', None))


def build_cap_base_maps(req):
    cap_yms = {int(yr): {int(m): dict(s) for m, s in months.items()}
               for yr, months in (req.sale_q_cap_by_year_month_season or {}).items()}
    attach_gm_cap(cap_yms, req)
    cap_fb = float(req.sale_q_cap_default_pct if req.sale_q_cap_default_pct is not None else 200)
    rp = req.ref_pct or {}
    base_maps, base_fbs = {}, {}
    for bi in (1, 2, 3, 4):
        sl = rp.get(f"B{bi}") or {}
        raw = sl.get("by_year_month_season") or {}
        base_maps[bi] = {int(yr): {int(m): dict(s) for m, s in months.items()}
                         for yr, months in raw.items()}
        base_fbs[bi] = float(sl.get("default_pct") if sl.get("default_pct") is not None else 100)
    attach_gm_refs(req, base_maps=base_maps)
    return cap_yms, cap_fb, base_maps, base_fbs


def build_min_rxl_map(req):
    sl = (req.ref_pct or {}).get("MIN_RXL_GR") or {}
    raw = sl.get("by_year_month_season") or {}
    m = {int(yr): {int(mo): dict(s) for mo, s in months.items()} for yr, months in raw.items()}
    fb = float(sl.get("default_pct") if sl.get("default_pct") is not None else 100)
    attach_gm_refs(req, min_rxl_map=m)
    return m, fb


# ── SQL literal helpers (identical to the originals) ──────────────────────────
def _san(v):
    return str(v).replace("'", "''")[:100]


def norm_entries_strict(entries):
    """``month_plan.py`` variant: ``str(m).strip().isdigit()`` — no leading '-'.

    Kept separate from ``norm_entries_signed`` on purpose. The two source
    modules really do differ here, and collapsing them would change which month
    values survive on one of the two paths.
    """
    if not entries:
        return []
    result = []
    for e in entries:
        fy = str(getattr(e, "fy", None) or (e.get("fy") if isinstance(e, dict) else "") or "").replace("'", "")
        raw = getattr(e, "months", None) if not isinstance(e, dict) else e.get("months")
        months = [int(m) for m in (raw or []) if str(m).strip().isdigit()]
        if fy and months:
            result.append({"fy": fy, "months": months})
    return result


def norm_entries_signed(entries):
    """``month_plan_rows.py`` / ``month_plan_export_rows.py`` variant: allows '-'."""
    if not entries:
        return []
    result = []
    for e in entries:
        if hasattr(e, "fy"):
            fy = str(e.fy or "").replace("'", "")
            months = [int(m) for m in (e.months or []) if str(m).strip().lstrip("-").isdigit()]
        else:
            fy = str(e.get("fy", "") or "").replace("'", "")
            months = [int(m) for m in (e.get("months") or [])
                      if str(m).strip().lstrip("-").isdigit()]
        if fy and months:
            result.append({"fy": fy, "months": months})
    return result


def mk_cond(ents, col, op_col=None):
    """Snowflake port of the base-period conditional average.

    T-SQL: ``AVG(CASE WHEN (FY_YEAR='..' AND FY_MONTH IN (..)) OR .. THEN col END)``

    The ``TRUNCATE(..., 6)`` is the whole reason this function is not a
    copy/paste. MSSQL's AVG over ``decimal(18,4)`` lands in ``decimal(38,6)``
    and truncates the quotient; Snowflake's lands in ``NUMBER(38,10)``. Without
    the truncation every base average differs from the MSSQL answer in the 7th
    significant digit and the difference propagates into Plan Qty. Verified live
    on AVG(1.0001, 0, 0): MSSQL 0.333366 vs Snowflake 0.3333666667, and
    ``TRUNCATE(AVG(...), 6)`` = 0.333366.

    ``AVG`` of an all-NULL group is NULL in both engines, and ``TRUNCATE(NULL)``
    is NULL, so the "no matching base month" case is unchanged.

    With ``op_col`` the opening-month skip applies; see the comment below for
    the Excel rule it follows (LYSP and ACT differ only when no month is kept).
    """
    if not ents:
        return "CAST(NULL AS DECIMAL(18,4))"
    cases = " OR ".join(
        f"(FY_YEAR='{e['fy']}' AND FY_MONTH IN ({','.join(str(m) for m in e['months'])}))"
        for e in ents
    )
    plain = f"TRUNCATE(AVG(CASE WHEN {cases} THEN {col} END), {_AVG_SCALE})"
    if not op_col:
        return plain
    # Opening-month skip — the operator's Excel (month_ref_data_2026-10-08.xlsx,
    # "Avg LYSP / act Qty (B1, excl. first 2 mths after opening)"):
    #   kept  = picked months whose LY month is after the month after opening
    #           (base_skip_sql). LYSP and ACT both average these.
    #   none kept (store too new to have a settled LY month in the base):
    #     LYSP -> 0                                   (Excel IFERROR -> 0)
    #     ACT  -> AVG over the picked months after the store's OWN month after
    #             opening (act_own_skip_sql); none -> 0
    #   no row at all for the store x category in the base -> NULL, as before.
    # "None kept" is judged on the CALENDAR, like the Excel IF: the latest picked
    # month decides it (the skip only ever drops a leading run of months).
    keep = f"({cases}) AND NOT {base_skip_sql(op_col)}"
    kept = f"TRUNCATE(AVG(CASE WHEN {keep} THEN {col} END), {_AVG_SCALE})"
    last_lit = "'" + _latest_base_month(ents) + "'::DATE"
    op_max = f"MAX({op_col})"
    any_kept = (f"({op_max} IS NULL OR {eomonth(last_lit, -12)}"
                f" > {eomonth(op_max, 1)})")
    if col.upper().startswith("ACT_"):
        own = f"({cases}) AND NOT {act_own_skip_sql(op_col)}"
        none_kept = f"COALESCE(TRUNCATE(AVG(CASE WHEN {own} THEN {col} END), {_AVG_SCALE}), 0)"
    else:
        none_kept = "0"
    return (f"IFF(COUNT(CASE WHEN {cases} THEN 1 END) = 0, NULL,"
            f" IFF({any_kept}, COALESCE({kept}, 0), {none_kept}))")


def _latest_base_month(ents) -> str:
    """First day of the latest picked base month, 'YYYY-MM-DD'. FY '2026-27':
    Apr..Dec -> 2026, Jan..Mar -> 2027."""
    best = None
    for e in ents:
        y0 = int(str(e['fy'])[:4])
        for m in e['months']:
            d = (y0 if int(m) >= 4 else y0 + 1, int(m))
            best = d if best is None or d > best else best
    return f"{best[0]:04d}-{best[1]:02d}-01"


def act_own_skip_sql(op_col: str, month_col: str = "MONTH_DATE") -> str:
    """TRUE when a base month is not yet a settled month for the store THIS
    year: before opening, the opening month, or the month after it.
        skip  <=>  EOMONTH(MONTH) <= EOMONTH(OP_DATE, 1)
    Only used for Bn ACT when no base month has a settled LY month (mk_cond)."""
    return (f"COALESCE({op_col} IS NOT NULL"
            f" AND {eomonth(month_col)} <= {eomonth(op_col, 1)}, FALSE)")


def base_skip_sql(op_col: str, month_col: str = "MONTH_DATE") -> str:
    """TRUE when a base month must be left out of the B1–B4 average because its
    LYSP month (same month last year) is not a settled month for the store:
    before opening, the opening month itself, or the month after it.

        skip  <=>  EOMONTH(MONTH, -12) <= EOMONTH(OP_DATE, 1)

    Store opened Mar-25, base Mar/Apr/May/Jun-26 -> LY Mar-25 and Apr-25 are
    skipped, the base averages May and Jun only — Act AND LYSP alike, so this
    year is compared with the same months last year. A blank OP_DATE skips
    nothing. COALESCE keeps a NULL MONTH_DATE from silently dropping the row.
    """
    return (f"COALESCE({op_col} IS NOT NULL"
            f" AND {eomonth(month_col, -12)} <= {eomonth(op_col, 1)}, FALSE)")


# ── Dialect fragments ─────────────────────────────────────────────────────────
# T-SQL: UPPER(LEFT(DATENAME(MONTH, d), 3)) + '-' + CAST(YEAR(d) AS VARCHAR(4))
# MONTHNAME() already returns the 3-letter abbreviation; LEFT(...,3) is kept so
# the expression stays diffable against the original and stays correct if a
# future session parameter lengthens MONTHNAME.
def month_year_expr(col: str) -> str:
    return f"UPPER(LEFT(MONTHNAME({col}), 3)) || '-' || TO_VARCHAR(YEAR({col}))"


# T-SQL EOMONTH(d, n)
def eomonth(col: str, n: int = 0) -> str:
    return f"LAST_DAY({col})" if n == 0 else f"LAST_DAY(DATEADD(month, {n}, {col}))"


def stat_sql(op_col: str, month_col: str, status_col: str = None) -> str:
    """The STAT column — the operator's Excel rule (STAT ALGO.xlsx, column R):

        =IF(EOMONTH(OP,1) < EOMONTH(MONTH,-12), "OLD",
          IF(EOMONTH(OP,1) = EOMONTH(MONTH,-12), "OLD-1", "NEW"))

    The month after opening is the store's first full month; compare it to the
    LYSP month (same month last year). Before it -> OLD, it IS the LYSP month ->
    OLD-1, after it -> NEW. A blank OP_DATE stays OLD (Excel's blank date is
    day 0, which is before any LYSP month). Only 'OLD' earns the Min RXL GR%
    floor (plan_formulas.min_rxl_gr_qty_for_row), so OLD-1 plans like NEW there.
    One expression for the agg, export and save SQL so the three cannot drift.
    """
    first_full, lysp = eomonth(op_col, 1), eomonth(month_col, -12)
    # SALE REVIEW TEMPLATE (07-Oct-2026): =IF($G="UPC", G, ...) — an upcoming
    # store keeps STAT 'UPC' instead of being dated against its OP_DATE.
    upc = (f"WHEN UPPER(COALESCE({status_col}, 'OLD')) = 'UPC' THEN 'UPC' "
           if status_col else "")
    return (f"CASE {upc}WHEN {op_col} IS NULL THEN 'OLD'"
            f" WHEN {first_full} < {lysp} THEN 'OLD'"
            f" WHEN {first_full} = {lysp} THEN 'OLD-1'"
            f" ELSE 'NEW' END")


# ── Filter construction (mirrors month_plan.py::_build_filters) ───────────────
def build_filters(req):
    """Build every SQL filter fragment. Same shape as the MSSQL original.

    Column names are the SNOWFLAKE ones. Two differ from the MSSQL source and
    both were read from INFORMATION_SCHEMA:
      * SLV_STORE_MONTH_DISP spells the category ``MAJCAT`` (no underscore),
        exactly as dbo.STORE_MONTH_DISP does.
      * SLV_DIM_PRODUCT spells the division ``DIV``, which is not reserved in
        Snowflake but is quoted here so it can never be parsed as an operator.
    """
    fy_clean = str(req.fy).replace("'", "")
    plan_months = list(req.months)

    b1e = norm_entries_strict(req.b1_entries)
    b2e = norm_entries_strict(req.b2_entries)
    b3e = norm_entries_strict(req.b3_entries)
    b4e = norm_entries_strict(req.b4_entries)

    all_needed_months = list({*plan_months,
                              *[m for e in b1e for m in e["months"]],
                              *[m for e in b2e for m in e["months"]],
                              *[m for e in b3e for m in e["months"]],
                              *[m for e in b4e for m in e["months"]]})
    month_in_filt = (f"AND r.FY_MONTH IN ({','.join(str(m) for m in all_needed_months)})"
                     if all_needed_months else "")

    all_fys = list({fy_clean,
                    *[e["fy"] for e in b1e],
                    *[e["fy"] for e in b2e],
                    *[e["fy"] for e in b3e],
                    *[e["fy"] for e in b4e]})
    fy_in = ",".join(f"'{f}'" for f in all_fys)

    st_cds = req.st_cds or []
    maj_cats = req.maj_cats or []
    segs = req.segs or []
    divs = req.divs or []
    sub_divs = req.sub_divs or []

    st_filt = ("AND r.ST_CD IN (" + ",".join(f"'{_san(s)}'" for s in st_cds) + ")") if st_cds else ""
    st_filt_sm = ("AND sm.ST_CD IN (" + ",".join(f"'{_san(s)}'" for s in st_cds) + ")") if st_cds else ""
    cat_filt = ("AND r.MAJ_CAT IN (" + ",".join(f"'{_san(c)}'" for c in maj_cats) + ")") if maj_cats else ""
    cat_filt_loc = ("AND MAJ_CAT IN (" + ",".join(f"'{_san(c)}'" for c in maj_cats) + ")") if maj_cats else ""
    seg_filt = ("AND SEG IN (" + ",".join(f"'{_san(s)}'" for s in segs) + ")") if segs else ""
    div_filt = ('AND "DIV" IN (' + ",".join(f"'{_san(d)}'" for d in divs) + ")") if divs else ""
    sub_filt = ("AND SUB_DIV IN (" + ",".join(f"'{_san(s)}'" for s in sub_divs) + ")") if sub_divs else ""
    pm_filter = f"WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> '' {seg_filt} {div_filt} {sub_filt}"
    has_base = bool(b1e or b2e or b3e or b4e)

    return dict(
        fy_clean=fy_clean, plan_months=plan_months,
        b1e=b1e, b2e=b2e, b3e=b3e, b4e=b4e,
        month_in_filt=month_in_filt, fy_in=fy_in,
        st_filt=st_filt, st_filt_sm=st_filt_sm,
        cat_filt=cat_filt, cat_filt_loc=cat_filt_loc,
        seg_filt=seg_filt, div_filt=div_filt, sub_filt=sub_filt,
        pm_filter=pm_filter, has_base=has_base,
    )


# ── The three read queries ────────────────────────────────────────────────────
# All three MSSQL originals build #temp tables with clustered indexes and then
# join them. Snowflake has neither, so each becomes one statement of CTEs. The
# join graph, the join type, the filters, the ISNULL defaults and the ORDER BY
# are preserved position for position; only the dialect moved.

_BASE_COLS_AGG = (
    "b1_lysp_qty,b1_lysp_val,b1_lysp_gm,b1_act_qty,b1_act_val,b1_act_gm,"
    "b2_lysp_qty,b2_lysp_val,b2_lysp_gm,b2_act_qty,b2_act_val,b2_act_gm,"
    "b3_lysp_qty,b3_lysp_val,b3_lysp_gm,b3_act_qty,b3_act_val,b3_act_gm,"
    "b4_lysp_qty,b4_lysp_val,b4_lysp_gm,b4_act_qty,b4_act_val,b4_act_gm"
).split(",")

# export / save read one fewer column per base: no *_lysp_gm. Preserved as-is —
# the exported sheet and the saved table never had those columns.
_BASE_COLS_SAVE = (
    "b1_lysp_qty,b1_lysp_val,b1_act_qty,b1_act_val,b1_act_gm,"
    "b2_lysp_qty,b2_lysp_val,b2_act_qty,b2_act_val,b2_act_gm,"
    "b3_lysp_qty,b3_lysp_val,b3_act_qty,b3_act_val,b3_act_gm,"
    "b4_lysp_qty,b4_lysp_val,b4_act_qty,b4_act_val,b4_act_gm"
).split(",")


# Plan-month LYSP of a plan row (agg_sql and per_month_sql read it from `mfb`):
# the Season Condition's FINAL_LYSP_* — LYSM for the saved seasons, LYSP for the
# rest (db-scripts/444, Month Ref Data page) — under the LYSP_* names every
# formula already reads. LYSM rides along for display / the result table. The
# B1-B4 base averages keep reading the RAW LYSP_* (bases CTE / bases_sql).
PLAN_LYSP_COLS = (
    'mfb.FINAL_LYSP_SALE_Q AS "LYSP_SALE_Q", mfb.FINAL_LYSP_SALE_V AS "LYSP_SALE_V",\n'
    '             mfb.FINAL_LYSP_GM_VAL AS "LYSP_GM_VAL",\n'
    '             mfb.LYSM_SALE_Q AS "LYSM_SALE_Q", mfb.LYSM_SALE_V AS "LYSM_SALE_V",\n'
    '             mfb.LYSM_GM_VAL AS "LYSM_GM_VAL"'
)


def rev_lysm_fns(rows):
    """REV LYSM QTY-1 / QTY-2 — the SALE REVIEW TEMPLATE formulas (AP / AQ),
    cell for cell, on LYSM_SALE_Q / _V / LYSM_GM_VAL: plan_formulas.rev_qty1_excel
    and rev_qty2_excel. QTY-2's category sums are over THESE rows per
    (FY_MONTH, MAJ_CAT) — the sheet's SUMIFS(category, Month-Year). Display only;
    planning-service fillMonthPlanLysm computes the saved copy the same way.
    Returns (q1(r), q2(r))."""
    from ..utils.plan_formulas import rev_qty1_excel, rev_qty2_excel

    def q1(r):
        return rev_qty1_excel(r.get('LYSM_SALE_Q'), r.get('LYSM_SALE_V'), r.get('LYSM_GM_VAL'))

    cat_v, cat_q = {}, {}
    for r in rows:
        k = (r.get('FY_MONTH'), r.get('MAJ_CAT'))
        cat_v[k] = cat_v.get(k, 0.0) + float(r.get('LYSM_SALE_V') or 0)
        cat_q[k] = cat_q.get(k, 0.0) + q1(r)

    def q2(r):
        k = (r.get('FY_MONTH'), r.get('MAJ_CAT'))
        return rev_qty2_excel(q1(r), r.get('LYSM_SALE_V'), r.get('asp'), cat_v.get(k), cat_q.get(k))

    return q1, q2


def agg_sql(f, hide_no_history: bool) -> str:
    """One statement replacing month-plan-agg's setup_sql + main_sql.

    ``hide`` selects INNER vs LEFT against the reference data, exactly as the
    original's ``hide = 'INNER' if req.hide_no_history else 'LEFT'``.
    """
    fy_clean = f["fy_clean"]
    hide = "INNER" if hide_no_history else "LEFT"
    pm_csv = ",".join(str(m) for m in f["plan_months"])
    b1e, b2e, b3e, b4e = f["b1e"], f["b2e"], f["b3e"], f["b4e"]
    # Base averages skip each store's unsettled LYSP months (base_skip_sql).
    mkb = lambda ents, col: mk_cond(ents, col, "BASE_OP_DATE")

    bases_cte = ""
    base_join = ""
    base_cols = ""
    if f["has_base"]:
        bases_cte = f"""
        , bases AS (
          SELECT ST_CD, MAJ_CAT,
            {mkb(b1e,'FINAL_LYSP_SALE_Q')} AS b1_lysp_qty, {mkb(b1e,'FINAL_LYSP_SALE_V')} AS b1_lysp_val,
            {mkb(b1e,'FINAL_LYSP_GM_VAL')} AS b1_lysp_gm,  {mkb(b1e,'ACT_SALE_Q')}  AS b1_act_qty,
            {mkb(b1e,'ACT_SALE_V')}  AS b1_act_val,  {mkb(b1e,'ACT_GM_VAL')}  AS b1_act_gm,
            {mkb(b2e,'FINAL_LYSP_SALE_Q')} AS b2_lysp_qty, {mkb(b2e,'FINAL_LYSP_SALE_V')} AS b2_lysp_val,
            {mkb(b2e,'FINAL_LYSP_GM_VAL')} AS b2_lysp_gm,  {mkb(b2e,'ACT_SALE_Q')}  AS b2_act_qty,
            {mkb(b2e,'ACT_SALE_V')}  AS b2_act_val,  {mkb(b2e,'ACT_GM_VAL')}  AS b2_act_gm,
            {mkb(b3e,'FINAL_LYSP_SALE_Q')} AS b3_lysp_qty, {mkb(b3e,'FINAL_LYSP_SALE_V')} AS b3_lysp_val,
            {mkb(b3e,'FINAL_LYSP_GM_VAL')} AS b3_lysp_gm,  {mkb(b3e,'ACT_SALE_Q')}  AS b3_act_qty,
            {mkb(b3e,'ACT_SALE_V')}  AS b3_act_val,  {mkb(b3e,'ACT_GM_VAL')}  AS b3_act_gm,
            {mkb(b4e,'FINAL_LYSP_SALE_Q')} AS b4_lysp_qty, {mkb(b4e,'FINAL_LYSP_SALE_V')} AS b4_lysp_val,
            {mkb(b4e,'FINAL_LYSP_GM_VAL')} AS b4_lysp_gm,  {mkb(b4e,'ACT_SALE_Q')}  AS b4_act_qty,
            {mkb(b4e,'ACT_SALE_V')}  AS b4_act_val,  {mkb(b4e,'ACT_GM_VAL')}  AS b4_act_gm
          FROM mfb GROUP BY ST_CD, MAJ_CAT
        )"""
        base_join = "LEFT JOIN bases b ON b.ST_CD = p.ST_CD AND b.MAJ_CAT = p.MAJ_CAT"
        base_cols = "".join(f'\n               , b.{c} AS "{c}"' for c in _BASE_COLS_AGG)

    return f"""
    WITH mfb AS (
      SELECT r.FY_YEAR, r.FY_MONTH, r.MONTH_NAME, r.MONTH_DATE, r.ST_CD, r.MAJ_CAT,
             r.LYSP_SALE_Q, r.LYSP_SALE_V, r.LYSP_GM_VAL,
             r.ACT_SALE_Q,  r.ACT_SALE_V,  r.ACT_GM_VAL,
             r.FINAL_LYSP_SALE_Q, r.FINAL_LYSP_SALE_V, r.FINAL_LYSP_GM_VAL,
             r.LYSM_SALE_Q, r.LYSM_SALE_V, r.LYSM_GM_VAL,
             sm.OP_DATE AS BASE_OP_DATE
      FROM {T_MTH_REF} r
      INNER JOIN {T_DIM_STORE} sm ON sm.ST_CD = r.ST_CD
      INNER JOIN (SELECT DISTINCT MAJ_CAT FROM {T_DIM_PRODUCT} {f['pm_filter']}) pm
              ON pm.MAJ_CAT = r.MAJ_CAT
      WHERE r.FY_YEAR IN ({f['fy_in']}) {f['month_in_filt']} {f['st_filt']} {f['cat_filt']}
    ),
    month_meta AS (
      SELECT DISTINCT FY_MONTH, MONTH_NAME, MONTH_DATE
      FROM {T_MTH_REF}
      WHERE FY_YEAR = '{fy_clean}' AND FY_MONTH IN ({pm_csv})
    ),
    rxl_plan AS (
      SELECT rxl.ST_CD, mm.FY_MONTH, rxl.RXL_VALUE, rxl.LYSP_RXL
      FROM {T_STORE_RXL} rxl
      INNER JOIN (SELECT FY_MONTH, {month_year_expr('MONTH_DATE')} AS MYR FROM month_meta) mm
              ON rxl.MONTH_YEAR = mm.MYR
    ),
    smd_plan AS (
      SELECT smd.ST_CD, smd.MAJCAT, smd.DISP_QTY, smd.DISP_VALUE, mm.FY_MONTH
      FROM {T_STORE_MONTH_DISP} smd
      INNER JOIN month_meta mm
              ON smd.MONTH_YEAR = {month_year_expr('mm.MONTH_DATE')}
    ),
    plan_cats AS (
      SELECT DISTINCT MAJ_CAT FROM {T_DIM_PRODUCT}
      WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> ''
        {f['seg_filt']} {f['div_filt']} {f['sub_filt']} {f['cat_filt_loc']}
    ),
    plan_data AS (
      SELECT sm.ST_CD                              AS "ST_CD",
             COALESCE(sm.ST_NM,'')                 AS "ST_NM",
             pc.MAJ_CAT                            AS "MAJ_CAT",
             mm.FY_MONTH                           AS "FY_MONTH",
             mm.MONTH_NAME                         AS "MONTH_NAME",
             mm.MONTH_DATE                         AS "MONTH_DATE",
             UPPER(COALESCE(sm.STATUS,'OLD'))      AS "store_status",
             COALESCE(sm.REF_STATE,'')             AS "state",
             -- ISNULL(int,'') is int 0 in T-SQL, NOT ''. See docstring item 2.
             COALESCE(sm.REF_GRP_NEW, 0)           AS "REF_GRP_NEW",
             COALESCE(sm.REF_GRP_OLD, 0)           AS "REF_GRP_OLD",
             sm.OP_DATE                            AS "st_op_date",
             {stat_sql('sm.OP_DATE', 'mm.MONTH_DATE', 'sm.STATUS')}                   AS "stat",
             sm.APF                                AS "apf",
             {PLAN_LYSP_COLS},
             mfb.ACT_SALE_Q  AS "ACT_SALE_Q",  mfb.ACT_SALE_V  AS "ACT_SALE_V",
             mfb.ACT_GM_VAL  AS "ACT_GM_VAL"
      FROM {T_DIM_STORE} sm
      CROSS JOIN month_meta mm
      CROSS JOIN plan_cats pc
      {hide} JOIN mfb
          ON  mfb.ST_CD    = sm.ST_CD
          AND mfb.FY_MONTH = mm.FY_MONTH
          AND mfb.MAJ_CAT  = pc.MAJ_CAT
          AND mfb.FY_YEAR  = '{fy_clean}'
      WHERE 1=1 {f['st_filt_sm']}
    ){bases_cte}
    SELECT p.*{base_cols}
           , prd.SEG AS "seg", prd."DIV" AS "div_cat", prd.SUB_DIV AS "sub_div"
           , prd.SSN AS "ssn", prd.ASP AS "asp", prd.DENSITY_7FT AS "density_7ft"
           , rxl.RXL_VALUE AS "rxl_value", rxl.LYSP_RXL AS "lysp_rxl_value"
           , smd.DISP_QTY AS "disp_value"
           , smd.DISP_VALUE AS "disp_val_money"
           , CAST(COALESCE(smd.DISP_QTY, 0) / 120.0 * DAY({eomonth('p."MONTH_DATE"')})
                  AS DECIMAL(18,4)) AS "sale_with_str_q"
           , CAST(COALESCE(smd.DISP_QTY, 0) / 120.0 * DAY({eomonth('p."MONTH_DATE"')})
                  * COALESCE(prd.ASP, 0) AS DECIMAL(18,4)) AS "sale_with_str_v"
    FROM plan_data p
    {base_join}
    LEFT JOIN {T_DIM_PRODUCT} prd ON prd.MAJ_CAT = p."MAJ_CAT"
    LEFT JOIN rxl_plan rxl ON rxl.ST_CD = p."ST_CD" AND rxl.FY_MONTH = p."FY_MONTH"
    LEFT JOIN smd_plan smd ON smd.ST_CD = p."ST_CD" AND smd.MAJCAT = p."MAJ_CAT"
                          AND smd.FY_MONTH = p."FY_MONTH"
    ORDER BY p."ST_CD", p."MAJ_CAT", p."FY_MONTH"
    """


def bases_sql(f) -> str:
    """The pre-fetched base aggregate used by export and save.

    Note it reads the WHOLE FY set with no store / category / month restriction,
    exactly like the MSSQL original — the base period is a different set of
    months from the plan period, so narrowing it here would drop base rows.
    """
    b1e, b2e, b3e, b4e = f["b1e"], f["b2e"], f["b3e"], f["b4e"]
    # Base averages skip each store's unsettled LYSP months (base_skip_sql).
    mkb = lambda ents, col: mk_cond(ents, col, "BASE_OP_DATE")
    return f"""
    SELECT ST_CD, MAJ_CAT,
      {mkb(b1e,'FINAL_LYSP_SALE_Q')} AS "b1_lysp_qty", {mkb(b1e,'FINAL_LYSP_SALE_V')} AS "b1_lysp_val",
      {mkb(b1e,'ACT_SALE_Q')}  AS "b1_act_qty",  {mkb(b1e,'ACT_SALE_V')}  AS "b1_act_val",
      {mkb(b1e,'ACT_GM_VAL')}  AS "b1_act_gm",
      {mkb(b2e,'FINAL_LYSP_SALE_Q')} AS "b2_lysp_qty", {mkb(b2e,'FINAL_LYSP_SALE_V')} AS "b2_lysp_val",
      {mkb(b2e,'ACT_SALE_Q')}  AS "b2_act_qty",  {mkb(b2e,'ACT_SALE_V')}  AS "b2_act_val",
      {mkb(b2e,'ACT_GM_VAL')}  AS "b2_act_gm",
      {mkb(b3e,'FINAL_LYSP_SALE_Q')} AS "b3_lysp_qty", {mkb(b3e,'FINAL_LYSP_SALE_V')} AS "b3_lysp_val",
      {mkb(b3e,'ACT_SALE_Q')}  AS "b3_act_qty",  {mkb(b3e,'ACT_SALE_V')}  AS "b3_act_val",
      {mkb(b3e,'ACT_GM_VAL')}  AS "b3_act_gm",
      {mkb(b4e,'FINAL_LYSP_SALE_Q')} AS "b4_lysp_qty", {mkb(b4e,'FINAL_LYSP_SALE_V')} AS "b4_lysp_val",
      {mkb(b4e,'ACT_SALE_Q')}  AS "b4_act_qty",  {mkb(b4e,'ACT_SALE_V')}  AS "b4_act_val",
      {mkb(b4e,'ACT_GM_VAL')}  AS "b4_act_gm"
    FROM (
      SELECT r.*, sm.OP_DATE AS BASE_OP_DATE
      FROM {T_MTH_REF} r
      LEFT JOIN {T_DIM_STORE} sm ON sm.ST_CD = r.ST_CD
      WHERE r.FY_YEAR IN ({f['fy_in']})
    )
    GROUP BY ST_CD, MAJ_CAT
    """


BASE_MERGE_KEYS = tuple(_BASE_COLS_SAVE)


def per_month_sql(fy_clean, month, pm_filter, st_filt, st_filt_sm, cat_filt,
                  seg_filt, div_filt, sub_filt, cat_filt_loc) -> str:
    """Snowflake port of ``month_plan.py::_per_month_sql`` (export path).

    The MSSQL version pre-computes ``@month_yr`` with ``SELECT TOP 1`` and then
    joins STORE_RXL / STORE_MONTH_DISP on it. Snowflake has no procedural
    variable in a single statement, so that scalar becomes a one-row CTE and the
    joins become CROSS JOIN + predicate — the same cardinality, since the CTE
    yields at most one row.
    """
    return f"""
    WITH mfb_exp AS (
      SELECT r.FY_YEAR, r.FY_MONTH,
             MIN(r.MONTH_NAME) AS MONTH_NAME, MIN(r.MONTH_DATE) AS MONTH_DATE,
             r.ST_CD, r.MAJ_CAT,
             MIN(COALESCE(sm.ST_NM,''))             AS ST_NM,
             MIN(UPPER(COALESCE(sm.STATUS,'OLD')))  AS store_status,
             MIN(COALESCE(sm.REF_STATE,''))         AS state,
             MIN(COALESCE(sm.REF_GRP_NEW, 0))       AS REF_GRP_NEW,
             MIN(COALESCE(sm.REF_GRP_OLD, 0))       AS REF_GRP_OLD,
             MIN(sm.OP_DATE)                        AS st_op_date,
             MIN(sm.STATUS)                         AS stat,
             SUM(COALESCE(r.LYSP_SALE_Q, 0)) AS LYSP_SALE_Q,
             SUM(COALESCE(r.LYSP_SALE_V, 0)) AS LYSP_SALE_V,
             SUM(COALESCE(r.LYSP_GM_VAL, 0)) AS LYSP_GM_VAL,
             SUM(COALESCE(r.FINAL_LYSP_SALE_Q, 0)) AS FINAL_LYSP_SALE_Q,
             SUM(COALESCE(r.FINAL_LYSP_SALE_V, 0)) AS FINAL_LYSP_SALE_V,
             SUM(COALESCE(r.FINAL_LYSP_GM_VAL, 0)) AS FINAL_LYSP_GM_VAL,
             SUM(COALESCE(r.LYSM_SALE_Q, 0)) AS LYSM_SALE_Q,
             SUM(COALESCE(r.LYSM_SALE_V, 0)) AS LYSM_SALE_V,
             SUM(COALESCE(r.LYSM_GM_VAL, 0)) AS LYSM_GM_VAL,
             SUM(COALESCE(r.ACT_SALE_Q,  0)) AS ACT_SALE_Q,
             SUM(COALESCE(r.ACT_SALE_V,  0)) AS ACT_SALE_V,
             SUM(COALESCE(r.ACT_GM_VAL,  0)) AS ACT_GM_VAL
      FROM {T_MTH_REF} r
      INNER JOIN {T_DIM_STORE} sm ON sm.ST_CD = r.ST_CD
      INNER JOIN (SELECT DISTINCT MAJ_CAT FROM {T_DIM_PRODUCT} {pm_filter}) pm
              ON pm.MAJ_CAT = r.MAJ_CAT
      WHERE r.FY_YEAR = '{fy_clean}' AND r.FY_MONTH = {month} {st_filt} {cat_filt}
      GROUP BY r.FY_YEAR, r.FY_MONTH, r.ST_CD, r.MAJ_CAT
    ),
    month_meta_exp AS (
      SELECT DISTINCT FY_MONTH, MONTH_NAME, MONTH_DATE
      FROM {T_MTH_REF}
      WHERE FY_YEAR = '{fy_clean}' AND FY_MONTH = {month}
    ),
    month_yr AS (
      SELECT {month_year_expr('MONTH_DATE')} AS MYR
      FROM month_meta_exp WHERE MONTH_DATE IS NOT NULL LIMIT 1
    ),
    plan_cats AS (
      SELECT DISTINCT MAJ_CAT FROM {T_DIM_PRODUCT}
      WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> ''
        {seg_filt} {div_filt} {sub_filt} {cat_filt_loc}
    ),
    plan_data AS (
      SELECT sm.ST_CD                          AS "ST_CD",
             COALESCE(sm.ST_NM,'')             AS "ST_NM",
             pc.MAJ_CAT                        AS "MAJ_CAT",
             mm.FY_MONTH                       AS "FY_MONTH",
             mm.MONTH_NAME                     AS "MONTH_NAME",
             mm.MONTH_DATE                     AS "MONTH_DATE",
             UPPER(COALESCE(sm.STATUS,'OLD'))  AS "store_status",
             COALESCE(sm.REF_STATE,'')         AS "state",
             COALESCE(sm.REF_GRP_NEW, 0)       AS "REF_GRP_NEW",
             COALESCE(sm.REF_GRP_OLD, 0)       AS "REF_GRP_OLD",
             sm.OP_DATE                        AS "st_op_date",
             {stat_sql('sm.OP_DATE', 'mm.MONTH_DATE', 'sm.STATUS')}               AS "stat",
             {PLAN_LYSP_COLS},
             mfb.ACT_SALE_Q  AS "ACT_SALE_Q",  mfb.ACT_SALE_V  AS "ACT_SALE_V",
             mfb.ACT_GM_VAL  AS "ACT_GM_VAL"
      FROM {T_DIM_STORE} sm
      CROSS JOIN plan_cats pc
      CROSS JOIN month_meta_exp mm
      LEFT JOIN mfb_exp mfb
          ON  mfb.ST_CD    = sm.ST_CD
          AND mfb.FY_MONTH = mm.FY_MONTH
          AND mfb.MAJ_CAT  = pc.MAJ_CAT
          AND mfb.FY_YEAR  = '{fy_clean}'
      WHERE 1=1 {st_filt_sm}
    )
    SELECT p.*, prd.SEG AS "seg", prd."DIV" AS "div_cat", prd.SUB_DIV AS "sub_div",
           prd.SSN AS "ssn", prd.ASP AS "asp",
           rxl.RXL_VALUE AS "rxl_value", rxl.LYSP_RXL AS "lysp_rxl_value",
           smd.DISP_QTY AS "disp_value", smd.DISP_VALUE AS "disp_val_money"
    FROM plan_data p
    CROSS JOIN month_yr my
    LEFT JOIN {T_DIM_PRODUCT} prd ON prd.MAJ_CAT = p."MAJ_CAT"
    LEFT JOIN {T_STORE_RXL} rxl ON rxl.ST_CD = p."ST_CD" AND rxl.MONTH_YEAR = my.MYR
    LEFT JOIN {T_STORE_MONTH_DISP} smd ON smd.ST_CD = p."ST_CD"
                                      AND smd.MAJCAT = p."MAJ_CAT"
                                      AND smd.MONTH_YEAR = my.MYR
    """


def save_sql_for_month(fy_clean, month, pm_filter_full, st_filt_sm_save) -> str:
    """Snowflake port of ``month_plan.py::_save_sql_for_month``.

    Two things here are deliberately NOT harmonised with ``per_month_sql``:

      * the store x category grid is built from ST_MASTER CROSS JOIN
        PRODUCT_MASTER with no reference-data restriction, so a store/category
        pair with no history still gets a row (LEFT JOIN to month_data);
      * the RXL join is on YEAR/MONTH of MONTH_DATE, not on the MONTH_YEAR
        string the export path uses. Different join, same source table. Both are
        reproduced exactly as written.
    """
    return f"""
    WITH base_combos_s AS (
      SELECT sm.ST_CD, pm.MAJ_CAT,
             COALESCE(sm.ST_NM,'')            AS ST_NM,
             UPPER(COALESCE(sm.STATUS,'OLD')) AS store_status,
             COALESCE(sm.REF_STATE,'')        AS state,
             COALESCE(sm.REF_GRP_NEW, 0)      AS REF_GRP_NEW,
             COALESCE(sm.REF_GRP_OLD, 0)      AS REF_GRP_OLD,
             sm.OP_DATE                       AS st_op_date,
             sm.STATUS                        AS stat
      FROM {T_DIM_STORE} sm
      CROSS JOIN (SELECT DISTINCT MAJ_CAT FROM {T_DIM_PRODUCT} {pm_filter_full}) pm
      {st_filt_sm_save}
    ),
    month_meta_s AS (
      SELECT FY_MONTH, MONTH_NAME, MONTH_DATE
      FROM {T_MTH_REF}
      WHERE FY_YEAR = '{fy_clean}' AND FY_MONTH = {month}
      LIMIT 1
    ),
    month_data_s AS (
      SELECT ST_CD, MAJ_CAT,
             -- Plan-month LYSP = the Season Condition's FINAL_LYSP_* (db-scripts/444).
             SUM(COALESCE(FINAL_LYSP_SALE_Q,0)) AS LYSP_SALE_Q,
             SUM(COALESCE(FINAL_LYSP_SALE_V,0)) AS LYSP_SALE_V,
             SUM(COALESCE(FINAL_LYSP_GM_VAL,0)) AS LYSP_GM_VAL,
             SUM(COALESCE(LYSM_SALE_Q,0)) AS LYSM_SALE_Q,
             SUM(COALESCE(LYSM_SALE_V,0)) AS LYSM_SALE_V,
             SUM(COALESCE(LYSM_GM_VAL,0)) AS LYSM_GM_VAL,
             SUM(COALESCE(ACT_SALE_Q, 0)) AS ACT_SALE_Q,
             SUM(COALESCE(ACT_SALE_V, 0)) AS ACT_SALE_V,
             SUM(COALESCE(ACT_GM_VAL, 0)) AS ACT_GM_VAL
      FROM {T_MTH_REF}
      WHERE FY_YEAR = '{fy_clean}' AND FY_MONTH = {month}
      GROUP BY ST_CD, MAJ_CAT
    ),
    mfbs AS (
      SELECT bc.ST_CD, bc.ST_NM, bc.MAJ_CAT,
             mm.FY_MONTH, mm.MONTH_NAME, mm.MONTH_DATE,
             bc.store_status, bc.state, bc.REF_GRP_NEW, bc.REF_GRP_OLD, bc.st_op_date,
             {stat_sql('bc.st_op_date', 'mm.MONTH_DATE', 'bc.store_status')} AS stat,
             COALESCE(md.LYSP_SALE_Q,0) AS LYSP_SALE_Q, COALESCE(md.LYSP_SALE_V,0) AS LYSP_SALE_V,
             COALESCE(md.LYSP_GM_VAL,0) AS LYSP_GM_VAL, COALESCE(md.ACT_SALE_Q, 0) AS ACT_SALE_Q,
             COALESCE(md.LYSM_SALE_Q,0) AS LYSM_SALE_Q, COALESCE(md.LYSM_SALE_V,0) AS LYSM_SALE_V,
             COALESCE(md.LYSM_GM_VAL,0) AS LYSM_GM_VAL,
             COALESCE(md.ACT_SALE_V, 0) AS ACT_SALE_V,  COALESCE(md.ACT_GM_VAL, 0) AS ACT_GM_VAL
      FROM base_combos_s bc
      CROSS JOIN month_meta_s mm
      LEFT JOIN month_data_s md ON md.ST_CD = bc.ST_CD AND md.MAJ_CAT = bc.MAJ_CAT
    ),
    plan_months_s AS (
      SELECT DISTINCT FY_MONTH, MONTH_DATE FROM mfbs WHERE MONTH_DATE IS NOT NULL
    ),
    rxl_save AS (
      SELECT rxl.ST_CD, pm.FY_MONTH, rxl.RXL_VALUE, rxl.LYSP_RXL
      FROM {T_STORE_RXL} rxl
      INNER JOIN plan_months_s pm
              ON YEAR(rxl.MONTH_DATE) = YEAR(pm.MONTH_DATE)
             AND MONTH(rxl.MONTH_DATE) = MONTH(pm.MONTH_DATE)
    ),
    smd_save AS (
      SELECT smd.ST_CD, smd.MAJCAT, smd.DISP_QTY, pm.FY_MONTH
      FROM {T_STORE_MONTH_DISP} smd
      INNER JOIN plan_months_s pm
              ON smd.MONTH_YEAR = {month_year_expr('pm.MONTH_DATE')}
    )
    SELECT p.ST_CD AS "ST_CD", p.ST_NM AS "ST_NM", p.MAJ_CAT AS "MAJ_CAT",
           p.FY_MONTH AS "FY_MONTH", p.MONTH_NAME AS "MONTH_NAME",
           p.MONTH_DATE AS "MONTH_DATE",
           p.store_status AS "store_status", p.state AS "state",
           p.REF_GRP_NEW AS "REF_GRP_NEW", p.REF_GRP_OLD AS "REF_GRP_OLD",
           p.st_op_date AS "st_op_date", p.stat AS "stat",
           p.LYSP_SALE_Q AS "LYSP_SALE_Q", p.LYSP_SALE_V AS "LYSP_SALE_V",
           p.LYSP_GM_VAL AS "LYSP_GM_VAL", p.ACT_SALE_Q AS "ACT_SALE_Q",
           p.ACT_SALE_V AS "ACT_SALE_V", p.ACT_GM_VAL AS "ACT_GM_VAL",
           p.LYSM_SALE_Q AS "LYSM_SALE_Q", p.LYSM_SALE_V AS "LYSM_SALE_V",
           p.LYSM_GM_VAL AS "LYSM_GM_VAL",
           prd.SEG AS "seg", prd."DIV" AS "div_cat", prd.SUB_DIV AS "sub_div",
           prd.SSN AS "ssn", prd.ASP AS "asp",
           rxl.RXL_VALUE AS "rxl_value", rxl.LYSP_RXL AS "lysp_rxl_value",
           smd.DISP_QTY AS "disp_value"
    FROM mfbs p
    LEFT JOIN {T_DIM_PRODUCT} prd ON prd.MAJ_CAT = p.MAJ_CAT
    LEFT JOIN rxl_save rxl ON rxl.ST_CD = p.ST_CD AND rxl.FY_MONTH = p.FY_MONTH
    LEFT JOIN smd_save smd ON smd.ST_CD = p.ST_CD AND smd.MAJCAT = p.MAJ_CAT
                          AND smd.FY_MONTH = p.FY_MONTH
    ORDER BY p.ST_CD, p.MAJ_CAT
    """


# ── Writes ────────────────────────────────────────────────────────────────────
def dedupe(rows: Sequence[Sequence[Any]], key_idx: Sequence[int]) -> tuple[list, int]:
    """Keep the LAST row per key, mirroring what a MERGE would leave behind.

    Snowflake accepts a UNIQUE constraint and does not enforce it, so a
    duplicated key is a silent double-count rather than an error. The MSSQL
    tables carry real constraints (UQ_MPR_SESSION_KEY on MONTH_PLAN_RESULT,
    PK_MPRS on the stage) that exist because duplicate plan rows were a shipped
    bug, so the duplicates are removed BEFORE the COPY INTO and the result is
    asserted afterwards. Returns (rows, n_dropped) — a non-zero drop is logged
    loudly, because it means the input grid was not unique on its own grain.
    """
    seen: Dict[tuple, int] = {}
    out: List[Sequence[Any]] = []
    for row in rows:
        k = tuple(row[i] for i in key_idx)
        if k in seen:
            out[seen[k]] = row
        else:
            seen[k] = len(out)
            out.append(row)
    return out, len(rows) - len(out)


def assert_unique(table: str, key_cols: Sequence[str], where: str, params: dict) -> None:
    """The replacement for the UNIQUE index. A failure is a FAILED write.

    Mirrors ``routes/akash/salePlan.js::assertKey`` -> ``aksPromote.assertQuality``
    so "is this key unique" means one thing across the promote path and the
    compute path. Named groups are included in the error because "there is a
    duplicate somewhere in 100k rows" is not actionable.
    """
    cols = ", ".join(key_cols)
    row = sfdb.query_one(
        # DUP_SAMPLE, not SAMPLE: SAMPLE is reserved in Snowflake (TABLESAMPLE)
        # and an unquoted alias of that name is a compile error.
        f"SELECT COUNT(*) AS DUP_GROUPS, MIN(SPEC) AS DUP_SAMPLE FROM ("
        f"  SELECT {cols}, COUNT(*) AS N,"
        f"         ARRAY_TO_STRING(ARRAY_CONSTRUCT({cols}), '|') AS SPEC"
        f"  FROM {table} WHERE {where}"
        f"  GROUP BY {cols} HAVING COUNT(*) > 1)",
        params,
    )
    n = int((row["DUP_GROUPS"] if row else 0) or 0)
    if n:
        raise RuntimeError(
            f"{table}: the write completed but FAILED its uniqueness assertion — "
            f"{n} duplicate group(s) on ({cols}), e.g. {row['DUP_SAMPLE']!r}. Snowflake does "
            f"not enforce UNIQUE, so this assertion IS the constraint (it replaces "
            f"UQ_MPR_SESSION_KEY / PK_MPRS). Treat this as a FAILED save, not a warning."
        )


def bulk_insert(table: str, columns: Sequence[str], rows: Sequence[Sequence[Any]],
                *, delete_where: str | None = None, delete_params: dict | None = None,
                conn=None) -> dict:
    """Staged-CSV + COPY INTO. The ONLY write path used by this module.

    Row-by-row INSERT through the connector is ~100-300 ms per statement against
    Snowflake versus ~1-5 ms on local SQL Server; a 100k-row plan would take
    hours instead of seconds. ``sfdb.write_rows`` stages a gzipped CSV and
    COPY INTOs it, and raises if the staged and loaded counts disagree so a
    short load can never read as success.
    """
    return sfdb.write_rows(
        table, list(columns), rows,
        delete_where=delete_where, delete_params=delete_params, conn=conn,
    )


def csv_cell(v):
    """Render one value for the staged CSV.

    ``date`` / ``datetime`` are emitted ISO so the DATE / TIMESTAMP_NTZ target
    columns parse them, and NaN/inf become NULL. Everything else is left to
    ``csv.writer``. Note that TRIM/UPPER are NOT applied here: they belong to
    text columns only, and applying either to a DATE would cast it to text and
    back (lesson 6).
    """
    if v is None:
        return None
    if isinstance(v, (_dt_datetime, _dt_date)):
        return v.isoformat()
    if isinstance(v, Decimal):
        return float(v)
    if isinstance(v, float) and v != v:
        return None
    return v


def next_id(table: str, col: str = "ID") -> int:
    """MAX+1 for an app-assigned id.

    ``AKS_OPS.MONTH_PLAN_SAVE_LOG.ID`` is a plain NUMBER, not an identity —
    identity columns are not migrated. The value still has to exist because the
    Saved page calls DELETE /month-plan-save-log/:id and uses it as a React key.
    Same technique as AKS_OPS.MIGRATION_LOG.ATTEMPT (db-scripts/207).
    """
    n = sfdb.scalar(f"SELECT COALESCE(MAX({col}), 0) + 1 FROM {table}")
    return int(n or 1)


def upsert_save_log(*, session_id, fy, months_csv, row_count, duration_ms, saved_by,
                    b_months, algo_params_json, gen_start, add_row_count=False) -> None:
    """Write / update one AKS_OPS.MONTH_PLAN_SAVE_LOG row.

    MERGE rather than the MSSQL ``IF EXISTS / UPDATE / ELSE INSERT``, which is
    the same thing without the race between the EXISTS and the INSERT.

    FILTER_JSON and ALGO_PARAMS_JSON are VARIANT here (they are NVARCHAR in
    MSSQL), so they go through TRY_PARSE_JSON. That is also why this one row is
    written with an INSERT and not with ``bulk_insert``: COPY INTO from CSV would
    land the JSON as a quoted string inside the VARIANT rather than as an object.

    ``add_row_count`` reproduces the save-rows accumulation (``ROW_COUNT =
    ROW_COUNT + ?``) used when several months share one session id; the commit
    path replaces the value instead.
    """
    if not session_id:
        sfdb.execute(
            f"INSERT INTO {T_SAVE_LOG} "
            f"(ID, FY, MONTHS, FILTER_JSON, ROW_COUNT, DURATION_MS, SAVED_BY, SAVED_AT, "
            f" B1_MONTHS, B2_MONTHS, B3_MONTHS, B4_MONTHS, ALGO_PARAMS_JSON, GEN_START) "
            f"SELECT @id, @fy, @months, TRY_PARSE_JSON('{{}}'), @rc, @ms, @sby, "
            f"       CURRENT_TIMESTAMP(), @b1, @b2, @b3, @b4, TRY_PARSE_JSON(@algo), @gs",
            {"id": next_id(T_SAVE_LOG), "fy": fy, "months": months_csv,
             "rc": row_count, "ms": duration_ms, "sby": saved_by,
             "b1": b_months[0], "b2": b_months[1], "b3": b_months[2], "b4": b_months[3],
             "algo": algo_params_json, "gs": gen_start},
        )
        return

    rc_expr = "t.ROW_COUNT + @rc" if add_row_count else "@rc"
    ms_expr = "t.DURATION_MS + @ms" if add_row_count else "@ms"
    sfdb.execute(
        f"MERGE INTO {T_SAVE_LOG} t "
        f"USING (SELECT @sid AS SESSION_ID) s ON t.SESSION_ID = s.SESSION_ID "
        f"WHEN MATCHED THEN UPDATE SET "
        f"  t.ROW_COUNT = {rc_expr}, t.DURATION_MS = {ms_expr}, "
        f"  t.ALGO_PARAMS_JSON = TRY_PARSE_JSON(@algo), "
        f"  t.GEN_START = COALESCE(t.GEN_START, @gs) "
        f"WHEN NOT MATCHED THEN INSERT "
        f"  (ID, SESSION_ID, FY, MONTHS, FILTER_JSON, ROW_COUNT, DURATION_MS, SAVED_BY, "
        f"   SAVED_AT, B1_MONTHS, B2_MONTHS, B3_MONTHS, B4_MONTHS, ALGO_PARAMS_JSON, GEN_START) "
        f"  VALUES (@id, @sid, @fy, @months, TRY_PARSE_JSON('{{}}'), @rc, @ms, @sby, "
        f"          CURRENT_TIMESTAMP(), @b1, @b2, @b3, @b4, TRY_PARSE_JSON(@algo), @gs)",
        {"id": next_id(T_SAVE_LOG), "sid": session_id, "fy": fy, "months": months_csv,
         "rc": row_count, "ms": duration_ms, "sby": saved_by,
         "b1": b_months[0], "b2": b_months[1], "b3": b_months[2], "b4": b_months[3],
         "algo": algo_params_json, "gs": gen_start},
    )


def months_str(v):
    if isinstance(v, list):
        return ",".join(str(x) for x in v)
    return str(v or "")
