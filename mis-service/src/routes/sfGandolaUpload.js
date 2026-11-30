'use strict';
// Snowflake D-Weekly — Gandola Bulk Upload (writes the self-contained D_WEEKLY_* input tables
// in Snowflake V2RETAIL.BRONZE). Sibling of gandolaUpload.js, which loads the MSSQL tables.
//
// All Snowflake D-Weekly inputs are fed here (masters, KPI/sale-stock data, and the reference
// tables), so the Snowflake compute (ml-engine sf_gandola) is entirely self-contained.
//
// Load strategy: chunked inline multi-row INSERT (NOT PUT/COPY-to-stage) so we never touch
// Snowflake's cloud-storage stage — the same corporate-SSL-inspection constraint that makes
// transferInPlan.js avoid streamResult also breaks PUT/COPY (*.blob / S3). Inline VALUES keeps
// every byte on the Snowflake SQL API path.
//
// Routes (relative to /api/sf-gandola-sync):
//   POST /upload/:table          — start async upload, returns { jobId }
//   GET  /upload/status/:jobId   — poll progress
//   GET  /table/:table/data      — paged grid (page,limit,search,sort,dir,filters,all)
//   GET  /table/:table/distinct  — distinct column values

const express = require('express');
const router = express.Router();
const asyncHandler = require('express-async-handler');
const multer = require('multer');
const fs = require('fs');
const os = require('os');
const path = require('path');
const XLSX = require('xlsx');
const { Readable } = require('stream');
const csvParser = require('csv-parser');
let snowflake = null;
try { snowflake = require('snowflake-sdk'); } catch (_) {}
// Credentials come from db/snowflake so key-pair auth reaches this route too;
// spreading authOptions() replaces the username/password pair below.
const { authOptions } = require('../db/snowflake');


/* Uploads land on DISK, not in memory. The ELT path (processUploadElt) PUTs the file straight to a
   Snowflake stage, so a 300 MB budget file never needs to exist as a Buffer at all; the legacy
   in-Node parse still wants one, and reads it back from the temp file itself, so behaviour there is
   unchanged. memoryStorage held the whole upload in the heap before a single row was parsed, which
   on the biggest real file was 300 MB of headroom spent on nothing. */
const UPLOAD_TMP = path.join(os.tmpdir(), 'sf_gandola_uploads');
try { fs.mkdirSync(UPLOAD_TMP, { recursive: true }); } catch (_) {}
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      // Re-created per upload: %TEMP% gets swept, and a missing dir here fails the upload with an
      // opaque multer error rather than anything actionable (see ref_dweekly_export_dir).
      try { fs.mkdirSync(UPLOAD_TMP, { recursive: true }); } catch (_) {}
      cb(null, UPLOAD_TMP);
    },
    filename: (_req, file, cb) => {
      const safe = String(file.originalname || 'upload').replace(/[^A-Za-z0-9_.\-]+/g, '_').slice(-80);
      cb(null, `${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${safe}`);
    },
  }),
  limits: { fileSize: 300 * 1024 * 1024 },
});
// diskStorage gives us file.path instead of file.buffer; the legacy parsers all want a Buffer.
const fileBuffer = (file) => (file.buffer ? file.buffer : fs.readFileSync(file.path));

const SF_SCHEMA = process.env.SF_DWEEKLY_SCHEMA || 'BRONZE';

/* Which warehouse each kind of work runs on. Moved OFF V2_WH 2026-08-17 onto the AKS family,
   mirroring db/snowflake.js and ml-engine/app/sf_wh.py. V2_WH is deliberately NOT a fallback:
   an unset env var must never put a multi-minute load on the same warehouse as a grid read.
   All three are Small by policy, so this buys isolation + AKS_RM coverage, not more compute. */
const READ_WH    = process.env.SF_READ_WAREHOUSE    || process.env.AKS_SF_WAREHOUSE        || 'AKS_WH_XS';
const COMPUTE_WH = process.env.SF_COMPUTE_WAREHOUSE || process.env.AKS_SF_LOAD_WAREHOUSE   || 'AKS_WH_L';
const UNLOAD_WH  = process.env.SF_UNLOAD_WAREHOUSE  || process.env.AKS_SF_UNLOAD_WAREHOUSE || 'AKS_WH_XL';   // D_WEEKLY_* live in BRONZE
// Table names no longer carry a family prefix (db-script 260) — the old 'D_WEEKLY_' claimed
// "weekly" for tables BOTH engines share. Kept as an empty string so the existing
// `PFX + '<INPUT>'` call sites need no churn. Outputs carry a _WK / _MO suffix instead.
const PFX = '';

// ST_MASTER is a VIEW over AKS_SILVER.SLV_DIM_STORE, the single store master
// (db-script 256). It is READ-ONLY here: no `st_master` upload slug, and the MSSQL → Snowflake
// half of the old two-way sync is gone, because Snowflake refuses INSERT/MERGE through a view.
// Store data is edited in exactly one place, the AKS uploader at /aks/store-master.
// The name is still needed to READ the flags that get pushed into MSSQL — see
// pushStoreFlagsToMssql below.
const ST_MASTER_VIEW = PFX + 'ST_MASTER';

// Whitelist — url slug → D_WEEKLY_ table + parse flags (mirrors gandolaUpload.js flags).
const TABLES = {
  // No `product_master` slug: PRODUCT_MASTER is a VIEW over AKS_SILVER.SLV_DIM_PRODUCT,
  // the single product master (db-script 258). Upload at /aks/product-master, keyed on MAJ_CAT.

  // No `space_plan_store_floor` slug: SPACE_PLAN_STORE_FLOOR is a VIEW over
  // AKS_SILVER.SLV_SP_STORE_FLOOR, the single store-floor master (db-script 262), and
  // Snowflake rejects INSERT through a view. Upload at /aks/space-plan/masters (Store Floor),
  // keyed on (ST_CD, FL). That uploader now carries C_ART / BS as well, and its ST_TTL_FIX is
  // the STORE total repeated per floor — which is what this engine has always assumed.
  // The file header 'ST-FLR FRESH FIX' -> INSTALLED_FIX alias that lived here is not needed
  // there: the AKS uploader matches on the column names in uploadCols.
  week_wise_st_floor:   { name: PFX + 'WEEK_WISE_ST_FLOOR_MASTER',            label: 'Week-wise Store Floor', weeksWide: true, weekPivot: { cellCol: 'FLR', keepZero: true } },
  // No `stg_st_calendar` slug: STG_ST_CALENDAR is a VIEW over
  // AKS_SILVER.SLV_LYSP_MASTER_PLANNING, the single store calendar (db-script 264), and
  // Snowflake rejects INSERT through a view. Upload at /aks/lysp-master instead — that one
  // table now feeds the KPI procs, the D-Monthly week↔month mapping, the AKS Week Plan and
  // Day Wise Contribution.
  kpi_data:             { name: PFX + 'ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA',       label: 'Sale/Stock KPI Data' },
  // MONTH-wise KPI data. NOTE: no D_WEEKLY_ prefix — this is the table SP_MONTH_WISE_ST_MJ_FIX_KPI_LOAD
  // hard-codes as its MERGE target, so it keeps the name the proc expects rather than being renamed
  // for cosmetic consistency. Populated by that proc (procLoad below), not by a file; the uploader
  // still works for a manual correction.
  month_kpi_data:       { name: 'MONTH_WISE_ST_MJ_FIX_KPI_DATA',               label: 'Month-wise Sale/Stock KPI Data',
                          procLoad: { proc: 'V2RETAIL.BRONZE.SP_MONTH_WISE_ST_MJ_FIX_KPI_LOAD', label: 'SP_MONTH_WISE_ST_MJ_FIX_KPI_LOAD' },
                          // The 4 families added 2026-08-18 (MTD + TD by LGORT) live in a SECOND
                          // procedure — see db-scripts/265 for why they are additive rather than
                          // folded into the one above. Both run on every load, so the 12 families
                          // can never drift apart. Only this table has a pair.
                          procLoadExtra: { proc: 'V2RETAIL.BRONZE.SP_MONTH_WISE_ST_MJ_FIX_KPI_EXT_LOAD', label: 'SP_MONTH_WISE_ST_MJ_FIX_KPI_EXT_LOAD' } },
  // ARTICLE-grain twin of the row above — same twelve families, GEN_ART_NUMBER in place of MAJ_CAT
  // (db-scripts/269). Also un-prefixed, for the same reason: its loader procs hard-code the name.
  // Roughly 20M rows per month against 1.6M at maj-cat grain, so LOAD ONE MONTH AT A TIME — a
  // blank month is accepted by the procs but means twelve of those.
  month_art_kpi_data:   { name: 'MONTH_WISE_ST_ART_FIX_KPI_DATA',              label: 'Month-wise Article KPI Data',
                          procLoad:      { proc: 'V2RETAIL.BRONZE.SP_MONTH_WISE_ST_ART_FIX_KPI_LOAD',     label: 'SP_MONTH_WISE_ST_ART_FIX_KPI_LOAD' },
                          procLoadExtra: { proc: 'V2RETAIL.BRONZE.SP_MONTH_WISE_ST_ART_FIX_KPI_EXT_LOAD', label: 'SP_MONTH_WISE_ST_ART_FIX_KPI_EXT_LOAD' } },
  /* The variant KPI pair (db-scripts/293). These REPLACED a single combined table: sale is
     windowed over TIME and stock is broken out by LOCATION, so one KPI column could not carry
     both without half the measures being meaningless on every row. The combined table and its
     procs were retired along with the /sf-var-kpi route that read them.
     Both take P_AS_OF and both support scoped truncation. */
  month_var_sale_kpi_data:  { name: 'MONTH_WISE_ST_VAR_SALE_KPI_DATA',                 label: 'Variant SALE KPI Data',
                          procLoad: { proc: 'V2RETAIL.BRONZE.SP_MONTH_WISE_ST_VAR_SALE_KPI_LOAD', label: 'SP_MONTH_WISE_ST_VAR_SALE_KPI_LOAD' },
                          procAsOf: true,
                          scopedDelete: { fyCol: 'B_FY_YEAR', monthCol: 'MONTH_NO',
                                          dateCol: 'MONTH_DATE', loadCol: 'UPDATE_DT' } },
  month_var_stock_kpi_data: { name: 'MONTH_WISE_ST_VAR_STOCK_KPI_DATA',                label: 'Variant STOCK KPI Data',
                          procLoad: { proc: 'V2RETAIL.BRONZE.SP_MONTH_WISE_ST_VAR_STOCK_KPI_LOAD', label: 'SP_MONTH_WISE_ST_VAR_STOCK_KPI_LOAD' },
                          procAsOf: true,
                          scopedDelete: { fyCol: 'B_FY_YEAR', monthCol: 'MONTH_NO',
                                          dateCol: 'MONTH_DATE', loadCol: 'UPDATE_DT' } },
  wk_wise_nat_model:    { name: PFX + 'ST_MAJ_CAT_WK_WISE_NAT_MODEL_MASTER',   label: 'Wk-wise Nat Model', wideWeekPrefix: 'WK_', mergeWide: true, mergeKey: ['ST_CD', 'MAJ_CAT', 'FY', 'BK_FLD_STATUS'],
                          // Same 'STATUS' shorthand the month-wise file uses for the book-fold column.
                          headerAlias: { STATUS: 'BK_FLD_STATUS', BOOK_FOLD_STATUS: 'BK_FLD_STATUS', BK_FLD: 'BK_FLD_STATUS' } },
  wk_wise_dimapur_model:{ name: PFX + 'ST_MAJ_CAT_WK_WISE_DIMAPUR_MODEL_MASTER', label: 'Wk-wise Dimapur Model', wideWeekPrefix: 'WK_', mergeWide: true, mergeKey: ['MAJ_CAT'] },
  maj_cat_min_max:      { name: PFX + 'MAJ_CAT_MIN_MAX_MASTER',                label: 'Maj-Cat Min/Max' },
  // GM MODEL — one row per MAJ_CAT × GND_RNG (gandola-range bucket) with CONT (sums to
  // 1.0 per range). The file's MAJOR_CAT header is aliased onto the MAJ_CAT column.
  maj_cat_gm_model:     { name: PFX + 'MAJ_CAT_GM_MODEL_MASTER',               label: 'Maj-Cat GM Model', headerAlias: { MAJOR_CAT: 'MAJ_CAT' } },
  // REVISED NATIONAL MODEL — one row per MAJ_CAT × MODEL_STATE (873 × 2 = 1,746) with MODEL_CONT,
  // the maj-cat's revised national model value for that state (a fixture count, not a share).
  // Source file "NATIONAL_MODEL_REV AS PER PRATIK SIR.xlsx".
  // MODEL_STATE is stored as the FILE spells it ('NRLM' / 'BOOKFOLD'), which differs from
  // ST_MASTER.BK_FLD_STATUS ('NRML' / 'BOOK-FOLD') — see the DDL note in auto_gandola_sf.py.
  // The aliases only map alternative HEADER names onto MODEL_STATE; the VALUES are left alone.
  maj_cat_nat_model_rev:{ name: PFX + 'MAJ_CAT_NAT_MODEL_REV_MASTER',          label: 'Maj-Cat REV Nat Model',
                          headerAlias: { MAJOR_CAT: 'MAJ_CAT', MAJ_CAT_CD: 'MAJ_CAT',
                                         STATUS: 'MODEL_STATE', BK_FLD_STATUS: 'MODEL_STATE',
                                         BK_FLD: 'MODEL_STATE', MODEL_STATUS: 'MODEL_STATE',
                                         NAT_MODEL: 'MODEL_CONT', MODEL: 'MODEL_CONT',
                                         MODEL_REV: 'MODEL_CONT', NAT_MODEL_REV: 'MODEL_CONT' } },
  st_div_fix:           { name: PFX + 'ST_DIV_FIX_MASTER',                     label: 'Store-Div Fix' },
  // Major-category → clubbed-division lookup (source file Master_div.xlsx). The file's
  // "CLUBBED DIV PA" header is aliased onto CLUBBED_DIV; MAJ_CAT matches by name.
  maj_cat_clubbed_div:  { name: PFX + 'MAJ_CAT_CLUBBED_DIV_MASTER',            label: 'Maj-Cat → Clubbed Div',
                          headerAlias: { 'CLUBBED DIV PA': 'CLUBBED_DIV', 'CLUBBED DIV': 'CLUBBED_DIV', MAJOR_CAT: 'MAJ_CAT', MAJ_CAT_CD: 'MAJ_CAT' } },
  // REV NAT CONT — one row per MAJ_CAT (source file NATIONAL_REV_CONT.xlsx). The share is within
  // the maj-cat's segment-level group: each apparel DIV sums to 1.0 and the whole GM SEGMENT sums
  // to 1.0 across its GM + LS REV-DIVs, so a complete file totals 4.0.
  maj_cat_rev_nat_cont: { name: PFX + 'MAJ_CAT_REV_NAT_CONT_MASTER',           label: 'Maj-Cat REV NAT CONT',
                          headerAlias: { MAJOR_CAT: 'MAJ_CAT', MAJ_CAT_CD: 'MAJ_CAT',
                                         'REV NAT CONT': 'REV_NAT_CONT', 'NAT_REV_CONT': 'REV_NAT_CONT',
                                         'NAT REV CONT': 'REV_NAT_CONT', 'REV_CONT': 'REV_NAT_CONT' } },
  // DIV-WISE GM RANKING — merchandising rank per MAJ_CAT within its REV-DIV (GM segment only).
  // The source workbook's headers are irregular and are aliased rather than corrected by hand:
  // ' REV-DIV' has a LEADING SPACE (norm() trims it, so no alias needed) and the rank column is
  // misspelt 'DIV-WSIE RANKING'. Both the typo and the correct spelling are accepted, so a fixed
  // file keeps loading. MAJ_CAT is unique in the file; REV_DIV is carried as an attribute but is
  // still part of the merge key, so a maj-cat that moves between GM and LS cannot leave a stale row.
  maj_cat_div_gm_rank:  { name: PFX + 'MAJ_CAT_DIV_WISE_GM_RANKING_MASTER',    label: 'Maj-Cat DIV-WISE GM Ranking',
                          mergeWide: true, mergeKey: ['REV_DIV', 'MAJ_CAT'],
                          headerAlias: { 'DIV WSIE RANKING': 'DIV_WISE_RANKING',
                                         'DIV_WSIE_RANKING': 'DIV_WISE_RANKING',
                                         'DIV WISE RANKING': 'DIV_WISE_RANKING',
                                         'DIV_WISE_RANK': 'DIV_WISE_RANKING',
                                         RANKING: 'DIV_WISE_RANKING', RANK: 'DIV_WISE_RANKING',
                                         'REV DIV': 'REV_DIV', DIV: 'REV_DIV',
                                         MAJOR_CAT: 'MAJ_CAT', MAJ_CAT_CD: 'MAJ_CAT' } },
  wk_wise_weightage:    { name: PFX + 'WK_WISE_WEIGHTAGE_REF',                 label: 'Week-wise Weightage Ref' },
  // ── Month-grain inputs for the D-MONTHLY engine. Both are DERIVED from their week-wise
  // siblings (no file), because the monthly engine needs exactly one row per month where the
  // weekly engine has one per week. Not wide→long like the budgets, so each has its own builder.
  // Normally derived from the week-wise master (the "Build from weeks (MODE)" button), but a
  // planner can also upload it directly to override specific months. Two file shapes are accepted:
  // LONG (…, FY_MONTH, FLR) or WIDE (…, FY, then a column per month — 'APR-26' — each cell that
  // month's floor); monthPivot unpivots the wide one onto (FY_MONTH, FLR).
  // monthScopedTruncate: "Truncate & Load" deletes ONLY the (FY, FY_MONTH) pairs the file carries
  // instead of wiping all 12 months — see the load-mode block below.
  month_st_floor:       { name: PFX + 'MONTH_WISE_ST_FLOOR_MASTER',            label: 'Month-wise Store Floor',
                          mergeWide: true, mergeKey: ['ST_CD', 'SEG', 'DIV', 'SUB_DIV', 'FY', 'FY_MONTH'],
                          // fyFromHeader: the FY is read HORIZONTALLY off each month header
                          // ('APR-26' → FY 2026-27), so one wide row can span two fiscal years and
                          // an FY column in the file is optional. See unpivotMonthsWide.
                          monthPivot: { cellCol: 'FLR', fyFromHeader: true }, monthScopedTruncate: true,
                          headerAlias: { MONTH: 'FY_MONTH', MONTH_NM: 'FY_MONTH', MONTH_NAME: 'FY_MONTH' },
                          valueNorm: { FY_MONTH: 'fyMonth' },
                          deriveFrom: { table: PFX + 'WEEK_WISE_ST_FLOOR_MASTER', label: 'Week-wise Store Floor',
                                        sqlBuilder: 'floorMode' } },
  month_weightage:      { name: PFX + 'MONTH_WISE_WEIGHTAGE_REF',              label: 'Month-wise Weightage Ref',
                          mergeWide: true, mergeKey: ['FISCAL YEAR', 'FY_MONTH'],
                          headerAlias: { MONTH: 'FY_MONTH', MONTH_NM: 'FY_MONTH', MONTH_NAME: 'FY_MONTH' },
                          valueNorm: { FY_MONTH: 'fyMonth' },
                          deriveFrom: { table: PFX + 'WK_WISE_WEIGHTAGE_REF', label: 'Week-wise Weightage Ref',
                                        sqlBuilder: 'weightageMax', fyCol: 'FISCAL YEAR' } },
  sale_budget:          { name: PFX + 'ST_MAJ_CAT_WK_WISE_SALE_BUDGET',        label: 'Wk-wise Sale Budget', twoRowWeek: true, mergeWide: true, mergeKey: ['ST_CD', 'MAJ_CAT', 'FY'] },
  disp_budget:          { name: PFX + 'ST_MAJ_CAT_WK_WISE_DISP_BUDGET',        label: 'Wk-wise Display Budget', twoRowWeek: true, mergeWide: true, mergeKey: ['ST_CD', 'MAJ_CAT', 'FY'] },
  // Month-wise budgets — LONG layout (one row per store × maj-cat × FY × month), not the week
  // tables' wide WK_<n>_* columns. The month figure is the MAX of that month's weeks (peak week).
  // MONTH → FY_MONTH, normalised to the 3-letter fiscal month (APR…MAR) on load so the stored key
  // matches the Month Wise Plan's MONTH_NM. Replace upserts by (ST_CD, MAJ_CAT, FY, FY_MONTH), so
  // a file with only some months leaves the other months untouched.
  // Normally BUILT from the week table (POST /derive/:table — MAX of each month's weeks) rather
  // than uploaded; the file uploader stays available to override a month afterwards.
  month_sale_budget:    { name: PFX + 'ST_MAJ_CAT_MONTH_WISE_SALE_BUDGET',      label: 'Month-wise Sale Budget', mergeWide: true, mergeKey: ['ST_CD', 'MAJ_CAT', 'FY', 'FY_MONTH'],
                          headerAlias: { MONTH: 'FY_MONTH', MONTH_NM: 'FY_MONTH', MONTH_NAME: 'FY_MONTH', SALE_QTY: 'QTY', BGT_QTY: 'QTY', SALE_VALUE: 'VALUE', BGT_VALUE: 'VALUE' },
                          valueNorm: { FY_MONTH: 'fyMonth' },
                          // Accepts BOTH shapes. LONG: … FY, MONTH, QTY, VALUE. WIDE: … FY then TWO
                          // columns per month naming the measure — 'APR QTY', 'APR VALUE', … — which
                          // is how a two-measure table has to go wide (one column per month could
                          // only carry one of the two figures). QTY and VALUE for the same month are
                          // recombined onto ONE long row, so the Replace merge still sees one row per
                          // (ST_CD, MAJ_CAT, FY, FY_MONTH).
                          monthPivot: { cellCols: ['QTY', 'VALUE'], fyFromHeader: true },
                          // SUM, not MAX: sale budget is a FLOW, so a month is the total of its weeks.
                          deriveFrom: { table: PFX + 'ST_MAJ_CAT_WK_WISE_SALE_BUDGET', label: 'Wk-wise Sale Budget', keys: ['ST_CD', 'MAJ_CAT', 'FY'], pairs: [['QTY', 'QTY'], ['VALUE', 'VALUE']], agg: 'SUM' } },
  month_disp_budget:    { name: PFX + 'ST_MAJ_CAT_MONTH_WISE_DISP_BUDGET',      label: 'Month-wise Display Budget', mergeWide: true, mergeKey: ['ST_CD', 'MAJ_CAT', 'FY', 'FY_MONTH'],
                          headerAlias: { MONTH: 'FY_MONTH', MONTH_NM: 'FY_MONTH', MONTH_NAME: 'FY_MONTH', BGT_DISP_QTY: 'BGT_DISP_Q', DISP_Q: 'BGT_DISP_Q', FIX: 'BGT_FIX',
                                         // BGT_DISP_VAL (db-script 267) — the display budget's VALUE, the
                                         // counterpart of the sale budget's VALUE. Aliases cover the
                                         // spellings a hand-made file is likely to use.
                                         BGT_DISP_VALUE: 'BGT_DISP_VAL', DISP_VAL: 'BGT_DISP_VAL', DISP_VALUE: 'BGT_DISP_VAL' },
                          valueNorm: { FY_MONTH: 'fyMonth' },
                          // Same multi-shape support as the sale budget, with this table's own THREE
                          // measures: 'APR BGT_FIX', 'APR BGT_DISP_Q', 'APR BGT_DISP_VAL', …
                          monthPivot: { cellCols: ['BGT_FIX', 'BGT_DISP_Q', 'BGT_DISP_VAL'], fyFromHeader: true },
                          deriveFrom: { table: PFX + 'ST_MAJ_CAT_WK_WISE_DISP_BUDGET', label: 'Wk-wise Display Budget', keys: ['ST_CD', 'MAJ_CAT', 'FY'], pairs: [['BGT_FIX', 'BGT_FIX'], ['BGT_DISP_Q', 'BGT_DISP_Q'], ['BGT_DISP_VAL', 'BGT_DISP_VAL']] } },
  // Month-grain MODEL masters — same week → month MAX rollup as the budgets. The week columns here
  // are plain WK_<n> (one measure), so the pair suffix is ''. NAT keys on the store + book-fold; the
  // DIMAPUR curve is store-less and has NO FY column, so its FY comes from the calendar.
  // monthPivot: the file may ALSO be wide — dimensions then a column per month ('Aug-26', 'SEP',
  // …), each cell that month's model value. It is unpivoted onto FY_MONTH + NAT_MODEL before the
  // load, so the wide and long shapes are the same upload.
  month_nat_model:      { name: PFX + 'ST_MAJ_CAT_MONTH_WISE_NAT_MODEL_MASTER',   label: 'Month-wise Nat Model', mergeWide: true, mergeKey: ['ST_CD', 'MAJ_CAT', 'FY', 'BK_FLD_STATUS', 'FY_MONTH'],
                          monthPivot: { cellCol: 'NAT_MODEL' },
                          headerAlias: { MONTH: 'FY_MONTH', MONTH_NM: 'FY_MONTH', MONTH_NAME: 'FY_MONTH', NAT_MODEL_VAL: 'NAT_MODEL', MODEL: 'NAT_MODEL',
                                         // Planner files head the book-fold column plain 'STATUS'.
                                         STATUS: 'BK_FLD_STATUS', BOOK_FOLD_STATUS: 'BK_FLD_STATUS', BK_FLD: 'BK_FLD_STATUS' },
                          valueNorm: { FY_MONTH: 'fyMonth' },
                          deriveFrom: { table: PFX + 'ST_MAJ_CAT_WK_WISE_NAT_MODEL_MASTER', label: 'Wk-wise Nat Model', keys: ['ST_CD', 'MAJ_CAT', 'FY', 'BK_FLD_STATUS'], pairs: [['', 'NAT_MODEL']] } },
  month_dimapur_model:  { name: PFX + 'ST_MAJ_CAT_MONTH_WISE_DIMAPUR_MODEL_MASTER', label: 'Month-wise Dimapur Model', mergeWide: true, mergeKey: ['MAJ_CAT', 'SSN', 'FY', 'FY_MONTH'],
                          monthPivot: { cellCol: 'DIMAPUR_MODEL' },
                          headerAlias: { MONTH: 'FY_MONTH', MONTH_NM: 'FY_MONTH', MONTH_NAME: 'FY_MONTH', DIMAPUR_MODEL_VAL: 'DIMAPUR_MODEL', MODEL: 'DIMAPUR_MODEL' },
                          valueNorm: { FY_MONTH: 'fyMonth' },
                          deriveFrom: { table: PFX + 'ST_MAJ_CAT_WK_WISE_DIMAPUR_MODEL_MASTER', label: 'Wk-wise Dimapur Model', keys: ['MAJ_CAT', 'SSN'], pairs: [['', 'DIMAPUR_MODEL']], fyFrom: 'calendar' } },
  // Sub-Level contribution masters (ST_CD × MAJ_CAT × <sub value> × CONT). The file's 3rd column
  // (the sub-level dimension, varies per level) is aliased into the generic SUB_VALUE column, and
  // MAJ_CAT_CD → MAJ_CAT. allSheets: concatenate every sheet (files split rows across category tabs).
  sub_fabric_2:        { name: PFX + 'ST_MAJ_CAT_FABRIC_2_CONT',        label: 'Sub-Level FABRIC_2',        allSheets: true, headerAlias: { MAJ_CAT_CD: 'MAJ_CAT', FABRIC_2: 'SUB_VALUE' } },
  sub_fit:             { name: PFX + 'ST_MAJ_CAT_FIT_CONT',             label: 'Sub-Level FIT',             allSheets: true, headerAlias: { MAJ_CAT_CD: 'MAJ_CAT', FIT: 'SUB_VALUE' } },
  sub_sz:              { name: PFX + 'ST_MAJ_CAT_SZ_CONT',              label: 'Sub-Level SZ',              allSheets: true, headerAlias: { MAJ_CAT_CD: 'MAJ_CAT', SZ: 'SUB_VALUE' } },
  sub_vnd:             { name: PFX + 'ST_MAJ_CAT_VND_CONT',             label: 'Sub-Level M_VND_CD',        allSheets: true, headerAlias: { MAJ_CAT_CD: 'MAJ_CAT', M_VND_CD: 'SUB_VALUE' } },
  sub_clr:             { name: PFX + 'ST_MAJ_CAT_CLR_CONT',             label: 'Sub-Level CLR',             allSheets: true, headerAlias: { MAJ_CAT_CD: 'MAJ_CAT', CLR: 'SUB_VALUE' } },
  sub_fab_main_mvgr_1: { name: PFX + 'ST_MAJ_CAT_FAB_MAIN_MVGR_1_CONT', label: 'Sub-Level FAB_MAIN MVGR_1', allSheets: true, headerAlias: { MAJ_CAT_CD: 'MAJ_CAT', FAB_MAIN_MVGR_1: 'SUB_VALUE' } },
  sub_fab_main_mvgr_2: { name: PFX + 'ST_MAJ_CAT_FAB_MAIN_MVGR_2_CONT', label: 'Sub-Level FAB_MAIN MVGR_2', allSheets: true, headerAlias: { MAJ_CAT_CD: 'MAJ_CAT', FAB_MAIN_MVGR_2: 'SUB_VALUE' } },
  sub_seg:             { name: PFX + 'ST_MAJ_CAT_SEG_CONT',             label: 'Sub-Level SEG',             allSheets: true, headerAlias: { MAJ_CAT_CD: 'MAJ_CAT', SEG: 'SUB_VALUE' } },
  // The EXCELPLAN_* family (8 month-wise sub-level DISP tables) was REMOVED 2026-08-17,
  // db-script 259 — uploaders and tables both. Nothing ever read them: 0 views, 0 procedures,
  // 0 tagged engine queries in 90 days. And they were provably redundant, the same defect that
  // condemned their 8 _CONT twins in db-script 254: in BOTH populated tables every one of the
  // 12 month columns held the SAME value in every row (measured 0 rows varying), and that one
  // value is already ST_MAJ_CAT_<SUB>_CONT.CONT, loaded by the sub_* uploaders above.
  // Their month columns were hardcoded JUL_2026..JUN_2027, so the schema expired July 2027 anyway.
  // Do NOT re-register them: an upload here issued CREATE OR REPLACE and would rebuild the family.
};

const norm = s => String(s).trim().toUpperCase().replace(/[\s\-]+/g, '_').replace(/[[\]]/g, '');
const jobs = new Map();
function anyJobRunning() { for (const j of jobs.values()) if (j.status === 'running') return true; return false; }

// ── Snowflake connection + promisified exec ──
// wh defaults to COMPUTE_WH (loads, DDL, merges). The three read-only routes below pass READ_WH
// so a grid or a dropdown never queues behind a multi-minute upload.
function sfConnect(wh = COMPUTE_WH) {
  if (!snowflake) throw new Error('snowflake-sdk not installed');
  return new Promise((resolve, reject) => {
    const conn = snowflake.createConnection({
      account: process.env.SF_ACCOUNT, username: process.env.SF_USER, ...authOptions(),
      database: process.env.SF_DATABASE || 'V2RETAIL', schema: SF_SCHEMA, warehouse: wh,
    });
    conn.connect((err) => err ? reject(err) : resolve(conn));
  });
}
function sfExec(conn, sqlText) {
  return new Promise((resolve, reject) => {
    conn.execute({ sqlText, complete: (err, stmt, rows) => err ? reject(err) : resolve(rows || []) });
  });
}

// Display order: ALTER TABLE ADD COLUMN appends BK_FLD_STATUS at the end, so it shows far right
// in the grid/export. Move it to sit right after MAJ_CAT (next to its dim columns). Name-based, so
// harmless for upload (mapping/merge key off names, not position); a no-op for tables lacking either.
function orderCols(cols) {
  const up = c => c.COLUMN_NAME.toUpperCase();
  const bkIdx = cols.findIndex(c => up(c) === 'BK_FLD_STATUS');
  const mcIdx = cols.findIndex(c => up(c) === 'MAJ_CAT');
  if (bkIdx === -1 || mcIdx === -1 || bkIdx === mcIdx + 1) return cols;
  const out = cols.slice();
  const [bk] = out.splice(bkIdx, 1);
  out.splice(out.findIndex(c => up(c) === 'MAJ_CAT') + 1, 0, bk);
  return out;
}

// Columns the loader/DB fills in on its own, so they do not belong in a sample CSV. Identity and
// DEFAULT columns are detectable from the schema, but the audit columns on the older tables are
// plain nullable columns with neither (PRODUCT_MASTER's ID / CREATED_AT / UPDATED_AT are
// all IS_IDENTITY=NO, DEFAULT=null), so the names have to be listed as well.
const AUTO_COL_NAMES = new Set([
  'ID', 'CREATED_AT', 'UPDATED_AT', 'CREATED_DT', 'UPDATED_DT', 'CREATE_DT', 'UPDATE_DT', 'LOADED_AT',
]);
const isAutoCol = r => r.IS_IDENTITY === 'YES' || r.COLUMN_DEFAULT != null
  || AUTO_COL_NAMES.has(String(r.COLUMN_NAME || '').toUpperCase());

// ── Live schema for a D_WEEKLY table (ordered columns) ──
async function getColumns(conn, tableName) {
  const rows = await sfExec(conn,
    `SELECT COLUMN_NAME, DATA_TYPE, IS_IDENTITY, COLUMN_DEFAULT FROM V2RETAIL.INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA='${SF_SCHEMA}' AND TABLE_NAME='${tableName}' ORDER BY ORDINAL_POSITION`);
  return orderCols(rows.map(r => ({
    COLUMN_NAME: r.COLUMN_NAME,
    DATA_TYPE: String(r.DATA_TYPE || '').toLowerCase(),
    AUTO: isAutoCol(r),
  })));
}
const isNumType = t => ['number', 'decimal', 'numeric', 'int', 'integer', 'bigint', 'smallint', 'float', 'real', 'double'].some(x => t.includes(x));
const isDateType = t => t.includes('date') || t.includes('timestamp');
const isTextType = t => t.includes('char') || t.includes('text') || t.includes('string');

// ── Dynamic new-column support (opt-in per table via cfg.dynamicCols) ───────
// No table declares dynamicCols today — ST_MASTER was the only one, and its uploader retired when
// ST_MASTER became a view (db-script 256). Kept because it is generic machinery any
// future slug can switch on; the `needs_columns` job stage and its UI are still wired.
// Client sends one of these enum keys per new column; the server maps it to a fixed SQL type,
// so no raw type string ever reaches the DDL (injection-safe). Column name is norm(header),
// validated /^[A-Z0-9_]+$/ before use.
const _SF_COL_TYPES = {
  text: 'VARCHAR(200)', number: 'NUMBER(18,4)', number2: 'NUMBER(18,2)',
  int: 'INT', date: 'DATE', boolean: 'BOOLEAN',
};
// Suggest an enum type from a column's sampled values: all-numeric → number, all-dates → date, else text.
function inferColType(values) {
  const seen = values.map(v => (v == null ? '' : String(v).trim())).filter(Boolean).slice(0, 200);
  if (!seen.length) return 'text';
  const allNum = seen.every(s => s !== '' && !isNaN(Number(s)));
  if (allNum) return 'number';
  const allDate = seen.every(s => !isNaN(new Date(s).getTime()) && /[-/]/.test(s));
  if (allDate) return 'date';
  return 'text';
}

// Date/timestamp literal, formatted from LOCAL components.
//
// Do NOT use toISOString() here. Dates reach this function as local-time Date objects — the mssql
// driver runs with useUTC:false (db/connection.js) and SheetJS cellDates builds local dates too —
// and toISOString() converts to UTC, which in IST (+05:30) rolls local midnight back to 18:30 the
// PREVIOUS day. That silently shifted every date column loaded through this router one day early;
// measured 2026-08-14 on ST_MASTER.OP_DATE, all 666 stores were -1 day against the AKS
// copy. An ISO string that arrives as text is passed straight through — reparsing 'YYYY-MM-DD'
// through Date() would treat it as UTC midnight and reintroduce the shift in the other direction.
function dateLit(dataType, v) {
  const wantTs = dataType.includes('timestamp');
  if (typeof v === 'string') {
    const m = v.trim().match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}:\d{2}))?/);
    if (m) return `'${wantTs ? `${m[1]} ${m[2] || '00:00:00'}` : m[1]}'`;
  }
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d.getTime())) return 'NULL';
  const p = n => String(n).padStart(2, '0');
  const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return `'${wantTs ? `${day} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}` : day}'`;
}

// SQL literal for one value given the column type.
function lit(dataType, v) {
  if (v === undefined || v === null || String(v).trim() === '') return 'NULL';
  if (isNumType(dataType)) { const n = parseFloat(v); return isNaN(n) ? 'NULL' : String(n); }
  if (isDateType(dataType)) return dateLit(dataType, v);
  // Trim text values on load: leading/trailing whitespace in a key column (e.g. FY ' 2026-27 ')
  // otherwise creates phantom-duplicate rows on merge — the report joins TRIM their keys, so a
  // padded copy AND a clean copy both match and fan the plan rows out.
  return `'${String(v).trim().replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}
const qcol = c => '"' + c.replace(/"/g, '""') + '"';

// ── parsing helpers (copied from gandolaUpload.js) ──
const WEEK_MIN = 1, WEEK_MAX = 53;
const isWeekHeader = h => { const s = String(h).trim(); if (!/^\d+$/.test(s)) return false; const n = parseInt(s, 10); return n >= WEEK_MIN && n <= WEEK_MAX; };
const cellIsActive = v => { if (v == null) return false; const s = String(v).trim().toLowerCase(); return !(s === '' || s === '0' || s === 'false' || s === 'n' || s === 'no'); };
const cellIsBlank = v => v === undefined || v === null || String(v).trim() === '';
function unpivotWeeksWide(raw, fileHeaders, opts = {}) {
  const { cellCol = 'FLR', keepZero = false } = opts;
  const weekCols = fileHeaders.filter(isWeekHeader);
  const dimCols = fileHeaders.filter(h => !isWeekHeader(h));
  const hasCellCol = dimCols.some(h => norm(h) === norm(cellCol));
  const out = [];
  for (const r of raw) {
    const base = {}; for (const d of dimCols) base[d] = r[d];
    for (const w of weekCols) {
      const cell = r[w];
      if (cellIsBlank(cell)) continue;
      if (!keepZero && !cellIsActive(cell)) continue;
      const row = { ...base, FY_WEEK: parseInt(String(w).trim(), 10) };
      if (!hasCellCol) row[cellCol] = cell;
      out.push(row);
    }
  }
  return out;
}
// ── Month-wise WIDE files → the LONG stored layout ──────────────────────────────
// The month masters STORE one row per month (FY_MONTH + one measure), but planners keep the same
// data wide: the dimensions, then a column per month — 'Aug-26', 'SEP', 'October 2026', or a real
// Date when Excel typed the header itself. cfg.monthPivot unpivots those columns into
// FY_MONTH + the measure column so BOTH layouts upload, which is why nothing downstream needs to
// know which shape the file had. Skipped when the file already carries a month column: that file
// is already long.
const _MONTH_FULL = ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE', 'JULY',
                     'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'];
const MONTH_COL_NAMES = new Set(['FY_MONTH', 'MONTH', 'MONTH_NM', 'MONTH_NAME']);
/* Ceiling on the LONG rows a wide month file may expand to. Sized against the service heap
   (--max-old-space-size=8192): the expansion itself, the raw parsed lines it is built from, and the
   duplicate-key Map that mergeWideReplace builds over the result all coexist at peak — roughly
   3 GB at 12M rows. 16M leaves headroom while still admitting a full three-FY budget file
   (877k lines x 12 = 10.5M). Raise it only together with the heap. */
const MAX_PIVOT_ROWS = 16_000_000;
// FISCAL order (APR opens the year), not calendar — used to emit unpivoted rows in the same
// sequence the wide file reads left-to-right, so a staged file and the source file agree.
const FISCAL_MONTHS_ORDER = ['APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP',
                             'OCT', 'NOV', 'DEC', 'JAN', 'FEB', 'MAR'];
/** A month column header → { mon: 'AUG', year: 2026|null }, or null when it is not a month.
 *  A BARE NUMBER is never a month here, for the same reason normFyMonth rejects one: '4' is April
 *  on a calendar and July in fiscal order, and guessing shifts a whole curve by three months. */
function monthHeader(h) {
  if (h instanceof Date && !isNaN(h.getTime())) return { mon: _CAL_MONTHS[h.getMonth()], year: h.getFullYear() };
  const s = String(h ?? '').trim();
  if (!s || MONTH_COL_NAMES.has(norm(s))) return null;
  // ISO date header ('2026-08-01') — how a date cell survives a CSV round-trip.
  const iso = /^(\d{4})-(\d{2})-\d{2}/.exec(s);
  if (iso) {
    const mi = parseInt(iso[2], 10) - 1;
    return (mi >= 0 && mi < 12) ? { mon: _CAL_MONTHS[mi], year: parseInt(iso[1], 10) } : null;
  }
  // 'AUG' / 'Aug-26' / 'Aug 2026' / 'August-2026' / 'Sept 26'. The alphabetic token must be a
  // PREFIX of a real month name, so 'MARGIN' is not read as MAR.
  const m = /^([A-Za-z]{3,9})[.\s\-_/']*(\d{2,4})?$/.exec(s);
  if (m) {
    const tok = m[1].toUpperCase();
    const full = _MONTH_FULL.find(f => f.startsWith(tok));
    if (full) {
      const y = m[2] ? parseInt(m[2], 10) : null;
      return { mon: full.slice(0, 3), year: y == null ? null : (y < 100 ? 2000 + y : y) };
    }
  }
  // Last resort: a Date that stringified oddly ('Fri Aug 01 2026 …'). Gated on the string actually
  // naming a month, so an unrelated header cannot be coaxed into a date by Date.parse.
  if (new RegExp(`(${_CAL_MONTHS.join('|')})`).test(s.toUpperCase())) {
    const d = new Date(s);
    if (!isNaN(d.getTime())) return { mon: _CAL_MONTHS[d.getMonth()], year: d.getFullYear() };
  }
  return null;
}
/** The fiscal year a (fiscal month, calendar year) pair belongs to, as 'YYYY-YY'. APR…DEC open the
 *  FY; JAN…MAR close the one that opened the year before. */
const fyOfMonthYear = (mon, year) => (['JAN', 'FEB', 'MAR'].includes(mon))
  ? `${year - 1}-${String(year % 100).padStart(2, '0')}`
  : `${year}-${String((year + 1) % 100).padStart(2, '0')}`;
/** '2026-2027' / ' 2026-27 ' → '2026-27'; anything else → null (then no FY check is made). */
function normFyLabel(v) {
  const m = /^(\d{4})\s*-\s*(\d{2,4})$/.exec(String(v ?? '').trim());
  if (!m) return null;
  return `${m[1]}-${m[2].slice(-2)}`;
}
/** Split a wide header into its month part and its MEASURE part, for tables that carry more than
 *  one figure per month (the budgets: QTY + VALUE, BGT_FIX + BGT_DISP_Q). 'APR QTY', 'Apr-26_VALUE'
 *  and 'AUG.BGT_DISP_Q' all resolve; the measure must be one the table actually declares, matched as
 *  a SUFFIX, so an unrelated header cannot be coaxed into a month + measure pair. Returns null when
 *  the header names no configured measure, which leaves single-measure tables on the old path.  */
function monthMeasureHeader(h, measures) {
  const raw = String(h ?? '').trim();
  if (!raw || !Array.isArray(measures) || !measures.length) return null;
  // Longest measure first, so BGT_DISP_Q wins over a hypothetical shorter prefix of itself.
  for (const meas of [...measures].sort((a, b) => String(b).length - String(a).length)) {
    const esc = String(meas).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = new RegExp('^(.*?)[.\\s\\-_/]*' + esc + '$', 'i').exec(raw);
    if (!m) continue;
    const mon = monthHeader(m[1]);
    if (mon) return { ...mon, measure: meas };
  }
  return null;
}
function unpivotMonthsWide(raw, fileHeaders, opts = {}) {
  // cellCols (a list) is the multi-measure form: one output row per month carrying EVERY measure,
  // built from headers like 'APR QTY' / 'APR VALUE'. cellCol (a single name) is the original
  // one-figure-per-month form, where the header is the bare month. Both end in the same long rows.
  const { cellCol, cellCols, fyFromHeader } = opts;
  const measures = Array.isArray(cellCols) && cellCols.length ? cellCols : null;
  // A cell is addressed by (month, measure). Single-measure tables get one pseudo-measure so the
  // rest of the function is shared rather than duplicated.
  const parse = h => (measures ? monthMeasureHeader(h, measures) : monthHeader(h));
  const monthCols = fileHeaders.map(h => ({ h, m: parse(h) })).filter(x => x.m);
  const dimCols   = fileHeaders.filter(h => !parse(h));
  const hasCellCol = !measures && dimCols.some(h => norm(h) === norm(cellCol));
  const fyHeader   = dimCols.find(h => norm(h) === 'FY');
  const out = [];
  for (const r of raw) {
    const base = {}; for (const d of dimCols) base[d] = r[d];
    const rowFy = fyHeader ? normFyLabel(r[fyHeader]) : null;
    // Multi-measure: QTY and VALUE for the same month must land on ONE row, or the merge would see
    // two rows per key and Snowflake would reject the whole file as a duplicate.
    const byMonth = new Map();
    for (const { h, m } of monthCols) {
      const cell = r[h];
      if (cellIsBlank(cell)) continue;          // month not in the file → left as it is on merge
      const row = measures ? (byMonth.get(m.mon) || { ...base, FY_MONTH: m.mon })
                           : { ...base, FY_MONTH: m.mon };
      const hdrFy = m.year != null ? fyOfMonthYear(m.mon, m.year) : null;
      if (fyFromHeader) {
        // ── FY read HORIZONTALLY, from the month header ────────────────────────────────────
        // In a wide file the fiscal year is a property of the COLUMN, not of the row: one row of
        // APR-26 … MAR-27 … APR-27 spans two fiscal years, which a single vertical FY column
        // cannot express. So the header's year wins and FY is written per cell. A header with no
        // year ('APR') has nothing to read, and falls back to the row's FY column.
        if (hdrFy) row[fyHeader || 'FY'] = hdrFy;
        else if (rowFy) row[fyHeader || 'FY'] = rowFy;
      } else if (hdrFy && rowFy && hdrFy !== rowFy) {
        // Vertical-FY tables keep the strict check: loading 'Aug-25' figures under FY 2026-27
        // would silently overwrite a real month with the wrong year's numbers, undetectably.
        throw new Error(`Column "${h}" is ${m.mon}-${m.year}, which belongs to FY ${hdrFy}, but the `
          + `row's FY is ${rowFy}. Fix the FY column or the month headers — the month is not `
          + `re-dated to match.`);
      }
      if (measures) {
        row[m.measure] = cell;                  // 0 is kept: a budget of zero is data
        byMonth.set(m.mon, row);                // pushed once per month, after every measure landed
      } else {
        if (!hasCellCol) row[cellCol] = cell;
        out.push(row);
      }
    }
    // A month present for only ONE of its measures still loads: the other stays undefined and is
    // simply not in the INSERT/MERGE column set for that row, so it keeps its stored value rather
    // than being zeroed. Emitted in fiscal order so the staged rows read APR→MAR like the file.
    if (measures) {
      for (const mon of FISCAL_MONTHS_ORDER) {
        if (byMonth.has(mon)) out.push(byMonth.get(mon));
      }
    }
  }
  return out;
}

function isCsvFile(file) { const n = (file.originalname || '').toLowerCase(); return n.endsWith('.csv') || /csv|text\/plain/.test(file.mimetype || ''); }
// Strip a leading UTF-8 BOM and normalise line endings (CRLF/CR → LF). csv-parser only splits rows
// on \n, so a \r-only file (some Excel/Mac exports) would otherwise collapse into ONE giant row —
// which then blew the stack at Math.max(...keys) and crashed the whole process. Byte-level so any
// encoding survives; single O(n) pass, fast even for 100 MB+ files.
function stripBomNormalize(buf) {
  let b = buf;
  if (b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) b = b.slice(3);
  if (!b.includes(0x0D)) return b;                 // no CR → nothing to normalise
  const out = Buffer.allocUnsafe(b.length);
  let j = 0;
  for (let i = 0; i < b.length; i++) {
    const c = b[i];
    if (c === 0x0D) { out[j++] = 0x0A; if (b[i + 1] === 0x0A) i++; }  // CR or CRLF → single LF
    else out[j++] = c;
  }
  return out.subarray(0, j);
}
// Sniff the field delimiter from the header line. Excel/exports sometimes emit TAB- or
// semicolon-delimited files with a .csv name; csv-parser (comma default) would then read
// each row as ONE field → "none of the columns match". Count candidates on the first line
// and pick the most frequent; default comma.
function sniffDelimiter(b) {
  const nl = b.indexOf(0x0A);
  const head = (nl === -1 ? b : b.subarray(0, nl)).toString('utf8');
  let best = ',', bestN = 0;
  for (const d of [',', '\t', ';', '|']) {
    const n = head.split(d).length - 1;
    if (n > bestN) { bestN = n; best = d; }
  }
  return best;
}
function parseCsvBuffer(buf) {
  const b = stripBomNormalize(buf);
  const separator = sniffDelimiter(b);
  return new Promise((resolve, reject) => {
    const out = []; const s = new Readable(); s.push(b); s.push(null);
    s.pipe(csvParser({ separator })).on('data', r => out.push(r)).on('end', () => resolve(out)).on('error', reject);
  });
}
// Rows from ONE sheet, treating its first row as the header — the original behaviour, unchanged.
// (No '!ref' repair here on purpose: measured on xlsx 0.18.5, the READER synthesises the range from
// the cell data even when <dimension> is absent from the sheet XML, so a sheet that comes back with
// no range came back with no CELLS. Guarding it would be dead code implying a cause that is not real.)
function _sheetRows(wb, sn) {
  const ws = wb.Sheets[sn];
  return ws ? XLSX.utils.sheet_to_json(ws, { defval: null }) : [];
}
/* Rows from one sheet when the header is NOT the first row — a title line, a logo row or a couple
   of blank rows above it. Finds the first row carrying at least two non-empty cells, calls that the
   header, and reads the rest against it. Only ever used as a fallback, so a file that already parses
   keeps its exact previous result. */
function _sheetRowsOffsetHeader(wb, sn) {
  const ws = wb.Sheets[sn];
  if (!ws) return [];
  const matrix = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, blankrows: false });
  const hdrIx = matrix.findIndex(r => (r || []).filter(v => !_blank(v)).length >= 2);
  if (hdrIx < 0) return [];
  const hdr = (matrix[hdrIx] || []).map(h => String(h ?? '').trim());
  const out = [];
  for (let r = hdrIx + 1; r < matrix.length; r++) {
    const row = matrix[r];
    if (!row || row.every(_blank)) continue;
    const o = {};
    hdr.forEach((h, i) => { if (h) o[h] = row[i] === undefined ? null : row[i]; });
    out.push(o);
  }
  return out;
}
/* True when the header row xlsx picked is obviously NOT the header. When a sheet starts with a title
   line, sheet_to_json happily returns rows — keyed by the title cell and '__EMPTY', '__EMPTY_1', …
   for every column after it. That is not an empty file, so a row-count check sails straight past it
   and the load fails later with "none of the columns match", pointing at the wrong thing.
   Half or more placeholder keys means the row was a title, not a header. One stray unnamed column in
   an otherwise-named file (a formatted blank at the end, very common) stays well under that. */
function _headerLooksWrong(rows) {
  const keys = Object.keys(rows[0] || {});
  if (!keys.length) return true;
  const junk = keys.filter(k => /^__EMPTY(_\d+)?$/.test(k)).length;
  return junk * 2 >= keys.length;
}
function parseWorkbookBuffer(buf, allSheets = false) {
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
  if (allSheets) {
    // Sub-Level and EXCELPLAN files split rows across category sheets (MENS/LADIES&GM/KIDS…) with
    // identical headers — concatenate every sheet into one row set.
    const out = [];
    for (const sn of wb.SheetNames) for (const r of _sheetRows(wb, sn)) out.push(r);
    if (out.length) return out;
  } else {
    /* Sheet 1 first, exactly as before — so every file that loads today loads identically. The
       fallbacks below exist because "File contains no data rows" used to be the whole story for a
       perfectly good workbook whose data simply was not on the first sheet (a cover or instructions
       sheet in front of it) or sat under a title row. Both are ordinary in hand-made files and
       neither is the user's mistake to debug from a four-word message. */
    let salvage = null;                 // non-empty but junk-headered; used only as a last resort
    for (const [i, sn] of wb.SheetNames.entries()) {
      const rows = _sheetRows(wb, sn);
      if (!rows.length) continue;
      if (!_headerLooksWrong(rows)) {
        if (i > 0) console.log(`[sf-gandola-upload] sheet "${wb.SheetNames[0]}" had no usable rows; read "${sn}" instead (${rows.length} rows)`);
        return rows;
      }
      if (!salvage) salvage = rows;
    }
    // Every sheet either empty or title-topped — retry each looking for the real header row.
    for (const sn of wb.SheetNames) {
      const rows = _sheetRowsOffsetHeader(wb, sn);
      if (rows.length && !_headerLooksWrong(rows)) {
        console.log(`[sf-gandola-upload] sheet "${sn}": header is not row 1 — read ${rows.length} rows from an offset header`);
        return rows;
      }
    }
    // Never turn a file that used to load into a hard failure: if something parsed at all, hand it
    // on and let the column-matching step report what it could not place.
    if (salvage) return salvage;
  }
  // Nothing anywhere. Say what the file actually contains, so the next step is obvious.
  const detail = wb.SheetNames.map(sn => {
    const ws = wb.Sheets[sn];
    const n = ws ? Object.keys(ws).filter(k => k[0] !== '!').length : 0;
    const ref = ws && ws['!ref'];
    return `"${sn}" (${n} cell${n === 1 ? '' : 's'}${ref ? ', ' + ref : ', no range'})`;
  }).join(', ') || 'none';
  /* A sheet with ZERO cells out of a large .xlsx is almost always the in-memory parser giving up,
     not an empty file: XLSX.read inflates the whole workbook and holds every sheet's XML as one
     JavaScript string, and a big sheet blows past what that can hold — SheetJS then hands back an
     empty sheet instead of throwing. Saying "check the header row" to someone holding a 145 MB file
     sends them looking in the wrong place, so name the size and point at the CSV path, which is
     streamed (csv-parser) and has no such ceiling. */
  const mb = buf.length / (1024 * 1024);
  const noCells = wb.SheetNames.every(sn => {
    const ws = wb.Sheets[sn];
    return !ws || !Object.keys(ws).filter(k => k[0] !== '!').length;
  });
  if (noCells && mb >= 25) {
    throw new Error(`Could not read any cells from this ${mb.toFixed(0)} MB .xlsx — sheets: ${detail}. `
      + 'A workbook this large is parsed entirely in memory and the reader returns an empty sheet '
      + 'when it cannot hold the sheet, which is the likely cause here rather than the file being '
      + 'empty. Save it as CSV and upload that instead: the CSV path is streamed row by row and has '
      + 'no size ceiling. (Open the file in Excel and use File > Save As > CSV UTF-8.)');
  }
  throw new Error(`No data rows found in the workbook. Sheets: ${detail}. `
    + 'Check that the data is on one of these sheets, that the header row names the columns, and that '
    + 'there is at least one row under it.');
}
function parseWorkbookMatrix(buf) {
  // dense / cellHTML:false change storage, not values (blankrows:false below, so
  // dense is exact). Every sheet is still parsed - the walk below may need any of
  // them - and cellText stays on: with cellDates:true, SheetJS 0.18.5 drops the
  // whole sheet when it is off and a cell uses an undefined built-in number format.
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: true, cellHTML: false, dense: true });
  // Walk to the first sheet that actually has rows: the two-row week budget files come from the
  // same hands as the month ones, so a cover sheet in front of the data is just as likely.
  for (const sn of wb.SheetNames) {
    if (!wb.Sheets[sn]) continue;
    const m = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, defval: null, blankrows: false });
    if (m.length) return m;
  }
  return [];
}
function parseCsvMatrix(buf) {
  const b = stripBomNormalize(buf);
  const separator = sniffDelimiter(b);
  return new Promise((resolve, reject) => {
    const out = []; const s = new Readable(); s.push(b); s.push(null);
    const stream = s.pipe(csvParser({ headers: false, separator }));
    stream.on('data', row => {
      try {
        // NB: no Math.max(...keys) — spreading a many-column row (e.g. a malformed single-row file)
        // overflows the call stack. Compute the max index with a plain loop instead.
        let maxK = -1; for (const k of Object.keys(row)) { const n = Number(k); if (n > maxK) maxK = n; }
        const arr = []; for (let i = 0; i <= maxK; i++) { const v = row[i]; arr[i] = (v === undefined || v === '') ? null : v; }
        out.push(arr);
      } catch (e) { stream.destroy(); reject(e); }   // never let a throw in 'data' become an uncaught crash
    }).on('end', () => resolve(out)).on('error', reject);
  });
}
const _blank = v => v === undefined || v === null || String(v).trim() === '';
function keyAlias(top) {
  const n = norm(top);
  if (['ST_CD', 'STCD', 'STORE', 'STORECODE', 'STORE_CD', 'STORE_CODE'].includes(n)) return 'ST_CD';
  if (['MAJCAT', 'MAJ_CAT', 'MAJCATEGORY', 'MAJOR_CATEGORY', 'MAJ_CATEGORY'].includes(n)) return 'MAJ_CAT';
  if (['FY', 'FISCAL_YEAR', 'FISCALYEAR', 'FINANCIAL_YEAR', 'FIN_YEAR'].includes(n)) return 'FY';
  return n;
}
// ── value normalisers (cfg.valueNorm: { DB_COLUMN: 'normaliserName' }) ──────────
// Applied to the mapped rows just before load, so a dimension whose spelling varies file to
// file lands as ONE canonical key instead of silently splitting the table into variants.
const _FY_MONTHS = ['APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC', 'JAN', 'FEB', 'MAR'];
const _CAL_MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
// Month cells arrive as 'APR' / 'April' / 'Apr-26' / a real Date (xlsx cellDates turns 'Apr-26'
// into one). Normalise to the 3-letter UPPER month so the stored value matches MONTH_NM in the
// Month Wise Plan. A BARE NUMBER is rejected rather than guessed: '4' is April to whoever typed a
// calendar month and July to whoever typed fiscal month 4 (APR = 1), and picking either silently
// shifts a store's whole budget by three months.
function normFyMonth(v) {
  if (v === undefined || v === null) return v;
  if (v instanceof Date && !isNaN(v.getTime())) return _CAL_MONTHS[v.getMonth()];
  const s = String(v).trim();
  if (!s) return v;
  if (/^\d+(\.\d+)?$/.test(s)) {
    throw new Error(`MONTH value "${s}" is a number — use the 3-letter month name instead `
      + `(APR, MAY, … MAR). A digit is ambiguous: 4 reads as April on a calendar and as July in `
      + `fiscal order, so it is not guessed.`);
  }
  for (const tok of s.toUpperCase().match(/[A-Z]+/g) || []) {
    const k = tok.slice(0, 3);
    if (_FY_MONTHS.includes(k)) return k;
  }
  throw new Error(`MONTH value "${s}" is not a recognisable month — expected APR … MAR `
    + `(full names like "April" and forms like "Apr-26" are accepted).`);
}
const _NORMALISERS = { fyMonth: normFyMonth };

// CALENDAR month abbreviations, in calendar order — what SP_MONTH_WISE_ST_MJ_FIX_KPI_LOAD's
// P_MONTH expects (it matches on UPPER(MONTHNAME(date)) = UPPER(LEFT(P_MONTH,3))). NOT the fiscal
// order used by FY_MONTH on the derived month masters.
const CAL_MONTH_ABBR = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN',
                        'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

// For this many days into a new month, a 'CURRENT' KPI load also re-runs the month that just
// closed, so it ends up holding its own final day instead of stopping one short. See the long
// note above module.exports.kpiLoad. Three rather than one because the sweep has to survive a
// single failed or skipped run, which is exactly what happened at the end of Aug-2026.
const KPI_CATCHUP_DAYS = 3;

function parseTwoRowWeek(matrix) {
  if (!Array.isArray(matrix) || matrix.length < 3) return null;
  const top = matrix[0] || [], sub = matrix[1] || [];
  const subRowExists = sub.slice(0, 3).every(_blank) && sub.some((v, i) => i >= 3 && !_blank(v));
  if (!subRowExists) return null;
  const width = Math.max(top.length, sub.length);
  const fields = new Array(width).fill(null);
  let curWeek = null, started = false;
  for (let c = 0; c < width; c++) {
    const t = String(top[c] ?? '').trim();
    const wk = t.match(/week\s*0*(\d+)/i) || (/^\d+$/.test(t) ? [null, t] : null);
    if (wk) { curWeek = parseInt(wk[1], 10); started = true; }
    if (!started) { if (!_blank(t)) fields[c] = keyAlias(t); continue; }
    const s = String(sub[c] ?? '').trim();
    if (_blank(s) || curWeek == null) continue;
    fields[c] = `WK_${curWeek}_${norm(s)}`;
  }
  const raw = [];
  for (let r = 2; r < matrix.length; r++) {
    const row = matrix[r]; if (!row || row.every(_blank)) continue;
    const o = {}; for (let c = 0; c < width; c++) if (fields[c]) o[fields[c]] = row[c]; raw.push(o);
  }
  return { raw, fileHeaders: fields.filter(Boolean) };
}
function buildMapping(fileHeaders, cols, cfg) {
  const byNorm = new Map(cols.map(c => [norm(c.COLUMN_NAME), c]));
  // headerAlias (norm(file header) → target DB column) lets a file column with a different name
  // map to a live column — e.g. MAJ_CAT_CD → MAJ_CAT, or a per-sub-level dimension → SUB_VALUE.
  const alias = {};
  for (const [k, v] of Object.entries(cfg.headerAlias || {})) alias[norm(k)] = norm(v);
  const matchNorm = h => {
    const nh = norm(h);
    if (alias[nh]) return alias[nh];
    return (cfg.wideWeekPrefix && /^\d+$/.test(String(h).trim()))
      ? norm(cfg.wideWeekPrefix + String(h).trim()) : nh;
  };
  const mapped = fileHeaders.map(h => ({ header: h, col: byNorm.get(matchNorm(h)) })).filter(m => m.col);
  return { mapped, usedCols: mapped.map(m => m.col) };
}

// ── Snowflake load: chunked inline multi-row INSERT ──
async function insertRows(conn, tableName, usedCols, rows, job, chunkOverride) {
  const colList = usedCols.map(c => qcol(c.COLUMN_NAME)).join(', ');
  const chunk = chunkOverride || Math.max(200, Math.floor(50000 / Math.max(1, usedCols.length)));
  for (let i = 0; i < rows.length; i += chunk) {
    const slice = rows.slice(i, i + chunk);
    const values = slice.map(r => '(' + usedCols.map(c => lit(c.DATA_TYPE, r[c.COLUMN_NAME])).join(', ') + ')').join(', ');
    await sfExec(conn, `INSERT INTO ${tableName} (${colList}) VALUES ${values}`);
    job.doneChunks += 1; job.inserted += slice.length;
  }
}

// Column-wise merge for a WIDE table (nat-model / budgets): stage → MERGE (update present cols + insert new keys).
async function mergeWideReplace(conn, cfg, usedCols, rows, job) {
  const used = usedCols.map(c => c.COLUMN_NAME);
  const missing = (cfg.mergeKey || []).filter(k => !used.includes(k));
  if (missing.length) throw new Error(`Replace-merge needs key column(s) ${missing.join(', ')} in the file. Add them or use a full file.`);
  const key = cfg.mergeKey.filter(k => used.includes(k));
  const valCols = used.filter(c => !key.includes(c));
  // Snowflake rejects a MERGE whose source holds two rows for one key (the UPDATE would be
  // nondeterministic) with an opaque "Duplicate row detected during DML action". Catch it here and
  // name the offending keys. Much more likely on the LONG month-budget files (one row per month)
  // than on the wide week tables, but a real error for either — nothing loads in both cases.
  const counts = new Map();
  for (const r of rows) {
    const k = key.map(c => String(r[c] ?? '').trim()).join(' | ');
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const dups = [];
  for (const [k, n] of counts) if (n > 1) { dups.push(`${k} (x${n})`); if (dups.length === 3) break; }
  if (dups.length) throw new Error(`File has duplicate ${key.join(' + ')} rows — each key must appear once for a Replace merge. First few: ${dups.join('; ')}.`);
  const stage = '_SF_WIDE_STAGE';
  const colDefs = usedCols.map(c => `${qcol(c.COLUMN_NAME)} ${c.DATA_TYPE.includes('char') || c.DATA_TYPE.includes('text') || c.DATA_TYPE.includes('string') ? 'VARCHAR' : (c.DATA_TYPE.includes('date') || c.DATA_TYPE.includes('timestamp') ? 'TIMESTAMP_NTZ' : 'NUMBER(18,6)')}`).join(', ');
  await sfExec(conn, `CREATE OR REPLACE TEMPORARY TABLE ${stage} (${colDefs})`);
  await insertRows(conn, stage, usedCols, rows, job);
  const on = key.map(k => `tgt.${qcol(k)}=s.${qcol(k)}`).join(' AND ');
  const setC = valCols.map(c => `tgt.${qcol(c)}=s.${qcol(c)}`).join(', ');
  const ins = used.map(qcol).join(', ');
  const insS = used.map(c => `s.${qcol(c)}`).join(', ');
  let merge = `MERGE INTO ${cfg.name} tgt USING ${stage} s ON ${on} `;
  if (valCols.length) merge += `WHEN MATCHED THEN UPDATE SET ${setC} `;
  merge += `WHEN NOT MATCHED THEN INSERT (${ins}) VALUES (${insS})`;
  await sfExec(conn, merge);
  await sfExec(conn, `DROP TABLE IF EXISTS ${stage}`);
}

// Load tail: map file headers → live columns, then insert/merge/replace. Re-reads the live
// columns so any just-added (confirmed) columns are picked up. Sets job.status='completed'.
async function runLoad(conn, cfg, mode, raw, fileHeaders, job) {
  const t0 = Date.now();
  const cols = await getColumns(conn, cfg.name);
  const { mapped, usedCols } = buildMapping(fileHeaders, cols, cfg);
  if (!mapped.length) throw new Error(`None of the file's columns match ${cfg.name}. File headers: ${fileHeaders.join(', ')}. Expected: ${cols.map(c => c.COLUMN_NAME).join(', ')}.`);
  const rows = raw.map(r => { const o = {}; for (const m of mapped) o[m.col.COLUMN_NAME] = r[m.header]; return o; });

  for (const [col, fn] of Object.entries(cfg.valueNorm || {})) {
    const f = _NORMALISERS[fn];
    if (!f || !usedCols.some(c => c.COLUMN_NAME === col)) continue;
    for (const r of rows) r[col] = f(r[col]);
  }

  job.totalRows = job.totalRecords = rows.length;
  job.totalChunks = Math.ceil(rows.length / Math.max(200, Math.floor(50000 / Math.max(1, usedCols.length))));
  job.mappedColumns = usedCols.map(c => c.COLUMN_NAME);
  job.stage = 'inserting';

  if (mode === 'truncate' && cfg.monthScopedTruncate) {
    // ── Truncate & Load, SCOPED to the (FY, FY_MONTH) pairs the FILE carries ──────────────
    // A month master holds all 12 months of a fiscal year, so a full TRUNCATE to load one month
    // would silently destroy the other eleven. This deletes only the months being uploaded, then
    // inserts — so the file is authoritative for those months and nothing else moves. Same idea
    // as the week-wise Replace branch below (delete only the file's weeks).
    //
    // Unlike Replace (a merge by key), this DELETES first, so rows that exist in the table but not
    // in the file for those months are REMOVED rather than left behind. That is the point: it is
    // the only mode that can clear stale or duplicated rows for a month.
    //
    // Compared TRIMMED/UPPER-cased on the stored side deliberately: rows loaded before the
    // trim-on-load fix carry padded FY / FY_MONTH, and a bare `=` would leave those behind — the
    // exact way duplicates survived a reload before.
    const byFy = new Map();
    for (const r of rows) {
      const fy = r.FY == null ? '' : String(r.FY).trim();
      const mo = r.FY_MONTH == null ? '' : String(r.FY_MONTH).trim().toUpperCase();
      if (!fy || !mo) continue;
      if (!byFy.has(fy)) byFy.set(fy, new Set());
      byFy.get(fy).add(mo);
    }
    // No resolvable scope = we cannot tell what to clear. Erroring beats the two silent
    // alternatives (wipe everything, or append on top of the months already there).
    if (!byFy.size) {
      throw new Error('Truncate & Load needs FY and a month on every row, and none could be read. '
        + 'Use either a FY_MONTH column or wide month columns (e.g. "APR-26"), with FY filled in.');
    }
    const q = s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "''");
    const cleared = [];
    for (const [fy, moSet] of byFy) {
      const months = [...moSet];
      await sfExec(conn, `DELETE FROM ${cfg.name} WHERE LTRIM(RTRIM(FY))='${q(fy)}' `
        + `AND UPPER(LTRIM(RTRIM(FY_MONTH))) IN (${months.map(m => `'${q(m)}'`).join(',')})`);
      cleared.push(`${fy}: ${months.join(', ')}`);
    }
    job.scopedTruncate = cleared;
    await insertRows(conn, cfg.name, usedCols, rows, job);
  } else if (mode === 'truncate') {
    // Truncate & Load — wipes the WHOLE table first, whatever the table's own Replace strategy is
    // (merge-by-key for the wide tables, delete-only-the-file's-weeks for the week-wise ones).
    // Leaves the table holding exactly what the file holds.
    await sfExec(conn, `TRUNCATE TABLE ${cfg.name}`);
    await insertRows(conn, cfg.name, usedCols, rows, job);
  } else if (mode === 'replace' && cfg.mergeWide) {
    await mergeWideReplace(conn, cfg, usedCols, rows, job);
  } else {
    if (mode === 'replace') {
      if (cfg.weeksWide) {
        const byFy = new Map();
        for (const r of rows) { const fy = r.FY, wk = r.FY_WEEK; if (fy == null || wk == null) continue; if (!byFy.has(fy)) byFy.set(fy, new Set()); byFy.get(fy).add(wk); }
        for (const [fy, wkSet] of byFy) {
          const weeks = [...wkSet].map(w => parseInt(w, 10)).filter(n => !isNaN(n));
          if (weeks.length) await sfExec(conn, `DELETE FROM ${cfg.name} WHERE FY='${String(fy).replace(/\\/g, '\\\\').replace(/'/g, "''")}' AND FY_WEEK IN (${weeks.join(',')})`);
        }
      } else {
        await sfExec(conn, `TRUNCATE TABLE ${cfg.name}`);
      }
    }
    await insertRows(conn, cfg.name, usedCols, rows, job);
  }
  job.status = 'completed'; job.stage = 'done';
  job.result = { inserted: job.inserted, table: cfg.name, mode, addedColumns: job.addedColumns || [],
                 // Which months a scoped Truncate & Load cleared — shown in the UI so the user can
                 // see the blast radius was the file's months and nothing else.
                 ...(job.scopedTruncate ? { clearedPeriods: job.scopedTruncate } : {}) };
  console.log(`[sf-gandola-upload] ${cfg.name} ${mode} ${job.inserted} rows in ${Date.now() - t0}ms`);
}

// ══════════════════════════════════════════════════════════════════════════════════════════════
// ELT upload path — PUT the file, COPY it, transform in ONE statement (db-scripts/268)
// ══════════════════════════════════════════════════════════════════════════════════════════════
/* The in-Node path parses the file, expands a WIDE month file into long rows as JS objects, and
   writes them with inline multi-row INSERTs. Measured on the real FY 2025-28 sale budget — 877,122
   lines x 12 months — that is 10,525,464 objects (~3 GB of heap) and ~1,260 INSERT statements. This
   path does none of it: Node reads only the file's FIRST LINE to learn the header, PUTs the file to
   a stage, and lets Snowflake parse, unpivot and upsert.

   Node memory is flat regardless of file size, and the whole load is 1 PUT + 1 COPY + 1 MERGE.

   Semantics are held identical to unpivotMonthsWide on purpose, because the two paths have to be
   interchangeable:
     · a blank month cell is SKIPPED, so a partial file leaves the other months as they were,
       while a zero is DATA and is written (that distinction is why FF_GANDOLA_UPLOAD_CSV sets
       EMPTY_FIELD_AS_NULL);
     · a month's measures land on ONE row, so the MERGE never sees two rows for a key;
     · month names are normalised to the 3-letter fiscal month, and a NUMERIC month is refused
       rather than guessed ('4' is April to one person and fiscal month 4 = July to another);
     · FY comes from the row when the header carries no year, and from the header when it does.       */

/* ── Streaming .xlsx -> .csv, for files SheetJS cannot open at all ────────────────────────────
   XLSX.read holds each worksheet's XML as ONE JavaScript string. Node's maximum string length is
   512 MB, and real budget files blow straight past it — measured: the sale budget's sheet1.xml is
   894 MB, the display budget's is 1,085 MB. SheetJS does not throw on those; it hands back an empty
   sheet, which is why a 120 MB upload used to report "no data rows".

   So do not parse the workbook at all. Unzip the one sheet part as a STREAM, pull complete <row>
   elements out of a rolling buffer, and write CSV as we go. Peak memory is one chunk plus the
   shared-string table (small — only the distinct labels: 1,135 entries on the sale budget).

   Numbers are rounded to `dp` decimals because every numeric target column is NUMBER(18,4): the
   extra digits Excel carries are discarded by the load anyway, and they roughly double the file. */
/* xlsxToCsvStream + its two helpers moved to utils/xlsxToCsv.js so the monthly
   Transfer In uploader can share them. Same code, one copy. */
const { xlsxToCsvStream, _xlsxUnesc, _colIx } = require('../utils/xlsxToCsv');

const ELT_STAGE   = 'V2RETAIL.BRONZE.GANDOLA_UPLOAD_STAGE';
const ELT_STG_TBL = 'V2RETAIL.BRONZE.GANDOLA_UPLOAD_STG_WIDE';
const ELT_FF      = 'V2RETAIL.BRONZE.FF_GANDOLA_UPLOAD_CSV';
const ELT_SLOTS   = 64;                       // C1..C64 in the staging table
// How long a staging row may live before it is treated as abandoned. Long enough that a legitimately
// slow load is never swept out from under itself, short enough that a crashed job does not leave
// millions of rows sitting in the table until someone notices.
const ELT_STAGE_TTL_HOURS = Number(process.env.SF_GANDOLA_ELT_STAGE_TTL_HOURS || 6);
/* Above this many projected LONG rows the ELT path is used instead of the in-Node parse. Below it
   the in-Node path is kept: it is a round trip faster for a small file, and it carries behaviour
   this path deliberately does not reimplement (the new-column confirmation modal, xlsx/xlsb
   parsing, twoRowWeek headers). Env-overridable so a suspect file can be forced either way. */
const ELT_MIN_ROWS = Number(process.env.SF_GANDOLA_ELT_MIN_ROWS || 250000);
/* For .xlsx the row count cannot be estimated without opening the workbook — which is exactly what
   fails on these files (XLSX.read holds a sheet's XML as one string; the sale budget's is 894 MB and
   the display budget's 1,085 MB, against Node's 512 MB limit). So route on compressed size instead.
   25 MB of zipped sheet XML is already far beyond what the in-Node parser can hold, and well above
   any hand-maintained override file. */
const ELT_MIN_XLSX_BYTES = Number(process.env.SF_GANDOLA_ELT_MIN_XLSX_MB || 25) * 1024 * 1024;

const sqlStr = (v) => "'" + String(v).replace(/\\/g, '\\\\').replace(/'/g, "''") + "'";

/* Read just enough of the file to get its first line. A 300 MB CSV must not be slurped to learn
   its header, and the header is all Node needs from the file in this path. */
function readFirstLine(filePath, maxBytes = 1 << 20) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    const head = stripBomNormalize(buf.subarray(0, n)).toString('utf8');
    const nl = head.indexOf('\n');
    return nl === -1 ? head : head.slice(0, nl);
  } finally { fs.closeSync(fd); }
}

/* Split one CSV header line honouring quotes, using the same delimiter sniffing as the streaming
   parser so a semicolon- or tab-delimited file is read the same way by both paths. */
function splitCsvLine(line, sep) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map(s => s.trim());
}

/* Map the file's header to staging slots, split into dimension columns and (month, measure) cells.
   Returns null when the file is not a WIDE month file this path can transform — the caller then
   falls back to the in-Node parse rather than guessing. */
function planEltPivot(cfg, headers) {
  const mp = cfg.monthPivot;
  if (!mp) return null;
  /* Two header shapes, exactly as unpivotMonthsWide handles them:
       cellCols (several measures) -> the measure is NAMED in the header: 'APR QTY', 'APR BGT_FIX'
       cellCol  (one measure)      -> the header is the BARE month: 'APR' / 'Apr-26', and the single
                                      measure's name comes from the config, not the file.
     Getting this wrong is how MONTH_WISE_ST_FLOOR_MASTER (cellCol: 'FLR') silently fell back to the
     in-Node loader and spent 111 chunks on what is one MERGE. */
  const multi = Array.isArray(mp.cellCols) && mp.cellCols.length > 0;
  const measures = multi ? mp.cellCols : (mp.cellCol ? [mp.cellCol] : []);
  if (!measures.length) return null;
  if (headers.length > ELT_SLOTS) {
    throw new Error(`File has ${headers.length} columns, more than the ${ELT_SLOTS} staging slots. `
      + 'Split the columns or load it as a LONG file.');
  }
  // A file that already names a month column is LONG, not wide — not this path's job.
  if (headers.some(h => MONTH_COL_NAMES.has(norm(h)))) return null;

  const dims = [];      // { col: <target column>, slot: n }
  const cells = [];     // { mon, measure, slot, year }
  headers.forEach((h, i) => {
    const slot = `C${i + 1}`;
    // Single-measure tables: a bare month header, with the measure taken from the config.
    const mm = multi ? monthMeasureHeader(h, measures)
                     : (m => (m ? { ...m, measure: measures[0] } : null))(monthHeader(h));
    if (mm) { cells.push({ ...mm, slot }); return; }
    if (!String(h).trim()) return;                       // unnamed trailing column: ignore
    dims.push({ header: h, slot });
  });
  if (!cells.length) return null;
  return { dims, cells, measures, multi };
}

/* One MERGE that unpivots and upserts. The unpivot is the FLATTEN/OBJECT_CONSTRUCT idiom
   buildDeriveSql already uses for week -> month, so the shape is proven in this codebase: one
   OBJECT per month carrying that month's measures, flattened to one row each, months with nothing
   in them dropped. QUALIFY replaces the JS duplicate-key Map — Snowflake rejects a MERGE whose
   source has two rows for one key, and a file legitimately can (the same store x cat twice), so the
   last occurrence wins exactly as a re-upload would. */
function buildEltMergeSql(cfg, plan, token, mode, colTypes = {}) {
  const target = cfg.name.includes('.') ? cfg.name : `V2RETAIL.BRONZE.${cfg.name}`;
  const key = (cfg.mergeKey || []).slice();
  const fyDim = plan.dims.find(d => norm(d.header) === 'FY');
  const aliasOf = (h) => {
    const n = norm(h);
    const al = cfg.headerAlias || {};
    for (const [k, v] of Object.entries(al)) if (norm(k) === n) return norm(v);
    return n;
  };

  // FY_MONTH: from the header, normalised. Built as a literal per month, so no month parsing
  // happens in SQL at all — Node has already validated each header against the fiscal months.
  const objs = plan.cells.reduce((acc, c) => {
    (acc[c.mon] = acc[c.mon] || []).push(c);
    return acc;
  }, {});
  const monthObjs = FISCAL_MONTHS_ORDER
    .filter(m => objs[m])
    .map(m => {
      const parts = [`'m',${sqlStr(m)}`];
      // The fiscal year a dated header belongs to ('APR-26' -> 2026-27); NULL when bare, and then
      // the row's own FY column is used instead.
      const yr = objs[m].find(c => c.year != null);
      parts.push(`'fy',${yr ? sqlStr(fyOfMonthYear(m, yr.year)) : 'NULL'}`);
      for (const c of objs[m]) parts.push(`${sqlStr(c.measure)},s.${c.slot}`);
      /* PLAIN OBJECT_CONSTRUCT, never _KEEP_NULL: it OMITS null keys, which is what makes
         "a blank month is left alone, a zero is written" work. Measured — with KEEP_NULL a blank
         month yields a VARIANT holding JSON null, and a VARIANT holding JSON null is NOT SQL NULL,
         so `f.value:"QTY" IS NOT NULL` is TRUE and the month would be overwritten with NULLs. */
      return `        OBJECT_CONSTRUCT(${parts.join(',')})`;
    });

  // A month is present when ANY of its measures is non-null. Zero is data and must survive.
  const anyPresent = plan.measures.map(m => `f.value:${qcol(m)} IS NOT NULL`).join(' OR ');
  /* Cast each measure to match its TARGET column, not to a number by assumption. FLR on
     MONTH_WISE_ST_FLOOR_MASTER is TEXT and legitimately holds 'NA' and '-1' markers — running that
     through TRY_TO_NUMBER turns 'NA' into NULL and quietly destroys the distinction the engine reads.
     Numeric columns still get TRY_TO_NUMBER, so a stray '1,234' or 'abc' lands as NULL rather than
     failing the whole load. */
  const measSel = plan.measures.map(m => {
    const t = String(colTypes[norm(m)] || '').toLowerCase();
    const raw = `f.value:${qcol(m)}::VARCHAR`;
    return `${t && isNumType(t) ? `TRY_TO_NUMBER(${raw}, 18, 4)` : raw} AS ${qcol(m)}`;
  });

  // FY: header year wins, else the row's FY column, normalised to the short 'YYYY-YY' the tables
  // store. Both forms are accepted on input because both are in circulation.
  const fyExpr = fyDim
    ? `COALESCE(f.value:fy::VARCHAR, ${`REGEXP_REPLACE(TRIM(s.${fyDim.slot}), '^([0-9]{4})-[0-9]{2}([0-9]{2})$', '\\\\1-\\\\2')`})`
    : 'f.value:fy::VARCHAR';

  const srcCols = [
    ...plan.dims.filter(d => d !== fyDim).map(d => qcol(aliasOf(d.header))),
    ...(fyDim ? [qcol('FY')] : []),
    qcol('FY_MONTH'),
    ...plan.measures.map(qcol),
  ];
  const keyCols = key.length ? key : ['ST_CD', 'MAJ_CAT', 'FY', 'FY_MONTH'];
  const valCols = plan.measures.map(m => norm(m));

  const src = `
  SELECT ${plan.dims.filter(d => d !== fyDim).map(d => `TRIM(s.${d.slot}) AS ${qcol(aliasOf(d.header))}`).join(',\n         ')}${plan.dims.length ? ',' : ''}
         ${fyDim ? `${fyExpr} AS ${qcol('FY')},` : ''}
         f.value:m::VARCHAR AS ${qcol('FY_MONTH')},
         ${measSel.join(',\n         ')}
  FROM ${ELT_STG_TBL} s,
       LATERAL FLATTEN(input => ARRAY_CONSTRUCT(
${monthObjs.join(',\n')})) f
  WHERE s.TOKEN = ${sqlStr(token)}
    AND (${anyPresent})
  QUALIFY ROW_NUMBER() OVER (PARTITION BY ${keyCols.map(qcol).join(', ')}
                             ORDER BY ${keyCols.map(qcol).join(', ')}) = 1`;

  if (mode === 'append') {
    return `INSERT INTO ${target} (${srcCols.join(', ')})\n${src}`;
  }
  return `MERGE INTO ${target} t
USING (${src}
) s
   ON ${keyCols.map(k => `t.${qcol(k)} = s.${qcol(k)}`).join('\n  AND ')}
WHEN MATCHED THEN UPDATE SET
      ${valCols.map(c => `t.${qcol(c)} = s.${qcol(c)}`).join(',\n      ')}
WHEN NOT MATCHED THEN INSERT (${srcCols.join(', ')})
     VALUES (${srcCols.map(c => `s.${c}`).join(', ')})`;
}

/* Plan a LONG file: every column maps straight to a target column, no pivot. This is the shape most
   large uploads actually arrive in (MONTH_WISE_ST_FLOOR_MASTER's own export is long — 791,559 rows
   through 111 chunked INSERTs on the in-Node path, versus one COPY + one MERGE here).
   Returns null when the file cannot be mapped confidently, so the caller falls back rather than
   guessing: an unmapped column, or a missing merge-key column, means the in-Node loader — which has
   the friendly per-column diagnostics — should handle it. */
function planEltLong(cfg, headers, targetCols) {
  if (!Array.isArray(cfg.mergeKey) || !cfg.mergeKey.length) return null;
  const byNorm = new Map(targetCols.map(c => [norm(c.COLUMN_NAME), c]));
  const alias = {};
  for (const [k, v] of Object.entries(cfg.headerAlias || {})) alias[norm(k)] = norm(v);

  const mapped = [];
  const unmapped = [];
  headers.forEach((h, i) => {
    if (!String(h).trim()) return;
    const n = alias[norm(h)] || norm(h);
    const col = byNorm.get(n);
    if (!col || col.AUTO) { unmapped.push(h); return; }    // AUTO = loader/DB fills it, never a file
    mapped.push({ header: h, slot: `C${i + 1}`, col: col.COLUMN_NAME, type: col.DATA_TYPE });
  });
  if (!mapped.length) return null;
  // A file carrying columns we cannot place is exactly when the in-Node path's error message earns
  // its keep ("none of the columns match", or the new-column confirmation modal).
  if (unmapped.length) return null;
  const have = new Set(mapped.map(m => norm(m.col)));
  if (cfg.mergeKey.some(k => !have.has(norm(k)))) return null;
  return { kind: 'long', mapped, measures: mapped.filter(m => !cfg.mergeKey.some(k => norm(k) === norm(m.col))) };
}

/* The 12 fiscal months as a SQL list, for validating a LONG file's month column after staging. */
const FISCAL_MONTHS_SQL = FISCAL_MONTHS_ORDER.map(m => `'${m}'`).join(',');

/* MERGE for a LONG staged file. No FLATTEN: the slots already are the columns. Month normalisation
   mirrors valueNorm 'fyMonth' — 'April'/'apr'/'Apr-26' all collapse to APR via the first three
   letters — and a value that is not a month is REFUSED before this runs (see validateEltLongMonths),
   never coerced, because '4' means April to one person and fiscal month 4 = July to another. */
function buildEltLongSql(cfg, plan, token, mode, monthCol) {
  const target = cfg.name.includes('.') ? cfg.name : `V2RETAIL.BRONZE.${cfg.name}`;
  const expr = (m) => {
    const raw = `TRIM(s.${m.slot})`;
    if (monthCol && norm(m.col) === norm(monthCol)) return `UPPER(LEFT(${raw}, 3))`;
    if (norm(m.col) === 'FY') {
      // Accept '2026-2027' as well as '2026-27'; the tables store the short form.
      return `REGEXP_REPLACE(${raw}, '^([0-9]{4})-[0-9]{2}([0-9]{2})$', '\\\\1-\\\\2')`;
    }
    return isNumType(String(m.type || '')) ? `TRY_TO_NUMBER(${raw}, 18, 4)` : raw;
  };
  const cols = plan.mapped.map(m => qcol(m.col));
  const sel = plan.mapped.map(m => `${expr(m)} AS ${qcol(m.col)}`);
  const keyCols = cfg.mergeKey;
  const src = `
  SELECT ${sel.join(',\n         ')}
  FROM ${ELT_STG_TBL} s
  WHERE s.TOKEN = ${sqlStr(token)}
  QUALIFY ROW_NUMBER() OVER (PARTITION BY ${keyCols.map(qcol).join(', ')}
                             ORDER BY ${keyCols.map(qcol).join(', ')}) = 1`;

  if (mode === 'append') return `INSERT INTO ${target} (${cols.join(', ')})\n${src}`;

  const valCols = plan.measures.map(m => qcol(m.col));
  if (!valCols.length) {
    // Key-only table: nothing to update, so a match is a no-op and only new keys insert.
    return `MERGE INTO ${target} t\nUSING (${src}\n) s\n   ON `
      + keyCols.map(k => `t.${qcol(k)} = s.${qcol(k)}`).join('\n  AND ')
      + `\nWHEN NOT MATCHED THEN INSERT (${cols.join(', ')})\n     VALUES (${cols.map(c => `s.${c}`).join(', ')})`;
  }
  return `MERGE INTO ${target} t
USING (${src}
) s
   ON ${keyCols.map(k => `t.${qcol(k)} = s.${qcol(k)}`).join('\n  AND ')}
WHEN MATCHED THEN UPDATE SET
      ${valCols.map(c => `t.${c} = s.${c}`).join(',\n      ')}
WHEN NOT MATCHED THEN INSERT (${cols.join(', ')})
     VALUES (${cols.map(c => `s.${c}`).join(', ')})`;
}

/* Refuse a LONG file whose month column holds something that is not a fiscal month, naming the
   offenders. Without this the MERGE would happily write 'JAN'-shaped nonsense ('4' -> '4') that
   matches no key and no downstream join, and nobody would notice until a plan came out empty. */
async function validateEltLongMonths(conn, plan, token, monthCol) {
  const m = plan.mapped.find(x => norm(x.col) === norm(monthCol));
  if (!m) return;
  const rows = await sfExec(conn, `
    SELECT UPPER(LEFT(TRIM(${m.slot}), 3)) AS MON, COUNT(*) AS N
    FROM ${ELT_STG_TBL}
    WHERE TOKEN = ${sqlStr(token)}
      AND UPPER(LEFT(TRIM(${m.slot}), 3)) NOT IN (${FISCAL_MONTHS_SQL})
    GROUP BY 1 ORDER BY N DESC LIMIT 5`);
  if (!rows.length) return;
  const shown = rows.map(r => `"${r.MON ?? ''}" x${r.N}`).join(', ');
  throw new Error(`The ${monthCol} column has values that are not fiscal months: ${shown}. `
    + 'Use the 3-letter fiscal month (APR…MAR) or a full month name. A numeric month is refused '
    + "rather than guessed — '4' is April on a calendar and July in a fiscal year.");
}

async function processUploadElt(jobId, cfg, mode, file) {
  const job = jobs.get(jobId);
  const token = jobId.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 60);
  let conn;
  let csvPath = file.path;          // what actually gets PUT — a converted copy for .xlsx
  let converted = null;
  const t0 = Date.now();
  try {
    /* .xlsx cannot be staged: Snowflake loads CSV. Convert it here rather than in the request, so
       the HTTP response stays immediate and the (20s+) conversion shows as a job stage. */
    if (!isCsvFile(file)) {
      job.stage = 'converting';
      converted = file.path + '.csv';
      const conv = await xlsxToCsvStream(file.path, converted, {
        onProgress: (n) => { job.convertedRows = n; },
      });
      csvPath = converted;
      job.elt = { convertedFrom: 'xlsx', convertedRows: conv.rows, convertedBytes: conv.bytes };
      console.log(`[sf-gandola-upload] ${cfg.name}: streamed xlsx -> csv, ${conv.rows} rows x `
        + `${conv.columns} cols, ${(conv.bytes / 1048576).toFixed(1)} MB`);
    }

    // Plan from the file that will actually be staged.
    const line = readFirstLine(csvPath);
    const headers = splitCsvLine(line, sniffDelimiter(Buffer.from(line, 'utf8')));

    job.stage = 'staging';
    conn = await sfConnect();
    try { await sfExec(conn, `ALTER WAREHOUSE ${COMPUTE_WH} RESUME IF SUSPENDED`); } catch (_) {}

    /* Target columns first: the LONG planner maps header -> column against the live table, and the
       per-measure cast depends on each column's real type (a TEXT measure must not be coerced —
       FLR legitimately holds 'NA'). */
    const tgtCols = await getColumns(conn, cfg.name);
    if (!tgtCols.length) throw new Error(`Table ${cfg.name} not found in Snowflake ${SF_SCHEMA}.`);
    const colTypes = {};
    for (const c of tgtCols) colTypes[norm(c.COLUMN_NAME)] = c.DATA_TYPE;

    /* WIDE first (a column per month), then LONG (a row per month). Both stage the same way; only
       the transform differs. Neither shape recognised -> the in-Node loader, which owns everything
       else (twoRowWeek headers, .xlsb, the new-column confirmation flow) and has the per-column
       diagnostics worth reading when a file is simply wrong. */
    const plan = planEltPivot(cfg, headers) || planEltLong(cfg, headers, tgtCols);
    if (!plan) {
      console.log(`[sf-gandola-upload] ${cfg.name}: shape not stageable — falling back to in-Node parse`);
      try { conn.destroy(() => {}); } catch (_) {}
      conn = null;
      return await processUpload(jobId, cfg, mode, { ...file, path: csvPath, originalname: path.basename(csvPath) });
    }
    const monthCol = (cfg.valueNorm && Object.keys(cfg.valueNorm)
      .find(k => String(cfg.valueNorm[k]).toLowerCase() === 'fymonth')) || null;
    job.elt = { ...(job.elt || {}), token, columns: headers.length, shape: plan.kind || 'wide',
                months: plan.cells ? new Set(plan.cells.map(c => c.mon)).size : undefined };
    console.log(`[sf-gandola-upload] ${cfg.name}: staging a ${plan.kind || 'wide'} file, `
      + `${headers.length} column(s)`);

    // PUT is connection-scoped — the file lands in THIS session's view of the stage, so every
    // statement below has to run on the same connection (same constraint db/snowflake.js documents).
    const putPath = csvPath.replace(/\\/g, '/');
    await sfExec(conn, `PUT 'file://${putPath}' @${ELT_STAGE}/${token}/ `
      + 'AUTO_COMPRESS = TRUE OVERWRITE = TRUE PARALLEL = 8');

    /* Leave nothing behind from an earlier attempt with this token, and sweep anything ABANDONED.
       A job that dies between the COPY and its own cleanup (a crash, a restart, a killed process)
       leaves its rows behind — 810,228 of them, once, before this existed. Age-based rather than
       "everything but my token" so it stays correct if the one-upload-at-a-time guard is ever
       relaxed. STAGED_AT is stamped by the COPY below. */
    await sfExec(conn, `DELETE FROM ${ELT_STG_TBL} WHERE TOKEN = ${sqlStr(token)}`);
    try {
      const swept = await sfExec(conn, `DELETE FROM ${ELT_STG_TBL} `
        + `WHERE STAGED_AT IS NULL OR STAGED_AT < DATEADD(hour, -${ELT_STAGE_TTL_HOURS}, CURRENT_TIMESTAMP())`);
      const n = Number(swept[0] && (swept[0]['number of rows deleted'] ?? 0));
      if (n) console.log(`[sf-gandola-upload] swept ${n} abandoned staging row(s)`);
    } catch (e) { console.warn('[sf-gandola-upload] staging sweep:', e.message); }

    job.stage = 'copying';
    const slotList = headers.map((_, i) => `C${i + 1}`);
    const copy = await sfExec(conn, `
      COPY INTO ${ELT_STG_TBL} (TOKEN, STAGED_AT, ${slotList.join(', ')})
      FROM (SELECT ${sqlStr(token)}, CURRENT_TIMESTAMP(), ${slotList.map((_, i) => `t.$${i + 1}`).join(', ')}
              FROM @${ELT_STAGE}/${token}/ t)
      FILE_FORMAT = (FORMAT_NAME = ${ELT_FF})
      ON_ERROR = ABORT_STATEMENT
      PURGE = TRUE`);
    const staged = copy.reduce((n, r) => n + Number(r.rows_loaded ?? r.ROWS_LOADED ?? 0), 0);
    job.elt.stagedRows = staged;
    if (!staged) throw new Error('The file staged 0 rows — it has a header but no data rows.');

    /* Truncate & Load: empty the target FIRST, then the generated statement is a plain INSERT.
       Scoped truncate (monthScopedTruncate) is deliberately NOT emulated here — it clears only the
       months the file carries, and getting that subtly wrong would delete real plan data. A table
       that wants it stays on the in-Node path. */
    if (mode === 'truncate') {
      if (cfg.monthScopedTruncate) {
        throw new Error(`${cfg.label} uses a month-scoped Truncate & Load, which the staged loader `
          + 'does not implement. Use Replace (it upserts, so it achieves the same for the months in '
          + 'the file), or split the file so it is small enough for the in-Node loader.');
      }
      const target = cfg.name.includes('.') ? cfg.name : `V2RETAIL.BRONZE.${cfg.name}`;
      await sfExec(conn, `TRUNCATE TABLE ${target}`);
      job.truncated = true;
    }

    job.stage = 'transforming';
    const eff = mode === 'truncate' ? 'append' : mode;
    if (plan.kind === 'long' && monthCol) await validateEltLongMonths(conn, plan, token, monthCol);
    const sqlText = plan.kind === 'long'
      ? buildEltLongSql(cfg, plan, token, eff, monthCol)
      : buildEltMergeSql(cfg, plan, token, eff, colTypes);
    job.elt.sqlBytes = sqlText.length;
    const res = await sfExec(conn, sqlText);
    const row = res[0] || {};
    const num = (...keys) => {
      for (const k of keys) if (row[k] != null) return Number(row[k]);
      return 0;
    };
    const inserted = num('number of rows inserted', 'NUMBER OF ROWS INSERTED');
    const updated = num('number of rows updated', 'NUMBER OF ROWS UPDATED');
    const affected = inserted + updated || num('number of rows inserted');

    job.inserted = affected;
    job.totalRows = job.totalRecords = affected;
    job.totalChunks = job.doneChunks = 1;
    job.status = 'completed'; job.stage = 'done';
    job.result = {
      inserted: affected, rowsInserted: inserted, rowsUpdated: updated,
      table: cfg.name, mode, path: 'elt', stagedRows: staged,
      monthColumns: [...new Set(plan.cells.map(c => c.mon))],
      note: `${staged.toLocaleString('en-US')} file lines -> ${affected.toLocaleString('en-US')} `
          + 'month rows, transformed in Snowflake',
    };
    console.log(`[sf-gandola-upload] ELT ${cfg.name} ${mode}: ${staged} lines staged -> `
      + `${inserted} inserted / ${updated} updated in ${Date.now() - t0}ms`);
  } catch (e) {
    job.status = 'failed';
    job.error = e.message || String(e);
    console.error('[sf-gandola-upload] ELT FAILED:', job.error);
  } finally {
    // The staging rows are worthless now and would otherwise accumulate 10M at a time.
    if (conn) {
      try { await sfExec(conn, `DELETE FROM ${ELT_STG_TBL} WHERE TOKEN = ${sqlStr(token)}`); } catch (_) {}
      try { conn.destroy(() => {}); } catch (_) {}
    }
    try { fs.unlinkSync(file.path); } catch (_) {}
    // The converted CSV can be as large as the original — never leave it behind in %TEMP%.
    if (converted) { try { fs.unlinkSync(converted); } catch (_) {} }
    setTimeout(() => jobs.delete(jobId), 60 * 60 * 1000);
  }
}

async function processUpload(jobId, cfg, mode, file) {
  const job = jobs.get(jobId);
  let conn;
  try {
    conn = await sfConnect();
    try { await sfExec(conn, `ALTER WAREHOUSE ${COMPUTE_WH} RESUME IF SUSPENDED`); } catch (_) {}
    const cols = await getColumns(conn, cfg.name);
    if (!cols.length) throw new Error(`Table ${cfg.name} not found in Snowflake ${SF_SCHEMA}. Run a Snowflake D-Weekly action once to auto-create it.`);

    job.stage = 'parsing';
    let raw, fileHeaders;
    if (cfg.twoRowWeek) {
      const fbuf = fileBuffer(file);
      const matrix = isCsvFile(file) ? await parseCsvMatrix(fbuf) : parseWorkbookMatrix(fbuf);
      const parsed = parseTwoRowWeek(matrix);
      if (parsed) { raw = parsed.raw; fileHeaders = parsed.fileHeaders; }
      else {
        if (!matrix.length) throw new Error('File contains no data rows');
        const hdr = (matrix[0] || []).map(h => String(h ?? '').trim());
        raw = matrix.slice(1).map(row => { const o = {}; hdr.forEach((h, i) => { if (h) o[h] = row[i]; }); return o; });
        fileHeaders = hdr.filter(Boolean);
      }
    } else {
      const fbuf = fileBuffer(file);
      raw = isCsvFile(file) ? await parseCsvBuffer(fbuf) : parseWorkbookBuffer(fbuf, cfg.allSheets);
      fileHeaders = raw.length ? Object.keys(raw[0]) : [];
    }
    if (!raw.length) throw new Error('File contains no data rows');

    if (cfg.weekPivot && fileHeaders.some(isWeekHeader) && !fileHeaders.some(h => norm(h) === 'FY_WEEK')) {
      raw = unpivotWeeksWide(raw, fileHeaders, cfg.weekPivot);
      if (!raw.length) throw new Error('No week-cell values found — every week column (1..53) was blank.');
      fileHeaders = Object.keys(raw[0]);
    }

    // WIDE month file (a column per month) → the long stored layout. A file that already names a
    // month column is long and is left alone, so both shapes go through the same load path.
    if (cfg.monthPivot && !fileHeaders.some(h => MONTH_COL_NAMES.has(norm(h)))) {
      // Multi-measure tables (the budgets) name the measure IN the header — 'APR QTY' — so the
      // detector has to look for that shape too, or a wide budget file would be read as long.
      const pivotMeasures = cfg.monthPivot.cellCols;
      const monthCols = fileHeaders.filter(h => (pivotMeasures ? monthMeasureHeader(h, pivotMeasures)
                                                               : monthHeader(h)));
      if (monthCols.length) {
        // A wide file must NOT also carry the measure as its own column: unpivotMonthsWide keeps
        // the dimension column and DISCARDS every month cell in that case, so the load would
        // silently write one repeated value across all months instead of the month figures. That
        // is unrecoverable after the fact, so refuse it. (The stock sample lists the measure
        // because a LONG file needs it — deleting that column is what makes the file wide.)
        // For multi-measure tables a BARE 'QTY'/'VALUE' column is the same ambiguity: the month
        // cells are already 'APR QTY', so a second unqualified QTY column cannot be placed.
        const clash = (pivotMeasures || [cfg.monthPivot.cellCol]).filter(
          cc => cc && fileHeaders.some(h => norm(h) === norm(cc)));
        if (clash.length) {
          const names = clash.map(c => `"${c}"`).join(' and ');
          throw new Error(`File has month columns (${monthCols.join(', ')}) AND ${names} column(s), `
            + `so it is ambiguous. For a WIDE file remove ${names} — each month cell IS that month's `
            + `figure. For a LONG file remove the month columns and add a MONTH column.`);
        }
        const before = raw.length;
        /* A wide file multiplies: one line becomes up to 12 long rows, and the whole expansion is
           held in memory before it is staged. 877k x 12 = 10.5M rows is a real file (the FY 2025-28
           sale budget), so say the projection out loud, and refuse a file big enough to exhaust the
           heap rather than dying halfway through the load — an OOM here takes the whole service
           down with it, not just the upload. Split by FY is the natural remedy: Replace merges on
           (…, FY, FY_MONTH), so one file per year loads to exactly the same place. */
        const perLine = Math.max(1, Math.round(monthCols.length
                                  / Math.max(1, (cfg.monthPivot.cellCols || [1]).length)));
        const projected = before * perLine;
        console.log(`[sf-gandola-upload] ${cfg.name}: wide month file — ${before} lines x ~${perLine} `
                  + `month(s) -> ~${projected} long rows projected`);
        if (projected > MAX_PIVOT_ROWS) {
          throw new Error(`This file would expand to about ${projected.toLocaleString('en-US')} rows `
            + `(${before.toLocaleString('en-US')} lines x ${perLine} months), over the `
            + `${MAX_PIVOT_ROWS.toLocaleString('en-US')} the loader can hold at once. Split it and `
            + 'upload the parts — one file per FY is the easy cut, since Replace merges on '
            + '(ST_CD, MAJ_CAT, FY, FY_MONTH) and each part lands in exactly the same place. Use '
            + 'Replace for the first part and Replace again for the rest: months and years not in a '
            + 'part are left untouched.');
        }
        raw = unpivotMonthsWide(raw, fileHeaders, cfg.monthPivot);
        if (!raw.length) {
          throw new Error(`Month columns ${monthCols.join(', ')} were all blank in every row — `
            + 'nothing to load.');
        }
        fileHeaders = Object.keys(raw[0]);
        job.monthPivot = { monthColumns: monthCols.map(String), rowsIn: before, rowsOut: raw.length };
        console.log(`[sf-gandola-upload] ${cfg.name}: wide month file — ${monthCols.length} month `
                  + `column(s) x ${before} rows -> ${raw.length} long rows`);
      }
    }

    // Dynamic new-column detection (ST_MASTER only). If the file has headers not present in the
    // live table, pause in a 'needs_columns' state and let the user confirm/type each new column
    // (POST /upload/confirm-columns) before anything is loaded. The parsed rows are cached so the
    // file is never re-uploaded.
    if (cfg.dynamicCols) {
      const known = new Set(cols.map(c => norm(c.COLUMN_NAME)));
      const seen = new Set();
      const newCols = [];
      for (const h of fileHeaders) {
        const dbName = norm(h);
        if (!dbName || known.has(dbName) || seen.has(dbName)) continue;
        if (!/^[A-Z0-9_]+$/.test(dbName)) continue;   // header that can't become a safe column name
        seen.add(dbName);
        const vals = raw.map(r => r[h]);
        newCols.push({
          header: String(h), dbName, suggestedType: inferColType(vals),
          samples: vals.filter(v => v != null && String(v).trim() !== '').slice(0, 3).map(String),
        });
      }
      if (newCols.length) {
        job.status = 'needs_columns';
        job.stage = 'awaiting_columns';
        job.newColumns = newCols;
        job.pending = { raw, fileHeaders, mode };
        return;   // wait for POST /upload/confirm-columns/:jobId
      }
    }

    await runLoad(conn, cfg, mode, raw, fileHeaders, job);
  } catch (e) {
    job.status = 'failed';
    job.error = e.message || String(e);
    console.error('[sf-gandola-upload] FAILED:', job.error);
  } finally {
    if (conn) { try { conn.destroy(() => {}); } catch (_) {} }
    setTimeout(() => jobs.delete(jobId), 60 * 60 * 1000);
  }
}

// ── Derive a MONTH-grain budget table from its WEEK-grain source ─────────────────────────────
// The month figure is the MAX across that month's weeks (its PEAK week). BGT FIX / BGT DISP-Q are
// fixtures STANDING in the store, so summing a 4-5 week month would report several times the
// store's real capacity, and averaging would hide the peak it actually has to hold.
//
// Week → month comes from STG_ST_CALENDAR exactly as the Month Wise Plan derives it
// (sf_month.py): a week belongs to the month its START date falls in, keyed (FY, FY_FY_WK). A week
// with no calendar row lands in FY_MONTH='NA' — the same 'NA' convention that report uses — rather
// than being dropped, so no loaded week is silently lost (FY 2026-27's calendar stops at week 52,
// but the week tables carry a WK_53).
//
// Wide → long WITHOUT 53 table scans: build one ARRAY_CONSTRUCT of 53 per-week OBJECTs per source
// row, then LATERAL FLATTEN it (F.INDEX + 1 = the week number) — a single pass over the table.
// Months where every week is NULL are skipped: a row of NULLs is not data.
//
// Config (cfg.deriveFrom):
//   table  — the wide week-grain source
//   keys   — key columns carried through and grouped on (all TEXT; they are TRIM-ed)
//   pairs  — [[weekSuffix, monthColumn], …]. Suffix '' means the week column is plain WK_<n>
//            (the model masters); the budgets use WK_<n>_QTY etc.
//   fyFrom — 'source'   the source has its own FY column: join the calendar on FY + week, and a
//                       week with no calendar row falls into FY_MONTH='NA'.
//            'calendar' the source has NO FY (the store-less DIMAPUR curve): FY comes from the
//                       calendar instead, so each MAJ_CAT fans out to every FY the calendar
//                       covers. Inner join — there is no FY to attach an 'NA' month to.
function buildDeriveSql(cfg) {
  const { table: src, pairs, keys, fyFrom = 'source' } = cfg.deriveFrom;
  const fromSrc = fyFrom === 'source';
  const objs = [];
  for (let w = 1; w <= 53; w++) {
    objs.push('OBJECT_CONSTRUCT_KEEP_NULL('
      + pairs.map(([suf], i) => `'m${i}', B.WK_${w}${suf ? '_' + suf : ''}`).join(', ') + ')');
  }
  // Aggregate across the month's weeks. MAX (the peak week) is right for a STATE — fixture capacity
  // and the model curves — because a 5-week month must not report 5x the store's real capacity.
  // But the SALE budget is a FLOW: a month's budget is the SUM of its weeks, so MAX would report a
  // single week's budget as the month's (e.g. weeks 200+220+230+239 -> 239 instead of 889). This
  // mirrors sf_month.py, which SUMs sale qty/value and AVGs the fixture columns. Per-table via
  // deriveFrom.agg; defaults to MAX so the existing state-shaped tables are unchanged.
  const agg = String(cfg.deriveFrom.agg || 'MAX').toUpperCase() === 'SUM' ? 'SUM' : 'MAX';
  const maxes = pairs.map((_, i) => `${agg}(L.V:m${i}::NUMBER(18,6))`);
  const dimKeys = keys.filter(k => k !== 'FY');                     // keys other than FY
  const srcKeys = fromSrc ? [...dimKeys, 'FY'] : dimKeys;           // what LONGW carries
  const target = [...dimKeys, 'FY', 'FY_MONTH', ...pairs.map(p => p[1])].map(qcol).join(', ');
  const groupN = dimKeys.length + 2;                               // dims + FY + FY_MONTH
  return `INSERT INTO ${cfg.name} (${target})
WITH CAL AS (
  SELECT TRIM(FY) AS FY, FY_FY_WK AS WK,
         UPPER(LEFT(MONTHNAME(MIN(FY_WK_ST_DT)), 3)) AS MONTH_NM
  FROM ${PFX}STG_ST_CALENDAR
  WHERE FY_FY_WK IS NOT NULL
  GROUP BY TRIM(FY), FY_FY_WK
),
LONGW AS (
  SELECT ${srcKeys.map(k => `TRIM(B.${qcol(k)}) AS ${qcol(k)}`).join(', ')},
         F.INDEX + 1 AS WK, F.VALUE AS V
  FROM ${src} B,
       LATERAL FLATTEN(input => ARRAY_CONSTRUCT(${objs.join(', ')})) F
)
SELECT ${dimKeys.map(k => `L.${qcol(k)}`).join(', ')},
       ${fromSrc ? 'L."FY"' : 'C.FY'}, ${fromSrc ? `NVL(C.MONTH_NM, 'NA')` : 'C.MONTH_NM'},
       ${maxes.join(',\n       ')}
FROM LONGW L
${fromSrc ? 'LEFT JOIN CAL C ON C.FY = L."FY" AND C.WK = L.WK' : 'JOIN CAL C ON C.WK = L.WK'}
GROUP BY ${Array.from({ length: groupN }, (_, i) => i + 1).join(', ')}
HAVING ${maxes.map(m => `${m} IS NOT NULL`).join(' OR ')}`;
}

// The fiscal calendar CTE every month rollup shares: (FY, week) → 3-letter fiscal month, where a
// week belongs to the month its START date falls in. Same mapping sf_month.py and buildDeriveSql use.
const _CAL_CTE = `CAL AS (
  SELECT TRIM(FY) AS FY, FY_FY_WK AS WK,
         UPPER(LEFT(MONTHNAME(MIN(FY_WK_ST_DT)), 3)) AS MONTH_NM
  FROM ${PFX}STG_ST_CALENDAR
  WHERE FY_FY_WK IS NOT NULL
  GROUP BY TRIM(FY), FY_FY_WK
)`;

// ── MONTH_WISE_ST_FLOOR_MASTER — MODE of the month's weeks ──────────────────────────
// The weekly master is LONG (one row per store-section per week), not wide, so this can't go
// through buildDeriveSql. A month spans 4-5 weeks and the engine needs exactly ONE floor, so take
// the floor the section occupied for the MOST weeks of that month; ties break to the latest week,
// then to the higher floor code for determinism.
//
// Non-floor markers are excluded from the vote ('NA' means "not on any floor that week", '-1' is
// a sentinel): a section that traded on floor 1 for two weeks of a month should plan on floor 1,
// not inherit 'NA' from the three weeks it was absent. A section with NO real floor all month
// produces no row at all, so the engine's LEFT JOIN yields FLR='NA' and it computes to zeros —
// exactly what the weekly engine does for such a week.
//
// '0' is NOT a marker — it is the GROUND FLOOR, a real floor with real fixtures in
// SPACE_PLAN_STORE_FLOOR (FL='0'), which the weekly engine plans on like any other. Excluding it
// dropped every ground-floor section from the month master, so the monthly plan/report was missing
// its ground floor entirely.
//
// '-1' is a real floor too, for the same reason: SPACE_PLAN_STORE_FLOOR carries FL='-1' with 1,062
// installed fixtures across 6 store-floors (a basement). The rule is therefore evidence-based rather
// than a guess at which strings look like sentinels — every value that appears in the FIXTURE master
// is a floor the weekly engine can plan on, so it must be allowed to win the month's vote. Measured
// fixture master: FL '0' 114,802 installed / '1' 83,199 / '2' 36,319 / '3' 3,924 / '-1' 1,062 /
// '4' 485 / '0&1' 180. Only 'NA' (and blank) never appears there.
const _NON_FLOOR = ["''", "'NA'"];
function buildFloorModeSql(cfg) {
  const src = cfg.deriveFrom.table;
  const keys = ['ST_CD', 'SEG', 'DIV', 'SUB_DIV'];
  const k = keys.map(qcol).join(', ');
  return `INSERT INTO ${cfg.name} (${[...keys, 'FY', 'FY_MONTH', 'FLR'].map(qcol).join(', ')})
WITH ${_CAL_CTE},
TAGGED AS (
  SELECT ${keys.map(c => `TRIM(W.${qcol(c)}) AS ${qcol(c)}`).join(', ')},
         TRIM(W.FY) AS FY, NVL(C.MONTH_NM, 'NA') AS FY_MONTH,
         TRIM(W.FLR) AS FLR, W.FY_WEEK AS FY_WEEK
  FROM ${src} W
  LEFT JOIN CAL C ON C.FY = TRIM(W.FY) AND C.WK = W.FY_WEEK
  WHERE W.FLR IS NOT NULL AND TRIM(W.FLR) NOT IN (${_NON_FLOOR.join(', ')})
),
VOTES AS (
  SELECT ${k}, FY, FY_MONTH, FLR, COUNT(*) AS WK_CNT, MAX(FY_WEEK) AS LAST_WK
  FROM TAGGED
  GROUP BY ${k}, FY, FY_MONTH, FLR
)
SELECT ${k}, FY, FY_MONTH, FLR
FROM VOTES
QUALIFY ROW_NUMBER() OVER (PARTITION BY ${k}, FY, FY_MONTH
                           ORDER BY WK_CNT DESC, LAST_WK DESC, FLR DESC) = 1`;
}

// ── MONTH_WISE_WEIGHTAGE_REF — MAX of the month's weeks ─────────────────────────────
// Deliberately KEEPS the weekly weight column names ("L-4WK AVG", "SSN-TL-WK AVG",
// "LYSP-SSN-WK-AVG", "LYSP WK") even though at month grain they weight the monthly KPI families
// (L30D, SSN_AVG_LAST_MONTH, LYSP_SSN, and a family with no monthly source). Renaming them would
// mean editing the GREATEST / REF_REMARKS blocks inside auto_gandola_fast.py in three places —
// the file shared with the live MSSQL weekly engine — for a purely cosmetic gain. Same weight
// multiplies the same family either way; see the header of auto_gandola_month_sf.py for the map.
// 'L-6MTH AVG' weights the MONTH-ONLY L6M (LAST 6 MONTH AVERAGE) family. It is listed here — and
// carried on the WEEK table — precisely BECAUSE this builder does TRUNCATE + INSERT: a weight that
// lived only on the month table would be wiped by every "Build from weeks (MAX)". MAX over a
// month's weeks of a constant is that constant, so setting it once per FY on the weekly sheet
// gives every month the same weight. Absent from the sheet -> NULL -> 0 -> the reference never wins.
const WEIGHT_COLS = ['LW', 'L-4WK AVG', 'SSN-TL-WK AVG', 'LYSP-SSN-WK-AVG', 'NAT MODEL', 'LYSP WK',
                     'L-6MTH AVG'];
function buildWeightageMaxSql(cfg) {
  const src = cfg.deriveFrom.table;
  return `INSERT INTO ${cfg.name} (${['FISCAL YEAR', 'FY_MONTH', ...WEIGHT_COLS].map(qcol).join(', ')})
WITH ${_CAL_CTE}
SELECT TRIM(W.${qcol('FISCAL YEAR')}), NVL(C.MONTH_NM, 'NA'),
       ${WEIGHT_COLS.map(c => `MAX(W.${qcol(c)})`).join(',\n       ')}
FROM ${src} W
LEFT JOIN CAL C ON C.FY = TRIM(W.${qcol('FISCAL YEAR')}) AND C.WK = W.${qcol('WEEK')}
GROUP BY TRIM(W.${qcol('FISCAL YEAR')}), NVL(C.MONTH_NM, 'NA')`;
}

// sqlBuilder on deriveFrom picks the shape; 'wide' (the 4 month budget/model tables) is the default.
const _DERIVE_BUILDERS = {
  wide: buildDeriveSql,
  floorMode: buildFloorModeSql,
  weightageMax: buildWeightageMaxSql,
};

async function processDerive(jobId, cfg) {
  const job = jobs.get(jobId);
  const src = cfg.deriveFrom.table;
  let conn;
  try {
    const t0 = Date.now();
    conn = await sfConnect();
    try { await sfExec(conn, `ALTER WAREHOUSE ${COMPUTE_WH} RESUME IF SUSPENDED`); } catch (_) {}
    for (const t of [src, cfg.name, PFX + 'STG_ST_CALENDAR']) {
      if (!(await getColumns(conn, t)).length) throw new Error(`Table ${t} not found in Snowflake ${SF_SCHEMA}. Run a Snowflake D-Weekly action once to auto-create it.`);
    }
    const srcRows = Number((await sfExec(conn, `SELECT COUNT(*) AS C FROM ${src}`))[0].C || 0);
    if (!srcRows) throw new Error(`${src} is empty — upload the ${cfg.deriveFrom.label} first; there are no weeks to roll up.`);
    job.sourceRows = srcRows;

    job.stage = 'deriving';
    /* ── Wipe only the fiscal years this rebuild can actually PRODUCE ────────────────────────────
       This used to be an unconditional `TRUNCATE TABLE`, on the reasoning that a derived table is
       owned entirely by its source. That is only true when the source covers every year the target
       holds — and it does not. Measured 2026-08-18: MONTH_WISE_ST_FLOOR_MASTER held FY 2025-26,
       2026-27 and 2027-28, while WEEK_WISE_ST_FLOOR_MASTER held only 2026-27 and 2027-28. Pressing
       the button would have deleted 263,853 rows of FY 2025-26 and given nothing back, silently.
       That also made the monthly tables feel second-class: you can upload a month-wise file for any
       FY, but the next Build erased it. Deleting only the FYs the source can rebuild makes the two
       inputs coexist — the weekly roll-up owns the years it covers, an uploaded file owns the rest,
       and neither destroys the other.
       A source with no readable FY (fyFrom:'calendar' — the store-less Dimapur curve) keeps the old
       full rebuild, because there is no FY to scope by; it is one row per MAJ_CAT x SSN and the
       calendar decides the years, so a partial state is not meaningful there anyway. */
    const srcFyCol = qcol(cfg.deriveFrom.srcFyCol || cfg.deriveFrom.fyCol || 'FY');
    const tgtFyCol = qcol(cfg.deriveFrom.fyCol || 'FY');
    let scopedFys = null;
    if ((cfg.deriveFrom.fyFrom || 'source') === 'source') {
      try {
        const rows = await sfExec(conn,
          `SELECT DISTINCT TRIM(${srcFyCol}) AS FY FROM ${src} WHERE ${srcFyCol} IS NOT NULL AND TRIM(${srcFyCol}) <> ''`);
        scopedFys = rows.map(r => r.FY).filter(Boolean);
      } catch (e) {
        console.warn(`[sf-gandola-upload] DERIVE ${cfg.name}: could not read source FYs (${e.message}) — full rebuild`);
      }
    }
    if (scopedFys && scopedFys.length) {
      const inList = scopedFys.map(f => `'${String(f).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`).join(', ');
      const del = await sfExec(conn, `DELETE FROM ${cfg.name} WHERE TRIM(${tgtFyCol}) IN (${inList})`);
      job.derivedFys = scopedFys;
      job.deletedRows = Number(del[0] && (del[0]['number of rows deleted'] ?? 0));
      console.log(`[sf-gandola-upload] DERIVE ${cfg.name}: rebuilding FY ${scopedFys.join(', ')} `
        + `(cleared ${job.deletedRows} row(s)); other FYs left as they are`);
    } else {
      await sfExec(conn, `TRUNCATE TABLE ${cfg.name}`);
      job.derivedFys = null;
      console.log(`[sf-gandola-upload] DERIVE ${cfg.name}: full rebuild (source FY not scopable)`);
    }
    await sfExec(conn, _DERIVE_BUILDERS[cfg.deriveFrom.sqlBuilder || 'wide'](cfg));

    // The weightage ref names its FY column "FISCAL YEAR", not FY.
    const fyCol = qcol(cfg.deriveFrom.fyCol || 'FY');
    const summary = await sfExec(conn, `SELECT TRIM(${fyCol}) AS FY, FY_MONTH, COUNT(*) AS C FROM ${cfg.name} GROUP BY 1, 2 ORDER BY 1, 2`);
    const months = summary.map(r => ({ fy: r.FY, month: r.FY_MONTH, rows: Number(r.C) }));
    job.inserted = months.reduce((n, m) => n + m.rows, 0);
    job.totalRows = job.totalRecords = job.inserted;
    job.status = 'completed'; job.stage = 'done';
    job.result = {
      inserted: job.inserted, table: cfg.name, mode: 'derive', source: src, sourceRows: srcRows,
      months, unmapped: months.filter(m => m.month === 'NA').reduce((n, m) => n + m.rows, 0),
      // Which FYs this rebuild owned, so the UI can say what it did NOT touch. null = full rebuild.
      rebuiltFys: job.derivedFys || null,
      keptFys: job.derivedFys
        ? [...new Set(months.map(m => m.fy))].filter(f => !job.derivedFys.includes(f))
        : [],
    };
    console.log(`[sf-gandola-upload] DERIVE ${cfg.name} <- ${src}: ${job.inserted} month rows from ${srcRows} week rows in ${Date.now() - t0}ms`);
  } catch (e) {
    job.status = 'failed';
    job.error = e.message || String(e);
    console.error('[sf-gandola-upload] DERIVE FAILED:', job.error);
  } finally {
    if (conn) { try { conn.destroy(() => {}); } catch (_) {} }
    setTimeout(() => jobs.delete(jobId), 60 * 60 * 1000);
  }
}

// ── Populate a table by CALLing a Snowflake stored procedure ─────────────────────────────────
// Used for the month-wise KPI data: SP_MONTH_WISE_ST_MJ_FIX_KPI_LOAD(P_FY_YEAR, P_MONTH_NO, ...)
// runs the month-wise KPI proc and MERGEs its output into MONTH_WISE_ST_MJ_FIX_KPI_DATA, keyed by
// (MONTH_NO, MONTH_DATE, B_FY_YEAR, ST_CD, MAJ_CAT, KPI) — an idempotent upsert, so re-running a
// month refreshes it in place and never duplicates. A NULL month loads every month of the FY.
//
// The proc scans the SAP fact tables (ET_STOCK_DATA / SAP_VBRP), so this is slow — hence the async
// job. Args are inlined as validated literals because Snowflake rejects bind variables as proc args
// (FY is regex-checked, month cast to int), the same constraint sf_kpi.py documents.
// `months` is an ARRAY of month names (or [null] for "every month of the FY", the proc's own
// meaning for a NULL P_MONTH). A range load is a Node-side loop rather than one proc call, for the
// same reason the dump scheduler splits weeks: one call per month keeps each unit of work bounded,
// lets the job report progress that means something, and leaves a partial range half-loaded but
// CORRECT rather than rolled back to nothing.
// An entry may also be an OBJECT `{ fy, month }`, which overrides the job-level `fy` for that one
// month. Only the month-rollover catch-up in kpiLoad.start needs this, and only in April: the
// fiscal year runs Apr -> Mar, so on 1-Apr the month that just closed is MARCH of the PREVIOUS FY.
// Without the override that catch-up would ask for March of the CONFIGURED FY — a month eleven
// months in the future, which the proc correctly refuses as "not started yet", silently leaving
// March the one month a year that never gets its final day.
// `asOf` (YYYY-MM-DD or null) is passed straight through as P_AS_OF. NULL = IST yesterday.
async function processProcLoad(jobId, cfg, fy, months, asOf, store) {
  const job = jobs.get(jobId);
  let conn;
  try {
    const t0 = Date.now();
    conn = await sfConnect();
    try { await sfExec(conn, `ALTER WAREHOUSE ${COMPUTE_WH} RESUME IF SUSPENDED`); } catch (_) {}
    if (!(await getColumns(conn, cfg.name)).length) {
      throw new Error(`Table ${cfg.name} not found in Snowflake ${SF_SCHEMA}.`);
    }
    const before = Number((await sfExec(conn, `SELECT COUNT(*) AS C FROM ${cfg.name}`))[0].C || 0);
    job.stage = 'loading';
    const monthList = Array.isArray(months) ? months : [months];
    job.totalChunks = monthList.length;   // so the UI's progress counter means "months done"
    const asOfLit = asOf ? `'${asOf}'::DATE` : 'NULL';
    const msgs = [];
    const extraMsgs = [];       // second proc's message per month, when the table has one
    // P_MONTH is a VARCHAR taking a month NAME ('JUL'); NULL means every month of the FY. The proc
    // also tolerates a number, but the name is what its signature is for and it is self-documenting
    // in the query history. Each entry is already validated to a 3-letter name by the route.
    for (const entry of monthList) {
      // An entry is either a bare month name / null, or { fy, month } when that ONE month has to be
      // loaded against a different fiscal year (see the note above processProcLoad).
      const isObj    = entry !== null && typeof entry === 'object';
      const month    = isObj ? entry.month : entry;
      const monthFy  = (isObj && entry.fy) ? entry.fy : fy;
      const monthLbl = `${month || 'all'}${monthFy === fy ? '' : ` ${monthFy}`}`;
      const monthLit = month == null ? 'NULL' : `'${month}'`;
      job.stage = monthList.length > 1
        ? `loading ${monthLbl} (${job.doneChunks + 1}/${monthList.length})`
        : 'loading';
      // The as-of argument is only appended for tables whose proc actually has it, so the older
      // 4-argument KPI loaders keep being called with exactly the arguments they had.
      /* P_STORE is the 3rd argument. Passing it narrows the proc's OWN DELETE-then-MERGE to
         that store, so a single-store load removes exactly that store's rows for the month and
         re-inserts them, leaving every other store untouched. NULL means all stores. */
      const storeLit = store ? `'${store}'` : 'NULL';
      const args = cfg.procAsOf ? `'${monthFy}', ${monthLit}, ${storeLit}, NULL, ${asOfLit}`
                                : `'${monthFy}', ${monthLit}, ${storeLit}, NULL`;
      const out = await sfExec(conn, `CALL ${cfg.procLoad.proc}(${args})`);
      msgs.push(`${monthLbl}: ${out.length ? String(Object.values(out[0])[0] ?? '') : ''}`);
      // Step counter, read by module.exports.kpiLoad.status as the scheduler's progress signal: a
      // proc-run has no per-row progress, so "procedures finished" is the only honest one there is.
      job.stepsDone = (job.stepsDone || 0) + 1;

      /* Some tables are loaded by a PAIR of procedures. MONTH_WISE_ST_MJ_FIX_KPI_DATA is: the
         original proc emits its 8 KPI tags, and SP_MONTH_WISE_ST_MJ_FIX_KPI_EXT_LOAD (db-script
         265) emits the 4 added later — MTD and TD split by storage location. They were kept as
         separate procedures on purpose (the 8 are computed by SQL that must not be touched), so
         "load the KPI table" has to mean BOTH or the new families go stale behind the old ones.

         RUN INSIDE THIS LOOP, for the month the loop is on. It used to sit after the loop and
         reuse `monthLit`, which is declared here and does not exist out there — every run since
         2026-08-27 died on "monthLit is not defined" AFTER the 8 families had loaded, so the job
         went red while the data looked fine and these 4 families quietly froze. Per-month also
         keeps the promise the loop is built on: a partial range is half-loaded but CORRECT, not
         8 families for every month and 4 for one of them. */
      if (cfg.procLoadExtra) {
        job.stage = monthList.length > 1
          ? `loading ${monthLbl} — extra families (${job.doneChunks + 1}/${monthList.length})`
          : 'loading (extra families)';
        const out2 = await sfExec(conn,
          `CALL ${cfg.procLoadExtra.proc}('${monthFy}', ${monthLit}, ${storeLit}, NULL)`);
        extraMsgs.push(`${monthLbl}: ${out2.length ? String(Object.values(out2[0])[0] ?? '') : ''}`);
        job.stepsDone = (job.stepsDone || 0) + 1;
      }
      job.doneChunks = (job.doneChunks || 0) + 1;
    }
    let procMsg = msgs.join(' | ');
    if (extraMsgs.length) procMsg = `${procMsg} | ${cfg.procLoadExtra.label}: ${extraMsgs.join(' | ')}`;
    // Flatten any { fy, month } entry back to its month name for the job result and the log line —
    // both are read by humans and by the scheduler's run history, neither wants "[object Object]".
    const monthNames = monthList.map(m => (m !== null && typeof m === 'object') ? m.month : m);
    const month = monthNames.length === 1 ? monthNames[0] : null;
    const after = Number((await sfExec(conn, `SELECT COUNT(*) AS C FROM ${cfg.name}`))[0].C || 0);

    job.inserted = after - before;
    job.totalRows = job.totalRecords = after;
    job.status = 'completed'; job.stage = 'done';
    job.result = {
      inserted: job.inserted, table: cfg.name, mode: 'procload', proc: cfg.procLoad.label,
      fy, month: month == null ? 'all' : month, months: monthNames, asOf: asOf || null,
      store: store || null,
      rowsBefore: before, rowsAfter: after, procMsg,
    };
    console.log(`[sf-gandola-upload] PROCLOAD ${cfg.name} fy=${fy} months=${monthNames.join(',') || 'all'} store=${store || 'all'} asOf=${asOf || 'default'}: ${procMsg} | ${before}->${after} rows in ${Date.now() - t0}ms`);
  } catch (e) {
    job.status = 'failed';
    job.error = e.message || String(e);
    console.error('[sf-gandola-upload] PROCLOAD FAILED:', job.error);
  } finally {
    if (conn) { try { conn.destroy(() => {}); } catch (_) {} }
    setTimeout(() => jobs.delete(jobId), 60 * 60 * 1000);
  }
}

/* ── GET /calendar-fys — the fiscal years the loader procs can actually be run for ────────
   Feeds the FY dropdown on the "Load from proc" panel, which used to be a free-text box: you
   could type any 'YYYY-YYYY' and only find out it was wrong when the proc returned no rows.

   Read from the store-less DATE DIMENSION, not the store x day calendar, for one decisive
   reason: SP_MONTH_WISE_ST_MJ_FIX_KPI (and the EXT twin) build their month spine with
   `WHERE FY_YEAR = :P_FY_YEAR` against DIM_CALENDAR, so this list is literally the set of
   values that procedure can match. FY_YEAR there is already the LONG '2026-2027' form the
   panel posts and the route below validates.

   The store calendar (SLV_LYSP_MASTER_PLANNING, via its STG_ST_CALENDAR view) holds the SAME
   three fiscal years — 2024-25 / 2025-26 / 2026-27 — but in SHORT form, which would not match
   the procedure's predicate. Same years either way; only the format differs, and the proc
   needs long. 1,095 rows scanned, on the read warehouse.                                  */
router.get('/calendar-fys', asyncHandler(async (req, res) => {
  if (!snowflake) return res.json([]);
  let conn;
  try {
    conn = await sfConnect(READ_WH);
    const rows = await sfExec(conn,
      `SELECT DISTINCT TRIM(FY_YEAR) AS FY FROM ${PFX}DIM_CALENDAR
        WHERE FY_YEAR IS NOT NULL AND TRIM(FY_YEAR) <> '' ORDER BY 1 DESC`);
    res.json(rows.map(r => r.FY));
  } catch (e) {
    // A missing/renamed calendar must not break the panel — the field falls back to free text.
    console.warn('[calendar-fys] unavailable:', e.message);
    res.json([]);
  } finally {
    if (conn) { try { conn.destroy(() => {}); } catch (_) {} }
  }
}));

// ── POST /proc-load/:table — run the table's loader proc for one FY (+ optional month) ──
router.post('/proc-load/:table', asyncHandler(async (req, res) => {
  const cfg = TABLES[req.params.table];
  if (!cfg) return res.status(400).json({ error: `Unknown table: ${req.params.table}` });
  if (!cfg.procLoad) return res.status(400).json({ error: `${cfg.label} has no loader procedure.` });
  if (!snowflake) return res.status(500).json({ error: 'snowflake-sdk not installed on the server' });
  const fy = String(req.body?.fy || '').trim();
  if (!/^\d{4}-\d{4}$/.test(fy)) return res.status(400).json({ error: "fy must be in 'YYYY-YYYY' form, e.g. 2026-2027" });
  // P_MONTH is a month NAME ('JUL'). A number is still accepted from older callers and mapped to
  // the name, so the proc always receives the form its VARCHAR signature documents. These are
  // CALENDAR months (JUL = July) — the KPI table's MONTH_NO is calendar-numbered.
  let month = req.body?.month;
  if (month === '' || month === 'all' || month === null || month === undefined) {
    month = null;
  } else if (typeof month === 'number' || /^\d{1,2}$/.test(String(month).trim())) {
    const n = parseInt(month, 10);
    if (!Number.isInteger(n) || n < 1 || n > 12) {
      return res.status(400).json({ error: 'numeric month must be a calendar month 1..12 (7 = July)' });
    }
    month = CAL_MONTH_ABBR[n - 1];
  } else {
    const abbr = String(month).trim().slice(0, 3).toUpperCase();
    if (!CAL_MONTH_ABBR.includes(abbr)) {
      return res.status(400).json({ error: `month must be a calendar month name (${CAL_MONTH_ABBR.join(', ')}), a number 1..12, or "all"` });
    }
    month = abbr;
  }
  /* A RANGE is expressed as fromMonth + toMonth, both calendar month numbers, and is expanded
     here into the list of months the loop will run. It walks the FISCAL year, so 4..3 means
     Apr -> Mar and wraps correctly; a range is not a numeric span. `month` above stays the
     single-month path so existing callers and the scheduler are untouched. */
  let months = [month];
  const fromM = req.body?.fromMonth, toM = req.body?.toMonth;
  if (fromM != null && fromM !== '' && toM != null && toM !== '') {
    const a = parseInt(fromM, 10), b = parseInt(toM, 10);
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || a > 12 || b < 1 || b > 12) {
      return res.status(400).json({ error: 'fromMonth / toMonth must be calendar months 1..12' });
    }
    // Fiscal order: Apr(4) first, Mar(3) last. Walk that order and take the inclusive slice.
    const FISCAL = [4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3];
    const ia = FISCAL.indexOf(a), ib = FISCAL.indexOf(b);
    if (ia > ib) return res.status(400).json({ error: `${CAL_MONTH_ABBR[a - 1]} is after ${CAL_MONTH_ABBR[b - 1]} in the fiscal year (Apr -> Mar)` });
    months = FISCAL.slice(ia, ib + 1).map(n => CAL_MONTH_ABBR[n - 1]);
  }

  /* P_AS_OF. Only offered for tables whose proc has it (procAsOf), because silently ignoring a
     date the user typed would be worse than refusing it. Bounded at both ends: a future date has
     no data behind it, and the proc's own month-end clamp already handles "later than the month". */
  let asOf = String(req.body?.asOf || '').trim() || null;
  if (asOf) {
    if (!cfg.procAsOf) return res.status(400).json({ error: `${cfg.label}'s loader procedure has no as-of date parameter.` });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return res.status(400).json({ error: 'asOf must be a date in YYYY-MM-DD form' });
    const d = new Date(`${asOf}T00:00:00Z`);
    if (Number.isNaN(d.getTime())) return res.status(400).json({ error: `asOf is not a real date: ${asOf}` });
    // "Till date" cannot reach past yesterday IST — there is no data for today yet.
    const istYesterday = new Date(Date.now() + 5.5 * 3600e3 - 864e5).toISOString().slice(0, 10);
    if (asOf > istYesterday) return res.status(400).json({ error: `asOf cannot be later than ${istYesterday} (till-date means through yesterday IST)` });
  }

  /* Optional single-store scope. Shape-checked rather than looked up: store codes are short
     alphanumerics (HA10, DH24, U134) and the value is interpolated into a CALL, so anything with
     a quote or a space is refused outright rather than escaped. */
  let store = String(req.body?.store || '').trim().toUpperCase() || null;
  if (store && !/^[A-Z0-9_-]{1,20}$/.test(store)) {
    return res.status(400).json({ error: `store must be a short store code like HA10 (got "${store}")` });
  }

  if (anyJobRunning()) return res.status(409).json({ error: 'An upload or load is already running. Wait for it to finish.' });
  const jobId = `sfgandolaproc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  jobs.set(jobId, { status: 'running', stage: 'loading', table: cfg.name, tableSlug: req.params.table, mode: 'procload', totalRows: 0, totalRecords: 0, inserted: 0, totalChunks: months.length, doneChunks: 0, error: null });
  res.json({ jobId, months, asOf, store });
  setImmediate(() => processProcLoad(jobId, cfg, fy, months, asOf, store));
}));

/* ── POST /proc-truncate/:table — SCOPED delete, for proc-loaded tables ─────────────────────
   A plain TRUNCATE is already available through the upload panel, and on a table like the variant
   KPI fact it is almost never what anyone wants: one month is ~47.8M rows and a full wipe throws
   away every other month with it. These four scopes delete exactly what was asked for:

     month      B_FY_YEAR + MONTH_NO        one load, the natural unit
     range      MONTH_DATE BETWEEN a AND b  a span of MONTHS - MONTH_DATE is always the 1st, so
                                            there is no finer meaning available at this grain
     loadDate   UPDATE_DT::DATE = d         "undo the load I ran that day" - the only sense in
                                            which a month-grain table has a day
     all        every row                   spelled out rather than reached by leaving fields blank

   Synchronous: a scoped DELETE is one statement and returns in seconds even at 47M rows, so it
   needs none of the job machinery a load does. Every value is validated and interpolated as a
   checked literal, never concatenated raw. */
router.post('/proc-truncate/:table', asyncHandler(async (req, res) => {
  const cfg = TABLES[req.params.table];
  if (!cfg) return res.status(400).json({ error: `Unknown table: ${req.params.table}` });
  if (!cfg.scopedDelete) return res.status(400).json({ error: `${cfg.label} does not support scoped truncation.` });
  if (!snowflake) return res.status(500).json({ error: 'snowflake-sdk not installed on the server' });
  if (anyJobRunning()) return res.status(409).json({ error: 'A load is running. Wait for it to finish before deleting rows.' });

  const sd = cfg.scopedDelete;
  const scope = String(req.body?.scope || '').trim();
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  let where, described;

  if (scope === 'month') {
    const fy = String(req.body?.fy || '').trim();
    const mo = parseInt(req.body?.month, 10);
    if (!/^\d{4}-\d{4}$/.test(fy)) return res.status(400).json({ error: "fy must be in 'YYYY-YYYY' form" });
    if (!Number.isInteger(mo) || mo < 1 || mo > 12) return res.status(400).json({ error: 'month must be a calendar month 1..12' });
    where = `TRIM(${sd.fyCol}) = '${fy}' AND ${sd.monthCol} = ${mo}`;
    described = `${CAL_MONTH_ABBR[mo - 1]} ${fy}`;
  } else if (scope === 'range') {
    const from = String(req.body?.from || '').trim(), to = String(req.body?.to || '').trim();
    if (!DATE_RE.test(from) || !DATE_RE.test(to)) return res.status(400).json({ error: 'from / to must be dates in YYYY-MM-DD form' });
    if (from > to) return res.status(400).json({ error: `from (${from}) is after to (${to})` });
    where = `${sd.dateCol} BETWEEN '${from}'::DATE AND '${to}'::DATE`;
    described = `months whose 1st falls in ${from} .. ${to}`;
  } else if (scope === 'loadDate') {
    const d = String(req.body?.date || '').trim();
    if (!DATE_RE.test(d)) return res.status(400).json({ error: 'date must be in YYYY-MM-DD form' });
    where = `${sd.loadCol}::DATE = '${d}'::DATE`;
    described = `rows loaded on ${d}`;
  } else if (scope === 'all') {
    // Requires the caller to name the table back, so "delete everything" cannot be a mis-click.
    if (String(req.body?.confirm || '').trim().toUpperCase() !== cfg.name.toUpperCase()) {
      return res.status(400).json({ error: `To delete every row, send confirm = "${cfg.name}".` });
    }
    where = null;
    described = 'every row';
  } else {
    return res.status(400).json({ error: "scope must be 'month', 'range', 'loadDate' or 'all'" });
  }

  let conn;
  try {
    conn = await sfConnect();
    try { await sfExec(conn, `ALTER WAREHOUSE ${COMPUTE_WH} RESUME IF SUSPENDED`); } catch (_) {}
    const before = Number((await sfExec(conn, `SELECT COUNT(*) AS C FROM ${cfg.name}`))[0].C || 0);
    // Counted BEFORE deleting: a caller needs to know the scope matched nothing, which is a very
    // different outcome from a delete that worked, and DELETE's own row count cannot say so
    // once the rows are gone.
    const matched = where
      ? Number((await sfExec(conn, `SELECT COUNT(*) AS C FROM ${cfg.name} WHERE ${where}`))[0].C || 0)
      : before;
    if (matched === 0) {
      return res.json({ table: cfg.name, scope, described, matched: 0, deleted: 0,
                        rowsBefore: before, rowsAfter: before,
                        message: `Nothing matched ${described} — no rows deleted.` });
    }
    if (where) await sfExec(conn, `DELETE FROM ${cfg.name} WHERE ${where}`);
    else await sfExec(conn, `TRUNCATE TABLE ${cfg.name}`);
    const after = Number((await sfExec(conn, `SELECT COUNT(*) AS C FROM ${cfg.name}`))[0].C || 0);
    console.log(`[sf-gandola-upload] SCOPED DELETE ${cfg.name} ${scope} (${described}): ${before}->${after}`);
    res.json({ table: cfg.name, scope, described, matched, deleted: before - after,
               rowsBefore: before, rowsAfter: after,
               message: `Deleted ${(before - after).toLocaleString('en-IN')} rows — ${described}.` });
  } finally {
    if (conn) { try { conn.destroy(() => {}); } catch (_) {} }
  }
}));

// ── POST /derive/:table — rebuild a month table from its week table (MAX of the month's weeks) ──
router.post('/derive/:table', asyncHandler(async (req, res) => {
  const cfg = TABLES[req.params.table];
  if (!cfg) return res.status(400).json({ error: `Unknown table: ${req.params.table}` });
  if (!cfg.deriveFrom) return res.status(400).json({ error: `${cfg.label} cannot be derived — it has no week-wise source.` });
  if (!snowflake) return res.status(500).json({ error: 'snowflake-sdk not installed on the server' });
  if (anyJobRunning()) return res.status(409).json({ error: 'An upload or derive is already running. Wait for it to finish.' });
  const jobId = `sfgandoladrv_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  jobs.set(jobId, { status: 'running', stage: 'deriving', table: cfg.name, tableSlug: req.params.table, mode: 'derive', totalRows: 0, totalRecords: 0, inserted: 0, totalChunks: 0, doneChunks: 0, error: null });
  res.json({ jobId });
  setImmediate(() => processDerive(jobId, cfg));
}));

// ── POST /upload/:table ──
router.post('/upload/:table', upload.single('file'), asyncHandler(async (req, res) => {
  const cfg = TABLES[req.params.table];
  const rawMode = String(req.body.mode || 'replace').toLowerCase();
  const mode = rawMode === 'append' ? 'append' : rawMode === 'truncate' ? 'truncate' : 'replace';
  if (!cfg) return res.status(400).json({ error: `Unknown table: ${req.params.table}` });
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  if (!snowflake) return res.status(500).json({ error: 'snowflake-sdk not installed on the server' });
  if (anyJobRunning()) return res.status(409).json({ error: 'An upload is already running. Wait for it to finish.' });
  const jobId = `sfgandolaup_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  jobs.set(jobId, { status: 'running', stage: 'parsing', table: cfg.name, tableSlug: req.params.table, mode, totalRows: 0, totalRecords: 0, inserted: 0, totalChunks: 0, doneChunks: 0, error: null });

  /* ── Which path? ────────────────────────────────────────────────────────────────────────────
     A big WIDE month CSV goes to Snowflake as a file (PUT + COPY + one MERGE, db-scripts/268);
     everything else keeps the in-Node parse. The decision is made from the file's SIZE and its
     HEADER LINE only — reading the whole file to decide how to read the whole file would defeat
     the point. Estimated line count = bytes / average line length, which only has to be
     right to an order of magnitude to put a 300 MB file on one side and a 2 MB file on the other.
     Anything unexpected (xlsx, a LONG file, an unreadable header) falls through to the old path,
     which is the one with all the friendly error messages. */
  let useElt = false;
  try {
    /* Stageable at all? A wide month file (monthPivot) or any merge-keyed table, which covers the
       LONG shape most big exports actually use — MONTH_WISE_ST_FLOOR_MASTER's own export is long,
       791,559 rows, and it was spending 111 chunked INSERTs on what is one MERGE.
       twoRowWeek files are excluded: their header spans two rows, which a positional COPY cannot
       reconstruct, so they stay with the parser that understands them. */
    const stageable = !!req.file.path && !cfg.twoRowWeek
      && ((cfg.monthPivot && (cfg.monthPivot.cellCols || cfg.monthPivot.cellCol))
          || (cfg.mergeWide && Array.isArray(cfg.mergeKey) && cfg.mergeKey.length));
    if (stageable) {
      const csv = isCsvFile(req.file);
      // A .csv is measured against its own header line; a .xlsx is judged on compressed size alone,
      // because opening it to look is the very thing that fails on these files. 25 MB of zipped
      // sheet XML is far past anything the in-Node parser can hold.
      if (csv) {
        const line = readFirstLine(req.file.path);
        const headers = splitCsvLine(line, sniffDelimiter(Buffer.from(line, 'utf8')));
        // A wide file multiplies by its month count; a long file is one row per line. The exact
        // shape is re-planned in the background against the live table — this is only sizing.
        const wide = planEltPivot(cfg, headers);
        const perLine = wide ? (new Set(wide.cells.map(c => c.mon)).size || 1) : 1;
        const estLines = Math.round((req.file.size || 0) / Math.max(20, Math.round(line.length * 0.9)));
        const estRows = estLines * perLine;
        useElt = estRows >= ELT_MIN_ROWS;
        console.log(`[sf-gandola-upload] ${cfg.name}: csv ~${estLines} lines x ${perLine} `
          + `= ~${estRows} rows (${wide ? 'wide' : 'long'}) -> ${useElt ? 'ELT' : 'in-Node parse'}`);
      } else {
        useElt = (req.file.size || 0) >= ELT_MIN_XLSX_BYTES;
        console.log(`[sf-gandola-upload] ${cfg.name}: xlsx `
          + `${((req.file.size || 0) / 1048576).toFixed(1)} MB -> `
          + `${useElt ? 'ELT (stream to CSV, then stage)' : 'in-Node parse'}`);
      }
    }
  } catch (e) {
    // Any doubt at all: use the in-Node path, which is the one with the friendly error messages.
    console.warn('[sf-gandola-upload] ELT routing skipped:', e.message);
    useElt = false;
  }

  res.json({ jobId });
  setImmediate(() => (useElt
    ? processUploadElt(jobId, cfg, mode, req.file)
    : processUpload(jobId, cfg, mode, req.file)));
}));

router.get('/upload/status/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

// ── POST /upload/confirm-columns/:jobId — user verified the new columns; ADD them then load ──
router.post('/upload/confirm-columns/:jobId', asyncHandler(async (req, res) => {
  const jobId = req.params.jobId;
  const job = jobs.get(jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (job.status !== 'needs_columns') return res.status(409).json({ error: `Job is not awaiting columns (status: ${job.status})` });
  const cfg = TABLES[job.tableSlug];
  if (!cfg || !job.pending) return res.status(400).json({ error: 'Upload context lost — please re-upload the file.' });

  // Validate BEFORE any DDL (injection-safe: name regex + fixed type allow-list).
  const toAdd = [];
  for (const c of (Array.isArray(req.body?.columns) ? req.body.columns : [])) {
    if (!c || c.add === false) continue;
    const dbName = String(c.dbName || '').toUpperCase();
    if (!/^[A-Z0-9_]+$/.test(dbName)) return res.status(400).json({ error: `Invalid column name: ${c.dbName}` });
    if (!_SF_COL_TYPES[c.type]) return res.status(400).json({ error: `Invalid type for ${dbName}: ${c.type}` });
    toAdd.push({ dbName, type: c.type });
  }

  job.status = 'running'; job.stage = 'altering'; job.error = null;
  res.json({ ok: true });
  setImmediate(async () => {
    let conn;
    try {
      conn = await sfConnect();
      try { await sfExec(conn, `ALTER WAREHOUSE ${COMPUTE_WH} RESUME IF SUSPENDED`); } catch (_) {}
      job.addedColumns = [];
      if (toAdd.length) {
        const existing = new Set((await getColumns(conn, cfg.name)).map(c => norm(c.COLUMN_NAME)));
        for (const c of toAdd) {
          if (existing.has(c.dbName)) continue;   // idempotent — already added
          await sfExec(conn, `ALTER TABLE ${cfg.name} ADD COLUMN ${qcol(c.dbName)} ${_SF_COL_TYPES[c.type]}`);
          job.addedColumns.push(`${c.dbName} ${_SF_COL_TYPES[c.type]}`);
        }
      }
      await runLoad(conn, cfg, job.pending.mode, job.pending.raw, job.pending.fileHeaders, job);
      job.pending = null;
    } catch (e) {
      job.status = 'failed';
      job.error = e.message || String(e);
      console.error('[sf-gandola-upload] confirm-columns FAILED:', job.error);
    } finally {
      if (conn) { try { conn.destroy(() => {}); } catch (_) {} }
      setTimeout(() => jobs.delete(jobId), 60 * 60 * 1000);
    }
  });
}));

// ── POST /upload/cancel/:jobId — abandon a job that is awaiting column confirmation ──
router.post('/upload/cancel/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (job.status === 'needs_columns') { job.status = 'failed'; job.error = 'Cancelled — no data loaded'; job.pending = null; }
  res.json({ ok: true });
});

// ── Shared: paged / filtered read ──
function buildWhere(cols, { search, filters }) {
  const clauses = [];
  const textCols = cols.filter(c => isTextType(c.DATA_TYPE));
  if (search && String(search).trim() && textCols.length) {
    const s = String(search).trim().replace(/\\/g, '\\\\').replace(/'/g, "''");
    clauses.push('(' + textCols.map(c => `${qcol(c.COLUMN_NAME)} ILIKE '%${s}%'`).join(' OR ') + ')');
  }
  if (filters) {
    let parsed = {}; try { parsed = JSON.parse(filters); } catch (_) {}
    for (const [col, vals] of Object.entries(parsed)) {
      const real = cols.find(c => c.COLUMN_NAME === col);
      if (!real || !Array.isArray(vals) || !vals.length) continue;
      clauses.push(`${qcol(real.COLUMN_NAME)} IN (${vals.map(v => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`).join(', ')})`);
    }
  }
  return clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
}

router.get('/table/:table/data', asyncHandler(async (req, res) => {
  const cfg = TABLES[req.params.table];
  if (!cfg) return res.status(400).json({ error: `Unknown table: ${req.params.table}` });
  if (!snowflake) return res.status(500).json({ error: 'snowflake-sdk not installed' });
  let conn;
  try {
    conn = await sfConnect(READ_WH);
    try { await sfExec(conn, `ALTER WAREHOUSE ${READ_WH} RESUME IF SUSPENDED`); } catch (_) {}
    const cols = await getColumns(conn, cfg.name);
    const colNames = cols.map(c => c.COLUMN_NAME);
    if (!colNames.length) return res.json({ rows: [], total: 0 });
    const where = buildWhere(cols, req.query);
    const all = req.query.all === 'true' || req.query.all === '1';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(5000, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const sortCol = colNames.includes(req.query.sort) ? req.query.sort : colNames[0];
    const dir = String(req.query.dir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
    const selectCols = colNames.map(qcol).join(', ');
    const totalRows = await sfExec(conn, `SELECT COUNT(*) AS C FROM ${cfg.name} ${where}`);
    const total = totalRows[0] ? Number(totalRows[0].C) : 0;
    const tail = all ? '' : ` LIMIT ${limit} OFFSET ${(page - 1) * limit}`;
    const data = await sfExec(conn, `SELECT ${selectCols} FROM ${cfg.name} ${where} ORDER BY ${qcol(sortCol)} ${dir}${tail}`);
    res.json({ rows: data, total });
  } finally {
    if (conn) { try { conn.destroy(() => {}); } catch (_) {} }
  }
}));

router.get('/table/:table/distinct', asyncHandler(async (req, res) => {
  const cfg = TABLES[req.params.table];
  if (!cfg) return res.status(400).json({ error: `Unknown table: ${req.params.table}` });
  if (!snowflake) return res.json([]);
  let conn;
  try {
    conn = await sfConnect(READ_WH);
    const cols = await getColumns(conn, cfg.name);
    const col = cols.find(c => c.COLUMN_NAME === req.query.col);
    if (!col) return res.json([]);
    let filter = '';
    if (req.query.search && String(req.query.search).trim()) {
      const s = String(req.query.search).trim().replace(/\\/g, '\\\\').replace(/'/g, "''");
      filter = `WHERE CAST(${qcol(col.COLUMN_NAME)} AS VARCHAR) ILIKE '%${s}%'`;
    }
    const rows = await sfExec(conn, `SELECT DISTINCT ${qcol(col.COLUMN_NAME)} AS V FROM ${cfg.name} ${filter} ORDER BY 1 LIMIT 200`);
    res.json(rows.map(x => x.V));
  } finally {
    if (conn) { try { conn.destroy(() => {}); } catch (_) {} }
  }
}));

// ── POST /table/:table/trim — clean rows loaded BEFORE trim-on-load (lit() now trims new uploads).
//    TRIMs every text column in place; NULLs are untouched (TRIM(NULL)=NULL, excluded by the WHERE).
//    :table may be a real slug or 'all' (trims every D_WEEKLY_* table). Idempotent — re-running a
//    clean table updates 0 rows. Keeps key columns (FY/ST_CD/MAJ_CAT) padding-free so the report
//    joins don't fan out phantom-duplicate plan rows. ──
async function trimTable(conn, cfg) {
  const cols = await getColumns(conn, cfg.name);
  const textCols = cols.filter(c => isTextType(c.DATA_TYPE));
  if (!textCols.length) return { table: cfg.name, columns: 0, updated: 0 };
  const setC  = textCols.map(c => `${qcol(c.COLUMN_NAME)}=TRIM(${qcol(c.COLUMN_NAME)})`).join(', ');
  const where = textCols.map(c => `${qcol(c.COLUMN_NAME)}<>TRIM(${qcol(c.COLUMN_NAME)})`).join(' OR ');
  const rows = await sfExec(conn, `UPDATE ${cfg.name} SET ${setC} WHERE ${where}`);
  const r0 = rows && rows[0] ? rows[0] : {};
  const updated = Number(r0['number of rows updated'] ?? r0['NUMBER OF ROWS UPDATED'] ?? 0);
  return { table: cfg.name, columns: textCols.length, updated };
}

router.post('/table/:table/trim', asyncHandler(async (req, res) => {
  const slug = req.params.table;
  // 'all' skips skipTrimAll tables (the EXCELPLAN_* family) — they are trimmed on load and
  // each still has its own per-table Trim button, so sweeping them here only costs warehouse time.
  const targets = slug === 'all' ? Object.values(TABLES).filter(t => !t.skipTrimAll)
                                 : (TABLES[slug] ? [TABLES[slug]] : null);
  if (!targets) return res.status(400).json({ error: `Unknown table: ${slug}` });
  if (!snowflake) return res.status(500).json({ error: 'snowflake-sdk not installed' });
  let conn;
  try {
    conn = await sfConnect();
    try { await sfExec(conn, `ALTER WAREHOUSE ${COMPUTE_WH} RESUME IF SUSPENDED`); } catch (_) {}
    const results = [];
    for (const cfg of targets) {
      try { results.push(await trimTable(conn, cfg)); }
      catch (e) { results.push({ table: cfg.name, error: e.message || String(e) }); }
    }
    const totalUpdated = results.reduce((s, r) => s + (r.updated || 0), 0);
    console.log(`[sf-gandola-upload] trim ${slug} → ${totalUpdated} row(s) across ${results.length} table(s)`);
    res.json({ ok: true, totalUpdated, results });
  } finally {
    if (conn) { try { conn.destroy(() => {}); } catch (_) {} }
  }
}));

// ── GET /table/:table/columns — LIVE column list, so the UI's "expected columns" + sample CSV
//    always reflect the real table (no hardcoded-config drift, e.g. a later-added FL_AREA). ──
router.get('/table/:table/columns', asyncHandler(async (req, res) => {
  const cfg = TABLES[req.params.table];
  if (!cfg) return res.status(400).json({ error: `Unknown table: ${req.params.table}` });
  if (!snowflake) return res.json({ columns: [] });
  let conn;
  try {
    conn = await sfConnect(READ_WH);
    const cols = await getColumns(conn, cfg.name);
    // `auto` = filled in by the DB/loader (identity, DEFAULT, or an audit column). Still returned
    // so the UI can list it, but it is kept out of the sample CSV.
    res.json({ columns: cols.map(c => ({ name: c.COLUMN_NAME, type: c.DATA_TYPE, auto: c.AUTO })) });
  } finally {
    if (conn) { try { conn.destroy(() => {}); } catch (_) {} }
  }
}));

// Store Master flag push / PRODUCT_MASTER sync with MSSQL: removed 10-Nov-2026 (user: no sync with SQL Server).

module.exports = router;

/* ── In-process API for the Dump Scheduler ────────────────────────────────────────────────────
   The month-wise KPI load is schedulable (daily refresh — TD, MTD and L30D all move every day).
   The scheduler calls this DIRECTLY rather than POSTing to itself, exactly as it already does for
   the dumps: a loopback HTTP call from inside the same process needs its own auth and dies with the
   request that made it.

   Deliberately mirrors module.exports.dumps in routes/saleplan.js — `start` returns { jobId } and
   throws with .code 'BAD_REQUEST' | 'DUP', `status` takes a jobId — so the engine's dispatch,
   progress publishing and reaping work unchanged. It reuses THIS file's job store and
   processProcLoad(), so a scheduled load and the page's own "Load from proc" button are the same
   code path and cannot behave differently.

   `month: null` means every calendar month of the FY (the proc's own convention). 'CURRENT' resolves
   at FIRE time to the calendar month the run starts in — which is what a daily job wants, because a
   fixed month would silently stop refreshing the live month the moment the month rolled over.

   ── WHY 'CURRENT' ALSO SWEEPS THE MONTH THAT JUST CLOSED ───────────────────────────────────────
   Both KPI procs clamp their windows to TD_END = LEAST(MONTH_END, IST_today - 1), so the LAST run
   a month ever gets is the one on its own last day — which anchors on the day BEFORE that. From
   the 1st the resolver moves to the new month and the old one is never revisited, so every month
   closed permanently one day short: MTD, TD, QTR_TD, LW and L30D all stopped at MONTH_END - 1.
   Measured on AUG-2026 (diagnosed 15-Sep-2026): MTD held 30 days and Rs 1,823.33M against a true
   Rs 1,884.35M for 1..31 Aug — the missing 31-Aug was Rs 60.24M, 3.20% of the month. JUL-2026 was
   whole only because somebody happened to re-run it by hand on 25-Aug.

   So for the first CATCHUP_DAYS of a month, 'CURRENT' resolves to [previous month, current month]
   instead of just the current one. By then IST_today - 1 has reached the previous month's own last
   day, so that month clamps to MONTH_END and closes complete. The procs are idempotent upserts on
   (MONTH_NO, MONTH_DATE, B_FY_YEAR, ST_CD, MAJ_CAT|GEN_ART_NUMBER, KPI), so re-running a closed
   month refreshes it in place; repeating it on days 2 and 3 is deliberate belt-and-braces for the
   case where day 1 was skipped, failed or the source was still catching up (the 28..31-Aug runs
   really did all fail, on "monthLit is not defined"). It costs one extra proc pair per run on those
   days — the measured run is ~2 min a month, well inside the 90-minute KPI_LOAD_STALL_MIN. */
/* `table` picks WHICH KPI table to load — 'month_kpi_data' (maj-cat, the original) or
   'month_art_kpi_data' (article grain, db-scripts/269). Both are a pair of procedures behind the
   same procLoad/procLoadExtra config, so the whole difference between the two scheduled jobs is
   this slug; the load itself is processProcLoad() either way. Defaulted to the maj-cat table so
   pre-existing schedules, whose config carries no table, keep loading exactly what they always
   loaded. */
module.exports.kpiLoad = {
  start: ({ fy, month = null, table = 'month_kpi_data' } = {}) => {
    const _fy = String(fy || '').trim();
    if (!/^\d{4}-\d{4}$/.test(_fy)) {
      const e = new Error("fy must be in 'YYYY-YYYY' form, e.g. 2026-2027"); e.code = 'BAD_REQUEST'; throw e;
    }
    if (!snowflake) {
      const e = new Error('snowflake-sdk not installed on the server'); e.code = 'BAD_REQUEST'; throw e;
    }
    let _month = month;
    if (_month === '' || _month === 'all' || _month === undefined) _month = null;
    else if (String(_month).trim().toUpperCase() === 'CURRENT') {
      const now = new Date();
      _month = CAL_MONTH_ABBR[now.getMonth()];
      if (now.getDate() <= KPI_CATCHUP_DAYS) {
        // The month that just closed, loaded FIRST so the live month is still the last thing
        // written if the job is cut short. getMonth() is 0-based, so 3 = April: the fiscal year
        // runs Apr -> Mar, which makes April the one month whose predecessor sits in the PREVIOUS
        // FY, and that entry carries its own fy so it does not ask for March eleven months out.
        const prev = CAL_MONTH_ABBR[(now.getMonth() + 11) % 12];
        const prevFy = now.getMonth() === 3
          ? `${Number(_fy.slice(0, 4)) - 1}-${Number(_fy.slice(5, 9)) - 1}`
          : _fy;
        _month = [{ fy: prevFy, month: prev }, _month];
      }
    } else if (_month !== null) {
      const abbr = String(_month).trim().slice(0, 3).toUpperCase();
      if (!CAL_MONTH_ABBR.includes(abbr)) {
        const e = new Error(`month must be a calendar month name (${CAL_MONTH_ABBR.join(', ')}), "CURRENT", or "all"`);
        e.code = 'BAD_REQUEST'; throw e;
      }
      _month = abbr;
    }
    // Same single-flight guard the routes use: this file's Snowflake work is serialised, and two
    // concurrent loads of one table would fight over the same MERGE target.
    if (anyJobRunning()) {
      const e = new Error('An upload or load is already running on the Gandola tables'); e.code = 'DUP'; throw e;
    }
    const cfg = TABLES[table];
    if (!cfg || !cfg.procLoad) {
      const e = new Error(`${table} is not a proc-loaded table`); e.code = 'BAD_REQUEST'; throw e;
    }
    const jobId = `sfgandolaproc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    jobs.set(jobId, { status: 'running', stage: 'loading', table: cfg.name, tableSlug: table,
                      mode: 'procload', totalRows: 0, totalRecords: 0, inserted: 0,
                      totalChunks: 0, doneChunks: 0, error: null });
    // A bare month or null on an ordinary day — processProcLoad normalises a scalar into [month]
    // — or the two-entry catch-up list in the first days of a month. No as-of either way, so a
    // missing one stays the proc's default (IST yesterday), exactly as before the range/as-of
    // controls were added.
    setImmediate(() => processProcLoad(jobId, cfg, _fy, _month));
    return { jobId };
  },
  /* Shaped like a dump job on purpose, so the scheduler's pollDump/progress/finish code needs no
     special case: it reads .status, .files, .current, .error, .errors and .timing.
       files   -> PROCEDURES finished (1 of 2, then 2 of 2). A proc-run has no row-level progress,
                  so this is the only genuine movement signal; the stall budget must therefore be
                  generous enough for one CALL to return (see KPI_LOAD_STALL_MIN in the engine).
       timing  -> the procs' own row counts, which is what you actually want in the run history. */
  status: (jobId) => {
    const j = jobs.get(jobId);
    if (!j) return null;
    return {
      status: j.status,
      files: j.stepsDone || 0,
      current: j.stage || '',
      error: j.error || null,
      errors: j.error ? [j.error] : [],
      timing: j.result ? String(j.result.procMsg || '').slice(0, 200) : null,
    };
  },
};
