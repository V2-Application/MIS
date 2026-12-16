"""/api/variant-export/* - the Variant Art Export page (logic: app/variant_export.py).

Its own permissions in Role Management:
    sfwg_mis_var_export:view    open the page, see the saved lists
    sfwg_mis_var_export:upload  check a file, save / replace / delete a list
    sfwg_mis_var_export:export  download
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

from .. import variant_export as V
from .http import ApiError
from .security import require_permission

router = APIRouter()
can_view = require_permission("sfwg_mis_var_export:view")
can_upload = require_permission("sfwg_mis_var_export:upload")
can_export = require_permission("sfwg_mis_var_export:export")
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
            raise ApiError(getattr(e, "status_code", 500), f"Variant Art Export: {str(getattr(e, 'detail', '') or e or type(e).__name__).splitlines()[0][:300]}") from None
    return wrap


def _mine(list_id: int, user: dict) -> dict:
    row = V.get_list(list_id)
    if row.get("CREATED_BY") != _who(user) and not _is_admin(user):
        raise ApiError(403, f"Only {row.get('CREATED_BY')} or an administrator can change this list.")
    return row


def _listing(user: dict) -> dict:
    from . import dumps
    me, admin = _who(user), _is_admin(user)
    return {"lists": [{**r, "canEdit": admin or r.get("CREATED_BY") == me} for r in V.all_lists()], "view": V.VIEW, "roots": dumps._dump_roots(),
            "maxRows": V.MAX_ROWS, "canSchedule": "dump_sched:manage" in (user.get("permissions") or [])}


def _csv(name: str, chunks) -> StreamingResponse:
    return StreamingResponse(chunks, media_type="text/csv", headers={"Content-Disposition": f'attachment; filename="{name}"'})


def _safe(s) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", str(s)).strip("_") or "LIST"


@router.get("")
@_api
def home(user: dict = Depends(can_view)):
    return _listing(user)


@router.post("/check")
@_api
def check(body: dict = Body(...), user: dict = Depends(can_upload)):
    """What was read from the file, and which rows can never match (wrong article, colour, variant or store)."""
    keys, dup = V.parse_upload(body)
    return {**V.summary(keys), "duplicates": dup, **V.unknown(keys),
            "sample": [{"st": k[0], "article": k[1], "gen": k[2], "clr": k[3]} for k in keys[:5]]}


@router.post("/download")
@_api
def download(body: dict = Body(...), user: dict = Depends(can_export)):
    """{listId} or {file_b64, file_name} / {paste}, plus date: yesterday | last_month | YYYY-MM-DD."""
    as_of = V.resolve_date(body.get("date"))
    if body.get("listId") is not None:
        row = V.get_list(_int(body["listId"]))
        keys, name = V.list_rows(row), row["NAME"]
    else:
        keys, name = V.parse_upload(body)[0], "ST-MJ-VAR-ART-RETAIL"
    n, chunks = V.run_export(keys, as_of)
    if not n:
        raise ApiError(404, f"No data for these {len(keys):,} row(s) as at {as_of}.")
    stem = f"{_safe(name)}_{as_of}"
    if n > V.PART_ROWS:         # more than one Excel sheet: several files in one ZIP
        res = StreamingResponse(V.zip_parts(chunks, stem), media_type="application/zip",
                                headers={"Content-Disposition": f'attachment; filename="{stem}.zip"'})
    else:
        res = _csv(f"{stem}.csv", chunks)
    res.headers["X-Row-Count"] = str(n)
    return res


def _int(v) -> int:
    try:
        return int(v)
    except (TypeError, ValueError):
        raise ApiError(400, "Invalid list id") from None


@router.post("/lists", dependencies=[Depends(can_schedule)])
@_api
def create(body: dict = Body(...), user: dict = Depends(can_upload)):
    """{name, file_b64, file_name | paste, schedule: {...}} - the list and its schedule, or neither."""
    sch = body.get("schedule")
    if not isinstance(sch, dict):
        raise ApiError(400, "A schedule is required.")
    V.check_folder(sch.get("base"))
    keys, _dup = V.parse_upload(body)
    list_id = V.create_list(body.get("name"), body.get("file_name"), keys, _who(user))
    try:
        V.save_schedule(user, V.get_list(list_id), sch)
    except BaseException:
        V.delete_list(list_id)
        raise
    return _listing(user)


@router.put("/lists/{lid}/file")
@_api
def replace(lid: str, body: dict = Body(...), user: dict = Depends(can_upload)):
    row = _mine(_int(lid), user)
    V.replace_rows(row, body.get("file_name"), V.parse_upload(body)[0], _who(user))
    return _listing(user)


@router.put("/lists/{lid}/schedule", dependencies=[Depends(can_schedule)])
@_api
def set_schedule(lid: str, body: dict = Body(...), user: dict = Depends(can_upload)):
    V.save_schedule(user, _mine(_int(lid), user), body)
    return _listing(user)


@router.delete("/lists/{lid}", dependencies=[Depends(can_schedule)])
@_api
def delete(lid: str, user: dict = Depends(can_upload)):
    row = _mine(_int(lid), user)
    V.remove_schedule(user, row["LIST_ID"])      # first: a job without its list would fail every day
    V.delete_list(row["LIST_ID"])
    return _listing(user)


@router.get("/lists/{lid}/rows")
@_api
def rows(lid: str, user: dict = Depends(can_view)):
    """The uploaded list itself, as a CSV that can be edited and uploaded again."""
    row = V.get_list(_int(lid))
    f = io.StringIO()
    w = csv.writer(f)
    w.writerow(["ST_CD", "ARTICLE_NUMBER", "GEN_ART_NUMBER", "CLR"])
    w.writerows([["" if c is None else c for c in k] for k in V.list_rows(row)])
    return Response(f.getvalue(), media_type="text/csv", headers={"Content-Disposition": f'attachment; filename="{_safe(row["NAME"])}_LIST.csv"'})
