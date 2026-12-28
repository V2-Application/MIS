"""
Snowflake MIS — VARIANT ARTICLE PO PENDING REPORTS (mounted at /sf-var-po-pend-report).

Saved reports over the Variant Article PO Pending tab (sf_var_po_pend.py) - its own tab, its own
definitions table (BRONZE.MIS_VAR_PO_PEND_REPORT_DEF, created on first use), sharing nothing with the
PO Variant Reports. A report is a DEFINITION, never stored rows:

    group_by       the sheet's columns kept (sheet order) + master hierarchy extras (pick order)
    filters / conditions / search / sort
    window         {"mode": "all" | "relative" | "fixed", ...} - the To date (CM is its month)

"all" = today, so a report opened next month is next month's CM. Shared reports plus the caller's own
are listed; only the creator edits or deletes, and a delete is soft.
"""
import json
import logging
import re
import threading
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from . import sf_var_combined as base
from . import sf_var_po as po
from . import sf_var_po_pend as pend

logger = logging.getLogger(__name__)
router = APIRouter()

DEF_TBL = "V2RETAIL.BRONZE.MIS_VAR_PO_PEND_REPORT_DEF"
_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,60}$")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_IST = timezone(timedelta(hours=5, minutes=30))
WINDOW_MODES = ("all", "relative", "fixed")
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
    """Only what the PO Pending engine understands, checked against its own vocabulary."""
    d = d or {}
    gb = pend.clean_dims(d.get("group_by"))
    if not gb:
        raise HTTPException(400, "Keep at least one column")
    flt = {}
    for c, vals in (d.get("filters") or {}).items():
        cu = str(c).strip().upper()
        clean = [str(v) for v in (vals or []) if str(v).strip() != ""]
        if cu in pend.FILTER_DIMS and clean:
            flt[cu] = clean
    conds = []
    for c in d.get("conditions") or []:
        field = str((c or {}).get("field") or "").strip()
        op = str((c or {}).get("op") or ">").strip()
        raw = (c or {}).get("value")
        if not field or raw in (None, ""):
            continue
        if field not in pend.MEAS_SQL:
            raise HTTPException(400, f"'{field}' is not one of the sheet's numbers")
        if op not in po._OPS:
            raise HTTPException(400, f"Unknown condition operator '{op}'")
        try:
            val = float(raw)
        except (TypeError, ValueError):
            raise HTTPException(400, f"The condition on {field} needs a number, got '{raw}'")
        conds.append({"field": field, "op": op, "value": val})
    sort_col = str(d.get("sort_col") or "").strip() or None
    sort_dir = "desc" if str(d.get("sort_dir") or "").lower() == "desc" else "asc"
    # CM+k blocks kept (1..15). Absent = all fifteen, which is also what a def saved before the
    # month blocks existed gets.
    months = None if d.get("months") is None else pend.clean_months(d.get("months"))
    return {"group_by": gb, "filters": flt, "conditions": conds, "months": months,
            "search": str(d.get("search") or "").strip()[:200] or None,
            "window": _window(d.get("window")), "sort_col": sort_col, "sort_dir": sort_dir}


def resolve(defn, today=None):
    """A definition as an sf_var_po_pend request body - the To date resolved in IST, here only."""
    defn = defn or {}
    w = defn.get("window") or {"mode": "all"}
    today = today or datetime.now(_IST).date()
    to = None
    if w.get("mode") == "relative" and w.get("to_off") is not None:
        to = (today + timedelta(days=int(w["to_off"]))).isoformat()
    elif w.get("mode") == "fixed":
        to = w.get("to")
    return {"group_by": defn.get("group_by") or None,
            "filters": defn.get("filters") or None,
            "conditions": defn.get("conditions") or None,
            "months": defn.get("months"),
            "search": defn.get("search") or None,
            "to_date": to,
            "sort_col": defn.get("sort_col"), "sort_dir": defn.get("sort_dir") or "asc"}


# ── EVERY SAVED REPORT IS ALSO A SILVER VIEW: V2RETAIL.SILVER.VW_PO_PEND_<SLUG> ─────────────────
# The MIS / Inventory / Day Wise Trend pattern, on its own prefix so the MIS lineage clean-up (which
# owns VW_MIS_*) never touches these, and not VW_VAR_PO_PEND_* - a PO Variant slug 'pend-x' would
# collide with PO Pending's 'x'. The body is sf_var_po_pend._build's SQL for resolve()'s request -
# the same SQL the page runs, so the view cannot disagree with the report.
#
# THE DATES ARE LITERALS. sf_var_po_pend writes its CM anchor and the CM+k month blocks into the SQL
# as dates, so a view is "as at the day it was written". republish_daily() rewrites every view
# once a day (first list / defs call of the day, on a background thread), so a view is at most a
# day behind; a "fixed" window stays fixed, as it does in the app. Best effort throughout: the
# definition is the record, a view that fails to publish never fails a save.
VIEW_SCHEMA = "V2RETAIL.SILVER"
_republish = {"day": None}


def view_name(slug):
    return f"{VIEW_SCHEMA}.VW_PO_PEND_{re.sub(r'[^A-Z0-9]+', '_', str(slug).upper()).strip('_')}"


def _publish(cur, slug, defn):
    """(view name, None) or (None, the error)."""
    name = view_name(slug)
    try:
        req = pend.PendReq(**resolve(defn))
        cur.execute(f"CREATE OR REPLACE VIEW {name} COPY GRANTS AS {pend._build(req)[0]}")
        cur.execute(f"COMMENT ON VIEW {name} IS " + _q(
            f"Auto-published from BRONZE.MIS_VAR_PO_PEND_REPORT_DEF slug {slug}. Dates are fixed at the "
            f"last publish (rewritten daily). Edit the report in the app - do not ALTER this view."))
        return name, None
    except Exception as e:
        logger.warning("[var-po-pend-report] could not publish %s: %s", name, e)
        return None, str(getattr(e, "detail", None) or e)[:500]


def _drop_view(cur, slug):
    try:
        cur.execute(f"DROP VIEW IF EXISTS {view_name(slug)}")
    except Exception as e:
        logger.warning("[var-po-pend-report] could not drop %s: %s", view_name(slug), e)


def republish_daily():
    """Once a day per process, rewrite every live report's view on a background thread with its
    own connection - so the dates move on, and reports saved before views existed get one."""
    today = datetime.now(_IST).date().isoformat()
    if _republish["day"] == today:
        return
    _republish["day"] = today

    def run():
        conn = None
        try:
            conn = base._conn()
            cur = conn.cursor()
            _ensure(cur)
            cur.execute(f"SELECT SLUG, TO_VARCHAR(DEF_JSON) FROM {DEF_TBL} WHERE IS_DELETED = FALSE")
            res = [_publish(cur, slug, json.loads(dj) if dj else {})[1] for slug, dj in cur.fetchall()]
            logger.info("[var-po-pend-report] republished %d views (%d failed)", len(res),
                        sum(1 for e in res if e))
        except Exception as e:
            logger.warning("[var-po-pend-report] daily republish failed: %s", e)
        finally:
            if conn is not None:
                conn.close()
    threading.Thread(target=run, daemon=True).start()


def _row(r):
    defn = json.loads(r[4]) if r[4] else {}
    return {"reportId": r[0], "slug": r[1], "name": r[2], "description": r[3],
            "definition": defn, "request": resolve(defn), "isShared": bool(r[5]),
            "showInSidebar": r[6] is not False, "createdBy": r[7], "createdAt": base._fmt_str(r[8]),
            "updatedAt": base._fmt_str(r[9]), "viewName": view_name(r[1])}


_COLS = "REPORT_ID, SLUG, NAME, DESCRIPTION, DEF_JSON, IS_SHARED, SHOW_IN_SIDEBAR, CREATED_BY, CREATED_AT, UPDATED_AT"


@router.get("/reports")
def pr_list(user: Optional[str] = None):
    conn = base._conn()
    try:
        cur = conn.cursor()
        _ensure(cur)
        cur.execute(f"SELECT {_COLS} FROM {DEF_TBL} WHERE IS_DELETED = FALSE "
                    f"AND (IS_SHARED = TRUE OR CREATED_BY IN ({_q(_who(user))}, 'unknown')) ORDER BY UPPER(NAME)")
        out = {"reports": [_row(r) for r in cur.fetchall()]}
    finally:
        conn.close()
    republish_daily()
    return out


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
def pr_save(req: SaveReq):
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
            raise HTTPException(409, f"Another PO Pending report already uses the URL '{slug}'")
        dj = _q(json.dumps(defn))
        if req.report_id:
            cur.execute(f"SELECT CREATED_BY, SLUG FROM {DEF_TBL} WHERE REPORT_ID = {_q(req.report_id)} AND IS_DELETED = FALSE")
            r = cur.fetchone()
            if not r:
                raise HTTPException(404, "Report not found")
            old_slug = r[1]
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
            old_slug = None
            cur.execute(f"""INSERT INTO {DEF_TBL} (REPORT_ID, SLUG, NAME, DESCRIPTION, DEF_JSON, IS_SHARED,
                               SHOW_IN_SIDEBAR, CREATED_BY, CREATED_AT, UPDATED_BY, UPDATED_AT, IS_DELETED)
                            SELECT {_q(rid)}, {_q(slug)}, {_q(name)}, {_q(req.description or '')}, PARSE_JSON({dj}),
                                   {bool(req.is_shared)}, {bool(req.show_in_sidebar)}, {_q(user)}, {_now()},
                                   {_q(user)}, {_now()}, FALSE""")
        cur.execute(f"SELECT {_COLS} FROM {DEF_TBL} WHERE REPORT_ID = {_q(rid)}")
        row = _row(cur.fetchone())
        # The new view BEFORE dropping a renamed one, so a failed create leaves the old one standing.
        view, view_err = _publish(cur, slug, defn)
        if view and old_slug and old_slug != slug:
            _drop_view(cur, old_slug)
        return {"report": row, "view": view, "viewError": view_err}
    finally:
        conn.close()


@router.delete("/reports/{report_id}")
def pr_delete(report_id: str, user: Optional[str] = None):
    conn = base._conn()
    try:
        cur = conn.cursor()
        _ensure(cur)
        cur.execute(f"SELECT CREATED_BY, SLUG FROM {DEF_TBL} WHERE REPORT_ID = {_q(report_id)} AND IS_DELETED = FALSE")
        r = cur.fetchone()
        if not r:
            raise HTTPException(404, "Report not found")
        if not _may_edit(r[0], _who(user)):
            raise HTTPException(403, f"Only {r[0]} can delete this report")
        cur.execute(f"UPDATE {DEF_TBL} SET IS_DELETED = TRUE, UPDATED_BY = {_q(_who(user))}, "
                    f"UPDATED_AT = {_now()} WHERE REPORT_ID = {_q(report_id)}")
        _drop_view(cur, r[1])
        return {"ok": True}
    finally:
        conn.close()


@router.get("/defs")
def pr_defs(slugs: str = ""):
    """Definitions by URL, in the order asked - for a caller with no user (a scheduler)."""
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
    finally:
        conn.close()
    republish_daily()
    return {"reports": [got[s] for s in want if s in got]}
