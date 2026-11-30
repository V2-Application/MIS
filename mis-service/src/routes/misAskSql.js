/* MIS-wide "Ask" - live data through guarded, read-only SQL (02-Nov-2026).

   The Command Center snapshot tools answer the headline KPIs. Everything else in the MIS module (PO, TNA,
   SCM, bins, inventory movement, allocation gaps, plans, masters, day-level sale/stock) lives in the tables
   below, so the assistant may write ONE read-only SELECT against them.

   Safety layers, each one sufficient against a different mistake:
     1. Allowlist. Every table reference must be a fully qualified name from CATALOG (or a CTE of the query).
        Dotted names of 3+ parts anywhere in the text must be allowlisted, so a UDF, INFORMATION_SCHEMA,
        SNOWFLAKE.ACCOUNT_USAGE or another database cannot be reached.
     2. Read-only text. One statement, starting SELECT / WITH; no DML / DDL keyword, no stage (@), no $,
        no SYSTEM$ / RESULT_SCAN / IDENTIFIER() / TABLE() - checked on the text with strings and comments masked.
     3. Its own connection: CC_SQL_ROLE (a read-only role - recommended) and CC_SQL_WAREHOUSE when set,
        a 120 s statement timeout, QUERY_TAG 'MIS_ASK', one statement per call (Snowflake default).
     4. Rows are streamed and cut at the cap, so a missing filter cannot pull a billion rows into memory. */
const snowflake = (() => { try { return require('snowflake-sdk'); } catch (_) { return null; } })();
const sf = require('../db/snowflake');

const DB = 'V2RETAIL';
const STMT_TIMEOUT_S = Number(process.env.CC_SQL_TIMEOUT_S || 120);
const MODEL_ROWS = 200;        // rows handed to the model per query
const EXCEL_ROWS = 200000;     // rows written to an Excel export of a query

// ── catalog: what the assistant may read, and how to read it right ──────────────────────────
// `date` = the column every query on a big table should filter on. Store stock = KPI IN ('0001','0006').
const STORE_JOIN = 'join V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER m ON TRIM(m.ST_CD) = TRIM(x.ST_CD) for zone / region / area / state / store name';
const CATALOG = [
  // ── masters
  { name: 'AKS_SILVER.SLV_MIS_STORE_MASTER', area: 'Masters', page: 'Store Master',
    about: 'Store master, one row per store/DC: ZONE, REG, AREA, STATE, ST_CD, ST_NM, ST_FULL_NM, RDC_CD/RDC_NM, ST_TYP (STORE/DC/HUB), ST_STAT (ACT = active), ST_FIX fixtures, ST_AREA sq ft, ST_OP_DT opening date, ST_CL_DT, ZONE_RETAIL, OLD_NEW.',
    grain: 'store', notes: 'Use ST_TYP = \'STORE\' AND ST_STAT = \'ACT\' for live stores. Join with TRIM(ST_CD).' },
  { name: 'SILVER.VW_PRODUCT_MASTER', area: 'Masters', page: 'Product Master',
    about: 'Article master, one row per 13-digit variant article: ARTICLE_NUMBER (TEXT), GEN_ARTICLE_NUMBER (style), descriptions, SEGMENT, DIVISION, SUB_DIVISION, MAJOR_CATEGORY_CODE, COLOR, SIZE1, MRP (TEXT), RANGE_SEGMENT, VENDOR_CODE/NAME, ARTICLE_CREATION_DATE, M_FAB, M_FIT and other M_* attributes.',
    grain: 'variant article', notes: 'A view over SAP - filter it. ARTICLE_NUMBER is TEXT here but NUMBER in the DAY_WISE tables: join on TO_VARCHAR(x.ARTICLE_NUMBER) = p.ARTICLE_NUMBER. MRP is TEXT - TRY_TO_NUMBER(MRP).' },
  // ── sale & stock
  { name: 'BRONZE.DAY_WISE_ST_VAR_SALE', area: 'Sale & Stock', page: 'Variant Article Data / Day Wise Trend / Sale Trend',
    about: 'Daily net sale per store x variant article: DT, ST_CD, ARTICLE_NUMBER, GEN_ART_NUMBER, GEN_ART_DESC, COLOR, SIZE_1, MAJ_CAT, SEG, SALE_V (Rs), SALE_Q (units), GM_V, DISCOUNT_V.',
    grain: 'day x store x variant', date: 'DT', rows: '155 M', notes: `ALWAYS filter DT. ${STORE_JOIN}. GM % = SUM(GM_V)/SUM(SALE_V).` },
  { name: 'BRONZE.DAY_WISE_ST_VAR_STOCK', area: 'Sale & Stock', page: 'Variant Article Data / Day Wise Trend / Stock Trend',
    about: 'Daily closing stock per store x variant x KPI: DT, ST_CD, ARTICLE_NUMBER, GEN_ART_NUMBER, COLOR, SIZE_1, MAJ_CAT, SEG, KPI (storage location: \'0001\' store floor, \'0006\' store second location, \'0099\' in transit; LQ_* = WM bins), SRC, STOCK_V, STOCK_Q.',
    grain: 'day x store x variant x KPI', date: 'DT', rows: '1.8 B', notes: 'ALWAYS filter ONE DT (or a few) - never scan all dates. Store stock = KPI IN (\'0001\',\'0006\'), as on the Command Center.' },
  { name: 'BRONZE.DAY_WISE_ST_VAR_SALE_KPI', area: 'Sale & Stock', page: 'Variant Article Data',
    about: 'Pre-built sale windows per store x variant for one DT: columns S_<WIN>__SALE_V / __SALE_Q / __GM_V / __DISCOUNT_V / __AVG_SALE_V / __SAL_DAYS with WIN in TD, MTD, QTR, LAST_7DAYS, LAST_4WEEK, YTD, LAST_6MONTH, LYSP_SSN, LYSP_MONTH.',
    grain: 'DT x store x variant', date: 'DT', rows: '21 M', notes: 'Filter DT = the latest date (SELECT MAX(DT)).' },
  { name: 'BRONZE.MONTH_WISE_ST_VAR_STOCK', area: 'Sale & Stock', page: 'Day Wise Trend (month mode)',
    about: 'Month-end / monthly stock per store x variant x KPI: DT, ST_CD, ARTICLE_NUMBER, MAJ_CAT, SEG, KPI, STOCK_V, STOCK_Q, DAYS.',
    grain: 'month x store x variant x KPI', date: 'DT', rows: '373 M', notes: 'Filter DT and KPI IN (\'0001\',\'0006\').' },
  { name: 'AKS_SILVER.SLV_FCT_DAY_REF', area: 'Sale & Stock', page: 'Plans / LYSP reference',
    about: 'Day x store x MAJ_CAT actuals with last-year references: FY_YEAR, FY_MONTH, CAL_DATE, LYSP_DATE, LYSM_DATE, ST_CD, MAJ_CAT, ACT_SALE_Q/V, ACT_GM_VAL, ACT_AVG_STK_Q/V, LYSP_SALE_Q/V, LYSP_GM_VAL, LYSM_SALE_Q/V.',
    grain: 'day x store x category', date: 'CAL_DATE', rows: '81 M', notes: 'Best table for this-year vs LYSP at category level.' },
  { name: 'AKS_SILVER.SLV_LYSP_MASTER_PLANNING', area: 'Sale & Stock', page: 'Calendar',
    about: 'Store calendar: ST_CD, CAL_DATE, FY, FY_FY_WK, FY_WK_ST_DT/END_DT, SSN (season), FESTIVAL / FEST_1..3, LYS_DATE (festival-aligned last-year date), LY_* columns.',
    grain: 'store x day', date: 'CAL_DATE' },
  // ── command center snapshot (stored)
  { name: 'BRONZE.MIS_CEO_KPI', area: 'Command Center (stored)', page: 'Command Center',
    about: 'The nightly Command Center snapshot: AS_OF, WIN (TD/MTD/QTR/YTD/L7D/L30D), COHORT (ALL/LFL/NEW), GEO_LEVEL/GEO_KEY/GEO_LABEL, MERCH_LEVEL/MERCH_KEY, SALE_V/Q, GM_V, DISC_V, LYSP_*, LY_*, LW_*, LM_*, PLAN_V/Q, STK_V/Q, EXCESS_V, NOSALE_STK_V, AREA_SQFT, FIXTURES.',
    grain: 'as_of x window x cohort x geo node x merch node', date: 'AS_OF', rows: '8 M', notes: 'Prefer the Command Center tools for these numbers; use SQL only for a cut they do not offer.' },
  { name: 'BRONZE.MIS_CEO_TREND', area: 'Command Center (stored)', page: 'Command Center',
    about: 'Daily / monthly trend per node: AS_OF, GRAIN (D/M), PERIOD, GEO_LEVEL/KEY, MERCH_LEVEL/KEY, SALE_V/Q, GM_V, DISC_V, LY_SALE_V, PLAN_V, STK_V.', grain: 'as_of x grain x period x node', date: 'AS_OF' },
  { name: 'BRONZE.MIS_CEO_PO', area: 'Command Center (stored)', page: 'Command Center',
    about: 'Open PO summary by segment / division: AS_OF, MERCH_LEVEL/KEY, OPEN_PO_Q/V, DC_PO_V, STORE_PO_V, OVERDUE_V, DUE_CM_V, DUE_NM_V, DUE_LATER_V.', grain: 'as_of x merch node', date: 'AS_OF' },
  { name: 'BRONZE.MIS_LOAD_RUN', area: 'Monitor', page: 'MIS Monitor',
    about: 'Data-load runs: RUN_GROUP, KIND, FROM_DT, TO_DT, STATUS, ROWS_INSERTED, ERROR_MSG, STARTED_AT, FINISHED_AT. Use for "data kab tak load hua", failed loads.', grain: 'load run', date: 'STARTED_AT' },
  // ── purchase & supply
  { name: 'GOLD.VW_PO_PENDING_DAILY_SNAP', area: 'Purchase & Supply', page: 'PO Variant Article / PO Pending',
    about: 'OPEN PO lines (PEND_QTY > 0) per store/DC x variant as of last night snapshot: PO_DATE, DELIVERY_DATE, ST_CD, PO_NUMBER, PO_ITEM, ARTICLE_NUMBER, GEN_ARTICLE, PGR, VENDOR_CODE, VENDOR_NAME, PO_STATUS, PO_QTY, PO_VAL, NET_PRICE, GR_QTY, PEND_QTY, PEND_VAL, LOADED_AT, SNAP_DATE. PO_TYPE / MC_CODE / UOM are NULL.',
    grain: 'open PO line', date: 'PO_DATE', rows: '0.12 M', notes: 'Holds only pending lines - fully received / closed POs are not here. Overdue = DELIVERY_DATE < CURRENT_DATE.' },
  { name: 'GOLD.VW_GRC_DAILY_SNAP', area: 'Purchase & Supply', page: 'PO Variant Article (GRC)',
    about: 'Goods receipts against POs: GRC_DATE, GRC_NUMBER, GRC_YEAR, GRC_LINE, MOVEMENT, PO_NUMBER, PO_ITEM, ST_CD, ARTICLE_NUMBER, VENDOR_CODE, MC_CODE, UOM, GRC_QTY, GRC_VAL (returns / reversals negative). VENDOR_NAME / PO_TYPE / PO_DATE are NULL.', grain: 'GRC line', date: 'GRC_DATE', rows: '1.5 M' },
  { name: 'SILVER.VW_PO_PENDING_NEW', area: 'Purchase & Supply', page: 'PO Pending',
    about: 'Pending PO detail with process stage: STORE_CODE, ARTICLE_NUMBER, PO_NUMBER, MAJOR_CATEGORY, DOC_DT, EX_FAC_DT, GRC_DEL_DT, DC_DEL_DT (TEXT dates), PO_STATS, PGR, ACTUAL_PO_QUANTITY/VALUE, PENDING_PO_QUANTITY/VALUE, VENDOR_NAME, ZCURRENT_PROCESS, ZONE_ID, STATE, TA_NAME, REMARKS.',
    grain: 'PO line', notes: 'Date columns are TEXT - TRY_TO_DATE().' },
  { name: 'SILVER.VW_GRC_REPORT_AKA', area: 'Purchase & Supply', page: 'GRC report',
    about: 'GRC postings: POSTING_DATE_DT, ARTICLE_NUMBER, STORE_CODE, LGORT, VENDOR_CODE, GRC_QTY, GRC_VALUE, MAJOR_CATEGORY, PO_NUMBER.', grain: 'GRC line', date: 'POSTING_DATE_DT' },
  { name: 'BRONZE.SRM_TNA_REPORT', area: 'Purchase & Supply', page: 'TNA Report',
    about: 'Time-and-action tracker, one row per pending PO line: PO_NUMBER, ARTICLE_NUMBER, VENDOR_NAME/CODE, SEGMENT, DIVISION, MAJOR_CATEGORY, DELIVERY_DATE, BUDGETED_DATE, PEND_PO_QTY, PEND_PO_VALUE, DEL_OVR_AGING, CRNT_STAT (current stage), CRNT_STAT_AGEING, PRODUCTION_STATUS, PP_STATUS, and STG_<stage> / STG_<stage>_BUDGETED / STG_<stage>_STATUS per production stage (PO_ACKNOWLEDGED, YARDAGE_RECEIVED, PP_MAKING, PP_APPROVED, FABRIC_ORDERED, ...).',
    grain: 'pending PO line', rows: '28 K', notes: 'Delayed = stage actual later than budgeted, or STATUS columns. DELIVERY_DATE is TEXT.' },
  // ── inventory
  { name: 'BRONZE.MIS_VERT_INV_ART', area: 'Inventory', page: 'Vertical Inventory (Article)',
    about: 'Inventory movement per plant x article x storage location for one AS_OF_DATE: ST_CD, SEG, DIV, SUB_DIV, MJ, GEN_ART, CLR, ART, SLOC, SRC, OP_Q/OP_V (opening), IN_Q, OUT_Q, CL_Q/CL_V (closing), NEG_Q/NEG_V, MAP (moving avg price), ART_TYPE.',
    grain: 'as_of x plant x article x sloc', date: 'AS_OF_DATE', rows: '1 B', notes: 'ALWAYS filter AS_OF_DATE (latest = MAX(AS_OF_DATE)).' },
  { name: 'BRONZE.MIS_INV_DASH_OPT', area: 'Inventory', page: 'Inventory Dashboard',
    about: 'Store x option (style + colour) inventory health for one AS_OF_DATE: ST_CD, ST_TYP, GEN_ART, CLR, CLR_FAM, SEG, DIV, SUB_DIV, MJ, N_VAR, CL_Q/CL_V, SHELF_Q/V, TR_Q/V (in transit), PIPE_Q/V, WH_Q/V, S7_Q, S30_Q/V/GM, S90_Q/V/GM (sale last 7/30/90 days), LAST_SALE, MAP.',
    grain: 'as_of x store x option', date: 'AS_OF_DATE', rows: '355 M', notes: 'ALWAYS filter AS_OF_DATE. Ageing / no-sale stock: LAST_SALE.' },
  { name: 'BRONZE.MIS_INV_DASH_SZ', area: 'Inventory', page: 'Inventory Dashboard (size)',
    about: 'Same as MIS_INV_DASH_OPT plus SZ (size): size-level stock and 7/30/90-day sale.', grain: 'as_of x store x option x size', date: 'AS_OF_DATE', rows: '731 M', notes: 'ALWAYS filter AS_OF_DATE and a store or category.' },
  { name: 'BRONZE.MIS_INV_DASH_WK', area: 'Inventory', page: 'Inventory Dashboard (weeks)',
    about: 'Weekly sale per store x category: AS_OF_DATE, ST_CD, SEG, DIV, SUB_DIV, MJ, WK, WK_END, S_Q, S_V, S_GM.', grain: 'as_of x store x category x week', date: 'AS_OF_DATE' },
  { name: 'BRONZE.ET_ZPBI_ZWM_BIN_MOC', area: 'Inventory', page: 'Bin Wise',
    about: 'Warehouse bins: WERKS (plant), NAME1, LGORT, FLR, SEC, ROW, LGTYP, LGPLA (bin), STATUS, BIN_TYEP, CURR_STK, OP_STK, CL_STK, PICK_PEN, TOT_PEN, TD_IN_Q, TD_OUT_Q, AGING, LAST_MOV, PUR_DATE.',
    grain: 'snapshot x bin', date: 'PUR_DATE', rows: '26 M', notes: 'Filter the latest PUR_DATE.' },
  // ── SCM (DC operations)
  { name: 'SILVER.V_MSA_SCANNING_PER_HOURS', area: 'SCM', page: 'SCM Report',
    about: 'DC scanning productivity per device per day: SCAN_DATE, CARD, DEVICE_NAME, FLOOR, BENCH_MARK, BGT_QTY_<hh> / ACT_QTY_<hh> by hour, ACT_QTY_DAY, ACH_PCT_1700.', grain: 'day x device', date: 'SCAN_DATE' },
  { name: 'SILVER.V_HU_CLEARANCE_REPORT', area: 'SCM', page: 'SCM Report',
    about: 'Handling units awaiting clearance at stores: HU_CREATION_DT, REC_SITE, ST_NAME, DELIVERY, EX_HU, SAP_HU, QTY, HU_HANDOVER_DATE, LEAD_TIME_FOR_HU, STATUS, HU_AGEING.', grain: 'HU', date: 'HU_CREATION_DT' },
  { name: 'SILVER.V_PRD_REPORT', area: 'SCM', page: 'SCM Report',
    about: 'Packed-ready-to-dispatch HUs: REPORT_DATE, SHIP_POINT, STORE, STORE_DESC, SEG, NEW_HU_NO, HU_COUNT, PKD_QTY, TRF_VAL, STATUS, AGING, HU_STATUS.', grain: 'HU', date: 'REPORT_DATE' },
  { name: 'SILVER.V_IN_TRANSIT_SIT1', area: 'SCM', page: 'SCM Report',
    about: 'Stock in transit DC -> store: GOODS_ISSUE_DATE, SHIP_POINT, SHIP_TO_PARTY (store), VIA_HUB, HANDLING_UNIT_NO, HU_COUNT, NET_QTY, TRANSFER_VALUE, GOODS_ISSUE_AGEING.', grain: 'HU / delivery', date: 'GOODS_ISSUE_DATE' },
  { name: 'SILVER.V_WAZIRPUR_DISPATCH_IN_TRANSIT', area: 'SCM', page: 'SCM Report',
    about: 'Wazirpur dispatches by vehicle: ACT_DISP_DATE, EXIT_DATE, INTRANSIT_DAYS, SHIP_TO_PARTY, STR_CODE, TOT_PKT_HU, QTY, INV_VAL, STATUS, VEH_NO, TPT_NM.', grain: 'dispatch', date: 'ACT_DISP_DATE' },
  { name: 'SILVER.V_V01_STK_REPORT', area: 'SCM', page: 'SCM Report',
    about: 'DC bin stock: PLANT, SLOC, STORAGE_TYPE, BIN, FLOOR, ARTICLE, SEG, DIV, MC_CODE, MRP, TOTAL_QTY, AVAILABLE_QTY, QTY_TO_PICK, STOCK_VALUE_MRP, GR_DATE, AGEING_DAYS.', grain: 'bin x article' },
  { name: 'SILVER.V_PICKING_VS_PENDING', area: 'SCM', page: 'SCM Report',
    about: 'DC picking against delivery orders: PLANT, SOURCE_BIN, FLOOR, ARTICLE, SEG, DIV, DO_QTY, PICKED_QTY, PENDING_QTY, ACH_PCT, STATUS.', grain: 'bin x article' },
  // ── allocation
  { name: 'SILVER.V_ARS_ST_MJ_GAP', area: 'Allocation', page: 'Allocation (category)',
    about: 'Allocation run result per store x category: SESSION_ID (run), C01_WERKS (store), C03_STORE_NAME, C04_RDC, C07_SEG..C10_MAJ_CAT, C22_L7D sale, C24_PD_SALE_BGT_Q, C26_STK_0001.., C61_MBQ_ST_TTL, C64_ST_TTL_STK_BEFORE, C65_ST_MJ_FR_BEFORE (fill rate), C66_ST_MJ_REQ_BEFORE, C67_ALC_Q (allocated), C68_ST_TTL_STK_AFT.',
    grain: 'run x store x category', notes: 'Filter the latest SESSION_ID: (SELECT MAX(SESSION_ID) FROM ...) unless the user names a run.' },
  { name: 'SILVER.V_ARS_ST_GEN_CLR_GAP', area: 'Allocation', page: 'Allocation (style-colour)',
    about: 'Allocation per store x style x colour: SESSION_ID, C01_ST_CD, C09_MAJ_CAT, C12_GEN_ART, C14_CLR, C15_MRP, C31_OPT_MBQ, C35_BEFORE_ST_TTL, C38_SHORT_BEFORE, C39_SHORT_AFTER, C41_EXCESS_BEFORE, C46_ALC_Q_MACHINE, C48/C49_FILL_RATE_BEFORE/AFTER.', grain: 'run x store x option', notes: 'Filter SESSION_ID.' },
  { name: 'SILVER.V_ARS_ST_VAR_ART_GAP', area: 'Allocation', page: 'Allocation (variant)',
    about: 'Allocation per store x variant: SESSION_ID, C01_ST_CD, C09_MAJ_CAT, C11_GEN_ART, C13_VAR_ART, C15_SZ, C16_CLR, C17_MRP, C32_STK_BFR_ALC, C33_STK_AFT_ALC, C35/C36_SHORT_BEFORE/AFTER, C37/C38_EXCESS_BEFORE/AFTER, C40_ALC_Q, C41/C42_FR_PCT_BEFORE/AFTER, C52_ALLOC_STATUS, C54_SKIP_REASON.', grain: 'run x store x variant', notes: 'Filter SESSION_ID and a store or category - large.' },
  { name: 'SILVER.V_ARS_MSA_STOCK', area: 'Allocation', page: 'Allocation Gaps',
    about: 'DC (MSA) stock long format: DATE, WERKS, MATNR, PARTICULARS_NAME, PARTICULARS_VALUE.', grain: 'day x plant x article x particular', date: 'DATE' },
  // ── plans
  { name: 'AKS_GOLD.PLAN_LIVE_360_MAT', area: 'Plans', page: 'Plan Live 360',
    about: 'Plan 360 per month x store x category: MONTH_ID (YYYYMM), MONTH_LABEL, ST_CD, ST_NM, RDC_CD, MAJ_CAT, SSN, SALE_WO_Q/V (sale plan without), SALE_W_Q/V (with), SPACE_DISP_Q, TRF_SALE_Q, TRF_OP_STK, TRF_IN_STK_Q (transfer-in plan), TRF_CL_STK, TRF_SHORT_Q, TRF_EXCESS_Q, TRF_COVER_DAY.',
    grain: 'month x store x category', date: 'MONTH_ID', rows: '3.7 M', notes: 'Materialised copy of AKS_GOLD.VW_PLAN_LIVE_360 - prefer this one.' },
  { name: 'AKS_GOLD.VW_PLAN_LIVE_360_RDC', area: 'Plans', page: 'Plan Live 360 (RDC)',
    about: 'Plan 360 per month x RDC x category with purchase plan: MONTH_ID, RDC_CD, MAJ_CAT, STORES, SALE_W_Q/V, TRF_IN_STK_Q, PP_BGT_PUR_Q, PP_POS_PO_RAISED, PP_DC_STK_Q, PP_DC_SHORT_Q, PP_DC_EXCESS_Q, PP_DEL_PEND_Q.', grain: 'month x RDC x category', date: 'MONTH_ID' },
  { name: 'AKS_GOLD.VW_PLAN_STORE_LIVE', area: 'Plans', page: 'Plan Store Live',
    about: 'Live store plan: MONTH_ID, MONTH_YEAR, ST_CD, ST_NM, RDC_CD, MAJ_CAT, SALE_BGT_Q, SALE_BGT_V, GANDOLA, DISPLAY, TRANSFER_QTY, PURCHASE_QTY.', grain: 'month x store x category', date: 'MONTH_ID' },
  { name: 'AKS_GOLD.GLD_MONTH_PLAN_DAY_WISE', area: 'Plans', page: 'Sale plan (day-wise)',
    about: 'Day-wise sale plan per store x category: SESSION_ID, FY, FY_MONTH, CAL_DATE, ST_CD, SEG, DIV_CAT, SUB_DIV, MAJ_CAT, PLAN_QTY, WITH_STR_FINAL_V/Q (final plan), BUDGET_WITH_STR_FINAL_V/Q, LYSP_SALE_V, DISP_VALUE.',
    grain: 'plan session x day x store x category', date: 'CAL_DATE', rows: '1.1 B', notes: 'Holds MANY plan sessions - always filter SESSION_ID (the Command Center uses the session in BRONZE.MIS_CEO_KPI build log; else the latest by UPDATE_DT) and CAL_DATE.' },
  { name: 'AKS_GOLD.VW_AUTO_SALE_LIVE', area: 'Plans', page: 'Auto Sale / Disp vs Sale',
    about: 'Auto sale budget per month x store x category: RUN_ID, MONTH_YEAR, ST_CD, MAJ_CAT, SEG, DIV, BGT_Q/V, MTD_Q/V, L7_Q/V, L30_Q/V, AUTO_Q/V, FINAL_Q/V, FINAL_DENSITY, MTD_ACH_PCT, GM %, PSF columns.', grain: 'run x month x store x category', notes: 'Filter MONTH_YEAR (and the latest RUN_ID).' },
  { name: 'AKS_GOLD.MTF_IN_PLAN_SAVED', area: 'Plans', page: 'Transfer In plan',
    about: 'Saved transfer-in plan per store x category x month: SESSION_ID, MONTH_ID, ST_CD, MAJ_CAT, SSN, OP_STK, CM_SALE_Q, BGT_DISP_CL_Q, BGT_ST_CL_MBQ, TRF_IN_STK_Q, BGT_CL_STK, ST_CL_EXCESS_Q, ST_CL_SHORT_Q, COVER_DAY.', grain: 'session x month x store x category', date: 'MONTH_ID', rows: '60 M', notes: 'Filter SESSION_ID (latest by CREATED_AT) and MONTH_ID.' },
  { name: 'AKS_GOLD.VW_MIS_DISP_VS_SALE', area: 'Plans', page: 'Disp vs Sale',
    about: 'Display (fixtures) vs sale per month x store x category: MONTH_ID, ST_CD, SEG, DIV, MAJ_CAT, CURR_FIX, MODEL_FIX, AUTO_FIX, LYSP_FIX, *_GAP / *_GAP_PCT, CURR_DISP_Q, BGT_DISP_Q, BGT_SALE_Q/V, AUTO_SALE_Q/V, SALE_GAP_Q/V.', grain: 'month x store x category', date: 'MONTH_ID' },
];
const ALLOW = new Map(CATALOG.map((t) => [`${DB}.${t.name}`.toUpperCase(), t]));

function listDatasets(area) {
  const a = String(area || '').trim().toLowerCase();
  const rows = CATALOG.filter((t) => !a || t.area.toLowerCase().includes(a) || t.page.toLowerCase().includes(a));
  return {
    rule: 'Write table names fully qualified exactly as listed (V2RETAIL.<SCHEMA>.<TABLE>). Filter the date column on big tables.',
    datasets: rows.map((t) => ({ table: `${DB}.${t.name}`, area: t.area, page: t.page, grain: t.grain, dateColumn: t.date || null,
      approxRows: t.rows || null, about: t.about, notes: t.notes || null })),
  };
}

// ── the read-only guard ────────────────────────────────────────────────────────────────────
// Strings, quoted identifiers and comments are blanked (same length) so the checks below read only SQL.
function mask(sql) {
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    const d = sql[i + 1];
    if (c === '-' && d === '-') { while (i < n && sql[i] !== '\n') { out += ' '; i += 1; } continue; }
    if (c === '/' && d === '/') { while (i < n && sql[i] !== '\n') { out += ' '; i += 1; } continue; }
    if (c === '/' && d === '*') {
      const end = sql.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      out += ' '.repeat(stop - i); i = stop; continue;
    }
    if (c === '\'') {
      let j = i + 1;
      while (j < n) { if (sql[j] === '\\') { j += 2; continue; } if (sql[j] === '\'') { if (sql[j + 1] === '\'') { j += 2; continue; } break; } j += 1; }
      out += `'${' '.repeat(Math.max(0, Math.min(j, n - 1) - i - 1))}'`; i = j + 1; continue;
    }
    if (c === '"') {
      // A quoted identifier is kept as Q (or QQ...) so "A"."B" still shows up as a dotted name below.
      let j = i + 1;
      while (j < n && sql[j] !== '"') j += 1;
      out += `"${'Q'.repeat(Math.max(0, j - i - 1))}"`; i = j + 1; continue;
    }
    out += c; i += 1;
  }
  return out;
}

const BANNED_WORDS = /\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|CALL|EXECUTE|EXEC|COPY|PUT|GET|REMOVE|UNDROP|USE|SET|UNSET|BEGIN|COMMIT|ROLLBACK|DESCRIBE|DESC\s+TABLE|SHOW|LIST)\b/i;
const BANNED_FUNCS = /\b(RESULT_SCAN|IDENTIFIER|TABLE|SYSTEM|GETVARIABLE|EXTERNAL_FUNCTION|INFER_SCHEMA|VALIDATE)\s*[($]/i;
const IDENT = '[A-Za-z_][A-Za-z0-9_$]*|"Q*"';
// A FROM list stays open through its JOIN ... ON parts (a comma there is a comma-join, checked as a
// table); only these words end it.
const END_FROM = new Set(['WHERE', 'GROUP', 'HAVING', 'QUALIFY', 'ORDER', 'LIMIT', 'UNION', 'EXCEPT', 'INTERSECT', 'MINUS', 'WINDOW', 'FETCH', 'OFFSET', 'SELECT']);

function checkSql(raw) {
  let sql = String(raw || '').trim();
  while (sql.endsWith(';')) sql = sql.slice(0, -1).trim();
  if (!sql) throw new Error('Empty SQL.');
  if (sql.length > 20000) throw new Error('SQL is too long (20,000 characters max).');
  const m = mask(sql);
  if (m.includes(';')) throw new Error('Only ONE statement is allowed.');
  if (!/^\s*\(*\s*(SELECT|WITH)\b/i.test(m)) throw new Error('Only a SELECT (or WITH ... SELECT) query is allowed.');
  if (m.includes('@')) throw new Error('Stages and @ references are not allowed.');
  if (m.includes('$$')) throw new Error('$$ blocks are not allowed.');
  if (/\$\d/.test(m) || /SYSTEM\$/i.test(m)) throw new Error('$ columns and SYSTEM$ functions are not allowed.');
  const bw = m.match(BANNED_WORDS);
  if (bw) throw new Error(`"${bw[1].toUpperCase()}" is not allowed - read-only SELECT only.`);
  const bf = m.match(BANNED_FUNCS);
  if (bf) throw new Error(`${bf[1].toUpperCase()}() is not allowed.`);

  // Every dotted name of 3+ parts (db.schema.object, also inside expressions) must be allowlisted.
  const dotted = new RegExp(`(?:${IDENT})(?:\\s*\\.\\s*(?:${IDENT}))+`, 'g');
  for (const hit of m.match(dotted) || []) {
    const parts = hit.split('.').map((p) => p.trim());
    if (parts.length >= 3) {
      if (parts.some((p) => p.startsWith('"'))) throw new Error('Quoted identifiers in table names are not allowed - write V2RETAIL.SCHEMA.TABLE plainly.');
      const obj = parts.slice(0, 3).join('.').toUpperCase();
      if (!ALLOW.has(obj)) throw new Error(`${obj} is not one of the MIS datasets this assistant may read. Call list_datasets.`);
    }
  }
  // Every FROM / JOIN target (and each comma-separated item of a FROM list) must be an allowlisted
  // table, a CTE of this query, a sub-query, or LATERAL FLATTEN.
  const ctes = new Set();
  const cteRe = new RegExp(`(?:\\bWITH\\s+(?:RECURSIVE\\s+)?|,\\s*)(${IDENT})\\s*(?:\\([^()]*\\))?\\s+AS\\s*\\(`, 'gi');
  let c;
  while ((c = cteRe.exec(m))) ctes.add(c[1].toUpperCase());
  const tokens = m.match(new RegExp(`(?:${IDENT})(?:\\s*\\.\\s*(?:${IDENT}))*|[(),]|'[^']*'|\\S`, 'g')) || [];
  const used = new Set();
  const checkRef = (tok) => {
    const name = tok.replace(/\s+/g, '').toUpperCase();
    if (name === '(') return;
    if (name === 'LATERAL') return;
    const parts = name.split('.');
    if (parts.length === 1) {
      if (ctes.has(name)) return;
      throw new Error(`"${name}" is not a known table - write the full name V2RETAIL.<SCHEMA>.<TABLE> from list_datasets.`);
    }
    if (parts.length !== 3 || !ALLOW.has(name)) throw new Error(`${name} is not one of the MIS datasets this assistant may read - use the full V2RETAIL.<SCHEMA>.<TABLE> name from list_datasets.`);
    used.add(name);
  };
  const fromDepth = [];   // stack: paren depths at which a FROM list is open
  let depth = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    const up = t.toUpperCase();
    if (t === '(') { depth += 1; continue; }
    if (t === ')') { depth -= 1; while (fromDepth.length && fromDepth[fromDepth.length - 1] > depth) fromDepth.pop(); continue; }
    if (up === 'FROM' || up === 'JOIN') {
      const nx = tokens[i + 1];
      if (!nx) throw new Error('Incomplete FROM / JOIN.');
      if (nx.toUpperCase() === 'LATERAL') {
        if (!/^FLATTEN$/i.test(tokens[i + 2] || '')) throw new Error('Only LATERAL FLATTEN is allowed.');
      } else checkRef(nx);
      if (up === 'FROM') { while (fromDepth.length && fromDepth[fromDepth.length - 1] >= depth) fromDepth.pop(); fromDepth.push(depth); }
      continue;
    }
    if (fromDepth.length && fromDepth[fromDepth.length - 1] === depth) {
      if (END_FROM.has(up)) { fromDepth.pop(); continue; }
      if (t === ',') {
        const nx = tokens[i + 1];
        if (!nx) throw new Error('Incomplete FROM list.');
        if (nx.toUpperCase() === 'LATERAL') {
          if (!/^FLATTEN$/i.test(tokens[i + 2] || '')) throw new Error('Only LATERAL FLATTEN is allowed.');
        } else checkRef(nx);
      }
    }
  }
  if (!used.size) throw new Error('The query reads no MIS dataset - name a table from list_datasets.');
  return { sql, tables: [...used] };
}

// ── its own connection ─────────────────────────────────────────────────────────────────────
let connP = null;
function connect() {
  if (!snowflake) return Promise.reject(new Error('snowflake-sdk is not installed in planning-service.'));
  const role = process.env.CC_SQL_ROLE || sf.CFG.role;
  return new Promise((resolve, reject) => {
    const conn = snowflake.createConnection({
      account: sf.CFG.account,
      username: sf.CFG.username,
      ...sf.authOptions(),
      // No database / schema on purpose: a 1- or 2-part name cannot resolve, only V2RETAIL.SCHEMA.TABLE.
      warehouse: process.env.CC_SQL_WAREHOUSE || sf.CFG.warehouse,
      ...(role ? { role } : {}),
      clientSessionKeepAlive: true,
      timezone: 'Asia/Kolkata',
    });
    conn.connect((err) => (err ? reject(err) : resolve(conn)));
  }).then(async (conn) => {
    await exec(conn, `ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = ${STMT_TIMEOUT_S}`);
    await exec(conn, "ALTER SESSION SET QUERY_TAG = 'MIS_ASK'");
    await exec(conn, 'ALTER SESSION SET MULTI_STATEMENT_COUNT = 1');
    return conn;
  });
}
function exec(conn, sqlText) {
  return new Promise((resolve, reject) => conn.execute({ sqlText, complete: (e, s, rows) => (e ? reject(e) : resolve(rows || [])) }));
}
async function getConn() {
  if (!connP) connP = connect().catch((e) => { connP = null; throw e; });
  const conn = await connP;
  if (typeof conn.isUp === 'function' && !conn.isUp()) { connP = null; return getConn(); }
  return conn;
}

/* Runs a checked query and streams at most `cap` rows. Returns column names, rows (arrays), the total
   row count Snowflake reports, and how long it took. */
async function runChecked(rawSql, cap) {
  const { sql, tables } = checkSql(rawSql);
  const t0 = Date.now();
  const run = (conn) => new Promise((resolve, reject) => {
    conn.execute({
      sqlText: sql,
      streamResult: true,
      fetchAsString: ['Date'],
      complete: (err, stmt) => {
        if (err) return reject(err);
        const cols = (stmt.getColumns() || []).map((col) => col.getName());
        const total = stmt.getNumRows();
        const rows = [];
        if (!total) return resolve({ cols, rows, total: 0 });
        const s = stmt.streamRows({ start: 0, end: Math.min(total, cap) - 1 });
        s.on('data', (r) => rows.push(cols.map((k) => r[k])));
        s.on('error', reject);
        s.on('end', () => resolve({ cols, rows, total }));
        return undefined;
      },
    });
  });
  let out;
  try {
    out = await run(await getConn());
  } catch (e) {
    const msg = String(e.message || e);
    if (/terminated|not connected|socket|ECONNRESET|session.*(expired|gone)/i.test(msg)) { connP = null; out = await run(await getConn()); }
    else if (/timeout|cancel/i.test(msg)) throw new Error(`The query ran past ${STMT_TIMEOUT_S} s and was stopped - filter the date column / a store / a category, or aggregate first.`);
    else throw new Error(`Snowflake: ${msg.slice(0, 600)}`);
  }
  return { ...out, sql, tables, ms: Date.now() - t0 };
}

const num = (v) => (typeof v === 'number' && !Number.isInteger(v) ? Number(v.toPrecision(8)) : v);

async function runSqlTool(input) {
  const r = await runChecked(input.sql, MODEL_ROWS);
  return {
    columns: r.cols,
    rows: r.rows.map((row) => row.map(num)),
    rowCount: r.total,
    shown: r.rows.length,
    ...(r.total > r.rows.length ? { note: `Only the first ${r.rows.length} of ${r.total} rows are shown - aggregate or add ORDER BY ... LIMIT, or export to Excel for all rows.` } : {}),
    tables: r.tables,
    ms: r.ms,
  };
}

async function describeTable(input) {
  const name = String(input.table || '').trim().toUpperCase().replace(/^V2RETAIL\./, '');
  const t = CATALOG.find((x) => x.name.toUpperCase() === name);
  if (!t) throw new Error(`${input.table} is not an MIS dataset - call list_datasets.`);
  const [schema, table] = t.name.split('.');
  const cols = await sf.query(`SELECT COLUMN_NAME, DATA_TYPE FROM ${DB}.INFORMATION_SCHEMA.COLUMNS
                                WHERE TABLE_SCHEMA = @s AND TABLE_NAME = @t ORDER BY ORDINAL_POSITION`, { s: schema, t: table }, { timeout: 60 });
  let fresh = null;
  if (t.date) {
    try {
      const r = await runChecked(`SELECT MIN(${t.date}) FIRST_DATE, MAX(${t.date}) LAST_DATE FROM ${DB}.${t.name}`, 1);
      fresh = { column: t.date, from: r.rows[0]?.[0] ?? null, to: r.rows[0]?.[1] ?? null };
    } catch (e) { fresh = { column: t.date, error: e.message.slice(0, 200) }; }
  }
  return { table: `${DB}.${t.name}`, about: t.about, grain: t.grain, notes: t.notes || null, dataRange: fresh,
    columns: cols.map((c) => `${c.COLUMN_NAME} ${c.DATA_TYPE}`) };
}

module.exports = { CATALOG, listDatasets, describeTable, runSqlTool, runChecked, checkSql, mask, EXCEL_ROWS, MODEL_ROWS };
