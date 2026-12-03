"""/api/saleplan dump routes - the 19 routes left in mis-service/src/routes/saleplan.js: dump status /
cancel, the report-dump FY list, Bin Wise template + workbook exports, every "dump now", the MIS and
Inventory template uploads + formatted exports, and the multi-report workbooks. The work itself is in
dumps.py (shared with the Dump Scheduler). Every route requires a login (Node: router.use(requireAuth)).

Mount: app.include_router(saleplan_dumps.router, prefix="/api/saleplan")
"""
import functools
import io
import json
import os
import tempfile
import time
from datetime import datetime, timezone

from fastapi import Depends, Request
from fastapi.responses import FileResponse, Response
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool

from . import dumps as D
from . import dumps_tpl as T
from .errtext import explain_error
from .http import ApiError
from .jscompat import UNDEF, js_str, to_number, trim, truthy, slice_
from .jsjson import JsJSONResponse, JsRouter
from .security import has_permission, require_any, require_auth, require_permission

# Writes need more than a sign-in (VAPT 03-Dec-2026): a dump-now writes files to the shared report
# folders, cancel stops everyone's running dumps, a template upload changes the workbook every user
# and every scheduled dump gets.
# Since 03-Dec-2026 each PAGE's button has its own switch in Role Management: Write to folder is the
# page's `run`, Upload Template its `upload`, every workbook / template download its `export`. The
# dump-nows no page calls (day trend, TNA, allocation gap) stay on the Dump Scheduler's own sync.
_can_dump = require_permission("dump_sched:sync")
_can_inv_tpl = require_permission("sfwg_mis_inv_reports:upload")


def _need(user: dict, perm: str) -> None:
    if not has_permission(user, perm):
        raise ApiError(403, {"error": "Insufficient permissions", "required": perm})

router = JsRouter()
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
UPLOAD_MAX = 25 * 1024 * 1024


async def _body(request: Request) -> dict:
    try:
        b = await request.json()
    except Exception:  # noqa: BLE001
        return {}
    return b if isinstance(b, dict) else {}


def _crash(e) -> JsJSONResponse:
    """index.js's error handler for an uncaught route error: 500 {error, detail}, explained."""
    why = explain_error(e)
    return JsJSONResponse({"error": why, "detail": why}, status_code=500)


def node_errors(fn):
    """asyncHandler: an uncaught error answers like mis-service's global error handler."""
    @functools.wraps(fn)
    async def wrapped(*a, **kw):
        try:
            return await fn(*a, **kw)
        except ApiError:
            raise
        except Exception as e:  # noqa: BLE001
            return _crash(e)
    return wrapped


def _g(b, k):
    return b.get(k, UNDEF) if isinstance(b, dict) else UNDEF


def _cleanup(path):
    def go():
        try:
            os.unlink(path)
        except OSError:
            pass
    return BackgroundTask(go)


# ── Dump status / cancel / FY list ────────────────────────────────────────────
@router.get("/sf-gandola-report-dump/status/{job_id}")
def dump_status(job_id: str, user: dict = Depends(require_auth)):
    j = D.status(job_id)
    if j is None:
        raise ApiError(404, "unknown job")
    return j


@router.post("/sf-gandola-report-dump/cancel")
async def dump_cancel(request: Request, user: dict = Depends(_can_dump)):
    b = await _body(request)
    job_id = trim(D._s(_g(b, "jobId")))
    if job_id:
        j = D.status(job_id)
        if not j or not D.has_lock(j.get("sig")):
            raise ApiError(409, "That report dump is not running")
        j["cancel"] = True
        return {"ok": True, "cancelled": [job_id]}
    active = D.active_job_ids()
    if not active:
        raise ApiError(409, "No report dump is running")
    for jid in active:
        j = D.status(jid)
        if j:
            j["cancel"] = True
    return {"ok": True, "cancelled": active}


@router.get("/report-dump-fys")
async def report_dump_fys(user: dict = Depends(require_auth)):
    try:
        r = await run_in_threadpool(D.engine_request, "GET", "/sf-gandola/params", UNDEF, timeout_ms=60_000)
        if not r.ok:
            return []
        j = await run_in_threadpool(r.json)
        fys = j.get("fys") if isinstance(j, dict) else None
        return fys if isinstance(fys, list) else []
    except Exception:  # noqa: BLE001
        return []


# ── Bin Wise formatted export + tabbed workbook ───────────────────────────────
def _tmp_xlsx(prefix):
    return os.path.join(tempfile.gettempdir(), f"{prefix}_{os.getpid()}_{int(time.time() * 1000)}.xlsx")


@router.post("/sf-bin-template-export")
@node_errors
async def bin_template_export(request: Request, user: dict = Depends(require_permission("sfwg_mis_bin:export"))):
    if not os.path.exists(D.mis_tpl_path(D.BIN_SLUG)):
        raise ApiError(404, "No template uploaded for Bin Wise yet.")
    body = await _body(request)
    tmp = _tmp_xlsx("bintpl")
    try:
        r = await run_in_threadpool(D.bin_template_file, body, tmp)
    except Exception as e:  # noqa: BLE001
        D.fs_unlink_quiet(tmp)
        return JsJSONResponse({"error": D._err_msg(e)}, status_code=400 if getattr(e, "status", None) == 400 else 500)
    day = slice_(D._s(body.get("date", UNDEF)), 0, 10) or "latest"
    return FileResponse(tmp, media_type=XLSX, background=_cleanup(tmp),
                        headers={"Content-Disposition": f'attachment; filename="BIN_WISE_{day}.xlsx"',
                                 "X-Rows": js_str(r["rows"])})


@router.post("/sf-bin-workbook-export")
@node_errors
async def bin_workbook_export(request: Request, user: dict = Depends(require_permission("sfwg_mis_bin:export"))):
    b = await _body(request)
    use_template = _g(b, "format") == "template"
    if use_template and not os.path.exists(D.mis_tpl_path(D.BIN_SLUG)):
        raise ApiError(404, "No template uploaded for Bin Wise yet.")
    tmp = _tmp_xlsx("binwb")
    levels = _g(b, "levels")
    try:
        r = await run_in_threadpool(lambda: D.bin_workbook_file(
            date=_g(b, "date"), col_filters=_g(b, "col_filters"), search=_g(b, "search"),
            levels=levels if isinstance(levels, list) else [], use_template=use_template, out_path=tmp))
    except Exception as e:  # noqa: BLE001
        D.fs_unlink_quiet(tmp)
        return JsJSONResponse({"error": D._err_msg(e)}, status_code=400 if getattr(e, "status", None) == 400 else 500)
    day = slice_(D._s(_g(b, "date")), 0, 10) or "latest"
    lv = "_".join(js_str(x) for x in (levels if isinstance(levels, list) else []))
    return FileResponse(tmp, media_type=XLSX, background=_cleanup(tmp),
                        headers={"Content-Disposition": f'attachment; filename="BIN_WISE_{day}_by_{lv}.xlsx"',
                                 "X-Sheets": js_str(r["sheets"]), "X-Rows": js_str(r["rows"])})


# ── Dump now ──────────────────────────────────────────────────────────────────
def _start(fn, opts):
    try:
        return fn(opts)
    except Exception as e:  # noqa: BLE001
        raise ApiError(400, D._err_msg(e))


def _undef_free(d):
    return {k: v for k, v in d.items() if v is not UNDEF}


@router.post("/sf-bin-dump-now")
async def bin_dump_now(request: Request, user: dict = Depends(require_permission("sfwg_mis_bin:run"))):
    b = await _body(request)
    return _start(D.start_bin, _undef_free({
        "date": _g(b, "date"), "base": _g(b, "base"), "levels": _g(b, "levels"),
        "colFilters": _g(b, "col_filters"), "search": _g(b, "search"), "format": _g(b, "format"),
        "sheetPer": _g(b, "sheet_per")}))


@router.post("/sf-day-trend-dump-now")
async def day_trend_dump_now(request: Request, user: dict = Depends(_can_dump)):
    b = await _body(request)
    return _start(D.start_day_trend, _undef_free({
        "base": _g(b, "base"), "days": _g(b, "days"), "groupBy": _g(b, "group_by"),
        "stockTags": _g(b, "stock_tags"), "measures": _g(b, "measures"), "colFilters": _g(b, "col_filters"),
        "levels": _g(b, "levels"), "format": _g(b, "format"), "reportSlug": _g(b, "report_slug")}))


@router.post("/sf-tna-dump-now")
async def tna_dump_now(request: Request, user: dict = Depends(_can_dump)):
    b = await _body(request)
    return _start(D.start_tna, _undef_free({
        "base": _g(b, "base"), "groupBy": _g(b, "group_by"), "measures": _g(b, "measures"),
        "stages": _g(b, "stages"), "stageCols": _g(b, "stage_cols"), "colFilters": _g(b, "col_filters"),
        "levels": _g(b, "levels"), "format": _g(b, "format"), "reportSlug": _g(b, "report_slug")}))


@router.post("/sf-scm-dump-now")
async def scm_dump_now(request: Request, user: dict = Depends(require_permission("sfwg_mis_scm:run"))):
    b = await _body(request)
    return _start(D.start_scm, _undef_free({
        "report": _g(b, "report"), "base": _g(b, "base"), "columns": _g(b, "columns"),
        "colFilters": _g(b, "col_filters"), "search": _g(b, "search"), "levels": _g(b, "levels"),
        "format": _g(b, "format")}))


@router.post("/sf-alloc-gap-dump-now")
async def alloc_gap_dump_now(request: Request, user: dict = Depends(_can_dump)):
    b = await _body(request)
    return _start(D.start_alloc_gap, _undef_free({
        "base": _g(b, "base"), "reports": _g(b, "reports"), "session": _g(b, "session")}))


@router.post("/sf-inv-dump-now")
async def inv_dump_now(request: Request, user: dict = Depends(require_permission("sfwg_mis_inv_reports:run"))):
    b = await _body(request)
    if not D.slug_ok(_g(b, "slug")):
        raise ApiError(400, "bad report URL")
    if not trim(D._s(_g(b, "base"))):
        raise ApiError(400, "Folder is required")
    lv = _g(b, "levels")
    r = _start(D.start_inv, _undef_free({
        "slug": _g(b, "slug"), "base": _g(b, "base"), "levels": lv if isinstance(lv, list) else [],
        "format": "template" if _g(b, "format") == "template" else "raw", "units": _g(b, "units"),
        "asOf": _g(b, "as_of"), "colFilters": _g(b, "col_filters"), "dimConds": _g(b, "dim_conds"),
        "measConds": _g(b, "meas_conds"), "search": _g(b, "search")}))
    return {"jobId": r["jobId"]}


@router.post("/sf-mis-dump-now")
async def mis_dump_now(request: Request, user: dict = Depends(require_permission("sfwg_mis_reports:run"))):
    b = await _body(request)
    if not D.slug_ok(_g(b, "slug")):
        raise ApiError(400, "bad report URL")
    if not trim(D._s(_g(b, "base"))):
        raise ApiError(400, "Folder is required")
    lv = _g(b, "levels")
    r = _start(D.start_mis, _undef_free({
        "slug": _g(b, "slug"), "format": "template" if _g(b, "format") == "template" else "raw",
        "base": _g(b, "base"), "levels": lv if isinstance(lv, list) else [],
        "from": _g(b, "from_date"), "to": _g(b, "to_date"),
        "filters": _g(b, "filters"), "colFilters": _g(b, "col_filters")}))
    return {"jobId": r["jobId"]}


# ── Template uploads ──────────────────────────────────────────────────────────
async def _upload(request: Request):
    """multer.single('file'): the multipart form, or {} for any other body."""
    ct = request.headers.get("content-type") or ""
    return await request.form() if ct.startswith("multipart/") else {}


def _iso_now():
    d = datetime.now(timezone.utc)
    return f"{d:%Y-%m-%dT%H:%M:%S}.{d.microsecond // 1000:03d}Z"


def _archive_and_save(base_dir, slug, data: bytes, meta: dict):
    os.makedirs(base_dir, exist_ok=True)
    p = os.path.join(base_dir, f"{slug}.xlsx")
    archived = None
    if os.path.exists(p):
        stamp = _iso_now().replace(":", "-").replace(".", "-")[:19]
        archived = f"{p}.{stamp}.bak"
        with open(p, "rb") as a, open(archived, "wb") as b:
            b.write(a.read())
    with open(p, "wb") as f:
        f.write(data)
    with open(p + ".meta.json", "w", encoding="utf-8", newline="\n") as f:
        f.write(json.dumps(meta, indent=2, ensure_ascii=False))
    return os.path.basename(archived) if archived else None


def _is_int(n) -> bool:
    return isinstance(n, int) or (isinstance(n, float) and n.is_integer())


async def _read_upload(request: Request, slug: str):
    if not D.slug_ok(slug):
        raise ApiError(400, "bad report URL")
    form = await _upload(request)
    f = form.get("file") if hasattr(form, "get") else None
    if f is None or isinstance(f, str):
        raise ApiError(400, "No file uploaded")
    data = await f.read(UPLOAD_MAX + 1)          # never more than the cap into memory
    if len(data) > UPLOAD_MAX:
        return None, None, None, JsJSONResponse({"error": "File too large", "detail": "File too large"}, status_code=500)
    try:
        wb = T.load_workbook(io.BytesIO(data), rich_text=True)
    except Exception as e:  # noqa: BLE001
        raise ApiError(400, f"Not a readable .xlsx workbook: {e}")
    if not wb.worksheets:
        raise ApiError(400, "Workbook has no sheets.")
    return form, f, data, T.Sheet(wb.worksheets[0])


def _num_field(form, key, dflt):
    v = form.get(key) if hasattr(form, "get") else None
    if v is None:
        return dflt, UNDEF
    return to_number(v), v


@router.post("/sf-mis-template/{slug}")
@node_errors
async def mis_template_upload(slug: str, request: Request, user: dict = Depends(require_auth)):
    # The Bin Wise template lives in the MIS template store under its own slug: Bin Wise's switch.
    _need(user, "sfwg_mis_bin:upload" if str(slug).lower() == D.BIN_SLUG else "sfwg_mis_reports:upload")
    form, f, data, ws = await _read_upload(request, slug)
    if form is None:
        return ws
    name_row, _ = _num_field(form, "nameRow", 1)
    data_row, data_raw = _num_field(form, "dataRow", 2)
    if not _is_int(name_row) or name_row < 1:
        raise ApiError(400, "Column-name row must be a whole number, 1 or greater.")
    if not _is_int(data_row) or data_row < 0:
        raise ApiError(400, f"Data-start row ({js_str(data_raw)}) must be a whole number, or 0 to append after "
                            "the end of the sheet.")
    name_row, data_row = int(name_row), int(data_row)
    if data_row != 0 and data_row <= name_row:
        raise ApiError(400, f"Data-start row {data_row} is on or above the column-name row ({name_row}), so it "
                            "would overwrite the header. Use a row below it, or 0 to append at the end.")
    try:
        report = await run_in_threadpool(D.mis_report_columns, slug)
    except Exception as e:  # noqa: BLE001
        raise ApiError(400, f"Could not read the report's columns: {D._err_msg(e)}")
    valid = {js_str(c).upper() for c in report["columns"]}

    def hint():
        b = T.tpl_best_header_row(ws, valid)
        if not b or b["row"] == name_row:
            return ""
        of = f" (of {b['of']} filled cells)" if b["of"] > b["hit"] else ""
        below = f", Data row {b['row'] + 1} or below" if data_row <= b["row"] else ""
        return (f" Row {b['row']} looks like the header — it names {b['hit']} of this report's columns"
                f"{of}. Try Raw row {b['row']}{below}.")

    names = T.tpl_row_names(ws, name_row)
    unknown = [n for n in names if n not in valid]
    matched = len(names) - len(unknown)
    notes = []
    if not names:
        notes.append(f"Row {name_row} is empty, so nothing will be filled in." + hint())
    elif not matched:
        notes.append(f"None of the {len(names)} name(s) on row {name_row} match a column "
                     f"\"{js_str(report['name'])}\" produces, so the export will come out blank." + hint())
    elif unknown:
        notes.append(f"{matched} column(s) will be filled. {len(unknown)} heading(s) on row "
                     f"{name_row} match nothing and are left as the sheet has them"
                     + (f" ({', '.join(unknown)})" if len(unknown) <= 8 else "") + " — those columns stay "
                     "as they are, so any labels or formulas in them survive." + hint())
    archived = _archive_and_save(D.MIS_TPL_DIR, slug, data, {
        "nameRow": name_row, "dataRow": data_row, "updatedAt": _iso_now(),
        "updatedBy": (user or {}).get("username") or None, "sourceFile": f.filename or None,
        "mappedColumns": len(names)})
    return {
        "ok": True,
        "message": (f"Template saved for \"{js_str(report['name'])}\" — column names on row {name_row}, "
                    + ("rows appended after the end of the sheet" if data_row == 0 else f"data written from row {data_row} down")
                    + f", {matched} of {len(names)} heading(s) matched. "
                    + "The next Export Format uses it, no restart needed."
                    + (f" — {' '.join(notes)}" if notes else "")),
        "nameRow": name_row, "dataRow": data_row, "mappedColumns": matched,
        "unmatched": unknown[:40], "headerRowGuess": T.tpl_best_header_row(ws, valid), "archived": archived,
    }


@router.post("/sf-inv-template/{slug}")
@node_errors
async def inv_template_upload(slug: str, request: Request, user: dict = Depends(_can_inv_tpl)):
    form, f, data, ws = await _read_upload(request, slug)
    if form is None:
        return ws
    name_row, _ = _num_field(form, "nameRow", 1)
    data_row, _ = _num_field(form, "dataRow", 0)
    if not _is_int(name_row) or name_row < 1:
        raise ApiError(400, "Column-name row must be a whole number, 1 or greater.")
    if not _is_int(data_row) or data_row < 0:
        raise ApiError(400, "Data-start row must be a whole number, or 0 to append after the end of the sheet.")
    name_row, data_row = int(name_row), int(data_row)
    if data_row != 0 and data_row <= name_row:
        raise ApiError(400, f"Data-start row {data_row} is on or above the column-name row ({name_row}), "
                            "so it would overwrite the header. Use a row below it, or 0 to append at the end.")
    try:
        report = await run_in_threadpool(D.inv_report_columns, slug)
    except Exception as e:  # noqa: BLE001
        raise ApiError(400, f"Could not read the report's columns: {D._err_msg(e)}")
    valid = {js_str(c).upper() for c in report["columns"]}
    names = T.tpl_row_names(ws, name_row)
    unknown = [n for n in names if n not in valid]
    matched = len(names) - len(unknown)
    best = T.tpl_best_header_row(ws, valid)
    hint = (f" Row {best['row']} looks like the header ({best['hit']} matching names) — try Raw row {best['row']}."
            if best and best["row"] != name_row else "")
    if not names:
        note = f"Row {name_row} is empty, so nothing will be filled in.{hint}"
    elif not matched:
        note = (f"None of the {len(names)} name(s) on row {name_row} match a column of "
                f"\"{js_str(report['name'])}\", so the export will come out blank.{hint}")
    elif unknown:
        note = (f"{len(unknown)} heading(s) match nothing and are left as the sheet has them"
                + (f" ({', '.join(unknown)})" if len(unknown) <= 8 else "") + f".{hint}")
    else:
        note = ""
    archived = _archive_and_save(D.INV_TPL_DIR, slug, data, {
        "nameRow": name_row, "dataRow": data_row, "updatedAt": _iso_now(),
        "updatedBy": (user or {}).get("username") or None, "sourceFile": f.filename or None,
        "mappedColumns": matched})
    return {"ok": True, "nameRow": name_row, "dataRow": data_row, "mappedColumns": matched,
            "unmatched": unknown[:40], "archived": archived,
            "message": (f"Template saved for \"{js_str(report['name'])}\" — column names on row {name_row}, "
                        + ("rows appended after the end of the sheet" if data_row == 0 else f"data written from row {data_row} down")
                        + f", {matched} of {len(names)} heading(s) matched." + (f" — {note}" if note else ""))}


# ── Formatted exports ─────────────────────────────────────────────────────────
@router.post("/sf-mis-template-export")
@node_errors
async def mis_template_export(request: Request, user: dict = Depends(require_any(["sfwg_mis_reports:export", "sfwg_mis_bin:export"]))):
    b = await _body(request)
    slug = _g(b, "slug")
    if not D.slug_ok(slug):
        raise ApiError(400, "bad report URL")
    if not os.path.exists(D.mis_tpl_path(slug)):
        raise ApiError(404, "No template uploaded for this report yet.")
    body = {k: _g(b, k) for k in ("slug", "from_date", "to_date", "filters", "col_filters")}
    buf = await run_in_threadpool(D.mis_template_buffer, slug, body)
    return Response(buf, media_type=XLSX, headers={
        "Content-Disposition": f'attachment; filename="{slug}_{js_str(body["from_date"])}_to_{js_str(body["to_date"])}.xlsx"'})


@router.post("/sf-inv-template-export")
@node_errors
async def inv_template_export(request: Request, user: dict = Depends(require_permission("sfwg_mis_inv_reports:export"))):
    b = await _body(request)
    slug = _g(b, "slug")
    if not D.slug_ok(slug):
        raise ApiError(400, "bad report URL")
    if not os.path.exists(D.inv_tpl_path(slug)):
        raise ApiError(404, "No template uploaded for this report yet.")
    body = {k: _g(b, k) for k in ("as_of", "col_filters", "search", "dim_conds", "meas_conds", "sort_col",
                                  "sort_dir", "units")}
    try:
        buf = await run_in_threadpool(D.inv_template_buffer, slug, body)
    except Exception as e:  # noqa: BLE001
        raise ApiError(400, D._err_msg(e))
    as_of = _g(b, "as_of")
    return Response(buf, media_type=XLSX, headers={
        "Content-Disposition": f'attachment; filename="{js_str(slug).upper()}_{js_str(as_of) if truthy(as_of) else "latest"}.xlsx"'})


# ── Multi-report workbooks (a job, then a one-shot download) ──────────────────
@router.post("/sf-mis-book")
async def mis_book(request: Request, user: dict = Depends(require_permission("sfwg_mis_reports:export"))):
    b = await _body(request)
    if not truthy(_g(b, "from_date")) or not truthy(_g(b, "to_date")):
        raise ApiError(400, "From and To are required")
    r = _start(D.start_mis_book, _undef_free({
        "kind": "mis", "sheets": _g(b, "sheets"), "slugs": _g(b, "slugs"), "from": _g(b, "from_date"),
        "to": _g(b, "to_date"), "format": _g(b, "format"), "bookName": _g(b, "book_name"), "download": True}))
    return {"jobId": r["jobId"]}


@router.post("/sf-inv-book")
async def inv_book(request: Request, user: dict = Depends(require_permission("sfwg_mis_inv_reports:export"))):
    b = await _body(request)
    as_of = _g(b, "as_of")
    r = _start(D.start_mis_book, _undef_free({
        "kind": "inv", "sheets": _g(b, "sheets"), "dateRule": "latest", "asOf": as_of if truthy(as_of) else None,
        "units": _g(b, "units"), "bookName": _g(b, "book_name"), "download": True}))
    return {"jobId": r["jobId"]}


@router.get("/sf-mis-book-file/{job_id}")
def mis_book_file(job_id: str, user: dict = Depends(require_any(["sfwg_mis_reports:export", "sfwg_mis_inv_reports:export"]))):
    f = D.take_book_file(job_id)
    if not f:
        raise ApiError(404, "That workbook is not ready, or was already downloaded.")
    return FileResponse(f["path"], media_type=XLSX, background=_cleanup(f["path"]),
                        headers={"Content-Disposition": f'attachment; filename="{f["filename"]}"'})
