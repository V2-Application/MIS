const XLSX = require('xlsx');

// valueKeys = array of metric column names
// Output columns: [...rowKeys, W01_metric1, W01_metric2, ..., W52_metric1, W52_metric2, ...]
function buildPivotData(rows, rowKeys, valueKeys) {
  const weeks = [...new Set(rows.map(r => r.FY_WEEK))].sort((a, b) => a - b);
  const weekCols = [];
  for (const w of weeks) {
    const wLabel = `W${String(w).padStart(2, '0')}`;
    for (const vk of valueKeys) weekCols.push(`${wLabel}_${vk}`);
  }
  const map = new Map();
  for (const row of rows) {
    const key = rowKeys.map(k => row[k] ?? '').join('|');
    if (!map.has(key)) {
      const entry = {};
      for (const k of rowKeys) entry[k] = row[k] ?? '';
      for (const wc of weekCols) entry[wc] = 0;
      map.set(key, entry);
    }
    const wLabel = `W${String(row.FY_WEEK).padStart(2, '0')}`;
    for (const vk of valueKeys) {
      map.get(key)[`${wLabel}_${vk}`] = row[vk] ?? 0;
    }
  }
  return { headers: [...rowKeys, ...weekCols], pivotRows: [...map.values()] };
}

function sendPivotCsv(res, headers, pivotRows, filename) {
  const lines = [
    headers.join(','),
    ...pivotRows.map(row => headers.map(h => {
      const v = row[h] ?? '';
      return typeof v === 'string' && v.includes(',') ? `"${v}"` : v;
    }).join(',')),
  ];
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(lines.join('\r\n'));
}

function sendPivotXlsx(res, headers, pivotRows, filename) {
  const wb = XLSX.utils.book_new();
  const ws = {};
  const colPfx = headers.map((_, c) => XLSX.utils.encode_col(c));
  headers.forEach((h, c) => { ws[colPfx[c] + '1'] = { t: 's', v: h }; });
  pivotRows.forEach((row, r) => {
    headers.forEach((h, c) => {
      const v = row[h] ?? '';
      ws[colPfx[c] + (r + 2)] = typeof v === 'number' ? { t: 'n', v } : { t: 's', v: String(v) };
    });
  });
  ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: pivotRows.length, c: headers.length - 1 } });
  ws['!cols'] = headers.map(h => ({ wch: Math.max(h.length + 2, 10) }));
  XLSX.utils.book_append_sheet(wb, ws, 'Pivot');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buf);
}

module.exports = { buildPivotData, sendPivotCsv, sendPivotXlsx };
