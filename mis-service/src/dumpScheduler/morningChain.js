'use strict';
/* ============================================================================
   dumpScheduler/morningChain.js — the 03:10-04:00 IST morning chain as Dump Scheduler jobs
   (user, 20-Nov-2026: "show me in dump scheduler so I can see the time and edit it").

     03:10  aks_open_stock_load   Open Stock: Store + DC Stock for the newest BRONZE stock day,
                                  then SYNC REV RNG SEG (SP_AKS_OPEN_STOCK_DAILY, db-scripts/539)
     03:15  aks_day_ref_load      Day Ref actual sale, the last `daysBack` IST days to yesterday
                                  (SP_AKS_DAY_REF_LOAD ACT_SALE, db-scripts/526)
     03:20  aks_auto_sale_daily   Auto Sale Generate -> approve to Live -> Auto PR
                                  (routes/akash/autoSaleNewDaily.js planDaily)

   They used to be two Snowflake tasks (T_OPEN_STOCK_DAILY, T_DAY_REF_ACT_SALE_DAILY - suspended by
   db-scripts/564) and an in-process cron. On this page each one has its time, Run now, Stop, an
   on/off switch and a run log. Trade-off accepted by the user: the chain only runs while this
   planning-service is up.

   Each runner gets the scheduler's job object (saleplan.js _dumpJobs): it sets job.current while it
   works, job.note when done, and THROWS to fail the run. job.cancel is the Stop button.
   ============================================================================ */
const sf = require('../db/snowflake');

const WH = process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';
const RETRY_MIN = 5;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const istYmd = offsetDays => new Date(Date.now() + 330 * 60_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);
const firstVal = row => String(row ? Object.values(row)[0] ?? '' : '');

async function sleepOrStop(job, ms) {
  for (let t = 0; t < ms; t += 5000) {
    if (job.cancel) throw new Error('Stopped by user (a Snowflake CALL already sent finishes on its own)');
    await sleep(Math.min(5000, ms - t));
  }
}

/* Open Stock. The procedure answers LOADED / SYNCED / SKIP, or WAIT while BRONZE is still writing the
   day; WAIT is retried every 5 min for up to `waitMinutes`, then the run fails with the reason. */
async function runOpenStock(job, { waitMinutes = 30 } = {}) {
  const deadline = Date.now() + waitMinutes * 60_000;
  for (let attempt = 1; ; attempt += 1) {
    if (job.cancel) throw new Error('Stopped by user');
    job.current = attempt === 1 ? 'loading Store + DC Stock (newest BRONZE day)' : `retry ${attempt}: loading Store + DC Stock`;
    const msg = firstVal(await sf.queryOne('CALL V2RETAIL.AKS_SILVER.SP_AKS_OPEN_STOCK_DAILY(NULL)', {}, { warehouse: WH, timeout: 1800 }));
    if (!/^WAIT/.test(msg)) {
      job.note = msg;
      console.log(`[open-stock-load] ${msg}`);
      return;
    }
    if (Date.now() + RETRY_MIN * 60_000 > deadline) throw new Error(msg);
    job.current = `${msg} - next try in ${RETRY_MIN} min`;
    await sleepOrStop(job, RETRY_MIN * 60_000);
  }
}

/* Day Ref actual sale: the same call the Snowflake task made - `daysBack` IST days ending yesterday.
   A MERGE, so the window's days with no sale yet are simply not touched. */
async function runDayRef(job, { daysBack = 10 } = {}) {
  const from = istYmd(-daysBack), to = istYmd(-1);
  job.current = `ACT_SALE ${from}..${to}`;
  const msg = firstVal(await sf.queryOne(
    `CALL V2RETAIL.AKS_SILVER.SP_AKS_DAY_REF_LOAD(@f::DATE, @t::DATE, 'ACT_SALE')`, { f: from, t: to }, { warehouse: WH, timeout: 1800 }));
  job.note = `ACT_SALE ${from}..${to}: ${msg}`;
  console.log(`[day-ref-load] ${job.note}`);
}

/* Auto Sale -> approve -> Auto PR, followed to the end. */
async function runAutoSale(job, { waitMinutes = 30 } = {}) {
  const { planDaily } = require('../routes/akash/autoSaleNewDaily');   // lazy: pulls in the Auto Sale engine
  const r = await planDaily({ waitMinutes, job });
  job.note = r.note;
}

module.exports = { runOpenStock, runDayRef, runAutoSale };
