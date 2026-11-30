"""state_ssn_run_log — writes V2RETAIL.AKS_OPS.STATE_SSN_LOAD_RUN, the durable record of
every STATE-SSN MODEL CONT% load.

WHY THIS IS A MODULE AND NOT FOUR LINES IN THE IMPORT ENDPOINT
──────────────────────────────────────────────────────────────
Exactly the reasoning app/mis_run_log.py records for the day-wise MIS loaders, and the two
rules are the same two, because both are easy to get right once and then forget:

  1. A row is written BEFORE the work, not after. A load that dies mid-COPY, or an ml-engine
     that is restarted while a promote is running, must leave a row that says RUNNING rather
     than leaving no trace. A period that was deleted and never re-inserted looks EXACTLY like
     a period that was never loaded, and this table is the only thing that can tell them apart.

  2. Failing to LOG must never fail the LOAD. A Snowflake hiccup on an INSERT into a log table
     would otherwise abort a load that was about to succeed — trading the thing that matters
     for the thing that describes it. Every function here swallows its own errors and warns,
     the same contract mis_run_log and planning-service/src/db/aksOpsLog.js hold.

WHAT IS DIFFERENT FROM mis_run_log
──────────────────────────────────
This log carries VERDICTS, not just counts. The MIS loaders answer "did it run"; this loader
also has to answer "did the model still reproduce the workbook", because the whole claim of
the module is that five columns reconcile to 1e-9 and that claim has to be re-tested on every
file rather than once at build time. So INVARIANT_STATUS / N_FAIL / N_WARN and RECON_STATUS /
RECON_MAX_GAP are columns — "which check failed" must be a WHERE clause — with the full
payload kept in VARIANT because the parse into columns is a convenience and must never be the
only copy.

RECON_MAX_GAP RECORDS THE MEASURED GAP, PASSING OR FAILING. A reconciliation that only
reports its failures cannot be distinguished from one that never ran, and a tolerance that
gets widened until it passes leaves no evidence unless the number itself is on the record.

TIMESTAMPS ARE TZ-AWARE, WRITTEN FROM PYTHON
────────────────────────────────────────────
Never CURRENT_TIMESTAMP(). This account's session timezone is America/Los_Angeles while the
business runs on IST, so a server-side default would store 03:14 for a 15:44 IST load and
every reader would be half a day wrong — the defect AKS_OPS.PROMOTE_LOG has and that
frontend/src/components/LastLoaded.jsx compensates for by hand. The columns are TIMESTAMP_TZ
with no DEFAULT (db-scripts/319) and the value carries its own offset.

THE OWN-CONNECTION RULE
───────────────────────
Each write opens and closes its own connection rather than borrowing the caller's. The
caller's connection is mid-load — possibly mid-PUT, which is connection-scoped — and on the
finish path after an exception it is a connection whose state is exactly what just failed.

Binds are @name throughout, which sfdb.query/execute rewrite, so these statements read the
same way as the MSSQL-side ones they sit beside.
"""
from __future__ import annotations

import json
import logging
import socket
import uuid
from datetime import datetime, timezone

from . import sfdb

logger = logging.getLogger(__name__)

RUN_TBL = f"{sfdb.OPS}.STATE_SSN_LOAD_RUN"
HOST = socket.gethostname()

# Written to the log AND returned to the caller, so the API response and the durable record
# cannot disagree about what happened.
STATUS_RUNNING = "RUNNING"
STATUS_SUCCESS = "SUCCESS"
STATUS_FAILED = "FAILED"


def new_id() -> str:
    """uuid4 hex. Snowflake accepts a UNIQUE declaration and does not enforce it, so RUN_ID
    uniqueness is this function's job — AKS_OPS.V_STATE_SSN_LOAD_RUN_DUPES makes a collision
    visible instead of silent."""
    return uuid.uuid4().hex[:32]


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _exec(label: str, sql: str, params: dict) -> bool:
    """Run one statement on its own connection. Never raises — see the module docstring."""
    try:
        sfdb.execute(sql, params, warehouse=sfdb.COMPUTE_WH)
        return True
    except Exception as e:                                   # noqa: BLE001 — deliberate
        logger.warning("[state-ssn-log] %s failed: %s", label, e)
        return False


def start(*, period: str, src_file: str | None, file_bytes: int | None,
          sheet_name: str | None, triggered_by: str, operator: str | None) -> str | None:
    """Write the RUNNING row and return its RUN_ID, or None if the write failed.

    Returning None rather than raising is the point: the load proceeds without a log row,
    which is a worse outcome than logging but a far better one than refusing to load.
    """
    run_id = new_id()
    ok = _exec("start", f"""
        INSERT INTO {RUN_TBL}
          (RUN_ID, PERIOD, SRC_FILE, FILE_BYTES, SHEET_NAME, TRIGGERED_BY, OPERATOR,
           STATUS, STARTED_AT, HOST_NAME)
        SELECT @run_id, @period, @src_file, @file_bytes, @sheet, @trig, @operator,
               @status, @started::TIMESTAMP_TZ, @host
    """, {
        "run_id": run_id, "period": period, "src_file": src_file,
        "file_bytes": file_bytes, "sheet": sheet_name, "trig": triggered_by,
        "operator": operator, "status": STATUS_RUNNING, "started": _now_iso(), "host": HOST,
    })
    return run_id if ok else None


def counts(run_id: str | None, **kw) -> None:
    """Record row counts as they become known, so a load that dies later still shows how far
    it got. Accepts any subset of the count columns."""
    if not run_id:
        return
    allowed = ("ROWS_PARSED", "BRONZE_DELETED", "BRONZE_LOADED", "REF_LOADED",
               "SILVER_ROWS", "GOLD_ROWS")
    sets, params = [], {"run_id": run_id}
    for k, v in kw.items():
        col = k.upper()
        if col in allowed and v is not None:
            sets.append(f"{col} = @{col.lower()}")
            params[col.lower()] = int(v)
    if not sets:
        return
    _exec("counts", f"UPDATE {RUN_TBL} SET {', '.join(sets)} WHERE RUN_ID = @run_id", params)


def finish(run_id: str | None, *, status: str, invariants: list | None = None,
           recon_max_gap: dict | None = None, error: str | None = None,
           started_ms: float | None = None, **count_kw) -> None:
    """Close a RUNNING row.

    A no-op when `run_id` is None — i.e. when start() could not write, in which case the load
    still went ahead and simply has no log row, which is the correct trade.

    INVARIANT_STATUS is derived here rather than by the caller so that every caller derives it
    the same way: FAIL beats WARN beats PASS, and an empty sweep is UNKNOWN rather than PASS —
    a sweep that returned nothing is a sweep that did not run, and calling that green is the
    exact false signal this table exists to prevent.
    """
    if not run_id:
        return

    inv = list(invariants or [])
    n_fail = sum(1 for r in inv if str(r.get("STATUS", "")).upper() == "FAIL")
    n_warn = sum(1 for r in inv if str(r.get("STATUS", "")).upper() == "WARN")
    if not inv:
        inv_status = "UNKNOWN"
    elif n_fail:
        inv_status = "FAIL"
    elif n_warn:
        inv_status = "WARN"
    else:
        inv_status = "PASS"

    if recon_max_gap is None:
        recon_status = "SKIPPED"
    else:
        recon_rows = [r for r in inv if str(r.get("CHECK_ID", "")).startswith("R_")]
        recon_status = ("FAIL" if any(str(r.get("STATUS", "")).upper() == "FAIL" for r in recon_rows)
                        else ("PASS" if recon_rows else "SKIPPED"))

    sets, params = [], {"run_id": run_id}
    for k, v in count_kw.items():
        col = k.upper()
        if col in ("ROWS_PARSED", "BRONZE_DELETED", "BRONZE_LOADED", "REF_LOADED",
                   "SILVER_ROWS", "GOLD_ROWS") and v is not None:
            sets.append(f"{col} = @{col.lower()}")
            params[col.lower()] = int(v)
    extra = (", " + ", ".join(sets)) if sets else ""

    params.update({
        "status": status,
        "inv_status": inv_status,
        "n_fail": n_fail,
        "n_warn": n_warn,
        # TO_VARCHAR-safe: the payload is bound as text and parsed server-side, so a stray
        # quote in a DETAIL string cannot break the statement.
        "invariants": json.dumps(inv, default=str)[:15_000_000],
        "recon": json.dumps(recon_max_gap or {}, default=str)[:1_000_000],
        "recon_status": recon_status,
        "error": (str(error)[:4000] if error else None),
        "finished": _now_iso(),
        "ms": (int(started_ms) if started_ms is not None else None),
    })

    _exec("finish", f"""
        UPDATE {RUN_TBL}
           SET STATUS = @status,
               INVARIANT_STATUS = @inv_status,
               N_FAIL = @n_fail,
               N_WARN = @n_warn,
               INVARIANTS = PARSE_JSON(@invariants),
               RECON_MAX_GAP = PARSE_JSON(@recon),
               RECON_STATUS = @recon_status,
               ERROR_MSG = @error,
               FINISHED_AT = @finished::TIMESTAMP_TZ,
               DURATION_MS = @ms{extra}
         WHERE RUN_ID = @run_id
    """, params)


def history(period: str | None = None, limit: int = 50) -> list[dict]:
    """Recent runs, newest first. Read-only, and on the interactive warehouse — this backs a
    monitor panel, not a compute step."""
    sql = f"""
        SELECT RUN_ID, PERIOD, STATUS, INVARIANT_STATUS, RECON_STATUS, N_FAIL, N_WARN,
               ROWS_PARSED, BRONZE_LOADED, REF_LOADED, SILVER_ROWS, GOLD_ROWS,
               SRC_FILE, TRIGGERED_BY, OPERATOR, HOST_NAME,
               STARTED_AT, FINISHED_AT, DURATION_MS, ERROR_MSG
          FROM {RUN_TBL}
         WHERE (@period IS NULL OR PERIOD = @period)
         ORDER BY STARTED_AT DESC
         LIMIT {int(limit)}
    """
    try:
        return [r.as_dict() for r in sfdb.query(sql, {"period": period},
                                                warehouse=sfdb.READ_WH)]
    except Exception as e:                                   # noqa: BLE001
        logger.warning("[state-ssn-log] history failed: %s", e)
        return []
