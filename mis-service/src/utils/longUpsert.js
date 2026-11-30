'use strict';
/**
 * TDS-bulk upsert for the long (one-row-per key×month) sub-level tables.
 *
 * Extracted verbatim from routes/transferInPlanMonth.js so the read-worker
 * (workers/xlsxReadWorker.js) can run the DB writes off the main event loop.
 * Keep in sync with the route's local copy if either changes.
 *
 * Uses mssql .bulk() into a ## staging table per chunk, then one MERGE — far
 * faster than inline VALUES for the large tables (sale_qty / disp_qty ≈ 3M rows).
 * Date columns are staged as ISO 'YYYY-MM-DD' strings and CONVERT()ed in the MERGE
 * (a JS Date through .bulk() can shift a day in IST and corrupt the month).
 */
const sql = require('mssql');

function toYMD(v) {
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d)) return null;
  const y  = d.getFullYear();
  const m  = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

async function longUpsert(pool, longCfg, records, mode, chunkSize = 50000) {
  if (!records.length) return 0;
  const { baseTable, keyCols, attrCols = [], snapDate } = longCfg;
  const valueCols = longCfg.valueCols || [longCfg.valueCol];
  const valueSet  = new Set(valueCols);
  const dateCols = new Set(['MONTH_DATE', ...(snapDate ? ['SNAP_DATE'] : [])]);
  const allCols  = [...keyCols, ...attrCols, 'MONTH_YEAR', 'MONTH_DATE', ...valueCols, ...(snapDate ? ['SNAP_DATE'] : [])];
  const updCols  = [...attrCols, 'MONTH_DATE', ...valueCols, ...(snapDate ? ['SNAP_DATE'] : [])];

  if (mode === 'replace') {
    const months = [...new Set(records.map(r => r.MONTH_YEAR))];
    const inList = months.map(m => `N'${String(m).replace(/'/g, "''")}'`).join(', ');
    if (inList) await pool.request().query(`DELETE FROM dbo.${baseTable} WHERE MONTH_YEAR IN (${inList})`);
  }

  const colType = c =>
    dateCols.has(c)      ? sql.NVarChar(10)
    : c === 'MONTH_YEAR' ? sql.NVarChar(10)
    : valueSet.has(c)    ? sql.Decimal(18, 6)
    :                      sql.NVarChar(200);
  const srcExpr  = c => dateCols.has(c) ? `CONVERT(date, s.${c})` : `s.${c}`;
  const onClause  = [...keyCols, 'MONTH_YEAR'].map(c => `t.${c} = s.${c}`).join(' AND ');
  const setClause = updCols.map(c => `t.${c} = ${srcExpr(c)}`).join(', ') + ', t.UPDATED_AT = GETDATE()';
  const colList   = allCols.join(', ');
  const insVals   = allCols.map(c => srcExpr(c)).join(', ');

  // Key columns are NOT NULL (DEFAULT '') in the target tables — an empty key
  // (e.g. a blank SSN on a vendor contribution row) must stage as '' not NULL,
  // else the MERGE INSERT violates the NOT NULL constraint. Value/date cells and
  // nullable attrs keep the empty→null behaviour.
  const keySet = new Set(keyCols);
  const cellVal = (c, v) => {
    if (v == null || v === '') return keySet.has(c) ? '' : null;
    if (valueSet.has(c)) { const n = parseFloat(v); return isNaN(n) ? null : n; }
    if (dateCols.has(c)) return (v instanceof Date) ? toYMD(v) : String(v).slice(0, 10);
    return String(v);
  };

  let affected = 0;
  for (let start = 0; start < records.length; start += chunkSize) {
    const chunk = records.slice(start, start + chunkSize);
    const stageName = `##lng_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const tbl = new sql.Table(stageName);
    tbl.create = true;
    for (const c of allCols) tbl.columns.add(c, colType(c), { nullable: true });
    for (const r of chunk) tbl.rows.add(...allCols.map(c => cellVal(c, r[c])));
    try {
      await pool.request().bulk(tbl);
      await pool.request().query(`
        MERGE dbo.${baseTable} AS t
        USING [${stageName}] AS s ON ${onClause}
        WHEN MATCHED THEN UPDATE SET ${setClause}
        WHEN NOT MATCHED THEN INSERT (${colList}) VALUES (${insVals});
      `);
      affected += chunk.length;
    } finally {
      pool.request().query(`DROP TABLE IF EXISTS [${stageName}]`).catch(() => {});
    }
  }
  return affected;
}

module.exports = { longUpsert, toYMD };
