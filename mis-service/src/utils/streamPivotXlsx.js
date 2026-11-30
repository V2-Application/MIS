/* streamPivotXlsx — an already-pivoted SQL result streamed to the response as
   .xlsx: dimension columns down the left, one merged header per period with the
   metrics under it, a Grand Total row at the end.

   The same shape and the same discipline as salePlan.js streamPivotExport
   (rows go from sf.stream to ExcelJS's WorkbookWriter as they arrive, gated by
   xlsxBackpressure, number format set per COLUMN not per cell), lifted out so
   another router can use it without reaching into salePlan.js. Cell keys are
   `${period}__${metric}`, exactly as the SQL aliases them.

   `totalOf(metric, colIndex, sum)` lets a caller replace the Grand Total of a
   metric that must not be summed (an average, a ratio); return null to leave
   the cell blank. Default: the plain sum. */
const sf = require('../db/snowflake');
const { xlsxBackpressure } = require('./xlsxBackpressure');

const NUM_FMT = '#,##0.00';
const fill = argb => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });

async function streamPivotXlsx(res, {
  sql, binds = {}, dimKeys, metricKeys, periods, periodLabel, labelOf,
  sheetName = 'Pivot', filename, totalOf = (_m, _i, sum) => sum,
}) {
  const ExcelJS = require('exceljs');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream: res, useStyles: true, useSharedStrings: false, zip: { zlib: { level: 1 } },
  });
  const ws = wb.addWorksheet(sheetName);
  const nDims = dimKeys.length, nMet = metricKeys.length;
  const style = { numFmt: NUM_FMT, alignment: { horizontal: 'right' } };
  ws.columns = [
    ...dimKeys.map(() => ({ width: 18 })),
    ...Array.from({ length: periods.length * nMet }, () => ({ width: 14, style })),
  ];

  // Row 1: dim labels, then one merged cell per period across its metrics.
  const hr1 = ws.addRow([
    ...dimKeys.map(k => labelOf(k)),
    ...periods.flatMap(p => [periodLabel(p), ...Array(nMet - 1).fill('')]),
  ]);
  dimKeys.forEach((_, i) => {
    const c = hr1.getCell(i + 1);
    c.font = { bold: true }; c.fill = fill('FFD9E1F2');
    c.alignment = { horizontal: 'center', vertical: 'middle' };
  });
  periods.forEach((_, i) => {
    const col = nDims + 1 + i * nMet;
    if (nMet > 1) ws.mergeCells(1, col, 1, col + nMet - 1);
    const c = hr1.getCell(col);
    c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = fill('FF1F4E78');
    c.alignment = { horizontal: 'center', vertical: 'middle' };
  });
  hr1.commit();

  // Row 2: the metric labels under every period.
  const hr2 = ws.addRow([...dimKeys.map(() => ''), ...periods.flatMap(() => metricKeys.map(m => labelOf(m)))]);
  for (let c = nDims + 1; c <= nDims + periods.length * nMet; c++) {
    const cell = hr2.getCell(c);
    cell.font = { bold: true }; cell.fill = fill('FFBDD7EE'); cell.alignment = { horizontal: 'right' };
  }
  hr2.commit();

  const cellKeys = periods.flatMap(p => metricKeys.map(m => `${p}__${m}`));
  const sums = new Array(cellKeys.length).fill(0);
  const { gate } = xlsxBackpressure(res);
  let n = 0;
  try {
    await sf.stream(sql, binds, row => {
      const vals = dimKeys.map(k => row[k] ?? '');
      for (let i = 0; i < cellKeys.length; i++) {
        const raw = row[cellKeys[i]];
        const v = raw === null || raw === undefined ? null : Number(raw);
        if (v !== null && Number.isFinite(v)) sums[i] += v;
        vals.push(v);
      }
      ws.addRow(vals).commit();
      n++;
      return gate();
    });
  } catch (err) {
    if (err && err.code === 'EXPORT_ABANDONED') return n;   // the browser left
    if (!res.headersSent) { res.removeHeader('Content-Disposition'); throw err; }
    res.destroy(err);
    return n;
  }

  const totalRow = ws.addRow([
    'Grand Total', ...dimKeys.slice(1).map(() => ''),
    ...cellKeys.map((_, i) => totalOf(metricKeys[i % nMet], i, sums[i])),
  ]);
  totalRow.font = { bold: true }; totalRow.fill = fill('FFFFF2CC');
  totalRow.commit();
  ws.commit();
  await wb.commit();
  return n;
}

module.exports = { streamPivotXlsx };
