/* streamLevelXlsx — a LEVEL view (By Store / By Seg / Custom) as .xlsx (03-Nov-2026).

   The SQL (levelUnionSql below) carries a row for every node of the tree: the
   grand total, then each level's subtotal above its children, down to the
   deepest level. Per level column it selects `<KEY>` and `"__G_<KEY>"` (1 = that
   column is rolled up on this row), ordered parent-before-children. The sheet
   shows:

     Level | <level columns…> | <extra label columns…> | <measures…>

   with a subtotal row bold and shaded by depth and the grand total on top, so
   the file reads like the tree on screen, expanded all the way down.

   Rows stream from Snowflake (sf.stream) into ExcelJS's WorkbookWriter, gated by
   xlsxBackpressure — the same discipline as streamPivotXlsx. */
const sf = require('../db/snowflake');
const { xlsxBackpressure } = require('./xlsxBackpressure');

const fill = argb => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const DEPTH_FILL = ['FFFFF2CC', 'FFDDEBF7', 'FFE2EFDA', 'FFFCE4D6', 'FFEDEDED', 'FFF2F2F2'];
const XLSX_ROW_CAP = 1_048_000;

/* The rollup as SQL. Not GROUP BY ROLLUP: Snowflake refuses a rollup over a
   non-nullable expression such as COALESCE(SEG, '') ("NULL result in a
   non-nullable column", 100072), and every level column here is one. So it is
   one GROUP BY per depth over a shared CTE, UNION ALL'd — depth 0 the grand
   total, depth n grouped by the first n levels — each row flagged with
   "__G_<KEY>" = 1 for the levels it rolls up, then ordered parent-before-children.
     src       the scoped rows, as a full SELECT (becomes the CTE)
     levels    [{ key, expr }]  top level first
     extras    [{ key, expr, of }]  a label (MAX(expr)) shown from level `of` down
     measures  [[key, aggregateSql]] */
function levelUnionSql({ src, levels, extras = [], measures }) {
  const q = k => `"${String(k).replace(/"/g, '""')}"`;
  const branches = [];
  for (let d = 0; d <= levels.length; d++) {
    const sel = [
      ...levels.map((l, i) => (i < d ? `TO_VARCHAR(${l.expr}) AS ${q(l.key)}` : `CAST(NULL AS VARCHAR) AS ${q(l.key)}`)),
      ...levels.map((l, i) => `${i < d ? 0 : 1} AS ${q(`__G_${l.key}`)}`),
      ...extras.map(x => {
        const at = levels.findIndex(l => l.key === x.of);
        return at >= 0 && d > at ? `TO_VARCHAR(MAX(${x.expr})) AS ${q(x.key)}` : `CAST(NULL AS VARCHAR) AS ${q(x.key)}`;
      }),
      ...measures.map(([k, e]) => `${e} AS ${q(k)}`),
    ];
    branches.push(`SELECT ${sel.join(', ')} FROM lv_src${d ? ` GROUP BY ${levels.slice(0, d).map(l => l.expr).join(', ')}` : ''}`);
  }
  return `WITH lv_src AS (${src})
    SELECT * FROM (${branches.join('\n    UNION ALL\n    ')})
    ORDER BY ${levels.map(l => `${q(`__G_${l.key}`)} DESC, ${q(l.key)} ASC NULLS FIRST`).join(', ')}`;
}

/**
 * @param res
 * @param {object} o
 *   sql, binds
 *   levels    [{ key, label }]  — the rollup columns, top level first
 *   extras    [{ key, label, of }] — label columns shown only on rows at/below level `of` (e.g. ST_NM of ST_CD)
 *   measures  [{ key, label, pct? }] — pct = a 0..1 share, written as a percentage
 *   filename, sheetName
 */
async function streamLevelXlsx(res, { sql, binds = {}, levels, extras = [], measures, filename, sheetName = 'Levels' }) {
  const ExcelJS = require('exceljs');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${String(filename).replace(/[^\w.&-]/g, '_')}"`);
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true, useSharedStrings: false, zip: { zlib: { level: 1 } } });
  const ws = wb.addWorksheet(sheetName, { views: [{ state: 'frozen', ySplit: 1 }] });
  const nLead = 1 + levels.length + extras.length;
  ws.columns = [
    { width: 16 },
    ...levels.map(() => ({ width: 16 })),
    ...extras.map(() => ({ width: 22 })),
    ...measures.map(m => ({ width: 15, style: { numFmt: m.pct ? '0.00%' : '#,##0.00', alignment: { horizontal: 'right' } } })),
  ];
  const head = ws.addRow(['Level', ...levels.map(l => l.label), ...extras.map(x => x.label), ...measures.map(m => m.label)]);
  head.eachCell(c => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = fill('FF1F4E78'); c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }; });
  head.height = 30;
  head.commit();

  const { gate } = xlsxBackpressure(res);
  let n = 0;
  try {
    await sf.stream(sql, binds, (row) => {
      if (n >= XLSX_ROW_CAP) return undefined;
      // depth = how many level columns are NOT rolled up on this row (0 = grand total)
      let depth = 0;
      for (const l of levels) { if (Number(row[`__G_${l.key}`]) === 1) break; depth++; }
      const leaf = depth === levels.length;
      const vals = [
        depth === 0 ? 'Grand Total' : leaf ? levels[depth - 1].label : `${levels[depth - 1].label} total`,
        ...levels.map((l, i) => (i < depth ? (row[l.key] ?? '') : '')),
        ...extras.map(x => {
          const at = levels.findIndex(l => l.key === x.of);
          return at >= 0 && depth > at ? (row[x.key] ?? '') : '';
        }),
        ...measures.map(m => { const v = row[m.key]; return v === null || v === undefined ? null : Number(v); }),
      ];
      const r = ws.addRow(vals);
      if (!leaf) {
        r.font = { bold: true };
        const f = fill(DEPTH_FILL[Math.min(depth, DEPTH_FILL.length - 1)]);
        for (let c = 1; c <= nLead + measures.length; c++) r.getCell(c).fill = f;
      }
      r.commit();
      n++;
      return gate();
    }, { timeout: 1800 });
  } catch (err) {
    if (err && err.code === 'EXPORT_ABANDONED') return n;
    console.error(`[level-export] ${filename}: ${err?.message || err}`);
    if (!res.headersSent) { res.removeHeader('Content-Disposition'); throw err; }
    res.destroy(err);
    return n;
  }
  ws.commit();
  await wb.commit();
  return n;
}

module.exports = { streamLevelXlsx, levelUnionSql };
