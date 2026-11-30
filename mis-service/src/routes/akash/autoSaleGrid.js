'use strict';
/* ============================================================================
   akash/autoSaleGrid.js — AKASH SIR MODULE : Auto Sale Sub-Grid
   ----------------------------------------------------------------------------
   The Auto Sale engine (autoSaleNew.js, the MRST_MAJ_CAT sheet) one level down:
   store x MAJ_CAT x GRID VALUE, for one grid level per run. Signed off 29-Oct-2026:
     * its own runs, separate from the store x MAJ_CAT runs - the algorithm and its
       formulas are the MAJ_CAT engine's own SQL (buildSql with `grid` set);
     * the full algorithm at grid level, NO tie-out to a MAJ_CAT run: each store's
       grid rows are closed to the store RXL exactly as the categories are;
     * budget + display = the grid tables of the Monthly Transfer In sub-level
       (Bulk Upload > Sub-Level: "Sale Qty (<LVL>)", "Display Qty (<LVL>)");
     * the 18 Transfer In columns at grid level; Saved / approval / Live / Info.

   Grid levels and the product-master column that gives an article its grid value.
   Picked by matching the grid tables' SUB_VALUE against the product master
   (29-Oct-2026, sale-weighted, store x category x value): SZ NEW_SIZE_DESC 100 %,
   CLR COLOR_CODE 99 % (NEW_COLOR_CODE 19 %), SEG RANGE_SEGMENT 100 %, VND VENDOR_CODE
   99 %, YRN M_FAB_MAIN_MVGR_2 92 % (MVGR_1 58 %), WVE M_FAB 91 % (M_WEAVE_01 63 %),
   FIT M_FIT 85 % + 14 % 'NA' (a blank value is 'NA' on both sides).

   Inputs per run (raw units; the grid tables hold thousands and are x 1000):
     reference  VBRP FP per store x category x value x day (the Day Ref Data rules,
                MAJ_CAT + grid value = SLV_PRODUCT_MASTER_SNAP, live), built into a transient cache
                AKS_SILVER.TMP_AUTO_SALE_GRID_REF per (level, date span), TTL 6 h.
                The same cache feeds "View reference data" and Generate.
     budget     SLV_MTF_REV_SALE_QTY_<LVL>.SALE_QTY x 1000; value = that x the
                category's month-plan V / Q (Month Plan Live, else the newest saved
                session - the MAJ_CAT engine's resolveBudget), else x product ASP
     display    SLV_MTF_REV_DISP_QTY_<LVL>: DISP_QTY x 1000 (the GM no-display gate,
                STR), REV_DISP_QTY x 1000 (Transfer In BGT DISP CL)
     the rest   as the MAJ_CAT engine: RXL, store master, product SSN / ASP, FINAL
                DENSITY (product master DENSITY_7FT), LW VS REM (FINAL LW GR/DGR, category level), 0001
                stock per grid value, the Opening stock date's Store Stock TOTAL per
                grid value.

     GET  /auto-sale-grid/levels
     GET  /auto-sale-grid/setup            ?level&asOf
     GET  /auto-sale-grid/params           POST /auto-sale-grid/params (own saved copy)
     GET  /auto-sale-grid/matrix-blocks    ?level&blocks&qtyMonth   (View reference data)
     GET  /auto-sale-grid/matrix/distinct  ?level&col&search
     POST /auto-sale-grid/compute          { level, asOf, months, blocks }
     GET  /auto-sale-grid/status/:jobId
     GET  /auto-sale-grid/runs             ?level
     GET  /auto-sale-grid/result(/distinct)
     POST|DELETE /auto-sale-grid/approval  GET /auto-sale-grid/approval-log?level
     DELETE /auto-sale-grid/runs/:runId
     GET  /auto-sale-grid/live/months?level, /live, /live/distinct
     POST /auto-sale-grid/export-ticket    GET /auto-sale-grid/export?ticket

   Tables: db-scripts/527 (created here too on first use).
   ========================================================================== */
const express = require('express');
const crypto  = require('crypto');
const jwt     = require('jsonwebtoken');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { requireAuth, JWT_SECRET } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const asn = require('./autoSaleNew');
const TRF = require('./autoSaleNewTrf');
const { gacSql } = require('../../utils/gacKey');
/* Approving / unapproving a VND / YRN / FIT / CLR month republishes the MIS report views that read
   VW_AUTO_SALE_GRID_<LVL>_LIVE (the levels the report builder has a block for). */
const { republishMisViews } = require('../../utils/misRepublish');
const MIS_GRID_LEVELS = new Set(['VND', 'YRN', 'FIT', 'CLR']);

const E = asn.engine;
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
router.use(requireAuth);

const P_VIEW   = requirePermission('aks_asp_plan:view');
const P_MANAGE = requirePermission('aks_asp_build:manage');

const S = sf.SCHEMA.SILVER;
const G = sf.SCHEMA.GOLD;
const O = sf.SCHEMA.OPS;
const { esc, qid, NOW_IST, WH, KEEP_RUNS } = E;

/* ── grid levels ─────────────────────────────────────────────────────────── */
const LEVELS = {
  SZ:  { label: 'Size',                col: 'NEW_SIZE_DESC' },
  SEG: { label: 'Segment',             col: 'RANGE_SEGMENT' },
  VND: { label: 'Vendor',              col: 'VENDOR_CODE' },
  YRN: { label: 'Fabric MVGR (Yarn)',  col: 'M_FAB_MAIN_MVGR_2' },
  WVE: { label: 'Fabric MVGR (Weave)', col: 'M_FAB' },
  FIT: { label: 'Fit',                 col: 'M_FIT' },
  CLR: { label: 'Colour',              col: 'COLOR_CODE' },
  /* Gen-Art × Colour (04-Nov-2026): the MAJ CAT algorithm at store x MAJ_CAT x gen-art x colour. `col` is a
     product-master EXPRESSION (utils/gacKey — the same string the Bulk Upload GAC contribution is keyed on);
     budget / display = Bulk Upload > Sub-Level > Gen-Art × Colour (SLV_MTF_REV_*_QTY_GAC, db-scripts/541). */
  GAC: { label: 'Gen-Art × Colour',    col: gacSql(), expr: true },
};
/* GAC (04-Nov-2026, user): budget = Auto Sale MAJ CAT LIVE (FINAL_Q of the approved month) and display =
   SLV_MTF_DENSITY.ACC_DENSITY — both per store x category, NOT split: every gen-art x colour the store holds
   carries its category's value (repeats are intended). Built per Generate into these transient tables
   (buildGacInputs), the same shape as the Sub-Level grid tables (thousands, SUB_VALUE = the GAC key). */
const T_GAC_SALE = `${S}.TMP_ASG_GAC_SALE`;
const T_GAC_DISP = `${S}.TMP_ASG_GAC_DISP`;
const saleT = l => (l === 'GAC' ? T_GAC_SALE : `${S}.SLV_MTF_REV_SALE_QTY_${l}`);
const dispT = l => (l === 'GAC' ? T_GAC_DISP : `${S}.SLV_MTF_REV_DISP_QTY_${l}`);
function levelOf(v) {
  const k = String(v || '').toUpperCase().trim();
  if (!LEVELS[k]) throw Object.assign(new Error(`Unknown grid level "${v}" — one of ${Object.keys(LEVELS).join(', ')}.`), { status: 400 });
  return k;
}
const gvN = c => `COALESCE(NULLIF(UPPER(TRIM(${c})), ''), 'NA')`;

/* ── tables ──────────────────────────────────────────────────────────────── */
const T_PARAMS   = `${O}.AUTO_SALE_GRID_PARAMS`;
const T_RUN      = `${O}.AUTO_SALE_GRID_RUN`;
const T_OUT      = `${G}.AUTO_SALE_GRID_PLAN`;
const T_OPSTK    = `${G}.AUTO_SALE_GRID_OPSTK`;
const T_APPR     = `${O}.AUTO_SALE_GRID_APPROVAL`;
const T_APPR_LOG = `${O}.AUTO_SALE_GRID_APPROVAL_LOG`;
const V_LIVE     = `${G}.VW_AUTO_SALE_GRID_LIVE`;
const T_REF      = `${S}.TMP_AUTO_SALE_GRID_REF`;
const T_REF_SC   = `${S}.TMP_AUTO_SALE_GRID_REF_SCOPE`;
const T_DAYREF   = `${S}.SLV_FCT_DAY_REF`;
const REF_TTL_H  = Number(process.env.AKS_ASG_REF_TTL_HOURS || 6);
const trfT = l => ({ out: T_OUT, disp: dispT(l), cover: `${S}.SLV_MTF_STORE_COVER_DAYS_LONG`,
  store: `${S}.SLV_TRF_STORE_MASTER`, opstk: T_OPSTK });

const GRID_KEYS = [{ n: 'GRID_VALUE', t: 'VARCHAR(200)' }, { n: 'GRID_LEVEL', t: 'VARCHAR(10)' }];

let ensured = null;
function ensureTables() {
  if (!ensured) {
    ensured = (async () => {
      await sf.query(`CREATE TABLE IF NOT EXISTS ${T_PARAMS} (
        ID NUMBER AUTOINCREMENT START 1 INCREMENT 1, PARAMS VARIANT NOT NULL, SAVED_BY VARCHAR(100), SAVED_AT TIMESTAMP_NTZ)`);
      await sf.query(`CREATE TABLE IF NOT EXISTS ${T_RUN} (
        RUN_ID NUMBER NOT NULL, GRID_LEVEL VARCHAR(10) NOT NULL, STATUS VARCHAR(20) NOT NULL, AS_OF DATE, BASE_MONTH VARCHAR(20),
        MONTHS VARIANT, BLOCKS VARIANT, PARAMS VARIANT, BGT_SESSIONS VARIANT, REF_KEY VARCHAR(16), ROWS_SAVED NUMBER,
        STARTED_AT TIMESTAMP_NTZ, COMPLETED_AT TIMESTAMP_NTZ, STARTED_BY VARCHAR(100), ERROR_MSG VARCHAR(4000))`);
      await sf.query(`CREATE TABLE IF NOT EXISTS ${T_OUT} (${[...E.OUT_COLS, ...GRID_KEYS, ...TRF.TRF_COLS]
        .map(c => `${qid(c.n)} ${c.t}`).join(', ')})`);
      for (const c of [...E.OUT_COLS, ...GRID_KEYS, ...TRF.TRF_COLS]) {   // a column added to the MAJ_CAT engine later
        await sf.query(`ALTER TABLE ${T_OUT} ADD COLUMN IF NOT EXISTS ${qid(c.n)} ${c.t}`);
      }
      await sf.query(`CREATE TABLE IF NOT EXISTS ${T_OPSTK} (RUN_ID NUMBER, STOCK_DATE DATE, ST_CD VARCHAR(20),
        MAJ_CAT VARCHAR(100), GRID_VALUE VARCHAR(200), Q NUMBER(18,4))`);
      await sf.query(`CREATE TABLE IF NOT EXISTS ${T_APPR} (
        GRID_LEVEL VARCHAR(10) NOT NULL, MONTH_YEAR VARCHAR(20) NOT NULL, RUN_ID NUMBER NOT NULL, NOTE VARCHAR(500),
        APPROVED_BY VARCHAR(100), APPROVED_AT TIMESTAMP_NTZ)`);
      await sf.query(`CREATE TABLE IF NOT EXISTS ${T_APPR_LOG} (
        ACTION VARCHAR(20), GRID_LEVEL VARCHAR(10), MONTH_YEAR VARCHAR(20), RUN_ID NUMBER, PREV_RUN_ID NUMBER, NOTE VARCHAR(500),
        BY_USER VARCHAR(100), AT TIMESTAMP_NTZ)`);
      await sf.query(`CREATE OR REPLACE VIEW ${V_LIVE}
        COMMENT = 'Auto Sale Sub-Grid Live: the APPROVED grid plan only - one run per GRID_LEVEL x MONTH_YEAR (AKS_OPS.AUTO_SALE_GRID_APPROVAL). Raw units. See routes/akash/autoSaleGrid.js.'
        AS SELECT p.*, a.APPROVED_BY, a.APPROVED_AT
           FROM ${T_OUT} p
           JOIN ${T_APPR} a ON a.RUN_ID = p.RUN_ID AND a.MONTH_YEAR = p.MONTH_YEAR AND a.GRID_LEVEL = p.GRID_LEVEL`);
      await sf.query(`CREATE TRANSIENT TABLE IF NOT EXISTS ${T_REF} (
        REF_KEY VARCHAR(16) NOT NULL, GRID_LEVEL VARCHAR(10), ST_CD VARCHAR(20), MAJ_CAT VARCHAR(100), GV VARCHAR(200),
        CAL_DATE DATE, ACT_SALE_Q NUMBER(18,4), ACT_SALE_V NUMBER(18,4), ACT_GM_VAL NUMBER(18,4))
        DATA_RETENTION_TIME_IN_DAYS = 0
        COMMENT = 'Auto Sale Sub-Grid reference cache (db-scripts/527): VBRP per store x category x grid value x day, one (level, date span) per REF_KEY, expires after ${REF_TTL_H} h.'`);
      await sf.query(`CREATE TRANSIENT TABLE IF NOT EXISTS ${T_REF_SC} (
        REF_KEY VARCHAR(16) NOT NULL, GRID_LEVEL VARCHAR(10), FRM DATE, TO_DT DATE, N_ROWS NUMBER(18,0),
        BUILD_MS NUMBER(18,0), BUILT_BY VARCHAR(100), BUILT_AT TIMESTAMP_LTZ)
        DATA_RETENTION_TIME_IN_DAYS = 0`);
      await sf.query(`CREATE TRANSIENT TABLE IF NOT EXISTS ${T_GAC_SALE} (ST_CD VARCHAR(20), MAJ_CAT VARCHAR(100), SUB_VALUE VARCHAR(200),
        MONTH_DATE DATE, SALE_QTY NUMBER(18,6), UPDATED_AT TIMESTAMP_NTZ) DATA_RETENTION_TIME_IN_DAYS = 0`);
      await sf.query(`CREATE TRANSIENT TABLE IF NOT EXISTS ${T_GAC_DISP} (ST_CD VARCHAR(20), MAJ_CAT VARCHAR(100), SUB_VALUE VARCHAR(200),
        MONTH_DATE DATE, CONT_PCT NUMBER(18,6), DISP_QTY NUMBER(18,6), REV_DISP_QTY NUMBER(18,6), UPDATED_AT TIMESTAMP_NTZ)
        DATA_RETENTION_TIME_IN_DAYS = 0`);
    })().catch((e) => { ensured = null; throw e; });
  }
  return ensured;
}

/* ══════════════════════════════════════════════════════════════════════════
   REFERENCE CACHE — store x category x grid value x day, from Day Variant Art Ref Data
   ----------------------------------------------------------------------------
   Since 04-Nov-2026 (user: "single source — use the stored data") the cache is built from
   AKS_SILVER.SLV_FCT_DAY_VAR_REF (store x article x day, SP_AKS_DAY_VAR_REF_LOAD — Day Ref
   Data's procedure at article grain, db-scripts/542), not from SAP_VBRP directly: each article
   is mapped to its grid value and summed. Same numbers (the procedure IS the VBRP rules), one
   definition; summed over the grid values it is SLV_FCT_DAY_REF. A window the stored table does
   not cover yet is refused (refCoverage) rather than planned from missing days.
   ══════════════════════════════════════════════════════════════════════════ */
const T_DVR = `${S}.SLV_FCT_DAY_VAR_REF`;
/* Live product hierarchy (user, 20-Nov-2026, db-scripts/561): the fact holds store x article x day only; MAJ_CAT and the
   grid value come from the product master TABLE (the daily stored copy of SILVER.VW_PRODUCT_MASTER) at build time -
   MAJ_CAT = MAJOR_CATEGORY_DESCRIPTION, the category Store Stock and the grid stock use. */
const T_PMS = 'V2RETAIL.AKS_SILVER.SLV_PRODUCT_MASTER_SNAP';
const DT_VBRP = "COALESCE(TRY_TO_DATE(v.FKDAT_ANA, 'YYYYMMDD'), TRY_TO_TIMESTAMP(v.FKDAT_ANA)::DATE)";
/* col (Auto Sale Plan (Ajay) Fabric MVGR, 20-Nov-2026): another product-master column for the level - its own cache key */
const refKeyOf = (level, lo, hi, col = null) => crypto.createHash('sha1').update(`${level}|${lo}|${hi}|dvr-pms${col ? `|${col}` : ''}`).digest('hex').slice(0, 16);

/* Sums are ROUNDED into NUMBER(18,4), as Day Ref Data stores them: a FLOAT sum of a sale and its return
   leaves V ~ 1e-12 instead of 0, and GM% = GM / V then overflows (first test run, 29-Oct-2026). */
function refBuildSql(key, level, lo, hi, col = null) {
  return `INSERT INTO ${T_REF} (REF_KEY, GRID_LEVEL, ST_CD, MAJ_CAT, GV, CAL_DATE, ACT_SALE_Q, ACT_SALE_V, ACT_GM_VAL)
WITH pv AS (
  SELECT LTRIM(ARTICLE_NUMBER, '0') AS MK, NULLIF(UPPER(TRIM(MAJOR_CATEGORY_DESCRIPTION)), '') AS MC,
         ${gvN(col || LEVELS[level].col)} AS GV FROM ${T_PMS}
  QUALIFY ROW_NUMBER() OVER (PARTITION BY LTRIM(ARTICLE_NUMBER, '0') ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)
SELECT '${key}', '${level}', r.ST_CD, pv.MC, COALESCE(pv.GV, 'NA'), r.CAL_DATE,
       ROUND(SUM(r.ACT_SALE_Q), 4), ROUND(SUM(r.ACT_SALE_V), 4), ROUND(SUM(r.ACT_GM_VAL), 4)
  FROM ${T_DVR} r
  JOIN pv ON pv.MK = LTRIM(r.ARTICLE_NUMBER, '0') AND pv.MC IS NOT NULL
 WHERE r.CAL_DATE BETWEEN '${lo}'::DATE AND '${hi}'::DATE
   AND r.ST_CD IN (SELECT ST_CD FROM ${E.T_STORE})
 GROUP BY 1, 2, 3, 4, 5, 6
HAVING ROUND(SUM(r.ACT_SALE_Q), 4) <> 0 OR ROUND(SUM(r.ACT_SALE_V), 4) <> 0 OR ROUND(SUM(r.ACT_GM_VAL), 4) <> 0`;
}

/* The stored table must cover the window: every calendar day lo..hi has ACT sale loaded. A gap means
   the 06:00 load has not run (or failed) — refuse with the fix, never plan an L-7 from missing days. */
async function refCoverage(lo, hi) {
  const r = await sf.queryOne(`SELECT TO_VARCHAR(MIN(CAL_DATE)) AS LO, TO_VARCHAR(MAX(CAL_DATE)) AS HI, COUNT(DISTINCT CAL_DATE) AS N
      FROM ${T_DVR} WHERE CAL_DATE BETWEEN '${lo}'::DATE AND '${hi}'::DATE AND ACT_SALE_Q IS NOT NULL`, {}, { warehouse: WH });
  const need = Math.round((Date.parse(hi) - Date.parse(lo)) / 86400000) + 1;
  if (Number(r?.N || 0) < need) {
    throw Object.assign(new Error(`Day Variant Art Ref Data holds ACT sale for ${Number(r?.N || 0)} of the ${need} days ${lo}..${hi}`
      + `${r?.HI ? ` (loaded ${r.LO}..${r.HI})` : ''}. Load the missing days: Sale Plan › Day Wise Plan › Day Variant Art Ref Data › Load from proc (ACT_SALE), or wait for the 06:00 daily load.`),
    { status: 409 });
  }
}

const refBuilds = new Map();   // key -> Promise<{ key, rows }>
/** The cache for (level, lo..hi): built when missing or older than maxAgeH. One build per key at a time. */
async function ensureRef(level, lo, hi, by, maxAgeH = REF_TTL_H, col = null) {
  if (col && !/^[A-Z0-9_]+$/i.test(col)) throw new Error(`Bad grid column "${col}".`);
  await ensureTables();
  const key = refKeyOf(level, lo, hi, col);
  if (refBuilds.has(key)) return refBuilds.get(key);
  const ready = await sf.queryOne(`SELECT N_ROWS FROM ${T_REF_SC}
      WHERE REF_KEY = @k AND N_ROWS IS NOT NULL AND BUILT_AT > DATEADD(MINUTE, -${Math.round(maxAgeH * 60)}, CURRENT_TIMESTAMP())
      ORDER BY BUILT_AT DESC LIMIT 1`, { k: key });
  if (ready) return { key, rows: Number(ready.N_ROWS), cached: true };
  await refCoverage(lo, hi);   // throws { status: 409 } when the stored table does not cover the window
  const p = (async () => {
    const t0 = Date.now();
    /* expired scopes go, then any row whose scope is gone (a failed build); this key starts clean.
       The scope row goes in first (N_ROWS NULL = building), so a concurrent purge keeps these rows. */
    await sf.query(`DELETE FROM ${T_REF_SC} WHERE REF_KEY = @k OR BUILT_AT <= DATEADD(HOUR, -${REF_TTL_H}, CURRENT_TIMESTAMP())`, { k: key });
    await sf.query(`INSERT INTO ${T_REF_SC} (REF_KEY, GRID_LEVEL, FRM, TO_DT, N_ROWS, BUILD_MS, BUILT_BY, BUILT_AT)
        SELECT @k, @l, '${lo}'::DATE, '${hi}'::DATE, NULL, NULL, @by, CURRENT_TIMESTAMP()`, { k: key, l: level, by });
    await sf.query(`DELETE FROM ${T_REF} WHERE REF_KEY = @k OR REF_KEY NOT IN (SELECT REF_KEY FROM ${T_REF_SC})`, { k: key },
      { warehouse: WH, timeout: 600 });
    await sf.query(refBuildSql(key, level, lo, hi, col), {}, { warehouse: WH, timeout: 1800 });
    const n = Number((await sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_REF} WHERE REF_KEY = @k`, { k: key }))?.N || 0);
    await sf.query(`UPDATE ${T_REF_SC} SET N_ROWS = ${n}, BUILD_MS = ${Date.now() - t0}, BUILT_AT = CURRENT_TIMESTAMP() WHERE REF_KEY = @k`, { k: key });
    return { key, rows: n, cached: false, ms: Date.now() - t0 };
  })().finally(() => refBuilds.delete(key));
  refBuilds.set(key, p);
  return p;
}

/* ══════════════════════════════════════════════════════════════════════════
   PARAMETERS — the MAJ_CAT engine's rules, an own saved copy
   ══════════════════════════════════════════════════════════════════════════ */
/* The grid page's Configuration tabs (BGT table, LW GR months, Opening stock) save here, so they never
   change a MAJ_CAT run. Nothing saved yet = the MAJ_CAT engine's saved parameters. */
async function loadGridParams() {
  await ensureTables();
  const row = await sf.queryOne(`SELECT PARAMS, SAVED_BY, TO_VARCHAR(SAVED_AT, 'YYYY-MM-DD HH24:MI') AS SAVED_AT
      FROM ${T_PARAMS} t ORDER BY t.SAVED_AT DESC NULLS LAST, t.ID DESC LIMIT 1`);
  if (!row) return { ...(await E.loadParams()), from: 'MAJ_CAT' };
  const raw = typeof row.PARAMS === 'string' ? JSON.parse(row.PARAMS) : row.PARAMS;
  return { params: E.normParams(raw), saved: true, savedBy: row.SAVED_BY, savedAt: row.SAVED_AT, from: 'GRID' };
}

router.get('/auto-sale-grid/levels', P_VIEW, asyncHandler(async (req, res) => {
  res.json({ levels: Object.entries(LEVELS).map(([key, l]) => ({ key, label: l.label, column: l.expr ? 'GEN_ARTICLE_NUMBER | COLOR_CODE' : l.col,
    saleTable: saleT(key), dispTable: dispT(key) })) });
}));

router.get('/auto-sale-grid/params', P_VIEW, asyncHandler(async (req, res) => {
  res.json({ ...(await loadGridParams()), defaults: E.normParams(E.DEFAULT_PARAMS) });
}));

router.post('/auto-sale-grid/params', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const params = E.normParams(req.body?.params || {});
  await sf.query(`INSERT INTO ${T_PARAMS} (PARAMS, SAVED_BY, SAVED_AT) SELECT PARSE_JSON(@p), @by, ${NOW_IST}`,
    { p: JSON.stringify(params), by: E.actor(req) });
  res.json({ ok: true, params });
}));

/* ── GAC inputs: MAJ CAT Live budget + ACC_DENSITY display, per held gen-art x colour ── */
const V_MAJ_LIVE = `${G}.VW_AUTO_SALE_LIVE`;
async function gacLiveMonths(months) {
  const dates = months.map(m => `'${E.ymd(E.parseMonthLabel(m))}'::DATE`).join(', ');
  const rows = months.length ? await sf.query(`SELECT TO_VARCHAR(MONTH_DATE, 'YYYY-MM-DD') AS D, COUNT(*) AS N, SUM(FINAL_Q) AS Q,
        TO_VARCHAR(MAX(APPROVED_AT), 'YYYY-MM-DD HH24:MI') AS AT, TO_VARCHAR(MAX(RUN_ID)) AS RUN_ID
      FROM ${V_MAJ_LIVE} WHERE MONTH_DATE IN (${dates}) GROUP BY 1`) : [];
  return Object.fromEntries(rows.map(r => [r.D, r]));
}

/* The held set (as Bulk Upload GAC Generate): a store's gen-art x colours sold in the 90 days to the as-of
   or in its newest 0001 stock within 15 days of it. Each held row x month takes the category's Live
   FINAL_Q (sale) and ACC_DENSITY (display), unsplit. Grid tables hold thousands: / 1000. */
async function buildGacInputs(asOf, months) {
  await ensureTables();
  const dates = months.map(m => `'${E.ymd(E.parseMonthLabel(m))}'::DATE`).join(', ');
  const held = `WITH PV AS (
  SELECT LTRIM(ARTICLE_NUMBER, '0') AS MK, ${gacSql()} AS GV FROM ${T_PMS}
  QUALIFY ROW_NUMBER() OVER (PARTITION BY LTRIM(ARTICLE_NUMBER, '0') ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1
), ART AS (
  SELECT ST_CD, ARTICLE_NUMBER FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE
   WHERE DT BETWEEN DATEADD(DAY, -89, '${asOf}'::DATE) AND '${asOf}'::DATE AND SALE_Q > 0
  UNION
  SELECT ST_CD, ARTICLE_NUMBER FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK
   WHERE KPI = '0001' AND STOCK_Q > 0
     AND DT = (SELECT MAX(DT) FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK
                WHERE KPI = '0001' AND DT BETWEEN DATEADD(DAY, -15, '${asOf}'::DATE) AND '${asOf}'::DATE)
), HELD AS (
  SELECT DISTINCT UPPER(TRIM(a.ST_CD)) AS ST_CD, UPPER(TRIM(m.MAJ_CAT)) AS MAJ_CAT, pv.GV
  FROM ART a
  JOIN PV pv ON pv.MK = LTRIM(TO_VARCHAR(a.ARTICLE_NUMBER), '0')
  JOIN ${S}.V_AKS_ART_MAJCAT m ON m.MAT_KEY = pv.MK
)`;
  await sf.query(`INSERT OVERWRITE INTO ${T_GAC_SALE} (ST_CD, MAJ_CAT, SUB_VALUE, MONTH_DATE, SALE_QTY, UPDATED_AT)
${held}
SELECT h.ST_CD, h.MAJ_CAT, h.GV, l.MONTH_DATE, (l.Q / 1000)::NUMBER(18,6), ${NOW_IST}
  FROM HELD h
  JOIN (SELECT UPPER(TRIM(ST_CD)) AS ST_CD, UPPER(TRIM(MAJ_CAT)) AS MAJ_CAT, MONTH_DATE, SUM(FINAL_Q) AS Q
          FROM ${V_MAJ_LIVE} WHERE MONTH_DATE IN (${dates}) GROUP BY 1, 2, 3) l
    ON l.ST_CD = h.ST_CD AND l.MAJ_CAT = h.MAJ_CAT`, {}, { warehouse: WH, timeout: 1800 });
  await sf.query(`INSERT OVERWRITE INTO ${T_GAC_DISP} (ST_CD, MAJ_CAT, SUB_VALUE, MONTH_DATE, CONT_PCT, DISP_QTY, REV_DISP_QTY, UPDATED_AT)
${held}, MD AS (SELECT COLUMN1 AS MONTH_DATE FROM VALUES ${months.map(m => `('${E.ymd(E.parseMonthLabel(m))}'::DATE)`).join(', ')})
SELECT h.ST_CD, h.MAJ_CAT, h.GV, md.MONTH_DATE, 1, (dn.ACC_DENSITY / 1000)::NUMBER(18,6), (dn.ACC_DENSITY / 1000)::NUMBER(18,6), ${NOW_IST}
  FROM HELD h
  JOIN (SELECT UPPER(TRIM(MAJ_CAT)) AS MAJ_CAT, MAX(ACC_DENSITY) AS ACC_DENSITY FROM ${S}.SLV_MTF_DENSITY
         WHERE ACC_DENSITY > 0 GROUP BY 1) dn ON dn.MAJ_CAT = h.MAJ_CAT
  CROSS JOIN MD md`, {}, { warehouse: WH, timeout: 1800 });
}

/* ── budget: the grid table's months ──────────────────────────────────────── */
async function gridBudget(level, months) {
  if (level === 'GAC') {   // the budget source is MAJ CAT Live, not a grid table
    const by = await gacLiveMonths(months);
    return Object.fromEntries(months.map((m) => {
      const r = by[E.ymd(E.parseMonthLabel(m))];
      return [m, r && Number(r.Q) > 0
        ? { session: `Auto Sale MAJ CAT Live · run ${r.RUN_ID}`, source: 'MAJ_LIVE', savedAt: r.AT, rows: Number(r.N), qtyK: Number(r.Q) / 1000 }
        : { session: null, source: 'NONE' }];
    }));
  }
  const dates = months.map(m => `'${E.ymd(E.parseMonthLabel(m))}'::DATE`).join(', ');
  const rows = months.length ? await sf.query(`SELECT TO_VARCHAR(MONTH_DATE, 'YYYY-MM-DD') AS D, COUNT(*) AS N, SUM(SALE_QTY) AS Q,
        TO_VARCHAR(MAX(UPDATED_AT), 'YYYY-MM-DD HH24:MI') AS AT
      FROM ${saleT(level)} WHERE MONTH_DATE IN (${dates}) GROUP BY 1`) : [];
  const by = Object.fromEntries(rows.map(r => [r.D, r]));
  return Object.fromEntries(months.map((m) => {
    const r = by[E.ymd(E.parseMonthLabel(m))];
    return [m, r && Number(r.Q) > 0
      ? { session: `${saleT(level).split('.').pop()} · ${Number(r.N).toLocaleString('en-IN')} rows`, source: 'GRID', savedAt: r.AT,
        rows: Number(r.N), qtyK: Number(r.Q) }
      : { session: null, source: 'NONE' }];
  }));
}

/* GET /auto-sale-grid/setup?level&asOf&count */
router.get('/auto-sale-grid/setup', P_VIEW, asyncHandler(async (req, res) => {
  const level = levelOf(req.query.level);
  const yday = E.istYesterday();
  const asOf = E.isDate(req.query.asOf) && req.query.asOf <= yday ? req.query.asOf : yday;
  const count = Math.min(12, Math.max(1, parseInt(req.query.count, 10) || 5));
  const base = E.monthFirst(E.parse(asOf));
  const months = Array.from({ length: 12 }, (_, i) => E.monthLabel(E.monthAdd(base, i)));
  const [mx, bgt, rxl] = await Promise.all([
    sf.queryOne(`SELECT TO_VARCHAR(MAX(CAL_DATE), 'YYYY-MM-DD') AS MX FROM ${T_DAYREF}
        WHERE ACT_SALE_Q <> 0 AND CAL_DATE <= DATEADD(DAY, -1, '${E.istToday()}'::DATE)`),
    gridBudget(level, months),
    sf.query(`SELECT UPPER(MONTH_YEAR) AS M, COUNT(*) AS N FROM ${E.T_RXL} GROUP BY 1`),
  ]);
  const rxlSet = new Set(rxl.map(r => r.M));
  res.json({
    asOf, latestData: mx?.MX ? String(mx.MX).slice(0, 10) : yday, level, levelLabel: LEVELS[level].label,
    blocks: E.defaultBlocks(asOf),
    months: months.map((m, i) => ({ month: m, base: i === 0, budget: bgt[m], rxl: rxlSet.has(m),
      selected: i < count && !!bgt[m].session })),
  });
}));

/* ══════════════════════════════════════════════════════════════════════════
   VIEW REFERENCE DATA — the blocks over the grid reference cache
   ══════════════════════════════════════════════════════════════════════════ */
const MAX_BLOCKS = 24;
const REF_MEAS = ['ACT_SALE_Q', 'ACT_SALE_V', 'ACT_GM_VAL'];
const MX_DIMS = ['ST_CD', 'ST_NM', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN', 'GRID_VALUE'];

/* the Store x MAJ_CAT matrix's block rules (autoSale.js parseBlocks): total, or average per day / month */
function parseMatrixBlocks(raw) {
  let list;
  try { list = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { list = null; }
  if (!Array.isArray(list) || !list.length) throw Object.assign(new Error('At least one reference block is needed.'), { status: 400 });
  if (list.length > MAX_BLOCKS) throw Object.assign(new Error(`${MAX_BLOCKS} blocks is the limit.`), { status: 400 });
  const used = new Set();
  return list.map((b, i) => {
    const no = i + 1;
    const label = String(b?.label || '').trim().slice(0, 60) || `REF${no}`;
    const frm = E.isDate(b?.frm) ? b.frm : null;
    const to = E.isDate(b?.to) ? b.to : null;
    if (!frm || !to) throw Object.assign(new Error(`REF-${no} (${label}) needs both a From and a To date.`), { status: 400 });
    if (to < frm) throw Object.assign(new Error(`REF-${no} (${label}) runs backwards (${frm} to ${to}).`), { status: 400 });
    const agg = String(b?.agg || 'total').toLowerCase().startsWith('a') ? 'avg' : 'total';
    const basis = String(b?.basis || 'day').toLowerCase().startsWith('m') ? 'month' : 'day';
    const days = Number.isFinite(Number(b?.days)) && Number(b.days) >= 1 ? Math.round(Number(b.days)) : E.spanDays(frm, to);
    let k = label.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || `REF${no}`;
    if (/^[0-9]/.test(k)) k = `R_${k}`;
    k = k.slice(0, 40);
    let key = k; let n = 2;
    while (used.has(key)) key = `${k}_${n++}`;
    used.add(key);
    return { no, key, label, frm, to, agg, basis, days };
  });
}
const spanOf = bs => [bs.reduce((a, b) => (b.frm < a ? b.frm : a), bs[0].frm), bs.reduce((a, b) => (b.to > a ? b.to : a), bs[0].to)];

function matrixSql(level, key, blocks, qtyMonth) {
  const agg = blocks.flatMap(b => REF_MEAS.map((m) => {
    const inWin = `CAL_DATE BETWEEN '${b.frm}' AND '${b.to}'`;
    const sum = `SUM(IFF(${inWin}, ${m}, NULL))`;
    let e = sum;
    if (b.agg === 'avg' && b.basis === 'day') e = `${sum} / ${b.days}`;
    if (b.agg === 'avg' && b.basis === 'month') e = `${sum} / NULLIF(COUNT(DISTINCT IFF(${inWin} AND ${m} > 0, DATE_TRUNC('MONTH', CAL_DATE), NULL)), 0)`;
    return `ROUND(${e}, 2) AS ${qid(`${b.key}_${m}`)}`;
  })).join(',\n           ');
  /* the revised quantity: the GM%-floor rule over the block's own Q / V / GM (autoSale.js revQtyExpr) */
  const rev = (b) => {
    const q = `R.${qid(`${b.key}_ACT_SALE_Q`)}`; const v = `R.${qid(`${b.key}_ACT_SALE_V`)}`; const gm = `R.${qid(`${b.key}_ACT_GM_VAL`)}`;
    const adj = `${v} * 0.70 / NULLIF(${v} - ${gm}, 0)`;
    return `COALESCE(CASE WHEN ${v} IS NULL OR ${v} = 0 THEN ${q} WHEN ${gm} / ${v} >= 0.30 THEN ${q}
      ELSE ROUND(${q} * (CASE WHEN (${adj}) IS NULL OR (${adj}) < 0.30 THEN 0.30 ELSE (${adj}) END), 2) END, 0) AS ${qid(`${b.key}_REV_QTY`)}`;
  };
  const qm = E.isDate(qtyMonth) ? `'${qtyMonth.slice(0, 7)}-01'::DATE` : null;
  return `SELECT * FROM (
  WITH R AS (
    SELECT ST_CD, MAJ_CAT, GV,
           ${agg}
      FROM ${T_REF} WHERE REF_KEY = '${key}'
     GROUP BY 1, 2, 3
  ), PR AS (
    SELECT MAJ_CAT, SEG, "DIV", SUB_DIV, SSN FROM ${E.T_PROD}
    QUALIFY ROW_NUMBER() OVER (PARTITION BY MAJ_CAT ORDER BY SSN) = 1
  )
  SELECT R.ST_CD, s.ST_NM, p.SEG, p."DIV" AS "DIV", p.SUB_DIV, R.MAJ_CAT, p.SSN, R.GV AS GRID_VALUE,
         ${blocks.map(b => [...REF_MEAS.map(m => `COALESCE(R.${qid(`${b.key}_${m}`)}, 0) AS ${qid(`${b.key}_${m}`)}`), rev(b)].join(', ')).join(',\n         ')},
         ${qm ? `COALESCE(sq.SALE_QTY, 0) AS SALE_QTY, COALESCE(dq.DISP_QTY, 0) AS DISP_QTY, COALESCE(dq.REV_DISP_QTY, 0) AS REV_DISP_QTY`
    : '0 AS SALE_QTY, 0 AS DISP_QTY, 0 AS REV_DISP_QTY'}
    FROM R
    JOIN ${E.T_STORE} s ON s.ST_CD = R.ST_CD
    LEFT JOIN PR p ON p.MAJ_CAT = R.MAJ_CAT
    ${qm ? `LEFT JOIN (SELECT ST_CD, MAJ_CAT, ${gvN('SUB_VALUE')} AS GV, SUM(SALE_QTY) AS SALE_QTY FROM ${saleT(level)}
                WHERE MONTH_DATE = ${qm} GROUP BY 1, 2, 3) sq ON sq.ST_CD = R.ST_CD AND sq.MAJ_CAT = R.MAJ_CAT AND sq.GV = R.GV
    LEFT JOIN (SELECT ST_CD, MAJ_CAT, ${gvN('SUB_VALUE')} AS GV, SUM(DISP_QTY) AS DISP_QTY, SUM(REV_DISP_QTY) AS REV_DISP_QTY FROM ${dispT(level)}
                WHERE MONTH_DATE = ${qm} GROUP BY 1, 2, 3) dq ON dq.ST_CD = R.ST_CD AND dq.MAJ_CAT = R.MAJ_CAT AND dq.GV = R.GV` : ''}
) M`;
}

router.get('/auto-sale-grid/matrix-blocks', P_VIEW, asyncHandler(async (req, res) => {
  const level = levelOf(req.query.level);
  const blocks = parseMatrixBlocks(req.query.blocks);
  const [lo, hi] = spanOf(blocks);
  const ref = await ensureRef(level, lo, hi, E.actor(req));
  const cols = [...MX_DIMS, ...blocks.flatMap(b => [...REF_MEAS.map(m => `${b.key}_${m}`), `${b.key}_REV_QTY`]), 'SALE_QTY', 'DISP_QTY', 'REV_DISP_QTY'];
  const calc = new Set(cols.slice(MX_DIMS.length));
  const all = req.query.all === 'true';
  const limit = all ? 1000000 : Math.min(5000, Math.max(1, parseInt(req.query.limit, 10) || 100));
  const page = all ? 1 : Math.max(1, parseInt(req.query.page, 10) || 1);
  const parts = [];
  const s = String(req.query.search || '').trim();
  if (s) {
    const like = `'%${esc(s, 150)}%'`;
    parts.push(`(ST_CD ILIKE ${like} OR ST_NM ILIKE ${like} OR MAJ_CAT ILIKE ${like} OR GRID_VALUE ILIKE ${like})`);
  }
  let f = {};
  try { f = req.query.filters ? JSON.parse(req.query.filters) : {}; } catch { f = {}; }
  for (const [c, vals] of Object.entries(f || {})) {
    if (!cols.includes(c) || !Array.isArray(vals) || !vals.length) continue;
    const names = vals.filter(v => v !== '' && v != null).map(v => `'${esc(v)}'`);
    const or = [];
    if (names.length) or.push(`TO_VARCHAR(${qid(c)}) IN (${names.join(', ')})`);
    if (vals.some(v => v === '' || v == null)) or.push(`(${qid(c)} IS NULL OR TO_VARCHAR(${qid(c)}) = '')`);
    if (or.length) parts.push(`(${or.join(' OR ')})`);
  }
  const where = parts.length ? `WHERE ${parts.join(' AND ')}` : '';
  const dir = String(req.query.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const order = cols.includes(req.query.sort) ? `${qid(req.query.sort)} ${dir} NULLS LAST` : 'ST_CD, MAJ_CAT, GRID_VALUE';
  const base = matrixSql(level, ref.key, blocks, req.query.qtyMonth);
  const t0 = Date.now();
  const [rows, cnt] = await Promise.all([
    sf.query(`${base} ${where} ORDER BY ${order} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, {}, { timeout: 900 }),
    sf.queryOne(`SELECT COUNT(*) AS N FROM (${base} ${where})`, {}, { timeout: 900 }),
  ]);
  res.json({ data: rows, total: Number(cnt?.N || 0), page, limit, columns: cols, calcColumns: [...calc], blocks,
    qtyMonth: req.query.qtyMonth || null, level, ref: { rows: ref.rows, cached: !!ref.cached, from: lo, to: hi },
    elapsed_ms: Date.now() - t0 });
}));

/* text columns only, from the masters / the grid table (a computed column answers []) */
router.get('/auto-sale-grid/matrix/distinct', P_VIEW, asyncHandler(async (req, res) => {
  const level = levelOf(req.query.level);
  const col = String(req.query.col || '');
  const s = String(req.query.search || '').trim();
  const like = v => (s ? ` AND TO_VARCHAR(${v}) ILIKE '%${esc(s, 150)}%'` : '');
  const src = {
    ST_CD: ['ST_CD', E.T_STORE], ST_NM: ['ST_NM', E.T_STORE],
    SEG: ['SEG', E.T_PROD], DIV: ['"DIV"', E.T_PROD], SUB_DIV: ['SUB_DIV', E.T_PROD], MAJ_CAT: ['MAJ_CAT', E.T_PROD], SSN: ['SSN', E.T_PROD],
    GRID_VALUE: [gvN('SUB_VALUE'), saleT(level)],
  }[col];
  if (!src) return res.json({ values: [], capped: false });
  const rows = await sf.query(`SELECT DISTINCT ${src[0]} AS V FROM ${src[1]} WHERE ${src[0]} IS NOT NULL${like(src[0])} ORDER BY 1 LIMIT 1000`);
  res.json({ values: rows.map(r => (r.V == null ? '' : String(r.V))), capped: rows.length === 1000 });
}));

/* ══════════════════════════════════════════════════════════════════════════
   COMPUTE
   ══════════════════════════════════════════════════════════════════════════ */
const jobs = new Map();
const evict = id => setTimeout(() => jobs.delete(id), 60 * 60 * 1000).unref?.();

router.post('/auto-sale-grid/compute', P_MANAGE, asyncHandler(async (req, res) => {
  const r = await startGridCompute(req.body, E.actor(req));
  res.status(r.status).json(r.json);
}));

/* Start a grid Generate run: the page's POST /compute and the pipeline's SALE stage.
   Returns { status, json } as soon as the run is logged; the compute runs in the background. */
async function startGridCompute(reqBody, by) {
  await ensureTables();
  const body = reqBody || {};
  const fail = (status, error) => ({ status, json: { error } });
  let level;
  try { level = levelOf(body.level); } catch (e) { return fail(400, e.message); }
  if (!E.isDate(body.asOf)) return fail(400, 'asOf (YYYY-MM-DD) is required.');
  if (body.asOf > E.istYesterday()) {
    return fail(400, `As-of ${body.asOf} is today or later — pick ${E.istYesterday()} or an earlier day.`);
  }
  const running = await sf.queryOne(`SELECT RUN_ID, GRID_LEVEL FROM ${T_RUN} WHERE STATUS = 'RUNNING'
      AND STARTED_AT > DATEADD(HOUR, -3, ${NOW_IST}) ORDER BY RUN_ID DESC LIMIT 1`);
  if (running) return fail(409, `A grid run is already in progress (run ${running.RUN_ID}, ${running.GRID_LEVEL}).`);

  const asOf = body.asOf;
  const baseLabel = E.monthLabel(E.monthFirst(E.parse(asOf)));
  let months = (Array.isArray(body.months) ? body.months : []).map(m => String(m).toUpperCase()).filter(m => E.parseMonthLabel(m));
  months = [...new Set([baseLabel, ...months])]
    .sort((x, y) => E.parseMonthLabel(x) - E.parseMonthLabel(y))
    .filter(m => E.parseMonthLabel(m) >= E.parseMonthLabel(baseLabel))
    .slice(0, 13);
  let roles; let blocks;
  try { ({ roles, blocks } = E.parseRoleBlocks(body.blocks, asOf)); } catch (e) {
    return fail(e.status || 400, e.message);
  }
  const P = (await loadGridParams()).params;
  const [gb, bgt] = await Promise.all([gridBudget(level, months), E.resolveBudget(months)]);
  if (!gb[baseLabel].session) {
    return fail(400, level === 'GAC'
      ? `Auto Sale MAJ CAT has no Live ${baseLabel} — Gen-Art × Colour takes its budget from MAJ CAT Live (approve the month first).`
      : `${saleT(level)} has no ${baseLabel} — the base month needs a grid budget (Bulk Upload > Sub-Level > Generate).`);
  }
  if (level === 'GAC') {
    try { await buildGacInputs(asOf, months); } catch (e) { return fail(500, `Gen-Art × Colour inputs (MAJ Live / ACC_DENSITY): ${e.message}`); }
  }
  const noBgt = months.filter(m => !gb[m].session);
  const lwWarn = [];
  {
    const g = await E.loadGrowthPct();
    const src = await E.dayWiseSources(E.lwFinalMonths(asOf, roles.main.frm, roles.main.to));
    P.lwSsnPct = E.seasonFloorFrac(g);   // the Season floor % row of the Growth / de-growth tab (shared with MAJ CAT)
    P.lwFinal = { cfg: g.cfg, savedAt: g.savedAt || null,
      sources: src.filter(x => x.table).map(({ month, table, session }) => ({ month, table, session })) };
    const miss = src.filter(x => !x.table).map(x => x.month);
    if (!P.lwFinal.sources.length) lwWarn.push('LW VS REM: no day-wise plan for the L-7 / as-of month — the day-contri ratio is used instead of FINAL LW.');
    else if (miss.length) lwWarn.push(`LW VS REM (FINAL LW): no day-wise plan for ${miss.join(', ')}.`);
  }
  /* the reference cache spans every block (the info ones too), so View reference data and Generate share it */
  const valid = blocks.filter(b => E.isDate(b.frm) && E.isDate(b.to) && b.frm <= b.to);
  const [lo, hi] = spanOf(valid);
  /* the stored Day Variant Art Ref Data must cover every reference day before a run is recorded */
  try { await refCoverage(lo, hi); } catch (e) { return fail(e.status || 400, e.message); }
  const refKey = refKeyOf(level, lo, hi);
  const scope = E.normScope(body.scope);   // Optional scope (the pipeline); null = the whole estate
  const runId = Date.now();
  const sessions = Object.fromEntries(months.map(m => [m, { grid: gb[m], valueFrom: bgt[m] }]));
  await sf.query(
    `INSERT INTO ${T_RUN} (RUN_ID, GRID_LEVEL, STATUS, AS_OF, BASE_MONTH, MONTHS, BLOCKS, PARAMS, BGT_SESSIONS, REF_KEY, STARTED_AT, STARTED_BY)
     SELECT ${runId}, @l, 'RUNNING', '${asOf}'::DATE, '${baseLabel}', PARSE_JSON(@m), PARSE_JSON(@b), PARSE_JSON(@p), PARSE_JSON(@s), @k, ${NOW_IST}, @by`,
    { l: level, m: JSON.stringify(months), b: JSON.stringify(blocks), p: JSON.stringify({ ...P, densitySource: E.DENSITY_SOURCE, gridColumn: LEVELS[level].col, ...(scope ? { scope } : {}) }),
      s: JSON.stringify(sessions), k: refKey, by });

  const jobId = `asg-${runId}`;
  const job = { jobId, runId, level, phase: 'reference', started: Date.now(), ended: false, ok: null, months };
  jobs.set(jobId, job);
  const started = { status: 200, json: { jobId, runId, level, months, budget: gb, warnings: [
    ...lwWarn,
    ...(noBgt.length ? [`No ${LEVELS[level].label} budget for ${noBgt.join(', ')} — those months plan from ALGO / STR only.`] : []),
    ...(scope ? [`Scoped run (${E.scopeLabel(scope)}) — it cannot be approved to Live.`] : []),
  ] } };

  (async () => {
    try {
      const ref = await ensureRef(level, lo, hi, by, Math.max(REF_TTL_H - 1, 0.5));
      job.reference = ref;
      job.phase = 'computing';
      const grid = { level, refT: T_REF, refKey: ref.key, saleT: saleT(level), dispT: dispT(level), gvSql: LEVELS[level].col };
      await sf.query(E.buildSql({ runId, asOf, months, bgt, roles, P, by, grid, table: T_OUT, scope }), {}, { warehouse: WH, timeout: 3600 });
      if (E.scopeHasProd(scope)) { job.phase = 'scope'; await E.applyProdScope(T_OUT, runId, scope); }
      if (months.length > 1) {
        job.phase = 'references';
        await sf.query(E.refCopySql(T_OUT, `RUN_ID = ${runId}`, true), {}, { warehouse: WH, timeout: 1800 });
        await sf.query(E.projLwSql({
          table: T_OUT, where: `RUN_ID = ${runId}`, lwFrom: roles.main.frm, lwTo: roles.main.to, grid: true, runTable: T_RUN,
          J: `PARSE_JSON('${JSON.stringify({ lwSsnPct: P.lwSsnPct, lwSsnPctMonths: P.lwSsnPctMonths, ageFactor: P.ageFactor, new2AgeSsn: P.new2AgeSsn, lwGrMonths: P.lwGrMonths }).replace(/'/g, "''")}')`,
        }), {}, { warehouse: WH, timeout: 1800 });
      }
      let trfErr = null;
      try {
        await gridTrfSteps({ runId, level, months, opStkDate: P.opStkDate, job });
      } catch (e) {
        trfErr = `Transfer In columns failed: ${e.message}`;
        job.warning = trfErr;
      }
      job.phase = 'counting';
      const cnt = await sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_OUT} WHERE RUN_ID = ${runId}`);
      job.phase = 'pruning';
      /* approved runs are never pruned; per level the newest KEEP_RUNS unapproved runs keep their rows */
      await sf.query(`DELETE FROM ${T_OUT}
          WHERE GRID_LEVEL = '${level}'
            AND RUN_ID NOT IN (SELECT RUN_ID FROM ${T_APPR})
            AND RUN_ID NOT IN (SELECT RUN_ID FROM ${T_RUN}
                                WHERE GRID_LEVEL = '${level}' AND (STATUS = 'DONE' OR RUN_ID = ${runId})
                                  AND RUN_ID NOT IN (SELECT RUN_ID FROM ${T_APPR})
                                ORDER BY RUN_ID DESC LIMIT ${KEEP_RUNS})`, {}, { warehouse: WH, timeout: 900 });
      await sf.query(`DELETE FROM ${T_OPSTK} WHERE RUN_ID NOT IN (SELECT DISTINCT RUN_ID FROM ${T_OUT})`, {}, { warehouse: WH, timeout: 600 });
      await sf.query(`UPDATE ${T_RUN} SET STATUS = 'DONE', ROWS_SAVED = ${Number(cnt?.N || 0)},
          COMPLETED_AT = ${NOW_IST}, ERROR_MSG = @e WHERE RUN_ID = ${runId}`, { e: trfErr ? trfErr.slice(0, 3900) : null });
      Object.assign(job, { phase: 'done', ended: true, ok: true, rows: Number(cnt?.N || 0), elapsedMs: Date.now() - job.started });
      /* Auto PR follows every successful Generate, at this grid level (see autoPr.autoPrAfterGenerate) */
      if (body.autoPr !== false) {
        if (trfErr) job.autoPr = { skipped: 'Transfer In columns failed — Auto PR not run.' };
        else { job.autoPr = { queued: true }; require('./autoPr').autoPrAfterGenerate(level, runId, by, P.autoPr); }
      }
    } catch (e) {
      Object.assign(job, { phase: 'failed', ended: true, ok: false, error: e.message });
      await sf.query(`UPDATE ${T_RUN} SET STATUS = 'FAILED', ERROR_MSG = @e, COMPLETED_AT = ${NOW_IST}
          WHERE RUN_ID = ${runId}`, { e: String(e.message).slice(0, 3900) }).catch(() => {});
      await sf.query(`DELETE FROM ${T_OUT} WHERE RUN_ID = ${runId}`, {}, { warehouse: WH }).catch(() => {});
    } finally { evict(jobId); }
  })();
  return started;
}

/* Transfer In columns of a grid run: OP STOCK per grid value (opening stock date set), then month by month. Throws. */
async function gridTrfSteps({ runId, level, months, opStkDate, job = {} }) {
  if (opStkDate) {
    job.phase = `opening stock ${opStkDate}`;
    await sf.query(`DELETE FROM ${T_OPSTK} WHERE RUN_ID = ${runId}`);
    await sf.query(`INSERT INTO ${T_OPSTK} (RUN_ID, STOCK_DATE, ST_CD, MAJ_CAT, GRID_VALUE, Q)
        SELECT ${runId}, '${opStkDate}'::DATE, ST_CD, MAJ_CAT, GRID_VALUE, Q FROM (${TRF.openStockSql(opStkDate, LEVELS[level].col)})`,
    {}, { warehouse: WH, timeout: 1800 });
    const os = await sf.queryOne(`SELECT SUM(s.Q) AS TOT, SUM(IFF(o.ST_CD IS NULL, s.Q, 0)) AS UNPLANNED
        FROM ${T_OPSTK} s
        LEFT JOIN (SELECT DISTINCT ST_CD, UPPER(TRIM(MAJ_CAT)) AS MAJ_CAT, GRID_VALUE FROM ${T_OUT} WHERE RUN_ID = ${runId} AND MONTH_NO = 0) o
          ON o.ST_CD = s.ST_CD AND o.MAJ_CAT = s.MAJ_CAT AND o.GRID_VALUE = s.GRID_VALUE
        WHERE s.RUN_ID = ${runId}`, {}, { warehouse: WH });
    job.openStock = { date: opStkDate, total: Number(os?.TOT || 0), unplanned: Number(os?.UNPLANNED || 0) };
  }
  for (let i = 0; i < months.length; i++) {
    job.phase = `transfer-in ${months[i]}`;
    await sf.query(TRF.trfStepSql({ runId, months, i, T: trfT(level), opStk: !!opStkDate, grid: true }), {}, { warehouse: WH, timeout: 1800 });
  }
}

/* Re-work the Transfer In columns of a finished grid run (the pipeline's retry). */
async function rerunGridTrf(runId) {
  await ensureTables();
  const run = await sf.queryOne(`SELECT STATUS, GRID_LEVEL, MONTHS, PARAMS:opStkDate::STRING AS OPS FROM ${T_RUN} WHERE RUN_ID = ${Number(runId)}`);
  if (!run || run.STATUS !== 'DONE') throw new Error(`Sub-Grid run ${runId} is not finished.`);
  const months = typeof run.MONTHS === 'string' ? JSON.parse(run.MONTHS) : run.MONTHS;
  await gridTrfSteps({ runId: Number(runId), level: run.GRID_LEVEL, months, opStkDate: run.OPS || null });
  await sf.query(`UPDATE ${T_RUN} SET ERROR_MSG = NULL WHERE RUN_ID = ${Number(runId)} AND ERROR_MSG ILIKE 'Transfer In columns failed%'`);
}

router.get('/auto-sale-grid/status/:jobId', P_VIEW, asyncHandler(async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (job) return res.json(job);
  const runId = Number(String(req.params.jobId).replace(/^asg-/, ''));
  const row = Number.isFinite(runId)
    ? await sf.queryOne(`SELECT STATUS, ROWS_SAVED, ERROR_MSG FROM ${T_RUN} WHERE RUN_ID = ${runId}`) : null;
  if (!row) return res.status(404).json({ error: 'Unknown job.' });
  res.json({ jobId: req.params.jobId, runId, phase: row.STATUS.toLowerCase(), ended: row.STATUS !== 'RUNNING',
    ok: row.STATUS === 'DONE', rows: row.ROWS_SAVED, error: row.ERROR_MSG });
}));

const jparse = v => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return v; } })() : v);

router.get('/auto-sale-grid/runs', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const level = levelOf(req.query.level);
  const rows = await sf.query(`SELECT RUN_ID, GRID_LEVEL, STATUS, TO_VARCHAR(AS_OF, 'YYYY-MM-DD') AS AS_OF, BASE_MONTH, MONTHS, BLOCKS,
      BGT_SESSIONS, ROWS_SAVED, TO_VARCHAR(STARTED_AT, 'YYYY-MM-DD HH24:MI') AS STARTED_AT,
      TO_VARCHAR(COMPLETED_AT, 'YYYY-MM-DD HH24:MI') AS COMPLETED_AT, STARTED_BY, ERROR_MSG, PARAMS:opStkDate::STRING AS OP_STK_DATE
    FROM ${T_RUN}
    WHERE GRID_LEVEL = @l AND (RUN_ID IN (SELECT RUN_ID FROM (SELECT RUN_ID FROM ${T_RUN} WHERE GRID_LEVEL = @l ORDER BY RUN_ID DESC LIMIT 30))
       OR RUN_ID IN (SELECT RUN_ID FROM ${T_APPR}))
    ORDER BY RUN_ID DESC`, { l: level });
  const [kept, appr] = await Promise.all([
    sf.query(`SELECT DISTINCT RUN_ID FROM ${T_OUT} WHERE GRID_LEVEL = @l`, { l: level }),
    sf.query(`SELECT MONTH_YEAR, RUN_ID, APPROVED_BY, TO_VARCHAR(APPROVED_AT, 'YYYY-MM-DD HH24:MI') AS APPROVED_AT
        FROM ${T_APPR} WHERE GRID_LEVEL = @l`, { l: level }),
  ]);
  const keptSet = new Set(kept.map(r => String(r.RUN_ID)));
  res.json({
    level,
    runs: rows.map(r => ({ ...r, RUN_ID: String(r.RUN_ID), MONTHS: jparse(r.MONTHS), BLOCKS: jparse(r.BLOCKS),
      BGT_SESSIONS: jparse(r.BGT_SESSIONS), hasData: keptSet.has(String(r.RUN_ID)),
      approvedMonths: appr.filter(a => String(a.RUN_ID) === String(r.RUN_ID)).map(a => a.MONTH_YEAR) })),
    approval: appr.map(a => ({ ...a, RUN_ID: String(a.RUN_ID) })),
  });
}));

/* ══════════════════════════════════════════════════════════════════════════
   RESULT GRID — the MAJ_CAT grid's columns with GRID_VALUE after MAJ_CAT
   ══════════════════════════════════════════════════════════════════════════ */
/* Auto vs Budget GAP (05-Nov-2026): the RXL-closed plan (SALE_*_RXL_CAP — the number that is approved; a later
   month holds its plan there too) against the grid budget (BGT_SALE_*), computed on read, so every saved run has
   it. + = plan above budget, - = short of budget. % = plan / budget - 1, x100 (AsnGrid's signed GAP % format);
   NA when the row has no budget (an unbudgeted grid value is all upside, not a %). V in lakhs, as BGT_SALE_V. */
const GAP_VIRT = {
  GAP_Q:     'COALESCE(SALE_Q_RXL_CAP, 0) - COALESCE(BGT_SALE_Q, 0)',
  GAP_Q_PCT: '(COALESCE(SALE_Q_RXL_CAP, 0) / NULLIF(BGT_SALE_Q, 0) - 1) * 100',
  GAP_V:     'COALESCE(SALE_V_RXL_CAP, 0) - COALESCE(BGT_SALE_V, 0)',
  GAP_V_PCT: '(COALESCE(SALE_V_RXL_CAP, 0) / NULLIF(BGT_SALE_V, 0) - 1) * 100',
};
const GAP_EXPORT = { GAP_Q: 0, GAP_Q_PCT: 1, GAP_V: 4, GAP_V_PCT: 1 };   // decimals in the export file
const GRID_NA = new Set([...E.GRID_KEEP_NULL, 'GAP_Q_PCT', 'GAP_V_PCT']);
const COLS = (() => {
  const c = [...E.GRID_COLS];
  c.splice(c.indexOf('MAJ_CAT') + 1, 0, 'GRID_VALUE');
  c.splice(c.indexOf('SALE_Q_RXL_CAP') + 1, 0, ...Object.keys(GAP_VIRT));
  return c;
})();
/* Gen-Art x Colour (05-Nov-2026, user: "grid column contains both — show them separately"): the stored key stays
   "<gen-art> | <colour>" (utils/gacKey — Transfer In, Auto PR and DC stock join on it); the grid, filters, sort and
   export show it as two columns, GEN_ART_NUMBER and CLR, in GRID_VALUE's place. */
const GAC_VIRT = {
  GEN_ART_NUMBER: "SPLIT_PART(GRID_VALUE, ' | ', 1)",
  CLR: "SPLIT_PART(GRID_VALUE, ' | ', 2)",
};
const GAC_COLS = COLS.flatMap(c => (c === 'GRID_VALUE' ? Object.keys(GAC_VIRT) : [c]));
const colsOf = level => (level === 'GAC' ? GAC_COLS : COLS);
const VIRT = { ...GAC_VIRT, ...GAP_VIRT };
const cx = c => (VIRT[c] ? `(${VIRT[c]})` : E.gridExpr(c));                      // select / sort
const fk = c => (GAP_VIRT[c] ? `TO_VARCHAR((${GAP_VIRT[c]})::FLOAT)`              // filter value
  : GAC_VIRT[c] ? `TO_VARCHAR(${GAC_VIRT[c]})` : E.filterKey(c));
const xx = c => (GAP_VIRT[c] ? `ROUND(${GAP_VIRT[c]}, ${GAP_EXPORT[c]})`         // export
  : GAC_VIRT[c] || E.exportExpr(c));
/* the level a grid request is about: ?level=, else the run's own (Saved pages send only runId) */
async function levelOfQuery(q) {
  if (q.level) { try { return levelOf(q.level); } catch { /* fall through */ } }
  const id = Number(q.runId);
  if (!Number.isFinite(id)) return null;
  const r = await sf.queryOne(`SELECT GRID_LEVEL FROM ${T_RUN} WHERE RUN_ID = ${id}`).catch(() => null);
  return r?.GRID_LEVEL || null;
}

function gridWhere(q, cols = COLS) {
  const runId = Number(q.runId);
  if (!Number.isFinite(runId)) throw Object.assign(new Error('runId is required.'), { status: 400 });
  const parts = [`RUN_ID = ${runId}`];
  if (Array.isArray(q.livePairs) && q.livePairs.length) {
    parts[0] = `(${q.livePairs.map(([r, m]) => `(RUN_ID = ${Number(r)} AND MONTH_YEAR = '${esc(m, 20)}')`).join(' OR ')})`;
  } else if (q.month) {
    /* one month, or several picked together on the result chips (?month=OCT-2026,NOV-2026) */
    const ms = [...new Set(String(q.month).split(',').map(m => m.trim().toUpperCase()).filter(Boolean))];
    if (ms.length) parts.push(`MONTH_YEAR IN (${ms.map(m => `'${esc(m, 20)}'`).join(', ')})`);
  }
  const s = String(q.search || '').trim();
  if (s) {
    const like = `'%${esc(s, 100)}%'`;
    parts.push(`(ST_CD ILIKE ${like} OR ST_NM ILIKE ${like} OR MAJ_CAT ILIKE ${like} OR GRID_VALUE ILIKE ${like})`);
  }
  let f = {};
  try { f = q.filters ? (typeof q.filters === 'string' ? JSON.parse(q.filters) : q.filters) : {}; } catch { f = {}; }
  for (const [col, vals] of Object.entries(f || {})) {
    if (!cols.includes(col) || !Array.isArray(vals) || !vals.length) continue;
    const names = vals.filter(v => v !== '' && v != null).map(v => `'${esc(v)}'`);
    const or = [];
    if (names.length) or.push(`${fk(col)} IN (${names.join(', ')})`);
    if (vals.some(v => v === '' || v == null)) or.push(`${cx(col)} IS NULL`);
    if (or.length) parts.push(`(${or.join(' OR ')})`);
  }
  return `WHERE ${parts.join(' AND ')}`;
}
const ORDER0 = 'ST_CD, MAJ_CAT, GRID_VALUE, MONTH_NO';

async function serveGrid(q, res, extra = {}) {
  const cols = colsOf(await levelOfQuery(q));
  let where;
  try { where = gridWhere(q, cols); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const limit = Math.min(5000, Math.max(1, parseInt(q.limit, 10) || 100));
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const sort = cols.includes(q.sort) ? `${cx(q.sort)} ${dir} NULLS LAST` : ORDER0;
  const [rows, cnt, tot] = await Promise.all([
    sf.query(`SELECT ${cols.map(c => `${cx(c)} AS ${qid(c)}`).join(', ')} FROM ${T_OUT} ${where}
              ORDER BY ${sort} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, {}, { timeout: 600 }),
    sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_OUT} ${where}`),
    sf.queryOne(`SELECT SUM(BGT_Q) BGT_Q, SUM(BGT_V) BGT_V, SUM(IFF(MONTH_NO = M0, MTD_Q, 0)) MTD_Q, SUM(IFF(MONTH_NO = M0, MTD_V, 0)) MTD_V,
                        SUM(AUTO_Q) AUTO_Q, SUM(AUTO_V) AUTO_V, SUM(FINAL_Q) FINAL_Q, SUM(FINAL_V) FINAL_V,
                        SUM(IFF(MONTH_NO = M0, L7_GM_V, 0)) L7_GM_V, SUM(IFF(MONTH_NO = M0, MTD_GM_V, 0)) MTD_GM_V, SUM(IFF(MONTH_NO = M0, L30_GM_V, 0)) L30_GM_V, SUM(AUTO_GM_V) AUTO_GM_V,
                        SUM(BGT_SALE_Q) BGT_SALE_Q, SUM(BGT_SALE_V) BGT_SALE_V,
                        SUM(FINAL_MONTH_AVG_Q) FINAL_MONTH_AVG_Q, SUM(FINAL_MONTH_AVG_V) FINAL_MONTH_AVG_V,
                        SUM(FINAL_MONTH_AVG_Q * MNTH_DAYS) FINAL_MONTH_Q, SUM(FINAL_MONTH_AVG_V * MNTH_DAYS) FINAL_MONTH_V,
                        SUM(TTL_MONTH_SALE_Q) TTL_MONTH_SALE_Q, SUM(TTL_MONTH_SALE_V) TTL_MONTH_SALE_V,
                        SUM(SALE_V_RXL_CAP) SALE_V_RXL_CAP, SUM(SALE_Q_RXL_CAP) SALE_Q_RXL_CAP,
                        SUM(${GAP_VIRT.GAP_Q}) GAP_Q, SUM(${GAP_VIRT.GAP_V}) GAP_V,
                        (SUM(COALESCE(SALE_Q_RXL_CAP, 0)) / NULLIF(SUM(BGT_SALE_Q), 0) - 1) * 100 GAP_Q_PCT,
                        (SUM(COALESCE(SALE_V_RXL_CAP, 0)) / NULLIF(SUM(BGT_SALE_V), 0) - 1) * 100 GAP_V_PCT
                 FROM (SELECT *, MIN(MONTH_NO) OVER () AS M0 FROM ${T_OUT} ${where})`),
  ]);
  return res.json({ data: rows, total: Number(cnt?.N || 0), page, limit, columns: cols, naCols: [...GRID_NA], totals: tot, ...extra });
}

async function serveDistinct(q, res) {
  const col = q.col;
  const cols = colsOf(await levelOfQuery(q));
  if (!cols.includes(col)) return res.json({ values: [], capped: false });
  let where;
  try { where = gridWhere({ ...q, filters: null, search: null }, cols); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const s = String(q.search || '').trim();
  const ex = cx(col);
  const vsel = GAP_VIRT[col] ? 'TO_VARCHAR(X::FLOAT)' : GAC_VIRT[col] ? 'X' : E.filterKey(col).replace(ex, 'X').replace(qid(col), 'X');
  const rows = await sf.query(`SELECT ${vsel} AS V
      FROM (SELECT DISTINCT ${ex} AS X FROM ${T_OUT} ${where}
            ${s ? `AND ${fk(col)} ILIKE '%${esc(s, 100)}%'` : ''}) ORDER BY X NULLS FIRST LIMIT 1000`);
  return res.json({ values: rows.map(r => (r.V == null ? '' : String(r.V))), capped: rows.length === 1000 });
}

router.get('/auto-sale-grid/result', P_VIEW, asyncHandler(async (req, res) => serveGrid(req.query, res)));
router.get('/auto-sale-grid/result/distinct', P_VIEW, asyncHandler(async (req, res) => serveDistinct(req.query, res)));

/* Pivot on Saved / Live (17-Nov-2026): the MAJ_CAT pivot on this level's result table, with the grid
   value as one more row column (before, the Sub-Grid page called /auto-sale-new/pivot on the MAJ_CAT
   table with the grid's run ids - empty). Grid run ids are unique, so the parts' RUN_ID scope the level. */
E.mountAsnPivot(router, '/auto-sale-grid', P_VIEW, { table: T_OUT, extraDims: ['GRID_VALUE', 'GRID_LEVEL'] });

/* ══════════════════════════════════════════════════════════════════════════
   APPROVAL — which run is the plan for a level x month
   ══════════════════════════════════════════════════════════════════════════ */
const monthRe = /^[A-Z]{3}-\d{4}$/;
const cleanMonths = arr => [...new Set((Array.isArray(arr) ? arr : []).map(m => String(m).toUpperCase().trim()))].filter(m => monthRe.test(m));
const inList = ms => ms.map(m => `'${m}'`).join(', ');

/* Approve months of ONE grid run (the page's POST and the pipeline's APPROVE stage). Throws { status }. */
async function approveGridMonths(runId, months, note, by) {
  await ensureTables();
  const run = await sf.queryOne(`SELECT STATUS, GRID_LEVEL, PARAMS:scope AS SCOPE FROM ${T_RUN} WHERE RUN_ID = ${runId}`);
  if (!run || run.STATUS !== 'DONE') throw Object.assign(new Error('Only a finished run can be approved.'), { status: 400 });
  E.assertNotScoped(run.SCOPE);
  const level = run.GRID_LEVEL;
  const have = await sf.query(`SELECT DISTINCT MONTH_YEAR AS M FROM ${T_OUT} WHERE RUN_ID = ${runId} AND MONTH_YEAR IN (${inList(months)})`);
  const haveSet = new Set(have.map(r => r.M));
  const missing = months.filter(m => !haveSet.has(m));
  if (missing.length) throw Object.assign(new Error(`This run holds no rows for ${missing.join(', ')}.`), { status: 400 });
  const prev = await sf.query(`SELECT MONTH_YEAR, RUN_ID FROM ${T_APPR} WHERE GRID_LEVEL = @l AND MONTH_YEAR IN (${inList(months)})`, { l: level });
  const prevBy = Object.fromEntries(prev.map(r => [r.MONTH_YEAR, r.RUN_ID]));
  await sf.query(`MERGE INTO ${T_APPR} t
    USING (SELECT VALUE::STRING AS MONTH_YEAR FROM TABLE(FLATTEN(PARSE_JSON(@m)))) s
       ON t.GRID_LEVEL = @l AND t.MONTH_YEAR = s.MONTH_YEAR
    WHEN MATCHED THEN UPDATE SET t.RUN_ID = ${runId}, t.NOTE = @note, t.APPROVED_BY = @by, t.APPROVED_AT = ${NOW_IST}
    WHEN NOT MATCHED THEN INSERT (GRID_LEVEL, MONTH_YEAR, RUN_ID, NOTE, APPROVED_BY, APPROVED_AT)
         VALUES (@l, s.MONTH_YEAR, ${runId}, @note, @by, ${NOW_IST})`, { m: JSON.stringify(months), note, by, l: level });
  for (const m of months) {
    const pr = prevBy[m] != null ? Number(prevBy[m]) : 'NULL';
    await sf.query(`INSERT INTO ${T_APPR_LOG} (ACTION, GRID_LEVEL, MONTH_YEAR, RUN_ID, PREV_RUN_ID, NOTE, BY_USER, AT)
      SELECT 'APPROVE', @l, @m, ${runId}, ${pr}, @note, @by, ${NOW_IST}`, { l: level, m, note, by });
  }
  if (MIS_GRID_LEVELS.has(level)) republishMisViews('auto-sale-grid');
  return { ok: true, runId: String(runId), level, months };
}

router.post('/auto-sale-grid/approval', P_MANAGE, asyncHandler(async (req, res) => {
  const runId = Number(req.body?.runId);
  const months = cleanMonths(req.body?.months);
  const note = String(req.body?.note || '').slice(0, 500);
  if (!Number.isFinite(runId) || !months.length) return res.status(400).json({ error: 'runId and months are required.' });
  try { res.json(await approveGridMonths(runId, months, note, E.actor(req))); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));

router.delete('/auto-sale-grid/approval', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const level = levelOf(req.body?.level);
  const months = cleanMonths(req.body?.months);
  if (!months.length) return res.status(400).json({ error: 'months are required.' });
  const by = E.actor(req);
  const prev = await sf.query(`SELECT MONTH_YEAR, RUN_ID FROM ${T_APPR} WHERE GRID_LEVEL = @l AND MONTH_YEAR IN (${inList(months)})`, { l: level });
  await sf.query(`DELETE FROM ${T_APPR} WHERE GRID_LEVEL = @l AND MONTH_YEAR IN (${inList(months)})`, { l: level });
  for (const r of prev) {
    await sf.query(`INSERT INTO ${T_APPR_LOG} (ACTION, GRID_LEVEL, MONTH_YEAR, RUN_ID, PREV_RUN_ID, BY_USER, AT)
      SELECT 'UNAPPROVE', @l, @m, NULL, ${Number(r.RUN_ID)}, @by, ${NOW_IST}`, { l: level, m: r.MONTH_YEAR, by });
  }
  if (prev.length && MIS_GRID_LEVELS.has(level)) republishMisViews('auto-sale-grid');
  res.json({ ok: true, removed: prev.length });
}));

router.get('/auto-sale-grid/approval-log', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const level = levelOf(req.query.level);
  const rows = await sf.query(`SELECT l.ACTION, l.MONTH_YEAR, TO_VARCHAR(l.RUN_ID) AS RUN_ID, TO_VARCHAR(l.PREV_RUN_ID) AS PREV_RUN_ID,
      l.NOTE, l.BY_USER, TO_VARCHAR(l.AT, 'YYYY-MM-DD HH24:MI') AS AT,
      TO_VARCHAR(l.AT, 'YYYY-MM-DD"T"HH24:MI:SS.FF3') AS AT_TS,
      -- the run each row names (approve: RUN_ID, unapprove: PREV_RUN_ID): when it ran, and whether it still exists
      TO_VARCHAR(r.STARTED_AT, 'YYYY-MM-DD HH24:MI') AS RUN_AT, r.STARTED_BY AS RUN_BY, IFF(r.RUN_ID IS NULL, FALSE, TRUE) AS RUN_EXISTS,
      TO_VARCHAR(p.STARTED_AT, 'YYYY-MM-DD HH24:MI') AS PREV_RUN_AT, IFF(p.RUN_ID IS NULL, FALSE, TRUE) AS PREV_RUN_EXISTS
    FROM ${T_APPR_LOG} l
    LEFT JOIN ${T_RUN} r ON r.RUN_ID = COALESCE(l.RUN_ID, l.PREV_RUN_ID)
    LEFT JOIN ${T_RUN} p ON p.RUN_ID = l.PREV_RUN_ID
    WHERE l.GRID_LEVEL = @l ORDER BY l.AT DESC LIMIT ${String(req.query.all || '') === '1' ? 5000 : 200}`, { l: level });
  res.json({ log: rows });
}));

router.delete('/auto-sale-grid/runs/:runId', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const runId = Number(req.params.runId);
  if (!Number.isFinite(runId)) return res.status(400).json({ error: 'Bad runId.' });
  const used = await sf.query(`SELECT MONTH_YEAR FROM ${T_APPR} WHERE RUN_ID = ${runId}`);
  if (used.length) return res.status(409).json({ error: `Approved for ${used.map(r => r.MONTH_YEAR).join(', ')} — unapprove those months first.` });
  const run = await sf.queryOne(`SELECT STATUS FROM ${T_RUN} WHERE RUN_ID = ${runId}`);
  if (run?.STATUS === 'RUNNING') return res.status(409).json({ error: 'This run is still computing.' });
  await sf.query(`DELETE FROM ${T_OUT} WHERE RUN_ID = ${runId}`, {}, { warehouse: WH, timeout: 600 });
  await sf.query(`DELETE FROM ${T_OPSTK} WHERE RUN_ID = ${runId}`, {}, { warehouse: WH, timeout: 600 }).catch(() => {});
  await sf.query(`DELETE FROM ${T_RUN} WHERE RUN_ID = ${runId}`);
  res.json({ ok: true });
}));

/* ══════════════════════════════════════════════════════════════════════════
   LIVE — the approved grid plan, per level, the current month and later
   ══════════════════════════════════════════════════════════════════════════ */
const MONS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const monthKey = (m) => { const [a, y] = String(m).split('-'); return Number(y) * 12 + MONS.indexOf(a); };
const curMonthKey = () => { const [y, mo] = E.istToday().split('-'); return Number(y) * 12 + Number(mo) - 1; };

router.get('/auto-sale-grid/live/months', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const level = levelOf(req.query.level);
  const rows = await sf.query(`SELECT a.MONTH_YEAR, TO_VARCHAR(a.RUN_ID) AS RUN_ID, a.NOTE, a.APPROVED_BY,
      TO_VARCHAR(a.APPROVED_AT, 'YYYY-MM-DD HH24:MI') AS APPROVED_AT,
      TO_VARCHAR(r.AS_OF, 'YYYY-MM-DD') AS AS_OF, TO_VARCHAR(r.STARTED_AT, 'YYYY-MM-DD HH24:MI') AS RUN_AT, r.STARTED_BY AS RUN_BY
    FROM ${T_APPR} a LEFT JOIN ${T_RUN} r ON r.RUN_ID = a.RUN_ID WHERE a.GRID_LEVEL = @l`, { l: level });
  res.json({ level, months: rows.filter(r => monthKey(r.MONTH_YEAR) >= curMonthKey()).sort((x, y) => monthKey(x.MONTH_YEAR) - monthKey(y.MONTH_YEAR)) });
}));

async function liveRuns(q) {
  const level = levelOf(q.level);
  const ms = cleanMonths(String(q.months || q.month || '').split(','));
  if (!ms.length) return [];
  const rows = await sf.query(`SELECT MONTH_YEAR, TO_VARCHAR(RUN_ID) AS RUN_ID FROM ${T_APPR}
      WHERE GRID_LEVEL = @l AND MONTH_YEAR IN (${inList(ms)})`, { l: level });
  return rows.map(r => [r.RUN_ID, r.MONTH_YEAR]);
}
const liveQuery = (q, pairs) => ({ ...q, month: null, runId: pairs[0][0], livePairs: pairs });

router.get('/auto-sale-grid/live', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const pairs = await liveRuns(req.query);
  if (!pairs.length) return res.json({ data: [], total: 0, columns: colsOf(await levelOfQuery(req.query)), totals: null, approved: false });
  return serveGrid(liveQuery(req.query, pairs), res, { approved: true, runIds: pairs.map(p => p[0]) });
}));
router.get('/auto-sale-grid/live/distinct', P_VIEW, asyncHandler(async (req, res) => {
  const pairs = await liveRuns(req.query);
  if (!pairs.length) return res.json({ values: [], capped: false });
  return serveDistinct(liveQuery(req.query, pairs), res);
}));

/* ══════════════════════════════════════════════════════════════════════════
   STREAMED CSV EXPORT — as Auto Sale's (autoSaleNew.js): a ticket, then the file
   ══════════════════════════════════════════════════════════════════════════ */
const TICKET_TYP = 'asg-export-dl';
const EXPORT_KEYS = ['kind', 'level', 'runId', 'month', 'months', 'search', 'filters', 'sort', 'dir', 'cols', 'fmt'];   // fmt 'xlsx' = Excel

async function exportPlan(q) {
  const kind = q.kind === 'live' ? 'live' : 'result';
  let gq = q;
  if (kind === 'live') {
    const pairs = await liveRuns(q);
    if (!pairs.length) throw Object.assign(new Error('No approved run for those months.'), { status: 404 });
    gq = liveQuery(q, pairs);
  }
  const all = colsOf(await levelOfQuery(gq));
  const where = gridWhere(gq, all);
  const want = String(q.cols || '').split(',').map(c => c.trim()).filter(c => all.includes(c));
  const cols = want.length ? [...new Set(want)] : all;
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const order = all.includes(q.sort) ? `${cx(q.sort)} ${dir} NULLS LAST` : ORDER0;
  const lv = String(q.level || '').toUpperCase().replace(/[^A-Z]/g, '');
  const ext = q.fmt === 'xlsx' ? 'xlsx' : 'csv';
  return { where, cols, order, xlsx: ext === 'xlsx',
    file: kind === 'live' ? `aks_auto_sale_grid_${lv}_live_${String(q.months || q.month || '').replace(/,/g, '_')}.${ext}`
      : `aks_auto_sale_grid_${lv}_${String(q.month || 'all').replace(/,/g, '_')}_${q.runId}.${ext}` };
}

router.post('/auto-sale-grid/export-ticket', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const q = Object.fromEntries(EXPORT_KEYS.filter(k => req.body?.[k] != null && req.body[k] !== '')
    .map(k => [k, typeof req.body[k] === 'string' ? req.body[k] : JSON.stringify(req.body[k])]));
  let plan;
  try { plan = await exportPlan(q); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const n = Number((await sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_OUT} ${plan.where}`, {}, { timeout: 600 }))?.N || 0);
  if (!n) return res.status(404).json({ error: 'No rows to export.' });
  const ticket = jwt.sign({ typ: TICKET_TYP, q }, JWT_SECRET, { expiresIn: 120 });
  res.json({ ticket, rows: n, file: plan.file });
}));

router.get('/auto-sale-grid/export', P_VIEW, asyncHandler(async (req, res) => {
  let t;
  try {
    t = jwt.verify(String(req.query.ticket || ''), JWT_SECRET);
    if (t.typ !== TICKET_TYP) throw new Error('wrong ticket type');
  } catch (e) {
    return res.status(401).json({ error: e.name === 'TokenExpiredError' ? 'this download link has expired — click Export again' : 'a valid download ticket is required' });
  }
  let plan;
  try { plan = await exportPlan(t.q || {}); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  if (plan.xlsx) return asn.xlsxExport({ ...plan, table: T_OUT, expr: xx, na: GRID_NA }, res);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${plan.file.replace(/[^\w.-]/g, '_')}"`);
  res.write(`${plan.cols.join(',')}\n`);
  const drain = () => new Promise(resolve => res.once('drain', resolve));
  let buf = '';
  try {
    await sf.stream(`SELECT ${plan.cols.map(c => `${xx(c)} AS ${qid(c)}`).join(', ')}
        FROM ${T_OUT} ${plan.where} ORDER BY ${plan.order}`, {}, (row) => {
      buf += `${plan.cols.map(c => (row[c] == null && GRID_NA.has(c) ? 'NA' : E.csvCell(row[c]))).join(',')}\n`;
      if (buf.length < 1 << 20) return undefined;
      const ok = res.write(buf); buf = '';
      return ok ? undefined : drain();
    }, { timeout: 3600 });
    if (buf) res.write(buf);
    res.end();
  } catch (e) {
    res.end(`${buf}\nEXPORT FAILED: ${String(e.message).replace(/\s+/g, ' ').slice(0, 300)}\n`);
  }
}));

/* ══════════════════════════════════════════════════════════════════════════
   COMPACT VIEW (user, 13-Nov-2026) — page /aks/auto-sale-grid/compact
   One level x month of the Sub-Grid plan as a drill-down tree: Store -> DIV -> SUB_DIV -> MAJ_CAT ->
   grid value (order chosen on the page), L7D and MTD side by side. Snowflake does every total; the page
   only receives the rows of the branch it opened.
   Totals are CORRECT at every level, never "sum of percentages":
     sum    quantities, values, per-day figures, AREA
     ratio  PSF = SUM(<B>_AVG_V_PD) / SUM(AREA)            (the engine's SALE PSF = AVG_V_PD / AREA)
            GM% = SUM(<B>_GM_V) / SUM(<B>_V)               (the engine's gmPct)
     wavg   ACH% = area-weighted (exact for one store: = PSF / store PSF, as the engine)
     avg    an extra column that is a rate / days / price (marked "avg" on the page)
   ══════════════════════════════════════════════════════════════════════════ */
const CMP_DIMS = { ST_CD: 'Store', DIV: 'DIV', SUB_DIV: 'SUB DIV', MAJ_CAT: 'MAJ CAT', GRID_VALUE: 'Grid value', SEG: 'SEG', SSN: 'SSN', STAT: 'State' };
const cq = c => `"${c}"`;
const CMP_MEASURES = [
  ...['L7', 'MTD', 'L30'].flatMap(b => [
    { key: `${b}_Q`, label: 'Sale Q', block: b, agg: 'sum', sql: `SUM(COALESCE(${b}_Q, 0))` },
    { key: `${b}_V`, label: 'Sale V', block: b, agg: 'sum', sql: `SUM(COALESCE(${b}_V, 0))` },
    { key: `${b}_AVG_Q_PD`, label: 'Q / day', block: b, agg: 'sum', sql: `SUM(COALESCE(${b}_AVG_Q_PD, 0))` },
    { key: `${b}_AVG_V_PD`, label: 'V / day', block: b, agg: 'sum', sql: `SUM(COALESCE(${b}_AVG_V_PD, 0))` },
    { key: `${b}_PSF`, label: 'PSF', block: b, agg: 'ratio', how: `Σ ${b}_AVG_V_PD ÷ Σ AREA`,
      sql: `SUM(COALESCE(${b}_AVG_V_PD, 0)) / NULLIF(SUM(COALESCE(AREA, 0)), 0)` },
    { key: `${b}_ACH`, label: 'ACH %', block: b, agg: 'wavg', pct: true, how: `Σ (${b}_ACH_PCT × AREA) ÷ Σ AREA`,
      sql: `SUM(${b}_ACH_PCT * AREA) / NULLIF(SUM(IFF(${b}_ACH_PCT IS NULL, 0, COALESCE(AREA, 0))), 0)` },
    { key: `${b}_GM_PCT`, label: 'GM %', block: b, agg: 'ratio', pct: true, how: `Σ ${b}_GM_V ÷ Σ ${b}_V`,
      sql: `SUM(COALESCE(${b}_GM_V, 0)) / NULLIF(SUM(COALESCE(${b}_V, 0)), 0)` },
  ]),
  ...[['BGT_Q', 'BGT Q'], ['BGT_V', 'BGT V'], ['FINAL_Q', 'Final Q'], ['FINAL_V', 'Final V'],
      ['SALE_Q_RXL_CAP', 'RXL cap Q'], ['SALE_V_RXL_CAP', 'RXL cap V'], ['DISP_QTY', 'Disp Q'], ['AREA', 'Area']]
    .map(([k, l]) => ({ key: k, label: l, block: 'PLAN', agg: 'sum', sql: `SUM(COALESCE(${cq(k)}, 0))` })),
];
const CMP_KEYS = new Set(CMP_MEASURES.map(m => m.key));
const CMP_AVG_RE = /PCT|PSF|DAYS|ASP|FACTOR|DENSITY|APF|_STS|^REF_|LW_VS|MONTH_NO/;
let cmpNumCols = null;
async function compactNumCols() {
  if (cmpNumCols) return cmpNumCols;
  const [db, sch, tb] = T_OUT.split('.');
  const r = await sf.query(`SELECT COLUMN_NAME FROM ${db}.INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = '${sch}' AND TABLE_NAME = '${tb}'
      AND DATA_TYPE IN ('NUMBER', 'FLOAT', 'DECIMAL') AND COLUMN_NAME <> 'RUN_ID' ORDER BY ORDINAL_POSITION`);
  cmpNumCols = r.map(x => x.COLUMN_NAME);
  return cmpNumCols;
}
const cmpExtra = c => (CMP_AVG_RE.test(c)
  ? { key: c, label: c, block: 'EXTRA', agg: 'avg', sql: `AVG(${cq(c)})` }
  : { key: c, label: c, block: 'EXTRA', agg: 'sum', sql: `SUM(COALESCE(${cq(c)}, 0))` });

router.get('/auto-sale-grid/compact/meta', P_VIEW, asyncHandler(async (req, res) => {
  const num = await compactNumCols();
  res.json({ dims: Object.entries(CMP_DIMS).map(([key, label]) => ({ key, label })),
    measures: CMP_MEASURES.map(({ sql, ...m }) => m),
    extra: num.filter(c => !CMP_KEYS.has(c)).map(c => ({ key: c, agg: CMP_AVG_RE.test(c) ? 'avg' : 'sum' })) });
}));

router.get('/auto-sale-grid/compact', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const q = req.query;
  const level = levelOf(q.level);
  const month = String(q.month || '').toUpperCase().trim();
  if (!monthRe.test(month)) return res.status(400).json({ error: 'month (MON-YYYY) is required.' });
  let runId = Number(q.runId);
  if (q.source !== 'run') {
    const a = await sf.queryOne(`SELECT TO_VARCHAR(RUN_ID) AS RUN_ID FROM ${T_APPR} WHERE GRID_LEVEL = @l AND MONTH_YEAR = @m`, { l: level, m: month });
    if (!a) return res.json({ level, month, approved: false, rows: [], total: null });
    runId = Number(a.RUN_ID);
  }
  if (!Number.isFinite(runId)) return res.status(400).json({ error: 'runId is required for source=run.' });

  const by = String(q.by || 'ST_CD,DIV,SUB_DIV,MAJ_CAT,GRID_VALUE').split(',').map(s => s.trim().toUpperCase()).filter(d => CMP_DIMS[d]);
  if (!by.length) return res.status(400).json({ error: `by: at least one of ${Object.keys(CMP_DIMS).join(', ')}` });
  let path = [];
  try { path = JSON.parse(q.path || '[]'); } catch { path = []; }
  if (!Array.isArray(path)) path = [];
  const detail = q.detail === '1';
  const depth = Math.min(path.length, by.length - (detail ? 0 : 1));

  const num = await compactNumCols();
  const extra = String(q.extra || '').split(',').map(s => s.trim().toUpperCase())
    .filter(c => num.includes(c) && !CMP_KEYS.has(c)).slice(0, 20);
  const meas = [...CMP_MEASURES, ...extra.map(cmpExtra)];

  const binds = { l: level, m: month };
  const conds = [`RUN_ID = ${runId}`, 'MONTH_YEAR = @m', 'GRID_LEVEL = @l'];
  path.slice(0, depth).forEach((v, i) => {
    binds[`p${i}`] = v == null ? '' : String(v);
    conds.push(`COALESCE(TO_VARCHAR(${cq(by[i])}), '') = @p${i}`);
  });
  const srch = q.search ? String(q.search).trim().toUpperCase().slice(0, 80) : '';
  const sDim = by[Math.min(depth, by.length - 1)];
  if (srch) {
    binds.s = `%${srch}%`;
    conds.push(`(UPPER(COALESCE(TO_VARCHAR(${cq(sDim)}), '')) LIKE @s${sDim === 'ST_CD' ? ` OR UPPER(COALESCE(${cq('ST_NM')}, '')) LIKE @s` : ''})`);
  }
  const where = `WHERE ${conds.join(' AND ')}`;
  const aggSel = meas.map(m => `${m.sql} AS ${cq(m.key)}`).join(',\n         ');
  const sortKey = meas.some(m => m.key === q.sort) ? q.sort : null;
  const dir = String(q.dir || '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const limit = Math.min(Math.max(Number(q.limit) || 1000, 1), 5000);
  const metaOut = meas.map(({ sql, ...m }) => m);

  if (detail) {   // the rows behind a group: grid-grain rows, every measure as stored (ratios per row)
    const rawCols = [...new Set(['ST_CD', 'ST_NM', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'GRID_VALUE', 'SEG', 'SSN',
      'L7_Q', 'L7_V', 'L7_AVG_Q_PD', 'L7_AVG_V_PD', 'L7_SALE_PSF', 'L7_ACH_PCT', 'L7_GM_PCT',
      'MTD_Q', 'MTD_V', 'MTD_AVG_Q_PD', 'MTD_AVG_V_PD', 'MTD_SALE_PSF', 'MTD_ACH_PCT', 'MTD_GM_PCT',
      'L30_Q', 'L30_V', 'L30_AVG_Q_PD', 'L30_AVG_V_PD', 'L30_SALE_PSF', 'L30_ACH_PCT', 'L30_GM_PCT',
      ...CMP_MEASURES.filter(m => m.block === 'PLAN').map(m => m.key), ...extra])];
    const rows = await sf.query(`SELECT ${rawCols.map(cq).join(', ')} FROM ${T_OUT} ${where}
       ORDER BY "ST_CD", "MAJ_CAT", "GRID_VALUE" LIMIT ${limit + 1}`, binds, { warehouse: WH, timeout: 300 });
    return res.json({ level, month, runId: String(runId), detail: true, columns: rawCols,
      rows: rows.slice(0, limit), capped: rows.length > limit });
  }

  const dim = by[depth];
  const nameSel = dim === 'ST_CD' ? `, MAX(${cq('ST_NM')}) AS "NAME"` : '';
  const [rows, tot] = await Promise.all([
    sf.query(`SELECT COALESCE(TO_VARCHAR(${cq(dim)}), '') AS "K"${nameSel}, COUNT(*) AS "N",
         ${aggSel}
       FROM ${T_OUT} ${where}
       GROUP BY 1
       ORDER BY ${sortKey ? `${cq(sortKey)} ${dir} NULLS LAST` : '"K" ASC'}
       LIMIT ${limit + 1}`, binds, { warehouse: WH, timeout: 300 }),
    depth === 0 && !srch
      ? sf.queryOne(`SELECT COUNT(*) AS "N", ${aggSel} FROM ${T_OUT} ${where}`, binds, { warehouse: WH, timeout: 300 })
      : null,
  ]);
  res.json({ level, month, runId: String(runId), approved: q.source !== 'run', by, depth, dim,
    rows: rows.slice(0, limit), capped: rows.length > limit, total: tot, measures: metaOut });
}));

module.exports = router;
module.exports.LEVELS = LEVELS;
module.exports.startGridCompute = startGridCompute;
module.exports.rerunGridTrf = rerunGridTrf;
module.exports.approveGridMonths = approveGridMonths;
module.exports.gridBudget = (...a) => gridBudget(...a);
module.exports.ensureTables = ensureTables;
module.exports.refCoverage = refCoverage;   // the pipeline's Pre-check
module.exports.ensureRef = ensureRef;       // Auto Sale Plan (Ajay) grid levels share this reference cache (autoSaleAjayGrid.js)
module.exports.spanOf = spanOf;
module.exports.T = { RUN: T_RUN, OUT: T_OUT, APPR: T_APPR };
module.exports._test = { LEVELS, refBuildSql, matrixSql, parseMatrixBlocks, COLS, GAC_COLS };
