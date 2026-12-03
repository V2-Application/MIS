"""Plan Live 360 (/api/aks-plan360). Port of mis-service/src/routes/akash/planLive360.js.

The one page that reads all four monthly plans together: Sale, Space, Transfer In (store grain)
and Purchase (RDC grain). Every object it reads is created by db-scripts/355 / 357; the only
writes are the snapshot refresh (INSERT OVERWRITE of the four *_MAT tables from their views).
It does not re-derive, re-scale or reconcile anything - all of that lives in the views.
"""
import logging
import os
import tempfile
import threading
import time

import xlsxwriter
from fastapi import APIRouter, Depends, Request
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask

from .. import sfdb
from .common import APP_WH, esc, json_param, parallel, parse_int, js_number, q, q1, scalar
from .http import ApiError
from .jsjson import JsRouter, to_js
from .security import require_permission

log = logging.getLogger(__name__)
router = JsRouter()

PERM_VIEW = "aks_plan360:view"
PERM_EXPORT = "aks_plan360:export"
PERM_SYNC = "aks_plan360:sync"   # Refresh snapshot (Role Management, 03-Dec-2026)

G = f"{sfdb.DATABASE}.AKS_GOLD"
OPS = f"{sfdb.DATABASE}.AKS_OPS"

V_STORE, V_RDC = f"{G}.VW_PLAN_LIVE_360", f"{G}.VW_PLAN_LIVE_360_RDC"
V_HEALTH, V_LINE = f"{G}.VW_PLAN_LIVE_360_HEALTH", f"{G}.VW_PLAN_LIVE_360_LINEAGE"
T_STORE, T_RDC = f"{G}.PLAN_LIVE_360_MAT", f"{G}.PLAN_LIVE_360_RDC_MAT"
T_HEALTH, T_LINE = f"{G}.PLAN_LIVE_360_HEALTH_MAT", f"{G}.PLAN_LIVE_360_LINEAGE_MAT"
T_STATE = f"{OPS}.PLAN_LIVE_360_STATE"

# The high-water mark of each of the four sources (125 ms); deliberately NOT a row count.
SIGNATURE_SQL = f"""
  SELECT COALESCE((SELECT TO_VARCHAR(MAX(SAVED_AT)) || '#' || TO_VARCHAR(MAX(ID))
                   FROM {OPS}.MONTH_PLAN_SAVE_LOG), '-') || '|' ||
         COALESCE((SELECT TO_VARCHAR(MAX(SAVED_AT)) || '#' || TO_VARCHAR(MAX(ID))
                   FROM {OPS}.SP_SAVE_LOG), '-')         || '|' ||
         COALESCE((SELECT TO_VARCHAR(MAX(CREATED_AT)) FROM {G}.MTF_IN_PLAN), '-') || '|' ||
         COALESCE((SELECT TO_VARCHAR(MAX(CREATED_AT)) FROM {G}.MTF_PP_PLAN), '-') AS SIG"""


def _in_list(vals):
    return ",".join(f"'{esc(v)}'" for v in vals)


# Export concurrency: two at a time, as the Node service.
_export_active = 0
_export_lock = threading.Lock()
MAX_EXPORTS = 2


def _c(k, h, t, w, grp):
    return {"k": k, "h": h, "t": t, "w": w, "grp": grp}


STORE_COLS = [
    _c("MONTH_LABEL", "Month", "s", 11, "IDENTITY"), _c("ST_CD", "Store", "s", 10, "IDENTITY"),
    _c("ST_NM", "Store Name", "s", 20, "IDENTITY"), _c("RDC_CD", "RDC", "s", 8, "IDENTITY"),
    _c("MAJ_CAT", "Category", "s", 26, "IDENTITY"), _c("SSN", "Season", "s", 10, "IDENTITY"),
    _c("SALE_W_Q", "Sale Qty (W/STR)", "q", 15, "SALE"), _c("SALE_W_V", "Sale Val (W/STR)", "v", 15, "SALE"),
    _c("SALE_WO_Q", "Sale Qty (WO STR)", "q", 15, "SALE"), _c("SALE_WO_V", "Sale Val (WO STR)", "v", 15, "SALE"),
    _c("SPACE_DISP_Q", "Initial Disp Qty", "q", 15, "SPACE"),
    _c("TRF_SALE_Q", "TRF Sale Qty", "q", 14, "TRF"), _c("TRF_COVER_SALE_Q", "Cover Sale Qty", "q", 14, "TRF"),
    _c("TRF_OP_STK", "Opening Stock", "q", 14, "TRF"), _c("TRF_DISP_CL_Q", "Bgt Disp Cl Qty", "q", 14, "TRF"),
    _c("TRF_IN_STK_Q", "Transfer In Qty", "q", 15, "TRF"), _c("TRF_CL_STK", "Closing Stock", "q", 14, "TRF"),
    _c("TRF_SHORT_Q", "Short Qty", "q", 12, "TRF"), _c("TRF_EXCESS_Q", "Excess Qty", "q", 12, "TRF"),
    _c("TRF_COVER_DAY", "Cover Days", "n", 11, "TRF"),
    _c("HAS_SALE", "Has Sale", "b", 9, "COVERAGE"), _c("HAS_SPACE", "Has Space", "b", 9, "COVERAGE"),
    _c("HAS_TRF", "Has TRF", "b", 9, "COVERAGE"),
]
RDC_COLS = [
    _c("MONTH_LABEL", "Month", "s", 11, "IDENTITY"), _c("RDC_CD", "RDC", "s", 8, "IDENTITY"),
    _c("RDC_NM", "RDC Name", "s", 14, "IDENTITY"), _c("MAJ_CAT", "Category", "s", 26, "IDENTITY"),
    _c("SSN_LIST", "Season", "s", 12, "IDENTITY"), _c("STORES", "Stores", "n", 9, "IDENTITY"),
    _c("SALE_W_Q", "Sale Qty (W/STR)", "q", 15, "SALE"), _c("SALE_W_V", "Sale Val (W/STR)", "v", 15, "SALE"),
    _c("SPACE_DISP_Q", "Initial Disp Qty", "q", 15, "SPACE"),
    _c("TRF_IN_STK_Q", "Transfer In Qty", "q", 15, "TRF"), _c("TRF_DISP_CL_Q", "Bgt Disp Cl Qty", "q", 14, "TRF"),
    _c("TRF_CL_STK", "Closing Stock", "q", 14, "TRF"),
    _c("PP_BGT_PUR_Q", "Purchase Qty", "q", 15, "PURCHASE"), _c("PP_POS_PO_RAISED", "PO Raised (+)", "q", 14, "PURCHASE"),
    _c("PP_NEG_PO_RAISED", "PO Raised (-)", "q", 14, "PURCHASE"), _c("PP_DC_STK_Q", "DC Stock", "q", 14, "PURCHASE"),
    _c("PP_DC_CL_STK_Q", "DC Closing Stock", "q", 15, "PURCHASE"), _c("PP_TTL_TRF_OUT_Q", "PP Trf Out Qty", "q", 15, "PURCHASE"),
    _c("PP_DC_SHORT_Q", "DC Short", "q", 12, "PURCHASE"), _c("PP_DC_EXCESS_Q", "DC Excess", "q", 12, "PURCHASE"),
    # The one genuine cross-plan check on the page. Zero is the healthy answer.
    _c("TRF_VS_PP_OUT_DIFF", "TRF vs PP Diff", "q", 14, "CHECK"),
    _c("HAS_STORE_PLANS", "Has Store Plans", "b", 12, "CHECK"), _c("HAS_PURCHASE", "Has Purchase", "b", 11, "CHECK"),
]

GRAINS = {
    "store": {"view": T_STORE, "src": V_STORE, "cols": STORE_COLS,
              "filterable": ["ST_CD", "ST_NM", "RDC_CD", "MAJ_CAT", "SSN"],
              "defaultOrder": "ST_CD ASC, MAJ_CAT ASC",
              "gaps": {"no_trf": "NOT HAS_TRF", "no_space": "NOT HAS_SPACE", "no_sale": "NOT HAS_SALE",
                       "sale_no_trf": "HAS_SALE AND NOT HAS_TRF", "complete": "HAS_SALE AND HAS_SPACE AND HAS_TRF"},
              "sheet": "Plan 360 Store", "file": "PlanLive360_Store"},
    "rdc": {"view": T_RDC, "src": V_RDC, "cols": RDC_COLS,
            "filterable": ["RDC_CD", "RDC_NM", "MAJ_CAT"],
            "defaultOrder": "RDC_CD ASC, MAJ_CAT ASC",
            "gaps": {"no_purchase": "NOT HAS_PURCHASE", "no_store": "NOT HAS_STORE_PLANS",
                     # a NULL diff means one side is absent: a coverage gap, not a mismatch.
                     "pp_mismatch": "TRF_VS_PP_OUT_DIFF IS NOT NULL AND TRF_VS_PP_OUT_DIFF <> 0"},
            "sheet": "Plan 360 RDC", "file": "PlanLive360_RDC"},
}


def grain_of(qs):
    g = str(qs.get("grain") or "store").lower()
    if g not in GRAINS:
        raise ApiError(400, f"Unknown grain '{g}'. Expected 'store' or 'rdc'.")
    return GRAINS[g]


def build_where(qs, cfg, skip_col=None):
    """month_id is parsed as an integer; everything else is optional and whitelist-gated."""
    parts = []
    month_id = parse_int(qs.get("month_id"))
    if month_id is not None:
        parts.append(f"MONTH_ID = {month_id}")
    for col in cfg["filterable"]:
        if col == skip_col:
            continue
        v = qs.get(col.lower())
        if v:
            parts.append(f"{col} = '{esc(v)}'")
    if qs.get("col_filters"):
        cf = json_param(qs.get("col_filters"), default=None)   # malformed JSON is ignored, not fatal
        if isinstance(cf, dict):
            for raw_col, vals in cf.items():
                col = str(raw_col).upper()
                if col not in cfg["filterable"] or col == skip_col:
                    continue
                if not isinstance(vals, list) or not vals:
                    continue
                parts.append(f"{col} IN ({_in_list(vals)})")
    if qs.get("gap"):
        clause = cfg["gaps"].get(str(qs.get("gap")).lower())
        if clause:
            parts.append(f"({clause})")
    return " AND ".join(parts) if parts else "1 = 1"


def order_by_of(qs, cfg):
    key = str(qs.get("sort_col")).upper() if qs.get("sort_col") else None
    dir_ = "DESC" if qs.get("sort_dir") == "desc" else "ASC"
    if not key or not any(c["k"] == key for c in cfg["cols"]):
        return cfg["defaultOrder"]
    return f"{key} {dir_} NULLS LAST"     # NULLS LAST: half these columns are NULL by design


def select_list(cfg):
    return ", ".join(["MONTH_ID", *[c["k"] for c in cfg["cols"]]])


_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


def month_label(month_id):
    y, m = month_id // 100, month_id % 100
    return f"{_NAMES[m - 1] if 1 <= m <= 12 else m}-{y}"


def _n(v):
    return None if v is None else to_js(v)


def _num0(v):
    """Number(v): null -> 0."""
    return 0 if v is None else to_js(v)


@router.get("/months")
def months(user: dict = Depends(require_permission(PERM_VIEW))):
    health, lineage, state, sig = parallel(
        lambda: q(f"""
      SELECT MONTH_ID, SOURCE, ROW_COUNT, NON_ZERO_ROWS, STORES, CATEGORIES,
             PROVENANCE_LABEL, LAST_WRITTEN
      FROM {T_HEALTH}
      ORDER BY MONTH_ID, SOURCE"""),
        lambda: q1(f"SELECT * FROM {T_LINE}"),
        lambda: q1(f"SELECT * FROM {T_STATE} WHERE ID = 1"),
        lambda: scalar(SIGNATURE_SQL),
    )
    by_month: dict[int, dict] = {}
    for r in health:
        mid = int(r["MONTH_ID"])
        by_month.setdefault(mid, {"month_id": mid, "label": month_label(mid), "sources": {}})
        by_month[mid]["sources"][r["SOURCE"]] = {
            "rows": _num0(r["ROW_COUNT"]), "non_zero": _num0(r["NON_ZERO_ROWS"]),
            "stores": None if r["STORES"] is None else _n(r["STORES"]),
            "categories": _num0(r["CATEGORIES"]),
            "provenance": r["PROVENANCE_LABEL"], "last_written": r["LAST_WRITTEN"],
        }
    built = bool(state) and state["STATUS"] == "DONE"
    st = state or {}
    return {
        "months": [by_month[k] for k in sorted(by_month)],
        "lineage": dict(lineage) if lineage else None,
        "snapshot": {
            "status": st.get("STATUS") or "NEVER",
            "refreshed_at": st.get("REFRESHED_AT") or None,
            "refreshed_by": st.get("REFRESHED_BY") or None,
            "duration_ms": _n(st.get("DURATION_MS")),
            "rows_store": _n(st.get("ROWS_STORE")),
            "rows_rdc": _n(st.get("ROWS_RDC")),
            "error": st.get("ERROR_MSG") or None,
            "stale": (not built) or st.get("SIGNATURE") != sig,
        },
    }


# Single flight: a second press joins the run in flight rather than doubling the warehouse bill.
_refresh_lock = threading.Lock()
_refresh: dict = {"event": None, "result": None, "error": None}


def run_refresh(username):
    t0 = time.monotonic()
    sig = scalar(SIGNATURE_SQL)
    sfdb.execute(f"UPDATE {T_STATE} SET STATUS = 'RUNNING', REFRESHED_BY = @who, ERROR_MSG = NULL WHERE ID = 1",
                 {"who": username or "unknown"}, warehouse=APP_WH)
    try:
        # Sequential: the RDC view reads the store view.
        for t, v in ((T_STORE, V_STORE), (T_RDC, V_RDC), (T_HEALTH, V_HEALTH), (T_LINE, V_LINE)):
            sfdb.execute(f"INSERT OVERWRITE INTO {t} SELECT * FROM {v}", warehouse=APP_WH)
        n_store, n_rdc = parallel(lambda: scalar(f"SELECT COUNT(*) FROM {T_STORE}"),
                                  lambda: scalar(f"SELECT COUNT(*) FROM {T_RDC}"))
        ms = int((time.monotonic() - t0) * 1000)
        # The signature is the one captured BEFORE the rebuild, written last.
        sfdb.execute(f"""
      UPDATE {T_STATE}
         SET SIGNATURE = @sig, REFRESHED_AT = SYSDATE(), DURATION_MS = @ms,
             ROWS_STORE = @ns, ROWS_RDC = @nr, STATUS = 'DONE', ERROR_MSG = NULL
       WHERE ID = 1""", {"sig": sig, "ms": ms, "ns": int(n_store), "nr": int(n_rdc)}, warehouse=APP_WH)
        log.info("[aks plan360 refresh] %s store + %s rdc rows in %sms by %s", n_store, n_rdc, ms, username)
        return {"rows_store": int(n_store), "rows_rdc": int(n_rdc), "duration_ms": ms}
    except Exception as e:
        try:
            sfdb.execute(f"UPDATE {T_STATE} SET STATUS = 'FAILED', ERROR_MSG = @msg WHERE ID = 1",
                         {"msg": str(e)[:2000]}, warehouse=APP_WH)
        except Exception:  # noqa: BLE001
            pass
        raise


@router.post("/refresh")
def refresh(user: dict = Depends(require_permission(PERM_SYNC))):
    with _refresh_lock:
        ev = _refresh["event"]
        owner = ev is None
        if owner:
            ev = threading.Event()
            _refresh.update(event=ev, result=None, error=None)
    if owner:
        try:
            _refresh["result"] = run_refresh(user.get("username"))
        except Exception as e:  # noqa: BLE001
            _refresh["error"] = e
        finally:
            with _refresh_lock:
                _refresh["event"] = None
            ev.set()
    else:
        ev.wait()
    if _refresh["error"] is not None:
        if owner:
            log.error("[aks plan360 refresh] failed: %s", _refresh["error"])
            raise ApiError(500, "Refresh failed: " + str(_refresh["error"]))
        raise _refresh["error"]
    return {**_refresh["result"], "joined": not owner}


def _need_month(qs):
    if not qs.get("month_id"):
        raise ApiError(400, "month_id required")


@router.get("/rows")
def rows(request: Request, user: dict = Depends(require_permission(PERM_VIEW))):
    qs = request.query_params
    cfg = grain_of(qs)
    _need_month(qs)
    limit = min(max(1, js_number(qs.get("limit")) or 500), 2000)
    page = max(1, js_number(qs.get("page")) or 1)
    offset = (page - 1) * limit
    where = build_where(qs, cfg)
    order = order_by_of(qs, cfg)
    total, data = parallel(
        lambda: scalar(f"SELECT COUNT(*) FROM {cfg['view']} WHERE {where}"),
        lambda: q(f"""
      SELECT ROW_NUMBER() OVER (ORDER BY {order}) + {offset} AS ID,
             {select_list(cfg)}
      FROM {cfg['view']}
      WHERE {where}
      ORDER BY {order}
      LIMIT {limit} OFFSET {offset}"""),
    )
    return {"total": _num0(total), "page": page, "limit": limit, "data": data}


@router.get("/summary")
def summary(request: Request, user: dict = Depends(require_permission(PERM_VIEW))):
    qs = request.query_params
    cfg = grain_of(qs)
    _need_month(qs)
    where = build_where(qs, cfg)
    sums = ", ".join(f"SUM({c['k']}) AS {c['k']}" for c in cfg["cols"] if c["t"] in ("q", "v"))
    flags = ", ".join(f"COUNT_IF({c['k']}) AS N_{c['k']}, COUNT_IF(NOT {c['k']}) AS N_NOT_{c['k']}"
                      for c in cfg["cols"] if c["t"] == "b")
    row = q1(f"""
    SELECT COUNT(*) AS ROWS_TOTAL, {sums}, {flags}
    FROM {cfg['view']} WHERE {where}""")
    return dict(row) if row else {}


@router.get("/col-values")
def col_values(request: Request, user: dict = Depends(require_permission(PERM_VIEW))):
    qs = request.query_params
    cfg = grain_of(qs)
    col = str(qs.get("col") or "").upper()
    if col not in cfg["filterable"]:
        raise ApiError(400, {"error": f"Column '{col}' is not filterable at this grain.", "allowed": cfg["filterable"]})
    where = build_where(qs, cfg, skip_col=col)
    vals = q(f"""
    SELECT DISTINCT {col} AS V FROM {cfg['view']}
    WHERE {where} AND {col} IS NOT NULL
    ORDER BY 1 LIMIT 5000""")
    return {"col": col, "values": [r["V"] for r in vals]}


@router.get("/export")
def export(request: Request, user: dict = Depends(require_permission(PERM_EXPORT))):
    global _export_active
    qs = request.query_params
    cfg = grain_of(qs)
    _need_month(qs)
    with _export_lock:
        if _export_active >= MAX_EXPORTS:
            raise ApiError(503, {"error": "Server busy with other exports. Please retry in a moment.",
                                 "retry_after_ms": 10000})
        _export_active += 1
    fd, path = tempfile.mkstemp(suffix=".xlsx")
    os.close(fd)
    try:
        where, order = build_where(qs, cfg), order_by_of(qs, cfg)
        label = month_label(parse_int(qs.get("month_id")) or 0)
        wb = xlsxwriter.Workbook(path, {"constant_memory": True})
        ws = wb.add_worksheet(cfg["sheet"])
        bold = wb.add_format({"bold": True})
        fmts = []
        for i, c in enumerate(cfg["cols"]):
            is_text = c["t"] in ("s", "b")
            f = wb.add_format({"num_format": "@" if c["t"] in ("s", "b") else "#,##0.00", "valign": "vcenter",
                               "align": "left" if is_text else "right"})
            fmts.append(f)
            ws.set_column(i, i, c["w"], f)
            ws.write(0, i, c["h"], bold)
        bool_keys = {c["k"] for c in cfg["cols"] if c["t"] == "b"}
        t0, n = time.monotonic(), 0
        for n, row in enumerate(sfdb.iter_rows(
                f"SELECT {select_list(cfg)} FROM {cfg['view']} WHERE {where} ORDER BY {order}", warehouse=APP_WH), start=1):
            for i, c in enumerate(cfg["cols"]):
                v = row.get(c["k"])
                if c["k"] in bool_keys:
                    ws.write_string(n, i, "Yes" if v else "No", fmts[i])
                elif v is not None:                     # NULL stays empty, never 0
                    v = to_js(v)
                    ws.write(n, i, v, fmts[i])
        wb.close()
        log.info("[aks plan360 export] grain=%s %s rows in %sms", qs.get("grain") or "store", n,
                 int((time.monotonic() - t0) * 1000))
        return FileResponse(path, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                            headers={"Content-Disposition": f'attachment; filename="{cfg["file"]}_{label}.xlsx"'},
                            background=BackgroundTask(os.unlink, path))
    except ApiError:
        os.unlink(path)
        raise
    except Exception as e:
        log.error("[aks plan360 export] error: %s", e)
        try:
            os.unlink(path)
        except OSError:
            pass
        raise ApiError(500, "Export failed: " + str(e))
    finally:
        with _export_lock:
            _export_active -= 1
