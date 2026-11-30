"""
jobs.py — Execute and the job endpoints' logic (ARS contrib.py 208-270, 1783-2063).

The run itself is _run_job in _runjob_generated.py (generated from contrib.py). This
module is what the router calls: start a job, list / read / pause / resume / cancel /
delete it, and download its result. Return shapes are ARS's, so the ported pages need no
change.
"""
from __future__ import annotations

import io
import json
import logging
import os
import re
import uuid
import zipfile

import pandas as pd
from fastapi.responses import StreamingResponse

from ._runjob_generated import _start_job
from .constants import AVG_MODES, MAJCAT_SOURCES, SEGMENT_SCOPES, STOCK_RULES
from .jobstate import (JOB_AUTO_DELETE_DELAY, _job_lock, _job_queue, _jobs, now_ist, repo_factory)

logger = logging.getLogger(__name__)

MAX_ROWS_PER_FILE = 800_000
EXECUTE_DEFAULTS = {"presets": [], "majcats": [], "grouping_column": "MACRO_MVGR", "save_to_db": False,
                    "use_sequence": True, "target": "Both", "stock_rule": "stotal", "segments": "all",
                    "majcat_source": "planning", "avg_mode": "sold"}

_jobs_loaded = False


def _lazy_load_jobs() -> None:
    """contrib.py _load_persisted_jobs: finished jobs survive a restart (without previews)."""
    global _jobs_loaded
    if _jobs_loaded:
        return
    _jobs_loaded = True
    try:
        for j in repo_factory().load_jobs():
            with _job_lock:
                _jobs.setdefault(j["id"], j)
    except Exception as e:
        logger.warning(f"[ars-cont] could not load persisted jobs: {e}")


def resolve_stock_rule(rule) -> dict:
    """The stock rule a job runs with, fixed when it starts (a later S.TOTAL change on the Open
    Stock pages does not reach a running job). Raises ValueError when it cannot run."""
    if rule == "ars":
        return {"rule": "ars"}
    if rule not in STOCK_RULES:
        raise ValueError(f"Unknown stock rule {rule!r}")
    s = repo_factory().stock_rule_now()
    if not s.get("store_locs"):
        raise ValueError("No S.TOTAL locations saved on Open Stock > Store Stock (Monthly) — pick them there "
                         "(S.TOTAL button), or run with the ARS stock rule.")
    return s


def start_job(payload: dict, user: str = "") -> str:
    """contrib.py execute_pipeline."""
    payload = {**EXECUTE_DEFAULTS, **{k: v for k, v in (payload or {}).items() if k in EXECUTE_DEFAULTS}}
    payload["stock"] = resolve_stock_rule(payload.get("stock_rule"))
    if payload["segments"] not in SEGMENT_SCOPES:
        raise ValueError(f"Unknown segments {payload['segments']!r} — use one of {', '.join(SEGMENT_SCOPES)}")
    if payload["majcat_source"] not in MAJCAT_SOURCES:
        raise ValueError(f"Unknown MAJ_CAT source {payload['majcat_source']!r} — use one of {', '.join(MAJCAT_SOURCES)}")
    if payload["avg_mode"] not in AVG_MODES:
        raise ValueError(f"Unknown average mode {payload['avg_mode']!r} — use one of {', '.join(AVG_MODES)}")
    job_id = str(uuid.uuid4())[:8]
    presets = payload["presets"] or []
    presets_label = ", ".join(presets[:3]) if presets else "all"
    if len(presets) > 3:
        presets_label += f" +{len(presets) - 3}"
    job = {
        "id": job_id,
        "status": "pending",
        "payload": payload,
        "label": f"{payload['grouping_column']} | {presets_label}",
        "created_at": now_ist().isoformat(),
        "created_by": user,
        "started_at": None,
        "finished_at": None,
        "progress": "queued",
        "log": [],
        "duration": None,
        "store_rows": 0, "company_rows": 0,
        "store_columns": [], "company_columns": [],
        "store_preview": [], "company_preview": [],
        "error": None,
    }
    with _job_lock:
        _jobs[job_id] = job
        _job_queue.append(job_id)
    _start_job(job_id)
    logger.info(f"[Job {job_id}] Created — grouping={payload['grouping_column']}, presets={presets_label}, "
                f"save_to_db={payload['save_to_db']}, target={payload['target']}, by={user}")
    return job_id


def list_jobs() -> list[dict]:
    _lazy_load_jobs()
    with _job_lock:
        jobs = list(reversed(_jobs.values()))
    return [{"id": j["id"], "status": j["status"], "label": j.get("label", ""),
             "progress": j.get("progress"), "created_at": j.get("created_at"),
             "started_at": j.get("started_at"), "finished_at": j.get("finished_at"),
             "duration": j.get("duration"), "error": j.get("error"),
             "store_rows": j.get("store_rows", 0), "company_rows": j.get("company_rows", 0)} for j in jobs]


def get_job(job_id: str) -> dict:
    """KeyError when unknown (the router turns it into 404)."""
    _lazy_load_jobs()
    with _job_lock:
        job = _jobs.get(job_id)
    if not job:
        raise KeyError(job_id)
    return job


def cancel_job(job_id: str) -> None:
    with _job_lock:
        job = _jobs.get(job_id)
        if not job:
            raise KeyError(job_id)
        if job["status"] in ("pending", "running", "paused"):
            job["status"] = "cancelled"
            job["finished_at"] = now_ist().isoformat()
            logger.info(f"[Job {job_id}] Cancelled")


def pause_job(job_id: str) -> None:
    with _job_lock:
        job = _jobs.get(job_id)
        if not job:
            raise KeyError(job_id)
        if job["status"] == "running":
            job["status"] = "paused"


def resume_job(job_id: str) -> None:
    with _job_lock:
        job = _jobs.get(job_id)
        if not job:
            raise KeyError(job_id)
        if job["status"] == "paused":
            job["status"] = "running"


def delete_job(job_id: str) -> None:
    with _job_lock:
        job = _jobs.pop(job_id, None)
        if job_id in _job_queue:
            _job_queue.remove(job_id)
    if job:
        for key in ("store_file", "company_file"):
            path = job.get(key)
            if path and os.path.exists(path):
                try:
                    os.remove(path)
                except OSError:
                    pass
    try:
        repo_factory().delete_job(job_id)
    except Exception:
        pass


def _zip_frame(df: pd.DataFrame, label: str) -> StreamingResponse:
    """contrib.py:1966-1990 — a result too big for one CSV, split by SEG / DIV."""
    buf = io.BytesIO()
    has_seg, has_div = "SEG" in df.columns, "DIV" in df.columns
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        if has_seg and has_div:
            for seg_val, seg_grp in df.groupby("SEG"):
                s_seg = re.sub(r"[^A-Za-z0-9_-]", "_", str(seg_val))[:30]
                if str(seg_val).upper() == "GM":
                    zf.writestr(f"{label}_SEG_{s_seg}.csv", seg_grp.to_csv(index=False))
                else:
                    for div_val, div_grp in seg_grp.groupby("DIV"):
                        s_div = re.sub(r"[^A-Za-z0-9_-]", "_", str(div_val))[:30]
                        zf.writestr(f"{label}_{s_seg}_{s_div}.csv", div_grp.to_csv(index=False))
        elif has_div:
            for div_val, grp in df.groupby("DIV"):
                s_div = re.sub(r"[^A-Za-z0-9_-]", "_", str(div_val))[:30]
                zf.writestr(f"{label}_{s_div}.csv", grp.to_csv(index=False))
        else:
            for i in range(0, len(df), MAX_ROWS_PER_FILE):
                zf.writestr(f"{label}_part{i // MAX_ROWS_PER_FILE + 1}.csv",
                            df.iloc[i:i + MAX_ROWS_PER_FILE].to_csv(index=False))
    buf.seek(0)
    return StreamingResponse(buf, media_type="application/zip",
                             headers={"Content-Disposition": f"attachment; filename={label}.zip"})


def download_job_result(job_id: str, result_type: str):
    """contrib.py download_job_result: the job's pickle while it exists, else its saved
    table. Raises LookupError(message) when neither is available (router -> 410)."""
    _lazy_load_jobs()
    with _job_lock:
        job = _jobs.get(job_id)
    if job:
        pkl_path = job.get("store_file" if result_type == "store" else "company_file")
        if pkl_path and os.path.exists(pkl_path):
            label = f"contrib_{result_type}_{job_id}"
            df = pd.read_pickle(pkl_path)
            if len(df) <= MAX_ROWS_PER_FILE:
                def csv_stream():
                    yield df.head(0).to_csv(index=False)
                    for i in range(0, len(df), 100000):
                        yield df.iloc[i:i + 100000].to_csv(index=False, header=False)
                return StreamingResponse(csv_stream(), media_type="text/csv",
                                         headers={"Content-Disposition": f"attachment; filename={label}.csv"})
            return _zip_frame(df, label)

    # The pickle has expired. ARS falls back to a table named ..._<YYYY_MM>, a name
    # its runs stopped producing when tables became per-run, so that fallback always
    # 410s. Here it uses the table this job actually saved, read off its own log.
    action = "saved_store" if result_type == "store" else "saved_company"
    table = next((e.get("table") for e in (job or {}).get("log", [])
                  if isinstance(e, dict) and e.get("action") == action), None)
    if not table:
        raise LookupError(
            f"Job result is no longer available. The temporary file expired after "
            f"{JOB_AUTO_DELETE_DELAY // 60} minutes and this job did not save a table. Re-run the job "
            f"with 'Save to database' checked, or download within {JOB_AUTO_DELETE_DELAY // 60} minutes "
            f"of completion.")
    from .exports import download_from_table
    return download_from_table(table, f"contrib_{result_type}")
