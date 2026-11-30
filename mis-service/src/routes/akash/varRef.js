'use strict';
/* ============================================================================
   akash/varRef.js — AKASH SIR MODULE : Master Data > VARIANT REF DATA
   ----------------------------------------------------------------------------
   Month Ref Data at ARTICLE_NUMBER (variant / size) grain, APP + GM only.
   Table AKS_SILVER.SLV_FCT_VAR_REF, loaded by SP_AKS_VAR_REF_LOAD
   (db-scripts/500). The page is MonthWiseRefData.jsx with kind='variant', so
   every route here answers the same shape as its /month-ref-* twin in
   salePlan.js — that file's ENDPOINT LEDGER is why these live in their own file.

   Two routers, mounted on the prefixes the page already talks to:

     gridRouter   -> /api/aks-saleplan
       GET  /var-ref-fys | /var-ref-stores | /var-ref-cats | /var-ref-segs
       GET  /var-ref-data              paginated detail rows
       GET  /var-ref-data/grouped      dynamic GROUP BY
       GET  /var-ref-data/distinct     header-filter value list
       GET  /var-ref-data/pivot        months across the top
       GET  /var-ref-data/pivot-export .xlsx, streamed
       GET  /var-ref-data/final-lysp   seasons + saved Season Condition
       POST /var-ref-data/final-lysp   save + fill FINAL_LYSP_* on every row

     loadRouter   -> /api/aks-upload   (where useProcLoad / RefDataDangerZone look)
       GET  /var-ref-data/load-from-proc/options
       POST /var-ref-data/load-from-proc          { fy, month, block }
       GET  /var-ref-data/load-from-proc/progress/:jobId
       DELETE /var-ref-data?fy=2026-27 | ?all=true

   THE TABLE IS LARGE (store x size-variant x month). So the label joins
   (season, store name) are only made on the page of rows being returned,
   unless a filter or sort actually names one of those two columns.
   ============================================================================ */

const express = require('express');
const sf = require('../../db/snowflake');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const finalLysp = require('../../db/mthRefFinalLysp').variantRef;  // VARIANT's; cfg.finalLysp inside makeRouters
const { cancelRunningCall } = require('../../db/aksProcCancel');
const { SSN_MAP_SQL } = require('../../db/mthRefFinalLysp');
const {
  makeGridFilters, mergeWhere, parseDwcFilters, parseMulti, inList, esc,
  streamPivotExport, busy, holdExportSlot, FISCAL_MONTH_ORD, streamPivotCsv, refFyMonthsClause,
} = require('./salePlan').refGridHelpers;

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// requireAuth on every route: these routers share their prefixes with others,
// so a router-level use() would also gate requests that are not ours.
/* makeRouters(cfg) builds the whole route set for ONE variant-grain ref table.
   One table uses it: VARIANT  SLV_FCT_VAR_REF  SP_AKS_VAR_REF_LOAD  (SAP_VBRP / ET_STOCK_DATA).
   (MIS Variant Ref Data, SLV_FCT_MIS_VAR_REF, was removed 26-Nov-2026.) */
const VARIANT = {
  api: 'var-ref', perm: 'aks_md_vref', table: 'SLV_FCT_VAR_REF', proc: 'SP_AKS_VAR_REF_LOAD',
  finalLysp, tag: 'var-ref', mirrors: 'SP_AKS_MTH_REF_LOAD (variant grain)',
  sheetName: 'Variant Ref Pivot', filePrefix: 'VariantRef',
};

function makeRouters(cfg) {
const API = cfg.api;
const finalLysp = cfg.finalLysp;
const PERM_VIEW   = [requireAuth, requirePermission(`${cfg.perm}:view`)];
const PERM_EXPORT = [requireAuth, requirePermission(`${cfg.perm}:export`)];
const PERM_MANAGE = [requireAuth, requirePermission(`${cfg.perm}:manage`)];

const T         = `${sf.SCHEMA.SILVER}.${cfg.table}`;
const DIM_STORE = `${sf.SCHEMA.SILVER}.VW_DIM_STORE_PLANNING`;
const CAL       = `${sf.SCHEMA.SILVER}.SLV_LYSP_MASTER_PLANNING`;
const PROC      = `V2RETAIL.AKS_SILVER.${cfg.proc}`;
const LOAD_WH   = () => process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';

/* Labels joined onto the fact: season (same map as Month Ref) and store name. */
const withLabels = src => `(
  SELECT f.*, sm.SSN AS SSN, d.ST_NM AS ST_NM
    FROM ${src} f
    LEFT JOIN ${SSN_MAP_SQL} sm ON sm.MAJ_CAT = UPPER(f.MAJ_CAT)
    LEFT JOIN (SELECT ST_CD, MAX(ST_NM) AS ST_NM FROM ${DIM_STORE} GROUP BY ST_CD) d
      ON d.ST_CD = f.ST_CD
)`;
const LABEL_COLS = /\b(SSN|ST_NM)\b/;
const FULL_FROM  = withLabels(T);

const MEASURES = [
  'ACT_SALE_Q', 'ACT_SALE_V', 'ACT_GM_VAL', 'ACT_AVG_STK_Q', 'ACT_AVG_STK_V',
  'LYSP_SALE_Q', 'LYSP_SALE_V', 'LYSP_GM_VAL', 'LYSP_AVG_STK_Q', 'LYSP_AVG_STK_V',
  'FINAL_LYSP_SALE_Q', 'FINAL_LYSP_SALE_V', 'FINAL_LYSP_GM_VAL',
  'LYSM_SALE_Q', 'LYSM_SALE_V', 'LYSM_GM_VAL', 'LYSM_AVG_STK_Q', 'LYSM_AVG_STK_V',
];
const VREF_COLS = [
  'FY_YEAR', 'FY_MONTH', 'MONTH_DATE', 'MONTH_NAME', 'ST_CD', 'ST_NM',
  'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN',
  'ARTICLE_NUMBER', 'ART_DESC', 'NEW_SIZE_DESC', 'NEW_COLOR_CODE', 'MRP', 'REG_SEG',
  'MERGE_VENDOR_CODE', 'MERGE_VENDOR_NAME',
  'M_FAB_MAIN_MVGR_1', 'M_FAB_MAIN_MVGR_2', 'M_WEAVE_01', 'M_WEAVE_02',
  ...MEASURES,
];
const VREF_ALLOWED      = new Set(VREF_COLS);
const VREF_DISTINCT_CAP = 2000;
const VREF_GF           = makeGridFilters(VREF_ALLOWED, new Set(['MONTH_DATE']));
const VREF_SELECT       = `${VREF_COLS.join(', ')}, UPDATE_DT`;

const GROUP_DIMS = {
  FY_YEAR: 'FY', FY_MONTH: 'Month', MONTH_NAME: 'Month Name', MONTH_DATE: 'Month Date',
  ST_CD: 'Store', ST_NM: 'Store Name', SEG: 'Segment', DIV: 'Division',
  SUB_DIV: 'Sub Division', MAJ_CAT: 'Category', SSN: 'Season',
  ARTICLE_NUMBER: 'Variant Article', ART_DESC: 'Description',
  NEW_SIZE_DESC: 'Size',
  NEW_COLOR_CODE: 'Color Code',
  MRP: 'MRP',
  REG_SEG: 'Range Seg',
  MERGE_VENDOR_CODE: 'Vendor Code',
  MERGE_VENDOR_NAME: 'Vendor Name',
  M_FAB_MAIN_MVGR_1: 'Fab MVGR 1',
  M_FAB_MAIN_MVGR_2: 'Fab MVGR 2',
  M_WEAVE_01: 'Weave 1',
  M_WEAVE_02: 'Weave 2',
};
/* Sale = sum; stock = average over the months that carry it (see salePlan.js
   MREF_GROUP_MEASURES for the reasoning — identical rule). */
const monthsWith = col =>
  `NULLIF(COUNT(DISTINCT IFF(COALESCE(${col}, 0) <> 0, FY_YEAR || '-' || FY_MONTH, NULL)), 0)`;
const GROUP_MEASURES = Object.fromEntries(MEASURES.map(m => [m,
  m.includes('_AVG_STK_') ? `SUM(COALESCE(${m}, 0)) / ${monthsWith(m)}` : `SUM(COALESCE(${m}, 0))`]));
const MEASURE_LABEL = {
  ACT_SALE_Q: 'Act Qty', ACT_SALE_V: 'Act Val', ACT_GM_VAL: 'Act GM', ACT_AVG_STK_Q: 'Act Stk Q', ACT_AVG_STK_V: 'Act Stk V',
  LYSP_SALE_Q: 'LYSP Qty', LYSP_SALE_V: 'LYSP Val', LYSP_GM_VAL: 'LYSP GM', LYSP_AVG_STK_Q: 'LYSP Stk Q', LYSP_AVG_STK_V: 'LYSP Stk V',
  FINAL_LYSP_SALE_Q: 'Final LYSP Qty', FINAL_LYSP_SALE_V: 'Final LYSP Val', FINAL_LYSP_GM_VAL: 'Final LYSP GM',
  LYSM_SALE_Q: 'LYSM Qty', LYSM_SALE_V: 'LYSM Val', LYSM_GM_VAL: 'LYSM GM', LYSM_AVG_STK_Q: 'LYSM Stk Q', LYSM_AVG_STK_V: 'LYSM Stk V',
};

const parseGroupCols = raw => [...new Set(
  String(raw || '').split(',').map(s => s.trim().toUpperCase()).filter(k => GROUP_DIMS[k]))];

/* Filter panel: FY / month / store / category / segment. */
function scopeWhere(q) {
  const fys     = parseMulti(q.fys);
  const months  = parseMulti(q.months).map(Number).filter(n => n >= 1 && n <= 12);
  const stCds   = parseMulti(q.st_cds);
  const majCats = parseMulti(q.maj_cats);
  const segs    = parseMulti(q.segs);
  const f = [];
  if (fys.length)     f.push(`FY_YEAR IN (${inList(fys)})`);
  if (months.length)  f.push(`FY_MONTH IN (${months.join(',')})`);
  if (stCds.length)   f.push(`ST_CD IN (${inList(stCds)})`);
  if (majCats.length) f.push(`MAJ_CAT IN (${inList(majCats)})`);
  if (segs.length)    f.push(`SEG IN (${inList(segs)})`);
  return f.length ? `WHERE ${f.join(' AND ')}` : '';
}

/* The WHERE for a request, and the FROM it needs: the bare table unless the
   filters name a label column. */
function whereFor(q, skipCol = null) {
  const { clauses, binds } = VREF_GF.build(parseDwcFilters(q.filters), skipCol);
  const where = mergeWhere(scopeWhere(q), clauses);
  return { where, binds, from: LABEL_COLS.test(where) ? FULL_FROM : T };
}

function orderBy(sort, dir) {
  const d = String(dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  if (sort && VREF_ALLOWED.has(sort)) return `ORDER BY ${sort} ${d}`;
  return `ORDER BY FY_YEAR, ${FISCAL_MONTH_ORD}, ST_CD, MAJ_CAT, ARTICLE_NUMBER`;
}

/* ═══════════════════════════ GRID ROUTER (/api/aks-saleplan) ═══════════════ */
const gridRouter = express.Router();

const picker = (path, sql, col) => gridRouter.get(path, PERM_VIEW, asyncHandler(async (_req, res) => {
  const rows = await sf.query(sql);
  res.json(rows.map(r => r[col]));
}));
picker(`/${API}-fys`,    `SELECT DISTINCT FY_YEAR FROM ${T} WHERE FY_YEAR IS NOT NULL ORDER BY 1 DESC`, 'FY_YEAR');
picker(`/${API}-stores`, `SELECT ST_CD FROM ${DIM_STORE} WHERE ST_CD IS NOT NULL GROUP BY ST_CD ORDER BY 1`, 'ST_CD');
/* APP/GM categories from the ZMC master — the same vocabulary the loader writes. */
picker(`/${API}-cats`, `
  SELECT DISTINCT COALESCE(al.MAJ_CAT, TRIM(z.MAJ_CAT)) AS MAJ_CAT
    FROM V2RETAIL.SILVER.VW_ZMC_MASTER z
    LEFT JOIN ${sf.SCHEMA.SILVER}.SLV_MAJ_CAT_ALIAS al ON al.SRC_MAJ_CAT = TRIM(z.MAJ_CAT)
   WHERE TRIM(z.SEG) IN ('APP', 'GM') AND NULLIF(TRIM(z.MAJ_CAT), '') IS NOT NULL
   ORDER BY 1`, 'MAJ_CAT');
gridRouter.get(`/${API}-segs`, PERM_VIEW, (_req, res) => res.json(['APP', 'GM']));

gridRouter.get(`/${API}-data`, PERM_VIEW, asyncHandler(async (req, res) => {
  const page   = parseInt(req.query.page, 10) || 1;
  const limit  = Math.min(parseInt(req.query.limit, 10) || 100, 1000000);
  const offset = (page - 1) * limit;
  const { where, binds, from } = whereFor(req.query);
  const ob = orderBy(req.query.sort, req.query.dir);
  /* Page first on the bare table, then label the page — unless the sort or a
     filter needs a label, in which case the whole scope is labelled. */
  const labelled = from !== T || LABEL_COLS.test(ob);
  const dataSql = labelled
    ? `SELECT ${VREF_SELECT} FROM ${FULL_FROM} ${where} ${ob} LIMIT ${limit} OFFSET ${offset}`
    : `SELECT ${VREF_SELECT} FROM ${withLabels(`(SELECT * FROM ${T} ${where} ${ob} LIMIT ${limit} OFFSET ${offset})`)} ${ob}`;
  const [countRow, data, meta] = await Promise.all([
    sf.queryOne(`SELECT COUNT(*) AS TOTAL FROM ${from} ${where}`, binds),
    sf.query(dataSql, binds),
    sf.queryOne(`SELECT MAX(UPDATE_DT) AS LAST_UPDATED, COUNT(*) AS TOTAL_ROWS FROM ${T}`),
  ]);
  res.json({
    data, total: Number(countRow.TOTAL), page, limit,
    last_updated: meta.LAST_UPDATED, total_rows: Number(meta.TOTAL_ROWS),
  });
}));

gridRouter.get(`/${API}-data/grouped`, PERM_VIEW, asyncHandler(async (req, res) => {
  const dims = parseGroupCols(req.query.group_cols);
  if (!dims.length) {
    return res.status(400).json({ error: 'group_cols must name at least one of: ' + Object.keys(GROUP_DIMS).join(', ') });
  }
  const page   = parseInt(req.query.page, 10) || 1;
  const limit  = Math.min(parseInt(req.query.limit, 10) || 100, 1000000);
  const offset = (page - 1) * limit;
  const { where, binds } = whereFor(req.query);
  const from = (LABEL_COLS.test(where) || dims.some(k => k === 'SSN' || k === 'ST_NM')) ? FULL_FROM : T;
  const groupSql  = dims.join(', ');
  const selectSql = [...dims, ...Object.entries(GROUP_MEASURES).map(([k, e]) => `${e} AS ${k}`)].join(',\n ');
  const sortKey = String(req.query.sort || '').toUpperCase();
  const dir     = String(req.query.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const ob = (dims.includes(sortKey) || GROUP_MEASURES[sortKey]) ? `ORDER BY ${sortKey} ${dir}` : `ORDER BY ${groupSql}`;
  const [countRow, data] = await Promise.all([
    sf.queryOne(`SELECT COUNT(*) AS TOTAL FROM (SELECT ${groupSql} FROM ${from} ${where} GROUP BY ${groupSql})`, binds),
    sf.query(`SELECT ${selectSql} FROM ${from} ${where} GROUP BY ${groupSql} ${ob} LIMIT ${limit} OFFSET ${offset}`, binds),
  ]);
  res.json({ data, total: Number(countRow.TOTAL), page, limit, group_cols: dims });
}));

gridRouter.get(`/${API}-data/distinct`, PERM_VIEW, asyncHandler(async (req, res) => {
  const col = String(req.query.col || '');
  if (!VREF_ALLOWED.has(col)) return res.status(400).json({ error: `Bad column: ${col}` });
  const search = String(req.query.search || '').trim();
  const { where, binds } = whereFor(req.query, col);
  const val = `COALESCE(${VREF_GF.valExpr(col)}, '')`;
  const extra = [];
  if (search) { binds.like = `%${search}%`; extra.push(`${val} ILIKE @like`); }
  const w = mergeWhere(where, extra);
  const from = (LABEL_COLS.test(w) || col === 'SSN' || col === 'ST_NM') ? FULL_FROM : T;
  const rows = await sf.query(
    `SELECT DISTINCT ${val} AS V FROM ${from} ${w} ORDER BY 1 LIMIT ${VREF_DISTINCT_CAP + 1}`, binds);
  const values = rows.map(r => (r.V == null ? '' : String(r.V)));
  res.json({ values: values.slice(0, VREF_DISTINCT_CAP), capped: values.length > VREF_DISTINCT_CAP });
}));

/* ── Pivot: months across the top (same contract as /month-ref-data/pivot) ── */
const PIVOT_MONTH_DIMS = new Set(['FY_YEAR', 'FY_MONTH', 'MONTH_NAME', 'MONTH_DATE']);
const PIVOT_MAX_MONTHS = 36;
const MON = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function monthLabel(fy, m) {
  const start = parseInt(String(fy), 10);
  if (!Number.isFinite(start)) return `${MON[m] || m} ${fy}`;
  return `${MON[m] || m}-${String(m >= 4 ? start : start + 1).slice(-2)}`;
}
async function pivotSql(q) {
  const dims = parseGroupCols(q.group_cols).filter(k => !PIVOT_MONTH_DIMS.has(k));
  if (!dims.length) return { error: 'Pick at least one row column (Store, Segment, Category, Article ...).' };
  const measures = [...new Set(String(q.measures || '').split(',')
    .map(s => s.trim().toUpperCase()).filter(k => GROUP_MEASURES[k]))];
  if (!measures.length) return { error: 'Pick at least one value column.' };

  const { where: w0, binds } = whereFor(q);
  // fy_months: the exact months the pivot setup ticked (02-Nov-2026)
  const where = mergeWhere(w0, refFyMonthsClause(q.fy_months));
  const from = (LABEL_COLS.test(where) || dims.some(k => k === 'SSN' || k === 'ST_NM')) ? FULL_FROM : T;
  const monthRows = await sf.query(
    `SELECT FY_YEAR AS FY, FY_MONTH AS M FROM ${from} ${where}
      GROUP BY FY_YEAR, FY_MONTH ORDER BY FY_YEAR, ${FISCAL_MONTH_ORD}`, binds);
  if (monthRows.length > PIVOT_MAX_MONTHS) {
    return { error: `${monthRows.length} months are in scope — narrow Fiscal Year / Month to ${PIVOT_MAX_MONTHS} or fewer.` };
  }
  const months = monthRows.map(r => {
    const fy = String(r.FY), m = Number(r.M);
    return { key: `M${fy.replace(/[^0-9A-Za-z]/g, '_')}_${String(m).padStart(2, '0')}`, fy, month: m, label: monthLabel(fy, m) };
  });
  const periods = [...months.map(x => x.key), 'TOTAL'];
  const groupSql = dims.join(', ');
  const cellCols = [
    ...months.flatMap(x => measures.map(meas =>
      `SUM(IFF(FY_YEAR = '${esc(x.fy)}' AND FY_MONTH = ${x.month}, COALESCE(${meas}, 0), 0)) AS ${x.key}__${meas}`)),
    ...measures.map(meas => `${GROUP_MEASURES[meas]} AS TOTAL__${meas}`),
  ];
  const cellKeys = new Set(periods.flatMap(p => measures.map(meas => `${p}__${meas}`)));
  const sortKey = String(q.sort || '').toUpperCase();
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const ob = (dims.includes(sortKey) || cellKeys.has(sortKey))
    ? `ORDER BY ${sortKey} ${dir} NULLS LAST, ${groupSql}` : `ORDER BY ${groupSql}`;
  return {
    dims, measures, months, periods, binds,
    allSql: `SELECT ${[...dims, ...cellCols].join(',\n ')} FROM ${from} ${where} GROUP BY ${groupSql} ${ob}`,
    countSql: `SELECT COUNT(*) AS TOTAL FROM (SELECT ${groupSql} FROM ${from} ${where} GROUP BY ${groupSql})`,
    totalsSql: `SELECT ${cellCols.join(',\n ')} FROM ${from} ${where}`,
  };
}

gridRouter.get(`/${API}-data/pivot`, PERM_VIEW, asyncHandler(async (req, res) => {
  const page  = parseInt(req.query.page, 10) || 1;
  const limit = Math.min(parseInt(req.query.limit, 10) || 100, 5000);
  const built = await pivotSql(req.query);
  if (built.error) return res.status(400).json({ error: built.error });
  const withTotals = req.query.with_totals === '1';
  const [countRow, data, totals] = await Promise.all([
    sf.queryOne(built.countSql, built.binds),
    sf.query(`${built.allSql} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, built.binds),
    withTotals ? sf.queryOne(built.totalsSql, built.binds) : null,
  ]);
  res.json({
    data, total: Number(countRow.TOTAL), page, limit,
    dims: built.dims, measures: built.measures,
    months: built.months.map(({ key, label }) => ({ key, label })),
    ...(withTotals ? { totals: totals || {} } : {}),
  });
}));

// .xlsx, and the same pivot as CSV (02-Nov-2026)
const varPivotExport = csv => asyncHandler(async (req, res) => {
  if (busy(res)) return;
  const release = holdExportSlot(res);
  try {
    const built = await pivotSql(req.query);
    if (built.error) return res.status(400).json({ error: built.error });
    const labels = new Map([...built.months.map(x => [x.key, x.label]), ['TOTAL', 'Total']]);
    await (csv ? streamPivotCsv : streamPivotExport)(res, {
      sql: built.allSql, binds: built.binds,
      dimKeys: built.dims, metricKeys: built.measures,
      periods: built.periods, periodLabel: p => labels.get(p) || p,
      labelOf: k => GROUP_DIMS[k] || MEASURE_LABEL[k] || k, sheetName: cfg.sheetName,
      filename: `${cfg.filePrefix}_Pivot_${new Date().toISOString().slice(0, 10)}.${csv ? 'csv' : 'xlsx'}`,
    });
  } finally { release(); }
});
gridRouter.get(`/${API}-data/pivot-export`, PERM_EXPORT, varPivotExport(false));
gridRouter.get(`/${API}-data/pivot-export-csv`, PERM_EXPORT, varPivotExport(true));

/* ── Season Condition: config row 2 of MTH_REF_FINAL_LYSP_CFG ─────────────── */
gridRouter.get(`/${API}-data/final-lysp`, PERM_VIEW, asyncHandler(async (_req, res) => {
  const [seasons, cfg] = await Promise.all([finalLysp.listSeasons(), finalLysp.getConfig()]);
  res.json({ seasons, saved: cfg });
}));
gridRouter.post(`/${API}-data/final-lysp`, PERM_MANAGE, asyncHandler(async (req, res) => {
  const { cleanSeasons } = require('../../db/mthRefFinalLysp');
  const seasons = cleanSeasons(req.body?.seasons);
  const t0 = Date.now();
  const out = await finalLysp.saveAndApply(seasons, req.user?.username);
  console.log(`[aks ${cfg.tag} final-lysp] ${req.user?.username || '?'} seasons=[${seasons}] `
            + `-> ${out.rows} rows, ${out.lysmRows} LYSM, ${Date.now() - t0}ms`);
  res.json({ ok: true, ...out, ms: Date.now() - t0 });
}));

/* ═══════════════════════════ LOAD ROUTER (/api/aks-upload) ═════════════════ */
const loadRouter = express.Router();

const BLOCKS     = ['ACT_SALE', 'LYSP_SALE', 'LYSM_SALE', 'ACT_STK', 'LYSP_STK', 'LYSM_STK'];
const ALL_BLOCKS = 'ALL';
const FY_RE      = /^\d{4}-\d{2}$/;
const isRefusal  = msg => /^(REFUSED|bad |no )/i.test(msg || '');
const jobs       = new Map();
const JOB_TTL_MS = 60 * 60 * 1000;
const countRows  = async () => Number((await sf.queryOne(`SELECT COUNT(*) AS C FROM ${T}`)).C || 0);

/* Same job contract as masterData.js startProcJob, so the page's Load-from-proc
   panel reads it unchanged: one CALL per block, in sequence; a refusal does not
   stop the others, a thrown error does. Season Condition re-applied at the end. */
/* steps: [{ argSql, label }] — one CALL each, in order (FY x month x block since
   the multi-select of 24-Nov-2026). fys: the FYs to re-apply Final LYSP to. */
function startJob(fys, steps, meta) {
  const jobId = `aksproc_${cfg.tag.replace(/-/g, '')}_${Date.now()}`;
  const job = {
    stage: 'queued', status: 'running', proc: cfg.proc, target: T,
    mirrors: cfg.mirrors, args: meta,
    rowsBefore: null, rowsAfter: null, inserted: 0, procMsg: null, error: null,
    stepTotal: steps.length, stepIndex: 0,
    steps: steps.map(st => ({ label: st.label, status: 'pending', procMsg: null, error: null })),
    startedAt: new Date().toISOString(), durationMs: null,
  };
  jobs.set(jobId, job);

  setImmediate(async () => {
    const t0 = Date.now();
    let fatal = null;
    try {
      job.stage = 'counting';
      job.rowsBefore = await countRows();
      for (let i = 0; i < steps.length; i++) {
        if (job.cancelRequested) break;
        const s = job.steps[i];
        job.stepIndex = i + 1;
        s.status = 'running';
        job.stage = steps.length > 1 ? `loading ${steps[i].label} (${i + 1}/${steps.length})` : 'loading';
        try {
          job.currentCall = `CALL ${PROC}(${steps[i].argSql})`;
          const out = await sf.query(job.currentCall, {},
            { warehouse: LOAD_WH() });
          s.procMsg = out.length ? String(Object.values(out[0])[0] ?? '') : '';
          s.status  = isRefusal(s.procMsg) ? 'refused' : 'completed';
          if (s.status === 'refused') s.error = s.procMsg;
        } catch (err) {
          if (job.cancelRequested) { s.status = 'cancelled'; s.error = 'Stopped by user'; break; }
          s.status = 'failed'; s.error = err.message; fatal = err;
          break;
        } finally { job.currentCall = null; }
      }
      if (job.cancelRequested) job.steps.forEach(st => { if (st.status === 'pending') st.status = 'cancelled'; });
      job.rowsAfter = await countRows();
      job.inserted  = job.rowsAfter - job.rowsBefore;
      const ok      = job.steps.filter(s => s.status === 'completed');
      const refused = job.steps.filter(s => s.status === 'refused');
      job.procMsg = steps.length > 1
        ? job.steps.map(s => `${s.label}: ${s.procMsg || s.error || (s.status === 'pending' ? 'not run' : s.status)}`).join('\n')
        : (job.steps[0].procMsg || null);
      job.refusedSteps = refused.map(s => ({ label: s.label, message: s.error || s.procMsg }));

      if (job.cancelRequested) {
        // Reported as failed so every poller stops; stage/cancelled say why.
        // Final LYSP is NOT re-applied — the user asked for an immediate stop.
        job.status = 'failed'; job.stage = 'cancelled'; job.cancelled = true;
        job.error = `Stopped by user — ${ok.length} of ${job.steps.length} step(s) finished `
                  + `before the stop, the rest not run. Final LYSP was not re-applied.`;
      } else if (fatal) {
        job.status = 'failed'; job.stage = 'failed';
        job.error = `${job.steps.find(s => s.status === 'failed').label} failed: ${fatal.message}`;
      } else if (!ok.length) {
        job.status = 'failed'; job.stage = 'refused';
        job.error = refused.map(s => s.error || s.procMsg).join('\n') || 'The procedure refused this request.';
      } else {
        job.stage = 'final lysp';
        if (fys.length === 1) job.finalLysp = await finalLysp.reapplyAfterLoad(fys[0]);
        else {
          job.finalLysp = {};
          for (const f of fys) job.finalLysp[f] = await finalLysp.reapplyAfterLoad(f);
        }
        job.status = 'completed'; job.stage = 'done';
      }
    } catch (err) {
      job.status = 'failed'; job.stage = 'failed'; job.error = err.message;
    }
    job.durationMs = Date.now() - t0;
    console.log(`[aks-upload/${API}-data:${jobId}] ${JSON.stringify(meta)} -> ${job.status} `
              + `| ${job.rowsBefore}->${job.rowsAfter} rows in ${job.durationMs}ms`);
    setTimeout(() => jobs.delete(jobId), JOB_TTL_MS);
  });
  return jobId;
}

loadRouter.get(`/${API}-data/load-from-proc/options`, PERM_VIEW, asyncHandler(async (_req, res) => {
  let fys = [];
  try {
    fys = (await sf.query(`SELECT DISTINCT TRIM(FY) AS FY FROM ${CAL}
                            WHERE FY IS NOT NULL AND TRIM(FY) <> '' ORDER BY 1 DESC`)).map(r => r.FY);
  } catch (e) { console.warn(`[${API}-data/load-from-proc/options] FY list unavailable:`, e.message); }
  res.json({
    proc: cfg.proc, target: T, mirrors: cfg.mirrors, fys,
    kind: 'month', blocks: BLOCKS, allValue: ALL_BLOCKS,
  });
}));

loadRouter.get(`/${API}-data/load-from-proc/progress/:jobId`, PERM_VIEW, (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

loadRouter.post(`/${API}-data/load-from-proc`, PERM_VIEW, asyncHandler(async (req, res) => {
  /* fy / month / block each take one value (old contract) or an array. */
  const asList = (v) => (Array.isArray(v) ? v : (v === undefined || v === null || v === '' ? [] : [v]))
    .map(x => String(x).trim()).filter(Boolean);

  const fys = [...new Set(asList(req.body?.fys ?? req.body?.fy))];
  if (!fys.length || fys.some(f => !FY_RE.test(f))) {
    return res.status(400).json({ error: "fy must be in 'YYYY-YY' form, e.g. 2026-27" });
  }
  // Empty, 'all', or all twelve = one NULL pass (every month).
  const rawMonths = asList(req.body?.months ?? req.body?.month);
  let months = null;
  if (rawMonths.length && !rawMonths.some(m => m.toLowerCase() === 'all')) {
    const ns = [...new Set(rawMonths.map(m => parseInt(m, 10)))];
    if (ns.some(n => !Number.isInteger(n) || n < 1 || n > 12)) {
      return res.status(400).json({ error: 'month must be a calendar month 1..12 (7 = July) or "all"' });
    }
    months = ns.length === 12 ? null : ns.sort((x, y) => x - y);
  }
  let blockIn = asList(req.body?.blocks ?? req.body?.block).map(x => x.toUpperCase());
  if (!blockIn.length) blockIn = ['ACT_SALE'];
  if (blockIn.some(x => x !== ALL_BLOCKS && !BLOCKS.includes(x))) {
    return res.status(400).json({ error: `block must be one of ${BLOCKS.join(', ')} or ${ALL_BLOCKS}` });
  }
  const blocks = blockIn.includes(ALL_BLOCKS) ? BLOCKS : BLOCKS.filter(x => blockIn.includes(x));

  const monthPasses = months === null ? [null] : months;
  const multi = fys.length > 1 || monthPasses.length > 1;
  const steps = [];
  for (const fy of fys) {
    for (const m of monthPasses) {
      for (const blk of blocks) {
        const tag = multi ? `${fy}${m === null ? '' : ` M${String(m).padStart(2, '0')}`} ` : '';
        steps.push({ argSql: `'${fy}', ${m === null ? 'NULL' : m}, '${blk}'`, label: `${tag}${blk}` });
      }
    }
  }
  if (steps.length > 300) {
    return res.status(400).json({ error: `That selection is ${steps.length} procedure calls — narrow it (max 300).` });
  }
  const jobId = startJob(fys, steps, {
    fy: fys[0], fys,
    month: months === null ? 'all' : (months.length === 1 ? months[0] : months),
    block: blocks.length === BLOCKS.length ? ALL_BLOCKS : blocks.join(','),
    blocks,
  });
  res.json({ jobId });
}));

/* Stop a running load: no further steps, and the in-flight CALL is cancelled. */
loadRouter.post(`/${API}-data/load-from-proc/stop/:jobId`, PERM_VIEW, asyncHandler(async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (job.status !== 'running') return res.json({ ok: true, alreadyFinished: true, status: job.status });
  job.cancelRequested = true;
  job.stage = 'stopping';
  let cancelled = [];
  if (job.currentCall) {
    try { cancelled = await cancelRunningCall(job.currentCall); }
    catch (e) { console.warn(`[${API}-data/stop] ${e.message}`); }
  }
  res.json({ ok: true, cancelledQueries: cancelled });
}));

/* Danger zone: one FY, or ?all=true. Silver only — this table has no Bronze. */
loadRouter.delete(`/${API}-data`, PERM_VIEW, asyncHandler(async (req, res) => {
  if (String(req.query.all || '').toLowerCase() === 'true') {
    const n = await countRows();
    await sf.query(`DELETE FROM ${T}`, {}, { warehouse: LOAD_WH() });
    return res.json({ success: true, deleted: n, month: 'ALL', scope: 'ALL' });
  }
  const fy = String(req.query.fy || '').trim();
  if (!FY_RE.test(fy)) {
    return res.status(400).json({ error: 'fy param required (e.g. 2026-27), or all=true to delete every row' });
  }
  const n = Number((await sf.queryOne(`SELECT COUNT(*) AS C FROM ${T} WHERE FY_YEAR = @fy`, { fy })).C || 0);
  await sf.query(`DELETE FROM ${T} WHERE FY_YEAR = @fy`, { fy }, { warehouse: LOAD_WH() });
  res.json({ success: true, deleted: n, month: fy, scope: fy });
}));

return { gridRouter, loadRouter, T, PERM_VIEW, asyncHandler, BLOCKS };
}

module.exports = { ...makeRouters(VARIANT), makeRouters, VARIANT };
