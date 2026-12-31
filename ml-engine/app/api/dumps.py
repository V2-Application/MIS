"""The MIS dump runners - port of mis-service/src/routes/saleplan.js's job registry, runners and its
`module.exports.dumps` API (Node -> Python merge). The HTTP routes are in saleplan_dumps.py.

PYTHON DUMPS API (the Dump Scheduler calls these; same contract as Node's `dumps`):

    set_file_name(job_id, name, since=0) -> bool
    start_mis(opts)            opts: slug, dateRule, format, base, levels, from, to, filters,
                                     colFilters, packRows, singlePass, splitBatch
    start_mis_book(opts)       opts: sheets | slugs, dateRule, format, base, bookName, from, to, download
    start_inv_book(opts)       start_mis_book with kind='inv' (asOf, units)
    mis_book_plan(opts) -> [{slug, sheet, format}]   (raises ValueError on a bad plan)
    start_inv(opts)            opts: slug, dateRule, base, levels, units, format, asOf, colFilters,
                                     dimConds, measConds, search, levelValues, packRows
    start_vert_inv_build(opts) opts: dateRule
    start_bin(opts)            opts: date, base, levels, colFilters, search, format, sheetPer, packRows
    start_day_trend(opts)      opts: base, days, groupBy, stockTags, measures, colFilters, levels,
                                     format, reportSlug, packRows
    start_tna(opts)            opts: base, groupBy, measures, stages, stageCols, colFilters, levels,
                                     format, reportSlug, packRows
    start_var_po_pend(opts)    opts: base, reportSlug, level, format, levelValues, packRows
    start_var_po_report(opts)  same opts
    start_scm(opts)            opts: report, base, columns, colFilters, search, levels, format, packRows
    start_alloc_gap(opts)      opts: base, reports, session
    start_st_mj_gap(opts)      opts: base, withRows
    start_alloc_gen_clr(opts)  opts: base, level, colFilters   (latest ARS session, BRONZE.ARS_ST_GEN_CLR)
    start_mis_load(opts)       opts: dateRule, stores
    start_mis_health(opts)     opts: days
    start_var_po_load(opts)    opts: months
    start_month_stock_load(opts)  opts: monthsBack
    start_cc_rebuild(opts)     opts: waitMinutes, force
    status(job_id) -> the live job dict | None
    cancel(job_id) -> bool

`opts` is a dict with Node's camelCase keys (the scheduler's CONFIG_JSON passes straight through).
Every start_* returns {"jobId": ...} at once; the work runs on a background thread. A bad opts
raises ValueError with Node's exact message (the route answers it as 400 {error}).

Job dicts are Node's: {status: queued|running|done|failed, files, total, error, current, errors,
startedAt (ms), sig, [done, queuePos, cancel, fileName, note, sheets, rows, staged]}. Job ids are
dump_<ms>_<seq>. One live job per signature (an identical start returns the running job's id);
DUMP_MAX_CONCURRENCY slots (default 2), FIFO queue; finished jobs are dropped after an hour.

Engine calls go in-process to this app (Node called ML_ENGINE_URL over HTTP) through a private
event loop thread, streamed chunk by chunk, with Node's time budgets and error sentences.
"""
import asyncio
import json
import math
import logging
import os
import re
import secrets
import threading
import time
from datetime import datetime, timedelta, timezone
from urllib.parse import quote, urlsplit

from . import dumps_tpl as T
from .errtext import describe_bad_response, explain_error
from .jscompat import UNDEF, js_str, loads as js_loads, dumps as js_dumps, slice_, to_number, trim, truthy

_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
TPL_DIR = os.getenv("MIS_TEMPLATES_DIR") or os.path.join(_ROOT, "ml-engine", "templates")
MIS_TPL_DIR = os.path.join(TPL_DIR, "MIS")
INV_TPL_DIR = os.path.join(TPL_DIR, "INV")
MIS_SLUG_RE = re.compile(r"[a-z0-9][a-z0-9-]{1,60}")
INV_SLUG_RE = MIS_SLUG_RE
BIN_SLUG = "bin-wise"
YMD = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")


def _ml_base() -> str:
    """Only used in messages (Node named the engine's URL there); calls are in-process."""
    return os.getenv("ML_ENGINE_URL") or "http://localhost:8188"


# ── JS helpers ────────────────────────────────────────────────────────────────
def slug_ok(s) -> bool:
    return bool(MIS_SLUG_RE.fullmatch(js_str(s) if s is not None and s is not UNDEF else ""))


def _s(v) -> str:
    """String(v || '')"""
    return js_str(v) if truthy(v) else ""


def locale(n, india=False) -> str:
    """Number.prototype.toLocaleString() (en-US) / ('en-IN')."""
    n = to_number(n)
    if isinstance(n, float) and not math.isfinite(n):
        return "NaN" if n != n else ("∞" if n > 0 else "-∞")
    neg = n < 0
    n = abs(n)
    r = round(n, 3)
    ip = int(r)
    frac = f"{r - ip:.3f}"[2:].rstrip("0") if isinstance(r, float) and r != ip else ""
    s = str(ip)
    if india and len(s) > 3:
        head, tail = s[:-3], s[-3:]
        groups = []
        while len(head) > 2:
            groups.insert(0, head[-2:])
            head = head[:-2]
        if head:
            groups.insert(0, head)
        s = ",".join(groups + [tail])
    else:
        s = f"{ip:,}"
    return ("-" if neg else "") + s + ("." + frac if frac else "")


def parse_int(v):
    m = re.match(r"^[\s]*([+-]?[0-9]+)", js_str(v) if v is not None and v is not UNDEF else "")
    return int(m.group(1)) if m else None


def is_obj(v) -> bool:
    return isinstance(v, dict)


def str_list(v) -> list:
    """(Array.isArray(v) ? v : []).map(String).filter(Boolean)"""
    return [js_str(x) for x in v if js_str(x)] if isinstance(v, list) else []


def mis_safe(v) -> str:
    """_misSafe: a value made safe for a filename."""
    s = "BLANK" if v is None or v is UNDEF or v == "" else js_str(v)
    s = re.sub(r'[\\/:*?"<>|\r\n\t]+', "_", s)
    s = re.sub(T_WS, " ", s)
    return slice_(trim(s), 0, 60) or "BLANK"


T_WS = "[\t\n\x0b\x0c\r    -     　﻿]+"


def clean_file_name(v) -> str:
    s = "" if v is None or v is UNDEF else js_str(v)
    s = re.sub(r'[\\/:*?"<>|\r\n\t]+', "_", s)
    s = trim(re.sub(T_WS, " ", s))
    s = re.sub(r"[. ]+$", "", s)
    return slice_(s, 0, 120)


def file_head(job, dflt, fmt=None, formats=None):
    n = job.get("fileName") if job else None
    if not n:
        return dflt
    return f"{n}_{js_str(fmt).upper()}" if fmt and isinstance(formats, list) and len(formats) > 1 else n


def date_stamp() -> str:
    d = datetime.now()
    return f"{d.year}_{d.month:02d}_{d.day:02d}"


def _ist_now_ms() -> float:
    return time.time() * 1000 + 5.5 * 3600e3


def _iso(ms) -> str:
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%Y-%m-%d")


MIS_DATE_RULES = ["yesterday", "last7", "last30", "mtd", "last_month"]
INV_DATE_RULES = ["latest", "yesterday"]
VIB_DATE_RULES = ["latest", "yesterday"]


def mis_resolve_range(rule) -> dict:
    y = _ist_now_ms() - 864e5
    yd = datetime.fromtimestamp(y / 1000, tz=timezone.utc)
    ymd = lambda days: _iso(y - days * 864e5)  # noqa: E731
    r = js_str(rule) if truthy(rule) else "yesterday"
    if r == "last7":
        return {"from": ymd(6), "to": _iso(y)}
    if r == "last30":
        return {"from": ymd(30), "to": _iso(y)}
    if r == "mtd":
        return {"from": f"{yd.year}-{yd.month:02d}-01", "to": _iso(y)}
    if r == "last_month":
        first = datetime(yd.year, yd.month, 1, tzinfo=timezone.utc)
        last_prev = first - timedelta(days=1)
        return {"from": f"{last_prev.year}-{last_prev.month:02d}-01", "to": last_prev.strftime("%Y-%m-%d")}
    return {"from": _iso(y), "to": _iso(y)}


def inv_resolve_as_of(rule):
    if rule != "yesterday":
        return None
    return _iso(_ist_now_ms() - 864e5)


def mis_pack_suffix(level, values) -> str:
    vs = [mis_safe(v) for v in values]
    tail = "-".join(vs)
    if len(tail) > 120:
        tail = f"{vs[0]}-to-{vs[-1]}_{len(vs)}vals"
    return f"{mis_safe(level)}_{tail}"


def _combo_suffix(levels, vals) -> str:
    return "__".join(f"{mis_safe(l)}_{mis_safe(vals[i] if i < len(vals) else UNDEF)}" for i, l in enumerate(levels))


def _combo_label(levels, vals) -> str:
    return ", ".join(f"{l}={js_str(vals[i]) if i < len(vals) else 'undefined'}" for i, l in enumerate(levels))


def _clip(s, n=300) -> str:
    return slice_(s, 0, n)


def _jsonish(v) -> str:
    return js_dumps(v)


# ── Node-shaped filesystem errors (errText classifies EPERM / ENOENT / ENOSPC by code) ─────────
_ERRNO = {2: ("ENOENT", "no such file or directory"), 3: ("ENOENT", "no such file or directory"),
          5: ("EPERM", "operation not permitted"), 13: ("EPERM", "operation not permitted"),
          17: ("EEXIST", "file already exists"), 28: ("ENOSPC", "no space left on device"),
          18: ("EXDEV", "cross-device link not permitted"), 112: ("ENOSPC", "no space left on device"),
          32: ("EBUSY", "resource busy or locked")}


class NodeFsError(OSError):
    def __init__(self, code, msg):
        super().__init__(msg)
        self.code = code

    def __str__(self):
        return self.args[0]


def _fs_err(e: OSError, syscall: str, path: str, dest: str | None = None):
    w = getattr(e, "winerror", None)
    code, text = _ERRNO.get(w if w in _ERRNO else e.errno, (None, None))
    if not code:
        return e
    tail = f" -> '{dest}'" if dest else ""
    return NodeFsError(code, f"{code}: {text}, {syscall} '{path}'{tail}")


def fs_rename(a, b):
    try:
        os.replace(a, b)
    except OSError as e:
        raise _fs_err(e, "rename", a, b) from e


def fs_unlink_quiet(p):
    try:
        os.unlink(p)
    except OSError:
        pass


def fs_open_write(p, mode="wb"):
    try:
        return open(p, mode)
    except OSError as e:
        raise _fs_err(e, "open", p) from e


# Where a dump may write (VAPT 03-Dec-2026). The folder comes from the request body ("base") or a
# schedule's CONFIG_JSON and was used as given: any signed-in user could make this service write files
# to any local folder, or connect to \\their-own-host\x, which hands the service account's NTLM hash
# to that host. The defaults are every root the saved schedules use (checked 03-Dec-2026);
# DUMP_ALLOWED_ROOTS (comma-separated) replaces them. DUMP_UNLOAD_DIR is always allowed.
_DEFAULT_DUMP_ROOTS = (r"\\mis\01-MIS", r"\\file\01-CENTRAL- REPORTS", r"\\192.168.151.21\01-central- reports")


def _dump_roots() -> list[str]:
    raw = os.getenv("DUMP_ALLOWED_ROOTS")
    roots = [r.strip() for r in raw.split(",")] if raw and raw.strip() else list(_DEFAULT_DUMP_ROOTS)
    if (os.getenv("DUMP_UNLOAD_DIR") or "").strip():
        roots.append(os.getenv("DUMP_UNLOAD_DIR").strip())
    return [os.path.normcase(os.path.normpath(r)).rstrip("\\/") for r in roots if r]


def out_dir_allowed(out_dir: str) -> bool:
    if not out_dir or "\x00" in out_dir:
        return False
    p = os.path.normcase(os.path.normpath(out_dir))           # also folds away any ..\ segments
    return any(p == r or p.startswith(r + os.sep) for r in _dump_roots())


def ensure_out_dir(out_dir: str) -> str:
    """_ensureOutDir: mkdir -p, with an access-denied on a UNC share explained."""
    if not out_dir_allowed(out_dir):
        raise Exception(f"'{out_dir}' is not an allowed dump folder. Dumps may write only under: "
                        + "; ".join(_dump_roots()) + " (DUMP_ALLOWED_ROOTS in ml-engine/.env).")
    try:
        os.makedirs(out_dir, exist_ok=True)
        return out_dir
    except OSError as e:
        ne = _fs_err(e, "mkdir", out_dir)
        code = getattr(ne, "code", None)
        if code not in ("EPERM", "EACCES"):
            raise ne from e
        m = re.match(r"^\\\\([^\\]+)\\([^\\]+)", out_dir)
        if not m:
            raise ne from e
        share_root = f"\\\\{m.group(1)}\\{m.group(2)}"
        try:
            import getpass
            who = f"{os.getenv('USERDOMAIN') or '?'}\\{getpass.getuser()}"
        except Exception:  # noqa: BLE001
            who = "unknown"
        root_ok = os.path.isdir(share_root)
        raise Exception(
            f"access denied creating '{out_dir}' ({code}). planning-service is running as {who}, and "
            + (f"that account can READ {share_root} but cannot WRITE the target folder — grant it Modify there."
               if root_ok else
               f"that account cannot even read {share_root} — it is hitting the share with no valid identity. "
               "A scheduled task registered with -LogonType S4U gets a token with NO network credentials "
               "and cannot decrypt saved Credential Manager entries either; re-register it with a stored "
               "password (-LogonType Password) for a domain account that has Modify on the share.")
            + f" Confirm with: powershell \"Test-Path '{share_root}'\" run AS THAT ACCOUNT, not as yourself.") from e


# ── In-process engine calls (Node: mlHttp getJson/postJson/postStream/getStream, fetchCompat) ──
# The engine routes are this same FastAPI app. Runners are threads, so every call is dispatched
# onto ONE private event loop thread and its body handed back chunk by chunk (bounded queue: a slow
# disk write slows the producer instead of buffering a whole export).
ENGINE_APP = None            # tests point this at another ASGI app; None = app.main.app
_loop = None
_loop_lock = threading.Lock()


def _engine_app():
    if ENGINE_APP is not None:
        return ENGINE_APP
    from ..main import app
    return app


def _get_loop():
    global _loop
    with _loop_lock:
        if _loop is None:
            lp = asyncio.new_event_loop()
            t = threading.Thread(target=lp.run_forever, name="dumps-engine-io", daemon=True)
            t.start()
            _loop = lp
        return _loop


class EngineTimeout(Exception):
    pass


class StreamBroke(Exception):
    pass


class EngineResponse:
    """status / ok / headers / chunks() / read() / text() / json() - one in-process response."""

    def __init__(self, path, status, headers, q, task, deadline, budget_s, broke_msg):
        self.path, self.status, self.headers = path, status, headers
        self.ok = 200 <= status < 300
        self._q, self._task, self._deadline, self._budget = q, task, deadline, budget_s
        self._broke = broke_msg
        self._done = False
        self._buf = None

    def _timeout(self):
        self.close()
        return EngineTimeout(f"ml-engine {self.path} unreachable: timeout after {round(self._budget)}s")

    def chunks(self):
        if self._buf is not None:
            yield self._buf
            return
        lp = _get_loop()
        while not self._done:
            left = self._deadline - time.monotonic()
            if left <= 0:
                raise self._timeout()
            fut = asyncio.run_coroutine_threadsafe(_take(self._q), lp)
            try:
                items = fut.result(timeout=left)
            except TimeoutError:
                fut.cancel()
                raise self._timeout() from None
            # Once bytes flow, the budget is an IDLE limit: a big export that keeps streaming for
            # longer than the budget (10-Dec ST-MJ-GEN-CLR-MKT: cut at 30 min while still writing)
            # must not be killed; only a stream that goes silent for the whole budget is.
            self._deadline = time.monotonic() + self._budget
            for it in items:
                if it is None:
                    self._done = True
                    break
                if isinstance(it, BaseException):
                    self._done = True
                    raise StreamBroke(self._broke)
                yield it

    def read(self) -> bytes:
        if self._buf is None:
            self._buf = b"".join(self.chunks())
            self._done = True
        return self._buf

    def text(self) -> str:
        return self.read().decode("utf-8", errors="replace")

    def json(self):
        return js_loads(self.text())

    def close(self):
        self._done = True
        task = self._task
        if task is not None and not task.done():
            _get_loop().call_soon_threadsafe(task.cancel)


async def _take(q):
    items = [await q.get()]
    while len(items) < 256:
        try:
            items.append(q.get_nowait())
        except asyncio.QueueEmpty:
            break
    return items


async def _open(method, path_qs, body, q, started):
    parts = urlsplit(path_qs)
    payload = b"" if body is UNDEF else json_body(body).encode("utf-8")
    headers = [(b"host", b"127.0.0.1")]
    if body is not UNDEF:
        headers += [(b"content-type", b"application/json"), (b"content-length", str(len(payload)).encode())]
    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method,
             "scheme": "http", "path": parts.path, "raw_path": parts.path.encode(), "root_path": "",
             "query_string": parts.query.encode(), "headers": headers,
             "client": ("127.0.0.1", 0), "server": ("127.0.0.1", 0)}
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
                started.set_result((msg["status"], {k.decode().lower(): v.decode()
                                                    for k, v in msg.get("headers", [])}))
        elif msg["type"] == "http.response.body":
            if msg.get("body"):
                await q.put(msg["body"])
            if not msg.get("more_body"):
                await q.put(None)

    try:
        await _engine_app()(scope, receive, send)
    except asyncio.CancelledError:
        raise
    except BaseException as e:  # noqa: BLE001
        if not started.done():
            started.set_exception(e)
        else:
            await q.put(e)
    finally:
        done.set()


def engine_request(method, path_qs, body=UNDEF, *, timeout_ms=4 * 3600 * 1000, broke="aborted"):
    """Start a request; returns once the headers are in (EngineResponse)."""
    lp = _get_loop()
    budget = timeout_ms / 1000
    deadline = time.monotonic() + budget
    path = urlsplit(path_qs).path
    holder = {}

    async def go():
        q = asyncio.Queue(maxsize=64)
        started = lp.create_future()
        task = asyncio.ensure_future(_open(method, path_qs, body, q, started))
        holder["task"] = task
        status, headers = await started
        return q, task, status, headers

    fut = asyncio.run_coroutine_threadsafe(go(), lp)
    try:
        q, task, status, headers = fut.result(timeout=budget)
    except TimeoutError:
        fut.cancel()
        t = holder.get("task")
        if t is not None:
            lp.call_soon_threadsafe(t.cancel)
        raise EngineTimeout(f"ml-engine {path} unreachable: timeout after {round(budget)}s") from None
    return EngineResponse(path, status, headers, q, task, deadline, budget, broke)


def json_body(body) -> str:
    """JSON.stringify(body == null ? {} : body), undefined members dropped."""
    return js_dumps({} if body is None else body)


def ml_bad(r, where: str) -> str:
    """_mlBad"""
    try:
        t = r.text()
    except Exception:  # noqa: BLE001
        t = ""
    return describe_bad_response(r.status, t, where)


def ml_call(path, *, method="GET", body=UNDEF, query="", timeout_ms=600_000):
    """_mlCall (mlHttp getJson / postJson): the parsed JSON; a failure throws Node's sentence."""
    try:
        r = engine_request(method, f"{path}{query}", body if method != "GET" else UNDEF, timeout_ms=timeout_ms)
        text = r.text()
    except EngineTimeout as e:
        raise Exception(f"{e} (at {_ml_base()})") from None
    if not r.ok:
        raise Exception(describe_bad_response(r.status, text, f"ml-engine {path}"))
    return js_loads(text) if text else None


MIS_POST_TIMEOUT_MS = 1_800_000


def mis_post_json(path, body, timeout_ms=MIS_POST_TIMEOUT_MS):
    """_misPostJson"""
    try:
        r = engine_request("POST", path, body, timeout_ms=timeout_ms)
        text = r.text()
    except EngineTimeout as e:
        raise Exception(f"{e} (at {_ml_base()})") from None
    if not r.ok:
        raise Exception(describe_bad_response(r.status, text, f"ml-engine {path}"))
    return js_loads(text)


def _no_response(path, ms):
    return (f"ml-engine {path} at {_ml_base()}: no response within {round(ms / 1000)}s"
            " — the query is still running, the service is wedged, or the network is too slow to "
            "finish it. Nothing was written.")


def mis_post(path, body):
    """_misPost (fetchCompat): the open response; a non-2xx throws Node's sentence."""
    try:
        r = engine_request("POST", path, body, timeout_ms=MIS_POST_TIMEOUT_MS, broke="terminated")
    except EngineTimeout:
        raise Exception(_no_response(path, MIS_POST_TIMEOUT_MS)) from None
    if not r.ok:
        raise Exception(describe_bad_response(r.status, r.text(), f"ml-engine {path}"))
    return r


def post_stream(path_qs, body, timeout_ms=MIS_POST_TIMEOUT_MS):
    """mlHttp postStream: the open response, ok or not (the caller checks r.ok)."""
    try:
        return engine_request("POST", path_qs, body, timeout_ms=timeout_ms)
    except EngineTimeout as e:
        raise Exception(str(e)) from None


def get_stream(path_qs, timeout_ms):
    try:
        return engine_request("GET", path_qs, UNDEF, timeout_ms=timeout_ms)
    except EngineTimeout as e:
        raise Exception(str(e)) from None


DUMP_PARAMS_TIMEOUT_MS = 900_000


def dump_get_json(path, timeout_ms=DUMP_PARAMS_TIMEOUT_MS):
    """_dumpGetJson"""
    try:
        r = engine_request("GET", path, UNDEF, timeout_ms=timeout_ms)
        text = r.text()
    except EngineTimeout:
        raise Exception(_no_response(path, timeout_ms)) from None
    if not r.ok:
        raise Exception(describe_bad_response(r.status, text, f"ml-engine {path}"))
    return js_loads(text)


def dump_params(path):
    return dump_get_json(path)


def enc(v) -> str:
    """encodeURIComponent"""
    return quote(js_str(v), safe="-_.!~*'()")


def dump_report_def(defs_path, slug):
    j = dump_get_json(f"{defs_path}?slugs={enc(slug)}", 120_000)
    reps = (j or {}).get("reports") or []
    return reps[0] if reps else None


def beat(job):
    """Progress for the stall guard (dump_engine: "beat") while an export streams. Not shown in the UI."""
    if job is not None:
        job["beat"] = (job.get("beat") or 0) + 1


def pipe_to_file(r, path):
    """pyRes.body piped into a file."""
    out = fs_open_write(path)
    try:
        for ch in r.chunks():
            out.write(ch)
    finally:
        out.close()


# ── The job registry, the signature locks and the dump slots ──────────────────
_dump_jobs: dict = {}        # jobId -> job dict (Node's _dumpJobs)
_dump_locks: dict = {}       # signature -> jobId (one live job per identical dump)
_dump_seq = 0
_reg = threading.RLock()     # guards the three above and the slot bookkeeping

_dump_active = 0
_dump_waiters: list = []     # threading.Event per queued job, FIFO
JOB_TTL_S = 60 * 60
START_GRACE_S = 0.5          # see with_dump_slot
_start_gates: dict = {}      # jobId -> threading.Event, set by set_file_name


def _conc_from_env():
    n = to_number(os.getenv("DUMP_MAX_CONCURRENCY")) if os.getenv("DUMP_MAX_CONCURRENCY") is not None else 0
    if isinstance(n, float) and not math.isfinite(n):
        n = 0
    return max(1, n or 2)


DUMP_MAX_CONC = _conc_from_env()


def new_job_id() -> str:
    global _dump_seq
    with _reg:
        _dump_seq += 1
        # A random tail: the id is the only key to a finished workbook download (/sf-mis-book-file/<id>),
        # and time + counter alone could be guessed (VAPT 03-Dec-2026).
        return f"dump_{int(time.time() * 1000)}_{_dump_seq}_{secrets.token_hex(8)}"


def _release_slot():
    global _dump_active
    with _reg:
        if _dump_waiters:
            _dump_waiters.pop(0).set()     # hand the slot straight to the next waiter
        else:
            _dump_active -= 1


def _forget_later(job_id):
    def drop():
        _dump_jobs.pop(job_id, None)
        _start_gates.pop(job_id, None)
    t = threading.Timer(JOB_TTL_S, drop)
    t.daemon = True
    t.start()


def _take_slot(job, needs_slot):
    """None = go now (the slot is ours); else the event that is set when it becomes ours."""
    global _dump_active
    with _reg:
        if not needs_slot:
            return None
        if _dump_active < DUMP_MAX_CONC:
            _dump_active += 1
            return None
        job["queuePos"] = len(_dump_waiters) + 1
        job["current"] = f"queued — {job['queuePos']} dump(s) ahead"
        wait = threading.Event()
        _dump_waiters.append(wait)
        return wait


def with_dump_slot(fn, job_id, sig, needs_slot=True, before=None):
    """_withDumpSlot + the starters' .catch/.finally: runs fn() on a thread once a slot is free.
    needs_slot=False: start at once and count against nobody (a job with its own queue).
    before(job): runs first, WITHOUT a slot and still 'queued' - a dump waiting for yesterday's data must not
    keep the other dumps out. When it raises, the job fails without ever taking a slot."""
    job = _dump_jobs.get(job_id)
    first_wait = None if before else _take_slot(job, needs_slot)

    gate = _start_gates.setdefault(job_id, threading.Event())

    def run():
        try:
            wait = first_wait
            if before:
                before(job)
                wait = _take_slot(job, needs_slot)
            if wait is not None:
                wait.wait()
            # Node flips a job to 'running' a microtask AFTER its starter returned, so the caller's
            # setFileName always finds it still queued. A thread could win that race, so a job that
            # owns its slot waits here until set_file_name has been called (or START_GRACE_S).
            gate.wait(START_GRACE_S)
            with _reg:
                job["slot"] = needs_slot      # abandon() hands it back if this thread gets stuck
            try:
                if not job.get("cancel"):
                    job["status"] = "running"
                    job["queuePos"] = 0
                    job["current"] = ""
                if job.get("cancel"):
                    return
                fn()
            finally:
                with _reg:
                    held = job.pop("slot", False)
                    if held:
                        _release_slot()
        except BaseException as e:  # noqa: BLE001
            j = _dump_jobs.get(job_id)
            if j is not None and not j.get("abandoned"):
                j["status"] = "failed"
                j["error"] = _err_msg(e)
        finally:
            with _reg:
                if _dump_locks.get(sig) == job_id:
                    del _dump_locks[sig]
                elif not job.get("abandoned"):
                    # An abandoned job's signature may already belong to its re-run: leave that alone.
                    _dump_locks.pop(sig, None)
            _forget_later(job_id)

    threading.Thread(target=run, name=f"dump-{job_id}", daemon=True).start()


def _err_msg(e) -> str:
    return str(e) if str(e) else type(e).__name__


def start_job(sig, runner, **extra):
    """The starters' shared tail: DUP hand-back, the job record, the slot, the cleanup."""
    with _reg:
        existing = _dump_locks.get(sig)
        if existing:
            return {"jobId": existing}
        job_id = new_job_id()
        needs_slot = extra.pop("needs_slot", True)
        before = extra.pop("before", None)
        job = {"status": "queued", "files": 0}
        if "done" in extra:
            job["done"] = extra.pop("done")
        job["total"] = extra.pop("total", 1)
        if "done_after_total" in extra:
            job["done"] = extra.pop("done_after_total")
        job.update({"error": None, "current": "", "errors": [], "startedAt": int(time.time() * 1000), "sig": sig})
        _dump_jobs[job_id] = job
        _dump_locks[sig] = job_id
    with_dump_slot(lambda: runner(job_id), job_id, sig, needs_slot, before)
    return {"jobId": job_id}


def _job(job_id):
    return _dump_jobs[job_id]


def _finish(job):
    """The common tail of every file-writing runner."""
    if job.get("cancel"):
        job["status"] = "failed"
        job["error"] = f"Stopped by user - {job['files']} file(s) written"
        return
    job["status"] = "done" if job["files"] else "failed"
    if not job["files"]:
        job["error"] = job["errors"][0] if job["errors"] else "No files written"
    job["current"] = ""


DUMP_PACK_ROWS = 1_000_000


def dump_packed(job, *, level, values, write, cap=DUMP_PACK_ROWS) -> bool:
    """_dumpPacked: whole values of `level` packed into files under `cap` rows each."""
    v = values()
    combos = (v or {}).get("combos") or []
    counts = (v or {}).get("counts") if v else None
    if combos and (not isinstance(counts, list) or len(counts) != len(combos)):
        job["errors"].append(f"{level}: the engine sent no row counts, so values could not be packed - "
                             "one file per value instead")
        return False
    packs, cur = [], None
    for i, row in enumerate(combos):
        n = to_number(counts[i])
        n = n if isinstance(n, (int, float)) and n == n else 0
        n = n or 0
        if cur and cur["rows"] + n > cap:
            packs.append(cur)
            cur = None
        if not cur:
            cur = {"values": [], "rows": 0}
        cur["values"].append(row[0] if isinstance(row, list) else row)
        cur["rows"] += n
    if cur:
        packs.append(cur)
    if not packs:
        job["errors"].append(f"{level}: no values - nothing written")
    job["total"] = len(packs)
    for pk in packs:
        if job.get("cancel"):
            break
        label = _clip(f"{level}=" + ", ".join(js_str(x) for x in pk["values"]), 200)
        job["current"] = label
        if pk["rows"] > cap:
            job["errors"].append(f"{level}={js_str(pk['values'][0])}: ~{locale(pk['rows'])} rows - more than one "
                                 f"Excel sheet holds ({locale(cap)}), written alone")
        try:
            if write({level: pk["values"]}, mis_pack_suffix(level, pk["values"])):
                job["files"] += 1
        except Exception as e:  # noqa: BLE001
            job["errors"].append(_clip(f"{label}: {_err_msg(e)}"))
    return True


def _part_write(job, out_path, produce) -> bool:
    """Staged as <file>.part, renamed once whole - unless the run was stopped meanwhile."""
    tmp = f"{out_path}.part"
    produce(tmp)
    if job.get("cancel"):
        fs_unlink_quiet(tmp)
        return False
    fs_rename(tmp, out_path)
    return True


def _cf_obj(v):
    return v if isinstance(v, dict) else {}


def _norm_obj(v):
    """(v && typeof v === 'object' && !Array.isArray(v)) ? v : {}"""
    return v if isinstance(v, dict) else {}


# ── Templates on disk ─────────────────────────────────────────────────────────
def mis_tpl_path(slug):
    return os.path.join(MIS_TPL_DIR, f"{slug}.xlsx")


def inv_tpl_path(slug):
    return os.path.join(INV_TPL_DIR, f"{slug}.xlsx")


def _tpl_rows(meta_path):
    try:
        with open(meta_path, encoding="utf-8") as f:
            m = json.load(f)
        nr, dr = m.get("nameRow"), m.get("dataRow")
        if _js_int(nr) and _js_int(dr) and (dr == 0 or dr > nr):
            return {"nameRow": int(nr), "dataRow": int(dr)}
    except Exception:  # noqa: BLE001
        pass
    return {"nameRow": 1, "dataRow": 0}


def _js_int(v) -> bool:
    """Number.isInteger(v)"""
    return (isinstance(v, int) and not isinstance(v, bool)) or (isinstance(v, float) and v.is_integer())


def mis_tpl_rows(slug):
    return _tpl_rows(mis_tpl_path(slug) + ".meta.json")


def inv_tpl_rows(slug):
    return _tpl_rows(inv_tpl_path(slug) + ".meta.json")


# ── BIN WISE: formatted export, tabbed workbook, folder dump ──────────────────
BIN_PAGE_ROWS = 50000


def _date_tokens(tokens, day):
    if day:
        p = day.split("-")
        y, m, d = (p + [None, None, None])[:3]
        if y and m and d:
            tokens["DATE_DMY"] = f"{d}-{m}-{y}"
            tokens["DATE_MDY"] = f"{m}-{d}-{y}"


def _site(nm):
    return re.sub(r"^RDC[-_\s]*", "", nm, flags=re.I) or nm


def bin_row_pages(body, expect):
    """_binRowPages: one tab's rows, pulled page by page."""
    page, seen = 1, 0
    while True:
        d = mis_post("/sf-bin-report/result", {**body, "page": page, "limit": BIN_PAGE_ROWS}).json()
        rows = d.get("rows") or []
        for r in rows:
            yield r
        seen += len(rows)
        if len(rows) < BIN_PAGE_ROWS:
            break
        if expect is not None and seen >= to_number(expect):
            break
        page += 1
    if expect is not None and seen != to_number(expect):
        raise Exception(f"expected {locale(expect)} rows but the engine returned "
                        f"{locale(seen)} - refusing to write a short tab")


def bin_template_file(body, out_path):
    """_binTemplateFile: the whole selection poured into the Bin Wise template, one sheet."""
    head = mis_post("/sf-bin-report/result", {**body, "page": 1, "limit": 1}).json()
    day = slice_(js_str(head.get("date") or body.get("date") or ""), 0, 10)
    tokens = {"DATE": day, "ROWS": js_str(head.get("total") or 0)}
    _date_tokens(tokens, day)
    cf = body.get("col_filters") or {}
    for col in ("WERKS", "NAME1", "LGTYP", "FLR"):
        vals = cf.get(col) if isinstance(cf, dict) else None
        if isinstance(vals, list) and len(vals) == 1:
            tokens[col] = js_str(vals[0])
    if not tokens.get("NAME1") and tokens.get("WERKS"):
        cols = head.get("columns") or []
        ni = cols.index("NAME1") if "NAME1" in cols else -1
        if ni >= 0 and head.get("rows") and head["rows"][0]:
            v = head["rows"][0][ni] if ni < len(head["rows"][0]) else None
            tokens["NAME1"] = js_str(v or "")
    tokens["SITE"] = _site(tokens["NAME1"]) if tokens.get("NAME1") else "ALL"
    if not tokens.get("WERKS"):
        tokens["WERKS"] = "ALL"
    rows = mis_tpl_rows(BIN_SLUG)
    tab = {"name": None, "columns": head.get("columns") or [],
           "rows": bin_row_pages(body, head.get("total")), "tokens": tokens}
    return T.stream_tabs_into_template([tab], template_path=mis_tpl_path(BIN_SLUG),
                                       name_row=rows["nameRow"], data_row=rows["dataRow"], filename=out_path)


class BadRequest(Exception):
    status = 400


def bin_workbook_file(*, date, col_filters, search, levels, use_template, out_path):
    """_binWorkbookFile: one tab per occurring combination of `levels`."""
    lv = [x for x in (levels or []) if truthy(x)]
    if not lv:
        raise BadRequest("Choose what to split the sheets by.")
    plan = mis_post("/sf-bin-report/values",
                    {"date": date, "col_filters": col_filters, "search": search, "columns": lv}).json()
    combos = plan.get("combos") or []
    counts = plan.get("counts") or []
    if not combos:
        raise BadRequest("No values to split on - nothing to put in the workbook.")
    rows = mis_tpl_rows(BIN_SLUG)

    def tabs():
        for i, combo in enumerate(combos):
            cf = dict(col_filters or {}) if isinstance(col_filters, dict) else {}
            for j, l in enumerate(lv):
                cf[l] = [combo[j] if j < len(combo) else UNDEF]
            body = {"date": date, "search": search, "col_filters": cf}
            head = mis_post("/sf-bin-report/result", {**body, "page": 1, "limit": 1}).json()
            day = slice_(js_str(head.get("date") or date or ""), 0, 10)
            tokens = {}
            for j, l in enumerate(lv):
                tokens[l] = combo[j] if j < len(combo) else UNDEF
            cols = head.get("columns") or []
            ni = cols.index("NAME1") if "NAME1" in cols else -1
            nm = js_str((head["rows"][0][ni] if ni < len(head["rows"][0]) else None) or "") \
                if ni >= 0 and head.get("rows") and head["rows"][0] else ""
            if nm:
                tokens["NAME1"] = nm
                tokens["SITE"] = _site(nm)
            tokens["DATE"] = day
            _date_tokens(tokens, day)
            tokens["SPLIT"] = " ".join(js_str(x) for x in combo)
            tokens["SPLIT_BY"] = " + ".join(lv)
            tokens["ROWS"] = js_str(counts[i]) if i < len(counts) and counts[i] is not None else ""
            yield {"name": " ".join(js_str(x) for x in combo), "columns": cols,
                   "rows": bin_row_pages(body, counts[i] if i < len(counts) else None), "tokens": tokens}

    if use_template:
        return T.stream_tabs_into_template(tabs(), template_path=mis_tpl_path(BIN_SLUG),
                                           name_row=rows["nameRow"], data_row=rows["dataRow"],
                                           filename=out_path)
    return T.stream_raw_tabs(tabs(), out_path)


def _run_bin_dump(job_id, *, date, base, levels, colFilters, search, format, sheetPer, packRows=False):
    job = _job(job_id)
    job["status"] = "running"
    job["current"] = f"bin {date or 'latest snapshot'}"
    out_dir = os.path.join(base, date_stamp())
    ensure_out_dir(out_dir)
    use_template = format == "template"
    if use_template and not os.path.exists(mis_tpl_path(BIN_SLUG)):
        job["errors"].append("no format template uploaded for Bin Wise - wrote CSV instead")
        use_template = False
    probe = mis_post("/sf-bin-report/result", {"date": date, "col_filters": colFilters, "search": search,
                                               "page": 1, "limit": 1}).json()
    day = probe.get("date") or date or date_stamp()
    lv = [x for x in (levels or []) if truthy(x)]

    if sheetPer and lv:
        job["total"] = 1
        stem = f"{file_head(job, 'BIN_WISE')}_{js_str(day)}_by_{'_'.join(lv)}"
        out_path = os.path.join(out_dir, f"{stem}.xlsx")
        tmp = f"{out_path}.part"
        r = bin_workbook_file(date=day, col_filters=colFilters, search=search, levels=lv,
                              use_template=use_template, out_path=tmp)
        job["total"] = r["sheets"] or 1
        if job.get("cancel"):
            fs_unlink_quiet(tmp)
            job["status"] = "failed"
            job["error"] = "Stopped by user - nothing written"
            return
        fs_rename(tmp, out_path)
        job["files"] = 1
        job["status"] = "done"
        job["current"] = ""
        return

    def write(extra, suffix):
        body = {"date": day, "search": search, "col_filters": {**(colFilters or {}), **(extra or {})}}
        stem = f"{file_head(job, 'BIN_WISE')}_{js_str(day)}{'__' + suffix if suffix else ''}"
        out_path = os.path.join(out_dir, f"{stem}.{'xlsx' if use_template else 'csv'}")

        def produce(tmp):
            if use_template:
                bin_template_file(body, tmp)
            else:
                pipe_to_file(mis_post("/sf-bin-report/export", body), tmp)
        return _part_write(job, out_path, produce)

    if not lv:
        job["total"] = 1
        if write(None, ""):
            job["files"] = 1
    elif not (packRows and dump_packed(job, level=lv[0], write=write, values=lambda: mis_post(
            "/sf-bin-report/values", {"date": day, "col_filters": colFilters, "search": search,
                                      "columns": [lv[0]]}).json())):
        combos = mis_post("/sf-bin-report/values", {"date": day, "col_filters": colFilters, "search": search,
                                                    "columns": lv}).json().get("combos") or []
        if not combos:
            job["errors"].append(f"{' + '.join(lv)}: no values on this snapshot - nothing written")
        job["total"] = len(combos)
        for combo in combos:
            if job.get("cancel"):
                break
            label = _combo_label(lv, combo)
            job["current"] = label
            f = {l: [combo[i] if i < len(combo) else UNDEF] for i, l in enumerate(lv)}
            try:
                if write(f, _combo_suffix(lv, combo)):
                    job["files"] += 1
            except Exception as e:  # noqa: BLE001
                job["errors"].append(_clip(f"{label}: {_err_msg(e)}"))
    _finish(job)


def _opt(o, k, dflt):
    """A destructured option with a default: undefined (missing) -> the default."""
    v = o.get(k, UNDEF) if isinstance(o, dict) else UNDEF
    return dflt if v is UNDEF else v


def start_bin(opts=None):
    o = opts or {}
    date = _opt(o, "date", None)
    base = trim(_s(_opt(o, "base", UNDEF)))
    if not base:
        raise ValueError("Folder is required")
    levels = str_list(_opt(o, "levels", []))
    sheet_per = truthy(_opt(o, "sheetPer", False))
    pack = truthy(_opt(o, "packRows", False)) and len(levels) > 0 and not sheet_per
    cf = _norm_obj(_opt(o, "colFilters", None))
    fmt = "template" if _opt(o, "format", "raw") == "template" else "raw"
    search = _opt(o, "search", None)
    sig = (f"bin|{js_str(date) if truthy(date) else 'latest'}|{fmt}|{','.join(levels)}|{base}"
           f"|{js_dumps(cf)}|{_s(search)}|{'wb' if sheet_per else 'files'}|{'pack' if pack else 'each'}")
    return start_job(sig, lambda jid: _run_bin_dump(
        jid, date=date, base=base, levels=levels, colFilters=cf, search=search, format=fmt,
        sheetPer=sheet_per, packRows=pack))


# ── DAY WISE SALE & STOCK TREND dump ──────────────────────────────────────────
def day_trend_slice_export(job, *, body, ext, head, frm, to, levels, out_dir) -> int:
    """_dayTrendSliceExport: one /export-split response cut into the per-combination files."""
    r = post_stream(f"/sf-day-trend/export-split?fmt={ext}", {**body, "split_by": levels})
    if not r.ok:
        raise Exception(ml_bad(r, "ml-engine /sf-day-trend/export-split"))
    staged = []
    st = {"out": None, "want": -1, "meta": b""}

    def begin(meta):
        vals = meta.get("values") or []
        label = _combo_label(levels, vals)
        job["current"] = label
        if meta.get("error"):
            job["errors"].append(_clip(f"{label}: {js_str(meta['error'])}"))
            return
        final = os.path.join(out_dir, f"{head}_{frm}_to_{to}__{_combo_suffix(levels, vals)}.{ext}")
        tmp = f"{final}.part"
        staged.append((tmp, final))
        job["total"] = len(staged)
        st["out"] = fs_open_write(tmp)

    def close_out():
        if st["out"] is not None:
            st["out"].close()
            st["out"] = None

    def discard():
        for tmp, _f in staged:
            fs_unlink_quiet(tmp)

    try:
        for chunk in r.chunks():
            if job.get("cancel"):
                break
            beat(job)
            while chunk:
                if st["want"] < 0:
                    nl = chunk.find(b"\n")
                    if nl < 0:
                        st["meta"] += chunk
                        chunk = b""
                        break
                    line = (st["meta"] + chunk[:nl]).decode("utf-8", errors="replace")
                    st["meta"] = b""
                    chunk = chunk[nl + 1:]
                    cur = js_loads(line)
                    w = to_number(cur.get("size"))
                    st["want"] = w if isinstance(w, (int, float)) and w == w else 0
                    begin(cur)
                    if not st["want"]:
                        close_out()
                        st["want"] = -1
                else:
                    take = chunk[:int(st["want"])]
                    if st["out"] is not None:
                        st["out"].write(take)
                    st["want"] -= len(take)
                    chunk = chunk[len(take):]
                    if not st["want"]:
                        close_out()
                        st["want"] = -1
        close_out()
        if not job.get("cancel") and (st["want"] >= 0 or st["meta"]):
            raise Exception("the response ended part-way through a file")
    except Exception as e:  # noqa: BLE001
        if st["out"] is not None:
            try:
                st["out"].close()
            except Exception:  # noqa: BLE001
                pass
        r.close()
        discard()
        raise Exception(f"single-pass Day Trend split failed ({explain_error(e)})") from None
    if job.get("cancel"):
        r.close()
        discard()
        return 0
    n = 0
    for tmp, final in staged:
        fs_rename(tmp, final)
        n += 1
    return n


def _run_day_trend_dump(job_id, *, base, days, groupBy, stockTags, measures, colFilters, levels, format,
                        reportSlug, packRows=False, fastCsv=False):
    job = _job(job_id)
    job["status"] = "running"
    job["current"] = "resolving the latest loaded day"
    out_dir = os.path.join(base, date_stamp())
    ensure_out_dir(out_dir)
    params = dump_params("/sf-day-trend/params")
    to = params.get("latest")
    if not to:
        job["status"] = "failed"
        job["error"] = "No stock day is loaded - nothing to trend"
        return
    rep = None
    if reportSlug:
        job["current"] = f"reading report {reportSlug}"
        rep = dump_report_def("/sf-day-trend-report/defs", reportSlug)
        if not rep:
            job["status"] = "failed"
            job["error"] = f"No Day Wise Trend Report '{reportSlug}' - it was deleted or renamed"
            return
        d = rep.get("definition") or {}
        days = d.get("days") or days
        groupBy = d.get("group_by") or []
        stockTags = d.get("stock_tags") or []
        measures = d.get("measures") or []
        colFilters = {**(colFilters or {}), **(d.get("filters") or {})}
    defn = (rep.get("definition") or {}) if rep else {}
    # A row per date (sf_day_trend_vertical): exported once per value. Packing counts rows without the
    # days, and the one-pass split is the side-by-side sheet's.
    vertical = defn.get("layout") == "vertical"
    period = "month" if rep and defn.get("period") == "month" else "day"
    if period == "month":
        n = max(1, min(parse_int(defn.get("months", UNDEF)) or 3, (params.get("maxMonths") or 18) + 1))
        y, m = (int(x) for x in js_str(to).split("-")[:2])
        t = y * 12 + (m - 1) - (n - 1)
        frm = f"{t // 12}-{(t % 12) + 1:02d}-01"
    else:
        n = max(1, min(parse_int(days) or 30, (params.get("maxDays") or 31) - 1))
        dt = datetime.strptime(js_str(to)[:10], "%Y-%m-%d") - timedelta(days=n)
        frm = dt.strftime("%Y-%m-%d")
    ext = "csv" if format == "csv" else "xlsx"
    scope = {"period": period, "from_date": frm, "to_date": to,
             "group_by": groupBy if groupBy else None,
             "stock_tags": stockTags if stockTags else None,
             "measures": measures if measures else None,
             # Every export of this dump reads ONE stored build of the sheet (sf_day_trend
             # _snapshot_read), shared with the other -TR schedules on the same grain.
             "use_snapshot": True}
    if fastCsv and ext == "csv":
        # Snowflake writes the split's CSV files (sf_day_trend._split_unload) - schedule opt-in.
        scope["unload"] = True
    if rep:
        scope["v2r_plants"] = defn.get("v2r_plants") if defn.get("v2r_plants") else None
        scope["store_only"] = truthy(defn.get("store_only"))
        scope["stock_total"] = defn.get("stock_total") or "add"
        if vertical:
            scope["layout"] = "vertical"
        if defn.get("avg_fixture") not in (None, ""):
            scope["avg_fixture"] = defn.get("avg_fixture")
        if defn.get("dim_filters"):
            scope["dim_conds"] = defn["dim_filters"]
        if defn.get("col_filters"):
            scope["meas_conds"] = defn["col_filters"]
    lv = [x for x in (levels or []) if truthy(x)]
    head_name = mis_safe(js_str(rep.get("slug")).upper()) if rep else "DAY_WISE_SALE_STOCK_TREND"

    def write(extra, suffix):
        body = {**scope, "filters": {**(colFilters or {}), **(extra or {})}}
        if not body["filters"]:
            body["filters"] = None
        head = file_head(job, head_name)
        out_path = os.path.join(out_dir, f"{head}_{frm}_to_{js_str(to)}{'__' + suffix if suffix else ''}.{ext}")

        def produce(tmp):
            r = post_stream(f"/sf-day-trend/export?fmt={ext}", body)
            if not r.ok:
                raise Exception(ml_bad(r, "ml-engine /sf-day-trend/export"))
            pipe_to_file(r, tmp)
        return _part_write(job, out_path, produce)

    if not lv:
        job["total"] = 1
        job["current"] = f"{frm} .. {js_str(to)}"
        if write(None, ""):
            job["files"] = 1
    elif not (packRows and not vertical and dump_packed(job, level=lv[0], write=write, values=lambda: mis_post(
            "/sf-day-trend/values", {"period": period, "from_date": frm, "to_date": to, "columns": [lv[0]],
                                     "filters": colFilters, "dim_conds": scope.get("dim_conds") or None,
                                     "group_by": scope.get("group_by") or []}).json())):
        sliced = False
        try:
            body = {**scope, "filters": colFilters if colFilters else None}
            n = 0 if vertical else day_trend_slice_export(job, body=body, ext=ext, head=file_head(job, head_name), frm=frm,
                                       to=js_str(to), levels=lv, out_dir=out_dir)
            job["files"] += n
            sliced = not vertical
            if sliced and not n and not job.get("cancel") and not job["errors"]:
                job["errors"].append(f"{' + '.join(lv)}: no values in this window - nothing written")
        except Exception as e:  # noqa: BLE001
            job["errors"].append(_clip(f"{_err_msg(e)} - fell back to one export per value"))
            job["files"] = 0
        v = {"combos": []} if sliced or job.get("cancel") else mis_post(
            "/sf-day-trend/values", {"period": period, "from_date": frm, "to_date": to, "columns": lv,
                                     "filters": colFilters, "dim_conds": scope.get("dim_conds") or None}).json()
        combos = v.get("combos") or []
        if not sliced and not job.get("cancel") and not combos:
            job["errors"].append(f"{' + '.join(lv)}: no values in this window - nothing written")
        if not sliced:
            job["total"] = len(combos)
        _write_combos(job, lv, combos, write)
    _finish(job)


def _write_combos(job, lv, combos, write):
    for combo in combos:
        if job.get("cancel"):
            break
        label = _combo_label(lv, combo)
        job["current"] = label
        f = {l: [combo[i] if i < len(combo) else UNDEF] for i, l in enumerate(lv)}
        try:
            if write(f, _combo_suffix(lv, combo)):
                job["files"] += 1
        except Exception as e:  # noqa: BLE001
            job["errors"].append(_clip(f"{label}: {_err_msg(e)}"))


def start_day_trend(opts=None):
    o = opts or {}
    base = trim(_s(_opt(o, "base", UNDEF)))
    if not base:
        raise ValueError("Folder is required")
    lv = str_list(_opt(o, "levels", []))
    pack = truthy(_opt(o, "packRows", False)) and len(lv) > 0
    cf = _norm_obj(_opt(o, "colFilters", None))
    fmt = "csv" if _opt(o, "format", "xlsx") == "csv" else "xlsx"
    days = max(1, min(parse_int(_opt(o, "days", 30)) or 30, 31))
    gb = str_list(_opt(o, "groupBy", []))
    tg = str_list(_opt(o, "stockTags", []))
    ms = str_list(_opt(o, "measures", []))
    rs = trim(_s(_opt(o, "reportSlug", ""))).lower()
    fast = truthy(_opt(o, "fastCsv", False)) and fmt == "csv"
    sig = (f"daytrend|{rs}|{days}|{fmt}|{','.join(gb)}|{','.join(tg)}|{','.join(ms)}"
           f"|{','.join(lv)}|{base}|{js_dumps(cf)}|{'pack' if pack else 'each'}")
    return start_job(sig, lambda jid: _run_day_trend_dump(
        jid, base=base, days=days, groupBy=gb, stockTags=tg, measures=ms, colFilters=cf, levels=lv,
        format=fmt, reportSlug=rs, packRows=pack, fastCsv=fast))


# ── TNA REPORT dump ───────────────────────────────────────────────────────────
def _run_tna_dump(job_id, *, base, groupBy, measures, stages, stageCols, colFilters, levels, format,
                  reportSlug, packRows=False):
    job = _job(job_id)
    job["status"] = "running"
    job["current"] = "checking what is loaded"
    out_dir = os.path.join(base, date_stamp())
    ensure_out_dir(out_dir)
    params = dump_params("/sf-tna/params")
    stats = (params or {}).get("stats") or {} if isinstance(params, dict) else {}
    loaded = slice_(js_str(stats.get("loadedAt") or ""), 0, 10)
    if not truthy(stats.get("rows")):
        job["status"] = "failed"
        job["error"] = "The TNA extract is empty - nothing to dump"
        return
    stamp = loaded or date_stamp()
    ext = "csv" if format == "csv" else "xlsx"
    scope = {"group_by": groupBy or None, "measures": measures or None, "stages": stages or None,
             "stage_cols": stageCols or None, "from_date": None, "to_date": None}
    rep = None
    if reportSlug:
        job["current"] = f"reading report {reportSlug}"
        rep = dump_report_def("/sf-tna-report/defs", reportSlug)
        if not rep:
            job["status"] = "failed"
            job["error"] = f"No TNA Report '{reportSlug}' - it was deleted or renamed"
            return
        q = rep.get("request") or {}
        scope = {k: q.get(k, UNDEF) for k in ("group_by", "measures", "stages", "stage_cols", "conditions",
                                             "search", "date_basis", "from_date", "to_date")}
        colFilters = {**(colFilters or {}), **(q.get("filters") or {})}
    lv = [x for x in (levels or []) if truthy(x)]
    head_name = mis_safe(js_str(rep.get("slug")).upper()) if rep else "TNA_REPORT"

    def write(extra, suffix):
        body = {**scope, "filters": {**(colFilters or {}), **(extra or {})}}
        if not body["filters"]:
            body["filters"] = None
        out_path = os.path.join(out_dir, f"{file_head(job, head_name)}_{stamp}{'__' + suffix if suffix else ''}.{ext}")
        return _part_write(job, out_path, lambda tmp: pipe_to_file(mis_post(f"/sf-tna/export?fmt={ext}", body), tmp))

    if not lv:
        job["total"] = 1
        job["current"] = f"the whole extract as at {stamp}"
        if write(None, ""):
            job["files"] = 1
    elif not (packRows and dump_packed(job, level=lv[0], write=write, values=lambda: mis_post(
            "/sf-tna/values", {"columns": [lv[0]], "filters": colFilters, "date_basis": scope.get("date_basis", UNDEF),
                               "from_date": scope.get("from_date", UNDEF), "to_date": scope.get("to_date", UNDEF),
                               "search": scope.get("search", UNDEF),
                               "group_by": scope.get("group_by") or []}).json())):
        v = mis_post("/sf-tna/values", {"columns": lv, "filters": colFilters,
                                        "date_basis": scope.get("date_basis", UNDEF),
                                        "from_date": scope.get("from_date", UNDEF),
                                        "to_date": scope.get("to_date", UNDEF),
                                        "search": scope.get("search", UNDEF)}).json()
        combos = v.get("combos") or []
        if not combos:
            job["errors"].append(f"{' + '.join(lv)}: no values in the extract - nothing written")
        job["total"] = len(combos)
        _write_combos(job, lv, combos, write)
    _finish(job)


def start_tna(opts=None):
    o = opts or {}
    base = trim(_s(_opt(o, "base", UNDEF)))
    if not base:
        raise ValueError("Folder is required")
    lv = str_list(_opt(o, "levels", []))
    pack = truthy(_opt(o, "packRows", False)) and len(lv) > 0
    cf = _norm_obj(_opt(o, "colFilters", None))
    fmt = "csv" if _opt(o, "format", "xlsx") == "csv" else "xlsx"
    gb, ms = str_list(_opt(o, "groupBy", [])), str_list(_opt(o, "measures", []))
    st, sc = str_list(_opt(o, "stages", [])), str_list(_opt(o, "stageCols", []))
    raw = trim(_s(_opt(o, "reportSlug", ""))).lower()
    rs = raw if MIS_SLUG_RE.fullmatch(raw) else ""
    sig = (f"tna|{fmt}|{','.join(gb)}|{','.join(ms)}|{','.join(st)}|{','.join(sc)}"
           f"|{','.join(lv)}|{base}|{js_dumps(cf)}|{rs}|{'pack' if pack else 'each'}")
    return start_job(sig, lambda jid: _run_tna_dump(
        jid, base=base, groupBy=gb, measures=ms, stages=st, stageCols=sc, colFilters=cf, levels=lv,
        format=fmt, reportSlug=rs, packRows=pack))


# ── PO PENDING / PO VARIANT report dumps ──────────────────────────────────────
VPO_DUMP = {
    "pend": {"eng": "/sf-var-po-pend", "defs": "/sf-var-po-pend-report", "label": "PO Pending Report",
             "tag": "varpopend"},
    "po": {"eng": "/sf-var-po", "defs": "/sf-var-po-report", "label": "PO Variant Report", "tag": "varpo"},
}


def _nn(v):
    """v ?? null"""
    return None if v is UNDEF else v


def _run_var_po_report_dump(job_id, *, kind, base, reportSlug, level, format, levelValues=None, packRows=False):
    job = _job(job_id)
    K = VPO_DUMP[kind]
    job["status"] = "running"
    job["current"] = "checking what is loaded"
    out_dir = os.path.join(base, date_stamp())
    ensure_out_dir(out_dir)
    if kind == "pend":
        params = dump_params(f"{K['eng']}/params")
        if not truthy((params or {}).get("openLines") if isinstance(params, dict) else None):
            job["status"] = "failed"
            job["error"] = ("GOLD.VW_PO_PENDING_DAILY_SNAP has no pending PO line - check Snowflake task "
                            "GOLD.TASK_PO_PENDING_DAILY_SNAP")
            return
    job["current"] = f"reading report {reportSlug}"
    rep = dump_report_def(f"{K['defs']}/defs", reportSlug)
    if not rep:
        job["status"] = "failed"
        job["error"] = f"No {K['label']} '{reportSlug}' - it was deleted or renamed"
        return
    q = dict(rep.get("request") or {})
    picked = levelValues[level] if (level and levelValues and isinstance(levelValues.get(level), list)) else []
    if picked:
        q["filters"] = {**(q.get("filters") or {}), level: picked}
    to_date = q.get("to_date") or _iso(_ist_now_ms() - (1 if kind == "po" else 0) * 86400e3)
    scope = {**q, "to_date": to_date}
    ext = "csv" if format == "csv" else "xlsx"
    qf = q.get("filters", UNDEF)

    def write(extra, suffix):
        filters = {**(q.get("filters") or {}), **(extra or {})}
        body = {**scope, "filters": filters if filters else None}
        head = file_head(job, mis_safe(js_str(rep.get("slug")).upper()))
        out_path = os.path.join(out_dir, f"{head}_{js_str(to_date)}{'__' + suffix if suffix else ''}.{ext}")
        return _part_write(job, out_path,
                           lambda tmp: pipe_to_file(mis_post(f"{K['eng']}/export?fmt={ext}", body), tmp))

    if not level:
        job["total"] = 1
        job["current"] = f"{js_str(rep.get('name', UNDEF))} as at {js_str(to_date)}"
        if write(None, ""):
            job["files"] = 1
    elif not (packRows and dump_packed(job, level=level, write=write, values=lambda: mis_post(
            f"{K['eng']}/values", {"columns": [level], "filters": qf if truthy(qf) else None, "to_date": to_date,
                                   "from_date": q.get("from_date") or None, "months": _nn(q.get("months", UNDEF)),
                                   "group_by": _nn(q.get("group_by", UNDEF)), "count_grain": True}).json())):
        v = mis_post(f"{K['eng']}/values", {"dim": level, "filters": qf if truthy(qf) else None,
                                            "to_date": to_date, "from_date": q.get("from_date") or None,
                                            "months": _nn(q.get("months", UNDEF)),
                                            "search": q.get("search") or None}).json()
        if truthy(v.get("truncated")):
            job["status"] = "failed"
            job["error"] = f"{level} has more than {js_str(v.get('cap', UNDEF))} values in this report - split on a coarser column"
            return
        vals = [x for x in (v.get("values") or []) if not picked or x in picked]
        if not vals:
            job["errors"].append(f"{level}: no values in the report - nothing written")
        job["total"] = len(vals)
        for val in vals:
            if job.get("cancel"):
                break
            job["current"] = f"{level}={js_str(val)}"
            try:
                if write({level: [val]}, f"{mis_safe(level)}_{mis_safe(val)}"):
                    job["files"] += 1
            except Exception as e:  # noqa: BLE001
                job["errors"].append(_clip(f"{level}={js_str(val)}: {_err_msg(e)}"))
    _finish(job)


def _start_var_po(kind, opts=None):
    K = VPO_DUMP.get(kind)
    if not K:
        raise ValueError(f"Unknown PO report kind '{kind}'")
    o = opts or {}
    base = trim(_s(_opt(o, "base", UNDEF)))
    if not base:
        raise ValueError("Folder is required")
    rs = trim(_s(_opt(o, "reportSlug", ""))).lower()
    if not MIS_SLUG_RE.fullmatch(rs):
        raise ValueError(f"Pick a saved {K['label']}")
    lv = trim(_s(_opt(o, "level", ""))).upper()
    fmt = "csv" if _opt(o, "format", "xlsx") == "csv" else "xlsx"
    pack = truthy(_opt(o, "packRows", False)) and bool(lv)
    lvv_in = _opt(o, "levelValues", None)
    vals = str_list(lvv_in.get(lv)) if lv and isinstance(lvv_in, dict) and isinstance(lvv_in.get(lv), list) else []
    lvv = {lv: vals} if vals else None
    sig = f"{K['tag']}|{fmt}|{rs}|{lv}|{base}|{js_dumps(lvv or {})}|{'pack' if pack else 'each'}"
    return start_job(sig, lambda jid: _run_var_po_report_dump(
        jid, kind=kind, base=base, reportSlug=rs, level=lv, format=fmt, levelValues=lvv, packRows=pack))


def start_var_po_pend(opts=None):
    return _start_var_po("pend", opts)


def start_var_po_report(opts=None):
    return _start_var_po("po", opts)


# ── SCM REPORT dump ───────────────────────────────────────────────────────────
def _run_scm_dump(job_id, *, report, base, columns, colFilters, search, levels, format, packRows=False):
    job = _job(job_id)
    job["status"] = "running"
    job["current"] = "checking what is loaded"
    out_dir = os.path.join(base, date_stamp())
    ensure_out_dir(out_dir)
    try:
        r = engine_request("GET", f"/sf-scm/params?report={enc(report)}", UNDEF, timeout_ms=300_000)
        params = js_loads(r.text())
    except EngineTimeout:
        raise Exception("The operation was aborted due to timeout") from None
    if isinstance(params, dict) and truthy(params.get("detail")):
        raise Exception(js_str(params["detail"]))
    stats = params.get("stats") if isinstance(params, dict) else None
    if not params or not stats or not truthy(stats.get("rows")):
        lab = (params.get("label") if isinstance(params, dict) else None) or report
        job["status"] = "failed"
        job["error"] = f"{js_str(lab)} is empty - nothing to dump"
        return
    label = params.get("label") or report
    view = js_str(params["table"]).split(".")[-1] if truthy(params.get("table")) else report.upper()
    ext = "xlsx" if format == "xlsx" else "csv"
    scope = {"report": report, "columns": columns or None, "search": search or None}
    lv = [x for x in (levels or []) if truthy(x)]

    def write(extra, suffix):
        body = {**scope, "col_filters": {**(colFilters or {}), **(extra or {})}}
        if not body["col_filters"]:
            body["col_filters"] = None
        py = mis_post(f"/sf-scm/export?fmt={ext}", body)
        cd = py.headers.get("content-disposition") or ""
        m = re.search(r'filename="?([^";]+)"?', cd, re.I)
        engine_stem = re.sub(r"\.(csv|xlsx)$", "", m.group(1), flags=re.I) if m else view
        out_path = os.path.join(out_dir, f"{file_head(job, engine_stem)}{'__' + suffix if suffix else ''}.{ext}")
        return _part_write(job, out_path, lambda tmp: pipe_to_file(py, tmp))

    if not lv:
        job["total"] = 1
        job["current"] = js_str(label)
        if write(None, ""):
            job["files"] = 1
    elif not (packRows and dump_packed(job, level=lv[0], write=write, values=lambda: mis_post(
            "/sf-scm/values", {"report": report, "split_cols": [lv[0]], "col_filters": colFilters,
                               "search": search or None}).json())):
        v = mis_post("/sf-scm/values", {"report": report, "split_cols": lv, "col_filters": colFilters,
                                        "search": search or None}).json()
        combos = v.get("combos") or []
        if not combos:
            job["errors"].append(f"{' + '.join(lv)}: no values in {js_str(label)} - nothing written")
        job["total"] = len(combos)
        _write_combos(job, lv, combos, write)
    _finish(job)


def start_scm(opts=None):
    o = opts or {}
    rep = trim(_s(_opt(o, "report", UNDEF))).lower()
    if not rep:
        raise ValueError("Report is required")
    base = trim(_s(_opt(o, "base", UNDEF)))
    if not base:
        raise ValueError("Folder is required")
    cols = str_list(_opt(o, "columns", []))
    lv = str_list(_opt(o, "levels", []))
    pack = truthy(_opt(o, "packRows", False)) and len(lv) > 0
    cf = _norm_obj(_opt(o, "colFilters", None))
    fmt = "xlsx" if _opt(o, "format", "csv") == "xlsx" else "csv"
    s = trim(_s(_opt(o, "search", None)))
    sig = (f"scm|{rep}|{fmt}|{','.join(cols)}|{','.join(lv)}|{s}|{base}"
           f"|{js_dumps(cf)}|{'pack' if pack else 'each'}")
    return start_job(sig, lambda jid: _run_scm_dump(
        jid, report=rep, base=base, columns=cols, colFilters=cf, search=s or None, levels=lv, format=fmt,
        packRows=pack))


# ── ALLOCATION GAP REPORTS dump ───────────────────────────────────────────────
def _run_alloc_gap_dump(job_id, *, base, reports, session):
    job = _job(job_id)
    job["status"] = "running"
    job["current"] = "asking which session is loaded"
    params = ml_call("/sf-alloc-gap/params", timeout_ms=600_000) or {}
    ses = trim(_s(session)) or params.get("latest")
    if not ses:
        job["status"] = "failed"
        job["error"] = "No allocation session is loaded — there is nothing to report on"
        return
    if params.get("layoutProblems"):
        job["errors"].append(slice_("template layout: " + " | ".join(js_str(x) for x in params["layoutProblems"]), 0, 500))
    known = {}
    for r in params.get("reports") or []:
        known[r.get("key")] = r
    want = [k for k in (reports if reports else list(known)) if k in known]
    missing = [k for k in (reports or []) if k not in known]
    if missing:
        job["errors"].append(f"unknown report(s) skipped: {', '.join(missing)}")
    if not want:
        job["status"] = "failed"
        job["error"] = "No known reports selected"
        return
    out_dir = os.path.join(base, f"{file_head(job, 'ALC-GAP')}_{mis_safe(ses)}")
    ensure_out_dir(out_dir)
    job["total"] = len(want)
    for key in want:
        if job.get("cancel"):
            break
        rep = known[key]
        job["current"] = rep.get("title") or key
        out_path = os.path.join(out_dir, f"{mis_safe(rep.get('file') or key)}.xlsx")
        tmp = f"{out_path}.part"
        try:
            res = get_stream(f"/sf-alloc-gap/export?report={enc(key)}&session={enc(ses)}", 2 * 60 * 60 * 1000)
            if not res.ok:
                raise Exception(describe_bad_response(res.status, res.text(), f"ml-engine /sf-alloc-gap/export {key}"))
            pipe_to_file(res, tmp)
            if job.get("cancel"):
                fs_unlink_quiet(tmp)
                break
            fs_rename(tmp, out_path)
            job["files"] += 1
        except Exception as e:  # noqa: BLE001
            fs_unlink_quiet(tmp)
            job["errors"].append(_clip(f"{js_str(rep.get('title') or key)}: {_err_msg(e)}"))
        job["done"] = (job.get("done") or 0) + 1
    if job.get("cancel"):
        job["status"] = "failed"
        job["error"] = f"Stopped by user — {job['files']} file(s) written"
        return
    job["status"] = "done" if job["files"] else "failed"
    if not job["files"]:
        job["error"] = job["errors"][0] if job["errors"] else "No files written"
    job["current"] = ""


def start_alloc_gap(opts=None):
    o = opts or {}
    base = trim(_s(_opt(o, "base", UNDEF)))
    if not base:
        raise ValueError("Folder is required")
    reports = _opt(o, "reports", [])
    src = reports if isinstance(reports, list) else _s(reports).split(",")
    rep = [trim(js_str(x)) for x in src if trim(js_str(x))]
    ses = trim(_s(_opt(o, "session", None))) or None
    sig = f"allocgap|{base}|{','.join(sorted(rep, key=_u16key))}|{ses or 'latest'}"
    return start_job(sig, lambda jid: _run_alloc_gap_dump(jid, base=base, reports=rep, session=ses),
                     done=0, total=len(rep) or 27)


def _u16key(s):
    return s.encode("utf-16-be")


# ── ARS STORE x GEN x COLOUR dump (BRONZE.ARS_ST_GEN_CLR) ─────────────────────
# Asked 03-Dec-2026: the Allocation > ARS Gen x Colour page's CSV, written to a folder - ALWAYS the
# latest session at the moment it fires (no session is ever stored). Optional `level`: one file per
# value of one column (RDC, a store, a category ...). Files land in <base>/ALC-GEN-CLR_<session>/,
# named for the run, as the gap workbooks are: two firings between two runs are the same numbers.
ALC_GC_LEVEL = "ars_gen_clr"
ALC_GC_SPLIT_COLS = ("RDC", "ST_CD", "MAJ_CAT", "SEG", "DIV", "SUB_DIV")


def _run_alloc_gen_clr_dump(job_id, *, base, level, colFilters=None):
    job = _job(job_id)
    job["status"] = "running"
    job["current"] = "asking which session is loaded"
    params = ml_call(f"/sf-ars-alloc/params?level={ALC_GC_LEVEL}", timeout_ms=900_000) or {}
    ses = params.get("session")
    if not ses:
        job["status"] = "failed"
        job["error"] = "No ARS session is loaded in BRONZE.ARS_ST_GEN_CLR - there is nothing to dump"
        return
    out_dir = os.path.join(base, f"ALC-GEN-CLR_{mis_safe(ses)}")
    ensure_out_dir(out_dir)
    stem = file_head(job, "ARS_ST_GEN_CLR")

    def write(extra, suffix):
        cf = {**(colFilters or {}), **(extra or {})}
        body = {"level": ALC_GC_LEVEL, "session": ses, "col_filters": cf or None}
        py = mis_post("/sf-ars-alloc/export", body)
        out_path = os.path.join(out_dir, f"{stem}_{mis_safe(ses)}{'__' + suffix if suffix else ''}.csv")
        return _part_write(job, out_path, lambda tmp: pipe_to_file(py, tmp))

    if not level:
        job["total"] = 1
        job["current"] = f"session {ses}"
        if write(None, ""):
            job["files"] = 1
    else:
        v = mis_post("/sf-ars-alloc/values", {"level": ALC_GC_LEVEL, "session": ses,
                                              "columns": [level], "col_filters": colFilters or None}).json()
        combos = v.get("combos") or []
        if not combos:
            job["errors"].append(f"{level}: no values in session {ses} - nothing written")
        job["total"] = len(combos)
        _write_combos(job, [level], combos, write)
    _finish(job)


def start_alloc_gen_clr(opts=None):
    o = opts or {}
    base = trim(_s(_opt(o, "base", UNDEF)))
    if not base:
        raise ValueError("Folder is required")
    level = trim(_s(_opt(o, "level", None))).upper()
    if level and level not in ALC_GC_SPLIT_COLS:
        raise ValueError(f"Split by must be one of {', '.join(ALC_GC_SPLIT_COLS)}")
    # Optional filters: the extract's own tick-lists and the MIS store / product masters (SM_* / PM_*).
    cf = _norm_obj(_opt(o, "colFilters", None))
    sig = f"allocgenclr|{base}|{level or '-'}|{js_dumps(cf)}"
    return start_job(sig, lambda jid: _run_alloc_gen_clr_dump(jid, base=base, level=level or None,
                                                              colFilters=cf),
                     done=0, total=1)


# ── ST-MJ GAP DASHBOARD dump ──────────────────────────────────────────────────
STMJ_GAP_WAIT_MS = 45 * 60 * 1000
STMJ_POLL_S = 20


def _run_st_mj_gap_dump(job_id, *, base, withRows):
    job = _job(job_id)
    job["status"] = "running"
    job["current"] = "checking the ST-MJ gap data"
    deadline = time.time() * 1000 + STMJ_GAP_WAIT_MS
    while True:
        if job.get("cancel"):
            job["status"] = "failed"
            job["error"] = "Stopped by user"
            return
        s = ml_call("/sf-stmj-gap/summary", method="POST", body={"grain": "zone"}, timeout_ms=120_000) or {}
        if s.get("status") == "ready":
            break
        if time.time() * 1000 > deadline:
            job["status"] = "failed"
            job["error"] = f"The {js_str(s.get('as_of', UNDEF))} gap data was still building after 45 min - nothing written"
            return
        job["current"] = f"waiting for the {js_str(s.get('as_of', UNDEF))} build ({js_str(s.get('elapsed') or 0)}s so far)"
        time.sleep(STMJ_POLL_S)
    day = js_str(s.get("as_of", UNDEF))
    out_dir = os.path.join(base, f"ST-MJ-GAP_{day}")
    ensure_out_dir(out_dir)
    out_path = os.path.join(out_dir, f"{mis_safe(file_head(job, 'ST-MJ-GAP-DASHBOARD'))}_{day}.xlsx")
    tmp = f"{out_path}.part"
    job["total"] = 1
    job["current"] = f"writing the {day} workbook"
    try:
        q = f"?as_of={enc(day)}&with_rows={0 if withRows is False else 1}"
        res = get_stream(f"/sf-stmj-gap/export{q}", 30 * 60 * 1000)
        if not res.ok:
            raise Exception(describe_bad_response(res.status, res.text(), "ml-engine /sf-stmj-gap/export"))
        pipe_to_file(res, tmp)
        fs_rename(tmp, out_path)
        job["files"] = 1
        job["done"] = 1
        job["status"] = "done"
        job["current"] = ""
    except Exception as e:  # noqa: BLE001
        fs_unlink_quiet(tmp)
        job["status"] = "failed"
        job["error"] = _err_msg(e)


def start_st_mj_gap(opts=None):
    o = opts or {}
    base = trim(_s(_opt(o, "base", UNDEF)))
    if not base:
        raise ValueError("Folder is required")
    with_rows = _opt(o, "withRows", True)
    sig = f"stmjgap|{base}|{0 if with_rows is False else 1}"
    return start_job(sig, lambda jid: _run_st_mj_gap_dump(jid, base=base, withRows=with_rows), done=0, total=1)


# ── Template pours (MIS + Inventory) ──────────────────────────────────────────
INV_TPL_MAX = 50_000
INV_FILTER_COLS = {"ST_TYP", "ST_CD", "SEG", "DIV", "SUB_DIV", "MJ", "ART_TYPE", "CLR", "SLOC", "SRC"}
INV_LABELS = {"ST_CD": "ST_CD", "ART": "ARTICLE", "ART_DESC": "ARTICLE_DESC", "OP_Q": "OP-STK-Q",
              "OP_V": "OP-STK-V", "IN_Q": "IN-Q", "OUT_Q": "OUT-Q", "CL_Q": "CL-STK-Q", "CL_V": "CL-STK-V",
              "NEG_Q": "NEG-CL-STK-Q", "NEG_V": "NEG-CL-STK-V"}
INV_MEAS = {"OP_Q", "OP_V", "IN_Q", "OUT_Q", "CL_Q", "CL_V", "NEG_Q", "NEG_V"}


def inv_label(c):
    s = js_str(c)
    if isinstance(c, str) and c in INV_LABELS:
        return INV_LABELS[c]
    if s in ("GRID_COL", "GRID_VAL") and isinstance(c, str):
        return {"GRID_COL": "GRID", "GRID_VAL": "VALUE"}[s]
    if s.endswith("_PCT") and s[:-4] in INV_LABELS:
        return f"{INV_LABELS[s[:-4]]} %"
    if re.match(r"^(PM|SM):", s):
        return s[3:]
    return c


def inv_book_label(c):
    s = js_str(c)
    return s[3:] if re.match(r"^(SM|PM):", s) else inv_label(c)


def _js_round(x):
    return math.floor(x + 0.5)


def inv_tpl_data(run, units):
    cols = run.get("columns") or []
    kl = units == "kl"
    rows = []
    for r in run.get("rows") or []:
        v = []
        for i, x in enumerate(r):
            c = cols[i] if i < len(cols) else UNDEF
            if not kl or not (isinstance(c, str) and c in INV_MEAS) or x is None or x == "":
                v.append(x)
                continue
            n = to_number(x)
            if isinstance(n, float) and n != n:
                v.append(float("nan"))
                continue
            val = _js_round((n / (1000 if c.endswith("_Q") else 100000)) * 1000) / 1000
            v.append(T.xl_num(val) if math.isfinite(val) else val)
        rows.append(v + v)
    return {"columns": [inv_label(c) for c in cols] + list(cols), "rows": rows, "name": run.get("name", UNDEF)}


def tpl_pour(slug, data, extra_tokens, file=None, rows=None) -> bytes:
    """_tplPour (exported as tpl.pour)."""
    return T.tpl_pour(data, extra_tokens, file or mis_tpl_path(slug), rows or mis_tpl_rows(slug))


def mis_template_buffer(slug, body) -> bytes:
    """_misTemplateBuffer: the report's rows (first 5,000) poured into its template."""
    data = mis_post_json("/sf-mis-report/run", {**body, "page": 1, "limit": 5000})
    return tpl_pour(slug, data, {"DATE": body.get("from_date", UNDEF), "FROM": body.get("from_date", UNDEF),
                                 "TO": body.get("to_date", UNDEF), "REPORT": data.get("name") or slug})


def inv_tpl_from_run(slug, run, units) -> bytes:
    return tpl_pour(slug, inv_tpl_data(run, units),
                    {"DATE": run.get("asOf", UNDEF), "AS_OF": run.get("asOf", UNDEF),
                     "REPORT": run.get("name") or slug}, inv_tpl_path(slug), inv_tpl_rows(slug))


def inv_template_buffer(slug, body) -> bytes:
    run = mis_post_json("/sf-inv-report/run", {**body, "slug": slug, "page": 1, "limit": INV_TPL_MAX})
    if (to_number(run.get("total") or 0)) > INV_TPL_MAX:
        raise Exception(f"{locale(run.get('total'), True)} rows is more than a formatted sheet holds "
                        f"({locale(INV_TPL_MAX, True)}). Split it by a level (one file per store, MJ ...) or export raw CSV.")
    units = body.get("units") or ((run.get("definition") or {}).get("units") if run.get("definition") else None) or "kl"
    return inv_tpl_from_run(slug, run, units)


def mis_report_columns(slug):
    if slug == BIN_SLUG:
        j = mis_post("/sf-bin-report/result", {"page": 1, "limit": 1}).json()
        return {"columns": j.get("columns") or [], "name": "Bin Wise"}
    try:
        r = engine_request("POST", "/sf-mis-report/run",
                           {"slug": slug, "from_date": "2026-01-01", "to_date": "2026-01-01", "limit": 1},
                           timeout_ms=120_000)
        text = r.text()
    except EngineTimeout:
        raise Exception(_no_response("/sf-mis-report/run", 120_000)) from None
    if not r.ok:
        raise Exception(describe_bad_response(r.status, text, "ml-engine /sf-mis-report/run"))
    j = js_loads(text)
    return {"columns": j.get("columns") or [], "name": j.get("name") or slug}


def inv_report_columns(slug):
    run = mis_post_json("/sf-inv-report/run", {"slug": slug, "page": 1, "limit": 1})
    cols = run.get("columns") or []
    return {"columns": [inv_label(c) for c in cols] + list(cols), "name": run.get("name") or slug}


# ── MIS report DUMP ───────────────────────────────────────────────────────────
MIS_PACK_CSV_ROWS = 1_000_000
MIS_PACK_TEMPLATE_ROWS = 5000


def mis_level_combos(defn, levels, frm, to):
    j = mis_post("/sf-mis-report/values", {"definition": defn, "columns": levels,
                                           "from_date": frm, "to_date": to}).json()
    return [[row[i] if i < len(row) else UNDEF for i in range(len(levels))] for row in (j.get("combos") or [])]


def _broke_msg(e) -> str:
    return explain_error(e)


# ── Snapshot: build the report ONCE per dump, then every export of the dump reads it ─────────────
# (routes/mis_snapshot.py). A split dump used to re-aggregate the day-wise facts for each value -
# DUMP_SCHEDULE #89 ran 467 per-store exports, 5-38 h a run. Slices are taken from the snapshot as
# conditions on the finished result, which is what the single-pass split already did.
MIS_SNAP_TIMEOUT_MS = (int(os.getenv("MIS_SNAP_TIMEOUT_S", "7200")) + 600) * 1000
log = logging.getLogger("dumps")


def mis_snapshot(job, defn, frm, to, slug=None):
    """{table, columns, rows, reused, ...} for this dump's report, or None (the dump then runs live).

    THE SLUG GOES WITH THE DEFINITION on every snapshot / export of a dump: the engine adds a report's
    own extras (the TR_ / TS_ / TC_ trend columns, sf_mis_report.TREND_SETS) by slug only. Until
    24-Dec-2026 it was not sent, so those columns were on the page and in the view but in no dump.
    All calls of one dump must agree, or the exports would not find the snapshot built here."""
    from ..routes import mis_snapshot as S
    if not S.ENABLED:
        return None
    prev = job.get("current")
    job["current"] = f"building the report once ({frm} -> {to})"
    try:
        snap = mis_post_json("/sf-mis-report/snapshot", {"slug": slug, "definition": defn, "from_date": frm, "to_date": to},
                             timeout_ms=MIS_SNAP_TIMEOUT_MS)
    except Exception as e:  # noqa: BLE001
        job["errors"].append(_clip(f"snapshot not built ({_err_msg(e)}) - exported live instead"))
        return None
    finally:
        job["current"] = prev
    if not isinstance(snap, dict) or not snap.get("table"):
        return None
    log.info("[dumps] %s snapshot %s: %s rows, %s (%ss)", job.get("id") or "", snap.get("table"),
             snap.get("rows"), "reused" if snap.get("reused") else "built", snap.get("seconds"))
    return snap


def snap_slice(snap, filters):
    """The level filters as conditions on the snapshot's columns, or None when they cannot be.

    A level the report does not print cannot be sliced from its result (the engine would drop the
    condition and every file would get the whole report), and a blank value has no `in` spelling -
    both keep the old per-value live export.
    """
    if not snap:
        return None
    cols = set(snap.get("columns") or [])
    out = []
    for col, vals in (filters or {}).items():
        vs = [js_str(v) for v in (vals or []) if v is not UNDEF and v is not None and js_str(v) != ""]
        if col not in cols or not vs or len(vs) != len(vals or []):
            return None
        out.append({"col": col, "op": "in", "vals": vs})
    return out


def snap_scope(snap, colFilters, filters=None):
    """(definition, col_filters) that read `filters`' slice of the snapshot, or None (run live).

    snap["defn"] is the definition the snapshot was built from and snap["pre"] the conditions that
    narrow it to this schedule - non-empty when several schedules on one report (ST-MJ-MRP KIDS /
    LADIES / MENS / GM) share one all-divisions build and each keeps its own division.
    """
    sl = snap_slice(snap, filters)
    if sl is None:
        return None
    return snap["defn"], list(colFilters or []) + list(snap.get("pre") or []) + sl


def mis_dump_snapshot(job, base_defn, defn, filters, frm, to, slug=None):
    """The snapshot this dump reads, with the definition it was built from ("defn") and the
    conditions that narrow it to this schedule ("pre"); None = the dump runs live.

    A schedule's level picks (levelValues -> `filters`, e.g. DIV=KIDS) used to go INTO the
    definition, so the four ST-MJ-MRP schedules at 08:20 each re-aggregated the same report for one
    division. When every picked column is one of the report's own output columns and the saved
    report does not filter it already, the snapshot is built from the SAVED definition instead -
    one build, shared by every schedule on that report and dates - and each schedule cuts its
    values out of it, the way the single-pass split has always cut its files out of one export.
    """
    from ..routes import mis_snapshot as S
    if not S.ENABLED:
        return None
    if filters and defn is not base_defn:
        gb = {js_str(c) for c in (base_defn.get("group_by") or [])}
        saved = base_defn.get("filters") or {}
        if all(k in gb and k not in saved for k in filters):
            s = mis_snapshot(job, base_defn, frm, to, slug)
            pre = snap_slice(s, filters)
            if pre is not None:
                return {**s, "defn": base_defn, "pre": pre}
    s = mis_snapshot(job, defn, frm, to, slug)
    return {**s, "defn": defn, "pre": []} if s else None


def mis_write_file(job, *, defn, slug, frm, to, filters, colFilters, suffix, useTemplate, base, rowCap=0,
                   snap=None):
    """_misWriteFile: one output file (or, rowCap on CSV, as many _partN files as it takes)."""
    sc = snap_scope(snap, colFilters, filters)
    if sc is not None:
        # Template too: it pours /run's rows, and /run reads the snapshot the same way /export does.
        body = {"slug": slug, "definition": sc[0], "from_date": frm, "to_date": to, "col_filters": sc[1],
                "use_snapshot": True}
    else:
        body = {"slug": slug, "definition": {**defn, "filters": {**(defn.get("filters") or {}), **(filters or {})}},
                "from_date": frm, "to_date": to, "col_filters": colFilters or []}
    stem = f"{file_head(job, slug)}_{frm}_to_{to}{'__' + suffix if suffix else ''}"
    out_path = os.path.join(base, f"{stem}.{'xlsx' if useTemplate else 'csv'}")
    tmp = f"{out_path}.part"
    if not useTemplate and rowCap > 0:
        r = mis_post("/sf-mis-report/export", body)
        return mis_csv_split_write(job, r, base, stem, rowCap)
    if useTemplate:
        buf = mis_template_buffer(slug, body)
        with fs_open_write(tmp) as f:
            f.write(buf)
    else:
        r = mis_post("/sf-mis-report/export", body)
        out = fs_open_write(tmp)
        try:
            for ch in r.chunks():
                out.write(ch)
                beat(job)
            out.close()
        except Exception as e:  # noqa: BLE001
            out.close()
            fs_unlink_quiet(tmp)
            raise Exception(f"ml-engine /sf-mis-report/export broke off part-way through writing "
                            f"{os.path.basename(out_path)} ({explain_error(e)}). The connection to ml-engine "
                            "or Snowflake dropped mid-stream; the partial file was discarded.") from None
    if job.get("cancel"):
        fs_unlink_quiet(tmp)
        return False
    fs_rename(tmp, out_path)
    return True


def _lines(chunks, job, st):
    """Split a CSV byte stream on newlines OUTSIDE quotes (the Node loop's quote toggling).
    Yields complete lines including their '\\n'; the unterminated tail stays in st['rest']."""
    for chunk in chunks:
        if job.get("cancel"):
            st["cancelled"] = True
            return
        beat(job)
        pos, n = 0, len(chunk)
        start = 0
        while True:
            nl = chunk.find(b"\n", pos)
            if nl < 0:
                break
            if chunk.count(b'"', pos, nl) & 1:
                st["inQ"] = not st["inQ"]
            pos = nl + 1
            if st["inQ"]:
                continue
            piece = chunk[start:nl + 1]
            line = b"".join(st["rest"]) + piece if st["rest"] else piece
            st["rest"] = []
            start = nl + 1
            yield line
        if chunk.count(b'"', pos, n) & 1:
            st["inQ"] = not st["inQ"]
        if start < n:
            st["rest"].append(chunk[start:])
        st["after_chunk"] = True


def mis_csv_split_write(job, r, base, stem, cap) -> int:
    """_misCsvSplitWrite: the export CSV in files of at most `cap` data rows, header repeated."""
    staged = []
    st = {"out": None, "header": None, "rows": 0, "inQ": False, "rest": [], "cancelled": False}

    def open_():
        p = os.path.join(base, f"{stem}_part{len(staged) + 1}.csv.part")
        staged.append(p)
        st["out"] = fs_open_write(p)
        if st["header"]:
            st["out"].write(st["header"])

    def close():
        st["out"].close()
        st["out"] = None
        st["rows"] = 0

    try:
        it = _lines(r.chunks(), job, st)
        for line in it:
            if st["header"] is None:
                st["header"] = line
                continue
            st["rows"] += 1
            if st["out"] is None:
                open_()
            st["out"].write(line)
            if st["rows"] >= cap:
                close()
        rest = b"".join(st["rest"])
        if st["header"] is None:
            st["header"] = rest
        elif rest and not st["cancelled"]:
            if st["out"] is None:
                open_()
            st["out"].write(rest)
        if not staged:
            open_()
        if st["out"] is not None:
            close()
    except Exception as e:  # noqa: BLE001
        if st["out"] is not None:
            try:
                st["out"].close()
            except Exception:  # noqa: BLE001
                pass
        for p in staged:
            fs_unlink_quiet(p)
        raise Exception(f"ml-engine /sf-mis-report/export broke off part-way through writing {stem} "
                        f"({explain_error(e)}). The partial files were discarded.") from None
    if job.get("cancel"):
        for p in staged:
            fs_unlink_quiet(p)
        return 0
    if len(staged) == 1:
        fs_rename(staged[0], os.path.join(base, f"{stem}.csv"))
    else:
        for i, p in enumerate(staged):
            fs_rename(p, os.path.join(base, f"{stem}_part{i + 1}.csv"))
    return len(staged)


def csv_fields(s: str) -> list:
    """The Node `fields` parser: minimal-quoting CSV; only a final '\\r' at the very end is dropped."""
    if '"' not in s:
        f = s.split(",")
        if f[-1].endswith("\r"):
            f[-1] = f[-1][:-1]
        return f
    f, cur, q, i, n = [], [], False, 0, len(s)
    while i < n:
        c = s[i]
        if q:
            if c == '"':
                if i + 1 < n and s[i + 1] == '"':
                    cur.append('"')
                    i += 1
                else:
                    q = False
            else:
                cur.append(c)
        elif c == '"':
            q = True
        elif c == ",":
            f.append("".join(cur))
            cur = []
        else:
            cur.append(c)
        i += 1
    last = "".join(cur)
    f.append(last[:-1] if last.endswith("\r") else last)
    return f


def mis_slice_export(job, *, defn, slug, frm, to, colFilters, levels, base, expect=None, keepTotal=False,
                     snap=False) -> int:
    """_misSliceExport: ONE export sorted by the levels, cut into one CSV per combination."""
    body = {"slug": slug, "definition": defn, "from_date": frm, "to_date": to, "col_filters": colFilters or [],
            "order_first": levels}
    if snap:
        body["use_snapshot"] = True
    r = post_stream("/sf-mis-report/export", body, MIS_POST_TIMEOUT_MS)
    if not r.ok:
        raise Exception(ml_bad(r, "ml-engine /sf-mis-report/export"))
    head = file_head(job, slug)
    files = {}                   # key -> {stem, suffix, parts, rows}
    st = {"out": None, "cur": None, "header": None, "idx": None, "inQ": False, "rest": [], "cancelled": False}

    def close():
        if st["out"] is not None:
            st["out"].close()
            st["out"] = None

    def on_line(line: bytes):
        if st["header"] is None:
            st["header"] = line
            cols = csv_fields(re.sub("^﻿", "", line.decode("utf-8", errors="replace")))
            st["idx"] = [cols.index(l) if l in cols else -1 for l in levels]
            miss = [l for i, l in enumerate(levels) if st["idx"][i] < 0]
            if miss:
                raise Exception(f"export has no column {', '.join(miss)}")
            return
        f = csv_fields(line.decode("utf-8", errors="replace"))
        vals = [f[i] if i < len(f) else UNDEF for i in st["idx"]]
        key = "\u0001".join("" if v is UNDEF else v for v in vals)
        if key != st["cur"]:
            close()
            st["cur"] = key
            ent = files.get(key)
            fresh = ent is None
            if fresh:
                suffix = _combo_suffix(levels, vals)
                stem = os.path.join(base, f"{head}_{frm}_to_{to}__{suffix}")
                ent = {"stem": stem, "suffix": suffix, "parts": [f"{stem}_part1.csv.part"], "rows": 0}
                files[key] = ent
                if not keepTotal:
                    job["total"] = len(files)
                job["current"] = _combo_label(levels, vals)
            st["out"] = fs_open_write(ent["parts"][-1], "wb" if fresh else "ab")
            if fresh:
                st["out"].write(st["header"])
        ent = files[st["cur"]]
        if ent["rows"] >= MIS_PACK_CSV_ROWS:
            close()
            ent["parts"].append(f"{ent['stem']}_part{len(ent['parts']) + 1}.csv.part")
            ent["rows"] = 0
            st["out"] = fs_open_write(ent["parts"][-1])
            st["out"].write(st["header"])
        ent["rows"] += 1
        st["out"].write(line)

    def discard():
        for ent in files.values():
            for p in ent["parts"]:
                fs_unlink_quiet(p)

    try:
        for line in _lines(r.chunks(), job, st):
            on_line(line)
        if not job.get("cancel") and st["rest"]:
            last = b"".join(st["rest"])
            st["rest"] = []
            if trim(last.decode("utf-8", errors="replace")):
                on_line(last)
        close()
        if st["header"] is None:
            raise Exception("export returned nothing, not even a header row")
    except Exception as e:  # noqa: BLE001
        close()
        r.close()
        discard()
        raise Exception(f"single-pass split of {slug} failed ({explain_error(e)})") from None
    if job.get("cancel"):
        r.close()
        discard()
        return 0
    written = 0
    for ent in files.values():
        parts = ent["parts"]
        if len(parts) == 1:
            fs_rename(parts[0], f"{ent['stem']}.csv")
        else:
            for i, p in enumerate(parts):
                fs_rename(p, f"{ent['stem']}_part{i + 1}.csv")
        written += len(parts)
        if len(parts) > 1:
            job["errors"].append(f"{os.path.basename(ent['stem'])}: more rows than one Excel sheet holds - "
                                 f"written as {len(parts)} _part files")
    if isinstance(expect, list) and expect:
        want = []
        for combo in expect:
            s = _combo_suffix(levels, combo)
            if s not in want:
                want.append(s)
        got = {e["suffix"] for e in files.values()}
        got_order = []
        for e in files.values():
            if e["suffix"] not in got_order:
                got_order.append(e["suffix"])
        stray = [s for s in got_order if s not in want]
        if stray:
            job["errors"].append(f"{slug}: {len(stray)} file name(s) from the export do not match the planned "
                                 f"values (e.g. {stray[0]}) - no header-only files written for empty values")
        else:
            for s in want:
                if s in got:
                    continue
                p = os.path.join(base, f"{head}_{frm}_to_{to}__{s}.csv")
                with fs_open_write(f"{p}.part") as fh:
                    fh.write(st["header"])
                fs_rename(f"{p}.part", p)
                written += 1
    return written


class _Wire:
    """Reads /export-unload's stream: lines and counted blocks out of arbitrary chunks."""

    def __init__(self, r, job):
        self.it, self.buf, self.job = r.chunks(), b"", job

    def _more(self):
        for chunk in self.it:
            beat(self.job)
            if chunk:
                return chunk
        raise Exception("the response ended part-way through a file")

    def line(self) -> bytes:
        got = b""
        while True:
            nl = self.buf.find(b"\n")
            if nl >= 0:
                got += self.buf[:nl]
                self.buf = self.buf[nl + 1:]
                return got
            got += self.buf
            self.buf = self._more()

    def json(self):
        return js_loads(self.line().decode("utf-8"))

    def blocks(self):
        """The current file's bytes, up to its closing 0."""
        while want := int(self.line()):
            while want:
                if not self.buf:
                    self.buf = self._more()
                take = self.buf[:want]
                self.buf = self.buf[len(take):]
                want -= len(take)
                yield take


def mis_fast_export(job, *, defn, slug, frm, to, colFilters, levels, base, suffix="", cap=0) -> int:
    """The dump's CSV files written by Snowflake (schedule option fastCsv): one per level combination, or
    one file without levels (`suffix` names a packed one, `cap` cuts it). Names, header and the _partN cut at MIS_PACK_CSV_ROWS are mis_slice_export's.

    Line counts decide where a part ends, so every file's lines are checked against Snowflake's row count:
    a line break inside a text value would show up there. Any problem removes this run's files and raises;
    the caller then writes them the normal way."""
    r = post_stream("/sf-mis-report/export-unload",
                    {"slug": slug, "definition": defn, "from_date": frm, "to_date": to,
                     "col_filters": colFilters or [], "use_snapshot": True, "split_by": levels},
                    MIS_POST_TIMEOUT_MS)
    if not r.ok:
        raise Exception(ml_bad(r, "ml-engine /sf-mis-report/export-unload"))
    head = file_head(job, slug)
    files, st = [], {"out": None}            # files: (final stem, [part paths])

    def close():
        if st["out"] is not None:
            st["out"].close()
            st["out"] = None

    try:
        w = _Wire(r, job)
        header = (",".join(f'"{c.replace(chr(34), chr(34) * 2)}"' if re.search(r'[",\r\n]', c) else c
                           for c in w.json()["header"]) + "\r\n").encode("utf-8")
        seen = set()
        while not job.get("cancel"):
            meta = w.json()
            if meta.get("end"):
                break
            vals, rows = meta["values"], int(meta["rows"])
            suffix = _combo_suffix(levels, vals) if levels else suffix
            stem = os.path.join(base, f"{head}_{frm}_to_{to}{'__' + suffix if suffix else ''}")
            if stem.upper() in seen:
                raise Exception(f"two values give the same file name ({suffix})")
            seen.add(stem.upper())
            parts = []
            files.append((stem, parts))
            if levels:
                job["total"] = len(files)
                job["current"] = _combo_label(levels, vals)

            def open_part():
                close()
                parts.append(f"{stem}_part{len(parts) + 1}.csv.part")
                st["out"] = fs_open_write(parts[-1])
                st["out"].write(header)

            open_part()
            most = MIS_PACK_CSV_ROWS if levels else cap       # a whole report in one file was never cut
            cut = 0 < most < rows
            lines = in_part = 0
            for data in w.blocks():
                if job.get("cancel"):
                    break
                n = data.count(b"\n")
                lines += n
                # Cut the moment a part is full; the next one opens only when more data comes, so the
                # first bytes of the next row never land in the full part.
                while cut and in_part + n >= most:
                    pos = -1
                    for _ in range(most - in_part):
                        pos = data.find(b"\n", pos + 1)
                    if st["out"] is None:
                        open_part()
                    st["out"].write(data[:pos + 1])
                    close()
                    n -= most - in_part
                    data, in_part = data[pos + 1:], 0
                if data:
                    if st["out"] is None:
                        open_part()
                    in_part += n
                    st["out"].write(data)
            close()
            if not job.get("cancel") and (lines != rows if cut else lines < rows):
                raise Exception(f"{suffix or head}: {locale(lines)} lines for {locale(rows)} rows")
        if job.get("cancel"):
            raise Exception("stopped")
    except Exception as e:  # noqa: BLE001
        close()
        r.close()
        for _s, parts in files:
            for p in parts:
                fs_unlink_quiet(p)
        if job.get("cancel"):
            return 0
        raise Exception(f"fast CSV of {slug} failed ({explain_error(e)})") from None
    written = 0
    for stem, parts in files:
        for i, p in enumerate(parts):
            fs_rename(p, f"{stem}_part{i + 1}.csv" if len(parts) > 1 else f"{stem}.csv")
        written += len(parts)
        if len(parts) > 1 and levels:
            job["errors"].append(f"{os.path.basename(stem)}: more rows than one Excel sheet holds - "
                                 f"written as {len(parts)} _part files")
    return written


def mis_pack_plan(defn, level, frm, to, colFilters, cap, snap=None, slug=None):
    body = {"definition": defn, "columns": [level], "from_date": frm, "to_date": to,
            "col_filters": colFilters or [], "with_counts": True}
    if snap:
        # Counted off the snapshot (the live count runs the whole report once more). Only the
        # schedule's own narrowing goes along: the live count reads dimension conditions only.
        body.update({"slug": slug, "definition": snap["defn"], "col_filters": list(snap.get("pre") or []),
                     "use_snapshot": True})
    j = mis_post("/sf-mis-report/values", body).json()
    combos, counts = j.get("combos") or [], j.get("counts") or []
    packs, cur = [], None
    for i, row in enumerate(combos):
        n = to_number(counts[i]) if i < len(counts) else float("nan")
        n = n if isinstance(n, (int, float)) and n == n and n else 0
        if cur and cur["rows"] + n > cap:
            packs.append(cur)
            cur = None
        if not cur:
            cur = {"values": [], "rows": 0}
        cur["values"].append(row[0] if row else UNDEF)
        cur["rows"] += n
    if cur:
        packs.append(cur)
    return packs


def _run_mis_dump(job_id, *, slug, dateRule, format, base, levels, fixed, filters, colFilters,
                  packRows=False, singlePass=True, splitBatch=None, fastCsv=False):
    job = _job(job_id)
    sb = splitBatch if splitBatch is not None and splitBatch is not UNDEF else os.getenv("MIS_SPLIT_BATCH", 25)
    bn = to_number(sb)
    bn = math.floor(bn) if isinstance(bn, (int, float)) and math.isfinite(bn) else 0
    batch = max(1, bn or 1)
    rng = fixed or mis_resolve_range(dateRule)
    frm, to = rng["from"], rng["to"]
    job["status"] = "running"
    job["current"] = f"{slug} {frm} -> {to}"
    out_dir = os.path.join(base, date_stamp())
    ensure_out_dir(out_dir)
    use_template = format == "template"
    if use_template and not os.path.exists(mis_tpl_path(slug)):
        job["errors"].append(f"{slug}: no format template uploaded - wrote CSV instead")
        use_template = False
    rep = dump_report_def("/sf-mis-report/defs", slug)
    if not rep:
        raise Exception(f"No MIS report '{slug}' - it was deleted or renamed")
    base_defn = rep.get("definition") or {}
    defn = ({**base_defn, "filters": {**(base_defn.get("filters") or {}), **filters}}
            if filters else base_defn)
    lv = [x for x in (levels or []) if truthy(x)]
    # Build the report ONCE - CSV, template and packed alike - and read every file of the dump out
    # of it. None = the old live path throughout.
    snap = mis_dump_snapshot(job, base_defn, defn, filters, frm, to, slug)
    wf = dict(defn=defn, slug=slug, frm=frm, to=to, colFilters=colFilters, useTemplate=use_template, base=out_dir,
              snap=snap)
    if fastCsv and not use_template and not (lv and packRows):
        # Snowflake writes the files; anything wrong and the normal way below writes them instead.
        sc = snap_scope(snap, colFilters, {})
        try:
            if sc is None:
                raise Exception("fast CSV needs the stored report")
            job["total"] = 1
            job["files"] = mis_fast_export(job, defn=sc[0], slug=slug, frm=frm, to=to, colFilters=sc[1],
                                           levels=lv, base=out_dir)
            if not job["files"] and not job.get("cancel"):
                job["errors"].append(f"{' + '.join(lv) or slug}: no rows in this range - nothing written")
            _finish(job)
            return
        except Exception as e:  # noqa: BLE001
            job["errors"].append(_clip(f"{_err_msg(e)} - written the normal way"))
            job["files"] = 0
    if not lv:
        job["total"] = 1
        if mis_write_file(job, filters={}, suffix="", **wf):
            job["files"] = 1
    elif packRows:
        cap = MIS_PACK_TEMPLATE_ROWS if use_template else MIS_PACK_CSV_ROWS
        level = lv[0]
        packs = mis_pack_plan(defn, level, frm, to, colFilters, cap, snap=snap, slug=slug)
        if not packs:
            job["errors"].append(f"{level}: no values in this range - nothing written")
        job["total"] = len(packs)
        for pk in packs:
            if job.get("cancel"):
                break
            label = _clip(f"{level}=" + ", ".join(js_str(x) for x in pk["values"]), 200)
            job["current"] = label
            oversize = pk["rows"] > cap
            if oversize:
                job["errors"].append(
                    f"{level}={js_str(pk['values'][0])}: ~{locale(pk['rows'])} rows - more than one template "
                    f"file holds ({locale(cap)}), so the file is cut at that" if use_template else
                    f"{level}={js_str(pk['values'][0])}: ~{locale(pk['rows'])} rows - more than one Excel "
                    "sheet holds on its own, so it was written as _part files")
            sc = snap_scope(snap, colFilters, {level: pk["values"]}) if fastCsv and not use_template else None
            if sc is not None:
                try:
                    job["files"] += mis_fast_export(job, defn=sc[0], slug=slug, frm=frm, to=to, colFilters=sc[1],
                                                    levels=[], base=out_dir, cap=cap if oversize else 0,
                                                    suffix=mis_pack_suffix(level, pk["values"]))
                    continue
                except Exception as e:  # noqa: BLE001
                    job["errors"].append(_clip(f"{label}: {_err_msg(e)} - written the normal way"))
            try:
                n = mis_write_file(job, filters={level: pk["values"]}, suffix=mis_pack_suffix(level, pk["values"]),
                                   rowCap=cap if oversize and not use_template else 0, **wf)
                job["files"] += 1 if n is True else (n or 0)
            except Exception as e:  # noqa: BLE001
                job["errors"].append(_clip(f"{label}: {_err_msg(e)}"))
    else:
        sliced = False
        if not singlePass:
            job["errors"].append(f"{' + '.join(lv)}: single-pass export off for this schedule - exported in "
                                 f"batches of {batch} value(s)")
        if not use_template and singlePass:
            sc = snap_scope(snap, colFilters, {})
            sdefn, scf = sc if sc is not None else (defn, colFilters)
            try:
                n = mis_slice_export(job, defn=sdefn, slug=slug, frm=frm, to=to, colFilters=scf,
                                     levels=lv, base=out_dir, snap=sc is not None)
                job["files"] += n
                sliced = True
                if not n and not job.get("cancel"):
                    job["errors"].append(f"{' + '.join(lv)}: no rows in this range - nothing written")
            except Exception as e:  # noqa: BLE001
                job["errors"].append(_clip(f"{_err_msg(e)} - fell back to one export per value"))
                job["files"] = 0
        plan = [] if sliced or job.get("cancel") else mis_level_combos(defn, lv, frm, to)
        if not sliced and not job.get("cancel") and not plan:
            job["errors"].append(f"{' + '.join(lv)}: no values in this range - nothing written")
        if not sliced:
            job["total"] = len(plan)
        handled = set()
        if not sliced and not use_template and not job.get("cancel") and batch > 1 and len(plan) > 1:
            groups = {}
            for i, combo in enumerate(plan):
                k = js_str(combo[0])
                if k not in groups:
                    groups[k] = {"value": combo[0], "idx": []}
                groups[k]["idx"].append(i)
            gs = list(groups.values())
            b = 0
            while b < len(gs) and not job.get("cancel"):
                part = gs[b:b + batch]
                vals = [g["value"] for g in part]
                idx = [i for g in part for i in g["idx"]]
                label = f"{lv[0]} {b + 1}-{b + len(part)} of {len(gs)}"
                job["current"] = label
                sc = snap_scope(snap, colFilters, {lv[0]: vals})
                if sc is not None:
                    # From the snapshot: the batch is a condition on the stored result, no re-aggregation.
                    bdefn, bcf = sc
                else:
                    bdefn, bcf = {**defn, "filters": {**(defn.get("filters") or {}), lv[0]: vals}}, colFilters
                try:
                    n = mis_slice_export(job, defn=bdefn, slug=slug, frm=frm, to=to, colFilters=bcf,
                                         levels=lv, base=out_dir, expect=[plan[i] for i in idx], keepTotal=True,
                                         snap=sc is not None)
                    if job.get("cancel"):
                        break
                    job["files"] += n
                    handled.update(idx)
                except Exception as e:  # noqa: BLE001
                    job["errors"].append(_clip(f"{label}: {_err_msg(e)} - this batch falls back to one export per value"))
                b += batch
        for ci, combo in enumerate(plan):
            if ci in handled:
                continue
            if job.get("cancel"):
                break
            label = _combo_label(lv, combo)
            job["current"] = label
            combo_filters = {l: [combo[i]] for i, l in enumerate(lv)}
            try:
                n = mis_write_file(job, filters=combo_filters, suffix=_combo_suffix(lv, combo),
                                   rowCap=0 if use_template else MIS_PACK_CSV_ROWS, **wf)
                job["files"] += 1 if n is True else (n or 0)
                if not isinstance(n, bool) and isinstance(n, int) and n > 1:
                    job["errors"].append(f"{label}: more rows than one Excel sheet holds - written as {n} _part files")
            except Exception as e:  # noqa: BLE001
                job["errors"].append(_clip(f"{label}: {_err_msg(e)}"))
    _finish(job)


def wait_for_day(minutes):
    """before= of a dump: hold it until yesterday's sale and stock are complete (the Report Snapshots gate),
    for at most `minutes`, then fail without writing a file. None = no wait, the dump starts at once."""
    if not minutes:
        return None
    from ..report_snapshot import schedule as SCH

    def before(job):
        SCH.wait_for_data(minutes, cancelled=lambda: bool(job.get("cancel")), kept="written",
                          note=lambda msg: job.update(current=msg[:300]))
        job["current"] = ""
    return before


def start_mis(opts=None):
    o = opts or {}
    slug = _opt(o, "slug", UNDEF)
    if not slug_ok(slug):
        raise ValueError("bad report URL")
    date_rule = _opt(o, "dateRule", "yesterday")
    if js_str(date_rule) not in MIS_DATE_RULES:
        raise ValueError(f"dateRule must be one of {', '.join(MIS_DATE_RULES)}")
    base = trim(_s(_opt(o, "base", UNDEF)))
    if not base:
        raise ValueError("base folder is required")
    frm, to = _opt(o, "from", None), _opt(o, "to", None)
    fixed = {"from": js_str(frm), "to": js_str(to)} if truthy(frm) and truthy(to) else None
    if fixed and not (YMD.fullmatch(fixed["from"]) and YMD.fullmatch(fixed["to"])):
        raise ValueError("from / to must be YYYY-MM-DD")
    levels = str_list(_opt(o, "levels", []))
    filters = _norm_obj(_opt(o, "filters", None))
    cfs = _opt(o, "colFilters", None)
    col_filters = cfs if isinstance(cfs, list) else []
    pack = truthy(_opt(o, "packRows", False)) and len(levels) > 0
    fmt = _opt(o, "format", "raw")
    single = _opt(o, "singlePass", True) is not False
    split_batch = _opt(o, "splitBatch", None)
    sig = (f"mis|{js_str(slug)}|{fixed['from'] + '..' + fixed['to'] if fixed else js_str(date_rule)}"
           f"|{js_str(fmt)}|{','.join(levels)}|{base}|{js_dumps(filters)}|{js_dumps(col_filters)}"
           f"|{'pack' if pack else 'each'}")
    # Fixed dates and last month do not need yesterday.
    wait = 0 if fixed or js_str(date_rule) == "last_month" else _clamp_int(_opt(o, "waitMinutes", 0), 0, 0, 600)
    return start_job(sig, lambda jid: _run_mis_dump(
        jid, slug=js_str(slug), dateRule=date_rule, format=fmt, base=base, levels=levels, fixed=fixed,
        filters=filters, colFilters=col_filters, packRows=pack, singlePass=single, splitBatch=split_batch,
        fastCsv=truthy(_opt(o, "fastCsv", False)) and js_str(fmt) != "template"),
        before=wait_for_day(wait))


# ── MIS / INVENTORY MULTI-REPORT WORKBOOK ─────────────────────────────────────
MIS_BOOK_MAX = 40
_mis_book_files: dict = {}     # jobId -> {path, filename} for a page download
BOOK_TTL_S = 60 * 60


def mis_sheet_name(s) -> str:
    t = "" if s is None or s is UNDEF else js_str(s)
    t = re.sub(r"[:\\/?*\[\]]+", "-", t)
    return slice_(trim(re.sub(T_WS, " ", t)), 0, 31)


def mis_book_plan(opts=None):
    o = opts or {}
    sheets, slugs, fmt = o.get("sheets", UNDEF), o.get("slugs", UNDEF), o.get("format", UNDEF)
    fmt_of = lambda f: "template" if f == "template" else "raw"  # noqa: E731
    if isinstance(sheets, list) and sheets:
        src = [s if isinstance(s, dict) else {"slug": s} for s in sheets]
    else:
        lst = slugs if isinstance(slugs, list) else _s(slugs).split(",")
        src = [{"slug": s, "format": fmt} for s in lst]
    plan = []
    for s in src:
        slug = trim(_s(s.get("slug", UNDEF))).lower()
        if not slug:
            continue
        plan.append({"slug": slug, "sheet": mis_sheet_name(s.get("sheet", UNDEF)), "format": fmt_of(s.get("format", UNDEF))})
    if not plan:
        raise ValueError("Pick at least one report")
    if len(plan) > MIS_BOOK_MAX:
        raise ValueError(f"At most {MIS_BOOK_MAX} reports in one workbook")
    for s in plan:
        if not MIS_SLUG_RE.fullmatch(s["slug"]):
            raise ValueError(f"bad report URL: {s['slug']}")
    seen = set()
    for s in plan:
        if not s["sheet"]:
            continue
        k = s["sheet"].upper()
        if k in seen:
            raise ValueError(f'Two sheets are both called "{s["sheet"]}" - sheet names must differ')
        seen.add(k)
    return plan


def _book_kinds():
    return {
        "mis": {
            "label": "MIS", "defs": "/sf-mis-report/defs", "exp": "/sf-mis-report/export",
            "body": lambda slug, per: {"slug": slug, "from_date": per["from"], "to_date": per["to"], "col_filters": []},
            "tplPath": mis_tpl_path, "tplRows": mis_tpl_rows,
            "dimLabels": lambda d: list((d.get("definition") or {}).get("group_by") or []),
            "aliases": lambda d: [],
            "tokens": lambda per, name: {"FROM": per["from"], "TO": per["to"], "DATE": per["from"], "REPORT": name},
            "period": lambda per: f"{per['from']} -> {per['to']}",
            "stem": lambda per: f"{per['from']}_to_{per['to']}",
        },
        "inv": {
            "label": "Inventory", "defs": "/sf-inv-report/defs", "exp": "/sf-inv-report/export",
            "body": lambda slug, per: {"slug": slug, **({"as_of": per["asOf"]} if per.get("asOf") else {}),
                                       **({"units": per["units"]} if per.get("units") else {})},
            "tplPath": inv_tpl_path, "tplRows": inv_tpl_rows,
            "dimLabels": lambda d: [inv_book_label(c) for c in ((d.get("definition") or {}).get("group_by") or [])],
            "aliases": lambda d: [(c, inv_book_label(c)) for c in
                                  list((d.get("definition") or {}).get("group_by") or [])
                                  + list((d.get("definition") or {}).get("measures") or [])
                                  if c != inv_book_label(c)],
            "tokens": lambda per, name: {"DATE": per.get("asOf") or "", "AS_OF": per.get("asOf") or "", "REPORT": name},
            "period": lambda per: f"as of {per.get('asOf') or 'latest'}",
            "stem": lambda per: f"{per.get('asOf') or 'latest'}",
        },
    }


BOOK_KINDS = _book_kinds()


def book_defs(K, slugs):
    j = ml_call(K["defs"], query=f"?slugs={enc(','.join(slugs))}", timeout_ms=120_000) or {}
    return j.get("reports") or []


def _csv_records(chunks):
    """csv-parser (headers: false): RFC 4180 records as lists of strings, blank lines skipped."""
    import codecs
    import csv
    dec = codecs.getincrementaldecoder("utf-8")(errors="replace")

    def text():
        for ch in chunks:
            yield dec.decode(ch)
        yield dec.decode(b"", final=True)

    buf = []

    def lines():
        pending = ""
        for t in text():
            pending += t
            parts = pending.split("\n")
            pending = parts.pop()
            for p in parts:
                yield p + "\n"
        if pending:
            yield pending

    for rec in csv.reader(lines()):
        if not rec or rec == [""]:
            continue
        yield rec
    del buf


def book_source(job, K, slug, per):
    r = post_stream(K["exp"], K["body"](slug, per), MIS_POST_TIMEOUT_MS)
    if not r.ok:
        raise Exception(ml_bad(r, f"ml-engine {K['exp']}"))
    cd = js_str(r.headers.get("content-disposition") or "")
    m = re.search(r"_(\d{4}-\d{2}-\d{2})(?:_K_LAKH)?\.csv", cd)
    as_of = m.group(1) if m else None
    it = _csv_records(r.chunks())
    try:
        head = next(it)
    except StopIteration:
        head = None
    columns = [] if head is None else [re.sub("^﻿", "", c) if i == 0 else c for i, c in enumerate(head)]

    def rows():
        n = 0
        try:
            while True:
                if job.get("cancel"):
                    r.close()
                    return
                try:
                    x = next(it)
                except StopIteration:
                    return
                yield x
                n += 1
                if n % 10000 == 0:
                    job["staged"] = (job.get("staged") or 0) + 1
        except Exception as e:  # noqa: BLE001
            msg = f"{slug}: export broke off after {n} row(s) - {explain_error(e)}"
            job["errors"].append(_clip(msg))
            yield [f"!! INCOMPLETE - {msg}"]
    return {"columns": columns, "rows": rows(), "asOf": as_of}


def mis_book_write(job, *, K, plan, per, out_path):
    defs = book_defs(K, list(dict.fromkeys(p["slug"] for p in plan)))
    by_slug = {d.get("slug"): d for d in defs}
    wb = T.new_writer()
    used = T.NameSet()
    sheets = rows = 0
    job["total"] = len(plan)
    for p in plan:
        if job.get("cancel"):
            break
        slug, sheet, fmt = p["slug"], p["sheet"], p["format"]
        d = by_slug.get(slug)
        name = sheet or mis_sheet_name((d or {}).get("name") or slug)
        job["current"] = f"{name} {K['period'](per)}"
        try:
            if not d:
                raise Exception(f"no saved {K['label']} report with this URL (deleted or renamed?)")
            src = book_source(job, K, slug, per)
            if src["asOf"] and not per.get("asOf") and K is BOOK_KINDS["inv"]:
                per["asOf"] = src["asOf"]
            dims = {js_str(c).upper() for c in K["dimLabels"](d)}
            text_cols = {i for i, c in enumerate(src["columns"]) if js_str(c).upper() in dims}
            use_template = fmt == "template"
            if use_template and not os.path.exists(K["tplPath"](slug)):
                job["errors"].append(f"{name}: no format template uploaded - wrote a raw sheet instead")
                use_template = False
            al = []
            if use_template:
                for key, label in K["aliases"](d):
                    i = next((j for j, c in enumerate(src["columns"]) if js_str(c).upper() == js_str(label).upper()), -1)
                    if i >= 0:
                        al.append((key, i))
            tab_rows = ((rec + [rec[i] if i < len(rec) else None for (_k, i) in al] for rec in src["rows"])
                        if al else src["rows"])
            tab = {"name": name, "columns": src["columns"] + [k for (k, _i) in al], "rows": tab_rows,
                   "textCols": text_cols, "tokens": K["tokens"](per, name)}
            if use_template:
                tr = K["tplRows"](slug)
                r = T.stream_tabs_into_template([tab], template_path=K["tplPath"](slug), name_row=tr["nameRow"],
                                                data_row=tr["dataRow"], writer=wb, used_names=used)
            else:
                r = T.stream_raw_tabs([tab], None, writer=wb, used=used)
            sheets += r["sheets"]
            rows += r["rows"]
        except Exception as e:  # noqa: BLE001
            msg = explain_error(e)
            job["errors"].append(_clip(f"{name}: {msg}"))
            r = T.stream_raw_tabs([{"name": name, "columns": ["ERROR"], "rows": [[f"Could not build this report: {msg}"]]}],
                                  None, writer=wb, used=used)
            sheets += r["sheets"]
        job["done"] = (job.get("done") or 0) + 1
    wb.save(out_path)
    return {"sheets": sheets, "rows": rows}


def _run_mis_book(job_id, *, kind, plan, per, base, bookName, download):
    import tempfile
    job = _job(job_id)
    K = BOOK_KINDS[kind]
    job["status"] = "running"
    if download:
        out_dir = tempfile.gettempdir()
    else:
        out_dir = os.path.join(base, date_stamp())
        ensure_out_dir(out_dir)
    tmp = os.path.join(out_dir, f"{file_head(job, bookName)}_{job_id}.xlsx.part")
    try:
        r = mis_book_write(job, K=K, plan=plan, per=per, out_path=tmp)
        job["sheets"] = r["sheets"]
        job["rows"] = r["rows"]
    except Exception:
        fs_unlink_quiet(tmp)
        raise
    if job.get("cancel"):
        fs_unlink_quiet(tmp)
        job["status"] = "failed"
        job["error"] = "Stopped by user - workbook discarded"
        return
    filename = f"{file_head(job, bookName)}_{K['stem'](per)}.xlsx"
    out_path = os.path.join(out_dir, f"misbook_{os.getpid()}_{job_id}.xlsx") if download else os.path.join(out_dir, filename)
    fs_rename(tmp, out_path)
    if download:
        _mis_book_files[job_id] = {"path": out_path, "filename": filename}

        def drop():
            f = _mis_book_files.pop(job_id, None)
            if f:
                fs_unlink_quiet(f["path"])
        t = threading.Timer(BOOK_TTL_S, drop)
        t.daemon = True
        t.start()
    job["files"] = 1
    job["status"] = "done"
    job["current"] = ""


def take_book_file(job_id):
    """For GET /sf-mis-book-file/:jobId: the finished download (one-shot), or None."""
    f = _mis_book_files.get(job_id)
    if not f or not os.path.exists(f["path"]):
        return None
    _mis_book_files.pop(job_id, None)
    return f


def start_mis_book(opts=None):
    o = dict(opts or {})
    kind = _opt(o, "kind", "mis")
    if kind not in BOOK_KINDS:
        raise ValueError(f"unknown workbook kind: {js_str(kind)}")
    plan = mis_book_plan({"sheets": o.get("sheets", UNDEF), "slugs": o.get("slugs", UNDEF),
                          "format": _opt(o, "format", "raw")})
    download = truthy(_opt(o, "download", False))
    base = trim(_s(_opt(o, "base", UNDEF)))
    if not download and not base:
        raise ValueError("base folder is required")
    date_rule = _opt(o, "dateRule", UNDEF)
    if kind == "inv":
        rule = js_str(date_rule) if truthy(date_rule) else "latest"
        if rule not in INV_DATE_RULES:
            raise ValueError(f"dateRule must be one of {', '.join(INV_DATE_RULES)}")
        as_of = _opt(o, "asOf", None)
        if truthy(as_of) and not YMD.fullmatch(js_str(as_of)):
            raise ValueError("as-of must be YYYY-MM-DD")
        units = _opt(o, "units", "")
        u = units if units in ("kl", "raw") else ""
        per = {"asOf": js_str(as_of) if truthy(as_of) else inv_resolve_as_of(rule), "units": u}
    else:
        rule = js_str(date_rule) if truthy(date_rule) else "yesterday"
        if rule not in MIS_DATE_RULES:
            raise ValueError(f"dateRule must be one of {', '.join(MIS_DATE_RULES)}")
        frm, to = _opt(o, "from", None), _opt(o, "to", None)
        fixed = {"from": js_str(frm), "to": js_str(to)} if truthy(frm) and truthy(to) else None
        if fixed and not (YMD.fullmatch(fixed["from"]) and YMD.fullmatch(fixed["to"])):
            raise ValueError("from / to must be YYYY-MM-DD")
        per = fixed or mis_resolve_range(rule)
    name = mis_safe(trim(_s(_opt(o, "bookName", UNDEF))) or ("INV_REPORTS" if kind == "inv" else "MIS_REPORTS"))
    import random
    sig = (f"book-dl|{int(time.time() * 1000)}|{random.random()}" if download
           else f"book|{kind}|{js_dumps(plan)}|{js_dumps(per)}|{name}|{base}")
    return start_job(sig, lambda jid: _run_mis_book(jid, kind=kind, plan=plan, per=per, base=base,
                                                    bookName=name, download=download),
                     total=len(plan), done_after_total=0)


def start_inv_book(opts=None):
    return start_mis_book({**(opts or {}), "kind": "inv"})


# ── INVENTORY REPORT DUMP ─────────────────────────────────────────────────────
def inv_write_file(job, *, slug, asOf, filters, suffix, base, units, useTemplate, scope):
    out_path = os.path.join(base, f"{file_head(job, js_str(slug).upper())}_{js_str(asOf)}"
                                  f"{'__' + suffix if suffix else ''}.{'xlsx' if useTemplate else 'csv'}")
    tmp = f"{out_path}.part"
    cf = dict((scope or {}).get("colFilters") or {})
    level_conds = []
    for k, v in (filters or {}).items():
        if k in INV_FILTER_COLS:
            cf[k] = v
            continue
        vals = [x for x in (v or []) if x != "(blank)"]
        if vals:
            level_conds.append({"col": k, "op": "in", "vals": vals})
        elif v:
            level_conds.append({"col": k, "op": "blank"})
    dim_conds = list((scope or {}).get("dimConds") or []) + level_conds
    body = {"slug": slug, "as_of": asOf, "col_filters": cf}
    if units:
        body["units"] = units
    if dim_conds:
        body["dim_conds"] = dim_conds
    if scope and scope.get("measConds"):
        body["meas_conds"] = scope["measConds"]
    if scope and scope.get("search"):
        body["search"] = scope["search"]
    if useTemplate:
        buf = inv_template_buffer(slug, body)
        with fs_open_write(tmp) as f:
            f.write(buf)
        if job.get("cancel"):
            fs_unlink_quiet(tmp)
            return False
        fs_rename(tmp, out_path)
        return True
    r = post_stream("/sf-inv-report/export", body, MIS_POST_TIMEOUT_MS)
    if not r.ok:
        raise Exception(ml_bad(r, "ml-engine /sf-inv-report/export"))
    try:
        pipe_to_file(r, tmp)
    except Exception as e:  # noqa: BLE001
        fs_unlink_quiet(tmp)
        raise Exception(f"ml-engine /sf-inv-report/export broke off part-way through writing "
                        f"{os.path.basename(out_path)} ({explain_error(e)}); the partial file was discarded.") from None
    if job.get("cancel"):
        fs_unlink_quiet(tmp)
        return False
    fs_rename(tmp, out_path)
    return True


def inv_split_dump(job_id, job, *, slug, asOf, lv, base, units, useTemplate, scope, defUnits, name):
    """_invSplitDump: one /split read spooled to disk, then cut into one file per combination."""
    import tempfile
    body = {"slug": slug, "as_of": asOf, "columns": lv, "col_filters": (scope or {}).get("colFilters") or {}}
    if units:
        body["units"] = units
    for k, src in (("dim_conds", "dimConds"), ("meas_conds", "measConds"), ("search", "search")):
        if scope and scope.get(src):
            body[k] = scope[src]
    spool = os.path.join(tempfile.gettempdir(), f"inv_split_{job_id}.ndjson")
    job["current"] = f"reading every {' + '.join(lv)} in one go"
    try:
        r = post_stream(f"/sf-inv-report/split?mode={'rows' if useTemplate else 'csv'}", body, MIS_POST_TIMEOUT_MS)
        if not r.ok:
            raise Exception(ml_bad(r, "ml-engine /sf-inv-report/split"))
        with open(spool, "wb") as out:
            for ch in r.chunks():
                if job.get("cancel"):
                    r.close()
                    raise StreamBroke("stopped by user")
                out.write(ch)
                beat(job)
        size = os.path.getsize(spool)
        with open(spool, "rb") as fh:
            fh.seek(max(0, size - 256))
            tail = fh.read()
        if not job.get("cancel") and not re.search(r'\{"end": true, "rows": \d+\}\s*$', tail.decode("utf-8", "replace")):
            raise Exception("ml-engine /sf-inv-report/split broke off before its last row")
    except Exception:
        fs_unlink_quiet(spool)
        if job.get("cancel"):
            return {"ok": True}
        raise
    n = len(lv)
    tpl_units = units or defUnits or "kl"
    st = {"head": None, "key": None, "vals": None, "rows": []}

    def flush():
        vals = st["vals"]
        label = _combo_label(lv, vals)
        job["current"] = label
        out_path = os.path.join(base, f"{file_head(job, js_str(slug).upper())}_{js_str(asOf)}__{_combo_suffix(lv, vals)}"
                                      f".{'xlsx' if useTemplate else 'csv'}")
        tmp = f"{out_path}.part"
        try:
            if useTemplate:
                if len(st["rows"]) > INV_TPL_MAX:
                    raise Exception(f"{locale(len(st['rows']), True)} rows is more than a formatted sheet holds "
                                    f"({locale(INV_TPL_MAX, True)}). Split it by a finer level or export raw CSV.")
                run = {"columns": st["head"].get("columns"), "rows": st["rows"], "asOf": asOf, "name": name or slug}
                buf = inv_tpl_from_run(slug, run, tpl_units)
                with fs_open_write(tmp) as f:
                    f.write(buf)
            else:
                with fs_open_write(tmp) as f:
                    f.write((js_str(st["head"].get("header_csv", UNDEF)) + "\r\n"
                             + "\r\n".join(js_str(x) for x in st["rows"]) + "\r\n").encode("utf-8"))
            if job.get("cancel"):
                fs_unlink_quiet(tmp)
                return
            fs_rename(tmp, out_path)
            job["files"] += 1
        except Exception as e:  # noqa: BLE001
            fs_unlink_quiet(tmp)
            job["errors"].append(_clip(f"{label}: {_err_msg(e)}"))

    try:
        with open(spool, "r", encoding="utf-8", newline="") as fh:
            for raw in fh:
                line = raw.rstrip("\n").rstrip("\r") if raw.endswith("\n") else raw
                if not line:
                    continue
                if st["head"] is None:
                    st["head"] = js_loads(line)
                    continue
                a = js_loads(line)
                if not isinstance(a, list):
                    continue
                k = js_dumps(a[:n])
                if k != st["key"]:
                    if st["key"] is not None:
                        flush()
                    if job.get("cancel"):
                        break
                    st["key"], st["vals"], st["rows"] = k, a[:n], []
                st["rows"].append(a[n:] if useTemplate else (a[n] if n < len(a) else UNDEF))
        if st["key"] is not None and not job.get("cancel"):
            flush()
    finally:
        fs_unlink_quiet(spool)
    return {"ok": True}


def _run_inv_dump(job_id, *, slug, dateRule, base, levels, units, format, asOfFixed, scope, packRows=False):
    job = _job(job_id)
    job["status"] = "running"
    out_dir = os.path.join(base, date_stamp())
    ensure_out_dir(out_dir)
    use_template = format == "template"
    if use_template and not os.path.exists(inv_tpl_path(slug)):
        job["errors"].append(f"{slug}: no format template uploaded - wrote CSV instead")
        use_template = False
    want = asOfFixed or inv_resolve_as_of(dateRule)
    try:
        first = mis_post_json("/sf-inv-report/as-of", {"slug": slug, "as_of": want})
    except Exception:  # noqa: BLE001
        first = mis_post_json("/sf-inv-report/run", {"slug": slug, "as_of": want, "page": 1, "limit": 1})
    as_of = first.get("asOf", UNDEF)
    job["current"] = f"{slug} as of {js_str(as_of)}"
    lv = [x for x in (levels or []) if truthy(x)]
    wf = dict(slug=slug, asOf=as_of, base=out_dir, units=units, useTemplate=use_template, scope=scope)
    vbase = {"slug": slug, "as_of": as_of}
    if not lv:
        job["total"] = 1
        if inv_write_file(job, filters={}, suffix="", **wf):
            job["files"] = 1
    elif not (packRows and dump_packed(
            job, level=lv[0], cap=INV_TPL_MAX if use_template else DUMP_PACK_ROWS,
            write=lambda f, suffix: inv_write_file(job, filters=f, suffix=suffix, **wf),
            values=lambda: mis_post_json("/sf-inv-report/values", {
                **vbase, "columns": [lv[0]], "with_counts": True, "col_filters": (scope or {}).get("colFilters") or {},
                **({"dim_conds": scope["dimConds"]} if scope and scope.get("dimConds") else {})}))):
        j = mis_post_json("/sf-inv-report/values", {
            **vbase, "columns": lv, "col_filters": (scope or {}).get("colFilters") or {},
            **({"dim_conds": scope["dimConds"]} if scope and scope.get("dimConds") else {})})
        plan = j.get("combos") or []
        if not plan:
            job["errors"].append(f"{' + '.join(lv)}: no values on {js_str(as_of)} - nothing written")
        job["total"] = len(plan)
        split = {"ok": False}
        if plan:
            try:
                split = inv_split_dump(job_id, job, lv=lv, defUnits=first.get("units", UNDEF),
                                       name=first.get("name", UNDEF), **wf)
            except Exception as e:  # noqa: BLE001
                job["errors"].append(_clip(f"one-read split failed ({_err_msg(e)}) - writing one run per value instead"))
        for combo in ([] if split["ok"] else plan):
            if job.get("cancel"):
                break
            label = _combo_label(lv, combo)
            job["current"] = label
            filters = {l: [combo[i] if i < len(combo) else UNDEF] for i, l in enumerate(lv)}
            try:
                if inv_write_file(job, filters=filters, suffix=_combo_suffix(lv, combo), **wf):
                    job["files"] += 1
            except Exception as e:  # noqa: BLE001
                job["errors"].append(_clip(f"{label}: {_err_msg(e)}"))
    _finish(job)


def start_inv(opts=None):
    o = opts or {}
    slug = _opt(o, "slug", UNDEF)
    if not slug_ok(slug):
        raise ValueError("bad report URL")
    date_rule = _opt(o, "dateRule", "latest")
    if js_str(date_rule) not in INV_DATE_RULES:
        raise ValueError(f"dateRule must be one of {', '.join(INV_DATE_RULES)}")
    base = trim(_s(_opt(o, "base", UNDEF)))
    if not base:
        raise ValueError("base folder is required")
    levels = str_list(_opt(o, "levels", []))
    units = _opt(o, "units", None)
    units = units if units in ("raw", "kl") else None
    fmt = "template" if _opt(o, "format", "raw") == "template" else "raw"
    as_of = _opt(o, "asOf", None)
    as_of = js_str(as_of) if YMD.fullmatch(_s(as_of)) else None
    cf, dc, mc, se = (_opt(o, "colFilters", None), _opt(o, "dimConds", None), _opt(o, "measConds", None),
                      _opt(o, "search", None))
    scope = {"colFilters": cf if isinstance(cf, (dict, list)) else None,
             "dimConds": dc if isinstance(dc, list) and dc else None,
             "measConds": mc if isinstance(mc, list) and mc else None,
             "search": js_str(se) if truthy(se) else None}
    lvv = _opt(o, "levelValues", None)
    lvv = lvv if isinstance(lvv, (dict, list)) else {}
    for l in levels:
        raw = lvv.get(l) if isinstance(lvv, dict) else None
        vals = str_list(raw) if isinstance(raw, list) else []
        if not vals:
            continue
        if l in INV_FILTER_COLS:
            scope["colFilters"] = {**(scope["colFilters"] or {}), l: vals}
        else:
            nb = [v for v in vals if v != "(blank)"]
            scope["dimConds"] = list(scope["dimConds"] or []) + [
                {"col": l, "op": "in", "vals": nb} if nb else {"col": l, "op": "blank"}]
    pack = truthy(_opt(o, "packRows", False)) and len(levels) > 0
    sig = (f"inv|{js_str(slug)}|{as_of or js_str(date_rule)}|{','.join(levels)}|{units or ''}|{fmt}|{base}"
           f"|{js_dumps(scope)}|{'pack' if pack else 'each'}")
    return start_job(sig, lambda jid: _run_inv_dump(
        jid, slug=js_str(slug), dateRule=date_rule, base=base, levels=levels, units=units, format=fmt,
        asOfFixed=as_of, scope=scope, packRows=pack))


# ── Loaders, health, builds (no files; they ride the registry for status / cancel) ──
def _run_mis_load(job_id, *, dateRule, stores):
    job = _job(job_id)
    rng = mis_resolve_range(dateRule)
    who = f"{len(stores)} store(s)" if stores else "all stores"
    job["status"] = "running"
    job["total"] = 2
    job["current"] = f"{rng['from']} -> {rng['to']}, {who}"
    out = ml_call("/sf-var-combined/load", method="POST", timeout_ms=3_600_000, body={
        "from_date": rng["from"], "to_date": rng["to"], "stores": stores or [],
        "triggered_by": "scheduled", "operator": "scheduler", "heal_days": 7}) or {}
    if truthy(out.get("messages")):
        for m in (out["messages"].values() if isinstance(out["messages"], dict) else out["messages"]):
            if truthy(m):
                job["errors"].append(_clip(js_str(m)))
    for d, n in (out.get("etHealed") or {}).items():
        job["errors"].append(f"ET healed {d}: {js_str(n)} rows")
    job["files"] = 2
    if out.get("etMissing"):
        raise Exception(f"ET store stock not loaded for {', '.join(js_str(x) for x in out['etMissing'])} - "
                        "ET_STOCK_DATA had not landed yet; the next scheduled load will fill it (or load the day "
                        "again once it lands)")
    job["status"] = "done"
    job["current"] = ""


def start_mis_load(opts=None):
    o = opts or {}
    date_rule = _opt(o, "dateRule", "yesterday")
    if js_str(date_rule) not in MIS_DATE_RULES:
        raise ValueError(f"dateRule must be one of {', '.join(MIS_DATE_RULES)}")
    st = _opt(o, "stores", [])
    stores = [trim(js_str(v)).upper() for v in st if trim(js_str(v))] if isinstance(st, list) else []
    if any(not re.fullmatch(r"[A-Z0-9_-]{1,20}", v) for v in stores):
        raise ValueError("bad store code")
    sig = f"misload|{js_str(date_rule)}|{','.join(stores)}"
    return start_job(sig, lambda jid: _run_mis_load(jid, dateRule=date_rule, stores=stores), total=2)


def _run_mis_health(job_id, *, days):
    job = _job(job_id)
    job["status"] = "running"
    job["total"] = 1
    job["current"] = f"scoring the last {days} days"
    out = ml_call("/sf-mis-monitor/health", query=f"?days={enc(days)}", timeout_ms=600_000) or {}
    job["files"] = 1
    probs = out.get("problems") or []
    for p in probs:
        job["errors"].append(_clip(js_str(p)))
    if not truthy(out.get("ok")):
        first = probs[0] if probs else "the day-wise facts are short"
        raise Exception(f"{js_str(first)} (+{len(probs) - 1} more)" if len(probs) > 1 else js_str(first))
    job["status"] = "done"
    job["current"] = ""


def _run_mis_freshness(job_id, *, emailTo, onlyProblems, failOnProblems, emailCc=""):
    """MIS Monitor > Data Freshness (routes/mis_freshness.py): a fresh check of every source the
    reports read, an optional email, and a RED run when something is late / stale / unchecked -
    the same "the red row is the alert" rule as the MIS Health Check above."""
    job = _job(job_id)
    job["status"] = "running"
    job["total"] = 1
    job["current"] = "checking every source table"
    out = ml_call("/mis-freshness/scheduled", method="POST", timeout_ms=600_000,
                  body={"emailTo": emailTo, "emailCc": emailCc, "onlyProblems": onlyProblems}) or {}
    job["files"] = 1
    for ln in out.get("lines") or []:
        job["errors"].append(_clip(js_str(ln)))
    t = out.get("tally") or {}
    mail = (f" · emailed {out['emailed']}" if out.get("emailed")
            else f" · EMAIL FAILED: {out['emailError']}" if out.get("emailError")
            else " · no email (all OK)" if emailTo and onlyProblems else "")
    job["note"] = (f"{out.get('total', '?')} sources: {t.get('OK', 0)} OK, {t.get('LATE', 0)} late, "
                   f"{t.get('STALE', 0)} stale, {t.get('ERROR', 0)} error{mail}")
    print(f"[mis-freshness] {job['note']}", flush=True)
    if failOnProblems and out.get("problems"):
        lines = out.get("lines") or []
        raise Exception(f"{out['problems']} source(s) need attention: {lines[0] if lines else ''}"
                        + (f" (+{len(lines) - 1} more)" if len(lines) > 1 else "") + mail)
    if out.get("emailError"):
        raise Exception(f"Check passed but the email failed: {out['emailError']}")
    job["status"] = "done"
    job["current"] = ""


def start_mis_freshness(opts=None):
    o = opts or {}
    to = js_str(_opt(o, "emailTo", "") or "")
    cc = js_str(_opt(o, "emailCc", "") or "")
    only = truthy(_opt(o, "onlyProblems", False))
    fail = _opt(o, "failOnProblems", True)
    fail = True if fail is None or fail is UNDEF else truthy(fail)
    return start_job("misfreshness", lambda jid: _run_mis_freshness(jid, emailTo=to, onlyProblems=only,
                                                                    failOnProblems=fail, emailCc=cc))


def _clamp_int(v, dflt, lo, hi):
    d = parse_int(v)
    if d is None:
        d = dflt
    return max(lo, min(d, hi))


def start_mis_health(opts=None):
    d = _clamp_int(_opt(opts or {}, "days", 7), 7, 2, 90)
    return start_job(f"mishealth|{d}", lambda jid: _run_mis_health(jid, days=d))


def _run_var_po_load(job_id, *, months):
    job = _job(job_id)
    job["status"] = "done"
    job["files"] = 0
    job["current"] = ""
    job["note"] = "skipped - PO/GRC now read from GOLD snapshot views (no load needed); disable this schedule"
    print(f"[var-po-load] skipped (months={months}) - source is the GOLD snapshot views", flush=True)


def start_var_po_load(opts=None):
    m = _clamp_int(_opt(opts or {}, "months", 12), 12, 1, 26)
    return start_job(f"varpoload|{m}", lambda jid: _run_var_po_load(jid, months=m), total=2)


def _run_month_stock_load(job_id, *, monthsBack):
    job = _job(job_id)
    job["status"] = "running"
    job["total"] = monthsBack + 1
    job["current"] = f"month stock: this month + {monthsBack} before"
    out = ml_call("/sf-day-trend/month-load", method="POST", timeout_ms=3_600_000,
                  body={"months_back": monthsBack, "triggered_by": "scheduled"}) or {}
    months = out.get("months") or []
    job["files"] = len(months)
    job["status"] = "done"
    job["current"] = ""
    job["note"] = ", ".join(
        f"{js_str(m.get('month', UNDEF))}: {locale((to_number(m.get('et') or 0)) + (to_number(m.get('other') or 0)), True)}"
        f" rows in {js_str(m.get('secs', UNDEF))}s" for m in months)
    print(f"[month-stock-load] {job['note']}", flush=True)


def start_month_stock_load(opts=None):
    m = _clamp_int(_opt(opts or {}, "monthsBack", 1), 1, 0, 18)
    return start_job("monthstockload", lambda jid: _run_month_stock_load(jid, monthsBack=m), total=m + 1)


CC_RETRY_S = 10 * 60
CC_TICK_S = 10


def _run_cc_rebuild(job_id, *, waitMinutes, force):
    job = _job(job_id)
    job["status"] = "running"
    job["total"] = 2
    deadline = time.time() * 1000 + waitMinutes * 60_000
    attempt = 1
    while True:
        if job.get("cancel"):
            raise Exception("Stopped by user")
        job["current"] = ("building the category snapshot, then the store x variant table" if attempt == 1
                          else f"waiting for the sale / stock loads - try {attempt}")
        out = ml_call("/sf-ceo/scheduled-build", method="POST", body={"force": force, "user": "scheduler"},
                      timeout_ms=3_600_000) or {}
        if out.get("state") == "done":
            job["files"] = 2
            job["status"] = "done"
            job["current"] = ""
            job["note"] = (f"Snapshot: {js_str(out.get('snapshot', UNDEF))} ({js_str(out.get('snapshotSeconds', UNDEF))}s)"
                           f" · Detail: {js_str(out.get('detail', UNDEF))} ({js_str(out.get('detailSeconds', UNDEF))}s)")
            print(f"[cc-rebuild] {job['note']}", flush=True)
            return
        if out.get("state") != "waiting":
            raise Exception(f"Command Center build failed - snapshot: {js_str(out.get('snapshot', UNDEF))}; "
                            f"detail: {js_str(out.get('detail') or 'not run')}")
        if time.time() * 1000 + CC_RETRY_S * 1000 > deadline:
            raise Exception(f"Gave up after {waitMinutes} min: {js_str(out.get('snapshot', UNDEF))}")
        for _ in range(int(CC_RETRY_S / CC_TICK_S)):
            if job.get("cancel"):
                break
            time.sleep(CC_TICK_S)
        attempt += 1


def start_cc_rebuild(opts=None):
    o = opts or {}
    w = _clamp_int(_opt(o, "waitMinutes", 180), 180, 0, 600)
    force = truthy(_opt(o, "force", False))
    return start_job("ccrebuild", lambda jid: _run_cc_rebuild(jid, waitMinutes=w, force=force), total=2)


def _run_report_snapshot(job_id, *, group=None, report_id=None, waitMinutes=0, dump=None):
    """One report's scheduled copy, or a group's (app/report_snapshot/engine.py). `files` counts the reports loaded,
    or with `dump` (one report, "Also dump to a folder" ticked) the files written after a good copy. Any failed or skipped report fails the job, so the Dump Scheduler marks the run FAILED
    and sends its failure mail with the batch summary (which reports, which step, why)."""
    from ..report_snapshot import engine as RS
    from ..report_snapshot import schedule as SCH
    job = _job(job_id)
    job["status"] = "running"
    job["current"] = "report snapshot"
    stopped = lambda: bool(job.get("cancel"))  # noqa: E731
    ticket = SCH.Ticket()                      # now, not after the data wait: the line keeps the order jobs fired in

    def progress(state, beat=False):
        job["total"] = state["total"]
        job["files"] = sum(1 for r in state["reports"].values() if r["status"] == "SUCCESS")
        job["done"] = state["finished"]
        if beat:
            # The scheduler calls a job stalled when its counters stop moving; one long load can take
            # longer than that. The batch's own heartbeat proves it is alive.
            job["staged"] = (job.get("staged") or 0) + 1
        running = [r["name"] for r in state["reports"].values() if r["status"] == "RUNNING"]
        job["current"] = (f"{state['finished']}/{state['total']} done" +
                          (f" - running {', '.join(running)[:150]}" if running else ""))

    def waiting(msg):
        job["current"] = msg[:300]
        job["staged"] = (job.get("staged") or 0) + 1          # still checking, not stalled

    if waitMinutes:
        SCH.wait_for_data(waitMinutes, cancelled=stopped, note=waiting)
    res = SCH.run_when_free(
        lambda: RS.run_batch([report_id] if report_id is not None else None, "SCHEDULED", "scheduler", group=group,
                             on_progress=progress, cancelled=stopped, began=ticket.leave),
        cancelled=stopped, note=waiting, ticket=ticket)
    if report_id is not None and not res["total"]:
        raise Exception(f"Report {report_id} is no longer registered on the Report Snapshots page")
    job["files"] = res["success"]
    job["note"] = res["summary"]
    job["current"] = ""
    print(f"[report-snapshot] batch {res['batchId']} {res['status']}: {res['summary']}", flush=True)
    if res["status"] != "SUCCESS":
        job["status"] = "failed"
        job["error"] = f"Report Snapshots batch {res['batchId']} {res['status']}: {res['summary']}"
        return
    if dump and report_id is not None and not job.get("cancel"):
        from ..report_snapshot import SnapError
        from ..report_snapshot import dump as DP
        from ..report_snapshot import store as RSS
        try:
            out = DP.write(RSS.get_report(report_id, with_ddl=False), DP.clean(dump), job)
        except SnapError as e:
            job["status"] = "failed"
            job["error"] = f"Copied, but the dump failed: {e}"
            return
        job["files"] = len(out["files"])
        job["note"] = f"{res['summary']} | {out['note']}"[:900]
        job["current"] = ""
    job["status"] = "done"


def start_report_snapshot(opts=None):
    o = opts or {}
    w = _clamp_int(_opt(o, "waitMinutes", 0), 0, 0, 600)
    rid = _opt(o, "reportId", None)
    who = {"report_id": int(rid)} if rid is not None else {"group": str(_opt(o, "group", "DAILY") or "DAILY").upper()}
    # No dump slot: it can wait hours for data or for another snapshot, and the batch lock already keeps
    # snapshots to one at a time. Ten reports at 07:30 would otherwise hold up every file dump.
    dump = _opt(o, "dump", None)
    dump = dump if isinstance(dump, dict) and rid is not None else None
    return start_job(f"reportsnap|{next(iter(who.values()))}", lambda jid: _run_report_snapshot(jid, waitMinutes=w, dump=dump, **who),
                     total=0, needs_slot=False)


def _run_variant_export(job_id, *, list_id, base, dateRule, waitMinutes, slug=None):
    """The uploaded rows of ST-MJ-VAR-ART-RETAIL (or, by slug, ST-MJ-GEN-CLR-RETAIL) as CSV in <base>/<date>/
    (app/variant_export.py)."""
    from .. import variant_export as VX
    from ..report_snapshot import schedule as SCH
    p = VX.profile_for(slug or VX.SLUG)
    job = _job(job_id)
    job["status"] = "running"
    job["current"] = "reading the uploaded list"
    row = VX.get_list(list_id, p)
    keys = VX.list_rows(row, p)
    out_dir = os.path.join(base, date_stamp())
    ensure_out_dir(out_dir)                     # a folder problem should show now, not after the wait

    def waiting(msg):
        job["current"] = msg[:300]
        job["staged"] = (job.get("staged") or 0) + 1          # still checking, not stalled

    if waitMinutes and dateRule == "yesterday":
        SCH.wait_for_data(waitMinutes, cancelled=lambda: bool(job.get("cancel")), note=waiting)
    as_of = VX.resolve_date(dateRule)
    job["current"] = f"{row['NAME']}: {locale(len(keys))} uploaded row(s) as at {as_of}"
    n, chunks = VX.run_export(keys, as_of, p)
    if not n:
        raise Exception(f"No C-ART records for the {locale(len(keys))} row(s) of list {row['NAME']} as at {as_of} - nothing was written")

    stem = os.path.join(out_dir, f"{file_head(job, mis_safe(row['NAME']))}_{as_of}")
    paths = write_csv_parts(job, stem, n, chunks)
    if paths is not None:
        job["files"] = len(paths)
        job["note"] = f"{locale(n)} rows" + (f" in {len(paths)} files" if len(paths) > 1 else "")
    _finish(job)


def write_csv_parts(job, stem, n, chunks):
    """CSV byte chunks -> <stem>.csv, or <stem>_PART1.csv, _PART2 ... when `n` rows are more than an Excel
    sheet holds. Renamed only when every part is whole; a second run on one day removes the first run's
    extra parts. Returns the paths written, or None when the job was stopped. Always closes `chunks`."""
    from .. import variant_export as VX
    many = n > VX.PART_ROWS
    paths, out = [], None
    try:
        for part, data in VX.split_parts(chunks):
            if job.get("cancel"):
                break
            if part > len(paths):
                if out:
                    out.close()
                paths.append(f"{stem}_PART{part}.csv" if many else f"{stem}.csv")
                job["current"] = f"writing {os.path.basename(paths[-1])}"
                out = fs_open_write(f"{paths[-1]}.part")
            out.write(data)
            beat(job)
        if out:
            out.close()
            out = None
        if job.get("cancel"):
            return None
        for p in paths:
            fs_rename(f"{p}.part", p)
        old = [f"{stem}.csv"] if many else []
        k = len(paths) + 1 if many else 1
        while os.path.exists(f"{stem}_PART{k}.csv"):
            old.append(f"{stem}_PART{k}.csv")
            k += 1
        for p in old:
            fs_unlink_quiet(p)
        return paths
    finally:
        if out:
            out.close()
        for p in paths:
            fs_unlink_quiet(f"{p}.part")
        close = getattr(chunks, "close", None)
        if close:
            close()


def start_variant_export(opts=None):
    o = opts or {}
    base = trim(_s(_opt(o, "base", UNDEF)))
    if not base:
        raise ValueError("Folder is required")
    lid = int(_opt(o, "exportListId", 0))
    rule = js_str(_opt(o, "dateRule", "yesterday"))
    wait = _clamp_int(_opt(o, "waitMinutes", 0), 0, 0, 600)
    slug = js_str(_opt(o, "slug", "st-mj-var-art-retail")).lower()
    # No dump slot: it may wait hours for the morning data, and the query itself is a minute or two.
    return start_job(f"varexport|{slug}|{lid}|{base}|{rule}", lambda jid: _run_variant_export(
        jid, list_id=lid, base=base, dateRule=rule, waitMinutes=wait, slug=slug), done=0, total=1, needs_slot=False)


def _run_vert_inv_build(job_id, *, dateRule):
    job = _job(job_id)
    job["status"] = "running"
    as_of = inv_resolve_as_of(dateRule)
    job["current"] = f"rebuilding {as_of or 'the latest ET reading'}"
    job["total"] = 2
    out = ml_call("/sf-vert-inv-art/build", method="POST", body={"as_of": as_of, "user": "scheduler"},
                  timeout_ms=1_800_000) or {}
    b = out.get("build") or {}
    job["files"] = 1
    job["current"] = f"Inventory Dashboard {js_str(out.get('asOf', UNDEF))}"
    r2 = ml_call("/sf-inv-dash/build", method="POST", body={"as_of": out.get("asOf", UNDEF), "user": "scheduler"},
                 timeout_ms=1_800_000) or {}
    b2 = r2.get("build") or {}
    job["files"] = 2
    job["status"] = "done"
    job["current"] = ""
    job["note"] = (f"{js_str(out.get('asOf', UNDEF))}: article {locale(to_number(b.get('rows') or 0), True)} rows in "
                   f"{js_str(b.get('secs', UNDEF))}s, dashboard {locale(to_number(b2.get('rows') or 0), True)} rows in "
                   f"{js_str(b2.get('secs', UNDEF))}s")
    print(f"[vert-inv-build] {job['note']}", flush=True)


def start_vert_inv_build(opts=None):
    date_rule = _opt(opts or {}, "dateRule", "latest")
    if js_str(date_rule) not in VIB_DATE_RULES:
        raise ValueError(f"dateRule must be one of {', '.join(VIB_DATE_RULES)}")
    return start_job(f"vertinvbuild|{js_str(date_rule)}", lambda jid: _run_vert_inv_build(jid, dateRule=date_rule))


# ── The API the Dump Scheduler calls (Node's module.exports.dumps) ────────────
def set_file_name(job_id, name, since=0) -> bool:
    """Name the files of a job a schedule just started (see file_head). Only a job that is still
    QUEUED and was created at or after `since` is touched - a DUP hand-back of somebody else's
    running dump must not be renamed half way through. Releases the job's start gate either way."""
    j = _dump_jobs.get(job_id)
    n = clean_file_name(name)
    ok = bool(j and n and j.get("status") == "queued" and (j.get("startedAt") or 0) >= (since or 0))
    if ok:
        j["fileName"] = n
    g = _start_gates.get(job_id)
    if g is not None and j is not None and (j.get("startedAt") or 0) >= (since or 0):
        g.set()
    return ok


def status(job_id):
    return _dump_jobs.get(job_id)


def cancel(job_id) -> bool:
    j = _dump_jobs.get(job_id)
    if not j or j.get("sig") not in _dump_locks:
        return False
    j["cancel"] = True
    if j.get("status") == "queued":
        j["status"] = "failed"
        j["error"] = "Stopped by user — 0 file(s) written (never started; was queued)"
        j["current"] = ""
    return True


def abandon(job_id, reason) -> bool:
    """Give up on a live job whose thread will not stop (stuck in a Snowflake / engine call).

    cancel() only raises a flag the runner reads between steps, so a runner stuck inside one call
    kept its signature lock and its dump slot for good: a re-run of the same dump was handed the
    dead job (DUP) and hung with it, and two such jobs blocked every dump on the server
    (03-Dec-2026, ST-MJ-TR run 17255). This marks the job failed, frees the lock so a re-run starts
    a fresh job, and hands its slot back. The stuck thread is left to end on its own; when it does,
    it neither releases the slot again nor touches the lock its re-run may now hold."""
    with _reg:
        j = _dump_jobs.get(job_id)
        if not j or j.get("abandoned") or _dump_locks.get(j.get("sig")) != job_id:
            return False                      # unknown, already given up on, or already finished
        j["cancel"] = True
        j["abandoned"] = True
        j["status"] = "failed"
        j["error"] = reason
        j["current"] = ""
        del _dump_locks[j["sig"]]
        if j.pop("slot", False):
            _release_slot()
    return True


def active_job_ids() -> list:
    """Every live dump (the cancel-all route)."""
    return list(_dump_locks.values())


def has_lock(sig) -> bool:
    return sig in _dump_locks


# The template machinery for other template stores (Node's module.exports.tpl).
tpl = {"pour": tpl_pour, "rowNames": T.tpl_row_names, "bestHeaderRow": T.tpl_best_header_row}
