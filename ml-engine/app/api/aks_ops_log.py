"""AKS_OPS log writes and the last-load read - a port of mis-service/src/db/aksOpsLog.js (the
four functions the Master Data uploader uses: uploadStart, uploadFinish, promoteLog, lastLoads).

Same rule as the Node file: every write is best-effort. A failure to WRITE a log row must never
fail the user's upload, so logging errors are printed and swallowed.
"""
import json
import logging
import time
import uuid

from .. import sfdb

log = logging.getLogger(__name__)
OPS = sfdb.OPS

# THE SESSION ZONE TRAP. AKS_OPS timestamps are TIMESTAMP_NTZ written from CURRENT_TIMESTAMP(), i.e.
# session wall time. Node's sessions run in America/Los_Angeles (the account default - its
# 'Asia/Kolkata' pin does not take, measured 02-Dec-2026), these run in Asia/Kolkata. Every row
# already in the log is LA wall time, so this side writes and reads LA wall time explicitly; a
# bare CURRENT_TIMESTAMP() here would land 13.5 h off the rows around it.
NOW_NTZ = "CONVERT_TIMEZONE('America/Los_Angeles', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ"


def new_id() -> str:
    return uuid.uuid4().hex[:32]


def _safe(label, fn):
    try:
        return fn()
    except Exception as e:  # noqa: BLE001
        log.warning("[aks-ops] %s failed: %s", label, e)
        return None


def _q(sql, params):
    # Node ran these on its default (interactive) warehouse.
    return sfdb.query(sql, params, warehouse=sfdb.READ_WH)


def upload_start(*, logical_table, module, file_name, file_bytes, uploaded_by, sheet_name=None) -> str:
    load_id = new_id()
    _safe("uploadStart", lambda: _q(f"""
    INSERT INTO {OPS}.UPLOAD_LOG
      (LOAD_ID, LOGICAL_TABLE, MODULE, FILE_NAME, FILE_BYTES, SHEET_NAME, STATUS, UPLOADED_BY, STARTED_AT)
    SELECT @loadId, @tbl, @mod, @file, @bytes, @sheet, 'RUNNING', @by, {NOW_NTZ}""",
        {"loadId": load_id, "tbl": logical_table, "mod": module or None, "file": file_name or None,
         "bytes": file_bytes, "sheet": sheet_name or None, "by": uploaded_by or None}))
    return load_id


def upload_finish(load_id, *, status, rows_parsed=None, rows_loaded=None, promote_id=None,
                  error=None, started_ms=None):
    ms = int(time.time() * 1000) - started_ms if started_ms else None
    _safe("uploadFinish", lambda: _q(f"""
    UPDATE {OPS}.UPLOAD_LOG
       SET STATUS = @status, ROWS_PARSED = @parsed, ROWS_LOADED = @loaded,
           PROMOTE_ID = @pid, FINISHED_AT = {NOW_NTZ},
           DURATION_MS = @ms, ERROR_MSG = @err
     WHERE LOAD_ID = @loadId""",
        {"status": status, "parsed": rows_parsed, "loaded": rows_loaded, "pid": promote_id or None,
         "ms": ms, "err": str(error)[:4000] if error else None, "loadId": load_id}))


def promote_log(report, *, triggered_by, load_id, operator, status=None, error=None) -> str:
    promote_id = new_id()
    report = report or {}
    assertions = report.get("assertions") or []
    assert_status = (("PASS" if all(a.get("ok") for a in assertions) else "FAIL")
                     if assertions else None)
    params = {
        "pid": promote_id,
        "tbl": report.get("table") or None,
        "bronze": report.get("bronze") or None,
        "silver": report.get("silver") or None,
        "mode": report.get("mode") or None,
        "loadId": load_id or None,
        "scope": json.dumps(report.get("scope") or {}, separators=(",", ":")),
        "trig": triggered_by or None,
        "src": report.get("sourceRows"),
        "slv": report.get("silverRowsAfter"),
        "scopes": report.get("replacedScopes"),
        "astatus": assert_status,
        "asserts": json.dumps(assertions, separators=(",", ":"), ensure_ascii=False),
        "status": status or ("FAILED" if assert_status == "FAIL" else "SUCCESS"),
        "ms": report.get("ms"),
        "op": operator or None,
        "err": str(error)[:4000] if error else None,
    }
    _safe("promoteLog", lambda: _q(f"""
    INSERT INTO {OPS}.PROMOTE_LOG
      (PROMOTE_ID, LOGICAL_TABLE, BRONZE_OBJECT, SILVER_OBJECT, MODE, LOAD_ID,
       SCOPE_JSON, TRIGGERED_BY, SOURCE_ROWS, SILVER_ROWS, REPLACED_SCOPES,
       ASSERT_STATUS, ASSERTIONS, STATUS, FINISHED_AT, DURATION_MS, OPERATOR, ERROR_MSG, STARTED_AT)
    SELECT @pid, @tbl, @bronze, @silver, @mode, @loadId,
           TRY_PARSE_JSON(@scope), @trig, @src, @slv, @scopes,
           @astatus, TRY_PARSE_JSON(@asserts), @status, {NOW_NTZ}, @ms, @op, @err, {NOW_NTZ}""", params))
    return promote_id


def last_loads(logical_tables) -> dict:
    """{LOGICAL_TABLE: {at, file, via, rows, by}} from the newest SUCCESS promote. {} on error."""
    seen, lst = set(), []
    for t in logical_tables or []:
        u = str(t or "").strip().upper()
        if u and u not in seen:
            seen.add(u)
            lst.append(u)
    if not lst:
        return {}
    params = {f"t{i}": t for i, t in enumerate(lst)}
    names = ", ".join(f"@t{i}" for i in range(len(lst)))
    rows = _safe("lastLoads", lambda: _q(f"""
    WITH p AS (
      SELECT LOGICAL_TABLE, LOAD_ID, TRIGGERED_BY, OPERATOR, SILVER_ROWS, FINISHED_AT
        FROM {OPS}.PROMOTE_LOG
       WHERE STATUS = 'SUCCESS'
         AND FINISHED_AT IS NOT NULL
         AND LOGICAL_TABLE IN ({names})
      QUALIFY ROW_NUMBER() OVER (PARTITION BY LOGICAL_TABLE ORDER BY FINISHED_AT DESC) = 1
    )
    SELECT p.LOGICAL_TABLE, p.TRIGGERED_BY, p.OPERATOR, p.SILVER_ROWS, u.FILE_NAME,
           TO_VARCHAR(CONVERT_TIMEZONE('America/Los_Angeles', 'UTC', p.FINISHED_AT),
                      'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS FINISHED_UTC
      FROM p
      LEFT JOIN {OPS}.UPLOAD_LOG u ON u.LOAD_ID = p.LOAD_ID""", params))
    out = {}
    for r in rows or []:
        sr = r.get("SILVER_ROWS")
        out[r["LOGICAL_TABLE"]] = {
            "at": r.get("FINISHED_UTC") or None,
            "file": r.get("FILE_NAME") or None,
            "via": r.get("TRIGGERED_BY") or None,
            "rows": None if sr is None else sr,
            "by": r.get("OPERATOR") or None,
        }
    return out
