"""
jobstate.py — the in-memory job table shared by the run-job core and the job endpoints.

ARS contrib.py lines 39-43 (_jobs, _job_lock, _job_queue) and 1486-1491 (_update_job),
plus the history-slice part of _load_base_kpi_data (592-630) whose SQL now lives in
repo.base_kpi_data. Kept apart from jobs.py so the generated _run_job can import it
without a cycle.
"""
from __future__ import annotations

import logging
import threading
from collections import OrderedDict
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pandas as pd

logger = logging.getLogger(__name__)

_jobs: OrderedDict = OrderedDict()          # job_id -> job dict
_job_lock = threading.Lock()
_job_queue: list = []                       # pending job_ids in order

JOB_AUTO_DELETE_DELAY = 1800                # 30 min after completion, as in ARS
# ARS writes job pickles to the OS temp dir; ml-engine keeps its run artefacts in logs/.
TMP_DIR = str(Path(__file__).resolve().parents[2] / "logs" / "ars_cont")

_IST = timezone(timedelta(hours=5, minutes=30))
_FACTORY: list = [None]


def now_ist() -> datetime:
    """Wall-clock IST, naive — what ARS's datetime.now() gave on an IST server."""
    return datetime.now(_IST).replace(tzinfo=None)


def set_repo_factory(factory) -> None:
    """Tests swap the Snowflake repo for a fake here."""
    _FACTORY[0] = factory


def repo_factory(payload=None):
    """A repo for one request, or for one job: a job's repo carries the stock rule resolved
    when it started (payload["stock"]), its segments, its MAJ_CAT source and its sale averaging."""
    f = _FACTORY[0]
    if f is None:
        from .repo import ArsContRepo
        f = ArsContRepo
    kw = {k: (payload or {}).get(k) for k in ("stock", "segments", "majcat_source", "avg_mode")}
    return f(**{k: v for k, v in kw.items() if v})


def _update_job(job_id, persist=False, **kwargs):
    with _job_lock:
        if job_id in _jobs:
            _jobs[job_id].update(kwargs)
            if persist:
                try:
                    repo_factory().persist_job(_jobs[job_id])
                except Exception as e:   # ARS: persistence never breaks a run
                    logger.warning(f"[ars-cont] could not persist job {job_id}: {e}")


def load_base_kpi_data(repo, grouping_column, majcats, selected_presets, all_presets):
    """contrib.py _load_base_kpi_data: which history slices the selected presets need,
    pulled once for all of them. The SQL is repo.base_kpi_data's."""
    if not selected_presets:
        return pd.DataFrame()

    need_l7d = False
    need_l30d = False
    l18m_months: set = set()
    for pname in selected_presets:
        cfg = all_presets.get(pname, {})
        kt = cfg.get("kpi_type", "L30D")
        if kt == "L7D" or pname == "L7D":
            need_l7d = True
        elif kt == "L30D" or pname == "L30D":
            need_l30d = True
        else:
            for m in cfg.get("months", []):
                if m:
                    l18m_months.add(m)

    if not (need_l7d or need_l30d or l18m_months):
        return pd.DataFrame()
    return repo.base_kpi_data(grouping_column, majcats,
                              {"l7d": need_l7d, "l30d": need_l30d, "months": sorted(l18m_months)})
