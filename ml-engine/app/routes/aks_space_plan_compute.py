"""aks_space_plan_compute.py — AKASH SIR MODULE (P3) : Space Plan compute on Snowflake.

Snowflake sibling of ``app/routes/space_plan_compute.py``. Mount alongside it; the
MSSQL original is untouched and both can run side by side.

    POST /aks/space-plan            the engine (preview / export / direct save)
    GET  /aks/space-plan/last-run   the per-user grid snapshot

═══ WHAT WAS PORTED, AND WHAT DELIBERATELY WAS NOT ═══════════════════════════

**The algorithm is not ported. It is IMPORTED.**

``app/algorithms/space_plan.py`` (1,267 lines, STAGE 01-16) is already a pure
function: it takes record lists and returns rows, and touches no database. Every
derived-column pass in the original route file — ``attach_derived_columns`` (674
lines), ``fixture_core_columns``, ``_persave_column_plan``, ``greedy_topup``,
``_bgt_month_window``, the Fixture Core .xlsx writer — is likewise pure. So this
file imports all of it from the original module rather than copying it.

That is the strongest possible guarantee of the one rule ("the algorithm must not
change"): there is no second copy that can drift. A change to a band, a rounding
ladder or a column order lands in both stacks at once, and a parity run compares
two callers of the SAME function. What is genuinely ported is only:

    1. the 21 SQL reads that feed the algorithm      (MSSQL -> AKS_SILVER)
    2. the write path                                 (bcp / executemany -> COPY INTO)
    3. the per-save table lifecycle                   (see PER-SAVE below)
    4. the save-log / save-job registry               (OUTPUT INSERTED -> sequence)

═══ SOURCE-SCHEMA SURPRISES (read from INFORMATION_SCHEMA, not from the plan) ══

  * ``SPACE_PLAN_GM_MIN_MAX_MONTH`` -> ``SLV_SP_GM_MIN_MAX``. NOT
    ``SLV_SP_GM_MIN_MAX_MONTH``, which does not exist. It is also absent from the
    ``T`` map in ``planning-service/src/routes/akash/spacePlan.js`` (the Node read
    paths never touch it), so there was nothing to copy the name from.

  * ``SLV_SP_MIN_MAX.NAT_MODEL / DIMAPUR_MODEL / NAT_NEW_MODEL`` and all five
    ``SLV_SP_STORE_CAT`` flags are **BOOLEAN**, not the source's ``BIT``. pyodbc
    hands a BIT back as ``0``/``1``; the connector hands a BOOLEAN back as
    ``False``/``True``. The algorithm does arithmetic on these. Left alone they
    would not raise — ``True`` is ``1`` in Python — but ``ISNULL(x,0)`` on a
    BOOLEAN is a Snowflake compile error, and a bool leaking into a numeric
    result column serialises as ``true``. Every one is projected through
    ``IFF(IFNULL(c,FALSE),1,0)`` so the record dicts are byte-identical to the
    MSSQL ones.

  * ``TRY_CONVERT(FLOAT, sm.AREA)`` -> ``TRY_TO_DOUBLE(TO_VARCHAR(sm.AREA))``.
    Snowflake's ``TRY_TO_DOUBLE`` takes VARCHAR only and ``AREA`` is
    ``NUMBER(18,4)``, so the direct translation is a compile error.

  * ``ST_FLR_SUBDIVISION``'s floor column is ``FINAL_FLR``. Every other Space
    Plan table calls it ``FL``. Preserved.

  * ``SLV_MONTH_PLAN_REF_PERIOD.ENTRIES_JSON`` is **VARIANT**, not NVARCHAR.
    Read through ``TO_VARCHAR`` and double-decoded defensively, because a Bronze
    load that stored the source's JSON *string* into a VARIANT yields a
    JSON-encoded string rather than an object.

  * ``AKS_GOLD.GLD_SP_RESULT_REF`` has no ``AUTOFIX_FIN`` column, though
    ``_SPR_METRICS`` writes one (it still carries the retired
    ``FLR_GP_PSF_CONT_PCT``). Reported, not patched — this file does not own the
    DDL. The write intersects with the live column list, so the fallback child
    table stores 15 of its 16 metrics instead of failing. It is a FALLBACK only:
    references normally live as columns in the per-save table.

  * The Dimapur model master has no AKS mirror. It is read from
    ``V2RETAIL.BRONZE.ST_MAJ_CAT_MONTH_WISE_DIMAPUR_MODEL_MASTER`` —
    which is where the ORIGINAL reads it from too (via
    ``db.get_snowflake_connection``), so this one read is not a port at all and
    parity on it is exact by construction. Overridable with
    ``AKS_SP_DIMAPUR_TABLE``.

═══ PER-SAVE TABLES ══════════════════════════════════════════════════════════

``createPerSaveTable`` in ``spacePlan.js`` is the contract, and it is a
JavaScript function that Python cannot call. What is reproduced here is its
LIFECYCLE, statement for statement and in the same order, because the order is
the whole design (DDL auto-commits, so nothing can span create-then-load):

    1. INSERT AKS_OPS.SP_PERSAVE_TABLE  STATE='CREATING'   <- BEFORE the DDL
    2. CREATE TABLE IF NOT EXISTS ...                      -> STATE='CREATED'
    3. COPY INTO the rows                                  -> STATE='LOADED'
    4. the SP_SAVE_LOG row that makes it reachable

Deviations from the original, both forced:

  * The original does ``DROP TABLE IF EXISTS`` then ``CREATE``. The contract is
    ``CREATE TABLE IF NOT EXISTS`` — a retry must not destroy rows a first
    attempt already landed. Followed. The name embeds a timestamp to the second,
    so this changes nothing in practice.
  * Column names keep the original's ``_sql_ident`` spelling (128-char
    truncation and all) so a saved plan has the same physical names on both
    stacks and the Node read paths address them identically. Only the QUOTING
    changes: ``[name]`` -> ``q(name)``, mirroring ``sf.q()`` exactly, including
    "bare if possible, because a quoted identifier is case-sensitive forever".

═══ WRITES ═══════════════════════════════════════════════════════════════════

``_bcp_insert`` is gone: ``bcp`` is a SQL Server client utility with no Snowflake
equivalent. Both it and the ``executemany`` fallback are replaced by ONE path,
``sfdb.write_rows`` (staged gzip CSV + COPY INTO). There is no row-by-row
fallback and there is deliberately no "skip the bad row" behaviour: COPY runs
``ON_ERROR = ABORT_STATEMENT`` and ``write_rows`` raises when the staged and
loaded counts disagree, so a short load can never read as success.

═══ MEASURED PARITY, AND THE ONE THING THAT DOES NOT MATCH ═══════════════════

Both engines, same plan month (FY 2026-27, ref months 7-8, period NOV, plan_dt
2026-11-01), 10 stores, fed from IDENTICAL input rows, 4,150 result rows each:

    183 GLD_SP_RESULT columns   759,450 cells   0 differing
    all 304 produced columns  1,261,600 cells   0 differing  <- order equalised
    all 304 produced columns  1,261,600 cells   1,936 differing (0.15%), 25 cols

The two full-surface numbers differ because of ROW ORDER, and the distinction
matters more than the port:

**The algorithm is sensitive to the order of its input records, and that
sensitivity pre-exists this port.** Several reads are ``SELECT ... `` with no
``ORDER BY``, so neither engine promises an order. The algorithm walks those
records to build its category lists, and the derived chain then accumulates
per-floor float sums in that walk order. Float addition is not associative, so a
different order gives a floor sum different in the ~1e-12 range — and
``greedy_topup`` SORTS on those values while ``wb_roff_step``/MROUND are step
functions, so a 1e-12 input difference becomes a WHOLE FIXTURE of output.

PROVED, not inferred. The original engine was run against DEMANFORCASTING twice
with the same data and only ``pm_universe_records`` reversed:

    original vs ITSELF, order reversed :  3,833 differing cells, 25 columns
                                          (FINAL DISP QTY by up to 144 units,
                                           ALGO-4 FIX P3 by up to 19 fixtures)
    this port vs original, order equal :      0 differing cells,  0 columns

Same 25 columns, larger effect, entirely within the original. So the port is
arithmetically exact, and what remains is a pre-existing non-determinism.

NO ``ORDER BY`` IS ADDED HERE, deliberately. Adding one would make this engine
deterministic — strictly better — but it would also permanently move those 25
columns away from the numbers management has signed off, which came out of
SQL Server's arbitrary order. That is a business decision about signed-off
figures, not a call a data-access port gets to make quietly. It is raised in the
P3 report as the recommended next change, with this measurement attached.

Plan reference: docs/AKASH_SIR_MODULE_Snowflake_Migration_Plan.xlsx sheets 07-08,
docs/AKASH_SIR_MODULE_BUILD_STATUS.md lessons 1, 6, 8, 10.
"""

from __future__ import annotations

import calendar
import glob
import json
import logging
import math
import os
import pickle
import re
import tempfile
import threading
import time
import multiprocessing
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from datetime import date, datetime
from typing import Optional

from fastapi import APIRouter
from fastapi.responses import FileResponse
from pydantic import BaseModel

from .. import sfdb
from ..sf_query_tag import current as _tag_current, bind as _tag_bind, reset as _tag_reset
from ..algorithms.space_plan import compute_space_plan
from ..utils.helpers import san_str, period_predicate, period_order_by, layout_month_of

# ── Everything pure is imported, never copied. See the module docstring. ──────
from .space_plan_compute import (  # noqa: F401  (re-exported for the parity harness)
    CURATED_COLS,
    SP_COLS,
    SPM_COLS,
    SPR_COLS,
    SPRequest,
    _FY_MONTH_NAME,
    _SPR_METRICS,
    _bgt_month_window,
    _dedupe_plan,
    _in_list,
    _persave_column_plan,
    _ref_cond,
    _ref_cond_named,
    _ref_fys,
    _run_key,
    _sql_ident,
    _strcap_state,
    _write_fixture_core_xlsx,
    _write_fixture_core_csv,
    _zero_fill,
    _autofix_fin,
    _json_default,
    _ref_flr_gp_psf_ach,
    attach_derived_columns,
    fixture_core_columns,
)

logger = logging.getLogger(__name__)
router = APIRouter()


# ═══════════════════════════════════════════════════════════════════════════
# 1. TABLE MAP  —  every name verified against V2RETAIL.INFORMATION_SCHEMA
# ---------------------------------------------------------------------------
# Mirrors the `T` map in planning-service/src/routes/akash/spacePlan.js and
# extends it: the compute reads six tables no Node read path touches
# (DIM_PRODUCT, NAT_MODEL, ST_MODEL_STATUS, ST_FLR_SUBDIVISION, GM_MIN_MAX and
# the Dimapur master), so those names could not be copied from there.
# ═══════════════════════════════════════════════════════════════════════════
S, G, O = sfdb.SILVER, sfdb.GOLD, sfdb.OPS

T = {
    # AKS_SILVER — inputs
    'MTH_REF':        f'{S}.SLV_FCT_MTH_REF',                 # AUTO_DISP_PLAN_MONTH_WISE_REF_DATA
    # The ALTERNATIVE LYSP source, selectable per run via LYSP_SOURCE='DAY18M'
    # (db-script 382). Day grain, no LYSP_* columns, rolling eighteen months.
    'DAY18M':         f'{S}.SLV_ST_MJ_VERTICLE_DAY_18M',
    'PRODUCT':        f'{S}.SLV_DIM_PRODUCT',                 # PRODUCT_MASTER
    # Planning universe, not the raw table -- see db-script 337.
    'STORE':          f'{S}.VW_DIM_STORE_PLANNING',           # ST_MASTER
    'STORE_FLOOR':    f'{S}.SLV_SP_STORE_FLOOR',
    'MIN_MAX':        f'{S}.SLV_SP_MIN_MAX',
    'NAT_MODEL':      f'{S}.SLV_SP_NAT_MODEL',
    'ST_MODEL_STAT':  f'{S}.SLV_SP_ST_MODEL_STATUS',          # SPACE_STORE_MODEL_STATUS
    'MODEL_CONS':     f'{S}.SLV_SP_MODEL_CONS',
    'STORE_CAT':      f'{S}.SLV_SP_STORE_CAT',
    'HIGH_ROI':       f'{S}.SLV_HIGH_ROI_CAT',                # MASTER_HIGH_ROI_CAT
    # NOT SLV_SP_GM_MIN_MAX_MONTH — that table does not exist. See the docstring.
    'GM_MIN_MAX':     f'{S}.SLV_SP_GM_MIN_MAX',               # SPACE_PLAN_GM_MIN_MAX_MONTH
    'ST_FLR_SUBDIV':  f'{S}.SLV_ST_FLR_SUBDIVISION',
    'SALE_BGT':       f'{S}.SLV_SALE_BGT',                    # SALE_BGT_DATA
    'REF_PERIOD':     f'{S}.SLV_MONTH_PLAN_REF_PERIOD',       # owned by P2; absence tolerated
    # The ALTERNATIVE budget source, selectable per run via BGT_SOURCE='MONTH_PLAN'
    # (db-script 349). Owned by the Month Plan module, read read-only here. It is in
    # AKS_GOLD because it is another engine's OUTPUT, which is also why it needs the
    # fiscal remap and the /1e3 in section 18 and cannot be swapped in as-is.
    # Since db-scripts/413: the approved month plan's own table, not the view.
    # The Month Plan sale source (BGT_SOURCE='MONTH_PLAN'). The view reads the APPROVED
    # month plan (db-scripts/413) and adds SESSION_STATUS / SAVED_AT from the save log.
    'MONTH_PLAN_LIVE': f'{G}.VW_MONTH_PLAN_LIVE',
    # AKS_GOLD — engine output
    'RESULT':         f'{G}.GLD_SP_RESULT',
    'RESULT_REF':     f'{G}.GLD_SP_RESULT_REF',
    'MONTH_RESULT':   f'{G}.GLD_SP_MONTH_RESULT',
    # AKS_OPS — operational
    'SAVE_LOG':       f'{O}.SP_SAVE_LOG',
    'SAVE_JOB':       f'{O}.SP_SAVE_JOB',
    'PERSAVE':        f'{O}.SP_PERSAVE_TABLE',
    'SEQ_SAVE':       f'{O}.SEQ_SP_SAVE_ID',
    'SEQ_JOB':        f'{O}.SEQ_SP_SAVE_JOB_ID',
}

# The Dimapur model master is Space Plan's own: SLV_SP_DIMAPUR_MODEL, uploaded wide
# from SP Masters > Dimapur Model and stored long (db-scripts/417). It replaced
# BRONZE.ST_MAJ_CAT_MONTH_WISE_DIMAPUR_MODEL_MASTER, another team's table that had
# no 2027-28. Same columns (MAJ_CAT, SSN, FY, FY_MONTH, DIMAPUR_MODEL), so the query
# below is unchanged. The MSSQL original still reads the BRONZE table.
DIMAPUR_TABLE = os.getenv('AKS_SP_DIMAPUR_TABLE') or f'{S}.SLV_SP_DIMAPUR_MODEL'

# Identical to the original's guard AND to SP_TABLE_RE in spacePlan.js. A name
# that fails this is never interpolated into DDL.
SP_TABLE_RE = re.compile(r'^SPACE_PLAN_[0-9A-Za-z_]+$')


# ═══════════════════════════════════════════════════════════════════════════
# 2. IDENTIFIER QUOTING  —  a faithful mirror of snowflake.js q() / needsQuoting()
# ---------------------------------------------------------------------------
# Reference columns take a user-supplied DISPLAY HEADER as their physical name
# ("FEB-TO-MAY(ACT) GP PSF"), which cannot be written bare. Quoting it makes it
# case-sensitive FOREVER, so the rule has to be the same one the Node adapter
# uses or one side's queries stop resolving the other side's columns: leave it
# bare (upper-cased) unless that is impossible.
# ═══════════════════════════════════════════════════════════════════════════
_RESERVED = frozenset("""
ALL ALTER AND ANY AS ASC BETWEEN BY CASE CAST CHECK COLUMN CONNECT CONSTRAINT
CREATE CROSS CURRENT CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP CURRENT_USER
DELETE DESC DISTINCT DROP ELSE END EXISTS FALSE FOLLOWING FOR FROM FULL GRANT
GROUP HAVING ILIKE IN INCREMENT INNER INSERT INTERSECT INTO IS JOIN LATERAL LEFT
LIKE LOCALTIME LOCALTIMESTAMP MINUS NATURAL NOT NULL OF ON OR ORDER QUALIFY
REGEXP REVOKE RIGHT RLIKE ROW ROWS SAMPLE SELECT SET SOME START TABLE
TABLESAMPLE THEN TO TRIGGER TRUE TRY_CAST UNION UNIQUE UPDATE USING VALUES WHEN
WHENEVER WHERE WINDOW WITH
""".split())

_BARE_RE = re.compile(r'^[A-Za-z_][A-Za-z0-9_$]*$')


def q(name) -> str:
    """Quote an identifier only when it CANNOT be used bare. Mirrors sf.q()."""
    n = str(name)
    if _BARE_RE.match(n) and n.upper() not in _RESERVED:
        return n.upper()
    return '"' + n.replace('"', '""') + '"'


def needs_quoting(name) -> bool:
    return q(name) != str(name).upper()


# ═══════════════════════════════════════════════════════════════════════════
# 3. REQUEST
# ═══════════════════════════════════════════════════════════════════════════
class AksSPRequest(SPRequest):
    """SPRequest plus one Snowflake-only flag.

    ``save_shared`` additionally writes the 183-column SP_COLS projection into
    AKS_GOLD.GLD_SP_RESULT. It defaults to FALSE so the default path is
    behaviourally identical to the original, which writes ONLY the per-save
    table. It exists because the OLD_FIX read ("the previous plan") reads that
    shared table: on a Snowflake-only deployment where Node's /space-plan-save is
    not the writer, nothing would ever populate it and OLD_FIX would be
    permanently 0 with no error anywhere.

    ``bgt_source`` is NOT declared here. It lives on SPRequest, because BOTH engines
    now honour it: this one reads AKS_GOLD.VW_MONTH_PLAN_LIVE and the MSSQL engine
    resolves the same newest-saved-session-per-FY out of dbo.MONTH_PLAN_RESULT +
    dbo.MONTH_PLAN_SAVE_LOG itself. An earlier revision of this class carried its own
    copy on the belief that the month plan was Snowflake-only; it is not, and a
    duplicate field would let the two engines disagree about the default.
    """
    save_shared: Optional[bool] = False
    # Fixture Core's batch queue ("Run selected") sends one id for the whole queue, so
    # SP Saved Plans can show its months as one session (SP_SAVE_LOG.BATCH_ID, db-script 419).
    batch_id: Optional[str] = None


# ═══════════════════════════════════════════════════════════════════════════
# 4. READ HELPERS
# ═══════════════════════════════════════════════════════════════════════════
def _rows(sql: str, conn=None, params: dict | None = None) -> list[dict]:
    """Run a read and return plain dicts with UPPERCASE keys.

    ``sfdb.Row`` is case-insensitive on lookup, which is what makes carried-over
    ``row['Maj_Cat']`` code safe. But the algorithm MUTATES its record dicts and
    ``compute_space_plan`` writes new keys onto them, so they must be real dicts.
    Snowflake already returns the UPPERCASE spelling every read below asks for,
    so nothing is lost by materialising them.
    """
    return [r.as_dict() for r in sfdb.query(sql, params, conn=conn)]


def _b2i(col: str, alias: str | None = None) -> str:
    """BOOLEAN -> 0/1, matching what pyodbc returns for the source's BIT.

    ``ISNULL(NAT_MODEL, 0)`` is what the original writes. On Snowflake that is a
    compile error (BOOLEAN vs NUMBER), and even where it compiles a Python
    ``True`` leaking into a numeric plan column serialises as ``true``.
    """
    return f"IFF(IFNULL({col}, FALSE), 1, 0) AS {alias or col.split('.')[-1]}"


# ── AVG scale, pinned to SQL Server's ───────────────────────────────────────
# MEASURED on this account: SQL Server returns AVG over a decimal(18,4) column
# at SCALE 6 (its division result scale is max(6, s1 + p2 + 1)); Snowflake
# returns the same average at SCALE 10. Sample values from the two engines:
#     MSSQL  Decimal('139.057755')      exponent -6
#     SF     Decimal('144.0909439264')  exponent -10
# So on any group whose true mean needs more than six decimal places the two
# hand Python floats that differ in the last ULP, and the derived chain is
# ULP-sensitive (see the ROW ORDER note in the module docstring).
#
# HONESTY NOTE, because this cast was added on a hypothesis that the data then
# did NOT confirm: on the parity dataset every one of the 4,062 reference groups
# averaged to a value exact at both scales, so this cast changed NOTHING there
# and was not the cause of the derived-column differences that prompted it. The
# scale difference is nevertheless real and WILL bite on a group whose mean
# recurs, so the cast stays — as a measured precaution, not as a proven fix.
#
# Only DECIMAL sources are cast. SALE_BGT's SALE_Q/SALE_V are FLOAT on both
# engines, so AVG there is already IEEE-754 on both and a cast would introduce
# exactly the kind of difference this is meant to prevent.
_AVG_SCALE = 6


def _avg6(expr: str, alias: str) -> str:
    """``AVG(expr)`` rounded to SQL Server's decimal-division scale."""
    return f"CAST(AVG({expr}) AS NUMBER(38,{_AVG_SCALE})) AS {alias}"


# ═══════════════════════════════════════════════════════════════════════════
# 5. WRITE PATH  —  replaces _bcp_insert and _bulk_insert entirely
# ═══════════════════════════════════════════════════════════════════════════
def _cell(v):
    """One value, CSV-ready. Byte-for-byte the rules _bcp_insert.fmt applied.

    Kept identical on purpose: dates as YYYY-MM-DD, bools as 1/0, NaN/Inf as
    NULL. A float that reached the CSV as 'nan' would land as a string in a FLOAT
    column and abort the COPY — which is better than SQL Server's behaviour
    (a TCP reset) but still a failed save.
    """
    if v is None:
        return None
    if isinstance(v, bool):
        return 1 if v else 0
    if isinstance(v, float):
        return None if (math.isnan(v) or math.isinf(v)) else v
    if isinstance(v, (datetime, date)):
        return v.strftime('%Y-%m-%d')
    return v


def _write(table_fq: str, columns: list[str], rows: list[dict], src_keys: list[str],
           *, conn=None, progress_cb=None) -> int:
    """Load ``rows`` into ``table_fq``. The ONLY write path in this module.

    ``columns`` are physical names in TABLE ORDER and are quoted here; ``src_keys``
    are the row keys that feed them, positionally. An explicit column list is
    always emitted — column-order drift is the failure mode that produces
    plausible wrong numbers rather than an error.
    """
    if not rows:
        return 0
    t0 = time.time()
    quoted = [q(c) for c in columns]
    gen = (tuple(_cell(r.get(k)) for k in src_keys) for r in rows)
    res = sfdb.write_rows(table_fq, quoted, gen, conn=conn)
    n = int(res['rows_loaded'])
    logger.info('[aks-sp/save] COPY INTO %s | %d rows x %d cols in %.1fs',
                table_fq, n, len(columns), time.time() - t0)
    if progress_cb:
        try:
            progress_cb(n)
        except Exception:
            pass
    return n


# ── Per-save table lifecycle — the createPerSaveTable contract, in Python ────
_PERSAVE_NUM = {'NUMBER', 'DECIMAL', 'NUMERIC', 'FLOAT', 'DOUBLE',
                'DOUBLE PRECISION', 'REAL'}
_PERSAVE_TXT = {'TEXT', 'VARCHAR', 'CHAR', 'CHARACTER', 'STRING'}


def _result_col_types(conn=None) -> dict:
    """GLD_SP_RESULT column -> Snowflake type, for cloning curated columns.

    The MSSQL original reads INFORMATION_SCHEMA.COLUMNS for SPACE_PLAN_RESULT and
    maps decimal/money/float -> FLOAT, char family -> same type and length, and
    everything else through unchanged. Same three rules here.
    """
    out = {}
    for c in sfdb.query(
        f"SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH "
        f"FROM {sfdb.DATABASE}.INFORMATION_SCHEMA.COLUMNS "
        "WHERE TABLE_SCHEMA = @s AND TABLE_NAME = @t", {'s': 'AKS_GOLD', 't': 'GLD_SP_RESULT'},
        conn=conn,
    ):
        d = str(c['DATA_TYPE'] or '').upper()
        if d in _PERSAVE_NUM:
            t = 'FLOAT'
        elif d in _PERSAVE_TXT:
            n = c['CHARACTER_MAXIMUM_LENGTH']
            t = 'VARCHAR' if not n else f'VARCHAR({int(n)})'
        else:
            t = d                      # DATE / TIMESTAMP_NTZ / BOOLEAN kept as-is
        out[str(c['COLUMN_NAME']).upper()] = t
    return out


def _build_persave_col_defs(plan, conn=None):
    """(col_defs, kept) for a per-save table.

    ``plan`` comes from the imported ``_persave_column_plan`` — Fixture Core
    order, which IS display order because SP Saved Plans is a ``SELECT *``. Do
    not sort it.

    Derived columns are typed from the layout's ``num`` flag and deliberately NOT
    looked up in GLD_SP_RESULT even when a same-named column exists there. The
    trap the original documents is DIMAPUR_MODEL: the result table carries a
    legacy boolean of that name, so cloning it truncated the real Dimapur model
    VALUE to 0/1 and the saved grid rendered true/false instead of a number.
    """
    meta = _result_col_types(conn=conn)
    col_defs, kept = [], []
    for name, src, kind in plan:
        if kind == 'curated':
            t = meta.get(str(name).upper())
            if not t:
                logger.warning("[aks-sp/save] curated column %r missing from GLD_SP_RESULT — "
                               "skipped (run the matching db-script migration to persist it)", name)
                continue
        else:
            t = 'FLOAT' if kind == 'num' else 'VARCHAR(200)'
        col_defs.append((name, t))
        kept.append((name, src))
    return col_defs, kept


def _create_per_save_table(table_name: str, col_defs, meta: dict, conn=None) -> dict:
    """The exported createPerSaveTable contract, statement for statement.

    Order is the design, not a preference: DDL auto-commits, so nothing can span
    "create the table" and "load 150,000 rows". Registering BEFORE the DDL is the
    only thing that can see a table whose load died — no sweep driven off
    SP_SAVE_LOG can, because that row does not exist yet.
    """
    if not SP_TABLE_RE.match(str(table_name).upper()):
        raise ValueError(f'Refusing to create "{table_name}": '
                         'it does not match the per-save name pattern.')
    if not col_defs:
        raise ValueError('_create_per_save_table: col_defs is required')

    # 1. register FIRST. If the DDL then fails, this row is the only evidence.
    sfdb.execute(
        f"INSERT INTO {T['PERSAVE']} "
        "(TABLE_NAME, SAVE_ID, STATE, COL_COUNT, NAT_MODEL_PERIOD, PLAN_MONTH, "
        " CREATED_BY, CREATED_AT, UPDATED_AT) "
        "SELECT @t, @sid, 'CREATING', @n, @period, @month, @by, "
        "       CURRENT_TIMESTAMP()::TIMESTAMP_NTZ, CURRENT_TIMESTAMP()::TIMESTAMP_NTZ",
        {'t': table_name, 'sid': meta.get('save_id'), 'n': len(col_defs),
         'period': meta.get('period'), 'month': meta.get('plan_month'),
         'by': meta.get('by')},
        conn=conn,
    )

    def _set_state(state, extra='', binds=None):
        sfdb.execute(
            f"UPDATE {T['PERSAVE']} SET STATE = @s, "
            "UPDATED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ" + extra +
            " WHERE TABLE_NAME = @t AND STATE <> 'DROPPED'",
            {'t': table_name, 's': state, **(binds or {})}, conn=conn)

    fq = f"{G}.{q(table_name)}"
    try:
        # 2. DDL, idempotent. IF NOT EXISTS rather than the original's
        #    DROP-then-CREATE: a retry must not destroy rows the first attempt
        #    already landed.
        body = ', '.join(f'{q(n)} {t}' for n, t in col_defs)
        sfdb.execute(f"CREATE TABLE IF NOT EXISTS {fq} ({body})", conn=conn)
        _set_state('CREATED')
    except Exception as exc:
        try:
            _set_state('FAILED', ', ERROR_MSG = @e', {'e': str(exc)[:2000]})
        except Exception:
            pass
        raise

    return {
        'table': fq,
        'bare': table_name,
        'columns': [n for n, _t in col_defs],
        'mark_loaded': lambda n: _set_state(
            'LOADED', ', ROW_COUNT = @rc, SAVE_ID = NVL(@sid, SAVE_ID)',
            {'rc': n, 'sid': meta.get('save_id')}),
        'mark_failed': lambda m: _set_state('FAILED', ', ERROR_MSG = @e', {'e': str(m)[:2000]}),
    }


# ── Month-wise + reference child tables ─────────────────────────────────────
def _save_month_wise(rows, plan_dt, fy, plan_months, saved_at, saved_by, save_id=None, conn=None):
    """Unpivot each category result across the plan months. Same shape as the
    original: one row per (result row x plan month), appended (never a delete of
    a prior PLAN_DT — SAVE_ID is the version)."""
    if not rows or not plan_months:
        return 0
    try:
        y1 = int(str(fy).split('-')[0])
    except Exception:
        y1 = None

    def month_year(m):
        nm = _FY_MONTH_NAME.get(m, str(m))
        return nm if y1 is None else f"{nm}-{y1 if m <= 9 else y1 + 1}"

    out = []
    for r in rows:
        mon = r.get('_MONTHLY') or {}
        ident = [r.get(k) for k in ('ST_CD', 'ST_NM', 'FL', 'STAT', 'STATE',
                                    'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN')]
        plan = [r.get('FINAL_FIX_ROFF'), r.get('FINAL_DISP_QTY'),
                r.get('MIN_FIX'), r.get('MAX_FIX'), r.get('NAT_MODEL_VAL')]
        for m in plan_months:
            mv = mon.get(m) or {}
            out.append(dict(zip(SPM_COLS, [
                plan_dt, fy, m, _FY_MONTH_NAME.get(m, str(m)), month_year(m),
                *ident, *plan, mv.get('MQ', 0), mv.get('MV', 0), save_id, saved_by, saved_at,
            ])))
    if not out:
        return 0
    return _write(T['MONTH_RESULT'], SPM_COLS, out, SPM_COLS, conn=conn)


def _save_refs(rows, compare_meta, plan_dt, saved_at, saved_by, save_id=None, conn=None):
    """FALLBACK ONLY. References normally live as columns in the per-save table;
    this child table is written only when those columns could not be created.

    Intersected with the table's LIVE column list because GLD_SP_RESULT_REF has
    no AUTOFIX_FIN column (see the module docstring). Writing 15 of 16 metrics is
    the honest degradation; the alternative is a COPY that aborts on a fallback
    path taken precisely when something has already gone wrong.
    """
    if not rows or not compare_meta:
        return 0
    have = {str(c['COLUMN_NAME']).upper() for c in sfdb.columns_of('AKS_GOLD', 'GLD_SP_RESULT_REF')}
    cols = [c for c in SPR_COLS if c.upper() in have]
    missing = [c for c in SPR_COLS if c.upper() not in have]
    if missing:
        logger.warning('[aks-sp/save] GLD_SP_RESULT_REF is missing %s — those metrics are '
                       'not persisted on the fallback child-table path', ', '.join(missing))

    out = []
    for r in rows:
        base = {'PLAN_DT': plan_dt, 'ST_CD': r.get('ST_CD'), 'FL': r.get('FL'),
                'DIV': r.get('DIV'), 'SUB_DIV': r.get('SUB_DIV'),
                'MAJ_CAT': r.get('MAJ_CAT'), 'SSN': r.get('SSN'),
                'SAVE_ID': save_id, 'SAVED_BY': saved_by, 'SAVED_AT': saved_at}
        for c in compare_meta:
            key = c.get('key')
            row = dict(base, REF_NAME=c.get('name'), REF_SOURCE=c.get('source'))
            for m in _SPR_METRICS:
                row[m] = r.get(f'{key}_{m}')
            out.append(row)
    if not out:
        return 0
    return _write(T['RESULT_REF'], cols, out, cols, conn=conn)


# ── Save job / save log registry ─────────────────────────────────────────────
_job_ctx = threading.local()


def _create_save_job(saved_by, period, plan_month=None):
    """There is no OUTPUT INSERTED in Snowflake, so the id is drawn from the
    sequence FIRST and inserted explicitly — the same value, one extra round
    trip, and it is known before any row is written.

    PLAN_MONTH is what ties the job back to its row in Fixture Core.
    NAT_MODEL_PERIOD cannot: several plan months share one model period (SEP-26 and
    OCT-26 both run JUL-SEP), so it identifies a model, not a month. Without it the
    page could only know what was running from its own sessionStorage, which is per
    tab and per origin — a refresh showed "-" for a month still computing."""
    try:
        with sfdb.session() as c:
            jid = int(sfdb.scalar(f"SELECT {T['SEQ_JOB']}.NEXTVAL AS ID", conn=c))
            sfdb.execute(
                f"INSERT INTO {T['SAVE_JOB']} "
                "(ID, STATUS, PHASE, TOTAL_ROWS, SAVED_ROWS, NAT_MODEL_PERIOD, PLAN_MONTH, "
                " SAVED_BY, CREATED_AT, UPDATED_AT) "
                "SELECT @id, 'running', 'computing', 0, 0, @p, @pm, @by, "
                "       CURRENT_TIMESTAMP()::TIMESTAMP_NTZ, CURRENT_TIMESTAMP()::TIMESTAMP_NTZ",
                {'id': jid, 'p': period, 'pm': plan_month, 'by': saved_by}, conn=c)
            return jid
    except Exception as exc:
        logger.warning('[aks-sp/job] create job failed: %s', exc)
        return None


def _update_save_job(job_id, **fields):
    if not job_id or not fields:
        return
    try:
        set_sql = ', '.join(f'{k} = @{k.lower()}' for k in fields)
        sfdb.execute(
            f"UPDATE {T['SAVE_JOB']} SET {set_sql}, "
            "UPDATED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ WHERE ID = @job_id",
            {**{k.lower(): v for k, v in fields.items()}, 'job_id': int(job_id)})
    except Exception as exc:
        logger.warning('[aks-sp/job] update job %s failed: %s', job_id, exc)


# ═══════════════════════════════════════════════════════════════════════════
# 6. EXPORT CACHE + LAST-RUN SNAPSHOT  —  isolated from the MSSQL stack
# ---------------------------------------------------------------------------
# Both live on disk keyed by run params / username. The original's directories
# and its in-process cache dict are deliberately NOT reused: sharing them would
# let an AKS run serve its .xlsx to the MSSQL page and overwrite that page's
# restored grid, which is exactly the "SQL Server numbers under an AKASH heading"
# failure in reverse, and undetectable from either UI. Separate paths, same
# writer (_write_fixture_core_xlsx is imported, so the files cannot drift).
# ═══════════════════════════════════════════════════════════════════════════
_EXPORT_DIR = os.path.join(tempfile.gettempdir(), 'aks_sp_fixture_core_export')
_LAST_RUN_DIR = os.path.join(tempfile.gettempdir(), 'aks_sp_fixture_core_last')
_SNAP_DIR = os.path.join(tempfile.gettempdir(), 'aks_sp_fixture_core_snap')
_EXPORT_KEEP = 3
_EXPORT_TTL = 6 * 3600

# ON DISK, NOT IN A DICT. The compute runs in a process pool (section 10), so the
# preview that fills this cache and the Export click that reads it are usually in
# DIFFERENT processes. An in-process dict would miss every time and silently turn
# each Export into a full recompute. The directory is the index: a finished file is
# named  <key>.r<rows>c<cols>.<pid>.<ts>.<ext>  and is renamed into that name only
# once complete, so a reader in another process never picks up a half-written file.


def _cache_prune(dir_, suffix, keep):
    """Keep the newest ``keep`` finished files in ``dir_``; drop the rest, anything past
    the TTL, and abandoned temp files. Best-effort: a file another process is still
    streaming is locked on Windows, and simply survives until the next prune."""
    try:
        now = time.time()
        done, stale = [], []
        for name in os.listdir(dir_):
            p = os.path.join(dir_, name)
            try:
                mt = os.path.getmtime(p)
            except OSError:
                continue
            if '.tmp.' in name:
                if now - mt > _EXPORT_TTL:
                    stale.append(p)
            elif name.endswith(suffix):
                if now - mt > _EXPORT_TTL:
                    stale.append(p)
                else:
                    done.append((mt, p))
        done.sort(reverse=True)
        stale += [p for _mt, p in done[keep:]]
        for p in stale:
            try:
                os.remove(p)
            except Exception:
                pass
    except Exception:
        pass


def _cache_newest(dir_, pattern):
    """Newest finished file matching ``pattern`` within the TTL, or None."""
    now = time.time()
    best = None
    for p in glob.glob(os.path.join(dir_, pattern)):
        if '.tmp.' in os.path.basename(p):
            continue
        try:
            mt = os.path.getmtime(p)
        except OSError:
            continue
        if now - mt <= _EXPORT_TTL and (best is None or mt > best[0]):
            best = (mt, p)
    return best[1] if best else None


def _export_cache_put(key, result_rows, derived_layout, compare_meta, plan_dt,
                      writer=None, ext='xlsx'):
    """Build + register this run's export file. Format-aware since 2026-08-20: CSV is the
    same columns and values with no formatting, and the formatting is the whole cost —
    measured at 202,050 x 167, the workbook takes ~6 min against ~0.7 min for the CSV.
    Both writers are IMPORTED from space_plan_compute, and both consume the one
    _fixture_core_row_values generator, so the two databases and the two formats cannot
    disagree about what an export contains."""
    try:
        t0 = time.time()
        os.makedirs(_EXPORT_DIR, exist_ok=True)
        # A UNIQUE filename per write, not f'{key}.{ext}'. The key is a hash of the run
        # parameters, so re-running the same setup reused one path — and on Windows a
        # previous download still open in Excel holds a lock on it, so the write died with
        # "Permission denied" AFTER building the whole workbook. Learned on the MSSQL side
        # (a stale '~$<key>.xlsx' lock file proved it) and fixed here before it could
        # happen twice.
        stamp = f'{os.getpid()}.{int(time.time())}'
        tmp = os.path.join(_EXPORT_DIR, f'{key}.{stamp}.tmp.{ext}')
        rows, cols = (writer or _write_fixture_core_xlsx)(tmp, result_rows, derived_layout,
                                                         compare_meta, plan_dt)
        path = os.path.join(_EXPORT_DIR, f'{key}.r{rows}c{cols}.{stamp}.{ext}')
        os.replace(tmp, path)
        logger.info('[aks-sp/export-cache] wrote %s rows x %s cols in %.1fs -> %s',
                    f'{rows:,}', cols, time.time() - t0, path)
        _cache_prune(_EXPORT_DIR, f'.{ext}', _EXPORT_KEEP)
    except Exception as exc:
        logger.warning('[aks-sp/export-cache] write failed (non-fatal): %s', exc)


def _export_cache_get(key):
    ext = 'csv' if key.endswith('.csv') else 'xlsx'
    path = _cache_newest(_EXPORT_DIR, f'{glob.escape(key)}.r*.{ext}')
    if not path:
        return None
    m = re.search(r'\.r(\d+)c(\d+)\.', os.path.basename(path))
    return {'path': path, 'rows': int(m.group(1)) if m else 0,
            'cols': int(m.group(2)) if m else 0}


# ── Row snapshot: what an Export is built from ───────────────────────────────
# A preview used to build the full banded .xlsx inline, before answering — ~6 min at
# 200k rows, paid on EVERY run, by users who mostly never export, and holding the
# engine while it did. It now pickles the finished rows instead (seconds), and the
# Export click turns that snapshot into the file. Same rows, same writer, so the file
# is identical to what the preview would have built; it is just built on demand.
def _snapshot_put(key, result_rows, derived_layout, compare_meta, plan_dt):
    try:
        t0 = time.time()
        os.makedirs(_SNAP_DIR, exist_ok=True)
        stamp = f'{os.getpid()}.{int(time.time())}'
        tmp = os.path.join(_SNAP_DIR, f'{key}.{stamp}.tmp.pkl')
        with open(tmp, 'wb') as fh:
            pickle.dump({'rows': result_rows, 'layout': derived_layout,
                         'compare_meta': compare_meta, 'plan_dt': plan_dt},
                        fh, protocol=pickle.HIGHEST_PROTOCOL)
        path = os.path.join(_SNAP_DIR, f'{key}.{stamp}.pkl')
        os.replace(tmp, path)
        logger.info('[aks-sp/snapshot] %s rows in %.1fs (%.1f MB) -> %s',
                    f'{len(result_rows):,}', time.time() - t0,
                    os.path.getsize(path) / 1048576, path)
        _cache_prune(_SNAP_DIR, '.pkl', _EXPORT_KEEP)
    except Exception as exc:
        logger.warning('[aks-sp/snapshot] write failed (non-fatal): %s', exc)


def _snapshot_get(key):
    path = _cache_newest(_SNAP_DIR, f'{glob.escape(key)}.*.pkl')
    if not path:
        return None
    try:
        with open(path, 'rb') as fh:
            return pickle.load(fh)
    except Exception as exc:
        logger.warning('[aks-sp/snapshot] read %s failed: %s', path, exc)
        return None


def _aks_run_key(req, strcap_state=None):
    """``_run_key`` plus the request fields it predates. The shared key ignores the
    floor mode and the budget / LYSP sources, so a WITH-floor preview could satisfy a
    WITHOUT-floor export. Harmless while every export recomputed first; not now that
    an export can be served from a snapshot with no compute behind it."""
    import hashlib
    extra = [req.with_floor is not False,
             getattr(req, 'bgt_source', None), getattr(req, 'lysp_source', None),
             getattr(req, 'lys_mode', None), getattr(req, 'lys_start_dt', None),
             getattr(req, 'lys_end_dt', None)]
    base = _run_key(req, strcap_state)
    return hashlib.sha1(json.dumps([base, extra], default=str).encode()).hexdigest()


def _last_run_path(user):
    safe = re.sub(r'[^0-9A-Za-z_.-]+', '_', str(user or 'system'))[:64] or 'system'
    return os.path.join(_LAST_RUN_DIR, f'{safe}.json')


def _last_run_put(user, payload):
    try:
        path = _last_run_path(user)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as fh:
            json.dump(payload, fh, default=_json_default)
        os.replace(tmp, path)   # atomic: a concurrent read never sees a half file
        logger.info('[aks-sp/last-run] saved %s rows for %r (%.1f MB)',
                    f"{len(payload.get('rows') or []):,}", user,
                    os.path.getsize(path) / 1048576)
    except Exception as exc:
        logger.warning('[aks-sp/last-run] save failed (non-fatal): %s', exc)


# ── Snowflake-only column text ────────────────────────────────────────────────
# attach_derived_columns is shared with the MSSQL engine, whose sources differ for
# these three columns. The Snowflake engine's own sources are written here and
# applied to every layout this module serves (the no-run docs AND each run's layout),
# so the hover text always names the table the number actually came from.
_AKS_COL_DOCS = {
    'GM_MIN': ('SLV_SP_NAT_MODEL.MIN_FIX — the same National Model row as Min Fix\n'
               "(MAJ_CAT x the store's DIM_KEY, for the selected period), used as stored.\n"
               'Blank when the category has no National Model row.\n'
               'Feeds REV MIN-FIX 2.'),
    'GM_MAX': ('SLV_SP_NAT_MODEL.MAX_FIX — the same National Model row as Max Fix\n'
               "(MAJ_CAT x the store's DIM_KEY, for the selected period), used as stored.\n"
               'Blank when the category has no National Model row.\n'
               'Feeds REV MAX-FIX 2 and, through Max Fix REV, REV MAX-FIX 2 GM INC.'),
    'DIMAPUR_MODEL': ('SLV_SP_DIMAPUR_MODEL (SP Masters > Dimapur Model upload):\n'
                      '  MAX(DIMAPUR_MODEL) grouped by MAJ_CAT, for the plan FY\n'
                      '  (from Plan Date) and the selected plan months.\n'
                      'No store dimension — every store reads the same value per category;\n'
                      'only Dimapur Model ST = 1 stores use it (NAT NEW MODEL, GM rows).'),
}


def _aks_docs(layout):
    for lst in (layout or {}).get('after', {}).values():
        for c in lst:
            if c.get('k') in _AKS_COL_DOCS:
                c['d'] = _AKS_COL_DOCS[c['k']]
    return layout


@router.get('/space-plan/fixture-core/column-docs')
def aks_space_plan_column_docs():
    """Every Fixture Core column's HEADER and ALGORITHM, with no run behind it.

    WHY THIS EXISTS. The algorithm text a planner sees on hover lives beside the
    code that computes each value — `attach_derived_columns` returns it as part of
    its layout — which is the right home for it: the formula and the arithmetic
    cannot drift when they are the same object. But it also meant the text only
    existed as a BY-PRODUCT OF A RUN, and the saved-plan preview does not run
    anything. Opening a saved month therefore lost the formula on all eighty
    derived columns and fell back to a bare header, which reads as though those
    columns are undocumented rather than as though the page forgot to ask.

    COMPUTES NOTHING. attach_derived_columns is called with no rows, so every
    per-row loop inside it iterates zero times and only the layout is built. No
    database, no masters, no plan. It is a constant that happens to be expressed
    as code, and serving it this way is what keeps it in step with the code.

    NO REFERENCES EITHER. A reference block's columns are named per run — REF1_,
    REF2_ — and the page already resolves those by METRIC SUFFIX from its own
    table, so they need nothing from here. `ref_ach` is included because its
    suffix is the one piece of reference metadata the engine owns.
    """
    layout = _aks_docs(attach_derived_columns([], []))
    return {
        'ok': True,
        'derived_layout': layout,
        # Flat, so the caller does not have to walk the `after` map to find one column.
        'by_key': {c['k']: c
                   for lst in (layout.get('after') or {}).values()
                   for c in lst},
    }


@router.get('/space-plan/last-run')
def aks_space_plan_last_run(user: str = 'system'):
    """The payload of this user's most recent Fixture Core run, or ok=False.

    Streams the file through — no recompute, no database access. Same contract as
    the MSSQL route, which is what /space-plan-last-run in spacePlan.js is
    waiting on (it currently answers 501).
    """
    path = _last_run_path(user)
    if not os.path.exists(path):
        return {'ok': False, 'reason': 'no previous run'}
    try:
        return FileResponse(path, media_type='application/json')
    except Exception as exc:
        logger.warning('[aks-sp/last-run] read failed: %s', exc)
        return {'ok': False, 'reason': 'unreadable'}


# ═══════════════════════════════════════════════════════════════════════════
# 7. THE READS  —  one function, so the parity harness can call it without HTTP
# ═══════════════════════════════════════════════════════════════════════════
_FISCAL_ORDER = ['APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP',
                 'OCT', 'NOV', 'DEC', 'JAN', 'FEB', 'MAR']

def _bgt_month_pred(pairs):
    """Restrict the budget read to the (fiscal year, fiscal month) pairs that are
    actually READ back out of bgt_q_map, or None when there is nothing to narrow.

    WHY IT MATTERS. The read used to filter on FY_YEAR alone and pull every month
    of each year involved, while the map is only ever looked up on three plan
    months plus whatever months the STR CAP references name. MEASURED 2026-09-21
    on OCT-26_NEW: 3,788,208 rows and 43s of an ~80s load, for a map that gets
    read on three. The rows discarded are discarded in Python, after being
    serialised, shipped and parsed.

    IT CANNOT CHANGE A NUMBER, and that is the whole argument for doing it: the
    keys dropped here are keys no caller looks up. STAGE 17 and the MIN CAP gate
    read `(ST_CD, MAJ_CAT, fy, fiscal_month)` for months in this same set, so a
    row outside it could never have been found.

    BOTH SPELLINGS ARE MATCHED, because _fymonth_int accepts both: SLV_SALE_BGT
    stores a month NAME ('Jul'), the MONTH_PLAN adapter projects MONTH_NAME to
    match it, and a numeric FY_MONTH is read as ALREADY fiscal. Matching only one
    would silently drop the other source's rows and every gate would fail.
    """
    by_fy = {}
    for fy, mi in pairs:
        if fy is None or mi is None:
            continue
        by_fy.setdefault(str(fy), set()).add(int(mi))
    if not by_fy:
        return None
    name_of = {v: k for k, v in _BGT_MON_FY.items()}          # 1 -> 'APR'
    parts = []
    for fy, mis in sorted(by_fy.items()):
        names = sorted({name_of[m] for m in mis if m in name_of})
        if not names:
            # A fiscal month outside 1..12 cannot be spelled, and an empty IN ()
            # is a syntax error. Fall back to the whole year rather than to a
            # predicate that matches nothing.
            return None
        nlist = ', '.join(f"'{n}'" for n in names)
        dlist = ', '.join(str(m) for m in sorted(mis))
        parts.append(f"(FY_YEAR = '{san_str(fy)}' AND ("
                     f"UPPER(LEFT(TO_VARCHAR(FY_MONTH), 3)) IN ({nlist})"
                     f" OR TRY_TO_NUMBER(TO_VARCHAR(FY_MONTH)) IN ({dlist})))")
    return ' OR '.join(parts)


_BGT_MON_FY = {'APR': 1, 'MAY': 2, 'JUN': 3, 'JUL': 4, 'AUG': 5, 'SEP': 6,
               'OCT': 7, 'NOV': 8, 'DEC': 9, 'JAN': 10, 'FEB': 11, 'MAR': 12}

# ── THE BUDGET SOURCE, AS A DROP-IN FROM-CLAUSE ──────────────────────────────
BGT_SOURCES = ('SALE_BGT', 'MONTH_PLAN')

LYSP_SOURCES = ('MTH_REF', 'DAY18M')
LYS_MODES = ('MONTHS', 'DATES')


def _lysp_source(v):
    """Normalise a requested LYSP feed. Anything unrecognised -> MTH_REF.

    Falling back to the HISTORICAL source rather than the new one is deliberate:
    a typo must not silently re-point the numbers that set every store's fixture
    budget, and MTH_REF is what every run did before this existed.
    """
    s = str(v or 'MTH_REF').strip().upper() or 'MTH_REF'
    if s not in LYSP_SOURCES:
        logger.warning('[aks-sp/lysp] unknown lysp_source=%r - using MTH_REF', v)
        return 'MTH_REF'
    return s


def _lys_mode(v, src):
    """MONTHS unless DATES was asked for AND the source has a day grain.

    SLV_FCT_MTH_REF is one row per MONTH, so a date window against it cannot be
    honoured at all. Returning MONTHS rather than raising keeps a config that was
    switched back to MTH_REF with its dates still filled in runnable - it runs on
    its months, which are also still there.
    """
    m = str(v or 'MONTHS').strip().upper() or 'MONTHS'
    if m not in LYS_MODES:
        logger.warning('[aks-sp/lysp] unknown lys_mode=%r - using MONTHS', v)
        return 'MONTHS'
    if m == 'DATES' and src != 'DAY18M':
        logger.warning('[aks-sp/lysp] lys_mode=DATES needs lysp_source=DAY18M '
                       '(got %r) - using MONTHS', src)
        return 'MONTHS'
    return m


def _iso_date(v):
    """'YYYY-MM-DD' or None. Parsed rather than trusted: this value reaches a date
    comparison, and a half-typed one would widen the window without saying so."""
    try:
        return date.fromisoformat(str(v or '').strip()[:10]).isoformat()
    except ValueError:
        return None


def _fy_month_span(fy_clean, m):
    """(fy '2026-27', CALENDAR month number) -> inclusive first and last DT.

    CALENDAR, NOT FISCAL. SLV_FCT_MTH_REF.FY_MONTH is the calendar month number
    despite the name, and the saved configs carry that same numbering (see the
    warning in SpacePlanFixtureCore.jsx), so month 9 of 2026-27 is SEPTEMBER 2026
    and month 1 is JANUARY 2027. Folding it the fiscal way here would shift every
    window by three months and the sheet would still look plausible.

    The last day comes from monthrange, so February is 29 in a leap year rather
    than a 28/30/31 table that is wrong one year in four.
    """
    try:
        y0 = int(str(fy_clean).split('-')[0])
        m = int(m)
    except (TypeError, ValueError):
        return None
    if not 1 <= m <= 12:
        return None
    y = y0 if m >= 4 else y0 + 1
    return (f'{y:04d}-{m:02d}-01',
            f'{y:04d}-{m:02d}-{calendar.monthrange(y, m)[1]:02d}')


def _lys_spans(req, fy_clean, plan_months):
    """Every DT span the LYSP window covers, as inclusive (from, to) pairs.

    ONE SPAN IN DATES MODE, one per ticked month otherwise. Spans rather than a
    FY_YEAR derived in the query, because `DT BETWEEN` lets Snowflake skip the
    micro-partitions the month is not in and this table is thirty million rows.
    """
    src = _lysp_source(getattr(req, 'lysp_source', None))
    if _lys_mode(getattr(req, 'lys_mode', None), src) == 'DATES':
        a = _iso_date(getattr(req, 'lys_start_dt', None))
        b = _iso_date(getattr(req, 'lys_end_dt', None))
        if not a or not b:
            logger.warning('[aks-sp/lysp] DATES mode with an incomplete window '
                           '(%r..%r) - no LYSP rows will match', a, b)
            return []
        # Ordered on the way in, so a range typed end-first is the range meant
        # rather than an empty one.
        return [(a, b) if a <= b else (b, a)]
    return [sp for sp in (_fy_month_span(fy_clean, m) for m in (plan_months or [])) if sp]


def _ref_window(entries):
    """A comparison reference's DAY WINDOW, as (from, to, n_days), or None.

    A reference saved from LYSP Period carries one entry of {startDate, endDate}
    and no `months` at all. Everything else carries (fy, months). This is the one
    test that tells them apart, and it is why a period reference can be offered as
    a comparison at all: without it the block was dropped.

    BOTH ENDS COUNTED, so 1-Sep to 10-Oct is 40 days and not 39 — the same rule the
    page counts by, so the chip and the divisor below cannot disagree.
    """
    for e in entries or []:
        a = _iso_date((e or {}).get('startDate'))
        b = _iso_date((e or {}).get('endDate'))
        if a and b:
            if a > b:
                a, b = b, a
            n = (date.fromisoformat(b) - date.fromisoformat(a)).days + 1
            return a, b, n
    return None


def _lys_predicate(spans):
    """The OR of the spans, or a predicate that matches nothing.

    AN EMPTY SPAN LIST MUST NOT BECOME `WHERE TRUE`. That would average the whole
    rolling eighteen months under whatever the planner ticked, which is an answer,
    and an answer is worse than no rows at all.
    """
    if not spans:
        return '1 = 0'
    return ' OR '.join(f"(d.DT >= '{a}' AND d.DT <= '{b}')" for a, b in spans)




def _bgt_source(v):
    """Normalise a requested budget source. Anything unrecognised -> SALE_BGT.

    Falling back LOUDLY matters: an unknown source that produced an empty read
    would leave bgt_q_map empty, and an empty map fails every MIN CAP season and
    zeroes NEXT-4 across the estate — a plausible-looking answer, not an error.
    """
    s = str(v or 'SALE_BGT').strip().upper() or 'SALE_BGT'
    if s not in BGT_SOURCES:
        logger.warning('[aks-sp/bgt] unknown bgt_source=%r — using SALE_BGT', v)
        return 'SALE_BGT'
    return s


def _bgt_source_sql(src):
    """The table expression every budget read selects FROM, for the chosen source.

    THE WHOLE POINT: both alternatives expose the SAME six columns under
    SALE_BGT's OWN names and in SALE_BGT's OWN units —

        ST_CD, MAJ_CAT, FY_YEAR, FY_MONTH (month NAME), SALE_Q, SALE_V

    — so every consumer is untouched by the choice. bgt_q_map, the BGT reference
    comparison columns (which reach it through _ref_cond_named on r.FY_YEAR /
    r.FY_MONTH) and the BGT_SALE_Q/V preview all keep their existing SQL, their
    existing month handling via _BGT_MON_FY, and their existing `/30*1000` and
    `/30*100000` scaling. One adapter here instead of a source branch at every
    read is also why this cannot drift between them.

    The three things the adapter reconciles, none of them cosmetic:
      1. MONTH — the view's FY_MONTH is a CALENDAR number, so MONTH_NAME is
         projected instead and _fymonth_int folds it to fiscal exactly as it
         does for the budget. Passing the calendar number through would read
         Sep(9) as fiscal 9 = DECEMBER, silently.
      2. UNITS — SLV_SALE_BGT holds Q in THOUSANDS and V in LAKHS (the callers'
         own `*1000` / `*100000` are the proof). The view is raw, so /1e3 and
         /1e5 here land it in budget units.
      3. SESSION — VW_MONTH_PLAN_LIVE already resolves the newest SAVED session
         per FY, so no session filter is added on top of it.
    """
    if _bgt_source(src) == 'MONTH_PLAN':
        return f"""(
      SELECT ST_CD,
             MAJ_CAT,
             FY                        AS FY_YEAR,
             MONTH_NAME                AS FY_MONTH,
             WO_STR_FINAL_Q / 1000.0   AS SALE_Q,
             WO_STR_FINAL_V / 100000.0 AS SALE_V
      FROM {T['MONTH_PLAN_LIVE']}
    )"""
    return T['SALE_BGT']


def _fy_from_plan_dt(s):
    """Unchanged from the original. The Dimapur master is keyed by the PLAN
    fiscal year, not req.fy — req.fy is the LYSP/sales REFERENCE year, and
    querying with it returns nothing and silently zeroes every Dimapur model."""
    try:
        y, m = int(str(s)[:4]), int(str(s)[5:7])
    except Exception:
        return None
    y1 = y if m >= 4 else y - 1
    return f"{y1}-{str(y1 + 1)[2:]}"


def _months_from_period(p):
    """'JUL-SEP' -> [JUL,AUG,SEP]; 'OCT' -> [OCT]; 'FEB-JUN' wraps the FY end.
    A trailing year token ('JUL-SEP-26') is ignored. Unchanged."""
    toks = [t for t in re.split(r'[^A-Za-z]+', str(p or '').upper()) if t]
    toks = [t[:3] for t in toks if t[:3] in _FISCAL_ORDER]
    if not toks:
        return []
    if len(toks) == 1:
        return toks
    a, b = _FISCAL_ORDER.index(toks[0]), _FISCAL_ORDER.index(toks[-1])
    span = (b - a) % 12
    return [_FISCAL_ORDER[(a + i) % 12] for i in range(span + 1)]


def _aks_load_strcap(src, ref_id, conn):
    """One STR CAP reference -> (by_ssn, vat_by). Module-level so the Export path
    can resolve the run key BEFORE deciding whether to compute at all."""
    # 3M's per-month box IS the NEXT-4 A percentage (default 50); the 4M and
    # MIN CAP boxes are true no-op weights (default 100). Mirrors the MSSQL twin.
    dv = 50.0 if str(src).upper() == '3M' else 100.0
    by_ssn, vat_by = {}, {}
    raw = None
    try:
        if ref_id:
            raw = sfdb.scalar(
                f"SELECT TO_VARCHAR(ENTRIES_JSON) AS J FROM {T['REF_PERIOD']} "
                "WHERE ID = @id AND SOURCE = @src", {'id': int(ref_id), 'src': src},
                conn=conn)
        else:
            raw = sfdb.scalar(
                f"SELECT TO_VARCHAR(ENTRIES_JSON) AS J FROM {T['REF_PERIOD']} "
                "WHERE SOURCE = @src ORDER BY ID DESC LIMIT 1", {'src': src}, conn=conn)
    except Exception as exc:
        logger.warning('[aks-sp/strcap] load %s failed: %s', src, exc)
        raw = None
    if raw:
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, str):     # VARIANT held the JSON *string*
                parsed = json.loads(parsed)
            for e in (parsed or []):
                ssn = (e.get('ssn') or '').strip()
                fy = e.get('fy')
                if not ssn or not fy:
                    continue
                # The retired `mult` / `pct` season fields are NOT read — the
                # percentage lives on each month's own weight. See the MSSQL twin.
                vat = e.get('vat') or {}
                for m in (e.get('months') or []):
                    try:
                        mi = int(m)
                        by_ssn.setdefault(ssn, []).append((str(fy), mi))
                    except Exception:
                        continue
                    # Absent / unparseable / negative -> dv. 0 is MEANINGFUL
                    # here (the month contributes nothing), so the guard is
                    # >= 0, not > 0. Always stored: dv is no longer a
                    # universal 100, so an omitted entry is not reconstructable.
                    try:
                        pv = float(vat.get(str(mi), vat.get(mi, dv)))
                    except Exception:
                        pv = dv
                    if pv < 0:
                        pv = dv
                    vat_by[(ssn, str(fy), mi)] = pv
        except Exception as exc:
            logger.warning('[aks-sp/strcap] parse %s failed: %s', src, exc)
    return by_ssn, vat_by


def _aks_strcap_state_for(req, conn=None):
    """The _strcap_state a run of ``req`` would key on, from three small reads.

    None when it cannot be read: the caller must then treat the key as unknowable and
    compute, never guess one — a wrong hit hands the user someone else's numbers."""
    own = conn is None
    c = conn
    try:
        if own:
            c = sfdb.connect(warehouse=sfdb.COMPUTE_WH)
        by3, vat3 = _aks_load_strcap('3M', req.strcap_3m_id, c)
        by4, vat4 = _aks_load_strcap('4M', req.strcap_4m_id, c)
        by_mc, vat_mc = (_aks_load_strcap('MC', req.strcap_mc_id, c)
                         if req.strcap_mc_id else ({}, {}))
        return _strcap_state(by3, by4, vat3, vat4, by_mc, vat_mc)
    except Exception as exc:
        logger.warning('[aks-sp/strcap] state probe failed: %s', exc)
        return None
    finally:
        if own and c is not None:
            try:
                c.close()
            except Exception:
                pass


def load_inputs(req, plan_dt, fy_clean, plan_months, conn):
    """Every read the engine needs, as the exact record shapes
    ``compute_space_plan`` expects. Returns a kwargs dict.

    Split out of the route so a parity harness can drive the reads and the
    algorithm without an HTTP layer, and so the 21 translated queries sit in one
    reviewable place. Filter snippets keep the ORIGINAL's variable names.
    """
    st_filt = _in_list(req.st_cds, 'r.ST_CD')
    st_filt_sf = _in_list(req.st_cds, 'sf.ST_CD')
    st_filt_mc = _in_list(req.st_cds, 'ST_CD')
    state_filt = _in_list(req.states, 'sm.STATE')
    div_filt = _in_list(req.divs, 'pm.DIV')
    months_csv = ', '.join(str(m) for m in plan_months)

    out = {}

    # ── 1. LYSP data (reference months) ───────────────────────────────────
    # The selected months are a REFERENCE: one month -> that month's LYSP;
    # several -> the AVERAGE per store x category, not the sum.
    #
    # TWO FEEDS, ONE RECORD SHAPE. Both branches return exactly
    # (ST_CD, DIV, SUB_DIV, SSN, MAJ_CAT, SEG) plus the five LYSP_* aliases, so
    # compute_space_plan needs no knowledge of which one ran - STAGE 02 indexes the
    # same dict either way. Keeping the shape identical is also what lets a planner
    # run both and diff the two sheets.
    lysp_src = _lysp_source(getattr(req, 'lysp_source', None))
    lysp_mode = _lys_mode(getattr(req, 'lys_mode', None), lysp_src)

    if lysp_src == 'DAY18M':
        spans = _lys_spans(req, fy_clean, plan_months)
        # PER MONTH FIRST, THEN ACROSS MONTHS - and sale parts company with stock.
        # Sale, value and margin are FLOWS, so a month is the SUM of its days.
        # Closing stock is a LEVEL, and summing a level over thirty days answers
        # nothing: a store steadily holding 100 units would report 3,000. The month
        # AVERAGES it instead, which is what LYSP_AVG_STK_Q means on the other feed.
        #
        # IN DATES MODE THERE IS NO MONTH LAYER. The window IS the period, so the
        # flows are the TOTAL over the days picked - which is what a planner means
        # by "the 45 days to the 15th" - and the outer AVG collapses one row.
        #
        # THE TWO MODES ARE THEREFORE ON DIFFERENT SCALES, deliberately: a month
        # average against a window total. The run setup records which produced a
        # save, because the numbers alone cannot say.
        if lysp_mode == 'MONTHS':
            inner_sel = "d.ST_CD, d.MAJ_CAT, DATE_TRUNC('MONTH', d.DT) AS YM,"
            inner_key = "d.ST_CD, d.MAJ_CAT, DATE_TRUNC('MONTH', d.DT)"
        else:
            inner_sel = 'd.ST_CD, d.MAJ_CAT,'
            inner_key = 'd.ST_CD, d.MAJ_CAT'
        # IFNULL on every measure, matching the MTH_REF branch exactly. On the stock
        # side it is load-bearing: STK_Q/STK_V are NULL on 23.6% of the day table's
        # rows, and letting AVG skip those days would report the average of the days
        # a category HAD stock rather than its average stock across the window.
        out['lysp_records'] = _rows(f"""
        SELECT r.ST_CD, pm.DIV, pm.SUB_DIV, pm.SSN, pm.MAJ_CAT, pm.SEG,
               {_avg6('r.P_SALE_Q', 'LYSP_SALE_Q')},
               {_avg6('r.P_SALE_V', 'LYSP_SALE_V')},
               {_avg6('r.P_STK_Q',  'LYSP_STK_Q')},
               {_avg6('r.P_STK_V',  'LYSP_STK_V')},
               {_avg6('r.P_GM_V',   'LYSP_GM_V')}
        FROM (SELECT {inner_sel}
                     SUM(IFNULL(d.SALE_Q, 0)) AS P_SALE_Q,
                     SUM(IFNULL(d.SALE_V, 0)) AS P_SALE_V,
                     SUM(IFNULL(d.GM_V,   0)) AS P_GM_V,
                     AVG(IFNULL(d.STK_Q,  0)) AS P_STK_Q,
                     AVG(IFNULL(d.STK_V,  0)) AS P_STK_V
                FROM {T['DAY18M']} d
               WHERE {_lys_predicate(spans)}
               GROUP BY {inner_key}) r
        INNER JOIN {T['PRODUCT']} pm ON pm.MAJ_CAT = r.MAJ_CAT
        INNER JOIN {T['STORE']}   sm ON sm.ST_CD  = r.ST_CD
        WHERE pm.DIV     IS NOT NULL AND pm.DIV     <> ''
          AND pm.SUB_DIV IS NOT NULL AND pm.SUB_DIV <> ''
          AND pm.SSN     IS NOT NULL AND pm.SSN     <> ''
          {st_filt} {state_filt} {div_filt}
        GROUP BY r.ST_CD, pm.DIV, pm.SUB_DIV, pm.SSN, pm.MAJ_CAT, pm.SEG
    """, conn)
        logger.info('[aks-sp/lysp] source=DAY18M mode=%s spans=%d (%s) rows=%d',
                    lysp_mode, len(spans),
                    ', '.join(f'{x}..{y}' for x, y in spans) or 'none',
                    len(out['lysp_records']))
    else:
        out['lysp_records'] = _rows(f"""
        SELECT r.ST_CD, pm.DIV, pm.SUB_DIV, pm.SSN, pm.MAJ_CAT, pm.SEG,
               {_avg6('IFNULL(r.LYSP_SALE_Q,0)',    'LYSP_SALE_Q')},
               {_avg6('IFNULL(r.LYSP_SALE_V,0)',    'LYSP_SALE_V')},
               {_avg6('IFNULL(r.LYSP_AVG_STK_Q,0)', 'LYSP_STK_Q')},
               {_avg6('IFNULL(r.LYSP_AVG_STK_V,0)', 'LYSP_STK_V')},
               {_avg6('IFNULL(r.LYSP_GM_VAL,0)',    'LYSP_GM_V')}
        FROM {T['MTH_REF']} r
        INNER JOIN {T['PRODUCT']} pm ON pm.MAJ_CAT = r.MAJ_CAT
        INNER JOIN {T['STORE']}   sm ON sm.ST_CD  = r.ST_CD
        WHERE r.FY_YEAR = '{fy_clean}'
          AND r.FY_MONTH IN ({months_csv})
          AND pm.DIV     IS NOT NULL AND pm.DIV     <> ''
          AND pm.SUB_DIV IS NOT NULL AND pm.SUB_DIV <> ''
          AND pm.SSN     IS NOT NULL AND pm.SSN     <> ''
          {st_filt} {state_filt} {div_filt}
        GROUP BY r.ST_CD, pm.DIV, pm.SUB_DIV, pm.SSN, pm.MAJ_CAT, pm.SEG
    """, conn)

    # ── 2. Store floor master ─────────────────────────────────────────────
    # STAT / STATE / OP_DT / ST_AREA live ONLY in the store master; the
    # store-floor master carries floor-grain fields only (db-script 61).
    # TRY_TO_DOUBLE takes VARCHAR only and AREA is NUMBER(18,4), hence TO_VARCHAR.
    out['floor_records'] = _rows(f"""
        SELECT sf.ST_CD, sf.FL,
               IFNULL(sf.INSTALLED_FIX,0) AS INSTALLED_FIX,
               IFNULL(sf.FL_AREA,0)       AS FL_AREA,
               IFNULL(TRY_TO_DOUBLE(TO_VARCHAR(sm.AREA)),0) AS ST_AREA,
               IFNULL(sf.ST_TTL_FIX,0)    AS ST_TTL_FIX,
               UPPER(IFNULL(sm.STATUS,'OLD')) AS STAT,
               sm.STATE     AS STATE,
               sm.OP_DATE   AS OP_DT,
               IFNULL(sm.ST_NM,'') AS ST_NM,
               UPPER(IFNULL(sm.STATUS,'OLD')) AS STORE_STATUS
        FROM {T['STORE_FLOOR']} sf
        LEFT JOIN {T['STORE']} sm ON sm.ST_CD = sf.ST_CD
        WHERE 1=1 {st_filt_sf}
        ORDER BY sf.ST_CD, sf.FL
    """, conn)

    # ── 3. Min-Max rules (scoped to a National Model period) ───────────────
    # PERIOD holds TWO generations: uploaded rows have it NULL, engine-written rows are
    # period-tagged — and the tag is year-style ('OCT-26') while SLV_SP_NAT_MODEL is not
    # ('OCT'), with one req.period filtering both. period_predicate matches either style
    # and, with no period, resolves to the NULL (base master) generation instead of an
    # unfiltered read: unfiltered returned all 7 periods for every key with no ORDER BY,
    # so an arbitrary one won and identical inputs could produce different plans.
    out['minmax_records'] = _rows(f"""
        SELECT DIV, SUB_DIV, MAJ_CAT, SSN,
               IFNULL(MIN_FIX,0) AS MIN_FIX, IFNULL(MAX_FIX,9999) AS MAX_FIX,
               GM_MIN, GM_MAX, GM_MIN_DIMAPUR, GM_MAX_DIMAPUR,
               IFNULL(GM_LISTING,'') AS GM_LISTING,
               {_b2i('NAT_MODEL')}, {_b2i('DIMAPUR_MODEL')}, {_b2i('NAT_NEW_MODEL')},
               NAT_MODEL_VAL, MAJ_STAT,
               REV_MIN_FIX_1, REV_MAX_FIX_1, REV_MIN_FIX_2, REV_MAX_FIX_2
        FROM {T['MIN_MAX']}
        WHERE {period_predicate('PERIOD', req.period)}
        ORDER BY {period_order_by('PERIOD', req.period)}
    """, conn)
    if not out['minmax_records']:
        logger.warning('[aks-sp/execute] %s returned 0 rows for period %r — GM bounds, '
                       'DIMAPUR/NAT_NEW_MODEL and all four REV MIN/MAX-FIX columns will '
                       'be 0 on every row.', T['MIN_MAX'], req.period)

    # ── 4. National Model (dimension-aware) + store dimension attributes ──
    out['nat_model_records'] = []
    out['store_attr_records'] = []
    out['store_model_status_records'] = []
    if req.period:
        out['nat_model_records'] = _rows(f"""
            SELECT DIV, SUB_DIV, MAJ_CAT, SSN, DIM_TYPE, DIM_KEY, MIN_FIX, MAX_FIX, NAT_MODEL
            FROM {T['NAT_MODEL']}
            WHERE {period_predicate('PERIOD', req.period, allow_null_fallback=False)}
        """, conn)
        if out['nat_model_records']:
            # STATE / WINTER_GROUP / PUJA_STAT are dimension attributes. All three
            # exist on SLV_DIM_STORE today (verified), but the probe is kept:
            # missing dims must degrade to '' with a WARNING rather than
            # hard-fail, and a silent gap here zeroes a whole matching rule.
            dim_cols = ('STATE', 'WINTER_GROUP', 'PUJA_STAT')
            have = {str(r['COLUMN_NAME']).upper() for r in sfdb.query(
                f"SELECT COLUMN_NAME FROM {sfdb.DATABASE}.INFORMATION_SCHEMA.COLUMNS "
                "WHERE TABLE_SCHEMA = 'AKS_SILVER' AND TABLE_NAME = 'SLV_DIM_STORE' "
                "AND COLUMN_NAME IN ('STATE','WINTER_GROUP','PUJA_STAT')", conn=conn)}
            missing = [c for c in dim_cols if c not in have]
            if missing:
                logger.warning(
                    '[aks-sp/execute] SLV_DIM_STORE missing dimension column(s) %s — '
                    'National-Model STATE_PUJA/WINTER dimensioning will not apply for '
                    'those keys.', ', '.join(missing))
            col_expr = ', '.join(
                c if c in have else f"CAST('' AS VARCHAR(50)) AS {c}" for c in dim_cols)
            out['store_attr_records'] = _rows(
                f"SELECT ST_CD, {col_expr} FROM {T['STORE']}", conn)
            out['store_model_status_records'] = _rows(f"""
                SELECT ST_CD, MODEL_STATUS FROM {T['ST_MODEL_STAT']}
                WHERE {period_predicate('PERIOD', req.period, allow_null_fallback=False)}
            """, conn)
            if not out['store_model_status_records']:
                # MIN / MAXI are MODEL_STATUS values; with none loaded for this period those
                # two DIM_KEYs are unreachable and matching falls through to STATE / PUJA_STAT.
                logger.warning('[aks-sp/execute] %s has no rows for period %r — MIN / MAXI '
                               'DIM_KEYs cannot be selected; matching falls back to '
                               'STATE / PUJA_STAT.', T['ST_MODEL_STAT'], req.period)
            logger.info('[aks-sp/execute] National Model rows=%d store_attrs=%d model_status=%d',
                        len(out['nat_model_records']), len(out['store_attr_records']),
                        len(out['store_model_status_records']))

    # ── 5. Model consumption % ────────────────────────────────────────────
    out['model_cons_records'] = _rows(f"""
        SELECT ST_CD, SSN, IFNULL(MODEL_CONS_PCT,0.5) AS MODEL_CONS_PCT
        FROM {T['MODEL_CONS']}
        WHERE 1=1 {st_filt_mc}
    """, conn)

    # ── 7. Store category flags (five BOOLEANs -> 0/1) ────────────────────
    store_cat_records = _rows(f"""
        SELECT ST_CD,
               {_b2i('NON_GM_ST')},
               IFNULL(NON_GM_ST_CAT,'')  AS NON_GM_ST_CAT,
               {_b2i('MO_ST_ONLY')},
               IFNULL(MO_ST_CAT_LIST,'') AS MO_ST_CAT_LIST,
               {_b2i('DIMAPUR_MODEL_ST')},
               IFNULL(HIGH_ROI_CAT,'')   AS HIGH_ROI_CAT,
               {_b2i('BOOK_FOLD_ST')},
               IFNULL(BOOK_FOLD_CAT,'')  AS BOOK_FOLD_CAT,
               {_b2i('NON_STR_CAP_ST')},
               BGT_STR
        FROM {T['STORE_CAT']}
        WHERE 1=1 {st_filt_mc}
    """, conn)

    # ── 8. Book-fold / Dimapur flags from the STORE master ────────────────
    # These two are authoritative on the store master, which is always loaded.
    # They used to come from the store-cat file, which has never been uploaded —
    # leaving both flags permanently 0 and silently disabling the book-fold
    # density uplift and the GM Dimapur swap. Every OTHER flag (HIGH_ROI_CAT
    # included) still comes from the store-cat master above.
    st_flag_records = _rows(f"""
        SELECT ST_CD,
               CASE WHEN UPPER(TRIM(IFNULL(BK_FLD_STATUS,''))) = 'BOOK-FOLD'
                    THEN 1 ELSE 0 END AS BOOK_FOLD_ST,
               CASE WHEN UPPER(TRIM(IFNULL(IS_DIMAPUR_MODEL,''))) = 'Y'
                    THEN 1 ELSE 0 END AS DIMAPUR_MODEL_ST
        FROM {T['STORE']}
        WHERE 1=1 {st_filt_mc}
    """, conn)

    # Merge by ST_CD, creating a row for stores the (possibly empty) store-cat
    # master does not mention. The store master wins for these two keys.
    _store_cat_rows = len(store_cat_records)
    by_st = {r['ST_CD']: r for r in store_cat_records}
    for f in st_flag_records:
        row = by_st.setdefault(f['ST_CD'], {'ST_CD': f['ST_CD']})
        row['BOOK_FOLD_ST'] = f['BOOK_FOLD_ST']
        row['DIMAPUR_MODEL_ST'] = f['DIMAPUR_MODEL_ST']
    out['store_cat_records'] = list(by_st.values())
    logger.info('[aks-sp/execute] store flags from store master: book-fold=%d dimapur=%d '
                'of %d stores; SLV_SP_STORE_CAT rows=%d (source of HIGH_ROI_CAT)',
                sum(r['BOOK_FOLD_ST'] for r in st_flag_records),
                sum(r['DIMAPUR_MODEL_ST'] for r in st_flag_records),
                len(st_flag_records), _store_cat_rows)
    if _store_cat_rows == 0:
        logger.warning('[aks-sp/execute] SLV_SP_STORE_CAT is empty — NON_GM_ST, MO_ST_ONLY, '
                       'NON_STR_CAP_ST and BGT_STR will all be blank/0.')

    # ── 9. High-ROI window per category ───────────────────────────────────
    try:
        out['high_roi_records'] = _rows(f"""
            SELECT MAJ_CAT, IFNULL(HIGH_ROI_CAT,'') AS HIGH_ROI_CAT
            FROM {T['HIGH_ROI']}
            WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> ''
        """, conn)
    except Exception as exc:
        out['high_roi_records'] = []
        logger.warning('[aks-sp/execute] SLV_HIGH_ROI_CAT unavailable (%s) — HIGH_ROI_CAT '
                       'will be blank and MIN FLR-PSF ACH%% will use the standard band.', exc)
    logger.info('[aks-sp/execute] SLV_HIGH_ROI_CAT rows=%d', len(out['high_roi_records']))

    # ── 10. GM MIN DIMAPUR / GM MAX DIMAPUR ──────────────────────────────
    # Month-wise by MAJ_CAT; the FIRST plan month is read, since the band
    # constrains the period being planned into.
    # GM MIN / GM MAX are NOT taken from here any more: they are the matched
    # SLV_SP_NAT_MODEL row's MIN_FIX / MAX_FIX (gm_minmax_from_nat_model below).
    # This table still supplies the two DIMAPUR columns.
    out['gm_minmax_from_nat_model'] = True
    out['gm_month_records'] = []
    try:
        pm_names = _months_from_period(req.period)
        first = pm_names[0] if pm_names else None
        if first:
            ordm = _FISCAL_ORDER.index(first) + 1        # fiscal ordinal, Apr=1
        else:
            ordm = int(plan_months[0]) if plan_months else 1
        fy_start = (int(str(plan_dt)[:4]) if int(str(plan_dt)[5:7]) >= 4
                    else int(str(plan_dt)[:4]) - 1)
        cal_m = (ordm + 3) if ordm <= 9 else (ordm - 9)  # fiscal -> calendar
        cal_y = fy_start if ordm <= 9 else fy_start + 1
        out['gm_month_records'] = _rows(f"""
            SELECT MAJ_CAT, MIN_FIX, MAX_FIX, MIN_FIX_DIMAPUR, MAX_FIX_DIMAPUR
            FROM {T['GM_MIN_MAX']}
            WHERE CAL_YEAR = {int(cal_y)} AND CAL_MONTH = {int(cal_m)}
        """, conn)
        logger.info('[aks-sp/execute] GM MIN/MAX month-wise: %d rows for %04d-%02d '
                    '(first plan month %s)', len(out['gm_month_records']), cal_y, cal_m,
                    first or ordm)
        if not out['gm_month_records']:
            hv = [f"{r['CAL_YEAR']}-{int(r['CAL_MONTH']):02d}" for r in sfdb.query(
                f"SELECT DISTINCT CAL_YEAR, CAL_MONTH FROM {T['GM_MIN_MAX']} "
                "ORDER BY CAL_YEAR, CAL_MONTH", conn=conn)]
            logger.warning('[aks-sp/execute] GM MIN/MAX: NO rows for %04d-%02d. Loaded months: '
                           '%s. All four GM columns will be blank and REV MAX-FIX 2 degrades '
                           'to plain Max Fix.', cal_y, cal_m, ','.join(hv))
    except Exception as exc:
        out['gm_month_records'] = []
        logger.warning('[aks-sp/execute] %s unavailable (%s) — all four GM columns will be '
                       'blank.', T['GM_MIN_MAX'], exc)

    # ── 11. Dimapur model — the SAME physical table the original reads ────
    # Grain MAJ_CAT x SSN x FY x FY_MONTH; SSN is deliberately not in the key
    # (every category has exactly one) and the month is collapsed with MAX, not
    # averaged. Keyed by the PLAN fiscal year — see _fy_from_plan_dt.
    out['dimapur_model_records'] = []
    model_fy = _fy_from_plan_dt(plan_dt) or fy_clean
    mn = []
    try:
        mn = _months_from_period(req.period)
        msrc = f"period '{req.period}'"
        if not mn:
            # No period selected — fall back to the plan date's own month.
            try:
                mn = [_FISCAL_ORDER[[4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3]
                                    .index(int(str(plan_dt)[5:7]))]]
                msrc = f'plan_dt month ({plan_dt})'
            except Exception:
                mn = [(_FY_MONTH_NAME.get(m) or '').upper() for m in plan_months]
                mn = [m for m in mn if m]
                msrc = 'reference months (last resort)'
        if mn:
            m_in = ','.join("'" + m + "'" for m in mn)
            out['dimapur_model_records'] = [
                {'MAJ_CAT': (r['MAJ_CAT'] or '').strip(),
                 'DIMAPUR_MODEL': float(r['DIMAPUR_MODEL'] or 0)}
                for r in sfdb.query(f"""
                    SELECT MAJ_CAT, MAX(DIMAPUR_MODEL) AS DIMAPUR_MODEL
                    FROM {DIMAPUR_TABLE}
                    WHERE FY = '{san_str(model_fy)}' AND UPPER(FY_MONTH) IN ({m_in})
                    GROUP BY MAJ_CAT
                """, conn=conn)
            ]
            if not out['dimapur_model_records']:
                hv = [str(r['FY']) for r in sfdb.query(
                    f'SELECT DISTINCT FY FROM {DIMAPUR_TABLE}', conn=conn)]
                logger.warning('[aks-sp/execute] Dimapur model: NO rows for plan FY=%s '
                               'months=%s. FY values present: %s. Dimapur stores fall back '
                               'to the standard INPUT NAT MODEL.', model_fy, ','.join(mn), hv)
        logger.info('[aks-sp/execute] Dimapur model rows=%d (plan_fy=%s [ref fy=%s] '
                    'months=%s from %s, grain=MAJ_CAT, MAX)',
                    len(out['dimapur_model_records']), model_fy, fy_clean, ','.join(mn), msrc)
    except Exception as exc:
        out['dimapur_model_records'] = []
        logger.warning('[aks-sp/execute] Dimapur model unavailable (%s) — Dimapur stores fall '
                       'back to the standard INPUT NAT MODEL.', exc)

    # ── 12. Previous plan OLD_FIX ─────────────────────────────────────────
    out['old_fix_records'] = _rows(f"""
        SELECT ST_CD, FL, DIV, SUB_DIV, IFNULL(MAJ_CAT,'') AS MAJ_CAT, SSN,
               IFNULL(FIX_SUBDIV,0) AS OLD_FIX
        FROM {T['RESULT']}
        WHERE PLAN_DT = (
            SELECT MAX(PLAN_DT) FROM {T['RESULT']}
            WHERE TO_CHAR(PLAN_DT, 'YYYY-MM-DD') < '{plan_dt}' {st_filt_mc}
        ) {st_filt_mc}
    """, conn)

    # ── 13. The three season averages ─────────────────────────────────
    # ALL TWELVE MONTHS ARE STILL READ — S1, S2 and S3 between them name every one,
    # so none can be filtered out. What changed is WHERE they are averaged.
    #
    # This used to return one row per (store x div x sub-div x maj-cat x ssn x
    # MONTH) and Python folded it into three season means. MEASURED 2026-09-21:
    # 1,446,913 rows, and 22s / 33s / 105s on three runs of the identical query —
    # the variance being the XS warehouse, and enough on its own to put a
    # foreground run past the gateway's 100s. Averaged here it is ~120k rows.
    #
    # AVG(CASE WHEN month IN season THEN ...) IS season_avg, EXACTLY. AVG skips
    # NULLs, so the divisor is the number of months in that season the store x
    # category actually HAS — which is the rule season_avg applies by iterating
    # only the months present in its map. A season with nothing returns NULL and
    # `safe()` reads it as 0, where season_avg returns 0.0 for the same case.
    _S1, _S2, _S3 = '5, 6, 7, 8, 9', '11, 12, 1, 2, 3', '4, 10'
    out['season_records'] = _rows(f"""
        SELECT r.ST_CD, pm.DIV, pm.SUB_DIV, pm.MAJ_CAT, pm.SSN,
               AVG(CASE WHEN r.FY_MONTH IN ({_S1}) THEN r.MQ END) AS S1_MQ,
               AVG(CASE WHEN r.FY_MONTH IN ({_S1}) THEN r.MV END) AS S1_MV,
               AVG(CASE WHEN r.FY_MONTH IN ({_S2}) THEN r.MQ END) AS S2_MQ,
               AVG(CASE WHEN r.FY_MONTH IN ({_S2}) THEN r.MV END) AS S2_MV,
               AVG(CASE WHEN r.FY_MONTH IN ({_S3}) THEN r.MQ END) AS S3_MQ,
               AVG(CASE WHEN r.FY_MONTH IN ({_S3}) THEN r.MV END) AS S3_MV
        FROM (SELECT ST_CD, MAJ_CAT, FY_MONTH,
                     SUM(IFNULL(LYSP_SALE_Q,0)) AS MQ,
                     SUM(IFNULL(LYSP_SALE_V,0)) AS MV
                FROM {T['MTH_REF']}
               WHERE FY_YEAR = '{fy_clean}'
               GROUP BY ST_CD, MAJ_CAT, FY_MONTH) r
        INNER JOIN {T['PRODUCT']} pm ON pm.MAJ_CAT = r.MAJ_CAT
        WHERE pm.DIV IS NOT NULL AND pm.DIV <> '' {st_filt}
        GROUP BY r.ST_CD, pm.DIV, pm.SUB_DIV, pm.MAJ_CAT, pm.SSN
    """, conn)
    # ── 13b. The plan's OWN months, per month ───────────────────────────
    # TTL_SALES_4M sums plan_months[-4:] and `_MONTHLY` writes one row per month of
    # plan_months on a save_month_wise run. NEITHER READS OUTSIDE plan_months, so
    # the other nine months of the year were fetched and discarded — they existed
    # only for the seasons, which 13 now averages in SQL.
    #
    # AN EMPTY plan_months IS NOT A MISSING FILTER. A LYSP Period run can carry no
    # months at all, and `FY_MONTH IN ()` is a syntax error where dropping the
    # clause would silently pull the whole year back. Nothing is read in that case,
    # so nothing is fetched.
    if plan_months:
        _pm_in = ', '.join(str(int(m)) for m in plan_months)
        out['monthly_records'] = _rows(f"""
            SELECT r.ST_CD, pm.DIV, pm.SUB_DIV, pm.MAJ_CAT, pm.SSN, r.FY_MONTH,
                   SUM(IFNULL(r.LYSP_SALE_Q,0)) AS MQ,
                   SUM(IFNULL(r.LYSP_SALE_V,0)) AS MV
            FROM {T['MTH_REF']} r
            INNER JOIN {T['PRODUCT']} pm ON pm.MAJ_CAT = r.MAJ_CAT
            WHERE r.FY_YEAR = '{fy_clean}'
              AND r.FY_MONTH IN ({_pm_in})
              AND pm.DIV IS NOT NULL AND pm.DIV <> '' {st_filt}
            GROUP BY r.ST_CD, pm.DIV, pm.SUB_DIV, pm.MAJ_CAT, pm.SSN, r.FY_MONTH
        """, conn)
    else:
        out['monthly_records'] = []

    # ── 14. Product Master extra columns ─────────────────────────────────
    # BOOK_FOLD_ACC_DNSTY is deliberately NOT loaded: it is an accessories
    # density (a byte-for-byte copy of ACC_DENSITY on every master row), not a
    # fixture density, and nothing in the plan calculates with it.
    out['pm_records'] = _rows(f"""
        SELECT MAJ_CAT, SSN,
               MAX(IFNULL(ACP,0))               AS ACP,
               MAX(IFNULL(ASP,0))               AS ASP,
               MAX(IFNULL(DENSITY_7FT,0))       AS DENSITY_7FT,
               MAX(IFNULL(ACC_DENSITY,0))       AS ACC_DENSITY,
               MAX(IFNULL(BOOK_FOLD_DENSITY,0)) AS BOOK_FOLD_DENSITY,
               MAX(IFNULL(MAJ_CAT_ST,''))       AS MAJ_CAT_ST,
               MAX(IFNULL(BOOK_FOLD_CAT,''))    AS BOOK_FOLD_CAT
        FROM {T['PRODUCT']}
        WHERE MAJ_CAT IS NOT NULL AND SSN IS NOT NULL AND SSN <> ''
        GROUP BY MAJ_CAT, SSN
    """, conn)

    # ── 15. Authoritative category universe ──────────────────────────────
    out['pm_universe_records'] = _rows(f"""
        SELECT DISTINCT SEG, DIV, SUB_DIV, MAJ_CAT, SSN
        FROM {T['PRODUCT']}
        WHERE DIV     IS NOT NULL AND DIV     <> ''
          AND SUB_DIV IS NOT NULL AND SUB_DIV <> ''
          AND MAJ_CAT IS NOT NULL AND MAJ_CAT <> ''
          AND SSN     IS NOT NULL AND SSN     <> ''
    """, conn)

    # ── 16. Store-floor layout. Floor column is FINAL_FLR, not FL. ───────
    # MONTH-WISE since db-script 267, mirroring 264 on SQL Server. A sub-division sits on
    # a different floor in different months, so the layout is read for THE MONTH BEING
    # PLANNED — resolved by the SHARED layout_month_of(), so this engine and the MSSQL one
    # cannot pick different months. Before this, they did: space_plan_compute.py filtered
    # to one month while this read all 18 at once, which quietly multiplied every
    # store x sub-division into as many rows as the file had months.
    #
    # FALLBACK, and deliberately not silent: rows predating the change carry
    # MONTH_DATE IS NULL and are kept as a fallback generation. A plan month outside the
    # uploaded span would otherwise return ZERO layout rows — and zero layout means zero
    # categories on every floor, i.e. an empty plan that raises nothing. That is the same
    # failure mode SPACE_PLAN_FLOOR_DIV and the OCT National Model had, so: try the month,
    # fall back to legacy, and say which was used.
    _layout_month, _layout_src = layout_month_of(req.plan_month, req.plan_dt)

    def _read_layout(where_month):
        return _rows(f"""
            SELECT ST_CD, FINAL_FLR, SEG, DIV, SUB_DIV
            FROM {T['ST_FLR_SUBDIV']}
            WHERE DIV       IS NOT NULL AND DIV       <> ''
              AND SUB_DIV   IS NOT NULL AND SUB_DIV   <> ''
              AND FINAL_FLR IS NOT NULL AND FINAL_FLR <> ''
              AND {where_month}
              {st_filt_mc}
        """, conn)

    if _layout_month:
        out['layout_records'] = _read_layout(f"MONTH_DATE = '{san_str(_layout_month)}'")
    else:
        out['layout_records'] = []
    if out['layout_records']:
        logger.info('[aks-sp/execute] layout: %d rows for %s (from %s)',
                    len(out['layout_records']), _layout_month, _layout_src)
    else:
        out['layout_records'] = _read_layout('MONTH_DATE IS NULL')
        _have = [str(r['MONTH_DATE'])[:7] for r in _rows(
            f"SELECT DISTINCT MONTH_DATE FROM {T['ST_FLR_SUBDIV']} "
            f"WHERE MONTH_DATE IS NOT NULL ORDER BY MONTH_DATE", conn)]
        logger.warning('[aks-sp/execute] layout: NO month-wise rows for %s — fell back to the '
                       'legacy (MONTH_DATE IS NULL) layout, %d rows. Months loaded: %s. '
                       'Sync the month-wise ST-FLR master covering %s to use it.',
                       _layout_month, len(out['layout_records']),
                       ', '.join(_have) or 'none', _layout_month)
        if not out['layout_records']:
            logger.error('[aks-sp/execute] layout is EMPTY for %s AND has no legacy rows — '
                         'every floor will have zero categories and the plan will be empty.',
                         _layout_month)

    # ── 17. STR CAP season-aware configs (latest 3M / 4M reference) ──────
    # ENTRIES_JSON is VARIANT here, not NVARCHAR — read through TO_VARCHAR. A
    # Bronze load that stored the source's JSON *string* into a VARIANT yields a
    # JSON-encoded string, so the decode is applied twice when needed.
    def _load_strcap(src, ref_id=None):
        return _aks_load_strcap(src, ref_id, conn)

    # TWO maps, never merged: the same (ssn, fy, month) can legitimately carry a
    # different VAT in the 3M and 4M references.
    strcap_3m, strcap_3m_vat = _load_strcap('3M', req.strcap_3m_id)
    strcap_4m, strcap_4m_vat = _load_strcap('4M', req.strcap_4m_id)
    # MIN CAP, months AND percents — each month enters the gate's min scaled by its own box
    # (see space_plan.py STAGE 17). Loaded ONLY when the request names a reference: unlike
    # 3M/4M, an absent id here means NO GATE, never "the latest one".
    strcap_mc, strcap_mc_vat = (_load_strcap('MC', req.strcap_mc_id)
                                if req.strcap_mc_id else ({}, {}))
    out['strcap_3m'] = strcap_3m
    out['strcap_4m'] = strcap_4m
    out['strcap_3m_vat'] = strcap_3m_vat
    out['strcap_4m_vat'] = strcap_4m_vat
    out['strcap_mc'] = strcap_mc
    out['strcap_mc_vat'] = strcap_mc_vat

    # ── 18. Budget sale Q, feeding NEXT_4_TTL_BGT_SALE_BGT_Q ─────────────
    # TWO POSSIBLE SOURCES, chosen per run by BGT_SOURCE (db-script 349):
    #   SALE_BGT    SLV_SALE_BGT       the uploaded budget — the default, unchanged
    #   MONTH_PLAN  VW_MONTH_PLAN_LIVE month-plan WO STR finals
    # Whichever is read, the map it produces is keyed and scaled IDENTICALLY —
    # (ST_CD, MAJ_CAT, FY, fiscal_month) -> quantity in THOUSANDS — so STAGE 17,
    # the MIN CAP gate and every downstream column are untouched by the choice.
    # The two normalisations that makes necessary are at the MONTH_PLAN read.
    #
    # For SALE_BGT, FY_MONTH is a month NAME -> mapped to fiscal (Apr=1 … Mar=12) so
    # it matches the STR CAP references' numbers. The plan's OWN three months are
    # loaded too, not just the FYs the STR CAP refs mention: that was the whole
    # reason BGT STR / DISP% OF NM SALES read 0.
    def _fymonth_int(v):
        s = str(v).strip()
        return int(s) if s.isdigit() else _BGT_MON_FY.get(s[:3].upper())

    # WHICH TABLE SUPPLIES THE BUDGET. _bgt_source_sql returns a table expression that
    # exposes SALE_BGT's own columns and units either way, so the read below is the
    # ORIGINAL read with one interpolation changed — not a second code path.
    bgt_src = _bgt_source(getattr(req, 'bgt_source', None))
    bgt_src_from = _bgt_source_sql(bgt_src)

    bgt_q_map = {}
    bgt_window = _bgt_month_window(plan_dt)
    out['bgt_window'] = bgt_window
    bgt_fys = sorted({fy for by in (strcap_3m, strcap_4m, strcap_mc) for lst in by.values()
                      for (fy, _m) in lst} | {fy for (fy, _m) in bgt_window})
    # Provenance, recorded on the save (SP_SAVE_LOG.FILTER_JSON). For MONTH_PLAN this is
    # not optional bookkeeping: the view resolves the newest SAVED month-plan session, so
    # it MOVES under the run, and without the session id an accepted plan cannot say what
    # produced its numbers.
    bgt_src_meta = {'source': bgt_src, 'fys': bgt_fys}

    if bgt_fys:
        fy_in = ', '.join(f"'{san_str(f)}'" for f in bgt_fys)
        # Every (fy, fiscal month) the map will be READ on: the plan's own three
        # months, plus the months each STR CAP season names. Anything else loaded
        # is fetched and thrown away — see _bgt_month_pred.
        bgt_pairs = ({(str(fy), mi) for by in (strcap_3m, strcap_4m, strcap_mc)
                      for lst in by.values() for (fy, mi) in lst}
                     | {(str(fy), mi) for (fy, mi) in bgt_window})
        bgt_where = _bgt_month_pred(bgt_pairs) or f'FY_YEAR IN ({fy_in})'
        for b in _rows(f"""
            SELECT ST_CD, MAJ_CAT, FY_YEAR, FY_MONTH, SUM(IFNULL(SALE_Q,0)) AS SALE_Q
            FROM {bgt_src_from}
            WHERE ({bgt_where}) {st_filt_mc}
            GROUP BY ST_CD, MAJ_CAT, FY_YEAR, FY_MONTH
        """, conn):
            mi = _fymonth_int(b.get('FY_MONTH'))
            if mi is None:
                continue
            bgt_q_map[(b.get('ST_CD'), b.get('MAJ_CAT'), str(b.get('FY_YEAR')), mi)] = \
                float(b.get('SALE_Q') or 0)

    if bgt_src == 'MONTH_PLAN':
        # WHICH session these numbers came from, and whether anyone has accepted it. The
        # view deliberately does not filter on status, so a run can rest on an unsigned
        # month plan; that is worth a log line rather than a silent dependency.
        try:
            s = _rows(f"""
                SELECT ANY_VALUE(SESSION_ID)      AS SESSION_ID,
                       ANY_VALUE(SESSION_STATUS)  AS SESSION_STATUS,
                       MAX(SAVED_AT)              AS SAVED_AT
                FROM {T['MONTH_PLAN_LIVE']}
            """, conn)
            if s:
                bgt_src_meta.update({
                    'session_id': s[0].get('SESSION_ID'),
                    'session_status': s[0].get('SESSION_STATUS'),
                    'saved_at': str(s[0].get('SAVED_AT') or '') or None,
                })
                st = str(s[0].get('SESSION_STATUS') or '').upper()
                if st and st != 'ACCEPTED':
                    logger.warning('[aks-sp/bgt] bgt_source=MONTH_PLAN is reading session %s '
                                   'whose status is %s, NOT ACCEPTED — these fixture numbers '
                                   'rest on a month plan nobody has signed off',
                                   s[0].get('SESSION_ID'), st)
        except Exception as exc:
            logger.warning('[aks-sp/bgt] could not resolve month-plan session: %s', exc)
        # Months the run needs that this source has not got. A missing month is NOT a
        # zero: the MIN CAP gate reads "no row" as a FAILED month and zeroes that row's
        # NEXT-4 entirely, so it is named here rather than left to be discovered in the
        # grid. (Measured: the budget starts JUL-26, the month plan only SEP-26.)
        want = {(str(fy), mi) for (fy, mi) in bgt_window}
        have = {(fy, mi) for (_s, _c, fy, mi) in bgt_q_map}
        missing = sorted(want - have)
        if missing:
            bgt_src_meta['missing_months'] = [f'{fy}/fm{mi}' for fy, mi in missing]
            logger.warning('[aks-sp/bgt] bgt_source=MONTH_PLAN has NO rows for %s — every MIN '
                           'CAP season ticking those months fails its gate and gets NEXT-4 = 0',
                           bgt_src_meta['missing_months'])

    out['bgt_q_map'] = bgt_q_map
    out['bgt_src_meta'] = bgt_src_meta
    logger.info('[aks-sp/strcap] 3M seasons=%d 4M seasons=%d MC seasons=%d '
                'vat3=%d vat4=%d vatMC=%d bgt_src=%s bgt_rows=%d fys=%s',
                len(strcap_3m), len(strcap_4m), len(strcap_mc),
                len(strcap_3m_vat), len(strcap_4m_vat), len(strcap_mc_vat),
                bgt_src, len(bgt_q_map), bgt_fys)
    if strcap_mc:
        logger.info('[aks-sp/strcap] MIN CAP gate active for %d season(s): %s — a row with no '
                    'budget in any of the ticked months of a season gets NEXT-4 = 0',
                    len(strcap_mc), {k: sorted(v) for k, v in strcap_mc.items()})
    elif req.strcap_mc_id:
        # Asked for by id, resolved to nothing. On THIS engine the likeliest cause is that the
        # reference exists in dbo.MONTH_PLAN_REF_PERIOD but has not been promoted to
        # SLV_MONTH_PLAN_REF_PERIOD yet, so the row is simply not here. An empty map means NO
        # GATE — safe, but invisible: the run would look gated and not be.
        logger.warning('[aks-sp/strcap] MIN CAP reference id=%s resolved to NOTHING in %s — '
                       'running with NO gate. Promote MONTH_PLAN_REF_PERIOD to Silver, or check '
                       'the row still carries SOURCE=MC.', req.strcap_mc_id, T['REF_PERIOD'])

    logger.info('[aks-sp/execute] Data loaded — lysp=%d floors=%d minmax=%d stores=%d',
                len(out['lysp_records']), len(out['floor_records']),
                len(out['minmax_records']),
                len({r['ST_CD'] for r in out['floor_records']}))
    return out


# ═══════════════════════════════════════════════════════════════════════════
# 8. COMPARISON REFERENCES
# ---------------------------------------------------------------------------
# Two SQL reads and three in-memory passes each. The passes are copied from the
# original NOT because they are unportable but because they are the one part of
# the derived chain that sits INSIDE the route rather than in a pure helper. Any
# formula edit must be applied to both; the parity harness compares all 16
# REF{n}_* metrics per reference, which is what catches a drift.
# ═══════════════════════════════════════════════════════════════════════════
def attach_compare_refs(req, result_rows, conn):
    """Attach the REF{n}_* averaged columns and return ``compare_meta``."""
    compare_meta = []
    if not (req.compare_refs and result_rows):
        return compare_meta

    st_set = sorted({r.get('ST_CD') for r in result_rows if r.get('ST_CD')})
    st_in = ', '.join(f"'{san_str(s)}'" for s in st_set)
    bgt_pending = []       # BGT refs run AFTER ACT/LYSP — they borrow LYSP GM V%
    lysp_prefix = None     # prefix of the first LYSP reference (default margin source)
    lysp_by_name = {}      # LYSP reference name (lower) -> prefix, for a BGT ref's margin_ref
    lysp_name_of = {}      # prefix -> LYSP reference name, reported back on the BGT ref

    # Blocks are emitted in the order they are PROCESSED. That order is pinned to
    # the SOURCE — LYSP, then ACT, then BGT — not to the caller's list, which is
    # served ORDER BY NAME: renaming a reference used to MOVE its block, and every
    # positional formula in the planners' workbook then read the wrong one.
    # sorted() is stable, so references sharing a source keep the caller's order.
    _SRC_RANK = {'LYSP': 0, 'ACT': 1, 'BGT': 2}
    ordered = sorted(req.compare_refs,
                     key=lambda rf: _SRC_RANK.get(str((rf or {}).get('source') or 'LYSP').upper(), 3))

    for idx, ref in enumerate(ordered, start=1):
        entries = (ref or {}).get('entries') or []
        prefix = f'REF{idx}'
        src = str((ref or {}).get('source') or 'LYSP').upper()
        # STR CAP (3M/4M) references configure NEXT_4_TTL_BGT_SALE_BGT_Q only.
        if src in ('3M', '4M'):
            continue
        fys = _ref_fys(entries)
        fy_in = ', '.join(f"'{f}'" for f in fys) or "''"

        if src == 'BGT':
            bgt_pending.append((idx, ref, fy_in))
            continue

        # ── A PERIOD REFERENCE IS A WINDOW OF DAYS, NOT A LIST OF MONTHS ────
        # It has no (fy, months), so _ref_cond returns None and this block used to
        # `continue` — the reference simply did not appear on the sheet, with
        # nothing said anywhere. Read off the day table instead, over its own
        # window.
        #
        # NOT DIVIDED. The window's TOTAL is what a period reference means: pick
        # 40 days and the block is the trade over those 40 days.
        #
        # IT WAS per_day FOR A DAY, and the reasoning was that every other REF
        # block publishes Sale Q/V and GM V as a per-day figure — the month path
        # holds a month average and divides by 30 — so a raw total would sit forty
        # times higher than its neighbours. That is still true, and it is the
        # trade-off taken deliberately: a planner asking for 45 days wants the 45
        # days, and a number nobody asked for is worse than one that needs reading
        # against its own heading.
        #
        # WHAT IT MOVES WITH IT: GP PSF is GM V / Rev Area, and Rev Area comes off
        # STOCK, which is still an average. So a period block's GP PSF scales with
        # the window where a month block's does not. Ratios BETWEEN the block's own
        # columns — GM V%, Sale Cont%, Fix Cont% — divide the scale out and are
        # unaffected.
        window = _ref_window(entries) if src == 'LYSP' else None
        cond = None if window else _ref_cond(entries)
        if not cond and not window:
            # Said out loud. The silence here is what made this take a person to
            # notice: a reference that resolves to nothing looked exactly like a
            # reference nobody had ticked.
            logger.warning('[aks-sp/compare] %s "%s" resolves to neither months nor a '
                           'day window — no %s block will be emitted',
                           src, (ref or {}).get('name', '?'), prefix)
            continue

        if window:
            w_from, w_to, w_days = window
            per_day = 1          # see the note above: the window is not divided
            logger.info('[aks-sp/compare] %s = %s "%s" over %s..%s (%d days, '
                        'flows SUMMED over the window, stock averaged)',
                        prefix, src, (ref or {}).get('name', '?'), w_from, w_to, w_days)
            # Sale, value and margin SUM across the window; stock AVERAGES, because
            # stock is a level and adding it over 40 days answers nothing. Same
            # split as the LYSP Period run window, so a reference read as a
            # comparison and the same reference driving the run agree.
            rows = _rows(f"""
            SELECT r.ST_CD, pm.DIV, pm.SUB_DIV, pm.SSN, pm.MAJ_CAT,
              {_avg6('r.P_SALE_Q', 'SALE_Q')},
              {_avg6('r.P_SALE_V', 'SALE_V')},
              {_avg6('r.P_STK_Q',  'STK_Q')},
              {_avg6('r.P_STK_V',  'STK_V')},
              {_avg6('r.P_GM_V',   'GM_V')}
            FROM (SELECT d.ST_CD, d.MAJ_CAT,
                         SUM(IFNULL(d.SALE_Q, 0)) AS P_SALE_Q,
                         SUM(IFNULL(d.SALE_V, 0)) AS P_SALE_V,
                         SUM(IFNULL(d.GM_V,   0)) AS P_GM_V,
                         AVG(IFNULL(d.STK_Q,  0)) AS P_STK_Q,
                         AVG(IFNULL(d.STK_V,  0)) AS P_STK_V
                    FROM {T['DAY18M']} d
                   WHERE d.DT >= '{w_from}' AND d.DT <= '{w_to}'
                   GROUP BY d.ST_CD, d.MAJ_CAT) r
            INNER JOIN {T['PRODUCT']} pm ON pm.MAJ_CAT = r.MAJ_CAT
            WHERE pm.DIV IS NOT NULL AND pm.DIV <> ''
              {f'AND r.ST_CD IN ({st_in})' if st_in else ''}
            GROUP BY r.ST_CD, pm.DIV, pm.SUB_DIV, pm.SSN, pm.MAJ_CAT
        """, conn)
        else:
            per_day = 30
            if src == 'ACT':
                c_q, c_v, c_sq, c_sv, c_gm = ('ACT_SALE_Q', 'ACT_SALE_V', 'ACT_AVG_STK_Q',
                                              'ACT_AVG_STK_V', 'ACT_GM_VAL')
            else:
                c_q, c_v, c_sq, c_sv, c_gm = ('LYSP_SALE_Q', 'LYSP_SALE_V', 'LYSP_AVG_STK_Q',
                                              'LYSP_AVG_STK_V', 'LYSP_GM_VAL')
            # Average only over months with a real (non-zero, non-null) value — a
            # 0/NULL month is skipped from BOTH numerator and divisor, per column.
            rows = _rows(f"""
            SELECT r.ST_CD, pm.DIV, pm.SUB_DIV, pm.SSN, pm.MAJ_CAT,
              {_avg6(f'CASE WHEN ({cond}) AND IFNULL(r.{c_q},0)  <> 0 THEN r.{c_q}  END', 'SALE_Q')},
              {_avg6(f'CASE WHEN ({cond}) AND IFNULL(r.{c_v},0)  <> 0 THEN r.{c_v}  END', 'SALE_V')},
              {_avg6(f'CASE WHEN ({cond}) AND IFNULL(r.{c_sq},0) <> 0 THEN r.{c_sq} END', 'STK_Q')},
              {_avg6(f'CASE WHEN ({cond}) AND IFNULL(r.{c_sv},0) <> 0 THEN r.{c_sv} END', 'STK_V')},
              {_avg6(f'CASE WHEN ({cond}) AND IFNULL(r.{c_gm},0) <> 0 THEN r.{c_gm} END', 'GM_V')}
            FROM {T['MTH_REF']} r
            INNER JOIN {T['PRODUCT']} pm ON pm.MAJ_CAT = r.MAJ_CAT
            WHERE r.FY_YEAR IN ({fy_in}) {f'AND r.ST_CD IN ({st_in})' if st_in else ''}
            GROUP BY r.ST_CD, pm.DIV, pm.SUB_DIV, pm.SSN, pm.MAJ_CAT
        """, conn)
        cmap = {(b['ST_CD'], b['DIV'], b['SUB_DIV'], b['SSN'], b['MAJ_CAT']): b for b in rows}

        # Pass 1 — per-row values + Fix / Rev Area / GP PSF; accumulate floor sums.
        #   Sale Q / Sale V / GM V hold the PER-DAY value (month average / 30, or
        #     a period's window total / its own day count) and are what
        #     every later calculation reads. Stk Q / Stk V stay the raw average.
        #   FIX      = Stk Q / Density 7ft   } only when MAJ_CAT_ST is ACT/T-ACT
        #   REV_AREA = FIX * APF             }
        #   GP_PSF   = GM V(per-day) / Rev Area
        flr, gmgrp = {}, {}
        for r in result_rows:
            b = cmap.get((r.get('ST_CD'), r.get('DIV'), r.get('SUB_DIV'),
                          r.get('SSN'), r.get('MAJ_CAT'))) or {}
            sale_q = float(b.get('SALE_Q') or 0) / per_day
            sale_v = float(b.get('SALE_V') or 0) / per_day
            gm_v = float(b.get('GM_V') or 0) / per_day
            stk_q = float(b.get('STK_Q') or 0)
            stk_v = float(b.get('STK_V') or 0)
            r[f'{prefix}_SALE_Q'] = sale_q
            r[f'{prefix}_SALE_V'] = sale_v
            r[f'{prefix}_STK_Q'] = stk_q
            r[f'{prefix}_STK_V'] = stk_v
            r[f'{prefix}_GM_V'] = gm_v
            gm_v_pct = (gm_v / sale_v) if sale_v else 0
            r[f'{prefix}_GM_V_PCT'] = gm_v_pct
            if gm_v_pct > 0.10:
                g = gmgrp.setdefault((r.get('MAJ_CAT'), r.get('STATE')), {'sum': 0, 'cnt': 0})
                g['sum'] += gm_v_pct
                g['cnt'] += 1
            gate = (r.get('MAJ_CAT_ST') or '').strip().upper() in ('ACT', 'T-ACT')
            dens = float(r.get('DENSITY_7FT') or 0)
            apf = float(r.get('APF') or 0)
            fix = (stk_q / dens) if (gate and dens) else 0
            rev_area = (fix * apf) if gate else 0
            gp_psf = (gm_v / rev_area) if rev_area else 0
            r[f'{prefix}_FIX'] = fix
            r[f'{prefix}_REV_AREA'] = rev_area
            r[f'{prefix}_GP_PSF'] = gp_psf
            s = flr.setdefault((r.get('ST_CD'), r.get('FL')),
                               {'fix': 0, 'sale_v': 0, 'gm_v': 0, 'rev_area': 0,
                                'autofix': 0, 'autofix_fin': 0})
            s['fix'] += fix
            s['sale_v'] += sale_v
            s['gm_v'] += gm_v
            s['rev_area'] += rev_area

        # Pass 2 — floor contributions + St Flr GP PSF + Flr GP PSF ACH% + AutoFix
        for r in result_rows:
            s = flr.get((r.get('ST_CD'), r.get('FL')), {})
            sum_fix = s.get('fix', 0)
            sum_sale_v = s.get('sale_v', 0)
            sum_gm_v = s.get('gm_v', 0)
            sum_rev = s.get('rev_area', 0)
            fix = r.get(f'{prefix}_FIX') or 0
            sale_v = r.get(f'{prefix}_SALE_V') or 0
            gp_psf = r.get(f'{prefix}_GP_PSF') or 0
            gate = (r.get('MAJ_CAT_ST') or '').strip().upper() in ('ACT', 'T-ACT')
            apf = float(r.get('APF') or 0)
            r[f'{prefix}_FIX_CONT_PCT'] = (fix / sum_fix) if sum_fix else 0
            r[f'{prefix}_SALE_CONT_PCT'] = (sale_v / sum_sale_v) if sum_sale_v else 0
            st_flr_gp_psf = (sum_gm_v / sum_rev) if sum_rev else 0
            r[f'{prefix}_ST_FLR_GP_PSF'] = st_flr_gp_psf
            # ACH% is computed HERE, not in the later derived pass, because
            # AutoFix and Algo(FIN) both derive from it; the derived pass reuses
            # this stored value rather than recomputing it.
            flr_ach = _ref_flr_gp_psf_ach(r, gp_psf, st_flr_gp_psf)
            r[f'{prefix}_FLR_GP_PSF_ACH'] = flr_ach
            inner = (1.0 / apf) if (gate and apf) else 0
            autofix = max(flr_ach, 0) * max(fix, inner)
            r[f'{prefix}_AUTOFIX'] = autofix
            autofix_fin = _autofix_fin(r.get('SEG'), flr_ach, autofix, fix)
            r[f'{prefix}_AUTOFIX_FIN'] = autofix_fin
            s2 = flr.get((r.get('ST_CD'), r.get('FL')))
            if s2 is not None:
                s2['autofix'] += autofix
                s2['autofix_fin'] += autofix_fin

        # Pass 3 — AutoFix Cont% + Ref GM V% (group avg by MAJ_CAT x STATE)
        for r in result_rows:
            s = flr.get((r.get('ST_CD'), r.get('FL')), {})
            # A share of Algo(FIN), NOT of Initial Algo — numerator and floor
            # denominator both, or the shares would not sum to 1 across a floor.
            sum_af = s.get('autofix_fin', 0)
            r[f'{prefix}_AUTOFIX_CONT_PCT'] = \
                ((r.get(f'{prefix}_AUTOFIX_FIN') or 0) / sum_af) if sum_af else 0
            # The > 10% test says which rows CONTRIBUTE to the group average. It
            # must NOT also gate which rows RECEIVE it — this column exists so a
            # row with no usable margin can borrow its peers'.
            g = gmgrp.get((r.get('MAJ_CAT'), r.get('STATE')), {})
            r[f'{prefix}_REF_GM_V_PCT'] = (g['sum'] / g['cnt']) if g.get('cnt') else 0

        compare_meta.append({'key': prefix, 'name': (ref or {}).get('name') or prefix,
                             'source': src})
        if src == 'LYSP' and lysp_prefix is None:
            lysp_prefix = prefix
        if src == 'LYSP':
            lysp_by_name.setdefault(str((ref or {}).get('name') or '').strip().lower(), prefix)
            lysp_name_of.setdefault(prefix, (ref or {}).get('name') or prefix)

    # ── BGT references (deferred) ─────────────────────────────────────────
    #   FIX  = STORE_FINAL_ROFF_MODEL (copied, NOT gated to ACT/T-ACT)
    #   GM V = BGT Sale V(per-day) x margin, margin = min(50%, max(20%, M)),
    #          M = LYSP GM V% if > 0 else LYSP Ref GM V%
    #   The LYSP reference M is read from is the BGT ref's own `margin_ref` (the
    #   planner maps BGT SSN -> LYSP SSN, BGT month -> LYSP month). Unset, or naming
    #   a LYSP reference that is not in this run, it is the first LYSP reference.
    for idx, ref, fy_in in bgt_pending:
        prefix = f'REF{idx}'
        entries = (ref or {}).get('entries') or []
        want = str((ref or {}).get('margin_ref') or '').strip().lower()
        m_prefix = lysp_by_name.get(want) or lysp_prefix
        if want and want not in lysp_by_name:
            logger.warning('[aks-sp/bgt] %s: margin reference %r is not a LYSP reference in this '
                           'run — using the first LYSP reference instead', (ref or {}).get('name'),
                           (ref or {}).get('margin_ref'))
        condb = _ref_cond_named(entries)
        if not condb:
            continue
        rows = _rows(f"""
            SELECT r.ST_CD, r.MAJ_CAT,
              AVG(CASE WHEN ({condb}) AND IFNULL(r.SALE_Q,0) <> 0 THEN r.SALE_Q END) AS SALE_Q,
              AVG(CASE WHEN ({condb}) AND IFNULL(r.SALE_V,0) <> 0 THEN r.SALE_V END) AS SALE_V
            -- SAME SOURCE THE RUN'S GATE USES. A BGT reference is built from the months
            -- the BGT Month picker offered, and that picker now offers the SELECTED
            -- source's months — so reading it back out of SLV_SALE_BGT regardless would
            -- match nothing whenever the source is MONTH_PLAN, and every BGT comparison
            -- column would come back blank. The adapter exposes FY_YEAR / FY_MONTH (a
            -- month NAME) and SALE_Q/V in budget units either way, so _ref_cond_named
            -- and the `/30*1000` scaling below are unchanged.
            FROM {_bgt_source_sql(getattr(req, 'bgt_source', None))} r
            WHERE r.FY_YEAR IN ({fy_in}) {f'AND r.ST_CD IN ({st_in})' if st_in else ''}
            GROUP BY r.ST_CD, r.MAJ_CAT
        """, conn)
        bmap = {(b['ST_CD'], b['MAJ_CAT']): b for b in rows}

        flr, gmgrp = {}, {}
        for r in result_rows:
            b = bmap.get((r.get('ST_CD'), r.get('MAJ_CAT'))) or {}
            sale_q = (float(b.get('SALE_Q')) / 30 * 1000) if b.get('SALE_Q') is not None else 0
            sale_v = (float(b.get('SALE_V')) / 30 * 100000) if b.get('SALE_V') is not None else 0
            if m_prefix:
                lysp_gmpct = float(r.get(f'{m_prefix}_GM_V_PCT') or 0)
                lysp_ref_gmpct = float(r.get(f'{m_prefix}_REF_GM_V_PCT') or 0)
            else:
                lysp_gmpct = lysp_ref_gmpct = 0
            M = lysp_gmpct if lysp_gmpct > 0 else lysp_ref_gmpct
            margin = min(0.50, max(0.20, M))
            gm_v = sale_v * margin
            fix = float(r.get('STORE_FINAL_ROFF_MODEL') or 0)   # copied; NOT gated
            apf = float(r.get('APF') or 0)
            rev_area = fix * apf
            gp_psf = (gm_v / rev_area) if rev_area else 0
            gm_v_pct = (gm_v / sale_v) if sale_v else 0
            r[f'{prefix}_SALE_Q'] = sale_q
            r[f'{prefix}_SALE_V'] = sale_v
            r[f'{prefix}_STK_Q'] = 0     # BGT has no stock
            r[f'{prefix}_STK_V'] = 0
            r[f'{prefix}_GM_V'] = gm_v
            r[f'{prefix}_GM_V_PCT'] = gm_v_pct
            r[f'{prefix}_FIX'] = fix
            r[f'{prefix}_REV_AREA'] = rev_area
            r[f'{prefix}_GP_PSF'] = gp_psf
            if gm_v_pct > 0.10:
                g = gmgrp.setdefault((r.get('MAJ_CAT'), r.get('STATE')), {'sum': 0, 'cnt': 0})
                g['sum'] += gm_v_pct
                g['cnt'] += 1
            s = flr.setdefault((r.get('ST_CD'), r.get('FL')),
                               {'fix': 0, 'sale_v': 0, 'gm_v': 0, 'rev_area': 0,
                                'autofix': 0, 'autofix_fin': 0})
            s['fix'] += fix
            s['sale_v'] += sale_v
            s['gm_v'] += gm_v
            s['rev_area'] += rev_area

        for r in result_rows:
            s = flr.get((r.get('ST_CD'), r.get('FL')), {})
            sum_fix = s.get('fix', 0)
            sum_sale_v = s.get('sale_v', 0)
            sum_gm_v = s.get('gm_v', 0)
            sum_rev = s.get('rev_area', 0)
            fix = r.get(f'{prefix}_FIX') or 0
            sale_v = r.get(f'{prefix}_SALE_V') or 0
            gp_psf = r.get(f'{prefix}_GP_PSF') or 0
            apf = float(r.get('APF') or 0)
            r[f'{prefix}_FIX_CONT_PCT'] = (fix / sum_fix) if sum_fix else 0
            r[f'{prefix}_SALE_CONT_PCT'] = (sale_v / sum_sale_v) if sum_sale_v else 0
            st_flr_gp_psf = (sum_gm_v / sum_rev) if sum_rev else 0
            r[f'{prefix}_ST_FLR_GP_PSF'] = st_flr_gp_psf
            flr_ach = _ref_flr_gp_psf_ach(r, gp_psf, st_flr_gp_psf)
            r[f'{prefix}_FLR_GP_PSF_ACH'] = flr_ach
            inner = (1.0 / apf) if apf else 0   # NOT gated for BGT
            autofix = max(flr_ach, 0) * max(fix, inner)
            r[f'{prefix}_AUTOFIX'] = autofix
            # Same helper as the compare-ref pass, so the two cannot drift.
            autofix_fin = _autofix_fin(r.get('SEG'), flr_ach, autofix, fix)
            r[f'{prefix}_AUTOFIX_FIN'] = autofix_fin
            s2 = flr.get((r.get('ST_CD'), r.get('FL')))
            if s2 is not None:
                s2['autofix'] += autofix
                s2['autofix_fin'] += autofix_fin

        for r in result_rows:
            s = flr.get((r.get('ST_CD'), r.get('FL')), {})
            sum_af = s.get('autofix_fin', 0)
            r[f'{prefix}_AUTOFIX_CONT_PCT'] = \
                ((r.get(f'{prefix}_AUTOFIX_FIN') or 0) / sum_af) if sum_af else 0
            g = gmgrp.get((r.get('MAJ_CAT'), r.get('STATE')), {})
            r[f'{prefix}_REF_GM_V_PCT'] = (g['sum'] / g['cnt']) if g.get('cnt') else 0

        compare_meta.append({'key': prefix, 'name': (ref or {}).get('name') or prefix,
                             'source': 'BGT',
                             # the LYSP reference its GM V margin came from (None = no LYSP -> 20%)
                             'margin_ref': lysp_name_of.get(m_prefix)})

    return compare_meta


# ═══════════════════════════════════════════════════════════════════════════
# 9. COMPUTE  —  reads + algorithm + derived columns, no writes, no HTTP
# ═══════════════════════════════════════════════════════════════════════════
def compute(req, conn=None):
    """Run the whole read+compute chain and return
    ``(result_rows, total_stores, compare_meta, derived_layout, inputs)``.

    Separated from the route so the parity harness can compare rows against the
    MSSQL engine without going through FastAPI, a save, or a serialisation round
    trip that could hide or introduce a difference.
    """
    fy_clean = str(req.fy).replace("'", '')
    plan_months = [int(m) for m in req.months]
    plan_dt = req.plan_dt or datetime.utcnow().strftime('%Y-%m-%d')
    app_divs = req.app_divs or ['MENS', 'LADIES', 'KIDS']

    own = conn is None
    c = conn or sfdb.connect(warehouse=sfdb.COMPUTE_WH)
    try:
        inputs = load_inputs(req, plan_dt, fy_clean, plan_months, c)
        # PROVENANCE, NOT AN ALGORITHM INPUT. `inputs` is splatted into
        # compute_space_plan, whose parameter list is explicit and has no **kwargs, so
        # any key that is not one of its parameters is a TypeError on every run. It is
        # lifted out here and put back below, because the SAVE needs it and the
        # algorithm must not know the budget had a choice of source.
        bgt_src_meta = inputs.pop('bgt_src_meta', None)
        result_rows, total_stores = compute_space_plan(
            plan_months=plan_months,
            plan_dt=plan_dt,
            fy_clean=fy_clean,
            app_divs=app_divs,
            preview_limit=req.preview_limit or 0,
            with_floor=req.with_floor is not False,
            **inputs,
        )
        # Empty numeric cells -> 0 (never null/blank). Text/date columns keep theirs.
        _zero_fill(result_rows)
        compare_meta = attach_compare_refs(req, result_rows, c)
        # Attach the export-derived columns to EVERY row and return the layout
        # describing where each group is inserted.
        derived_layout = _aks_docs(attach_derived_columns(result_rows, compare_meta))
        inputs['bgt_src_meta'] = bgt_src_meta
        return result_rows, total_stores, compare_meta, derived_layout, inputs
    finally:
        if own:
            try:
                c.close()
            except Exception:
                pass


# ═══════════════════════════════════════════════════════════════════════════
# 10. THE ROUTE
# ---------------------------------------------------------------------------
# PROCESS POOL. The engine is pure-Python CPU work, and one Python process runs
# one CPU-bound thread at a time (the GIL) — so on a single uvicorn process, three
# planners pressing Run meant the third waited for the first two, however many
# threads FastAPI gave them. Each run now executes in a pool of worker processes,
# so concurrent runs really run concurrently.
#
# The pool is THIS route's, not ``uvicorn --workers N``: a dozen other ml-engine
# routes keep job progress in module-level dicts and are polled by the browser, and
# with several server processes a poll lands on a process that never saw the job.
#
# What crosses the process boundary is small on purpose: the request dict in, the
# response out (preview <= 5,000 rows, a file path, or the save result). The full
# result rows never do — the child writes the snapshot / export file / save itself.
#
# AKS_SP_PROCS: pool size (default 3). 0 = run in-process, exactly as before.
# ═══════════════════════════════════════════════════════════════════════════
_SP_PROCS = max(0, int(os.getenv('AKS_SP_PROCS', '3') or 0))
# Recycle a child after this many runs: one 200k-row run leaves a large heap
# behind, and CPython rarely hands that memory back to the OS.
_SP_TASKS_PER_CHILD = max(1, int(os.getenv('AKS_SP_TASKS_PER_CHILD', '10') or 10))
_sp_pool = None
_sp_pool_lock = threading.Lock()


def _get_sp_pool():
    global _sp_pool
    with _sp_pool_lock:
        if _sp_pool is None:
            _sp_pool = ProcessPoolExecutor(
                max_workers=_SP_PROCS,
                mp_context=multiprocessing.get_context('spawn'),
                max_tasks_per_child=_SP_TASKS_PER_CHILD)
            logger.info('[aks-sp/pool] started %d worker processes', _SP_PROCS)
        return _sp_pool


def _drop_sp_pool(pool):
    """A child died (OOM, killed) and the executor is now permanently broken; the
    next run gets a fresh pool instead of every later run failing too."""
    global _sp_pool
    with _sp_pool_lock:
        if _sp_pool is pool:
            _sp_pool = None
    try:
        pool.shutdown(wait=False, cancel_futures=False)
    except Exception:
        pass


def _child_run(req_data, tag):
    """Entry point inside a pool process. Module-level so ``spawn`` can import it."""
    if not logging.getLogger().handlers:
        logging.basicConfig(level=logging.INFO)
    # The QUERY_TAG ContextVar does not cross a process boundary; re-bind the one the
    # request carried so Cost Monitor still attributes these queries to aks-module.
    token = _tag_bind(tag) if tag else None
    try:
        res = _execute(AksSPRequest(**req_data))
    except Exception as exc:
        logger.error('[aks-sp/pool] run failed in pid %s: %s', os.getpid(), exc, exc_info=True)
        # Driver exceptions do not always survive pickling back to the parent; a plain
        # RuntimeError with the same text always does.
        raise RuntimeError(f'{type(exc).__name__}: {exc}') from None
    finally:
        if token is not None:
            _tag_reset(token)
    if isinstance(res, FileResponse):
        return {'__file__': res.path, 'media_type': res.media_type, 'filename': res.filename}
    return res


def _dispatch(req, tag=None):
    """Run ``req`` in the pool (or in-process when AKS_SP_PROCS=0) and return the
    route's response."""
    if _SP_PROCS <= 0:
        return _execute(req)
    pool = _get_sp_pool()
    try:
        res = pool.submit(_child_run, req.dict(), tag).result()
    except BrokenProcessPool as exc:
        _drop_sp_pool(pool)
        raise RuntimeError('Space Plan worker process died (likely out of memory) — '
                           'the run was lost; try again, or narrow the store filter') from exc
    if isinstance(res, dict) and '__file__' in res:
        return FileResponse(res['__file__'], media_type=res['media_type'],
                            filename=res['filename'])
    return res


@router.post('/space-plan')
def aks_execute_space_plan(req: AksSPRequest):
    if not req.fy or not req.months:
        return {'ok': False, 'error': 'fy and months are required'}

    tag = _tag_current()

    # ── Async background job: kick off compute+save, return job_id now ──
    if req.async_job and req.direct_save and not req.job_id:
        period_lbl = (str(req.period).strip() if req.period else '') or 'current'
        job_id = _create_save_job(req.saved_by or 'system', period_lbl,
                                  (str(req.plan_month).strip().upper()[:30]
                                   if getattr(req, 'plan_month', None) else None))

        def _worker(req_data, jid):
            try:
                _job_ctx.job_id = jid
                _dispatch(AksSPRequest(**{**req_data, 'async_job': False, 'job_id': jid}), tag)
            except Exception as exc:
                logger.error('[aks-sp/job] job %s failed: %s', jid, exc, exc_info=True)
                _update_save_job(jid, STATUS='error', PHASE='error', MESSAGE=str(exc)[:500])
            finally:
                _job_ctx.job_id = None

        logger.info('[aks-sp/job] started background save job id=%s period=%s '
                    '(stores=%d states=%d refs=%d)', job_id, period_lbl,
                    len(req.st_cds or []), len(req.states or []), len(req.compare_refs or []))
        threading.Thread(target=_worker, args=(req.dict(), job_id), daemon=True).start()
        return {'ok': True, 'async': True, 'job_id': job_id}

    return _dispatch(req, tag)


def _export_fmt(req):
    """(ext, writer, media type) for an export request."""
    if str(req.export_fmt or 'xlsx').lower() == 'csv':
        return 'csv', _write_fixture_core_csv, 'text/csv'
    return ('xlsx', _write_fixture_core_xlsx,
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')


def _export_without_compute(req, plan_dt):
    """Serve an Export from what an earlier run left behind — the finished file, or
    the preview's row snapshot turned into one — or None when a compute is needed.

    The key needs the resolved STR CAP config, which is three small reads; that is
    the whole cost of a hit. An unreadable config means an unknowable key, and then
    this returns None rather than guess."""
    ext, writer, xlmt = _export_fmt(req)
    strcap_state = _aks_strcap_state_for(req)
    if strcap_state is None:
        return None
    base = _aks_run_key(req, strcap_state)
    # The format is part of the key so the two files cannot be served for each other.
    k = base + ('.csv' if ext == 'csv' else '')
    fname = f'FixtureCore_{plan_dt}.{ext}'
    hit = _export_cache_get(k)
    if hit:
        logger.info('[aks-sp/export] CACHE HIT %s rows x %s cols -> %s (no recompute)',
                    f"{hit['rows']:,}", hit['cols'], hit['path'])
        return FileResponse(hit['path'], media_type=xlmt, filename=fname)
    snap = _snapshot_get(base)
    if snap:
        logger.info('[aks-sp/export] building %s from the run snapshot (%s rows, no recompute)',
                    ext, f"{len(snap['rows']):,}")
        _export_cache_put(k, snap['rows'], snap['layout'], snap['compare_meta'],
                          snap['plan_dt'], writer=writer, ext=ext)
        hit = _export_cache_get(k)
        if hit:
            return FileResponse(hit['path'], media_type=xlmt, filename=fname)
    return None


def _execute(req):
    """One run — preview, export or direct save. Runs inside a pool process."""
    t0 = time.time()
    fy_clean = str(req.fy).replace("'", '')
    plan_months = [int(m) for m in req.months]
    plan_dt = req.plan_dt or datetime.utcnow().strftime('%Y-%m-%d')

    if req.export_csv:
        served = _export_without_compute(req, plan_dt)
        if served is not None:
            return served

    conn = sfdb.connect(warehouse=sfdb.COMPUTE_WH)
    try:
        result_rows, total_stores, compare_meta, derived_layout, inputs = compute(req, conn=conn)
        logger.info('[aks-sp/execute] Algorithm done — %d rows, %d stores, %dms',
                    len(result_rows), total_stores, int((time.time() - t0) * 1000))

        strcap_state = _strcap_state(inputs['strcap_3m'], inputs['strcap_4m'],
                                     inputs['strcap_3m_vat'],
                                     inputs['strcap_4m_vat'],
                                     inputs['strcap_mc'],
                                     inputs['strcap_mc_vat'])

        # ── Export: stream ALL rows (no cap) as the banded .xlsx ───────────
        if req.export_csv:
            # 'csv' = the fast path. Same columns, same values, no cell formatting.
            # Reached only on a miss in _export_without_compute, so build unconditionally.
            ext, writer, xlmt = _export_fmt(req)
            fname = f'FixtureCore_{plan_dt}.{ext}'
            k = _aks_run_key(req, strcap_state) + ('.csv' if ext == 'csv' else '')
            _export_cache_put(k, result_rows, derived_layout, compare_meta, plan_dt,
                              writer=writer, ext=ext)
            hit = _export_cache_get(k)
            if hit:
                logger.info('[aks-sp/export] built %s rows x %s cols -> %s',
                            f"{hit['rows']:,}", hit['cols'], hit['path'])
                return FileResponse(hit['path'], media_type=xlmt, filename=fname)
            # Cache dir unusable — same writer, throwaway path, not kept.
            tmp = os.path.join(tempfile.mkdtemp(prefix='aks_sp_fc_export_'), fname)
            nrows, ncols = writer(tmp, result_rows, derived_layout, compare_meta, plan_dt)
            logger.info('[aks-sp/export] uncached build %s rows x %s cols -> %s',
                        f'{nrows:,}', ncols, tmp)
            return FileResponse(tmp, media_type=xlmt, filename=fname)

        # ── Direct save ───────────────────────────────────────────────────
        if req.direct_save:
            return _do_direct_save(req, conn, t0, plan_dt, fy_clean, plan_months,
                                   result_rows, compare_meta, derived_layout,
                                   bgt_src_meta=inputs.get('bgt_src_meta'))

        # ── Preview path — drop the internal monthly map before returning ─
        for r in result_rows:
            r.pop('_MONTHLY', None)

        # ── Budget preview columns (BGT_SALE_Q / BGT_SALE_V) ──────────────
        bgt_meta = None
        bgt_months = [str(m).strip() for m in (req.bgt_months or []) if str(m).strip()]
        if req.bgt_fy and bgt_months and result_rows:
            fy_s = san_str(str(req.bgt_fy))
            mon_in = ', '.join(f"'{san_str(m)}'" for m in bgt_months)
            st_set = sorted({r.get('ST_CD') for r in result_rows if r.get('ST_CD')})
            st_in = ', '.join(f"'{san_str(s)}'" for s in st_set)
            cond = f"(FY_YEAR = '{fy_s}' AND FY_MONTH IN ({mon_in}))"
            bmap = {}
            for b in _rows(f"""
                SELECT ST_CD, MAJ_CAT,
                  AVG(CASE WHEN {cond} THEN IFNULL(SALE_Q, 0) END) AS BGT_SALE_Q,
                  AVG(CASE WHEN {cond} THEN IFNULL(SALE_V, 0) END) AS BGT_SALE_V
                -- Same source as the gate and the reference columns, for the same
                -- reason: bgt_months are the months the picker offered.
                FROM {_bgt_source_sql(getattr(req, 'bgt_source', None))}
                WHERE FY_YEAR = '{fy_s}' {f'AND ST_CD IN ({st_in})' if st_in else ''}
                GROUP BY ST_CD, MAJ_CAT
            """, conn):
                bmap[(b['ST_CD'], b['MAJ_CAT'])] = b
            f2 = lambda x: float(x) if x is not None else None
            for r in result_rows:
                b = bmap.get((r.get('ST_CD'), r.get('MAJ_CAT'))) or {}
                r['BGT_SALE_Q'] = f2(b.get('BGT_SALE_Q'))
                r['BGT_SALE_V'] = f2(b.get('BGT_SALE_V'))
            bgt_meta = {'fy': req.bgt_fy, 'months': bgt_months}

        # The UI renders ~500 rows; returning 100k+ produces a hundreds-of-MB
        # JSON the Node proxy can choke on. `total` still reports the true count.
        PREVIEW_ROW_CAP = 5000
        full_total = len(result_rows)
        out_rows = result_rows[:PREVIEW_ROW_CAP]
        # EVERY run keeps its full rows, not just capped ones — the browser cannot
        # build the banded .xlsx itself, so Export builds it from this snapshot on
        # demand (see _snapshot_put for why it is no longer built here).
        _snapshot_put(_aks_run_key(req, strcap_state), result_rows, derived_layout,
                      compare_meta, plan_dt)
        payload = {
            'ok': True,
            'rows': out_rows,
            'compare_refs': compare_meta,
            'bgt': bgt_meta,
            'plan_dt': plan_dt,
            'fy': fy_clean,
            'months': plan_months,
            'total': full_total,
            'rows_returned': len(out_rows),
            'rows_capped': full_total > PREVIEW_ROW_CAP,
            'total_stores': total_stores,
            'preview_stores': len({r.get('ST_CD', '') for r in result_rows}),
            'is_preview': (req.preview_limit or 0) > 0,
            'run_at': datetime.utcnow().isoformat() + 'Z',
            'run_params': {
                'fy': fy_clean, 'months': plan_months, 'plan_dt': plan_dt,
                'period': req.period, 'st_cds': req.st_cds or [],
                'states': req.states or [], 'divs': req.divs or [],
                'strcap_3m_id': req.strcap_3m_id, 'strcap_4m_id': req.strcap_4m_id,
                'strcap_mc_id': req.strcap_mc_id,
                'compare_refs': req.compare_refs or [],
                'plan_month': req.plan_month,
                'with_floor': req.with_floor is not False,
            },
            'derived_layout': derived_layout,
            'columns': fixture_core_columns(derived_layout, compare_meta),
            'engine': 'snowflake',
        }
        _last_run_put(req.saved_by, payload)
        return payload

    except Exception as exc:
        logger.error('[aks-sp/execute] ERROR: %s', exc, exc_info=True)
        raise
    finally:
        try:
            conn.close()
        except Exception:
            pass


# ═══════════════════════════════════════════════════════════════════════════
# 11. DIRECT SAVE
# ---------------------------------------------------------------------------
# Physical-table-per-save: each run gets its OWN table
# SPACE_PLAN_{period|'current'}_{YYYYMMDD_HHMMSS}; SP_SAVE_LOG is the registry.
# ═══════════════════════════════════════════════════════════════════════════
def _do_direct_save(req, conn, t0, plan_dt, fy_clean, plan_months,
                    result_rows, compare_meta, derived_layout, bgt_src_meta=None):
    # The save is stamped from the DATABASE clock, not this process's: the app
    # box may be UTC while the account is IST, and every reader compares SAVED_AT
    # against server time. One read, used for both the stamp and the name.
    saved_at = sfdb.scalar('SELECT CURRENT_TIMESTAMP()::TIMESTAMP_NTZ AS NOW', conn=conn)
    if not isinstance(saved_at, datetime):
        saved_at = datetime.utcnow()
    saved_by = req.saved_by or 'system'

    period_lbl = (str(req.period).strip() if req.period else '') or 'current'
    period_safe = re.sub(r'[^0-9A-Za-z]+', '_', period_lbl).strip('_') or 'current'
    table_name = f"SPACE_PLAN_{period_safe}_{saved_at.strftime('%Y%m%d_%H%M%S')}"[:128]
    save_name = (' '.join(str(req.save_name or '').split())[:200]) or table_name
    # `bgt_src` is PROVENANCE, not a filter, and it is the reason it is written here.
    # A run against BGT_SOURCE='MONTH_PLAN' reads VW_MONTH_PLAN_LIVE, which is the
    # newest SAVED month-plan session and therefore moves: without the session id and
    # its status stamped on the save, an accepted plan cannot say what its fixture
    # numbers rest on, and two runs of the same plan month can disagree with nothing
    # to explain why. Absent/SALE_BGT runs record the source and nothing more, so an
    # older row reading `{"bgt_src": null}` or lacking the key means the budget table.
    filter_json = json.dumps({
        'fy': fy_clean, 'months': plan_months,
        'st_cds': req.st_cds, 'states': req.states, 'divs': req.divs,
        'bgt_src': bgt_src_meta or None,
        # Floor mode of the run. Absent (every save before it existed) = with floor.
        # Read back by the save-log, SP Saved Plans and VW_SP_INITIAL_DISP_Q, which
        # publishes WITH FLOOR saves only.
        'with_floor': req.with_floor is not False,
        # Bulk-queue batch (None on a single run). The key is ALWAYS written, so SP Saved
        # Plans can tell "not part of a batch" from a save made before batches existed,
        # which it groups by time instead.
        'batch_id': (str(req.batch_id)[:40] if getattr(req, 'batch_id', None) else None),
        'batch_started_at': (str(req.batch_started_at)[:40] if getattr(req, 'batch_started_at', None) else None),
    })

    # Every column — curated, derived and reference — in ONE create, in Fixture
    # Core order. The saved grid is a SELECT * over this table, so the physical
    # order IS the display order; the reference block sits MID-sequence, which is
    # why it cannot be ALTERed on afterwards.
    full_plan = _persave_column_plan(derived_layout, compare_meta)
    ref_names = {_sql_ident(c['header']) for c in
                 fixture_core_columns(derived_layout, compare_meta) if c['kind'] == 'ref'}

    # Reference names come from user input. If the full CREATE fails we retry
    # without them and ALTER them on — wrong order, but the save still succeeds.
    handle, save_src, ref_alter = None, [], []
    meta = {'save_id': None, 'period': period_lbl, 'by': saved_by,
            'plan_month': (' '.join(str(req.plan_month or '').split()).upper()[:30] or None)}
    try:
        col_defs, save_src = _build_persave_col_defs(full_plan, conn=conn)
        try:
            handle = _create_per_save_table(table_name, col_defs, meta, conn=conn)
        except Exception as ce:
            logger.warning('[aks-sp/save] full CREATE failed (%s) — retrying without the '
                           'reference columns; they will be ALTERed on out of order', ce)
            base_only = [e for e in full_plan if e[0] not in ref_names]
            col_defs, save_src = _build_persave_col_defs(base_only, conn=conn)
            handle = _create_per_save_table(table_name, col_defs, meta, conn=conn)
            ref_alter = [(n, s) for (n, s, _k) in full_plan if n in ref_names]
        logger.info('[aks-sp/save] created per-save table %s (%d cols in Fixture Core order; '
                    '%d rows to load)', handle['table'], len(save_src), len(result_rows))
    except Exception as exc:
        logger.error('[aks-sp/save] create table %s failed: %s', table_name, exc)
        _update_save_job(req.job_id, STATUS='error', PHASE='error',
                         MESSAGE=f'create table failed: {exc}'[:500])
        raise

    # The group bands this save was written with, stored alongside it so the
    # saved-plans page can draw the banded header without re-deriving the layout
    # (and without an older save silently picking up a newer layout).
    pn = {s: n for (n, s, _k) in full_plan}
    bands = []
    for c in fixture_core_columns(derived_layout, compare_meta):
        nm = pn.get(c['key'], c['key'])
        if bands and bands[-1]['band'] == c['band']:
            bands[-1]['cols'].append(nm)
        else:
            bands.append({'band': c['band'], 'cols': [nm]})
    layout_json = json.dumps(bands)

    # ── SAVE_LOG row: the registry, and what the parking workflow reads ────
    # No OUTPUT INSERTED — the version key comes from the sequence first, so the
    # rows can carry SAVE_ID in the same COPY instead of an UPDATE afterwards.
    save_id = None
    try:
        save_id = int(sfdb.scalar(f"SELECT {T['SEQ_SAVE']}.NEXTVAL AS ID", conn=conn))
        # Every new save PARKS as PENDING — not a live plan until someone accepts
        # it on Review & Export. PLAN_MONTH is the label captured before the run.
        sfdb.execute(f"""
            INSERT INTO {T['SAVE_LOG']}
              (ID, PLAN_DT, FILTER_JSON, ROW_COUNT, DURATION_MS, SAVED_BY, SAVED_AT,
               SAVE_NAME, NAT_MODEL_PERIOD, TABLE_NAME, LAYOUT_JSON, PLAN_MONTH, STATUS,
               BATCH_ID)
            SELECT @id, TO_DATE(@dt), @fj, @rc, @ms, @by, @at, @nm, @per, @tbl, @lj,
                   @pm, 'PENDING', @bid
        """, {'id': save_id, 'dt': plan_dt, 'fj': filter_json, 'rc': len(result_rows),
              'ms': int((time.time() - t0) * 1000), 'by': saved_by, 'at': saved_at,
              'nm': save_name, 'per': period_lbl, 'tbl': table_name,
              'lj': layout_json, 'pm': meta['plan_month'],
              'bid': (str(getattr(req, 'batch_id', None) or '').strip()[:64] or None)}, conn=conn)
        meta['save_id'] = save_id
    except Exception as exc:
        logger.warning('[aks-sp/save] save-log insert failed: %s', exc)

    # Stamp PLAN_DT + SAVE_ID on each row.
    for r in result_rows:
        r['PLAN_DT'] = plan_dt
        r['SAVE_ID'] = save_id

    # Fallback path only: the full CREATE above already carries the reference
    # block in its correct mid-sequence position.
    if ref_alter:
        try:
            for n, _s in ref_alter:
                sfdb.execute(f"ALTER TABLE {handle['table']} "
                             f"ADD COLUMN IF NOT EXISTS {q(n)} FLOAT", conn=conn)
            save_src = save_src + ref_alter
            logger.info('[aks-sp/save] ALTERed %d reference columns onto %s '
                        '(out of order — CREATE fallback)', len(ref_alter), handle['table'])
        except Exception as exc:
            logger.warning('[aks-sp/save] add reference columns failed (non-fatal): %s', exc)
            ref_alter = []   # references fall back to the RESULT_REF child table

    # Mirror each column's value onto its PHYSICAL name wherever that differs
    # from the row key — reference columns ("FEB-TO-MAY(ACT) GP PSF" vs
    # "REF1_GP_PSF") and any derived name that hit the 128-char truncation.
    copy = [(n, s) for (n, s) in save_src if n != s]
    if copy:
        for r in result_rows:
            for col, src in copy:
                r[col] = r.get(src)

    _update_save_job(req.job_id, PHASE='saving', TOTAL_ROWS=len(result_rows),
                     TABLE_NAME=table_name, SAVE_ID=save_id)
    prog = (lambda n: _update_save_job(req.job_id, SAVED_ROWS=n)) if req.job_id else None

    # Use the columns the table ACTUALLY has, in physical order, so the load can
    # never misalign if a curated column is missing its migration.
    save_cols = [n for (n, _s) in save_src]
    save_keys = [s for (_n, s) in save_src]
    try:
        total_saved = _write(handle['table'], save_cols, result_rows, save_cols,
                             conn=conn, progress_cb=prog)
    except Exception as exc:
        # Registered as FAILED rather than left CREATING: an orphan that says why
        # is findable in V_SP_PERSAVE_ORPHAN; a silent one is not.
        try:
            handle['mark_failed'](exc)
        except Exception:
            pass
        _update_save_job(req.job_id, STATUS='error', PHASE='error', MESSAGE=str(exc)[:500])
        raise
    handle['mark_loaded'](total_saved)

    # Optional shared-table write — see AksSPRequest.save_shared.
    shared_saved = 0
    if req.save_shared:
        try:
            have = {str(c['COLUMN_NAME']).upper()
                    for c in sfdb.columns_of('AKS_GOLD', 'GLD_SP_RESULT')}
            cols = [c for c in SP_COLS if c.upper() in have]
            for r in result_rows:
                r['SAVED_AT'] = saved_at
                r['SAVED_BY'] = saved_by
            shared_saved = _write(T['RESULT'], cols, result_rows, cols, conn=conn)
            logger.info('[aks-sp/save] shared GLD_SP_RESULT rows saved: %d', shared_saved)
        except Exception as exc:
            logger.warning('[aks-sp/save] shared-table save failed (non-fatal): %s', exc)

    # References normally live AS COLUMNS in the per-save table, so the child
    # table is redundant — written only when those columns could not be created.
    ref_saved = 0
    ref_cols_present = bool(ref_names & set(save_cols))
    if compare_meta and not ref_cols_present:
        _update_save_job(req.job_id, PHASE='references', SAVED_ROWS=total_saved)
        try:
            ref_saved = _save_refs(result_rows, compare_meta, plan_dt, saved_at,
                                   saved_by, save_id, conn=conn)
            logger.info('[aks-sp/save] reference rows saved (fallback child table): %d', ref_saved)
        except Exception as exc:
            logger.warning('[aks-sp/save] reference save failed (non-fatal): %s', exc)

    # Month-wise result — rows x months, so skipped unless explicitly requested.
    month_saved = 0
    if req.save_month_wise:
        _update_save_job(req.job_id, PHASE='month')
        try:
            month_saved = _save_month_wise(result_rows, plan_dt, fy_clean, plan_months,
                                           saved_at, saved_by, save_id, conn=conn)
            logger.info('[aks-sp/save] month-wise rows saved: %d', month_saved)
        except Exception as exc:
            logger.warning('[aks-sp/save] month-wise save failed (non-fatal): %s', exc)

    _update_save_job(req.job_id, STATUS='done', PHASE='done',
                     SAVED_ROWS=total_saved, SAVE_ID=save_id)

    if save_id:
        try:
            sfdb.execute(f"UPDATE {T['SAVE_LOG']} SET ROW_COUNT = @n, DURATION_MS = @ms "
                         "WHERE ID = @id",
                         {'n': total_saved, 'ms': int((time.time() - t0) * 1000),
                          'id': save_id}, conn=conn)
        except Exception as exc:
            logger.warning('[aks-sp/save] save-log update failed (non-fatal): %s', exc)

    logger.info('[aks-sp/execute] Saved %d rows (save_id=%s) in %dms',
                total_saved, save_id, int((time.time() - t0) * 1000))
    return {
        'ok': True,
        'save_id': save_id,
        'save_name': save_name,
        'table_name': table_name,
        'nat_model_period': period_lbl,
        'rows_saved': total_saved,
        'ref_rows_saved': ref_saved,
        'month_rows_saved': month_saved,
        'shared_rows_saved': shared_saved,
        'duration_ms': int((time.time() - t0) * 1000),
        'plan_dt': plan_dt,
        'fy': fy_clean,
        'months': plan_months,
        'direct_save': True,
        'engine': 'snowflake',
    }
