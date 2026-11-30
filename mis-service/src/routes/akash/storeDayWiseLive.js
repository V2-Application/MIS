'use strict';
/* ============================================================================
   storeDayWiseLive.js — Store Day Wise Live
   ----------------------------------------------------------------------------
   Mounted at /api/aks-store-day-live. One row per Store x Day, the planners'
   workbook (store_day_wise_live_NOV-2026.xlsx, 18-Nov-2026; db-scripts/556):

     LYSP_SALE_V_L      last year's sale that day (the day-wise plan's LYSP_SALE_V over the
                        store's categories), lakhs
     REV_STAT           UPC stays UPC; else OLD when the OP_DATE's month ended on or before
                        the month 13 months back, NEW otherwise
                        (=IF(L="UPC",L,IF(EOMONTH(OP,0)<=EOMONTH(CAL_DATE,-13),"OLD","NEW")))
     REV_LYSP_SALE_V_L  OLD -> its own LYSP; NEW / UPC -> the average LYSP (> 0) of the STAT=OLD
                        stores with the same date and REF STATE (AVERAGEIFS; none -> 0)
     FINAL_PCT          REV_LYSP / its store x month total, a fraction (DAY CONT%)
     RXL_SALE_V_L       MAX(RXL_MONTH_L x FINAL_PCT, 0)    (DAY WISE RXL SALE VAL)
     ACT_SALE_*         actual sale that day (BRONZE.DAY_WISE_ST_VAR_SALE), V in lakhs
     ACH_PCT            ACT_SALE_V_L / RXL_SALE_V_L, a fraction (blank with no actual)

   OP DATE / STATE / REF STATE come from the planning store master. POST /sync rebuilds
   AKS_GOLD.STORE_DAY_WISE_LIVE (INSERT OVERWRITE: atomic).
   ============================================================================ */

const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');

router.use(requireAuth);
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const PERM = 'aks_dw_plan:view';   // the Day Wise Plan family
const DB  = 'V2RETAIL';
const T_LIVE  = `${DB}.AKS_GOLD.STORE_DAY_WISE_LIVE`;
const T_STATE = `${DB}.AKS_OPS.STORE_DAY_WISE_LIVE_STATE`;
const T_DW    = `${DB}.AKS_GOLD.GLD_MONTH_PLAN_DAY_WISE_LIVE`;
const T_RXL   = `${DB}.AKS_SILVER.SLV_STORE_RXL`;
const T_ACT   = `${DB}.BRONZE.DAY_WISE_ST_VAR_SALE`;
const T_LYSP  = `${DB}.AKS_SILVER.SLV_LYSP_MASTER_PLANNING`;   // FESTIVAL of the store x day (db-scripts/529, 531)
const T_SM    = `${DB}.AKS_SILVER.VW_DIM_STORE_PLANNING`;      // OP_DATE, STATE, REF_STATE (db-scripts/556)
const WH = process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';
const NOW_IST = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ";
const LAKH = 100000;

const esc = (s, len = 150) => String(s).slice(0, len).replace(/\\/g, '\\\\').replace(/'/g, "''");
const actor = req => req.user?.username || req.user?.email || 'unknown';

/* db-scripts/556's columns, added on first use so a deploy needs no manual step. */
let _cols = null;
const ensureCols = () => (_cols ||= (async () => {
  for (const [c, t] of [['ST_OP_DATE', 'DATE'], ['STATE', 'VARCHAR'], ['REF_STATE', 'VARCHAR'],
    ['REV_STAT', 'VARCHAR'], ['REV_LYSP_SALE_V_L', 'FLOAT']]) {
    await sf.query(`ALTER TABLE ${T_LIVE} ADD COLUMN IF NOT EXISTS ${c} ${t}`);
  }
})().catch(e => { _cols = null; throw e; }));

/* What the snapshot was built from: moves on a day-wise approval, an RXL upload, a new sale day,
   a festival edit or a store-master change (OP DATE / REF STATE drive REV STAT / REV LYSP). */
const SIGNATURE_SQL = `
  SELECT COALESCE((SELECT TO_VARCHAR(MAX(UPDATE_DT)) || '#' || TO_VARCHAR(COUNT(*)) FROM ${T_DW}), '-') || '|' ||
         COALESCE((SELECT TO_VARCHAR(MAX(UPDATED_AT)) || '#' || TO_VARCHAR(COUNT(*)) FROM ${T_RXL}), '-') || '|' ||
         COALESCE((SELECT TO_VARCHAR(MAX(DT)) FROM ${T_ACT}), '-') || '|' ||
         COALESCE((SELECT TO_VARCHAR(MAX(UPDATED_AT)) || '#' || TO_VARCHAR(COUNT(FESTIVAL)) FROM ${T_LYSP}), '-') || '|' ||
         COALESCE((SELECT TO_VARCHAR(HASH_AGG(ST_CD, OP_DATE, REF_STATE, STATE, STATUS)) FROM ${T_SM}), '-') AS SIG`;

function buildSelect(by) {
  return `
WITH P AS (
  SELECT CAL_DATE, TRIM(ST_CD) AS ST_CD, MAX(ST_NM) AS ST_NM, MAX(FY_WEEK) AS FY_WEEK,
         MAX(FY) AS FY, MAX(FY_MONTH) AS FY_MONTH, MAX(STORE_STATUS) AS STORE_STATUS,
         SUM(LYSP_SALE_V) AS LV
  FROM ${T_DW}
  WHERE CAL_DATE IS NOT NULL AND ST_CD IS NOT NULL
  GROUP BY 1, 2
), SM AS (
  SELECT TRIM(ST_CD) AS ST_CD, MAX(OP_DATE) AS OP_DATE, MAX(NULLIF(TRIM(STATE), '')) AS STATE,
         MAX(NULLIF(TRIM(REF_STATE), '')) AS REF_STATE, MAX(STATUS) AS STATUS
  FROM ${T_SM}
  GROUP BY 1
), B AS (
  SELECT P.*, TO_NUMBER(TO_CHAR(P.CAL_DATE, 'YYYYMM')) AS MONTH_ID,
         UPPER(TRIM(COALESCE(P.STORE_STATUS, SM.STATUS))) AS STAT,
         SM.OP_DATE, SM.STATE, SM.REF_STATE,
         P.LV / ${LAKH} AS LYSP_L
  FROM P LEFT JOIN SM ON SM.ST_CD = P.ST_CD
), S AS (
  -- REV STAT: =IF(L="UPC",L,IF(EOMONTH(OP,0)<=EOMONTH(CAL_DATE,-13),"OLD","NEW")).
  -- A blank OP DATE is OLD, as Excel reads a blank date (day 0).
  SELECT B.*,
         CASE WHEN STAT = 'UPC' THEN 'UPC'
              WHEN OP_DATE IS NULL OR LAST_DAY(OP_DATE) <= LAST_DAY(DATEADD('month', -13, CAL_DATE)) THEN 'OLD'
              ELSE 'NEW' END AS REV_STAT
  FROM B
), PEER AS (
  -- AVERAGEIFS(LYSP, CAL_DATE same, REF_STATE same, LYSP > 0, STAT = "OLD") - over every store
  SELECT CAL_DATE, REF_STATE, AVG(LYSP_L) AS PEER_L
  FROM B
  WHERE STAT = 'OLD' AND LYSP_L > 0 AND REF_STATE IS NOT NULL
  GROUP BY 1, 2
), W AS (
  SELECT S.*, IFF(S.REV_STAT = 'OLD', COALESCE(S.LYSP_L, 0), COALESCE(PEER.PEER_L, 0)) AS REV_L
  FROM S LEFT JOIN PEER ON PEER.CAL_DATE = S.CAL_DATE AND PEER.REF_STATE = S.REF_STATE
), WM AS (
  -- DAY CONT% = REV LYSP / SUMIFS(REV LYSP, same store, same month); IFERROR -> 0
  SELECT W.*, COALESCE(REV_L / NULLIF(SUM(REV_L) OVER (PARTITION BY ST_CD, MONTH_ID), 0), 0) AS PCT
  FROM W
), R AS (
  SELECT TRIM(ST_CD) AS ST_CD, TO_NUMBER(TO_CHAR(MONTH_DATE, 'YYYYMM')) AS MONTH_ID,
         MAX(RXL_VALUE)::FLOAT AS RXL
  FROM ${T_RXL}
  WHERE MONTH_DATE IS NOT NULL
  GROUP BY 1, 2
), A AS (
  SELECT DT, TRIM(ST_CD) AS ST_CD, SUM(SALE_Q) AS Q, SUM(SALE_V) AS V
  FROM ${T_ACT}
  WHERE DT BETWEEN (SELECT MIN(CAL_DATE) FROM P) AND (SELECT MAX(CAL_DATE) FROM P)
  GROUP BY 1, 2
), FS AS (
  SELECT TRIM(ST_CD) AS ST_CD, CAL_DATE, MAX(NULLIF(TRIM(FESTIVAL), '')) AS FESTIVAL, MAX(LYS_DATE) AS LYSP_DATE
  FROM ${T_LYSP}
  WHERE CAL_DATE BETWEEN (SELECT MIN(CAL_DATE) FROM P) AND (SELECT MAX(CAL_DATE) FROM P)
  GROUP BY 1, 2
), X AS (
  SELECT WM.*, R.RXL, A.Q, A.V, FS.FESTIVAL, FS.LYSP_DATE,
         GREATEST(COALESCE(R.RXL * WM.PCT, 0), 0) AS RXL_DAY   -- =MAX(P*O,0)
  FROM WM
  LEFT JOIN R ON R.ST_CD = WM.ST_CD AND R.MONTH_ID = WM.MONTH_ID
  LEFT JOIN A ON A.ST_CD = WM.ST_CD AND A.DT = WM.CAL_DATE
  LEFT JOIN FS ON FS.ST_CD = WM.ST_CD AND FS.CAL_DATE = WM.CAL_DATE
)
SELECT MONTH_ID,
       UPPER(TO_CHAR(CAL_DATE, 'MON-YYYY')) AS MONTH_YEAR,
       CAL_DATE, DAYNAME(CAL_DATE) AS DAY_NAME, FY_WEEK, ST_CD, ST_NM,
       PCT AS FINAL_PCT,
       RXL AS RXL_MONTH_L,
       RXL_DAY AS RXL_SALE_V_L,
       Q AS ACT_SALE_Q,
       V / ${LAKH} AS ACT_SALE_V_L,
       (V / ${LAKH}) / NULLIF(RXL_DAY, 0) AS ACH_PCT,   -- a fraction now (db-scripts/556)
       ${NOW_IST}, '${esc(by)}',
       LYSP_L AS LYSP_SALE_V_L,
       FY, FY_MONTH, STAT AS STORE_STATUS,
       FESTIVAL, LYSP_DATE,
       OP_DATE AS ST_OP_DATE, STATE, REF_STATE, REV_STAT,
       REV_L AS REV_LYSP_SALE_V_L
FROM X`;
}
/* The INSERT names its columns; the table's older ones (STORE_PLAN_V, the 519 block) are left NULL. */
const INS_COLS = ['MONTH_ID', 'MONTH_YEAR', 'CAL_DATE', 'DAY_NAME', 'FY_WEEK', 'ST_CD', 'ST_NM',
  'FINAL_PCT', 'RXL_MONTH_L', 'RXL_SALE_V_L', 'ACT_SALE_Q', 'ACT_SALE_V_L', 'ACH_PCT',
  'SYNCED_AT', 'SYNCED_BY', 'LYSP_SALE_V_L', 'FY', 'FY_MONTH', 'STORE_STATUS', 'FESTIVAL', 'LYSP_DATE',
  'ST_OP_DATE', 'STATE', 'REF_STATE', 'REV_STAT', 'REV_LYSP_SALE_V_L'];

let _syncing = null;
async function runSync(by) {
  const t0 = Date.now();
  await ensureCols();
  const sig = (await sf.queryOne(SIGNATURE_SQL))?.SIG || '-';
  await sf.query(`UPDATE ${T_STATE} SET STATUS = 'RUNNING', ERROR_MSG = NULL WHERE ID = 1`);
  try {
    await sf.query(`INSERT OVERWRITE INTO ${T_LIVE} (${INS_COLS.join(', ')}) ${buildSelect(by)}`, {}, { warehouse: WH, timeout: 1800 });
    const cnt = await sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_LIVE}`);
    const ms = Date.now() - t0;
    await sf.query(`UPDATE ${T_STATE} SET STATUS = 'DONE', SYNCED_AT = ${NOW_IST}, SYNCED_BY = @by, DURATION_MS = ${ms},
        ROWS_SAVED = ${Number(cnt?.N || 0)}, SIGNATURE = @s, ERROR_MSG = NULL WHERE ID = 1`, { by, s: sig });
    return { ok: true, rows: Number(cnt?.N || 0), ms };
  } catch (e) {
    await sf.query(`UPDATE ${T_STATE} SET STATUS = 'FAILED', ERROR_MSG = @e WHERE ID = 1`, { e: String(e.message).slice(0, 3900) }).catch(() => {});
    throw e;
  }
}

/* POST /sync — rebuild the snapshot (single flight). */
router.post('/sync', requirePermission(PERM), asyncHandler(async (req, res) => {
  if (!_syncing) _syncing = runSync(actor(req)).finally(() => { _syncing = null; });
  res.json(await _syncing);
}));

/* GET /status — the last Sync, whether a source changed since, rows / RXL / actual per month. */
router.get('/status', requirePermission(PERM), asyncHandler(async (req, res) => {
  const [st, sig, months] = await Promise.all([
    sf.queryOne(`SELECT STATUS, TO_VARCHAR(SYNCED_AT, 'YYYY-MM-DD HH24:MI') AS SYNCED_AT, SYNCED_BY, DURATION_MS, ROWS_SAVED, SIGNATURE, ERROR_MSG
                 FROM ${T_STATE} WHERE ID = 1`),
    sf.queryOne(SIGNATURE_SQL),
    sf.query(`SELECT MONTH_ID, MONTH_YEAR, COUNT(*) AS N, COUNT(DISTINCT ST_CD) AS STORES,
                     COUNT(DISTINCT IFF(RXL_MONTH_L IS NOT NULL, ST_CD, NULL)) AS RXL_STORES,
                     COUNT_IF(ACT_SALE_V_L IS NOT NULL) AS ACT_ROWS,
                     ROUND(SUM(RXL_SALE_V_L), 2) AS RXL_V, ROUND(SUM(ACT_SALE_V_L), 2) AS ACT_V
              FROM ${T_LIVE} GROUP BY 1, 2 ORDER BY 1`),
  ]);
  res.json({
    table: T_LIVE,
    status: st?.STATUS || 'NEVER', syncedAt: st?.SYNCED_AT || null, syncedBy: st?.SYNCED_BY || null,
    durationMs: st?.DURATION_MS || null, rows: Number(st?.ROWS_SAVED || 0), error: st?.ERROR_MSG || null,
    stale: !st || st.STATUS !== 'DONE' || (st.SIGNATURE || '') !== (sig?.SIG || ''),
    months: months.map(m => ({
      ...m, MONTH_ID: Number(m.MONTH_ID), N: Number(m.N), STORES: Number(m.STORES),
      RXL_STORES: Number(m.RXL_STORES), ACT_ROWS: Number(m.ACT_ROWS),
      RXL_V: m.RXL_V == null ? null : Number(m.RXL_V), ACT_V: m.ACT_V == null ? null : Number(m.ACT_V),
    })),
  });
}));

/* ── grid: the workbook's columns, in its order (db-scripts/556) ── */
const COLS = ['MONTH_YEAR', 'CAL_DATE', 'LYSP_DATE', 'DAY_NAME', 'FESTIVAL', 'FY_WEEK', 'FY', 'FY_MONTH',
  'ST_CD', 'ST_NM', 'ST_OP_DATE', 'STORE_STATUS', 'STATE', 'REF_STATE',
  'FINAL_PCT', 'RXL_MONTH_L', 'RXL_SALE_V_L', 'ACT_SALE_Q', 'ACT_SALE_V_L', 'ACH_PCT',
  'REV_STAT', 'LYSP_SALE_V_L', 'REV_LYSP_SALE_V_L'];
const DATES = new Set(['CAL_DATE', 'LYSP_DATE', 'ST_OP_DATE']);
const DEC = { FINAL_PCT: 6, RXL_MONTH_L: 2, RXL_SALE_V_L: 4, ACT_SALE_Q: 0, ACT_SALE_V_L: 4, ACH_PCT: 4,
  LYSP_SALE_V_L: 4, REV_LYSP_SALE_V_L: 4 };
const NUM = new Set(['FY_WEEK', 'FY_MONTH', ...Object.keys(DEC)]);
const qid = c => `"${c}"`;
const shown = c => (DATES.has(c) ? `TO_VARCHAR(${qid(c)}, 'YYYY-MM-DD')`
  : DEC[c] != null ? `ROUND(${qid(c)}, ${DEC[c]})` : qid(c));
const filterKey = c => (NUM.has(c) ? `TO_VARCHAR(${shown(c)}::FLOAT)` : `TO_VARCHAR(${shown(c)})`);

function where(q) {
  const parts = ['TRUE'];
  const ms = String(q.months || '').split(',').map(x => x.trim().toUpperCase()).filter(x => /^[A-Z]{3}-\d{4}$/.test(x));
  if (ms.length) parts.push(`MONTH_YEAR IN (${ms.map(m => `'${m}'`).join(', ')})`);
  const s = String(q.search || '').trim();
  if (s) { const l = `'%${esc(s, 100)}%'`; parts.push(`(ST_CD ILIKE ${l} OR ST_NM ILIKE ${l})`); }
  let f = {};
  try { f = q.filters ? JSON.parse(q.filters) : {}; } catch { f = {}; }
  for (const [col, vals] of Object.entries(f || {})) {
    if (!COLS.includes(col) || !Array.isArray(vals) || !vals.length) continue;
    const names = vals.filter(v => v !== '' && v != null).map(v => `'${esc(v)}'`);
    const or = [];
    if (names.length) or.push(`${filterKey(col)} IN (${names.join(', ')})`);
    if (vals.some(v => v === '' || v == null)) or.push(`${qid(col)} IS NULL`);
    if (or.length) parts.push(`(${or.join(' OR ')})`);
  }
  return `WHERE ${parts.join(' AND ')}`;
}
const orderBy = q => {
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  return COLS.includes(q.sort) ? `${qid(q.sort)} ${dir} NULLS LAST, ST_CD, CAL_DATE` : 'ST_CD, CAL_DATE';
};

/* Σ row over every row the months, search and column filters leave - not just the page:
     RXL_MONTH_L   repeats on each day, so summed ONCE per store-month
     FINAL_PCT     SUM(day shares) / store-months - 1 for whole months, the days' share otherwise
     ACH_PCT       SUM(actual) / SUM(RXL day sale) over the days that have an actual
     the rest      summed */
const SUBTOTAL_SQL = w => `
  WITH F AS (SELECT * FROM ${T_LIVE} ${w}),
       SM AS (SELECT ST_CD, MONTH_YEAR, MAX(RXL_MONTH_L) RXL_M FROM F GROUP BY 1, 2)
  SELECT (SELECT SUM(RXL_M) FROM SM) AS RXL_MONTH_L,
         SUM(FINAL_PCT) / NULLIF((SELECT COUNT(*) FROM SM), 0) AS FINAL_PCT,
         SUM(RXL_SALE_V_L) AS RXL_SALE_V_L, SUM(ACT_SALE_Q) AS ACT_SALE_Q, SUM(ACT_SALE_V_L) AS ACT_SALE_V_L,
         SUM(ACT_SALE_V_L) / NULLIF(SUM(IFF(ACT_SALE_V_L IS NOT NULL, RXL_SALE_V_L, NULL)), 0) AS ACH_PCT,
         SUM(LYSP_SALE_V_L) AS LYSP_SALE_V_L, SUM(REV_LYSP_SALE_V_L) AS REV_LYSP_SALE_V_L,
         COUNT(DISTINCT ST_CD) AS STORES
  FROM F`;
const subtotalRow = r => {
  const out = { ST_CD: `${Number(r.STORES || 0).toLocaleString('en-IN')} stores` };
  for (const c of Object.keys(DEC)) {
    if (r[c] == null) continue;
    out[c] = Math.round(Number(r[c]) * 10 ** DEC[c]) / 10 ** DEC[c];
  }
  return out;
};

router.get('/rows', requirePermission(PERM), asyncHandler(async (req, res) => {
  await ensureCols();
  const q = req.query;
  const w = where(q);
  const limit = Math.min(5000, Math.max(1, parseInt(q.limit, 10) || 100));
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const [rows, cnt, sub] = await Promise.all([
    sf.query(`SELECT ${COLS.map(c => `${shown(c)} AS ${qid(c)}`).join(', ')} FROM ${T_LIVE} ${w}
              ORDER BY ${orderBy(q)} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, {}, { timeout: 600 }),
    sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_LIVE} ${w}`),
    q.totals === '0' ? null : sf.queryOne(SUBTOTAL_SQL(w)),
  ]);
  res.json({ data: rows, total: Number(cnt?.N || 0), page, limit, columns: COLS,
    subtotals: sub ? subtotalRow(sub) : null });
}));

router.get('/distinct', requirePermission(PERM), asyncHandler(async (req, res) => {
  const col = req.query.col;
  if (!COLS.includes(col)) return res.json({ values: [], capped: false });
  // the other columns' filters apply; this column's own does not (Excel's AutoFilter)
  let f = {};
  try { f = req.query.filters ? JSON.parse(req.query.filters) : {}; } catch { f = {}; }
  delete f[col];
  const w = where({ ...req.query, filters: JSON.stringify(f) });
  const s = String(req.query.q || '').trim();
  const rows = await sf.query(`SELECT DISTINCT ${filterKey(col)} AS V FROM ${T_LIVE} ${w}
      ${s ? `AND ${filterKey(col)} ILIKE '%${esc(s, 100)}%'` : ''} ORDER BY 1 NULLS FIRST LIMIT 2000`);
  res.json({ values: rows.map(r => (r.V == null ? '' : String(r.V))), capped: rows.length === 2000 });
}));

/* GET /export?format=xlsx|csv — the grid's months, search, filters, sort and shown columns, headed
   with the grid's labels (cols=..., labels={key: label}). xlsx stops at Excel's sheet limit. */
const XLSX_ROW_CAP = 1048575;
router.get('/export', requirePermission(PERM), asyncHandler(async (req, res) => {
  const q = req.query;
  const csv = String(q.format || 'xlsx').toLowerCase() === 'csv';
  const asked = String(q.cols || '').split(',').map(c => c.trim()).filter(c => COLS.includes(c));
  const keys = asked.length ? asked : COLS;
  let labels = {};
  try { labels = JSON.parse(String(q.labels || '{}')) || {}; } catch { labels = {}; }
  const labelOf = c => String(labels[c] ?? c).slice(0, 120);
  const w = where(q);
  if (!csv) {
    const n = Number((await sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_LIVE} ${w}`))?.N || 0);
    if (n > XLSX_ROW_CAP) return res.status(413).json({ error: `${n.toLocaleString('en-IN')} rows is past Excel's row limit — use CSV, or filter.` });
  }
  const sql = `SELECT ${keys.map(c => `${shown(c)} AS ${qid(c)}`).join(', ')} FROM ${T_LIVE} ${w} ORDER BY ${orderBy(q)}`;
  const cell = (c, v) => (v == null || v === '' ? '' : NUM.has(c) ? Number(v) : v);
  const base = `store_day_wise_live_${String(q.months || 'all').replace(/[^A-Z0-9-]+/gi, '_')}`;
  try {
    if (csv) {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${base}.csv"`);
      const qt = v => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
      res.write('﻿' + keys.map(c => qt(labelOf(c))).join(',') + '\n');
      await sf.stream(sql, {}, row => {
        if (res.destroyed) { const e = new Error('abandoned'); e.code = 'EXPORT_ABANDONED'; throw e; }
        if (!res.write(keys.map(c => qt(cell(c, row[c]))).join(',') + '\n')) return new Promise(r => res.once('drain', r));
        return undefined;
      }, { timeout: 1800 });
      res.end();
    } else {
      const ExcelJS = require('exceljs');
      const { xlsxBackpressure } = require('../../utils/xlsxBackpressure');
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${base}.xlsx"`);
      const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: false, useSharedStrings: false, zip: { zlib: { level: 1 } } });
      const ws = wb.addWorksheet('Store Day Wise Live', { views: [{ state: 'frozen', ySplit: 1 }] });
      ws.columns = keys.map(c => ({ header: labelOf(c), key: c, width: 14 }));
      ws.getRow(1).commit();
      const { gate } = xlsxBackpressure(res);
      await sf.stream(sql, {}, row => { ws.addRow(keys.map(c => cell(c, row[c]))).commit(); return gate(); }, { timeout: 1800 });
      await ws.commit();
      await wb.commit();
    }
  } catch (err) {
    if (err && (err.code === 'EXPORT_ABANDONED' || err.message === 'abandoned')) return;
    if (!res.headersSent) res.status(500).json({ error: 'Export failed: ' + err.message });
    else res.destroy(err);
  }
}));

/* ── PIVOT (30-Oct-2026) — Day Wise Plan Live's pivot on the store x day snapshot ─────────────────
   Same engine (utils/dayWisePivotPeriod.js: long-form page + totals, the wide .xlsx / .csv) and the
   same page components (PivotSetup + MonthPlanPivotView). The page sends `parts` = [{ months: [YYYYMM] }]
   (its month keys are MONTH_ID) and ?period=ym (months across) or date (days across). FINAL % is a share
   of the store-month, so a cell is its average over the store-months in it, not a sum. */
const PV = require('../../utils/dayWisePivotPeriod');
const SDL_DIM_CFG = {
  ST_CD:        { expr: 'r.ST_CD' },
  ST_NM:        { expr: 'r.ST_NM' },
  STORE_STATUS: { expr: 'r.STORE_STATUS' },
  REV_STAT:     { expr: "COALESCE(r.REV_STAT, '')" },
  STATE:        { expr: "COALESCE(r.STATE, '')" },
  REF_STATE:    { expr: "COALESCE(r.REF_STATE, '')" },
  FESTIVAL:     { expr: "COALESCE(r.FESTIVAL, '')" },
  DAY_NAME:     { expr: 'r.DAY_NAME' },
  FY_WEEK:      { expr: 'r.FY_WEEK' },
  CAL_DATE:     { expr: "TO_VARCHAR(r.CAL_DATE, 'YYYY-MM-DD')" },
  LYSP_DATE:    { expr: "COALESCE(TO_VARCHAR(r.LYSP_DATE, 'YYYY-MM-DD'), '')" },
};
const SDL_METRIC_CFG = {
  FINAL_PCT: { col: 'r.FINAL_PCT', perLine: "r.ST_CD || '|' || TO_VARCHAR(r.MONTH_ID)" },
  RXL_SALE_V_L: 'r.RXL_SALE_V_L', ACT_SALE_V_L: 'r.ACT_SALE_V_L', ACT_SALE_Q: 'r.ACT_SALE_Q',
  LYSP_SALE_V_L: 'r.LYSP_SALE_V_L', REV_LYSP_SALE_V_L: 'r.REV_LYSP_SALE_V_L',
};
const SDL_LABEL = {
  ST_CD: 'ST CD', ST_NM: 'ST NM', STORE_STATUS: 'STAT', REV_STAT: 'REV STAT', STATE: 'STATE', REF_STATE: 'REF STATE',
  FESTIVAL: 'FESTIVAL', DAY_NAME: 'DAY', FY_WEEK: 'FY WEEK', CAL_DATE: 'DATE', LYSP_DATE: 'LYSP DATE',
  FINAL_PCT: 'DAY CONT%', RXL_SALE_V_L: 'DAY WISE RXL SALE VAL', ACT_SALE_V_L: 'ACT SALE VAL', ACT_SALE_Q: 'ACT SALE QTY',
  LYSP_SALE_V_L: 'LYSP SALE VAL', REV_LYSP_SALE_V_L: 'REV LYSP SALE VAL',
};
/* the month axis on MONTH_ID (YYYYMM: unique across FYs, sorts in time order) */
const SDL_PERIOD_YM = {
  dims: ['MONTH_ID', 'MONTH_YEAR'], periodKey: 'MONTH_ID', labelKey: 'MONTH_YEAR',
  sfExpr: 'r.MONTH_ID', sfMatch: { expr: 'r.MONTH_ID', lit: p => Number(p) },
  cmp: (a, b) => Number(a.num) - Number(b.num), labelRows: () => {},
};
const MON3 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const sdlPeriodLabel = (period, p) => (period === SDL_PERIOD_YM
  ? `${MON3[(Number(p) % 100) - 1] || p}-${String(Math.floor(Number(p) / 100)).slice(2)}` : PV.dayLabelOf(p));

/* the rows a pivot reads: the picked months (parts) and the pivot's own header filters */
function sdlScope(q) {
  let parts = [];
  try { parts = JSON.parse(q.parts || '[]'); } catch { parts = []; }
  const months = [...new Set(parts.flatMap(x => (Array.isArray(x.months) ? x.months : []))
    .map(Number).filter(n => n >= 200001 && n <= 299912))];
  const w = [months.length ? `r.MONTH_ID IN (${months.join(', ')})` : 'TRUE'];
  let cf = {};
  try { cf = q.col_filters ? JSON.parse(q.col_filters) : {}; } catch { cf = {}; }
  for (const [k, vals] of Object.entries(cf || {})) {
    if (!SDL_DIM_CFG[k] || !Array.isArray(vals) || !vals.length) continue;
    w.push(`TO_VARCHAR(${SDL_DIM_CFG[k].expr}) IN (${vals.map(v => `'${esc(v)}'`).join(', ')})`);
  }
  return w.join(' AND ');
}
function sdlCtx(q) {
  const period = String(q.period || '').toLowerCase() === 'date' ? PV.PERIODS.date : SDL_PERIOD_YM;
  return { table: T_LIVE, fy: '', sessionId: '', months: [], period, dialect: PV.SF_DIALECT,
    dimCfg: SDL_DIM_CFG, metricCfg: SDL_METRIC_CFG, scopeWhere: sdlScope(q) };
}
async function sdlPeriods(ctx) {
  const rows = await sf.query(PV.pivotPeriodsSql(ctx));
  return rows.map(r => r.P).filter(p => p != null).map(p => ({ num: p })).sort(ctx.period.cmp).map(p => p.num);
}
/* the column header of a period; days across the top carry the day's LYSP date too, as on Day Wise
   Plan Live ('21 Oct (Wed) · LYSP 01 Nov (Sat)': the LYSP date most stores map that day to) */
async function sdlLabeller(ctx) {
  if (ctx.period !== PV.PERIODS.date) return p => sdlPeriodLabel(ctx.period, p);
  const ly = new Map((await sf.query(PV.pivotDayLyspSql(ctx))).map(r => [String(r.P), r.L]));
  return p => (ly.get(String(p)) ? `${PV.dayLabelOf(p)} · LYSP ${PV.dayLabelOf(ly.get(String(p)))}` : PV.dayLabelOf(p));
}

router.get('/pivot', requirePermission(PERM), asyncHandler(async (req, res) => {
  const ctx = sdlCtx(req.query);
  const periods = await sdlPeriods(ctx);
  const built = PV.buildPivotLongSql(req.query, { ...ctx, periods });
  if (built.error) return res.status(400).json({ error: built.error });
  const wantTotals = req.query.with_totals === '1';
  const [keyRows, totalsLong] = await Promise.all([
    sf.query(built.keysSql, {}, { timeout: 600 }),
    wantTotals ? sf.query(built.totalsSql, {}, { timeout: 600 }) : Promise.resolve([]),
  ]);
  const cellRows = keyRows.length ? await sf.query(built.cellsSql, {}, { timeout: 600 }) : [];
  const label = await sdlLabeller(ctx);
  res.json({
    rows: PV.foldPivotRows(keyRows, cellRows, { ...built, periods }),
    periods: periods.map(p => ({ num: String(p), label: label(p) })),
    totals: wantTotals ? PV.foldPivotTotals(totalsLong, { ...built, periods }) : null,
    total_rows: Number(keyRows[0]?._TOTAL_ROWS ?? keyRows.length),
    limit: built.limit, page: Math.floor(built.offset / built.limit) + 1,
  });
}));

/* the header filter lists: one dimension's values under the other filters */
router.get('/pivot-values', requirePermission(PERM), asyncHandler(async (req, res) => {
  const col = String(req.query.col || '').toUpperCase();
  if (!SDL_DIM_CFG[col]) return res.json([]);
  const rows = await sf.query(`SELECT DISTINCT TO_VARCHAR(${SDL_DIM_CFG[col].expr}) AS V FROM ${T_LIVE} r
      WHERE ${sdlScope(req.query)} ORDER BY 1 LIMIT 5000`);
  res.json(rows.map(r => r.V).filter(v => v != null));
}));

/* .xlsx / .csv of the whole pivot (every row), the Day Wise Plan Live writers */
const sdlPivotExport = csv => asyncHandler(async (req, res) => {
  const ctx = sdlCtx(req.query);
  const periods = await sdlPeriods(ctx);
  const built = PV.buildPivotPageSql(req.query, { ...ctx, periods, cellCap: PV.PIVOT_EXPORT_CELL_CAP, round: true });
  if (built.error) return res.status(built.cells ? 413 : 400).json({ error: built.error, hint: built.hint });
  const { streamPivotExport, streamPivotCsv } = require('./salePlan').pivotStreams;
  await (csv ? streamPivotCsv : streamPivotExport)(res, {
    sql: built.allSql, dimKeys: built.dimKeys, metricKeys: built.metricKeys, periods, period: ctx.period,
    labelOf: k => SDL_LABEL[k] || k, periodLabel: await sdlLabeller(ctx),
    sheetName: 'Pivot', filename: csv ? 'StoreDayWisePivot.csv' : 'StoreDayWisePivot.xlsx',
  });
});
router.get('/pivot-export', requirePermission(PERM), sdlPivotExport(false));
router.get('/pivot-export-csv', requirePermission(PERM), sdlPivotExport(true));

module.exports = router;
module.exports._test = { buildSelect, ensureCols, COLS, where, orderBy, shown, filterKey, SUBTOTAL_SQL, subtotalRow, runSync, SIGNATURE_SQL, sdlCtx, sdlPeriods, sdlScope, SDL_DIM_CFG };
