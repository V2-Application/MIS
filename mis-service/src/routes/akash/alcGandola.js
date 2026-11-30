'use strict';
/* ============================================================================
   akash/alcGandola.js — SNOWFLAKE > Allocation Gandola API  (/api/aks-alc)
   ----------------------------------------------------------------------------
   The dynamic ALC FIX engine (stock-based gondola fix per Store x MAJ_CAT).
   The engine itself runs in ml-engine (/aks/alc-gandola, app/worker/
   alc_gandola_sf.py + alc_gandola_passes.py); this route starts runs there and
   reads the results from Snowflake.

     GET  /options              RDCs (latest approved ARS session), strategies,
                                    snapshots, default run date
     POST /run                  start a run          (alc_gandola_run:manage)
     GET  /jobs/:id             job status (ml-engine), falls back to ALC_RUN
     GET  /runs                 recent runs with KPIs
     GET  /runs/:id             one run: KPIs, warnings, pass summary per RDC
     GET  /runs/:id/result      result grid: filters, sort, paging
     GET  /runs/:id/distinct    filter values for one column
     GET  /runs/:id/row         one Store x MJ: result row + pass-by-pass log
     GET  /runs/:id/export      .xlsx: Summary, Passes, Result (filters apply)
     GET  /sources              active source map (Info page)
     GET  /params               parameter definitions + overrides (Info page)
     GET  /strategy?id=&v=      one strategy and its passes (Info page)

   READ-ONLY on every source table. Runs write only AKS_OPS / AKS_GOLD ALC_*
   (db-scripts/411-415): MSA, stock and the masters are never changed, and
   nothing here approves a run.
   ========================================================================== */

const express = require('express');
const ExcelJS = require('exceljs');
const sf = require('../../db/snowflake');
const { requireAuth } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const { aksMlPost, aksMlGet } = require('./aksMlEngine');

const router = express.Router();
// One route needs no login: the one-time 'Open in Excel' link (see export-link below).
const publicRouter = express.Router();
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
router.use(requireAuth);

const P_VIEW = requirePermission('alc_gandola:view');
const P_RUN  = requirePermission('alc_gandola_run:manage');

const T_RUN   = 'V2RETAIL.AKS_OPS.ALC_RUN';
const T_SNAP  = 'V2RETAIL.AKS_OPS.ALC_SNAPSHOT';
const T_STRAT = 'V2RETAIL.AKS_OPS.ALC_STRATEGY';
const T_PASS  = 'V2RETAIL.AKS_OPS.ALC_STRATEGY_PASS';
const T_RES   = 'V2RETAIL.AKS_GOLD.ALC_RESULT';
const T_LOG   = 'V2RETAIL.AKS_GOLD.ALC_RUN_PASS_LOG';
const T_SUM   = 'V2RETAIL.AKS_GOLD.ALC_PASS_SUMMARY';
const T_ARS   = 'V2RETAIL.BRONZE.ARS_GRID_MJ';

const actor = req => (req.user && (req.user.username || req.user.email)) || 'system';
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const isCode = s => /^[A-Z0-9_]{1,60}$/.test(String(s || ''));
const intOr = (v, d) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : d);
const parseJson = v => { if (v == null) return null; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };

/* Result columns: key, label, sheet column, kind. The grid, the distinct filter
   and the export all read this list, so a column cannot be shown but not
   filtered, or exported under a different name. */
const COLS = [
  ['RDC_CD', 'RDC', 'C', 'text'], ['ST_CD', 'Store', 'A', 'text'], ['FLR', 'Floor', 'I', 'text'],
  ['SEG', 'SEG', 'J', 'text'], ['DIV', 'DIV', 'K', 'text'], ['SUB_DIV', 'Sub-div', 'M', 'text'],
  ['MAJ_CAT', 'MJ', 'O', 'text'], ['SSN', 'SSN', 'N', 'text'], ['ST_STAT', 'Store status', 'AA', 'text'],
  ['PRIORITY', 'Priority', 'BT', 'text'],
  ['IS_GM', 'GM row', '—', 'num'],
  ['BGT_FIX', 'Budget fix', 'BP', 'num'], ['AUTO_FIX', 'Auto fix', 'BS', 'num'],
  ['CART_FIX', 'C-ART fix', 'FB', 'num'], ['BGT_FIX_AFT_CART', 'Budget after C-ART', 'FE', 'num'],
  ['AUTO_FIX_AFT_CART', 'Auto after C-ART', 'FF', 'num'], ['AUTO_BLEND_FIX', 'Auto blend', 'FR', 'num'],
  ['ST_STK_Q', 'Store stock', 'EN', 'num'], ['DAYS_COVER', 'Cover days', 'DC', 'num'],
  ['SALES_PD', 'Sales / day', 'DN', 'num'], ['SALES_PD_N15', 'Sales / day, next 15', 'DO', 'num'],
  ['DISP_Q_PER_FIX', 'Disp qty / gondola', 'AV', 'num'], ['DISP_Q', 'Display qty', 'BY', 'num'],
  ['MBQ', 'MBQ', 'EH', 'num'], ['MBQ_PER_FIX', 'MBQ / fix', 'EI', 'num'],
  ['MSA_LEFT_Q_MJ', 'MSA avail (MJ)', 'ED', 'num'],
  ['STK_FIX', 'Stock fix', 'FH', 'num'], ['EXCESS_STK_Q', 'Excess stock', 'FI', 'num'],
  ['REV_MAX_FIX', 'Revised max', 'FJ', 'num'], ['N15_SALES_FIX', 'Next-15 sales fix', 'FK', 'num'],
  ['MAX_FIX_CAP', 'Fix cap', 'FL', 'num'], ['STK_FIX_CAPPED', 'Stock fix, capped', 'FM', 'num'],
  ['STK_FIX_ROUND', 'Stock fix (R)', 'FN', 'num'], ['SHORT_VS_BGT', 'Short vs budget', 'FT', 'num'],
  ['MBQ_PER_FIX_MJ', 'MBQ / fix (MJ)', 'FY', 'num'], ['MSA_FIX_MJ', 'MSA fix (MJ)', 'FZ', 'num'],
  ['CEILING_FIX', 'Ceiling', 'GA', 'num'], ['START_FIX', 'Start fix', 'GC', 'num'],
  ['FLR_FIX_AFT_CART', 'Floor fixtures', 'FD', 'num'], ['FLR_BAL_START', 'Floor bal (start)', 'GE', 'num'],
  ['FIX_AFT_PASSES', 'After passes', 'TD', 'num'], ['MSA_HOLD_Q_MJ', 'MSA held (MJ)', 'JQ', 'num'],
  ['LEFTOVER_FIX', 'After leftover', 'TN', 'num'], ['GM_INACT_FIX', 'After GM inactive', 'UH', 'num'],
  ['ALGO_FIX', 'Algo fix', 'WG', 'num'],
  ['FINAL_FIX', 'FINAL FIX', 'XA', 'num'],
  ['BRK_STK', 'From store stock', 'XI', 'num'], ['BRK_CART', 'From C-ART', 'XJ', 'num'],
  ['BRK_ST_EXCESS', 'Store excess', 'XK', 'num'], ['BRK_MIN_ACC', 'Min accessory', 'XL', 'num'],
  ['BRK_MSA', 'MSA (to budget)', 'XM', 'num'], ['BRK_MSA_EXCESS', 'MSA (over budget)', 'XN', 'num'],
  ['FULL_FLR_FIX', 'Full-floor fix', 'ZC', 'num'], ['FULL_FLR_DISP_Q', 'Full-floor disp qty', 'ZG', 'num'],
  ['REV_ALC_FIX', 'Revised ALC fix', 'ZU', 'num'], ['REV_ALC_DISP_Q', 'Revised disp qty', 'ZX', 'num'],
];
const COL_KEYS = new Set(COLS.map(c => c[0]));
const TEXT_KEYS = new Set(COLS.filter(c => c[3] === 'text').map(c => c[0]));
const qcol = k => (k === 'DIV' ? '"DIV"' : k);

/* WHERE for a run's result from the query string. Text filters are exact
   IN-lists (comma separated), `q` is a store / MJ search, `diff` = only rows
   whose final fix differs from the budget by at least N gondolas. */
function whereFor(runId, q) {
  const parts = [`RUN_ID = ${runId}`];
  const params = {};
  let i = 0;
  for (const k of TEXT_KEYS) {
    const raw = q[k] ?? q[k.toLowerCase()];
    if (raw == null || raw === '') continue;
    const vals = String(raw).split(',').map(s => s.trim()).filter(Boolean).slice(0, 500);
    if (!vals.length) continue;
    const names = vals.map(v => { const n = `f${i++}`; params[n] = v; return `@${n}`; });
    parts.push(`${qcol(k)} IN (${names.join(', ')})`);
  }
  if (q.q) { params.qq = `%${String(q.q).toUpperCase()}%`; parts.push('(ST_CD ILIKE @qq OR MAJ_CAT ILIKE @qq)'); }
  if (q.bgt === 'with') parts.push('BGT_FIX > 0');
  if (q.bgt === 'without') parts.push('NVL(BGT_FIX, 0) = 0');
  if (q.changed === '1') parts.push('NVL(FINAL_FIX, 0) <> NVL(START_FIX, 0)');
  if (Number(q.diff) > 0) parts.push(`ABS(NVL(FINAL_FIX, 0) - NVL(BGT_FIX, 0)) >= ${Number(q.diff)}`);
  return { where: parts.join(' AND '), params };
}

async function runOr404(res, id) {
  const run = await sf.queryOne(`SELECT * FROM ${T_RUN} WHERE RUN_ID = ${id}`);
  if (!run) { res.status(404).json({ error: `Run ${id} not found.` }); return null; }
  return run;
}

/* ── options ────────────────────────────────────────────────────────────── */
router.get('/options', P_VIEW, asyncHandler(async (_req, res) => {
  const [rdcs, strategies, snapshots] = await Promise.all([
    sf.query(`SELECT RDC AS RDC_CD, MAX(SESSION_ID) AS SESSION_ID, COUNT(DISTINCT WERKS) AS STORES
              FROM ${T_ARS}
              WHERE SESSION_ID = (SELECT MAX(SESSION_ID) FROM ${T_ARS} g2 WHERE g2.RDC = ${T_ARS}.RDC
                                   AND g2.SESSION_ID IS NOT NULL AND g2.APPROVED_AT IS NOT NULL)
              GROUP BY RDC ORDER BY RDC`),
    sf.query(`SELECT s.STRATEGY_ID, s.VERSION, s.NAME, s.STATUS, s.IS_LOCKED, s.NOTE,
                     ARRAY_TO_STRING(s.RDC_SCOPE, ',') AS RDC_SCOPE,
                     (SELECT COUNT(*) FROM ${T_PASS} p WHERE p.STRATEGY_ID = s.STRATEGY_ID
                        AND p.VERSION = s.VERSION AND p.ENABLED) AS PASSES
              FROM ${T_STRAT} s WHERE s.STATUS IN ('ACTIVE', 'DRAFT') ORDER BY s.STRATEGY_ID, s.VERSION DESC`),
    sf.query(`SELECT SNAPSHOT_ID, RDC_CD, RUN_DATE, ARRAY_TO_STRING(RDC_LIST, ',') AS RDC_LIST, ROWS_ST_MJ,
                     CREATED_BY, CREATED_AT
              FROM ${T_SNAP} WHERE STATUS = 'READY' ORDER BY SNAPSHOT_ID DESC LIMIT 20`),
  ]);
  res.json({ rdcs, strategies, snapshots, today: new Date().toISOString().slice(0, 10) });
}));

/* ── run ───────────────────────────────────────────────────────────────── */
router.post('/run', P_RUN, asyncHandler(async (req, res) => {
  const b = req.body || {};
  const rdc = String(b.rdc || 'ALL').toUpperCase();
  if (rdc !== 'ALL' && !isCode(rdc)) return res.status(400).json({ error: 'rdc must be ALL or an RDC code.' });
  if (b.runDate && !isDate(b.runDate)) return res.status(400).json({ error: 'runDate must be YYYY-MM-DD.' });
  const strategyId = String(b.strategyId || 'DH24_DEFAULT').toUpperCase();
  if (!isCode(strategyId)) return res.status(400).json({ error: 'Bad strategy id.' });
  const body = {
    rdc, run_date: b.runDate || null, strategy_id: strategyId,
    strategy_version: intOr(b.strategyVersion, 1),
    snapshot_id: b.snapshotId ? intOr(b.snapshotId, null) : null,
    user: actor(req),
  };
  return aksMlPost(res, '/alc-gandola/run', body, { timeoutMs: 60_000 });
}));

router.get('/jobs/:id', P_VIEW, asyncHandler(async (req, res) => {
  const id = String(req.params.id);
  if (!/^alc-[0-9a-f]{6,}$/.test(id)) return res.status(400).json({ error: 'Bad job id.' });
  return aksMlGet(res, `/alc-gandola/jobs/${id}`, { timeoutMs: 20_000 });
}));

/* ── runs ──────────────────────────────────────────────────────────────── */
router.get('/runs', P_VIEW, asyncHandler(async (req, res) => {
  const limit = Math.min(intOr(req.query.limit, 30), 200);
  const rows = await sf.query(
    `SELECT RUN_ID, RDC_CD, ARRAY_TO_STRING(RDC_LIST, ',') AS RDC_LIST, RUN_DATE, SNAPSHOT_ID, STRATEGY_ID,
            STRATEGY_VERSION, STATUS, CURRENT_STEP, ROWS_OUT, KPIS, STARTED_BY, STARTED_AT, COMPLETED_AT,
            LEFT(ERROR_MSG, 500) AS ERROR_MSG
     FROM ${T_RUN} ORDER BY RUN_ID DESC LIMIT ${limit}`);
  res.json({ runs: rows.map(r => ({ ...r, KPIS: parseJson(r.KPIS) })) });
}));

router.get('/runs/:id', P_VIEW, asyncHandler(async (req, res) => {
  const id = intOr(req.params.id, NaN);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad run id.' });
  const run = await runOr404(res, id);
  if (!run) return;
  const passes = await sf.query(
    `SELECT s.SEQ, s.PASS_CODE, s.TEMPLATE, s.RDC_CD, s.ROWS_ELIGIBLE, s.ROWS_CHANGED, s.FIX_ADDED,
            s.MSA_FIX_USED, s.SHORT_LEFT, s.DURATION_MS, p.LABEL, p.PCT, p.SHEET_COLS
     FROM ${T_SUM} s
     LEFT JOIN ${T_PASS} p ON p.STRATEGY_ID = @sid AND p.VERSION = @sv AND p.SEQ = s.SEQ
     WHERE s.RUN_ID = ${id} ORDER BY s.SEQ, s.RDC_CD`,
    { sid: run.STRATEGY_ID, sv: run.STRATEGY_VERSION });
  res.json({
    run: { ...run, KPIS: parseJson(run.KPIS), INVARIANT_ERRORS: parseJson(run.INVARIANT_ERRORS),
           PARAMS_RESOLVED: parseJson(run.PARAMS_RESOLVED), RDC_LIST: parseJson(run.RDC_LIST) || run.RDC_LIST },
    passes,
    columns: COLS.map(([key, label, sheet, kind]) => ({ key, label, sheet, kind })),
  });
}));

router.get('/runs/:id/result', P_VIEW, asyncHandler(async (req, res) => {
  const id = intOr(req.params.id, NaN);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad run id.' });
  const { where, params } = whereFor(id, req.query);
  const sort = COL_KEYS.has(String(req.query.sort)) ? qcol(String(req.query.sort)) : 'FINAL_FIX';
  const dir = String(req.query.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const limit = Math.min(Math.max(intOr(req.query.limit, 100), 1), 1000);
  const offset = Math.max(intOr(req.query.offset, 0), 0);
  const [rows, tot] = await Promise.all([
    sf.query(`SELECT ${COLS.map(c => qcol(c[0])).join(', ')} FROM ${T_RES} WHERE ${where}
              ORDER BY ${sort} ${dir} NULLS LAST, ST_CD, MAJ_CAT LIMIT ${limit} OFFSET ${offset}`, params),
    sf.queryOne(`SELECT COUNT(*) AS N, SUM(BGT_FIX) AS BGT, SUM(START_FIX) AS START_, SUM(FINAL_FIX) AS FINAL_,
                        SUM(REV_ALC_FIX) AS ZU, SUM(BRK_STK) AS STK, SUM(BRK_MSA + BRK_MSA_EXCESS) AS MSA
                 FROM ${T_RES} WHERE ${where}`, params),
  ]);
  res.json({ rows, total: Number(tot?.N || 0), totals: tot, limit, offset });
}));

router.get('/runs/:id/distinct', P_VIEW, asyncHandler(async (req, res) => {
  const id = intOr(req.params.id, NaN);
  const col = String(req.query.col || '');
  if (!Number.isFinite(id) || !TEXT_KEYS.has(col)) return res.status(400).json({ error: 'Bad run id or column.' });
  const rows = await sf.query(`SELECT DISTINCT ${qcol(col)} AS V FROM ${T_RES} WHERE RUN_ID = ${id} AND ${qcol(col)} IS NOT NULL
                               ORDER BY 1 LIMIT 2000`);
  res.json({ values: rows.map(r => r.V) });
}));

router.get('/runs/:id/row', P_VIEW, asyncHandler(async (req, res) => {
  const id = intOr(req.params.id, NaN);
  const st = String(req.query.st || '').toUpperCase();
  const mj = String(req.query.mj || '').toUpperCase();
  if (!Number.isFinite(id) || !st || !mj) return res.status(400).json({ error: 'run id, st and mj are required.' });
  const [row, log] = await Promise.all([
    sf.queryOne(`SELECT * FROM ${T_RES} WHERE RUN_ID = ${id} AND ST_CD = @st AND MAJ_CAT = @mj`, { st, mj }),
    sf.query(`SELECT l.SEQ, l.PASS_CODE, l.TARGET_FIX, l.FIX_BEFORE, l.SHORT_FIX, l.MSA_SHARE, l.ADD_FIX, l.FIX_AFTER,
                     l.MSA_LEFT_MJ, l.FLOOR_BAL
              FROM ${T_LOG} l WHERE l.RUN_ID = ${id} AND l.ST_CD = @st AND l.MAJ_CAT = @mj ORDER BY l.SEQ`, { st, mj }),
  ]);
  if (!row) return res.status(404).json({ error: 'Row not found in this run.' });
  res.json({ row, log });
}));

/* ── reference (Info page) — read only ───────────────────────────────── */
router.get('/sources', P_VIEW, asyncHandler(async (_req, res) => {
  const rows = await sf.query(
    `SELECT INPUT_CODE, VERSION, INPUT_LABEL, SHEET_COLS, GRAIN, SOURCE_OBJECT, SOURCE_COLUMN, AGG_METHOD,
            UNIT_FACTOR, FILTER_CODE, DATE_COLUMN, MAX_AGE_DAYS, REQUIRED, NOTE, UPDATED_BY, UPDATED_AT
     FROM V2RETAIL.AKS_OPS.ALC_SOURCE_MAP WHERE ACTIVE
     QUALIFY ROW_NUMBER() OVER (PARTITION BY INPUT_CODE ORDER BY VERSION DESC) = 1
     ORDER BY GRAIN, INPUT_CODE`);
  res.json({ sources: rows });
}));

router.get('/params', P_VIEW, asyncHandler(async (_req, res) => {
  const [defs, values] = await Promise.all([
    sf.query(`SELECT PARAM_CODE, LABEL, GROUP_NAME, DATA_TYPE, MIN_VAL, MAX_VAL, DEFAULT_VALUE,
                     ARRAY_TO_STRING(ALLOWED_SCOPES, ', ') AS ALLOWED_SCOPES, SHEET_REF, HELP_TEXT, SORT_ORDER
              FROM V2RETAIL.AKS_OPS.ALC_PARAM_DEF ORDER BY SORT_ORDER, PARAM_CODE`),
    sf.query(`SELECT PARAM_CODE, SCOPE_TYPE, SCOPE_KEY, RDC_CD, VALUE, VALID_FROM, VALID_TO, NOTE, SET_BY
              FROM V2RETAIL.AKS_OPS.ALC_PARAM_VALUE ORDER BY PARAM_CODE, SCOPE_TYPE, SCOPE_KEY, VALID_FROM DESC`),
  ]);
  res.json({ params: defs.map(d => ({ ...d, DEFAULT_VALUE: parseJson(d.DEFAULT_VALUE) })),
             overrides: values.map(v => ({ ...v, VALUE: parseJson(v.VALUE) })) });
}));

router.get('/strategy', P_VIEW, asyncHandler(async (req, res) => {
  const id = String(req.query.id || 'DH24_DEFAULT').toUpperCase();
  const v = intOr(req.query.v, 1);
  if (!isCode(id)) return res.status(400).json({ error: 'Bad strategy id.' });
  const [strategy, passes] = await Promise.all([
    sf.queryOne(`SELECT STRATEGY_ID, VERSION, NAME, STATUS, IS_LOCKED, ARRAY_TO_STRING(RDC_SCOPE, ',') AS RDC_SCOPE,
                        ROUNDING_PROFILE, NOTE, CREATED_BY, CREATED_AT
                 FROM ${T_STRAT} WHERE STRATEGY_ID = @id AND VERSION = ${v}`, { id }),
    sf.query(`SELECT SEQ, PASS_CODE, LABEL, TEMPLATE, BASIS, PCT, ALT_PCT, ALT_FILTER_JSON, HEADROOM_PCT, MIN_STEP,
                     DISP_MBQ_PCT, HOLD_DAYS, LEVEL_CODE, FILL_MODE, MSA_RATION, FLOOR_PRORATA, NEED_MSA_LEFT,
                     MIN_FLOOR_FREE, CAP_RULE, KEEP_MAX_PREV, FILTER_JSON, ENABLED, SHEET_COLS, NOTE
              FROM ${T_PASS} WHERE STRATEGY_ID = @id AND VERSION = ${v} ORDER BY SEQ`, { id }),
  ]);
  if (!strategy) return res.status(404).json({ error: `Strategy ${id} v${v} not found.` });
  res.json({ strategy, passes: passes.map(p => ({ ...p, FILTER_JSON: parseJson(p.FILTER_JSON),
                                                  ALT_FILTER_JSON: parseJson(p.ALT_FILTER_JSON) })) });
}));

/* ── export: EVERY column, one row per Store x MJ ───────────────────────────
   Groups, in engine order:
     Identity       store, MJ, RDC, floor, hierarchy
     Source input   every frozen snapshot input (ALC_SNAP_INPUT) + RDC x MJ inputs
                    (ALC_SNAP_INPUT_MJ) — what the run actually read
     Calculated     pre-steps (targets, stock and demand, C-ART, stock-based fix)
     Pass           the fix after each pass (sheet "ST-MJ FIX @ R-OFF" columns)
     Output         final fix, breakup, full-floor, revised ALC fix
     Excel / Diff   only for a run on an EXCEL snapshot: the workbook's own value
                    and engine − workbook, next to each other (parity review)
   Header rows (xlsx): 1 group · 2 sheet column · 3 label · 4 field. CSV: one
   header row "group: label [sheet]". Filters from the result grid apply. */
const SNAP_COLS = [
  ['ST_NM', 'Store name', 'B', 'text'], ['STATE', 'State', 'D', 'text'], ['ST_OP_DT', 'Opening date', 'AC', 'text'],
  ['ST_AREA', 'Store area', 'AG', 'num'], ['CLUSTER', 'Cluster', '—', 'text'], ['HUB_CD', 'Hub', '—', 'text'],
  ['BGT_FIX_CAP', 'Budget-fix cap', 'AB', 'text'], ['BK_FLD', 'Book-fold', 'AI', 'text'], ['FEST_STAT', 'Puja status', 'AS', 'text'],
  ['MJ_TYP', 'MJ type', 'AD', 'text'], ['MJ_STAT', 'MJ status', 'AX', 'text'],
  ['FITMENT_FLR', 'Fitment floor', 'E', 'text'], ['MRST_FLR', 'MRST floor', 'F', 'text'], ['INACT_FLR', 'Inactive floor', 'G', 'text'],
  ['INPUT_FLR', 'Manual floor', 'H', 'text'], ['FLR_FIX', 'Floor fixture target', 'AE', 'num'], ['FLR_AREA', 'Floor area', 'AF', 'num'],
  ['ACC_DENSITY', 'Accessory density', 'AO', 'num'], ['DISP_Q_PER_FIX', 'Disp qty / fix (input)', 'AP', 'num'],
  ['DISP_PCT', 'Disp %', 'AU', 'num'], ['MIN_FIX_ACC', 'Min fix (acc density)', 'AW', 'num'], ['GM_MODEL_INACT', 'GM model (inactive)', 'AY', 'num'],
  ['MIN_FIX', 'Min fix', 'AZ', 'num'], ['MAX_FIX', 'Max fix', 'BB', 'num'], ['CART_REMOVAL', 'C-ART removal', 'BC', 'text'],
  ['DISC_AREA_PCT', 'Discount area %', 'EV', 'num'], ['TS_DISP_Q', 'TS disp qty', 'BV', 'num'], ['IG_DISP_Q', 'IG disp qty', 'BW', 'num'],
  ['TW_DISP_Q', 'TW disp qty', 'BX', 'num'], ['DISC_TABLE_DISP_Q', 'Disc-table disp qty', 'EP', 'num'],
  ['OLD_ALC_FIX', 'Old allocation fix', 'BM', 'num'], ['BGT_FIX_RAW', 'Budget fix (raw)', 'BO', 'num'],
  ['AUTO_FIX_L7', 'Auto fix last 7 days', 'BQ', 'num'], ['STR_CAP_FIX', 'Next-4-month STR cap', 'BR', 'num'],
  ['STR_30D', '30-day STR', 'CC', 'num'], ['STK_0001', 'Stock 0001', 'CD', 'num'], ['STK_0002', 'Stock 0002', 'CE', 'num'],
  ['STK_0005', 'Stock 0005', 'CF', 'num'], ['STK_0006', 'Stock 0006', 'CG', 'num'], ['STK_PTL', 'PTL stock', 'CH', 'num'],
  ['STK_INTRA', 'Intra stock', 'CI', 'num'], ['STK_V07', 'V07 stock', 'CJ', 'num'], ['STK_PRD_DW01', 'PRD DW01', 'CK', 'num'],
  ['STK_STO_DH24', 'STO DH24', 'CL', 'num'], ['STK_STO_DW01', 'STO DW01', 'CM', 'num'], ['STK_INTRA_PRD', 'Intra PRD', 'CN', 'num'],
  ['STK_HUB_PRD', 'Hub PRD', 'CO', 'num'], ['GRT_ALLOC_Q', 'GRT alloc qty', 'CQ', 'num'], ['PEND1_ALLOC_Q', 'Pending alloc', 'CR', 'num'],
  ['PEND2_ALLOC_Q', 'Pending alloc 2', 'CS', 'num'], ['NB_STK', 'NB stock', 'CT', 'num'], ['CART_STK_Q', 'C-ART stock', 'CU', 'num'],
  ['PROJ_GRT_STK', 'Projected GRT stock', 'CV', 'num'], ['STK_CONS_PCT', 'Stock-cover %', 'CB', 'num'], ['HOLD_Q', 'Hold qty', 'DT', 'num'],
  ['INT_PRD_DAYS', 'Cover days (store)', 'CZ', 'num'], ['SALE_COVER_DAYS', 'Sale cover days', 'DA', 'num'], ['FLAT_DAYS', 'Flat days', 'DB', 'num'],
  ['CM_BGT_DAYS', 'CM budget days', 'DD', 'num'], ['NM_BGT_DAYS', 'NM budget days', 'DE', 'num'],
  ['CM_RMN_DAYS', 'CM remaining days', 'DF', 'num'], ['NM_RMN_DAYS', 'NM remaining days', 'DG', 'num'],
  ['CM_AUTO_PD', 'CM auto sale / day', 'DH', 'num'], ['NM_AUTO_PD', 'NM auto sale / day', 'DI', 'num'],
  ['CM_SALES_PCT', 'CM sales % from alloc', 'DJ', 'num'], ['NM_SALES_PCT', 'NM sales % from alloc', 'DK', 'num'],
];
const MJ_COLS = [
  ['MSA_V02_Q', 'MSA V02 (MJ)', 'DQ', 'num'], ['MSA_V01_Q', 'MSA V01 (MJ)', 'DR', 'num'], ['HOLD_Q_MJ', 'Hold qty (MJ)', 'DU', 'num'],
  ['PROC_GRT_Q', 'Processed GRT (MJ)', 'DW', 'num'], ['GRT_MBQ_PCT', 'GRT-MBQ %', 'DX', 'num'],
  ['PEND_ALLOC_Q_MJ', 'Pending alloc (MJ)', 'EB', 'num'], ['PO_PEND_Q', 'PO pending (MJ)', 'EC', 'num'],
];
const ID_KEYS = ['RDC_CD', 'ST_CD', 'FLR', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN', 'ST_STAT', 'PRIORITY', 'IS_GM'];
const OUT_KEYS = new Set(['FIX_AFT_PASSES', 'MSA_HOLD_Q_MJ', 'LEFTOVER_FIX', 'GM_INACT_FIX', 'ALGO_FIX', 'FINAL_FIX', 'BRK_STK',
  'BRK_CART', 'BRK_ST_EXCESS', 'BRK_MIN_ACC', 'BRK_MSA', 'BRK_MSA_EXCESS', 'FULL_FLR_FIX', 'FULL_FLR_DISP_Q', 'REV_ALC_FIX', 'REV_ALC_DISP_Q']);
// engine column -> sheet column, for the Excel / Diff pair on a parity run
const PARITY_PAIRS = { BGT_FIX: 'BP', AUTO_FIX: 'BS', CART_FIX: 'FB', BGT_FIX_AFT_CART: 'FE', AUTO_FIX_AFT_CART: 'FF',
  AUTO_BLEND_FIX: 'FR', ST_STK_Q: 'EN', DAYS_COVER: 'DC', SALES_PD: 'DN', SALES_PD_N15: 'DO', DISP_Q_PER_FIX: 'AV', DISP_Q: 'BY',
  MBQ: 'EH', MBQ_PER_FIX: 'EI', MSA_LEFT_Q_MJ: 'ED', STK_FIX: 'FH', EXCESS_STK_Q: 'FI', REV_MAX_FIX: 'FJ', N15_SALES_FIX: 'FK',
  MAX_FIX_CAP: 'FL', STK_FIX_CAPPED: 'FM', STK_FIX_ROUND: 'FN', SHORT_VS_BGT: 'FT', MBQ_PER_FIX_MJ: 'FY', MSA_FIX_MJ: 'FZ',
  CEILING_FIX: 'GA', START_FIX: 'GC', FLR_FIX_AFT_CART: 'FD', FLR_BAL_START: 'GE', MSA_HOLD_Q_MJ: 'JQ', FIX_AFT_PASSES: 'TD',
  LEFTOVER_FIX: 'TN', GM_INACT_FIX: 'UH', ALGO_FIX: 'WG', FINAL_FIX: 'XA', BRK_STK: 'XI', BRK_CART: 'XJ', BRK_ST_EXCESS: 'XK',
  BRK_MSA: 'XM', BRK_MSA_EXCESS: 'XN', FULL_FLR_FIX: 'ZC', REV_ALC_FIX: 'ZU' };

/* The column plan for one run: [{ sel, alias, group, sheet, label, kind }]. */
async function exportPlan(run) {
  const id = Number(run.RUN_ID), sid = Number(run.SNAPSHOT_ID);
  const snap = await sf.queryOne(`SELECT SOURCE_KIND FROM ${T_SNAP} WHERE SNAPSHOT_ID = ${sid}`);
  const isExcel = String(snap?.SOURCE_KIND || '') === 'EXCEL';
  const passes = await sf.query(
    `SELECT DISTINCT s.SEQ, s.PASS_CODE, p.LABEL, p.RESULT_SHEET_COL
     FROM ${T_SUM} s LEFT JOIN ${T_PASS} p ON p.STRATEGY_ID = @sid AND p.VERSION = @sv AND p.SEQ = s.SEQ
     WHERE s.RUN_ID = ${id} ORDER BY s.SEQ`, { sid: run.STRATEGY_ID, sv: run.STRATEGY_VERSION });
  const colsByKey = Object.fromEntries(COLS.map(c => [c[0], c]));
  const plan = [];
  const add = (sel, alias, group, sheet, label, kind) => plan.push({ sel, alias, group, sheet, label, kind });
  const addRes = (k, group) => {
    const [key, label, sheet, kind] = colsByKey[k];
    add(`r.${qcol(key)}`, key, group, sheet, label, kind);
    if (isExcel && PARITY_PAIRS[key]) {
      const sc = PARITY_PAIRS[key];
      add(`x.C_${sc}`, `X_${sc}`, 'Excel', sc, `${label} (Excel)`, 'num');
      add(`NVL(r.${qcol(key)}, 0) - NVL(x.C_${sc}, 0)`, `D_${sc}`, 'Diff', sc, `${label} (engine − Excel)`, 'num');
    }
  };
  ID_KEYS.forEach(k => addRes(k, 'Identity'));
  SNAP_COLS.forEach(([k, label, sheet, kind]) => add(`i.${k}`, `I_${k}`, 'Source input', sheet, label, kind));
  MJ_COLS.forEach(([k, label, sheet, kind]) => add(`m.${k}`, `M_${k}`, 'Source input (RDC × MJ)', sheet, label, kind));
  COLS.map(c => c[0]).filter(k => !ID_KEYS.includes(k) && !OUT_KEYS.has(k)).forEach(k => addRes(k, 'Calculated'));
  // fix after each pass: the last change at or before the pass, else the start fix
  const seqs = passes.map(p => Number(p.SEQ));
  passes.forEach((p, i) => {
    const chain = seqs.slice(0, i + 1).reverse().map(s => `l.S${s}`).join(', ');
    add(`COALESCE(${chain}, r.START_FIX)`, `P_${p.SEQ}`, 'Pass', p.RESULT_SHEET_COL || '—',
        `Fix after pass ${p.SEQ}: ${p.LABEL || p.PASS_CODE}`, 'num');
    if (isExcel && p.RESULT_SHEET_COL && p.RESULT_SHEET_COL !== 'JR') {
      add(`x.C_${p.RESULT_SHEET_COL}`, `XP_${p.SEQ}`, 'Excel', p.RESULT_SHEET_COL, `Pass ${p.SEQ} (Excel)`, 'num');
      add(`COALESCE(${chain}, r.START_FIX) - NVL(x.C_${p.RESULT_SHEET_COL}, 0)`, `DP_${p.SEQ}`, 'Diff',
          p.RESULT_SHEET_COL, `Pass ${p.SEQ} (engine − Excel)`, 'num');
    }
  });
  COLS.map(c => c[0]).filter(k => OUT_KEYS.has(k)).forEach(k => addRes(k, 'Output'));
  const piv = seqs.map(s => `MAX(IFF(SEQ = ${s}, FIX_AFTER, NULL)) AS S${s}`).join(', ');
  return { plan, isExcel, sid, pivSql: seqs.length
    ? `(SELECT ST_CD, MAJ_CAT, ${piv} FROM ${T_LOG} WHERE RUN_ID = ${id} GROUP BY ST_CD, MAJ_CAT)`
    : `(SELECT NULL::VARCHAR AS ST_CD, NULL::VARCHAR AS MAJ_CAT WHERE FALSE)` };
}

const csvCell = v => {
  if (v == null) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

async function writeExport(res, run, query, format) {
  const id = Number(run.RUN_ID);
  const { where, params } = whereFor(id, query);
  const { plan, isExcel, sid, pivSql } = await exportPlan(run);
  const sql = `SELECT ${plan.map(p => `${p.sel} AS "${p.alias}"`).join(',\n       ')}
    FROM (SELECT * FROM ${T_RES} WHERE ${where}) r
    LEFT JOIN V2RETAIL.AKS_OPS.ALC_SNAP_INPUT i ON i.SNAPSHOT_ID = ${sid} AND i.ST_CD = r.ST_CD AND i.MAJ_CAT = r.MAJ_CAT
    LEFT JOIN V2RETAIL.AKS_OPS.ALC_SNAP_INPUT_MJ m ON m.SNAPSHOT_ID = ${sid} AND m.RDC_CD = r.RDC_CD AND m.MAJ_CAT = r.MAJ_CAT
    LEFT JOIN ${pivSql} l ON l.ST_CD = r.ST_CD AND l.MAJ_CAT = r.MAJ_CAT
    ${isExcel ? `LEFT JOIN V2RETAIL.AKS_OPS.ALC_PARITY_EXCEL x ON x.SNAPSHOT_ID = ${sid} AND x.ST_CD = r.ST_CD AND x.MAJ_CAT = r.MAJ_CAT` : ''}
    ORDER BY r.RDC_CD, r.ST_CD, r.FLR, r.MAJ_CAT`;
  const base = `ALC_GANDOLA_RUN_${id}_${String(run.RDC_CD)}_${String(run.RUN_DATE).slice(0, 10)}`.replace(/[^\w.-]/g, '_');
  const val = (p, row) => {
    const v = row[p.alias];
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    return p.kind === 'num' && v != null ? Number(v) : v;
  };

  if (format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${base}.csv"`);
    res.write('﻿' + plan.map(p => csvCell(`${p.group}: ${p.label} [${p.sheet}]`)).join(',') + '\n');
    await sf.stream(sql, params, row => { res.write(plan.map(p => csvCell(val(p, row))).join(',') + '\n'); });
    return res.end();
  }

  const passes = await sf.query(`SELECT SEQ, PASS_CODE, TEMPLATE, RDC_CD, ROWS_ELIGIBLE, ROWS_CHANGED, FIX_ADDED,
                                        MSA_FIX_USED, SHORT_LEFT, DURATION_MS
                                 FROM ${T_SUM} WHERE RUN_ID = ${id} ORDER BY SEQ, RDC_CD`);
  const kpis = parseJson(run.KPIS) || {};
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${base}.xlsx"`);
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true });
  const bold = { bold: true };

  const s1 = wb.addWorksheet('Summary');
  s1.columns = [{ width: 32 }, { width: 18 }, { width: 18 }, { width: 18 }];
  [['Run', id], ['RDC', run.RDC_CD], ['Run date', String(run.RUN_DATE).slice(0, 10)], ['Snapshot', run.SNAPSHOT_ID],
   ['Input data', isExcel ? 'EXCEL workbook (parity)' : 'LIVE Snowflake snapshot'],
   ['Strategy', `${run.STRATEGY_ID} v${run.STRATEGY_VERSION}`], ['Status', run.STATUS], ['Started by', run.STARTED_BY],
   ['Started at', String(run.STARTED_AT)], ['Filters', Object.keys(query).length ? JSON.stringify(query) : 'none'],
   ['Columns in Result', plan.length]].forEach(r => s1.addRow(r).commit());
  s1.addRow([]).commit();
  const fin = kpis.final || {};
  const rdcs = Object.keys(fin);
  const h = s1.addRow(['KPI', ...rdcs]); h.font = bold; h.commit();
  [['Budget fix', 'budget_fix'], ['Start fix', 'start_fix'], ['Final fix (XA)', 'final_fix'], ['Revised ALC fix (ZU)', 'rev_alc_fix'],
   ['Budget adherence', 'budget_adherence'], ['Stock-backed share', 'stock_backed_share'], ['MSA fix available', 'msa_fix_available'],
   ['MSA fix used by passes', 'msa_fix_used_by_passes'], ['MSA fix held', 'msa_fix_held'], ['MSA utilisation', 'msa_utilisation'],
   ['Rows below 80% of budget', 'short_rows'], ['Rows with budget', 'budget_rows'], ['Floor utilisation', 'floor_utilisation']]
    .forEach(([l, k]) => s1.addRow([l, ...rdcs.map(r => fin[r]?.[k] ?? null)]).commit());
  s1.addRow([]).commit();
  s1.addRow(['Source tables are read only. This file is a review copy; nothing here changes MSA or stock.']).commit();
  s1.commit();

  const s2 = wb.addWorksheet('Passes');
  s2.columns = ['Seq', 'Pass', 'Template', 'RDC', 'Rows eligible', 'Rows changed', 'Fix added', 'MSA fix used', 'Short left', 'ms']
    .map(x => ({ header: x, width: 16 }));
  s2.getRow(1).font = bold;
  passes.forEach(p => s2.addRow([p.SEQ, p.PASS_CODE, p.TEMPLATE, p.RDC_CD, p.ROWS_ELIGIBLE, p.ROWS_CHANGED,
    Number(p.FIX_ADDED), Number(p.MSA_FIX_USED), Number(p.SHORT_LEFT), p.DURATION_MS]).commit());
  s2.commit();

  const s3 = wb.addWorksheet('Columns');                      // the key to the Result sheet
  s3.columns = [{ header: '#', width: 6 }, { header: 'Group', width: 24 }, { header: 'Sheet', width: 8 },
                { header: 'Label', width: 44 }, { header: 'Field', width: 26 }];
  s3.getRow(1).font = bold;
  plan.forEach((p, i) => s3.addRow([i + 1, p.group, p.sheet, p.label, p.alias]).commit());
  s3.commit();

  const FILL = { Identity: 'FFE2E8F0', 'Source input': 'FFDBEAFE', 'Source input (RDC × MJ)': 'FFDBEAFE', Calculated: 'FFDCFCE7',
                 Pass: 'FFFEF3C7', Output: 'FFE0E7FF', Excel: 'FFF3E8FF', Diff: 'FFFFE4E6' };
  const s4 = wb.addWorksheet('Result', { views: [{ state: 'frozen', xSplit: 7, ySplit: 4 }] });
  s4.columns = plan.map(p => ({ key: p.alias, width: p.kind === 'text' ? 12 : 13 }));
  [plan.map(p => p.group), plan.map(p => p.sheet), plan.map(p => p.label), plan.map(p => p.alias)].forEach((vals, ri) => {
    const row = s4.addRow(vals);
    row.eachCell((c, ci) => {
      c.font = { bold: ri === 0 || ri === 2, italic: ri === 1 || ri === 3, color: { argb: ri === 3 ? 'FF888888' : 'FF333333' } };
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: FILL[plan[ci - 1]?.group] || 'FFFFFFFF' } };
      c.alignment = { wrapText: ri === 2, vertical: 'top' };
    });
    row.commit();
  });
  await sf.stream(sql, params, row => { s4.addRow(plan.map(p => val(p, row))).commit(); });
  s4.commit();
  await wb.commit();
}

router.get('/runs/:id/export', P_VIEW, asyncHandler(async (req, res) => {
  const id = intOr(req.params.id, NaN);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad run id.' });
  const run = await runOr404(res, id);
  if (!run) return;
  const { format, ...query } = req.query;
  await writeExport(res, run, query, format === 'csv' ? 'csv' : 'xlsx');
}));

/* "Open in Excel": desktop Excel fetches the file itself (ms-excel: link) and
   cannot send the app's login, so the signed-in user first asks for a one-time
   link. The token is random, bound to the run + filters + format, expires in
   10 minutes, and only ever returns that one export. */
const EXPORT_LINKS = new Map();
router.post('/runs/:id/export-link', P_VIEW, asyncHandler(async (req, res) => {
  const id = intOr(req.params.id, NaN);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad run id.' });
  const run = await runOr404(res, id);
  if (!run) return;
  const format = req.body?.format === 'csv' ? 'csv' : 'xlsx';
  const query = req.body?.query && typeof req.body.query === 'object' ? req.body.query : {};
  const token = require('crypto').randomBytes(24).toString('hex');
  for (const [t, v] of EXPORT_LINKS) if (v.exp < Date.now()) EXPORT_LINKS.delete(t);
  EXPORT_LINKS.set(token, { runId: id, query, format, user: actor(req), exp: Date.now() + 10 * 60 * 1000 });
  res.json({ path: `/api/aks-alc/export-file/${token}/ALC_GANDOLA_RUN_${id}.${format}`, expiresInSec: 600 });
}));

publicRouter.get('/export-file/:token/:file', asyncHandler(async (req, res) => {
  const link = EXPORT_LINKS.get(String(req.params.token));
  if (!link || link.exp < Date.now()) return res.status(410).send('This export link has expired. Create a new one from the Run page.');
  const run = await sf.queryOne(`SELECT * FROM ${T_RUN} WHERE RUN_ID = ${Number(link.runId)}`);
  if (!run) return res.status(404).send('Run not found.');
  await writeExport(res, run, link.query, link.format);
}));

module.exports = router;
module.exports.publicRouter = publicRouter;
