"""Who is signed in, where - the in-memory half of Admin > Sessions.

A SESSION is one row of APP_AUTH.AUTH_REFRESH_TOKENS (7 days; rotated only in its last 24 h). Its id
inside an access token is `sid` = the first 16 hex characters of the row's token_hash, so a token can
be matched to its row with no lookup at sign-in (the hash is of a 96-hex random secret; a prefix of
it gives nothing away).

Two things live here, in memory, because this service is ONE process (deploy/ecosystem.config.js):
  - LAST ACTIVE: every authenticated request stamps its sid (time, IP, app/browser). Writing that to
    Snowflake per request would keep a warehouse running all day; memory costs nothing. It starts
    empty after a restart - the Sessions page then shows the sign-in time until a user is seen again.
  - SIGNED OUT BY AN ADMIN: access tokens are stateless 8 h JWTs, so revoking the refresh row alone
    would leave the user working for up to 8 h. require_auth refuses a revoked sid at once. Each such
    sign-out is also written to the audit log (action SESSION_REVOKE, resource = sid), and the last
    9 h of those are read back after a restart, in the background so sign-in never waits on it.
"""
import logging
import threading
import time
from datetime import datetime, timezone

from . import authstore as db
from .authstore import T

log = logging.getLogger(__name__)

REVOKE_ACTION = "SESSION_REVOKE"
APP_MODE_HEADER = "x-client-mode"     # the frontend sends "app" when it runs as the installed PWA
APP_UA_MARK = "[app] "                # stored in front of the user agent of a session signed in from the app
_KEEP_S = 9 * 3600                    # an access token lives 8 h; keep a little longer
_MAX_SEEN = 5000

STARTED = datetime.now(timezone.utc)   # "last active" is known from here on
_lock = threading.Lock()
_seen: dict[str, tuple[float, str | None, str]] = {}   # sid -> (epoch s, ip, "app" | "browser")
_revoked: dict[str, float] = {}                         # sid -> epoch s when revoked
_load = {"done": False, "running": False, "next_try": 0.0}


def sid_of_hash(token_hash: str | None) -> str | None:
    return str(token_hash)[:16] if token_hash else None


def mode_of(request) -> str:
    return "app" if (request.headers.get(APP_MODE_HEADER) or "").strip().lower() == "app" else "browser"


def touch(sid: str, ip: str | None, mode: str) -> None:
    now = time.time()
    with _lock:
        _seen[sid] = (now, ip, mode)
        if len(_seen) > _MAX_SEEN:
            for k in [k for k, v in _seen.items() if now - v[0] > _KEEP_S]:
                _seen.pop(k, None)


def seen(sid: str):
    with _lock:
        return _seen.get(sid)


def revoke(sid: str) -> None:
    now = time.time()
    with _lock:
        _revoked[sid] = now
        _seen.pop(sid, None)
        for k in [k for k, t in _revoked.items() if now - t > _KEEP_S]:
            _revoked.pop(k, None)


def end_user_sessions(user_id, *, actor: dict | None = None, ip: str | None = None, reason: str = "",
                      keep_sid: str | None = None) -> int:
    """Sign a user out everywhere NOW: revoke their refresh rows AND refuse their live access tokens.

    Revoking only the refresh rows (what deactivate / delete / role change / password change did up to
    03-Dec-2026) left every access token the user already held working for up to 8 h. Each session is
    written to the audit log as SESSION_REVOKE, so the refusal also survives a restart.
    keep_sid: the caller's own session (changing your own password keeps you signed in here)."""
    if user_id is None:
        return 0
    live = db.rows(f"SELECT id, token_hash FROM {T['REFRESH']} WHERE user_id = @u AND revoked_at IS NULL",
                   {"u": user_id})
    ended = 0
    for r in live:
        sid = sid_of_hash(r.get("token_hash"))
        if keep_sid and sid == keep_sid:
            continue
        db.exec_(f"UPDATE {T['REFRESH']} SET revoked_at = CURRENT_TIMESTAMP() WHERE id = @id AND revoked_at IS NULL",
                 {"id": r["id"]})
        if sid:
            revoke(sid)
            db.audit(user_id=(actor or {}).get("id"), username=(actor or {}).get("username"), action=REVOKE_ACTION,
                     resource=sid, ip=ip, status="success", details=f"user {user_id}: {reason}"[:500])
        ended += 1
    return ended


def _load_recent() -> None:
    try:
        rows = db.rows(f"""SELECT resource, created_at FROM {T['AUDIT']}
                            WHERE action = @a AND status = 'success'
                              AND created_at > DATEADD(hour, -9, CURRENT_TIMESTAMP())""", {"a": REVOKE_ACTION})
        with _lock:
            for r in rows:
                if r.get("resource"):
                    _revoked.setdefault(str(r["resource"]), time.time())
            _load["done"] = True
    except Exception as e:  # noqa: BLE001 - Snowflake down or out of quota: try again in a minute
        log.warning("sessions: could not read recent sign-outs (%s); retrying in 60 s", e)
        _load["next_try"] = time.monotonic() + 60
    finally:
        _load["running"] = False


def is_revoked(sid: str) -> bool:
    if not _load["done"] and not _load["running"] and time.monotonic() >= _load["next_try"]:
        _load["running"] = True
        threading.Thread(target=_load_recent, name="sessions-load", daemon=True).start()
    with _lock:
        return sid in _revoked
