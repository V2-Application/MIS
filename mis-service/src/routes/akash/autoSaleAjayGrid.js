'use strict';
/* ============================================================================
   akash/autoSaleAjayGrid.js — AKASH SIR MODULE : Auto Sale Plan (Ajay) — grid levels
   ----------------------------------------------------------------------------
   The Auto Sale Plan (Ajay) MAJ CAT algorithm (autoSaleAjay.js, approved by management) one level
   down: store x MAJ_CAT x GRID VALUE, one grid level per run. Signed off with the user 20-Nov-2026:
     * the algorithm and its formulas = Ajay's own buildSql with `grid` set (the hook the engine
       inherited from Auto Sale), Ajay's SAVED configuration (BGT SALE CONS%, M TO M GR% CAP, growth %
       by store STAT, season floor, LW GR months - base month + the next only - the BGT SALE V session);
       there is no separate grid configuration;
     * INDEPENDENT of MAJ CAT (user, 20-Nov-2026: "no use of any column from majcat - same plan & reference,
       configuration, same algorithm only; think like a retail planner"): no MAJ CAT run, Live, budget or stock
       figure feeds a grid run, and there is no tie-out - a grid level stands on its own data:
     * budget = Sub-Level Sale Qty (<LVL>) x 1000; value = qty x the category ASP (product master);
       REM BGT-SALE of the base month = that budget x REM DAYS / MNTH DAYS (Day Wise Plan Live is not read);
     * display = Sub-Level Display Qty (<LVL>): DISP_QTY (GM gate, STR), REV_DISP_QTY (Transfer In BGT DISP CL);
     * STOCK QTY = MAX(0001 + 0006 + 0017, 0) per grid value: the Store Stock rules on the article stock feed
       (autoSaleNewTrf.openStockSql) for the date Ajay's MAJ CAT run reads (its Store Stock load), else the as-of;
     * TRANSFER IN: the 18 columns of Ajay's MAJ CAT (trfStepSql, grid key, CM SALE next = AUTO-SALE QTY (TTL));
       OP STOCK of the base month = the Store Stock TOTAL rules for Configuration's Opening stock date, per grid
       value (no date = STOCK QTY);
     * PURCHASE: Ajay's purchase algorithm per RDC x MAJ CAT x grid value; DC / GRT stock = Sub-Level DC
       Sub-Stock (<LVL>), newest SNAP_DATE, exact per value; always No PO (DEL PEND 0), as MAJ CAT;
     * category-level configuration / reference stays (it is the algorithm's, not a MAJ CAT result): growth % by
       store STAT, season floor, LW VS REM GR% (BGT SALE V page), day-contri phasing, density, APF, SSN, bin
       capacity, GRT %; the store RXL caps a store's grid rows together, as it caps its categories.
   Levels: SZ, SEG, VND, YRN, WVE, FIT, CLR (20-Nov-2026). Gen-Art x Colour runs on its own engine (autoSaleGenClr.js) in the
   Ajay pipeline (autoSaleAjayPipeline.js).

     GET  /auto-sale-ajay-grid/levels
     GET  /auto-sale-ajay-grid/setup          ?level&asOf&count
     GET  /auto-sale-ajay-grid/params         (Ajay's saved configuration, read only)
     POST /auto-sale-ajay-grid/compute        { level, asOf, months, blocks, scope }
     GET  /auto-sale-ajay-grid/status/:jobId
     GET  /auto-sale-ajay-grid/runs           ?level
     GET  /auto-sale-ajay-grid/result(/distinct)
     POST|DELETE /auto-sale-ajay-grid/approval   GET /auto-sale-ajay-grid/approval-log?level
     DELETE /auto-sale-ajay-grid/runs/:runId
     GET  /auto-sale-ajay-grid/live/months?level, /live, /live/distinct
     POST /auto-sale-ajay-grid/export-ticket  GET /auto-sale-ajay-grid/export?ticket
   View reference data reads the Sub-Grid's reference cache (/auto-sale-grid/matrix-blocks) - same data.
   Tables (created here on first use): AKS_OPS.AUTO_SALE_AJAY_GRID_RUN / _APPROVAL / _APPROVAL_LOG,
   AKS_GOLD.AUTO_SALE_AJAY_GRID_PLAN, view AKS_GOLD.VW_AUTO_SALE_AJAY_GRID_LIVE.
   ========================================================================== */
const express = require('express');
const jwt     = require('jsonwebtoken');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { requireAuth, JWT_SECRET } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const ajay = require('./autoSaleAjay');
const ASG  = require('./autoSaleGrid');     // the grid budget, the reference cache (shared)
const TRF  = require('./autoSaleNewTrf');   // the Transfer In columns (grid key)
const PUR  = require('./autoSaleAjayPurchase');   // MAJ CAT's purchase algorithm, grid keys
const MAJR = require('./autoSaleAjayMaj');        // the TRF IN / PURCHASE tab readers

const E = ajay.engine;
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
router.use(requireAuth);

const P_VIEW   = requirePermission('aks_asp_plan:view');
const P_MANAGE = requirePermission('aks_asp_build:manage');

const S = sf.SCHEMA.SILVER;
const G = sf.SCHEMA.GOLD;
const O = sf.SCHEMA.OPS;
const { esc, qid, NOW_IST, WH, KEEP_RUNS } = E;

/* ── levels: the Sub-Grid's, enabled one by one ─────────────────────────── */
const ENABLED = new Set(['SZ', 'SEG', 'VND', 'YRN', 'WVE', 'FIT', 'CLR']);
/* Fabric MVGR (user, 20-Nov-2026): Yarn = FAB MVGR MAIN 1, Weave = FAB MVGR MAIN 2. The Sub-Level uploads that hold those
   values (checked on the data): MAIN 1 = the "MVGR" tables (sale / display / DC Sub-Stock, 100 % MAIN 1 values), MAIN 2 =
   the "YRN" tables (99.9 % MAIN 2). Ajay only - the Auto Sale Grid page keeps its own mapping (ASG.LEVELS). */
const AJ_SRC = {
  YRN: { col: 'M_FAB_MAIN_MVGR_1', tbl: 'MVGR' },
  WVE: { col: 'M_FAB_MAIN_MVGR_2', tbl: 'YRN' },
};
const LEVELS = Object.fromEntries(Object.entries(ASG.LEVELS).filter(([k]) => k !== 'GAC')
  .map(([k, l]) => [k, { ...l, col: AJ_SRC[k]?.col || l.col, tbl: AJ_SRC[k]?.tbl || k }]));
function levelOf(v) {
  const k = String(v || '').toUpperCase().trim();
  if (!LEVELS[k]) throw Object.assign(new Error(`Unknown grid level "${v}" — one of ${Object.keys(LEVELS).join(', ')}.`), { status: 400 });
  if (!ENABLED.has(k)) throw Object.assign(new Error(`${LEVELS[k].label} is not enabled on Auto Sale Plan (Ajay).`), { status: 400 });
  return k;
}
const tblOf = l => LEVELS[l]?.tbl || l;   // the Sub-Level upload suffix of a level
const saleT = l => `${S}.SLV_MTF_REV_SALE_QTY_${tblOf(l)}`;
const dispT = l => `${S}.SLV_MTF_REV_DISP_QTY_${tblOf(l)}`;
const dcT   = l => `${S}.SLV_MTF_SUB_DC_STK_${tblOf(l)}`;
const T_REF = `${S}.TMP_AUTO_SALE_GRID_REF`;   // autoSaleGrid.js's reference cache (ensureRef builds it)
const T_OPSTK_G = `${G}.AUTO_SALE_AJAY_GRID_OPSTK`;     // a run's base-month OP STOCK per grid value
const T_PUR_G   = `${G}.AUTO_SALE_AJAY_GRID_PURCHASE`;  // a run's purchase plan, RDC x MAJ CAT x grid value
const trfT = l => ({ out: `${G}.AUTO_SALE_AJAY_GRID_PLAN`, opstk: T_OPSTK_G, disp: dispT(l),
  cover: `${S}.SLV_MTF_STORE_COVER_DAYS_LONG`, store: `${S}.SLV_TRF_STORE_MASTER` });

/* ── tables ──────────────────────────────────────────────────────────────── */
const T_RUN      = `${O}.AUTO_SALE_AJAY_GRID_RUN`;
const T_OUT      = `${G}.AUTO_SALE_AJAY_GRID_PLAN`;
const T_APPR     = `${O}.AUTO_SALE_AJAY_GRID_APPROVAL`;
const T_APPR_LOG = `${O}.AUTO_SALE_AJAY_GRID_APPROVAL_LOG`;
const V_LIVE     = `${G}.VW_AUTO_SALE_AJAY_GRID_LIVE`;
const GRID_KEYS = [{ n: 'GRID_VALUE', t: 'VARCHAR(200)' }, { n: 'GRID_LEVEL', t: 'VARCHAR(10)' }];

let ensured = null;
function ensureTables() {
  if (!ensured) {
    ensured = (async () => {
      await sf.query(`CREATE TABLE IF NOT EXISTS ${T_RUN} (
        RUN_ID NUMBER NOT NULL, GRID_LEVEL VARCHAR(10) NOT NULL, STATUS VARCHAR(20) NOT NULL, AS_OF DATE, BASE_MONTH VARCHAR(20),
        MONTHS VARIANT, BLOCKS VARIANT, PARAMS VARIANT, BGT_SESSIONS VARIANT, REF_KEY VARCHAR(16), TIE VARIANT, ROWS_SAVED NUMBER,
        STARTED_AT TIMESTAMP_NTZ, COMPLETED_AT TIMESTAMP_NTZ, STARTED_BY VARCHAR(100), ERROR_MSG VARCHAR(4000))`);
      const cols = [...E.OUT_COLS, ...GRID_KEYS, ...TRF.TRF_COLS];
      await sf.query(`CREATE TABLE IF NOT EXISTS ${T_OUT} (${cols.map(c => `${qid(c.n)} ${c.t}`).join(', ')})`);
      for (const c of cols) {   // a column added to the Ajay engine later
        await sf.query(`ALTER TABLE ${T_OUT} ADD COLUMN IF NOT EXISTS ${qid(c.n)} ${c.t}`);
      }
      await sf.query(`CREATE TABLE IF NOT EXISTS ${T_OPSTK_G} (RUN_ID NUMBER, STOCK_DATE DATE, ST_CD VARCHAR(20),
        MAJ_CAT VARCHAR(100), GRID_VALUE VARCHAR(200), Q NUMBER(18,4))`);
      await PUR.ensureGridPurchaseTable(T_PUR_G);
      await sf.query(`CREATE TABLE IF NOT EXISTS ${T_APPR} (
        GRID_LEVEL VARCHAR(10) NOT NULL, MONTH_YEAR VARCHAR(20) NOT NULL, RUN_ID NUMBER NOT NULL, NOTE VARCHAR(500),
        APPROVED_BY VARCHAR(100), APPROVED_AT TIMESTAMP_NTZ)`);
      await sf.query(`CREATE TABLE IF NOT EXISTS ${T_APPR_LOG} (
        ACTION VARCHAR(20), GRID_LEVEL VARCHAR(10), MONTH_YEAR VARCHAR(20), RUN_ID NUMBER, PREV_RUN_ID NUMBER, NOTE VARCHAR(500),
        BY_USER VARCHAR(100), AT TIMESTAMP_NTZ)`);
      await sf.query(`CREATE OR REPLACE VIEW ${V_LIVE}
        COMMENT = 'Auto Sale Plan (Ajay) grid levels Live: the APPROVED grid plan only - one run per GRID_LEVEL x MONTH_YEAR (AKS_OPS.AUTO_SALE_AJAY_GRID_APPROVAL). Raw units, old engine names. See routes/akash/autoSaleAjayGrid.js.'
        AS SELECT p.*, a.APPROVED_BY, a.APPROVED_AT
           FROM ${T_OUT} p
           JOIN ${T_APPR} a ON a.RUN_ID = p.RUN_ID AND a.MONTH_YEAR = p.MONTH_YEAR AND a.GRID_LEVEL = p.GRID_LEVEL`);
    })().catch((e) => { ensured = null; throw e; });
  }
  return ensured;
}

const jparse = v => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return v; } })() : v);
const monthRe = /^[A-Z]{3}-\d{4}$/;
const cleanMonths = arr => [...new Set((Array.isArray(arr) ? arr : []).map(m => String(m).toUpperCase().trim()))].filter(m => monthRe.test(m));
const inList = ms => ms.map(m => `'${esc(m, 20)}'`).join(', ');

/* ══════════════════════════════════════════════════════════════════════════
   LEVELS / SETUP / PARAMS
   ══════════════════════════════════════════════════════════════════════════ */
router.get('/auto-sale-ajay-grid/levels', P_VIEW, asyncHandler(async (req, res) => {
  res.json({ levels: Object.entries(LEVELS).map(([key, l]) => ({ key, label: l.label, column: l.col, enabled: ENABLED.has(key),
    saleTable: saleT(key), dispTable: dispT(key), dcTable: dcT(key) })) });
}));

/* Ajay's saved configuration - the grid runs read it as is (edited on the MAJ CAT page) */
router.get('/auto-sale-ajay-grid/params', P_VIEW, asyncHandler(async (req, res) => {
  res.json({ ...(await E.loadParams()), from: 'AJAY_MAJ_CAT', defaults: E.normParams(E.DEFAULT_PARAMS) });
}));

router.get('/auto-sale-ajay-grid/setup', P_VIEW, asyncHandler(async (req, res) => {
  const level = levelOf(req.query.level);
  const yday = E.istYesterday();
  const asOf = E.isDate(req.query.asOf) && req.query.asOf <= yday ? req.query.asOf : yday;
  const count = Math.min(12, Math.max(1, parseInt(req.query.count, 10) || 5));
  const base = E.monthFirst(E.parse(asOf));
  const months = Array.from({ length: 12 }, (_, i) => E.monthLabel(E.monthAdd(base, i)));
  const [bgt, rxl] = await Promise.all([
    ASG.gridBudget(tblOf(level), months),
    sf.query(`SELECT UPPER(MONTH_YEAR) AS M, COUNT(*) AS N FROM ${E.T_RXL} GROUP BY 1`),
  ]);
  const rxlSet = new Set(rxl.map(r => r.M));
  res.json({
    asOf, latestData: yday, level, levelLabel: LEVELS[level].label,
    blocks: E.defaultBlocks(asOf),
    months: months.map((m, i) => ({ month: m, base: i === 0, budget: bgt[m], rxl: rxlSet.has(m),
      selected: i < count && !!bgt[m].session })),
  });
}));

/* ══════════════════════════════════════════════════════════════════════════
   COMPUTE
   ══════════════════════════════════════════════════════════════════════════ */
const jobs = new Map();
const evict = id => setTimeout(() => jobs.delete(id), 60 * 60 * 1000).unref?.();
let starting = false;

router.post('/auto-sale-ajay-grid/compute', P_MANAGE, asyncHandler(async (req, res) => {
  if (starting) return res.status(409).json({ error: 'A run is already starting — wait for it.' });
  starting = true;
  try {
    const r = await startCompute(req.body, E.actor(req));
    res.status(r.status).json(r.json);
  } finally { starting = false; }
}));

async function startCompute(reqBody, by) {
  await ensureTables();
  const body = reqBody || {};
  const fail = (status, error) => ({ status, json: { error } });
  let level;
  try { level = levelOf(body.level); } catch (e) { return fail(e.status || 400, e.message); }
  if (!E.isDate(body.asOf)) return fail(400, 'asOf (YYYY-MM-DD) is required.');
  if (body.asOf > E.istYesterday()) return fail(400, `As-of ${body.asOf} is today or later — pick ${E.istYesterday()} or an earlier day.`);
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
  const warn = [];

  let roles; let blocks;
  try { ({ roles, blocks } = E.parseRoleBlocks(body.blocks, asOf)); } catch (e) { return fail(e.status || 400, e.message); }

  /* Ajay's saved configuration, prepared exactly as its MAJ CAT run does (autoSaleAjay.startComputeOnce) */
  const P = (await E.loadParams()).params;
  if (body.stockDates && typeof body.stockDates === 'object') {   // the pipeline's Open Stock dates (as the MAJ lane)
    const d = v => (E.isDate(v) ? String(v) : '');
    P.opStkDate = d(body.stockDates.op);
    P.autoPr = { ...(P.autoPr || {}), dcStkDate: d(body.stockDates.dc) };
  }
  /* Opening stock override for this run only (the scheduled pipeline: the newest Store Stock load) */
  if (E.isDate(body.opStkDate)) P.opStkDate = String(body.opStkDate);
  await E.resolveOpStk(P, asOf, warn);   // 'LATEST' -> the newest usable Store Stock load for this as-of
  {   // SANDBOX (Ajay): LW growth only for the base month and the calendar month after it
    const b = E.parseMonthLabel(baseLabel);
    const lwLast = new Date(Date.UTC(b.getUTCFullYear(), b.getUTCMonth() + 1, 1));
    P.lwGrMonths = { ...(P.lwGrMonths || {}) };
    months.filter(m => E.parseMonthLabel(m) > lwLast).forEach((m) => { P.lwGrMonths[m] = false; });
  }
  const [gb, bgt] = await Promise.all([ASG.gridBudget(tblOf(level), months), E.resolveBudget(months)]);
  if (!gb[baseLabel]?.session) return fail(400, `${saleT(level)} has no ${baseLabel} — the base month needs a ${LEVELS[level].label} budget (Bulk Upload > Sub-Level > Generate).`);
  const noBgt = months.filter(m => !gb[m]?.session);
  if (noBgt.length) warn.push(`No ${LEVELS[level].label} budget for ${noBgt.join(', ')} — those months plan from ALGO / STR only.`);
  {
    const g = await E.loadGrowthPct();
    const src = await E.dayWiseSources(E.lwFinalMonths(asOf, roles.main.frm, roles.main.to));
    P.lwSsnPct = E.seasonFloorFrac(g);
    P.lwFinal = { cfg: g.cfg, byStat: g.byStat, savedAt: g.savedAt || null,
      sources: src.filter(x => x.table).map(({ month, table, session }) => ({ month, table, session })) };
    try {
      const f = await E.lastBgtFetch(asOf, roles.main.frm, roles.main.to);   // never fetched here: run the MAJ CAT page first
      if (f && Number(f.F_N) > 0) {
        const W = E.bgtWindows(f.F_AS_OF, f.F_LW_FROM, f.F_LW_TO);
        P.lwPage = { fetchId: Number(f.F_ID), at: f.F_AT, by: f.F_BY, lwDays: W.lwDays, remDays: W.remDays };
      } else warn.push('LW VS REM GR%: the BGT SALE V page has no session for this as-of — FINAL LW is used.');
    } catch (e) { warn.push(`LW VS REM GR%: BGT SALE V session not read (${e.message}) — FINAL LW is used.`); }
    const miss = src.filter(x => !x.table).map(x => x.month);
    if (!P.lwFinal.sources.length) warn.push('LW VS REM: no day-wise plan for the L-7 / as-of month — the day-contri ratio is used instead of FINAL LW.');
    else if (miss.length) warn.push(`LW VS REM (FINAL LW): no day-wise plan for ${miss.join(', ')}.`);
  }
  /* STOCK QTY: 0001 + 0006 + 0017 per grid value, on the date of the Store Stock load the MAJ CAT run reads (else the as-of) */
  const stk = await E.stkSessionFor(asOf).catch(() => null);
  const stkDate = stk?.date || asOf;
  P.stkSource = { grid: true, feed: 'BRONZE.DAY_WISE_ST_VAR_STOCK', date: stkDate, locs: ['0001', '0006', '0017'], cols: 'MAX(0001 + 0006 + 0017, 0)' };
  P.dcSource = { table: dcT(level).split('.').pop(), snap: 'newest',
    ifEmpty: 'SLV_MTF_DC_STOCK (the MAJ CAT DC upload) split per category by the DCs\' KPI 0001 article stock on the product master grid column' };

  const valid = blocks.filter(b => E.isDate(b.frm) && E.isDate(b.to) && b.frm <= b.to);
  const [lo, hi] = ASG.spanOf(valid);
  try { await ASG.refCoverage(lo, hi); } catch (e) { return fail(e.status || 400, e.message); }
  const scope = E.normScope(body.scope);
  if (scope) warn.push(`Scoped run (${E.scopeLabel(scope)}) — it cannot be approved to Live.`);
  const runId = Date.now();
  const sessions = Object.fromEntries(months.map(m => [m, { grid: gb[m] }]));
  await sf.query(
    `INSERT INTO ${T_RUN} (RUN_ID, GRID_LEVEL, STATUS, AS_OF, BASE_MONTH, MONTHS, BLOCKS, PARAMS, BGT_SESSIONS, STARTED_AT, STARTED_BY)
     SELECT ${runId}, @l, 'RUNNING', '${asOf}'::DATE, '${baseLabel}', PARSE_JSON(@m), PARSE_JSON(@b), PARSE_JSON(@p), PARSE_JSON(@s), ${NOW_IST}, @by`,
    { l: level, m: JSON.stringify(months), b: JSON.stringify(blocks),
      p: JSON.stringify({ ...P, engine: 'AJAY', densitySource: E.DENSITY_SOURCE, gridColumn: LEVELS[level].col, ...(scope ? { scope } : {}) }),
      s: JSON.stringify(sessions), by });

  const jobId = `aag-${runId}`;
  const job = { jobId, runId, level, phase: 'reference', started: Date.now(), ended: false, ok: null, months };
  jobs.set(jobId, job);
  const started = { status: 200, json: { jobId, runId, level, months, budget: gb, warnings: warn } };

  (async () => {
    try {
      const ref = await ASG.ensureRef(level, lo, hi, by, undefined, AJ_SRC[level] ? LEVELS[level].col : null);
      job.reference = ref;
      job.phase = 'computing';
      const grid = { level, refT: T_REF, refKey: ref.key, saleT: saleT(level), dispT: dispT(level), gvSql: LEVELS[level].col,
        stkSql: TRF.openStockSql(stkDate, LEVELS[level].col, P.stkSource.locs) };
      await sf.query(E.buildSql({ runId, asOf, months, bgt, roles, P, by, grid, table: T_OUT, scope }), {}, { warehouse: WH, timeout: 3600 });
      if (E.scopeHasProd(scope)) { job.phase = 'scope'; await E.applyProdScope(T_OUT, runId, scope); }
      if (months.length > 1) {
        job.phase = 'references';
        await sf.query(E.refCopySql(T_OUT, `RUN_ID = ${runId}`, true), {}, { warehouse: WH, timeout: 1800 });
        await sf.query(E.projLwSql({
          table: T_OUT, where: `RUN_ID = ${runId}`, lwFrom: roles.main.frm, lwTo: roles.main.to, grid: true, runTable: T_RUN,
          J: `PARSE_JSON('${JSON.stringify({ lwSsnPct: P.lwSsnPct, lwSsnPctMonths: P.lwSsnPctMonths, ageFactor: P.ageFactor, new2AgeSsn: P.new2AgeSsn, lwGrMonths: P.lwGrMonths }).replace(/'/g, "''")}')`,
        }), {}, { warehouse: WH, timeout: 1800 });
        job.phase = 'rxl';
        await sf.query(E.projRxlSql(T_OUT, `RUN_ID = ${runId}`), {}, { warehouse: WH, timeout: 1800 });
      }
      /* Transfer In, then Purchase - not fatal: the sale is the run's plan; a failure is kept on the run and shown */
      let trfErr = null;
      try { await gridTrfSteps({ runId, level, months, opStkDate: P.opStkDate, job }); } catch (e) { trfErr = `Transfer In columns failed: ${e.message}`; job.warning = trfErr; }
      if (!trfErr) {
        job.phase = 'purchase';
        try { job.purchase = await PUR.runPurchase({ planTable: T_OUT, runId, by, grid: { level, table: T_PUR_G, dcTable: dcT(level), gvCol: LEVELS[level].col }, dc: P.autoPr }); } catch (e) { job.warning = `Purchase plan failed: ${e.message}`; }
      }
      job.phase = 'counting';
      const cnt = await sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_OUT} WHERE RUN_ID = ${runId}`);
      job.phase = 'pruning';
      await sf.query(`DELETE FROM ${T_OUT}
          WHERE GRID_LEVEL = '${level}'
            AND RUN_ID NOT IN (SELECT RUN_ID FROM ${T_APPR})
            AND RUN_ID NOT IN (SELECT RUN_ID FROM ${T_RUN}
                                WHERE GRID_LEVEL = '${level}' AND (STATUS = 'DONE' OR RUN_ID = ${runId})
                                  AND RUN_ID NOT IN (SELECT RUN_ID FROM ${T_APPR})
                                ORDER BY RUN_ID DESC LIMIT ${KEEP_RUNS})`, {}, { warehouse: WH, timeout: 900 });
      for (const t of [T_OPSTK_G, T_PUR_G]) {
        await sf.query(`DELETE FROM ${t} WHERE RUN_ID NOT IN (SELECT DISTINCT RUN_ID FROM ${T_OUT})`, {}, { warehouse: WH, timeout: 600 }).catch(() => {});
      }
      await sf.query(`UPDATE ${T_RUN} SET STATUS = 'DONE', ROWS_SAVED = ${Number(cnt?.N || 0)}, COMPLETED_AT = ${NOW_IST},
          ERROR_MSG = @e WHERE RUN_ID = ${runId}`, { e: (job.warning || '').slice(0, 3900) || null });
      Object.assign(job, { phase: 'done', ended: true, ok: true, rows: Number(cnt?.N || 0), elapsedMs: Date.now() - job.started });
    } catch (e) {
      Object.assign(job, { phase: 'failed', ended: true, ok: false, error: e.message });
      await sf.query(`UPDATE ${T_RUN} SET STATUS = 'FAILED', ERROR_MSG = @e, COMPLETED_AT = ${NOW_IST}
          WHERE RUN_ID = ${runId}`, { e: String(e.message).slice(0, 3900) }).catch(() => {});
      await sf.query(`DELETE FROM ${T_OUT} WHERE RUN_ID = ${runId}`, {}, { warehouse: WH }).catch(() => {});
    } finally { evict(jobId); }
  })();
  return started;
}

/* Transfer In of a grid run: the base month's OP STOCK per grid value (Opening stock date set), then month by month. Throws. */
async function gridTrfSteps({ runId, level, months, opStkDate, job = {} }) {
  if (opStkDate) {
    job.phase = `opening stock ${opStkDate}`;
    await sf.query(`DELETE FROM ${T_OPSTK_G} WHERE RUN_ID = ${runId}`);
    /* the Store Stock page's TOTAL rules (locations, article types, store rules) on the article feed, per grid value */
    await sf.query(`INSERT INTO ${T_OPSTK_G} (RUN_ID, STOCK_DATE, ST_CD, MAJ_CAT, GRID_VALUE, Q)
        SELECT ${runId}, '${opStkDate}'::DATE, ST_CD, MAJ_CAT, GRID_VALUE, Q FROM (${TRF.openStockSql(opStkDate, LEVELS[level].col)})`,
    {}, { warehouse: WH, timeout: 1800 });
    const os = await sf.queryOne(`SELECT SUM(s.Q) AS TOT, SUM(IFF(o.ST_CD IS NULL, s.Q, 0)) AS UNPLANNED
        FROM ${T_OPSTK_G} s
        LEFT JOIN (SELECT DISTINCT ST_CD, UPPER(TRIM(MAJ_CAT)) AS MAJ_CAT, GRID_VALUE FROM ${T_OUT} WHERE RUN_ID = ${runId} AND MONTH_NO = 0) o
          ON o.ST_CD = s.ST_CD AND o.MAJ_CAT = s.MAJ_CAT AND o.GRID_VALUE = s.GRID_VALUE
        WHERE s.RUN_ID = ${runId} AND s.ST_CD IN (SELECT DISTINCT ST_CD FROM ${T_OUT} WHERE RUN_ID = ${runId})`, {}, { warehouse: WH });
    job.openStock = { date: opStkDate, total: Number(os?.TOT || 0), unplanned: Number(os?.UNPLANNED || 0) };
  }
  for (let i = 0; i < months.length; i++) {
    job.phase = `transfer-in ${months[i]}`;
    await sf.query(TRF.trfStepSql({ runId, months, i, T: trfT(level), opStk: !!opStkDate, grid: true, cmSaleNext: 'SALE_Q_RXL_CAP' }),
      {}, { warehouse: WH, timeout: 1800 });
  }
}

/* TRF IN / PURCHASE tabs (Ajay's Saved Plans UI) on a grid run: the MAJ CAT readers with the grid value as one more column */
const readers = {};
const readersOf = (lv) => {
  const k = LEVELS[String(lv || '').toUpperCase()] ? String(lv).toUpperCase() : 'SZ';
  return (readers[k] ||= MAJR.makeReaders({ out: T_OUT, pur: T_PUR_G, grid: { label: LEVELS[k].label }, file: `AUTO_SALE_AJAY_${k}` }));
};
for (const fn of ['rows', 'distinct', 'pivot', 'pivotExport', 'exportXlsx']) {
  const path = { rows: 'rows', distinct: 'distinct', pivot: 'pivot', pivotExport: 'pivot-export', exportXlsx: 'export' }[fn];
  router.get(`/auto-sale-ajay-grid/maj/:side/${path}`, P_VIEW, asyncHandler(async (req, res) => {
    await ensureTables();
    return readersOf(req.query.level)[fn](req, res);
  }));
}
/* Recompute the purchase plan of a grid run (e.g. a run made before Purchase existed at grid level) */
router.post('/auto-sale-ajay-grid/purchase/run', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const runId = Number(req.body?.runId);
  if (!Number.isFinite(runId)) return res.status(400).json({ error: 'runId is required.' });
  const run = await sf.queryOne(`SELECT GRID_LEVEL, STATUS, PARAMS:autoPr AS AP FROM ${T_RUN} WHERE RUN_ID = ${runId}`);
  if (!run || run.STATUS !== 'DONE') return res.status(400).json({ error: 'Only a finished grid run can be recomputed.' });
  const lv = run.GRID_LEVEL;
  const dc = typeof run.AP === 'string' ? (() => { try { return JSON.parse(run.AP); } catch { return null; } })() : (run.AP || null);
  try { return res.json({ ok: true, ...(await PUR.runPurchase({ planTable: T_OUT, runId, by: E.actor(req), dc,
    grid: { level: lv, table: T_PUR_G, dcTable: LEVELS[lv] ? dcT(lv) : null, gvCol: LEVELS[lv]?.col || null } })) }); } catch (e) {
    return res.status(e.status || 500).json({ error: e.message });
  }
}));

router.get('/auto-sale-ajay-grid/status/:jobId', P_VIEW, asyncHandler(async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (job) return res.json(job);
  const runId = Number(String(req.params.jobId).replace(/^aag-/, ''));
  const row = Number.isFinite(runId)
    ? await sf.queryOne(`SELECT STATUS, ROWS_SAVED, ERROR_MSG FROM ${T_RUN} WHERE RUN_ID = ${runId}`) : null;
  if (!row) return res.status(404).json({ error: 'Unknown job.' });
  res.json({ jobId: req.params.jobId, runId, phase: row.STATUS.toLowerCase(), ended: row.STATUS !== 'RUNNING',
    ok: row.STATUS === 'DONE', rows: row.ROWS_SAVED, error: row.ERROR_MSG });
}));

router.get('/auto-sale-ajay-grid/runs', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const level = levelOf(req.query.level);
  const rows = await sf.query(`SELECT RUN_ID, GRID_LEVEL, STATUS, TO_VARCHAR(AS_OF, 'YYYY-MM-DD') AS AS_OF, BASE_MONTH, MONTHS, BLOCKS,
      BGT_SESSIONS, ROWS_SAVED, TO_VARCHAR(STARTED_AT, 'YYYY-MM-DD HH24:MI') AS STARTED_AT,
      TO_VARCHAR(COMPLETED_AT, 'YYYY-MM-DD HH24:MI') AS COMPLETED_AT, STARTED_BY, ERROR_MSG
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
   RESULT GRID — Ajay's template columns (new engine names), GRID_VALUE after MAJ_CAT
   ══════════════════════════════════════════════════════════════════════════ */
const GAP_VIRT = {
  GAP_Q:     'COALESCE(SALE_Q_RXL_CAP, 0) - COALESCE(BGT_SALE_Q, 0)',
  GAP_Q_PCT: '(COALESCE(SALE_Q_RXL_CAP, 0) / NULLIF(BGT_SALE_Q, 0) - 1) * 100',
  GAP_V:     'COALESCE(SALE_V_RXL_CAP, 0) - COALESCE(BGT_SALE_V, 0)',
  GAP_V_PCT: '(COALESCE(SALE_V_RXL_CAP, 0) / NULLIF(BGT_SALE_V, 0) - 1) * 100',
};
const GAP_EXPORT = { GAP_Q: 0, GAP_Q_PCT: 1, GAP_V: 4, GAP_V_PCT: 1 };
const GRID_NA = new Set([...E.GRID_KEEP_NULL, 'GAP_Q_PCT', 'GAP_V_PCT']);
const COLS = (() => {   // old engine names
  const c = [...E.GRID_COLS];
  c.splice(c.indexOf('MAJ_CAT') + 1, 0, 'GRID_VALUE');
  /* no GAP columns: the layout = Ajay MAJ CAT (template A..CI) + SIZE after MAJ CAT (user, 20-Nov-2026) */
  return c;
})();
const cx = c => (GAP_VIRT[c] ? `(${GAP_VIRT[c]})` : c === 'GRID_VALUE' ? qid(c) : E.gridExpr(c));
const fk = c => (GAP_VIRT[c] ? `TO_VARCHAR((${GAP_VIRT[c]})::FLOAT)`
  : c === 'GRID_VALUE' ? 'TO_VARCHAR(GRID_VALUE)' : E.filterKey(c));
const xx = c => (GAP_VIRT[c] ? `ROUND(${GAP_VIRT[c]}, ${GAP_EXPORT[c]})`
  : c === 'GRID_VALUE' ? 'GRID_VALUE' : E.exportExpr(c));
const labelsOf = level => ({
  ...Object.fromEntries(Object.entries(E.AJ_GRID_LABEL).map(([c, l]) => [E.toNew(c), l])),
  GRID_VALUE: (LEVELS[level]?.label || 'GRID VALUE').toUpperCase(),
});
async function levelOfQuery(q) {
  if (q.level) { const k = String(q.level).toUpperCase(); if (LEVELS[k]) return k; }
  const id = Number(q.runId);
  if (!Number.isFinite(id)) return null;
  const r = await sf.queryOne(`SELECT GRID_LEVEL FROM ${T_RUN} WHERE RUN_ID = ${id}`).catch(() => null);
  return r?.GRID_LEVEL || null;
}

function gridWhere(q) {
  const runId = Number(q.runId);
  if (!Number.isFinite(runId)) throw Object.assign(new Error('runId is required.'), { status: 400 });
  const parts = [`RUN_ID = ${runId}`];
  if (Array.isArray(q.livePairs) && q.livePairs.length) {
    parts[0] = `(${q.livePairs.map(([r, m]) => `(RUN_ID = ${Number(r)} AND MONTH_YEAR = '${esc(m, 20)}')`).join(' OR ')})`;
  } else if (q.month) {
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
    if (!COLS.includes(col) || !Array.isArray(vals) || !vals.length) continue;
    const names = vals.filter(v => v !== '' && v != null).map(v => `'${esc(v)}'`);
    const or = [];
    if (names.length) or.push(`${fk(col)} IN (${names.join(', ')})`);
    if (vals.some(v => v === '' || v == null)) or.push(`${cx(col)} IS NULL`);
    if (or.length) parts.push(`(${or.join(' OR ')})`);
  }
  return `WHERE ${parts.join(' AND ')}`;
}
const ORDER0 = 'ST_CD, MAJ_CAT, GRID_VALUE, MONTH_NO';

async function serveGrid(q0, res, extra = {}) {
  const q = E.oldNamesQ(q0);
  const level = await levelOfQuery(q);
  let where;
  try { where = gridWhere(q); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const limit = Math.min(5000, Math.max(1, parseInt(q.limit, 10) || 100));
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const sort = COLS.includes(q.sort) ? `${cx(q.sort)} ${dir} NULLS LAST` : ORDER0;
  const [rows, cnt, tot] = await Promise.all([
    sf.query(`SELECT ${COLS.map(c => `${cx(c)} AS ${qid(E.toNew(c))}`).join(', ')} FROM ${T_OUT} ${where}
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
  const totals = tot ? { ...tot, ...Object.fromEntries(Object.entries(tot).filter(([k]) => E.AJ_NEW[k]).map(([k, v]) => [E.AJ_NEW[k], v])) } : tot;
  return res.json({ data: rows, total: Number(cnt?.N || 0), page, limit, columns: COLS.map(E.toNew), labels: labelsOf(level),
    engineOld: E.AJ_OLD, naCols: [...new Set([...GRID_NA, ...[...GRID_NA].map(E.toNew)])], totals, level, ...extra });
}

async function serveDistinct(q0, res) {
  const q = E.oldNamesQ(q0);
  const col = q.col;
  if (!COLS.includes(col)) return res.json({ values: [], capped: false });
  let where;
  try { where = gridWhere({ ...q, filters: null, search: null }); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const s = String(q.search || '').trim();
  const rows = await sf.query(`SELECT DISTINCT ${fk(col)} AS V FROM ${T_OUT} ${where}
      ${s ? `AND ${fk(col)} ILIKE '%${esc(s, 100)}%'` : ''} ORDER BY 1 NULLS FIRST LIMIT 1000`);
  return res.json({ values: rows.map(r => (r.V == null ? '' : String(r.V))), capped: rows.length === 1000 });
}

router.get('/auto-sale-ajay-grid/result', P_VIEW, asyncHandler(async (req, res) => serveGrid(req.query, res)));
/* Table view (Ajay COMPACT VIEW): the MAJ CAT engine's sums on this table, one row per category / store x grid value */
router.get('/auto-sale-ajay-grid/result-agg', P_VIEW, asyncHandler(async (req, res) => {
  try { res.json(await E.resultAgg(req.query, { table: T_OUT, extraKeys: ['GRID_VALUE'] })); } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); throw e; }
}));
router.get('/auto-sale-ajay-grid/result/distinct', P_VIEW, asyncHandler(async (req, res) => serveDistinct(req.query, res)));

/* ══════════════════════════════════════════════════════════════════════════
   APPROVAL — which run is the plan for a level x month
   ══════════════════════════════════════════════════════════════════════════ */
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
  return { ok: true, runId: String(runId), level, months };
}

router.post('/auto-sale-ajay-grid/approval', P_MANAGE, asyncHandler(async (req, res) => {
  const runId = Number(req.body?.runId);
  const months = cleanMonths(req.body?.months);
  const note = String(req.body?.note || '').slice(0, 500);
  if (!Number.isFinite(runId) || !months.length) return res.status(400).json({ error: 'runId and months are required.' });
  try { res.json(await approveGridMonths(runId, months, note, E.actor(req))); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));

router.delete('/auto-sale-ajay-grid/approval', P_MANAGE, asyncHandler(async (req, res) => {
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
  res.json({ ok: true, removed: prev.length });
}));

router.get('/auto-sale-ajay-grid/approval-log', P_VIEW, asyncHandler(async (req, res) => {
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

router.delete('/auto-sale-ajay-grid/runs/:runId', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const runId = Number(req.params.runId);
  if (!Number.isFinite(runId)) return res.status(400).json({ error: 'Bad runId.' });
  const used = await sf.query(`SELECT MONTH_YEAR FROM ${T_APPR} WHERE RUN_ID = ${runId}`);
  if (used.length) return res.status(409).json({ error: `Approved for ${used.map(r => r.MONTH_YEAR).join(', ')} — unapprove those months first.` });
  const run = await sf.queryOne(`SELECT STATUS FROM ${T_RUN} WHERE RUN_ID = ${runId}`);
  if (run?.STATUS === 'RUNNING') return res.status(409).json({ error: 'This run is still computing.' });
  await sf.query(`DELETE FROM ${T_OUT} WHERE RUN_ID = ${runId}`, {}, { warehouse: WH, timeout: 600 });
  for (const t of [T_OPSTK_G, T_PUR_G]) await sf.query(`DELETE FROM ${t} WHERE RUN_ID = ${runId}`, {}, { warehouse: WH, timeout: 600 }).catch(() => {});
  await sf.query(`DELETE FROM ${T_RUN} WHERE RUN_ID = ${runId}`);
  res.json({ ok: true });
}));

/* ══════════════════════════════════════════════════════════════════════════
   LIVE — the approved grid plan, per level, the current month and later
   ══════════════════════════════════════════════════════════════════════════ */
const MONS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const monthKey = (m) => { const [a, y] = String(m).split('-'); return Number(y) * 12 + MONS.indexOf(a); };
const curMonthKey = () => { const [y, mo] = E.istToday().split('-'); return Number(y) * 12 + Number(mo) - 1; };

router.get('/auto-sale-ajay-grid/live/months', P_VIEW, asyncHandler(async (req, res) => {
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

router.get('/auto-sale-ajay-grid/live', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const pairs = await liveRuns(req.query);
  if (!pairs.length) return res.json({ data: [], total: 0, columns: COLS.map(E.toNew), labels: labelsOf(String(req.query.level || '').toUpperCase()), totals: null, approved: false });
  return serveGrid(liveQuery(req.query, pairs), res, { approved: true, runIds: pairs.map(p => p[0]) });
}));
router.get('/auto-sale-ajay-grid/live/result-agg', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const pairs = await liveRuns(req.query);
  if (!pairs.length) return res.json([]);
  try { res.json(await E.resultAgg(req.query, { table: T_OUT, extraKeys: ['GRID_VALUE'], livePairs: pairs })); } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); throw e; }
}));
router.get('/auto-sale-ajay-grid/live/distinct', P_VIEW, asyncHandler(async (req, res) => {
  const pairs = await liveRuns(req.query);
  if (!pairs.length) return res.json({ values: [], capped: false });
  return serveDistinct(liveQuery(req.query, pairs), res);
}));

/* ══════════════════════════════════════════════════════════════════════════
   STREAMED EXPORT (CSV / Excel) — a ticket, then the file; headers = the template's row-3 names
   ══════════════════════════════════════════════════════════════════════════ */
const TICKET_TYP = 'aag-export-dl';
const EXPORT_KEYS = ['kind', 'level', 'runId', 'month', 'months', 'search', 'filters', 'sort', 'dir', 'cols', 'fmt'];

async function exportPlan(q0) {
  const q = E.oldNamesQ(q0);
  const kind = q.kind === 'live' ? 'live' : 'result';
  let gq = q;
  if (kind === 'live') {
    const pairs = await liveRuns(q);
    if (!pairs.length) throw Object.assign(new Error('No approved run for those months.'), { status: 404 });
    gq = liveQuery(q, pairs);
  }
  const level = await levelOfQuery(gq);
  const where = gridWhere(gq);
  const want = String(q.cols || '').split(',').map(c => c.trim()).filter(c => COLS.includes(c));
  const cols = want.length ? [...new Set(want)] : COLS;
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const order = COLS.includes(q.sort) ? `${cx(q.sort)} ${dir} NULLS LAST` : ORDER0;
  const lv = String(level || '').replace(/[^A-Z]/g, '');
  const ext = q.fmt === 'xlsx' ? 'xlsx' : 'csv';
  const lab = labelsOf(level);
  return { where, cols, order, xlsx: ext === 'xlsx', labels: Object.fromEntries(cols.map(c => [c, lab[E.toNew(c)] || E.toNew(c)])),
    file: kind === 'live' ? `aks_auto_sale_ajay_${lv}_live_${String(q.months || q.month || '').replace(/,/g, '_')}.${ext}`
      : `aks_auto_sale_ajay_${lv}_${String(q.month || 'all').replace(/,/g, '_')}_${q.runId}.${ext}` };
}

router.post('/auto-sale-ajay-grid/export-ticket', P_VIEW, asyncHandler(async (req, res) => {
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

router.get('/auto-sale-ajay-grid/export', P_VIEW, asyncHandler(async (req, res) => {
  let t;
  try {
    t = jwt.verify(String(req.query.ticket || ''), JWT_SECRET);
    if (t.typ !== TICKET_TYP) throw new Error('wrong ticket type');
  } catch (e) {
    return res.status(401).json({ error: e.name === 'TokenExpiredError' ? 'this download link has expired — click Export again' : 'a valid download ticket is required' });
  }
  let plan;
  try { plan = await exportPlan(t.q || {}); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  if (plan.xlsx) return ajay.xlsxExport({ ...plan, table: T_OUT, expr: xx, na: GRID_NA }, res);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${plan.file.replace(/[^\w.-]/g, '_')}"`);
  res.write(`${plan.cols.map(c => E.csvCell(plan.labels[c])).join(',')}\n`);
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

module.exports = router;
module.exports.LEVELS = LEVELS;
module.exports.ENABLED = ENABLED;
module.exports.startCompute = startCompute;
module.exports.approveGridMonths = approveGridMonths;
module.exports.T = { RUN: T_RUN, OUT: T_OUT, APPR: T_APPR };
module.exports._test = { COLS, levelOf, jobs, T_OUT, T_RUN, T_OPSTK_G, T_PUR_G };
