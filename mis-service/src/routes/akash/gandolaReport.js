'use strict';
/* ============================================================================
   gandolaReport.js — Space Plan > Gandola Report, on the SP Live table
   ----------------------------------------------------------------------------
   The D-Monthly Report page (pages/DReport.jsx) with variant 'splive', reading
   AKS_GOLD.GLD_SP_LIVE (db-scripts/508: the accepted Space Plan, one copy per
   month-year). These five routes answer the same request / response shapes as
   the sf-monthly report routes that page already speaks, so the page is reused
   unchanged apart from its variant switch:

     GET  /gandola-report/params        FY + months (only those with a live plan),
                                        RDC / state / status / store / category /
                                        segment / division / sub-division options
     POST /gandola-report/result        { fy, months, rdcs, filters, limit }
                                        -> { columns, rows (arrays), total, shown }
     GET  /gandola-report/split-levels  the Level dropdown
     POST /gandola-report/export-plan   one part per Level value (x month when split)
     POST /gandola-report/part-csv      one part — or, with no level, everything — as CSV

   FY is the fiscal year (APR-MAR) of the live MONTH_ID: OCT-26 is 2026-2027.
   RDC comes from AKS_SILVER.SLV_MIS_STORE_MASTER (every live store is in it);
   the rest of the filters are the plan's own columns. There is no CLUSTER on a
   Space Plan row, so the cluster filter is not offered.

   COLUMNS. PLAN_MONTH, RDC_CD, RDC_NM, then each selected month's own banded
   layout (REF bands by position, see spLive.js), then the LIVE band and the
   REF_n_LABEL columns that name what each REF-n band holds in that month.
   ============================================================================ */

const express = require('express');
const sf = require('../../db/snowflake');
const spLive = require('../../db/spLive');
const { requireAuth } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');

const router = express.Router();
router.use(requireAuth);
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const PERM = 'aks_sp_saved:view';

const LIVE = spLive.LIVE;
const STORE = `${sf.SCHEMA.SILVER}.SLV_MIS_STORE_MASTER`;
const FY_MONTHS = ['APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC', 'JAN', 'FEB', 'MAR'];
// Rows on screen. ~170 columns a row, so the cap is lower than D-Monthly's 100,000;
// the exports stream every row.
const ROW_CAP = 30000;

/* MONTH_ID 202610 <-> FY '2026-2027' + 'OCT'. */
const fyOf = (monthId) => {
  const y = Math.floor(monthId / 100), m = monthId % 100;
  return m >= 4 ? `${y}-${y + 1}` : `${y - 1}-${y}`;
};
const monthIdOf = (fy, mon) => {
  const f = /^(\d{4})-(\d{4})$/.exec(String(fy || '').trim());
  const i = FY_MONTHS.indexOf(String(mon || '').trim().toUpperCase());
  if (!f || i < 0) return null;
  const y = i <= 8 ? Number(f[1]) : Number(f[2]);   // APR..DEC in the first year, JAN..MAR in the second
  const calMonth = i <= 8 ? i + 4 : i - 8;
  return y * 100 + calMonth;
};

/* Level dropdown: key = the column a part is split on. */
const LEVELS = [
  { key: 'RDC_CD',  label: 'RDC',          group: 'Store Master', expr: 'm.RDC_CD' },
  { key: 'STATE',   label: 'State',        group: 'Store Master', expr: 'l.STATE' },
  { key: 'ST_CD',   label: 'Store',        group: 'Store Master', expr: 'l.ST_CD' },
  { key: 'FL',      label: 'Floor',        group: 'Store Master', expr: 'l.FL' },
  { key: 'SEG',     label: 'Segment',      group: 'Product Master', expr: 'l.SEG' },
  { key: 'DIV',     label: 'Division',     group: 'Product Master', expr: 'l.DIV' },
  { key: 'SUB_DIV', label: 'Sub Division', group: 'Product Master', expr: 'l.SUB_DIV' },
  { key: 'MAJ_CAT', label: 'Category',     group: 'Product Master', expr: 'l.MAJ_CAT' },
];
const levelOf = (key) => LEVELS.find(l => l.key === String(key || '').replace(/^[A-Z]:/, ''));

/* The WHERE for a request: months of the FY, then the optional filters. */
function scopeWhere(body) {
  const binds = {};
  const where = [];
  const ids = (Array.isArray(body.months) ? body.months : [])
    .map(m => monthIdOf(body.fy, m)).filter(Boolean);
  if (!ids.length) return null;
  where.push(`l.MONTH_ID IN (${ids.map(Number).join(', ')})`);
  const f = body.filters || {};
  const inList = (vals, expr, tag) => {
    const v = (Array.isArray(vals) ? vals : []).map(String).filter(Boolean);
    if (!v.length) return;
    where.push(`TRIM(${expr}) IN (${v.map((x, i) => { binds[`${tag}${i}`] = x; return `@${tag}${i}`; }).join(', ')})`);
  };
  inList(body.rdcs,     'm.RDC_CD',  'rd');
  inList(f.states,      'l.STATE',   'stt');
  inList(f.statuses,    'l.STAT',    'sts');
  inList(f.st_cds,      'l.ST_CD',   'sc');
  inList(f.maj_cats,    'l.MAJ_CAT', 'mc');
  inList(f.segs,        'l.SEG',     'sg');
  inList(f.divs,        'l.DIV',     'dv');
  inList(f.sub_divs,    'l.SUB_DIV', 'sd');
  return { where, binds, ids };
}

const FROM = `${LIVE} l LEFT JOIN ${STORE} m ON TRIM(m.ST_CD) = TRIM(l.ST_CD)`;

/* The report's column list for these months: keys, each month's layout in band order
   (first month first, later months only add what is new), the LIVE band, REF labels. */
async function reportColumns(ids) {
  const have = new Set((await sf.columnsOf(sf.SCHEMA.GOLD, spLive.LIVE_BARE)).map(c => String(c.COLUMN_NAME)));
  const out = ['PLAN_MONTH', 'RDC_CD', 'RDC_NM'];
  const groups = { PLAN_MONTH: 'Keys', RDC_CD: 'Keys', RDC_NM: 'Keys' };   // column -> its band family
  const bands = { ...groups };                                              // column -> its full band name
  const seen = new Set(out);
  const add = (c, band) => {
    if (seen.has(c) || !(have.has(c) || c === 'RDC_CD' || c === 'RDC_NM')) return;
    seen.add(c); out.push(c);
    bands[c] = band || 'Other';
    // REF bands carry the month in their label; the family is the position ("REF-1").
    groups[c] = /^REF-\d+/i.test(band || '') ? String(band).split(/\s+/)[0].toUpperCase() : (band || 'Other');
  };
  const months = [...new Set(ids)].sort((a, b) => a - b).map(id => `${FY_MONTHS[(id % 100 + 8) % 12]}-${String(Math.floor(id / 100) % 100).padStart(2, '0')}`);
  for (const m of months) {
    let layout = null;
    try { layout = await spLive.liveLayout(m); } catch (_) { layout = null; }
    for (const b of (layout || [])) for (const c of (b.cols || [])) add(String(c), b.band);
  }
  if (out.length <= 3) [...have].forEach(c => add(c, 'Other'));   // no layout at all: the table's own order
  for (const c of ['REF_1_LABEL', 'REF_2_LABEL', 'REF_3_LABEL', 'REF_4_LABEL']) add(c, 'LIVE');
  return { cols: out, groups, bands, months };
}

/* A part's Level value, as a WHERE on the live rows (Export CSV and the template parts). */
function addLevelWhere(scope, level, value) {
  const lv = level ? levelOf(level) : null;
  if (!lv || value == null) return;
  if (value === '(blank)') scope.where.push(`NULLIF(TRIM(${lv.expr}), '') IS NULL`);
  else { scope.where.push(`TRIM(${lv.expr}) = @lvv`); scope.binds.lvv = String(value); }
}
const selectOf = (cols) => cols.map(c => (c === 'RDC_CD' || c === 'RDC_NM') ? `m.${c}` : `l.${sf.q(c)}`).join(', ');

/* ── GET /gandola-report/params ─────────────────────────────────────────────── */
router.get('/gandola-report/params', requirePermission(PERM), asyncHandler(async (req, res) => {
  /* The two hierarchies as distinct ROWS, so the Dump Scheduler can cascade its filter boxes both
     ways. Same expressions as the flat lists, so the values match them. Non-fatal: without a tree
     the boxes are just uncascaded. */
  const treeOf = (sql, cols) => sf.query(sql)
    .then(rows => ({ cols: cols.map(c => c[0]), rows: rows.map(r => cols.map(c => r[c[1]] ?? null)) }))
    .catch(() => null);
  const [mths, rdcs, dims, stores, storeTree, productTree] = await Promise.all([
    sf.query(`SELECT DISTINCT MONTH_ID FROM ${LIVE} ORDER BY MONTH_ID`),
    sf.query(`SELECT TRIM(m.RDC_CD) AS CD, MAX(m.RDC_NM) AS NM
                FROM (SELECT DISTINCT ST_CD FROM ${LIVE}) l JOIN ${STORE} m ON TRIM(m.ST_CD) = TRIM(l.ST_CD)
               WHERE NULLIF(TRIM(m.RDC_CD), '') IS NOT NULL GROUP BY 1 ORDER BY 1`),
    sf.query(`SELECT ARRAY_AGG(DISTINCT STATE) WITHIN GROUP (ORDER BY STATE) AS STATES,
                     ARRAY_AGG(DISTINCT STAT) WITHIN GROUP (ORDER BY STAT) AS STATUSES,
                     ARRAY_AGG(DISTINCT MAJ_CAT) WITHIN GROUP (ORDER BY MAJ_CAT) AS CATS,
                     ARRAY_AGG(DISTINCT SEG) WITHIN GROUP (ORDER BY SEG) AS SEGS,
                     ARRAY_AGG(DISTINCT DIV) WITHIN GROUP (ORDER BY DIV) AS DIVS,
                     ARRAY_AGG(DISTINCT SUB_DIV) WITHIN GROUP (ORDER BY SUB_DIV) AS SUBDIVS
                FROM ${LIVE}`),
    sf.query(`SELECT TRIM(l.ST_CD) AS CD, MAX(COALESCE(m.ST_NM, l.ST_NM)) AS NM, MAX(l.STATE) AS STATE
                FROM ${LIVE} l LEFT JOIN ${STORE} m ON TRIM(m.ST_CD) = TRIM(l.ST_CD)
               GROUP BY 1 ORDER BY 1`),
    treeOf(`SELECT DISTINCT NULLIF(TRIM(m.RDC_CD), '') AS RDC, l.STATE AS STATE, l.STAT AS STAT,
                   TRIM(l.ST_CD) AS ST
              FROM ${LIVE} l LEFT JOIN ${STORE} m ON TRIM(m.ST_CD) = TRIM(l.ST_CD)`,
      [['rdcs', 'RDC'], ['states', 'STATE'], ['statuses', 'STAT'], ['st_cds', 'ST']]),
    treeOf(`SELECT DISTINCT SEG, DIV, SUB_DIV, MAJ_CAT FROM ${LIVE}`,
      [['segs', 'SEG'], ['divs', 'DIV'], ['sub_divs', 'SUB_DIV'], ['maj_cats', 'MAJ_CAT']]),
  ]);
  const monthsByFy = {};
  for (const r of mths) {
    const id = Number(r.MONTH_ID);
    const fy = fyOf(id);
    (monthsByFy[fy] = monthsByFy[fy] || []).push(FY_MONTHS[(id % 100 + 8) % 12]);
  }
  for (const fy of Object.keys(monthsByFy)) monthsByFy[fy] = FY_MONTHS.filter(m => monthsByFy[fy].includes(m));
  const arr = (v) => (typeof v === 'string' ? JSON.parse(v) : (v || [])).filter(x => x != null && x !== '');
  const d = dims[0] || {};
  res.json({
    fys: Object.keys(monthsByFy).sort().reverse(),
    months: FY_MONTHS.filter(m => Object.values(monthsByFy).some(l => l.includes(m))),
    months_by_fy: monthsByFy,
    rdcs: rdcs.map(r => ({ cd: r.CD, nm: r.NM })),
    states: arr(d.STATES), statuses: arr(d.STATUSES), clusters: [],
    categories: arr(d.CATS), segments: arr(d.SEGS), divisions: arr(d.DIVS), subDivisions: arr(d.SUBDIVS),
    stores: stores.map(s => ({ cd: s.CD, nm: s.NM, state: s.STATE })),
    storeTree, productTree,
  });
}));

/* ── POST /gandola-report/result ────────────────────────────────────────────── */
router.post('/gandola-report/result', requirePermission(PERM), asyncHandler(async (req, res) => {
  const b = req.body || {};
  const scope = scopeWhere(b);
  if (!scope) return res.status(400).json({ error: 'Pick an FY and at least one month that has a live plan' });
  const limit = Math.min(ROW_CAP, Math.max(1, parseInt(b.limit, 10) || ROW_CAP));
  const { cols, groups } = await reportColumns(scope.ids);
  const whereSql = scope.where.join(' AND ');
  const [total, rows] = await Promise.all([
    sf.scalar(`SELECT COUNT(*) FROM ${FROM} WHERE ${whereSql}`, scope.binds),
    sf.query(`SELECT ${selectOf(cols)} FROM ${FROM} WHERE ${whereSql}
              ORDER BY l.MONTH_ID, l.ST_CD, l.FL, l.DIV, l.SUB_DIV, l.MAJ_CAT LIMIT ${limit}`, scope.binds),
  ]);
  res.json({
    columns: cols, groups,
    rows: rows.map(r => cols.map(c => r[c] ?? null)),
    total: Number(total), shown: rows.length, cap: ROW_CAP,
    fy: b.fy, months: FY_MONTHS.filter(m => (b.months || []).includes(m)),
  });
}));

/* ── GET /gandola-report/split-levels ───────────────────────────────────────── */
router.get('/gandola-report/split-levels', requirePermission(PERM), (req, res) => {
  res.json({ levels: LEVELS.map(({ key, label, group }) => ({ key, label, group })), default: 'RDC_CD' });
});

/* ── POST /gandola-report/export-plan ───────────────────────────────────────────
   One part per value of the Level column; month-wise split makes it one per value
   per month. */
/* The parts of an export: one per value of the Level column (per month too when split). Shared by
   the page's Export CSV and the Dump Scheduler, so both cut the same files. */
async function exportParts(b, level, monthSplit) {
  const scope = scopeWhere(b);
  if (!scope) throw Object.assign(new Error('Pick an FY and at least one month that has a live plan'), { status: 400 });
  const lv = levelOf(level) || LEVELS[0];
  const rows = await sf.query(`
    SELECT TRIM(${lv.expr}) AS V, l.MONTH_ID AS MID, COUNT(*) AS N
      FROM ${FROM} WHERE ${scope.where.join(' AND ')}
     GROUP BY 1, 2 ORDER BY 1, 2`, scope.binds);
  const monOf = id => FY_MONTHS[(Number(id) % 100 + 8) % 12];
  const parts = [];
  const byVal = new Map();
  for (const r of rows) {
    const v = r.V == null || r.V === '' ? '(blank)' : String(r.V);
    if (!byVal.has(v)) byVal.set(v, []);
    byVal.get(v).push({ mon: monOf(r.MID), n: Number(r.N) });
  }
  const safe = s => String(s).replace(/[^0-9A-Za-z_-]+/g, '_');
  for (const [v, ms] of byVal) {
    if (monthSplit) {
      for (const m of ms) parts.push({ rdc: v, months: [m.mon], rows: m.n, token: `${lv.key}_${safe(v)}_${m.mon}` });
    } else {
      parts.push({ rdc: v, months: ms.map(m => m.mon), rows: ms.reduce((a, m) => a + m.n, 0), token: `${lv.key}_${safe(v)}` });
    }
  }
  return { level: lv.key, parts };
}

router.post('/gandola-report/export-plan', requirePermission(PERM), asyncHandler(async (req, res) => {
  const b = req.body || {};
  try { res.json(await exportParts(b, b.level, b.week_split)); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));

/* ── POST /gandola-report/part-csv ──────────────────────────────────────────────
   Streams CSV. `rdc` + `level` narrow to one part; without them it is the whole
   selection (Download All). `columns` picks a subset (Export cols). */
const csvCell = (v) => {
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 19).replace('T', ' ');
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
/* The raw CSV of a request (+ a Level part) into any writable — the HTTP response or a dump file.
   Returns the data-row count. */
async function streamCsv(b, out) {
  const scope = scopeWhere(b);
  if (!scope) throw Object.assign(new Error('Pick an FY and at least one month that has a live plan'), { status: 400 });
  addLevelWhere(scope, b.level, b.rdc);
  let { cols } = await reportColumns(scope.ids);
  if (Array.isArray(b.columns) && b.columns.length) {
    const want = new Set(b.columns.map(String));
    const sub = cols.filter(c => want.has(c));
    if (sub.length) cols = sub;
  }
  out.write(cols.map(csvCell).join(',') + '\n');
  let buf = [];
  const n = await sf.stream(
    `SELECT ${selectOf(cols)} FROM ${FROM} WHERE ${scope.where.join(' AND ')}
     ORDER BY l.MONTH_ID, l.ST_CD, l.FL, l.DIV, l.SUB_DIV, l.MAJ_CAT`, scope.binds,
    (r) => {
      buf.push(cols.map(c => csvCell(r[c])).join(','));
      if (buf.length >= 2000) {
        const ok = out.write(buf.join('\n') + '\n'); buf = [];
        if (!ok) return new Promise(resolve => out.once('drain', resolve));
      }
      return undefined;
    }, { timeout: 1800 });
  if (buf.length) out.write(buf.join('\n') + '\n');
  return n;
}
router.post('/gandola-report/part-csv', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const b = req.body || {};
  if (!scopeWhere(b)) return res.status(400).json({ error: 'Pick an FY and at least one month that has a live plan' });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  await streamCsv(b, res);
  res.end();
}));

/* ════════════════════════════════════════════════════════════════════════════
   WORKBOOK FORMATS — the D-Monthly Report's STOCK / SALE, an uploaded template
   (the MIS Reports flow), and the Space Plan banded layout.
   ----------------------------------------------------------------------------
   STOCK / SALE are Gandola Report's OWN copies of the client's MR-ST month sheets
   (utils/dReportClusterTemplate 'spl_stock' / 'spl_sale', duplicated from D-Monthly's
   'mth_stock' / 'mth_sale'), filled by the same builder D-Monthly uses. Most of
   their columns are D-Monthly measures SP Live does not carry, so each row is the
   SP Live row MERGED with the D-Monthly plan row of the same store x MAJ_CAT x
   month (both are one row per store x category a month): an SP Live value wins
   where both have the column, D-Monthly fills the rest, and a few keys fall back
   to SP Live equivalents (FLR <- FL, MONTH_STRT <- PLAN_DT, FY_YEAR, FY_MONTH) for
   a month D-Monthly has not run. D-Monthly is asked for exactly the stores of the
   part (its store master names RDCs differently) and only the columns needed.

   FORMAT is a template uploaded on this page — templates/SPLIVE/custom-format.xlsx
   + .meta.json (Raw row = the column-name row, Data row = first data row, 0 =
   append) — poured with the MIS machinery (routes/saleplan.js module.exports.tpl).
   Its headings may name any SP Live column or any D-Monthly report column. Every
   Format's template can be downloaded and replaced from the page (see TPL below).

   SP LAYOUT is the Space Plan's own banded sheet (band row + header row), every
   column from SP Live, written by the streaming writer the SP Saved export uses.
   ════════════════════════════════════════════════════════════════════════════ */
const fs = require('fs');
const os = require('os');
const path = require('path');
const ExcelJS = require('exceljs');
const tplLib = require('../../utils/dReportClusterTemplate');
const { createXlsxWriter } = require('../../utils/fastXlsxWriter');
const ML = () => process.env.ML_ENGINE_URL || 'http://localhost:8188';
const misTpl = () => require('../saleplan').tpl;   // lazy: saleplan.js is large and loaded by index.js anyway

/* GANDOLA REPORT's OWN TEMPLATE STORE — templates/SPLIVE, one file per Format, each with a
   .meta.json beside it (Raw row = the column-name row, Data row = the first data row):

     stock   GANDOLA-MR-ST-MTH-WISE-STOCK-N-GND-PLAN.xlsx   a DUPLICATE of D-Monthly's STOCK sheet
     sale    GANDOLA-MR-ST-SALE-STOCK-N-GND-PLAN.xlsx       a DUPLICATE of D-Monthly's SALE sheet
     format  custom-format.xlsx                             whatever is uploaded, poured MIS-style

   STOCK / SALE ship as copies and are built by the MR-ST builder under their own variant keys
   (spl_stock / spl_sale in utils/dReportClusterTemplate), so an upload here replaces Gandola
   Report's sheet and never D-Monthly's. Their Data row is the builder's PATTERN row (styles and
   drag formulas are copied down from it), so it cannot be 0; FORMAT's may be (0 = append). */
const TPL_DIR = path.join(__dirname, '..', '..', '..', 'templates', 'SPLIVE');
const TPL = {
  stock:  { file: tplLib.TEMPLATES.spl_stock, variant: 'spl_stock', stem: 'MR-ST-MTH-WISE-STOCK-N-GND-PLAN',
            label: 'STOCK', rows: { nameRow: 4, dataRow: 14 } },
  sale:   { file: tplLib.TEMPLATES.spl_sale, variant: 'spl_sale', stem: 'MR-ST-SALE-STOCK-N-GND-PLAN',
            label: 'SALE', rows: { nameRow: 4, dataRow: 14 } },
  format: { file: path.join(TPL_DIR, 'custom-format.xlsx'), stem: 'GANDOLA-REPORT-FORMAT',
            label: 'FORMAT', rows: { nameRow: 1, dataRow: 0 } },
};
const isMrst = (k) => k === 'stock' || k === 'sale';
const tplKindOf = (k) => (TPL[k] ? k : 'format');
// Labels the MR-ST builder resolves through its own ALIASES (DENSITY, MONTH_DATE, the SALE sheet's
// two-line REV ROUNDOFF heading), so the merged CSV carries them too.
const MRST_ALIAS_TARGETS = ['FINAL DENSITY', 'MONTH_STRT', 'REV NAT FIX ROUNDOFF'];
const PART_CAP = 300000;      // rows in one in-memory MR-ST part (D-Monthly's parts run ~1 lakh)
const FORMAT_CAP = 100000;    // rows an uploaded template is poured with (ExcelJS holds the sheet)

const monOfId = (id) => FY_MONTHS[(Number(id) % 100 + 8) % 12];
const ymd = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v);

function tplRows(kind) {
  const t = TPL[kind];
  try {
    const m = JSON.parse(fs.readFileSync(`${t.file}.meta.json`, 'utf8'));
    const okData = isMrst(kind) ? m.dataRow > m.nameRow : (m.dataRow === 0 || m.dataRow > m.nameRow);
    if (Number.isInteger(m.nameRow) && Number.isInteger(m.dataRow) && okData) return { nameRow: m.nameRow, dataRow: m.dataRow, meta: m };
  } catch (_) { /* defaults */ }
  return { ...t.rows, meta: {} };
}

/* The column names a template asks for, read from its Raw row. Re-read when the file changes. */
const _names = {};
async function templateNames(kind) {
  const t = TPL[kind];
  const { nameRow } = tplRows(kind);
  const key = `${fs.statSync(t.file).mtimeMs}:${nameRow}`;
  if (_names[kind] && _names[kind].key === key) return _names[kind].names;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(t.file);
  let names;
  if (isMrst(kind)) {
    // The MR-ST builder matches the trimmed cell text as written, so keep its case.
    const ws = wb.getWorksheet('02-ST-MJ') || wb.worksheets[0];
    names = [];
    ws.getRow(nameRow).eachCell({ includeEmpty: false }, (c) => {
      const n = c.value == null ? '' : String(c.value).trim();
      if (n && n !== 'DRAG' && !n.includes('\n') && !names.includes(n)) names.push(n);
    });
    MRST_ALIAS_TARGETS.forEach(n => { if (!names.includes(n)) names.push(n); });
  } else {
    names = misTpl().rowNames(wb.worksheets[0], nameRow);
  }
  _names[kind] = { key, names };
  return names;
}
const mrstOpts = (kind) => { const { nameRow, dataRow } = tplRows(kind); return { nameRow, patternRow: dataRow }; };

/* D-Monthly's report header (its column labels), once — for validating an upload's headings. */
let _dmHeader = null;
async function dmHeader() {
  if (_dmHeader) return _dmHeader;
  const r = await fetch(`${ML()}/sf-monthly/report-export-part`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fy: '2026-2027', months: ['APR'], rdc: null, level: null, rdcs: [],
      filters: { st_cds: ['__NO_STORE__'] }, view: 'plan', fmt: 'csv', columns: null }),
    signal: AbortSignal.timeout(300000),
  });
  if (!r.ok) throw new Error(`D-Monthly ${r.status}`);
  const first = String(await r.text()).split(/\r?\n/)[0];
  return (_dmHeader = tplLib.parseCsv(first)[0].map(h => h.trim()).filter(Boolean));
}

/* SP Live rows for a request (+ a Level part), merged with D-Monthly, as { columns: want, rows }. */
async function mergedRows(b, want, { level, value, cap } = {}) {
  const scope = scopeWhere(b);
  if (!scope) throw Object.assign(new Error('Pick an FY and at least one month that has a live plan'), { status: 400 });
  addLevelWhere(scope, level, value);
  const liveCols = (await sf.columnsOf(sf.SCHEMA.GOLD, spLive.LIVE_BARE)).map(c => String(c.COLUMN_NAME));
  const liveUp = new Map(liveCols.map(c => [c.toUpperCase(), c]));
  const FALLBACK = new Set(['FLR', 'FY_YEAR', 'FY_MONTH', 'MONTH_STRT', 'MONTH_DATE']);
  const src = want.map(n => {
    const up = n.toUpperCase();
    if (up === 'RDC_CD' || up === 'RDC_NM') return { n, kind: 'master', col: up };
    if (liveUp.has(up)) return { n, kind: 'sp', col: liveUp.get(up) };
    return { n, kind: 'dm', fb: FALLBACK.has(up) ? up : null };
  });
  const spCols = [...new Set(['MONTH_ID', 'ST_CD', 'MAJ_CAT', 'FL', 'PLAN_DT',
    ...src.filter(x => x.kind === 'sp').map(x => x.col)])].filter(c => liveUp.has(c.toUpperCase()));
  const lim = cap || PART_CAP;
  const sp = await sf.query(`
    SELECT ${spCols.map(c => `l.${sf.q(c)}`).join(', ')}, m.RDC_CD AS "__RDC_CD", m.RDC_NM AS "__RDC_NM"
      FROM ${FROM} WHERE ${scope.where.join(' AND ')}
     ORDER BY l.MONTH_ID, l.ST_CD, l.FL, l.DIV, l.SUB_DIV, l.MAJ_CAT LIMIT ${lim + 1}`, scope.binds);
  if (sp.length > lim) {
    throw Object.assign(new Error(`More than ${lim.toLocaleString('en-IN')} rows for one workbook — split it by a `
      + 'Level (RDC, Store …) with Month-wise split on, or export Raw CSV.'), { status: 400 });
  }

  // D-Monthly, month by month, for exactly the stores of these rows and only the columns needed.
  const dmWant = src.filter(x => x.kind === 'dm').map(x => x.n);
  const dm = new Map();   // 'OCT|HA10|M_BOXER' -> { LABEL: value }
  if (dmWant.length && sp.length) {
    const byMonth = new Map();
    for (const r of sp) {
      const mon = monOfId(r.MONTH_ID);
      if (!byMonth.has(mon)) byMonth.set(mon, new Set());
      byMonth.get(mon).add(String(r.ST_CD).trim());
    }
    for (const [mon, stores] of byMonth) {
      const f = { ...(b.filters || {}), st_cds: [...stores] };
      delete f.states; delete f.statuses;          // already narrowed to the stores
      const r = await fetch(`${ML()}/sf-monthly/report-export-part`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fy: b.fy, months: [mon], rdc: null, level: null, rdcs: [], filters: f,
          view: 'plan', fmt: 'csv', columns: ['FY_MONTH', 'ST_CD', 'MAJ_CAT', ...dmWant] }),
        signal: AbortSignal.timeout(1800000),
      });
      if (!r.ok) throw new Error(`D-Monthly ${mon}: ${r.status} ${(await r.text()).slice(0, 200)}`);
      const t = tplLib.parseCsv(await r.text());
      if (!t.length) continue;
      const h = t[0].map(x => x.trim());
      const iS = h.indexOf('ST_CD'), iM = h.indexOf('MAJ_CAT');
      for (const row of t.slice(1)) {
        if (row.length < 2) continue;
        const o = {};
        h.forEach((k, i) => { o[k.toUpperCase()] = row[i]; });
        dm.set(`${mon}|${String(row[iS]).trim()}|${String(row[iM]).trim()}`, o);
      }
    }
  }

  let dmMatched = 0;
  const rows = sp.map(r => {
    const mon = monOfId(r.MONTH_ID);
    const d = dm.get(`${mon}|${String(r.ST_CD).trim()}|${String(r.MAJ_CAT).trim()}`) || null;
    if (d) dmMatched++;
    return src.map(x => {
      if (x.kind === 'sp') return ymd(r[x.col]);
      if (x.kind === 'master') return r[`__${x.col}`];
      const v = d ? d[x.n.toUpperCase()] : undefined;
      if (v !== undefined && v !== '') return v;
      switch (x.fb) {
        case 'FLR': return r.FL;
        case 'FY_YEAR': return b.fy;
        case 'FY_MONTH': return mon;
        case 'MONTH_STRT': case 'MONTH_DATE': return ymd(r.PLAN_DT);
        default: return null;
      }
    });
  });
  return { columns: want, rows, dmMatched };
}
const toCsv = ({ columns, rows }) => [columns.map(csvCell).join(','), ...rows.map(r => r.map(csvCell).join(','))].join('\n') + '\n';

/* The Space Plan banded sheet, streamed. */
async function writeSpLayout(b, outFile, { level, value } = {}) {
  const scope = scopeWhere(b);
  if (!scope) throw Object.assign(new Error('Pick an FY and at least one month that has a live plan'), { status: 400 });
  addLevelWhere(scope, level, value);
  const { cols, groups, bands } = await reportColumns(scope.ids);
  // One month: the band's own name ("REF-1 BGT SALE OCT-26"); several: the position ("REF-1").
  const oneMonth = new Set(scope.ids).size === 1;
  const bandOf = (c) => (oneMonth ? bands[c] : groups[c]) || '';
  const runs = [];
  cols.forEach((c) => {
    const bn = bandOf(c); const last = runs[runs.length - 1];
    if (last && last.band === bn) last.n++; else runs.push({ band: bn, n: 1 });
  });
  const merges = []; let at = 1;
  for (const r of runs) { if (r.n > 1) merges.push([1, at, 1, at + r.n - 1]); at += r.n; }
  const bandCells = [];
  for (const r of runs) { bandCells.push(r.band); for (let i = 1; i < r.n; i++) bandCells.push(null); }
  const out = fs.createWriteStream(outFile);
  const w = createXlsxWriter(out, { sheetName: 'Gandola Report', colWidths: cols.map(() => 16), freezeRows: 2,
    headerFills: ['FFDDEBF7', 'FFF2F2F2'], merges });
  await w.headerRow(bandCells, { height: 26, fill: 0 });
  await w.headerRow(cols, { height: 34, fill: 1 });
  const n = await sf.stream(`SELECT ${selectOf(cols)} FROM ${FROM} WHERE ${scope.where.join(' AND ')}
     ORDER BY l.MONTH_ID, l.ST_CD, l.FL, l.DIV, l.SUB_DIV, l.MAJ_CAT`, scope.binds,
    (r) => w.row(cols.map(c => { const v = ymd(r[c]); return typeof v === 'number' || v == null ? v : String(v); })),
    { timeout: 1800 });
  await w.finish();
  return n;
}

const XLSX_CT = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const sendFile = (res, file, name) => {
  res.setHeader('Content-Type', XLSX_CT);
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  const rs = fs.createReadStream(file);
  const done = () => { try { fs.unlinkSync(file); } catch (_) {} };
  rs.on('close', done); rs.on('error', () => { done(); try { res.end(); } catch (_) {} });
  rs.pipe(res);
};
const sendBuf = (res, buf, name) => {
  res.setHeader('Content-Type', XLSX_CT);
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.end(Buffer.from(buf));
};
const tmpFile = (tag) => path.join(os.tmpdir(), `gandola_${tag}_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.xlsx`);
const fail = (res, e) => res.status(e.status || 502).json({ error: e.message });
const kindOf = (t) => (['stock', 'sale', 'format', 'splayout'].includes(String(t)) ? String(t) : 'stock');
const stemOf = (k) => (TPL[k] ? TPL[k].stem : 'GANDOLA-REPORT-SP-LAYOUT');
const safeTok = (v) => String(v ?? 'ALL').replace(/[^0-9A-Za-z_-]+/g, '_');
const noTpl = (res, k) => res.status(404).json({ error: `No ${TPL[k].label} template in Gandola Report yet — use Upload Template.` });
const tokensOf = (b, value) => ({ FY: b.fy, MONTHS: (b.months || []).join(', '), REPORT: 'Gandola Report', LEVEL: String(value ?? 'ALL') });

/* One workbook in memory: FORMAT poured MIS-style, STOCK / SALE through the MR-ST builder. */
async function buildInMemory(kind, b, opts) {
  if (kind === 'format') {
    const data = await mergedRows(b, await templateNames('format'), { ...opts, cap: FORMAT_CAP });
    const { nameRow, dataRow } = tplRows('format');
    return misTpl().pour('gandola-report', data, tokensOf(b, opts.value), TPL.format.file, { nameRow, dataRow });
  }
  const data = await mergedRows(b, await templateNames(kind), opts);
  return tplLib.buildTemplateWorkbook(toCsv(data), String(b.fy || ''), TPL[kind].variant, mrstOpts(kind));
}

/* ── POST /gandola-report/template-part — one Level part as a workbook ───────── */
router.post('/gandola-report/template-part', requirePermission(PERM), asyncHandler(async (req, res) => {
  const b = req.body || {};
  const kind = kindOf(b.template);
  const name = `${stemOf(kind)}_${b.fy}_${safeTok(b.token || b.rdc)}.xlsx`;
  try {
    if (kind === 'splayout') {
      const f = tmpFile('spl');
      await writeSpLayout(b, f, { level: b.level, value: b.rdc });
      return sendFile(res, f, name);
    }
    if (!fs.existsSync(TPL[kind].file)) return noTpl(res, kind);
    return sendBuf(res, await buildInMemory(kind, b, { level: b.level, value: b.rdc }), name);
  } catch (e) { return fail(res, e); }
}));

/* ── POST /gandola-report/template-all — the whole selection as ONE workbook ──
   STOCK / SALE stream month x RDC chunks into the MR-ST builder, which spills past
   Excel's row limit onto extra sheets, as D-Monthly's Download All does. */
router.post('/gandola-report/template-all', requirePermission(PERM), asyncHandler(async (req, res) => {
  const b = req.body || {};
  const kind = kindOf(b.template);
  const name = `${stemOf(kind)}_${b.fy}_ALL.xlsx`;
  const f = tmpFile('all');
  try {
    if (kind === 'splayout') { await writeSpLayout(b, f); return sendFile(res, f, name); }
    if (!fs.existsSync(TPL[kind].file)) return noTpl(res, kind);
    if (kind === 'format') return sendBuf(res, await buildInMemory('format', b, {}), name);
    const names = await templateNames(kind);
    const scope = scopeWhere(b);
    if (!scope) return res.status(400).json({ error: 'Pick an FY and at least one month that has a live plan' });
    const chunks = await sf.query(`SELECT DISTINCT l.MONTH_ID AS MID, TRIM(m.RDC_CD) AS RDC FROM ${FROM}
       WHERE ${scope.where.join(' AND ')} ORDER BY 1, 2`, scope.binds);
    if (!chunks.length) return res.status(400).json({ error: 'No rows for this selection' });
    async function* csvs() {
      for (const c of chunks) {
        const part = { ...b, months: [monOfId(c.MID)] };
        const data = await mergedRows(part, names, { level: 'RDC_CD', value: c.RDC == null || c.RDC === '' ? '(blank)' : c.RDC });
        if (data.rows.length) yield toCsv(data);
      }
    }
    await tplLib.buildTemplateWorkbookStreaming(csvs(), String(b.fy || ''), TPL[kind].variant, { filename: f, ...mrstOpts(kind) });
    return sendFile(res, f, name);
  } catch (e) {
    try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (_) {}
    return fail(res, e);
  }
}));

/* ── The template of a Format: download / info / upload (the MIS Reports flow) ──
   ?kind= / body.kind = stock | sale | format. STOCK / SALE are Gandola Report's own
   copies of the MR-ST sheets; uploading replaces that copy (the previous one is kept
   as a .bak), never D-Monthly's file. */
router.get('/gandola-report/template', requirePermission(PERM), (req, res) => {
  const kind = tplKindOf(req.query.kind);
  const t = TPL[kind];
  if (!fs.existsSync(t.file)) return noTpl(res, kind);
  res.setHeader('Content-Type', XLSX_CT);
  res.setHeader('Content-Disposition', `attachment; filename="GANDOLA-REPORT-${t.label}-TEMPLATE.xlsx"`);
  fs.createReadStream(t.file).pipe(res);
});

router.get('/gandola-report/template/info', requirePermission(PERM), (req, res) => {
  const kind = tplKindOf(req.query.kind);
  const t = TPL[kind];
  const { nameRow, dataRow, meta } = tplRows(kind);
  const exists = fs.existsSync(t.file);
  res.json({ kind, label: t.label, exists, bytes: exists ? fs.statSync(t.file).size : 0, nameRow, dataRow,
    shipped: isMrst(kind) && !meta.updatedAt,          // still the copy taken from D-Monthly
    updatedAt: meta.updatedAt || null, updatedBy: meta.updatedBy || null,
    sourceFile: meta.sourceFile || null, mappedColumns: meta.mappedColumns ?? null });
});

router.post('/gandola-report/template', requirePermission(PERM),
  (req, res, next) => misTpl().upload.single('file')(req, res, next),
  asyncHandler(async (req, res) => {
    const kind = tplKindOf(req.body?.kind);
    const t = TPL[kind];
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const wb = new ExcelJS.Workbook();
    try { await wb.xlsx.load(req.file.buffer); } catch (e) {
      return res.status(400).json({ error: `Not a readable .xlsx workbook: ${e.message}` });
    }
    const ws = isMrst(kind) ? (wb.getWorksheet('02-ST-MJ') || wb.worksheets[0]) : wb.worksheets[0];
    if (!ws) return res.status(400).json({ error: 'Workbook has no sheets.' });
    const nameRow = Number(req.body?.nameRow ?? t.rows.nameRow);
    const dataRow = Number(req.body?.dataRow ?? t.rows.dataRow);
    if (!Number.isInteger(nameRow) || nameRow < 1) return res.status(400).json({ error: 'Column-name row must be a whole number, 1 or greater.' });
    if (!Number.isInteger(dataRow) || dataRow < 0) return res.status(400).json({ error: 'Data-start row must be a whole number, or 0 to append after the end of the sheet.' });
    if (isMrst(kind) && dataRow === 0) {
      return res.status(400).json({ error: `${t.label} needs a Data row: it is the pattern row whose formatting and drag `
        + 'formulas are copied down to every data row (14 on the MR-ST sheets).' });
    }
    if (dataRow !== 0 && dataRow <= nameRow) {
      return res.status(400).json({ error: `Data-start row ${dataRow} is on or above the column-name row (${nameRow}), `
        + 'so it would overwrite the header. Use a row below it, or 0 to append at the end.' });
    }
    // Valid headings: every SP Live column, the store-master / fallback keys, the MR-ST aliases,
    // every D-Monthly label.
    const valid = new Set([...(await sf.columnsOf(sf.SCHEMA.GOLD, spLive.LIVE_BARE)).map(c => String(c.COLUMN_NAME)),
      'RDC_CD', 'RDC_NM', 'FLR', 'FY_YEAR', 'FY_MONTH', 'MONTH_STRT', 'MONTH_DATE', 'DENSITY', 'DRAG'].map(x => x.toUpperCase()));
    try { (await dmHeader()).forEach(h => valid.add(h.toUpperCase())); } catch (_) { /* SP Live names still check */ }
    const T = misTpl();
    // DRAG / DRAG1 … mark the sheet's own formula columns — not data, so not "unmatched".
    const names = T.rowNames(ws, nameRow).filter(n => !/^DRAG\d*$/.test(n));
    const unknown = names.filter(n => !valid.has(n) && !n.includes('\n'));
    const matched = names.length - unknown.length;
    const best = T.bestHeaderRow(ws, valid);
    const hint = best && best.row !== nameRow ? ` Row ${best.row} looks like the header (${best.hit} matching names) — try Raw row ${best.row}.` : '';
    const note = !names.length ? `Row ${nameRow} is empty, so nothing will be filled in.${hint}`
      : !matched ? `None of the ${names.length} name(s) on row ${nameRow} match a Gandola Report column, so the export will come out blank.${hint}`
      : unknown.length ? `${unknown.length} heading(s) match nothing and are left as the sheet has them${unknown.length <= 8 ? ` (${unknown.join(', ')})` : ''}.${hint}` : '';
    fs.mkdirSync(TPL_DIR, { recursive: true });
    let archived = null;
    if (fs.existsSync(t.file)) {
      archived = `${t.file}.${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.bak`;
      fs.copyFileSync(t.file, archived);
    }
    fs.writeFileSync(t.file, req.file.buffer);
    fs.writeFileSync(`${t.file}.meta.json`, JSON.stringify({ nameRow, dataRow, updatedAt: new Date().toISOString(),
      updatedBy: (req.user && req.user.username) || null, sourceFile: req.file.originalname || null,
      mappedColumns: matched }, null, 2));
    res.json({ ok: true, kind, nameRow, dataRow, mappedColumns: matched, unmatched: unknown.slice(0, 40),
      archived: archived ? path.basename(archived) : null,
      message: `${t.label} template saved for Gandola Report — column names on row ${nameRow}, `
        + (dataRow === 0 ? 'rows appended after the end of the sheet' : `data written from row ${dataRow} down`)
        + `, ${matched} of ${names.length} heading(s) matched.` + (note ? ` — ${note}` : '') });
  }));

/* ════════════════════════════════════════════════════════════════════════════
   DUMP SCHEDULER — the page's exports, written to a folder on a cron
   ----------------------------------------------------------------------------
   View kind 'gandola_report' (routes/dumpScheduler.js validates it like the other
   report-style dumps: FY + months, at most one Level, formats, filters, month-wise
   split). The STARTER is dumps.startGandola in routes/saleplan.js, which owns the
   job registry, the concurrency slot, the stall watchdog and the dated folder; the
   files themselves are cut here by the SAME functions the page's buttons use, so a
   scheduled file and a downloaded one are the same file.
   ════════════════════════════════════════════════════════════════════════════ */
const DUMP_FORMATS = ['raw', 'stock', 'sale', 'format', 'splayout'];
const DUMP_LEVELS = LEVELS.map(l => l.key);

async function dumpRun(job, opts, helpers) {
  const { base, fy, months, levels = [], formats, monthSplit, filters = {} } = opts;
  const { dateStamp, ensureOutDir } = helpers;
  job.status = 'running';
  job.current = 'planning parts';
  const outDir = path.join(base, dateStamp());
  ensureOutDir(outDir);

  const { rdcs = [], ...rest } = filters || {};
  const b = { fy, months, rdcs, filters: rest };
  const level = levels[0] || null;
  const parts = level
    ? (await exportParts(b, level, monthSplit)).parts
    : (monthSplit ? months.map(m => ({ rdc: null, months: [m], token: m }))
                  : [{ rdc: null, months, token: 'ALL' }]);
  if (!parts.length) {
    job.status = 'failed';
    job.error = `No live Space Plan rows for ${fy} ${months.join(', ')} with these filters`;
    return;
  }
  job.total = parts.length * formats.length;

  for (const p of parts) {
    for (const fmt of formats) {
      if (job.cancel) break;
      const pb = { ...b, months: p.months, level, rdc: p.rdc };
      const label = `${p.token} (${fmt})`;
      job.current = label;
      // job.fileName: the schedule's own file name (dumps.setFileName); else the format's stem.
      const head = job.fileName || (fmt === 'raw' ? 'GANDOLA_REPORT' : stemOf(fmt));
      const outPath = path.join(outDir, `${head}_${fy}_${p.token}.${fmt === 'raw' ? 'csv' : 'xlsx'}`);
      // Staged then renamed in the same folder: a reader on the share never sees half a file.
      const tmpPath = `${outPath}.part`;
      try {
        if (fmt === 'raw') {
          const ws = fs.createWriteStream(tmpPath);
          const n = await streamCsv(pb, ws);
          await new Promise((resolve, reject) => { ws.on('error', reject); ws.end(resolve); });
          if (!n) { fs.unlinkSync(tmpPath); job.errors.push(`${label}: no rows`); continue; }
        } else if (fmt === 'splayout') {
          await writeSpLayout(pb, tmpPath, { level, value: p.rdc });
        } else {
          if (!fs.existsSync(TPL[fmt].file)) throw new Error(`no ${TPL[fmt].label} template — upload one on the Gandola Report page`);
          fs.writeFileSync(tmpPath, Buffer.from(await buildInMemory(fmt, pb, { level, value: p.rdc })));
        }
        fs.renameSync(tmpPath, outPath);
        job.files++;
      } catch (e) {
        try { fs.unlinkSync(tmpPath); } catch (_) { /* nothing to clean */ }
        // One bad file must not abandon the rest; the run ends with the failures listed.
        job.errors.push(`${label}: ${e.message}`.slice(0, 300));
      }
    }
    if (job.cancel) break;
  }

  if (job.cancel) {
    job.status = 'failed';
    job.error = `Stopped by user — ${job.files} file(s) written`;
    return;
  }
  job.status = job.files ? 'done' : 'failed';
  if (!job.files) job.error = job.errors[0] || 'No files written';
  job.current = '';
}

module.exports = router;
module.exports.dump = { run: dumpRun, FORMATS: DUMP_FORMATS, LEVELS: DUMP_LEVELS };
