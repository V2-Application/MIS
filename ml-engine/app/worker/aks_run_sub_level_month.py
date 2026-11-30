"""aks_run_sub_level_month.py — AKASH SIR MODULE (P4) : background worker for the
MONTHLY sub-level plan on Snowflake.

Snowflake sibling of ``worker/run_sub_level_month.py``. The MSSQL worker is
untouched. Spawned by ``POST /aks/compute/sub-level-month`` when
``runInBackground=true``.

    python app/worker/aks_run_sub_level_month.py <job_id> <req_json>

Progress lands in ``V2RETAIL.AKS_OPS.AKS_COMPUTE_JOBS`` under
``JOB_TYPE='SUB_LEVEL <levels>'`` — the same shared job table every aks_* compute
uses, for the same reason the MSSQL original reuses ``dbo.MTF_COMPUTE_JOBS``:
the header notification bell aggregates that one table, so a sub-level run shows
up in it with no bell-side change.

The compute itself is NOT duplicated here. ``run_sub_level_month_compute`` in
``routes/aks_sub_level_month_compute.py`` is called with a connection this
process owns — the same split the original uses, and the reason the synchronous
route and the background run can never drift into computing different numbers.
"""
from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.normpath(os.path.join(os.path.dirname(__file__), '..', '..')))

from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.normpath(os.path.join(os.path.dirname(__file__), '..', '..', '.env')))

from app import sfdb                                              # noqa: E402
from app.routes.aks_transfer_in import MissingSourceError          # noqa: E402
from app.routes.aks_sub_level_month_compute import (               # noqa: E402
    SubLevelMonthRequest,
    run_sub_level_month_compute,
)
from app.routes.aks_transfer_in_month import ensure_jobs_table, job_update  # noqa: E402
from app.routes.aks_sub_level_month_compute import done_stage  # noqa: E402
from app.utils.job_control import JobCancelled, JobControl  # noqa: E402


def upd(job_id, **kw):
    """Progress write that can never take the run down with it."""
    try:
        job_update(job_id, **kw)
    except Exception as exc:
        print(f"[aks_run_sub_level_month] WARN: job update failed ({exc})", file=sys.stderr)


def main(job_id: str, req_dict: dict) -> None:
    try:
        ensure_jobs_table()
    except Exception as exc:
        print(f"[aks_run_sub_level_month] SNOWFLAKE CONNECT ERROR: {exc}", file=sys.stderr)
        return

    # Pause / resume / cancel requests arrive through POST .../control/{job_id};
    # the compute only honours them at safe points (see utils/job_control.py).
    control = JobControl(job_id, lambda **kw: upd(job_id, **kw))
    try:
        req = SubLevelMonthRequest(**req_dict)
        with sfdb.session(warehouse=sfdb.COMPUTE_WH) as conn:
            result = run_sub_level_month_compute(
                req, conn,
                on_progress=lambda pct, stage: upd(job_id, PCT=pct, STAGE=stage[:200]),
                control=control,
            )

        if result.get('ok'):
            trf, pp = result.get('trfRows', 0), result.get('ppRows', 0)
            # trfMs / ppMs: the page shows TRF IN first, then PURCHASE, each with its own time
            upd(job_id, STATUS='done',
                STAGE=done_stage(result),
                PCT=100, ROWS_DONE=trf + pp, TOTAL_ROWS=trf + pp,
                ELAPSED_MS=result.get('elapsed_ms'))
            print(f"[aks_run_sub_level_month] DONE — trf={trf} pp={pp} "
                  f"in {result.get('elapsed_ms')}ms  perLevel={result.get('perLevel')}")
        else:
            upd(job_id, STATUS='error', STAGE='error',
                ERROR_MSG=str(result.get('error'))[:4000])
            print(f"[aks_run_sub_level_month] ERROR: {result.get('error')}", file=sys.stderr)

    except JobCancelled as exc:
        upd(job_id, STATUS='cancelled', STAGE=f"cancelled by user at: {exc}"[:200])
        print(f"[aks_run_sub_level_month] CANCELLED at: {exc}")
    except MissingSourceError as exc:
        upd(job_id, STATUS='error', STAGE='error', ERROR_MSG=str(exc)[:4000])
        print(f"[aks_run_sub_level_month] MISSING SOURCE: {exc}", file=sys.stderr)
    except Exception as exc:
        upd(job_id, STATUS='error', STAGE='error', ERROR_MSG=str(exc)[:4000])
        print(f"[aks_run_sub_level_month] ERROR: {exc}", file=sys.stderr)
    finally:
        control.close()


if __name__ == '__main__':
    main(sys.argv[1], json.loads(sys.argv[2]))
