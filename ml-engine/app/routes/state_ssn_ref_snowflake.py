"""
STATE x MAJ_CAT reference blocks from SNOWFLAKE — POST /state-ssn-model/ref-from-sf

Replaces the workbook's REF-1..REF-4 blocks with figures aggregated from the
Snowflake facts, at (STATE, MAJ_CAT) grain. Loads dbo.STATE_SSN_MODEL_REF with
REF_SRC='SF' beside the workbook rows (REF_SRC='XLSX'). See
db-scripts/324_state_ssn_model_ref_majcat.sql.

THE JOIN, AND WHY THERE IS NO VIEW
----------------------------------
MAJ_CAT is already a column on the monthly fact, and STATE comes off the store
master, so the whole thing is one GROUP BY. No Snowflake view is created:

    AKS_SILVER.SLV_FCT_MTH_REF   f      grain (FY_YEAR, FY_MONTH, ST_CD, MAJ_CAT)
    JOIN AKS_SILVER.SLV_DIM_STORE   s   ON s.ST_CD  = f.ST_CD     -> s.STATE
    LEFT JOIN AKS_SILVER.SLV_DIM_PRODUCT p ON p.MAJ_CAT = f.MAJ_CAT -> p.SSN
    GROUP BY s.STATE, f.MAJ_CAT

The product join is a LEFT join on purpose. 174 maj-cats that DO sell have no
row in SLV_DIM_PRODUCT, so an inner join would silently drop their sales. They
land with SSN NULL and are counted in the response.

WHAT SNOWFLAKE SUPPLIES  (measured 02-09-2026)
----------------------------------------------
TWO Snowflake sources, because no single table has all of it:

  1. AKS_SILVER.SLV_FCT_MTH_REF  -> SALES_Q, SALES_V, GM_V
  2. AKS_GOLD.SPACE_PLAN_<period>_<ts>  -> FIX, DISP AREA (Rev Area), average
     stock, AUTO-FIX

The first cut of this loader used only source 1 and left FIX, DISP AREA and the
whole stock family blank. That was a wrong-table mistake, not missing data:
SLV_FCT_MTH_REF's own ACT_AVG_STK_* / LYSM_AVG_STK_* columns really are 0.00 in
every month, but the saved space-plan snapshots carry all of it -- one table per
plan run, e.g. SPACE_PLAN_JUL_SEP_20260824_145814 at 191,588 rows, with STATE on
the row so no store join is needed.

22 of the block's 32 measures are now filled. Ten are not:

  * 0001 OP-Q / OP-V / CL-Q / CL-V -- the snapshot carries AVERAGE stock only
    ("Stk Q/V (avg)"). No opening/closing split exists at this grain.
  * REV-FIX / REV CONT% -- the revised allocation is a planner decision. The BGT
    block supplies AutoFix but no REV-FIX.
  * CO-GP PSF / CO-SALE PSF / GP-PSF ACH% / SALE-PSF ACH% -- "CO-" is undefined
    anywhere in this repo, so the benchmark is unknown. ACH% = own / CO is
    already the pattern at sf_flr_majcat_month.py:384, so all four fill in the
    moment someone says what CO means.

CONTRIBUTION PERCENTAGES ARE RECOMPUTED, NOT SUMMED
---------------------------------------------------
The snapshot's own Fix Cont% / AutoFix Cont% columns are shares within a
store-floor group and total 1,081 and 1,023 across the table. Summing them to
state x maj-cat is meaningless, so FIX_CONT_PCT, STOCK_CONT_PCT and
AUTO_FIX_CONT_PCT are recomputed here as this maj-cat's share of its state --
which is what the grid means by them. INSTALLED_FIX, ST_AREA, FL_AREA and APF
are store-level attributes repeated on every maj-cat row and are never summed
(ASSAM/A totals INSTALLED_FIX to 1,138,675 across its 32 stores' category rows).

LYSM OR ACT? THEY DISAGREE.
---------------------------
Both can describe September 2025. Measured over the whole fact:

    ACT_SALE_V  on FY_YEAR '2025-26', FY_MONTH 9   = 2,851,320,213
    LYSM_SALE_V on FY_YEAR '2026-27', FY_MONTH 9   = 2,919,409,116   (+2.4%)

This module reads the LYSP_*/LYSM_* columns of the CURRENT planning year,
because the workbook's blocks are literally titled 'LYSP (SEP-25)' and
'LYSM (SEP-25)' and those columns are what carry that meaning. Pass
`use_actuals=True` to read ACT_* off the prior-year row instead. The choice
moves every figure by ~2.4%, so it is a parameter and not a silent default.
"""
import logging
from datetime import datetime
from typing import Dict, List, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .. import sfdb
from ..db import get_connection

logger = logging.getLogger(__name__)
router = APIRouter()

REF_TABLE = 'STATE_SSN_MODEL_REF'
REF_SRC = 'SF'
INSERT_BATCH = 5000

FACT = 'V2RETAIL.AKS_SILVER.SLV_FCT_MTH_REF'
# The PLANNING store universe, not the raw table: SLV_DIM_STORE also holds the 39
# non-store plants (RDCs, hubs, offices) as of db-script 337, and every one of them
# would otherwise arrive here as a store. The view is that table minus the plants.
DIM_STORE = 'V2RETAIL.AKS_SILVER.VW_DIM_STORE_PLANNING'
DIM_PRODUCT = 'V2RETAIL.AKS_SILVER.SLV_DIM_PRODUCT'

# The 30-08-2026 workbook's four blocks, as (slot, kind, fiscal year, calendar
# month). FY_MONTH is the CALENDAR month number — verified against MONTH_DATE,
# which returns 2025-09-01 for ('2025-26', 9). Do not derive it from an
# April-start offset.
DEFAULT_SLOTS = [
    {'slot': 1, 'kind': 'LYSP', 'ref_year': 2025, 'ref_month': 9},
    {'slot': 2, 'kind': 'LYSM', 'ref_year': 2025, 'ref_month': 9},
    {'slot': 3, 'kind': 'LYSM', 'ref_year': 2025, 'ref_month': 10},
    {'slot': 4, 'kind': 'LYSM', 'ref_year': 2025, 'ref_month': 11},
]

# ── UNITS ───────────────────────────────────────────────────────────────────────
# Snowflake stores rupees and pieces; the workbook's reference grid is in LAKHS
# and THOUSANDS. Measured by dividing the Snowflake state totals by the
# workbook's, over all 22 states and all four blocks:
#
#     SALES_V   median ratio 102,603   stdev/median 2.0%   -> 1e5  (lakhs)
#     GM_V      median ratio 101,700   stdev/median 1.8%   -> 1e5  (lakhs)
#     SALES_Q   median ratio   1,043   stdev/median 2.5%   -> 1e3  (thousands)
#
# The tightness is the evidence: a ratio that holds to ~2% across 22 states and
# three independent months is a unit, not a coincidence. Scaling here means a
# consumer can put the 'SF' and 'XLSX' rows side by side without knowing any of
# this — which is the whole point of loading them into one table.
#
# The residual after scaling is +1.9% to +7.6%, Snowflake reading HIGH on every
# state. Expected, and NOT to be tuned away: the LYSM columns run ~2.4% above the
# prior year's ACT for the same month (see the module docstring), and 23 maj-cats
# sell in Snowflake that the model does not carry.
SALES_V_SCALE = 100000.0    # rupees -> lakhs
GM_V_SCALE = 100000.0       # rupees -> lakhs
SALES_Q_SCALE = 1000.0      # pieces -> thousands

_MONTH_ABBR = {1: 'JAN', 2: 'FEB', 3: 'MAR', 4: 'APR', 5: 'MAY', 6: 'JUN',
               7: 'JUL', 8: 'AUG', 9: 'SEP', 10: 'OCT', 11: 'NOV', 12: 'DEC'}

DB_COLS = ['PERIOD', 'REF_SRC', 'STATE', 'SSN', 'MAJ_CAT', 'SEG', 'DIV', 'REV_DIV',
           'REF_SLOT', 'REF_KIND', 'REF_PERIOD', 'REF_LABEL',
           'SALES_Q', 'SALES_V', 'GM_V', 'GM_PCT', 'SALE_CONT_PCT',
           'ST_CNT_PER_STATE', 'AREA_PER_STORE', 'SALE_V_PER_STORE', 'GM_V_PER_STORE',
           'FIX', 'DISP_AREA', 'AVG_Q_0001', 'AVG_V_0001', 'STK_PSF_VAL',
           'FIX_CONT_PCT', 'STOCK_CONT_PCT', 'AVG_FIX', 'STR',
           'GP_PSF', 'SALE_PSF', 'AUTO_FIX', 'AUTO_FIX_CONT_PCT',
           'SF_FY_YEAR', 'SF_FY_MONTH', 'SF_MONTH_DATE', 'ST_CNT_MATCHED', 'LOADED_AT']


class SlotSpec(BaseModel):
    """One reference block, named by the CALENDAR month it refers to.

    Naming the fact row instead was the first version of this, and it was wrong
    in a way that reads as correct: on the FY_YEAR='2025-26', FY_MONTH=9 row the
    LYSM_* columns hold SEPTEMBER 2024, because "last year same month" is
    relative to that row's own month. Reading them for a block labelled
    'LYSM (SEP-25)' silently loaded figures a full year early --
    1,313,887,147 instead of 2,919,409,116, a 2.2x error that nothing downstream
    would have flagged. So the caller names the reference period and this module
    resolves which row and which columns carry it.
    """
    slot: int
    kind: str = 'LYSM'
    ref_year: int          # calendar year of the reference period, e.g. 2025
    ref_month: int         # calendar month, 9 = September


class RefSfReq(BaseModel):
    period: str = ''
    slots: Optional[List[SlotSpec]] = None
    # Read ACT_* off the named month instead of LYSP_*/LYSM_*. See the module
    # docstring — the two disagree by ~2.4% on the same month.
    use_actuals: bool = False
    # Keep rows whose maj-cat has no SLV_DIM_PRODUCT row (and therefore no SSN).
    # On by default: dropping them loses real sales.
    keep_unmatched_majcat: bool = True
    # Remove the workbook-landed rows for this period, so the grid is Snowflake-only.
    drop_xlsx: bool = True
    # Override snapshot auto-discovery (newest non-empty SPACE_PLAN_<period>_* table).
    snapshot_table: Optional[str] = None


def _v(row, key, default=None):
    try:
        val = row[key]
    except Exception:
        return default
    return default if val is None else val


def _f(v) -> Optional[float]:
    if v is None:
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _measure_cols(kind: str, use_actuals: bool):
    """(sale_q, sale_v, gm_v) column names for this block kind."""
    if use_actuals:
        return 'ACT_SALE_Q', 'ACT_SALE_V', 'ACT_GM_VAL'
    k = (kind or '').strip().upper()
    if k == 'LYSP':
        return 'LYSP_SALE_Q', 'LYSP_SALE_V', 'LYSP_GM_VAL'
    if k == 'LYSM':
        return 'LYSM_SALE_Q', 'LYSM_SALE_V', 'LYSM_GM_VAL'
    raise HTTPException(status_code=422, detail=(
        f'Unknown reference kind {kind!r}. Expected LYSP or LYSM, or pass '
        f'use_actuals=true to read the ACT_* columns of the named month.'))


def _fetch_state_stores() -> Dict[str, dict]:
    """Per-STATE store count and total area, aggregated OFF the fact.

    Deliberately a separate query. Summing s.AREA across the joined fact
    multiplies each store's area by its number of maj-cat rows — a probe of one
    state returned 25,218 sq ft for two stores, because the area was counted once
    per category. Store-grain measures must be aggregated at store grain.
    """
    sql = f"""
        SELECT UPPER(TRIM(STATE)) AS STATE,
               COUNT(DISTINCT ST_CD) AS ST_CNT,
               SUM(AREA)             AS TOT_AREA
          FROM {DIM_STORE}
         WHERE STATE IS NOT NULL
         GROUP BY UPPER(TRIM(STATE))"""
    out = {}
    for r in sfdb.query(sql):
        st = _v(r, 'STATE')
        if not st:
            continue
        cnt = int(_f(_v(r, 'ST_CNT')) or 0)
        area = _f(_v(r, 'TOT_AREA'))
        out[st] = {'ST_CNT': cnt, 'TOT_AREA': area,
                   'AREA_PER_STORE': (area / cnt) if (area and cnt) else None}
    return out


def _resolve_row(ref_year: int, ref_month: int, kind: str, use_actuals: bool):
    """Which fact row and which column family carry the named reference period.

    Resolved by reading MONTH_DATE out of the fact rather than computing a
    fiscal offset. FY_MONTH is the CALENDAR month number and FY_YEAR is the
    fiscal span, but that is an observation about this table, not a contract --
    so it is looked up, not assumed.

      use_actuals  -> the ACT_* columns of the reference month itself
      LYSM / LYSP  -> the LYSM_*/LYSP_* columns of the SAME month ONE YEAR LATER,
                      because those columns look back a year from their own row

    Returns (fy_year, fy_month, month_date, (q_col, v_col, gm_col)).
    """
    k = (kind or '').strip().upper()
    if use_actuals:
        target_year, cols = ref_year, ('ACT_SALE_Q', 'ACT_SALE_V', 'ACT_GM_VAL')
    elif k == 'LYSM':
        target_year, cols = ref_year + 1, ('LYSM_SALE_Q', 'LYSM_SALE_V', 'LYSM_GM_VAL')
    elif k == 'LYSP':
        target_year, cols = ref_year + 1, ('LYSP_SALE_Q', 'LYSP_SALE_V', 'LYSP_GM_VAL')
    else:
        raise HTTPException(status_code=422, detail=(
            f'Unknown reference kind {kind!r}. Expected LYSP or LYSM, or pass '
            f'use_actuals=true to read the ACT_* columns of the reference month.'))

    rows = sfdb.query(
        f"""SELECT DISTINCT FY_YEAR, FY_MONTH, MONTH_DATE FROM {FACT}
             WHERE YEAR(MONTH_DATE) = @y AND MONTH(MONTH_DATE) = @m""",
        {'y': target_year, 'm': ref_month})
    if not rows:
        raise HTTPException(status_code=422, detail=(
            f'{FACT} has no month for {target_year}-{ref_month:02d}, which is where '
            f'the {k or "ACT"} figures for {ref_year}-{ref_month:02d} would live. '
            f'Nothing was changed.'))
    if len(rows) > 1:
        raise HTTPException(status_code=422, detail=(
            f'{target_year}-{ref_month:02d} maps to more than one fact month: '
            f'{[(_v(r, "FY_YEAR"), _v(r, "FY_MONTH")) for r in rows]}. Refusing to '
            f'guess which one the block means.'))
    r = rows[0]
    return _v(r, 'FY_YEAR'), int(_f(_v(r, 'FY_MONTH'))), _v(r, 'MONTH_DATE'), cols


def _fetch_slot(spec: SlotSpec, use_actuals: bool):
    """One reference block, aggregated to (STATE, MAJ_CAT)."""
    fy_year, fy_month, month_date, (q_col, v_col, gm_col) = _resolve_row(
        spec.ref_year, spec.ref_month, spec.kind, use_actuals)
    sql = f"""
        SELECT UPPER(TRIM(s.STATE))        AS STATE,
               UPPER(TRIM(f.MAJ_CAT))      AS MAJ_CAT,
               MAX(p.SSN)                  AS SSN,
               MAX(p.SEG)                  AS SEG,
               MAX(p.DIV)                  AS DIV,
               MAX(p.SUB_DIV)              AS SUB_DIV,
               COUNT(DISTINCT f.ST_CD)     AS ST_CNT_MATCHED,
               SUM(f.{q_col})              AS SALES_Q,
               SUM(f.{v_col})              AS SALES_V,
               SUM(f.{gm_col})             AS GM_V
          FROM {FACT} f
          JOIN {DIM_STORE} s        ON s.ST_CD = f.ST_CD
          LEFT JOIN {DIM_PRODUCT} p ON UPPER(TRIM(p.MAJ_CAT)) = UPPER(TRIM(f.MAJ_CAT))
         WHERE f.FY_YEAR = @fy_year
           AND f.FY_MONTH = @fy_month
           AND s.STATE IS NOT NULL
           AND f.MAJ_CAT IS NOT NULL
         GROUP BY UPPER(TRIM(s.STATE)), UPPER(TRIM(f.MAJ_CAT))"""
    try:
        rows = sfdb.query(sql, {'fy_year': fy_year, 'fy_month': fy_month})
    except Exception as e:
        raise HTTPException(status_code=502, detail=(
            f'Snowflake query failed for slot {spec.slot} ({fy_year} month '
            f'{fy_month}): {type(e).__name__}: {e}'))
    if not rows:
        raise HTTPException(status_code=422, detail=(
            f'Slot {spec.slot}: no rows in {FACT} for FY_YEAR={fy_year!r}, '
            f'FY_MONTH={fy_month}. Nothing was changed.'))
    return rows, {'fy_year': fy_year, 'fy_month': fy_month, 'month_date': month_date,
                  'read_from': f'{q_col[:-8]}*'}


# ── The space-plan GOLD snapshot: where the fixture / stock / PSF measures live ──
# SLV_FCT_MTH_REF carries sales and margin and NOTHING ELSE — its ACT_AVG_STK_* and
# LYSM_AVG_STK_* columns are 0.00 in every month. That is why FIX, DISP AREA and the
# whole stock family came back blank on the first cut of this loader: the wrong table
# was being asked. They live in the saved space-plan snapshots in AKS_GOLD, one table
# per plan run, e.g. SPACE_PLAN_JUL_SEP_20260824_145814 (191,588 rows, 28 states,
# 422 maj-cats, 454 stores). Those tables carry STATE directly, so no store join.
#
# Column names inside a snapshot are PERIOD-STAMPED -- 'JUL-26 ACT Stk V (avg)',
# 'JUL-SEP-BGT SSN 2026 Fix' -- so they are discovered by pattern, never hardcoded.
# Next quarter's snapshot says 'OCT-26 ACT ...' and the same patterns still match.
#
# Measured on SPACE_PLAN_JUL_SEP_20260824_145814: of its 138 numeric columns, 126
# carry data and 12 are all-zero. The 12 are exactly the 'LYSP SSN AVG (JUL-SEP)-2026'
# block's Fix / Rev Area / Stk / GP PSF / AutoFix -- that block was never computed in
# this run. So the fixture side is taken from the BGT block and the stock side from
# the ACT block, which do have values.
SNAPSHOT_SCHEMA = 'AKS_GOLD'
SNAPSHOT_PREFIX = 'SPACE_PLAN_'

# logical name -> LIKE pattern, matched against the snapshot's own column names.
SNAPSHOT_PATTERNS = {
    'FIX':       '%BGT SSN%Fix',                    # allocated fixtures per maj-cat
    'REV_AREA':  '%BGT SSN%Rev Area%',              # -> DISP AREA
    'AUTO_FIX':  '%BGT SSN%Algo(FIN) (AutoFix)%',
    'STK_Q':     '%ACT Stk Q (avg)%',
    'STK_V':     '%ACT Stk V (avg)%',
}

# Columns that are STORE-level attributes repeated on every maj-cat row. Never
# SUM these: ASSAM/A returns INSTALLED_FIX = 1,138,675 across its 32 stores'
# category rows, against a real installed count in the hundreds. Same trap that
# made SUM(s.AREA) report 25,218 sq ft for two stores earlier.
SNAPSHOT_STORE_LEVEL = ('INSTALLED_FIX', 'ST_AREA', 'FL_AREA', 'ST_TTL_FIX', 'APF')


def _latest_snapshot(period: str) -> str:
    """Newest non-empty AKS_GOLD space-plan snapshot whose name matches `period`.

    'JUL-SEP-2026' -> SPACE_PLAN_JUL_SEP_%. Several runs of the same period exist
    (five JUL_SEP tables, three of them empty), so the newest with rows wins and
    the empty ones are skipped rather than silently producing a blank join.
    """
    token = ''.join(ch if ch.isalnum() else '_' for ch in period.upper())
    parts = [p for p in token.split('_') if p and not p.isdigit()]
    like = f'{SNAPSHOT_PREFIX}{"_".join(parts)}%' if parts else f'{SNAPSHOT_PREFIX}%'
    rows = sfdb.query(
        """SELECT TABLE_NAME, ROW_COUNT FROM V2RETAIL.INFORMATION_SCHEMA.TABLES
            WHERE TABLE_SCHEMA = @sch AND TABLE_NAME LIKE @like
              AND IFNULL(ROW_COUNT, 0) > 0
            ORDER BY TABLE_NAME DESC""",
        {'sch': SNAPSHOT_SCHEMA, 'like': like})
    if not rows:
        raise HTTPException(status_code=422, detail=(
            f'No non-empty {SNAPSHOT_SCHEMA} table matching {like!r}. FIX, DISP AREA '
            f'and the stock measures come from a saved space-plan snapshot; without one '
            f'they cannot be filled. Save a space plan for this period, or pass '
            f'snapshot_table explicitly. Nothing was changed.'))
    return _v(rows[0], 'TABLE_NAME')


def _discover_snapshot_cols(table: str) -> Dict[str, str]:
    """logical name -> actual column, by pattern. Reports every miss at once."""
    out, missing = {}, []
    for name, pat in SNAPSHOT_PATTERNS.items():
        rows = sfdb.query(
            """SELECT COLUMN_NAME FROM V2RETAIL.INFORMATION_SCHEMA.COLUMNS
                WHERE TABLE_SCHEMA = @sch AND TABLE_NAME = @t AND COLUMN_NAME LIKE @p
                ORDER BY LENGTH(COLUMN_NAME), ORDINAL_POSITION""",
            {'sch': SNAPSHOT_SCHEMA, 't': table, 'p': pat})
        if rows:
            # Shortest match first: 'BGT SSN 2026 Fix' beats 'BGT SSN 2026 Fix Cont%'.
            out[name] = _v(rows[0], 'COLUMN_NAME')
        else:
            missing.append(f'{name} (LIKE {pat!r})')
    if missing:
        raise HTTPException(status_code=422, detail=(
            f'{table} has no column matching: {", ".join(missing)}. The snapshot layout '
            f'has changed; update SNAPSHOT_PATTERNS. Nothing was changed.'))
    return out


def _fetch_snapshot(table: str, cols: Dict[str, str]) -> Dict[tuple, dict]:
    """(STATE, MAJ_CAT) -> fixture / area / stock aggregates from the snapshot."""
    sel = ', '.join(f'SUM("{c}") AS {name}' for name, c in cols.items())
    sql = f"""
        SELECT UPPER(TRIM(STATE)) AS STATE, UPPER(TRIM(MAJ_CAT)) AS MAJ_CAT,
               {sel},
               COUNT(DISTINCT ST_CD) AS ST_CNT,
               AVG(APF) AS APF
          FROM V2RETAIL.{SNAPSHOT_SCHEMA}.{table}
         WHERE STATE IS NOT NULL AND MAJ_CAT IS NOT NULL
         GROUP BY UPPER(TRIM(STATE)), UPPER(TRIM(MAJ_CAT))"""
    out = {}
    for r in sfdb.query(sql):
        key = (_v(r, 'STATE'), _v(r, 'MAJ_CAT'))
        out[key] = {name: _f(_v(r, name)) for name in cols}
        out[key]['ST_CNT'] = int(_f(_v(r, 'ST_CNT')) or 0)
        out[key]['APF'] = _f(_v(r, 'APF'))
    return out


def _model_ssn_map(period: str) -> Dict[str, str]:
    """MAJ_CAT -> SSN, from the workbook's own maj-cat plane.

    The fallback when AKS_SILVER.SLV_DIM_PRODUCT has no row for a maj-cat, which
    it does not for 174 of the categories that actually sell. The workbook is
    authoritative here and complete: every one of its 927 maj-cats carries
    exactly one season. Using it turns most would-be NULLs into the right answer
    instead of a hole.
    """
    conn = get_connection()
    cur = conn.cursor()
    try:
        cur.execute("""SELECT DISTINCT MAJ_CAT, SSN FROM dbo.STATE_SSN_MODEL
                        WHERE PERIOD = ? AND GRAIN = 'STATE_MAJ_CAT'
                          AND MAJ_CAT IS NOT NULL AND SSN IS NOT NULL""", period)
        out = {}
        for mc, ssn in cur.fetchall():
            out.setdefault(mc.strip().upper(), ssn.strip().upper())
        return out
    finally:
        cur.close()
        conn.close()


def _build(spec: SlotSpec, rows, srcinfo: dict, stores, keep_unmatched: bool,
           ssn_fallback: Optional[Dict[str, str]] = None):
    """Shape one slot's Snowflake rows into REF rows, with the derived ratios."""
    md = srcinfo.get('month_date')
    # The block is labelled by the period it REFERS TO, not the row it was read
    # from. REF-2 'LYSM (SEP-25)' is built from the Sep-2026 row's LYSM columns.
    ref_period = f'{_MONTH_ABBR.get(spec.ref_month, spec.ref_month)}-{spec.ref_year % 100:02d}'
    label = f'REF-{spec.slot} {spec.kind.upper()} ({ref_period})'

    # SALE CONT% is a maj-cat's share of its STATE's sales for this block, so the
    # denominator is per state and must be totalled before any row is emitted.
    state_sales: Dict[str, float] = {}
    for r in rows:
        st = _v(r, 'STATE')
        state_sales[st] = state_sales.get(st, 0.0) + (_f(_v(r, 'SALES_V')) or 0.0)

    fb = ssn_fallback or {}
    out, dropped, no_ssn, from_fallback = [], 0, 0, 0
    for r in rows:
        st = _v(r, 'STATE')
        ssn = _v(r, 'SSN')
        if ssn is None:
            ssn = fb.get(_v(r, 'MAJ_CAT'))
            if ssn is not None:
                from_fallback += 1
        if ssn is None:
            no_ssn += 1
            if not keep_unmatched:
                dropped += 1
                continue
        sales_q, sales_v, gm_v = (_f(_v(r, 'SALES_Q')), _f(_v(r, 'SALES_V')),
                                  _f(_v(r, 'GM_V')))
        # Into the workbook's units, so 'SF' and 'XLSX' rows are comparable.
        if sales_q is not None:
            sales_q /= SALES_Q_SCALE
        if sales_v is not None:
            sales_v /= SALES_V_SCALE
        if gm_v is not None:
            gm_v /= GM_V_SCALE
        sm = stores.get(st) or {}
        cnt = sm.get('ST_CNT') or 0
        tot = state_sales.get(st) or 0.0
        out.append({
            'PERIOD': None, 'REF_SRC': REF_SRC, 'STATE': st,
            'SSN': (str(ssn).strip().upper() if ssn is not None else None),
            'MAJ_CAT': _v(r, 'MAJ_CAT'),
            'SEG': _v(r, 'SEG'), 'DIV': _v(r, 'DIV'), 'REV_DIV': _v(r, 'DIV'),
            'REF_SLOT': spec.slot, 'REF_KIND': spec.kind.upper(),
            'REF_PERIOD': ref_period, 'REF_LABEL': label,
            'SALES_Q': sales_q, 'SALES_V': sales_v, 'GM_V': gm_v,
            'GM_PCT': (gm_v / sales_v) if (gm_v is not None and sales_v) else None,
            'SALE_CONT_PCT': (sales_v / tot) if (sales_v is not None and tot) else None,
            'ST_CNT_PER_STATE': cnt or None,
            'AREA_PER_STORE': sm.get('AREA_PER_STORE'),
            'SALE_V_PER_STORE': (sales_v / cnt) if (sales_v is not None and cnt) else None,
            'GM_V_PER_STORE': (gm_v / cnt) if (gm_v is not None and cnt) else None,
            'SF_FY_YEAR': srcinfo.get('fy_year'),
            'SF_FY_MONTH': srcinfo.get('fy_month'),
            'SF_MONTH_DATE': md, 'ST_CNT_MATCHED': int(_f(_v(r, 'ST_CNT_MATCHED')) or 0),
            'LOADED_AT': None,
        })
    return out, {'rows': len(out), 'no_ssn': no_ssn, 'dropped': dropped,
                 'ssn_from_model_fallback': from_fallback,
                 'ref_period': ref_period, 'label': label,
                 'read_from_fy': '%s m%s' % (srcinfo.get('fy_year'), srcinfo.get('fy_month')),
                 'read_from_cols': srcinfo.get('read_from'),
                 'month_date': str(md) if md else None}


@router.post('/ref-from-sf')
def state_ssn_ref_from_snowflake(req: RefSfReq):
    period = ' '.join((req.period or '').split()).strip().upper()[:30] or 'DEFAULT'
    specs = req.slots or [SlotSpec(**s) for s in DEFAULT_SLOTS]

    seen = {}
    for s in specs:
        if s.slot in seen:
            raise HTTPException(status_code=422, detail=(
                f'Slot {s.slot} is specified twice. Each REF_SLOT must appear once.'))
        seen[s.slot] = s

    stores = _fetch_state_stores()
    if not stores:
        raise HTTPException(status_code=502, detail=(
            f'{DIM_STORE} returned no STATE rows, so no store counts or areas could '
            f'be resolved. Nothing was changed.'))

    ssn_fallback = _model_ssn_map(period)

    snap_table = req.snapshot_table or _latest_snapshot(period)
    snap_cols = _discover_snapshot_cols(snap_table)
    snap = _fetch_snapshot(snap_table, snap_cols)

    all_rows: List[dict] = []
    per_slot = {}
    for s in specs:
        rows, srcinfo = _fetch_slot(s, req.use_actuals)
        built, info = _build(s, rows, srcinfo, stores, req.keep_unmatched_majcat,
                             ssn_fallback)
        all_rows.extend(built)
        per_slot[s.slot] = info

    # ── fill the fixture / stock / PSF family from the snapshot ────────────────
    # Sums are safe on the snapshot's per-maj-cat columns (Fix, Rev Area, Stk) but
    # NOT on the contribution percentages -- those sum to ~1.0 per store-floor group
    # and total 1,081 across the table. So the CONT% columns are RECOMPUTED as this
    # maj-cat's share of its state, which is what the grid means by them.
    state_fix: Dict[str, float] = {}
    state_stk: Dict[str, float] = {}
    for r in all_rows:
        m = snap.get((r['STATE'], r['MAJ_CAT']))
        if not m:
            continue
        k = (r['STATE'], r['REF_SLOT'])
        state_fix[k] = state_fix.get(k, 0.0) + (m.get('FIX') or 0.0)
        state_stk[k] = state_stk.get(k, 0.0) + (m.get('STK_V') or 0.0)

    matched = 0
    for r in all_rows:
        m = snap.get((r['STATE'], r['MAJ_CAT']))
        if not m:
            continue
        matched += 1
        k = (r['STATE'], r['REF_SLOT'])
        fix, area = m.get('FIX'), m.get('REV_AREA')
        stk_q, stk_v = m.get('STK_Q'), m.get('STK_V')
        cnt = m.get('ST_CNT') or 0
        sales_v, gm_v = r.get('SALES_V'), r.get('GM_V')

        r['FIX'] = fix
        r['DISP_AREA'] = area
        r['AVG_Q_0001'] = (stk_q / SALES_Q_SCALE) if stk_q is not None else None
        r['AVG_V_0001'] = (stk_v / SALES_V_SCALE) if stk_v is not None else None
        r['AUTO_FIX'] = m.get('AUTO_FIX')
        r['AVG_FIX'] = (fix / cnt) if (fix is not None and cnt) else None
        # ── PSF is RUPEES per square foot, not lakhs per square foot ──────────
        # The numerators above were scaled into lakhs so they line up with the
        # workbook's value columns; PSF must undo that, or "sales per square foot"
        # comes out as 0.0044 instead of 443 and reads as a rounding artefact.
        # Denominator is the maj-cat's own revenue area from the snapshot.
        #
        # NOT RECONCILED TO THE WORKBOOK'S OWN PSF SCALE. The workbook shows
        # SALE PSF 7.27 for ANDHRA PRADESH / W where its SALES_V is 1.689 and its
        # FIX 31.2 -- no combination of those with an area reproduces 7.27, so the
        # sheet's PSF is on some other base. Rupees per square foot is the
        # conventional reading and is what is stored; confirm the definition before
        # comparing these against the sheet cell for cell.
        r['STK_PSF_VAL'] = (stk_v / area) if (stk_v is not None and area) else None
        r['GP_PSF'] = (gm_v * GM_V_SCALE / area) if (gm_v is not None and area) else None
        r['SALE_PSF'] = (sales_v * SALES_V_SCALE / area) if (sales_v is not None and area) else None
        # STR = stock / cost of sales. Guard a non-positive COGS rather than
        # returning a negative turn ratio.
        cogs = (sales_v - gm_v) if (sales_v is not None and gm_v is not None) else None
        r['STR'] = ((stk_v / SALES_V_SCALE) / cogs) if (stk_v is not None and cogs and cogs > 0) else None
        tf, ts = state_fix.get(k) or 0.0, state_stk.get(k) or 0.0
        r['FIX_CONT_PCT'] = (fix / tf) if (fix is not None and tf) else None
        r['STOCK_CONT_PCT'] = (stk_v / ts) if (stk_v is not None and ts) else None
        r['AUTO_FIX_CONT_PCT'] = ((m.get('AUTO_FIX') or 0.0) / tf) if tf else None

    # Coverage against what the model actually expects, reported not enforced:
    # 28% of the workbook's maj-cats have no Snowflake sales at all.
    conn = get_connection()
    cur = conn.cursor()
    try:
        cur.execute("""SELECT DISTINCT MAJ_CAT FROM dbo.STATE_SSN_MODEL
                        WHERE PERIOD = ? AND GRAIN = 'STATE_MAJ_CAT'""", period)
        model_majcats = {r[0].strip().upper() for r in cur.fetchall() if r[0]}
    finally:
        cur.close()
        conn.close()
    sf_majcats = {r['MAJ_CAT'] for r in all_rows}
    missing = sorted(model_majcats - sf_majcats)
    extra = sorted(sf_majcats - model_majcats)

    now = datetime.now()
    conn = get_connection()
    cur = conn.cursor()
    try:
        cur.fast_executemany = True
    except Exception:
        pass
    sql = (f"INSERT INTO dbo.{REF_TABLE} ({','.join(DB_COLS)}) "
           f"VALUES ({','.join(['?'] * len(DB_COLS))})")
    inserted = 0
    try:
        cur.execute(f"DELETE FROM dbo.{REF_TABLE} WHERE PERIOD = ? AND REF_SRC = ?",
                    period, REF_SRC)
        # The workbook rows are a different GRAIN (STATE x SSN, MAJ_CAT NULL) sitting
        # in the same grid, where their blank FIX reads as missing data rather than
        # "not applicable at this grain". Removed by default so the reference blocks
        # are Snowflake-only. Re-run the workbook importer to bring them back.
        if req.drop_xlsx:
            cur.execute(f"DELETE FROM dbo.{REF_TABLE} WHERE PERIOD = ? AND REF_SRC = 'XLSX'",
                        period)
            dropped_xlsx = cur.rowcount
        else:
            dropped_xlsx = 0
        conn.commit()
        recs = []
        for r in all_rows:
            r['PERIOD'] = period
            r['LOADED_AT'] = now
            recs.append(tuple(r.get(c) for c in DB_COLS))
        for i in range(0, len(recs), INSERT_BATCH):
            chunk = recs[i:i + INSERT_BATCH]
            cur.executemany(sql, chunk)
            conn.commit()
            inserted += len(chunk)
    finally:
        cur.close()
        conn.close()

    logger.info('[state-ssn-ref-sf] %s rows=%d slots=%d majcats=%d missing=%d',
                period, inserted, len(specs), len(sf_majcats), len(missing))
    return {
        'ok': True, 'period': period, 'ref_src': REF_SRC, 'rows': inserted,
        'xlsx_rows_removed': dropped_xlsx,
        'source': {'fact': FACT, 'store_dim': DIM_STORE, 'product_dim': DIM_PRODUCT,
                   'measures': 'ACT_*' if req.use_actuals else 'LYSP_*/LYSM_*',
                   'snapshot': f'{SNAPSHOT_SCHEMA}.{snap_table}',
                   'snapshot_columns': snap_cols,
                   'snapshot_matched_rows': matched,
                   'snapshot_keys': len(snap)},
        'slots': per_slot,
        'states': len({r['STATE'] for r in all_rows}),
        'maj_cats': len(sf_majcats),
        'coverage': {
            'model_maj_cats': len(model_majcats),
            'supplied_by_snowflake': len(model_majcats & sf_majcats),
            'missing_from_snowflake': len(missing),
            'missing_sample': missing[:25],
            'in_snowflake_not_in_model': len(extra),
        },
        'measures_supplied': ['SALES_Q', 'SALES_V', 'GM_V', 'GM_PCT', 'SALE_CONT_PCT',
                              'ST_CNT_PER_STATE', 'AREA_PER_STORE',
                              'SALE_V_PER_STORE', 'GM_V_PER_STORE',
                              'FIX', 'DISP_AREA', 'AVG_Q_0001', 'AVG_V_0001',
                              'STK_PSF_VAL', 'FIX_CONT_PCT', 'STOCK_CONT_PCT',
                              'AVG_FIX', 'STR', 'GP_PSF', 'SALE_PSF',
                              'AUTO_FIX', 'AUTO_FIX_CONT_PCT'],
        'units': {'SALES_V': 'lakhs (rupees / %g)' % SALES_V_SCALE,
                  'GM_V': 'lakhs (rupees / %g)' % GM_V_SCALE,
                  'SALES_Q': 'thousands (pieces / %g)' % SALES_Q_SCALE},
        'measures_null_and_why': {
            'OP_Q_0001 / OP_V_0001 / CL_Q_0001 / CL_V_0001':
                'the snapshot carries AVERAGE stock only ("Stk Q/V (avg)") - there is '
                'no opening/closing split at this grain',
            'REV_FIX / REV_CONT_PCT':
                'the revised fixture allocation is a planner decision, not a fact. The '
                'BGT block supplies AutoFix but no REV-FIX',
            'CO_GP_PSF / CO_SALE_PSF / GP_PSF_ACH_PCT / SALE_PSF_ACH_PCT':
                '"CO-" is undefined in this repo, so the benchmark that GP_PSF and '
                'SALE_PSF would be divided by is unknown. Say what CO means and all '
                'four fill in at once - ACH% = own / CO is already the pattern in '
                'sf_flr_majcat_month.py:384',
        },
    }
