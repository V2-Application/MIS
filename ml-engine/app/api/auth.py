"""/api/auth - sign-in, refresh, sign-out, change / forgot / reset password.

Line-for-line port of mis-service/src/routes/auth.js: same tables (APP_AUTH), same token (HS256,
8 h, JWT_SECRET), same refresh cookie ("<raw>.<hmac-sha256(JWT_SECRET, raw)>", 7 days, path
/api/auth, httpOnly, SameSite=Lax, Secure over https), same messages and status codes. bcrypt
hashes are interchangeable with the Node bcrypt package, so accounts carry over untouched.

Routes are plain `def` so FastAPI runs them on its thread pool: bcrypt (12 rounds, ~250 ms) and
the Snowflake calls block.
"""
import hashlib
import hmac
import logging
import os
import re
import secrets
import threading
import time
from datetime import datetime, timezone
from typing import Any

import bcrypt
import jwt
from fastapi import APIRouter, Body, Depends, Request
from fastapi.responses import JSONResponse

from . import authstore as db
from . import devices, login_crypto
from .authstore import T, audit
from .common import parallel
from .env import JWT_SECRET
from .http import ApiError, client_ip
from .jsjson import JsJSONResponse, iso_z
from .origins import normalize_origin
from .security import require_auth
from .sessiontrack import APP_UA_MARK, end_user_sessions, mode_of, sid_of_hash

log = logging.getLogger(__name__)
router = APIRouter()

RT_COOKIE = os.getenv("RT_COOKIE_NAME") or "mis_rt"
ACCESS_EXPIRY_S = 8 * 3600
REFRESH_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000
MAX_FAILED = 5
LOCKOUT_MS = 15 * 60 * 1000
BCRYPT_ROUNDS = 12
ROTATE_THRESHOLD_MS = 24 * 60 * 60 * 1000
EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]{2,}$")


# ── bcrypt, as the Node package does it (UTF-8, first 72 bytes) ───────────────
def _pw(p) -> bytes:
    return str(p).encode("utf-8")[:72]


def hash_password(p) -> str:
    return bcrypt.hashpw(_pw(p), bcrypt.gensalt(BCRYPT_ROUNDS)).decode()


def check_password(p, h) -> bool:
    try:
        return bool(h) and bcrypt.checkpw(_pw(p), str(h).encode())
    except ValueError:                                   # malformed stored hash
        return False


_dummy_hash = None


def _burn_compare(p) -> None:
    """Spend a real bcrypt compare on an unknown user so the reply time does not tell."""
    global _dummy_hash
    if _dummy_hash is None:
        _dummy_hash = hash_password("not-a-real-password")
    check_password(p, _dummy_hash)


# ── Access: permissions + roles + the permission catalogue ───────────────────
_CATALOG_TTL_S = 60
_catalog, _catalog_at = None, 0.0
_catalog_lock = threading.Lock()


def permission_catalog() -> dict:
    global _catalog, _catalog_at
    with _catalog_lock:
        if _catalog is not None and time.monotonic() - _catalog_at < _CATALOG_TTL_S:
            return _catalog
    out: dict[str, list] = {}
    for r in db.rows(f"SELECT module, action FROM {T['PERMISSIONS']} ORDER BY module, action"):
        out.setdefault(r["module"], []).append(r["action"])
    with _catalog_lock:
        _catalog, _catalog_at = out, time.monotonic()
    return out


def load_access(user_id: int) -> dict:
    permissions, roles, catalog = parallel(lambda: db.user_permissions(user_id),
                                           lambda: db.user_roles(user_id), permission_catalog)
    return {"permissions": permissions, "roles": roles, "catalog": catalog}


# ── Tokens ───────────────────────────────────────────────────────────────────
def _sha256(s: str) -> str:
    return hashlib.sha256(s.encode()).hexdigest()


def _rt_sig(raw: str) -> str:
    return hmac.new(JWT_SECRET.encode(), raw.encode(), hashlib.sha256).hexdigest()


def _rt_verified(cookie) -> str | None:
    """The <raw> part of a refresh cookie whose HMAC matches the CURRENT secret, else None."""
    v = str(cookie or "")
    i = v.rfind(".")
    if i <= 0:
        return None
    raw, got = v[:i], v[i + 1:]
    return raw if hmac.compare_digest(got.lower(), _rt_sig(raw)) and re.fullmatch(r"[0-9a-fA-F]+", got) else None


def _num(v):
    return int(v) if v is not None and float(v).is_integer() else v


def sign_access(user: dict, permissions: list, roles: list, sid: str | None = None) -> str:
    """sid ties the token to its session (refresh-token row) - see sessiontrack.py.
    The permission list is NOT put in the token (04-Dec-2026): after the per-page RBAC it reached
    512 names / ~11 KB for an admin, the Authorization header passed the 16 KB limit and every call
    failed with 431. security.require_auth loads it by user id instead (cached 60 s)."""
    now = int(time.time())
    payload = {"id": _num(user["id"]), "username": user["username"], "email": user.get("email"),
               "full_name": user.get("full_name"), "roles": roles or [],
               "iat": now, "exp": now + ACCESS_EXPIRY_S}
    if sid:
        payload["sid"] = sid
    return jwt.encode(payload, JWT_SECRET, algorithm="HS256")


def _session_ua(request: Request) -> str:
    """The user agent stored with a session, marked when it comes from the installed app (Sessions page)."""
    ua = request.headers.get("user-agent") or ""
    return f"{APP_UA_MARK}{ua}" if mode_of(request) == "app" else ua


def issue_tokens(user: dict, permissions: list, ip, ua, roles, device_hash: str | None = None) -> tuple[str, str]:
    raw = secrets.token_hex(48)
    h = _sha256(raw)
    access = sign_access(user, permissions, roles, sid_of_hash(h))
    # device_hash only once devices.ensure() has added the column (it is None until then).
    dcol, dval = (", device_hash", ", @dev") if device_hash else ("", "")
    db.exec_(f"""INSERT INTO {T['REFRESH']} (user_id, token_hash, ip_address, user_agent, expires_at{dcol})
                 SELECT @uid, @hash, @ip, @ua, DATEADD(millisecond, @ms, CURRENT_TIMESTAMP()){dval}""",
             {"uid": user["id"], "hash": h, "ip": str(ip)[:45] if ip else None,
              "ua": (ua or "")[:500] or None, "ms": REFRESH_EXPIRY_MS, "dev": device_hash})
    return access, f"{raw}.{_rt_sig(raw)}"


def _is_https(request: Request) -> bool:
    if request.url.scheme == "https":
        return True
    xfp = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
    if xfp == "https":
        return True
    return bool(re.match(r"^https://", request.headers.get("origin") or "", re.I))


def _rt_secure(request: Request) -> bool:
    return os.getenv("NODE_ENV") == "production" or _is_https(request)


def _set_rt(resp, request: Request, value: str, max_age_ms: int) -> None:
    resp.set_cookie(RT_COOKIE, value, max_age=max(int(max_age_ms // 1000), 0), path="/api/auth",
                    httponly=True, samesite="lax", secure=_rt_secure(request))


def _clear_rt(resp) -> None:
    # Express res.clearCookie's exact header (Starlette's delete_cookie writes `""` and Max-Age=0).
    resp.headers.append("set-cookie", f"{RT_COOKIE}=; Path=/api/auth; Expires=Thu, 01 Jan 1970 00:00:00 GMT")


def _user_out(user: dict, must_change, permissions, roles) -> dict:
    return {"id": _num(user["id"]), "username": user["username"], "email": user.get("email"),
            "full_name": user.get("full_name"), "must_change_password": bool(must_change),
            "permissions": permissions, "roles": roles}


def _body(body) -> dict:
    return body if isinstance(body, dict) else {}


def _future(ts) -> bool:
    if ts is None:
        return False
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    return ts > datetime.now(timezone.utc)


def _ms_until(ts) -> float:
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    return (ts - datetime.now(timezone.utc)).total_seconds() * 1000


# ── POST /login ──────────────────────────────────────────────────────────────
@router.get("/login-key")
def login_key():
    """The public key and a one-time nonce the sign-in page encrypts the password with (login_crypto.py)."""
    return JSONResponse(login_crypto.issue(), headers={"Cache-Control": "no-store"})


def _require_encrypted(username) -> bool:
    """A plain-text password is REFUSED (owner, 03-Dec-2026: LOGIN_REQUIRE_ENCRYPTED=1 - no plain-text
    sign-in was seen in the audit log once the encrypted page went live). LOGIN_REQUIRE_ENCRYPTED=0
    turns it off. LOGIN_PLAINTEXT_USERS (comma-separated, default "pst-proxy") still may: the PST
    service is a program signing in server to server, not a browser that can encrypt."""
    if (os.getenv("LOGIN_REQUIRE_ENCRYPTED") or "1").strip() == "0":
        return False
    allowed = {u.strip().lower() for u in (os.getenv("LOGIN_PLAINTEXT_USERS") or "pst-proxy").split(",") if u.strip()}
    return str(username or "").strip().lower() not in allowed


@router.post("/login")
def login(request: Request, body: Any = Body(None)):
    b = _body(body)
    username, password = b.get("username"), b.get("password")
    ip, ua = client_ip(request), _session_ua(request)
    plain = False
    if b.get("password_enc") is not None:
        try:
            password = login_crypto.open_password(b.get("password_enc"), b.get("kid"))
        except login_crypto.LoginCryptoError as e:
            if e.code == "stale":
                raise ApiError(400, {"error": "The sign-in page was out of date - please try again.",
                                     "code": "LOGIN_KEY_STALE"})
            raise ApiError(400, "Username and password are required")
    elif password is not None:
        plain = True
        if _require_encrypted(username):
            audit(username=str(username or "")[:50], action="LOGIN", ip=ip, status="blocked",
                  details="plain-text password refused (LOGIN_REQUIRE_ENCRYPTED)")
            raise ApiError(400, {"error": "Please reload the page and sign in again.", "code": "LOGIN_ENCRYPTION_REQUIRED"})
    if not username or not password:
        raise ApiError(400, "Username and password are required")
    if not isinstance(username, str) or not isinstance(password, str):
        raise ApiError(400, "Username and password are required")
    # A blocked system (Admin > Sessions > Block system) may not sign in under any account.
    dev_hash, dev_new = devices.for_request(request)
    if devices.is_blocked(dev_hash):
        audit(username=username[:50], action="LOGIN", ip=ip, status="blocked", details="Device blocked")
        raise ApiError(403, {"error": devices.BLOCKED_MESSAGE, "code": "DEVICE_BLOCKED"})

    user = db.one(f"""SELECT id, username, email, full_name, password_hash, is_active,
                             failed_attempts, locked_until, must_change_password
                        FROM {T['USERS']} WHERE LOWER(username) = @u""", {"u": username.strip().lower()})
    if not user:
        _burn_compare(password)
        audit(username=username, action="LOGIN", ip=ip, status="failed", details="Unknown user")
        raise ApiError(401, "Invalid credentials")
    if not user["is_active"]:
        audit(user_id=user["id"], username=user["username"], action="LOGIN", ip=ip, status="blocked", details="Inactive")
        raise ApiError(401, "Your account is blocked. Contact your administrator.")
    if _future(user["locked_until"]):
        import math
        mins = math.ceil(_ms_until(user["locked_until"]) / 60000)
        audit(user_id=user["id"], username=user["username"], action="LOGIN", ip=ip, status="blocked", details="Locked")
        raise ApiError(429, f"Account locked. Try again in {mins} minute(s).")

    if not check_password(password, user["password_hash"]):
        attempts = int(user["failed_attempts"] or 0) + 1
        lock = attempts >= MAX_FAILED
        lock_sql = f"DATEADD(millisecond, {LOCKOUT_MS}, CURRENT_TIMESTAMP())" if lock else "NULL"
        db.exec_(f"UPDATE {T['USERS']} SET failed_attempts = @att, locked_until = {lock_sql} WHERE id = @id",
                 {"id": user["id"], "att": attempts})
        audit(user_id=user["id"], username=user["username"], action="LOGIN", ip=ip, status="failed",
              details=f"Attempt {attempts}")
        raise ApiError(429 if lock else 401,
                       "Too many failed attempts. Account locked for 15 minutes." if lock else "Invalid credentials")

    _, access = parallel(
        lambda: db.exec_(f"""UPDATE {T['USERS']} SET failed_attempts = 0, locked_until = NULL,
                                    last_login = CURRENT_TIMESTAMP(), last_ip = @ip WHERE id = @id""",
                         {"id": user["id"], "ip": ip[:45] if ip else None}),
        lambda: load_access(user["id"]))
    token, refresh = issue_tokens(user, access["permissions"], ip, ua, access["roles"], dev_hash)
    audit(user_id=user["id"], username=user["username"], action="LOGIN", ip=ip, status="success",
          details="plain-text password (not encrypted)" if plain else None)

    resp = JsJSONResponse({"access_token": token,
                           "user": _user_out(user, user["must_change_password"], access["permissions"], access["roles"]),
                           "permission_catalog": access["catalog"]})
    _set_rt(resp, request, refresh, REFRESH_EXPIRY_MS)
    devices.set_cookie(resp, dev_new, _rt_secure(request))
    return resp


# ── POST /refresh ────────────────────────────────────────────────────────────
def _rt_invalid():
    resp = JSONResponse(status_code=401, content={"error": "Session expired. Please log in again.", "code": "RT_INVALID"})
    _clear_rt(resp)
    return resp


@router.post("/refresh")
def refresh(request: Request):
    cookie = request.cookies.get(RT_COOKIE)
    if not cookie:
        raise ApiError(401, {"error": "No refresh token", "code": "NO_RT"})
    raw = _rt_verified(cookie)
    if not raw:
        return _rt_invalid()
    h = _sha256(raw)
    dev_col = ", t.device_hash" if devices.ensure() else ""
    rec = db.one(f"""SELECT t.user_id, t.expires_at{dev_col},
                            u.id, u.username, u.email, u.full_name, u.is_active, u.must_change_password
                       FROM {T['REFRESH']} t
                       LEFT JOIN {T['USERS']} u ON u.id = t.user_id
                      WHERE t.token_hash = @hash AND t.revoked_at IS NULL
                        AND t.expires_at > CURRENT_TIMESTAMP()""", {"hash": h})
    if not rec:
        return _rt_invalid()
    if not rec["id"] or not rec["is_active"]:
        raise ApiError(401, {"error": "Your account is blocked. Contact your administrator.", "code": "USER_INACTIVE"})
    # Device: a session from before device tracking gets this browser's id now; a blocked one ends.
    dev_hash, dev_new = devices.for_request(request)
    row_dev = rec.get("device_hash")
    if devices.is_blocked(dev_hash, row_dev):
        db.exec_(f"UPDATE {T['REFRESH']} SET revoked_at = CURRENT_TIMESTAMP() WHERE token_hash = @hash AND revoked_at IS NULL",
                 {"hash": h})
        resp = JSONResponse(status_code=401, content={"error": devices.BLOCKED_MESSAGE, "code": "DEVICE_BLOCKED"})
        _clear_rt(resp)
        return resp
    if dev_hash and not row_dev:
        devices.stamp_session(h, dev_hash)

    user = {k: rec[k] for k in ("id", "username", "email", "full_name")}
    access = load_access(user["id"])
    remaining = _ms_until(rec["expires_at"])
    out_user = _user_out(user, rec["must_change_password"], access["permissions"], access["roles"])

    if remaining < ROTATE_THRESHOLD_MS:
        db.exec_(f"UPDATE {T['REFRESH']} SET revoked_at = CURRENT_TIMESTAMP() WHERE token_hash = @hash AND revoked_at IS NULL",
                 {"hash": h})
        token, new_rt = issue_tokens(user, access["permissions"], client_ip(request),
                                     _session_ua(request), access["roles"], row_dev or dev_hash)
        resp = JsJSONResponse({"access_token": token, "user": out_user, "permission_catalog": access["catalog"]})
        _set_rt(resp, request, new_rt, REFRESH_EXPIRY_MS)
        devices.set_cookie(resp, dev_new, _rt_secure(request))
        return resp

    token = sign_access(user, access["permissions"], access["roles"], sid_of_hash(h))
    resp = JsJSONResponse({"access_token": token, "user": out_user, "permission_catalog": access["catalog"]})
    _set_rt(resp, request, cookie, int(remaining))
    devices.set_cookie(resp, dev_new, _rt_secure(request))
    return resp


# ── POST /logout, GET /me ────────────────────────────────────────────────────
@router.post("/logout")
def logout(request: Request, user: dict = Depends(require_auth)):
    cookie = request.cookies.get(RT_COOKIE)
    raw = str(cookie).split(".")[0] if cookie else None
    if raw:
        db.exec_(f"UPDATE {T['REFRESH']} SET revoked_at = CURRENT_TIMESTAMP() WHERE token_hash = @hash",
                 {"hash": _sha256(raw)})
        audit(user_id=user.get("id"), username=user.get("username"), action="LOGOUT", ip=client_ip(request), status="success")
    resp = JsJSONResponse({"message": "Logged out"})
    _clear_rt(resp)
    return resp


@router.get("/me")
def me(user: dict = Depends(require_auth)):
    row, access = parallel(
        lambda: db.one(f"""SELECT id, username, email, full_name, last_login, created_at, must_change_password
                             FROM {T['USERS']} WHERE id = @id AND is_active = TRUE""", {"id": user.get("id")}),
        lambda: load_access(user.get("id")))
    if not row:
        raise ApiError(404, "User not found")
    out = {k: (iso_z(v) if isinstance(v, datetime) else v) for k, v in row.items()}
    return JsJSONResponse({**out, "permissions": access["permissions"], "roles": access["roles"],
                           "permission_catalog": access["catalog"]})


# ── POST /change-password ────────────────────────────────────────────────────
def _strength_error(p: str):
    if len(p) < 8:
        return "Password must be at least 8 characters"
    if not re.search(r"[A-Z]", p) or not re.search(r"[0-9]", p):
        return "Password must contain at least one uppercase letter and one number"
    return None


@router.post("/change-password")
def change_password(request: Request, body: Any = Body(None), user: dict = Depends(require_auth)):
    b = _body(body)
    cur_pw, new_pw = b.get("current_password"), b.get("new_password")
    if not cur_pw or not new_pw:
        raise ApiError(400, "Both current and new password are required")
    err = _strength_error(str(new_pw))
    if err:
        raise ApiError(400, err)
    cur = db.one(f"SELECT password_hash FROM {T['USERS']} WHERE id = @id", {"id": user.get("id")})
    if not cur or not check_password(cur_pw, cur["password_hash"]):
        raise ApiError(400, "Current password is incorrect")
    db.exec_(f"""UPDATE {T['USERS']} SET password_hash = @hash, must_change_password = FALSE,
                        updated_at = CURRENT_TIMESTAMP() WHERE id = @id""",
             {"id": user.get("id"), "hash": hash_password(new_pw)})
    # Whoever else holds this account (a stolen cookie, an old device) is signed out; this session stays.
    try:
        end_user_sessions(user.get("id"), actor=user, ip=client_ip(request), reason="password changed",
                          keep_sid=user.get("sid"))
    except Exception:  # noqa: BLE001 - the password IS changed; a failed sign-out must not say otherwise
        log.exception("[change-password] could not end the other sessions")
    audit(user_id=user.get("id"), username=user.get("username"), action="CHANGE_PASSWORD",
          ip=client_ip(request), status="success")
    return JsJSONResponse({"message": "Password changed successfully"})


# ── POST /forgot-password ────────────────────────────────────────────────────
# ONE reply whatever happened (security review 03-Dec-2026): "not registered", "disabled", "no email on
# file" and the masked address told anyone which usernames and emails exist - and with 5 wrong
# passwords per account that was a list to lock everyone out with. Why no mail went out is in the
# audit log (FORGOT_PASSWORD, status failed). A failed token write or SMTP error still answers an error.
FORGOT_REPLY = ("If that username or email belongs to an active account with an email address on file, "
                "a password reset link has been sent to it. The link expires in 1 hour.")


def _forgot_reply():
    return JsJSONResponse({"message": FORGOT_REPLY})


def _trusted_reset_hosts() -> set[str]:
    out = set()
    for v in [*(os.getenv("APP_URL_ALLOWED_HOSTS") or "").split(","),
              *(os.getenv("ALLOWED_ORIGINS") or "").split(","), os.getenv("APP_URL")]:
        n = normalize_origin(v)
        if n:
            out.add(n["hostname"])
    return out


def resolve_app_origin(request: Request, body: dict) -> str:
    """The base of the mailed reset link. The page's own origin is used only when its host is
    CONFIGURED (APP_URL / ALLOWED_ORIGINS / APP_URL_ALLOWED_HOSTS); otherwise APP_URL.

    VAPT 03-Dec-2026: any https://*.company-domain origin from the request body used to be accepted,
    so anyone could have a real reset email sent to a victim whose link carried the token to a
    company subdomain the attacker controls (or one that logs URLs)."""
    trusted = _trusted_reset_hosts()
    for c in (body.get("origin"), request.headers.get("origin"), request.headers.get("referer")):
        n = normalize_origin(c)
        if not n:
            continue
        if n["hostname"] in trusted:
            return n["origin"]
        log.warning('[forgot-password] ignoring origin "%s" for the reset link - add "%s" to '
                    'APP_URL_ALLOWED_HOSTS to allow it', n["origin"], n["hostname"])
    env = normalize_origin(os.getenv("APP_URL"))
    if env:
        return env["origin"]
    via = normalize_origin(f"{request.url.scheme or 'http'}://{request.headers.get('host') or ''}")
    if via and via["hostname"] in trusted:
        return via["origin"]
    return "http://localhost:5174"


def mask_email(email) -> str:
    lp, _, domain = str(email).partition("@")
    if not domain:
        return "***"
    head = lp[:min(2, len(lp))]
    return f"{head}{'*' * max(len(lp) - len(head), 1)}@{domain}"


def _reset_html(name: str, link: str) -> str:
    return f"""
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Password Reset</title>
</head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:32px 16px;">
    <tr><td align="center">
      <table width="480" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
        <tr>
          <td style="background:#1e40af;padding:24px 32px;text-align:center;">
            <p style="margin:0;color:#ffffff;font-size:18px;font-weight:700;letter-spacing:0.5px;">Demand Forecasting System</p>
            <p style="margin:4px 0 0;color:#bfdbfe;font-size:12px;">V2 Retail · Internal Portal</p>
          </td>
        </tr>
        <tr>
          <td style="padding:32px 32px 24px;">
            <p style="margin:0 0 8px;font-size:14px;color:#111827;font-weight:600;">Hi {name},</p>
            <p style="margin:0 0 20px;font-size:13px;color:#4b5563;line-height:1.6;">
              We received a request to reset your password. Click the button below to set a new password.
              This link is valid for <strong>1 hour</strong>.
            </p>
            <div style="text-align:center;margin:24px 0;">
              <a href="{link}"
                 style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;
                        padding:12px 32px;border-radius:8px;font-size:14px;font-weight:600;
                        letter-spacing:0.3px;">
                Reset My Password
              </a>
            </div>
            <p style="margin:20px 0 0;font-size:12px;color:#6b7280;line-height:1.5;">
              If you didn't request this, you can safely ignore this email.
              Your password will not change unless you click the link above.
            </p>
            <p style="margin:8px 0 0;font-size:11px;color:#9ca3af;word-break:break-all;">
              Or paste this link in your browser:<br>
              <a href="{link}" style="color:#2563eb;">{link}</a>
            </p>
          </td>
        </tr>
        <tr>
          <td style="background:#f9fafb;border-top:1px solid #e5e7eb;padding:16px 32px;text-align:center;">
            <p style="margin:0;font-size:11px;color:#9ca3af;">
              V2 Retail · Demand Forecasting Team · Internal use only
            </p>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>"""


def send_mail(to: str, subject: str, html: str) -> None:
    """One SMTP setup for the whole app (utils/mailer.js's): see app/api/mailer.py."""
    from .mailer import send_mail as _send
    _send(to, subject, html)


@router.post("/forgot-password")
def forgot_password(request: Request, body: Any = Body(None)):
    b = _body(body)
    ident = b["username"].strip() if isinstance(b.get("username"), str) else ""
    looks_email = "@" in ident
    if not ident:
        raise ApiError(400, "Username or email is required")
    if len(ident) > 100:
        raise ApiError(400, "Username or email is too long")
    if looks_email and not EMAIL_RE.match(ident):
        raise ApiError(400, "Enter a valid email address (e.g. name@company.com)")
    ip = client_ip(request)

    try:
        user = db.one(f"""SELECT id, username, email, full_name, is_active FROM {T['USERS']}
                           WHERE LOWER(username) = @u OR LOWER(COALESCE(email, '')) = @u""", {"u": ident.lower()})
    except Exception:  # noqa: BLE001
        log.exception("[forgot-password] account lookup failed")
        raise ApiError(503, "Could not reach the account database - please try again.")

    if not user:
        audit(username=ident[:50], action="FORGOT_PASSWORD", ip=ip, status="failed", details="no such account — no email sent")
        return _forgot_reply()
    if not user["is_active"]:
        audit(user_id=user["id"], username=user["username"], action="FORGOT_PASSWORD", ip=ip, status="failed",
              details="account inactive — no email sent")
        return _forgot_reply()
    if not user["email"]:
        audit(user_id=user["id"], username=user["username"], action="FORGOT_PASSWORD", ip=ip, status="failed",
              details="no email on file — no email sent")
        return _forgot_reply()

    raw = secrets.token_hex(32)
    try:
        with db.transaction() as tx:
            db.exec_(f"UPDATE {T['RESET']} SET used_at = CURRENT_TIMESTAMP() WHERE user_id = @uid AND used_at IS NULL",
                     {"uid": user["id"]}, conn=tx)
            db.exec_(f"""INSERT INTO {T['RESET']} (user_id, token_hash, expires_at, ip_address)
                         SELECT @uid, @hash, DATEADD(hour, 1, CURRENT_TIMESTAMP()), @ip""",
                     {"uid": user["id"], "hash": _sha256(raw), "ip": ip[:45] or None}, conn=tx)
    except Exception as e:  # noqa: BLE001
        log.exception("[forgot-password] token write failed")
        raise ApiError(503, "Could not store the reset token - please try again.")

    app_url = resolve_app_origin(request, b)
    link = f"{app_url}/reset-password?token={raw}"
    try:
        send_mail(user["email"], "Reset Your Password – Demand Forecasting System",
                  _reset_html(user["full_name"] or user["username"], link))
    except Exception as e:  # noqa: BLE001
        log.exception("[forgot-password] SMTP error")
        raise ApiError(500, "The reset email could not be sent - please try again, or contact your administrator.")
    audit(user_id=user["id"], username=user["username"], action="FORGOT_PASSWORD", ip=ip, status="success",
          details=f"link origin {app_url}")
    return _forgot_reply()


# ── POST /reset-password ─────────────────────────────────────────────────────
@router.post("/reset-password")
def reset_password(request: Request, body: Any = Body(None)):
    b = _body(body)
    token, new_pw = b.get("token"), b.get("new_password")
    if not token or not new_pw:
        raise ApiError(400, "Token and new password are required")
    err = _strength_error(str(new_pw))
    if err:
        raise ApiError(400, err)
    rec = db.one(f"""SELECT rt.id, rt.user_id, u.username, u.is_active
                       FROM {T['RESET']} rt JOIN {T['USERS']} u ON rt.user_id = u.id
                      WHERE rt.token_hash = @hash AND rt.used_at IS NULL
                        AND rt.expires_at > CURRENT_TIMESTAMP()""", {"hash": _sha256(str(token))})
    if not rec or not rec["is_active"]:
        raise ApiError(400, "This reset link is invalid or has expired. Please request a new one.")
    new_hash = hash_password(new_pw)
    # Refresh rows AND live access tokens (the in-transaction UPDATE below alone left them working 8 h).
    try:
        end_user_sessions(rec["user_id"], ip=client_ip(request), reason="password reset by email link")
    except Exception:  # noqa: BLE001
        log.exception("[reset-password] could not end the sessions")
    with db.transaction() as tx:
        db.exec_(f"""UPDATE {T['USERS']} SET password_hash = @hash, must_change_password = FALSE,
                            failed_attempts = 0, locked_until = NULL, updated_at = CURRENT_TIMESTAMP()
                      WHERE id = @uid""", {"uid": rec["user_id"], "hash": new_hash}, conn=tx)
        db.exec_(f"UPDATE {T['RESET']} SET used_at = CURRENT_TIMESTAMP() WHERE id = @id", {"id": rec["id"]}, conn=tx)
        db.exec_(f"UPDATE {T['REFRESH']} SET revoked_at = CURRENT_TIMESTAMP() WHERE user_id = @uid AND revoked_at IS NULL",
                 {"uid": rec["user_id"]}, conn=tx)
    audit(user_id=rec["user_id"], username=rec["username"], action="RESET_PASSWORD", ip=client_ip(request), status="success")
    return JsJSONResponse({"message": "Password reset successfully. You can now log in with your new password."})
