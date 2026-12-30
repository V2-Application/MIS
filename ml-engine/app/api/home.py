"""Home page "Today" bar (/api/home/*): data freshness + admin-kept events.
Port of mis-service/src/routes/home.js - same rules, same response bodies.

Freshness reads the MIS Monitor overview IN-PROCESS now (it used to be an HTTP call from Node
to this engine) and boils it down to one light per kind. Every signed-in user may read it.
"""
import logging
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


_FORCE_MIN_S = 120            # a Re-check from Home re-runs the 27 queries at most every 2 minutes
_last_force = [0.0]


def _sources(refresh: bool = False) -> dict | None:
    """MIS Monitor > Data Freshness for the Home dashboard (14-Dec-2026: the monitor page was folded
    into Home, and the user chose that EVERY signed-in user sees it). Read outside Home's own 5-minute
    cache so a Re-check shows at once; mis_freshness keeps its own 15-minute cache, so this is cheap.
    Its own try: the sale / stock lights must still show if this check is down."""
    from ..routes import mis_freshness
    try:
        force = refresh and time.monotonic() - _last_force[0] >= _FORCE_MIN_S
        if force:
            _last_force[0] = time.monotonic()
        v = mis_freshness.get_cached(force)
    except Exception as e:  # noqa: BLE001
        logging.getLogger(__name__).warning("home: source freshness unavailable: %s", e)
        return None
    keep = ("key", "group", "table", "status", "dataDay", "expectedDay", "due", "hasDay", "lastChanged",
            "ageHours", "maxAgeHours", "stores", "avgStores", "rows", "avgRows", "reasons", "pages", "note",
            "changedOf")
    return {"checkedAt": v["checkedAt"], "total": len(v["items"]), "problems": v["problems"],
            "tally": v["tally"], "stale": bool(v.get("stale")),
            "items": [{k: i.get(k) for k in keep} for i in v["items"]]}


def _strip(days) -> list:
    """The coverage grid's last 14 days, one verdict per day, for the Home mini strip."""
    return [{"dt": d.get("dt"), "verdict": d.get("verdict"), "why": d.get("why")} for d in (days or [])]


def _load_freshness() -> dict:
    from ..routes.sf_mis_monitor import overview
    try:
        o = overview(days=14, refresh=0)
    except Exception as e:  # noqa: BLE001
        logging.getLogger(__name__).warning("home: sale/stock coverage unavailable: %s", e)
        o = {}
    today = o.get("todayIst")
    cov, fr, lr = o.get("coverage") or {}, o.get("freshestSoundDay") or {}, o.get("lastRuns") or {}
    return {"todayIst": today,
            "kinds": [{**_light(k, cov.get(k), today, fr.get(k), lr.get(k)), "strip": _strip(cov.get(k))}
                      for k in ("sale", "stock")] if o else [],
            "stale": len(o.get("staleRuns") or []),
            "checkedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")}


@router.get("/freshness")
def freshness(refresh: int = 0, user: dict = Depends(require_auth)):
    global _fresh
    try:
        if refresh or not (_fresh and time.monotonic() - _fresh["at"] < _FRESH_TTL_S):
            # One build at a time: a room full of people opening Home must not queue N overviews.
            with _fresh_lock:
                if refresh or not (_fresh and time.monotonic() - _fresh["at"] < _FRESH_TTL_S):
                    _fresh = {"at": time.monotonic(), "data": _load_freshness()}
        return {**_fresh["data"], "sources": _sources(bool(refresh))}
    except Exception as e:  # noqa: BLE001 - the panel says why instead of going blank
        return {"unavailable": True, "error": str(e)[:200], "kinds": [], "sources": _sources()}


# ── operations today (Dump Scheduler) ────────────────────────────────────────
_OPS_TTL_S = 60
_ops: dict | None = None
_ops_lock = threading.Lock()
MISSED_GRACE_MIN = 30          # a job due this long ago with no run today counts as missed
HISTORY_DAYS = 14              # look-back window for the usual run time (today excluded) ...
HISTORY_RUNS = 7               # ... median of the job's LAST 7 DONE runs, so a deliberate speed-up
                               # becomes "usual" within days instead of being flagged for two weeks
SLOW_RATIO, FAST_RATIO = 1.5, 0.5
MIN_GAP_MS = 5 * 60_000        # ... and at least 5 minutes off it, so a 20 s job taking 40 s is not news


def _median(xs):
    xs = sorted(xs)
    n = len(xs)
    return None if not n else xs[n // 2] if n % 2 else (xs[n // 2 - 1] + xs[n // 2]) / 2


_WAIT_RE = re.compile(r"waited (?:<1m|(?:(\d+)h )?(\d+)m)")


def _wait_ms(timing) -> int:
    """Queue wait from the run's note 'waited 8m · ran 1m' (dump_engine.finish). Minute precision,
    rounded down; '<1m' and no note = 0. A batch of dumps started together waits for a free slot,
    and that wait is not the job being slow."""
    m = _WAIT_RE.search(str(timing or ""))
    if not m or m.group(2) is None:
        return 0
    return (int(m.group(1) or 0) * 60 + int(m.group(2))) * 60_000


def _ran_ms(dur, timing):
    return max(0, int(dur) - _wait_ms(timing))


def _pace(dur_ms, usual_ms):
    """'slow' / 'fast' / None for one run against the job's usual time."""
    if dur_ms is None or not usual_ms:
        return None
    if dur_ms >= usual_ms * SLOW_RATIO and dur_ms - usual_ms >= MIN_GAP_MS:
        return "slow"
    if dur_ms <= usual_ms * FAST_RATIO and usual_ms - dur_ms >= MIN_GAP_MS:
        return "fast"
    return None


def _load_ops() -> dict:
    """Today's Dump Scheduler, company-wide: every enabled MIS job due today, by what happened."""
    from zoneinfo import ZoneInfo
    from . import dump_engine as E
    from .dump_scheduler import _due_on, ran_col, with_start
    tz = ZoneInfo("Asia/Kolkata")
    now = datetime.now(tz)
    day0 = datetime.combine(now.date(), datetime.min.time(), tz)
    lo, hi = int(day0.timestamp() * 1000), int((day0 + timedelta(days=1)).timestamp() * 1000)
    now_ms = int(now.timestamp() * 1000)
    grace_ms = now_ms - MISSED_GRACE_MIN * 60_000
    D = E.D
    scheds = [s for s in D.query(f"""SELECT ID, NAME, {E.kind_sql()}, CRON_EXPR, TIMEZONE, ENABLED, RUN_ONCE, RUN_HOST
                                       FROM {D.T['SCHEDULE']}""") if E.owns_view_kind(s.get("VIEW_KIND"))]
    runs = D.query(f"""SELECT ID, SCHEDULE_ID, STATUS, STARTED_AT, COMPLETED_AT, ERROR_MSG, HOST_NAME, DURATION_MS,
                              TIMING_INFO{ran_col()}
                         FROM {D.T['RUN']} WHERE STARTED_AT >= DATEADD(HOUR, -30, CURRENT_TIMESTAMP())""")
    # Usual run time per job: DONE runs before today, last HISTORY_DAYS days.
    hist = {}
    for h in D.query(f"""SELECT SCHEDULE_ID, DURATION_MS, TIMING_INFO FROM {D.T['RUN']}
                          WHERE STATUS = 'DONE' AND DURATION_MS > 0
                            AND STARTED_AT >= DATEADD(DAY, -{HISTORY_DAYS + 1}, CURRENT_TIMESTAMP())
                            AND STARTED_AT < TO_TIMESTAMP_LTZ({lo // 1000})
                          ORDER BY STARTED_AT DESC"""):
        lst = hist.setdefault(h.get("SCHEDULE_ID"), [])
        if len(lst) < HISTORY_RUNS:
            lst.append(_ran_ms(h.get("DURATION_MS"), h.get("TIMING_INFO")))
    usual = {sid: _median(v) for sid, v in hist.items() if len(v) >= 3}
    # Latest run TODAY per job. A SKIPPED row only stands when nothing real ran (a host that does not
    # own the job writes SKIPPED while the owner writes DONE).
    rank = {"RUNNING": 3, "QUEUED": 3, "FAILED": 2, "DONE": 2, "SKIPPED": 1}
    last = {}
    for r in runs:
        ms = E.js_date_ms(r.get("STARTED_AT"))
        if ms != ms or not (lo <= ms < hi):
            continue
        sid, cur = r.get("SCHEDULE_ID"), last.get(r.get("SCHEDULE_ID"))
        key = (rank.get(r.get("STATUS"), 0) > 1, ms)
        if not cur or key > cur["_k"]:
            last[sid] = {**r, "_ms": ms, "_k": key}
    tally = {"done": 0, "failed": 0, "running": 0, "queued": 0, "missed": 0, "upcoming": 0, "skipped": 0, "paused": 0}
    failed, running, waiting, missed, upcoming, timed = [], [], [], [], [], []
    for s in scheds:
        sid, name = s.get("ID"), s.get("NAME")
        if not s.get("ENABLED"):
            tally["paused"] += 1
            continue
        cron, stz = s.get("CRON_EXPR"), s.get("TIMEZONE") or "Asia/Kolkata"
        run = last.get(sid)
        if run:
            st = run.get("STATUS")
            at = E.iso_ms(run["_ms"])
            u = usual.get(sid)
            began = with_start(run)            # STARTED_AT is the queue time; this is when it really ran
            start = E.js_date_ms(began["RUN_START_AT"]) if began["RUN_START_AT"] is not None else run["_ms"]
            wait = max(0, start - run["_ms"])
            if st == "QUEUED":
                tally["queued"] += 1           # no run time yet, so never "slower than usual"
                waiting.append({"id": sid, "name": name, "at": at, "waitMs": max(0, now_ms - run["_ms"]), "usualMs": u})
            elif st == "RUNNING":
                tally["running"] += 1
                el = max(0, now_ms - start)
                running.append({"id": sid, "name": name, "at": E.iso_ms(start), "queuedAt": at, "waitMs": wait,
                                "host": run.get("HOST_NAME"), "elapsedMs": el, "usualMs": u, "pace": "slow" if _pace(el, u) == "slow" else None})
            elif st == "FAILED":
                tally["failed"] += 1
                failed.append({"id": sid, "name": name, "at": at, "error": (run.get("ERROR_MSG") or "")[:240]})
            elif st == "SKIPPED":
                tally["skipped"] += 1
            else:
                tally["done"] += 1
                dur = run.get("DURATION_MS")
                if dur is not None and int(dur) > 0:
                    ran = began["RAN_MS"] if began["RAN_MS"] is not None else _ran_ms(dur, run.get("TIMING_INFO"))
                    timed.append({"id": sid, "name": name, "at": E.iso_ms(start), "queuedAt": at, "durMs": ran, "waitMs": wait,
                                  "usualMs": u, "pace": _pace(ran, u)})
            continue
        if s.get("RUN_ONCE"):
            continue
        if _due_on(cron, stz, lo, grace_ms):
            tally["missed"] += 1
            missed.append({"id": sid, "name": name})
        elif _due_on(cron, stz, grace_ms, hi):
            try:
                nxt = E.next_runs(cron, stz, 1)
            except Exception:  # noqa: BLE001
                nxt = []
            tally["upcoming"] += 1
            upcoming.append({"id": sid, "name": name, "at": nxt[0] if nxt else None})
    upcoming.sort(key=lambda u: u["at"] or "")
    waiting.sort(key=lambda w: w["at"])
    running.sort(key=lambda r: r["at"])
    failed.sort(key=lambda f: f["at"], reverse=True)
    slow = sorted((t for t in timed if t["pace"] == "slow"), key=lambda t: t["durMs"] / t["usualMs"], reverse=True)
    fast = sorted((t for t in timed if t["pace"] == "fast"), key=lambda t: t["durMs"] / t["usualMs"])
    longest = sorted(timed, key=lambda t: t["durMs"], reverse=True)[:5]
    queued = sorted((t for t in timed if t["waitMs"] >= MIN_GAP_MS), key=lambda t: t["waitMs"], reverse=True)
    tally["slow"], tally["fast"] = len(slow), len(fast)
    tally["slow"] += sum(1 for r in running if r["pace"] == "slow")
    return {"date": now.date().isoformat(), "checkedAt": now.isoformat(), "tally": tally,
            "runtime": {"totalMs": sum(t["durMs"] for t in timed), "timed": len(timed),
                        "queued": queued[:8], "queuedCount": len(queued),
                        "slow": slow[:8], "fast": fast[:8], "longest": longest,
                        "rule": {"slow": SLOW_RATIO, "fast": FAST_RATIO, "minGapMin": MIN_GAP_MS // 60_000,
                                 "historyDays": HISTORY_DAYS, "historyRuns": HISTORY_RUNS}},
            "jobs": sum(1 for s in scheds), "failed": failed[:20], "running": running, "waiting": waiting,
            "missed": missed[:20], "upcoming": upcoming[:6]}


@router.get("/ops")
def ops(user: dict = Depends(require_auth)):
    global _ops
    if _ops and time.monotonic() - _ops["at"] < _OPS_TTL_S:
        return _ops["data"]
    try:
        with _ops_lock:
            if not (_ops and time.monotonic() - _ops["at"] < _OPS_TTL_S):
                _ops = {"at": time.monotonic(), "data": _load_ops()}
        return _ops["data"]
    except Exception as e:  # noqa: BLE001
        logging.getLogger(__name__).warning("home: ops unavailable: %s", e)
        return {"unavailable": True, "error": str(e)[:200]}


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
