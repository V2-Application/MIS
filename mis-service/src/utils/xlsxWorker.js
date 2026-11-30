'use strict';
// Worker thread: builds ONE formatted D-Report .xlsx from a report CSV, off the main event loop.
// ExcelJS building large sheets (~25K rows × drag formulas) is CPU-bound and single-threaded;
// running it here lets many builds run across CPU cores in parallel. See XlsxWorkerPool.
//
// Both file IO ends happen HERE, not on the main thread:
//   csvPath  — read the 18-33 MB CSV in the worker (no main-thread string, no structured clone)
//   outPath  — write the .xlsx in the worker and report bytes (no 4-10 MB Buffer transfer back)
// csvText / no outPath remain supported for the legacy row-stream dump path, which holds the CSV
// in memory and never puts it on disk.
const fs = require('fs');
const { parentPort } = require('worker_threads');
const { buildTemplateWorkbook } = require('./dReportClusterTemplate');

parentPort.on('message', async ({ id, csvText, csvPath, fy, which, outPath }) => {
  try {
    let text = csvText;
    if (text == null) text = fs.readFileSync(csvPath, 'utf8');
    const buf = await buildTemplateWorkbook(text, fy, which);
    text = null;                                                      // let the CSV go before the reply

    if (outPath) {
      fs.writeFileSync(outPath, Buffer.from(buf));                    // caller renames .tmp -> final
      parentPort.postMessage({ id, ok: true, bytes: buf.byteLength || buf.length });
      return;
    }
    const u8 = new Uint8Array(buf);                                   // fresh, transferable ArrayBuffer
    parentPort.postMessage({ id, ok: true, buf: u8.buffer }, [u8.buffer]);
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: (e && e.message) ? e.message : String(e) });
  }
});
