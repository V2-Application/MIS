'use strict';
// Snowflake D-Weekly KPI data — built IN Snowflake (10-Nov-2026, db-script 520).
//
// Was: a copy of DataV2.dbo.ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA (SQL Server, the 28 server) into
// V2RETAIL.BRONZE.ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA, with its history in GANDOLA_INPUT_SYNC_LOG.
// Now: SP_ST_MAJ_CAT_SAL_STK_FIX_KPI_LOAD(FY, WEEK) computes the 10 KPI tags of a week from the
// daily store x MAJ_CAT table BRONZE.ST_MAJ_CAT_SALE_STK (kept daily by SP_ST_MAJ_CAT_SALE_STK_LOAD /
// task T_ST_MAJ_CAT_SALE_STK_DAILY) and replaces that week's rows. History: BRONZE.ST_MAJ_CAT_KPI_LOAD_LOG.
// No SQL Server.
//
// Routes (relative to /api/sf-gandola-sync) — same paths and response shapes as before:
//   GET  /kpi/fys                    — FYs of BRONZE.DIM_CALENDAR
//   GET  /kpi/weeks?fy=              — the FY's weeks that have started
//   POST /kpi/generate {fy, fy_week} — start: one proc call per week (fy_week blank = every started week)
//   GET  /kpi/generate/status/:jobId — progress
//   POST /kpi/cancel                 — stop after the week being built
//   GET  /kpi/logs                   — build history
//   GET  /kpi/info                   — row count + last build

const express      = require('express');
const router       = express.Router();
const asyncHandler = require('express-async-handler');
const sf           = require('../db/snowflake');
const { requireAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
// per route, not router.use: sfGandolaUpload.js shares the /api/sf-gandola-sync mount
const VIEW = [requireAuth];
const RUN  = [requireAuth, requirePermission('data_ops:sync')];

const KPI_TABLE = 'V2RETAIL.BRONZE.ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA';
const DAILY     = 'V2RETAIL.BRONZE.ST_MAJ_CAT_SALE_STK';
const LOG       = 'V2RETAIL.BRONZE.ST_MAJ_CAT_KPI_LOAD_LOG';
const CAL       = 'V2RETAIL.BRONZE.DIM_CALENDAR';
const PROC      = 'V2RETAIL.BRONZE.SP_ST_MAJ_CAT_SAL_STK_FIX_KPI_LOAD';
const WH        = process.env.SF_COMPUTE_WAREHOUSE || process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';
const FY_RE     = /^\d{4}-\d{4}$/;
const TODAY_IST = `CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::DATE`;

const jobs = new Map();
const runningJob = () => { for (const j of jobs.values()) if (j.status === 'running') return j; return null; };
const userOf = req => String(req.user?.username || req.user?.name || 'portal').slice(0, 100);

/* the weeks of an FY that have started, oldest first */
async function startedWeeks(fy) {
  const r = await sf.query(`SELECT FY_WEEK W FROM ${CAL} WHERE FY_YEAR = @fy GROUP BY FY_WEEK
                             HAVING MIN("DATE") <= ${TODAY_IST} ORDER BY FY_WEEK`, { fy });
  return r.map(x => Number(x.W));
}

async function runBuild(jobId, fy, weeks, by) {
  const job = jobs.get(jobId);
  const t0 = Date.now();
  try {
    job.stage = 'building';
    for (const w of weeks) {
      if (job.cancel) break;
      job.currentUnit = `FY ${fy} WK-${w}`;
      // literals, not binds (Snowflake refuses binds as proc args): fy is regex-checked, w an int
      const byLit = String(by).replace(/[^\w.@ -]/g, '').slice(0, 100);
      const r = await sf.query(`CALL ${PROC}('${fy}', ${Number(w)}, '${byLit}')`, {}, { warehouse: WH, timeout: 3600 });
      const msg = String(Object.values(r[0] || {})[0] || '');
      if (!msg.startsWith('OK')) throw new Error(msg || `WK-${w}: no result`);
      job.inserted += Number((msg.match(/,\s*(\d+)\s+rows/) || [])[1] || 0);
      job.unitsDone += 1;
    }
    job.status = job.cancel ? 'cancelled' : 'completed';
    job.stage = 'done';
    if (job.cancel) job.error = `Stopped by user after ${job.unitsDone} of ${job.unitsTotal} week(s) — each finished week is complete.`;
    console.log(`[sf-kpi-build] FY ${fy} ${job.unitsDone}/${job.unitsTotal} week(s), ${job.inserted} rows in ${Date.now() - t0}ms`);
  } catch (e) {
    job.status = 'failed';
    job.error = e.message || String(e);
    console.error('[sf-kpi-build] FAILED:', job.error);
  } finally {
    setTimeout(() => jobs.delete(jobId), 60 * 60 * 1000);
  }
}

router.get('/kpi/fys', ...VIEW, asyncHandler(async (_req, res) => {
  const r = await sf.query(`SELECT DISTINCT FY_YEAR FY FROM ${CAL} WHERE FY_YEAR IS NOT NULL ORDER BY 1 DESC`);
  res.json(r.map(x => x.FY));
}));

router.get('/kpi/weeks', ...VIEW, asyncHandler(async (req, res) => {
  const fy = String(req.query.fy || '');
  if (!FY_RE.test(fy)) return res.json([]);
  res.json(await startedWeeks(fy));
}));

router.post('/kpi/generate', ...RUN, asyncHandler(async (req, res) => {
  const { fy, fy_week } = req.body || {};
  const fyS = String(fy || '').trim();
  if (!FY_RE.test(fyS)) return res.status(400).json({ error: 'Pick a Fiscal Year (e.g. 2026-2027).' });
  if (runningJob()) return res.status(409).json({ error: 'A KPI build is already running — Stop it first or wait for it to finish.' });
  const all = await startedWeeks(fyS);
  const wk = fy_week ? parseInt(fy_week, 10) : null;
  const weeks = wk ? all.filter(w => w === wk) : all;
  if (!weeks.length) return res.status(400).json({ error: wk ? `WK-${wk} of ${fyS} has not started (or is not in the calendar).` : `No week of ${fyS} has started.` });
  const jobId = `sfkpibuild_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  jobs.set(jobId, { status: 'running', stage: 'starting', table: KPI_TABLE, filter: { fy: fyS, week: wk },
    unitsTotal: weeks.length, unitsDone: 0, inserted: 0, totalRows: 0, error: null });
  res.json({ jobId });
  setImmediate(() => runBuild(jobId, fyS, weeks, userOf(req)));
}));

router.get('/kpi/generate/status/:jobId', ...VIEW, (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

router.post('/kpi/cancel', ...RUN, asyncHandler(async (_req, res) => {
  const job = runningJob();
  if (!job) {
    // A RUNNING row with no job here = the service restarted mid-build: close it.
    await sf.query(`UPDATE ${LOG} SET STATUS = 'FAILED', ERROR_MSG = 'Interrupted (service restart)', COMPLETED_AT = CURRENT_TIMESTAMP()
                     WHERE KIND = 'WEEKLY' AND STATUS = 'RUNNING' AND STARTED_AT < DATEADD(hour, -2, CURRENT_TIMESTAMP())`);
    return res.json({ stopped: false, message: 'No build was running; cleared any stale RUNNING entry.' });
  }
  job.cancel = true;
  res.json({ stopped: true, message: 'Stopping — the week being built finishes, the rest are skipped.' });
}));

router.get('/kpi/logs', ...VIEW, asyncHandler(async (_req, res) => {
  const r = await sf.query(`SELECT ID, KIND, B_FY_YEAR, B_FY_WEEK, DATE_FROM, DATE_TO, ROWS_BEFORE, ROWS_AFTER,
                                   STATUS, ERROR_MSG, STARTED_BY, STARTED_AT, COMPLETED_AT
                              FROM ${LOG} ORDER BY ID DESC LIMIT 60`);
  res.json(r.map(x => ({
    ID: x.ID, TARGET_TABLE: 'ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA',
    SOURCE_TABLE: x.KIND === 'WEEKLY' ? `KPI build · FY ${x.B_FY_YEAR} WK-${x.B_FY_WEEK}${x.STARTED_BY ? ` · ${x.STARTED_BY}` : ''}`
      : x.KIND === 'DAILY' ? `Daily stock+sale · ${String(x.DATE_FROM).slice(0, 10)}${x.DATE_TO && String(x.DATE_TO) !== String(x.DATE_FROM) ? `..${String(x.DATE_TO).slice(0, 10)}` : ''}`
        : `Copy from DataV2 · ${String(x.DATE_FROM).slice(0, 10)}..${String(x.DATE_TO).slice(0, 10)}`,
    ROWS_BEFORE: x.ROWS_BEFORE, SOURCE_ROWS: null, ROWS_AFTER: x.ROWS_AFTER,
    STATUS: x.STATUS, ERROR_MSG: x.ERROR_MSG, STARTED_AT: x.STARTED_AT, COMPLETED_AT: x.COMPLETED_AT,
  })));
}));

router.get('/kpi/info', ...VIEW, asyncHandler(async (_req, res) => {
  const [c, l, d] = await Promise.all([
    sf.queryOne(`SELECT COUNT(*) N FROM ${KPI_TABLE}`),
    sf.queryOne(`SELECT MAX(COMPLETED_AT) T FROM ${LOG} WHERE KIND = 'WEEKLY' AND STATUS = 'DONE'`),
    sf.queryOne(`SELECT MAX(TXN_DATE) D FROM ${DAILY}`),
  ]);
  res.json({ TARGET_TABLE: 'ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA', SOURCE_TABLE: 'BRONZE.ST_MAJ_CAT_SALE_STK',
    ROWS: Number(c?.N ?? 0), LAST_SYNCED: l?.T || null, DAILY_UP_TO: d?.D || null });
}));

module.exports = router;
