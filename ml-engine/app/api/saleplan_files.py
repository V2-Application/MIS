"""/api/saleplan file exports, ARS allocation reads, the gap reports and the template downloads.
Port of those routes of mis-service/src/routes/saleplan.js (stage 3b of the Node -> Python merge).

Not here yet - they move with the Dump Scheduler, which shares their code: template EXPORTS
(filling an uploaded workbook), template UPLOADS, Bin Wise template / workbook exports, the
dump-now runners, the report books, and dump status / cancel.
"""
import json
import os
import re
from pathlib import Path
from urllib.parse import quote, urlencode

from fastapi import Depends, Request
from fastapi.responses import FileResponse

from .engine import ml_call, stream
from .errtext import describe_bad_response
from .http import ApiError
from .jsjson import JsJSONResponse, JsRouter
from .security import has_permission, require_any, require_auth


def _x(*modules):
    """Export guard: the `export` action of ANY page that offers this download (Role Management,
    one switch per page - a saved-report view and its source page both export the same file)."""
    return require_any([f"{m}:export" for m in modules])

router = JsRouter()

XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
_ROOT = Path(__file__).resolve().parents[3]
TPL_DIR = Path(os.getenv("MIS_TEMPLATES_DIR") or (_ROOT / "ml-engine" / "templates"))
MIS_TPL_DIR, INV_TPL_DIR = TPL_DIR / "MIS", TPL_DIR / "INV"
_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,60}$")


def _enc(v) -> str:
    return quote(str(v), safe="-_.!~*'()")


async def _body(request: Request):
    try:
        return await request.json()
    except Exception:  # noqa: BLE001
        return {}


def _fmt(request, default, other):
    return other if request.query_params.get("fmt") == other else default


# ── CSV / XLSX exports streamed from the engines ──────────────────────────────
def _csv_export(api_path, engine_path, default_name, *, forced_ct="text/csv", on_error="raw", perm=()):
    async def h(request: Request, user: dict = Depends(_x(*perm))):
        body = await _body(request)
        return await stream("POST", engine_path, body if on_error == "raw" else (body or {}),
                            content_type=forced_ct, default_ct="text/csv",
                            default_cd=f'attachment; filename="{default_name}"', on_error=on_error)
    router.add_api_route(api_path, h, methods=["POST"])


_csv_export("/sf-bin-export", "/sf-bin-report/export", "BIN_WISE.csv", perm=("sfwg_mis_bin",))
_csv_export("/sf-prod-master-export", "/sf-prod-master/export", "PRODUCT_MASTER.csv", perm=("sfwg_mis_prod_master",))
_csv_export("/sf-vert-inv-art-export", "/sf-vert-inv-art/export", "VERTICAL_INVENTORY_ARTICLE.csv", perm=("sfwg_mis_vert_inv_art", "sfwg_mis_inv_reports"))
_csv_export("/sf-inv-report-export", "/sf-inv-report/export", "INVENTORY_REPORT.csv", on_error="mlbad", perm=("sfwg_mis_inv_reports",))
_csv_export("/sf-alloc-export", "/sf-ars-alloc/export", "ARS_ALLOCATION.csv", perm=("sfwg_mis_alloc", "sfwg_mis_alloc_gen_clr"))
# These keep the engine's own Content-Type when it sends one.
_csv_export("/sf-var-kpi-export", "/sf-var-combined/export", "VAR_KPI.csv", forced_ct=None, perm=("sfwg_mis_var_kpi",))
_csv_export("/sf-mis-export", "/sf-mis-report/export", "MIS_REPORT.csv", forced_ct=None, perm=("sfwg_mis_reports",))
_csv_export("/sf-mis-gen-export", "/sf-mis-report/gen-export", "MIS_GEN_EXPORT.csv", forced_ct=None, perm=("sfwg_mis_gen_export",))


# Gen Art Export: start today's stored copy of the report's view while the user picks a file.
@router.post("/sf-mis-gen-export-prepare")
async def mis_gen_export_prepare(request: Request, user: dict = Depends(_x("sfwg_mis_gen_export"))):
    return await ml_call("/sf-mis-report/gen-export/prepare", "POST", await _body(request) or {})
_csv_export("/sf-mis-trend-export", "/sf-mis-trend/export", "MIS_TREND.csv", forced_ct=None, perm=("sfwg_mis_sale_trend", "sfwg_mis_stock_trend"))


def _fmt_export(api_path, engine_path, base_name, *, default_fmt="xlsx", on_error="raw", perm=()):
    other = "xlsx" if default_fmt == "csv" else "csv"

    async def h(request: Request, user: dict = Depends(_x(*perm))):
        fmt = _fmt(request, default_fmt, other)
        body = await _body(request)
        return await stream("POST", f"{engine_path}?fmt={fmt}", body if on_error == "raw" else (body or {}),
                            default_ct="text/csv" if fmt == "csv" else XLSX,
                            default_cd=f'attachment; filename="{base_name}.{fmt}"', on_error=on_error,
                            where=f"ml-engine {engine_path}")
    router.add_api_route(api_path, h, methods=["POST"])


_fmt_export("/sf-day-trend-export", "/sf-day-trend/export", "DAY_WISE_SALE_STOCK_TREND", on_error="mlbad", perm=("sfwg_mis_day_trend", "sfwg_mis_day_trend_reports"))
_fmt_export("/sf-var-po-export", "/sf-var-po/export", "PO_VARIANT", perm=("sfwg_mis_var_po", "sfwg_mis_var_po_reports"))
_fmt_export("/sf-var-po-pend-export", "/sf-var-po-pend/export", "PO_PENDING", perm=("sfwg_mis_var_po_pend", "sfwg_mis_var_po_pend_reports"))
_fmt_export("/sf-tna-export", "/sf-tna/export", "TNA_REPORT", perm=("sfwg_mis_tna", "sfwg_mis_tna_reports"))
_fmt_export("/sf-alloc-report-export", "/sf-alloc-report/export", "ALLOCATION_REPORT", perm=("sfwg_mis_alloc_reports",))
_fmt_export("/sf-scm-export", "/sf-scm/export", "SCM_REPORT", default_fmt="csv", perm=("sfwg_mis_scm",))


@router.get("/sf-mis-lineage-export")
async def lineage_export(user: dict = Depends(_x("sfwg_mis_lineage"))):
    return await stream("GET", "/sf-mis-lineage/export", content_type="text/csv",
                        default_cd='attachment; filename="MIS_DEPENDENCIES.csv"')


@router.get("/sf-mis-majcat-month-export")
async def majcat_month_export(request: Request, user: dict = Depends(_x("sfwg_mis_majcat_month"))):
    qs = urlencode({"months": str(request.query_params.get("months") or 18)})
    return await stream("GET", f"/sf-mis-majcat-month/export?{qs}", default_ct=XLSX,
                        default_cd='attachment; filename="MAJCAT_Month_MIS.xlsx"')


# ── ARS allocation (Node's _proxyAlloc: same reshaping as the pass-throughs, 499 = client left) ──
for _p, _e in (("/sf-alloc-result", "/sf-ars-alloc/result"), ("/sf-alloc-totals", "/sf-ars-alloc/totals"),
               ("/sf-alloc-summary", "/sf-ars-alloc/summary"), ("/sf-alloc-values", "/sf-ars-alloc/values"),
               ("/sf-alloc-col-values", "/sf-ars-alloc/col-values"),
               ("/sf-alloc-filter-values", "/sf-ars-alloc/filter-values")):
    def _mk(e):
        async def h(request: Request, user: dict = Depends(require_auth)):
            from .engine import call
            status, raw, _ = await call("POST", e, await _body(request))
            text = raw.decode("utf-8", errors="replace")
            if status >= 400:
                reason = describe_bad_response(status, text, f"ml-engine {e}")
                return JsJSONResponse({"error": reason, "detail": reason}, status_code=status)
            return JsJSONResponse(json.loads(text) if text else {})
        return h
    router.add_api_route(_p, _mk(_e), methods=["POST"])


# ── allocation GAP + ST-MJ GAP (Node's _mlCall: failures answer 502 {error}) ──
@router.get("/sf-alloc-gap-params")
async def alloc_gap_params(user: dict = Depends(require_auth)):
    return await ml_call("/sf-alloc-gap/params")


@router.get("/sf-alloc-gap-counts")
async def alloc_gap_counts(request: Request, user: dict = Depends(require_auth)):
    qp, q = request.query_params, []
    if qp.get("session"):
        q.append(f"session={_enc(qp.get('session'))}")
    if qp.get("refresh"):
        if not has_permission(user, "sfwg_mis_alloc_gap:sync"):     # Re-count = the page's Sync switch
            raise ApiError(403, {"error": "Insufficient permissions", "required": "sfwg_mis_alloc_gap:sync"})
        q.append("refresh=1")
    return await ml_call(f"/sf-alloc-gap/counts{'?' + '&'.join(q) if q else ''}")


@router.post("/sf-alloc-gap-preview")
async def alloc_gap_preview(request: Request, user: dict = Depends(require_auth)):
    return await ml_call("/sf-alloc-gap/preview", "POST", await _body(request) or {})


@router.post("/sf-stmj-gap-summary")
async def stmj_summary(request: Request, user: dict = Depends(require_auth)):
    body = await _body(request) or {}
    if isinstance(body, dict) and body.get("refresh") and not has_permission(user, "sfwg_mis_stmj_gap:sync"):
        raise ApiError(403, {"error": "Insufficient permissions", "required": "sfwg_mis_stmj_gap:sync"})
    return await ml_call("/sf-stmj-gap/summary", "POST", body)


@router.post("/sf-stmj-gap-rows")
async def stmj_rows(request: Request, user: dict = Depends(require_auth)):
    return await ml_call("/sf-stmj-gap/rows", "POST", await _body(request) or {})


@router.get("/sf-stmj-gap-export")
async def stmj_export(request: Request, user: dict = Depends(_x("sfwg_mis_stmj_gap"))):
    qp = request.query_params
    qs = [f"{k}={_enc(qp.get(k))}" for k in ("as_of", "zone", "reg", "seg", "div", "with_rows")
          if qp.get(k) not in (None, "")]
    return await stream("GET", f"/sf-stmj-gap/export{'?' + '&'.join(qs) if qs else ''}", content_type=XLSX,
                        default_cd='attachment; filename="ST-MJ-GAP-DASHBOARD.xlsx"')


@router.get("/sf-alloc-gap-export")
async def alloc_gap_export(request: Request, user: dict = Depends(_x("sfwg_mis_alloc_gap"))):
    report = str(request.query_params.get("report") or "").strip()
    session = str(request.query_params.get("session") or "").strip()
    if not report:
        raise ApiError(400, "report is required")
    q = f"?report={_enc(report)}" + (f"&session={_enc(session)}" if session else "")
    return await stream("GET", f"/sf-alloc-gap/export{q}", content_type=XLSX,
                        default_cd=f'attachment; filename="{report}.xlsx"')


# ── Template downloads + info (the uploaded workbooks a report export is poured into) ──────────
def _check_slug(slug):
    if not _SLUG_RE.match(str(slug or "")):
        raise ApiError(400, "bad report URL")


def _tpl_rows(meta_path: Path):
    try:
        m = json.loads(meta_path.read_text(encoding="utf-8"))
        nr, dr = m.get("nameRow"), m.get("dataRow")
        if isinstance(nr, int) and isinstance(dr, int) and not isinstance(nr, bool) and (dr == 0 or dr > nr):
            return {"nameRow": nr, "dataRow": dr}
    except Exception:  # noqa: BLE001 - missing / unreadable sidecar: the common layout
        pass
    return {"nameRow": 1, "dataRow": 0}


def _tpl_info(base: Path, slug: str):
    _check_slug(slug)
    p, meta_p = base / f"{slug}.xlsx", base / f"{slug}.xlsx.meta.json"
    try:
        meta = json.loads(meta_p.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        meta = {}
    rows = _tpl_rows(meta_p)
    exists = p.is_file()
    return {"exists": exists, "bytes": p.stat().st_size if exists else 0, "nameRow": rows["nameRow"],
            "dataRow": rows["dataRow"], "updatedAt": meta.get("updatedAt") or None,
            "updatedBy": meta.get("updatedBy") or None, "sourceFile": meta.get("sourceFile") or None,
            "mappedColumns": meta.get("mappedColumns") or None}


def _tpl_file(base: Path, slug: str):
    _check_slug(slug)
    p = base / f"{slug}.xlsx"
    if not p.is_file():
        raise ApiError(404, "No template uploaded for this report yet.")
    return FileResponse(p, media_type=XLSX, headers={"Content-Disposition": f'attachment; filename="{slug}-TEMPLATE.xlsx"'})


@router.get("/sf-mis-template/{slug}")
def mis_tpl(slug: str, user: dict = Depends(require_auth)):
    return _tpl_file(MIS_TPL_DIR, slug)


@router.get("/sf-mis-template/{slug}/info")
def mis_tpl_info(slug: str, user: dict = Depends(require_auth)):
    return _tpl_info(MIS_TPL_DIR, slug)


@router.get("/sf-inv-template/{slug}")
def inv_tpl(slug: str, user: dict = Depends(require_auth)):
    return _tpl_file(INV_TPL_DIR, slug)


@router.get("/sf-inv-template/{slug}/info")
def inv_tpl_info(slug: str, user: dict = Depends(require_auth)):
    return _tpl_info(INV_TPL_DIR, slug)
