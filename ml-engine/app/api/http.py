"""Error shape for the /api routes: the SAME bodies the Node service answered, because the
frontend reads `response.data.error` (and a few pages read `code` / `required` / `detail`).

    raise ApiError(403, {"error": "Insufficient permissions", "required": "admin:view"})
    raise ApiError(400, "Name is required")          # -> {"error": "Name is required"}

FastAPI's own HTTPException answers {"detail": ...}; that shape is left untouched for the
engine routes Node still proxies, which the Node side unwraps itself.
"""
from fastapi import Request
from fastapi.responses import JSONResponse


class ApiError(Exception):
    def __init__(self, status: int, body):
        super().__init__(body if isinstance(body, str) else body.get("error", ""))
        self.status = status
        self.body = {"error": body} if isinstance(body, str) else body


def install(app) -> None:
    from fastapi.exception_handlers import http_exception_handler, request_validation_exception_handler
    from fastapi.exceptions import RequestValidationError
    from starlette.exceptions import HTTPException as StarletteHTTPException

    @app.exception_handler(ApiError)
    async def _api_error(_request: Request, exc: ApiError):
        return JSONResponse(status_code=exc.status, content=exc.body)

    # FastAPI's own failures (unparseable body, failed validation, no such route) answer
    # {"detail": ...}. Under /api they answer {"error": ...} like every other /api failure;
    # the engine routes keep FastAPI's shape, which their Node callers unwrap.
    @app.exception_handler(StarletteHTTPException)
    async def _http_error(request: Request, exc: StarletteHTTPException):
        if request.url.path.startswith("/api/"):
            return JSONResponse(status_code=exc.status_code, content={"error": str(exc.detail)},
                                headers=getattr(exc, "headers", None))
        return await http_exception_handler(request, exc)

    @app.exception_handler(RequestValidationError)
    async def _validation_error(request: Request, exc: RequestValidationError):
        if request.url.path.startswith("/api/"):
            first = (exc.errors() or [{}])[0]
            where = ".".join(str(x) for x in first.get("loc", []) if x != "body")
            msg = f"{where}: {first.get('msg', 'invalid request')}" if where else first.get("msg", "invalid request")
            return JSONResponse(status_code=400, content={"error": msg})
        return await request_validation_exception_handler(request, exc)


def real_client_ip(peer: str | None, xff: str | None) -> str:
    """The real client, from the TCP peer and X-Forwarded-For.

    Proxies APPEND to X-Forwarded-For, so its FIRST entry is whatever the browser sent and can be
    forged (VAPT 03-Dec-2026: a forged first entry dodged the per-IP rate limits and wrote a fake IP
    into the audit log). Walk it from the RIGHT instead, skipping only hops on this machine (vite
    preview, cloudflared): the first other address is the one our own proxy saw connect.
    X-Forwarded-For counts only when the peer itself is on this machine."""
    from ..local_only import is_local_client
    peer = (peer or "").strip()
    if not xff or not is_local_client(peer):
        return peer[:45]
    for hop in reversed([h.strip() for h in xff.split(",") if h.strip()]):
        if not is_local_client(hop):
            return hop[:45]
    return peer[:45]


def client_ip(request: Request) -> str:
    return real_client_ip(request.client.host if request.client else "", request.headers.get("x-forwarded-for"))
