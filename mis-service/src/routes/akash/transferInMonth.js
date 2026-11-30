'use strict';
/* ============================================================================
   akash/transferInMonth.js — AKASH SIR MODULE : Transfer In Plan, MONTHLY (P4)
   ----------------------------------------------------------------------------
   Mirrors planning-service/src/routes/transferInPlanMonth.js on Snowflake. The
   live file is untouched. Mounted at /api/aks-trfin-month.

   This is the largest single route file in the migration: 8 sub-level
   dimensions x 6 table families, two storage shapes, and two set-based compute
   steps that live in the route rather than in ml-engine.

   ════════════════════════════════════════════════════════════════════════════
   THE FOUR THINGS TO UNDERSTAND BEFORE CHANGING ANYTHING HERE
   ════════════════════════════════════════════════════════════════════════════

   1. TWO STORAGE SHAPES, IN OPPOSITE DIRECTIONS.
        sub-level tables   TABLE is wide (SLV_MTF_CONT_SEG_W, 12 slots/row),
                           VIEW is long (SLV_MTF_CONT_SEG).
        the CM inputs      TABLE is long (SLV_MTF_SALE_QTY_LONG),
                           VIEW is wide  (SLV_MTF_SALE_QTY, CM_0..CM_11).
      `long.baseTable` in the config below is always the TABLE — the thing that
      is written and counted. `dbTable` is what a read SELECTs from. Confusing
      them is how you get an upload that promotes nothing.

   2. SSN = '' CANNOT SURVIVE THE LOAD PATH, SO IT IS SENTINELLED.
      The contribution tables key on SSN, and the source stores '' for "the file
      had no season" (NOT NULL DEFAULT ''). The shared FF_AKS_CSV load format is
      EMPTY_FIELD_AS_NULL = TRUE with NULL_IF = ('', ...), so a blank staged
      field arrives in Bronze as NULL, and the promote's key_not_null assertion
      then rejects the whole upload. SSN cannot simply be dropped from the key
      either: dbo.MTF_CONT_VND_W has 2 groups that collide on
      (RDC_CD, MAJ_CAT, SUB_VALUE, FIRST_MONTH_DATE) and differ only by SSN.
      So a blank season is stored as the sentinel SSN_BLANK ('NA') and mapped
      back to '' on every read, which keeps the HTTP responses byte-identical.
      This is the one documented deviation in the module. See ssnIn/ssnOut.

   3. THE COMPUTE IS SPLIT. /generate-seg-qty and the revised-display recompute
      are SQL and live HERE, so they are ported. /execute, /execute-pp and
      /execute-sublevel delegate to the Python ml-engine, which reads and writes
      SQL Server — those fail closed rather than compute on the wrong database.
      See ML_ENGINE.

   4. MTF_DISP_QTY HAS NO _LONG SUFFIX AND NO WIDE VIEW. It is the odd one out
      of the five month-series inputs: the table itself is long. The config says
      so (long.baseTable === dbTable); do not "tidy" it.
   ============================================================================ */

const fs      = require('fs');
const os      = require('os');   // tmpdir() for the streamed xlsx -> csv conversion
const path    = require('path');
const express = require('express');
const multer  = require('multer');
const router  = express.Router();
const XLSX    = require('xlsx');

const sf      = require('../../db/snowflake');
const { getSeasonGroups } = require('../../db/seasonGroups');
const promote = require('../../db/aksPromote');
const ops     = require('../../db/aksOpsLog');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission, requireAny } = require('../../middleware/rbac');
const { registerReset }     = require('./aksReset');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 500 * 1024 * 1024 } });
router.use(requireAuth);
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const PERM_VIEW   = 'aks_tim_plan:view';
const PERM_UPLOAD = 'aks_tim_upload:manage';
const PERM_PP     = 'aks_trfin_out_month:view';
/* Editing the algorithm's constants changes what a purchase order says, so it
   is its own right rather than a corner of the plan-view permission. */
const PERM_ALGO   = 'aks_tim_algo:manage';

const SLV = sf.SCHEMA.SILVER;
const GLD = sf.SCHEMA.GOLD;
const OPS = sf.SCHEMA.OPS;

/* ── Two timestamp helpers, used by the run monitor AND the Saved year cards ──
   IST_TXT formats to a string HERE rather than handing a timestamp to the Node
   driver, which reads a TIMESTAMP_NTZ as UTC and lets the browser shift it a
   second time.
   UTC_TO_IST is for the columns that hold UTC in an NTZ — every CREATED_AT the
   Python engines write is a naive datetime.utcnow(). Jobs table timestamps are
   already IST (see the RUN MONITOR block) and must NOT be passed through it. */
const IST_TXT = (col) => `TO_VARCHAR(${col}, 'YYYY-MM-DD HH24:MI:SS')`;
const UTC_TO_IST = (col) => `CONVERT_TIMEZONE('UTC', 'Asia/Kolkata', ${col}::TIMESTAMP_NTZ)`;
const LOAD_WH = process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';

// The blank-season sentinel. See point 2 in the header.
const SSN_BLANK = 'NA';
const ssnIn  = v => (v == null || String(v).trim() === '' ? SSN_BLANK : String(v).trim());
const ssnOut = v => (v === SSN_BLANK ? '' : v);

/* THE SAME TRAP ON SUB_VALUE, ARRIVING AS TEXT RATHER THAN AS A BLANK.
   A contribution workbook exported from SQL Server writes its NULLs as the
   four LETTERS "NULL", and FF_AKS_CSV declares
   NULL_IF = ('', 'NULL', 'null', '\N') — so that text turns back into a real
   SQL NULL inside Bronze and the promote's key_not_null guard rejects the whole
   file. Measured on clr.xlsx (2026-09-15): 242 of its 11,951 rows carry
   CLR = "NULL" and the upload failed with
   "MTF_CONT_CLR_W REJECTED before applying — 242 incoming row(s) have NULL SUB_VALUE".

   THE ROWS ARE NOT DROPPABLE. 236 of those 242 are all-zero noise, but SIX carry
   a real contribution (HH_BLENDER, HH_CHOPPER = 1.00, HH_GINGER MASHER = 0.50) —
   categories whose articles genuinely have no colour. Dropping them would leave
   those maj-cats summing to 0 and losing their whole plan. So they are stored
   under the SAME 'NA' sentinel the source files already use themselves:
   SLV_MTF_ST_CONT_FIT_W holds 274,392 rows at SUB_VALUE = 'NA' today.

   ONLY THE LITERAL IS MAPPED. An EMPTY cell still reads as no key, so a partial
   row or a trailing sheet-range row is still skipped and reported exactly as
   before — a missing colour is a broken row, an explicit "NULL" is a known one. */
const SUB_BLANK = 'NA';
const SUB_NULL_LITERALS = new Set(['NULL', '(NULL)', 'N/A', '#N/A']);
const subIn = (v) => {
  const s = v == null ? '' : String(v).trim();
  return SUB_NULL_LITERALS.has(s.toUpperCase()) ? SUB_BLANK : s;
};

const CM_NUMS = Array.from({ length: 12 }, (_, i) => i);
const CM_COLS = CM_NUMS.map(n => `CM_${n}`);
const SLOTS   = CM_NUMS;
// Revised Disp Qty cap window: a capped season's display month M is capped at the
// sale of the NEXT REV_CAP_MONTHS months (M+1 … M+6). Was 12 until 12-Nov-2026.
// Used by the store-level recompute, the Display grid's "Sale Next" column and
// the Sub-Level cap, so all three always agree. The SALE_NEXT_12 column name is
// kept as-is (frontend key); only its window changed.
const REV_CAP_MONTHS = 6;
// Fiscal months, JUN = CM_0 ... MAY = CM_11. The fiscal year starts in June for
// this module — NOT April. Getting this wrong shifts every month by two.
const FISCAL_MONTHS = ['JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC',
                       'JAN', 'FEB', 'MAR', 'APR', 'MAY'];
const MONTH_TO_NUM = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
                       JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
const NUM_TO_MONTH = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN',
                      'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

const reg  = require('../../db/aksRegistry.transferin');
const DIMS = reg.MONTHLY_DIMS;   // MVGR, SZ, SEG, VND, YRN, FIT, CLR, WVE

/* ============================================================================
   TABLE CONFIG
   ----------------------------------------------------------------------------
   Copied field-for-field from the original's TABLE_CFG, with `dbTable` and
   `long.baseTable` re-pointed at the Silver objects and a `logical` key added
   so the promotion contract is looked up rather than re-described.

     logical      aksPromote REGISTRY key (the promote's contract)
     dbTable      what a READ selects from (may be a VIEW)
     cols         the column list a read returns, in order
     long         { baseTable, keyCols, attrCols, valueCol, source, ... }
     storeWide    the base table holds 12 month slots per row
     multiSheet   read + concatenate every worksheet
     output       generated, never uploaded
     aliases      alternative Excel headers -> canonical column
     requiredCols unmapped after aliasing -> 400 with the headers found
   ========================================================================== */
const TABLE_CFG = {
  month_calendar:   { logical: 'MTF_MONTH_CALENDAR', dbTable: 'SLV_MTF_MONTH_CALENDAR',
                      cols: ['MONTH_ID', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_NM', 'MONTH_SEQ', 'MN_ST_DT', 'MN_END_DT'] },
  bin_capacity:     { logical: 'MTF_BIN_CAPACITY', dbTable: 'SLV_MTF_BIN_CAPACITY',
                      cols: ['MAJ_CAT', 'BIN_CAP_DC_TEAM', 'BIN_CAP'] },
  density:          { logical: 'MTF_DENSITY', dbTable: 'SLV_MTF_DENSITY',
                      cols: ['MAJ_CAT', 'AVG_DENSITY', 'ACC_DENSITY'] },
  store_stock:      { logical: 'MTF_STORE_STOCK', dbTable: 'SLV_MTF_STORE_STOCK',
                      cols: ['ST_CD', 'MAJ_CAT', 'STK_QTY', 'SNAP_DATE'], injectSnapDate: true },
  dc_stock:         { logical: 'MTF_DC_STOCK', dbTable: 'SLV_MTF_DC_STOCK',
                      cols: ['RDC_CD', 'MAJ_CAT', 'DC_STK_Q', 'GRT_STK_Q', 'SNAP_DATE'], injectSnapDate: true },

  sale_qty:         { logical: 'MTF_SALE_QTY_LONG', dbTable: 'SLV_MTF_SALE_QTY',
                      cols: ['ST_CD', 'MAJ_CAT', 'SSN', ...CM_COLS],
                      mapFiscalMonths: true, longFormat: true,
                      long: { baseTable: 'SLV_MTF_SALE_QTY_LONG', keyCols: ['ST_CD', 'MAJ_CAT'],
                              attrCols: ['SSN'], valueCol: 'SALE_QTY', source: 'cm', fyFrom: 'param' } },
  // The one long table with no _LONG suffix and no wide view — see header point 4.
  disp_qty:         { logical: 'MTF_DISP_QTY', dbTable: 'SLV_MTF_DISP_QTY',
                      cols: ['ST_CD', 'MAJ_CAT', 'MONTH_YEAR', 'MONTH_DATE', 'DISP_QTY'],
                      mapFiscalMonths: true, longFormat: true,
                      long: { baseTable: 'SLV_MTF_DISP_QTY', keyCols: ['ST_CD', 'MAJ_CAT'],
                              attrCols: [], valueCol: 'DISP_QTY', source: 'cm', fyFrom: 'param' } },
  grt_contribution: { logical: 'MTF_GRT_CONTRIBUTION_LONG', dbTable: 'SLV_MTF_GRT_CONTRIBUTION',
                      cols: ['SSN', ...CM_COLS], customParser: 'grt', longFormat: true,
                      long: { baseTable: 'SLV_MTF_GRT_CONTRIBUTION_LONG', keyCols: ['SSN'],
                              attrCols: [], valueCol: 'GRT_PCT', source: 'cm', fyFrom: 'param' } },
  store_cover_days: { logical: 'MTF_STORE_COVER_DAYS_LONG', dbTable: 'SLV_MTF_STORE_COVER_DAYS',
                      cols: ['ST_CD', 'ST_NM', ...CM_COLS], mapFiscalMonths: true, longFormat: true,
                      long: { baseTable: 'SLV_MTF_STORE_COVER_DAYS_LONG', keyCols: ['ST_CD'],
                              attrCols: ['ST_NM'], valueCol: 'COVER_DAYS', source: 'cm', fyFrom: 'param' } },
  del_pend:         { logical: 'MTF_DEL_PEND_LONG', dbTable: 'SLV_MTF_DEL_PEND',
                      cols: ['RDC_CD', 'MAJ_CAT', ...CM_COLS, 'SNAP_DATE'],
                      injectSnapDate: true, mapDateColsToPos: true, longFormat: true,
                      long: { baseTable: 'SLV_MTF_DEL_PEND_LONG', keyCols: ['RDC_CD', 'MAJ_CAT'],
                              attrCols: [], valueCol: 'DEL_PEND_Q', source: 'cm',
                              fyFrom: 'param', snapDate: true } },
};

/* ── The eight dimensions and the source file each one is fed from ─────────────
   The TABLE SUFFIXES (MVGR / YRN / WVE) are the dbo names this family was
   migrated from and are kept as-is — renaming them would mean renaming 6 table
   families + their unpivot views + the registry + ml-engine, and ALTER…RENAME
   does not rewrite dependent view/proc TEXT.

   Three of them are fed by files whose dimension has a DIFFERENT name, so the
   suffix and the thing in the column are not the same word:

     MVGR  <- ST_MAJ_CAT_FAB_MAIN_MVGR_1_PLAN.xlsx   column "FAB_MAIN MVGR_1"
     YRN   <- ST_MAJ_CAT_FAB_MAIN_MVGR_2_PLAN.xlsx   column "FAB_MAIN MVGR_2"
     WVE   <- ST_MAJ CAT_FABRIC2_PLAN.xlsx           column "FABRIC_2"

   There is no yarn file and no weave file: the CONT extract has eight
   dimensions and those are the three fabric ones. `srcLabel` is what the UI
   and the error messages call the level, so the screen says what the data IS
   even though the table is still named MTF_ST_CONT_YRN_W. The same eight
   dimension names are used by sfGandolaUpload / sf_sublevel / sf_sublevel_month
   for the very same files. */
const SUB_LEVEL_SOURCES = {
  MVGR: { srcLabel: 'FAB_MAIN MVGR_1 (Yarn)',  file: 'ST_MAJ_CAT_FAB_MAIN_MVGR_1_PLAN.xlsx', col: 'FAB_MAIN MVGR_1' },
  SZ:   { srcLabel: 'SZ',              file: 'ST_MAJ CAT_SZ_PLAN.xlsx',              col: 'SZ' },
  SEG:  { srcLabel: 'SEG',             file: 'ST_MAJ_CAT_SEG_PLAN.xlsx',             col: 'SEG' },
  VND:  { srcLabel: 'M_VND_CD',        file: 'ST_MAJ CAT_VND_PLAN.xlsx',             col: 'M_VND_CD' },
  YRN:  { srcLabel: 'FAB_MAIN MVGR_2 (Weave)', file: 'ST_MAJ_CAT_FAB_MAIN_MVGR_2_PLAN.xlsx', col: 'FAB_MAIN MVGR_2' },
  FIT:  { srcLabel: 'FIT',             file: 'ST_MAJ CAT_FIT_PLAN.xlsx',             col: 'FIT' },
  CLR:  { srcLabel: 'CLR',             file: 'ST_MAJ_CAT_CLR_PLAN.xlsx',             col: 'CLR' },
  WVE:  { srcLabel: 'FABRIC_2',        file: 'ST_MAJ CAT_FABRIC2_PLAN.xlsx',         col: 'FABRIC_2' },
  /* Gen-Art x Colour (04-Nov-2026): NOT in DIMS (see GAC below) — the store contribution upload and
     Generate only, for Auto Sale Sub-Grid level GAC. Its key is two columns, gen-art + colour. */
  GAC:  { srcLabel: 'GEN_ART + CLR',   file: 'ST_MAJ_CAT_GAC_PLAN.xlsx',             col: 'GEN_ART + CLR' },
};

/* Sub-value Excel-header aliases per dimension. The FIRST group of each list is
   the name the real CONT file uses (normaliseHeader turns "FAB_MAIN MVGR_1" into
   FAB_MAIN_MVGR_1, so the space does not matter); the rest are the historical
   dbo-era spellings, kept so an older file still loads. */
const SUB_VALUE_ALIASES = {
  MVGR: ['FAB_MAIN_MVGR_1', 'FAB_MVGR_1', 'MVGR_1',
         'MVGR_CD', 'MVGR', 'MACRO_MVGR', 'MACRO', 'RNG_MVGR'],
  SZ:   ['SZ', 'SIZE', 'SZ_CD', 'RNG_SZ'],
  SEG:  ['SEG', 'RNG_SEG', 'RNG', 'SEG_CD'],
  VND:  ['M_VND_CD', 'VND_CD', 'VND', 'VENDOR', 'VND_NM', 'RNG_VND'],
  YRN:  ['FAB_MAIN_MVGR_2', 'FAB_MVGR_2', 'MVGR_2',
         'YARN', 'YRN', 'YARN_CD', 'FABRIC_MVGR', 'FAB_MVGR', 'RNG_YARN', 'RNG_YRN'],
  FIT:  ['FIT', 'FIT_CD', 'RNG_FIT'],
  CLR:  ['CLR', 'COLOUR', 'COLOR', 'CLR_CD', 'COLOUR_CD', 'RNG_CLR'],
  WVE:  ['FABRIC_2', 'FABRIC2', 'FAB_2',
         'WEAVE', 'WVE', 'WEAVE_CD', 'FABRIC_WEAVE', 'FAB_WEAVE', 'RNG_WEAVE', 'RNG_WVE'],
  /* GAC: one combined column "<gen-art> | <colour>", or (usually) TWO columns, gen-art and colour —
     GAC_MARK switches classifyContCols to the two-column form (GAC_GA_HEADERS / GAC_CLR_HEADERS). */
  GAC:  ['GEN_ART_CLR', 'GEN_ART_COLOUR', 'GEN_ART_COLOR', 'GAC', 'GEN_ART_X_CLR'],
};

/* ── GAC: the gen-art x colour key ─────────────────────────────────────────────
   The Auto Sale Sub-Grid grid value of an article is
     LTRIM(TRIM(GEN_ARTICLE_NUMBER), '0') || ' | ' || COALESCE(NULLIF(TRIM(COLOR_CODE), ''), 'NA')
   upper-cased (autoSaleGrid.js LEVELS.GAC). The upload builds the SAME string from the
   file's two columns, so a contribution row and an article meet on one value. */
const GAC_MARK = 'GEN_ART_CLR';
const GAC_GA_HEADERS = ['GEN_ART', 'GEN_ART_NUMBER', 'GEN_ARTICLE_NUMBER', 'GEN_ART_NO', 'GENART', 'GEN_ARTICLE', 'GEN_ART_CD'];
const GAC_CLR_HEADERS = ['CLR', 'COLOUR', 'COLOR', 'CLR_CD', 'COLOUR_CD', 'COLOR_CODE', 'COLOUR_CODE', 'RNG_CLR'];
const { gacKey, gacSql } = require('../../utils/gacKey');   // the shared key (Sub-Grid grid value = the same string)
/* a parsed row's SUB_VALUE from its two GAC columns (or a combined "GA | CLR" cell, re-normalised) */
function composeGac(base) {
  if (base.SUB_VALUE == null && base._GA != null) base.SUB_VALUE = gacKey(base._GA, base._CLR);
  else if (base.SUB_VALUE != null && String(base.SUB_VALUE).includes('|')) {
    const [g, ...c] = String(base.SUB_VALUE).split('|');
    base.SUB_VALUE = gacKey(g, c.join('|'));
  }
  delete base._GA; delete base._CLR;
  return base;
}

// ONE generator for all 8 dimensions x 6 families = 48 configs. The original
// hand-wrote the SEG block and then generated the other seven from a near-copy,
// which is how the store-level SEG entry ended up with a different alias list
// from its siblings.
for (const d of DIMS) {
  const k = d.toLowerCase();
  const av = SUB_VALUE_ALIASES[d];
  Object.assign(TABLE_CFG, {
    [`cont_${k}`]: {
      logical: `MTF_CONT_${d}_W`, dbTable: `SLV_MTF_CONT_${d}`, longFormat: true, storeWide: true,
      cols: ['RDC_CD', 'MAJ_CAT', 'SUB_VALUE', 'SSN', 'RDC_NM', 'SEG', 'DIV', 'SUB_DIV',
             'MONTH_YEAR', 'MONTH_DATE', 'CONT_PCT'],
      long: { baseTable: `SLV_MTF_CONT_${d}_W`, keyCols: ['RDC_CD', 'MAJ_CAT', 'SUB_VALUE', 'SSN'],
              attrCols: ['RDC_NM', 'SEG', 'DIV', 'SUB_DIV'], valueCol: 'CONT_PCT',
              source: 'segcont', subValueAliases: av },
    },
    [`st_cont_${k}`]: {
      logical: `MTF_ST_CONT_${d}_W`, dbTable: `SLV_MTF_ST_CONT_${d}`,
      longFormat: true, multiSheet: true, storeWide: true,
      cols: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'MONTH_YEAR', 'MONTH_DATE', 'CONT_PCT'],
      long: { baseTable: `SLV_MTF_ST_CONT_${d}_W`, keyCols: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE'],
              attrCols: [], valueCol: 'CONT_PCT', source: 'segcont',
              primaryKey: 'ST_CD', subValueAliases: av },
    },
    [`sub_st_stk_${k}`]: {
      logical: `MTF_SUB_ST_STK_${d}`, dbTable: `SLV_MTF_SUB_ST_STK_${d}`,
      cols: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'STK_QTY', 'SNAP_DATE'],
      injectSnapDate: true, serverSearch: true, requiredCols: ['ST_CD'],
      // MAJ_CAT_CD is aliased here for the same reason as in CONT_KEY_MAP: an
      // unrecognised category header does not fail, it loads the column as NULL.
      aliases: { ST_CD: ['ST'], MAJ_CAT: ['MAJ_CAT_CD', 'MAJCAT', 'MAJCAT_CD'], SUB_VALUE: av,
                 STK_QTY: ['ST_OP_STK_Q', 'ST_STK_Q', 'STK_Q', 'OP_STK_Q', 'STOCK_QTY', 'QTY', '~STK'] },
    },
    [`sub_dc_stk_${k}`]: {
      logical: `MTF_SUB_DC_STK_${d}`, dbTable: `SLV_MTF_SUB_DC_STK_${d}`,
      cols: ['RDC_CD', 'MAJ_CAT', 'SUB_VALUE', 'DC_STK_Q', 'GRT_STK_Q', 'SNAP_DATE'],
      injectSnapDate: true, serverSearch: true, requiredCols: ['RDC_CD'],
      aliases: { RDC_CD: ['DC', 'RDC', 'DC_CD', 'GRT_CD', 'ST_CD'], SUB_VALUE: av,
                 MAJ_CAT: ['MAJ_CAT_CD', 'MAJCAT', 'MAJCAT_CD'],
                 DC_STK_Q: ['DC_STK', 'DC_STOCK_Q', 'DC_STK_QTY'], GRT_STK_Q: ['GRT_STK'] },
    },
    [`rev_sale_${k}`]: {
      logical: `MTF_REV_SALE_QTY_${d}_W`, dbTable: `SLV_MTF_REV_SALE_QTY_${d}`,
      output: true, storeWide: true,
      cols: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'SSN', 'RDC_CD', 'MONTH_YEAR', 'MONTH_DATE',
             'SALE_QTY', 'CONT_PCT', 'UPDATED_AT'],
      long: { baseTable: `SLV_MTF_REV_SALE_QTY_${d}_W`,
              keyCols: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'SSN'], attrCols: ['RDC_CD'],
              valueCol: 'SALE_QTY', slotGroups: [{ prefix: 'M', label: 'Sale Qty' }] },
    },
    [`rev_disp_${k}`]: {
      logical: `MTF_REV_DISP_QTY_${d}_W`, dbTable: `SLV_MTF_REV_DISP_QTY_${d}`,
      output: true, storeWide: true,
      cols: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'SSN', 'RDC_CD', 'MONTH_YEAR', 'MONTH_DATE',
             'DISP_QTY', 'CONT_PCT', 'REV_DISP_QTY', 'UPDATED_AT'],
      long: { baseTable: `SLV_MTF_REV_DISP_QTY_${d}_W`,
              keyCols: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'SSN'], attrCols: ['RDC_CD'],
              valueCol: 'REV_DISP_QTY',
              slotGroups: [{ prefix: 'M', label: 'Display Qty' }, { prefix: 'R', label: 'Revised Disp' }] },
    },
  });
}

/* GAC — Gen-Art x Colour (04-Nov-2026, db-scripts/541). Three families only — the store contribution
   upload and the two generated tables — each Colour's config with the names swapped, so upload, read,
   export and Generate behave exactly as Colour's. Not in DIMS: no RDC-level contribution, no sub-level
   stock, and none of the eight-level loops (sub-level compute, resets, dumps) see it. */
const GAC = 'GAC';
for (const fam of ['st_cont', 'rev_sale', 'rev_disp']) {
  const cfg = JSON.parse(JSON.stringify(TABLE_CFG[`${fam}_clr`]).replace(/_CLR\b/g, '_GAC').replace(/_CLR_W\b/g, '_GAC_W'));
  if (cfg.long && cfg.long.subValueAliases) cfg.long.subValueAliases = SUB_VALUE_ALIASES.GAC;
  TABLE_CFG[`${fam}_gac`] = cfg;
}

const NUM_PATTERN = /^(MONTH_ID|CAL_YEAR|CAL_MONTH|MONTH_SEQ|CM_\d+|STK_QTY|DC_STK_Q|GRT_STK_Q|W_GRT_STK_Q|CONT_PCT|BIN_CAP|BIN_CAP_DC_TEAM|AVG_DENSITY|ACC_DENSITY|DISP_QTY|SALE_QTY|GRT_PCT|COVER_DAYS|DEL_PEND_Q|REV_DISP_QTY)$/;
const DATE_COLS   = new Set(['MN_ST_DT', 'MN_END_DT', 'SNAP_DATE', 'OP_DATE', 'MONTH_DATE', 'FIRST_MONTH_DATE']);
const DISTINCT_CAP = 1000;

function cfg(slug) {
  const c = TABLE_CFG[slug];
  if (!c) { const e = new Error(`Unknown table: ${slug}`); e.status = 400; throw e; }
  return { slug, ...c, spec: promote.spec(c.logical) };
}

/* ============================================================================
   PARSERS — copied verbatim from the original
   ----------------------------------------------------------------------------
   Every one of these encodes a specific defeat. They are reproduced rather than
   rewritten, because a "cleaner" parser is a different parser and these files
   are supplied by the business monthly.
   ========================================================================== */
const HEADER_RENAMES = { RDC: 'RDC_CD', ST_OP_STK_Q: 'STK_QTY' };

function normaliseHeader(h) {
  const s = String(h || '')
    .replace(/[\n\r]+/g, ' ')
    .replace(/%/g, '')
    .trim()
    .replace(/[\s\-]+/g, '_')
    .replace(/_+/g, '_')
    .toUpperCase();
  return HEADER_RENAMES[s] || s;
}
const normaliseRowKeys = (row) => {
  const out = {};
  for (const [k, v] of Object.entries(row)) out[normaliseHeader(k)] = v;
  return out;
};

function applyAliases(rows, c) {
  if (!c.aliases) return rows;
  const entries = Object.entries(c.aliases);
  for (const row of rows) {
    let keys = null;
    for (const [target, sources] of entries) {
      if (row[target] != null && row[target] !== '') continue;
      for (const src of sources) {
        if (src[0] === '~') {
          const needle = src.slice(1);
          keys = keys || Object.keys(row);
          const k = keys.find(x => x !== target && x.includes(needle) && row[x] != null && row[x] !== '');
          if (k) { row[target] = row[k]; break; }
        } else if (row[src] != null && row[src] !== '') {
          row[target] = row[src]; break;
        }
      }
    }
  }
  return rows;
}

// When the header carries an explicit year ("AUG_2026"), that year is KEPT in `CM_YR`
// (slot -> year) so the unpivot can use the month the file actually names. Without it the
// year is re-derived from the slot index alone, which silently rewrites any window that
// does not start in JUN — an AUG-2026…JUL-2027 file has JUN-2027/JUL-2027 land in
// CM_0/CM_1 and come back out as JUN/JUL-2026. Mirrors transferInPlanMonth.js:467.
function remapFiscalMonths(row) {
  const out = {};
  let yrs = null;
  for (const [k, v] of Object.entries(row)) {
    const upper = String(k).trim().toUpperCase();
    // "JUN_2026" -> JUN + 2026, "JUN_26" -> JUN + 26, bare "JUN" -> JUN, no year
    const m = upper.match(/^([A-Z]{3})(?:_(\d{2,4}))?$/);
    const idx = m ? FISCAL_MONTHS.indexOf(m[1]) : -1;
    if (idx >= 0) {
      out[`CM_${idx}`] = v;
      if (m[2]) {
        const y = parseInt(m[2], 10);
        (yrs = yrs || {})[idx] = y < 100 ? y + 2000 : y;
      }
    } else out[k] = v;
  }
  if (yrs) out.CM_YR = yrs;
  return out;
}

// Resolve a header ROW to fiscal slots: { colIndex -> { slot, year? } }, or null when
// nothing resolves. Shared by parseGrtContribution and parseDelPend so the two cannot
// drift. `startCol` is the first data column (months begin there).
//
// Both parsers used to ignore the header row and write data column j straight to CM_j,
// so slot 0 was always JUN (FISCAL_MONTHS[0]) no matter what the file said — an AUG-start
// file loaded two months early on every row.
function monthSlotMap(rowArr, startCol) {
  if (!rowArr) return null;
  const map = {};
  for (let j = startCol; j < rowArr.length && j < startCol + 12; j++) {
    const cell = rowArr[j];
    if (cell == null || String(cell).trim() === '') continue;
    // resolveMonthHeader handles Date cells, "AUG-2026", "1-AUG-26" and Excel serials.
    const my = resolveMonthHeader(cell);
    if (my) {
      const [mon, yr] = my.monthYear.split('-');
      const slot = FISCAL_MONTHS.indexOf(mon);
      if (slot >= 0) { map[j] = { slot, year: parseInt(yr, 10) }; continue; }
    }
    // Bare month name, no year — the year comes from the fiscal-year selection.
    const bare = String(cell).trim().toUpperCase().match(/^([A-Z]{3})/);
    const slot = bare ? FISCAL_MONTHS.indexOf(bare[1]) : -1;
    if (slot >= 0) map[j] = { slot };
  }
  return Object.keys(map).length ? map : null;
}

// Unreadable month headers are REJECTED, not guessed: a positional fallback is what
// produced the silent JUN-start rows in the first place.
function monthHeaderError(label, rowArr, startCol) {
  const found = (rowArr || []).slice(startCol, startCol + 12)
    .map(c => (c instanceof Date ? c.toISOString().slice(0, 10) : String(c ?? '')));
  return Object.assign(
    new Error(`Could not read the month columns of ${label}. Found headers: ` +
              `[${found.map(s => `"${s}"`).join(', ')}]. ` +
              `Expected month names or dates (e.g. "AUG-2026" or "AUG").`),
    { status: 400 });
}

function roundLocalMidnight(d) {
  const shifted = d.getTime() - d.getTimezoneOffset() * 60000;
  const rounded = Math.round(shifted / 86400000) * 86400000;
  const u = new Date(rounded);
  return new Date(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate());
}
/* ── Fast tabular parsing ────────────────────────────────────────────────────
   XLSX.read + sheet_to_json materialises one JS object per row and each .map()
   allocates a whole new array on top. Measured on a 50,000-row sheet:

       sheet_to_json + maps   1,689 ms
       xlsxToCsvStream          370 ms      (4.6x)

   and the gap widens with size because the streaming writer keeps heap flat while
   sheet_to_json grows with the row count — a 3.5 M-row .xlsb was measured holding
   2.9 GB in this process. Projected to 3.5 M rows: ~118 s versus ~26 s.

   WHEN THE FAST PATH IS SAFE, AND WHY IT IS GATED. Going through CSV turns every
   cell into a string, so a Date cell arrives as the raw Excel serial (45874) and
   normalizeExcelDates — which only rounds values that are `instanceof Date` —
   would not touch it. A SNAP_DATE column would silently load as a number. So the
   fast path is used ONLY for configs with no date handling at all. The tables that
   are actually slow (sale_qty, disp_qty: store x category x month numbers) qualify;
   the date-bearing ones keep the in-memory reader.

   .XLSB CANNOT USE THIS. It is BIFF12, a binary format, not the OOXML zip that
   xlsxToCsvStream walks — the same reason sfGandolaUpload keeps an in-Node path
   that "owns ... .xlsb". A .xlsb still goes through XLSX.read. */
const csvParserFast = require('csv-parser');
const { createContValidator, validationSummary } = require('../../utils/contValidation');
const { xlsxToCsvStream, xlsxWorksheets } = require('../../utils/xlsxToCsv');

/** True when going via CSV cannot change a value's meaning for this table. */
function fastParseSafe(c, ext) {
  if (ext !== 'xlsx') return false;              // .xlsb is binary; .csv is already flat
  if (c.customParser || c.mapDateColsToPos) return false;
  /* injectSnapDate USED to be refused here: a date cell arrives from the streaming
     reader as an Excel serial and parseFlexibleDate had no branch for one, so
     new Date('46235') gave the year 046234 - absurd rather than failed. It converts
     serials now, so these 18 tables (store_stock, dc_stock and every sub_st_stk_* /
     sub_dc_stk_*) stream like the rest. */
  return true;
}

const MON3_UP = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN',
                'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/* A month header that Excel stored as a DATE, put back into the "MMM-YY" text the
   rest of this file already understands.

   THIS IS THE PRICE OF STREAMING. XLSX.utils.sheet_to_json returns a date cell's
   FORMATTED text, so a header displayed as "Jun-26" arrives as the string
   "Jun-26". Walking the sheet XML instead gives the underlying value — an ISO
   timestamp or a serial number — because formatting lives in a different part of
   the workbook that a streaming reader never sees. Left alone, normaliseHeader
   turned "2026-06-01T00:00:00.000Z" into "2026_06_01T00_00_00_000Z",
   remapFiscalMonths matched no month, and the upload failed with "No month
   columns found" — on the page's own sample file.

   Both encodings are handled. The ISO form is parsed from the STRING, not through
   `new Date`, so a UTC-midnight header cannot slip to the previous month in a
   timezone behind UTC. The serial form uses the 1899-12-30 epoch, which is the
   offset that makes Excel's 1900 leap-year bug come out right. */
function monthHeaderFromDate(h) {
  const iso = /^(\d{4})-(\d{2})-\d{2}T/.exec(h);
  if (iso) return `${MON3_UP[+iso[2] - 1]}-${iso[1].slice(2)}`;
  // A bare number in a header position is an Excel date serial, never a quantity.
  if (/^\d{5}(\.\d+)?$/.test(h)) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(+h) * 86400000);
    return `${MON3_UP[d.getUTCMonth()]}-${String(d.getUTCFullYear()).slice(2)}`;
  }
  return h;
}

/** Stream a CSV file into row objects keyed by its header row. */
function streamCsvToRows(csvPath, onRow) {
  return new Promise((resolve, reject) => {
    const rows = [];
    fs.createReadStream(csvPath)
      .pipe(csvParserFast({ mapHeaders: ({ header }) => monthHeaderFromDate(header.trim()) }))
      .on('data', r => { rows.push(onRow ? onRow(r) : r); })
      .on('end', () => resolve(rows))
      .on('error', reject);
  });
}

function normalizeExcelDates(row) {
  for (const k in row) if (row[k] instanceof Date) row[k] = roundLocalMidnight(row[k]);
  return row;
}
function toYMD(v) {
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d)) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const toNum = v => { const n = parseFloat(v); return isNaN(n) ? null : n; };
const toInt = v => { const n = parseInt(v, 10); return isNaN(n) ? null : n; };

const MONTH_ABBR = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
                     jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function parseFlexibleDate(raw) {
  if (raw == null || raw === '') return null;
  if (raw instanceof Date) return isNaN(raw) ? null : raw;
  const s = String(raw).trim();
  if (!s) return null;
  const mk = (y, mo, d) => { const dt = new Date(y < 100 ? 2000 + y : y, mo - 1, d); return isNaN(dt) ? null : dt; };
  let m;
  if ((m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/))) return mk(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[-/\s]([A-Za-z]{3,})[-/\s](\d{2,4})/))) {
    const mo = MONTH_ABBR[m[2].slice(0, 3).toLowerCase()];
    if (mo != null) return mk(+m[3], mo + 1, +m[1]);
  }
  if ((m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})/))) return mk(+m[3], +m[2], +m[1]);
    /* A bare 5-digit number in a DATE column is an Excel SERIAL, never a date string.
       This is what the streaming reader yields for a date CELL: formatting lives in a
       different part of the workbook, so walking the sheet XML gives 46235 where
       sheet_to_json gave a Date. Without this branch it fell through to new Date(s)
       below, which does NOT fail - new Date('46235') is the year 046234, a date 44,000
       years out, written silently into SNAP_DATE. That is exactly why fastParseSafe
       refused to stream an injectSnapDate table.

       Same 1899-12-30 epoch as monthHeaderFromDate: the offset that makes Excel's 1900
       leap-year bug come out right. FIVE digits only - a bare 4-digit number in a date
       column is far more likely a year than a 1927 serial. */
    if (/^\d{5}(\.\d+)?$/.test(s)) {
      /* FLOOR, not round. A date cell often carries a time fraction - a timezone-
         shifted midnight comes through as 46255.2293 - and ROUNDING a cell timed after
         midday moves it to the NEXT DAY: 46255.625 (15:00 on the 21st) rounds to 46256,
         the 22nd. Flooring gives the calendar day Excel itself displays, cross-checked
         against SheetJS reading that same cell as 2026-08-21. */
      const utc = new Date(Date.UTC(1899, 11, 30) + Math.floor(+s) * 86400000);
      if (isNaN(utc)) return null;
      /* Rebuilt as LOCAL midnight so this branch matches mk() above. Every string form
         returns a local-midnight Date and toYMD reads it with LOCAL getters, so handing
         back a UTC-midnight Date would render the previous day in any zone behind UTC.
         It happens to be safe here - the service pins TZ to Asia/Kolkata - but relying
         on that would make one branch of one function quietly timezone-dependent. */
      return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
    }
  const d = new Date(s);
  return isNaN(d) ? null : d;
}

/** Resolve a month header. Accepts APR_2026 / APR-2026 and Excel date serials. */
function resolveMonthYear(rawHeader) {
  const h = String(rawHeader || '').trim().toUpperCase();
  const iso = (yr, mon) => `${yr}-${String(mon).padStart(2, '0')}-01`;
  let m = h.match(/^([A-Z]{3})[_\-/](\d{2,4})$/);
  if (m && MONTH_TO_NUM[m[1]]) {
    let yr = parseInt(m[2], 10);
    if (yr < 100) yr += 2000;
    return { monthYear: `${m[1]}-${yr}`, monthDate: iso(yr, MONTH_TO_NUM[m[1]]) };
  }
  const serial = Number(h);
  if (Number.isFinite(serial) && serial >= 1 && serial <= 99999) {
    const d = new Date((serial - 25569) * 86400000);
    return { monthYear: `${NUM_TO_MONTH[d.getUTCMonth()]}-${d.getUTCFullYear()}`,
             monthDate: iso(d.getUTCFullYear(), d.getUTCMonth() + 1) };
  }
  return null;
}

/** Contribution-workbook month header: a real Date cell, or "1-JUN-26". */
function resolveMonthHeader(h) {
  if (h instanceof Date && !isNaN(h)) {
    const d = roundLocalMidnight(h);
    return { monthYear: `${NUM_TO_MONTH[d.getMonth()]}-${d.getFullYear()}`,
             monthDate: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01` };
  }
  const s = String(h == null ? '' : h).trim().toUpperCase();
  const m = s.match(/(?:\d{1,2}[_\-/\s])?([A-Z]{3})[_\-/\s](\d{2,4})/);
  if (m && MONTH_TO_NUM[m[1]]) {
    let yr = parseInt(m[2], 10); if (yr < 100) yr += 2000;
    return { monthYear: `${m[1]}-${yr}`, monthDate: `${yr}-${String(MONTH_TO_NUM[m[1]]).padStart(2, '0')}-01` };
  }
  const serial = Number(s);
  if (Number.isFinite(serial) && serial >= 1000 && serial <= 99999) {
    const d = new Date(Math.round((serial - 25569) * 86400000));
    return { monthYear: `${NUM_TO_MONTH[d.getUTCMonth()]}-${d.getUTCFullYear()}`,
             monthDate: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01` };
  }
  return null;
}

/* ── Contribution-sheet column classification, shared by both readers ─────────
   The two parsers below (in-memory for .xlsb, streaming for .xlsx) MUST agree on
   what each header means, so the map and the classifier live here once.

   MAJ_CAT_CD is the real CONT extract's category header. It was absent, so every
   row of every one of those files failed the `!base.MAJ_CAT` test and the upload
   came back "No contribution rows found" — a header miss that reads as an empty
   file. See ref_aks_upload_header_drop_nulls_column for the same class of bug. */
const CONT_KEY_MAP = {
  RDC_CD: 'RDC_CD', RDC: 'RDC_CD', RDC_NM: 'RDC_NM',
  ST_CD: 'ST_CD', ST: 'ST_CD', STORE: 'ST_CD', STORE_CD: 'ST_CD', ST_NM: 'ST_NM', STORE_NM: 'ST_NM',
  SEG: 'SEG', DIV: 'DIV', SUB_DIV: 'SUB_DIV',
  MAJCAT: 'MAJ_CAT', MAJ_CAT: 'MAJ_CAT', MAJ_CAT_CD: 'MAJ_CAT', MAJCAT_CD: 'MAJ_CAT',
  SSN: 'SSN',
};

/* A PERIOD-LESS contribution column. normaliseHeader has already stripped '%',
   so "CONT%" arrives as CONT. A file carrying one of these AND no dated month
   column is flat: the single % is the contribution for every month. */
const CONT_VALUE_HEADERS = new Set(['CONT', 'CONT_PCT', 'CONTRI', 'CONTRIB', 'CONTRIBUTION']);

/** Header row -> per-column roles, plus whether the file is flat or month-wise. */
function classifyContCols(headers, subValueAliases) {
  const keyMap = { ...CONT_KEY_MAP };
  for (const a of (subValueAliases && subValueAliases.length ? subValueAliases : ['RNG_SEG', 'RNG'])) {
    keyMap[normaliseHeader(a)] = 'SUB_VALUE';
  }
  const gac = !!(subValueAliases && subValueAliases.includes(GAC_MARK));
  if (gac) {
    for (const a of GAC_GA_HEADERS) keyMap[normaliseHeader(a)] = '_GA';
    for (const a of GAC_CLR_HEADERS) keyMap[normaliseHeader(a)] = '_CLR';
  }
  const cols = (headers || []).map((h) => {
    /* Key columns are matched BEFORE month headers. resolveMonthHeader accepts a
       bare 4-digit-ish number as an Excel serial, and a sub-value column such as
       M_VND_CD holds vendor codes — but its HEADER is a name, so the only real
       risk is a key whose header itself looks like a date. Checking the map first
       makes that impossible. */
    const nh = normaliseHeader(h);
    if (keyMap[nh]) return { type: 'attr', target: keyMap[nh] };
    if (CONT_VALUE_HEADERS.has(nh)) return { type: 'cont' };
    const mh = resolveMonthHeader(h);
    if (mh) return { type: 'month', ...mh };
    return { type: 'ignore' };
  });
  return {
    cols,
    hasMonths: cols.some(c => c.type === 'month'),
    hasCont: cols.some(c => c.type === 'cont'),
    /* GAC: the key is made of the gen-art (+ colour) columns — SUB_VALUE counts as mapped */
    gacParts: gac && cols.some(c => c.type === 'attr' && c.target === '_GA'),
  };
}

/* The 12-month window a period-less file is written into: JUN of `fyYear`, the
   fiscal year the page has selected. The monthly module's year starts in JUNE,
   not April (see the FISCAL_MONTHS note at the top) — anchoring at April would
   shift every slot by two. */
const flatAnchorFor = (fyYear) => {
  const y = parseInt(fyYear, 10);
  return `${(y > 2000 ? y : getCurrentFyYear())}-06-01`;
};

/** Contribution workbook -> long records (in-memory reader; .xlsb and fallback). */
function parseSegContLong(ws, subValueAliases, opts = {}) {
  const primaryKey = opts.primaryKey === 'ST_CD' ? 'ST_CD' : 'RDC_CD';
  const raw = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null });
  if (raw.length < 2) return [];
  const { cols, hasMonths, hasCont } = classifyContCols(raw[0] || [], subValueAliases);

  /* FLAT files fan out to 12 records here rather than 12 slots, because this
     reader's contract is long records that recordsToWide folds back. That is
     ~12x the intermediate objects, which is only affordable because this path
     is capped: .xlsx of any size streams (see the upload route) and .xlsb is
     refused above 8 MB. The streaming reader writes slots directly. */
  const flat = !hasMonths && hasCont;
  const months = flat
    ? Array.from({ length: 12 }, (_, i) => {
        const d = new Date(`${opts.flatAnchor || flatAnchorFor(null)}T00:00:00`);
        d.setMonth(d.getMonth() + i);
        return { monthYear: `${NUM_TO_MONTH[d.getMonth()]}-${d.getFullYear()}`,
                 monthDate: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01` };
      })
    : null;

  const records = [];
  for (let i = 1; i < raw.length; i++) {
    const arr = raw[i];
    if (!arr) continue;
    const base = {};
    cols.forEach((c, j) => { if (c.type === 'attr') base[c.target] = arr[j] == null ? null : String(arr[j]).trim(); });
    /* The sheet row this came from, so recordsToWide can hand the validator a cell
       reference. sheet_to_json({header:1}) keeps one array per row of the range, so
       the index IS the row (+1 for the header). recordsToWide never copies it into a
       wide row - it builds those from keyCols/attrCols by name. */
    base._ROW = i + 1;
    if (subValueAliases && subValueAliases.includes(GAC_MARK)) composeGac(base);
    if (base.SUB_VALUE != null) base.SUB_VALUE = subIn(base.SUB_VALUE) || null;
    if (!base[primaryKey] || !base.MAJ_CAT || !base.SUB_VALUE) continue;
    base.SSN = base.SSN || '';
    if (flat) {
      let num = null;
      for (let j = 0; j < cols.length && num == null; j++) {
        if (cols[j].type !== 'cont') continue;
        const v = arr[j];
        if (v == null || v === '') continue;
        const n = parseFloat(v);
        if (!isNaN(n)) num = n;
      }
      if (num == null) continue;
      for (const m of months) {
        records.push({ ...base, MONTH_YEAR: m.monthYear, MONTH_DATE: m.monthDate, CONT_PCT: num });
      }
      continue;
    }
    for (let j = 0; j < cols.length; j++) {
      const c = cols[j];
      if (c.type !== 'month') continue;
      const v = arr[j];
      if (v == null || v === '') continue;
      const num = parseFloat(v);
      if (isNaN(num)) continue;
      records.push({ ...base, MONTH_YEAR: c.monthYear, MONTH_DATE: c.monthDate, CONT_PCT: num });
    }
  }
  return records;
}

/* Stream a WIDE contribution sheet straight into the WIDE row shape.

   Replaces the read-whole-workbook path for .xlsx, and it is not a speed tweak —
   it is the only way a real file of this size can be read at all. MEASURED on the
   client's ST-MAJ-SEG CONT% sheet (970,614 rows):

     .xlsb  through XLSX.read      >23 min of CPU, 2.2 GB heap, never finished
     .xlsx  through XLSX.read      SILENTLY returns an EMPTY sheet
     .xlsx  through this path      18.9 s, 9 MB heap

   The middle one is the dangerous case. That workbook's xl/worksheets/sheet1.xml is
   652,962,179 bytes, and SheetJS materialises the sheet XML as ONE STRING — above
   Node's ~512 MB maximum string length. It does not throw; it hands back a sheet
   with no '!ref' and no cells, which upstream reads as "no contribution rows found".
   A file that is fine everywhere else looks empty.

   IT ALSO DROPS THE LONG INTERMEDIATE. The old path went wide file -> long records
   -> wide rows: parseSegContLong exploded every row into one record per month, and
   recordsToWide folded them back. For this file that is ~11.6 M intermediate objects
   to end up at 970 k rows in the same shape the file already had. The sheet is wide
   and the target table is wide, so this maps month COLUMNS to slots directly and
   never builds the long form.

   Everything else is deliberately identical to recordsToWide: the anchor is the
   earliest month, slots are months-from-anchor, a repeated (key, month) is
   COLLAPSED to the last value read, and out-of-window months are counted rather
   than silently dropped. */
/* `xlsxSheetCount` lived here to decide whether the streamer could be used: it
   walked sheet1.xml only, so a multi-sheet workbook had to go elsewhere. Every
   .xlsx now streams every sheet (xlsxWorksheets + the sheetPath option), so the
   count decides nothing and the helper is gone. Nothing else read it. */

/** The first CSV line, read without pulling the rest of the file into memory. */
function readCsvHeaderLine(csvPath) {
  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(csvPath, { encoding: 'utf8' });
    let buf = '';
    stream.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl !== -1 || buf.length > (1 << 20)) {
        stream.destroy();
        resolve(nl === -1 ? buf : buf.slice(0, nl));
      }
    });
    stream.on('end', () => resolve(buf));
    stream.on('error', reject);
  });
}

/* Split one CSV header line the way csv-parser would. Only the HEADER is parsed
   this way - one short line, so a quote-aware split is cheaper than standing a
   parser up per file just to look at its first record. */
function splitCsvLine(line) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else if (ch !== '\r') cur += ch;
  }
  out.push(cur);
  return out;
}

/* `csvPaths` is a LIST - one CSV per worksheet - and every sheet folds into the
   SAME map, so a workbook split across tabs (SZ x2, FABRIC2 x2, VND x3) lands as
   one set of rows. Each sheet classifies its own header, so the tabs need not
   share a column order.

   TWO SHAPES ARE ACCEPTED, decided from the headers:
     month-wise  12 dated month columns -> each column is its own slot
     flat        one CONT column and no dated column -> that single % is written
                 into ALL TWELVE slots (the real CONT extract is period-less)

   THE ANCHOR IS GLOBAL. It used to be taken from the first (and only) sheet's
   header before any row was read; with several sheets, a later sheet starting an
   earlier month would have left every earlier sheet's slots numbered against the
   wrong origin. So the header of every CSV is read first - one line each - and
   the earliest month across all of them is the origin for all of them. A flat
   file has no month to read, so its anchor is the selected fiscal year's June. */
async function segContWideFromCsv(csvPaths, lc, opts = {}) {
  const paths = Array.isArray(csvPaths) ? csvPaths : [csvPaths];
  const primaryKey = opts.primaryKey === 'ST_CD' ? 'ST_CD' : 'RDC_CD';
  const keyCols = lc.keyCols;
  const attrCols = lc.attrCols || [];
  /* utils/contValidation.js. When present the CSVs were written with
     { rowNumbers: true }, so field 0 of every line is the sheet's OWN row number and
     an error can name the cell. classifyContCols sees that field as a header of "1"
     and types it 'ignore', which keeps every other column at the index it already
     had - so only the all-blank test below has to know about it. */
  const V = opts.validator || null;
  const sheetNames = opts.sheetNames || [];
  const startIx = V ? 1 : 0;
  const aliases = (lc.subValueAliases && lc.subValueAliases.length)
    ? lc.subValueAliases : ['RNG_SEG', 'RNG'];

  /* Column classification comes from the header row, so it happens ONCE per sheet
     rather than per row. headers:false gives positional arrays - the same shape
     parseSegContLong indexed into, which is what keeps the two comparable.

     resolveMonthHeader already understands the Excel SERIAL a streaming reader sees
     (46235 -> AUG-2026): formatting lives elsewhere in the workbook, so walking the
     sheet XML yields the underlying number where sheet_to_json yielded "Aug-26". */
  const perFile = [];
  let anchorIso = null;
  let anyMonths = false;
  let anyCont = false;
  for (const p of paths) {
    const line = await readCsvHeaderLine(p);
    if (!line || !line.trim()) { perFile.push(null); continue; }
    const cls = classifyContCols(splitCsvLine(line), aliases);
    perFile.push(cls);
    anyMonths = anyMonths || cls.hasMonths;
    anyCont = anyCont || cls.hasCont;
    for (const c of cls.cols) {
      if (c.type === 'month' && (!anchorIso || c.monthDate < anchorIso)) anchorIso = c.monthDate;
    }
  }
  if (!perFile.some(Boolean)) throw new Error('The file has no header row.');
  if (!anyMonths && !anyCont) {
    throw new Error('No contribution values found. Expected either a CONT column '
      + '(one % per store x category x sub-value) or 12 dated month columns '
      + '(e.g. 1-JUN-26 ... 31-MAY-27) beside the key columns.');
  }

  const flat = !anyMonths;
  if (flat) anchorIso = opts.flatAnchor || flatAnchorFor(null);
  const anchorDate = new Date(`${anchorIso}T00:00:00`);
  const slotOf = (monthDate) => {
    const d = new Date(`${monthDate}T00:00:00`);
    return (d.getFullYear() - anchorDate.getFullYear()) * 12 + (d.getMonth() - anchorDate.getMonth());
  };

  if (V) {
    // Slot -> header text, for the "…add up to 1.0116 in NOV-2026" message.
    const labels = [];
    for (const cls of perFile) {
      if (!cls) continue;
      for (const c of cls.cols) {
        if (c.type !== 'month') continue;
        const sl = slotOf(c.monthDate);
        if (sl >= 0 && sl <= 11) labels[sl] = c.monthYear;
      }
    }
    if (flat) {
      for (let i = 0; i < 12; i++) {
        const d = new Date(anchorDate); d.setMonth(d.getMonth() + i);
        labels[i] = `${NUM_TO_MONTH[d.getMonth()]}-${d.getFullYear()}`;
      }
    }
    V.headerMonths(labels);
    for (let f = 0; f < paths.length; f++) {
      const cls = perFile[f];
      if (!cls) continue;
      const missing = keyCols.filter(c => c !== 'SSN' && !(c === 'SUB_VALUE' && cls.gacParts)
        && !cls.cols.some(x => x.type === 'attr' && x.target === c));
      if (missing.length) {
        V.headerIssue('NO_KEY_COLUMN', sheetNames[f] || null,
          `No column maps to ${missing.join(', ')}.`, missing.join(' + '));
      }
      for (const c of cls.cols) {
        if (c.type !== 'month') continue;
        const sl = slotOf(c.monthDate);
        if (sl < 0 || sl > 11) V.monthOutOfWindow(sheetNames[f] || null, c.monthYear, c.monthYear, anchorIso.slice(0, 7));
      }
    }
  }

  const map = new Map();
  const monthsSeen = new Set();
  let outOfWindow = 0;
  /* A row with SOME key columns filled and others not — a real defect worth
     reporting. Counted SEPARATELY from `blank`, which is an entirely empty row.
     Excel sheet ranges run past the data (ST_MAJ_CAT_FAB_MAIN_MVGR_1_PLAN's range
     is 1,047,258 rows for 910,158 of data), so lumping the two together reports
     "137,100 rows skipped (missing key)" on a file that lost nothing — and buries
     a genuine partial-key problem in that noise. */
  let skipped = 0;
  let blank = 0;
  /* A key whose slot ALREADY held a value. The row grain is
     (ST_CD, MAJ_CAT, SUB_VALUE, month) — the DB key — so a repeat has to collapse
     to ONE value, and the last one read wins.

     IT USED TO SUM, AND THAT WAS WRONG. A contribution column is a share of 1.00
     within a store x category x month, so adding repeats does not combine them, it
     multiplies the plan: TRF & PUR ST-MAJ-SEG CONT%-V1.xlsx is the same 380,608-key
     list stacked FOUR times (765,413 rows), and every 100% segment loaded as 400%.
     Each stacked block is internally consistent (its segments sum to 1.00), so
     taking the last block whole keeps that invariant; summing broke it for all
     87,616 repeated keys. Still COUNTED and reported per upload, because a file
     that repeats its keys is worth knowing about even when the load is right —
     including the legitimate case this counter was written for, ST_MAJ CAT_SZ_PLAN
     .xlsx, where 998 keys appear in both gender sheets (those now take the second
     sheet's value rather than the two added together). */
  let dupValues = 0;

  // A flat file covers the whole window by construction, so the "months" the
  // upload reports is 12 - not 1, which is what counting real columns would give.
  if (flat) {
    for (let i = 0; i < 12; i++) {
      const d = new Date(anchorDate);
      d.setMonth(d.getMonth() + i);
      monthsSeen.add(`${NUM_TO_MONTH[d.getMonth()]}-${d.getFullYear()}`);
    }
  }

  for (let f = 0; f < paths.length; f++) {
    const cls = perFile[f];
    if (!cls) continue;
    const cols = cls.cols;
    if (opts.onSheet) opts.onSheet(f, paths.length);
    let first = true;

    await new Promise((resolve, reject) => {
      fs.createReadStream(paths[f])
        .pipe(csvParserFast({ headers: false }))
        .on('data', (rec) => {
          if (first) { first = false; return; }        // the header line, already classified
          const arr = Object.values(rec);
          const sheetNm = sheetNames[f] || null;
          const xlRow = V ? (Number(arr[0]) || null) : null;
          const base = {};
          for (let j = startIx; j < cols.length; j++) {
            if (cols[j].type === 'attr') {
              const v = arr[j];
              base[cols[j].target] = v == null || v === '' ? null : String(v).trim();
            }
          }
          if (aliases.includes(GAC_MARK)) composeGac(base);
          if (base.SUB_VALUE != null) base.SUB_VALUE = subIn(base.SUB_VALUE) || null;
          if (!base[primaryKey] || !base.MAJ_CAT || !base.SUB_VALUE) {
            // Empty right across, including the value columns -> trailing sheet range.
            let anyCell = false;
            for (let i = startIx; i < arr.length && !anyCell; i++) {
              if (arr[i] != null && String(arr[i]).trim() !== '') anyCell = true;
            }
            if (!anyCell) blank++;
            else {
              skipped++;
              if (V) V.partialKey(sheetNm, xlRow, base, keyCols.filter(c => c !== 'SSN' && !base[c]));
            }
            return;
          }
          base.SSN = base.SSN || '';

          const kv = keyCols.map(k => (k === 'SSN' ? ssnIn(base[k]) : String(base[k] ?? '').trim()));
          const key = kv.join(' ');
          let row = map.get(key);
          if (!row) {
            row = { FIRST_MONTH_DATE: anchorIso, UPDATED_AT: new Date() };
            keyCols.forEach((k, i) => { row[k] = kv[i]; });
            for (const a of attrCols) row[a] = base[a] ?? null;
            map.set(key, row);
          }
          /* startRow / cell / endRow, in that order: the duplicate verdict needs every
             month of the row before it can say whether the repeat contradicts the
             original or merely restates it. */
          if (V) V.startRow(sheetNm, xlRow, base, key);
          if (flat) {
            let num = null, rawCont = null;
            for (let j = startIx; j < cols.length && num == null; j++) {
              if (cols[j].type !== 'cont') continue;
              const raw = arr[j];
              if (raw == null || raw === '') continue;
              rawCont = raw;
              const n = parseFloat(raw);
              if (!isNaN(n)) num = n;
            }
            if (V) V.cell(sheetNm, xlRow, key, 'CONT', rawCont, parseFloat(rawCont), row.M0);
            if (num == null) { if (V) V.endRow(); return; }
            // Same % in every month, and a repeated key OVERWRITES — for the same
            // reason the month-wise branch overwrites: the grain is one value per
            // (key, month), so the last row read is the row.
            if (row.M0 !== undefined) dupValues++;
            for (let i = 0; i < 12; i++) row[`M${i}`] = num;
            if (V) V.endRow();
            return;
          }
          for (let j = startIx; j < cols.length; j++) {
            const c = cols[j];
            if (c.type !== 'month') continue;
            const raw = arr[j];
            const slot = slotOf(c.monthDate);
            if (slot < 0 || slot > 11) { if (raw != null && raw !== '') outOfWindow++; continue; }
            if (V) V.cell(sheetNm, xlRow, key, c.monthYear, raw, parseFloat(raw), row[`M${slot}`]);
            if (raw == null || raw === '') continue;
            const num = parseFloat(raw);
            if (isNaN(num)) continue;
            monthsSeen.add(c.monthYear);
            if (row[`M${slot}`] !== undefined) dupValues++;
            row[`M${slot}`] = num;
          }
          if (V) V.endRow();
        })
        .on('end', resolve)
        .on('error', reject);
    });
  }

  return {
    rows: [...map.values()],
    anchor: anchorIso,
    outOfWindow,
    months: monthsSeen.size,
    skipped,
    blank,
    flat,
    dupValues,
  };
}

/** GRT-CONS%.xlsx: row 0 offset headers, row 1 labels, rows 2+ data.
    The label row is READ (row 1, falling back to row 0 — some files carry the months on
    the top row), so the months land where the file names them, not at a fixed JUN. */
function parseGrtContribution(ws) {
  const raw = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null });
  // Data starts on the row AFTER the one the months were found on. It used to
  // start at row 3 regardless, so a file with a single header row (months on
  // row 1) silently lost its first season — "A" on TRF & PUR GRT CONS%.xlsb
  // (2026-10-09): every upload loaded six of its seven seasons.
  const row1Map = monthSlotMap(raw[1], 1);
  const colMap = row1Map || monthSlotMap(raw[0], 1);
  if (!colMap) throw monthHeaderError('GRT-CONS%.xlsx', raw[1] || raw[0], 1);
  const firstData = row1Map ? 2 : 1;

  const result = [];
  for (let i = firstData; i < raw.length; i++) {
    const rowArr = raw[i];
    if (!rowArr || !rowArr[0]) continue;
    const ssn = String(rowArr[0]).trim();
    if (!ssn) continue;
    const row = { SSN: ssn };
    let yrs = null;
    for (const [j, { slot, year }] of Object.entries(colMap)) {
      const val = rowArr[Number(j)];
      row[`CM_${slot}`] = val != null ? (parseFloat(val) || 0) : 0;
      if (year != null) (yrs = yrs || {})[slot] = year;
    }
    if (yrs) row.CM_YR = yrs;   // same contract remapFiscalMonths sets, unpivotCmRows reads
    result.push(row);
  }
  return result;
}

/** PO-Q.xlsx: col 0 RDC, col 1 MAJ-CAT, cols 2..13 the 12 months.
    The header row IS read now. It used to be ignored "so date-column headers cannot
    interfere", but PO-Q carries real DATE columns — they are resolvable, and skipping
    them is exactly what pinned the first month to JUN. */
function parseDelPend(ws) {
  const raw = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null });
  if (raw.length < 2) return [];
  const colMap = monthSlotMap(raw[0], 2);
  if (!colMap) throw monthHeaderError('PO-Q.xlsx', raw[0], 2);

  const result = [];
  for (let i = 1; i < raw.length; i++) {
    const rowArr = raw[i];
    if (!rowArr || !rowArr[0]) continue;
    const row = { RDC_CD: String(rowArr[0] ?? '').trim(), MAJ_CAT: String(rowArr[1] ?? '').trim() };
    let yrs = null;
    for (const [j, { slot, year }] of Object.entries(colMap)) {
      const val = rowArr[Number(j)];
      row[`CM_${slot}`] = val != null ? (parseFloat(val) || 0) : 0;
      if (year != null) (yrs = yrs || {})[slot] = year;
    }
    if (yrs) row.CM_YR = yrs;
    if (row.RDC_CD) result.push(row);
  }
  return result;
}

/** Header-style wide rows (ST_CD, MAJ_CAT, MMM-YYYY columns) -> long records. */
function unpivotDispRows(rows) {
  const idCols = new Set(['ST_CD', 'MAJ_CAT', 'ST_NM', 'MAJ_CAT_CD']);
  const sample = rows[0] || {};
  const monthCols = Object.keys(sample)
    .filter(k => !idCols.has(k))
    .map(k => ({ key: k, my: resolveMonthYear(k) }))
    .filter(c => c.my);
  const records = [];
  for (const r of rows) {
    const st = String(r.ST_CD ?? '').trim();
    const mc = String(r.MAJ_CAT ?? '').trim();
    if (!st || !mc) continue;
    for (const c of monthCols) {
      const v = r[c.key];
      if (v == null || v === '') continue;
      const num = parseFloat(v);
      if (isNaN(num)) continue;
      records.push({ ST_CD: st, MAJ_CAT: mc, MONTH_YEAR: c.my.monthYear,
                     MONTH_DATE: c.my.monthDate, DISP_QTY: num });
    }
  }
  return { records, monthCount: monthCols.length };
}

/** CM_0..CM_11 wide rows -> long records for one fiscal year (JUN = slot 0). */
function unpivotCmRows(rows, lc, fy) {
  const { keyCols, attrCols = [], valueCol, snapDate } = lc;
  const isoToday = toYMD(new Date());
  const records = [];
  for (const r of rows) {
    if (keyCols.some(k => String(r[k] ?? '').trim() === '')) continue;
    for (let n = 0; n < 12; n++) {
      const v = r[`CM_${n}`];
      if (v == null || v === '') continue;
      const num = parseFloat(v);
      if (isNaN(num)) continue;
      const mon = MONTH_TO_NUM[FISCAL_MONTHS[n]];
      // Year from CM_YR when the file's header carried one, so a window that does not
      // start in JUN keeps the months it actually names. Yearless headers ("JUN", "JUL")
      // fall back to the fiscal derivation. Mirrors transferInPlanMonth.js:716.
      const yr  = r.CM_YR?.[n] ?? (n <= 6 ? fy : fy + 1);
      const rec = {
        MONTH_YEAR: `${FISCAL_MONTHS[n]}-${yr}`,
        MONTH_DATE: `${yr}-${String(mon).padStart(2, '0')}-01`,
        [valueCol]: num,
      };
      for (const k of keyCols)  rec[k] = String(r[k] ?? '').trim();
      for (const a of attrCols) rec[a] = (r[a] == null ? null : r[a]);
      if (snapDate) rec.SNAP_DATE = (r.SNAP_DATE instanceof Date) ? toYMD(r.SNAP_DATE) : isoToday;
      records.push(rec);
    }
  }
  return records;
}

/** Fiscal year (starts JUN): JUN..DEC belong to fy=year, JAN..MAY to fy=year-1. */
function getCurrentFyYear() {
  const now = new Date();
  return now.getMonth() >= 5 ? now.getFullYear() : now.getFullYear() - 1;
}
function deriveFyYearFromMonthHeaders(headers) {
  for (const h of headers || []) {
    const m = String(h).trim().toUpperCase().match(/^([A-Z]{3})_(\d{2,4})$/);
    if (!m) continue;
    const idx = FISCAL_MONTHS.indexOf(m[1]);
    if (idx < 0) continue;
    let yr = parseInt(m[2], 10);
    if (yr < 100) yr += 2000;
    return idx <= 6 ? yr : yr - 1;
  }
  return null;
}

/** Shared workbook parser, used by /upload and /import-prdata. Verbatim. */
function parseWorkbook(ws, c) {
  let rows;
  if (c.customParser === 'grt')   rows = parseGrtContribution(ws);
  else if (c.mapDateColsToPos)    rows = parseDelPend(ws);
  else {
    rows = XLSX.utils.sheet_to_json(ws, { defval: null })
      .map(normaliseRowKeys).map(normalizeExcelDates);
    if (c.mapFiscalMonths) rows = rows.map(remapFiscalMonths);
  }
  if (c.aliases) applyAliases(rows, c);
  if (c.injectSnapDate) {
    const today = new Date();
    rows = rows.map(r => ({ ...r, SNAP_DATE: r.SNAP_DATE || today }));
  }
  return rows;
}

function coerceForLoad(col, raw) {
  if (raw == null || raw === '') return null;
  // The sub-level stock snapshots come off their own sheets, not through the
  // contribution readers, so they need the same "NULL" -> 'NA' mapping. See subIn.
  if (col === 'SUB_VALUE') return subIn(raw) || null;
  if (DATE_COLS.has(col)) {
    if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
    const d = parseFlexibleDate(raw);
    return d ? toYMD(d) : null;
  }
  if (['MONTH_ID', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_SEQ'].includes(col)) return toInt(raw);
  if (NUM_PATTERN.test(col)) return toNum(raw);
  const s = String(raw).trim();
  return s === '' ? null : s;
}

/* ============================================================================
   LOAD HELPERS — bulkLoad + synchronous promote
   ========================================================================== */
async function loadAndPromote(c, { cols, rows, fileName, user, trigger, loadId, mode }) {
  const nowTs = new Date();
  /* UPDATED_AT is the one TIMESTAMP column an upload writes, and coerceForLoad()
     has no timestamp branch: a JS Date falls through to String(), which emits
     "Wed Aug 19 2026 15:44:38 GMT+0530 (India Standard Time)". Snowflake cannot
     read that (TRY_TO_TIMESTAMP_NTZ -> NULL, measured) and bulkLoad's COPY runs
     with ON_ERROR = ABORT_STATEMENT, so the whole load fails — which is why the
     wide contribution tables that DO pass a Date (recordsToWide) were empty.
     csvCell() already formats a Date from local components, so the Date is handed
     through untouched, and a row that carries none is stamped with this load's
     timestamp. Only tables whose Bronze actually HAS the column may list it in
     `cols` — the plain reference tables (month calendar, bin capacity, density,
     the *_STK snapshots) do not have it and must not gain it here. */
  const cellFor = (col, r) => (col === 'UPDATED_AT'
    ? (r.UPDATED_AT instanceof Date ? r.UPDATED_AT : nowTs)
    : coerceForLoad(col, r[col]));
  const load = await sf.bulkLoad({
    table: `${sf.SCHEMA.BRONZE}.${c.spec.bronze}`,
    columns: [...cols, 'LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY'].map(sf.q),
    rows: rows.map(r => [...cols.map(col => cellFor(col, r)), loadId, nowTs, fileName, user]),
  });
  const report = await promoteOrFail(c, { loadId, user, trigger, mode });
  return { load, report };
}

/* ── ELT: load the file WIDE, unpivot inside Snowflake ───────────────────────
   unpivotCmRows() turns each wide row into twelve JS objects, so a 292,375-row
   sheet becomes ~3.5 M objects that are then handed to bulkLoad and pushed over
   the wire one long row at a time. Both the memory and the transfer are twelve
   times larger than the file actually is.

   This does the same expansion where the data already lives. The wide rows go
   into a transient staging table exactly as they came off the sheet, one INSERT
   .. SELECT with UNPIVOT writes the long rows into Bronze, and promote runs
   untouched — it only ever sees Bronze rows carrying this LOAD_ID, so it cannot
   tell which route produced them.

   The SQL is a faithful translation of unpivotCmRows, verified against it on the
   cases that actually differ:
     - NULL, '' and non-numeric cells are dropped   (TRY_TO_DOUBLE -> NULL)
     - '0' is KEPT, not dropped                     (0 is a real quantity)
     - a row with a blank key column is skipped entirely
     - CM_0..CM_6 are JUN..DEC of fy, CM_7..CM_11 are JAN..MAY of fy + 1
   Get that last one wrong and every month shifts by a year, silently.

   Falls back to the in-Node unpivot for anything it does not cover, so an
   unusual table keeps working rather than failing in a new way. */
const CM_MONTHS = [['JUN', 6], ['JUL', 7], ['AUG', 8], ['SEP', 9], ['OCT', 10], ['NOV', 11],
                   ['DEC', 12], ['JAN', 1], ['FEB', 2], ['MAR', 3], ['APR', 4], ['MAY', 5]];

/* THE YEAR EACH FISCAL SLOT ACTUALLY NAMES — one answer, used by the ELT unpivot
   and by the month list the upload reports and revises.

   The slot index alone does NOT determine the year. remapFiscalMonths (and the
   two custom parsers, via monthSlotMap) put the header's OWN year in CM_YR, a
   slot -> year map, precisely so a window that does not start in JUN keeps the
   months the file names. That map is a property of the HEADER ROW, so every row
   built from the same file carries the same one and the first row that has it
   settles all twelve slots.

   Only a YEARLESS header ("JUN", "JUL", ... with a separate YEAR column) falls
   back to the fiscal derivation: CM_0..CM_6 = JUN..DEC of fy, CM_7..CM_11 =
   JAN..MAY of fy + 1.

   WHY THIS EXISTS. The derivation used to be applied unconditionally here, and
   CM_YR was read only by the in-Node unpivotCmRows — a path sale_qty and
   disp_qty never take, because ELT_OK is always true for them. So the
   wrap-around tail of any non-June-start window was stamped a year early and
   nothing said so. MEASURED on BGT-MAJ SALE-QTY.xlsx (SEP-2026 ... AUG-2027,
   2026-09-10): its last three columns JUN/JUL/AUG-2027 landed as
   JUN/JUL/AUG-2026, overwriting that month under REPLACE_SCOPE, and the monthly
   engine then read next-year sale as the first three months of the window. The
   MSSQL mirror never had the bug (transferInPlanMonth.js:716); this restores
   parity with it. */
function slotYears(rows, fy) {
  const hdr = (rows.find(r => r && r.CM_YR) || {}).CM_YR || {};
  return CM_NUMS.map(n => {
    const y = parseInt(hdr[n], 10);
    return (y > 2000) ? y : (n <= 6 ? fy : fy + 1);
  });
}

async function unpivotInSnowflake(c, { wideRows, lc, fy, fileName, user, loadId, mode, job }) {
  const keyCols  = lc.keyCols || [];
  const attrCols = lc.attrCols || [];
  const valueCol = lc.valueCol;
  const carry    = [...keyCols, ...attrCols];
  const stage    = `${sf.SCHEMA.BRONZE}.STG_ELT_${String(loadId).replace(/[^A-Za-z0-9_]/g, '_')}`.slice(0, 250);
  const cmCols   = CM_MONTHS.map((_, n) => `CM_${n}`);

  if (job) job.parseSubStage = 'Staging wide rows…';
  await sf.query(`CREATE OR REPLACE TRANSIENT TABLE ${stage} (`
    + [...carry.map(x => `${sf.q(x)} VARCHAR`), ...cmCols.map(x => `${sf.q(x)} VARCHAR`)].join(', ')
    + ')');

  try {
    // Everything staged as VARCHAR: TRY_TO_DOUBLE below reproduces parseFloat's
    // leniency, and a stray 'x' becomes NULL instead of aborting the COPY.
    const staged = await sf.bulkLoad({
      table: stage,
      columns: [...carry, ...cmCols].map(sf.q),
      rows: wideRows.map(r => [
        ...carry.map(k => (r[k] == null ? null : String(r[k]))),
        ...cmCols.map(k => (r[k] == null ? null : String(r[k]))),
      ]),
    });

    if (job) job.parseSubStage = `Unpivoting ${staged.rowsLoaded.toLocaleString()} wide rows…`;

    /* The year travels WITH the month, in the same VALUES table: it is a property
       of the file's header row, not of a data row, so it costs one extra column
       here and nothing per row. See slotYears. */
    const yrs       = slotYears(wideRows, fy);
    const monValues = CM_MONTHS.map(([nm, num], n) => `(${n}, '${nm}', ${num}, ${yrs[n]})`).join(', ');
    const yrExpr    = 'm.YR';
    /* UPDATED_AT is part of LONG_COLS and the in-Node path stamps it via cellFor(),
       so leaving it out here wrote NULL and the grid's "Updated" column came up
       blank for every row — visible immediately next to Display Qty, which still
       showed a date because it had gone through the old path. Same column set as
       LONG_COLS, in the same order, so the two routes are indistinguishable
       downstream. */
    const target    = [...carry, 'MONTH_YEAR', 'MONTH_DATE', valueCol,
                       ...(lc.snapDate ? ['SNAP_DATE'] : []), 'UPDATED_AT',
                       'LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY'];

    const ins = await sf.query(`
      INSERT INTO ${sf.SCHEMA.BRONZE}.${c.spec.bronze} (${target.map(sf.q).join(', ')})
      WITH now_ist AS (
        SELECT CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ AS IST_NOW
      ),
      mon AS (SELECT * FROM VALUES ${monValues} AS m(N, NM, MONNUM, YR)),
      long AS (
        SELECT ${carry.map(sf.q).join(', ')},
               TRY_TO_NUMBER(SUBSTR(CMCOL, 4)) AS N,
               TRY_TO_DOUBLE(VAL)              AS VAL
        FROM ${stage}
        UNPIVOT (VAL FOR CMCOL IN (${cmCols.map(sf.q).join(', ')}))
        WHERE ${keyCols.map(k => `TRIM(NVL(${sf.q(k)}, '')) <> ''`).join(' AND ')}
      )
      SELECT ${carry.map(x => `l.${sf.q(x)}`).join(', ')},
             m.NM || '-' || ${yrExpr}::VARCHAR                 AS MONTH_YEAR,
             DATE_FROM_PARTS(${yrExpr}, m.MONNUM, 1)           AS MONTH_DATE,
             l.VAL                                             AS ${sf.q(valueCol)},
             ${lc.snapDate ? 'IST_NOW::DATE,' : ''}
             /* IST, NOT the session clock. The Snowflake session runs on
                America/Los_Angeles, so CURRENT_TIMESTAMP() at 11:45 IST reads
                2026-08-24 23:15 -0700 — a DAY BEHIND. The in-Node path stamped
                new Date(), which is server-local IST, so switching to raw
                CURRENT_TIMESTAMP() here silently back-dated every row by one day
                for the twelve-and-a-half hours each day that the two dates differ.
                Same trap db-script 266 fixed in the month-KPI procs. */
             IST_NOW                                           AS UPDATED_AT,
             @lid, IST_NOW, @file, @usr
      FROM long l JOIN mon m ON m.N = l.N CROSS JOIN now_ist
      WHERE l.VAL IS NOT NULL`, { lid: loadId, file: fileName, usr: user });

    const inserted = Number(ins?.[0]?.['number of rows inserted'] ?? 0);
    console.log(`[aks-trfin-month] ${c.spec.silver}: ELT unpivot — ${staged.rowsLoaded} wide `
      + `-> ${inserted} long rows, entirely in Snowflake`);
    if (job) { job.totalRecords = inserted; job.inserted = inserted; }

    const report = await promoteOrFail(c, { loadId, user, trigger: 'upload', mode });
    return { load: { rowsLoaded: inserted }, report };
  } finally {
    try { await sf.query(`DROP TABLE IF EXISTS ${stage}`); } catch (_) { /* transient */ }
  }
}

/* The Upload Mode picker's three words, turned into promote options. ONE place,
   because the difference between them is what gets DELETED and that is not a
   thing to spell out at each call site.

     append    insert this file's rows and nothing else. promote refuses, before
               touching Silver, if any incoming key already exists — so it can
               only ever ADD.
     replace   the table's own registry mode for this load: MERGE upserts,
               REPLACE_SCOPE clears the scope the file covers, REPLACE_ALL wipes.
               The default, and the only mode the mirror used to allow.
     truncate  empty the table, then load this file. The one mode that is not
               expressible as a registry mode, and the reason people reach for
               the Truncate button and then upload.

   ALWAYS SCOPED TO THIS LOAD. 'append' used to mean loadId=null, i.e. "promote
   every row Bronze has ever held" — which, Bronze being append-only, silently
   resurrected rows an earlier Replace had removed. That behaviour is gone; it
   was the whole reason the mirror pinned this picker to Replace. */
const UPLOAD_MODES = ['append', 'replace', 'truncate'];
function promoteOptsFor(mode) {
  if (mode === 'append')   return { applyMode: promote.MODE.APPEND };
  if (mode === 'truncate') return { truncateFirst: true };
  return {};
}

/* `opts` is spread AFTER the Upload Mode words, for callers whose mode is not one
   of the picker's three. The only one is the Sale Qty fetch, which overrides into
   MERGE — a mode the picker deliberately does not offer for a FILE, because a
   file that omits a row means "this row is gone" while a plan that omits one
   means "this plan does not cover it". Same table, opposite intent. */
async function promoteOrFail(c, { loadId, user, trigger, mode = 'replace', opts = null }) {
  try {
    const report = await promote.promote(c.logical,
      { loadId, by: user, ...promoteOptsFor(mode), ...(opts || {}) });
    report._promoteId = await ops.promoteLog(report, { triggeredBy: trigger, loadId, operator: user });
    return report;
  } catch (perr) {
    const promoteId = await ops.promoteLog(perr.report || { table: c.logical }, {
      triggeredBy: trigger, loadId, operator: user, status: 'FAILED', error: perr.message,
    });
    const e = new Error(perr.message);
    e.status = 422;
    e.report = perr.report || null;
    e.promoteId = promoteId;
    throw e;
  }
}

/* Long records (one row per key x month) -> the WIDE 12-slot rows the storeWide
   base tables hold. Slot i = DATEDIFF(month) from the window anchor, exactly as
   the original's wide storage defines it. */
function recordsToWide(records, lc, V, sheetName) {
  const keyCols = lc.keyCols;
  const attrCols = lc.attrCols || [];
  // The window anchor is the EARLIEST month in the file, so slot numbering is
  // stable for every row in one upload.
  let anchor = null;
  for (const r of records) if (!anchor || r.MONTH_DATE < anchor) anchor = r.MONTH_DATE;
  const anchorDate = new Date(`${anchor}T00:00:00`);
  const slotOf = (md) => {
    const d = new Date(`${md}T00:00:00`);
    return (d.getFullYear() - anchorDate.getFullYear()) * 12 + (d.getMonth() - anchorDate.getMonth());
  };
  const map = new Map();
  const monthLabels = [];
  let outOfWindow = 0;
  /* The long shape has already fanned each row out to one record per month, so a
     "row" here spans up to twelve records. The validator wants one verdict per sheet
     row, so the run of records sharing a _ROW is opened and closed as one. */
  let openRow = null;
  const closeRow = () => { if (V && openRow !== null) { V.endRow(); openRow = null; } };
  for (const r of records) {
    const slot = slotOf(r.MONTH_DATE);
    if (slot >= 0 && slot <= 11) monthLabels[slot] = r.MONTH_YEAR;
    if (slot < 0 || slot > 11) { outOfWindow++; continue; }
    const kv = keyCols.map(k => (k === 'SSN' ? ssnIn(r[k]) : String(r[k] ?? '').trim()));
    const key = kv.join(' ');
    let row = map.get(key);
    if (!row) {
      row = { FIRST_MONTH_DATE: anchor, UPDATED_AT: new Date() };
      keyCols.forEach((k, i) => { row[k] = kv[i]; });
      for (const a of attrCols) row[a] = r[a] ?? null;
      map.set(key, row);
    }
    if (V) {
      if (openRow !== r._ROW) { closeRow(); V.startRow(sheetName, r._ROW, r, key); openRow = r._ROW; }
      V.cell(sheetName, r._ROW, key, r.MONTH_YEAR, r[lc.valueCol], Number(r[lc.valueCol]), row[`M${slot}`]);
    }
    // Duplicate (key, month) rows COLLAPSE to the last one read, matching the
    // streaming path (segContWideFromCsv) and the MSSQL parser. The pre-wide long
    // shape emitted them as separate rows and every downstream consumer then
    // double-counted; summing them here fixed the double count but inflated the
    // share instead — a contribution is a fraction of 1.00 per store x category x
    // month, so repeats replace, they do not add.
    row[`M${slot}`] = Number(r[lc.valueCol] || 0);
  }
  closeRow();
  if (V) V.headerMonths(monthLabels);
  return { rows: [...map.values()], anchor, outOfWindow, months: new Set(records.map(r => r.MONTH_YEAR)).size };
}

const WIDE_COLS = (lc) => [
  ...lc.keyCols, ...(lc.attrCols || []), 'FIRST_MONTH_DATE',
  ...SLOTS.map(i => `M${i}`), 'UPDATED_AT',
];

/* The column list for a CM-source LONG load. UPDATED_AT is included so the grid's
   "Updated" column is not permanently blank — it was omitted here, while the read
   at /long/:table selected it, which is the whole reason 2.9M rows showed nothing.
   loadAndPromote() stamps it; all five Bronze long tables carry the column
   (verified against INFORMATION_SCHEMA, 2026-08-19). ONE definition, used by both
   the upload handler and /import-prdata, so the two cannot drift apart. */
const LONG_COLS = (lc) => [
  ...lc.keyCols, ...(lc.attrCols || []), 'MONTH_YEAR', 'MONTH_DATE',
  lc.valueCol, ...(lc.snapDate ? ['SNAP_DATE'] : []), 'UPDATED_AT',
];

/* ============================================================================
   FILTER / SORT HELPERS
   ----------------------------------------------------------------------------
   Same allow-list contract as the original, translated:
     LIKE -> ILIKE, [col] -> sf.q(col), CAST(x AS NVARCHAR) -> x::VARCHAR,
     TOP (n) -> LIMIT n, OFFSET..FETCH -> LIMIT..OFFSET.

   sf.q() matters more here than anywhere else in the module: MTF_PP_PLAN has a
   column literally named "CM+1_TRF_OUT_Q", and safeCol() deliberately allows
   '+' so it can be sorted and filtered. [brackets] do not exist in Snowflake.
   ========================================================================== */
function parseFilters(raw) {
  let f = {};
  try { if (raw) f = JSON.parse(raw) || {}; } catch { f = {}; }
  return (f && typeof f === 'object' && !Array.isArray(f)) ? f : {};
}

function buildWhere({ searchable, search, filters, allowed, prefix = '' }) {
  const clauses = [];
  const binds = {};
  if (search && searchable.length) {
    clauses.push('(' + searchable.map(c => `${prefix}${sf.q(c)} ILIKE @like`).join(' OR ') + ')');
    binds.like = `%${search}%`;
  }
  let i = 0;
  for (const [col, vals] of Object.entries(filters || {})) {
    if (!allowed.has(col) || !Array.isArray(vals) || vals.length === 0) continue;
    const isNum = NUM_PATTERN.test(col);
    const names = [];
    let hasBlank = false;
    for (const v of vals) {
      if (v === '' || v == null) { hasBlank = true; continue; }
      const pn = `f_${i++}`;
      names.push('@' + pn);
      binds[pn] = isNum ? Number(v) : v;
    }
    const parts = [];
    if (names.length) parts.push(`${prefix}${sf.q(col)} IN (${names.join(', ')})`);
    if (hasBlank) {
      parts.push(isNum ? `${prefix}${sf.q(col)} IS NULL`
                       : `(${prefix}${sf.q(col)} IS NULL OR ${prefix}${sf.q(col)} = '')`);
    }
    if (parts.length) clauses.push('(' + parts.join(' OR ') + ')');
  }
  return { where: clauses.length ? 'WHERE ' + clauses.join(' AND ') : '', binds };
}

/* A filter list's WHERE tail: every column filter of the grid except the column being listed, so
   ticking MAJ_CAT = M_JEANS leaves only M_JEANS's stores / sub-values in the other lists (18-Nov-2026). */
function otherFiltersWhere(raw, col, allowed, prefix = '') {
  const others = { ...parseFilters(raw) };
  delete others[col];
  const { where, binds } = buildWhere({ searchable: [], search: '', filters: others, allowed, prefix });
  return { where: where ? ` AND ${where.slice('WHERE '.length)}` : '', binds };
}

function buildOrderBy({ sort, dir, allowed, fallback, prefix = '', monthDateFor = null }) {
  const d = String(dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  if (sort && allowed.has(sort)) {
    if (monthDateFor && sort === 'MONTH_YEAR') return `ORDER BY ${prefix}${sf.q(monthDateFor)} ${d}`;
    return `ORDER BY ${prefix}${sf.q(sort)} ${d}`;
  }
  return fallback;
}

/* Contribution % tables: the columns one "split" is grouped by — every key
   except SUB_VALUE. Store level: ST_CD × MAJ_CAT. RDC level: RDC_CD × MAJ_CAT ×
   SSN. The sub-values in one group share 100% between them (checked 19-Nov-2026:
   284,891 of 285,409 ST_CONT_SEG groups and all 469 CONT_VND groups add to 1).
   null for every other table. */
function contGroupCols(c) {
  if (!c || !c.storeWide || !c.long || c.long.source !== 'segcont') return null;
  const g = c.long.keyCols.filter(k => k !== 'SUB_VALUE');
  return g.length ? g : null;
}
// Within this of 1 counts as 100%: the files carry 4 decimals, so a split of
// several rounded shares lands on 0.9999 / 1.0001.
const CONT_TOL = 0.001;
/* HAVING clause: the group's split is WRONG in at least one month — its shares
   add to neither 100% nor 0%. A whole group at 0% is a category switched off on
   purpose (ST_CONT_SEG, 19-Nov-2026: all 518 such groups are L_H_TOP_HOLI, every
   segment 0), so it is not an error. A month with no value in any row of the
   group (COUNT = 0) is not checked. */
const contOffHaving = () => SLOTS
  .map(i => `(COUNT(M${i}) > 0 AND ABS(SUM(M${i}) - 1) > ${CONT_TOL} AND ABS(SUM(M${i})) > ${CONT_TOL})`)
  .join(' OR ');
// The group is 0% in every month that has data: switched off, shown grey.
const contZeroHaving = () => `(${SLOTS.map(i => `COUNT(M${i})`).join(' + ')}) > 0 AND `
  + SLOTS.map(i => `ABS(COALESCE(SUM(M${i}), 0)) <= ${CONT_TOL}`).join(' AND ');

// Column identifier allow-list for the plan grids: letters, digits, _ and '+'
// (CM+1_TRF_OUT_Q). Anything else is refused rather than quoted.
function safeCol(raw) {
  const c = String(raw || '').trim();
  return /^[A-Za-z0-9_+]+$/.test(c) ? c : null;
}

function inClause(col, raw, binds, tag) {
  const vals = String(raw || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!vals.length) return null;
  const names = vals.map((v, i) => { const p = `${tag}${i}`; binds[p] = v; return '@' + p; });
  return vals.length === 1 ? `${col} = ${names[0]}` : `${col} IN (${names.join(', ')})`;
}
function numInClause(col, raw, binds, tag) {
  const nums = String(raw || '').split(',').map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n));
  if (!nums.length) return null;
  const names = nums.map((v, i) => { const p = `${tag}${i}`; binds[p] = v; return '@' + p; });
  return nums.length === 1 ? `${col} = ${names[0]}` : `${col} IN (${names.join(', ')})`;
}

/** Excel-style per-column filters: an array -> IN, a string -> contains. */
function colFilterClauses(raw, binds) {
  let obj = {};
  try { obj = raw ? JSON.parse(raw) : {}; } catch { obj = {}; }
  const out = [];
  let i = 0;
  for (const [col, val] of Object.entries(obj || {})) {
    const c = safeCol(col);
    if (!c) continue;
    if (Array.isArray(val)) {
      const vals = val.filter(v => v != null && String(v) !== '').map(String);
      if (!vals.length) continue;
      const names = vals.map(v => { const p = `cf${i++}`; binds[p] = v; return '@' + p; });
      out.push(`${sf.q(c)}::VARCHAR IN (${names.join(', ')})`);
    } else if (val != null && String(val) !== '') {
      const p = `cf${i++}`;
      binds[p] = `%${String(val)}%`;
      out.push(`${sf.q(c)}::VARCHAR ILIKE @${p}`);
    }
  }
  return out;
}

function orderByClause(sortBy, sortDir, fallback) {
  const c = safeCol(sortBy);
  if (!c) return fallback;
  return `${sf.q(c)} ${String(sortDir).toLowerCase() === 'desc' ? 'DESC' : 'ASC'}`;
}

/* Fast unfiltered COUNT. The original reads sys.dm_db_partition_stats to avoid a
   full scan on a multi-million-row grid load; Snowflake's equivalent metadata is
   INFORMATION_SCHEMA.TABLES.ROW_COUNT, which is exact for a base table. Views
   have no ROW_COUNT, so those fall back to COUNT(*).

   The fallback ALIASES the table `t`, and that is load-bearing: both callers
   build their WHERE with buildWhere({ prefix: 't.' }) because their SELECT reads
   `FROM … t` (disp_qty even joins two more tables onto it). Without the alias
   here the count was `… FROM SLV_MTF_SALE_QTY_LONG WHERE (t.MAJ_CAT IN (?))` ->
   "invalid identifier 'T.MAJ_CAT'", a 500 on the FIRST query of the request. The
   grid caught it and painted "No data", so every column filter and every search
   on Sale Qty / Display Qty read as "this matches nothing". */
async function fastCount(table, where, binds) {
  if (!where || !where.trim()) {
    const n = await sf.scalar(`
      SELECT ROW_COUNT FROM ${sf.CFG.database}.INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = 'AKS_SILVER' AND TABLE_NAME = @t AND TABLE_TYPE = 'BASE TABLE'`,
      { t: table.toUpperCase() });
    if (n != null) return Number(n);
  }
  return Number(await sf.scalar(`SELECT COUNT(*) FROM ${SLV}.${table} t ${where}`, binds));
}

/* ============================================================================
   UPLOAD
   ========================================================================== */
// In-memory progress for the background uploads. Auto-cleaned 1h after finish,
// exactly as the original does.
const mtfUploadProgress = new Map();

router.get('/upload-progress/:jobId', requirePermission(PERM_VIEW), (req, res) => {
  const job = mtfUploadProgress.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

/* ── GET /last-load ─────────────────────────────────────────────────────────
   "Last loaded <when> · <file> · <user> · <rows>" for every panel on this page,
   in ONE request, read from AKS_OPS.PROMOTE_LOG — see aksOpsLog.lastLoads() for
   why the data tables themselves cannot answer it. Keyed by this page's own
   table slug, so the UI never has to learn Bronze/Silver logical names. The
   generated tables are left out: Generate produces them, no upload ever does.
   A table with no successful upload is simply absent from the map, which the UI
   renders as "not uploaded here" rather than inventing a date. */
router.get('/last-load', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const slugs = Object.keys(TABLE_CFG).filter(k => !TABLE_CFG[k].output);
  const byLogical = await ops.lastLoads(slugs.map(k => TABLE_CFG[k].logical));
  const out = {};
  for (const k of slugs) {
    const info = byLogical[String(TABLE_CFG[k].logical || '').toUpperCase()];
    if (info) out[k] = info;
  }
  res.json(out);
}));

/* ── GET /table-names ───────────────────────────────────────────────────────
   { <slug>: '<DB>.AKS_SILVER.<table>' } for every upload panel on the page, so
   each uploader header can name the table it writes: the long base table where
   there is one (dbTable is only its wide view), else dbTable. Pure config — no
   query. Generated (output) tables are left out, same as /last-load. */
router.get('/table-names', requirePermission(PERM_VIEW), (req, res) => {
  const out = {};
  for (const [k, c] of Object.entries(TABLE_CFG)) {
    const t = (c.long && c.long.baseTable) || c.dbTable;
    if (!c.output && t) out[k] = `${SLV}.${t}`;
  }
  res.json(out);
});

/* ── GET /upload-master-check/:table ────────────────────────────────────────
   The monthly TRF IN and PP engines plan Store Master x Product Master and
   nothing else (ml-engine aks_transfer_in_month.load_month_inputs): an upload
   only supplies numbers to that universe. A file with 300 stores against a
   master of 100 plans 100, and the other 200 are dropped without a word —
   measured 2026-09-26: Sale / Display / Stock held 2 stores the master does not
   (the generated Revised Display 24), Sale Qty
   20 categories the Product Master does not, Delivery Pending 2 RDCs.

   This says so after the upload lands, read off the table the engine itself
   reads (dbTable; the latest SNAP_DATE for the snapshot tables, as the engine
   does). It also names the reverse: master stores the table has no rows for,
   which the engine plans from zeros. Read-only, a warning — it never blocks.
   Limited to the tables the two engines read; sub-level inputs are not listed
   because their engines were not checked against this rule. */
const MASTER_CHECK_SLUGS = new Set([
  'bin_capacity', 'density', 'store_stock', 'dc_stock',
  'sale_qty', 'disp_qty', 'store_cover_days', 'del_pend',
]);
const MASTER_CHECK_SAMPLE = 25;
const ACTIVE_STORES = `(SELECT ST_CD, RDC_CD FROM ${SLV}.SLV_TRF_STORE_MASTER
  WHERE STATUS IS NULL OR STATUS NOT IN ('CLOSED','INACTIVE'))`;

router.get('/upload-master-check/:table', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const c = cfg(req.params.table);
  if (!MASTER_CHECK_SLUGS.has(c.slug)) return res.json({ checked: false, table: c.slug });
  const cols = new Set(c.cols);
  const src = c.injectSnapDate
    ? `(SELECT * FROM ${SLV}.${c.dbTable}
        WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM ${SLV}.${c.dbTable}))`
    : `${SLV}.${c.dbTable}`;

  // Distinct keys of `a` with no match in `b`: the count plus a short sample.
  const diff = async (keySel, a, b) => {
    const rows = await sf.query(`
      WITH k AS (SELECT DISTINCT ${keySel} AS K FROM ${a} WHERE ${keySel} IS NOT NULL
                 AND ${keySel} NOT IN (SELECT K2 FROM ${b} WHERE K2 IS NOT NULL))
      SELECT (SELECT COUNT(*) FROM k) AS N, K FROM k ORDER BY K LIMIT ${MASTER_CHECK_SAMPLE}`);
    return { count: rows.length ? Number(rows[0].N) : 0, sample: rows.map(r => String(r.K)) };
  };

  const out = { checked: true, table: c.slug, label: c.dbTable };
  if (cols.has('ST_CD')) {
    out.stores = {
      notInMaster:   await diff('ST_CD', `${src} t`, `(SELECT ST_CD AS K2 FROM ${ACTIVE_STORES})`),
      masterMissing: await diff('ST_CD', ACTIVE_STORES, `(SELECT ST_CD AS K2 FROM ${src} t)`),
    };
  } else if (cols.has('RDC_CD')) {
    out.rdcs = {
      notInMaster: await diff('RDC_CD', `${src} t`, `(SELECT RDC_CD AS K2 FROM ${ACTIVE_STORES})`),
    };
  }
  if (cols.has('MAJ_CAT')) {
    out.cats = {
      notInMaster: await diff('MAJ_CAT', `${src} t`, `(SELECT MAJ_CAT AS K2 FROM ${SLV}.SLV_DIM_PRODUCT)`),
    };
  }
  res.json(out);
}));

/* Uploaders removed 10-Nov-2026 (operator): Bin Capacity, Density and the Vendor / FABRIC_2 / Colour
   Store Contribution %. The tables keep their last load (the engines still read them); this refuses
   upload and truncate so nothing can change them. Registered before the real handlers. */
const REMOVED_UPLOADS = new Set(['bin_capacity', 'density', 'st_cont_vnd', 'st_cont_wve', 'st_cont_clr']);
const refuseRemoved = (req, res, next) => (REMOVED_UPLOADS.has(String(req.params.table).toLowerCase())
  ? res.status(410).json({ error: `The ${req.params.table} uploader was removed on 10-Nov-2026.` })
  : next());
router.post('/upload/:table', requirePermission(PERM_UPLOAD), refuseRemoved);
router.delete('/truncate/:table', requirePermission(PERM_UPLOAD), refuseRemoved);

router.post('/upload/:table', requirePermission(PERM_UPLOAD), upload.single('file'),
  asyncHandler(async (req, res) => {
    const c = cfg(req.params.table);
    const mode = (req.body.mode || 'replace').toLowerCase();
    if (!UPLOAD_MODES.includes(mode)) {
      return res.status(400).json({ error: `mode must be one of ${UPLOAD_MODES.join(', ')}` });
    }
    if (c.output) {
      return res.status(400).json({
        error: `${req.params.table} is a generated (read-only) table — use Generate, not upload.`,
      });
    }
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const fileName = req.file.originalname;
    const user = (req.user && req.user.username) || null;

    /* ── Contribution workbooks: fast-ack + background parse ────────────────
       These are up to ~32 MB .xlsb files with millions of rows across many
       sheets. Parsing inline blows the client's 300s POST timeout before a
       jobId is even returned, so the jobId is acked first and the work
       continues in the background with per-month progress.

       DEVIATION: the original moves this to a worker thread
       (src/workers/xlsxReadWorker.js) so the event loop stays responsive.
       That worker inserts into SQL Server, so it cannot be reused here, and
       creating a second worker is outside this task's file scope. The parse
       therefore runs on the main thread, yielding between sheets. The upload
       still completes and still reports progress; a very large workbook will
       make other requests laggy while it parses. Reported as a follow-up.
       ------------------------------------------------------------------- */
    if (c.longFormat && c.long && c.long.source === 'segcont') {
      const buf = req.file.buffer;
      const jobId = `mtfup_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      mtfUploadProgress.set(jobId, {
        stage: 'parsing', wide: true, parseSubStage: 'Starting…', table: c.spec.silver, mode,
        monthsTotal: 0, monthsDone: 0, currentMonth: null,
        totalRows: 0, totalRecords: 0, insertedRows: 0, inserted: 0,
        status: 'running', result: null, error: null,
      });
      res.json({ jobId });

      setImmediate(async () => {
        const job = mtfUploadProgress.get(jobId);
        const loadId = await ops.uploadStart({
          logicalTable: c.logical, module: 'transfer_in_month',
          fileName, fileBytes: req.file.size, uploadedBy: user,
        });
        const started = Date.now();
        try {
            const ext = (fileName.split('.').pop() || '').toLowerCase();
            /* .xlsx goes through the STREAMING reader, and for a real file that is not
               an optimisation but the only thing that works. MEASURED on the client's
               ST-MAJ-SEG CONT% sheet (970,614 rows): .xlsb through XLSX.read burned 23
               minutes of CPU on 2.2 GB and never finished; the SAME data as .xlsx
               through XLSX.read came back as an EMPTY SHEET WITH NO ERROR, because its
               sheet1.xml is 652,962,179 bytes and SheetJS builds that as ONE STRING,
               past Node's ~512 MB max string length; this path read it in 18.9 s on
               9 MB of heap.

               It also drops the long intermediate: the sheet is wide and the target
               table is wide, so month COLUMNS map to slots directly instead of
               exploding to ~11.6 M records and folding them back.

               EVERY SHEET, not just sheet1. This used to run only when the workbook
               held exactly ONE worksheet, and sent multi-sheet workbooks to the
               in-memory reader instead - which is the reader that returns an empty
               sheet, silently, above Node's max string length. The real CONT extracts
               are split by gender across tabs and are 24-48 MB zipped (SZ x2 = 1.44 M
               rows, FABRIC2 x2 = 1.17 M, VND x3 = 1.92 M), so that branch could not
               have read them. Each sheet now streams to its own CSV and they fold into
               one set of rows together. */
            let rows, anchor, outOfWindow, months, recordCount = 0;
            let flat = false, dupValues = 0, sheetsRead = 1, droppedRows = 0;
            /* Validation runs DURING the parse and BLOCKS the write - see
               utils/contValidation.js. A contribution file that repeats a key, or
               whose shares do not reach 1.00, used to load silently and the plan read
               it as fact. Shared with the MSSQL loader so the two cannot drift. */
            const V = createContValidator({ keyCols: c.long.keyCols, subLabel: c.subLabel || 'sub-value' });
            if (ext === 'xlsx') {
              const tmpBase = path.join(os.tmpdir(),
                `segcont_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
              const xlsxPath = `${tmpBase}.xlsx`;
              const csvPaths = [];
              try {
                await fs.promises.writeFile(xlsxPath, buf);
                const sheets = await xlsxWorksheets(xlsxPath);
                for (let i = 0; i < sheets.length; i++) {
                  job.parseSubStage = sheets.length > 1
                    ? `Streaming sheet ${i + 1}/${sheets.length} (${sheets[i].name})`
                    : 'Streaming sheet';
                  const csvPath = `${tmpBase}_${i}.csv`;
                  // rowNumbers: field 0 becomes the sheet's own row number, so a
                  // validation error can name the cell instead of a line offset.
                  await xlsxToCsvStream(xlsxPath, csvPath, { sheetPath: sheets[i].path, rowNumbers: true });
                  csvPaths.push(csvPath);
                }
                job.parseSubStage = 'Mapping months';
                sheetsRead = sheets.length;
                ({ rows, anchor, outOfWindow, months, flat, dupValues, skipped: droppedRows } =
                  await segContWideFromCsv(csvPaths, c.long, {
                    primaryKey: c.long.primaryKey,
                    validator: V, sheetNames: sheets.map(x => x.name),
                    flatAnchor: flatAnchorFor(req.body.fy_year),
                    onSheet: (i, n) => {
                      job.parseSubStage = n > 1 ? `Mapping sheet ${i + 1}/${n}` : 'Mapping months';
                    },
                  }));
              } finally {
                for (const f of [xlsxPath, ...csvPaths]) {
                  try { await fs.promises.unlink(f); } catch (_) { /* best effort */ }
                }
              }
              recordCount = rows.length;
              job.totalRecords = rows.length;
              if (!rows.length) {
                const keyLabel = c.long.primaryKey === 'ST_CD' ? 'ST_CD' : 'RDC_CD';
                throw new Error(`No contribution rows found. Expected ${keyLabel}, `
                  + 'MAJ_CAT / MAJCAT / MAJ_CAT_CD, a sub-value column (e.g. SEG / SZ / '
                  + 'M_VND_CD / FIT / CLR / FAB_MAIN MVGR_1 / FAB_MAIN MVGR_2 / FABRIC_2) '
                  + '(+ SSN) and either a CONT column or 12 dated month columns.');
              }
            } else {
            /* .xlsb keeps the in-memory reader; the streamer walks .xlsx sheet XML and
               cannot open BIFF12. (Multi-sheet .xlsx used to land here too and no
               longer does - see the streaming branch above.) A LARGE .xlsb is refused
               up front rather than left to grind, because XLSX.read BLOCKS THE EVENT
               LOOP for its whole run - which is why uploading one surfaced in the
               browser as "Network Error": the POST was answered, then every progress
               poll hit a frozen server. */
            if (ext === 'xlsb' && buf.length > 8 * 1024 * 1024) {
              throw new Error(
                `This .xlsb is ${(buf.length / 1048576).toFixed(1)} MB. The .xlsb reader holds the `
                + 'whole workbook in memory and blocks the server while it runs - measured at over '
                + '23 minutes of CPU for a 28 MB file, which never finished. Open it in Excel and '
                + 'Save As .xlsx, then upload that: the same data streamed in 19 seconds.');
            }
          /* Parse only the sheets read below (every sheet for a multiSheet
             config, else sheet one); cellHTML:false drops unused .h strings.
             Values unchanged. Not dense (parseSegContLong keeps blank rows, and
             dense returns them as [] instead of a row of nulls) and cellText
             stays on (with cellDates:true, SheetJS 0.18.5 drops the whole sheet
             when it is off and a cell uses an undefined built-in number format). */
          const wb = XLSX.read(buf, { type: 'buffer', cellDates: true, cellHTML: false, ...(c.multiSheet ? {} : { sheets: 0 }) });
          const sheetNames = c.multiSheet ? wb.SheetNames : [wb.SheetNames[0]];
          const records = [];
          for (const sn of sheetNames) {
            job.parseSubStage = `Sheet ${sn}`;
            const sheet = wb.Sheets[sn];
            if (sheet) records.push(...parseSegContLong(sheet, c.long.subValueAliases,
              { primaryKey: c.long.primaryKey, flatAnchor: flatAnchorFor(req.body.fy_year) }));
            job.totalRecords = records.length;
            // Yield so a long multi-sheet parse does not monopolise the loop.
            await new Promise(r => setImmediate(r));
          }
          if (!records.length) {
            const keyLabel = c.long.primaryKey === 'ST_CD' ? 'ST_CD' : 'RDC_CD';
            throw new Error(
              `No contribution rows found. Expected ${keyLabel}, MAJ_CAT / MAJCAT / MAJ_CAT_CD, ` +
              `a sub-value column (e.g. SEG / SZ / M_VND_CD / FIT / CLR / FAB_MAIN MVGR_1 / ` +
              `FAB_MAIN MVGR_2 / FABRIC_2) (+ SSN) and either a CONT column or 12 dated month ` +
              `columns (e.g. 1-JUN-26 … 31-MAY-27).`);
          }
            recordCount = records.length;
            /* Inside the else on purpose: `records` is block-scoped to this branch,
               so folding it back here is what keeps it in scope - the streaming branch
               above has already produced these four. */
            ({ rows, anchor, outOfWindow, months } = recordsToWide(records, c.long, V, sheetNames[0]));
            sheetsRead = sheetNames.length;
            /* A flat file reached recordsToWide as 12 records per row, so all 12
               months are present by construction - the same fact the streaming
               branch reports directly. Re-classifying the header is cheap (the
               workbook is already parsed) and purely for the message: if it fails
               for any reason the upload must NOT, so it is guarded. */
            try {
              const h0 = wb.Sheets[sheetNames[0]]
                ? XLSX.utils.sheet_to_json(wb.Sheets[sheetNames[0]], { header: 1, defval: null })[0]
                : null;
              flat = !classifyContCols(h0 || [], c.long.subValueAliases).hasMonths;
            } catch (_) { flat = false; }
          }

          /* The 100% check runs on the COLLAPSED rows - what would actually be
             stored - and is the last thing before the write, so a file that fails it
             leaves the table exactly as it was. */
          job.parseSubStage = 'Validating contributions…';
          const groups = V.finishGroups(rows);
          const vreport = V.report({ sheets: sheetsRead, months, ...groups });
          if (!vreport.ok) {
            const ve = new Error(validationSummary(vreport));
            ve.validation = vreport;
            throw ve;
          }

          job.stage = 'inserting';
          if (outOfWindow) {
            throw new Error(
              `The file spans more than 12 months from ${anchor}. The wide output holds a ` +
              `12-month window per row — ${outOfWindow} record(s) fall outside it. Delete the ` +
              `out-of-window months or split the upload.`);
          }
          job.monthsTotal = months;
          job.totalRows = rows.length;

          const { load, report } = await loadAndPromote(c, {
            cols: WIDE_COLS(c.long), rows, fileName, user, trigger: 'upload', loadId, mode,
          });
          job.insertedRows = load.rowsLoaded;
          job.inserted = load.rowsLoaded;
          job.monthsDone = months;
          await ops.uploadFinish(loadId, {
            status: 'SUCCESS', rowsParsed: recordCount, rowsLoaded: load.rowsLoaded,
            promoteId: report._promoteId, startedMs: started,
          });
          job.stage = 'done';
          job.status = 'completed';
          job.result = {
            ok: true, inserted: load.rowsLoaded, table: c.spec.silver, mode,
            months, firstMonthDate: anchor, assertions: report.assertions,
            /* The toast renders "<stores> keys x <months> months" and this path
               never set `stores`, so every contribution upload reported 0 keys.
               The OTHER long path (the CM-source tables) has always set it. */
            stores: (() => {                      // no intermediate array: `rows` can be 1.9M
              const seen = new Set();
              const k0 = c.long.keyCols[0];
              for (const r of rows) seen.add(r[k0]);
              return seen.size;
            })(),
            /* The UI says WHAT WAS READ, because two of these are invisible
               otherwise: a period-less file silently spreads one % over 12
               months, and a key that repeats (across worksheets, or because the
               file stacks its whole key list several times over) silently keeps
               only its last value. Both are legitimate; neither should be a
               surprise. */
            flat, sheets: sheetsRead, duplicateValues: dupValues, droppedRows,
            validation: vreport,
          };
          job.validation = vreport;
        } catch (e) {
          await ops.uploadFinish(loadId, { status: 'FAILED', error: e.message, startedMs: started });
          job.status = 'failed';
          job.error = e.message;
          /* A validation refusal carries the cell-by-cell report with it (sheet, row,
             column, value, what is wrong). It rides on the SAME failure the UI already
             polls for, so nothing else had to learn a new shape. */
          if (e.validation) job.validation = e.validation;
        }
        setTimeout(() => mtfUploadProgress.delete(jobId), 60 * 60 * 1000);
      });
      return;
    }

    /* ── Everything else ──────────────────────────────────────────────────
       ACK FIRST, THEN PARSE. This used to parse inline and only issue the jobId
       afterwards, so on a 3.5 M-row .xlsb the browser sat on an open POST through
       XLSX.read + sheet_to_json + two full .map() passes — the most expensive part
       of the whole upload — before it had a job to poll. No progress bar, and a
       long enough file could out-wait the client.

       The jobId is now issued immediately and EVERYTHING below runs in the
       background, exactly as the segcont branch above already did and as
       sfGandolaUpload.js does for every table. `res` is swapped for a shim that
       records what the old code would have sent: a 400 becomes job.error, and the
       final payload becomes job.result. That keeps the existing body — every
       validation, both load branches, the catch — byte-for-byte, instead of
       rewriting logic that is already correct.

       The frontend needs no change: it already destructures { jobId } and polls
       /upload-progress/:jobId for every table on this page. */
    const ackFirst = `mtfup_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    mtfUploadProgress.set(ackFirst, {
      stage: 'parsing', parseSubStage: 'Reading file…', table: c.spec.silver, mode,
      monthsTotal: 0, monthsDone: 0, currentMonth: null,
      totalRecords: 0, inserted: 0,
      status: 'running', result: null, error: null,
    });
    res.json({ jobId: ackFirst });
    setTimeout(() => mtfUploadProgress.delete(ackFirst), 60 * 60 * 1000);

    /* Stands in for Express `res` inside the background body. Only the two shapes
       the old code used are needed — res.json(x) and res.status(n).json(x). */
    const ackJob = () => mtfUploadProgress.get(ackFirst);
    res = {
      json(payload) {
        const j = ackJob(); if (!j) return;
        // An inner branch that acks its OWN jobId is the async load path; it keeps
        // reporting into its own job, so this outer one just follows it to done.
        // A payload that is just { jobId } is an inner async branch announcing itself;
        // that branch reports into the same job and completes it, so do nothing here.
        if (payload && payload.jobId) return;
        j.result = payload; j.status = 'completed'; j.stage = 'done';
      },
      status(code) {
        return { json(payload) {
          const j = ackJob(); if (!j) return;
          j.status = 'failed';
          j.error = (payload && payload.error) || `Upload failed (${code})`;
        } };
      },
    };

    await new Promise(r => setImmediate(r));   // let the ack flush before parsing

    // ── parse ──
    const ext = (fileName || '').split('.').pop().toLowerCase();
    let rows = [];
    let monthYearHeaders = [];

    /* PARSE GUARD. The ack has already been sent, so a throw from here would reach
       Express's error middleware and try to write a second response — the request
       would die with ERR_HTTP_HEADERS_SENT and the job would sit on "parsing"
       forever, which looks exactly like a hang. SheetJS throws on a corrupt or
       password-protected workbook, so this is a real path, not a theoretical one. */
    try {
    if (c.customParser === 'grt' || c.mapDateColsToPos) {
      // Sheet one only (the only sheet read), no .h strings; values unchanged.
      // Not dense (both parsers keep blank rows) and cellText stays on (see the
      // segcont .xlsb read above).
      const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true, cellHTML: false, sheets: 0 });
      const ws = wb.Sheets[wb.SheetNames[0]];
      try {
        rows = c.customParser === 'grt' ? parseGrtContribution(ws) : parseDelPend(ws);
      } catch (e) {
        // Unreadable month headers are an actionable 400 echoing what was found, in the
        // same style as the requiredCols check below — never a guessed JUN start.
        if (e && e.status === 400) return res.status(400).json({ error: e.message });
        throw e;
      }
    } else if (ext === 'csv') {
      const lines = req.file.buffer.toString('utf8')
        .replace(/^﻿/, '').replace(/\r\n?/g, '\n')
        .split('\n').filter(Boolean);
      if (lines.length < 2) return res.status(400).json({ error: 'CSV is empty' });
      const headers = lines[0].split(',').map(h => h.trim().replace(/^"|"$/g, ''));
      for (let i = 1; i < lines.length; i++) {
        const vals = lines[i].split(',').map(v => v.trim().replace(/^"|"$/g, ''));
        const obj = {};
        headers.forEach((h, idx) => { obj[h] = vals[idx] ?? null; });
        rows.push(obj);
      }
      rows = rows.map(normaliseRowKeys);
      if (c.mapFiscalMonths) {
        if (rows.length) monthYearHeaders = Object.keys(rows[0]);
        rows = rows.map(remapFiscalMonths);
      }
    } else if (fastParseSafe(c, ext)) {
      /* .xlsx, no date columns: stream the sheet XML straight out to a CSV on disk,
         then stream that back in. Never holds more than a chunk of the sheet. */
      const job0 = mtfUploadProgress.get(ackFirst);
      if (job0) job0.parseSubStage = 'Converting workbook…';
      const tmpX = path.join(os.tmpdir(), `mtfup_${Date.now()}.xlsx`);
      const tmpC = `${tmpX}.csv`;
      try {
        fs.writeFileSync(tmpX, req.file.buffer);
        const conv = await xlsxToCsvStream(tmpX, tmpC, {
          dp: -1,                                   // keep full precision; no rounding
          onProgress: n => { if (job0) job0.parseSubStage = `Converted ${n.toLocaleString()} rows…`; },
        });
        if (job0) job0.parseSubStage = `Reading ${conv.rows.toLocaleString()} rows…`;
        rows = await streamCsvToRows(tmpC, normaliseRowKeys);
        console.log(`[aks-trfin-month] ${c.spec.silver}: streamed xlsx -> csv, `
          + `${conv.rows} rows x ${conv.columns} cols, ${(conv.bytes / 1048576).toFixed(1)} MB`);
      } finally {
        for (const f of [tmpX, tmpC]) { try { fs.unlinkSync(f); } catch (_) { /* best effort */ } }
      }
      if (c.mapFiscalMonths) {
        if (rows.length) monthYearHeaders = Object.keys(rows[0]);
        rows = rows.map(remapFiscalMonths);
      }
    } else {
      /* Lean read, same rows: only sheet one (the only sheet read) is parsed,
         and dense / cellHTML:false change storage, not values (object-mode
         sheet_to_json drops blank rows either way, so dense is exact). cellText
         stays on: the object keys come from the header cells' formatted text. */
      const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true, cellHTML: false, dense: true, sheets: 0 });
      const ws = wb.Sheets[wb.SheetNames[0]];
      /* ONE pass, not three. `.map(a).map(b)` allocated a fresh 3.5 M-element array
         for each stage on top of sheet_to_json's own — ~10.5 M objects for a file
         this size. Composing them in a single map drops that to ~7 M and removes
         two full array walks. Same functions, same order, same output. */
      rows = XLSX.utils.sheet_to_json(ws, { defval: null })
        .map(r => normalizeExcelDates(normaliseRowKeys(r)));
      if (c.mapFiscalMonths) {
        if (rows.length) monthYearHeaders = Object.keys(rows[0]);
        rows = rows.map(remapFiscalMonths);
      }
    }

    } catch (perr) {
      const j = mtfUploadProgress.get(ackFirst);
      if (j) { j.status = 'failed'; j.error = `Could not read the file: ${perr.message}`; }
      try { await ops.uploadFail?.(null, perr.message); } catch (_) { /* best effort */ }
      return;
    }

    if (!rows.length) return res.status(400).json({ error: 'File contains no data rows' });
    if (c.aliases) applyAliases(rows, c);

    // An unmapped required column is an actionable 400 echoing the headers
    // found, not a NOT-NULL failure five layers down.
    if (c.requiredCols) {
      const sample = rows[0] || {};
      const missing = c.requiredCols.filter(x => sample[x] == null || sample[x] === '');
      if (missing.length) {
        return res.status(400).json({
          error: `Could not map required column(s): ${missing.join(', ')}. Headers found in file: ` +
                 `${Object.keys(sample).join(', ')}. Rename the column to match, or ask to add an alias.`,
        });
      }
    }

    let fy_year = null;
    if (c.mapFiscalMonths) {
      for (const r of rows) {
        const y = parseInt(r.YEAR, 10);
        if (!isNaN(y) && y > 2000) { fy_year = y; break; }
      }
      if (fy_year == null) fy_year = deriveFyYearFromMonthHeaders(monthYearHeaders);
      if (!rows.some(r => CM_COLS.some(x => r[x] != null))) {
        return res.status(400).json({
          error: 'No month columns found. Use headers Jun, Jul, …, May (plus an optional YEAR column, e.g. 2026).',
        });
      }
    }
    if (c.injectSnapDate) {
      const today = new Date();
      rows = rows.map(r => (r.SNAP_DATE ? r : { ...r, SNAP_DATE: today }));
    }

    const loadId = await ops.uploadStart({
      logicalTable: c.logical, module: 'transfer_in_month',
      fileName, fileBytes: req.file.size, uploadedBy: user,
    });
    const started = Date.now();

    try {
      // ── longFormat (CM source): unpivot to one row per key x month ──
      if (c.longFormat) {
        const lc = c.long;
        const fyUsed = (parseInt(req.body.fy_year, 10) > 2000)
          ? parseInt(req.body.fy_year, 10)
          : ((fy_year && fy_year > 2000) ? fy_year : getCurrentFyYear());
        /* ELT when we can, in-Node when we must. The whole point is to decide
           BEFORE unpivotCmRows runs — once it has built 3.5 M objects the memory
           has already been spent and there is nothing left to save. */
        const ELT_OK = lc.source === 'cm' && !!lc.valueCol
          && Array.isArray(lc.keyCols) && lc.keyCols.length > 0;

        /* The year each slot names — needed by the clamp below and by the labels. */
        const monthYrs = slotYears(rows, fyUsed);

        /* A MONTH PAST THE END OF THE CM WINDOW IS STORED, AND SAID.

           These long tables are keyed by MONTH_YEAR/MONTH_DATE and can hold any
           month; it is the WIDE views over them that show only twelve. Those views
           pivot a JUN…MAY window and used to choose WHICH window from their own
           MAX(MONTH_DATE), so an extra month MOVED the window and everything before
           it fell outside and read NULL — which the monthly engine treats as ZERO
           SALE, not as missing
           (ml-engine/app/algorithms/transfer_in_month.py:258). That is why the load
           could not simply keep every month.

           db-scripts/354 removes the cause: the views now take the year from
           SLV_MTF_MONTH_CALENDAR — the same object the engine reads to build its
           month list — so the window is a property of the PLAN, not of whatever was
           uploaded last. A file may now carry months on both sides of it and every
           one of them is stored under the year it names.

           What the extra months are NOT is visible yet: the wide view still exposes
           twelve slots, so JUN-2027 in a SEP-2026 file sits in the table, correctly
           dated, until the calendar rolls forward to a JUN-2027 window. Saying so is
           the whole point of reporting them — it is the difference between "stored,
           not yet in the window" and the silent year-shift this replaced. */
        // 443: the window is the plan calendar's (mtfWindow), not JUN..MAY.
        // File slot n is the month FISCAL_MONTHS[n] (JUN=0), in year monthYrs[n].
        const win            = await mtfWindow();
        const monthsOutside  = win ? CM_NUMS.filter(n => !inMtfWindow(win, monthYrs[n], ((n + 5) % 12) + 1))
                                            .map(n => `${FISCAL_MONTHS[n]}-${monthYrs[n]}`) : [];
        if (monthsOutside.length) {
          console.log(`[aks-trfin-month] ${c.spec.silver}: ${monthsOutside.join(', ')} stored `
            + `outside the current ${win.from} … ${win.to} CM window`);
        }

        // Month labels come from the WIDE row's populated CM_* slots, so they are
        // known without materialising the long records. Labelled with the SAME
        // per-slot years the unpivot writes, not the slot derivation — these strings
        // are what the progress panel names and what recomputeRevised() scopes a
        // Display upload to, so a label that disagreed with the stored MONTH_YEAR
        // would revise nothing.
        const cmSeen = new Set();
        for (const r of rows) {
          for (let n = 0; n < 12; n++) {
            const v = r[`CM_${n}`];
            if (v != null && v !== '' && !isNaN(parseFloat(v))) cmSeen.add(n);
          }
        }
        const monthsSeen = [...cmSeen].sort((a, b) => a - b)
          .map(n => `${FISCAL_MONTHS[n]}-${monthYrs[n]}`);
        if (!monthsSeen.length) {
          throw badRequest('No data rows found in the uploaded file.');
        }

        // Only built when the in-Node path will actually be used.
        const records = ELT_OK ? null : unpivotCmRows(rows, lc, fyUsed);
        if (records && !records.length) {
          throw badRequest('No data rows found in the uploaded file.');
        }
        /* Reuses the id already acked to the client — minting a second one here
           would leave the browser polling a job nothing ever completes. */
        const jobId = ackFirst;
        mtfUploadProgress.set(jobId, {
          stage: 'inserting', table: c.spec.silver, mode, monthsOutside,
          monthsTotal: monthsSeen.length, monthsDone: 0, currentMonth: monthsSeen[0] || null,
          totalRecords: records ? records.length : rows.length * monthsSeen.length, inserted: 0,
          status: 'running', result: null, error: null,
        });
        res.json({ jobId });

        // Background so a 3M-record file cannot hit the client's 300s timeout.
        // ONE bulkLoad + ONE promote for the whole file, not per month: the
        // promote is REPLACE_SCOPE and already replaces every MONTH_YEAR the
        // file carries, in one statement.
        setImmediate(async () => {
          const job = mtfUploadProgress.get(jobId);
          try {
            const { load, report } = ELT_OK
              ? await unpivotInSnowflake(c, {
                  wideRows: rows, lc, fy: fyUsed, fileName, user, loadId, mode, job,
                })
              : await loadAndPromote(c, {
                  cols: LONG_COLS(lc), rows: records, fileName, user,
                  trigger: 'upload', loadId, mode,
                });
            job.inserted = load.rowsLoaded;
            job.monthsDone = monthsSeen.length;

            // Revised Disp Qty is NOT regenerated here any more (2026-10-06): the
            // user picks the capped seasons and runs it from the Display Qty tab
            // (POST /revised-disp-qty/generate). An upload leaves it as it was.
            const revised = null;

            await ops.uploadFinish(loadId, {
              status: 'SUCCESS', rowsParsed: records ? records.length : load.rowsLoaded,
              rowsLoaded: load.rowsLoaded,
              promoteId: report._promoteId, startedMs: started,
            });
            job.stage = 'done';
            job.status = 'completed';
            job.result = {
              ok: true, inserted: load.rowsLoaded, table: c.spec.silver, mode,
              /* Counted off the WIDE rows, which carry one row per key — so this is
                 correct either way and does not need `records`, which is null on
                 the ELT path because the long rows were never built in Node. */
              stores: new Set(rows.map(r => r[lc.keyCols[0]])).size,
              months: monthsSeen.length, monthsLoaded: monthsSeen, monthsOutside, revised,
            };
          } catch (e) {
            await ops.uploadFinish(loadId, { status: 'FAILED', error: e.message, startedMs: started });
            job.status = 'failed';
            job.error = e.message;
          }
          setTimeout(() => mtfUploadProgress.delete(jobId), 60 * 60 * 1000);
        });
        return;
      }

      // ── Plain tables: synchronous, matching the original ──
      const { load, report } = await loadAndPromote(c, {
        cols: c.cols, rows, fileName, user, trigger: 'upload', loadId, mode,
      });
      await ops.uploadFinish(loadId, {
        status: 'SUCCESS', rowsParsed: rows.length, rowsLoaded: load.rowsLoaded,
        promoteId: report._promoteId, startedMs: started,
      });
      res.json({
        ok: true, inserted: load.rowsLoaded, table: c.spec.silver, mode, fy_year,
        aks: {
          loadId, promoteId: report._promoteId,
          silverRowsAfter: report.silverRowsAfter, assertions: report.assertions,
          ms: Date.now() - started,
        },
      });
    } catch (err) {
      await ops.uploadFinish(loadId, { status: 'FAILED', error: err.message, startedMs: started });
      if (res.headersSent) return;
      res.status(err.status || 500).json({
        error: err.message, loadId,
        ...(err.report ? { report: err.report } : {}),
        ...(err.promoteId ? { promoteId: err.promoteId } : {}),
      });
    }
  }));

function badRequest(msg) { const e = new Error(msg); e.status = 400; return e; }

/* ── POST /import-prdata ────────────────────────────────────────────────────
   Reads the ten mapped workbooks straight off the server's PR DATA folder.
   Mapping copied verbatim, including the exact filename patterns.
   ------------------------------------------------------------------------- */
const PR_DATA_DIR_DEFAULT = path.join(__dirname, '..', '..', '..', '..', 'PR DATA');
const PR_DATA_FILE_MAP = [
  { pattern: /^MONTH\s+CALENDAR\.xlsx$/i,     tableKey: 'month_calendar' },
  { pattern: /^SALE\s+Q\.xlsx$/i,             tableKey: 'sale_qty' },
  { pattern: /^DISP\s+Q\.xlsx$/i,             tableKey: 'disp_qty' },
  { pattern: /^ST\s+STK\s+Q\.xlsx$/i,         tableKey: 'store_stock' },
  { pattern: /^PO-Q\.xlsx$/i,                 tableKey: 'del_pend' },
  { pattern: /^MSA\s+GRT\.xlsx$/i,            tableKey: 'dc_stock' },
  { pattern: /^GRT-CONS%\.xlsx$/i,            tableKey: 'grt_contribution' },
  { pattern: /^STORE\s+COVER\s+DAYS\.xlsx$/i, tableKey: 'store_cover_days' },
];

router.post('/import-prdata', requirePermission(PERM_UPLOAD), asyncHandler(async (req, res) => {
  const prDataDir = process.env.PR_DATA_DIR || PR_DATA_DIR_DEFAULT;
  let files;
  try { files = fs.readdirSync(prDataDir); }
  catch (err) {
    return res.status(500).json({
      ok: false, error: `Cannot read PR DATA directory: ${prDataDir} — ${err.message}`,
    });
  }
  const user = (req.user && req.user.username) || null;
  const xlsxFiles = files.filter(f => /\.xlsx$/i.test(f) && !f.startsWith('~'));
  const results = [];

  for (const fname of xlsxFiles) {
    const match = PR_DATA_FILE_MAP.find(m => m.pattern.test(fname));
    if (!match) { results.push({ file: fname, status: 'skipped', note: 'No table mapping for this file' }); continue; }
    let c;
    try { c = cfg(match.tableKey); }
    catch { results.push({ file: fname, status: 'skipped', note: `No config for key: ${match.tableKey}` }); continue; }

    try {
      // Sheet one only (the only sheet read), no .h strings; values unchanged.
      // Not dense (parseWorkbook's grt / PO-Q parsers keep blank rows) and
      // cellText stays on (object keys, and see the segcont .xlsb read).
      const wb = XLSX.read(fs.readFileSync(path.join(prDataDir, fname)), { type: 'buffer', cellDates: true, cellHTML: false, sheets: 0 });
      const rows = parseWorkbook(wb.Sheets[wb.SheetNames[0]], c);
      if (!rows.length) {
        results.push({ file: fname, table: c.spec.silver, tableKey: match.tableKey, inserted: 0, status: 'empty' });
        continue;
      }
      const loadId = await ops.uploadStart({
        logicalTable: c.logical, module: 'transfer_in_month',
        fileName: fname, uploadedBy: user,
      });
      let inserted;
      if (c.longFormat) {
        let fy = getCurrentFyYear();
        for (const r of rows) { const y = parseInt(r.YEAR, 10); if (y > 2000) { fy = y; break; } }
        const records = unpivotCmRows(rows, c.long, fy);
        const cols = LONG_COLS(c.long);
        const out = await loadAndPromote(c, {
          cols, rows: records, fileName: fname, user, trigger: 'import-prdata', loadId, mode: 'replace',
        });
        inserted = out.load.rowsLoaded;
      } else {
        const out = await loadAndPromote(c, {
          cols: c.cols, rows, fileName: fname, user, trigger: 'import-prdata', loadId, mode: 'replace',
        });
        inserted = out.load.rowsLoaded;
      }
      await ops.uploadFinish(loadId, { status: 'SUCCESS', rowsLoaded: inserted });
      results.push({ file: fname, table: c.spec.silver, tableKey: match.tableKey, inserted, status: 'ok' });
    } catch (err) {
      results.push({ file: fname, table: (c && c.spec.silver) || '?', tableKey: match.tableKey,
                     inserted: 0, status: 'error', error: err.message });
    }
  }
  res.json({ ok: !results.some(r => r.status === 'error'), results, prDataDir });
}));

/* ============================================================================
   REFERENCE READS
   ========================================================================== */
// SSN is mapped back from the sentinel on the way out so responses are identical
// to the original's. See header point 2.
function ssnOutRows(rows) {
  if (!rows.length || !('SSN' in rows[0])) return rows;
  return rows.map(r => (r.SSN === SSN_BLANK ? { ...r, SSN: '' } : r));
}
function dateOutRows(rows, cols) {
  const dcols = cols.filter(x => DATE_COLS.has(x));
  if (!dcols.length) return rows;
  return rows.map(r => {
    const o = { ...r };
    for (const d of dcols) if (o[d] instanceof Date) o[d] = toYMD(o[d]);
    return o;
  });
}

router.get('/ref/:table/distinct', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const c = cfg(req.params.table);
  const col = req.query.col;
  if (!new Set(c.cols).has(col)) return res.status(400).json({ error: `Bad column: ${col}` });
  /* cascading (18-Nov-2026): the list holds only values present under the grid's OTHER column filters */
  const { where: fw, binds } = otherFiltersWhere(req.query.filters, col, new Set(c.cols));
  let where = `WHERE ${sf.q(col)} IS NOT NULL${fw}`;
  if ((req.query.search || '').trim()) {
    where += ` AND ${sf.q(col)}::VARCHAR ILIKE @dlike`;
    binds.dlike = `%${req.query.search.trim()}%`;
  }
  const rows = await sf.query(
    `SELECT DISTINCT ${sf.q(col)} AS V FROM ${SLV}.${c.dbTable} ${where}
     ORDER BY V LIMIT ${DISTINCT_CAP}`, binds);
  res.json({
    values: rows.map(x => (x.V == null ? ''
      : (x.V instanceof Date ? x.V.toISOString() : ssnOut(String(x.V))))),
    capped: rows.length === DISTINCT_CAP,
  });
}));

router.get('/ref/:table', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const c = cfg(req.params.table);
  const exportAll = req.query.all === 'true' || req.query.all === '1';
  const page     = exportAll ? 1 : Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = exportAll ? 999999 : Math.min(500, parseInt(req.query.pageSize, 10) || 100);
  const allowed  = new Set(c.cols);
  const searchable = c.cols.filter(x => !NUM_PATTERN.test(x) && !DATE_COLS.has(x));
  const { where, binds } = buildWhere({
    searchable, search: (req.query.search || '').trim(),
    filters: parseFilters(req.query.filters), allowed,
  });
  const orderBy = buildOrderBy({ sort: req.query.sort, dir: req.query.dir, allowed, fallback: '' });

  const total = Number(await sf.scalar(`SELECT COUNT(*) FROM ${SLV}.${c.dbTable} ${where}`, binds));
  const rows = await sf.query(
    `SELECT ${c.cols.map(sf.q).join(', ')} FROM ${SLV}.${c.dbTable} ${where} ${orderBy}
     LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, binds);
  res.json({ rows: ssnOutRows(dateOutRows(rows, c.cols)), total, page, pageSize });
}));

/* ── GET /long/:table ──────────────────────────────────────────────────────
   Two shapes, as in the original:
     storeWide -> read the WIDE base table directly (one row per key + slots).
                  Paging by key is instant; unpivoting millions of rows and then
                  sorting them is not.
     otherwise -> read the long base table, with the disp_qty grid's extra
                  SSN + REV_DISP_QTY joins.
   ------------------------------------------------------------------------- */
router.get('/long/:table', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const c = cfg(req.params.table);
  if (!c.long) return res.status(400).json({ error: `Unknown long table: ${req.params.table}` });
  const lc = c.long;
  const exportAll = req.query.all === 'true' || req.query.all === '1';
  const page  = exportAll ? 1 : Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = exportAll ? 999999 : Math.min(100000, Math.max(1, parseInt(req.query.limit, 10) || 50));
  const off   = (page - 1) * limit;
  const search = (req.query.search || '').trim();
  const filters = parseFilters(req.query.filters);
  /* SUBTOTAL ROW (Grid Cont%, 25-Nov-2026): ?totals=1 adds `totals` — SUM of every value
     column (the month slots on a wide table) over ALL rows the request matches (search and
     column filters included), not just the page. The grid asks on page 1 only. */
  const withTotals = String(req.query.totals || '') === '1';
  const sumOf = (cols, where, binds) => (withTotals && cols.length
    ? sf.query(`SELECT ${cols.map(x => `SUM(t.${sf.q(x)}) AS ${sf.q(x)}`).join(', ')}
                  FROM ${SLV}.${lc.baseTable} t ${where}`, binds).then(r => r[0] || null)
        .catch(() => null)   // a subtotal must never fail the page itself
    : Promise.resolve(undefined));
  const withTot = (body, totals) => (totals !== undefined ? { ...body, totals } : body);

  if (c.storeWide) {
    const groups = lc.slotGroups || [{ prefix: 'M' }];
    const mCols = groups.flatMap(g => SLOTS.map(i => `${g.prefix}${i}`));
    const keyCols = lc.keyCols;
    const attrCols = lc.attrCols || [];
    const allowed = new Set([...keyCols, ...attrCols]);
    let { where, binds } = buildWhere({
      searchable: [...keyCols, ...attrCols], search, filters, allowed, prefix: 't.',
    });
    const orderBy = buildOrderBy({
      sort: req.query.sort, dir: req.query.dir, allowed,
      fallback: 'ORDER BY ' + keyCols.map(x => `t.${sf.q(x)}`).join(', '), prefix: 't.',
    });
    const sel = [...keyCols, ...attrCols, ...mCols, 'UPDATED_AT'].map(x => `t.${sf.q(x)}`).join(', ')
      + `, TO_VARCHAR(t.FIRST_MONTH_DATE, 'YYYY-MM-DD') AS FIRST_MONTH_DATE`;

    /* Contribution % tables: each row also carries its GROUP's total per month
       (T0..T11 = the shares of every sub-value in the same Store/RDC × Category
       [× Season], summed), so the grid can show whether the split adds to 100%.
       Summed over the WHOLE group in the table, not the page or the filter, so a
       group cut across two pages still shows its true total. `offOnly=1` keeps
       only rows whose group misses 100% in some month. */
    const grp = contGroupCols(c);
    if (grp) {
      if (req.query.offOnly === '1' || req.query.offOnly === 'true') {
        const g = grp.map(x => sf.q(x)).join(', ');
        const cond = `(${grp.map(x => `t.${sf.q(x)}`).join(', ')}) IN (
          SELECT ${g} FROM ${SLV}.${lc.baseTable} GROUP BY ${g} HAVING ${contOffHaving()})`;
        where = where && where.trim() ? `${where} AND ${cond}` : `WHERE ${cond}`;
      }
      const [total, totals] = await Promise.all([fastCount(lc.baseTable, where, binds), sumOf(mCols, where, binds)]);
      const g = grp.map(x => sf.q(x)).join(', ');
      const on = grp.map(x => `s.${sf.q(x)} = p.${sf.q(x)}`).join(' AND ');
      const outOrder = orderBy.replace(/\bt\./g, 'p.');
      const data = await sf.query(
        `WITH pg AS (
           SELECT ${sel} FROM ${SLV}.${lc.baseTable} t ${where} ${orderBy}
            LIMIT ${limit} OFFSET ${off}
         ),
         s AS (
           SELECT ${g}, ${SLOTS.map(i => `SUM(M${i}) AS T${i}`).join(', ')}
             FROM ${SLV}.${lc.baseTable}
            WHERE (${g}) IN (SELECT DISTINCT ${g} FROM pg)
            GROUP BY ${g}
         )
         SELECT p.*, ${SLOTS.map(i => `s.T${i}`).join(', ')}
           FROM pg p LEFT JOIN s ON ${on}
         ${outOrder}`, binds);
      return res.json(withTot({ data: ssnOutRows(data), total, page, limit }, totals));
    }

    const [total, totals] = await Promise.all([fastCount(lc.baseTable, where, binds), sumOf(mCols, where, binds)]);
    const data = await sf.query(
      `SELECT ${sel} FROM ${SLV}.${lc.baseTable} t ${where} ${orderBy}
       LIMIT ${limit} OFFSET ${off}`, binds);
    return res.json(withTot({ data: ssnOutRows(data), total, page, limit }, totals));
  }

  const valueCols = lc.valueCols || [lc.valueCol];
  const baseCols = [...lc.keyCols, ...(lc.attrCols || []), 'MONTH_YEAR', ...valueCols,
                    ...(lc.snapDate ? ['SNAP_DATE'] : []), 'UPDATED_AT'];
  const selCols = baseCols.map(x => `t.${sf.q(x)}`);
  const allowed = new Set(baseCols);
  const { where, binds } = buildWhere({
    searchable: [...lc.keyCols, ...(lc.attrCols || []), 'MONTH_YEAR'], search, filters,
    allowed, prefix: 't.',
  });
  // MONTH_YEAR is deliberately NOT in the default sort: it is functionally
  // determined by MONTH_DATE ('JUN-2026' <-> 2026-06-01), so it can never break
  // a tie, and including it forced a full sort in the original.
  const orderBy = buildOrderBy({
    sort: req.query.sort, dir: req.query.dir, allowed,
    fallback: 'ORDER BY ' + [...lc.keyCols, 'MONTH_DATE'].map(x => `t.${sf.q(x)}`).join(', '),
    prefix: 't.', monthDateFor: 'MONTH_DATE',
  });
  const [total, totals] = await Promise.all([fastCount(lc.baseTable, where, binds), sumOf(valueCols, where, binds)]);

  /* THE DISPLAY GRID SHOWS THE WHOLE DERIVATION, NOT JUST THE ANSWER.
     Four columns are joined onto it, none of which live in SLV_MTF_DISP_QTY:
       SSN            the season, which picks the Revised branch
       SALE_QTY       the SAME month's sale — comparison only
       SALE_NEXT_12   sale of M+1 … M+6 (REV_CAP_MONTHS), the cap for capped seasons
       REV_DISP_QTY   the stored result
     So a blank Revised cell can be read on the page instead of guessed at.

     Paged FIRST, enriched SECOND. SALE_NEXT_12 is a non-equi (date-range) join,
     and running it against the whole 3.7M-row table to then throw away all but
     fifty rows is the difference between a grid and a stall. The `pg` CTE
     applies the same WHERE, ORDER BY and LIMIT the plain path does, so what is
     enriched is exactly the page. The outer ORDER BY repeats it because a join
     does not preserve row order. */
  if (req.params.table === 'disp_qty') {
    const pgCols = [...baseCols, 'MONTH_DATE'];
    const outOrder = buildOrderBy({
      sort: req.query.sort, dir: req.query.dir, allowed,
      fallback: 'ORDER BY ' + [...lc.keyCols, 'MONTH_DATE'].map(x => `p.${sf.q(x)}`).join(', '),
      prefix: 'p.', monthDateFor: 'MONTH_DATE',
    });
    const dispData = await sf.query(
      `WITH pg AS (
         SELECT ${pgCols.map(x => `t.${sf.q(x)}`).join(', ')}
           FROM ${SLV}.${lc.baseTable} t ${where} ${orderBy}
          LIMIT ${limit} OFFSET ${off}
       ),
       n12 AS (
         SELECT p.ST_CD, p.MAJ_CAT, p.MONTH_YEAR, SUM(s.SALE_QTY) AS SALE_NEXT_12
           FROM pg p
           JOIN ${SLV}.SLV_MTF_SALE_QTY_LONG s
             ON  s.ST_CD = p.ST_CD AND s.MAJ_CAT = p.MAJ_CAT
             AND s.MONTH_DATE >  p.MONTH_DATE
             AND s.MONTH_DATE <= DATEADD(MONTH, ${REV_CAP_MONTHS}, p.MONTH_DATE)
          GROUP BY 1, 2, 3
       )
       SELECT ${baseCols.map(x => `p.${sf.q(x)}`).join(', ')},
              ph.SSN, sq.SALE_QTY, n12.SALE_NEXT_12, r.REV_DISP_QTY
         FROM pg p
         LEFT JOIN ${SLV}.SLV_DIM_PRODUCT ph ON ph.MAJ_CAT = p.MAJ_CAT   -- product master: same SSN the revised calc uses
         LEFT JOIN ${SLV}.SLV_MTF_SALE_QTY_LONG sq
           ON sq.ST_CD = p.ST_CD AND sq.MAJ_CAT = p.MAJ_CAT AND sq.MONTH_YEAR = p.MONTH_YEAR
         LEFT JOIN n12
           ON n12.ST_CD = p.ST_CD AND n12.MAJ_CAT = p.MAJ_CAT AND n12.MONTH_YEAR = p.MONTH_YEAR
         LEFT JOIN ${SLV}.SLV_MTF_REVISED_DISP_QTY r
           ON r.ST_CD = p.ST_CD AND r.MAJ_CAT = p.MAJ_CAT AND r.MONTH_YEAR = p.MONTH_YEAR
       ${outOrder}`, binds);
    return res.json(withTot({ data: ssnOutRows(dispData), total, page, limit }, totals));
  }

  const data = await sf.query(
    `SELECT ${selCols.join(', ')} FROM ${SLV}.${lc.baseTable} t ${where} ${orderBy}
     LIMIT ${limit} OFFSET ${off}`, binds);
  res.json(withTot({ data: ssnOutRows(data), total, page, limit }, totals));
}));

router.get('/long/:table/distinct', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const c = cfg(req.params.table);
  if (!c.long) return res.status(400).json({ error: `Unknown long table: ${req.params.table}` });
  const lc = c.long;
  const valueCols = lc.valueCols || [lc.valueCol];
  const allowed = c.storeWide
    ? new Set([...lc.keyCols, ...(lc.attrCols || [])])
    : new Set([...lc.keyCols, ...(lc.attrCols || []), 'MONTH_YEAR', ...valueCols,
               ...(lc.snapDate ? ['SNAP_DATE'] : []), 'UPDATED_AT']);
  const col = req.query.col;
  if (!allowed.has(col)) return res.status(400).json({ error: `Bad column: ${col}` });
  /* cascading (18-Nov-2026): the list holds only values present under the grid's OTHER column filters */
  const { where: fw, binds } = otherFiltersWhere(req.query.filters, col, allowed, 't.');
  let where = `WHERE t.${sf.q(col)} IS NOT NULL${fw}`;
  if ((req.query.search || '').trim()) {
    where += ` AND t.${sf.q(col)}::VARCHAR ILIKE @dlike`;
    binds.dlike = `%${req.query.search.trim()}%`;
  }
  const rows = await sf.query(
    `SELECT DISTINCT t.${sf.q(col)} AS V FROM ${SLV}.${lc.baseTable} t ${where}
     ORDER BY V LIMIT ${DISTINCT_CAP}`, binds);
  res.json({
    values: rows.map(x => (x.V == null ? ''
      : (x.V instanceof Date ? x.V.toISOString() : ssnOut(String(x.V))))),
    capped: rows.length === DISTINCT_CAP,
  });
}));

router.delete('/long/:table', requirePermission(PERM_UPLOAD), asyncHandler(async (req, res) => {
  const c = cfg(req.params.table);
  if (!c.long) return res.status(400).json({ error: `Unknown long table: ${req.params.table}` });
  const { month } = req.query;
  if (!month) return res.status(400).json({ error: 'month param required (e.g. JUN-2026)' });
  if (c.storeWide) {
    return res.status(400).json({
      error: 'Delete-by-month is not supported for wide contribution tables. ' +
             'Use Truncate, or re-upload with Replace Month.',
    });
  }
  const m = month.trim().toUpperCase();
  const r = await sf.query(
    `DELETE FROM ${SLV}.${c.long.baseTable} WHERE MONTH_YEAR = @m`, { m }, { warehouse: LOAD_WH });
  res.json({ success: true, deleted: Number(r?.[0]?.['number of rows deleted'] ?? 0), month: m });
}));

router.delete('/truncate/:table', requirePermission(PERM_UPLOAD), asyncHandler(async (req, res) => {
  const c = cfg(req.params.table);
  // The Silver TABLE(s) only. c.dbTable may be a VIEW, which cannot be truncated
  // — the original guards with OBJECT_ID for the same reason.
  const targets = [...new Set([c.long ? c.long.baseTable : c.spec.silver, c.spec.silver])]
    .filter(Boolean);
  const truncated = [];
  for (const t of targets) {
    const isTable = Number(await sf.scalar(`
      SELECT COUNT(*) FROM ${sf.CFG.database}.INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = 'AKS_SILVER' AND TABLE_NAME = @t AND TABLE_TYPE = 'BASE TABLE'`,
      { t: t.toUpperCase() }));
    if (isTable) { await sf.query(`TRUNCATE TABLE ${SLV}.${t}`); truncated.push(t); }
  }
  res.json({ success: true, truncated });
}));

/* ============================================================================
   FETCH FROM A PLAN — Quantity Data ▸ Sale Qty and Display Qty
   ----------------------------------------------------------------------------
   GET /plan-fetch/:table/preview and POST /plan-fetch/:table, for two slugs.
   They replace a manual Excel round-trip: today these two tables are fed by
   somebody exporting a plan, dropping the file in the PR DATA folder and
   uploading it through this very page. Both plans already live in Snowflake, so
   the file is pure ceremony — and a stale one is invisible.

     sale_qty  AKS_GOLD.VW_MONTH_PLAN_LIVE   (db-scripts/349) WITH_STR_FINAL_Q
               the newest SAVED month-plan session per FY, at
               FY × FY_MONTH × ST_CD × MAJ_CAT. The same object the Month Plan
               Live page reads, so a figure loaded here can be pointed at on a
               screen. Newest SAVED, not newest APPROVED — SESSION_STATUS travels
               with the answer, because "the plan procurement is acting on" is a
               different question (AKS_SILVER.V_AKS_TRF_SALE_QTY, db-scripts/342).

     disp_qty  AKS_GOLD.VW_SP_INITIAL_DISP_Q                  INITIAL_DISP_Q
               the saved Space Plan initial display quantity, at
               PLAN_MONTH × ST_CD × MAJ_CAT. Provenance here is PER MONTH, not
               per session: each month carries the SPACE_PLAN_… save it came
               from, and they are genuinely different runs (measured: seven
               distinct saves across the twelve months).

   ONE implementation, because the two are the same operation — read a plan
   view, rescale, upsert into the month-keyed table, recompute what depends on
   it. What differs is declared in PLAN_FETCH_CFG and nothing else.

   -- FOUR THINGS THAT MAKE THIS MORE THAN AN INSERT --------------------------
   ----------------------------------------------------------------------------
   (1) UNITS. Both target columns are in THOUSANDS of units. Nothing in either
       column name says so and the values look like typos — 0.0304 against a
       plan figure of 30.4. Measured independently for each, as MEDIAN(plan /
       stored) over the overlapping non-zero cells:

         SALE_QTY  1000.00 exactly over 938,005 cells  (db-scripts/341)
         DISP_QTY  1000.00 exactly over 710,060 cells  (2026-09-09)

       So both divide by 1,000. Load either raw and the monthly engine plans a
       thousand times the quantity.

   (2) A GAP READS AS ZERO, SO ONLY THE MONTHS A PLAN HAS ARE TOUCHED. The
       monthly family pivots a TWELVE-month window anchored on JUNE, not on the
       Apr–Mar fiscal year, so it straddles two FYs and no single plan fills it.
       The engine does `float(row.get(f'CM_{n}') or 0)`
       (ml-engine/app/algorithms/transfer_in_month.py:258), so an absent month is
       ZERO SALE, not missing. The UPSERT below gives the right behaviour for
       free: a MERGE only ever visits the keys its source supplies.

   (3) A MONTH OUTSIDE THE WINDOW WOULD MOVE THE WINDOW. `clampWindow`.
       VW_SP_INITIAL_DISP_Q covers Jul-2026…Jun-2027; the table's window is
       Jun-2026…May-2027. JUN-2027 is one month past the end, and loading it is
       not merely useless — the window anchor is `MAX(MONTH_DATE)` of the table
       itself, read the same way by recomputeRevised() and by the wide sale
       view. MEASURED 2026-09-09:

         today                       MAX = 2027-05-01 -> window opens 2026-06-01
         with JUN-2027 loaded        MAX = 2027-06-01 -> window opens 2027-06-01

       That second window contains one month of data and none of the plan, so
       Revised Disp Qty would quietly stop covering anything real. Out-of-window
       months are therefore SKIPPED, counted, and named in the preview rather
       than dropped in silence.

   (4) IT GOES THROUGH BRONZE, LIKE A FILE. The obvious build is one INSERT into
       Silver. Going through Bronze + promote() instead costs one extra statement
       and buys the whole upload contract: the registry's merge mode, the
       promote assertions, and an UPLOAD_LOG + PROMOTE_LOG pair — which is what
       the panel's "Last loaded …" line reads. Write Silver directly and that
       line keeps naming the old spreadsheet while the data underneath is
       plan-derived, which is precisely the confusion this route exists to end.
       SRC_FILE therefore records the view name, not a filename.

   -- UPSERT, NOT REPLACE -----------------------------------------------------
   ----------------------------------------------------------------------------
   This overrides each table's registry mode (REPLACE_SCOPE) to MERGE, which is
   why aksPromote now permits MERGE as an applyMode override. REPLACE_SCOPE
   would delete the whole month before re-inserting only what the plan carries,
   and neither plan covers the table's universe:

     sale_qty  70,413 cells / 10,059 store × cat pairs in the plan's months have
               no plan row — 17 stores and 4 maj-cats the session lacks.
     disp_qty  102,602 cells per month: the Space Plan covers 454 of the 666
               stores and 422 of the 439 categories.

   Under a replace those all go to zero sale. Under an upsert they are simply
   not visited.

   A FILE and a PLAN mean opposite things by omission, which is why this does
   not reuse the panel's Upload Mode. A row missing from an uploaded file means
   "this row is gone" — replacing the month is right. A row missing from the
   plan means "this plan does not cover it", and the last thing anyone knew
   about it is still a better answer than zero.

   MERGE also removes a failure mode the replace had: REPLACE_SCOPE deletes and
   then inserts through sf.batch, which is a SEQUENCE and not a transaction, so
   a fetch that died in between would leave those months empty. A MERGE cannot
   delete anything.

   The cost of the trade, stated because it is real: the untouched cells now
   hold values from an OLDER plan run than the rest of their month. They are not
   indistinguishable, though — a MERGE stamps UPDATED_AT only on the rows it
   touches, so the panel's "Updated" column separates plan-refreshed rows from
   carried-forward ones, and /preview reports the split before the click.

   -- REVISED DISP QTY IS RECOMPUTED AFTER EITHER FETCH ------------------------
   ----------------------------------------------------------------------------
   SLV_MTF_REVISED_DISP_QTY is DERIVED, and it derives from BOTH of these
   tables:

     SSN IN (OC, W, PW) -> MAX( MIN(DISP_M, sale over M+1 … M+6), 0 )   (REV_CAP_MONTHS; was 12)
     else               -> MAX( DISP_M, 0 )

   So a Display fetch changes DISP_M directly, and a Sale fetch changes the
   twelve-month cap of every display month before it. Either one leaves the
   stored revised quantity describing inputs that no longer exist — silently,
   because nothing about a stale REV_DISP_QTY looks wrong.

   Since 2026-10-06 neither fetch regenerates it: the user re-runs it from the
   Display Qty tab's "Revised Disp Q" dialog, choosing which seasons are capped.
   It always rebuilds the WHOLE window, because changing sale in month X
   invalidates the revised value of months X-12 … X-1.
   ========================================================================== */

/* What differs between the two fetches. Everything else is shared below.

     view          the plan view to read
     qtyCol        its quantity column (also the label shown in the response)
     qtyExpr       optional SQL used instead of qtyCol when the column varies by month
     monthExpr     SQL producing 'MON-YYYY' from that view's own month column
     valueCol      the target's quantity column
     loadedCols    exactly what the Bronze INSERT writes, and therefore exactly
                   what the MERGE may UPDATE. Anything omitted is PRESERVED on a
                   matched row — see the loadedCols contract in aksPromote.
     fyCol         a fiscal-year column to filter and offer as a picker, or null
                   when the view has none
     sourceExpr    per-month provenance, or null when provenance is per session
     clampWindow   drop months outside the target's Jun→May window (point 3)  */
const PLAN_FETCH_SCALE = 1000;      // plan units -> the tables' THOUSANDS

const PLAN_FETCH_CFG = {
  sale_qty: {
    label: 'Sale Qty',
    // Since db-scripts/413: the approved month plan's own table, not the view.
    view: `${GLD}.GLD_MONTH_PLAN_APPROVED`,
    // Same rows plus SESSION_STATUS (save log), for the provenance reads only.
    statusView: `(SELECT p.*, COALESCE(UPPER(TRIM(l.STATUS)), 'NOT REVIEWED') AS SESSION_STATUS FROM ${GLD}.GLD_MONTH_PLAN_APPROVED p LEFT JOIN ${OPS}.MONTH_PLAN_SAVE_LOG l ON l.SESSION_ID = p.SESSION_ID)`,
    qtyCol: 'WITH_STR_FINAL_Q (JAN: WITH_STR_REV_QTY)',
    /* January takes the "January REV (WO / W/ STR)" block's With STR REV-QTY
       (db-scripts/543: Q x ASP / REV-ASP for W / PW, = Q for other seasons and
       the kept categories). That column is NULL in every other month. A
       January row without it loads as 0 — no fallback to FINAL_Q. */
    qtyExpr: `IFF(UPPER(MONTH_YEAR) LIKE 'JAN-%', COALESCE(WITH_STR_REV_QTY, 0), WITH_STR_FINAL_Q)`,
    monthExpr: 'UPPER(MONTH_YEAR)',
    valueCol: 'SALE_QTY',
    loadedCols: ['ST_CD', 'MAJ_CAT', 'MONTH_YEAR', 'MONTH_DATE', 'SALE_QTY', 'UPDATED_AT'],
    // SSN and CREATED_AT are deliberately absent: the view carries no season and
    // both are NULL on all 3.5M rows today — but "the source did not say" must
    // not become "set it to NULL" the day either is backfilled.
    bronzeCols: ['ST_CD', 'MAJ_CAT', 'SSN', 'MONTH_YEAR', 'MONTH_DATE', 'SALE_QTY',
                 'UPDATED_AT', 'LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY'],
    bronzeVals: ['s.ST_CD', 's.MAJ_CAT', 'NULL', 's.MONTH_YEAR', 's.MONTH_DATE', 's.QTY',
                 'n.IST_NOW', '@lid', 'n.IST_NOW', '@file', '@usr'],
    fyCol: 'FY',
    sourceExpr: null,
    clampWindow: false,
  },
  disp_qty: {
    label: 'Display Qty',
    view: `${GLD}.VW_SP_INITIAL_DISP_Q`,
    qtyCol: 'INITIAL_DISP_Q',
    /* PLAN_MONTH is 'OCT-26', the table is 'OCT-2026'. The century is built by
       concatenation rather than TO_DATE(…, 'MON-YY'), whose two-digit pivot is a
       session parameter — the same class of trap that turned '04-Feb-17' into
       year 0017 on a COPY (ref_sf_copy_date_auto_century). Format asserted:
       every one of the 12 values matches ^[A-Z]{3}-[0-9]{2}$. */
    monthExpr: `UPPER(SPLIT_PART(PLAN_MONTH, '-', 1)) || '-20' || SPLIT_PART(PLAN_MONTH, '-', 2)`,
    valueCol: 'DISP_QTY',
    loadedCols: ['ST_CD', 'MAJ_CAT', 'MONTH_YEAR', 'MONTH_DATE', 'DISP_QTY', 'UPDATED_AT'],
    bronzeCols: ['ST_CD', 'MAJ_CAT', 'MONTH_YEAR', 'MONTH_DATE', 'DISP_QTY',
                 'UPDATED_AT', 'LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY'],
    bronzeVals: ['s.ST_CD', 's.MAJ_CAT', 's.MONTH_YEAR', 's.MONTH_DATE', 's.QTY',
                 'n.IST_NOW', '@lid', 'n.IST_NOW', '@file', '@usr'],
    fyCol: null,                     // this view has no fiscal year
    sourceExpr: 'SOURCE_TABLE',      // provenance is per month here
    clampWindow: true,               // MUST — see point (3)
  },
};

function planFetchCfg(slug) {
  const f = PLAN_FETCH_CFG[slug];
  if (!f) {
    const e = new Error(
      `No plan fetch is defined for "${slug}". Only ${Object.keys(PLAN_FETCH_CFG).join(' and ')} `
      + 'are fed by a plan; every other table on this page comes from a file.');
    e.status = 400;
    throw e;
  }
  const c = cfg(slug);
  return { ...f, slug, c, target: `${SLV}.${c.long.baseTable}` };
}

/* The rows a fetch would load, exactly as the Bronze INSERT will build them.
   ONE definition, used by the preview and by the load, so the two can never
   disagree about which months or which arithmetic are in play.

   The GROUP BY is defensive rather than load-bearing: both views are already one
   row per (ST_CD, MAJ_CAT, month) — asserted for the plan view, 2,298,366 rows
   for 2,298,366 distinct keys. It matters that it stays that way; see the
   overlap guard, which exists because a SUM over two plans is silent. */
function planFetchSource(f, { fyBind = false, monthsBind = null, windowY = null } = {}) {
  const where = [
    fyBind && f.fyCol ? `TRIM(${f.fyCol}) = @fy` : null,
    monthsBind && monthsBind.length
      ? `(${f.monthExpr}) IN (${monthsBind.map((_, i) => `@m${i}`).join(', ')})` : null,
  ].filter(Boolean);
  const clamp = f.clampWindow && windowY != null ? mtfWindowSql(windowY, 'b.MONTH_DATE') : null;
  /* The month label is projected by an INNER select and grouped by NAME outside
     it. That is not tidiness. `||` is left-associative, so for a monthExpr that
     is itself a concatenation — disp_qty builds 'OCT-2026' out of 'OCT-26' —
     `'01-' || A || '-20' || B` parses as `(('01-' || A) || '-20') || B`, which
     does NOT contain the grouped subtree `(A || '-20') || B`. Snowflake then
     rejects the whole query ("neither an aggregate nor in the group by clause",
     naming the raw column). Measured against the live view. Evaluating the
     expression once also means a future monthExpr cannot reintroduce this. */
  return `
    SELECT b.ST_CD,
           b.MAJ_CAT,
           b.MONTH_YEAR,
           b.MONTH_DATE,
           /* THOUSANDS. See point (1) in the header — measured, not assumed. */
           SUM(COALESCE(b.Q, 0)) / ${PLAN_FETCH_SCALE} AS QTY
      FROM (
        SELECT ST_CD,
               MAJ_CAT,
               (${f.monthExpr})                                   AS MONTH_YEAR,
               TO_DATE('01-' || (${f.monthExpr}), 'DD-MON-YYYY')  AS MONTH_DATE,
               ${f.qtyExpr || f.qtyCol}                           AS Q
          FROM ${f.view}
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ) b
     ${clamp ? `WHERE ${clamp}` : ''}
     GROUP BY b.ST_CD, b.MAJ_CAT, b.MONTH_YEAR, b.MONTH_DATE`;
}

/* Bind the optional FY / months filter the same way for both routes. */
function planFetchBinds(req, f) {
  const src    = req.method === 'GET' ? req.query : (req.body || {});
  const fy     = f.fyCol ? String(src.fy || '').trim() : '';
  const months = (Array.isArray(src.months) ? src.months : String(src.months || '').split(','))
    .map(m => String(m).trim().toUpperCase()).filter(Boolean);
  const binds  = {};
  if (fy) binds.fy = fy;
  months.forEach((m, i) => { binds[`m${i}`] = m; });
  return { fy, months, binds, sqlOpts: { fyBind: !!fy, monthsBind: months } };
}

/* THE WIDE VIEWS' WINDOW (db-scripts/443): slot 0 is the plan calendar's FIRST
   month and the window runs MTF_WINDOW_SLOTS months from it — the twelve
   calendar months plus three of look-ahead. Until 443 it was a JUN..MAY window,
   and a calendar starting in October (OCT-26..SEP-27) lost JUN..SEP-27 off its
   end: those months read as zero sale. ml-engine reads the same window through
   app/utils/mtf_window.py; the two must agree.

   Returns { start: 'YYYY-MM-01', startIdx, from: 'OCT-2026', to: 'DEC-2027' },
   or null for an empty calendar — where there is no window, and a clamp must
   not invent one or a first-ever load would refuse itself. */
const MTF_WINDOW_SLOTS = 15;
async function mtfWindow() {
  const r = await sf.queryOne(`SELECT MIN(MONTH_ID) AS M FROM ${SLV}.SLV_MTF_MONTH_CALENDAR`);
  const mid = Number(r && r.M);
  if (!mid) return null;
  const y = Math.floor(mid / 100), m = mid % 100;
  const startIdx = y * 12 + (m - 1);
  const endIdx = startIdx + MTF_WINDOW_SLOTS - 1;
  return {
    start: `${y}-${String(m).padStart(2, '0')}-01`, startIdx,
    from: `${MON3_UP[m - 1]}-${y}`,
    to: `${MON3_UP[endIdx % 12]}-${Math.floor(endIdx / 12)}`,
  };
}
const inMtfWindow = (w, year, month) => {
  const i = year * 12 + (month - 1);
  return i >= w.startIdx && i < w.startIdx + MTF_WINDOW_SLOTS;
};
const mtfWindowSql = (w, col) =>
  `${col} >= '${w.start}'::DATE AND ${col} < DATEADD(MONTH, ${MTF_WINDOW_SLOTS}, '${w.start}'::DATE)`;
// The fetch's window is the views' window — one definition for both.
const planWindowYear = () => mtfWindow();

/* The fiscal years this view can answer for — what the FY picker offers.

   It exists because ONE PLAN CANNOT FILL THE WINDOW and two can. The window runs
   Jun→May; FY 2026-27 supplies Sep-2026…Mar-2027 of it, and the only thing that
   can ever supply Apr-2027 and May-2027 is an FY 2027-28 plan. Fetching once per
   year is therefore the normal way to cover the window, and the upsert is what
   makes the second run safe: the years touch disjoint months, so neither can
   undo the other.

   Deliberately NOT filtered by the caller's selection — the picker has to keep
   listing the years you did not choose. Empty for a view with no FY column. */
function planFyOptionsSql(f) {
  if (!f.fyCol) return null;
  return `
    SELECT TRIM(${f.fyCol})                                        AS FY,
           COUNT(*)                                                AS PLAN_ROWS,
           COUNT(DISTINCT (${f.monthExpr}))                          AS MONTHS,
           MIN(TO_DATE('01-' || (${f.monthExpr}), 'DD-MON-YYYY'))    AS FIRST_MONTH,
           MAX(TO_DATE('01-' || (${f.monthExpr}), 'DD-MON-YYYY'))    AS LAST_MONTH,
           ANY_VALUE(SESSION_ID)                                   AS SESSION_ID,
           ANY_VALUE(SESSION_STATUS)                               AS SESSION_STATUS,
           ${IST_TXT('ANY_VALUE(SAVED_AT)')}                       AS SAVED_AT,
           ANY_VALUE(SAVED_BY)                                     AS SAVED_BY
      FROM ${f.statusView || f.view}
     GROUP BY TRIM(${f.fyCol})
     ORDER BY TRIM(${f.fyCol})`;
}

/* A month claimed by TWO fiscal years, which must never happen and must never
   pass silently if it does.

   planFetchSource groups on (ST_CD, MAJ_CAT, month) with a SUM. Within one FY
   that SUM is a no-op — the view is one row per key, asserted. ACROSS two FYs it
   would ADD both plans into one cell and double the quantity, with no error
   anywhere and a number that looks merely high. Fiscal years partition the
   calendar, so this returns nothing today (checked 2026-09-09) and is here for
   the day some session is saved under a mislabelled FY. */
function planFyOverlapSql(f) {
  if (!f.fyCol) return null;
  return `
    SELECT (${f.monthExpr})                      AS MONTH_YEAR,
           COUNT(DISTINCT TRIM(${f.fyCol}))      AS FYS,
           LISTAGG(DISTINCT TRIM(${f.fyCol}), ', ') AS FY_LIST
      FROM ${f.view}
     GROUP BY (${f.monthExpr})
    HAVING COUNT(DISTINCT TRIM(${f.fyCol})) > 1`;
}

/* GET /plan-fetch/:table/preview — what a fetch would do, before it does it.
   Provenance, the update / insert / carry split per month, and every month the
   fetch will NOT touch and why. Read-only. */
router.get('/plan-fetch/:table/preview', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const f = planFetchCfg(req.params.table);
  const { fy, months, binds, sqlOpts } = planFetchBinds(req, f);
  const windowY = f.clampWindow ? await planWindowYear(f) : null;
  const source  = planFetchSource(f, { ...sqlOpts, windowY });
  const T       = f.target;

  const session = f.fyCol ? await sf.queryOne(`
    SELECT ANY_VALUE(SESSION_ID) AS SESSION_ID, ANY_VALUE(SESSION_STATUS) AS SESSION_STATUS,
           ${IST_TXT('ANY_VALUE(SAVED_AT)')} AS SAVED_AT, ANY_VALUE(SAVED_BY) AS SAVED_BY,
           COUNT(DISTINCT SESSION_ID) AS SESSIONS, COUNT(DISTINCT TRIM(FY)) AS FYS,
           ANY_VALUE(TRIM(FY)) AS FY
      FROM ${f.statusView || f.view} ${fy ? 'WHERE TRIM(FY) = @fy' : ''}`, fy ? { fy } : {}) : null;

  /* The upsert, split the way it will actually land: a plan row whose key the
     table already holds is an UPDATE, one it does not is an INSERT, and a row
     the table holds that the plan has no line for is CARRIED — untouched, and
     therefore left at whatever the last spreadsheet said. Three numbers rather
     than one, because "2.3M rows loaded" hides all three. */
  const byMonth = await sf.query(`
    SELECT s.MONTH_YEAR, s.MONTH_DATE,
           COUNT(*)                                       AS PLAN_CELLS,
           SUM(s.QTY)                                     AS PLAN_KQTY,
           COUNT(u.ST_CD)                                 AS TO_UPDATE,
           COUNT(*) - COUNT(u.ST_CD)                      AS TO_INSERT,
           (SELECT COUNT(*) FROM ${T} x WHERE x.MONTH_YEAR = s.MONTH_YEAR) AS EXISTING_CELLS,
           (SELECT COUNT(*) FROM ${T} x WHERE x.MONTH_YEAR = s.MONTH_YEAR) - COUNT(u.ST_CD)
                                                          AS CARRIED
      FROM (${source}) s
      LEFT JOIN ${T} u
        ON u.ST_CD = s.ST_CD AND u.MAJ_CAT = s.MAJ_CAT AND u.MONTH_YEAR = s.MONTH_YEAR
     GROUP BY s.MONTH_YEAR, s.MONTH_DATE
     ORDER BY s.MONTH_DATE`, binds);

  /* The rows the plan is silent about, inside the months it does cover. The
     upsert keeps them, which is the point — but they then hold an OLDER plan's
     numbers than the cells beside them, so the count belongs on screen. Under a
     replace these would be deleted and read as zero. */
  const carried = await sf.queryOne(`
    SELECT COUNT(*)                                        AS CELLS,
           COUNT(DISTINCT u.ST_CD || '|' || u.MAJ_CAT)     AS KEYS,
           COUNT(DISTINCT u.ST_CD)                         AS STORES,
           COUNT(DISTINCT u.MAJ_CAT)                       AS MAJ_CATS,
           COALESCE(SUM(u.${f.valueCol}), 0)               AS KQTY
      FROM ${T} u
      JOIN (SELECT DISTINCT MONTH_YEAR FROM (${source})) m ON m.MONTH_YEAR = u.MONTH_YEAR
      LEFT JOIN (${source}) s
        ON s.ST_CD = u.ST_CD AND s.MAJ_CAT = u.MAJ_CAT AND s.MONTH_YEAR = u.MONTH_YEAR
     WHERE s.ST_CD IS NULL`, binds);

  // Months the table holds that this fetch does not reach — they keep whatever
  // the last spreadsheet said, which is the honest answer and not a fault.
  const untouched = await sf.query(`
    SELECT MONTH_YEAR, COUNT(*) AS CELLS FROM ${T}
     WHERE MONTH_YEAR NOT IN (SELECT DISTINCT MONTH_YEAR FROM (${source}))
     GROUP BY MONTH_YEAR ORDER BY TO_DATE('01-' || MONTH_YEAR, 'DD-MON-YYYY')`, binds);

  /* Months the PLAN holds that the clamp refuses — see point (3). Reported
     rather than dropped quietly, because "the view has twelve months and only
     eleven loaded" is otherwise an unanswerable question. */
  const skipped = f.clampWindow && windowY != null ? await sf.query(`
    SELECT b.MONTH_YEAR, COUNT(*) AS CELLS
      FROM (
        SELECT (${f.monthExpr})                                   AS MONTH_YEAR,
               TO_DATE('01-' || (${f.monthExpr}), 'DD-MON-YYYY')  AS MONTH_DATE
          FROM ${f.view}
      ) b
     WHERE NOT (${mtfWindowSql(windowY, 'b.MONTH_DATE')})
     GROUP BY b.MONTH_YEAR, b.MONTH_DATE
     ORDER BY b.MONTH_DATE`) : [];

  /* Per-month provenance, for a view whose months come from different saves —
     VW_SP_INITIAL_DISP_Q has seven distinct SPACE_PLAN_… runs behind its twelve
     months, so "which plan is this" has no single answer there. Joined on in JS
     rather than correlated into the query above, which would re-scan the view
     once per month. */
  if (f.sourceExpr) {
    const bySrc = await sf.query(`
      SELECT (${f.monthExpr})                        AS MONTH_YEAR,
             LISTAGG(DISTINCT ${f.sourceExpr}, ', ') AS SOURCE,
             ${IST_TXT('MAX(SAVED_AT)')}             AS SAVED_AT
        FROM ${f.view} GROUP BY (${f.monthExpr})`);
    const srcOf = new Map(bySrc.map(r => [r.MONTH_YEAR, r]));
    for (const m of byMonth) {
      const hit = srcOf.get(m.MONTH_YEAR);
      m.SOURCE   = hit ? hit.SOURCE : null;
      m.SAVED_AT = hit ? hit.SAVED_AT : null;
    }
  }

  const fyOptSql = planFyOptionsSql(f);
  const fyOvrSql = planFyOverlapSql(f);

  res.json({
    table: f.slug,
    label: f.label,
    view: f.view,
    qty_col: f.qtyCol,
    value_col: f.valueCol,
    scale: PLAN_FETCH_SCALE,
    scale_note: `${f.qtyCol} ÷ ${PLAN_FETCH_SCALE} — ${f.valueCol} is stored in thousands of units`,
    apply: 'upsert',
    recomputes_revised: true,
    window: windowY == null ? null : { from: windowY.from, to: windowY.to },
    fy_options: fyOptSql ? await sf.query(fyOptSql) : [],
    fy_overlap: fyOvrSql ? await sf.query(fyOvrSql) : [],
    filter: { fy: fy || null, months },
    session,
    months: byMonth,
    total_cells: (byMonth || []).reduce((a, r) => a + Number(r.PLAN_CELLS || 0), 0),
    carried: carried || null,
    untouched_months: untouched,
    skipped_months: skipped,
  });
}));

/* POST /plan-fetch/:table — load it.
   body = { fy?, months? }   (no mode — see the header)

   PERM_UPLOAD, not PERM_VIEW: this writes the same table the Excel upload does
   and feeds the same engine. */
router.post('/plan-fetch/:table', requirePermission(PERM_UPLOAD), asyncHandler(async (req, res) => {
  const f = planFetchCfg(req.params.table);
  const { fy, months, binds, sqlOpts } = planFetchBinds(req, f);
  const windowY = f.clampWindow ? await planWindowYear(f) : null;
  const source  = planFetchSource(f, { ...sqlOpts, windowY });
  const c       = f.c;
  const user    = (req.user && req.user.username) || null;
  const t0      = Date.now();

  /* Refuse a month two fiscal years both claim, before writing anything. See
     planFyOverlapSql: the fetch would SUM the two plans into one cell and double
     the quantity silently. Checked across the WHOLE view rather than the
     selection, because fetching one year now and the other later produces the
     same doubling one run apart. */
  const ovrSql  = planFyOverlapSql(f);
  const overlap = ovrSql ? await sf.query(ovrSql) : [];
  if (overlap.length) {
    return res.status(409).json({
      error: `${overlap.length} month(s) are claimed by more than one fiscal year in `
           + `${f.view}, so a fetch would add both plans into one cell and double the `
           + 'quantity. Nothing was changed.',
      months: overlap,
      detail: 'Fiscal years partition the calendar, so this means a session is saved under the '
            + 'wrong FY. Correct that session on Month Plan Saved, then fetch again.',
    });
  }

  /* Refuse an empty source BEFORE anything is logged or written. An empty
     promote is not reliably a no-op — a nil-source promote once emptied
     SLV_SALE_BGT of 2.6M rows — and here it would also mean the view answered
     nothing, which is a condition to report, not to act on. */
  const avail = await sf.queryOne(`
    SELECT COUNT(*) AS N, COUNT(DISTINCT MONTH_YEAR) AS MONTHS
      FROM (${source}) s`, binds);
  if (!avail || !Number(avail.N)) {
    return res.status(409).json({
      error: `${f.view} returned no rows for this selection — nothing was changed.`,
      detail: f.clampWindow
        ? `Either the plan is empty, or every month it holds falls outside the plan `
          + `calendar's window${windowY == null ? '' : ` (${windowY.from} … ${windowY.to})`}.`
        : `${f.view} holds the newest SAVED session per FY. With no saved plan (or none `
          + 'matching the fy / months filter) there is nothing to fetch.',
      filter: { fy: fy || null, months },
    });
  }

  /* Counted BEFORE the merge so the response can split staged rows into updates
     and inserts exactly. Every staged row is one or the other — the source is
     unique on the key, so the MERGE visits each of them once — which makes
     `added = after - before` arithmetic rather than an estimate. The MERGE
     statement itself reports no such split. */
  const rowsBefore = Number(await sf.scalar(`SELECT COUNT(*) FROM ${f.target}`));

  const loadId = await ops.uploadStart({
    logicalTable: c.logical, module: 'transfer_in_month',
    // Not a file. The view name is what SRC_FILE and the panel's "Last loaded"
    // line should say, so a later reader can tell plan-derived from uploaded.
    fileName: f.view, fileBytes: null, uploadedBy: user,
  });

  try {
    /* Bronze first, entirely inside Snowflake — millions of rows never enter
       Node. UPDATED_AT is stamped in IST rather than with a bare
       CURRENT_TIMESTAMP(), because the Snowflake session runs on
       America/Los_Angeles and that back-dates by a day for half of every IST
       morning (the trap db-scripts/266 fixed in the month-KPI procs). It is also
       the column the MERGE uses to mark what this run touched, so a wrong clock
       here is not cosmetic. CREATED_AT is left unwritten — see loadedCols. */
    const ins = await sf.query(`
      INSERT INTO ${sf.SCHEMA.BRONZE}.${c.spec.bronze} (${f.bronzeCols.join(', ')})
      WITH now_ist AS (
        SELECT CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ AS IST_NOW
      )
      SELECT ${f.bronzeVals.join(', ')}
        FROM (${source}) s CROSS JOIN now_ist n`,
      { ...binds, lid: loadId, file: f.view, usr: user },
      { warehouse: LOAD_WH });
    const staged = Number(ins?.[0]?.['number of rows inserted'] ?? 0);

    /* UPSERT, overriding the registry's REPLACE_SCOPE. See UPSERT, NOT REPLACE
       in the header for why. loadedCols is mandatory on a MERGE override and is
       the exact column list the Bronze INSERT above wrote, so a matched row
       keeps every column this source did not carry rather than having it blanked.
       Scoped to THIS loadId, so Bronze's append-only history cannot resurrect an
       earlier fetch. */
    const report = await promoteOrFail(c, {
      loadId, user, trigger: 'fetch-from-plan',
      opts: { applyMode: promote.MODE.MERGE, loadedCols: f.loadedCols },
    });

    await ops.uploadFinish(loadId, {
      status: 'SUCCESS', rowsParsed: staged, rowsLoaded: report.silverRowsAfter ?? staged,
      promoteId: report._promoteId, startedMs: t0,
    });

    /* Revised Disp Qty derives from BOTH tables, but is no longer regenerated
       here (2026-10-06): the user picks the capped seasons and runs it from the
       Display Qty tab. A fetch leaves the revised table as it was. */
    const revised = null;
    const revisedError = null;

    const coverage = await sf.query(`
      SELECT MONTH_YEAR, COUNT(*) AS CELLS, SUM(${f.valueCol}) AS KQTY
        FROM ${f.target}
       GROUP BY MONTH_YEAR ORDER BY TO_DATE('01-' || MONTH_YEAR, 'DD-MON-YYYY')`);

    const rowsAfter = report.silverRowsAfter ?? null;
    const added     = rowsAfter == null ? null : rowsAfter - rowsBefore;

    res.json({
      success: true,
      table: f.slug,
      label: f.label,
      apply: 'upsert',
      view: f.view,
      qty_col: f.qtyCol,
      scale: PLAN_FETCH_SCALE,
      rows: staged,
      rows_inserted: added,
      rows_updated: added == null ? null : staged - added,
      months: Number(avail.MONTHS || 0),
      fy: fy || null,                       // null = every FY the view holds
      silver_rows_before: rowsBefore,
      silver_rows: rowsAfter,
      revised_rows: revised,
      revised_error: revisedError,
      duration_ms: Date.now() - t0,
      coverage,
      note: `Upserted ${f.qtyCol} ÷ ${PLAN_FETCH_SCALE} (${f.valueCol} is stored in thousands). `
          + 'Rows the plan has no line for were left as they were, not zeroed — including '
          + 'every month outside the plan, since the monthly window runs Jun→May and '
          + 'straddles two fiscal years. Their UPDATED_AT is unchanged, which is how they '
          + 'can be told apart from the rows this run refreshed. '
          + (revisedError
              ? 'Revised Disp Qty could NOT be recomputed — run "Generate Revised Qty" by hand.'
              : `Revised Disp Qty was recomputed (${(revised ?? 0).toLocaleString()} rows), `
                + 'because it derives from both the sale and the display quantity.'),
    });
  } catch (err) {
    await ops.uploadFinish(loadId, { status: 'FAILED', error: err.message, startedMs: t0 });
    throw err;
  }
}));

/* ── Fetch from Open Stock (user, 02-Nov-2026) ───────────────────────────────
   Store Stock / DC Stock filled from a SAVED Open Stock date, no file.

     GET  /stock-fetch/:table/dates   the saved dates that can feed this table
     POST /stock-fetch/:table {date}  TRUNCATE the table, then load that date

   Source: the Open Stock pages' saved loads (stockLocRouter.js) — one table
   per stock date, listed in their META table. The TOTAL column is what is
   taken (user): the same "Total store stock" the page shows.

     store_stock  ST_CD × MAJ_CAT            STK_QTY  = max(Σ S.TOTAL locations, 0) ÷ 1000  (see below)
     dc_stock     'CO' × MAJ_CAT (all DCs)   DC_STK_Q = max(Σ MSA locations, 0) ÷ 1000  (DC Stock's Σ MSA)
                                             GRT_STK_Q = max(Σ GRT locations, 0) ÷ 1000 (DC Stock's Σ GRT)
   ÷ 1000 because these tables hold thousands of units, as the files do.
   RDC_CD 'CO' because that is how the MSA GRT file has always arrived (802 rows,
   one RDC) and the purchase engine keys DC stock by the same RDC as sale.
   SNAP_DATE = the picked stock date.

   Only a FULL saved load qualifies: one saved before 26-Oct-2026 kept only its
   top 50,000 rows, and summing those would quietly drop most of the stock.
   The load must also be grouped by the columns summed to (ST_CD + MAJ_CAT /
   MAJ_CAT). Same Bronze -> promote path as a file upload, in 'truncate' mode. */
/* Which Open Stock sum column feeds which output column (user, 11-Nov-2026). Each is read from the
   Open Stock page itself on every fetch (router.sTotal in stockLocRouter.js: its saved picks and its
   SQL), so the fetch keeps no formula: a line is that page's sum for the line, below 0 counting as 0.
     store: STK_QTY   = Store Stock's S.TOTAL
     dc:    DC_STK_Q  = DC Stock's Σ MSA   (sum key S_TOTAL)
            GRT_STK_Q = DC Stock's Σ GRT   (sum key S_GRT) */
/* HUB / RDC / NA STOCK SPREAD OVER THE PLAN'S STORES (user, 18-Nov-2026: "NA needed, I want 682").
   Open Stock > Store Stock also lists hubs / RDCs (DW02 KOLKATA-HUB, DK04 BANGALORE-RDC ...) and an 'NA'
   row as "stores". The Transfer In engines plan only SLV_TRF_STORE_MASTER, so that stock never reached a
   run: M_JEANS 31-Oct fetched 682.46K, planned 678.63K (3.83K at 23 hub / RDC / NA codes).
   Store fetches now give that stock to the plan's stores: per MAJ_CAT (per MAJ_CAT x sub-value on a Store
   Sub-Stock level) the non-plan codes' stock is added to the plan stores in proportion to each store's
   own stock of it - so the table, and every run, adds up to the full Open Stock figure. Stock of a group no
   plan store holds has nobody to go to and is reported as unspread. */
const IN_PLAN_STORES = `ST_CD IN (SELECT UPPER(TRIM(ST_CD)) FROM ${SLV}.SLV_TRF_STORE_MASTER)`;
/* base: the fetch's own SELECT (ST_CD upper-trimmed). groupKeys: the keys besides ST_CD; qty: the column spread. */
function spreadSql(base, { groupKeys, qty }) {
  const g = groupKeys.join(', ');
  const on = groupKeys.map(k => `I.${k} = X.${k}`).join(' AND ');
  return `
    WITH B AS (${base}),
         I AS (SELECT * FROM B WHERE ${IN_PLAN_STORES}),
         O AS (SELECT ${g}, SUM(${qty}) AS OQ FROM B WHERE NOT (${IN_PLAN_STORES}) GROUP BY ${g}),
         T AS (SELECT ${g}, SUM(${qty}) AS TQ FROM I GROUP BY ${g}),
         X AS (SELECT T.*, O.OQ FROM T LEFT JOIN O USING (${g}))
    SELECT I.* EXCLUDE (${qty}),
           I.${qty} + IFF(X.TQ > 0, COALESCE(X.OQ, 0) * I.${qty} / X.TQ, 0) AS ${qty}
      FROM I LEFT JOIN X ON ${on}`;
}
/* what the spread moved, and what it could not (a group with no plan-store stock) */
function spreadReportSql(base, { groupKeys, qty }) {
  const g = groupKeys.join(', ');
  return `
    WITH B AS (${base}),
         O AS (SELECT ${g}, SUM(${qty}) AS OQ FROM B WHERE NOT (${IN_PLAN_STORES}) GROUP BY ${g}),
         T AS (SELECT ${g}, SUM(${qty}) AS TQ FROM B WHERE ${IN_PLAN_STORES} GROUP BY ${g})
    SELECT SUM(IFF(T.TQ > 0, O.OQ, 0)) AS SPREAD, SUM(IFF(T.TQ > 0, 0, O.OQ)) AS LOST
      FROM O LEFT JOIN T USING (${g})`;
}
const SUMS_FROM = {
  store: { src: './storeStockLoc', page: 'Store Stock', cols: { STK_QTY: ['S_TOTAL', 'S.TOTAL'] } },
  dc:    { src: './dcStockLoc',    page: 'DC Stock',    cols: { DC_STK_Q: ['S_TOTAL', 'Σ MSA'], GRT_STK_Q: ['S_GRT', 'Σ GRT'] } },
};

const STOCK_FETCH = {
  /* Store Stock takes S.TOTAL, not TOTAL (user, 11-Nov-2026): "store, maj cat, s.total as total",
     "dependent on the logic store stock's s.total is built ... use that logic every time".
     No formula here: the POST asks Open Stock > Store Stock for its S.TOTAL (storeStockLoc's
     router.sTotal — the picks saved in its S.TOTAL dialog and the same SQL its /filter runs),
     grouped to store x MAJ_CAT. So STK_QTY x 1000 = the S.TOTAL that page shows with Group by
     ST_CD + MAJ_CAT for the picked date, and a change to the picks or the S.TOTAL rule there
     reaches this fetch with no edit here. */
  store_stock: {
    label: 'Store Stock', meta: 'SLV_ST_STOCK_LOC_META', need: ['ST_CD', 'MAJ_CAT'], needCols: [],
    sTotal: SUMS_FROM.store,
    bronzeCols: ['ST_CD', 'MAJ_CAT', 'STK_QTY', 'SNAP_DATE'],
    select: (tbl, d, x) => `
      SELECT UPPER(TRIM(ST_CD)) AS ST_CD, UPPER(TRIM(MAJ_CAT)) AS MAJ_CAT,
             ${x.STK_QTY} / 1000 AS STK_QTY,
             '${d}'::DATE AS SNAP_DATE
        FROM ${SLV}.${tbl}
       WHERE "_G" = 0 AND NULLIF(TRIM(ST_CD), '') IS NOT NULL AND NULLIF(TRIM(MAJ_CAT), '') IS NOT NULL
       GROUP BY 1, 2`,
    spread: { groupKeys: ['MAJ_CAT'], qty: 'STK_QTY' },
    sums: ['STK_QTY'],
  },
  /* DC Stock (user, 11-Nov-2026: "now for dc stock"): DC_STK_Q / GRT_STK_Q are Open Stock > DC
     Stock's Σ MSA / Σ GRT (SUMS_FROM.dc), per MAJ_CAT over all DCs ('CO') — the line DC Stock shows
     with Group by MAJ_CAT — each below 0 counting as 0. Was Σ TOTAL / Σ GRT. */
  dc_stock: {
    label: 'DC Stock (MSA / GRT)', meta: 'SLV_DC_STOCK_LOC_META', need: ['MAJ_CAT'], needCols: [],
    sTotal: SUMS_FROM.dc,
    bronzeCols: ['RDC_CD', 'MAJ_CAT', 'DC_STK_Q', 'GRT_STK_Q', 'SNAP_DATE'],
    select: (tbl, d, x) => `
      SELECT 'CO' AS RDC_CD, UPPER(TRIM(MAJ_CAT)) AS MAJ_CAT,
             ${x.DC_STK_Q} / 1000 AS DC_STK_Q, ${x.GRT_STK_Q} / 1000 AS GRT_STK_Q,
             '${d}'::DATE AS SNAP_DATE
        FROM ${SLV}.${tbl}
       WHERE "_G" = 0 AND NULLIF(TRIM(MAJ_CAT), '') IS NOT NULL
       GROUP BY 2`,
    sums: ['DC_STK_Q', 'GRT_STK_Q'],
  },
};

/* ── Sub-Level Store / DC Sub-Stock from Open Stock (user, 05-Nov-2026) ─────
   The same fetch for Bulk Upload > Sub-Level > <level> > Store / DC Sub-Stock:
   Σ TOTAL per store (or 'CO') × MAJ_CAT × the level's Open Stock column.
   The level -> Open Stock group-by column is the product-master attribute the
   level is planned on (SEG is RANGE SEGMENT, user: "segment (range segment)").
   VND reads VENDOR_CODE (added to Open Stock's Group by, 05-Nov-2026): only a
   saved date loaded with VENDOR_CODE ticked can feed it. WVE (FABRIC_2) has NO
   Open Stock column, so that level gets no fetch.
   An article with no value in that column (NULL / blank) cannot be keyed to a
   sub-value: it is left out, and the response says how much stock that was. */
const SUB_STOCK_DIM = {
  /* SEG = the range segment after the ARS override (MASTER_REV_RNG_SEG, MAJ_CAT x MRP), else REG_SEG
     (user, 10-Nov-2026; was REG_SEG). WHICHEVER the saved date carries (user, 11-Nov-2026: "keep it
     dependent on what the user chose back there"), in this order:
       REV_RNG_SEG  added to the saved load by Open Stock's "Sync REV RNG SEG" (latest master)
       RVS_SEG      ticked in Open Stock's Group by when the date was loaded (master at load time)
     A date with neither cannot feed SEG. The response names the column used (sub_dim). */
  SEG:  ['REV_RNG_SEG', 'RVS_SEG'],   // Range Segment, revised
  MVGR: 'M_FAB_MAIN_MVGR_1',  // FAB_MAIN MVGR_1 (Yarn)
  YRN:  'M_FAB_MAIN_MVGR_2',  // FAB_MAIN MVGR_2 (Weave)
  SZ:   'NEW_SIZE_DESC',
  FIT:  'M_FIT',
  CLR:  'NEW_COLOR_CODE',
  VND:  'VENDOR_CODE',
};
// Store Sub-Stock levels whose STK_QTY is Store Stock's S.TOTAL instead of TOTAL (user, 11-Nov-2026:
// SEG first, then "yes, all levels"). Take a level out of this set to put it back on TOTAL.
const S_TOTAL_SUB_LEVELS = new Set(Object.keys(SUB_STOCK_DIM));
const SUB_STOCK_TAG = { SEG: 'SEG', MVGR: 'Yarn', YRN: 'Weave', SZ: 'SZ', FIT: 'FIT', CLR: 'CLR', VND: 'VND' };  // = the page's sub-tab tags
for (const [lvl, dimSpec] of Object.entries(SUB_STOCK_DIM)) {
  if (!DIMS.includes(lvl)) continue;
  const k = lvl.toLowerCase();
  // the level's column candidates, first one the saved date has wins (see stockFetchDates)
  const subDims = [].concat(dimSpec);
  const svOf = dim => `UPPER(TRIM(TO_VARCHAR("${dim}")))`;
  /* S.TOTAL levels (user, 11-Nov-2026: "now for segment store sub stock"): the same as Store Stock —
     STK_QTY is Open Stock > Store Stock's S.TOTAL (its saved picks, its SQL; see store_stock above),
     here per store x MAJ_CAT x the level's value, a line below 0 counting as 0. */
  const sTot = S_TOTAL_SUB_LEVELS.has(lvl);
  const qty = x => (sTot ? x.STK_QTY : 'SUM(NVL("Q_TOTAL", 0))');
  STOCK_FETCH[`sub_st_stk_${k}`] = {
    label: `Store Sub-Stock (${SUB_STOCK_TAG[lvl]})`, meta: 'SLV_ST_STOCK_LOC_META', need: ['ST_CD', 'MAJ_CAT', subDims],
    needCols: sTot ? [] : ['Q_TOTAL'], sTotal: sTot ? SUMS_FROM.store : null,
    subDims, scope: 'store',
    bronzeCols: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'STK_QTY', 'SNAP_DATE'],
    select: (tbl, d, x, dim) => `
      SELECT UPPER(TRIM(ST_CD)) AS ST_CD, UPPER(TRIM(MAJ_CAT)) AS MAJ_CAT, ${svOf(dim)} AS SUB_VALUE,
             ${qty(x)} / 1000 AS STK_QTY, '${d}'::DATE AS SNAP_DATE
        FROM ${SLV}.${tbl}
       WHERE "_G" = 0 AND NULLIF(TRIM(ST_CD), '') IS NOT NULL AND NULLIF(TRIM(MAJ_CAT), '') IS NOT NULL
         AND NULLIF(${svOf(dim)}, '') IS NOT NULL
       GROUP BY 1, 2, 3`,
    spread: { groupKeys: ['MAJ_CAT', 'SUB_VALUE'], qty: 'STK_QTY' },
    // stock left out for having no value in the level's column — in the same measure, per store x MAJ_CAT
    unassigned: (tbl, x, dim) => `
      SELECT SUM(S) / 1000 AS Q FROM (
        SELECT ${qty(x)} AS S FROM ${SLV}.${tbl}
         WHERE "_G" = 0 AND NULLIF(TRIM(ST_CD), '') IS NOT NULL AND NULLIF(TRIM(MAJ_CAT), '') IS NOT NULL
           AND NULLIF(${svOf(dim)}, '') IS NULL
         GROUP BY UPPER(TRIM(ST_CD)), UPPER(TRIM(MAJ_CAT)))`,
    sums: ['STK_QTY'],
  };
  // DC Sub-Stock: DC Stock's Σ MSA / Σ GRT as dc_stock above, per MAJ_CAT x the level's value ('CO')
  STOCK_FETCH[`sub_dc_stk_${k}`] = {
    label: `DC Sub-Stock (${SUB_STOCK_TAG[lvl]})`, meta: 'SLV_DC_STOCK_LOC_META', need: ['MAJ_CAT', subDims], needCols: [],
    sTotal: SUMS_FROM.dc,
    subDims, scope: 'dc',
    bronzeCols: ['RDC_CD', 'MAJ_CAT', 'SUB_VALUE', 'DC_STK_Q', 'GRT_STK_Q', 'SNAP_DATE'],
    select: (tbl, d, x, dim) => `
      SELECT 'CO' AS RDC_CD, UPPER(TRIM(MAJ_CAT)) AS MAJ_CAT, ${svOf(dim)} AS SUB_VALUE,
             ${x.DC_STK_Q} / 1000 AS DC_STK_Q, ${x.GRT_STK_Q} / 1000 AS GRT_STK_Q,
             '${d}'::DATE AS SNAP_DATE
        FROM ${SLV}.${tbl}
       WHERE "_G" = 0 AND NULLIF(TRIM(MAJ_CAT), '') IS NOT NULL AND NULLIF(${svOf(dim)}, '') IS NOT NULL
       GROUP BY 2, 3`,
    // Σ MSA left out for having no value in the level's column, per MAJ_CAT
    unassigned: (tbl, x, dim) => `
      SELECT SUM(S) / 1000 AS Q FROM (
        SELECT ${x.DC_STK_Q} AS S FROM ${SLV}.${tbl}
         WHERE "_G" = 0 AND NULLIF(TRIM(MAJ_CAT), '') IS NOT NULL AND NULLIF(${svOf(dim)}, '') IS NULL
         GROUP BY UPPER(TRIM(MAJ_CAT)))`,
    sums: ['DC_STK_Q', 'GRT_STK_Q'],
  };
}

function stockFetchCfg(slug) {
  const f = STOCK_FETCH[slug];
  if (!f) { const e = new Error(`No Open Stock fetch for table: ${slug}`); e.status = 400; throw e; }
  return { slug, ...f, c: cfg(slug) };
}

/* Every saved date with whether it can feed this table, and why not. */
async function stockFetchDates(f) {
  const rows = await sf.query(`
    SELECT AS_OF_DT, TBL, OPTS, GROUPS, FULL_TBL, LOADED_AT, LOADED_BY
      FROM ${SLV}.${f.meta} ORDER BY AS_OF_DT DESC`);
  return rows.map(r => {
    let groupBy = [];
    try { groupBy = (JSON.parse(r.OPTS || 'null') || {}).groupBy || []; } catch (_) { groupBy = []; }
    // a need entry that is a list is "any one of" (SEG: REV_RNG_SEG or RVS_SEG)
    const missing = f.need.filter(d => (Array.isArray(d) ? !d.some(x => groupBy.includes(x)) : !groupBy.includes(d)));
    const segMissing = missing.find(d => Array.isArray(d) && d.includes('REV_RNG_SEG'));
    const names = missing.map(d => (Array.isArray(d) ? d.join(' or ') : d));
    const full = Number(r.FULL_TBL || 0) === 1;
    const reason = !full ? 'Saved before full loads were kept (top rows only) — load this date again on Open Stock'
      : segMissing && missing.length === 1 ? 'No range segment on this date — click "Sync REV RNG SEG" for it on Open Stock, or load it with RVS_SEG ticked'
      : missing.length ? `Not grouped by ${names.join(' + ')} — load it again with ${names.join(' + ')} ticked`
      : null;
    // the level's column this date gives (the first candidate it carries)
    const subDim = f.subDims ? (f.subDims.find(x => groupBy.includes(x)) || null) : null;
    return { date: String(r.AS_OF_DT), tbl: r.TBL, groups: Number(r.GROUPS || 0),
             loadedAt: r.LOADED_AT, loadedBy: r.LOADED_BY, ok: !reason, reason,
             ...(f.subDims ? { subDim } : {}) };
  });
}

router.get('/stock-fetch/:table/dates', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const f = stockFetchCfg(req.params.table);
  if (!(await sf.tableExists(SLV, f.meta))) return res.json({ table: f.slug, dates: [] });
  const dates = await stockFetchDates(f);
  res.json({ table: f.slug, label: f.label, dates: dates.map(({ tbl, ...d }) => d) });
}));

/* One Open Stock fetch into one table (the body of POST /stock-fetch/:table). Throws an Error with
   .status for a refusal (nothing changed); returns the response object on success. */
const fetchErr = (status, message) => Object.assign(new Error(message), { status });
async function runStockFetch(f, date, user) {
  const m = (await stockFetchDates(f)).find(x => x.date === date);
  if (!m) throw fetchErr(404, `${date} is not a saved Open Stock date.`);
  if (!m.ok) throw fetchErr(409, `${date} cannot be used: ${m.reason}. Nothing was changed.`);
  if (!/^[A-Z0-9_]+$/i.test(m.tbl) || !(await sf.tableExists(SLV, m.tbl))) {
    throw fetchErr(409, `The saved table for ${date} is missing — load the date again on Open Stock. Nothing was changed.`);
  }
  const have = new Set((await sf.query(`
    SELECT COLUMN_NAME FROM ${sf.CFG.database}.INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = 'AKS_SILVER' AND TABLE_NAME = @t`, { t: m.tbl.toUpperCase() })).map(r => r.COLUMN_NAME));
  // Sub-level: the level's column this date carries (SEG: REV_RNG_SEG, else RVS_SEG) — see stockFetchDates
  const subDim = f.subDims ? m.subDim : null;
  const lack = [...f.needCols, ...(subDim ? [subDim] : [])].filter(col => !have.has(col));
  if (lack.length) throw fetchErr(409, `The saved load for ${date} has no ${lack.join(', ')} column. Nothing was changed.`);

  /* Sum-column tables (SUMS_FROM): the Open Stock page builds each sum — its current saved picks and
     its own SQL (stockLocRouter.js router.sTotal), read fresh on every fetch, nothing restated here.
     sumSql: { <output column>: SQL }, handed to f.select / f.unassigned. */
  let sumSql = null, sumInfo = null;
  if (f.sTotal) {
    const st = require(f.sTotal.src).sTotal;
    sumSql = {}; sumInfo = {};
    for (const [out, [key, label]] of Object.entries(f.sTotal.cols)) {
      const locs = await st.picks(key);
      if (!locs.length) {
        throw fetchErr(409, `No ${label} locations are picked on Open Stock > ${f.sTotal.page} — pick them there first. Nothing was changed.`);
      }
      const absent = locs.filter(l => !have.has(`Q_${l}`));
      if (absent.length === locs.length) {
        throw fetchErr(409, `The saved load for ${date} has none of the ${label} locations (${locs.join(', ')}). Nothing was changed.`);
      }
      // each location at the % picked beside it on the Open Stock page (20-Nov-2026)
      sumSql[out] = st.sql(locs, have, 'Q_', st.pcts ? await st.pcts(key) : {});
      sumInfo[out] = { sum: label, locs, absent };
    }
  }

  const base = f.select(m.tbl, date, sumSql, subDim);
  const source = f.spread ? spreadSql(base, f.spread) : base;
  // Refuse an empty source BEFORE the truncate: an empty fetch would leave the table empty.
  const avail = await sf.queryOne(`SELECT COUNT(*) AS N FROM (${source})`);
  if (!avail || !Number(avail.N)) throw fetchErr(409, `The saved load for ${date} returned no rows. Nothing was changed.`);

  const c    = f.c;
  const t0   = Date.now();
  const srcName = `Open Stock ${date} (${m.tbl})`;
  const loadId = await ops.uploadStart({
    logicalTable: c.logical, module: 'transfer_in_month',
    fileName: srcName, fileBytes: null, uploadedBy: user,
  });
  try {
    const ins = await sf.query(`
      INSERT INTO ${sf.SCHEMA.BRONZE}.${c.spec.bronze} (${f.bronzeCols.join(', ')}, LOAD_ID, LOAD_TS, SRC_FILE, LOADED_BY)
      SELECT ${f.bronzeCols.map(col => `s.${col}`).join(', ')}, @lid,
             CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ, @file, @usr
        FROM (${source}) s`,
      { lid: loadId, file: srcName, usr: user }, { warehouse: LOAD_WH });
    const staged = Number(ins?.[0]?.['number of rows inserted'] ?? 0);

    // 'truncate': empty the Silver table, then this load — what the button promises.
    const report = await promoteOrFail(c, { loadId, user, trigger: 'fetch-open-stock', mode: 'truncate' });
    await ops.uploadFinish(loadId, {
      status: 'SUCCESS', rowsParsed: staged, rowsLoaded: report.silverRowsAfter ?? staged,
      promoteId: report._promoteId, startedMs: t0,
    });
    const tot = await sf.queryOne(`SELECT COUNT(*) AS N, ${f.sums.map(s => `SUM(${s}) AS ${s}`).join(', ')}
                                     FROM ${SLV}.${c.spec.silver}`);
    // Sub-level: stock on articles with no value in the level's column (left out above).
    let unassigned = null;
    if (f.unassigned) {
      try { unassigned = Number((await sf.queryOne(f.unassigned(m.tbl, sumSql, subDim)))?.Q ?? 0); } catch (_) { unassigned = null; }
    }
    // Store fetches: hub / RDC / NA stock given to the plan's stores, and any that had no store to go to
    let spread = null;
    if (f.spread) {
      try {
        const r = await sf.queryOne(spreadReportSql(base, f.spread));
        spread = { spread_qty: Number(r?.SPREAD ?? 0), unspread_qty: Number(r?.LOST ?? 0) };
      } catch (_) { spread = null; }
    }
    return { success: true, table: f.slug, label: f.label, date, rows: staged,
             ...(subDim ? { sub_dim: subDim, unassigned_qty: unassigned } : {}),
             ...(spread || {}),
             ...(sumInfo ? { sums_from: sumInfo } : {}),
             silver_rows: Number(tot?.N ?? 0),
             totals: Object.fromEntries(f.sums.map(s => [s, Number(tot?.[s] ?? 0)])),
             duration_ms: Date.now() - t0 };
  } catch (err) {
    await ops.uploadFinish(loadId, { status: 'FAILED', error: err.message, startedMs: t0 });
    throw err;
  }
}

/* A Sub-Stock fetch also loads its MAJ CAT parent for the SAME date (user, 18-Nov-2026: "if I fetch, get
   the fetched stock", store and DC): Store Sub-Stock -> Store Stock, DC Sub-Stock -> DC Stock. The
   Transfer In / Purchase run reads the parent and the sub-level run splits it by the sub-stock, so both
   must be the same Open Stock date - before this the parent could still hold an old CSV upload. */
const PARENT_FETCH = { store: 'store_stock', dc: 'dc_stock' };

router.post('/stock-fetch/:table', requirePermission(PERM_UPLOAD), asyncHandler(async (req, res) => {
  const f    = stockFetchCfg(req.params.table);
  const date = String((req.body && req.body.date) || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Pick a saved stock date.' });
  const user = (req.user && req.user.username) || null;
  let out;
  try { out = await runStockFetch(f, date, user); } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    throw e;
  }
  const parentSlug = f.scope && PARENT_FETCH[f.scope];
  if (parentSlug) {
    // the sub-stock is already loaded; a parent refusal is reported, not turned into a failure
    try {
      const p = await runStockFetch(stockFetchCfg(parentSlug), date, user);
      out.parent = { table: p.table, label: p.label, date: p.date, rows: p.silver_rows, totals: p.totals,
                     ...(p.spread_qty !== undefined ? { spread_qty: p.spread_qty, unspread_qty: p.unspread_qty } : {}) };
    } catch (e) {
      out.parent = { table: parentSlug, error: e.message };
      if (!e.status) console.error(`[stock-fetch] parent ${parentSlug} for ${f.slug} ${date}:`, e.message);
    }
  }
  res.json(out);
}));

/* ── Dropdowns ───────────────────────────────────────────────────────────── */
router.get('/months', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  res.json(await sf.query(`
    SELECT MONTH_ID, CAL_YEAR, CAL_MONTH, MONTH_NM, MN_ST_DT, MN_END_DT
    FROM ${SLV}.SLV_MTF_MONTH_CALENDAR ORDER BY MONTH_ID`));
}));

/* The category picker offers the PLAN'S universe, which is the product master —
   the same SLV_DIM_PRODUCT the four monthly engines CROSS JOIN (ml-engine
   aks_transfer_in_month.py, "PRODUCT MASTER IS THE UNIVERSE"). It used to read
   SLV_MTF_BIN_CAPACITY, back when bin capacity decided the universe; leaving it
   there after the engines moved would offer 390 categories for a plan that has
   474 — a filter that cannot reach 98 of the rows on screen, and that still
   lists 14 categories no run can produce. */
router.get('/majcats', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const rows = await sf.query(
    `SELECT DISTINCT MAJ_CAT FROM ${SLV}.SLV_DIM_PRODUCT ORDER BY MAJ_CAT`);
  res.json(rows.map(r => r.MAJ_CAT));
}));

router.get('/stores', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  res.json(await sf.query(
    `SELECT ST_CD, ST_NM, RDC_CD FROM ${SLV}.SLV_TRF_STORE_MASTER ORDER BY ST_CD`));
}));

router.get('/rdcs', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  res.json(await sf.query(
    `SELECT DISTINCT RDC_CD, RDC_NM FROM ${SLV}.SLV_TRF_STORE_MASTER
     WHERE RDC_CD IS NOT NULL ORDER BY RDC_CD`));
}));

/* ============================================================================
   PLAN OUTPUT — AKS_GOLD.MTF_IN_PLAN / MTF_PP_PLAN
   ========================================================================== */
/* ── SESSION-WISE SAVES ─────────────────────────────────────────────────────
   A saved session is a COPY of the plan table taken at a moment, tagged with a
   SESSION_ID and listed in AKS_OPS.MTF_SAVE_LOG. The live tables are untouched:
   with no sessionId every read behaves exactly as it did, and the Saved page's
   year list still comes from the live plan.

   Reading one is therefore two substitutions and nothing else — the snapshot has
   the live table's columns (CREATE TABLE … LIKE), so every reader, filter list,
   aggregate, pivot and export below works on it unchanged:
     the TABLE becomes <table>_SAVED, and
     the WHERE gains SESSION_ID = @sess.
   Both live in the two builders and one resolver so no call site has to know. */
const SAVED_SUFFIX = '_SAVED';
const sessionOf = (q) => {
  const v = String(q.sessionId || '').trim();
  return /^[A-Za-z0-9_.:-]{1,60}$/.test(v) ? v : null;
};
/* The table a read should hit. Passing the request (not a flag) keeps the choice
   in one place: a route that forgets to ask still reads the live plan, which is
   the safe direction to be wrong in. */
const srcTbl = (table, q) => {
  if (sessionOf(q)) {
    const v = q?._vet;
    if (v && Array.isArray(v.cols)
        && ((table === 'MTF_PP_PLAN' && v.level === 'MAJ_CAT') || (table === 'MTF_PP_PLAN_SUB' && v.level !== 'MAJ_CAT'))) {
      return ppVetSrc(sessionOf(q), v.cols, v.level);
    }
    return `${GLD}.${table}${SAVED_SUFFIX}`;
  }
  const job = lastRunJobCond(table, q);
  return job ? lastRunSrc(table, job) : `${GLD}.${table}`;
};

/* LIVE PREVIEW = THE LAST RUN ONLY (requirement, 15-Oct-2026). A scoped run (one
   store / category / month range) deletes and rewrites only its own scope, so
   the live table keeps every older run's rows beside it. The preview must show
   just what the last executed run produced. Every row a run writes is stamped
   CREATED_AT = now_ist() at compute time, and AKS_COMPUTE_JOBS.STARTED_AT is IST
   too, so "rows written since the newest finished run of this engine started"
   is exactly that run's output — a full run's whole table, a single category's
   few rows. A sub-level table is one per LEVEL, so its cutoff is that level's
   last run (one job can name several levels: 'SUB_LEVEL MVGR+SZ').
   ?allRows=1 opts out and reads the whole live table. A session read is
   untouched (it is already one run). */
const LAST_RUN_JOB = { MTF_IN_PLAN: `JOB_TYPE = 'TRF_IN'`, MTF_PP_PLAN: `JOB_TYPE = 'PURCHASE'` };
function lastRunJobCond(table, q) {
  if (String(q?.allRows || '') === '1') return null;
  if (LAST_RUN_JOB[table]) return LAST_RUN_JOB[table];
  if (table === 'MTF_IN_PLAN_SUB' || table === 'MTF_PP_PLAN_SUB') {
    const lvl = subLevelOf(q?.level);   // validated against SUB_LEVELS, safe to inline
    return lvl
      ? `JOB_TYPE LIKE 'SUB_LEVEL%' AND ARRAY_CONTAINS('${lvl}'::VARIANT, SPLIT(TRIM(SUBSTR(JOB_TYPE, 11)), '+'))`
      : null;
  }
  return null;
}
// 5 s of slack for clock skew between the ml-engine host (CREATED_AT) and
// Snowflake (STARTED_AT); runs of one engine are minutes apart.
const lastRunSrc = (table, jobCond) => `(
    SELECT * FROM ${GLD}.${table}
     WHERE CREATED_AT >= COALESCE((
       SELECT DATEADD('second', -5, MAX(STARTED_AT)) FROM ${JOBS_TBL}
        WHERE STATUS = 'done' AND ${jobCond}), '1900-01-01'::TIMESTAMP_NTZ))`;
/* ── PURCHASE VETTING (user, 06-Nov-2026) ────────────────────────────────────
   On the Live Plan, MAJ CAT, Purchase, a user with the approve right (or an admin) can change a
   number of the APPROVED plan. The approved snapshot (MTF_PP_PLAN_SAVED) is never touched: the
   change is a row in AKS_OPS.MTF_PP_VET keyed (SESSION_ID, MONTH_ID, RDC_CD, MAJ_CAT, COL_NAME)
   holding the approved value, the vetted value, who and when, and every change and undo is also
   appended to MTF_PP_VET_LOG (db-scripts/545). Keyed by session: approving another run for a month
   starts that month clean instead of carrying numbers vetted against a different plan.

   A read asks for it with ?vet=1 (the page sends it on every Purchase call in Live mode). The
   middleware below puts the session's vetted column list on req.query._vet, and srcTbl() then
   reads ppVetSrc() instead of the snapshot: the vetted value REPLACES the approved one in the same
   column, so the grid, Subtotal, filters, pivot and Excel all show vetted numbers, and four columns
   ride along — VET_N (cells vetted on the row), VET_BY / VET_AT (latest change) and VET_INFO (JSON
   {col: {a: approved, v: vetted, by, at, note}}) for the grid to show approved against vetted.
   Nothing recomputes: a vetted number is a decision, not an input to the algorithm. */
const PP_VET     = `${OPS}.MTF_PP_VET`;
const PP_VET_LOG = `${OPS}.MTF_PP_VET_LOG`;
/* Sub-levels too (user, 06-Nov-2026): LEVEL ('MAJ_CAT' or the sub-level code) and SUB_VALUE ('' at
   MAJ CAT) are part of the key, and a sub-level read overlays MTF_PP_PLAN_SUB_SAVED the same way. */
let vetReady = null;
const ensureVet = () => (vetReady = vetReady || (async () => {
  await Promise.all([
    sf.query(`CREATE TABLE IF NOT EXISTS ${PP_VET} (
      SESSION_ID VARCHAR(60) NOT NULL, MONTH_ID NUMBER(6) NOT NULL, RDC_CD VARCHAR(20) NOT NULL,
      MAJ_CAT VARCHAR(100) NOT NULL, COL_NAME VARCHAR(80) NOT NULL,
      APPROVED_VAL FLOAT, VETTED_VAL FLOAT, NOTE VARCHAR(500),
      VETTED_BY VARCHAR(100), VETTED_AT TIMESTAMP_NTZ)`),
    sf.query(`CREATE TABLE IF NOT EXISTS ${PP_VET_LOG} (
      SESSION_ID VARCHAR(60), MONTH_ID NUMBER(6), RDC_CD VARCHAR(20), MAJ_CAT VARCHAR(100),
      COL_NAME VARCHAR(80), ACTION VARCHAR(10), APPROVED_VAL FLOAT, OLD_VAL FLOAT, NEW_VAL FLOAT,
      NOTE VARCHAR(500), CHANGED_BY VARCHAR(100), CHANGED_AT TIMESTAMP_NTZ)`),
  ]);
  // Snowflake's ADD COLUMN IF NOT EXISTS errors ("ambiguous column name") once the column is there,
  // so only the missing ones are added
  const [db, sch] = OPS.split('.');
  for (const t of ['MTF_PP_VET', 'MTF_PP_VET_LOG']) {
    const have = new Set((await sf.query(`SELECT COLUMN_NAME FROM ${db}.INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = @sch AND TABLE_NAME = @t`, { sch, t })).map(r => r.COLUMN_NAME));
    if (!have.has('LEVEL')) await sf.query(`ALTER TABLE ${OPS}.${t} ADD COLUMN LEVEL VARCHAR(20) DEFAULT 'MAJ_CAT'`);
    if (!have.has('SUB_VALUE')) await sf.query(`ALTER TABLE ${OPS}.${t} ADD COLUMN SUB_VALUE VARCHAR(200) DEFAULT ''`);
  }
})().catch((e) => { vetReady = null; throw e; }));
const VET_COL_RE = /^[A-Za-z0-9_+]+$/;
const vetLevelOf = q => subLevelOf(q?.level) || 'MAJ_CAT';
async function vetColsOf(sess, level) {
  await ensureVet();
  const r = await sf.query(`SELECT DISTINCT COL_NAME FROM ${PP_VET} WHERE SESSION_ID = @s AND LEVEL = @l`, { s: sess, l: level });
  return r.map(x => x.COL_NAME).filter(c => VET_COL_RE.test(c));
}
// sess is sessionOf()-validated ([A-Za-z0-9_.:-]), level is 'MAJ_CAT' or a SUB_LEVELS code and cols
// are VET_COL_RE-checked, so all three inline safely.
const ppVetSrc = (sess, cols, level) => {
  const sub = level !== 'MAJ_CAT';
  const s = `'${sess}'`;
  const rep = cols.length
    ? ` REPLACE (${cols.map(c => `COALESCE(v.${sf.q(c)}, p.${sf.q(c)}) AS ${sf.q(c)}`).join(', ')})` : '';
  const piv = cols.map(c => `, MAX(IFF(COL_NAME = '${c}', VETTED_VAL, NULL)) AS ${sf.q(c)}`).join('');
  return `(
    SELECT p.*${rep}, v.VET_N, v.VET_BY, v.VET_AT, v.VET_INFO
      FROM ${GLD}.${sub ? 'MTF_PP_PLAN_SUB' : 'MTF_PP_PLAN'}${SAVED_SUFFIX} p
      LEFT JOIN (
        SELECT MONTH_ID, RDC_CD, MAJ_CAT, SUB_VALUE${piv},
               COUNT(*) AS VET_N,
               MAX_BY(VETTED_BY, VETTED_AT) AS VET_BY,
               ${IST_TXT('MAX(VETTED_AT)')} AS VET_AT,
               TO_VARCHAR(OBJECT_AGG(COL_NAME, OBJECT_CONSTRUCT('a', APPROVED_VAL, 'v', VETTED_VAL,
                 'by', VETTED_BY, 'at', ${IST_TXT('VETTED_AT')}, 'note', NOTE))) AS VET_INFO
          FROM ${PP_VET} WHERE SESSION_ID = ${s} AND LEVEL = '${level}'
         GROUP BY MONTH_ID, RDC_CD, MAJ_CAT, SUB_VALUE) v
        ON v.MONTH_ID = p.MONTH_ID AND v.RDC_CD = p.RDC_CD AND v.MAJ_CAT = p.MAJ_CAT
       ${sub ? 'AND v.SUB_VALUE = p.SUB_VALUE' : ''}
     WHERE p.SESSION_ID = ${s}${sub ? ` AND p.LEVEL = '${level}'` : ''})`;
};
// _vet is server-set only: a client-sent one is dropped before anything reads it.
router.use(asyncHandler(async (req, res, next) => {
  if (req.query && '_vet' in req.query) delete req.query._vet;
  if (req.method === 'GET' && String(req.query?.vet || '') === '1' && sessionOf(req.query)) {
    const level = vetLevelOf(req.query);
    req.query._vet = { level, cols: await vetColsOf(sessionOf(req.query), level) };
  }
  next();
}));

const sessionClause = (q, binds) => {
  const sess = sessionOf(q);
  if (!sess) return null;
  binds.sess = sess;
  return 'SESSION_ID = @sess';
};

/* MONTH_ID (YYYYMM), not CAL_YEAR + CAL_MONTH.
   A FISCAL year spans two calendar years — 2026-27 is Apr-2026 .. Mar-2027 — so
   no single CAL_YEAR can express it, and (CAL_YEAR, CAL_MONTH) pairs would have
   to be sent as pairs to stay unambiguous: month 4 alone means both Apr-26 and
   Apr-27. MONTH_ID says exactly which months, in one list, and sorts fiscally on
   its own (202704 .. 202803). calYear / months still work for anything that has
   not been switched over. */
function monthIdClause(q, binds) {
  return numInClause('MONTH_ID', q.monthIds, binds, 'mid');
}

function planWhere(q, { store }) {
  const binds = {};
  const wheres = [];
  const sc = sessionClause(q, binds); if (sc) wheres.push(sc);
  const mid = monthIdClause(q, binds); if (mid) wheres.push(mid);
  const yr = numInClause('CAL_YEAR', q.calYear, binds, 'y');            if (yr) wheres.push(yr);
  const mn = numInClause('CAL_MONTH', q.months || q.calMonth, binds, 'm'); if (mn) wheres.push(mn);
  if (store) { const st = inClause('ST_CD', q.stCd, binds, 's'); if (st) wheres.push(st); }
  const rd = inClause('RDC_CD', q.rdcCd, binds, 'r');   if (rd) wheres.push(rd);
  const ct = inClause('MAJ_CAT', q.majCat, binds, 'c'); if (ct) wheres.push(ct);
  colFilterClauses(q.colFilters, binds).forEach(x => wheres.push(x));
  return { where: wheres.length ? 'WHERE ' + wheres.join(' AND ') : '', binds };
}

/* ── Store / category attributes on the store-grain grid ────────────────────
   MTF_IN_PLAN stores codes, not descriptions: a store's opening date, state and
   status live in the store master, and SEG / DIV / SUB DIV in the product
   master — which is exactly the join the CSV export already does (see
   trfExportSql below). The grid asks for the same columns, so it reads through
   this DERIVED table instead of the raw plan. Wrapping (rather than qualifying
   the SELECT) is what keeps the change local: every WHERE, column filter, sort
   and DISTINCT below still refers to bare column names and works unchanged,
   and nothing has to be materialised into the plan — which would mean a
   recompute of 2.3M rows to show an attribute that is already mastered.
   MTF_PP_PLAN is RDC-grain and has no ST_CD, so it gets the CATEGORY half of
   the same enrichment (SEG / DIV / SUB DIV) and none of the store half. */
/* AVG / ACC density come from SLV_MTF_DENSITY — this module's OWN master, the
   one the DENSITY bulk upload writes (uploadTables.density) — not from the
   product master, so a re-upload shows up here immediately. The two agree today
   (all 474 categories: ACC_DENSITY identical, AVG_DENSITY = DENSITY_7FT); the
   module's table is the one that stays right if they ever diverge. */
/* Two flavours, keyed by the grain the plan is at: 'store' is the full join
   (store master + product master + density) that MTF_IN_PLAN can take, 'cat' is
   the product-master half alone, which is all MTF_PP_PLAN has a key for.
   SLV_DIM_PRODUCT is one row per MAJ_CAT (474 of 474 distinct), so neither join
   fans a plan row out. */
/* OP_DATE is formatted HERE, not in the grid. It is a DATE in the store master
   and the driver hands it back as YYYY-MM-DD, which is not how the business
   reads a store's opening date. Formatting in the SELECT keeps the three things
   that see the column saying the same thing: the grid cell, the value-picker
   filter list (/output-distinct casts this same expression to VARCHAR) and the
   equality the chosen value is filtered by. Format it in the cell renderer
   instead and the filter dropdown still offers 2017-02-04 for a row that reads
   04-Feb-2017. Sorting stays chronological — see planOrderBy below. */
/* COVER_DAY, translated from the cover-days master's fiscal slots.
   ONE definition, used by both the grid enrichment and the CSV/XLSX export, so
   the number on screen and the number in the workbook cannot differ. CAL_MONTH
   is the CALENDAR month (Jun = 6) and the slots are FISCAL offsets (Jun = CM_0)
   — the CASE is that translation and must not be "simplified". */
const coverDayCase = (p, cd) => `CASE ${p}.CAL_MONTH
        WHEN 6  THEN ${cd}.CM_0  WHEN 7  THEN ${cd}.CM_1  WHEN 8  THEN ${cd}.CM_2
        WHEN 9  THEN ${cd}.CM_3  WHEN 10 THEN ${cd}.CM_4  WHEN 11 THEN ${cd}.CM_5
        WHEN 12 THEN ${cd}.CM_6  WHEN 1  THEN ${cd}.CM_7  WHEN 2  THEN ${cd}.CM_8
        WHEN 3  THEN ${cd}.CM_9  WHEN 4  THEN ${cd}.CM_10 WHEN 5  THEN ${cd}.CM_11
      END`;

/* RDC NAME and COVER DAY are on this list for the reason the rest of it exists:
   the EXPORT has carried both since day one and the GRID could show neither,
   which reads as columns having been taken away. RDC_NM is store-mastered (the
   plan stores RDC_CD only), and COVER_DAY is left NULL by the MAJ CAT compute
   even though the column exists — so the grid reads the same master the export
   does, while the sub-level plan, which DOES store its own COVER_DAY, keeps it
   (the COALESCE below). */
const ENRICHED_COLS = {
  store: ['OP_DATE', 'STATE', 'STATUS', 'RDC_NM', 'SEG', 'DIV', 'SUB_DIV',
          'AVG_DENSITY', 'ACC_DENSITY', 'COVER_DAY'],
  cat:   ['SEG', 'DIV', 'SUB_DIV'],
};
const enrichedSrc = (T, kind) => (kind === 'cat' ? `(
    SELECT p.*,
           pm.SEG AS SEG, pm.DIV AS DIV, pm.SUB_DIV AS SUB_DIV
    FROM ${T} p
    LEFT JOIN ${SLV}.SLV_DIM_PRODUCT pm ON pm.MAJ_CAT = p.MAJ_CAT
  )` : `(
    SELECT p.* EXCLUDE (COVER_DAY),
           TO_CHAR(sm.OP_DATE, 'DD-MON-YYYY') AS OP_DATE,
           sm.STATE AS STATE, sm.STATUS AS STATUS, sm.RDC_NM AS RDC_NM,
           pm.SEG     AS SEG,     pm.DIV   AS DIV,   pm.SUB_DIV AS SUB_DIV,
           dn.AVG_DENSITY AS AVG_DENSITY, dn.ACC_DENSITY AS ACC_DENSITY,
           COALESCE(p.COVER_DAY, ${coverDayCase('p', 'cd')}) AS COVER_DAY
    FROM ${T} p
    LEFT JOIN ${SLV}.SLV_TRF_STORE_MASTER sm ON sm.ST_CD  = p.ST_CD
    LEFT JOIN ${SLV}.SLV_DIM_PRODUCT pm      ON pm.MAJ_CAT = p.MAJ_CAT
    LEFT JOIN ${SLV}.SLV_MTF_DENSITY dn      ON dn.MAJ_CAT = p.MAJ_CAT
    LEFT JOIN ${SLV}.SLV_MTF_STORE_COVER_DAYS cd ON cd.ST_CD = p.ST_CD
  )`);
const planSrc = (table, q, enrich) =>
  (enrich ? enrichedSrc(srcTbl(table, q), enrich) : srcTbl(table, q));

/* Sorting an enriched grid column. OP_DATE reaches the grid as a DD-MON-YYYY
   string (see enrichedSrc), and sorting a string like that is sorting by day of
   the month — 01-Apr-2020 ahead of 04-Feb-2017. Reading it back to a DATE for
   the ORDER BY alone keeps the column chronological without putting the raw
   value back on screen. Only the enriched readers may use this: elsewhere
   OP_DATE is still a real DATE, and TO_DATE(<date>, <format>) is an error. */
const DISPLAY_DATE_COLS = new Set(['OP_DATE']);
function planOrderBy(sortBy, sortDir, fallback) {
  const c = safeCol(sortBy);
  if (!c || !DISPLAY_DATE_COLS.has(c.toUpperCase())) return orderByClause(sortBy, sortDir, fallback);
  return `TO_DATE(${sf.q(c)}, 'DD-MON-YYYY') ${String(sortDir).toLowerCase() === 'desc' ? 'DESC' : 'ASC'}`;
}

/* SUBTOTAL ROW (user, 05-Nov-2026): ?totals=1 adds `totals` — the SUM of every additive number
   column over ALL rows the request matches (months, session, page filters, column filters), not
   just the page. The grid pins it under the header. Asked for on page 1 only, so paging costs
   nothing extra. Keys, calendar fields, days, density and % columns are not additive and are left
   out (the cell stays blank). The column list comes from the base table and is cached. */
const NON_ADDITIVE = /^(MONTH_ID|CAL_YEAR|CAL_MONTH|FY|FY_YEAR|SESSION_ID|JOB_ID|ID|SSN|SUB_LEVEL|AVG_DENSITY|ACC_DENSITY|COVER_DAY|COVER_DAYS_CM1|COVER_DAYS_CM2|MRP)$|(_ID|_PCT|_PER|_RATIO|_DAYS|_DAY|_RANK|_SEQ|_DT|_DATE)$/i;
const sumColsCache = new Map();
async function additiveCols(table) {
  if (sumColsCache.has(table)) return sumColsCache.get(table);
  const [db, schema] = GLD.split('.');
  const rows = await sf.query(
    `SELECT COLUMN_NAME FROM ${db}.INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = @sch AND TABLE_NAME = @tbl AND DATA_TYPE IN ('NUMBER', 'FLOAT', 'DECIMAL', 'DOUBLE', 'INTEGER')
      ORDER BY ORDINAL_POSITION`, { sch: schema, tbl: table });
  const cols = rows.map(r => r.COLUMN_NAME).filter(c => !NON_ADDITIVE.test(c));
  sumColsCache.set(table, cols);
  return cols;
}
async function sumRow(table, src, where, binds) {
  const cols = await additiveCols(table);
  if (!cols.length) return null;
  const r = await sf.query(`SELECT ${cols.map(c => `SUM(${sf.q(c)}) AS ${sf.q(c)}`).join(', ')} FROM ${src} ${where}`, binds);
  return r[0] || null;
}
const wantTotals = q => String(q.totals || '') === '1';

function planReader({ table, store, enrich, fallbackOrder }) {
  return asyncHandler(async (req, res) => {
    const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(1000, parseInt(req.query.pageSize, 10) || 100);
    const { where, binds } = planWhere(req.query, { store });
    const orderBy = enrich
      ? planOrderBy(req.query.sortBy, req.query.sortDir, fallbackOrder)
      : orderByClause(req.query.sortBy, req.query.sortDir, fallbackOrder);
    const T = planSrc(table, req.query, enrich);
    const [total, totals] = await Promise.all([
      sf.scalar(`SELECT COUNT(*) FROM ${T} ${where}`, binds).then(Number),
      wantTotals(req.query) ? sumRow(table, T, where, binds) : Promise.resolve(undefined),
    ]);
    const rows = await sf.query(
      `SELECT * FROM ${T} ${where} ORDER BY ${orderBy}
       LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, binds);
    res.json({ rows, total, page, pageSize, ...(totals !== undefined ? { totals } : {}) });
  });
}

router.get('/output', requirePermission(PERM_VIEW), planReader({
  table: 'MTF_IN_PLAN', store: true, enrich: 'store', fallbackOrder: 'CAL_YEAR, CAL_MONTH, ST_CD, MAJ_CAT' }));
router.get('/output-pp', requirePermission(PERM_PP), planReader({
  table: 'MTF_PP_PLAN', store: false, enrich: 'cat', fallbackOrder: 'CAL_YEAR, CAL_MONTH, RDC_CD, MAJ_CAT' }));

function planFilterLists({ table, store }) {
  return asyncHandler(async (req, res) => {
    const T = srcTbl(table, req.query);
    const binds = {};
    // A session's filter lists must be that session's, not the live plan's, or a
    // month the snapshot does not contain would be offered as a chip.
    const sess = sessionOf(req.query);
    const scope = [];
    if (sess) { scope.push('SESSION_ID = @sess'); binds.sess = sess; }
    let yearWhere = '';
    if (req.query.calYear) { scope.push('CAL_YEAR = @cy'); binds.cy = parseInt(req.query.calYear, 10); }
    if (scope.length) yearWhere = 'WHERE ' + scope.join(' AND ');
    const sessWhere = sess ? 'WHERE SESSION_ID = @sess' : '';
    const [yr, mn, a, b] = await Promise.all([
      sf.query(`SELECT DISTINCT CAL_YEAR FROM ${T} ${sessWhere} ORDER BY CAL_YEAR`, binds),
      sf.query(`SELECT DISTINCT CAL_MONTH FROM ${T} ${yearWhere} ORDER BY CAL_MONTH`, binds),
      store ? sf.query(`SELECT DISTINCT ST_CD FROM ${T} ${sessWhere} ORDER BY ST_CD`, binds)
            : sf.query(`SELECT DISTINCT RDC_CD FROM ${T} ${sessWhere ? `${sessWhere} AND` : 'WHERE'} RDC_CD IS NOT NULL ORDER BY RDC_CD`, binds),
      sf.query(`SELECT DISTINCT MAJ_CAT FROM ${T} ${sessWhere} ORDER BY MAJ_CAT`, binds),
    ]);
    if (store) {
      const rdc = await sf.query(`SELECT DISTINCT RDC_CD FROM ${T} WHERE RDC_CD IS NOT NULL ORDER BY RDC_CD`);
      return res.json({
        calYears: yr.map(r => r.CAL_YEAR), calMonths: mn.map(r => r.CAL_MONTH),
        stores: a.map(r => r.ST_CD), majCats: b.map(r => r.MAJ_CAT), rdcs: rdc.map(r => r.RDC_CD),
      });
    }
    res.json({
      calYears: yr.map(r => r.CAL_YEAR), calMonths: mn.map(r => r.CAL_MONTH),
      rdcs: a.map(r => r.RDC_CD), majCats: b.map(r => r.MAJ_CAT),
    });
  });
}
router.get('/output-filters',    requirePermission(PERM_VIEW), planFilterLists({ table: 'MTF_IN_PLAN', store: true }));
router.get('/output-pp-filters', requirePermission(PERM_PP),   planFilterLists({ table: 'MTF_PP_PLAN', store: false }));

/* Distinct values for one plan column, scoped by the page's other filters so
   every listed value yields at least one row. */
/* Column existence, cached per table for the life of the process.
   WHY THIS IS NEEDED, and why the answer is 400 rather than 500.
   safeCol() only checks the SHAPE of an identifier, not that the table has it.
   MTF_PP_PLAN is RDC-grain and has no ST_CD, so `?col=ST_CD` reached Snowflake,
   failed to compile and surfaced as a 500 "Internal Server Error" -- which reads
   as a broken endpoint when it is in fact a bad request against a table that
   legitimately does not carry that column. It now answers 400 and NAMES the
   columns the table does have, which is the difference between a user narrowing
   their filter and a user filing a bug. */
const _colCache = new Map();
async function tableColumns(table) {
  if (!_colCache.has(table)) {
    const cols = await sf.columnsOf(GLD, table);
    _colCache.set(table, new Set(cols.map(c => String(c.COLUMN_NAME).toUpperCase())));
  }
  return _colCache.get(table);
}

async function distinctValues(table, req, { store, enrich }) {
  const c = safeCol(req.query.col);
  if (!c) return { values: [] };
  // The enriched grid's joined columns are filterable like any other, so they
  // have to count as columns the table "has" — they are not in its DDL.
  const have = new Set(await tableColumns(table));
  if (enrich) (ENRICHED_COLS[enrich] || []).forEach(k => have.add(k));
  if (!have.has(c.toUpperCase())) {
    return { badColumn: c, available: [...have].sort() };
  }
  const { where, binds } = planWhere(req.query, { store });
  const w = where ? `${where} AND ${sf.q(c)} IS NOT NULL` : `WHERE ${sf.q(c)} IS NOT NULL`;
  // A formatted date sorts by day of the month as text, so the value picker gets
  // the same TO_DATE read-back the grid's sort uses — the dropdown stays in date
  // order. V itself is still the formatted string the grid shows and filters by.
  // Over the ALIAS, not the column: SELECT DISTINCT only accepts an ORDER BY
  // built from the select list ("[OP_DATE] is not a valid order by expression").
  const ord = DISPLAY_DATE_COLS.has(c.toUpperCase()) ? `TO_DATE(V, 'DD-MON-YYYY')` : 'V';
  const rows = await sf.query(
    `SELECT DISTINCT ${sf.q(c)}::VARCHAR AS V FROM ${planSrc(table, req.query, enrich)} ${w} ORDER BY ${ord} LIMIT 2000`, binds);
  return { values: rows.map(x => x.V) };
}

function distinctRoute(table, opts) {
  return asyncHandler(async (req, res) => {
    const out = await distinctValues(table, req, opts);
    if (out.badColumn) {
      return res.status(400).json({
        error: `${table} has no column "${out.badColumn}".`,
        detail: table === 'MTF_PP_PLAN'
          ? 'The Purchase Plan output is RDC-grain: it has RDC_CD, not ST_CD. '
            + 'Filter the store-grain MTF_IN_PLAN via /output-distinct instead.'
          : undefined,
        column: out.badColumn, availableColumns: out.available,
      });
    }
    res.json({ values: out.values });
  });
}

router.get('/output-distinct',    requirePermission(PERM_VIEW), distinctRoute('MTF_IN_PLAN', { store: true, enrich: 'store' }));
router.get('/output-pp-distinct', requirePermission(PERM_PP),   distinctRoute('MTF_PP_PLAN', { store: false, enrich: 'cat' }));

/* ============================================================================
   EXPORTS
   ----------------------------------------------------------------------------
   MTF_EXPORT_COLS / MTF_EXPORT_DB_ORDER drive the column ORDER, and they are
   copied VERBATIM from the original (transferInPlanMonth.js ~1859-1949). Every
   downstream workbook reads these files by position, so a reordered or extra
   column is a broken report, not a cosmetic change.

   The same rows are also materialised in AKS_OPS.MTF_EXPORT_COLS by
   db-scripts/232 so the contract is diffable — but the export reads the
   constants below, because an export must not need a database round trip to
   know its own column order.
   ========================================================================== */
const TRF_HEADER_LABELS = {
  LEVEL: 'Level', SUB_VALUE: 'Sub Value',
  ST_CD: 'Store', ST_NM: 'Store Name', OP_DATE: 'Op Date', STATE: 'State', STATUS: 'Status',
  RDC_CD: 'RDC', RDC_NM: 'RDC Name', SEG: 'Seg', DIV: 'Div', SUB_DIV: 'Sub Div',
  MAJ_CAT: 'Category', SSN: 'SSN',
  AVG_DENSITY: 'Avg Density', ACC_DENSITY: 'Acc Density',
  MONTH_ID: 'Month ID', MN_ST_DT: 'Month Start', MN_END_DT: 'Month End',
  CAL_YEAR: 'Year', CAL_MONTH: 'Cal Month', MONTH_NM: 'Month',
  COVER_DAY: 'Cover Day',
  BGT_DISP_CL_Q: 'BGT Disp Cl', BGT_DISP_OPT: 'BGT Disp Opt',
  COVER_DAYS_CM1: 'CM+1 Days', COVER_DAYS_CM2: 'CM+2 Days', COVER_SALE_QTY: 'COVER SALE',
  BGT_ST_CL_MBQ: 'BGT ST CL MBQ', BGT_DISP_OPT_MBQ: 'Disp Opt MBQ',
  OP_STK: 'OP ST-STK', NT_ACT_Q: 'NT ACT', NET_BGT_CF: 'NET OP ST-STK',
  CM_SALE_Q: 'CM Sale', CM1_SALE_Q: 'CM+1 Sale', CM2_SALE_Q: 'CM+2 Sale',
  TRF_IN_STK_Q: 'TRF IN REQ', TRF_IN_OPT_CNT: 'TRF Opt Cnt', TRF_IN_OPT_MBQ: 'TRF Opt MBQ',
  DC_MBQ: 'DC MBQ', BGT_CL_STK: 'BGT CL ST-STK', BGT_NT_ACT_Q: 'NT-ACT STK',
  NET_ST_CL_STK_Q: 'NET CL ST-STK', ST_CL_EXCESS_Q: 'ST-EXCESS', ST_CL_SHORT_Q: 'ST-SHORT',
  SUMMER_GRT_Q: 'ST TO DC GRT',
  CREATED_AT: 'Created At', CREATED_BY: 'Created By',
};
const PP_HEADER_LABELS = {
  LEVEL: 'Level', SUB_VALUE: 'Sub Value',
  RDC_CD: 'RDC-CD', RDC_NM: 'RDC-NM', SEG: 'Seg', DIV: 'Div', SUB_DIV: 'Sub Div',
  MAJ_CAT: 'Category', SSN: 'SSN',
  MONTH_ID: 'Month ID', MN_ST_DT: 'Month Start', MN_END_DT: 'Month End',
  CAL_YEAR: 'Year', CAL_MONTH: 'Cal Month', MONTH_NM: 'Month',
  DC_STK_Q: 'DC Stock', GRT_STK_Q: 'GRT Stock', S_GRT_STK_Q: 'ST TO DC GRT',
  BIN_CAP_DC_TEAM: 'Bin Cap DC Team', BIN_CAP: 'Bin Cap',
  BGT_DISP_CL_Q: 'BGT Disp Cl',
  CM_SALE_Q: 'CM Sale', CM1_SALE_Q: 'CM+1 Sale', CM2_SALE_Q: 'CM+2 Sale', CM3_SALE_Q: 'CM+3 Sale',
  BGT_ST_OP_MBQ: 'BGT ST Op MBQ', NET_ST_OP_STK_Q: 'Net ST Op Stk',
  BGT_DC_OP_STK_Q: 'DC OP STK', NT_ACT_Q: 'NT Act (DC)', BGT_CF_STK_Q: 'NET DC OP STK',
  TTL_GRT_STK_Q: 'TTL GRT Stk', OP_GRT_STK_Q: 'OP GRT Stk', NT_ACT_STK: 'NT Act Stk',
  GRT_CONS_PCT: 'GRT Cons %', GRT_CONS_Q: 'GRT CONS',
  PP_NET_BGT_CF_STK_Q: 'TTL DC OP STK',
  CM_TRF_OUT_Q: 'CM TRF OUT', 'CM+1_TRF_OUT_Q': 'CM+1 TRF OUT', TTL_TRF_OUT_Q: 'TTL TRF OUT',
  BGT_ST_CL_MBQ: 'BGT ST Cl MBQ', NET_BGT_ST_CL_STK_Q: 'NET CL ST-STK',
  NET_SSNL_CL_STK_Q: 'Net Ssnl Cl Stk',
  BGT_DC_MBQ: 'DC MBQ Sale', BGT_DC_CL_MBQ: 'DC Cl MBQ', BGT_DC_CL_STK_Q: 'DC Cl Stock',
  BGT_PUR_Q_INIT: 'BGT Pur Init', POS_PO_RAISED: 'Pos PO', NEG_PO_RAISED: 'Neg PO',
  BGT_CO_CL_STK_Q: 'CO Cl Stock',
  DC_STK_EXCESS_Q: 'DC Excess', DC_STK_SHORT_Q: 'DC Short',
  ST_STK_EXCESS_Q: 'ST-EXCESS', ST_STK_SHORT_Q: 'ST-SHORT',
  CO_STK_EXCESS_Q: 'CO Excess', CO_STK_SHORT_Q: 'CO Short',
  DEL_PEND_Q: 'Del Pend', GRT_BIN_REQ: 'GRT Bin Req',
  SUMMER_GRT_Q: 'ST TO DC GRT',
  CREATED_AT: 'Created At', CREATED_BY: 'Created By',
};
const capHeader = (dict, dbCol) => (dict[dbCol] || String(dbCol).replace(/_/g, ' ')).toUpperCase();

/* The GRID and the EXPORT show the same rows, so a column on screen that is
   missing from the workbook reads as data loss — ACC DENSITY was the one that
   got noticed. The four the grid had and the export did not are APPENDED, never
   interleaved: positions 1-41 are the contract above, and a downstream workbook
   that reads MTF_IN_PLAN.csv by column number keeps working because nothing it
   counts to has moved. New columns land past CREATED_BY. */
// TRF: 41 contract columns + 4 appended grid columns, sequence from MTF_IN_PLAN.csv.
const MTF_EXPORT_DB_ORDER = [
  'ST_CD', 'ST_NM', 'OP_DATE', 'STATUS', 'RDC_CD', 'RDC_NM', 'SEG', 'DIV', 'SUB_DIV',
  'MAJ_CAT', 'SSN', 'MN_ST_DT', 'MN_END_DT', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_NM', 'COVER_DAY',
  'OP_STK', 'NT_ACT_Q', 'NET_BGT_CF', 'CM_SALE_Q', 'CM1_SALE_Q', 'CM2_SALE_Q',
  'COVER_DAYS_CM1', 'COVER_DAYS_CM2', 'COVER_SALE_QTY', 'BGT_DISP_CL_Q', 'BGT_DISP_OPT',
  'BGT_ST_CL_MBQ', 'BGT_DISP_OPT_MBQ', 'TRF_IN_STK_Q', 'TRF_IN_OPT_CNT', 'TRF_IN_OPT_MBQ', 'DC_MBQ',
  'BGT_CL_STK', 'BGT_NT_ACT_Q', 'NET_ST_CL_STK_Q', 'ST_CL_EXCESS_Q', 'ST_CL_SHORT_Q',
  'CREATED_AT', 'CREATED_BY',
  // appended — on the grid since, absent from the original 41
  'STATE', 'AVG_DENSITY', 'ACC_DENSITY', 'MONTH_ID',
  'SUMMER_GRT_Q',                      // db-scripts/450 (Dec APP/S excess drop)
];
// PP: 53 columns, sequence from the DC PUR ALGO.xlsx PURCHASE sheet. NOTE it is
// 53 of MTF_PP_PLAN's 56 — TRF_OUT_Q and GRT_CL_STK_Q are deliberately absent, and
// S_GRT_STK_Q (always 0; the real ST TO DC GRT is SUMMER_GRT_Q) was dropped 24-Nov-2026.
const PP_EXPORT_DB_ORDER = [
  'RDC_CD', 'RDC_NM', 'MAJ_CAT', 'SSN',
  'MONTH_ID', 'MN_ST_DT', 'MN_END_DT', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_NM',
  'DC_STK_Q', 'GRT_STK_Q',
  'BIN_CAP_DC_TEAM', 'BIN_CAP',
  'BGT_DISP_CL_Q',
  'CM_SALE_Q', 'CM1_SALE_Q', 'CM2_SALE_Q', 'CM3_SALE_Q',
  'BGT_ST_OP_MBQ', 'NET_ST_OP_STK_Q',
  'BGT_DC_OP_STK_Q', 'NT_ACT_Q', 'BGT_CF_STK_Q',
  'TTL_GRT_STK_Q', 'OP_GRT_STK_Q', 'NT_ACT_STK',
  'GRT_CONS_PCT', 'GRT_CONS_Q',
  'PP_NET_BGT_CF_STK_Q',
  'CM_TRF_OUT_Q', 'CM+1_TRF_OUT_Q', 'TTL_TRF_OUT_Q',
  'BGT_ST_CL_MBQ', 'NET_BGT_ST_CL_STK_Q',
  'NET_SSNL_CL_STK_Q',
  'BGT_DC_MBQ', 'BGT_DC_CL_MBQ',
  'BGT_DC_CL_STK_Q', 'BGT_PUR_Q_INIT',
  'POS_PO_RAISED', 'NEG_PO_RAISED',
  'BGT_CO_CL_STK_Q',
  'DC_STK_EXCESS_Q', 'DC_STK_SHORT_Q',
  'ST_STK_EXCESS_Q', 'ST_STK_SHORT_Q',
  'CO_STK_EXCESS_Q', 'CO_STK_SHORT_Q',
  'DEL_PEND_Q', 'GRT_BIN_REQ',
  'CREATED_AT', 'CREATED_BY',
  // appended — the category hierarchy the PP grid joins from the product master
  'SEG', 'DIV', 'SUB_DIV',
  'SUMMER_GRT_Q',                      // db-scripts/451: sum of store SUMMER_GRT_Q
];
const MTF_EXPORT_COLS = MTF_EXPORT_DB_ORDER.map(db => ({ db, hdr: capHeader(TRF_HEADER_LABELS, db) }));
const PP_EXPORT_COLS  = PP_EXPORT_DB_ORDER.map(db => ({ db, hdr: capHeader(PP_HEADER_LABELS, db) }));

/* ?cols=KEY1,KEY2,… — export in the column order the GRID is showing.
   The grid lets each user reorder and hide columns and remembers it per user, so
   the workbook arriving in a different order than the screen it was exported
   from is a real complaint. This honours that layout: given keys are emitted in
   the given order, and a column the user hid is left out.

   OPT-IN ON PURPOSE. Without the parameter the contract order above is used,
   untouched — the note at the top of this section is not decoration: downstream
   workbooks read these files BY POSITION. So the scheduled dumps, the CSV
   routes and every other caller keep the positional contract, and only a person
   clicking Export on a grid they personally rearranged gets their own order. The
   header text still comes from the same label map, so only the sequence moves.

   Unknown keys are dropped rather than trusted — the caller does not get to
   invent a column name and have it reach a query. An empty result falls back to
   the full contract order, so a bad parameter exports everything rather than
   nothing. */
function exportColsFor(colsParam, defaultCols) {
  if (!colsParam || typeof colsParam !== 'string') return defaultCols;
  const byKey = new Map(defaultCols.map(c => [c.db, c]));
  const picked = [];
  const seen = new Set();
  for (const raw of colsParam.split(',')) {
    const k = raw.trim();
    if (!k || seen.has(k) || !byKey.has(k)) continue;
    seen.add(k);
    picked.push(byKey.get(k));
  }
  return picked.length ? picked : defaultCols;
}

/* toLocaleDateString builds a new Intl formatter on EVERY call — measured as 46%
   of a 306k-row export's CPU (2026-10-09), because CREATED_AT is formatted on
   every row. One formatter, and a cache keyed by the instant: a session's rows
   all carry the same CREATED_AT, so this is one format per export, not per row.
   Output is byte-identical to the toLocaleDateString call it replaces. */
const DMY_FMT = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });
const fmtDateCache = new Map();
function fmtDate(v) {
  if (!v) return '';
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d)) return String(v);
  const k = d.getTime();
  let s = fmtDateCache.get(k);
  if (s === undefined) {
    s = DMY_FMT.format(d).replace(/ /g, '-');
    if (fmtDateCache.size > 5000) fmtDateCache.clear();
    fmtDateCache.set(k, s);
  }
  return s;
}

/* A plan date, YYYY-MM-DD — the grid's own rendering, reproduced.
   NOT toISOString(): that converts to UTC first, and a Date at local midnight in
   IST goes back a day (the trap documented at db/snowflake.js csvCell, measured
   once as a whole calendar shifted by -1). A string the driver already handed
   over as YYYY-MM-DD is returned untouched, so the file carries the value the
   screen showed character for character; anything else passes through rather
   than being guessed at. */
function fmtPlanDate(v) {
  if (v === null || v === undefined || v === '') return '';
  if (v instanceof Date) {
    const p = n => String(n).padStart(2, '0');
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
  }
  const m = /^\d{4}-\d{2}-\d{2}/.exec(String(v));
  return m ? m[0] : String(v);
}
function fmtNum(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return v === 0 ? '-' : v.toFixed(2);
  const n = Number(v);
  return Number.isFinite(n) ? (n === 0 ? '-' : n.toFixed(2)) : String(v);
}
function csvCell(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/* OP_DATE is NOT here: the export SELECT already formats it (DD-MON-YYYY, the
   same string the grid shows), so running it through fmtDate would re-parse a
   formatted string and print the export's older 2-digit-year form back. */
/* MONTH START / MONTH END leave in the EXACT shape the grid shows them,
   2026-09-01, not the 01-Sep-26 the rest of the workbook's dates wear. The grid
   prints what Snowflake hands back for a DATE (YYYY-MM-DD) and the export used
   to reformat it, so one row read two different ways depending on whether you
   were looking at the screen or at the file — and on the Purchase side it was
   reformatted in the CSV but left a real date cell in the XLSX. One list now,
   both plans, both file formats, MAJ CAT and sub-level.
   CREATED_AT is deliberately NOT here: it is an audit stamp, not a plan month. */
const EXPORT_ISO_DATE_COLS = new Set(['MN_ST_DT', 'MN_END_DT']);
const EXPORT_DATE_COLS = new Set(['CREATED_AT']);
const EXPORT_NUM_COLS  = new Set([
  'COVER_DAY', 'OP_STK', 'NT_ACT_Q', 'NET_BGT_CF', 'CM_SALE_Q', 'CM1_SALE_Q', 'CM2_SALE_Q',
  'COVER_DAYS_CM1', 'COVER_DAYS_CM2', 'COVER_SALE_QTY', 'BGT_DISP_CL_Q', 'BGT_DISP_OPT',
  'BGT_ST_CL_MBQ', 'BGT_DISP_OPT_MBQ', 'TRF_IN_STK_Q', 'TRF_IN_OPT_CNT', 'TRF_IN_OPT_MBQ',
  'DC_MBQ', 'BGT_CL_STK', 'BGT_NT_ACT_Q', 'NET_ST_CL_STK_Q', 'ST_CL_EXCESS_Q', 'ST_CL_SHORT_Q',
  'AVG_DENSITY', 'ACC_DENSITY', 'SUMMER_GRT_Q',
]);

/* The enriched TRF export SELECT. Identical to the original's, except that the
   CAL_MONTH -> CM_n cover-day translation now comes from coverDayCase() — the
   SAME expression the grid enrichment uses, so the workbook and the screen
   cannot drift apart on that column. */
function trfExportSql(where, trfSrc = `${GLD}.MTF_IN_PLAN`) {
  return `
    SELECT
      p.ST_CD, p.ST_NM,
      TO_CHAR(sm.OP_DATE, 'DD-MON-YYYY') AS OP_DATE,
      IFNULL(sm.STATUS, '')  AS STATUS,
      p.RDC_CD,
      IFNULL(sm.RDC_NM, '')  AS RDC_NM,
      IFNULL(pm.SEG, '')     AS SEG,
      IFNULL(pm.DIV, '')     AS DIV,
      IFNULL(pm.SUB_DIV, '') AS SUB_DIV,
      p.MAJ_CAT, p.SSN,
      p.MN_ST_DT, p.MN_END_DT,
      p.CAL_YEAR, p.CAL_MONTH, p.MONTH_NM,
      COALESCE(p.COVER_DAY, ${coverDayCase('p', 'cd')}) AS COVER_DAY,
      p.OP_STK, p.NT_ACT_Q, p.NET_BGT_CF,
      p.CM_SALE_Q, p.CM1_SALE_Q, p.CM2_SALE_Q,
      p.COVER_DAYS_CM1, p.COVER_DAYS_CM2, p.COVER_SALE_QTY,
      p.BGT_DISP_CL_Q, p.BGT_DISP_OPT, p.BGT_ST_CL_MBQ, p.BGT_DISP_OPT_MBQ,
      p.TRF_IN_STK_Q, p.TRF_IN_OPT_CNT, p.TRF_IN_OPT_MBQ, p.DC_MBQ,
      p.BGT_CL_STK, p.BGT_NT_ACT_Q, p.NET_ST_CL_STK_Q,
      p.ST_CL_EXCESS_Q, p.ST_CL_SHORT_Q,
      p.CREATED_AT, p.CREATED_BY,
      -- appended columns, from the same masters the grid enriches with. The
      -- density join is SLV_MTF_DENSITY (this module's own master, the one the
      -- DENSITY bulk upload writes), not SLV_DIM_PRODUCT -- see ENRICHED_COLS.
      IFNULL(sm.STATE, '') AS STATE,
      dn.AVG_DENSITY, dn.ACC_DENSITY,
      p.MONTH_ID,
      p.SUMMER_GRT_Q
    FROM ${trfSrc} p
    LEFT JOIN ${SLV}.SLV_TRF_STORE_MASTER sm ON sm.ST_CD = p.ST_CD
    LEFT JOIN ${SLV}.SLV_DIM_PRODUCT pm      ON pm.MAJ_CAT = p.MAJ_CAT
    LEFT JOIN ${SLV}.SLV_MTF_DENSITY dn      ON dn.MAJ_CAT = p.MAJ_CAT
    LEFT JOIN ${SLV}.SLV_MTF_STORE_COVER_DAYS cd ON cd.ST_CD = p.ST_CD
    ${where}
    ORDER BY p.CAL_YEAR, p.CAL_MONTH, p.ST_CD, p.MAJ_CAT`;
}

/* Appending to a WHERE that may not exist yet. */
const andWhere = (where, clauses) =>
  (!clauses.length ? where
    : where ? `${where} AND ${clauses.join(' AND ')}`
            : `WHERE ${clauses.join(' AND ')}`);

function prefixedPlanWhere(q, { store, prefix }) {
  const binds = {};
  const wheres = [];
  const mid = numInClause(`${prefix}MONTH_ID`, q.monthIds, binds, 'mid'); if (mid) wheres.push(mid);
  // Exporting a session must export THAT session, not the live plan behind it.
  const sess = sessionOf(q);
  if (sess) { wheres.push(`${prefix}SESSION_ID = @sess`); binds.sess = sess; }
  const yr = numInClause(`${prefix}CAL_YEAR`, q.calYear, binds, 'y');            if (yr) wheres.push(yr);
  const mn = numInClause(`${prefix}CAL_MONTH`, q.months || q.calMonth, binds, 'm'); if (mn) wheres.push(mn);
  if (store) { const st = inClause(`${prefix}ST_CD`, q.stCd, binds, 's'); if (st) wheres.push(st); }
  const rd = inClause(`${prefix}RDC_CD`, q.rdcCd, binds, 'r');   if (rd) wheres.push(rd);
  const ct = inClause(`${prefix}MAJ_CAT`, q.majCat, binds, 'c'); if (ct) wheres.push(ct);
  return { where: wheres.length ? 'WHERE ' + wheres.join(' AND ') : '', binds };
}

/* What the user is looking at is what they get. The filter bar above the grid
   (Year / Month / Store / RDC / Category) was the only thing the export saw, so
   a grid narrowed to nine rows with the column filters still downloaded every
   row of the selected store — the download did not match the screen.

   The column filters are applied OUTSIDE the export SELECT, not folded into its
   WHERE, and that is the whole trick: colFilterClauses() emits bare column names
   (`"SEG"::VARCHAR IN (…)`), while the export joins five tables, so a bare SEG or
   ST_CD inside that query is either ambiguous or the wrong table's. Wrapping it
   filters the RESULT columns, which are exactly the ones the grid is showing and
   filtering on — joined and computed columns included. */
/* The grid's sort for an export (operator, 15-Oct-2026 — "the displayed view
   should be downloadable"): ?sortBy/&sortDir, the same pair the grid readers
   take. Only a column the export itself writes may be named, so a stale or
   unknown key falls back to the fixed order rather than failing the SQL. */
function exportSortClause(q, cols) {
  const k = String(q.sortBy || '').trim();
  if (!k || !cols.some(c => c.db === k)) return null;
  return orderByClause(k, q.sortDir, null);
}

function trfExportQuery(q, src) {
  const { where, binds } = prefixedPlanWhere(q, { store: true, prefix: 'p.' });
  const cf = colFilterClauses(q.colFilters, binds);
  const base = trfExportSql(where, src);
  const ob = exportSortClause(q, MTF_EXPORT_COLS);
  const sql = cf.length
    ? `SELECT * FROM (${base}) WHERE ${cf.join(' AND ')}
       ORDER BY ${ob ? `${ob}, ` : ''}CAL_YEAR, CAL_MONTH, ST_CD, MAJ_CAT`
    : (ob ? `SELECT * FROM (${base}) ORDER BY ${ob}, CAL_YEAR, CAL_MONTH, ST_CD, MAJ_CAT` : base);
  return { sql, binds };
}

router.get('/export-csv', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const { sql, binds } = trfExportQuery(req.query, srcTbl('MTF_IN_PLAN', req.query));
  const filename = `MTF_IN_PLAN_${req.query.calYear || 'all'}_M${req.query.calMonth || 'all'}.csv`;
  let wrote = 0;
  await sf.stream(sql, binds, (row) => {
    if (!wrote) {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.write(MTF_EXPORT_COLS.map(c => csvCell(c.hdr)).join(',') + '\r\n');
    }
    res.write(MTF_EXPORT_COLS.map(({ db }) => {
      const v = row[db];
      if (EXPORT_ISO_DATE_COLS.has(db)) return csvCell(fmtPlanDate(v));
      if (EXPORT_DATE_COLS.has(db)) return csvCell(fmtDate(v));
      if (EXPORT_NUM_COLS.has(db))  return csvCell(fmtNum(v));
      return csvCell(db === 'SSN' ? ssnOut(v ?? '') : (v ?? ''));
    }).join(',') + '\r\n');
    wrote++;
  }, { warehouse: LOAD_WH });
  if (!wrote) return res.status(404).json({ error: 'No data to export' });
  res.end();
}));

/* The PP export reads through the SAME product-master enrichment the PP grid
   does (planSrc + 'cat'), so SEG / DIV / SUB_DIV — grid-only until now — land in
   the workbook too, and the grid's column filters can be applied directly: this
   source is already a derived table, so the bare column names colFilterClauses
   emits resolve against its output. No wrap needed, unlike the TRF side. */
function ppExportQuery(q) {
  const { where, binds } = prefixedPlanWhere(q, { store: false, prefix: '' });
  const w = andWhere(where, colFilterClauses(q.colFilters, binds));
  const ob = exportSortClause(q, PP_EXPORT_COLS);
  return {
    sql: `SELECT * FROM ${planSrc('MTF_PP_PLAN', q, 'cat')} ${w}
          ORDER BY ${ob ? `${ob}, ` : ''}CAL_YEAR, CAL_MONTH, RDC_CD, MAJ_CAT`,
    binds,
  };
}

router.get('/export-pp-csv', requirePermission(PERM_PP), asyncHandler(async (req, res) => {
  const { sql, binds } = ppExportQuery(req.query);
  const filename = `MTF_PP_PLAN_${req.query.calYear || 'all'}_M${req.query.calMonth || 'all'}.csv`;
  let wrote = 0;
  await sf.stream(sql,
    binds, (row) => {
      if (!wrote) {
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.write(PP_EXPORT_COLS.map(c => c.hdr).join(',') + '\r\n');
      }
      res.write(PP_EXPORT_COLS.map(({ db }) => csvCell(
        EXPORT_ISO_DATE_COLS.has(db) ? fmtPlanDate(row[db]) : (row[db] ?? ''))).join(',') + '\r\n');
      wrote++;
    }, { warehouse: LOAD_WH });
  if (!wrote) return res.status(404).json({ error: 'No data to export' });
  res.end();
}));

/* XLSX exports. The original hands >=50k rows to src/workers/xlsxWorker.js to
   keep the event loop free; that worker only builds a workbook from arrays, so
   it is reused unchanged. */
function buildXlsx(headerRow, dataRows, sheetName) {
  const toBuffer = data => (Buffer.isBuffer(data) ? data : Buffer.from(data));
  if (dataRows.length < 50000) {
    const ws = XLSX.utils.aoa_to_sheet([headerRow, ...dataRows]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    return Promise.resolve(toBuffer(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })));
  }
  const { Worker } = require('worker_threads');
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, '..', '..', 'workers', 'xlsxWorker.js'),
      { workerData: { headerRow, dataRows, sheetName } });
    w.on('message', data => resolve(toBuffer(data)));
    w.on('error', reject);
    w.on('exit', code => { if (code !== 0) reject(new Error(`XLSX worker exited ${code}`)); });
  });
}

const XL_NUM_COLS = new Set(['CAL_YEAR', 'CAL_MONTH', 'MONTH_ID', ...EXPORT_NUM_COLS]);
// The three plan exports below stream (utils/streamTableXlsx): a full session is
// ~3.7M rows, which buildXlsx held in memory (5.4 GB, never finished) and which
// one Excel sheet cannot hold anyway — it rolls onto a new sheet per 1M rows.
const { streamTableXlsx } = require('../../utils/streamTableXlsx');
const planCell = (row, db) => {
  const v = row[db];
  if (v == null) return '';
  if (EXPORT_ISO_DATE_COLS.has(db)) return fmtPlanDate(v);
  if (EXPORT_DATE_COLS.has(db)) return fmtDate(v);
  if (XL_NUM_COLS.has(db)) return typeof v === 'number' ? v : (parseFloat(v) || 0);
  return db === 'SSN' ? ssnOut(v) : v;
};

/* ============================================================================
   ALGO PARAMS — the tunable constants of both monthly algorithms
   ----------------------------------------------------------------------------
   Edited on Monthly > Algo Config, stored as ONE row of JSON in
   AKS_OPS.MTF_ALGO_PARAMS, read by ml-engine at the start of every run
   (app/algo_params.py). Same one-row contract as SALE_PLAN_ALGO_PARAMS.

   An ABSENT key means "use the engine default", so this endpoint never needs to
   know the defaults and must not invent them: the algorithms own them, and a
   second copy here would be a second thing to keep in step. The page shows
   defaults it gets from GET /algo-params/defaults, which the engine serves.

   WHAT IS NOT VALIDATED HERE, ON PURPOSE: the VALUES. ml-engine coerces each
   one against its default's type and falls back when it will not parse, so a
   bad number costs a fallback rather than a dead run. What IS enforced is the
   KEY SET — an unknown key is rejected rather than stored, because a typo that
   silently persists ("dc_mbq_day") looks exactly like a setting that does
   nothing, and that is a support call nobody can answer from the screen.
   ========================================================================== */
const ALGO_PARAM_KEYS = new Set([
  // transfer_in_month.TRF_DEFAULTS
  'dc_mbq_special_month', 'dc_mbq_days', 'dc_mbq_days_base', 'dc_mbq_source',
  'dc_mbq_zero_status', 'dc_mbq_extra_rules',
  'cover_day_default', 'cover_day_missing', 'cover_month_days',
  'full_cover_month', 'full_cover_seasons', 'full_cover_source',
  'density_factor',
  'nt_enabled', 'nt_factor_in_season', 'nt_factor_off_season', 'nt_in_season_ssns', 'nt_pct_by_ssn',
  'op_excess_rules',   // Season-End Excess lines {month, segs, cats, ssns} — one rule, no default (24-Nov-2026)
  'op_excess_month', 'op_excess_segs', 'op_excess_ssns',   // no longer read (replaced by op_excess_rules); kept so old saved sets validate   // 2nd season-end excess rule (MAR · W/PW), 24-Nov-2026
  // purchase_plan_month.PP_DEFAULTS
  'grt_nt_act_in_pct', 'grt_nt_act_off_pct', 'grt_nt_act_ssns', 'grt_nt_act_pct_by_ssn',
  'grt_trf_out_pct', 'grt_trf_out_pct_w', 'grt_winter_ssns',
  'grt_cons_pct_by_month', 'grt_trf_cap_by_month',
  'grt_half_trf_pct',   // no longer read (GRT_CONS_Q has no half-transfer term since 20-Nov-2026); kept so saved sets still validate
  'bin_cap_default',
]);

/* GET /algo-params/defaults — proxied straight from ml-engine, which serves them
   out of TRF_DEFAULTS / PP_DEFAULTS. Deliberately NOT a copy kept here: the page
   shows "default: 60" beside every field, and a copy that drifts from the engine
   would put a confident wrong number on the screen. Declared BEFORE
   /algo-params/log and /algo-params so Express matches the literal path. */
router.get('/algo-params/defaults', requireAny([PERM_VIEW, PERM_PP]), asyncHandler(async (req, res) => {
  const { aksMlGet } = require('./aksMlEngine');
  // '/compute/...' — aksMlBase() already carries the /aks prefix, so the path
  // passed here starts at /compute, the same as every other call in this module.
  return aksMlGet(res, '/compute/transfer-in-month/algo-defaults', { timeoutMs: 15_000 });
}));

/* GET /algo-params/options — the pick-lists for season and segment fields,
   straight from the product master (SLV_DIM_PRODUCT), which is also where the
   engine reads each category's SSN and SEG. Declared before /algo-params. */
router.get('/algo-params/options', requireAny([PERM_VIEW, PERM_PP]), asyncHandler(async (req, res) => {
  const rows = await sf.query(
    `SELECT 'SSN' AS K, UPPER(TRIM(SSN)) AS V, COUNT(*) AS N FROM ${SLV}.SLV_DIM_PRODUCT
       WHERE NULLIF(TRIM(SSN), '') IS NOT NULL GROUP BY 2
     UNION ALL
     SELECT 'SEG', UPPER(TRIM(SEG)), COUNT(*) FROM ${SLV}.SLV_DIM_PRODUCT
       WHERE NULLIF(TRIM(SEG), '') IS NOT NULL GROUP BY 2
     UNION ALL
     SELECT 'CAT', UPPER(TRIM(MAJ_CAT)), COUNT(*) FROM ${SLV}.SLV_DIM_PRODUCT
       WHERE NULLIF(TRIM(MAJ_CAT), '') IS NOT NULL GROUP BY 2
     ORDER BY 1, 3 DESC`);
  const pick = (k) => rows.filter(r => r.K === k).map(r => ({ v: r.V, n: Number(r.N) }));

  // Plan months = the wide views' window (slot 0 = calendar's first month), and
  // the uploaded GRT CONS % mapped onto them, so the grid's grey value is
  // exactly what a run would read for that month x season.
  const w = await mtfWindow();
  const months = [];
  const grtCons = {};
  if (w) {
    for (let i = 0; i < MTF_WINDOW_SLOTS; i++) {
      const idx = w.startIdx + i, y = Math.floor(idx / 12), m = idx % 12 + 1;
      months.push({ id: String(y * 100 + m), label: `${MON3_UP[m - 1]}-${String(y).slice(2)}`, slot: i });
    }
    try {
      const cols = months.map(mo => `CM_${mo.slot}`).join(', ');
      const up = await sf.query(`SELECT SSN, ${cols} FROM ${SLV}.SLV_MTF_GRT_CONTRIBUTION`);
      for (const r of up) {
        const ssn = String(r.SSN || '').trim().toUpperCase();
        for (const mo of months) {
          const v = r[`CM_${mo.slot}`];
          (grtCons[mo.id] = grtCons[mo.id] || {})[ssn] = v == null ? 0 : +(Number(v) * 100).toFixed(4);
        }
      }
    } catch (e) { console.warn('[algo-params/options] GRT CONS upload unreadable:', e.message); }
  }
  // Categories alphabetical (searched by name), not by article count.
  const cat = pick('CAT').sort((a, b) => a.v.localeCompare(b.v));
  res.json({ ssn: pick('SSN'), seg: pick('SEG'), cat, months, grtCons });
}));

// GET /algo-params — the saved set (or {}), plus who last touched it.
router.get('/algo-params', requireAny([PERM_VIEW, PERM_PP]), asyncHandler(async (req, res) => {
  const row = await sf.queryOne(
    `SELECT PARAMS_JSON, UPDATED_BY, UPDATED_AT FROM ${OPS}.MTF_ALGO_PARAMS
     ORDER BY UPDATED_AT DESC NULLS LAST LIMIT 1`);
  if (!row || !row.PARAMS_JSON) return res.json({ params: {}, updatedBy: null, updatedAt: null });
  let params = {};
  try { params = JSON.parse(row.PARAMS_JSON) || {}; } catch { params = {}; }
  res.json({ params, updatedBy: row.UPDATED_BY, updatedAt: row.UPDATED_AT });
}));

// GET /algo-params/log — the audit trail, newest first.
router.get('/algo-params/log', requireAny([PERM_VIEW, PERM_PP]), asyncHandler(async (req, res) => {
  const rows = await sf.query(
    `SELECT CHANGED_AT, CHANGED_BY, PARAMS_JSON, PREV_JSON
     FROM ${OPS}.MTF_ALGO_PARAMS_LOG ORDER BY CHANGED_AT DESC LIMIT 50`);
  res.json(rows.map(r => {
    let cur = {}, prev = null;
    try { cur = JSON.parse(r.PARAMS_JSON) || {}; } catch { /* keep {} */ }
    if (r.PREV_JSON) { try { prev = JSON.parse(r.PREV_JSON); } catch { prev = null; } }
    // The diff is computed HERE rather than on the page: the log is the record
    // of what changed, and a reader should not have to trust a client to work
    // that out from two blobs.
    const keys = new Set([...Object.keys(cur), ...Object.keys(prev || {})]);
    const changed = [];
    for (const k of keys) {
      const a = prev ? prev[k] : undefined;
      const b = cur[k];
      if (JSON.stringify(a) !== JSON.stringify(b)) changed.push({ key: k, from: a ?? null, to: b ?? null });
    }
    return { at: r.CHANGED_AT, by: r.CHANGED_BY, changed };
  }));
}));

/* POST /algo-params — replace the single row, and log what it replaced.

   Writing the log INSIDE the same transaction as the swap: a saved parameter
   set with no audit row is worse than a failed save, because the number is live
   and nothing says who put it there. */
router.post('/algo-params', requirePermission(PERM_ALGO), asyncHandler(async (req, res) => {
  const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? req.body : null;
  if (!body) return res.status(400).json({ error: 'Body must be a JSON object of parameters.' });

  const unknown = Object.keys(body).filter(k => !ALGO_PARAM_KEYS.has(k));
  if (unknown.length) {
    return res.status(400).json({
      error: `Unknown parameter${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`,
    });
  }
  // Month x season grids: {"YYYYMM": {SSN: percent 0-100}}.
  for (const k of ['grt_cons_pct_by_month', 'grt_trf_cap_by_month']) {
    const g = body[k];
    if (g === undefined || g === null || g === '') continue;
    if (typeof g !== 'object' || Array.isArray(g)) return res.status(400).json({ error: `${k} must be a month → season → % map.` });
    for (const [mk, row] of Object.entries(g)) {
      if (!/^\d{6}$/.test(mk) || !row || typeof row !== 'object' || Array.isArray(row)) {
        return res.status(400).json({ error: `${k}: bad month ${mk}.` });
      }
      for (const [ssn, v] of Object.entries(row)) {
        const n = Number(v);
        if (v === '' || !Number.isFinite(n) || n < 0 || n > 100) {
          return res.status(400).json({ error: `${k === 'grt_cons_pct_by_month' ? 'GRT CONS' : 'TRF-OUT CAP'} % for ${mk} / ${ssn} must be between 0 and 100.` });
        }
      }
      if (!Object.keys(row).length) delete g[mk];
    }
    if (!Object.keys(g).length) delete body[k];
  }
  // Per-season non-active % tables: {SSN: percent 0-100}.
  for (const k of ['nt_pct_by_ssn', 'grt_nt_act_pct_by_ssn']) {
    const m = body[k];
    if (m === undefined || m === null || m === '') continue;
    if (typeof m !== 'object' || Array.isArray(m)) return res.status(400).json({ error: `${k} must be a season → % map.` });
    for (const [ssn, v] of Object.entries(m)) {
      const n = Number(v);
      if (v === '' || !Number.isFinite(n) || n < 0 || n > 100) {
        return res.status(400).json({ error: `Not-act % for season ${ssn} must be between 0 and 100.` });
      }
    }
    if (!Object.keys(m).length) delete body[k];
  }
  // Season-End Excess lines: each needs a month 1-12; segs / cats / ssns are
  // code lists (empty = all). An empty list of lines = rule off.
  if (body.op_excess_rules !== undefined && body.op_excess_rules !== null && body.op_excess_rules !== '') {
    const lines = body.op_excess_rules;
    if (!Array.isArray(lines)) return res.status(400).json({ error: 'Season-End Excess must be a list of lines.' });
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const m = Number(l?.month);
      if (!l || typeof l !== 'object' || !Number.isInteger(m) || m < 1 || m > 12) {
        return res.status(400).json({ error: `Season-End Excess line ${i + 1}: pick a month.` });
      }
      // `use` = month the Purchase Plan starts using the returned stock; blank = next month.
      if (l.use !== undefined && l.use !== null && l.use !== '') {
        const u = Number(l.use);
        if (!Number.isInteger(u) || u < 1 || u > 12) return res.status(400).json({ error: `Season-End Excess line ${i + 1}: bad "use in Purchase Plan" month.` });
      }
      for (const k of ['segs', 'cats', 'ssns']) {
        if (l[k] !== undefined && !Array.isArray(l[k])) return res.status(400).json({ error: `Season-End Excess line ${i + 1}: ${k} must be a list.` });
      }
    }
    if (!lines.length) delete body.op_excess_rules;
  }
  // Cover Sale rule: all three parts or none — a half-set rule is silently off
  // in the engine, which is worse than a refusal here.
  {
    const fc = ['full_cover_month', 'full_cover_seasons', 'full_cover_source'];
    const set = fc.filter(k => { const v = body[k]; return !(v === '' || v == null || (Array.isArray(v) && !v.length) || Number(v) === 0 && k === 'full_cover_month'); });
    if (set.length && set.length < fc.length) {
      return res.status(400).json({ error: 'Cover Sale rule is incomplete — set month, sale month and seasons together, or clear all three.' });
    }
    if (body.full_cover_source && !/^CM([1-9]|1[01])?$/.test(String(body.full_cover_source))) {
      return res.status(400).json({ error: 'Cover Sale: sale month must be CM, CM1 … CM11.' });
    }
  }
  // Extra special-month lines: a list of {month 1-12, source CM1|CM2, days, base}.
  // Checked here so a malformed line is a 400 on save, not a line the engine
  // silently skips at run time.
  if (body.dc_mbq_extra_rules !== undefined && body.dc_mbq_extra_rules !== '' && body.dc_mbq_extra_rules !== null) {
    const lines = body.dc_mbq_extra_rules;
    if (!Array.isArray(lines)) return res.status(400).json({ error: 'dc_mbq_extra_rules must be a list.' });
    for (const [i, l] of lines.entries()) {
      const m = Number(l?.month), d = Number(l?.days), b = Number(l?.base);
      if (!l || typeof l !== 'object' || !Number.isInteger(m) || m < 1 || m > 12
          || !['CM1', 'CM2'].includes(String(l.source || '').toUpperCase())
          || l.days === '' || l.base === '' || !Number.isFinite(d) || !Number.isFinite(b)) {
        return res.status(400).json({ error: `Special-month line ${i + 2} is incomplete — month, sale, days and base are all required.` });
      }
    }
  }
  // A cleared field arrives as '' and means "back to the engine default", which
  // is stored by NOT storing the key. Keeping '' would make the engine's
  // "absent means default" rule depend on a falsy check it does not do.
  const params = {};
  for (const [k, v] of Object.entries(body)) {
    if (v === '' || v === null || v === undefined) continue;
    if (Array.isArray(v) && !v.length) continue;
    params[k] = v;
  }

  const tbl = `${OPS}.MTF_ALGO_PARAMS`;
  const prev = await sf.queryOne(
    `SELECT PARAMS_JSON FROM ${tbl} ORDER BY UPDATED_AT DESC NULLS LAST LIMIT 1`);
  const by = req.user?.username || 'system';
  const json = JSON.stringify(params);

  await sf.transaction(async (q) => {
    await q(`DELETE FROM ${tbl}`);
    await q(`INSERT INTO ${tbl} (PARAMS_JSON, UPDATED_BY, UPDATED_AT)
             SELECT @json, @by, CURRENT_TIMESTAMP()`, { json, by });
    await q(`INSERT INTO ${OPS}.MTF_ALGO_PARAMS_LOG (CHANGED_AT, CHANGED_BY, PARAMS_JSON, PREV_JSON)
             SELECT CURRENT_TIMESTAMP(), @by, @json, @prev`,
      { by, json, prev: prev?.PARAMS_JSON ?? null });
  });

  const n = Number(await sf.scalar(`SELECT COUNT(*) FROM ${tbl}`));
  if (n !== 1) {
    return res.status(409).json({ error: `${tbl} must hold exactly one row after a save, found ${n}.` });
  }
  res.json({ ok: true, params });
}));

router.get('/export-xlsx', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const { sql, binds } = trfExportQuery(req.query, srcTbl('MTF_IN_PLAN', req.query));
  const cols = exportColsFor(req.query.cols, MTF_EXPORT_COLS);
  await streamTableXlsx(res, {
    sql, binds, streamOpts: { warehouse: LOAD_WH },
    headers: cols.map(c => c.hdr), mapRow: row => cols.map(({ db }) => planCell(row, db)),
    sheetName: 'TRF_IN_PLAN',
    filename: `MTF_IN_PLAN_${req.query.calYear || 'all'}_M${req.query.calMonth || 'all'}.xlsx`,
  });
}));

router.get('/export-pp-xlsx', requirePermission(PERM_PP), asyncHandler(async (req, res) => {
  const { sql, binds } = ppExportQuery(req.query);
  const cols = exportColsFor(req.query.cols, PP_EXPORT_COLS);
  await streamTableXlsx(res, {
    sql, binds, streamOpts: { warehouse: LOAD_WH },
    headers: cols.map(c => c.hdr),
    // Same cell values as before: plan dates formatted, everything else as stored.
    mapRow: row => cols.map(({ db }) => (EXPORT_ISO_DATE_COLS.has(db) ? fmtPlanDate(row[db]) : (row[db] ?? ''))),
    sheetName: 'MTF_PP_PLAN',
    filename: `MTF_PP_PLAN_${req.query.calYear || 'all'}_M${req.query.calMonth || 'all'}.xlsx`,
  });
}));

/* ============================================================================
   REPORTING AGGREGATES
   ========================================================================== */
function yearMonthWhere(q, extra = {}) {
  const binds = {};
  const wheres = [];
  const sc = sessionClause(q, binds); if (sc) wheres.push(sc);
  const mid = monthIdClause(q, binds); if (mid) wheres.push(mid);
  if (q.cal_year) { wheres.push('CAL_YEAR = @cy'); binds.cy = parseInt(q.cal_year, 10); }
  const mn = numInClause('CAL_MONTH', q.months, binds, 'm'); if (mn) wheres.push(mn);
  if (extra.rdc && q.rdcCd)  { wheres.push('RDC_CD = @rdc'); binds.rdc = String(q.rdcCd); }
  if (extra.cat && q.majCat) { wheres.push('MAJ_CAT = @mc'); binds.mc = String(q.majCat); }
  if (extra.store && q.stCd) { const st = inClause('ST_CD', q.stCd, binds, 's'); if (st) wheres.push(st); }
  return { where: wheres.length ? 'WHERE ' + wheres.join(' AND ') : '', binds };
}

const TRF_METRICS = `
    SUM(TRF_IN_STK_Q)   AS TRF_IN_STK_Q,
    SUM(OP_STK)         AS OP_STK,
    SUM(CM_SALE_Q)      AS CM_SALE_Q,
    SUM(BGT_DISP_CL_Q)  AS BGT_DISP_CL_Q,
    SUM(BGT_ST_CL_MBQ)  AS BGT_ST_CL_MBQ,
    SUM(BGT_CL_STK)     AS BGT_CL_STK,
    SUM(NET_BGT_CF)     AS NET_BGT_CF,
    SUM(DC_MBQ)         AS DC_MBQ,
    SUM(ST_CL_EXCESS_Q) AS ST_CL_EXCESS_Q,
    SUM(ST_CL_SHORT_Q)  AS ST_CL_SHORT_Q,
    SUM(SUMMER_GRT_Q)   AS SUMMER_GRT_Q`;

const PP_METRICS = `
    SUM(BGT_PUR_Q_INIT)   AS BGT_PUR_Q_INIT,
    SUM(POS_PO_RAISED)    AS POS_PO_RAISED,
    SUM(NEG_PO_RAISED)    AS NEG_PO_RAISED,
    SUM(DC_STK_Q)         AS DC_STK_Q,
    SUM(BGT_DC_CL_STK_Q)  AS BGT_DC_CL_STK_Q,
    SUM(DC_STK_EXCESS_Q)  AS DC_STK_EXCESS_Q,
    SUM(DC_STK_SHORT_Q)   AS DC_STK_SHORT_Q,
    SUM(TRF_OUT_Q)        AS TRF_OUT_Q,
    SUM(GRT_CONS_Q)       AS GRT_CONS_Q,
    SUM(SUMMER_GRT_Q)     AS SUMMER_GRT_Q`;

/* One card per year in the Saved sidebar.

   MONTHS is what the year actually holds, so a card can show its month chips the
   way the Month Plan Saved page does — a year with 4 months and a year with 12
   are otherwise indistinguishable until you click one.

   LAST_COMPUTED_TXT exists because LAST_COMPUTED_AT IS NOT IST. CREATED_AT is a
   naive datetime.utcnow() from the compute (a TIMESTAMP_NTZ holding UTC), so the
   card was rendering a 10:46 IST run as "05:16 am" — measured on MTF_PP_PLAN,
   2026-08-31. The raw column is still sent so the live SQL Server variant, whose
   value really is local time, keeps formatting it exactly as before; the mirror's
   page prefers this preformatted string. */
function yearsReader(table) {
  return asyncHandler(async (req, res) => {
    /* GROUPED BY FISCAL YEAR, because that is the year the business plans in:
       2026-27 is Apr-2026 .. Mar-2027. Grouped by CAL_YEAR the same data broke
       into 2026 (Jul-Dec), 2027 (all twelve) and 2028 (Jan-Apr) — three cards
       that each straddle two planning years and none of which is a year anyone
       plans for.

       MONTH_IDS carries the months as YYYYMM rather than 1..12: a fiscal year
       contains two calendar years, so 4 alone would be ambiguous, and MONTH_ID
       already sorts Apr..Mar without a lookup (202704 .. 202803).

       CAL_YEAR is still returned — as the fiscal year's own number — so callers
       that treat it as an opaque bucket id keep working. */
    res.json(await sf.query(`
      WITH B AS (
        SELECT MONTH_ID, CREATED_AT, CREATED_BY,
               IFF(CAL_MONTH >= 4, CAL_YEAR, CAL_YEAR - 1) AS FY
        FROM ${GLD}.${table}
      )
      SELECT FY,
             FY                                        AS CAL_YEAR,
             FY || '-' || RIGHT(TO_VARCHAR(FY + 1), 2) AS FY_LABEL,
             COUNT(*)        AS ROW_COUNT,
             MAX(CREATED_AT) AS LAST_COMPUTED_AT,
             ${IST_TXT(UTC_TO_IST('MAX(CREATED_AT)'))} AS LAST_COMPUTED_TXT,
             LISTAGG(DISTINCT MONTH_ID, ',') WITHIN GROUP (ORDER BY MONTH_ID) AS MONTH_IDS,
             MAX(CREATED_BY) AS CREATED_BY
      FROM B
      GROUP BY FY
      ORDER BY FY DESC`));
  });
}
router.get('/output-years',    requirePermission(PERM_VIEW), yearsReader('MTF_IN_PLAN'));
router.get('/output-pp-years', requirePermission(PERM_PP),   yearsReader('MTF_PP_PLAN'));

router.get('/output-agg', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const { where, binds } = yearMonthWhere(req.query, { rdc: true, cat: true, store: true });
  const T = srcTbl('MTF_IN_PLAN', req.query);
  let sql;
  switch (req.query.group_by) {
    case 'rdc':
      sql = `SELECT RDC_CD, COUNT(DISTINCT ST_CD) AS STORE_COUNT,
                    COUNT(DISTINCT MAJ_CAT) AS CAT_COUNT, ${TRF_METRICS}
             FROM ${T} ${where} GROUP BY RDC_CD ORDER BY RDC_CD`; break;
    case 'majcat':
      sql = `SELECT MAJ_CAT, SSN, COUNT(DISTINCT ST_CD) AS STORE_COUNT, ${TRF_METRICS}
             FROM ${T} ${where} GROUP BY MAJ_CAT, SSN ORDER BY MAJ_CAT`; break;
    case 'store':
      sql = `SELECT ST_CD, ST_NM, RDC_CD, COUNT(DISTINCT MAJ_CAT) AS CAT_COUNT, ${TRF_METRICS}
             FROM ${T} ${where} GROUP BY ST_CD, ST_NM, RDC_CD ORDER BY ST_CD`; break;
    case 'storesum':
      sql = `SELECT ST_CD, ST_NM, RDC_CD, MAJ_CAT, SSN, ${TRF_METRICS}
             FROM ${T} ${where} GROUP BY ST_CD, ST_NM, RDC_CD, MAJ_CAT, SSN
             ORDER BY ST_CD, MAJ_CAT`; break;
    default:
      return res.status(400).json({ error: 'Invalid group_by — must be rdc|majcat|store|storesum' });
  }
  res.json(ssnOutRows(await sf.query(sql, binds)));
}));

router.get('/output-pp-agg', requirePermission(PERM_PP), asyncHandler(async (req, res) => {
  const { where, binds } = yearMonthWhere(req.query, { rdc: true, cat: true });
  const T = srcTbl('MTF_PP_PLAN', req.query);
  let sql;
  if (req.query.group_by === 'rdc') {
    sql = `SELECT RDC_CD, RDC_NM, COUNT(DISTINCT MAJ_CAT) AS CAT_COUNT, ${PP_METRICS}
           FROM ${T} ${where} GROUP BY RDC_CD, RDC_NM ORDER BY RDC_CD`;
  } else if (req.query.group_by === 'majcat') {
    sql = `SELECT MAJ_CAT, SSN, ${PP_METRICS}
           FROM ${T} ${where} GROUP BY MAJ_CAT, SSN ORDER BY MAJ_CAT`;
  } else {
    return res.status(400).json({ error: 'Invalid group_by — must be rdc|majcat' });
  }
  res.json(ssnOutRows(await sf.query(sql, binds)));
}));

/* Dynamic GROUP BY. Both the dimensions and the metrics are filtered against an
   allow-list copied from the original — an unlisted column is DROPPED, not
   quoted, so a caller cannot group by an arbitrary expression. */
function customAgg({ table, dims, mets, perm }) {
  return asyncHandler(async (req, res) => {
    const rawDims = String(req.query.group_cols || '').split(',').map(s => s.trim()).filter(c => dims.has(c));
    const rawMets = String(req.query.metric_cols || '').split(',').map(s => s.trim()).filter(c => mets.has(c));
    if (!rawDims.length) return res.status(400).json({ error: 'group_cols required' });
    const { where, binds } = yearMonthWhere(req.query);
    const metSql = rawMets.length ? rawMets.map(m => `SUM(${sf.q(m)}) AS ${sf.q(m)}`).join(', ') + ',' : '';
    const dimList = rawDims.map(sf.q).join(', ');
    res.json(ssnOutRows(await sf.query(`
      SELECT ${dimList}, ${metSql} COUNT(*) AS ROW_COUNT
      FROM ${srcTbl(table, req.query)} ${where}
      GROUP BY ${dimList}
      ORDER BY ${dimList}`, binds)));
  });
}
router.get('/output-custom', requirePermission(PERM_VIEW), customAgg({
  table: 'MTF_IN_PLAN',
  dims: new Set(['RDC_CD', 'MAJ_CAT', 'ST_CD', 'ST_NM', 'SSN', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_NM']),
  mets: new Set(['TRF_IN_STK_Q', 'OP_STK', 'CM_SALE_Q', 'CM1_SALE_Q', 'COVER_SALE_QTY',
                 'BGT_DISP_CL_Q', 'BGT_ST_CL_MBQ', 'BGT_CL_STK', 'NET_BGT_CF',
                 'ST_CL_EXCESS_Q', 'ST_CL_SHORT_Q', 'DC_MBQ', 'SUMMER_GRT_Q']),
}));
router.get('/output-pp-custom', requirePermission(PERM_PP), customAgg({
  table: 'MTF_PP_PLAN',
  dims: new Set(['RDC_CD', 'RDC_NM', 'MAJ_CAT', 'SSN', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_NM']),
  mets: new Set(['BGT_PUR_Q_INIT', 'POS_PO_RAISED', 'NEG_PO_RAISED', 'DC_STK_Q',
                 'BGT_DC_CL_STK_Q', 'DC_STK_EXCESS_Q', 'DC_STK_SHORT_Q', 'TRF_OUT_Q', 'GRT_CONS_Q',
                 'SUMMER_GRT_Q']),
}));

/* ============================================================================
   DYNAMIC GROUP-BY  —  /output-group, /output-group-pp
   ----------------------------------------------------------------------------
   One endpoint serving both grouped views on the Saved Plans pages: pick an
   ordered set of columns, read the roll-up flat (one row per group combination)
   or as a tree (one level at a time, drilling into `path`). Flat is simply the
   tree's last level with no path, so there is ONE aggregation code path, one
   allow-list and one cap for both.

   WHY NOT /output-custom, which already does a dynamic GROUP BY:
     1. It reads srcTbl(), not planSrc(), so it has NO master enrichment — STATE,
        STATUS, SEG, DIV, SUB_DIV, OP_DATE and the densities are columns the
        Detail grid shows but that endpoint cannot group by. Those are the ones
        worth grouping by.
     2. It builds its WHERE with yearMonthWhere(), which ignores colFilters. A
        planner who filters the grid to STATUS='OLD' and then grouped would get
        the UNFILTERED roll-up with nothing on screen saying so.
     3. It has no paging, no sort, no row cap and returns a bare array:
        group_cols=ST_CD,MAJ_CAT on a 2.3M-row session is ~328k rows in one JSON
        response.
   It is left exactly as it is (nothing calls it) rather than quietly given a
   different contract under the same name on two variants.

   AGGREGATION IS NOT ALWAYS SUM. Measured on session SMTWMQQ8U, grouping
   MTF_PP_PLAN_SAVED by SEG: AVG(GRT_CONS_PCT) reads 0.1441 for APP where the
   pooled SUM(GRT_CONS_Q)/SUM(TTL_GRT_STK_Q) truth is 0.0386 — a 3.7x
   overstatement, the same class of fault documented at sf_mis_report.py:8-24
   ("once made an MTD column read 71 lakh where the truth was 5.5 lakh"). So each
   measure carries its own aggregate: 'sum', 'avg', or 'wavg' recomputed from a
   pooled numerator and denominator. A ratio is NEVER averaged.

   Note that COVER_DAY / COVER_DAYS_* and the densities being absent from
   /output-custom's metric whitelist was load-bearing, not an oversight — it is
   how they avoided being summed. Here they are present and marked 'avg'.
   ========================================================================== */

/* A groupable column. `maxOnly` marks a display companion (ST_NM beside ST_CD):
   emitted as MAX() and kept OUT of the GROUP BY, so choosing the code does not
   silently widen the key by the name. Pattern taken from salePlan's dim cfg. */
const GROUP_DIMS = {
  trf: {
    ST_CD:     { label: 'STORE' },
    ST_NM:     { label: 'STORE NAME', maxOnly: true },
    RDC_CD:    { label: 'RDC' },
    RDC_NM:    { label: 'RDC NAME', maxOnly: true },
    STATE:     { label: 'STATE' },
    STATUS:    { label: 'STATUS' },
    OP_DATE:   { label: 'OPENING DATE' },
    SEG:       { label: 'SEG' },
    DIV:       { label: 'DIV' },
    SUB_DIV:   { label: 'SUB DIV' },
    MAJ_CAT:   { label: 'CATEGORY' },
    SSN:       { label: 'SSN' },
    MONTH_ID:  { label: 'MONTH ID' },
    MONTH_NM:  { label: 'MONTH' },
    CAL_YEAR:  { label: 'YEAR' },
    CAL_MONTH: { label: 'CAL MONTH' },
  },
  pp: {
    RDC_CD:    { label: 'RDC-CD' },                 // Purchase names (planners' sheet, 14-Nov-2026)
    RDC_NM:    { label: 'RDC-NM', maxOnly: true },
    SEG:       { label: 'SEG' },
    DIV:       { label: 'DIV' },
    SUB_DIV:   { label: 'SUB DIV' },
    MAJ_CAT:   { label: 'CATEGORY' },
    SSN:       { label: 'SSN' },
    MONTH_ID:  { label: 'MONTH ID' },
    MONTH_NM:  { label: 'MONTH' },
    CAL_YEAR:  { label: 'YEAR' },
    CAL_MONTH: { label: 'CAL MONTH' },
  },
};

/* A measure and how it rolls up. Keep in step with frontend/src/config/
   mtfMonthCols.js — that file drives the labels and the picker, this one owns
   the SQL. A column in one and not the other surfaces as the 400 below, which
   is why the allow-list lives here and not in the request. */
const SUM_TRF = ['OP_STK', 'NT_ACT_Q', 'NET_BGT_CF', 'CM_SALE_Q', 'CM1_SALE_Q',
  'CM2_SALE_Q', 'COVER_SALE_QTY', 'BGT_DISP_CL_Q', 'BGT_DISP_OPT',
  'BGT_ST_CL_MBQ', 'BGT_DISP_OPT_MBQ', 'TRF_IN_STK_Q', 'TRF_IN_OPT_CNT',
  'TRF_IN_OPT_MBQ', 'DC_MBQ', 'BGT_CL_STK', 'BGT_NT_ACT_Q', 'NET_ST_CL_STK_Q',
  'ST_CL_EXCESS_Q', 'ST_CL_SHORT_Q', 'SUMMER_GRT_Q'];
const AVG_TRF = ['COVER_DAY', 'COVER_DAYS_CM1', 'COVER_DAYS_CM2',
  'AVG_DENSITY', 'ACC_DENSITY'];

const SUM_PP = ['DC_STK_Q', 'GRT_STK_Q', 'BGT_DISP_CL_Q',
  'CM_SALE_Q', 'CM1_SALE_Q', 'CM2_SALE_Q', 'CM3_SALE_Q', 'BGT_ST_OP_MBQ',
  'NET_ST_OP_STK_Q', 'BGT_DC_OP_STK_Q', 'NT_ACT_Q', 'BGT_CF_STK_Q',
  'TTL_GRT_STK_Q', 'OP_GRT_STK_Q', 'NT_ACT_STK', 'GRT_CONS_Q',
  'PP_NET_BGT_CF_STK_Q', 'CM_TRF_OUT_Q', 'CM+1_TRF_OUT_Q', 'TTL_TRF_OUT_Q',
  'BGT_ST_CL_MBQ', 'NET_BGT_ST_CL_STK_Q', 'NET_SSNL_CL_STK_Q', 'BGT_DC_MBQ',
  'BGT_DC_CL_MBQ', 'BGT_DC_CL_STK_Q', 'GRT_CL_STK_Q', 'BGT_PUR_Q_INIT',
  'POS_PO_RAISED', 'NEG_PO_RAISED', 'BGT_CO_CL_STK_Q', 'DC_STK_EXCESS_Q',
  'DC_STK_SHORT_Q', 'ST_STK_EXCESS_Q', 'ST_STK_SHORT_Q', 'CO_STK_EXCESS_Q',
  'CO_STK_SHORT_Q', 'DEL_PEND_Q', 'GRT_BIN_REQ', 'SUMMER_GRT_Q'];
const AVG_PP = ['BIN_CAP', 'BIN_CAP_DC_TEAM'];

const mkMeasures = (sums, avgs, ratios = {}) => {
  const m = {};
  for (const k of sums) m[k] = { agg: 'sum' };
  for (const k of avgs) m[k] = { agg: 'avg' };
  for (const [k, v] of Object.entries(ratios)) m[k] = { agg: 'wavg', ...v };
  return m;
};
const GROUP_MEASURES = {
  trf: mkMeasures(SUM_TRF, AVG_TRF),
  pp:  mkMeasures(SUM_PP,  AVG_PP,
        { GRT_CONS_PCT: { num: 'GRT_CONS_Q', den: 'TTL_GRT_STK_Q' } }),
};

/* Groups past this many stop being a report and start being a data dump. The
   response still carries page 1 — see the note on the absent preflight below. */
const GROUP_ROW_CAP  = 50000;
const GROUP_PAGE_MAX = 500;

/* The SELECT term for one measure.
   - sum  : COALESCE, so a NULL contributes 0 rather than poisoning the sum.
   - avg  : NO coalesce. AVG already skips NULLs, and coalescing a missing
            density to 0 would drag the mean down with rows that have no value.
   - wavg : pooled numerator over pooled denominator, NULLIF'd so an all-zero
            denominator answers NULL instead of failing the query. */
function measureSql(key, cfg) {
  const out = sf.q(key);
  if (cfg.agg === 'avg')  return `AVG(${sf.q(key)}) AS ${out}`;
  if (cfg.agg === 'wavg') {
    return `SUM(COALESCE(${sf.q(cfg.num)}, 0)) / NULLIF(SUM(COALESCE(${sf.q(cfg.den)}, 0)), 0) AS ${out}`;
  }
  return `SUM(COALESCE(${sf.q(key)}, 0)) AS ${out}`;
}

/* `path` — the ancestors a tree row has already drilled into — is merged into
   colFilters rather than becoming its own WHERE dialect, so it reuses
   colFilterClauses (an array becomes an exact IN) and every filter the grid had
   set stays in force. The path wins on a collision: you cannot be looking at
   DW01's children and have RDC_CD filtered to something else. */
function queryWithPath(q) {
  let path = {};
  try { path = q.path ? JSON.parse(q.path) : {}; } catch { path = {}; }
  const keys = Object.keys(path || {});
  if (!keys.length) return q;
  let cf = {};
  try { cf = q.colFilters ? JSON.parse(q.colFilters) : {}; } catch { cf = {}; }
  for (const k of keys) {
    const v = path[k];
    cf[k] = Array.isArray(v) ? v : [v == null ? '' : String(v)];
  }
  return { ...q, colFilters: JSON.stringify(cf) };
}

/* The one place the grouped SELECT is built, shared by the grid reader and the
   CSV exporter below. Two builders would be two chances for the file and the
   screen to disagree about what "grouped by RDC and STATE" means. */
function buildGroupSql(req, { table, DIMS, METS, store, enrich }) {
    /* Dimensions, in the caller's order — the order IS the hierarchy. Unknown
       names are NOT silently dropped the way /output-custom drops them: a
       grouping that quietly loses a level produces numbers that look right and
       are not. 400 and name what is valid, as dynAgg and distinctValues do. */
    const asked = String(req.query.groupCols || '').split(',').map(s => s.trim()).filter(Boolean);
    const bad = asked.filter(c => !Object.prototype.hasOwnProperty.call(DIMS, c));
    if (!asked.length || bad.length) {
      return { error: {
        error: !asked.length
          ? 'groupCols required — name at least one groupable column.'
          : `Not groupable: ${bad.join(', ')}.`,
        badColumns: bad,
        groupable: Object.keys(DIMS),
      } };
    }
    const dedup = [...new Set(asked)];

    /* Tree level: group by the first `level` dimensions only. Flat mode sends
       level = groupCols.length, which is also the default. */
    const lvl = Math.max(1, Math.min(dedup.length, parseInt(req.query.level, 10) || dedup.length));
    const active = dedup.slice(0, lvl);

    /* Measures: whatever the caller asked for that this table actually has,
       else every one of them. Same 400 doctrine as the dimensions. */
    const askedMet = String(req.query.measures || '').split(',').map(s => s.trim()).filter(Boolean);
    const badMet = askedMet.filter(c => !Object.prototype.hasOwnProperty.call(METS, c));
    if (badMet.length) {
      return { error: {
        error: `Not a measure of ${table}: ${badMet.join(', ')}.`,
        badColumns: badMet, measures: Object.keys(METS),
      } };
    }
    const mets = askedMet.length ? [...new Set(askedMet)] : Object.keys(METS);

    const q = queryWithPath(req.query);
    const { where, binds } = planWhere(q, { store });
    const T = planSrc(table, q, enrich);

    const keyCols = active.filter(c => !DIMS[c].maxOnly);
    /* Every chosen dim could be maxOnly (STORE NAME alone). MAX() with no
       GROUP BY is a single-row aggregate, which is a legitimate grand-total
       answer, so this is allowed rather than rejected. */
    const groupBy = keyCols.length ? `GROUP BY ${keyCols.map(sf.q).join(', ')}` : '';
    const dimSel = active.map(c => (DIMS[c].maxOnly ? `MAX(${sf.q(c)}) AS ${sf.q(c)}` : sf.q(c)));
    const metSel = mets.map(m => measureSql(m, METS[m]));

    /* Sort: a key dim, or any selected measure, or the row count. The active
       key columns are ALWAYS appended as tiebreakers — without them LIMIT/OFFSET
       over a non-unique sort can repeat a row on one page and skip it on the
       next (salePlan.js:3501-3514 learned this the same way). */
    const sortAsked = safeCol(req.query.sortBy);
    const sortable = new Set([...keyCols, ...mets, 'ROW_COUNT']);
    const dir = String(req.query.sortDir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
    const tie = keyCols.map(c => `${sf.q(c)} ASC`);
    const orderBy = (sortAsked && sortable.has(sortAsked))
      ? [`${sf.q(sortAsked)} ${dir} NULLS LAST`, ...tie.filter(t => !t.startsWith(`${sf.q(sortAsked)} `))]
      : (tie.length ? tie : ['1']);

    const selectList = [...dimSel, ...metSel].join(', ');
    const orderList = orderBy.join(', ');
    return {
      active, mets, keyCols, binds, dedup, lvl,
      /* Same FROM, same WHERE, same GROUP BY, same ORDER BY as the grid — only
         the row window differs. */
      forPage: (page, pageSize) => `
      SELECT ${selectList},
             COUNT(*) AS ROW_COUNT,
             COUNT(*) OVER () AS "_TOTAL_ROWS"
      FROM ${T} ${where}
      ${groupBy}
      ORDER BY ${orderList}
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
      forTotals: () => `
      SELECT ${metSel.join(', ') || '1 AS ONE'}, COUNT(*) AS ROW_COUNT
      FROM ${T} ${where}`,
      forExport: (cap) => ({
        active, mets, binds,
        sql: `
      SELECT ${selectList}, COUNT(*) AS ROW_COUNT
      FROM ${T} ${where}
      ${groupBy}
      ORDER BY ${orderList}
      LIMIT ${cap}`,
      }),
    };
}

function groupReader({ table, side, store, enrich }) {
  const DIMS = GROUP_DIMS[side];
  const METS = GROUP_MEASURES[side];
  return asyncHandler(async (req, res) => {
    const built = buildGroupSql(req, { table, DIMS, METS, store, enrich });
    if (built.error) return res.status(400).json(built.error);
    const { active, mets, binds, dedup, lvl } = built;

    const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(GROUP_PAGE_MAX, Math.max(1, parseInt(req.query.pageSize, 10) || 100));

    /* NO PREFLIGHT COUNT, deliberately — and this is where we depart from
       salePlan's customTooWide, which fires two COUNT queries before the real
       one. It has to: its endpoint returns every row in a bare array, so it must
       know the size before it commits. This one is paged from the first request,
       so the wire is already bounded and COUNT(*) OVER () yields the true group
       count ON the page query. One query instead of three on a warehouse where
       concurrent queries queue, and the over-cap case still renders page 1 with
       an advisory instead of a 413 and an empty screen. */
    const pageSql = built.forPage(page, pageSize);

    /* Grand total over EVERY group, not the visible page — the same WHERE with
       no GROUP BY. A footer that summed the page would disagree with the data
       above it the moment anyone paged. Skippable via totals=0 once the client
       holds it, since it cannot change while grouping and filters are fixed. */
    const wantTotals = String(req.query.totals ?? '1') !== '0';
    const totalsSql = built.forTotals();

    const [rows, totalsRows] = await Promise.all([
      sf.query(pageSql, binds),
      wantTotals ? sf.query(totalsSql, binds) : Promise.resolve([]),
    ]);

    const total = rows.length ? Number(rows[0]._TOTAL_ROWS) : 0;
    const clean = ssnOutRows(rows.map(r => { const o = { ...r }; delete o._TOTAL_ROWS; return o; }));

    res.json({
      rows: clean,
      total,
      page,
      pageSize,
      totals: wantTotals ? (totalsRows[0] || null) : null,
      groupBy: active,
      measures: mets,
      /* The tree renders an expander only where one will work, rather than
         offering a drill that 400s or returns the same row back. */
      hasChildren: lvl < dedup.length,
      tooWide: total > GROUP_ROW_CAP
        ? { rows: total, cap: GROUP_ROW_CAP,
            hint: 'Remove a group column, narrow the months, or use Excel export.' }
        : null,
    });
  });
}

router.get('/output-group', requirePermission(PERM_VIEW), groupReader({
  table: 'MTF_IN_PLAN', side: 'trf', store: true, enrich: 'store' }));
router.get('/output-group-pp', requirePermission(PERM_PP), groupReader({
  table: 'MTF_PP_PLAN', side: 'pp', store: false, enrich: 'cat' }));

/* The pickers are served from THIS map, not from a second copy in the frontend,
   so a column can never be offered in the UI and refused by the query. */
router.get('/output-group-meta', requirePermission(PERM_VIEW), (req, res) => {
  const side = req.query.side === 'pp' ? 'pp' : 'trf';
  res.json({
    side,
    dims: Object.entries(GROUP_DIMS[side]).map(([key, d]) => ({ key, ...d })),
    measures: Object.entries(GROUP_MEASURES[side]).map(([key, m]) => ({ key, agg: m.agg })),
    rowCap: GROUP_ROW_CAP,
    pageMax: GROUP_PAGE_MAX,
  });
});

/* The grouped result as a CSV, streamed.
   The grid caps itself at a page; an export is exactly the case where someone
   legitimately wants all of it, so this has no page — but it does have a hard
   stop. GROUP_EXPORT_CAP is the line past which this stops being a report: the
   rows are written as they arrive (so the browser sees progress and the server
   holds one row at a time), and if the cap is hit the file ends with a truncation
   marker rather than a silent short file that reads as the whole answer. */
const GROUP_EXPORT_CAP = 200000;

function groupExport({ table, side, store, enrich }) {
  const DIMS = GROUP_DIMS[side];
  const METS = GROUP_MEASURES[side];
  return asyncHandler(async (req, res) => {
    const built = buildGroupSql(req, { table, DIMS, METS, store, enrich });
    if (built.error) return res.status(400).json(built.error);
    const { active, mets, sql, binds } = built.forExport(GROUP_EXPORT_CAP);
    const hdr = [...active, ...mets, 'ROW_COUNT'];
    const filename = `${table}_GROUPED_${active.join('-')}.csv`;
    let wrote = 0;
    await sf.stream(sql, binds, (row) => {
      if (!wrote) {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.write(hdr.map(h => csvCell(h.replace(/_/g, ' '))).join(',') + '\r\n');
      }
      res.write(hdr.map(h => csvCell(h === 'SSN' ? ssnOut(row[h] ?? '') : (row[h] ?? ''))).join(',') + '\r\n');
      wrote++;
    });
    if (!wrote) return res.status(404).json({ error: 'No data to export' });
    if (wrote >= GROUP_EXPORT_CAP) {
      res.write(`"TRUNCATED at ${GROUP_EXPORT_CAP} groups — narrow the grouping or the months"\r\n`);
    }
    res.end();
  });
}

router.get('/output-group-export', requirePermission(PERM_VIEW), groupExport({
  table: 'MTF_IN_PLAN', side: 'trf', store: true, enrich: 'store' }));
router.get('/output-group-pp-export', requirePermission(PERM_PP), groupExport({
  table: 'MTF_PP_PLAN', side: 'pp', store: false, enrich: 'cat' }));

/* ============================================================================
   PIVOT — the grouped read with the MONTHS across the top
   ----------------------------------------------------------------------------
   Rows: the picked hierarchy columns (GROUP_DIMS minus the month columns, which
   ARE the pivot's columns). Columns: one block per picked MONTH_ID holding the
   picked measures, then a TOTAL block over all of them.

   Same FROM / WHERE as /output-group (planSrc + planWhere: session, monthIds,
   column filters), same allow-lists, and each measure keeps ITS OWN roll-up
   inside every month cell — sum / avg / pooled ratio — so a density is never
   summed and a ratio never averaged here either. TOTAL is exactly what the
   grouped view shows for the same rows (measureSql over every month).
   ========================================================================== */
const PIVOT_MONTH_DIMS = new Set(['MONTH_ID', 'MONTH_NM', 'CAL_YEAR', 'CAL_MONTH']);
const PIVOT_MAX_MONTHS = 24;
const PIVOT_MON = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pivotMonthLabel = mid => `${PIVOT_MON[mid % 100] || mid % 100} ${String(Math.floor(mid / 100)).slice(2)}`;

/* One month cell of one measure — the measure's own roll-up, restricted to the month. */
function pivotCellSql(mid, key, cfg) {
  const inM = `"MONTH_ID" = ${mid}`;
  const alias = sf.q(`M${mid}__${key}`);
  if (cfg.agg === 'avg') return `AVG(IFF(${inM}, ${sf.q(key)}, NULL)) AS ${alias}`;
  if (cfg.agg === 'wavg') {
    return `SUM(IFF(${inM}, COALESCE(${sf.q(cfg.num)}, 0), 0))`
      + ` / NULLIF(SUM(IFF(${inM}, COALESCE(${sf.q(cfg.den)}, 0), 0)), 0) AS ${alias}`;
  }
  return `SUM(IFF(${inM}, COALESCE(${sf.q(key)}, 0), 0)) AS ${alias}`;
}

function buildPivotSql(req, { table, DIMS, METS, store, enrich, sub }) {
  const asked = String(req.query.groupCols || '').split(',').map(s => s.trim()).filter(Boolean);
  const rowDims = [...new Set(asked)].filter(c => !PIVOT_MONTH_DIMS.has(c));
  const bad = rowDims.filter(c => !Object.prototype.hasOwnProperty.call(DIMS, c));
  if (!rowDims.length || bad.length) {
    return { error: { error: !rowDims.length ? 'Pick at least one row column.' : `Not groupable: ${bad.join(', ')}.`,
      groupable: Object.keys(DIMS).filter(c => !PIVOT_MONTH_DIMS.has(c)) } };
  }
  const askedMet = String(req.query.measures || '').split(',').map(s => s.trim()).filter(Boolean);
  const badMet = askedMet.filter(c => !Object.prototype.hasOwnProperty.call(METS, c));
  if (!askedMet.length || badMet.length) {
    return { error: { error: !askedMet.length ? 'Pick at least one value.' : `Not a measure of ${table}: ${badMet.join(', ')}.`,
      measures: Object.keys(METS) } };
  }
  const mets = [...new Set(askedMet)];

  // The months ARE the columns, so they must be named, and they must be YYYYMM.
  const months = [...new Set(String(req.query.monthIds || '').split(',')
    .map(s => parseInt(s, 10)).filter(n => n >= 190001 && n <= 299912 && n % 100 >= 1 && n % 100 <= 12))]
    .sort((a, b) => a - b);
  if (!months.length) return { error: { error: 'Pick at least one month.' } };
  if (months.length > PIVOT_MAX_MONTHS) {
    return { error: { error: `${months.length} months picked — pick ${PIVOT_MAX_MONTHS} or fewer.` } };
  }

  const q = { ...req.query, monthIds: months.join(',') };
  // sub-level tabs: the ?level= rows of MTF_*_PLAN_SUB (subLevelWhere / subSrc)
  const { where, binds } = sub ? subLevelWhere(q, { store }) : planWhere(q, { store });
  const T = sub ? subSrc(table, q, enrich) : planSrc(table, q, enrich);

  const keyCols = rowDims.filter(c => !DIMS[c].maxOnly);
  const groupBy = keyCols.length ? `GROUP BY ${keyCols.map(sf.q).join(', ')}` : '';
  const dimSel = rowDims.map(c => (DIMS[c].maxOnly ? `MAX(${sf.q(c)}) AS ${sf.q(c)}` : sf.q(c)));
  const cells = [
    ...months.flatMap(mid => mets.map(m => pivotCellSql(mid, m, METS[m]))),
    // TOTAL: the grouped view's own term, renamed into the pivot's key space.
    ...mets.map(m => measureSql(m, METS[m]).replace(/ AS .+$/, ` AS ${sf.q(`TOTAL__${m}`)}`)),
  ];
  const periods = [...months.map(mid => `M${mid}`), 'TOTAL'];
  const cellKeys = new Set(periods.flatMap(p => mets.map(m => `${p}__${m}`)));

  const sortAsked = String(req.query.sortBy || '');
  const dir = String(req.query.sortDir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const tie = keyCols.map(c => `${sf.q(c)} ASC`);
  const orderBy = (keyCols.includes(sortAsked) || cellKeys.has(sortAsked))
    ? [`${sf.q(sortAsked)} ${dir} NULLS LAST`, ...tie].join(', ')
    : (tie.length ? tie.join(', ') : '1');

  const body = `SELECT ${[...dimSel, ...cells].join(', ')}
      FROM ${T} ${where}
      ${groupBy}
      ORDER BY ${orderBy}`;
  return {
    rowDims, mets, months, periods, binds,
    labels: new Map([...months.map(mid => [`M${mid}`, pivotMonthLabel(mid)]), ['TOTAL', 'Total']]),
    forPage: (page, pageSize) => `${body.replace(/^SELECT /, 'SELECT COUNT(*) OVER () AS "_TOTAL_ROWS", ')}
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
    forExport: () => body,
    /* The Σ row under the headers: the same cells over EVERY row the filters
       keep (no GROUP BY), so it is the true total of the whole result — not of
       the page on screen — and each measure keeps its own roll-up (an average
       or a ratio is recomputed over all rows, never summed). */
    forTotals: () => `SELECT ${cells.join(', ')} FROM ${T} ${where}`,
  };
}

// Sub-level pivots add the level's own value (a size, a colour, a vendor …) as a row.
const pivotDims = opts => (opts.sub
  ? { SUB_VALUE: { label: 'SUB VALUE' }, ...GROUP_DIMS[opts.side] } : GROUP_DIMS[opts.side]);

function pivotReader(opts) {
  const DIMS = pivotDims(opts);
  const METS = GROUP_MEASURES[opts.side];
  return asyncHandler(async (req, res) => {
    const built = buildPivotSql(req, { ...opts, DIMS, METS });
    if (built.error) return res.status(400).json(built.error);
    const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(GROUP_PAGE_MAX, Math.max(1, parseInt(req.query.pageSize, 10) || 100));
    const [rows, tot] = await Promise.all([
      sf.query(built.forPage(page, pageSize), built.binds),
      sf.query(built.forTotals(), built.binds),
    ]);
    const total = rows.length ? Number(rows[0]._TOTAL_ROWS) : 0;
    const clean = ssnOutRows(rows.map(r => { const o = { ...r }; delete o._TOTAL_ROWS; return o; }));
    res.json({
      rows: clean, total, page, pageSize,
      totals: tot[0] || null,
      dims: built.rowDims, measures: built.mets,
      months: built.months.map(mid => ({ key: `M${mid}`, monthId: mid, label: pivotMonthLabel(mid) })),
      aggs: Object.fromEntries(built.mets.map(m => [m, METS[m].agg])),
    });
  });
}

function pivotExport(opts) {
  const DIMS = pivotDims(opts);
  const METS = GROUP_MEASURES[opts.side];
  const { streamPivotXlsx } = require('../../utils/streamPivotXlsx');
  return asyncHandler(async (req, res) => {
    const built = buildPivotSql(req, { ...opts, DIMS, METS });
    if (built.error) return res.status(400).json(built.error);
    const labelOf = k => DIMS[k]?.label || String(k).replace(/_/g, ' ');
    await streamPivotXlsx(res, {
      sql: built.forExport(), binds: built.binds,
      dimKeys: built.rowDims, metricKeys: built.mets, periods: built.periods,
      periodLabel: p => built.labels.get(p) || p, labelOf,
      sheetName: 'Pivot',
      filename: `${opts.table}${opts.sub ? `_${String(req.query.level || 'SEG').toUpperCase().replace(/[^A-Z0-9_]/g, '')}` : ''}`
        + `_PIVOT_${built.rowDims.join('-')}.xlsx`,
      // An average or a ratio has no meaningful sum down the rows: leave it blank.
      totalOf: (m, _i, sum) => (METS[m].agg === 'sum' ? sum : null),
    });
  });
}

/* GET or POST (20-Nov-2026). A pivot filtered on hundreds of categories put ~10 KB of
   colFilters in the URL; with the login token (~9 KB of permissions) the request line +
   headers passed Node's 16 KB limit, and Vite / the gateway / this service answered an
   empty HTTP 431 — "Pivot failed" with no reason. The page now POSTs the same params as
   a JSON body (no such limit); GET stays for anything that still calls it. The body is
   laid over req.query as strings, so every reader below sees exactly what a GET gave. */
const bodyAsQuery = (req, _res, next) => {
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    const q = { ...req.query };
    for (const [k, v] of Object.entries(req.body)) {
      if (v === undefined || v === null) continue;
      q[k] = typeof v === 'object' ? JSON.stringify(v) : String(v);
    }
    req.query = q;
  }
  next();
};
const getOrPost = (p, ...h) => { router.get(p, ...h); router.post(p, bodyAsQuery, ...h); };

getOrPost('/output-pivot', requirePermission(PERM_VIEW), pivotReader({
  table: 'MTF_IN_PLAN', side: 'trf', store: true, enrich: 'store' }));
getOrPost('/output-pivot-pp', requirePermission(PERM_PP), pivotReader({
  table: 'MTF_PP_PLAN', side: 'pp', store: false, enrich: 'cat' }));
getOrPost('/output-pivot-export', requirePermission(PERM_VIEW), pivotExport({
  table: 'MTF_IN_PLAN', side: 'trf', store: true, enrich: 'store' }));
getOrPost('/output-pivot-pp-export', requirePermission(PERM_PP), pivotExport({
  table: 'MTF_PP_PLAN', side: 'pp', store: false, enrich: 'cat' }));
// The same pivot on the sub-level tabs (Macro MVGR, Size, Segment, Vendor, Fabric
// MVGR, Fit, Colour) — ?level= picks the tab, SUB_VALUE is an extra row column.
getOrPost('/output-sublevel-pivot', requirePermission(PERM_VIEW), pivotReader({
  table: 'MTF_IN_PLAN_SUB', side: 'trf', store: true, enrich: 'store', sub: true }));
getOrPost('/output-sublevel-pivot-pp', requirePermission(PERM_PP), pivotReader({
  table: 'MTF_PP_PLAN_SUB', side: 'pp', store: false, enrich: 'cat', sub: true }));
getOrPost('/output-sublevel-pivot-export', requirePermission(PERM_VIEW), pivotExport({
  table: 'MTF_IN_PLAN_SUB', side: 'trf', store: true, enrich: 'store', sub: true }));
getOrPost('/output-sublevel-pivot-pp-export', requirePermission(PERM_PP), pivotExport({
  table: 'MTF_PP_PLAN_SUB', side: 'pp', store: false, enrich: 'cat', sub: true }));

/* ============================================================================
   BULK UPLOAD PIVOT — the same months-across-the-top pivot (and .xlsx) as the
   saved / live plan pages, over the uploaded long tables (Display Qty, Sale Qty)
   on Transfer In ▸ Monthly ▸ Bulk Upload (03-Nov-2026).

   Source = the long table + store master + product master, with MONTH_ID
   derived from MONTH_DATE so pivotCellSql / measureSql work unchanged. Display
   Qty also carries the same-month SALE_QTY and the stored REV_DISP_QTY, both
   pre-aggregated per (store, category, month) so a duplicate can never fan a
   display row out. SALE_NEXT_12 is NOT offered: it is a 12-month range join per
   row, fine for a 50-row page, not for a GROUP BY over 3.7M rows.
   ========================================================================== */
const LONG_PIVOT_DIMS = {
  ST_CD:   { label: 'STORE' },
  ST_NM:   { label: 'STORE NAME', maxOnly: true },
  RDC_CD:  { label: 'RDC' },
  RDC_NM:  { label: 'RDC NAME', maxOnly: true },
  STATE:   { label: 'STATE' },
  STATUS:  { label: 'STATUS' },
  SEG:     { label: 'SEG' },
  DIV:     { label: 'DIV' },
  SUB_DIV: { label: 'SUB DIV' },
  MAJ_CAT: { label: 'CATEGORY' },
  SSN:     { label: 'SSN' },
};
const LONG_PIVOT_SRC = {
  disp_qty: {
    measures: { DISP_QTY: { agg: 'sum', label: 'DISPLAY QTY' },
                SALE_QTY: { agg: 'sum', label: 'SALE QTY' },
                REV_DISP_QTY: { agg: 'sum', label: 'REVISED DISP QTY' } },
    src: () => `(
      SELECT d.ST_CD, d.MAJ_CAT, TO_NUMBER(TO_CHAR(d.MONTH_DATE, 'YYYYMM')) AS MONTH_ID,
             sm.ST_NM, sm.RDC_CD, sm.RDC_NM, sm.STATE, sm.STATUS,
             pm.SEG, pm.DIV, pm.SUB_DIV, NULLIF(pm.SSN, '${SSN_BLANK}') AS SSN,
             d.DISP_QTY, sq.SALE_QTY, r.REV_DISP_QTY
        FROM ${SLV}.SLV_MTF_DISP_QTY d
        LEFT JOIN ${SLV}.SLV_TRF_STORE_MASTER sm ON sm.ST_CD = d.ST_CD
        LEFT JOIN ${SLV}.SLV_DIM_PRODUCT pm      ON pm.MAJ_CAT = d.MAJ_CAT
        LEFT JOIN (SELECT ST_CD, MAJ_CAT, MONTH_YEAR, SUM(SALE_QTY) AS SALE_QTY
                     FROM ${SLV}.SLV_MTF_SALE_QTY_LONG GROUP BY 1, 2, 3) sq
          ON sq.ST_CD = d.ST_CD AND sq.MAJ_CAT = d.MAJ_CAT AND sq.MONTH_YEAR = d.MONTH_YEAR
        LEFT JOIN (SELECT ST_CD, MAJ_CAT, MONTH_YEAR, SUM(REV_DISP_QTY) AS REV_DISP_QTY
                     FROM ${SLV}.SLV_MTF_REVISED_DISP_QTY GROUP BY 1, 2, 3) r
          ON r.ST_CD = d.ST_CD AND r.MAJ_CAT = d.MAJ_CAT AND r.MONTH_YEAR = d.MONTH_YEAR
    )`,
  },
  sale_qty: {
    measures: { SALE_QTY: { agg: 'sum', label: 'SALE QTY' } },
    src: () => `(
      SELECT s.ST_CD, s.MAJ_CAT, TO_NUMBER(TO_CHAR(s.MONTH_DATE, 'YYYYMM')) AS MONTH_ID,
             sm.ST_NM, sm.RDC_CD, sm.RDC_NM, sm.STATE, sm.STATUS,
             pm.SEG, pm.DIV, pm.SUB_DIV, NULLIF(s.SSN, '${SSN_BLANK}') AS SSN,
             s.SALE_QTY
        FROM ${SLV}.SLV_MTF_SALE_QTY_LONG s
        LEFT JOIN ${SLV}.SLV_TRF_STORE_MASTER sm ON sm.ST_CD = s.ST_CD
        LEFT JOIN ${SLV}.SLV_DIM_PRODUCT pm      ON pm.MAJ_CAT = s.MAJ_CAT
    )`,
  },
};

function buildLongPivotSql(req) {
  const P = LONG_PIVOT_SRC[req.params.table];
  if (!P) return { error: { error: `No pivot for table: ${req.params.table}` } };
  const DIMS = LONG_PIVOT_DIMS, METS = P.measures;
  const asked = String(req.query.groupCols || '').split(',').map(s => s.trim()).filter(Boolean);
  const rowDims = [...new Set(asked)];
  const bad = rowDims.filter(c => !Object.prototype.hasOwnProperty.call(DIMS, c));
  if (!rowDims.length || bad.length) {
    return { error: { error: !rowDims.length ? 'Pick at least one row column.' : `Not groupable: ${bad.join(', ')}.` } };
  }
  const mets = [...new Set(String(req.query.measures || '').split(',').map(s => s.trim()).filter(Boolean))];
  const badMet = mets.filter(c => !Object.prototype.hasOwnProperty.call(METS, c));
  if (!mets.length || badMet.length) {
    return { error: { error: !mets.length ? 'Pick at least one value.' : `Not a measure: ${badMet.join(', ')}.` } };
  }
  const months = [...new Set(String(req.query.monthIds || '').split(',')
    .map(s => parseInt(s, 10)).filter(n => n >= 190001 && n <= 299912 && n % 100 >= 1 && n % 100 <= 12))]
    .sort((a, b) => a - b);
  if (!months.length) return { error: { error: 'Pick at least one month.' } };
  if (months.length > PIVOT_MAX_MONTHS) {
    return { error: { error: `${months.length} months picked — pick ${PIVOT_MAX_MONTHS} or fewer.` } };
  }

  const binds = {};
  const wheres = [`"MONTH_ID" IN (${months.join(', ')})`];
  colFilterClauses(req.query.colFilters, binds).forEach(x => wheres.push(x));
  const where = `WHERE ${wheres.join(' AND ')}`;
  const T = P.src();

  const keyCols = rowDims.filter(c => !DIMS[c].maxOnly);
  const groupBy = keyCols.length ? `GROUP BY ${keyCols.map(sf.q).join(', ')}` : '';
  const dimSel = rowDims.map(c => (DIMS[c].maxOnly ? `MAX(${sf.q(c)}) AS ${sf.q(c)}` : sf.q(c)));
  const cells = [
    ...months.flatMap(mid => mets.map(m => pivotCellSql(mid, m, METS[m]))),
    ...mets.map(m => measureSql(m, METS[m]).replace(/ AS .+$/, ` AS ${sf.q(`TOTAL__${m}`)}`)),
  ];
  const periods = [...months.map(mid => `M${mid}`), 'TOTAL'];
  const cellKeys = new Set(periods.flatMap(p => mets.map(m => `${p}__${m}`)));
  const sortAsked = String(req.query.sortBy || '');
  const dir = String(req.query.sortDir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const tie = keyCols.map(c => `${sf.q(c)} ASC`);
  const orderBy = (keyCols.includes(sortAsked) || cellKeys.has(sortAsked))
    ? [`${sf.q(sortAsked)} ${dir} NULLS LAST`, ...tie].join(', ')
    : (tie.length ? tie.join(', ') : '1');
  const body = `SELECT ${[...dimSel, ...cells].join(', ')} FROM ${T} ${where} ${groupBy} ORDER BY ${orderBy}`;
  return {
    rowDims, mets, months, periods, binds, METS,
    labels: new Map([...months.map(mid => [`M${mid}`, pivotMonthLabel(mid)]), ['TOTAL', 'Total']]),
    forPage: (page, pageSize) => `${body.replace(/^SELECT /, 'SELECT COUNT(*) OVER () AS "_TOTAL_ROWS", ')}
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
    forExport: () => body,
    forTotals: () => `SELECT ${cells.join(', ')} FROM ${T} ${where}`,
  };
}

// What the page needs to build the setup dialog: row columns, values, months loaded.
router.get('/long/:table/pivot-meta', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const P = LONG_PIVOT_SRC[req.params.table];
  if (!P) return res.status(400).json({ error: `No pivot for table: ${req.params.table}` });
  const lc = cfg(req.params.table).long;
  const rows = await sf.query(
    `SELECT DISTINCT TO_NUMBER(TO_CHAR(MONTH_DATE, 'YYYYMM')) AS MID
       FROM ${SLV}.${lc.baseTable} WHERE MONTH_DATE IS NOT NULL ORDER BY MID`);
  res.json({
    dims: Object.entries(LONG_PIVOT_DIMS).map(([key, d]) => ({ key, label: d.label })),
    measures: Object.entries(P.measures).map(([key, m]) => ({ key, label: m.label })),
    months: rows.map(r => Number(r.MID)).map(mid => ({ monthId: mid, label: pivotMonthLabel(mid) })),
  });
}));

router.get('/long/:table/pivot', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const built = buildLongPivotSql(req);
  if (built.error) return res.status(400).json(built.error);
  const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(GROUP_PAGE_MAX, Math.max(1, parseInt(req.query.pageSize, 10) || 100));
  const [rows, tot] = await Promise.all([
    sf.query(built.forPage(page, pageSize), built.binds),
    sf.query(built.forTotals(), built.binds),
  ]);
  const total = rows.length ? Number(rows[0]._TOTAL_ROWS) : 0;
  res.json({
    rows: rows.map(r => { const o = { ...r }; delete o._TOTAL_ROWS; return o; }),
    total, page, pageSize, totals: tot[0] || null,
    dims: built.rowDims, measures: built.mets,
    months: built.months.map(mid => ({ key: `M${mid}`, monthId: mid, label: pivotMonthLabel(mid) })),
  });
}));

router.get('/long/:table/pivot-export', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const built = buildLongPivotSql(req);
  if (built.error) return res.status(400).json(built.error);
  const { streamPivotXlsx } = require('../../utils/streamPivotXlsx');
  await streamPivotXlsx(res, {
    sql: built.forExport(), binds: built.binds,
    dimKeys: built.rowDims, metricKeys: built.mets, periods: built.periods,
    periodLabel: p => built.labels.get(p) || p,
    labelOf: k => LONG_PIVOT_DIMS[k]?.label || built.METS[k]?.label || String(k).replace(/_/g, ' '),
    sheetName: 'Pivot',
    filename: `MTF_${req.params.table.toUpperCase()}_PIVOT_${built.rowDims.join('-')}.xlsx`,
  });
}));

// A pivot header's filter list: distinct values of one row column, under the other filters.
router.get('/long/:table/pivot-distinct', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const P = LONG_PIVOT_SRC[req.params.table];
  if (!P) return res.status(400).json({ error: `No pivot for table: ${req.params.table}` });
  const col = String(req.query.col || '');
  if (!Object.prototype.hasOwnProperty.call(LONG_PIVOT_DIMS, col)) {
    return res.status(400).json({ error: `Bad column: ${col}` });
  }
  const binds = {};
  const wheres = [`${sf.q(col)} IS NOT NULL`];
  colFilterClauses(req.query.colFilters, binds).forEach(x => wheres.push(x));
  const rows = await sf.query(
    `SELECT DISTINCT ${sf.q(col)}::VARCHAR AS V FROM ${P.src()} WHERE ${wheres.join(' AND ')}
     ORDER BY V LIMIT ${DISTINCT_CAP}`, binds);
  res.json(rows.map(r => r.V));
}));

/* ============================================================================
   REVISED DISPLAY QUANTITY
   ----------------------------------------------------------------------------
   Per display month M:
     SSN IN (capped seasons) -> MAX( MIN(DISP_M, sum of sale over M+1..M+6), 0 )
     (window = REV_CAP_MONTHS; was M+1..M+12 until 12-Nov-2026)
     else                    -> MAX( DISP_M, 0 )

   The capped seasons are chosen by the user in the Display Qty tab's
   "Revised Disp Q" dialog (POST /revised-disp-qty/generate). Nothing runs it
   automatically: uploads and fetches leave the revised table untouched.
   SLV_SEASON_GROUP.IS_DISP_CAPPED (db-scripts/503) is only the fallback for the legacy /save route.

   "next 6 months" is a rolling DATE window on the long sale table, so it spans
   fiscal-year boundaries once multi-year sale is loaded. @fy restricts the
   DISPLAY months to one fiscal year and defaults to the latest loaded month.

   T-SQL -> Snowflake, three things that are not cosmetic:
     * DATEFROMPARTS -> DATE_FROM_PARTS, IIF -> IFF, ISNULL -> IFNULL.
     * Snowflake has no DECLARE, so @fy is resolved in a separate SELECT and
       bound. That is a round trip, not a behaviour change.
     * A CTE cannot precede MERGE in Snowflake, so the CTE chain becomes a
       nested subquery inside USING.
   ========================================================================== */
// The default capped seasons are AKS_SILVER.SLV_SEASON_GROUP.IS_DISP_CAPPED (db-scripts/503).
async function recomputeRevised(fyYear, monthYears, cappedSeasons) {
  if (cappedSeasons === undefined) cappedSeasons = (await getSeasonGroups()).dispCapped;
  const fyParsed = parseInt(fyYear, 10);
  const fy = (!isNaN(fyParsed) && fyParsed > 2000) ? fyParsed : null;

  /* WHICH DISPLAY MONTHS GET REVISED — three scopes, in priority order.

     The FY window used to be applied on TOP of the month list, and that is what
     left the tail of a file unrevised: a Display file uploaded for FY2026 may
     carry JUN-2027 … AUG-2027 (db-scripts/354 stores every month under the year
     it names), the month list asked for all twelve, and then
     `MONTH_DATE <= MAY-2027` silently dropped three of them — so the grid showed
     a Display Qty with an empty Revised Disp Qty beside it, with nothing logged.
     A month list is already an exact scope; ANDing a window onto it can only
     subtract, never correct. So the two are alternatives now, not a pair.

       monthYears given  the months named, whatever fiscal year they fall in
       fy given          that fiscal year's JUN(fy) … MAY(fy+1) window
       neither           EVERY display month loaded — the honest default for
                         "the cap moved, revise what is stale", and the reason
                         the Sale path and the fetches pass nothing */
  const binds = {};
  // The capped seasons as binds. An empty list caps nothing: every row's
  // revised qty is its display qty. IN () is not valid SQL, hence the FALSE.
  const ssnNames = (cappedSeasons || []).map((v, i) => { binds[`ssn${i}`] = v; return `@ssn${i}`; });
  const ssnCapped = ssnNames.length ? `ph.SSN IN (${ssnNames.join(', ')})` : 'FALSE';
  let monthFilter = '';
  if (monthYears && monthYears.length) {
    const names = monthYears.map((m, i) => { binds[`my${i}`] = m; return `@my${i}`; });
    monthFilter = `AND dq.MONTH_YEAR IN (${names.join(', ')})`;
  } else if (fy != null) {
    binds.fy = fy;
    monthFilter = `AND dq.MONTH_DATE >= DATE_FROM_PARTS(@fy, 6, 1)
                   AND dq.MONTH_DATE <= DATE_FROM_PARTS(@fy + 1, 5, 1)`;
  }

  const res = await sf.query(`
    MERGE INTO ${SLV}.SLV_MTF_REVISED_DISP_QTY t
    USING (
      SELECT a.ST_CD, a.MAJ_CAT, ph.SSN AS SSN, a.MONTH_YEAR, a.MONTH_DATE,
             CASE WHEN ${ssnCapped}
               THEN IFF(a.DISP_QTY > 0 AND a.SALE_NEXT_12 > 0,
                        IFF(a.DISP_QTY < a.SALE_NEXT_12, a.DISP_QTY, a.SALE_NEXT_12), 0)
               ELSE IFF(a.DISP_QTY > 0, a.DISP_QTY, 0)
             END AS REV
      FROM (
        SELECT d.ST_CD, d.MAJ_CAT, d.MONTH_YEAR, d.MONTH_DATE, d.DISP_QTY,
               SUM(IFNULL(s.SALE_QTY, 0)) AS SALE_NEXT_12
        FROM (
          SELECT dq.ST_CD, dq.MAJ_CAT, dq.MONTH_YEAR, dq.MONTH_DATE, dq.DISP_QTY
          FROM ${SLV}.SLV_MTF_DISP_QTY dq
          WHERE dq.MONTH_DATE IS NOT NULL
            ${monthFilter}
        ) d
        LEFT JOIN ${SLV}.SLV_MTF_SALE_QTY_LONG s
          ON  s.ST_CD = d.ST_CD AND s.MAJ_CAT = d.MAJ_CAT
          AND s.MONTH_DATE >  d.MONTH_DATE
          AND s.MONTH_DATE <= DATEADD(MONTH, ${REV_CAP_MONTHS}, d.MONTH_DATE)
        GROUP BY d.ST_CD, d.MAJ_CAT, d.MONTH_YEAR, d.MONTH_DATE, d.DISP_QTY
      ) a
      -- Season from the PRODUCT MASTER (one row per MAJ_CAT), the same list the
      -- Revised Disp Q dialog offers. Was SLV_TRF_PRODUCT_HIERARCHY until 2026-10-06.
      LEFT JOIN ${SLV}.SLV_DIM_PRODUCT ph ON ph.MAJ_CAT = a.MAJ_CAT
    ) s
      ON t.ST_CD = s.ST_CD AND t.MAJ_CAT = s.MAJ_CAT AND t.MONTH_YEAR = s.MONTH_YEAR
    WHEN MATCHED THEN UPDATE SET
      t.REV_DISP_QTY = s.REV, t.SSN = s.SSN, t.MONTH_DATE = s.MONTH_DATE,
      t.UPDATED_AT = CURRENT_TIMESTAMP()
    WHEN NOT MATCHED THEN
      INSERT (ST_CD, MAJ_CAT, SSN, MONTH_YEAR, MONTH_DATE, REV_DISP_QTY, CREATED_AT, UPDATED_AT)
      VALUES (s.ST_CD, s.MAJ_CAT, s.SSN, s.MONTH_YEAR, s.MONTH_DATE, s.REV,
              CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP())`,
    binds, { warehouse: LOAD_WH });

  const r = res && res[0] ? res[0] : {};
  return Number(r['number of rows inserted'] ?? 0) + Number(r['number of rows updated'] ?? 0);
}

const REV_WIDE_COLS = ['ST_CD', 'ST_NM', 'MAJ_CAT', 'SSN', ...CM_COLS];

function revisedReader({ checkExists }) {
  return asyncHandler(async (req, res) => {
    const exportAll = req.query.all === 'true' || req.query.all === '1';
    const pg   = exportAll ? 1 : Math.max(1, parseInt(req.query.page, 10) || 1);
    const pgsz = exportAll ? 999999 : Math.min(500, Math.max(1, parseInt(req.query.pageSize, 10) || 100));

    if (checkExists) {
      const ok = Number(await sf.scalar(`
        SELECT COUNT(*) FROM ${sf.CFG.database}.INFORMATION_SCHEMA.TABLES
        WHERE TABLE_SCHEMA = 'AKS_SILVER' AND TABLE_NAME = 'SLV_MTF_REVISED_DISP_QTY_WIDE'`));
      if (!ok) return res.json({ rows: [], total: 0 });
    }

    const binds = {};
    const wheres = [];
    if (req.query.st_cd)   { wheres.push('ST_CD = @st');   binds.st = String(req.query.st_cd); }
    if (req.query.maj_cat) { wheres.push('MAJ_CAT = @mc'); binds.mc = String(req.query.maj_cat); }
    // An empty SSN filter means the sentinel row, so it is translated on the way in.
    if (req.query.ssn !== undefined && req.query.ssn !== null && req.query.ssn !== '') {
      wheres.push('SSN = @ssn'); binds.ssn = ssnIn(req.query.ssn);
    }
    const where = wheres.length ? 'WHERE ' + wheres.join(' AND ') : '';
    const T = `${SLV}.SLV_MTF_REVISED_DISP_QTY_WIDE`;
    const rows = await sf.query(
      `SELECT ${REV_WIDE_COLS.map(sf.q).join(', ')} FROM ${T} ${where}
       ORDER BY ST_CD, MAJ_CAT LIMIT ${pgsz} OFFSET ${(pg - 1) * pgsz}`, binds);
    const total = Number(await sf.scalar(`SELECT COUNT(*) FROM ${T} ${where}`, binds));
    res.json({ rows: ssnOutRows(rows), total });
  });
}
// /saved was an alias in the original and stays one; only its
// "table might not exist yet" guard differs.
router.get('/revised-disp-qty/saved', requirePermission(PERM_VIEW), revisedReader({ checkExists: true }));
router.get('/revised-disp-qty',       requirePermission(PERM_VIEW), revisedReader({ checkExists: false }));

router.post('/revised-disp-qty/save', requirePermission(PERM_UPLOAD), asyncHandler(async (req, res) => {
  const saved = await recomputeRevised(req.query.fy_year, null);
  res.json({ ok: true, saved, table: 'SLV_MTF_REVISED_DISP_QTY' });
}));

// GET /revised-disp-qty/seasons — the seasons the dialog offers, from the
// product master, with how many categories carry each and which ones the
// legacy rule capped (pre-ticked in the dialog).
router.get('/revised-disp-qty/seasons', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const rows = await sf.query(`
    SELECT SSN, COUNT(DISTINCT MAJ_CAT) AS CATS
      FROM ${SLV}.SLV_DIM_PRODUCT
     WHERE SSN IS NOT NULL AND TRIM(SSN) <> ''
     GROUP BY SSN
     ORDER BY SSN`);
  res.json({
    seasons: rows.map(r => ({ ssn: r.SSN, cats: Number(r.CATS) || 0 })),
    defaultCapped: (await getSeasonGroups()).dispCapped,
  });
}));

// POST /revised-disp-qty/generate { seasons: ['OC','PW',…] } — rebuild the
// revised display for EVERY loaded display month, capping only the chosen
// seasons at the next-6-month sale. An empty list is allowed and means
// "cap nothing" (revised = display everywhere).
router.post('/revised-disp-qty/generate', requirePermission(PERM_UPLOAD), asyncHandler(async (req, res) => {
  const raw = Array.isArray(req.body?.seasons) ? req.body.seasons : null;
  if (!raw) return res.status(400).json({ error: 'seasons must be an array' });
  const seasons = [...new Set(raw.map(v => String(v ?? '').trim().toUpperCase()).filter(Boolean))];
  if (seasons.some(v => !/^[A-Z0-9_]{1,20}$/.test(v))) return res.status(400).json({ error: 'invalid season code' });
  const started = Date.now();
  const saved = await recomputeRevised(null, null, seasons);
  res.json({ ok: true, saved, seasons, ms: Date.now() - started, table: 'SLV_MTF_REVISED_DISP_QTY' });
}));

/* ============================================================================
   GENERATE — break store Sale/Display down to the sub-level by CONT_PCT
   ----------------------------------------------------------------------------
   Four set-based statements, as in the original's wide rewrite:
     1. stage    materialise the contribution VIEW once (it is a FLATTEN unpivot
                 and is re-evaluated per join otherwise)
     2. sale     ONE pivot INSERT — conditional aggregation buckets each month
                 into its slot
     3. disp     the same, for display
     4. revise   ONE statement — the seasonal cap's "sum of sale over the next 6
                 months" is a suffix sum across slots on the SAME row, so the old
                 range self-join disappears entirely

   T-SQL -> Snowflake:
     * SELECT ... INTO dbo.X          -> CREATE OR REPLACE TABLE X AS SELECT ...
     * CREATE CLUSTERED INDEX          -> dropped (no secondary indexes)
     * UPDATE d SET ... FROM d LEFT JOIN s
                                       -> MERGE, because Snowflake's UPDATE FROM
                                          cannot express an OUTER join and the
                                          suffix sum must be 0 (not NULL) for a
                                          display row with no sale row.
   ========================================================================== */
const mtfSegGenProgress = new Map();

const GEN_STEPS = [
  { key: 'staging',  weight: 15, label: 'Preparing contribution data' },
  { key: 'sale',     weight: 35, label: 'Building sale quantities' },
  { key: 'disp',     weight: 35, label: 'Building display quantities' },
  { key: 'revising', weight: 15, label: 'Applying seasonal cap' },
];
const GEN_TOTAL_WEIGHT = GEN_STEPS.reduce((a, s) => a + s.weight, 0);
function weightBefore(stepKey) {
  let w = 0;
  for (const s of GEN_STEPS) { if (s.key === stepKey) break; w += s.weight; }
  return w;
}
function startStep(job, stepKey) { job.stage = stepKey; job.stepStartedAt = Date.now(); }

/* Progress is DERIVED on every poll, not stored: the four steps have very
   different costs, so a trailing mean over completed steps would be useless.
   Each step creeps across its own weight on a saturating curve, so the bar can
   neither stall at a boundary nor overshoot into the next step. */
function segGenProgressView(job) {
  const elapsedMs = (job.finishedAt || Date.now()) - job.startedAt;
  const done = weightBefore(job.stage);
  const step = GEN_STEPS.find(s => s.key === job.stage);
  let frac = 0;
  if (step && job.status === 'running' && done > 0) {
    const msPerWeight = elapsedMs / Math.max(done, 1);
    const expectedMs = msPerWeight * step.weight;
    const runningMs = Date.now() - job.stepStartedAt;
    frac = expectedMs > 0 ? Math.min(0.95, runningMs / expectedMs) : 0;
  }
  const weightDone = job.status === 'completed' ? GEN_TOTAL_WEIGHT
                   : done + (step ? step.weight * frac : 0);
  let etaMs = null;
  if (job.status === 'completed') etaMs = 0;
  else if (job.status === 'running' && weightDone > 0) {
    etaMs = Math.max(0, Math.round(elapsedMs / weightDone * (GEN_TOTAL_WEIGHT - weightDone)));
  }
  return {
    ...job, elapsedMs, etaMs,
    stepLabel: step ? step.label : 'Finishing up',
    pct: job.status === 'completed' ? 100 : Math.min(99, Math.round((weightDone / GEN_TOTAL_WEIGHT) * 100)),
  };
}

/* One pivot INSERT for the whole 12-month window. Slot index is
   DATEDIFF('month', @fmd, MONTH_DATE), so each source month lands in its own
   column via conditional aggregation and the per-month loop disappears.

   SSN is part of the target key but is DERIVED, so it cannot sit in GROUP BY
   without changing the grain — it is functionally determined by MAJ_CAT, so
   MAX() over the group is exact. IFNULL(..., SSN_BLANK) keeps the key non-NULL.

   `contMode` = 'co' drops ST_CD from the contribution join — see CO_CODE below. */
function segPivotInsertSql(targetWide, srcTable, srcQtyCol, contTable, contKey, contMode = 'store') {
  const slot = `DATEDIFF('month', @fmd, q.MONTH_DATE)`;
  const mSel = SLOTS.map(i => `SUM(CASE WHEN ${slot} = ${i} THEN q.${srcQtyCol} * c.CONT_PCT END)`).join(',\n           ');
  const cSel = SLOTS.map(i => `MAX(CASE WHEN ${slot} = ${i} THEN c.CONT_PCT END)`).join(',\n           ');
  const byStore = contKey === 'ST_CD';
  const ssnExpr = byStore
    ? `IFNULL(MAX(ph.SSN), '${SSN_BLANK}')`
    : `IFNULL(MAX(c.SSN), '${SSN_BLANK}')`;
  const contOn = contMode === 'co'
    ? `c.ST_CD = '${CO_CODE}' AND c.MAJ_CAT = q.MAJ_CAT AND c.MONTH_YEAR = q.MONTH_YEAR`
    : `c.ST_CD = q.ST_CD AND c.MAJ_CAT = q.MAJ_CAT AND c.MONTH_YEAR = q.MONTH_YEAR`;
  const joins = byStore
    ? `JOIN ${SLV}.${contTable} c
         ON ${contOn}
       LEFT JOIN ${SLV}.SLV_TRF_STORE_MASTER sm ON sm.ST_CD = q.ST_CD
       LEFT JOIN ${SLV}.SLV_DIM_PRODUCT ph ON ph.MAJ_CAT = q.MAJ_CAT`   /* product master SSN (was SLV_TRF_PRODUCT_HIERARCHY until 2026-10-06) */
    : `JOIN ${SLV}.SLV_TRF_STORE_MASTER sm ON sm.ST_CD = q.ST_CD
       JOIN ${SLV}.${contTable} c
         ON c.RDC_CD = sm.RDC_CD AND c.MAJ_CAT = q.MAJ_CAT AND c.MONTH_YEAR = q.MONTH_YEAR`;
  const mNames = SLOTS.map(i => `M${i}`).join(', ');
  const cNames = SLOTS.map(i => `C${i}`).join(', ');
  return `
    INSERT INTO ${SLV}.${targetWide}
      (ST_CD, MAJ_CAT, SUB_VALUE, SSN, RDC_CD, FIRST_MONTH_DATE, ${mNames}, ${cNames}, UPDATED_AT)
    SELECT q.ST_CD, q.MAJ_CAT, c.SUB_VALUE, ${ssnExpr}, MAX(sm.RDC_CD), @fmd,
           ${mSel},
           ${cSel},
           CURRENT_TIMESTAMP()
    FROM ${SLV}.${srcTable} q
    ${joins}
    WHERE DATEDIFF('month', @fmd, q.MONTH_DATE) BETWEEN 0 AND 11
    GROUP BY q.ST_CD, q.MAJ_CAT, c.SUB_VALUE`;
}

/* Seasonal cap, all 12 slots in ONE statement. The source window is exactly 12
   months, so "next 6 months from slot i" is slots i+1..i+6 (clipped at 11) of the SAME row — a
   suffix sum. Slot 11 has no following month so its suffix sum is 0, matching
   the pre-wide range join, which found no later rows.
   SALE SIDE = the store x MAJ_CAT sale (SLV_MTF_SALE_QTY_LONG), NOT the level's
   contribution-split sale (user, 11-Nov-2026): every sub-value of a category is
   capped by the whole category's next-6-month sale, at every level (SEG, the
   other DIMs, GAC). It is pivoted into the same slots as the display row
   (DATEDIFF from the row's FIRST_MONTH_DATE). The level Sale Qty table itself is
   still the split sale - only the cap reads the category sale. */
function segRevDispWideSql(dispWide, cappedSeasons) {
  // Validated codes (A-Z / 0-9 / _) inlined as literals; an empty list caps nothing.
  const codes = (cappedSeasons || []).map(v => `'${v}'`);
  const capped = codes.length ? `d.SSN IN (${codes.join(', ')})` : 'FALSE';
  // The suffix sum reads the SALE slots, which arrive from the subquery aliased
  // SM0..SM11 so they cannot be confused with the display row's own M slots.
  // Next REV_CAP_MONTHS slots only (i+1 … i+6), clipped at slot 11.
  const suffix = i => (i >= 11 ? '0'
    : SLOTS.slice(i + 1, i + 1 + REV_CAP_MONTHS).map(j => `IFNULL(s.SM${j}, 0)`).join(' + '));
  const sets = SLOTS.map(i => {
    const nxt = suffix(i);
    return `      R${i} = CASE WHEN ${capped}
        THEN CASE WHEN IFNULL(d.M${i}, 0) > 0 AND (${nxt}) > 0
                  THEN CASE WHEN IFNULL(d.M${i}, 0) < (${nxt}) THEN d.M${i} ELSE (${nxt}) END
                  ELSE 0 END
        ELSE CASE WHEN IFNULL(d.M${i}, 0) > 0 THEN d.M${i} ELSE 0 END END`;
  }).join(',\n');
  // MERGE rather than UPDATE ... FROM: the sale side is an OUTER join (a display
  // row may have no sale row at all) and Snowflake's UPDATE FROM is an inner
  // join only, which would leave those rows' R slots NULL instead of 0.
  return `
    MERGE INTO ${SLV}.${dispWide} d
    USING (
      SELECT dd.ST_CD, dd.MAJ_CAT, dd.SUB_VALUE, dd.SSN, dd.FIRST_MONTH_DATE,
             ${SLOTS.map(i => `ss.M${i} AS SM${i}`).join(', ')}
      FROM ${SLV}.${dispWide} dd
      LEFT JOIN (
        /* store x MAJ_CAT sale, one row per window start, in the display row's slots */
        SELECT q.ST_CD, q.MAJ_CAT, w.FMD,
               ${SLOTS.map(i => `SUM(CASE WHEN DATEDIFF('month', w.FMD, q.MONTH_DATE) = ${i} THEN q.SALE_QTY END) AS M${i}`).join(',\n               ')}
        FROM ${SLV}.SLV_MTF_SALE_QTY_LONG q
        JOIN (SELECT DISTINCT FIRST_MONTH_DATE AS FMD FROM ${SLV}.${dispWide}) w
          ON DATEDIFF('month', w.FMD, q.MONTH_DATE) BETWEEN 0 AND 11
        GROUP BY q.ST_CD, q.MAJ_CAT, w.FMD
      ) ss
        ON  ss.ST_CD = dd.ST_CD AND ss.MAJ_CAT = dd.MAJ_CAT
        AND ss.FMD = dd.FIRST_MONTH_DATE
    ) s
      ON  d.ST_CD = s.ST_CD AND d.MAJ_CAT = s.MAJ_CAT
      AND d.SUB_VALUE = s.SUB_VALUE AND d.SSN = s.SSN
      AND d.FIRST_MONTH_DATE = s.FIRST_MONTH_DATE
    WHEN MATCHED THEN UPDATE SET
${sets},
      UPDATED_AT = CURRENT_TIMESTAMP()`;
}

/* ── Company-level contribution ────────────────────────────────────────────────
   The CONT extracts carry a block keyed ST_CD='CO' — a company-wide mix for
   categories a store has no history of — and the COLOUR file carries NOTHING
   ELSE: all 5,164 of its rows are 'CO' (measured; 1 distinct ST_CD, versus 666
   in every other file). 'CO' is not a store code, so a per-store join against
   such a table matches zero rows and Generate would report a clean success that
   wrote nothing.

   So the mode is DETECTED per contribution table rather than hard-coded per
   level: if the table holds any real store row it is joined per store as before,
   and only a table that is company-level ONLY falls back to joining on MAJ_CAT
   alone, applying the national mix to every store. That is exactly what the
   D-Weekly / D-Monthly sub-level plans already do with these same files
   (sf_sublevel._cont_mode), so the two agree.

   Note this is per TABLE, not per level: load a per-store colour file later and
   the same code silently starts joining per store. */
const CO_CODE = 'CO';

async function contJoinMode(contTable, contKey) {
  if (contKey !== 'ST_CD') return 'store';
  try {
    const r = await sf.queryOne(
      `SELECT COUNT(*) AS N FROM (SELECT 1 FROM ${SLV}.${contTable}
        WHERE TRIM(ST_CD) <> '${CO_CODE}' LIMIT 1)`, {}, { warehouse: LOAD_WH });
    if (Number((r && r.N) || 0) > 0) return 'store';
    const co = await sf.queryOne(
      `SELECT COUNT(*) AS N FROM (SELECT 1 FROM ${SLV}.${contTable}
        WHERE TRIM(ST_CD) = '${CO_CODE}' LIMIT 1)`, {}, { warehouse: LOAD_WH });
    // An EMPTY table has nothing to fall back to; keep the per-store join so the
    // "no data" message the caller already produces stays the one that fires.
    return Number((co && co.N) || 0) > 0 ? 'co' : 'store';
  } catch (e) {
    console.warn('[aks-mtf-sublevel] contribution mode probe failed, assuming per-store:', e.message);
    return 'store';
  }
}

// All levels break down by the STORE-level contribution (per-store precision),
// joined directly on ST_CD; SSN comes from the product master and RDC_CD from
// the store master as a label only. The RDC-level tables no longer feed Generate.
const GEN_LEVEL_TABLES = {};
for (const d of DIMS) {
  GEN_LEVEL_TABLES[d] = {
    cont: `SLV_MTF_ST_CONT_${d}`,
    sale: `SLV_MTF_REV_SALE_QTY_${d}`,
    disp: `SLV_MTF_REV_DISP_QTY_${d}`,
    contKey: 'ST_CD',
  };
}
/* GAC (Gen-Art x Colour): the same three tables, and ONE extra step — see gacStageSql */
GEN_LEVEL_TABLES[GAC] = { cont: `SLV_MTF_ST_CONT_${GAC}`, sale: `SLV_MTF_REV_SALE_QTY_${GAC}`, disp: `SLV_MTF_REV_DISP_QTY_${GAC}`, contKey: 'ST_CD' };

/* ── GAC: the store's own gen-art x colours (user, 04-Nov-2026) ──────────────────
   Colour's CO file is spread to EVERY store (contMode 'co'). At gen-art x colour that is
   ~150 M rows (237 K active CO rows x every store), so each store keeps only the gen-art x
   colours it HOLDS — 0001 stock on the newest stock day, or a sale in the last 90 days
   (BRONZE.DAY_WISE_ST_VAR_STOCK / _SALE, article -> the shared GAC key) — and the uploaded %
   of those is rescaled to 100 % per store x MAJ_CAT x month, so the category's sale and
   display are still fully distributed. A store x category holding none of the uploaded
   values gets no GAC rows (its category quantity has nowhere to go). The staged table is
   PER STORE, so the pivot then joins it in 'store' mode. A per-store file is honoured the
   same way (its own rows, restricted and rescaled). */
function gacStageSql(stage, contTable, contMode) {
  return `CREATE OR REPLACE TRANSIENT TABLE ${SLV}.${stage} AS
WITH PV AS (
  SELECT LTRIM(ARTICLE_NUMBER, '0') AS MK, ${gacSql()} AS GV FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER
  QUALIFY ROW_NUMBER() OVER (PARTITION BY LTRIM(ARTICLE_NUMBER, '0') ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1
), ART AS (
  SELECT ST_CD, ARTICLE_NUMBER FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE
   WHERE DT >= DATEADD(DAY, -90, CURRENT_DATE()) AND SALE_Q > 0
  UNION
  SELECT ST_CD, ARTICLE_NUMBER FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK
   WHERE KPI = '0001' AND STOCK_Q > 0
     AND DT = (SELECT MAX(DT) FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK WHERE KPI = '0001' AND DT >= DATEADD(DAY, -15, CURRENT_DATE()))
), HELD AS (
  SELECT DISTINCT UPPER(TRIM(a.ST_CD)) AS ST_CD, UPPER(TRIM(m.MAJ_CAT)) AS MAJ_CAT, pv.GV
  FROM ART a
  JOIN PV pv ON pv.MK = LTRIM(TO_VARCHAR(a.ARTICLE_NUMBER), '0')
  JOIN ${SLV}.V_AKS_ART_MAJCAT m ON m.MAT_KEY = pv.MK
), C AS (
  SELECT h.ST_CD, c.MAJ_CAT, c.SUB_VALUE, c.MONTH_YEAR, c.MONTH_DATE, c.CONT_PCT
  FROM ${SLV}.${contTable} c
  JOIN HELD h ON h.MAJ_CAT = UPPER(TRIM(c.MAJ_CAT)) AND h.GV = c.SUB_VALUE
   AND ${contMode === 'co' ? `c.ST_CD = '${CO_CODE}'` : 'h.ST_CD = UPPER(TRIM(c.ST_CD))'}
  WHERE c.CONT_PCT > 0
)
SELECT ST_CD, MAJ_CAT, SUB_VALUE, MONTH_YEAR, MONTH_DATE,
       (CONT_PCT / NULLIF(SUM(CONT_PCT) OVER (PARTITION BY ST_CD, MAJ_CAT, MONTH_YEAR), 0))::NUMBER(18,6) AS CONT_PCT
FROM C`;
}

/* ── Generate, as a function ───────────────────────────────────────────────────
   The route used to hold the whole run inline. It is a function now because the
   FIRST generate of a level is not an interactive act - it is eight levels of
   minutes-long Snowflake work, driven once from scripts/generate_mtf_sublevel.js
   - and a second copy of these five statements in a script is a second place for
   the CO fallback or the truncate order to drift.

   `prepareSubLevelGenerate` does the checks that must answer the CALLER (a 400
   on the route); `runSubLevelGenerate` does the work and reports progress through
   whatever `job` object it is handed, which is the in-memory progress record for
   the route and a plain object for the script. */
async function prepareSubLevelGenerate(level, contSource) {
  const tbl = GEN_LEVEL_TABLES[level];
  if (!tbl) { const e = new Error(`Unknown level: ${level}`); e.status = 400; throw e; }
  if (level === GAC && contSource === 'rdc') {
    const e = new Error('Gen-Art × Colour has no RDC-level contribution — Generate from the Store Gen-Art × Colour Contribution %.');
    e.status = 400; throw e;
  }

  const contTable = contSource === 'rdc' ? `SLV_MTF_CONT_${level}` : tbl.cont;
  const contKey   = contSource === 'rdc' ? 'RDC_CD' : tbl.contKey;
  const contLabel = contSource === 'rdc' ? `${level} Contribution %` : `Store ${level} Contribution %`;

  const win = await sf.queryOne(`
    SELECT MIN(MONTH_DATE) AS FMD, COUNT(DISTINCT MONTH_YEAR) AS N
    FROM ${SLV}.${contTable} WHERE MONTH_YEAR IS NOT NULL`, {}, { warehouse: LOAD_WH });
  const fmd = win && win.FMD;
  const monthsTotal = Number((win && win.N) || 0);
  if (!fmd || !monthsTotal) {
    const e = new Error(`No data found in "${contLabel}". Upload it first `
      + '(or pick the other contribution source).');
    e.status = 400;
    throw e;
  }
  if (monthsTotal > 12) {
    const e = new Error(`"${contLabel}" spans ${monthsTotal} months. The wide output holds a `
      + '12-month window per row — delete the out-of-window months or split the upload.');
    e.status = 400;
    throw e;
  }
  return {
    tbl, contTable, contKey, contLabel, monthsTotal,
    fmdStr: typeof fmd === 'string' ? fmd.slice(0, 10) : toYMD(fmd),
    contMode: await contJoinMode(contTable, contKey),
  };
}

async function runSubLevelGenerate(job, plan, { level, contSource, seasons }) {
  if (seasons === undefined) seasons = (await getSeasonGroups()).dispCapped;
  const { tbl, contTable, contKey, contLabel, monthsTotal, fmdStr, contMode } = plan;
  // The contribution object is a VIEW that unpivots 12 slots with FLATTEN and
  // whose MONTH_YEAR is computed, so it is not a sargable target and the pivot
  // joins it twice. Materialising it once beats re-running the unpivot per
  // join. Staging is an OPTIMISATION ONLY — a failure falls back to the view.
  const stage = `MTF_GEN_CONT_STAGE_${level}`;
  let joinTable = contTable;
  let mode = contMode;
  if (level === GAC) {
    /* GAC: the stage is not an optimisation but the rule (store-held, rescaled) — no fallback */
    startStep(job, 'staging');   // 'Preparing contribution data' = the held set
    const t0 = Date.now();
    try {
      await sf.query(gacStageSql(stage, contTable, contMode), {}, { warehouse: LOAD_WH });
    } catch (e) {
      job.status = 'failed'; job.error = `Gen-Art x Colour held set: ${e.message}`; job.finishedAt = Date.now();
      console.error('[aks-mtf-sublevel] generate-seg-qty (GAC) held set FAILED:', e.message);
      return job;
    }
    joinTable = stage;
    mode = 'store';
    console.log(`[aks-mtf-sublevel] GAC store-held contribution staged to ${stage} in ${Date.now() - t0} ms`);
  } else {
  try {
    const t0 = Date.now();
    // TRANSIENT: this is a throwaway copy rebuilt on every run, so paying for
    // 14 days of Time Travel on it would be waste.
    await sf.query(
      `CREATE OR REPLACE TRANSIENT TABLE ${SLV}.${stage} AS SELECT * FROM ${SLV}.${contTable}`,
      {}, { warehouse: LOAD_WH });
    joinTable = stage;
    console.log(`[aks-mtf-sublevel] contribution staged to ${stage} in ${Date.now() - t0} ms`);
  } catch (e) {
    console.warn('[aks-mtf-sublevel] contribution staging failed, using view:', e.message);
  }
  }

  const saleW = `${tbl.sale}_W`;
  const dispW = `${tbl.disp}_W`;
  try {
    await sf.batch([
      { sql: `TRUNCATE TABLE ${SLV}.${saleW}` },
      { sql: `TRUNCATE TABLE ${SLV}.${dispW}` },
    ], { warehouse: LOAD_WH });

    // Steps 2 and 3 are one statement each, so there is no per-month loop that
    // can partially fail: a statement either writes the whole window or throws.
    startStep(job, 'sale');
    const rs = await sf.query(
      segPivotInsertSql(saleW, 'SLV_MTF_SALE_QTY_LONG', 'SALE_QTY', joinTable, contKey, mode),
      { fmd: fmdStr }, { warehouse: LOAD_WH });
    job.saleRows = Number(rs?.[0]?.['number of rows inserted'] ?? 0);

    startStep(job, 'disp');
    const rd = await sf.query(
      segPivotInsertSql(dispW, 'SLV_MTF_DISP_QTY', 'DISP_QTY', joinTable, contKey, mode),
      { fmd: fmdStr }, { warehouse: LOAD_WH });
    job.dispRows = Number(rd?.[0]?.['number of rows inserted'] ?? 0);

    startStep(job, 'revising');
    await sf.query(segRevDispWideSql(dispW, seasons), {}, { warehouse: LOAD_WH });

    job.status = 'completed';
    job.stage = 'done';
    job.finishedAt = Date.now();
    job.result = {
      saleRows: job.saleRows, dispRows: job.dispRows, months: monthsTotal,
      monthsFailed: 0, monthErrors: [], level, contSource, contLabel, firstMonthDate: fmdStr,
      contMode, seasons,
    };
  } catch (e) {
    job.status = 'failed';
    job.error = e.message;
    job.finishedAt = Date.now();
    console.error(`[aks-mtf-sublevel] generate-seg-qty (${level}) FAILED:`, e.message);
  }
  // Reclaim the staging copy, but KEEP it on failure so the run can be diagnosed.
  if (joinTable === stage && job.status === 'completed') {
    try { await sf.query(`DROP TABLE IF EXISTS ${SLV}.${stage}`); }
    catch (e) { console.warn('[aks-mtf-sublevel] staging cleanup:', e.message); }
  }
  return job;
}

router.post('/generate-seg-qty', requirePermission(PERM_UPLOAD), asyncHandler(async (req, res) => {
  const level = String((req.body && req.body.level) || 'SEG').toUpperCase();
  const contSource = String((req.body && req.body.contSource) || 'store').toLowerCase();
  let seasons = (await getSeasonGroups()).dispCapped;
  if (req.body && req.body.seasons !== undefined) {
    if (!Array.isArray(req.body.seasons)) return res.status(400).json({ error: 'seasons must be an array' });
    seasons = [...new Set(req.body.seasons.map(v => String(v ?? '').trim().toUpperCase()).filter(Boolean))];
    if (seasons.some(v => !/^[A-Z0-9_]{1,20}$/.test(v))) return res.status(400).json({ error: 'invalid season code' });
  }

  let plan;
  try {
    plan = await prepareSubLevelGenerate(level, contSource);
  } catch (e) {
    // Only the deliberate 400s are answered here; anything else (Snowflake down,
    // a bad object name) still goes to asyncHandler so it is logged and reported
    // the same way every other route reports a failure.
    if (!e.status) throw e;
    return res.status(e.status).json({ error: e.message });
  }

  const jobId = `mtfseg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  mtfSegGenProgress.set(jobId, {
    status: 'running', stage: 'staging', level, contSource,
    monthsTotal: plan.monthsTotal, contMode: plan.contMode,
    firstMonthDate: plan.fmdStr, saleRows: 0, dispRows: 0, error: null, result: null,
    startedAt: Date.now(), stepStartedAt: Date.now(), finishedAt: null,
  });
  res.json({ jobId });

  setImmediate(async () => {
    await runSubLevelGenerate(mtfSegGenProgress.get(jobId), plan, { level, contSource, seasons });
    setTimeout(() => mtfSegGenProgress.delete(jobId), 60 * 60 * 1000);
  });
}));

router.get('/generate-seg-qty/status/:jobId', requirePermission(PERM_VIEW), (req, res) => {
  const job = mtfSegGenProgress.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(segGenProgressView(job));
});

/* ============================================================================
   RESET / STATUS
   ========================================================================== */
/* Both resets were bare `DELETE` + TRUNCATE with no body and no confirmation.
   Their weekly twin, written identically, was fired by an automated probe list
   and destroyed 3,064 rows of AKS_GOLD.TRF_IN_PLAN; only Snowflake Time Travel
   got them back (build-status section 9). registerReset() requires a payload
   that names the target and the intent, scopes the delete by default, and
   answers a bare DELETE with a 400 describing what it would have destroyed.
   GET on the same path reports the counts without touching anything. */
registerReset(router, {
  path: '/reset',
  perm: requirePermission(PERM_VIEW),
  what: 'the monthly Transfer In plan',
  rebuild: 'POST /execute re-runs the Snowflake monthly Transfer In engine for a month range.',
  targets: [{ table: `${GLD}.MTF_IN_PLAN`,
              scopeCols: ['CAL_YEAR', 'CAL_MONTH', 'MONTH_ID', 'ST_CD', 'MAJ_CAT', 'RDC_CD'] }],
});

registerReset(router, {
  path: '/reset-pp',
  perm: requirePermission(PERM_PP),
  what: 'the monthly Purchase Plan (Transfer Out)',
  rebuild: 'POST /execute-pp re-runs the Snowflake monthly Purchase Plan engine. It aggregates '
         + 'MTF_IN_PLAN, so the monthly Transfer In plan must exist first.',
  targets: [{ table: `${GLD}.MTF_PP_PLAN`,
              scopeCols: ['CAL_YEAR', 'CAL_MONTH', 'MONTH_ID', 'RDC_CD', 'MAJ_CAT'] }],
});

/* ── RUN MONITOR ──────────────────────────────────────────────────────────────
   WHEN each engine last ran, how long it took, and when the plan rows in GOLD
   were last written. Row counts alone cannot answer "is this today's plan?" -
   4,680 rows looks identical whether it was computed an hour ago or in July.

   TWO SOURCES, BECAUSE THEY ANSWER TWO DIFFERENT QUESTIONS.
     AKS_COMPUTE_JOBS   the RUN: when it started, how long it took, did it fail.
     MAX(CREATED_AT)    the DATA: when the rows now in the table were written.
   They disagree in the case that matters most - a run that errored leaves a job
   row and no new data - and collapsing them into one "last updated" would hide
   exactly that.

   TIMEZONE, and it differs between the two.
     AKS_COMPUTE_JOBS.STARTED_AT / UPDATED_AT are written by CURRENT_TIMESTAMP()
     on the ml-engine's own session, which sfdb pins to Asia/Kolkata - so they
     are already IST.
     MTF_IN_PLAN.CREATED_AT is a naive datetime.utcnow() from the algorithm, so
     it is UTC in a TIMESTAMP_NTZ and reads 5:30 EARLY unless converted. A run
     finishing 10:43 IST stores 05:13.
   Both are formatted to a string HERE rather than handed over as timestamps: the
   Node driver would turn an NTZ into a JS Date at UTC and the browser would
   shift it a second time, which is how a 10:43 run comes to display as 05:13. */
const JOBS_TBL = `${OPS}.AKS_COMPUTE_JOBS`;
// 'dyn' is the dynamic-grid engine (aks_dyn_grid_month.py). Listed here so
// /run-history?type=all includes its runs and ?type=dyn narrows to them;
// lastRuns() still names TRF_IN and PURCHASE explicitly, so the two status
// tiles on the page are unaffected.
const JOB_TYPE_OF = { trf: 'TRF_IN', pp: 'PURCHASE', dyn: 'DYN_GRID' };
// "now" as IST wall-clock, derived rather than taken from the session: bare
// CURRENT_TIMESTAMP() is only IST while snowflake.js keeps its Asia/Kolkata pin,
// and an age that silently goes 5h30m wrong is worse than no age at all. Read
// against a LA session this same expression still returns the truth.
const NOW_IST = `CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ`;
const AGE_SEC = (col) => `DATEDIFF('second', ${col}, ${NOW_IST})`;

function jobRow(r) {
  if (!r) return null;
  return {
    jobId: r.JOB_ID,
    type: r.JOB_TYPE,
    status: r.STATUS,                       // running | done | error
    stage: r.STAGE || '',
    pct: Number(r.PCT) || 0,
    rows: Number(r.TOTAL_ROWS || r.ROWS_DONE) || 0,
    combos: Number(r.COMBOS) || 0,
    // A finished run carries its own measured duration. A run still going has
    // none yet, so the page falls back to (now - startedAt) via startedAgoSec.
    elapsedMs: r.ELAPSED_MS == null ? null : Number(r.ELAPSED_MS),
    error: r.ERROR_MSG || null,
    startedAt: r.STARTED_AT_TXT || null,
    endedAt: r.STATUS === 'running' ? null : (r.UPDATED_AT_TXT || null),
    startedAgoSec: r.STARTED_AGO == null ? null : Number(r.STARTED_AGO),
    updatedAgoSec: r.UPDATED_AGO == null ? null : Number(r.UPDATED_AGO),
  };
}

const JOB_SELECT = `
  SELECT JOB_ID, JOB_TYPE, STATUS, STAGE, PCT, ROWS_DONE, COMBOS, TOTAL_ROWS,
         ELAPSED_MS, ERROR_MSG,
         ${IST_TXT('STARTED_AT')} AS STARTED_AT_TXT,
         ${IST_TXT('UPDATED_AT')} AS UPDATED_AT_TXT,
         ${AGE_SEC('STARTED_AT')} AS STARTED_AGO,
         ${AGE_SEC('UPDATED_AT')} AS UPDATED_AGO
    FROM ${JOBS_TBL}`;

/* The newest run of each engine. A missing job table is not an error: it is
   created on the first compute, so a fresh environment answers "never run"
   rather than failing the whole status card. */
async function lastRuns() {
  try {
    const rows = await sf.query(`
      SELECT * FROM (${JOB_SELECT}
        QUALIFY ROW_NUMBER() OVER (PARTITION BY JOB_TYPE ORDER BY STARTED_AT DESC) = 1)
       WHERE JOB_TYPE IN ('TRF_IN', 'PURCHASE')`);
    const by = {};
    for (const r of rows) by[r.JOB_TYPE] = jobRow(r);
    return { trf: by.TRF_IN || null, pp: by.PURCHASE || null };
  } catch (err) {
    return { trf: null, pp: null, unavailable: err.message };
  }
}

/* The newest SUB-LEVEL run per level.

   A sub-level job is typed 'SUB_LEVEL <levels joined by +>' - 'SUB_LEVEL SEG',
   'SUB_LEVEL MVGR+SZ' - because ONE run can compute several levels at once, and
   that job is the last run of every level it names. So the newest row per level
   cannot be had with a PARTITION BY JOB_TYPE; the label is split here instead.

   The engine truncates the label at 30 chars, so a run naming many levels can
   lose its tail. A level that was cut off simply is not claimed by that row and
   falls through to its own last complete run - stale by omission, never wrong. */
async function lastSubRuns() {
  try {
    const rows = await sf.query(
      `${JOB_SELECT} WHERE JOB_TYPE LIKE 'SUB_LEVEL%' ORDER BY STARTED_AT DESC LIMIT 60`);
    const by = {};
    for (const r of rows) {                       // newest first: first writer wins
      const levels = String(r.JOB_TYPE).replace(/^SUB_LEVEL\s*/i, '').split('+');
      for (const lv of levels) {
        const key = lv.trim().toUpperCase();
        if (key && !by[key]) by[key] = jobRow(r);
      }
    }
    return by;
  } catch (err) {
    return {};
  }
}

/* ══════════════════════════════════════════════════════════════════════════
   SESSION-WISE SAVES — snapshot, list, delete            (db-scripts/307)
   --------------------------------------------------------------------------
   The Month Plan has had these since it shipped; this is the same shape for the
   monthly transfer / purchase pair. A session is a COPY of the plan table under
   one SESSION_ID, so "what did we plan on Friday" survives Monday's Execute.

   ADDITIVE BY CONSTRUCTION. Nothing here writes to MTF_IN_PLAN / MTF_PP_PLAN,
   and every reader still defaults to them — a session is only ever read when the
   page asks for one by id.
   ══════════════════════════════════════════════════════════════════════════ */
const SAVE_LOG = `${OPS}.MTF_SAVE_LOG`;
const SAVE_SIDES = {
  TRF: { table: 'MTF_IN_PLAN', perm: PERM_VIEW },
  PP:  { table: 'MTF_PP_PLAN', perm: PERM_PP },
  /* The sub-level pair. SAVED PER LEVEL (db-scripts/308): MTF_IN_PLAN_SUB holds
     18.19M rows for SEG alone, so a whole-table snapshot across the eight levels
     would be ~145M rows a save. Generate is per level, so a session is too. */
  TRF_SUB: { table: 'MTF_IN_PLAN_SUB', perm: PERM_VIEW, level: true },
  PP_SUB:  { table: 'MTF_PP_PLAN_SUB', perm: PERM_PP,   level: true },
};
const SUB_LEVELS = new Set(['SEG', 'MVGR', 'SZ', 'VND', 'YRN', 'WVE', 'FIT', 'CLR']);
// Purchase-only sub-levels — keep in step with TRF_DISABLED_LEVELS in
// ml-engine/app/routes/aks_sub_level_month_compute.py.
const SUB_PP_ONLY_LEVELS = new Set(['VND', 'CLR']);

/* The save itself, callable without an HTTP request: the route below uses it,
   and so does the server-side "save session after" watcher (PENDING SAVES), which
   runs with no browser attached. `req` only needs { body, user }. Throws an
   Error carrying .status and .payload instead of writing a response. */
function saveErr(status, payload) {
  const e = new Error(payload.error); e.status = status; e.payload = payload; return e;
}
async function saveSessionCore(req) {
  const want = String(req.body?.type || 'BOTH').toUpperCase();
  // BOTH means "the pair that this run produced": the two main plans, or — when a
  // level is named — the two sub-level tables for it.
  const isSub = want.endsWith('_SUB') || (want === 'BOTH' && req.body?.scope?.level);
  const sides = want === 'BOTH' ? (isSub ? ['TRF_SUB', 'PP_SUB'] : ['TRF', 'PP']) : [want];
  if (sides.some(k => !SAVE_SIDES[k])) {
    throw saveErr(400, {
      error: `type must be one of ${Object.keys(SAVE_SIDES).join(', ')} or BOTH`,
    });
  }
  /* A sub-level save MUST name its level. Without one the copy would take every
     level the table holds and file them under a session the Generate produced for
     one — the same "correct about the table, wrong about the run" mistake the
     month scope fixed. */
  const level = String(req.body?.scope?.level || '').trim().toUpperCase() || null;
  if (sides.some(k => SAVE_SIDES[k].level) && !SUB_LEVELS.has(level)) {
    throw saveErr(400, {
      error: `a sub-level save needs scope.level, one of ${[...SUB_LEVELS].join(', ')}`,
    });
  }
  /* The router guard covers the TRF half; the purchase plan is a SEPARATE right
     (a store planner may see transfers and not purchasing), so a save that would
     copy MTF_PP_PLAN is checked here rather than waved through on the strength of
     the transfer permission. 'BOTH' drops to TRF instead of failing: saving the
     half you are allowed to save is more useful than refusing outright. */
  const mayPp = !!req.user?.permissions?.includes(PERM_PP);
  /* VND / COLOUR are PURCHASE-ONLY levels (user, 10-Nov-2026): no run writes their
     transfer-in, and MTF_IN_PLAN_SUB still holds ~25M stale VND rows from before —
     a BOTH save must not snapshot those as if this run had produced them. */
  const wanted = sides.filter(k => (k !== 'PP' || mayPp)
    && !(k === 'TRF_SUB' && SUB_PP_ONLY_LEVELS.has(level)));
  if (!wanted.length) {
    throw saveErr(403, { error: 'Insufficient permissions', required: PERM_PP });
  }
  /* SCOPE — what this save is OF.
     Without it a save copies the whole table, and the whole table is not what a
     run produced: MTF_IN_PLAN holds every month ever computed, and an AUG-only
     Execute replaces AUG's rows and leaves the other eleven months in place. The
     snapshot was therefore correct about the TABLE and wrong about the RUN — a
     session for "AUG" listing Jan..Dec and 5.4M rows. The execute path now sends
     the months it ran, and only those rows are copied.

     Predicates are applied only where the TABLE HAS the column: MTF_PP_PLAN is
     RDC-grain and has no ST_CD, so a store-scoped transfer run must not try to
     narrow the purchase half by store. Absent scope = the whole table, which is
     what the manual "Save now" button means. */
  const sc = req.body?.scope || {};
  const scopeFor = async (table) => {
    const have = await tableColumns(table);
    const w = [], b = {};
    const lo = parseInt(sc.startMonthId, 10), hi = parseInt(sc.endMonthId, 10);
    if (have.has('MONTH_ID') && Number.isFinite(lo) && Number.isFinite(hi)) {
      w.push('MONTH_ID BETWEEN @mlo AND @mhi'); b.mlo = lo; b.mhi = hi;
    }
    const list = (v) => (Array.isArray(v) ? v : String(v || '').split(','))
      .map(x => String(x).trim()).filter(Boolean);
    if (have.has('LEVEL') && level) { w.push('LEVEL = @lvl'); b.lvl = level; }
    for (const [col, val] of [['ST_CD', sc.stCds], ['MAJ_CAT', sc.majCats], ['RDC_CD', sc.rdcCds]]) {
      const vals = list(val);
      if (!vals.length || !have.has(col)) continue;
      const keys = vals.map((v, i) => { b[`${col}_${i}`] = v; return `@${col}_${i}`; });
      w.push(`${col} IN (${keys.join(', ')})`);
    }
    return { where: w.length ? `WHERE ${w.join(' AND ')}` : '', binds: b };
  };
  const scopeJson = JSON.stringify({
    level, startMonthId: sc.startMonthId ?? null, endMonthId: sc.endMonthId ?? null,
    stCds: sc.stCds || null, majCats: sc.majCats || null, rdcCds: sc.rdcCds || null,
    // PO switch of the run (true = Delivery Pending used, false = DEL_PEND_Q = 0)
    po: typeof sc.po === 'boolean' ? sc.po : null,
  });

  const note = String(req.body?.note || '').slice(0, 300) || null;
  const user = (req.user && req.user.username) || null;
  // One id for the whole save. Readable rather than a bare uuid, because it is
  // what a person sees in a URL when they share a session.
  const sessionId = `S${Date.now().toString(36).toUpperCase()}`;
  const saved = [];

  for (const side of wanted) {
    const { table } = SAVE_SIDES[side];
    const live = `${GLD}.${table}`;
    const snap = `${live}${SAVED_SUFFIX}`;
    // Column list from the LIVE table, so a column added there lands in the
    // snapshot without this route being edited — and SESSION_ID is appended
    // explicitly rather than relying on ordinal position.
    const cols = (await sf.columnsOf(sf.SCHEMA.GOLD, table)).map(c => c.COLUMN_NAME);
    if (!cols.length) throw saveErr(500, { error: `${live} has no columns` });
    const list = cols.map(sf.q).join(', ');
    const wh = { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' };
    const { where, binds } = await scopeFor(table);

    await sf.query(
      `INSERT INTO ${snap} (${list}, SESSION_ID) SELECT ${list}, @sid FROM ${live} ${where}`,
      { sid: sessionId, ...binds }, wh);

    const meta = await sf.queryOne(`
      SELECT COUNT(*) AS N,
             -- MONTH_ID, not CAL_MONTH: a fiscal year holds two calendar years, so
             -- "4" alone cannot say Apr-26 from Apr-27 on the session's chips.
             LISTAGG(DISTINCT MONTH_ID, ',') WITHIN GROUP (ORDER BY MONTH_ID) AS MONTHS,
             LISTAGG(DISTINCT CAL_YEAR,  ',') WITHIN GROUP (ORDER BY CAL_YEAR)  AS YEARS
        FROM ${snap} WHERE SESSION_ID = @sid`, { sid: sessionId }, wh);

    /* WHICH job produced these rows.
       The two main plans are typed exactly ('TRF_IN' / 'PURCHASE'). The sub-level
       engine types one job 'SUB_LEVEL <levels joined by +>' — a single run can
       name several — so that side matches the LABEL rather than equalling it, and
       narrows to the level actually being saved. */
    const isSubSide = !!SAVE_SIDES[side].level;
    const jobType = isSubSide ? `%${level}%` : (side === 'PP' ? 'PURCHASE' : 'TRF_IN');
    const jobMatch = isSubSide
      ? `JOB_TYPE LIKE 'SUB_LEVEL%' AND JOB_TYPE LIKE @jobType`
      : 'JOB_TYPE = @jobType';

    /* Start / End / Duration are LIFTED FROM THE JOBS TABLE IN SQL, never read
       into JS and bound back. A TIMESTAMP_NTZ that round-trips through a JS Date
       is re-interpreted against the driver's timezone on the way out and again on
       the way in, which is exactly how these timestamps drift 5h30m. Staying
       inside Snowflake, they cannot.

       LEFT JOIN, not a filter: a plan with no completed run behind it (a fresh
       environment, or one loaded by the parity script) must still get a log row —
       with blank timing — rather than silently saving no session at all. */
    await sf.query(`
      INSERT INTO ${SAVE_LOG}
        (SESSION_ID, PLAN_TYPE, LEVEL, CAL_YEARS, MONTHS, ROW_COUNT, NOTE,
         FILTER_JSON, GEN_START, GEN_END, DURATION_MS, SAVED_BY, SAVED_AT)
      SELECT @sid, @type, @lvl, @years, @months, @rows, @note, PARSE_JSON(@filters),
             j.STARTED_AT, j.UPDATED_AT, j.ELAPSED_MS, @by, ${NOW_IST}
      FROM (SELECT 1 AS ONE) anchor
      LEFT JOIN (
        SELECT STARTED_AT, UPDATED_AT, ELAPSED_MS
          FROM ${JOBS_TBL}
         WHERE ${jobMatch} AND STATUS = 'done'
         ORDER BY STARTED_AT DESC LIMIT 1
      ) j ON TRUE`, {
      sid: sessionId, type: side, lvl: SAVE_SIDES[side].level ? level : null,
      years: meta?.YEARS || null, months: meta?.MONTHS || null,
      rows: Number(meta?.N) || 0, note, by: user, filters: scopeJson,
      jobType,
    });
    saved.push({ type: side, rows: Number(meta?.N) || 0 });
  }
  return { sessionId, saved };
}

/* POST /save-session — copy the live plan into a session.
   `type` is TRF, PP or BOTH. BOTH writes ONE session id across two log rows, so
   the two halves of a run stay recognisable as one moment. */
router.post('/save-session', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  try {
    res.json(await saveSessionCore(req));
  } catch (e) {
    if (e.payload) return res.status(e.status).json(e.payload);
    throw e;
  }
}));

/* GET /save-log?type=TRF|PP — the sidebar's session list. */
router.get('/save-log', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const want = String(req.query.type || '').toUpperCase();
  const lvl  = String(req.query.level || '').trim().toUpperCase();
  const binds = {};
  const wh = [];
  if (SAVE_SIDES[want]) { wh.push('PLAN_TYPE = @t'); binds.t = want; }
  if (SUB_LEVELS.has(lvl)) { wh.push('LEVEL = @lvl'); binds.lvl = lvl; }
  const where = wh.length ? `WHERE ${wh.join(' AND ')}` : '';
  try {
    res.json(await sf.query(`
      SELECT l.ID, l.SESSION_ID, l.PLAN_TYPE, l.LEVEL, l.CAL_YEARS, l.MONTHS, l.ROW_COUNT, l.NOTE, l.SAVED_BY,
             l.FILTER_JSON:po::BOOLEAN AS PO,
             -- which halves this session id holds (a TRF + Purchase run saves both
             -- under one id) — the sidebar tags it TRF + PURCHASE / TRF / PURCHASE
             COALESCE(sd.HAS_TRF, FALSE) AS HAS_TRF,
             COALESCE(sd.HAS_PP,  FALSE) AS HAS_PP,
             ${IST_TXT('l.SAVED_AT')}  AS SAVED_AT_TXT,
             ${IST_TXT('l.GEN_START')} AS GEN_START_TXT,
             ${IST_TXT('l.GEN_END')}   AS GEN_END_TXT,
             l.DURATION_MS
        FROM ${SAVE_LOG} l
        LEFT JOIN (SELECT SESSION_ID,
                          BOOLOR_AGG(PLAN_TYPE LIKE 'TRF%') AS HAS_TRF,
                          BOOLOR_AGG(PLAN_TYPE LIKE 'PP%')  AS HAS_PP
                     FROM ${SAVE_LOG} GROUP BY SESSION_ID) sd ON sd.SESSION_ID = l.SESSION_ID
       ${where.replace(/PLAN_TYPE/g, 'l.PLAN_TYPE').replace(/LEVEL/g, 'l.LEVEL')}
       ORDER BY l.SAVED_AT DESC LIMIT 200`, binds));
  } catch (err) {
    // The tables arrive with db-scripts/307; until then the page shows no
    // sessions rather than an error over a feature that is simply not there yet.
    res.json([]);
  }
}));

/* DELETE /save-log/:id — the log row AND its snapshot rows.
   Scoped to the ONE plan type the log row names: deleting the TRF half of a
   BOTH save must not take the purchase half with it, and the two are separate
   rows precisely so they can be dropped independently. */
router.delete('/save-log/:id', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id || Number.isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  const log = await sf.queryOne(
    `SELECT SESSION_ID, PLAN_TYPE FROM ${SAVE_LOG} WHERE ID = @id`, { id });
  if (!log) return res.status(404).json({ error: 'no such session' });

  /* REFUSED WHILE A MONTH IS APPROVED FROM IT (operator, 14-Oct-2026). Deleting
     the run behind an approval left MTF_MONTH_APPROVAL pointing at nothing, and
     that month silently dropped off the Live Plan page — an old month lost
     without anybody unapproving it. Same rule Auto Sale and OPT PR already
     enforce: unapprove (or approve another run) first. Sub-level sessions are
     approvable too since db-scripts/483 (per LEVEL), so they are checked against
     the sibling table. A missing approval table (363 / 483 not applied) means
     nothing is approved — no block. */
  const planType = String(log.PLAN_TYPE).toUpperCase();
  const isSubType = planType === 'TRF_SUB' || planType === 'PP_SUB';
  if (planType === 'TRF' || planType === 'PP' || isSubType) {
    let held = [];
    try {
      held = await sf.query(isSubType
        ? `SELECT MONTH_ID FROM ${MONTH_SUB_APPROVAL} WHERE SESSION_ID = @sid ORDER BY MONTH_ID`
        : `SELECT MONTH_ID FROM ${MONTH_APPROVAL} WHERE SESSION_ID = @sid ORDER BY MONTH_ID`,
        { sid: log.SESSION_ID });
    } catch (_) { held = []; }
    if (held.length) {
      const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const label = (m) => `${MON[(Number(m) % 100) - 1] || '?'}-${Math.floor(Number(m) / 100)}`;
      const months = held.map(r => label(r.MONTH_ID));
      return res.status(409).json({
        error: `This run is the approved plan for ${months.join(', ')} — unapprove `
             + `${months.length === 1 ? 'that month' : 'those months'} (or approve another run) `
             + 'before deleting it, otherwise the Live Plan page loses them.',
        monthIds: held.map(r => Number(r.MONTH_ID)),
      });
    }
  }

  const side = SAVE_SIDES[planType];
  if (side) {
    await sf.query(
      `DELETE FROM ${GLD}.${side.table}${SAVED_SUFFIX} WHERE SESSION_ID = @sid`,
      { sid: log.SESSION_ID },
      { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });
  }
  await sf.query(`DELETE FROM ${SAVE_LOG} WHERE ID = @id`, { id });
  res.json({ deleted: true });
}));


/* ============================================================================
   MONTH APPROVAL — which session is THE monthly plan for a month  (3 endpoints)
   ============================================================================
   Table and reasoning: db-scripts/363. Permission: db-scripts/364.

   -- THE PROBLEM ---------------------------------------------------------------
   ----------------------------------------------------------------------------
   Sessions pile up one per Execute, and nothing said which of them the business
   works to. "The newest" is not an answer: a run fired to test a parameter is
   the newest until somebody runs another one.

   These three endpoints record the answer, per MONTH — because a run covers
   whatever months it was asked for, and approving per SESSION would either
   approve months nobody looked at or leave approved months unreachable.

   The Live Plan page (/aks/trfin-month/live) reads this and shows approved
   months ONLY. There is deliberately no fallback to the latest run: an empty
   month is a true answer ("nobody has decided this yet"), and an unapproved
   plan presented as the plan is not.

   -- ONE APPROVAL, BOTH HALVES -------------------------------------------------
   ----------------------------------------------------------------------------
   An Execute saves transfer and purchase under ONE SESSION_ID as two
   MTF_SAVE_LOG rows, so approving a month approves both halves of that run.
   That is the honest grain — they are computed from the same inputs in the same
   run. A session that saved only one half (the runner lacked the purchase
   right) approves only what it holds, and the reader below reports which halves
   exist so the page can say so rather than implying a snapshot that was never
   taken.

   Sub-level sessions are not approvable: they are a breakdown of a plan, not
   the plan, and approving one would give two answers to "what is the plan".
   ------------------------------------------------------------------------- */
const MONTH_APPROVAL = `${OPS}.MTF_MONTH_APPROVAL`;

/* ── Approval JOURNAL (db-scripts/583, 25-Nov-2026) ──────────────────────────
   MTF_MONTH_APPROVAL / _SUB_APPROVAL hold only the CURRENT answer; every approve
   and unapprove is now also appended here (LEVEL 'MAJ_CAT' or the sub-level), so
   the Approval history drawer can say which session a month came from before
   and who changed it. A journal failure never fails the approval itself. */
const APPR_LOG = `${OPS}.MTF_MONTH_APPROVAL_LOG`;
let _apprLogReady = null;
const ensureApprLog = () => (_apprLogReady = _apprLogReady || sf.query(`CREATE TABLE IF NOT EXISTS ${APPR_LOG} (
    ACTION VARCHAR(20) NOT NULL, LEVEL VARCHAR(20) NOT NULL, MONTH_ID NUMBER(6,0) NOT NULL,
    SESSION_ID VARCHAR(60), PREV_SESSION_ID VARCHAR(60), NOTE VARCHAR(500), BY_USER VARCHAR(100), AT TIMESTAMP_NTZ)`)
  .then(() => true).catch((e) => { _apprLogReady = null; console.error('[mtf] approval journal unavailable:', e.message); return false; }));
/* prev: [{ MONTH_ID, SESSION_ID }] read BEFORE the write. action APPROVE: one row per month
   in `months` (sessionId = the new one); UNAPPROVE: one row per month that WAS approved. */
async function journalApproval({ action, level, months, sessionId = null, prev = [], note = null, by }) {
  try {
    if (!(await ensureApprLog())) return;
    const was = new Map(prev.map(r => [Number(r.MONTH_ID), r.SESSION_ID]));
    const list = action === 'APPROVE' ? months : prev.map(r => Number(r.MONTH_ID));
    if (!list.length) return;
    const b = { lvl: level, act: action, sid: sessionId, note, by };
    const vals = list.map((m, i) => { b[`p${i}`] = was.get(Number(m)) ?? null; return `(${Number(m)}, @p${i})`; }).join(', ');
    await sf.query(`INSERT INTO ${APPR_LOG} (ACTION, LEVEL, MONTH_ID, SESSION_ID, PREV_SESSION_ID, NOTE, BY_USER, AT)
      SELECT @act, @lvl, COLUMN1, @sid, COLUMN2, @note, @by, ${NOW_IST} FROM VALUES ${vals}`, b);
  } catch (e) { console.error('[mtf] approval journal write failed:', e.message); }
}
// Its own action (db-scripts/364), not PERM_VIEW: reading the snapshots and
// deciding which one the business works to are not the same trust.
const PERM_APPROVE = 'aks_tim_saved:approve';

/* A month id must be a real YYYYMM. Sessions saved before the log stored
   MONTH_IDs carry bare CAL_MONTHs (1..12), and approving a "4" would create an
   approval no plan row can ever match — the Live page would show the month as
   approved and then draw an empty grid, which is a plausible wrong answer
   rather than an obvious failure. Refused by name instead. */
const isMonthId = (n) => Number.isInteger(n) && n >= 190001 && n <= 299912;
const monthIdList = (v) => [...new Set(
  (Array.isArray(v) ? v : String(v ?? '').split(','))
    .map(x => parseInt(x, 10)).filter(Number.isFinite))];

/* GET /month-approval — the approved session per month.

   LEFT JOIN to the save log, never INNER: an approval whose session has since
   been deleted must still come back, FLAGGED, rather than vanish. "Sep-26 is
   not approved" and "Sep-26 was approved from a session somebody then deleted"
   are different situations — the first waits for a decision, the second is a
   decision that lost its plan — and only the page can explain the difference to
   the person looking at an empty month.

   HAS_TRF / HAS_PP say which halves that session actually holds, so the Live
   page can name an empty Purchase tab instead of leaving it blank.

   Answers [] when the table does not exist yet (db-script 363 not applied), the
   same way /save-log answers [] before 307: the feature is simply not there
   yet, which is not an error worth breaking a page over. */
router.get('/month-approval', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  try {
    res.json(await sf.query(`
      SELECT a.MONTH_ID,
             a.SESSION_ID,
             a.NOTE,
             a.APPROVED_BY,
             ${IST_TXT('a.APPROVED_AT')}   AS APPROVED_AT_TXT,
             MAX(${IST_TXT('l.SAVED_AT')}) AS SESSION_SAVED_AT_TXT,
             MAX(l.SAVED_BY)               AS SESSION_SAVED_BY,
             MAX(IFF(l.PLAN_TYPE = 'TRF', 1, 0)) AS HAS_TRF,
             MAX(IFF(l.PLAN_TYPE = 'PP',  1, 0)) AS HAS_PP,
             SUM(COALESCE(l.ROW_COUNT, 0))       AS SESSION_ROWS,
             IFF(COUNT(l.SESSION_ID) = 0, TRUE, FALSE) AS SESSION_MISSING
        FROM ${MONTH_APPROVAL} a
        LEFT JOIN ${SAVE_LOG} l
          ON l.SESSION_ID = a.SESSION_ID AND l.PLAN_TYPE IN ('TRF', 'PP')
       GROUP BY a.MONTH_ID, a.SESSION_ID, a.NOTE, a.APPROVED_BY, a.APPROVED_AT
       ORDER BY a.MONTH_ID`));
  } catch (err) {
    res.json([]);
  }
}));

/* POST /month-approval — approve one or more months of ONE session.
   body = { sessionId, monthIds: [202609, ...], note? }

   MERGE, so approving a month a different session already owns REPLACES it:
   "the plan for Sep-26" is one thing, and a second row would leave the reader
   picking one silently.

   THE MONTHS ARE VALIDATED AGAINST THE SESSION, across both halves of it. A
   month this session does not hold would produce an approval whose snapshot
   read returns nothing — approved on screen, empty in the grid. Refused by
   name, with the months the session does cover. */
router.post('/month-approval', requirePermission(PERM_APPROVE), asyncHandler(async (req, res) => {
  const sessionId = String(req.body?.sessionId || req.body?.session_id || '').trim();
  const note      = String(req.body?.note || '').slice(0, 500) || null;
  const user      = (req.user && req.user.username) || 'unknown';
  const months    = monthIdList(req.body?.monthIds ?? req.body?.month_ids);

  if (!/^[A-Za-z0-9_.:-]{1,60}$/.test(sessionId)) {
    return res.status(400).json({ error: 'sessionId required' });
  }
  if (!months.length) return res.status(400).json({ error: 'monthIds array required' });

  const bad = months.filter(m => !isMonthId(m));
  if (bad.length) {
    return res.status(400).json({
      error: `${bad.join(', ')} ${bad.length === 1 ? 'is not a' : 'are not'} month id${bad.length === 1 ? '' : 's'} `
           + '(YYYYMM). Sessions saved before the log recorded month ids cannot be approved — '
           + 'run the plan again and approve the new session.',
      monthIds: bad,
    });
  }

  // Both halves of the session, so a month held by the purchase half alone is
  // still approvable. Sub-level rows are excluded: they are not the plan.
  const rows = await sf.query(
    `SELECT PLAN_TYPE, MONTHS FROM ${SAVE_LOG}
      WHERE SESSION_ID = @sid AND PLAN_TYPE IN ('TRF', 'PP')`, { sid: sessionId });
  if (!rows.length) return res.status(404).json({ error: 'no such session' });

  const owned = new Set();
  for (const r of rows) {
    for (const m of String(r.MONTHS || '').split(',')) {
      const n = parseInt(m, 10);
      if (Number.isFinite(n)) owned.add(n);
    }
  }
  const alien = months.filter(m => !owned.has(m));
  if (alien.length) {
    return res.status(400).json({
      error: `This session does not hold ${alien.join(', ')} — approving `
           + `${alien.length === 1 ? 'it' : 'them'} would point the Live Plan page at a `
           + 'session with no rows for that month. '
           + `The session covers: ${[...owned].sort((a, b) => a - b).join(', ') || 'no months'}.`,
      monthIds: alien, sessionMonths: [...owned].sort((a, b) => a - b),
    });
  }

  // One MERGE for the batch. The VALUES list is built from integers already
  // parsed by monthIdList(), so there is nothing in it a caller can shape.
  const prevAppr = await sf.query(`SELECT MONTH_ID, SESSION_ID FROM ${MONTH_APPROVAL}
     WHERE MONTH_ID IN (${months.join(',')})`).catch(() => []);
  const src = months.map(m => `(${m})`).join(', ');
  await sf.query(`
    MERGE INTO ${MONTH_APPROVAL} t
    USING (SELECT COLUMN1 AS MONTH_ID FROM VALUES ${src}) s
       ON t.MONTH_ID = s.MONTH_ID
    WHEN MATCHED THEN UPDATE SET
      t.SESSION_ID = @sid, t.NOTE = @note,
      t.APPROVED_BY = @by, t.APPROVED_AT = ${NOW_IST}
    WHEN NOT MATCHED THEN INSERT (MONTH_ID, SESSION_ID, NOTE, APPROVED_BY, APPROVED_AT)
    VALUES (s.MONTH_ID, @sid, @note, @by, ${NOW_IST})`,
    { sid: sessionId, note, by: user });

  // The key is asserted, not enforced — Snowflake accepts UNIQUE without
  // honouring it, and two rows for one month is exactly the ambiguity this
  // table exists to remove. Cheap: the table is one row per month.
  const dup = await sf.queryOne(`
    SELECT COUNT(*) AS N FROM (
      SELECT MONTH_ID FROM ${MONTH_APPROVAL} GROUP BY MONTH_ID HAVING COUNT(*) > 1)`);
  if (Number(dup?.N) > 0) {
    return res.status(409).json({
      error: `${dup.N} month(s) now have more than one approval row — the write completed but `
           + 'the table is ambiguous. Treat this as a FAILED approval and check '
           + 'AKS_OPS.MTF_MONTH_APPROVAL before relying on the Live Plan page.',
    });
  }

  await journalApproval({ action: 'APPROVE', level: 'MAJ_CAT', months, sessionId, prev: prevAppr, note, by: user });
  res.json({ ok: true, approved: months.length, sessionId, monthIds: months });
}));

/* DELETE /month-approval — remove the approval on one or more months.
   body = { monthIds: [...] }

   Keyed on the MONTH, not on a session: the caller is saying "Sep-26 is no
   longer decided", and which session it happened to be approved from is not
   something they should have to know to undo it. Those months then disappear
   from the Live Plan page — they do not fall back to the newest run. */
router.delete('/month-approval', requirePermission(PERM_APPROVE), asyncHandler(async (req, res) => {
  const months = monthIdList(req.body?.monthIds ?? req.body?.month_ids);
  if (!months.length) return res.status(400).json({ error: 'monthIds array required' });
  const prevAppr = await sf.query(`SELECT MONTH_ID, SESSION_ID FROM ${MONTH_APPROVAL}
     WHERE MONTH_ID IN (${months.join(',')})`).catch(() => []);
  const r = await sf.query(
    `DELETE FROM ${MONTH_APPROVAL} WHERE MONTH_ID IN (${months.join(',')})`);
  const removed = Array.isArray(r) && r[0]
    ? Number(Object.values(r[0]).find(v => Number.isFinite(Number(v)))) || 0 : 0;
  await journalApproval({ action: 'UNAPPROVE', level: 'MAJ_CAT', months, prev: prevAppr,
    by: (req.user && req.user.username) || 'unknown' });
  res.json({ ok: true, removed, monthIds: months });
}));

/* ── PURCHASE VETTING: who may vet, the log, the popup's rows, saving a month ─
   See ppVetSrc() for the read side. Vetting is allowed to whoever may approve the plan, and to
   ADMIN / SUPER_ADMIN. Only a month's APPROVED session can be vetted — at MAJ CAT the one in
   MTF_MONTH_APPROVAL, at a sub-level that level's in MTF_MONTH_SUB_APPROVAL — checked on every write,
   and only BGT PUR INIT (user, 06-Nov-2026): the purchase quantity is the number the business signs
   off, every other column is the algorithm's working. Every route takes ?level= (none = MAJ CAT). */
const VET_ROLES = ['ADMIN', 'SUPER_ADMIN'];
const VET_EDIT_COLS = ['BGT_PUR_Q_INIT'];
const canVet = u => !!u && ((u.permissions || []).includes(PERM_APPROVE)
  || (Array.isArray(u.roles) && u.roles.some(r => VET_ROLES.includes(String(r).toUpperCase()))));
const vetApprovals = level => (level === 'MAJ_CAT'
  ? { sql: `SELECT MONTH_ID, SESSION_ID FROM ${MONTH_APPROVAL}`, binds: {} }
  : { sql: `SELECT MONTH_ID, SESSION_ID FROM ${MONTH_SUB_APPROVAL} WHERE LEVEL = @l`, binds: { l: level } });
async function approvedSessionOf(level, monthId) {
  const a = vetApprovals(level);
  const r = await sf.queryOne(`SELECT SESSION_ID FROM (${a.sql}) WHERE MONTH_ID = @m`, { ...a.binds, m: monthId });
  return r ? r.SESSION_ID : null;
}

/* GET /pp-vet?level=&sessionId=&monthIds= — { canVet, cols, active, months, log }: whether this user
   can vet, the column that can be, how many cells of this run are vetted, per approved month of the
   level how many are vetted (the popup's month chips), and the change history (newest first). */
router.get('/pp-vet', requirePermission(PERM_PP), asyncHandler(async (req, res) => {
  await ensureVet();
  const level = vetLevelOf(req.query);
  const sess = sessionOf(req.query);
  const months = monthIdList(req.query.monthIds).filter(isMonthId);
  const mw = months.length ? ` AND MONTH_ID IN (${months.join(',')})` : '';
  const a = vetApprovals(level);
  const [act, log, byMonth] = await Promise.all([
    sess ? sf.queryOne(`SELECT COUNT(*) AS N FROM ${PP_VET} WHERE SESSION_ID = @s AND LEVEL = @lv${mw}`, { s: sess, lv: level }) : null,
    sess ? sf.query(`SELECT MONTH_ID, RDC_CD, MAJ_CAT, SUB_VALUE, COL_NAME, ACTION, APPROVED_VAL, OLD_VAL, NEW_VAL, NOTE,
                     CHANGED_BY, ${IST_TXT('CHANGED_AT')} AS CHANGED_AT
                FROM ${PP_VET_LOG} WHERE SESSION_ID = @s AND LEVEL = @lv${mw}
               ORDER BY CHANGED_AT DESC LIMIT 2000`, { s: sess, lv: level }) : [],
    sf.query(`SELECT a.MONTH_ID, a.SESSION_ID, COUNT(v.MONTH_ID) AS N
                FROM (${a.sql}) a
                LEFT JOIN ${PP_VET} v ON v.SESSION_ID = a.SESSION_ID AND v.MONTH_ID = a.MONTH_ID AND v.LEVEL = @lv
               GROUP BY a.MONTH_ID, a.SESSION_ID ORDER BY a.MONTH_ID`, { ...a.binds, lv: level }).catch(() => []),
  ]);
  res.json({ canVet: canVet(req.user), level, cols: VET_EDIT_COLS, active: Number(act?.N) || 0, months: byMonth, log });
}));

/* GET /pp-vet-rows?level=&monthId= — every row of the month's approved run for the popup, compact:
   RDC, MAJ CAT, SUB VALUE (sub-levels), SEG / DIV / SUB DIV, the approved BGT PUR INIT and the vet on
   it (value, by, at, note). One read, however many rows the level has. */
router.get('/pp-vet-rows', requirePermission(PERM_PP), asyncHandler(async (req, res) => {
  await ensureVet();
  const level = vetLevelOf(req.query);
  const monthId = parseInt(req.query.monthId, 10);
  if (!isMonthId(monthId)) return res.status(400).json({ error: 'monthId required' });
  const sess = await approvedSessionOf(level, monthId);
  if (!sess) return res.json({ sessionId: null, rows: [] });
  const sub = level !== 'MAJ_CAT';
  const col = VET_EDIT_COLS[0];
  const rows = await sf.query(`
    SELECT p.RDC_CD, p.MAJ_CAT, ${sub ? 'p.SUB_VALUE' : "''"} AS SUB_VALUE,
           pm.SEG, pm.DIV, pm.SUB_DIV,
           p.${sf.q(col)} AS APPROVED, v.VETTED_VAL AS VETTED, v.VETTED_BY, ${IST_TXT('v.VETTED_AT')} AS VETTED_AT, v.NOTE
      FROM ${GLD}.${sub ? 'MTF_PP_PLAN_SUB' : 'MTF_PP_PLAN'}${SAVED_SUFFIX} p
      LEFT JOIN ${SLV}.SLV_DIM_PRODUCT pm ON pm.MAJ_CAT = p.MAJ_CAT
      LEFT JOIN ${PP_VET} v
        ON v.SESSION_ID = p.SESSION_ID AND v.MONTH_ID = p.MONTH_ID AND v.LEVEL = @lv AND v.COL_NAME = @col
       AND v.RDC_CD = p.RDC_CD AND v.MAJ_CAT = p.MAJ_CAT ${sub ? 'AND v.SUB_VALUE = p.SUB_VALUE' : ''}
     WHERE p.SESSION_ID = @s AND p.MONTH_ID = @m ${sub ? 'AND p.LEVEL = @lv' : ''}
     ORDER BY p.RDC_CD, p.MAJ_CAT${sub ? ', p.SUB_VALUE' : ''}`, { s: sess, m: monthId, lv: level, col });
  res.json({ sessionId: sess, level, rows });
}));

/* POST /pp-vet — save one month of the vetting popup.
   { level?, sessionId, monthId, col?: 'BGT_PUR_Q_INIT', note?, changes: [{ rdcCd, majCat, subValue?, value }] }
   value = a number: that row now reads value (the approved number is kept beside it).
   value = null / '' or the approved number itself: the vet is removed, it reads approved again.
   Set-based: one read of the month's approved values and current vets, one MERGE, one DELETE,
   one log INSERT, however many rows changed. */
router.post('/pp-vet', requirePermission(PERM_PP), asyncHandler(async (req, res) => {
  if (!canVet(req.user)) return res.status(403).json({ error: 'Vetting needs the plan-approve right or an admin role' });
  await ensureVet();
  const b = req.body || {};
  const level = vetLevelOf(b);
  if (b.level && level === 'MAJ_CAT' && String(b.level).toUpperCase() !== 'MAJ_CAT') return res.status(400).json({ error: `Unknown level ${b.level}` });
  const sub = level !== 'MAJ_CAT';
  const sess = sessionOf(b);
  const monthId = parseInt(b.monthId, 10);
  const col = String(b.col || 'BGT_PUR_Q_INIT').trim();
  const note = String(b.note || '').slice(0, 500) || null;
  const user = (req.user && req.user.username) || 'unknown';
  const changes = Array.isArray(b.changes) ? b.changes.slice(0, 20000) : [];
  if (!sess || !isMonthId(monthId)) return res.status(400).json({ error: 'sessionId and monthId are required' });
  if (!VET_EDIT_COLS.includes(col)) return res.status(400).json({ error: `Only ${VET_EDIT_COLS.join(', ')} can be vetted` });
  if (!changes.length) return res.status(400).json({ error: 'Nothing to save' });

  if ((await approvedSessionOf(level, monthId)) !== sess) {
    return res.status(409).json({ error: 'Only the approved plan of a month can be vetted — this run is not the approved one for that month' });
  }
  const key = (r, c, v) => `${r}\u0001${c}\u0001${v}`;
  const [apprRows, curRows] = await Promise.all([
    sf.query(`SELECT RDC_CD, MAJ_CAT, ${sub ? 'SUB_VALUE' : "''"} AS SUB_VALUE, ${sf.q(col)} AS V
                FROM ${GLD}.${sub ? 'MTF_PP_PLAN_SUB' : 'MTF_PP_PLAN'}${SAVED_SUFFIX}
               WHERE SESSION_ID = @s AND MONTH_ID = @m ${sub ? 'AND LEVEL = @lv' : ''}`, { s: sess, m: monthId, ...(sub ? { lv: level } : {}) }),
    sf.query(`SELECT RDC_CD, MAJ_CAT, SUB_VALUE, VETTED_VAL FROM ${PP_VET}
               WHERE SESSION_ID = @s AND MONTH_ID = @m AND LEVEL = @lv AND COL_NAME = @col`, { s: sess, m: monthId, lv: level, col }),
  ]);
  const apprBy = new Map(apprRows.map(r => [key(r.RDC_CD, r.MAJ_CAT, r.SUB_VALUE ?? ''), r.V == null ? null : Number(r.V)]));
  const curBy = new Map(curRows.map(r => [key(r.RDC_CD, r.MAJ_CAT, r.SUB_VALUE ?? ''), Number(r.VETTED_VAL)]));

  const sets = [];
  const undos = [];
  const bad = [];
  const seen = new Set();
  for (const c of changes) {
    const rdc = String(c?.rdcCd ?? '').trim();
    const cat = String(c?.majCat ?? '').trim();
    const sv = sub ? String(c?.subValue ?? '') : '';
    const k = key(rdc, cat, sv);
    if (seen.has(k)) continue;
    seen.add(k);
    if (!apprBy.has(k)) { bad.push(`${rdc} / ${cat}${sub ? ` / ${sv}` : ''}`); continue; }
    const approved = apprBy.get(k);
    const cur = curBy.has(k) ? curBy.get(k) : null;
    const reset = c.value === null || c.value === undefined || String(c.value).trim() === '';
    const val = reset ? null : Number(c.value);
    if (!reset && !Number.isFinite(val)) { bad.push(`${rdc} / ${cat}: not a number`); continue; }
    if (reset || (approved != null && Math.abs(val - approved) < 1e-9)) {
      if (cur != null) undos.push({ rdc, cat, sv, approved, old: cur, nv: approved });
    } else if (cur == null || Math.abs(cur - val) > 1e-9) {
      sets.push({ rdc, cat, sv, approved, old: cur != null ? cur : approved, nv: val });
    }
  }
  if (bad.length) return res.status(400).json({ error: `Not in the approved plan for this month: ${bad.slice(0, 5).join('; ')}${bad.length > 5 ? ` and ${bad.length - 5} more` : ''}` });

  const base = { s: sess, m: monthId, lv: level, col };
  const KEYJ = 't.SESSION_ID = @s AND t.MONTH_ID = @m AND t.LEVEL = @lv AND t.COL_NAME = @col AND t.RDC_CD = x.RDC_CD AND t.MAJ_CAT = x.MAJ_CAT AND t.SUB_VALUE = x.SUB_VALUE';
  // a few thousand rows at most per call; VALUES lists in chunks keep each statement small
  const chunks = (list, n = 1000) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));
  for (const part of chunks(sets)) {
    const b1 = { ...base, note, by: user };
    const v1 = part.map((x, i) => { Object.assign(b1, { [`r${i}`]: x.rdc, [`c${i}`]: x.cat, [`v${i}`]: x.sv, [`a${i}`]: x.approved, [`n${i}`]: x.nv });
      return `(@r${i}, @c${i}, @v${i}, @a${i}::FLOAT, @n${i}::FLOAT)`; }).join(', ');
    await sf.query(`
      MERGE INTO ${PP_VET} t
      USING (SELECT COLUMN1 AS RDC_CD, COLUMN2 AS MAJ_CAT, COLUMN3 AS SUB_VALUE, COLUMN4 AS APPROVED_VAL, COLUMN5 AS VETTED_VAL FROM VALUES ${v1}) x
         ON ${KEYJ}
      WHEN MATCHED THEN UPDATE SET t.VETTED_VAL = x.VETTED_VAL, t.NOTE = @note, t.VETTED_BY = @by, t.VETTED_AT = ${NOW_IST}
      WHEN NOT MATCHED THEN INSERT (SESSION_ID, MONTH_ID, LEVEL, RDC_CD, MAJ_CAT, SUB_VALUE, COL_NAME, APPROVED_VAL, VETTED_VAL, NOTE, VETTED_BY, VETTED_AT)
        VALUES (@s, @m, @lv, x.RDC_CD, x.MAJ_CAT, x.SUB_VALUE, @col, x.APPROVED_VAL, x.VETTED_VAL, @note, @by, ${NOW_IST})`, b1);
  }
  for (const part of chunks(undos)) {
    const b2 = { ...base };
    const v2 = part.map((x, i) => { Object.assign(b2, { [`r${i}`]: x.rdc, [`c${i}`]: x.cat, [`v${i}`]: x.sv }); return `(@r${i}, @c${i}, @v${i})`; }).join(', ');
    await sf.query(`DELETE FROM ${PP_VET} t USING (SELECT COLUMN1 AS RDC_CD, COLUMN2 AS MAJ_CAT, COLUMN3 AS SUB_VALUE FROM VALUES ${v2}) x
      WHERE ${KEYJ}`, b2);
  }
  const all = [...sets.map(x => ({ ...x, act: 'SET' })), ...undos.map(x => ({ ...x, act: 'UNDO' }))];
  for (const part of chunks(all)) {
    const b3 = { ...base, note, by: user };
    const v3 = part.map((x, i) => {
      Object.assign(b3, { [`t${i}`]: x.act, [`r${i}`]: x.rdc, [`c${i}`]: x.cat, [`v${i}`]: x.sv, [`a${i}`]: x.approved, [`o${i}`]: x.old, [`n${i}`]: x.nv });
      return `(@t${i}, @r${i}, @c${i}, @v${i}, @a${i}::FLOAT, @o${i}::FLOAT, @n${i}::FLOAT)`;
    }).join(', ');
    await sf.query(`INSERT INTO ${PP_VET_LOG}
        (SESSION_ID, MONTH_ID, LEVEL, RDC_CD, MAJ_CAT, SUB_VALUE, COL_NAME, ACTION, APPROVED_VAL, OLD_VAL, NEW_VAL, NOTE, CHANGED_BY, CHANGED_AT)
      SELECT @s, @m, @lv, COLUMN2, COLUMN3, COLUMN4, @col, COLUMN1, COLUMN5, COLUMN6, COLUMN7, @note, @by, ${NOW_IST}
        FROM VALUES ${v3}`, b3);
  }
  res.json({ ok: true, vetted: sets.length, undone: undos.length, unchanged: changes.length - sets.length - undos.length });
}));

/* ============================================================================
   SUB-LEVEL MONTH APPROVAL — the same three endpoints, per LEVEL  (db-scripts/483)
   ============================================================================
   The Live Plan page shows approved data only, and it now has the eight level
   tabs too (operator, 15-Oct-2026). A sub-level Generate is per level and saves
   its own session, so each level needs its own answer to "which run is the
   plan for this month": (MONTH_ID, LEVEL) -> SESSION_ID.

   Kept in a SIBLING table rather than a LEVEL column on MTF_MONTH_APPROVAL —
   every reader of that table assumes one row per month (see 483). The shapes
   returned here match /month-approval row for row, so the page's approval hook
   and strip work on either without knowing which they are reading.
   ------------------------------------------------------------------------- */
const MONTH_SUB_APPROVAL = `${OPS}.MTF_MONTH_SUB_APPROVAL`;
const subLevelOf = (v) => {
  const l = String(v || '').trim().toUpperCase();
  return SUB_LEVELS.has(l) ? l : null;
};

/* GET /month-sub-approval?level=SEG — the approved session per month at one
   level. LEFT JOIN for the same reason as /month-approval: a deleted session
   must come back flagged, not vanish. [] before db-scripts/483 is applied. */
router.get('/month-sub-approval', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const level = subLevelOf(req.query.level);
  if (!level) return res.status(400).json({ error: `level must be one of ${[...SUB_LEVELS].join(', ')}` });
  try {
    res.json(await sf.query(`
      SELECT a.MONTH_ID,
             a.LEVEL,
             a.SESSION_ID,
             a.NOTE,
             a.APPROVED_BY,
             ${IST_TXT('a.APPROVED_AT')}   AS APPROVED_AT_TXT,
             MAX(${IST_TXT('l.SAVED_AT')}) AS SESSION_SAVED_AT_TXT,
             MAX(l.SAVED_BY)               AS SESSION_SAVED_BY,
             MAX(IFF(l.PLAN_TYPE = 'TRF_SUB', 1, 0)) AS HAS_TRF,
             MAX(IFF(l.PLAN_TYPE = 'PP_SUB',  1, 0)) AS HAS_PP,
             SUM(COALESCE(l.ROW_COUNT, 0))           AS SESSION_ROWS,
             IFF(COUNT(l.SESSION_ID) = 0, TRUE, FALSE) AS SESSION_MISSING
        FROM ${MONTH_SUB_APPROVAL} a
        LEFT JOIN ${SAVE_LOG} l
          ON l.SESSION_ID = a.SESSION_ID AND l.LEVEL = a.LEVEL
         AND l.PLAN_TYPE IN ('TRF_SUB', 'PP_SUB')
       WHERE a.LEVEL = @lvl
       GROUP BY a.MONTH_ID, a.LEVEL, a.SESSION_ID, a.NOTE, a.APPROVED_BY, a.APPROVED_AT
       ORDER BY a.MONTH_ID`, { lvl: level }));
  } catch (err) {
    res.json([]);
  }
}));

/* POST /month-sub-approval — approve months of ONE sub-level session.
   body = { sessionId, level, monthIds: [202611, ...], note? }
   Validated like /month-approval: the session must hold that LEVEL and those
   months, across its TRF_SUB / PP_SUB halves. */
router.post('/month-sub-approval', requirePermission(PERM_APPROVE), asyncHandler(async (req, res) => {
  const sessionId = String(req.body?.sessionId || req.body?.session_id || '').trim();
  const level     = subLevelOf(req.body?.level);
  const note      = String(req.body?.note || '').slice(0, 500) || null;
  const user      = (req.user && req.user.username) || 'unknown';
  const months    = monthIdList(req.body?.monthIds ?? req.body?.month_ids);

  if (!/^[A-Za-z0-9_.:-]{1,60}$/.test(sessionId)) {
    return res.status(400).json({ error: 'sessionId required' });
  }
  if (!level) return res.status(400).json({ error: `level must be one of ${[...SUB_LEVELS].join(', ')}` });
  if (!months.length) return res.status(400).json({ error: 'monthIds array required' });

  const bad = months.filter(m => !isMonthId(m));
  if (bad.length) {
    return res.status(400).json({
      error: `${bad.join(', ')} ${bad.length === 1 ? 'is not a' : 'are not'} month id${bad.length === 1 ? '' : 's'} (YYYYMM).`,
      monthIds: bad,
    });
  }

  const rows = await sf.query(
    `SELECT PLAN_TYPE, MONTHS FROM ${SAVE_LOG}
      WHERE SESSION_ID = @sid AND LEVEL = @lvl AND PLAN_TYPE IN ('TRF_SUB', 'PP_SUB')`,
    { sid: sessionId, lvl: level });
  if (!rows.length) return res.status(404).json({ error: `no ${level} session ${sessionId}` });

  const owned = new Set();
  for (const r of rows) {
    for (const m of String(r.MONTHS || '').split(',')) {
      const n = parseInt(m, 10);
      if (Number.isFinite(n)) owned.add(n);
    }
  }
  const alien = months.filter(m => !owned.has(m));
  if (alien.length) {
    return res.status(400).json({
      error: `This ${level} session does not hold ${alien.join(', ')}. `
           + `The session covers: ${[...owned].sort((a, b) => a - b).join(', ') || 'no months'}.`,
      monthIds: alien, sessionMonths: [...owned].sort((a, b) => a - b),
    });
  }

  const prevAppr = await sf.query(`SELECT MONTH_ID, SESSION_ID FROM ${MONTH_SUB_APPROVAL}
     WHERE LEVEL = @lvl AND MONTH_ID IN (${months.join(',')})`, { lvl: level }).catch(() => []);
  const src = months.map(m => `(${m})`).join(', ');
  await sf.query(`
    MERGE INTO ${MONTH_SUB_APPROVAL} t
    USING (SELECT COLUMN1 AS MONTH_ID, @lvl AS LEVEL FROM VALUES ${src}) s
       ON t.MONTH_ID = s.MONTH_ID AND t.LEVEL = s.LEVEL
    WHEN MATCHED THEN UPDATE SET
      t.SESSION_ID = @sid, t.NOTE = @note,
      t.APPROVED_BY = @by, t.APPROVED_AT = ${NOW_IST}
    WHEN NOT MATCHED THEN INSERT (MONTH_ID, LEVEL, SESSION_ID, NOTE, APPROVED_BY, APPROVED_AT)
    VALUES (s.MONTH_ID, s.LEVEL, @sid, @note, @by, ${NOW_IST})`,
    { sid: sessionId, lvl: level, note, by: user });

  const dup = await sf.queryOne(`
    SELECT COUNT(*) AS N FROM (
      SELECT MONTH_ID, LEVEL FROM ${MONTH_SUB_APPROVAL} GROUP BY MONTH_ID, LEVEL HAVING COUNT(*) > 1)`);
  if (Number(dup?.N) > 0) {
    return res.status(409).json({
      error: `${dup.N} month/level pair(s) now have more than one approval row — treat this as a `
           + 'FAILED approval and check AKS_OPS.MTF_MONTH_SUB_APPROVAL.',
    });
  }

  await journalApproval({ action: 'APPROVE', level, months, sessionId, prev: prevAppr, note, by: user });
  res.json({ ok: true, approved: months.length, sessionId, level, monthIds: months });
}));

/* DELETE /month-sub-approval — body = { level, monthIds: [...] }. */
router.delete('/month-sub-approval', requirePermission(PERM_APPROVE), asyncHandler(async (req, res) => {
  const level  = subLevelOf(req.body?.level);
  const months = monthIdList(req.body?.monthIds ?? req.body?.month_ids);
  if (!level) return res.status(400).json({ error: `level must be one of ${[...SUB_LEVELS].join(', ')}` });
  if (!months.length) return res.status(400).json({ error: 'monthIds array required' });
  const prevAppr = await sf.query(`SELECT MONTH_ID, SESSION_ID FROM ${MONTH_SUB_APPROVAL}
     WHERE LEVEL = @lvl AND MONTH_ID IN (${months.join(',')})`, { lvl: level }).catch(() => []);
  const r = await sf.query(
    `DELETE FROM ${MONTH_SUB_APPROVAL} WHERE LEVEL = @lvl AND MONTH_ID IN (${months.join(',')})`,
    { lvl: level });
  const removed = Array.isArray(r) && r[0]
    ? Number(Object.values(r[0]).find(v => Number.isFinite(Number(v)))) || 0 : 0;
  await journalApproval({ action: 'UNAPPROVE', level, months, prev: prevAppr,
    by: (req.user && req.user.username) || 'unknown' });
  res.json({ ok: true, removed, level, monthIds: months });
}));

/* GET /month-approval-log?level=SEG&all=1 — the approve / unapprove journal of one
   level (none = MAJ CAT), newest first, in the Auto Sale approval-log shape so the
   Approval history drawer reads it unchanged: MONTH_YEAR is the MONTH_ID (YYYYMM),
   RUN_ID / PREV_RUN_ID are session ids, RUN_AT / RUN_EXISTS come from the save log.
   ?all=1 = up to 5000 rows, else 200. db-scripts/583. */
router.get('/month-approval-log', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const level = req.query.level ? subLevelOf(req.query.level) : 'MAJ_CAT';
  if (!level) return res.status(400).json({ error: `level must be one of ${[...SUB_LEVELS].join(', ')}` });
  if (!(await ensureApprLog())) return res.json({ log: [] });
  const types = level === 'MAJ_CAT' ? "('TRF', 'PP')" : "('TRF_SUB', 'PP_SUB')";
  const sess = `(SELECT SESSION_ID, MIN(SAVED_AT) AS SAVED_AT, MAX(SAVED_BY) AS SAVED_BY FROM ${SAVE_LOG}
                  WHERE PLAN_TYPE IN ${types} GROUP BY SESSION_ID)`;
  const rows = await sf.query(`
    SELECT l.ACTION, TO_VARCHAR(l.MONTH_ID) AS MONTH_YEAR, l.SESSION_ID AS RUN_ID, l.PREV_SESSION_ID AS PREV_RUN_ID,
           l.NOTE, l.BY_USER, TO_VARCHAR(l.AT, 'YYYY-MM-DD HH24:MI') AS AT,
           TO_VARCHAR(l.AT, 'YYYY-MM-DD"T"HH24:MI:SS.FF3') AS AT_TS,
           TO_VARCHAR(r.SAVED_AT, 'YYYY-MM-DD HH24:MI') AS RUN_AT, r.SAVED_BY AS RUN_BY, IFF(r.SESSION_ID IS NULL, FALSE, TRUE) AS RUN_EXISTS,
           TO_VARCHAR(p.SAVED_AT, 'YYYY-MM-DD HH24:MI') AS PREV_RUN_AT, IFF(p.SESSION_ID IS NULL, FALSE, TRUE) AS PREV_RUN_EXISTS
      FROM ${APPR_LOG} l
      LEFT JOIN ${sess} r ON r.SESSION_ID = COALESCE(l.SESSION_ID, l.PREV_SESSION_ID)
      LEFT JOIN ${sess} p ON p.SESSION_ID = l.PREV_SESSION_ID
     WHERE l.LEVEL = @lvl
     ORDER BY l.AT DESC LIMIT ${String(req.query.all || '') === '1' ? 5000 : 200}`, { lvl: level });
  res.json({ log: rows });
}));

router.get('/live-status', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const [row, runs] = await Promise.all([
    sf.queryOne(`
    SELECT
      (SELECT COUNT(*) FROM ${GLD}.MTF_IN_PLAN)              AS TRF_ROWS,
      (SELECT COUNT(*) FROM ${GLD}.MTF_PP_PLAN)              AS PP_ROWS,
      (SELECT COUNT(DISTINCT ST_CD) FROM ${GLD}.MTF_IN_PLAN) AS STORES_DONE,
      (SELECT COUNT(*) FROM ${SLV}.SLV_TRF_STORE_MASTER
         WHERE STATUS IS NULL OR STATUS NOT IN ('CLOSED', 'INACTIVE')) AS TOTAL_STORES,
      (SELECT ${IST_TXT(UTC_TO_IST('MAX(CREATED_AT)'))} FROM ${GLD}.MTF_IN_PLAN) AS TRF_WRITTEN,
      (SELECT ${IST_TXT(UTC_TO_IST('MAX(CREATED_AT)'))} FROM ${GLD}.MTF_PP_PLAN) AS PP_WRITTEN`),
    lastRuns(),
  ]);
  res.json({
    trfRows: Number(row.TRF_ROWS) || 0,
    ppRows: Number(row.PP_ROWS) || 0,
    storesDone: Number(row.STORES_DONE) || 0,
    totalStores: Number(row.TOTAL_STORES) || 0,
    // Additive: the live SQL Server page has no equivalent and simply does not
    // send these, which is what the monitor strip keys off to stay hidden there.
    lastRun: runs,
    lastWritten: { trf: row.TRF_WRITTEN || null, pp: row.PP_WRITTEN || null },
  });
}));

/* ── GET /run-history?type=trf|pp|all&limit=10 — the monitor's detail view ──
   Deliberately a separate call from /live-status, which polls every 30s: the
   history is only read when someone opens the panel, so the poll stays one
   query. */
router.get('/run-history', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 50);
  const kind = String(req.query.type || 'all').toLowerCase();
  // 'sub' asks for the sub-level engine, optionally narrowed to one level. The
  // level is matched on the label rather than in SQL, for the same reason
  // lastSubRuns() splits it: one job can name several levels.
  const isSub = kind === 'sub';
  const level = String(req.query.level || '').trim().toUpperCase();
  const where = isSub
    ? `JOB_TYPE LIKE 'SUB_LEVEL%'`
    : `JOB_TYPE IN (${(JOB_TYPE_OF[kind] ? [JOB_TYPE_OF[kind]] : Object.values(JOB_TYPE_OF))
        .map(t => `'${t}'`).join(', ')})`;
  try {
    // A level filter throws away rows after the fact, so ask for more of them.
    const take = isSub && level ? Math.min(limit * 5, 60) : limit;
    const rows = await sf.query(
      `${JOB_SELECT} WHERE ${where} ORDER BY STARTED_AT DESC LIMIT ${take}`);
    let runs = rows.map(jobRow);
    if (isSub && level) {
      runs = runs.filter(r => String(r.type).replace(/^SUB_LEVEL\s*/i, '').split('+')
        .some(l => l.trim().toUpperCase() === level)).slice(0, limit);
    }
    res.json({ runs });
  } catch (err) {
    // No job table yet = nothing has ever run here. Not a server error.
    res.json({ runs: [], unavailable: err.message });
  }
}));

/* ── GET /contribution-status — row counts of every Contribution % input ─────
   { cont_seg: 12410, st_cont_seg: 98220, … } — the RDC-level and store-level
   Contribution % tables for each sub-level dimension, counted in parallel. The
   hub's Contribution % board pairs this with /last-load: the log says WHEN a file
   was last uploaded, the count says whether the table holds data NOW (a truncate
   leaves the log entry behind, and tables loaded before the log existed have rows
   but no entry). A table that does not exist counts as 0. */
router.get('/contribution-status', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const cnt = async (table) => {
    try { return Number(await sf.scalar(`SELECT COUNT(*) FROM ${SLV}.${table}`)); }
    catch { return 0; }
  };
  const jobs = [];
  for (const d of DIMS) {
    const k = d.toLowerCase();
    jobs.push(cnt(`SLV_MTF_CONT_${d}_W`).then(n => [`cont_${k}`, n]));
    jobs.push(cnt(`SLV_MTF_ST_CONT_${d}_W`).then(n => [`st_cont_${k}`, n]));
  }
  res.json(Object.fromEntries(await Promise.all(jobs)));
}));

/* ── GET /long/:table/cont-check — does every split add to 100%? ────────────
   { groups, off } for one Contribution % table: how many Store/RDC × Category
   [× Season] groups it holds, and how many miss 100% in some month. The
   uploader shows it as a badge and a one-click "show only these" filter. */
router.get('/long/:table/cont-check', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const c = cfg(req.params.table);
  const grp = contGroupCols(c);
  if (!grp) return res.status(400).json({ error: `Not a contribution table: ${req.params.table}` });
  const g = grp.map(x => sf.q(x)).join(', ');
  const rows = await sf.query(
    `SELECT COUNT(*) AS GROUPS, COUNT_IF(OFF) AS OFF, COUNT_IF(ZERO) AS ZERO FROM (
       SELECT ${g}, (${contOffHaving()}) AS OFF, (${contZeroHaving()}) AS ZERO
         FROM ${SLV}.${c.long.baseTable} GROUP BY ${g})`);
  const r = rows[0] || {};
  res.json({ groups: Number(r.GROUPS || 0), off: Number(r.OFF || 0), zero: Number(r.ZERO || 0),
             tolerance: CONT_TOL });
}));

/* ── GET /input-status-sub — per-dimension input row counts ───────────────── */
router.get('/input-status-sub', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const cnt = async (table) => {
    try { return Number(await sf.scalar(`SELECT COUNT(*) FROM ${SLV}.${table}`)); }
    catch { return 0; }
  };
  const out = { contribution: {}, subStoreStock: {}, subDcStock: {}, saleQty: {}, dispQty: {} };
  for (const d of DIMS) {
    out.contribution[d]  = await cnt(`SLV_MTF_CONT_${d}_W`);
    out.subStoreStock[d] = await cnt(`SLV_MTF_SUB_ST_STK_${d}`);
    out.subDcStock[d]    = await cnt(`SLV_MTF_SUB_DC_STK_${d}`);
    out.saleQty[d]       = await cnt(`SLV_MTF_REV_SALE_QTY_${d}_W`);
    out.dispQty[d]       = await cnt(`SLV_MTF_REV_DISP_QTY_${d}_W`);
  }
  res.json(out);
}));

router.get('/output-status-sublevel-by-level', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const safe = async (sql) => { try { return await sf.query(sql); } catch { return []; } };
  // Row count AND when those rows were written, in the one GROUP BY that was
  // already being run. The SUB-LEVEL engine stamps CREATED_AT with now_ist()
  // (algorithms/sub_level_plan_month.py), so it is ALREADY IST and must not be
  // converted again: doing so showed a run that wrote at 08:35 as 'data written
  // 14:05' (06-Nov-2026). The main plans differ - see the RUN MONITOR note.
  const countAndWritten = (table) => safe(
    `SELECT LEVEL, COUNT(*) AS CNT,
            ${IST_TXT('MAX(CREATED_AT)')} AS WRITTEN
       FROM ${GLD}.${table} GROUP BY LEVEL`);
  const [trfRows, ppRows, runs] = await Promise.all([
    countAndWritten('MTF_IN_PLAN_SUB'),
    countAndWritten('MTF_PP_PLAN_SUB'),
    lastSubRuns(),
  ]);
  const trf = {}, pp = {}, written = { trf: {}, pp: {} };
  trfRows.forEach(r => { trf[r.LEVEL] = Number(r.CNT); written.trf[r.LEVEL] = r.WRITTEN || null; });
  ppRows.forEach(r => { pp[r.LEVEL] = Number(r.CNT); written.pp[r.LEVEL] = r.WRITTEN || null; });
  res.json({ trf, pp, lastRun: runs, lastWritten: written });
}));

/* ============================================================================
   SUB-LEVEL PLAN OUTPUT — AKS_GOLD.MTF_IN_PLAN_SUB / MTF_PP_PLAN_SUB
   ========================================================================== */
function subLevelWhere(q, { store }) {
  const binds = { lvl: String(q.level || 'SEG').toUpperCase() };
  const wheres = ['LEVEL = @lvl'];
  const sc = sessionClause(q, binds); if (sc) wheres.push(sc);
  const mid = monthIdClause(q, binds); if (mid) wheres.push(mid);
  if (q.calYear)  { wheres.push('CAL_YEAR = @cy');  binds.cy = parseInt(q.calYear, 10); }
  if (q.calMonth) { wheres.push('CAL_MONTH = @cm'); binds.cm = parseInt(q.calMonth, 10); }
  if (store && q.stCd)   { wheres.push('ST_CD = @st');   binds.st = String(q.stCd); }
  if (!store && q.rdcCd) { wheres.push('RDC_CD = @rdc'); binds.rdc = String(q.rdcCd); }
  if (q.majCat)   { wheres.push('MAJ_CAT = @mc'); binds.mc = String(q.majCat); }
  colFilterClauses(q.colFilters, binds).forEach(x => wheres.push(x));
  return { where: 'WHERE ' + wheres.join(' AND '), binds };
}

/* WHAT THE SUB-LEVEL GRIDS SELECT.
   Until now this was a hand-kept subset of ~25 columns, and the two things that
   subset cost were the same two the MAJ CAT grid was fixed for: the STORE and
   PRODUCT hierarchies (a store's name / opening date / state / status, and the
   SEG > DIV > SUB DIV a category sits under) were simply not available, and
   half the algorithm columns were missing so a number could not be traced back
   to the step that produced it.

   Both grids now read `SELECT *` through the SAME enrichment the MAJ CAT plan
   uses (enrichedSrc above) — TRF at store grain takes the full join (store
   master + product master + density), PP at RDC grain takes the product-master
   half, because it has no ST_CD to join the other one on. The plan tables are
   NOT changed: these are joins, and the column chooser decides what a given
   user actually sees. MTF_IN_PLAN_SUB / MTF_PP_PLAN_SUB carry every algorithm
   column their MAJ CAT twins do, so there is nothing left to enumerate here. */
const SUB_ENRICH = { trf: 'store', pp: 'cat' };

/* The source a sub-level read or export runs against: the session snapshot when
   one is selected, wrapped in the store/category enrichment. Same shape as
   planSrc for the MAJ CAT plan, and for the same reason — wrapping (rather than
   qualifying every SELECT) keeps every WHERE, column filter, sort and DISTINCT
   below working on bare column names. */
const subSrc = (table, q, enrich) => enrichedSrc(srcTbl(table, q), enrich);

/* Does this request FILTER on a joined column? Only then does the row COUNT
   need the join. It matters here in a way it does not on the 2.3M-row MAJ CAT
   plan: SEG alone is tens of millions of rows, and paying for three hash joins
   on every page load just to reach the same COUNT(*) is a Snowflake bill for an
   answer the base table already has. The DATA query always reads the enriched
   source — that is 100 rows. */
const subCountSrc = (table, q, enrich) => {
  const joined = new Set((ENRICHED_COLS[enrich] || []).map(k => k.toUpperCase()));
  let cf = {};
  try { cf = q.colFilters ? JSON.parse(q.colFilters) : {}; } catch { cf = {}; }
  const needsJoin = Object.keys(cf || {}).some(k => joined.has(String(k).toUpperCase()));
  return needsJoin ? subSrc(table, q, enrich) : srcTbl(table, q);
};

function subPlanReader({ table, store, enrich, fallbackOrder }) {
  return asyncHandler(async (req, res) => {
    const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(500, parseInt(req.query.pageSize, 10) || 100);
    const { where, binds } = subLevelWhere(req.query, { store });
    // planOrderBy, not orderByClause: OP_DATE reaches the grid as DD-MON-YYYY
    // (enrichedSrc formats it), and sorting that as text sorts by day of month.
    const orderBy = planOrderBy(req.query.sortBy, req.query.sortDir, fallbackOrder);
    try {
      const T = subSrc(table, req.query, enrich);
      const cs = subCountSrc(table, req.query, enrich);
      const [total, totals] = await Promise.all([
        sf.scalar(`SELECT COUNT(*) FROM ${cs} ${where}`, binds).then(Number),
        wantTotals(req.query) ? sumRow(table, cs, where, binds) : Promise.resolve(undefined),
      ]);
      const rows = await sf.query(
        `SELECT * FROM ${T} ${where}
         ORDER BY ${orderBy} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, binds);
      res.json({ rows: ssnOutRows(rows), total, page, pageSize, ...(totals !== undefined ? { totals } : {}) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
}

router.get('/output-sublevel', requirePermission(PERM_VIEW), subPlanReader({
  table: 'MTF_IN_PLAN_SUB', store: true, enrich: SUB_ENRICH.trf,
  fallbackOrder: 'ST_CD, MONTH_ID, SUB_VALUE' }));
router.get('/output-sublevel-pp', requirePermission(PERM_PP), subPlanReader({
  table: 'MTF_PP_PLAN_SUB', store: false, enrich: SUB_ENRICH.pp,
  fallbackOrder: 'RDC_CD, MONTH_ID, SUB_VALUE' }));

async function distinctValuesSub(table, req, store, enrich) {
  const c = safeCol(req.query.col);
  if (!c) return [];
  const { where, binds } = subLevelWhere(req.query, { store });
  // Same TO_DATE read-back the MAJ CAT value-picker uses, over the ALIAS: a
  // formatted date sorts by day of the month as text, and SELECT DISTINCT will
  // only order by an expression built from its own select list.
  const ord = DISPLAY_DATE_COLS.has(c.toUpperCase()) ? `TO_DATE(V, 'DD-MON-YYYY')` : 'V';
  const rows = await sf.query(
    `SELECT DISTINCT ${sf.q(c)}::VARCHAR AS V FROM ${subSrc(table, req.query, enrich)}
     ${where} AND ${sf.q(c)} IS NOT NULL ORDER BY ${ord} LIMIT 2000`, binds);
  return rows.map(x => x.V);
}
router.get('/output-sublevel-distinct', requirePermission(PERM_VIEW), asyncHandler(async (req, res) =>
  res.json({ values: await distinctValuesSub('MTF_IN_PLAN_SUB', req, true, SUB_ENRICH.trf) })));
router.get('/output-sublevel-pp-distinct', requirePermission(PERM_PP), asyncHandler(async (req, res) =>
  res.json({ values: await distinctValuesSub('MTF_PP_PLAN_SUB', req, false, SUB_ENRICH.pp) })));

registerReset(router, {
  path: '/reset-sublevel',
  perm: requirePermission(PERM_VIEW),
  what: 'the monthly sub-level Transfer In and Purchase Plan output',
  rebuild: 'POST /execute-sublevel re-runs the Snowflake monthly sub-level compute.',
  targets: [
    { table: `${GLD}.MTF_IN_PLAN_SUB`, optional: true,
      scopeCols: ['LEVEL', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_ID', 'ST_CD', 'MAJ_CAT'] },
    { table: `${GLD}.MTF_PP_PLAN_SUB`, optional: true,
      scopeCols: ['LEVEL', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_ID', 'RDC_CD', 'MAJ_CAT'] },
  ],
});

/* Clear ONE level. Kept as its own route because the live page calls it with
   ?level=SEG, but the delete now needs the same confirmation payload, so it can
   no longer fire from a URL alone. */
router.delete('/reset-sublevel-level', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  if (!req.query.level) return res.status(400).json({ error: 'level is required' });
  const lvl = String(req.query.level).toUpperCase();
  const token = `${GLD}.MTF_IN_PLAN_SUB,${GLD}.MTF_PP_PLAN_SUB`;
  if (String((req.body || {}).confirm || '') !== token) {
    return res.status(400).json({
      error: `A level reset requires a confirmation payload: {"confirm":"${token}"}.`,
      refused: true, target: token, level: lvl,
      note: 'Destructive routes on the mirror are never fireable by URL alone.',
    });
  }
  await sf.batch([
    { sql: `DELETE FROM ${GLD}.MTF_IN_PLAN_SUB WHERE LEVEL = @l`, params: { l: lvl } },
    { sql: `DELETE FROM ${GLD}.MTF_PP_PLAN_SUB WHERE LEVEL = @l`, params: { l: lvl } },
  ]);
  res.json({ ok: true, level: lvl });
}));

/* ── SUB-LEVEL EXPORTS ──────────────────────────────────────────────────────
   Three things changed here, all of them so the file matches the screen:

   1. It reads through the SAME enrichment the grid does, so the store and
      product hierarchies (OP DATE / STATE / STATUS, SEG / DIV / SUB DIV and the
      two densities) are IN the workbook rather than grid-only.
   2. The column order is declared below instead of being whatever `SELECT *`
      happened to hand back, and `?cols=` overrides it with the order and
      visibility the user's own column chooser is showing — exportColsFor(), the
      same helper the MAJ CAT exports use.
   3. There is an XLSX route beside the CSV one, so a sub-level exports the same
      way the MAJ CAT plan does.

   No positional contract is being broken by (2): the old CSV emitted the
   table's physical column order, which no downstream workbook reads by number —
   unlike MTF_EXPORT_DB_ORDER, which is why THAT list is still frozen. */
const SUB_TRF_EXPORT_DB_ORDER = [
  'LEVEL', 'SUB_VALUE',
  'ST_CD', 'ST_NM', 'OP_DATE', 'STATE', 'STATUS', 'RDC_CD', 'RDC_NM',
  'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'AVG_DENSITY', 'ACC_DENSITY',
  'SSN', 'MONTH_ID', 'MN_ST_DT', 'MN_END_DT', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_NM',
  'COVER_DAY', 'BGT_DISP_CL_Q', 'BGT_DISP_OPT',
  'COVER_DAYS_CM1', 'COVER_DAYS_CM2', 'COVER_SALE_QTY',
  'BGT_ST_CL_MBQ', 'BGT_DISP_OPT_MBQ',
  'OP_STK', 'NT_ACT_Q', 'NET_BGT_CF',
  'CM_SALE_Q', 'CM1_SALE_Q', 'CM2_SALE_Q',
  'TRF_IN_STK_Q', 'TRF_IN_OPT_CNT', 'TRF_IN_OPT_MBQ', 'DC_MBQ',
  'BGT_CL_STK', 'BGT_NT_ACT_Q', 'NET_ST_CL_STK_Q',
  'ST_CL_EXCESS_Q', 'ST_CL_SHORT_Q',
  'CREATED_AT', 'CREATED_BY',
];
const SUB_PP_EXPORT_DB_ORDER = [
  'LEVEL', 'SUB_VALUE',
  'RDC_CD', 'RDC_NM', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT',
  'SSN', 'MONTH_ID', 'MN_ST_DT', 'MN_END_DT', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_NM',
  'DC_STK_Q', 'GRT_STK_Q', 'BIN_CAP_DC_TEAM', 'BIN_CAP',
  'BGT_DISP_CL_Q',
  'CM_SALE_Q', 'CM1_SALE_Q', 'CM2_SALE_Q', 'CM3_SALE_Q',
  'BGT_ST_OP_MBQ', 'NET_ST_OP_STK_Q', 'BGT_DC_OP_STK_Q', 'NT_ACT_Q', 'BGT_CF_STK_Q',
  'TTL_GRT_STK_Q', 'OP_GRT_STK_Q', 'NT_ACT_STK',
  'GRT_CONS_PCT', 'GRT_CONS_Q', 'PP_NET_BGT_CF_STK_Q',
  'CM_TRF_OUT_Q', 'CM+1_TRF_OUT_Q', 'TTL_TRF_OUT_Q',
  'BGT_ST_CL_MBQ', 'NET_BGT_ST_CL_STK_Q', 'NET_SSNL_CL_STK_Q',
  'BGT_DC_MBQ', 'BGT_DC_CL_MBQ', 'BGT_DC_CL_STK_Q', 'BGT_PUR_Q_INIT',
  'POS_PO_RAISED', 'NEG_PO_RAISED', 'BGT_CO_CL_STK_Q',
  'DC_STK_EXCESS_Q', 'DC_STK_SHORT_Q', 'ST_STK_EXCESS_Q', 'ST_STK_SHORT_Q',
  'CO_STK_EXCESS_Q', 'CO_STK_SHORT_Q',
  'DEL_PEND_Q', 'GRT_BIN_REQ',
  'CREATED_AT', 'CREATED_BY',
];
const SUB_TRF_EXPORT_COLS = SUB_TRF_EXPORT_DB_ORDER.map(db => ({ db, hdr: capHeader(TRF_HEADER_LABELS, db) }));
const SUB_PP_EXPORT_COLS  = SUB_PP_EXPORT_DB_ORDER.map(db => ({ db, hdr: capHeader(PP_HEADER_LABELS, db) }));

/* The SQL both sub-level exports run. The grid's column filters ride inside
   subLevelWhere() already, and they resolve here for the same reason they do on
   the PP side of the MAJ CAT export: the source is a derived table, so the bare
   column names colFilterClauses emits refer to its OUTPUT — the joined
   hierarchy columns included. */
function subExportQuery({ table, store, enrich, orderBy, exportCols }, q) {
  const level = String(q.level || 'SEG').toUpperCase();
  const { where, binds } = subLevelWhere({ ...q, level }, { store });
  const ob = exportSortClause(q, exportCols || []);   // the grid's sort, as above
  return { sql: `SELECT * FROM ${subSrc(table, q, enrich)} ${where} ORDER BY ${ob ? `${ob}, ` : ''}${orderBy}`, binds, level };
}

function subCsvExport(spec) {
  return asyncHandler(async (req, res) => {
    const { sql, binds, level } = subExportQuery(spec, req.query);
    const cols = exportColsFor(req.query.cols, spec.exportCols);
    let wrote = 0;
    await sf.stream(sql, binds, (row) => {
      if (!wrote) {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${spec.filePrefix}_${level}.csv"`);
        res.write(cols.map(c => csvCell(c.hdr)).join(',') + '\r\n');
      }
      res.write(cols.map(({ db }) => {
        const v = row[db];
        if (EXPORT_ISO_DATE_COLS.has(db)) return csvCell(fmtPlanDate(v));
        if (EXPORT_DATE_COLS.has(db)) return csvCell(fmtDate(v));
        return csvCell(db === 'SSN' ? ssnOut(v ?? '') : (v ?? ''));
      }).join(',') + '\r\n');
      wrote++;
    }, { warehouse: LOAD_WH });
    if (!wrote) return res.status(404).json({ error: 'No data to export' });
    res.end();
  });
}

/* XLSX has to buffer the whole result before it can write a workbook, which is
   why the CSV route stays: SEG across every store and month is tens of millions
   of rows, and the page's export guard (at least one filter) is what keeps this
   inside memory. buildXlsx hands anything over 50k rows to the worker thread. */
function subXlsxExport(spec) {
  return asyncHandler(async (req, res) => {
    const { sql, binds, level } = subExportQuery(spec, req.query);
    const cols = exportColsFor(req.query.cols, spec.exportCols);
    await streamTableXlsx(res, {
      sql, binds, streamOpts: { warehouse: LOAD_WH },
      headers: cols.map(c => c.hdr), mapRow: row => cols.map(({ db }) => planCell(row, db)),
      sheetName: `${spec.filePrefix}_${level}`,
      filename: `${spec.filePrefix}_${level}.xlsx`,
    });
  });
}

const SUB_TRF_EXPORT = {
  table: 'MTF_IN_PLAN_SUB', store: true, enrich: SUB_ENRICH.trf,
  orderBy: 'ST_CD, MONTH_ID, SUB_VALUE',
  exportCols: SUB_TRF_EXPORT_COLS, filePrefix: 'MTF_SUB_TRF',
};
const SUB_PP_EXPORT = {
  table: 'MTF_PP_PLAN_SUB', store: false, enrich: SUB_ENRICH.pp,
  orderBy: 'RDC_CD, MONTH_ID, SUB_VALUE',
  exportCols: SUB_PP_EXPORT_COLS, filePrefix: 'MTF_SUB_PP',
};

router.get('/export-sublevel-csv',     requirePermission(PERM_VIEW), subCsvExport(SUB_TRF_EXPORT));
router.get('/export-sublevel-pp-csv',  requirePermission(PERM_PP),   subCsvExport(SUB_PP_EXPORT));
router.get('/export-sublevel-xlsx',    requirePermission(PERM_VIEW), subXlsxExport(SUB_TRF_EXPORT));
router.get('/export-sublevel-pp-xlsx', requirePermission(PERM_PP),   subXlsxExport(SUB_PP_EXPORT));

/* ============================================================================
   COMPUTE — WIRED TO THE SNOWFLAKE ENGINES
   ----------------------------------------------------------------------------
   These used to 501 unless AKS_ML_ENGINE_URL was set, and that switch was a
   trap: ml-engine serves the ORIGINAL SQL Server engines at /compute/* and the
   Snowflake ports at /aks/compute/* ON THE SAME PORT AND PROCESS. Setting the
   variable to the obvious http://localhost:8188 would have pointed the monthly
   Execute button at DEMANFORCASTING and returned HTTP 200 -- the exact mistake
   measured in akash/salePlan.js and written up as build-status section 9.

   The /aks prefix is therefore appended by aksMlUrl() and re-asserted on the
   finished URL, so the '/compute/...' paths below CANNOT reach the MSSQL half.

   THE ENGINES THESE NOW REACH (read AKS_SILVER, write AKS_GOLD):
     /aks/compute/transfer-in-month    aks_transfer_in_month.py   -> MTF_IN_PLAN
     /aks/compute/purchase-plan-month  aks_purchase_plan_month.py -> MTF_PP_PLAN
     /aks/compute/sub-level-month      aks_sub_level_month_compute.py
   A full run is ASYNC on all three: they answer {ok, async:true, job_id} and the
   /execute-*-status routes poll the engine's own job table.

   NOTE what was already ported: /generate-seg-qty and the revised-display
   recompute, because that SQL lives in the route rather than in ml-engine.
   ========================================================================== */
const { aksMlPost, aksMlGet, aksMlUrl, aksMlBase } = require('./aksMlEngine');
const { postJson } = require('../../utils/mlHttp');

// The full-run engines answer {ok:true, async:true, job_id} and do the work in a
// subprocess / thread. /execute, /execute-pp and /execute-sublevel are defined
// below, next to the after-run queue (PENDING SAVES) they feed.
/* ── SUB-LEVEL GENERATE + SERVER-SIDE "SAVE SESSION AFTER" ──────────────────
   WHY THE SAVE MOVED HERE (06-Nov-2026). The session snapshot used to be taken
   by the BROWSER: the page polled the job, and only when it saw 'done' did it
   POST /save-session. Close the tab, reload, or let the laptop sleep during the
   7-minute run and the poll died with it - the plan was written, the session
   never was. Measured: SUB_LEVEL SEG job fcae1c5e finished 06-Nov 08:42 IST with
   no MTF_SAVE_LOG row and no /save-session request at all.

   Now the request is recorded in AKS_OPS.MTF_PENDING_SAVE the moment the job is
   queued, and THIS process saves it when the job row says 'done'. The table, not
   memory, is the source of truth, so a planning-service restart mid-run still
   saves on the next start. Polling only happens while something is pending - an
   idle server issues no Snowflake query for this. */
const PENDING_SAVE = `${OPS}.MTF_PENDING_SAVE`;
let pendingTableReady = false;
async function ensurePendingTable() {
  if (pendingTableReady) return;
  await sf.query(`
    CREATE TABLE IF NOT EXISTS ${PENDING_SAVE} (
      JOB_ID      VARCHAR(50)   NOT NULL,
      REQ_JSON    VARCHAR(4000) NOT NULL,
      USERNAME    VARCHAR(100),
      MAY_PP      BOOLEAN,
      STATUS      VARCHAR(20)   NOT NULL DEFAULT 'pending',
      SESSION_IDS VARCHAR(500),
      MSG         VARCHAR(4000),
      CREATED_AT  TIMESTAMP_NTZ DEFAULT CURRENT_TIMESTAMP()::TIMESTAMP_NTZ,
      UPDATED_AT  TIMESTAMP_NTZ DEFAULT CURRENT_TIMESTAMP()::TIMESTAMP_NTZ
    )`);
  pendingTableReady = true;
}

let pendingTimer = null;
let pendingBusy = false;
function schedulePendingSaves(ms = 20_000) {
  if (pendingTimer) return;
  pendingTimer = setTimeout(() => { pendingTimer = null; runPendingSaves(); }, ms);
  if (pendingTimer.unref) pendingTimer.unref();
}

async function setPending(jobId, status, extra = {}) {
  await sf.query(`
    UPDATE ${PENDING_SAVE}
       SET STATUS = @st, SESSION_IDS = @sids, MSG = @msg,
           UPDATED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ
     WHERE JOB_ID = @jid AND STATUS = 'pending'`,
  { st: status, sids: extra.sessionIds || null,
    msg: extra.msg ? String(extra.msg).slice(0, 4000) : null, jid: jobId });
}

/* One queued after-run step per row. REQ_JSON.kind says what to do once the
   job (JOB_ID) finishes:
     SUB   sub-level Generate         -> save one session per level
     MAIN  MAJ CAT TRF IN full run    -> start the Purchase Plan (if "Also run
           Purchase Plan after"), wait for it, then save (if "Save session after")
     PP    standalone Purchase Plan   -> save the PP session
   MAIN used to be driven entirely by the browser: closing the tab mid-TRF lost
   the purchase run itself, not just the session. */
const sumRows = (out) => (out.saved || []).reduce((a, x) => a + (x.rows || 0), 0);

async function updatePendingReq(jobId, body, msg) {
  await sf.query(`
    UPDATE ${PENDING_SAVE} SET REQ_JSON = @rj, MSG = @msg,
           UPDATED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ
     WHERE JOB_ID = @jid AND STATUS = 'pending'`,
  { rj: JSON.stringify(body), msg, jid: jobId });
}

/* Returns true when the row is still pending (waiting on a job). */
async function stepMain(r, body, user) {
  if (body.alsoRunPP && !body.ppJobId) {
    const url = aksMlUrl('/compute/purchase-plan-month');
    let d;
    try {
      const pr = await postJson(url, {
        ...(body.pp || {}), async_job: true, createdBy: r.USERNAME || 'system',
      }, { totalMs: 60_000 });
      try { d = pr.json(); } catch { d = { error: String(pr.text()).slice(0, 500) }; }
      if (!pr.ok) d = { ok: false, error: d.error || `HTTP ${pr.status}` };
    } catch (e) {
      return true;                               // ml-engine down: try again next sweep
    }
    if (d.ok === false || !d.job_id) {
      await setPending(r.JOB_ID, 'error', { msg: `Purchase Plan did not start: ${d.error || 'no job id'}` });
      return false;
    }
    body.ppJobId = d.job_id;
    await updatePendingReq(r.JOB_ID, body, 'purchase plan running');
    console.log(`[pending-save] TRF ${r.JOB_ID} done -> purchase plan job ${d.job_id}`);
    return true;
  }
  if (body.ppJobId) {
    const pj = await sf.queryOne(
      `SELECT STATUS, ERROR_MSG FROM ${JOBS_TBL} WHERE JOB_ID = @j`, { j: body.ppJobId });
    const ps = String((pj && pj.STATUS) || '').toLowerCase();
    if (!ps || ps === 'running' || ps === 'paused') return true;
    if (ps !== 'done') {
      await setPending(r.JOB_ID, 'error',
        { msg: `Purchase Plan ${ps}${pj.ERROR_MSG ? `: ${pj.ERROR_MSG}` : ''}` });
      return false;
    }
  }
  if (!body.saveSession) {
    await setPending(r.JOB_ID, 'done',
      { msg: body.alsoRunPP ? 'TRF IN + Purchase Plan done' : 'TRF IN done' });
    return false;
  }
  const out = await saveSessionCore({ user, body: { type: body.alsoRunPP ? 'BOTH' : 'TRF', scope: body.scope } });
  await setPending(r.JOB_ID, 'saved', { sessionIds: out.sessionId, msg: `${sumRows(out)} rows` });
  console.log(`[pending-save] TRF ${r.JOB_ID} saved as ${out.sessionId}`);
  return false;
}

async function runPendingSaves() {
  if (pendingBusy) return;
  pendingBusy = true;
  let stillPending = 0;
  try {
    await ensurePendingTable();
    const rows = await sf.query(`
      SELECT p.JOB_ID, p.REQ_JSON, p.USERNAME, p.MAY_PP, j.STATUS AS JOB_STATUS, j.ERROR_MSG
        FROM ${PENDING_SAVE} p
        LEFT JOIN ${JOBS_TBL} j ON j.JOB_ID = p.JOB_ID
       WHERE p.STATUS = 'pending'`);
    for (const r of rows) {
      const js = String(r.JOB_STATUS || '').toLowerCase();
      if (js === 'running' || js === 'paused' || js === '') { stillPending++; continue; }
      if (js !== 'done') {
        await setPending(r.JOB_ID, 'skipped',
          { msg: `job ${js}${r.ERROR_MSG ? `: ${r.ERROR_MSG}` : ''}` });
        continue;
      }
      let body;
      try { body = JSON.parse(r.REQ_JSON); } catch { body = null; }
      if (!body) { await setPending(r.JOB_ID, 'error', { msg: 'unreadable request' }); continue; }
      const user = { username: r.USERNAME, permissions: r.MAY_PP ? [PERM_PP] : [] };
      const ids = []; let total = 0;
      try {
        if (body.kind === 'MAIN') {
          if (await stepMain(r, body, user)) stillPending++;
          continue;
        }
        if (body.kind === 'PP') {
          const out = await saveSessionCore({ user, body: { type: 'PP', scope: body.scope } });
          await setPending(r.JOB_ID, 'saved', { sessionIds: out.sessionId, msg: `${sumRows(out)} rows` });
          continue;
        }
        for (const lv of body.levels || []) {         // SUB (rows queued before 'kind' existed too)
          const out = await saveSessionCore({ user, body: {
            type: body.alsoRunPP ? 'BOTH' : 'TRF_SUB',
            scope: { ...body.scope, level: lv },
          } });
          ids.push(out.sessionId);
          total += sumRows(out);
        }
        await setPending(r.JOB_ID, 'saved', { sessionIds: ids.join(','), msg: `${total} rows` });
        console.log(`[pending-save] job ${r.JOB_ID} saved as ${ids.join(',')} (${total} rows)`);
      } catch (e) {
        console.error(`[pending-save] job ${r.JOB_ID} failed:`, e.message);
        await setPending(r.JOB_ID, 'error', { sessionIds: ids.join(',') || null, msg: e.message });
      }
    }
  } catch (e) {
    console.error('[pending-save] sweep failed:', e.message);
    stillPending = 1;                  // retry later rather than drop a queued step
  } finally {
    pendingBusy = false;
  }
  if (stillPending) schedulePendingSaves();
}

/* Record an after-run step for a job. Never fails the run: on error the caller
   is told (so the page can fall back to doing it itself). */
async function queueAfterRun(req, jobId, body) {
  await ensurePendingTable();
  await sf.query(`
    INSERT INTO ${PENDING_SAVE} (JOB_ID, REQ_JSON, USERNAME, MAY_PP)
    SELECT @jid, @rj, @u, @pp`, {
    jid: jobId, rj: JSON.stringify(body), u: (req.user && req.user.username) || 'system',
    pp: !!(req.user && req.user.permissions && req.user.permissions.includes(PERM_PP)),
  });
  schedulePendingSaves();
}

/* POST to an engine, parse JSON. Returns [status, data] or sends the 502 itself. */
async function enginePost(res, path, body, totalMs) {
  const url = aksMlUrl(path);
  let r;
  try {
    r = await postJson(url, body, { totalMs });
  } catch (e) {
    res.status(502).json({ error: `ml-engine unreachable at ${url}`, detail: e.message, engine: 'snowflake' });
    return null;
  }
  let data;
  try { data = r.json(); } catch { data = { error: String(r.text()).slice(0, 4000) }; }
  return { ok: r.ok, status: r.status, data };
}

/* POST /execute — MAJ CAT TRF IN. A full run is async; with `chain` set the
   server takes over "Also run Purchase Plan after" and "Save session after". */
router.post('/execute', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const body = req.body || {};
  if (!body.startMonthId || !body.endMonthId) {
    return res.status(400).json({ error: 'startMonthId and endMonthId are required' });
  }
  const { chain, ...engineBody } = body;
  const user = (req.user && req.user.username) || 'system';
  const out = await enginePost(res, '/compute/transfer-in-month',
    { ...engineBody, createdBy: engineBody.createdBy || user }, 600_000);
  if (!out) return undefined;
  const { data } = out;
  if (!out.ok) return res.status(out.status || 500).json(data);

  if (chain && (chain.alsoRunPP || chain.saveSession) && data && data.async && data.job_id) {
    const mayPp = !!(req.user && req.user.permissions && req.user.permissions.includes(PERM_PP));
    try {
      await queueAfterRun(req, data.job_id, {
        kind: 'MAIN',
        alsoRunPP: !!chain.alsoRunPP && mayPp,
        pp: chain.pp || { startMonthId: engineBody.startMonthId, endMonthId: engineBody.endMonthId },
        saveSession: !!chain.saveSession,
        scope: chain.saveScope || { startMonthId: engineBody.startMonthId, endMonthId: engineBody.endMonthId },
      });
      data.chainQueued = true;
      if (chain.alsoRunPP && !mayPp) data.chainWarning = 'no Purchase Plan permission — TRF IN only';
    } catch (e) {
      console.error('[pending-save] could not queue MAIN:', e.message);
      data.chainQueued = false;
      data.chainQueueError = e.message;
    }
  }
  return res.json(data);
}));

/* POST /execute-pp — Purchase Plan. When async with saveSession, the server saves. */
router.post('/execute-pp', requirePermission(PERM_PP), asyncHandler(async (req, res) => {
  const body = req.body || {};
  if (!body.startMonthId || !body.endMonthId) {
    return res.status(400).json({ error: 'startMonthId and endMonthId are required' });
  }
  const { saveSession, saveScope, ...engineBody } = body;
  const user = (req.user && req.user.username) || 'system';
  const out = await enginePost(res, '/compute/purchase-plan-month',
    { ...engineBody, createdBy: engineBody.createdBy || user }, 600_000);
  if (!out) return undefined;
  const { data } = out;
  if (!out.ok) return res.status(out.status || 500).json(data);
  if (saveSession && data && data.async && data.job_id) {
    try {
      await queueAfterRun(req, data.job_id, { kind: 'PP', scope: saveScope || {
        startMonthId: engineBody.startMonthId, endMonthId: engineBody.endMonthId } });
      data.saveQueued = true;
    } catch (e) {
      console.error('[pending-save] could not queue PP:', e.message);
      data.saveQueued = false;
      data.saveQueueError = e.message;
    }
  }
  return res.json(data);
}));

/* POST /execute-control/:jobId { action } — pause / resume / cancel a full TRF IN run. */
router.post('/execute-control/:jobId', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const action = String((req.body && req.body.action) || '').toLowerCase();
  if (!['pause', 'resume', 'cancel'].includes(action)) {
    return res.status(400).json({ error: 'action must be pause, resume or cancel' });
  }
  if (action === 'cancel') schedulePendingSaves(5_000);
  return aksMlPost(res,
    `/compute/transfer-in-month/control/${encodeURIComponent(req.params.jobId)}`,
    { action }, { timeoutMs: 30_000 });
}));

// Startup recovery: one look shortly after boot, for saves queued before a restart.
{ const t = setTimeout(() => { runPendingSaves(); }, 30_000); if (t.unref) t.unref(); }

// Purchase ALWAYS runs after the sub-level TRF (user, 06-Nov-2026): forced here, so
// no caller can leave MTF_PP_PLAN_SUB stale against a fresh MTF_IN_PLAN_SUB.
/* VND is BACK on Transfer In & Purchase (user, 10-Nov-2026) as a PURCHASE-ONLY level:
   ml-engine splits the MAJ CAT purchase plan by the national (CO) vendor mix in one
   set-based statement (CONT_SPLIT_LEVELS in aks_sub_level_month_compute.py), so the
   8.2M-row transfer-in that died of MemoryError never runs. Colour is now purchase-only
   the same way (user, 10-Nov-2026). Nothing is disabled here any more; the set stays as the one switch. */
const SUB_DISABLED_LEVELS = new Set([]);
router.post('/execute-sublevel', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const body = req.body || {};
  if (!body.startMonthId || !body.endMonthId) {
    return res.status(400).json({ error: 'startMonthId and endMonthId are required' });
  }
  const { saveSession, saveScope, ...rest } = body;
  /* Vendor (VND) is removed from TRF & Purchase (user, 06-Nov-2026): every full
     run died of MemoryError on its 8.2M-row inputs. Dropped from a mixed request,
     refused outright when it is the only level. ml-engine enforces the same
     (DISABLED_LEVELS), so an engine called directly cannot run it either. */
  if (Array.isArray(rest.levels)) {
    const kept = rest.levels.filter(l => !SUB_DISABLED_LEVELS.has(String(l).toUpperCase()));
    if (!kept.length) {
      return res.status(400).json({
        error: 'The selected sub-level is disabled for Transfer In & Purchase plans' });
    }
    rest.levels = kept;
  }
  const engineBody = { ...rest, alsoRunPP: true };
  const user = (req.user && req.user.username) || 'system';
  const url = aksMlUrl('/compute/sub-level-month');
  let r;
  try {
    r = await postJson(url, { ...engineBody, createdBy: engineBody.createdBy || user },
      { totalMs: 600_000 });
  } catch (e) {
    return res.status(502).json({
      error: `ml-engine unreachable at ${url}`, detail: e.message, engine: 'snowflake' });
  }
  let data;
  try { data = r.json(); } catch { data = { error: String(r.text()).slice(0, 4000) }; }
  if (!r.ok) return res.status(r.status || 500).json(data);

  if (saveSession && data && data.async && data.job_id) {
    try {
      await ensurePendingTable();
      const reqJson = JSON.stringify({
        levels: engineBody.levels || [],
        alsoRunPP: engineBody.alsoRunPP !== false,
        scope: saveScope || {
          startMonthId: engineBody.startMonthId, endMonthId: engineBody.endMonthId,
          stCds: engineBody.stCd ? [engineBody.stCd] : null,
          majCats: engineBody.majCat ? [engineBody.majCat] : null,
        },
      });
      await sf.query(`
        INSERT INTO ${PENDING_SAVE} (JOB_ID, REQ_JSON, USERNAME, MAY_PP)
        SELECT @jid, @rj, @u, @pp`, {
        jid: data.job_id, rj: reqJson, u: user,
        pp: !!(req.user && req.user.permissions && req.user.permissions.includes(PERM_PP)),
      });
      data.saveQueued = true;
      schedulePendingSaves();
    } catch (e) {
      // The run is already going; tell the page so it can fall back to saving itself.
      console.error('[pending-save] could not queue:', e.message);
      data.saveQueued = false;
      data.saveQueueError = e.message;
    }
  }
  return res.json(data);
}));

/* GET /pending-save/:jobId — has the server saved this run's session yet? */
router.get('/pending-save/:jobId', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  await ensurePendingTable();
  const row = await sf.queryOne(`
    SELECT STATUS, SESSION_IDS, MSG, REQ_JSON FROM ${PENDING_SAVE} WHERE JOB_ID = @jid`,
  { jid: req.params.jobId });
  if (!row) return res.status(404).json({ error: 'no queued save for this job' });
  if (row.STATUS === 'pending') schedulePendingSaves(3_000);
  let ppJobId = null;
  try { ppJobId = JSON.parse(row.REQ_JSON).ppJobId || null; } catch { /* old row */ }
  res.json({ status: row.STATUS, sessionIds: row.SESSION_IDS, msg: row.MSG, ppJobId });
}));

/* POST /execute-sublevel-control/:jobId { action: pause | resume | cancel }
   Pause / resume / cancel a running sub-level job. The engine only stops at SAFE
   points (never between the scoped DELETE and the reload of a level), so a
   cancel can never leave a level half-written. */
router.post('/execute-sublevel-control/:jobId', requirePermission(PERM_VIEW),
  asyncHandler(async (req, res) => {
    const action = String((req.body && req.body.action) || '').toLowerCase();
    if (!['pause', 'resume', 'cancel'].includes(action)) {
      return res.status(400).json({ error: 'action must be pause, resume or cancel' });
    }
    if (action === 'cancel') schedulePendingSaves(5_000);   // its queued save becomes 'skipped'
    return aksMlPost(res,
      `/compute/sub-level-month/control/${encodeURIComponent(req.params.jobId)}`,
      { action }, { timeoutMs: 30_000 });
  }));

for (const [route, mlPath, perm] of [
  ['/execute-status/:jobId', '/compute/transfer-in-month/status/:jobId', PERM_VIEW],
  ['/execute-sublevel-status/:jobId', '/compute/sub-level-month/status/:jobId', PERM_VIEW],
  ['/execute-pp-status/:jobId', '/compute/purchase-plan-month/status/:jobId', PERM_PP],
]) {
  router.get(route, requirePermission(perm), asyncHandler(async (req, res) =>
    aksMlGet(res, mlPath.replace(':jobId', encodeURIComponent(req.params.jobId)),
      { timeoutMs: 15_000 })));
}

/* GET /execute-engine -- additive; names the engine without running it. */
router.get('/execute-engine', requirePermission(PERM_VIEW), (req, res) => {
  res.json({
    engine: 'snowflake', target: 'V2RETAIL AKS_SILVER -> AKS_GOLD',
    base: aksMlBase(),
    routes: {
      execute: aksMlUrl('/compute/transfer-in-month'),
      executePp: aksMlUrl('/compute/purchase-plan-month'),
      executeSublevel: aksMlUrl('/compute/sub-level-month'),
    },
  });
});

/* GET /table-list — every monthly target, its shape and its row count.
   Additive; the fastest way to see all 58 configs at once. */
router.get('/table-list', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  /* Every Silver object that exists, in ONE catalogue read. Per-table existence
     probes would be 58 extra round-trips — measured at 7.5s -> 66.5s for this
     endpoint, so the set is built once and the loop only counts rows. */
  const present = new Set((await sf.query(
    `SELECT TABLE_NAME FROM ${sf.CFG.database}.INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = 'AKS_SILVER'`).catch(() => [])).map(r => r.TABLE_NAME));

  const out = [];
  for (const slug of Object.keys(TABLE_CFG)) {
    const c = cfg(slug);
    const counted = c.long ? c.long.baseTable : c.spec.silver;
    /* `rowCount` unchanged (number, or null when unreadable). `status` is ADDED:
       a null could not tell "no such object" from "the count failed", and a 0
       could not tell either from "exists, pending upload". Only one of those
       three is a DDL gap, so they are named separately. Existence is read from
       the catalogue rather than inferred from a thrown COUNT(*). */
    let rowCount = null;
    let status = 'missing';
    if (present.has(counted)) {
      try {
        rowCount = Number(await sf.scalar(`SELECT COUNT(*) FROM ${SLV}.${counted}`));
        status = rowCount > 0 ? 'populated' : 'empty';
      } catch { status = 'unreadable'; }
    }
    out.push({
      key: slug, logical: c.logical, read: `AKS_SILVER.${c.dbTable}`,
      base: `AKS_SILVER.${counted}`, mode: c.spec.mode, key_cols: c.spec.key,
      wide: !!c.storeWide, generated: !!c.output, rowCount, status,
    });
  }
  res.json({ count: out.length, dimensions: DIMS, tables: out });
}));

/* ============================================================================
   DYNAMIC GRID — the monthly plan at ST_CD × MAJ_CAT × <any product-master column>
   ----------------------------------------------------------------------------
   Engine: ml-engine/app/routes/aks_dyn_grid_month.py    DDL: db-scripts/344
   Tables: AKS_GOLD.MTF_IN_PLAN_DYN / MTF_PP_PLAN_DYN
           AKS_SILVER.SLV_MTF_DYN_CONT   (the derived mix, for audit)

   WHY THIS IS NOT JUST ANOTHER `level` ON THE SUB-LEVEL ROUTES ABOVE
   The eight fixed sub-levels are addressed by a short LEVEL code from a closed
   list, and every one of their routes defaults `level` to 'SEG' when the
   parameter is missing or unknown. That default is defensible there — an
   unknown level can only be a typo for one of eight — and would be actively
   dangerous here: this tab addresses 108 dimensions BY PRODUCT-MASTER COLUMN
   NAME, and silently answering with M_MACRO_MVGR's plan because someone sent
   'M_MAKRO_MVGR' is exactly the wrong-but-plausible grid this module keeps
   being bitten by. `dimCol` is therefore REQUIRED on every route below, and an
   unknown one is a 400 that lists what is available.

   THE COLUMN LISTS ARE THE SUB-LEVEL ONES PLUS PROVENANCE. Same measures, same
   labels (so a column means the same thing in both exports), with DIM_COL where
   the sub-level tables carry LEVEL, and the CONT_* columns appended: the mix
   percentage, which tier it came from, and the history window it was measured
   over. A reader who cannot see those cannot tell a mix measured on the store's
   own sale from one inherited nationally, and those are very different numbers
   to plan against.
   ========================================================================== */
const DYN_TRF_SEL = ['DIM_COL', 'SUB_VALUE', 'ST_CD', 'ST_NM', 'RDC_CD', 'MAJ_CAT', 'SSN',
  'MONTH_ID', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_NM', 'COVER_DAY', 'BGT_DISP_CL_Q',
  'COVER_SALE_QTY', 'BGT_ST_CL_MBQ', 'OP_STK', 'NET_BGT_CF', 'CM_SALE_Q', 'CM1_SALE_Q',
  'CM2_SALE_Q', 'TRF_IN_STK_Q', 'DC_MBQ', 'BGT_CL_STK', 'NET_ST_CL_STK_Q',
  'ST_CL_EXCESS_Q', 'ST_CL_SHORT_Q', 'CONT_PCT', 'CONT_SOURCE'];

const DYN_PP_SEL = ['DIM_COL', 'SUB_VALUE', 'RDC_CD', 'RDC_NM', 'MAJ_CAT', 'SSN', 'MONTH_ID',
  'CAL_YEAR', 'CAL_MONTH', 'MONTH_NM', 'DC_STK_Q', 'GRT_STK_Q', 'BGT_DISP_CL_Q', 'CM_SALE_Q',
  'CM1_SALE_Q', 'CM2_SALE_Q', 'CM3_SALE_Q', 'TTL_TRF_OUT_Q', 'GRT_CONS_Q',
  'PP_NET_BGT_CF_STK_Q', 'BGT_DC_MBQ', 'BGT_DC_CL_MBQ', 'BGT_DC_CL_STK_Q', 'BGT_PUR_Q_INIT',
  'POS_PO_RAISED', 'DC_STK_EXCESS_Q', 'DC_STK_SHORT_Q'];

const DYN_HEADER_EXTRA = {
  DIM_COL: 'Dimension', SUB_VALUE: 'Value', CONT_PCT: 'Cont %', CONT_SOURCE: 'Mix From',
  CONT_BASIS: 'Mix Basis', CONT_FROM: 'History From', CONT_TO: 'History To',
};
const DYN_TRF_LABELS = { ...TRF_HEADER_LABELS, ...DYN_HEADER_EXTRA };
const DYN_PP_LABELS  = { ...PP_HEADER_LABELS,  ...DYN_HEADER_EXTRA };

/* The dimension catalogue, cached.

   It is derived inside ml-engine from the product master's own column map, so
   it changes only when a column is added there — re-asking on every keystroke
   of the picker would be a network round trip for a constant. Five minutes is
   short enough that a newly exposed column appears without a restart.

   A failed refresh KEEPS THE LAST GOOD ANSWER rather than emptying the cache:
   ml-engine being down must not turn every dimCol into "unknown dimension" and
   make the read routes reject valid requests. */
let dynDimCache = { at: 0, codes: null, dims: null };
const DYN_DIM_TTL_MS = 5 * 60 * 1000;

async function dynDimSet() {
  if (dynDimCache.codes && Date.now() - dynDimCache.at < DYN_DIM_TTL_MS) return dynDimCache;
  try {
    const r = await fetch(aksMlUrl('/compute/dyn-grid/dims'),
      { signal: AbortSignal.timeout(20_000) });
    const j = await r.json();
    const dims = (j && j.dims) || [];
    if (dims.length) {
      dynDimCache = { at: Date.now(), dims, codes: new Set(dims.map(d => d.code)) };
    }
  } catch (e) {
    console.warn('[aks-mtf-dyn] dimension catalogue refresh failed:', e.message);
  }
  return dynDimCache;
}

/**
 * `dimCol`, validated. Returns the upper-cased code, or null having already
 * sent the 400 — callers do `if (!dimCol) return;`.
 *
 * Validated against the ENGINE'S catalogue, not a copy kept here: two lists of
 * 108 column names would drift, and the one that matters is the list the SQL is
 * actually built from. When the catalogue is unavailable the shape check still
 * applies, so a read is never blocked by ml-engine being down — the value goes
 * into a bind, never into SQL text, so an unrecognised one can only return
 * nothing.
 */
async function dynDimOf(req, res) {
  const raw = String((req.query && req.query.dimCol) || (req.body && req.body.dimCol) || '')
    .trim().toUpperCase();
  if (!raw) {
    res.status(400).json({
      error: 'dimCol is required — the product-master column to plan by, e.g. M_MACRO_MVGR. '
           + 'GET /dyn-dims lists the ones this tab can use.',
    });
    return null;
  }
  if (!/^[A-Za-z0-9_]+$/.test(raw)) {
    res.status(400).json({ error: `dimCol "${raw}" is not a column name.` });
    return null;
  }
  const cat = await dynDimSet();
  if (cat.codes && !cat.codes.has(raw)) {
    res.status(400).json({
      error: `Unknown dimension "${raw}" — it is not a product-master column this tab can plan by.`,
      available: [...cat.codes].sort(),
    });
    return null;
  }
  return raw;
}

function dynWhere(q, dimCol, { store }) {
  const binds = { dim: dimCol };
  const wheres = ['DIM_COL = @dim'];
  const mid = monthIdClause(q, binds); if (mid) wheres.push(mid);
  const yr = numInClause('CAL_YEAR', q.calYear, binds, 'y'); if (yr) wheres.push(yr);
  const mn = numInClause('CAL_MONTH', q.calMonth || q.months, binds, 'm'); if (mn) wheres.push(mn);
  if (store) { const st = inClause('ST_CD', q.stCd, binds, 's'); if (st) wheres.push(st); }
  const rd = inClause('RDC_CD', q.rdcCd, binds, 'r');       if (rd) wheres.push(rd);
  const ct = inClause('MAJ_CAT', q.majCat, binds, 'c');     if (ct) wheres.push(ct);
  const sv = inClause('SUB_VALUE', q.subValue, binds, 'v'); if (sv) wheres.push(sv);
  if (q.contSource) { wheres.push('CONT_SOURCE = @cs'); binds.cs = String(q.contSource); }
  colFilterClauses(q.colFilters, binds).forEach(x => wheres.push(x));
  return { where: 'WHERE ' + wheres.join(' AND '), binds };
}

function dynPlanReader({ table, cols, store, fallbackOrder }) {
  return asyncHandler(async (req, res) => {
    const dimCol = await dynDimOf(req, res);
    if (!dimCol) return;
    const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(500, parseInt(req.query.pageSize, 10) || 100);
    const { where, binds } = dynWhere(req.query, dimCol, { store });
    const orderBy = orderByClause(req.query.sortBy, req.query.sortDir, fallbackOrder);
    const T = `${GLD}.${table}`;
    const total = Number(await sf.scalar(`SELECT COUNT(*) FROM ${T} ${where}`, binds));
    const rows = await sf.query(
      `SELECT ${cols.map(sf.q).join(', ')} FROM ${T} ${where}
        ORDER BY ${orderBy} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, binds);
    res.json({ rows: ssnOutRows(rows), total, page, pageSize, dimCol });
  });
}

router.get('/output-dyn', requirePermission(PERM_VIEW), dynPlanReader({
  table: 'MTF_IN_PLAN_DYN', cols: DYN_TRF_SEL, store: true,
  fallbackOrder: 'ST_CD, MONTH_ID, SUB_VALUE' }));
router.get('/output-dyn-pp', requirePermission(PERM_PP), dynPlanReader({
  table: 'MTF_PP_PLAN_DYN', cols: DYN_PP_SEL, store: false,
  fallbackOrder: 'RDC_CD, MONTH_ID, SUB_VALUE' }));

/* Distinct values for one column, inside the current filters — what the grid's
   Excel-style header menus read. Bounded at 2000: SUB_VALUE on COLOR is a
   five-figure list, and a dropdown is not how anyone should explore that. */
function dynDistinct(table, store) {
  return asyncHandler(async (req, res) => {
    const dimCol = await dynDimOf(req, res);
    if (!dimCol) return;
    const c = safeCol(req.query.col);
    if (!c) return res.status(400).json({ error: 'col is required' });
    const cols = store ? DYN_TRF_SEL : DYN_PP_SEL;
    if (!cols.includes(c)) {
      /* The defect that used to surface as a 500 on /output-pp-distinct?col=ST_CD:
         a column the table does not have never compiled, so a bad request wore a
         server error's clothes. Named here instead. */
      return res.status(400).json({
        error: `${table} has no column "${c}".`
             + (store ? '' : ' The purchase plan is DC-grain and has no ST_CD.'),
        columns: cols,
      });
    }
    const { where, binds } = dynWhere(req.query, dimCol, { store });
    const rows = await sf.query(
      `SELECT DISTINCT ${sf.q(c)}::VARCHAR AS V FROM ${GLD}.${table}
        ${where} AND ${sf.q(c)} IS NOT NULL ORDER BY V LIMIT 2000`, binds);
    res.json({ values: rows.map(x => x.V) });
  });
}
router.get('/output-dyn-distinct',    requirePermission(PERM_VIEW), dynDistinct('MTF_IN_PLAN_DYN', true));
router.get('/output-dyn-pp-distinct', requirePermission(PERM_PP),   dynDistinct('MTF_PP_PLAN_DYN', false));

/* Every filter chip the page needs, for THIS dimension, in one request.

   Scoped to the dimension on purpose: offering the store list of a dimension
   that has not been computed would let someone filter their way to a guaranteed
   empty grid and read it as "this store has no plan". */
router.get('/output-dyn-filters', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const dimCol = await dynDimOf(req, res);
  if (!dimCol) return;
  const pp = String(req.query.side || 'trf').toLowerCase() === 'pp';
  const T = `${GLD}.${pp ? 'MTF_PP_PLAN_DYN' : 'MTF_IN_PLAN_DYN'}`;
  const one = async (col) => {
    const rows = await sf.query(
      `SELECT DISTINCT ${sf.q(col)} AS V FROM ${T}
        WHERE DIM_COL = @dim AND ${sf.q(col)} IS NOT NULL ORDER BY V LIMIT 5000`,
      { dim: dimCol });
    return rows.map(r => r.V);
  };
  const [calYears, calMonths, monthIds, rdcs, majCats, subValues] = await Promise.all([
    one('CAL_YEAR'), one('CAL_MONTH'), one('MONTH_ID'),
    one('RDC_CD'), one('MAJ_CAT'), one('SUB_VALUE'),
  ]);
  const stores = pp ? [] : await one('ST_CD');
  res.json({ dimCol, calYears, calMonths, monthIds, stores, rdcs, majCats, subValues });
}));

/* Which dimensions have a plan behind them, how wide, and when it was written.

   Read from the OUTPUT tables rather than from a registry. A registry would
   list dimensions that are merely AVAILABLE — all 108 of them — and this panel
   answers the other question: which ones have actually been computed.

   CREATED_AT is written by the engine as datetime.utcnow(), so it is UTC in an
   NTZ column and is converted to IST here — the same treatment every other
   CREATED_AT in this file gets, and the reason a 16:05 IST run does not display
   as 10:35. */
router.get('/output-status-dyn', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const safe = async (sql) => { try { return await sf.query(sql); } catch { return []; } };
  const per = (table) => safe(
    `SELECT DIM_COL, COUNT(*) AS CNT, COUNT(DISTINCT SUB_VALUE) AS VALS,
            MIN(MONTH_ID) AS FROM_MONTH, MAX(MONTH_ID) AS TO_MONTH,
            MAX(CONT_BASIS) AS BASIS, MAX(CONT_FROM) AS CONT_FROM, MAX(CONT_TO) AS CONT_TO,
            ${IST_TXT(UTC_TO_IST('MAX(CREATED_AT)'))} AS WRITTEN
       FROM ${GLD}.${table} GROUP BY DIM_COL`);
  const [trfRows, ppRows, contRows, runs] = await Promise.all([
    per('MTF_IN_PLAN_DYN'),
    per('MTF_PP_PLAN_DYN'),
    safe(`SELECT DIM_COL, COUNT(*) AS CNT,
                 SUM(CASE WHEN CONT_SOURCE = 'NAT' THEN 1 ELSE 0 END) AS INHERITED
            FROM ${SLV}.SLV_MTF_DYN_CONT GROUP BY DIM_COL`),
    safe(`${JOB_SELECT} WHERE JOB_TYPE = 'DYN_GRID' ORDER BY STARTED_AT DESC LIMIT 10`),
  ]);
  const shape = (rows) => Object.fromEntries(rows.map(r => [r.DIM_COL, {
    rows: Number(r.CNT), values: Number(r.VALS),
    fromMonth: r.FROM_MONTH == null ? null : Number(r.FROM_MONTH),
    toMonth: r.TO_MONTH == null ? null : Number(r.TO_MONTH),
    basis: r.BASIS || null, contFrom: r.CONT_FROM || null, contTo: r.CONT_TO || null,
    written: r.WRITTEN || null,
  }]));
  res.json({
    trf: shape(trfRows), pp: shape(ppRows),
    contribution: Object.fromEntries(contRows.map(r => [r.DIM_COL, {
      rows: Number(r.CNT), inherited: Number(r.INHERITED || 0),
    }])),
    lastRun: runs.map(jobRow),
  });
}));

/* THE DERIVED MIX ITSELF.

   Without this, the percentage on a plan row is unarguable-with: a planner who
   thinks a vendor's 38% is wrong has no way to see the twelve monthly slots it
   came from, how many fact rows are behind it, or whether it was measured on
   this store or inherited nationally. A plain grid over the table, not a report
   — an audit trail should look like the thing it is auditing. */
router.get('/output-dyn-cont', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const dimCol = await dynDimOf(req, res);
  if (!dimCol) return;
  const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(500, parseInt(req.query.pageSize, 10) || 100);
  const binds = { dim: dimCol };
  const wheres = ['DIM_COL = @dim'];
  const st = inClause('ST_CD', req.query.stCd, binds, 's');         if (st) wheres.push(st);
  const ct = inClause('MAJ_CAT', req.query.majCat, binds, 'c');     if (ct) wheres.push(ct);
  const sv = inClause('SUB_VALUE', req.query.subValue, binds, 'v'); if (sv) wheres.push(sv);
  if (req.query.contSource) {
    wheres.push('CONT_SOURCE = @cs'); binds.cs = String(req.query.contSource);
  }
  colFilterClauses(req.query.colFilters, binds).forEach(x => wheres.push(x));
  const where = 'WHERE ' + wheres.join(' AND ');
  const orderBy = orderByClause(req.query.sortBy, req.query.sortDir,
    'ST_CD, MAJ_CAT, SUB_VALUE');
  const total = Number(await sf.scalar(
    `SELECT COUNT(*) FROM ${SLV}.SLV_MTF_DYN_CONT ${where}`, binds));
  const rows = await sf.query(
    `SELECT * FROM ${SLV}.SLV_MTF_DYN_CONT ${where}
      ORDER BY ${orderBy} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, binds);
  res.json({ rows: ssnOutRows(rows), total, page, pageSize, dimCol });
}));

/* Aggregate roll-up — the same shape as /output-agg, so the page's summary
   tiles behave identically on this tab. group_by is validated against the
   grid's own column list, never taken raw: it is interpolated into SQL. */
const DYN_AGG_DIMS = ['SUB_VALUE', 'ST_CD', 'RDC_CD', 'MAJ_CAT', 'SSN', 'MONTH_ID',
                      'CAL_YEAR', 'CAL_MONTH', 'MONTH_NM', 'CONT_SOURCE'];
const DYN_AGG_METS = {
  trf: ['OP_STK', 'NET_BGT_CF', 'BGT_DISP_CL_Q', 'COVER_SALE_QTY', 'BGT_ST_CL_MBQ',
        'CM_SALE_Q', 'TRF_IN_STK_Q', 'DC_MBQ', 'BGT_CL_STK', 'NET_ST_CL_STK_Q',
        'ST_CL_EXCESS_Q', 'ST_CL_SHORT_Q'],
  pp:  ['DC_STK_Q', 'GRT_STK_Q', 'BGT_DISP_CL_Q', 'CM_SALE_Q', 'TTL_TRF_OUT_Q', 'GRT_CONS_Q',
        'PP_NET_BGT_CF_STK_Q', 'BGT_DC_CL_MBQ', 'BGT_DC_CL_STK_Q', 'BGT_PUR_Q_INIT',
        'POS_PO_RAISED', 'DC_STK_EXCESS_Q', 'DC_STK_SHORT_Q'],
};
function dynAgg({ table, side, store }) {
  return asyncHandler(async (req, res) => {
    const dimCol = await dynDimOf(req, res);
    if (!dimCol) return;
    const cols = store ? DYN_TRF_SEL : DYN_PP_SEL;
    const groups = String(req.query.group_by || 'SUB_VALUE').split(',')
      .map(s => safeCol(s))
      .filter(c => c && DYN_AGG_DIMS.includes(c) && cols.includes(c));
    if (!groups.length) {
      return res.status(400).json({
        error: 'group_by must name at least one groupable column.',
        groupable: DYN_AGG_DIMS.filter(c => cols.includes(c)),
      });
    }
    const mets = DYN_AGG_METS[side];
    const { where, binds } = dynWhere(req.query, dimCol, { store });
    const limit = Math.min(5000, parseInt(req.query.limit, 10) || 1000);
    const rows = await sf.query(`
      SELECT ${groups.map(sf.q).join(', ')},
             COUNT(*) AS ROW_CNT,
             ${mets.map(m => `SUM(${sf.q(m)}) AS ${sf.q(m)}`).join(', ')}
        FROM ${GLD}.${table} ${where}
       GROUP BY ${groups.map(sf.q).join(', ')}
       ORDER BY ${groups.map(sf.q).join(', ')}
       LIMIT ${limit}`, binds);
    res.json({ rows: ssnOutRows(rows), groupBy: groups, metrics: mets, dimCol });
  });
}
router.get('/output-dyn-agg', requirePermission(PERM_VIEW),
  dynAgg({ table: 'MTF_IN_PLAN_DYN', side: 'trf', store: true }));
router.get('/output-dyn-pp-agg', requirePermission(PERM_PP),
  dynAgg({ table: 'MTF_PP_PLAN_DYN', side: 'pp', store: false }));

/* CSV exports, streamed. Headers come from the same label dictionaries the
   store × maj-cat exports use, so a column means the same thing in both files.

   `SELECT *`, not the grid's column subset: an export is exactly where someone
   wants everything, including the provenance columns the grid hides for width. */
/* One cell of a dynamic-grid CSV.

   THE DEFECT THIS EXISTS FOR, measured on the first export off this tab:
   MN_ST_DT and MN_END_DT are DATE columns, so the driver hands them back as JS
   Date objects, and String(date) is
   "Tue Sep 01 2026 05:30:00 GMT+0530 (India Standard Time)" — 52 characters of
   locale prose where a date should be, which Excel will not parse and nothing
   can sort. ISO instead: unambiguous, sorts as text, read as a date by Excel.

   The sibling sub-level export (subCsvExport, above) still has this — it writes
   csvCell(row[h] ?? '') for every column. NOT fixed there on purpose: its files
   are what people already have, and silently changing an existing export's date
   format would break whatever is parsing them downstream. Written down here
   rather than copied, which is the whole point of having noticed it. */
function dynCsvVal(col, v) {
  if (v == null) return '';
  if (v instanceof Date) {
    // A DATE column has no meaningful time of day; a TIMESTAMP does.
    return csvCell(col === 'CREATED_AT' ? v.toISOString() : v.toISOString().slice(0, 10));
  }
  return csvCell(col === 'SSN' ? ssnOut(v) : v);
}

function dynCsvExport({ table, store, orderBy, labels, filePrefix }) {
  return asyncHandler(async (req, res) => {
    const dimCol = await dynDimOf(req, res);
    if (!dimCol) return;
    const { where, binds } = dynWhere(req.query, dimCol, { store });
    let headers = null, wrote = 0;
    await sf.stream(`SELECT * FROM ${GLD}.${table} ${where} ORDER BY ${orderBy}`, binds, (row) => {
      if (!headers) {
        headers = Object.keys(row);
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="${filePrefix}_${dimCol}.csv"`);
        res.write(headers.map(h => capHeader(labels, h)).join(',') + '\r\n');
      }
      res.write(headers.map(h => dynCsvVal(h, row[h])).join(',') + '\r\n');
      wrote++;
    }, { warehouse: LOAD_WH });
    if (!wrote) return res.status(404).json({ error: `No ${dimCol} rows to export.` });
    res.end();
  });
}
router.get('/export-dyn-csv', requirePermission(PERM_VIEW), dynCsvExport({
  table: 'MTF_IN_PLAN_DYN', store: true, orderBy: 'ST_CD, MONTH_ID, SUB_VALUE',
  labels: DYN_TRF_LABELS, filePrefix: 'MTF_DYN_TRF' }));
router.get('/export-dyn-pp-csv', requirePermission(PERM_PP), dynCsvExport({
  table: 'MTF_PP_PLAN_DYN', store: false, orderBy: 'RDC_CD, MONTH_ID, SUB_VALUE',
  labels: DYN_PP_LABELS, filePrefix: 'MTF_DYN_PP' }));

/* The mix, as a file. Raw column names as headers — this is the audit artefact,
   and C0..C11 are the fiscal slots (C0 = JUN) that the plan multiplies by, so a
   friendly relabelling would only obscure which slot is which. */
router.get('/export-dyn-cont-csv', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const dimCol = await dynDimOf(req, res);
  if (!dimCol) return;
  let headers = null, wrote = 0;
  await sf.stream(
    `SELECT * FROM ${SLV}.SLV_MTF_DYN_CONT WHERE DIM_COL = @dim
      ORDER BY ST_CD, MAJ_CAT, SUB_VALUE`, { dim: dimCol }, (row) => {
      if (!headers) {
        headers = Object.keys(row);
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="MTF_DYN_CONT_${dimCol}.csv"`);
        res.write(headers.join(',') + '\r\n');
      }
      res.write(headers.map(h => dynCsvVal(h, row[h])).join(',') + '\r\n');
      wrote++;
    }, { warehouse: LOAD_WH });
  if (!wrote) return res.status(404).json({ error: `No ${dimCol} contribution rows to export.` });
  res.end();
}));

/* ── RESETS ──────────────────────────────────────────────────────────────────
   Guarded exactly like every other reset on the mirror: a bare DELETE is a 400
   that names what it would have destroyed. See aksReset.js — an unguarded
   ancestor of these endpoints was fired once by an automated probe and emptied
   a plan table, and Snowflake Time Travel is the only reason it came back.

   THE CONTRIBUTION TABLE IS IN THE TARGET LIST. It is derived and can always be
   rebuilt, but leaving it behind after clearing the plans would strand an audit
   trail describing rows that no longer exist — and /output-status-dyn reads it,
   so the status panel would keep reporting a mix for a dimension with no plan. */
registerReset(router, {
  path: '/reset-dyn',
  perm: requirePermission(PERM_VIEW),
  what: 'the monthly dynamic-grid Transfer In and Purchase Plan output, and the derived mix behind it',
  rebuild: 'POST /execute-dyn re-derives the mix and re-runs the Snowflake dynamic-grid compute.',
  targets: [
    { table: `${GLD}.MTF_IN_PLAN_DYN`, optional: true,
      scopeCols: ['DIM_COL', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_ID', 'ST_CD', 'MAJ_CAT'] },
    { table: `${GLD}.MTF_PP_PLAN_DYN`, optional: true,
      scopeCols: ['DIM_COL', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_ID', 'RDC_CD', 'MAJ_CAT'] },
    { table: `${SLV}.SLV_MTF_DYN_CONT`, optional: true,
      scopeCols: ['DIM_COL', 'ST_CD', 'MAJ_CAT'] },
  ],
});

/* Clear ONE dimension — the button on the tab. Needs the same confirmation
   payload as the full reset, so it cannot fire from a URL either, and it
   reports the rows it removed per table rather than answering a bare ok. */
router.delete('/reset-dyn-dim', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const dimCol = await dynDimOf(req, res);
  if (!dimCol) return;
  const token = `${GLD}.MTF_IN_PLAN_DYN,${GLD}.MTF_PP_PLAN_DYN,${SLV}.SLV_MTF_DYN_CONT`;
  if (String((req.body || {}).confirm || '') !== token) {
    return res.status(400).json({
      error: `Clearing a dimension requires a confirmation payload: {"confirm":"${token}"}.`,
      refused: true, target: token, dimCol,
      note: 'Destructive routes on the mirror are never fireable by URL alone.',
    });
  }
  const rowsDeleted = {};
  for (const [k, t] of [['trf', `${GLD}.MTF_IN_PLAN_DYN`], ['pp', `${GLD}.MTF_PP_PLAN_DYN`],
                        ['cont', `${SLV}.SLV_MTF_DYN_CONT`]]) {
    try {
      rowsDeleted[k] = Number(await sf.scalar(
        `SELECT COUNT(*) FROM ${t} WHERE DIM_COL = @d`, { d: dimCol }));
    } catch { rowsDeleted[k] = null; }
  }
  await sf.batch([
    { sql: `DELETE FROM ${GLD}.MTF_IN_PLAN_DYN WHERE DIM_COL = @d`, params: { d: dimCol } },
    { sql: `DELETE FROM ${GLD}.MTF_PP_PLAN_DYN WHERE DIM_COL = @d`, params: { d: dimCol } },
    { sql: `DELETE FROM ${SLV}.SLV_MTF_DYN_CONT WHERE DIM_COL = @d`, params: { d: dimCol } },
  ]);
  res.json({ ok: true, dimCol, rowsDeleted });
}));

/* ── COMPUTE, proxied to the Snowflake engine ────────────────────────────────
   /dyn-dims and /dyn-preview are READS that happen to live in ml-engine — the
   catalogue is derived from its own column map, and the preview counts against
   the day-wise sale fact. /execute-dyn is the run.

   A full run is ASYNC: it answers {ok, async:true, job_id} and the page polls
   /execute-dyn-status/:jobId. A scoped run answers inline. Both paths write the
   same AKS_COMPUTE_JOBS row, so the run monitor sees either.

   THE ENGINE'S REFUSALS ARE FORWARDED VERBATIM rather than flattened into a
   500. "This run would write about 41,000,000 rows … narrow the store, the
   category or the month range" is the only response that tells the user what to
   change, and it arrives as {ok:false, tooLarge:true} with the numbers attached.
   aksMlPost already forwards the body and status untouched; this is a note that
   it must stay that way. */
router.get('/dyn-dims', requirePermission(PERM_VIEW), asyncHandler(async (req, res) =>
  aksMlGet(res, '/compute/dyn-grid/dims', { timeoutMs: 20_000 })));

/* The preview scans the sale fact over a 12-month window, so it is a genuine
   Snowflake query and not a metadata read — 180 s, not the 20 s the catalogue
   gets. It writes nothing. */
router.post('/dyn-preview', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const dimCol = await dynDimOf(req, res);
  if (!dimCol) return;
  return aksMlPost(res, '/compute/dyn-grid/preview',
    { ...(req.body || {}), dimCol }, { timeoutMs: 180_000 });
}));

router.post('/execute-dyn', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const body = req.body || {};
  if (!body.startMonthId || !body.endMonthId) {
    return res.status(400).json({ error: 'startMonthId and endMonthId are required' });
  }
  const dimCol = await dynDimOf(req, res);
  if (!dimCol) return;
  return aksMlPost(res, '/compute/dyn-grid-month', {
    ...body, dimCol,
    createdBy: body.createdBy || (req.user && req.user.username) || 'system',
  }, { timeoutMs: 600_000 });
}));

router.get('/execute-dyn-status/:jobId', requirePermission(PERM_VIEW),
  asyncHandler(async (req, res) =>
    aksMlGet(res, `/compute/dyn-grid-month/status/${encodeURIComponent(req.params.jobId)}`,
      { timeoutMs: 15_000 })));


/* Purchase Plan GAP report: why the new session's purchase plan differs from the
   approved one (drivers per MAJ_CAT x month, GRC vs approved). See ppGap.js. */
require('./ppGap')(router, { sf, asyncHandler, requirePermission, PERM: PERM_PP, GLD, OPS, SLV });

module.exports = router;
module.exports.TABLE_CFG = TABLE_CFG;
module.exports.MTF_EXPORT_COLS = MTF_EXPORT_COLS;
module.exports.PP_EXPORT_COLS  = PP_EXPORT_COLS;
// Exposed for planning-service/test_trfin_month_window.js — the CM slot ↔ real month
// mapping is the one place a whole upload can silently land on the wrong month.
module.exports.remapFiscalMonths    = remapFiscalMonths;
module.exports.unpivotCmRows        = unpivotCmRows;
// The ELT unpivot's half of that same mapping — the slot -> year resolution both
// paths must agree on. Tested in test_trfin_month_window.js.
module.exports.slotYears            = slotYears;
module.exports.parseGrtContribution = parseGrtContribution;
module.exports.parseDelPend         = parseDelPend;
module.exports._recomputeRevised = recomputeRevised;
module.exports._segPivotInsertSql = segPivotInsertSql;
// Exported for testing, like the three above: the wide-sheet streaming reader.
module.exports._segContWideFromCsv = segContWideFromCsv;
// Exported for testing: the header classifier both readers share, the flat-file
// window anchor, and the in-memory reader — see test_trfin_month_cont_files.js.
module.exports._classifyContCols = classifyContCols;
module.exports._flatAnchorFor    = flatAnchorFor;
module.exports._parseSegContLong = parseSegContLong;
module.exports._SUB_LEVEL_SOURCES = SUB_LEVEL_SOURCES;
module.exports._SUB_VALUE_ALIASES = SUB_VALUE_ALIASES;
/* Exported so scripts/load_mtf_sublevel_cont.js can drive the SAME Bronze load
   and promote the HTTP route drives, instead of re-implementing it. Re-implementing
   it is how the UPDATED_AT Date trap documented inside loadAndPromote would come
   back: a JS Date through coerceForLoad kills the whole COPY. */
module.exports._loadAndPromote = loadAndPromote;
module.exports._cfg            = cfg;
module.exports._WIDE_COLS      = WIDE_COLS;
// Exported so scripts/generate_mtf_sublevel.js runs the SAME five statements the
// Generate button runs (staging, the two pivots, the seasonal-cap MERGE).
module.exports._prepareSubLevelGenerate = prepareSubLevelGenerate;
module.exports._runSubLevelGenerate     = runSubLevelGenerate;
module.exports._GEN_LEVEL_TABLES        = GEN_LEVEL_TABLES;
// Exported for testing: the date coercion the streaming path depends on.
module.exports._parseFlexibleDate = parseFlexibleDate;
// Exported for testing: the gate that decides streaming vs in-memory parse.
module.exports._fastParseSafe = fastParseSafe;
module.exports._segRevDispWideSql = segRevDispWideSql;
module.exports._gac = { classifyContCols, parseSegContLong, gacStageSql, segPivotInsertSql, GEN_LEVEL_TABLES };
// test hooks for the Open Stock fetch (dry runs: build the same source SQL without writing)
module.exports._stockFetch = { STOCK_FETCH, stockFetchDates, stockFetchCfg };
