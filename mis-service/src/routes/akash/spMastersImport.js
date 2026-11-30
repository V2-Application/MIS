'use strict';
/* ============================================================================
   akash/spMastersImport.js — the five SP Masters IMPORT panels, on the mirror
   ----------------------------------------------------------------------------
   WHAT WAS MISSING. SP Masters has five bespoke importers on top of the four
   generic table uploads:

     National Model   ml-engine /nat-model/import        -> dbo.SPACE_PLAN_NAT_MODEL
     GM Min/Max       ml-engine /gm-min-max/import       -> dbo.SPACE_PLAN_GM_MIN_MAX_MONTH
     BGT Data         ml-engine /bgt-data/load (async)   -> dbo.SALE_BGT_DATA
     ST-MAJ CAT FIX   ml-engine /st-majcat-fix/import    -> dbo.SPACE_PLAN_ST_MAJCAT_FIX
     Floor Layout     Node  /saleplan/st-flr-subdivision-month -> dbo.ST_FLR_SUBDIVISION

   Each parses a bespoke planner workbook (multi-row headers, an F.Y band above
   the header, one column per month) and every one of them writes SQL Server.
   On the Snowflake page three were hidden and two were rendered anyway — those
   two looked native and quietly wrote SQL Server DEMANFORCASTING. All five are
   served from here instead.

   THE WRITE PATH: SQL SERVER FIRST, THEN PROMOTE. Not a Snowflake-native
   rewrite. The file still goes to the SAME importer, so there is exactly one
   copy of every parser and the two variants cannot produce different numbers
   from one workbook. Once it succeeds, the table it touched is re-copied
   dbo -> Bronze -> Silver with scripts/aks_load_dbo.js `loadOne`, which is the
   same function the migration uses and which applies the registry's own mode
   (REPLACE_ALL / REPLACE_SCOPE) and assertions.

   CONSEQUENCE, STATED PLAINLY: this needs SQL Server reachable. On a
   Snowflake-only deployment these five panels cannot work, and the failure is
   reported rather than swallowed.

   PARTIAL SUCCESS IS REAL AND IS REPORTED. The import and the mirror are two
   steps against two databases and there is no transaction across them. If the
   import succeeds and the promote then fails, SQL Server HAS the new data and
   Snowflake does not — the response says exactly that (HTTP 207) instead of a
   green tick, because a silent half-write is how the two drift.

   THE COPY IS WHOLE-TABLE. `loadOne` truncates Bronze and re-copies the source
   table, so the cost is the size of the table, not of the file: SALE_BGT_DATA
   is ~2.6 M rows and SPACE_PLAN_ST_MAJCAT_FIX unpivots to ~4.1 M. That is the
   price of converging on dbo exactly, and it is why these routes carry long
   timeouts and log their duration.
   ------------------------------------------------------------------------- */

const express = require('express');
const multer = require('multer');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');

const { requireAuth } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const { loadOne } = require('../../../../scripts/aks_load_dbo');

const router = express.Router();

/* ── THIS ROUTER HAS TO AUTHENTICATE ITSELF ─────────────────────────────────
   It is mounted on its OWN app-level path — app.use('/api/aks-spaceplan/sp-import',
   …) in index.js, ahead of the general '/api/aks-spaceplan' router so these five
   paths stay out of reach of that router's '/:master' pattern. That ordering is
   right and is kept; the consequence is that a request here NEVER passes through
   aksSpacePlanRoutes, and therefore never through ITS router.use(requireAuth).

   Without this line, requirePermission below runs with req.user undefined and
   answers 401 {"error":"Authentication required"} — rbac.js:9 — on EVERY request,
   with a perfectly valid token attached. MEASURED 23-Sep-2026 through the
   gateway with an admin token: /sp-import/national-model/periods answered 401
   while /sp-masters-status, one path along on the authenticated router, answered
   200. Every importer on SP Masters was unreachable, and the message points at
   the browser's session, which is the one place the fault was not.

   THIS IS THE MOUNT-ORDER TRAP FROM THE OTHER DIRECTION. articlePlanExportFile.js,
   spacePlanExportFile.js and natModelRunExportFile.js all exist because a router
   with requireAuth swallowed a request that had to reach it WITHOUT auth. Here a
   router without requireAuth took requests that had to be authenticated. Same
   cause — a second router on a path whose auth lives in the first — so the rule
   is: a router mounted on its own path owns its own auth, both ways. */
router.use(requireAuth);

const ML = () => process.env.ML_ENGINE_URL || 'http://localhost:8188';

/* ml-engine importers take a PATH, not a body — they re-open the workbook with
   openpyxl/pandas. So these routes must spool to disk, unlike the generic
   Snowflake uploads which parse in Node from memory. Same tmp dir the live
   upload router uses by default. */
const diskUpload = multer({ dest: path.join(os.tmpdir(), 'aks-sp-import') });
/* Floor Layout is parsed by Node, from the buffer, so it takes the other one. */
const memUpload = multer({ storage: multer.memoryStorage() });

const PERM = 'aks_sp_masters:view';

const FY_MONTHS = ['APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC', 'JAN', 'FEB', 'MAR'];

/* ── ml-engine call ─────────────────────────────────────────────────────────
   Read as TEXT then parse: a FastAPI 500 has a plain-text body, and .json() on
   that throws here and reaches the browser as an unreadable parse error. Copied
   deliberately from the live routes — same failure, same message. */
async function callMl(mlPath, body, label, timeoutMs = 30 * 60 * 1000) {
  const res = await fetch(`${ML()}${mlPath}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = await res.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch (_) { data = null; }
  if (!data) {
    const e = new Error(`Import engine returned a non-JSON response (HTTP ${res.status}): `
                      + `${raw.slice(0, 300) || '(empty body)'}`);
    e.status = 502;
    throw e;
  }
  if (!res.ok || data.ok === false) {
    const e = new Error(data.detail || data.error || `${label} failed`);
    e.status = res.ok ? 422 : 500;
    throw e;
  }
  return data;
}

async function getJson(mlPath, fallback, timeoutMs = 120_000) {
  try {
    const res = await fetch(`${ML()}${mlPath}`, { signal: AbortSignal.timeout(timeoutMs) });
    const raw = await res.text();
    return (raw ? JSON.parse(raw) : null) || fallback;
  } catch (e) {
    return { ...fallback, error: String(e.message || e) };
  }
}

/* ── dbo -> Bronze -> Silver, for the one table the import touched ───────────
   `fy: null` on purpose: it means "no FY filter", so the whole source table is
   copied. An upload may span financial years, and the registry modes converge
   on the full dbo content anyway — passing a guessed FY would copy a slice and
   the promote would then look like data loss.

   Never throws. The caller has ALREADY written SQL Server and must report that
   truthfully; a mirror failure downgrades the response, it does not erase the
   import that happened. */
async function mirror(logical, operator) {
  const runId = randomUUID().replace(/-/g, '').slice(0, 32);
  const t0 = Date.now();
  try {
    const r = await loadOne(runId, logical, {
      fy: null,
      truncateBronze: true,   // the migration's default: Bronze is a staging copy, not history
      purgeOrphans: true,     // a MERGE alone cannot make Silver EQUAL dbo
      keyCheck: false,        // the promote asserts the key; a second pre-flight doubles the cost
      forceDirect: false,
    });
    if (r && r.skipped) {
      return { ok: false, skipped: r.skipped, runId, ms: Date.now() - t0,
               message: `Snowflake not updated: ${r.skipped}` };
    }
    return { ok: true, runId, ms: Date.now() - t0, ...r };
  } catch (err) {
    console.error(`[aks-sp/import] mirror ${logical} FAILED: ${err.message}`);
    return { ok: false, runId, ms: Date.now() - t0, error: err.message };
  }
}

/** The response shape every importer here returns. 207 = SQL Server yes, Snowflake no. */
function reply(res, data, mirrored) {
  if (mirrored.ok) return res.json({ ...data, aks: mirrored });
  return res.status(207).json({
    ...data,
    aks: mirrored,
    warning: 'Imported into SQL Server, but the Snowflake mirror was NOT updated: '
           + `${mirrored.error || mirrored.skipped}. The Snowflake page will keep showing the `
           + 'previous data until this is re-run or the table is promoted.',
  });
}

const rm = (p) => { if (p) fs.unlink(p, () => {}); };
const who = (req) => (req.user && req.user.username) || 'system';

/* ══ 1. NATIONAL MODEL → dbo.SPACE_PLAN_NAT_MODEL ══════════════════════════ */
router.post('/national-model', requirePermission(PERM), diskUpload.single('file'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    // Same period/month derivation as upload.js:6647 — the engine stores PERIOD = the
    // month, so a quarter can arrive as two files without the second wiping the first.
    const months = [...new Set(String(req.body.months || '').toUpperCase().split(/[^A-Z]+/)
      .map(m => m.slice(0, 3)).filter(m => FY_MONTHS.includes(m)))];
    let period = String(req.body.period || '').toUpperCase()
      .replace(/[^A-Z0-9 \-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 30);
    if (!period && !months.length) {
      const base = (req.file.originalname || '').replace(/\.[^.]+$/, '');
      period = base.toUpperCase().replace(/[^A-Z0-9 \-]/g, ' ')
        .replace(/\s+/g, ' ').trim().slice(0, 30) || 'DEFAULT';
    }
    try {
      const data = await callMl('/nat-model/import',
        { file_path: req.file.path, period, months }, 'National Model import');
      rm(req.file.path);
      return reply(res, data, await mirror('SPACE_PLAN_NAT_MODEL', who(req)));
    } catch (err) {
      rm(req.file.path);
      return res.status(err.status || 500).json({ error: err.message });
    }
  });

router.get('/national-model/periods', requirePermission(PERM), async (_req, res) => {
  res.json(await getJson('/nat-model/periods', { ok: false, periods: [] }));
});

/* ══ 2. GM MIN/MAX → dbo.SPACE_PLAN_GM_MIN_MAX_MONTH ═══════════════════════ */
router.post('/gm-min-max', requirePermission(PERM), diskUpload.single('file'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    try {
      const data = await callMl('/gm-min-max/import',
        { file_path: req.file.path }, 'GM MIN/MAX import');
      rm(req.file.path);
      return reply(res, data, await mirror('SPACE_PLAN_GM_MIN_MAX_MONTH', who(req)));
    } catch (err) {
      rm(req.file.path);
      return res.status(err.status || 500).json({ error: err.message });
    }
  });

router.get('/gm-min-max/months', requirePermission(PERM), async (_req, res) => {
  res.json(await getJson('/gm-min-max/months', { ok: false, months: [] }));
});

/* ══ 3. ST-MAJ CAT FIX → dbo.SPACE_PLAN_ST_MAJCAT_FIX ══════════════════════ */
router.post('/st-majcat-fix', requirePermission(PERM), diskUpload.single('file'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    try {
      const data = await callMl('/st-majcat-fix/import',
        { file_path: req.file.path }, 'ST-MAJ CAT FIX import');
      rm(req.file.path);
      return reply(res, data, await mirror('SPACE_PLAN_ST_MAJCAT_FIX', who(req)));
    } catch (err) {
      rm(req.file.path);
      return res.status(err.status || 500).json({ error: err.message });
    }
  });

router.get('/st-majcat-fix/months', requirePermission(PERM), async (_req, res) => {
  res.json(await getJson('/st-majcat-fix/months', { ok: false, months: [] }));
});

/* ══ 4. BGT DATA → dbo.SALE_BGT_DATA ═══════════════════════════════════════
   THE ONLY ASYNC ONE. ml-engine returns a job id immediately and the page polls
   progress. The mirror therefore cannot run at upload time — there is nothing
   loaded yet — so it runs on the poll that first observes the job finished.

   `_mirrored` is what keeps a 2-second poll from starting a whole-table copy
   over and over: the first completed poll claims the job id, every later one
   reads the stored outcome. It is in-process on purpose (so is the job itself,
   in ml-engine) and a restart simply means the next poll re-mirrors, which is
   idempotent — the copy converges on dbo either way. */
const _mirrored = new Map();          // jobId -> mirror report
const _mirroring = new Set();         // jobId currently being mirrored

router.post('/bgt-data', requirePermission(PERM), diskUpload.single('file'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    try {
      const data = await callMl('/bgt-data/load',
        { file_path: req.file.path, file_name: req.file.originalname },
        'BGT load failed to start', 60_000);
      // The engine reads the file asynchronously — do NOT unlink it here.
      res.json({ jobId: data.job_id, fileName: req.file.originalname });
    } catch (err) {
      rm(req.file.path);
      res.status(502).json({ error: `BGT load failed to start: ${err.message}` });
    }
  });

router.get('/bgt-data/progress/:jobId', requirePermission(PERM), async (req, res) => {
  const jobId = req.params.jobId;
  let data;
  try {
    const r = await fetch(`${ML()}/bgt-data/progress/${encodeURIComponent(jobId)}`,
      { signal: AbortSignal.timeout(15_000) });
    data = await r.json();
  } catch (e) {
    return res.status(502).json({ error: String(e.message || e) });
  }

  if (data.status === 'completed') {
    if (_mirrored.has(jobId)) {
      data.aks = _mirrored.get(jobId);
    } else if (_mirroring.has(jobId)) {
      // Say so rather than reporting a finished job whose mirror is still copying
      // 2.6 M rows — the page would otherwise show "done" over stale Snowflake data.
      data.status = 'mirroring';
      data.aks = { ok: null, message: 'Copying into Snowflake…' };
    } else {
      _mirroring.add(jobId);
      data.status = 'mirroring';
      data.aks = { ok: null, message: 'Copying into Snowflake…' };
      // Deliberately not awaited: the poll must return now, and the copy is minutes.
      mirror('SALE_BGT_DATA', who(req))
        .then(m => { _mirrored.set(jobId, m); })
        .catch(e => { _mirrored.set(jobId, { ok: false, error: String(e.message || e) }); })
        .finally(() => { _mirroring.delete(jobId); });
    }
  }
  res.json(data);
});

/* ══ 5. FLOOR LAYOUT → dbo.ST_FLR_SUBDIVISION ══════════════════════════════
   The only one whose parser is Node, not Python. The live handler is exported
   from routes/spacePlan.js rather than copied, so there is still one parser.
   It is invoked with a captured `res`, and the mirror runs only if it answered
   200 — a 422 from the parser must not trigger a copy of an unchanged table. */
const { handleStFlrSubdivisionMonthUpload } = require('../spacePlan');

router.post('/st-flr-subdivision-month', requirePermission(PERM), memUpload.single('file'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'file required' });

    let status = 200, body = null, sent = false;
    const capture = {
      status(c) { status = c; return this; },
      json(payload) { body = payload; sent = true; return this; },
    };
    try {
      await handleStFlrSubdivisionMonthUpload(req, capture);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
    if (!sent) return res.status(500).json({ error: 'Floor Layout import returned no response' });
    if (status >= 400) return res.status(status).json(body);

    return reply(res, body, await mirror('ST_FLR_SUBDIVISION', who(req)));
  });

/* ══ 5b. FLOOR LAYOUT ROW UPSERT → AKS_SILVER.SLV_ST_FLR_SUBDIVISION ════════
   For a FEW rows, in the table's own LONG shape — the template SP Masters →
   Upload to Table downloads for SLV_ST_FLR_SUBDIVISION:

     ST_CD | ST_NM | FINAL_FLR | STAT | SEG | DIV | SUB_DIV | MONTH_DATE

   Key = ST_CD + SEG + DIV + SUB_DIV + MONTH_DATE — unique over all 732,297 rows
   (measured 2026-10-07), SEG NULL-safe. A key already in the table -> FINAL_FLR
   (and ST_NM / STAT when given) updated; a new key -> inserted. Nothing else is
   touched, no month is deleted.

   SNOWFLAKE-NATIVE, by the operator's choice: written straight into Silver, no
   SQL Server step. Consequence: the next whole-grid Floor Layout import (which
   loads dbo and re-copies the table, REPLACE_ALL) overwrites these rows — load
   the change into that workbook too if it must survive one.

   Conformed like the promote does (aksRegistry.spaceplan ST_FLR_SUBDIVISION):
   ST_CD / FINAL_FLR / DIV / SUB_DIV UPPER-cased, MONTH_DATE required (Silver
   carries no NULL-month legacy rows). */
const XLSX = require('xlsx');
const sf = require('../../db/snowflake');
const T_FLR = `${sf.SCHEMA.SILVER}.SLV_ST_FLR_SUBDIVISION`;
// Snowflake string literal: '' for a quote AND a doubled backslash (a bare one escapes).
const _lit = (v) => (v == null ? 'NULL' : `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`);

const _hdr = (h) => String(h == null ? '' : h).trim().toUpperCase().replace(/[\s\-]+/g, '_');
const _txt = (v) => {
  if (v == null) return null;
  const s = (typeof v === 'number' ? String(v) : String(v)).trim();
  return s === '' ? null : s;
};
const _MON = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };

/** Any month-ish cell -> 'YYYY-MM-01', null for blank, undefined when unreadable. */
function _monthDate(v) {
  if (v == null || v === '') return null;
  let y, m;
  if (v instanceof Date && !isNaN(v)) {
    y = v.getFullYear(); m = v.getMonth() + 1;
    // cellDates can land on the last evening of the previous month (timezone);
    // a date in the last two days of a month is read as the next month's 1st.
    if (v.getDate() >= 28 && v.getHours() >= 18) { m += 1; if (m > 12) { m = 1; y += 1; } }
  } else if (typeof v === 'number' && v > 20000) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
    y = d.getUTCFullYear(); m = d.getUTCMonth() + 1;
  } else {
    const s = String(v).trim().toUpperCase();
    let r;
    if ((r = s.match(/^(\d{4})[-/](\d{1,2})(?:[-/]\d{1,2})?/))) { y = +r[1]; m = +r[2]; }
    else if ((r = s.match(/^\d{1,2}[-/](\d{1,2})[-/](\d{4})$/))) { y = +r[2]; m = +r[1]; }
    else if ((r = s.match(/^([A-Z]{3})[A-Z]*[-\s/']?(\d{2}|\d{4})$/)) && _MON[r[1]]) {
      m = _MON[r[1]]; y = r[2].length === 2 ? 2000 + +r[2] : +r[2];
    } else return undefined;
  }
  if (!(m >= 1 && m <= 12) || !(y > 1900)) return undefined;
  return `${y}-${String(m).padStart(2, '0')}-01`;
}

router.post('/st-flr-subdivision-upsert', requirePermission(PERM), memUpload.single('file'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    let grid;
    try {
      const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
      grid = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: null, raw: true });
    } catch (e) {
      return res.status(422).json({ error: `Could not read the file: ${e.message}` });
    }
    if (!grid.length) return res.status(422).json({ error: 'The file has no data rows.' });

    // Header names are matched loosely: "ST-CD", "st cd" and "ST_CD" are one column.
    const rows = grid.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [_hdr(k), v])));
    const have = new Set(Object.keys(rows[0]));
    const missing = ['ST_CD', 'DIV', 'SUB_DIV', 'FINAL_FLR'].filter(c => !have.has(c));
    if (missing.length) {
      return res.status(422).json({
        error: `Missing column(s): ${missing.join(', ')}. Use the downloaded template `
             + '(ST_CD, ST_NM, FINAL_FLR, STAT, SEG, DIV, SUB_DIV, MONTH_DATE).',
      });
    }

    // Validate + de-duplicate on the key (last occurrence wins, counted).
    const byKey = new Map();
    const bad = [];
    let blank = 0;
    rows.forEach((r, i) => {
      const line = i + 2;                                  // + header row, 1-based
      const up = (v) => { const t = _txt(v); return t == null ? null : t.toUpperCase(); };
      const stCd = up(r.ST_CD), div = up(r.DIV), sub = up(r.SUB_DIV);
      const flr = up(r.FINAL_FLR);
      if (!stCd && !div && !sub && !flr) { blank++; return; }
      if (!stCd || !div || !sub || flr == null) {
        if (bad.length < 20) bad.push(`row ${line}: ST_CD, DIV, SUB_DIV and FINAL_FLR are required`);
        return;
      }
      const md = _monthDate(r.MONTH_DATE);
      if (md == null) {
        if (bad.length < 20) {
          bad.push(md === null ? `row ${line}: MONTH_DATE is required`
                               : `row ${line}: MONTH_DATE "${r.MONTH_DATE}" is not a date`);
        }
        return;
      }
      const seg = _txt(r.SEG);
      byKey.set(`${stCd}|${seg || ''}|${div}|${sub}|${md || ''}`, {
        stCd, stNm: _txt(r.ST_NM), flr, stat: _txt(r.STAT), seg, div, sub, md,
      });
    });
    if (bad.length) return res.status(422).json({ error: `Nothing loaded — fix these rows: ${bad.join('; ')}` });
    if (!byKey.size) return res.status(422).json({ error: 'No usable data rows.' });
    const valid = rows.length - blank;

    // MERGE in chunks inside ONE transaction: all rows land, or none do.
    const recs = [...byKey.values()];
    let inserted = 0, updated = 0;
    try {
      await sf.transaction(async (q) => {
        for (let i = 0; i < recs.length; i += 1000) {
          const values = recs.slice(i, i + 1000).map(r =>
            `(${_lit(r.stCd)}, ${_lit(r.stNm)}, ${_lit(r.flr)}, ${_lit(r.stat)}, ${_lit(r.seg)}, `
            + `${_lit(r.div)}, ${_lit(r.sub)}, TO_DATE(${_lit(r.md)}))`).join(', ');
          const out = await q(`
            MERGE INTO ${T_FLR} t
            USING (SELECT v.column1 AS ST_CD, v.column2 AS ST_NM, v.column3 AS FINAL_FLR, v.column4 AS STAT,
                          v.column5 AS SEG, v.column6 AS DIV, v.column7 AS SUB_DIV, v.column8 AS MONTH_DATE,
                          -- a new row needs a name: the file's, else the store's existing one
                          COALESCE(v.column2, n.ST_NM, v.column1) AS ST_NM_NEW
                     FROM VALUES ${values} v
                     LEFT JOIN (SELECT ST_CD, MAX(ST_NM) AS ST_NM FROM ${T_FLR} GROUP BY ST_CD) n
                            ON n.ST_CD = v.column1) s
               ON t.ST_CD = s.ST_CD AND t.DIV = s.DIV AND t.SUB_DIV = s.SUB_DIV
              AND t.MONTH_DATE = s.MONTH_DATE AND EQUAL_NULL(t.SEG, s.SEG)
            WHEN MATCHED THEN UPDATE SET
                 FINAL_FLR = s.FINAL_FLR,
                 ST_NM = COALESCE(s.ST_NM, t.ST_NM),
                 STAT  = COALESCE(s.STAT, t.STAT)
            WHEN NOT MATCHED THEN INSERT (ST_CD, ST_NM, FINAL_FLR, STAT, SEG, DIV, SUB_DIV, MONTH_DATE)
                 VALUES (s.ST_CD, s.ST_NM_NEW, s.FINAL_FLR, s.STAT, s.SEG, s.DIV, s.SUB_DIV, s.MONTH_DATE)`);
          const row = (out && out[0]) || {};
          inserted += Number(row['number of rows inserted'] || 0);
          updated += Number(row['number of rows updated'] || 0);
        }
      }, { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || undefined });
    } catch (err) {
      return res.status(500).json({ error: `Upsert into Snowflake failed, nothing changed: ${err.message || err}` });
    }

    const data = {
      ok: true, mode: 'upsert', tableName: 'SLV_ST_FLR_SUBDIVISION',
      inserted, rowsInserted: inserted, updated, failed: 0,
      fileRows: valid, uniqueKeys: byKey.size,
      keyColumns: ['ST_CD', 'SEG', 'DIV', 'SUB_DIV', 'MONTH_DATE'],
      matchedColumns: ['ST_CD', 'ST_NM', 'FINAL_FLR', 'STAT', 'SEG', 'DIV', 'SUB_DIV', 'MONTH_DATE']
        .filter(c => have.has(c)),
      duplicateKeysInFile: valid - byKey.size,
      message: `${updated} updated · ${inserted} inserted in ${T_FLR}`,
    };
    console.log(`[aks-sp/import] SLV_ST_FLR_SUBDIVISION upsert by ${who(req)}: `
              + `${updated} updated, ${inserted} inserted`);
    return res.json(data);
  });

/* ══ 6. DIMAPUR MODEL → AKS_SILVER.SLV_SP_DIMAPUR_MODEL ════════════════════
   The one importer here that is SNOWFLAKE-NATIVE: there is no dbo twin. It
   replaces BRONZE.ST_MAJ_CAT_MONTH_WISE_DIMAPUR_MODEL_MASTER as the Fixture
   Core's DIMAPUR MODEL source. Wide file in, long table out, replace by FY —
   see db/spDimapurModel.js. */
const dimapur = require('../../db/spDimapurModel');
const ops = require('../../db/aksOpsLog');

router.post('/dimapur-model', requirePermission(PERM), memUpload.single('file'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const started = Date.now();
    const fileName = req.file.originalname;
    const loadLogId = await ops.uploadStart({
      logicalTable: 'SPACE_PLAN_DIMAPUR_MODEL', module: 'space_plan',
      fileName, fileBytes: req.file.size, uploadedBy: who(req),
    });
    try {
      const parsed = dimapur.parseDimapurFile(req.file.buffer);
      const { replaced } = await dimapur.loadDimapurModel(parsed, { fileName, user: who(req) });
      await ops.uploadFinish(loadLogId, {
        status: 'SUCCESS', rowsParsed: parsed.dataRows, rowsLoaded: parsed.rows.length, startedMs: started,
      });
      return res.json({
        ok: true, table: dimapur.SILVER, layout: parsed.layout, sheet: parsed.sheetName,
        fileRows: parsed.dataRows, inserted: parsed.rows.length, blankCells: parsed.blankCells,
        fys: parsed.fys, replaced, ms: Date.now() - started,
      });
    } catch (err) {
      await ops.uploadFinish(loadLogId, { status: 'FAILED', error: err.message, startedMs: started });
      return res.status(err.status || 500).json({ error: err.message });
    }
  });

router.get('/dimapur-model/fys', requirePermission(PERM), async (_req, res) => {
  try { res.json({ ok: true, fys: await dimapur.dimapurFys() }); }
  catch (err) { res.json({ ok: false, fys: [], error: err.message }); }
});

router.get('/dimapur-model/export', requirePermission(PERM), async (_req, res) => {
  try {
    const buf = await dimapur.dimapurWideXlsx();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="DIMAPUR_MODEL.xlsx"');
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ══ 7. ST-MAJ CAT FIX OVERRIDE → AKS_SILVER.SLV_SP_FIX_OVERRIDE ══════════
   Snowflake-native (no dbo twin). MONTH, ST_CD, MAJ_CAT, FIX, DISPLAY_Q,
   BOOKFOLD, FINAL_DENSITY; upsert by month x store x category. "Update Plan
   Store Live" writes FIX / DISPLAY_Q onto EXISTING Plan Store Live rows only
   (GANDOLA / DISPLAY) - see db/spFixOverride.js. */
const fixOvr = require('../../db/spFixOverride');

router.post('/fix-override', requirePermission(PERM), memUpload.single('file'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    try {
      const data = await fixOvr.upload(req.file.buffer, { file: req.file.originalname, by: who(req) });
      console.log(`[aks-sp/import] SLV_SP_FIX_OVERRIDE upsert by ${who(req)}: ${data.message}`);
      res.json(data);
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

router.get('/fix-override/status', requirePermission(PERM), async (_req, res) => {
  try { res.json({ ok: true, months: await fixOvr.status() }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/fix-override/export', requirePermission(PERM), async (_req, res) => {
  try {
    const buf = await fixOvr.exportXlsx();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="SP_FIX_OVERRIDE.xlsx"');
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/fix-override/:monthId', requirePermission(PERM), async (req, res) => {
  const mid = Number(req.params.monthId);
  if (!(mid >= 200001 && mid <= 209912)) return res.status(400).json({ error: 'monthId must be YYYYMM' });
  try {
    const deleted = await fixOvr.clearMonth(mid);
    console.log(`[aks-sp/import] SLV_SP_FIX_OVERRIDE month ${mid} cleared by ${who(req)}: ${deleted} rows`);
    res.json({ ok: true, deleted });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* Body { monthId? } - one month, or every month in the override table. */
router.post('/fix-override/apply', requirePermission(PERM), async (req, res) => {
  const mid = req.body?.monthId ? Number(req.body.monthId) : null;
  if (mid != null && !(mid >= 200001 && mid <= 209912)) return res.status(400).json({ error: 'monthId must be YYYYMM' });
  try {
    const data = await fixOvr.applyToPlanStoreLive({ monthId: mid });
    console.log(`[aks-sp/import] fix override -> PLAN_STORE_LIVE by ${who(req)}: ${data.updated} updated, ${data.skipped} skipped`);
    res.json({ ok: true, ...data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ══ 8. ST-MAJ CAT STORE MODEL → AKS_SILVER.SLV_SP_ST_MODEL ═══════════════
   Snowflake-native. MONTH, ST_CD, MAJ_CAT, ST_MODEL (or ST_CD, MAJ_CAT + one
   column per month); upsert by month x store x category. VW_MIS_DISP_VS_SALE
   reads it live as MODEL_FIX = MRST ST-MDL (db-scripts/565, db/spStModel.js). */
const stModel = require('../../db/spStModel');

router.post('/st-model', requirePermission(PERM), memUpload.single('file'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    try {
      const data = await stModel.upload(req.file.buffer, { file: req.file.originalname, by: who(req) });
      console.log(`[aks-sp/import] SLV_SP_ST_MODEL upsert by ${who(req)}: ${data.message}`);
      res.json(data);
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

router.get('/st-model/status', requirePermission(PERM), async (_req, res) => {
  try { res.json({ ok: true, months: await stModel.status() }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/st-model/export', requirePermission(PERM), async (_req, res) => {
  try {
    const buf = await stModel.exportXlsx();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="SP_ST_MODEL.xlsx"');
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/st-model/:monthId', requirePermission(PERM), async (req, res) => {
  const mid = Number(req.params.monthId);
  if (!(mid >= 200001 && mid <= 209912)) return res.status(400).json({ error: 'monthId must be YYYYMM' });
  try {
    const deleted = await stModel.clearMonth(mid);
    console.log(`[aks-sp/import] SLV_SP_ST_MODEL month ${mid} cleared by ${who(req)}: ${deleted} rows`);
    res.json({ ok: true, deleted });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
