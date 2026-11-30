"""
Space Plan route — POST /compute/space-plan
Called by Node.js planning-service when frontend triggers POST /api/saleplan/space-plan-export.
All queries, column names, and algorithm logic identical to the JS implementation.
"""
import logging
import csv
import math
import os
import re
import subprocess
import tempfile
import threading
import time
import pyodbc
from datetime import datetime, date
from typing import List, Optional

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel

from ..db import get_connection, get_snowflake_connection
from ..algorithms.space_plan import compute_space_plan
from ..utils.helpers import san_str, period_predicate, period_order_by, layout_month_of

logger = logging.getLogger(__name__)
router = APIRouter()

# ── Column list — exact match with JS doSavePlanRows colList ──────────────
SP_COLS = [
    'PLAN_DT', 'ST_CD', 'ST_NM', 'ST_OP_DATE', 'FL', 'STAT', 'STATE', 'SEG',
    'MODEL_STATUS',
    'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN',
    'LYSP_SALE_Q', 'LYSP_SALE_V', 'LYSP_STK_Q', 'LYSP_STK_V', 'LYSP_GM_V',
    'INSTALLED_FIX', 'FL_AREA', 'ST_AREA', 'ST_TTL_FIX',
    'MIN_FIX', 'MAX_FIX', 'MODEL_CONS_PCT', 'APF', 'BGT_FIX_FRAC', 'BGT_FIX_ABS',
    'INPUT_FIX', 'BGT_FIX_ADJ',
    'NEW_FIX_MENS', 'NEW_FIX_LADIES', 'NEW_FIX_KIDS', 'NEW_FIX_GM',
    'TAG_FIX_PRE_ADJ', 'BAL_FIX_PRE_ADJ', 'BAL_FIX_PRE_ADJ_PCT',
    'BAL_FIX_PRE_ADJ_NEG', 'BAL_FIX_PRE_ADJ_POS',
    'TAG_FIX_ADJ', 'BAL_FIX_ADJ', 'BAL_FIX_ADJ_PCT', 'DIFF',
    'FIX_CONT_PCT_MENS', 'FIX_CONT_PCT_LADIES', 'FIX_CONT_PCT_KIDS', 'FIX_CONT_PCT_GM',
    'SALE_CONT_PCT_MENS', 'SALE_CONT_PCT_LADIES', 'SALE_CONT_PCT_KIDS', 'SALE_CONT_PCT_GM',
    'LYSP_SUBDIV_SHARE', 'RAW_FIX', 'CONSTRAINED_FIX', 'FIX_SUBDIV', 'FIX_MODEL_CONS',
    'ACP', 'ASP', 'DENSITY_7FT', 'ACC_DENSITY', 'MAJ_CAT_ST', 'FINAL_FLR',
    'NON_GM_ST', 'NON_GM_ST_CAT', 'MO_ST_ONLY', 'MO_ST_CAT_LIST',
    'DIMAPUR_MODEL_ST', 'HIGH_ROI_CAT',
    'BOOK_FOLD_ST', 'BOOK_FOLD_CAT', 'NON_STR_CAP_ST', 'BGT_STR',
    'GM_MIN', 'GM_MAX', 'GM_MIN_DIMAPUR', 'GM_MAX_DIMAPUR', 'GM_LISTING',
    'NAT_MODEL', 'DIMAPUR_MODEL', 'NAT_NEW_MODEL',
    'REV_MIN_FIX_1', 'REV_MAX_FIX_1', 'REV_MIN_FIX_2', 'REV_MAX_FIX_2',
    'DNSTY_BOOK_FOLD', 'DNSTY_NRML', 'FINAL_DNSTY', 'BASE_PSF_ACH_PCT',
    'PER_FIX_STK_PSF', 'MIN_FLR_PSF_ACH_PCT',
    'ALGO_1', 'ALGO_2', 'INT_FIX_1', 'INT_FIX_2', 'FINAL_FIX_WO_GM',
    'FINAL_ST_MODEL_FIX', 'FLR_BLC_APP',
    'TTL_SALES_Q_4M', 'DISP_PCT', 'STR_FIX_4M', 'ALGO_FIX', 'ALGO_FIX_STR_CAP',
    'FIX_DEC_STR_CAP', 'FIX_INC', 'FIX_DEC',
    'MODEL_PCT', 'MIN_ST_FITMENT_FIX', 'MIN_ST_FITMENT_FIX_ROFF', 'MIN_ST_FITMENT_WITH_MIN',
    'REV_0', 'REV_1', 'REV_2', 'REV_3', 'MIN_FIX_AT_FLR', 'FLR_FIX_DIFF',
    'FINAL_ALGO_FIX', 'BM_INPUT', 'REMARKS',
    'SUBDIV_FIX_FINAL', 'FINAL_FIX_INT', 'FINAL_FIX_ROFF', 'ALGO_FIX_MAX_CAP',
    'ALGO_FIX_STR_CAP_V2',
    'ALGO_4_FIX', 'ADD_FIX_TAGGED', 'MIN_FIX_TO_ALLOT', 'TAGGED_FIX',
    'FINAL_FIX_GM_INC', 'FINAL_FIX_WITH_INC',
    'INITIAL_DISP_Q', 'INITIAL_DENSITY_CONS_PCT', 'DISP_PCT_NM_SALES',
    'FINAL_DENSITY_CONS_PCT', 'FINAL_DISP_QTY',
    'OLD_FIX', 'OLD_VS_NEW', 'OLD_VS_NEW_PCT', 'OLD_FIX_ST', 'NEW_FIX_ST',
    'S1_SALE_Q_AVG', 'S1_SALE_V_AVG', 'S1_GM_V_AVG', 'S1_GM_PCT',
    'S1_FIX_CONT_PCT', 'S1_SALE_CONT_PCT', 'S1_GP_PSF', 'S1_FLR_GP_PSF',
    'S1_ALGO_INI', 'S1_ALGO_FIN', 'S1_AUTO_FIX',
    'S2_SALE_Q_AVG', 'S2_SALE_V_AVG', 'S2_GM_V_AVG', 'S2_GM_PCT',
    'S2_FIX_CONT_PCT', 'S2_SALE_CONT_PCT', 'S2_GP_PSF', 'S2_FLR_GP_PSF',
    'S2_ALGO_INI', 'S2_ALGO_FIN', 'S2_AUTO_FIX',
    'S3_SALE_Q_AVG', 'S3_SALE_V_AVG', 'S3_GM_V_AVG', 'S3_GM_PCT',
    'S3_FIX_CONT_PCT', 'S3_SALE_CONT_PCT', 'S3_GP_PSF', 'S3_FLR_GP_PSF',
    'S3_ALGO_INI', 'S3_ALGO_FIN', 'S3_AUTO_FIX',
    'NAT_MODEL_VAL', 'DIM_KEY', 'DIM_TYPE', 'STORE_DIV_MODEL',
    'STORE_MIN_MAX_MODEL', 'STORE_FINAL_ROFF_MODEL', 'STORE_FLOOR_BALANCE',
    'NEXT_4_TTL_BGT_SALE_BGT_Q',
    'SAVE_ID',
    'SAVED_AT', 'SAVED_BY',
]

# Text / date / identity columns — these may stay null/blank. EVERY other column is
# treated as numeric and gets 0 when empty (None / NaN / Inf). Comparison REF*/BGT
# columns aren't listed here, so they are numeric and 0-filled too.
_NON_NUMERIC = {
    'PLAN_DT', 'ST_OP_DATE', 'SAVED_AT',                       # dates
    'ST_CD', 'ST_NM', 'FL', 'STAT', 'STATE', 'SEG', 'MODEL_STATUS',
    'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN',                        # identity
    'MAJ_CAT_ST', 'FINAL_FLR', 'NON_GM_ST_CAT', 'MO_ST_CAT_LIST',
    'HIGH_ROI_CAT', 'BOOK_FOLD_CAT', 'BGT_STR', 'GM_LISTING',
    'DIM_KEY', 'DIM_TYPE', 'BM_INPUT', 'REMARKS', 'SAVED_BY',  # text
}


def _zero_fill(rows):
    """Replace empty numeric cells (None / NaN / Inf) with 0 across all rows.
    Text/date/identity columns (_NON_NUMERIC) and the internal _MONTHLY map are left alone."""
    import math
    for r in rows:
        for k, v in r.items():
            if k in _NON_NUMERIC or k == '_MONTHLY':
                continue
            if v is None or (isinstance(v, float) and (math.isnan(v) or math.isinf(v))):
                r[k] = 0
    return rows


class SPRequest(BaseModel):
    fy: str
    months: List[int]
    plan_dt: Optional[str] = None
    st_cds: Optional[List[str]] = []
    states: Optional[List[str]] = []
    divs: Optional[List[str]] = []
    app_divs: Optional[List[str]] = ['MENS', 'LADIES', 'KIDS']
    direct_save: Optional[bool] = False
    async_job: Optional[bool] = False   # run compute+save in a background job; return a job_id
    job_id: Optional[int] = None        # internal: set when the worker re-enters synchronously
    save_month_wise: Optional[bool] = False   # also write SPACE_PLAN_MONTH_RESULT (heavy: rows × months)
    export_csv: Optional[bool] = False         # return ALL rows as a file (no row cap) instead of JSON
    # Which file. 'xlsx' is the banded workbook; 'csv' is the same columns and values
    # with no formatting — measured ~0.8 min vs ~8.5 min at 202,050 x 167, because the
    # formatting IS the cost. Default stays xlsx so existing callers are unchanged.
    export_fmt: Optional[str] = 'xlsx'
    # Set by /space-plan/export-start only. The job row is created BEFORE the compute so
    # the page has something to poll immediately; this carries it into the run so the
    # writer updates that row instead of opening a second one.
    export_job_id: Optional[int] = None
    preview_limit: Optional[int] = 0
    saved_by: Optional[str] = 'system'
    period: Optional[str] = None        # National Model period (SPACE_PLAN_MIN_MAX.PERIOD)
    plan_month: Optional[str] = None    # which month this run is FOR, e.g. 'JUL-26'. A LABEL only —
                                        # the computation is driven by fy/months/period as before.
                                        # Carried onto SPACE_PLAN_SAVE_LOG so a parked run can be
                                        # reviewed and accepted per month.
    # Bulk-queue provenance: every month one Fixture Core queue run saves carries the same
    # id and start time, stamped into FILTER_JSON so SP Saved Plans can show the run as
    # one batch. Absent on single runs. Labels only — no effect on the compute.
    batch_id: Optional[str] = None
    batch_started_at: Optional[str] = None
    save_name: Optional[str] = None     # optional human name typed alongside the month
    # Comparison references: each {name, entries:[{fy, months:[..]}]}. Shown as
    # extra averaged columns (REF1_*, REF2_*, …) on the preview — not persisted.
    compare_refs: Optional[List[dict]] = []
    # Budget (SALE_BGT_DATA): a FY + month names → BGT_SALE_Q/BGT_SALE_V averaged
    # across those months per store×category, added as two columns.
    bgt_fy:     Optional[str] = None
    bgt_months: Optional[List[str]] = []
    # WHICH TABLE the budget columns read: 'SALE_BGT' (dbo.SALE_BGT_DATA, the uploaded
    # budget - the default and the historical behaviour) or 'MONTH_PLAN'
    # (dbo.MONTH_PLAN_RESULT WO STR finals, newest saved session per FY). None and
    # 'SALE_BGT' are the same thing everywhere, which is what keeps every existing
    # caller and saved config behaving exactly as before. See _bgt_source_sql.
    bgt_source: Optional[str] = None
    # WHICH FEED supplies the LYSP_* measures: 'MTH_REF' (SLV_FCT_MTH_REF's
    # precomputed LYSP_* columns - the default and the historical behaviour) or
    # 'DAY18M' (SLV_ST_MJ_VERTICLE_DAY_18M actuals over the window picked). None and
    # 'MTH_REF' are the same thing everywhere, which is what keeps every existing
    # caller and saved config computing the fixtures it computes now.
    #
    # THE TWO DO NOT MEAN THE SAME MONTH. Under MTH_REF, AUG of 2026-27 reads last
    # August, because the LYSP column of that row IS last year's. Under DAY18M there
    # is no such column - AUG reads August 2026 and a planner wanting last year ticks
    # last year's months. See db-script 382.
    lysp_source: Optional[str] = None
    # 'MONTHS' (MONTHS_JSON against fy, the historical behaviour) or 'DATES', one
    # inclusive start..end window. DATES needs a day grain, so it is honoured only
    # under lysp_source='DAY18M'; anywhere else it falls back to MONTHS.
    # FLOOR MODE. True (default, and every config saved before this existed) = plan
    # floor by floor. False = WITHOUT FLOOR: all real floors collapse to floor '0'
    # using store fix / store area; 'NA' stays 'NA'. See collapse_floors_to_store.
    with_floor: Optional[bool] = True
    lys_mode: Optional[str] = None
    lys_start_dt: Optional[str] = None
    lys_end_dt: Optional[str] = None
    # SNOWFLAKE ONLY. The day table has no MSSQL counterpart - it is loaded from
    # V2RETAIL.SILVER by the Verticle Day 18M page - so the MSSQL engine ignores all
    # four and keeps reading the month reference table, which is what None means.
    # STR CAP references feeding NEXT_4_TTL_BGT_SALE_BGT_Q. When null → use the latest of each.
    strcap_3m_id: Optional[int] = None
    strcap_4m_id: Optional[int] = None
    # The MIN CAP gate on that same column: unless every month it ticks for a season has budget
    # on the row, the column is 0 instead of MAX(A, B).
    # NULL/0 → NO GATE, deliberately unlike strcap_3m_id / strcap_4m_id, where null means "the
    # latest reference of that source". The gate can zero a row's whole allocation (NEXT-4 feeds
    # STR FIX NEXT 4MNTH and then ALGO FIX WITH STR CAP), so it is only ever applied by a
    # reference the caller explicitly names. Absent => the exact pre-MIN-CAP behaviour.
    strcap_mc_id: Optional[int] = None
    # ALGO FIX sources: [{id, pct}, …]. EACH selected reference contributes its own Initial
    # Algo (AutoFix) scaled by its own percentage, and the column takes the LARGEST of them.
    # `id` matches `id` on a compare_refs entry. ANY saved reference may be selected — the
    # caller appends the ones that are not already ticked with hidden=True, so the engine
    # builds their metric blocks without emitting their columns.
    # Empty/absent → fall back to the first BGT-source reference at 100%, the behaviour from
    # before the picker existed. A missing/invalid pct on an entry → 100.
    algo_fix_refs: Optional[List[dict]] = None


def _rows_to_dicts(cursor):
    cols = [col[0] for col in cursor.description]
    return [dict(zip(cols, row)) for row in cursor.fetchall()]


def _ref_cond(entries):
    """SQL OR-condition matching a reference's (fy, months) entries (alias r)."""
    parts = []
    for e in entries or []:
        fy = san_str(str(e.get('fy', '')))
        months = [int(m) for m in (e.get('months') or []) if str(m).strip().lstrip('-').isdigit()]
        if fy and months:
            parts.append(f"(r.FY_YEAR='{fy}' AND r.FY_MONTH IN ({','.join(str(m) for m in months)}))")
    return ' OR '.join(parts) if parts else None


def _ref_fys(entries):
    return sorted({san_str(str(e.get('fy', ''))) for e in (entries or []) if e.get('fy')})


# ── THE BUDGET SOURCE, AS A DROP-IN FROM-CLAUSE ──────────────────────────────
# Mirrors aks_space_plan_compute._bgt_source_sql, in T-SQL. Both alternatives expose
# SALE_BGT_DATA's OWN columns, under its OWN names, in its OWN units —
#
#     ST_CD, MAJ_CAT, FY_YEAR, FY_MONTH (month NAME), SALE_Q, SALE_V
#
# — so every budget read below is the ORIGINAL read with one interpolation changed.
# bgt_q_map, the BGT reference comparison columns (via _ref_cond_named on r.FY_YEAR /
# r.FY_MONTH) and the BGT_SALE_Q/V preview keep their existing SQL, their existing
# month handling through _BGT_MON_FY, and their existing /30*1000 and /30*100000
# scaling. One adapter instead of a source branch per read is also what stops the
# two engines drifting apart.
#
# What the MONTH_PLAN arm reconciles:
#   MONTH   dbo.MONTH_PLAN_RESULT.FY_MONTH is an INT on the CALENDAR, so MONTH_NAME
#           is projected instead and _fymonth_int folds it to fiscal exactly as it
#           does for the budget. Passing the int through would read Sep(9) as fiscal
#           9 = DECEMBER, silently and plausibly.
#   UNITS   SALE_BGT_DATA holds Q in THOUSANDS and V in LAKHS (the callers' own
#           *1000 / *100000 are the proof); MONTH_PLAN_RESULT is raw.
#   SESSION dbo.MONTH_PLAN_RESULT holds EVERY session (8.07M rows over 4 sessions,
#           measured 2026-09-09) — unlike Snowflake there is no VW_MONTH_PLAN_LIVE to
#           lean on, so the newest-saved-session-per-FY pick is done HERE, with the
#           same ROW_NUMBER() ... ORDER BY SAVED_AT DESC, ID DESC that view uses.
#           Without it the average would span every session ever saved.
#
# NOLOCK is absorbed into the expression: a T-SQL table hint cannot be attached to a
# derived table, so the call sites pass their alias in and add no hint of their own.
BGT_SOURCES = ('SALE_BGT', 'MONTH_PLAN')


def _bgt_source(v):
    """Normalise a requested budget source; anything unrecognised -> SALE_BGT.

    Loudly, because an unknown source that read nothing would leave bgt_q_map empty,
    and an empty map fails every MIN CAP season and zeroes NEXT-4 across the estate —
    a plausible-looking answer rather than an error.
    """
    t = str(v or 'SALE_BGT').strip().upper() or 'SALE_BGT'
    if t not in BGT_SOURCES:
        logger.warning('[sp/bgt] unknown bgt_source=%r - using SALE_BGT', v)
        return 'SALE_BGT'
    return t


def _bgt_source_sql(src, alias=''):
    """The table expression a budget read selects FROM. `alias` is placed correctly
    for each arm (T-SQL wants `table alias WITH (NOLOCK)` but `(derived) alias`)."""
    if _bgt_source(src) == 'MONTH_PLAN':
        a = alias or 'bgt_src'          # a derived table MUST be aliased in T-SQL
        return f"""(
                    SELECT mp.ST_CD, mp.MAJ_CAT,
                           mp.FY                         AS FY_YEAR,
                           mp.MONTH_NAME                 AS FY_MONTH,
                           mp.WO_STR_FINAL_Q / 1000.0     AS SALE_Q,
                           mp.WO_STR_FINAL_V / 100000.0   AS SALE_V
                    FROM dbo.MONTH_PLAN_RESULT mp WITH (NOLOCK)
                    JOIN (SELECT SESSION_ID,
                                 ROW_NUMBER() OVER (PARTITION BY LTRIM(RTRIM(FY))
                                                    ORDER BY SAVED_AT DESC, ID DESC) AS RN
                          FROM dbo.MONTH_PLAN_SAVE_LOG WITH (NOLOCK)) live
                      ON live.SESSION_ID = mp.SESSION_ID AND live.RN = 1
                  ) {a}"""
    return f"dbo.SALE_BGT_DATA{(' ' + alias) if alias else ''} WITH (NOLOCK)"


def _ref_cond_named(entries):
    """Like _ref_cond but for tables whose FY_MONTH is a NAME (e.g. SALE_BGT_DATA) — months are quoted (alias r)."""
    parts = []
    for e in entries or []:
        fy = san_str(str(e.get('fy', '')))
        months = [san_str(str(m)) for m in (e.get('months') or []) if str(m).strip()]
        if fy and months:
            mlist = ', '.join(f"'{m}'" for m in months)
            parts.append(f"(r.FY_YEAR='{fy}' AND r.FY_MONTH IN ({mlist}))")
    return ' OR '.join(parts) if parts else None


def _in_list(items, col, prefix='AND'):
    """Build SQL IN clause. Returns empty string if no items."""
    if not items:
        return ''
    quoted = ', '.join(f"'{san_str(s)}'" for s in items)
    return f"{prefix} {col} IN ({quoted})"


def _bulk_insert(rows, saved_at, saved_by, batch_size=1000, table='SPACE_PLAN_RESULT', extra_cols=None, base_cols=None, progress_cb=None):
    """Insert rows into the given result table, resiliently.

    Opens its own connection (so a mid-insert drop never poisons the caller's
    connection), enables fast_executemany, sanitizes NaN/Inf (a common cause of
    the SQL Server TCP reset 10054), reconnects+retries on a dropped link, and
    falls back to row-by-row to skip any individual bad row.
    Returns (total_inserted, failed_count).
    `table` is a sanitized identifier (per-save physical table or the shared one).
    """
    import math
    if not rows:
        return 0, 0
    cols = list(base_cols or SP_COLS) + list(extra_cols or [])   # extra_cols = per-save reference-named columns
    placeholders = ', '.join(['?' for _ in cols])
    col_list = ', '.join(f'[{c}]' for c in cols)
    sql_stmt = f"INSERT INTO dbo.[{table}] ({col_list}) VALUES ({placeholders})"

    def _v(r, c):
        if c == 'SAVED_AT':
            return saved_at
        if c == 'SAVED_BY':
            return saved_by
        val = r.get(c)
        if isinstance(val, bool):
            return 1 if val else 0
        # NaN / Inf -> NULL (SQL Server rejects these and resets the connection)
        if isinstance(val, float) and (math.isnan(val) or math.isinf(val)):
            return None
        return val

    fem_on = [False]

    def _fresh():
        c = get_connection()
        cur = c.cursor()
        try:
            cur.fast_executemany = True
            fem_on[0] = bool(getattr(cur, 'fast_executemany', False))
        except Exception:
            pass
        return c, cur

    conn, cursor = _fresh()
    _ins_t0 = time.time()
    logger.info(f"[sp/save] INSERT START → dbo.[{table}] | rows={len(rows)} cols={len(cols)} "
                f"batch={batch_size} fast_executemany={fem_on[0]}")
    total, failed = 0, 0
    i = 0
    while i < len(rows):
        batch = rows[i:i + batch_size]
        params = [tuple(_v(r, c) for c in cols) for r in batch]
        attempt = 0
        while True:
            try:
                cursor.executemany(sql_stmt, params)
                conn.commit()
                total += len(batch)
                break
            except pyodbc.Error as e:
                attempt += 1
                # Reconnect (the link may have been reset) and either retry the
                # whole batch, or — after a couple of tries — go row-by-row to
                # isolate and skip the offending row(s).
                try:
                    cursor.close(); conn.close()
                except Exception:
                    pass
                conn, cursor = _fresh()
                if attempt <= 2:
                    logger.warning(f"[sp/save] batch @{i} failed ({e.args[0]}); reconnecting, retry {attempt}")
                    continue
                logger.warning(f"[sp/save] batch @{i} still failing; falling back to row-by-row")
                slow = conn.cursor()  # fast_executemany off for per-row isolation
                for p in params:
                    try:
                        slow.execute(sql_stmt, p); conn.commit(); total += 1
                    except pyodbc.Error as e2:
                        failed += 1
                        try: conn.rollback()
                        except Exception: pass
                        if failed <= 5:
                            logger.warning(f"[sp/save] skipped bad row: {e2.args[0]}")
                slow.close()
                break
        i += batch_size
        logger.info(f"[sp/save]   …{table}: {total}/{len(rows)} rows | {time.time() - _ins_t0:.1f}s elapsed")
        if progress_cb:
            try: progress_cb(total)
            except Exception: pass
    logger.info(f"[sp/save] INSERT DONE → dbo.[{table}] | saved={total} failed={failed} "
                f"in {time.time() - _ins_t0:.1f}s")
    cursor.close(); conn.close()
    return total, failed


def _bcp_insert(rows, table, columns, progress_cb=None):
    """FAST path for a REMOTE SQL Server: write a temp TSV, then stream it with the `bcp`
    client utility (reads the file locally, batches rows to the server over the network —
    no server-side file access needed, unlike BULK INSERT). Raises on any failure (bcp
    missing / error) so the caller falls back to executemany.
    `columns` must match the per-save table's physical column order."""
    if not rows:
        return 0
    server   = os.getenv('DB_SERVER')
    database = os.getenv('DB_DATABASE')
    user     = os.getenv('DB_USER')
    pwd      = os.getenv('DB_PASSWORD') or ''
    if not (server and database and user):
        raise RuntimeError('DB_SERVER/DB_DATABASE/DB_USER not set — cannot bcp')

    def fmt(v):
        if v is None:
            return ''                       # empty + -k (keepnulls) → NULL
        if isinstance(v, bool):
            return '1' if v else '0'
        if isinstance(v, float):
            return '' if (math.isnan(v) or math.isinf(v)) else repr(v)
        if isinstance(v, int):
            return str(v)
        if isinstance(v, (datetime, date)):
            return v.strftime('%Y-%m-%d')
        return str(v).replace('\t', ' ').replace('\r', ' ').replace('\n', ' ')

    bulk_dir = os.environ.get('SP_BULK_DIR') or tempfile.gettempdir()
    fd, path = tempfile.mkstemp(suffix='.dat', prefix='sp_save_', dir=bulk_dir)
    os.close(fd)
    _t0 = time.time()
    try:
        with open(path, 'w', encoding='utf-8', newline='') as f:
            for r in rows:
                f.write('\t'.join(fmt(r.get(c)) for c in columns))
                f.write('\r\n')   # bcp treats the '\n' row terminator as CRLF on Windows — match it
        # bcp interprets '\t'/'\n' (backslash escapes) as tab/CRLF terminators.
        cmd = [
            'bcp', f'dbo.[{table}]', 'in', path,
            '-S', server, '-d', database, '-U', user, '-P', pwd,
            '-u',   # ODBC Driver 18: trust server certificate (server uses a self-signed cert)
            '-c', '-C', '65001', '-t', '\\t', '-r', '\\n', '-k', '-b', '50000',
        ]
        logger.info(f"[sp/save] bcp → dbo.[{table}] ({len(rows)} rows) via {server}/{database}")
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
        if res.returncode != 0:
            raise RuntimeError(f"bcp exit {res.returncode}: {((res.stderr or '') + (res.stdout or '')).strip()[:400]}")
        # Verify: bcp can exit 0 yet copy 0 rows on a format/terminator mismatch. Trust the table,
        # not the exit code — if nothing landed, raise so the caller falls back to executemany.
        vconn = get_connection(); vcur = vconn.cursor()
        vcur.execute(f"SELECT COUNT(*) FROM dbo.[{table}]")
        actual = int(vcur.fetchone()[0]); vcur.close(); vconn.close()
        last = (res.stdout or '').strip().splitlines()[-1] if res.stdout else ''
        if actual == 0:
            raise RuntimeError(f"bcp exited 0 but loaded 0 rows (bcp said: {last!r})")
        logger.info(f"[sp/save] bcp DONE → dbo.[{table}] | {actual}/{len(rows)} rows in {time.time() - _t0:.1f}s :: {last}")
        if progress_cb:
            try: progress_cb(actual)
            except Exception: pass
        return actual
    finally:
        try: os.remove(path)
        except Exception: pass


# ── Month-wise result ────────────────────────────────────────────────────────
SPM_COLS = [
    'PLAN_DT', 'FY', 'FY_MONTH', 'MONTH_NAME', 'MONTH_YEAR',
    'ST_CD', 'ST_NM', 'FL', 'STAT', 'STATE', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN',
    'FINAL_FIX', 'FINAL_DISP_QTY', 'MIN_FIX', 'MAX_FIX', 'NAT_MODEL',
    'SALE_Q', 'SALE_V', 'SAVE_ID', 'SAVED_BY', 'SAVED_AT',
]
# FY month (Apr=1 … Mar=12) -> calendar month name
_FY_MONTH_NAME = {1: 'Apr', 2: 'May', 3: 'Jun', 4: 'Jul', 5: 'Aug', 6: 'Sep',
                  7: 'Oct', 8: 'Nov', 9: 'Dec', 10: 'Jan', 11: 'Feb', 12: 'Mar'}


def _save_month_wise(rows, plan_dt, fy, plan_months, st_cds, saved_at, saved_by, save_id=None):
    """Unpivot each category result across the plan months → one row per month,
    carrying the fixture/display plan values + that month's projected sale Q/V.
    Returns rows inserted."""
    import math
    try:
        y1 = int(str(fy).split('-')[0])
    except Exception:
        y1 = None

    def month_year(m):
        nm = _FY_MONTH_NAME.get(m, str(m))
        return nm if y1 is None else f"{nm}-{y1 if m <= 9 else y1 + 1}"

    def cl(v):
        if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
            return None
        return v

    params = []
    for r in rows:
        mon = r.get('_MONTHLY') or {}
        ident = (r.get('ST_CD'), r.get('ST_NM'), r.get('FL'), r.get('STAT'), r.get('STATE'),
                 r.get('SEG'), r.get('DIV'), r.get('SUB_DIV'), r.get('MAJ_CAT'), r.get('SSN'))
        plan = (cl(r.get('FINAL_FIX_ROFF')), cl(r.get('FINAL_DISP_QTY')),
                cl(r.get('MIN_FIX')), cl(r.get('MAX_FIX')), cl(r.get('NAT_MODEL_VAL')))
        for m in plan_months:
            mv = mon.get(m) or {}
            params.append((plan_dt, fy, m, _FY_MONTH_NAME.get(m, str(m)), month_year(m),
                           *ident, *plan, cl(mv.get('MQ', 0)), cl(mv.get('MV', 0)), save_id, saved_by, saved_at))
    if not params:
        return 0

    placeholders = ', '.join(['?'] * len(SPM_COLS))
    sql_stmt = f"INSERT INTO dbo.SPACE_PLAN_MONTH_RESULT ({', '.join(SPM_COLS)}) VALUES ({placeholders})"

    conn = get_connection(); cur = conn.cursor()
    # Append a new version (keyed by SAVE_ID) — do NOT delete prior plan_dt rows.
    try:
        cur.fast_executemany = True
    except Exception:
        pass

    total, i, BATCH = 0, 0, 1000
    while i < len(params):
        chunk = params[i:i + BATCH]
        attempt = 0
        while True:
            try:
                cur.executemany(sql_stmt, chunk); conn.commit(); total += len(chunk); break
            except pyodbc.Error as e:
                attempt += 1
                try: cur.close(); conn.close()
                except Exception: pass
                conn = get_connection(); cur = conn.cursor()
                try: cur.fast_executemany = True
                except Exception: pass
                if attempt <= 2:
                    continue
                slow = conn.cursor()
                for p in chunk:
                    try: slow.execute(sql_stmt, p); conn.commit(); total += 1
                    except pyodbc.Error:
                        try: conn.rollback()
                        except Exception: pass
                slow.close(); break
        i += BATCH
    cur.close(); conn.close()
    return total


# ── Comparison-reference result (child table) ─────────────────────────────────
#   One row per (result row × selected reference). Stores the full REF{n}_* metric
#   set under stable column names, plus which reference it came from.
# Order matches the Fixture Core export exactly (Stk first, then Sale, …).
_SPR_METRICS = [
    'STK_Q', 'STK_V', 'SALE_Q', 'SALE_V', 'GM_V', 'GM_V_PCT', 'REF_GM_V_PCT',
    'FIX', 'REV_AREA', 'FIX_CONT_PCT', 'SALE_CONT_PCT', 'GP_PSF',
    'ST_FLR_GP_PSF', 'AUTOFIX', 'AUTOFIX_FIN', 'AUTOFIX_CONT_PCT',
]
# Readable suffix for per-save reference-named columns, e.g. "FEB-TO-MAY(ACT) GP PSF".
# Labels match the Fixture Core export headers exactly.
_SPR_METRIC_LABEL = {
    'STK_Q': 'Stk Q (avg)', 'STK_V': 'Stk V (avg)', 'SALE_Q': 'Sale Q (avg)', 'SALE_V': 'Sale V (avg)',
    'GM_V': 'GM V (avg)', 'GM_V_PCT': 'GM V%', 'REF_GM_V_PCT': 'Ref GM V%',
    'FIX': 'Fix', 'REV_AREA': 'Rev Area', 'FIX_CONT_PCT': 'Fix Cont%',
    'SALE_CONT_PCT': 'Sale Cont%', 'GP_PSF': 'GP PSF', 'ST_FLR_GP_PSF': 'St Flr GP PSF',
    'AUTOFIX': 'Initial Algo (AutoFix)',
    'AUTOFIX_FIN': 'Algo(FIN) (AutoFix)', 'AUTOFIX_CONT_PCT': 'AutoFix Cont%',
}


#   The four below were nested inside attach_derived_columns until Flr GP PSF ACH% had to be
#   computed in the REFERENCE pass as well (AutoFix now derives from ACH%, and that pass runs
#   BEFORE attach_derived_columns). They only ever read row fields — no closure state — so they
#   lift to module level unchanged, and both passes share one definition rather than two that
#   could drift.
def _book_fold_gate(r):
    """The workbook's BOOK FOLD CAT (col AN) is 'YES' for EVERY category of a book-fold
    store, including categories PRODUCT_MASTER marks 'NO' — and AZ<>BA on exactly the
    same rows. So despite its header it behaves as the STORE flag, which is also what
    the persisted space_plan.py path has always keyed off. Gate on BOOK_FOLD_ST
    (ST_MASTER.BK_FLD_STATUS = 'BOOK-FOLD'), not the category flag."""
    return bool(r.get('BOOK_FOLD_ST'))


def _final_density(r):
    # FINAL DENSITY — ST-MAJCAT col BC:
    #   =IF(AND(ST_AREA < 10000, BOOK FOLD = "YES"), DNSTY BOOK FOLD, DNSTY NRML)
    # It SWITCHES BETWEEN TWO DENSITIES — it never returns 0 (which is what this used to
    # do on the book-fold branch).
    #   DNSTY NRML      = PRODUCT_MASTER.DENSITY_7FT        (the normal density)
    #   DNSTY BOOK FOLD = PRODUCT_MASTER.BOOK_FOLD_DENSITY
    if _num(r.get('ST_AREA')) < 10000 and _book_fold_gate(r):
        return _num(r.get('BOOK_FOLD_DENSITY'))
    return _num(r.get('DENSITY_7FT'))


def _per_fix_stk_psf(r):
    # PER FIX STK-PSF — ST-MAJCAT col BD:
    #   =IFERROR((FINAL DNSTY * NEW ACP) / APF, 0)
    # Uses FINAL DENSITY, not raw Density 7ft.
    apf = _num(r.get('APF'))
    return (_final_density(r) * _num(r.get('ACP'))) / apf if apf else 0


def _min_flr_psf_ach(r):
    psf = _per_fix_stk_psf(r); hroi = (r.get('HIGH_ROI_CAT') or '').strip().upper()
    if hroi in ('FEB TO JUN', 'FEB TO OCT'):
        return 1.10 if psf > 1800 else (1.00 if psf > 1600 else 0.90)
    return 1.20 if psf > 1800 else (1.10 if psf > 1600 else 1.00)


def _ref_flr_gp_psf_ach(r, gp_psf, st_flr_gp_psf):
    """{ref} Flr GP PSF ACH% = GP PSF / MAX(3, St Flr GP PSF x MIN FLR-PSF ACH%).

    The single definition, used by BOTH the reference pass (where AutoFix and Algo(FIN) now
    read it) and the derived pass that emits the displayed column.
    """
    denom = max(3, st_flr_gp_psf * _min_flr_psf_ach(r))
    return (gp_psf / denom) if denom else 0


def _autofix_fin(seg, flr_ach, autofix, fix):
    """Algo(FIN) (AutoFix) — FixtureCore_2026-07-30_AUG-26_V3, one per reference block
    (cols BO / CG / CX), sitting between Initial Algo (AutoFix) and AutoFix Cont%:

        =IF(OR(SEG="GM", SEG="APP"),
            IF(AND(ACH% <= MAX(130%,0), ACH% >= 80%), Fix,
               IFERROR(InitialAlgo / IF(ACH%>130%, 130%, IF(ACH%<80%, 80%, 100%)), Fix)),
            Fix)

    i.e. only GM / APP rows whose Flr GP PSF ACH% falls OUTSIDE 80–130% are re-based:
    the initial AutoFix is divided by the clamped bound (1.30 above the band, 0.80 below).
    Everything else — every other segment, and every in-band row — takes the reference's
    own Fix. MAX(130%,0) is just 130%, and the inner 100% arm is unreachable because the
    outer test already captured that range.

    The band is tested on ACH%, not on Flr GP PSF Cont% — Cont% has been retired. Note the
    two are NOT interchangeable: Cont% is a plain GP PSF / St Flr GP PSF ratio, whereas ACH%
    divides by MAX(3, St Flr GP PSF x MIN FLR-PSF ACH%), so the same 80–130% bounds select a
    different set of rows. That was a deliberate call, not a like-for-like swap.

    The FALLBACK is each block's OWN Fix. V3's BGT block points at a separate `OLD_BGT FIX`
    column instead, but that column is empty on all 2,110 rows and the reference was
    hand-edited rather than drag-filled (its sibling refs shifted a clean 35 columns, that
    one 6 short) — confirmed with the planners as an error, so all three blocks use own-Fix.
    """
    if (seg or '').strip().upper() not in ('GM', 'APP'):
        return fix
    if 0.80 <= flr_ach <= 1.30:
        return fix
    div = 1.30 if flr_ach > 1.30 else 0.80
    try:
        return autofix / div
    except (TypeError, ZeroDivisionError):     # the IFERROR arm
        return fix


def _metrics_for(source):
    """Reference metrics to emit per source. BGT (SALE_BGT_DATA) has no stock, so drop Stk Q/V."""
    if str(source or '').upper() == 'BGT':
        return [m for m in _SPR_METRICS if m not in ('STK_Q', 'STK_V')]
    return _SPR_METRICS

# Curated business columns for the per-save table — EXACTLY the Fixture Core export set
# (no S1/S2/S3 seasons or internal algo columns). Cloned from SPACE_PLAN_RESULT (types preserved).
CURATED_COLS = [
    'PLAN_DT', 'ST_CD', 'ST_NM', 'ST_OP_DATE', 'FL', 'STAT', 'STATE', 'SEG', 'MODEL_STATUS',
    'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN', 'INSTALLED_FIX', 'FL_AREA', 'ST_AREA', 'ST_TTL_FIX', 'APF',
    'MIN_FIX', 'MAX_FIX', 'NAT_MODEL_VAL', 'REV_MIN_FIX_1', 'REV_MAX_FIX_1', 'REV_MIN_FIX_2', 'REV_MAX_FIX_2', 'STORE_DIV_MODEL', 'STORE_MIN_MAX_MODEL', 'STORE_FINAL_ROFF_MODEL',
    'STORE_FLOOR_BALANCE', 'NEXT_4_TTL_BGT_SALE_BGT_Q',
    'DIM_KEY', 'DIM_TYPE', 'ACP', 'ASP', 'DENSITY_7FT', 'ACC_DENSITY', 'MAJ_CAT_ST',
    'NON_GM_ST', 'NON_GM_ST_CAT', 'MO_ST_ONLY', 'MO_ST_CAT_LIST', 'DIMAPUR_MODEL_ST', 'HIGH_ROI_CAT', 'BOOK_FOLD_CAT',
]
# Friendly CSV headers for the curated columns (match the Fixture Core export).
CURATED_HEADERS = {
    'PLAN_DT': 'Plan Date', 'ST_CD': 'Store', 'ST_NM': 'Store Name', 'ST_OP_DATE': 'Opening Date',
    'FL': 'Floor', 'STAT': 'Stat', 'STATE': 'State', 'SEG': 'SEG', 'MODEL_STATUS': 'Model Status',
    'DIV': 'DIV', 'SUB_DIV': 'Sub Div', 'MAJ_CAT': 'MAJ CAT', 'SSN': 'Season',
    'INSTALLED_FIX': 'Installed Fix', 'FL_AREA': 'FL Area', 'ST_AREA': 'ST Area', 'ST_TTL_FIX': 'ST TTL Fix',
    'APF': 'APF', 'MIN_FIX': 'Min Fix', 'MAX_FIX': 'Max Fix', 'NAT_MODEL_VAL': 'INPUT NAT MODEL', 'REV_MIN_FIX_1': 'REV MIN-FIX 1', 'REV_MIN_FIX_2': 'REV MIN-FIX 2',
    'REV_MAX_FIX_1': 'REV MAX-FIX 1', 'REV_MAX_FIX_2': 'REV MAX-FIX 2',
    'STORE_DIV_MODEL': 'ST-FLR FIX', 'STORE_MIN_MAX_MODEL': 'NAT MODEL INT FIX-1',
    'STORE_FINAL_ROFF_MODEL': 'ST-NAT MODEL', 'STORE_FLOOR_BALANCE': 'ST FLR BLNC',
    'NEXT_4_TTL_BGT_SALE_BGT_Q': 'NEXT-4 TTL BGT SALE BGT-Q',
    'DIM_KEY': 'Model Key', 'DIM_TYPE': 'Dim Type', 'ACP': 'ACP', 'ASP': 'ASP',
    'DENSITY_7FT': 'Density 7ft', 'ACC_DENSITY': 'ACC Density', 'MAJ_CAT_ST': 'MAJ CAT ST',
    'NON_GM_ST': 'Non GM Store', 'NON_GM_ST_CAT': 'Non GM ST Cat', 'MO_ST_ONLY': 'MO ST Only',
    'MO_ST_CAT_LIST': 'MO ST Cat List', 'DIMAPUR_MODEL_ST': 'Dimapur Model ST',
    'HIGH_ROI_CAT': 'High ROI Cat', 'BOOK_FOLD_CAT': 'Book Fold Cat',
}

# Columns the Fixture Core downloads leave out. Keyed by CURATED_COLS key for base columns, by
# the derived column's `k` otherwise.
#
# NOW EMPTY, DELIBERATELY: the download carries the FULL grid layout. This used to hold
#   MODEL_STATUS, DIM_KEY, DIM_TYPE  (base — the National-Model match audit trail)
#   'Max Fix REV', 'REV MAX-FIX 2 GM INC'  (derived)
# on the reasoning that the planners' sign-off file did not need them. But the grid reported
# 166 columns while the file carried 159, with nothing naming the gap on screen — so the file
# looked truncated rather than curated, and the three consumers this module promises "can never
# disagree" (grid / download / per-save table) disagreed by exactly this set. Model Key and
# Dim Type in particular are how you check WHICH national-model column a row matched, which is
# the first thing anyone reconciling an export asks.
# Re-add a key here only to drop a column from BOTH downloads on purpose, and say why.
DOWNLOAD_SKIP_COLS = frozenset()

# The same rule for REFERENCE-block metrics, which DOWNLOAD_SKIP_COLS cannot name: their row key
# carries a per-run REF{n} prefix, so they are identified by (reference SOURCE, metric) instead.
#
# ALSO EMPTY NOW. This held ('BGT', 'REF_GM_V_PCT') — the BGT block's "Ref GM V%" — because
# nothing reads it (the BGT margin's fallback reads the LYSP block's Ref GM V%, never its own)
# and beside the BGT "GM V%" it reads as a second, competing margin. It cost one column PER BGT
# reference, so a run with two BGT references lost two more columns than the count above
# suggests. Suppressing a column that is on screen is more confusing than the ambiguity it
# avoided; the header names its reference, so the two are distinguishable in the file.
DOWNLOAD_SKIP_REF_METRICS = frozenset()


# ── Fixture Core column layout ────────────────────────────────────────────────
#   THE definition of column order AND group bands, shared by the grid, the .xlsx downloads
#   and the per-save table, so the three can never disagree. Mirrors the planners'
#   FixtureCore V2 workbook column for column.
#
#   Entries are (band label, [row keys]) in emission order. Band labels are reproduced
#   verbatim from that workbook — including the mixed _ / - separators — because planners
#   read them as fixed part names.
#
#   `_REF_BANDS` is a placeholder replaced at runtime by one band per ticked reference
#   ("REF-{n} {reference name}"). The references sit BETWEEN the store-model block and the
#   STR-CAP block on purpose: ALGO FIX reads the BGT reference's Initial Algo (AutoFix), and
#   each reference's Flr GP PSF ACH% reads MIN FLR-PSF ACH%, so the sheet now reads left to
#   right in the order the calculation actually flows.
#
#   Keys are row keys — a CURATED_COLS name for a base column, the derived column's `k`
#   otherwise. A column ABSENT from this layout is still computed and still persisted to the
#   per-save table; it simply never appears in the grid or a download. That is how the four
#   store-category flags (NON_GM_ST, NON_GM_ST_CAT, MO_ST_ONLY, MO_ST_CAT_LIST) were retired.
_REF_BANDS = '__REF_BANDS__'

FIXTURE_CORE_LAYOUT = [
    ('PART_A ST-HIRY', [
        'PLAN_DT', 'ST_CD', 'ST_NM', 'ST_OP_DATE', 'FL', 'STAT', 'STATE',
    ]),
    ('PART_B PARTPRODUCT HIRY', [
        'SEG', 'MODEL_STATUS', 'DIV', 'REV DIV', 'SUB_DIV', 'REV SUB-DIV', 'MAJ_CAT', 'SSN',
    ]),
    ('PART-C', [
        # The three densities sit right after APF so they read beside the floor size.
        'INSTALLED_FIX', 'FL_AREA', 'ST_AREA', 'ST_TTL_FIX', 'APF',
        'DENSITY_7FT', 'BOOK_FOLD_DENSITY', 'FINAL DENSITY',
        'MIN_FIX', 'MAX_FIX', 'Max Fix REV',
        'ACP', 'ASP', 'PER FIX STK-PSF',
        'MIN FLR-PSF ACH%', 'ACC_DENSITY', 'BOOK-FOLD DENSITY', 'MAJ_CAT_ST', 'BOOK_FOLD_CAT',
        'HIGH_ROI_CAT', 'DIMAPUR_MODEL_ST', 'GM_MIN', 'GM_MAX', 'GM_MIN_DIMAPUR',
        'GM_MAX_DIMAPUR',
    ]),
    ('NAT MODEL', [
        'NAT_MODEL_VAL', 'DIMAPUR_MODEL', 'NAT NEW MODEL', 'NAT MODEL',
        'REV MAX-FIX 2 GM INC',
    ]),
    ('ST-NAT MODEL FITMENT', [
        'REV_MIN_FIX_1', 'REV_MAX_FIX_1', 'REV_MIN_FIX_2', 'REV_MAX_FIX_2', 'STORE_DIV_MODEL',
        'STORE_MIN_MAX_MODEL', 'STORE_FINAL_ROFF_MODEL', 'STORE_FLOOR_BALANCE',
    ]),
    (_REF_BANDS, None),   # one band per ticked reference, injected at runtime
    ('NEXT-4 MNTH ATR CAP', [
        'NEXT_4_TTL_BGT_SALE_BGT_Q', 'STR FIX NEXT 4MNTH', 'ALGO FIX', 'ALGO FIX WITH STR CAP',
        'FIX DEC DUE TO STR CAP',
    ]),
    ('MIN MODEL CONS FITMENT', [
        'MODEL %', 'MIN ST-FITMENT MODEL FIX', 'MIN ST-FITMENT MODEL FIX (R OFF)',
        'MIN ST-FITMENT FIX (WITH MIN)', 'REV-0', 'MIN FIX @ FLR', 'FLR FIX-DIFF', 'REV-1',
        'REV-2', 'FINAL ALGO FIX',
    ]),
    ('B&M INPUT CONS', [
        'B&M INPUT', 'REMARKS', 'ST SUB-DIV BTM UP', 'INPUT ST SUB-DIV BTM UP', 'ALGO-1',
        'ALGO-2', 'INT FIX', 'FINAL ALGO FIX (ROFF)', 'ST-FLR BAL', 'DIM_KEY', 'DIM_TYPE',
    ]),
    # ── Top-up passes + display quantity (ST-MAJCAT GT..IE) ───────────────────────
    #   Appended, so nothing above changes position. The workbook has no merged band over
    #   this region, so these four band names are ours, one per pass.
    #   Several headers repeat across the passes exactly as they do in the sheet — the KEY
    #   carries the P1/P2/P3 suffix, the displayed header does not.
    ('ADD FIX TAGGED', [
        'INITIAL ALGO FIX WITH MAX CAP', 'ALGO FIX WITH STR CAP P1', 'RMN FIX S TO L',
        'SORT A TO Z P1', 'ALGO-4 FIX P1', 'ADD FIX TAGGED', 'ST-FLR BAL P1',
        'FINAL FIX-INT', 'FINAL FIX (R-OFF)', 'FLR BLNC P1', 'BGT STR P1',
    ]),
    ('MIN FIX CONS', [
        'MIN FIX TO BE ALLOT', 'SORT P2', 'ALGO-4 FIX P2', 'TAGGED FIX P2', 'ALGO FIX P2',
        'FINAL FIX P2', 'FLR BLNC P2',
    ]),
    ('REM FIX CONS', [
        'REM FIX TO BE ALLOT', 'SORT A TO Z P3', 'ALGO-4 FIX P3', 'TAGGED FIX P3',
        'ALGO FIX P3', 'FINAL-FIX GM INC', 'FLR BLNC P3',
    ]),
    ('FINAL FIX & DISP', [
        'FINAL FIX WITH INC (PUR)', 'FLR BLNC PUR', 'DIFF', 'INITIAL DISP-Q',
        # V3 cols FA..FD, inserted between INITIAL DISP-Q and BGT STR exactly as the sheet has
        # them. The three months are what BGT STR and DISP% OF NM SALES consume, so showing
        # them makes those two auditable instead of unexplained.
        'BGT_CUR_MNTH_SALE_Q', 'BGT_NEXT_MNTH_SALE_Q', 'BGT_NEXT1_MNTH_SALE_Q', 'BGT FLR ACH%',
        'BGT STR PUR',
        'INITIAL DENSITY CONS%', 'DISP% OF NM SALES', 'FINAL DENSITY CONS%', 'FINAL DISP QTY',
    ]),
]


def _fixture_core_meta(derived_layout):
    """Row key -> (display header, is_numeric) for every column the layout can name."""
    meta = {c: (CURATED_HEADERS.get(c, c), None) for c in CURATED_COLS}
    for lst in (derived_layout.get('after') or {}).values():
        for col in lst:
            meta[col['k']] = (col['h'], bool(col.get('fmt')))
    return meta, (derived_layout.get('ref_ach') or {})


def fixture_core_columns(derived_layout, compare_meta, for_download=False):
    """The Fixture Core column layout resolved for this run — the single ordering used by the
    grid, the .xlsx downloads and the per-save table.

    Returns an ordered list of dicts:
        band   the group-band label this column sits under
        key    the row key to read the value with
        header the display header
        kind   'base'    a CURATED_COLS column (clone its SPACE_PLAN_RESULT type)
               'derived' computed by attach_derived_columns (type from `num`)
               'ref'     a per-reference metric column
        num    True for numeric columns, None for base columns (type comes from the DB)

    `for_download` drops DOWNLOAD_SKIP_COLS and DOWNLOAD_SKIP_REF_METRICS. BOTH ARE NOW
    EMPTY, so the flag is a no-op and every caller — grid, .xlsx, .csv, per-save table —
    gets the identical column list. The plumbing is kept so a column can be dropped from
    the downloads alone again without re-threading it; see those two constants.
    """
    meta, ach = _fixture_core_meta(derived_layout)
    skip = DOWNLOAD_SKIP_COLS if for_download else frozenset()
    out = []
    for label, keys in FIXTURE_CORE_LAYOUT:
        if label == _REF_BANDS:
            for i, c in enumerate((compare_meta or []), start=1):
                # A ride-along reference (chosen only to drive ALGO FIX) is computed but never
                # displayed — it would otherwise add a whole metric band nobody asked for.
                if c.get('hidden'):
                    continue
                nm = (c.get('name') or c.get('key') or 'REF').strip()
                rk = c.get('key')
                band = f'REF-{i} {nm}'
                # OLD_BGT FIX — first column of the BGT block only, ahead of Sale Q (avg),
                # exactly where V3 puts it (col CI). Deliberately EMPTY: nothing computes it
                # yet, so it renders blank and its per-save column stays NULL. Note the header
                # is bare, not prefixed with the reference name like the metrics below it —
                # that is how the sheet has it.
                _src = str(c.get('source') or '').upper()
                if _src == 'BGT':
                    out.append({'band': band, 'key': f'{rk}_OLD_BGT_FIX', 'kind': 'ref',
                                'num': True, 'header': 'OLD_BGT FIX'})
                for m in _metrics_for(c.get('source')):
                    if for_download and (_src, m) in DOWNLOAD_SKIP_REF_METRICS:
                        continue
                    out.append({'band': band, 'key': f'{rk}_{m}', 'kind': 'ref', 'num': True,
                                'header': f'{nm} {_SPR_METRIC_LABEL.get(m, m)}'})
                    if ach.get('suffix') and m == ach.get('after'):
                        out.append({'band': band, 'key': f"{rk}_{ach['suffix']}", 'kind': 'ref',
                                    'num': True,
                                    'header': f"{nm} {ach.get('h', 'Flr GP PSF ACH%')}"})
            continue
        for k in keys:
            if k in skip:
                continue
            h, num = meta.get(k, (k, True))
            out.append({'band': label, 'key': k, 'header': h,
                        'kind': 'base' if k in CURATED_COLS else 'derived', 'num': num})
    # No first-reference copies after FINAL DENSITY in the downloads any more (user, 12-Nov-2026):
    # they carried the REF block's headers and read as a duplicate reference.
    return out


# ── Fixture Core export cache ─────────────────────────────────────────────────
#   A Run Plan returns only the first PREVIEW_ROW_CAP rows to the browser, so "Export" used to
#   re-run the whole compute just to get the rest — minutes of work already done once, and a
#   second independent execution that can disagree with the grid if a master changed or the
#   engine restarted in between. Instead EVERY run writes the full .xlsx to a temp file keyed by
#   the run parameters; the export then just streams that file.
#   Every run, not only capped ones: the browser can't build the banded .xlsx itself (merged
#   cells, frozen panes), so there is now one server-side writer for every download. That also
#   removes the old dual CSV path, where the client-built file and the server-built file each
#   had to be kept in step by hand.
# ── Compute-vs-export arbitration ───────────────────────────────────────────────
# The export workbook is built on a background thread so a run does not wait ~8 minutes
# for it. But BOTH workloads are pure-Python and CPU-bound, so in one process they fight
# over the GIL, and the OS cannot help: a run that overlapped an export build took
# 1,701,899 ms instead of ~226,000 ms — 28 minutes instead of under four.
#
# So the two are arbitrated rather than merely separated. A compute marks the process
# busy; the export writer waits for idle before starting AND re-checks every few thousand
# rows, parking itself while a compute holds the flag. The export loses (it is nobody's
# critical path) and the run gets the interpreter to itself.
_SP_BUSY = 0                       # number of computes currently running
_SP_BUSY_LOCK = threading.Lock()
_SP_IDLE = threading.Event()       # set whenever _SP_BUSY == 0
_SP_IDLE.set()
_EXPORT_BUILD_LOCK = threading.Lock()   # at most ONE export build at a time


class _ComputeBusy:
    """Marks a compute in flight for as long as the request is being served."""

    def __enter__(self):
        global _SP_BUSY
        with _SP_BUSY_LOCK:
            _SP_BUSY += 1
            _SP_IDLE.clear()
        return self

    def __exit__(self, *exc):
        global _SP_BUSY
        with _SP_BUSY_LOCK:
            _SP_BUSY -= 1
            if _SP_BUSY <= 0:
                _SP_BUSY = 0
                _SP_IDLE.set()
        return False


def _park_while_compute_running(max_wait=1800):
    """Block until no compute is running (or max_wait elapses). Called by the export
    writer between row batches, so a run that starts mid-export is not starved."""
    if _SP_IDLE.is_set():
        return
    _SP_IDLE.wait(timeout=max_wait)


# ── Export jobs (SPACE_PLAN_EXPORT_JOB) ─────────────────────────────────────────
# A row per export, written by the thread doing the work and polled by the page. Same
# shape as the save-job tracking above it, on purpose.
#
# The point of putting this in the DATABASE rather than a dict is the requirement it
# serves: the user must see the progress of "his" export from any session. A dict is
# invisible to a second tab, dies on F5, and dies on restart. A row keyed by REQUESTED_BY
# is visible everywhere that user is logged in, and a reload re-attaches to it.
def _create_export_job(run_key, fmt, requested_by, plan_month, total_rows):
    try:
        c = get_connection(); cur = c.cursor()
        cur.execute("""
            INSERT INTO dbo.SPACE_PLAN_EXPORT_JOB
              (RUN_KEY, FMT, STATUS, PHASE, TOTAL_ROWS, WRITTEN_ROWS, PLAN_MONTH,
               REQUESTED_BY, CREATED_AT, UPDATED_AT)
            OUTPUT INSERTED.ID
            VALUES (?, ?, 'running', 'writing', ?, 0, ?, ?, GETDATE(), GETDATE())
        """, (str(run_key)[:200], fmt, int(total_rows or 0), (plan_month or '')[:30],
              (requested_by or 'system')[:100]))
        row = cur.fetchone(); jid = int(row[0]) if row else None
        c.commit(); cur.close(); c.close()
        return jid
    except Exception as _e:
        logger.warning('[sp/export-job] create failed: %s', _e)
        return None


def _update_export_job(job_id, **fields):
    if not job_id or not fields:
        return
    try:
        set_sql = ', '.join(f'{k} = ?' for k in fields)
        c = get_connection(); cur = c.cursor()
        cur.execute(f'UPDATE dbo.SPACE_PLAN_EXPORT_JOB SET {set_sql}, UPDATED_AT = GETDATE() '
                    f'WHERE ID = ?', (*fields.values(), job_id))
        c.commit(); cur.close(); c.close()
    except Exception as _e:
        logger.warning('[sp/export-job] update %s failed: %s', job_id, _e)


def _reap_export_jobs():
    """Mark abandoned jobs as errored. A job is abandoned when its writer died — an
    ml-engine restart mid-write leaves a 'running' row that would otherwise show a stuck
    progress bar forever. Anything running and untouched for 30 minutes qualifies: the
    writer updates every 4,000 rows, so a live job is never that quiet."""
    try:
        c = get_connection(); cur = c.cursor()
        cur.execute("""
            UPDATE dbo.SPACE_PLAN_EXPORT_JOB
               SET STATUS = 'error', PHASE = 'error',
                   MESSAGE = 'abandoned — the ml-engine restarted while writing',
                   UPDATED_AT = GETDATE()
             WHERE STATUS = 'running' AND DATEDIFF(MINUTE, UPDATED_AT, GETDATE()) > 30
        """)
        c.commit(); cur.close(); c.close()
    except Exception as _e:
        logger.warning('[sp/export-job] reap failed: %s', _e)


_EXPORT_CACHE_DIR  = os.path.join(tempfile.gettempdir(), 'sp_fixture_core_export')
_EXPORT_CACHE      = {}      # run_key -> {'path', 'rows', 'cols', 'at'}
_EXPORT_CACHE_KEEP = 3       # most recent N runs kept on disk
_EXPORT_CACHE_TTL  = 6 * 3600


def _strcap_state(by3, by4, vat3, vat4, byMc=None, vatMc=None):
    """Canonical, JSON-safe snapshot of the STR CAP config a run actually loaded.

    Feeds the run-cache key. Hashing the reference IDs alone is not enough: saving a
    reference MERGEs on NAME, so an edited reference keeps its ID and an edited per-month
    VAT (or ×MULT, or a re-ticked month) would hit the cache and silently serve the old
    numbers. Tuple dict keys are flattened to strings because json.dumps rejects non-str
    keys outright — `default=` does not apply to them.
    """
    return {
        '3m':   sorted(f'{s}|{fy}|{m}' for s, lst in (by3 or {}).items() for (fy, m) in lst),
        '4m':   sorted(f'{s}|{fy}|{m}' for s, lst in (by4 or {}).items() for (fy, m) in lst),
        'vat3': sorted(f'{s}|{fy}|{m}={v}' for (s, fy, m), v in (vat3 or {}).items()),
        'vat4': sorted(f'{s}|{fy}|{m}={v}' for (s, fy, m), v in (vat4 or {}).items()),
        # The MIN CAP gate flips whole rows to 0, so it belongs in the key as much as the
        # other two — percents included, since a 0 typed into one box fails that season.
        'mc':   sorted(f'{s}|{fy}|{m}' for s, lst in (byMc or {}).items() for (fy, m) in lst),
        'vatMc': sorted(f'{s}|{fy}|{m}={v}' for (s, fy, m), v in (vatMc or {}).items()),
    }


def _load_strcap(cursor, src, ref_id=None):
    """Resolve one STR CAP reference into (by_ssn, vat_by).

    MODULE LEVEL, not a closure, because the run-cache key needs it too: an Export has to
    know the key BEFORE it decides whether to recompute, and the key hashes the resolved
    STR CAP config (see _strcap_state). Two single-row reads and a JSON parse — milliseconds,
    against the minutes it can now save.
    """
    import json as _json
    # The per-month weight defaults differently per source: the 3M grid's box IS the
    # NEXT-4 A percentage (50), while the 4M and MIN CAP grids' are true no-op weights (100).
    _dv = 50.0 if str(src).upper() == '3M' else 100.0
    by_ssn, vat_by = {}, {}
    try:
        if ref_id:
            cursor.execute(
                "SELECT ENTRIES_JSON FROM dbo.MONTH_PLAN_REF_PERIOD "
                "WHERE ID = ? AND SOURCE = ?", (int(ref_id), src))
        else:
            cursor.execute(
                "SELECT TOP 1 ENTRIES_JSON FROM dbo.MONTH_PLAN_REF_PERIOD "
                "WHERE SOURCE = ? ORDER BY ID DESC", (src,))
        row = cursor.fetchone()
    except Exception as _e:
        logger.warning(f"[sp/strcap] load {src} failed: {_e}")
        row = None
    if row and row[0]:
        try:
            for e in (_json.loads(row[0]) or []):
                ssn = (e.get('ssn') or '').strip()
                fy = e.get('fy')
                if not ssn or not fy:
                    continue
                # The retired `mult` / `pct` season fields are deliberately NOT read. The
                # percentage now lives on each month's own weight below, so a legacy
                # reference resolves at _dv rather than reading mult=4 as 4%.
                _vat = e.get('vat') or {}
                for m in (e.get('months') or []):
                    try:
                        _mi = int(m)
                        by_ssn.setdefault(ssn, []).append((str(fy), _mi))
                    except Exception:
                        continue
                    # Absent / unparseable / negative → 100 (a no-op), which is what
                    # every reference saved before this field existed resolves to.
                    try:
                        _pv = float(_vat.get(str(_mi), _vat.get(_mi, _dv)))
                    except Exception:
                        _pv = _dv
                    if _pv < 0:
                        _pv = _dv
                    # ALWAYS stored, even at the default — the default is no longer a
                    # universal 100, so an omitted entry could not be reconstructed.
                    vat_by[(ssn, str(fy), _mi)] = _pv
        except Exception as _e:
            logger.warning(f"[sp/strcap] parse {src} failed: {_e}")
    return by_ssn, vat_by


def _strcap_state_for(req):
    """The _strcap_state for a request, loaded on its own short-lived connection.

    Returns None if the config cannot be read — the caller must then treat the run key as
    UNKNOWABLE and recompute rather than risk keying on a half-loaded config and serving
    the wrong file. Never guess a key: a wrong hit hands the user someone else's numbers.
    """
    c = None
    try:
        c = get_connection(); cur = c.cursor()
        # _load_strcap returns a 2-tuple. The 4M line used to unpack three names from it,
        # so this raised ValueError on EVERY call and the probe silently returned None —
        # which made _run_key unknowable and forced a full recompute on every export.
        by3, vat3 = _load_strcap(cur, '3M', req.strcap_3m_id)
        by4, vat4 = _load_strcap(cur, '4M', req.strcap_4m_id)
        # NO implicit latest for MC — see strcap_mc_id on the request model.
        by_mc, vat_mc = (_load_strcap(cur, 'MC', req.strcap_mc_id)
                         if req.strcap_mc_id else ({}, {}))
        cur.close()
        return _strcap_state(by3, by4, vat3, vat4, by_mc, vat_mc)
    except Exception as _e:
        logger.warning('[sp/strcap] state probe failed: %s', _e)
        return None
    finally:
        if c is not None:
            try: c.close()
            except Exception: pass


def _run_key(req, strcap_state=None):
    """Stable hash of every request field that changes the computed result. preview_limit is
    included on purpose: a 3-store preview must never satisfy an all-store export."""
    import hashlib, json as _json
    payload = {
        'fy': str(req.fy), 'months': sorted(int(m) for m in (req.months or [])),
        'plan_dt': str(req.plan_dt or ''), 'period': str(req.period or ''),
        'st_cds': sorted(req.st_cds or []), 'states': sorted(req.states or []),
        'divs': sorted(req.divs or []), 'app_divs': sorted(req.app_divs or []),
        'preview_limit': int(req.preview_limit or 0),
        'refs': [[(r or {}).get('name'), (r or {}).get('source'), (r or {}).get('entries')]
                 for r in (req.compare_refs or [])],
        # The resolved config, not just the ids — see _strcap_state.
        'strcap': [req.strcap_3m_id, req.strcap_4m_id, req.strcap_mc_id, strcap_state],
        'bgt': [req.bgt_fy, sorted(req.bgt_months or [])],
    }
    return hashlib.sha1(_json.dumps(payload, sort_keys=True, default=str).encode()).hexdigest()


def _fixture_core_band_spans(cols):
    """[(band_label, first_idx, last_idx)] over an ordered fixture_core_columns() result —
    the merge ranges for the group-band row."""
    spans = []
    for i, c in enumerate(cols):
        if spans and spans[-1][0] == c['band']:
            spans[-1][2] = i
        else:
            spans.append([c['band'], i, i])
    return [(b, a, z) for b, a, z in spans]


def _bgt_month_window(plan_dt):
    """The three months the DISP & DNSTY block runs on, as [(fy, fiscal_month), …].

    The window OPENS ON the plan month — "CURRENT" means the month being planned:

        CURRENT MNTH  = plan month       (Oct-26 for a 2026-10-01 plan)
        NEXT MNTH     = plan month + 1   (Nov-26)
        NEXT+1 MNTH   = plan month + 2   (Dec-26)

    It previously sat one month BEHIND (CURRENT = plan month - 1), on the reasoning that
    density consumption should be measured against a month whose budget had already
    happened — FixtureCore_2026-07-30_AUG-26_V3 bands cols FA..FI as 'JUL-26 DISP & DNSTY
    CONS%' on an Aug-26 plan. That is no longer what the planners want: running OCT must
    read OCT as CURRENT. Shifting the anchor moves all three columns together, so BGT STR
    and DISP% OF NM SALES (which read CURRENT and NEXT via the BGT_M1/M2 aliases) now sit
    on the plan month and the one after it.

    The FY is resolved PER MONTH, not once: a plan in Feb or Mar pushes NEXT / NEXT+1 into
    the following fiscal year, so the three can straddle two FYs. Fiscal months are
    Apr=1 … Mar=12.
    """
    try:
        y, m = int(str(plan_dt)[:4]), int(str(plan_dt)[5:7])
    except (TypeError, ValueError):
        return []
    out = []
    for delta in (0, 1, 2):
        mm = m + delta
        yy = y + (mm - 1) // 12          # floor-divides correctly for mm == 0 and mm == 13
        mm = (mm - 1) % 12 + 1
        fy_start = yy if mm >= 4 else yy - 1
        out.append((f'{fy_start}-{(fy_start + 1) % 100:02d}', (mm - 4) % 12 + 1))
    return out


_MON3_LC = ('jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec')
# Columns exported as dd-mon-yyyy rather than the sortable ISO form. Keep in step with
# DMY_COLS / fmt:'dmy' on the frontend so the file reads like the grid.
_DMY_EXPORT_COLS = frozenset({'ST_OP_DATE'})


def _dmy(v):
    """dd-mon-yyyy, e.g. 02-feb-2026 — the on-screen Opening Date format.

    Accepts a date/datetime from the driver or an already-stringified ISO date. Emitted as
    TEXT, matching how every other date in this writer is already emitted (strftime below);
    a real date cell would be sortable in Excel but its number format cannot lower-case the
    month, so it would read 02-Feb-2026 instead.
    """
    if isinstance(v, (datetime, date)):
        return f'{v.day:02d}-{_MON3_LC[v.month - 1]}-{v.year}'
    s = str(v)
    m = re.match(r'^(\d{4})-(\d{2})-(\d{2})', s)
    if m:
        return f'{m.group(3)}-{_MON3_LC[int(m.group(2)) - 1]}-{m.group(1)}'
    return s


_INF, _NEG_INF = float('inf'), float('-inf')


def _fixture_core_col_plan(cols):
    """Per-COLUMN facts, resolved once. `k == 'PLAN_DT'` and `k in _DMY_EXPORT_COLS` are
    properties of the column, and the cell loop runs ROWS x COLS times — 202,050 x 167 =
    33.7 MILLION on a full export — so evaluating them per cell answered 167 questions
    33.7M times."""
    keys = [c['key'] for c in cols]
    return (keys,
            [k in _DMY_EXPORT_COLS for k in keys],
            [k == 'PLAN_DT' for k in keys],
            list(range(len(keys))))


def _fixture_core_row_values(r, keys, is_dmy, is_plan_dt, col_idx, plan_dt, n):
    """One output row as a list of cell values — THE single definition of what a Fixture
    Core export contains.

    Both writers consume this. The previous CSV export was a second, hand-written copy of
    the header/row walk and drifted from the .xlsx twice before being deleted; the fix for
    that is not "only have one format", it is "only have one walk".

    `None` means an empty cell, which suits both sinks: xlsxwriter's write_row skips a
    None (no XML, so no cell), and csv.writer renders None as an empty field. That is why
    blanks, NaN/Inf and empty strings all collapse to None here rather than being handled
    differently per format.
    """
    out = [None] * n
    get = r.get
    for ci in col_idx:
        v = get(keys[ci])
        if v is None:
            if is_plan_dt[ci]:                  # PLAN_DT falls back to the run's date
                out[ci] = plan_dt
            continue
        t = v.__class__
        if t is float:
            if v == v and v not in (_INF, _NEG_INF):   # NaN != NaN; Inf is not valid xlsx
                out[ci] = v
        elif t is int:
            out[ci] = v
        elif t is str:
            if v != '':
                out[ci] = v
        elif t is bool:
            out[ci] = 1 if v else 0
        else:
            # Decimal (pyodbc DECIMAL), datetime/date, and anything unexpected.
            if is_dmy[ci]:
                v = _dmy(v)                     # 02-feb-2026 — must precede the ISO branch
            elif isinstance(v, (datetime, date)):
                v = v.strftime('%Y-%m-%d')
            out[ci] = v
    return out


def _write_fixture_core_csv(path, result_rows, derived_layout, compare_meta, plan_dt,
                            yield_every=0, progress=None):
    """The FAST export. Same columns, same values, same two header rows as the .xlsx —
    just no formatting, because formatting is the entire cost.

    Measured at the real shape (202,050 rows x 167 cols): .xlsx ~8.5 min, CSV ~0.8 min.
    xlsxwriter spends ~15us per cell building XML and there are 33.7M of them; csv.writer
    does not. utf-8-sig so Excel opens it with the right encoding on a double click.
    """
    cols = fixture_core_columns(derived_layout, compare_meta, for_download=True)
    keys, is_dmy, is_plan_dt, col_idx = _fixture_core_col_plan(cols)
    n = len(keys)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', newline='', encoding='utf-8-sig') as fh:
        w = csv.writer(fh)
        # Row 1: the group bands, each name in the first column of its span (a CSV cannot
        # merge). Row 2: the headers. Same two rows the workbook freezes.
        band_row = [None] * n
        for band, a, z in _fixture_core_band_spans(cols):
            band_row[a] = band
        w.writerow(band_row)
        w.writerow([c['header'] for c in cols])
        writerow = w.writerow
        for i, r in enumerate(result_rows):
            if yield_every and i and i % yield_every == 0:
                _park_while_compute_running()
                if progress:
                    progress(i)
            writerow(_fixture_core_row_values(r, keys, is_dmy, is_plan_dt, col_idx, plan_dt, n))
    return len(result_rows), n


def _write_fixture_core_xlsx(path, result_rows, derived_layout, compare_meta, plan_dt, yield_every=0, progress=None):
    """Write the full Fixture Core export to `path` as .xlsx, in the planners' V2 layout:
    row 1 = merged group bands, row 2 = column headers, data from row 3, frozen at row 2.
    Column order and bands both come from fixture_core_columns(), so the file, the grid and
    the per-save table can never drift apart. Returns (rows, cols)."""
    import xlsxwriter
    cols = fixture_core_columns(derived_layout, compare_meta, for_download=True)

    os.makedirs(os.path.dirname(path), exist_ok=True)
    # constant_memory streams each row straight out instead of holding the sheet in RAM — a
    # 150k-row x 123-col export would otherwise be gigabytes. It requires writing strictly
    # top-to-bottom / left-to-right, which is what we do.
    wb = xlsxwriter.Workbook(path, {'constant_memory': True, 'default_date_format': 'yyyy-mm-dd'})
    ws = wb.add_worksheet(f'FixtureCore_{plan_dt}'[:31])
    f_band = wb.add_format({'bold': True, 'align': 'center', 'valign': 'vcenter',
                            'bg_color': '#DDEBF7', 'border': 1, 'text_wrap': True})
    f_head = wb.add_format({'bold': True, 'align': 'center', 'valign': 'vcenter',
                            'bg_color': '#F2F2F2', 'border': 1, 'text_wrap': True})

    for band, a, z in _fixture_core_band_spans(cols):
        if z > a:
            ws.merge_range(0, a, 0, z, band, f_band)
        else:
            ws.write(0, a, band, f_band)
    for i, c in enumerate(cols):
        ws.write(1, i, c['header'], f_head)
    ws.freeze_panes(2, 0)
    ws.set_row(0, 30)
    ws.set_row(1, 42)

    keys, col_is_dmy, col_is_plan_dt, col_idx = _fixture_core_col_plan(cols)
    n = len(keys)
    # Both formats walk the rows through _fixture_core_row_values, so a change to what an
    # export contains lands in both by construction. write_row skips None cells, which is
    # how blanks stay blank rather than becoming empty strings.
    write_row = ws.write_row
    for ri, r in enumerate(result_rows, start=2):
        # Yield to any compute that started since this build began. 4,000 rows is ~1s of
        # writing, so a run waits at most that long for the export to step aside.
        if yield_every and ri % yield_every == 0:
            _park_while_compute_running()
            if progress:
                progress(ri - 2)          # rows written so far (data starts at sheet row 2)
        write_row(ri, 0, _fixture_core_row_values(r, keys, col_is_dmy, col_is_plan_dt,
                                                  col_idx, plan_dt, n))
    wb.close()
    return len(result_rows), len(cols)


def _export_cache_put(key, result_rows, derived_layout, compare_meta, plan_dt,
                      writer=None, ext='xlsx', requested_by=None, plan_month=None,
                      track=True, job_id=None):
    """Build + register the export file for this run. Never raises — a cache failure must not
    fail the run; the export just falls back to recomputing.

    NOTE: `job_id` is the caller's row and must NOT be reset here. A `job_id = None` on this
    line shadowed the parameter, which made the `if job_id:` branch below unreachable: an
    async export's row was never adopted, so it sat at PHASE='computing' until the 30-minute
    reaper marked it 'abandoned', while `elif track:` quietly opened a SECOND row that got
    the file. That is why one export produced two entries in the job strip.
    """
    try:
        # Wait for the run that queued this to finish before touching the CPU, then hold a
        # lock so two queued builds cannot overlap each other either.
        _park_while_compute_running()
        if not _EXPORT_BUILD_LOCK.acquire(timeout=1800):
            logger.warning('[sp/export-cache] another build is still running — skipped; '
                           'Export will build on demand')
            return
        t0 = time.time()
        # The job row exists only once the writer is actually about to start — after the
        # park above — so a queued build does not show 0% for minutes while it waits.
        if job_id:
            # An async export: the row already exists and has been sitting at
            # PHASE='computing' while the plan recomputed. Flip it to the write phase and
            # give it a denominator, so the bar stops being empty.
            _update_export_job(job_id, PHASE='writing', STATUS='running',
                               TOTAL_ROWS=len(result_rows), WRITTEN_ROWS=0,
                               RUN_KEY=str(key)[:200], FMT=ext)
        elif track:
            job_id = _create_export_job(key, ext, requested_by, plan_month, len(result_rows))
        # A UNIQUE filename per write, not f"{key}.xlsx". The key is a hash of the run
        # parameters, so re-running the same setup reused one path — and on Windows a
        # previous download still open in Excel holds a lock on it, so the write died with
        # "Permission denied" AFTER spending four minutes building the workbook. A fresh
        # name cannot collide with a locked one; eviction below removes the old file and
        # already tolerates a failed remove.
        path = os.path.join(_EXPORT_CACHE_DIR, f"{key}.{os.getpid()}.{int(time.time())}.{ext}")
        rows, cols = (writer or _write_fixture_core_xlsx)(
            path, result_rows, derived_layout, compare_meta, plan_dt, yield_every=4000,
            progress=(lambda n: _update_export_job(job_id, WRITTEN_ROWS=int(n))) if job_id else None)
        if job_id:
            _update_export_job(job_id, STATUS='done', PHASE='done', WRITTEN_ROWS=rows,
                               FILE_PATH=path[:400],
                               FILE_BYTES=(os.path.getsize(path) if os.path.exists(path) else None))
        _EXPORT_CACHE[key] = {'path': path, 'rows': rows, 'cols': cols, 'at': time.time()}
        logger.info("[sp/export-cache] wrote %s rows x %s cols in %.1fs -> %s",
                    f"{rows:,}", cols, time.time() - t0, path)
        # Evict all but the newest _EXPORT_CACHE_KEEP entries.
        live = set()
        for k, v in sorted(_EXPORT_CACHE.items(), key=lambda kv: kv[1]['at'],
                           reverse=True)[_EXPORT_CACHE_KEEP:]:
            _EXPORT_CACHE.pop(k, None)
            try: os.remove(v['path'])
            except Exception: pass
        live = {v['path'] for v in _EXPORT_CACHE.values()}
        # ORPHAN SWEEP. The eviction above only knows files this PROCESS registered, and
        # _EXPORT_CACHE is in-memory — so every ml-engine restart abandoned its files
        # permanently. The temp dir had reached ~1.1 GB, including two ~140 MB workbooks
        # from a fortnight earlier. Anything past the TTL and not currently registered is
        # unreachable by definition, so it goes. Excel's own '~$' lock files are left
        # alone: they belong to a workbook someone still has open.
        cutoff = time.time() - _EXPORT_CACHE_TTL
        try:
            for fn in os.listdir(_EXPORT_CACHE_DIR):
                if fn.startswith('~$') or not fn.endswith(('.xlsx', '.csv')):
                    continue
                fp = os.path.join(_EXPORT_CACHE_DIR, fn)
                if fp in live:
                    continue
                try:
                    if os.path.getmtime(fp) < cutoff:
                        os.remove(fp)
                except Exception:
                    pass    # locked or already gone — a leaked file is not worth failing over
        except Exception:
            pass
    except Exception as e:
        logger.warning("[sp/export-cache] write failed (non-fatal, export will recompute): %s", e)
        _update_export_job(job_id, STATUS='error', PHASE='error', MESSAGE=str(e)[:1000])
    finally:
        try: _EXPORT_BUILD_LOCK.release()
        except RuntimeError: pass       # never acquired (timed out above)


def _export_cache_get(key):
    """Return the cache entry if it is present, fresh and on disk, else None.

    FALLS BACK TO DISK, which is the whole point. _EXPORT_CACHE is an in-process dict, so
    every ml-engine restart used to abandon perfectly good workbooks that were still
    sitting in the temp dir — and because Export is the /execute endpoint with a flag, a
    miss does not just rebuild the file, it RE-RUNS THE ENTIRE PLAN first (minutes) and
    only then spends another few minutes writing the sheet. Losing a dict was therefore
    costing a full recompute.

    The filename embeds the run key, so the file itself is the durable registry. Both
    naming generations are matched: the current "{key}.{pid}.{ts}.xlsx" and the older
    "{key}.xlsx". Newest mtime wins; anything past the TTL is ignored and left for the
    sweep in _export_cache_put.
    """
    e = _EXPORT_CACHE.get(key)
    if e and (time.time() - e['at']) <= _EXPORT_CACHE_TTL and os.path.exists(e['path']):
        return e
    if e:
        _EXPORT_CACHE.pop(key, None)

    # Not in memory (or stale) — look for the file on disk before giving up.
    try:
        newest, newest_at = None, 0.0
        for fn in os.listdir(_EXPORT_CACHE_DIR):
            if fn.startswith('~$') or not fn.endswith(('.xlsx', '.csv')):
                continue
            # The key is the prefix. A '.csv' key already carries its own '.csv' suffix, so
            # an xlsx key must not adopt the CSV file that shares its run parameters.
            if not (fn == f'{key}.xlsx' or fn.startswith(f'{key}.')):
                continue
            if key.endswith('.csv') != fn.endswith('.csv'):
                continue
            fp = os.path.join(_EXPORT_CACHE_DIR, fn)
            try:
                at = os.path.getmtime(fp)
            except OSError:
                continue
            if at > newest_at:
                newest, newest_at = fp, at
        if newest and (time.time() - newest_at) <= _EXPORT_CACHE_TTL:
            # Row/column counts are not recoverable from the file, and nothing needs them
            # except the log line — the response only streams the path.
            entry = {'path': newest, 'rows': 0, 'cols': 0, 'at': newest_at}
            _EXPORT_CACHE[key] = entry
            logger.info('[sp/export-cache] adopted %s from disk (registry was empty — '
                        'no recompute needed)', newest)
            return entry
    except Exception as _e:
        logger.warning('[sp/export-cache] disk lookup failed (%s) — will rebuild', _e)
    return None


# ── Last-run snapshot ─────────────────────────────────────────────────────────
#   Opening Fixture Core used to show an empty state until you re-ran the plan. Each run now
#   also writes its response payload (the capped rows + reference meta + derived layout) to a
#   per-user file, so the page can restore exactly the grid you last looked at without
#   recomputing anything. Written to disk, not held in memory — the payload is tens of MB.
_LAST_RUN_DIR = os.path.join(tempfile.gettempdir(), 'sp_fixture_core_last')


def _json_default(o):
    """json.dump fallback for the types pyodbc hands back. Kept tiny and only hit for
    non-standard values, so writing the snapshot stays fast on 5,000-row payloads."""
    from decimal import Decimal
    if isinstance(o, Decimal):
        return float(o)
    if isinstance(o, (datetime, date)):
        return o.isoformat()
    return str(o)


def _last_run_path(user):
    safe = re.sub(r'[^0-9A-Za-z_.-]+', '_', str(user or 'system'))[:64] or 'system'
    return os.path.join(_LAST_RUN_DIR, f"{safe}.json")


def _last_run_put(user, payload):
    """Persist this run's response so the page can restore it. Never raises."""
    try:
        import json as _json
        t0 = time.time()
        path = _last_run_path(user)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as fh:
            _json.dump(payload, fh, default=_json_default)
        os.replace(tmp, path)      # atomic: a concurrent read never sees a half-written file
        logger.info("[sp/last-run] saved %s rows for %r in %.1fs (%.1f MB)",
                    f"{len(payload.get('rows') or []):,}", user, time.time() - t0,
                    os.path.getsize(path) / 1048576)
    except Exception as e:
        logger.warning("[sp/last-run] save failed (non-fatal): %s", e)


@router.get('/space-plan/last-run')
def space_plan_last_run(user: str = 'system'):
    """Return the payload of this user's most recent Fixture Core run, or ok=False if there
    isn't one. Streams the file straight through — no recompute, no DB access."""
    path = _last_run_path(user)
    if not os.path.exists(path):
        return {'ok': False, 'reason': 'no previous run'}
    try:
        return FileResponse(path, media_type='application/json')
    except Exception as e:
        logger.warning("[sp/last-run] read failed: %s", e)
        return {'ok': False, 'reason': 'unreadable'}


def attach_derived_columns(result_rows, compare_meta):
    """Compute the FixtureCore export-derived columns (planner's Excel chain, static)
    and ATTACH them to every row under stable keys, so the CSV export AND the on-screen
    grid render an identical set. Returns a JSON-serializable `layout` describing where
    each group is inserted (so the grid can mirror the export column order).

    Anchors: after 'Max Fix' (GM/model group), after 'Density 7ft' & 'ACC Density'
    (density group), after 'NEXT-4 TTL BGT SALE BGT-Q' (the 23-col fitment chain), and
    after each reference's 'St Flr GP PSF' (per-reference 'Flr GP PSF ACH%')."""
    def _fnum(x):
        try: return float(x or 0)
        except Exception: return 0.0

    def _model_pct(r):
        """MODEL % — the model-consumption share used to size the fitment minimum.
        The planner's workbook types this cell by hand; we source it from the engine's
        MODEL_PCT / MODEL_CONS_PCT instead (SPACE_PLAN_MODEL_CONS per ST_CD x SSN,
        master default 0.5). Only fall back to that default when BOTH keys are absent
        from the row — a real 0 in the master must stay 0, not become 0.5.

        UPC STORES ARE 100%. A store still under construction has no trading history for a
        consumption share to be measured from, so it is fitted to the FULL model rather than
        a fraction of it. STAT comes from ST_MASTER.STATUS (OLD / NEW / UPC — 258 stores are
        UPC today) and is carried on every row by the compute.

        MIRRORS the override in space_plan.py, which sets model_cons = 1.0 for UPC at the one
        point it is resolved — so MODEL_PCT already arrives as 1.0 and this branch is normally
        redundant. It is kept because this function also runs over rows re-read from a SAVED
        result, and because a silent disagreement between the two would be far harder to spot
        than a duplicated rule. Change both together.
        """
        if (r.get('STAT') or '').strip().upper() == 'UPC':
            return 1.0
        for k in ('MODEL_PCT', 'MODEL_CONS_PCT'):
            if r.get(k) is not None:
                return _fnum(r.get(k))
        return 0.5

    def _roff_step(v, min_fix):
        if v == 0: return 0
        if v < 0.125: return min_fix
        if v < 0.25:  return math.floor(v / 0.125 + 0.5) * 0.125
        if v < 0.50:  return math.floor(v / 0.25 + 0.5) * 0.25
        if v < 3:     return math.floor(v / 0.50 + 0.5) * 0.50
        return math.floor(v + 0.5)

    # ALGO FIX SOURCES. The caller may select ANY saved references (algo_fix_refs), each with
    # its own percentage; the route marked them algo_fix=True. The column is the LARGEST of
    # their scaled AutoFix figures, so adding a reference can only raise ALGO FIX, never
    # lower it. With nothing selected this falls back to the first BGT-source reference at
    # 100% — the behaviour before the picker existed, so old saved setups are unmoved.
    _algo_srcs = []
    for _c in (compare_meta or []):
        if not _c.get('algo_fix'):
            continue
        try:
            _p = float(_c.get('algo_pct', 100.0))
        except (TypeError, ValueError):
            _p = 100.0
        _algo_srcs.append((_c.get('key'), _p))
    # The BGT-source reference in its OWN right. Distinct from the ALGO FIX selection above:
    # BGT STR, DISP% OF NM SALES and FINAL DENSITY read this block's Sale-Q / GM-V / floor PSF
    # regardless of which references were chosen to drive ALGO FIX.
    _bgt_meta = next((c for c in (compare_meta or [])
                      if str(c.get('source') or '').upper() == 'BGT'), None)
    _bgt_key = _bgt_meta.get('key') if _bgt_meta else None
    if not _algo_srcs and _bgt_key:
        _algo_srcs = [(_bgt_key, 100.0)]

    def _rev_div_subdiv(r):
        """REV DIV / REV SUB-DIV — the planner's revised planning hierarchy
        (ST-MAJCAT cols J & L of the ST MAJ MODEL FIX workbook):
            REV DIV     =IF(SEG="GM", IF(DIV="LS", DIV, SEG), DIV)
            REV SUB-DIV =IF(SEG="GM", IF(DIV="LS", DIV, SEG), SUB_DIV)
        APP keeps its real DIV x SUB-DIV granularity; GM collapses into a single
        'GM' planning bucket, except DIV='LS' which is carved out and planned as
        its own division at both levels."""
        div = r.get('DIV') or ''
        sub = r.get('SUB_DIV') or ''
        seg = r.get('SEG') or ''
        if seg.strip().upper() != 'GM':
            return div, sub
        rev = div if div.strip().upper() == 'LS' else seg
        return rev, rev

    def _max_fix_rev(r):
        gm_max = _fnum(r.get('GM_MAX')); gm_max_dim = _fnum(r.get('GM_MAX_DIMAPUR')); dim = _fnum(r.get('DIMAPUR_MODEL_ST'))
        if gm_max_dim > 0 and dim != 0: return max(gm_max_dim, gm_max)
        return gm_max if gm_max > 0 else _fnum(r.get('MAX_FIX'))

    def _nat_new_model(r):
        # Mirrors _adj_nat_model in space_plan.py — including the > 0 guard, without which a
        # Dimapur store's GM rows get a zero model (see the note there).
        if (r.get('SEG') or '').strip().upper() == 'GM' and _fnum(r.get('DIMAPUR_MODEL_ST')) != 0:
            _dm = _fnum(r.get('DIMAPUR_MODEL'))
            if _dm > 0:
                return _dm
        return _fnum(r.get('NAT_MODEL_VAL'))

    def _nat_model_new(r):
        if (r.get('FL') or '').strip().upper() == 'NA': return 0
        if (r.get('DIV') or '').strip().upper() == 'KIDS' and (r.get('SSN') or '').strip().upper() == 'W': return 0
        return _nat_new_model(r)

    def _grp(d, k, a): d[k] = d.get(k, 0) + a

    # Pass 1 — row-level values (through REV-0) + Max-Fix/density groups + Σ store×floor of WITH-MIN
    _flr_withmin = {}
    for r in result_rows:
        seg = (r.get('SEG') or '').strip().upper()
        dens = _fnum(r.get('DENSITY_7FT')); next4 = _fnum(r.get('NEXT_4_TTL_BGT_SALE_BGT_Q'))
        srm = _fnum(r.get('STORE_FINAL_ROFF_MODEL')); rev_min1 = _fnum(r.get('REV_MIN_FIX_1'))
        rev_max1 = _fnum(r.get('REV_MAX_FIX_1')); min_fix = _fnum(r.get('MIN_FIX'))
        bgt_af = max((_fnum(r.get(f'{_k}_AUTOFIX')) * (_p / 100.0)
                      for _k, _p in _algo_srcs), default=0.0)
        str_fix = (next4 * 1000) / dens if dens else 0
        algo_fix = max(bgt_af, 0)
        algo_strcap = algo_fix if seg == 'GM' else min(str_fix, algo_fix)
        model_pct = _model_pct(r)                                   # MODEL % = model-consumption share
        min_fit_model = srm * model_pct
        min_fit_model_off = _roff_step(min_fit_model, min_fix)
        # MIN ST-FITMENT FIX (WITH MIN) — ST-MAJCAT col FY:
        #   =MAX( IF(FINAL ST-MODEL FIX = 0, 0, MAX(REV MIN-FIX 1, MIN ST-FITMENT MODEL FIX)), 0 )
        # Two things to keep right, both previously wrong:
        #   * MAX, not MIN — this is the fitment FLOOR, so it takes whichever of the national
        #     minimum and the model-consumption need is LARGER.
        #   * the UNROUNDED fitment figure (min_fit_model), not the round-stepped one. The
        #     (R OFF) column is display-only in the workbook and is not an input to FY.
        min_fit_with_min = 0 if srm == 0 else max(max(rev_min1, min_fit_model), 0)
        # REV-0 — ST-MAJCAT col FZ:
        #   CI>0 : =MAX( WITH MIN, MIN( REV MAX-FIX 1,
        #                               MAX( REV MIN-FIX 1 x f, WITH MIN, ALGO FIX WITH STR CAP ) ) )
        #          f = 1 when SEG="GM" AND ST_AREA >= 13000, else 0.5
        #   CI=0 : =ALGO FIX WITH STR CAP
        # The workbook applies MIN(REV MAX-FIX 1, ...) unconditionally — a zero cap really does
        # clamp to 0 there, after which the outer MAX(WITH MIN, ...) restores the floor. Do NOT
        # reintroduce a "treat 0 as no cap" guard; the literal form reproduces the workbook on
        # every row. (Was: a hardcoded 1-fixture floor on the model branch, the f-factor keyed
        # off ST_TTL_FIX>300 on the wrong branch, and the no-model branch running the model
        # branch's expression.)
        if srm > 0:
            fac = 1.0 if (seg == 'GM' and _fnum(r.get('ST_AREA')) >= 13000) else 0.5
            rev0 = max(min_fit_with_min,
                       min(rev_max1, max(rev_min1 * fac, min_fit_with_min, algo_strcap)))
        else:
            rev0 = algo_strcap
        r['STR FIX NEXT 4MNTH'] = str_fix; r['ALGO FIX'] = algo_fix
        r['ALGO FIX WITH STR CAP'] = algo_strcap; r['FIX DEC DUE TO STR CAP'] = algo_fix - algo_strcap
        r['MODEL %'] = model_pct; r['MIN ST-FITMENT MODEL FIX'] = min_fit_model
        r['MIN ST-FITMENT MODEL FIX (R OFF)'] = min_fit_model_off
        r['MIN ST-FITMENT FIX (WITH MIN)'] = min_fit_with_min; r['REV-0'] = rev0
        r['Max Fix REV'] = _max_fix_rev(r); r['NAT NEW MODEL'] = _nat_new_model(r)
        r['NAT MODEL'] = _nat_model_new(r)
        r['REV MAX-FIX 2 GM INC'] = max(_fnum(r.get('GM_MAX_DIMAPUR')), _fnum(r.get('GM_MAX')), _max_fix_rev(r))
        r['FINAL DENSITY'] = _final_density(r); r['PER FIX STK-PSF'] = _per_fix_stk_psf(r)
        r['MIN FLR-PSF ACH%'] = _min_flr_psf_ach(r); r['BOOK-FOLD DENSITY'] = ''
        r['REV DIV'], r['REV SUB-DIV'] = _rev_div_subdiv(r)
        _grp(_flr_withmin, (r.get('ST_CD'), r.get('FL')), _fnum(min_fit_with_min))

    # Pass 2 — MIN FIX @ FLR / FLR FIX-DIFF + REV-1 + Σ store×floor of REV-1
    _flr_rev1 = {}
    for r in result_rows:
        key = (r.get('ST_CD'), r.get('FL')); min_at_flr = _flr_withmin.get(key, 0)
        r['MIN FIX @ FLR'] = min_at_flr; r['FLR FIX-DIFF'] = _fnum(r.get('INSTALLED_FIX')) - min_at_flr
        rev1 = max(_fnum(r.get('REV-0')) - _fnum(r.get('MIN ST-FITMENT FIX (WITH MIN)')), 0)
        r['REV-1'] = rev1; _grp(_flr_rev1, key, rev1)

    # Pass 3 — REV-2, FINAL ALGO FIX, B&M INPUT / REMARKS + Σ store×floor×DIV of FINAL ALGO FIX
    _flrdiv_final = {}
    for r in result_rows:
        key = (r.get('ST_CD'), r.get('FL')); rev1_sum = _flr_rev1.get(key, 0); withmin_sum = _flr_withmin.get(key, 0)
        share = (r['REV-1'] / rev1_sum) if rev1_sum else 0
        capacity = max(min(_fnum(r.get('INSTALLED_FIX')) - withmin_sum, rev1_sum), 0)
        r['REV-2'] = share * capacity
        # FINAL ALGO FIX — ST-MAJCAT col GE (labelled REV-3 there; the workbook's own
        # "FINAL ALGO FIX" column GF is just =+GE, so this is the same value):
        #   CI>0 : =MIN( REV MAX-FIX 1, WITH MIN + REV-2 )
        #   CI=0 : =MAX( REV-2, 0 )
        # WITH MIN is ADDED to the redistributed share — the fitment floor is kept on top of
        # REV-2, then capped by REV MAX-FIX 1. (Was: MIN(REV MIN-FIX 1, REV-2, REV-0) — the
        # wrong cap column, WITH MIN never added back, REV-0 spuriously in the MIN, and a
        # hard 0 on the no-model branch.)
        srm = _fnum(r.get('STORE_FINAL_ROFF_MODEL')); rev_max1 = _fnum(r.get('REV_MAX_FIX_1'))
        with_min = _fnum(r.get('MIN ST-FITMENT FIX (WITH MIN)'))
        r['FINAL ALGO FIX'] = (min(rev_max1, with_min + r['REV-2']) if srm > 0
                               else max(r['REV-2'], 0))
        r['B&M INPUT'] = ''; r['REMARKS'] = ''
        _grp(_flrdiv_final, (r.get('ST_CD'), r.get('FL'), r.get('DIV')), r['FINAL ALGO FIX'])

    # Pass 4 — ST SUB-DIV BTM UP / INPUT variant / ALGO-1 + Σ store×floor×DIV of ALGO-1 & B&M INPUT
    _flrdiv_algo1 = {}; _flrdiv_bm = {}
    for r in result_rows:
        dkey = (r.get('ST_CD'), r.get('FL'), r.get('DIV')); btm = _flrdiv_final.get(dkey, 0)
        r['ST SUB-DIV BTM UP'] = btm
        r['INPUT ST SUB-DIV BTM UP'] = 0 if (r.get('DIV') or '').strip().upper() == 'NA' else btm
        bm = _fnum(r.get('B&M INPUT'))
        r['ALGO-1'] = 0 if bm > 0 else max(_fnum(r.get('FINAL ALGO FIX')) - bm, 0)
        _grp(_flrdiv_algo1, dkey, r['ALGO-1']); _grp(_flrdiv_bm, dkey, bm)

    # Pass 5 — ALGO-2, INT FIX, FINAL ALGO FIX (round-step of INT FIX) + Σ store×floor of that
    _flr_final2 = {}
    for r in result_rows:
        dkey = (r.get('ST_CD'), r.get('FL'), r.get('DIV'))
        algo1_sum = _flrdiv_algo1.get(dkey, 0); bm_sum = _flrdiv_bm.get(dkey, 0)
        share = (r['ALGO-1'] / algo1_sum) if algo1_sum else 0
        r['ALGO-2'] = share * max(r['ST SUB-DIV BTM UP'] - bm_sum, 0)
        r['INT FIX'] = _fnum(r.get('B&M INPUT')) + r['ALGO-2']
        r['FINAL ALGO FIX (ROFF)'] = _roff_step(r['INT FIX'], _fnum(r.get('MIN_FIX')))
        _grp(_flr_final2, (r.get('ST_CD'), r.get('FL')), r['FINAL ALGO FIX (ROFF)'])

    # Pass 6 — ST-FLR BAL
    for r in result_rows:
        r['ST-FLR BAL'] = _fnum(r.get('INSTALLED_FIX')) - _flr_final2.get((r.get('ST_CD'), r.get('FL')), 0)

    # ══ Passes 7-9 — sequential greedy top-ups (ST-MAJCAT cols GT..HT) ═══════════
    #   Three passes of identical shape: order each store x floor by how little the row still
    #   needs, then hand fixtures out cumulatively for as long as the floor's leftover balance
    #   lasts. The row that straddles the limit takes the remainder; every row after it gets 0.
    #   "Serve the cheapest asks first" — small categories all get satisfied and the big ones
    #   absorb the shortfall.
    #
    #   This is the FIRST order-dependent stage in the engine. Everything above is sums and
    #   proportional shares, which are order-free; a running cumulative is not. The workbook
    #   gets its order from a manual two-level sort (its "SORT S TO L" on the demand column,
    #   then "SORT A TO Z" re-grouping on ST_CD & FL); we sort explicitly on
    #   (demand asc, MAJ_CAT A-Z) so a run is reproducible — Excel leaves equal-demand ties to
    #   whatever order the rows happened to arrive in, which is not something to inherit.
    _wb_roff       = wb_roff_step      # the top-up rounding ladder (not _roff_step)
    _flr_installed = flr_installed     # workbook Y — Installed Fix, 0 on the NA floor

    _flr_groups = {}
    for r in result_rows:
        _flr_groups.setdefault((r.get('ST_CD'), r.get('FL')), []).append(r)

    def _greedy_topup(demand_k, balance_k, cum_k, tag_k):
        greedy_topup(_flr_groups.values(), demand_k, balance_k, cum_k, tag_k)

    def _regroup_sum(key):
        """Store x floor sum of `key`."""
        out = {}
        for r in result_rows:
            k = (r.get('ST_CD'), r.get('FL'))
            out[k] = out.get(k, 0) + _fnum(r.get(key))
        return out

    # ── Pass 7 (GT..HD) — spare-capacity top-up ────────────────────────────────
    for r in result_rows:
        seg = (r.get('SEG') or '').strip().upper()
        bm  = _fnum(r.get('B&M INPUT'))
        # 135% headroom only for large APP stores; MAX(,pct) in the workbook is just pct.
        cap = (1.35 if (seg == 'APP' and _fnum(r.get('ST_AREA')) >= 13500) else 1.0) \
            * _fnum(r.get('REV_MAX_FIX_1'))
        want = max(_fnum(r.get('FINAL ALGO FIX (ROFF)')), 0 if bm > 0 else _fnum(r.get('ALGO FIX')), bm)
        r['INITIAL ALGO FIX WITH MAX CAP'] = min(cap, want)
        # KEY IS SUFFIXED, HEADER IS NOT. The workbook really does carry this header twice
        # (ST-MAJCAT cols 170 and 201) with different formulas: col 170 caps the RAW algo ask
        # in pass 1, this one re-caps the post-reconciliation ask. Writing both to one key let
        # pass 7 silently overwrite pass 1, so the NEXT-4 band displayed THIS value while its
        # own FIX DEC DUE TO STR CAP, computed from the pass-1 local, disagreed with it.
        # Same P1/P2/P3 convention as ALGO-4 FIX / TAGGED FIX / SORT / FLR BLNC.
        r['ALGO FIX WITH STR CAP P1'] = min(r['INITIAL ALGO FIX WITH MAX CAP'],
                                            _fnum(r.get('STR FIX NEXT 4MNTH')))
        r['RMN FIX S TO L'] = max(r['ALGO FIX WITH STR CAP P1'] - _fnum(r.get('FINAL ALGO FIX (ROFF)')), 0)
        r['SORT A TO Z P1'] = f"{r.get('ST_CD') or ''}{r.get('FL') or ''}"
    _greedy_topup('RMN FIX S TO L', 'ST-FLR BAL', 'ALGO-4 FIX P1', 'ADD FIX TAGGED')
    _tag1 = _regroup_sum('ADD FIX TAGGED')
    for r in result_rows:
        # Workbook GZ measures against the INCOMING balance (GQ), not against Installed Fix.
        r['ST-FLR BAL P1'] = _fnum(r.get('ST-FLR BAL')) - _tag1.get((r.get('ST_CD'), r.get('FL')), 0)
        r['FINAL FIX-INT'] = _fnum(r.get('FINAL ALGO FIX (ROFF)')) + _fnum(r.get('ADD FIX TAGGED'))
        r['FINAL FIX (R-OFF)'] = _wb_roff(r, r['FINAL FIX-INT'])
    _fix1 = _regroup_sum('FINAL FIX (R-OFF)')
    for r in result_rows:
        r['FLR BLNC P1'] = _flr_installed(r) - _fix1.get((r.get('ST_CD'), r.get('FL')), 0)
        # BGT STR — fixtures expressed as days of budgeted sale. The denominator is exactly the
        # BGT reference's "Sale Q (avg)" column (avg of the non-zero plan months / 30 x 1000).
        _bq = _fnum(r.get(f'{_bgt_key}_SALE_Q')) if _bgt_key else 0.0
        r['BGT STR P1'] = ((_fnum(r.get('FINAL FIX (R-OFF)')) * _final_density(r)) / _bq) if _bq else 0

    # ── Pass 8 (HF..HL) — GM minimum top-up ───────────────────────────────────
    for r in result_rows:
        seg = (r.get('SEG') or '').strip().upper()
        r['MIN FIX TO BE ALLOT'] = (
            max(_fnum(r.get('REV_MAX_FIX_2')) - _fnum(r.get('FINAL FIX (R-OFF)')), 0)
            if (seg == 'GM' and _fnum(r.get('STORE_FINAL_ROFF_MODEL')) > 0) else 0)
        r['SORT P2'] = f"{r.get('ST_CD') or ''}{r.get('FL') or ''}"
    _greedy_topup('MIN FIX TO BE ALLOT', 'FLR BLNC P1', 'ALGO-4 FIX P2', 'TAGGED FIX P2')
    for r in result_rows:
        r['ALGO FIX P2']  = _fnum(r.get('TAGGED FIX P2')) + _fnum(r.get('FINAL FIX (R-OFF)'))
        # V4 EL: the GM sub-0.5 rounding step is REV MAX-FIX 2 ($AU), not REV MIN-FIX 1.
        r['FINAL FIX P2'] = _wb_roff(r, r['ALGO FIX P2'], 'REV_MAX_FIX_2')
    _fix2 = _regroup_sum('FINAL FIX P2')
    for r in result_rows:
        r['FLR BLNC P2'] = _flr_installed(r) - _fix2.get((r.get('ST_CD'), r.get('FL')), 0)

    # ── Pass 9 (V4 EN..ET) — top-up toward the store model ────────────────────
    #   V4's EN:ET band was copied from EG:EM, so its RELATIVE cross-band refs all shifted
    #   +7 (one band width) and land one column short of their semantic targets:
    #       EQ balances on $EL4 (FINAL FIX, row-level) where EE+7 landed — target is EM,
    #          pass 8's FLR BLNC. A balance must be floor capacity, not a row's own fix.
    #       ER adds EK4 (ALGO FIX, unrounded) where ED+7 landed — target is EL, FINAL FIX.
    #   Its ABSOLUTE refs ($AU, $H, $AY, $O) copied across intact, which is why the EL/ES
    #   rounding-step change WAS adopted while these two are not. Proof they never ran: the
    #   sheet's own pasted ER values match EQ+EL on all 1170 rows and miss EQ+EK on all 16
    #   rows where the two differ. Keeping the semantic targets here.
    for r in result_rows:
        prev = _fnum(r.get('FINAL FIX P2'))
        rem  = (max(_fnum(r.get('STORE_FINAL_ROFF_MODEL')) - prev, 0)
                if (prev > 0 and (r.get('FL') or '').strip().upper() != 'NA') else 0)
        # A planner override takes the row out of the top-up entirely.
        r['REM FIX TO BE ALLOT'] = 0 if _fnum(r.get('B&M INPUT')) > 0 else rem
        r['SORT A TO Z P3'] = f"{r.get('ST_CD') or ''}{r.get('FL') or ''}"
    _greedy_topup('REM FIX TO BE ALLOT', 'FLR BLNC P2', 'ALGO-4 FIX P3', 'TAGGED FIX P3')
    for r in result_rows:
        r['ALGO FIX P3']       = _fnum(r.get('FINAL FIX P2')) + _fnum(r.get('TAGGED FIX P3'))
        # V4 ES: same ladder, same REV MAX-FIX 2 step as EL above.
        r['FINAL-FIX GM INC']  = _wb_roff(r, r['ALGO FIX P3'], 'REV_MAX_FIX_2')
    _fix3 = _regroup_sum('FINAL-FIX GM INC')
    for r in result_rows:
        r['FLR BLNC P3'] = _flr_installed(r) - _fix3.get((r.get('ST_CD'), r.get('FL')), 0)

    # ── Final fix + display quantity (HV..IE) ─────────────────────────────────
    #   The headline number, then the display-quantity chain that turns fixtures into units.
    for r in result_rows:
        r['FINAL FIX WITH INC (PUR)'] = (0 if (r.get('FL') or '').strip().upper() == 'NA'
                                         else _fnum(r.get('FINAL-FIX GM INC')))
        r['DIFF'] = ''                      # workbook HX — header only, no formula
    _fixp = _regroup_sum('FINAL FIX WITH INC (PUR)')
    for r in result_rows:
        r['FLR BLNC PUR'] = _flr_installed(r) - _fixp.get((r.get('ST_CD'), r.get('FL')), 0)

        fix  = _fnum(r.get('FINAL FIX WITH INC (PUR)'))
        dens = _final_density(r)
        m1   = _fnum(r.get('BGT_M1_SALE_Q'))
        m2   = _fnum(r.get('BGT_M2_SALE_Q'))

        r['INITIAL DISP-Q'] = fix * dens
        # BGT FLR ACH% (V3 col FD) — the BGT reference's GP PSF recomputed on the ALLOCATED
        # fixtures rather than on the reference's own Fix, then over the ACH% denominator:
        #   =IFERROR(IFERROR(BGT GM V / (FINAL FIX WITH INC (PUR) x APF), 0)
        #            / MAX(3, BGT St Flr GP PSF x MIN FLR-PSF ACH%), 0)
        _apf_fd = _fnum(r.get('APF'))
        _gp_alloc = (_fnum(r.get(f'{_bgt_key}_GM_V')) / (fix * _apf_fd)) if (_bgt_key and fix and _apf_fd) else 0
        _den_fd = max(3, _fnum(r.get(f'{_bgt_key}_ST_FLR_GP_PSF')) * _min_flr_psf_ach(r)) if _bgt_key else 3
        r['BGT FLR ACH%'] = (_gp_alloc / _den_fd) if _den_fd else 0
        # Fixtures expressed as days of cover against the CURRENT month's budget (plan - 1).
        _den = (m1 / 31.0) * 1000
        r['BGT STR PUR'] = ((fix * dens) / _den) if _den else 0

        # A UPC store opened this financial year is exempt — no sales history to consume
        # against, so it keeps the full density. Flag computed in space_plan.py (UPC_NEW_STORE),
        # where the plan date is in scope; see the note there on the workbook's cutoff cell.
        _upc_exempt = bool(r.get('UPC_NEW_STORE'))
        _bs = _fnum(r.get('BGT STR PUR'))
        if _upc_exempt:
            r['INITIAL DENSITY CONS%'] = 1.0
        else:
            r['INITIAL DENSITY CONS%'] = 0.65 if _bs > 80 else (0.80 if _bs > 65 else 1.0)

        _dq = _fnum(r.get('INITIAL DISP-Q'))
        r['DISP% OF NM SALES'] = (((m1 * 1000) + (m2 * 1000 * 1.5)) / _dq) if _dq else 0

        _ssn = (r.get('SSN') or '').strip().upper()
        if _upc_exempt:
            r['FINAL DENSITY CONS%'] = 1.0
        elif _ssn in ('W', 'PW'):
            _p = _fnum(r.get('DISP% OF NM SALES'))
            _band = (0.35 if _p <= 0.40 else 0.50 if _p <= 0.57 else
                     0.65 if _p <= 0.72 else 0.80 if _p <= 0.85 else 1.0)
            r['FINAL DENSITY CONS%'] = min(1.0, max(0.35, _band))
        else:
            r['FINAL DENSITY CONS%'] = _fnum(r.get('INITIAL DENSITY CONS%'))

        r['FINAL DISP QTY'] = fix * dens * _fnum(r.get('FINAL DENSITY CONS%'))

    # Per-reference: {ref} Flr GP PSF ACH%
    #   Already computed in the reference pass, which runs BEFORE this one because AutoFix and
    #   Algo(FIN) derive from it. Only backfilled here for a row the reference pass never saw
    #   (or a cached run predating that change) — recomputing it unconditionally would give two
    #   places that must agree on the formula.
    for c in (compare_meta or []):
        k = c.get('key')
        for r in result_rows:
            if r.get(f'{k}_FLR_GP_PSF_ACH') is not None:
                continue
            r[f'{k}_FLR_GP_PSF_ACH'] = _ref_flr_gp_psf_ach(
                r, _fnum(r.get(f'{k}_GP_PSF')), _fnum(r.get(f'{k}_ST_FLR_GP_PSF')))

    # `d` = the column's algorithm, surfaced as the Fixture Core header tooltip. It lives
    # here, beside the code that computes the value, so the two can't drift apart.
    _ROFF_STEP_TXT = ('round-step: 0 -> 0; < 0.125 -> MIN_FIX; < 0.25 -> nearest 0.125; '
                      '< 0.50 -> nearest 0.25; < 3 -> nearest 0.50; >= 3 -> nearest 1')
    return {
        'after': {
            'DIV': [
                {'k': 'REV DIV', 'h': 'REV DIV',
                 'd': 'IF(SEG="GM", IF(DIV="LS", DIV, "GM"), DIV)\n'
                      'APP keeps its real DIV. GM collapses into one "GM" planning bucket, '
                      'except DIV="LS", which is carved out and planned as its own division.'},
            ],
            'SUB_DIV': [
                {'k': 'REV SUB-DIV', 'h': 'REV SUB-DIV',
                 'd': 'IF(SEG="GM", IF(DIV="LS", DIV, "GM"), SUB_DIV)\n'
                      'APP keeps its real SUB-DIV. GM collapses to "GM" (and LS to "LS") at '
                      'the sub-division level too.'},
            ],
            'MAX_FIX': [
                {'k': 'Max Fix REV', 'h': 'Max Fix REV', 'fmt': 'n',
                 'd': 'IF(GM MAX DIMAPUR > 0 AND DIMAPUR MODEL STORES <> 0, MAX(GM MAX DIMAPUR, GM MAX),\n'
                      '   IF(GM MAX > 0, GM MAX, MAX_FIX))'},
                {'k': 'BOOK_FOLD_CAT', 'h': 'BOOK-FOLD CATEGORY',
                 'd': 'PRODUCT_MASTER.BOOK_FOLD_CAT by MAJ_CAT x SSN — "NO" / "YES-NEW" / "YES-OLD".\n'
                      'Category-grain, so it varies down a store. Informational: FINAL DENSITY\n'
                      'switches on the STORE flag (ST_MASTER.BK_FLD_STATUS = "BOOK-FOLD"), not on\n'
                      'this column — see the note on _book_fold_gate.'},
                {'k': 'HIGH_ROI_CAT', 'h': 'HIGH ROI CATEGORY',
                 'd': 'MASTER_HIGH_ROI_CAT.HIGH_ROI_CAT by MAJ_CAT — the high-ROI selling window\n'
                      '("FEB TO JUN" / "FEB TO OCT" / "JUL TO OCT"). Category-grain.\n'
                      'FEB TO JUN and FEB TO OCT select the softer MIN FLR-PSF ACH% band;\n'
                      'JUL TO OCT and blank both fall to the standard band.'},
                {'k': 'DIMAPUR_MODEL_ST', 'h': 'DIMAPUR MODEL STORES', 'fmt': 'n',
                 'd': 'ST_MASTER.IS_DIMAPUR_MODEL = "Y" -> 1, else 0 (store-grain).\n'
                      'Non-zero swaps a GM row onto the Dimapur model in NAT MODEL.'},
                # All four come from SPACE_PLAN_GM_MIN_MAX_MONTH, month-wise by MAJ_CAT, read for
                # the FIRST plan month. Used as stored — NOT scaled by floor area share.
                {'k': 'GM_MIN', 'h': 'GM MIN', 'fmt': 'n',
                 'd': 'SPACE_PLAN_GM_MIN_MAX_MONTH.MIN_FIX matched on MAJ_CAT, for the FIRST\n'
                      'plan month (a JUL-SEP plan reads the JUL block).\n'
                      'Used as stored — no floor-area scaling.\n'
                      'Category or month absent from that master -> blank.'},
                {'k': 'GM_MAX', 'h': 'GM MAX', 'fmt': 'n',
                 'd': 'SPACE_PLAN_GM_MIN_MAX_MONTH.MAX_FIX, first plan month, matched on MAJ_CAT.\n'
                      'Used as stored — no floor-area scaling. Feeds REV MAX-FIX 2 and,\n'
                      'through Max Fix REV, REV MAX-FIX 2 GM INC.'},
                {'k': 'GM_MIN_DIMAPUR', 'h': 'GM MIN DIMAPUR', 'fmt': 'n',
                 'd': 'SPACE_PLAN_GM_MIN_MAX_MONTH.MIN_FIX_DIMAPUR, first plan month, by MAJ_CAT.\n'
                      'Was previously read from SPACE_PLAN_MIN_MAX, whose GM columns are 0 on\n'
                      'every row — which is why this column could only ever show 0.'},
                {'k': 'GM_MAX_DIMAPUR', 'h': 'GM MAX DIMAPUR', 'fmt': 'n',
                 'd': 'SPACE_PLAN_GM_MIN_MAX_MONTH.MAX_FIX_DIMAPUR, first plan month, by MAJ_CAT.\n'
                      'Feeds Max Fix REV (the Dimapur branch) and REV MAX-FIX 2.\n'
                      'Same history as GM MIN DIMAPUR — previously always 0.'},
            ],
            # The model chain reads left to right in plan order: INPUT NAT MODEL (the raw national
            # figure) -> DIMAPUR MODEL -> NAT MODEL (after the Dimapur swap) -> FINAL NAT MODEL
            # (after the NA-floor / KIDS-Winter zeroing). Anchored on NAT_MODEL_VAL so the input
            # column sits at the head of its own chain rather than after it.
            'NAT_MODEL_VAL': [
                {'k': 'DIMAPUR_MODEL', 'h': 'DIMAPUR MODEL', 'fmt': 'n',
                 'd': 'Snowflake ST_MAJ_CAT_MONTH_WISE_DIMAPUR_MODEL_MASTER:\n'
                      '  MAX(DIMAPUR_MODEL) grouped by MAJ_CAT, filtered to the plan FY\n'
                      '  (derived from Plan Date) and the selected plan months.\n'
                      'Matched on MAJ_CAT + year + month. SSN is not part of the key — each\n'
                      'category in that master has exactly one season, so it adds nothing.\n'
                      'No averaging — the peak model in the plan window. The master has no store\n'
                      'dimension, so every store reads the same value for a category x season.\n'
                      'Only IS_DIMAPUR_MODEL="Y" stores consume it, via NAT MODEL, and only\n'
                      'when it is > 0. 126 categories are covered, so many rows read 0.'},
                {'k': 'NAT NEW MODEL', 'h': 'NAT MODEL', 'fmt': 'n',
                 'd': 'IF(SEG="GM" AND DIMAPUR MODEL STORES <> 0, DIMAPUR MODEL, INPUT NAT MODEL)'},
                {'k': 'NAT MODEL', 'h': 'FINAL NAT MODEL', 'fmt': 'n',
                 'd': 'IF(FL="NA", 0, IF(DIV="KIDS" AND SSN="W", 0, NAT MODEL))\n'
                      'This adjusted value — not raw INPUT NAT MODEL — drives ST-FLR FIX and every\n'
                      'model column after it.'},
                {'k': 'REV MAX-FIX 2 GM INC', 'h': 'REV MAX-FIX 2 GM INC', 'fmt': 'n',
                 'd': 'MAX(GM MAX DIMAPUR, GM MAX, Max Fix REV)'},
            ],
            'DENSITY_7FT': [
                # Master passthrough, placed here so it sits directly beside Density 7ft.
                {'k': 'BOOK_FOLD_DENSITY', 'h': 'BOOK FOLD DENSITY', 'fmt': 'n',
                 'd': 'PRODUCT_MASTER.BOOK_FOLD_DENSITY by MAJ_CAT x SSN.\n'
                      'The book-fold fixture density (DNSTY BOOK FOLD, col AZ). This IS the value\n'
                      'FINAL DENSITY switches to on the book-fold branch.\n'
                      'Equals Density 7ft on non-book-fold categories, higher on book-fold ones.'},
                {'k': 'FINAL DENSITY', 'h': 'FINAL DENSITY', 'fmt': 'n',
                 'd': 'IF(ST Area < 10000 AND BOOK_FOLD_ST,\n'
                      '   DNSTY BOOK FOLD, DNSTY NRML)\n'
                      'A switch between two densities, never 0.\n'
                      '  DNSTY NRML      = PRODUCT_MASTER.DENSITY_7FT\n'
                      '  DNSTY BOOK FOLD = PRODUCT_MASTER.BOOK_FOLD_DENSITY\n'
                      'BOOK_FOLD_ST = ST_MASTER.BK_FLD_STATUS = "BOOK-FOLD" — the STORE flag, NOT\n'
                      'the BOOK-FOLD CATEGORY column (see _book_fold_gate for why).'},
                {'k': 'PER FIX STK-PSF', 'h': 'PER FIX STK-PSF', 'fmt': 'n',
                 'd': 'FINAL DENSITY x ACP / APF   (0 when APF is 0)\n'
                      'Note it reads FINAL DENSITY, not raw Density 7ft.'},
                {'k': 'MIN FLR-PSF ACH%', 'h': 'MIN FLR-PSF ACH%', 'fmt': 'pct',
                 'd': 'Banded on PER FIX STK-PSF.\n'
                      'HIGH ROI CATEGORY in (FEB TO JUN, FEB TO OCT):  > 1800 -> 110%,  > 1600 -> 100%,  else 90%\n'
                      'otherwise:                                      > 1800 -> 120%,  > 1600 -> 110%,  else 100%'},
            ],
            'ACC_DENSITY': [
                {'k': 'BOOK-FOLD DENSITY', 'h': 'BOOK-FOLD DENSITY',
                 'd': 'Planner input column — always emitted blank by the engine.'},
            ],
            'NEXT_4_TTL_BGT_SALE_BGT_Q': [
                {'k': 'STR FIX NEXT 4MNTH', 'h': 'STR FIX NEXT 4MNTH', 'fmt': 'n',
                 'd': 'NEXT-4 TTL BGT SALE BGT-Q x 1000 / Density 7ft   (0 when density is 0)'},
                {'k': 'ALGO FIX', 'h': 'ALGO FIX', 'fmt': 'n',
                 'd': 'MAX over the ticked references of (that reference\u2019s Initial Algo\n'
                      '(AutoFix) x its own %), floored at 0.\n'
                      'Ticked in the run bar under ALGO FIX. Any saved references qualify;\n'
                      'one that is not also a comparison is computed without showing its\n'
                      'columns. Because it is a MAX, adding a reference can only RAISE this.\n'
                      'Nothing ticked = the first BGT-source reference at 100%, as before —\n'
                      'and 0 if no such reference is ticked.'},
                {'k': 'ALGO FIX WITH STR CAP', 'h': 'ALGO FIX WITH STR CAP', 'fmt': 'n',
                 'd': 'IF(SEG="GM", ALGO FIX, MIN(STR FIX NEXT 4MNTH, ALGO FIX))\n'
                      'GM is exempt from the store-capacity cap.'},
                {'k': 'FIX DEC DUE TO STR CAP', 'h': 'FIX DEC DUE TO STR CAP', 'fmt': 'n',
                 'd': 'ALGO FIX - ALGO FIX WITH STR CAP — fixtures given up to the store cap.'},
                {'k': 'MODEL %', 'h': 'MODEL %', 'fmt': 'pct',
                 'd': 'MODEL_PCT, else MODEL_CONS_PCT (SPACE_PLAN_MODEL_CONS by ST_CD x SSN).\n'
                      'Falls back to 0.5 ONLY when both keys are absent — a real 0 in the master stays 0.'},
                {'k': 'MIN ST-FITMENT MODEL FIX', 'h': 'MIN ST-FITMENT MODEL FIX', 'fmt': 'n',
                 'd': 'ST-NAT MODEL x MODEL %'},
                {'k': 'MIN ST-FITMENT MODEL FIX (R OFF)', 'h': 'MIN ST-FITMENT MODEL FIX (R OFF)', 'fmt': 'n',
                 'd': 'MIN ST-FITMENT MODEL FIX, ' + _ROFF_STEP_TXT + '\n'
                      'Display only — the WITH MIN column reads the UNROUNDED figure, not this one.'},
                {'k': 'MIN ST-FITMENT FIX (WITH MIN)', 'h': 'MIN ST-FITMENT FIX (WITH MIN)', 'fmt': 'n',
                 'd': 'IF(ST-NAT MODEL = 0, 0,\n'
                      '   MAX(REV MIN-FIX 1, MIN ST-FITMENT MODEL FIX))\n'
                      'The fitment FLOOR: whichever of the national minimum and the model-consumption\n'
                      'need is larger. Uses the unrounded fitment figure, not the (R OFF) one.'},
                {'k': 'REV-0', 'h': 'REV-0', 'fmt': 'n',
                 'd': 'Model branch — ST-NAT MODEL > 0:\n'
                      '  MAX( WITH MIN,\n'
                      '       MIN( REV MAX-FIX 1,\n'
                      '            MAX( REV MIN-FIX 1 x f, WITH MIN, ALGO FIX WITH STR CAP ) ) )\n'
                      '  where f = 1 if (SEG="GM" AND ST Area >= 13000), else 0.5\n'
                      'No-model branch — ST-NAT MODEL = 0:\n'
                      '  ALGO FIX WITH STR CAP\n'
                      'The REV MAX-FIX 1 cap applies even when it is 0; the outer MAX then\n'
                      'restores the fitment floor.'},
                {'k': 'MIN FIX @ FLR', 'h': 'MIN FIX @ FLR', 'fmt': 'n',
                 'd': 'SUM of MIN ST-FITMENT FIX (WITH MIN) across the store x floor.'},
                {'k': 'FLR FIX-DIFF', 'h': 'FLR FIX-DIFF', 'fmt': 'n',
                 'd': 'Installed Fix - MIN FIX @ FLR — fixtures left on the floor after the fitment minimum.'},
                {'k': 'REV-1', 'h': 'REV-1', 'fmt': 'n',
                 'd': 'MAX(REV-0 - MIN ST-FITMENT FIX (WITH MIN), 0) — the part of REV-0 above the minimum.'},
                {'k': 'REV-2', 'h': 'REV-2', 'fmt': 'n',
                 'd': '(REV-1 / SUM REV-1 on the store x floor)\n'
                      '  x MAX(MIN(Installed Fix - SUM WITH MIN on the floor, SUM REV-1), 0)\n'
                      'Shares the floor\'s spare capacity out in proportion to REV-1.'},
                {'k': 'FINAL ALGO FIX', 'h': 'FINAL ALGO FIX', 'fmt': 'n',
                 'd': 'Model branch — ST-NAT MODEL > 0:\n'
                      '  MIN( REV MAX-FIX 1, WITH MIN + REV-2 )\n'
                      'No-model branch — ST-NAT MODEL = 0:\n'
                      '  MAX( REV-2, 0 )\n'
                      'The fitment floor is kept ON TOP of the redistributed REV-2 share, then\n'
                      'capped. Workbook col GE (REV-3); its own "FINAL ALGO FIX" col GF is =+GE.'},
                {'k': 'B&M INPUT', 'h': 'B&M INPUT',
                 'd': 'Planner override column — always emitted blank by the engine. '
                      'Every formula below treats a blank as 0.'},
                {'k': 'REMARKS', 'h': 'REMARKS',
                 'd': 'Planner free-text column — always emitted blank by the engine.'},
                {'k': 'ST SUB-DIV BTM UP', 'h': 'ST SUB-DIV BTM UP', 'fmt': 'n',
                 'd': 'SUM of FINAL ALGO FIX across the store x floor x DIV — the bottom-up division total.'},
                {'k': 'INPUT ST SUB-DIV BTM UP', 'h': 'INPUT ST SUB-DIV BTM UP', 'fmt': 'n',
                 'd': 'IF(DIV="NA", 0, ST SUB-DIV BTM UP)'},
                {'k': 'ALGO-1', 'h': 'ALGO-1', 'fmt': 'n',
                 'd': 'IF(B&M INPUT > 0, 0, MAX(FINAL ALGO FIX - B&M INPUT, 0))\n'
                      'A planner override takes the row out of the algorithmic redistribution.'},
                {'k': 'ALGO-2', 'h': 'ALGO-2', 'fmt': 'n',
                 'd': '(ALGO-1 / SUM ALGO-1 on the store x floor x DIV)\n'
                      '  x MAX(ST SUB-DIV BTM UP - SUM B&M INPUT on that store x floor x DIV, 0)'},
                {'k': 'INT FIX', 'h': 'INT FIX', 'fmt': 'n',
                 'd': 'B&M INPUT + ALGO-2 — the pre-rounding fixture count.'},
                {'k': 'FINAL ALGO FIX (ROFF)', 'h': 'FINAL ALGO FIX (ROFF)', 'fmt': 'n',
                 'd': 'INT FIX, ' + _ROFF_STEP_TXT},
                {'k': 'ST-FLR BAL', 'h': 'ST-FLR BAL', 'fmt': 'n',
                 'd': 'Installed Fix - SUM FINAL ALGO FIX (ROFF) on the store x floor.\n'
                      'The floor balances when this is 0; rounding leaves the residual here.'},

                # ── Top-up passes 7-9 (ST-MAJCAT GT..HT) ──────────────────────────────
                #   Three passes of identical shape. Several headers repeat across them
                #   (ALGO-4 FIX, TAGGED FIX, ALGO FIX, SORT, FLR BLNC) exactly as they do in
                #   the workbook, so the row KEY carries a P1/P2/P3 suffix to stay unique
                #   while the displayed header matches the sheet.
                {'k': 'INITIAL ALGO FIX WITH MAX CAP', 'h': 'INITIAL ALGO FIX WITH MAX CAP', 'fmt': 'n',
                 'd': 'MIN( f x REV MAX-FIX 1,\n'
                      '     MAX( FINAL ALGO FIX (ROFF), IF(B&M INPUT > 0, 0, ALGO FIX), B&M INPUT ) )\n'
                      'f = 135% when SEG="APP" AND ST Area >= 13500, else 100% — the only place\n'
                      'a large apparel store is allowed above its REV MAX-FIX 1 cap.'},
                {'k': 'ALGO FIX WITH STR CAP P1', 'h': 'ALGO FIX WITH STR CAP', 'fmt': 'n',
                 'd': 'MIN(INITIAL ALGO FIX WITH MAX CAP, STR FIX NEXT 4MNTH)\n'
                      'The uncapped ask, then clipped to what the store can actually stock.'},
                {'k': 'RMN FIX S TO L', 'h': 'RMN FIX S TO L', 'fmt': 'n',
                 'd': 'MAX(ALGO FIX WITH STR CAP - FINAL ALGO FIX (ROFF), 0)\n'
                      'The unmet demand, and the SORT KEY of pass 7: rows are served smallest\n'
                      'ask first ("S TO L"), so small categories all get satisfied and the big\n'
                      'ones absorb whatever the floor cannot cover.'},
                {'k': 'SORT A TO Z P1', 'h': 'SORT A TO Z',
                 'd': 'ST_CD & FL — the group key the workbook re-sorts by (A to Z) after\n'
                      'ordering on RMN FIX. Not a value, just the grouping.'},
                {'k': 'ALGO-4 FIX P1', 'h': 'ALGO-4 FIX', 'fmt': 'n',
                 'd': 'Running cumulative of RMN FIX S TO L within the store x floor, walked in\n'
                      'sorted order and reset at each new floor. ORDER-DEPENDENT — this is the\n'
                      'first such column in the plan.'},
                {'k': 'ADD FIX TAGGED', 'h': 'ADD FIX TAGGED', 'fmt': 'n',
                 'd': 'IF(ALGO-4 FIX <= ST-FLR BAL, RMN FIX S TO L,\n'
                      '   MIN(MAX(ST-FLR BAL - cumulative BEFORE this row, 0), RMN FIX S TO L))\n'
                      'Full ask while the running total still fits the floor balance; the row\n'
                      'that straddles the limit takes the remainder; rows after it get 0.'},
                {'k': 'ST-FLR BAL P1', 'h': 'ST-FLR BAL', 'fmt': 'n',
                 'd': 'ST-FLR BAL - SUM ADD FIX TAGGED on the store x floor.\n'
                      'Measured against the INCOMING balance, not against Installed Fix.'},
                {'k': 'FINAL FIX-INT', 'h': 'FINAL FIX-INT', 'fmt': 'n',
                 'd': 'FINAL ALGO FIX (ROFF) + ADD FIX TAGGED'},
                {'k': 'FINAL FIX (R-OFF)', 'h': 'FINAL FIX (R-OFF)', 'fmt': 'n',
                 'd': 'FINAL FIX-INT on the top-up rounding ladder:\n'
                      '  < 0.5 -> nearest (REV MIN-FIX 1 for GM, else 0.125)\n'
                      '  < 1   -> nearest 0.25 ;  < 2 -> nearest 0.50 ;  >= 2 -> nearest 1\n'
                      'NOT the same ladder as FINAL ALGO FIX (ROFF) — no <0.25 or <3 rung.'},
                {'k': 'FLR BLNC P1', 'h': 'FLR BLNC', 'fmt': 'n',
                 'd': 'Installed Fix (0 on the NA floor) - SUM FINAL FIX (R-OFF) on the floor.'},
                {'k': 'BGT STR P1', 'h': 'BGT STR', 'fmt': 'n',
                 'd': 'FINAL FIX (R-OFF) x FINAL DENSITY / the BGT reference Sale Q (avg)\n'
                      'Fixtures expressed as days of budgeted sale. 0 without a BGT reference.'},

                {'k': 'MIN FIX TO BE ALLOT', 'h': 'MIN FIX TO BE ALLOT', 'fmt': 'n',
                 'd': 'IF(SEG="GM" AND ST-NAT MODEL > 0, MAX(REV MAX-FIX 2 - FINAL FIX (R-OFF), 0), 0)\n'
                      'The GM minimum shortfall — the demand column of pass 8.'},
                {'k': 'SORT P2', 'h': 'SORT', 'd': 'ST_CD & FL — pass 8 grouping.'},
                {'k': 'ALGO-4 FIX P2', 'h': 'ALGO-4 FIX', 'fmt': 'n',
                 'd': 'Running cumulative of MIN FIX TO BE ALLOT within the store x floor.'},
                {'k': 'TAGGED FIX P2', 'h': 'TAGGED FIX', 'fmt': 'n',
                 'd': 'Same tagging rule as ADD FIX TAGGED, against FLR BLNC (pass 7).\n'
                      "Grouped on ST_CD x FL — the workbook guards this one on 'MO STORES CAT\n"
                      "LIST', a drag-fill slip (its own ALGO-4 FIX uses ST-FLR)."},
                {'k': 'ALGO FIX P2', 'h': 'ALGO FIX', 'fmt': 'n',
                 'd': 'TAGGED FIX + FINAL FIX (R-OFF)'},
                {'k': 'FINAL FIX P2', 'h': 'FINAL FIX', 'fmt': 'n',
                 'd': 'ALGO FIX on the top-up rounding ladder, where the sub-0.5 step is\n'
                      'REV MAX-FIX 2 on GM rows (0.125 otherwise).'},
                {'k': 'FLR BLNC P2', 'h': 'FLR BLNC', 'fmt': 'n',
                 'd': 'Installed Fix (0 on the NA floor) - SUM FINAL FIX on the floor.'},

                {'k': 'REM FIX TO BE ALLOT', 'h': 'REM FIX TO BE ALLOT', 'fmt': 'n',
                 'd': 'IF(FL="NA", 0, IF(FINAL FIX > 0, MAX(ST-NAT MODEL - FINAL FIX, 0), 0))\n'
                      '  x IF(B&M INPUT > 0, 0, 1)\n'
                      'How far the row still sits below its store model — the demand column of\n'
                      'pass 9. A planner override takes the row out of the top-up entirely.'},
                {'k': 'SORT A TO Z P3', 'h': 'SORT A TO Z', 'd': 'ST_CD & FL — pass 9 grouping.'},
                {'k': 'ALGO-4 FIX P3', 'h': 'ALGO-4 FIX', 'fmt': 'n',
                 'd': 'Running cumulative of REM FIX TO BE ALLOT within the store x floor.'},
                {'k': 'TAGGED FIX P3', 'h': 'TAGGED FIX', 'fmt': 'n',
                 'd': 'Same tagging rule, against FLR BLNC (pass 8).\n'
                      "Grouped on ST_CD x FL — V4's EQ guards this one on 'DIMAPUR MODEL' and\n"
                      'balances against FINAL FIX, both drag-fill slips (see the note above\n'
                      'the pass 9 block).'},
                {'k': 'ALGO FIX P3', 'h': 'ALGO FIX', 'fmt': 'n',
                 'd': 'FINAL FIX (pass 8) + TAGGED FIX (pass 9)'},
                {'k': 'FINAL-FIX GM INC', 'h': 'FINAL-FIX GM INC', 'fmt': 'n',
                 'd': 'ALGO FIX on the top-up rounding ladder (sub-0.5 step = REV MAX-FIX 2 on\n'
                      'GM rows, 0.125 otherwise) — the fixture count after all three top-ups.'},
                {'k': 'FLR BLNC P3', 'h': 'FLR BLNC', 'fmt': 'n',
                 'd': 'Installed Fix (0 on the NA floor) - SUM FINAL-FIX GM INC on the floor.'},

                # ── Final fix + display quantity (HV..IE) ──────────────────────────────
                {'k': 'FINAL FIX WITH INC (PUR)', 'h': 'FINAL FIX WITH INC (PUR)', 'fmt': 'n',
                 'd': 'IF(FL="NA", 0, FINAL-FIX GM INC)\n'
                      'THE headline fixture count — the number to plan against, after all three\n'
                      'top-up passes. FINAL ALGO FIX (ROFF) is the pre-top-up figure.'},
                {'k': 'FLR BLNC PUR', 'h': 'FLR BLNC', 'fmt': 'n',
                 'd': 'Installed Fix (0 on the NA floor) - SUM FINAL FIX WITH INC (PUR) on the\n'
                      'store x floor. The floor balances when this is 0.'},
                {'k': 'DIFF', 'h': 'DIFF',
                 'd': 'Planner column — header only in the workbook, always emitted blank.'},
                {'k': 'INITIAL DISP-Q', 'h': 'INITIAL DISP-Q', 'fmt': 'n',
                 'd': 'FINAL FIX WITH INC (PUR) x FINAL DENSITY\n'
                      'Units the fixtures hold before any density consumption is applied.'},
                {'k': 'BGT STR PUR', 'h': 'BGT STR', 'fmt': 'n',
                 'd': 'FINAL FIX WITH INC (PUR) x FINAL DENSITY / (first plan month BGT Sale-Q / 31 x 1000)\n'
                      'Days of cover: how long the fixtures would last at the FIRST plan\n'
                      "month's budgeted daily sale. 0 when that month has no budget."},
                {'k': 'INITIAL DENSITY CONS%', 'h': 'INITIAL DENSITY CONS%', 'fmt': 'pct',
                 'd': 'UPC store opened this financial year -> 100% (no history to consume against)\n'
                      'otherwise banded on BGT STR:  > 80 -> 65% ;  > 65 -> 80% ;  else 100%\n'
                      'Slow-moving fixtures are filled less densely.'},
                {'k': 'DISP% OF NM SALES', 'h': 'DISP% OF NM SALES', 'fmt': 'pct',
                 'd': '(month-1 BGT Sale-Q x 1000 + month-2 BGT Sale-Q x 1000 x 150%)\n'
                      '  / INITIAL DISP-Q            (0 when INITIAL DISP-Q is 0)\n'
                      'Two months of demand (the second weighted 150%) against what the\n'
                      'fixtures can display.'},
                {'k': 'FINAL DENSITY CONS%', 'h': 'FINAL DENSITY CONS%', 'fmt': 'pct',
                 'd': 'UPC store opened this financial year -> 100%\n'
                      'SSN in (W, PW) -> MIN(100%, MAX(35%, band of DISP% OF NM SALES)):\n'
                      '    <= 40% -> 35% ;  <= 57% -> 50% ;  <= 72% -> 65% ;\n'
                      '    <= 85% -> 80% ;  else 100%\n'
                      'any other season -> INITIAL DENSITY CONS% unchanged\n'
                      'Only winter / pre-winter re-rate on actual display cover.'},
                {'k': 'FINAL DISP QTY', 'h': 'FINAL DISP QTY', 'fmt': 'n',
                 'd': 'FINAL FIX WITH INC (PUR) x FINAL DENSITY x FINAL DENSITY CONS%\n'
                      'The units to actually push to the store.'},
                # ── The DISP & DNSTY month window (V3 cols FA..FD) ───────────────────────
                {'k': 'BGT_CUR_MNTH_SALE_Q', 'h': 'CURRENT MNTH BGT SALE-Q', 'fmt': 'n',
                 'd': 'SALE_BGT_DATA.SALE_Q by ST_CD x MAJ_CAT x FY x FY_MONTH for the PLAN\n'
                      'MONTH ITSELF. A plan dated 01-Oct-26 reads OCT-26.\n'
                      'BGT STR divides by this; DISP% OF NM SALES uses it with NEXT.'},
                {'k': 'BGT_NEXT_MNTH_SALE_Q', 'h': 'NEXT MNTH BGT SALE-Q', 'fmt': 'n',
                 'd': 'Same source for the month AFTER the plan month (NOV-26 for a\n'
                      '01-Oct-26 plan). Weighted 150% inside DISP% OF NM SALES.'},
                {'k': 'BGT_NEXT1_MNTH_SALE_Q', 'h': 'NEXT+1 MNTH BGT SALE-Q', 'fmt': 'n',
                 'd': 'Same source for two months after the plan month (DEC-26 for a\n'
                      '01-Oct-26 plan). Reference only — no other column reads it yet.'},
                {'k': 'BGT FLR ACH%', 'h': 'BGT FLR ACH%', 'fmt': 'pct',
                 'd': 'IFERROR(BGT GM V / (FINAL FIX WITH INC (PUR) x APF), 0)\n'
                      '  / MAX(3, BGT St Flr GP PSF x MIN FLR-PSF ACH%)\n'
                      'The BGT reference ACH% re-based on the fixtures actually ALLOCATED,\n'
                      'rather than on the reference\'s own Fix — so it reads the achievement\n'
                      'of the final plan. 0 without a BGT reference, or when FINAL FIX is 0.'},
            ],
        },
        'moved': ['BOOK_FOLD_CAT', 'HIGH_ROI_CAT', 'DIMAPUR_MODEL_ST'],
        'ref_ach': {'suffix': 'FLR_GP_PSF_ACH', 'h': 'Flr GP PSF ACH%', 'after': 'ST_FLR_GP_PSF', 'fmt': 'n',
                    'd': '{ref} GP PSF / MAX(3, {ref} St Flr GP PSF x MIN FLR-PSF ACH%)'},
    }


SPR_COLS = [
    'PLAN_DT', 'ST_CD', 'FL', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN',
    'REF_NAME', 'REF_SOURCE',   # identified by the execution name (no numeric REF_IDX)
    *_SPR_METRICS,
    'SAVE_ID', 'SAVED_BY', 'SAVED_AT',
]


def _save_refs(rows, compare_meta, plan_dt, st_cds, saved_at, saved_by, save_id=None):
    """Persist the comparison-reference columns into SPACE_PLAN_RESULT_REF —
    one row per (result row × reference). Returns rows inserted."""
    import math
    if not rows or not compare_meta:
        return 0

    def cl(v):
        if isinstance(v, bool):
            return 1 if v else 0
        if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
            return None
        return v

    params = []
    for r in rows:
        ident = (plan_dt, r.get('ST_CD'), r.get('FL'), r.get('DIV'), r.get('SUB_DIV'),
                 r.get('MAJ_CAT'), r.get('SSN'))
        for c in compare_meta:
            key = c.get('key')
            metrics = tuple(cl(r.get(f'{key}_{m}')) for m in _SPR_METRICS)
            # Identify the reference by the NAME generated at execution (not s1/s2/s3 / REF_IDX).
            params.append((*ident, c.get('name'), c.get('source'), *metrics, save_id, saved_by, saved_at))
    if not params:
        return 0

    placeholders = ', '.join(['?'] * len(SPR_COLS))
    sql_stmt = f"INSERT INTO dbo.SPACE_PLAN_RESULT_REF ({', '.join(SPR_COLS)}) VALUES ({placeholders})"

    conn = get_connection(); cur = conn.cursor()
    # Append a new version (keyed by SAVE_ID) — do NOT delete prior plan_dt rows.
    try:
        cur.fast_executemany = True
    except Exception:
        pass

    total, i, BATCH = 0, 0, 1000
    while i < len(params):
        chunk = params[i:i + BATCH]
        attempt = 0
        while True:
            try:
                cur.executemany(sql_stmt, chunk); conn.commit(); total += len(chunk); break
            except pyodbc.Error:
                attempt += 1
                try: cur.close(); conn.close()
                except Exception: pass
                conn = get_connection(); cur = conn.cursor()
                try: cur.fast_executemany = True
                except Exception: pass
                if attempt <= 2:
                    continue
                slow = conn.cursor()
                for p in chunk:
                    try: slow.execute(sql_stmt, p); conn.commit(); total += 1
                    except pyodbc.Error:
                        try: conn.rollback()
                        except Exception: pass
                slow.close(); break
        i += BATCH
    cur.close(); conn.close()
    return total


def _sql_ident(name):
    """Escape a physical column name for [bracket] quoting. Reference columns are named from
    user-supplied reference labels, so a stray ] must not be able to break out of the brackets."""
    return str(name).replace(']', ']]')[:128]


def _dedupe_plan(plan, seen=None):
    """Truncate each physical name to SQL Server's 128-char limit and drop any collision that
    creates (or that already exists in `seen`, letting the reference block skip base columns)."""
    out = []
    seen = set(seen or ())
    for name, src, kind in plan:
        name = _sql_ident(name)
        if name.upper() in seen:
            continue
        seen.add(name.upper()); out.append((name, src, kind))
    return out


def _persave_column_plan(derived_layout, compare_meta):
    """The per-save table's PHYSICAL column order: the Fixture Core layout (grid order, so it
    includes the grid-only audit columns) followed by any curated column the layout omits —
    today the four store-category flags, which are still persisted but no longer displayed.
    SP Saved Plans renders SELECT * over this table, so the physical order IS the display order.

    Reference columns take their DISPLAY header as the physical name ("APR-TO-JUN(2026)ACT GP
    PSF", not "REF1_GP_PSF") — the browse / aggregate / export queries in planning-service
    address them by that name.

    Returns [(physical_name, source_row_key, kind)] with kind in 'curated' | 'num' | 'txt';
    'curated' clones its type from SPACE_PLAN_RESULT, the rest are typed here.
    """
    plan = []
    for c in fixture_core_columns(derived_layout, compare_meta, for_download=False):
        if c['kind'] == 'ref':
            plan.append((c['header'], c['key'], 'num'))
        elif c['kind'] == 'base':
            plan.append((c['key'], c['key'], 'curated'))
        else:
            # Derived columns are typed from `num`, never cloned from SPACE_PLAN_RESULT — see
            # the DIMAPUR_MODEL note in _build_persave_create_sql. A relocated curated column
            # (BOOK_FOLD_CAT, HIGH_ROI_CAT, DIMAPUR_MODEL_ST) is reported as kind 'base' by
            # fixture_core_columns, so it still clones its real type.
            plan.append((c['key'], c['key'], 'num' if c['num'] else 'txt'))
    # Persisted but not displayed: curated columns the layout leaves out.
    _in_layout = {name for name, _s, _k in plan}
    for c in CURATED_COLS:
        if c not in _in_layout:
            plan.append((c, c, 'curated'))
    return _dedupe_plan(plan)


# ── Top-up pass helpers (ST-MAJCAT GT..HT) ────────────────────────────────────
#   Module-level and pure, so they can be unit-tested without driving a whole plan. They are
#   used ONLY by the top-up passes added for the ST MAJ MODEL FIX workbook — no existing
#   column's value depends on them.
def _num(x):
    """Coerce to float; None / blank / non-numeric -> 0.0."""
    try:
        if x is None or x == '':
            return 0.0
        return float(x)
    except (TypeError, ValueError):
        return 0.0


def wb_mround(v, m):
    """Excel MROUND — round half away from zero. MROUND(x, 0) is 0 in Excel."""
    if not m:
        return 0.0
    return math.floor(v / m + 0.5) * m


def wb_roff_step(row, v, gm_step_key='REV_MIN_FIX_1'):
    """The top-up passes' rounding ladder (FixtureCore V4 cols ED / EL / ES).

    Deliberately NOT _roff_step, which FINAL ALGO FIX (ROFF) keeps using: here the sub-0.5
    step is a REV-fix column on GM rows (0.125 otherwise), and there is no <0.25 or <3 rung.

    `gm_step_key` is WHICH REV column supplies that sub-0.5 step, because the passes disagree:
        =IF(v<0.5, MROUND(v, IF($H="GM", $AU, 0.125)), …)      -- $AU = REV MAX-FIX 2
    is what FixtureCore_2026-07-30_V4 carries in BOTH EL (pass 8, MIN FIX CONS) and ES
    (pass 9, REM FIX CONS). Pass 7's ED column is pasted values in that workbook — zero
    formula cells in the whole column — so there is no evidence there and it stays on
    REV MIN-FIX 1, the column this ladder was originally ported with. If the planners confirm
    pass 7 changed too, this default is the single line to flip.
    """
    step = _num(row.get(gm_step_key)) if (row.get('SEG') or '').strip().upper() == 'GM' else 0.125
    if v < 0.5: return wb_mround(v, step)
    if v < 1:   return wb_mround(v, 0.25)
    if v < 2:   return wb_mround(v, 0.5)
    return wb_mround(v, 1)


def flr_installed(row):
    """Workbook Y (ST-FLR FIX) = INSTALLED FLR FIX, and 0 on the NA floor."""
    return 0.0 if (row.get('FL') or '').strip().upper() == 'NA' else _num(row.get('INSTALLED_FIX'))


def greedy_topup(groups, demand_k, balance_k, cum_k, tag_k):
    """One sequential greedy top-up pass. `groups` is an iterable of row lists, one per
    store x floor. Writes two columns per row:

        cum_k = running sum of `demand_k`, in (demand ascending, MAJ_CAT A-Z) order,
                restarting at each group
        tag_k = demand                                       while cum <= balance
                MIN(MAX(balance - cum_before_this_row, 0), demand)   on the straddling row
                0                                                   on every row after it

    i.e. serve the smallest asks first until the floor's leftover balance runs out, so small
    categories all get satisfied and the big ones absorb the shortfall. A negative balance
    grants nothing. `balance_k` is a store x floor figure and so reads the same on every row
    of a group.

    MAJ_CAT breaks equal-demand ties: the workbook leaves those to whatever order its manual
    sort happened to produce, which would make a run non-reproducible here.

    All passes group on store x floor. The workbook's passes 2 and 3 guard their carry-forward
    on 'MO STORES CAT LIST' and 'GM MAX' instead — drag-fill slips, since their own ALGO-4 FIX
    columns all use ST-FLR.
    """
    for grp in groups:
        cum = 0.0
        for row in sorted(grp, key=lambda r: (_num(r.get(demand_k)), str(r.get('MAJ_CAT') or ''))):
            d = _num(row.get(demand_k))
            before, cum = cum, cum + d
            bal = _num(row.get(balance_k))
            row[cum_k] = cum
            row[tag_k] = d if cum <= bal else min(max(bal - before, 0.0), d)


def _ensure_save_log_parking_cols(cur):
    """Self-healing migration for the parking / approval workflow on SPACE_PLAN_SAVE_LOG.

    A run no longer goes live the moment it is saved. It parks as PENDING, is reviewed on the
    Review & Export page, and only an ACCEPTED run is a live plan in SP Saved Plans.
        PLAN_MONTH  the month the run is FOR, captured before the run (a label, not a filter)
        STATUS      PENDING | ACCEPTED | REJECTED | SUPERSEDED
        REVIEWED_*  who decided, when, and why
    Rows saved before this existed have STATUS NULL; every reader treats NULL as ACCEPTED so
    plans already in use do not vanish.
    """
    for col, ddl in (
        ('PLAN_MONTH',  'NVARCHAR(30) NULL'),
        ('STATUS',      'NVARCHAR(20) NULL'),
        ('REVIEWED_BY', 'NVARCHAR(100) NULL'),
        ('REVIEWED_AT', 'DATETIME NULL'),
        ('REVIEW_NOTE', 'NVARCHAR(500) NULL'),
    ):
        try:
            cur.execute(f"""
                IF NOT EXISTS (SELECT 1 FROM sys.columns
                               WHERE object_id = OBJECT_ID('dbo.SPACE_PLAN_SAVE_LOG')
                                 AND name = '{col}')
                  ALTER TABLE dbo.SPACE_PLAN_SAVE_LOG ADD {col} {ddl}
            """)
        except Exception as e:
            logger.warning("[sp/save] %s column check failed (non-fatal): %s", col, e)


def _ensure_save_log_layout_col(cur):
    """Self-healing migration: SPACE_PLAN_SAVE_LOG.LAYOUT_JSON holds the group bands a save was
    written with, so SP Saved Plans can draw the banded header (and its download can merge the
    band cells) without Node re-deriving the layout — and without older saves silently picking
    up a newer layout they were not written with. NVARCHAR(MAX): ~123 names plus band labels."""
    try:
        cur.execute("""
            IF NOT EXISTS (SELECT 1 FROM sys.columns
                           WHERE object_id = OBJECT_ID('dbo.SPACE_PLAN_SAVE_LOG')
                             AND name = 'LAYOUT_JSON')
              ALTER TABLE dbo.SPACE_PLAN_SAVE_LOG ADD LAYOUT_JSON NVARCHAR(MAX) NULL
        """)
    except Exception as e:
        logger.warning("[sp/save] LAYOUT_JSON column check failed (non-fatal): %s", e)


def _build_persave_create_sql(cur, table_name, plan):
    """Build a CREATE TABLE for the per-save table with the columns of `plan` (from
    _persave_column_plan) IN THAT ORDER. Curated columns are typed from SPACE_PLAN_RESULT;
    derived ones have no counterpart there and are typed from the layout's `fmt`. Every
    numeric lands as FLOAT: it binds ~10x faster than DECIMAL in pyodbc fast_executemany
    (no per-value NUMERIC struct) — the main lever for fast bulk inserts.
    Returns (create_sql, kept) where kept is [(physical_name, source_row_key)] in table order."""
    cur.execute("""
        SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH
        FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_NAME = 'SPACE_PLAN_RESULT'
    """)
    meta = {r[0]: ((r[1] or '').lower(), r[2]) for r in cur.fetchall()}
    defs = []
    kept = []   # [(physical_name, source_row_key)] actually created
    for name, src, kind in plan:
        if kind == 'curated':
            info = meta.get(name)
            if not info:
                logger.warning(f"[sp/save] curated column '{name}' missing from SPACE_PLAN_RESULT — "
                               f"skipped (run the matching db-scripts migration to persist it)")
                continue   # no migration for it → can't clone a type, skip as before
            d, maxlen = info
            if d in ('decimal', 'numeric', 'money', 'smallmoney', 'float', 'real'):
                col_type = 'FLOAT'
            elif d in ('char', 'varchar', 'nchar', 'nvarchar'):
                n = 'MAX' if (maxlen is None or maxlen == -1) else maxlen
                col_type = f"{d.upper()}({n})"
            else:
                col_type = d.upper()   # int/bigint/bit/date/datetime/… kept as-is
        else:
            # Derived columns are typed from the layout's `fmt` and are deliberately NOT looked up
            # in SPACE_PLAN_RESULT, even when a same-named column exists there. DIMAPUR_MODEL is
            # the trap: that table carries a legacy `DIMAPUR_MODEL BIT` (the old, unusable
            # SPACE_PLAN_MIN_MAX source), so cloning it truncated the real Snowflake Dimapur model
            # value to 0/1 and SP Saved Plans rendered it as true/false instead of the number.
            col_type = 'FLOAT' if kind == 'num' else 'NVARCHAR(200)'
        defs.append(f"[{name}] {col_type} NULL")
        kept.append((name, src))
    return f"CREATE TABLE dbo.[{table_name}] ({', '.join(defs)})", kept


# ── Background save-job tracking (SPACE_PLAN_SAVE_JOB) ────────────────────────
_job_ctx = threading.local()


def _create_save_job(saved_by, period, plan_month=None):
    """PLAN_MONTH is what ties the job back to its row in Fixture Core.
    NAT_MODEL_PERIOD cannot: several plan months share one model period (SEP-26 and
    OCT-26 both run JUL-SEP), so it identifies a model, not a month. Without it the
    page could only know what was running from its own sessionStorage, which is per
    tab and per origin — a refresh showed "-" for a month still computing.
    """
    try:
        c = get_connection(); cur = c.cursor()
        cur.execute("""
            INSERT INTO dbo.SPACE_PLAN_SAVE_JOB
              (STATUS, PHASE, TOTAL_ROWS, SAVED_ROWS, NAT_MODEL_PERIOD, PLAN_MONTH,
               SAVED_BY, CREATED_AT, UPDATED_AT)
            OUTPUT INSERTED.ID
            VALUES ('running', 'computing', 0, 0, ?, ?, ?, GETDATE(), GETDATE())
        """, (period, (plan_month or None), saved_by))
        row = cur.fetchone(); jid = int(row[0]) if row else None
        c.commit(); cur.close(); c.close()
        return jid
    except Exception as _e:
        logger.warning(f"[sp/job] create job failed: {_e}")
        return None


def _update_save_job(job_id, **fields):
    if not job_id or not fields:
        return
    try:
        set_sql = ', '.join(f"{k} = ?" for k in fields)
        c = get_connection(); cur = c.cursor()
        cur.execute(f"UPDATE dbo.SPACE_PLAN_SAVE_JOB SET {set_sql}, UPDATED_AT = GETDATE() WHERE ID = ?",
                    (*fields.values(), job_id))
        c.commit(); cur.close(); c.close()
    except Exception as _e:
        logger.warning(f"[sp/job] update job {job_id} failed: {_e}")


# ── Export jobs: progress, and download without recomputing ─────────────────────
@router.post('/space-plan/export-start')
def space_plan_export_start(req: SPRequest):
    """Queue an export and return its job id AT ONCE. Does not wait.

    The synchronous export held one HTTP request open for the whole thing — a ~4 minute
    recompute plus up to ~6 minutes of writing — which is why the log filled with
    ConnectionResetError: the browser gave up and the finished work was discarded. Worse,
    the phase a user most wants to watch (the recompute) had no job row at all, so there
    was nothing for a progress bar to read.

    Now: the row is created FIRST, at PHASE='computing', and the work happens on a daemon
    thread. The page polls the row it already knows how to poll, the browser holds nothing
    open, and closing the tab costs nothing — the file is waiting on return.

    The thread runs the ordinary compute path, so an async export cannot drift from a
    normal run; it is the same code with the export build pointed at this job row.
    """
    fmt = 'csv' if str(req.export_fmt or 'xlsx').lower() == 'csv' else 'xlsx'

    # ── CACHE FIRST. The recompute below is ~4 minutes; the file is often already on disk.
    #    This endpoint used to skip straight to it — the header promised "download without
    #    recomputing" while the very next line said PHASE='computing'. Three routine actions
    #    paid a full recompute for a file that already existed:
    #      * exporting the SAME format twice (a re-click, or a download after a sweep),
    #      * exporting xlsx and then csv — _build_exports only writes the ONE format an
    #        async export asked for, so the sibling always missed,
    #      * exporting after a FULL (unfiltered) run, whose background build already wrote it.
    #    Keyed exactly as the writer keys it, so a hit is the same bytes the run produced —
    #    never a lookalike. If the STR CAP config cannot be read the key is unknowable, and
    #    we recompute rather than risk keying on a half-loaded config.
    _state = _strcap_state_for(req)
    _key = None
    if _state is not None:
        _key = _run_key(req, _state) + ('.csv' if fmt == 'csv' else '')
        _hit = _export_cache_get(_key)
        if _hit and _hit.get('path') and os.path.exists(_hit['path']):
            _jid = _create_export_job(_key, fmt, req.saved_by, req.plan_month or '',
                                      _hit.get('rows') or 0)
            if _jid:
                _update_export_job(
                    _jid, STATUS='done', PHASE='done', FILE_PATH=_hit['path'],
                    WRITTEN_ROWS=int(_hit.get('rows') or 0),
                    TOTAL_ROWS=int(_hit.get('rows') or 0),
                    MESSAGE='served from the last run — nothing recomputed')
                logger.info('[sp/export-async] CACHE HIT job %s fmt=%s -> %s (no recompute)',
                            _jid, fmt, _hit['path'])
                return {'ok': True, 'job_id': _jid, 'fmt': fmt, 'status': 'done',
                        'phase': 'done', 'cached': True}

    key_preview = _key or f'pending:{fmt}'
    job_id = _create_export_job(key_preview, fmt, req.saved_by, req.plan_month or '', 0)
    if not job_id:
        return {'ok': False, 'error': 'could not create the export job (database unavailable)'}
    _update_export_job(job_id, PHASE='computing', MESSAGE='recomputing the plan')

    def _worker():
        try:
            # export_csv MUST stay false: this path wants the compute and its cached file,
            # not a FileResponse. The build at the end of the run reports into job_id.
            inner = req.model_copy(update={'export_csv': False, 'async_job': False,
                                           'export_job_id': job_id})
            _execute_space_plan(inner)
        except Exception as e:
            logger.warning('[sp/export-async] job %s failed: %s', job_id, e)
            _update_export_job(job_id, STATUS='error', PHASE='error', MESSAGE=str(e)[:1000])

    threading.Thread(target=_worker, name=f'sp-export-async-{job_id}', daemon=True).start()
    logger.info('[sp/export-async] queued job %s fmt=%s month=%s by=%s',
                job_id, fmt, req.plan_month, req.saved_by)
    return {'ok': True, 'job_id': job_id, 'fmt': fmt, 'status': 'running', 'phase': 'computing'}


@router.get('/space-plan/export-jobs')
def space_plan_export_jobs(user: str = '', limit: int = 8):
    """This user's recent export jobs, newest first.

    THIS is what makes progress survive. The page polls it on mount, so a user who
    clicked Export and then reloaded — or logged in on another machine — re-attaches to
    the running job instead of being offered a fresh 6-minute build. And because the
    eager post-run build also creates jobs, progress shows up without anyone clicking
    Export at all.

    `pct` is computed here rather than in the page so both the strip and any other caller
    agree on it, and so 0 total rows reads as 0 instead of dividing by zero.
    """
    _reap_export_jobs()
    try:
        c = get_connection(); cur = c.cursor()
        cur.execute(f"""
            SELECT TOP {max(1, min(50, int(limit or 8)))}
                   ID, RUN_KEY, FMT, STATUS, PHASE, TOTAL_ROWS, WRITTEN_ROWS,
                   FILE_BYTES, PLAN_MONTH, REQUESTED_BY, MESSAGE,
                   CONVERT(VARCHAR(19), CREATED_AT, 120) AS CREATED_AT,
                   CONVERT(VARCHAR(19), UPDATED_AT, 120) AS UPDATED_AT,
                   DATEDIFF(SECOND, CREATED_AT, ISNULL(UPDATED_AT, GETDATE())) AS ELAPSED_S,
                   CASE WHEN FILE_PATH IS NULL THEN 0 ELSE 1 END AS HAS_FILE
              FROM dbo.SPACE_PLAN_EXPORT_JOB
             WHERE (? = '' OR REQUESTED_BY = ?)
             ORDER BY ID DESC
        """, (user or '', user or ''))
        cols = [d[0] for d in cur.description]
        jobs = [dict(zip(cols, r)) for r in cur.fetchall()]
        cur.close(); c.close()
        for j in jobs:
            tot, wr = j.get('TOTAL_ROWS') or 0, j.get('WRITTEN_ROWS') or 0
            j['pct'] = 100 if j.get('STATUS') == 'done' else (
                min(99, int(wr * 100 / tot)) if tot else 0)
        return {'ok': True, 'jobs': jobs,
                'running': sum(1 for j in jobs if j.get('STATUS') == 'running')}
    except Exception as e:
        logger.warning('[sp/export-job] list failed: %s', e)
        return {'ok': False, 'error': str(e)[:300], 'jobs': []}


@router.get('/space-plan/export-job/{job_id}/file')
def space_plan_export_job_file(job_id: int):
    """Stream a finished job's file. NO recompute, no rebuild.

    This is the endpoint that makes the whole job worthwhile. Export normally runs through
    /execute, so a cache miss re-runs the entire plan before writing a byte — minutes of
    work to hand over a file that already exists on disk. A done job knows its path, so
    the download is a file stream from any session, any tab, any machine.
    """
    # STATUS CODES, not a 200 carrying an error dict. FastAPI turns a returned dict into
    # HTTP 200, and the planning-service proxy only checks response.ok — so an error body
    # would have been streamed to the browser AS the .xlsx, producing a corrupt download
    # instead of a message.
    try:
        c = get_connection(); cur = c.cursor()
        cur.execute("""SELECT STATUS, FILE_PATH, FMT, PLAN_MONTH
                         FROM dbo.SPACE_PLAN_EXPORT_JOB WHERE ID = ?""", (int(job_id),))
        row = cur.fetchone(); cur.close(); c.close()
    except Exception as e:
        raise HTTPException(status_code=500, detail=f'job lookup failed: {str(e)[:200]}')
    if not row:
        raise HTTPException(status_code=404, detail=f'export job {job_id} not found')
    status, path, fmt, plan_month = row
    if status != 'done':
        raise HTTPException(status_code=409, detail=f'export job {job_id} is {status}, not ready yet')
    if not path or not os.path.exists(path):
        # The temp dir is swept on a TTL and cleared by the OS, so a done job can outlive
        # its file. 410 Gone is the honest code: it existed, it does not now.
        raise HTTPException(status_code=410, detail='the file has been cleaned up — export again')
    ext = (fmt or 'xlsx').lower()
    return FileResponse(
        path,
        media_type=('text/csv' if ext == 'csv'
                    else 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
        filename=f"FixtureCore_{(plan_month or 'export').replace(' ', '_')}.{ext}")


@router.post('/space-plan')
def execute_space_plan(req: SPRequest):
    """Thin wrapper: marks the process busy so a background export build parks itself
    instead of competing for the GIL. The compute itself is unchanged in _execute()."""
    with _ComputeBusy():
        return _execute_space_plan(req)


def _execute_space_plan(req: SPRequest):
    t0 = time.time()

    if not req.fy or not req.months:
        return {'ok': False, 'error': 'fy and months are required'}

    # ── Async background job: kick off compute+save in a daemon thread, return job_id now ──
    if req.async_job and req.direct_save and not req.job_id:
        period_lbl = (str(req.period).strip() if req.period else '') or 'current'
        job_id = _create_save_job(req.saved_by or 'system', period_lbl,
                                  (str(req.plan_month).strip().upper()[:30]
                                   if getattr(req, 'plan_month', None) else None))

        def _worker(req_data, jid):
            try:
                _job_ctx.job_id = jid
                execute_space_plan(SPRequest(**{**req_data, 'async_job': False, 'job_id': jid}))
            except Exception as e:
                logger.error(f"[sp/job] job {jid} failed: {e}", exc_info=True)
                _update_save_job(jid, STATUS='error', PHASE='error', MESSAGE=str(e)[:500])
            finally:
                _job_ctx.job_id = None

        logger.info(f"[sp/job] started background save job id={job_id} period={period_lbl} "
                    f"(stores={len(req.st_cds or [])} states={len(req.states or [])} refs={len(req.compare_refs or [])})")
        threading.Thread(target=_worker, args=(req.dict(), job_id), daemon=True).start()
        return {'ok': True, 'async': True, 'job_id': job_id}

    fy_clean = str(req.fy).replace("'", '')
    plan_months = [int(m) for m in req.months]
    plan_dt = req.plan_dt or datetime.utcnow().strftime('%Y-%m-%d')
    app_divs = req.app_divs or ['MENS', 'LADIES', 'KIDS']

    # Build filter snippets (same variable names as JS)
    st_filt     = _in_list(req.st_cds, 'r.ST_CD')
    st_filt_sf  = _in_list(req.st_cds, 'sf.ST_CD')
    st_filt_mc  = _in_list(req.st_cds, 'ST_CD')
    state_filt  = _in_list(req.states, 'sm.STATE')
    div_filt    = _in_list(req.divs,   'pm.DIV')
    months_csv  = ', '.join(str(m) for m in plan_months)

    conn = get_connection()
    cursor = conn.cursor()
    # pyodbc's default arraysize is 1 — every row is a separate ODBC round trip. This
    # execute pulls several multi-hundred-thousand-row result sets (SALE_BGT_DATA
    # aggregates ~2.6M groups, LYSP ~101k, ST-MAJCAT-FIX ~216k), so the default made
    # transport, not SQL, the cost. Same value df_gandola.py already uses.
    cursor.arraysize = 10000

    try:
        # ── Load LYSP data (reference months) ─────────────────────────
        # The selected months are a REFERENCE: one month -> that month's LYSP;
        # multiple months -> the AVERAGE per store x category across those months
        # (e.g. May+Jun -> (May+Jun)/2), not the sum.
        cursor.execute(f"""
            SELECT r.ST_CD, pm.DIV, pm.SUB_DIV, pm.SSN, pm.MAJ_CAT, pm.SEG,
                   AVG(ISNULL(r.LYSP_SALE_Q,0)) AS LYSP_SALE_Q,
                   AVG(ISNULL(r.LYSP_SALE_V,0)) AS LYSP_SALE_V,
                   AVG(ISNULL(r.LYSP_AVG_STK_Q,0)) AS LYSP_STK_Q,
                   AVG(ISNULL(r.LYSP_AVG_STK_V,0)) AS LYSP_STK_V,
                   AVG(ISNULL(r.LYSP_GM_VAL,0))    AS LYSP_GM_V
            FROM dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA r WITH (NOLOCK)
            INNER JOIN dbo.PRODUCT_MASTER pm WITH (NOLOCK) ON pm.MAJ_CAT = r.MAJ_CAT
            INNER JOIN dbo.ST_MASTER sm WITH (NOLOCK) ON sm.ST_CD = r.ST_CD
            WHERE r.FY_YEAR = '{fy_clean}'
              AND r.FY_MONTH IN ({months_csv})
              AND pm.DIV IS NOT NULL AND pm.DIV <> ''
              AND pm.SUB_DIV IS NOT NULL AND pm.SUB_DIV <> ''
              AND pm.SSN IS NOT NULL AND pm.SSN <> ''
              {st_filt} {state_filt} {div_filt}
            GROUP BY r.ST_CD, pm.DIV, pm.SUB_DIV, pm.SSN, pm.MAJ_CAT, pm.SEG
        """)
        lysp_records = _rows_to_dicts(cursor)

        # ── Store floor master ────────────────────────────────────────
        cursor.execute(f"""
            SELECT sf.ST_CD, sf.FL,
                   ISNULL(sf.INSTALLED_FIX,0) AS INSTALLED_FIX,
                   ISNULL(sf.FL_AREA,0) AS FL_AREA,
                   -- Store-level fields (STAT / STATE / OP_DT / ST_AREA) live ONLY in ST_MASTER.
                   -- They were dropped from SPACE_PLAN_STORE_FLOOR (db-script 61); the store-floor
                   -- master now carries floor-grain fields only.
                   ISNULL(TRY_CONVERT(FLOAT, sm.AREA),0) AS ST_AREA,
                   ISNULL(sf.ST_TTL_FIX,0) AS ST_TTL_FIX,
                   UPPER(ISNULL(sm.STATUS,'OLD')) AS STAT,
                   sm.STATE AS STATE,
                   sm.OP_DATE AS OP_DT,
                   ISNULL(sm.ST_NM,'') AS ST_NM,
                   UPPER(ISNULL(sm.STATUS,'OLD')) AS STORE_STATUS
            FROM dbo.SPACE_PLAN_STORE_FLOOR sf WITH (NOLOCK)
            LEFT JOIN dbo.ST_MASTER sm WITH (NOLOCK) ON sm.ST_CD = sf.ST_CD
            WHERE 1=1 {st_filt_sf}
            ORDER BY sf.ST_CD, sf.FL
        """)
        floor_records = _rows_to_dicts(cursor)

        # ── Min-Max rules (scoped to a National Model period) ──
        # PERIOD here is year-tagged ('OCT-26') while SPACE_PLAN_NAT_MODEL is not ('OCT'),
        # and one req.period filters both — see period_predicate for the whole story and
        # why the ORDER BY is load-bearing rather than cosmetic.
        cursor.execute(f"""
            SELECT DIV, SUB_DIV, MAJ_CAT, SSN,
                   ISNULL(MIN_FIX,0) AS MIN_FIX, ISNULL(MAX_FIX,9999) AS MAX_FIX,
                   GM_MIN, GM_MAX, GM_MIN_DIMAPUR, GM_MAX_DIMAPUR,
                   ISNULL(GM_LISTING,'') AS GM_LISTING,
                   ISNULL(NAT_MODEL,0) AS NAT_MODEL, ISNULL(DIMAPUR_MODEL,0) AS DIMAPUR_MODEL,
                   ISNULL(NAT_NEW_MODEL,0) AS NAT_NEW_MODEL,
                   NAT_MODEL_VAL, MAJ_STAT,
                   REV_MIN_FIX_1, REV_MAX_FIX_1, REV_MIN_FIX_2, REV_MAX_FIX_2
            FROM dbo.SPACE_PLAN_MIN_MAX WITH (NOLOCK)
            WHERE {period_predicate('PERIOD', req.period)}
            ORDER BY {period_order_by('PERIOD', req.period)}
        """)
        minmax_records = _rows_to_dicts(cursor)
        if not minmax_records:
            logger.warning("[sp/execute] SPACE_PLAN_MIN_MAX returned 0 rows for period %r — "
                           "GM bounds, DIMAPUR/NAT_NEW_MODEL and all four REV MIN/MAX-FIX "
                           "columns will be 0 on every row.", req.period)

        # ── National Model (dimension-aware) for the selected period + store attrs ──
        nat_model_records = []
        store_attr_records = []
        store_model_status_records = []
        if req.period:
            cursor.execute(f"""
                SELECT DIV, SUB_DIV, MAJ_CAT, SSN, DIM_TYPE, DIM_KEY, MIN_FIX, MAX_FIX, NAT_MODEL
                FROM dbo.SPACE_PLAN_NAT_MODEL WITH (NOLOCK)
                WHERE {period_predicate('PERIOD', req.period, allow_null_fallback=False)}
            """)
            nat_model_records = _rows_to_dicts(cursor)
            if nat_model_records:
                # STATE / WINTER_GROUP / PUJA_STAT are dimension attributes added to
                # ST_MASTER by the Store-Master upload migration (planning-service
                # upload.js). On a DB where that upload hasn't run yet the columns are
                # absent — select only what exists so National-Model compute never
                # hard-fails; missing dims fall back to '' (that STATE_PUJA/WINTER rule
                # simply won't match) and we log it so the gap isn't silent.
                dim_cols = ('STATE', 'WINTER_GROUP', 'PUJA_STAT')
                cursor.execute("""
                    SELECT name FROM sys.columns
                    WHERE object_id = OBJECT_ID('dbo.ST_MASTER')
                      AND name IN ('STATE','WINTER_GROUP','PUJA_STAT')
                """)
                have = {row[0].upper() for row in cursor.fetchall()}
                missing = [c for c in dim_cols if c not in have]
                if missing:
                    logger.warning(
                        "[sp/execute] ST_MASTER missing dimension column(s) %s — "
                        "National-Model STATE_PUJA/WINTER dimensioning will not apply "
                        "for those keys. Run a Store Master upload (or ALTER TABLE) to add them.",
                        ", ".join(missing),
                    )
                col_expr = ", ".join(
                    c if c in have else f"CAST('' AS NVARCHAR(50)) AS {c}"
                    for c in dim_cols
                )
                cursor.execute(f"SELECT ST_CD, {col_expr} FROM dbo.ST_MASTER WITH (NOLOCK)")
                store_attr_records = _rows_to_dicts(cursor)
                # Store MODEL_STATUS for this period -> primary DIM_KEY for the match
                cursor.execute(f"""
                    SELECT ST_CD, MODEL_STATUS FROM dbo.SPACE_STORE_MODEL_STATUS WITH (NOLOCK)
                    WHERE {period_predicate('PERIOD', req.period, allow_null_fallback=False)}
                """)
                store_model_status_records = _rows_to_dicts(cursor)
                if not store_model_status_records:
                    # MIN / MAXI are MODEL_STATUS values, so where this is empty those two
                    # DIM_KEYs are unreachable and matching falls through to the store's
                    # STATE / PUJA_STAT. Only 'NOV' is loaded today — a data gap, named here
                    # rather than left to look like a matching bug.
                    logger.warning("[sp/execute] SPACE_STORE_MODEL_STATUS has no rows for "
                                   "period %r — MIN / MAXI DIM_KEYs cannot be selected; "
                                   "matching falls back to STATE / PUJA_STAT.", req.period)
                logger.info(f"[sp/execute] National Model rows={len(nat_model_records)} "
                            f"store_attrs={len(store_attr_records)} model_status={len(store_model_status_records)}")

        # ── Model consumption % ───────────────────────────────────────
        cursor.execute(f"""
            SELECT ST_CD, SSN, ISNULL(MODEL_CONS_PCT,0.5) AS MODEL_CONS_PCT
            FROM dbo.SPACE_PLAN_MODEL_CONS WITH (NOLOCK)
            WHERE 1=1 {st_filt_mc}
        """)
        model_cons_records = _rows_to_dicts(cursor)

        # ── Store category flags ──────────────────────────────────────
        cursor.execute(f"""
            SELECT ST_CD,
                   ISNULL(NON_GM_ST,0)      AS NON_GM_ST,
                   ISNULL(NON_GM_ST_CAT,'') AS NON_GM_ST_CAT,
                   ISNULL(MO_ST_ONLY,0)     AS MO_ST_ONLY,
                   ISNULL(MO_ST_CAT_LIST,'')AS MO_ST_CAT_LIST,
                   ISNULL(DIMAPUR_MODEL_ST,0)   AS DIMAPUR_MODEL_ST,
                   ISNULL(HIGH_ROI_CAT,'')  AS HIGH_ROI_CAT,
                   ISNULL(BOOK_FOLD_ST,0)   AS BOOK_FOLD_ST,
                   ISNULL(BOOK_FOLD_CAT,'') AS BOOK_FOLD_CAT,
                   ISNULL(NON_STR_CAP_ST,0) AS NON_STR_CAP_ST,
                   BGT_STR
            FROM dbo.SPACE_PLAN_STORE_CAT WITH (NOLOCK)
            WHERE 1=1 {st_filt_mc}
        """)
        store_cat_records = _rows_to_dicts(cursor)

        # ── Store book-fold / Dimapur flags — sourced from ST_MASTER ──────────
        #   BK_FLD_STATUS ('BOOK-FOLD' | 'NRML') and IS_DIMAPUR_MODEL ('Y' | 'N') are
        #   maintained on the Store Master, which is always loaded. They used to come from
        #   SPACE_PLAN_STORE_CAT, a file that has never been uploaded on this DB — leaving
        #   both flags permanently 0 and silently disabling the book-fold density uplift
        #   and the GM Dimapur-model swap. ST_MASTER is authoritative for these two; every
        #   other flag (HIGH_ROI_CAT included) still comes from SPACE_PLAN_STORE_CAT above.
        cursor.execute(f"""
            SELECT ST_CD,
                   CASE WHEN UPPER(LTRIM(RTRIM(ISNULL(BK_FLD_STATUS,'')))) = 'BOOK-FOLD'
                        THEN 1 ELSE 0 END AS BOOK_FOLD_ST,
                   CASE WHEN UPPER(LTRIM(RTRIM(ISNULL(IS_DIMAPUR_MODEL,'')))) = 'Y'
                        THEN 1 ELSE 0 END AS DIMAPUR_MODEL_ST
            FROM dbo.ST_MASTER WITH (NOLOCK)
            WHERE 1=1 {st_filt_mc}
        """)
        _st_flag_records = _rows_to_dicts(cursor)

        # Merge onto the store-cat rows by ST_CD, creating a row for stores the (possibly
        # empty) Store Cat master doesn't mention. ST_MASTER wins for these two keys.
        _store_cat_rows = len(store_cat_records)
        _by_st = {r['ST_CD']: r for r in store_cat_records}
        for _f in _st_flag_records:
            _row = _by_st.setdefault(_f['ST_CD'], {'ST_CD': _f['ST_CD']})
            _row['BOOK_FOLD_ST'] = _f['BOOK_FOLD_ST']
            _row['DIMAPUR_MODEL_ST'] = _f['DIMAPUR_MODEL_ST']
        store_cat_records = list(_by_st.values())
        logger.info(
            "[sp/execute] store flags from ST_MASTER: book-fold=%d dimapur=%d of %d stores; "
            "SPACE_PLAN_STORE_CAT rows=%d (source of HIGH_ROI_CAT)",
            sum(r['BOOK_FOLD_ST'] for r in _st_flag_records),
            sum(r['DIMAPUR_MODEL_ST'] for r in _st_flag_records),
            len(_st_flag_records), _store_cat_rows,
        )
        if _store_cat_rows == 0:
            logger.warning("[sp/execute] SPACE_PLAN_STORE_CAT is empty — NON_GM_ST, "
                           "MO_ST_ONLY, NON_STR_CAP_ST and BGT_STR will all be blank/0. "
                           "Upload the Store Cat master to enable them.")

        # ── High-ROI window per category — MASTER_HIGH_ROI_CAT ────────────────
        #   MAJ_CAT -> 'FEB TO JUN' | 'FEB TO OCT' | 'JUL TO OCT'. Category-grain, which is
        #   how MIN FLR-PSF ACH% actually uses it; the old source (SPACE_PLAN_STORE_CAT) was
        #   store-grain and never loaded.
        try:
            cursor.execute("""
                SELECT MAJ_CAT, ISNULL(HIGH_ROI_CAT,'') AS HIGH_ROI_CAT
                FROM dbo.MASTER_HIGH_ROI_CAT WITH (NOLOCK)
                WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> ''
            """)
            high_roi_records = _rows_to_dicts(cursor)
        except pyodbc.Error as _e:
            high_roi_records = []
            logger.warning("[sp/execute] MASTER_HIGH_ROI_CAT unavailable (%s) — HIGH_ROI_CAT "
                           "will be blank and MIN FLR-PSF ACH% will use the standard band.", _e)
        logger.info("[sp/execute] MASTER_HIGH_ROI_CAT rows=%d", len(high_roi_records))

        # MAJ_CAT_MIN_MAX_MASTER is deliberately NOT read here any more. It briefly backfilled
        # GM MIN / GM MAX, but it has no month and no Dimapur columns, so on any plan whose month
        # was missing from SPACE_PLAN_GM_MIN_MAX_MONTH it half-filled the band: GM MIN / GM MAX
        # carrying that master's numbers while both DIMAPUR columns sat at 0. All four now come
        # from the month-wise table below, or all four are blank.

        # ── Dimapur model — Snowflake ST_MAJ_CAT_MONTH_WISE_DIMAPUR_MODEL_MASTER ──
        #   Grain: MAJ_CAT x SSN x FY x FY_MONTH -> DIMAPUR_MODEL (3,402 rows, 126 categories,
        #   12 months, 3 fiscal years). NO store dimension — a national per-category model, so
        #   every store reads the same value and only IS_DIMAPUR_MODEL='Y' stores consume it.
        #   Matched on MAJ_CAT + year + month. SSN is deliberately NOT part of the key: every
        #   category in this master has exactly one SSN, so MAJ_CAT x FY x FY_MONTH is already
        #   unique (verified: 3,402 groups, 0 duplicates) and dropping SSN is lossless —
        #   coverage is identical either way, with zero SSN clashes against PRODUCT_MASTER.
        #   NO averaging: the month is collapsed with MAX over the selected plan months (the
        #   value varies across months on only ~13% of groups, so it is a small collapse).
        #   Replaces SPACE_PLAN_MIN_MAX.DIMAPUR_MODEL, a BIT column holding only 0/NULL on all
        #   3,108 rows — so the Dimapur swap could previously only ever yield 0.
        #   The old source, SPACE_PLAN_MIN_MAX.DIMAPUR_MODEL, is a BIT column holding only
        #   0/NULL on all 3,108 rows — so the Dimapur swap could only ever yield 0.
        #   IMPORTANT: this master is keyed by the PLAN fiscal year, not `req.fy`. `req.fy` is
        #   the LYSP/sales REFERENCE year (pick "JUL-TO-SEP(2025)LYSP" and it is 2025-26), so
        #   querying with it returns nothing and every Dimapur model silently reads 0. Derive
        #   the FY from plan_dt on an Apr-Mar fiscal calendar instead.
        def _fy_from_plan_dt(s):
            try:
                y, m = int(str(s)[:4]), int(str(s)[5:7])
            except Exception:
                return None
            y1 = y if m >= 4 else y - 1
            return f"{y1}-{str(y1 + 1)[2:]}"

        #   The MONTHS must come from the PLAN PERIOD, not from `plan_months`. `plan_months` is
        #   `req.months` — the sales/LYSP REFERENCE window from the month pickers. If that window
        #   reaches into e.g. NOV, a JUL plan would pick up NOV models (winter categories showed
        #   0.125 on a July run). The National Model period ('JUL-SEP', 'OCT', 'DEC-JAN',
        #   'FEB-JUN', 'JUN', …) is the actual plan window, so expand that instead.
        _FISCAL_ORDER = ['APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP',
                         'OCT', 'NOV', 'DEC', 'JAN', 'FEB', 'MAR']

        def _months_from_period(p):
            """'JUL-SEP' -> [JUL,AUG,SEP]; 'OCT' -> [OCT]; 'FEB-JUN' -> [FEB,MAR,APR,MAY,JUN]
            (wraps across the fiscal year end). A trailing year token ('JUL-SEP-26') is ignored.
            Returns [] when nothing recognisable is found."""
            toks = [t for t in re.split(r'[^A-Za-z]+', str(p or '').upper()) if t]
            toks = [t[:3] for t in toks if t[:3] in _FISCAL_ORDER]
            if not toks:
                return []
            if len(toks) == 1:
                return toks
            a, b = _FISCAL_ORDER.index(toks[0]), _FISCAL_ORDER.index(toks[-1])
            span = (b - a) % 12
            return [_FISCAL_ORDER[(a + i) % 12] for i in range(span + 1)]

        # ── GM MIN / MAX (+ DIMAPUR) — SPACE_PLAN_GM_MIN_MAX_MONTH ────────────
        #   THE source of all four GM columns. Month-wise by MAJ_CAT; we read the FIRST plan
        #   month, since the band constrains the period being planned into.
        #   Replaces two earlier sources: MAJ_CAT_MIN_MAX_MASTER (GM MIN / GM MAX only, no
        #   month) and SPACE_PLAN_MIN_MAX (the DIMAPUR pair — dead, 0 on all 3,108 rows because
        #   the loader that fed it dropped those columns).
        # ── THE RUN'S FIRST PLAN MONTH, as a calendar (year, month) ────────────
        # Hoisted out of the GM block below because TWO month-wise masters now need it:
        # SPACE_PLAN_GM_MIN_MAX_MONTH and (since 2026-08-19) the month-wise
        # ST_FLR_SUBDIVISION layout. Deriving it twice is how the two would drift apart.
        #
        # It comes from the PLAN PERIOD, not from plan_months — see the note above
        # _months_from_period. plan_months is the LYSP reference window from the month
        # pickers; if that window reaches into NOV, a JUL plan would pick up NOV data.
        # plan_months[0] is only the fallback when no period is selected.
        _pm_names = _months_from_period(req.period)
        _first = (_pm_names[0] if _pm_names else None)
        if _first:
            _ord = _FISCAL_ORDER.index(_first) + 1                  # fiscal ordinal, Apr=1
        else:
            _ord = int(plan_months[0]) if plan_months else 1
        _fy_start = (int(str(plan_dt)[:4]) if int(str(plan_dt)[5:7]) >= 4
                     else int(str(plan_dt)[:4]) - 1)
        _plan_cal_m = (_ord + 3) if _ord <= 9 else (_ord - 9)       # fiscal -> calendar month
        _plan_cal_y = _fy_start if _ord <= 9 else _fy_start + 1
        _period_month_date = f"{_plan_cal_y:04d}-{_plan_cal_m:02d}-01"

        # ── THE LAYOUT MONTH — the month setup the user picked, NOT the period ──────
        # These are two different questions and they have different answers:
        #
        #   GM MIN/MAX  asks "what band constrains the period being planned into?"
        #               -> the period's FIRST month. Unchanged.
        #   THE LAYOUT  asks "where does this sub-division physically sit right now?"
        #               -> the month being planned. A store re-lays its floors month by
        #                  month, so JUL's layout is not SEP's.
        #
        # Deriving the layout from the period is wrong whenever a period spans months, and
        # the live SPACE_PLAN_MONTH_CONFIG proves it: the AUG-26 and SEP-26 setups both
        # carry PERIOD='JUL-SEP', so a period-derived layout would read JUL for all three
        # of AUG, SEP and JUL — and JUL-2026 is not even in the uploaded span, so both
        # would silently fall back to the legacy layout.
        #
        # plan_month ('OCT-26') is preferred over plan_dt because it carries its own year
        # explicitly, so no fiscal-year inference is needed and it cannot be knocked a
        # year out the way the source workbook's own headers were.
        # Derived by layout_month_of() in utils/helpers.py, NOT locally — the Snowflake
        # engine needs the identical answer, and a second copy here is how the two space
        # plans would disagree about which month they were planning.
        _layout_month_date, _layout_src = layout_month_of(req.plan_month, plan_dt)
        if not _layout_month_date:
            _layout_month_date, _layout_src = _period_month_date, f"period {req.period!r} (fallback)"
        logger.info("[sp/execute] layout month = %s (from %s); GM MIN/MAX month = %s (from %s)",
                    _layout_month_date, _layout_src, _period_month_date,
                    f"period {req.period!r}" if _first else f"plan_months[0]={_ord}")

        gm_month_records = []
        try:
            _cal_y, _cal_m = _plan_cal_y, _plan_cal_m
            cursor.execute(f"""
                SELECT MAJ_CAT, MIN_FIX, MAX_FIX, MIN_FIX_DIMAPUR, MAX_FIX_DIMAPUR
                FROM dbo.SPACE_PLAN_GM_MIN_MAX_MONTH WITH (NOLOCK)
                WHERE CAL_YEAR = {int(_cal_y)} AND CAL_MONTH = {int(_cal_m)}
            """)
            gm_month_records = _rows_to_dicts(cursor)
            logger.info("[sp/execute] GM MIN/MAX month-wise: %d rows for %04d-%02d "
                        "(first plan month %s)", len(gm_month_records), _cal_y, _cal_m,
                        _first or _ord)
            if not gm_month_records:
                cursor.execute("SELECT DISTINCT CAL_YEAR, CAL_MONTH FROM "
                               "dbo.SPACE_PLAN_GM_MIN_MAX_MONTH ORDER BY CAL_YEAR, CAL_MONTH")
                _have = [f"{r[0]}-{r[1]:02d}" for r in cursor.fetchall()]
                logger.warning("[sp/execute] GM MIN/MAX: NO rows for %04d-%02d. Loaded months: "
                               "%s. All four GM columns will be blank and REV MAX-FIX 2 "
                               "degrades to plain Max Fix.", _cal_y, _cal_m, ','.join(_have))
        except pyodbc.Error as _e:
            gm_month_records = []
            logger.warning("[sp/execute] SPACE_PLAN_GM_MIN_MAX_MONTH unavailable (%s) — all four "
                           "GM columns will be blank.", _e)

        dimapur_model_records = []
        _model_fy = _fy_from_plan_dt(plan_dt) or fy_clean
        try:
            _mn = _months_from_period(req.period)
            _msrc = f"period '{req.period}'"
            if not _mn:
                # No period selected — fall back to the plan date's own month.
                try:
                    _mn = [_FISCAL_ORDER[[4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3]
                                         .index(int(str(plan_dt)[5:7]))]]
                    _msrc = f"plan_dt month ({plan_dt})"
                except Exception:
                    _mn = [(_FY_MONTH_NAME.get(m) or '').upper() for m in plan_months]
                    _mn = [m for m in _mn if m]
                    _msrc = 'reference months (last resort)'
            if _mn:
                _sf = get_snowflake_connection()
                _sfc = _sf.cursor()
                _in = ",".join("'" + m + "'" for m in _mn)
                _sfc.execute(f"""
                    SELECT MAJ_CAT, MAX(DIMAPUR_MODEL) AS DIMAPUR_MODEL
                    FROM ST_MAJ_CAT_MONTH_WISE_DIMAPUR_MODEL_MASTER
                    WHERE FY = '{san_str(_model_fy)}' AND UPPER(FY_MONTH) IN ({_in})
                    GROUP BY MAJ_CAT
                """)
                dimapur_model_records = [
                    {'MAJ_CAT': (r[0] or '').strip(), 'DIMAPUR_MODEL': float(r[1] or 0)}
                    for r in _sfc.fetchall()
                ]
                if not dimapur_model_records:
                    _sfc.execute("SELECT DISTINCT FY FROM "
                                 "ST_MAJ_CAT_MONTH_WISE_DIMAPUR_MODEL_MASTER")
                    _have = [str(x[0]) for x in _sfc.fetchall()]
                    logger.warning("[sp/execute] Dimapur model: NO rows for plan FY=%s months=%s. "
                                   "FY values present: %s. Dimapur stores fall back to the "
                                   "standard INPUT NAT MODEL.", _model_fy, ",".join(_mn), _have)
                _sfc.close(); _sf.close()
            logger.info("[sp/execute] Dimapur model rows from Snowflake=%d "
                        "(plan_fy=%s [ref fy=%s] months=%s from %s, grain=MAJ_CAT, MAX)",
                        len(dimapur_model_records), _model_fy, fy_clean, ",".join(_mn), _msrc)
        except Exception as _e:
            dimapur_model_records = []
            logger.warning("[sp/execute] Snowflake Dimapur model unavailable (%s) — Dimapur "
                           "stores fall back to the standard INPUT NAT MODEL.", _e)

        # ── Previous plan OLD_FIX ─────────────────────────────────────
        cursor.execute(f"""
            SELECT ST_CD, FL, DIV, SUB_DIV, ISNULL(MAJ_CAT,'') AS MAJ_CAT, SSN,
                   ISNULL(FIX_SUBDIV,0) AS OLD_FIX
            FROM dbo.SPACE_PLAN_RESULT WITH (NOLOCK)
            WHERE PLAN_DT = (
                SELECT MAX(PLAN_DT) FROM dbo.SPACE_PLAN_RESULT WITH (NOLOCK)
                WHERE CONVERT(VARCHAR(10),PLAN_DT,120) < '{plan_dt}' {st_filt_mc}
            ) {st_filt_mc}
        """)
        old_fix_records = _rows_to_dicts(cursor)

        # ── Monthly data — all 12 FY months (for season metrics) ─────
        cursor.execute(f"""
            SELECT r.ST_CD, pm.DIV, pm.SUB_DIV, pm.MAJ_CAT, pm.SSN, r.FY_MONTH,
                   SUM(ISNULL(r.LYSP_SALE_Q,0)) AS MQ,
                   SUM(ISNULL(r.LYSP_SALE_V,0)) AS MV
            FROM dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA r WITH (NOLOCK)
            INNER JOIN dbo.PRODUCT_MASTER pm WITH (NOLOCK) ON pm.MAJ_CAT = r.MAJ_CAT
            WHERE r.FY_YEAR = '{fy_clean}'
              AND pm.DIV IS NOT NULL AND pm.DIV <> '' {st_filt}
            GROUP BY r.ST_CD, pm.DIV, pm.SUB_DIV, pm.MAJ_CAT, pm.SSN, r.FY_MONTH
        """)
        monthly_records = _rows_to_dicts(cursor)

        # ── Product Master extra columns ──────────────────────────────
        cursor.execute("""
            SELECT MAJ_CAT, SSN,
                   MAX(ISNULL(ACP,0))          AS ACP,
                   MAX(ISNULL(ASP,0))          AS ASP,
                   MAX(ISNULL(DENSITY_7FT,0))  AS DENSITY_7FT,
                   MAX(ISNULL(ACC_DENSITY,0))  AS ACC_DENSITY,
                   -- DNSTY NRML = DENSITY_7FT ; DNSTY BOOK FOLD = BOOK_FOLD_DENSITY.
                   -- FINAL DNSTY switches between the two (see _final_density).
                   -- BOOK_FOLD_ACC_DNSTY is deliberately NOT loaded: it is an accessories
                   -- density (a byte-for-byte copy of ACC_DENSITY on all 390 master rows),
                   -- not a fixture density, and nothing in the plan calculates with it.
                   MAX(ISNULL(BOOK_FOLD_DENSITY,0)) AS BOOK_FOLD_DENSITY,
                   MAX(ISNULL(MAJ_CAT_ST,''))  AS MAJ_CAT_ST,
                   -- Category-grain book-fold flag ('NO' / 'YES-NEW' / 'YES-OLD').
                   -- Previously taken from SPACE_PLAN_STORE_CAT (store-grain, never loaded).
                   MAX(ISNULL(BOOK_FOLD_CAT,'')) AS BOOK_FOLD_CAT
            FROM dbo.PRODUCT_MASTER WITH (NOLOCK)
            WHERE MAJ_CAT IS NOT NULL AND SSN IS NOT NULL AND SSN <> ''
            GROUP BY MAJ_CAT, SSN
        """)
        pm_records = _rows_to_dicts(cursor)

        # ── Authoritative category universe (all DIV/SUB_DIV/MAJ_CAT/SSN from PRODUCT_MASTER) ──
        cursor.execute("""
            SELECT DISTINCT SEG, DIV, SUB_DIV, MAJ_CAT, SSN
            FROM dbo.PRODUCT_MASTER WITH (NOLOCK)
            WHERE DIV IS NOT NULL AND DIV <> ''
              AND SUB_DIV IS NOT NULL AND SUB_DIV <> ''
              AND MAJ_CAT IS NOT NULL AND MAJ_CAT <> ''
              AND SSN IS NOT NULL AND SSN <> ''
        """)
        pm_universe_records = _rows_to_dicts(cursor)

        # ── Store-floor layout (which DIV/SUB_DIV sit on which floor per store) ──
        # MONTH-WISE since 2026-08-19. A sub-division can sit on a different floor in
        # different months (19,317 of 28,329 store x sub-div pairs move across an 18-month
        # span), so the layout is read for THE RUN'S FIRST PLAN MONTH — the same month
        # SPACE_PLAN_GM_MIN_MAX_MONTH uses, derived once above.
        #
        # A space plan result is store x floor x category with NO month dimension, so one
        # month's layout has to stand for the run; the first plan month is the one the
        # period is planning into.
        #
        # FALLBACK, and why it is not silent: rows uploaded before this change carry
        # MONTH_DATE IS NULL and are kept as a fallback generation. A plan month outside
        # the uploaded span would otherwise return ZERO layout rows — and zero layout
        # means zero categories on every floor, i.e. an empty plan that raises no error.
        # That failure mode is exactly what made SPACE_PLAN_FLOOR_DIV and the OCT National
        # Model look fine while producing nothing. So: try the month, fall back to the
        # legacy generation, and say which one was used.
        def _read_layout(where_month):
            cursor.execute(f"""
                SELECT ST_CD, FINAL_FLR, SEG, DIV, SUB_DIV
                FROM dbo.ST_FLR_SUBDIVISION WITH (NOLOCK)
                WHERE DIV IS NOT NULL AND DIV <> ''
                  AND SUB_DIV IS NOT NULL AND SUB_DIV <> ''
                  AND FINAL_FLR IS NOT NULL AND FINAL_FLR <> ''
                  AND {where_month}
                  {st_filt_mc}
            """)
            return _rows_to_dicts(cursor)

        layout_records = _read_layout(f"MONTH_DATE = '{_layout_month_date}'")
        layout_month_used = _layout_month_date
        if layout_records:
            logger.info("[sp/execute] layout: %d rows for %s", len(layout_records), _layout_month_date)
        else:
            layout_records = _read_layout('MONTH_DATE IS NULL')
            layout_month_used = 'legacy (no month)'
            cursor.execute("SELECT DISTINCT CONVERT(VARCHAR(7), MONTH_DATE, 23) FROM "
                           "dbo.ST_FLR_SUBDIVISION WHERE MONTH_DATE IS NOT NULL "
                           "ORDER BY 1")
            _have = [r[0] for r in cursor.fetchall()]
            logger.warning("[sp/execute] layout: NO month-wise rows for %s — fell back to the "
                           "legacy (MONTH_DATE IS NULL) layout, %d rows. Months loaded: %s. "
                           "Upload the month-wise ST-FLR master covering %s to use it.",
                           _layout_month_date, len(layout_records),
                           ', '.join(_have) or 'none', _layout_month_date)
            if not layout_records:
                logger.error("[sp/execute] layout is EMPTY for %s AND has no legacy rows — every "
                             "floor will have zero categories and the plan will be empty.",
                             _layout_month_date)

        # ── STR CAP season-aware configs (latest 3M / 4M reference) + BGT sale Q ──
        #   Feeds NEXT_4_TTL_BGT_SALE_BGT_Q. Each ref entry = {ssn, fy, months(fiscal)}.
        import json as _json
        # Returns (by_ssn, vat_by).
        #
        # vat_by is the PER-MONTH weight, keyed (ssn, fy, fiscal_month) → percent. It is
        # deliberately a separate map rather than a third slot in the (fy, month) tuple:
        # that tuple is destructured as a pair both below (building _bgt_fys) and in
        # space_plan.py's _bq, so widening it would break two call sites silently.
        # 0 is a MEANINGFUL value here (the month contributes nothing), so the guard is >= 0;
        # a `> 0` test would quietly turn a deliberate 0 into the default.
        # Kept as TWO maps, never merged: the 3M and 4M references are independent, so the same
        # (ssn, fy, month) can legitimately carry a different VAT in each. Merging would let the
        # 4M weight silently overwrite the 3M one and bleed into the A side of the cap.
        strcap_3m, strcap_3m_vat = _load_strcap(cursor, '3M', req.strcap_3m_id)
        strcap_4m, strcap_4m_vat = _load_strcap(cursor, '4M', req.strcap_4m_id)
        # MIN CAP, months AND percents — each month enters the gate's min scaled by its own
        # box (see STAGE 17). Loaded ONLY when the request names a reference: unlike 3M/4M,
        # an absent id here means NO GATE, never "the latest one".
        strcap_mc, strcap_mc_vat = (_load_strcap(cursor, 'MC', req.strcap_mc_id)
                                    if req.strcap_mc_id else ({}, {}))

        # SALE_BGT_DATA.FY_MONTH is a month NAME ('Apr'…'Mar'), not an int → map to fiscal
        # (Apr=1 … Mar=12) so it matches the STR CAP references' fiscal FY_MONTH numbers.
        _BGT_MON_FY = {'APR': 1, 'MAY': 2, 'JUN': 3, 'JUL': 4, 'AUG': 5, 'SEP': 6,
                       'OCT': 7, 'NOV': 8, 'DEC': 9, 'JAN': 10, 'FEB': 11, 'MAR': 12}
        def _fymonth_int(v):
            s = str(v).strip()
            return int(s) if s.isdigit() else _BGT_MON_FY.get(s[:3].upper())
        bgt_q_map = {}
        # The plan's OWN three months must be loaded too, not just the FYs the STR CAP refs
        # happen to mention. They were the whole reason BGT STR / DISP% OF NM SALES read 0:
        # the lookup asked for the reference's FY (e.g. 2025-26, which has no rows at all)
        # while the map only ever held the STR CAP FYs.
        bgt_window = _bgt_month_window(plan_dt)
        # strcap_mc IS in this sweep on purpose: a MIN CAP month whose FY was never loaded
        # would look like 0 budget and fail the gate, zeroing the column for a reason invisible
        # in the data.
        _bgt_fys = sorted({fy for by in (strcap_3m, strcap_4m, strcap_mc)
                           for lst in by.values() for (fy, _m) in lst}
                          | {fy for (fy, _m) in bgt_window})
        if _bgt_fys:
            _fy_in = ', '.join(f"'{san_str(f)}'" for f in _bgt_fys)
            cursor.execute(f"""
                SELECT ST_CD, MAJ_CAT, FY_YEAR, FY_MONTH, SUM(ISNULL(SALE_Q,0)) AS SALE_Q
                FROM {_bgt_source_sql(req.bgt_source)}
                WHERE FY_YEAR IN ({_fy_in}) {st_filt_mc}
                GROUP BY ST_CD, MAJ_CAT, FY_YEAR, FY_MONTH
            """)
            for b in _rows_to_dicts(cursor):
                mi = _fymonth_int(b.get('FY_MONTH'))
                if mi is None:
                    continue
                bgt_q_map[(b.get('ST_CD'), b.get('MAJ_CAT'), str(b.get('FY_YEAR')), mi)] = float(b.get('SALE_Q') or 0)
        logger.info(f"[sp/strcap] 3M seasons={len(strcap_3m)} 4M seasons={len(strcap_4m)} "
                    f"MC seasons={len(strcap_mc)} vatMC={len(strcap_mc_vat)} "
                    f"vat3={len(strcap_3m_vat)} vat4={len(strcap_4m_vat)} "
                    f"bgt_rows={len(bgt_q_map)} fys={_bgt_fys}")
        if strcap_mc:
            logger.info("[sp/strcap] MIN CAP gate active for %d season(s): %s — a row with no "
                        "budget in any of a season's ticked months gets NEXT-4 = 0",
                        len(strcap_mc),
                        {k: sorted(v) for k, v in strcap_mc.items()})
        elif req.strcap_mc_id:
            # Asked for by id, resolved to nothing: the reference was deleted, or carries a
            # different SOURCE. An empty map means NO GATE, which is the safe outcome but an
            # invisible one — the run would look gated and not be.
            logger.warning("[sp/strcap] MIN CAP reference id=%s resolved to NOTHING — running "
                           "with NO gate. Check it still exists with SOURCE='MC'.",
                           req.strcap_mc_id)

        logger.info(
            f"[sp/execute] Data loaded — lysp={len(lysp_records)} floors={len(floor_records)} "
            f"minmax={len(minmax_records)} stores={len(set(r['ST_CD'] for r in floor_records))}"
        )

        # ── Run algorithm ─────────────────────────────────────────────
        result_rows, total_stores = compute_space_plan(
            lysp_records=lysp_records,
            floor_records=floor_records,
            minmax_records=minmax_records,
            model_cons_records=model_cons_records,
            store_cat_records=store_cat_records,
            old_fix_records=old_fix_records,
            monthly_records=monthly_records,
            pm_records=pm_records,
            plan_months=plan_months,
            plan_dt=plan_dt,
            fy_clean=fy_clean,
            app_divs=app_divs,
            preview_limit=req.preview_limit or 0,
            nat_model_records=nat_model_records,
            store_attr_records=store_attr_records,
            high_roi_records=high_roi_records,
            dimapur_model_records=dimapur_model_records,
            gm_month_records=gm_month_records,
            pm_universe_records=pm_universe_records,
            store_model_status_records=store_model_status_records,
            layout_records=layout_records,
            strcap_3m=strcap_3m,
            strcap_4m=strcap_4m,
            strcap_3m_vat=strcap_3m_vat,
            strcap_4m_vat=strcap_4m_vat,
            strcap_mc=strcap_mc,
            strcap_mc_vat=strcap_mc_vat,
            bgt_q_map=bgt_q_map,
            bgt_window=bgt_window,
            with_floor=req.with_floor is not False,
        )

        elapsed_ms = int((time.time() - t0) * 1000)
        logger.info(f"[sp/execute] Algorithm done — {len(result_rows)} rows, {total_stores} stores, {elapsed_ms}ms")

        # Empty numeric cells → 0 (never null/blank). Text/date columns keep their values.
        _zero_fill(result_rows)

        # NOTE: the direct_save branch runs AFTER comparison references are attached
        #       (moved below) so the REF{n}_* columns can be persisted to SPACE_PLAN_RESULT_REF.

        # ── Comparison references — attach REF{n}_* averaged columns (view-only) ──
        compare_meta = []
        # One shape for both append sites. `id` is what an algo_fix_refs entry matches on,
        # `hidden` keeps a ride-along reference out of the column layout, and `algo_fix`
        # marks each reference ALGO FIX reads — resolved here, where req is in scope, so
        # attach_derived_columns keeps its two-argument signature.
        _afx = {}                       # {ref id: percent}
        for _e in (req.algo_fix_refs or []):
            try:
                _eid = int((_e or {}).get('id'))
            except (TypeError, ValueError):
                continue                # an unusable id drops the entry, never the whole run
            try:
                _ep = float((_e or {}).get('pct'))
                if _ep < 0:
                    _ep = 100.0
            except (TypeError, ValueError):
                _ep = 100.0
            _afx[_eid] = _ep

        def _cmeta(prefix, ref, src):
            _rid = (ref or {}).get('id')
            m = {'key': prefix, 'name': (ref or {}).get('name') or prefix, 'source': src,
                 'id': _rid, 'hidden': bool((ref or {}).get('hidden'))}
            try:
                _k = int(_rid) if _rid is not None else None
            except (TypeError, ValueError):
                _k = None
            if _k is not None and _k in _afx:
                m['algo_fix'] = True
                m['algo_pct'] = _afx[_k]
            return m
        if req.compare_refs and result_rows:
            _f = lambda x: float(x) if x is not None else 0
            st_set = sorted({r.get('ST_CD') for r in result_rows if r.get('ST_CD')})
            st_in = ', '.join(f"'{san_str(s)}'" for s in st_set)
            bgt_pending = []      # BGT refs are processed AFTER ACT/LYSP (they borrow LYSP GM V%)
            lysp_prefix = None    # prefix of the first LYSP reference (margin source for BGT)
            # Reference blocks are emitted in the order they are PROCESSED, and that order used to be
            # whatever the caller sent — which is the saved-reference list, and Node serves that
            # ORDER BY NAME (saleplan.js). So renaming a reference MOVED its block: renaming the LYSP
            # reference from '(JUL-SEP) LYSP SSN AVG-2025' to 'LYSP SSN AVG (JUL-SEP)-2026' pushed it
            # from '(' to 'L' in the sort, swapping it with the ACT block between the 06-Aug and
            # 10-Aug AUG-26 runs. The values stayed correct (the BGT margin binds on SOURCE, not on
            # position) but every positional formula in the planners' workbook then read the ACT
            # block as if it were LYSP.
            # Pin the order to the SOURCE instead — LYSP, then ACT, then BGT. sorted() is stable, so
            # several references sharing a source keep the caller's order.
            _SRC_RANK = {'LYSP': 0, 'ACT': 1, 'BGT': 2}
            # HIDDEN REFS SORT LAST, ahead of the source rank. A reference chosen only to drive
            # ALGO FIX rides along in compare_refs so its AutoFix gets built, but it must not
            # renumber the visible blocks: REF{n} is positional, and the planners' workbook
            # reads those blocks BY POSITION (see the renaming incident noted above).
            _ordered_refs = sorted(
                req.compare_refs,
                key=lambda _rf: (1 if (_rf or {}).get('hidden') else 0,
                                 _SRC_RANK.get(str((_rf or {}).get('source') or 'LYSP').upper(), 3)))
            for idx, ref in enumerate(_ordered_refs, start=1):
                entries = (ref or {}).get('entries') or []
                prefix = f'REF{idx}'
                src = str((ref or {}).get('source') or 'LYSP').upper()
                # STR CAP (3M/4M) references are config for NEXT_4_TTL_BGT_SALE_BGT_Q only —
                # never emit comparison columns for them.
                if src in ('3M', '4M'):
                    continue
                fys = _ref_fys(entries)
                fy_in = ', '.join(f"'{f}'" for f in fys) or "''"

                # BGT reference → defer; processed after ACT/LYSP so it can borrow LYSP GM V%.
                if src == 'BGT':
                    bgt_pending.append((idx, ref, fy_in))
                    continue

                # LYSP / ACT reference → AUTO_DISP_PLAN_MONTH_WISE_REF_DATA (full metric + derived set).
                cond = _ref_cond(entries)
                if not cond:
                    continue
                # Source columns: LYSP (last year) or ACT (current-year actual) of the same table.
                if src == 'ACT':
                    c_q, c_v, c_sq, c_sv, c_gm = 'ACT_SALE_Q', 'ACT_SALE_V', 'ACT_AVG_STK_Q', 'ACT_AVG_STK_V', 'ACT_GM_VAL'
                else:
                    c_q, c_v, c_sq, c_sv, c_gm = 'LYSP_SALE_Q', 'LYSP_SALE_V', 'LYSP_AVG_STK_Q', 'LYSP_AVG_STK_V', 'LYSP_GM_VAL'
                # Average only over months with a real (non-zero, non-null) value — a 0/NULL
                # month is skipped from BOTH the numerator and the divisor, per column.
                # e.g. stk (100, 200, 0) over 3 months -> (100+200)/2 = 150, not /3.
                cursor.execute(f"""
                    SELECT r.ST_CD, pm.DIV, pm.SUB_DIV, pm.SSN, pm.MAJ_CAT,
                      AVG(CASE WHEN ({cond}) AND ISNULL(r.{c_q},0)  <> 0 THEN r.{c_q}  END) AS SALE_Q,
                      AVG(CASE WHEN ({cond}) AND ISNULL(r.{c_v},0)  <> 0 THEN r.{c_v}  END) AS SALE_V,
                      AVG(CASE WHEN ({cond}) AND ISNULL(r.{c_sq},0) <> 0 THEN r.{c_sq} END) AS STK_Q,
                      AVG(CASE WHEN ({cond}) AND ISNULL(r.{c_sv},0) <> 0 THEN r.{c_sv} END) AS STK_V,
                      AVG(CASE WHEN ({cond}) AND ISNULL(r.{c_gm},0) <> 0 THEN r.{c_gm} END) AS GM_V
                    FROM dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA r WITH (NOLOCK)
                    INNER JOIN dbo.PRODUCT_MASTER pm WITH (NOLOCK) ON pm.MAJ_CAT = r.MAJ_CAT
                    WHERE r.FY_YEAR IN ({fy_in}) {f'AND r.ST_CD IN ({st_in})' if st_in else ''}
                    GROUP BY r.ST_CD, pm.DIV, pm.SUB_DIV, pm.SSN, pm.MAJ_CAT
                """)
                cmap = {}
                for b in _rows_to_dicts(cursor):
                    cmap[(b['ST_CD'], b['DIV'], b['SUB_DIV'], b['SSN'], b['MAJ_CAT'])] = b

                # Pass 1 — per-row ref values + Fix / Rev Area / GP PSF, accumulate store-floor sums.
                #   Sale Q / Sale V / GM V columns hold the PER-DAY value (avg ÷ 30) and are used
                #     for all further calculation (no separate *_30 columns).
                #   Stk Q / Stk V stay as the raw average.
                #   FIX      = Stk Q / Density 7ft   } only when MAJ_CAT_ST is ACT/T-ACT, else 0
                #   REV_AREA = FIX * APF             }
                #   GP_PSF   = GM V(per-day) / Rev Area
                flr = {}     # (ST_CD, FL) -> running sums
                gmgrp = {}   # (MAJ_CAT, STATE) -> {sum, cnt} of GM V% over rows with GM V% > 10%
                for r in result_rows:
                    b = cmap.get((r.get('ST_CD'), r.get('DIV'), r.get('SUB_DIV'), r.get('SSN'), r.get('MAJ_CAT'))) or {}
                    sale_q = float(b.get('SALE_Q') or 0) / 30
                    sale_v = float(b.get('SALE_V') or 0) / 30
                    gm_v   = float(b.get('GM_V')   or 0) / 30
                    stk_q  = float(b.get('STK_Q') or 0)
                    stk_v  = float(b.get('STK_V') or 0)
                    r[f'{prefix}_SALE_Q'] = sale_q       # per-day
                    r[f'{prefix}_SALE_V'] = sale_v       # per-day
                    r[f'{prefix}_STK_Q']  = stk_q        # raw average
                    r[f'{prefix}_STK_V']  = stk_v        # raw average
                    r[f'{prefix}_GM_V']   = gm_v         # per-day
                    gm_v_pct = (gm_v / sale_v) if sale_v else 0   # GM V % = GM V / Sale V
                    r[f'{prefix}_GM_V_PCT'] = gm_v_pct
                    # Accumulate group avg of GM V% by (MAJ_CAT, STATE) — only rows with GM V% > 10%
                    if gm_v_pct > 0.10:
                        g = gmgrp.setdefault((r.get('MAJ_CAT'), r.get('STATE')), {'sum': 0, 'cnt': 0})
                        g['sum'] += gm_v_pct; g['cnt'] += 1
                    gate = (r.get('MAJ_CAT_ST') or '').strip().upper() in ('ACT', 'T-ACT')
                    dens = float(r.get('DENSITY_7FT') or 0)
                    apf  = float(r.get('APF') or 0)
                    fix      = (stk_q / dens) if (gate and dens) else 0
                    rev_area = (fix * apf) if gate else 0
                    gp_psf   = (gm_v / rev_area) if rev_area else 0
                    r[f'{prefix}_FIX']       = fix
                    r[f'{prefix}_REV_AREA']  = rev_area
                    r[f'{prefix}_GP_PSF']    = gp_psf
                    s = flr.setdefault((r.get('ST_CD'), r.get('FL')),
                                       {'fix': 0, 'sale_v': 0, 'gm_v': 0, 'rev_area': 0,
                                        'autofix': 0, 'autofix_fin': 0})
                    s['fix'] += fix; s['sale_v'] += sale_v; s['gm_v'] += gm_v; s['rev_area'] += rev_area

                # Pass 2 — store-floor contributions + St Flr GP PSF + Flr GP PSF ACH% + AutoFix
                for r in result_rows:
                    s = flr.get((r.get('ST_CD'), r.get('FL')), {})
                    sum_fix = s.get('fix', 0); sum_sale_v = s.get('sale_v', 0)
                    sum_gm_v = s.get('gm_v', 0); sum_rev = s.get('rev_area', 0)
                    fix    = r.get(f'{prefix}_FIX') or 0
                    sale_v = r.get(f'{prefix}_SALE_V') or 0
                    gp_psf = r.get(f'{prefix}_GP_PSF') or 0
                    gate   = (r.get('MAJ_CAT_ST') or '').strip().upper() in ('ACT', 'T-ACT')
                    apf    = float(r.get('APF') or 0)
                    r[f'{prefix}_FIX_CONT_PCT']  = (fix / sum_fix) if sum_fix else 0
                    # Sale V is already per-day; Sale Cont% = sale_v ÷ Σ(sale_v) over the floor
                    r[f'{prefix}_SALE_CONT_PCT'] = (sale_v / sum_sale_v) if sum_sale_v else 0
                    # St Flr GP PSF = Σ(GM V per-day) over the floor ÷ Σ(Rev Area) over the floor
                    st_flr_gp_psf = (sum_gm_v / sum_rev) if sum_rev else 0
                    r[f'{prefix}_ST_FLR_GP_PSF'] = st_flr_gp_psf
                    # Flr GP PSF ACH% is computed HERE, not in the later derived pass, because
                    # AutoFix and Algo(FIN) below both derive from it. The derived pass reuses
                    # this stored value rather than recomputing it. Flr GP PSF Cont% has been
                    # retired: ACH% now drives both, so the plain ratio is no longer produced.
                    flr_ach = _ref_flr_gp_psf_ach(r, gp_psf, st_flr_gp_psf)
                    r[f'{prefix}_FLR_GP_PSF_ACH'] = flr_ach
                    inner   = (1.0 / apf) if (gate and apf) else 0   # not ACT/T-ACT -> 0, else 1/APF
                    autofix = max(flr_ach, 0) * max(fix, inner)
                    r[f'{prefix}_AUTOFIX'] = autofix
                    # AutoFix Cont% is built from THIS figure, not from _AUTOFIX — both its
                    # numerator and the store-floor total below. ALGO FIX still reads _AUTOFIX;
                    # see the note at its call site.
                    autofix_fin = _autofix_fin(r.get('SEG'), flr_ach, autofix, fix)
                    r[f'{prefix}_AUTOFIX_FIN'] = autofix_fin
                    s2 = flr.get((r.get('ST_CD'), r.get('FL')))
                    if s2 is not None:
                        s2['autofix'] += autofix
                        s2['autofix_fin'] += autofix_fin

                # Pass 3 — AutoFix Cont% (over the store-floor) + Ref GM V% (group avg by MAJ_CAT × STATE)
                for r in result_rows:
                    s = flr.get((r.get('ST_CD'), r.get('FL')), {})
                    # AutoFix Cont% is a share of Algo(FIN), NOT of Initial Algo — numerator and
                    # store-floor denominator both. V3 re-bases the GM/APP rows that sit outside
                    # the 80–130% Flr GP PSF band, and the contribution has to be measured against
                    # the re-based figures or the shares would not sum to 1 across the floor.
                    sum_af = s.get('autofix_fin', 0)
                    r[f'{prefix}_AUTOFIX_CONT_PCT'] = ((r.get(f'{prefix}_AUTOFIX_FIN') or 0) / sum_af) if sum_af else 0
                    # Ref GM V% = avg GM V% over the (MAJ_CAT, STATE) group.
                    #   The > 10% test says which rows CONTRIBUTE to that average, and it is applied
                    #   in pass 1 where gmgrp is accumulated. It must NOT also gate which rows
                    #   RECEIVE it. This column exists so a row with no usable margin of its own can
                    #   borrow its peers'; zeroing it on exactly those rows made the BGT fallback
                    #   IF(GM V% > 0, GM V%, Ref GM V%) unreachable, so every such row dropped to the
                    #   20% floor instead — 43,595 rows, 23.7% of the AUG-26 plan (save 369).
                    g = gmgrp.get((r.get('MAJ_CAT'), r.get('STATE')), {})
                    r[f'{prefix}_REF_GM_V_PCT'] = (g['sum'] / g['cnt']) if g.get('cnt') else 0

                compare_meta.append(_cmeta(prefix, ref, src))
                if src == 'LYSP' and lysp_prefix is None:
                    lysp_prefix = prefix

            # BGT reference FIX comes from the uploaded ST-MAJ CAT FIX master, for the PLAN
            # MONTH, keyed ST_CD x MAJ_CAT. Loaded once here, outside the per-reference loop
            # below, because it does not vary by reference.
            #
            # SSN IS DELIBERATELY NOT IN THE KEY. It used to be, on the reasoning that SSN is
            # functionally determined by (ST_CD, MAJ_CAT) in the source file, so a three-key
            # join would behave identically to a two-key one. That holds for the FIX side but
            # NOT across the two masters: SPACE_PLAN_ST_MAJCAT_FIX collapses winter into a
            # single 'W' and carries no 'MW' rows at all, while PRODUCT_MASTER splits the same
            # categories into MW / PW (76 and 30 of them). Every such category therefore missed
            # and silently read Fix = 0 — for HA10 that was 80 of 84 unmatched rows and 119.40
            # of the 120.40 FIX_Q that never reached the BGT band.
            #
            # Dropping SSN is unambiguous in BOTH directions, which is what makes it safe:
            #   * no (ST_CD, MAJ_CAT) in the FIX upload carries two SSNs, or two rows at all,
            #     so exactly one FIX_Q answers each lookup — nothing arbitrary is chosen;
            #   * no MAJ_CAT in PRODUCT_MASTER carries two SSNs, so no two plan rows can claim
            #     the same FIX_Q and inflate the band.
            # Both verified against the live OCT-2026 data (0 / 0 / 0).
            #
            # The residual is a DATA gap this cannot close: 4 categories per store are in the
            # upload but absent from the store's plan universe (layout x PRODUCT_MASTER), so
            # there is no row to attach them to. Their SSN disagreements are still counted and
            # logged below, so trading the old silent-zero for a silent-accept does not lose
            # the signal that the two masters disagree.
            stfix_map = {}
            stfix_month = None
            try:
                stfix_month = f'{plan_dt[:7]}-01'          # plan month -> first of that month
                cursor.execute(f"""
                    SELECT ST_CD, MAJ_CAT, SSN, FIX_Q
                    FROM dbo.SPACE_PLAN_ST_MAJCAT_FIX WITH (NOLOCK)
                    WHERE MONTH_DT = '{san_str(stfix_month)}'
                      {f'AND ST_CD IN ({st_in})' if st_in else ''}
                """)
                for _fx in _rows_to_dicts(cursor):
                    # SSN is kept alongside the value, not in the key — it is still needed to
                    # report how often the two masters disagree (see the SSN counter below).
                    stfix_map[(_fx.get('ST_CD'), _fx.get('MAJ_CAT'))] = (
                        float(_fx.get('FIX_Q') or 0), (_fx.get('SSN') or '').strip())
            except Exception as _e:
                # Table absent / unreadable. Every BGT FIX then reads 0, which zeroes the whole
                # BGT band (Rev Area, GP PSF, AutoFix -> ALGO FIX), so this must be LOUD.
                logger.warning('[sp/bgt-fix] SPACE_PLAN_ST_MAJCAT_FIX unreadable for %s (%s) — '
                               'every BGT FIX will be 0', stfix_month, _e)
            logger.info('[sp/bgt-fix] month=%s keys=%d', stfix_month, len(stfix_map))

            # ── BGT references (deferred) — full derived set ───────────────────────────
            #   FIX        = SPACE_PLAN_ST_MAJCAT_FIX.FIX_Q for the plan month
            #                (ST_CD x MAJ_CAT x SSN); 0 when the month/row is not loaded
            #   GM V       = BGT Sale V(per-day) × margin, where
            #                  margin = min(50%, max(20%, M)),
            #                  M = LYSP GM V% if > 0 else LYSP Ref GM V%  (0 → margin floors at 20%)
            #   then REV_AREA / GP_PSF / cont% / AutoFix exactly like ACT/LYSP.
            for idx, ref, fy_in in bgt_pending:
                prefix = f'REF{idx}'
                stfix_hit = stfix_miss = 0        # BGT FIX match rate, logged after pass 1
                stfix_ssn_diff = 0                # matched, but FIX SSN != plan SSN
                entries = (ref or {}).get('entries') or []
                condb = _ref_cond_named(entries)
                if not condb:
                    continue
                cursor.execute(f"""
                    SELECT r.ST_CD, r.MAJ_CAT,
                      AVG(CASE WHEN ({condb}) AND ISNULL(r.SALE_Q,0) <> 0 THEN r.SALE_Q END) AS SALE_Q,
                      AVG(CASE WHEN ({condb}) AND ISNULL(r.SALE_V,0) <> 0 THEN r.SALE_V END) AS SALE_V
                    -- SAME SOURCE THE RUN'S GATE USES. A BGT reference is built from
                    -- whatever months the BGT Month picker offered, and that picker now
                    -- offers the SELECTED source's months - so reading it back out of
                    -- SALE_BGT_DATA regardless would match nothing under MONTH_PLAN and
                    -- every BGT comparison column would come back blank.
                    FROM {_bgt_source_sql(req.bgt_source, 'r')}
                    WHERE r.FY_YEAR IN ({fy_in}) {f'AND r.ST_CD IN ({st_in})' if st_in else ''}
                    GROUP BY r.ST_CD, r.MAJ_CAT
                """)
                bmap = {}
                for b in _rows_to_dicts(cursor):
                    bmap[(b['ST_CD'], b['MAJ_CAT'])] = b

                # Pass 1 — per-row values + Fix/Rev Area/GP PSF, accumulate floor sums + GM% groups
                flr = {}
                gmgrp = {}
                for r in result_rows:
                    b = bmap.get((r.get('ST_CD'), r.get('MAJ_CAT'))) or {}
                    sale_q = (float(b.get('SALE_Q')) / 30 * 1000)   if b.get('SALE_Q') is not None else 0   # per-day × 1000
                    sale_v = (float(b.get('SALE_V')) / 30 * 100000) if b.get('SALE_V') is not None else 0   # per-day × 100000
                    # margin from LYSP reference (M = LYSP GM V% if > 0 else LYSP Ref GM V%); no LYSP ref → 0 → 20%
                    if lysp_prefix:
                        lysp_gmpct     = float(r.get(f'{lysp_prefix}_GM_V_PCT') or 0)
                        lysp_ref_gmpct = float(r.get(f'{lysp_prefix}_REF_GM_V_PCT') or 0)
                    else:
                        lysp_gmpct = lysp_ref_gmpct = 0
                    M = lysp_gmpct if lysp_gmpct > 0 else lysp_ref_gmpct
                    margin = min(0.50, max(0.20, M))
                    gm_v = sale_v * margin
                    # [BGT FIX] the plan month's fixture count from the ST-MAJ CAT FIX upload,
                    # keyed ST_CD x MAJ_CAT (NOT SSN — see the loader above). Was a copy of
                    # STORE_FINAL_ROFF_MODEL, which is a model output, not a budget figure.
                    # Not gated to ACT/T-ACT — the upload already carries only the rows the
                    # planners intend.
                    _hit = stfix_map.get((r.get('ST_CD'), r.get('MAJ_CAT')))
                    if _hit is None:
                        fix = 0.0
                        stfix_miss += 1
                    else:
                        fix, _fix_ssn = _hit
                        stfix_hit += 1
                        # Matched, but the two masters name a different season for this
                        # category. Counted so the disagreement stays visible: before SSN left
                        # the key these rows read 0, and a silent accept would hide that the
                        # upload still needs its season codes aligned with PRODUCT_MASTER.
                        if _fix_ssn != (r.get('SSN') or '').strip():
                            stfix_ssn_diff += 1
                    apf  = float(r.get('APF') or 0)
                    rev_area = fix * apf
                    gp_psf   = (gm_v / rev_area) if rev_area else 0
                    gm_v_pct = (gm_v / sale_v) if sale_v else 0
                    r[f'{prefix}_SALE_Q']   = sale_q
                    r[f'{prefix}_SALE_V']   = sale_v
                    r[f'{prefix}_STK_Q']    = 0   # BGT has no stock
                    r[f'{prefix}_STK_V']    = 0
                    r[f'{prefix}_GM_V']     = gm_v
                    r[f'{prefix}_GM_V_PCT'] = gm_v_pct
                    r[f'{prefix}_FIX']      = fix
                    r[f'{prefix}_REV_AREA'] = rev_area
                    r[f'{prefix}_GP_PSF']   = gp_psf
                    if gm_v_pct > 0.10:
                        g = gmgrp.setdefault((r.get('MAJ_CAT'), r.get('STATE')), {'sum': 0, 'cnt': 0})
                        g['sum'] += gm_v_pct; g['cnt'] += 1
                    s = flr.setdefault((r.get('ST_CD'), r.get('FL')),
                                       {'fix': 0, 'sale_v': 0, 'gm_v': 0, 'rev_area': 0,
                                        'autofix': 0, 'autofix_fin': 0})
                    s['fix'] += fix; s['sale_v'] += sale_v; s['gm_v'] += gm_v; s['rev_area'] += rev_area

                # A low hit rate now means only one thing — the plan month is not loaded, or the
                # category is absent from the upload. (SSN no longer costs matches.) Either way
                # the BGT band reads 0 for those rows, so record it at WARNING rather than
                # leaving it to be discovered in the grid.
                _tot = stfix_hit + stfix_miss
                _lvl = logger.info if (_tot and stfix_hit / _tot >= 0.5) else logger.warning
                _lvl('[sp/bgt-fix] %s FIX from ST-MAJCAT-FIX %s: matched %d/%d rows (%.1f%%)',
                     prefix, stfix_month, stfix_hit, _tot,
                     (100.0 * stfix_hit / _tot) if _tot else 0.0)
                # Matched only because SSN is out of the key. Not an error — the value is right
                # — but the two masters still disagree on the season, and that is worth naming
                # rather than letting the join quietly paper over it.
                if stfix_ssn_diff:
                    logger.warning(
                        '[sp/bgt-fix] %s: %d of %d matched rows have a different SSN in '
                        'ST-MAJCAT-FIX than in PRODUCT_MASTER (e.g. the upload files winter as '
                        "'W' where PRODUCT_MASTER splits MW / PW). Matched on ST_CD x MAJ_CAT, "
                        'so the FIX_Q is correct; align the season codes to remove the ambiguity.',
                        prefix, stfix_ssn_diff, stfix_hit)

                # Pass 2 — floor contributions + St Flr GP PSF + Flr GP PSF ACH% + AutoFix
                for r in result_rows:
                    s = flr.get((r.get('ST_CD'), r.get('FL')), {})
                    sum_fix = s.get('fix', 0); sum_sale_v = s.get('sale_v', 0)
                    sum_gm_v = s.get('gm_v', 0); sum_rev = s.get('rev_area', 0)
                    fix    = r.get(f'{prefix}_FIX') or 0
                    sale_v = r.get(f'{prefix}_SALE_V') or 0
                    gp_psf = r.get(f'{prefix}_GP_PSF') or 0
                    apf    = float(r.get('APF') or 0)
                    r[f'{prefix}_FIX_CONT_PCT']  = (fix / sum_fix) if sum_fix else 0
                    r[f'{prefix}_SALE_CONT_PCT'] = (sale_v / sum_sale_v) if sum_sale_v else 0
                    st_flr_gp_psf = (sum_gm_v / sum_rev) if sum_rev else 0
                    r[f'{prefix}_ST_FLR_GP_PSF'] = st_flr_gp_psf
                    # Flr GP PSF ACH% is computed HERE, not in the later derived pass, because
                    # AutoFix and Algo(FIN) below both derive from it. The derived pass reuses
                    # this stored value rather than recomputing it. Flr GP PSF Cont% has been
                    # retired: ACH% now drives both, so the plain ratio is no longer produced.
                    flr_ach = _ref_flr_gp_psf_ach(r, gp_psf, st_flr_gp_psf)
                    r[f'{prefix}_FLR_GP_PSF_ACH'] = flr_ach
                    inner   = (1.0 / apf) if apf else 0   # NOT gated for BGT
                    autofix = max(flr_ach, 0) * max(fix, inner)
                    r[f'{prefix}_AUTOFIX'] = autofix
                    # Same helper as the compare-ref pass above so the two cannot drift.
                    # Falls back to THIS block's own Fix, not the empty OLD_BGT FIX column.
                    autofix_fin = _autofix_fin(r.get('SEG'), flr_ach, autofix, fix)
                    r[f'{prefix}_AUTOFIX_FIN'] = autofix_fin
                    s2 = flr.get((r.get('ST_CD'), r.get('FL')))
                    if s2 is not None:
                        s2['autofix'] += autofix
                        s2['autofix_fin'] += autofix_fin

                # Pass 3 — AutoFix Cont% + Ref GM V% (group avg by MAJ_CAT × STATE, >10% rows)
                for r in result_rows:
                    s = flr.get((r.get('ST_CD'), r.get('FL')), {})
                    # AutoFix Cont% is a share of Algo(FIN), NOT of Initial Algo — numerator and
                    # store-floor denominator both. V3 re-bases the GM/APP rows that sit outside
                    # the 80–130% Flr GP PSF band, and the contribution has to be measured against
                    # the re-based figures or the shares would not sum to 1 across the floor.
                    sum_af = s.get('autofix_fin', 0)
                    r[f'{prefix}_AUTOFIX_CONT_PCT'] = ((r.get(f'{prefix}_AUTOFIX_FIN') or 0) / sum_af) if sum_af else 0
                    # Same rule as the ACT/LYSP pass above: assigned to EVERY row, with the > 10%
                    # test gating only which rows contribute to the group average.
                    g = gmgrp.get((r.get('MAJ_CAT'), r.get('STATE')), {})
                    r[f'{prefix}_REF_GM_V_PCT'] = (g['sum'] / g['cnt']) if g.get('cnt') else 0

                compare_meta.append(_cmeta(prefix, ref, 'BGT'))

        # Attach the export-derived columns to EVERY row (used by both the CSV export and the
        # on-screen grid preview); returns the layout describing where each group is inserted.
        derived_layout = attach_derived_columns(result_rows, compare_meta)

        # ── Export: stream ALL rows (no cap) as the banded .xlsx ──────────────────────
        #   One writer for every download (_write_fixture_core_xlsx). The in-memory CSV
        #   fallback that used to live here duplicated the whole header/row walk and had
        #   already drifted from it twice; a throwaway temp file uses the real writer instead.
        if req.export_csv:
            _as_csv = str(req.export_fmt or 'xlsx').lower() == 'csv'
            _ext    = 'csv' if _as_csv else 'xlsx'
            _writer = _write_fixture_core_csv if _as_csv else _write_fixture_core_xlsx
            fname = f"FixtureCore_{plan_dt}.{_ext}"
            _xlmt = ('text/csv' if _as_csv else
                     'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
            # The cache key gains the format so the two files cannot be served for each other.
            _k = _run_key(req, _strcap_state(strcap_3m, strcap_4m, strcap_3m_vat, strcap_4m_vat,
                                             strcap_mc, strcap_mc_vat)) + ('.csv' if _as_csv else '')
            _hit = _export_cache_get(_k)
            if _hit:
                # The matching Run Plan already wrote this file — stream it, no rebuild.
                logger.info("[sp/export] CACHE HIT %s -> %s (no recompute)",
                            (f"{_hit['rows']:,} rows x {_hit['cols']} cols"
                             if _hit['rows'] else 'adopted from disk'), _hit['path'])
                return FileResponse(_hit['path'], media_type=_xlmt, filename=fname)
            # Miss (different filters, expired, or the run predated the cache) — build it now
            # and register it, so an immediate re-export is instant.
            _export_cache_put(_k, result_rows, derived_layout, compare_meta, plan_dt,
                              writer=_writer, ext=_ext,
                              requested_by=str(req.saved_by or 'system'),
                              plan_month=str(req.plan_month or '') or plan_dt)
            _hit = _export_cache_get(_k)
            if _hit:
                logger.info("[sp/export] built %s rows x %s cols -> %s",
                            f"{_hit['rows']:,}", _hit['cols'], _hit['path'])
                return FileResponse(_hit['path'], media_type=_xlmt, filename=fname)
            # Cache dir unusable (disk problem) — same writer, throwaway path, not kept.
            _tmp = os.path.join(tempfile.mkdtemp(prefix='sp_fc_export_'), fname)
            _rows, _cols = _writer(_tmp, result_rows, derived_layout, compare_meta, plan_dt)
            logger.info("[sp/export] uncached build %s rows x %s cols -> %s",
                        f"{_rows:,}", _cols, _tmp)
            return FileResponse(_tmp, media_type=_xlmt, filename=fname)

        # ── Direct save (runs after references so REF{n}_* columns can be persisted) ──
        if req.direct_save:
            import json
            saved_at = datetime.utcnow()
            saved_by = req.saved_by or 'system'

            # Physical-table-per-save: each run gets its OWN table
            #   SPACE_PLAN_{period|'current'}_{YYYYMMDD_HHMMSS}.  SAVE_LOG is the registry.
            period_lbl = (str(req.period).strip() if req.period else '') or 'current'
            period_safe = re.sub(r'[^0-9A-Za-z]+', '_', period_lbl).strip('_') or 'current'
            table_name = f"SPACE_PLAN_{period_safe}_{saved_at.strftime('%Y%m%d_%H%M%S')}"[:128]
            # The name typed alongside the month, when there is one — it is what reviewers read in
            # the parking list. Falls back to the physical table name, as before.
            save_name = (' '.join(str(req.save_name or '').split())[:200]) or table_name
            filter_json = json.dumps({
                'fy': fy_clean, 'months': plan_months,
                'st_cds': req.st_cds, 'states': req.states, 'divs': req.divs,
            })

            # Create the per-save table with EVERY column — curated, derived and reference — in
            # one CREATE, in Fixture Core order (see _persave_column_plan). SQL Server appends
            # ALTER-ed columns at the END, so anything added after the fact lands in the wrong
            # place; SP Saved Plans is a SELECT * over this table, so the physical order IS the
            # display order. The reference block now sits MID-sequence (before the STR-CAP
            # block), which is why it can no longer be ALTER-ed on afterwards.
            #   Reference names come from user input, so if the full CREATE fails we retry
            #   without them and ALTER them on — wrong order, but the save still succeeds.
            full_plan = _persave_column_plan(derived_layout, compare_meta)
            ref_names = {_sql_ident(c['header']) for c in
                         fixture_core_columns(derived_layout, compare_meta) if c['kind'] == 'ref'}
            save_src, ref_alter = [(n, s) for (n, s, _k) in full_plan], []
            try:
                cc = get_connection(); ccur = cc.cursor()
                ccur.execute(f"IF OBJECT_ID('dbo.[{table_name}]', 'U') IS NOT NULL DROP TABLE dbo.[{table_name}]")
                try:
                    create_sql, save_src = _build_persave_create_sql(ccur, table_name, full_plan)
                    ccur.execute(create_sql)
                except Exception as _ce:
                    logger.warning("[sp/save] full CREATE failed (%s) — retrying without the "
                                   "reference columns; they will be ALTERed on out of order", _ce)
                    base_only = [e for e in full_plan if e[0] not in ref_names]
                    create_sql, save_src = _build_persave_create_sql(ccur, table_name, base_only)
                    ccur.execute(create_sql)
                    ref_alter = [(n, s) for (n, s, _k) in full_plan if n in ref_names]
                cc.commit(); ccur.close(); cc.close()
                logger.info(f"[sp/save] created per-save table dbo.[{table_name}] "
                            f"({len(save_src)} cols in Fixture Core order, FLOAT; "
                            f"{len(result_rows)} rows)")
            except Exception as _e:
                logger.error(f"[sp/save] create table {table_name} failed: {_e}")
                _update_save_job(req.job_id, STATUS='error', PHASE='error', MESSAGE=f'create table failed: {_e}'[:500])
                raise

            # The group bands this save was written with, stored alongside it so SP Saved Plans
            # and its download can draw the banded header without re-deriving the layout in
            # Node (and without going stale when the layout changes for later saves).
            #   [{"band": "PART_A ST-HIRY", "cols": ["PLAN_DT", ...]}, ...]  — physical names.
            _pn = {s: n for (n, s, _k) in full_plan}      # row key -> physical name
            _bands = []
            for c in fixture_core_columns(derived_layout, compare_meta):
                nm = _pn.get(c['key'], c['key'])
                if _bands and _bands[-1]['band'] == c['band']:
                    _bands[-1]['cols'].append(nm)
                else:
                    _bands.append({'band': c['band'], 'cols': [nm]})
            layout_json = json.dumps(_bands)

            # SAVE_LOG row (registry) first → its ID is the version key (SAVE_ID).
            save_id = None
            try:
                log_conn = get_connection(); log_cur = log_conn.cursor()
                _ensure_save_log_layout_col(log_cur)
                _ensure_save_log_parking_cols(log_cur)
                log_conn.commit()
                # Every new save PARKS as PENDING — it is not a live plan until someone accepts it
                # on Review & Export. PLAN_MONTH is the label captured before the run.
                _plan_month = ' '.join(str(req.plan_month or '').split()).upper()[:30] or None
                log_cur.execute("""
                    INSERT INTO dbo.SPACE_PLAN_SAVE_LOG
                      (PLAN_DT, FILTER_JSON, ROW_COUNT, DURATION_MS, SAVED_BY, SAVED_AT, SAVE_NAME, NAT_MODEL_PERIOD, TABLE_NAME, LAYOUT_JSON, PLAN_MONTH, STATUS)
                    OUTPUT INSERTED.ID
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')
                """, (plan_dt, filter_json, len(result_rows), int((time.time() - t0) * 1000),
                      saved_by, saved_at, save_name, period_lbl, table_name, layout_json,
                      _plan_month))
                row = log_cur.fetchone()
                save_id = int(row[0]) if row else None
                log_conn.commit(); log_cur.close(); log_conn.close()
            except Exception as _e:
                logger.warning(f"[sp/save] save-log insert failed: {_e}")

            # Stamp PLAN_DT + SAVE_ID on each row, then insert into the per-save table.
            for r in result_rows:
                r['PLAN_DT'] = plan_dt
                r['SAVE_ID'] = save_id

            # Fallback path only: the full CREATE above already carries the reference block in
            # its correct mid-sequence position. We land here only when that CREATE failed and
            # was retried without them — so ALTER them on (they end up at the far right, and the
            # saved grid shows them there) rather than lose them.
            if ref_alter:
                try:
                    ac = get_connection(); acur = ac.cursor()
                    # FLOAT (not DECIMAL): no overflow on scaled values (BGT ×100000) AND it binds
                    # ~10x faster in pyodbc fast_executemany than NUMERIC/DECIMAL params.
                    add_sql = ', '.join(f"[{n}] FLOAT NULL" for (n, _s) in ref_alter)
                    acur.execute(f"ALTER TABLE dbo.[{table_name}] ADD {add_sql}")
                    ac.commit(); acur.close(); ac.close()
                    save_src = save_src + ref_alter
                    logger.info(f"[sp/save] ALTERed {len(ref_alter)} reference columns onto "
                                f"dbo.[{table_name}] (out of order — CREATE fallback)")
                except Exception as _e:
                    logger.warning(f"[sp/save] add reference columns failed (non-fatal): {_e}")
                    ref_alter = []   # references fall back to the SPACE_PLAN_RESULT_REF child table

            # Mirror each column's value onto its PHYSICAL name wherever that differs from the
            # row key — reference columns ("FEB-TO-MAY(ACT) GP PSF" vs "REF1_GP_PSF") and any
            # derived name that hit the 128-char truncation. Everything else is already keyed
            # by its physical name, so nothing to copy.
            _copy = [(n, s) for (n, s) in save_src if n != s]
            if _copy:
                for r in result_rows:
                    for col, src in _copy:
                        r[col] = r.get(src)

            # Job progress: now inserting rows (20k per chunk).
            _update_save_job(req.job_id, PHASE='saving', TOTAL_ROWS=len(result_rows),
                             TABLE_NAME=table_name, SAVE_ID=save_id)
            _prog = (lambda n: _update_save_job(req.job_id, SAVED_ROWS=n)) if req.job_id else None

            # Use the columns the table ACTUALLY has (save_src = those the CREATE kept, plus any
            # ALTERed on) so the insert can never misalign if a curated column is missing its DB
            # migration. save_src is already in physical-table order — bcp loads positionally,
            # so this must not drift.
            save_cols = [n for (n, _s) in save_src]
            save_failed = 0
            try:
                total_saved = _bcp_insert(result_rows, table_name, save_cols, progress_cb=_prog)
            except Exception as _e:
                logger.warning(f"[sp/save] bcp failed ({_e}); falling back to executemany")
                total_saved, save_failed = _bulk_insert(result_rows, saved_at, saved_by, table=table_name,
                                                        extra_cols=[],
                                                        base_cols=save_cols,
                                                        batch_size=20000, progress_cb=_prog)
            if save_failed:
                logger.warning(f"[sp/save] {save_failed} rows skipped during insert")

            # Comparison references are normally stored AS COLUMNS in the per-save table (above),
            # so the SPACE_PLAN_RESULT_REF child table is redundant — skip it for speed.
            # Only fall back to the child table if the per-save ref columns could NOT be created.
            ref_saved = 0
            _ref_cols_present = bool(ref_names & {n for (n, _s) in save_src})
            if compare_meta and not _ref_cols_present:
                _update_save_job(req.job_id, PHASE='references', SAVED_ROWS=total_saved)
                try:
                    ref_saved = _save_refs(result_rows, compare_meta, plan_dt, req.st_cds, saved_at, saved_by, save_id)
                    logger.info(f"[sp/save] reference rows saved (fallback child table): {ref_saved}")
                except Exception as _e:
                    logger.warning(f"[sp/save] reference save failed (non-fatal): {_e}")

            # Month-wise result — one row per category per plan month (rows × months = huge).
            # Skipped unless explicitly requested, to keep the save fast.
            month_saved = 0
            if req.save_month_wise:
                _update_save_job(req.job_id, PHASE='month')
                try:
                    month_saved = _save_month_wise(result_rows, plan_dt, fy_clean, plan_months,
                                                   req.st_cds, saved_at, saved_by, save_id)
                    logger.info(f"[sp/save] month-wise rows saved: {month_saved}")
                except Exception as _e:
                    logger.warning(f"[sp/save] month-wise save failed (non-fatal): {_e}")

            # Job done.
            _update_save_job(req.job_id, STATUS='done', PHASE='done', SAVED_ROWS=total_saved, SAVE_ID=save_id)

            # Finalize the save-log row count/duration now that everything is written.
            try:
                upd_conn = get_connection(); upd_cur = upd_conn.cursor()
                upd_cur.execute("UPDATE dbo.SPACE_PLAN_SAVE_LOG SET ROW_COUNT = ?, DURATION_MS = ? WHERE ID = ?",
                                (total_saved, int((time.time() - t0) * 1000), save_id))
                upd_conn.commit(); upd_cur.close(); upd_conn.close()
            except Exception as _e:
                logger.warning(f"[sp/save] save-log update failed (non-fatal): {_e}")

            logger.info(f"[sp/execute] Saved {total_saved} rows (save_id={save_id}) in {int((time.time()-t0)*1000)}ms")
            return {
                'ok': True,
                'save_id': save_id,
                'save_name': save_name,
                'table_name': table_name,
                'nat_model_period': period_lbl,
                'rows_saved': total_saved,
                'ref_rows_saved': ref_saved,
                'month_rows_saved': month_saved,
                'duration_ms': int((time.time() - t0) * 1000),
                'plan_dt': plan_dt,
                'fy': fy_clean,
                'months': plan_months,
                'direct_save': True,
            }

        # Preview / non-save path — drop the internal monthly map before returning
        for r in result_rows:
            r.pop('_MONTHLY', None)

        # ── Budget (SALE_BGT_DATA) — BGT_SALE_Q/V averaged over the selected FY + months ──
        bgt_meta = None
        bgt_months = [str(m).strip() for m in (req.bgt_months or []) if str(m).strip()]
        if req.bgt_fy and bgt_months and result_rows:
            fy_s = san_str(str(req.bgt_fy))
            mon_in = ', '.join(f"'{san_str(m)}'" for m in bgt_months)
            st_set = sorted({r.get('ST_CD') for r in result_rows if r.get('ST_CD')})
            st_in = ', '.join(f"'{san_str(s)}'" for s in st_set)
            cond = f"(FY_YEAR = '{fy_s}' AND FY_MONTH IN ({mon_in}))"
            cursor.execute(f"""
                SELECT ST_CD, MAJ_CAT,
                  AVG(CASE WHEN {cond} THEN ISNULL(SALE_Q, 0) END) AS BGT_SALE_Q,
                  AVG(CASE WHEN {cond} THEN ISNULL(SALE_V, 0) END) AS BGT_SALE_V
                FROM {_bgt_source_sql(req.bgt_source)}
                WHERE FY_YEAR = '{fy_s}' {f'AND ST_CD IN ({st_in})' if st_in else ''}
                GROUP BY ST_CD, MAJ_CAT
            """)
            bmap = {}
            for b in _rows_to_dicts(cursor):
                bmap[(b['ST_CD'], b['MAJ_CAT'])] = b
            _f2 = lambda x: float(x) if x is not None else None
            for r in result_rows:
                b = bmap.get((r.get('ST_CD'), r.get('MAJ_CAT'))) or {}
                r['BGT_SALE_Q'] = _f2(b.get('BGT_SALE_Q'))
                r['BGT_SALE_V'] = _f2(b.get('BGT_SALE_V'))
            bgt_meta = {'fy': req.bgt_fy, 'months': bgt_months}

        # Cap the rows sent back to the browser. The UI only renders the first ~500;
        # returning 100k+ rows produces a hundreds-of-MB JSON that the Node proxy
        # (parse + re-serialize) can choke on → frontend 500. Full data is in the DB
        # after Save. `total` still reports the true row count.
        PREVIEW_ROW_CAP = 5000
        full_total = len(result_rows)
        out_rows = result_rows[:PREVIEW_ROW_CAP]
        # EVERY run writes the export file, not just capped ones. The browser can no longer
        # build the download itself (the banded .xlsx needs merged cells and frozen panes), so
        # this is the only writer — and having it run unconditionally means Export is always a
        # file stream rather than a second, independently-computed result.
        #
        # OFF THE CRITICAL PATH. Building a 224k-row workbook took 238 SECONDS of the last
        # run — 44% of its total — and the caller was blocked for every one of them while
        # waiting for a grid it already had. It now runs on a daemon thread after the
        # response is assembled. Safe because result_rows is READ-ONLY from here on: the
        # only later uses are len() and a set comprehension for preview_stores.
        # _export_cache_get already treats a missing entry as a miss, so an Export that
        # arrives before the writer finishes just recomputes, exactly as before.
        # CSV FIRST, then the workbook. The CSV takes ~0.8 min against the workbook's ~8.5,
        # so the fast download is ready almost immediately after a run while the formatted
        # one keeps building. Both park themselves whenever a compute is in flight.
        _bg_key = _run_key(req, _strcap_state(strcap_3m, strcap_4m, strcap_3m_vat,
                                              strcap_4m_vat, strcap_mc, strcap_mc_vat))

        _bg_by = str(req.saved_by or 'system')
        _bg_month = str(req.plan_month or '') or plan_dt

        def _build_exports():
            # An ASYNC EXPORT asked for one specific format and already owns a job row, so
            # build only that and report into it. A normal run builds both speculatively:
            # CSV first because it is ~8x quicker, so the fast download is ready long
            # before the workbook.
            if req.export_job_id:
                _one_csv = str(req.export_fmt or 'xlsx').lower() == 'csv'
                # The REQUESTED format first, reporting into the job row the user is watching.
                _export_cache_put(_bg_key + ('.csv' if _one_csv else ''),
                                  result_rows, derived_layout, compare_meta, plan_dt,
                                  writer=_write_fixture_core_csv if _one_csv else None,
                                  ext='csv' if _one_csv else 'xlsx',
                                  requested_by=_bg_by, plan_month=_bg_month,
                                  job_id=req.export_job_id)
                # Then the OTHER format, from the rows already in hand. This used to `return`
                # here, so asking for xlsx and then csv (or the reverse) ran the ENTIRE plan a
                # second time — minutes of compute to re-derive rows that were still in memory
                # a moment earlier. Writing the sibling costs only its write; skipping it costs
                # a full recompute plus that same write. No job_id: it is speculative, so it
                # must not report progress into the row the user is watching, and it parks
                # itself whenever a real compute is in flight.
                try:
                    _export_cache_put(_bg_key + ('' if _one_csv else '.csv'),
                                      result_rows, derived_layout, compare_meta, plan_dt,
                                      writer=None if _one_csv else _write_fixture_core_csv,
                                      ext='xlsx' if _one_csv else 'csv',
                                      requested_by=_bg_by, plan_month=_bg_month,
                                      track=False)   # no job row: nobody asked for this one
                except Exception as _e:
                    # Speculative only — the user's own download already succeeded above.
                    logger.warning('[sp/export] sibling format build failed: %s', _e)
                return
            _export_cache_put(_bg_key + '.csv', result_rows, derived_layout, compare_meta,
                              plan_dt, writer=_write_fixture_core_csv, ext='csv',
                              requested_by=_bg_by, plan_month=_bg_month)
            _export_cache_put(_bg_key, result_rows, derived_layout, compare_meta, plan_dt,
                              requested_by=_bg_by, plan_month=_bg_month)

        threading.Thread(target=_build_exports, name='sp-export-cache', daemon=True).start()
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
            'preview_stores': len(set(r.get('ST_CD', '') for r in result_rows)),
            'is_preview': (req.preview_limit or 0) > 0,
            'run_at': datetime.utcnow().isoformat() + 'Z',
            'run_params': {          # so the page can show WHAT was run, and restore the filters
                'fy': fy_clean, 'months': plan_months, 'plan_dt': plan_dt,
                'period': req.period, 'st_cds': req.st_cds or [],
                'states': req.states or [], 'divs': req.divs or [],
                'strcap_3m_id': req.strcap_3m_id, 'strcap_4m_id': req.strcap_4m_id,
                'strcap_mc_id': req.strcap_mc_id,
                'compare_refs': req.compare_refs or [],
                'plan_month': req.plan_month,   # the month the run is FOR, restored into the bar
                'with_floor': req.with_floor is not False,
            },
            'derived_layout': derived_layout,   # per-column algorithm text (header tooltips)
            # The resolved Fixture Core layout — ordered [{band, key, header, kind, num}]. The
            # grid renders straight from this, so its column order and group bands are the same
            # object the .xlsx download and the per-save table are built from and cannot drift.
            'columns': fixture_core_columns(derived_layout, compare_meta),
        }
        # Snapshot so opening Fixture Core restores this grid instead of an empty state.
        _last_run_put(req.saved_by, payload)
        return payload

    except Exception as e:
        logger.error(f"[sp/execute] ERROR: {e}", exc_info=True)
        raise
    finally:
        cursor.close()
        conn.close()
