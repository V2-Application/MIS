"""
Snowflake MIS — TNA REPORTS (mounted at /sf-tna-report).

Saved reports over the TNA Report page (sf_tna.py) - the MIS -> Reports card list and open flow,
because that is the UI the users already work in. A report is a DEFINITION, never stored rows:

    group_by     the grain (sf_tna.ALL_DIMS)
    measures     sf_tna.MEASURE_KEYS
    stages       sf_tna.STAGE_KEYS - one block of columns each
    stage_cols   sf_tna.STAGE_COLS - what every block holds
    filters      {DIM: [values]} - ANDed across dimensions, ORed within one
    conditions   [{field, op, value}] - HAVING over the group, sf_tna's own shape
    search       the page's free-text search
    date_basis   which PO date a window applies to
    window       {"mode": "all" | "relative" | "fixed", ...} - see resolve()
    sort_col / sort_dir

THE WINDOW IS STORED AS WHAT THE READER MEANT. "Relative" keeps day OFFSETS from today
(from_off = -30, to_off = 0 is "the last 30 days"), resolved in IST on every open and every dump, so
a saved report does not freeze on the day it was made. "Fixed" keeps the two dates as picked. "All"
is the whole extract, which is the TNA page's own default - the table is a snapshot of what is
pending now.

NO SNOWFLAKE VIEW per report, like the Day Wise Trend reports: every run goes through sf_tna's own
/result, /values and /export with resolve()'s request spread into it - one engine, so a saved report
can never disagree with the page it opens.

Definitions live in BRONZE.MIS_TNA_REPORT_DEF, the same columns as BRONZE.MIS_REPORT_DEF; created on
first use. Visibility is the MIS rule: shared reports plus the caller's own; only the creator edits
or deletes, and a delete is soft.
"""
import json
import re
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from . import sf_var_combined as base
from . import sf_tna as tna

router = APIRouter()

DEF_TBL = "V2RETAIL.BRONZE.MIS_TNA_REPORT_DEF"
_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,60}$")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_IST = timezone(timedelta(hours=5, minutes=30))
WINDOW_MODES = ("all", "relative", "fixed")
# A relative offset beyond two years either way is a typo, not a report.
MAX_OFFSET = 730
_ddl = {"ok": False}


def _q(v):
    return base._q(v)


def _ensure(cur):
    if _ddl["ok"]:
        return
    cur.execute(f"""CREATE TABLE IF NOT EXISTS {DEF_TBL} (
        REPORT_ID VARCHAR(40) NOT NULL, SLUG VARCHAR(80) NOT NULL, NAME VARCHAR(200) NOT NULL,
        DESCRIPTION VARCHAR(1000), DEF_JSON VARIANT, IS_SHARED BOOLEAN DEFAULT FALSE,
        SHOW_IN_SIDEBAR BOOLEAN DEFAULT TRUE, CREATED_BY VARCHAR(100), CREATED_AT TIMESTAMP_NTZ,
        UPDATED_BY VARCHAR(100), UPDATED_AT TIMESTAMP_NTZ, IS_DELETED BOOLEAN DEFAULT FALSE)""")
    _ddl["ok"] = True


def _now():
    return "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ"


def _slugify(s):
    s = re.sub(r"[^a-z0-9]+", "-", str(s or "").lower()).strip("-")
    return s[:60] or "report"


def _who(u):
    return str(u or "").strip() or "unknown"


# Reports saved before 03-Dec-2026 carry CREATED_BY 'unknown' (the browser never sent a real name).
# They stay editable, and listed, for everyone who may manage reports; new ones belong to their
# real author (the API now always passes the signed-in user - security review 03-Dec-2026).
LEGACY_OWNER = "unknown"


def _may_edit(owner, me) -> bool:
    return owner == me or owner == LEGACY_OWNER


def _offset(v):
    if v in (None, ""):
        return None
    try:
        n = int(v)
    except (TypeError, ValueError):
        raise HTTPException(400, f"A relative date must be a whole number of days, got '{v}'")
    return max(-MAX_OFFSET, min(n, MAX_OFFSET))


def _window(w):
    w = w if isinstance(w, dict) else {}
    mode = str(w.get("mode") or "all").lower()
    if mode not in WINDOW_MODES:
        mode = "all"
    if mode == "relative":
        f, t = _offset(w.get("from_off")), _offset(w.get("to_off"))
        if f is None and t is None:
            return {"mode": "all"}
        if f is not None and t is not None and f > t:
            raise HTTPException(400, "The window's From is after its To")
        return {"mode": mode, "from_off": f, "to_off": t}
    if mode == "fixed":
        f, t = str(w.get("from") or "").strip(), str(w.get("to") or "").strip()
        for d in (f, t):
            if d and not _DATE_RE.match(d):
                raise HTTPException(400, f"'{d}' is not a YYYY-MM-DD date")
        if not f and not t:
            return {"mode": "all"}
        if f and t and f > t:
            raise HTTPException(400, "The window's From is after its To")
        return {"mode": mode, "from": f or None, "to": t or None}
    return {"mode": "all"}


def _clean_def(d):
    """Keep only what the TNA engine understands, in a stable shape - checked against its own
    vocabulary, so a report can never save a column the page would refuse to run."""
    d = d or {}
    # The engine's catalogues grow with the extract (columns SRM adds are picked up at runtime),
    # so read them fresh before checking a definition against them.
    tna._sync_schema()
    gb = []
    for x in d.get("group_by") or []:
        c = str(x).strip().upper()
        if c in tna.ALL_DIMS and c not in gb:
            gb.append(c)
    if not gb:
        raise HTTPException(400, "Pick at least one Group by column")
    want = {str(m).strip().upper() for m in (d.get("measures") or [])}
    meas = [m for m in tna.MEASURE_KEYS if m in want]
    want = {str(s).strip().upper() for s in (d.get("stages") or [])}
    stages = [s for s in tna.STAGE_KEYS if s in want]
    want = {str(c).strip().upper() for c in (d.get("stage_cols") or [])}
    scols = [c for c in tna.STAGE_COLS if c in want]
    # The engine reads an EXPLICIT empty list as "none", so this is the one shape that would save a
    # sheet holding the grain and nothing else - refused here rather than on every open.
    if not meas and not (stages and scols):
        raise HTTPException(400, "Pick at least one measure, or a stage with a stage column")
    flt = {}
    for c, vals in (d.get("filters") or {}).items():
        cu = str(c).strip().upper()
        clean = [str(v) for v in (vals or []) if str(v).strip() != ""]
        if cu in tna.ALL_DIMS and clean:
            flt[cu] = clean
    conds = []
    for c in d.get("conditions") or []:
        field = str((c or {}).get("field") or "").strip().upper()
        op = str((c or {}).get("op") or ">").strip()
        raw = (c or {}).get("value")
        if not field or raw in (None, ""):
            continue
        if op not in tna._OPS:
            raise HTTPException(400, f"Unknown condition operator '{op}'")
        try:
            val = float(raw)
        except (TypeError, ValueError):
            raise HTTPException(400, f"The condition on {field} needs a number, got '{raw}'")
        tna._condition_expr(field)           # raises 400 for a field the engine cannot test
        conds.append({"field": field, "op": op, "value": val})
    basis = str(d.get("date_basis") or tna.DEFAULT_DATE_BASIS).strip().upper()
    if basis not in tna.DATE_BASES:
        basis = tna.DEFAULT_DATE_BASIS
    sort_col = str(d.get("sort_col") or "").strip() or None
    sort_dir = "desc" if str(d.get("sort_dir") or "").lower() == "desc" else "asc"
    return {"group_by": gb, "measures": meas, "stages": stages, "stage_cols": scols,
            "filters": flt, "conditions": conds,
            "search": str(d.get("search") or "").strip()[:200] or None,
            "date_basis": basis, "window": _window(d.get("window")),
            "sort_col": sort_col, "sort_dir": sort_dir}


def resolve(defn, today=None):
    """A definition as an sf_tna request body - the window turned into two dates, in IST.

    The ONE place that happens, so the page, the scheduler and anything else reading /defs agree on
    what "the last 30 days" was when they ran."""
    defn = defn or {}
    w = defn.get("window") or {"mode": "all"}
    today = today or datetime.now(_IST).date()
    frm = to = None
    if w.get("mode") == "relative":
        if w.get("from_off") is not None:
            frm = (today + timedelta(days=int(w["from_off"]))).isoformat()
        if w.get("to_off") is not None:
            to = (today + timedelta(days=int(w["to_off"]))).isoformat()
    elif w.get("mode") == "fixed":
        frm, to = w.get("from"), w.get("to")
    return {"group_by": defn.get("group_by") or None,
            "measures": defn.get("measures") or [],
            "stages": defn.get("stages") or [],
            "stage_cols": defn.get("stage_cols") or [],
            "filters": defn.get("filters") or None,
            "conditions": defn.get("conditions") or None,
            "search": defn.get("search") or None,
            "date_basis": defn.get("date_basis") or tna.DEFAULT_DATE_BASIS,
            "from_date": frm, "to_date": to,
            "sort_col": defn.get("sort_col"), "sort_dir": defn.get("sort_dir") or "asc"}


def _row(r):
    defn = json.loads(r[4]) if r[4] else {}
    return {"reportId": r[0], "slug": r[1], "name": r[2], "description": r[3],
            "definition": defn, "request": resolve(defn), "isShared": bool(r[5]),
            "showInSidebar": r[6] is not False, "createdBy": r[7], "createdAt": base._fmt_str(r[8]),
            "updatedAt": base._fmt_str(r[9])}


_COLS = "REPORT_ID, SLUG, NAME, DESCRIPTION, DEF_JSON, IS_SHARED, SHOW_IN_SIDEBAR, CREATED_BY, CREATED_AT, UPDATED_AT"


@router.get("/reports")
def tr_list(user: Optional[str] = None):
    conn = base._conn()
    try:
        cur = conn.cursor()
        _ensure(cur)
        cur.execute(f"SELECT {_COLS} FROM {DEF_TBL} WHERE IS_DELETED = FALSE "
                    f"AND (IS_SHARED = TRUE OR CREATED_BY IN ({_q(_who(user))}, 'unknown')) ORDER BY UPPER(NAME)")
        return {"reports": [_row(r) for r in cur.fetchall()]}
    finally:
        conn.close()


class SaveReq(BaseModel):
    report_id: Optional[str] = None
    name: str
    slug: Optional[str] = None
    description: Optional[str] = None
    definition: dict
    is_shared: bool = False
    show_in_sidebar: bool = True
    user: Optional[str] = None


@router.post("/reports")
def tr_save(req: SaveReq):
    name = str(req.name or "").strip()
    if not name:
        raise HTTPException(400, "Report name is required")
    slug = _slugify(req.slug or name)
    if not _SLUG_RE.match(slug):
        raise HTTPException(400, f"URL '{slug}' must be 2-61 of a-z, 0-9 and '-'")
    user = _who(req.user)
    defn = _clean_def(req.definition)
    conn = base._conn()
    try:
        cur = conn.cursor()
        _ensure(cur)
        cur.execute(f"SELECT REPORT_ID FROM {DEF_TBL} WHERE IS_DELETED = FALSE AND SLUG = {_q(slug)}")
        if [r[0] for r in cur.fetchall() if r[0] != req.report_id]:
            raise HTTPException(409, f"Another TNA report already uses the URL '{slug}'")
        dj = _q(json.dumps(defn))
        if req.report_id:
            cur.execute(f"SELECT CREATED_BY FROM {DEF_TBL} WHERE REPORT_ID = {_q(req.report_id)} AND IS_DELETED = FALSE")
            r = cur.fetchone()
            if not r:
                raise HTTPException(404, "Report not found")
            if not _may_edit(r[0], user):
                raise HTTPException(403, f"Only {r[0]} can edit this report - Duplicate it to make your own")
            cur.execute(f"""UPDATE {DEF_TBL} SET SLUG = {_q(slug)}, NAME = {_q(name)},
                               DESCRIPTION = {_q(req.description or '')}, DEF_JSON = PARSE_JSON({dj}),
                               IS_SHARED = {bool(req.is_shared)}, SHOW_IN_SIDEBAR = {bool(req.show_in_sidebar)},
                               UPDATED_BY = {_q(user)}, UPDATED_AT = {_now()}
                             WHERE REPORT_ID = {_q(req.report_id)}""")
            rid = req.report_id
        else:
            rid = uuid.uuid4().hex
            cur.execute(f"""INSERT INTO {DEF_TBL} (REPORT_ID, SLUG, NAME, DESCRIPTION, DEF_JSON, IS_SHARED,
                               SHOW_IN_SIDEBAR, CREATED_BY, CREATED_AT, UPDATED_BY, UPDATED_AT, IS_DELETED)
                            SELECT {_q(rid)}, {_q(slug)}, {_q(name)}, {_q(req.description or '')}, PARSE_JSON({dj}),
                                   {bool(req.is_shared)}, {bool(req.show_in_sidebar)}, {_q(user)}, {_now()},
                                   {_q(user)}, {_now()}, FALSE""")
        cur.execute(f"SELECT {_COLS} FROM {DEF_TBL} WHERE REPORT_ID = {_q(rid)}")
        return {"report": _row(cur.fetchone())}
    finally:
        conn.close()


@router.delete("/reports/{report_id}")
def tr_delete(report_id: str, user: Optional[str] = None):
    conn = base._conn()
    try:
        cur = conn.cursor()
        _ensure(cur)
        cur.execute(f"SELECT CREATED_BY FROM {DEF_TBL} WHERE REPORT_ID = {_q(report_id)} AND IS_DELETED = FALSE")
        r = cur.fetchone()
        if not r:
            raise HTTPException(404, "Report not found")
        if not _may_edit(r[0], _who(user)):
            raise HTTPException(403, f"Only {r[0]} can delete this report")
        cur.execute(f"UPDATE {DEF_TBL} SET IS_DELETED = TRUE, UPDATED_BY = {_q(_who(user))}, "
                    f"UPDATED_AT = {_now()} WHERE REPORT_ID = {_q(report_id)}")
        return {"ok": True}
    finally:
        conn.close()


@router.get("/defs")
def tr_defs(slugs: str = ""):
    """Name, definition and resolved request for a list of slugs, in the order asked, by URL rather
    than by owner - the Dump Scheduler's lookup at fire time (a schedule has no user). An unknown
    slug is absent."""
    want = [s.strip().lower() for s in str(slugs or "").split(",") if s.strip()][:100]
    if not want:
        return {"reports": []}
    conn = base._conn()
    try:
        cur = conn.cursor()
        _ensure(cur)
        cur.execute(f"SELECT {_COLS} FROM {DEF_TBL} WHERE IS_DELETED = FALSE "
                    f"AND SLUG IN ({', '.join(_q(s) for s in want)})")
        got = {r[1]: _row(r) for r in cur.fetchall()}
        return {"reports": [got[s] for s in want if s in got]}
    finally:
        conn.close()
