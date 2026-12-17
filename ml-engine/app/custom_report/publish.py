"""Publish a custom report: its view in V2RETAIL.REPORTING, a new version, and (output TABLE) its daily copy
registered in Report Snapshots.

Rules (server-side, the page is not trusted):
  * the draft must have a validation run for EXACTLY its current model (same hash) with no errors;
  * every warning of that run must be acknowledged with a reason (stored with the version);
  * the view name V_CR_<NAME> must not belong to another report or be an object this page did not make.
The view is CREATE OR REPLACE ... COPY GRANTS: atomic, readers never see it missing, grants are kept.
Republishing only replaces the view; its Report Snapshot (if any) picks the new columns up at its next run
(it drops and recreates its table on a column change).
"""
from __future__ import annotations

from .. import sfdb
from ..report_snapshot import sqlguard as G
from ..report_snapshot import store as RS
from . import CrError
from . import compiler as C
from . import model as M
from . import store as S

VIEW_DB, VIEW_SCHEMA = "V2RETAIL", "REPORTING"


def publish(rid: int, body: dict, user: str, ip=None) -> dict:
    r = S.report(rid)
    mdl = M.normalise(r.get("DRAFT_MODEL"))
    mh = M.model_hash(mdl)
    vid = body.get("validationId")
    if not vid:
        raise CrError(400, "Validate the report first.")
    v = S.validation(int(vid))
    if v["MODEL_HASH"] != mh or (v.get("REPORT_ID") is not None and int(v["REPORT_ID"]) != int(rid)):
        raise CrError(409, "The report changed after it was validated - validate it again.")
    if not v["OK"]:
        raise CrError(400, "The last validation has errors - fix them and validate again.")
    acks = body.get("acks") if isinstance(body.get("acks"), dict) else {}
    warns = [i for i in v["CHECKS"] if i["severity"] == "WARNING"]
    missing = [w["code"] for w in warns if len(str(acks.get(w["code"]) or "").strip()) < 5]
    if missing:
        raise CrError(400, "Acknowledge each warning with a short reason (at least 5 characters): " + ", ".join(sorted(set(missing))))

    # the catalogue may have changed since validation: compile from current metadata, re-check statically
    meta = S.meta_for([mdl["base"]["dataset"]] + [j["dataset"] for j in mdl["joins"]])
    errs = M.errors(M.validate(mdl, meta))
    if errs:
        raise CrError(409, "The catalogue changed since validation: " + errs[0]["message"] + " Validate again.")
    sql = G.view_body(C.compile_sql(mdl, meta))

    view = r.get("VIEW_NAME") or C.view_name_for(r["REPORT_NAME"])
    view = G.ident(view, "View name")
    other = S.view_owner(view, rid)
    if other:
        raise CrError(409, f"View {view} already belongs to custom report '{other['REPORT_NAME']}'. Rename this report.")
    if not r.get("VIEW_NAME") and RS.object_type(VIEW_DB, VIEW_SCHEMA, view):
        raise CrError(409, f"{VIEW_DB}.{VIEW_SCHEMA}.{view} already exists and was not made by this page. Rename this report.")
    G.writable(VIEW_DB, VIEW_SCHEMA, "A custom report view")
    sfdb.execute(f"CREATE OR REPLACE VIEW {G.fqn(VIEW_DB, VIEW_SCHEMA, view)} COPY GRANTS AS\n{sql}", warehouse=sfdb.READ_WH)

    ack_list = [{"code": w["code"], "message": w["message"], "reason": str(acks.get(w["code"])).strip()[:500]} for w in warns]
    ver = S.add_version(rid, mdl, sql, int(vid), ack_list, body.get("note") or "", user)

    snap_id = r.get("SNAPSHOT_REPORT_ID")
    snap_note = None
    if r["OUTPUT_TYPE"] == "TABLE":
        if snap_id:
            try:
                rep = RS.get_report(int(snap_id), with_ddl=False)
                if not rep.get("IS_ACTIVE"):
                    RS.set_active(int(snap_id), True, user, ip)
                snap_note = f"daily table {rep['TARGET_TABLE']} picks the new definition up at its next run"
            except CrError:
                snap_id = None
        if not snap_id:
            mode = str(body.get("loadMode") or "FULL_REFRESH").upper()
            rep = RS.create_report({
                "REPORT_NAME": f"CR {r['REPORT_NAME']}"[:120], "CATEGORY": "Custom reports",
                "DESCRIPTION": f"Custom Report Builder: {r['REPORT_NAME']}", "VIEW_MODE": "EXISTING",
                "VIEW_DATABASE": VIEW_DB, "VIEW_SCHEMA": VIEW_SCHEMA, "VIEW_NAME": view,
                "TARGET_DATABASE": VIEW_DB, "TARGET_SCHEMA": VIEW_SCHEMA, "TARGET_TABLE": "T_" + view[2:],
                "LOAD_MODE": mode, "RETENTION_DAYS": int(body.get("retentionDays") or 0) if mode == "DAILY_SNAPSHOT" else 0,
                "IS_ACTIVE": True}, user, ip)
            snap_id = int(rep["REPORT_ID"])
            snap_note = f"registered in Report Snapshots as '{rep['REPORT_NAME']}' -> {rep['TARGET_TABLE']}; set its time there"
    elif snap_id:
        try:
            if RS.get_report(int(snap_id), with_ddl=False).get("IS_ACTIVE"):
                RS.set_active(int(snap_id), False, user, ip)
            snap_note = "output is VIEW now: its daily copy in Report Snapshots was paused (the table is kept)"
        except CrError:
            snap_id = None

    S.mark_published(rid, view, ver, snap_id, user)
    S.audit("REPORT", rid, "PUBLISH", user, ip, {"version": ver, "view": view, "validationId": vid, "acks": ack_list,
                                                  "snapshot": snap_id})
    return {"report": S.report(rid), "version": ver, "view": f"{VIEW_DB}.{VIEW_SCHEMA}.{view}", "snapshotNote": snap_note}


def restore(rid: int, ver: int, user: str, ip=None) -> dict:
    """Load an older version's model into the draft; it is validated and published again like any edit."""
    old = S.version(rid, ver)
    r = S.report(rid)
    out = S.save_draft({"REPORT_NAME": r["REPORT_NAME"], "CATEGORY": r.get("CATEGORY"), "DESCRIPTION": r.get("DESCRIPTION"),
                        "OUTPUT_TYPE": r["OUTPUT_TYPE"], "model": old["MODEL"]}, user, ip, rid)
    S.audit("REPORT", rid, "RESTORE_DRAFT", user, ip, {"fromVersion": int(ver)})
    return out


def health(r: dict, snaps: dict, cache: dict | None = None) -> dict:
    """Monitoring for the list: the published model's columns still exist, sources refreshed, last copy ok."""
    out = {"state": "DRAFT" if r["STATUS"] != "PUBLISHED" else "OK", "notes": []}
    if r["STATUS"] != "PUBLISHED":
        return out
    try:
        v = S.version(int(r["REPORT_ID"]), int(r["PUBLISHED_VERSION"]))
        mdl = v["MODEL"]
        meta = S.meta_for([mdl["base"]["dataset"]] + [j["dataset"] for j in mdl["joins"]], cache)
        errs = M.errors(M.validate(M.normalise(mdl), meta))
        if errs:
            out["state"] = "FAIL"
            out["notes"].append("source changed: " + errs[0]["message"])
    except CrError as e:
        out["state"], out["notes"] = "FAIL", [e.message]
    s = snaps.get(int(r["SNAPSHOT_REPORT_ID"])) if r.get("SNAPSHOT_REPORT_ID") else None
    if s:
        out["table"] = {"name": s.get("TARGET_TABLE"), "status": s.get("LAST_STATUS"), "rows": s.get("LAST_ROWS"),
                        "at": s.get("LAST_START"), "error": s.get("LAST_ERROR"), "active": s.get("IS_ACTIVE")}
        if s.get("LAST_STATUS") == "FAILED":
            out["state"] = "FAIL"
            out["notes"].append("last daily copy failed")
        elif not s.get("LAST_STATUS"):
            out["notes"].append("daily copy not run yet")
    return out
