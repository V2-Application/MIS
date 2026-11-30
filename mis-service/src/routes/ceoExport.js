/* ============================================================================
   Command Center P4 - My Reports relay, Excel exports and the board pack.
   Mounted by routes/ceo.js at /api/saleplan/ceo (auth already applied there).

   Every workbook is built here with ExcelJS from the same ml-engine /sf-ceo/* reads the page uses,
   so an export can never disagree with the screen. Values are written as NUMBERS with Excel formats
   (Rs Cr, %, bps, days) - never as pre-formatted text - so the reader can sum and chart them.

   Permissions: reading reports = view; saving / deleting a report = manage (the page's Save bar
   checks the same); any download = export.
   ============================================================================ */
const express = require('express');
const asyncHandler = require('express-async-handler');
const ExcelJS = require('exceljs');
const { requirePermission } = require('../middleware/rbac');
const { getJson, postJson, fetchCompat } = require('../utils/mlHttp');

const router = express.Router();
const view = requirePermission('sfwg_mis_ceo:view');
const manage = requirePermission('sfwg_mis_ceo:manage');
const exportPerm = requirePermission('sfwg_mis_ceo:export');
const ML = () => process.env.ML_ENGINE_URL || 'http://localhost:8188';
const MS = 5 * 60 * 1000;
const NODE_KEYS = ['zone', 'reg', 'area', 'state', 'store', 'seg', 'div', 'sub', 'mj'];
// Phase D: style / variant and product / store attribute filters of the store x variant table.
const DEEP_KEYS = ['gen', 'art', 'rdc', 'zone_retail', 'oldnew', 'color', 'size', 'fabric', 'yarn', 'fit', 'vendor', 'mrp_band', 'season', 'range_seg'];

// field -> [column title, kind]. kind: cr = rupees shown in crore, pct = fraction shown as %, int = number.
const FIELD = {
  saleV: ['Net sale (Rs Cr)', 'cr'], saleQ: ['Net sale qty', 'int'], cmpV: ['Compare sale (Rs Cr)', 'cr'],
  deltaV: ['Change (Rs Cr)', 'cr'], growth: ['Growth', 'pct'], lflGrowth: ['LFL growth', 'pct'],
  planAch: ['Sale vs plan', 'pct'], gmPct: ['GM %', 'pct'], gmBps: ['GM change (bps)', 'int'],
  discPct: ['Discount %', 'pct'], discBps: ['Discount change (bps)', 'int'], psf: ['Sale / sq ft / month (Rs)', 'int'],
  cover: ['Stock cover (days)', 'int'], stkV: ['Store stock (Rs Cr)', 'cr'], excessV: ['Excess stock (Rs Cr)', 'cr'],
  nosaleV: ['No-sale stock (Rs Cr)', 'cr'], stores: ['Stores traded', 'int'], share: ['Share of parent', 'pct'],
  stockGapV: ['Plan gap - stock short (Rs Cr)', 'cr'], demandGapV: ['Plan gap - demand (Rs Cr)', 'cr'],
  stkQ: ['Store stock qty', 'int'], sellThru: ['Sell-through', 'pct'], ros: ['Rate of sale (units/store/day)', 'int'],
  storesSelling: ['Stores selling', 'int'], storesStocked: ['Stores stocked', 'int'], variants: ['Variants', 'int'],
  ageDays: ['Days since first GRC', 'int'],
  qtyGrowth: ['Qty growth', 'pct'], grossV: ['Gross sale (Rs Cr)', 'cr'], asp: ['Avg selling price (Rs)', 'int'],
  l30SaleV: ['Last 30 days sale (Rs Cr)', 'cr'], gmV: ['GM value (Rs Cr)', 'cr'], discV: ['Discount value (Rs Cr)', 'cr'],
  stkLwV: ['Stock last week (Rs Cr)', 'cr'], stkWow: ['Stock change vs LW', 'pct'], stkMoV: ['Stock at month start (Rs Cr)', 'cr'],
  stkMtd: ['Stock change MTD', 'pct'], excessQ: ['Excess stock qty', 'int'], excessShare: ['Excess % of stock', 'pct'],
  nosaleShare: ['No-sale % of stock', 'pct'], planV: ['Plan sale (Rs Cr)', 'cr'], planQ: ['Plan qty', 'int'],
  planQtyAch: ['Qty vs plan', 'pct'], planGapV: ['Plan gap - total (Rs Cr)', 'cr'],
  openPoV: ['Open PO (Rs Cr)', 'cr'], openPoQ: ['Open PO qty', 'int'], overdueV: ['Overdue PO (Rs Cr)', 'cr'],
  dueCmV: ['PO due this month (Rs Cr)', 'cr'], dueNmV: ['PO due next month (Rs Cr)', 'cr'], nPo: ['Open POs (count)', 'int'],
  poCover: ['Open PO cover (days)', 'int'], areaSqft: ['Carpet area (sq ft)', 'int'], fixtures: ['Fixtures', 'int'],
  perFixture: ['Sale / fixture / month (Rs)', 'int'], storesTotal: ['Active stores', 'int'],
};
const DEEP_EXPORT_CAP = 50000;
const DEEP_FIELDS = ['saleV', 'saleQ', 'growth', 'lflGrowth', 'gmPct', 'gmBps', 'discPct', 'sellThru', 'ros',
  'storesSelling', 'storesStocked', 'stkV', 'stkQ', 'cover', 'ageDays', 'share'];
const DEFAULT_FIELDS = ['saleV', 'growth', 'lflGrowth', 'planAch', 'gmPct', 'gmBps', 'discPct', 'cover', 'excessV', 'share'];
const LEVEL_WORD = { ZONE: 'Zone', REG: 'Region', AREA: 'Area', STATE: 'State', STORE: 'Store', SEG: 'Segment', DIV: 'Division', SUB_DIV: 'Sub-division', MAJ_CAT: 'Category',
  RDC: 'RDC', ZONE_RETAIL: 'Retail zone', OLD_NEW: 'Old / new store', GEN_ART: 'Style', VARIANT: 'Variant', COLOR: 'Colour', SIZE: 'Size',
  FABRIC: 'Weave (WVE)', YARN: 'Yarn (YRN)', FIT: 'Fit', VENDOR: 'Vendor', MRP_BAND: 'MRP band', SEASON: 'Season', RANGE_SEG: 'Range segment' };
const NAVY = 'FF10264F';

function qs(params) {
  const p = new URLSearchParams();
  Object.entries(params || {}).forEach(([k, v]) => { if (v !== null && v !== undefined && String(v).trim() !== '') p.set(k, String(v).trim()); });
  const s = p.toString();
  return s ? `?${s}` : '';
}

async function ml(pathname, params) {
  const r = await getJson(`${ML()}/sf-ceo${pathname}${qs(params)}`, { totalMs: MS });
  const text = r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : {}; } catch { data = null; }
  if (!r.ok) {
    const e = new Error((data && (data.detail || data.error)) || String(text).slice(0, 300));
    e.status = r.status;
    throw e;
  }
  return data;
}

async function relay(res, fn) {
  try { return res.json(await fn()); } catch (e) { return res.status(e.status || 502).json({ error: e.message }); }
}

const pick = (src) => Object.fromEntries(NODE_KEYS.map((k) => [k, src?.[k] || null]));
const scopeText = (s) => [...NODE_KEYS, ...DEEP_KEYS].filter((k) => s?.[k]).map((k) => `${k}=${String(s[k]).split('|').pop()}`).join(', ') || 'Company';

// ── workbook helpers ────────────────────────────────────────────────────────
function header(ws, title, sub) {
  ws.getCell('A1').value = title;
  ws.getCell('A1').font = { bold: true, size: 14, color: { argb: NAVY } };
  ws.getCell('A2').value = sub;
  ws.getCell('A2').font = { size: 10, color: { argb: 'FF595959' } };
}

function numCell(cell, v, kind) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) { cell.value = null; return; }
  if (kind === 'cr') { cell.value = Number(v) / 1e7; cell.numFmt = '#,##0.00'; }
  else if (kind === 'pct') { cell.value = Number(v); cell.numFmt = '0.0%'; }
  else { cell.value = Number(v); cell.numFmt = '#,##0'; }
}

function table(ws, startRow, cols, rows) {
  const hr = ws.getRow(startRow);
  cols.forEach((c, i) => {
    const cell = hr.getCell(i + 1);
    cell.value = c.label;
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } };
    cell.alignment = { vertical: 'middle', wrapText: true, horizontal: i ? 'right' : 'left' };
    ws.getColumn(i + 1).width = Math.max(ws.getColumn(i + 1).width || 0, c.width || (i ? 14 : 30));
  });
  hr.height = 30;
  rows.forEach((r, ri) => {
    const row = ws.getRow(startRow + 1 + ri);
    cols.forEach((c, i) => {
      const cell = row.getCell(i + 1);
      const v = typeof c.get === 'function' ? c.get(r) : r[c.key];
      if (c.kind) numCell(cell, v, c.kind); else cell.value = v ?? null;
      if (ri % 2) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F5FA' } };
    });
  });
  ws.views = [{ state: 'frozen', ySplit: startRow, xSplit: 1 }];
  ws.autoFilter = { from: { row: startRow, column: 1 }, to: { row: startRow + rows.length, column: cols.length } };
  return startRow + rows.length + 1;
}

const fieldCols = (fields) => fields.filter((f) => FIELD[f]).map((f) => ({ key: f, label: FIELD[f][0], kind: FIELD[f][1] }));

function sortRows(rows, by, desc) {
  return [...rows].sort((a, b) => {
    const x = a[by]; const y = b[by];
    if (x === null || x === undefined) return 1;
    if (y === null || y === undefined) return -1;
    return desc ? y - x : x - y;
  });
}

const SNAP_LEVELS = ['ZONE', 'REG', 'AREA', 'STATE', 'STORE', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT'];
const pickDeep = (src) => ({ ...pick(src), ...Object.fromEntries(DEEP_KEYS.map((k) => [k, src?.[k] || null])) });

async function runReport(def, overrideScope, asof) {
  const scope = def.followFilters && overrideScope ? pickDeep(overrideScope) : pickDeep(def.scope);
  // The category snapshot answers zone..category; styles, variants, attributes, attribute filters and
  // store x sub-division / category run on the store x variant table, sorted and cut in Snowflake.
  const deep = !SNAP_LEVELS.includes(def.level) || DEEP_KEYS.some((k) => scope[k])
    || (scope.store && !['SEG', 'DIV'].includes(def.level));
  if (deep) {
    const d = await ml('/deep', { asof, level: def.level, win: def.win, cmp: def.cmp, cohort: def.cohort, ...scope,
      sort: def.sortBy || 'saleV', desc: def.descending === false ? 0 : 1, limit: def.topN > 0 ? def.topN : 5000 });
    return { ...d, childLevel: d.level, scope };
  }
  const d = await ml('/rows', { asof, level: def.level, win: def.win, cmp: def.cmp, cohort: def.cohort, ...scope });
  let rows = sortRows(d.rows || [], def.sortBy || 'saleV', def.descending !== false);
  if (def.topN > 0) rows = rows.slice(0, def.topN);
  return { ...d, rows, scope };
}

function safeSheetName(wb, name) {
  const base = String(name || 'Sheet').replace(/[\\/*?:[\]]/g, ' ').slice(0, 28).trim() || 'Sheet';
  let n = base; let i = 1;
  while (wb.getWorksheet(n)) { i += 1; n = `${base.slice(0, 25)} ${i}`; }
  return n;
}

async function sendWorkbook(res, wb, fileName) {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName.replace(/[^A-Za-z0-9_.-]/g, '_')}"`);
  await wb.xlsx.write(res);
  res.end();
}

// ── My Reports relay ────────────────────────────────────────────────────────
router.get('/views', view, asyncHandler(async (req, res) => relay(res, () => ml('/views', { user: req.user?.username || 'unknown' }))));

router.post('/views', manage, asyncHandler(async (req, res) => relay(res, async () => {
  const r = await postJson(`${ML()}/sf-ceo/views`, { ...(req.body || {}), user: req.user?.username || 'unknown' }, { totalMs: MS });
  const data = JSON.parse(r.text() || '{}');
  if (!r.ok) { const e = new Error(data.detail || data.error || `HTTP ${r.status}`); e.status = r.status; throw e; }
  return data;
})));

router.delete('/views/:id', manage, asyncHandler(async (req, res) => relay(res, async () => {
  const id = String(req.params.id || '');
  if (!/^[0-9a-f-]{36}$/.test(id)) { const e = new Error('Invalid report id'); e.status = 400; throw e; }
  const r = await fetchCompat(`${ML()}/sf-ceo/views/${id}${qs({ user: req.user?.username || 'unknown' })}`,
    { method: 'DELETE', signal: AbortSignal.timeout(MS) });
  const data = JSON.parse((await r.text()) || '{}');
  if (!r.ok) { const e = new Error(data.detail || data.error || `HTTP ${r.status}`); e.status = r.status; throw e; }
  return data;
})));

// Run a saved (or unsaved, from the builder) report for the screen.
router.post('/report/run', view, asyncHandler(async (req, res) => relay(res, async () => {
  const { def, filters, asof } = req.body || {};
  if (!def || !def.level) { const e = new Error('Report definition missing'); e.status = 400; throw e; }
  return runReport(def, filters, asof);
})));

// ── exports ─────────────────────────────────────────────────────────────────
// One table: the drill table on screen, a report, or the Action Tracker.
router.post('/export/table', exportPerm, asyncHandler(async (req, res) => {
  const { kind, params = {}, fields, def, title } = req.body || {};
  try {
    const wb = new ExcelJS.Workbook();
    wb.creator = 'MIS Command Center';
    let asof = params.asof;
    let ws;
    if (kind === 'actions') {
      const d = await ml('/actions', { status: params.status || 'all', asof });
      asof = d.asOf;
      ws = wb.addWorksheet('Action Tracker');
      header(ws, 'Action Tracker', `Data as of ${asof} (D-1) · ${d.counts.open} open, ${d.counts.overdue} overdue`);
      table(ws, 4, [
        { key: 'title', label: 'Action', width: 46 }, { key: 'ownerRole', label: 'Owner', width: 16 },
        { key: 'ownerName', label: 'Person', width: 16 }, { key: 'due', label: 'Due', width: 12 },
        { key: 'status', label: 'Status', width: 13 }, { get: (a) => (a.overdue ? 'OVERDUE' : ''), label: 'Overdue', width: 10 },
        { key: 'scopeLabel', label: 'Scope', width: 22 }, { key: 'metric', label: 'KPI', width: 14 },
        { key: 'baseValue', label: 'KPI when raised', kind: 'int', width: 16 }, { key: 'nowValue', label: 'KPI now', kind: 'int', width: 16 },
        { key: 'createdBy', label: 'Raised by', width: 14 }, { key: 'createdAt', label: 'Raised at', width: 20 },
        { key: 'notes', label: 'Notes', width: 60 },
      ], d.actions || []);
    } else if (kind === 'report') {
      const r = await runReport(def || {}, params, asof);
      asof = r.asOf;
      ws = wb.addWorksheet(safeSheetName(wb, title || 'Report'));
      header(ws, title || 'Report', `${LEVEL_WORD[r.level]} · ${r.win} ${r.cmpLabel} · ${r.cohort} stores · ${scopeText(r.scope)} · data as of ${asof} (D-1)`);
      const end = table(ws, 4, [{ key: 'label', label: LEVEL_WORD[r.level] }, ...fieldCols(def.fields || DEFAULT_FIELDS)], r.rows);
      if (r.total) table(ws, end + 1, [{ get: () => 'Total', label: '' }, ...fieldCols(def.fields || DEFAULT_FIELDS)], [r.total]);
    } else if (kind === 'deep') {
      // Any level from the store x variant table, in one bulk call - top 50,000 rows by the screen's sort.
      const q = { ...pick(params), ...Object.fromEntries(DEEP_KEYS.map((k) => [k, params[k] || null])),
        level: params.level, asof, win: params.win, cmp: params.cmp, cohort: params.cohort,
        sort: params.sort || 'saleV', desc: params.desc === 0 || params.desc === '0' ? 0 : 1, q: params.q || null };
      const d = await ml('/deep', { ...q, limit: DEEP_EXPORT_CAP, offset: 0, bulk: 1 });
      const rows = d.rows || [];
      asof = d.asOf;
      const word = LEVEL_WORD[d.level] || d.level || 'level';
      ws = wb.addWorksheet(safeSheetName(wb, `By ${word}`));
      const deepScope = DEEP_KEYS.filter((k) => params[k]).map((k) => `${k}=${params[k]}`).join(', ');
      header(ws, title || `Breakdown by ${word.toLowerCase()}`,
        `${scopeText(params)}${deepScope ? `, ${deepScope}` : ''} · ${d.win} ${d.cmpLabel} · ${d.cohort} stores · data as of ${asof} (D-1)`
        + (d.rowCount > rows.length ? ` · top ${rows.length.toLocaleString('en-IN')} of ${d.rowCount.toLocaleString('en-IN')} rows - narrow the scope for the rest` : ''));
      const cols = fieldCols(fields && fields.length ? fields : DEEP_FIELDS);
      const end = table(ws, 4, [{ key: 'label', label: word }, ...cols], rows);
      if (d.total) table(ws, end + 1, [{ get: () => 'Total', label: '' }, ...cols], [d.total]);
    } else {
      const d = await ml('/drill', { ...pick(params), by: params.by || 'geo', asof, win: params.win, cmp: params.cmp, cohort: params.cohort });
      asof = d.asOf;
      ws = wb.addWorksheet(safeSheetName(wb, `By ${LEVEL_WORD[d.childLevel] || 'level'}`));
      header(ws, title || `Breakdown by ${(LEVEL_WORD[d.childLevel] || '').toLowerCase()}`,
        `${scopeText(params)} · ${d.win} ${d.cmpLabel} · ${d.cohort} stores · data as of ${asof} (D-1)`);
      const cols = fieldCols(fields && fields.length ? fields : DEFAULT_FIELDS);
      const end = table(ws, 4, [{ key: 'label', label: LEVEL_WORD[d.childLevel] || '' }, ...cols], d.rows || []);
      if (d.total) table(ws, end + 1, [{ get: () => 'Total', label: '' }, ...cols], [d.total]);
    }
    return sendWorkbook(res, wb, `${title || kind || 'export'}_${asof || 'latest'}.xlsx`);
  } catch (e) {
    return res.status(e.status || 500).json({ error: e.message });
  }
}));

// The board pack: summary, yesterday, insights, actions, regions, divisions, and every saved report.
router.get('/export/boardpack', exportPerm, asyncHandler(async (req, res) => {
  const p = req.query || {};
  const node = pick(p);
  const base = { ...node, win: p.win || 'MTD', cmp: p.cmp || 'LYSP', cohort: p.cohort || 'ALL' };
  try {
    const pulse = await ml('/pulse', {});
    const asof = p.asof || pulse.latest;
    const [kpis, yday, ins, acts, views] = await Promise.all([
      ml('/kpis', { ...base, asof }), ml('/yesterday', { ...node, asof }), ml('/insights', { ...node, asof, win: base.win, cmp: base.cmp }),
      ml('/actions', { status: 'open', asof }),
      ml('/views', { user: req.user?.username || 'unknown' }).catch(() => ({ views: [] })),   // no reports must not sink the pack
    ]);
    const wb = new ExcelJS.Workbook();
    wb.creator = 'MIS Command Center';
    const sub = `${scopeText(node)} · ${base.win} vs ${base.cmp} · ${base.cohort} stores · data as of ${asof} (D-1)`;

    // 1. Summary
    const s = wb.addWorksheet('Summary');
    header(s, 'Command Center - Board Pack', sub);
    const tileKind = (t) => (t.unit === 'inr' ? 'cr' : t.unit === 'pct' ? 'pct' : 'int');
    const deltaKind = (t) => (t.deltaUnit === 'pct' || t.deltaUnit === 'pp' ? 'pct' : 'int');
    let r = table(s, 4, [
      { key: 'label', label: 'KPI', width: 26 },
      { get: (t) => t.value, label: 'Value', kind: 'int' },
      { key: 'cmpLabel', label: 'Compared with', width: 30 },
      { get: (t) => t.delta, label: 'Change', kind: 'int' },
      { get: (t) => t.na || (t.driver && t.driver.label ? `${t.driver.label}` : ''), label: 'Note / biggest driver', width: 44 },
    ], kpis.tiles || []);
    // per-row formats: each KPI has its own unit
    (kpis.tiles || []).forEach((t, i) => {
      numCell(s.getRow(5 + i).getCell(2), t.value, tileKind(t));
      if (t.delta !== null && t.delta !== undefined) numCell(s.getRow(5 + i).getCell(4), t.deltaUnit === 'pp' ? t.delta : t.delta, deltaKind(t));
    });
    if (yday) {
      r += 1;
      s.getCell(`A${r}`).value = `Yesterday (${yday.asOf})`; s.getCell(`A${r}`).font = { bold: true, color: { argb: NAVY } };
      table(s, r + 1, [{ key: 'k', label: 'Measure', width: 26 }, { key: 'v', label: 'Value', kind: 'int' }], [
        { k: 'Net sale (Rs Cr)', v: yday.day.saleV / 1e7 }, { k: 'vs LYSP', v: yday.day.vsLysp },
        { k: 'vs same weekday last week', v: yday.day.vsLw }, { k: 'Of day plan', v: yday.day.vsPlan },
        { k: 'MTD sale (Rs Cr)', v: yday.month.mtdV / 1e7 }, { k: 'MTD vs plan', v: yday.month.achievement },
        { k: 'Projected month-end (Rs Cr)', v: (yday.month.projectedV || 0) / 1e7 }, { k: 'Projected vs month plan', v: yday.month.projectedVsPlan },
      ]);
      [2, 3, 4, 6, 8].forEach((k) => { s.getRow(r + 1 + k).getCell(2).numFmt = '0.0%'; });
      [1, 5, 7].forEach((k) => { s.getRow(r + 1 + k).getCell(2).numFmt = '#,##0.00'; });
    }
    // 2. Insights
    const si = wb.addWorksheet('Insights');
    header(si, 'Insights & suggested actions', sub);
    table(si, 4, [
      { key: 'severity', label: 'Severity', width: 10 }, { key: 'lens', label: 'Lens', width: 12 },
      { key: 'title', label: 'Finding', width: 52 }, { key: 'detail', label: 'Detail', width: 70 },
      { key: 'impactV', label: 'Impact (Rs Cr)', kind: 'cr' }, { get: (i) => i.action?.title, label: 'Suggested action', width: 44 },
      { get: (i) => i.action?.owner, label: 'Owner', width: 16 }, { get: (i) => (i.assigned ? `Assigned (${i.assigned.status})` : ''), label: 'Tracked', width: 18 },
    ], ins.insights || []);

    // 3. Actions
    const sa = wb.addWorksheet('Actions');
    header(sa, 'Open actions', `${acts.counts.open} open · ${acts.counts.overdue} overdue · as of ${asof}`);
    table(sa, 4, [
      { key: 'title', label: 'Action', width: 46 }, { key: 'ownerRole', label: 'Owner', width: 16 },
      { key: 'ownerName', label: 'Person', width: 16 }, { key: 'due', label: 'Due', width: 12 },
      { key: 'status', label: 'Status', width: 13 }, { get: (a) => (a.overdue ? 'OVERDUE' : ''), label: 'Overdue', width: 10 },
      { key: 'scopeLabel', label: 'Scope', width: 22 },
    ], acts.actions || []);

    // 4/5. Regions and divisions for the scope (where the snapshot carries them)
    for (const [level, name] of [['REG', 'Regions'], ['DIV', 'Divisions']]) {
      try {
        const d = await ml('/rows', { asof, level, ...base });
        const w = wb.addWorksheet(name);
        header(w, `By ${name.toLowerCase().replace(/s$/, '')}`, sub);
        const end = table(w, 4, [{ key: 'label', label: LEVEL_WORD[level] }, ...fieldCols(DEFAULT_FIELDS)], sortRows(d.rows || [], 'saleV', true));
        if (d.total) table(w, end + 1, [{ get: () => 'Total', label: '' }, ...fieldCols(DEFAULT_FIELDS)], [d.total]);
      } catch { /* a scope below this level (e.g. one store) has no regions - skip the sheet */ }
    }

    // 6. Saved reports
    for (const v of views.views || []) {
      try {
        const rr = await runReport(v.def, node, asof);
        const w = wb.addWorksheet(safeSheetName(wb, v.name));
        header(w, v.name, `${LEVEL_WORD[rr.level]} · ${rr.win} ${rr.cmpLabel} · ${scopeText(rr.scope)} · as of ${asof}${v.shared ? ' · shared' : ''}`);
        table(w, 4, [{ key: 'label', label: LEVEL_WORD[rr.level] }, ...fieldCols(v.def.fields)], rr.rows);
      } catch (e) {
        const w = wb.addWorksheet(safeSheetName(wb, v.name));
        header(w, v.name, `Could not run: ${e.message}`);
      }
    }
    return sendWorkbook(res, wb, `Board_Pack_${asof}.xlsx`);
  } catch (e) {
    return res.status(e.status || 500).json({ error: e.message });
  }
}));

// Shared with the Ask assistant (routes/ceoChat.js export_excel) so a chat export looks exactly like
// a page export - same headers, formats, frozen panes and filters.
router._xl = { header, numCell, table, fieldCols, sortRows, safeSheetName, LEVEL_WORD, FIELD };

module.exports = router;
