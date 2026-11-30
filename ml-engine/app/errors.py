"""errors.py — one global handler so an unhandled exception never answers "Internal Server Error".

WHY THIS EXISTS
---------------
Almost every ml-engine route opens a Snowflake cursor and executes SQL without wrapping it. A
connection failure IS handled (``_conn`` raises HTTPException(503, ...)), but anything that goes
wrong AFTER the connection is open — the network dropping mid-fetch, the warehouse suspending, the
statement timing out, a compile error, a missing grant, the process running out of memory — is
unhandled, so Starlette answers ``500`` with the six-byte-per-word plain-text body
``Internal Server Error``.

That string is what the Node side then reads back with ``r.text()`` and re-throws, and what the Dump
Scheduler writes onto the run row. A failed nightly dump therefore reported a message containing no
endpoint, no status, no Snowflake error and no query id — see the matching Node half in
``planning-service/src/utils/errText.js``.

WHAT THIS CHANGES
-----------------
Only the FAILURE path, and only its wording. Successful responses, ``HTTPException`` (every
deliberate 400/404/503 a route raises) and request-validation errors are all untouched — they
already say what is wrong. This handler catches the rest and answers JSON:

    {"error": <sentence>, "detail": <sentence>, "kind": <class>, "path": <endpoint>,
     "sfqid": <Snowflake query id, when there is one>}

``detail`` carries the same text as ``error`` on purpose: FastAPI's own errors use ``detail`` and our
Node routes read ``error``, so both vocabularies find it without either side special-casing.

DESIGN RULE: the original exception text is always appended. The classification is a lead-in that
tells you what KIND of failure it is; it never replaces the driver's own words, because those carry
the errno, the SQLSTATE and the query id that make it findable in QUERY_HISTORY.
"""

from __future__ import annotations

import logging
import traceback

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

logger = logging.getLogger(__name__)

_MAX = 1500


def _clip(s: object, n: int = _MAX) -> str:
    t = " ".join(str("" if s is None else s).split())
    return t[:n] + "…" if len(t) > n else t


# Snowflake fragments -> what they mean, in the order they should be tried. Matched on a substring
# rather than an errno because the connector reports the same condition under several codes
# depending on where it was detected (execute vs. result fetch vs. resume).
_SF_HINTS: list[tuple[tuple[str, ...], str]] = [
    (("statement reached its statement or warehouse timeout", "statement timed out",
      "reached its statement"),
     "The Snowflake query ran past its statement timeout and was aborted by the server"),
    (("was canceled", "was cancelled", "statement is aborted", "execution aborted"),
     "The Snowflake query was cancelled or aborted before it finished"),
    (("warehouse .* suspended", "warehouse is suspended", "cannot be resumed",
      "no active warehouse"),
     "No usable Snowflake warehouse — it is suspended, was not selected for the session, or the "
     "role cannot resume it"),
    (("does not exist or not authorized",),
     "Snowflake could not find a table/view/column, or this role has no grant on it"),
    (("sql compilation error",),
     "Snowflake refused to compile the SQL — a column or table name in the report definition no "
     "longer matches the warehouse"),
    (("incorrect username or password", "jwt token is invalid", "authentication",
      "password has expired", "user is disabled"),
     "Snowflake rejected the login — the credentials or key have expired"),
    (("insufficient privileges", "not authorized to perform"),
     "The Snowflake role lacks a privilege this statement needs"),
    (("max retries exceeded", "connection aborted", "connection reset", "connection broken",
      "remotedisconnected", "read timed out", "failed to execute request", "eof occurred",
      "ssl", "name or service not known", "temporary failure in name resolution",
      "250003", "250001"),
     "The network connection to Snowflake dropped or timed out mid-request — this is a "
     "connectivity problem, not a data problem; the query may still be running in Snowflake"),
    (("numeric value", "invalid identifier", "is not recognized"),
     "Snowflake rejected a value or an identifier in the generated SQL"),
]


def _sf_hint(text: str) -> str:
    low = text.lower()
    for needles, lead in _SF_HINTS:
        for n in needles:
            # The needles are plain substrings; the two with ".*" in them are written that way for
            # readability only, so split on it and require both halves.
            if ".*" in n:
                a, b = n.split(".*", 1)
                if a in low and b in low:
                    return lead
            elif n in low:
                return lead
    return ""


def _classify(exc: BaseException) -> tuple[int, str, str]:
    """(http status, kind, sentence). The sentence always ends with the original text."""
    cls = type(exc).__name__
    mod = type(exc).__module__ or ""
    raw = _clip(exc) or cls

    if isinstance(exc, MemoryError):
        return (500, cls,
                "The ml-engine ran out of memory building this response. Narrow the date range, "
                f"the level split or the column set and try again. ({raw})")

    if isinstance(exc, (TimeoutError,)) or cls in ("ReadTimeout", "ReadTimeoutError", "Timeout"):
        return (504, cls,
                "The call timed out waiting for the database. The query may still be running in "
                f"Snowflake — check QUERY_HISTORY before re-running. ({raw})")

    if isinstance(exc, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError,
                        ConnectionRefusedError)):
        return (503, cls,
                "The network connection was cut mid-request. Retry once the link is stable; "
                f"nothing was written. ({raw})")

    if isinstance(exc, OSError) and getattr(exc, "errno", None):
        return (503, cls, f"An operating-system level failure (errno {exc.errno}): {raw}")

    # Snowflake connector errors all live under snowflake.connector.errors and carry .errno /
    # .sqlstate / .sfqid. Detected by MODULE, not by import: the handler must load even in a build
    # where the connector is absent.
    if "snowflake" in mod:
        hint = _sf_hint(raw)
        errno = getattr(exc, "errno", None)
        sqlstate = getattr(exc, "sqlstate", None)
        bits = ", ".join(
            f"{k} {v}" for k, v in (("errno", errno), ("sqlstate", sqlstate)) if v)
        lead = hint or "Snowflake rejected or failed this statement"
        status = 503 if (hint and "network connection" in hint) else 502
        return (status, cls, f"{lead}. Snowflake said: {raw}{f' [{bits}]' if bits else ''}")

    if isinstance(exc, (KeyError, IndexError)):
        return (500, cls,
                f"The report definition referenced something the data does not have ({cls}: {raw}). "
                "A column was probably renamed or dropped in the master.")

    if isinstance(exc, (ValueError, TypeError)):
        return (500, cls, f"Bad value while building the response ({cls}: {raw})")

    return (500, cls, f"{cls}: {raw}")


def install(app: FastAPI) -> None:
    """Register the catch-all. HTTPException and validation errors keep FastAPI's own handling."""

    @app.exception_handler(Exception)
    async def _unhandled(request: Request, exc: Exception):  # noqa: ANN202
        status, kind, message = _classify(exc)
        path = request.url.path
        # The traceback still goes to the console in full — this handler changes what the CALLER is
        # told, never what is logged.
        logger.error("[%s] unhandled %s: %s\n%s", path, kind, exc,
                     "".join(traceback.format_exception(type(exc), exc, exc.__traceback__)))
        body = {"error": f"{path} — {message}", "detail": f"{path} — {message}", "kind": kind,
                "path": path}
        sfqid = getattr(exc, "sfqid", None)
        if sfqid:
            body["sfqid"] = sfqid
        return JSONResponse(status_code=status, content=body)
