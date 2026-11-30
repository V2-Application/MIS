'use strict';
/* ============================================================================
   akash/dayVarRef.js — AKASH SIR MODULE : Sale Plan > Day Wise Plan >
                        DAY VARIANT ART REF DATA          (/aks/day-var-ref-data)
   ----------------------------------------------------------------------------
   Day Ref Data (SLV_FCT_DAY_REF, store x MAJ_CAT x day) one level down: store x
   ARTICLE_NUMBER (size-level variant) x day, with the store + product hierarchy
   columns of Open Stock > Store Stock (storeStockLoc.js DIMS).

   STORED SINCE 04-Nov-2026 (user: "like Day Ref Data — load from procedure, stored
   data"). AKS_SILVER.SLV_FCT_DAY_VAR_REF is filled by SP_AKS_DAY_VAR_REF_LOAD
   (db-scripts/542 — SP_AKS_DAY_REF_LOAD at article grain, same run types) from the
   page's Load from proc (masterData.js PROC_LOADERS 'day-var-ref-data') and the Dump
   Scheduler's 06:00 job; each Apply now READS one scope of it (no live VBRP / stock
   compute). The Auto Sale Sub-Grid reads the same table. Until 04-Nov the page computed
   each scope live with the SP_AKS_DAY_REF_LOAD rules (db-scripts/371 + 411):
     * calendar  SLV_LYSP_MASTER_PLANNING, per-store LYS_DATE / "LYSM DATE" lookup
     * sale      SAP_VBRP FKART_ANA='FP', SHKZG='X' negates qty, GM = NETWR-WAVWR
     * stock     ET_STOCK_DATA LGORT 0001+0006 on the EXACT date (locf 0)
     * MAJ_CAT   (since 20-Nov-2026, db-scripts/561) live from SLV_PRODUCT_MASTER_SNAP at read time; was V_AKS_ART_MAJCAT_PM — the Day Ref mapping, so summing this page to
                 store x category x day gives what SP_AKS_DAY_REF_LOAD computes today
   One store-month is ~12 lakh rows and ~20 s of joins, so a computed scope is
   kept in a TRANSIENT scratch table (db-scripts/526) for TTL hours: paging,
   header filters, Group by and exports read that instead of recomputing.

     POST /day-var-ref/prepare        { fy, months[], st_cds[], maj_cats[], refresh }
     GET  /day-var-ref/prepare/:key   build status
     GET  /day-var-ref/pickers        FY / store / category lists
     GET  /day-var-ref/data           detail page          (key, page, sort, filters)
     GET  /day-var-ref/grouped        dynamic GROUP BY      (key, group_cols, ...)
     GET  /day-var-ref/distinct       header-filter values  (key, col, search, filters)
     GET  /day-var-ref/export         .xlsx or .csv of the displayed view

   Permission: Day Ref Data's own (aks_md_dref) — the variant twin of that page.
   ============================================================================ */

const express = require('express');
const crypto  = require('crypto');
const sf = require('../../db/snowflake');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const {
  makeGridFilters, mergeWhere, parseDwcFilters, parseMulti, inList, esc,
  busy, holdExportSlot,
} = require('./salePlan').refGridHelpers;
const { xlsxBackpressure } = require('../../utils/xlsxBackpressure');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const PERM_VIEW   = [requireAuth, requirePermission('aks_md_dref:view')];
const PERM_EXPORT = [requireAuth, requirePermission('aks_md_dref:export')];

const S         = sf.SCHEMA.SILVER;
const T         = `${S}.TMP_DAY_VAR_REF`;
const T_SCOPE   = `${S}.TMP_DAY_VAR_REF_SCOPE`;
/* the stored fact since 04-Nov-2026 (db-scripts/542): the page reads it, it no longer computes from VBRP */
const T_FACT    = `${S}.SLV_FCT_DAY_VAR_REF`;
const CAL       = `${S}.SLV_LYSP_MASTER_PLANNING`;
const DIM_STORE = `${S}.VW_DIM_STORE_PLANNING`;
const BUILD_WH  = () => process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';
const TTL_HOURS = Number(process.env.AKS_DVREF_TTL_HOURS || 6);
// One store-month ~ 12 lakh rows / ~20 s. The cap keeps a build to a couple of minutes.
const MAX_STORE_MONTHS = Number(process.env.AKS_DVREF_MAX_STORE_MONTHS || 6);
const XLSX_ROW_CAP = 1_048_575;

/* ── columns ─────────────────────────────────────────────────────────────── */
const DATE_DIMS = ['FY_YEAR', 'FY_MONTH', 'CAL_DATE', 'LYSP_DATE', 'LYSM_DATE'];
// Store Stock's hierarchy, in Store Stock's order.
const HIER_DIMS = [
  'ST_CD', 'ST_NM', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'MC_CODE', 'MC_DESC',
  'GEN_ART_NUMBER', 'GEN_ART_DESC', 'ARTICLE_NUMBER', 'MRP', 'REG_SEG',
  'NEW_SIZE_DESC', 'NEW_COLOR_CODE', 'M_FIT', 'M_FAB_MAIN_MVGR_1',
  'M_FAB_MAIN_MVGR_2', 'M_WEAVE_01', 'M_WEAVE_02',
];
const FAMS     = ['ACT', 'LYSP', 'LYSM'];
const MEASURES = FAMS.flatMap(f => [`${f}_SALE_Q`, `${f}_SALE_V`, `${f}_GM_VAL`, `${f}_STK_Q`, `${f}_STK_V`]);
const DIMS     = [...DATE_DIMS, ...HIER_DIMS];
const COLS     = [...DIMS, ...MEASURES];
const ALLOWED  = new Set(COLS);
const DATE_COLS = new Set(['CAL_DATE', 'LYSP_DATE', 'LYSM_DATE']);
const NUM_DIMS  = new Set(['FY_MONTH']);
const GF = makeGridFilters(ALLOWED, DATE_COLS);
const DISTINCT_CAP = 2000;

/* Sale = sum. Stock is a daily reading, so across days it is the average over the
   days that carry it — Day Ref Data's /grouped rule (salePlan.js daysWith). */
const daysWith = col => `NULLIF(COUNT(DISTINCT IFF(COALESCE(${col}, 0) <> 0, CAL_DATE, NULL)), 0)`;
const GROUP_MEASURES = Object.fromEntries(MEASURES.map(m => [m,
  /_STK_/.test(m) ? `SUM(COALESCE(${m}, 0)) / ${daysWith(m)}` : `SUM(COALESCE(${m}, 0))`]));

/* ── tables (created on first use; db-scripts/526 is the record) ─────────── */
let ensured = null;
function ensureTables() {
  if (!ensured) {
    ensured = (async () => {
      await sf.query(`CREATE TRANSIENT TABLE IF NOT EXISTS ${T} (
        SCOPE_KEY VARCHAR(16) NOT NULL, FY_YEAR VARCHAR(20), FY_MONTH NUMBER(4,0),
        CAL_DATE DATE, LYSP_DATE DATE, LYSM_DATE DATE,
        ${HIER_DIMS.map(d => `${d} VARCHAR(500)`).join(', ')},
        ${MEASURES.map(m => `${m} FLOAT`).join(', ')})
        DATA_RETENTION_TIME_IN_DAYS = 0
        COMMENT = 'Day Variant Art Ref Data scratch cache (db-scripts/526). One computed scope per SCOPE_KEY, expires after ${TTL_HOURS} h.'`);
      await sf.query(`CREATE TRANSIENT TABLE IF NOT EXISTS ${T_SCOPE} (
        SCOPE_KEY VARCHAR(16) NOT NULL, SCOPE_JSON VARCHAR(20000), N_ROWS NUMBER(18,0),
        BUILD_MS NUMBER(18,0), BUILT_BY VARCHAR(100), BUILT_AT TIMESTAMP_LTZ)
        DATA_RETENTION_TIME_IN_DAYS = 0`);
    })().catch(e => { ensured = null; throw e; });
  }
  return ensured;
}

/* ── scope ───────────────────────────────────────────────────────────────── */
const FY_RE = /^\d{4}-\d{2}$/;
function normScope(b) {
  const arr = v => (Array.isArray(v) ? v : parseMulti(v)).map(x => String(x).trim()).filter(Boolean);
  const fy = String(b?.fy || '').trim();
  const months  = [...new Set(arr(b?.months).map(Number).filter(n => n >= 1 && n <= 12))].sort((a, z) => a - z);
  const stores  = [...new Set(arr(b?.st_cds).map(s => s.toUpperCase()))].sort();
  const cats    = [...new Set(arr(b?.maj_cats))].sort();
  return { fy, months, stores, cats };
}
function scopeError(s) {
  if (!FY_RE.test(s.fy)) return 'Pick one Fiscal Year.';
  if (!s.months.length)  return 'Pick at least one Month.';
  if (!s.stores.length)  return 'Pick at least one Store — this page is computed live per store.';
  const n = s.stores.length * s.months.length;
  if (n > MAX_STORE_MONTHS) {
    return `${s.stores.length} store(s) x ${s.months.length} month(s) = ${n} store-months. `
      + `One store-month is about 12 lakh rows, so a scope is limited to ${MAX_STORE_MONTHS}. `
      + 'Pick fewer stores or months.';
  }
  return null;
}
const scopeKey = s => crypto.createHash('sha1').update(JSON.stringify({ ...s, h: 'pms' })).digest('hex').slice(0, 16);   // h: live hierarchy (20-Nov-2026)
const KEY_RE = /^[0-9a-f]{16}$/;

const DT_VBRP = `COALESCE(TRY_TO_DATE(v.FKDAT_ANA, 'YYYYMMDD'), TRY_TO_TIMESTAMP(v.FKDAT_ANA)::DATE)`;

/* The build: one INSERT ... SELECT. Values are literals through inList/esc, the
   same convention salePlan.js uses for its IN-lists. */
function buildSql(key, s) {
  const st   = inList(s.stores);
  return `INSERT INTO ${T} (SCOPE_KEY, ${DIMS.join(', ')}, ${MEASURES.join(', ')})
WITH g AS (
  /* the stored fact (SP_AKS_DAY_VAR_REF_LOAD, db-scripts/542) — Load from proc / the 06:00 job fill it */
  SELECT FY_YEAR, FY_MONTH, CAL_DATE, LYSP_DATE AS LYS_DATE, LYSM_DATE, ST_CD, LTRIM(ARTICLE_NUMBER, '0') AS mk,
         ${FAMS.map(f => [`${f}_SALE_Q`, `${f}_SALE_V`, `${f}_GM_VAL`, `${f}_AVG_STK_Q AS ${f}_STK_Q`, `${f}_AVG_STK_V AS ${f}_STK_V`].join(', ')).join(', ')}
    FROM ${T_FACT}
   WHERE TRIM(FY_YEAR) = '${esc(s.fy)}'
     AND FY_MONTH IN (${s.months.join(',')})
     AND ST_CD IN (${st})
     AND (${FAMS.flatMap(f => [`${f}_SALE_Q`, `${f}_SALE_V`, `${f}_GM_VAL`, `${f}_AVG_STK_Q`, `${f}_AVG_STK_V`]).map(m => `COALESCE(${m}, 0) <> 0`).join(' OR ')})),
pv AS (
  /* live product hierarchy (20-Nov-2026, db-scripts/561): the fact holds store x article x day only */
  SELECT LTRIM(ARTICLE_NUMBER, '0') AS mk, TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) AS GAN,
         NULLIF(UPPER(TRIM(MAJOR_CATEGORY_DESCRIPTION)), '') AS MC, GEN_ARTICLE_DESC,
         SEGMENT, DIVISION, SUB_DIVISION, MERCHANDISE_CATEGORY_CODE, MERCHANDISE_CATEGORY_DESCRIPTION,
         MRP, RANGE_SEGMENT, NEW_SIZE_DESC, NEW_COLOR_CODE, M_FIT,
         M_FAB_MAIN_MVGR_1, M_FAB_MAIN_MVGR_2, M_WEAVE_01, M_WEAVE_02
    FROM V2RETAIL.AKS_SILVER.SLV_PRODUCT_MASTER_SNAP
   WHERE LTRIM(ARTICLE_NUMBER, '0') IN (SELECT DISTINCT mk FROM g)
  QUALIFY ROW_NUMBER() OVER (PARTITION BY LTRIM(ARTICLE_NUMBER, '0')
                             ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1),
sm AS (
  SELECT TRIM(ST_CD) AS ST_CD, ST_NM FROM ${S}.SLV_MIS_STORE_MASTER
  QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY UPDATED_AT DESC NULLS LAST) = 1)
SELECT '${key}', g.FY_YEAR, g.FY_MONTH, g.CAL_DATE, g.LYS_DATE, g.LYSM_DATE,
       g.ST_CD, sm.ST_NM, pv.SEGMENT, pv.DIVISION, pv.SUB_DIVISION, pv.MC,
       pv.MERCHANDISE_CATEGORY_CODE, pv.MERCHANDISE_CATEGORY_DESCRIPTION,
       TO_VARCHAR(pv.GAN), pv.GEN_ARTICLE_DESC, g.mk, TO_VARCHAR(pv.MRP), pv.RANGE_SEGMENT,
       pv.NEW_SIZE_DESC, pv.NEW_COLOR_CODE, pv.M_FIT, pv.M_FAB_MAIN_MVGR_1, pv.M_FAB_MAIN_MVGR_2,
       pv.M_WEAVE_01, pv.M_WEAVE_02,
       ${MEASURES.map(m => `g.${m}`).join(', ')}
  FROM g
  LEFT JOIN pv ON pv.mk = g.mk
  LEFT JOIN sm ON sm.ST_CD = g.ST_CD
  ${s.cats.length ? `WHERE pv.MC IN (${inList(s.cats, 200)})` : ''}`;
}

/* ── build jobs (one per scope key, in process) ──────────────────────────── */
const building = new Map();   // key -> { startedAt, error, scope }

async function readyRow(key) {
  return sf.queryOne(
    `SELECT N_ROWS, BUILD_MS, BUILT_BY,
            TO_VARCHAR(CONVERT_TIMEZONE('UTC', BUILT_AT), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS BUILT_UTC
       FROM ${T_SCOPE}
      WHERE SCOPE_KEY = @key AND BUILT_AT > DATEADD(hour, -${TTL_HOURS}, CURRENT_TIMESTAMP())
      ORDER BY BUILT_AT DESC LIMIT 1`, { key });
}

function statusOf(key, row) {
  const b = building.get(key);
  if (b && !b.error) return { key, status: 'building', startedAt: b.startedAt };
  if (row) {
    return { key, status: 'ready', rows: Number(row.N_ROWS), builtAt: row.BUILT_UTC,
             buildMs: Number(row.BUILD_MS), builtBy: row.BUILT_BY, ttlHours: TTL_HOURS };
  }
  if (b && b.error) return { key, status: 'failed', error: b.error };
  return { key, status: 'missing' };
}

function startBuild(key, scope, user) {
  const job = { startedAt: new Date().toISOString(), error: null, scope };
  building.set(key, job);
  setImmediate(async () => {
    const t0 = Date.now();
    try {
      // Expired scopes first, then this one's old rows (a Refresh).
      const old = `SELECT SCOPE_KEY FROM ${T_SCOPE} WHERE BUILT_AT <= DATEADD(hour, -${TTL_HOURS}, CURRENT_TIMESTAMP())`;
      await sf.batch([
        { sql: `DELETE FROM ${T} WHERE SCOPE_KEY IN (${old}) OR SCOPE_KEY = '${key}'` },
        { sql: `DELETE FROM ${T_SCOPE} WHERE SCOPE_KEY IN (${old}) OR SCOPE_KEY = '${key}'` },
        { sql: buildSql(key, scope) },
      ], { warehouse: BUILD_WH(), timeout: 1800 });
      const n = Number((await sf.queryOne(`SELECT COUNT(*) AS N FROM ${T} WHERE SCOPE_KEY = @key`, { key })).N || 0);
      await sf.query(
        `INSERT INTO ${T_SCOPE} (SCOPE_KEY, SCOPE_JSON, N_ROWS, BUILD_MS, BUILT_BY, BUILT_AT)
         SELECT @key, @json, @n, @ms, @by, CURRENT_TIMESTAMP()`,
        { key, json: JSON.stringify(scope), n, ms: Date.now() - t0, by: String(user || '?').slice(0, 100) });
      building.delete(key);
      console.log(`[aks day-var-ref] built ${key} ${JSON.stringify(scope)} -> ${n} rows in ${Date.now() - t0}ms`);
    } catch (err) {
      job.error = err.message;
      console.error(`[aks day-var-ref] build ${key} failed:`, err.message);
      setTimeout(() => { if (building.get(key) === job) building.delete(key); }, 10 * 60 * 1000);
    }
  });
}

/* Every read names a key; a key that is not (or no longer) ready answers 409, and
   the page re-prepares the scope. */
async function needReady(req, res) {
  const key = String(req.query.key || '');
  if (!KEY_RE.test(key)) { res.status(400).json({ error: 'key required — Apply the filters first' }); return null; }
  const row = await readyRow(key);
  if (!row) { res.status(409).json({ error: 'This view expired — recomputing.', expired: true }); return null; }
  return { key, rows: Number(row.N_ROWS) };
}

/* ── query builders ──────────────────────────────────────────────────────── */
function whereFor(key, q, skipCol = null) {
  const { clauses, binds } = GF.build(parseDwcFilters(q.filters), skipCol);
  binds.key = key;
  return { where: mergeWhere('WHERE SCOPE_KEY = @key', clauses), binds, filtered: clauses.length > 0 };
}
const outExpr = c => (DATE_COLS.has(c) ? `TO_CHAR(${c}, 'YYYY-MM-DD') AS ${c}` : c);

function detailQuery(key, q) {
  const { where, binds, filtered } = whereFor(key, q);
  const d = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const sort = String(q.sort || '').toUpperCase();
  const ob = ALLOWED.has(sort)
    ? `ORDER BY ${sort} ${d} NULLS LAST`
    : 'ORDER BY ST_CD, CAL_DATE, MAJ_CAT, ARTICLE_NUMBER';
  return {
    binds, filtered,
    countSql: `SELECT COUNT(*) AS TOTAL FROM ${T} ${where}`,
    dataSql: (tail = '') => `SELECT ${COLS.map(outExpr).join(', ')} FROM ${T} ${where} ${ob} ${tail}`,
  };
}

function groupedQuery(key, q) {
  const dims = [...new Set(String(q.group_cols || '').split(',')
    .map(s => s.trim().toUpperCase()).filter(k => DIMS.includes(k)))];
  if (!dims.length) return null;
  const { where, binds } = whereFor(key, q);
  const gexpr = k => (DATE_COLS.has(k) ? `TO_CHAR(${k}, 'YYYY-MM-DD')` : k);
  const groupSql = dims.map(gexpr).join(', ');
  const select = [...dims.map(k => `${gexpr(k)} AS ${k}`),
                  ...Object.entries(GROUP_MEASURES).map(([k, e]) => `${e} AS ${k}`)].join(',\n ');
  const sort = String(q.sort || '').toUpperCase();
  const dir  = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const ob = (dims.includes(sort) || GROUP_MEASURES[sort]) ? `ORDER BY ${sort} ${dir} NULLS LAST` : `ORDER BY ${dims.join(', ')}`;
  return {
    dims, binds,
    countSql: `SELECT COUNT(*) AS TOTAL FROM (SELECT ${groupSql} FROM ${T} ${where} GROUP BY ${groupSql})`,
    dataSql: (tail = '') => `SELECT ${select} FROM ${T} ${where} GROUP BY ${groupSql} ${ob} ${tail}`,
  };
}

const pageOf = q => {
  const page  = parseInt(q.page, 10) || 1;
  const limit = Math.min(parseInt(q.limit, 10) || 100, 5000);
  return { page, limit, tail: `LIMIT ${limit} OFFSET ${(page - 1) * limit}` };
};

/* ═══════════════════════════ ROUTER (/api/aks-saleplan) ═══════════════════ */
const router = express.Router();

router.get('/day-var-ref/pickers', PERM_VIEW, asyncHandler(async (_req, res) => {
  const [fys, stores, cats] = await Promise.all([
    sf.query(`SELECT DISTINCT TRIM(FY) AS V FROM ${CAL} WHERE NULLIF(TRIM(FY), '') IS NOT NULL ORDER BY 1 DESC`),
    sf.query(`SELECT TRIM(ST_CD) AS V FROM ${DIM_STORE} WHERE ST_CD IS NOT NULL GROUP BY 1 ORDER BY 1`),
    sf.query(`SELECT DISTINCT UPPER(TRIM(MAJOR_CATEGORY_DESCRIPTION)) AS V FROM V2RETAIL.AKS_SILVER.SLV_PRODUCT_MASTER_SNAP WHERE NULLIF(TRIM(MAJOR_CATEGORY_DESCRIPTION), '') IS NOT NULL ORDER BY 1`),
  ]);
  /* what the stored fact holds — the page's "Loaded" line */
  const cov = await sf.queryOne(`SELECT TO_VARCHAR(MIN(IFF(ACT_SALE_Q IS NOT NULL, CAL_DATE, NULL))) AS SALE_FROM,
      TO_VARCHAR(MAX(IFF(ACT_SALE_Q IS NOT NULL, CAL_DATE, NULL))) AS SALE_TO,
      TO_VARCHAR(MAX(IFF(ACT_AVG_STK_Q IS NOT NULL AND ACT_AVG_STK_Q <> 0, CAL_DATE, NULL))) AS STK_TO,
      TO_VARCHAR(MAX(UPDATE_DT), 'YYYY-MM-DD"T"HH24:MI:SS') AS LOADED_AT
    FROM ${T_FACT}`, {}, { warehouse: BUILD_WH() }).catch(() => null);
  /* default FY = the one holding the latest stored sale (the newest calendar FY is usually empty) */
  const latest = cov?.SALE_TO ? await sf.queryOne(`SELECT MAX(TRIM(FY_YEAR)) AS V FROM ${T_FACT}
    WHERE CAL_DATE = TO_DATE(@d)`, { d: cov.SALE_TO }, { warehouse: BUILD_WH() }).catch(() => null) : null;
  res.json({
    fys: fys.map(r => r.V), stores: stores.map(r => r.V), cats: cats.map(r => r.V),
    defaultFy: latest?.V || null,
    maxStoreMonths: MAX_STORE_MONTHS, ttlHours: TTL_HOURS,
    stored: cov ? { saleFrom: cov.SALE_FROM, saleTo: cov.SALE_TO, stockTo: cov.STK_TO, loadedAt: cov.LOADED_AT } : null,
  });
}));

router.post('/day-var-ref/prepare', PERM_VIEW, asyncHandler(async (req, res) => {
  const scope = normScope(req.body);
  const err = scopeError(scope);
  if (err) return res.status(400).json({ error: err });
  await ensureTables();
  const key = scopeKey(scope);
  const refresh = !!req.body?.refresh;
  const b = building.get(key);
  if (b && !b.error) return res.json(statusOf(key, null));
  if (!refresh) {
    const row = await readyRow(key);
    if (row) return res.json(statusOf(key, row));
  }
  startBuild(key, scope, req.user?.username);
  res.json(statusOf(key, null));
}));

router.get('/day-var-ref/prepare/:key', PERM_VIEW, asyncHandler(async (req, res) => {
  const key = String(req.params.key || '');
  if (!KEY_RE.test(key)) return res.status(400).json({ error: 'bad key' });
  await ensureTables();
  const b = building.get(key);
  res.json(statusOf(key, b && !b.error ? null : await readyRow(key)));
}));

router.get('/day-var-ref/data', PERM_VIEW, asyncHandler(async (req, res) => {
  const k = await needReady(req, res); if (!k) return;
  const { page, limit, tail } = pageOf(req.query);
  const dq = detailQuery(k.key, req.query);
  const [countRow, data] = await Promise.all([
    dq.filtered ? sf.queryOne(dq.countSql, dq.binds) : Promise.resolve({ TOTAL: k.rows }),
    sf.query(dq.dataSql(tail), dq.binds),
  ]);
  res.json({ data, total: Number(countRow.TOTAL), page, limit, scope_rows: k.rows });
}));

router.get('/day-var-ref/grouped', PERM_VIEW, asyncHandler(async (req, res) => {
  const k = await needReady(req, res); if (!k) return;
  const g = groupedQuery(k.key, req.query);
  if (!g) return res.status(400).json({ error: 'group_cols must name at least one of: ' + DIMS.join(', ') });
  const { page, limit, tail } = pageOf(req.query);
  const [countRow, data] = await Promise.all([
    sf.queryOne(g.countSql, g.binds),
    sf.query(g.dataSql(tail), g.binds),
  ]);
  res.json({ data, total: Number(countRow.TOTAL), page, limit, group_cols: g.dims });
}));

router.get('/day-var-ref/distinct', PERM_VIEW, asyncHandler(async (req, res) => {
  const k = await needReady(req, res); if (!k) return;
  const col = String(req.query.col || '').toUpperCase();
  if (!ALLOWED.has(col)) return res.status(400).json({ error: `Bad column: ${col}` });
  const { where, binds } = whereFor(k.key, req.query, col);
  const val = `COALESCE(${GF.valExpr(col)}, '')`;
  const search = String(req.query.search || '').trim();
  const extra = [];
  if (search) { binds.like = `%${search}%`; extra.push(`${val} ILIKE @like`); }
  const rows = await sf.query(
    `SELECT DISTINCT ${val} AS V FROM ${T} ${mergeWhere(where, extra)} ORDER BY 1 LIMIT ${DISTINCT_CAP + 1}`, binds);
  const values = rows.map(r => (r.V == null ? '' : String(r.V)));
  res.json({ values: values.slice(0, DISTINCT_CAP), capped: values.length > DISTINCT_CAP });
}));

/* GET /day-var-ref/export — the displayed view (detail or grouped), visible
   columns in grid order with the grid's headings. format=xlsx is refused past
   Excel's sheet limit; format=csv has no cap (one store-month is past it). Blank
   text cells are written as NA, blank numbers stay empty. */
router.get('/day-var-ref/export', PERM_EXPORT, asyncHandler(async (req, res) => {
  const k = await needReady(req, res); if (!k) return;
  const csv = String(req.query.format || 'xlsx').toLowerCase() === 'csv';
  const hasGroup = String(req.query.group_cols || '').trim() !== '';
  const g = hasGroup ? groupedQuery(k.key, req.query) : null;
  if (hasGroup && !g) return res.status(400).json({ error: 'group_cols must name at least one of: ' + DIMS.join(', ') });
  const d = g ? null : detailQuery(k.key, req.query);
  const binds = g ? g.binds : d.binds;

  const available = g ? [...g.dims, ...MEASURES] : COLS;
  const asked = parseMulti(req.query.cols).map(c => c.toUpperCase()).filter(c => available.includes(c));
  const keys = asked.length ? asked : available;
  let labels = {};
  try { labels = JSON.parse(String(req.query.labels || '{}')) || {}; } catch (_) { labels = {}; }
  const labelOf = c => String(labels[c] ?? c).slice(0, 120);
  const isMeasure = c => MEASURES.includes(c) || NUM_DIMS.has(c);
  const cell = (c, v) => (v == null || v === '' ? (isMeasure(c) ? '' : 'NA') : v);

  if (!csv) {
    const cnt = g ? Number((await sf.queryOne(g.countSql, binds))?.TOTAL) || 0
      : (d.filtered ? Number((await sf.queryOne(d.countSql, binds))?.TOTAL) || 0 : k.rows);
    if (cnt > XLSX_ROW_CAP) {
      return res.status(413).json({
        error: `That view is ${cnt.toLocaleString('en-IN')} rows — past Excel's ${XLSX_ROW_CAP.toLocaleString('en-IN')}-row sheet limit.`,
        hint: 'Use Export CSV, or narrow it with the filters or Group by.',
      });
    }
  }

  if (busy(res)) return;
  const release = holdExportSlot(res);
  const stamp = new Date().toISOString().slice(0, 10);
  const base = g ? `DayVariantArtRef_by_${g.dims.join('-')}_${stamp}` : `DayVariantArtRef_${stamp}`;
  let n = 0;
  try {
    const sql = g ? g.dataSql() : d.dataSql();
    if (csv) {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${base}.csv"`);
      const q = v => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
      res.write('﻿' + keys.map(c => q(labelOf(c))).join(',') + '\n');
      await sf.stream(sql, binds, row => {
        n++;
        if (res.destroyed) { const e = new Error('abandoned'); e.code = 'EXPORT_ABANDONED'; throw e; }
        if (!res.write(keys.map(c => q(cell(c, row[c]))).join(',') + '\n')) {
          return new Promise(resolve => res.once('drain', resolve));
        }
        return undefined;
      });
      res.end();
    } else {
      const ExcelJS = require('exceljs');
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${base}.xlsx"`);
      const wb = new ExcelJS.stream.xlsx.WorkbookWriter({
        stream: res, useStyles: false, useSharedStrings: false, zip: { zlib: { level: 1 } },
      });
      const ws = wb.addWorksheet('Day Variant Art Ref', { views: [{ state: 'frozen', ySplit: 1 }] });
      ws.columns = keys.map(c => ({ header: labelOf(c), key: c, width: 16 }));
      ws.getRow(1).commit();
      const { gate } = xlsxBackpressure(res);
      await sf.stream(sql, binds, row => {
        ws.addRow(keys.map(c => cell(c, row[c]))).commit();
        n++;
        return gate();
      });
      await ws.commit();
      await wb.commit();
    }
    console.log(`[aks day-var-ref export] ${n} rows ${csv ? 'csv' : 'xlsx'}${g ? ` grouped by ${g.dims.join(',')}` : ''}`);
  } catch (err) {
    if (err && (err.code === 'EXPORT_ABANDONED' || err.message === 'abandoned')) {
      console.log(`[aks day-var-ref export] abandoned after ${n} rows`);
      return;
    }
    console.error('[aks day-var-ref export] error:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Export failed: ' + err.message });
    else res.destroy(err);
  } finally { release(); }
}));

module.exports = router;
module.exports._test = {
  buildSql, normScope, scopeError, scopeKey, ensureTables, startBuild, readyRow, building,
  detailQuery, groupedQuery,
};
