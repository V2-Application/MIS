"""Block a SYSTEM (one browser / the installed V2 Ask app on one PC), not a user - Admin > Sessions (11-Dec-2026).

A web page cannot read a PC's hardware id, and the IP is no good either (most users share the office
NAT, 103.29.220.152), so a device is a random id the server gives the browser in a long-lived,
http-only cookie (DEV_COOKIE, path /api/auth, 5 years) at its first sign-in or token refresh. The
installed app shares that browser's cookies, so it is the same device. Only the SHA-256 of the id is
stored: AUTH_REFRESH_TOKENS.DEVICE_HASH (which device a session is on) and AUTH_BLOCKED_DEVICES.

A blocked device is refused at sign-in and at token refresh, under EVERY account, and its live sessions
end at once. Limits, by nature of the web: a private window, another browser or clearing the site's
cookies is a new device.

Both schema changes are additive and made here, once per process (ensure()). Until they exist every
function below is a no-op, so sign-in never depends on them.
"""
import hashlib
import logging
import os
import re
import secrets
import threading

from . import authstore as db
from .env import AUTH_SCHEMA

log = logging.getLogger(__name__)

DEV_COOKIE = os.getenv("DEVICE_COOKIE_NAME") or "mis_dev"
DEV_MAX_AGE_S = 5 * 365 * 24 * 3600
BLOCKED = f"{AUTH_SCHEMA}.AUTH_BLOCKED_DEVICES"
REFRESH = f"{AUTH_SCHEMA}.AUTH_REFRESH_TOKENS"
BLOCK_ACTION, UNBLOCK_ACTION = "DEVICE_BLOCK", "DEVICE_UNBLOCK"
_ID_RE = re.compile(r"^[0-9a-f]{48}$")

_lock = threading.Lock()
_state = {"ready": False, "tried": False}


def ensure() -> bool:
    """Create the table and the column once; True when device tracking can be used."""
    if _state["ready"] or _state["tried"]:
        return _state["ready"]
    with _lock:
        if _state["ready"] or _state["tried"]:
            return _state["ready"]
        try:
            db.exec_(f"ALTER TABLE {REFRESH} ADD COLUMN IF NOT EXISTS device_hash VARCHAR(64)")
            db.exec_(f"""CREATE TABLE IF NOT EXISTS {BLOCKED} (
                           device_hash   VARCHAR(64)   NOT NULL,
                           user_agent    VARCHAR(500),
                           ip_address    VARCHAR(45),
                           from_user_id  NUMBER,
                           from_username VARCHAR(50),
                           reason        VARCHAR(200),
                           blocked_by    VARCHAR(50),
                           blocked_at    TIMESTAMP_LTZ DEFAULT CURRENT_TIMESTAMP(),
                           unblocked_by  VARCHAR(50),
                           unblocked_at  TIMESTAMP_LTZ)""")
            _state["ready"] = True
        except Exception as e:  # noqa: BLE001 - device blocking is off; sign-in goes on as before
            log.error("[devices] schema not ready, device blocking is off: %s", e)
        _state["tried"] = True
    return _state["ready"]


def hash_of(raw: str | None) -> str | None:
    return hashlib.sha256(raw.encode()).hexdigest() if raw else None


def cookie_id(request) -> str | None:
    """The browser's device id, if it sent a well-formed one."""
    v = str(request.cookies.get(DEV_COOKIE) or "")
    return v if _ID_RE.match(v) else None


def for_request(request) -> tuple[str | None, str | None]:
    """(hash to store/check, new raw id to set as a cookie or None). No-op until ensure() succeeds."""
    if not ensure():
        return None, None
    raw = cookie_id(request)
    if raw:
        return hash_of(raw), None
    raw = secrets.token_hex(24)
    return hash_of(raw), raw


def set_cookie(resp, raw: str | None, secure: bool) -> None:
    if raw:
        resp.set_cookie(DEV_COOKIE, raw, max_age=DEV_MAX_AGE_S, path="/api/auth",
                        httponly=True, samesite="lax", secure=secure)


def is_blocked(*hashes) -> bool:
    """True when any of these devices is blocked now. A failed lookup lets the sign-in through (logged):
    a Snowflake hiccup must not lock everybody out."""
    hs = sorted({h for h in hashes if h})
    if not hs or not ensure():
        return False
    try:
        ph = ", ".join(f"@h{i}" for i in range(len(hs)))
        return bool(db.one(f"SELECT 1 AS x FROM {BLOCKED} WHERE unblocked_at IS NULL AND device_hash IN ({ph}) LIMIT 1",
                           {f"h{i}": h for i, h in enumerate(hs)}))
    except Exception as e:  # noqa: BLE001
        log.error("[devices] blocked check failed, allowed: %s", e)
        return False


def stamp_session(token_hash: str, device_hash: str | None) -> None:
    """Give a session that started before device tracking its device (at its next refresh)."""
    if not device_hash or not ensure():
        return
    try:
        db.exec_(f"UPDATE {REFRESH} SET device_hash = @d WHERE token_hash = @h AND device_hash IS NULL",
                 {"d": device_hash, "h": token_hash})
    except Exception as e:  # noqa: BLE001
        log.error("[devices] could not stamp a session's device: %s", e)


BLOCKED_MESSAGE = "This system is blocked from V2 MIS. Contact your administrator."
