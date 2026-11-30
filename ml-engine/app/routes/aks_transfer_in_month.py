"""aks_transfer_in_month.py — AKASH SIR MODULE (P4) : MONTHLY Transfer In Plan on Snowflake.

Snowflake sibling of ``routes/transfer_in_month.py`` + ``worker/run_trf_in.py``.
The live MSSQL versions are untouched.

  reads   V2RETAIL.AKS_SILVER.SLV_MTF_* / SLV_TRF_STORE_MASTER / SLV_DIM_PRODUCT
  writes  V2RETAIL.AKS_GOLD.MTF_IN_PLAN
  jobs    V2RETAIL.AKS_OPS.AKS_COMPUTE_JOBS
  algo    app.algorithms.transfer_in_month.compute_transfer_in_month ← IMPORTED

────────────────────────────────────────────────────────────────────────────────
PRODUCT MASTER IS THE UNIVERSE (changed 2026-09-15)
────────────────────────────────────────────────────────────────────────────────
Who gets planned is decided by the TWO MASTER PAGES and nothing else:

    /aks/store-master    SLV_DIM_STORE   -> VW_DIM_STORE_PLANNING
                                         -> SLV_TRF_STORE_MASTER   (666 stores)
    /aks/product-master  SLV_DIM_PRODUCT                           (474 categories)

It used to be decided by ``SLV_MTF_BIN_CAPACITY``, which sat on the CROSS JOIN
while the product master only ever reached the query as a LEFT JOIN. That made
an upload file the category master, and the two drifted: bin capacity was last
loaded 2026-08-11 with 390 categories, the product master was re-mastered
2026-09-10 with 474. Measured on 2026-09-15, that drift meant

  * 14 categories planned that DO NOT EXIST in the product master — reported by
    the user as IBW_WLN_B_SUIT, with blank SEG / DIV / SUB DIV / density in the
    grid, because /output enriches from SLV_DIM_PRODUCT and found no row. They
    were not inert: ``IFNULL(d.ACC_DENSITY, 1)`` below defaults a missing density
    to 1 and BGT_DISP_OPT divides by it, so 12 of the 14 carried display numbers
    inflated by the whole density factor (LS_HAIR_ACCESSORIES ~20x, 11,592 rows);
  * 98 real categories never planned at all, silently.

Bin capacity is NOT a master. It owns two numbers the product master does not
carry — BIN_CAP, BIN_CAP_DC_TEAM — so it is a LEFT JOIN, and a category with no
row there is still planned. Density stays on its own table (SLV_MTF_DENSITY, the
DENSITY bulk upload) on purpose: see the note above ENRICHED_COLS in
planning-service/src/routes/akash/transferInMonth.js. Both are keyed off
p.MAJ_CAT now, so neither can add or remove a category again.

The same four-line change is in aks_purchase_plan_month.py,
aks_dyn_grid_month.py and aks_sub_level_month_compute.py — the monthly family
has to agree on the universe or the sub-level and PP grids disagree with this
one about which categories exist. The WEEKLY pair (aks_transfer_in.py,
aks_purchase_plan.py) took the same change on 2026-09-15 - it was running off
SLV_TRF_BIN_CAPACITY, 383 categories against the master's 474.

────────────────────────────────────────────────────────────────────────────────
THE TWO PATHS OF THE ORIGINAL, AND THE DEAD ONE
────────────────────────────────────────────────────────────────────────────────
``routes/transfer_in_month.py`` holds THREE code paths and only two of them run:

  * a synchronous FILTERED path (stCd or majCat given) — live, ported here;
  * an ASYNC full-run path that spawns ``worker/run_trf_in.py`` — live, ported
    to ``worker/aks_run_trf_in.py``;
  * ``run_full_computation()``, an in-process full-run implementation that
    NOTHING CALLS. It is dead: the full-run branch always spawns the subprocess.
    It is not ported, and that is a decision worth recording, because the dead
    copy is not equivalent to the live one — its combos query omits
    ``s.OP_DATE``, which the algorithm reads at line 107 to cap
    ``COVER_DAYS_CM1`` for stores opening in CM+1. Porting it would have carried
    a latent wrong-number bug into a fresh module. Reported, not silently
    dropped.

────────────────────────────────────────────────────────────────────────────────
A COLUMN-LIST DIFFERENCE IN THE ORIGINAL THAT IS PRESERVED, NOT FIXED
────────────────────────────────────────────────────────────────────────────────
The route's ``MTF_COLS`` has 36 entries and includes ``COVER_DAY``. The worker's
``MTF_COLS`` has 35 and DOES NOT — so on SQL Server today, a filtered run
populates ``COVER_DAY`` and a full run leaves it NULL. That is almost certainly
an oversight, but it is observable behaviour, and this port's job is parity, not
repair. Both lists are reproduced exactly as they are (see ``MTF_COLS`` here and
``MTF_COLS_WORKER`` in ``worker/aks_run_trf_in.py``) and the divergence is in the
report so it can be fixed once, on both sides, deliberately.

────────────────────────────────────────────────────────────────────────────────
WHAT SNOWFLAKE HAS NO EQUIVALENT FOR
────────────────────────────────────────────────────────────────────────────────
The MSSQL full run DROPs ``IX_MTF_IN_PLAN_FILTER`` before the bulk load and
rebuilds it after. Snowflake has no secondary indexes — micro-partition pruning
replaces them — so there is nothing to drop and nothing to rebuild, and the
stages are simply absent. Not a silent omission: ``stage`` never claims to have
done it.

The ``TRUNCATE`` vs scoped ``DELETE`` choice IS kept, and for the same reason
(it is near-instant against a large table where the DELETE is not), including the
guard that only truncates when nothing outside the requested month range exists.

────────────────────────────────────────────────────────────────────────────────
SEASONAL CAP WARNING — READ BEFORE TRUSTING A RESULT
────────────────────────────────────────────────────────────────────────────────
The monthly display input this engine reads is
``SLV_MTF_REVISED_DISP_QTY_WIDE``, whose seasonal cap depends on
``MAJ_CAT → SSN``. ``SLV_DIM_PRODUCT`` is EMPTY on the live account, so every
such lookup in the layer that BUILDS that input yields NULL and the cap switches
off silently — an uncapped display series looks perfectly plausible. This engine
therefore reports ``dispRowsRead`` and ``dispRowsCapped`` on every run so an
uncapped input is visible in the response instead of being discovered months
later in a report.
"""
from __future__ import annotations

import json
import logging
import os
import subprocess
import sys
import time
import uuid
from typing import Any, Optional

from fastapi import APIRouter
from pydantic import BaseModel

from .. import sfdb
from ..algo_params import load_algo_params
from ..algorithms.transfer_in_month import build_month_maps, compute_transfer_in_month
from ..utils.mtf_window import WINDOW_CM_COLS, WINDOW_CM_NUMS, WINDOW_SLOTS, load_window_start
from .aks_transfer_in import (
    GLD,
    SLV,
    MissingSourceError,
    as_float,
    as_int,
    assert_no_duplicates,
    gold_delete,
    gold_truncate,
    gold_write,
    normalise_months,
    require_object,
    rows_to_dicts,
    scope_clause,
    ssn_out,
)

logger = logging.getLogger(__name__)
router = APIRouter()

OPS = sfdb.OPS
JOBS = f"{OPS}.AKS_COMPUTE_JOBS"

# The wide views' slots: CM_0 = the calendar's first month, CM_14 = three months
# past its twelfth (db-scripts/443, utils/mtf_window). Imported by the Purchase,
# sub-level and Dynamic Grid AKS engines too, so all of them read one window.
CM_NUMS = WINDOW_CM_NUMS
CM_COLS = WINDOW_CM_COLS

# Verbatim from routes/transfer_in_month.py (36 entries, COVER_DAY present).
MTF_COLS = [
    'ST_CD', 'ST_NM', 'RDC_CD', 'MAJ_CAT', 'SSN',
    'MONTH_ID', 'MN_ST_DT', 'MN_END_DT', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_NM',
    'COVER_DAY',
    'BGT_DISP_CL_Q', 'BGT_DISP_OPT',
    'COVER_DAYS_CM1', 'COVER_DAYS_CM2',
    'COVER_SALE_QTY',
    'BGT_ST_CL_MBQ', 'BGT_DISP_OPT_MBQ',
    'OP_STK', 'NT_ACT_Q', 'NET_BGT_CF',
    'CM_SALE_Q', 'CM1_SALE_Q', 'CM2_SALE_Q',
    'TRF_IN_STK_Q', 'TRF_IN_OPT_CNT', 'TRF_IN_OPT_MBQ',
    'DC_MBQ',
    'BGT_CL_STK', 'BGT_NT_ACT_Q', 'NET_ST_CL_STK_Q',
    'ST_CL_EXCESS_Q', 'ST_CL_SHORT_Q',
    'SUMMER_GRT_Q',                       # db-scripts/450
    'CREATED_AT', 'CREATED_BY',
]


class MtfInRequest(BaseModel):
    startMonthId: int
    endMonthId: int
    stCd: Optional[str] = None
    majCat: Optional[str] = None
    createdBy: Optional[str] = 'system'


# ═══════════════════════════════════════════════════════════════════════════════
# JOB TRACKING — the Snowflake stand-in for dbo.MTF_COMPUTE_JOBS
# ═══════════════════════════════════════════════════════════════════════════════
def ensure_jobs_table(conn=None) -> None:
    """One shared job table for every aks_* compute, keyed by JOB_TYPE.

    Mirrors ``dbo.MTF_COMPUTE_JOBS`` field for field so the status responses are
    identical. Created with IF NOT EXISTS from code, exactly as
    ``_ensure_jobs_table`` does on SQL Server — this is not a new design, it is
    the same table in the schema that owns operational state (AKS_OPS).

    Snowflake enforces no PRIMARY KEY, so JOB_ID uniqueness rests on the uuid4
    that generates it, and every write is keyed on it.
    """
    sfdb.execute(f"""
        CREATE TABLE IF NOT EXISTS {JOBS} (
            JOB_ID      VARCHAR(50) NOT NULL,
            JOB_TYPE    VARCHAR(30) NOT NULL DEFAULT 'TRF_IN',
            STATUS      VARCHAR(20) NOT NULL DEFAULT 'running',
            STAGE       VARCHAR(200),
            PCT         NUMBER(5,0)  DEFAULT 0,
            ROWS_DONE   NUMBER(18,0) DEFAULT 0,
            COMBOS      NUMBER(18,0) DEFAULT 0,
            TOTAL_ROWS  NUMBER(18,0) DEFAULT 0,
            ELAPSED_MS  NUMBER(18,0),
            ERROR_MSG   VARCHAR(4000),
            STARTED_AT  TIMESTAMP_NTZ DEFAULT CURRENT_TIMESTAMP()::TIMESTAMP_NTZ,
            UPDATED_AT  TIMESTAMP_NTZ DEFAULT CURRENT_TIMESTAMP()::TIMESTAMP_NTZ
        )
    """, conn=conn)


def job_insert(job_id: str, job_type: str, conn=None) -> None:
    ensure_jobs_table(conn)
    sfdb.execute(
        f"INSERT INTO {JOBS} (JOB_ID, JOB_TYPE, STATUS, STAGE, PCT, ROWS_DONE, COMBOS) "
        "SELECT @j, @t, 'running', 'starting', 0, 0, 0",
        {'j': job_id, 't': job_type}, conn=conn)


def job_update(job_id: str, conn=None, **fields) -> None:
    """UPDATE … SET the named columns. Silent-fails by design at the call sites
    that are progress-only, never for the terminal status write."""
    if not fields:
        return
    sets = ', '.join(f"{k.upper()} = @{k}" for k in fields)
    params = dict(fields)
    params['jid'] = job_id
    sfdb.execute(
        f"UPDATE {JOBS} SET {sets}, UPDATED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ "
        "WHERE JOB_ID = @jid", params, conn=conn)


def job_begin(job_type: str, stage: str) -> Optional[str]:
    """Open a job row for a run that returns its result INLINE.

    A scoped run answers the caller directly and never hands back a job_id, so
    until now it left no trace at all: the page's run monitor would show the last
    full run and quietly ignore the six scoped ones that came after it - the
    worst kind of monitor, one that is confidently out of date.

    Never raises. Bookkeeping must not be able to fail a compute that works, so a
    Snowflake hiccup here costs the history row and nothing else.
    """
    try:
        jid = str(uuid.uuid4())
        job_insert(jid, job_type)
        job_update(jid, STAGE=stage[:200])
        return jid
    except Exception as exc:
        logger.warning("[aks-jobs] could not open a job row for %s: %s", job_type, exc)
        return None


def job_finish(job_id: Optional[str], *, rows: int = 0, combos: int = 0,
               elapsed_ms: int = 0, error: Optional[str] = None) -> None:
    """Close a job_begin row. Never raises, for the same reason."""
    if not job_id:
        return
    try:
        if error:
            job_update(job_id, STATUS='error', STAGE='error',
                       ERROR_MSG=str(error)[:4000], ELAPSED_MS=elapsed_ms)
        else:
            job_update(job_id, STATUS='done', STAGE='done', PCT=100,
                       ROWS_DONE=rows, TOTAL_ROWS=rows, COMBOS=combos,
                       ELAPSED_MS=elapsed_ms)
    except Exception as exc:
        logger.warning("[aks-jobs] could not close job row %s: %s", job_id, exc)


def job_scope_label(prefix: str, **parts) -> str:
    """'scoped ST_CD=HA10 MAJ_CAT=FW_B_SHOES' - what the history row is FOR.

    Without it a scoped run is indistinguishable from a full one in the list, and
    'the plan ran at 10:43' would mean two very different things."""
    named = ' '.join(f"{k}={v}" for k, v in parts.items() if v not in (None, ''))
    return f"{prefix} {named}".strip() if named else prefix


def job_status(job_id: str) -> dict:
    ensure_jobs_table()
    row = sfdb.query_one(
        f"SELECT STATUS, STAGE, PCT, ROWS_DONE, COMBOS, TOTAL_ROWS, ELAPSED_MS, ERROR_MSG "
        f"FROM {JOBS} WHERE JOB_ID = @j", {'j': job_id})
    if not row:
        return {'ok': False, 'error': 'Job not found'}
    return {
        'ok': True,
        'status': row['STATUS'], 'stage': row['STAGE'], 'pct': as_int(row['PCT']),
        'rows_done': as_int(row['ROWS_DONE']), 'combos': as_int(row['COMBOS']),
        'rows': as_int(row['TOTAL_ROWS']), 'elapsed_ms': as_int(row['ELAPSED_MS']),
        'error': row['ERROR_MSG'],
    }


# ═══════════════════════════════════════════════════════════════════════════════
# INPUT LOADING — shared by the sync route path and the background worker
# ═══════════════════════════════════════════════════════════════════════════════
REQUIRED_MONTHLY = (
    'SLV_MTF_MONTH_CALENDAR', 'SLV_TRF_STORE_MASTER', 'SLV_DIM_PRODUCT',
    'SLV_MTF_BIN_CAPACITY',
    'SLV_MTF_DENSITY', 'SLV_MTF_SALE_QTY',
    'SLV_MTF_REVISED_DISP_QTY_WIDE', 'SLV_MTF_STORE_STOCK', 'SLV_MTF_STORE_COVER_DAYS',
)


def load_month_inputs(start_month: int, end_month: int, st_cd, maj_cat, conn,
                      *, with_op_date: bool = True) -> dict:
    """Every read of the monthly TRF engine, against AKS_SILVER.

    ``with_op_date`` exists only to let the two original call sites keep their
    own SELECT lists; both live paths pass True (the worker's does select
    OP_DATE). It is never used to drop the column silently — see the header.
    """
    for obj in REQUIRED_MONTHLY:
        require_object(obj)

    rng: dict[str, Any] = {'s': start_month, 'e': end_month}

    months = normalise_months(sfdb.query(f"""
        SELECT MONTH_ID, CAL_YEAR, CAL_MONTH, MONTH_NM, MONTH_SEQ, MN_ST_DT, MN_END_DT
        FROM {SLV}.SLV_MTF_MONTH_CALENDAR
        WHERE MONTH_ID BETWEEN @s AND @e
        ORDER BY MONTH_ID
    """, rng, conn=conn))

    # Combos = THE TWO MASTERS, and nothing else decides who is in the plan:
    # SLV_TRF_STORE_MASTER (a view over SLV_DIM_STORE, the Store Master page) x
    # SLV_DIM_PRODUCT (the Product Master page). Bin capacity used to sit on the
    # CROSS JOIN and was therefore the de-facto category master; it owns two
    # numbers the product master does not carry (BIN_CAP, BIN_CAP_DC_TEAM) and
    # nothing else, so it is a LEFT JOIN. See PRODUCT MASTER IS THE UNIVERSE.
    #
    # The derived-SSN sub-select (MAX(SSN) GROUP BY MAJ_CAT_NM) is gone with it.
    # It existed to collapse a category with two hierarchy rows into one combo;
    # SLV_DIM_PRODUCT is one row per MAJ_CAT by construction (merge-by-MAJ_CAT
    # upload, strictKey; measured 474/474 distinct), so driving off it directly
    # cannot fan a store x category pair out and SSN comes straight off the row.
    # SLV_TRF_PRODUCT_HIERARCHY is itself only a view over SLV_DIM_PRODUCT.
    #
    # A category with no bin-capacity row reaches the algorithms with BIN_CAP
    # NULL, which they already read as the `bin_cap_default` parameter (1.0) --
    # deliberately NOT an IFNULL here, or the parameter would stop working.
    cp: dict[str, Any] = {}
    store_f = cat_f = ''
    if st_cd:
        store_f = 'AND s.ST_CD = @st'; cp['st'] = st_cd
    if maj_cat:
        cat_f = 'AND p.MAJ_CAT = @mc'; cp['mc'] = maj_cat
    op_date_sel = 's.OP_DATE,' if with_op_date else ''
    combos = rows_to_dicts(sfdb.query(f"""
        SELECT s.ST_CD, s.ST_NM, s.RDC_CD, s.RDC_NM, s.AREA, {op_date_sel} s.STATUS,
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

    # Sale (wide CM_0..CM_11 view) and revised display (wide view).
    sw: dict[str, Any] = {}
    parts = []
    if st_cd:
        parts.append('ST_CD = @st'); sw['st'] = st_cd
    if maj_cat:
        parts.append('MAJ_CAT = @mc'); sw['mc'] = maj_cat
    w = ('WHERE ' + ' AND '.join(parts)) if parts else ''
    cm_sel = ', '.join(CM_COLS)

    sale_records = rows_to_dicts(sfdb.query(
        f"SELECT ST_CD, MAJ_CAT, SSN, {cm_sel} FROM {SLV}.SLV_MTF_SALE_QTY {w}",
        sw or None, conn=conn))
    disp_records = rows_to_dicts(sfdb.query(
        f"SELECT ST_CD, MAJ_CAT, SSN, {cm_sel} FROM {SLV}.SLV_MTF_REVISED_DISP_QTY_WIDE {w}",
        sw or None, conn=conn))
    for r in sale_records:
        r['SSN'] = ssn_out(r.get('SSN'))
    for r in disp_records:
        r['SSN'] = ssn_out(r.get('SSN'))
    sale_map, disp_map = build_month_maps(sale_records, disp_records, n_slots=WINDOW_SLOTS)
    # Slot 0 of every wide view — the algorithm counts its months from here.
    window_start = load_window_start(sfdb, SLV, conn)

    # Opening stock — latest snapshot.
    stk_extra = ''.join(f' AND {c} = @{k}' for c, k in (('ST_CD', 'st'), ('MAJ_CAT', 'mc'))
                        if k in sw)
    stk_map: dict = {}
    for row in sfdb.query(f"""
        SELECT ST_CD, MAJ_CAT, STK_QTY FROM {SLV}.SLV_MTF_STORE_STOCK
        WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM {SLV}.SLV_MTF_STORE_STOCK)
        {stk_extra}
    """, sw or None, conn=conn):
        stk_map.setdefault(row['ST_CD'], {})[row['MAJ_CAT']] = as_float(row.get('STK_QTY'))

    # Cover days per store. The default of 30 for a missing slot is part of the
    # algorithm's contract, not a convenience — it is what the MSSQL loader does.
    cov_w = 'WHERE ST_CD = @st' if st_cd else ''
    cover_map: dict = {}
    for row in sfdb.query(
        f"SELECT ST_CD, {cm_sel} FROM {SLV}.SLV_MTF_STORE_COVER_DAYS {cov_w}",
        {'st': st_cd} if st_cd else None, conn=conn
    ):
        cover_map[row['ST_CD']] = [
            30.0 if row.get(f'CM_{n}') is None else as_float(row.get(f'CM_{n}'), 30)
            for n in CM_NUMS
        ]

    # The seasonal-cap visibility counter described in the header. A revised
    # display row is "capped" when at least one slot is strictly below the raw
    # sale-derived value it was built from; with SLV_DIM_PRODUCT empty, this is 0
    # for every row and the caller can see that immediately.
    disp_capped = 0
    for r in disp_records:
        vals = [as_float(r.get(f'CM_{n}')) for n in CM_NUMS]
        for i in range(len(vals) - 1):
            if vals[i] > 0 and vals[i] < sum(vals[i + 1:]) - 1e-9:
                disp_capped += 1
                break

    return {
        'months': months, 'combos': combos,
        'sale_map': sale_map, 'disp_map': disp_map,
        'stk_map': stk_map, 'cover_map': cover_map,
        'sale_records': sale_records, 'disp_records': disp_records,
        'dispRowsRead': len(disp_records), 'dispRowsCapped': disp_capped,
        'window_start': window_start,
    }


def clear_month_scope(conn, start_month: int, end_month: int, st_cd, maj_cat) -> tuple[str, dict]:
    """The original's TRUNCATE-or-DELETE decision, unchanged.

    Returns the WHERE clause + binds describing the scope, so the post-write
    uniqueness assertion can be scoped identically.
    """
    dp: dict[str, Any] = {'s': start_month, 'e': end_month}
    del_parts = ['MONTH_ID BETWEEN @s AND @e']
    if st_cd:
        del_parts.append('ST_CD = @st'); dp['st'] = st_cd
    if maj_cat:
        del_parts.append('MAJ_CAT = @mc'); dp['mc'] = maj_cat
    where = scope_clause(del_parts)

    full_run = not st_cd and not maj_cat
    outside = 1
    if full_run:
        outside = int(sfdb.scalar(
            f"SELECT COUNT(*) FROM {GLD}.MTF_IN_PLAN WHERE MONTH_ID NOT BETWEEN @s AND @e",
            {'s': start_month, 'e': end_month}, conn=conn) or 0)
    if full_run and outside == 0:
        gold_truncate(conn, 'MTF_IN_PLAN')
        logger.info("[aks-mtf-trfin] TRUNCATE MTF_IN_PLAN (full-table replace)")
    else:
        gold_delete(conn, 'MTF_IN_PLAN', where, dp)
    return where, dp


def compute_and_write_months(conn, inp: dict, created_by, cols, chunk: int,
                             on_progress=None, pct_from: int = 22, pct_to: int = 100) -> int:
    """Chunk the combos, run the shared algorithm, stage-load each chunk.

    Chunking is copied from the original for the same reason it exists there:
    a full run is ~2.4M wide rows and materialising them all at once has
    OOM-killed services in this project before.
    """
    combos = inp['combos']
    total = 0
    # Read ONCE for the whole run: every chunk must compute on the same
    # parameters, or a save landing mid-run would split one plan across two
    # algorithms and nothing downstream would show it happened.
    params = load_algo_params(conn)
    for i in range(0, len(combos), chunk):
        part = combos[i:i + chunk]
        rows = compute_transfer_in_month(
            months=inp['months'], combos=part,
            sale_map=inp['sale_map'], disp_map=inp['disp_map'],
            stk_map=inp['stk_map'], cover_map=inp['cover_map'],
            created_by=created_by,
            params=params,
            window_start=inp.get('window_start'),
        )
        total += gold_write(conn, 'MTF_IN_PLAN', cols, rows)
        if on_progress:
            pct = round(pct_from + (pct_to - pct_from) * (i + len(part)) / len(combos))
            on_progress(pct, total)
    return total


# ═══════════════════════════════════════════════════════════════════════════════
# ROUTES
# ═══════════════════════════════════════════════════════════════════════════════
def run_transfer_in_month_sync(req: MtfInRequest, *, track: bool = True) -> dict:
    """The filtered (synchronous) path of routes/transfer_in_month.py.

    `track` writes the run into AKS_COMPUTE_JOBS so the page's monitor can show
    it. Callers that already own a job row pass track=False rather than nesting a
    second row for the same work.
    """
    t0 = time.time()
    jid = job_begin('TRF_IN', job_scope_label(
        'scoped', ST_CD=req.stCd, MAJ_CAT=req.majCat,
        MONTHS=f"{req.startMonthId}-{req.endMonthId}")) if track else None
    try:
        with sfdb.session(warehouse=sfdb.COMPUTE_WH) as conn:
            inp = load_month_inputs(req.startMonthId, req.endMonthId, req.stCd, req.majCat, conn)
            if not inp['months']:
                job_finish(jid, error='No months found in range')
                return {'ok': False, 'error': 'No months found in range'}
            if not inp['combos']:
                job_finish(jid, error='No store × category combos found')
                return {'ok': False, 'error': 'No store × category combos found'}

            where, dp = clear_month_scope(conn, req.startMonthId, req.endMonthId,
                                          req.stCd, req.majCat)

            rows = compute_transfer_in_month(
                months=inp['months'], combos=inp['combos'],
                sale_map=inp['sale_map'], disp_map=inp['disp_map'],
                stk_map=inp['stk_map'], cover_map=inp['cover_map'],
                created_by=req.createdBy,
                params=load_algo_params(conn),
                window_start=inp.get('window_start'),
            )
            inserted = gold_write(conn, 'MTF_IN_PLAN', MTF_COLS, rows)
            assert_no_duplicates(conn, 'MTF_IN_PLAN',
                                 ['ST_CD', 'MAJ_CAT', 'MONTH_ID'], where, dp)
    except Exception as exc:
        job_finish(jid, error=str(exc), elapsed_ms=int((time.time() - t0) * 1000))
        raise

    elapsed_ms = int((time.time() - t0) * 1000)
    job_finish(jid, rows=inserted, combos=len(inp['combos']), elapsed_ms=elapsed_ms)
    return {'ok': True, 'rows': inserted, 'months': len(inp['months']),
            'combos': len(inp['combos']),
            'dispRowsRead': inp['dispRowsRead'], 'dispRowsCapped': inp['dispRowsCapped'],
            'elapsed_ms': elapsed_ms}


@router.get('/transfer-in-month/algo-defaults')
def transfer_in_month_algo_defaults():
    """The shipped defaults of both monthly algorithms.

    Served from the algorithm modules themselves so the Algo Config page can show
    "default: 60" without anybody keeping a second copy of the number. A default
    that changes in code is then already right on the screen, which a hardcoded
    list in the page or in planning-service would not be.
    """
    from ..algorithms.purchase_plan_month import PP_DEFAULTS
    from ..algorithms.transfer_in_month import TRF_DEFAULTS
    from .. import season_groups
    # Season lists come from AKS_SILVER.SLV_SEASON_GROUP, as load_algo_params fills them.
    ssn = sorted(season_groups.seasonal())
    return {'trf': {**TRF_DEFAULTS},
            'pp': {**PP_DEFAULTS, 'grt_winter_ssns': ssn}}


@router.post('/transfer-in-month')
def execute_transfer_in_month(req: MtfInRequest):
    is_full_run = not req.stCd and not req.majCat

    if not is_full_run:
        try:
            return run_transfer_in_month_sync(req)
        except MissingSourceError as exc:
            logger.error("[aks-mtf-trfin] MISSING SOURCE: %s", exc)
            return {'ok': False, 'error': str(exc), 'missingSource': True}
        except Exception as exc:
            logger.error("[aks-mtf-trfin] ERROR: %s", exc, exc_info=True)
            raise

    # Full run — spawn an isolated subprocess so uvicorn's loop is never blocked.
    job_id = str(uuid.uuid4())
    job_insert(job_id, 'TRF_IN')

    script = os.path.normpath(os.path.join(
        os.path.dirname(__file__), '..', 'worker', 'aks_run_trf_in.py'))
    req_json = json.dumps({
        'startMonthId': req.startMonthId, 'endMonthId': req.endMonthId,
        'stCd': req.stCd, 'majCat': req.majCat, 'createdBy': req.createdBy,
    })
    log_dir = os.path.join(os.path.dirname(__file__), '..', '..', 'logs')
    os.makedirs(log_dir, exist_ok=True)
    log_path = os.path.join(log_dir, f'aks_trf_in_{job_id}.log')
    log_fh = open(log_path, 'w')
    subprocess.Popen([sys.executable, script, job_id, req_json],
                     stdout=log_fh, stderr=log_fh)
    logger.info("[aks-mtf-trfin] Full run started: job_id=%s, log=%s", job_id, log_path)
    return {'ok': True, 'async': True, 'job_id': job_id}


@router.get('/transfer-in-month/status/{job_id}')
def get_job_status(job_id: str):
    return job_status(job_id)


class TrfJobControlRequest(BaseModel):
    action: str


@router.post('/transfer-in-month/control/{job_id}')
def control_transfer_in_month_job(job_id: str, req: TrfJobControlRequest):
    """Pause / resume / cancel a FULL (background) TRF IN run.

    Cancel works only while inputs are loading (nothing written yet). Once the
    month range is cleared the run is 'locked': pause between chunks still
    works, cancel is refused - see utils/job_control.py."""
    from ..utils.job_control import control_job
    return control_job(job_id, req.action, job_status, job_update, logger)
