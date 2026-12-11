# V2 planning module (DFS portal) - reference for V2 Ask

Written 11-Dec-2026 from branch main of https://github.com/V2-Application/sale-plan (the DFS / planning portal). Each section
lists the DFS files it was written from; a daily check warns when one of them changes. Plan NUMBERS are always read live
from Snowflake - this file only explains how they are calculated and where they live. Where the DFS docs and the code
differ, this follows the code.

## Planning overview - which plan, which page, which table, which is live
Database V2RETAIL. Schemas: AKS_BRONZE = uploads; AKS_SILVER = inputs, reference facts, masters (SLV_*); AKS_GOLD = plan outputs and live views; AKS_OPS = save logs, approvals, runs, jobs; BRONZE = team auto-gondola (D-weekly / D-monthly) objects.
General rule: a plan run = a SESSION_ID (or RUN_ID) in the output table + one row in a save / run log; approval = one row per month naming the approved session; "live" = the approved copy or view. Always use the LIVE object for "the plan", and say which run / session and its date when you use another.
| Plan | DFS menu | Output (runs) | Approval | LIVE object | Topic |
|---|---|---|---|---|---|
| Monthly sale plan (MAJ_CAT) | Sale Plan > Monthly > MAJ | AKS_GOLD.GLD_MONTH_PLAN_RESULT (SESSION_ID), log AKS_OPS.MONTH_PLAN_SAVE_LOG | AKS_OPS.MONTH_PLAN_APPROVAL (FY, FY_MONTH -> SESSION_ID) | AKS_GOLD.GLD_MONTH_PLAN_APPROVED / VW_MONTH_PLAN_LIVE (vetted: VW_MONTH_PLAN_APPROVED_VET) | monthly_sale_plan_month_plan_how_it_is_built |
| Weekly sale plan | Sale Plan > Weekly | AKS_GOLD.GLD_WEEK_PLAN_RESULT, log WEEK_PLAN_SAVE_LOG | none | latest session | weekly_sale_plan_week_plan |
| Day-wise plan | Day Wise Plan | AKS_GOLD.GLD_MONTH_PLAN_DAY_WISE (SESSION_ID) | day-wise live approve per month | AKS_GOLD.GLD_MONTH_PLAN_DAY_WISE_LIVE | day_wise_plan_day_contribution_and_week_wise_roll_up |
| Week-wise plan | Week Wise Plan > Live | AKS_GOLD.GLD_MONTH_PLAN_WEEK_WISE | none | live session per month | same |
| Grid sale plan (size, segment, vendor, fit, colour, MVGR) | Monthly > Grid Sale Plan | AKS_GOLD.GLD_MONTH_PLAN_GRID_<LEVEL>, log AKS_OPS.GRID_PLAN_SAVE_LOG | AKS_OPS.GRID_PLAN_APPROVAL (LEVEL, MONTH_ID) | GLD_MONTH_PLAN_GRID_<LEVEL>_LIVE, VW_GRID_SALE_DISP_<LEVEL>_LIVE | - |
| Auto sale (Ajay) | Auto Sale Plan (Ajay) | AKS_GOLD.AUTO_SALE_AJAY_PLAN, runs AKS_OPS.AUTO_SALE_AJAY_RUN | AKS_OPS.AUTO_SALE_AJAY_APPROVAL | AKS_GOLD.VW_AUTO_SALE_AJAY_LIVE | auto_sale_plan_ajay |
| Auto sale (v2 / New, legacy menu) | hidden | AKS_GOLD.AUTO_SALE_NEW_PLAN, AKS_OPS.AUTO_SALE_NEW_RUN | AUTO_SALE_NEW_APPROVAL | AKS_GOLD.VW_AUTO_SALE_LIVE (still read by MIS) | auto_sale_plan_auto_sale_v2_v3 |
| Monthly transfer-in | TRF-IN Monthly | AKS_GOLD.MTF_IN_PLAN (working) / MTF_IN_PLAN_SAVED, log AKS_OPS.MTF_SAVE_LOG | AKS_OPS.MTF_MONTH_APPROVAL (MONTH_ID -> SESSION_ID) | AKS_GOLD.VW_MTF_IN_PLAN_LIVE | monthly_transfer_in_plan_mtf_trf_in |
| Monthly purchase plan | Purchase Plan Monthly Gap | AKS_GOLD.MTF_PP_PLAN / MTF_PP_PLAN_SAVED | MTF_MONTH_APPROVAL (+ PP vet) | AKS_GOLD.VW_MTF_PP_PLAN_LIVE | monthly_purchase_plan_mtf_pp |
| Sub-level transfer-in / PP | TRF-IN Monthly | MTF_IN_PLAN_SUB / MTF_PP_PLAN_SUB (+ _SAVED) | MTF_MONTH_SUB_APPROVAL | VW_MTF_IN_PLAN_SUB_LIVE, VW_MTF_PP_PLAN_<LVL>_LIVE | sub_level_plans_size_segment_vendor_yarn_weave_fit_colour |
| Weekly transfer-in / PP | TRF-IN Weekly, Purchase Plan Weekly | AKS_GOLD.TRF_IN_PLAN, PURCHASE_PLAN (single current run) | none | the tables themselves | weekly_transfer_in_plan_trf_in |
| Auto PR | Auto PR | AKS_GOLD.AUTO_PR_PLAN, AKS_OPS.AUTO_PR_RUN | - | newest run | auto_pr_purchase_plan_on_the_auto_sale_plan |
| Option PR / CO-OPT PR | OPT PR | AKS_GOLD.GLD_OPT_PR_RESULT, GLD_CO_OPT_*_RESULT | AKS_OPS.CO_OPT_PR_MONTH_APPROVAL | AKS_GOLD.VW_OPT_PR_SEG_LIVE | option_pr_stage_1_opt_pr_store_option_purchase_requirement |
| Space plan | Space Plan | per-save AKS_GOLD.SPACE_PLAN_<period>_<ts>, log AKS_OPS.SP_SAVE_LOG | review accept / reject | AKS_GOLD.GLD_SP_LIVE; Initial Disp-Q AKS_GOLD.VW_SP_INITIAL_DISP_Q | space_plan_fixture_core_fixtures_per_store_x_floor_x_category |
| Display fix | Disp Fix | AKS_GOLD.DISP_FIX_RESULT, AKS_OPS.DISP_FIX_RUN | DISP_FIX_APPROVAL | AKS_GOLD.VW_DISP_FIX_LIVE | - |
| Allocation gondola | /alc-gandola | AKS_GOLD.ALC_RESULT, AKS_OPS.ALC_RUN | approve page | AKS_GOLD.VW_ALC_FIX_LIVE | allocation_gondola_alc_fix |
| Auto gondola (D-weekly / monthly) | Dump Scheduler kinds | BRONZE.ST_FLR_MAJ_CAT_AUTO_GANDOLA_WK / _MO (+ _SAVED) | - | newest SAVED_AT per key | auto_gondola_d_weekly_d_monthly_display_and_fixture_plan |
| NAT / State-SSN model | NAT Model | AKS_OPS.NAT_MODEL_RUN; AKS_GOLD.GLD_STATE_SSN_FIX / GLD_STATE_MAJCAT_FIX by PERIOD | - | per PERIOD | national_model_nat_model_and_state_ssn_state_maj_cat_models |
| Cross-plan | Plan Live 360, Plan Store Live | - | - | AKS_GOLD.VW_PLAN_LIVE_360 (+ _MAT, _RDC, _LINEAGE = source session per plan), AKS_GOLD.PLAN_STORE_LIVE / VW_PLAN_STORE_LIVE | - |
MIS tables Ask can query that come from these plans: AKS_GOLD.PLAN_LIVE_360_MAT, VW_PLAN_LIVE_360_RDC, VW_PLAN_STORE_LIVE, GLD_MONTH_PLAN_DAY_WISE, AUTO_SALE_NEW_PLAN, MTF_IN_PLAN_SAVED and the display-vs-sale view. For a plan figure, prefer these; use this reference to explain them.
Sources: `frontend/src/config/navTree.jsx`, `planning-service/src/routes/akash/salePlan.js`, `planning-service/src/routes/akash/transferInMonth.js`

## Planning calendar, periods and units
- Store calendar: AKS_SILVER.SLV_LYSP_MASTER_PLANNING (ST_CD, CAL_DATE, FY, FY_FY_WK, week start / end, SSN, festivals, LYS_DATE = last-year same day festival-aligned (-350 to -385 days), "LYSM DATE" = -364 (quote the name - it has a space), LY week fields). Views: AKS_SILVER.SLV_DIM_CALENDAR, BRONZE.STG_ST_CALENDAR (LYSM_DATE without space). Loaded by SP_AKS_LYSP_MASTER_LOAD.
- LYSP = last year same period (festival-aligned); LYSM = last year same month (date - 364). The month plan's FINAL_LYSP uses LYSM for configured seasons (AKS_OPS.MTH_REF_FINAL_LYSP_CFG).
- Month numbering: sale-plan FY_MONTH = fiscal ordinal, April = 1 ... March = 12; month ref data uses calendar months; MONTH_YEAR text 'OCT-2026'; space plan PLAN_MONTH 'OCT-26'; transfer-in / purchase / grid MONTH_ID = YYYYMM; space-plan FY text 'YYYY-YY', State-SSN 'YYYY-YYYY'.
- Weeks: fiscal weeks Mon-Sun, up to 53 per year (V_AKS_TRF_WEEK_CALENDAR, WEEK_ID = FY_FY_WK).
- Seasons: SSN-1 FEB-JUN, SSN-2 JUL-AUG, SSN-3 SEP-OCT, SSN-4 NOV-JAN (AKS_SILVER.SLV_SSN_PERIOD, VW_SSN_MONTH). Seasonal (winter) group HW, MW, W, PW (AKS_SILVER.SLV_SEASON_GROUP); MW / HW are treated as W in the plans. Festivals: SLV_FESTIVAL_MASTER / SLV_STORE_FESTIVAL.
- Store status for planning: OLD (opened before the same month last year), OLD-1 (opened in that month last year), NEW, UPC (upcoming). Store universe AKS_SILVER.VW_DIM_STORE_PLANNING (39 plants excluded); store master AKS_SILVER.SLV_DIM_STORE; product (MAJ_CAT level) AKS_SILVER.SLV_DIM_PRODUCT.
- Units: sale plan values in rupees (RXL targets in lakhs); week-wise plan values / 1e5 (lakhs) and qty / 1000; transfer-in / purchase plans in thousands of pieces.
Sources: `ml-engine/app/utils/mtf_window.py`, `ml-engine/app/routes/aks_month_plan_algo.py`

## Reference data loads (procedures feeding the plans)
| Procedure | Writes | What it does |
|---|---|---|
| AKS_SILVER.SP_AKS_MTH_REF_LOAD(FY_YEAR, FY_MONTH, BLOCK, ...) | AKS_SILVER.SLV_FCT_MTH_REF | monthly ACT / LYSP / LYSM sale and stock per store x MAJ_CAT from SAP billing (BRONZE.SAP_VBRP) and ET_STOCK_DATA, with stock carry-forward; rebuilds FINAL_LYSP |
| SP_AKS_DAY_REF_LOAD(from, to, run type, ...) | AKS_SILVER.SLV_FCT_DAY_REF | day-level ACT / LYSP / LYSM per store x MAJ_CAT using the LYS / LYSM date mapping |
| SP_AKS_WK_REF_LOAD(FY_YEAR, WK_FROM, WK_TO) | AKS_SILVER.SLV_FCT_WK_REF | weekly sale and stock buckets |
| SP_AKS_DAY_VAR_REF_LOAD | AKS_SILVER.SLV_FCT_DAY_VAR_REF | store x article x day reference (sale: billing type FP, returns negated, GM = NETWR - WAVWR; stock 0001 / 0006) |
| SP_AKS_DAY_REF_FROM_DVR / SP_AKS_MTH_REF_FROM_DVR | SLV_FCT_DAY_REF(_DERIVED) / SLV_FCT_MTH_REF(_DERIVED) | same reference built from the article-day table |
| SP_PRODUCT_MASTER_SNAP | AKS_SILVER.SLV_PRODUCT_MASTER_SNAP | daily product master snapshot; refuses a load below 98% of the previous row count |
| SP_AKS_OPEN_STOCK_DAILY | SLV_ST_STOCK_LOC_SNAP / META | open-stock snapshots (run by the Dump Scheduler morning chain) |
| SP_AKS_TRF_SALE_QTY_BUILD, SP_AKS_TRF_DISP_QTY_FROM_SPACE_PLAN, SP_AKS_TRF_REV_DISP_QTY_BUILD, SP_AKS_TRF_STORE_STOCK_FROM_STOCK_DATA, SP_AKS_TRF_DEL_PENDING_WK_BUILD | AKS_TRF_*_DERIVED | weekly transfer-in inputs (display from space plan: weeks 1-2 this month, week 3+ next month) |
| AKS_OPS.SP_AUTO_SALE_V2 | auto sale run / plan tables | auto sale projection (see the auto sale topic) |
Scheduling: most loads run from the Dump Scheduler (V2RETAIL.APP_OPS.DUMP_SCHEDULE / DUMP_SCHEDULE_RUN); several Snowflake tasks were suspended in favour of it.
Sources: `db-scripts/581_mth_ref_load_rebuilds_final_lysp.sql`, `db-scripts/571_day_ref_load_replace_window.sql`
## Monthly sale plan (Month Plan) - how it is built
Purpose: sale plan per store x MAJ_CAT x month (Snowflake "AKS" engine; requests with aks_target 'snowflake'). Pages: Sale Plan / Month Plan Explorer in the DFS portal. Generate job: /month-plan-generate-job (job table AKS_OPS.PLAN_JOB) -> aggregate -> save rows per month -> growth fill.
Output: AKS_GOLD.GLD_MONTH_PLAN_RESULT, grain SESSION_ID x FY_MONTH x ST_CD x MAJ_CAT (stage AKS_SILVER.SLV_MONTH_PLAN_RESULT_STAGE, log AKS_OPS.MONTH_PLAN_SAVE_LOG: SESSION_ID, SAVED_AT, MONTHS, STATUS, base months, ROW_COUNT, ALGO_PARAMS_JSON).
Inputs:
- AKS_SILVER.SLV_FCT_MTH_REF - monthly last-year and actual sale / stock per store x category. Plan-month "LYSP" = FINAL_LYSP_* (Season Condition: LYSM for configured seasons, LYSP otherwise - AKS_OPS.MTH_REF_FINAL_LYSP_CFG).
- Store universe AKS_SILVER.VW_DIM_STORE_PLANNING (39 plants excluded); product AKS_SILVER.SLV_DIM_PRODUCT (MAJ_CAT, SEG, DIV, SUB_DIV, SSN, ASP).
- Store RXL (retail target, in lakhs) AKS_SILVER.SLV_STORE_RXL (RXL_VALUE, LYSP_RXL, MONTH_YEAR like 'OCT-2026'); display AKS_SILVER.SLV_STORE_MONTH_DISP.
- Month config AKS_SILVER.SLV_MONTH_PLAN_REF_CONFIG (fiscal month Apr = 1; flags BASE1-4, MIN_RXL_GR, MIN_LYSP, B1_GR..B4_GR; a month not configured = all flags on).
- MAJ_CAT x month % grids in AKS_OPS: MONTH_PLAN_MAJ_MIN_LYSP, MONTH_PLAN_MAJ_MIN_RXL_GR, MONTH_PLAN_MAJ_B1_GR..B4_GR (blank = 0).
- Parameters AKS_SILVER.SLV_SALE_PLAN_ALGO_PARAMS (.monthly): lakh 100000, days = actual days of the month, STR divisor 120, min LYSP 80%, sale-qty cap 200%, base 100%, min RXL 100%. Base periods B1-B4 = (FY, month) lists picked by the user.
Store status (STAT) for a plan month: UPC store -> UPC; no opening date -> OLD; opened before the same month last year -> OLD; opened in that month last year -> OLD-1; otherwise NEW.
LISTING: APP = 1 (but APP with a seasonal SSN in Feb-Jun follows the GM rule); GM = 1 if display value > 0, else 0.
Base averages: average of FINAL_LYSP_* and ACT_* over the chosen base months (TRUNCATE to 6 dp); a base month falling before the store's opening is skipped.
Core formulas:
| Column | Formula |
|---|---|
| REV_LYSP_QTY1 | GM% >= 30%: LYSP qty; else qty x max(0.30, LYSP val / ((val - GM) / 0.7)); floored at 0 (revises low-margin sale) |
| REV_LYSP_QTY2 | if QTY1 > 0 and val > 0: val / ((category sum val / sum QTY1 + ASP) / 2), else QTY1 |
| REV_Bn_ACT_QTY | same GM revision applied to the base period's actual qty |
| Bn_GR_PCT / Bn_VAL_GR_PCT | act qty / LYSP qty - 1; act val / LYSP val - 1 |
| Min LYSP % | grid MAJ_MIN_LYSP_PCT for OLD; 80 for OLD-1 (0 if grid 0); 0 otherwise |
| Bn_INTERNAL_GR (APP) | blend of own growth Z = min(cap, LYSP / Bn LYSP - 1) (peer growth AA for non-OLD: OLD stores of the same reference group), and sub-division growth AE / AF; final = 1 + max(min(ab, hi1), min(ab x mult, hi2)) with mult 0.5 when ab <= -20%, 0 when <= 0, else 1 |
| Bn_SALE_Q | UPC 0; else round(growth x REV_Bn_ACT_QTY x base% , 1 dp) x listing, floored at 0 |
| MIN_RXL_GR_QTY | OLD only: REV_LYSP_QTY2 x (1 + (RXL / LYSP RXL - 1) x grid% / 100) x listing |
| PLAN_QTY (base) | UPC / zero-plan / listing 0 -> 0; else max(min RXL qty, REV_LYSP_QTY2 x min LYSP%, Bn_SALE_Q of each chosen base), 1 dp |
Sources: `ml-engine/app/routes/aks_month_plan.py`, `ml-engine/app/routes/aks_month_plan_rows.py`, `ml-engine/app/routes/aks_month_plan_algo.py`, `ml-engine/app/utils/plan_formulas.py`, `ml-engine/app/routes/month_plan_rows.py`

## Monthly sale plan - final columns (with / without store, winter split)
These AKS overrides produce the columns users see (WITH_STR_FINAL_V/Q is "the sale plan").
| Column | Formula |
|---|---|
| REV_SSN | MW / HW -> W |
| MIN_LYSP_VAL_QTY (AZ) | APP with ASP > 0: max(LYSP val / ASP, 0) x listing x min LYSP% |
| PLAN_QTY | 0 if UPC / zero-plan / not listed; else max(base plan qty, AZ, max Bn_GR_PCT_QTY), 1 dp |
| PLAN_VAL | PLAN_QTY x ASP |
| Bn_GR_PCT_QTY | OLD only: REV_LYSP_QTY2 x min(1 + value growth, grid MAJ_Bn_GR_PCT / 100) |
| SALE_WITH_STR_Q | display / 120 x days in month (STR = display-based sale); 0 when BGT_SALE_AVG_QTY > 0 |
| AVG_MIX_VAL | non-OLD: average PLAN_VAL > 0 of OLD stores whose REF_GRP_OLD = this store's REF_GRP_NEW (same month, category) |
| AVG_MIX_CNT_PCT | AVG_MIX_VAL / store total |
| BGT_SALE_AVG_VAL | OLD: PLAN_VAL; else max(PLAN_VAL, AVG_MIX_CNT_PCT x RXL x 1 lakh); x listing |
| RETAIL_FINAL_V | max(MIN_LYSP_VAL, BGT_SALE_AVG_VAL / store total x RXL x 1 lakh) x listing - spreads the store RXL target across categories |
| W_SALES / SALE_VAL_WITH_WINTER | winter (W) categories get share of RXL x max(LYSM winter share, budget winter share); non-winter share the rest |
| WO_STR_FINAL_V | Oct / Nov / Dec: max(SALE_VAL_WITH_WINTER, growth value, min(MIN_LYSP_VAL, LYSP val)); other months: max(growth value, RETAIL_FINAL_V) |
| WO_STR_FINAL_Q | WO_STR_FINAL_V / ASP |
| SALE_Q_LESS_GM | January: W x 0.85/0.65, PW x 0.8/0.7 (lower-margin uplift); else WO_STR_FINAL_Q |
| WITH_STR_FINAL_Q | (SALE_WITH_STR_Q if SALE_Q_LESS_GM <= 0 else SALE_Q_LESS_GM) x listing - the final plan qty |
| WITH_STR_FINAL_V | WITH_STR_FINAL_Q x revised ASP (WO_STR_FINAL_V / SALE_Q_LESS_GM, else ASP) - the final plan value |
| AREA / PSF | APF / DENSITY_7FT x display; WITH_STR_FINAL_V / AREA / 30 |
After save, a growth fill writes Bn_MAJCAT_OWN_GR, Bn_MAJCAT_PEER_GR, ST_MAJCAT_GR_PCT, SUBDIV_* growth (stored as 1 + growth) and LYSM_SALE_*.
Sources: `ml-engine/app/routes/aks_month_plan_finals.py`, `planning-service/src/routes/akash/salePlan.js`

## Sale plan versions, approval and the live plan
- Every generated plan is a SESSION_ID in AKS_GOLD.GLD_MONTH_PLAN_RESULT, logged in AKS_OPS.MONTH_PLAN_SAVE_LOG (SAVED_AT).
- Approval: AKS_OPS.MONTH_PLAN_APPROVAL - one SESSION_ID per (FY, FY_MONTH), with note and approver; approved rows copied to AKS_GOLD.GLD_MONTH_PLAN_APPROVED (FY, FY_MONTH, ST_CD, MAJ_CAT, APPROVED_BY / AT); journal MONTH_PLAN_VET_LOG.
- LIVE plan = AKS_GOLD.VW_MONTH_PLAN_LIVE: approved months only. A month with no approval is absent - there is NO fallback to the newest save. Say so when a month has no live plan.
- Vetted plan: AKS_GOLD.VW_MONTH_PLAN_APPROVED_VET - VET_WITH_STR_FINAL_V/Q = vetted value (AKS_SILVER.SLV_MONTH_PLAN_LIVE_VET) when vetted after approval, else the approved value.
- Latest unapproved plan = newest SESSION_ID by SAVED_AT in MONTH_PLAN_SAVE_LOG.
- MIS reads: AKS_GOLD.VW_PLAN_STORE_LIVE (SALE_BGT_Q / V per month x store x category), AKS_GOLD.PLAN_LIVE_360_MAT (sale plan with / without store, transfer-in, display), AKS_GOLD.GLD_MONTH_PLAN_DAY_WISE (day-wise).
- Weekly plan (AKS_GOLD.GLD_WEEK_PLAN_RESULT, log AKS_OPS.WEEK_PLAN_SAVE_LOG): no approval flow exists.
Sources: `planning-service/src/routes/akash/salePlan.js`, `db-scripts/413_month_plan_approved_table.sql`

## Weekly sale plan (Week Plan)
Store x MAJ_CAT x FY_WEEK, same helpers as the monthly plan but simpler: no listing flag, no winter split, no January GM uplift, no MAJ_CAT grids. Inputs AKS_SILVER.SLV_FCT_WK_REF, SLV_STORE_WEEK_RXL, SLV_STORE_WEEK_DISP, SLV_WEEK_PLAN_REF_CONFIG, calendar SLV_DIM_CALENDAR. Week = 7 days; special store HO25 and division KIDS still active on weekly.
| Column | Formula |
|---|---|
| PLAN_QTY / PLAN_VAL | as monthly base plan; x ASP |
| AVG_MIX_VAL / AVG_MIX_CNT_PCT | average PLAN_VAL > 0 of OLD stores in the reference group (and state); share of store |
| BGT_SALE_AVG_VAL | UPC: share x RXL; OLD: PLAN_VAL; else max(PLAN_VAL, share x RXL x 1 lakh) |
| RETAIL_FINAL_V | share x max(RXL x 1 lakh, store total, 0) |
| WO_STR_FINAL_V | 0 if RXL <= 0; else max(share x RXL x 1 lakh, REV_LYSP_QTY2 x min LYSP% x ASP, 0) |
| SALE_WITH_STR_Q | display value / 120 x 7 |
| WITH_STR_FINAL_Q / V | max(SALE_WITH_STR, WO_STR_FINAL) |
| PSF | WITH_STR_FINAL_V / AREA / 30 (/30 even for weeks) |
Weekly budget qty in the fetch: OLD = max(LYSP val / Bn LYSP val x Bn act qty for B1-B4, B4 LYSP qty x 0.8, B3 LYSP qty x 0.8, 0); others = state averages of OLD stores.
Output AKS_GOLD.GLD_WEEK_PLAN_RESULT (SESSION_ID, FY_WEEK, ST_CD, MAJ_CAT).
Sources: `ml-engine/app/routes/aks_week_plan.py`, `ml-engine/app/routes/aks_week_plan_rows.py`, `ml-engine/app/routes/week_plan_rows.py`

## Day-wise plan, day contribution and week-wise roll-up
Day Wise Contribution (AKS_SILVER.SLV_DAY_WISE_CONTRIBUTION, store x category x day):
- LYSP / LYSM day share = positive day value / month total; SSN_SALE_V uses LYSM for HW / MW / W, LYSP otherwise.
- OLD store uses its own; NEW uses the average of all stores for that category x day.
- INITIAL = max(0.75 x sub-division-season share, own share); FINAL_DAY_CONTRI = INITIAL / month total per store x category.
Day-wise plan (AKS_GOLD.GLD_MONTH_PLAN_DAY_WISE, from a chosen SESSION_ID of GLD_MONTH_PLAN_RESULT):
- Day value = month value x FINAL_DAY_CONTRI (store's own curve; else its reference store's; a category with all-zero shares uses the store's average curve). Applies to WITH_STR_FINAL_V/Q, SALE_WITH_STR_Q/V, LYSP_SALE_V, DISP_VALUE, PLAN_QTY.
- BUDGET_WITH_STR_FINAL_V/Q = the month value (not split).
- Approved sessions refresh AKS_GOLD.GLD_MONTH_PLAN_DAY_WISE_LIVE; unapproving removes them. Filter SESSION_ID (or use the LIVE table).
Week-wise (AKS_GOLD.GLD_MONTH_PLAN_WEEK_WISE): sum of days per SESSION_ID x FY_WEEK x store x category; values / 1e5 (lakhs), qty / 1000; a week's month = month of its mid-date; one live session per month (sessions with values, newest update). Feeds the weekly transfer-in plan.
LYSP mapping: AKS_SILVER.SLV_LYSP_MASTER_PLANNING (CAL_DATE, LYS_DATE festival-aligned -350 to -385 days, "LYSM DATE" = -364). Day sale reference SP_AKS_DAY_VAR_REF_LOAD -> AKS_SILVER.SLV_FCT_DAY_VAR_REF (store x article x day; sale from BRONZE.SAP_VBRP billing type FP, qty negated for returns, GM = NETWR - WAVWR; stock ET_STOCK_DATA 0001 / 0006); rolled to SLV_FCT_DAY_REF and SLV_FCT_MTH_REF (FINAL_LYSP rebuilt).
Sources: `planning-service/src/routes/akash/salePlan.js`, `db-scripts/610_day_var_ref_single_source.sql`, `db-scripts/611_day_ref_from_day_var_ref.sql`, `db-scripts/612_mth_ref_from_day_var_ref.sql`

## Auto sale plan (Auto Sale v2 / v3)
Procedure V2RETAIL.AKS_OPS.SP_AUTO_SALE_V2(as_of, months, approve, by, run_id, today). Output AKS_GOLD.AUTO_SALE_NEW_PLAN (RUN_ID x MONTH_YEAR x ST_CD x MAJ_CAT; BGT_Q/V, MTD_Q/V, L7_Q/V, L30_Q/V, AUTO_Q/V, FINAL_Q/V ...), runs in AKS_OPS.AUTO_SALE_NEW_RUN (STATUS RUNNING / DONE / SHADOW / HELD / FAILED ...), live run per month in AKS_OPS.AUTO_SALE_NEW_APPROVAL.
Parameters: newest row of AKS_OPS.AUTO_SALE_V2_PARAMS - months 5, STR days 120, NEW-2 age factor 0.7 for stores open < 28 days, v3: bgtMode 'achievement', trend weight [0.6, 0.4, 0.2], budget weight [0.3, 0.4, 0.4], LY weight [0.1, 0.2, 0.4], scale [0.94, 0.92, 0.90] by month ahead, RXL scaling off.
Budget = approved month plan session (else newest saved; else BRONZE.ST_MAJ_CAT_MONTH_WISE_SALE_BUDGET).
| Column | Formula |
|---|---|
| BGT_PD | budget qty / days in month |
| ACH_ST | store achievement = last-28-day sale / pro-rated budget, clamped 0.2-3 |
| ACH_SC | (category sale + ACH_ST x budget) / (2 x budget), clamped 0.1-5 |
| BA_PD | budget per day x ACH_SC (else L28 per day) |
| LYG_PD | last-year same-period sale per day x store growth (when growth 0.33-3), else L28 x category LY ratio |
| BLEND_PD | scale x (trend weight x trend per day [x 0.7 NEW-2] + budget weight x BA_PD + LY weight x LYG_PD) |
| STR_PD | display / 120 when no sale in last 7 days |
| AUTO_PD | UPC: budget per day; else max(BLEND_PD, STR_PD, 0) |
| AUTO_Q | current month: MTD qty + AUTO_PD x remaining days (GM with no display = 0); later months: AUTO_PD x days |
| FINAL_Q / FINAL_V | FINAL_V = AUTO_V (RXL off); FINAL_Q = FINAL_V / ASP (no display in current month -> MTD qty) |
| REF_USED | UPC BGT / NO DISP / NONE / DISP FLOOR / TREND+BGT / TREND |
Approve modes: NO / SHADOW compute only; DRY adds guards (row share, no negative FINAL_Q, national value change, category mix) and marks HELD on failure; YES also sets the live run. Latest run = newest DONE run; official = approval table.
Sources: `db-scripts/433_aks_auto_sale_v2_engine.sql`, `db-scripts/437_aks_auto_sale_v3_formula.sql`, `planning-service/src/routes/akash/autoSaleNew.js`

## Auto sale plan (Ajay)
Separate engine (does not change Auto Sale Live, MIS or Auto PR). Tables AKS_OPS.AUTO_SALE_AJAY_RUN, AKS_GOLD.AUTO_SALE_AJAY_PLAN, AKS_OPS.AUTO_SALE_AJAY_APPROVAL; live view AKS_GOLD.VW_AUTO_SALE_AJAY_LIVE (approved months only). Latest run = newest RUN_ID with STATUS 'DONE'.
Defaults: revised-GM 30% (factor 0.70, min 0.30), NEW-2 age 0.70 / NEW-1 0.90, season floor W 1 / PW 1 / OC-S-A 0.30, base budget factor W / PW 0.5, cap 3 x L7, L30 floor 0.30, STR 120 days, auto GM 30%, min floor PSF 5.
Current month: daily rate IC = UPC budget per day; if L7 > 0: min(max(L7 rate x age x season floor, budget x base factor), 3 x L7 rate); else max(0.30 x L30 rate, ...); AUTO_Q = MTD qty + IC x remaining days; FINAL_V = max(MTD value, AUTO_V share x RXL) (when RXL given); FINAL_Q = FINAL_V / ASP.
Later months: max(budget per day x factor, last rate x (1 + budget growth), display / 120) x days.
Fixture block: INT_FIX = store stock / DENSITY_7FT, AREA = INT_FIX x APF, PSF = GM / AREA, ACH = PSF / max(5, store PSF), AUTO_FIX = INT_FIX x ACH, AUTO_QTY = AUTO_FIX x density.
Sources: `planning-service/src/routes/akash/autoSaleAjay.js`

## Sale budget (weekly budget engine and budget masters)
Engine (store x MAJ_CAT x FY_WEEK): OLD store budget qty = max(base qty, ref1 / ref2 / ref3 qty scaled by LYSP ratio, LYSP base qty x 0.80, LYSP ref3 average qty x 0.80, 0); NEW store = same using averages of OLD stores in the same state x category. Budget value = qty x ASP (store master). (The code's ratio LYSP base / LYSP base is always 100% - the docstring's REF5 differs.)
Budget masters: weekly V2RETAIL.BRONZE.D_WEEKLY_ST_MAJ_CAT_WK_WISE_SALE_BUDGET / _DISP_BUDGET (WK_1..WK_53 qty / value, fixtures, display qty; uploaded). Monthly D_WEEKLY_ST_MAJ_CAT_MONTH_WISE_SALE_BUDGET / _DISP_BUDGET = MAX of the month's weeks ("Build from weeks") - upload only, not read by reports. Auto Sale fallback budget: BRONZE.ST_MAJ_CAT_MONTH_WISE_SALE_BUDGET.
Sources: `ml-engine/app/algorithms/sale_budget.py`, `db-scripts/63_wk_wise_budget_tables.sql`, `db-scripts/99_sf_month_wise_budget_tables.sql`
## Stock planning conventions (units, schemas, month slots, Algo Config)
- Schemas: AKS_SILVER = inputs (SLV_*), AKS_GOLD = plan outputs, AKS_OPS = runs, logs, approvals. Compute warehouse AKS_WH_L.
- UNITS: every transfer-in / purchase plan table (TRF_IN_PLAN, PURCHASE_PLAN, MTF_IN_PLAN, MTF_PP_PLAN, *_SUB, AUTO_PR_PLAN) holds quantities in THOUSANDS of pieces (QTY_UNIT = 1000). Multiply by 1000 for pieces. Auto Sale and OPT PR work in pieces.
- Values are rounded on write to the scale of the target column. A blank season (SSN) is stored as 'NA'.
- Monthly slot window: 15 slots CM_0..CM_14; slot 0 = MIN(MONTH_ID) of AKS_SILVER.SLV_MTF_MONTH_CALENDAR; a month's slot = months between slot 0 and that month.
- Algo Config: parameters come from the latest row of AKS_OPS.MTF_ALGO_PARAMS (PARAMS_JSON, newest UPDATED_AT); missing or unreadable -> code defaults. Winter / seasonal seasons come from AKS_SILVER.SLV_SEASON_GROUP.IS_SEASONAL (seeded HW, MW, W, PW); display-capped seasons = seasonal + OC.
- Every writer deletes its scope first, then checks the grain key has no duplicates.
- Closed / inactive stores (STATUS CLOSED or INACTIVE in AKS_SILVER.SLV_TRF_STORE_MASTER) are excluded from the store plans.
Sources: `ml-engine/app/sfdb.py`, `ml-engine/app/utils/mtf_window.py`, `ml-engine/app/algo_params.py`, `ml-engine/app/routes/aks_transfer_in.py`

## Weekly transfer-in plan (TRF-IN)
Purpose: store x MAJ_CAT x week transfer-in need (port of "TRF IN TEMPLATE.xlsb", sheet ST-TRF-IN PLAN, approved 24-Sep-2026). Run: POST /aks/compute/transfer-in (job type WK_TRF_IN in AKS_OPS.AKS_COMPUTE_JOBS); /run-all-plans runs TRF then PP.
Output: AKS_GOLD.TRF_IN_PLAN, grain ST_CD x MAJ_CAT x FY_YEAR x WEEK_ID, quantities in thousands. No version: each run deletes and rewrites its week range, so the table always holds the latest run.
Inputs:
- Weeks: AKS_SILVER.V_AKS_TRF_WEEK_CALENDAR (Mon-Sun, 53 weeks) + 6 look-ahead weeks. Plan key = FY_YEAR*100 + WEEK_ID.
- Sale and display: AKS_GOLD.GLD_MONTH_PLAN_WEEK_WISE - sale = WITH_STR_FINAL_Q x QTY_DIV / 1000, display = PUR_REV_DISP_QTY (raw = PUR_DISP_QTY). One saved session per week: sessions in AKS_OPS.MONTH_PLAN_SAVE_LOG first, then the one with values, most days, latest update.
- Opening stock: AKS_SILVER.V_AKS_TRF_STORE_STOCK_FROM_MTF at the latest SNAP_DATE, /1000.
- Cover days (AKS_SILVER.SLV_MTF_STORE_COVER_DAYS_LONG) are shown only, not used in any formula.
Columns (week i):
| Column | Formula |
|---|---|
| OP_STK | week 1 = store stock; later weeks = previous week's CL_STK |
| BGT_DISP_CL_Q (DISP_Q_NEXT) | next week's display |
| SALE_Q | this week's sale |
| CW1_SALE_Q / CW2_SALE_Q | sale of week i+1 / i+2 |
| DC_MBQ | sum of sale of weeks i+3 .. i+6 |
| MBQ | BGT_DISP_CL_Q + CW1_SALE_Q + CW2_SALE_Q |
| NET_CF | max(OP_STK, 0) (no shrinkage, NT_ACT = 0 in this engine) |
| TRF_IN_Q | 0 if SALE_Q = 0 and MBQ = 0, else max(MBQ + SALE_Q - NET_CF, 0) |
| CL_STK | max(OP + TRF_IN_Q - SALE_Q, 0) |
| ST_CL_EXCESS_Q / ST_CL_SHORT_Q | max(CL_STK - MBQ, 0) / max(MBQ - CL_STK, 0) |
| GRC_Q | back-filled after the run from AKS_SILVER.AKS_TRF_GRC_WK_DERIVED (latest snapshot) /1000 |
Older SQL Server engine (dbo.TRF_IN_PLAN) used shrinkage round(OP x 8%) x (1 for S/PS else 0.5) and MBQ = next display + sale + sale/7 x 14 days; not the live one.
Order: Month Plan saved to Week Wise -> weekly TRF-IN -> weekly PP. Refuses to run when Week Wise has no rows for the year.
Sources: `ml-engine/app/algorithms/transfer_in_plan_aks.py`, `ml-engine/app/routes/aks_transfer_in.py`, `ml-engine/app/algorithms/transfer_in_plan.py`

## Weekly purchase plan (PP)
Purpose: RDC (DC) x MAJ_CAT x week purchase need (template "DC-TRF OUT PLAN", revised 25-Sep-2026). Run: POST /aks/compute/purchase-plan (job WK_PURCHASE). Needs the weekly TRF-IN first.
Output: AKS_GOLD.PURCHASE_PLAN, grain RDC_CD x MAJ_CAT x FY_YEAR x WEEK_ID, thousands. No version - range overwritten.
Inputs: AKS_GOLD.TRF_IN_PLAN summed per RDC x MAJ_CAT x week; next-4-weeks transfer-out = sum of TRF_IN_Q of weeks starting within 28 days after this week ends; DC / GRT stock AKS_SILVER.V_AKS_TRF_DC_STOCK_FROM_MTF /1000; delivery pending AKS_SILVER.AKS_TRF_DEL_PENDING_WK_DERIVED (latest snapshot, WK_1..WK_53 /1000).
Constants: NT_ACT_GRT 10%, GRT consumption 35% of GRT stock, capped at 30% of transfer-out.
| Column | Formula |
|---|---|
| BIN_CAP | DC team value if > 0, else 35 for SEG APP, else 70 |
| DC_OP_STK_Q | week 1 = DC stock; later = previous BGT_DC_CL_STK_Q |
| TTL_GRT_STK_Q / OP_GRT_STK_Q | week 1 = GRT stock; later = previous NET_SSNL_CL_STK_Q |
| CW_TRF_OUT_Q = TTL_TRF_OUT_Q | sum of store TRF_IN_Q |
| GRT_CONS_Q | max(min(TRF_OUT x 0.30, OP_GRT, TTL_GRT x 0.35), 0) |
| PP_NET_BGT_CF_STK_Q | max(DC_OP_STK_Q, 0) - GRT consumption and delivery pending are NOT added in this engine |
| TRF_OUT_NEXT4_Q | next-4-weeks transfer-out |
| NET_SSNL_CL_STK_Q | max(OP_GRT - GRT_CONS_Q, 0) |
| DC_MBQ | sum of store DC_MBQ |
| BGT_DC_CL_MBQ | min(TRF_OUT_NEXT4_Q, DC_MBQ) |
| POS_PO_RAISED (= BGT_PUR_Q_INIT) | max(BGT_DC_CL_MBQ + TRF_OUT - PP_NET, 0) - the purchase |
| NEG_PO_RAISED | min(BGT_PUR_Q_INIT - DEL_PEND_Q, 0) |
| BGT_DC_CL_STK_Q | max(PP_NET + POS_PO - TRF_OUT, 0) |
| BGT_CO_CL_STK_Q | store closing stock + NET_SSNL + DC closing |
| DC / CO excess, short | DC against BGT_DC_CL_MBQ; CO = sum of store excess / short |
Sources: `ml-engine/app/algorithms/purchase_plan_aks.py`, `ml-engine/app/routes/aks_purchase_plan.py`, `ml-engine/app/algorithms/purchase_plan.py`

## Monthly transfer-in plan (MTF TRF-IN)
Purpose: store x MAJ_CAT x month transfer-in (workbook "ST TRF-IN PR FORMULA.xlsx"). UI: Transfer In (Monthly). Run: POST /aks/compute/transfer-in-month (job TRF_IN); full runs in chunks of 4,000 store-category combos.
Output: AKS_GOLD.MTF_IN_PLAN, grain ST_CD x MAJ_CAT x MONTH_ID, thousands. Live table = one generation only (a full run truncates it). COVER_DAY is NULL after a full run (filled only by scoped runs).
Inputs: months AKS_SILVER.SLV_MTF_MONTH_CALENDAR; sale AKS_SILVER.SLV_MTF_SALE_QTY (CM_0..CM_14); display AKS_SILVER.SLV_MTF_REVISED_DISP_QTY_WIDE; stock AKS_SILVER.SLV_MTF_STORE_STOCK (latest SNAP_DATE); cover days AKS_SILVER.SLV_MTF_STORE_COVER_DAYS; density SLV_MTF_DENSITY (ACC_DENSITY, 0/NULL -> 1).
Defaults (Algo Config can override): cover day 60 when the slot is 0/NULL (30 past the window), month = 30 days, DC-MBQ days 15 with September as the special month, density factor 1000, NT (not-active) factors 0.
| Column | Formula |
|---|---|
| BGT_DISP_CL_Q | next month's display |
| BGT_DISP_OPT | round(display x 1000 / ACC_DENSITY) |
| COVER_DAY | store cover days for the month (default 60) |
| COVER_DAYS_CM1 | days of next month covered: min(end of next month - opening date + 1, COVER_DAY), full month if no opening date |
| COVER_DAYS_CM2 | COVER_DAY - CM1 days if CM1 > 0, else 0 |
| COVER_SALE_QTY | CM1 sale / days x COVER_DAYS_CM1 + CM2 sale / 30 x COVER_DAYS_CM2 |
| BGT_ST_CL_MBQ (MBQ) | COVER_SALE_QTY + BGT_DISP_CL_Q |
| BGT_ST_OP_MBQ | this month's display + this month's sale / 30 x COVER_DAY |
| OP_STK | month 1 = store stock; later = previous BGT_CL_STK |
| NET_BGT_CF | max(OP_STK - NT_ACT_Q, 0) (NT_ACT_Q = 0 by default) |
| TRF_IN_STK_Q | max(0, MBQ + this month's sale - NET_BGT_CF) - the transfer-in |
| TRF_IN_OPT_CNT / TRF_IN_OPT_MBQ | round(TRF x 1000 / BGT_DISP_OPT_MBQ) / TRF x 1000 / count |
| DC_MBQ | September: CM2 sale x 15/30; other months: max(CM1 sale - COVER_SALE_QTY, 0); 0 for UPC (upcoming) stores |
| BGT_CL_STK | max(TRF_IN + NET_BGT_CF - this month's sale, 0) |
| ST_CL_EXCESS_Q / ST_CL_SHORT_Q | against BGT_ST_CL_MBQ |
| SUMMER_GRT_Q | max(previous closing - OP_STK, 0) |
Revised display (prerequisite, "Generate revised display"): for capped seasons REV = min(display, next-6-months sale) when both > 0, else 0; other seasons = max(display, 0); a UPC store opening after the 15th uses next month's display in its opening month. Written to SLV_MTF_REVISED_DISP_QTY.
Plan identity: Save Session copies the live rows to AKS_GOLD.MTF_IN_PLAN_SAVED with SESSION_ID 'S'+timestamp, logged in AKS_OPS.MTF_SAVE_LOG (PLAN_TYPE TRF / PP / TRF_SUB / PP_SUB, MONTHS, FILTER_JSON, SAVED_AT). Approval: AKS_OPS.MTF_MONTH_APPROVAL holds ONE approved SESSION_ID per MONTH_ID (sub-level: MTF_MONTH_SUB_APPROVAL). The official plan of a month = its approved session, read through AKS_GOLD.VW_MTF_IN_PLAN_LIVE (sub-level VW_MTF_IN_PLAN_SUB_LIVE); latest saved = MTF_SAVE_LOG newest SAVED_AT; MTF_IN_PLAN itself = latest unsaved working run. MIS reads AKS_GOLD.MTF_IN_PLAN_SAVED.
Sources: `ml-engine/app/algorithms/transfer_in_month.py`, `ml-engine/app/routes/aks_transfer_in_month.py`, `ml-engine/app/worker/aks_run_trf_in.py`, `planning-service/src/routes/akash/transferInMonth.js`

## Monthly purchase plan (MTF PP)
Purpose: RDC x MAJ_CAT x SSN x month purchase. Run: POST /aks/compute/purchase-plan-month (job PURCHASE), flags useDelPend (PO / delivery pending switch), replaceAll. Order: revised display -> MTF TRF-IN run through end month + 1 (PP needs next month's transfer) -> MTF PP -> Save Session -> Approve.
Output: AKS_GOLD.MTF_PP_PLAN (saved copy MTF_PP_PLAN_SAVED, same session / approval rules as the transfer-in plan), thousands. Live = AKS_GOLD.VW_MTF_PP_PLAN_LIVE (applies the PP vet AKS_OPS.MTF_PP_VET; per level VW_MTF_PP_PLAN_<LVL>_LIVE). Gap page: Purchase Plan Monthly Gap.
Inputs: AKS_GOLD.MTF_IN_PLAN summed per RDC; RDC sale from SLV_MTF_SALE_QTY + store master; DC and GRT stock AKS_SILVER.SLV_MTF_DC_STOCK (latest snapshot); delivery pending AKS_SILVER.SLV_MTF_DEL_PEND; GRT consumption % grid per month x season from Algo Config (default 35%), transfer-out cap 30%.
| Column | Formula |
|---|---|
| BGT_DC_OP_STK_Q | month 1 = DC stock; later = previous DC closing |
| BGT_CF_STK_Q | max(DC opening, 0) |
| TTL_GRT_STK_Q / OP_GRT_STK_Q | month 1 = GRT stock; later = previous + arriving summer GRT |
| CM_TRF_OUT_Q (TTL_TRF_OUT_Q) / "CM+1_TRF_OUT_Q" | store transfer-in this month / next month |
| BGT_DC_MBQ | sum of store DC_MBQ |
| BGT_DC_CL_MBQ | min(next month transfer-out, BGT_DC_MBQ) |
| GRT_CONS_PCT | grid value for month x season, else 0.35 |
| GRT_CONS_Q | min(TTL_TRF_OUT x 0.30, OP_GRT, max(TTL_GRT - NT_ACT_STK, 0) x GRT_CONS_PCT) |
| DEL_PEND_Q | PO delivery pending for the month |
| PP_NET_BGT_CF_STK_Q | BGT_CF_STK_Q + GRT_CONS_Q + DEL_PEND_Q |
| BGT_PUR_Q_INIT | max(0, TTL_TRF_OUT + BGT_DC_CL_MBQ - PP_NET + DEL_PEND_Q) |
| POS_PO_RAISED | max(0, BGT_PUR_Q_INIT - DEL_PEND_Q) - the purchase still to raise |
| NEG_PO_RAISED | min(0, BGT_PUR_Q_INIT - DEL_PEND_Q) - PO already pending beyond need |
| BGT_DC_CL_STK_Q | max(0, PP_NET + POS_PO_RAISED - TTL_TRF_OUT) |
| NET_SSNL_CL_STK_Q | max(OP_GRT - GRT_CONS_Q, 0) |
| BGT_CO_CL_STK_Q | store net closing + NET_SSNL + DC closing; CO excess / short = store + DC |
| GRT_BIN_REQ | OP_GRT / BIN_CAP |
Note: the file's docstring says POS_PO = max(INIT, 0) and 10% / 30% not-active stock; the code subtracts delivery pending and uses 0% - the code is what runs.
Sources: `ml-engine/app/algorithms/purchase_plan_month.py`, `ml-engine/app/routes/aks_purchase_plan_month.py`

## Auto PR (purchase plan on the auto sale plan)
Same monthly purchase-plan algorithm as MTF PP, fed from AKS_GOLD.AUTO_SALE_NEW_PLAN (per RDC x MAJ_CAT x month, /1000: TRF_IN_QTY, BGT_DISP_CL, MBQ, NET_CL_STOCK, EXCESS, SHORT, NET_BGT_CF, DC_MBQ) instead of MTF_IN_PLAN. Run: POST /aks/compute/auto-pr with prRunId and consecutive months, each from one Auto Sale run. DC / GRT stock = SLV_MTF_DC_STOCK, or AKS_GOLD.AUTO_PR_DCSTK for a given dcStkRunId.
Grid levels (size, segment, vendor, yarn, weave, fit, colour, weave 1, GAC from AKS_GOLD.AUTO_SALE_GRID_PLAN; GC_* from AKS_GOLD.VW_AUTO_GENCLR_LONG): DC / GRT stock and delivery pending are split EXACT (by grid value) or by SALE_SHARE (run sale share, equal shares when all zero).
Output: AKS_GOLD.AUTO_PR_PLAN, grain RUN_ID x RDC_CD x MAJ_CAT x GRID_VALUE x MONTH_ID; latest = newest run in AKS_OPS.AUTO_PR_RUN.
Sources: `ml-engine/app/routes/aks_auto_pr.py`, `planning-service/src/routes/akash/autoPr.js`

## Sub-level plans (size, segment, vendor, yarn, weave, fit, colour)
Monthly (live): POST /aks/compute/sub-level-month. Levels MVGR, SZ, SEG, VND, YRN, FIT, CLR, WVE, WEAVE_1. Runs the SAME monthly transfer-in and purchase formulas per (MAJ_CAT, sub-value).
- Inputs: sale AKS_SILVER.SLV_MTF_REV_SALE_QTY_<level>_W (M0..M11), display SLV_MTF_REV_DISP_QTY_<level>_W (R0..R11, capped by next-6-month sale), stock SLV_MTF_SUB_ST_STK_* / SLV_MTF_SUB_DC_STK_*; delivery pending split by RDC sale share.
- Vendor (VND) and colour (CLR): no bottom-up transfer-in; purchase = MAJ_CAT MTF_PP_PLAN x national contribution % (renormalised per MAJ_CAT x month), so the MAJ_CAT PP must exist first.
- Prerequisite "Generate seg qty": sale per value = SALE_QTY x CONT_PCT from AKS_SILVER.SLV_MTF_ST_CONT_<dim>; window max 12 months.
- Output: AKS_GOLD.MTF_IN_PLAN_SUB and MTF_PP_PLAN_SUB (sessions TRF_SUB / PP_SUB, approval MTF_MONTH_SUB_APPROVAL).
- Order: contribution % -> generate seg qty -> sub TRF -> sub PP.
Weekly (older): POST /aks/compute/sub-level, levels MVGR / SZ / SEG / VND, outputs AKS_GOLD.SUB_LEVEL_TRF_PLAN / SUB_LEVEL_PP_PLAN (MBQ = next display + next sale, shrinkage 8%).
Grid naming on production (main): the job bell labels YRN as "FAB_MAIN MVGR_2 (WEAVE)" and WVE as "FAB_MAIN MVGR_1(YARN)".
Sources: `ml-engine/app/algorithms/sub_level_plan_month.py`, `ml-engine/app/routes/aks_sub_level_month_compute.py`, `ml-engine/app/algorithms/sub_level_plan.py`, `ml-engine/app/routes/aks_sub_level_compute.py`, `planning-service/src/routes/akash/salePlan.js`

## Contribution % (CONT, ARS contribution, any-grid contribution)
Three engines:
1. ARS contribution (ml-engine ars_cont): output schema V2RETAIL.AKS_ARS_CONT, tables CONT_PERCENTAGE_<grid>_<YYYY_MM_DD_HHMM> (store) and CONT_PERCENTAGE_<grid>_CO_<tag> (company); latest = table name descending. History windows L7D, L30D, L18M; stock = ET_STOCK_DATA storage locations 0001+0006+0017, sale = DAY_WISE_ST_VAR_SALE.
   - STK = (opening + closing)/2; FIX = STK x 1000 / AVG density; STOCK_CONT% and SALE_CONT% = positive-only shares within store x MAJ_CAT.
   - ALGO = min(SALE_CONT x (5 if SALE_CONT < 5% else 3), max(SALE_CONT x (1 + (PSF achievement - 1) x g), SALE_CONT x 0.5, 0)), g = 2 for vendor, else 1; INITIAL AUTO CONT% = ALGO / sum, 4 dp.
   - Store chain: NAT CONT% -> BGT CONT% = NAT x 0.5 (OLD stores) or 0.7 -> AUTO-1 by season (W/PW use last season, S/A/OC use L30D) -> ... -> NEW stores borrow from peers of their reference group -> values < 1% dropped -> FINAL ST CONT% normalised per store x MAJ_CAT. BGT CONT% (FINAL) = merchandiser input if given, else auto.
2. Any-grid contribution (port of workbook V-0018): POST /aks/cont-grid/execute; outputs AKS_GOLD.GLD_CONT_ST_GRID (per store x MAJ_CAT) and GLD_CONT_NAT_GRID (per RDC x MAJ_CAT) by RUN_ID, log AKS_OPS.OPS_CONT_GRID_RUN. Answer column FINAL_CONT. Does not feed TRF / PP directly.
   - Levels: size, segment, colour, fit, vendor, fab_main_mvgr_1, fab_main_mvgr_2, fabric_2. Windows REF-1 L7D, REF-2 L30D, REF-3 L3M, REF-4 L7M (A/OC/S), REF-5 PW (LY Sep-Oct), REF-6 W (LY Nov-Jan), REF-7 L12M fallback. Qty in thousands, value in lakhs.
   - Per window: AVG_Q = (OP+CL)/2 when both > 0 else OP+CL; FIX = AVG_Q x 1000 / density; PSF = GM value x 100000 / area / days; PSF_ACH = PSF / category PSF; ALGO = max(min(SALE_CONT x (2.0 if < 5% else 1.5), max(SALE_CONT x (1 + (PSF_ACH - 1) x 0.5), 0)), SALE_CONT x 0.5, 0) (national: 5.0 / 3.0 / weight 1.0); INIT_CONT = ALGO / sum.
   - Store steps: active flag; minimum cont (big store >= 13,000 sq ft vs small); AUTO1 by season (W -> REF-6, PW -> REF-5, A/OC/S -> REF-4, fallback REF-7); OLD stores: minimum + remainder share, increase bands (<=5% x1.25, <=10% x1.20, <=15% x1.15, else x1.10), normalise keeping minimums; NEW stores: average of donor OLD stores in their reference group; FINAL_CONT = OLD_FINAL for OLD stores, NEW_FINAL otherwise; CHECK_SUM should be 1 +/- 0.005; GAP flag when |difference| > 30%.
3. cont_exec (SQL Server, older): SALE_CONTRI = sale budget x CONTRI from dbo.MASTER_HIER_<dim>_CONT, week -> month by majority of days, output dbo.CONT_EXEC_RESULT.
Sources: `ml-engine/app/ars_cont/algo.py`, `ml-engine/app/routes/aks_cont_any_grid.py`, `ml-engine/app/routes/cont_exec.py`

## Option PR - stage 1 (OPT PR, store option purchase requirement)
Grain store x MAJ_CAT x range segment x month. Snowflake version reads V2RETAIL.AKS_SILVER.SLV_OPT_PR_* (ST_MTH_DISP, ST_MTH_SALE, RDC_GRT_MAP, ST_STK, GRT_CONS_PCT, DISP_CONS_PCT, DC_GRT_MONTHLY, DC_GRT_STK, ACC_DENSITY); SQL Server version saves dbo.OPT_PR_RESULT with log dbo.OPT_PR_SAVE_LOG (latest = last save). Defaults: GRT consumption 25%, display consumption 1.0. Zone = RDC x MAJ_CAT x range segment x month.
| Column | Formula |
|---|---|
| OPT_CNT | round(DISP_VALUE x 100 / OPT_DENSITY) when density > 0 |
| REV_BGT_DISP_Q | OPT_CNT x OPT_DENSITY x DISP_CONS_PCT (else DISP_VALUE x 100) |
| OPT_MBQ | OPT_DENSITY x DISP_CONS_PCT + SALE x 100 / OPT_CNT (else 1) |
| ST_MBQ | max(REV_BGT_DISP_Q + SALE x 100, 0) when display > 0 |
| TR_IN_Q | max(ST_MBQ - store stock x 100, 0) |
| ALGO_TAG_STK | min(store stock x 100, ST_MBQ) |
| GRT allocation | tiers at 35% / 50% / 75% of ST_MBQ: request rounded to OPT_MBQ, shared pro-rata from the zone's GRT pool (GRT stock x consumption %), minimum 0.75 x OPT_MBQ, CEILING to OPT_MBQ |
| DC allocation | same tiers 35/50/75/100% against DC stock after GRT |
| OPT_PR_QTY | remaining = ST_MBQ - (tag stock + GRT alloc) - DC alloc; if > 0, CEILING(remaining / OPT_MBQ) x OPT_MBQ, else 0 |
Sources: `ml-engine/app/routes/opt_pr.py`, `planning-service/src/routes/akash/optPr.js`

## Option PR - stage 2 (CO-OPT-PR)
Built on stage 1 rows with OPT_PR_QTY > 0 (workbook "01-MAJCAT SEG OPT PR WORKING-KOL.xlsb"). Run POST /compute/co-opt-pr-run; views majcat, options, optionpr, batta. Band rounding 500, max 999 options.
- majcat bands: RNG1 = round(MAX x 0.8), RNG2 = x 0.6, RNG3 = x 0.35 (to 500), RNG4 = 1,000 if AVG > 2,000 else 500; store counts per band are approximate (the workbook lookup pointed to a deleted sheet).
- options view (pieces): ST_OPT_CNT = round(display x 1000 / ACC_DENSITY); MBQ = (segment sale + segment display) x 1000 (next-month sale deliberately excluded); TRF_IN = max(MBQ - opening, 0); GRT_Q = min(bottom-up TRF x 0.30, GRT stock, max(TTL_GRT - not-active, 0) x consumption % (default 25%)), not-active = 10% for S/OC/A else 30%; REV_DC_STK = TRF_IN / bottom-up x min(bottom-up, DC+GRT); FINAL_PUR_Q = round(max(TRF_IN - REV_DC_STK, 0)); PUR_Q_OPT = CEILING(purchase / per-option MBQ); months chain closing -> next opening (closing uses TRF_IN, not REV_DC, despite the header comment).
- optionpr: for option line n, store count with ST_OPT_CNT >= n, sale, purchase store count and qty.
- Storage: dbo.CO_OPT_OPTIONS_RESULT / CO_OPT_OPTIONPR_RESULT with RUN_ID = previous max + 1 (CO_OPT_OPTIONS_RUN / CO_OPT_OPTIONPR_RUN, RUN_SCOPE JSON); latest = highest RUN_ID for the scope.
Sources: `ml-engine/app/routes/co_opt_pr.py`

## Stock plan run order and known doc differences
Order: (1) Month Plan saved -> AKS_GOLD.GLD_MONTH_PLAN_WEEK_WISE -> weekly TRF-IN -> weekly PP. (2) Monthly sale / display -> revised display -> MTF TRF-IN (to end month + 1) -> MTF PP -> Save Session -> Approve. (3) Contribution % -> generate seg qty -> sub-level TRF -> sub-level PP (vendor / colour need the MAJ_CAT PP). (4) Auto Sale run -> Auto PR. (5) Segment sub-level -> OPT PR stage 1 -> CO-OPT-PR stage 2.
Where the planning handbook differs from the code (the code runs): store closing MBQ uses cover-day-weighted CM1 / CM2 sale, not next-month sale x cover; GRT consumption is a flat 35% default with a month x season grid (handbook: 0% for W/PW); DC_MBQ = max(CM1 sale - cover sale, 0), September = CM2 x 15/30, capped by next-month transfer-out; the weekly engine does not add GRT / delivery pending to the purchase. docs/SNOWFLAKE_MONTHLY_SALE_TRF_PP_TABLES.md names old BRONZE D_MONTHLY_* tables; the live tables are AKS_SILVER SLV_MTF_* and AKS_GOLD MTF_IN_PLAN / MTF_PP_PLAN.
Sources: `docs/PLANNING-HANDBOOK.md`, `docs/SNOWFLAKE_MONTHLY_SALE_TRF_PP_TABLES.md`
## Space plan (Fixture Core) - fixtures per store x floor x category
Purpose: how many fixtures each store x floor x division x sub-division x MAJ_CAT x season gets, and the initial display quantity. UI: Planning > Space Plan (SP Summary, Fixture Core, Review & Export, SP Saved / Live / Report, Gandola Report, Initial Disp-Q, SP Gap). Run: POST /aks/space-plan.
Inputs (V2RETAIL): last-year sale / stock / GM AKS_SILVER.SLV_FCT_MTH_REF (average over the plan months); floors AKS_SILVER.SLV_SP_STORE_FLOOR (INSTALLED_FIX, ST_TTL_FIX, AREA, APF); min / max AKS_SILVER.SLV_SP_MIN_MAX; national model AKS_SILVER.SLV_SP_NAT_MODEL (only when a period is given); model cons AKS_SILVER.SLV_SP_MODEL_CONS (default 0.5); store flags SLV_SP_STORE_CAT (book-fold, Dimapur); GM min / max AKS_SILVER.SLV_SP_GM_MIN_MAX; Dimapur model AKS_SILVER.SLV_SP_DIMAPUR_MODEL; layout AKS_SILVER.SLV_ST_FLR_SUBDIVISION; budget AKS_SILVER.SLV_SALE_BGT (thousands) or the live month plan AKS_GOLD.VW_MONTH_PLAN_LIVE (WO_STR_FINAL_Q / 1000, V / 100000); previous plan AKS_GOLD.GLD_SP_RESULT; product densities SLV_DIM_PRODUCT (DENSITY_7FT, ACC_DENSITY, BOOK_FOLD_DENSITY, ACP, ASP).
Main steps (space_plan.py):
| Column | Formula |
|---|---|
| APF | store area / store total fixtures (area per fixture) |
| FINAL NAT MODEL | 0 on floor NA, 0 for KIDS winter; GM rows in Dimapur stores use the Dimapur model; else the national model cell (matched by state / puja / winter group, else ALL) |
| div budget fixtures | store division LYSP value / store total x installed fixtures, spread to floors by floor area |
| RAW_FIX (ALGO_1) | floor-division fixtures x the category's LYSP share in the division |
| CONSTRAINED_FIX (ALGO_2) | max(MIN_FIX, min(MAX_FIX, RAW_FIX)) |
| FIX_SUBDIV | floor balance (installed - sum constrained) shared back: surplus by RAW share up to MAX, deficit taken from slack above MIN |
| ALGO_FIX | round(FIX_SUBDIV); STR cap: min(ALGO_FIX, round(next-4-month budget fixtures x share)) |
| MIN_ST_FITMENT_FIX | ALGO_FIX x MODEL_CONS_PCT x 2 (UPC model cons = 1) |
| FINAL_ALGO_FIX | max(max(MIN_FIX, fitment), STR-capped fix); FINAL_FIX_ROUNDOFF = round |
| FINAL_DNSTY | BOOK_FOLD_DENSITY if store area < 10,000 and book-fold store, else DENSITY_7FT |
| DISP_DNSTY | ACC_DENSITY x 1.2 for book-fold stores, else ACC_DENSITY |
| OLD_VS_NEW | FINAL_FIX_ROUNDOFF - previous plan's fix |
| ST-NAT MODEL | national model share of the floor x installed fixtures, rounded in steps: < 0.125 -> MIN_FIX, < 0.25 -> 0.125, < 0.5 -> 0.25, < 3 -> 0.5, else 1 |
| NEXT_4_TTL_BGT_SALE_Q | max(max of the 3-month budget, sum of the 4-month budget) when the gate month has budget, else 0 |
Derived passes (the published columns): ALGO FIX = max of reference auto-fixes x their %; REV-0 / REV-1 / REV-2 share the floor balance after WITH MIN; FINAL ALGO FIX = min(REV_MAX_FIX_1, WITH MIN + REV-2); then three greedy top-up passes against the floor balance (P1 STR cap, P2 GM to REV_MAX_FIX_2, P3 to the store model) give FINAL FIX WITH INC (PUR) (0 on floor NA). Max cap x 1.35 for APP in stores >= 13,500 sq ft.
| Published column | Formula |
|---|---|
| INITIAL DISP-Q | FINAL FIX WITH INC (PUR) x final density (published in AKS_GOLD.VW_SP_INITIAL_DISP_Q) |
| BGT STR PUR | fix x density / (current month budget / 31 x 1000) |
| INITIAL DENSITY CONS% | UPC new store 1; BGT STR > 80 -> 0.65; > 65 -> 0.80; else 1 |
| FINAL DENSITY CONS% | W / PW: by display % of sales (<= 0.40 -> 0.35, <= 0.57 -> 0.50, <= 0.72 -> 0.65, <= 0.85 -> 0.80, else 1); others = INITIAL |
| FINAL DISP QTY | fix x density x FINAL DENSITY CONS% |
Reference blocks (REF1.. LYSP / ACT / BGT): FIX = stock / DENSITY_7FT, area = FIX x APF, GP PSF = GM / area, floor achievement = PSF / max(3, floor PSF x min floor achievement), AUTOFIX = achievement x fix (kept to fix when achievement 0.80-1.30 for GM / APP).
Note: there are two "initial display" columns - INITIAL_DISP_Q (algorithm stage, FINAL_ALGO_FIX x display density) and the published INITIAL DISP-Q (final fix x final density). Use the published one. The docs' density description is wrong; the code is as above.
Sources: `ml-engine/app/algorithms/space_plan.py`, `ml-engine/app/routes/aks_space_plan_compute.py`, `ml-engine/app/routes/space_plan_compute.py`

## Space plan saves, review and the live plan
- Each save = table V2RETAIL.AKS_GOLD.SPACE_PLAN_<period|current>_<YYYYMMDD_HHMMSS> (store x floor x div x sub-div x MAJ_CAT x SSN), logged in AKS_OPS.SP_SAVE_LOG (ID, PLAN_DT, PLAN_MONTH, FILTER_JSON incl. with_floor, TABLE_NAME, STATUS, SAVED_AT, REVIEWED_AT).
- Status PENDING -> ACCEPTED / REJECTED; accepting supersedes other ACCEPTED saves of the same month and floor mode (SUPERSEDED). NULL status counts as ACCEPTED.
- Latest plan of a month for Initial Disp-Q (AKS_GOLD.VW_SP_INITIAL_DISP_Q: PLAN_MONTH, ST_CD, MAJ_CAT, INITIAL_DISP_Q, SAVE_ID, SAVED_AT) = ACCEPTED with-floor save with the newest SAVED_AT.
- AKS_GOLD.GLD_SP_LIVE = ACCEPTED save with the newest REVIEWED_AT (either floor mode). The two can differ - name which one you used.
Sources: `planning-service/src/routes/akash/spacePlan.js`, `planning-service/src/db/spInitialDispQ.js`, `planning-service/src/db/spLive.js`

## Auto gondola (D-weekly / D-monthly display and fixture plan)
Store x floor x MAJ_CAT x week (or month) fixtures and display stock (V2RETAIL.BRONZE tables, no D_WEEKLY_ prefix in current code). Procedures V2RETAIL.BRONZE.AUTO_GANDOLA_RUN_WK / AUTO_GANDOLA_RUN_ALL_WK (month: AUTO_GANDOLA_RUN_MO), built by the auto_gandola workers; run from the Dump Scheduler (kinds plan / gap / monthly_plan). The older D_WEEKLY_RUN procedure is stale (its tables were renamed). Outputs ST_FLR_MAJ_CAT_AUTO_GANDOLA_WK (+ _SAVED_WK, log GANDOLA_SAVE_LOG_WK, SESSION_ID 'sfg_...'); month tables D_MONTHLY_* / ST_FLR_MAJ_CAT_AUTO_GANDOLA_MO. Latest per key = newest SAVED_AT.
Inputs: KPI data ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA (weeks LW, L4W, season, LY season, LYSP week), national model ST_MAJ_CAT_WK_WISE_NAT_MODEL_MASTER (WK_1..53), MAJ_CAT_MIN_MAX_MASTER, Dimapur master, ST_DIV_FIX_MASTER, MAJ_CAT_GM_MODEL_MASTER, floor masters, weights WK_WISE_WEIGHTAGE_REF (LW, L-4WK AVG, SSN-TL-WK AVG, LYSP-SSN-WK-AVG, NAT MODEL, LYSP WK).
| Column | Formula |
|---|---|
| DENSITY | book-fold store + MENS + book-fold category, or store < 10,000 sq ft + book-fold category -> BOOK_FOLD_DENSITY; else normal |
| REV quantity | GM% >= 30%: qty; else qty x max(0.30, value / ((value - GM) / 0.70)) |
| REV_SALE_Q_BASE_ON_ST_GR | LYSP avg week sale (revised) x min(3, 1 + store YTD growth x 0.70) |
| MIN_LYSP_WK_AVG_SALE_Q | max(revised LYSP x 0.80, 0) |
| STK_BASE_FIX / AREA / GP_PSF | avg stock / density; x APF; GM / area |
| ACH% / F_ST_FIX | category PSF / floor PSF; stock fix x ACH% |
| NM_SHARE / FINAL_ST_MODEL_FIX | national model / floor total x floor fixtures, step-rounded, clamped to national min / max (0 on floor NA) |
| MIN_FIX | max(national min, FINAL_ST_MODEL_FIX x NAT MODEL weight) |
| MAX_FIX | max of each reference fix x its week weight (NEW / UPC stores use their reference store); REF_REMARKS = winning reference |
| BAL_FIX / ST_RMN_BAL_FIX | max(MAX_FIX - MIN_FIX, 0); floor balance shared by BAL_FIX |
| INI_FINAL_FIX | min(MIN_FIX + share, national max); REV_MAX = national max x 1.35 for stores > 13,500 sq ft (not GM) |
| FINAL_FIX_ROUNDOFF | step rounding (< 0.125 multiple of min, < 0.25 -> 0.125, < 0.5 -> 0.25, < 3 -> 0.5, else 1); Snowflake rounds INT_ST_FIX_3 (Dimapur re-allocation chain) |
| DISPLAY_STK | FINAL_FIX_ROUNDOFF x DENSITY |
| MIN_STR / SALE_QTY_PD | winning reference stock-to-sale (45 for model ref, floor 10); DISPLAY_STK / MIN_STR |
| FINAL_SALE_Q | max(SALE_QTY_PD, growth-based revised sale, min LYSP, 0) |
| GM_MODEL | GM contribution of the band the store's division fixture count falls in (MAJ_CAT_GM_MODEL_MASTER) |
Sources: `ml-engine/app/worker/auto_gandola_fast.py`, `ml-engine/app/worker/auto_gandola_sf.py`, `ml-engine/app/worker/auto_gandola_month_sf.py`, `docs/BRD_Snowflake_D_Weekly.md`

## Allocation gondola (ALC FIX)
Store fixture allocation per RDC x store x MAJ_CAT (x floor). UI /alc-gandola. Run POST /aks/alc-gandola/run (rdc, run_date, strategy, snapshot). Snapshot AKS_OPS.ALC_SNAPSHOT / ALC_SNAP_INPUT; runs AKS_OPS.ALC_RUN; output AKS_GOLD.ALC_RESULT, ALC_PASS_SUMMARY; live AKS_GOLD.VW_ALC_FIX_LIVE (FINAL_FIX).
Inputs: budget fixtures AKS_SILVER.SLV_SP_ST_MAJCAT_FIX (current month), floor fixtures (installed - C-ART), display per fixture SLV_STORE_MONTH_DISP, auto-gondola fix of last week, MSA / DC / GRT stock, PO pending, min / max, cover days.
Key steps: BP = budget fix; BS = max(last-week auto fix, BP x auto %); MBQ = BP x display per fixture + cover days x sale per day; FR / FN rounded with AKS_OPS.ALC_ROUND_DH24 (< 0.5 -> 0.125, < 1 -> 0.25, < 2 -> 0.5, else 1); ceiling GA = max(BP, min(revised max, FN + MSA fix x headroom)); start fix GC = min(FN, max(old ALC fix, BP - C-ART)). Then strategy passes TOPUP, EXCESS, MSA_HOLD, LEFTOVER_STOCK, GM_INACTIVE, LEVEL_SHORTFALL (AKS_OPS.ALC_STRATEGY_PASS); no floor over capacity, no MAJ_CAT over its MSA, no negative fix.
Sources: `ml-engine/app/routes/aks_alc_gandola.py`, `ml-engine/app/worker/alc_gandola_sf.py`, `ml-engine/app/worker/alc_gandola_sql/presteps.sql`, `ml-engine/app/worker/alc_gandola_passes.py`

## National model (NAT model) and State-SSN / State-MAJ_CAT models
Three different stores - do not mix:
1. AKS_SILVER.SLV_SP_NAT_MODEL (used by the space plan): COMB, PERIOD, DIM_TYPE (FLAT / STATE / WINTER / STATE_PUJA / WINTER_PUJA), DIM_KEY, DIV, SUB_DIV, MAJ_CAT, SSN, MIN_FIX, MAX_FIX, NAT_MODEL. Loaded by NAT model import; one copy per PERIOD (a load replaces its period).
2. AKS_SILVER.SLV_NAT_MODEL_DIM (NAT Model Studio, Planning > NAT Model): national = sum of state rows; puja difference = PUJA fix - NON PUJA fix; winter share = W / MW / PW model / total by winter band x state. Sheet runs AKS_OPS.NAT_MODEL_RUN.
3. State-SSN plane: POST /aks/state-ssn-model/build from V2RETAIL.GOLD.V_GND_PLAN_BASE (auto gondola month) into AKS_SILVER.SLV_SP_STATE_SSN_MODEL and AKS_GOLD.GLD_STATE_SSN_FIX; period from AKS_SILVER.SLV_STATE_SSN_PERIOD_DEF (e.g. '2026-2027 JUL-SEP', national division model default 500); manual overrides AKS_SILVER.SLV_STATE_SSN_MANUAL_OVERRIDE.
| Column | Formula |
|---|---|
| STATE_SSN_AUTO_FIX | state x season auto fix / state total x national division model (500) |
| AUTO_CONT_PCT | AUTO_FIX / national model |
| FINAL_REV_CONT_PCT | manual override where given; the rest (1 - sum of overrides) shared by auto share (equal when auto share is 0) |
| STATE_SSN_FIX | FINAL_REV_CONT_PCT x national model |
| BGT_AUTO_FINAL_FIX / MANUAL_VS_AUTO_FIX | LYSP-month auto share x national; STATE_SSN_FIX - BGT_AUTO_FINAL_FIX |
Checks: contributions sum to 1 per state, fixtures sum to the model. State x MAJ_CAT plane (POST /aks/state-majcat-model/build, needs the State-SSN period): BGT_AUTO_FINAL_FIX = category share within state x season x STATE_SSN_FIX; output AKS_SILVER.SLV_SP_STATE_MAJCAT_MODEL, AKS_GOLD.GLD_STATE_MAJCAT_FIX, MIS view SILVER.VW_MIS_STATE_MAJCAT_FIX; per-state sum = 500.
Sources: `ml-engine/app/routes/nat_model_import.py`, `ml-engine/app/routes/aks_nat_model.py`, `ml-engine/app/routes/aks_state_ssn_build.py`, `ml-engine/app/algorithms/state_ssn_model.py`, `ml-engine/app/algorithms/state_ssn_majcat_model.py`

## GM model, GM min / max and Dimapur model
- GM model master (BRONZE MAJ_CAT_GM_MODEL_MASTER: MAJ_CAT, GND_RNG, CONT; CONT sums to 1 per range): a GM category's contribution is taken from the band its store-division fixture count falls in (week grain); month grain bands on the store's segment fixture total.
- GM min / max (AKS_SILVER.SLV_SP_GM_MIN_MAX by calendar year / month: MIN_FIX, MAX_FIX, MIN_FIX_DIMAPUR, MAX_FIX_DIMAPUR): the space plan takes GM min / max from the national model cell and only the Dimapur pair from this table.
- Dimapur model: store flag IS_DIMAPUR_MODEL = 'Y'; for GM rows in those stores the national model is replaced by the Dimapur model (AKS_SILVER.SLV_SP_DIMAPUR_MODEL by MAJ_CAT x SSN x FY month; weekly master ST_MAJ_CAT_WK_WISE_DIMAPUR_MODEL_MASTER).
Sources: `ml-engine/app/routes/gm_min_max_import.py`, `ml-engine/app/worker/auto_gandola_fast.py`, `ml-engine/app/algorithms/space_plan.py`

## Planogram accessory BOM and MBQ
Accessories (I-rods, shelves, brackets, hangers, tags ...) needed per store from the fixture plan. Upload BRONZE PLANOGRAM_* masters; engine CALL PLANOGRAM_SP_REFRESH_ALL(run_id); sessions PLANOGRAM_SESSION (RUN_ID, PLAN_MONTH); live = RUN_ID in PLANOGRAM_MONTH_APPROVAL for the month.
- Density per 7ft fixture from shelf / stand / rod facings and layers; display stock per fixture = density x fixture breakup.
- Store demand: fixtures = budget fix x fixture %; accessory qty = qty per fixture x fixtures; split to child articles; buffer from rule table (default 0 stands, 5% structural, 10% other).
- MBQ = CEIL(N x (1 + buffer)) (manual override wins); SHORT = max(MBQ - store stock, 0); EXCESS = max(store stock - MBQ, 0); DC / company purchase need = short after DC stock (DH24 + DW01).
Sources: `ml-engine/app/routes/sf_planogram_bom.py`, `planning-service/src/routes/sfPlanogramUpload.js`, `PLANOGRAM/snowflake/30_engine_step1_2.sql`, `PLANOGRAM/snowflake/31_engine_step3_5.sql`

## Weekly display KPI (Weekly Display Plan)
Page /aks/week-display-plan. Build (POST /week-display-kpi-build) writes AKS_SILVER.SLV_WEEK_DISPLAY_KPI_DATA per store x MAJ_CAT for the target week: average sale qty / value / GM over each reference window (LW, L4W, SSN, LY_SSN_AVG, LYSP_MONTH) from AKS_SILVER.SLV_FCT_WK_REF (LYSP columns for LY windows). AVG_STK_Q / V are fixed at 0.
Sources: `planning-service/src/routes/akash/salePlan.js`
