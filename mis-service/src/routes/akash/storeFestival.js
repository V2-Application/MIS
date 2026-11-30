'use strict';
/* ============================================================================
   akash/storeFestival.js — Master Data > Store Festival  (user, 27-Nov-2026)
   ----------------------------------------------------------------------------
   Two masters, parent -> child (db-scripts/588):

     AKS_SILVER.SLV_FESTIVAL_MASTER  FESTIVAL_ID (autoincrement) + FESTIVAL_NAME
     AKS_SILVER.SLV_STORE_FESTIVAL   ST_CD x FESTIVAL_ID x START_DT..END_DT

   A store row references its festival by FESTIVAL_ID. A file names festivals by
   NAME; the upload resolves each name to its ID and REJECTS a name the Festival
   Master does not hold — festivals are created in the master first, on purpose,
   so a typo ('DIWALLI') can never become a new festival.

   Mounted under /api/aks-upload (existing gateway prefix, no gateway change):

     GET    /festival-master                    all festivals + STORE_ROWS in use
     POST   /festival-master                    { FESTIVAL_NAME, DESCRIPTION, IS_ACTIVE }
     PUT    /festival-master/:id                same body
     DELETE /festival-master/:id                409 while store rows use it
     POST   /festival-master/upload             file with a FESTIVAL column; adds new names

     GET    /store-festival                     grid: page, limit, search, festival_id,
                                                st_cd, from, to, sort, dir
     GET    /store-festival/summary             counts for the header tiles
     GET    /store-festival/stores              ST_CD, ST_NM, STATE for the form picker
     POST   /store-festival                     { ST_CD, FESTIVAL_ID, START_DT, END_DT }
     PUT    /store-festival/:id                 same body
     POST   /store-festival/delete              { ids: [...] }
     POST   /store-festival/upload              file (+ skip_invalid=1, dry_run=1)
     GET    /store-festival/template            xlsx: ST_CD, FESTIVAL, START_DT, END_DT
     GET    /store-festival/export              xlsx of the filtered grid

   VALIDATION (Snowflake enforces no PK / UNIQUE / FK, so it all lives here)
     festival  name 2..150 chars, letters/digits/space & ' ( ) . , / -; unique after
               normalising (upper case, single spaces, any unicode dash -> '-')
     store row ST_CD in SLV_DIM_STORE; festival exists AND is active; dates real,
               END_DT >= START_DT, span <= MAX_SPAN days, year 2000..2100;
               one store's occurrences of one festival never overlap (a file row
               with the same ST_CD + FESTIVAL + START_DT as a stored row UPDATES it
               — that is the upsert key — anything else overlapping is an error).
   An upload is all-or-nothing by default: any error -> 422 with the error list and
   NOTHING written. skip_invalid=1 loads the valid rows and reports the rest.
   ============================================================================ */

const express = require('express');
const multer  = require('multer');
const sf      = require('../../db/snowflake');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const FEST  = 'V2RETAIL.AKS_SILVER.SLV_FESTIVAL_MASTER';
const STF   = 'V2RETAIL.AKS_SILVER.SLV_STORE_FESTIVAL';
const STORE = 'V2RETAIL.AKS_SILVER.SLV_DIM_STORE';

const P_VIEW   = requirePermission('aks_md_festival:view');
const P_EXPORT = requirePermission('aks_md_festival:export');
const P_MANAGE = requirePermission('aks_md_festival:manage');

const MAX_SPAN   = 60;      // days; the source file's longest occurrence is 30
const MAX_ERRORS = 1000;    // error rows returned to the page (the count is always exact)
const CHUNK      = 5000;    // rows per MERGE statement

/* ── one writer at a time ────────────────────────────────────────────────────
   The overlap check reads the table, then writes. Two uploads racing could each
   pass against the same snapshot and together create an overlap, so writes are
   serialised in this process. */
let writeChain = Promise.resolve();
function serial(fn) {
  const run = writeChain.then(fn, fn);
  writeChain = run.catch(() => {});
  return run;
}

/* ── normalisers ─────────────────────────────────────────────────────────── */
const DASHES = /[‐-―−﹘﹣－]/g;
function normName(v) {
  return String(v == null ? '' : v).normalize('NFKC').replace(DASHES, '-')
    .replace(/\s+/g, ' ').trim().toUpperCase();
}
const NAME_OK = /^[A-Z0-9][A-Z0-9 &'().,/-]*$/;
function nameError(n) {
  if (!n) return 'Festival name is required';
  if (n.length < 2) return 'Festival name must be at least 2 characters';
  if (n.length > 150) return 'Festival name is longer than 150 characters';
  if (!NAME_OK.test(n)) return "Festival name may only contain letters, digits, spaces and & ' ( ) . , / -";
  return null;
}
function normStore(v) { return String(v == null ? '' : v).replace(/\s+/g, '').toUpperCase(); }
const userOf = req => (req.user && (req.user.username || req.user.email)) || 'system';

const MON = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
const pad = n => String(n).padStart(2, '0');
function ymd(y, m, d) {
  if (!(y >= 2000 && y <= 2100) || !(m >= 1 && m <= 12) || !(d >= 1 && d <= 31)) return null;
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null; // 31-Feb
  return `${y}-${pad(m)}-${pad(d)}`;
}
/* Excel serial, JS Date, or text: YYYY-MM-DD, DD-MM-YYYY, DD/MM/YYYY, DD.MM.YYYY,
   DD-MMM-YYYY, DD-MMM-YY, DD MMM YYYY. Returns 'YYYY-MM-DD' or null. Day-first:
   this business writes 05/11/2026 for 5 November. */
function parseDate(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) {
    if (isNaN(v)) return null;
    // SheetJS dates can sit a few seconds off midnight; round to the nearest day.
    const t = new Date(v.getTime() + 12 * 3600 * 1000);
    return ymd(t.getFullYear(), t.getMonth() + 1, t.getDate());
  }
  if (typeof v === 'number') {
    if (!(v > 1 && v < 2958466)) return null;
    const t = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
    return ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
  }
  const s = String(v).trim().toUpperCase();
  let m;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?$/))) return ymd(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/)))           return ymd(+m[3], +m[2], +m[1]);
  if ((m = s.match(/^(\d{1,2})[-/. ]([A-Z]{3})[A-Z]*[-/. ,]+(\d{2}|\d{4})$/)) && MON[m[2]]) {
    const y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
    return ymd(y, MON[m[2]], +m[1]);
  }
  if (/^\d+(\.\d+)?$/.test(s)) return parseDate(Number(s));   // a serial stored as text
  return null;
}
const dayNo = iso => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86400000;

/* ── file parsing ────────────────────────────────────────────────────────── */
function readSheet(buf, fileName) {
  const XLSX = require('xlsx');
  const isCsv = /\.csv$/i.test(fileName || '');
  const wb = isCsv
    ? XLSX.read(buf.toString('utf8').replace(/^﻿/, ''), { type: 'string', raw: true })
    : XLSX.read(buf, { type: 'buffer', cellDates: false, dense: true, cellText: false, cellHTML: false, cellStyles: false });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: false });
  return rows;
}
const hkey = h => String(h == null ? '' : h).toUpperCase().replace(/[^A-Z0-9]/g, '');
const ALIAS = {
  ST_CD:    ['STCD', 'STORE', 'STORECODE', 'STORECD', 'STCODE', 'SITE', 'SITECODE'],
  FESTIVAL: ['FESTIVAL', 'FESTIVALNAME', 'FESTIVALNM', 'FEST', 'FESTNAME'],
  START_DT: ['STARTDT', 'STARTDATE', 'FROMDATE', 'FROMDT', 'START'],
  END_DT:   ['ENDDT', 'ENDDATE', 'TODATE', 'TODT', 'END'],
};
function mapHeaders(header, need) {
  const idx = {};
  const keys = (header || []).map(hkey);
  for (const col of need) {
    const i = keys.findIndex(k => ALIAS[col].includes(k));
    if (i >= 0) idx[col] = i;
  }
  const missing = need.filter(c => idx[c] === undefined);
  return { idx, missing };
}

/* ── lookups ─────────────────────────────────────────────────────────────── */
async function festivals() {
  const rows = await sf.query(`SELECT FESTIVAL_ID, FESTIVAL_NAME, IS_ACTIVE FROM ${FEST}`);
  const byName = new Map(), byId = new Map();
  for (const r of rows) {
    const f = { id: Number(r.FESTIVAL_ID), name: r.FESTIVAL_NAME, active: r.IS_ACTIVE !== false };
    byName.set(normName(r.FESTIVAL_NAME), f);
    byId.set(f.id, f);
  }
  return { byName, byId };
}
async function storeSet() {
  const rows = await sf.query(`SELECT DISTINCT UPPER(TRIM(ST_CD)) AS ST_CD FROM ${STORE} WHERE ST_CD IS NOT NULL`);
  return new Set(rows.map(r => r.ST_CD));
}

/* ── core validation, shared by the form and the file ─────────────────────
   input rows: { row, ST_CD, FESTIVAL (name) | FESTIVAL_ID, START_DT, END_DT, id? }
   (id = the row being edited, which must not count as overlapping itself)
   returns { good: [{ ...row, fid, a, b, existingId }], errors: [{ row, field, value, error }] } */
async function validateRows(input, { fest, stores } = {}) {
  fest   = fest   || await festivals();
  stores = stores || await storeSet();
  const errors = [];
  const err = (row, field, value, error) => errors.push({ row, field, value: value == null ? '' : String(value), error });
  const cand = [];

  for (const r of input) {
    const st = normStore(r.ST_CD);
    let ok = true;
    if (!st) { err(r.row, 'ST_CD', r.ST_CD, 'Store code is required'); ok = false; }
    else if (!stores.has(st)) { err(r.row, 'ST_CD', st, 'Store code not found in Store Master'); ok = false; }

    let f = null;
    if (r.FESTIVAL_ID != null && r.FESTIVAL_ID !== '') {
      f = fest.byId.get(Number(r.FESTIVAL_ID));
      if (!f) { err(r.row, 'FESTIVAL', r.FESTIVAL_ID, 'Festival not found in Festival Master'); ok = false; }
    } else {
      const n = normName(r.FESTIVAL);
      if (!n) { err(r.row, 'FESTIVAL', r.FESTIVAL, 'Festival is required'); ok = false; }
      else {
        f = fest.byName.get(n);
        if (!f) { err(r.row, 'FESTIVAL', n, 'Festival not in Festival Master — add it there first'); ok = false; }
      }
    }
    if (f && !f.active) { err(r.row, 'FESTIVAL', f.name, 'Festival is inactive in Festival Master'); ok = false; }

    const a = parseDate(r.START_DT), b = parseDate(r.END_DT);
    if (!a) { err(r.row, 'START_DT', r.START_DT, 'Start date missing or not a valid date (use DD-MM-YYYY or YYYY-MM-DD)'); ok = false; }
    if (!b) { err(r.row, 'END_DT', r.END_DT, 'End date missing or not a valid date (use DD-MM-YYYY or YYYY-MM-DD)'); ok = false; }
    if (a && b) {
      const span = dayNo(b) - dayNo(a) + 1;
      if (span < 1) { err(r.row, 'END_DT', b, `End date is before start date (${a})`); ok = false; }
      else if (span > MAX_SPAN) { err(r.row, 'END_DT', b, `Festival spans ${span} days — the limit is ${MAX_SPAN}`); ok = false; }
    }
    if (ok) cand.push({ ...r, ST_CD: st, fid: f.id, fname: f.name, a, b });
  }

  // Overlap: per store x festival, stored rows + candidate rows.
  const keys = [...new Set(cand.map(c => `${c.ST_CD}|${c.fid}`))];
  const existing = new Map();   // 'st|fid' -> [{ id, a, b }]
  if (keys.length) {
    const sts = [...new Set(cand.map(c => c.ST_CD))];
    const rows = sts.length > 200
      ? await sf.query(`SELECT ID, ST_CD, FESTIVAL_ID, TO_CHAR(START_DT,'YYYY-MM-DD') A, TO_CHAR(END_DT,'YYYY-MM-DD') B FROM ${STF}`)
      : await sf.query(`SELECT ID, ST_CD, FESTIVAL_ID, TO_CHAR(START_DT,'YYYY-MM-DD') A, TO_CHAR(END_DT,'YYYY-MM-DD') B
                          FROM ${STF} WHERE ST_CD IN (SELECT value::VARCHAR FROM TABLE(FLATTEN(INPUT => PARSE_JSON(@s))))`,
                        { s: JSON.stringify(sts) });
    for (const r of rows) {
      const k = `${r.ST_CD}|${Number(r.FESTIVAL_ID)}`;
      if (!existing.has(k)) existing.set(k, []);
      existing.get(k).push({ id: Number(r.ID), a: r.A, b: r.B });
    }
  }

  const good = [];
  const groups = new Map();
  for (const c of cand) {
    const k = `${c.ST_CD}|${c.fid}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }
  for (const [k, list] of groups) {
    const stored = existing.get(k) || [];
    // duplicate key inside the input itself
    const seen = new Map();
    const uniq = [];
    for (const c of list) {
      if (seen.has(c.a)) {
        err(c.row, 'START_DT', c.a, `Duplicate: ${c.ST_CD} / ${c.fname} starting ${c.a} is already on row ${seen.get(c.a)}`);
        continue;
      }
      seen.set(c.a, c.row);
      uniq.push(c);
    }
    // which stored row does each candidate replace? (edit: its own id; file: same START_DT)
    for (const c of uniq) {
      if (c.id != null) {
        // EDIT: always the row being edited, even when its store / festival changed
        // (then it is not in this group's stored list at all).
        const self = stored.find(s => s.id === Number(c.id));
        c.existingId = Number(c.id);
        c.unchanged = !!(self && self.a === c.a && self.b === c.b);
      } else {
        const self = stored.find(s => s.a === c.a);   // file: same START_DT = upsert
        c.existingId = self ? self.id : null;
        c.unchanged = !!(self && self.b === c.b);
      }
    }
    const replaced = new Set(uniq.map(c => c.existingId).filter(x => x != null));
    const intervals = [
      ...stored.filter(s => !replaced.has(s.id)).map(s => ({ a: s.a, b: s.b, stored: true })),
      ...uniq.map(c => ({ a: c.a, b: c.b, c })),
    ].sort((x, y) => (x.a < y.a ? -1 : x.a > y.a ? 1 : 0));
    const bad = new Set();
    let prev = intervals[0];   // the latest-ending interval so far: any later start must clear it
    for (let i = 1; i < intervals.length; i++) {
      const cur = intervals[i];
      if (cur.a <= prev.b) {
        const msg = `Overlaps ${prev.stored ? 'saved' : 'file'} dates ${prev.a} → ${prev.b} for ${k.split('|')[0]} / ${(cur.c || prev.c).fname}`;
        if (cur.c && !bad.has(cur.c)) { bad.add(cur.c); err(cur.c.row, 'START_DT', cur.c.a, msg); }
        else if (!cur.c && prev.c && !bad.has(prev.c)) {
          bad.add(prev.c);
          err(prev.c.row, 'END_DT', prev.c.b, `Overlaps saved dates ${cur.a} → ${cur.b} for ${k.split('|')[0]} / ${prev.c.fname}`);
        }
      }
      if (cur.b > prev.b) prev = cur;
    }
    for (const c of uniq) if (!bad.has(c)) good.push(c);
  }
  errors.sort((x, y) => (x.row || 0) - (y.row || 0));
  return { good, errors };
}

/* MERGE the validated rows (upsert on ST_CD + FESTIVAL_ID + START_DT, or by ID when
   editing). Chunked, one transaction. */
async function writeRows(good, user) {
  const work = good.filter(c => !c.unchanged);
  if (!work.length) return;
  await sf.transaction(async (q) => {
    for (let i = 0; i < work.length; i += CHUNK) {
      const part = work.slice(i, i + CHUNK).map(c => ({ I: c.existingId, S: c.ST_CD, F: c.fid, A: c.a, B: c.b }));
      await q(`MERGE INTO ${STF} t
               USING (SELECT v.value:I::NUMBER AS ID, v.value:S::VARCHAR AS ST_CD, v.value:F::NUMBER AS FESTIVAL_ID,
                             v.value:A::DATE AS START_DT, v.value:B::DATE AS END_DT
                        FROM TABLE(FLATTEN(INPUT => PARSE_JSON(@j))) v) s
                  ON t.ID = s.ID
               WHEN MATCHED THEN UPDATE SET ST_CD = s.ST_CD, FESTIVAL_ID = s.FESTIVAL_ID, START_DT = s.START_DT,
                    END_DT = s.END_DT, UPDATED_BY = @u, UPDATED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ
               WHEN NOT MATCHED THEN INSERT (ST_CD, FESTIVAL_ID, START_DT, END_DT, CREATED_BY, CREATED_AT)
                    VALUES (s.ST_CD, s.FESTIVAL_ID, s.START_DT, s.END_DT, @u, CURRENT_TIMESTAMP()::TIMESTAMP_NTZ)`,
        { j: JSON.stringify(part), u: user });
    }
  }, { timeout: 600 });
}

/* Parse + validate + (unless dry run) write a store-festival file. Exported so the
   one-off initial load (scripts/load_store_festival.js) goes through the same rules. */
async function importStoreFestival(buf, fileName, { user = 'system', skipInvalid = false, dryRun = false } = {}) {
  const rows = readSheet(buf, fileName);
  if (!rows.length) return { status: 400, body: { error: 'The file is empty' } };
  const { idx, missing } = mapHeaders(rows[0], ['ST_CD', 'FESTIVAL', 'START_DT', 'END_DT']);
  if (missing.length) {
    return { status: 400, body: { error: `Missing column(s): ${missing.join(', ')}. Expected headers: ST_CD, FESTIVAL, START_DT, END_DT (download the template).` } };
  }
  const input = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const vals = ['ST_CD', 'FESTIVAL', 'START_DT', 'END_DT'].map(c => r[idx[c]]);
    if (vals.every(v => v == null || String(v).trim() === '')) continue;
    input.push({ row: i + 1, ST_CD: vals[0], FESTIVAL: vals[1], START_DT: vals[2], END_DT: vals[3] });
  }
  if (!input.length) return { status: 400, body: { error: 'The file has a header but no data rows' } };

  return serial(async () => {
    const { good, errors } = await validateRows(input);
    const inserted = good.filter(c => c.existingId == null).length;
    const unchanged = good.filter(c => c.unchanged).length;
    const updated = good.length - inserted - unchanged;
    const body = {
      total: input.length, valid: good.length, errorCount: errors.length,
      errors: errors.slice(0, MAX_ERRORS),
      errorsByType: Object.entries(errors.reduce((m, e) => {
        const t = e.error.replace(/ \d{4}-\d{2}-\d{2}.*$| — the limit.*$/, '').replace(/^Duplicate: .*/, 'Duplicate row in file')
          .replace(/^Overlaps .*/, 'Overlapping dates').replace(/^Festival spans .*/, `Span over ${MAX_SPAN} days`);
        m[t] = (m[t] || 0) + 1; return m;
      }, {})).map(([error, count]) => ({ error, count })).sort((a, b) => b.count - a.count),
      inserted, updated, unchanged, written: false, dryRun,
    };
    if (dryRun) return { status: 200, body };
    if (errors.length && !skipInvalid) return { status: 422, body: { ...body, error: `${errors.length} row(s) failed validation — nothing was saved` } };
    await writeRows(good, user);
    return { status: 200, body: { ...body, written: true, skipped: errors.length } };
  });
}

/* ════════════════════════════ FESTIVAL MASTER ═══════════════════════════ */

router.get('/festival-master', requireAuth, P_VIEW, asyncHandler(async (req, res) => {
  const rows = await sf.query(`
    SELECT f.FESTIVAL_ID, f.FESTIVAL_NAME, f.DESCRIPTION, f.IS_ACTIVE,
           f.CREATED_BY, f.CREATED_AT, f.UPDATED_BY, f.UPDATED_AT,
           COALESCE(c.N, 0) AS STORE_ROWS, COALESCE(c.STORES, 0) AS STORES
      FROM ${FEST} f
      LEFT JOIN (SELECT FESTIVAL_ID, COUNT(*) N, COUNT(DISTINCT ST_CD) STORES FROM ${STF} GROUP BY FESTIVAL_ID) c
        ON c.FESTIVAL_ID = f.FESTIVAL_ID
     ORDER BY f.FESTIVAL_NAME`);
  res.json({ rows: rows.map(r => ({ ...r, FESTIVAL_ID: Number(r.FESTIVAL_ID), STORE_ROWS: Number(r.STORE_ROWS), STORES: Number(r.STORES) })) });
}));

function festBody(b) {
  const name = normName(b && b.FESTIVAL_NAME);
  const e = nameError(name);
  if (e) return { error: e };
  const desc = b.DESCRIPTION == null ? null : String(b.DESCRIPTION).trim().slice(0, 500) || null;
  const active = b.IS_ACTIVE === undefined ? true : !(b.IS_ACTIVE === false || b.IS_ACTIVE === 0 || b.IS_ACTIVE === '0' || b.IS_ACTIVE === 'false');
  return { name, desc, active };
}

router.post('/festival-master', requireAuth, P_MANAGE, asyncHandler(async (req, res) => {
  const v = festBody(req.body || {});
  if (v.error) return res.status(400).json({ error: v.error });
  const out = await serial(async () => {
    const { byName } = await festivals();
    if (byName.has(v.name)) return { status: 409, body: { error: `"${v.name}" already exists (ID ${byName.get(v.name).id})` } };
    await sf.query(`INSERT INTO ${FEST} (FESTIVAL_NAME, DESCRIPTION, IS_ACTIVE, CREATED_BY, CREATED_AT)
                    VALUES (@n, @d, @a, @u, CURRENT_TIMESTAMP()::TIMESTAMP_NTZ)`,
      { n: v.name, d: v.desc, a: v.active, u: userOf(req) });
    const row = await sf.queryOne(`SELECT FESTIVAL_ID FROM ${FEST} WHERE FESTIVAL_NAME = @n`, { n: v.name });
    return { status: 201, body: { FESTIVAL_ID: Number(row.FESTIVAL_ID), FESTIVAL_NAME: v.name } };
  });
  res.status(out.status).json(out.body);
}));

router.put('/festival-master/:id', requireAuth, P_MANAGE, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Bad festival id' });
  const v = festBody(req.body || {});
  if (v.error) return res.status(400).json({ error: v.error });
  const out = await serial(async () => {
    const { byName, byId } = await festivals();
    if (!byId.has(id)) return { status: 404, body: { error: 'Festival not found' } };
    const clash = byName.get(v.name);
    if (clash && clash.id !== id) return { status: 409, body: { error: `"${v.name}" already exists (ID ${clash.id})` } };
    await sf.query(`UPDATE ${FEST} SET FESTIVAL_NAME = @n, DESCRIPTION = @d, IS_ACTIVE = @a,
                           UPDATED_BY = @u, UPDATED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ
                     WHERE FESTIVAL_ID = @id`, { n: v.name, d: v.desc, a: v.active, u: userOf(req), id });
    return { status: 200, body: { FESTIVAL_ID: id, FESTIVAL_NAME: v.name } };
  });
  res.status(out.status).json(out.body);
}));

router.delete('/festival-master/:id', requireAuth, P_MANAGE, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Bad festival id' });
  const out = await serial(async () => {
    const used = Number(await sf.scalar(`SELECT COUNT(*) FROM ${STF} WHERE FESTIVAL_ID = @id`, { id }));
    if (used) return { status: 409, body: { error: `In use by ${used.toLocaleString('en-IN')} store festival row(s). Delete those rows first, or mark the festival inactive.` } };
    await sf.query(`DELETE FROM ${FEST} WHERE FESTIVAL_ID = @id`, { id });
    return { status: 200, body: { deleted: 1 } };
  });
  res.status(out.status).json(out.body);
}));

router.post('/festival-master/upload', requireAuth, P_MANAGE, upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded (field name must be "file")' });
  const rows = readSheet(req.file.buffer, req.file.originalname);
  if (!rows.length) return res.status(400).json({ error: 'The file is empty' });
  const { idx, missing } = mapHeaders(rows[0], ['FESTIVAL']);
  if (missing.length) return res.status(400).json({ error: 'Missing column FESTIVAL (or FESTIVAL_NAME)' });
  const out = await serial(async () => {
    const { byName } = await festivals();
    const errors = [], add = new Map();
    let existing = 0;
    for (let i = 1; i < rows.length; i++) {
      const raw = (rows[i] || [])[idx.FESTIVAL];
      if (raw == null || String(raw).trim() === '') continue;
      const n = normName(raw);
      const e = nameError(n);
      if (e) { errors.push({ row: i + 1, field: 'FESTIVAL', value: String(raw), error: e }); continue; }
      if (byName.has(n) || add.has(n)) { existing++; continue; }
      add.set(n, i + 1);
    }
    if (errors.length) return { status: 422, body: { error: `${errors.length} invalid name(s) — nothing was saved`, errors, errorCount: errors.length } };
    if (add.size) {
      await sf.query(`INSERT INTO ${FEST} (FESTIVAL_NAME, IS_ACTIVE, CREATED_BY, CREATED_AT)
                      SELECT value::VARCHAR, TRUE, @u, CURRENT_TIMESTAMP()::TIMESTAMP_NTZ
                        FROM TABLE(FLATTEN(INPUT => PARSE_JSON(@j)))`,
        { j: JSON.stringify([...add.keys()]), u: userOf(req) });
    }
    return { status: 200, body: { added: add.size, alreadyExisted: existing, names: [...add.keys()] } };
  });
  res.status(out.status).json(out.body);
}));

/* ════════════════════════════ STORE FESTIVAL ════════════════════════════ */

const SORTABLE = { ST_CD: 's.ST_CD', ST_NM: 'd.ST_NM', STATE: 'd.STATE', FESTIVAL_NAME: 'f.FESTIVAL_NAME',
  START_DT: 's.START_DT', END_DT: 's.END_DT', DAYS: 'DAYS', UPDATED_AT: 'COALESCE(s.UPDATED_AT, s.CREATED_AT)' };

function gridWhere(q) {
  const where = [], p = {};
  if (q.search) {
    p.q = `%${String(q.search).trim().toUpperCase()}%`;
    where.push(`(s.ST_CD ILIKE @q OR f.FESTIVAL_NAME ILIKE @q OR d.ST_NM ILIKE @q OR d.STATE ILIKE @q)`);
  }
  if (q.festival_id) {
    const ids = String(q.festival_id).split(',').map(Number).filter(n => Number.isInteger(n) && n > 0);
    if (ids.length) { p.fids = JSON.stringify(ids); where.push(`s.FESTIVAL_ID IN (SELECT value::NUMBER FROM TABLE(FLATTEN(INPUT => PARSE_JSON(@fids))))`); }
  }
  if (q.st_cd) {
    const sts = String(q.st_cd).split(',').map(normStore).filter(Boolean);
    if (sts.length) { p.sts = JSON.stringify(sts); where.push(`s.ST_CD IN (SELECT value::VARCHAR FROM TABLE(FLATTEN(INPUT => PARSE_JSON(@sts))))`); }
  }
  // date window: occurrences that touch [from, to]
  let from = parseDate(q.from), to = parseDate(q.to);
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(String(q.month || ''))) {      // the Festival Split MASTER link
    const [y, m] = q.month.split('-').map(Number);
    from = `${q.month}-01`;
    to = `${q.month}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`;
  }
  if (from) { p.from = from; where.push(`s.END_DT >= @from::DATE`); }
  if (to)   { p.to = to;     where.push(`s.START_DT <= @to::DATE`); }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', p };
}
const GRID_FROM = `FROM ${STF} s
  JOIN ${FEST} f ON f.FESTIVAL_ID = s.FESTIVAL_ID
  LEFT JOIN (SELECT UPPER(TRIM(ST_CD)) ST_CD, MAX(ST_NM) ST_NM, MAX(STATE) STATE FROM ${STORE} GROUP BY 1) d ON d.ST_CD = s.ST_CD`;
const GRID_COLS = `s.ID, s.ST_CD, d.ST_NM, d.STATE, s.FESTIVAL_ID, f.FESTIVAL_NAME,
  TO_CHAR(s.START_DT,'YYYY-MM-DD') AS START_DT, TO_CHAR(s.END_DT,'YYYY-MM-DD') AS END_DT,
  DATEDIFF('day', s.START_DT, s.END_DT) + 1 AS DAYS,
  COALESCE(s.UPDATED_BY, s.CREATED_BY) AS UPDATED_BY,
  TO_CHAR(COALESCE(s.UPDATED_AT, s.CREATED_AT),'YYYY-MM-DD HH24:MI') AS UPDATED_AT`;

router.get('/store-festival', requireAuth, P_VIEW, asyncHandler(async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 1000);
  const page  = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const sortCol = SORTABLE[String(req.query.sort || '').toUpperCase()] || 's.ST_CD';
  const dir = String(req.query.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const { sql, p } = gridWhere(req.query);
  const [rows, total] = await Promise.all([
    sf.query(`SELECT ${GRID_COLS} ${GRID_FROM} ${sql}
               ORDER BY ${sortCol} ${dir}, s.ST_CD, f.FESTIVAL_NAME, s.START_DT
               LIMIT ${limit} OFFSET ${(page - 1) * limit}`, p),
    sf.scalar(`SELECT COUNT(*) ${GRID_FROM} ${sql}`, p),
  ]);
  res.json({ rows: rows.map(r => ({ ...r, ID: Number(r.ID), FESTIVAL_ID: Number(r.FESTIVAL_ID), DAYS: Number(r.DAYS) })), total: Number(total), page, limit });
}));

router.get('/store-festival/summary', requireAuth, P_VIEW, asyncHandler(async (req, res) => {
  const r = await sf.queryOne(`
    SELECT (SELECT COUNT(*) FROM ${STF}) AS ROWS_N,
           (SELECT COUNT(DISTINCT ST_CD) FROM ${STF}) AS STORES,
           (SELECT COUNT(*) FROM ${FEST}) AS FESTIVALS,
           (SELECT COUNT(*) FROM ${FEST} WHERE IS_ACTIVE) AS ACTIVE_FESTIVALS,
           (SELECT COUNT(*) FROM ${STF} WHERE CURRENT_DATE() BETWEEN START_DT AND END_DT) AS LIVE_TODAY,
           (SELECT TO_CHAR(MIN(START_DT),'YYYY-MM-DD') FROM ${STF}) AS MIN_DT,
           (SELECT TO_CHAR(MAX(END_DT),'YYYY-MM-DD') FROM ${STF}) AS MAX_DT,
           (SELECT TO_CHAR(MAX(COALESCE(UPDATED_AT, CREATED_AT)),'YYYY-MM-DD HH24:MI') FROM ${STF}) AS LAST_CHANGE`);
  res.json({
    rows: Number(r.ROWS_N), stores: Number(r.STORES), festivals: Number(r.FESTIVALS),
    activeFestivals: Number(r.ACTIVE_FESTIVALS), liveToday: Number(r.LIVE_TODAY),
    minDt: r.MIN_DT, maxDt: r.MAX_DT, lastChange: r.LAST_CHANGE,
  });
}));

router.get('/store-festival/stores', requireAuth, P_VIEW, asyncHandler(async (req, res) => {
  const rows = await sf.query(`SELECT UPPER(TRIM(ST_CD)) ST_CD, MAX(ST_NM) ST_NM, MAX(STATE) STATE
                                 FROM ${STORE} WHERE ST_CD IS NOT NULL GROUP BY 1 ORDER BY 1`);
  res.json({ rows });
}));

function oneRow(b, id) {
  return [{ row: null, id, ST_CD: b.ST_CD, FESTIVAL_ID: b.FESTIVAL_ID, START_DT: b.START_DT, END_DT: b.END_DT }];
}
async function saveOne(req, res, id) {
  const out = await serial(async () => {
    if (id != null) {
      const ex = await sf.scalar(`SELECT COUNT(*) FROM ${STF} WHERE ID = @id`, { id });
      if (!Number(ex)) return { status: 404, body: { error: 'Row not found — it may have been deleted' } };
    }
    const { good, errors } = await validateRows(oneRow(req.body || {}, id));
    if (errors.length) return { status: 400, body: { error: errors.map(e => e.error).join('; '), errors } };
    const g = good[0];
    // a NEW row whose key already exists would silently become an update — refuse it
    if (id == null && g.existingId != null) {
      return { status: 409, body: { error: `${g.ST_CD} / ${g.fname} starting ${g.a} already exists — edit that row instead` } };
    }
    await writeRows(good, userOf(req));
    return { status: id == null ? 201 : 200, body: { ok: true } };
  });
  res.status(out.status).json(out.body);
}

router.post('/store-festival', requireAuth, P_MANAGE, asyncHandler((req, res) => saveOne(req, res, null)));

router.put('/store-festival/:id', requireAuth, P_MANAGE, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Bad row id' });
  return saveOne(req, res, id);
}));

router.post('/store-festival/delete', requireAuth, P_MANAGE, asyncHandler(async (req, res) => {
  const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(Number).filter(n => Number.isInteger(n) && n > 0);
  if (!ids.length) return res.status(400).json({ error: 'No rows selected' });
  if (ids.length > 50000) return res.status(400).json({ error: 'Too many rows in one delete (max 50,000)' });
  const out = await serial(async () => {
    const r = await sf.query(`DELETE FROM ${STF} WHERE ID IN (SELECT value::NUMBER FROM TABLE(FLATTEN(INPUT => PARSE_JSON(@j))))`,
      { j: JSON.stringify(ids) });
    const n = r && r[0] ? Number(Object.values(r[0])[0]) : ids.length;
    return { status: 200, body: { deleted: n } };
  });
  res.status(out.status).json(out.body);
}));

router.post('/store-festival/upload', requireAuth, P_MANAGE, upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded (field name must be "file")' });
  if (!/\.(xlsx|xls|xlsb|csv)$/i.test(req.file.originalname || '')) {
    return res.status(400).json({ error: 'Upload an .xlsx, .xls, .xlsb or .csv file' });
  }
  const flag = v => v === '1' || v === 'true' || v === true;
  const out = await importStoreFestival(req.file.buffer, req.file.originalname, {
    user: userOf(req),
    skipInvalid: flag(req.body.skip_invalid || req.query.skip_invalid),
    dryRun: flag(req.body.dry_run || req.query.dry_run),
  });
  res.status(out.status).json(out.body);
}));

function sendXlsx(res, wb, name) {
  const XLSX = require('xlsx');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

router.get('/store-festival/template', requireAuth, P_VIEW, asyncHandler(async (req, res) => {
  const XLSX = require('xlsx');
  const fest = await sf.query(`SELECT FESTIVAL_ID, FESTIVAL_NAME FROM ${FEST} WHERE IS_ACTIVE ORDER BY FESTIVAL_NAME`);
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['ST_CD', 'FESTIVAL', 'START_DT', 'END_DT'],
    ['HA10', fest[0] ? fest[0].FESTIVAL_NAME : 'DIWALI', '01-11-2026', '08-11-2026'],
  ]);
  ws['!cols'] = [{ wch: 10 }, { wch: 36 }, { wch: 12 }, { wch: 12 }];
  XLSX.utils.book_append_sheet(wb, ws, 'STORE FESTIVAL');
  const wf = XLSX.utils.aoa_to_sheet([['FESTIVAL_ID', 'FESTIVAL (valid names)'], ...fest.map(f => [Number(f.FESTIVAL_ID), f.FESTIVAL_NAME])]);
  wf['!cols'] = [{ wch: 12 }, { wch: 40 }];
  XLSX.utils.book_append_sheet(wb, wf, 'FESTIVALS');
  const wr = XLSX.utils.aoa_to_sheet([
    ['RULES'],
    ['ST_CD must exist in Store Master.'],
    ['FESTIVAL must match a name in the FESTIVALS sheet (Festival Master). Add new festivals there first.'],
    ['Dates: DD-MM-YYYY, YYYY-MM-DD, DD-MMM-YYYY or an Excel date. END_DT >= START_DT, at most 60 days.'],
    ['A row with the same ST_CD + FESTIVAL + START_DT as a saved row updates its END_DT.'],
    ['Occurrences of one festival in one store must not overlap.'],
  ]);
  wr['!cols'] = [{ wch: 100 }];
  XLSX.utils.book_append_sheet(wb, wr, 'RULES');
  sendXlsx(res, wb, 'STORE_FESTIVAL_TEMPLATE.xlsx');
}));

router.get('/store-festival/export', requireAuth, P_EXPORT, asyncHandler(async (req, res) => {
  const XLSX = require('xlsx');
  const { sql, p } = gridWhere(req.query);
  const rows = await sf.query(`SELECT ${GRID_COLS} ${GRID_FROM} ${sql} ORDER BY s.ST_CD, f.FESTIVAL_NAME, s.START_DT`, p, { timeout: 300 });
  const aoa = [['ST_CD', 'ST_NM', 'STATE', 'FESTIVAL_ID', 'FESTIVAL', 'START_DT', 'END_DT', 'DAYS', 'UPDATED_BY', 'UPDATED_AT'],
    ...rows.map(r => [r.ST_CD, r.ST_NM, r.STATE, Number(r.FESTIVAL_ID), r.FESTIVAL_NAME,
      r.START_DT, r.END_DT, Number(r.DAYS), r.UPDATED_BY, r.UPDATED_AT])];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'STORE FESTIVAL');
  sendXlsx(res, wb, `STORE_FESTIVAL_${new Date().toISOString().slice(0, 10)}.xlsx`);
}));

/* ═════════════════ DAY WISE PLAN > FESTIVAL SPLIT (db-scripts/589) ══════════════
   Reads AKS_GOLD.VW_DAY_WISE_FESTIVAL_SPLIT. The view aggregates ~9M day rows a
   month, so a store or a month is required. Same permission as Day Wise Plan Live. */
const SPLIT = 'V2RETAIL.AKS_GOLD.VW_DAY_WISE_FESTIVAL_SPLIT';
const DW_LIVE = 'V2RETAIL.AKS_GOLD.GLD_MONTH_PLAN_DAY_WISE_LIVE';
const P_DW = requirePermission('aks_dw_plan:view');
const YM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
let monthsMemo = null;

router.get('/day-wise-festival-split/options', requireAuth, P_DW, asyncHandler(async (req, res) => {
  if (!monthsMemo || Date.now() - monthsMemo.at > 10 * 60 * 1000) {
    const rows = await sf.query(`SELECT DISTINCT TO_CHAR(DATE_TRUNC('month', CAL_DATE), 'YYYY-MM') AS YM FROM ${DW_LIVE} ORDER BY 1`, {}, { timeout: 300 });
    monthsMemo = { at: Date.now(), months: rows.map(r => r.YM) };
  }
  const stores = await sf.query(`SELECT DISTINCT p.ST_CD, d.ST_NM FROM (SELECT DISTINCT ST_CD FROM ${STORE}) p
    LEFT JOIN (SELECT UPPER(TRIM(ST_CD)) ST_CD, MAX(ST_NM) ST_NM FROM ${STORE} GROUP BY 1) d ON d.ST_CD = UPPER(TRIM(p.ST_CD))
    WHERE p.ST_CD IS NOT NULL ORDER BY 1`);
  res.json({ months: monthsMemo.months, stores });
}));

function splitWhere(q) {
  const where = [], p = {};
  const list = v => String(v || '').split(',').map(s => s.trim()).filter(Boolean);
  const sts = list(q.st_cd).map(normStore);
  const yms = list(q.month).filter(m => YM_RE.test(m));
  if (sts.length) { p.sts = JSON.stringify(sts); where.push(`ST_CD IN (SELECT value::VARCHAR FROM TABLE(FLATTEN(INPUT => PARSE_JSON(@sts))))`); }
  if (yms.length) { p.yms = JSON.stringify(yms.map(m => `${m}-01`)); where.push(`MONTH_DATE IN (SELECT value::DATE FROM TABLE(FLATTEN(INPUT => PARSE_JSON(@yms))))`); }
  if (!sts.length && !yms.length) return { error: 'Pick at least one store or one month' };
  const status = String(q.status || '').toUpperCase();
  if (status === 'FESTIVAL' || status === 'NON-FESTIVAL') { p.status = status; where.push('STATUS = @status'); }
  for (const [k, col] of [['seg', 'SEG'], ['div', 'DIV'], ['sub_div', 'SUB_DIV'], ['maj_cat', 'MAJ_CAT']]) {
    const v = list(q[k]);
    if (v.length) { p[k] = JSON.stringify(v); where.push(`${col} IN (SELECT value::VARCHAR FROM TABLE(FLATTEN(INPUT => PARSE_JSON(@${k}))))`); }
  }
  if (q.search) { p.q = `%${String(q.search).trim()}%`; where.push('(ST_CD ILIKE @q OR ST_NM ILIKE @q OR MAJ_CAT ILIKE @q OR FESTIVAL_NAME ILIKE @q)'); }
  return { sql: `WHERE ${where.join(' AND ')}`, p };
}
const num = v => (v == null ? null : Number(v));
const SPLIT_COLS = `ST_CD, ST_NM, SEG, DIV, SUB_DIV, MAJ_CAT, MONTH, FESTIVAL_NAME, STATUS, DAYS, MASTER_LINK,
  SSN, SSN_PERIOD, BGT_STR_SALE_Q, BGT_STR_SALE_V, AVG_BGT_SALE_Q, AVG_BGT_SALE_V, SSN_AVG_Q, SSN_AVG_V, D_GROWTH_Q, D_GROWTH_V, STATUS_ORD,
  TO_CHAR(MONTH_DATE, 'YYYY-MM') AS YM`;
const SPLIT_ORDER = `ORDER BY ST_CD, MONTH_DATE, SEG, DIV, SUB_DIV, MAJ_CAT, STATUS_ORD`;   // FESTIVAL before NON-FESTIVAL

router.get('/day-wise-festival-split', requireAuth, P_DW, asyncHandler(async (req, res) => {
  const w = splitWhere(req.query);
  if (w.error) return res.status(400).json({ error: w.error });
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 1000);
  const page  = Math.max(parseInt(req.query.page, 10) || 1, 1);
  // one scan: the page + the totals of the whole filtered set
  const rows = await sf.query(`
    WITH b AS (SELECT ${SPLIT_COLS}, MONTH_DATE FROM ${SPLIT} ${w.sql})
    SELECT b.*, t.TOTAL, t.T_Q, t.T_V, t.F_DAYS_V, t.N_DAYS_V
      FROM b, (SELECT COUNT(*) TOTAL, SUM(BGT_STR_SALE_Q) T_Q, SUM(BGT_STR_SALE_V) T_V,
                      SUM(IFF(STATUS = 'FESTIVAL', BGT_STR_SALE_V, 0)) F_DAYS_V,
                      SUM(IFF(STATUS = 'NON-FESTIVAL', BGT_STR_SALE_V, 0)) N_DAYS_V FROM b) t
     ${SPLIT_ORDER} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, w.p, { timeout: 600 });
  const t = rows[0] || {};
  res.json({
    rows: rows.map(r => ({ ST_CD: r.ST_CD, ST_NM: r.ST_NM, SEG: r.SEG, DIV: r.DIV, SUB_DIV: r.SUB_DIV, MAJ_CAT: r.MAJ_CAT,
      MONTH: r.MONTH, YM: r.YM, FESTIVAL_NAME: r.FESTIVAL_NAME, STATUS: r.STATUS, DAYS: Number(r.DAYS), SSN: r.SSN, SSN_PERIOD: r.SSN_PERIOD,
      MASTER_LINK: r.MASTER_LINK, BGT_STR_SALE_Q: Number(r.BGT_STR_SALE_Q) || 0, BGT_STR_SALE_V: Number(r.BGT_STR_SALE_V) || 0,
      AVG_BGT_SALE_Q: num(r.AVG_BGT_SALE_Q), AVG_BGT_SALE_V: num(r.AVG_BGT_SALE_V), SSN_AVG_Q: num(r.SSN_AVG_Q), SSN_AVG_V: num(r.SSN_AVG_V), D_GROWTH_Q: num(r.D_GROWTH_Q), D_GROWTH_V: num(r.D_GROWTH_V) })),
    total: Number(t.TOTAL || 0), page, limit,
    totals: { BGT_STR_SALE_Q: Number(t.T_Q) || 0, BGT_STR_SALE_V: Number(t.T_V) || 0,
      FESTIVAL_V: Number(t.F_DAYS_V) || 0, NON_FESTIVAL_V: Number(t.N_DAYS_V) || 0 },
  });
}));

/* Export in the user's layout: row 1 a 'BGT' band over the two measures, row 2 the
   headers, MASTER = a HYPERLINK to that store's festival dates in the portal. */
router.get('/day-wise-festival-split/export', requireAuth, P_DW, asyncHandler(async (req, res) => {
  const XLSX = require('xlsx');
  const w = splitWhere(req.query);
  if (w.error) return res.status(400).json({ error: w.error });
  const rows = await sf.query(`SELECT ${SPLIT_COLS} FROM ${SPLIT} ${w.sql} ${SPLIT_ORDER}`, w.p, { timeout: 900 });
  if (rows.length > 1000000) return res.status(413).json({ error: `${rows.length.toLocaleString('en-IN')} rows — too many for one sheet. Narrow the stores or months.` });
  // the portal's own origin, so the link opens on whichever host the user is on
  let origin = '';
  try { origin = new URL(req.get('origin') || req.get('referer') || '').origin; } catch (_) { origin = ''; }
  if (!origin && req.get('x-forwarded-host')) origin = `${req.get('x-forwarded-proto') || 'http'}://${req.get('x-forwarded-host')}`;
  const H = ['ST-CD', 'ST-NM', 'SEG', 'DIV', 'SUB-DIV', 'MAJCAT', 'MONTH', 'FESTIVAL NAME', 'STATUS', 'DAYS', 'MASTER', 'SSN', 'SSN PERIOD',
    'BGT SALE QTY', 'BGT SALE VAL', 'AVG BGT SALE QTY', 'AVG BGT SALE VAL', 'SSN AVG QTY', 'SSN AVG VAL', 'D GROWTH QTY %', 'D GROWTH VAL %'];
  const band = Array(H.length).fill(''); band[13] = 'BGT';
  const pv = v => (v == null ? '' : Number(v));
  const aoa = [band, H,
    ...rows.map(r => [r.ST_CD, r.ST_NM, r.SEG, r.DIV, r.SUB_DIV, r.MAJ_CAT, r.MONTH, r.FESTIVAL_NAME || '', r.STATUS,
      Number(r.DAYS), r.MASTER_LINK ? 'FESTIVAL MASTER' : '', r.SSN || '', r.SSN_PERIOD || '', Number(r.BGT_STR_SALE_Q) || 0, Number(r.BGT_STR_SALE_V) || 0,
      pv(r.AVG_BGT_SALE_Q), pv(r.AVG_BGT_SALE_V), pv(r.SSN_AVG_Q), pv(r.SSN_AVG_V), pv(r.D_GROWTH_Q), pv(r.D_GROWTH_V)])];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!merges'] = [{ s: { r: 0, c: 13 }, e: { r: 0, c: 20 } }];
  ws['!cols'] = [8, 22, 10, 12, 14, 18, 9, 34, 14, 6, 18, 7, 18, 14, 16, 15, 15, 13, 13, 15, 15].map(wch => ({ wch }));
  rows.forEach((r, i) => {
    if (!r.MASTER_LINK) return;
    const cell = ws[XLSX.utils.encode_cell({ r: i + 2, c: 10 })];
    if (cell) cell.l = { Target: `${origin}${r.MASTER_LINK}`, Tooltip: `Festival dates of ${r.ST_CD}` };
  });
  for (let i = 0; i < rows.length; i++) {
    for (const c of [13, 14, 15, 16, 17, 18, 19, 20]) {     // D GROWTH is already a %: 33.5 -> 33.50%
      const cell = ws[XLSX.utils.encode_cell({ r: i + 2, c })]; if (cell && cell.t === 'n') cell.z = c >= 19 ? '0.00"%"' : '#,##0.00';
    }
  }
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'FESTIVAL SPLIT');
  sendXlsx(res, wb, `DAY_WISE_FESTIVAL_SPLIT_${new Date().toISOString().slice(0, 10)}.xlsx`);
}));

module.exports = router;
module.exports.importStoreFestival = importStoreFestival;
module.exports._test = { parseDate, normName, nameError, validateRows };
