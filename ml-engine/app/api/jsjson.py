"""JSON exactly as the Node service wrote it, so a page cannot tell which side answered.

The Node snowflake-sdk and the Python connector hand back the same Snowflake values as different
types; res.json() then printed them in a particular way. Measured on 02-Dec-2026:

    NUMBER(38,0) 5          Node 5                  Python int 5
    NUMBER(18,2) 2.50       Node 2.5                Python Decimal('2.50')
    FLOAT 7                 Node 7                  Python 7.0
    TIMESTAMP_NTZ           Node "2026-12-02 10:15:30.123"          Python naive datetime
    TIMESTAMP_LTZ           Node "2026-12-01 20:45:30.123 -0800"    Python datetime in IST
                            (Node prints it in the account's default zone, America/Los_Angeles)
    TIMESTAMP_TZ            Node "2026-12-02 10:15:30.000 +0530"    Python datetime, fixed offset
    DATE                    Node "2026-12-02"                       Python date
    VARIANT/OBJECT          Node parsed JSON                        Python JSON *text*

to_js() converts a Python value to what Node would have sent; JsJSONResponse uses it, and
stream_envelope() writes a big {data: [...]} response row by row (Node's utils/jsonStream.js).
"""
import json
import math
from collections.abc import Mapping
from datetime import date, datetime
from decimal import Decimal

import pytz
from fastapi.responses import JSONResponse, StreamingResponse

# The zone the Node driver's sessions printed TIMESTAMP_LTZ in (the account default).
NODE_LTZ_ZONE = pytz.timezone("America/Los_Angeles")


def _num(v):
    if isinstance(v, bool):
        return v
    if isinstance(v, Decimal):
        if not v.is_finite():
            return None
        return int(v) if v == v.to_integral_value() else float(v)
    if isinstance(v, float):
        if not math.isfinite(v):
            return None                      # JSON.stringify(NaN) -> null
        if v == 0:
            return 0                          # -0 prints as 0 in JS
        return int(v) if v.is_integer() and abs(v) < 1e21 else v
    return v


def _ms(dt: datetime) -> str:
    return f"{dt:%Y-%m-%d %H:%M:%S}.{dt.microsecond // 1000:03d}"


def ts_text(v: datetime) -> str:
    """A Snowflake timestamp printed the way the Node driver printed it (see the table above)."""
    if v.tzinfo is None:                                   # TIMESTAMP_NTZ
        return _ms(v)
    if isinstance(v.tzinfo, pytz.tzinfo.DstTzInfo):        # TIMESTAMP_LTZ (session zone)
        v = v.astimezone(NODE_LTZ_ZONE)
    return f"{_ms(v)} {v:%z}"                              # TIMESTAMP_TZ keeps its offset


def to_js(v):
    if v is None or isinstance(v, (str, bool)):
        return v
    if isinstance(v, (int, float, Decimal)):
        return _num(v)
    if isinstance(v, datetime):
        return ts_text(v)
    if isinstance(v, date):
        return v.isoformat()
    if isinstance(v, Mapping):
        return {str(k): to_js(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [to_js(x) for x in v]
    return str(v)


def variant(v):
    """A VARIANT / OBJECT / ARRAY column: the connector returns its JSON text; Node parsed it."""
    if isinstance(v, str):
        try:
            return json.loads(v)
        except ValueError:
            return v
    return v


def dumps(v) -> str:
    """JSON.stringify's text: compact, non-ASCII kept as is."""
    return json.dumps(to_js(v), separators=(",", ":"), ensure_ascii=False)


def iso_z(v):
    """Date.prototype.toISOString(): UTC, millisecond precision, 'Z' - what res.json() printed for
    a JS Date (e.g. rows the Node stores re-wrapped as plain Dates)."""
    if v is None:
        return None
    from datetime import timezone
    if v.tzinfo is None:
        v = pytz.timezone("Asia/Kolkata").localize(v)     # the Node process ran with TZ=Asia/Kolkata
    v = v.astimezone(timezone.utc)
    return f"{v:%Y-%m-%dT%H:%M:%S}.{v.microsecond // 1000:03d}Z"


class JsJSONResponse(JSONResponse):
    def render(self, content) -> bytes:
        return dumps(content).encode("utf-8")


def _wrap(endpoint):
    """Hand a route's return value to JsJSONResponse AS IS. FastAPI would otherwise run it through
    jsonable_encoder first, which turns datetimes into ISO text and Decimals into floats before
    to_js() can print them the way Node did."""
    import functools
    import inspect
    from starlette.responses import Response

    if inspect.iscoroutinefunction(endpoint):
        @functools.wraps(endpoint)
        async def awrapped(*a, **kw):
            r = await endpoint(*a, **kw)
            return r if isinstance(r, Response) else JsJSONResponse(r)
        return awrapped

    @functools.wraps(endpoint)
    def wrapped(*a, **kw):
        r = endpoint(*a, **kw)
        return r if isinstance(r, Response) else JsJSONResponse(r)
    return wrapped


from fastapi import APIRouter as _APIRouter  # noqa: E402


class JsRouter(_APIRouter):
    """APIRouter whose endpoints answer through JsJSONResponse (see _wrap)."""

    def add_api_route(self, path, endpoint, **kwargs):
        kwargs.setdefault("response_class", JsJSONResponse)
        return super().add_api_route(path, _wrap(endpoint), **kwargs)


def stream_envelope(envelope: dict, key: str, rows):
    """{...envelope, key: [rows...]} written row by row: the same bytes res.json() would send for
    a 2M-row grid, without holding the array or the string. `rows` is any iterable of rows."""
    marker = "\x00__rows__\x00"
    text = dumps({**envelope, key: marker})
    quoted = json.dumps(marker)
    at = text.index(quoted)
    head, tail = text[:at], text[at + len(quoted):]

    def gen():
        buf = [head, "["]
        size, first = 0, True
        for r in rows:
            s = dumps(dict(r) if isinstance(r, Mapping) else r)
            buf.append(s if first else "," + s)
            first = False
            size += len(s)
            if size >= 64 * 1024:
                yield "".join(buf).encode("utf-8")
                buf, size = [], 0
        buf.append("]")
        buf.append(tail)
        yield "".join(buf).encode("utf-8")

    return StreamingResponse(gen(), media_type="application/json; charset=utf-8")
