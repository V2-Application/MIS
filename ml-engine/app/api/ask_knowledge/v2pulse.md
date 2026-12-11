# V2Pulse - reference for V2 Ask

Written 11-Dec-2026 from branch main of https://github.com/V2-Application/v2-pulse (V2Pulse portal, http://v2pulse.v2retail.com:8881;
main = what is deployed on DataCenter). Each section lists the V2Pulse files it was written from; a daily check warns when one
of them changes. Report NUMBERS are always read live (v2pulse_find / v2pulse_query / run_sql); this file explains how V2Pulse
calculates them and where they live. Where V2Pulse docs and code differ, this follows the code. Some logic lives in Snowflake
procedures / DFS views whose SQL is not in the V2Pulse repo - those are marked "logic not in V2Pulse code": say so instead of
inventing a formula.

## V2Pulse overview - how reports are built, where data lives, how to read a figure
- Data: Snowflake V2RETAIL. V2Pulse's own objects are in schema V2RETAIL.PULSE (views / tables over GOLD, SILVER, BRONZE, AKS_*, RETAIL_HUB, KARMA). Postgres on the app server holds only control data (users, roles, menus, report catalogue, jobs, actions, saved views, cache, the "Pulse Mart" copies).
- Four kinds of report:
  1. MIS explorers (/mis/<id>): one Snowflake table or view per explorer; each column has its own SQL aggregate, evaluated per tree node with GROUP BY GROUPING SETS. Ratios are recomputed from the group's sums on every row and total - a total's % is NOT the average of the rows' %. See topic v2pulse_mis_explorers_shared_engine_how_every_explorer_number_is_computed.
  2. Table reports (Report Library, kind table): a registered SQL template run on Snowflake with the user's store scope; cached up to 12 h until the data changes.
  3. Dynamic reports / dashboards (Power BI-style, bi.dataset): measures sum / avg / count / ratio / growth. ratio = SUM(num)/NULLIF(SUM(den),0); growth = ratio - 1. Snapshot datasets (snapshot_dim set: sales_budget, hero position, AI suggestions, store fill rate, ALC gap, ALC MRST, BM dashboards, Karma emp, PO pending RAG, PR+GRC RAG): with no date filter only the LATEST snapshot date is used; rolled up to month, stock-type measures take the period's last date and flows add up. Never add a snapshot dataset across dates.
  4. Masters (Masters Library, /masters/view/<code>): curated V2RETAIL.PULSE.* views; /summary groups by 1-3 text columns and SUMs every number column.
- Pulse Mart: dataset views copied into Postgres every 15 min (change-checked every 5); served from the copy only after 10 matching shadow checks, back to Snowflake when the copy is over 45 min stale. Numbers are the same either way.
- Schedule rule (owner): every MIS report is rebuilt before 07:30 IST; DFS loads finish ~05:00. Explorer builds tick every 10 min 05:00-15:00 IST.
- Access: roles (EMPLOYEE, EXEC, MIS_CENTRAL, PLATFORM, HR, FINANCE, MERCH, SOURCING, ZONAL_HEAD, REGIONAL_HEAD, AREA_MGR, STORE_MGR ...) auto-assigned from HRMS; store scope = home node + grants expanded down company > zone > region > cluster > store. MIS explorers are company-wide for every role by design. HR grids are HR / EXEC / PLATFORM only.
- Gap-report "3 band" rule (plan gaps): see topic plan_sale_gap_reports_bgt_vs_lysp_bgt_vs_auto_bgt_vs_actual_planning_gap_reports.
Sources: `README.md`, `HANDOVER/HANDOVER.md`, `pulse/modules/bi.py`, `pulse/data/gateway.py`, `deploy/PULSE_MART.md`

## V2Pulse latest build - how to tell the as-of / latest run of each report
Always take the newest row with STATUS = 'OK' ORDER BY STARTED_AT DESC (ids are not monotonic). State the as-of date in the answer.
| Report | Latest-build object |
|---|---|
| ST-MJ Explorer | V2RETAIL.PULSE.STMJ_EXP_META (STATUS, STARTED_AT, AS_OF; W_AS_OF = date of the one-off W_ window snapshot) |
| ST-ARTICLE | PULSE.ST_ART_EXP_META |
| ST-MJ Vertical / ALL-GRID | PULSE.INV_MRST_VERT_META (RUN_ID, AS_OF_DATE, ROWS_V, ROWS_G, MSG) |
| Day Wise Trend | PULSE.DT_TREND_EXP_META |
| PO Variant | PULSE.PO_VAR_EXP_META (PLAN_SIG) |
| Display Gap / Sales Gap (MRST) | PULSE.MRST_GAP_META |
| ST-MJ GAP dashboard | PULSE.STMJ_GAP_META |
| DC MJ / DC GEN | PULSE.DC_RPT_META (STATUS='OK' ORDER BY AS_OF DESC, FINISHED_AT DESC) |
| DFS report copies (Day Wise RXL) | PULSE.DFS_RPT_EXP_META (column TGT) |
| Variant explorer | PULSE.VAR_EXP_META |
| Plan 360 | V2RETAIL.AKS_OPS.PLAN_LIVE_360_STATE |
| CEO cockpit | PULSE.CEO_CKPT_RUN, CEO_CKPT_FRESH (per-source freshness) |
| B&M cockpit / HR cockpit | PULSE.BM_CKPT_RUN / PULSE.HR_CKPT_RUN |
| Audit cockpit | PULSE.AUD_CKPT_META.LAST_REFRESHED / DATA_DATE |
| ALC gap (22 formats) | SILVER.ALC_GAP_BUILD_LOG; RUN_DATE |
| Spec packs (SOP, Yes/No, GND, HRD, AUDX ...) | PULSE.<PFX>_META |
| Loads feeding explorers | V2RETAIL.BRONZE.MIS_LOAD_RUN, V_MIS_LOAD_RUN_STALE |
| Planning / ALC / T&A / SRM live views | MAX of the view's as-of column (APPROVED_AT, AS_OF, RUN_DATE, REPORT_DATE, LOADED_AT, LAST_REFRESHED) |
Explorer readiness: READY_DAY = LEAST(last successful all-store sale TO_DT, last stock TO_DT); a build waits 15 min after the last load; after 07:30 only a new day or a manual rebuild starts one; a failed build retries after 60 min.
Sources: `pulse/modules/mis_var_explorer.py`, `pulse/mis_engine/mis_run_log.py`, `HANDOVER/HANDOVER.md`

## V2Pulse global data traps (apply to every V2Pulse figure)
- Never add stock across sources: CL_Q double-counts SAP + WM; in the vertical explorer SAP / WM / HUB / BCG / PTL are separate sources.
- WERKS includes DCs; ZONE = 'NA' is a real value (DC / non-store), not NULL.
- VW_PRODUCT_MASTER's major-category column is MC_DESC.
- FKDAT_ANA (billing date text) has mixed date formats - use TRY_TO_DATE.
- Units: AKS_GOLD.VW_MIS_DISP_VS_SALE *_V values are lakhs (V2Pulse multiplies by 100000); VW_AUTO_SALE_AJAY_LIVE SALE_V_RXL_CAP is lakhs; DFS planning quantities are thousands (V2Pulse planning views convert to pieces); T&A QTY_K = thousands, VAL_L = lakhs; HR manpower sale = lakhs.
- AKS_SILVER.SLV_FCT_DAY_REF holds future dates with 0 sale - filter to dates up to yesterday.
- BRONZE.MIS_DT_ST_MJ_TR_WIN (the ST-MJ W_ window columns) was a one-off snapshot, not refreshed since early Nov-2026 - quote its W_AS_OF date.
- PULSE.VW_ST_ART_COMBINED breaks when a source's column count changes (fixed by SP_RECREATE_VW_ST_ART_COMBINED).
- ET_STOCK_DATA can lag the DataV2 log by a day.
Sources: `HANDOVER/HANDOVER.md`, `HANDOVER/knowledge/werks-includes-dcs-zone-na.md`, `HANDOVER/knowledge/vw-product-master-majcat-is-mc-desc.md`, `HANDOVER/knowledge/sap-vbrp-fkdat-ana-mixed-format.md`, `HANDOVER/knowledge/vbrp-gm-and-majcat-naming.md`, `HANDOVER/knowledge/sf-et-stock-data-lags-datav2-log.md`

## V2Pulse MIS explorers - shared engine (how every explorer number is computed)
All MIS explorers (/mis/<id>, API /api/v1/mis/<id>) run on one engine. A company-total level COM sits above every explorer's levels.
- Aggregation: /nodes uses GROUP BY GROUPING SETS over the chosen drill path; every tree row and total runs the same column SQL on its own group, so ratios are recomputed from sums (never averaged). On a detail row of a unique-grain explorer SUM/MAX/MIN/AVG(x) become x.
- Formats: v = Rs value, q = quantity, p = percent already x100, x = decimal, d = days / number, f = flag, t = text. Values are not rescaled for display unless the column SQL does it.
- Calculated columns (C_*): a/b is a / NULLIF(b,0) (divide by zero = blank); Excel functions map IF->IFF, IFERROR->COALESCE, ROUNDUP/DOWN->CEIL/FLOOR, MIN/MAX->LEAST/GREATEST_IGNORE_NULLS, SUM->NVL 0, AVERAGE = mean of non-blank, % = /100, ^ = POWER. Totals either add the child rows (tot=sum) or recompute on the totals (tot=calc).
- Month columns: L_<yyyymm>__ (live plan), D_<yyyymm>__ (display vs sale), U_ (purchase plan); ticking one month brings all months (shown as M1 / M2 slots).
- Column filters: numeric lists match ROUND(col,4); "blank" means NULL or 0; filters apply after grouping.
- Linked columns K__* come through PULSE.XLINK_* tables (a parent figure shown or allocated down).
- Layout: admin config in PULSE.<X>_CONFIG (cols, labels, formats, calcs); user presets in <config>_VIEWS; preset library PULSE.MIS_PRESET_LIB_FOLDER / _ITEM (a filed preset is a link).
- Build pattern: META row BUILDING -> GET_DDL of the DFS view with its month-end anchor replaced by the as-of date -> CTAS into <T>_NEW -> no swap if the new table has under 50% of the live rows or stores -> SWAP.
Sources: `pulse/modules/mis_explorer_engine.py`, `pulse/modules/mis_var_explorer.py`, `pulse/mis_engine/README.txt`

## ST-MJ Explorer (store x major category MIS)
- Tab /mis/stmj-explorer. Table V2RETAIL.PULSE.STMJ_EXP (grain ST_CD x MAJ_CAT; as-of AS_OF_DT), META STMJ_EXP_META, config STMJ_EXP_CONFIG. Built by the V2Pulse worker ~05:30 IST.
- Sources: SILVER.VW_MIS_ST_MJ (DFS view; window definitions TD / MTD / L7D / L4W / QTR / YTD / L6M / LYSP month / LYSP season are DFS's - view SQL not in V2Pulse code); store attributes AKS_SILVER.SLV_MIS_STORE_MASTER (ZONE, REG, STATE, RDC, ST_TYP, AREA, OLD_NEW, ST_STAT); W_ columns BRONZE.MIS_DT_ST_MJ_TR_WIN (one-off snapshot, see W_AS_OF); plan L_<yyyymm>__* from AKS_GOLD.VW_PLAN_STORE_LIVE; D_<yyyymm>__* from AKS_GOLD.VW_MIS_DISP_VS_SALE (values lakhs x 100000 -> Rs); floor AKS_SILVER.SLV_SP_FLOOR_DIV.
- Plan / display columns are put on one row per store x maj-cat (row _RN=1 ordered DIV, SUB_DIV, SEG) so a maj-cat split over divisions is not double counted.
| Column | Formula |
|---|---|
| Sale V / Q / GM V / Disc V (window w) | SUM(S_<w>__SALE_V / SALE_Q / GM_V / DISCOUNT_V) |
| GM % | SUM(gm)/NULLIF(SUM(sale_v),0)*100 |
| Disc % | SUM(disc)/NULLIF(SUM(sale_v)+SUM(disc),0)*100 |
| Sell-thru % | SUM(sale_q)/NULLIF(SUM(sale_q)+SUM(TOTAL_STK_Q),0)*100 (TOTAL_STK_Q = total store stock) |
| Plan ach % | SUM(sale_v)/NULLIF(SUM(P_<w>__SALE_PLAN_V),0)*100 |
| MTD ach (H_ columns) | budget-weighted: one row -> its value; else SUM(h*bgt)/SUM(bgt where h not blank) |
| Sale PSF / GP PSF | (SUM(sale_v or gm_v)/days)/NULLIF(area,0); days = MAX(S_<w>__DATA_DAYS); area per window |
| Cover days | SUM(TOTAL_STK_Q)/NULLIF(SUM(S_LAST_4WEEK__SALE_Q)/28,0) |
| LY growth % | (SUM(actual)/NULLIF(SUM(LYSP or LYSM),0)-1)*100 |
| GMROI | SUM(ACT_GM_VAL)/SUM(ACT_AVG_STK_V) |
| PO pending Q / V | sum of the delivery-pending PO columns |
| Age days | DATEDIFF(day, MIN/MAX(date), MAX(AS_OF_DT)) |
| W_ ratios | SUM(IFF(den>0,num,NULL))/SUM(den); STR (W) = SUM(stock)/(SUM(sale_v)-SUM(gm)) i.e. stock over COGS |
| Floor columns (Z_) | counted once per floor; floor GP PSF weighted by FINAL_AREA; ACH = 100 x GP PSF / floor GP PSF |
| Tiles | MTD sale V / Q, GM V, stock Q, L4W qty |
Sources: `pulse/modules/mis_stmj_explorer.py`, `HANDOVER/knowledge/v2pulse-stmj-explorer.md`

## ST-ARTICLE Explorer (store x article)
- Tab /mis/st-art-explorer. Table PULSE.ST_ART_EXP (grain ST_CD x ARTICLE_NUMBER, unique), META ST_ART_EXP_META; page view PULSE.VW_ST_ART_COMBINED adds side tables PULSE.ST_ART_X_* (incl. ALC). Source SILVER.VW_MIS_ST_ARTICAL (read live) + AKS_SILVER.SLV_PRODUCT_MASTER_SNAP. Built after ST-MJ has the same day; side tables by task TASK_REFRESH_ST_ART_X 07:00 / 07:20 IST. The build is refused unless rows = distinct store x article.
- J_* columns carry the store x maj-cat context from STMJ_EXP; J_NPAIR = articles in that store x maj-cat.
| Column | Formula |
|---|---|
| Sale / stock / ratio columns | same SQL as ST-MJ, on article rows |
| PSF area at article level | one pair -> MAX(area), else SUM(area / J_NPAIR) (area shared over the maj-cat's articles) |
| XI_ inventory (maj-cat level) | one store x maj-cat -> MAX(c), else SUM(c / J_NPAIR); XI_PL_FR_PCT = closing / display x100 |
| U_ purchase plan | each plan key counted once (distinct-key sum) |
| XD_ day-trend PSF (TD / L7D / L30D / MTD) | IFF(SUM(AREA)>0, NVL(SUM(sale_v or gm_v or stock_v),0)/SUM(AREA), blank); XD STR = SUM(stock_v)/(sale - GM); averages divide by 1 / 7 / 30 / MTD days |
| Q_ALC__ columns | SUM(value / rows) ; averages = S/N |
| AL__SHORT_Q / EXCESS_Q / FILL | from the linked ALC columns |
Sources: `pulse/modules/mis_st_art_explorer.py`, `HANDOVER/knowledge/v2pulse-st-article-explorer.md`, `HANDOVER/knowledge/st-art-stored-src-table.md`

## ST-MJ Vertical and ALL-GRID explorers (inventory by source)
- Tabs /mis/inv-vert-explorer and /mis/inv-grid-explorer. Tables PULSE.INV_MRST_VERT_DAY (read at SNAP_DATE = ready as-of) and PULSE.INV_MRST_VERT_ALL_GRID; META INV_MRST_VERT_META. Built by PULSE.SP_REFRESH_INV_MRST_VERT (logic not in V2Pulse code), task 06:45 IST + retry 07:15.
- Sources (SRC): SAP = ET_STOCK_DATA, WM = LQUA, HUB = ZWM_PRD_HUB, BCG = ET_ZWM_PRD_BCG_REP_RFC, PTL = ET_ZWM_PTL_STK_RFC. Grain: store x MJ x SRC x storage location (vertical); grid value per grid column, default vendor (grid).
| Column | Formula |
|---|---|
| Quantities | SUM(col) per source - never add sources together (SAP vs WM double count) |
| PL_FR_PCT (vertical) | SUM(PL_CL_Q)*100/NULLIF(SUM(PL_DISP_Q),0) |
| Grid <src>_<measure> | SUM(IFF(SRC='<src>', m, NULL)) |
| PL_CM__FR_PCT (grid) | (SUM(DISP)-NVL(SUM(SHORT),0)+NVL(SUM(EXCESS),0))*100/NULLIF(SUM(DISP),0) |
- PL_SHORT_Q / PL_EXCESS_Q are floored at 0 (deliberately differs from the DFS view). DC / HUB rows show zone 'DC/HUB'; unmapped stores '(not mapped)'. ALL-GRID forces a PICK so stock is not counted once per attribute.
Sources: `pulse/modules/mis_inv_vert_explorer.py`, `HANDOVER/knowledge/v2pulse-inv-vert-grid-explorers.md`, `HANDOVER/knowledge/v2pulse-stmj-vertical-silver-switch.md`, `HANDOVER/knowledge/lqua-snapshot-pipeline.md`

## Day Wise Trend Explorer (store x article x day)
- Tab /mis/day-trend-explorer. Tables PULSE.DT_TREND_EXP (+ DT_TREND_KPI last 31 days, DT_TREND_GND, DT_TREND_FESTIVAL, DT_TREND_SEASON, VW_DT_TREND_CAL); META DT_TREND_EXP_META; worker ~05:30 IST; history from 01-Apr-2025.
- Sources: BRONZE.DAY_WISE_ST_VAR_SALE, BRONZE.DAY_WISE_ST_VAR_STOCK, AKS_SILVER.SLV_PRODUCT_MASTER_SNAP, AKS_SILVER.SLV_DIM_PRODUCT (DENSITY_7FT), RETAIL_HUB.GONDOLA_ACTUALS, SLV_SP_FLOOR_DIV, SLV_SP_STORE_FLOOR.
- Stock: ET = locations 0001, 0002, 0004, 0005, 0006, 0017; PRD = DH24_PRD, DW01_PRD, F_HUBPRD, G_HUBPRD; TRANSIT = 0099 (stores). STK_TOT = ET + TRANSIT + PRD, on the as-of day only. Day KPI stock = 0001 + 0006.
- Calendar: FY Apr-Mar; FY week 1 = 1-Apr to the first Sunday, then Mon-Sun.
| Column | Formula |
|---|---|
| Sale V / Q, GM, Disc; GM %, Disc % | SUM; GM/sale, disc/(sale+disc) x100 |
| ASP | SUM(SALE_V)/SUM(SALE_Q) |
| Days sold (X__DAYS) | COUNT(DISTINCT days with SALE_Q <> 0); per-day averages use days sold |
| PPC (pieces per fixture) | store average area per fixture / MAX(DENSITY_7FT) of the maj-cat |
| SP_AREA | (SALE_Q + day stock Q) x PPC |
| SP average sale | SUM / COUNT(DISTINCT day); average stock and area divide by days with value > 0 |
| SP PSF | IFF(SUM(SP_AREA)>0, NVL(SUM(value),0)/SUM(SP_AREA), blank); SP STR = SUM(stock_v)/COGS |
| FINAL_AREA | SUM(SP_AREA x G_CAP)/days, G_CAP = LEAST(D, FA)/D (gondola cap) |
- Checked against SILVER.MRST_ST_MAJ_CAT_TREND: stock / sale / STR match 100%, area / PSF 96.5%.
Sources: `pulse/modules/mis_day_trend_explorer.py`, `HANDOVER/knowledge/v2pulse-day-trend-explorer.md`

## PO Variant Explorer (PO line level)
- Tab /mis/po-var-explorer. PULSE.PO_VAR_EXP (+ PO_VAR_EXP_BASE, PO_VAR_PLAN), META PO_VAR_EXP_META (PLAN_SIG). Built by PULSE.SP_REFRESH_PO_VAR_EXP (logic not in V2Pulse code), task 05:00 and 07:00 IST, skipped when nothing changed. Totals checked equal to DFS on 12-Nov-2026. Grain: PO line (LINE_ID).
| Column | Formula |
|---|---|
| OB__PEND_Q | SUM(PEND_QTY) |
| Overdue | SUM where the line is overdue (OVD=1) |
| PR_<w> / GR_<w> | windowed sums by flags TD / LW / MTD / YTD |
| DM_<n>__PEND | pending by delivery month (current month ... +11) |
| U_<yyyymm>__<level>_<PP/PR/OP/OR> | plan values counted once per plan key |
| PL__AUTO_GRC_Q/V | always 0 |
Sources: `pulse/modules/mis_po_var_explorer.py`, `HANDOVER/knowledge/v2pulse-po-var-explorer.md`

## Stock plan explorers - CURRENT MRST DISPLAY GAP and STK PLAN DIV / DIV-FLOOR
- CURRENT MRST DISPLAY GAP ("PLANNING ROLLING GAP ST-MJ"): /mis/stk-plan-explorer?tab=st-div | st-fl-div | st-fl-subdiv | st-ssn | st-majcat. Source PULSE.STMJ_EXP + floor (Z__FLR) + season from AKS_SILVER.SLV_DIM_PRODUCT; no build of its own (follows ST-MJ); formulas = ST-MJ catalogue. Some columns stay blank until a source is named.
- STK PLAN DIV / DIV-FLOOR (/api/v1/mis/stk-plan-div, -div-fl; config PULSE.STKPLN_DIV_CONFIG): STMJ_EXP + LYSP fixtures / MBQ from PULSE.V_RPT_DISPLAY_GAP (current month, divided by the pair's rows) + space-plan floor from PULSE.V_PLN_LAYOUT.
| Column | Formula |
|---|---|
| store-level value | one store -> MAX(c), else SUM(c / stores) |
| % columns | IF(den=0, 0, num/den x100 - 100) - a zero denominator gives 0, not blank |
| GAP flag | 'GAP' when the % is beyond +-20 |
| share | SUM(c)/store total x100 |
| SDH_MODEL_MBQ | IFF(CURR_FIX>0, MODEL_FIX x L_DISPLAY / CURR_FIX, blank) |
| PD_TGT | SUM(current month SALE_BGT_V) / days in month |
| TTL STK | locations 0001..0006 + 0017 |
| GP PSF | SUM(W_AVG_GM_V)/SUM(W_AVG_AREA) |
Sources: `pulse/modules/mis_stk_plan_explorer.py`, `pulse/modules/mis_stk_plan_div.py`, `HANDOVER/knowledge/v2pulse-stk-plan-mrst-tabs.md`, `deploy/add_current_mrst_display_gap.sql`

## Display Gap and Sales Gap explorers (MRST gap) and the ST-MJ GAP dashboard
- Display Gap /api/v1/mis/display-gap and Sales Gap /api/v1/mis/sales-gap: table PULSE.MRST_GAP_ROWS (per AS_OF, 10 days + month-ends kept), META MRST_GAP_META; rebuilt after each ST-MJ build. Sources: STMJ_EXP; BRONZE.ST_FLR_MAJ_CAT_AUTO_GANDOLA_MO (model, LYSP gondola, density); BRONZE.MIS_DT_ST_MJ_TR_WIN (GM / area windows); AKS_GOLD.AUTO_SALE_AJAY_PLAN (latest DONE run).
| Column | Formula |
|---|---|
| MDL_GND | model fixtures (D_ MODEL_FIX, else gondola REV_NAT_FIX_ROUNDOFF) |
| CUR_GND | current month live-plan GANDOLA |
| AUTO_GND_L7D / L4W | IFF(store L7D>0, MJ L7D sale / store L7D sale x store gondolas, 0) |
| LYSP_GND | last FY FINAL_FIX_ROUNDOFF |
| MDL_MBQ / AUTO_STK_L7D | gondolas x DENSITY |
| SHORT_Q / EXCESS_Q | GREATEST(DISP_MBQ - (stock 0001 + SIT), 0) / GREATEST((0001 + SIT) - DISP_MBQ, 0) |
| PSF; ACH | GM / NULLIF(AREA,0); 100 x PSF / floor PSF |
| GP_GAP flag | ACH_L7D > 150 or < -70 |
| BGT_TD_V | month budget x days done / days in month |
| SALE_GAP flag | budget > 0 and MTD / BGT_TD > 1.3 or < 0.8 |
| G__ gap ratios | 100 x SUM(n)/SUM(d) (100 = equal; these are ratios, not growth): BGT VS MODEL = CUR/MDL, AUTO/CUR, CUR/AUTO, CUR/LYSP |
| FILL RATE % | 100 x (SUM(0001) + SUM(SIT))/SUM(DISP_MBQ) |
| AVG L-7D / AVG L-4WK | SUM(L7D)/7 and SUM(L4W)/30 (L4W divided by 30 as coded, not 28) |
| MTD ACH; LYSP GR | 100 x MTD / BGT_TD; 100 x (MTD - LYSP)/LYSP |
- ST-MJ GAP dashboard (/api/v1/mis/stmj-gap; PULSE.STMJ_GAP_ROWS ~1.4 lakh rows, META STMJ_GAP_META; built on the first open of a day): DFS's own gap query. Population = budgeted store x maj-cat (BGT_DISP_Q > 0), ST_STAT <> 'IN-ACT', ST_TYP = 'STORE'. Buckets (strict, blank = no bucket): STR L7D / L30D < 15 low, > 90 high; GP-PSF ACH < 70 / > 130; Sale ACH < 70 / > 150; H/V = HH, H, V, VV, NA. Sale ACH = ROUND(projected / budget x100, 2), projected = MTD / day(as-of) x days in month; budget from AKS_GOLD.VW_PLAN_STORE_LIVE; MTD from BRONZE.DAY_WISE_ST_VAR_SALE. Verified equal to DFS on 18-Nov-2026.
Sources: `pulse/modules/mis_mrst_gap.py`, `pulse/modules/mis_stmj_gap.py`, `pulse/modules/mis_stmj_gap.sql`

## DC Maj-cat / DC Generic reports, Day Wise RXL Summary and Plan 360 in V2Pulse
- DC MJ / DC GEN (/api/v1/mis/dc-mj, dc-gen): PULSE.DC_MJ_ROWS / DC_GEN_ROWS, META DC_RPT_META; sources MRST_GAP_ROWS, ST_ART_EXP, ST_ART_X_DT, AKS_SILVER.SLV_DC_STOCK_LOC_SNAP_<date>, BRONZE.ARS_ST_GEN_CLR. H/V class = store maj-cat L7D GP-PSF as % of its division's company L7D GP-PSF: HH >= 150, H 100-150, V 70-100, VV < 70. STR = stock V / COGS; GP PSF = IFF(area>0, GM/area); CO-STK-V = store stock V + DH24 + DW01 + DK04; FILL = 100 x 0001 / DISP_MBQ; TD-TGT = SUM(budget / days in month).
- Day Wise RXL Summary (/api/v1/mis/dfs-x/day-wise-rxl-summary): copy of SILVER.VW_MIS_DAY_WISE_RXL_SUMMARY in PULSE.DWRXL_EXP by PULSE.SP_REFRESH_DFS_RPT, task every 20 min 05:00-14:40 IST; META DFS_RPT_EXP_META. Snapshot columns (stock / plan / display / area) show an average per day = SUM / COUNT(DISTINCT AS_OF_DT); PSF only where area > 0; ACH = sale / RXL. Store status 'INC' when opened <= 60 days before the date.
- Plan 360 (/api/v1/mis/plan360): AKS_GOLD.PLAN_LIVE_360_MAT, _RDC_MAT, _HEALTH_MAT, _LINEAGE_MAT, refreshed by INSERT OVERWRITE from DFS views VW_PLAN_LIVE_360*; state AKS_OPS.PLAN_LIVE_360_STATE. No V2Pulse formulas - the logic is DFS's (see planning_logic).
Sources: `pulse/modules/mis_dc_rpt.py`, `pulse/modules/mis_dfs_rpt_explorers.py`, `pulse/modules/mis_plan360.py`

## Planning explorers in V2Pulse (pln-* reports over DFS plans)
- Page /mis/pln-explorer?rpt=<code>, API /api/v1/mis/pln-x/<code>. Live views (no build), meta re-read every 5 min. As-of = each view's as-of column. Store levels ZONE, REG, STATE, CLUSTER, RDC, ST, ST_TYP, ST_STAT, OLD_NEW (store hierarchy SILVER.VW_MIS_STORE_MASTER, else AKS_SILVER.SLV_DIM_STORE; UPC = 'UPCOMING STORES'; missing = 'NOT IN STORE MASTER'); product levels SEG, DIV, SUB_DIV, MAJ_CAT, SSN.
- Measure kinds: S = SUM(col); DF = COALESCE(SUM(a),0) - COALESCE(SUM(b),0); AV = AVG (not weighted); R = SUM(num)/NULLIF(SUM(den),0) [-1] [x100] (blank when den = 0). Stock-type columns are not added across months.
| Code | View (V2RETAIL.PULSE) | DFS source | Grain / as-of | Key formulas |
|---|---|---|---|---|
| sale | V_PLN_SALE_PLAN | AKS_GOLD.GLD_MONTH_PLAN_APPROVED | ST x MJ x month / APPROVED_AT | GR% = WITH_STR_FINAL / LYSP_SALE - 1 x100; ASP = WITH_STR_FINAL_V / Q; LYSP GM% = LYSP_GM_VAL / LYSP_SALE_V x100; rolling 12 months |
| ach | V_PLN_SALE_ACH | GLD_MONTH_PLAN_DAY_WISE_LIVE vs BRONZE.DAY_WISE_ST_VAR_SALE | ST x MJ / AS_OF | ACH% = sale / plan x100; GAP = sale - plan; REQ/DAY = (month plan - MTD sale)/(days in month - days done); PROJ = MTD / days done x days in month |
| trf | V_PLN_TRF_IN | AKS_GOLD.VW_MTF_IN_PLAN_LIVE (thousands -> pieces) | ST x MJ / APPROVED_AT | EXCESS % = closing excess / closing MBQ x100; COVER months = closing stock / next-month sale; COVER DAYS = AVG |
| pp | V_PLN_PP | AKS_GOLD.MTF_PP_PLAN_SAVED (approved session) | RDC x MJ x SSN | DC EXCESS % = DC excess / DC closing MBQ x100 |
| psl | V_PLN_STORE_LIVE | AKS_GOLD.VW_PLAN_STORE_LIVE | ST x MJ / SYNCED_AT | DISP/SALE = DISPLAY / SALE_BGT_Q |
| sp | V_PLN_LAYOUT | AKS_GOLD.GLD_SP_LIVE | ST x FL x MJ / APPROVED_AT | CHANGE = FINAL_FIX - INSTALLED_FIX |
| rxl / rxlt | V_PLN_RXL / V_PLN_RXL_TGT | AKS_GOLD.RXL_SUMMARY_MAT (DFS's saved RxL summary, not the approved plan) / AKS_SILVER.SLV_STORE_RXL | ST x MJ / ST | GR = RXL / LYSP RXL - 1 |
| ssn | V_PLN_SSN | AKS_GOLD.GLD_STATE_SSN_FIX | PERIOD x STATE x SSN | CONT% and model vs auto % are plain averages |
| cal / fest / store / prod | V_PLN_CAL / V_PLN_FEST / V_PLN_STORE / V_PLN_PRODUCT | store calendar / festival flags / store master / SLV_DIM_PRODUCT | | FEST COVER % = festival stores / all x100; MARGIN % = (ASP - ACP)/ASP x100 |
| auto | V_PLN_AUTO_SALE | AKS_GOLD.VW_AUTO_SALE_LIVE | ST x MJ / APPROVED_AT | MTD ACH = MTD / budget MTD x100 |
| dst / dmj | V_PLN_DAY_ST / V_PLN_DAY_MJ | AKS_GOLD.STORE_DAY_WISE_LIVE / day-wise live + sale | ST (x MJ) x date | ACH = actual / plan to date x100; GAP = actual - plan; GR = actual / LYSP to date - 1 |
| sa | V_PLN_ST_ART | AKS_GOLD.VW_AUTO_GENCLR_LIVE + PULSE.ST_ART_EXP | month x ST x gen-art x colour | ACH_Q = MTD planned qty / plan to date x100; COVER = stock of in-plan rows / plan per day; STR = MTD qty / STR denominator x100 |
| fa / co | V_PLN_FA / V_PLN_CO | BRONZE.MBQ_FA_CO_STORE (MBQ file 05-Oct-2026) vs BRONZE.MIS_VERT_INV_ART | ST x article | FILL % = fill / MBQ x100; stores short = distinct stores with short > 0 |
| dgap | V_PLN_DISPLAY_GAP | GOLD.ST_MJ_GAP over GOLD.ST_MJ_PLAN (daily ~06:00, +-20% from GOLD.ST_MJ_GAP_CONFIG) | ST x MJ x month | G_PRV / G_LYSP / G_AUTO = SUM(FIX_BGT)/SUM(base) - 1 (blank when base 0); gap-row counts = rows whose own ratio breaks +-20% |
| gap-lysp / gap-auto / gap-ssn | V_PLN_GAP_BGT_LYSP / _AUTO / V_PLN_GAP_SSN_MONTH_GR | AKS_GOLD.VW_GAP_BGT_VS_LYSP / _VS_AUTO / VW_GAP_SSN_MONTH_GR | | GAP = BGT - LYSP; GR% = BGT/LYSP - 1. gap-auto: GAP = AUTO - BGT, % = AUTO/BGT - 1 (opposite direction to the newer AUTO gap; AUTO here = DFS auto sale final) |
| fest-split | stored PULSE.PLN_FEST_SPLIT (view V_PLN_FEST_SPLIT over AKS_GOLD.VW_DAY_WISE_FESTIVAL_SPLIT) | SP_REFRESH_PLN_FEST_SPLIT, every 30 min 06-22 IST, only on change | ST x MJ x month | season per-day = SUM(BGT)/SUM(days); D GROWTH % = SUM(festival-day BGT)/SUM(normal per-day x days) - 1; FEST SHARE % = festival / BGT |
| grid / grid-maj-stk / grid-avg-gap / mrdc / opt-pr-seg / auto-ajay / auto-genclr | V_PLN_GRID_<RNG_SEG, MVGR1, MVGR2, SZ, FIT, CLR, VND>, V_PLN_GRID_MAJ_STK_VW, V_PLN_GRID_AVG_GAP_DTL2, PULSE.DT_PLN_MRDC_MJ_GRID (dynamic table, 30 min), V_PLN_OPT_PR_SEG, V_PLN_AUTO_SALE_AJAY(_GRID), V_PLN_AUTO_GENCLR | the DFS _LIVE (approved) views; BRONZE.GRID_PLAN_AVG_GAP | | blank grid value = 'NO CONT'; VS AVG % = SUM(N)/SUM(D) - 1; SALE BGT CONT% = BGT sale V / base sale V; OPT PR: PUR_OP_QTY summed, TTL_OPT averaged |
| layout (LO_*) | V_PLN_LO_* | Excel / bronze layout tables | | GAP flags carried from the source (LAYOUT VS INSTD: >= 10 or <= 0; ST FIX GAP >= 10; ST FL FIX GAP beyond +-10) |
Sources: `pulse/modules/mis_pln_explorers.py`, `deploy/pln_grid_sale_disp.sql`, `deploy/pln_grid_maj_stk_vw.sql`, `deploy/pln_mrdc_mj_grid.sql`, `deploy/pln_opt_pr_seg.sql`, `deploy/pln_auto_sale_ajay.sql`, `deploy/pln_fest_split_v6.sql`, `deploy/pln_fest_split_store.sql`, `deploy/pln_sale_gap.sql`, `HANDOVER/knowledge/v2pulse-pln-display-gap.md`

## SRM GRC tracker, T&A explorers, Variant explorer and store master
- SRM Live GRC Tracker: PULSE.V_BI_SRM_GRC_TRACKER_1L_PCS (pieces; thousands before 30-Nov-2026), built by PULSE.SP_BUILD_SRM_GRC_TRACKER_1L (task 11:30 and 18:30 IST) from BRONZE.SRM_GRC_TRACKER_STATUS (SRM push 11:20 / 18:20). One row per maj-cat per IST day, current month; page shows MAX(REPORT_DATE). Columns are sums (REV PR, MTD DEL PEND, MTD GRC, MINI GRC, DC FLOOR PEND, IN TRANSIT, ASN, QC DONE, RFQC, FINISHING, POS OTB, TTL GRC ...); every % = SUM(x) x100 / NULLIF(SUM(REV PR),0). TTL WITHOUT FINISHING leaves out SRM's packed qty (not in the push).
- T&A Routing (/api/v1/mis/tna-rtng-explorer): PULSE.V_BI_TNA_RTNG_DSBD over GOLD.TNA_GRC_PEND_RPT (morning T&A build). Normal = initial delivery date not passed; Overageing = passed. Total photo % = POs with photo / POs x100; overageing qty % = overaged qty / qty x100; overageing avg days = AVG; overdue-day buckets D<d> = lines where delay > d. Qty thousands (QTY_K), value lakhs (VAL_L).
- T&A GRC Pending (/api/v1/mis/tna-grc-explorer, PULSE.V_BI_TNA_GRC_PEND_RPT; ?rpt=reval keeps lines with delivery count >= 4), T&A GRC dashboards, T&A PO Deletion (PULSE.V_BI_PO_DELETION over GOLD.BM_DELETED_PO_LINES). T&A GAP parameter-wise: see topic t_a_gap_reports_t_a_gap_kpi_and_t_a_gap_parameter_wise.
- Variant Explorer (/api/v1/mis/var-explorer): PULSE.VAR_EXP_VARIANT (~3 crore rows), VAR_EXP_GENART, VAR_EXP_TOP; same query as DFS Variant Article Data; built daily, _NEW then swap.
- Store master upload grid: AKS_SILVER.SLV_MIS_STORE_MASTER via AKS_BRONZE.BRZ_MIS_STORE_MASTER.
Sources: `pulse/modules/mis_srm_grc_tracker.py`, `pulse/modules/mis_tna_rtng_explorer.py`, `pulse/modules/mis_tna_grc_explorer.py`, `pulse/modules/mis_tna_po_del_explorer.py`, `pulse/modules/mis_var_explorer.py`

## Plan sale gap reports - BGT vs LYSP, BGT vs AUTO, BGT vs ACTUAL (Planning > GAP REPORTS)
- Menu: Planning tree (dept:MERCH) > GAP REPORTS. Each report has a 1_LINER (one-liner) and a core detail report, plus sub-folders DIFF GAP V >130% / V <70% / Q >130% / Q <70% (each with a 1-liner and a GAP REPORT filtered on that label). URL /mis/pln-explorer?rpt=<code>[&gap=v-gt130|v-lt70|q-gt130|q-lt70][&one=1].
- BGT (all three) = AKS_GOLD.GLD_MONTH_PLAN_APPROVED WITH_STR_FINAL_Q / _V - the approved ("Month Plan Live") plan; exception noted for ACTUAL. Product hierarchy is an INNER JOIN to AKS_SILVER.SLV_DIM_PRODUCT (latest) - maj-cats not in the product master drop out.
- The 3-band rule (all three): DIFF% = ROUND(COALESCE(BGT/NULLIF(base,0) - 1, 0) x 100, 2); label '<70%' if DIFF% < 70, '>130%' if > 130, else '70-130%' (ends included). IMPORTANT - explain this when asked: the bands are on a GROWTH %, where 0 means BGT = base. So BGT equal to base reads '<70%', a zero base reads 0 -> '<70%', and only BGT between 1.7x and 2.3x the base lands in '70-130%'. The owner kept this on purpose (handover note). gap= filters pick rows by their own row-level label; group % columns are recomputed from sums, so a group can sit in a different band from its rows.
| Report (code / view V2RETAIL.PULSE.*) | Base | Formulas |
|---|---|---|
| BGT VS LYSP SALE GAP (pln-sale-mth-gap / V_PLN_SALE_MTH_RPT, live view) | LYSP_SALE_Q/V of the approved plan | grain store x MAJ_CAT x month (months in the approved plan). MTD_SALE_Q/V = GREATEST(SUM(ACT_SALE),0) from AKS_SILVER.SLV_FCT_DAY_REF (past months whole, current month to yesterday, future 0). MTD_ACH_V/Q_PCT = ROUND(COALESCE(MTD/NULLIF(BGT,0),0) x100, 2). DIFF_BGT_LYSP_V_PCT / GAP_BGT_LYSP_Q_PCT = 3-band %. STATUS = OLD / NEW / UPC; BOOKFOLD_STATUS. Counts: CNT_V_GT / LT / MID = rows with row % > 130 / < 70 / 70-130 |
| BGT VS AUTO SALE GAP (pln-sale-auto-gap / V_PLN_SALE_AUTO_GAP) | AUTO_Q = SUM(SALE_Q_RXL_CAP), AUTO_V = SUM(SALE_V_RXL_CAP) x 100000 from AKS_GOLD.VW_AUTO_SALE_AJAY_LIVE (lakhs -> Rs) | months limited to those in the approved Ajay plan; FULL join; DIFF = BGT/AUTO - 1 (3-band). RXL CAP = MTD + auto per day x remaining days, store total capped at budget RXL x 110% |
| BGT VS ACTUAL SALE GAP (pln-sale-act-gap / V_PLN_SALE_ACT_GAP) | ACT = GREATEST(SUM(ACT_SALE),0) from SLV_FCT_DAY_REF, first BGT month to LD | LD = last day with ACT_SALE_V <> 0 in the last 60 days. BGT = whole approved month for months before LD's month; for LD's month = AKS_GOLD.GLD_MONTH_PLAN_DAY_WISE_LIVE from the 1st to LD. DIFF = BGT/ACT - 1 (3-band) |
- Count views V_PLN_SALE_GAP_CNT_SEG / DIV / SUBDIV / MAJCAT (menu links removed; reports still exist): TOTAL_ROWS and >130 / <70 / 70-130 counts for V and Q. Some report descriptions still mention an "NA (LYSP 0, BGT not 0)" bucket: it no longer exists. Since 10-Dec-2026 every row gets one of the three bands, and a row with LYSP 0 reads 0% -> '<70%' (the 70-130% bucket simply took the NA bucket's place in the count columns).
- 1-liner dashboards: dataset pln_sale_mth_gap (rows, stores, maj-cats, BGT / LYSP V and Q), pages 1_LINER, MJ WISE, STORE WISE, STATE WISE. Masters versions (V_PLN_SALE_GAP_V_GT130 ...) exist but are draft; the menu uses the explorer.
- Older SALE PLAN gaps (Planning > SALE PLAN: pln-gap-lysp, pln-gap-auto, pln-gap-ssn...) read DFS views AKS_GOLD.VW_GAP_BGT_VS_LYSP / _VS_AUTO / VW_GAP_SSN_MONTH_GR; there gap-auto = AUTO - BGT (opposite direction) and AUTO = DFS auto sale final, not the Ajay plan.
Sources: `deploy/pln_sale_mth_rpt.sql`, `deploy/pln_sale_auto_gap.sql`, `deploy/pln_sale_act_gap.sql`, `deploy/pln_sale_gap_counts.sql`, `deploy/gen_pln_gap_1liners.py`, `deploy/add_pln_sale_gap_folders.sql`, `pulse/modules/mis_pln_explorers.py`, `HANDOVER/knowledge/v2pulse-pln-sale-act-gap.md`, `HANDOVER/knowledge/v2pulse-pln-sale-auto-gap.md`

## Gap Reports page (/gap) - gondola, fixture, ARS, sale, fill rate, OTB, GRC, T&A, SRM, vendor tabs
- Page /gap, API /api/v1/gap/<tab>/run; division required, sub-division / maj-cat accept '*'; "gaps only" adds the tab's condition; "latest" = newest snapshot; store scope applies. Actions per gap row (Open / To be reviewed / In progress / Resolved / Ignore) in Postgres ops.gap_action; Resolved reopens after 7 days.
| Tab | Source | Gap condition / KPI |
|---|---|---|
| gondola | PULSE.V_BI_BM_DISPLAY_GAP (latest month) over GOLD.ST_MJ_GAP | ANY_GAP = any of the 4 FLAG_* = 'GAP' (GOLD logic not in V2Pulse code; +-20% band from GOLD.ST_MJ_GAP_CONFIG) |
| fixture | PULSE.V_BI_FIXGAP_ST_MAJCAT (GOLD.RPT_FIXGAP_* from an Excel dated 15-Sep-2026) | DIFF_ALLOCATION <> 0 or DIFF_PURCHASE <> 0 (both taken from the Excel, not computed) |
| ars | PULSE.V_BI_BM_ARS_GAP over BRONZE.ARS_GRID_MJ, latest non-ADHOC session | SHORT_AFTER = GREATEST(0, MBQ - stock), EXCESS_AFTER = GREATEST(0, stock - 1.1 x MBQ); STOCK_BEFORE = stock - ALC; fill band <85% / 85-100% / 100-110% / >110%. Note FILL_BEFORE / FILL_AFTER are quantities (LEAST(stock, MBQ)) though the page labels them % |
| sale | PULSE.V_BI_BM_SALE_GAP over GOLD.VW_SALE_GAP | any FLAG_* = 'GAP' (GOLD logic not in V2Pulse code); Achievement L7D = 100 x SUM(sale L7D)/SUM(budget L7D); ACH band <50% / 50-80% / 80-100% / >=100% / No budget |
| mrst | PULSE.V_BI_ALC_MRST_GAPS | latest REPORT_DATE (see MR-ST-MJ ALC gap topic) |
| fill-rate | PULSE.V_BI_STORE_FILL_RATE (SILVER.STORE_FILL_RATE) | below 85% and selling |
| ist | PULSE.V_CO_IST_TRANSFER | inter-store transfer within 150 km and qty >= 10 |
| otb-negative / otb-closure | PRPO OTB | OTB_NEG < 0 / OTB_POS > 0; CLOSURE = 100 x (1 - OTB_POS / budget) |
| grc-ach | | MJ GRC ACH % < 1 and month-0 revised PR > 0 |
| tna-overdue / tna-status-age / tna-routing | T&A | ex-factory date passed with pending qty / current status ageing > 7 days / stage rules |
| srm-ppt / srm-fabric / srm-asn-ready | SRM | process ageing > 3 / over 15 days / ASN ready over 15 days |
| vendor tabs | PULSE.V_GAP_VND_MJ / V_GAP_VND_PR | see vendor gap topic |
| po-ext | | vendor delay > 0; penalty 1-15 days 2%, 16-30 days 5%, >30 days 10%; PENALTY_GAP = GREATEST(penalty - booked, 0) |
- B&M table reports (dept:MERCH "B&M reports", store scope): V_RPT_BM_DISPLAY_GAP, _SALE_GAP, _ARS_GAP, _MRST_TTL_SCM (GOLD.MRST_SCM_MJ), _MRDC_MJ (latest GOLD.MART_MRDC_MJ_DAILY), _AUTO_SALE (AKS_GOLD.VW_AUTO_SALE_LIVE latest run), _ART_COLOUR_STOCK.
- GAP REPORT RELEASE VS WORKING (gapstatus): counts from an Excel; completion % = working / released x100 (1 decimal); colours at 0.8 / 1.0.
- Fixture budget (fixbgt): GAP_PURCHASE_VS_INSTALLED, GAP_PLANNED_VS_ALLOCATION and their flags, from the loaded workbook.
Sources: `pulse/modules/gap.py`, `deploy/30_bm_report_views.sql`, `pulse/modules/gapstatus.py`, `pulse/modules/fixgap.py`, `pulse/modules/fixbgt.py`, `deploy/fixgap_gold_pulse.sql`

## Allocation gap report - 22 formats (ST01-ST04, SM01-SM05, CM01-CM11, GC01-GC02)
- Where: Report Library "Allocation gap report" (24 dashboards) and table reports alc-st01 ... alc-gc02 in dept:MERCH > Allocation (run_date blank = latest, gaps only by default). Docs deploy/ALC_GAP_REPORT.md.
- Build: load_ars.py loads the last complete ARS session of each day into BRONZE.ALC_ARS_GRID_MJ, ALC_ARS_MSA_OP_CL, ALC_ARS_BATCH_SUMMARY (Windows task "Allocation-Gap-Daily", 07:30 and 13:30 IST). V2RETAIL.SILVER.SP_ALC_GAP_BUILD(session) writes SILVER.ALC_GAP_ROWS (one row per format x entity, OK and GAP), ALC_GAP_DAILY, ALC_GAP_BUILD_LOG. One session per run day (a later session already built -> skipped); RUN_DATE = approval date; 30 days kept. Scope SEG in (APP, GM). Views PULSE.V_BI_ALC_GAP (+ GAP_STATUS, zone / region) and V_BI_ALC_GAP_TREND.
- Thresholds (SILVER.ALC_GAP_CONFIG): fill high 1.20 / low 0.80; gondola diff 10; excess band 1.10; BGT-ALC diff high 3000 / low -1000 / pct 5%; low MSA short 3000 / remaining 3000; no-alloc short 100 / MSA 1000; GRT short 100; priority short / GRT 1000; hold contribution 0.30; MSA no display 1000; high MSA GM 5000 / others 3000; low MSA remaining 50; pack MSA 100.
- Base columns (store x maj-cat): BEFORE_STK = GREATEST(stock after - ALC_Q, 0); SHORT_AFT = GREATEST(MBQ - stock after, 0); EXCESS_AFT = GREATEST(stock after - MBQ x 1.10, 0); EXCESS_ALC = LEAST(ALC_Q, EXCESS_AFT); RDC_REM_MSA = DH24 + DW01 MSA closing; company-MJ roll-up sums except REM_MSA = max(DH24) + max(DW01).
| Code | Gap rule (GAP_FLAG) | GAP_QTY |
|---|---|---|
| ST01 store fill rate | MBQ <= 0 'NO MBQ'; after / MBQ > 1.2 HIGH-FR%; < 0.8 LOW-FR% | excess / short |
| ST02 installed vs ALC gondola | either 0 -> 'NOT GIVEN' (counts as gap); abs(installed - ALC) > 10 | abs(diff) |
| ST03 zero ALC in scheduled store | not scheduled -> not a gap; ALC_Q = 0 -> gap | short |
| ST04 display given, ALC not done | BGT_DISP > 0 and ALC_Q = 0 | BGT_DISP |
| SM01 display not given, ALC done | BGT_DISP = 0 and ALC_Q > 0 | ALC_Q |
| SM02 display vs accessory density | BGT_DISP > 0 and BGT_DISP < density | density - display |
| SM03 excess ALC | MBQ > 0, before / MBQ > 1.10, ALC_Q > 0 | ALC_Q |
| SM04 MSA available vs store short | short > 0 and RDC MSA > 0 | short |
| SM05 store-MJ fill rate | as ST01 at store x maj-cat | excess / short |
| CM01 zero allocation | short > 0, MSA > 0, ALC = 0 | short |
| CM02 zero / low MSA | short > 3000 and MSA < 3000 | short |
| CM03 MSA available vs no ALC | short > 100, MSA > 1000, ALC = 0 | LEAST(short, MSA) |
| CM04 GRT available, store short | short > 100, MSA = 0, processed GRT > 0 | LEAST(short, GRT) |
| CM05 / CM06 processed / unprocessed GRT vs company short | short > 1000 and GRT > 1000 | LEAST(short, GRT) |
| CM07 hold gap | short > 0 and hold / (MSA + hold) > 0.30 | LEAST(short, hold) |
| CM08 hold MSA gap | GM and hold > 0; else MSA = 0, hold > 0, short > 0 | hold |
| CM09 MSA available, display not given | BGT_DISP = 0 and MSA > 1000 | MSA |
| CM10 BGT display vs ALC display | ALC - BGT > 3000 or < -1000 or abs(ALC/BGT - 1) > 5% | abs(diff) |
| CM11 pack-size gap | GM, non-seasonal, active, MSA > 100, density / 2 < pack size | MSA |
| GC01 high MSA | MSA > 5000 (GM) / > 3000 (others) | MSA |
| GC02 low MSA, ALC not done | MJ short > 0, gen-colour ALC = 0, 0 < MSA < 50 -> 'MANUAL PUSH' | MSA |
- IS_GAP = 0 when the flag is OK / NO MBQ / NA. Trend: CHECKED, GAPS, GAP_QTY, GAP_STORES by day, SEG, DIV. Dashboard measures: gap % = gaps / checked; fill before / after = stock / MBQ; hold contribution = hold / total MSA. Report % = IF(den > 0, ROUND(num/den x100, 1), 0).
- Where the workbook's own flags differ (fill 90% / 110%), the code follows the format files (80% / 120%).
Sources: `deploy/30_alc_gap_build.sql`, `deploy/31_alc_gap_views.sql`, `deploy/ALC_GAP_REPORT.md`, `pulse/modules/alc_gap_catalog.py`, `pulse/modules/alc_gap_reports.py`

## MR-ST-MJ ALC gap report (workbook rebuild) and ALC review / explorer views
- Where: Allocation > MR-ST-MJ-ALC-GAP-REPORT (sheets DASHBOARD, DIV-SUMMARY, 01-ST-ONE-LINER CMD, 01, 02-ST-MJ, 03-CO-MJ, 04-CO-ART), the /gap mrst tab, explorers alc-mrst-*. Built 07:30 / 13:30 IST into SILVER.ALC_MRST_{ST_ONE, ST_MJ, CO_MJ, CO_ART} (column names = the template's Excel letters); REPORT_DATE = ARS session day - 1; 35 dates kept. Gap rows in SILVER.ALC_MRST_GAPS / ALC_MRST_CHECKS; views PULSE.V_BI_ALC_MRST_GAPS / _CHECKS / _STMJ.
- 02-ST-MJ: total ALC = DH24 + DW01 + other; stock before = GREATEST(stock - ALC, 0) - pending; BGT MBQ = MBQ + cover x per-day; FR before = before / MBQ; stock after = before + ALC; FR after = after / MBQ; SHORT = GREATEST(MBQ - after, 0); EXCESS = GREATEST(after - MBQ x 1.1, 0); EXCESS ALC = LEAST(excess, ALC); MSA left = GREATEST(MSA - ALC over the MJ, 0). Flags: 'ALC NOT DONE' (active MJ, OLD/UPC store, display > 0, no ALC, MSA left > 50, short > 0); 'EXCESS ALC' (FR before > 1.1 with ALC); 'MSA STK AVAILABLE VS STORE SHORT'; display 0 with ALC; display > 0, no ALC, FR < 0.95, MSA > 50; ALC display below accessory density.
- 03-CO-MJ flags: ZERO ALLOC (MSA > 0, short > 0, ALC = 0); SHORT DUE TO MSA / LOW MSA (short > 3000 with MSA < 2000 APP / < 3000 GM); OPTION SHORT; MANUAL REVIEW (MSA > 1000 and short > 1000); NEED PRIORITY (short > 1000 and GRT > 1000); BGT DISP IS ZERO; LOW MSA (short > 500, MSA < 500).
- 04-CO-ART flags: NEED ALC IN ART; MANUAL ALC (remaining MSA < 5 or MJ total < 50); MSA AGING STOCK NOT DISPATCHED (MSA > 0, no dispatch, days since DC GRC > 20 or < 20).
- 01 one-liner: installed - ALC gondola beyond +-5 -> GAP (note: +-10 in the 22-format ST02); fill bands 0.9 / 1.1 for UPC and OLD stores (note: 0.8 / 1.2 in ST01 / SM05 and the STMJ counts); display 0 with ALC, display > 0 without ALC. Name which report a band comes from when asked.
- Published checks: S01-S08 (one-liner), M01-M06 (ST-MJ), C01-C09 (CO-MJ), A01-A05 (CO-ART); GAP_QTY per check. Template DASHBOARD rows 9 / 10 have swapped labels - checks are named after what they count.
- ALC explorers (/api/v1/mis/alc-x/<code>, spec mis_alc_explorers.json; follow the hourly ARS job; PICK = ARS session, newest by default): gap reports V_RPT_ALC_GAP_CM01..CM11 / SM / ST / GC [RUN_DATE]; ARS-run reports V_RPT_ALC_ST_MJ_LATEST and alc-mrst-* [REPORT_DATE]; MSA vs ALLOC review V_RPT_ALC_SV_<grid> / V_RPT_ALC_MV_<grid> (grids MJ, MERGE_RNG_SEG, RNG_SEG, FIT, M_YARN_02, WEAVE_2, FAB, CLR, M_VND_CD), V_RPT_ALC_MSA_RDC, V_RPT_ALC_STORE_OPTIONS, V_RPT_ALC_SV_GRT; ALC_ST_STK_VS_MIS_ST_STK; ZSTODO5 snapshots; V_RPT_SCM_CENTRAL_SUMMARY_X. Column rule: whole-number columns SUM; per-day / % / density / ageing columns are a plain average of the report rows. Store view: FILL % = SUM(fill qty)/SUM(MBQ); MSA LEFT repeats per store - never sum it across stores. FILL_PCT / EXC / GROWTH in the review views come from SQL Server procs (logic not in V2Pulse code).
Sources: `snowflake/alc-mrst/alc_gap_report.sql`, `snowflake/alc-mrst/alc_mrst_gaps.sql`, `pulse/modules/alc_mrst_reports.py`, `pulse/modules/alc_mrst_catalog.py`, `docs/modules/alc-mrst-gap-report.md`, `pulse/modules/mis_alc_explorers.py`, `deploy/32_alc_store_view_views.sql`, `deploy/33_alc_review_phase1_views.sql`, `HANDOVER/knowledge/v2pulse-alc-store-view.md`

## Vendor gap report and Vendor Performance report
- Vendor gaps (/gap Vendor tabs): V2RETAIL.SILVER.SP_VND_GAP_BUILD, task SILVER.TASK_VND_GAP_DAILY 09:15 and 15:15 IST; views PULSE.V_GAP_VND_MJ and V_GAP_VND_PR. Periods L12M, L6M, L3M, FYTD, LFY, TQ, LQ, TM, LM; plant groups DH24 FRK RDC, DW01 KOL DC, Other DC, Direct to store / HO, All plants. PO lines: EKKO/EKPO types ZMNB, ZMNT, not deleted; delivery date = earliest EKET.EINDT; on time = GR date <= delivery + 7 days; open qty = 0 if closed else GREATEST(qty - GRC, 0); due = delivery date <= today.
| Column (V_GAP_VND_MJ, vendor x maj-cat x period x plant) | Formula |
|---|---|
| FILL_RATE | due GRC qty (capped at PO qty per line) / due qty |
| OTD_RATE | due on-time qty / due qty |
| OVERDUE_QTY | open qty with delivery date > 30 days ago |
| MJ_SHARE / CUM_SHARE | PO value / maj-cat value; running share by value |
| TOP_F | within the top 80% cumulative share |
| DEPEND_F | rank 1 and >= 50% of the maj-cat value |
| OVERCAP_F | APP/GM and peak monthly load (current + 2 months) > capacity (ZVEND_CAPACITY) |
| NOCAP_F | APP/GM top vendor with no capacity on file |
| LOWFILL_F / LATE_F | due qty >= 500 and fill < 85% / on time < 70% |
| OVERDUE_F | overdue > 0 and >= 20% of open qty |
| COST_F | >= 1000 EA, >= 3 vendors, cost per piece > 1.15 x maj-cat average |
| FRAG_F | >= 6 POs and average qty per PO < 300 |
| NEW_F | first PO in the maj-cat within 90 days and value >= Rs 10 L |
| DORMANT_F | L12M / LFY only: top-5 vendor with >= 10% share whose last PO is over 90 days ago while the maj-cat still buys |
| GAP_COUNT | sum of the 10 flags (TOP_F not counted); VND_TIER Top / Tail |
- V_GAP_VND_PR (maj-cat x delivery month, GOLD.PRPO_OTB months 0-5): PR_OPEN_F = month <= 2, PR > 0 and open OTB >= 20% of PR; PR_OVER_F = OTB_NEG < 0 ("ordered beyond PR"; month 0 often shows it because month-0 budget is the residual PR); NO_VENDOR_F; vendor rows CONC_F (rank 1 with >= 50% of the month), OVERCAP_F, NOCAP_F, MONTH_UTIL = load / capacity. GAP_COUNT = PR_OPEN + PR_OVER + NO_VENDOR + OVERCAP (CONC_F and NOCAP_F are listed, not counted).
- Vendor Performance Report (dept:SOURCING; dataset vendor_perf; PULSE.V_BI_VND_PERF over SILVER.VND_PERF_PO_LINE from SILVER.SP_VND_PERF_BUILD; POs from 1-Apr-2024; task 09:30 IST may not be live - check its last run):
| Column | Formula |
|---|---|
| DELIVERY_STATUS | FULLY RECEIVED / CLOSED SHORT / CLOSED NOT RECEIVED / PARTIALLY RECEIVED / NOT RECEIVED |
| ON_TIME_STATUS | full and last GRC <= delivery date -> ON TIME; full -> LATE; closed -> CLOSED; past due -> OVERDUE; else NOT DUE |
| DELAY_DAYS | received: last GRC - delivery date; open: GREATEST(today - delivery date, 0) |
| OTIF % | on-time-in-full value / due value |
| OTD % / OTD vs original date | on-time value / base value (original date = first date before any change) |
| fill % | due GRC qty (capped) / due PO qty |
| VENDOR_SCORE | ROUND(100 x (OTD + LEAST(fill, 1))/2, 1) on due lines of the last 12 months (OTD value-weighted) |
| VENDOR_GRADE | under 20 due lines 'Not rated'; >= 0.90 A; >= 0.75 B; >= 0.60 C; else D |
| SHORT_CLOSED_V | closed short: PO value x (1 - GRC / PO qty) |
| DELAY_BAND | not due; on time; 1-7; 8-15; 16-30; >30; closed; no date |
- MIS Vendor Performance explorer (vndperf): PULSE.V_BI_SRM_VENDOR_PERF from BRONZE.SRM_VENDOR_PERF_MV (SRM 07:45): qualified article = lifetime sale >= Rs 1 lakh; HH% = HH / (HH + H + N + V + VV); ROI % = EBITDA / investment x 1200; PO coverage = open PO / sales.
Sources: `snowflake/vendor-gap/vendor_gap.sql`, `snowflake/vendor-gap/views_task.sql`, `snowflake/vendor-perf/01_build.sql`, `snowflake/vendor-perf/02_pulse_view.sql`, `docs/modules/vendor-gap.md`, `docs/modules/vendor-perf.md`, `pulse/modules/vendor_perf.py`, `pulse/modules/mis_vendor_perf_explorer.py`

## T&A gap reports (T&A GAP KPI and T&A GAP parameter-wise)
- T&A GAP KPI (Sourcing reports tna-gap-kpi, tna-gap-kpi-vendor): views over GOLD.TNA_GAP_HIST (its gap build is not in V2Pulse code). 10 gaps: VND_CONF_2D, RAISED_LT7, PROC_7D, CITY_STAT_OVR, ASN_HOLD, ASN_APPR_4D, TRANSIT_3D, GATE_2D, DEL_OVR, DEL_EXT_3. PULSE.V_TNA_GAP_PO = one row per snapshot x gap x PO (GAP_DAYS = max). V_TNA_GAP_KPI: POS_IN_GAP; % of pending POs = ROUND(100 x POs / pending POs, 1); pending value in Rs crore (value / 1e7); avg / max gap days; NEW_POS_TODAY = not in yesterday's snapshot; POS_CLEARED_TODAY = yesterday - carried; TREND_7D IMPROVING (fewer POs than 7 days ago) / WORSENING / FLAT / NO HISTORY.
- T&A GAP REPORT - PARAMETER WISE (/api/v1/mis/tna-gap-explorer; PULSE.V_BI_TNA_GAP_PARAM over PULSE.TNA_GAP_PARAM built by PULSE.SP_BUILD_TNA_GAP_PARAM from the latest GOLD.TNA_GRC_PEND_PO_WISE_XL snapshot; empty source -> old table kept). COUNT = POs, QTY = pending pieces. Use LINE_UNQ / PEND_*_UNQ (1 only on a line's first broken parameter) for totals without double counting.
| P_NO | Parameter | Gap when |
|---|---|---|
| 1 | PO acceptance | stage PO CREATED ageing > 3 days |
| 3 | Delivery date overdue | current delivery ageing > 0 |
| 4 | Delivery date revised | delivery count > 1 (buckets 2 / 3-6 / 7-10 / >10) |
| 5-15 | Stage ageing | fabric ordered > 3; fabric received > 30; PP stages > 3; cutting > 3; stitching > 3; value addition > 3; finishing / QC > 2; RFQC / QC done > 2; barcoding / packing > 3; dispatch / transit > 3; gate entry / unloading > 3 |
| 16 | GRC | budgeted DC GRC date to GRC done (or today) > 2 days |
| 17 | Cutting before / without PP approval | count |
| 19 / 20 / 21 | ASN not requested (> 2 days after QC) / ASN not approved (> 1) / ASN rejected | |
| 22 | Dispatch vs gate entry | > 5 days |
| 23 | T&A not updated | status ageing > 3 |
| 28 / 29 | Initial delivery vs ex-factory < 5 days / same gap > 10 | |
- Degree ranges: P 3, 19, 20: 1-5 / 5-10 / 10-15 / 15-20 / >20; others "<std>-5" / 5-7 / 7-10 / 10-15 / >15. Parameters 2, 18, 24-27 show 'NOT IN GRC PENDING MASTER'.
Sources: `snowflake/tna-gap-kpi/01_tna_gap_kpi_views.sql`, `snowflake/tna-gap-param/2026-12-08_asn_ranges.sql`, `pulse/modules/mis_tna_gap_explorer.py`, `pulse/modules/bm_reports.py`

## CEO Cockpit (V2Pulse /ceo/cockpit)
- Company-level morning cockpit: sale, margin, stock, supply, funds, new stores; each cell drills down with a RAG tone and an attention list. Access ceo.cockpit.view (EXEC, FINANCE, PORTAL_ADMIN); company level, no store scope.
- Build: V2RETAIL.PULSE.SP_CEO_CKPT_BUILD(as-of, default yesterday IST) then SP_CEO_CKPT_EXT; task TSK_CEO_CKPT_DAILY 07:00 / 11:00 / 15:00 IST (the doc's 09:45 / 14:00 is outdated). Output PULSE.CEO_CKPT_CELL (as-of x row x cell x period: N, VAL, QTY, BGT, PCT, NOTE), CEO_CKPT_DRILL, CEO_CKPT_RUN, CEO_CKPT_FRESH. In-transit, OTB / GRC and floor sections are built only for yesterday ("live").
- Periods: TD = as-of; L7D; MTD; YTD from 1-Apr. Position rows (stock, fill, RDC, hub, in-transit, creditors) are snapshots: their MTD / YTD = the snapshot at month / FY start - 1. Every measure exists for ALL / OLD / NEW / UPC stores (SLV_MIS_STORE_MASTER old_new).
| KPI | Formula |
|---|---|
| Store-day budget | GOLD.MIS_STORE_DAY budget_day_v; store-months without it get the GOLD.AUTO_SALE_FINAL team plan spread flat over the month; category split from the BRONZE.BUDGET_SALE_BGT_ST_MAJ_CAT plan (company mix when missing) |
| Sale achievement | sale on budgeted days / budget; flags < 70% LT70, > 130% GT130, no budget NOBGT |
| GM % | GM / sale (store flags < 21% / > 39%) |
| PSF | sale / area / trading days x 30 (area GOLD.MIS_STORE_ATTR); bands < 500, <= 800, <= 1000, <= 1300, above |
| Same-store growth | SUM(this year) / SUM(LY) - 1, only stores trading every day of the period in both years |
| Division / sub-division sale vs budget | GOLD.MART_SALE_STORE_MAJCAT_DAILY (+ DAY_WISE_ST_VAR_SALE for later days) vs budget x category share; GP PSF sub-division = GM / area / days (LT8 / GT15) |
| Season sale / stock | DAY_WISE_ST_VAR_SALE, APP + GM, season from GOLD.DIM_PRODUCT_V2; stock from PULSE.CEO_STOCK |
| C-article | C list BRONZE.BUDGET_C_ART_DATA; C share of sale; days of cover = C stock 0001 / (C sale / days) |
| Loyalty | cards Rs 200 / 500 / 1000 from AX sales since 1-Aug-2026; conversion = cards / bills; member sale share; benefit / member sale; repeat = repeat members / active members |
| Stock | PULSE.CEO_STOCK: stores all locations; RDC DH24 / DW01 / DK04 excluding 0044, less the V04 interim area; hubs except DB01. Store split 0001 / C-art / 0006+0017 / 0005 / other |
| Stock pending at store | V01 quants > 2 days; 0005; unopened PRD HUs > 2 days |
| Fill rate | SILVER.STORE_FILL_RATE latest: stock / MBQ (flags > 1.4, < 0.8) |
| RDC stock | aged > 90 days (GOLD.INV_SLOC_AGEING, excluding 0044); fresh / GRT bins; other |
| Hub PRD / in-transit | HUs > 15 days; in-transit > 3 days |
| OTB | GOLD.PRPO_OTB otb_adj pieces; current / future months; divisions with OTB < 0 |
| GRC vs PR pace | per category-month LEAST(GRC, budget) / budget vs pace = day of month / days in month; behind when below pace - 10% |
| Allocation / PO / GRC | ARS ship qty; ZMNB POs at DH24 / DW01 / DK04 vs PRPO budget pieces x 12-month PO rate (PCT = actual / whole-month budget); GRC on those POs |
| Creditors overdue | SAP BSIK / BSAK, company 1100, trade vendors; days overdue = as-of - (posting + payment days); buckets 1-30 / 31-60 / 61-90 / > 90 |
| Rent / power not booked | stores with a FY plan but no GL posting in the month |
| Stock turn / sell-through | stock / (30-day COGS / 30); sold / (sold + stock) |
| Extension (10-Dec-2026) | pending POs (GOLD.PO_PND_REPORT; ex-factory passed; unreleased); PPT > 7 days; ASN ready > 3 days; B&M panel; stock per sq ft; banks (cash, WC used / available, stale accounts); collections banked / collected; cash held at store days (flag > 2); payments by head; dues; funds outlook (weeks = available / weekly outflow); new-store cost, budget per sq ft and payback = cost / average contribution (GM - rent - employee - power) |
- RAG on the page: red when the value is on the wrong side of the threshold; amber within 10% of it or worse 3 periods running; grey when no threshold. Thresholds (PULSE.CEO_CKPT_SETTING): sale achievement 0.95, same-store growth 0, PSF low 500, GM target 0.30, fill red 0.90 / low 0.80, GRC behind 0.10, OTB red 0; stock-turn, sell-through and store-opening plans are not set (grey).
- Funds outlook and settings are entered on the page (Postgres ops.ceo_fund_outlook, ops.ceo_setting); since 10-Dec-2026 the build also works out the outlook.
Sources: `pulse/modules/ceo_cockpit.py`, `snowflake/ceo-cockpit/02_sp_build.sql`, `snowflake/ceo-cockpit/16_sp_ext.sql`, `snowflake/ceo-cockpit/03_task.sql`, `snowflake/ceo-cockpit/14_settings.sql`, `pulse/ceo/cockpit.js`

## B&M Head Cockpit and B&M dashboards
- /bm/cockpit (dept:SOURCING; access bm.cockpit.view - EXEC, SOURCING, MERCH; MIS_CENTRAL view only). PULSE.BM_CKPT_FACT / BM_CKPT_KPI (thresholds) / BM_CKPT_RUN; task 07:20 / 11:20 / 15:20 IST. Scope APP + GM excluding SCRAP / SSNL / MA. Levels CO / DIV / MJ / ITEM; VAL = actual / target x 100 (x1 for days); DIV and CO are sums of actual / target; drill sorted R, A, G.
| KPI | Formula | Green / Amber |
|---|---|---|
| SALE_ACH | sale on budgeted days / (store-day budget x category share) | >= 100 / >= 90 |
| GM_PCT | GM / sale | >= 30 / >= 27 |
| SELL_THRU | 30-day qty / (30-day qty + positive stock qty) | >= 20 / >= 15 |
| COVER_DAYS | stock value / (30-day COGS / 30) | 60-120 / 45-150 |
| AGED_180 | share of stock older than 180 days | <= 10 / <= 15 |
| C_ART | C-article share of stock | <= 3 / <= 6 |
| OTB_UTIL | (GRC + PO + WIP) / budget, current month | 90-105 / 75-115 |
| PR_GRC_PACE | PULSE.V_BI_PRGRC_RAG month 0 | >= 90 / >= 60 |
| PO_RED / DUP_PO | PULSE.V_BI_PO_PND_RAG red / extra value share | <= 10 / <= 20 ; <= 0.5 / <= 2 |
| TNA_GAP | PULSE.V_TNA_GAP_PO latest | <= 10 / <= 25 |
| VND_OTD | SILVER.VND_PERF_PO_LINE last 90 days | >= 85 / >= 70 |
| STK_VS_PR (days) | (MSA V02 + store stock + PR pending x 1000) / (MTD sale qty / day) | 45-120 / 30-150 |
- B&M dashboards (BI): display gap share = categories with any gap / categories; sale gap ach L7D = sale / budget L7D with bands <0.5 / <0.8 / <1 / >=1 / no budget; ARS fill = SUM(LEAST(stock, MBQ)) / SUM(MBQ) bands <85 / 85-100 / 100-110 / >110%; MRST ach MTD = sale / budget (the MRST feed note says not refreshed since 8-Sep-2026); MRDC cover = stock V / L30D sale; SRM ageing bands 0-7 / 8-15 / 16-30 / 31-60 / >60.
Sources: `pulse/modules/bm_cockpit.py`, `snowflake/bm-cockpit/02_sp_build.sql`, `snowflake/bm-cockpit/01_tables.sql`, `pulse/modules/bm_dashboards.py`, `snowflake/bm-dashboards/31_bm_dashboard_views.sql`

## Hero articles (Top 100 / hero position) and AI suggestions / store fill rate
- Build V2RETAIL.SILVER.SP_HERO_BUILD, task SILVER.TASK_HERO_DAILY 09:30 and 13:30 IST; views PULSE.V_BI_HERO_POSITION (snapshot as-of x store x generic article, 14 days kept), V_BI_HERO_SALES (day x store x article), V_BI_ANALYTICS. As-of = last sale day; stock day = latest ET_STOCK_DATA day <= it. Excludes MKT / NT / ACC / FAB segments and SCRAP (tier X).
| Item | Formula |
|---|---|
| Rate of sale (ROS) | 0.6 x qty L7D / 7 + 0.4 x qty L30D / 30 |
| Season factor | LY next-30 / LY last-30 days (store x category if LY last-30 >= 20, else company category if >= 100, else 1), clamped 0.5-3 |
| Forecast | ROS x 30 x season factor |
| Available | picked + on the road + backroom (0002) + floor (0001); DC = DH24 / DW01 / DK04 floor |
| Gap | ROUND(GREATEST(forecast - available, 0)); gap value = gap x ASP; lost 7D = ROS x 7 x ASP when out of stock; excess = stock - ROS x 90 |
| Core size | size with >= 5% of the generic article's company 30-day qty |
| Flags | OOS; LOW_COVER < 7 days; BROKEN_SIZE (>= 3 core sizes, < 60% in stock); NOT_RANGED (rank <= 500, no sale / stock / pipeline); EXCESS (cover > 90 days or ROS 0) |
| Tier | A rank <= 100, B <= 500, C <= 2000, D rest, X non-merchandise; MC_HERO top 10 / 11-50 in the category |
| Measures | growth WoW = qty L7D / prior 7D - 1; growth LY; GM %; disc %; realisation = sale / MRP; cover = store stock / ROS; sell-through = qty L30 / (sale + stock); availability = in stock / should stock; size health = core sizes in stock / core sizes |
- AI suggestions: SILVER.SP_AI_SUGGESTIONS runs after the hero build; writes SILVER.STORE_FILL_RATE (30 days), AI_SUGGESTION (7 days), AI_BRIEF (written by a model from the exact figures). Store fill rate: MBQ from the latest non-ADHOC BRONZE.ARS_GRID_MJ session, stock 0001, stores that sold in the last 7 days; FILL_Q = LEAST(stock, MBQ), SHORT = MBQ - stock, EXCESS = stock - 1.1 x MBQ, FR = stock / MBQ; bands No MBQ, <50%, 50-70%, 70-85%, 85-110% (on norm), 110-150%, >150%. Rules: FR_GAP (FR < 0.85, sold in 30 days, short >= 2; P1 when FR < 0.5 and L7D qty >= 5), FR_STORE (store fill < 0.75), BUY_SHORT (top 2000, need >= 12), SEND_GAP, MOVE (excess >= 3 while same-RDC stores short), store availability / not-ranged / broken / dead / decline, RANGE_OVER / UNDER, DC_OVER (cover > 180) / DC_SHORT (cover < 7).
Sources: `deploy/02_hero_build_proc.sql`, `deploy/03_hero_views_task.sql`, `deploy/04_hero_views_from_catalog.sql`, `pulse/modules/hero_catalog.py`, `deploy/20_ai_suggestions.sql`, `pulse/modules/ai_catalog.py`

## Karma productivity and Karma checklists (SOP, SM / ASM / FM / LOBM Yes-No)
- Karma productivity: SILVER.SP_KARMA_BUILD (task 09:45 IST) from KARMA.EMP_REPORT / YES_NO_REPORT / TASKS_REPORT (Karma app ~04:00 IST); PULSE.V_BI_KARMA_EMP (report date x employee), V_BI_KARMA_DAY. Day reported = yesterday. Status: leave 'L' = On leave; hours > 0 = Filled; else Not filled. Location group: RH01 HO, RH02 HO-2, RDC / hub, else Store. Bands: hours <= 5 / 5-7 / >= 7; tasks none / 1-5 / > 5; overaged pending 0 / 1-5 / 6-20 / > 20. fill rate = filled / active (not on leave); avg hours = hours / filled; 7-day fill rate; maker-checker achievement = actual / budget; completion = completed / received. Audience EXEC, MIS_CENTRAL, PLATFORM, HR, DEPT_MIS_OWNER.
- Checklists (dept:RETAIL_OPS): ST SOP detail GOLD.RPT_KARMA_ST_SOP_CHECKLIST (default last 7 days), summary GOLD.VW_KARMA_STORE_DAILY_SUMMARY; SM / ASM from GOLD.FACT_KARMA_CHECKLIST_SUBMISSION and RPT_KARMA_SM / ASM_YES_NO_STOREWISE; FM / LOBM table PULSE.KARMA_FMLOBM_SUB (refreshed only by hand) with budget = headcount x sheets per day, COMPLETION_PCT = ROUND(attempted / total x100, 1). Dashboard: completion = attempted / total; yes rate = yes / attempted; no rate = no / attempted. Store scope applies.
Sources: `deploy/10_karma_build.sql`, `pulse/modules/karma_catalog.py`, `pulse/modules/karma_sop.py`, `pulse/modules/karma_yn.py`, `deploy/karma_fmlobm_views.sql`

## Other V2Pulse dashboards - control tower, cost, health, CXO, carry bag, masters, SCM, DC attendance, PD
- Control Tower (worker 03:01 / 07:31 / 14:01 / 20:01 IST; Postgres ops.ct_snapshot): severity FAILED > STALE > SUSPENDED = WARN > RUNNING > OK > UNMONITORED; task success rate = ok / (ok + failed) over 7 days; STALE when data age > max hours. Dataset freshness on Home: ok within 1.5 x cadence + 30 min, stale up to 3 x cadence, then late.
- Snowflake cost (PULSE.V_BI_COST, last 120 days; TASK_COST_DAILY 07:20 IST): idle = GREATEST(compute credits - attributed, 0); idle share = idle / credits. PLATFORM / EXEC / IT only.
- V2Pulse health (Postgres health.v_pulse_usage, refreshed every 15 min): engine mart = Postgres copy; slow 10s / 30s counts.
- CXO CEO Command Centre (PULSE.V_CXO_CEO_LATEST over CXO_CEO_DAILY): logic not in V2Pulse code.
- Sales budget / RXL datasets: sales_budget (V_BI_SALES_BUDGET <- GOLD.ST_MJ_SALE): achievement = sale MTD / month target; rxl_report (GOLD.MIS_STORE_REPORT_SNAPSHOT, 05:30 + retry 07:30 IST): ach = actual budgeted / prorated, PSF = actual / area.
- Carry bag consumption (Finance; SILVER.CARRY_BAG_CONS_DAY, task 10:15 / 16:15 IST): SAP 201 issues with header CARRY-BAG-CON (202 reversals netted) vs till data from 3-Sep-2026; GAP_Q = AX - SAP sale - SAP 201; short = max(gap, 0); posted % = posted / AX qty. The Finance Hub copy (21-Aug to 01-Dec-2026) is a one-time copy.
- Masters dashboards: planogram BOM fill = store stock / budget MBQ; seat fill = employees / seats; SIS rent PSF.
- Central SCM summary (GOLD.SCM_CENTRAL_SUMMARY_DAILY ~20:15 IST, 31 days): lot / HU / qty / value, TD / MTD budget vs actual by RDC DH24, DW01, DK04.
- DC second attendance (GOLD.DC_SECOND_ATTENDANCE_REPORT): ABSENT = ACT - TD; ATT % = TD / ACT; SHORT/EXCESS = BGT - TD; FILL % = ACT / BGT; status Short / Excess / On Budget / No Data.
- PD nominated fabric (GOLD.PD_NOM_FAB_TO_PO, 11:00 / 16:00 IST), PD weave-wise (approved articles), vehicle halts (GPS geofence + loading trips + gate exits).
Sources: `pulse/modules/control_tower.py`, `pulse/modules/cost_dashboard.py`, `deploy/01_cost_tables_task.sql`, `pulse/modules/health_dashboard.py`, `pulse/modules/bi_catalog.py`, `pulse/modules/carry_bag.py`, `snowflake/carry-bag/02_pulse_view.sql`, `pulse/modules/masterdash.py`, `pulse/data/contracts.py`

## HR reports - HR Retail one-liner, high attrition, manpower plan, seat / NAPS gap, HR cockpit
- Confidential data rule: from these V2Pulse HR reports Ask gives COUNTS and percentages only. Pay per employee (CTC, gross, basic) comes only from the employee_pay tool, which checks the user's access; never from these reports. Never give bank details, Aadhaar / PAN / UAN / ESIC numbers, addresses, phone, e-mail, dates of birth, or named employee lists (ESIC master, UAN master, seat EMP master, HRD seat / punch sheets, HR cockpit drill items with E-code / name / gross salary, cashier-wise short / excess). Reply to those with "You don't have access to this data. Please contact the MIS admin."
- Three different ATTRITION definitions exist - always say which one you quote:
  1. HR RETAIL MTD attrition = separations MTD / active employees (view: a fraction; grid: SUM(SEPARATION_MTD) x100 / NULLIF(SUM(EMP_ACT),0)).
  2. High-attrition store report: month % = exits in month i x100 / NULLIF((headcount end of month i-1 + headcount end of month i)/2, 0); 12M % = exits of months 02..13 x100 / average headcount, average = (HC_01 + 2 x (HC_02..HC_12) + HC_13)/24.
  3. HR Cockpit ATTRITION = separated since the 26th (payroll cycle) / active (formula in a Snowflake procedure, not in V2Pulse code).
- HR RETAIL one-liner (/mis/hr-retail; Retail Support > 03-RETAIL HR): PULSE.HR_RETAIL_EXP = daily copy of PULSE.V_HR_RETAIL_ONE_LINER, task TSK_HR_RETAIL_DAILY 07:45 / 13:45 IST; one row per store; TD = yesterday, attendance TD = day before yesterday, MTD from the 1st. Sources HRMS (employee master, budget seats, attendance, separation, active / inactive history) + store hierarchy.
| Column | Formula |
|---|---|
| Active employee | IsActive and not resigned and no DateOfLeft |
| BGT_SEATS (non-NAPS) | active budget-seat rows per location x designation, NAPS designations excluded |
| EMP_VACANT / EMP_EXCESS | per designation GREATEST(BGT - ACT, 0) / GREATEST(ACT - BGT, 0), summed |
| WRONG_DEPT_UPDATED | active non-NAPS employees whose department is not RETAIL OPERATIONS |
| EMP_AVAILABLE; MNPR_SHORT_EXCESS | EMP_ACT - WRONG_DEPT; EMP_ACT - BGT_SEATS |
| Separation / joining TD, MTD | leaving date (latest of HRMS history, non-revoked separation last day, DateOfLeft) / joining date = TD or within the month; NAPS excluded |
| Attendance COMP % | present TD / active (grid: SUM(present) x100 / SUM(budget = active)) |
| NAPS COMP % | NAPS actual / NAPS budget x100. NOTE: the NAPS gap master uses NAPS actual / (BGT_SEATS + NAPS budget) x100, rounded - a different base |
| SM / ASM totals | SM + BENCH-SM + COMMANDO-SM (same for ASM) |
| KYC available | field not blank and not NA / N/A / - / 0 / NULL |
- Always blank (no source yet): BGV, Retail HR name, store area, handover ageing, opening-date revisions, other-location punching, gap remark.
- High attrition store gap (/mis/hr-attrition-gap): view PULSE.V_HR_HIGH_ATTRITION_STORE over PULSE.V_HR_EMPLOYEE_MASTER (stores only); 13 months, WIN_END = last complete month. Headcount at month end = joined on or before and not left by then; exits counted in the month actually left (leaving date, else last update for LEFT status); employees with no joining date are not counted.
- Manpower plan tree (/mis/hr-manpower-plan): PULSE.V_HR_HIER_MANPOWER_PLAN over GOLD.HR_HIER_MANPOWER_PLAN (10:45 / 16:45 IST; budget logic not in V2Pulse code); ACT / NEW BGT % = SUM(actual) x100 / SUM(new budget); PSF = SUM(min sale target lakhs) x 100000 / SUM(area); no salary columns.
- Seat BGT vs ACT and NAPS BGT vs ACT gap masters (PULSE.V_HR_SEAT_BGT_VS_ACT / V_HR_NAPS_BGT_VS_ACT, follow HR_RETAIL_EXP): seat master budget = BGT_SEATS + NAPS budget; total actual = EMP_ACT + NAPS actual; vacant / excess add the 9 NAPS designations.
- HR Head Cockpit (/hr/cockpit; access hr.cockpit.view - EXEC, HR; MIS_CENTRAL view): PULSE.HR_CKPT_FACT built by PULSE.SP_HR_CKPT_BUILD (07:35 / 10:35 / 13:35 IST, after TASK_REFRESH_HR_REPORTS 07:15 / 10:15 / 13:15). 12 RAG KPIs (thresholds in PULSE.HR_CKPT_KPI): seat fill %, joins vs exits, SM / ASM short, attendance % (present / marked days), absent 7+ days, miss-punch days / marked days, attrition (definition 3), early exit (exits under 90 days worked / exits in 90 days), F&F pending over 45 days / pending, store cost (salary CTC / net sale - confidential), CTC month-on-month, medi-card coverage. Formulas are in the Snowflake procedure, not in V2Pulse code.
- Access: HR grids are HR / EXEC / PLATFORM only; the seat / NAPS masters are visible more widely.
Sources: `pulse/modules/mis_hr_retail_explorer.py`, `snowflake/hr-retail/build_view.py`, `pulse/modules/mis_hr_attrition_explorer.py`, `snowflake/hr-attrition/01_v_hr_high_attrition_store.sql`, `pulse/modules/mis_hr_manpower_explorer.py`, `snowflake/hr-seat-gap/build_naps.py`, `pulse/modules/hr_cockpit.py`, `pulse/hrck/cockpit.js`

## Audit reports - Audit cockpit, 0005 PRD, 0003 system stock, scrap sale, AUDX pack
- Audit Cockpit (/audit/cockpit): one line per live audit parameter (in-transit legs, V01, C article, negative stock, banking, cashier, 0003, PRD 0005, scrap). PULSE.AUD_CKPT_META / AUD_CKPT_NUMS (parameter x zone, 'ALL' = company) / AUD_CKPT_LOC, built by PULSE.SP_AUD_CKPT_SNAP from GOLD.AUDIT_COCKPIT_GAP / _PARAM (GOLD.TASK_AUDIT_COCKPIT 08:00 / 12:00 / 16:00, snapshot 08:15 / 12:15 / 16:15 IST). Per period OPEN / TD / L7D / MTD / YTD: count in the parameter's own unit (HU / locations / cases), locations, value. The gap rule per parameter is the GAP_DEFINITION text in META (logic not in V2Pulse code).
- 0005 PRD (Audit > REPORTS): PULSE.V_BI_AUDITPRD_DETAILS (one row per HU) / _SUMMARY (per store); % HUs older than 3 days = SUM(>3-day count) / SUM(count); value per HU = SUM(value) / SUM(count); value in rupees.
- 0003 SYS STK: PULSE.V_BI_ST_SYS_STK_0003 (store x material) / _PIVOT; value per store = SUM(value) / COUNT(DISTINCT plant); daily 08:30 IST.
- AUDIT SCRAP SALE (/api/v1/mis/audit-scrap-sale): PULSE.V_AUDIT_SCRAP_SALE_CONSOLIDATE, POS scrap-article bill lines from the 1st to yesterday, returns negative; date x store x bill x article x bill type; tiles SUM(value), SUM(qty), distinct bills / stores.
- AUDX pack (/audit-reports): 0003 / 0005 stock, cash short / excess (FBCJ cash book GL 4321000030 vs POS cashier reconciliation), MB52, maj-cat counting (system qty vs physical count, DIFF, DIFF %). Short / excess and DIFF formulas live in the builder (logic not in V2Pulse code). Cashier-wise short / excess names are confidential.
- Cash short excess / banking short excess / article master / festival master modules serve Excel copies (values in lakh as in the workbook).
- No "audit score" formula exists in V2Pulse - the audit figures are gap counts / values.
Sources: `pulse/modules/audit_cockpit.py`, `pulse/modules/auditprd.py`, `pulse/modules/auditstk.py`, `pulse/modules/mis_audit_scrap_explorer.py`, `pulse/modules/audx_spec.json`, `pulse/modules/expsale.py`, `pulse/modules/bankshort.py`

## Annual business plan - annual sales plan and annual manpower cost (ABP)
- ANNUAL SALES PLAN (Retail Operations > RETAIL NAVIGATION > ABP): static copy of the workbook "ANNUAL SALES PLAN-26-27 ... OCT REVISED BGT"; GOLD.RPT_ANNPLAN_<KEY> -> PULSE.V_BI_ANNPLAN_<KEY> (SALES = store x month x P&L head, ONELINER, ZONE, CLUSTER, REGION, FESTIVAL = state x festival). Changes only when reloaded. growth vs LY = SUM(retail budget) / SUM(actual FY 2025-26) - 1; gap share = SUM(gap) / SUM(retail budget). Roll-ups for management and finance only.
- ANNUAL MANPOWER COST: workbook "EMPLOYEE COST ABP PLAN-FY 26-27"; PULSE.V_BI_MANCOST_<KEY> (PLAN = store x month x GL, ONELINER, CLUSTER, REGION, ZONE); employee cost % of sale plan = SUM(retail budget) / SUM(sale plan) (measure key misnamed rent_pct). Payroll cost - confidential, management / finance only.
- These are the annual budget (ABP), not the DFS month plan - say which one you used.
Sources: `pulse/modules/annualplan.py`, `pulse/modules/annplan_spec.py`, `pulse/modules/mancost.py`, `pulse/modules/mancost_spec.py`

## Spec-driven report packs (SOP, Yes/No, gondola tracker, ops, productivity, issue trackers)
Each pack maps Excel-style sheets to V2RETAIL.PULSE.<PFX>_* views with a <PFX>_META table; gate reports.view; packs with hierarchy scope show a user only their stores.
| Pack (page) | Business process | Data |
|---|---|---|
| sopchk (/sop-checklist) | SOP checklist completion (Karma) | SOPX_*, nightly 02:00 IST |
| yesno (/yes-no) | Store Yes/No checklists (ALL / SM / ASM / FM / LOBM) | YNX_*, 02:00 IST |
| gnd (/gnd-tracker) | Gondola compliance tracker | GNDX_*, 06:00 / 10:00 / 14:00 IST |
| itpt | IT project tracker | ITPX_* |
| opsdash (/ops-dashboard) | Store ops dashboard | OPSX_* |
| lart | L-ART article tagging | LARX_* |
| prodx | Productivity / manpower plan (SOMPS) | PRODX_* |
| stfx | Store floor fixture details | STFX_*, every 2 h |
| vvx / vvm | VV article / VV maj-cat working | VVX_* / VVM_* |
| eyn | Employee-wise Yes/No compliance (names - confidential) | EYN_*, 06:30 IST |
| hrd (/hr-dashboard) | HR one-liner, seat, punch | HRD_*, 07:00 / 13:00 IST |
| msax | DO vs scanning, DH24, SCM | MSAX_* |
| kprj / ktsk / kiss / kemp / kynd; rprj / rtsk / riss | Karma projects / tasks / issues / employee / Yes-No; Retail Ops slices | K*_ / R*_ over KARMA.*_REPORT (~04:00 IST) |
| icen / iadm / iprd / ibar | central / admin / product / barcode issue trackers | I*_ over KARMA.ISSUE_REPORT |
| tcode / makerchecker | function-wise T-code master; maker-checker matrix | static files |
| cctvx | CCTV monitoring | CCTVX_* over RETAIL_HUB.CCTV_ISSUES_FEED |
| rhd (/retail-head) | Retail Head mother dashboard: sales / GM vs LYSP | PULSE.V_RHD_* |
| rodash (/retail-ops-dashboard) | Retail Ops store bundle (RXL daily, MRST one-liner, C-article, HR counts, V01 pending, GRT budget vs actual) | V_BI_RXL_DAILY, V_BI_MRST_ONE_LINER, V_CO_C_ARTICLE_BI, V_RODASH_V01_SSN ... |
- V01 pending (rodash): GOLD.DT_V01_PENDING_HU (2 h lag); APP + GM stores; qty / value older than 1 day; each HU given to the season holding most of its older qty; HU status explains unplaced qty.
- GRT budget vs actual (rodash): BGT = season-S closing in store PRD 0005 + season-S dispatched this month, frozen per store per month (06:30 IST); TD BGT = BGT / days in month; ACT = dispatch TD / MTD. A newer SAP MARD-based budget (PULSE.RODASH_GRT_BGT_MB52, 10-Dec-2026) also exists - which one the dashboard reads now is not confirmed.
Sources: `pulse/modules/sopchk.py`, `pulse/modules/rhd.py`, `pulse/modules/rodash.py`
