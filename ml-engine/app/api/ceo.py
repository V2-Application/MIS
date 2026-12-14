"""MIS Command Center (/api/saleplan/ceo/*). Port of mis-service routes ceo.js + ceoExport.js.
The Ask assistant (ceoChat.js) is app/api/ceo_chat.py.

Every workbook is built here from the same /sf-ceo/* engine reads the page uses (now called
in-process), so an export can never disagree with the screen. Values are written as NUMBERS with
Excel formats (Rs Cr, %, bps, days) - never as pre-formatted text.
Permissions: reading = sfwg_mis_ceo:view; saving / deleting / actions / rebuild = :manage;
any download = :export.
"""
import io
import json
import re
from urllib.parse import urlencode

from fastapi import Depends, Request
from fastapi.responses import Response
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill

from .common import parallel
from .engine import call
from .http import ApiError
from .jsjson import JsJSONResponse, JsRouter
from .security import require_permission

router = JsRouter()
view = require_permission("sfwg_mis_ceo:view")
manage = require_permission("sfwg_mis_ceo:manage")
export_perm = require_permission("sfwg_mis_ceo:export")
# Role Management -> Command Center (03-Dec-2026): edit = change a saved report or an action's
# status / note, delete = delete a saved report. Creating stays on manage.
edit_perm = require_permission("sfwg_mis_ceo:edit")
delete_perm = require_permission("sfwg_mis_ceo:delete")

# Only the parameters the page sends travel on - the engine validates them again.
PARAMS = ["asof", "win", "cmp", "cohort", "zone", "reg", "state", "area", "store", "seg", "div", "sub", "mj",
          "samples", "by", "tile", "level", "limit", "status", "gen", "art", "rdc", "zone_retail", "oldnew", "color",
          "size", "fabric", "fit", "vendor", "mrp_band", "season", "range_seg", "yarn", "level2", "sort", "desc",
          "offset", "q"]


def _page_qs(query) -> str:
    p = {k: str(query.get(k)).strip() for k in PARAMS
         if query.get(k) is not None and str(query.get(k)).strip() != ""}
    return f"?{urlencode(p)}" if p else ""


def _qs(params: dict) -> str:
    """ceoExport.js qs(): every non-empty value, in the order given."""
    def s(v):
        if isinstance(v, bool):
            return "true" if v else "false"
        if isinstance(v, float) and v.is_integer():
            return str(int(v))
        return str(v)
    p = {k: s(v).strip() for k, v in (params or {}).items() if v is not None and s(v).strip() != ""}
    return f"?{urlencode(p)}" if p else ""


async def _body(request: Request):
    try:
        b = await request.json()
    except Exception:  # noqa: BLE001
        return {}
    return b if isinstance(b, dict) else {}


def _who(user):
    return user.get("username") or "unknown"


async def relay(method, path, body=None):
    """ceo.js relay(): the engine's JSON; a failure keeps its status with {error: detail|error|text}."""
    status, raw, _ = await call(method, path, body)
    text = raw.decode("utf-8", errors="replace")
    try:
        data = json.loads(text) if text else {}
    except ValueError:
        data = None
    if status >= 400:
        msg = (data and isinstance(data, dict) and (data.get("detail") or data.get("error"))) or text[:300] or f"HTTP {status}"
        return JsJSONResponse({"error": msg if isinstance(msg, str) else json.dumps(msg, separators=(",", ":"))},
                              status_code=status)
    if data is None:
        return JsJSONResponse({"error": f"ml-engine {path.split('?')[0]} answered with a body that is not JSON"},
                              status_code=502)
    return JsJSONResponse(data)


class _EngineError(Exception):
    def __init__(self, msg, status=502):
        super().__init__(msg)
        self.status = status


async def ml(pathname: str, params=None):
    """ceoExport.js ml(): GET /sf-ceo<path>, raising with the engine's detail on failure."""
    status, raw, _ = await call("GET", f"/sf-ceo{pathname}{_qs(params)}")
    text = raw.decode("utf-8", errors="replace")
    try:
        data = json.loads(text) if text else {}
    except ValueError:
        data = None
    if status >= 400:
        raise _EngineError((data and isinstance(data, dict) and (data.get("detail") or data.get("error"))) or text[:300],
                           status)
    return data


# ── page reads ───────────────────────────────────────────────────────────────
for _ep in ("pulse", "options", "kpis", "yesterday", "tieout", "drill", "why", "rows", "insights", "actions", "deep",
            "filter-options"):
    def _mk(ep):
        async def h(request: Request, user: dict = Depends(view)):
            return await relay("GET", f"/sf-ceo/{ep}{_page_qs(request.query_params)}")
        return h
    router.add_api_route(f"/{_ep}", _mk(_ep), methods=["GET"])


@router.get("/article/{art}")
async def article(art: str, request: Request, user: dict = Depends(view)):
    if not re.fullmatch(r"\d{6,20}", art):
        raise ApiError(400, "Invalid article number")
    return await relay("GET", f"/sf-ceo/article/{art}{_page_qs(request.query_params)}")


@router.get("/store/{st_cd}")
async def store(st_cd: str, request: Request, user: dict = Depends(view)):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,20}", st_cd):
        raise ApiError(400, "Invalid store code")
    return await relay("GET", f"/sf-ceo/store/{st_cd}{_page_qs(request.query_params)}")


# ── P3 Action Tracker + rebuild (the user is stamped from the session, never from the body) ──
@router.post("/actions")
async def actions_add(request: Request, user: dict = Depends(manage)):
    return await relay("POST", "/sf-ceo/actions", {**await _body(request), "user": _who(user)})


@router.post("/actions/{action_id}/update")
async def actions_update(action_id: str, request: Request, user: dict = Depends(edit_perm)):
    if not re.fullmatch(r"[0-9a-f-]{36}", action_id):
        raise ApiError(400, "Invalid action id")
    return await relay("POST", f"/sf-ceo/actions/{action_id}/update", {**await _body(request), "user": _who(user)})


@router.post("/rebuild")
async def rebuild(request: Request, user: dict = Depends(manage)):
    b = await _body(request)
    return await relay("POST", "/sf-ceo/rebuild", {"asof": b.get("asof") or None, "user": _who(user)})


# ── Operations band (08-Dec-2026): one card per MIS module the snapshot does not cover ──
# The engine builds every card; here each card is kept only when the user can open its page (one
# permission per page - the band must not show a module's numbers to someone Role Management keeps
# out of it), and the Dump Scheduler card is added: it is per-user (the jobs this user can see).
def _dump_card(user):
    from .dump_scheduler import _day_status
    res = _day_status(user, "1", None)
    if not isinstance(res, dict):
        raise RuntimeError("dump scheduler status unavailable")
    day = (res.get("days") or [None])[0]
    n = {"DONE": 0, "FAILED": 0, "RUNNING": 0, "NOT_RUN": 0, "OTHER": 0}
    for per in (res.get("status") or {}).values():
        cell = (per or {}).get(day)
        if not cell:
            continue
        st = str(cell.get("st") or "").upper()
        if not st:
            n["NOT_RUN" if cell.get("due") else "OTHER"] += 1
        elif st in ("RUNNING", "QUEUED"):
            n["RUNNING"] += 1
        elif st in n:
            n[st] += 1
        else:
            n["OTHER"] += 1
    total = sum(n.values())
    status = "alert" if n["FAILED"] else ("watch" if n["NOT_RUN"] else "ok")
    reason = (f"{n['FAILED']} dump job(s) failed today" if n["FAILED"] else
              f"{n['NOT_RUN']} job(s) due today have not run yet" if n["NOT_RUN"] else None)
    return {"headline": {"label": "Dump jobs finished today", "value": n["DONE"], "kind": "int",
                         "hint": f"of {total}"},
            "lines": [{"label": "Failed", "value": n["FAILED"], "kind": "int"},
                      {"label": "Running", "value": n["RUNNING"], "kind": "int"},
                      {"label": "Due, not run yet", "value": n["NOT_RUN"], "kind": "int"}],
            "status": status, "reason": reason, "asOf": day, "ok": True}


async def ops_for_user(user, refresh=False, perms=None):
    """The Operations band as `user` may see it: the engine's cards for pages they can open, plus their own
    Dump Scheduler card. Shared by the page (/ops) and the Ask assistant (get_operations), so both say the
    same thing. Raises _EngineError when the engine fails."""
    from starlette.concurrency import run_in_threadpool
    path = "/sf-ceo/ops" + ("?refresh=1" if refresh else "")
    status, raw, _ = await call("GET", path)
    text = raw.decode("utf-8", errors="replace")
    if status >= 400:
        raise _EngineError(text[:300] or f"HTTP {status}", status)
    data = json.loads(text or "{}")
    have = set(perms if perms is not None else (user.get("permissions") or []))
    # perm None = open to everyone who can open the page (Data health: 14-Dec owner, everyone sees it)
    cards = [c for c in data.get("cards") or [] if c.get("perm") is None or c.get("perm") in have]
    if "dump_sched:view" in have:
        meta = {"key": "dump", "title": "Dump scheduler", "group": "Dump Scheduler",
                "to": "/sf-dump-scheduler", "perm": "dump_sched:view"}
        try:
            cards.append({**meta, **(await run_in_threadpool(_dump_card, user))})
        except Exception as e:  # noqa: BLE001 - shown on the card
            cards.append({**meta, "ok": False, "status": "watch", "error": str(e).splitlines()[0][:240]})
    for c in cards:
        c.pop("perm", None)
    return {**data, "cards": cards}


@router.get("/ops")
async def ops(request: Request, user: dict = Depends(view)):
    refresh = (request.query_params.get("refresh") in ("1", "true")
               and "sfwg_mis_ceo:manage" in (user.get("permissions") or []))
    try:
        return JsJSONResponse(await ops_for_user(user, refresh))
    except _EngineError as e:
        return JsJSONResponse({"error": str(e)}, status_code=e.status)


# ── workbook helpers (shared with the Ask assistant so a chat export looks like a page export) ──
NODE_KEYS = ["zone", "reg", "area", "state", "store", "seg", "div", "sub", "mj"]
DEEP_KEYS = ["gen", "art", "rdc", "zone_retail", "oldnew", "color", "size", "fabric", "yarn", "fit", "vendor",
             "mrp_band", "season", "range_seg"]
FIELD = {
    "saleV": ["Net sale (Rs Cr)", "cr"], "saleQ": ["Net sale qty", "int"], "cmpV": ["Compare sale (Rs Cr)", "cr"],
    "deltaV": ["Change (Rs Cr)", "cr"], "growth": ["Growth", "pct"], "lflGrowth": ["LFL growth", "pct"],
    "planAch": ["Sale vs plan", "pct"], "gmPct": ["GM %", "pct"], "gmBps": ["GM change (bps)", "int"],
    "discPct": ["Discount %", "pct"], "discBps": ["Discount change (bps)", "int"], "psf": ["Sale / sq ft / month (Rs)", "int"],
    "cover": ["Stock cover (days)", "int"], "stkV": ["Store stock (Rs Cr)", "cr"], "excessV": ["Excess stock (Rs Cr)", "cr"],
    "nosaleV": ["No-sale stock (Rs Cr)", "cr"], "stores": ["Stores traded", "int"], "share": ["Share of parent", "pct"],
    "stockGapV": ["Plan gap - stock short (Rs Cr)", "cr"], "demandGapV": ["Plan gap - demand (Rs Cr)", "cr"],
    "stkQ": ["Store stock qty", "int"], "sellThru": ["Sell-through", "pct"], "ros": ["Rate of sale (units/store/day)", "int"],
    "storesSelling": ["Stores selling", "int"], "storesStocked": ["Stores stocked", "int"], "variants": ["Variants", "int"],
    "ageDays": ["Days since first GRC", "int"],
    "qtyGrowth": ["Qty growth", "pct"], "grossV": ["Gross sale (Rs Cr)", "cr"], "asp": ["Avg selling price (Rs)", "int"],
    "l30SaleV": ["Last 30 days sale (Rs Cr)", "cr"], "gmV": ["GM value (Rs Cr)", "cr"], "discV": ["Discount value (Rs Cr)", "cr"],
    "stkLwV": ["Stock last week (Rs Cr)", "cr"], "stkWow": ["Stock change vs LW", "pct"], "stkMoV": ["Stock at month start (Rs Cr)", "cr"],
    "stkMtd": ["Stock change MTD", "pct"], "excessQ": ["Excess stock qty", "int"], "excessShare": ["Excess % of stock", "pct"],
    "nosaleShare": ["No-sale % of stock", "pct"], "planV": ["Plan sale (Rs Cr)", "cr"], "planQ": ["Plan qty", "int"],
    "planQtyAch": ["Qty vs plan", "pct"], "planGapV": ["Plan gap - total (Rs Cr)", "cr"],
    "openPoV": ["Open PO (Rs Cr)", "cr"], "openPoQ": ["Open PO qty", "int"], "overdueV": ["Overdue PO (Rs Cr)", "cr"],
    "dueCmV": ["PO due this month (Rs Cr)", "cr"], "dueNmV": ["PO due next month (Rs Cr)", "cr"], "nPo": ["Open POs (count)", "int"],
    "poCover": ["Open PO cover (days)", "int"], "areaSqft": ["Carpet area (sq ft)", "int"], "fixtures": ["Fixtures", "int"],
    "perFixture": ["Sale / fixture / month (Rs)", "int"], "storesTotal": ["Active stores", "int"],
}
DEEP_EXPORT_CAP = 50000
DEEP_FIELDS = ["saleV", "saleQ", "growth", "lflGrowth", "gmPct", "gmBps", "discPct", "sellThru", "ros",
               "storesSelling", "storesStocked", "stkV", "stkQ", "cover", "ageDays", "share"]
DEFAULT_FIELDS = ["saleV", "growth", "lflGrowth", "planAch", "gmPct", "gmBps", "discPct", "cover", "excessV", "share"]
LEVEL_WORD = {"ZONE": "Zone", "REG": "Region", "AREA": "Area", "STATE": "State", "STORE": "Store", "SEG": "Segment",
              "DIV": "Division", "SUB_DIV": "Sub-division", "MAJ_CAT": "Category", "RDC": "RDC",
              "ZONE_RETAIL": "Retail zone", "OLD_NEW": "Old / new store", "GEN_ART": "Style", "VARIANT": "Variant",
              "COLOR": "Colour", "SIZE": "Size", "FABRIC": "Weave (WVE)", "YARN": "Yarn (YRN)", "FIT": "Fit",
              "VENDOR": "Vendor", "MRP_BAND": "MRP band", "SEASON": "Season", "RANGE_SEG": "Range segment"}
NAVY = "FF10264F"
_HDR_FONT = Font(bold=True, color="FFFFFFFF")
_HDR_FILL = PatternFill("solid", fgColor=NAVY)
_ALT_FILL = PatternFill("solid", fgColor="FFF2F5FA")


def pick(src):
    return {k: (src or {}).get(k) or None for k in NODE_KEYS}


def pick_deep(src):
    return {**pick(src), **{k: (src or {}).get(k) or None for k in DEEP_KEYS}}


def scope_text(s):
    parts = [f"{k}={str(s[k]).split('|')[-1]}" for k in [*NODE_KEYS, *DEEP_KEYS] if (s or {}).get(k)]
    return ", ".join(parts) or "Company"


def header(ws, title, sub):
    ws["A1"] = title
    ws["A1"].font = Font(bold=True, size=14, color=NAVY)
    ws["A2"] = sub
    ws["A2"].font = Font(size=10, color="FF595959")


def _num(v):
    """numCell's Number(v): JS rules ('' and '  ' -> 0, '0x1A' -> 26, '1_000' -> NaN), NaN -> None."""
    from .jscompat import UNDEF, to_number
    if v is None or v is UNDEF:
        return None
    f = to_number(v)
    return None if f != f else float(f)


def num_cell(cell, v, kind):
    f = _num(v)
    if f is None:
        cell.value = None
        return
    if kind == "cr":
        cell.value, cell.number_format = f / 1e7, "#,##0.00"
    elif kind == "pct":
        cell.value, cell.number_format = f, "0.0%"
    else:
        cell.value, cell.number_format = f, "#,##0"


def table(ws, start_row, cols, rows):
    for i, c in enumerate(cols):
        cell = ws.cell(row=start_row, column=i + 1, value=c.get("label"))
        cell.font, cell.fill = _HDR_FONT, _HDR_FILL
        cell.alignment = Alignment(vertical="center", wrap_text=True, horizontal="right" if i else "left")
        letter = cell.column_letter
        cur = ws.column_dimensions[letter].width if letter in ws.column_dimensions and ws.column_dimensions[letter].customWidth else 0
        ws.column_dimensions[letter].width = max(cur or 0, c.get("width") or (14 if i else 30))
    ws.row_dimensions[start_row].height = 30
    for ri, r in enumerate(rows):
        for i, c in enumerate(cols):
            cell = ws.cell(row=start_row + 1 + ri, column=i + 1)
            v = c["get"](r) if callable(c.get("get")) else (r or {}).get(c.get("key"))
            if c.get("kind"):
                num_cell(cell, v, c["kind"])
            else:
                cell.value = v
            if ri % 2:
                cell.fill = _ALT_FILL
    ws.freeze_panes = ws.cell(row=start_row + 1, column=2)
    ws.auto_filter.ref = f"A{start_row}:{ws.cell(row=start_row + len(rows), column=len(cols)).coordinate}"
    return start_row + len(rows) + 1


def field_cols(fields):
    return [{"key": f, "label": FIELD[f][0], "kind": FIELD[f][1]} for f in (fields or []) if f in FIELD]


def sort_rows(rows, by, desc):
    """Array.sort with the Node comparator: nulls last, numeric otherwise (stable)."""
    import functools

    def cmp(a, b):
        x, y = a.get(by), b.get(by)
        if x is None:
            return 1
        if y is None:
            return -1
        d = (y - x) if desc else (x - y)
        return -1 if d < 0 else 1 if d > 0 else 0
    return sorted(rows, key=functools.cmp_to_key(cmp))


def safe_sheet_name(wb, name):
    base = re.sub(r"[\\/*?:\[\]]", " ", str(name or "Sheet"))[:28].strip() or "Sheet"
    n, i = base, 1
    while n in wb.sheetnames:
        i += 1
        n = f"{base[:25]} {i}"
    return n


def workbook_response(wb, file_name):
    buf = io.BytesIO()
    wb.save(buf)
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", file_name)
    return Response(buf.getvalue(), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": f'attachment; filename="{safe}"'})


def new_workbook():
    wb = Workbook()
    wb.remove(wb.active)
    wb.properties.creator = "MIS Command Center"
    return wb


SNAP_LEVELS = ["ZONE", "REG", "AREA", "STATE", "STORE", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"]


async def run_report(defn, override_scope, asof):
    scope = pick_deep(override_scope) if defn.get("followFilters") and override_scope else pick_deep(defn.get("scope"))
    level = defn.get("level")
    deep = (level not in SNAP_LEVELS or any(scope[k] for k in DEEP_KEYS)
            or (scope.get("store") and level not in ("SEG", "DIV")))
    if deep:
        d = await ml("/deep", {"asof": asof, "level": level, "win": defn.get("win"), "cmp": defn.get("cmp"),
                               "cohort": defn.get("cohort"), **scope, "sort": defn.get("sortBy") or "saleV",
                               "desc": 0 if defn.get("descending") is False else 1,
                               "limit": defn["topN"] if (defn.get("topN") or 0) > 0 else 5000})
        return {**d, "childLevel": d.get("level"), "scope": scope}
    d = await ml("/rows", {"asof": asof, "level": level, "win": defn.get("win"), "cmp": defn.get("cmp"),
                           "cohort": defn.get("cohort"), **scope})
    rows = sort_rows(d.get("rows") or [], defn.get("sortBy") or "saleV", defn.get("descending") is not False)
    if (defn.get("topN") or 0) > 0:
        rows = rows[:defn["topN"]]
    return {**d, "rows": rows, "scope": scope}


async def _relay_fn(fn):
    try:
        return JsJSONResponse(await fn())
    except _EngineError as e:
        return JsJSONResponse({"error": str(e)}, status_code=e.status or 502)
    except ApiError:
        raise


# ── My Reports ───────────────────────────────────────────────────────────────
@router.get("/views")
async def views_list(user: dict = Depends(view)):
    return await _relay_fn(lambda: ml("/views", {"user": _who(user)}))


@router.post("/views")
async def views_save(request: Request, user: dict = Depends(view)):
    body = await _body(request)
    need = "sfwg_mis_ceo:edit" if isinstance(body, dict) and body.get("id") else "sfwg_mis_ceo:manage"
    if need not in (user.get("permissions") or []):
        raise ApiError(403, {"error": "Insufficient permissions", "required": need})

    async def fn():
        status, raw, _ = await call("POST", "/sf-ceo/views", {**body, "user": _who(user)})
        data = json.loads(raw.decode() or "{}")
        if status >= 400:
            raise _EngineError(data.get("detail") or data.get("error") or f"HTTP {status}", status)
        return data
    return await _relay_fn(fn)


@router.delete("/views/{view_id}")
async def views_delete(view_id: str, user: dict = Depends(delete_perm)):
    async def fn():
        if not re.fullmatch(r"[0-9a-f-]{36}", view_id):
            raise _EngineError("Invalid report id", 400)
        status, raw, _ = await call("DELETE", f"/sf-ceo/views/{view_id}{_qs({'user': _who(user)})}")
        data = json.loads(raw.decode() or "{}")
        if status >= 400:
            raise _EngineError(data.get("detail") or data.get("error") or f"HTTP {status}", status)
        return data
    return await _relay_fn(fn)


@router.post("/report/run")
async def report_run(request: Request, user: dict = Depends(view)):
    async def fn():
        b = await _body(request)
        defn = b.get("def")
        if not defn or not defn.get("level"):
            raise _EngineError("Report definition missing", 400)
        return await run_report(defn, b.get("filters"), b.get("asof"))
    return await _relay_fn(fn)


# ── exports ──────────────────────────────────────────────────────────────────
_ACTION_COLS = [
    {"key": "title", "label": "Action", "width": 46}, {"key": "ownerRole", "label": "Owner", "width": 16},
    {"key": "ownerName", "label": "Person", "width": 16}, {"key": "due", "label": "Due", "width": 12},
    {"key": "status", "label": "Status", "width": 13},
    {"get": lambda a: "OVERDUE" if a.get("overdue") else "", "label": "Overdue", "width": 10},
    {"key": "scopeLabel", "label": "Scope", "width": 22},
]


def _total_col():
    return {"get": lambda _r: "Total", "label": ""}


@router.post("/export/table")
async def export_table(request: Request, user: dict = Depends(export_perm)):
    b = await _body(request)
    kind, params, fields, defn, title = b.get("kind"), b.get("params") or {}, b.get("fields"), b.get("def"), b.get("title")
    try:
        wb = new_workbook()
        asof = params.get("asof")
        if kind == "actions":
            d = await ml("/actions", {"status": params.get("status") or "all", "asof": asof})
            asof = d.get("asOf")
            ws = wb.create_sheet("Action Tracker")
            header(ws, "Action Tracker", f"Data as of {asof} (D-1) · {d['counts']['open']} open, {d['counts']['overdue']} overdue")
            table(ws, 4, [*_ACTION_COLS, {"key": "metric", "label": "KPI", "width": 14},
                          {"key": "baseValue", "label": "KPI when raised", "kind": "int", "width": 16},
                          {"key": "nowValue", "label": "KPI now", "kind": "int", "width": 16},
                          {"key": "createdBy", "label": "Raised by", "width": 14},
                          {"key": "createdAt", "label": "Raised at", "width": 20},
                          {"key": "notes", "label": "Notes", "width": 60}], d.get("actions") or [])
        elif kind == "report":
            r = await run_report(defn or {}, params, asof)
            asof = r.get("asOf")
            ws = wb.create_sheet(safe_sheet_name(wb, title or "Report"))
            header(ws, title or "Report", f"{LEVEL_WORD.get(r.get('level'))} · {r.get('win')} {r.get('cmpLabel')} · "
                                          f"{r.get('cohort')} stores · {scope_text(r['scope'])} · data as of {asof} (D-1)")
            cols = field_cols((defn or {}).get("fields") or DEFAULT_FIELDS)
            end = table(ws, 4, [{"key": "label", "label": LEVEL_WORD.get(r.get("level"))}, *cols], r.get("rows") or [])
            if r.get("total"):
                table(ws, end + 1, [_total_col(), *cols], [r["total"]])
        elif kind == "deep":
            q = {**pick(params), **{k: params.get(k) or None for k in DEEP_KEYS}, "level": params.get("level"),
                 "asof": asof, "win": params.get("win"), "cmp": params.get("cmp"), "cohort": params.get("cohort"),
                 "sort": params.get("sort") or "saleV", "desc": 0 if params.get("desc") in (0, "0") else 1,
                 "q": params.get("q") or None}
            d = await ml("/deep", {**q, "limit": DEEP_EXPORT_CAP, "offset": 0, "bulk": 1})
            rows = d.get("rows") or []
            asof = d.get("asOf")
            word = LEVEL_WORD.get(d.get("level")) or d.get("level") or "level"
            ws = wb.create_sheet(safe_sheet_name(wb, f"By {word}"))
            deep_scope = ", ".join(f"{k}={params[k]}" for k in DEEP_KEYS if params.get(k))
            more = ""
            if (d.get("rowCount") or 0) > len(rows):
                more = f" · top {len(rows):,} of {d['rowCount']:,} rows - narrow the scope for the rest"
            header(ws, title or f"Breakdown by {word.lower()}",
                   f"{scope_text(params)}{', ' + deep_scope if deep_scope else ''} · {d.get('win')} {d.get('cmpLabel')} · "
                   f"{d.get('cohort')} stores · data as of {asof} (D-1)" + _indian(more))
            cols = field_cols(fields if fields else DEEP_FIELDS)
            end = table(ws, 4, [{"key": "label", "label": word}, *cols], rows)
            if d.get("total"):
                table(ws, end + 1, [_total_col(), *cols], [d["total"]])
        else:
            d = await ml("/drill", {**pick(params), "by": params.get("by") or "geo", "asof": asof, "win": params.get("win"),
                                    "cmp": params.get("cmp"), "cohort": params.get("cohort")})
            asof = d.get("asOf")
            word = LEVEL_WORD.get(d.get("childLevel")) or ""
            ws = wb.create_sheet(safe_sheet_name(wb, f"By {LEVEL_WORD.get(d.get('childLevel')) or 'level'}"))
            header(ws, title or f"Breakdown by {word.lower()}",
                   f"{scope_text(params)} · {d.get('win')} {d.get('cmpLabel')} · {d.get('cohort')} stores · data as of {asof} (D-1)")
            cols = field_cols(fields if fields else DEFAULT_FIELDS)
            end = table(ws, 4, [{"key": "label", "label": word}, *cols], d.get("rows") or [])
            if d.get("total"):
                table(ws, end + 1, [_total_col(), *cols], [d["total"]])
        return workbook_response(wb, f"{title or kind or 'export'}_{asof or 'latest'}.xlsx")
    except _EngineError as e:
        return JsJSONResponse({"error": str(e)}, status_code=e.status or 500)
    except Exception as e:  # noqa: BLE001
        return JsJSONResponse({"error": str(e)}, status_code=500)


def _jsdiv(obj, key):
    """obj.key / 1e7 with JS semantics: null -> 0, missing -> NaN (written as an empty cell)."""
    if key not in obj:
        return None
    return 0 if obj[key] is None else obj[key] / 1e7


def _indian(s: str) -> str:
    """toLocaleString('en-IN') grouping (12,34,567) for the numbers in the 'top N of M' note."""
    def grp(m):
        n = m.group(0).replace(",", "")
        if len(n) <= 3:
            return n
        head, tail = n[:-3], n[-3:]
        head = re.sub(r"(\d)(?=(\d{2})+$)", r"\1,", head)
        return f"{head},{tail}"
    return re.sub(r"\d[\d,]*", grp, s)


@router.get("/export/boardpack")
async def boardpack(request: Request, user: dict = Depends(export_perm)):
    p = request.query_params
    node = pick(p)
    base = {**node, "win": p.get("win") or "MTD", "cmp": p.get("cmp") or "LYSP", "cohort": p.get("cohort") or "ALL"}
    try:
        pulse = await ml("/pulse", {})
        asof = p.get("asof") or pulse.get("latest")

        async def views_or_empty():
            try:
                return await ml("/views", {"user": _who(user)})
            except Exception:  # noqa: BLE001 - no reports must not sink the pack
                return {"views": []}
        import asyncio
        kpis, yday, ins, acts, views = await asyncio.gather(
            ml("/kpis", {**base, "asof": asof}), ml("/yesterday", {**node, "asof": asof}),
            ml("/insights", {**node, "asof": asof, "win": base["win"], "cmp": base["cmp"]}),
            ml("/actions", {"status": "open", "asof": asof}), views_or_empty())
        wb = new_workbook()
        sub = f"{scope_text(node)} · {base['win']} vs {base['cmp']} · {base['cohort']} stores · data as of {asof} (D-1)"

        # 1. Summary
        s = wb.create_sheet("Summary")
        header(s, "Command Center - Board Pack", sub)
        tiles = kpis.get("tiles") or []

        def tile_kind(t):
            return "cr" if t.get("unit") == "inr" else "pct" if t.get("unit") == "pct" else "int"

        def delta_kind(t):
            return "pct" if t.get("deltaUnit") in ("pct", "pp") else "int"
        r = table(s, 4, [
            {"key": "label", "label": "KPI", "width": 26}, {"get": lambda t: t.get("value"), "label": "Value", "kind": "int"},
            {"key": "cmpLabel", "label": "Compared with", "width": 30},
            {"get": lambda t: t.get("delta"), "label": "Change", "kind": "int"},
            {"get": lambda t: t.get("na") or ((t.get("driver") or {}).get("label") or ""), "label": "Note / biggest driver", "width": 44},
        ], tiles)
        for i, t in enumerate(tiles):       # per-row formats: each KPI has its own unit
            num_cell(s.cell(row=5 + i, column=2), t.get("value"), tile_kind(t))
            if t.get("delta") is not None:
                num_cell(s.cell(row=5 + i, column=4), t["delta"], delta_kind(t))
        if yday:
            r += 1
            s[f"A{r}"] = f"Yesterday ({yday.get('asOf')})"
            s[f"A{r}"].font = Font(bold=True, color=NAVY)
            day, mon = yday.get("day") or {}, yday.get("month") or {}
            table(s, r + 1, [{"key": "k", "label": "Measure", "width": 26}, {"key": "v", "label": "Value", "kind": "int"}], [
                {"k": "Net sale (Rs Cr)", "v": _jsdiv(day, "saleV")},
                {"k": "vs LYSP", "v": day.get("vsLysp")}, {"k": "vs same weekday last week", "v": day.get("vsLw")},
                {"k": "Of day plan", "v": day.get("vsPlan")},
                {"k": "MTD sale (Rs Cr)", "v": _jsdiv(mon, "mtdV")},
                {"k": "MTD vs plan", "v": mon.get("achievement")},
                {"k": "Projected month-end (Rs Cr)", "v": (mon.get("projectedV") or 0) / 1e7},
                {"k": "Projected vs month plan", "v": mon.get("projectedVsPlan")},
            ])
            for k in (2, 3, 4, 6, 8):
                s.cell(row=r + 1 + k, column=2).number_format = "0.0%"
            for k in (1, 5, 7):
                s.cell(row=r + 1 + k, column=2).number_format = "#,##0.00"
        # 2. Insights
        si = wb.create_sheet("Insights")
        header(si, "Insights & suggested actions", sub)
        table(si, 4, [
            {"key": "severity", "label": "Severity", "width": 10}, {"key": "lens", "label": "Lens", "width": 12},
            {"key": "title", "label": "Finding", "width": 52}, {"key": "detail", "label": "Detail", "width": 70},
            {"key": "impactV", "label": "Impact (Rs Cr)", "kind": "cr"},
            {"get": lambda i: (i.get("action") or {}).get("title"), "label": "Suggested action", "width": 44},
            {"get": lambda i: (i.get("action") or {}).get("owner"), "label": "Owner", "width": 16},
            {"get": lambda i: f"Assigned ({i['assigned'].get('status')})" if i.get("assigned") else "", "label": "Tracked", "width": 18},
        ], ins.get("insights") or [])
        # 3. Actions
        sa = wb.create_sheet("Actions")
        header(sa, "Open actions", f"{acts['counts']['open']} open · {acts['counts']['overdue']} overdue · as of {asof}")
        table(sa, 4, _ACTION_COLS, acts.get("actions") or [])
        # 4/5. Regions and divisions for the scope (where the snapshot carries them)
        for level, name in (("REG", "Regions"), ("DIV", "Divisions")):
            try:
                d = await ml("/rows", {"asof": asof, "level": level, **base})
                w = wb.create_sheet(name)
                header(w, f"By {re.sub('s$', '', name.lower())}", sub)
                end = table(w, 4, [{"key": "label", "label": LEVEL_WORD[level]}, *field_cols(DEFAULT_FIELDS)],
                            sort_rows(d.get("rows") or [], "saleV", True))
                if d.get("total"):
                    table(w, end + 1, [_total_col(), *field_cols(DEFAULT_FIELDS)], [d["total"]])
            except Exception:  # noqa: BLE001 - a scope below this level has no regions: skip the sheet
                pass
        # 6. Saved reports
        for v in views.get("views") or []:
            try:
                rr = await run_report(v.get("def") or {}, node, asof)
                w = wb.create_sheet(safe_sheet_name(wb, v.get("name")))
                header(w, v.get("name"), f"{LEVEL_WORD.get(rr.get('level'))} · {rr.get('win')} {rr.get('cmpLabel')} · "
                                         f"{scope_text(rr['scope'])} · as of {asof}{' · shared' if v.get('shared') else ''}")
                table(w, 4, [{"key": "label", "label": LEVEL_WORD.get(rr.get("level"))}, *field_cols((v.get("def") or {}).get("fields"))],
                      rr.get("rows") or [])
            except Exception as e:  # noqa: BLE001
                w = wb.create_sheet(safe_sheet_name(wb, v.get("name")))
                header(w, v.get("name"), f"Could not run: {e}")
        return workbook_response(wb, f"Board_Pack_{asof}.xlsx")
    except _EngineError as e:
        return JsJSONResponse({"error": str(e)}, status_code=e.status or 500)
    except Exception as e:  # noqa: BLE001
        return JsJSONResponse({"error": str(e)}, status_code=500)
