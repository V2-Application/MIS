"""Home page "Today" bar (/api/home/*): data freshness + admin-kept events.
Port of mis-service/src/routes/home.js - same rules, same response bodies.

Freshness reads the MIS Monitor overview IN-PROCESS now (it used to be an HTTP call from Node
to this engine) and boils it down to one light per kind. Every signed-in user may read it.
"""
import re
import threading
import time
from datetime import date, datetime, timedelta, timezone

from fastapi import APIRouter, Body, Depends, Request

from .jsjson import JsRouter
from .http import ApiError
from .prefs import SEQ, T, TODAY_IST, execute, next_id, query
from .security import has_permission, require_auth

router = JsRouter()

KINDS = ["sale", "deadline", "holiday", "info"]


# Role Management -> Home (03-Dec-2026): add / edit / delete a Home event are three switches
# (home:manage / home:edit / home:delete). Any one of them opens the events manager.
def _can(user: dict, action: str) -> bool:
    return has_permission(user, f"home:{action}")


def _is_admin(user: dict) -> bool:
    return any(_can(user, a) for a in ("manage", "edit", "delete"))


def _caps(user: dict) -> dict:
    return {"add": _can(user, "manage"), "edit": _can(user, "edit"), "delete": _can(user, "delete")}


# ── freshness ────────────────────────────────────────────────────────────────
_FRESH_TTL_S = 5 * 60
_fresh: dict | None = None            # {"at": monotonic, "data": {...}}
_fresh_lock = threading.Lock()


def _ymd_minus(ymd: str, n: int) -> str:
    return (date.fromisoformat(ymd) - timedelta(days=n)).isoformat()


def _light(kind, days, today_ist, freshest, last_run):
    """One kind's coverage -> a single light. Today is still being billed, so check YESTERDAY."""
    y = _ymd_minus(today_ist, 1)
    yd = next((d for d in (days or []) if d.get("dt") == y), None)
    level, note = "green", "Yesterday fully loaded"
    if not yd:
        level, note = "amber", "Yesterday not scored yet"
    elif yd.get("verdict") == "MISSING":
        level, note = "red", f"Yesterday not loaded — {yd.get('why')}"
    elif yd.get("verdict") == "PARTIAL":
        level, note = "amber", f"Yesterday partly loaded — {yd.get('why')}"
    elif yd.get("verdict") == "NOT_IN_SOURCE":
        note = "No billing yesterday"
    status = (last_run or {}).get("status") or ""
    if last_run and re.search(r"fail|error", status, re.I) and level == "green":
        level, note = "amber", note + " · last load run failed"
    return {"kind": kind, "level": level, "note": note, "upTo": freshest or None,
            "lastLoadedAt": (yd or {}).get("lastLoadedAt") or (last_run or {}).get("finishedAt") or None,
            "lastRunStatus": (last_run or {}).get("status") or None}


def _load_freshness() -> dict:
    from ..routes.sf_mis_monitor import overview
    o = overview(days=7, refresh=0)
    today = o.get("todayIst")
    cov, fr, lr = o.get("coverage") or {}, o.get("freshestSoundDay") or {}, o.get("lastRuns") or {}
    return {"todayIst": today,
            "kinds": [_light(k, cov.get(k), today, fr.get(k), lr.get(k)) for k in ("sale", "stock")],
            "stale": len(o.get("staleRuns") or []),
            "checkedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")}


@router.get("/freshness")
def freshness(user: dict = Depends(require_auth)):
    global _fresh
    if _fresh and time.monotonic() - _fresh["at"] < _FRESH_TTL_S:
        return _fresh["data"]
    try:
        # One build at a time: a room full of people opening Home must not queue N overviews.
        with _fresh_lock:
            if _fresh and time.monotonic() - _fresh["at"] < _FRESH_TTL_S:
                return _fresh["data"]
            data = _load_freshness()
            _fresh = {"at": time.monotonic(), "data": data}
        return data
    except Exception as e:  # noqa: BLE001 - the bar just hides the chip; say why for devtools
        return {"unavailable": True, "error": str(e)[:200], "kinds": []}


# ── events ───────────────────────────────────────────────────────────────────
_COLS = """ID, TITLE, KIND, TO_CHAR(START_DATE, 'YYYY-MM-DD') AS START_DATE,
           TO_CHAR(END_DATE, 'YYYY-MM-DD') AS END_DATE, ROLES, CREATED_BY"""


def _to_event(r) -> dict:
    return {"id": int(r["ID"]), "title": r["TITLE"], "kind": r["KIND"], "startDate": r["START_DATE"],
            "endDate": r["END_DATE"] or None, "roles": r["ROLES"], "createdBy": r["CREATED_BY"]}


def _roles_of(csv) -> list[str]:
    return [x.strip().upper() for x in str(csv or "").split(",") if x.strip()]


@router.get("/events")
def events(request: Request, user: dict = Depends(require_auth)):
    if request.query_params.get("all") == "1":
        if not _is_admin(user):
            raise ApiError(403, "Only administrators can list every event")
        rows = query(f"SELECT {_COLS} FROM {T['HOME_EVENTS']} ORDER BY START_DATE DESC, ID DESC")
        return {"events": [_to_event(r) for r in rows], "canEdit": True, "can": _caps(user)}
    # Running now, or starting within 60 days.
    rows = query(f"""SELECT {_COLS} FROM {T['HOME_EVENTS']}
                      WHERE COALESCE(END_DATE, START_DATE) >= {TODAY_IST}
                        AND START_DATE <= DATEADD(day, 60, {TODAY_IST})
                      ORDER BY START_DATE, ID""")
    mine = {str(x).upper() for x in (user.get("roles") or [])}
    out = []
    for e in map(_to_event, rows):
        allowed = _roles_of(e["roles"])
        if not allowed or _is_admin(user) or any(x in mine for x in allowed):
            out.append(e)
    return {"events": out, "canEdit": _is_admin(user), "can": _caps(user)}


_YMD = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _validate(b: dict) -> dict:
    title = str(b.get("title") or "").strip()[:120]
    kind = b.get("kind") if b.get("kind") in KINDS else "info"
    start = str(b.get("startDate") or "")
    end = str(b["endDate"]) if b.get("endDate") else None
    if not title:
        raise ApiError(400, "Title is required")
    if not _YMD.match(start):
        raise ApiError(400, "Start date is required (YYYY-MM-DD)")
    if end and not _YMD.match(end):
        raise ApiError(400, "End date must be YYYY-MM-DD")
    if end and end < start:
        raise ApiError(400, "End date is before the start date")
    raw = b.get("roles")
    roles = [str(x).strip().upper() for x in raw] if isinstance(raw, list) else _roles_of(raw)
    roles_csv = ",".join(r for r in roles if r)[:400] or None
    return {"title": title, "kind": kind, "sd": start, "ed": end, "roles": roles_csv}


@router.post("/events")
def add_event(body: dict = Body(default={}), user: dict = Depends(require_auth)):
    if not _can(user, "manage"):
        raise ApiError(403, "Only administrators can add events")
    v = _validate(body)
    new_id = next_id(SEQ["HOME_EVENTS"])
    execute(f"""INSERT INTO {T['HOME_EVENTS']} (ID, TITLE, KIND, START_DATE, END_DATE, ROLES, CREATED_BY)
                SELECT @id, @title, @kind, TO_DATE(@sd), TO_DATE(@ed), @roles, @by""",
            {**v, "id": new_id, "by": user.get("username") or str(user.get("id"))})
    return {"ok": True, "id": new_id}


def _int(v) -> int:
    try:
        return int(str(v).strip())
    except ValueError:
        return 0


@router.put("/events/{event_id}")
def edit_event(event_id: str, body: dict = Body(default={}), user: dict = Depends(require_auth)):
    if not _can(user, "edit"):
        raise ApiError(403, "Only administrators can edit events")
    v = _validate(body)
    n = execute(f"""UPDATE {T['HOME_EVENTS']}
                       SET TITLE = @title, KIND = @kind, START_DATE = TO_DATE(@sd), END_DATE = TO_DATE(@ed),
                           ROLES = @roles, UPDATED_AT = CURRENT_TIMESTAMP()
                     WHERE ID = @id""", {**v, "id": _int(event_id)})
    if not n:
        raise ApiError(404, "Event not found")
    return {"ok": True}


@router.delete("/events/{event_id}")
def delete_event(event_id: str, user: dict = Depends(require_auth)):
    if not _can(user, "delete"):
        raise ApiError(403, "Only administrators can delete events")
    execute(f"DELETE FROM {T['HOME_EVENTS']} WHERE ID = @id", {"id": _int(event_id)})
    return {"ok": True}
