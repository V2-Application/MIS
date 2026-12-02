"""Turn a raw failure into a sentence somebody can act on - port of mis-service/src/utils/errText.js.

DESIGN RULE: never lose the original text. Every branch APPENDS the raw message, so a cause not yet
named is still fully diagnosable - the classification only ever adds a plain-language lead-in.
Secrets that can ride along in a driver string are redacted before any of this reaches a response.
"""
import json
import re

EMPTY_BODIES = {"internal server error", "internal error", "bad gateway", "service unavailable",
                "gateway timeout", "error", "null", "undefined", "{}", ""}

DB_HINTS = [
    (r"warehouse\b.*\b(suspended|not (?:running|available))", "The Snowflake warehouse is suspended and could not be resumed"),
    (r"statement reached its statement or warehouse timeout|statement timed out|reached its .*timeout",
     "The Snowflake query hit its statement timeout and was aborted"),
    (r"query .* (?:was|has been) cancell?ed|statement (?:is )?abort", "The Snowflake query was cancelled or aborted before it finished"),
    (r"authenticat|incorrect username or password|jwt token is invalid|password.*expired",
     "Snowflake rejected the login — the credentials or key have expired"),
    (r"does not exist or not authoriz", "Snowflake could not find a table/view/column, or the role has no grant on it"),
    (r"sql compilation error", "Snowflake refused to compile the SQL"),
    (r"insufficient privileg|not authorized to perform", "The Snowflake role lacks a required privilege"),
    (r"could not connect to snowflake|failed to connect to db|250003|max retries exceeded|ssl.*(?:eof|handshake)",
     "The connection to Snowflake could not be established — usually a dropped or throttled network link"),
    (r"\bELOGIN\b|login failed for user", "SQL Server rejected the login"),
    (r"\bESOCKET\b|socket hang up", "The SQL Server connection dropped mid-statement"),
    (r"\bETIMEOUT\b|timeout: request failed to complete", "The SQL Server request timed out"),
    (r"\bECONNCLOSED\b", "The SQL Server connection was closed by the server"),
    (r"deadlock", "The SQL Server statement was chosen as a deadlock victim"),
    (r"out of memory|ERR_WORKER_OUT_OF_MEMORY|heap out of memory|Array buffer allocation failed",
     "The service ran out of memory building this dump — narrow the date range, the store split or the column set"),
    (r"\bEPERM\b", "Windows denied access to that path — the account running the service has no permission on the "
                   "folder (a UNC share needs credentials the service does not have)"),
    (r"\bENOENT\b", "A file or folder in the dump path does not exist"),
    (r"\bENOSPC\b", "The disk holding the dump folder is full"),
    (r"\bEXDEV\b", "A file was moved across volumes — staging and the dump folder are on different disks"),
]
DB_HINTS = [(re.compile(p, re.I), lead) for p, lead in DB_HINTS]

_SECRET_RE = [
    re.compile(r"(\b(?:password|pwd|passwd|secret|token|sig|signature|api[_-]?key|access[_-]?key|private[_-]?key)\b\s*[=:]\s*)"
               r"(\"[^\"]*\"|'[^']*'|[^\s;,&]+)", re.I),
    re.compile(r"(\b(?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|sv|sp|sig|se)=)([^\s;,&]+)"),
    re.compile(r"(-----BEGIN [A-Z ]*PRIVATE KEY-----)[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----)"),
]


def redact(s) -> str:
    t = str(s)
    for rx in _SECRET_RE:
        t = rx.sub(lambda m: f"{m.group(1)}***", t)
    return t


def clip(s, n: int = 1200) -> str:
    t = re.sub(r"\s+", " ", redact("" if s is None else s)).strip()
    return f"{t[:n]}…" if len(t) > n else t


def db_hint(text) -> str:
    t = str(text or "")
    for rx, lead in DB_HINTS:
        if rx.search(t):
            return f"{lead}. {clip(t, 900)}"
    return ""


def upstream_detail_info(body_text):
    """The best text inside an upstream body, plus whether it was structured (a JSON detail that a
    service already classified - re-classifying would stack two lead-ins)."""
    raw = clip(body_text, 4000)
    none = {"text": "", "structured": False}
    if not raw:
        return none
    try:
        j = json.loads(raw)
    except ValueError:
        j = None
    if isinstance(j, (dict, list)):
        if isinstance(j, dict):
            d = j.get("detail") if j.get("detail") is not None else (
                j.get("error") if j.get("error") is not None else (
                    j.get("message") if j.get("message") is not None else j.get("msg")))
        else:
            d = None
        if isinstance(d, str) and d.strip():
            return {"text": clip(d), "structured": True}
        if isinstance(d, list):
            parts = [(x.get("msg") or x.get("message") or "") if isinstance(x, dict) else "" for x in d]
            parts = [p for p in parts if p]
            if parts:
                return {"text": clip("; ".join(parts)), "structured": True}
        if d is not None:
            return {"text": clip(json.dumps(d, separators=(",", ":"), ensure_ascii=False)), "structured": True}
        return none
    if re.match(r"^\s*<(?:!doctype|html)", raw, re.I):
        m = re.search(r"<title[^>]*>([^<]+)</title>|<h1[^>]*>([^<]+)</h1>", raw, re.I)
        t = clip((m and (m.group(1) or m.group(2))) or "", 200)
        return none if t.lower() in EMPTY_BODIES else {"text": t, "structured": False}
    return none if raw.lower() in EMPTY_BODIES else {"text": raw, "structured": False}


def upstream_detail(body_text) -> str:
    return upstream_detail_info(body_text)["text"]


def status_meaning(status: int) -> str:
    if status in (401, 403):
        return "the request was not authorised"
    if status == 404:
        return ("that endpoint does not exist on this build of ml-engine — it is running an older version, "
                "or the route was renamed")
    if status == 413:
        return "the request body was too large to accept"
    if status == 422:
        return "ml-engine rejected the request payload as invalid"
    if status == 429:
        return "ml-engine is rate-limiting or is already at capacity"
    if status in (502, 504):
        return "a proxy in front of ml-engine gave up waiting for it"
    if status == 503:
        return "ml-engine is up but could not reach its database (usually Snowflake)"
    if status >= 500:
        return "ml-engine hit an unhandled error and logged no detail — check the ml-engine console for the traceback"
    return "the request was rejected"


def describe_bad_response(status: int, body_text, where: str = "") -> str:
    label = f"{where} " if where else ""
    info = upstream_detail_info(body_text)
    text, structured = info["text"], info["structured"]
    if not text:
        return f"{label}failed (HTTP {status}) — {status_meaning(status)}."
    # ml-engine's handler leads with the endpoint ("/sf-mis-report/run — ..."); `where` already says it.
    m = re.search(r"(/[\w./-]+)", str(where or ""))
    path = m.group(1) if m else None
    body = text[len(path) + 3:] if path and text.startswith(f"{path} — ") else text
    return f"{label}failed (HTTP {status}): {('' if structured else db_hint(body)) or body}"


def explain_error(e) -> str:
    if not e:
        return "Failed with no error message"
    msg = clip(e if isinstance(e, str) else (str(e) or repr(e)), 3000)
    if msg.lower() in EMPTY_BODIES:
        return (f'The upstream service returned "{msg}" with no detail — it hit an unhandled error. '
                "Check the ml-engine console for the traceback.")
    hint = db_hint(msg)
    if hint:
        return hint
    return msg or "Failed with no error message"
