/* ══════════════════════════════════════════════════════════════════════════
   akash/autoSaleNewDaily.js — the daily Auto Sale run (user, 29-Oct-2026)

   MORNING CHAIN, 03:10-04:00 IST (user, 20-Nov-2026; was 05:00 / 06:00 / 06:45):
   03:10 IST  Snowflake task T_OPEN_STOCK_DAILY loads Open Stock (db-scripts/539).
   03:15 IST  Snowflake task T_DAY_REF_ACT_SALE_DAILY loads Day Ref actual sale
              (AKS_SILVER.SLV_FCT_DAY_REF) for the last 10 days (db-scripts/526, 538, 562).
   03:20 IST  this job: Generate, exactly as the button does, as-of the NEWEST DAY
              BRONZE has sale for (up to yesterday), base month + next month, the
              default L-7 / MTD / L-30 / LM windows. BRONZE loads yesterday at ~05:20
              IST, so at 03:20 the as-of is normally the day before yesterday.

   Auto Sale reads L7 / MTD / L30 from Day Ref, not from the BRONZE sale, so the
   run is held until Day Ref has the as-of day's sale:
     - Day Ref has it            -> run.
     - BRONZE has it, Day Ref not (task failed / ran before BRONZE) -> load Day Ref
       ourselves (same proc, same 10 days), then run.
     - not there yet -> check again every 10 min, up to 03:50; then give up for
       the day rather than plan from an empty L-7.
   When the run is DONE its months are approved to Live (base + next month; the later months keep
   the run someone approved by hand), then Auto PR runs on it WITHOUT delivery pending PO
   (user, 17-Nov-2026). A run whose Transfer In step fails is not approved.
   A day already planned by this job (a RUNNING / DONE run with that as-of) is not
   run again, so a restart or a second server does not double it.

   OFF unless AUTO_SALE_NEW_DAILY=1 in .env: PROD and every developer's localhost
   share the same Snowflake, and only one machine should run it.
   AUTO_SALE_NEW_DAILY_CRON overrides the time (default '20 3 * * *', IST).
   ══════════════════════════════════════════════════════════════════════════ */
const cron = require('node-cron');
const sf = require('../../db/snowflake');
const { startCompute, istYesterday, T_RUN } = require('./autoSaleNew');
const T_PR_RUN = `${sf.SCHEMA.OPS}.AUTO_PR_RUN`;   // the same table as autoPr.js T_RUN

const BY = 'scheduler';
const CRON = process.env.AUTO_SALE_NEW_DAILY_CRON || '20 3 * * *';
const TZ = 'Asia/Kolkata';
const WH = process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';
const RETRY_MIN = 10;
const MAX_TRIES = 4;         // the first check + 3 retries 10 min apart: 03:20 .. 03:50, done before 04:00
const LOOKBACK_DAYS = 7;     // the as-of is the newest day with sale within this many days up to yesterday
const MIN_ROWS = 10000;      // a real day has 60-100k store x MAJ_CAT rows with sale
const LOAD_DAYS = 10;        // same window as the 06:00 task

const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const label = (y, m) => `${MON[m]}-${y}`;
function planMonths(asOf) {
  const [y, m] = asOf.split('-').map(Number);           // m is 1-based
  return [label(y, m - 1), m === 12 ? label(y + 1, 0) : label(y, m)];
}
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const log = (...a) => console.log('[auto-sale-daily]', ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function rowsWithSale(table, dateCol, qtyCol, asOf) {
  const r = await sf.queryOne(
    `SELECT COUNT(*) AS N FROM ${table} WHERE ${dateCol} = @d::DATE AND ${qtyCol} <> 0`, { d: asOf });
  return Number(r?.N || 0);
}
const dayRefRows = asOf => rowsWithSale('V2RETAIL.AKS_SILVER.SLV_FCT_DAY_REF', 'CAL_DATE', 'ACT_SALE_Q', asOf);
const bronzeRows = asOf => rowsWithSale('V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE', 'DT', 'SALE_Q', asOf);

/* the newest day (<= IST yesterday, within LOOKBACK_DAYS) with a full day's sale in BRONZE; null = none */
async function latestSaleDay() {
  const y = istYesterday();
  const r = await sf.queryOne(
    `SELECT TO_VARCHAR(DT) AS D FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE
      WHERE DT BETWEEN @f::DATE AND @t::DATE AND SALE_Q <> 0
      GROUP BY DT HAVING COUNT(*) >= ${MIN_ROWS} ORDER BY DT DESC LIMIT 1`, { f: addDays(y, 1 - LOOKBACK_DAYS), t: y });
  return r?.D || null;
}

/* Day Ref has the as-of day's sale, loading it from BRONZE if needed. false = not yet. */
async function dayRefReady(asOf) {
  if (await dayRefRows(asOf) >= MIN_ROWS) return true;
  if (await bronzeRows(asOf) < MIN_ROWS) return false;
  log(`Day Ref has no sale for ${asOf} but BRONZE does - loading Day Ref ACT_SALE`);
  await sf.query(`CALL V2RETAIL.AKS_SILVER.SP_AKS_DAY_REF_LOAD(@f::DATE, @t::DATE, 'ACT_SALE')`,
    { f: addDays(asOf, 1 - LOAD_DAYS), t: asOf }, { warehouse: WH, timeout: 1800 });
  return await dayRefRows(asOf) >= MIN_ROWS;
}

/* A sleep that ends early on Stop (job.cancel, set by the Dump Scheduler's Stop button). */
async function sleepOrStop(job, ms) {
  for (let t = 0; t < ms; t += 5000) {
    if (job.cancel) throw new Error('Stopped by user');
    await sleep(Math.min(5000, ms - t));
  }
}
/* Poll `probe` every `everySec` until it returns a row, for up to `maxMin` minutes. */
async function pollUntil(job, probe, everySec, maxMin, what) {
  const end = Date.now() + maxMin * 60000;
  for (;;) {
    if (job.cancel) throw new Error('Stopped by user');
    const r = await probe();
    if (r) return r;
    if (Date.now() > end) throw new Error(`${what}: not finished after ${maxMin} min`);
    await sleepOrStop(job, everySec * 1000);
  }
}

/* THE DAILY PLAN, start to end (user, 20-Nov-2026 - now driven by the Dump Scheduler, view kind
   'aks_auto_sale_daily', so its time is seen and edited on that page):
     as-of (newest BRONZE sale day) -> Day Ref has it -> Generate (auto-approve) -> wait for the run
     -> wait for the Auto PR it queues. Throws on anything that leaves the day without a plan, so the
     Dump Scheduler's run row is the alert. `waitMinutes` bounds the waits for the data, not the run.
   `job` is the scheduler's job object: job.current is shown live, job.cancel stops it. */
async function planDaily({ waitMinutes = (MAX_TRIES - 1) * RETRY_MIN, job = {} } = {}) {
  const deadline = Date.now() + Math.max(0, Number(waitMinutes) || 0) * 60000;
  const step = s => { job.current = s; log(s); };
  const waitOrFail = async why => {
    if (Date.now() + RETRY_MIN * 60000 > deadline) throw new Error(`${why} - NOT run today`);
    step(`${why} - next check in ${RETRY_MIN} min`);
    await sleepOrStop(job, RETRY_MIN * 60000);
  };

  /* as-of = the newest day BRONZE has sale for, up to yesterday (the run is at ~03:20 IST, before
     the ~05:20 BRONZE load of yesterday, so this is normally the day before yesterday) */
  let asOf;
  for (;;) {
    if (job.cancel) throw new Error('Stopped by user');
    asOf = await latestSaleDay();
    if (asOf) break;
    await waitOrFail(`no sale in BRONZE for the last ${LOOKBACK_DAYS} days`);
  }
  const done = await sf.queryOne(`SELECT RUN_ID FROM ${T_RUN}
      WHERE AS_OF = @d::DATE AND STARTED_BY = @by AND STATUS IN ('RUNNING', 'DONE') LIMIT 1`, { d: asOf, by: BY });
  if (done) return { asOf, skipped: true, note: `as-of ${asOf} already planned (run ${done.RUN_ID}) - skipped` };

  for (;;) {
    if (job.cancel) throw new Error('Stopped by user');
    step(`checking Day Ref has the sale for ${asOf}`);
    if (await dayRefReady(asOf)) break;
    await waitOrFail(`Day Ref has no sale for ${asOf}`);
  }

  const months = planMonths(asOf);
  step(`Auto Sale Generate as-of ${asOf}, ${months.join(' + ')}`);
  const r = await startCompute({ asOf, months, autoApprove: true, autoPrDelPend: false }, BY);
  if (r.status !== 200) throw new Error(`Generate refused (${r.status}): ${r.json.error}`);
  const runId = String(r.json.runId);

  const sale = await pollUntil(job, async () => {
    const x = await sf.queryOne(`SELECT STATUS, ROWS_SAVED, ERROR_MSG FROM ${T_RUN} WHERE RUN_ID = ${Number(runId)}`);
    return x && x.STATUS !== 'RUNNING' ? x : null;
  }, 15, 60, `Auto Sale run ${runId}`);
  if (sale.STATUS !== 'DONE') throw new Error(`Auto Sale run ${runId} ${sale.STATUS}: ${sale.ERROR_MSG || ''}`);
  const saleNote = `Auto Sale run ${runId} as-of ${asOf} ${months.join('+')}: ${Number(sale.ROWS_SAVED || 0).toLocaleString('en-IN')} rows`;

  if (process.env.AKS_AUTO_PR_ON_GENERATE === '0') return { asOf, runId, note: `${saleNote} · Auto PR off (AKS_AUTO_PR_ON_GENERATE=0)` };
  step(`${saleNote} - waiting for Auto PR`);
  const pr = await pollUntil(job, async () => {
    const x = await sf.queryOne(`SELECT TO_VARCHAR(RUN_ID) AS RUN_ID, STATUS, ROWS_SAVED, ERROR_MSG FROM ${T_PR_RUN}
        WHERE SRC_RUN_ID = @r ORDER BY STARTED_AT DESC LIMIT 1`, { r: runId });
    return x && x.STATUS !== 'RUNNING' ? x : null;
  }, 15, 25, `Auto PR on Auto Sale run ${runId} (none = Transfer In failed, so it was not approved or purchased)`);
  if (pr.STATUS !== 'DONE') throw new Error(`${saleNote} · Auto PR run ${pr.RUN_ID} ${pr.STATUS}: ${pr.ERROR_MSG || ''}`);
  return { asOf, runId, prRunId: pr.RUN_ID,
    note: `${saleNote} · approved to Live · Auto PR run ${pr.RUN_ID}: ${Number(pr.ROWS_SAVED || 0).toLocaleString('en-IN')} rows` };
}

/* The old in-process cron (AUTO_SALE_NEW_DAILY=1). Kept for a machine without the Dump Scheduler
   schedule; do NOT turn it on where the 'aks_auto_sale_daily' schedule runs - the as-of check stops a
   second Generate, but both would wait and log. */
let busy = false;
async function runDaily() {
  if (busy) return log('previous run still waiting - skipped');
  busy = true;
  try { log((await planDaily()).note); }
  catch (e) { log('failed:', e.message); }
  finally { busy = false; }
}

function initAutoSaleNewDaily() {
  if (process.env.AUTO_SALE_NEW_DAILY !== '1') return;
  if (!cron.validate(CRON)) return log(`bad AUTO_SALE_NEW_DAILY_CRON '${CRON}' - not scheduled`);
  cron.schedule(CRON, runDaily, { timezone: TZ });
  log(`scheduled '${CRON}' ${TZ}`);
}

module.exports = { initAutoSaleNewDaily, runDaily, planDaily, _test: { planMonths, addDays } };
