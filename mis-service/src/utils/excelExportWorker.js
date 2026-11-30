// Runs in a worker thread.
// Builds an xlsb Excel file from pre-computed row data — offloads the
// CPU-bound aoa_to_sheet + XLSX.write from the main event loop so other
// HTTP requests keep flowing while the file is being generated.
//
// Input (via workerData):  { dataRows, headers, colWidths }
//   dataRows  — Array<Array<any>>  (one inner array per row, already mapped)
//   headers   — Array<string>      (column header labels, matches dataRows order)
//   colWidths — Array<number>      (column widths in characters)
//
// Output (via postMessage + transferList):
//   { ok: true,  buffer: ArrayBuffer }   — the xlsb file bytes
//   { ok: false, error: string }         — on failure

'use strict';
const { workerData, parentPort } = require('worker_threads');
const XLSX = require('xlsx');

try {
  const { dataRows, headers, colWidths } = workerData;

  const ws = XLSX.utils.aoa_to_sheet([headers, ...dataRows]);
  ws['!cols']   = colWidths.map(w => ({ wch: w || 14 }));
  ws['!freeze'] = { xSplit: 0, ySplit: 1 };

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Saved Plan');

  // bookType xlsb = binary — much faster than xlsx for large sheets
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsb' });

  // Transfer ownership of the underlying ArrayBuffer — avoids a copy back to main thread
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  parentPort.postMessage({ ok: true, buffer: ab }, [ab]);
} catch (e) {
  parentPort.postMessage({ ok: false, error: e.message });
}
