"""/api/v2pulse/* - the V2Pulse module's API. Mounted by app/main.py only when FEATURE_V2PULSE is on.

Access: every route needs v2pulse:view (403 otherwise); the /admin routes need v2pulse:admin.
Hidden catalogue rows (a dataset / master not 'live', a dashboard not 'published') are visible to
admins only, as in V2Pulse.
"""
import json
import re
from urllib.parse import quote

from fastapi import APIRouter, Depends
from fastapi.responses import Response
from pydantic import BaseModel, Field

from ..api.http import ApiError
from ..api.security import has_permission, require_permission
from . import bi_query, export, masters_query, store
from .links import EXTERNAL_BASE

router = APIRouter()
VIEW = require_permission("v2pulse:view")
ADMIN = require_permission("v2pulse:admin")

SECTIONS = ("reports", "masters")
TREE_ID = re.compile(r"^(central|dept:[A-Z_]+|custom:[a-z0-9_-]{1,60})$")
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
MCODE = re.compile(r"^[a-z0-9][a-z0-9_.-]{1,79}$")
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def _is_admin(user: dict) -> bool:
    return has_permission(user, "v2pulse:admin")


def _who(user: dict) -> str:
    return str(user.get("username") or user.get("email") or user.get("id"))


def _section(s: str) -> str:
    if s not in SECTIONS:
        raise ApiError(422, "section must be reports or masters")
    return s


def _download(data: bytes, name: str) -> Response:
    safe = re.sub(r"[^A-Za-z0-9 ._-]", "_", name)[:120] or "export.xlsx"
    return Response(content=data, media_type=XLSX, headers={
        "Content-Disposition": f"attachment; filename=\"{safe}\"; filename*=UTF-8''{quote(safe)}"})


# ── config / library ─────────────────────────────────────────────────────────────────────────────
@router.get("/config")
def config(user: dict = Depends(VIEW)):
    return {"external_base": EXTERNAL_BASE, "is_admin": _is_admin(user)}


@router.get("/trees")
def trees(section: str = "reports", user: dict = Depends(VIEW)):
    return {"data": store.trees(_section(section))}


@router.get("/tree")
def tree(section: str = "reports", tree: str = "central", user: dict = Depends(VIEW)):
    if not TREE_ID.match(tree):
        raise ApiError(422, "Unknown tree.")
    t = store.tree(_section(section), tree)
    if not _is_admin(user):
        t = {**t, "items": [i for i in t["items"] if i["status"] in ("live", "published")]}
    return {"data": t}


@router.get("/search")
def search(q: str = "", user: dict = Depends(VIEW)):
    return {"data": store.search(q[:100])}


# ── dynamic reports (dashboards) ─────────────────────────────────────────────────────────────────
def _dashboard_and_dataset(rid: str, user: dict) -> tuple[dict, dict]:
    if not UUID.match(rid or ""):
        raise ApiError(404, "Report not found.")
    r = store.dashboard(rid)
    if not r or (r.get("status") != "published" and not _is_admin(user)):
        raise ApiError(404, "Report not found.")
    d = store.dataset(r["dataset_code"])
    if not d or (d.get("status") != "live" and not _is_admin(user)):
        raise ApiError(404, "Report not found.")
    return r, d


@router.get("/dashboards/{rid}")
def dashboard(rid: str, user: dict = Depends(VIEW)):
    r, d = _dashboard_and_dataset(rid, user)
    try:
        store.touch_recent(user["id"], "dashboard", rid, r["name"])
    except Exception:  # noqa: BLE001 - the recent list is a convenience, never a reason to fail the page
        pass
    return {"data": {"id": r["id"], "name": r["name"], "description": r.get("description") or "",
                     "category": r.get("category") or "", "status": r.get("status"),
                     "definition": r["definition"], "dataset": bi_query.shape_dataset(d),
                     "updated_at": r.get("source_updated_at") or r.get("updated_at")}}


class QueryIn(bi_query.Query):
    report: str = Field(min_length=36, max_length=36)   # the dashboard the query belongs to


@router.post("/query")
def query(body: QueryIn, user: dict = Depends(VIEW)):
    """Run one visual's query. The dataset must be the report's own, so a caller cannot reach a
    dataset through a report they may not open."""
    r, d = _dashboard_and_dataset(body.report, user)
    if body.dataset != d["code"]:
        raise ApiError(422, "This report does not use that dataset.")
    q = bi_query.Query(**body.model_dump(exclude={"report"}))
    return {"data": bi_query.run_query(d, q)}


@router.get("/dashboards/{rid}/values")
def values(rid: str, dim: str, q: str = "", user: dict = Depends(VIEW)):
    _r, d = _dashboard_and_dataset(rid, user)
    return {"data": bi_query.values(d, dim, q[:100])}


class VisualExportIn(BaseModel):
    query: bi_query.Query
    title: str = Field("", max_length=200)
    note: str = Field("", max_length=500)


@router.post("/dashboards/{rid}/export")
def export_visual(rid: str, body: VisualExportIn, user: dict = Depends(VIEW)):
    r, d = _dashboard_and_dataset(rid, user)
    if body.query.dataset != d["code"]:
        raise ApiError(422, "This report does not use that dataset.")
    q = body.query.model_copy(update={"limit": bi_query.MAX_ROWS})
    res = bi_query.run_query(d, q)
    data = export.visual_xlsx(body.title, r["name"], res["columns"], res["rows"],
                              {m["key"]: m for m in d["measures"]}, body.note)
    return _download(data, f"{r['name']} - {body.title or 'table'}.xlsx")


# ── masters ──────────────────────────────────────────────────────────────────────────────────────
def _master(code: str, user: dict) -> dict:
    if not MCODE.match(code or ""):
        raise ApiError(404, "Master not found.")
    m = store.master(code)
    if not m or (m.get("status") != "live" and not _is_admin(user)):
        raise ApiError(404, "Master not found.")
    return m


@router.get("/masters/{code}")
def master(code: str, user: dict = Depends(VIEW)):
    m = _master(code, user)
    try:
        store.touch_recent(user["id"], "master", code, m["name"])
    except Exception:  # noqa: BLE001
        pass
    out = {k: m.get(k) for k in ("code", "name", "description", "layer", "owner_dept", "steward_name",
                                 "refresh_note", "status", "row_count", "default_sort")}
    out["columns"] = [{k: c.get(k) for k in ("name", "label", "type", "key", "searchable", "filterable", "hidden", "group")}
                      for c in masters_query.cols(m)]
    out["tags"] = m.get("tags") or []
    out["profiled_at"] = m.get("profiled_at")
    out["updated_at"] = m.get("source_updated_at") or m.get("updated_at")
    return {"data": out}


@router.get("/masters/{code}/rows")
def master_rows(code: str, q: str = "", filters: str = "", sort: str = "", dir: str = "asc", page: int = 1,
                size: int = 100, user: dict = Depends(VIEW)):
    m = _master(code, user)
    fl = masters_query.parse_filters(filters, m)
    return masters_query.rows(m, q[:200], fl, sort, dir, page, size)


@router.get("/masters/{code}/values")
def master_values(code: str, column: str, q: str = "", filters: str = "", user: dict = Depends(VIEW)):
    m = _master(code, user)
    fl = masters_query.parse_filters(filters, m)
    return {"data": masters_query.values(m, column, q[:100], fl)}


@router.get("/masters/{code}/export")
def master_export(code: str, q: str = "", filters: str = "", sort: str = "", dir: str = "asc", columns: str = "",
                  user: dict = Depends(VIEW)):
    m = _master(code, user)
    fl = masters_query.parse_filters(filters, m)
    wanted = [c for c in columns.split(",") if c][:400]
    cols, rows = masters_query.export_rows(m, q[:200], fl, sort, dir, wanted)
    return _download(export.master_xlsx(m, cols, rows), f"{code}.xlsx")


class ViewIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    state: dict


@router.get("/masters/{code}/views")
def master_views(code: str, user: dict = Depends(VIEW)):
    _master(code, user)
    return {"data": store.master_views(user["id"], code)}


@router.post("/masters/{code}/views")
def save_master_view(code: str, body: ViewIn, user: dict = Depends(VIEW)):
    _master(code, user)
    if len(json.dumps(body.state)) > 15000:
        raise ApiError(422, "That view is too large to save.")
    return {"data": {"id": store.save_master_view(user["id"], code, body.name.strip(), body.state)}}


@router.delete("/masters/{code}/views/{vid}")
def delete_master_view(code: str, vid: str, user: dict = Depends(VIEW)):
    if not UUID.match(vid or ""):
        raise ApiError(404, "View not found.")
    store.delete_master_view(user["id"], code, vid)
    return {"ok": True}


# ── favourites / recent ──────────────────────────────────────────────────────────────────────────
class FavIn(BaseModel):
    kind: str = Field(pattern=r"^(dashboard|master|report)$")
    ref: str = Field(min_length=1, max_length=120)
    title: str = Field("", max_length=300)


@router.get("/me/favorites")
def favorites(user: dict = Depends(VIEW)):
    return {"data": store.favorites(user["id"])}


@router.post("/me/favorites")
def add_favorite(body: FavIn, user: dict = Depends(VIEW)):
    store.add_favorite(user["id"], body.kind, body.ref, body.title)
    return {"ok": True}


@router.delete("/me/favorites/{kind}/{ref}")
def remove_favorite(kind: str, ref: str, user: dict = Depends(VIEW)):
    if kind not in store.FAV_KINDS:
        raise ApiError(422, "Unknown kind.")
    store.remove_favorite(user["id"], kind, ref)
    return {"ok": True}


@router.get("/me/recent")
def recent(user: dict = Depends(VIEW)):
    return {"data": store.recent(user["id"])}


# ── admin (v2pulse:admin): folders, filing, hide / show ──────────────────────────────────────────
@router.get("/admin/summary")
def admin_summary(user: dict = Depends(ADMIN)):
    return {"data": store.admin_summary()}


@router.get("/admin/dashboards")
def admin_dashboards(q: str = "", user: dict = Depends(ADMIN)):
    return {"data": store.list_dashboards(q[:100])}


@router.get("/admin/masters")
def admin_masters(q: str = "", user: dict = Depends(ADMIN)):
    return {"data": store.list_masters(q[:100])}


class FolderIn(BaseModel):
    section: str = Field(pattern=r"^(reports|masters)$")
    tree: str = Field(max_length=80)
    parent_id: str | None = None
    name: str = Field(min_length=1, max_length=200)


@router.post("/admin/folders")
def create_folder(body: FolderIn, user: dict = Depends(ADMIN)):
    if not TREE_ID.match(body.tree):
        raise ApiError(422, "Unknown tree.")
    if body.parent_id:
        p = store.folder(body.parent_id) if UUID.match(body.parent_id) else None
        if not p or p["section"] != body.section or p["tree"] != body.tree:
            raise ApiError(422, "Parent folder not found in that tree.")
    return {"data": {"id": store.create_folder(body.section, body.tree, body.parent_id, body.name.strip(), _who(user))}}


class RenameIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)


@router.put("/admin/folders/{fid}")
def rename_folder(fid: str, body: RenameIn, user: dict = Depends(ADMIN)):
    if not UUID.match(fid or "") or not store.folder(fid):
        raise ApiError(404, "Folder not found.")
    store.rename_folder(fid, body.name.strip(), _who(user))
    return {"ok": True}


@router.delete("/admin/folders/{fid}")
def delete_folder(fid: str, user: dict = Depends(ADMIN)):
    if not UUID.match(fid or ""):
        raise ApiError(404, "Folder not found.")
    return {"data": {"deleted_folders": store.delete_folder(fid)}}


class ItemIn(BaseModel):
    kind: str = Field(pattern=r"^(dashboard|master|link)$")
    ref: str = Field("", max_length=2000)    # dashboard id | master code | http(s) URL
    title: str = Field("", max_length=300)


@router.post("/admin/folders/{fid}/items")
def add_item(fid: str, body: ItemIn, user: dict = Depends(ADMIN)):
    if not UUID.match(fid or "") or not store.folder(fid):
        raise ApiError(404, "Folder not found.")
    title = body.title.strip() or None
    if body.kind == "dashboard":
        r = store.dashboard(body.ref) if UUID.match(body.ref) else None
        if not r:
            raise ApiError(422, "Report not found.")
        # filed as a plain link to the dashboard: it opens in the module like an imported one
        iid = store.add_item(fid, "link", None, "/reports/dynamic/" + body.ref, title or r["name"], _who(user))
    elif body.kind == "master":
        if not MCODE.match(body.ref) or not store.master(body.ref):
            raise ApiError(422, "Master not found.")
        iid = store.add_item(fid, "master", body.ref, None, title, _who(user))
    else:
        if not re.match(r"^https?://[^\s]+$", body.ref):
            raise ApiError(422, "A link must be an http(s) address.")
        iid = store.add_item(fid, "link", None, body.ref, title or body.ref, _who(user))
    return {"data": {"id": iid}}


@router.delete("/admin/items/{iid}")
def delete_item(iid: str, user: dict = Depends(ADMIN)):
    if not UUID.match(iid or ""):
        raise ApiError(404, "Entry not found.")
    store.delete_item(iid)
    return {"ok": True}


class StatusIn(BaseModel):
    status: str


@router.put("/admin/dashboards/{rid}/status")
def dashboard_status(rid: str, body: StatusIn, user: dict = Depends(ADMIN)):
    if body.status not in ("published", "draft") or not UUID.match(rid or ""):
        raise ApiError(422, "status must be published or draft")
    if not store.set_status("DASHBOARD", "id", rid, body.status, _who(user)):
        raise ApiError(404, "Report not found.")
    return {"ok": True}


@router.put("/admin/masters/{code}/status")
def master_status(code: str, body: StatusIn, user: dict = Depends(ADMIN)):
    if body.status not in ("live", "deprecated") or not MCODE.match(code or ""):
        raise ApiError(422, "status must be live or deprecated")
    if not store.set_status("MASTER", "code", code, body.status, _who(user)):
        raise ApiError(404, "Master not found.")
    return {"ok": True}


@router.post("/admin/cache/clear")
def clear_cache(user: dict = Depends(ADMIN)):
    store.invalidate()
    bi_query._RESULTS.invalidate("")
    masters_query._RESULTS.invalidate("")
    return {"ok": True}
