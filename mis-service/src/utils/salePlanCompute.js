/**
 * Sale Plan Budget Computation — Stage 3
 *
 * computeSalePlan: calls sp_ComputeSalePlan (full BRD in SQL, ~1-2s)
 * refreshEtSaleAgg: delegates to Python ml-engine POST /etl/refresh-sale-agg
 * getSaleAgg: delegates to Python ml-engine GET /etl/sale-agg
 */
const { getPool, sql } = require('../db/connection');

const ML_ENGINE = process.env.ML_ENGINE_URL || 'http://localhost:8188';

// ── Cache-first aggregate lookup — delegates to Python ────────
async function getSaleAgg(pool, stDt, endDt) {
  if (!stDt || !endDt) return {};
  const url = `${ML_ENGINE}/etl/sale-agg?st_dt=${encodeURIComponent(stDt)}&end_dt=${encodeURIComponent(endDt)}`;
  const pyRes = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  const data = await pyRes.json();
  if (!pyRes.ok || !data.ok) throw new Error(data.error || 'ETL sale-agg failed');
  return data.map || {};
}

// ── ETL refresh — delegates to Python ─────────────────────────
async function refreshEtSaleAgg(fy, log) {
  if (!log) log = msg => console.log(msg);
  log(`Refreshing ET_SALE_AGG for FY=${fy}…`);
  const pyRes = await fetch(`${ML_ENGINE}/etl/refresh-sale-agg`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fy }),
    signal: AbortSignal.timeout(300_000),
  });
  const data = await pyRes.json();
  if (!pyRes.ok || !data.ok) throw new Error(data.error || 'ETL refresh failed');
  log(`ET_SALE_AGG refresh complete (${data.elapsed_ms}ms).`);
}

// ── Main computation — calls sp_ComputeSalePlan ───────────────
async function computeSalePlan(configId, log) {
  if (!log) log = msg => console.log(`[Config ${configId}] ${msg}`);

  const pool = await getPool();
  log(`Started — Config #${configId}`);

  await pool.request()
    .input('id', sql.Int, configId)
    .query(`UPDATE SALE_PLAN_CONFIG SET STATUS='RUNNING' WHERE ID=@id`);

  const t0 = Date.now();

  await pool.request()
    .input('config_id', sql.Int, configId)
    .execute('dbo.sp_ComputeSalePlan');

  const { recordset: [{ n }] } = await pool.request()
    .input('id', sql.Int, configId)
    .query('SELECT COUNT(*) AS n FROM SALE_PLAN_RESULT WHERE CONFIG_ID=@id');

  log(`DONE in ${((Date.now() - t0) / 1000).toFixed(1)}s — ${n.toLocaleString()} rows saved`);
  return n;
}

module.exports = { computeSalePlan, refreshEtSaleAgg, getSaleAgg };
