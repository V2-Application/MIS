// Runs in a worker thread.
// Uses ExcelJS streaming reader — processes rows one at a time, never loads
// the full workbook into memory. Orders of magnitude faster than xlsx for large files.
const { workerData, parentPort } = require('worker_threads');
const ExcelJS = require('exceljs');
const fs      = require('fs');
const os      = require('os');
const path    = require('path');

async function main() {
  const { filePath, rawValues } = workerData;

  parentPort.postMessage({ type: 'stage', stage: 'reading_file' });
  console.log(`[excelWorker] streaming: ${filePath}`);
  const t0 = Date.now();

  const workbookReader = new ExcelJS.stream.xlsx.WorkbookReader(filePath, {
    entries:    'emit',
    sharedStrings: 'cache',
    hyperlinks: 'ignore',
    styles:     'ignore',
    worksheets: 'emit',
  });

  const rows    = [];
  let   headers = null;
  let   sheet   = 0;

  parentPort.postMessage({ type: 'stage', stage: 'converting' });

  for await (const worksheetReader of workbookReader) {
    if (sheet > 0) break; // first sheet only
    sheet++;

    for await (const row of worksheetReader) {
      if (row.number === 1) {
        // Header row — extract column names
        headers = [];
        row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
          headers[colNumber - 1] = cell.text != null ? String(cell.text).trim() : '';
        });
      } else {
        if (!headers) continue;
        const obj = {};
        // includeEmpty:false skips blank cells — critical speedup for sparse files
        row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
          const key = headers[colNumber - 1];
          if (!key) return;
          // rawValues: keep numbers as numbers, else convert to string
          let val = cell.value;
          if (val && typeof val === 'object' && val.result !== undefined) val = val.result; // formula cell
          if (val === null || val === undefined) return; // skip null cells
          // Serialize JS Date objects to YYYY-MM-DD (avoids TZ suffix issues in SQL TRY_CAST)
          if (val instanceof Date) {
            const y  = val.getFullYear();
            const mo = String(val.getMonth() + 1).padStart(2, '0');
            const d  = String(val.getDate()).padStart(2, '0');
            val = `${y}-${mo}-${d}`;
          }
          obj[key] = val;
        });
        if (Object.keys(obj).length > 0) rows.push(obj);
      }
    }
  }

  const elapsed = Date.now() - t0;
  console.log(`[excelWorker] streamed ${rows.length} rows in ${elapsed}ms`);
  parentPort.postMessage({ type: 'progress', rowCount: rows.length });

  // Write to temp file to avoid postMessage serialisation overhead
  const tmpFile = path.join(os.tmpdir(), `swd_rows_${Date.now()}.json`);
  const t2 = Date.now();
  fs.writeFileSync(tmpFile, JSON.stringify({ headers: headers || [], rows }));
  console.log(`[excelWorker] wrote temp file in ${Date.now()-t2}ms`);

  parentPort.postMessage({ type: 'result', ok: true, tmpFile });
}

main().catch(err => {
  console.error(`[excelWorker] ERROR: ${err.message}`);
  parentPort.postMessage({ type: 'result', ok: false, error: err.message });
});
