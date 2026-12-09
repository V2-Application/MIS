"""The guards between user input and Snowflake for Report Snapshots.

1. view_body(): a view definition must be ONE query (SELECT / WITH). A pasted
   `CREATE [OR REPLACE] [SECURE] VIEW name ... AS <query>` is accepted and reduced to <query>, because
   that is how SQL files usually arrive. Anything that writes, changes or grants is refused, checked on
   the text with strings, quoted identifiers and comments blanked out, so a column called "DROP" or
   a comment that mentions DELETE is not a false alarm, and an `x'; DROP ...` trick is still caught.
   The connector also runs exactly one statement per call (MULTI_STATEMENT_COUNT = 1), so a statement
   smuggled past this check would still be rejected by Snowflake.

2. ident() / fqn(): database, schema, table, view and column names can never be bound as parameters,
   so each one is checked against a strict pattern (letters, digits, _ and $, unquoted, upper case)
   before it is placed in SQL. Every VALUE is passed as a bind parameter, never concatenated.

3. Where a name may point: managed views and target tables only in REPORT_SNAP_WRITE_SCHEMAS
   (default V2RETAIL.REPORTING), so this page can never replace an object anywhere else. An EXISTING
   source view may be read from any schema of an allowed database (REPORT_SNAP_DATABASES, default V2RETAIL).
"""
from __future__ import annotations

import hashlib
import os
import re

from . import SnapError

MAX_DDL_CHARS = 200_000

_IDENT_RE = re.compile(r"^[A-Z_][A-Z0-9_$]{0,254}\Z")


def _csv_env(name: str, default: str) -> list[str]:
    return [x.strip().upper() for x in (os.getenv(name) or default).split(",") if x.strip()]


ALLOWED_DATABASES = _csv_env("REPORT_SNAP_DATABASES", "V2RETAIL")
# "DB.SCHEMA" pairs where this page may CREATE OR REPLACE a view or create / load a table.
WRITE_SCHEMAS = _csv_env("REPORT_SNAP_WRITE_SCHEMAS", "V2RETAIL.REPORTING")

# Statements a view body must never contain. Word-bounded on the masked text: UPDATED_AT, DELETED_FLAG
# and the like do not match.
_BLOCKED = ("DROP", "DELETE", "UPDATE", "INSERT", "MERGE", "TRUNCATE", "GRANT", "REVOKE", "ALTER",
            "CREATE", "CALL", "EXECUTE", "UNDROP", "COMMIT", "ROLLBACK", "PUT", "REMOVE")
_BLOCKED_RE = re.compile(r"\b(" + "|".join(_BLOCKED) + r")\b", re.I)
_SYSTEM_RE = re.compile(r"\bSYSTEM\$", re.I)
_CREATE_VIEW_RE = re.compile(
    r"^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:SECURE\s+)?(?:RECURSIVE\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?"
    r"(?P<name>[^\s(]+)(?P<rest>.*?)\bAS\b",
    re.I | re.S)


def mask(sql: str) -> str:
    """The SQL with the INSIDE of '...' strings, "..." identifiers, $$...$$ blocks and comments
    replaced by spaces (same length, so positions still line up with the original)."""
    out = list(sql)
    i, n = 0, len(sql)

    def blank(a, b):
        for k in range(a, min(b, n)):
            if out[k] != "\n":
                out[k] = " "

    while i < n:
        c = sql[i]
        two = sql[i:i + 2]
        if two == "--" or two == "//":
            j = sql.find("\n", i)
            j = n if j < 0 else j
            blank(i, j)
            i = j
        elif two == "/*":
            j = sql.find("*/", i + 2)
            j = n if j < 0 else j + 2
            blank(i, j)
            i = j
        elif two == "$$":
            j = sql.find("$$", i + 2)
            j = n if j < 0 else j + 2
            blank(i + 2, j - 2)
            i = j
        elif c in ("'", '"'):
            j = i + 1
            while j < n:
                if sql[j] == "\\" and c == "'":
                    j += 2
                    continue
                if sql[j] == c:
                    if j + 1 < n and sql[j + 1] == c:      # '' or "" escape
                        j += 2
                        continue
                    break
                j += 1
            blank(i + 1, j)
            i = j + 1
        else:
            i += 1
    return "".join(out)


def view_body(text) -> str:
    """The one SELECT / WITH query of a view definition, or SnapError(400) saying what is wrong."""
    sql = str(text or "")
    if not sql.strip():
        raise SnapError(400, "The view SQL is empty.")
    if len(sql) > MAX_DDL_CHARS:
        raise SnapError(400, f"The view SQL is longer than {MAX_DDL_CHARS:,} characters.")
    m = mask(sql)
    end = len(m.rstrip())
    while end and m[end - 1] == ";":
        end = len(m[:end - 1].rstrip())
    if ";" in m[:end]:
        raise SnapError(400, "Only ONE statement is allowed - there is a ';' in the middle of the SQL.")
    start = 0
    cm = _CREATE_VIEW_RE.match(m[:end])
    if cm:
        start = cm.end()
    body = sql[start:end].strip()
    bm = m[start:end].strip()
    if not re.match(r"^(SELECT|WITH|\()", bm, re.I):
        raise SnapError(400, "The view must be a query: SELECT ... or WITH ... "
                             "(a pasted CREATE VIEW ... AS SELECT ... is fine too).")
    hit = _BLOCKED_RE.search(bm)
    if hit:
        raise SnapError(400, f"'{hit.group(1).upper()}' is not allowed in a view definition - "
                             "only a SELECT query can be saved here.")
    if _SYSTEM_RE.search(bm):
        raise SnapError(400, "SYSTEM$ functions are not allowed in a view definition.")
    return body


def ddl_hash(body: str) -> str:
    """Fingerprint of a definition, whitespace-insensitive, to tell a real change from a re-save."""
    return hashlib.sha256(re.sub(r"\s+", " ", body.strip()).encode("utf-8")).hexdigest()


def ident(value, what: str = "name") -> str:
    v = str(value or "").strip().strip('"').upper()
    if not _IDENT_RE.match(v):
        raise SnapError(400, f"{what} '{value}' is not allowed - use letters, digits and _ only, "
                             "starting with a letter (e.g. T_DAILY_SALE).")
    return v


def database(value) -> str:
    v = ident(value, "Database")
    if v not in ALLOWED_DATABASES:
        raise SnapError(400, f"Database {v} is not allowed here (allowed: {', '.join(ALLOWED_DATABASES)}).")
    return v


def writable(db: str, schema: str, what: str) -> None:
    if f"{db}.{schema}" not in WRITE_SCHEMAS:
        raise SnapError(400, f"{what} must be in {' or '.join(WRITE_SCHEMAS)} - this page only creates "
                             f"or loads objects there, never in {db}.{schema}.")


def fqn(db: str, schema: str, name: str) -> str:
    """DB.SCHEMA.NAME from three already-checked identifiers (checked again here, cheaply)."""
    return f"{ident(db, 'Database')}.{ident(schema, 'Schema')}.{ident(name, 'Object name')}"


def col(name: str) -> str:
    """A column name as a quoted identifier. Column names come from Snowflake's own result metadata,
    not from the user, but are quoted (and their quotes doubled) anyway."""
    return '"' + str(name).replace('"', '""') + '"'


def key_list(value) -> list[str]:
    """INCREMENTAL_KEYS 'A, B' -> ['A', 'B'], each a checked identifier."""
    raw = value if isinstance(value, list) else str(value or "").split(",")
    out = []
    for k in raw:
        k = str(k).strip()
        if k:
            out.append(ident(k, "Key column"))
    return out
