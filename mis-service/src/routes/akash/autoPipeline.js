'use strict';
/* ============================================================================
   akash/autoPipeline.js — Auto Sale → Transfer In → Purchase pipeline (03-Nov-2026)
   Mounted at /api/aks-saleplan (same prefix as the engines: no gateway edits).
   ----------------------------------------------------------------------------
   One Execute runs the whole chain for one or more LEVELS (MAJ = Auto Sale,
   store x MAJ_CAT; SZ / SEG / VND / YRN / WVE / FIT / CLR = Auto Sale Sub-Grid;
   GAC = Gen-Art x Colour, a Sub-Grid level: the MAJ CAT algorithm at store x gen-art x colour),
   each level a LANE of five STAGES, in order:

   GEN-ART x COLOUR (04-Nov-2026, user: "use the same MAJ CAT algorithm without any gap"): the lane is
   Sub-Grid level GAC — Auto Sale's own SQL at store x MAJ_CAT x gen-art x colour, budget / display from
   Bulk Upload > Sub-Level > Gen-Art x Colour. The Gen-Art Colour workbook engine (autoSaleGenClr.js,
   GC_* levels) is kept for its own pages but is no longer a pipeline lane; its branches below (isGc,
   gcShared) are inert while PIPE_GC is empty.

     PRECHECK     inputs before any compute: as-of <= yesterday, the base month's
                  budget (Month Plan for MAJ, the level's grid budget otherwise),
                  the DC stock date. Warnings (a later month with no budget) pass.
     SALE         Generate — autoSaleNew.startCompute / autoSaleGrid.startGridCompute,
                  then wait for the run (the engines run in the background). Another
                  run in progress (409) = the stage QUEUES and retries.
     TRANSFER_IN  quality gate on the run's 18 Transfer In columns (worked inside
                  Generate): every month present, TRF IN QTY filled, none negative.
                  A Transfer In failure is RE-WORKED once (rerunTrf) before failing.
     APPROVE      policy: NONE (skipped — Purchase reads the pipeline's own run) or
                  AUTO (the run's current-and-later months become the Live plan).
     PURCHASE     Auto PR (autoPr.executeAutoPr) on the SALE run, pinned by id: the
                  Purchase Plan algorithm, RDC x MAJ_CAT[ x GRID_VALUE] x month.

   OPTIONAL SCOPE (05-Nov-2026, as on Gen-Art Colour): states / stores / store status / segments /
   divisions / sub divisions / major categories, one set for every lane (autoSaleNew normScope). The
   engines narrow the compute by store and drop the rows outside the product keys after it, so a kept
   row plans exactly as in a full run. A scoped run is never Live: Approve must be NONE (the engines
   refuse it too). A STORE filter also skips PURCHASE — Auto PR nets the RDC's whole DC stock against
   the demand, so a partial store set would under-buy; a product-only scope purchases normally.

   GUARANTEES
     * State is in Snowflake, not memory: a pipeline, its stages (with the child run
       ids = lineage) and an event log. AUTO_PR_RUN.PIPELINE_ID points back.
     * Single flight: one pipeline RUNNING at a time (heartbeat every 30 s).
     * A restart loses the runner, not the work: a RUNNING pipeline whose heartbeat is
       older than 3 min reads as INTERRUPTED; RESUME re-enters at the first stage not
       DONE, re-using a finished child run (idempotent — no second Generate).
     * CANCEL is co-operative: checked between stages and while waiting; a Snowflake
       statement already sent finishes, and its run stays a normal saved run.
     * continueOnError (default on): a failed lane does not stop the next level;
       the pipeline ends DONE, PARTIAL (some lanes failed) or FAILED.

     GET    /auto-pipeline/meta                 levels, stages, defaults, months + budget
     POST   /auto-pipeline/validate             PRECHECK every level, nothing written
     POST   /auto-pipeline/run                  start
     GET    /auto-pipeline/runs                 history
     GET    /auto-pipeline/runs/:id             run + stages + events
     POST   /auto-pipeline/runs/:id/cancel | /resume
     DELETE /auto-pipeline/runs/:id             the pipeline's records (child runs kept)

   Tables: db-scripts/534 (created here too on first use).
   ========================================================================== */
const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { requireAuth } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const ASN  = require('./autoSaleNew');
const GRID = require('./autoSaleGrid');
const PR   = require('./autoPr');
const GC   = require('./autoSaleGenClr');

const E = ASN.engine;
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
router.use(requireAuth);

const P_VIEW   = requirePermission('aks_asp_plan:view');
const P_MANAGE = requirePermission('aks_asp_build:manage');

const O = sf.SCHEMA.OPS;
const G = sf.SCHEMA.GOLD;
const T_PIPE  = `${O}.AUTO_PIPELINE_RUN`;
const T_STAGE = `${O}.AUTO_PIPELINE_STAGE`;
const T_EVENT = `${O}.AUTO_PIPELINE_EVENT`;
const { NOW_IST, WH } = E;

const STAGES = ['PRECHECK', 'SALE', 'TRANSFER_IN', 'APPROVE', 'PURCHASE'];
const STAGE_LABEL = { PRECHECK: 'Pre-check', SALE: 'Auto Sale', TRANSFER_IN: 'Transfer In', APPROVE: 'Approve', PURCHASE: 'Purchase (Auto PR)' };
/* { MAJ, SZ, SEG, VND, YRN, WVE, FIT, CLR, GC_AC } - of the Gen-Art Colour levels only Gen-Art x Colour */
const PIPE_GC = new Set();   // no workbook-engine lane: Gen-Art x Colour runs as Sub-Grid level GAC
const LEVELS = Object.fromEntries(Object.entries(PR.PR_LEVELS).filter(([k, v]) => !v.gc || PIPE_GC.has(k)));
const isGc   = l => !!LEVELS[l]?.gc;             // Auto Sale Gen-Art Colour
const isGrid = l => l !== 'MAJ' && !isGc(l);     // Auto Sale Sub-Grid
const levelName = l => (isGc(l) ? `Gen-Art Colour ${LEVELS[l].label}` : isGrid(l) ? `Sub-Grid ${LEVELS[l].label}` : 'MAJ CAT');
const HEARTBEAT_MS = 30_000;
const STALE_MIN    = 3;
const POLL_MS      = 10_000;
const SALE_TIMEOUT_MS  = 4 * 3600_000;
const QUEUE_TIMEOUT_MS = 60 * 60_000;           // wait up to 1 h for another engine run to finish
const TRF_NULL_TOLERANCE = 0.01;                 // > 1 % of rows without TRF IN QTY = the gate fails
const SNIP = (s, n = 3900) => String(s ?? '').slice(0, n);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const jparse = v => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return v; } })() : v);
const actor = req => (req.user && (req.user.username || req.user.email)) || 'system';
const MONTH_RE = /^[A-Z]{3}-\d{4}$/;

/* ── tables ─────────────────────────────────────────────────────────────── */
let ensured = null;
function ensureTables() {
  if (!ensured) {
    ensured = (async () => {
      await sf.query(`CREATE TABLE IF NOT EXISTS ${T_PIPE} (
        PIPELINE_ID NUMBER(38,0) NOT NULL, STATUS VARCHAR(20) NOT NULL, AS_OF DATE, MONTHS VARIANT, LEVELS VARIANT,
        CONFIG VARIANT, NOTE VARCHAR(500), STARTED_BY VARCHAR(200), STARTED_AT TIMESTAMP_NTZ, COMPLETED_AT TIMESTAMP_NTZ,
        HEARTBEAT_AT TIMESTAMP_NTZ, CANCEL_REQ BOOLEAN DEFAULT FALSE, ERROR_MSG VARCHAR(4000), SUMMARY VARIANT)`);
      await sf.query(`CREATE TABLE IF NOT EXISTS ${T_STAGE} (
        PIPELINE_ID NUMBER(38,0) NOT NULL, LEVEL VARCHAR(10) NOT NULL, SEQ NUMBER(3,0), STAGE VARCHAR(20) NOT NULL,
        STATUS VARCHAR(20) NOT NULL, ATTEMPTS NUMBER(5,0) DEFAULT 0, CHILD_RUN_ID NUMBER(38,0), METRICS VARIANT,
        MESSAGE VARCHAR(4000), STARTED_AT TIMESTAMP_NTZ, COMPLETED_AT TIMESTAMP_NTZ, ELAPSED_MS NUMBER(38,0))`);
      await sf.query(`CREATE TABLE IF NOT EXISTS ${T_EVENT} (
        PIPELINE_ID NUMBER(38,0) NOT NULL, LEVEL VARCHAR(10), STAGE VARCHAR(20), SEVERITY VARCHAR(10), MSG VARCHAR(4000),
        AT TIMESTAMP_NTZ)`);
    })().catch(e => { ensured = null; throw e; });
  }
  return ensured;
}

/* ── state helpers ──────────────────────────────────────────────────────── */
async function ev(pid, level, stage, severity, msg) {
  await sf.query(`INSERT INTO ${T_EVENT} (PIPELINE_ID, LEVEL, STAGE, SEVERITY, MSG, AT)
    SELECT ${pid}, @l, @s, @v, @m, ${NOW_IST}`, { l: level, s: stage, v: severity, m: SNIP(msg) }).catch(() => {});
}
async function setStage(pid, level, stage, patch) {
  const sets = [];
  const p = { l: level, s: stage };
  if (patch.status)                 { sets.push('STATUS = @st'); p.st = patch.status; }
  if (patch.message !== undefined)  { sets.push('MESSAGE = @msg'); p.msg = patch.message == null ? null : SNIP(patch.message); }
  if (patch.metrics !== undefined)  { sets.push('METRICS = PARSE_JSON(@mt)'); p.mt = JSON.stringify(patch.metrics ?? null); }
  if (patch.child !== undefined)    sets.push(`CHILD_RUN_ID = ${patch.child == null ? 'NULL' : Number(patch.child)}`);
  if (patch.start)                  sets.push(`STARTED_AT = ${NOW_IST}, COMPLETED_AT = NULL, ELAPSED_MS = NULL, ATTEMPTS = COALESCE(ATTEMPTS, 0) + 1`);
  if (patch.end)                    sets.push(`COMPLETED_AT = ${NOW_IST}, ELAPSED_MS = DATEDIFF(MILLISECOND, STARTED_AT, ${NOW_IST})`);
  if (!sets.length) return;
  await sf.query(`UPDATE ${T_STAGE} SET ${sets.join(', ')} WHERE PIPELINE_ID = ${pid} AND LEVEL = @l AND STAGE = @s`, p);
}
const stagesOf = (pid, level) => sf.query(`SELECT STAGE, STATUS, TO_VARCHAR(CHILD_RUN_ID) AS CHILD_RUN_ID, METRICS
  FROM ${T_STAGE} WHERE PIPELINE_ID = ${pid} AND LEVEL = @l ORDER BY SEQ`, { l: level });

/* RUNNING with a heartbeat older than STALE_MIN = its runner is gone (a restart): INTERRUPTED */
async function sweepStale() {
  await ensureTables();
  const stale = await sf.query(`SELECT PIPELINE_ID FROM ${T_PIPE} WHERE STATUS = 'RUNNING'
      AND COALESCE(HEARTBEAT_AT, STARTED_AT) < DATEADD(MINUTE, -${STALE_MIN}, ${NOW_IST})`);
  for (const r of stale) {
    const pid = Number(r.PIPELINE_ID);
    if (active.has(pid)) continue;
    await sf.query(`UPDATE ${T_PIPE} SET STATUS = 'INTERRUPTED', COMPLETED_AT = ${NOW_IST},
        ERROR_MSG = 'The runner stopped (service restart) — Resume continues from the first stage not done.'
      WHERE PIPELINE_ID = ${pid} AND STATUS = 'RUNNING'`);
    await sf.query(`UPDATE ${T_STAGE} SET STATUS = 'INTERRUPTED' WHERE PIPELINE_ID = ${pid} AND STATUS = 'RUNNING'`);
    await ev(pid, null, null, 'WARN', 'Marked INTERRUPTED: no heartbeat (service restart).');
  }
}

/* ── config ─────────────────────────────────────────────────────────────── */
function normConfig(body) {
  const b = body || {};
  const err = m => Object.assign(new Error(m), { status: 400 });
  const asOf = String(b.asOf || '');
  if (!E.isDate(asOf)) throw err('asOf (YYYY-MM-DD) is required.');
  if (asOf > E.istYesterday()) throw err(`As-of ${asOf} is today or later — pick ${E.istYesterday()} or earlier.`);
  const base = E.monthLabel(E.monthFirst(E.parse(asOf)));
  const months = [...new Set([base, ...(Array.isArray(b.months) ? b.months : []).map(m => String(m).toUpperCase().trim())])]
    .filter(m => MONTH_RE.test(m) && E.parseMonthLabel(m) >= E.parseMonthLabel(base))
    .sort((x, y) => E.parseMonthLabel(x) - E.parseMonthLabel(y)).slice(0, 13);
  /* Auto PR chains month to month: the months must be consecutive from the base month */
  for (let i = 1; i < months.length; i++) {
    if (E.monthLabel(E.monthAdd(E.parseMonthLabel(months[i - 1]), 1)) !== months[i]) {
      throw err(`The months must be consecutive from ${base} (the purchase plan chains month to month): ${months.join(', ')}.`);
    }
  }
  /* Reference windows (Plan & Reference, 04-Nov-2026): the blocks the pipeline page set with the shared editor
     (frontend components/RefBlocksEditor) — one set for every lane, checked here with the engines' own parser
     so a bad window is refused at Run, not mid-pipeline. None sent = the engines' defaults for the as-of. */
  let blocks = null;
  if (Array.isArray(b.blocks) && b.blocks.length) {
    blocks = b.blocks.slice(0, 24).map(x => ({ label: String(x?.label || '').slice(0, 60), frm: x?.frm || null, to: x?.to || null,
      role: x?.role || 'info', agg: x?.agg, basis: x?.basis, ...(x?.days != null ? { days: Number(x.days) || null } : {}) }));
    E.parseRoleBlocks(blocks, asOf);   // throws { status: 400 } with the block's name
    const late = blocks.find(x => x.to && x.to > asOf);
    if (late) throw err(`${late.label || 'A block'} ends ${late.to}, after the as-of ${asOf}.`);
  }
  const levels = [...new Set((Array.isArray(b.levels) && b.levels.length ? b.levels : ['MAJ']).map(l => String(l).toUpperCase().trim()))];
  const bad = levels.filter(l => !LEVELS[l]);
  if (bad.length) throw err(`Unknown level ${bad.join(', ')} — one of ${Object.keys(LEVELS).join(', ')}.`);
  levels.sort((a, c) => Object.keys(LEVELS).indexOf(a) - Object.keys(LEVELS).indexOf(c));   // MAJ first
  const p = b.purchase || {};
  const dcStkDate = p.dcStkDate ? String(p.dcStkDate).slice(0, 10) : null;
  if (dcStkDate && !E.isDate(dcStkDate)) throw err('purchase.dcStkDate must be YYYY-MM-DD.');
  const scope = E.normScope(b.scope);
  const approve = String(b.approve || 'NONE').toUpperCase() === 'AUTO' ? 'AUTO' : 'NONE';
  if (scope && approve === 'AUTO') {
    throw err('Auto-approve is off for a scoped run — Live swaps whole months and would lose everything outside the scope. Pick "Don\'t" or clear the scope.');
  }
  return {
    asOf, months, levels, scope,
    approve,
    continueOnError: b.continueOnError !== false,
    blocks: blocks || E.defaultBlocks(asOf),   // stored on the run: what every lane read
    purchase: {
      enabled: p.enabled !== false, useDelPend: p.useDelPend !== false, dcStkDate,
      dcLocs: Array.isArray(p.dcLocs) ? p.dcLocs : undefined, grtLocs: Array.isArray(p.grtLocs) ? p.grtLocs : undefined,
    },
    note: SNIP(b.note || '', 400) || null,
  };
}

/* ── STAGES ─────────────────────────────────────────────────────────────── */
const tablesOf = level => (isGc(level)
  ? { run: GC.T.RUN, out: GC.T.LONG, where: '1 = 1', saleQ: 'AUTO_SALE_QTY' }    // the long view: one row per month
  : isGrid(level)
    ? { run: GRID.T.RUN, out: GRID.T.OUT, where: `GRID_LEVEL = '${level}'`, saleQ: 'FINAL_Q' }
    : { run: ASN.T_RUN, out: ASN.T_OUT, where: '1 = 1', saleQ: 'FINAL_Q' });

/* Gen-Art Colour: a stage another Gen-Art lane of this pipeline already finished (one shared run) */
async function gcShared(pid, level, stage) {
  const others = Object.keys(LEVELS).filter(l => isGc(l) && l !== level);
  return sf.queryOne(`SELECT LEVEL, STATUS, TO_VARCHAR(CHILD_RUN_ID) AS CHILD_RUN_ID, METRICS, MESSAGE FROM ${T_STAGE}
    WHERE PIPELINE_ID = ${pid} AND STAGE = @s AND STATUS IN ('DONE', 'SKIPPED') AND LEVEL IN (${others.map(l => `'${l}'`).join(', ')})
    ORDER BY COMPLETED_AT LIMIT 1`, { s: stage });
}

async function precheck(level, cfg) {
  const checks = [];
  const add = (ok, severity, msg) => checks.push({ ok, severity, msg });
  add(true, 'INFO', `As-of ${cfg.asOf}; months ${cfg.months.join(', ')}; reference ${(cfg.blocks || []).filter(x => x.role && x.role !== 'info').map(x => `${x.label} ${x.frm}..${x.to}`).join(', ') || 'defaults'}.`);
  if (cfg.scope) {
    add(true, 'INFO', `Scope: ${E.scopeLabel(cfg.scope)}.`);
    const sw = E.scopeStoreSql(cfg.scope, 's');
    if (sw) {
      const n = await sf.queryOne(`SELECT COUNT(*) AS N FROM ${E.T_STORE} s WHERE ${sw}`);
      if (!Number(n?.N)) add(false, 'ERROR', 'The scope matches no store in the store master.');
      if (cfg.purchase.enabled) add(true, 'WARN', `Store-scoped run (${Number(n?.N || 0)} stores): Purchase is skipped — Auto PR nets the whole DC stock against demand, so a partial store set would under-buy.`);
    }
  }
  if (isGc(level)) {
    await GC.ensureTables();
    const bgt = await GC.resolveBudget(cfg.months);
    const base = cfg.months[0];
    if (!bgt[base]?.session) add(false, 'ERROR', `No Auto Sale Plan run carries ${base} — Gen-Art Colour takes its month shape from it (generate MAJ CAT first).`);
    const miss = cfg.months.filter(m => !bgt[m]?.session);
    if (miss.length && bgt[base]?.session) add(true, 'WARN', `No Auto Sale Plan run carries ${miss.join(', ')} — non-GM rows plan 0 there.`);
    const { stockDate } = await GC.feedDates(cfg.asOf);
    if (!stockDate) add(true, 'WARN', `No complete stock day within 15 days of ${cfg.asOf} — the stock columns stay 0.`);
  } else if (isGrid(level)) {
    await GRID.ensureTables();
    const gb = await GRID.gridBudget(level, cfg.months);
    const base = cfg.months[0];
    if (!gb[base]?.session) {
      add(false, 'ERROR', level === 'GAC'
        ? `No Auto Sale MAJ CAT Live for ${base}: Gen-Art × Colour takes its budget from MAJ CAT Live — approve ${base} (Auto Sale Plan, or run MAJ CAT in this pipeline with Auto-approve).`
        : `No ${LEVELS[level].label} grid budget for ${base} (Bulk Upload > Sub-Level > Generate).`);
    }
    const miss = cfg.months.filter(m => !gb[m]?.session);
    if (miss.length && gb[base]?.session) add(true, 'WARN', `No ${LEVELS[level].label} grid budget for ${miss.join(', ')} — those months plan from ALGO / STR only.`);
    /* the reference: stored Day Variant Art Ref Data must hold every day of the windows */
    const ds = (cfg.blocks || []).filter(b => b.frm && b.to).flatMap(b => [b.frm, b.to]).sort();
    if (ds.length) {
      try { await GRID.refCoverage(ds[0], ds[ds.length - 1]); } catch (e) { add(false, 'ERROR', e.message); }
    }
  } else {
    const bgt = await E.resolveBudget(cfg.months);
    const base = cfg.months[0];
    if (!bgt[base]?.session) add(false, 'ERROR', `No saved month plan carries ${base} — the base month needs a budget.`);
    const miss = cfg.months.filter(m => !bgt[m]?.session);
    if (miss.length && bgt[base]?.session) add(true, 'WARN', `No budget for ${miss.join(', ')} — those months plan from ALGO / STR only.`);
  }
  if (cfg.purchase.enabled && cfg.purchase.dcStkDate) {
    const ok = await sf.queryOne(`SELECT COUNT(*) AS N FROM ${sf.SCHEMA.SILVER}.SLV_DC_STOCK_LOC_META WHERE AS_OF_DT = @d`, { d: cfg.purchase.dcStkDate }).catch(() => null);
    if (!Number(ok?.N)) add(false, 'ERROR', `${cfg.purchase.dcStkDate} is not a saved date on Open Stock > DC Stock.`);
  }
  if (cfg.purchase.enabled && level !== 'MAJ' && !cfg.purchase.dcStkDate) {
    add(true, 'WARN', 'No DC stock date: the MSA GRT upload is by category only — its DC / GRT stock and delivery pending are split over the grid values by sale share.');
  }
  return checks;
}

/* wait for an engine run to leave RUNNING */
async function waitRun(level, runId, ctl, onTick) {
  const { run } = tablesOf(level);
  const t0 = Date.now();
  for (;;) {
    const r = await sf.queryOne(`SELECT STATUS, ROWS_SAVED, ERROR_MSG FROM ${run} WHERE RUN_ID = ${Number(runId)}`);
    if (!r) throw new Error(`Run ${runId} is gone from the run log.`);
    if (r.STATUS !== 'RUNNING') return r;
    if (ctl.cancel) throw Object.assign(new Error('Cancelled while waiting for the run (it keeps computing and stays a saved run).'), { cancelled: true });
    if (Date.now() - t0 > SALE_TIMEOUT_MS) throw new Error(`Run ${runId} still RUNNING after ${SALE_TIMEOUT_MS / 3600_000} h.`);
    if (onTick) await onTick();
    await sleep(POLL_MS);
  }
}

/* call an engine start that may answer 409 (another run in progress): queue and retry */
async function startQueued(pid, level, stage, ctl, start) {
  const t0 = Date.now();
  let told = false;
  for (;;) {
    const r = await start();
    if (r.status !== 409) return r;
    if (ctl.cancel) throw Object.assign(new Error('Cancelled while queued.'), { cancelled: true });
    if (Date.now() - t0 > QUEUE_TIMEOUT_MS) throw new Error(`Still queued after ${QUEUE_TIMEOUT_MS / 60_000} min: ${r.json?.error}`);
    if (!told) { await ev(pid, level, stage, 'INFO', `Queued — ${r.json?.error}`); await setStage(pid, level, stage, { message: `Queued: ${r.json?.error}` }); told = true; }
    await sleep(30_000);
  }
}

async function stageSale(pid, level, cfg, ctl, prev, by) {
  const { run } = tablesOf(level);
  if (isGc(level) && !prev?.CHILD_RUN_ID) {   // one Gen-Art Colour run serves every Gen-Art lane
    const sh = await gcShared(pid, level, 'SALE');
    if (sh?.CHILD_RUN_ID) {
      const c = await sf.queryOne(`SELECT STATUS, ROWS_SAVED FROM ${run} WHERE RUN_ID = ${Number(sh.CHILD_RUN_ID)}`);
      if (c?.STATUS === 'DONE') {
        await ev(pid, level, 'SALE', 'INFO', `Re-using Gen-Art Colour run ${sh.CHILD_RUN_ID} (generated in the ${LEVELS[sh.LEVEL].label} lane).`);
        return { child: sh.CHILD_RUN_ID, metrics: { rows: Number(c.ROWS_SAVED || 0), reused: true, sharedFrom: sh.LEVEL },
          message: `Shared run from the ${LEVELS[sh.LEVEL].label} lane.` };
      }
    }
  }
  /* resume: a child that finished is re-used; one left RUNNING by a dead runner is closed out */
  if (prev?.CHILD_RUN_ID) {
    const c = await sf.queryOne(`SELECT STATUS, ROWS_SAVED, STARTED_AT FROM ${run} WHERE RUN_ID = ${Number(prev.CHILD_RUN_ID)}`);
    if (c && ['DONE', 'HELD'].includes(c.STATUS)) {
      await ev(pid, level, 'SALE', 'INFO', `Re-using finished run ${prev.CHILD_RUN_ID}.`);
      return { child: prev.CHILD_RUN_ID, metrics: { rows: Number(c.ROWS_SAVED || 0), reused: true } };
    }
    if (c && c.STATUS === 'RUNNING') {
      await sf.query(`UPDATE ${run} SET STATUS = 'FAILED', COMPLETED_AT = ${NOW_IST},
          ERROR_MSG = 'Interrupted (service restart) — superseded by pipeline ${pid} resume.' WHERE RUN_ID = ${Number(prev.CHILD_RUN_ID)}`);
      await ev(pid, level, 'SALE', 'WARN', `Run ${prev.CHILD_RUN_ID} was left RUNNING by a stopped runner — closed as FAILED, generating again.`);
    }
  }
  // autoPr: false - the PURCHASE stage runs Auto PR itself (with the pipeline's DC stock / PO options)
  const body = isGc(level)
    ? { runDate: cfg.asOf, months: cfg.months, note: `Pipeline ${pid}`, ...(cfg.scope ? { scope: cfg.scope } : {}) }
    : { asOf: cfg.asOf, months: cfg.months, blocks: cfg.blocks || E.defaultBlocks(cfg.asOf), level, autoPr: false,
      ...(cfg.scope ? { scope: cfg.scope } : {}) };
  const r = await startQueued(pid, level, 'SALE', ctl, () => (isGc(level) ? GC.startCompute(body, by)
    : isGrid(level) ? GRID.startGridCompute(body, by) : ASN.startCompute(body, by)));
  if (r.status !== 200) throw new Error(r.json?.error || `Generate refused (HTTP ${r.status}).`);
  const child = r.json.runId;
  await setStage(pid, level, 'SALE', { child, message: `Generating run ${child}…` });
  for (const w of r.json.warnings || []) await ev(pid, level, 'SALE', 'WARN', w);
  await ev(pid, level, 'SALE', 'INFO', `Generate started: run ${child} (${(r.json.months || []).map(m => m?.label ?? m).join(', ')}).`);
  const done = await waitRun(level, child, ctl);
  if (!['DONE', 'HELD'].includes(done.STATUS)) throw new Error(`Run ${child} ${done.STATUS}: ${done.ERROR_MSG || 'no message'}`);
  return { child, metrics: { rows: Number(done.ROWS_SAVED || 0), warnings: r.json.warnings || [] },
    message: done.ERROR_MSG ? `Done with a warning: ${done.ERROR_MSG}` : null };
}

async function trfCheck(level, runId) {
  const { out, where, saleQ } = tablesOf(level);
  return sf.query(`SELECT MONTH_YEAR, COUNT(*) AS N, SUM(COALESCE(${saleQ}, 0)) AS SALE_Q,
      SUM(COALESCE(TRF_IN_QTY, 0)) AS TRF_IN_Q, COUNT_IF(TRF_IN_QTY IS NULL) AS TRF_NULL, COUNT_IF(TRF_IN_QTY < 0) AS TRF_NEG,
      SUM(COALESCE(NET_CL_STOCK, 0)) AS NET_CL_Q
    FROM ${out} WHERE RUN_ID = ${Number(runId)} AND ${where} GROUP BY MONTH_YEAR`, {}, { warehouse: WH, timeout: 600 });
}
function trfVerdict(cfg, rows) {
  const by = Object.fromEntries(rows.map(r => [r.MONTH_YEAR, r]));
  const problems = [];
  for (const m of cfg.months) {
    const r = by[m];
    if (!r || !Number(r.N)) { problems.push(`${m}: no rows`); continue; }
    const nul = Number(r.TRF_NULL) / Number(r.N);
    if (nul > TRF_NULL_TOLERANCE) problems.push(`${m}: TRF IN QTY blank on ${(nul * 100).toFixed(1)} % of rows`);
    if (Number(r.TRF_NEG) > 0) problems.push(`${m}: ${r.TRF_NEG} rows with a negative TRF IN QTY`);
  }
  const months = cfg.months.map(m => ({ month: m, rows: Number(by[m]?.N || 0), saleQ: Number(by[m]?.SALE_Q || 0),
    trfInQ: Number(by[m]?.TRF_IN_Q || 0), netClQ: Number(by[m]?.NET_CL_Q || 0), blank: Number(by[m]?.TRF_NULL || 0) }));
  return { problems, months };
}

async function stageTrf(pid, level, cfg, ctl, saleRunId) {
  const { run } = tablesOf(level);
  if (isGc(level)) {   // the shared run's gate already passed in another Gen-Art lane
    const sh = await gcShared(pid, level, 'TRANSFER_IN');
    if (sh?.STATUS === 'DONE' && String(sh.CHILD_RUN_ID) === String(saleRunId)) {
      return { child: saleRunId, metrics: { ...(jparse(sh.METRICS) || {}), sharedFrom: sh.LEVEL }, message: `Checked in the ${LEVELS[sh.LEVEL].label} lane.` };
    }
  }
  const r = await sf.queryOne(`SELECT ERROR_MSG FROM ${run} WHERE RUN_ID = ${Number(saleRunId)}`);
  let v = trfVerdict(cfg, await trfCheck(level, saleRunId));
  const failedAtGenerate = /^Transfer In columns failed/i.test(String(r?.ERROR_MSG || ''));
  if (failedAtGenerate || v.problems.length) {
    await ev(pid, level, 'TRANSFER_IN', 'WARN', `Re-working the Transfer In columns of run ${saleRunId}: ${failedAtGenerate ? r.ERROR_MSG : v.problems.join('; ')}`);
    if (ctl.cancel) throw Object.assign(new Error('Cancelled.'), { cancelled: true });
    await (isGc(level) ? GC.rerunTrf(saleRunId) : isGrid(level) ? GRID.rerunGridTrf(saleRunId) : ASN.rerunTrf(saleRunId));
    v = trfVerdict(cfg, await trfCheck(level, saleRunId));
  }
  if (v.problems.length) throw Object.assign(new Error(`Transfer In gate failed — ${v.problems.join('; ')}`), { metrics: { months: v.months } });
  return { child: saleRunId, metrics: { months: v.months } };
}

async function stageApprove(pid, level, cfg, saleRunId, by) {
  if (cfg.scope) return { status: 'SKIPPED', message: 'Scoped run — never approved to Live (it holds only part of the estate).' };
  if (cfg.approve !== 'AUTO') return { status: 'SKIPPED', message: 'Policy NONE — the Live plan is unchanged; Purchase reads this pipeline\'s run directly.' };
  const cur = E.parseMonthLabel(E.monthLabel(E.monthFirst(E.parse(E.istToday()))));
  const months = cfg.months.filter(m => E.parseMonthLabel(m) >= cur);
  if (!months.length) return { status: 'SKIPPED', message: 'No month from the current month on to approve.' };
  if (isGc(level)) {   // the shared run is approved once
    const sh = await gcShared(pid, level, 'APPROVE');
    if (sh?.STATUS === 'DONE' && String(sh.CHILD_RUN_ID) === String(saleRunId)) {
      return { status: 'SKIPPED', child: saleRunId, message: `Approved in the ${LEVELS[sh.LEVEL].label} lane (one Gen-Art Colour run).` };
    }
  }
  const note = `Pipeline ${pid}`;
  const r = isGc(level) ? await GC.approveMonths(Number(saleRunId), months, note, by)
    : isGrid(level) ? await GRID.approveGridMonths(Number(saleRunId), months, note, by) : await ASN.approveMonths(Number(saleRunId), months, note, by);
  return { child: saleRunId, metrics: { approved: r.months }, message: `Live: ${r.months.join(', ')} ← run ${saleRunId}` };
}

async function stagePurchase(pid, level, cfg, ctl, saleRunId, prev, by) {
  if (!cfg.purchase.enabled) return { status: 'SKIPPED', message: 'Purchase disabled for this pipeline.' };
  if (E.scopeHasStore(cfg.scope)) {
    return { status: 'SKIPPED', message: 'Store-scoped run — Auto PR nets the whole DC stock against demand, so a partial store set would under-buy. Run without a store filter to purchase.' };
  }
  if (prev?.CHILD_RUN_ID) {   // resume: a finished PR run is re-used
    const c = await sf.queryOne(`SELECT STATUS FROM ${PR.T_RUN} WHERE RUN_ID = ${Number(prev.CHILD_RUN_ID)}`).catch(() => null);
    if (c?.STATUS === 'DONE') return { child: prev.CHILD_RUN_ID, metrics: { ...(jparse(prev.METRICS) || {}), reused: true } };
  }
  const body = { level, source: 'RUN', runId: String(saleRunId), useDelPend: cfg.purchase.useDelPend, note: `Pipeline ${pid}`, pipelineId: pid,
    ...(cfg.purchase.dcStkDate ? { dcStkDate: cfg.purchase.dcStkDate, dcLocs: cfg.purchase.dcLocs, grtLocs: cfg.purchase.grtLocs } : {}) };
  let r;
  for (let attempt = 1; ; attempt++) {
    r = await startQueued(pid, level, 'PURCHASE', ctl, () => PR.executeAutoPr(body, by));
    const transient = r.status !== 200 && /unreachable|timeout|ECONNRESET|ECONNREFUSED/i.test(String(r.json?.error || ''));
    if (!transient || attempt >= 2) break;
    await ev(pid, level, 'PURCHASE', 'WARN', `Transient failure, retrying in 30 s: ${r.json?.error}`);
    await sleep(30_000);
  }
  if (r.status !== 200) throw Object.assign(new Error(r.json?.error || `Auto PR failed (HTTP ${r.status}).`), { child: r.json?.runId });
  const prRun = r.json.runId;
  const t = await sf.queryOne(`SELECT SUM(COALESCE(POS_PO_RAISED, 0)) AS PO, SUM(COALESCE(TTL_TRF_OUT_Q, 0)) AS TRF_OUT,
      SUM(COALESCE(DC_STK_SHORT_Q, 0)) AS DC_SHORT, SUM(COALESCE(DC_STK_EXCESS_Q, 0)) AS DC_EXCESS
    FROM ${PR.T_OUT} WHERE RUN_ID = ${Number(prRun)}`).catch(() => null);
  return { child: prRun, metrics: { rows: r.json.rows, combos: r.json.combos, months: r.json.months, dcAlloc: r.json.dcAlloc,
    posPoRaisedK: Number(t?.PO || 0), ttlTrfOutK: Number(t?.TRF_OUT || 0), dcShortK: Number(t?.DC_SHORT || 0), dcExcessK: Number(t?.DC_EXCESS || 0) } };
}

/* ── the runner ─────────────────────────────────────────────────────────── */
const active = new Map();   // pipelineId -> { cancel }

async function runLane(pid, level, cfg, ctl, by) {
  const prevRows = Object.fromEntries((await stagesOf(pid, level)).map(r => [r.STAGE, r]));
  let saleRunId = prevRows.SALE?.CHILD_RUN_ID || null;
  for (const stage of STAGES) {
    const prev = prevRows[stage];
    if (prev && ['DONE', 'SKIPPED'].includes(prev.STATUS)) continue;          // resume
    if (ctl.cancel) { await setStage(pid, level, stage, { status: 'CANCELLED' }); return 'CANCELLED'; }
    await setStage(pid, level, stage, { status: 'RUNNING', start: true, message: null });
    await ev(pid, level, stage, 'INFO', `${STAGE_LABEL[stage]} started.`);
    try {
      let out;
      if (stage === 'PRECHECK') {
        const checks = await precheck(level, cfg);
        for (const c of checks.filter(x => x.severity !== 'INFO')) await ev(pid, level, stage, c.severity, c.msg);
        const errs = checks.filter(c => !c.ok);
        if (errs.length) throw Object.assign(new Error(errs.map(c => c.msg).join(' ')), { metrics: { checks } });
        out = { metrics: { checks } };
      } else if (stage === 'SALE') {
        out = await stageSale(pid, level, cfg, ctl, prev, by);
        saleRunId = out.child;
      } else if (stage === 'TRANSFER_IN') {
        out = await stageTrf(pid, level, cfg, ctl, saleRunId);
      } else if (stage === 'APPROVE') {
        out = await stageApprove(pid, level, cfg, saleRunId, by);
      } else {
        out = await stagePurchase(pid, level, cfg, ctl, saleRunId, prev, by);
      }
      const status = out.status || 'DONE';
      await setStage(pid, level, stage, { status, end: true, child: out.child ?? undefined, metrics: out.metrics ?? null, message: out.message ?? null });
      await ev(pid, level, stage, 'INFO', `${STAGE_LABEL[stage]} ${status}${out.child ? ` (run ${out.child})` : ''}${out.message ? ` — ${out.message}` : ''}.`);
    } catch (e) {
      const status = e.cancelled ? 'CANCELLED' : 'FAILED';
      await setStage(pid, level, stage, { status, end: true, message: e.message, ...(e.metrics ? { metrics: e.metrics } : {}), ...(e.child ? { child: e.child } : {}) }).catch(() => {});
      await ev(pid, level, stage, status === 'CANCELLED' ? 'WARN' : 'ERROR', `${STAGE_LABEL[stage]} ${status}: ${e.message}`);
      return status;
    }
  }
  return 'DONE';
}

async function summarise(pid) {
  const rows = await sf.query(`SELECT LEVEL, STAGE, STATUS, TO_VARCHAR(CHILD_RUN_ID) AS CHILD_RUN_ID, METRICS FROM ${T_STAGE} WHERE PIPELINE_ID = ${pid}`);
  const out = {};
  for (const r of rows) {
    const o = (out[r.LEVEL] ||= {});
    const m = jparse(r.METRICS) || {};
    if (r.STAGE === 'SALE') { o.saleRunId = r.CHILD_RUN_ID; o.saleRows = m.rows; }
    if (r.STAGE === 'TRANSFER_IN' && Array.isArray(m.months)) {
      o.saleQ = m.months.reduce((a, x) => a + (x.saleQ || 0), 0);
      o.trfInQ = m.months.reduce((a, x) => a + (x.trfInQ || 0), 0);
    }
    if (r.STAGE === 'PURCHASE') { o.prRunId = r.CHILD_RUN_ID; o.posPoRaisedK = m.posPoRaisedK; o.ttlTrfOutK = m.ttlTrfOutK; o.dcAlloc = m.dcAlloc; }
    o[r.STAGE] = r.STATUS;
  }
  return out;
}

function launch(pid, cfg, by) {
  const ctl = { cancel: false };
  active.set(pid, ctl);
  const beat = setInterval(async () => {
    try {
      await sf.query(`UPDATE ${T_PIPE} SET HEARTBEAT_AT = ${NOW_IST} WHERE PIPELINE_ID = ${pid}`);
      const c = await sf.queryOne(`SELECT CANCEL_REQ FROM ${T_PIPE} WHERE PIPELINE_ID = ${pid}`);
      if (c?.CANCEL_REQ) ctl.cancel = true;
    } catch { /* the next beat retries */ }
  }, HEARTBEAT_MS);
  beat.unref?.();
  (async () => {
    const results = {};
    try {
      for (const level of cfg.levels) {
        if (ctl.cancel) { results[level] = 'CANCELLED'; continue; }
        results[level] = await runLane(pid, level, cfg, ctl, by);
        if (results[level] === 'FAILED' && !cfg.continueOnError) {
          for (const rest of cfg.levels.slice(cfg.levels.indexOf(level) + 1)) {
            await sf.query(`UPDATE ${T_STAGE} SET STATUS = 'SKIPPED', MESSAGE = @m WHERE PIPELINE_ID = ${pid} AND LEVEL = @l AND STATUS = 'PENDING'`,
              { m: `Not run: level ${level} failed and continue-on-error is off.`, l: rest });
            results[rest] = 'SKIPPED';
          }
          break;
        }
      }
      const vals = cfg.levels.map(l => results[l] || 'CANCELLED');
      const status = ctl.cancel ? 'CANCELLED'
        : vals.every(v => v === 'DONE') ? 'DONE'
          : vals.some(v => v === 'DONE') ? 'PARTIAL' : 'FAILED';
      const failed = cfg.levels.filter(l => results[l] === 'FAILED');
      await sf.query(`UPDATE ${T_PIPE} SET STATUS = @s, COMPLETED_AT = ${NOW_IST}, HEARTBEAT_AT = ${NOW_IST},
          ERROR_MSG = @e, SUMMARY = PARSE_JSON(@sm) WHERE PIPELINE_ID = ${pid}`,
      { s: status, e: failed.length ? `Failed level(s): ${failed.join(', ')}` : null, sm: JSON.stringify(await summarise(pid)) });
      await ev(pid, null, null, status === 'DONE' ? 'INFO' : 'WARN', `Pipeline ${status}.`);
    } catch (e) {
      await sf.query(`UPDATE ${T_PIPE} SET STATUS = 'FAILED', COMPLETED_AT = ${NOW_IST}, ERROR_MSG = @e WHERE PIPELINE_ID = ${pid}`,
        { e: SNIP(e.message) }).catch(() => {});
      await ev(pid, null, null, 'ERROR', `Runner error: ${e.message}`);
    } finally {
      clearInterval(beat);
      active.delete(pid);
    }
  })();
}

async function assertSingleFlight() {
  await sweepStale();
  const r = await sf.queryOne(`SELECT PIPELINE_ID FROM ${T_PIPE} WHERE STATUS = 'RUNNING' ORDER BY PIPELINE_ID DESC LIMIT 1`);
  if (r) throw Object.assign(new Error(`Pipeline ${r.PIPELINE_ID} is running — wait for it, or cancel it.`), { status: 409 });
}

/* ── routes ─────────────────────────────────────────────────────────────── */
router.get('/auto-pipeline/meta', P_VIEW, asyncHandler(async (req, res) => {
  const yday = E.istYesterday();
  const asOf = E.isDate(req.query.asOf) && req.query.asOf <= yday ? req.query.asOf : yday;
  const base = E.monthFirst(E.parse(asOf));
  const months = Array.from({ length: 12 }, (_, i) => E.monthLabel(E.monthAdd(base, i)));
  const bgt = await E.resolveBudget(months);
  res.json({
    asOf,
    blocks: E.defaultBlocks(asOf),   // Plan & Reference: the engines' default windows for this as-of
    levels: Object.entries(LEVELS).map(([key, v]) => ({ key, label: v.label, grid: isGrid(key), genclr: isGc(key), name: levelName(key) })),
    stages: STAGES.map(key => ({ key, label: STAGE_LABEL[key] })),
    months: months.map((m, i) => ({ month: m, base: i === 0, budget: !!bgt[m]?.session, selected: i < 5 && !!bgt[m]?.session })),
    defaults: { approve: 'NONE', continueOnError: true, purchase: { enabled: true, useDelPend: true } },
  });
}));

/* GET /auto-pipeline/live — what is Live now, per engine and month (the approval tables), which run
   and which pipeline put it there (an approval made by the pipeline carries the note "Pipeline <id>"),
   and the newest finished Auto PR per level (the purchase the pipeline or a user ran last). */
router.get('/auto-pipeline/live', P_VIEW, asyncHandler(async (req, res) => {
  const pidOf = note => { const m = /^Pipeline (\d+)/.exec(String(note || '')); return m ? m[1] : null; };
  const safe = p => p.catch(() => []);
  const cols = `UPPER(MONTH_YEAR) AS MONTH_YEAR, TO_VARCHAR(RUN_ID) AS RUN_ID, NOTE, APPROVED_BY, TO_VARCHAR(APPROVED_AT, 'YYYY-MM-DD HH24:MI') AS APPROVED_AT`;
  const [maj, grid, gc, pr] = await Promise.all([
    safe(sf.query(`SELECT 'MAJ' AS LEVEL, ${cols} FROM ${O}.AUTO_SALE_NEW_APPROVAL`)),
    safe(sf.query(`SELECT GRID_LEVEL AS LEVEL, ${cols} FROM ${O}.AUTO_SALE_GRID_APPROVAL`)),
    safe(sf.query(`SELECT 'GC' AS LEVEL, ${cols} FROM ${GC.T.APPR}`)),
    safe(sf.query(`WITH R AS (
        SELECT RUN_ID, COALESCE(GRID_LEVEL, 'MAJ') AS LEVEL, SOURCE, SRC_RUN_ID, PAIRS, PIPELINE_ID, DC_STK_DATE, ROWS_SAVED, STARTED_BY,
               STARTED_AT, ROW_NUMBER() OVER (PARTITION BY COALESCE(GRID_LEVEL, 'MAJ') ORDER BY RUN_ID DESC) AS RN
        FROM ${PR.T_RUN} WHERE STATUS = 'DONE')
      SELECT r.LEVEL, TO_VARCHAR(r.RUN_ID) AS RUN_ID, r.SOURCE, r.SRC_RUN_ID, r.PAIRS, TO_VARCHAR(r.PIPELINE_ID) AS PIPELINE_ID,
             TO_VARCHAR(r.DC_STK_DATE) AS DC_STK_DATE, r.ROWS_SAVED, r.STARTED_BY, TO_VARCHAR(r.STARTED_AT, 'YYYY-MM-DD HH24:MI') AS STARTED_AT,
             (SELECT SUM(COALESCE(POS_PO_RAISED, 0)) FROM ${PR.T_OUT} o WHERE o.RUN_ID = r.RUN_ID) AS PO_K,
             (SELECT SUM(COALESCE(TTL_TRF_OUT_Q, 0)) FROM ${PR.T_OUT} o WHERE o.RUN_ID = r.RUN_ID) AS TRF_OUT_K
      FROM R r WHERE r.RN = 1`)),
  ]);
  const MONTH_N = m => E.parseMonthLabel(m) || 0;
  const engines = [
    { key: 'MAJ', label: 'MAJ CAT', engine: 'Auto Sale', livePage: '/aks/auto-sale-new/live', levels: ['MAJ'] },
    ...Object.keys(LEVELS).filter(isGrid).map(l => ({ key: l, label: LEVELS[l].label, engine: 'Sub-Grid', livePage: '/aks/auto-sale-grid/live', levels: [l] })),
    { key: 'GC', label: 'Gen-Art Colour', engine: 'Gen-Art Colour', livePage: '/aks/auto-sale-genclr/live', levels: Object.keys(LEVELS).filter(isGc) },
  ];
  const all = [...maj, ...grid, ...gc];
  const months = [...new Set(all.map(a => a.MONTH_YEAR))].sort((a, b) => MONTH_N(a) - MONTH_N(b));
  res.json({
    months,
    engines: engines.map(e => ({ ...e,
      live: Object.fromEntries(all.filter(a => a.LEVEL === e.key).map(a => [a.MONTH_YEAR,
        { runId: a.RUN_ID, by: a.APPROVED_BY, at: a.APPROVED_AT, note: a.NOTE, pipelineId: pidOf(a.NOTE) }])) })),
    purchase: Object.keys(LEVELS).map(l => {
      const r = pr.find(x => x.LEVEL === l);
      const pairs = r ? (jparse(r.PAIRS) || []) : [];
      return { level: l, label: LEVELS[l].label, name: levelName(l), genclr: isGc(l),
        run: r ? { runId: r.RUN_ID, source: r.SOURCE, srcRunId: r.SRC_RUN_ID, pipelineId: r.PIPELINE_ID, dcStkDate: r.DC_STK_DATE,
          rows: Number(r.ROWS_SAVED || 0), by: r.STARTED_BY, at: r.STARTED_AT, poK: Number(r.PO_K || 0), trfOutK: Number(r.TRF_OUT_K || 0),
          months: pairs.map(p => E.monthLabel(E.parse(String(p.monthDate).slice(0, 10)))) } : null };
    }),
  });
}));

/* GET /auto-pipeline/live-purchase?level=MAJ (04-Nov-2026, Live Data > Purchase): per approved month of the
   level, the newest DONE Auto PR run that read THAT month from THAT approved sale run (its PAIRS hold
   { runId, monthDate } — a RUN-source run on the lane's own run, or a LIVE-source run). A month approved
   from a run no purchase was made on comes back with prRunId null. */
router.get('/auto-pipeline/live-purchase', P_VIEW, asyncHandler(async (req, res) => {
  const level = String(req.query.level || 'MAJ').toUpperCase();
  if (!LEVELS[level] || isGc(level)) return res.status(400).json({ error: `Unknown level ${level}.` });
  const appr = level === 'MAJ' ? `${O}.AUTO_SALE_NEW_APPROVAL` : `${O}.AUTO_SALE_GRID_APPROVAL WHERE GRID_LEVEL = '${level}'`;
  const rows = await sf.query(`WITH A AS (
      SELECT UPPER(MONTH_YEAR) AS MONTH_YEAR, RUN_ID, APPROVED_BY, APPROVED_AT FROM ${appr}),
    P AS (
      SELECT r.RUN_ID AS PR_RUN_ID, r.SOURCE, r.PIPELINE_ID, r.DC_STK_DATE, r.STARTED_BY, r.STARTED_AT,
             f.value:runId::NUMBER AS SALE_RUN_ID, UPPER(TO_VARCHAR(TRY_TO_DATE(f.value:monthDate::STRING), 'MON-YYYY')) AS MONTH_YEAR
      FROM ${PR.T_RUN} r, LATERAL FLATTEN(input => r.PAIRS) f
      WHERE r.STATUS = 'DONE' AND COALESCE(r.GRID_LEVEL, 'MAJ') = '${level}')
    SELECT A.MONTH_YEAR, TO_VARCHAR(A.RUN_ID) AS SALE_RUN_ID, A.APPROVED_BY, TO_VARCHAR(A.APPROVED_AT, 'YYYY-MM-DD HH24:MI') AS APPROVED_AT,
           TO_VARCHAR(P.PR_RUN_ID) AS PR_RUN_ID, P.SOURCE, TO_VARCHAR(P.PIPELINE_ID) AS PIPELINE_ID, TO_VARCHAR(P.DC_STK_DATE) AS DC_STK_DATE,
           P.STARTED_BY AS PR_BY, TO_VARCHAR(P.STARTED_AT, 'YYYY-MM-DD HH24:MI') AS PR_AT
    FROM A LEFT JOIN P ON P.MONTH_YEAR = A.MONTH_YEAR AND P.SALE_RUN_ID = A.RUN_ID
    QUALIFY ROW_NUMBER() OVER (PARTITION BY A.MONTH_YEAR ORDER BY P.PR_RUN_ID DESC NULLS LAST) = 1`).catch(() => []);
  const MONTH_N = m => E.parseMonthLabel(m) || 0;
  res.json({ level, months: rows.sort((a, b) => MONTH_N(a.MONTH_YEAR) - MONTH_N(b.MONTH_YEAR)).map(r => ({
    month: r.MONTH_YEAR, saleRunId: r.SALE_RUN_ID, approvedBy: r.APPROVED_BY, approvedAt: r.APPROVED_AT,
    pr: r.PR_RUN_ID ? { runId: r.PR_RUN_ID, source: r.SOURCE, pipelineId: r.PIPELINE_ID, dcStkDate: r.DC_STK_DATE, by: r.PR_BY, at: r.PR_AT } : null })) });
}));

router.post('/auto-pipeline/validate', P_MANAGE, asyncHandler(async (req, res) => {
  let cfg;
  try { cfg = normConfig(req.body); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const levels = {};
  for (const l of cfg.levels) {
    try { levels[l] = await precheck(l, cfg); } catch (e) { levels[l] = [{ ok: false, severity: 'ERROR', msg: e.message }]; }
  }
  res.json({ ok: Object.values(levels).every(cs => cs.every(c => c.ok)), config: cfg, levels });
}));

router.post('/auto-pipeline/run', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  let cfg;
  try { cfg = normConfig(req.body); await assertSingleFlight(); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const pid = Date.now();
  const by = actor(req);
  await sf.query(`INSERT INTO ${T_PIPE} (PIPELINE_ID, STATUS, AS_OF, MONTHS, LEVELS, CONFIG, NOTE, STARTED_BY, STARTED_AT, HEARTBEAT_AT, CANCEL_REQ)
    SELECT ${pid}, 'RUNNING', @a::DATE, PARSE_JSON(@m), PARSE_JSON(@l), PARSE_JSON(@c), @n, @by, ${NOW_IST}, ${NOW_IST}, FALSE`,
  { a: cfg.asOf, m: JSON.stringify(cfg.months), l: JSON.stringify(cfg.levels), c: JSON.stringify(cfg), n: cfg.note, by });
  const vals = cfg.levels.flatMap(l => STAGES.map((s, i) => `(${pid}, '${l}', ${i + 1}, '${s}', 'PENDING', 0)`));
  await sf.query(`INSERT INTO ${T_STAGE} (PIPELINE_ID, LEVEL, SEQ, STAGE, STATUS, ATTEMPTS) VALUES ${vals.join(', ')}`);
  await ev(pid, null, null, 'INFO', `Pipeline started by ${by}: ${cfg.levels.join(', ')} · ${cfg.months.join(', ')} · approve ${cfg.approve}${cfg.scope ? ` · scope ${E.scopeLabel(cfg.scope)}` : ''}.`);
  launch(pid, cfg, by);
  res.json({ ok: true, pipelineId: String(pid), config: cfg });
}));

router.get('/auto-pipeline/runs', P_VIEW, asyncHandler(async (req, res) => {
  await sweepStale();
  const rows = await sf.query(`SELECT TO_VARCHAR(PIPELINE_ID) AS PIPELINE_ID, STATUS, TO_VARCHAR(AS_OF, 'YYYY-MM-DD') AS AS_OF, MONTHS, LEVELS,
      CONFIG:approve::STRING AS APPROVE, CONFIG:scope AS SCOPE, NOTE, STARTED_BY, TO_VARCHAR(STARTED_AT, 'YYYY-MM-DD HH24:MI:SS') AS STARTED_AT,
      TO_VARCHAR(COMPLETED_AT, 'YYYY-MM-DD HH24:MI:SS') AS COMPLETED_AT,
      DATEDIFF(SECOND, STARTED_AT, COALESCE(COMPLETED_AT, ${NOW_IST})) AS ELAPSED_S, ERROR_MSG, SUMMARY
    FROM ${T_PIPE} ORDER BY PIPELINE_ID DESC LIMIT 50`);
  res.json({ runs: rows.map(r => ({ ...r, MONTHS: jparse(r.MONTHS), LEVELS: jparse(r.LEVELS), SUMMARY: jparse(r.SUMMARY), SCOPE: jparse(r.SCOPE) || null })) });
}));

router.get('/auto-pipeline/runs/:id', P_VIEW, asyncHandler(async (req, res) => {
  await sweepStale();
  const pid = Number(req.params.id);
  if (!Number.isFinite(pid)) return res.status(400).json({ error: 'Bad pipeline id.' });
  const [run, stages, events] = await Promise.all([
    sf.queryOne(`SELECT TO_VARCHAR(PIPELINE_ID) AS PIPELINE_ID, STATUS, TO_VARCHAR(AS_OF, 'YYYY-MM-DD') AS AS_OF, MONTHS, LEVELS, CONFIG,
        NOTE, STARTED_BY, TO_VARCHAR(STARTED_AT, 'YYYY-MM-DD HH24:MI:SS') AS STARTED_AT,
        TO_VARCHAR(COMPLETED_AT, 'YYYY-MM-DD HH24:MI:SS') AS COMPLETED_AT, TO_VARCHAR(HEARTBEAT_AT, 'YYYY-MM-DD HH24:MI:SS') AS HEARTBEAT_AT,
        DATEDIFF(SECOND, STARTED_AT, COALESCE(COMPLETED_AT, ${NOW_IST})) AS ELAPSED_S, CANCEL_REQ, ERROR_MSG, SUMMARY
      FROM ${T_PIPE} WHERE PIPELINE_ID = ${pid}`),
    sf.query(`SELECT LEVEL, SEQ, STAGE, STATUS, ATTEMPTS, TO_VARCHAR(CHILD_RUN_ID) AS CHILD_RUN_ID, METRICS, MESSAGE,
        TO_VARCHAR(STARTED_AT, 'YYYY-MM-DD HH24:MI:SS') AS STARTED_AT, TO_VARCHAR(COMPLETED_AT, 'YYYY-MM-DD HH24:MI:SS') AS COMPLETED_AT,
        COALESCE(ELAPSED_MS, IFF(STATUS = 'RUNNING', DATEDIFF(MILLISECOND, STARTED_AT, ${NOW_IST}), NULL)) AS ELAPSED_MS
      FROM ${T_STAGE} WHERE PIPELINE_ID = ${pid} ORDER BY SEQ`),
    sf.query(`SELECT LEVEL, STAGE, SEVERITY, MSG, TO_VARCHAR(AT, 'YYYY-MM-DD HH24:MI:SS') AS AT
      FROM ${T_EVENT} WHERE PIPELINE_ID = ${pid} ORDER BY AT DESC LIMIT 300`),
  ]);
  if (!run) return res.status(404).json({ error: 'Unknown pipeline.' });
  res.json({
    run: { ...run, MONTHS: jparse(run.MONTHS), LEVELS: jparse(run.LEVELS), CONFIG: jparse(run.CONFIG), SUMMARY: jparse(run.SUMMARY), live: active.has(pid) },
    stages: stages.map(s => ({ ...s, METRICS: jparse(s.METRICS) })),
    events,
  });
}));

router.post('/auto-pipeline/runs/:id/cancel', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const pid = Number(req.params.id);
  const r = await sf.queryOne(`SELECT STATUS FROM ${T_PIPE} WHERE PIPELINE_ID = ${pid}`);
  if (!r) return res.status(404).json({ error: 'Unknown pipeline.' });
  if (r.STATUS !== 'RUNNING') return res.status(400).json({ error: `Pipeline is ${r.STATUS}.` });
  await sf.query(`UPDATE ${T_PIPE} SET CANCEL_REQ = TRUE WHERE PIPELINE_ID = ${pid}`);
  const ctl = active.get(pid);
  if (ctl) ctl.cancel = true;
  await ev(pid, null, null, 'WARN', `Cancel requested by ${actor(req)}.`);
  res.json({ ok: true, note: 'The pipeline stops at the next check; a Snowflake statement already sent finishes first.' });
}));

router.post('/auto-pipeline/runs/:id/resume', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const pid = Number(req.params.id);
  try { await assertSingleFlight(); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const r = await sf.queryOne(`SELECT STATUS, CONFIG FROM ${T_PIPE} WHERE PIPELINE_ID = ${pid}`);
  if (!r) return res.status(404).json({ error: 'Unknown pipeline.' });
  if (!['INTERRUPTED', 'FAILED', 'PARTIAL', 'CANCELLED'].includes(r.STATUS)) return res.status(400).json({ error: `A ${r.STATUS} pipeline cannot be resumed.` });
  const cfg = jparse(r.CONFIG);
  if (!cfg || cfg.asOf > E.istYesterday()) return res.status(400).json({ error: 'The pipeline\'s configuration is unreadable.' });
  await sf.query(`UPDATE ${T_STAGE} SET STATUS = 'PENDING' WHERE PIPELINE_ID = ${pid}
      AND (STATUS NOT IN ('DONE', 'SKIPPED') OR COALESCE(MESSAGE, '') LIKE 'Not run:%')`);
  await sf.query(`UPDATE ${T_PIPE} SET STATUS = 'RUNNING', CANCEL_REQ = FALSE, COMPLETED_AT = NULL, ERROR_MSG = NULL,
      HEARTBEAT_AT = ${NOW_IST} WHERE PIPELINE_ID = ${pid}`);
  await ev(pid, null, null, 'INFO', `Resumed by ${actor(req)}.`);
  launch(pid, cfg, actor(req));
  res.json({ ok: true, pipelineId: String(pid) });
}));

router.delete('/auto-pipeline/runs/:id', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const pid = Number(req.params.id);
  const r = await sf.queryOne(`SELECT STATUS FROM ${T_PIPE} WHERE PIPELINE_ID = ${pid}`);
  if (!r) return res.status(404).json({ error: 'Unknown pipeline.' });
  if (r.STATUS === 'RUNNING') return res.status(409).json({ error: 'Cancel it first.' });
  for (const t of [T_EVENT, T_STAGE, T_PIPE]) await sf.query(`DELETE FROM ${t} WHERE PIPELINE_ID = ${pid}`);
  res.json({ ok: true, note: 'The Auto Sale and Auto PR runs it made are kept.' });
}));

module.exports = router;
module.exports._test = { normConfig, trfVerdict, STAGES, tablesOf, isGc, isGrid };
