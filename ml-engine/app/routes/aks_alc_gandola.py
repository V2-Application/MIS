"""
/aks/alc-gandola — Allocation Gandola engine over HTTP (Snowflake).

    POST /aks/alc-gandola/run          start a run in the background -> {job_id}
         body: {rdc: "ALL" | "DH24" | ..., run_date: "YYYY-MM-DD",
                strategy_id, strategy_version, snapshot_id?: reuse a READY snapshot,
                user}
    GET  /aks/alc-gandola/jobs/{id}    phase, snapshot_id, run_id, result or error

A run = build_snapshot (unless a snapshot is given) + run_strategy. Everything is
read from source tables and written only to AKS_OPS / AKS_GOLD ALC_* tables — MSA,
stock and the masters are never changed. One run at a time per ml-engine process;
the run row in AKS_OPS.ALC_RUN is the durable record (a restart loses the job
handle, not the run).
"""
import datetime as _dt
import threading
import time
import traceback
import uuid

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..worker import alc_gandola_sf as E

router = APIRouter()

_JOBS: dict = {}
_LOCK = threading.Lock()
_BUSY = {"job": None}


class RunRequest(BaseModel):
    rdc: str = "ALL"
    run_date: str | None = None
    strategy_id: str = "DH24_DEFAULT"
    strategy_version: int = 1
    snapshot_id: int | None = None
    user: str = "app"


def _work(job_id: str, req: RunRequest):
    job = _JOBS[job_id]
    try:
        snap_id = req.snapshot_id
        if not snap_id:
            job["phase"] = "snapshot"
            snap = E.build_snapshot(req.rdc, req.run_date, req.user)
            snap_id = snap["snapshot_id"]
            job["snapshot"] = snap
        job["snapshot_id"] = snap_id
        job["phase"] = "running"
        res = E.run_strategy(snap_id, req.strategy_id, req.strategy_version, req.user)
        job.update(phase="done", ended=True, ok=True, run_id=res["run_id"], result=res)
    except Exception as e:  # the run row carries the error too
        job.update(phase="failed", ended=True, ok=False, error=str(e)[:4000],
                   trace=traceback.format_exc()[-4000:])
    finally:
        job["elapsed_ms"] = int((time.time() - job["started"]) * 1000)
        with _LOCK:
            _BUSY["job"] = None


@router.post("/run")
def start_run(req: RunRequest):
    try:
        if req.run_date:
            _dt.date.fromisoformat(req.run_date)
    except ValueError:
        raise HTTPException(400, "run_date must be YYYY-MM-DD")
    with _LOCK:
        if _BUSY["job"]:
            busy = _JOBS.get(_BUSY["job"], {})
            raise HTTPException(409, f"A run is already in progress (job {_BUSY['job']}, phase {busy.get('phase')}).")
        job_id = f"alc-{uuid.uuid4().hex[:12]}"
        _BUSY["job"] = job_id
        _JOBS[job_id] = {"job_id": job_id, "phase": "queued", "ended": False, "ok": None,
                         "started": time.time(), "request": req.model_dump()}
    threading.Thread(target=_work, args=(job_id, req), daemon=True).start()
    return {"job_id": job_id}


@router.get("/jobs/{job_id}")
def job_status(job_id: str):
    job = _JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "Unknown job (the engine may have restarted — check the run list).")
    out = {k: v for k, v in job.items() if k != "trace"}
    out["elapsed_ms"] = job.get("elapsed_ms") or int((time.time() - job["started"]) * 1000)
    return out
