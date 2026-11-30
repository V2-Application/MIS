'use strict';
/* ============================================================================
   akash/autoPr.js — Auto PR (02-Nov-2026), mounted at /api/aks-saleplan
   ----------------------------------------------------------------------------
   The monthly Purchase Plan algorithm on Auto Sale's data, RDC x MAJ_CAT x month.
   LEVELS (03-Nov-2026): MAJ (Auto Sale, store x MAJ_CAT) or a Sub-Grid level (SZ, SEG, VND,
   YRN, WVE, FIT, CLR — Auto Sale Sub-Grid, store x MAJ_CAT x grid value); a grid-level run
   is RDC x MAJ_CAT x GRID_VALUE x month.
   GEN-ART COLOUR (04-Nov-2026, page /aks/auto-sale-genclr/pr): GC_MAJ / GC_ART / GC_CLR / GC_AC read the
   Gen-Art Colour run's Transfer In columns (autoSaleGenClrTrf.js, AKS_GOLD.VW_AUTO_GENCLR_LONG) summed to
   RDC x MAJ_CAT (GC_MAJ) or RDC x MAJ_CAT x gen-art / colour / gen-art|colour (grid-style, GRID_VALUE).
   executeAutoPr() is also the PURCHASE stage of the pipeline (autoPipeline.js).
   The compute is ml-engine's /aks/compute/auto-pr (routes/aks_auto_pr.py), which
   calls algorithms/purchase_plan_month.py unchanged; this file owns the runs, the
   result grid, its export and the pivot.

   An Execute reads one of two sources:
     LIVE  each approved Auto Sale month (Auto Sale Live: the current month and later)
           with the run approved for it, chained month to month
     RUN   one saved Auto Sale run, all its months
   Units are THOUSANDS, as MTF_PP_PLAN (the Auto Sale sums are / 1000 in the engine).

     AKS_OPS.AUTO_PR_RUN    one row per Execute          (db-scripts/533)
     AKS_GOLD.AUTO_PR_PLAN  the result, RUN_ID = that row
   ============================================================================ */

const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { requireAuth } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const { aksMlUrl } = require('./aksMlEngine');
/* fetch()-shaped without undici's 300 s headers cap: the engine replies only when the plan is written */
const { fetchCompat } = require('../../utils/mlHttp');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
router.use(requireAuth);

const G = sf.SCHEMA.GOLD;
const O = sf.SCHEMA.OPS;
const P_VIEW   = requirePermission('aks_asp_plan:view');
const P_MANAGE = requirePermission('aks_asp_build:manage');

const GRID = require('./autoSaleGrid');
/* MAJ = the Auto Sale engine (store x MAJ_CAT); the rest = Sub-Grid levels (store x MAJ_CAT x grid value) */
/* Gen-Art Colour levels: `pm` = the product-master expression of the value (DC stock by date), the same
   value the Gen-Art Colour engine keys on (its CLR fallback chain) */
const GC_CLR_PM = "COALESCE(NULLIF(TRIM(NEW_COLOR_CODE), ''), NULLIF(TRIM(COLOR_CODE), ''), NULLIF(TRIM(COLOR), ''), 'NA')";
const GC_LEVELS = {
  GC_MAJ: { label: 'MAJ CAT', col: null, gc: true },
  GC_ART: { label: 'Gen-Art', pm: 'TRIM(GEN_ARTICLE_NUMBER)', gc: true },
  GC_CLR: { label: 'Colour', pm: GC_CLR_PM, gc: true },
  GC_AC:  { label: 'Gen-Art × Colour', pm: `TRIM(GEN_ARTICLE_NUMBER) || ' | ' || ${GC_CLR_PM}`, gc: true },
};
const BASE_LEVELS = { MAJ: { label: 'MAJ CAT', col: null }, ...GRID.LEVELS };
const PR_LEVELS = { ...BASE_LEVELS, ...GC_LEVELS };
const T_GRID_RUN  = `${O}.AUTO_SALE_GRID_RUN`;
const T_GRID_OUT  = `${G}.AUTO_SALE_GRID_PLAN`;
const T_GRID_APPR = `${O}.AUTO_SALE_GRID_APPROVAL`;
function prLevel(v) {
  const k = String(v || 'MAJ').toUpperCase().trim();
  if (!PR_LEVELS[k]) throw Object.assign(new Error(`Unknown level "${v}" — one of ${Object.keys(PR_LEVELS).join(', ')}.`), { status: 400 });
  return k;
}
const isGc = lvl => !!GC_LEVELS[lvl];
const isGrid = lvl => !!lvl && lvl !== 'MAJ' && lvl !== 'GC_MAJ';
const isSubGrid = lvl => isGrid(lvl) && !isGc(lvl);   // an Auto Sale Sub-Grid level
const T_GC_RUN  = `${O}.AUTO_GENCLR_RUN`;
const T_GC_OUT  = `${G}.AUTO_GENCLR_PLAN`;
const T_GC_APPR = `${O}.AUTO_GENCLR_APPROVAL`;
const gcLabel = m => (m && typeof m === 'object' ? m.label : m);
const firstOf = label => { const k = monthKey(String(label).toUpperCase()); return `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, '0')}-01`; };

const T_RUN   = `${O}.AUTO_PR_RUN`;
const T_OUT   = `${G}.AUTO_PR_PLAN`;
const T_ASN   = `${G}.AUTO_SALE_NEW_PLAN`;
const T_ASN_RUN = `${O}.AUTO_SALE_NEW_RUN`;
const T_APPR  = `${O}.AUTO_SALE_NEW_APPROVAL`;
/* a run's DC / GRT stock rebuilt for the picked DC stock date (Open Stock > DC Stock), kept with the run */
const T_DCSTK = `${G}.AUTO_PR_DCSTK`;
const T_DC_META = `${sf.SCHEMA.SILVER}.SLV_DC_STOCK_LOC_META`;
const T_MTF_DC = `${sf.SCHEMA.SILVER}.SLV_MTF_DC_STOCK`;
const DCS = require('./dcStockLoc');
const DC_DEFAULT = { dc: ['MSA'], grt: ['GRT'] };
const NOW_IST = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ";
const NOT_V2  = `COALESCE(PARAMS:engine::STRING, '') <> 'V2' AND COALESCE(STARTED_BY, '') <> 'system:auto-sale-v2'`;

const esc = (s, len = 400) => String(s).slice(0, len).replace(/\\/g, '\\\\').replace(/'/g, "''");
const qid = name => `"${String(name).replace(/"/g, '""')}"`;
const actor = req => (req.user && (req.user.username || req.user.email)) || 'system';
const MONS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const monthKey = m => { const [a, y] = String(m).split('-'); return Number(y) * 12 + MONS.indexOf(a); };
const labelOfMid = mid => `${MONS[(Number(mid) % 100) - 1] || mid}-${Math.floor(Number(mid) / 100)}`;   // 202610 -> OCT-2026
const curMonthKey = () => {
  const [y, mo] = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 7).split('-');
  return Number(y) * 12 + Number(mo) - 1;
};
const j = v => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return v; } })() : v);

/* the grid: Purchase Plan's column order (MTF_PP_COLS), the hierarchy after SSN */
const TEXT_COLS = ['MONTH_YEAR', 'RDC_CD', 'RDC_NM', 'MAJ_CAT', 'GRID_VALUE', 'SSN', 'SEG', 'DIV', 'SUB_DIV'];
const NUM_COLS = [
  'DC_STK_Q', 'GRT_STK_Q', 'S_GRT_STK_Q', 'BIN_CAP_DC_TEAM', 'BIN_CAP', 'BGT_DISP_CL_Q',
  'CM_SALE_Q', 'CM1_SALE_Q', 'CM2_SALE_Q', 'CM3_SALE_Q', 'BGT_ST_OP_MBQ', 'NET_ST_OP_STK_Q',
  'BGT_DC_OP_STK_Q', 'NT_ACT_Q', 'BGT_CF_STK_Q', 'TTL_GRT_STK_Q', 'OP_GRT_STK_Q', 'NT_ACT_STK',
  'GRT_CONS_PCT', 'GRT_CONS_Q', 'PP_NET_BGT_CF_STK_Q', 'CM_TRF_OUT_Q', 'CM+1_TRF_OUT_Q', 'TTL_TRF_OUT_Q',
  'BGT_ST_CL_MBQ', 'NET_BGT_ST_CL_STK_Q', 'NET_SSNL_CL_STK_Q', 'BGT_DC_MBQ', 'BGT_DC_CL_MBQ',
  'BGT_DC_CL_STK_Q', 'BGT_PUR_Q_INIT', 'POS_PO_RAISED', 'NEG_PO_RAISED', 'BGT_CO_CL_STK_Q',
  'DC_STK_EXCESS_Q', 'DC_STK_SHORT_Q', 'ST_STK_EXCESS_Q', 'ST_STK_SHORT_Q', 'CO_STK_EXCESS_Q', 'CO_STK_SHORT_Q',
  'DEL_PEND_Q', 'GRT_BIN_REQ', 'SUMMER_GRT_Q',
];
const COLS = [...TEXT_COLS, ...NUM_COLS];
const MAJ_COLS = COLS.filter(c => c !== 'GRID_VALUE');   // a MAJ_CAT run has no grid value column
const NUM = new Set(NUM_COLS);
/* not summed in the header totals: a rate and the per-category constants */
const NO_SUM = new Set(['GRT_CONS_PCT', 'BIN_CAP', 'BIN_CAP_DC_TEAM']);
const MONTH_YEAR_SQL = `(MONTH_NM || '-' || CAL_YEAR)`;
const colExpr = c => (c === 'MONTH_YEAR' ? MONTH_YEAR_SQL : NUM.has(c) ? `COALESCE(${qid(c)}, 0)` : qid(c));
const filterKey = c => (NUM.has(c) ? `TO_VARCHAR(${colExpr(c)}::FLOAT)` : `TO_VARCHAR(${colExpr(c)})`);

/* db-scripts/533, kept here too so a fresh account works without it */
let _ensured = false;
async function ensureTables() {
  if (_ensured) return;
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_RUN} (
    RUN_ID NUMBER(38,0) NOT NULL, SOURCE VARCHAR(10), SRC_RUN_ID VARCHAR(40), PAIRS VARIANT, USE_DEL_PEND BOOLEAN,
    STATUS VARCHAR(20), ROWS_SAVED NUMBER(38,0), COMBOS NUMBER(38,0), ELAPSED_MS NUMBER(38,0), ERROR_MSG VARCHAR(4000),
    NOTE VARCHAR(400), STARTED_BY VARCHAR(200), STARTED_AT TIMESTAMP_NTZ, COMPLETED_AT TIMESTAMP_NTZ)`);
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_OUT} (RUN_ID NUMBER(38,0) NOT NULL,
    ${TEXT_COLS.filter(c => c !== 'MONTH_YEAR').map(c => `${qid(c)} VARCHAR`).join(', ')},
    MONTH_ID NUMBER(38,0), MN_ST_DT DATE, MN_END_DT DATE, CAL_YEAR NUMBER(38,0), CAL_MONTH NUMBER(38,0), MONTH_NM VARCHAR,
    ${NUM_COLS.map(c => `${qid(c)} NUMBER(18,${c === 'GRT_CONS_PCT' ? 6 : 4})`).join(', ')},
    CREATED_AT TIMESTAMP_NTZ, CREATED_BY VARCHAR)`);
  for (const c of ['DC_STK_DATE VARCHAR(10)', 'DC_LOCS VARIANT', 'GRT_LOCS VARIANT',
    'GRID_LEVEL VARCHAR(10)', 'PIPELINE_ID NUMBER(38,0)', 'DC_ALLOC VARCHAR(20)']) {
    await sf.query(`ALTER TABLE ${T_RUN} ADD COLUMN IF NOT EXISTS ${c}`);
  }
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_DCSTK} (RUN_ID NUMBER(38,0) NOT NULL, STOCK_DATE DATE,
    MAJ_CAT VARCHAR, DC_STK_Q NUMBER(18,4), GRT_STK_Q NUMBER(18,4))`);
  await sf.query(`ALTER TABLE ${T_DCSTK} ADD COLUMN IF NOT EXISTS GRID_VALUE VARCHAR`);
  for (const c of ['GRID_LEVEL VARCHAR(10)', 'GRID_VALUE VARCHAR']) {
    await sf.query(`ALTER TABLE ${T_OUT} ADD COLUMN IF NOT EXISTS ${c}`);
  }
  _ensured = true;
}

/* ── SOURCES ─────────────────────────────────────────────────────────────── */
async function liveMonths(level = 'MAJ') {
  const rows = isGc(level)
    ? await sf.query(`SELECT MONTH_YEAR, TO_VARCHAR(RUN_ID) AS RUN_ID FROM ${T_GC_APPR}`).catch(() => [])
    : isSubGrid(level)
    ? await sf.query(`SELECT MONTH_YEAR, TO_VARCHAR(RUN_ID) AS RUN_ID FROM ${T_GRID_APPR} WHERE GRID_LEVEL = '${level}'`).catch(() => [])
    : await sf.query(`SELECT MONTH_YEAR, TO_VARCHAR(RUN_ID) AS RUN_ID FROM ${T_APPR}`);
  return rows.filter(r => monthKey(r.MONTH_YEAR) >= curMonthKey()).sort((a, b) => monthKey(a.MONTH_YEAR) - monthKey(b.MONTH_YEAR));
}

/* ?family=genclr -> the Gen-Art Colour levels (Gen-Art Colour PR page); else Auto Sale's */
router.get('/auto-pr/levels', P_VIEW, (req, res) => {
  const fam = req.query.family === 'genclr' ? GC_LEVELS : BASE_LEVELS;
  res.json({ levels: Object.entries(fam).map(([key, v]) => ({ key, label: v.label, grid: isGrid(key), genclr: isGc(key) })) });
});

router.get('/auto-pr/sources', P_VIEW, asyncHandler(async (req, res) => {
  let level;
  try { level = prLevel(req.query.level); } catch (e) { return res.status(400).json({ error: e.message }); }
  const runsSql = isGc(level)
    ? `SELECT TO_VARCHAR(RUN_ID) AS RUN_ID, TO_VARCHAR(RUN_DATE, 'YYYY-MM-DD') AS AS_OF, MONTHS,
          TO_VARCHAR(STARTED_AT, 'YYYY-MM-DD HH24:MI') AS STARTED_AT, STARTED_BY
        FROM ${T_GC_RUN} WHERE STATUS = 'DONE' AND RUN_ID IN (SELECT DISTINCT RUN_ID FROM ${T_GC_OUT}) ORDER BY RUN_ID DESC LIMIT 30`
    : isSubGrid(level)
    ? `SELECT TO_VARCHAR(RUN_ID) AS RUN_ID, TO_VARCHAR(AS_OF, 'YYYY-MM-DD') AS AS_OF, MONTHS,
          TO_VARCHAR(STARTED_AT, 'YYYY-MM-DD HH24:MI') AS STARTED_AT, STARTED_BY
        FROM ${T_GRID_RUN} WHERE STATUS = 'DONE' AND GRID_LEVEL = '${level}' ORDER BY RUN_ID DESC LIMIT 30`
    : `SELECT TO_VARCHAR(RUN_ID) AS RUN_ID, TO_VARCHAR(AS_OF, 'YYYY-MM-DD') AS AS_OF, MONTHS,
          TO_VARCHAR(STARTED_AT, 'YYYY-MM-DD HH24:MI') AS STARTED_AT, STARTED_BY
        FROM ${T_ASN_RUN} WHERE STATUS = 'DONE' AND ${NOT_V2} ORDER BY RUN_ID DESC LIMIT 30`;
  const [live, runs] = await Promise.all([liveMonths(level), sf.query(runsSql).catch(() => [])]);
  res.json({ level, live, runs: runs.map(r => ({ ...r, MONTHS: (j(r.MONTHS) || []).map(gcLabel) })) });
}));

/* the DC stock dates: the ones saved on Open Stock > DC Stock, and the MSA GRT upload used without one */
router.get('/auto-pr/dc-stock-dates', P_VIEW, asyncHandler(async (req, res) => {
  const [dates, up, sums] = await Promise.all([
    sf.query(`SELECT AS_OF_DT AS STOCK_DATE, LOADED_AT, LOADED_BY, ROW_COUNT, LOAD_SECS, OPTS FROM ${T_DC_META}
      WHERE TRY_TO_DATE(AS_OF_DT) IS NOT NULL ORDER BY TRY_TO_DATE(AS_OF_DT) DESC`).catch(() => []),
    sf.queryOne(`SELECT TO_VARCHAR(MAX(SNAP_DATE), 'YYYY-MM-DD') AS D FROM ${T_MTF_DC}`).catch(() => null),
    dcPageSums(),
  ]);
  /* each date also in the Open Stock saved-date picker's shape (components/SavedDatePicker.jsx) */
  const shaped = dates.map(d => ({ ...d, date: d.STOCK_DATE, rows: Number(d.ROW_COUNT) || 0, loadedAt: d.LOADED_AT,
    loadedBy: d.LOADED_BY, secs: Number(d.LOAD_SECS) || 0, groupBy: (j(d.OPTS) || {}).groupBy || [], OPTS: undefined }));
  res.json({ dates: shaped, locations: DCS.DC_LOCS, defaults: DC_DEFAULT, sums, uploadDate: up?.D || null });
}));
const cleanLocs = (v, def) => {
  const a = (Array.isArray(v) ? v : []).map(x => String(x).toUpperCase()).filter(x => DCS.DC_LOCS.includes(x));
  return a.length ? [...new Set(a)] : def;
};
/* The DC Stock page's two saved sum columns (user, 10-Nov-2026): Σ MSA (S_TOTAL_LOCS) is DC STK and
   Σ GRT (S_GRT_LOCS) is GRT STK for each list an Execute leaves empty - so Auto PR's DC / GRT stock is
   exactly what the page shows in those columns. A missing / empty pick falls back to MSA / GRT. */
const T_DC_SET = `${sf.SCHEMA.SILVER}.SLV_DC_STOCK_LOC_SETTINGS`;
async function dcPageSums() {
  const rows = await sf.query(`SELECT KEY, VAL FROM ${T_DC_SET} WHERE KEY IN ('S_TOTAL_LOCS', 'S_GRT_LOCS')`).catch(() => []);
  const of = k => cleanLocs(j((rows.find(r => r.KEY === k) || {}).VAL), null);
  return { dc: of('S_TOTAL_LOCS') || DC_DEFAULT.dc, grt: of('S_GRT_LOCS') || DC_DEFAULT.grt };
}

/* the (Auto Sale run, month-start) pairs an Execute reads */
async function resolvePairs(body) {
  const level = body.level || 'MAJ';
  if (body.source === 'RUN') {
    const run = Number(body.runId);
    if (!Number.isFinite(run) || run <= 0) throw Object.assign(new Error('Pick an Auto Sale run.'), { status: 400 });
    if (isGc(level)) {
      /* the run's picked months (the long view carries those only), oldest first */
      const r = await sf.queryOne(`SELECT MONTHS, (SELECT COUNT(*) FROM ${T_GC_OUT} WHERE RUN_ID = ${run}) AS N FROM ${T_GC_RUN} WHERE RUN_ID = ${run} AND STATUS = 'DONE'`);
      if (!r || !Number(r.N)) throw Object.assign(new Error(`Gen-Art Colour run ${run} has no rows (deleted, pruned or not DONE).`), { status: 400 });
      const ms = (j(r.MONTHS) || []).map(gcLabel).filter(Boolean).sort((a, b) => monthKey(a) - monthKey(b));
      return ms.map(m => ({ runId: run, monthDate: firstOf(m) }));
    }
    const rows = isSubGrid(level)
      ? await sf.query(`SELECT DISTINCT TO_VARCHAR(MONTH_DATE, 'YYYY-MM-DD') AS D FROM ${T_GRID_OUT} WHERE RUN_ID = ${run} AND GRID_LEVEL = '${level}' ORDER BY D`)
      : await sf.query(`SELECT DISTINCT TO_VARCHAR(MONTH_DATE, 'YYYY-MM-DD') AS D FROM ${T_ASN} WHERE RUN_ID = ${run} ORDER BY D`);
    if (!rows.length) throw Object.assign(new Error(`Auto Sale run ${run} has no rows (deleted or pruned).`), { status: 400 });
    return rows.map(r => ({ runId: run, monthDate: r.D }));
  }
  const want = new Set((Array.isArray(body.months) ? body.months : []).map(m => String(m).toUpperCase()));
  const live = (await liveMonths(level)).filter(m => !want.size || want.has(m.MONTH_YEAR));
  if (!live.length) {
    throw Object.assign(new Error(`No approved ${isGc(level) ? 'Gen-Art Colour' : isGrid(level) ? `Sub-Grid ${PR_LEVELS[level].label}` : 'Auto Sale'} month (current month or later) to read.`), { status: 400 });
  }
  return live.map(m => {
    const k = monthKey(m.MONTH_YEAR);
    return { runId: Number(m.RUN_ID), monthDate: `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, '0')}-01` };
  });
}

/* ── EXECUTE ─────────────────────────────────────────────────────────────── */
router.post('/auto-pr/execute', P_MANAGE, asyncHandler(async (req, res) => {
  const r = await executeAutoPr(req.body, actor(req));
  res.status(r.status).json(r.json);
}));

/* One Auto PR Execute (the page's button and the pipeline's PURCHASE stage). Synchronous: returns
   { status, json } once the run is DONE / ERROR. body: { level, source LIVE|RUN, runId, months,
   useDelPend, dcStkDate, dcLocs, grtLocs, note, pipelineId } */
async function executeAutoPr(reqBody, by) {
  await ensureTables();
  const body = reqBody || {};
  const fail = (status, error, extra = {}) => ({ status, json: { error, ...extra } });
  let level;
  try { level = prLevel(body.level); } catch (e) { return fail(400, e.message); }
  const source = body.source === 'RUN' ? 'RUN' : 'LIVE';
  let pairs;
  try { pairs = await resolvePairs({ ...body, source, level }); } catch (e) { return fail(e.status || 400, e.message); }
  const useDelPend = body.useDelPend !== false;
  const dcDate = body.dcStkDate ? String(body.dcStkDate) : null;
  /* Each list on its own: one left empty reads the DC Stock page's saved sum for it (Σ MSA / Σ GRT), even
     when the other is picked. Before 13-Nov-2026 the page's sums were used only when BOTH were empty, so a
     run with DC locations picked silently took GRT = LQ_G01 + LQ_G03 (DC_DEFAULT). */
  const sums = dcDate && !(Array.isArray(body.dcLocs) && body.dcLocs.length && Array.isArray(body.grtLocs) && body.grtLocs.length)
    ? await dcPageSums() : DC_DEFAULT;
  const dcLocs = cleanLocs(body.dcLocs, sums.dc);
  const grtLocs = cleanLocs(body.grtLocs, sums.grt);
  if (dcDate) {
    const ok = await sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_DC_META} WHERE AS_OF_DT = '${esc(dcDate, 10)}'`).catch(() => null);
    if (!Number(ok?.N)) return fail(400, `${dcDate} is not a saved date on Open Stock > DC Stock.`);
  }
  const running = await sf.queryOne(`SELECT RUN_ID FROM ${T_RUN} WHERE STATUS = 'RUNNING'
      AND STARTED_AT > DATEADD(MINUTE, -15, ${NOW_IST}) ORDER BY RUN_ID DESC LIMIT 1`).catch(() => null);
  if (running) return fail(409, `An Auto PR run is already in progress (run ${running.RUN_ID}).`);
  const runId = Date.now();
  const pipelineId = Number(body.pipelineId) > 0 ? Number(body.pipelineId) : null;
  await sf.query(`INSERT INTO ${T_RUN} (RUN_ID, SOURCE, SRC_RUN_ID, PAIRS, USE_DEL_PEND, STATUS, NOTE, STARTED_BY, STARTED_AT,
      DC_STK_DATE, DC_LOCS, GRT_LOCS, GRID_LEVEL, PIPELINE_ID)
    SELECT ${runId}, '${source}', ${source === 'RUN' ? `'${esc(body.runId, 40)}'` : 'NULL'}, PARSE_JSON('${esc(JSON.stringify(pairs), 8000)}'),
           ${useDelPend ? 'TRUE' : 'FALSE'}, 'RUNNING', ${body.note ? `'${esc(body.note)}'` : 'NULL'}, '${esc(by, 200)}', ${NOW_IST},
           ${dcDate ? `'${esc(dcDate, 10)}'` : 'NULL'}, ${dcDate ? `PARSE_JSON('${esc(JSON.stringify(dcLocs))}')` : 'NULL'},
           ${dcDate ? `PARSE_JSON('${esc(JSON.stringify(grtLocs))}')` : 'NULL'}, '${level}', ${pipelineId ?? 'NULL'}`);
  let out;
  try {
    if (dcDate) {
      /* the picked date's DC / GRT stock, rebuilt from the DC Stock page's source (all active DCs) */
      /* a plain product-master column (Sub-Grid), or an expression: Gen-Art Colour's `pm`, Sub-Grid GAC's `col` */
      const lv = PR_LEVELS[level];
      const gridCol = lv.col && !lv.expr ? lv.col : null;
      const gridExpr = lv.pm || (lv.expr ? lv.col : null);
      const gv = gridCol || gridExpr;
      await sf.query(`INSERT INTO ${T_DCSTK} (RUN_ID, STOCK_DATE, MAJ_CAT, ${gv ? 'GRID_VALUE, ' : ''}DC_STK_Q, GRT_STK_Q)
        SELECT ${runId}, '${esc(dcDate, 10)}'::DATE, MAJ_CAT, ${gv ? 'GRID_VALUE, ' : ''}DC_STK_Q, GRT_STK_Q
        FROM (${DCS.dcStockByCatSql({ date: dcDate, dcLocs, grtLocs, gridCol, gridExpr })})`, {}, { timeout: 900 });
    }
    /* MAJ CAT is ~20 s; a Sub-Grid / Gen-Art x Colour level is RDC x category x value (Gen-Art x Colour ~185k
       combos, ~0.9M rows), minutes. Plain fetch died at 300 s whatever this budget said (04-Nov-2026). */
    const budgetMs = isGrid(level) || isGc(level) ? 45 * 60_000 : 15 * 60_000;
    const r = await fetchCompat(aksMlUrl('/compute/auto-pr'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prRunId: runId, pairs, createdBy: by, useDelPend, dcStkRunId: dcDate ? runId : null,
        gridLevel: isGrid(level) || isGc(level) ? level : null }),
      signal: AbortSignal.timeout(budgetMs),
    });
    const text = await r.text();
    try { out = JSON.parse(text); } catch { out = { ok: false, error: text.slice(0, 2000) }; }
    if (!r.ok && out.ok !== false) out = { ok: false, error: out.detail ? JSON.stringify(out.detail).slice(0, 2000) : `ml-engine HTTP ${r.status}` };
  } catch (e) {
    out = { ok: false, error: e.name === 'TypeError' || e.name === 'TimeoutError' ? `ml-engine unreachable: ${e.message}` : e.message };
  }
  await sf.query(`UPDATE ${T_RUN} SET STATUS = '${out.ok ? 'DONE' : 'ERROR'}', ROWS_SAVED = ${Number(out.rows) || 0},
      COMBOS = ${Number(out.combos) || 0}, ELAPSED_MS = ${Number(out.elapsed_ms) || 0},
      DC_ALLOC = ${out.dc_alloc ? `'${esc(out.dc_alloc, 20)}'` : 'NULL'},
      ERROR_MSG = ${out.ok ? 'NULL' : `'${esc(out.error || 'failed', 4000)}'`}, COMPLETED_AT = ${NOW_IST}
    WHERE RUN_ID = ${runId}`);
  if (!out.ok) return fail(400, out.error || 'Auto PR failed', { runId: String(runId) });
  return { status: 200, json: { ok: true, runId: String(runId), level, rows: out.rows, combos: out.combos, months: out.months,
    elapsedMs: out.elapsed_ms, dcAlloc: out.dc_alloc || null } };
}

/* ── RUNS ────────────────────────────────────────────────────────────────── */
router.get('/auto-pr/runs', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  let level = null;
  if (req.query.level) { try { level = prLevel(req.query.level); } catch (e) { return res.status(400).json({ error: e.message }); } }
  const rows = await sf.query(`SELECT TO_VARCHAR(RUN_ID) AS RUN_ID, SOURCE, SRC_RUN_ID, PAIRS, USE_DEL_PEND, STATUS, ROWS_SAVED,
      COMBOS, ELAPSED_MS, ERROR_MSG, NOTE, STARTED_BY, TO_VARCHAR(STARTED_AT, 'YYYY-MM-DD HH24:MI') AS STARTED_AT,
      DC_STK_DATE, DC_LOCS, GRT_LOCS, COALESCE(GRID_LEVEL, 'MAJ') AS GRID_LEVEL, TO_VARCHAR(PIPELINE_ID) AS PIPELINE_ID, DC_ALLOC
    FROM ${T_RUN} ${level ? `WHERE COALESCE(GRID_LEVEL, 'MAJ') = '${level}'` : ''} ORDER BY RUN_ID DESC LIMIT 50`);
  res.json({ runs: rows.map(r => {
    const pairs = j(r.PAIRS) || [];
    return { ...r, PAIRS: pairs, DC_LOCS: j(r.DC_LOCS), GRT_LOCS: j(r.GRT_LOCS), MONTHS: pairs.map(p => labelOfMid(Number(String(p.monthDate).slice(0, 4)) * 100 + Number(String(p.monthDate).slice(5, 7)))) };
  }) });
}));

router.delete('/auto-pr/runs/:runId', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const run = Number(req.params.runId);
  if (!Number.isFinite(run)) return res.status(400).json({ error: 'Bad run id.' });
  await sf.query(`DELETE FROM ${T_OUT} WHERE RUN_ID = ${run}`);
  await sf.query(`DELETE FROM ${T_DCSTK} WHERE RUN_ID = ${run}`);
  await sf.query(`DELETE FROM ${T_RUN} WHERE RUN_ID = ${run}`);
  res.json({ ok: true });
}));

/* ── RESULT GRID ─────────────────────────────────────────────────────────── */
function gridWhere(q) {
  const run = Number(q.runId);
  if (!Number.isFinite(run)) throw Object.assign(new Error('runId is required.'), { status: 400 });
  const parts = [`RUN_ID = ${run}`];
  const s = String(q.search || '').trim();
  if (s) {
    const like = `'%${esc(s, 100)}%'`;
    parts.push(`(MAJ_CAT ILIKE ${like} OR GRID_VALUE ILIKE ${like} OR RDC_CD ILIKE ${like} OR SEG ILIKE ${like} OR DIV ILIKE ${like} OR SUB_DIV ILIKE ${like})`);
  }
  let f = {};
  try { f = q.filters ? JSON.parse(q.filters) : {}; } catch { f = {}; }
  for (const [col, vals] of Object.entries(f || {})) {
    if (!COLS.includes(col) || !Array.isArray(vals) || !vals.length) continue;
    const names = vals.filter(v => v !== '' && v != null).map(v => `'${esc(v)}'`);
    const or = [];
    if (names.length) or.push(`${filterKey(col)} IN (${names.join(', ')})`);
    if (vals.some(v => v === '' || v == null)) or.push(`${colExpr(col)} IS NULL`);
    if (or.length) parts.push(`(${or.join(' OR ')})`);
  }
  return `WHERE ${parts.join(' AND ')}`;
}

router.get('/auto-pr/result', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  let where;
  try { where = gridWhere(req.query); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const all = req.query.all === 'true';
  const limit = all ? 500000 : Math.min(5000, Math.max(1, parseInt(req.query.limit, 10) || 100));
  const page = all ? 1 : Math.max(1, parseInt(req.query.page, 10) || 1);
  const dir = String(req.query.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const lv = await sf.queryOne(`SELECT MAX(GRID_LEVEL) AS L FROM ${T_RUN} WHERE RUN_ID = ${Number(req.query.runId)}`).catch(() => null);
  const cols = isGrid(lv?.L) ? COLS : MAJ_COLS;
  const sort = cols.includes(req.query.sort) ? `${colExpr(req.query.sort)} ${dir} NULLS LAST` : 'RDC_CD, MAJ_CAT, GRID_VALUE, MONTH_ID';
  const sumCols = NUM_COLS.filter(c => !NO_SUM.has(c));
  const [rows, tot] = await Promise.all([
    sf.query(`SELECT ${cols.map(c => `${colExpr(c)} AS ${qid(c)}`).join(', ')} FROM ${T_OUT} ${where}
              ORDER BY ${sort} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, {}, { timeout: 600 }),
    sf.queryOne(`SELECT COUNT(*) AS N, ${sumCols.map(c => `SUM(${colExpr(c)}) AS ${qid(c)}`).join(', ')} FROM ${T_OUT} ${where}`),
  ]);
  const subtotals = Object.fromEntries(sumCols.map(c => [c, Number(tot?.[c] || 0)]));
  res.json({ data: rows, total: Number(tot?.N || 0), page, limit, columns: cols, naCols: [], totals: null, subtotals });
}));

router.get('/auto-pr/result/distinct', P_VIEW, asyncHandler(async (req, res) => {
  const col = req.query.col;
  if (!COLS.includes(col)) return res.json({ values: [], capped: false });
  let where;
  try { where = gridWhere({ ...req.query, filters: null, search: null }); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const s = String(req.query.search || '').trim();
  const rows = await sf.query(`SELECT DISTINCT ${filterKey(col)} AS V FROM ${T_OUT} ${where}
      ${s ? `AND ${filterKey(col)} ILIKE '%${esc(s, 100)}%'` : ''} ORDER BY 1 NULLS FIRST LIMIT 1000`);
  res.json({ values: rows.map(r => (r.V == null ? '' : String(r.V))), capped: rows.length === 1000 });
}));

/* ── PIVOT (the Sale Plan / Transfer In / Purchase pivot) ────────────────────
   Months across the top (MONTH_ID), the picked hierarchy down the side. `parts` =
   [{ session_id: Auto PR RUN_ID, months: [YYYYMM] }]. */
const PV = require('../../utils/dayWisePivotPeriod');
const PR_PV_DIMS = ['RDC_CD', 'RDC_NM', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'GRID_VALUE', 'SSN'];
const PR_PV_DIM_CFG = Object.fromEntries(PR_PV_DIMS.map(c => [c, { expr: `COALESCE(r.${qid(c)}, '')` }]));
const PR_PV_METRIC_CFG = Object.fromEntries(NUM_COLS.filter(c => !NO_SUM.has(c)).map(c => [c, `r.${qid(c)}`]));
const PR_PV_PERIOD = {
  dims: ['MONTH_ID', 'MONTH_NM'], periodKey: 'MONTH_ID', labelKey: 'MONTH_NM',
  sfExpr: 'r.MONTH_ID', sfMatch: { expr: 'r.MONTH_ID', lit: p => Number(p) },
  cmp: (a, b) => Number(a.num) - Number(b.num), labelRows: () => {},
};

function prPvScope(q) {
  let parts = [];
  try { parts = JSON.parse(q.parts || '[]'); } catch { parts = []; }
  const ors = (Array.isArray(parts) ? parts : []).map(x => {
    const run = Number(x.session_id);
    const ms = (Array.isArray(x.months) ? x.months : []).map(Number).filter(n => n >= 200001 && n <= 299912);
    return Number.isFinite(run) && run > 0 && ms.length ? `(r.RUN_ID = ${run} AND r.MONTH_ID IN (${ms.join(', ')}))` : null;
  }).filter(Boolean);
  if (!ors.length) return null;
  const w = [`(${ors.join(' OR ')})`];
  let cf = {};
  try { cf = q.col_filters ? JSON.parse(q.col_filters) : {}; } catch { cf = {}; }
  for (const [k, vals] of Object.entries(cf || {})) {
    if (!PR_PV_DIM_CFG[k] || !Array.isArray(vals) || !vals.length) continue;
    w.push(`${PR_PV_DIM_CFG[k].expr} IN (${vals.map(v => `'${esc(v, 200)}'`).join(', ')})`);
  }
  return w.join(' AND ');
}

async function prPvCtx(q) {
  const scopeWhere = prPvScope(q);
  if (!scopeWhere) throw Object.assign(new Error('Pick at least one month.'), { status: 400 });
  const ctx = { table: T_OUT, fy: '', sessionId: '', months: [], period: PR_PV_PERIOD, dialect: PV.SF_DIALECT,
    dimCfg: PR_PV_DIM_CFG, metricCfg: PR_PV_METRIC_CFG, scopeWhere };
  const rows = await sf.query(PV.pivotPeriodsSql(ctx));
  const periods = rows.map(r => r.P).filter(p => p != null).map(Number).sort((a, b) => a - b);
  return { ctx, periods };
}

router.get('/auto-pr/pivot', P_VIEW, asyncHandler(async (req, res) => {
  let c;
  try { c = await prPvCtx(req.query); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const { ctx, periods } = c;
  const built = PV.buildPivotLongSql(req.query, { ...ctx, periods });
  if (built.error) return res.status(400).json({ error: built.error });
  const wantTotals = req.query.with_totals === '1';
  const [keyRows, totalsLong] = await Promise.all([
    sf.query(built.keysSql, {}, { timeout: 600 }),
    wantTotals ? sf.query(built.totalsSql, {}, { timeout: 600 }) : Promise.resolve([]),
  ]);
  const cellRows = keyRows.length ? await sf.query(built.cellsSql, {}, { timeout: 600 }) : [];
  res.json({
    rows: PV.foldPivotRows(keyRows, cellRows, { ...built, periods }),
    periods: periods.map(p => ({ num: String(p), label: labelOfMid(p) })),
    totals: wantTotals ? PV.foldPivotTotals(totalsLong, { ...built, periods }) : null,
    total_rows: Number(keyRows[0]?._TOTAL_ROWS ?? keyRows.length),
    limit: built.limit, page: Math.floor(built.offset / built.limit) + 1,
  });
}));

router.get('/auto-pr/pivot-values', P_VIEW, asyncHandler(async (req, res) => {
  const col = String(req.query.col || '').toUpperCase();
  const scope = prPvScope(req.query);
  if (!PR_PV_DIM_CFG[col] || !scope) return res.json([]);
  const rows = await sf.query(`SELECT DISTINCT ${PR_PV_DIM_CFG[col].expr} AS V FROM ${T_OUT} r
      WHERE ${scope} ORDER BY 1 LIMIT 5000`, {}, { timeout: 300 });
  res.json(rows.map(r => r.V).filter(v => v != null && v !== ''));
}));

const prPivotExport = csv => asyncHandler(async (req, res) => {
  let c;
  try { c = await prPvCtx(req.query); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const { ctx, periods } = c;
  const built = PV.buildPivotPageSql(req.query, { ...ctx, periods, cellCap: PV.PIVOT_EXPORT_CELL_CAP, round: true });
  if (built.error) return res.status(built.cells ? 413 : 400).json({ error: built.error, hint: built.hint });
  const { streamPivotExport, streamPivotCsv } = require('./salePlan').pivotStreams;
  await (csv ? streamPivotCsv : streamPivotExport)(res, {
    sql: built.allSql, dimKeys: built.dimKeys, metricKeys: built.metricKeys, periods, period: ctx.period,
    labelOf: k => k, periodLabel: labelOfMid,
    sheetName: 'Pivot', filename: csv ? 'AutoPrPivot.csv' : 'AutoPrPivot.xlsx',
  });
});
router.get('/auto-pr/pivot-export', P_VIEW, prPivotExport(false));
router.get('/auto-pr/pivot-export-csv', P_VIEW, prPivotExport(true));

/* ── AUTO PR AFTER GENERATE (user, 03-Nov-2026) ─────────────────────────────
   Every successful Auto Sale Generate - MAJ CAT (autoSaleNew.js, the page and the 06:45 daily run) and
   every Sub-Grid level (autoSaleGrid.js) - runs Auto PR on that run: source RUN, the run's level, and the
   DC stock date / locations / delivery pending saved on Configuration > DC stock (Auto PR) (params.autoPr;
   no date = the MSA GRT upload). A saved date no longer on DC Stock falls back to the upload. One at a time, in order (a process-wide
   queue); an Auto PR already running (409) is waited for. AKS_AUTO_PR_ON_GENERATE=0 turns it off. */
let afterGenQueue = Promise.resolve();
const pause = ms => new Promise(r => setTimeout(r, ms));
function autoPrAfterGenerate(level, saleRunId, by, opts = {}) {
  if (process.env.AKS_AUTO_PR_ON_GENERATE === '0') return;
  afterGenQueue = afterGenQueue.then(async () => {
    const o = opts || {};
    let dcStkDate = o.dcStkDate || null;
    if (dcStkDate) {
      const ok = await sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_DC_META} WHERE AS_OF_DT = '${esc(dcStkDate, 10)}'`).catch(() => null);
      if (!Number(ok?.N)) { console.warn(`[auto-pr] DC stock date ${dcStkDate} is no longer on DC Stock - using the MSA GRT upload`); dcStkDate = null; }
    }
    const body = { level, source: 'RUN', runId: String(saleRunId), useDelPend: o.useDelPend !== false,
      ...(dcStkDate ? { dcStkDate, dcLocs: o.dcLocs, grtLocs: o.grtLocs } : {}),
      note: `Auto: after Generate run ${saleRunId}` };
    for (let i = 0; i < 40; i++) {                       // up to ~20 min behind another Auto PR
      const r = await executeAutoPr(body, by || 'system');
      if (r.status !== 409) {
        console.log(`[auto-pr] after Generate ${level} run ${saleRunId}: ${r.status === 200 ? `run ${r.json.runId}, ${r.json.rows} rows` : `failed - ${r.json?.error}`}`);
        return;
      }
      await pause(30_000);
    }
    console.warn(`[auto-pr] after Generate ${level} run ${saleRunId}: gave up waiting for the Auto PR in progress`);
  }).catch(e => console.error(`[auto-pr] after Generate ${level} run ${saleRunId}: ${e.message}`));
}

module.exports = router;
module.exports.executeAutoPr = executeAutoPr;
module.exports.autoPrAfterGenerate = autoPrAfterGenerate;
module.exports.PR_LEVELS = PR_LEVELS;
module.exports.GC_LEVELS = GC_LEVELS;
module.exports.T_RUN = T_RUN;
module.exports.T_OUT = T_OUT;
module.exports._test = { ensureTables, resolvePairs, gridWhere, prPvCtx, COLS, prLevel };
