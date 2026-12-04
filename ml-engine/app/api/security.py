"""Authentication and authorisation for the /api routes - a line-for-line port of
mis-service/src/middleware/{auth,rbac,actingUser,aksReadOnly}.js. Same token, same rules,
same error bodies, so a page cannot tell which service answered.

    @router.get("/x")
    def x(user: dict = Depends(require_auth)): ...

    @router.post("/y", dependencies=[Depends(require_permission("admin:manage"))])
"""
import json
import re
import threading
import time

import jwt
from fastapi import Depends, Request

from . import authstore
from . import sessiontrack
from .env import JWT_SECRET
from .http import ApiError, client_ip

# ── Token ─────────────────────────────────────────────────────────────────────
def _decode(token: str) -> dict:
    # HS256 is what jsonwebtoken signs with by default; pinning it refuses alg=none / RS tricks.
    return jwt.decode(token, JWT_SECRET, algorithms=["HS256"])


# Tokens carry no permission list (auth.sign_access); it is read here by user id. 60 s cache, so a
# role change reaches a signed-in user within a minute (before, only at the next token refresh).
_PERM_TTL_S, _PERM_MAX = 60, 2000
_perm_cache: dict = {}
_perm_lock = threading.Lock()


def _permissions_of(user_id) -> list:
    now = time.monotonic()
    with _perm_lock:
        hit = _perm_cache.get(user_id)
        if hit and now - hit[1] <= _PERM_TTL_S:
            return hit[0]
    try:
        perms = authstore.user_permissions(user_id)
    except Exception as e:  # noqa: BLE001
        raise ApiError(503, f"Could not load your permissions: {e}")
    with _perm_lock:
        if len(_perm_cache) >= _PERM_MAX:
            _perm_cache.clear()
        _perm_cache[user_id] = (perms, now)
    return perms


def _with_permissions(user: dict) -> dict:
    """A token from before 04-Dec-2026 still carries its list; a new one gets it looked up."""
    if "permissions" not in user and user.get("id") is not None:
        user["permissions"] = _permissions_of(user["id"])
    return user


def _bearer(request: Request) -> str | None:
    h = request.headers.get("authorization") or ""
    return h[7:] if h.startswith("Bearer ") else None


# ── PST proxy: a service login acting for a real user (actingUser.js) ────────
PROXY_ROLE = "PST_PROXY"
PROXY_PATH_PREFIXES = ("/api/aks-saleplan/", "/api/aks-spaceplan/", "/api/aks-plan360/")
PROXY_WRITES = {
    "POST /api/aks-saleplan/month-plan-vet",
    "DELETE /api/aks-saleplan/month-plan-vet",
    "POST /api/aks-saleplan/month-plan-vet-review",
    "POST /api/aks-saleplan/month-plan-vet-publish",
    "POST /api/aks-saleplan/month-plan-approval",
    "DELETE /api/aks-saleplan/month-plan-approval",
    "POST /api/aks-plan360/rxl-refresh",
}
PROXY_READER_WRITES = {"POST /api/aks-plan360/rxl-refresh"}
READ_METHODS = {"GET", "HEAD"}
_EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")
_TTL_S, _CACHE_MAX = 300, 500
_cache: dict[str, tuple[dict, float]] = {}
_cache_lock = threading.Lock()


def is_proxy_token(user: dict) -> bool:
    return bool(user) and PROXY_ROLE in (user.get("roles") or [])


def _norm_email(v) -> str | None:
    e = str(v or "").strip().lower()
    return e if e and len(e) <= 100 and _EMAIL_RE.match(e) else None


def _resolve(email: str):
    """Found accounts are cached 5 min (bounded by real users); a miss is looked up again."""
    now = time.monotonic()
    with _cache_lock:
        hit = _cache.get(email)
        if hit and now - hit[1] <= _TTL_S:
            return hit[0]
    found = authstore.active_user_by_email(email)
    with _cache_lock:
        if found:
            if len(_cache) >= _CACHE_MAX:
                _cache.clear()
            _cache[email] = (found, now)
        else:
            _cache.pop(email, None)
    return found


def _acting_user(request: Request, proxy_user: dict) -> dict:
    url = request.url.path
    if not url.startswith(PROXY_PATH_PREFIXES):
        raise ApiError(403, "The PST proxy may only call the sale-plan, space-plan and Plan 360 APIs")
    email = _norm_email(request.headers.get("x-acting-user"))
    if not email:
        raise ApiError(403, "X-Acting-User (the planner's email) is required for the PST proxy")
    try:
        found = _resolve(email)
    except Exception as e:  # noqa: BLE001
        raise ApiError(503, f"Could not resolve the acting user: {e}")
    if found and (found["id"] == proxy_user.get("id") or PROXY_ROLE in (found.get("roles") or [])):
        raise ApiError(403, "X-Acting-User must name a person, not the PST service login")
    method = request.method.upper()
    if method not in READ_METHODS:
        call = f"{method} {url}"
        if not found and call not in PROXY_READER_WRITES:
            raise ApiError(403, "Read-only: this email has no active MIS account")
        if call not in PROXY_WRITES:
            raise ApiError(403, "The PST proxy may not make this change")
    ceiling = proxy_user.get("permissions") or []
    base = {"via": "pst-proxy", "proxy_id": proxy_user.get("id"), "email": email}
    if found:
        cap = set(ceiling)
        user = {**base, "id": found["id"], "username": found["username"], "full_name": found["full_name"],
                "permissions": [p for p in found["permissions"] if p in cap], "roles": []}
    else:
        user = {**base, "id": None, "username": f"pst:{email}", "full_name": email,
                "permissions": [p for p in ceiling if p.endswith(":view")], "roles": []}
    if method not in READ_METHODS:
        authstore.audit(user_id=user["id"], username=user["username"], action="PST_PROXY_WRITE",
                        resource=url[:255], status="attempt", ip=client_ip(request),
                        details=json.dumps({"via": "pst-proxy", "email": email, "method": request.method}))
    return user


# ── Dependencies ──────────────────────────────────────────────────────────────
def require_auth(request: Request) -> dict:
    cached = getattr(request.state, "user", None)
    if cached is not None:
        return cached
    token = _bearer(request)
    if not token:
        raise ApiError(401, "Authentication required")
    try:
        user = _decode(token)
    except jwt.ExpiredSignatureError:
        raise ApiError(401, {"error": "Token expired", "code": "TOKEN_EXPIRED"})
    except jwt.PyJWTError:
        raise ApiError(401, "Invalid token")
    user = _with_permissions(user)
    if is_proxy_token(user):
        user = _acting_user(request, user)
    else:
        # Admin > Sessions: refuse a session an administrator signed out (the refresh row is revoked
        # too, so the 401 ends in /login), and stamp "last active". Tokens from before 03-Dec-2026
        # carry no sid; they gain one at their next refresh.
        sid = user.get("sid")
        if sid:
            if sessiontrack.is_revoked(sid):
                raise ApiError(401, {"error": "Your session was signed out by an administrator.", "code": "SESSION_REVOKED"})
            sessiontrack.touch(sid, client_ip(request), sessiontrack.mode_of(request))
    request.state.user = user
    return user


def require_permission(permission: str):
    def dep(user: dict = Depends(require_auth)) -> dict:
        if permission not in (user.get("permissions") or []):
            raise ApiError(403, {"error": "Insufficient permissions", "required": permission})
        return user
    return dep


def require_any(permissions: list[str]):
    def dep(user: dict = Depends(require_auth)) -> dict:
        have = user.get("permissions") or []
        if not any(p in have for p in permissions):
            raise ApiError(403, {"error": "Insufficient permissions", "required": permissions})
        return user
    return dep


def has_permission(user: dict, permission: str) -> bool:
    return permission in (user.get("permissions") or [])


# ── VIEWER PLUS read-only guard for /api/aks-* (aksReadOnly.js) ─────────────────
_RO_ROLE, _RO_EXEMPT = "VIEWER PLUS", {"SUPER_ADMIN", "ADMIN"}
_EXPORT_RX = re.compile(r"(export|download|xlsx|csv)", re.I)
_BLOCK_IN_EXPORT_RX = re.compile(r"(save|delete|approv|upload|commit)", re.I)
_READ_RX = [re.compile(p) for p in (
    r"-agg$", r"preview$", r"summary$", r"/opt-pr-raw$", r"/cont-result$", r"/datav2-result$",
    r"/gandola-report/(result|template|template-all|template-part|part-csv)$",
    r"/var-stock/[^/]+/(rows|values)$", r"/(growth|verticle-day)/fetch$",
    r"/month-plan-day-wise-live-averages$", r"/auto-pipeline/validate$")]


def _read_only_user(user: dict) -> bool:
    roles = user.get("roles") or []
    return _RO_ROLE in roles and not any(r in _RO_EXEMPT for r in roles)


def _allowed_write(path: str) -> bool:
    if _EXPORT_RX.search(path) and not _BLOCK_IN_EXPORT_RX.search(re.sub("saved-export", "", path, flags=re.I)):
        return True
    return any(rx.search(path) for rx in _READ_RX)


def aks_read_only_block(request: Request):
    """A JSON body to answer 403 with, or None. Missing/bad tokens are left to require_auth."""
    if request.method in ("GET", "HEAD", "OPTIONS") or not request.url.path.startswith("/api/aks-"):
        return None
    token = _bearer(request)
    if not token:
        return None
    try:
        user = _decode(token)
    except jwt.PyJWTError:
        return None
    if not _read_only_user(user) or _allowed_write(request.url.path):
        return None
    return {"error": "View-only access (VIEWER PLUS): you can view, export and download in the Akash "
                     "module, but not run, save or edit.", "code": "AKS_READ_ONLY"}
