'use strict';
/**
 * DB writer for the WIDE contribution tables (MTF_ST_CONT_<LVL>_W store-level, MTF_CONT_<LVL>_W
 * RDC-level): one row per key with 12 fiscal-month slot columns M0..M11 (+ attribute columns).
 *
 * insertWideRows() takes rows already pivoted to wide (built directly during parse — see
 * segContParser.parseSegContWideSheet) and bulk-copies + MERGEs them in chunks, reporting
 * rows-inserted / total progress. A view of the original name unpivots the wide table back to the
 * long shape so downstream code is unchanged.
 */
const sql = require('mssql');

const M = ['M0', 'M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8', 'M9', 'M10', 'M11'];

// Staging column width for a given key/attr column name.
function strType(col) {
  if (col === 'ST_CD' || col === 'RDC_CD' || col === 'SSN') return sql.NVarChar(20);
  if (col === 'SEG' || col === 'DIV' || col === 'SUB_DIV') return sql.NVarChar(50);
  return sql.NVarChar(200);   // MAJ_CAT, SUB_VALUE, RDC_NM, …
}

// wideRows: [{ ...keyCols, ...attrCols, M0?..M11? }]; firstMonthDate: 'YYYY-MM-DD' (slot-0 anchor).
// opts: { keyCols, attrCols=[], chunkSize=50000 }.  onProgress(insertedRows, totalRows) after each chunk.
// Returns { inserted }.
async function insertWideRows(pool, wideTable, wideRows, firstMonthDate, mode, onProgress, opts = {}) {
  const keyCols  = opts.keyCols && opts.keyCols.length ? opts.keyCols : ['ST_CD', 'MAJ_CAT', 'SUB_VALUE'];
  const attrCols = opts.attrCols || [];
  const chunkSize = opts.chunkSize > 0 ? opts.chunkSize : 50000;
  if (!wideRows.length || !firstMonthDate) return { inserted: 0 };

  if (mode === 'replace') await pool.request().query(`TRUNCATE TABLE dbo.${wideTable}`);

  const strCols = [...keyCols, ...attrCols];               // staged as NVARCHAR
  const insCols = [...keyCols, ...attrCols, 'FIRST_MONTH_DATE', ...M];
  const insVals = [
    ...keyCols.map(c => `s.${c}`), ...attrCols.map(c => `s.${c}`),
    'CONVERT(date, s.FIRST_MONTH_DATE)', ...M.map(c => `s.${c}`),
  ];
  const onClause = keyCols.map(c => `t.${c} = s.${c}`).join(' AND ') + ' AND t.FIRST_MONTH_DATE = CONVERT(date, s.FIRST_MONTH_DATE)';
  const setList  = [...attrCols, ...M].map(c => `t.${c} = s.${c}`).join(', ');
  const total = wideRows.length;

  let inserted = 0;
  for (let start = 0; start < wideRows.length; start += chunkSize) {
    const chunk = wideRows.slice(start, start + chunkSize);
    const stageName = `##wct_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const tbl = new sql.Table(stageName);
    tbl.create = true;
    for (const c of strCols) tbl.columns.add(c, strType(c), { nullable: true });
    tbl.columns.add('FIRST_MONTH_DATE', sql.NVarChar(10), { nullable: false });
    for (const c of M) tbl.columns.add(c, sql.Decimal(18, 6), { nullable: true });
    for (const r of chunk) {
      tbl.rows.add(
        ...strCols.map(c => (r[c] == null ? null : String(r[c]))),
        firstMonthDate,
        ...M.map(c => (r[c] == null ? null : r[c])),
      );
    }
    try {
      await pool.request().bulk(tbl);
      await pool.request().query(`
        MERGE dbo.${wideTable} AS t
        USING [${stageName}] AS s ON ${onClause}
        WHEN MATCHED THEN UPDATE SET ${setList}, t.UPDATED_AT = GETDATE()
        WHEN NOT MATCHED THEN INSERT (${insCols.join(', ')}, UPDATED_AT)
                            VALUES (${insVals.join(', ')}, GETDATE());
      `);
      inserted += chunk.length;
    } finally {
      pool.request().query(`DROP TABLE IF EXISTS [${stageName}]`).catch(() => {});
    }
    if (onProgress) onProgress(inserted, total);
  }
  return { inserted };
}

module.exports = { insertWideRows };
