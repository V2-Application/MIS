"""/api/custom-reports/* - the Custom Report Builder (wizard, catalogue, key map, monitoring).

Permission module `custom_report` (scripts/rbac_page_actions.py; admin only to start, 17-Dec-2026 owner):
    view     the page: reports with their health, versions, audit, catalogue and key map (read)
    manage   build: new report, save draft, key suggestions, Validate (runs read-only checks)
    publish  publish a validated report (creates / replaces its view; output TABLE registers a Report Snapshot)
    delete   remove a report (soft; its view and table are kept)
    admin    the catalogue and the key map: add / edit datasets and relationships, Verify

The page never sends SQL: it sends the model, the server generates and checks the SQL (app/custom_report).
"""
from __future__ import annotations

import functools

from fastapi import APIRouter, Body, Depends, Request

from ..custom_report import CrError
from ..custom_report import checks as K
from ..custom_report import model as M
from ..custom_report import publish as P
from ..custom_report import store as S
from ..report_snapshot import store as RS
from .http import ApiError, client_ip
from .security import require_permission

router = APIRouter()
can_view = require_permission("custom_report:view")
can_manage = require_permission("custom_report:manage")
can_publish = require_permission("custom_report:publish")
can_delete = require_permission("custom_report:delete")
can_admin = require_permission("custom_report:admin")


def _who(user: dict) -> str:
    return str(user.get("username") or user.get("email") or user.get("id") or "unknown")[:100]


def _api(fn):
    @functools.wraps(fn)
    def wrap(*a, **kw):
        try:
            return fn(*a, **kw)
        except CrError as e:
            raise ApiError(e.status, e.message) from None
        except ApiError:
            raise
        except Exception as e:  # noqa: BLE001
            S.log.exception("[custom-report] %s failed", fn.__name__)
            raise ApiError(500, f"Custom Report Builder: {str(e).splitlines()[0][:300] if str(e) else type(e).__name__}") from None
    return wrap


def _int(v, what="id") -> int:
    try:
        return int(v)
    except (TypeError, ValueError):
        raise ApiError(400, f"Invalid {what}") from None


# ── reports + monitoring ─────────────────────────────────────────────────────────────────────────
@router.get("/reports")
@_api
def list_reports(user: dict = Depends(can_view)):
    reps = S.reports()
    snaps = {int(s["REPORT_ID"]): s for s in RS.list_reports()} if any(r.get("SNAPSHOT_REPORT_ID") for r in reps) else {}
    cache: dict = {}
    for r in reps:
        r["HEALTH"] = P.health(r, snaps, cache)
    return {"reports": reps}


@router.get("/reports/{rid}")
@_api
def get_report(rid: str, user: dict = Depends(can_view)):
    r = S.report(_int(rid))
    return {"report": r, "versions": S.versions(_int(rid)), "audit": S.audit_trail("REPORT", _int(rid))}


@router.get("/reports/{rid}/versions/{ver}")
@_api
def get_version(rid: str, ver: str, user: dict = Depends(can_view)):
    return {"version": S.version(_int(rid), _int(ver, "version"))}


@router.post("/reports")
@_api
def create(request: Request, body: dict = Body(...), user: dict = Depends(can_manage)):
    return {"report": S.save_draft(body, _who(user), client_ip(request))}


@router.put("/reports/{rid}")
@_api
def save(rid: str, request: Request, body: dict = Body(...), user: dict = Depends(can_manage)):
    return {"report": S.save_draft(body, _who(user), client_ip(request), _int(rid))}


@router.post("/reports/{rid}/validate")
@_api
def validate(rid: str, body: dict = Body(default={}), user: dict = Depends(can_manage)):
    """Validate the SAVED draft (the page saves first), so what is validated is what gets published.
    {quick: true} = static checks + compile only (the slow join checks and preview are skipped)."""
    r = S.report(_int(rid))
    return K.validate(r.get("DRAFT_MODEL") or {}, _who(user), _int(rid), quick=bool((body or {}).get("quick")))


@router.post("/check")
@_api
def check_static(body: dict = Body(...), user: dict = Depends(can_manage)):
    """Static checks only (no Snowflake query beyond column metadata) - the wizard calls it on every Next."""
    m = M.normalise(body.get("model"))
    meta = S.meta_for([m["base"]["dataset"]] + [j["dataset"] for j in m["joins"]])
    return {"issues": M.validate(m, meta)}


@router.post("/reports/{rid}/publish")
@_api
def publish(rid: str, request: Request, body: dict = Body(...), user: dict = Depends(can_publish)):
    """{validationId, acks: {code: reason}, note, loadMode, retentionDays}"""
    return P.publish(_int(rid), body, _who(user), client_ip(request))


@router.post("/reports/{rid}/restore")
@_api
def restore(rid: str, request: Request, body: dict = Body(...), user: dict = Depends(can_manage)):
    return {"report": P.restore(_int(rid), _int(body.get("version"), "version"), _who(user), client_ip(request))}


@router.delete("/reports/{rid}")
@_api
def delete(rid: str, request: Request, user: dict = Depends(can_delete)):
    r = S.delete_report(_int(rid), _who(user), client_ip(request))
    note = None
    if r.get("SNAPSHOT_REPORT_ID"):
        try:
            RS.set_active(int(r["SNAPSHOT_REPORT_ID"]), False, _who(user), client_ip(request))
            note = "its daily copy was paused in Report Snapshots"
        except CrError:
            pass
    return {"ok": True, "note": note}


# ── catalogue (read for builders, write for admin) ───────────────────────────────────────────────
@router.get("/datasets")
@_api
def datasets(request: Request, user: dict = Depends(can_view)):
    return {"datasets": S.datasets(include_inactive=request.query_params.get("all") == "1")}


@router.get("/datasets/{ds}/columns")
@_api
def dataset_columns(ds: str, user: dict = Depends(can_view)):
    d = S.dataset(_int(ds))
    return {"dataset": d, "columns": S.columns_of(d)}


@router.post("/suggest-keys")
@_api
def suggest_keys(body: dict = Body(...), user: dict = Depends(can_manage)):
    """{model, dataset} -> key suggestions for joining `dataset` to the model's datasets."""
    m = M.normalise(body.get("model"))
    new = _int(body.get("dataset"), "dataset")
    meta = S.meta_for([m["base"]["dataset"], new] + [j["dataset"] for j in m["joins"]])
    return {"suggestions": S.suggest_keys(m, meta, new)}


@router.get("/objects")
@_api
def objects(request: Request, user: dict = Depends(can_admin)):
    return {"objects": S.search_objects(request.query_params.get("q") or "")}


@router.get("/objects/columns")
@_api
def object_columns(request: Request, user: dict = Depends(can_admin)):
    q = request.query_params
    from ..report_snapshot import sqlguard as G
    obj = {"OBJ_DATABASE": G.database(q.get("database") or "V2RETAIL"), "OBJ_SCHEMA": G.ident(q.get("schema"), "Schema"),
           "OBJ_NAME": G.ident(q.get("name"), "Object name")}
    return {"columns": S.columns_of(obj)}


@router.post("/datasets")
@_api
def add_dataset(request: Request, body: dict = Body(...), user: dict = Depends(can_admin)):
    d = S.save_dataset(body, _who(user), client_ip(request))
    return {"dataset": d, "linked": S.link_masters(d["DATASET_ID"], _who(user), client_ip(request))}


@router.put("/datasets/{ds}")
@_api
def edit_dataset(ds: str, request: Request, body: dict = Body(...), user: dict = Depends(can_admin)):
    d = S.save_dataset(body, _who(user), client_ip(request), _int(ds))
    return {"dataset": d, "linked": S.link_masters(d["DATASET_ID"], _who(user), client_ip(request))}


@router.post("/datasets/{ds}/verify")
@_api
def verify_dataset(ds: str, request: Request, user: dict = Depends(can_admin)):
    out = K.verify_dataset(_int(ds))
    S.audit("DATASET", _int(ds), "VERIFY", _who(user), client_ip(request), out)
    return out


@router.get("/relationships")
@_api
def relationships(request: Request, user: dict = Depends(can_view)):
    return {"relationships": S.relationships(include_inactive=request.query_params.get("all") == "1")}


@router.post("/relationships")
@_api
def add_relationship(request: Request, body: dict = Body(...), user: dict = Depends(can_admin)):
    return {"relationship": S.save_relationship(body, _who(user), client_ip(request))}


@router.put("/relationships/{rel}")
@_api
def edit_relationship(rel: str, request: Request, body: dict = Body(...), user: dict = Depends(can_admin)):
    return {"relationship": S.save_relationship(body, _who(user), client_ip(request), _int(rel))}


@router.post("/relationships/{rel}/verify")
@_api
def verify_relationship(rel: str, request: Request, user: dict = Depends(can_admin)):
    out = K.verify_relationship(_int(rel))
    S.audit("RELATIONSHIP", _int(rel), "VERIFY", _who(user), client_ip(request), out)
    return out
