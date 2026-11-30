"""aks_run_trf_in.py — AKASH SIR MODULE (P4) : background worker for the MONTHLY
Transfer In Plan on Snowflake.

Snowflake sibling of ``worker/run_trf_in.py``. The MSSQL worker is untouched.
Spawned as a subprocess by ``POST /aks/compute/transfer-in-month`` for a FULL
run, so uvicorn's event loop is never blocked by a multi-million-row job.

    python -m app.worker.aks_run_trf_in <job_id> <req_json>
    python  app/worker/aks_run_trf_in.py  <job_id> <req_json>

Progress lands in ``V2RETAIL.AKS_OPS.AKS_COMPUTE_JOBS`` (JOB_TYPE='TRF_IN'), the
Snowflake stand-in for ``dbo.MTF_COMPUTE_JOBS``, and
``GET /aks/compute/transfer-in-month/status/{job_id}`` reads it.

────────────────────────────────────────────────────────────────────────────────
WHAT REPLACED bcp, AND WHY THE FALLBACK IS GONE
────────────────────────────────────────────────────────────────────────────────
The MSSQL worker has two write paths: ``bcp`` (minimally-logged, ~15-17k rows/s)
with a ``fast_executemany`` fallback (~5-6k rows/s) for servers without the
SQL Client tools. Snowflake's equivalent of bcp IS the only sanctioned path —
stage a gzipped CSV and ``COPY INTO`` (``sfdb.write_rows``) — and there is no
slower-but-always-available second option worth having: row-by-row INSERT
through the connector is 100-300 ms per statement, which for a 2.4M-row plan is
not a fallback, it is a hang.

So the whole ``_ensure_bcp_meta`` / ``_fmt_val`` / format-file apparatus is gone,
along with the physical-column-order discovery it needed. ``sfdb.write_rows``
always emits an explicit column list, which is the same protection that
apparatus was buying (positional drift), obtained more cheaply.

One consequence to know about: ``_fmt_val`` coerced a NULL numeric to ``'0'``
before handing it to bcp. The staged-CSV path writes an empty field, which
``FF_AKS_CSV`` (NULL_IF ('', …)) turns into a real NULL. For the plan columns
this is moot — the algorithm emits a number for every numeric column, never None
— but it is the reason a column the algorithm ever left unset would read NULL
here and 0 on SQL Server. ``COVER_DAY`` is exactly such a column; see below.

────────────────────────────────────────────────────────────────────────────────
COVER_DAY IS ABSENT FROM THIS WORKER'S COLUMN LIST, ON PURPOSE
────────────────────────────────────────────────────────────────────────────────
``worker/run_trf_in.py`` writes 35 columns and ``routes/transfer_in_month.py``
writes 36 — the worker's list omits ``COVER_DAY``. On SQL Server that means a
filtered run populates COVER_DAY and a full run leaves it NULL. It looks like an
oversight, but it is live, observable behaviour, and this port's job is parity,
not repair. ``MTF_COLS_WORKER`` below reproduces the 35 exactly. Fix it once, on
both engines, deliberately — not here, as a side effect of a migration.

────────────────────────────────────────────────────────────────────────────────
NO INDEX DROP/REBUILD
────────────────────────────────────────────────────────────────────────────────
The MSSQL worker drops ``IX_MTF_IN_PLAN_FILTER`` before the load and rebuilds it
after. Snowflake has no secondary indexes; micro-partition pruning replaces them.
There is nothing to drop, so those two stages simply do not exist here — rather
than existing and quietly doing nothing, which would make the stage text lie.
"""
from __future__ import annotations

import json
import os
import sys
import time

# Make the ml-engine root importable when this file is run as a script.
sys.path.insert(0, os.path.normpath(os.path.join(os.path.dirname(__file__), '..', '..')))

from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.normpath(os.path.join(os.path.dirname(__file__), '..', '..', '.env')))

from app import sfdb                                             # noqa: E402
from app.routes.aks_transfer_in import (                          # noqa: E402
    MissingSourceError,
    assert_no_duplicates,
)
from app.routes.aks_transfer_in_month import (                    # noqa: E402
    clear_month_scope,
    compute_and_write_months,
    ensure_jobs_table,
    job_update,
    load_month_inputs,
)
from app.utils.job_control import JobCancelled, JobControl       # noqa: E402

# The worker's own 35-column list. See the header — the missing COVER_DAY is
# reproduced from worker/run_trf_in.py, not overlooked here.
MTF_COLS_WORKER = [
    'ST_CD', 'ST_NM', 'RDC_CD', 'MAJ_CAT', 'SSN',
    'MONTH_ID', 'MN_ST_DT', 'MN_END_DT', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_NM',
    'BGT_DISP_CL_Q', 'BGT_DISP_OPT',
    'COVER_DAYS_CM1', 'COVER_DAYS_CM2', 'COVER_SALE_QTY',
    'BGT_ST_CL_MBQ', 'BGT_DISP_OPT_MBQ',
    'OP_STK', 'NT_ACT_Q', 'NET_BGT_CF',
    'CM_SALE_Q', 'CM1_SALE_Q', 'CM2_SALE_Q',
    'TRF_IN_STK_Q', 'TRF_IN_OPT_CNT', 'TRF_IN_OPT_MBQ', 'DC_MBQ',
    'BGT_CL_STK', 'BGT_NT_ACT_Q', 'NET_ST_CL_STK_Q',
    'ST_CL_EXCESS_Q', 'ST_CL_SHORT_Q',
    'SUMMER_GRT_Q',                       # db-scripts/450
    'CREATED_AT', 'CREATED_BY',
]

# Copied from the MSSQL worker: ~48k rows per load (4000 combos x 12 months).
# There it amortised bcp's per-call spawn cost; here it amortises the PUT/COPY
# round trip, which has a comparable fixed cost per call.
CHUNK = 4000


def upd(job_id, **kw):
    """Progress write. Never allowed to kill the run — a job whose progress bar
    stalls is a nuisance; a job that dies because it could not write its own
    progress row is a lost multi-million-row compute."""
    try:
        job_update(job_id, **kw)
    except Exception as exc:
        print(f"[aks_run_trf_in] WARN: job update failed ({exc})", file=sys.stderr)


def main(job_id: str, req: dict) -> None:
    t0 = time.time()
    start_month = req['startMonthId']
    end_month = req['endMonthId']
    st_cd = req.get('stCd')
    maj_cat = req.get('majCat')
    created_by = req.get('createdBy') or 'system'

    try:
        ensure_jobs_table()
    except Exception as exc:
        # Nothing can be recorded, so say so on stderr and stop — the log file
        # the route opened is the only channel left.
        print(f"[aks_run_trf_in] SNOWFLAKE CONNECT ERROR: {exc}", file=sys.stderr)
        return

    # Pause / cancel (utils/job_control.py). Cancel only before the clear; after
    # it the run is 'locked' - pause between chunks, no cancel.
    control = JobControl(job_id, lambda **kw: upd(job_id, **kw))
    try:
        with sfdb.session(warehouse=sfdb.COMPUTE_WH) as conn:
            upd(job_id, STAGE='loading months', PCT=2)
            inp = load_month_inputs(start_month, end_month, st_cd, maj_cat, conn,
                                    with_op_date=True)
            if not inp['months']:
                upd(job_id, STATUS='error', ERROR_MSG='No months found in range')
                return
            if not inp['combos']:
                upd(job_id, STATUS='error',
                    ERROR_MSG='No store × category combos found')
                return

            upd(job_id, COMBOS=len(inp['combos']),
                STAGE='loaded sale/disp, stock & cover days', PCT=18)
            print(f"[aks_run_trf_in] months={len(inp['months'])} "
                  f"combos={len(inp['combos'])} "
                  f"dispRowsRead={inp['dispRowsRead']} "
                  f"dispRowsCapped={inp['dispRowsCapped']}")
            if inp['dispRowsRead'] and not inp['dispRowsCapped']:
                # Visible, not fatal: an entirely uncapped revised-display input
                # is what an empty SLV_DIM_PRODUCT produces upstream, and it
                # yields a plan that looks completely normal.
                print("[aks_run_trf_in] WARNING: not one revised-display row shows a "
                      "seasonal cap. If any category here is seasonal (OC/W/PW), the "
                      "MAJ_CAT->SSN lookup that drives the cap is resolving to NULL "
                      "and the cap is OFF.", file=sys.stderr)

            control.checkpoint('inputs loaded')
            # From here the live table is being replaced: no cancel, pause only.
            control.phase('locked')
            control.checkpoint('before clearing', can_cancel=False)
            upd(job_id, STAGE='clearing existing rows', PCT=20)
            t_del = time.time()
            where, dp = clear_month_scope(conn, start_month, end_month, st_cd, maj_cat)
            print(f"[aks_run_trf_in] clear stage: {time.time() - t_del:.1f}s")

            upd(job_id, STAGE='computing & inserting', PCT=22)
            t_ins = time.time()

            def on_progress(pct, done):
                upd(job_id, ROWS_DONE=done, PCT=pct)
                # between chunks: a safe place to PAUSE (never to cancel)
                control.checkpoint(f'computing & inserting ({done} rows)', can_cancel=False)

            total = compute_and_write_months(
                conn, inp, created_by, MTF_COLS_WORKER, CHUNK,
                on_progress=on_progress, pct_from=22, pct_to=100)
            print(f"[aks_run_trf_in] compute+insert stage: "
                  f"{time.time() - t_ins:.1f}s ({total} rows)")

            upd(job_id, STAGE='asserting uniqueness', PCT=100)
            assert_no_duplicates(conn, 'MTF_IN_PLAN',
                                 ['ST_CD', 'MAJ_CAT', 'MONTH_ID'], where, dp)

        elapsed = int((time.time() - t0) * 1000)
        upd(job_id, STATUS='done', STAGE='done', TOTAL_ROWS=total, ROWS_DONE=total,
            PCT=100, ELAPSED_MS=elapsed)
        print(f"[aks_run_trf_in] DONE — {total} rows in {elapsed}ms")

    except JobCancelled as exc:
        upd(job_id, STATUS='cancelled', STAGE=f"cancelled by user at: {exc}"[:200])
        print(f"[aks_run_trf_in] CANCELLED at: {exc}")
    except MissingSourceError as exc:
        upd(job_id, STATUS='error', STAGE='error', ERROR_MSG=str(exc)[:4000])
        print(f"[aks_run_trf_in] MISSING SOURCE: {exc}", file=sys.stderr)
    except Exception as exc:
        upd(job_id, STATUS='error', STAGE='error', ERROR_MSG=str(exc)[:4000])
        print(f"[aks_run_trf_in] ERROR: {exc}", file=sys.stderr)
    finally:
        control.close()


if __name__ == '__main__':
    main(sys.argv[1], json.loads(sys.argv[2]))
