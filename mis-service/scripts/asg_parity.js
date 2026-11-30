#!/usr/bin/env node
'use strict';
/* ============================================================================
   asg_parity.js — Auto Sale Gen: run the engine, and check SQL against calc.js
   ----------------------------------------------------------------------------
   Usage (from planning-service/):
     node scripts/asg_parity.js run <YYYY-MM-DD> [blocks JSON]   start a run, wait, print it
     node scripts/asg_parity.js check <runId> [n=500]   n random O2 rows recomputed
                                                        by calc.js; totals vs BRD 7.3
     node scripts/asg_parity.js totals <runId>          month totals only
   Uses the app's key-pair Snowflake login (planning-service/.env).
   ========================================================================== */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const sf = require('../src/db/snowflake');
const { computeRow } = require('../src/routes/akash/autoSaleGen/calc');
const { normParams } = require('../src/routes/akash/autoSaleGen/params');
const { T } = require('../src/routes/akash/autoSaleGen/sql');

/* BRD 7.3 — Excel totals for the 11-Oct-2026 template */
const BRD = { 0: 2874432, 1: 3138918, 2: 2917488, 3: 2481908, 4: 1929821, REM0: 1817443, DISP0: 5074712, STK: 6238277 };
const TOL = 1e-3;
const M = [0, 1, 2, 3, 4, 5];
const K = [1, 2, 3, 4, 5];
const num = v => (v == null ? 0 : Number(v));

async function run(rd, blocksJson) {
  const { startRun } = require('../src/routes/akash/autoSaleGen');
  const { parseBlocks } = require('../src/routes/akash/autoSaleGen/calc');
  const P = normParams({});
  const blocks = parseBlocks(blocksJson ? JSON.parse(blocksJson) : null, rd, P);
  const t0 = Date.now();
  const job = await startRun({ rd, P, by: 'script:asg_parity', blocks });
  console.log(`run ${job.runId} started for ${rd}`);
  await job.done;
  console.log(JSON.stringify({ ...job, wallMs: Date.now() - t0 }, null, 2));
}

async function totals(runId) {
  const rows = await sf.query(`SELECT MONTH_NO, MONTH_YEAR, SUM(AUTO_SALE_QTY) Q, SUM(AUTO_SALE_REM_QTY) R, SUM(DISP_QTY) D,
      SUM(IFF(MONTH_NO = 0, STORE_STK_QTY, 0)) S, COUNT(*) N
    FROM ${T.PLAN} WHERE RUN_ID = ${Number(runId)} GROUP BY 1, 2 ORDER BY 1`);
  const f = x => Math.round(num(x)).toLocaleString('en-IN');
  console.log('\nMonth totals vs BRD 7.3 (Excel 11-Oct-2026):');
  console.log('month      rows        auto qty      BRD          gap%');
  for (const r of rows) {
    const b = BRD[r.MONTH_NO];
    console.log(`${r.MONTH_YEAR}  ${f(r.N).padStart(9)}  ${f(r.Q).padStart(12)}  ${b ? f(b).padStart(11) : '        n/a'}  ${b ? (((num(r.Q) - b) / b) * 100).toFixed(1) : ''}`);
  }
  const m0 = rows.find(r => r.MONTH_NO === 0) || {};
  console.log(`M0 remaining qty ${f(m0.R)} vs ${f(BRD.REM0)}; M0 display ${f(m0.D)} vs ${f(BRD.DISP0)}; stock ${f(m0.S)} vs ${f(BRD.STK)}`);
}

async function check(runId, n) {
  const run = await sf.queryOne(`SELECT PARAMS, BLOCKS FROM V2RETAIL.AKS_OPS.AUTO_SALE_GEN_RUN WHERE RUN_ID = ${Number(runId)}`);
  if (!run) throw new Error(`run ${runId} not found`);
  const J = v => (typeof v === 'string' ? JSON.parse(v) : v);
  const P = normParams(J(run.PARAMS));
  const blocks = run.BLOCKS ? J(run.BLOCKS) : undefined;   // the run's reference blocks (default = BRD windows)
  const rows = await sf.query(`SELECT *, TO_VARCHAR(RUN_DATE, 'YYYY-MM-DD') AS RD_S, TO_VARCHAR(OP_DATE, 'YYYY-MM-DD') AS OP_S
    FROM ${T.DIAG} WHERE RUN_ID = ${Number(runId)} ORDER BY RANDOM() LIMIT ${Number(n)}`, {}, { timeout: 600 });
  let bad = 0;
  for (const r of rows) {
    const w = k => ({ q: num(r[`${k}_Q`]), v: num(r[`${k}_V`]), gm: num(r[`${k}_GM`]) });
    const c = computeRow({
      rd: r.RD_S, op: r.OP_S, status: r.STATUS, seg: r.SEG, blocks,
      win: { LW: w('LW'), LTLW: w('LTLW'), MTD: w('MTD'), L30: w('L30'), LM: w('LM') },
      growth: num(r.GROWTH), budgets: M.map(m => num(r[`B${m}`])), majDisp: M.map(m => num(r[`DQ${m}`])), accDen: num(r.ACC_DEN),
    }, P);
    const pairs = [
      ['E_DAYS', c.days.E], ['F_DAYS', c.days.F], ['G_DAYS', c.days.G], ['D_DAYS', c.days.D],
      ['REV_LW', c.rev.LW], ['REV_MTD', c.rev.MTD], ['REV_L30', c.rev.L30], ['REV_LM', c.rev.LM],
      ['FD', c.FD], ['FE', c.FE], ['REM_QTY', c.remQty],
      ...K.map(k => [`IDX${k}`, c.idx[k]]), ...K.map(k => [`FWD${k}`, c.fwd[k]]),
      ...M.map(m => [`LISTED${m}`, c.listed[m]]), ...M.map(m => [`GATE${m}`, c.gate[m]]),
      ...M.map(m => [`FINAL${m}`, c.final[m]]), ...M.map(m => [`QTY${m}`, c.qty[m]]), ...M.map(m => [`DISP${m}`, c.disp[m]]),
    ];
    const diffs = pairs.filter(([col, v]) => Math.abs(num(r[col]) - v) > TOL);
    if (diffs.length) {
      bad++;
      if (bad <= 10) console.log(`MISMATCH ${r.ST_CD} ${r.GEN_ART_NUMBER} ${r.COLOR}:`, diffs.map(([col, v]) => `${col} sql=${r[col]} js=${v}`).join('; '));
    }
  }
  console.log(`checked ${rows.length} rows, mismatches: ${bad}`);
  await totals(runId);
}

(async () => {
  const [mode, a, b] = process.argv.slice(2);
  try {
    if (mode === 'run') await run(a, b);
    else if (mode === 'check') await check(a, b || 500);
    else if (mode === 'totals') await totals(a);
    else console.log('usage: asg_parity.js run <rd> | check <runId> [n] | totals <runId>');
  } catch (e) {
    console.error('FAILED:', e.message);
    process.exitCode = 1;
  } finally {
    await sf.close().catch(() => {});
  }
})();
