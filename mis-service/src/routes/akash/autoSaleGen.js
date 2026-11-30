'use strict';
/* ============================================================================
   akash/autoSaleGen.js — AKASH SIR MODULE : Auto Sale Gen
   ----------------------------------------------------------------------------
   The BRD "Auto Sales & Dispatch Planning (GEN ART / Colour)" engine: auto sale
   per day, auto sale qty and display qty per Store x Gen Article x Colour for
   the run month and the next 5 (spec docs/superpowers/specs/2026-10-21-auto-
   sale-gen-design.md). Formulas: autoSaleGen/calc.js (reference) and
   autoSaleGen/sql.js (Snowflake). Excel-exact by default (spec D4).

   Mounted under /api/aks-saleplan (same prefix as Auto Sale New):
     GET    /auto-sale-gen/params            saved parameters (or the defaults)
     POST   /auto-sale-gen/params            save a new parameter set
     GET    /auto-sale-gen/setup?rd=          default run date, months, budget session per month
     POST   /auto-sale-gen/compute { rd, params? }   run (background job)
     GET    /auto-sale-gen/status/:jobId
     GET    /auto-sale-gen/runs              run history
     DELETE /auto-sale-gen/runs/:runId
     GET    /auto-sale-gen/result            O1 grid (one month)
     GET    /auto-sale-gen/result/distinct
     GET    /auto-sale-gen/summary?runId&by  O3 totals
     GET    /auto-sale-gen/diag?runId&st&art&clr   O2 row
     GET    /auto-sale-gen/export.csv?runId&month  O1 rows as CSV
     POST/DELETE /auto-sale-gen/approval, GET /auto-sale-gen/approval-log
     GET    /auto-sale-gen/live/months, /live, /live/distinct
   The approval / Live model is Auto Sale New's: each month names the run it is
   taken from; a month nobody approved is absent from Live.
   ========================================================================== */

const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const { DEFAULT_PARAMS, normParams } = require('./autoSaleGen/params');
const { defaultBlocks, parseBlocks } = require('./autoSaleGen/calc');
const { T, STK_TAGS, DIAG_COLS, PLAN_COLS, buildSql, warnSql, monthsFrom, pruneSql, liveViewSql } = require('./autoSaleGen/sql');
const Q = require('./autoSaleGen/query');
const { validateCompute, isDate, createRunGate } = require('./autoSaleGen/validate');
const { resolveBudget } = require('./autoSaleNew')._test;

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
router.use('/auto-sale-gen', requireAuth);

const P_VIEW   = requirePermission('aks_asp_plan:view');
const P_MANAGE = requirePermission('aks_asp_build:manage');

const O = sf.SCHEMA.OPS;
const G = sf.SCHEMA.GOLD;
const T_PARAMS   = `${O}.AUTO_SALE_GEN_PARAMS`;
const T_RUN      = `${O}.AUTO_SALE_GEN_RUN`;
const T_APPR     = `${O}.AUTO_SALE_GEN_APPROVAL`;
const T_APPR_LOG = `${O}.AUTO_SALE_GEN_APPROVAL_LOG`;
const V_LIVE     = `${G}.VW_AUTO_SALE_GEN_LIVE`;

const WH = process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';
const KEEP_RUNS = 10;   // UNAPPROVED runs kept with their rows; an approved run is never pruned
const NOW_IST = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ";
const actor = req => (req.user && (req.user.username || req.user.email)) || 'system';
const j = v => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return v; } })() : v);

const pad = n => String(n).padStart(2, '0');
function istYesterday() {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const d = new Date(new Date(`${today}T00:00:00Z`).getTime() - 86400000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/* ── tables (db-scripts/507 creates the same; this keeps a missed script non-fatal) ── */
let _ensured = false;
async function ensureTables() {
  if (_ensured) return;
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_PARAMS} (
    ID NUMBER AUTOINCREMENT START 1 INCREMENT 1, PARAMS VARIANT NOT NULL, SAVED_BY VARCHAR(100), SAVED_AT TIMESTAMP_NTZ)`);
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_RUN} (
    RUN_ID NUMBER NOT NULL, STATUS VARCHAR(20) NOT NULL, RUN_DATE DATE, MONTHS VARIANT, PARAMS VARIANT,
    BGT_SESSIONS VARIANT, BLOCKS VARIANT, WARNINGS VARIANT, STOCK_DATE DATE, ROWS_SAVED NUMBER, KEYS_SAVED NUMBER, ELAPSED_MS NUMBER,
    STARTED_AT TIMESTAMP_NTZ, COMPLETED_AT TIMESTAMP_NTZ, STARTED_BY VARCHAR(100), ERROR_MSG VARCHAR(4000))`);
  await sf.query(`ALTER TABLE ${T_RUN} ADD COLUMN IF NOT EXISTS BLOCKS VARIANT`);   // reference blocks (21-Oct-2026)
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T.DIAG} (${DIAG_COLS.map(c => `"${c[0]}" ${c[1]}`).join(', ')})
    CLUSTER BY (RUN_ID, ST_CD)`);
  // an existing DIAG table predates later STK_ tags (03-Nov-2026: 0017, 0099, F_HUBPRD, G_HUBPRD)
  for (const t of STK_TAGS) await sf.query(`ALTER TABLE ${T.DIAG} ADD COLUMN IF NOT EXISTS "STK_${t}" FLOAT`);
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T.PLAN} (${PLAN_COLS.map(c => `"${c[0]}" ${c[1]}`).join(', ')})
    CLUSTER BY (RUN_ID, MONTH_NO)`);
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_APPR} (
    MONTH_YEAR VARCHAR(20) NOT NULL, RUN_ID NUMBER NOT NULL, NOTE VARCHAR(500), APPROVED_BY VARCHAR(100), APPROVED_AT TIMESTAMP_NTZ)`);
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_APPR_LOG} (
    ACTION VARCHAR(20), MONTH_YEAR VARCHAR(20), RUN_ID NUMBER, PREV_RUN_ID NUMBER, NOTE VARCHAR(500), BY_USER VARCHAR(100), AT TIMESTAMP_NTZ)`);
  await sf.query(liveViewSql(V_LIVE, T.PLAN, T_APPR));
  _ensured = true;
}

/* ── parameters ── */
async function loadParams() {
  await ensureTables();
  const row = await sf.queryOne(
    `SELECT PARAMS, SAVED_BY, TO_VARCHAR(SAVED_AT, 'YYYY-MM-DD HH24:MI') AS SAVED_AT FROM ${T_PARAMS} t ORDER BY t.SAVED_AT DESC NULLS LAST, t.ID DESC LIMIT 1`);
  if (!row) return { params: normParams(DEFAULT_PARAMS), saved: false };
  return { params: normParams(j(row.PARAMS)), saved: true, savedBy: row.SAVED_BY, savedAt: row.SAVED_AT };
}

router.get('/auto-sale-gen/params', P_VIEW, asyncHandler(async (req, res) => {
  res.json({ ...(await loadParams()), defaults: normParams(DEFAULT_PARAMS) });
}));

router.post('/auto-sale-gen/params', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const params = normParams(req.body?.params || {});
  await sf.query(`INSERT INTO ${T_PARAMS} (PARAMS, SAVED_BY, SAVED_AT) SELECT PARSE_JSON(@p), @by, ${NOW_IST}`,
    { p: JSON.stringify(params), by: actor(req) });
  res.json({ ok: true, params });
}));

/* GET /auto-sale-gen/setup?rd= — the months a run date plans and the budget each would read */
router.get('/auto-sale-gen/setup', P_VIEW, asyncHandler(async (req, res) => {
  const yday = istYesterday();
  const rd = isDate(req.query.rd) && req.query.rd <= yday ? req.query.rd : yday;
  const months = monthsFrom(rd);
  const budget = await resolveBudget(months.map(m => m.label));
  const P = (await loadParams()).params;
  res.json({ rd, maxRd: yday, months: months.map(m => m.label), budget, blocks: defaultBlocks(rd, P) });
}));

/* ── compute ── */
const jobs = new Map();
const evict = id => setTimeout(() => jobs.delete(id), 60 * 60 * 1000).unref?.();

/* Taken before the first await and held until the run ends, so a double click cannot
   pass the RUNNING check twice (the RUNNING row covers other processes). */
const runGate = createRunGate();

router.post('/auto-sale-gen/compute', P_MANAGE, asyncHandler(async (req, res) => {
  if (!runGate.tryAcquire()) return res.status(409).json({ error: 'A run is already in progress.' });
  let started = false;
  try {
    await ensureTables();
    const running = await sf.queryOne(`SELECT RUN_ID FROM ${T_RUN} WHERE STATUS = 'RUNNING'
        AND STARTED_AT > DATEADD(HOUR, -2, ${NOW_IST}) ORDER BY RUN_ID DESC LIMIT 1`);
    const bad = validateCompute(req.body, { yesterday: istYesterday(), running: running?.RUN_ID ?? null });
    if (bad) return res.status(bad.status).json({ error: bad.error });

    const P = req.body.params ? normParams(req.body.params) : (await loadParams()).params;
    let blocks;
    try { blocks = parseBlocks(req.body.blocks, req.body.rd, P); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
    const job = await startRun({ rd: req.body.rd, P, by: actor(req), blocks });
    started = true;
    job.done.finally(() => runGate.release());
    res.json({ jobId: job.jobId, runId: job.runId, months: job.months, budget: job.budget, warnings: job.warnings });
  } finally {
    if (!started) runGate.release();
  }
}));

/** Insert the RUN row and start the compute in the background. Returns the job;
    job.done resolves when it ends. Shared by the route and scripts/asg_parity.js. */
async function startRun({ rd, P, by, blocks = defaultBlocks(rd, P) }) {
  await ensureTables();
  const months = monthsFrom(rd);
  const bgt = await resolveBudget(months.map(m => m.label));
  const noBgt = months.filter(m => !bgt[m.label].session).map(m => m.label);
  const warnings = noBgt.map(m => `No budget for ${m} — index 0 for that month.`);

  const runId = Date.now();
  await sf.query(`INSERT INTO ${T_RUN} (RUN_ID, STATUS, RUN_DATE, MONTHS, PARAMS, BGT_SESSIONS, BLOCKS, WARNINGS, STARTED_AT, STARTED_BY)
     SELECT ${runId}, 'RUNNING', '${rd}'::DATE, PARSE_JSON(@m), PARSE_JSON(@p), PARSE_JSON(@s), PARSE_JSON(@b), PARSE_JSON(@w), ${NOW_IST}, @by`,
  { m: JSON.stringify(months.map(m => m.label)), p: JSON.stringify(P), s: JSON.stringify(bgt), b: JSON.stringify(blocks), w: JSON.stringify(warnings), by });

  const jobId = `asg-${runId}`;
  const job = { jobId, runId: String(runId), phase: 'computing', started: Date.now(), ended: false, ok: null, months: months.map(m => m.label), warnings };
  jobs.set(jobId, job);
  Object.defineProperty(job, 'budget', { value: bgt, enumerable: false });

  const done = (async () => {
    try {
      const stmts = buildSql({ runId, rd, months, bgt, P, blocks });
      const out = await sf.batch([...stmts, warnSql()], { warehouse: WH, timeout: 1800 });
      const w = out[out.length - 1]?.[0] || {};
      const runWarn = [...warnings,
        ...(Number(w.NO_ARTICLE) ? [`${w.NO_ARTICLE} store-article-colour keys have no MIS product master row — skipped.`] : []),
        ...(Number(w.NO_PLANNING_MAJ_CAT) ? [`${w.NO_PLANNING_MAJ_CAT} keys have a MAJ_CAT missing from the planning product master — skipped.`] : []),
        ...(Number(w.NEG_STOCK) ? [`${w.NEG_STOCK} keys have negative store stock (counted as 0).`] : []),
        ...(!w.STOCK_DATE ? ['No stock snapshot within 7 days of the run date — store stock is 0.']
          : w.STOCK_DATE !== rd ? [`Stock read from ${w.STOCK_DATE} (no snapshot on ${rd}).`] : []),
      ];
      job.phase = 'counting';
      const cnt = await sf.queryOne(`SELECT COUNT(*) AS N, COUNT(DISTINCT ST_CD, GEN_ART_NUMBER, COLOR) AS K FROM ${T.PLAN} WHERE RUN_ID = ${runId}`);
      job.phase = 'pruning';
      for (const table of [T.PLAN, T.DIAG]) {
        await sf.query(pruneSql({ table, runTable: T_RUN, apprTable: T_APPR, runId, keepRuns: KEEP_RUNS }),
          {}, { warehouse: WH, timeout: 600 });
      }
      const elapsed = Date.now() - job.started;
      await sf.query(`UPDATE ${T_RUN} SET STATUS = 'DONE', ROWS_SAVED = ${Number(cnt?.N || 0)}, KEYS_SAVED = ${Number(cnt?.K || 0)},
          ELAPSED_MS = ${elapsed}, WARNINGS = PARSE_JSON(@w), STOCK_DATE = TRY_TO_DATE(@sd), COMPLETED_AT = ${NOW_IST}
          WHERE RUN_ID = ${runId}`, { w: JSON.stringify(runWarn), sd: w.STOCK_DATE || '' });
      Object.assign(job, { phase: 'done', ended: true, ok: true, rows: Number(cnt?.N || 0), keys: Number(cnt?.K || 0), warnings: runWarn, elapsedMs: elapsed });
    } catch (e) {
      Object.assign(job, { phase: 'failed', ended: true, ok: false, error: e.message });
      await sf.query(`UPDATE ${T_RUN} SET STATUS = 'FAILED', ERROR_MSG = @e, COMPLETED_AT = ${NOW_IST} WHERE RUN_ID = ${runId}`,
        { e: String(e.message).slice(0, 3900) }).catch(() => {});
    } finally { evict(jobId); }
  })();
  Object.defineProperty(job, 'done', { value: done, enumerable: false });
  return job;
}

router.get('/auto-sale-gen/status/:jobId', P_VIEW, asyncHandler(async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (job) return res.json(job);
  // A restart loses the handle, not the run — answer from the log.
  const runId = Number(String(req.params.jobId).replace(/^asg-/, ''));
  const row = Number.isFinite(runId)
    ? await sf.queryOne(`SELECT STATUS, ROWS_SAVED, KEYS_SAVED, WARNINGS, ERROR_MSG FROM ${T_RUN} WHERE RUN_ID = ${runId}`) : null;
  if (!row) return res.status(404).json({ error: 'Unknown job.' });
  const ended = row.STATUS !== 'RUNNING';
  res.json({ jobId: req.params.jobId, runId: String(runId), phase: row.STATUS.toLowerCase(), ended, ok: ended ? row.STATUS === 'DONE' : null,
    rows: row.ROWS_SAVED, keys: row.KEYS_SAVED, warnings: j(row.WARNINGS) || [], error: row.ERROR_MSG });
}));

router.get('/auto-sale-gen/runs', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const rows = await sf.query(`SELECT RUN_ID, STATUS, TO_VARCHAR(RUN_DATE, 'YYYY-MM-DD') AS RUN_DATE, MONTHS, BGT_SESSIONS, BLOCKS, WARNINGS,
      TO_VARCHAR(STOCK_DATE, 'YYYY-MM-DD') AS STOCK_DATE, ROWS_SAVED, KEYS_SAVED, ELAPSED_MS,
      TO_VARCHAR(STARTED_AT, 'YYYY-MM-DD HH24:MI') AS STARTED_AT, TO_VARCHAR(COMPLETED_AT, 'YYYY-MM-DD HH24:MI') AS COMPLETED_AT,
      STARTED_BY, ERROR_MSG FROM ${T_RUN}
      WHERE RUN_ID IN (SELECT RUN_ID FROM (SELECT RUN_ID FROM ${T_RUN} ORDER BY RUN_ID DESC LIMIT 30))
         OR RUN_ID IN (SELECT RUN_ID FROM ${T_APPR})
      ORDER BY RUN_ID DESC`);
  const [kept, appr] = await Promise.all([
    sf.query(`SELECT DISTINCT RUN_ID FROM ${T.PLAN}`),
    sf.query(`SELECT MONTH_YEAR, RUN_ID, APPROVED_BY, TO_VARCHAR(APPROVED_AT, 'YYYY-MM-DD HH24:MI') AS APPROVED_AT FROM ${T_APPR}`),
  ]);
  const keptSet = new Set(kept.map(r => String(r.RUN_ID)));
  res.json({
    runs: rows.map(r => ({ ...r, RUN_ID: String(r.RUN_ID), MONTHS: j(r.MONTHS), BGT_SESSIONS: j(r.BGT_SESSIONS), BLOCKS: j(r.BLOCKS), WARNINGS: j(r.WARNINGS),
      hasData: keptSet.has(String(r.RUN_ID)),
      approvedMonths: appr.filter(a => String(a.RUN_ID) === String(r.RUN_ID)).map(a => a.MONTH_YEAR) })),
    approval: appr.map(a => ({ ...a, RUN_ID: String(a.RUN_ID) })),
  });
}));

router.delete('/auto-sale-gen/runs/:runId', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const runId = Number(req.params.runId);
  if (!Number.isFinite(runId)) return res.status(400).json({ error: 'Bad runId.' });
  const used = await sf.query(`SELECT MONTH_YEAR FROM ${T_APPR} WHERE RUN_ID = ${runId}`);
  if (used.length) return res.status(409).json({ error: `Approved for ${used.map(r => r.MONTH_YEAR).join(', ')} — unapprove those months first.` });
  const run = await sf.queryOne(`SELECT STATUS FROM ${T_RUN} WHERE RUN_ID = ${runId}`);
  if (run?.STATUS === 'RUNNING') return res.status(409).json({ error: 'This run is still computing.' });
  await sf.query(`DELETE FROM ${T.PLAN} WHERE RUN_ID = ${runId}`, {}, { warehouse: WH, timeout: 600 });
  await sf.query(`DELETE FROM ${T.DIAG} WHERE RUN_ID = ${runId}`, {}, { warehouse: WH, timeout: 600 });
  await sf.query(`DELETE FROM ${T_RUN} WHERE RUN_ID = ${runId}`);
  res.json({ ok: true });
}));

/* ── result grid (O1), distinct values, summary (O3), diag (O2), CSV ── */
async function serveGrid(q, res, extra = {}) {
  let g;
  try { g = Q.gridQuery({ ...q, table: T.PLAN }); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const [rows, tot] = await Promise.all([
    sf.query(g.sql, {}, { timeout: 600 }),
    sf.queryOne(g.countSql),
  ]);
  return res.json({ data: rows, total: Number(tot?.N || 0), page: g.page, limit: g.limit, columns: Q.GRID_COLS, totals: tot, ...extra });
}
async function serveDistinct(q, res) {
  let sql;
  try { sql = Q.distinctQuery({ ...q, table: T.PLAN }); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  if (!sql) return res.json({ values: [], capped: false });
  const rows = await sf.query(sql);
  return res.json({ values: rows.map(r => (r.V == null ? '' : String(r.V))), capped: rows.length === 1000 });
}

router.get('/auto-sale-gen/result', P_VIEW, asyncHandler(async (req, res) => serveGrid(req.query, res)));
router.get('/auto-sale-gen/result/distinct', P_VIEW, asyncHandler(async (req, res) => serveDistinct(req.query, res)));

router.get('/auto-sale-gen/summary', P_VIEW, asyncHandler(async (req, res) => {
  let sql;
  try { sql = Q.summaryQuery({ table: T.PLAN, runId: req.query.runId, by: req.query.by || 'SEG' }); } catch (e) {
    return res.status(e.status || 400).json({ error: e.message });
  }
  res.json({ rows: await sf.query(sql, {}, { timeout: 600 }) });
}));

router.get('/auto-sale-gen/diag', P_VIEW, asyncHandler(async (req, res) => {
  const runId = Number(req.query.runId);
  const art = Number(req.query.art);
  if (!Number.isFinite(runId) || !Number.isFinite(art) || !req.query.st) return res.status(400).json({ error: 'runId, st, art, clr are required.' });
  const row = await sf.queryOne(`SELECT * FROM ${T.DIAG} WHERE RUN_ID = ${runId} AND ST_CD = @st AND GEN_ART_NUMBER = ${art} AND COLOR = @clr`,
    { st: String(req.query.st), clr: String(req.query.clr ?? '') });
  if (!row) return res.status(404).json({ error: 'No such row in this run.' });
  res.json({ row, columns: DIAG_COLS.map(c => c[0]) });
}));

router.get('/auto-sale-gen/export.csv', P_VIEW, asyncHandler(async (req, res) => {
  let g;
  try { g = Q.gridQuery({ ...req.query, table: T.PLAN, all: true }); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="auto_sale_gen_${Number(req.query.runId)}_${String(req.query.month || 'all').replace(/[^A-Z0-9-]/gi, '')}.csv"`);
  res.write(`${Q.GRID_COLS.join(',')}\n`);
  try {
    await sf.stream(g.sql, {}, Q.csvRowWriter(req, res, Q.GRID_COLS), { timeout: 1800 });
  } catch (e) {
    /* headers are out: a JSON error cannot follow, so cut the download (the browser shows it failed) */
    res.destroy(e);
    return;
  }
  res.end();
}));

/* ── approval ── */
const monthRe = /^[A-Z]{3}-\d{4}$/;
const cleanMonths = arr => [...new Set((Array.isArray(arr) ? arr : []).map(m => String(m).toUpperCase().trim()))].filter(m => monthRe.test(m));
const inList = months => months.map(m => `'${m}'`).join(', ');

router.post('/auto-sale-gen/approval', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const runId = Number(req.body?.runId);
  const months = cleanMonths(req.body?.months);
  const note = String(req.body?.note || '').slice(0, 500);
  if (!Number.isFinite(runId) || !months.length) return res.status(400).json({ error: 'runId and months are required.' });
  const run = await sf.queryOne(`SELECT STATUS FROM ${T_RUN} WHERE RUN_ID = ${runId}`);
  if (!run || run.STATUS !== 'DONE') return res.status(400).json({ error: 'Only a finished run can be approved.' });
  const have = await sf.query(`SELECT DISTINCT MONTH_YEAR AS M FROM ${T.PLAN} WHERE RUN_ID = ${runId} AND MONTH_YEAR IN (${inList(months)})`);
  const haveSet = new Set(have.map(r => r.M));
  const missing = months.filter(m => !haveSet.has(m));
  if (missing.length) return res.status(400).json({ error: `This run holds no rows for ${missing.join(', ')}.` });
  const by = actor(req);
  const prev = await sf.query(`SELECT MONTH_YEAR, RUN_ID FROM ${T_APPR} WHERE MONTH_YEAR IN (${inList(months)})`);
  const prevBy = Object.fromEntries(prev.map(r => [r.MONTH_YEAR, r.RUN_ID]));
  await sf.query(`MERGE INTO ${T_APPR} t
    USING (SELECT VALUE::STRING AS MONTH_YEAR FROM TABLE(FLATTEN(PARSE_JSON(@m)))) s ON t.MONTH_YEAR = s.MONTH_YEAR
    WHEN MATCHED THEN UPDATE SET t.RUN_ID = ${runId}, t.NOTE = @note, t.APPROVED_BY = @by, t.APPROVED_AT = ${NOW_IST}
    WHEN NOT MATCHED THEN INSERT (MONTH_YEAR, RUN_ID, NOTE, APPROVED_BY, APPROVED_AT) VALUES (s.MONTH_YEAR, ${runId}, @note, @by, ${NOW_IST})`,
  { m: JSON.stringify(months), note, by });
  for (const m of months) {
    const pr = prevBy[m] != null ? Number(prevBy[m]) : 'NULL';
    await sf.query(`INSERT INTO ${T_APPR_LOG} (ACTION, MONTH_YEAR, RUN_ID, PREV_RUN_ID, NOTE, BY_USER, AT)
      SELECT 'APPROVE', @m, ${runId}, ${pr}, @note, @by, ${NOW_IST}`, { m, note, by });
  }
  res.json({ ok: true, runId: String(runId), months });
}));

router.delete('/auto-sale-gen/approval', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const months = cleanMonths(req.body?.months);
  if (!months.length) return res.status(400).json({ error: 'months are required.' });
  const by = actor(req);
  const prev = await sf.query(`SELECT MONTH_YEAR, RUN_ID FROM ${T_APPR} WHERE MONTH_YEAR IN (${inList(months)})`);
  await sf.query(`DELETE FROM ${T_APPR} WHERE MONTH_YEAR IN (${inList(months)})`);
  for (const r of prev) {
    await sf.query(`INSERT INTO ${T_APPR_LOG} (ACTION, MONTH_YEAR, RUN_ID, PREV_RUN_ID, BY_USER, AT)
      SELECT 'UNAPPROVE', @m, NULL, ${Number(r.RUN_ID)}, @by, ${NOW_IST}`, { m: r.MONTH_YEAR, by });
  }
  res.json({ ok: true, removed: prev.length });
}));

router.get('/auto-sale-gen/approval-log', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const rows = await sf.query(`SELECT l.ACTION, l.MONTH_YEAR, TO_VARCHAR(l.RUN_ID) AS RUN_ID, TO_VARCHAR(l.PREV_RUN_ID) AS PREV_RUN_ID,
      l.NOTE, l.BY_USER, TO_VARCHAR(l.AT, 'YYYY-MM-DD HH24:MI') AS AT,
      TO_VARCHAR(l.AT, 'YYYY-MM-DD"T"HH24:MI:SS.FF3') AS AT_TS,
      -- the run each row names (approve: RUN_ID, unapprove: PREV_RUN_ID): when it ran, and whether it still exists
      TO_VARCHAR(r.STARTED_AT, 'YYYY-MM-DD HH24:MI') AS RUN_AT, r.STARTED_BY AS RUN_BY, IFF(r.RUN_ID IS NULL, FALSE, TRUE) AS RUN_EXISTS,
      TO_VARCHAR(p.STARTED_AT, 'YYYY-MM-DD HH24:MI') AS PREV_RUN_AT, IFF(p.RUN_ID IS NULL, FALSE, TRUE) AS PREV_RUN_EXISTS
    FROM ${T_APPR_LOG} l
    LEFT JOIN ${T_RUN} r ON r.RUN_ID = COALESCE(l.RUN_ID, l.PREV_RUN_ID)
    LEFT JOIN ${T_RUN} p ON p.RUN_ID = l.PREV_RUN_ID
    ORDER BY l.AT DESC LIMIT ${String(req.query.all || '') === '1' ? 5000 : 200}`);
  res.json({ log: rows });
}));

/* ── Live ── */
const MONS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const monthKey = m => { const [a, y] = String(m).split('-'); return Number(y) * 12 + MONS.indexOf(a); };

router.get('/auto-sale-gen/live/months', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const rows = await sf.query(`SELECT a.MONTH_YEAR, TO_VARCHAR(a.RUN_ID) AS RUN_ID, a.NOTE, a.APPROVED_BY,
      TO_VARCHAR(a.APPROVED_AT, 'YYYY-MM-DD HH24:MI') AS APPROVED_AT, TO_VARCHAR(r.RUN_DATE, 'YYYY-MM-DD') AS RUN_DATE,
      TO_VARCHAR(r.STARTED_AT, 'YYYY-MM-DD HH24:MI') AS RUN_AT, r.STARTED_BY AS RUN_BY
    FROM ${T_APPR} a LEFT JOIN ${T_RUN} r ON r.RUN_ID = a.RUN_ID`);
  const cur = monthKey(monthsFrom(istYesterday())[0].label);
  res.json({ months: rows.filter(r => monthKey(r.MONTH_YEAR) >= cur).sort((x, y) => monthKey(x.MONTH_YEAR) - monthKey(y.MONTH_YEAR)) });
}));

async function liveRuns(q) {
  const ms = cleanMonths(String(q.months || q.month || '').split(','));
  if (!ms.length) return [];
  const rows = await sf.query(`SELECT MONTH_YEAR, TO_VARCHAR(RUN_ID) AS RUN_ID FROM ${T_APPR} WHERE MONTH_YEAR IN (${inList(ms)})`);
  return rows.map(r => [r.RUN_ID, r.MONTH_YEAR]);
}
const liveQuery = (q, pairs) => ({ ...q, month: null, runId: pairs[0][0], livePairs: pairs });
router.get('/auto-sale-gen/live', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const pairs = await liveRuns(req.query);
  if (!pairs.length) return res.json({ data: [], total: 0, columns: Q.GRID_COLS, totals: null, approved: false });
  return serveGrid(liveQuery(req.query, pairs), res, { approved: true, runIds: pairs.map(p => p[0]) });
}));
router.get('/auto-sale-gen/live/distinct', P_VIEW, asyncHandler(async (req, res) => {
  const pairs = await liveRuns(req.query);
  if (!pairs.length) return res.json({ values: [], capped: false });
  return serveDistinct(liveQuery(req.query, pairs), res);
}));

module.exports = router;
module.exports.startRun = startRun;
module.exports.ensureTables = ensureTables;
