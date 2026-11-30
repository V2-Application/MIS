"""
exports.py — Review downloads and background export jobs (ARS contrib.py 1887-1944,
2154-2462), on Snowflake.

Same behaviour as ARS: a table (optionally filtered) up to 800,000 rows downloads as one
CSV; above that it is a ZIP split by SEG, then DIV (GM kept whole per SEG), else by DIV,
else one CSV. Export jobs run in a thread, report processed rows, can be cancelled at the
next chunk boundary, and leave a file to download.
"""
from __future__ import annotations

import io
import logging
import os
import re
import threading
import time
import uuid
import zipfile
from collections import OrderedDict
from pathlib import Path

from fastapi.responses import StreamingResponse

from .jobstate import now_ist, repo_factory

logger = logging.getLogger(__name__)

MAX_ROWS_PER_FILE = 800_000
EXPORT_DIR = str(Path(__file__).resolve().parents[2] / "logs" / "ars_cont_exports")

_export_jobs: OrderedDict = OrderedDict()   # export_id -> job dict
_export_lock = threading.Lock()


class ExportCancelled(Exception):
    """Raised at a chunk boundary when the user cancelled the export."""


def _safe(v) -> str:
    return re.sub(r"[^A-Za-z0-9_-]", "_", str(v))[:30]


def _csv(repo, table: str, where: str, params: dict, on_chunk=None) -> str:
    parts = []
    for chunk in repo.iter_chunks(table, where, params, share_round=True):
        if on_chunk:
            on_chunk(len(chunk))
        parts.append(_to_csv(chunk, len(parts) == 0))
    return "".join(parts)


def _to_csv(chunk, header: bool) -> str:
    # Four decimals: pandas' default writes a float's full
    # repr (0.0612345...). The CONT% columns arrive already rounded so each group still
    # sums to 1.0000 (repo.iter_chunks share_round) - %.4f just prints them.
    return chunk.to_csv(index=False, header=header, float_format="%.4f")


def _and(where: str, clause: str) -> str:
    return f"{where} AND {clause}" if where else clause


def _write_split_zip(zf, repo, table: str, label: str, table_cols, where: str, params: dict, on_chunk=None,
                     check=None):
    """The SEG / DIV split, shared by the direct download and the export job."""
    has_seg, has_div = "SEG" in table_cols, "DIV" in table_cols
    if has_seg and has_div:
        for seg_val in repo.distinct(table, "SEG", where, params):
            if check:
                check()
            p_seg = {**params, "zseg": str(seg_val)}
            w_seg = _and(where, '"SEG"::VARCHAR = @zseg')
            if str(seg_val).upper() == "GM":
                zf.writestr(f"{label}_SEG_{_safe(seg_val)}.csv", _csv(repo, table, w_seg, p_seg, on_chunk))
            else:
                for div_val in repo.distinct(table, "DIV", w_seg, p_seg):
                    if check:
                        check()
                    p_div = {**p_seg, "zdiv": str(div_val)}
                    zf.writestr(f"{label}_{_safe(seg_val)}_{_safe(div_val)}.csv",
                                _csv(repo, table, _and(w_seg, '"DIV"::VARCHAR = @zdiv'), p_div, on_chunk))
    elif has_div:
        for div_val in repo.distinct(table, "DIV", where, params):
            if check:
                check()
            p_div = {**params, "zdiv": str(div_val)}
            zf.writestr(f"{label}_{_safe(div_val)}.csv",
                        _csv(repo, table, _and(where, '"DIV"::VARCHAR = @zdiv'), p_div, on_chunk))
    else:
        zf.writestr(f"{label}.csv", _csv(repo, table, where, params, on_chunk))


def download_from_table(table_name: str, label: str) -> StreamingResponse:
    """contrib.py _download_from_table."""
    repo = repo_factory()
    total = repo.count(table_name)
    if total <= MAX_ROWS_PER_FILE:
        def csv_stream():
            first = True
            for chunk in repo.iter_chunks(table_name, share_round=True):
                yield _to_csv(chunk, first)
                first = False
        return StreamingResponse(csv_stream(), media_type="text/csv",
                                 headers={"Content-Disposition": f"attachment; filename={label}.csv"})
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        _write_split_zip(zf, repo, table_name, label, repo.table_columns(table_name), "", {})
    buf.seek(0)
    return StreamingResponse(buf, media_type="application/zip",
                             headers={"Content-Disposition": f"attachment; filename={label}.zip"})


def _check_export_cancel(export_id: str) -> None:
    with _export_lock:
        job = _export_jobs.get(export_id)
        if job and job.get("cancel_requested"):
            raise ExportCancelled()


def _run_export_job(export_id: str) -> None:
    with _export_lock:
        job = _export_jobs.get(export_id)
        if not job:
            return
        job["status"] = "running"
        job["started_at"] = now_ist().isoformat()
    table = job["table_name"]
    out_path = None
    try:
        repo = repo_factory()
        table_cols = repo.table_columns(table)
        params: dict = {}
        where = repo.where_in(job.get("filters") or {}, table_cols, params)
        total = repo.count(table, where, params)
        with _export_lock:
            job["total_rows"] = total
        os.makedirs(EXPORT_DIR, exist_ok=True)

        def progress(n):
            _check_export_cancel(export_id)
            with _export_lock:
                job["processed_rows"] = job.get("processed_rows", 0) + n

        if total <= MAX_ROWS_PER_FILE:
            out_path = os.path.join(EXPORT_DIR, f"{export_id}_{table}.csv")
            with open(out_path, "w", newline="", encoding="utf-8") as f:
                first = True
                for chunk in repo.iter_chunks(table, where, params, share_round=True):
                    progress(len(chunk))
                    f.write(_to_csv(chunk, first))
                    first = False
            name, ctype = f"{table}.csv", "text/csv"
        else:
            out_path = os.path.join(EXPORT_DIR, f"{export_id}_{table}.zip")
            with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as zf:
                _write_split_zip(zf, repo, table, table, table_cols, where, params, progress,
                                 lambda: _check_export_cancel(export_id))
            name, ctype = f"{table}.zip", "application/zip"
        with _export_lock:
            job.update(file_path=out_path, file_name=name, content_type=ctype, status="completed",
                       file_size=os.path.getsize(out_path), finished_at=now_ist().isoformat(),
                       duration=round(time.time() - job["_start_time"], 2))
        logger.info(f"[Export {export_id}] Completed: {out_path}")
    except ExportCancelled:
        logger.info(f"[Export {export_id}] Cancelled by user")
        if out_path and os.path.exists(out_path):
            try:
                os.remove(out_path)
            except OSError:
                pass
        with _export_lock:
            job.update(status="cancelled", finished_at=now_ist().isoformat(), file_path=None,
                       duration=round(time.time() - job["_start_time"], 2))
    except Exception as e:
        logger.error(f"[Export {export_id}] Failed: {e}")
        with _export_lock:
            job.update(status="failed", error=str(e)[:500], finished_at=now_ist().isoformat())


def start_export(table_name: str, filters: dict) -> str:
    export_id = f"exp_{str(uuid.uuid4())[:8]}"
    job = {"id": export_id, "table_name": table_name, "filters": filters or {}, "status": "pending",
           "total_rows": 0, "processed_rows": 0, "file_path": None, "file_name": None, "content_type": None,
           "file_size": None, "error": None, "created_at": now_ist().isoformat(), "started_at": None,
           "finished_at": None, "duration": None, "cancel_requested": False, "_start_time": time.time()}
    with _export_lock:
        _export_jobs[export_id] = job
    threading.Thread(target=_run_export_job, args=(export_id,), daemon=True).start()
    return export_id


def _summary(j: dict) -> dict:
    return {"id": j["id"], "table_name": j["table_name"], "status": j["status"],
            "total_rows": j.get("total_rows", 0), "processed_rows": j.get("processed_rows", 0),
            "file_size": j.get("file_size"), "error": j.get("error"), "created_at": j.get("created_at"),
            "finished_at": j.get("finished_at"), "duration": j.get("duration")}


def list_exports() -> list[dict]:
    with _export_lock:
        return [_summary(j) for j in reversed(_export_jobs.values())]


def get_export(export_id: str) -> dict:
    with _export_lock:
        job = _export_jobs.get(export_id)
    if not job:
        raise KeyError(export_id)
    return job


def cancel_export(export_id: str) -> str:
    with _export_lock:
        job = _export_jobs.get(export_id)
        if not job:
            raise KeyError(export_id)
        if job["status"] not in ("pending", "running"):
            return f"Export {export_id} already {job['status']}; nothing to cancel"
        job["cancel_requested"] = True
    return "Cancel signal sent; export will stop at the next chunk boundary"


def delete_export(export_id: str) -> None:
    with _export_lock:
        job = _export_jobs.pop(export_id, None)
    if job and job.get("file_path") and os.path.exists(job["file_path"]):
        try:
            os.remove(job["file_path"])
        except OSError:
            pass
