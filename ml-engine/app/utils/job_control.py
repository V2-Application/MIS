"""job_control.py — pause / resume / cancel for a background compute worker.

Two small files per job under ``ml-engine/logs/jobctl``:

  <job_id>.want   written by the API   ('run' | 'pause' | 'cancel')
  <job_id>.state  written by the worker  {"pid": .., "phase": "read" | "write" | "locked"}

PHASES
  read    nothing written yet for the current unit: cancel may kill at once.
  write   an atomic step (DELETE + reload of one level): no stop at all; a
          pause or cancel waits for the next checkpoint.
  locked  a long write that cannot be undone and cannot be cut short (the MAJ
          CAT TRF run clears the month range, then writes in chunks): PAUSE is
          honoured between chunks, CANCEL is refused - stopping would leave a
          half-built plan in the live table.

WHY TWO FILES. Each side writes only its own file, so there is no
read-modify-write race between the API and the worker.

SAFE POINTS. The worker stops ONLY at ``checkpoint()``. A level is written as a
scoped DELETE followed by the reload, and those two are not one transaction, so
stopping between them would leave the level empty. The worker therefore marks
``phase='write'`` around that pair and never checks for a stop inside it.

HARD CANCEL. A level's compute can run for minutes without reaching a
checkpoint. While the worker is in the 'read' phase nothing has been deleted
yet, so the API may terminate the process outright. The handshake that makes
that safe: the API writes ``want=cancel`` BEFORE reading the phase, and the
worker writes ``phase=write`` BEFORE its last ``checkpoint()`` ahead of the
DELETE. Whichever order the two interleave in, either the API sees 'write' and
does not kill, or the worker sees 'cancel' and stops before deleting.
"""
from __future__ import annotations

import json
import os
import re
import signal
import time
from typing import Callable, Optional

CTL_DIR = os.path.normpath(os.path.join(os.path.dirname(__file__), '..', '..', 'logs', 'jobctl'))
_JOB_RE = re.compile(r'^[0-9a-fA-F-]{8,64}$')


class JobCancelled(Exception):
    """Raised inside the worker at a safe point after a cancel request."""


def _path(job_id: str, ext: str) -> str:
    if not _JOB_RE.match(job_id or ''):
        raise ValueError('bad job id')
    os.makedirs(CTL_DIR, exist_ok=True)
    return os.path.join(CTL_DIR, f'{job_id}.{ext}')


def _write(path: str, text: str) -> None:
    tmp = f'{path}.tmp{os.getpid()}'
    with open(tmp, 'w', encoding='utf-8') as fh:
        fh.write(text)
    os.replace(tmp, path)


def _read(path: str) -> Optional[str]:
    try:
        with open(path, 'r', encoding='utf-8') as fh:
            return fh.read().strip()
    except FileNotFoundError:
        return None
    except OSError:
        return None


# ── API side ─────────────────────────────────────────────────────────────────
def request(job_id: str, want: str) -> None:
    _write(_path(job_id, 'want'), want)


def worker_state(job_id: str) -> dict:
    raw = _read(_path(job_id, 'state'))
    if not raw:
        return {}
    try:
        return json.loads(raw)
    except ValueError:
        return {}


def kill(pid: int) -> bool:
    try:
        os.kill(int(pid), signal.SIGTERM)   # TerminateProcess on Windows
        return True
    except Exception:
        return False


def cleanup(job_id: str) -> None:
    for ext in ('want', 'state'):
        try:
            os.remove(_path(job_id, ext))
        except OSError:
            pass


# ── worker side ──────────────────────────────────────────────────────────────
class JobControl:
    def __init__(self, job_id: str, set_status: Callable[..., None]):
        self.job_id = job_id
        self.set_status = set_status          # set_status(STATUS=.., STAGE=..)
        self._phase = 'read'
        self._save_state()

    def _save_state(self) -> None:
        try:
            _write(_path(self.job_id, 'state'),
                   json.dumps({'pid': os.getpid(), 'phase': self._phase}))
        except Exception:
            pass

    def phase(self, phase: str) -> None:
        self._phase = phase
        self._save_state()

    def want(self) -> str:
        try:
            return _read(_path(self.job_id, 'want')) or 'run'
        except Exception:
            return 'run'

    def checkpoint(self, stage: str = '', can_cancel: bool = True) -> None:
        """Stop here if asked to. Blocks while paused; raises on cancel.

        ``can_cancel=False`` (phase 'locked'): a cancel request is ignored here -
        the API refuses it in that phase anyway; this only covers a request that
        raced the phase change."""
        w = self.want()
        if w == 'cancel' and can_cancel:
            raise JobCancelled(stage)
        if w != 'pause':
            return
        self.set_status(STATUS='paused', STAGE=f'paused — {stage}'[:200])
        while True:
            time.sleep(2)
            w = self.want()
            if w == 'cancel' and can_cancel:
                raise JobCancelled(stage)
            if w != 'pause':
                self.set_status(STATUS='running', STAGE=f'resumed — {stage}'[:200])
                return

    def close(self) -> None:
        cleanup(self.job_id)


# ── shared API handler ───────────────────────────────────────────────────────
def control_job(job_id: str, action: str, job_status, job_update, logger) -> dict:
    """POST .../control/{job_id} for any worker that uses JobControl."""
    action = (action or '').lower()
    if action not in ('pause', 'resume', 'cancel'):
        return {'ok': False, 'error': 'action must be pause, resume or cancel'}
    st = job_status(job_id)
    if not st.get('ok'):
        return st
    if st.get('status') not in ('running', 'paused'):
        return {'ok': False, 'error': f"job is already {st.get('status')}"}
    try:
        state = worker_state(job_id)
    except ValueError:
        return {'ok': False, 'error': 'bad job id'}
    if not state:
        return {'ok': False, 'error': 'this run cannot be paused or cancelled '
                                      '(it was started before this feature, or has no worker)'}

    if action == 'cancel' and state.get('phase') == 'locked':
        return {'ok': False, 'error': 'Writing has started: the month range was cleared and the '
                                      'plan is being written in chunks. Cancelling now would leave '
                                      'a half-built plan. Use Pause instead, or let it finish.'}

    request(job_id, 'run' if action == 'resume' else action)
    if action != 'cancel':
        return {'ok': True, 'status': 'pausing' if action == 'pause' else 'running'}

    state = worker_state(job_id)              # re-read AFTER writing want=cancel
    if state.get('phase') == 'read' and state.get('pid') and kill(state['pid']):
        try:
            job_update(job_id, STATUS='cancelled', STAGE='cancelled by user (stopped before writing)')
        except Exception as exc:
            logger.warning("[job-control] cancel status write failed: %s", exc)
        cleanup(job_id)
        logger.info("[job-control] job %s cancelled (pid %s terminated)", job_id, state['pid'])
        return {'ok': True, 'status': 'cancelled'}
    return {'ok': True, 'status': 'cancelling',
            'note': 'finishing the step being written, then stopping'}
