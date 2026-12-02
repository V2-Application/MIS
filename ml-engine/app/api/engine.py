"""Call an engine route of THIS app in-process - what Node's _proxyDatav2 did over HTTP.

The /api routes that used to forward to ml-engine now dispatch straight into the same FastAPI app
as an ASGI sub-request: same handlers, same validation, no socket. The result is reshaped exactly
as _proxyDatav2 reshaped it:
  success      -> the engine's JSON, re-emitted through JsJSONResponse (Node re-serialised it too)
  non-JSON 2xx -> 502 "answered HTTP n with a body that is not JSON"
  failure      -> {..engine body, error, detail} with errtext.describe_bad_response's sentence
"""
import json
from urllib.parse import urlsplit

from .errtext import describe_bad_response
from .jsjson import JsJSONResponse


async def call(method: str, path_qs: str, body=None) -> tuple[int, bytes, dict]:
    """(status, body bytes, headers) of an in-process request to this app."""
    from ..main import app            # imported late: main imports this package
    parts = urlsplit(path_qs)
    payload = b"" if body is None else json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    headers = [(b"host", b"127.0.0.1")]
    if body is not None:
        headers += [(b"content-type", b"application/json"), (b"content-length", str(len(payload)).encode())]
    scope = {
        "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method.upper(),
        "scheme": "http", "path": parts.path, "raw_path": parts.path.encode(), "root_path": "",
        "query_string": parts.query.encode(), "headers": headers,
        "client": ("127.0.0.1", 0), "server": ("127.0.0.1", 0),
    }
    import asyncio
    sent = False
    done = asyncio.Event()

    async def receive():
        nonlocal sent
        if sent:
            # Never report a disconnect while the response is still being produced: Starlette's
            # middleware takes http.disconnect as "the client left" and drops the response body.
            await done.wait()
            return {"type": "http.disconnect"}
        sent = True
        return {"type": "http.request", "body": payload, "more_body": False}

    status, out_headers, chunks = 500, {}, []

    async def send(msg):
        nonlocal status, out_headers
        if msg["type"] == "http.response.start":
            status = msg["status"]
            out_headers = {k.decode().lower(): v.decode() for k, v in msg.get("headers", [])}
        elif msg["type"] == "http.response.body":
            chunks.append(msg.get("body", b""))
            if not msg.get("more_body"):
                done.set()

    try:
        await app(scope, receive, send)
    finally:
        done.set()
    return status, b"".join(chunks), out_headers


async def stream(method: str, path_qs: str, body=None, *, content_type=None, default_ct=None,
                 default_cd=None, on_error="raw", where=None):
    """A file export from an engine route, streamed through without buffering it - what the Node
    routes did with fetch() + Readable.pipe(res).

    content_type  force this Content-Type (Node set 'text/csv' outright on some routes)
    default_ct / default_cd  used when the engine sent none
    on_error  'raw'   -> engine's status + its body as text (res.status(s).send(text))
              'mlbad' -> engine's status + describe_bad_response(...) as text
    """
    import asyncio
    from starlette.responses import Response, StreamingResponse
    from ..main import app

    parts = urlsplit(path_qs)
    payload = b"" if body is None else json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    headers = [(b"host", b"127.0.0.1")]
    if body is not None:
        headers += [(b"content-type", b"application/json"), (b"content-length", str(len(payload)).encode())]
    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method.upper(),
             "scheme": "http", "path": parts.path, "raw_path": parts.path.encode(), "root_path": "",
             "query_string": parts.query.encode(), "headers": headers,
             "client": ("127.0.0.1", 0), "server": ("127.0.0.1", 0)}
    q: asyncio.Queue = asyncio.Queue(maxsize=64)
    started = asyncio.get_running_loop().create_future()
    done = asyncio.Event()
    sent = False

    async def receive():
        nonlocal sent
        if sent:
            await done.wait()
            return {"type": "http.disconnect"}
        sent = True
        return {"type": "http.request", "body": payload, "more_body": False}

    async def send(msg):
        if msg["type"] == "http.response.start":
            if not started.done():
                started.set_result((msg["status"], {k.decode().lower(): v.decode() for k, v in msg.get("headers", [])}))
        elif msg["type"] == "http.response.body":
            if msg.get("body"):
                await q.put(msg["body"])
            if not msg.get("more_body"):
                await q.put(None)

    async def run():
        try:
            await app(scope, receive, send)
        except Exception as e:  # noqa: BLE001
            if not started.done():
                started.set_exception(e)
            await q.put(None)
        finally:
            done.set()

    task = asyncio.create_task(run())
    status, h = await started

    async def chunks():
        try:
            while True:
                c = await q.get()
                if c is None:
                    return
                yield c
        finally:
            done.set()
            if not task.done():
                task.cancel()

    if status >= 400:
        text = b"".join([c async for c in chunks()]).decode("utf-8", errors="replace")
        if on_error == "mlbad":
            text = describe_bad_response(status, text, where or f"ml-engine {parts.path}")
        return Response(text, status_code=status, media_type="text/html; charset=utf-8")
    out = {"Content-Type": content_type or h.get("content-type") or default_ct or "application/octet-stream"}
    cd = h.get("content-disposition") or default_cd
    if cd:
        out["Content-Disposition"] = cd
    return StreamingResponse(chunks(), status_code=status, headers=out)


async def ml_call(path_qs: str, method: str = "GET", body=None):
    """_mlCall: the engine's JSON on success; a failure becomes 502 {error: <sentence>}."""
    status, raw, _ = await call(method, path_qs, body)
    text = raw.decode("utf-8", errors="replace")
    if status >= 400:
        where = f"ml-engine {urlsplit(path_qs).path}"
        return JsJSONResponse({"error": describe_bad_response(status, text, where)}, status_code=502)
    return JsJSONResponse(json.loads(text) if text else None)


async def proxy(path_qs: str, method: str = "GET", body=None):
    """_proxyDatav2: the engine's answer, reshaped as the Node service answered it."""
    status, raw, _ = await call(method, path_qs, body)
    text = raw.decode("utf-8", errors="replace")
    path = urlsplit(path_qs).path
    where = f"ml-engine {path_qs}"
    if status >= 400:
        reason = describe_bad_response(status, text, where)
        try:
            data = json.loads(text) if text else None
        except ValueError:
            data = None
        content = {**data, "error": reason, "detail": reason} if isinstance(data, dict) else {"error": reason, "detail": reason}
        return JsJSONResponse(content, status_code=status)
    try:
        data = json.loads(text) if text else {}
    except ValueError:
        reason = f"ml-engine {path_qs} answered HTTP {status} with a body that is not JSON: {text[:300]}"
        return JsJSONResponse({"error": reason, "detail": reason}, status_code=502)
    return JsJSONResponse(data, status_code=status)
