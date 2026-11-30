'use strict';
/* ============================================================================
   akash/contAnyGrid.js — AKASH SIR MODULE : Contribution % at any grid level
   ----------------------------------------------------------------------------
   The Snowflake port of V-0018 ST_MAJ_CAT_SZ_CONT% (07-SEP-2026)-MENS,LADIES&GM.xlsb.
   Four pages sit behind this router:

     /aks/contribution/upload     the three masters, one dynamic uploader
     /aks/contribution/execute    run the algorithm at a chosen grid level
     /aks/contribution/grid       hierarchy + REF-1..REF-7 + the algo columns
     /aks/contribution/info       the column-by-column algorithm document

   WHAT IS HERE AND WHAT IS NOT.
   Every number is produced by ml-engine/app/routes/aks_cont_any_grid.py, entirely
   inside Snowflake. This file carries NO arithmetic: a second copy of "what a
   contribution is" living in Node is precisely the drift it refuses to start.

   What it DOES own is the PARSE, and that is deliberate. The streaming xlsx reader
   (utils/xlsxToCsv) and the header-alias matching live on this side because this is
   where every other uploader in the app already reads a workbook, and because
   ml-engine's venv has no xlsx reader and must not grow one
   (feedback_never_pip_into_mlengine_venv). So: Node parses and maps headers,
   ml-engine types, validates and writes.

   THE ALIASES COME FROM ml-engine, NOT FROM HERE.
   `GET /cont-spec` returns the upload spec — fields, aliases, required flags, rules —
   and both this parser and the React page render from it. One definition of "what
   counts as a MAJ_CAT column". The alternative, a list of spellings in the parser and
   another in the UI, is how a file gets accepted by the uploader and then read as
   empty by the engine (ref_aks_cont_folder_sublevel records that exact bug costing
   1.9M rows).

   MOUNTED ON /api/aks-saleplan, an EXISTING prefix that is already in the
   api-gateway allowlist — so no gateway change is needed (ref_api_gateway_proxy).
   Own file rather than a corner of salePlan.js, which asserts EXPECTED_ENDPOINTS at
   require() time to track the MSSQL port; this module is mirror-only and has no
   MSSQL twin to track.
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
const { postJson } = require('../../utils/mlHttp');
const { xlsxToCsvStream } = require('../../utils/xlsxToCsv');

const router = express.Router();
router.use(requireAuth);

/* NO CONDITIONAL CACHING ON THIS MODULE.

   Express puts a weak ETag on every res.json(). The browser then sends
   If-None-Match, express answers 304 with a ZERO-BYTE body, and by the time that has
   crossed the Vite proxy and the API gateway the browser has no cache entry left to
   substitute — axios receives an empty body and `data.windows` is undefined. The
   Execute page rendered "Reference windows - 0 blocks" with no error, because as far
   as it could tell the call had succeeded and the module had no windows.

   MEASURED: GET /cont-params with If-None-Match -> 304, Content-Length 0, and no
   Cache-Control header at all.

   These are data endpoints whose answers change whenever a master is uploaded or a
   run finishes, so there is nothing here worth revalidating. no-store, and the class
   of bug goes away rather than being worked around in each page. */
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const actor = req => (req.user && (req.user.username || req.user.email)) || 'system';

const P_UPLOAD = requirePermission('aks_cont_upload:manage');
const P_RUN = requirePermission('aks_cont_run:manage');
const P_GRID = requirePermission('aks_cont_grid:view');
const P_INFO = requirePermission('aks_cont_info:view');

/* The two endpoints EVERY page needs before it can draw anything: the list of grid
   levels, and the masters' load status. They are gated on holding ANY of the four,
   not on one of them.
   Gating /cont-levels on aks_cont_grid:view would 403 the level picker on the Upload
   and Execute pages for a user who legitimately holds only the upload or run right —
   their own page would come up with an empty dropdown and no explanation. Neither
   endpoint discloses a plan figure: one is a static list of eight dimension names,
   the other is row counts and load timestamps for the three masters. */
const P_ANY = requireAny(['aks_cont_grid:view', 'aks_cont_run:manage',
  'aks_cont_upload:manage', 'aks_cont_info:view']);

/* Path on ml-engine, WITHOUT the /aks prefix.
   aksMlBase() already ends in '/aks' (and assertAks refuses anything that does not),
   so a path written '/aks/cont-grid/...' here assembles as
   http://localhost:8188/aks/aks/cont-grid/... and FastAPI answers 404 {"detail":"Not Found"}
   — which reaches the page as "Not Found" and reads like a missing route rather than a
   doubled prefix. Every sibling router does the same thing: subLevelPlan.js uses
   `/${pfx}${p}`, never `/aks/${pfx}${p}`. */
const ml = p => `/cont-grid${p}`;

/* 300 MB. The two real masters are small (the min-contribution sheet is ~6,300 rows
   and the store-group list is ~330), but the OPTIONAL reference override is at the
   full store x category x value grain and a planner may well hand over a whole
   quarter of it. Memory storage would hold that as a Buffer; disk storage does not,
   which is why .xlsx goes through the streaming reader below. */
const upload = multer({ dest: os.tmpdir(), limits: { fileSize: 300 * 1024 * 1024 } });

/* Rows per POST to ml-engine. 20k x ~12 columns is a few MB of JSON — comfortably
   under any body limit, and small enough that a failure names a chunk rather than
   losing an hour's parse. */
const CHUNK = 20_000;

// ── selection, documentation, masters status ────────────────────────────────
router.get('/cont-levels', P_ANY, asyncHandler((req, res) =>
  aksMlGet(res, ml('/levels'), { timeoutMs: 60_000 })));

router.get('/cont-params', P_ANY, asyncHandler((req, res) =>
  aksMlGet(res, ml(`/params${req.query.level ? `?level=${encodeURIComponent(req.query.level)}` : ''}`),
    { timeoutMs: 180_000 })));

router.get('/cont-spec', P_UPLOAD, asyncHandler((req, res) =>
  aksMlGet(res, ml('/upload-specs'), { timeoutMs: 60_000 })));

/* The grid's three-level header AND the Info page's contents, from one endpoint —
   they are the same catalogue and must not be allowed to disagree. Behind the GRID
   permission because that is who needs the header; the INFO page uses /cont-algorithm. */
router.get('/cont-columns', P_GRID, asyncHandler((req, res) => {
  const qs = new URLSearchParams();
  for (const k of ['level', 'grain', 'runId']) if (req.query[k]) qs.set(k, req.query[k]);
  return aksMlGet(res, ml(`/columns?${qs}`), { timeoutMs: 60_000 });
}));

router.get('/cont-algorithm', P_INFO, asyncHandler((req, res) =>
  aksMlGet(res, ml(`/algorithm?level=${encodeURIComponent(req.query.level || 'sz')}`),
    { timeoutMs: 60_000 })));

/* Getting a master back OUT. Two different questions:
     /cont-master-template  the correct shape, empty — for a master not yet loaded
     /cont-master-export    what is loaded right now, editable and re-uploadable
   Both emit the CANONICAL column names, so a file that came out of here goes back in
   without touching the alias list. Behind the UPLOAD permission, not the grid one:
   they are the upload page's own controls, and the export is the uploaded master
   rather than any plan figure. */
router.get('/cont-master-template', P_UPLOAD, asyncHandler((req, res) => {
  const qs = new URLSearchParams();
  qs.set('target', req.query.target || '');
  // `level` matters: the sample rows for a per-level master are real (category, value)
  // pairs for THAT level, so Size and Colour produce genuinely different files.
  if (req.query.level) qs.set('level', req.query.level);
  if (req.query.rows !== undefined) qs.set('rows', req.query.rows);
  return aksMlGet(res, ml(`/master-template?${qs}`),
    { timeoutMs: 120_000, fallbackName: 'template.csv' });
}));

/* A long budget: the reference override is at full store x category x value grain, so
   this streams rather than buffers (aksMlGet -> forward preserves the stream). */
router.get('/cont-master-export', P_UPLOAD, asyncHandler((req, res) => {
  const qs = new URLSearchParams();
  qs.set('target', req.query.target || '');
  if (req.query.level) qs.set('level', req.query.level);
  return aksMlGet(res, ml(`/master-export?${qs}`),
    { timeoutMs: 1_800_000, fallbackName: 'master.csv' });
}));

router.get('/cont-filter-options', P_GRID, asyncHandler((req, res) =>
  aksMlGet(res, ml(`/filter-options?level=${encodeURIComponent(req.query.level || 'sz')}`),
    { timeoutMs: 180_000 })));

// ── run ─────────────────────────────────────────────────────────────────────
/* Preview is a real Snowflake count over the whole universe and can take a minute on
   a wide level; Execute returns a job id immediately (ml-engine runs it on a thread),
   so only the reads need long budgets. timeoutMs is a TOTAL-ELAPSED budget — see
   utils/mlHttp for why node:http and not fetch. */
router.post('/cont-preview', P_RUN, asyncHandler((req, res) =>
  aksMlPost(res, ml('/preview'), req.body || {}, { timeoutMs: 600_000 })));

router.post('/cont-execute', P_RUN, asyncHandler((req, res) =>
  aksMlPost(res, ml('/execute'), { ...(req.body || {}), createdBy: actor(req) },
    { timeoutMs: 900_000 })));

router.get('/cont-execute-status/:id', P_RUN, asyncHandler((req, res) =>
  aksMlGet(res, ml(`/execute-status/${encodeURIComponent(req.params.id)}`),
    { timeoutMs: 30_000 })));

router.get('/cont-runs', P_GRID, asyncHandler((req, res) =>
  aksMlGet(res, ml(`/runs?limit=${encodeURIComponent(req.query.limit || 30)}`),
    { timeoutMs: 120_000 })));

// ── the grid ────────────────────────────────────────────────────────────────
router.post('/cont-result', P_GRID, asyncHandler((req, res) =>
  aksMlPost(res, ml('/result'), req.body || {}, { timeoutMs: 300_000 })));

router.post('/cont-export', P_GRID, asyncHandler((req, res) =>
  aksMlPost(res, ml('/result-export'), req.body || {},
    { timeoutMs: 1_800_000, fallbackName: 'contribution-grid.csv' })));

// ═══════════════════════════════════════════════════════════════════════════
// UPLOAD
// ═══════════════════════════════════════════════════════════════════════════
/** GET + parse JSON from ml-engine, for the one place the answer is needed
 *  in-process rather than piped to the client. node:http, not fetch, for the same
 *  reason utils/mlHttp exists — undici's 300 s headersTimeout is not raisable. */
function getJson(url) {
  return new Promise((resolve, reject) => {
    require('node:http').get(url, r => {
      let b = '';
      r.on('data', c => { b += c; });
      r.on('end', () => {
        let j = null;
        try { j = JSON.parse(b); } catch { /* handled below */ }
        // A 404 from FastAPI is still valid JSON ({"detail":"Not Found"}), so the
        // STATUS has to be checked. Without this a bad path resolves to an object
        // with no `specs`, and the caller reports "Unknown upload target" — which
        // blames the file instead of the URL.
        if (r.statusCode < 200 || r.statusCode >= 300) {
          return reject(new Error(`ml-engine returned ${r.statusCode} from ${url}`
            + (j && j.detail ? `: ${j.detail}` : '')));
        }
        if (!j) return reject(new Error(`ml-engine returned non-JSON from ${url}: ${b.slice(0, 200)}`));
        return resolve(j);
      });
    }).on('error', reject);
  });
}

function normHeader(h) {
  return String(h == null ? '' : h).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** Normalised alias -> target column, built from the spec ml-engine served. */
function aliasIndex(spec) {
  const out = new Map();
  for (const f of spec.fields || []) {
    out.set(normHeader(f.col), f.col);
    for (const a of f.aliases || []) out.set(normHeader(a), f.col);
  }
  return out;
}

/**
 * Find the header row and map its cells onto spec columns.
 *
 * WHY THE HEADER IS SEARCHED FOR RATHER THAN ASSUMED TO BE ROW 1.
 * None of the real workbooks put it there. 'MIN SZ CONT%' has its header on row 2
 * with data from row 4; the ST/NAT sheets carry a whole title block above theirs.
 * Assuming row 1 reads a title as the header, matches nothing, and reports a valid
 * file as having no recognised columns. So the first `scan` rows are tried and the
 * one matching the most REQUIRED columns wins — ties going to the earlier row.
 */
function findHeader(rows, spec, scan = 30) {
  const idx = aliasIndex(spec);
  const required = (spec.fields || []).filter(f => f.required).map(f => f.col);
  let best = null;
  for (let r = 0; r < Math.min(scan, rows.length); r++) {
    const map = {};
    (rows[r] || []).forEach((cell, c) => {
      const t = idx.get(normHeader(cell));
      if (t && map[t] === undefined) map[t] = c;
    });
    const hits = required.filter(c => map[c] !== undefined).length;
    if (hits && (!best || hits > best.hits)) best = { row: r, map, hits };
    if (best && best.hits === required.length) break;
  }
  return best;
}

/** .csv / .xlsb / .xlsx -> array-of-arrays. */
async function readRows(file) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (ext === '.csv') {
    return fs.readFileSync(file.path, 'utf8')
      .split(/\r?\n/).filter(l => l.length)
      .map(splitCsvLine);
  }
  if (ext === '.xlsx') {
    /* STREAMED, NOT XLSX.read. A worksheet past Node's ~512 MB max string length
       makes XLSX.read return an EMPTY sheet with NO error — a valid file that reads
       as "no rows found". That bug cost a 970k-row upload once already; see
       ref_st_cont_seg_stacked_file. The streaming reader walks the XML instead. */
    const out = path.join(os.tmpdir(), `cont_${crypto.randomUUID()}.csv`);
    try {
      await xlsxToCsvStream(file.path, out, { dp: 6 });
      return fs.readFileSync(out, 'utf8').split(/\r?\n/).filter(l => l.length).map(splitCsvLine);
    } finally {
      try { fs.unlinkSync(out); } catch { /* best effort */ }
    }
  }
  /* .xlsb is BIFF12 — binary, so the XML streamer cannot open it and XLSX.read is
     the only reader we have. Acceptable here and nowhere else: the masters this
     module takes are thousands of rows, not millions. A .xlsb reference override at
     full grain should be saved as .xlsx first, and the error below says so. */
  const XLSX = require('xlsx');
  /* Lean read, same rows: only sheet one (the only sheet read) is parsed - a
     multi-sheet .xlsb measured 20 s -> 1.4 s - and no formatted text or HTML is
     built: sheet_to_json below reads raw values only, and with cellDates:false
     cellText only ever fills .w. Not dense: blank rows are kept below, and dense
     returns them as [] instead of a row of nulls. */
  const wb = XLSX.read(fs.readFileSync(file.path), { type: 'buffer', cellDates: false, cellText: false, cellHTML: false, sheets: 0 });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  if (!sheet) throw new Error('The workbook has no readable sheet.');
  return XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null });
}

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

router.post('/cont-upload', P_UPLOAD, upload.single('file'), asyncHandler(async (req, res) => {
  const target = String(req.body.target || '').trim();
  const level = String(req.body.level || '').trim().toLowerCase();
  const mode = req.body.mode === 'merge' ? 'merge' : 'replace';
  if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

  try {
    // aksMlGet pipes straight into an express response; here the spec is needed
    // IN-PROCESS to drive the parse, so it is fetched directly. Same URL, same
    // assertions (aksMlUrl calls assertAks) — only the sink differs.
    const all = await getJson(aksMlUrl(ml('/upload-specs'))).then(j => j.specs);
    const spec = (all || []).find(s => s.key === target);
    if (!spec) return res.status(400).json({ error: `Unknown upload target '${target}'.` });
    if (spec.perLevel && !level) {
      return res.status(400).json({ error: `${spec.title} is stored per grid level — pick one.` });
    }

    const rows = await readRows(req.file);
    if (!rows.length) return res.status(400).json({ error: 'The file is empty.' });

    const found = findHeader(rows, spec);
    if (!found) {
      const want = (spec.fields || []).filter(f => f.required).map(f => f.col).join(', ');
      return res.status(400).json({
        error: `No header row found in the first 30 rows. Expected at least: ${want}.`,
        sawFirstRow: (rows[0] || []).slice(0, 25),
      });
    }

    const cols = Object.keys(found.map);
    const missing = (spec.fields || [])
      .filter(f => f.required && found.map[f.col] === undefined).map(f => f.col);
    if (missing.length) {
      return res.status(400).json({
        error: `Missing required column(s): ${missing.join(', ')}.`,
        matched: cols, headerRow: found.row + 1,
      });
    }

    const body = rows.slice(found.row + 1)
      .map(r => cols.map(c => (r[found.map[c]] === undefined ? null : r[found.map[c]])))
      .filter(r => r.some(v => v !== null && v !== ''));

    /* MASTERS-ONLY VALIDATION (user, 2026-10-26). Every MAJ_CAT must be in the Product
       Master and every ST_CD in the Store Master, checked over the WHOLE file before
       the first chunk is written -- a file is loaded entirely or not at all. */
    const distinct = (col) => {
      const i = cols.indexOf(col);
      if (i < 0) return [];
      return [...new Set(body.map(r => String(r[i] ?? '').trim().toUpperCase()).filter(Boolean))];
    };
    const vr = await postJson(aksMlUrl(ml('/upload-validate')),
      { majCat: distinct('MAJ_CAT'), stCd: distinct('ST_CD') }, { totalMs: 120_000 });
    let bad;
    try { bad = vr.json(); } catch { bad = null; }
    if (!vr.ok || !bad) {
      return res.status(502).json({ error: (bad && (bad.detail || bad.error))
        || `Could not validate the file against the masters (ml-engine ${vr.status}).` });
    }
    if ((bad.majCat || []).length || (bad.stCd || []).length) {
      const parts = [];
      if (bad.majCat.length) parts.push(`${bad.majCat.length} major categor${bad.majCat.length === 1 ? 'y is' : 'ies are'} not in the Product Master`);
      if (bad.stCd.length) parts.push(`${bad.stCd.length} store${bad.stCd.length === 1 ? ' is' : 's are'} not in the Store Master`);
      return res.status(400).json({
        error: `Validation failed — nothing was loaded: ${parts.join(' and ')}. `
          + 'Correct the file, or add them to the master first.',
        unknownMajCat: bad.majCat, unknownStCd: bad.stCd,
        matched: cols, headerRow: found.row + 1,
      });
    }

    /* One chunk to ml-engine. postJson resolves the RESPONSE ({ok, status, json()}),
       not the body — reading `.accepted` straight off it yields undefined, every
       total stays 0, and the page reports a successful upload of nothing. A non-2xx
       is raised here rather than summed, so a chunk that failed halfway through a
       6,000-row master cannot be reported as a clean load. */
    const sendChunk = async (chunk, isFirst, totalMs) => {
      const r = await postJson(aksMlUrl(ml('/upload-rows')), {
        target, level, columns: cols, rows: chunk, mode, first: isFirst,
        srcFile: req.file.originalname, uploadedBy: actor(req),
      }, { totalMs });
      let out;
      try { out = r.json(); } catch { out = null; }
      if (!r.ok) {
        throw new Error((out && (out.detail || out.error))
          || `ml-engine returned ${r.status} for /upload-rows`);
      }
      return out || {};
    };

    let first = true;
    const totals = { accepted: 0, offered: 0, skipped: 0, written: 0, tableRows: 0 };
    for (let i = 0; i < body.length; i += CHUNK) {
      const out = await sendChunk(body.slice(i, i + CHUNK), first, 900_000);
      totals.accepted += out.accepted || 0;
      totals.offered += out.offered || 0;
      totals.skipped += out.skipped || 0;
      totals.written += out.written || 0;
      totals.tableRows = out.tableRows || totals.tableRows;
      first = false;
    }
    // An EMPTY body still has to reach ml-engine once, or a 'replace' upload of an
    // empty file quietly does nothing instead of clearing the level — and the user
    // sees a success toast for an unchanged table.
    if (!body.length) {
      totals.tableRows = (await sendChunk([], true, 120_000)).tableRows || 0;
    }

    return res.json({
      ok: true, target, level: level || null, mode,
      file: req.file.originalname,
      headerRow: found.row + 1,
      matched: cols,
      ignored: (rows[found.row] || [])
        .map((h, i) => ({ header: h, col: i }))
        .filter(x => x.header != null && String(x.header).trim() !== ''
          && !Object.values(found.map).includes(x.col))
        .map(x => String(x.header).trim())
        .slice(0, 60),
      ...totals,
    });
  } finally {
    try { fs.unlinkSync(req.file.path); } catch { /* best effort */ }
  }
}));

module.exports = router;
