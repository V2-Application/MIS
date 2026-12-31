"""/api/variant-export/* - Variant Art Export, and /api/gen-art-export/* - Gen Art Export (logic: app/variant_export.py).

Each page has its own permissions in Role Management (<mod> = sfwg_mis_var_export / sfwg_mis_gen_export):
    <mod>:view    open the page, see the saved lists
    <mod>:upload  check a file, save / replace / delete a list
    <mod>:export  download
A schedule IS a Dump Scheduler job, so it also needs dump_sched:manage. A list can be changed only by the
person who made it or an administrator.
"""
from __future__ import annotations

import csv
import functools
import io
import re

from fastapi import APIRouter, Body, Depends
from fastapi.responses import Response, StreamingResponse

from .. import export_table as X
from .. import variant_export as V
from .http import ApiError
from .security import require_permission

can_schedule = require_permission("dump_sched:manage")


def _who(user: dict) -> str:
    return str(user.get("username") or user.get("email") or user.get("id") or "unknown")[:100]


def _is_admin(user: dict) -> bool:
    return "admin:manage" in (user.get("permissions") or [])


def _api(fn):
    @functools.wraps(fn)
    def wrap(*a, **kw):
        try:
            return fn(*a, **kw)
        except V.ExportError as e:
            raise ApiError(e.status, e.message) from None
        except ApiError:
            raise
        except Exception as e:  # noqa: BLE001
            V.log.exception("[variant-export] %s failed", fn.__name__)
            raise ApiError(getattr(e, "status_code", 500), f"Export: {str(getattr(e, 'detail', '') or e or type(e).__name__).splitlines()[0][:300]}") from None
    return wrap


def _csv(name: str, chunks) -> StreamingResponse:
    return StreamingResponse(chunks, media_type="text/csv", headers={"Content-Disposition": f'attachment; filename="{name}"'})


def _safe(s) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", str(s)).strip("_") or "LIST"


def _int(v) -> int:
    try:
        return int(v)
    except (TypeError, ValueError):
        raise ApiError(400, "Invalid list id") from None


def make_router(p: V.Profile, mod: str) -> APIRouter:
    """The same endpoints for each page: its own report, saved lists and permission module."""
    router = APIRouter()
    can_view = require_permission(f"{mod}:view")
    can_upload = require_permission(f"{mod}:upload")
    can_export = require_permission(f"{mod}:export")
    heads = ["ST_CD", "ARTICLE_NUMBER", "GEN_ART_NUMBER", "CLR"] if p.variants else ["ST_CD", "GEN_ART_NUMBER", "CLR"]

    def _mine(list_id: int, user: dict) -> dict:
        row = V.get_list(list_id, p)
        if row.get("CREATED_BY") != _who(user) and not _is_admin(user):
            raise ApiError(403, f"Only {row.get('CREATED_BY')} or an administrator can change this list.")
        return row

    def _listing(user: dict) -> dict:
        from . import dumps
        me, admin = _who(user), _is_admin(user)
        return {"lists": [{**r, "canEdit": admin or r.get("CREATED_BY") == me} for r in V.all_lists(p)], "view": p.view, "report": p.slug.upper(),
                "roots": dumps._dump_roots(), "maxRows": V.MAX_ROWS,
                "canSchedule": "dump_sched:manage" in (user.get("permissions") or [])}

    def _cut(k):
        return list(k[:4]) if p.variants else [k[0], k[2], k[3]]

    @router.get("")
    @_api
    def home(user: dict = Depends(can_view)):
        return _listing(user)

    @router.post("/check")
    @_api
    def check(body: dict = Body(...), user: dict = Depends(can_upload)):
        """What was read from the file, and which rows can never match (wrong article, colour, variant or store)."""
        cells = V.read_rows(body)
        keys, dup = V.parse_upload(body, p, cells)
        return {**V.summary(keys), "duplicates": dup, "ignored": V.ignored_headings(cells, p)[:30], **V.unknown(keys, p),
                "sample": [{"st": k[0], "article": k[1], "gen": k[2], "clr": k[3]} for k in keys[:5]]}

    @router.post("/download")
    @_api
    def download(body: dict = Body(...), user: dict = Depends(can_export)):
        """{listId} or {file_b64, file_name} / {paste}, plus date: yesterday | last_month | YYYY-MM-DD."""
        as_of = V.resolve_date(body.get("date"))
        if body.get("listId") is not None:
            row = V.get_list(_int(body["listId"]), p)
            keys, name = V.list_rows(row, p), row["NAME"]
        else:
            keys, name = V.parse_upload(body, p)[0], p.slug.upper()
        n, chunks = V.run_export(keys, as_of, p)
        if not n:
            raise ApiError(404, f"No C-ART records for these {len(keys):,} row(s) as at {as_of}.")
        stem = f"{_safe(name)}_{as_of}"
        if n > V.PART_ROWS:         # more than one Excel sheet: several files in one ZIP
            res = StreamingResponse(V.zip_parts(chunks, stem), media_type="application/zip",
                                    headers={"Content-Disposition": f'attachment; filename="{stem}.zip"'})
        else:
            res = _csv(f"{stem}.csv", chunks)
        res.headers["X-Row-Count"] = str(n)
        return res

    # The table: its rows are the export's data, so it needs the export permission.
    @router.post("/table/prepare")
    @_api
    def table_prepare(body: dict = Body(...), user: dict = Depends(can_export)):
        """An upload ({file_b64, file_name} / {paste}) of the articles, plus the date."""
        cells = V.read_rows(body)
        keys, dup = V.parse_upload(body, p, cells)
        return {**X.prepare(keys, V.resolve_date(body.get("date")), p), "duplicates": dup, "ignored": V.ignored_headings(cells, p)[:30]}

    @router.get("/table/choices")
    @_api
    def table_choices(user: dict = Depends(can_export)):
        return X.choices()

    @router.post("/table/page")
    @_api
    def table_page(body: dict = Body(...), user: dict = Depends(can_export)):
        return X.page(body.get("token"), V.resolve_date(body.get("asOf")), body.get("conds"), p, _int(body.get("page") or 1),
                      _int(body.get("limit") or 100), body.get("sort"), bool(body.get("desc")))

    @router.post("/table/values")
    @_api
    def table_values(body: dict = Body(...), user: dict = Depends(can_export)):
        return X.values(body.get("token"), V.resolve_date(body.get("asOf")), body.get("column"), body.get("conds"), p)

    @router.post("/table/export")
    @_api
    def table_export(body: dict = Body(...), user: dict = Depends(can_export)):
        """The filtered rows: CSV (one workbook per 10 lakh rows, in a ZIP) or, when small enough, Excel."""
        as_of = V.resolve_date(body.get("asOf"))
        kind, a, chunks = X.export(body.get("token"), as_of, body.get("conds"), p, "xlsx" if body.get("format") == "xlsx" else "csv")
        if kind == "xlsx":
            return a
        stem = f"{V.file_stem(p)}_{as_of}"
        if a > V.PART_ROWS:
            return StreamingResponse(V.zip_parts(chunks, stem), media_type="application/zip",
                                     headers={"Content-Disposition": f'attachment; filename="{stem}.zip"'})
        return _csv(f"{stem}.csv", chunks)

    @router.post("/lists", dependencies=[Depends(can_schedule)])
    @_api
    def create(body: dict = Body(...), user: dict = Depends(can_upload)):
        """{name, file_b64, file_name | paste, schedule: {...}} - the list and its schedule, or neither."""
        sch = body.get("schedule")
        if not isinstance(sch, dict):
            raise ApiError(400, "A schedule is required.")
        V.check_folder(sch.get("base"))
        keys, _dup = V.parse_upload(body, p)
        list_id = V.create_list(body.get("name"), body.get("file_name"), keys, _who(user), p)
        try:
            V.save_schedule(user, V.get_list(list_id, p), sch, p)
        except BaseException:
            V.delete_list(list_id, p)
            raise
        return _listing(user)

    @router.put("/lists/{lid}/file")
    @_api
    def replace(lid: str, body: dict = Body(...), user: dict = Depends(can_upload)):
        row = _mine(_int(lid), user)
        V.replace_rows(row, body.get("file_name"), V.parse_upload(body, p)[0], _who(user), p)
        return _listing(user)

    @router.put("/lists/{lid}/schedule", dependencies=[Depends(can_schedule)])
    @_api
    def set_schedule(lid: str, body: dict = Body(...), user: dict = Depends(can_upload)):
        V.save_schedule(user, _mine(_int(lid), user), body, p)
        return _listing(user)

    @router.delete("/lists/{lid}", dependencies=[Depends(can_schedule)])
    @_api
    def delete(lid: str, user: dict = Depends(can_upload)):
        row = _mine(_int(lid), user)
        V.remove_schedule(user, row["LIST_ID"], p)      # first: a job without its list would fail every day
        V.delete_list(row["LIST_ID"], p)
        return _listing(user)

    @router.get("/lists/{lid}/rows")
    @_api
    def rows(lid: str, user: dict = Depends(can_view)):
        """The uploaded list itself, as a CSV that can be edited and uploaded again."""
        row = V.get_list(_int(lid), p)
        f = io.StringIO()
        w = csv.writer(f)
        keys = V.list_rows(row, p)
        more = V.summary(keys)["filters"]
        w.writerow(heads + more)
        w.writerows([["" if c is None else c for c in _cut(k) + [dict(k[4]).get(m) for m in more if len(k) > 4]] for k in keys])
        return Response(f.getvalue(), media_type="text/csv", headers={"Content-Disposition": f'attachment; filename="{_safe(row["NAME"])}_LIST.csv"'})

    return router


router = make_router(V.VAR, "sfwg_mis_var_export")
gen_router = make_router(V.GEN, "sfwg_mis_gen_export")
