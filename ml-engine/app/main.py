import logging
from pathlib import Path
from dotenv import load_dotenv
# ml-engine/.env by its own path, so the app starts the same from any working directory.
load_dotenv(Path(__file__).resolve().parents[1] / ".env")
# A server that still has the pre-merge mis-service/.env (JWT_SECRET, SMTP_*, DUMP_SCHEDULER_ENABLED ...)
# keeps working: it only fills settings ml-engine/.env does not have. Move them over and delete it.
_legacy_env = Path(__file__).resolve().parents[2] / "mis-service" / ".env"
if _legacy_env.is_file():
    load_dotenv(_legacy_env, override=False)

# Before anything opens a Snowflake connection: parse the CA bundle once per process
# instead of on every connect (1.3 s each, serialized). See app/ssl_ca_cache.py.
from .ssl_ca_cache import install as _install_ssl_ca_cache
_install_ssl_ca_cache()

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

# MIS ml-engine (02-Dec-2026): Snowflake only, and only the routers the MIS app calls.
# The Sale Plan / planning engines (compute, plan, space plan, transfer-in, D-Report,
# sub-level, AKASH mirror ...) and everything on SQL Server were removed; they live in
# the Sale Plan app. Every router below reads Snowflake through app/sfdb.py.
from .routes.health import router as health_router
# /parse/excel (routes/parse.py) is no longer mounted (VAPT 03-Dec-2026): it read ANY file path it was
# given, and its only caller, the Node upload.js, was deleted with mis-service on 02-Dec-2026.
from .routes.sf_gandola import router as sf_gandola_router
from .routes.sf_var_combined import router as sf_var_combined_router
from .routes.sf_mis_report import router as sf_mis_report_router
from .routes.sf_mis_trend import router as sf_mis_trend_router
from .routes.sf_mis_majcat_month import router as sf_mis_majcat_month_router
from .routes.sf_bin_report import router as sf_bin_report_router
from .routes.sf_prod_master import router as sf_prod_master_router
from .routes.sf_vert_inv_art import router as sf_vert_inv_art_router
from .routes.sf_inv_dash import router as sf_inv_dash_router
from .routes.sf_inv_report import router as sf_inv_report_router
from .routes.sf_day_trend import router as sf_day_trend_router
from .routes.sf_day_trend_report import router as sf_day_trend_report_router
from .routes.sf_tna import router as sf_tna_router
from .routes.sf_tna_report import router as sf_tna_report_router
from .routes.sf_var_po import router as sf_var_po_router
from .routes.sf_var_po_report import router as sf_var_po_report_router
from .routes.sf_var_po_pend import router as sf_var_po_pend_router
from .routes.sf_var_po_pend_report import router as sf_var_po_pend_report_router
from .routes.sf_scm import router as sf_scm_router
from .routes.sf_ars_alloc import router as sf_ars_alloc_router
from .routes.sf_alloc_report import router as sf_alloc_report_router
from .routes.sf_alloc_gap import router as sf_alloc_gap_router
from .routes.sf_stmj_gap import router as sf_stmj_gap_router
from .routes.sf_mis_monitor import router as sf_mis_monitor_router
from .routes import mis_freshness as _mis_freshness
from .routes.sf_ceo import router as sf_ceo_router
from .routes.sf_ceo_ops import router as sf_ceo_ops_router

logging.basicConfig(level=logging.INFO)

app = FastAPI(title="MIS ML Engine", version="3.0.0")

# With MIS_FRONT_DOOR=1 (production) app/frontdoor.py applies the real CORS rule; open CORS is only
# for running the engine on its own without it.
from . import frontdoor as _frontdoor  # noqa: E402

if not _frontdoor.ENABLED:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["*"],
        allow_headers=["*"],
    )

# ── Meaningful bodies for unhandled failures ─────────────────────────────────
# Without this, ANY exception a route does not catch answers 500 with the plain-text body
# "Internal Server Error" - which is what the Node side re-throws and the Dump Scheduler records
# on the run row. HTTPException and validation errors keep FastAPI's own handling; the full
# traceback still goes to the console. See app/errors.py.
from .errors import install as _install_error_handler  # noqa: E402

_install_error_handler(app)


# ── Snowflake QUERY_TAG per request ──────────────────────────────────────────
# Stamps the calling module + endpoint onto every Snowflake session this request opens, so the
# Cost Monitor can attribute credits per feature. Pure metadata. See app/sf_query_tag.py.
@app.middleware("http")
async def _tag_snowflake_sessions(request, call_next):
    from .sf_query_tag import for_request, bind, reset
    token = None
    try:
        user = request.headers.get("x-user") or request.query_params.get("saved_by")
        token = bind(for_request(request.method, request.url.path, user))
    except Exception:
        token = None
    try:
        return await call_next(request)
    finally:
        if token is not None:
            reset(token)


# ── Local callers only (30-Sep-2026) ─────────────────────────────────────────
# See app/local_only.py. Defined LAST so Starlette makes it the outermost layer:
# a refused request never reaches a route, the Snowflake tag, or the error handler.
from fastapi.responses import JSONResponse  # noqa: E402
from .local_only import is_local_client, remote_allowed  # noqa: E402


@app.middleware("http")
async def _local_callers_only(request, call_next):
    if remote_allowed():
        return await call_next(request)
    host = request.client.host if request.client else None
    if not is_local_client(host):
        return JSONResponse(status_code=403,
                            content={"error": "The ML engine accepts calls from this machine only."})
    return await call_next(request)


app.include_router(health_router, tags=["health"])
# Only /params, /report-split-levels and /warehouse-size are called by MIS (FY list, split levels).
app.include_router(sf_gandola_router, prefix="/sf-gandola", tags=["sf-gandola"])
# Snowflake > MIS "Variant Article Data": the SALE and STOCK variant tables joined on a UNION base.
app.include_router(sf_var_combined_router, prefix="/sf-var-combined", tags=["sf-var-combined"])
# The MIS report BUILDER - saved definitions re-aggregated over the day-wise facts.
app.include_router(sf_mis_report_router, prefix="/sf-mis-report", tags=["sf-mis-report"])
# Sale Trend / Stock Trend - the same day-wise facts along the time axis.
app.include_router(sf_mis_trend_router, prefix="/sf-mis-trend", tags=["sf-mis-trend"])
app.include_router(sf_mis_majcat_month_router, prefix="/sf-mis-majcat-month", tags=["sf-mis-majcat-month"])
app.include_router(sf_bin_report_router, prefix="/sf-bin-report", tags=["sf-bin-report"])
# PRODUCT MASTER, read-only window onto SILVER.VW_PRODUCT_MASTER.
app.include_router(sf_prod_master_router, prefix="/sf-prod-master", tags=["sf-prod-master"])
# VERTICAL INVENTORY at plant x ARTICLE x SLOC (BRONZE.MIS_VERT_INV_ART).
app.include_router(sf_vert_inv_art_router, prefix="/sf-vert-inv-art", tags=["sf-vert-inv-art"])
app.include_router(sf_inv_dash_router, prefix="/sf-inv-dash", tags=["sf-inv-dash"])
# Saved Inventory Reports over the same slice (BRONZE.MIS_INV_REPORT_DEF).
app.include_router(sf_inv_report_router, prefix="/sf-inv-report", tags=["sf-inv-report"])
# DAY WISE SALE & STOCK TREND - one row per store x variant, seven columns per day.
app.include_router(sf_day_trend_router, prefix="/sf-day-trend", tags=["sf-day-trend"])
app.include_router(sf_day_trend_report_router, prefix="/sf-day-trend-report", tags=["sf-day-trend-report"])
# TNA REPORT - BRONZE.SRM_TNA_REPORT, one row per pending PO line, one block per stage.
app.include_router(sf_tna_router, prefix="/sf-tna", tags=["sf-tna"])
app.include_router(sf_tna_report_router, prefix="/sf-tna-report", tags=["sf-tna-report"])
app.include_router(sf_var_po_router, prefix="/sf-var-po", tags=["sf-var-po"])
app.include_router(sf_var_po_report_router, prefix="/sf-var-po-report", tags=["sf-var-po-report"])
app.include_router(sf_var_po_pend_router, prefix="/sf-var-po-pend", tags=["sf-var-po-pend"])
app.include_router(sf_var_po_pend_report_router, prefix="/sf-var-po-pend-report", tags=["sf-var-po-pend-report"])
# SCM REPORT - the seven supply-chain views in SILVER, one router with the report as a parameter.
app.include_router(sf_scm_router, prefix="/sf-scm", tags=["sf-scm"])
# The ARS allocation run, store x variant (grain is a SESSION, not a date range).
app.include_router(sf_ars_alloc_router, prefix="/sf-ars-alloc", tags=["sf-ars-alloc"])
# ALLOCATION REPORTS - saved reports over BRONZE.ARS_ST_GEN_CLR, always the latest ARS session.
app.include_router(sf_alloc_report_router, prefix="/sf-alloc-report", tags=["sf-alloc-report"])
# The 27 allocation GAP workbooks, filled from the same run the grid above reads.
app.include_router(sf_alloc_gap_router, prefix="/sf-alloc-gap", tags=["sf-alloc-gap"])
# ST-MJ line-item GAP dashboard.
app.include_router(sf_stmj_gap_router, prefix="/sf-stmj-gap", tags=["sf-stmj-gap"])
app.include_router(sf_mis_monitor_router, prefix="/sf-mis-monitor", tags=["sf-mis-monitor"])
# MIS Monitor - Data Freshness: last loaded day / time of every source the reports read (14-Dec-2026).
app.include_router(_mis_freshness.router, prefix="/mis-freshness", tags=["mis-freshness"])
# CEO Command Center: reads the nightly MIS_CEO_* snapshot.
app.include_router(sf_ceo_router, prefix="/sf-ceo", tags=["sf-ceo"])
# Command Center Operations band (08-Dec-2026): one card per MIS module outside the snapshot.
app.include_router(sf_ceo_ops_router, prefix="/sf-ceo", tags=["sf-ceo"])


# ── The MIS web API (/api/*), merged here from the Node mis-service (02-Dec-2026) ─────────────
# See app/api/__init__.py. Every route verifies the caller's token itself.
from .api import http as _api_http  # noqa: E402
from .api import prefs as _api_prefs, home as _api_home, upload as _api_upload  # noqa: E402

from .api import (fest_split as _api_fest, disp_vs_sale as _api_dvs,  # noqa: E402
                  plan_store_live as _api_psl, plan_live_360 as _api_p360)
from .api.security import aks_read_only_block as _aks_read_only_block  # noqa: E402

_api_http.install(app)


# VIEWER PLUS is read-only on every /api/aks-* route (Node's aksReadOnly.js, db-scripts/593).
@app.middleware("http")
async def _aks_read_only(request, call_next):
    body = _aks_read_only_block(request)
    if body is not None:
        return JSONResponse(status_code=403, content=body)
    return await call_next(request)


app.include_router(_api_fest.router, prefix="/api/mis-fest-split", tags=["api"])
app.include_router(_api_dvs.router, prefix="/api/mis-disp-vs-sale", tags=["api"])
app.include_router(_api_psl.router, prefix="/api/aks-plan-store-live", tags=["api"])
app.include_router(_api_p360.router, prefix="/api/aks-plan360", tags=["api"])
from .api import rxl_summary as _api_rxl  # noqa: E402
app.include_router(_api_rxl.router, prefix="/api/aks-plan360", tags=["api"])   # RxL Summary rides the Plan 360 prefix
from .api import saleplan_proxy as _api_sp_proxy  # noqa: E402
app.include_router(_api_sp_proxy.router, prefix="/api/saleplan", tags=["api"])
from .api import saleplan_files as _api_sp_files  # noqa: E402
from .api import saleplan_dumps as _api_sp_dumps  # noqa: E402
app.include_router(_api_sp_dumps.router, prefix="/api/saleplan", tags=["api"])   # dump-now runners, books, templates
app.include_router(_api_sp_files.router, prefix="/api/saleplan", tags=["api"])
from .api import ask_stt as _api_ask_stt  # noqa: E402
app.include_router(_api_ask_stt.router, prefix="/api/saleplan/ceo/chat/stt", tags=["api"])   # Ask voice -> text (Sarvam)
from .api.voice import gateway as _api_voice  # noqa: E402
app.include_router(_api_voice.router, prefix="/api/saleplan/ceo/voice", tags=["api"])   # Ask Voice Call (07-Dec-2026)
from .api import ceo_chat as _api_ceo_chat  # noqa: E402
# Ask / chat first: the more specific prefix must answer before the CEO router's own paths.
app.include_router(_api_ceo_chat.router, prefix="/api/saleplan/ceo/chat", tags=["api"])
from .api import ceo as _api_ceo  # noqa: E402
app.include_router(_api_ceo.router, prefix="/api/saleplan/ceo", tags=["api"])
app.include_router(_api_prefs.table_router, prefix="/api/prefs/table", tags=["api"])
app.include_router(_api_prefs.presets_router, prefix="/api/prefs/col-presets", tags=["api"])
app.include_router(_api_prefs.views_router, prefix="/api/prefs/view", tags=["api"])
app.include_router(_api_home.router, prefix="/api/home", tags=["api"])
app.include_router(_api_upload.router, prefix="/api/upload", tags=["api"])
# Sign-in and the RBAC panel (stage 7): ports of routes/auth.js and routes/admin.js.
from .api import auth as _api_auth, admin as _api_admin  # noqa: E402
app.include_router(_api_auth.router, prefix="/api/auth", tags=["api"])
app.include_router(_api_admin.router, prefix="/api/admin", tags=["api"])
# Dump Scheduler (stage 5). Its crons start only when this process is the front door (below).
from .api import dump_scheduler as _api_dump_sched  # noqa: E402
app.include_router(_api_dump_sched.router, prefix="/api/dump-scheduler", tags=["api"])
# Report Snapshots (09-Dec-2026): registered views copied daily into static tables (docs/REPORT_SNAPSHOTS.md).
from .api import report_snapshots as _api_report_snaps  # noqa: E402
app.include_router(_api_report_snaps.router, prefix="/api/report-snapshots", tags=["api"])
from .api import custom_reports as _api_custom_reports  # noqa: E402
app.include_router(_api_custom_reports.router, prefix="/api/custom-reports", tags=["api"])
# Variant Art Export (16-Dec-2026): uploaded articles of ST-MJ-VAR-ART-RETAIL, downloaded or dumped daily.
from .api import variant_export as _api_variant_export  # noqa: E402
app.include_router(_api_variant_export.router, prefix="/api/variant-export", tags=["api"])
# Gen Art Export (18-Dec-2026): the same at generic article level, on ST-MJ-GEN-CLR-RETAIL.
app.include_router(_api_variant_export.gen_router, prefix="/api/gen-art-export", tags=["api"])
# MIS Store Master (/sf-mis-store-master): the 'mis-store-master' slug of routes/akash/masterData.js
# plus the shared /last-load. The other /api/aks-upload slugs are AKASH pages and stay in Node.
from .api import store_master as _api_store_master  # noqa: E402
app.include_router(_api_store_master.router, prefix="/api/aks-upload", tags=["api"])
# V2Pulse module (09-Dec-2026): the V2 workspace of V2Pulse under /api/v2pulse/*. Mounted ONLY when
# FEATURE_V2PULSE=true - off, no route exists and the app is exactly as before. See app/v2pulse/.
from . import v2pulse as _v2pulse  # noqa: E402
if _v2pulse.enabled():
    from .v2pulse import routes as _v2pulse_routes, jobs as _v2pulse_jobs  # noqa: E402
    app.include_router(_v2pulse_routes.router, prefix="/api/v2pulse", tags=["v2pulse"])
    app.on_event("startup")(_v2pulse_jobs.start)   # no-op unless V2PULSE_JOBS_ENABLED=true
    from .v2pulse.mis import routes as _v2pulse_mis  # noqa: E402  (V2Pulse MIS explorers, phase 2)
    _v2pulse_mis.include(app)


# Security headers, CORS, rate limits, /health - LAST, so it is the outermost layer. A no-op
# unless MIS_FRONT_DOOR=1. See app/frontdoor.py.
_frontdoor.install(app)


# Once listening as the front door (MIS_FRONT_DOOR=1): make sure the
# PST service login exists (insert-only). Best-effort: a failure is logged, never fatal.
@app.on_event("startup")
async def _sf_keep_warm_startup():
    # Logs in once at startup and keeps that connection alive, so sign-in and
    # /api/auth/refresh never wait on a fresh Snowflake login (see sfdb.start_keep_warm).
    from . import sfdb as _sfdb
    _sfdb.start_keep_warm()

    # Read the Report Builder's month lists once now (the Disp vs Sale one takes 6-23 s), so the
    # first Reports page open after a restart does not wait for them. Daemon thread, best-effort.
    import threading

    def _warm_axes():
        try:
            from .routes.sf_mis_report import warm_mv_axes
            warm_mv_axes()
        except Exception as e:  # noqa: BLE001
            logging.getLogger(__name__).warning("month-axis warm-up failed: %s", e)
    threading.Thread(target=_warm_axes, daemon=True, name="mv-axis-warm").start()

    # V2 Ask planning reference: daily check that the DFS planning code it explains has not changed
    # (ask_planning_watch.py; ASK_PLANNING_WATCH=false turns it off).
    from .api import ask_planning_watch as _apw
    _apw.start()



@app.on_event("startup")
async def _front_door_startup():
    if not _frontdoor.ENABLED:
        return
    import asyncio

    def _pst():
        try:
            from .api.pst_proxy_account import ensure_pst_proxy_account
            ensure_pst_proxy_account()
        except Exception as e:  # noqa: BLE001
            logging.getLogger("pst-proxy").error("[pst-proxy] ensure failed: %s", e)
    asyncio.get_running_loop().run_in_executor(None, _pst)
    # Load the saved schedules (daemon thread; DUMP_SCHEDULER_ENABLED=0 registers no crons).
    _api_dump_sched.start()


@app.get("/")
async def root():
    return {"service": "mis-ml-engine", "status": "running", "version": "3.0.0"}
