/* Auto Sale Plan (Ajay) › MAJ › ST TRF IN / PURCHASE (19-Nov-2026): the readers behind the Transfer In &
   Purchase Plan "Saved Plans" UI (Detail grid with Σ Subtotal, Pivot with months across the top, Excel of
   either), over ONE Ajay run.
     side 'trf' = the run's Transfer In columns, store × MAJ CAT × month (AKS_GOLD.AUTO_SALE_AJAY_PLAN)
     side 'pur' = the run's purchase plan, RDC × MAJ CAT × month, in thousands (AUTO_SALE_AJAY_PURCHASE)
   Same query contract as transferInMonth.js /output, /output-distinct, /output-pivot(-export):
   monthIds (YYYYMM csv), colFilters ({COL: [values]} | {COL: 'text'}), sortBy / sortDir, page / pageSize,
   groupCols / measures. Ajay-only: nothing shared reads this file. */
const sf = require('../../db/snowflake');

const G = sf.SCHEMA.GOLD;
const SLV = sf.SCHEMA.SILVER;
const T_OUT = `${G}.AUTO_SALE_AJAY_PLAN`;
const T_PUR = `${G}.AUTO_SALE_AJAY_PURCHASE`;
const qid = c => `"${String(c).replace(/"/g, '""')}"`;
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const monthLabel = mid => `${MON[(mid % 100) - 1] || mid % 100}-${Math.floor(mid / 100)}`;

/* [key, label, kind]  kind: 'd' dimension, 's' sum, 'a' average */
const TRF = [
  ['ST_CD', 'STORE', 'd'], ['ST_NM', 'STORE NAME', 'd'], ['OP_DATE', 'OPENING DATE', 'd'], ['STAT', 'STATUS', 'd'],
  ['RDC_CD', 'RDC', 'd'], ['RDC_NM', 'RDC NAME', 'd'], ['SEG', 'SEG', 'd'], ['DIV', 'DIV', 'd'], ['SUB_DIV', 'SUB DIV', 'd'],
  ['MAJ_CAT', 'CATEGORY', 'd'], ['SSN', 'SSN', 'd'], ['MONTH_ID', 'MONTH ID', 'd'], ['MONTH_YEAR', 'MONTH', 'd'],
  ['SALE_Q_RXL_CAP', 'AUTO-SALE QTY (TTL)', 's'],
  ['BGT_DISP_CL', 'BGT DISP CL', 's'], ['CM1_DAYS', 'CM+1 DAYS', 'a'], ['CM2_DAYS', 'CM+2 DAYS', 'a'],
  ['COVER_SALE_QTY', 'COVER SALE', 's'], ['MBQ', 'BGT ST CL MBQ', 's'], ['OP_STOCK', 'OP ST-STK', 's'],
  ['NT_ACT_QTY', 'NT ACT', 's'], ['NET_BGT_CF', 'NET OP ST-STK', 's'], ['CM_SALE', 'CM SALE', 's'],
  ['CM1_SALE', 'CM+1 SALE', 's'], ['CM2_SALE', 'CM+2 SALE', 's'], ['TRF_IN_QTY', 'TRF IN REQ', 's'],
  ['DC_MBQ', 'DC MBQ', 's'], ['BGT_CL_STOCK', 'BGT CL ST-STK', 's'], ['BGT_NT_ACT', 'NT-ACT STK', 's'],
  ['NET_CL_STOCK', 'NET CL ST-STK', 's'], ['EXCESS', 'ST-EXCESS', 's'], ['SHORT', 'ST-SHORT', 's'],
];
const PUR = [
  ['RDC_CD', 'RDC-CD', 'd'], ['RDC_NM', 'RDC-NM', 'd'], ['SEG', 'SEG', 'd'], ['DIV', 'DIV', 'd'], ['SUB_DIV', 'SUB DIV', 'd'],
  ['MAJ_CAT', 'CATEGORY', 'd'], ['SSN', 'SSN', 'd'], ['MONTH_ID', 'MONTH ID', 'd'], ['MONTH_YEAR', 'MONTH', 'd'],
  ['DC_STK_Q', 'DC STOCK', 's'], ['GRT_STK_Q', 'GRT STOCK', 's'], ['S_GRT_STK_Q', 'ST TO DC GRT', 's'],
  ['BIN_CAP_DC_TEAM', 'BIN CAP DC TEAM', 'a'], ['BIN_CAP', 'BIN CAP', 'a'], ['BGT_DISP_CL_Q', 'BGT DISP CL', 's'],
  ['CM_SALE_Q', 'CM SALE', 's'], ['CM1_SALE_Q', 'CM+1 SALE', 's'], ['CM2_SALE_Q', 'CM+2 SALE', 's'], ['CM3_SALE_Q', 'CM+3 SALE', 's'],
  ['BGT_ST_OP_MBQ', 'BGT ST OP MBQ', 's'], ['NET_ST_OP_STK_Q', 'NET ST OP STK', 's'], ['BGT_DC_OP_STK_Q', 'DC OP STK', 's'],
  ['NT_ACT_Q', 'NT ACT (DC)', 's'], ['BGT_CF_STK_Q', 'NET DC OP STK', 's'], ['TTL_GRT_STK_Q', 'TTL GRT STK', 's'],
  ['OP_GRT_STK_Q', 'OP GRT STK', 's'], ['NT_ACT_STK', 'NT ACT STK', 's'], ['GRT_CONS_PCT', 'GRT CONS %', 'a'],
  ['GRT_CONS_Q', 'GRT CONS', 's'], ['PP_NET_BGT_CF_STK_Q', 'TTL DC OP STK', 's'], ['CM_TRF_OUT_Q', 'CM TRF OUT', 's'],
  ['CM+1_TRF_OUT_Q', 'CM+1 TRF OUT', 's'], ['TTL_TRF_OUT_Q', 'TTL TRF OUT', 's'], ['BGT_ST_CL_MBQ', 'BGT ST CL MBQ', 's'],
  ['NET_BGT_ST_CL_STK_Q', 'NET CL ST-STK', 's'], ['NET_SSNL_CL_STK_Q', 'NET SSNL CL STK', 's'], ['BGT_DC_MBQ', 'DC MBQ SALE', 's'],
  ['BGT_DC_CL_MBQ', 'DC CL MBQ', 's'], ['BGT_DC_CL_STK_Q', 'DC CL STOCK', 's'], ['BGT_PUR_Q_INIT', 'BGT PUR INIT', 's'],
  ['POS_PO_RAISED', 'POS PO', 's'], ['NEG_PO_RAISED', 'NEG PO', 's'], ['BGT_CO_CL_STK_Q', 'CO CL STOCK', 's'],
  ['DC_STK_EXCESS_Q', 'DC EXCESS', 's'], ['DC_STK_SHORT_Q', 'DC SHORT', 's'], ['ST_STK_EXCESS_Q', 'ST-EXCESS', 's'],
  ['ST_STK_SHORT_Q', 'ST-SHORT', 's'], ['SUMMER_GRT_Q', 'ST TO DC GRT (SUMMER)', 's'], ['CO_STK_EXCESS_Q', 'CO EXCESS', 's'],
  ['CO_STK_SHORT_Q', 'CO SHORT', 's'], ['DEL_PEND_Q', 'DEL PEND', 's'], ['GRT_BIN_REQ', 'GRT BIN REQ', 's'],
];
/* grid ({ label }, Ajay grid levels 20-Nov-2026): one more dimension GRID_VALUE (e.g. SIZE) after CATEGORY, read
   from the grid level's own plan / purchase tables (autoSaleAjayGrid.js) */
function makeSides({ out = T_OUT, pur = T_PUR, grid = null, file = 'AUTO_SALE_AJAY' } = {}) {
  const gd = grid ? [['GRID_VALUE', String(grid.label || 'GRID VALUE').toUpperCase(), 'd']] : [];
  const withGrid = cols => cols.flatMap(c => (c[0] === 'MAJ_CAT' ? [c, ...gd] : [c]));
  const tc = withGrid(TRF);
  const pc = withGrid(PUR);
  const ord = grid ? ', "GRID_VALUE"' : '';
  const sides = {
    trf: {
      cols: tc, file: `${file}_ST_TRF_IN`, order: `"ST_CD", "MAJ_CAT"${ord}, "MONTH_ID"`,
      src: runId => `(SELECT a."ST_CD", a."ST_NM", TO_VARCHAR(s."OP_DATE", 'DD-Mon-YYYY') AS "OP_DATE", a."STAT", s."RDC_CD", s."RDC_NM",
          a."SEG", a."DIV", a."SUB_DIV", a."MAJ_CAT",${grid ? ' a."GRID_VALUE",' : ''} a."SSN", YEAR(a."MONTH_DATE") * 100 + MONTH(a."MONTH_DATE") AS "MONTH_ID", a."MONTH_YEAR",
          ${TRF.filter(c => c[2] !== 'd').map(c => `a.${qid(c[0])}`).join(', ')}
        FROM ${out} a LEFT JOIN ${SLV}.SLV_TRF_STORE_MASTER s ON s."ST_CD" = a."ST_CD"
        WHERE a."RUN_ID" = ${Number(runId)})`,
    },
    pur: {
      cols: pc, file: `${file}_PURCHASE`, order: `"RDC_CD", "MAJ_CAT"${ord}, "MONTH_ID"`,
      /* GRT CONS % as a percent (0.6305 -> 63.05) everywhere: grid, filters, pivot, Excel (user, 19-Nov-2026) */
      src: runId => `(SELECT ${pc.map(c => (c[0] === 'CM+1_TRF_OUT_Q' ? `p."CM1_TRF_OUT_Q" AS ${qid(c[0])}`
        : c[0] === 'GRT_CONS_PCT' ? `p."GRT_CONS_PCT" * 100 AS "GRT_CONS_PCT"` : `p.${qid(c[0])}`)).join(', ')}
        FROM ${pur} p WHERE p."RUN_ID" = ${Number(runId)})`,
    },
  };
  for (const x of Object.values(sides)) {
    x.keys = new Set(x.cols.map(c => c[0]));
    x.kind = Object.fromEntries(x.cols.map(c => [c[0], c[2]]));
    x.label = Object.fromEntries(x.cols.map(c => [c[0], c[1]]));
    x.nums = x.cols.filter(c => c[2] !== 'd').map(c => c[0]);
  }
  return sides;
}
const SIDES = makeSides();

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
function side(req, sides = SIDES) {
  const S = sides[req.params.side];
  if (!S) throw bad('side must be trf or pur');
  const runId = Number(req.query.runId);
  if (!Number.isFinite(runId) || runId <= 0) throw bad('runId is required');
  return { S, runId };
}
const monthIds = q => [...new Set(String(q.monthIds || '').split(',').map(s => parseInt(s, 10))
  .filter(n => n >= 190001 && n <= 299912 && n % 100 >= 1 && n % 100 <= 12))].sort((a, b) => a - b);

/* WHERE: the months, then each column filter (a list = IN, a text = contains), never on an unknown column */
function where(S, q, binds, { skip = null } = {}) {
  const w = [];
  const ms = monthIds(q);
  if (ms.length) w.push(`"MONTH_ID" IN (${ms.join(', ')})`);
  let cf = {};
  try { cf = q.colFilters ? JSON.parse(q.colFilters) : {}; } catch { cf = {}; }
  let i = 0;
  for (const [col, val] of Object.entries(cf || {})) {
    if (!S.keys.has(col) || col === skip) continue;
    if (Array.isArray(val)) {
      const vals = val.filter(v => v != null).map(String);
      if (!vals.length) continue;
      const blank = vals.includes('');
      const named = vals.filter(v => v !== '').map(v => { const p = `cf${i++}`; binds[p] = v; return `@${p}`; });
      const parts = [];
      if (named.length) parts.push(`${shown(S, col)}::VARCHAR IN (${named.join(', ')})`);
      if (blank) parts.push(`${qid(col)} IS NULL`);
      w.push(`(${parts.join(' OR ')})`);
    } else if (val != null && String(val) !== '') {
      const p = `cf${i++}`; binds[p] = `%${String(val)}%`;
      w.push(`${shown(S, col)}::VARCHAR ILIKE @${p}`);
    }
  }
  return w.length ? `WHERE ${w.join(' AND ')}` : '';
}
const agg = (S, c, expr = qid(c)) => (S.kind[c] === 'a' ? `AVG(${expr})` : `SUM(${expr})`);
/* every number on screen / in Excel at 2 decimals (user, 19-Nov-2026); sums are taken on the full values,
   then rounded, and a numeric column is filtered / listed on its rounded value */
const r2 = v => (v == null ? v : Math.round(Number(v) * 100) / 100);
const shown = (S, c) => (S.kind[c] && S.kind[c] !== 'd' ? `ROUND(${qid(c)}, 2)` : qid(c));

/* GET rows: one page + the Σ Subtotal over every matching row */
async function rows(req, res, sides) {
  const { S, runId } = side(req, sides);
  const q = req.query;
  const binds = {};
  const W = where(S, q, binds);
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const size = Math.min(1000, Math.max(1, parseInt(q.pageSize, 10) || 100));
  const sort = S.keys.has(q.sortBy) ? `${qid(q.sortBy)} ${String(q.sortDir).toLowerCase() === 'desc' ? 'DESC' : 'ASC'} NULLS LAST, ${S.order}` : S.order;
  const T = S.src(runId);
  const [data, tot] = await Promise.all([
    sf.query(`SELECT COUNT(*) OVER () AS "_N", * FROM ${T} ${W} ORDER BY ${sort} LIMIT ${size} OFFSET ${(page - 1) * size}`, binds),
    sf.query(`SELECT ${S.nums.map(c => `${agg(S, c)} AS ${qid(c)}`).join(', ')} FROM ${T} ${W}`, binds),
  ]);
  const total = data.length ? Number(data[0]._N) : 0;
  res.json({
    rows: data.map(r => { const o = { ...r }; delete o._N; for (const c of S.nums) o[c] = r2(o[c]); return o; }),
    total, page, pageSize: size,
    columns: S.cols.map(([key, label, kind]) => ({ key, label, kind })),
    totals: tot[0] ? Object.fromEntries(Object.entries(tot[0]).map(([k, v]) => [k, r2(v)])) : null,
  });
}

/* GET distinct: a column's values under the other filters (not its own) */
async function distinct(req, res, sides) {
  const { S, runId } = side(req, sides);
  const col = String(req.query.col || '');
  if (!S.keys.has(col)) return res.json({ values: [] });
  const binds = {};
  const W = where(S, req.query, binds, { skip: col });
  const r = await sf.query(`SELECT DISTINCT ${shown(S, col)} AS "V" FROM ${S.src(runId)} ${W} ORDER BY 1 NULLS FIRST LIMIT 5000`, binds);
  res.json({ values: r.map(x => (x.V == null ? '' : x.V)) });
}

/* the pivot: rows = groupCols, columns = month x measure ("M<YYYYMM>__<COL>") then TOTAL__<COL> */
function pivotSql(req, sides) {
  const { S, runId } = side(req, sides);
  const q = req.query;
  const dims = [...new Set(String(q.groupCols || '').split(',').map(s => s.trim()).filter(Boolean))].filter(c => c !== 'MONTH_ID' && c !== 'MONTH_YEAR');
  const mets = [...new Set(String(q.measures || '').split(',').map(s => s.trim()).filter(Boolean))];
  if (!dims.length || dims.some(c => S.kind[c] !== 'd')) throw bad('Pick at least one row column (a dimension).');
  if (!mets.length || mets.some(c => !S.kind[c] || S.kind[c] === 'd')) throw bad('Pick at least one value.');
  const months = monthIds(q);
  if (!months.length) throw bad('Pick at least one month.');
  const binds = {};
  const W = where(S, q, binds);
  const cells = [
    ...months.flatMap(mid => mets.map(m => `ROUND(${agg(S, m, `IFF("MONTH_ID" = ${mid}, ${qid(m)}, NULL)`)}, 2) AS ${qid(`M${mid}__${m}`)}`)),
    ...mets.map(m => `ROUND(${agg(S, m)}, 2) AS ${qid(`TOTAL__${m}`)}`),
  ];
  const keys = new Set([...months.map(m => `M${m}`), 'TOTAL'].flatMap(p => mets.map(m => `${p}__${m}`)));
  const dir = String(q.sortDir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const tie = dims.map(c => `${qid(c)} ASC`);
  const order = (dims.includes(q.sortBy) || keys.has(q.sortBy)) ? [`${qid(q.sortBy)} ${dir} NULLS LAST`, ...tie].join(', ') : tie.join(', ');
  const T = S.src(runId);
  const body = `SELECT ${[...dims.map(qid), ...cells].join(', ')} FROM ${T} ${W} GROUP BY ${dims.map(qid).join(', ')} ORDER BY ${order}`;
  return {
    S, dims, mets, months, binds, body,
    totals: `SELECT ${cells.join(', ')} FROM ${T} ${W}`,
    periods: [...months.map(m => `M${m}`), 'TOTAL'],
    labels: new Map([...months.map(m => [`M${m}`, monthLabel(m)]), ['TOTAL', 'Total']]),
  };
}

async function pivot(req, res, sides) {
  const p = pivotSql(req, sides);
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const size = Math.min(5000, Math.max(1, parseInt(req.query.pageSize, 10) || 100));
  const [data, tot] = await Promise.all([
    sf.query(`${p.body.replace(/^SELECT /, 'SELECT COUNT(*) OVER () AS "_N", ')} LIMIT ${size} OFFSET ${(page - 1) * size}`, p.binds),
    sf.query(p.totals, p.binds),
  ]);
  res.json({
    rows: data.map(r => { const o = { ...r }; delete o._N; return o; }),
    total: data.length ? Number(data[0]._N) : 0, page, pageSize: size,
    totals: tot[0] || null, dims: p.dims, measures: p.mets,
    months: p.months.map(m => ({ key: `M${m}`, monthId: m, label: monthLabel(m) })),
    aggs: Object.fromEntries(p.mets.map(m => [m, p.S.kind[m] === 'a' ? 'avg' : 'sum'])),
  });
}

async function pivotExport(req, res, sides) {
  const p = pivotSql(req, sides);
  const { streamPivotXlsx } = require('../../utils/streamPivotXlsx');
  await streamPivotXlsx(res, {
    sql: p.body, binds: p.binds, dimKeys: p.dims, metricKeys: p.mets, periods: p.periods,
    periodLabel: k => p.labels.get(k) || k, labelOf: k => p.S.label[k] || k, sheetName: 'Pivot',
    filename: `${p.S.file}_PIVOT_${p.dims.join('-')}_${Number(req.query.runId)}.xlsx`,
    totalOf: (m, _i, sum) => (p.S.kind[m] === 'a' ? null : sum),
  });
}

/* Excel · Detail: the grid's rows, column order (cols=) and sort, every row */
async function exportXlsx(req, res, sides) {
  const { S, runId } = side(req, sides);
  const q = req.query;
  const binds = {};
  const W = where(S, q, binds);
  const asked = String(q.cols || '').split(',').filter(c => S.keys.has(c));
  const cols = asked.length ? asked : S.cols.map(c => c[0]);
  const sort = S.keys.has(q.sortBy) ? `${qid(q.sortBy)} ${String(q.sortDir).toLowerCase() === 'desc' ? 'DESC' : 'ASC'} NULLS LAST, ${S.order}` : S.order;
  const { streamTableXlsx } = require('../../utils/streamTableXlsx');
  try {
    await streamTableXlsx(res, {
      sql: `SELECT ${cols.map(c => `${shown(S, c)} AS ${qid(c)}`).join(', ')} FROM ${S.src(runId)} ${W} ORDER BY ${sort}`, binds,
      headers: cols.map(c => S.label[c] || c), mapRow: r => cols.map(c => r[c]),
      sheetName: S.file.slice(0, 31), filename: `${S.file}_${runId}.xlsx`, streamOpts: { timeout: 3600 },
    });
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
}

/* route wrapper: errors with a status go back as { error } */
const wrap = (fn, sides = SIDES) => async (req, res) => {
  try { await fn(req, res, sides); } catch (e) { if (!res.headersSent) res.status(e.status || 500).json({ error: e.message }); }
};
/* the five readers over a set of sides (the MAJ CAT set below; a grid level builds its own with makeReaders) */
const makeReaders = (opts) => {
  const sides = opts ? makeSides(opts) : SIDES;
  return { SIDES: sides, rows: wrap(rows, sides), distinct: wrap(distinct, sides), pivot: wrap(pivot, sides),
    pivotExport: wrap(pivotExport, sides), exportXlsx: wrap(exportXlsx, sides) };
};

module.exports = { ...makeReaders(), makeReaders };
