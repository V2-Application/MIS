/**
 * One-time copy (db-script 520): DataV2.dbo.ST_MAJ_CAT_SALE_STK (28 server)
 * -> Snowflake V2RETAIL.BRONZE.ST_MAJ_CAT_SALE_STK, the daily store x MAJ_CAT
 * stock + sale the weekly KPI build (SP_ST_MAJ_CAT_SAL_STK_FIX_KPI_LOAD) reads.
 * Snowflake has daily stock only from Apr-2026 (and with gaps), so the history
 * is copied; days after the copy are built in Snowflake (SP_ST_MAJ_CAT_SALE_STK_LOAD).
 *
 *   node scripts/migrate-kpi-daily-to-snowflake.js                       # dry run: counts per week
 *   node scripts/migrate-kpi-daily-to-snowflake.js --yes                 # copy 2025-01-01 .. yesterday
 *   node scripts/migrate-kpi-daily-to-snowflake.js --yes --from 2026-06-01 --to 2026-06-30
 *
 * Week by week: read the week from SQL Server, replace the same days in
 * Snowflake (staged CSV + COPY, bulkLoad), check the row count. Re-runnable: a
 * re-run replaces the days again. SQL Server is only read. Plain mssql, not
 * src/db/connection getPool (that runs the app's startup migrations).
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const sql = require('mssql');
const sf = require('../src/db/snowflake');

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const YES = process.argv.includes('--yes');
const ymd = d => d.toISOString().slice(0, 10);
const istYesterday = () => { const t = new Date(Date.now() + 5.5 * 3600e3); t.setUTCDate(t.getUTCDate() - 1); return ymd(t); };
const FROM = arg('--from', '2025-01-01');
const TO = arg('--to', istYesterday());
if (!/^\d{4}-\d{2}-\d{2}$/.test(FROM) || !/^\d{4}-\d{2}-\d{2}$/.test(TO) || FROM > TO) {
  console.error(`Bad range ${FROM}..${TO} (YYYY-MM-DD, from <= to)`); process.exit(1);
}
const TARGET = 'V2RETAIL.BRONZE.ST_MAJ_CAT_SALE_STK';
const COLS = ['ST_CD', 'MAJ_CAT', 'SEG', '"DIV"', 'SUB_DIV', 'TXN_DATE', 'STK_QTY', 'STK_VAL', 'SALE_QTY', 'SALE_VAL', 'GM_VAL', 'LOG_DATE'];

function weeks(from, to) {
  const out = [];
  for (let d = new Date(`${from}T00:00:00Z`); ymd(d) <= to; d.setUTCDate(d.getUTCDate() + 7)) {
    const e = new Date(d); e.setUTCDate(e.getUTCDate() + 6);
    out.push([ymd(d), ymd(e) > to ? to : ymd(e)]);
  }
  return out;
}

(async () => {
  const pool = await sql.connect({
    server: process.env.DB_SERVER, database: 'DataV2', user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    requestTimeout: 1800000, connectionTimeout: 30000,
    options: { encrypt: true, trustServerCertificate: String(process.env.DB_TRUST_CERT) !== 'false', useUTC: false },
  });
  const total = (await pool.request().input('f', sql.Date, FROM).input('t', sql.Date, TO).query(
    `SELECT COUNT_BIG(*) n FROM dbo.ST_MAJ_CAT_SALE_STK WITH (NOLOCK) WHERE TXN_DATE BETWEEN @f AND @t`)).recordset[0].n;
  const W = weeks(FROM, TO);
  console.log(`DataV2.dbo.ST_MAJ_CAT_SALE_STK ${FROM}..${TO}: ${Number(total).toLocaleString('en-IN')} rows in ${W.length} week(s)`);
  if (!YES) { console.log('\nDry run. Re-run with --yes to copy into ' + TARGET + '.'); await pool.close(); process.exit(0); }

  const t0 = Date.now();
  let copied = 0;
  await sf.query(`INSERT INTO V2RETAIL.BRONZE.ST_MAJ_CAT_KPI_LOAD_LOG (KIND, DATE_FROM, DATE_TO, ROWS_BEFORE, STATUS, STARTED_BY)
                  VALUES ('COPY', @f, @t, @n, 'RUNNING', 'migrate-kpi-daily-to-snowflake')`, { f: FROM, t: TO, n: Number(total) });
  try {
    for (const [a, b] of W) {
      const rows = (await pool.request().input('f', sql.Date, a).input('t', sql.Date, b).query(`
        SELECT ST_CD, MAJ_CAT, SEG, DIV, SUB_DIV, CONVERT(varchar(10), TXN_DATE, 23) TXN_DATE,
               STK_QTY, STK_VAL, SALE_QTY, SALE_VAL, GM_VAL, CONVERT(varchar(19), LOG_DATE, 120) LOG_DATE
          FROM dbo.ST_MAJ_CAT_SALE_STK WITH (NOLOCK) WHERE TXN_DATE BETWEEN @f AND @t`)).recordset;
      const r = await sf.bulkLoad({
        table: TARGET, columns: COLS,
        rows: rows.map(x => [x.ST_CD, x.MAJ_CAT, x.SEG, x.DIV, x.SUB_DIV, x.TXN_DATE,
          x.STK_QTY, x.STK_VAL, x.SALE_QTY, x.SALE_VAL, x.GM_VAL, x.LOG_DATE]),
        deleteWhere: 'TXN_DATE BETWEEN @f AND @t', deleteParams: { f: a, t: b },
      });
      const n = Number((await sf.queryOne(`SELECT COUNT(*) N FROM ${TARGET} WHERE TXN_DATE BETWEEN @f AND @t`, { f: a, t: b })).N);
      if (n !== rows.length) throw new Error(`${a}..${b}: SQL Server ${rows.length} rows, Snowflake ${n}`);
      copied += r.rowsLoaded;
      const pct = ((copied / Number(total)) * 100).toFixed(1);
      console.log(`${a}..${b}  ${String(rows.length).padStart(9)} rows  OK   ${pct}%  ${Math.round((Date.now() - t0) / 1000)}s`);
    }
    const sfTot = Number((await sf.queryOne(`SELECT COUNT(*) N FROM ${TARGET} WHERE TXN_DATE BETWEEN @f AND @t`, { f: FROM, t: TO })).N);
    const ok = sfTot === Number(total);
    await sf.query(`UPDATE V2RETAIL.BRONZE.ST_MAJ_CAT_KPI_LOAD_LOG SET STATUS = @s, ROWS_AFTER = @n, COMPLETED_AT = CURRENT_TIMESTAMP(),
                      ERROR_MSG = @e WHERE KIND = 'COPY' AND STATUS = 'RUNNING' AND DATE_FROM = @f AND DATE_TO = @t`,
      { s: ok ? 'DONE' : 'FAILED', n: sfTot, e: ok ? null : `count mismatch: SQL Server ${total}, Snowflake ${sfTot}`, f: FROM, t: TO });
    console.log(`\n${ok ? 'OK  ' : 'FAIL'} ${FROM}..${TO}: SQL Server ${Number(total).toLocaleString('en-IN')}, Snowflake ${sfTot.toLocaleString('en-IN')} — ${Math.round((Date.now() - t0) / 60000)} min`);
    if (!ok) process.exitCode = 1;
  } catch (e) {
    await sf.query(`UPDATE V2RETAIL.BRONZE.ST_MAJ_CAT_KPI_LOAD_LOG SET STATUS = 'FAILED', ERROR_MSG = @e, COMPLETED_AT = CURRENT_TIMESTAMP()
                     WHERE KIND = 'COPY' AND STATUS = 'RUNNING' AND DATE_FROM = @f AND DATE_TO = @t`,
      { e: String(e.message).slice(0, 2000), f: FROM, t: TO }).catch(() => {});
    console.error('FAILED:', e.message);
    process.exitCode = 1;
  } finally {
    await pool.close();
    await sf.close?.();
  }
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
