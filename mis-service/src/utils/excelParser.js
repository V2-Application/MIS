const { Worker }  = require('worker_threads');
const csv         = require('csv-parser');
const fs          = require('fs');
const path        = require('path');

const WORKER_PATH = path.join(__dirname, 'excelWorkerThread.js');

const PARSE_SUB_STAGES = {
  reading_file:       'Parsing Excel (reading file…)',
  parsing_workbook:   'Parsing Excel (decompressing…)',
  converting:         'Parsing Excel (converting cells…)',
};

const PARSE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes max

/**
 * Parse an xlsx/xls file in a worker thread so the main event loop is never blocked.
 * The worker writes rows to a temp JSON file to avoid slow structured-clone via postMessage.
 */
function parseExcel(filePath, opts = {}, onProgress) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_PATH, {
      workerData: { filePath, rawValues: opts.rawValues || false },
    });

    let settled = false;
    const done = (fn) => { if (!settled) { settled = true; clearTimeout(timer); fn(); } };

    const timer = setTimeout(() => {
      worker.terminate();
      done(() => reject(new Error('Excel parsing timed out after 30 min')));
    }, PARSE_TIMEOUT_MS);

    worker.on('message', msg => {
      if (msg.type === 'stage' && onProgress) {
        onProgress(PARSE_SUB_STAGES[msg.stage] || msg.stage, 0);
      } else if (msg.type === 'progress' && onProgress) {
        onProgress('Parsing Excel (trimming headers…)', msg.rowCount);
      } else if (msg.type === 'result') {
        if (msg.ok) {
          // Read rows back from temp file (avoids structured-clone bottleneck)
          try {
            const data = JSON.parse(fs.readFileSync(msg.tmpFile, 'utf8'));
            fs.unlink(msg.tmpFile, () => {});
            done(() => resolve({ headers: data.headers, rows: data.rows }));
          } catch (e) {
            done(() => reject(e));
          }
        } else {
          done(() => reject(new Error(msg.error)));
        }
      }
    });
    worker.on('error', err => done(() => reject(err)));
    worker.on('exit',  code => { if (code !== 0) done(() => reject(new Error(`Excel worker exited with code ${code}`))); });
  });
}

function parseCsv(filePath) {
  return new Promise((resolve, reject) => {
    const rows = [];
    fs.createReadStream(filePath)
      .pipe(csv({ mapHeaders: ({ header }) => header.trim() }))
      .on('data', row  => rows.push(row))
      .on('end',  ()   => resolve({ headers: rows.length > 0 ? Object.keys(rows[0]) : [], rows }))
      .on('error', reject);
  });
}

function parseXlsb(filePath, opts = {}) {
  const XLSX = require('xlsx');
  const wb   = XLSX.readFile(filePath, { type: 'file', cellDates: true, raw: !!opts.rawValues });
  const ws   = wb.Sheets[wb.SheetNames[0]];
  const raw  = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, raw: !!opts.rawValues });
  if (!raw.length) return { headers: [], rows: [] };

  const MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
  const headers = (raw[0] || []).map(h => {
    if (h == null) return '';
    // SheetJS returns Date objects for date-formatted header cells (e.g. month columns in XLSB)
    if (h instanceof Date) {
      return `${MONTHS[h.getMonth()]}-${h.getFullYear()}`;
    }
    return String(h).trim();
  });
  const rows = [];
  for (let i = 1; i < raw.length; i++) {
    const cells = raw[i];
    const obj   = {};
    let hasValue = false;
    for (let c = 0; c < headers.length; c++) {
      const key = headers[c];
      if (!key) continue;
      let val = cells[c];
      if (val instanceof Date) {
        const y  = val.getFullYear();
        const mo = String(val.getMonth() + 1).padStart(2, '0');
        const d  = String(val.getDate()).padStart(2, '0');
        val = `${y}-${mo}-${d}`;
      }
      if (val !== null && val !== undefined && val !== '') {
        obj[key] = val;
        hasValue = true;
      }
    }
    if (hasValue) rows.push(obj);
  }
  return { headers, rows };
}

async function parseUploadedFile(filePath, opts = {}, onProgress) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.csv')  return parseCsv(filePath);
  if (ext === '.xlsb') return parseXlsb(filePath, opts);
  return parseExcel(filePath, opts, onProgress);
}

module.exports = { parseUploadedFile };
