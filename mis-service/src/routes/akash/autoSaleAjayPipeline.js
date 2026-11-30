'use strict';
/* ============================================================================
   akash/autoSaleAjayPipeline.js — AKASH SIR MODULE : Auto Sale Plan (Ajay) › Pipeline (20-Nov-2026)
   ----------------------------------------------------------------------------
   One run generates every Ajay level in turn, each a LANE:
     MAJ   Auto Sale Plan (Ajay), store x MAJ CAT          autoSaleAjay.startCompute (+ TRF IN, Purchase)
     SZ SEG VND YRN WVE FIT CLR  the Ajay grid levels       autoSaleAjayGrid.startCompute (+ TRF IN, Purchase)
     GAC   Auto Sale Gen-Art Colour (its own workbook engine, autoSaleGenClr.startCompute) with its budget
           SHAPE read from Auto Sale Plan (Ajay) (budgetFrom 'AJAY'; the Gen-Art Colour page keeps its own source)
   Signed off with the user 20-Nov-2026:
     * every lane reads only its own inputs + Ajay's saved configuration; a lane that fails does not stop
       the next (its message is kept on the step);
     * as-of = yesterday IST unless given; months = the as-of month + the next (monthCount - 1), default 5;
       reference blocks = the engine's default L-7 / MTD / L-30 windows of the as-of;
     * GENERATE ONLY: nothing is approved - the planner approves each level on Auto Sale Saved (Ajay)
       (and Gen-Art Colour Saved);
     * one pipeline at a time. Stop ends it after the lane in progress (a running compute is not killed).
   Runs from the page (POST /run) and from the Dump Scheduler (kind aks_ajay_pipeline, daily 07:00, after the
   06:00 Day Variant Art Ref load and the 06:30 BGT SALE V fetch it reads).

     GET  /auto-sale-ajay-pipeline/meta        lanes + defaults
     POST /auto-sale-ajay-pipeline/run         { asOf?, monthCount?, levels? }
     POST /auto-sale-ajay-pipeline/stop
     GET  /auto-sale-ajay-pipeline/runs        the last 30 runs with their steps
   Tables (created here): AKS_OPS.AUTO_SALE_AJAY_PIPE_RUN, AKS_OPS.AUTO_SALE_AJAY_PIPE_STEP.
   ========================================================================== */
const os = require('os');
const express = require('express');
const router  = express.Router();
const sf = require('../../db/snowflake');
const { requireAuth } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const ajay = require('./autoSaleAjay');
const AG   = require('./autoSaleAjayGrid');
const GC   = require('./autoSaleGenClr');

const E = ajay.engine;
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const P_VIEW   = requirePermission('aks_asp_plan:view');
const P_MANAGE = requirePermission('aks_asp_build:manage');

const O = sf.SCHEMA.OPS;
const T_PRUN  = `${O}.AUTO_SALE_AJAY_PIPE_RUN`;
const T_PSTEP = `${O}.AUTO_SALE_AJAY_PIPE_STEP`;
const T_GC_RUN = `${O}.AUTO_GENCLR_RUN`;
const { NOW_IST } = E;

const LANES = [
  { key: 'MAJ', label: 'MAJ CAT' },
  ...['SZ', 'SEG', 'VND', 'YRN', 'WVE', 'FIT', 'CLR'].filter(k => AG.ENABLED.has(k)).map(k => ({ key: k, label: AG.LEVELS[k].label })),
  { key: 'GAC', label: 'Gen-Art × Colour' },
];
const LANE_KEYS = LANES.map(l => l.key);
const RUN_TABLE = { MAJ: E.T_RUN, GAC: T_GC_RUN };   // the grid lanes: autoSaleAjayGrid's run table
const runTableOf = k => RUN_TABLE[k] || AG.T.RUN;

/* Same identity the Dump Scheduler stamps on its runs (DUMP_INSTANCE_NAME, else the OS hostname). */
const HOST = String(process.env.DUMP_INSTANCE_NAME || '').trim().slice(0, 150) || String(os.hostname() || '').trim().slice(0, 150) || 'unknown';

let ensured = null;
function ensureTables() {
  if (!ensured) {
    ensured = (async () => {
      await sf.query(`CREATE TABLE IF NOT EXISTS ${T_PRUN} (PIPE_ID NUMBER NOT NULL, STATUS VARCHAR(20), AS_OF DATE, MONTHS VARIANT,
        LEVELS VARIANT, TRIGGER_BY VARCHAR(20), STARTED_AT TIMESTAMP_NTZ, COMPLETED_AT TIMESTAMP_NTZ, STARTED_BY VARCHAR(100), MESSAGE VARCHAR(4000))`);
      await sf.query(`CREATE TABLE IF NOT EXISTS ${T_PSTEP} (PIPE_ID NUMBER NOT NULL, LANE VARCHAR(10), SEQ NUMBER, STATUS VARCHAR(20),
        RUN_ID NUMBER, ROWS_N NUMBER, STARTED_AT TIMESTAMP_NTZ, COMPLETED_AT TIMESTAMP_NTZ, MESSAGE VARCHAR(4000))`);
      await sf.query(`ALTER TABLE ${T_PRUN} ADD COLUMN IF NOT EXISTS HOST_NAME VARCHAR(150)`);
      await reapOrphans();
    })().catch((e) => { ensured = null; throw e; });
  }
  return ensured;
}

/* ORPHAN REAP (25-Nov-2026): the pipeline lives in this process's memory, so a run row still RUNNING for THIS host
   while this process has none in hand was cut off by a service restart (24-Nov and 25-Nov: DataCenter restarted
   mid-run). Left alone the row blocked every new run for 8 h with "already running", with nothing to Stop.
   Scoped to HOST_NAME so a restart here never closes a live run on the other server. Closes the row, its
   RUNNING/PENDING steps, and the lane's engine run that died with it. */
async function reapOrphans() {
  if (current) return;
  const rows = await sf.query(`SELECT TO_VARCHAR(PIPE_ID) AS PIPE_ID FROM ${T_PRUN} WHERE STATUS = 'RUNNING' AND HOST_NAME = @h`, { h: HOST }).catch(() => []);
  for (const { PIPE_ID } of rows) {
    const id = Number(PIPE_ID);
    const live = await sf.query(`SELECT LANE, TO_VARCHAR(RUN_ID) AS RUN_ID FROM ${T_PSTEP} WHERE PIPE_ID = ${id} AND STATUS = 'RUNNING' AND RUN_ID IS NOT NULL`).catch(() => []);
    for (const s of live) {
      await sf.query(`UPDATE ${runTableOf(s.LANE)} SET STATUS = 'FAILED', ERROR_MSG = @m WHERE RUN_ID = ${Number(s.RUN_ID)} AND STATUS = 'RUNNING'`,
        { m: `Interrupted by service restart on ${HOST} (Ajay pipeline ${id}).` }).catch(() => {});
    }
    await sf.query(`UPDATE ${T_PSTEP} SET STATUS = IFF(STATUS = 'RUNNING', 'FAILED', 'SKIPPED'), COMPLETED_AT = ${NOW_IST},
        MESSAGE = IFF(STATUS = 'RUNNING', @m, 'Pipeline interrupted.') WHERE PIPE_ID = ${id} AND STATUS IN ('RUNNING', 'PENDING')`,
      { m: `Interrupted by service restart on ${HOST}` }).catch(() => {});
    await sf.query(`UPDATE ${T_PRUN} SET STATUS = 'FAILED', COMPLETED_AT = ${NOW_IST}, MESSAGE = @m WHERE PIPE_ID = ${id} AND STATUS = 'RUNNING'`,
      { m: `Interrupted by service restart on ${HOST}.` }).catch(() => {});
    console.log(`[ajay-pipeline] reaped orphaned pipeline ${id} on ${HOST}`);
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const SNIP = s => String(s || '').slice(0, 3900);
async function setStep(pipeId, lane, patch) {
  const sets = []; const p = { l: lane };
  if (patch.status) { sets.push('STATUS = @s'); p.s = patch.status; }
  if (patch.runId != null) sets.push(`RUN_ID = ${Number(patch.runId)}`);
  if (patch.rows != null) sets.push(`ROWS_N = ${Number(patch.rows)}`);
  if (patch.message != null) { sets.push('MESSAGE = @m'); p.m = SNIP(patch.message); }
  if (patch.started) sets.push(`STARTED_AT = ${NOW_IST}`);
  if (patch.done) sets.push(`COMPLETED_AT = ${NOW_IST}`);
  if (sets.length) await sf.query(`UPDATE ${T_PSTEP} SET ${sets.join(', ')} WHERE PIPE_ID = ${pipeId} AND LANE = @l`, p).catch(() => {});
}

/* start a lane's compute; a 409 (that engine is busy) is waited out, up to 60 min */
async function startLane(lane, cfg, by, isCancelled) {
  const t0 = Date.now();
  for (;;) {
    const r = lane === 'MAJ'
      ? await ajay.startCompute({ asOf: cfg.asOf, months: cfg.months, blocks: E.defaultBlocks(cfg.asOf), stockDates: cfg.stockDates, ...(cfg.scope ? { scope: cfg.scope } : {}) }, by)
      : lane === 'GAC'
        ? await GC.startCompute({ runDate: cfg.asOf, months: cfg.months, budgetFrom: 'AJAY', ...(cfg.scope ? { scope: cfg.scope } : {}),
          note: `Auto Sale Plan (Ajay) pipeline ${cfg.pipeId}` }, by)
        : await AG.startCompute({ level: lane, asOf: cfg.asOf, months: cfg.months, blocks: E.defaultBlocks(cfg.asOf), stockDates: cfg.stockDates, ...(cfg.scope ? { scope: cfg.scope } : {}) }, by);
    if (r.status !== 409) return r;
    if (isCancelled() || Date.now() - t0 > 60 * 60 * 1000) return r;
    await sleep(30000);
  }
}
/* wait for the lane's run row to leave RUNNING (a compute can take long at store x size x 5 months: 3 h cap) */
async function waitRun(lane, runId, isCancelled) {
  const t0 = Date.now();
  for (;;) {
    const r = await sf.queryOne(`SELECT STATUS, ROWS_SAVED, ERROR_MSG FROM ${runTableOf(lane)} WHERE RUN_ID = ${Number(runId)}`).catch(() => null);
    if (r && r.STATUS !== 'RUNNING') return r;
    if (Date.now() - t0 > 3 * 3600 * 1000) return { STATUS: 'TIMEOUT', ERROR_MSG: 'Still RUNNING after 3 h - left to finish on its own.' };
    await sleep(isCancelled() ? 5000 : 10000);
  }
}

/* Is the as-of day's Open Stock saved? Store Stock: a usable load of that date (grouped by store x MAJ CAT,
   no filter - what OPENING stock and STOCK QTY read). DC Stock: that date on SLV_DC_STOCK_LOC_META (Purchase). */
const T_DC_META = `${sf.SCHEMA.SILVER}.SLV_DC_STOCK_LOC_META`;
async function stockReady(day) {
  const miss = [];
  const ss = await E.stockSession(day).catch(e => ({ ok: false, why: e.message }));
  if (!ss.ok) miss.push(`Store Stock ${day} (${ss.why || 'not saved'})`);
  const dc = await sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_DC_META} WHERE AS_OF_DT = @d`, { d: day }).catch(() => null);
  if (!Number(dc?.N)) miss.push(`DC Stock ${day}`);
  return miss;
}
/* The Open Stock dates the lanes read (user, 26-Nov-2026: "run D-1, if not exist take the newest", no wait):
   the as-of day's Store Stock + DC Stock when both are saved, else the NEWEST saved on or before the as-of.
   Returns { op, dc, note } ('' = none saved -> as-of 0001 stock / the MSA GRT upload). */
async function newestStock(day) {
  const st = await E.stkSessionFor(day).catch(() => null);            // newest usable Store Stock load, as-of - 7 .. as-of
  const dc = await sf.queryOne(`SELECT MAX(AS_OF_DT) AS D FROM ${T_DC_META} WHERE AS_OF_DT <= @d`, { d: day }).catch(() => null);
  return { op: st?.date ? String(st.date) : '', dc: dc?.D ? String(dc.D) : '' };
}
async function pickStock(day, pipeId) {
  const miss = await stockReady(day);
  if (!miss.length) return { op: day, dc: day, note: null };
  const n = await newestStock(day);
  const note = `Open Stock ${day} not saved (missing: ${miss.join('; ')}) - newest used: Store Stock ${n.op || 'none (as-of 0001 stock)'}, DC Stock ${n.dc || 'none (MSA GRT upload)'}.`;
  console.warn(`[ajay-pipeline] ${pipeId}: ${note}`);
  await sf.query(`UPDATE ${T_PRUN} SET MESSAGE = @m WHERE PIPE_ID = ${pipeId}`, { m: SNIP(note) }).catch(() => {});
  return { ...n, note };
}

let current = null;   // { pipeId, cancel }
const monthsOf = (asOf, n) => {
  const b = E.monthFirst(E.parse(asOf));
  return Array.from({ length: Math.min(13, Math.max(1, n)) }, (_, i) => E.monthLabel(E.monthAdd(b, i)));
};

/* Run the pipeline. Resolves when every lane has finished: { ok, pipeId, steps: [{ lane, status, runId, rows, message }] }.
   onProgress(done, total, currentLabel) - the Dump Scheduler's progress. */
async function runPipeline({ asOf = null, monthCount = 5, levels = null, scope = null, by = 'system', trigger = 'PAGE', onProgress = () => {}, isCancelled = () => false } = {}) {
  await ensureTables();
  if (current) throw Object.assign(new Error(`An Auto Sale Plan (Ajay) pipeline is already running (${current.pipeId}).`), { code: 'DUP', status: 409 });
  const live = await sf.queryOne(`SELECT TO_VARCHAR(PIPE_ID) AS PIPE_ID, COALESCE(HOST_NAME, '?') AS HOST_NAME, TO_VARCHAR(STARTED_AT, 'DD-Mon HH24:MI') AS AT
    FROM ${T_PRUN} WHERE STATUS = 'RUNNING' AND STARTED_AT > DATEADD(HOUR, -8, ${NOW_IST}) LIMIT 1`);
  if (live) throw Object.assign(new Error(`An Auto Sale Plan (Ajay) pipeline is already running (${live.PIPE_ID}, on ${live.HOST_NAME}, started ${live.AT}).`), { code: 'DUP', status: 409 });
  const day = E.isDate(asOf) && asOf <= E.istYesterday() ? asOf : E.istYesterday();
  const lanes = (Array.isArray(levels) && levels.length ? LANE_KEYS.filter(k => levels.map(x => String(x).toUpperCase()).includes(k)) : LANE_KEYS);
  if (!lanes.length) throw Object.assign(new Error(`Pick at least one level - ${LANE_KEYS.join(', ')}.`), { status: 400 });
  const months = monthsOf(day, Number(monthCount) || 5);
  const pipeId = Date.now();
  const me = { pipeId, cancel: false };
  current = me;
  const cancelled = () => me.cancel || isCancelled();
  try {
    await sf.query(`INSERT INTO ${T_PRUN} (PIPE_ID, STATUS, AS_OF, MONTHS, LEVELS, TRIGGER_BY, STARTED_AT, STARTED_BY, HOST_NAME)
      SELECT ${pipeId}, 'RUNNING', '${day}'::DATE, PARSE_JSON(@m), PARSE_JSON(@l), @t, ${NOW_IST}, @by, @h`,
    { m: JSON.stringify(months), l: JSON.stringify(lanes), t: String(trigger).slice(0, 20), by: String(by).slice(0, 100), h: HOST });
    /* INSERT-THEN-CHECK. The `live` read above races: on 24-Nov-2026 two installs fired the 06:45
       schedule 0.3 s apart, both read "nothing running", and both ran every lane - the loser then
       starved on 409s for an hour. Now that our row exists, both sides can see each other, and
       "the OLDER live row wins" (STARTED_AT, then PIPE_ID) settles it the same way from either side. */
    const older = await sf.queryOne(`SELECT PIPE_ID FROM ${T_PRUN}
      WHERE STATUS = 'RUNNING' AND PIPE_ID <> ${pipeId} AND STARTED_AT > DATEADD(HOUR, -8, ${NOW_IST})
        AND (STARTED_AT < (SELECT STARTED_AT FROM ${T_PRUN} WHERE PIPE_ID = ${pipeId})
             OR (STARTED_AT = (SELECT STARTED_AT FROM ${T_PRUN} WHERE PIPE_ID = ${pipeId}) AND PIPE_ID < ${pipeId}))
      ORDER BY STARTED_AT, PIPE_ID LIMIT 1`);
    if (older) {
      const msg = `Another Auto Sale Plan (Ajay) pipeline started at the same time (${older.PIPE_ID}) - this one stood down.`;
      await sf.query(`UPDATE ${T_PRUN} SET STATUS = 'SKIPPED', COMPLETED_AT = ${NOW_IST}, MESSAGE = @m WHERE PIPE_ID = ${pipeId}`, { m: msg }).catch(() => {});
      throw Object.assign(new Error(msg), { code: 'DUP', status: 409, standDown: true });
    }
    for (const [i, k] of lanes.entries()) {
      await sf.query(`INSERT INTO ${T_PSTEP} (PIPE_ID, LANE, SEQ, STATUS) SELECT ${pipeId}, @l, ${i + 1}, 'PENDING'`, { l: k });
    }
    /* OPEN STOCK (user, 26-Nov-2026): the as-of day's Store Stock + DC Stock, else the newest saved - no wait.
       Every lane reads these same dates (pickStock). */
    const stockDates = await pickStock(day, pipeId);
    const steps = [];
    for (const [i, lane] of lanes.entries()) {
      const label = LANES.find(l => l.key === lane).label;
      if (cancelled()) { await setStep(pipeId, lane, { status: 'SKIPPED', message: 'Pipeline stopped.' }); steps.push({ lane, status: 'SKIPPED' }); continue; }
      onProgress(i, lanes.length, label);
      await setStep(pipeId, lane, { status: 'RUNNING', started: true });
      let st;
      try {
        const r = await startLane(lane, { asOf: day, months, scope, pipeId, stockDates }, by, cancelled);
        if (r.status !== 200) {
          st = { lane, status: 'FAILED', message: r.json?.error || `HTTP ${r.status}` };
        } else {
          const runId = r.json.runId;
          const warn = [...(r.json.warnings || []), ...(stockDates.note && lane !== 'GAC' ? [stockDates.note] : [])].join(' · ');
          await setStep(pipeId, lane, { runId, message: warn ? `Running · ${warn}` : 'Running' });
          const w = await waitRun(lane, runId, cancelled);
          st = { lane, runId, rows: Number(w.ROWS_SAVED || 0),
            status: w.STATUS === 'DONE' || w.STATUS === 'HELD' ? (w.ERROR_MSG ? 'DONE_WARN' : 'DONE') : 'FAILED',
            message: [w.ERROR_MSG, warn].filter(Boolean).join(' · ') || null };
        }
      } catch (e) { st = { lane, status: 'FAILED', message: e.message }; }
      await setStep(pipeId, lane, { status: st.status, runId: st.runId, rows: st.rows, message: st.message || '', done: true });
      steps.push(st);
    }
    onProgress(lanes.length, lanes.length, '');
    const failed = steps.filter(s => s.status === 'FAILED');
    const status = cancelled() ? 'STOPPED' : failed.length ? (failed.length === steps.length ? 'FAILED' : 'PARTIAL') : 'DONE';
    const message = failed.length ? `Failed: ${failed.map(s => `${s.lane} (${s.message || 'error'})`).join('; ')}` : null;
    await sf.query(`UPDATE ${T_PRUN} SET STATUS = @s, COMPLETED_AT = ${NOW_IST}, MESSAGE = @m WHERE PIPE_ID = ${pipeId}`, { s: status, m: message ? SNIP(message) : null });
    return { ok: status === 'DONE', status, pipeId, asOf: day, months, steps, message };
  } catch (e) {
    if (!e.standDown) await sf.query(`UPDATE ${T_PRUN} SET STATUS = 'FAILED', COMPLETED_AT = ${NOW_IST}, MESSAGE = @m WHERE PIPE_ID = ${pipeId}`, { m: SNIP(e.message) }).catch(() => {});
    throw e;
  } finally { if (current === me) current = null; }
}

/* ── routes ── */
router.use('/auto-sale-ajay-pipeline', requireAuth);
router.get('/auto-sale-ajay-pipeline/meta', P_VIEW, asyncHandler(async (req, res) => {
  const asOf = E.istYesterday();
  res.json({ lanes: LANES, defaults: { asOf, monthCount: 5, months: monthsOf(asOf, 5) }, running: current ? String(current.pipeId) : null });
}));
router.post('/auto-sale-ajay-pipeline/run', P_MANAGE, asyncHandler(async (req, res) => {
  const b = req.body || {};
  if (current) return res.status(409).json({ error: `A pipeline is already running (${current.pipeId}).` });
  const p = runPipeline({ asOf: b.asOf, monthCount: b.monthCount, levels: b.levels, by: E.actor(req), trigger: 'PAGE' });
  p.catch(e => console.error(`[ajay-pipeline] ${e.message}`));
  await sleep(1500);   // the run row is written by now; the page polls /runs
  res.json({ ok: true, pipeId: current ? String(current.pipeId) : null });
}));
router.post('/auto-sale-ajay-pipeline/stop', P_MANAGE, asyncHandler(async (req, res) => {
  if (!current) return res.json({ ok: true, stopped: false });
  current.cancel = true;
  res.json({ ok: true, stopped: true, pipeId: String(current.pipeId) });
}));
router.get('/auto-sale-ajay-pipeline/runs', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const runs = await sf.query(`SELECT TO_VARCHAR(PIPE_ID) AS PIPE_ID, STATUS, TO_VARCHAR(AS_OF) AS AS_OF, MONTHS, LEVELS, TRIGGER_BY,
      TO_VARCHAR(STARTED_AT, 'YYYY-MM-DD HH24:MI') AS STARTED_AT, TO_VARCHAR(COMPLETED_AT, 'YYYY-MM-DD HH24:MI') AS COMPLETED_AT, STARTED_BY, MESSAGE
    FROM ${T_PRUN} ORDER BY PIPE_ID DESC LIMIT 30`);
  const ids = runs.map(r => r.PIPE_ID);
  const steps = ids.length ? await sf.query(`SELECT TO_VARCHAR(PIPE_ID) AS PIPE_ID, LANE, SEQ, STATUS, TO_VARCHAR(RUN_ID) AS RUN_ID, ROWS_N,
      TO_VARCHAR(STARTED_AT, 'YYYY-MM-DD HH24:MI:SS') AS STARTED_AT, TO_VARCHAR(COMPLETED_AT, 'YYYY-MM-DD HH24:MI:SS') AS COMPLETED_AT, MESSAGE
    FROM ${T_PSTEP} WHERE PIPE_ID IN (${ids.join(', ')}) ORDER BY PIPE_ID DESC, SEQ`) : [];
  const jp = v => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return v; } })() : v);
  res.json({ lanes: LANES, running: current ? String(current.pipeId) : null,
    runs: runs.map(r => ({ ...r, MONTHS: jp(r.MONTHS), LEVELS: jp(r.LEVELS), steps: steps.filter(s => s.PIPE_ID === r.PIPE_ID) })) });
}));

module.exports = router;
module.exports.runPipeline = runPipeline;
module.exports.stopPipeline = () => { if (current) current.cancel = true; return !!current; };
module.exports.LANES = LANES;
