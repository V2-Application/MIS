'use strict';
/* autoSaleGen/query.js — read-side SQL for the O1 plan grid, summary and Live.
   Same request shape as Auto Sale New's grid (filters = JSON {col: [values]},
   page / limit / sort / dir) so the pages can share the DataTable wiring. */

const { PLAN_COLS } = require('./sql');

const esc = (s, len = 400) => String(s).slice(0, len).replace(/\\/g, '\\\\').replace(/'/g, "''");
const qid = name => `"${String(name).replace(/"/g, '""')}"`;

const GRID_COLS = PLAN_COLS.map(c => c[0]).filter(c => c !== 'RUN_ID');
const GRID_NUM = new Set(PLAN_COLS.filter(c => /^(NUMBER|FLOAT)/.test(c[1])).map(c => c[0]));
/* AUTO_SALE_REM_QTY is M0 only: empty on the other months, not 0 */
const KEEP_NULL = new Set(['AUTO_SALE_REM_QTY']);
const gridExpr = c => (GRID_NUM.has(c) && !KEEP_NULL.has(c) ? `COALESCE(${qid(c)}, 0)` : qid(c));
const filterKey = c => (GRID_NUM.has(c) ? `TO_VARCHAR(${gridExpr(c)}::FLOAT)` : `TO_VARCHAR(${qid(c)})`);
const SUMMARY_BY = ['ST_CD', 'MAJ_CAT', 'DIV', 'SEG'];

function gridWhere(q) {
  const runId = Number(q.runId);
  if (!Number.isFinite(runId)) throw Object.assign(new Error('runId is required.'), { status: 400 });
  const parts = [`RUN_ID = ${runId}`];
  if (Array.isArray(q.livePairs) && q.livePairs.length) {
    parts[0] = `(${q.livePairs.map(([r, m]) => `(RUN_ID = ${Number(r)} AND MONTH_YEAR = '${esc(m, 20)}')`).join(' OR ')})`;
  } else if (q.month) parts.push(`MONTH_YEAR = '${esc(String(q.month).toUpperCase(), 20)}'`);
  const s = String(q.search || '').trim();
  if (s) {
    const like = `'%${esc(s, 100)}%'`;
    parts.push(`(ST_CD ILIKE ${like} OR MAJ_CAT ILIKE ${like} OR TO_VARCHAR(GEN_ART_NUMBER) ILIKE ${like} OR COLOR ILIKE ${like})`);
  }
  let f = {};
  try { f = q.filters ? (typeof q.filters === 'string' ? JSON.parse(q.filters) : q.filters) : {}; } catch { f = {}; }
  for (const [col, vals] of Object.entries(f || {})) {
    if (!GRID_COLS.includes(col) || !Array.isArray(vals) || !vals.length) continue;
    const names = vals.filter(v => v !== '' && v != null).map(v => `'${esc(v)}'`);
    const or = [];
    if (names.length) or.push(`${filterKey(col)} IN (${names.join(', ')})`);
    if (vals.some(v => v === '' || v == null)) or.push(`${gridExpr(col)} IS NULL`);
    if (or.length) parts.push(`(${or.join(' OR ')})`);
  }
  return `WHERE ${parts.join(' AND ')}`;
}

function gridQuery(q) {
  const where = gridWhere(q);
  const all = q.all === 'true' || q.all === true;
  const limit = all ? 5000000 : Math.min(5000, Math.max(1, parseInt(q.limit, 10) || 100));
  const page = all ? 1 : Math.max(1, parseInt(q.page, 10) || 1);
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const sort = GRID_COLS.includes(q.sort) ? `${gridExpr(q.sort)} ${dir} NULLS LAST` : 'ST_CD, GEN_ART_NUMBER, COLOR, MONTH_NO';
  return {
    sql: `SELECT ${GRID_COLS.map(c => `${gridExpr(c)} AS ${qid(c)}`).join(', ')} FROM ${q.table} ${where}
          ORDER BY ${sort} LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
    countSql: `SELECT COUNT(*) AS N, SUM(AUTO_SALE_QTY) AS AUTO_SALE_QTY, SUM(AUTO_SALE_REM_QTY) AS AUTO_SALE_REM_QTY,
                      SUM(DISP_QTY) AS DISP_QTY, SUM(AUTO_SALE_QTY * COALESCE(MRP, 0)) AS AUTO_SALE_V
               FROM ${q.table} ${where}`,
    page, limit,
  };
}

function distinctQuery(q) {
  if (!GRID_COLS.includes(q.col)) return null;
  const where = gridWhere({ ...q, filters: null, search: null });
  const s = String(q.search || '').trim();
  return `SELECT X AS V FROM (SELECT DISTINCT ${filterKey(q.col)} AS X FROM ${q.table} ${where}
          ${s ? `AND ${filterKey(q.col)} ILIKE '%${esc(s, 100)}%'` : ''}) ORDER BY X NULLS FIRST LIMIT 1000`;
}

/** O3 — totals by store / major category / division / segment per month (qty '000, value lakhs). */
function summaryQuery({ table, runId, by }) {
  if (!SUMMARY_BY.includes(by)) throw Object.assign(new Error(`by must be one of ${SUMMARY_BY.join(', ')}.`), { status: 400 });
  const where = gridWhere({ runId });
  const col = by === 'DIV' ? '"DIV"' : by;
  return `SELECT ${col} AS GRP, MONTH_NO, MONTH_YEAR,
        SUM(AUTO_SALE_QTY) / 1000 AS AUTO_SALE_QTY_K,
        SUM(AUTO_SALE_QTY * COALESCE(MRP, 0)) / 100000 AS AUTO_SALE_V_L,
        SUM(DISP_QTY) / 1000 AS DISP_QTY_K,
        SUM(IFF(MONTH_NO = 0, STORE_STK_QTY, 0)) / 1000 AS STK_QTY_K
      FROM ${table} ${where}
      GROUP BY ${col}, MONTH_NO, MONTH_YEAR
      ORDER BY GRP, MONTH_NO`;
}

const csvCell = v => {
  if (v == null) return '';
  const s = v instanceof Date ? v.toISOString().slice(0, 10) : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** sf.stream onRow for a CSV response: waits for 'drain' when the socket buffer is
    full (sf.stream pauses on a returned promise), and rejects once the client is gone
    so the Snowflake stream stops instead of running to the end. */
function csvRowWriter(req, res, cols) {
  let closed = false;
  req.on('close', () => { closed = true; });
  return row => {
    if (closed) return Promise.reject(new Error('client closed the export'));
    const ok = res.write(`${cols.map(c => csvCell(row[c])).join(',')}\n`);
    if (ok) return undefined;
    return new Promise(resolve => res.once('drain', resolve));
  };
}

module.exports = { GRID_COLS, SUMMARY_BY, gridWhere, gridQuery, distinctQuery, summaryQuery, esc, csvCell, csvRowWriter };
