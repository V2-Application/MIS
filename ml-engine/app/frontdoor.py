"""The MIS front door: what mis-service/src/index.js did around the routes, for the day this
process answers the browser on :3101 itself (the last step of the Node -> Python merge).

    (default)          install everything below - this process answers the browser
    MIS_FRONT_DOOR=0   off: open CORS, no rate limits (running the engine bare for a test)

1. Security headers - helmet's defaults plus the API's own CSP ('none' everywhere, sandbox).
2. CORS - any company host over https, any private/LAN address, plus ALLOWED_ORIGINS
   (app/api/origins.py, the same rule the reset-password link uses). Credentials allowed.
   A request from any other Origin answers 403 {"error": "Forbidden"}, as Node's did.
3. Rate limits (VAPT, 30-Nov-2026), in-memory fixed windows like express-rate-limit's store:
   sign-in 20 / 15 min per username tried and 60 / 15 min per IP; forgot/reset 20 / 15 min per IP and 5 / 15 min per
   identifier; every other /api call 1000 / min per bearer token (hash), else per IP.
4. JSON bodies over 50 MB answer 413.
5. GET /health -> {"status": "ok", "service": "mis-service"} (restart-mis.ps1 probes it).
"""
import hashlib
import json
import os
import threading
import time

from starlette.responses import JSONResponse

from .api.origins import is_own_origin

# On unless MIS_FRONT_DOOR=0: since the merge this process IS the front door.
ENABLED = os.getenv("MIS_FRONT_DOOR", "1").strip() != "0"
_JSON_LIMIT = 50 * 1024 * 1024

# ── 1. helmet() defaults + the API CSP ───────────────────────────────────────
SECURITY_HEADERS = [
    (b"content-security-policy", b"default-src 'none';frame-ancestors 'none';base-uri 'none';form-action 'none';sandbox"),
    (b"cross-origin-opener-policy", b"same-origin"),
    (b"cross-origin-resource-policy", b"same-origin"),
    (b"origin-agent-cluster", b"?1"),
    (b"referrer-policy", b"no-referrer"),
    (b"strict-transport-security", b"max-age=31536000; includeSubDomains"),
    (b"x-content-type-options", b"nosniff"),
    (b"x-dns-prefetch-control", b"off"),
    (b"x-download-options", b"noopen"),
    (b"x-frame-options", b"SAMEORIGIN"),
    (b"x-permitted-cross-domain-policies", b"none"),
    (b"x-xss-protection", b"0"),
]


def _allowed_list() -> list[str]:
    return [o.strip() for o in (os.getenv("ALLOWED_ORIGINS") or "http://localhost:5174").split(",") if o.strip()]


def origin_allowed(origin: str | None) -> bool:
    return not origin or is_own_origin(origin) or origin in _allowed_list()


# ── 3. Rate limits ───────────────────────────────────────────────────────────
class _Window:
    """express-rate-limit's MemoryStore: a key's window opens at its first hit and lasts window_s."""

    def __init__(self, limit: int, window_s: int, message: str):
        self.limit, self.window_s, self.message = limit, window_s, message
        self._hits: dict[str, tuple[int, float]] = {}
        self._lock = threading.Lock()

    def hit(self, key: str) -> tuple[bool, list]:
        now = time.monotonic()
        with self._lock:
            n, reset_at = self._hits.get(key, (0, 0.0))
            if now >= reset_at:
                n, reset_at = 0, now + self.window_s
                if len(self._hits) > 50_000:                      # drop expired keys now and then
                    self._hits = {k: v for k, v in self._hits.items() if v[1] > now}
            n += 1
            self._hits[key] = (n, reset_at)
        remaining = max(self.limit - n, 0)
        reset = max(int(reset_at - now + 0.999), 0)
        headers = [(b"ratelimit-policy", f"{self.limit};w={self.window_s}".encode()),
                   (b"ratelimit", f"limit={self.limit}, remaining={remaining}, reset={reset}".encode())]
        return n <= self.limit, headers


LOGIN = _Window(20, 15 * 60, "Too many sign-in attempts for this account. Wait 15 minutes and try again.")
# Per address too (VAPT 03-Dec-2026): the per-account window alone let one client walk the user list
# and lock every account out with a handful of tries each.
LOGIN_IP = _Window(60, 15 * 60, "Too many sign-in attempts from this address. Wait 15 minutes and try again.")
RESET_IP = _Window(20, 15 * 60, "Too many password-reset requests. Wait 15 minutes and try again.")
RESET_ID = _Window(5, 15 * 60, "Too many password-reset requests for this account. Wait 15 minutes and try again.")
API = _Window(1000, 60, "Too many requests - slow down and try again in a minute.")


def _ip_key(ip: str) -> str:
    """ipKeyGenerator: an IPv6 address is bucketed by its /56, IPv4 as is."""
    if ":" in ip:
        import ipaddress
        try:
            return str(ipaddress.ip_network(f"{ip}/56", strict=False).network_address) + "/56"
        except ValueError:
            return ip
    return ip


def _ident(body: bytes) -> str:
    try:
        b = json.loads(body or b"null")
    except ValueError:
        return ""
    if not isinstance(b, dict):
        return ""
    v = b.get("username") or b.get("identifier") or b.get("email") or ""
    return str(v).strip().lower()[:100]


# ── The ASGI middleware ──────────────────────────────────────────────────────
class FrontDoor:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}
        path, method = scope.get("path", ""), scope.get("method", "GET").upper()
        origin = headers.get("origin")
        extra: list = []

        async def reply(status: int, body: dict, more=()):
            await _send_json(send, status, body, [*SECURITY_HEADERS, *_cors(origin), *more])

        # 2. CORS
        if not origin_allowed(origin):
            return await reply(403, {"error": "Forbidden"})
        if method == "OPTIONS" and headers.get("access-control-request-method"):
            await send({"type": "http.response.start", "status": 204, "headers": [
                *SECURITY_HEADERS, *_cors(origin),
                (b"access-control-allow-methods", b"GET,POST,PUT,DELETE,OPTIONS"),
                (b"access-control-allow-headers", b"Content-Type,Authorization"),
                (b"vary", b"Access-Control-Request-Headers"), (b"content-length", b"0")]})
            return await send({"type": "http.response.body", "body": b""})

        # 5. health
        if path == "/health" and method == "GET":
            return await reply(200, {"status": "ok", "service": "mis-service"})

        # 4 + 3. Body-reading limits only for the three sign-in routes; the rest stream untouched.
        if path.startswith("/api"):
            from .api.http import real_client_ip   # rightmost hop, not the forgeable first one
            peer = scope.get("client")[0] if scope.get("client") else ""
            ip = real_client_ip(peer, headers.get("x-forwarded-for"))
            ip_key = _ip_key(ip or "")
            if method == "POST" and path in ("/api/auth/login", "/api/auth/forgot-password", "/api/auth/reset-password"):
                body, receive = await _buffer(receive)
                if len(body) > _JSON_LIMIT:
                    return await reply(413, {"error": "Payload too large"})
                ident = _ident(body)
                checks = ([(LOGIN_IP, f"lip:{ip_key}"), (LOGIN, f"login:{ident or ip_key}")] if path == "/api/auth/login"
                          else [(RESET_IP, f"rip:{ip_key}"), (RESET_ID, f"rid:{ident or ip_key}")])
                for win, key in checks:
                    ok, rl = win.hit(key)
                    extra = rl
                    if not ok:
                        return await reply(429, {"error": win.message}, rl)
            elif int(headers.get("content-length") or 0) > _JSON_LIMIT and "json" in headers.get("content-type", ""):
                return await reply(413, {"error": "Payload too large"})
            auth = headers.get("authorization", "")
            key = (f"u:{hashlib.sha256(auth.encode()).hexdigest()[:32]}" if auth.startswith("Bearer ") else ip_key)
            ok, rl = API.hit(key)
            if not ok:
                return await reply(429, {"error": API.message}, rl)
            extra = rl

        add = [*SECURITY_HEADERS, *_cors(origin), *extra]

        async def send_wrapped(msg):
            if msg["type"] == "http.response.start":
                have = {k.lower() for k, _ in msg.get("headers", [])}
                msg = {**msg, "headers": [*[h for h in msg.get("headers", []) if h[0].lower() != b"x-powered-by"],
                                          *[h for h in add if h[0] not in have or h[0] == b"vary"]]}
            await send(msg)

        return await self.app(scope, receive, send_wrapped)


def _cors(origin):
    if not origin:
        return [(b"vary", b"Origin")]
    return [(b"access-control-allow-origin", origin.encode("latin-1")),
            (b"access-control-allow-credentials", b"true"), (b"vary", b"Origin")]


async def _send_json(send, status: int, body: dict, headers):
    data = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode()
    await send({"type": "http.response.start", "status": status, "headers": [
        *headers, (b"content-type", b"application/json; charset=utf-8"), (b"content-length", str(len(data)).encode())]})
    await send({"type": "http.response.body", "body": data})


async def _buffer(receive):
    """Read the whole (small) request body, and hand the app a receive() that replays it."""
    chunks, more = [], True
    while more:
        msg = await receive()
        if msg["type"] == "http.disconnect":
            break
        chunks.append(msg.get("body", b""))
        more = msg.get("more_body", False)
        if sum(map(len, chunks)) > _JSON_LIMIT:
            break
    body = b"".join(chunks)
    sent = False

    async def replay():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        return await receive()
    return body, replay


def install(app) -> None:
    """Outermost layer (added last), so a refused request reaches nothing else."""
    if ENABLED:
        app.add_middleware(FrontDoor)
