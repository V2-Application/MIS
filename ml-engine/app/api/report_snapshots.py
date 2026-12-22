"""/api/report-snapshots/* - the Report Snapshots page.

Permission module `report_snap` (scripts/rbac_page_actions.py):
    view    the page: list, dashboard, preview, versions, run history, live batch status
    export  run history to Excel
    manage  register reports (picked from the Report Builders / masters, or custom SQL), Validate SQL
    edit    change a report (incl. its view SQL), activate / deactivate, roll back, start a new table;
            with dump_sched:manage, also set its schedule
    delete  remove a report from the registry (soft; nothing is dropped in Snowflake)
    run     Run Now (one, selected or all) and Stop

Every check is made here on the server; the page only hides what the user cannot use. The logic lives in
app/report_snapshot/ (store = registry, engine = the batch); these handlers only translate HTTP.
"""
from __future__ import annotations

import functools
import io
from datetime import datetime

from fastapi import APIRouter, Body, Depends, Request
from fastapi.responses import StreamingResponse

from ..report_snapshot import SnapError
from ..report_snapshot import engine as E
from ..report_snapshot import schedule as SCH
from ..report_snapshot import sources as SRC
from ..report_snapshot import store as S
from .http import ApiError, client_ip
from .security import require_permission

router = APIRouter()
can_view = require_permission("report_snap:view")
can_export = require_permission("report_snap:export")
can_manage = require_permission("report_snap:manage")
can_edit = require_permission("report_snap:edit")
can_delete = require_permission("report_snap:delete")
can_run = require_permission("report_snap:run")
can_schedule = require_permission("dump_sched:manage")      # a time set here IS a Dump Scheduler job


def _who(user: dict) -> str:
    return str(user.get("username") or user.get("email") or user.get("id") or "unknown")[:100]


def _api(fn):
    """SnapError -> {"error": ...} with its status; anything else -> 500 with the first line."""
    @functools.wraps(fn)
    def wrap(*a, **kw):
        try:
            return fn(*a, **kw)
        except SnapError as e:
            raise ApiError(e.status, e.message) from None
        except ApiError:
            raise
        except Exception as e:  # noqa: BLE001
            S.log.exception("[report-snap] %s failed", fn.__name__)
            raise ApiError(500, f"Report Snapshots: {str(e).splitlines()[0][:300] if str(e) else type(e).__name__}") from None
    return wrap


def _int(v, what="id") -> int:
    try:
        return int(v)
    except (TypeError, ValueError):
        raise ApiError(400, f"Invalid {what}") from None


# ── read ─────────────────────────────────────────────────────────────────────────────────────────
@router.get("/reports")
@_api
def list_reports(user: dict = Depends(can_view)):
    return {"reports": E.list_reports(), "live": E.live(), "concurrency": E.CONCURRENCY, "warehouse": E.WAREHOUSE}


@router.get("/reports/{rid}")
@_api
def get_report(rid: str, user: dict = Depends(can_view)):
    return {"report": S.get_report(_int(rid)), "versions": S.versions(_int(rid))}


@router.get("/reports/{rid}/versions/{ver}")
@_api
def get_version(rid: str, ver: str, user: dict = Depends(can_view)):
    return {"version": S.version(_int(rid), _int(ver, "version"))}


@router.get("/reports/{rid}/audit")
@_api
def get_audit(rid: str, user: dict = Depends(can_view)):
    return {"audit": S.audit_trail(_int(rid))}


@router.get("/reports/{rid}/preview")
@_api
def preview(rid: str, user: dict = Depends(can_view)):
    return E.preview(S.get_report(_int(rid)), 100)


@router.get("/sources")
@_api
def sources(user: dict = Depends(can_manage)):
    """The Report Builder views and masters that can be copied, each marked if a report already copies it."""
    return SRC.catalogue(S.list_reports(), warehouse=S._WH)


@router.post("/columns")
@_api
def columns(body: dict = Body(...), user: dict = Depends(can_view)):
    """{database, schema, object} -> the columns of that view / table, for the column picker (no rows read)."""
    return E.source_columns(body.get("database") or "V2RETAIL", body.get("schema"), body.get("object"))


@router.get("/reports/{rid}/columns")
@_api
def report_columns(rid: str, user: dict = Depends(can_view)):
    """A report's source columns, what is picked (null = all) and what its static table has now (null = no
    table yet). A managed view is read from its stored SQL, so this works before its first run."""
    rep = S.get_report(_int(rid))
    if rep["VIEW_MODE"] == "MANAGED":
        cols = E.validate_sql(rep.get("VIEW_DDL"))["columns"]
    else:
        cols = E.source_columns(rep["VIEW_DATABASE"], rep["VIEW_SCHEMA"], rep["VIEW_NAME"])["columns"]
    snap = rep.get("SNAPSHOT_DATE_COLUMN") or "SNAPSHOT_DATE"
    return {"columns": cols, "selected": S.parse_columns(rep.get("SELECTED_COLUMNS")),
            "table": E.table_columns(rep["TARGET_DATABASE"], rep["TARGET_SCHEMA"], rep["TARGET_TABLE"], snap)}


@router.get("/reports/{rid}/values")
@_api
def column_values(rid: str, request: Request, user: dict = Depends(can_view)):
    """Distinct values of one column in the report's latest copy, for the dump's Optional Filters.
    Without ?column=, the static table's columns (null = not created yet)."""
    from ..report_snapshot import dump as DP
    q = request.query_params
    if not q.get("column"):
        return DP.table_columns(S.get_report(_int(rid), with_ddl=False))
    return DP.column_values(S.get_report(_int(rid), with_ddl=False), str(q.get("column") or ""), str(q.get("q") or "")[:100])


@router.get("/dashboard")
@_api
def dashboard(user: dict = Depends(can_view)):
    return {**S.dashboard(), "live": E.live()}


@router.get("/history")
@_api
def history(request: Request, user: dict = Depends(can_view)):
    q = request.query_params
    return {"rows": S.history(date_from=q.get("from"), date_to=q.get("to"), report_id=q.get("reportId") or None,
                              status=q.get("status") or None, step=q.get("step") or None,
                              batch_id=q.get("batchId") or None, limit=_int(q.get("limit") or 500, "limit"))}


@router.get("/history/export")
@_api
def history_export(request: Request, user: dict = Depends(can_export)):
    import xlsxwriter
    q = request.query_params
    rows = S.history(date_from=q.get("from"), date_to=q.get("to"), report_id=q.get("reportId") or None,
                     status=q.get("status") or None, step=q.get("step") or None, limit=5000)
    cols = ["BATCH_ID", "RUN_ID", "REPORT_ID", "REPORT_NAME", "RUN_TYPE", "TRIGGERED_BY", "STEP", "STATUS",
            "SNAPSHOT_DATE", "DDL_VERSION", "START_TIME", "END_TIME", "DURATION_SEC", "ROWS_INSERTED",
            "ROWS_DELETED", "SNOWFLAKE_QUERY_ID", "ERROR_MESSAGE"]
    buf = io.BytesIO()
    wb = xlsxwriter.Workbook(buf, {"in_memory": True})
    ws = wb.add_worksheet("Run history")
    head = wb.add_format({"bold": True, "bg_color": "#DDEBF7", "border": 1, "font_name": "Calibri", "font_size": 8})
    cell = wb.add_format({"font_name": "Calibri", "font_size": 8})
    for c, name in enumerate(cols):
        ws.write(0, c, name, head)
    for r, row in enumerate(rows, start=1):
        for c, name in enumerate(cols):
            ws.write(r, c, row.get(name), cell)
    ws.freeze_panes(1, 0)
    ws.autofilter(0, 0, max(len(rows), 1), len(cols) - 1)
    ws.set_column(0, len(cols) - 1, 14)
    ws.set_column(cols.index("ERROR_MESSAGE"), cols.index("ERROR_MESSAGE"), 80)
    wb.close()
    buf.seek(0)
    name = f"report_snapshot_runs_{datetime.now().strftime('%Y%m%d_%H%M')}.xlsx"
    return StreamingResponse(buf, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                             headers={"Content-Disposition": f'attachment; filename="{name}"'})


@router.get("/batches")
@_api
def batches(user: dict = Depends(can_view)):
    return {"batches": S.batches(20), "live": E.live(), "lock": E.current_lock()}


@router.get("/batches/{bid}")
@_api
def batch(bid: str, user: dict = Depends(can_view)):
    b = _int(bid, "batch")
    return {"batch": S.batch(b), "live": E.live(b), "steps": S.history(batch_id=b, limit=2000)}


@router.get("/schedules")
@_api
def schedules(user: dict = Depends(can_view)):
    have = user.get("permissions") or []
    return {"schedules": SCH.list_schedules(user), "runHost": SCH.RUN_HOST,
            "canEdit": "report_snap:edit" in have and "dump_sched:manage" in have}


# ── write ────────────────────────────────────────────────────────────────────────────────────────
@router.post("/validate")
@_api
def validate(body: dict = Body(...), user: dict = Depends(can_manage)):
    return E.validate_sql(body.get("sql"))


def _compiles(body: dict, existing: dict | None = None) -> None:
    """A managed view's SQL must compile (LIMIT 0, no rows read) before it is stored - the page asks for
    Validate first, and the server does not take the page's word for it."""
    mode = str(body.get("VIEW_MODE") or (existing or {}).get("VIEW_MODE") or "MANAGED").upper()
    if mode != "MANAGED" or (existing is not None and "VIEW_DDL" not in body):
        return
    v = E.validate_sql(body.get("VIEW_DDL"))
    if not v["ok"]:
        raise SnapError(400, " ".join(v["warnings"]) or "The view SQL does not compile.")


def _check_columns(body: dict, existing: dict | None = None) -> bool:
    """Picked columns must all come from the source. Returns True when an EXISTING static table holds other
    columns than the new pick, i.e. the next run drops and creates that table again."""
    if "SELECTED_COLUMNS" not in body:
        return False
    picked = S.parse_columns(body.get("SELECTED_COLUMNS"))
    if existing is not None and picked == S.parse_columns(existing.get("SELECTED_COLUMNS")):
        return False
    m = {**(existing or {}), **{k: v for k, v in body.items() if v is not None}}
    if str(m.get("VIEW_MODE") or "MANAGED").upper() == "MANAGED":
        cols = E.validate_sql(m.get("VIEW_DDL"))["columns"]
    else:
        cols = E.source_columns(m.get("VIEW_DATABASE") or "V2RETAIL", m.get("VIEW_SCHEMA"), m.get("VIEW_NAME"))["columns"]
    names = [c["name"] for c in cols]
    if picked:
        gone = [n for n in picked if n not in names]
        if gone:
            raise SnapError(400, "Not columns of the source: " + ", ".join(gone[:20]))
    if existing is None:
        return False
    tdb = m.get("TARGET_DATABASE") or "V2RETAIL"
    tsch, tname = str(m.get("TARGET_SCHEMA") or "").upper(), str(m.get("TARGET_TABLE") or "").upper()
    table = E.table_columns(tdb, tsch, tname, str(m.get("SNAPSHOT_DATE_COLUMN") or "SNAPSHOT_DATE").upper())
    return table is not None and set(table) != set(picked or names)


@router.post("/reports")
@_api
def create(request: Request, body: dict = Body(...), user: dict = Depends(can_manage)):
    _compiles(body)
    _check_columns(body)
    return {"report": S.create_report(body, _who(user), client_ip(request))}


@router.post("/reports/register")
@_api
def register(request: Request, body: dict = Body(...), user: dict = Depends(can_manage)):
    """{items: [{name, schema, object, category?, description?, target?, columns?}], defaults: {LOAD_MODE, ...}}"""
    for it in body.get("items") or []:
        if isinstance(it, dict) and it.get("columns"):
            _check_columns({"VIEW_MODE": "EXISTING", "VIEW_DATABASE": it.get("database") or "V2RETAIL",
                            "VIEW_SCHEMA": it.get("schema"), "VIEW_NAME": it.get("object"),
                            "SELECTED_COLUMNS": it.get("columns")})
    return S.register_sources(body.get("items"), body.get("defaults") or {}, _who(user), client_ip(request))


@router.post("/reports/{rid}/new-table")
@_api
def new_table(rid: str, request: Request, user: dict = Depends(can_edit)):
    return S.new_table(_int(rid), _who(user), client_ip(request))


@router.put("/reports/{rid}")
@_api
def update(rid: str, request: Request, body: dict = Body(...), user: dict = Depends(can_edit)):
    """A change of the picked columns is only saved here; the next run drops the static table and creates it
    again with them (engine LOAD). `tableRebuild` tells the page that this will happen."""
    old = S.get_report(_int(rid))
    _compiles(body, old)
    rebuild = _check_columns(body, old)
    return {"report": S.update_report(_int(rid), body, _who(user), client_ip(request)), "tableRebuild": rebuild}


@router.post("/reports/{rid}/active")
@_api
def set_active(rid: str, request: Request, body: dict = Body(...), user: dict = Depends(can_edit)):
    rep = S.set_active(_int(rid), bool(body.get("active")), _who(user), client_ip(request))
    SCH.set_enabled(_int(rid), bool(body.get("active")), _who(user), client_ip(request))      # one switch for both
    return {"report": rep}


@router.post("/reports/{rid}/rollback")
@_api
def rollback(rid: str, request: Request, body: dict = Body(...), user: dict = Depends(can_edit)):
    return {"report": S.rollback(_int(rid), _int(body.get("version"), "version"), _who(user), client_ip(request))}


@router.delete("/reports/{rid}")
@_api
def delete(rid: str, request: Request, user: dict = Depends(can_delete)):
    S.delete_report(_int(rid), _who(user), client_ip(request))
    SCH.remove(_int(rid), _who(user), client_ip(request))      # or it would fail every day from now on
    return {"ok": True}


@router.put("/reports/{rid}/schedule", dependencies=[Depends(can_schedule)])
@_api
def set_schedule(rid: str, request: Request, body: dict = Body(...), user: dict = Depends(can_edit)):
    """{cronExpr, startAt, endAt, runOnce, timeoutMin, enabled, waitMinutes}"""
    SCH.save(user, _int(rid), body, _who(user), client_ip(request))
    return {"schedules": SCH.list_schedules(user)}


@router.delete("/reports/{rid}/schedule", dependencies=[Depends(can_schedule)])
@_api
def remove_schedule(rid: str, request: Request, user: dict = Depends(can_edit)):
    return {"removed": SCH.remove(_int(rid), _who(user), client_ip(request)), "schedules": SCH.list_schedules(user)}


@router.post("/run")
@_api
def run_now(request: Request, body: dict = Body(default={}), user: dict = Depends(can_run)):
    """{reportIds: [..]} runs those (even inactive ones); no ids = every active report."""
    ids = body.get("reportIds") or None
    if ids is not None:
        if not isinstance(ids, list) or len(ids) > 500:
            raise ApiError(400, "reportIds must be a list of report ids")
        ids = [_int(i) for i in ids]
    who = _who(user)
    batch_id = E.start_batch(ids, "MANUAL", who)
    S.audit(None, "RUN", who, client_ip(request), None, {"batchId": batch_id, "reportIds": ids or "ALL ACTIVE"})
    return {"batchId": batch_id, "live": E.live(batch_id)}


@router.post("/batches/{bid}/stop")
@_api
def stop(bid: str, request: Request, user: dict = Depends(can_run)):
    ok = E.cancel(_int(bid, "batch"))
    if not ok:
        raise ApiError(409, "That batch is not running on this server.")
    S.audit(None, "STOP", _who(user), client_ip(request), None, {"batchId": _int(bid, "batch")})
    return {"ok": True}
