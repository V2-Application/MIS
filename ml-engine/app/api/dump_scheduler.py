"""/api/dump-scheduler/* - port of mis-service/src/routes/dumpScheduler.js.

Same routes, same permission gates (dump_sched:view on everything; :sync to run/stop, :manage to
create/edit/toggle/folder, :delete to remove), same ownership / sharing rules (dump_sched_rules.py),
same SQL against APP_OPS (DUMP_SF_SCHEMA overrides), same status codes, messages and JSON shapes.
Timestamps go out as ISO-Z strings, as res.json() printed the JS Dates db/dumpStore.js re-wrapped.

    from app.api import dump_scheduler
    app.include_router(dump_scheduler.router, prefix="/api/dump-scheduler")
    dump_scheduler.start()          # at startup: the equivalent of initDumpScheduler()
"""

import re
import threading
import time
from datetime import datetime, timedelta

from fastapi import Depends, Request
from starlette.concurrency import run_in_threadpool

from .. import sfdb
from . import authstore
from . import dump_engine as engine
from . import dump_sched_rules as R
from .dump_engine import D
from .errtext import explain_error
from .http import ApiError
from .jscompat import UNDEF, get, js_str, loads, trim, truthy
from .jsjson import JsJSONResponse, JsRouter, iso_z
from .security import require_auth, require_permission

router = JsRouter(dependencies=[Depends(require_permission("dump_sched:view"))])
can_run = require_permission("dump_sched:sync")
can_manage = require_permission("dump_sched:manage")
can_delete = require_permission("dump_sched:delete")
DEFAULT_TZ = engine.DEFAULT_TZ

SCHED_COLS = f"""ID, NAME, {engine.kind_sql()}, CRON_EXPR, TIMEZONE, ENABLED, DESCRIPTION, CONFIG_JSON,
            CREATED_BY, CREATED_AT, UPDATED_AT, LAST_RUN_AT, LAST_STATUS, LAST_RUN_ID, LAST_HOST,
            START_AT, END_AT, RUN_ONCE, TIMEOUT_MIN, RUN_HOST"""
RUN_COLS = """ID, SCHEDULE_ID, TRIGGER_TYPE, STATUS, JOB_ID, STARTED_AT, COMPLETED_AT,
            DURATION_MS, ROWS_SYNCED, TIMING_INFO, ERROR_MSG, HOST_NAME, ORIGIN_HOST, HEARTBEAT_AT"""


def start() -> None:
    """initDumpScheduler, in the background so app startup never waits on Snowflake."""
    def go():
        ensure_ran_at()
        try:
            engine.init_dump_scheduler()
        except Exception as e:  # noqa: BLE001
            engine.log.error("[dump-sched] init failed: %s", e)
    threading.Thread(target=go, name="dump-sched-init", daemon=True).start()


# ── output: JS Dates -> ISO Z, as res.json() printed them ─────────────────────────────────────
def out(v):
    if isinstance(v, datetime):
        return iso_z(v)
    if isinstance(v, dict):
        return {k: out(x) for k, x in v.items()}
    if isinstance(v, list):
        return [out(x) for x in v]
    return v


def _err(status, body):
    return JsJSONResponse(body if isinstance(body, dict) else {"error": body}, status_code=status)


async def _body(request: Request):
    raw = await request.body()
    if not raw or not raw.strip():
        return {}
    try:
        return loads(raw.decode("utf-8"))
    except ValueError:
        raise ApiError(400, "Request body is not valid JSON")


def _guard(fn):
    """asyncHandler + the app's error handler: an unexpected throw -> 500 {error, detail}."""
    def wrapped(*a, **kw):
        try:
            return fn(*a, **kw)
        except ApiError:
            raise
        except Exception as e:  # noqa: BLE001
            why = explain_error(e)
            engine.log.error("[dump-scheduler] %s", why)
            return _err(500, {"error": why, "detail": why})
    return wrapped


# ── optional columns (ensureCols) ────────────────────────────────────────────────────────────
_share_state = {"checked_at": 0.0}
_share_lock = threading.Lock()


def ensure_cols():
    c = R.COLS
    if c["share"] or time.time() - _share_state["checked_at"] < 600:
        return c
    with _share_lock:
        if c["share"] or time.time() - _share_state["checked_at"] < 600:
            return c

        def probe():
            D.one(f"SELECT VISIBILITY, SHARED_USERS, EVERYONE_ACCESS FROM {D.T['SCHEDULE']} LIMIT 1")
        try:
            try:
                probe()
            except Exception:  # noqa: BLE001
                D.exec(f"ALTER TABLE {D.T['SCHEDULE']} ADD COLUMN IF NOT EXISTS VISIBILITY VARCHAR(10)")
                D.exec(f"ALTER TABLE {D.T['SCHEDULE']} ADD COLUMN IF NOT EXISTS SHARED_USERS VARCHAR(8000)")
                D.exec(f"ALTER TABLE {D.T['SCHEDULE']} ADD COLUMN IF NOT EXISTS EVERYONE_ACCESS VARCHAR(10)")
                probe()
            c["share"] = True
        except Exception as e:  # noqa: BLE001
            engine.log.warning("[dump-scheduler] user sharing unavailable (db-scripts/584 not applied?): %s", e)
        finally:
            _share_state["checked_at"] = time.time()
    return c


_ran_state = {"checked_at": 0.0}


def ensure_ran_at() -> bool:
    """DUMP_SCHEDULE_RUN.RAN_AT: when a run got its slot and began (STARTED_AT is when it was queued)."""
    if R.COLS["ranAt"] or time.time() - _ran_state["checked_at"] < 600:
        return R.COLS["ranAt"]
    with _share_lock:
        if R.COLS["ranAt"] or time.time() - _ran_state["checked_at"] < 600:
            return R.COLS["ranAt"]
        try:
            try:
                D.one(f"SELECT RAN_AT FROM {D.T['RUN']} LIMIT 1")
            except Exception:  # noqa: BLE001
                D.exec(f"ALTER TABLE {D.T['RUN']} ADD COLUMN IF NOT EXISTS RAN_AT TIMESTAMP_LTZ")
                D.one(f"SELECT RAN_AT FROM {D.T['RUN']} LIMIT 1")
            R.COLS["ranAt"] = True
        except Exception as e:  # noqa: BLE001 - the pages fall back to the "waited" note
            engine.log.warning("[dump-scheduler] RAN_AT unavailable: %s", e)
        finally:
            _ran_state["checked_at"] = time.time()
    return R.COLS["ranAt"]


def ran_col(a: str = "") -> str:
    return f", {a}RAN_AT" if ensure_ran_at() else ""


_WAITED = re.compile(r"^waited (?:(\d+)h )?(\d+)m\b")


def with_start(run: dict) -> dict:
    """RUN_START_AT = when the run really began (None while it is queued), RAN_MS = how long it then ran.
    A run from before RAN_AT existed: queued time + the "waited 10m" of its timing note (to the minute)."""
    if run.get("STATUS") == "QUEUED":
        return {**run, "RUN_START_AT": None, "RAN_MS": None}
    start = run.get("RAN_AT")
    if start is None and run.get("STARTED_AT") is not None:
        m = _WAITED.match(run.get("TIMING_INFO") or "")
        start = run["STARTED_AT"] + timedelta(hours=int(m[1] or 0), minutes=int(m[2])) if m else run["STARTED_AT"]
    end = run.get("COMPLETED_AT")
    ms = max(0, int((end - start).total_seconds() * 1000)) if start is not None and end is not None else None
    return {**run, "RUN_START_AT": start, "RAN_MS": ms}


def opt_cols(p: str = "") -> str:
    c = ensure_cols()
    return (f"{f', {p}ALLOWED_ROLES' if c['allowedRoles'] else ''}{f', {p}OWNER_USERNAME' if c['owner'] else ''}"
            f"{f', {p}FOLDER' if c['folder'] else ''}"
            f"{f', {p}VISIBILITY, {p}SHARED_USERS, {p}EVERYONE_ACCESS' if c['share'] else ''}")


def sched_cols() -> str:
    return SCHED_COLS + opt_cols()


def run_col(a: str = "") -> str:
    return f", {a}TRIGGERED_BY" if R.cols()["triggeredBy"] else ""


def stale_expr(a: str = "") -> str:
    return (f"""CASE WHEN {a}STATUS IN ('RUNNING','QUEUED') AND {a}HEARTBEAT_AT IS NOT NULL
             AND {a}HEARTBEAT_AT < DATEADD(MINUTE, -{engine.HEARTBEAT_STALE_MIN}, CURRENT_TIMESTAMP())
        THEN 1 ELSE 0 END AS IS_STALE""")


# ── AUTH_USERS lookups ─────────────────────────────────────────────────────────────────────────
def _all_usernames():
    return [r["username"] for r in sfdb.query(f"SELECT username FROM {authstore.T['USERS']}", warehouse=sfdb.READ_WH)]


def _find_user(lowered):
    r = sfdb.query(f"SELECT username FROM {authstore.T['USERS']} WHERE LOWER(username) = @u LIMIT 1",
                   {"u": lowered}, warehouse=sfdb.READ_WH)
    return r[0]["username"] if r else None


def _mis_book_plan(opts):
    from . import dumps  # lazy: written in parallel
    return dumps.mis_book_plan(opts)


def _id(v):
    return engine.js_parse_int(v)


def load_owned(user, sid, need="view"):
    """(row, None) or (None, error response)."""
    row = D.one(f"SELECT ID, NAME, VIEW_KIND{opt_cols()} FROM {D.T['SCHEDULE']} WHERE ID=@id", {"id": sid}) \
        if sid is not None else None
    if not row:
        return None, _err(404, "Schedule not found")
    if not engine.owns_view_kind(row.get("VIEW_KIND")):
        return None, _err(404, f"Schedule not found in the {engine.APP_MODULE.upper()} app")
    acc = R.access_for(user, row)
    if not acc:
        return None, _err(404, "Schedule not found")
    if not R.has_access(acc, need):
        nm = js_str(row.get("NAME"))
        return None, _err(403, f'Only the owner of "{nm}" or an administrator can do that.' if need == "owner"
                          else f'"{nm}" is shared with you to view only.')
    row["MY_ACCESS"] = acc
    return row, None


def _visible(user, row):
    return out(R.with_next_run(R.for_caller(user, row)))


# ── GET /instance ──────────────────────────────────────────────────────────────────────────────
@router.get("/instance")
def instance(user: dict = Depends(require_auth)):
    return _guard(_instance)(user)


def _instance(user):
    ensure_cols()
    has = lambda p: p in (user.get("permissions") or [])  # noqa: E731
    return {"host": engine.INSTANCE, "timezone": DEFAULT_TZ,
            "can": {"run": has("dump_sched:sync"), "manage": has("dump_sched:manage"),
                    "delete": has("dump_sched:delete"), "anyRole": has("admin:manage"),
                    "anyOwner": has("admin:manage"), "share": bool(R.cols()["share"])},
            "roles": user.get("roles") or [], "username": user.get("username") or None}


# ── GET /users ─────────────────────────────────────────────────────────────────────────────────
@router.get("/users")
def users(user: dict = Depends(require_auth)):
    if not R.is_admin(user) and "dump_sched:manage" not in (user.get("permissions") or []):
        return []
    try:
        rows = sfdb.query(f"SELECT username, full_name FROM {authstore.T['USERS']} WHERE is_active = TRUE ORDER BY username",
                          warehouse=sfdb.READ_WH)
        return out([{k.lower(): v for k, v in r.items()} for r in rows])
    except Exception:  # noqa: BLE001
        return []


# ── GET /mail-users ────────────────────────────────────────────────────────────────────────────
@router.get("/mail-users")
def mail_users(user: dict = Depends(require_auth)):
    """Active logins that have an email address, for the To / CC pickers of the jobs that send mail
    (14-Dec-2026). Name + address only; anyone who can open the scheduler may pick from them."""
    try:
        rows = sfdb.query(f"""SELECT username, full_name, email FROM {authstore.T['USERS']}
                               WHERE is_active = TRUE AND email IS NOT NULL AND TRIM(email) <> ''
                               ORDER BY COALESCE(full_name, username)""", warehouse=sfdb.READ_WH)
        return out([{k.lower(): v for k, v in r.items()} for r in rows])
    except Exception:  # noqa: BLE001
        return []


# ── GET /schedules ─────────────────────────────────────────────────────────────────────────────
def _scope(user, owner_q):
    scope = trim(js_str(owner_q) if truthy(owner_q) else "").lower()
    shared = scope == "shared"
    want = R.caller_name(user) if scope == "mine" else ("" if scope == "all" or shared else scope)
    return shared, want


@router.get("/schedules")
def list_schedules(request: Request, user: dict = Depends(require_auth)):
    return _guard(_list)(user, request.query_params.get("owner"))


LATE_DATA = "source(s) need attention"      # dumps._run_mis_freshness; DumpScheduler.jsx looks for the same words


def _list(user, owner_q):
    rows = D.query(f"SELECT {sched_cols()} FROM {D.T['SCHEDULE']} ORDER BY ID DESC")
    # How long the last run took, shown under its status in the list. One small extra query
    # rather than a join, so SCHED_COLS / opt_cols keep their plain column names.
    try:
        durs = {r["ID"]: r for r in D.query(
            f"SELECT ID, STATUS, STARTED_AT, COMPLETED_AT, TIMING_INFO{ran_col()}, DURATION_MS, CONTAINS(ERROR_MSG, '{LATE_DATA}') AS LATE FROM {D.T['RUN']} WHERE ID IN "
            f"(SELECT LAST_RUN_ID FROM {D.T['SCHEDULE']} WHERE LAST_RUN_ID IS NOT NULL)")}
    except Exception as e:  # noqa: BLE001 - the list must still load without durations
        engine.log.warning("[dump-sched] last-run durations: %s", e)
        durs = {}
    for r in rows:
        run = durs.get(r.get("LAST_RUN_ID")) or {}
        r["LAST_DURATION_MS"] = run.get("DURATION_MS")
        if run:
            began = with_start(run)
            r["LAST_QUEUED_AT"], r["LAST_END_AT"] = run.get("STARTED_AT"), run.get("COMPLETED_AT")
            r["LAST_START_AT"], r["LAST_RAN_MS"] = began["RUN_START_AT"], began["RAN_MS"]
        # The freshness check worked and found late tables: shown as "Late data", not as a failed job.
        r["LAST_LATE_DATA"] = r.get("LAST_STATUS") == "FAILED" and bool(run.get("LATE"))
    shared, want = _scope(user, owner_q)
    return [_visible(user, r) for r in rows
            if engine.owns_view_kind(r.get("VIEW_KIND")) and R.allowed_for(user, r)
            and (not want or R.norm_name(r.get("OWNER_USERNAME")) == want)
            and (not shared or R.shared_with_me(user, r))]


# ── POST /schedules ────────────────────────────────────────────────────────────────────────────
def _write_params(d, sh, ow, extra):
    kind, config = engine.stored_kind(d["viewKind"], d["config"])
    p = {"nm": d["name"], "vk": kind, "cx": d["cronExpr"], "tz": d["timezone"], "en": bool(d["enabled"]),
         "desc": d["description"], "cfg": _stringify(config),
         "sa": d["startAt"].iso() if d["startAt"] else None, "ea": d["endAt"].iso() if d["endAt"] else None,
         "once": bool(d["runOnce"]), "to": d["timeoutMin"], "ar": sh["roles"], "ow": ow, **extra}
    if R.cols()["share"]:
        p.update({"vis": sh["vis"], "su": sh["users"], "ea2": sh["everyone"]})
    return p


def _stringify(v):
    from .jscompat import dumps
    return dumps(v)


@router.post("/schedules", dependencies=[Depends(can_manage)])
async def create_schedule(request: Request, user: dict = Depends(require_auth)):
    body = await _body(request)
    return await run_in_threadpool(_guard(_create), user, body)


def _create(user, body):
    ensure_cols()
    b = body if isinstance(body, dict) else {}
    v = R.validate(body or {}, _mis_book_plan)
    if not v["ok"]:
        return _err(400, v["error"])
    ow = R.normalise_owner(user, b, None, _find_user)
    if not ow["ok"]:
        return _err(400, ow["error"])
    sh = R.normalise_sharing(b, None, True, ow["value"], _all_usernames)
    if not sh["ok"]:
        return _err(sh.get("status") or 400, sh["error"])
    share_cols = ", VISIBILITY, SHARED_USERS, EVERYONE_ACCESS" if R.cols()["share"] else ""
    share_vals = ", @vis, @su, @ea2" if R.cols()["share"] else ""
    new_id = D.next_id(D.SEQ["SCHEDULE"])
    fd, rh = R.normalise_folder(b), R.normalise_run_host(b)
    D.exec(f"""INSERT INTO {D.T['SCHEDULE']} (ID, NAME, VIEW_KIND, CRON_EXPR, TIMEZONE, ENABLED, DESCRIPTION, CONFIG_JSON, CREATED_BY, CREATED_AT,
                 START_AT, END_AT, RUN_ONCE, TIMEOUT_MIN, ALLOWED_ROLES, OWNER_USERNAME, FOLDER, RUN_HOST{share_cols})
            VALUES (@id, @nm, @vk, @cx, @tz, @en, @desc, @cfg, @by, CURRENT_TIMESTAMP(),
                    TO_TIMESTAMP_LTZ(@sa), TO_TIMESTAMP_LTZ(@ea), @once, @to, @ar, @ow, @fd, @rh{share_vals})""",
           _write_params(v["data"], sh["value"], ow["value"], {
               "id": new_id, "by": user.get("username") or None,
               "fd": None if fd is UNDEF else fd, "rh": None if rh is UNDEF else rh}))
    row = D.one(f"SELECT {sched_cols()} FROM {D.T['SCHEDULE']} WHERE ID=@id", {"id": new_id})
    engine.register(row)
    return JsJSONResponse(_visible(user, row), status_code=201)


# ── PUT /schedules/:id ─────────────────────────────────────────────────────────────────────────
@router.put("/schedules/{sid}", dependencies=[Depends(can_manage)])
async def update_schedule(sid: str, request: Request, user: dict = Depends(require_auth)):
    body = await _body(request)
    return await run_in_threadpool(_guard(_update), user, _id(sid), body)


def _update(user, sid, body):
    existing, bad = load_owned(user, sid, "edit")
    if bad:
        return bad
    b = body if isinstance(body, dict) else {}
    v = R.validate(body or {}, _mis_book_plan)
    if not v["ok"]:
        return _err(400, v["error"])
    ow = R.normalise_owner(user, b, existing, _find_user)
    if not ow["ok"]:
        return _err(400, ow["error"])
    sh = R.normalise_sharing(b, existing, existing["MY_ACCESS"] == "owner", ow["value"], _all_usernames)
    if not sh["ok"]:
        return _err(sh.get("status") or 400, sh["error"])
    share_set = ", VISIBILITY=@vis, SHARED_USERS=@su, EVERYONE_ACCESS=@ea2" if R.cols()["share"] else ""
    fd, rh = R.normalise_folder(b), R.normalise_run_host(b)
    extra = {"id": sid}
    if fd is not UNDEF:
        extra["fd"] = fd
    if rh is not UNDEF:
        extra["rh"] = rh
    n = D.exec(f"""UPDATE {D.T['SCHEDULE']}
            SET NAME=@nm, VIEW_KIND=@vk, CRON_EXPR=@cx, TIMEZONE=@tz, ENABLED=@en,
                DESCRIPTION=@desc, CONFIG_JSON=@cfg, UPDATED_AT=CURRENT_TIMESTAMP(),
                START_AT=TO_TIMESTAMP_LTZ(@sa), END_AT=TO_TIMESTAMP_LTZ(@ea), RUN_ONCE=@once, TIMEOUT_MIN=@to,
                ALLOWED_ROLES=@ar, OWNER_USERNAME=@ow{share_set}{', FOLDER=@fd' if fd is not UNDEF else ''}{', RUN_HOST=@rh' if rh is not UNDEF else ''}
            WHERE ID=@id""", _write_params(v["data"], sh["value"], ow["value"], extra))
    row = D.one(f"SELECT {sched_cols()} FROM {D.T['SCHEDULE']} WHERE ID=@id", {"id": sid}) if n else None
    if not row:
        return _err(404, "Schedule not found")
    engine.register(row)
    return _visible(user, row)


# ── POST /schedules/folder ─────────────────────────────────────────────────────────────────────
@router.post("/schedules/folder", dependencies=[Depends(can_manage)])
async def move_folder(request: Request, user: dict = Depends(require_auth)):
    body = await _body(request)
    return await run_in_threadpool(_guard(_folder), user, body)


def _folder(user, body):
    c = ensure_cols()
    if not c["folder"]:
        return _err(503, "DUMP_SCHEDULE.FOLDER is missing — run db-scripts/514 or restart the service.")
    raw = get(body, "ids")
    ids = []
    for x in (raw if isinstance(raw, list) else []):
        n = engine.js_parse_int(x)
        if n is not None and n not in ids:
            ids.append(n)
    if not ids:
        return _err(400, "No schedules selected")
    f = get(body, "folder")
    folder = R.normalise_folder({"folder": "" if f is UNDEF or f is None else f})
    found = D.query(f"SELECT ID, NAME, VIEW_KIND{opt_cols()} FROM {D.T['SCHEDULE']} WHERE ID IN ({','.join(str(i) for i in ids)})")
    allowed = [r["ID"] for r in found if engine.owns_view_kind(r.get("VIEW_KIND")) and R.has_access(R.access_for(user, r), "edit")]
    if allowed:
        D.exec(f"""UPDATE {D.T['SCHEDULE']} SET FOLDER=@fd, UPDATED_AT=CURRENT_TIMESTAMP()
              WHERE ID IN ({','.join(str(i) for i in allowed)})""", {"fd": folder})
    return {"ok": True, "updated": len(allowed), "skipped": len(ids) - len(allowed), "folder": folder}


# ── DELETE /schedules/:id ──────────────────────────────────────────────────────────────────────
@router.delete("/schedules/{sid}", dependencies=[Depends(can_delete)])
def delete_schedule(sid: str, user: dict = Depends(require_auth)):
    return _guard(_delete)(user, _id(sid))


def _delete(user, sid):
    _row, bad = load_owned(user, sid, "owner")
    if bad:
        return bad
    engine.unregister(sid)
    D.exec(f"DELETE FROM {D.T['SCHEDULE']} WHERE ID=@id", {"id": sid})
    return {"ok": True}


# ── POST /schedules/:id/toggle ─────────────────────────────────────────────────────────────────
@router.post("/schedules/{sid}/toggle", dependencies=[Depends(can_manage)])
def toggle_schedule(sid: str, user: dict = Depends(require_auth)):
    return _guard(_toggle)(user, _id(sid))


def _toggle(user, sid):
    _row, bad = load_owned(user, sid, "edit")
    if bad:
        return bad
    n = D.exec(f"""UPDATE {D.T['SCHEDULE']} SET ENABLED = NOT ENABLED, UPDATED_AT=CURRENT_TIMESTAMP()
            WHERE ID=@id""", {"id": sid})
    row = D.one(f"SELECT {sched_cols()} FROM {D.T['SCHEDULE']} WHERE ID=@id", {"id": sid}) if n else None
    if not row:
        return _err(404, "Schedule not found")
    engine.register(row)
    return _visible(user, row)


# ── POST /schedules/:id/run-now ────────────────────────────────────────────────────────────────
@router.post("/schedules/{sid}/run-now", dependencies=[Depends(can_run)])
def run_now(sid: str, request: Request, user: dict = Depends(require_auth)):
    origin = request.headers.get("x-forwarded-host") or request.headers.get("host") or None
    return _guard(_run_now)(user, _id(sid), origin)


def _run_now(user, sid, origin):
    _row, bad = load_owned(user, sid, "edit")
    if bad:
        return bad
    row = D.one(f"SELECT NAME, {engine.kind_sql()}, CONFIG_JSON, TIMEOUT_MIN FROM {D.T['SCHEDULE']} WHERE ID=@id", {"id": sid})
    if not row:
        return _err(404, "Schedule not found")
    o = D.one(f"""SELECT STATUS, HOST_NAME FROM {D.T['RUN']}
             WHERE SCHEDULE_ID=@id AND STATUS IN ('RUNNING','QUEUED')
               AND HOST_NAME IS NOT NULL AND HOST_NAME <> @me
               AND HEARTBEAT_AT > DATEADD(MINUTE, -{engine.HEARTBEAT_STALE_MIN}, CURRENT_TIMESTAMP())
             ORDER BY ID DESC LIMIT 1""", {"id": sid, "me": engine.INSTANCE})
    if o:
        return _err(409, {"error": f'"{js_str(row.get("NAME"))}" is already {js_str(o.get("STATUS")).lower()} on '
                                   f'{js_str(o.get("HOST_NAME"))}. Running it here too would write the same files from two servers.',
                          "host": o.get("HOST_NAME")})
    config = None
    try:
        config = loads(row["CONFIG_JSON"]) if row.get("CONFIG_JSON") else None
    except ValueError:
        pass
    opts = {"trigger": "MANUAL", "viewKind": row.get("VIEW_KIND"), "config": config,
            "timeoutMin": row.get("TIMEOUT_MIN") or None, "name": row.get("NAME"),
            "origin": origin, "user": user.get("username") or None}
    # Answer once the run's QUEUED row is written (or the run ended early: skipped / failed to
    # start), not before - the page refreshes on this response, and answering first made it read
    # the old state and show nothing until a manual reload. Capped so a slow DB never hangs the click.
    row_in = threading.Event()
    got = {}

    def _on_row(run_id):
        got["runId"] = run_id
        row_in.set()

    def _go():
        try:
            engine.run_schedule(sid, {**opts, "onRow": _on_row})
        finally:
            row_in.set()
    threading.Thread(target=_go, name=f"dump-run-{sid}", daemon=True).start()
    row_in.wait(30)
    return {"started": True, "host": engine.INSTANCE, "runId": got.get("runId")}


# ── POST /schedules/:id/stop ───────────────────────────────────────────────────────────────────
@router.post("/schedules/{sid}/stop", dependencies=[Depends(can_run)])
def stop(sid: str, user: dict = Depends(require_auth)):
    return _guard(_stop)(user, _id(sid))


def _stop(user, sid):
    _row, bad = load_owned(user, sid, "edit")
    if bad:
        return bad
    if engine.stop_schedule(sid):
        return {"ok": True, "host": engine.INSTANCE}
    live = D.one(f"""SELECT ID, STATUS, HOST_NAME,
            DATEDIFF(SECOND, HEARTBEAT_AT, CURRENT_TIMESTAMP()) AS HB_AGE_S
       FROM {D.T['RUN']}
      WHERE SCHEDULE_ID=@id AND STATUS IN ('RUNNING','QUEUED') ORDER BY ID DESC LIMIT 1""", {"id": sid})
    stale = bool(live) and (live.get("HB_AGE_S") is None or live["HB_AGE_S"] > engine.HEARTBEAT_STALE_MIN * 60)
    mine = engine.owns_run(live) if live else False
    # Ours but not in memory: an orphan (service restarted / hung, heartbeat gone) or a run still
    # QUEUED before it got a job id. Closing the row is the stop: a live owner's heartbeat sees it
    # and cancels, and run_schedule_once checks it before dispatching.
    if live and (mine or R.is_admin(user) or stale):
        who = user.get("username") or "unknown"
        host = live.get("HOST_NAME") or engine.INSTANCE
        msg = (f"Stopped by {who} from {engine.INSTANCE}"
               + (f" ({host} had stopped responding)" if stale
                  else f" (was {js_str(live['STATUS']).lower()} on {host})"))
        D.exec(f"""UPDATE {D.T['RUN']}
                 SET STATUS='FAILED', COMPLETED_AT=CURRENT_TIMESTAMP(), ERROR_MSG=@err,
                     DURATION_MS=DATEDIFF(MILLISECOND, STARTED_AT, CURRENT_TIMESTAMP())
               WHERE ID=@rid AND STATUS IN ('RUNNING','QUEUED')""", {"rid": live["ID"], "err": msg})
        D.exec(f"""UPDATE {D.T['SCHEDULE']} SET LAST_STATUS='FAILED'
               WHERE ID=@sid AND LAST_RUN_ID=@rid""", {"sid": sid, "rid": live["ID"]})
        return {"ok": True, "host": host, "remote": not mine, "message": msg}
    if live and not engine.owns_run(live):
        return _err(409, {"error": f"This dump is running on {live['HOST_NAME']}, not on {engine.INSTANCE}. "
                                   f"Open the Dump Scheduler on {live['HOST_NAME']} to stop it.",
                          "host": live["HOST_NAME"]})
    return _err(409, "No dump is running for this schedule")


# ── Live overlay for RUNNING rows ──────────────────────────────────────────────────────────────
def with_live(rows):
    res = []
    for row in rows:
        if row.get("STATUS") != "RUNNING" or not row.get("JOB_ID") or not engine.owns_run(row):
            res.append(row)
            continue
        j = None
        try:
            from . import dumps
            j = dumps.status(row["JOB_ID"])
        except Exception:  # noqa: BLE001
            j = None
        g = (lambda k: (j or {}).get(k))
        res.append({**row,
                    "liveFiles": (g("files") or 0) if j else None,
                    "liveSkipped": (g("skipped") or 0) if j else None,
                    "liveTotal": (g("total") or 0) if j else None,
                    "liveQueued": (g("status") == "queued") if j else None,
                    "liveQueuePos": (g("queuePos") or 0) if j else None,
                    "liveCurrent": (g("current") or None) if j else None,
                    "liveStaged": g("staged") if j and g("staged") is not None else None})
    return res


# ── GET /schedules/:id/runs ────────────────────────────────────────────────────────────────────
@router.get("/schedules/{sid}/runs")
def schedule_runs(sid: str, user: dict = Depends(require_auth)):
    return _guard(_runs_of)(user, _id(sid))


def _runs_of(user, sid):
    _row, bad = load_owned(user, sid)
    if bad:
        return bad
    ensure_cols()
    runs = D.query(f"""SELECT {RUN_COLS}{run_col()}{ran_col()}, {stale_expr()} FROM {D.T['RUN']}
      WHERE SCHEDULE_ID=@id ORDER BY ID DESC LIMIT 50""", {"id": sid})
    return out(with_live([with_start(r) for r in runs]))


# ── GET /runs ──────────────────────────────────────────────────────────────────────────────────
@router.get("/runs")
def recent_runs(request: Request, user: dict = Depends(require_auth)):
    return _guard(_recent)(user, request.query_params.get("limit"), request.query_params.get("owner"))


def _recent(user, limit_q, owner_q):
    lim = engine.js_parse_int(limit_q) if limit_q is not None else None
    limit = min(200, max(1, lim or 50))
    admin = R.is_admin(user)
    c = ensure_cols()
    owned = (f"{', s.ALLOWED_ROLES' if c['allowedRoles'] else ''}{', s.OWNER_USERNAME' if c['owner'] else ''}"
             f"{', s.VISIBILITY, s.SHARED_USERS, s.EVERYONE_ACCESS' if c['share'] else ''}")
    shared, want = _scope(user, owner_q)
    scan = limit if admin and not want and not shared else min(1000, limit * 20)
    feed = D.query(f"""SELECT r.ID, r.SCHEDULE_ID, r.TRIGGER_TYPE, r.STATUS, r.JOB_ID,
            r.STARTED_AT, r.COMPLETED_AT, r.DURATION_MS, r.ROWS_SYNCED, r.TIMING_INFO, r.ERROR_MSG,
            r.HOST_NAME, r.ORIGIN_HOST, r.HEARTBEAT_AT{run_col('r.')}{ran_col('r.')}, {stale_expr('r.')},
            s.ID AS SCHEDULE_EXISTS, s.NAME AS SCHEDULE_NAME, {engine.kind_sql('s.')}{owned}
     FROM {D.T['RUN']} r
     LEFT JOIN {D.T['SCHEDULE']} s ON s.ID = r.SCHEDULE_ID
     ORDER BY r.ID DESC LIMIT {int(scan)}""")
    vis = [r for r in feed if engine.owns_view_kind(r.get("VIEW_KIND"))]
    if not admin:
        vis = [r for r in vis if r.get("SCHEDULE_EXISTS") is not None and R.allowed_for(user, r)]
    vis = [r for r in vis if not want or R.norm_name(r.get("OWNER_USERNAME")) == want]
    vis = [r for r in vis if not shared or (r.get("SCHEDULE_EXISTS") is not None and R.shared_with_me(user, r))]
    vis = vis[:limit]
    drop = {"SCHEDULE_EXISTS", "ALLOWED_ROLES", "VISIBILITY", "SHARED_USERS", "EVERYONE_ACCESS"}
    return out(with_live([with_start({k: v for k, v in r.items() if k not in drop}) for r in vis]))


# ── GET /day-status ────────────────────────────────────────────────────────────────────────────
# The Dump Scheduler is a once-a-day activity, so the page's day tabs (Today, Yesterday, ...) ask
# per job and per day: was it due that day (its cron fires that day), and how did that day's
# latest run end. Due and no run = "Not run" for that day. Days are calendar days in DEFAULT_TZ.
@router.get("/day-status")
def day_status(request: Request, user: dict = Depends(require_auth)):
    return _guard(_day_status)(user, request.query_params.get("days"), request.query_params.get("owner"))


# "Does this cron fire on this calendar day" never changes, and each check is a slow cron step, so
# 100+ schedules x 7 days were re-worked on every page load. Cached by (cron, timezone, day).
_DUE_CACHE: dict = {}


def _due_on(cron_expr, tz, lo, hi):
    key = (str(cron_expr), str(tz), lo, hi)
    if key not in _DUE_CACHE:
        try:
            it = engine.parse_expression(cron_expr, tz, lo - 1000, None)
            due = engine.js_date_ms(it.next()) < hi
        except Exception:  # noqa: BLE001
            due = False
        if len(_DUE_CACHE) > 20000:
            _DUE_CACHE.clear()
        _DUE_CACHE[key] = due
    return _DUE_CACHE[key]


def _day_status(user, days_q, owner_q):
    from datetime import timedelta
    from zoneinfo import ZoneInfo
    n = min(14, max(1, engine.js_parse_int(days_q) or 7))
    tz = ZoneInfo(DEFAULT_TZ)
    today = datetime.now(tz).date()
    days = [today - timedelta(days=i) for i in range(n)]
    bounds = {d: (int(datetime.combine(d, datetime.min.time(), tz).timestamp() * 1000),
                  int(datetime.combine(d + timedelta(days=1), datetime.min.time(), tz).timestamp() * 1000))
              for d in days}

    def day_of(v):
        ms = engine.js_date_ms(v)
        if v is None or ms != ms:  # NaN
            return None, None
        return datetime.fromtimestamp(ms / 1000, tz).date(), ms

    scheds = _list(user, owner_q)
    ids = {r.get("ID") for r in scheds}
    ensure_cols()
    runs = D.query(f"""SELECT ID, SCHEDULE_ID, STATUS, STARTED_AT, ERROR_MSG FROM {D.T['RUN']}
      WHERE STARTED_AT >= DATEADD(DAY, -{n + 1}, CURRENT_TIMESTAMP()) ORDER BY ID DESC""")
    last = {}
    for r in runs:
        sid = r.get("SCHEDULE_ID")
        if sid not in ids:
            continue
        d, ms = day_of(r.get("STARTED_AT"))
        if d is None or d not in bounds:
            continue
        last.setdefault((sid, d), {"st": r.get("STATUS"), "at": engine.iso_ms(ms),
                                   "err": js_str(r.get("ERROR_MSG"))[:300] if r.get("ERROR_MSG") else None})
    out_map = {}
    for r in scheds:
        sid = r.get("ID")
        made, _ = day_of(r.get("CREATED_AT"))
        per = {}
        for d in days:
            lo, hi = bounds[d]
            due = False
            if r.get("ENABLED") and not truthy(r.get("RUN_ONCE")) and (made is None or made <= d):
                due = _due_on(r.get("CRON_EXPR"), r.get("TIMEZONE") or DEFAULT_TZ, lo, hi)
            run = last.get((sid, d))
            if due or run:
                per[d.isoformat()] = {"due": due, **(run or {})}
        out_map[str(sid)] = per
    return {"days": [d.isoformat() for d in days], "status": out_map}


# ── POST /preview ──────────────────────────────────────────────────────────────────────────────
@router.post("/preview")
async def preview(request: Request, user: dict = Depends(require_auth)):
    body = await _body(request)
    return await run_in_threadpool(_preview, body)


def _preview(body):
    g = (lambda k: get(body, k) if isinstance(body, dict) else UNDEF)
    cron_expr, tz = g("cronExpr"), g("timezone")
    if not truthy(cron_expr) or not engine.cron_validate(js_str(cron_expr)):
        return _err(400, "Invalid cron expression")
    try:
        sa, ea = g("startAt"), g("endAt")
        return {"next": engine.next_runs(js_str(cron_expr), tz if truthy(tz) else DEFAULT_TZ, 5,
                                         start_at=None if sa is UNDEF else sa, end_at=None if ea is UNDEF else ea)}
    except Exception as e:  # noqa: BLE001
        return _err(400, str(e))
