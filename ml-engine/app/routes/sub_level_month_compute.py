"""
Monthly Sub-Level Plan route — POST /compute/sub-level-month

Re-runs the FULL monthly Transfer-In + Purchase-Plan algorithm at sub-value
granularity for the requested levels, writing MTF_IN_PLAN_SUB / MTF_PP_PLAN_SUB
(LEVEL discriminator). Mirrors the weekly /compute/sub-level route.

Inputs per level come from the level's own tables (MTF_REV_SALE_QTY_*, etc.);
shared inputs (cover days, density, GRT %, delivery-pending) come from the same
tables the main monthly plan uses. Levels with no data are skipped gracefully.

Runs synchronously. For a full unfiltered run of a large level (e.g. SEG, ~12M
rows) prefer filtering by majCat — Python loads the level's sale/display into
memory, so category-scoped runs are far lighter.
"""
import json
import logging
import os
import subprocess
import sys
import time
import uuid
from typing import List, Optional

from fastapi import APIRouter
from pydantic import BaseModel

from ..db import get_connection
from ..algorithms.sub_level_plan_month import (
    LEVEL_CFG, MTF_COLS_SUB, MTF_PP_COLS_SUB,
    build_sub_fiscal_map_wide, compute_transfer_in_month_sub,
    build_trf_agg_sub, compute_purchase_plan_month_sub,
)

logger = logging.getLogger(__name__)
router = APIRouter()


def _ensure_jobs_table(conn):
    """Same dbo.MTF_COMPUTE_JOBS table the monthly TRF-IN background job uses —
    reusing it means the header notification bell (which reads this table under
    kind='trf_in') picks up sub-level jobs automatically, no bell-side changes."""
    conn.cursor().execute("""
        IF OBJECT_ID('dbo.MTF_COMPUTE_JOBS','U') IS NULL
        CREATE TABLE dbo.MTF_COMPUTE_JOBS (
            JOB_ID      NVARCHAR(50) NOT NULL PRIMARY KEY,
            JOB_TYPE    NVARCHAR(20) NOT NULL DEFAULT 'TRF_IN',
            STATUS      NVARCHAR(20) NOT NULL DEFAULT 'running',
            STAGE       NVARCHAR(200),
            PCT         INT DEFAULT 0,
            ROWS_DONE   INT DEFAULT 0,
            COMBOS      INT DEFAULT 0,
            TOTAL_ROWS  INT DEFAULT 0,
            ELAPSED_MS  INT,
            ERROR_MSG   NVARCHAR(MAX),
            STARTED_AT  DATETIME2 DEFAULT GETDATE(),
            UPDATED_AT  DATETIME2 DEFAULT GETDATE()
        )
    """)
    conn.commit()


class SubLevelMonthRequest(BaseModel):
    startMonthId: int
    endMonthId: int
    levels: Optional[List[str]] = ['MVGR', 'SZ', 'SEG', 'VND', 'YRN', 'FIT', 'CLR', 'WVE']
    stCd:   Optional[str] = None
    majCat: Optional[str] = None
    createdBy: Optional[str] = 'system'
    # When true: spawn a background subprocess (same MTF_COMPUTE_JOBS table /
    # notification-bell plumbing the monthly TRF-IN "Run in background" uses) and
    # return {ok, async: True, job_id} immediately instead of blocking the request.
    runInBackground: Optional[bool] = False
    # Default True preserves the original always-both behaviour for any caller
    # that omits this field. Set False to compute TRF only (skip Purchase Plan
    # entirely — no MTF_PP_PLAN_SUB delete/insert for the requested levels).
    alsoRunPP: Optional[bool] = True


def _safe_str(s):
    return str(s or '').replace("'", "''")


def _rows_to_dicts(cursor):
    cols = [col[0] for col in cursor.description]
    return [dict(zip(cols, row)) for row in cursor.fetchall()]


def _bulk_insert(conn, table, cols, rows, batch_size=5000):
    if not rows:
        return 0
    cursor = conn.cursor()
    cursor.fast_executemany = True
    placeholders = ', '.join(['?' for _ in cols])
    col_list = ', '.join(f'[{c}]' for c in cols)
    sql = f"INSERT INTO dbo.{table} ({col_list}) VALUES ({placeholders})"
    total = 0
    for i in range(0, len(rows), batch_size):
        batch = rows[i:i + batch_size]
        params = [tuple(r.get(c) for c in cols) for r in batch]
        cursor.executemany(sql, params)
        conn.commit()
        total += len(batch)
    cursor.close()
    return total


def _table_has_rows(cursor, table):
    try:
        cursor.execute(f"SELECT TOP 1 1 FROM dbo.{table}")
        return cursor.fetchone() is not None
    except Exception:
        return False


def _ensure_output_tables(conn):
    """Create MTF_IN_PLAN_SUB / MTF_PP_PLAN_SUB if absent (matches 46_*.sql)."""
    cursor = conn.cursor()
    cursor.execute("""
        IF OBJECT_ID('dbo.MTF_IN_PLAN_SUB','U') IS NULL
        CREATE TABLE dbo.MTF_IN_PLAN_SUB (
          LEVEL NVARCHAR(10), SUB_VALUE NVARCHAR(100),
          ST_CD NVARCHAR(20), ST_NM NVARCHAR(200), RDC_CD NVARCHAR(20),
          MAJ_CAT NVARCHAR(100), SSN NVARCHAR(10),
          MONTH_ID INT, MN_ST_DT DATE, MN_END_DT DATE, CAL_YEAR INT, CAL_MONTH INT, MONTH_NM NVARCHAR(3),
          COVER_DAY DECIMAL(18,4), BGT_DISP_CL_Q DECIMAL(18,4), BGT_DISP_OPT DECIMAL(18,4),
          COVER_DAYS_CM1 DECIMAL(18,4), COVER_DAYS_CM2 DECIMAL(18,4), COVER_SALE_QTY DECIMAL(18,4),
          BGT_ST_CL_MBQ DECIMAL(18,4), BGT_DISP_OPT_MBQ DECIMAL(18,4),
          OP_STK DECIMAL(18,4), NT_ACT_Q DECIMAL(18,4), NET_BGT_CF DECIMAL(18,4),
          CM_SALE_Q DECIMAL(18,4), CM1_SALE_Q DECIMAL(18,4), CM2_SALE_Q DECIMAL(18,4),
          TRF_IN_STK_Q DECIMAL(18,4), TRF_IN_OPT_CNT DECIMAL(18,4), TRF_IN_OPT_MBQ DECIMAL(18,4),
          DC_MBQ DECIMAL(18,4), BGT_CL_STK DECIMAL(18,4), BGT_NT_ACT_Q DECIMAL(18,4), NET_ST_CL_STK_Q DECIMAL(18,4),
          ST_CL_EXCESS_Q DECIMAL(18,4), ST_CL_SHORT_Q DECIMAL(18,4),
          CREATED_AT DATETIME DEFAULT GETDATE(), CREATED_BY NVARCHAR(100)
        )
    """)
    conn.commit()
    cursor.execute("""
        IF OBJECT_ID('dbo.MTF_PP_PLAN_SUB','U') IS NULL
        CREATE TABLE dbo.MTF_PP_PLAN_SUB (
          LEVEL NVARCHAR(10), SUB_VALUE NVARCHAR(100),
          RDC_CD NVARCHAR(20), RDC_NM NVARCHAR(200), MAJ_CAT NVARCHAR(100), SSN NVARCHAR(10),
          MONTH_ID INT, MN_ST_DT DATE, MN_END_DT DATE, CAL_YEAR INT, CAL_MONTH INT, MONTH_NM NVARCHAR(3),
          DC_STK_Q DECIMAL(18,4), GRT_STK_Q DECIMAL(18,4), S_GRT_STK_Q DECIMAL(18,4),
          BIN_CAP_DC_TEAM DECIMAL(18,4), BIN_CAP DECIMAL(18,4),
          BGT_DISP_CL_Q DECIMAL(18,4),
          CM_SALE_Q DECIMAL(18,4), CM1_SALE_Q DECIMAL(18,4), CM2_SALE_Q DECIMAL(18,4), CM3_SALE_Q DECIMAL(18,4),
          BGT_ST_OP_MBQ DECIMAL(18,4), NET_ST_OP_STK_Q DECIMAL(18,4),
          BGT_DC_OP_STK_Q DECIMAL(18,4), NT_ACT_Q DECIMAL(18,4), BGT_CF_STK_Q DECIMAL(18,4),
          TTL_GRT_STK_Q DECIMAL(18,4), OP_GRT_STK_Q DECIMAL(18,4), NT_ACT_STK DECIMAL(18,4),
          GRT_CONS_PCT DECIMAL(18,6), GRT_CONS_Q DECIMAL(18,4), PP_NET_BGT_CF_STK_Q DECIMAL(18,4),
          CM_TRF_OUT_Q DECIMAL(18,4), [CM+1_TRF_OUT_Q] DECIMAL(18,4), TTL_TRF_OUT_Q DECIMAL(18,4),
          BGT_ST_CL_MBQ DECIMAL(18,4), NET_BGT_ST_CL_STK_Q DECIMAL(18,4), NET_SSNL_CL_STK_Q DECIMAL(18,4),
          BGT_DC_MBQ DECIMAL(18,4), BGT_DC_CL_MBQ DECIMAL(18,4), BGT_DC_CL_STK_Q DECIMAL(18,4),
          BGT_PUR_Q_INIT DECIMAL(18,4), POS_PO_RAISED DECIMAL(18,4), NEG_PO_RAISED DECIMAL(18,4),
          BGT_CO_CL_STK_Q DECIMAL(18,4),
          DC_STK_EXCESS_Q DECIMAL(18,4), DC_STK_SHORT_Q DECIMAL(18,4),
          ST_STK_EXCESS_Q DECIMAL(18,4), ST_STK_SHORT_Q DECIMAL(18,4),
          CO_STK_EXCESS_Q DECIMAL(18,4), CO_STK_SHORT_Q DECIMAL(18,4),
          DEL_PEND_Q DECIMAL(18,4), GRT_BIN_REQ DECIMAL(18,4),
          CREATED_AT DATETIME DEFAULT GETDATE(), CREATED_BY NVARCHAR(100)
        )
    """)
    conn.commit()
    cursor.close()


def _run_sub_level_compute(req: SubLevelMonthRequest, conn, on_progress=None):
    """Core compute — shared by the synchronous route path and the background
    worker subprocess. `conn` lifecycle (open/close) belongs to the CALLER.
    `on_progress(pct, stage)`, when given, is called at coarse checkpoints
    (per setup phase, then once per level) — good enough for a real progress
    bar / notification-bell stage text without instrumenting the per-combo math."""
    def prog(pct, stage):
        if on_progress:
            try: on_progress(pct, stage)
            except Exception: pass

    t0 = time.time()
    valid_levels = [l for l in (req.levels or []) if l in LEVEL_CFG]
    if not valid_levels:
        return {'ok': False, 'error': 'No valid levels specified'}

    s, e = req.startMonthId, req.endMonthId
    st_cd, maj_cat = req.stCd, req.majCat

    _ensure_output_tables(conn)
    cursor = conn.cursor()

    try:
        prog(2, 'loading months')
        # 1. Months in range
        cursor.execute(f"""
            SELECT MONTH_ID, CAL_YEAR, CAL_MONTH, MONTH_NM, MONTH_SEQ, MN_ST_DT, MN_END_DT
            FROM dbo.MTF_MONTH_CALENDAR
            WHERE MONTH_ID BETWEEN {s} AND {e}
            ORDER BY MONTH_ID
        """)
        months = _rows_to_dicts(cursor)
        if not months:
            return {'ok': False, 'error': 'No months found in range'}

        cursor.execute(f"SELECT TOP 1 MONTH_ID FROM dbo.MTF_MONTH_CALENDAR WHERE MONTH_ID > {e} ORDER BY MONTH_ID")
        nx = cursor.fetchone()
        next_month_id = nx[0] if nx else None

        prog(5, 'loading store x category combos')
        # 2. Store × category combos (same source as main monthly TRF)
        store_f = f"AND s.ST_CD = '{_safe_str(st_cd)}'" if st_cd else ''
        cat_f   = f"AND b.MAJ_CAT = '{_safe_str(maj_cat)}'" if maj_cat else ''
        cursor.execute(f"""
            SELECT s.ST_CD, s.ST_NM, s.RDC_CD, s.RDC_NM, ph.SSN, s.OP_DATE, s.STATUS,
                   b.MAJ_CAT, b.BIN_CAP, b.BIN_CAP_DC_TEAM,
                   ISNULL(d.ACC_DENSITY, 1) AS ACC_DENSITY
            FROM dbo.TRF_STORE_MASTER s
            CROSS JOIN dbo.MTF_BIN_CAPACITY b
            LEFT JOIN dbo.MTF_DENSITY d ON d.MAJ_CAT = b.MAJ_CAT
            LEFT JOIN (
                SELECT MAJ_CAT_NM, MAX(SSN) AS SSN
                FROM dbo.TRF_PRODUCT_HIERARCHY GROUP BY MAJ_CAT_NM
            ) ph ON ph.MAJ_CAT_NM = b.MAJ_CAT
            WHERE (s.STATUS IS NULL OR s.STATUS NOT IN ('CLOSED','INACTIVE'))
            {store_f} {cat_f}
        """)
        combos = _rows_to_dicts(cursor)
        if not combos:
            return {'ok': False, 'error': 'No store × category combos found'}

        # store -> RDC ; (RDC,CAT) -> info  (for PP combos)
        store_rdc = {c['ST_CD']: (c.get('RDC_CD') or '') for c in combos}
        rdc_cat_info = {}
        for c in combos:
            k = (c.get('RDC_CD') or '', c['MAJ_CAT'])
            if k not in rdc_cat_info:
                rdc_cat_info[k] = {
                    'RDC_NM': c.get('RDC_NM') or '', 'SSN': c.get('SSN') or 'OC',
                    'BIN_CAP': c.get('BIN_CAP'), 'BIN_CAP_DC_TEAM': c.get('BIN_CAP_DC_TEAM'),
                }

        prog(10, 'loading cover days, GRT %, delivery-pending')
        # 3. Cover days (shared, per store)
        cov_w = f"WHERE ST_CD = '{_safe_str(st_cd)}'" if st_cd else ''
        cm_cov = ', '.join([f'CM_{n}' for n in range(12)])
        cursor.execute(f"SELECT ST_CD, {cm_cov} FROM dbo.MTF_STORE_COVER_DAYS {cov_w}")
        cover_map = {}
        for row in _rows_to_dicts(cursor):
            cover_map[row['ST_CD']] = [float(row.get(f'CM_{n}') or 30) for n in range(12)]

        # 4. GRT contribution % (shared, by SSN)
        cursor.execute("SELECT SSN, CM_0, CM_1, CM_2, CM_3, CM_4, CM_5, CM_6, CM_7, CM_8, CM_9, CM_10, CM_11 FROM dbo.MTF_GRT_CONTRIBUTION")
        grt_map = {}
        for row in _rows_to_dicts(cursor):
            grt_map[(row['SSN'] or '').strip().upper()] = [float(row.get(f'CM_{n}') or 0) for n in range(12)]

        # 5. Delivery pending (shared, RDC × CAT) — RDC-keyed, so no store filter
        dp_w = f"WHERE MAJ_CAT = '{_safe_str(maj_cat)}'" if maj_cat else ''
        cm_dp = ', '.join([f'CM_{n}' for n in range(12)])
        try:
            cursor.execute(f"SELECT RDC_CD, MAJ_CAT, {cm_dp} FROM dbo.MTF_DEL_PEND {dp_w}")
            del_pend_rdc = {}
            for row in _rows_to_dicts(cursor):
                del_pend_rdc[(row['RDC_CD'] or '', row['MAJ_CAT'])] = [float(row.get(f'CM_{n}') or 0) for n in range(12)]
        except Exception:
            del_pend_rdc = {}

        trf_grand = 0
        pp_grand = 0
        per_level = {}
        n_levels = len(valid_levels)

        for li, level in enumerate(valid_levels):
            prog(15 + round(80 * li / n_levels), f'computing {level} ({li + 1}/{n_levels})')
            cfg = LEVEL_CFG[level]
            if not _table_has_rows(cursor, cfg['saleTable'] + '_W'):
                logger.info(f"[sl-month] {level}: no data in {cfg['saleTable']}_W, skipping")
                per_level[level] = {'trf': 0, 'pp': 0, 'skipped': True}
                continue

            # ── Sub sale / display (WIDE) → fiscal maps ──
            # Read the _W tables, not the long compatibility views: one row per key with 12 slots
            # instead of 12 rows, so a full SEG run pulls ~920K rows over the wire rather than ~11M.
            # The long views still exist for ad-hoc queries; nothing here needs them.
            qf = []
            if st_cd:   qf.append(f"ST_CD = '{_safe_str(st_cd)}'")
            if maj_cat: qf.append(f"MAJ_CAT = '{_safe_str(maj_cat)}'")
            qw = ('WHERE ' + ' AND '.join(qf)) if qf else ''

            m_slots = ', '.join(f'M{i}' for i in range(12))
            r_slots = ', '.join(f'R{i}' for i in range(12))

            cursor.execute(f"SELECT ST_CD, MAJ_CAT, SUB_VALUE, FIRST_MONTH_DATE, {m_slots} "
                           f"FROM dbo.{cfg['saleTable']}_W {qw}")
            sale_records = _rows_to_dicts(cursor)
            sale_sub_map = build_sub_fiscal_map_wide(sale_records, 'M')

            cursor.execute(f"SELECT ST_CD, MAJ_CAT, SUB_VALUE, FIRST_MONTH_DATE, {r_slots} "
                           f"FROM dbo.{cfg['dispTable']}_W {qw}")
            disp_records = _rows_to_dicts(cursor)
            disp_sub_map = build_sub_fiscal_map_wide(disp_records, 'R')

            # ── Sub store opening stock (latest snapshot) ──
            stk_w = [f"SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM dbo.{cfg['stStkTable']})"]
            if st_cd:   stk_w.append(f"ST_CD = '{_safe_str(st_cd)}'")
            if maj_cat: stk_w.append(f"MAJ_CAT = '{_safe_str(maj_cat)}'")
            sub_stk_map = {}
            try:
                cursor.execute(f"""SELECT ST_CD, MAJ_CAT, CAST(SUB_VALUE AS NVARCHAR(100)) AS SUB_VALUE, STK_QTY
                                   FROM dbo.{cfg['stStkTable']} WHERE {' AND '.join(stk_w)}""")
                for r in _rows_to_dicts(cursor):
                    sub_stk_map.setdefault(r['ST_CD'], {}).setdefault(r['MAJ_CAT'], {})[str(r['SUB_VALUE'] or '')] = float(r.get('STK_QTY') or 0)
            except Exception:
                pass

            # ── TRF sub-level ──
            trf_rows = compute_transfer_in_month_sub(
                level=level, months=months, combos=combos,
                sale_sub_map=sale_sub_map, disp_sub_map=disp_sub_map,
                sub_stk_map=sub_stk_map, cover_map=cover_map, created_by=req.createdBy,
            )

            # ── Aggregate for PP — skipped entirely when alsoRunPP=False (TRF-only run;
            # any previously-computed PP rows for this level are left untouched, not deleted) ──
            pp_rows = []
            if req.alsoRunPP:
                trf_agg = build_trf_agg_sub(trf_rows)

                # RDC-level sub sale (sum stores) → {(RDC,CAT,SUB): [12]}
                sale_rdc_sub = {}
                for st, cats in sale_sub_map.items():
                    rdc = store_rdc.get(st, '')
                    for cat, subs in cats.items():
                        for sub, arr in subs.items():
                            key = (rdc, cat, str(sub))
                            acc = sale_rdc_sub.setdefault(key, [0.0] * 12)
                            for i in range(12):
                                acc[i] += arr[i]

                # DC / GRT opening stock (latest snapshot) → {(RDC,CAT,SUB): {dc,grt}}
                dc_w = [f"SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM dbo.{cfg['dcStkTable']})"]
                if maj_cat: dc_w.append(f"MAJ_CAT = '{_safe_str(maj_cat)}'")
                dc_stk_sub = {}
                try:
                    cursor.execute(f"""SELECT RDC_CD, MAJ_CAT, CAST(SUB_VALUE AS NVARCHAR(100)) AS SUB_VALUE, DC_STK_Q, GRT_STK_Q
                                       FROM dbo.{cfg['dcStkTable']} WHERE {' AND '.join(dc_w)}""")
                    for r in _rows_to_dicts(cursor):
                        dc_stk_sub[(r['RDC_CD'] or '', r['MAJ_CAT'], str(r['SUB_VALUE'] or ''))] = {
                            'dc': float(r.get('DC_STK_Q') or 0), 'grt': float(r.get('GRT_STK_Q') or 0)}
                except Exception:
                    pass

                # Split RDC×CAT delivery-pending to sub by per-month sub sale share
                del_pend_sub = {}
                # denom per (RDC,CAT,fiscal) = sum sub sale
                denom = {}
                for (rdc, cat, sub), arr in sale_rdc_sub.items():
                    d = denom.setdefault((rdc, cat), [0.0] * 12)
                    for i in range(12):
                        d[i] += arr[i]
                for (rdc, cat, sub), arr in sale_rdc_sub.items():
                    dp = del_pend_rdc.get((rdc, cat))
                    if not dp:
                        continue
                    d = denom.get((rdc, cat), [0.0] * 12)
                    del_pend_sub[(rdc, cat, sub)] = [
                        (dp[i] * (arr[i] / d[i])) if d[i] else 0.0 for i in range(12)
                    ]

                # PP combos = distinct (RDC,CAT,SUB) from TRF aggregation
                combos_sub = []
                for (rdc, cat, sub) in trf_agg.keys():
                    info = rdc_cat_info.get((rdc, cat), {})
                    combos_sub.append({
                        'RDC_CD': rdc, 'RDC_NM': info.get('RDC_NM', ''), 'MAJ_CAT': cat,
                        'SSN': info.get('SSN', 'OC'), 'BIN_CAP': info.get('BIN_CAP'),
                        'BIN_CAP_DC_TEAM': info.get('BIN_CAP_DC_TEAM'), 'SUB_VALUE': sub,
                    })

                pp_rows = compute_purchase_plan_month_sub(
                    level=level, months=months, combos_sub=combos_sub,
                    trf_agg_map=trf_agg, next_month_id=next_month_id,
                    sale_rdc_sub_map=sale_rdc_sub, dc_stk_sub_map=dc_stk_sub,
                    grt_map=grt_map, del_pend_sub_map=del_pend_sub, created_by=req.createdBy,
                )

            # ── Delete existing rows for this level (+ filters), then insert ──
            # MTF_PP_PLAN_SUB is only touched when alsoRunPP — a TRF-only run must not
            # wipe out PP data a previous (TRF+PP) run already computed for this level.
            tables_to_touch = [('MTF_IN_PLAN_SUB', 'ST_CD')]
            if req.alsoRunPP:
                tables_to_touch.append(('MTF_PP_PLAN_SUB', 'RDC_CD'))
            for tbl, key_col in tables_to_touch:
                dparts = [f"LEVEL = '{level}'", f"MONTH_ID BETWEEN {s} AND {e}"]
                if maj_cat: dparts.append(f"MAJ_CAT = '{_safe_str(maj_cat)}'")
                if st_cd and key_col == 'ST_CD': dparts.append(f"ST_CD = '{_safe_str(st_cd)}'")
                try:
                    cursor.execute(f"DELETE FROM dbo.{tbl} WHERE {' AND '.join(dparts)}")
                    conn.commit()
                except Exception:
                    pass

            trf_n = _bulk_insert(conn, 'MTF_IN_PLAN_SUB', MTF_COLS_SUB, trf_rows)
            pp_n  = _bulk_insert(conn, 'MTF_PP_PLAN_SUB', MTF_PP_COLS_SUB, pp_rows) if req.alsoRunPP else 0
            trf_grand += trf_n
            pp_grand += pp_n
            per_level[level] = {'trf': trf_n, 'pp': pp_n}
            logger.info(f"[sl-month] {level}: trf={trf_n} pp={pp_n}")
            prog(15 + round(80 * (li + 1) / n_levels), f'{level} done — trf={trf_n} pp={pp_n}')

        cursor.close()
        elapsed_ms = int((time.time() - t0) * 1000)
        return {
            'ok': True, 'trfRows': trf_grand, 'ppRows': pp_grand,
            'months': len(months), 'perLevel': per_level, 'elapsed_ms': elapsed_ms,
        }

    except Exception as ex:
        logger.error(f"[sl-month] ERROR: {ex}", exc_info=True)
        return {'ok': False, 'error': str(ex)}


@router.post('/sub-level-month')
def execute_sub_level_month(req: SubLevelMonthRequest):
    if not req.runInBackground:
        # Unchanged synchronous path — same behaviour as before this feature existed.
        conn = get_connection()
        try:
            return _run_sub_level_compute(req, conn)
        finally:
            try: conn.close()
            except Exception: pass

    # Background path: insert a job row (dbo.MTF_COMPUTE_JOBS, JOB_TYPE='SUB_LEVEL' —
    # same table the monthly TRF-IN background job uses, so the header notification
    # bell picks this up automatically), spawn an isolated subprocess, return job_id
    # immediately so uvicorn's event loop is never blocked by a multi-minute run.
    conn = get_connection()
    try:
        _ensure_jobs_table(conn)
        job_id = str(uuid.uuid4())
        levels_label = '+'.join(req.levels or [])
        cur = conn.cursor()
        cur.execute("""
            INSERT INTO dbo.MTF_COMPUTE_JOBS (JOB_ID, JOB_TYPE, STATUS, STAGE, PCT, ROWS_DONE, COMBOS)
            VALUES (?, ?, 'running', 'starting', 0, 0, 0)
        """, [job_id, f'SUB_LEVEL {levels_label}'.strip()[:20]])
        conn.commit()
        cur.close()
    finally:
        conn.close()

    script = os.path.normpath(os.path.join(os.path.dirname(__file__), '..', 'worker', 'run_sub_level_month.py'))
    req_json = json.dumps(req.dict())
    log_dir = os.path.join(os.path.dirname(__file__), '..', '..', 'logs')
    os.makedirs(log_dir, exist_ok=True)
    log_path = os.path.join(log_dir, f'sub_level_{job_id}.log')
    log_fh = open(log_path, 'w')
    subprocess.Popen([sys.executable, script, job_id, req_json], stdout=log_fh, stderr=log_fh)
    logger.info(f"[sl-month] Background run started: job_id={job_id}, log={log_path}")
    return {'ok': True, 'async': True, 'job_id': job_id}


@router.get('/sub-level-month/status/{job_id}')
def get_sub_level_job_status(job_id: str):
    conn = get_connection()
    try:
        _ensure_jobs_table(conn)
        cursor = conn.cursor()
        cursor.execute("""
            SELECT STATUS, STAGE, PCT, ROWS_DONE, COMBOS, TOTAL_ROWS, ELAPSED_MS, ERROR_MSG
            FROM dbo.MTF_COMPUTE_JOBS WHERE JOB_ID = ?
        """, [job_id])
        row = cursor.fetchone()
        if not row:
            return {'ok': False, 'error': 'Job not found'}
        cols = ['status', 'stage', 'pct', 'rows_done', 'combos', 'rows', 'elapsed_ms', 'error']
        return {'ok': True, **dict(zip(cols, row))}
    finally:
        conn.close()
