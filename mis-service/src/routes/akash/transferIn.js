'use strict';
/* ============================================================================
   akash/transferIn.js — AKASH SIR MODULE : Transfer In Plan, WEEKLY (phase P4)
   ----------------------------------------------------------------------------
   Mirrors planning-service/src/routes/transferInPlan.js on Snowflake. The live
   file is untouched. Mounted at /api/aks-trfin.

   Reference implementation: akash/masterData.js (table-driven config + four
   shared handlers). Same upload contract, same promotion framework.

   ────────────────────────────────────────────────────────────────────────────
   WHAT IS DIFFERENT FROM THE ORIGINAL, AND WHY
   ────────────────────────────────────────────────────────────────────────────
   1. FOUR DEAD ROUTES ARE NOT MIRRORED. transferInPlan.js registers
      /live-status, /input-status, /output-sublevel and /output-sublevel-pp
      TWICE each — once against SQL Server (line ~477 onward) and again against
      Snowflake GOLD (line ~1365 onward). Express serves the FIRST match, so the
      four Snowflake versions have never executed. They are not ported; their
      SQL-Server-first behaviour is, because that is the behaviour users see.
      Reported rather than silently dropped.

   2. THE MSSQL / SNOWFLAKE SPLIT COLLAPSES. The original has pairs like
      /output (SQL Server) and /output-sf (Snowflake GOLD) because the data
      lived in two places. Here there is one store, so /output-sf and
      /output-pp-sf are kept as ALIASES with identical response shapes — the
      frontend can call either — and both read AKS_GOLD.

   3. THE COMPUTE IS NOT PORTED. /execute, /execute-sublevel, /execute-sf,
      /execute-full, /execute-pp-sf and /export-pivot all delegate to the Python
      ml-engine, which reads and writes SQL SERVER. Pointing them at this module
      would compute on SQL Server data and write SQL Server rows while the page
      says AKASH/Snowflake — the exact failure the build-status doc warns about
      ("a placeholder is better than SQL Server data under an AKASH heading").
      They therefore return 501 with the reason, unless AKS_ML_ENGINE_URL is
      explicitly set, which is the opt-in switch for when the Python side has
      been ported. See ML_NOT_PORTED below.

   4. /sync/:table NOW LANDS IN BRONZE. In the original it pulls from Snowflake
      V2RETAIL.GOLD into SQL Server. Here it pulls from GOLD into AKS_BRONZE and
      promotes to AKS_SILVER, so the medallion's rules still hold (nothing writes
      Silver except a promote). 16 of the 19 GOLD source objects the original
      names DO NOT EXIST in V2RETAIL today — see GOLD_SOURCES.
   ============================================================================ */

const express = require('express');
const multer  = require('multer');
const router  = express.Router();

const sf      = require('../../db/snowflake');
const promote = require('../../db/aksPromote');
const ops     = require('../../db/aksOpsLog');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const { registerReset }     = require('./aksReset');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 500 * 1024 * 1024 } });

router.use(requireAuth);
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const PERM_VIEW   = 'aks_tiw_plan:view';
const PERM_UPLOAD = 'aks_tiw_upload:manage';

// ── Layer constants ─────────────────────────────────────────────────────────
const SLV  = sf.SCHEMA.SILVER;
const GLD  = sf.SCHEMA.GOLD;
const GOLD_FQ = `${sf.CFG.database}.GOLD`;   // the OTHER team's schema — read only

// 53, not 48: the financial calendar has 53 fiscal weeks and the mirror's wide
// tables were widened to WK_53 (db-scripts/283). routes/transferInPlan.js keeps
// its own 48 — dbo.* was NOT widened.
const WEEK_NUMS = Array.from({ length: 53 }, (_, i) => i + 1);
const WEEK_COLS = WEEK_NUMS.map(n => `WK_${n}`);

/* ============================================================================
   TABLE CONFIG — the 20 weekly reference tables
   ----------------------------------------------------------------------------
   `cols` is the column list the grid SELECTs and the upload matches, copied
   from transferInPlan.js TABLE_CFG so the response columns are identical.

   ONE CORRECTION, made deliberately: the original's sub_dc_stk_seg entry lists
   ST_CD as its first column, but dbo.TRF_SUB_DC_STK_SEG has RDC_CD and no ST_CD
   at all — so that upload cannot ever have worked (it would have failed on
   "invalid column name ST_CD"). The other three sub_dc_stk_* entries all say
   RDC_CD. Copying the typo forward would reproduce a crash, not a behaviour, so
   the column that actually exists is used and the fact is reported.

   store_master / product_hierarchy have no entry here for the same reason as
   the original: they are maintained by Master Data (P1) and exposed as VIEWs
   (SLV_TRF_STORE_MASTER / SLV_TRF_PRODUCT_HIERARCHY, db-scripts/232).
   ========================================================================== */
const TABLE_CFG = {
  /* week_calendar is READ-ONLY and DERIVED. The weekly engines stopped reading
     SLV_TRF_WEEK_CALENDAR (db-scripts/281) and now read the store calendar through
     V_AKS_TRF_WEEK_CALENDAR, so the grid must show THAT — otherwise the page would
     display a table nothing computes from. `readSilver` overrides only the READ; the
     registry entry (and therefore the upload/promote path) is untouched, so this is
     one line to revert. FY_YEAR is in `cols`, which matters here: WEEK_ID is a fiscal
     week number and repeats across the three fiscal years the view holds. */
  week_calendar:    { logical: 'TRF_WEEK_CALENDAR',    readSilver: 'V_AKS_TRF_WEEK_CALENDAR',
                      cols: ['WEEK_ID', 'WEEK_SEQ', 'FY_WEEK', 'FY_YEAR', 'CAL_YEAR', 'YEAR_WEEK', 'WK_ST_DT', 'WK_END_DT'] },
  bin_capacity:     { logical: 'TRF_BIN_CAPACITY',     cols: ['MAJ_CAT', 'BIN_CAP_DC_TEAM', 'BIN_CAP'] },
  /* sale_qty is READ-ONLY and DERIVED: the weekly engines now read the Day Wise
     Plan's WITH_STR_FINAL_Q, summed into financial-calendar weeks by
     V_AKS_TRF_SALE_QTY (db-scripts/282). `readSilver` overrides the READ only —
     the registry entry, uploader and promote path are untouched. */
  /* readSilver is now the SNAPSHOT, not the view. V_AKS_TRF_SALE_QTY re-derives the
     Day-Wise-Plan roll-up on every read — 295,038 rows behind two 53-way UNPIVOTs —
     so each grid page re-ran the whole thing and the panel sat on "Loading…".
     SP_AKS_TRF_SALE_QTY_BUILD materialises it; the view stays the definition. */
  sale_qty:         { logical: 'TRF_SALE_QTY',         readSilver: 'AKS_TRF_SALE_QTY_DERIVED',
                      cols: ['FY_YEAR', 'ST_CD', 'MAJ_CAT', ...WEEK_COLS] },
  /* disp_qty is READ-ONLY and DERIVED: the weekly engines now read the Space Plan's
     Fixture Core "FINAL DISP QTY", spread over fiscal weeks by
     SP_AKS_TRF_DISP_QTY_FROM_SPACE_PLAN (db-scripts/284). `readSilver` overrides the
     READ only; the registry entry, uploader and promote path are untouched. */
  disp_qty:         { logical: 'TRF_DISP_QTY',         readSilver: 'AKS_TRF_DISP_QTY_DERIVED',
                      cols: ['FY_YEAR', 'ST_CD', 'MAJ_CAT', ...WEEK_COLS] },
  /* rev_disp_qty is the WEEKLY twin of the monthly Revised Disp Qty. It has no table,
     no Bronze and no uploader at all — it is a pure VIEW over disp_qty and sale_qty
     (db-scripts/287), which is why it carries `derived: true` instead of a `logical`:
     there is nothing in the promote registry to point at, and inventing an entry would
     advertise an upload path that does not exist. `derived` is what cfg() and
     /table-list check before reaching for c.spec, and what handleUpload refuses on.
     It is the ONLY entry on this page shaped that way; everything else round-trips
     through Bronze. The engines read this view too — see the DISP_QTY constant in
     ml-engine/app/routes/aks_transfer_in.py. */
  /* Also the snapshot now, and here it buys CORRECTNESS as well as speed. The view
     aggregates with FLOAT SUM, which in a parallel engine is order-dependent: measured
     2026-08-24, V_AKS_TRF_REV_DISP_QTY MINUS ITSELF returns 5,085 rows in one query.
     So the weekly engine was reading slightly different display quantities on every
     run. A snapshot makes the plan reproducible. */
  rev_disp_qty:     { derived: true,                   readSilver: 'AKS_TRF_REV_DISP_QTY_DERIVED',
                      cols: ['FY_YEAR', 'ST_CD', 'MAJ_CAT', 'SSN', ...WEEK_COLS] },
  /* week_wise_plan is VIEW ONLY: Week Wise Plan Live's table (the Day Wise Plan
     rolled up to fiscal weeks, with Display / Rev Display / Purchase Disp Qty),
     shown here so the weekly transfer-in inputs sit next to the plan they come
     from. It lives in AKS_GOLD, not AKS_SILVER, so `readFq` names it in full and
     overrides the ${SLV}. prefix every other entry is read through. `derived`
     for the same reason as rev_disp_qty: no Bronze, no upload, no promote. It is
     written only by Week Wise Plan Live's "Roll up the live plan". One row per
     (SESSION_ID, FY, FY_WEEK, ST_CD, MAJ_CAT) - a week at a session boundary is
     one partial row per session. */
  week_wise_plan:   { derived: true, readFq: `${sf.SCHEMA.GOLD}.GLD_MONTH_PLAN_WEEK_WISE`,
                      // The 18 columns the planners asked for, in their order.
                      cols: ['FY', 'FY_WEEK', 'WK_ST_DT', 'WK_END_DT', 'MONTH_YEAR', 'FY_MONTHS',
                             'ST_CD', 'ST_NM', 'STORE_STATUS', 'SEG', 'DIV_CAT', 'SUB_DIV', 'MAJ_CAT',
                             'SSN', 'WITH_STR_FINAL_V', 'WITH_STR_FINAL_Q', 'PUR_DISP_QTY', 'PUR_REV_DISP_QTY'],
                      /* The search box ILIKEs every column not in NUM_PATTERN; this
                         table's FLOAT measures are not named there, so its text
                         columns are listed instead. */
                      searchCols: ['MONTH_YEAR', 'ST_CD', 'ST_NM', 'STORE_STATUS', 'SEG', 'DIV_CAT',
                                   'SUB_DIV', 'MAJ_CAT', 'SSN'] },
  /* store_stock is READ-ONLY and DERIVED at the PREVIOUS MONTH's CLOSING date
     (db-scripts/286). STK_QTY is the SUM of the three source terms and is all the grid
     shows. AKS_TRF_STORE_STOCK_DERIVED still STORES ET_STOCK_Q / PRD_HUB_Q /
     V04_TRANSIT_Q, deliberately: the V04 term is negative, so when a STK_QTY looks
     wrong the components are there to query. They are simply not on screen. */
  /* From 2026-09-24 the READ is the MONTHLY upload (SLV_MTF_STORE_STOCK) through
     V_AKS_TRF_STORE_STOCK_FROM_MTF (db-scripts/397), thousands -> units. The weekly
     Transfer In engine reads the same view. The note above describes the old table. */
  store_stock:      { logical: 'TRF_STORE_STOCK',      readSilver: 'V_AKS_TRF_STORE_STOCK_FROM_MTF',
                      cols: ['ST_CD', 'MAJ_CAT', 'STK_QTY', 'SNAP_DATE'] },
  /* dc_stock and del_pending are DERIVED now (2026-08-24), not uploaded. Both keep
     their `logical` promote entry — the uploader still works and is still the fallback
     — but the READ comes from the derived snapshot, the same shape as sale_qty above.
     The two GRT components (ET_PART_Q, LQUA_G1F1_Q) and OPEN_LINES are deliberately
     NOT in `cols`: they exist to diagnose a wrong-looking total, not to widen the grid. */
  /* From 2026-09-24 the READ is the MONTHLY upload (SLV_MTF_DC_STOCK) through
     V_AKS_TRF_DC_STOCK_FROM_MTF (db-scripts/396): RDC name -> code, thousands -> units,
     W_GRT_STK_Q = 0. The weekly Purchase Plan reads the same view, so the grid shows
     exactly what the plan uses. Upload it on the Monthly Bulk Upload page. */
  dc_stock:         { logical: 'TRF_DC_STOCK',         readSilver: 'V_AKS_TRF_DC_STOCK_FROM_MTF',
                      cols: ['RDC_CD', 'MAJ_CAT', 'DC_STK_Q', 'GRT_STK_Q', 'W_GRT_STK_Q', 'SNAP_DATE'] },
  /* WEEK-WISE now. The RDC-total table (AKS_TRF_DEL_PENDING_DERIVED, built from
     EKPO.MENGE) is superseded: the week table carries the same total in TOT_PEND_Q and
     is strictly better sourced — EKET gives a delivery date per schedule line, so the
     quantity lands in the right week, AND a received quantity (WEMNG), so it is
     ordered-MINUS-received rather than ordered. 29.5 M pending against 60.1 M ordered. */
  del_pending:      { logical: 'TRF_DEL_PENDING',      readSilver: 'AKS_TRF_DEL_PENDING_WK_DERIVED',
                      cols: ['FY_YEAR', 'RDC_CD', 'MAJ_CAT', 'TOT_PEND_Q', ...WEEK_COLS] },
  grt_contribution: { logical: 'TRF_GRT_CONTRIBUTION', cols: ['SSN', ...WEEK_COLS] },
};

// The 4 weekly dimensions and their contribution column, from the registry —
// never re-typed here (the sub-value column is named after the dimension in the
// weekly family: MVGR_CD / SZ / SEG / VND_CD).
const reg  = require('../../db/aksRegistry.transferin');
const DIMS = reg.WEEKLY_DIMS;
for (const d of DIMS) {
  const k = d.toLowerCase();
  TABLE_CFG[`cont_${k}`] = {
    logical: `TRF_CONT_${d}`,
    cols: ['ST_CD', 'MAJ_CAT', reg.WEEKLY_CONT_COL[d], 'CONT_PCT'],
  };
  TABLE_CFG[`sub_st_stk_${k}`] = {
    logical: `TRF_SUB_ST_STK_${d}`,
    cols: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'STK_QTY', 'SNAP_DATE'],
  };
  TABLE_CFG[`sub_dc_stk_${k}`] = {
    logical: `TRF_SUB_DC_STK_${d}`,
    cols: ['RDC_CD', 'MAJ_CAT', 'SUB_VALUE', 'DC_STK_Q', 'GRT_STK_Q', 'W_GRT_STK_Q', 'SNAP_DATE'],
  };
}

/* ============================================================================
   THE V2RETAIL.GOLD DEPENDENCY (plan decision D7)
   ----------------------------------------------------------------------------
   /sync/:table reads a conformed table owned by ANOTHER pipeline's schema.
   Those tables are NOT copied into the medallion — the interface is the read.

   MEASURED AGAINST THE LIVE ACCOUNT, 2026-08-11: only 3 of the 19 objects the
   original names actually exist in V2RETAIL.GOLD. The premise that this half of
   the module is "already pre-migrated" is FALSE today, which also means those
   sync buttons are already failing in production against the live module.
   Rather than paper over it, a missing source is a 424 that names the object,
   so the gap shows up as a specific interface request instead of a stack trace.
   ========================================================================== */
const WK_SEL_48 = WEEK_COLS.join(', ');

const GOLD_SOURCES = {
  week_calendar:    { object: 'WEEK_CALENDAR',               exists: true,
                      cols: ['WEEK_ID', 'WEEK_SEQ', 'FY_WEEK', 'FY_YEAR', 'CAL_YEAR', 'YEAR_WEEK', 'WK_ST_DT', 'WK_END_DT'],
                      sql: `SELECT WEEK_ID, WEEK_SEQ, FY_WEEK, FY_YEAR, CAL_YEAR, YEAR_WEEK, WK_ST_DT, WK_END_DT
                            FROM ${GOLD_FQ}.WEEK_CALENDAR ORDER BY WEEK_ID` },
  /* DISTINCT, and it is load-bearing. GOLD.MASTER_BIN_CAPACITY holds 766 rows for
     383 major categories — the whole table loaded twice, every pair byte-identical
     (measured 2026-09-21: 383 distinct MAJ_CAT, 383 distinct full rows, 0 categories
     where the two copies disagree). The promote guard keys TRF_BIN_CAPACITY on
     MAJ_CAT, so it rejected the sync outright and SLV_TRF_BIN_CAPACITY kept its 383
     good rows. DISTINCT is the narrow fix: it collapses only rows that agree in EVERY
     column, so the day GOLD ships two different BIN_CAPs for one category the pair
     survives DISTINCT and the guard still refuses. It de-duplicates a double load; it
     does not pick a winner. */
  bin_capacity:     { object: 'MASTER_BIN_CAPACITY',         exists: true,
                      cols: ['MAJ_CAT', 'BIN_CAP_DC_TEAM', 'BIN_CAP'],
                      sql: `SELECT DISTINCT MAJ_CAT, BIN_CAP_DC_TEAM, BIN_CAP
                            FROM ${GOLD_FQ}.MASTER_BIN_CAPACITY ORDER BY MAJ_CAT` },
  store_stock:      { object: 'QTY_ST_STK_Q',                exists: true,
                      cols: ['ST_CD', 'MAJ_CAT', 'STK_QTY', 'SNAP_DATE'],
                      // "DATE" is a reserved word; the original relies on the
                      // session and gets away with it. Quoted here.
                      sql: `SELECT ST_CD, MAJ_CAT, STK_QTY, "DATE" AS SNAP_DATE
                            FROM ${GOLD_FQ}.QTY_ST_STK_Q ORDER BY ST_CD, MAJ_CAT` },
  sale_qty:         { object: 'QTY_SALE_QTY',                exists: false,
                      cols: ['ST_CD', 'MAJ_CAT', ...WEEK_COLS],
                      sql: `SELECT ST_CD, MAJ_CAT, ${WK_SEL_48}
                            FROM ${GOLD_FQ}.QTY_SALE_QTY ORDER BY ST_CD, MAJ_CAT` },
  disp_qty:         { object: 'QTY_DISP_QTY',                exists: false,
                      cols: ['ST_CD', 'MAJ_CAT', ...WEEK_COLS],
                      sql: `SELECT ST_CD, MAJ_CAT, ${WK_SEL_48}
                            FROM ${GOLD_FQ}.QTY_DISP_QTY ORDER BY ST_CD, MAJ_CAT` },
  dc_stock:         { object: 'QTY_MSA_AND_GRT',             exists: false,
                      cols: ['RDC_CD', 'MAJ_CAT', 'DC_STK_Q', 'GRT_STK_Q', 'W_GRT_STK_Q', 'SNAP_DATE'],
                      sql: `SELECT RDC_CD, MAJ_CAT, DC_STK_Q, GRT_STK_Q, W_GRT_STK_Q, "DATE" AS SNAP_DATE
                            FROM ${GOLD_FQ}.QTY_MSA_AND_GRT ORDER BY RDC_CD, MAJ_CAT` },
  del_pending:      { object: 'QTY_DEL_PENDING',             exists: false,
                      cols: ['RDC_CD', 'MAJ_CAT', 'DEL_PEND_Q', 'SNAP_DATE'],
                      sql: `SELECT RDC_CD, MAJ_CAT, DEL_PEND_Q, "DATE" AS SNAP_DATE
                            FROM ${GOLD_FQ}.QTY_DEL_PENDING ORDER BY RDC_CD, MAJ_CAT` },
  grt_contribution: { object: 'MASTER_GRT_CONTRIBUTION',     exists: false,
                      cols: ['SSN', ...WEEK_COLS],
                      sql: `SELECT SSN, ${WK_SEL_48}
                            FROM ${GOLD_FQ}.MASTER_GRT_CONTRIBUTION ORDER BY SSN` },
};

// Per-dimension GOLD sources. The contribution tables rename their columns
// (MAJ_CAT_CD -> MAJ_CAT, DISP_MVGR_MATRIX -> the dimension column), copied
// verbatim from transferInPlan.js SYNC_CFG.
const GOLD_CONT = {
  MVGR: { object: 'ST_MAJ_CAT_MACRO_MVGR_PLAN', srcCol: 'DISP_MVGR_MATRIX' },
  SZ:   { object: 'ST_MAJ_CAT_SZ_PLAN',         srcCol: 'SZ' },
  SEG:  { object: 'ST_MAJ_CAT_SEG_PLAN',        srcCol: 'SEG' },
  VND:  { object: 'ST_MAJ_CAT_VND_PLAN',        srcCol: 'M_VND_CD' },
};
for (const d of DIMS) {
  const k = d.toLowerCase();
  const c = GOLD_CONT[d];
  const dimCol = reg.WEEKLY_CONT_COL[d];
  GOLD_SOURCES[`cont_${k}`] = {
    object: c.object, exists: false,
    cols: ['ST_CD', 'MAJ_CAT', dimCol, 'CONT_PCT'],
    sql: `SELECT ST_CD, MAJ_CAT_CD AS MAJ_CAT, ${c.srcCol} AS ${dimCol}, CONT_PCT
          FROM ${GOLD_FQ}.${c.object} ORDER BY ST_CD, MAJ_CAT_CD`,
  };
  GOLD_SOURCES[`sub_st_stk_${k}`] = {
    object: `SUB_ST_STK_${d}`, exists: false,
    cols: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'STK_QTY', 'SNAP_DATE'],
    sql: `SELECT ST_CD, MAJ_CAT, SUB_VALUE, STK_QTY, "DATE" AS SNAP_DATE
          FROM ${GOLD_FQ}.SUB_ST_STK_${d} ORDER BY ST_CD, MAJ_CAT`,
  };
  GOLD_SOURCES[`sub_dc_stk_${k}`] = {
    object: `SUB_DC_STK_${d}`, exists: false,
    cols: ['RDC_CD', 'MAJ_CAT', 'SUB_VALUE', 'DC_STK_Q', 'GRT_STK_Q', 'W_GRT_STK_Q', 'SNAP_DATE'],
    sql: `SELECT RDC_CD, MAJ_CAT, SUB_VALUE, DC_STK_Q, GRT_STK_Q, W_GRT_STK_Q, "DATE" AS SNAP_DATE
          FROM ${GOLD_FQ}.SUB_DC_STK_${d} ORDER BY RDC_CD, MAJ_CAT`,
  };
}

/* ── Numeric / date column detection ────────────────────────────────────────
   Copied from the original so the grid's searchable-column set and the filter
   binding types are identical.
   ------------------------------------------------------------------------- */
const NUM_PATTERN = /^(WEEK_ID|WEEK_SEQ|FY_WEEK|FY_YEAR|CAL_YEAR|WK_\d+|STK_QTY|DEL_PEND_Q|CONT_PCT|BIN_CAP|BIN_CAP_DC_TEAM|DC_STK_Q|GRT_STK_Q|W_GRT_STK_Q)$/;
const DATE_COLS   = new Set(['WK_ST_DT', 'WK_END_DT', 'OP_DATE', 'SNAP_DATE']);
const DISTINCT_CAP = 1000;

function cfg(slug) {
  const c = TABLE_CFG[slug];
  if (!c) { const e = new Error(`Unknown table: ${slug}`); e.status = 400; throw e; }
  // A `derived` entry (rev_disp_qty) is a view with no promote contract, so asking
  // the registry for one would throw the "no registry entry" error by design. spec
  // is null there, and every caller that dereferences it is guarded on `derived`.
  return { slug, ...c, spec: c.derived ? null : promote.spec(c.logical) };
}
const slvOf = slug => `${SLV}.${cfg(slug).spec.silver}`;

/* ── Filter / sort helpers ───────────────────────────────────────────────────
   Same contract as the original: a column name is only interpolated after being
   matched against an allow-list, and every VALUE is bound.

   Two translations that are not cosmetic:
     * LIKE -> ILIKE. MSSQL's default collation is case-insensitive, so a search
       for "jeans" matches "JEANS" today (lesson 9).
     * CAST(x AS NVARCHAR(400)) -> x::VARCHAR, and TOP (n) -> LIMIT n.
   ------------------------------------------------------------------------- */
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
      parts.push(isNum
        ? `${prefix}${sf.q(col)} IS NULL`
        : `(${prefix}${sf.q(col)} IS NULL OR ${prefix}${sf.q(col)} = '')`);
    }
    if (parts.length) clauses.push('(' + parts.join(' OR ') + ')');
  }
  return { where: clauses.length ? 'WHERE ' + clauses.join(' AND ') : '', binds };
}

function buildOrderBy({ sort, dir, allowed, fallback }) {
  const d = String(dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  return (sort && allowed.has(sort)) ? `ORDER BY ${sf.q(sort)} ${d}` : fallback;
}

/* ── File parsing ───────────────────────────────────────────────────────────
   Same two paths as the original (SheetJS for workbooks, split for CSV) plus
   the BOM / CR-only normalisation from masterData.js: a CR-only CSV once
   collapsed into a single giant row and took the whole service down with an
   uncaught RangeError.
   ------------------------------------------------------------------------- */
const normHeader = s => String(s).trim().toUpperCase()
  .replace(/[\s\-]+/g, '_').replace(/[[\]]/g, '');

function parseBuffer(buf, fileName) {
  if (/\.csv$/i.test(fileName || '')) return parseCsv(buf);
  const XLSX = require('xlsx');
  /* Lean read, same rows: only sheet one (the only sheet read) is parsed, and
     dense / cellHTML:false change storage, not values (blankrows:false below,
     so dense is exact). cellText stays on: with cellDates:true, SheetJS 0.18.5
     silently drops the whole sheet when cellText is off and a cell uses a
     built-in number format the file does not define (e.g. 43, as POI writes). */
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: true, cellHTML: false, dense: true, sheets: 0 });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: false });
  if (!rows.length) return { headers: [], rows: [], sheetName: wb.SheetNames[0] };
  return {
    headers: (rows[0] || []).map(normHeader),
    rows: rows.slice(1).filter(r => r.some(v => v !== null && v !== '')).map(normalizeExcelDates),
    sheetName: wb.SheetNames[0],
  };
}

function parseCsv(buf) {
  const text = buf.toString('utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n').filter(l => l.trim() !== '');
  if (!lines.length) return { headers: [], rows: [], sheetName: 'csv' };
  const split = (line) => {
    const out = []; let cur = ''; let inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQ) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') inQ = false;
        else cur += ch;
      } else if (ch === '"') inQ = true;
      else if (ch === ',') { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out;
  };
  return { headers: split(lines[0]).map(normHeader), rows: lines.slice(1).map(split), sheetName: 'csv' };
}

/* ── Date handling, copied verbatim from the original ───────────────────────
   Both of these fixed real, specific bugs and must survive the port:

     roundLocalMidnight — SheetJS can return 2026-08-01 as
       2026-07-31T23:59:59.999 local, so the calendar day comes out one short.

     parseFlexibleDate — CSV uploads here are Indian-locale DAY-first
       (dd-mm-yyyy). new Date() reads bare numeric strings as US MONTH-first,
       which silently shifts the month when day <= 12 and returns Invalid Date
       when day > 12 — that then serialised to the literal string 'null' and
       crashed the INSERT.
   ------------------------------------------------------------------------- */
function roundLocalMidnight(d) {
  const shifted = d.getTime() - d.getTimezoneOffset() * 60000;
  const rounded = Math.round(shifted / 86400000) * 86400000;
  const u = new Date(rounded);
  return new Date(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate());
}
function normalizeExcelDates(row) {
  if (Array.isArray(row)) {
    return row.map(v => (v instanceof Date ? roundLocalMidnight(v) : v));
  }
  for (const k in row) if (row[k] instanceof Date) row[k] = roundLocalMidnight(row[k]);
  return row;
}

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
  const d = new Date(s);
  return isNaN(d) ? null : d;
}

// Local YYYY-MM-DD. toISOString() would shift an IST local-midnight date back a
// day, which is how a snapshot lands in the wrong month.
function toYMD(v) {
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d)) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const toNum = v => { const n = parseFloat(v); return isNaN(n) ? null : n; };
const toInt = v => { const n = parseInt(v, 10); return isNaN(n) ? null : n; };

function coerceForLoad(col, raw) {
  if (raw == null || raw === '') return null;
  if (DATE_COLS.has(col)) {
    const d = parseFlexibleDate(raw);
    return d ? toYMD(d) : null;
  }
  if (['WEEK_ID', 'WEEK_SEQ', 'FY_WEEK', 'FY_YEAR', 'CAL_YEAR'].includes(col)) return toInt(raw);
  if (NUM_PATTERN.test(col)) return toNum(raw);
  const s = String(raw).trim();
  return s === '' ? null : s;
}

/* ============================================================================
   POST /upload/:table
   ----------------------------------------------------------------------------
   parse -> COPY INTO Bronze -> SYNCHRONOUS promote -> assert -> 200.
   Response shape { ok, inserted, table, mode } is the original's exactly; the
   `aks` block is additive and the live UI ignores unknown keys.

   mode:
     'replace' (default) promotes ONLY this load, so the registry's REPLACE_ALL
                         wipes Silver and leaves exactly the uploaded rows —
                         the original's TRUNCATE + insert.
     'append'            promotes EVERYTHING in Bronze for this table, i.e. the
                         union of every load so far. That reproduces the
                         original's "insert without truncating" without needing
                         a second merge mode, and a genuine duplicate is then
                         caught by the uniqueness assertion instead of quietly
                         doubling a plan input.
   ========================================================================== */
async function handleUpload(req, res) {
  const c = cfg(req.params.table);
  // A derived view has no Bronze to stage into. The page already hides the widget,
  // so this is for a direct POST — answered with the reason, not a null deref on spec.
  if (c.derived) {
    return res.status(400).json({
      error: `${c.slug} is derived and read-only — it is a view over other tables, `
           + 'not an upload target. See db-scripts/287.',
    });
  }
  const mode = (req.body.mode || 'replace').toLowerCase();
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  if (!['replace', 'append'].includes(mode)) {
    return res.status(400).json({ error: `Unknown mode "${mode}" — use replace or append` });
  }

  const started = Date.now();
  const fileName = req.file.originalname;
  const user = (req.user && req.user.username) || null;
  const loadId = await ops.uploadStart({
    logicalTable: c.logical, module: 'transfer_in_week',
    fileName, fileBytes: req.file.size, uploadedBy: user,
  });

  try {
    const { headers, rows, sheetName } = parseBuffer(req.file.buffer, fileName);
    if (!headers.length) throw bad('The file has no header row.');
    if (!rows.length)    throw bad('File contains no data rows');

    // Only the configured columns are carried, in the configured order — the
    // original passes cfg.cols to its inserter, so an extra sheet column has
    // always been ignored rather than rejected.
    const idx = new Map(headers.map((h, i) => [h, i]));
    const useCols = c.cols.filter(col => idx.has(col));
    if (!useCols.length) {
      throw bad(`None of the file's columns match ${c.spec.silver}. ` +
                `File has: ${headers.slice(0, 15).join(', ')}. Table expects: ${c.cols.slice(0, 15).join(', ')}`);
    }
    const missingKeys = c.spec.key.map(k => k.toUpperCase())
      .filter(k => !useCols.includes(k) && !(k === 'SNAP_DATE'));
    if (missingKeys.length) {
      throw bad(`The file is missing key column(s) ${missingKeys.join(', ')}, which ${c.logical} ` +
                `is keyed on (${c.spec.key.join(', ')}). Add them and re-upload.`);
    }

    // SNAP_DATE defaults to today when the file omits it, matching the original
    // (its coerceForInsert leaves it NULL, but every snapshot table is keyed on
    // it and a NULL key is rejected — so the default is what makes the upload
    // work at all).
    const wantsSnap = c.cols.includes('SNAP_DATE') && !useCols.includes('SNAP_DATE');
    const loadCols = [...useCols, ...(wantsSnap ? ['SNAP_DATE'] : [])];
    const today = toYMD(new Date());
    const nowTs = new Date();

    const dataRows = rows.map(r => [
      ...useCols.map(col => coerceForLoad(col, r[idx.get(col)])),
      ...(wantsSnap ? [today] : []),
      loadId, nowTs, fileName, user,
    ]);

    const load = await sf.bulkLoad({
      table: `${sf.SCHEMA.BRONZE}.${c.spec.bronze}`,
      columns: [...loadCols, 'LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY'].map(sf.q),
      rows: dataRows,
    });

    const report = await promoteOrFail(c, { loadId: mode === 'replace' ? loadId : null, user, trigger: 'upload' });

    await ops.uploadFinish(loadId, {
      status: 'SUCCESS', rowsParsed: rows.length, rowsLoaded: load.rowsLoaded,
      promoteId: report._promoteId, startedMs: started,
    });

    res.json({
      ok: true,
      inserted: load.rowsLoaded,
      table: c.spec.silver,
      mode,
      aks: {
        loadId, promoteId: report._promoteId, sheetName,
        columnsMatched: useCols.length,
        columnsIgnored: headers.filter(h => !useCols.includes(h)),
        bronze: report.bronze, silver: report.silver, promoteMode: report.mode,
        sourceRows: report.sourceRows, silverRowsAfter: report.silverRowsAfter,
        replacedScopes: report.replacedScopes ?? null,
        assertions: report.assertions,
        ms: Date.now() - started,
      },
    });
  } catch (err) {
    await ops.uploadFinish(loadId, { status: 'FAILED', error: err.message, startedMs: started });
    res.status(err.status || 500).json({
      error: err.message, loadId,
      ...(err.report ? { report: err.report } : {}),
      ...(err.promoteId ? { promoteId: err.promoteId } : {}),
      ...(err.sfqid ? { sfqid: err.sfqid } : {}),
    });
  }
}

function bad(msg) { const e = new Error(msg); e.status = 400; return e; }

/* Promote + log, turning a failed assertion into a 422 with the report attached.
   Bronze deliberately KEEPS the rows on failure: they are the evidence for
   diagnosing why, and POST /api/aks-upload/promote/:table can re-run once the
   file is fixed. */
async function promoteOrFail(c, { loadId, user, trigger }) {
  try {
    const report = await promote.promote(c.logical, { loadId, by: user });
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

/* Export ceiling for `all=true`. Generous enough that no reference table reaches
   it today, and the response says when it was hit — a truncated export that looks
   complete is the failure mode worth spending a field on. */
const REF_EXPORT_CAP = 1000000;

/* ── GET /ref/:table — paginated grid, or the whole filtered set ───────────
   `all=true` is what the grid's Export button sends. It used to be IGNORED here:
   with no page/pageSize alongside it the handler fell through to its own defaults
   and returned page 1 of 100 rows, so "Export" silently produced 100 of 382 rows
   and looked like a complete file. The flag is now honoured, and the filters,
   search and sort still apply — an export must match what is on screen.
   ------------------------------------------------------------------------- */
async function handleRef(req, res) {
  const c = cfg(req.params.table);
  const wantAll  = /^(1|true|yes)$/i.test(String(req.query.all ?? ''));
  const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = wantAll
    ? REF_EXPORT_CAP
    : Math.min(500, parseInt(req.query.pageSize, 10) || 100);
  const offset   = wantAll ? 0 : (page - 1) * pageSize;
  const search   = (req.query.search || '').trim();
  const filters  = parseFilters(req.query.filters);
  const allowed  = new Set(c.cols);
  const searchable = c.searchCols || c.cols.filter(x => !NUM_PATTERN.test(x) && !DATE_COLS.has(x));

  const { where, binds } = buildWhere({ searchable, search, filters, allowed });
  // The original's fallback is ORDER BY (SELECT NULL) — a deliberate no-op that
  // MSSQL requires before OFFSET. Snowflake's LIMIT/OFFSET needs no ORDER BY, so
  // the no-op is dropped rather than translated into a real (and therefore
  // different) ordering.
  const orderBy = buildOrderBy({ sort: req.query.sort, dir: req.query.dir, allowed, fallback: '' });

  // readSilver: week_calendar is served from the derived view, not its own table.
  // readFq: a fully-qualified object outside AKS_SILVER (week_wise_plan, in GOLD).
  const tbl = c.readFq || `${SLV}.${c.readSilver || c.spec.silver}`;
  const total = Number(await sf.scalar(`SELECT COUNT(*) FROM ${tbl} ${where}`, binds));
  const rows = await sf.query(
    `SELECT ${c.cols.map(sf.q).join(', ')} FROM ${tbl} ${where} ${orderBy}
     LIMIT ${pageSize} OFFSET ${offset}`, binds);

  // `truncated` is only ever true on an all=true request that hit the cap. The
  // caller must be able to tell a complete export from a clipped one.
  res.json({
    rows: serialiseDates(rows, c.cols), total, page, pageSize,
    ...(wantAll ? { all: true, truncated: total > REF_EXPORT_CAP } : {}),
  });
}

// DATE columns are returned as plain YYYY-MM-DD strings, matching the original's
// OP_DATE handling — res.json on a local-midnight Date re-serialises to UTC and
// shifts it back a day in IST.
function serialiseDates(rows, cols) {
  const dcols = cols.filter(x => DATE_COLS.has(x));
  if (!dcols.length) return rows;
  return rows.map(r => {
    const o = { ...r };
    for (const d of dcols) if (o[d] instanceof Date) o[d] = toYMD(o[d]);
    return o;
  });
}

/* ── GET /ref/:table/distinct ─────────────────────────────────────────────── */
async function handleRefDistinct(req, res) {
  const c = cfg(req.params.table);
  const col = req.query.col;
  if (!new Set(c.cols).has(col)) return res.status(400).json({ error: `Bad column: ${col}` });
  const search = (req.query.search || '').trim();
  const binds = {};
  let where = `WHERE ${sf.q(col)} IS NOT NULL`;
  if (search) { where += ` AND ${sf.q(col)}::VARCHAR ILIKE @like`; binds.like = `%${search}%`; }
  const rows = await sf.query(
    `SELECT DISTINCT ${sf.q(col)} AS V FROM ${c.readFq || `${SLV}.${c.readSilver || c.spec.silver}`} ${where}
     ORDER BY V LIMIT ${DISTINCT_CAP}`, binds);
  res.json({
    values: rows.map(x => (x.V == null ? '' : (x.V instanceof Date ? x.V.toISOString() : String(x.V)))),
    capped: rows.length === DISTINCT_CAP,
  });
}

/* ── GET /last-load ─────────────────────────────────────────────────────────
   "Last loaded <when> · <file> · <user> · <rows>" for every panel on this page,
   in ONE request, read from AKS_OPS.PROMOTE_LOG — see aksOpsLog.lastLoads() for
   the reasoning and the timezone trap it contains. This matters more on the
   weekly page than anywhere else: NO weekly TRF table has an UPDATED_AT column
   in Bronze or Silver, so the log is the only record of when a load happened —
   and being promote-based it also covers the Sync buttons on this page.
   Keyed by this page's own table slug; a table never uploaded is simply absent. */
router.get('/last-load', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  // `derived` entries are excluded: they were never uploaded, so PROMOTE_LOG has
  // nothing for them and lastLoads() would be asked to look up an undefined logical.
  const slugs = Object.keys(TABLE_CFG).filter(k => !TABLE_CFG[k].output && !TABLE_CFG[k].derived);
  const byLogical = await ops.lastLoads(slugs.map(k => TABLE_CFG[k].logical));
  const out = {};
  for (const k of slugs) {
    const info = byLogical[String(TABLE_CFG[k].logical || '').toUpperCase()];
    if (info) out[k] = info;
  }
  res.json(out);
}));

/* ── Dropdown / lookup endpoints ──────────────────────────────────────────── */
/* Weeks come from the STORE calendar (V_AKS_TRF_WEEK_CALENDAR over
   SLV_LYSP_MASTER_PLANNING), not the standalone SLV_TRF_WEEK_CALENDAR — see the
   WEEK_CAL note in ml-engine/app/routes/aks_transfer_in.py and db-scripts/281.
   WEEK_ID is a fiscal week number and repeats every year, so this pins ONE fiscal
   year: `?fy_year=` when given, else the latest the calendar holds. Without the pin
   the dropdown would list week 1 three times. */
router.get('/weeks', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const fyYear = parseInt(req.query.fy_year, 10);
  // No year given -> the CURRENT fiscal year, not MAX: the calendar runs a year ahead.
  res.json(await sf.query(`
    SELECT WEEK_ID, FY_WEEK, FY_YEAR, YEAR_WEEK, WK_ST_DT, WK_END_DT
    FROM ${SLV}.V_AKS_TRF_WEEK_CALENDAR
    WHERE FY_YEAR = @fy
    ORDER BY FY_YEAR, FY_WEEK`, { fy: Number.isInteger(fyYear) ? fyYear : await currentFyYear() }));
}));

/* The weeks Week Wise Plan Live actually holds — the Plan Management picker.
   The weekly Transfer In reads its sale and display from GLD_MONTH_PLAN_WEEK_WISE,
   so a week the calendar has but the week-wise plan does not would plan on zero.
   The table spans fiscal years (2026-09-24: 2026-27 W23..W53 + 2027-28 W1..W23)
   and WEEK_ID is the week NUMBER, so each row carries FY_YEAR and the caller must
   send it with the run. FY '2026-27' -> FY_YEAR 2026, as V_AKS_TRF_WEEK_CALENDAR. */
router.get('/weeks-live', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  res.json(await sf.query(`
    SELECT TRY_TO_NUMBER(FY_WEEK)                      AS WEEK_ID,
           TRY_TO_NUMBER(FY_WEEK)                      AS FY_WEEK,
           TRY_TO_NUMBER(SPLIT_PART(FY, '-', 1))       AS FY_YEAR,
           FY || ' W' || LPAD(FY_WEEK, 2, '0')         AS YEAR_WEEK,
           MIN(WK_ST_DT) AS WK_ST_DT, MAX(WK_END_DT)   AS WK_END_DT
    FROM ${GLD}.GLD_MONTH_PLAN_WEEK_WISE
    WHERE TRY_TO_NUMBER(FY_WEEK) IS NOT NULL
    GROUP BY FY, FY_WEEK
    ORDER BY FY_YEAR, FY_WEEK`));
}));

router.get('/majcats', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const rows = await sf.query(
    /* The PRODUCT MASTER, not SLV_TRF_BIN_CAPACITY. Bin capacity is an upload
       that happens to be keyed by category, and it drifts: 383 categories on
       2026-09-15 against the master's 474, 23 of them unknown to the master.
       The generate now plans the master's universe (aks_transfer_in.py), so a
       picker on the old source would both hide real categories and offer dead
       ones. /trfin-month already reads the master. */
    `SELECT DISTINCT MAJ_CAT FROM ${SLV}.SLV_DIM_PRODUCT
      WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> '' ORDER BY MAJ_CAT`);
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
   OUTPUT — AKS_GOLD.TRF_IN_PLAN
   ----------------------------------------------------------------------------
   The original interpolates its filters (`FY_YEAR = ${parseInt(fyYear)}` and
   `ST_CD = '${stCd.replace(/'/g,"''")}'`). Bound here instead. Same predicates,
   same ORDER BY, same { rows, total, page, pageSize } shape.
   ========================================================================== */
/* Each filter takes one value or a comma list ('HB05,HA10') — the multi-select
   filter bar sends the list joined, like the monthly page. Bound per value. */
function planFilters(q, { store = true } = {}) {
  const conds = [];
  const binds = {};
  const add = (col, key, raw, num) => {
    const vals = String(raw).split(',').map(v => v.trim()).filter(Boolean)
      .map(v => (num ? parseInt(v, 10) : v)).filter(v => !num || Number.isInteger(v));
    if (!vals.length) return;
    conds.push(`${col} IN (${vals.map((_, i) => `@${key}${i}`).join(', ')})`);
    vals.forEach((v, i) => { binds[`${key}${i}`] = v; });
  };
  if (q.fyYear) add('FY_YEAR', 'fy', q.fyYear, true);
  if (q.fyWeek) add('FY_WEEK', 'wk', q.fyWeek, true);
  if (store && q.stCd) add('ST_CD', 'st', q.stCd, false);
  if (q.majCat) add('MAJ_CAT', 'mc', q.majCat, false);
  if (q.rdcCd)  add('RDC_CD', 'rdc', q.rdcCd, false);
  conds.push(...colFilterClauses(q.colFilters, binds));
  return { where: conds.length ? 'WHERE ' + conds.join(' AND ') : '', binds };
}

/* The grid's Excel-style column filters and header sort (OutputGridPro), same
   contract as the monthly reader (transferInMonth.js): colFilters is JSON
   { COL: [values] -> IN, COL: 'text' -> contains }. Column names are shape-
   checked here and existence-checked by /output-distinct. */
function safeCol(raw) {
  const c = String(raw || '').trim();
  return /^[A-Za-z0-9_+]+$/.test(c) ? c : null;
}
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
const PLAN_ORDER = 'FY_YEAR, FY_WEEK, ST_CD, MAJ_CAT';
function orderByClause(sortBy, sortDir) {
  const c = safeCol(sortBy);
  if (!c) return PLAN_ORDER;
  return `${sf.q(c)} ${String(sortDir).toLowerCase() === 'desc' ? 'DESC' : 'ASC'}, ${PLAN_ORDER}`;
}

async function readTrfPlan(req, res) {
  const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(1000, parseInt(req.query.pageSize, 10) || 100);
  const { where, binds } = planFilters(req.query);
  const total = Number(await sf.scalar(`SELECT COUNT(*) FROM ${GLD}.TRF_IN_PLAN ${where}`, binds));
  const rows = await sf.query(
    `SELECT * FROM ${GLD}.TRF_IN_PLAN ${where}
     ORDER BY ${orderByClause(req.query.sortBy, req.query.sortDir)}
     LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, binds);
  res.json({ rows, total, page, pageSize });
}

router.get('/output', requirePermission(PERM_VIEW), asyncHandler(readTrfPlan));
// Alias: the original's Snowflake-side read. One store now, so same handler.
router.get('/output-sf', requirePermission(PERM_VIEW), asyncHandler(readTrfPlan));

/* Distinct values for one column's value-picker, scoped by the page filters and
   the OTHER column filters, so every listed value yields at least one row.
   Unknown column -> 400 naming the real ones, not a Snowflake compile 500. */
let _trfCols = null;
router.get('/output-distinct', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const c = safeCol(req.query.col);
  if (!c) return res.json({ values: [] });
  if (!_trfCols) _trfCols = new Set((await sf.columnsOf(GLD, 'TRF_IN_PLAN')).map(x => String(x.COLUMN_NAME).toUpperCase()));
  if (!_trfCols.has(c.toUpperCase())) {
    return res.status(400).json({ error: `TRF_IN_PLAN has no column "${c}".`, availableColumns: [..._trfCols].sort() });
  }
  const { where, binds } = planFilters(req.query);
  const w = where ? `${where} AND ${sf.q(c)} IS NOT NULL` : `WHERE ${sf.q(c)} IS NOT NULL`;
  const rows = await sf.query(
    `SELECT DISTINCT ${sf.q(c)}::VARCHAR AS V FROM ${GLD}.TRF_IN_PLAN ${w} ORDER BY V LIMIT 2000`, binds);
  res.json({ values: rows.map(x => x.V) });
}));

router.get('/output-filters', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const T = `${GLD}.TRF_IN_PLAN`;
  const [yr, wk, st, cat, rdc] = await Promise.all([
    sf.query(`SELECT DISTINCT FY_YEAR FROM ${T} ORDER BY FY_YEAR`),
    sf.query(`SELECT DISTINCT FY_WEEK FROM ${T} ORDER BY FY_WEEK`),
    sf.query(`SELECT DISTINCT ST_CD   FROM ${T} ORDER BY ST_CD`),
    sf.query(`SELECT DISTINCT MAJ_CAT FROM ${T} ORDER BY MAJ_CAT`),
    sf.query(`SELECT DISTINCT RDC_CD  FROM ${T} WHERE RDC_CD IS NOT NULL ORDER BY RDC_CD`),
  ]);
  res.json({
    fyYears: yr.map(r => r.FY_YEAR), fyWeeks: wk.map(r => r.FY_WEEK),
    stores: st.map(r => r.ST_CD), majCats: cat.map(r => r.MAJ_CAT), rdcs: rdc.map(r => r.RDC_CD),
  });
}));

/* ── GET /export-csv ────────────────────────────────────────────────────────
   Streamed, not buffered. The original materialises the whole result set and
   builds one string; TRF_IN_PLAN is 250k+ store-category-week rows and holding
   a wide result in memory is what has OOM-killed this service before.
   ------------------------------------------------------------------------- */
/* The client template's columns (TRF IN TEMPLATE.xlsb -> ST-TRF-IN PLAN): row 2 raw
   column -> row 4 display header, in the template's order (column Q is a spacer).
   Exported UNDER THE DISPLAY HEADER, as the planners see it in Excel and on the
   page. The export used to be SELECT *, which also dumped the engine's own columns
   (SHRINKAGE, HUB, AREA, WEEK_ID, DISP_Q_NEXT, CREATED_AT ...). Same set, order and
   names as AKS_OUTPUT_COLS on the page (TrfInPlanManagement.jsx). */
const TRF_EXPORT_COLS = [
  ['ST_CD', 'ST-CD'], ['ST_NM', 'ST-NM'], ['OP_DATE', 'OP DATE'], ['STORE_STATUS', 'STORE STATUS'],
  ['RDC_CD', 'RDC_CD'], ['RDC_NM', 'RDC_NM'], ['SEG', 'SEG'], ['DIV', 'DIV'], ['SUB_DIV', 'SUB-DIV'],
  ['MAJ_CAT', 'MAJ-CAT'], ['SSN', 'SSN'], ['FY', 'FY'], ['FY_WEEK', 'FY-WK'],
  ['WK_ST_DT', 'WK START DT'], ['WK_END_DT', 'WK END DT'], ['COVER_DAYS_CM1', 'SALE COVER'],
  ['OP_STK', 'ST-OP STK-Q'], ['BGT_DISP_CL_Q', 'BGT-DISP CL-Q'], ['MBQ', 'BGT-ST CL-MBQ'],
  ['ACT_OP_STK', 'ACT-OP STK-Q'], ['NT_ACT_Q', 'NT ACT-Q'], ['NET_CF', 'NET-CF STK-Q'],
  ['SALE_Q', 'CW-BGT SALE-Q'], ['CW1_SALE_Q', 'CW+1-BGT SALE-Q'], ['CW2_SALE_Q', 'CW+2-BGT SALE-Q'],
  // DC_MBQ (CW+3..CW+6 sale) sits right after TRF-IN, column AB of the client's sheet.
  ['TRF_IN_Q', 'TRF-IN STK-Q'], ['DC_MBQ', 'DC_MBQ'], ['CL_STK', 'BGT-CF CL-STK-Q'], ['NET_ST_CL_STK_Q', 'NET-ST CL-STK-Q'],
  ['ST_CL_EXCESS_Q', 'ST-CL EXCESS-Q'], ['ST_CL_SHORT_Q', 'ST-CL SHORT-Q'],
];
const TRF_EXPORT_SELECT = TRF_EXPORT_COLS.map(([col, label]) => `${col} AS "${label}"`).join(', ');

router.get('/export-csv', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const { fyYear, fyWeek } = req.query;
  const { where, binds } = planFilters(req.query);
  await streamCsv(res, {
    sql: `SELECT ${TRF_EXPORT_SELECT} FROM ${GLD}.TRF_IN_PLAN ${where} ORDER BY FY_YEAR, FY_WEEK, ST_CD, MAJ_CAT`,
    binds,
    filename: `TRF_IN_PLAN_${fyYear || 'all'}_W${fyWeek || 'all'}.csv`,
  });
}));

/* One streaming CSV writer for every export in this file. Emits the header from
   the first row's keys, exactly like the original, and 404s an empty result the
   same way — but only ONE row is ever in memory. */
async function streamCsv(res, { sql, binds, filename }) {
  let wrote = 0;
  let headers = null;
  const cell = v => {
    if (v === null || v === undefined) return '';
    if (v instanceof Date) return toYMD(v);
    const s = String(v);
    // The original only quotes on a comma. Quotes and newlines are added here:
    // an unquoted embedded newline produces a silently truncated CSV.
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  await sf.stream(sql, binds, (row) => {
    if (!headers) {
      headers = Object.keys(row);
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.write(headers.join(',') + '\r\n');
    }
    res.write(headers.map(h => cell(row[h])).join(',') + '\r\n');
    wrote++;
  });
  if (!wrote) return res.status(404).json({ error: 'No data to export' });
  res.end();
}

/* ── /reset ────────────────────────────────────────────────────────────────
   WAS: a bare `DELETE /reset` that ran TRUNCATE TABLE with no body and no
   confirmation. An automated probe list hit it, it answered 200, and 3,064 rows
   of AKS_GOLD.TRF_IN_PLAN — the entire parity result — were gone. Recovered
   only through Snowflake Time Travel.

   NOW: registerReset() requires a body naming the exact target and the intent,
   scopes the delete by default, and refuses a bare DELETE with a 400 that
   states what it would have destroyed. GET /reset describes it without doing
   it. See akash/aksReset.js for the full reasoning — this is the single most
   dangerous route in the module and the guard lives in one place so the monthly
   and Purchase Plan twins cannot drift from it.
   ------------------------------------------------------------------------- */
registerReset(router, {
  path: '/reset',
  perm: requirePermission(PERM_VIEW),
  what: 'the weekly Transfer In plan',
  rebuild: 'POST /execute (or /execute-full) re-runs the Snowflake compute for a week range.',
  targets: [{
    table: `${GLD}.TRF_IN_PLAN`,
    scopeCols: ['FY_YEAR', 'FY_WEEK', 'ST_CD', 'MAJ_CAT', 'RDC_CD'],
  }],
});

/* ── RUN MONITOR (weekly) ────────────────────────────────────────────────────
   The monthly page's "done · 17 Sep 11:05 → 11:12 · took 6m 27s · rows · data
   written" strip, for the weekly pair. Same two sources, same reasons (see RUN
   MONITOR in transferInMonth.js):
     AKS_OPS.AKS_COMPUTE_JOBS  the RUN - written by ml-engine run_transfer_in /
                               run_purchase_plan as JOB_TYPE 'WK_TRF_IN' /
                               'WK_PURCHASE' (the monthly engines use 'TRF_IN' /
                               'PURCHASE', so neither page lists the other's runs)
     MAX(CREATED_AT)           the DATA - when the rows now in GOLD were written.
   TIMEZONE: unlike MTF_IN_PLAN, the weekly CREATED_AT is already IST (the
   algorithms stamp utils.ist.now_ist()), so it is formatted, NOT converted.
   Times go out as strings so neither the driver nor the browser shifts them. */
const WK_JOBS_TBL = `${sf.SCHEMA.OPS}.AKS_COMPUTE_JOBS`;
const WK_JOB_TYPE_OF = { trf: 'WK_TRF_IN', pp: 'WK_PURCHASE' };
const WK_IST_TXT = (col) => `TO_VARCHAR(${col}, 'YYYY-MM-DD HH24:MI:SS')`;
const WK_NOW_IST = `CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ`;
const WK_AGE_SEC = (col) => `DATEDIFF('second', ${col}, ${WK_NOW_IST})`;
const WK_JOB_SELECT = `
  SELECT JOB_ID, JOB_TYPE, STATUS, STAGE, PCT, ROWS_DONE, COMBOS, TOTAL_ROWS,
         ELAPSED_MS, ERROR_MSG,
         ${WK_IST_TXT('STARTED_AT')} AS STARTED_AT_TXT,
         ${WK_IST_TXT('UPDATED_AT')} AS UPDATED_AT_TXT,
         ${WK_AGE_SEC('STARTED_AT')} AS STARTED_AGO,
         ${WK_AGE_SEC('UPDATED_AT')} AS UPDATED_AGO
    FROM ${WK_JOBS_TBL}`;

// Same shape as transferInMonth.js jobRow(), which RunLine / RunHistory read.
function wkJobRow(r) {
  if (!r) return null;
  return {
    jobId: r.JOB_ID,
    type: r.JOB_TYPE,
    status: r.STATUS,
    stage: r.STAGE || '',
    pct: Number(r.PCT) || 0,
    rows: Number(r.TOTAL_ROWS || r.ROWS_DONE) || 0,
    combos: Number(r.COMBOS) || 0,
    elapsedMs: r.ELAPSED_MS == null ? null : Number(r.ELAPSED_MS),
    error: r.ERROR_MSG || null,
    startedAt: r.STARTED_AT_TXT || null,
    endedAt: r.STATUS === 'running' ? null : (r.UPDATED_AT_TXT || null),
    startedAgoSec: r.STARTED_AGO == null ? null : Number(r.STARTED_AGO),
    updatedAgoSec: r.UPDATED_AGO == null ? null : Number(r.UPDATED_AGO),
  };
}

// The newest run of each weekly engine. The job table is created by the first
// compute, so a missing table means "never run", not an error.
async function wkLastRuns() {
  try {
    const rows = await sf.query(`
      SELECT * FROM (${WK_JOB_SELECT}
        WHERE JOB_TYPE IN ('WK_TRF_IN', 'WK_PURCHASE')
        QUALIFY ROW_NUMBER() OVER (PARTITION BY JOB_TYPE ORDER BY STARTED_AT DESC) = 1)`);
    const by = {};
    for (const r of rows) by[r.JOB_TYPE] = wkJobRow(r);
    return { trf: by.WK_TRF_IN || null, pp: by.WK_PURCHASE || null };
  } catch (err) {
    return { trf: null, pp: null, unavailable: err.message };
  }
}

/* ── GET /live-status ──────────────────────────────────────────────────────
   Row counts, plus the run monitor (lastRun / lastWritten) - the same fields
   the monthly page's status card shows.
   ------------------------------------------------------------------------- */
router.get('/live-status', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const [row, runs] = await Promise.all([
    sf.queryOne(`
    SELECT
      (SELECT COUNT(*) FROM ${GLD}.TRF_IN_PLAN)                 AS TRF_ROWS,
      (SELECT COUNT(DISTINCT ST_CD) FROM ${GLD}.TRF_IN_PLAN)    AS STORES_DONE,
      (SELECT COUNT(*) FROM ${GLD}.PURCHASE_PLAN)               AS PP_ROWS,
      (SELECT COUNT(*) FROM ${SLV}.SLV_TRF_STORE_MASTER
         WHERE STATUS IS NULL OR STATUS NOT IN ('CLOSED', 'INACTIVE')) AS TOTAL_STORES,
      (SELECT ${WK_IST_TXT('MAX(CREATED_AT)')} FROM ${GLD}.TRF_IN_PLAN)   AS TRF_WRITTEN,
      (SELECT ${WK_IST_TXT('MAX(CREATED_AT)')} FROM ${GLD}.PURCHASE_PLAN) AS PP_WRITTEN`),
    wkLastRuns(),
  ]);
  res.json({
    trfRows:     Number(row.TRF_ROWS)     || 0,
    storesDone:  Number(row.STORES_DONE)  || 0,
    ppRows:      Number(row.PP_ROWS)      || 0,
    totalStores: Number(row.TOTAL_STORES) || 0,
    lastRun: runs,
    lastWritten: { trf: row.TRF_WRITTEN || null, pp: row.PP_WRITTEN || null },
  });
}));

/* ── GET /run-history?type=trf|pp|all&limit=12 ─────────────────────────────
   "Show recent runs" - read only when the panel is opened, so the 30 s status
   poll stays one query. */
router.get('/run-history', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 50);
  const kind = String(req.query.type || 'all').toLowerCase();
  const types = WK_JOB_TYPE_OF[kind] ? [WK_JOB_TYPE_OF[kind]] : Object.values(WK_JOB_TYPE_OF);
  try {
    const rows = await sf.query(
      `${WK_JOB_SELECT} WHERE JOB_TYPE IN (${types.map(t => `'${t}'`).join(', ')})
        ORDER BY STARTED_AT DESC LIMIT ${limit}`);
    res.json({ runs: rows.map(wkJobRow) });
  } catch (err) {
    res.json({ runs: [], unavailable: err.message });
  }
}));

/* ── GET /input-status ─────────────────────────────────────────────────────
   Row counts for the 12 sub-level inputs, in the original's nested shape. The
   original hard-codes the four dimensions three times; this loops the registry
   list, so a fifth weekly dimension would appear automatically.
   ------------------------------------------------------------------------- */
router.get('/input-status', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const safeCount = async (logical) => {
    try { return Number(await sf.scalar(`SELECT COUNT(*) FROM ${SLV}.${promote.spec(logical).silver}`)); }
    catch { return 0; }   // the original swallows a missing table as 0
  };
  const out = { contribution: {}, subStoreStock: {}, subDcStock: {} };
  for (const d of DIMS) {
    const k = d.toLowerCase();
    out.contribution[`cont_${k}`]         = await safeCount(`TRF_CONT_${d}`);
    out.subStoreStock[`sub_st_stk_${k}`]  = await safeCount(`TRF_SUB_ST_STK_${d}`);
    out.subDcStock[`sub_dc_stk_${k}`]     = await safeCount(`TRF_SUB_DC_STK_${d}`);
  }
  res.json(out);
}));

/* ============================================================================
   SUB-LEVEL OUTPUT — AKS_GOLD.SUB_LEVEL_TRF_PLAN / SUB_LEVEL_PP_PLAN
   ========================================================================== */
const SUB_TRF_COLS = ['LEVEL', 'ST_CD', 'ST_NM', 'RDC_CD', 'MAJ_CAT', 'SSN', 'FY_YEAR', 'FY_WEEK',
  'WK_ST_DT', 'WK_END_DT', 'YEAR_WEEK', 'SUB_VALUE', 'CONT_PCT', 'BGT_DISP_CL_Q', 'CM_BGT_SALE_Q',
  'CM1_BGT_SALE_Q', 'TRF_IN_STK_Q', 'DC_MBQ', 'BGT_TTL_CF_OP_STK_Q', 'BGT_TTL_CF_CL_STK_Q',
  'BGT_ST_CL_MBQ', 'ST_CL_EXCESS_Q', 'ST_CL_SHORT_Q'];

const SUB_PP_COLS = ['LEVEL', 'RDC_CD', 'RDC_NM', 'MAJ_CAT', 'SSN', 'FY_YEAR', 'FY_WEEK',
  'WK_ST_DT', 'WK_END_DT', 'YEAR_WEEK', 'SUB_VALUE', 'BGT_DISP_CL_Q', 'CW_BGT_SALE_Q',
  'CW1_BGT_SALE_Q', 'CW2_BGT_SALE_Q', 'CW3_BGT_SALE_Q', 'CW4_BGT_SALE_Q', 'BGT_PUR_Q_INIT',
  'BGT_DC_CL_STK_Q', 'BGT_DC_CL_MBQ', 'BGT_DC_MBQ_SALE', 'DC_STK_EXCESS_Q', 'DC_STK_SHORT_Q'];

function subWhere(q, { store }) {
  const conds = ['LEVEL = @lvl'];
  const binds = { lvl: String(q.level || 'MVGR').toUpperCase() };
  if (q.fyYear) { conds.push('FY_YEAR = @fy'); binds.fy = parseInt(q.fyYear, 10); }
  if (q.fyWeek) { conds.push('FY_WEEK = @wk'); binds.wk = parseInt(q.fyWeek, 10); }
  if (store && q.stCd)   { conds.push('ST_CD = @st');   binds.st = String(q.stCd); }
  if (!store && q.rdcCd) { conds.push('RDC_CD = @rdc'); binds.rdc = String(q.rdcCd); }
  if (q.majCat) { conds.push('MAJ_CAT = @mc'); binds.mc = String(q.majCat); }
  return { where: 'WHERE ' + conds.join(' AND '), binds };
}

function subReader({ table, cols, store, orderBy }) {
  return asyncHandler(async (req, res) => {
    const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(500, parseInt(req.query.pageSize, 10) || 100);
    const { where, binds } = subWhere(req.query, { store });
    try {
      const total = Number(await sf.scalar(`SELECT COUNT(*) FROM ${GLD}.${table} ${where}`, binds));
      const rows = await sf.query(
        `SELECT ${cols.map(sf.q).join(', ')} FROM ${GLD}.${table} ${where}
         ORDER BY ${orderBy} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, binds);
      res.json({ rows, total, page, pageSize });
    } catch (err) {
      // The original returns 500 with the message here rather than throwing.
      res.status(500).json({ error: err.message });
    }
  });
}

router.get('/output-sublevel', requirePermission(PERM_VIEW), subReader({
  table: 'SUB_LEVEL_TRF_PLAN', cols: SUB_TRF_COLS, store: true,
  orderBy: 'ST_CD, FY_YEAR, FY_WEEK, SUB_VALUE',
}));
router.get('/output-sublevel-pp', requirePermission(PERM_VIEW), subReader({
  table: 'SUB_LEVEL_PP_PLAN', cols: SUB_PP_COLS, store: false,
  orderBy: 'RDC_CD, FY_YEAR, FY_WEEK, SUB_VALUE',
}));

// Same guard, the paired sub-level tables. `optional:true` reproduces the
// original's TRUNCATE ... IF EXISTS: a table that was never created is skipped,
// not a 500.
registerReset(router, {
  path: '/reset-sublevel',
  perm: requirePermission(PERM_VIEW),
  what: 'the weekly sub-level Transfer In and Purchase Plan output',
  rebuild: 'POST /execute-sublevel re-runs the Snowflake sub-level compute.',
  targets: [
    { table: `${GLD}.SUB_LEVEL_TRF_PLAN`, optional: true, scopeCols: ['LEVEL', 'FY_YEAR', 'FY_WEEK', 'ST_CD', 'MAJ_CAT'] },
    { table: `${GLD}.SUB_LEVEL_PP_PLAN`,  optional: true, scopeCols: ['LEVEL', 'FY_YEAR', 'FY_WEEK', 'RDC_CD', 'MAJ_CAT'] },
  ],
});

/* /reset-sublevel-level — clear ONE level. Kept as its own route because the
   live page calls it with ?level=MVGR, but the delete itself now goes through
   the same guard: the level moves from the query string into the confirmed
   `scope`, so it can no longer fire from a URL alone. */
router.delete('/reset-sublevel-level', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  if (!req.query.level) return res.status(400).json({ error: 'level is required' });
  const lvl = String(req.query.level).toUpperCase();
  const token = `${GLD}.SUB_LEVEL_TRF_PLAN,${GLD}.SUB_LEVEL_PP_PLAN`;
  if (String((req.body || {}).confirm || '') !== token) {
    return res.status(400).json({
      error: `A level reset requires a confirmation payload: {"confirm":"${token}"}.`,
      refused: true, target: token, level: lvl,
      note: 'Destructive routes on the mirror are never fireable by URL alone.',
    });
  }
  const before = Number(await sf.scalar(
    `SELECT COUNT(*) FROM ${GLD}.SUB_LEVEL_TRF_PLAN WHERE LEVEL = @l`, { l: lvl }).catch(() => 0));
  await sf.batch([
    { sql: `DELETE FROM ${GLD}.SUB_LEVEL_TRF_PLAN WHERE LEVEL = @l`, params: { l: lvl } },
    { sql: `DELETE FROM ${GLD}.SUB_LEVEL_PP_PLAN  WHERE LEVEL = @l`, params: { l: lvl } },
  ]);
  res.json({ ok: true, level: lvl, trfRowsBefore: before });
}));

router.get('/output-status-by-level', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const safe = async (sql) => { try { return await sf.query(sql); } catch { return []; } };
  const [trfRows, ppRows] = await Promise.all([
    safe(`SELECT LEVEL, COUNT(*) AS CNT FROM ${GLD}.SUB_LEVEL_TRF_PLAN GROUP BY LEVEL`),
    safe(`SELECT LEVEL, COUNT(*) AS CNT FROM ${GLD}.SUB_LEVEL_PP_PLAN  GROUP BY LEVEL`),
  ]);
  const trf = {}, pp = {};
  trfRows.forEach(r => { trf[r.LEVEL] = Number(r.CNT); });
  ppRows.forEach(r => { pp[r.LEVEL] = Number(r.CNT); });
  res.json({ trf, pp });
}));

router.get('/export-sublevel-csv', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const level = String(req.query.level || 'MVGR').toUpperCase();
  const { where, binds } = subWhere(req.query, { store: true });
  await streamCsv(res, {
    sql: `SELECT * FROM ${GLD}.SUB_LEVEL_TRF_PLAN ${where}
          ORDER BY ST_CD, FY_YEAR, FY_WEEK, SUB_VALUE`,
    binds,
    filename: `SUB_TRF_${level}_${req.query.fyYear || 'all'}_W${req.query.fyWeek || 'all'}.csv`,
  });
}));

router.get('/export-sublevel-pp-csv', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const level = String(req.query.level || 'MVGR').toUpperCase();
  const { where, binds } = subWhere(req.query, { store: false });
  await streamCsv(res, {
    sql: `SELECT * FROM ${GLD}.SUB_LEVEL_PP_PLAN ${where}
          ORDER BY RDC_CD, FY_YEAR, FY_WEEK, SUB_VALUE`,
    binds,
    filename: `SUB_PP_${level}_${req.query.fyYear || 'all'}_W${req.query.fyWeek || 'all'}.csv`,
  });
}));

/* ── GET /output-pp-sf — PURCHASE_PLAN read (alias of /api/aks-pp/output) ─── */
router.get('/output-pp-sf', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(500, parseInt(req.query.pageSize, 10) || 100);
  const { where, binds } = planFilters(req.query, { store: false });
  const total = Number(await sf.scalar(`SELECT COUNT(*) FROM ${GLD}.PURCHASE_PLAN ${where}`, binds));
  const rows = await sf.query(
    `SELECT * FROM ${GLD}.PURCHASE_PLAN ${where}
     ORDER BY RDC_CD, FY_YEAR, FY_WEEK LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, binds);
  res.json({ rows, total, page, pageSize });
}));

/* ============================================================================
   SNOWFLAKE PROBES — the /sf-* pair, retargeted at AKS_*
   ========================================================================== */
router.get('/sf-ping', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  try {
    const row = await sf.queryOne(`
      SELECT CURRENT_USER() AS U, CURRENT_DATABASE() AS DB,
             CURRENT_SCHEMA() AS SCH, CURRENT_WAREHOUSE() AS WH`);
    res.json({ ok: true, rows: [row] });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message, sfqid: err.sfqid || null });
  }
}));

router.get('/sf-tables', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const q = (req.query.q || '').toUpperCase();
  const binds = {};
  let filter = '';
  if (q) { filter = ' AND TABLE_NAME ILIKE @q'; binds.q = `%${q}%`; }
  const rows = await sf.query(
    `SELECT TABLE_NAME FROM ${sf.CFG.database}.INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = 'AKS_SILVER'${filter} ORDER BY TABLE_NAME`, binds);
  res.json(rows.map(r => r.TABLE_NAME));
}));

/* ============================================================================
   SYNC — V2RETAIL.GOLD -> AKS_BRONZE -> AKS_SILVER
   ----------------------------------------------------------------------------
   Fire-and-forget with an in-memory job map, exactly like the original
   (POST returns { jobId, status }, the page polls /sync-status/:jobId).

   The read is STREAMED into bulkLoad rather than buffered: the original calls
   sfQueryRows() which materialises every row, and QTY_SALE_QTY is a 250k x 50
   result — the pattern that OOM-killed this service before (lesson 5).
   ========================================================================== */
const syncJobs = new Map();
let jobSeq = 0;

async function runSyncJob(jobId, slug) {
  const job = syncJobs.get(jobId);
  const src = GOLD_SOURCES[slug];
  const c = cfg(slug);
  const user = job.user;
  const loadId = ops.newId();
  const syncId = await ops.syncStart({
    syncType: `trfin_wk_${slug}`, fy: null,
    scope: { source: `GOLD.${src.object}`, target: c.spec.silver }, triggeredBy: user,
  });
  const started = Date.now();

  try {
    job.phase = 'connecting';
    // Fail with a specific, actionable error rather than a raw
    // "Object does not exist" — 16 of these 19 GOLD objects are missing today
    // and the useful output is WHICH one and WHO owns it.
    const exists = Number(await sf.scalar(`
      SELECT COUNT(*) FROM ${sf.CFG.database}.INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = 'GOLD' AND TABLE_NAME = @t`, { t: src.object }));
    if (!exists) {
      throw new Error(
        `V2RETAIL.GOLD.${src.object} does not exist. This module READS that schema — it is owned ` +
        `by another pipeline and is deliberately not copied into the medallion (plan decision D7). ` +
        `The sync cannot run until the owning team publishes it. Upload the file instead: ` +
        `POST /api/aks-trfin/upload/${slug}.`);
    }

    job.phase = 'querying';
    const nowTs = new Date();
    let sourceRows = 0;
    // Bounded-queue async iterator, the pattern from masterDataSync.js: peak
    // memory is QUEUE_MAX rows no matter how large the source is.
    const QUEUE_MAX = 20_000;
    const queue = [];
    let done = false, failed = null, wake = null;
    const signal = () => { if (wake) { const w = wake; wake = null; w(); } };

    const producer = sf.stream(src.sql, {}, (row) => {
      sourceRows++;
      queue.push([
        ...src.cols.map(col => coerceForLoad(col, row[col.toUpperCase()] ?? row[col])),
        loadId, nowTs, `GOLD.${src.object}`, user || 'sync',
      ]);
      job.rowCount = sourceRows;
      signal();
      if (queue.length >= QUEUE_MAX) {
        // sf.stream honours a returned promise as backpressure.
        return new Promise(r => {
          const tick = () => (queue.length < QUEUE_MAX / 2 ? r() : setTimeout(tick, 20));
          tick();
        });
      }
    }, { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' })
      .then(() => { done = true; signal(); })
      .catch(e => { failed = e; done = true; signal(); });

    const rowStream = (async function* () {
      for (;;) {
        if (failed) throw failed;
        if (queue.length) { yield queue.shift(); continue; }
        if (done) return;
        await new Promise(r => { wake = r; });
      }
    })();

    job.phase = 'inserting';
    const load = await sf.bulkLoad({
      table: `${sf.SCHEMA.BRONZE}.${c.spec.bronze}`,
      columns: [...src.cols, 'LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY'].map(sf.q),
      rows: rowStream,
    });
    await producer;

    job.phase = 'promoting';
    const report = await promoteOrFail(c, { loadId, user, trigger: 'sync' });

    await ops.syncFinish(syncId, {
      status: 'SUCCESS', sourceRows, rowsSynced: load.rowsLoaded,
      promoteId: report._promoteId, startedMs: started,
    });
    job.rowCount = load.rowsLoaded;
    job.status = 'done';
    job.phase = 'complete';
    job.finishedAt = new Date().toISOString();
  } catch (err) {
    const detail = [err.message, err.code, err.sqlState].filter(Boolean).join(' | ');
    console.error(`[aks-trfin/sync] ${slug} FAILED: ${detail}`);
    await ops.syncFinish(syncId, { status: 'FAILED', error: detail, startedMs: started });
    job.status = 'error';
    job.phase = 'failed';
    job.error = detail;
    job.finishedAt = new Date().toISOString();
  }
}

// Weekly TRF-IN uploaders removed 10-Nov-2026 (operator). Registered first, so it answers
// before the original handler below; the tables keep their last load and stay readable.
router.post('/sync/:table', requirePermission(PERM_UPLOAD), (req, res) => res.status(410).json({ error: 'The weekly TRF-IN uploader was removed on 10-Nov-2026.' }));
router.post('/sync/:table', requirePermission(PERM_UPLOAD), asyncHandler(async (req, res) => {
  const slug = req.params.table;
  if (!GOLD_SOURCES[slug]) {
    return res.status(400).json({ error: `No sync config for table: ${slug}` });
  }
  cfg(slug);   // 400s an unknown target before a job id is handed out
  const jobId = `sf_${++jobSeq}_${Date.now()}`;
  syncJobs.set(jobId, {
    status: 'running', phase: 'starting', rowCount: 0, error: null,
    startedAt: new Date().toISOString(), finishedAt: null, table: slug,
    user: (req.user && req.user.username) || null,
  });
  res.json({ jobId, status: 'running' });
  setImmediate(() => { runSyncJob(jobId, slug).catch(() => { /* recorded on the job + SYNC_LOG */ }); });
}));

router.get('/sync-status/:jobId', requirePermission(PERM_VIEW), (req, res) => {
  const job = syncJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const { user, ...safe } = job;   // the operator name is not part of the contract
  res.json(safe);
});

/* ============================================================================
   REFRESH A DERIVED SNAPSHOT — the "Re-run" button on the view-only panels
   ----------------------------------------------------------------------------
   Two of this page's read-only datasets are SNAPSHOTS, not views: a proc
   TRUNCATEs and rebuilds them, so they go stale the moment their source moves.
   The page used to state that as prose the operator had to act on by hand
   ("re-run SP_AKS_TRF_STORE_STOCK_FROM_STOCK_DATA after each month-end close"),
   which meant opening a Snowflake worksheet. This is that instruction, wired.

   NOT every read-only dataset belongs here. sale_qty (V_AKS_TRF_SALE_QTY) and
   rev_disp_qty (V_AKS_TRF_REV_DISP_QTY) are VIEWS — they already follow their
   sources, so a "refresh" button on them would be a no-op that implies the data
   had been stale. Only the two entries below have a proc, and the map is the
   guard: an unlisted slug is a 400, never a constructed CALL.

   ARGUMENTS ARE NOT INTERCHANGEABLE, and this was read from the live DDL rather
   than assumed:
     SP_AKS_TRF_DISP_QTY_FROM_SPACE_PLAN(P_FY_YEAR NUMBER)      -- NO default
     SP_AKS_TRF_STORE_STOCK_FROM_STOCK_DATA(P_AS_OF DATE DEFAULT NULL)
   So FY year is required — defaulted here from the week calendar, not from the
   server clock, because the fiscal year is data and the Snowflake session runs
   on America/Los_Angeles — while as-of may be omitted, in which case the proc
   picks IST today itself. Both are bound, never interpolated.

   BOTH PROCS CAN ANSWER "REFUSED: ..." WITHOUT FAILING. They return VARCHAR, and
   a missing closing snapshot or a Space Plan with no ACCEPTED run is a deliberate
   refusal — the proc declines rather than silently substituting another date or
   writing zeroes. That is HTTP 200 with ok:false here, because it is neither a
   server fault nor a success, and reporting it as either would be a lie. The UI
   shows the proc's own sentence.
   ========================================================================== */
const REFRESH_PROCS = {
  disp_qty: {
    proc: 'SP_AKS_TRF_DISP_QTY_FROM_SPACE_PLAN',
    label: 'Display Qty from the Monthly Transfer In plan (Display Qty upload)',   // db-scripts/517
    // Rebuilt for ONE fiscal year per call — the proc's week grid is FY-scoped.
    arg: { name: 'fyYear', bind: 'fy', sql: '@fy', required: true },
    when: 'after the Monthly Display Qty upload changes',
  },
  /* These two materialise a VIEW rather than deriving from Bronze, so "Generate" is
     the honest verb for them — there is no upstream load to wait for, only the view's
     own inputs. Both procs SELECT the view instead of re-typing its logic, so the
     snapshot cannot drift from the rule the view defines. */
  sale_qty: {
    proc: 'SP_AKS_TRF_SALE_QTY_BUILD',
    label: 'Sale Qty from the Day Wise Plan',
    arg: { name: 'fyYear', bind: 'fy', sql: '@fy', required: true },
    when: 'after the Month Plan or Day Wise Plan changes',
  },
  rev_disp_qty: {
    proc: 'SP_AKS_TRF_REV_DISP_QTY_BUILD',
    label: 'Revised Disp Qty — the seasonal cap',
    arg: { name: 'fyYear', bind: 'fy', sql: '@fy', required: true },
    when: 'after Display Qty or Sale Qty is rebuilt',
  },
  /* dc_stock has no Generate any more (2026-09-24): it reads the Monthly upload through
     a view (db-scripts/396), so there is nothing to rebuild. SP_AKS_TRF_DC_STOCK_BUILD
     and AKS_TRF_DC_STOCK_DERIVED are left in place, unread. */
  del_pending: {
    proc: 'SP_AKS_TRF_DEL_PENDING_WK_BUILD',
    label: 'Delivery Pending, week-wise, from EKET open schedule lines',
    arg: { name: 'fyYear', bind: 'fy', sql: '@fy', required: true },
    when: 'to re-read open POs for a fiscal year',
  },
  /* store_stock has no Re-run any more (2026-09-24), same as dc_stock: it reads the
     Monthly upload through a view (db-scripts/397). SP_AKS_TRF_STORE_STOCK_FROM_STOCK_DATA
     and AKS_TRF_STORE_STOCK_DERIVED are left in place, unread. */
};

/* One rebuild per dataset at a time. Each proc TRUNCATEs its target before
   re-inserting, so two overlapping calls would leave one of them reading a table
   the other had just emptied. In-process only, which is honest about its scope:
   it stops the double-click that actually happens, not a second server. */
const refreshInFlight = new Map();   // slug -> { startedAt, by }

/* The app's current fiscal year, from the week calendar — the same object the
   engines read. The year whose weeks contain today (IST), falling back to
   MAX(FY_YEAR) only when the calendar does not cover today. Plain MAX was wrong
   once FY 2027 was loaded a year ahead (2026-09-24): every default jumped to it. */
async function currentFyYear() {
  return (await currentFyFromCalendar()) ?? Number(await sf.scalar(
    `SELECT MAX(FY_YEAR) FROM ${SLV}.V_AKS_TRF_WEEK_CALENDAR`));
}

/* The fiscal year the app is actually IN — the one whose week range contains today.
   NOT MAX(FY_YEAR), which is what the picker used to pre-select and is the reason
   this page's Re-run buttons answered REFUSED on first click: the calendar is
   maintained a year ahead, so FY 2027 exists today but does not begin until
   31 Mar 2027. Nothing is in it — no open PO carries a delivery date that far out,
   no Day Wise Plan has been generated for it, no Space Plan run accepted — so every
   proc correctly refused a year the operator never chose, having been offered it
   already selected.

   Today is read in IST inside Snowflake rather than from this process's clock: the
   session runs on America/Los_Angeles, which is the wrong side of a fiscal-year
   boundary for the twelve and a half hours that matter most.

   Returns null when the calendar does not cover today (it has run out, or today sits
   in a gap between two fiscal years), and the caller then keeps the newest year. */
async function currentFyFromCalendar() {
  const [row] = await sf.query(
    `SELECT MAX(FY_YEAR) AS FY FROM ${SLV}.V_AKS_TRF_WEEK_CALENDAR
      WHERE CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::DATE
            BETWEEN WK_ST_DT AND WK_END_DT`);
  return (row && row.FY != null) ? Number(row.FY) : null;
}

/* The CHOICES for a slug's argument, so the UI offers a picker instead of a free
   text box. Both lists are read from data, never generated from a range:

   disp_qty  -> the fiscal years the week calendar actually defines. A year the
                calendar does not cover would build an empty week grid and write
                nothing, silently.

   store_stock -> one entry per month-end snapshot that EXISTS in
                BRONZE.ET_STOCK_DATA. This is the point: the proc REFUSES when the
                closing date has no snapshot, so offering only the months that do
                turns a refusal into an option that was never on screen. 17 exist
                today (2025-03-31 .. 2026-07-31) — nothing like a contiguous range,
                which is exactly why this is a query.

                The value is the FIRST of the as-of month, not a day the operator
                picked. The proc derives closing = LAST_DAY(as_of - 1 month), so any
                day in the month gives the same answer, and pinning it to the 1st
                also sidesteps the IST/US-timezone month-boundary trap the proc's
                own comment warns about. The label names both dates, because
                "Aug 2026" meaning "31 Jul 2026 stock" is the one thing about this
                proc that surprises people. */
async function derivedOptions(slug) {
  if (slug === 'disp_qty' || slug === 'sale_qty' || slug === 'rev_disp_qty'
      || slug === 'del_pending') {
    const rows = await sf.query(
      `SELECT DISTINCT FY_YEAR FROM ${SLV}.V_AKS_TRF_WEEK_CALENDAR
       WHERE FY_YEAR IS NOT NULL ORDER BY FY_YEAR DESC`);
    return rows.map(r => ({ value: Number(r.FY_YEAR), label: `FY ${r.FY_YEAR}` }));
  }
  if (slug === 'store_stock' || slug === 'dc_stock') {
    const rows = await sf.query(
      `SELECT TO_VARCHAR(DATE_TRUNC('month', DATEADD(month, 1, C)), 'YYYY-MM-DD') AS AS_OF,
              TO_VARCHAR(DATEADD(month, 1, C), 'Mon YYYY')                        AS AS_OF_LABEL,
              TO_VARCHAR(C, 'DD Mon YYYY')                                        AS CLOSING_LABEL
       FROM (SELECT DISTINCT STOCK_DATE::DATE AS C FROM ${sf.CFG.database}.BRONZE.ET_STOCK_DATA
             WHERE STOCK_DATE::DATE = LAST_DAY(STOCK_DATE::DATE))
       ORDER BY 1 DESC`);
    return rows.map(r => ({
      value: r.AS_OF,
      label: `${r.AS_OF_LABEL} — closing ${r.CLOSING_LABEL}`,
    }));
  }
  return [];
}

/* GET /derived/:slug — is this dataset refreshable, and how stale is it?
   Answers for EVERY slug on the page, so the UI asks one question instead of
   hard-coding which datasets have a button. */
router.get('/derived/:slug', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const slug = String(req.params.slug || '');
  const c = TABLE_CFG[slug];
  if (!c) return res.status(404).json({ error: `Unknown table '${slug}'` });
  const spec = REFRESH_PROCS[slug];
  if (!spec) {
    return res.json({
      slug, refreshable: false,
      reason: (c.derived || c.readSilver)
        ? 'This dataset is a view — it follows its sources automatically, so there is nothing to re-run.'
        : 'This dataset is uploaded, not derived.',
    });
  }
  const tbl = `${SLV}.${c.readSilver}`;
  // REFRESHED_AT is on both derived tables; SOURCE_MONTHS is disp_qty's alone and
  // SNAP_DATE store_stock's, so the extra column is chosen per slug rather than
  // selected blind (a missing column is a hard SQL error, not a NULL).
  /* Per slug, because a column the table does not have is a hard SQL error, not a
     NULL: disp_qty carries SOURCE_MONTHS, store_stock SNAP_DATE, and the two
     materialised views SOURCE_NOTE. */
  const EXTRA_COL = {
    disp_qty:     ', MAX(SOURCE_MONTHS) AS SOURCE_MONTHS',
    store_stock:  ', MAX(SNAP_DATE)::VARCHAR AS SNAP_DATE',
    sale_qty:     ', MAX(SOURCE_NOTE) AS SOURCE_NOTE',
    rev_disp_qty: ', MAX(SOURCE_NOTE) AS SOURCE_NOTE',
    dc_stock:     ', MAX(SNAP_DATE)::VARCHAR AS SNAP_DATE, MAX(SOURCE_NOTE) AS SOURCE_NOTE',
    del_pending:  ', MAX(SNAP_DATE)::VARCHAR AS SNAP_DATE, MAX(SOURCE_NOTE) AS SOURCE_NOTE',
  };
  const extra = EXTRA_COL[slug] || '';
  const [row] = await sf.query(
    `SELECT COUNT(*) AS ROWS_, MAX(REFRESHED_AT)::VARCHAR AS REFRESHED_AT${extra} FROM ${tbl}`);
  const busy = refreshInFlight.get(slug);
  /* The picker's choices, and which one is selected when the panel opens. */
  const options = await derivedOptions(slug);
  /* The newest entry is the right default for the as-of pickers — the most recent
     month whose closing snapshot has landed. For a FISCAL YEAR it is not, and that
     was a live defect: see currentFyFromCalendar. The year must still be one the
     picker offers, so a calendar that has somehow lost the current year falls back
     rather than pre-selecting a value the dropdown cannot show. */
  let defaultValue = options.length ? options[0].value : null;
  if (spec.arg.name === 'fyYear' && options.length) {
    const curFy = await currentFyFromCalendar();
    if (curFy != null && options.some(o => o.value === curFy)) defaultValue = curFy;
  }
  res.json({
    slug, refreshable: true, proc: spec.proc, label: spec.label, when: spec.when,
    arg: { name: spec.arg.name, required: spec.arg.required },
    options,
    defaultValue,
    rows: Number((row && row.ROWS_) || 0),
    refreshedAt: (row && row.REFRESHED_AT) || null,
    sourceMonths: (row && row.SOURCE_MONTHS) || undefined,
    snapDate: (row && row.SNAP_DATE) || undefined,
    sourceNote: (row && row.SOURCE_NOTE) || undefined,
    running: busy ? { startedAt: busy.startedAt, by: busy.by } : null,
  });
}));

/* POST /derived/:slug/refresh — CALL the proc that rebuilds the snapshot.
   PERM_UPLOAD, not PERM_VIEW: this REPLACES a table the plan computes from, so
   it is a write and is gated like one. */
router.post('/derived/:slug/refresh', requirePermission(PERM_UPLOAD), asyncHandler(async (req, res) => {
  const slug = String(req.params.slug || '');
  const spec = REFRESH_PROCS[slug];
  if (!spec) {
    return res.status(400).json({
      error: `'${slug}' has no refresh procedure. Only ${Object.keys(REFRESH_PROCS).join(' and ')} `
        + `are snapshots; everything else on this page is either uploaded or a view that `
        + `follows its sources on its own.`,
    });
  }

  const busy = refreshInFlight.get(slug);
  if (busy) {
    return res.status(409).json({
      ok: false, alreadyRunning: true,
      error: `${spec.proc} is already running (started ${busy.startedAt}). It rebuilds the whole `
        + `table, so a second call would collide with the first — wait for it to finish.`,
    });
  }

  const raw = (req.body || {})[spec.arg.name];
  const binds = {};
  let argSql = '';
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    if (spec.arg.name === 'fyYear') {
      const n = Number(raw);
      if (!Number.isInteger(n)) {
        return res.status(400).json({ error: `fyYear must be a whole number, got '${raw}'` });
      }
      binds[spec.arg.bind] = n;
    } else {
      // Validated here rather than passed to a proc that would accept a garbage
      // string and rebuild against a month nobody asked for.
      const d = String(raw).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
        return res.status(400).json({ error: `asOf must be YYYY-MM-DD, got '${d}'` });
      }
      binds[spec.arg.bind] = d;
    }
    argSql = spec.arg.sql;
  } else if (spec.arg.required) {
    // Required and not supplied: default it rather than fail, so the button works
    // with no form input in the normal case.
    binds[spec.arg.bind] = await currentFyYear();
    argSql = spec.arg.sql;
  }

  const startedAt = new Date().toISOString();
  const by = (req.user && req.user.username) || 'system';
  refreshInFlight.set(slug, { startedAt, by });
  const t0 = Date.now();
  try {
    const rows = await sf.query(`CALL ${SLV}.${spec.proc}(${argSql})`,
      Object.keys(binds).length ? binds : undefined);
    // A Snowflake CALL answers one row, one column, named after the proc — so the
    // value is read positionally rather than by a column name we would be guessing.
    const first = (rows && rows[0]) || {};
    const message = String(Object.values(first)[0] != null ? Object.values(first)[0] : '');
    const elapsedMs = Date.now() - t0;
    if (/^REFUSED\b/i.test(message.trim())) {
      // The proc declined on purpose. 200 + ok:false — nothing broke (not a 500)
      // and nothing was rebuilt (not a success).
      return res.json({ ok: false, refused: true, proc: spec.proc, message, elapsedMs, args: binds });
    }
    return res.json({ ok: true, proc: spec.proc, message, elapsedMs, args: binds });
  } finally {
    refreshInFlight.delete(slug);
  }
}));

/* GET /sync-list — every sync, its GOLD source and whether that source exists.
   Additive: this is the interface-contract report the owning team needs. */
router.get('/sync-list', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const present = new Set((await sf.query(`
    SELECT TABLE_NAME FROM ${sf.CFG.database}.INFORMATION_SCHEMA.TABLES
    WHERE TABLE_SCHEMA = 'GOLD'`)).map(r => r.TABLE_NAME));
  const out = [];
  for (const [slug, src] of Object.entries(GOLD_SOURCES)) {
    const c = cfg(slug);
    let silverRows = null;
    try { silverRows = Number(await sf.scalar(`SELECT COUNT(*) FROM ${SLV}.${c.spec.silver}`)); } catch { /* not created */ }
    out.push({
      key: slug, source: `V2RETAIL.GOLD.${src.object}`, sourceExists: present.has(src.object),
      bronze: `AKS_BRONZE.${c.spec.bronze}`, silver: `AKS_SILVER.${c.spec.silver}`,
      mode: c.spec.mode, silverRows,
    });
  }
  res.json({
    count: out.length,
    missingSources: out.filter(o => !o.sourceExists).map(o => o.source),
    syncs: out,
  });
}));

/* ============================================================================
   COMPUTE — WIRED TO THE SNOWFLAKE ENGINES
   ----------------------------------------------------------------------------
   These used to 501 unless AKS_ML_ENGINE_URL was set, and that switch was a
   trap: ml-engine serves the ORIGINAL SQL Server engines at /compute/* and the
   Snowflake ports at /aks/compute/* ON THE SAME PORT. Setting the variable to
   the obvious http://localhost:8188 and building `${ML_ENGINE}/compute/transfer-in`
   would have pointed AKASH's Execute button at DEMANFORCASTING and returned 200.
   That exact mistake was measured in akash/salePlan.js (185 MB of SQL Server
   rows under an AKASH heading) and is written up as build-status §9.

   So the base is not taken from the environment verbatim. aksMlUrl() appends
   /aks and then re-asserts it on the finished URL, which is why the paths below
   read '/compute/transfer-in' and still cannot reach the MSSQL engine.

   THE ENGINES THESE NOW REACH (all read AKS_SILVER, all write AKS_GOLD):
     /aks/compute/transfer-in     aks_transfer_in.py       -> GOLD.TRF_IN_PLAN
     /aks/compute/sub-level       aks_sub_level_compute.py -> GOLD.SUB_LEVEL_*
     /aks/compute/purchase-plan   aks_purchase_plan.py     -> GOLD.PURCHASE_PLAN
     /aks/compute/run-all-plans   transfer-in then purchase-plan, one week range
   ========================================================================== */
const { aksMlPost, aksMlUrl, aksMlBase } = require('./aksMlEngine');

/* timeoutMs is a TOTAL-ELAPSED budget (aksMlPost -> utils/mlHttp -> node:http).
   The default is 1 h, not 10 min: an all-stores TRF IN run over W01-W53 is
   666 stores x 383 categories x 53 weeks = 13,519,134 rows and was measured at
   869 s on 2026-08-24, and the engines answer nothing until the write is done.
   10 min would abort the socket mid-run — the run would still finish and land
   in AKS_GOLD, but the caller would be told it failed. */
function mlProxy({ path: mlPath, require: required = [], timeoutMs = 3_600_000 }) {
  return asyncHandler(async (req, res) => {
    const body = req.body || {};
    for (const k of required) {
      if (!body[k]) return res.status(400).json({ error: `${required.join(' and ')} are required` });
    }
    return aksMlPost(res, mlPath,
      { ...body, createdBy: body.createdBy || (req.user && req.user.username) || 'system' },
      { timeoutMs });
  });
}

router.post('/execute', requirePermission(PERM_VIEW),
  mlProxy({ path: '/compute/transfer-in', require: ['startWeekId', 'endWeekId'] }));
router.post('/execute-sublevel', requirePermission(PERM_VIEW),
  mlProxy({ path: '/compute/sub-level', require: ['startWeekId', 'endWeekId'] }));
// /execute-sf is the original's Snowflake-side twin of /execute. One store here,
// so the same engine — kept as an alias rather than deleted, as elsewhere.
router.post('/execute-sf', requirePermission(PERM_VIEW),
  mlProxy({ path: '/compute/transfer-in', require: ['startWeekId', 'endWeekId'] }));
router.post('/execute-full', requirePermission(PERM_VIEW),
  mlProxy({ path: '/compute/run-all-plans', timeoutMs: 3_600_000 }));
router.post('/execute-pp-sf', requirePermission(PERM_VIEW),
  mlProxy({ path: '/compute/purchase-plan', require: ['startWeekId', 'endWeekId'] }));

/* GET /execute-engine — additive. Names the engine and proves which half of
   ml-engine this router talks to, without running anything. The one question a
   mirrored compute must always be able to answer. */
router.get('/execute-engine', requirePermission(PERM_VIEW), (req, res) => {
  res.json({
    engine: 'snowflake', target: 'V2RETAIL AKS_SILVER -> AKS_GOLD',
    base: aksMlBase(),
    routes: {
      execute: aksMlUrl('/compute/transfer-in'),
      executeSublevel: aksMlUrl('/compute/sub-level'),
      executeFull: aksMlUrl('/compute/run-all-plans'),
      executePp: aksMlUrl('/compute/purchase-plan'),
    },
  });
});

/* The weekly engines are synchronous — they return {ok,rows,weeks,elapsed_ms}
   from the POST — so there is no job to poll. The original's in-process map
   existed for the same reason and was equally empty. 404 is the honest answer,
   and it is what the live route gives for an unknown job. */
router.get('/execute-status/:jobId', requirePermission(PERM_VIEW), (req, res) => {
  res.status(404).json({
    error: 'Job not found',
    detail: 'The weekly Snowflake engines run synchronously and return their result '
          + 'from POST /execute directly, so no job id is ever issued.',
  });
});

/* The pivot exports remain unported, and deliberately so: ml-engine's
   /export/pivot reads SQL Server and has no /aks twin, so proxying it is the
   one thing this whole file exists to prevent. /export-csv covers the same data
   from AKS_GOLD, streamed. */
for (const p of ['/export-pivot', '/export-sublevel-pivot']) {
  router.get(p, requirePermission(PERM_VIEW), (req, res) => {
    res.status(501).json({
      error:
        'The pivot export is not available on the Snowflake mirror. It is built by the '
        + 'ml-engine route /export/pivot, which reads SQL Server and has no /aks twin — '
        + 'proxying it would put DEMANFORCASTING numbers under an AKASH heading. '
        + 'Use /export-csv, which streams the same rows from AKS_GOLD.',
      mlRoute: '/export/pivot',
      blocked: true,
      alternative: '/export-csv',
    });
  });
}

/* ============================================================================
   Route registration for the table-driven endpoints
   ========================================================================== */
// Weekly TRF-IN uploaders removed 10-Nov-2026 (operator). Registered first, so it answers
// before the original handler below; the tables keep their last load and stay readable.
router.post('/sync/:table', requirePermission(PERM_UPLOAD), (req, res) => res.status(410).json({ error: 'The weekly TRF-IN uploader was removed on 10-Nov-2026.' }));
router.post('/upload/:table', requirePermission(PERM_UPLOAD), upload.single('file'),
  asyncHandler(handleUpload));
// /ref/:table/distinct MUST be registered before /ref/:table, or ':table' would
// swallow 'distinct' as a table name.
router.get('/ref/:table/distinct', requirePermission(PERM_VIEW), asyncHandler(handleRefDistinct));
router.get('/ref/:table',          requirePermission(PERM_VIEW), asyncHandler(handleRef));

/* GET /table-list — what the bulk-upload page lists. Additive, and the quickest
   way to see all 20 targets, their merge modes and their current row counts. */
router.get('/table-list', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  // Every Silver object that exists, in ONE catalogue read rather than one probe
  // per table — the loop below then only issues the COUNT(*)s it needs.
  const present = new Set((await sf.query(
    `SELECT TABLE_NAME FROM ${sf.CFG.database}.INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = 'AKS_SILVER'`).catch(() => [])).map(r => r.TABLE_NAME));

  const out = [];
  for (const slug of Object.keys(TABLE_CFG)) {
    const c = cfg(slug);
    // Not an AKS_SILVER object, so the catalogue read above cannot vouch for it,
    // and it is no upload target - it is not what this list reports on.
    if (c.readFq) continue;
    /* `rowCount` unchanged (number, or null when unreadable). `status` is ADDED:
       null alone could not tell "no such object" from "the count failed", and 0
       could not tell either from "exists, pending upload". Those are three
       different situations and only one of them is a DDL gap. Existence comes
       from the catalogue, not from catching a COUNT(*). */
    /* A `derived` entry has no spec, so its Silver object is the readSilver view and
       there is no Bronze, no merge mode and no key. `present` is a TABLES read, which
       in Snowflake's INFORMATION_SCHEMA covers views as well, so the existence test
       works unchanged for it. */
    const silverName = c.derived ? c.readSilver : c.spec.silver;
    let rowCount = null;
    let status = 'missing';
    if (present.has(silverName)) {
      try {
        rowCount = Number(await sf.scalar(`SELECT COUNT(*) FROM ${SLV}.${silverName}`));
        status = rowCount > 0 ? 'populated' : 'empty';
      } catch { status = 'unreadable'; }
    }
    out.push({
      key: slug, logical: c.logical || null, columns: c.cols.length,
      bronze: c.derived ? null : `AKS_BRONZE.${c.spec.bronze}`,
      silver: `AKS_SILVER.${silverName}`,
      mode: c.derived ? 'DERIVED' : c.spec.mode,
      key_cols: c.derived ? null : c.spec.key,
      rowCount, status,
      goldSource: GOLD_SOURCES[slug] ? `V2RETAIL.GOLD.${GOLD_SOURCES[slug].object}` : null,
    });
  }
  res.json({ count: out.length, tables: out });
}));

module.exports = router;
module.exports.TABLE_CFG    = TABLE_CFG;
module.exports.GOLD_SOURCES = GOLD_SOURCES;
