"""aks_run_dyn_grid.py — AKASH SIR MODULE (P4) : background worker for the
MONTHLY Transfer In & Purchase Plan at an ARBITRARY grain.

Spawned by ``POST /aks/compute/dyn-grid-month`` when ``runInBackground=true``:

    python app/worker/aks_run_dyn_grid.py <job_id> <req_json>

Progress lands in ``V2RETAIL.AKS_OPS.AKS_COMPUTE_JOBS`` under
``JOB_TYPE='DYN_GRID'`` — the one shared job table every aks_* compute writes
to, so the run monitor on the page and the header bell need no change to see it.

THE COMPUTE IS NOT DUPLICATED HERE. ``run_dyn_grid`` in
``routes/aks_dyn_grid_month.py`` is called with a connection this process owns —
the same split as every other aks_* worker, and the reason a foreground run and
a background run cannot drift into computing different numbers.

WHY A SUBPROCESS AND NOT A THREAD. A dimension like COLOR can be tens of
millions of rows; the store-batched compute keeps peak memory bounded but the
run is long, and a thread would hold uvicorn's process for the duration. The
monthly Transfer In and sub-level engines made the same choice, and it also
means an OOM kills the run and not the API.
"""
from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.normpath(os.path.join(os.path.dirname(__file__), '..', '..')))

from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.normpath(os.path.join(os.path.dirname(__file__), '..', '..', '.env')))

from app import sfdb                                                        # noqa: E402
from app.routes.aks_transfer_in import MissingSourceError                    # noqa: E402
from app.routes.aks_dyn_grid_month import DynGridRequest, run_dyn_grid       # noqa: E402
from app.routes.aks_transfer_in_month import ensure_jobs_table, job_update   # noqa: E402


def upd(job_id, **kw):
    """Progress write that can never take the run down with it."""
    try:
        job_update(job_id, **kw)
    except Exception as exc:
        print(f"[aks_run_dyn_grid] WARN: job update failed ({exc})", file=sys.stderr)


def main(job_id: str, req_dict: dict) -> None:
    try:
        ensure_jobs_table()
    except Exception as exc:
        print(f"[aks_run_dyn_grid] SNOWFLAKE CONNECT ERROR: {exc}", file=sys.stderr)
        return

    try:
        req = DynGridRequest(**req_dict)
        with sfdb.session(warehouse=sfdb.COMPUTE_WH) as conn:
            result = run_dyn_grid(
                req, conn,
                on_progress=lambda pct, stage: upd(job_id, PCT=pct, STAGE=stage[:200]),
            )

        if result.get('ok'):
            trf, pp = result.get('trfRows', 0), result.get('ppRows', 0)
            upd(job_id, STATUS='done',
                STAGE=f"done — {result.get('dimCol')} trf={trf} pp={pp}"[:200],
                PCT=100, ROWS_DONE=trf + pp, TOTAL_ROWS=trf + pp,
                COMBOS=result.get('combos', 0), ELAPSED_MS=result.get('elapsed_ms'))
            print(f"[aks_run_dyn_grid] DONE — dim={result.get('dimCol')} "
                  f"trf={trf} pp={pp} values={result.get('dimValuesUsed')} "
                  f"in {result.get('elapsed_ms')}ms")
        else:
            # A refusal (too large, no measurable mix) is an ERROR row carrying
            # the engine's own sentence, not a generic failure: the page shows
            # ERROR_MSG verbatim, and "would write about 41,000,000 rows" is the
            # only message that tells the user what to change.
            upd(job_id, STATUS='error', STAGE='error',
                ERROR_MSG=str(result.get('error'))[:4000])
            print(f"[aks_run_dyn_grid] ERROR: {result.get('error')}", file=sys.stderr)

    except MissingSourceError as exc:
        upd(job_id, STATUS='error', STAGE='error', ERROR_MSG=str(exc)[:4000])
        print(f"[aks_run_dyn_grid] MISSING SOURCE: {exc}", file=sys.stderr)
    except Exception as exc:
        upd(job_id, STATUS='error', STAGE='error', ERROR_MSG=str(exc)[:4000])
        print(f"[aks_run_dyn_grid] ERROR: {exc}", file=sys.stderr)


if __name__ == '__main__':
    main(sys.argv[1], json.loads(sys.argv[2]))
