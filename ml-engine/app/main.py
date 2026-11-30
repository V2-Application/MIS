import os
import logging
from dotenv import load_dotenv
load_dotenv()

# Before anything opens a Snowflake connection: parse the CA bundle once per process
# instead of on every connect (1.3 s each, serialized). See app/ssl_ca_cache.py.
from .ssl_ca_cache import install as _install_ssl_ca_cache
_install_ssl_ca_cache()

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from .routes.compute import router as compute_router
from .routes.transfer_in import router as transfer_in_router
from .routes.purchase_plan import router as purchase_plan_router
from .routes.space_plan_compute import router as space_plan_router
from .routes.sub_level_compute import router as sub_level_router
from .routes.sub_level_month_compute import router as sub_level_month_router
from .routes.etl import router as etl_router
from .routes.parse import router as parse_router
from .routes.export_pivot import router as export_pivot_router
from .routes.month_plan import router as month_plan_router
from .routes.month_plan_rows import router as month_plan_rows_router
from .routes.month_plan_export_rows import router as month_plan_export_rows_router
from .routes.week_plan_rows import router as week_plan_rows_router
from .routes.week_plan import router as week_plan_router
from .routes.week_plan_export_rows import router as week_plan_export_rows_router
from .routes.opt_pr import router as opt_pr_router
from .routes.co_opt_pr import router as co_opt_pr_router
from .routes.transfer_in_month import router as transfer_in_month_router
from .routes.purchase_plan_month import router as purchase_plan_month_router
from .routes.nat_model_import import router as nat_model_router
from .routes.gm_min_max_import import router as gm_min_max_router
from .routes.st_majcat_fix_import import router as st_majcat_fix_router
# STATE-SSN MODEL CONT% — its own plane, deliberately NOT part of the space plan.
# Two routers, one prefix: the importer (POST /state-ssn-model/import, /periods) and the
# read/save/export surface. See db-scripts/315_state_ssn_model.sql for why the tables
# are not named SPACE_PLAN_*.
from .routes.state_ssn_model_import import router as state_ssn_model_import_router
from .routes.state_ssn_majcat_import import router as state_ssn_majcat_import_router
from .routes.state_ssn_ref_snowflake import router as state_ssn_ref_sf_router
from .routes.state_ssn_model import router as state_ssn_model_router
from .routes.datav2_display_plan import router as datav2_router
from .routes.df_gandola import router as df_gandola_router
from .routes.sf_gandola import router as sf_gandola_router
from .routes.sf_kpi import router as sf_kpi_router
from .routes.sf_art_kpi import router as sf_art_kpi_router
from .routes.sf_var_combined import router as sf_var_combined_router
from .routes.sf_mis_report import router as sf_mis_report_router
from .routes.sf_mis_trend import router as sf_mis_trend_router
from .routes.sf_mis_majcat_month import router as sf_mis_majcat_month_router
from .routes.sf_mis_lineage import router as sf_mis_lineage_router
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
from .routes.sf_alloc_gap import router as sf_alloc_gap_router
from .routes.sf_stmj_gap import router as sf_stmj_gap_router
from .routes.sf_mis_monitor import router as sf_mis_monitor_router
from .routes.sf_ceo import router as sf_ceo_router
from .routes.sf_hier import (router_division as sf_division_router,
                             router_seg as sf_seg_router,
                             router_subdiv as sf_subdiv_router,
                             router_flr_division as sf_flr_division_router)
from .routes.sf_flr_revdiv import router as sf_flr_revdiv_router
from .routes.sf_flr_revsubdiv import router as sf_flr_revsubdiv_router
from .routes.sf_flr_seg import router as sf_flr_seg_router
from .routes.sf_month import router as sf_month_router
# D-MONTHLY: the month-grain AUTO GANDOLA engine (distinct from sf_month above, which is a
# read-only roll-up of the already-computed WEEKLY snapshot — this one recomputes per month).
from .routes.sf_monthly import router as sf_monthly_router
from .routes.sf_planogram_bom import router as sf_planogram_bom_router
from .routes.df_division import router as df_division_router
from .routes.df_subdiv import router as df_subdiv_router
from .routes.df_seg import router as df_seg_router
from .routes.sf_bkfld import router as sf_bkfld_router
from .routes.sf_sublevel import router as sf_sublevel_router
# D-MONTHLY companions: the same four read-only views at month grain, rolling up / distributing the
# D_MONTHLY saved plan instead of the weekly one. The three floor roll-ups come from ONE factory.
from .routes.sf_flr_rollup_month import (router_seg as sf_month_flr_seg_router,
                                         router_revdiv as sf_month_flr_revdiv_router,
                                         router_revsubdiv as sf_month_flr_revsubdiv_router)
from .routes.sf_flr_majcat_month import router as sf_month_flr_majcat_router
from .routes.sf_rdc_majcat_month import router as sf_month_rdc_majcat_router
from .routes.sf_sublevel_month import router as sf_month_sublevel_router
from .routes.bgt_data import router as bgt_data_router
from .routes.cont_month import router as cont_month_router
from .routes.cont_exec import router as cont_exec_router
# ── AKASH SIR MODULE (Snowflake mirror) ────────────────────────────────────────
# Per-module aks_* routers are imported here as each phase lands, and mounted
# under the /aks prefix in the include_router block below:
#   P1  aks_master_data      P2  aks_month_plan / aks_week_plan
#   P3  aks_space_plan       P4  aks_transfer_in / aks_purchase_plan
#   P5  aks_opt_pr / aks_co_opt_pr
# They read Snowflake through app/sfdb.py (NOT app/db.py, which is pyodbc/MSSQL).
# ALL aks_* routers are mounted under /aks — never under /compute.
# One agent proposed mounting the monthly routers at /compute ahead of the
# originals, relying on an aks_target flag to fall through. That is unsafe:
# the weekly agent measured that mlPassThrough never stamps aks_target, so a
# shared mount could serve SQL Server data under an AKASH heading — the exact
# failure this migration exists to prevent. A separate prefix cannot do that.
from .routes.aks_month_plan import router as aks_month_plan_router
from .routes.aks_month_plan_rows import router as aks_month_plan_rows_router
from .routes.aks_month_plan_export_rows import router as aks_month_plan_export_rows_router
from .routes.aks_week_plan import router as aks_week_plan_router
from .routes.aks_week_plan_rows import router as aks_week_plan_rows_router
from .routes.aks_week_plan_export_rows import router as aks_week_plan_export_rows_router
from .routes.aks_space_plan_compute import router as aks_space_plan_router
from .routes.aks_sp_formula_workbook import router as aks_sp_formula_workbook_router
from .routes.aks_transfer_in import router as aks_transfer_in_router
from .routes.aks_transfer_in_month import router as aks_transfer_in_month_router
from .routes.aks_purchase_plan import router as aks_purchase_plan_router
from .routes.aks_purchase_plan_month import router as aks_purchase_plan_month_router
# Auto PR (02-Nov-2026): the monthly Purchase Plan algorithm on Auto Sale's data -> AKS_GOLD.AUTO_PR_PLAN.
from .routes.aks_auto_pr import router as aks_auto_pr_router
from .routes.aks_sub_level_compute import router as aks_sub_level_router
from .routes.aks_sub_level_month_compute import router as aks_sub_level_month_router
# The monthly plan at an ARBITRARY grain — ST_CD x MAJ_CAT x <any product-master
# column>. Same two algorithm functions as the eight fixed sub-levels; the
# dimension and its contribution mix are chosen per request instead of built in.
# See db-scripts/344.
from .routes.aks_dyn_grid_month import router as aks_dyn_grid_month_router
# STATE-SSN MODEL CONT% — workbook -> AKS_BRONZE -> AKS_SILVER -> AKS_GOLD.
# Mounted on its OWN prefix, not under /aks/compute: it is a loader and a verifier, not one of
# the parity-proven compute engines below, and the two must not be confused in the route list.

# STATE-SSN and STATE x MAJ_CAT, both WAREHOUSE-DERIVED (no Excel). One module exposes
# both routers because they share the promote, the run log and the period definition;
# the maj-cat plane allocates within the STATE-SSN plane's per-season fix.
# See db-scripts/325 and 326.
from .routes.aks_state_ssn_build import (router as aks_state_ssn_router,
                                         majcat_router as aks_state_majcat_router)
from .routes.aks_nat_model import router as aks_nat_model_router
# Sub-Level Plan for the MONTHLY Sale Plan and the MONTHLY Space Plan — the AKS twin of
# the D-Monthly Sub-Level page, distributing each saved plan across one of the eight
# ST_MAJ_CAT_<SUB>_CONT dimensions. Two routers, one engine; mounted on their OWN
# prefixes rather than /aks/compute because they are read-and-materialise routes, not
# parity-proven compute engines. See db-scripts/359.
from .routes.aks_sublevel_month import (month_router as aks_month_sublevel_router,
                                        space_router as aks_sp_sublevel_router)
# Contribution % at any grid level — the Snowflake port of the ST/NAT MAJ SIZE
# workbook. Its own prefix, not /aks/compute: it PRODUCES a contribution rather than
# consuming one, and it has no MSSQL twin to be parity-proven against.
from .routes.aks_cont_any_grid import router as aks_cont_any_grid_router
# Contribution % (ARS) — the port of the ARS Contribution % module (presets, mappings,
# execute, review, report). Separate from the grid module above: different algorithm,
# own Snowflake schema AKS_ARS_CONT.
from .routes.aks_ars_cont import router as aks_ars_cont_router
# Open Sale > Sale (Day-wise) Export: store x article x day as a ZIP of CSVs (unload + GET).

logging.basicConfig(level=logging.INFO)

app = FastAPI(title="Sale Plan ML Engine", version="2.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# ── Meaningful bodies for unhandled failures ─────────────────────────────────
# Without this, ANY exception a route does not catch — the Snowflake link dropping mid-fetch, the
# warehouse suspending, a statement timeout, a missing grant, MemoryError — answers 500 with the
# plain-text body "Internal Server Error". That string is what the Node side re-throws and what the
# Dump Scheduler records on the run row, so a failed nightly dump reported no cause at all.
# HTTPException and request-validation errors keep FastAPI's own handling; only the unhandled path
# is reworded, and the full traceback still goes to the console. See app/errors.py.
from .errors import install as _install_error_handler  # noqa: E402

_install_error_handler(app)


# ── Snowflake QUERY_TAG per request ──────────────────────────────────────────
# Stamps the calling module + endpoint onto every Snowflake session this request opens, so the
# Cost Monitor can attribute credits per feature instead of guessing from SQL text. Pure
# metadata: it sets a ContextVar and never touches the response. See app/sf_query_tag.py.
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

app.include_router(compute_router, prefix="", tags=["sale-budget"])
app.include_router(transfer_in_router, prefix="/compute", tags=["transfer-in"])
app.include_router(purchase_plan_router, prefix="/compute", tags=["purchase-plan"])
app.include_router(space_plan_router, prefix="/compute", tags=["space-plan"])
app.include_router(sub_level_router, prefix="/compute", tags=["sub-level"])
app.include_router(sub_level_month_router, prefix="/compute", tags=["sub-level-month"])
app.include_router(etl_router, prefix="/etl", tags=["etl"])
app.include_router(parse_router, prefix="/parse", tags=["parse"])
app.include_router(export_pivot_router, prefix="/export", tags=["export"])
app.include_router(month_plan_router, prefix="/compute", tags=["month-plan"])
app.include_router(month_plan_rows_router, prefix="/compute", tags=["month-plan"])
app.include_router(month_plan_export_rows_router, prefix="/compute", tags=["month-plan"])
app.include_router(week_plan_rows_router, prefix="/compute", tags=["week-plan"])
app.include_router(week_plan_router, prefix="/compute", tags=["week-plan"])
app.include_router(week_plan_export_rows_router, prefix="/compute", tags=["week-plan"])
app.include_router(opt_pr_router, prefix="/compute", tags=["opt-pr"])
app.include_router(co_opt_pr_router, prefix="/compute", tags=["co-opt-pr"])
app.include_router(transfer_in_month_router, prefix="/compute", tags=["transfer-in-month"])
app.include_router(purchase_plan_month_router, prefix="/compute", tags=["purchase-plan-month"])
app.include_router(nat_model_router, prefix="/nat-model", tags=["nat-model"])
app.include_router(gm_min_max_router, prefix="/gm-min-max", tags=["gm-min-max"])
app.include_router(st_majcat_fix_router, prefix="/st-majcat-fix", tags=["st-majcat-fix"])
app.include_router(state_ssn_model_import_router, prefix="/state-ssn-model", tags=["state-ssn-model"])
# STATE x SSN x MAJ_CAT plane — same table, GRAIN='STATE_MAJ_CAT'. See
# db-scripts/318_state_ssn_model_majcat.sql.
app.include_router(state_ssn_majcat_import_router, prefix="/state-ssn-model", tags=["state-ssn-model"])
# LYSP/LYSM reference blocks aggregated from Snowflake at (STATE, MAJ_CAT).
# See db-scripts/324_state_ssn_model_ref_majcat.sql.
app.include_router(state_ssn_ref_sf_router, prefix="/state-ssn-model", tags=["state-ssn-model"])
app.include_router(state_ssn_model_router, prefix="/state-ssn-model", tags=["state-ssn-model"])
app.include_router(datav2_router, prefix="/datav2", tags=["datav2-display-plan"])
app.include_router(df_gandola_router, prefix="/df-gandola", tags=["df-gandola"])
app.include_router(sf_gandola_router, prefix="/sf-gandola", tags=["sf-gandola"])
app.include_router(sf_monthly_router, prefix="/sf-monthly", tags=["sf-monthly"])
app.include_router(sf_kpi_router, prefix="/sf-kpi", tags=["sf-kpi"])
app.include_router(sf_art_kpi_router, prefix="/sf-art-kpi", tags=["sf-art-kpi"])
# Snowflake > MIS "Variant Article Data": the SALE and STOCK variant tables (db-scripts/293,
# 294) joined on a UNION base. Replaces the retired /sf-var-kpi, which read the superseded
# 3-family MONTH_WISE_ST_VAR_FIX_KPI_DATA.
app.include_router(sf_var_combined_router, prefix="/sf-var-combined", tags=["sf-var-combined"])
# The MIS report BUILDER - saved definitions re-aggregated over the same day-wise facts.
app.include_router(sf_mis_report_router, prefix="/sf-mis-report", tags=["sf-mis-report"])
# Sale Trend / Stock Trend - the SAME day-wise facts read along the time axis instead of the
# builder's nine anchored windows. Its own router because a trend bucket partitions the range
# while a window is an overlapping lookback, and one query cannot honestly be both.
app.include_router(sf_mis_trend_router, prefix="/sf-mis-trend", tags=["sf-mis-trend"])
app.include_router(sf_mis_majcat_month_router, prefix="/sf-mis-majcat-month", tags=["sf-mis-majcat-month"])
app.include_router(sf_mis_lineage_router, prefix="/sf-mis-lineage", tags=["sf-mis-lineage"])
app.include_router(sf_bin_report_router, prefix="/sf-bin-report", tags=["sf-bin-report"])
# PRODUCT MASTER, read-only. A window onto SILVER.VW_PRODUCT_MASTER - the article master every
# MIS page already enriches from - so an MIS reader can look an article up without leaving the
# module. No uploader, and not as a policy: it is a VIEW over SAP, not a workbook, so there is
# no file to load. Not AKS_SILVER.SLV_DIM_PRODUCT, which is the uploaded CATEGORY master.
app.include_router(sf_prod_master_router, prefix="/sf-prod-master", tags=["sf-prod-master"])
# VERTICAL INVENTORY at plant x ARTICLE (MATNR) x SLOC, stored in BRONZE.MIS_VERT_INV_ART (~23M rows a
# date). Its plant-level parent page was removed 2026-09-25; sf_vert_inv.py is now only its engine.
app.include_router(sf_vert_inv_art_router, prefix="/sf-vert-inv-art", tags=["sf-vert-inv-art"])
app.include_router(sf_inv_dash_router, prefix="/sf-inv-dash", tags=["sf-inv-dash"])
# Saved Inventory Reports over the same slice (the MIS -> Reports UI), in BRONZE.MIS_INV_REPORT_DEF.
app.include_router(sf_inv_report_router, prefix="/sf-inv-report", tags=["sf-inv-report"])
# DAY WISE SALE & STOCK TREND - the LAST-30-DAYS workbook: one row per store x variant, seven
# columns per DAY (0001/0006 stock Q+V, then the day's sale Q/V/GM). Its own router because the
# report builder models dimensions x sale WINDOWS, and this is days side by side - one column
# per day rather than one row per day.
app.include_router(sf_day_trend_router, prefix="/sf-day-trend", tags=["sf-day-trend"])
app.include_router(sf_day_trend_report_router, prefix="/sf-day-trend-report", tags=["sf-day-trend-report"])
# TNA REPORT - BRONZE.SRM_TNA_REPORT, one row per pending PO line and one block of columns per
# production STAGE. The same shape as the day-wise trend with STAGES on the second axis instead of
# days, and its own router because the source is the SRM extract, not the day-wise facts.
app.include_router(sf_tna_router, prefix="/sf-tna", tags=["sf-tna"])
app.include_router(sf_tna_report_router, prefix="/sf-tna-report", tags=["sf-tna-report"])
app.include_router(sf_var_po_router, prefix="/sf-var-po", tags=["sf-var-po"])
app.include_router(sf_var_po_report_router, prefix="/sf-var-po-report", tags=["sf-var-po-report"])
app.include_router(sf_var_po_pend_router, prefix="/sf-var-po-pend", tags=["sf-var-po-pend"])
app.include_router(sf_var_po_pend_report_router, prefix="/sf-var-po-pend-report", tags=["sf-var-po-pend-report"])
# SCM REPORT - the seven supply-chain views db-scripts/387 publishes in SILVER (scanning per
# hours, HU clearance, PRD, inbound in-transit, the Wazirpur dispatch register, V01 stock and
# picking vs pending). ONE router with the report as a parameter rather than seven: they are the
# same shape - a flat view, a tick-list, a search box, a totals strip - and differ only in a
# column catalogue, which is why REPORTS holds the difference as data.
app.include_router(sf_scm_router, prefix="/sf-scm", tags=["sf-scm"])
# The ARS allocation run, store x variant. Its own router for the same reason Bin Wise has one:
# the grain is a SESSION, not a date range, so the builder's article x store x window model has
# nowhere to put it.
app.include_router(sf_ars_alloc_router, prefix="/sf-ars-alloc", tags=["sf-ars-alloc"])
# The 27 allocation GAP workbooks, filled from the same run the grid above reads.
app.include_router(sf_alloc_gap_router, prefix="/sf-alloc-gap", tags=["sf-alloc-gap"])
# ST-MJ line-item GAP dashboard (MRST-LINE-ITEM-WISE-DASHBOARD-REPORT.xlsb), off the ST-MJ engine.
app.include_router(sf_stmj_gap_router, prefix="/sf-stmj-gap", tags=["sf-stmj-gap"])
app.include_router(sf_mis_monitor_router, prefix="/sf-mis-monitor", tags=["sf-mis-monitor"])
# CEO Command Center (db-scripts/529): reads the nightly MIS_CEO_* snapshot. Additive.
app.include_router(sf_ceo_router, prefix="/sf-ceo", tags=["sf-ceo"])
app.include_router(sf_division_router, prefix="/sf-division", tags=["sf-division"])
app.include_router(sf_subdiv_router, prefix="/sf-subdiv", tags=["sf-subdiv"])
app.include_router(sf_flr_division_router, prefix="/sf-flr-division", tags=["sf-flr-division"])
app.include_router(sf_flr_revdiv_router, prefix="/sf-flr-rev-division", tags=["sf-flr-rev-division"])
app.include_router(sf_flr_revsubdiv_router, prefix="/sf-flr-rev-subdivision", tags=["sf-flr-rev-subdivision"])
app.include_router(sf_flr_seg_router, prefix="/sf-flr-segment", tags=["sf-flr-segment"])
app.include_router(sf_month_router, prefix="/sf-month-plan", tags=["sf-month-plan"])
app.include_router(sf_planogram_bom_router, prefix="/sf-planogram-bom", tags=["sf-planogram-bom"])
app.include_router(sf_seg_router, prefix="/sf-seg", tags=["sf-seg"])
app.include_router(df_division_router, prefix="/df-division", tags=["df-division"])
app.include_router(df_subdiv_router, prefix="/df-subdiv", tags=["df-subdiv"])
app.include_router(df_seg_router, prefix="/df-seg", tags=["df-seg"])
app.include_router(sf_bkfld_router, prefix="/sf-bkfld-majcat", tags=["sf-bkfld-majcat"])
app.include_router(sf_sublevel_router, prefix="/sf-sublevel", tags=["sf-sublevel"])
app.include_router(sf_month_flr_seg_router, prefix="/sf-month-flr-segment", tags=["sf-month-flr-segment"])
app.include_router(sf_month_flr_revdiv_router, prefix="/sf-month-flr-rev-division", tags=["sf-month-flr-rev-division"])
app.include_router(sf_month_flr_revsubdiv_router, prefix="/sf-month-flr-rev-subdivision", tags=["sf-month-flr-rev-subdivision"])
app.include_router(sf_month_flr_majcat_router, prefix="/sf-month-flr-majcat", tags=["sf-month-flr-majcat"])
app.include_router(sf_month_rdc_majcat_router, prefix="/sf-month-rdc-majcat", tags=["sf-month-rdc-majcat"])
app.include_router(sf_month_sublevel_router, prefix="/sf-month-sublevel", tags=["sf-month-sublevel"])
app.include_router(bgt_data_router, prefix="/bgt-data", tags=["bgt-data"])
app.include_router(cont_month_router, prefix="/cont-month", tags=["cont-month"])
app.include_router(cont_exec_router, prefix="/cont-exec", tags=["cont-exec"])

# ── AKASH SIR MODULE compute engines (P2-P5) ─────────────────────────────────
# Every one of these was proven at zero-difference parity against the MSSQL
# original before being mounted (1.5M+ cells compared across the four engines).
# They import the SAME algorithm functions the originals call, so only the reads
# and the write path differ.
#
# ONE EXCEPTION, STATED RATHER THAN LEFT TO INFERENCE: aks_dyn_grid_month has no
# MSSQL original to be at parity WITH — it is new, Snowflake-only, and there was
# never a dynamic-grain monthly plan on SQL Server. What it does reuse unchanged
# are the sub-level algorithm functions the eight fixed levels run, so its
# FORMULAS are the proven ones even though its grain is not.
for _r in (aks_month_plan_router, aks_month_plan_rows_router, aks_month_plan_export_rows_router,
           aks_week_plan_router, aks_week_plan_rows_router, aks_week_plan_export_rows_router,
           aks_transfer_in_router, aks_transfer_in_month_router,
           aks_purchase_plan_router, aks_purchase_plan_month_router, aks_auto_pr_router,
           aks_sub_level_router, aks_sub_level_month_router,
           aks_dyn_grid_month_router):
    app.include_router(_r, prefix="/aks/compute", tags=["aks-compute"])

# Space Plan exposes POST /aks/space-plan and GET /aks/space-plan/last-run.
app.include_router(aks_space_plan_router, prefix="/aks", tags=["aks-space-plan"])
# Fixture Core formula workbook: GET /aks/space-plan/formula-workbook(/stores).
app.include_router(aks_sp_formula_workbook_router, prefix="/aks", tags=["aks-space-plan"])

# Allocation Gandola (dynamic ALC FIX): POST /aks/alc-gandola/run, GET /aks/alc-gandola/jobs/{id}.
# Reads sources, writes only AKS_OPS / AKS_GOLD ALC_* (db-scripts/411-415).
from .routes.aks_alc_gandola import router as aks_alc_gandola_router
app.include_router(aks_alc_gandola_router, prefix="/aks/alc-gandola", tags=["aks-alc-gandola"])

# RDC Category Review refresh: POST /aks/rdc-review/refresh, GET /aks/rdc-review/status.
# Builds a snapshot from Snowflake (app/rdc_review/job.py), writes only AKS_GOLD.RDC_REVIEW_* (db-scripts/529).
from .routes.aks_rdc_review import router as aks_rdc_review_router
app.include_router(aks_rdc_review_router, prefix="/aks/rdc-review", tags=["aks-rdc-review"])

# STATE-SSN MODEL CONT%: import / validate / periods / rows / runs.
# See db-scripts/319-321 and docs/STATE_SSN_MODEL_SPEC.md.
app.include_router(aks_state_ssn_router, prefix="/aks/state-ssn-model", tags=["aks-state-ssn"])
app.include_router(aks_state_majcat_router, prefix="/aks/state-majcat-model",
                   tags=["aks-state-majcat"])
# NATIONAL MAJ_CAT MODEL by dimension type (db-scripts/333). Reads its OWN table,
# never SLV_SP_NAT_MODEL.
app.include_router(aks_nat_model_router, prefix="/aks/nat-model", tags=["aks-nat-model"])

# Sub-Level Plan — one prefix per plan module, because they distribute DIFFERENT plans
# (the saved month-plan session vs. the latest ACCEPTED space-plan save) even though the
# contribution masters and the distribution shape are identical.
app.include_router(aks_month_sublevel_router, prefix="/aks/month-sublevel",
                   tags=["aks-sublevel"])
app.include_router(aks_sp_sublevel_router, prefix="/aks/sp-sublevel", tags=["aks-sublevel"])
# Contribution % (Any Grid). Produces ST/NAT contribution grids into AKS_GOLD; it
# does NOT write the ST_MAJ_CAT_<SUB>_CONT masters the routers above read, so the
# two never contend for the same table.
app.include_router(aks_cont_any_grid_router, prefix="/aks/cont-grid", tags=["aks-cont-grid"])
app.include_router(aks_ars_cont_router, prefix="/aks/ars-cont", tags=["aks-ars-cont"])


@app.get("/")
async def root():
    return {"service": "sale-plan-ml-engine", "status": "running", "version": "2.0.0"}
