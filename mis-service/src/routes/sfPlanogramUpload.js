'use strict';
// Snowflake Planogram Accessory BOM — Bulk Upload (feeds the PLANOGRAM_* input tables in
// V2RETAIL.BRONZE). Lean synchronous loader: parse xlsx/csv (first sheet, row-1 headers),
// header-match to the target table's columns (via DESCRIBE), TRUNCATE + chunked inline INSERT.
// Sibling of sfGandolaUpload.js (which loads the larger D_WEEKLY_* tables). Input files here are
// small (hundreds–thousands of rows) so no async job / streaming machinery is needed.
//
// Routes (relative to /api/sf-planogram-upload):
//   GET  /tables                 — list uploadable tables (slug,label,name)
//   POST /upload/:slug           — upload a file, replace the table, returns { ok, rows }
//   GET  /table/:slug/preview    — first 100 rows { columns, rows, total }

const express = require('express');
const router = express.Router();
const asyncHandler = require('express-async-handler');
const multer = require('multer');
const XLSX = require('xlsx');
const COMPUTE_WH = process.env.SF_COMPUTE_WAREHOUSE || process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';   // moved off V2_WH 2026-08-17 — see sfGandolaUpload.js
let snowflake = null;
try { snowflake = require('snowflake-sdk'); } catch (_) {}
// Credentials come from db/snowflake so key-pair auth reaches this route too;
// spreading authOptions() replaces the username/password pair below.
const { authOptions } = require('../db/snowflake');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });
const SF_SCHEMA = process.env.SF_DWEEKLY_SCHEMA || 'BRONZE';

// url slug → { name, label, keyFrom? } . keyFrom synthesizes a COMBI key when the file lacks it.
const TABLES = {
  // NOTE: no `store_master` slug. PLANOGRAM_STORE_MASTER is a VIEW over AKS_SILVER.SLV_DIM_STORE,
  // the single store master (db-script 256) — Snowflake refuses a TRUNCATE/INSERT through a view,
  // and a second editable copy of the store universe is exactly what that change removed.
  // Upload stores at /aks/store-master instead.
  nat_model:      { name: 'PLANOGRAM_NAT_MODEL_MASTER',  label: 'National Model',       keyFrom: { COMBI: ['MAJ_CAT', 'CURRENT_STATUS'] } },
  store_fixtures: { name: 'PLANOGRAM_STORE_FIXTURE_ALLOC', label: 'Store × Category Fixtures', keyFrom: { COMBI: ['MAJ_CAT', 'DISP_STATUS'] } },
  store_stock:    { name: 'PLANOGRAM_STORE_STOCK',       label: 'Store Stock' },
  dc_stock:       { name: 'PLANOGRAM_DC_STOCK',          label: 'DC Stock' },
  article_master: { name: 'PLANOGRAM_ACC_ARTICLE_MASTER', label: 'Accessory Article Master' },
  buffer_rule:    { name: 'PLANOGRAM_BUFFER_PCT_RULE',   label: 'Buffer % Rule' },
  child_split:    { name: 'PLANOGRAM_ACC_CHILD_SPLIT',   label: 'Accessory Child Split' },
};

const norm = s => String(s).trim().toUpperCase().replace(/[\s\-]+/g, '_').replace(/[[\]]/g, '');
const isNumType = t => /^(NUMBER|DECIMAL|NUMERIC|INT|FLOAT|DOUBLE|REAL)/i.test(t || '');

function sfConnect() {
  if (!snowflake) throw new Error('snowflake-sdk not installed');
  return new Promise((resolve, reject) => {
    const conn = snowflake.createConnection({
      account: process.env.SF_ACCOUNT, username: process.env.SF_USER, ...authOptions(),
      database: process.env.SF_DATABASE || 'V2RETAIL', schema: SF_SCHEMA,
      warehouse: COMPUTE_WH,
    });
    conn.connect(err => err ? reject(err) : resolve(conn));
  });
}
function sfExec(conn, sqlText) {
  return new Promise((resolve, reject) => {
    conn.execute({ sqlText, complete: (err, stmt, rows) => err ? reject(err) : resolve(rows) });
  });
}
const qStr = v => "'" + String(v).replace(/\\/g, '\\\\').replace(/'/g, "''") + "'";

router.get('/tables', (req, res) => {
  res.json(Object.entries(TABLES).map(([slug, t]) => ({ slug, label: t.label, name: t.name })));
});

router.post('/upload/:slug', upload.single('file'), asyncHandler(async (req, res) => {
  const meta = TABLES[req.params.slug];
  if (!meta) return res.status(400).json({ error: 'unknown table slug' });
  if (!req.file) return res.status(400).json({ error: 'no file uploaded' });

  // parse first sheet, row-1 headers -> array of objects keyed by normalized header.
  // Lean read, same rows: only sheet one is parsed; dense / cellHTML:false change
  // storage, not values (object-mode sheet_to_json drops blank rows either way).
  // cellText stays on: the object keys come from the header cells' formatted text.
  const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: false, cellHTML: false, dense: true, sheets: 0 });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const raw = XLSX.utils.sheet_to_json(ws, { defval: null, raw: true });
  if (!raw.length) return res.status(400).json({ error: 'file has no data rows' });
  const fileRows = raw.map(r => {
    const o = {}; for (const k of Object.keys(r)) o[norm(k)] = r[k]; return o;
  });

  const conn = await sfConnect();
  try {
    await sfExec(conn, `ALTER WAREHOUSE ${COMPUTE_WH} RESUME IF SUSPENDED`).catch(() => {});
    // target columns + types
    const desc = await sfExec(conn, `DESCRIBE TABLE ${meta.name}`);
    const cols = desc.map(d => ({ name: d.name, num: isNumType(d.type) }));
    const colSet = new Set(cols.map(c => c.name));

    // synthesize key column if configured and missing from the file
    if (meta.keyFrom) {
      for (const [key, parts] of Object.entries(meta.keyFrom)) {
        const haveKey = fileRows.some(r => r[key] != null && r[key] !== '');
        if (!haveKey && parts.every(p => colSet.has(p))) {
          for (const r of fileRows) r[key] = parts.map(p => (r[p] == null ? '' : String(r[p]).trim())).join('');
        }
      }
    }

    // only columns that exist in BOTH file and table
    const useCols = cols.filter(c => fileRows.some(r => c.name in r));
    if (!useCols.length) {
      return res.status(400).json({ error: 'no file columns match the target table', tableColumns: [...colSet] });
    }
    const colNames = useCols.map(c => c.name);

    const fmt = (val, isNum) => {
      if (val == null || val === '') return 'NULL';
      if (isNum) { const n = Number(val); return Number.isFinite(n) ? String(n) : 'NULL'; }
      return qStr(val);
    };

    await sfExec(conn, `TRUNCATE TABLE ${meta.name}`);
    const CHUNK = 200; let loaded = 0;
    for (let i = 0; i < fileRows.length; i += CHUNK) {
      const slice = fileRows.slice(i, i + CHUNK);
      const values = slice.map(r => '(' + useCols.map(c => fmt(r[c.name], c.num)).join(',') + ')').join(',');
      await sfExec(conn, `INSERT INTO ${meta.name} (${colNames.join(',')}) VALUES ${values}`);
      loaded += slice.length;
    }
    res.json({ ok: true, table: meta.name, rows: loaded, columnsLoaded: colNames });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  } finally {
    try { conn.destroy(() => {}); } catch (_) {}
  }
}));

router.get('/table/:slug/preview', asyncHandler(async (req, res) => {
  const meta = TABLES[req.params.slug];
  if (!meta) return res.status(400).json({ error: 'unknown table slug' });
  const conn = await sfConnect();
  try {
    const rows = await sfExec(conn, `SELECT * FROM ${meta.name} LIMIT 100`);
    const total = (await sfExec(conn, `SELECT COUNT(*) AS N FROM ${meta.name}`))[0].N;
    const columns = rows.length ? Object.keys(rows[0]) : [];
    res.json({ columns, rows: rows.map(r => columns.map(c => r[c])), total });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  } finally {
    try { conn.destroy(() => {}); } catch (_) {}
  }
}));

// Sample file for a target table: exact headers + up to 10 example rows (so users see the format).
router.get('/table/:slug/sample', asyncHandler(async (req, res) => {
  const meta = TABLES[req.params.slug];
  if (!meta) return res.status(400).json({ error: 'unknown table slug' });
  const conn = await sfConnect();
  try {
    const rows = await sfExec(conn, `SELECT * FROM ${meta.name} LIMIT 10`);
    let cols;
    if (rows.length) {
      cols = Object.keys(rows[0]);
    } else {
      const desc = await sfExec(conn, `DESCRIBE TABLE ${meta.name}`);
      cols = desc.map(d => d.name);
    }
    const aoa = [cols, ...rows.map(r => cols.map(c => r[c]))];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'SAMPLE');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${req.params.slug}_sample.xlsx"`);
    res.send(buf);
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  } finally {
    try { conn.destroy(() => {}); } catch (_) {}
  }
}));

module.exports = router;
