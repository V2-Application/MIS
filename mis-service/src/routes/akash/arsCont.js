'use strict';
/* ============================================================================
   akash/arsCont.js — AKASH SIR MODULE : Contribution % (ARS)
   ----------------------------------------------------------------------------
   The port of the ARS Contribution % module (ars_prod contrib.py + Contrib*Page.jsx).
   Six pages under AKASH SIR MODULE > Planning > Contribution % (ARS):

     /aks/ars-contribution/execute   run a job (presets x grouping column x target)
     /aks/ars-contribution/review    browse / filter / export / drop result tables
     /aks/ars-contribution/report    paginated contribution view + merchant cockpit
     /aks/ars-contribution/presets   time-window presets
     /aks/ars-contribution/mappings  SSN -> preset mappings, active assignment
     /aks/ars-contribution/masters   upload hierarchy / store plan / density masters

   NO ARITHMETIC HERE. Every number comes from ml-engine /aks/ars-cont
   (app/routes/aks_ars_cont.py, algorithm generated from contrib.py), entirely in
   Snowflake V2RETAIL.AKS_ARS_CONT. This file gates, proxies and parses uploads.

   It is NOT the "Contribution %" module (contAnyGrid.js / aks_cont_*): a different
   algorithm with its own tables and permissions. Nothing is shared.

   PATHS mirror ARS's /contrib/* under /api/aks-saleplan/ars-cont, with the REST verbs
   the ported pages use (DELETE / PUT); ml-engine takes POST only, so those are mapped
   here. Mounted on /api/aks-saleplan, already in the gateway allowlist.
   ========================================================================== */

const express = require('express');
const multer = require('multer');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { requireAuth } = require('../../middleware/auth');
const { requirePermission, requireAny } = require('../../middleware/rbac');
const { aksMlPost, aksMlGet, aksMlUrl } = require('./aksMlEngine');
const { getJson } = require('../../utils/mlHttp');
const { xlsxToCsvStream } = require('../../utils/xlsxToCsv');

const router = express.Router();
// Scoped: this router is mounted on the shared /api/aks-saleplan prefix.
router.use('/ars-cont', requireAuth);

// Data endpoints whose answers change with every run and upload: never 304 them
// (an empty 304 body through the gateway reads as "no data" — see contAnyGrid.js).
router.use('/ars-cont', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const actor = req => (req.user && (req.user.username || req.user.email)) || 'system';
const enc = encodeURIComponent;

const P_RUN = requirePermission('aks_arscont_run:manage');
const P_REVIEW = requirePermission('aks_arscont_review:view');
const P_REVIEW_M = requirePermission('aks_arscont_review:manage');
const P_REPORT = requirePermission('aks_arscont_report:view');
const P_REPORT_M = requirePermission('aks_arscont_report:manage');
const P_CONFIG = requirePermission('aks_arscont_config:manage');
const P_MASTER = requirePermission('aks_arscont_master:manage');
// The pickers every page draws (grouping columns, months, presets, MAJ_CATs) disclose
// no figure; any of the module's codes may read them.
const P_ANY = requireAny(['aks_arscont_run:manage', 'aks_arscont_review:view', 'aks_arscont_report:view',
  'aks_arscont_config:manage', 'aks_arscont_master:manage']);

// ml-engine path WITHOUT the /aks prefix (aksMlBase already ends in /aks).
const ml = p => `/ars-cont${p}`;
const qs = req => {
  const s = new URLSearchParams(req.query).toString();
  return s ? `?${s}` : '';
};
const withUser = (p, req) => `${p}${p.includes('?') ? '&' : '?'}user=${enc(actor(req))}`;
const get = (p, opts = {}) => asyncHandler((req, res) => aksMlGet(res, ml(typeof p === 'function' ? p(req) : p),
  { timeoutMs: 180_000, ...opts }));
const post = (p, body, opts = {}) => asyncHandler((req, res) => aksMlPost(res,
  ml(typeof p === 'function' ? p(req) : p), body ? body(req) : req.body, { timeoutMs: 600_000, ...opts }));

// ── config ──────────────────────────────────────────────────────────────────
router.get('/ars-cont/config/grouping-columns', P_ANY, get('/config/grouping-columns'));
router.get('/ars-cont/config/months', P_ANY, get('/config/months'));
router.get('/ars-cont/config/ssn-values', P_ANY, get('/config/ssn-values'));
router.get('/ars-cont/config/majcats', P_ANY, get(req => `/config/majcats${qs(req)}`));
router.get('/ars-cont/config/stock-rule', P_ANY, get('/config/stock-rule'));

// ── presets / mappings / assignments ────────────────────────────────────────
router.get('/ars-cont/presets', P_ANY, get('/presets'));
router.post('/ars-cont/presets', P_CONFIG, post('/presets'));
router.delete('/ars-cont/presets/:name', P_CONFIG, post('/presets/delete', req => ({ name: req.params.name })));
router.put('/ars-cont/presets/reorder', P_CONFIG, post('/presets/reorder'));

router.get('/ars-cont/mappings', P_ANY, get('/mappings'));
router.post('/ars-cont/mappings', P_CONFIG, post('/mappings'));
router.delete('/ars-cont/mappings/:name', P_CONFIG, post('/mappings/delete', req => ({ name: req.params.name })));

router.get('/ars-cont/assignments', P_ANY, get('/assignments'));
router.post('/ars-cont/assignments', P_CONFIG, post('/assignments'));
router.delete('/ars-cont/assignments/:id', P_CONFIG,
  post('/assignments/delete', req => ({ id: Number(req.params.id) })));
router.post('/ars-cont/assignments/clear-active', P_CONFIG, post('/assignments/clear-active', () => ({})));
router.post('/ars-cont/assignments/:id/activate', P_CONFIG,
  post(req => `/assignments/${enc(req.params.id)}/activate`, () => ({})));

// ── execute / jobs ──────────────────────────────────────────────────────────
router.post('/ars-cont/execute', P_RUN, post(req => withUser('/execute', req)));
router.get('/ars-cont/jobs', P_RUN, get('/jobs'));
router.get('/ars-cont/jobs/:id', P_RUN, get(req => `/jobs/${enc(req.params.id)}`));
for (const verb of ['cancel', 'pause', 'resume']) {
  router.post(`/ars-cont/jobs/:id/${verb}`, P_RUN, post(req => `/jobs/${enc(req.params.id)}/${verb}`, () => ({})));
}
router.delete('/ars-cont/jobs/:id', P_RUN, post(req => `/jobs/${enc(req.params.id)}/delete`, () => ({})));
router.get('/ars-cont/jobs/:id/download/:type', P_RUN,
  get(req => `/jobs/${enc(req.params.id)}/download/${enc(req.params.type)}`,
    { timeoutMs: 1_800_000, fallbackName: 'contrib.csv' }));

// ── review ──────────────────────────────────────────────────────────────────
router.get('/ars-cont/review/tables', P_REVIEW, get('/review/tables'));
router.get('/ars-cont/review/preview/:table', P_REVIEW,
  get(req => `/review/preview/${enc(req.params.table)}${qs(req)}`));
router.get('/ars-cont/review/download/:table', P_REVIEW_M,
  get(req => `/review/download/${enc(req.params.table)}`, { timeoutMs: 1_800_000, fallbackName: 'contrib.csv' }));
router.delete('/ars-cont/review/tables/:table', P_REVIEW_M,
  post(req => `/review/tables/${enc(req.params.table)}/delete`, () => ({})));
router.post('/ars-cont/review/export/:table', P_REVIEW_M, post(req => `/review/export/${enc(req.params.table)}`));
router.get('/ars-cont/review/exports', P_REVIEW, get('/review/exports'));
router.get('/ars-cont/review/exports/:id', P_REVIEW, get(req => `/review/exports/${enc(req.params.id)}`));
router.get('/ars-cont/review/exports/:id/download', P_REVIEW_M,
  get(req => `/review/exports/${enc(req.params.id)}/download`, { timeoutMs: 1_800_000, fallbackName: 'export.zip' }));
router.post('/ars-cont/review/exports/:id/cancel', P_REVIEW_M,
  post(req => `/review/exports/${enc(req.params.id)}/cancel`, () => ({})));
router.delete('/ars-cont/review/exports/:id', P_REVIEW_M,
  post(req => `/review/exports/${enc(req.params.id)}/delete`, () => ({})));

// ── report ──────────────────────────────────────────────────────────────────
router.get('/ars-cont/report/tables', P_REPORT, get('/report/tables'));
router.get('/ars-cont/report/majcats', P_REPORT, get(req => `/report/majcats${qs(req)}`));
router.get('/ars-cont/report/cockpit', P_REPORT, get(req => `/report/cockpit${qs(req)}`));
router.post('/ars-cont/report/cockpit/save', P_REPORT_M, post(req => withUser('/report/cockpit/save', req)));
router.get('/ars-cont/report/page', P_REPORT, get(req => `/report/page${qs(req)}`));

// ── masters (planner uploads) ───────────────────────────────────────────────
router.get('/ars-cont/masters', P_MASTER, get('/masters'));
router.get('/ars-cont/masters/:table/columns', P_MASTER, get(req => `/masters/${enc(req.params.table)}/columns`));
router.get('/ars-cont/masters/:table/export', P_MASTER,
  get(req => `/masters/${enc(req.params.table)}/export`, { timeoutMs: 600_000, fallbackName: 'master.csv' }));

const upload = multer({ dest: os.tmpdir(), limits: { fileSize: 100 * 1024 * 1024 } });

function splitCsvLine(line) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

/** .csv / .xlsx / .xlsb -> array of arrays (same readers as contAnyGrid.js). */
async function readRows(file) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (ext === '.csv') {
    return fs.readFileSync(file.path, 'utf8').replace(/^﻿/, '')
      .split(/\r?\n/).filter(l => l.length).map(splitCsvLine);
  }
  if (ext === '.xlsx') {
    // Streamed: XLSX.read returns an EMPTY sheet, without error, past ~512 MB of XML.
    const out = path.join(os.tmpdir(), `arscont_${crypto.randomUUID()}.csv`);
    try {
      await xlsxToCsvStream(file.path, out, { dp: 6 });
      return fs.readFileSync(out, 'utf8').split(/\r?\n/).filter(l => l.length).map(splitCsvLine);
    } finally {
      try { fs.unlinkSync(out); } catch { /* best effort */ }
    }
  }
  if (ext === '.xlsb' || ext === '.xls') {
    const XLSX = require('xlsx');
    const wb = XLSX.read(fs.readFileSync(file.path), { type: 'buffer', cellDates: false, sheets: 0 });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    if (!sheet) throw new Error('The workbook has no readable sheet.');
    return XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null });
  }
  throw new Error(`Unsupported file type '${ext}'. Use .xlsx, .xlsb or .csv.`);
}

const norm = h => String(h == null ? '' : h).trim().toUpperCase().replace(/[\s-]+/g, '_');

/* The whole file goes to ml-engine in ONE request. The largest master (the vendor
   hierarchy) is ~16k rows, and ml-engine validates the file as a whole — a duplicate
   key split across two chunks would otherwise slip through, and a refused second
   chunk would leave the first one written. */
router.post('/ars-cont/masters/:table/upload', P_MASTER, upload.single('file'), asyncHandler(async (req, res) => {
  const table = String(req.params.table || '').toUpperCase();
  const mode = ['delete', 'replace'].includes(req.body.mode) ? req.body.mode : 'upsert';
  if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded.' });
  try {
    // getJson resolves { ok, status, json() } — the spec is the body's `data`.
    const specRes = await getJson(aksMlUrl(ml(`/masters/${enc(table)}/columns`)));
    const spec = specRes.ok ? (specRes.json() || {}).data : null;
    if (!spec || !spec.columns) return res.status(400).json({ success: false, message: `Unknown master '${table}'.` });
    // Match columns picked on the page (comma list); none = the table's own key.
    const picked = String(req.body.keys || '').split(',').map(norm).filter(Boolean);
    const keys = picked.length ? [...new Set(picked)] : spec.keys;
    const badKeys = keys.filter(k => !spec.columns.includes(k));
    if (badKeys.length) return res.status(400).json({ success: false, message: `Key column(s) not in ${table}: ${badKeys.join(', ')}.` });

    const rows = await readRows(req.file);
    if (!rows.length) return res.status(400).json({ success: false, message: 'The file is empty.' });
    // Header = the first of the first 30 rows that names every key column.
    let hdr = -1;
    for (let r = 0; r < Math.min(30, rows.length) && hdr < 0; r++) {
      const names = (rows[r] || []).map(norm);
      if (keys.every(k => names.includes(k))) hdr = r;
    }
    if (hdr < 0) {
      return res.status(400).json({ success: false,
        message: `No header row found in the first 30 rows. It must name the key column(s): ${keys.join(', ')}.`,
        sawFirstRow: (rows[0] || []).slice(0, 25) });
    }
    // EVERY named column goes through, so a misspelt header (MERCHINPUT) is refused by
    // ml-engine instead of being dropped here — dropping it would report success while the
    // real MERCH_INPUT column stayed unchanged. Only UPLOAD_DATETIME is ours to stamp.
    const header = rows[hdr].map(norm);
    const keep = header.map((h, i) => (h && h !== 'UPLOAD_DATETIME' ? i : -1)).filter(i => i >= 0);
    const body = rows.slice(hdr + 1)
      .filter(r => (r || []).some(v => v !== null && v !== ''))
      .map(r => Object.fromEntries(keep.map(i => [header[i], r[i] === undefined ? null : r[i]])));
    // aksMlPost forwards ml-engine's status and body (422 lists the refused rows).
    return aksMlPost(res, ml(`/masters/${enc(table)}/upload`), { mode, keys: picked.length ? keys : [], rows: body }, { timeoutMs: 900_000 });
  } finally {
    try { fs.unlinkSync(req.file.path); } catch { /* best effort */ }
  }
}));

module.exports = router;
