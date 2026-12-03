"""/api/saleplan/* pass-throughs to the MIS report engines. Port of the 82 _proxyDatav2 routes of
mis-service/src/routes/saleplan.js. Every route needs a signed-in user (router.use(requireAuth));
the SCM custom-view routes also need sfwg_mis_scm:manage.

Each entry below is: METHOD, API path, engine path (with {param} placeholders), and how the body /
query is built - one line per Node route, so the two can be read side by side.
"""
from urllib.parse import quote

from fastapi import Depends, Request

from .engine import proxy
from .http import ApiError
from .jsjson import JsRouter
from .security import has_permission, require_any, require_auth, require_permission


def _need(user: dict, perm: str) -> None:
    """In-handler check, for a switch that depends on the request (a refresh flag, an existing id)."""
    if not has_permission(user, perm):
        raise ApiError(403, {"error": "Insufficient permissions", "required": perm})


def _need_save(user: dict, module: str, existing) -> None:
    """Saving a NEW definition is the page's `manage`; saving changes to an EXISTING one its `edit`."""
    _need(user, f"{module}:{'edit' if existing else 'manage'}")

router = JsRouter()
BIN_SLUG = "bin-wise"


def _enc(v) -> str:
    """encodeURIComponent."""
    return quote(str(v), safe="-_.!~*'()")


def _rf(req: Request) -> str:
    r = str(req.query_params.get("refresh"))
    return "1" if r in ("1", "true") else "0"


def _user(user) -> str:
    """The OWNER of anything saved through this proxy: always the signed-in user from the token.
    A `user` the browser sends (?user= / body.user) is ignored (security review 03-Dec-2026): it
    let anyone list, overwrite or delete another person's saved reports by naming them."""
    return user.get("username") or "unknown"


def _int_clamp(v, default, lo, hi):
    from .common import parse_int
    n = parse_int(v) or default
    return max(lo, min(n, hi))


async def _body(request: Request):
    try:
        b = await request.json()
    except Exception:  # noqa: BLE001 - express.json() leaves req.body {} on no body
        return {}
    return b


# ── simple: same method, body passed through as-is (or none for GET) ──────────
_SIMPLE = [
    ("GET", "/sf-gandola-params", "/sf-gandola/params"),
    ("GET", "/sf-gandola-report-split-levels", "/sf-gandola/report-split-levels"),
    ("GET", "/sf-bin-params", "/sf-bin-report/params"),
    ("POST", "/sf-bin-result", "/sf-bin-report/result"),
    ("POST", "/sf-bin-values", "/sf-bin-report/values"),
    ("POST", "/sf-prod-master-result", "/sf-prod-master/result"),
    ("POST", "/sf-vert-inv-art-result", "/sf-vert-inv-art/result"),
    ("POST", "/sf-vert-inv-art-values", "/sf-vert-inv-art/values"),
    ("POST", "/sf-inv-dash-data", "/sf-inv-dash/data"),
    ("GET", "/sf-inv-report-catalogue", "/sf-inv-report/catalogue"),
    ("POST", "/sf-inv-report-values", "/sf-inv-report/values"),
    ("POST", "/sf-inv-report-col-values", "/sf-inv-report/col-values"),
    ("POST", "/sf-inv-report-run", "/sf-inv-report/run"),
    ("GET", "/sf-day-trend-params", "/sf-day-trend/params"),
    ("POST", "/sf-day-trend-result", "/sf-day-trend/result"),
    ("POST", "/sf-day-trend-values", "/sf-day-trend/values"),
    ("POST", "/sf-var-po-result", "/sf-var-po/result"),
    ("POST", "/sf-var-po-values", "/sf-var-po/values"),
    ("POST", "/sf-var-po-load", "/sf-var-po/load"),
    ("POST", "/sf-var-po-pend-result", "/sf-var-po-pend/result"),
    ("POST", "/sf-var-po-pend-values", "/sf-var-po-pend/values"),
    ("POST", "/sf-tna-result", "/sf-tna/result"),
    # Allocation Reports (sf_alloc_report.py) - BRONZE.ARS_ST_GEN_CLR, latest session.
    ("GET", "/sf-alloc-report-params", "/sf-alloc-report/params"),
    ("POST", "/sf-alloc-report-result", "/sf-alloc-report/result"),
    ("POST", "/sf-alloc-report-values", "/sf-alloc-report/values"),
    ("POST", "/sf-tna-values", "/sf-tna/values"),
    ("GET", "/sf-scm-reports", "/sf-scm/reports"),
    ("POST", "/sf-scm-result", "/sf-scm/result"),
    ("POST", "/sf-scm-values", "/sf-scm/values"),
    ("GET", "/sf-mis-lineage", "/sf-mis-lineage/objects"),
    ("POST", "/sf-var-kpi-result", "/sf-var-combined/result"),
    ("POST", "/sf-var-kpi-totals", "/sf-var-combined/totals"),
    ("POST", "/sf-var-kpi-summary", "/sf-var-combined/summary"),
    ("POST", "/sf-var-kpi-load", "/sf-var-combined/load"),
    ("POST", "/sf-var-kpi-store-load", "/sf-var-combined/kpi-load"),
    ("GET", "/sf-mis-catalogue", "/sf-mis-report/catalogue"),
    ("POST", "/sf-mis-values", "/sf-mis-report/values"),
    ("POST", "/sf-mis-master-values", "/sf-mis-report/master-values"),
    ("POST", "/sf-mis-run", "/sf-mis-report/run"),
    ("GET", "/sf-mis-trend-catalogue", "/sf-mis-trend/catalogue"),
    ("POST", "/sf-mis-trend-values", "/sf-mis-trend/values"),
]


# Pass-throughs that WRITE production data (DELETE + INSERT of day-wise facts, a PO reload) need a
# permission, not just a sign-in (VAPT 03-Dec-2026). The rest of _SIMPLE are reads.
_SIMPLE_PERM = {
    "/sf-var-po-load": "sfwg_mis_var_po:sync",
    "/sf-var-kpi-load": "sfwg_mis_var_kpi:manage",
    "/sf-var-kpi-store-load": "sfwg_mis_var_kpi:manage",
}


def _simple(method, engine_path, perm=None):
    guard = require_permission(perm) if perm else require_auth
    if method == "GET":
        async def h(user: dict = Depends(guard)):
            return await proxy(engine_path)
    else:
        async def h(request: Request, user: dict = Depends(guard)):
            return await proxy(engine_path, method, await _body(request))
    return h


@router.post("/sf-mis-trend-run")
async def mis_trend_run(request: Request, user: dict = Depends(require_auth)):
    b = await _body(request)
    b = b if isinstance(b, dict) else {}
    if b.get("refresh"):   # Refresh from SAP = the Sale / Stock Trend page's Sync switch
        _need(user, f"sfwg_mis_{'stock' if str(b.get('kind') or '').lower() == 'stock' else 'sale'}_trend:sync")
    return await proxy("/sf-mis-trend/run", "POST", b)


for _m, _p, _e in _SIMPLE:
    router.add_api_route(_p, _simple(_m, _e, _SIMPLE_PERM.get(_p)), methods=[_m])

# ── refresh flag only: ?refresh=1|true -> refresh=1 ───────────────────────────
for _p, _e in (("/sf-prod-master-params", "/sf-prod-master/params"), ("/sf-var-po-params", "/sf-var-po/params"),
               ("/sf-var-po-pend-params", "/sf-var-po-pend/params"), ("/sf-tna-params", "/sf-tna/params")):
    def _mk(e):
        async def h(request: Request, user: dict = Depends(require_auth)):
            return await proxy(f"{e}?refresh={_rf(request)}")
        return h
    router.add_api_route(_p, _mk(_e), methods=["GET"])

# ── as_of passthrough ─────────────────────────────────────────────────────────
for _p, _e in (("/sf-vert-inv-art-params", "/sf-vert-inv-art/params"), ("/sf-inv-dash-params", "/sf-inv-dash/params")):
    def _mk(e):
        async def h(request: Request, user: dict = Depends(require_auth)):
            a = request.query_params.get("as_of")
            return await proxy(f"{e}?as_of={_enc(a)}" if a else e)
        return h
    router.add_api_route(_p, _mk(_e), methods=["GET"])

# ── builds stamped with the caller ────────────────────────────────────────────
# Rebuild replaces a stored slice: the Sync switch of whichever page offers the button.
for _p, _e, _g in (("/sf-vert-inv-art-build", "/sf-vert-inv-art/build",
                    require_any(["sfwg_mis_vert_inv_art:sync", "sfwg_mis_inv_reports:sync"])),
                   ("/sf-inv-dash-build", "/sf-inv-dash/build", require_permission("sfwg_mis_inv_dash:sync"))):
    def _mk(e, g):
        async def h(request: Request, user: dict = Depends(g)):
            b = await _body(request)
            return await proxy(e, "POST", {**(b if isinstance(b, dict) else {}), "user": user.get("username") or "system"})
        return h
    router.add_api_route(_p, _mk(_e, _g), methods=["POST"])

# ── saved-report families: list (?user=), save (body.user), delete (/:id?user=) ──
# The page module behind each family. Save = :manage for a new report, :edit for an existing one;
# delete = :delete (Role Management, 03-Dec-2026; before that both rode :manage).
_FAMILY_MODULE = {
    "sf-inv-reports": "sfwg_mis_inv_reports", "sf-day-trend-reports": "sfwg_mis_day_trend_reports",
    "sf-var-po-reports": "sfwg_mis_var_po_reports", "sf-var-po-pend-reports": "sfwg_mis_var_po_pend_reports",
    "sf-tna-reports": "sfwg_mis_tna_reports", "sf-alloc-reports": "sfwg_mis_alloc_reports",
}
for _fam, _e in (("sf-inv-reports", "/sf-inv-report/reports"), ("sf-day-trend-reports", "/sf-day-trend-report/reports"),
                 ("sf-var-po-reports", "/sf-var-po-report/reports"), ("sf-var-po-pend-reports", "/sf-var-po-pend-report/reports"),
                 ("sf-tna-reports", "/sf-tna-report/reports"),
                 ("sf-alloc-reports", "/sf-alloc-report/reports")):
    def _mk_list(e):
        async def h(request: Request, user: dict = Depends(require_auth)):
            return await proxy(f"{e}?user={_enc(_user(user))}")
        return h

    def _mk_save(e, mod):
        async def h(request: Request, user: dict = Depends(require_auth)):
            b = await _body(request)
            b = b if isinstance(b, dict) else {}
            _need_save(user, mod, b.get("report_id"))
            return await proxy(e, "POST", {**b, "user": _user(user)})
        return h

    def _mk_del(e, guard):
        async def h(id: str, request: Request, user: dict = Depends(guard)):
            return await proxy(f"{e}/{_enc(id)}?user={_enc(_user(user))}", "DELETE")
        return h
    router.add_api_route(f"/{_fam}", _mk_list(_e), methods=["GET"])
    router.add_api_route(f"/{_fam}", _mk_save(_e, _FAMILY_MODULE[_fam]), methods=["POST"])
    router.add_api_route(f"/{_fam}/{{id}}", _mk_del(_e, require_permission(f"{_FAMILY_MODULE[_fam]}:delete")),
                         methods=["DELETE"])


# ── SCM ───────────────────────────────────────────────────────────────────────
@router.get("/sf-scm-params")
async def scm_params(request: Request, user: dict = Depends(require_auth)):
    return await proxy(f"/sf-scm/params?report={_enc(request.query_params.get('report') or '')}&refresh={_rf(request)}")


_scm_open = require_any(["sfwg_mis_scm:manage", "sfwg_mis_scm:edit"])   # read / preview a definition to create or edit


def _scm_who(user):
    return user.get("username") or user.get("email") or "unknown"


@router.post("/sf-scm-custom/preview")
async def scm_custom_preview(request: Request, user: dict = Depends(_scm_open)):
    b = await _body(request)
    b = b if isinstance(b, dict) else {}
    return await proxy("/sf-scm/custom/preview", "POST", {"sql": b.get("sql"), "view": b.get("view")})


@router.post("/sf-scm-custom")
async def scm_custom_save(request: Request, user: dict = Depends(require_auth)):
    b = await _body(request)
    _need_save(user, "sfwg_mis_scm", isinstance(b, dict) and b.get("slug"))
    return await proxy("/sf-scm/custom", "POST", {**(b if isinstance(b, dict) else {}), "user": _scm_who(user)})


@router.get("/sf-scm-custom/{slug}")
async def scm_custom_get(slug: str, user: dict = Depends(_scm_open)):
    return await proxy(f"/sf-scm/custom/{_enc(slug)}")


@router.delete("/sf-scm-custom/{slug}")
async def scm_custom_delete(slug: str, request: Request, user: dict = Depends(require_permission("sfwg_mis_scm:delete"))):
    drop = 0 if request.query_params.get("drop_view") == "0" else 1
    return await proxy(f"/sf-scm/custom/{_enc(slug)}?drop_view={drop}&user={_enc(_scm_who(user))}", "DELETE")


# ── ARS allocation ────────────────────────────────────────────────────────────
@router.get("/sf-alloc-params")
async def alloc_params(request: Request, user: dict = Depends(require_auth)):
    qp, qs = request.query_params, []
    if qp.get("level"):
        qs.append(f"level={_enc(qp.get('level'))}")
    if qp.get("session"):
        qs.append(f"session={_enc(qp.get('session'))}")
    if qp.get("refresh"):
        qs.append("refresh=1")
    return await proxy(f"/sf-ars-alloc/params{'?' + '&'.join(qs) if qs else ''}")


# ── MIS Monitor ───────────────────────────────────────────────────────────────
@router.get("/sf-mis-monitor-overview")
async def mon_overview(request: Request, user: dict = Depends(require_auth)):
    days = _int_clamp(request.query_params.get("days"), 60, 7, 400)
    return await proxy(f"/sf-mis-monitor/overview?days={days}&refresh={_rf(request)}")


@router.get("/sf-mis-monitor-coverage")
async def mon_coverage(request: Request, user: dict = Depends(require_auth)):
    qp = request.query_params
    return await proxy(f"/sf-mis-monitor/coverage?from={_enc(qp.get('from') or '')}&to={_enc(qp.get('to') or '')}"
                       f"&kind={_enc(qp.get('kind', 'both'))}&refresh={_rf(request)}")


@router.get("/sf-mis-monitor-range-health")
async def mon_range_health(request: Request, user: dict = Depends(require_auth)):
    qp = request.query_params
    return await proxy(f"/sf-mis-monitor/range-health?from={_enc(qp.get('from') or '')}&to={_enc(qp.get('to') or '')}")


@router.get("/sf-mis-monitor-gaps")
async def mon_gaps(request: Request, user: dict = Depends(require_auth)):
    qp = request.query_params
    return await proxy(f"/sf-mis-monitor/gaps?from={_enc(qp.get('from') or '')}&to={_enc(qp.get('to') or '')}"
                       f"&kind={_enc(qp.get('kind', 'both'))}")


@router.get("/sf-mis-monitor-runs")
async def mon_runs(request: Request, user: dict = Depends(require_auth)):
    qp = request.query_params
    days = _int_clamp(qp.get("days"), 30, 1, 365)
    limit = _int_clamp(qp.get("limit"), 200, 1, 1000)
    return await proxy(f"/sf-mis-monitor/runs?days={days}&limit={limit}")


@router.get("/sf-mis-monitor-health")
async def mon_health(request: Request, user: dict = Depends(require_auth)):
    days = _int_clamp(request.query_params.get("days"), 7, 2, 90)
    return await proxy(f"/sf-mis-monitor/health?days={days}")


@router.post("/sf-mis-monitor-cache-clear")
async def mon_cache_clear(user: dict = Depends(require_permission("sfwg_mis_monitor:manage"))):
    return await proxy("/sf-mis-monitor/cache/clear", "POST", {})


@router.post("/sf-mis-monitor-load-gap")
async def mon_load_gap(request: Request, user: dict = Depends(require_permission("sfwg_mis_monitor:sync"))):
    b = await _body(request)
    b = b if isinstance(b, dict) else {}
    stores = b.get("stores")
    body = {"from_date": b.get("from"), "to_date": b.get("to"), "stores": stores if isinstance(stores, list) else [],
            "triggered_by": "monitor", "operator": user.get("username") or None}
    # JSON.stringify drops undefined keys: a missing from/to is not sent at all.
    body = {k: v for k, v in body.items() if not (k in ("from_date", "to_date") and k[:-5] not in b)}
    return await proxy("/sf-var-combined/load", "POST", body)


@router.post("/sf-mis-lineage-drop-orphans")
async def lineage_drop(user: dict = Depends(require_permission("sfwg_mis_lineage:delete"))):
    return await proxy("/sf-mis-lineage/drop-orphans", "POST", {})


@router.get("/sf-var-kpi-params")
async def var_kpi_params(request: Request, user: dict = Depends(require_auth)):
    return await proxy(f"/sf-var-combined/params{'?refresh=1' if request.query_params.get('refresh') else ''}")


# ── MIS report builder: saved definitions ─────────────────────────────────────
@router.get("/sf-mis-reports")
async def mis_reports(request: Request, user: dict = Depends(require_auth)):
    return await proxy(f"/sf-mis-report/reports?user={_enc(_user(user))}")


@router.post("/sf-mis-reports")
async def mis_reports_save(request: Request, user: dict = Depends(require_auth)):
    b = await _body(request)
    b = b if isinstance(b, dict) else {}
    _need_save(user, "sfwg_mis_reports", b.get("report_id"))
    if str(b.get("slug") or "").lower() == BIN_SLUG:
        raise ApiError(400, f'"{BIN_SLUG}" is reserved by the Bin Wise page — pick another URL.')
    return await proxy("/sf-mis-report/reports", "POST", {**b, "user": _user(user)})


@router.delete("/sf-mis-reports/{id}")
async def mis_reports_delete(id: str, request: Request, user: dict = Depends(require_permission("sfwg_mis_reports:delete"))):
    return await proxy(f"/sf-mis-report/reports/{_enc(id)}?user={_enc(_user(user))}", "DELETE")


@router.get("/sf-mis-majcat-month-data")
async def majcat_month_data(request: Request, user: dict = Depends(require_auth)):
    from urllib.parse import urlencode
    qp = request.query_params
    if qp.get("refresh") == "1":   # Refresh rebuilds the server cache: the page's Sync switch
        _need(user, "sfwg_mis_majcat_month:sync")
    qs = urlencode({"months": str(qp.get("months") or 18), "refresh": "true" if qp.get("refresh") == "1" else "false"})
    return await proxy(f"/sf-mis-majcat-month/data?{qs}")
