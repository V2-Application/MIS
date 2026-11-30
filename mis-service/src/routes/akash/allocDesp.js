'use strict';
/* ============================================================================
   akash/allocDesp.js — AKASH SIR MODULE : Planning > Open Stock > Alloc Desp
   ----------------------------------------------------------------------------
   Mounted under /api/aks-upload (an existing prefix, so no api-gateway edit).
   Bulk-uploaded allocation despatch per Store x MAJ_CAT x Month (user, 27-Oct-2026);
   tables in db-scripts/522, permissions in db-scripts/523.

     GET  /alloc-desp            the table: ?page&limit&search&month&sort&dir
     POST /alloc-desp/upload     bulk upload (xlsx / xlsb / csv), see below
     GET  /alloc-desp/uploads    the upload log, newest first
     GET  /alloc-desp/history    what uploads changed: ?uploadId&search&page&limit
     GET  /alloc-desp/template   an empty .xlsx with the headers

   AN UPLOAD, ONE KEY = ST_CD x MAJ_CAT (24-Nov-2026, db-scripts/569; month is not in the key):
     * a key not in ALLOC_DESP is INSERTED; a key already there is UPDATED with the
       file's values; a key sent with the same values is left alone (UNCHANGED);
     * FULL REPLACE: a key in the table that the file does not have is DELETED.
       A rejected row whose key could be read keeps that key (it is not deleted);
     * MONTH is optional: stored as information (MONTH_YEAR / MONTH_ID) when the file has it;
     * a value column missing from the file leaves that column as it is; a blank
       cell in a column the file has writes NULL;
     * the same key twice in one file: the LAST row wins (counted as duplicates);
     * every insert / update / delete is written to ALLOC_DESP_HIST with old and new values
       and the columns that changed; every upload to ALLOC_DESP_UPLOAD_LOG.
   The history and the merge run in ONE transaction, so the history always says
   exactly what the table took.
   ============================================================================ */

const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const XLSX = require('xlsx');

const sf = require('../../db/snowflake');
const { requireAuth } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');

const router = express.Router();
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 200 * 1024 * 1024 } });

const P_VIEW = [requireAuth, requirePermission('aks_alloc_desp:view')];
const P_UPLOAD = [requireAuth, requirePermission('aks_alloc_desp:upload')];

const O = 'V2RETAIL.AKS_OPS';
const T = `${O}.ALLOC_DESP`;
const T_HIST = `${O}.ALLOC_DESP_HIST`;
const T_LOG = `${O}.ALLOC_DESP_UPLOAD_LOG`;
const T_STG = `${O}.ALLOC_DESP_STG`;
const NOW_IST = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ";

const sqlStr = v => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
const actor = req => (req.user && (req.user.username || req.user.name)) || 'system';
const VALS = ['DESP_Q', 'DESP_V', 'ACC_DENSITY', 'FIXTURE'];   // FIXTURE: 17-Nov-2026, db-scripts/555

/* Header -> field. Headers are matched with case, spaces, '-' and '_' ignored. */
const ALIASES = {
  ST_CD: ['STCD', 'STORECODE', 'STORECD', 'STORE', 'SITE', 'SITECODE'],
  MAJ_CAT: ['MAJCAT', 'MAJORCATEGORY', 'MAJORCAT', 'MAJCATEGORY'],
  MONTH: ['MONTH', 'MONTHYEAR', 'MONTHYR', 'MONYEAR', 'MONTHNAME', 'MTH'],
  DESP_Q: ['DESPQ', 'DESPQTY', 'DESPATCHQ', 'DESPATCHQTY', 'DESPQUANTITY', 'DISPATCHQ', 'DISPATCHQTY'],
  DESP_V: ['DESPV', 'DESPVAL', 'DESPVALUE', 'DESPATCHV', 'DESPATCHVALUE', 'DISPATCHV', 'DISPATCHVALUE'],
  ACC_DENSITY: ['ACCDENSITY', 'ACCDEN', 'DENSITY'],
  FIXTURE: ['FIXTURE', 'FIXTURES', 'FIX', 'FIXTUREQ', 'FIXTUREQTY', 'FIXQ', 'FIXQTY'],
};
const normHdr = h => String(h == null ? '' : h).toUpperCase().replace(/[^A-Z0-9]/g, '');

const MONS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const monthOut = (y, m) => (y >= 2000 && y <= 2100 && m >= 1 && m <= 12
  ? { my: `${MONS[m - 1]}-${y}`, id: y * 100 + m } : null);
const yr = s => { const n = Number(s); return s.length === 2 ? 2000 + n : n; };
/* A month cell -> { my: 'OCT-2026', id: 202610 }, or null. Takes Excel dates, OCT-2026, Oct-26,
   October 2026, 2026-10(-01), 10/2026, 10-2026, 01-10-2026 / 01/10/2026 (day first). */
function parseMonth(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') {
    if (v > 20000 && v < 80000) {   // an Excel date serial
      const d = XLSX.SSF.parse_date_code(v);
      return d ? monthOut(d.y, d.m) : null;
    }
    if (v >= 200001 && v <= 210012) return monthOut(Math.floor(v / 100), v % 100);   // 202610
    return null;
  }
  if (v instanceof Date) return monthOut(v.getFullYear(), v.getMonth() + 1);
  const s = String(v).trim().toUpperCase();
  let m = s.match(/^([A-Z]{3})[A-Z]*[\s\-/'.]*(\d{4}|\d{2})$/);
  if (m) { const i = MONS.indexOf(m[1]); return i < 0 ? null : monthOut(yr(m[2]), i + 1); }
  m = s.match(/^(\d{4})[-/.](\d{1,2})(?:[-/.]\d{1,2})?$/);
  if (m) return monthOut(Number(m[1]), Number(m[2]));
  m = s.match(/^(\d{1,2})[-/.](\d{4})$/);
  if (m) return monthOut(Number(m[2]), Number(m[1]));
  m = s.match(/^\d{1,2}[-/.](\d{1,2})[-/.](\d{4})$/);
  if (m) return monthOut(Number(m[2]), Number(m[1]));
  m = s.match(/^(\d{4})(\d{2})$/);
  if (m) return monthOut(Number(m[1]), Number(m[2]));
  return null;
}
/* A number cell: blank -> null, '1,234.5' -> 1234.5, anything else -> NaN (rejected). */
function parseNum(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  const s = String(v).trim().replace(/,/g, '');
  if (!s || s === '-') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

/* The first sheet's rows, the header found in its first 30 rows. */
function readFile(file) {
  const wb = XLSX.read(file.buffer, { type: 'buffer', cellDates: false, raw: false, sheets: 0 });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  if (!sheet) throw Object.assign(new Error('The file has no readable sheet.'), { status: 400 });
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null, blankrows: false });
  for (let r = 0; r < Math.min(rows.length, 30); r++) {
    const map = {};
    (rows[r] || []).forEach((h, i) => {
      const n = normHdr(h);
      for (const [f, al] of Object.entries(ALIASES)) if (map[f] === undefined && (n === f.replace(/_/g, '') || al.includes(n))) map[f] = i;
    });
    if (map.ST_CD !== undefined && map.MAJ_CAT !== undefined) return { rows, hdr: r, map };
  }
  throw Object.assign(new Error('No header row found in the first 30 rows. Needed: ST_CD, MAJ_CAT '
    + '(MONTH optional; and any of DESP_Q, DESP_V, ACC_DENSITY, FIXTURE).'), { status: 400 });
}

/* ── POST /alloc-desp/upload ──────────────────────────────────────────────── */
router.post('/alloc-desp/upload', ...P_UPLOAD, upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
  const user = actor(req);
  const uploadId = crypto.randomUUID();
  const fileName = String(req.file.originalname || 'upload').slice(0, 500);
  await sf.query(`INSERT INTO ${T_LOG} (UPLOAD_ID, FILE_NAME, STATUS, UPLOADED_BY, STARTED_AT)
                  SELECT ${sqlStr(uploadId)}, ${sqlStr(fileName)}, 'RUNNING', ${sqlStr(user)}, ${NOW_IST}`);
  const fail = async (msg, extra = {}) => {
    await sf.query(`UPDATE ${T_LOG} SET STATUS = 'FAILED', ERROR_MSG = ${sqlStr(String(msg).slice(0, 3900))},
                    FINISHED_AT = ${NOW_IST} WHERE UPLOAD_ID = ${sqlStr(uploadId)}`).catch(() => {});
    return { uploadId, status: 'FAILED', error: msg, ...extra };
  };

  let parsed;
  try { parsed = readFile(req.file); } catch (e) { return res.status(e.status || 400).json(await fail(e.message)); }
  const { rows, hdr, map } = parsed;
  const has = Object.fromEntries(VALS.map(c => [c, map[c] !== undefined]));
  const hasMonth = map.MONTH !== undefined;
  if (!VALS.some(c => has[c])) {
    return res.status(400).json(await fail('The file has none of DESP_Q, DESP_V, ACC_DENSITY, FIXTURE — nothing to upload.'));
  }

  // validate, last row of a key wins
  const errors = [];
  const keyed = new Map();
  const keep = new Map();   // rejected rows whose key was readable: never deleted by this upload
  let read = 0, rejected = 0, dup = 0;
  for (let r = hdr + 1; r < rows.length; r++) {
    const row = rows[r] || [];
    if (!row.some(v => v != null && String(v).trim() !== '')) continue;
    read++;
    const st = String(row[map.ST_CD] ?? '').trim().toUpperCase();
    const mc = String(row[map.MAJ_CAT] ?? '').trim().toUpperCase();
    const moCell = hasMonth ? row[map.MONTH] : null;
    const moBlank = moCell == null || String(moCell).trim() === '';
    const mo = moBlank ? null : parseMonth(moCell);
    const vals = Object.fromEntries(VALS.map(c => [c, has[c] ? parseNum(row[map[c]]) : null]));
    const bad = [];
    if (!st) bad.push('ST_CD blank');
    if (!mc) bad.push('MAJ_CAT blank');
    if (!moBlank && !mo) bad.push(`MONTH '${moCell}' not understood`);
    for (const c of VALS) if (Number.isNaN(vals[c])) bad.push(`${c} '${row[map[c]]}' is not a number`);
    if (st.length > 20 || mc.length > 100) bad.push('ST_CD / MAJ_CAT too long');
    if (bad.length) {
      rejected++;
      if (errors.length < 20) errors.push(`Row ${r + 1}: ${bad.join('; ')}`);
      if (st && mc && st.length <= 20 && mc.length <= 100) {
        keep.set(`${st}|${mc}`, [uploadId, st, mc, null, null, null, null, null, null, true]);
      }
      continue;
    }
    const k = `${st}|${mc}`;
    if (keyed.has(k)) { dup++; keyed.delete(k); }
    keyed.set(k, [uploadId, st, mc, mo ? mo.my : null, mo ? mo.id : null, vals.DESP_Q, vals.DESP_V, vals.ACC_DENSITY, vals.FIXTURE, false]);
  }
  for (const k of keyed.keys()) keep.delete(k);   // a later good row of the same key is the one merged
  const fileMonths = [...new Set([...keyed.values()].map(v => v[3]).filter(Boolean))];
  const valid = keyed.size;
  const base = { uploadId, file: fileName, total: read, failed: rejected, duplicates: dup, errors, columns: VALS.filter(c => has[c]), months: fileMonths };
  if (!valid) {
    return res.status(400).json(await fail(`No valid rows (${read} read, ${rejected} rejected).`, base));
  }

  try {
    await sf.bulkLoad({
      table: T_STG,
      columns: ['UPLOAD_ID', 'ST_CD', 'MAJ_CAT', 'MONTH_YEAR', 'MONTH_ID', 'DESP_Q', 'DESP_V', 'ACC_DENSITY', 'FIXTURE', 'IS_REJECTED'],
      rows: [...keyed.values(), ...keep.values()],
      deleteWhere: `UPLOAD_ID = ${sqlStr(uploadId)}`,
    });

    // the value each column ends up with: the file's, or the table's when the file has no such column
    const nv = c => (has[c] ? `s.${c}` : `t.${c}`);
    const diff = c => `NOT EQUAL_NULL(t.${c}, ${nv(c)})`;
    const monthDiff = 'NOT EQUAL_NULL(t.MONTH_YEAR, s.MONTH_YEAR)';
    const changed = [...VALS.filter(c => has[c]).map(diff), ...(hasMonth ? [monthDiff] : [])].join(' OR ');
    const S = `(SELECT * FROM ${T_STG} WHERE UPLOAD_ID = ${sqlStr(uploadId)} AND NOT COALESCE(IS_REJECTED, FALSE))`;
    const S_ALL = `(SELECT * FROM ${T_STG} WHERE UPLOAD_ID = ${sqlStr(uploadId)})`;
    const on = 't.ST_CD = s.ST_CD AND t.MAJ_CAT = s.MAJ_CAT';
    // full replace: table keys the file (incl. rejected-but-keyed rows) does not have
    const GONE = `NOT EXISTS (SELECT 1 FROM ${S_ALL} s WHERE ${on})`;
    const counts = await sf.transaction(async (x) => {
      await x(`INSERT INTO ${T_HIST} (UPLOAD_ID, ACTION, ST_CD, MAJ_CAT, MONTH_YEAR,
                 OLD_DESP_Q, NEW_DESP_Q, OLD_DESP_V, NEW_DESP_V, OLD_ACC_DENSITY, NEW_ACC_DENSITY, OLD_FIXTURE, NEW_FIXTURE,
                 CHANGED_COLS, CHANGED_AT, CHANGED_BY)
               SELECT ${sqlStr(uploadId)}, 'DELETE', t.ST_CD, t.MAJ_CAT, t.MONTH_YEAR,
                      t.DESP_Q, NULL, t.DESP_V, NULL, t.ACC_DENSITY, NULL, t.FIXTURE, NULL,
                      'NOT IN FILE', ${NOW_IST}, ${sqlStr(user)}
               FROM ${T} t WHERE ${GONE}`);
      await x(`DELETE FROM ${T} t WHERE ${GONE}`);
      await x(`INSERT INTO ${T_HIST} (UPLOAD_ID, ACTION, ST_CD, MAJ_CAT, MONTH_YEAR,
                 OLD_DESP_Q, NEW_DESP_Q, OLD_DESP_V, NEW_DESP_V, OLD_ACC_DENSITY, NEW_ACC_DENSITY, OLD_FIXTURE, NEW_FIXTURE,
                 CHANGED_COLS, CHANGED_AT, CHANGED_BY)
               SELECT s.UPLOAD_ID, IFF(t.ST_CD IS NULL, 'INSERT', 'UPDATE'), s.ST_CD, s.MAJ_CAT, ${hasMonth ? 's.MONTH_YEAR' : 't.MONTH_YEAR'},
                      t.DESP_Q, ${nv('DESP_Q')}, t.DESP_V, ${nv('DESP_V')}, t.ACC_DENSITY, ${nv('ACC_DENSITY')}, t.FIXTURE, ${nv('FIXTURE')},
                      IFF(t.ST_CD IS NULL, 'NEW ROW', ARRAY_TO_STRING(ARRAY_CONSTRUCT_COMPACT(
                        ${VALS.map(c => (has[c] ? `IFF(${diff(c)}, '${c}', NULL)` : 'NULL')).join(', ')},
                        ${hasMonth ? `IFF(${monthDiff}, 'MONTH', NULL)` : 'NULL'}), ', ')),
                      ${NOW_IST}, ${sqlStr(user)}
               FROM ${S} s LEFT JOIN ${T} t ON ${on}
               WHERE t.ST_CD IS NULL OR ${changed}`);
      await x(`MERGE INTO ${T} t USING ${S} s ON ${on}
               WHEN MATCHED AND (${changed}) THEN UPDATE SET
                 ${VALS.filter(c => has[c]).map(c => `${c} = s.${c}`).join(', ')},
                 ${hasMonth ? 'MONTH_YEAR = s.MONTH_YEAR, MONTH_ID = s.MONTH_ID, ' : ''}UPDATED_AT = ${NOW_IST}, UPDATED_BY = ${sqlStr(user)}, LAST_UPLOAD_ID = s.UPLOAD_ID
               WHEN NOT MATCHED THEN INSERT (ST_CD, MAJ_CAT, MONTH_YEAR, MONTH_ID, DESP_Q, DESP_V, ACC_DENSITY, FIXTURE,
                 CREATED_AT, CREATED_BY, UPDATED_AT, UPDATED_BY, LAST_UPLOAD_ID)
               VALUES (s.ST_CD, s.MAJ_CAT, s.MONTH_YEAR, s.MONTH_ID, s.DESP_Q, s.DESP_V, s.ACC_DENSITY, s.FIXTURE,
                 ${NOW_IST}, ${sqlStr(user)}, ${NOW_IST}, ${sqlStr(user)}, s.UPLOAD_ID)`);
      const c = await x(`SELECT COUNT_IF(ACTION = 'INSERT') AS INS, COUNT_IF(ACTION = 'UPDATE') AS UPD,
                                COUNT_IF(ACTION = 'DELETE') AS DEL
                         FROM ${T_HIST} WHERE UPLOAD_ID = ${sqlStr(uploadId)}`);
      await x(`DELETE FROM ${T_STG} WHERE UPLOAD_ID = ${sqlStr(uploadId)}`);
      return (c && c[0]) || {};
    }, { timeout: 1800 });
    const ins = Number(counts.INS || 0), upd = Number(counts.UPD || 0), del = Number(counts.DEL || 0), same = valid - ins - upd;
    const status = rejected ? 'PARTIAL' : 'COMPLETED';
    await sf.query(`UPDATE ${T_LOG} SET ROWS_READ = ${read}, ROWS_VALID = ${valid}, ROWS_REJECTED = ${rejected},
                      ROWS_DUP = ${dup}, INSERTED = ${ins}, UPDATED = ${upd}, DELETED = ${del}, UNCHANGED = ${same}, STATUS = ${sqlStr(status)},
                      ERROR_MSG = ${errors.length ? sqlStr(errors.join(' | ').slice(0, 3900)) : 'NULL'}, FINISHED_AT = ${NOW_IST}
                    WHERE UPLOAD_ID = ${sqlStr(uploadId)}`);
    console.log(`[alloc-desp] ${fileName} by ${user}: ${read} read, ${ins} inserted, ${upd} updated, ${del} deleted, ${same} unchanged, ${rejected} rejected`);
    // success = rows the table took (BulkUpload's "Inserted" counter)
    return res.json({ ...base, status, success: ins + upd, valid, inserted: ins, updated: upd, deleted: del, unchanged: same });
  } catch (e) {
    await sf.query(`DELETE FROM ${T_STG} WHERE UPLOAD_ID = ${sqlStr(uploadId)}`).catch(() => {});
    return res.status(500).json(await fail(e.message || String(e), base));
  }
}));

/* ── GET /alloc-desp — the table ──────────────────────────────────────────── */
const GRID_COLS = ['ST_CD', 'MAJ_CAT', 'MONTH_YEAR', 'DESP_Q', 'DESP_V', 'ACC_DENSITY', 'FIXTURE', 'UPDATED_AT', 'UPDATED_BY', 'CREATED_AT'];
/* the grid's filter (search box + month) and sort, shared by the table and its export */
function gridWhere(q) {
  const w = ['TRUE'];
  const s = String(q.search || '').trim().slice(0, 100);
  if (s) w.push(`(ST_CD ILIKE ${sqlStr(`%${s}%`)} OR MAJ_CAT ILIKE ${sqlStr(`%${s}%`)})`);
  const mo = String(q.month || '').trim().toUpperCase();
  if (/^[A-Z]{3}-\d{4}$/.test(mo)) w.push(`MONTH_YEAR = ${sqlStr(mo)}`);
  return { where: w.join(' AND '), month: /^[A-Z]{3}-\d{4}$/.test(mo) ? mo : '' };
}
const gridSort = q => (GRID_COLS.includes(q.sort) ? `${q.sort} ${String(q.dir).toLowerCase() === 'desc' ? 'DESC' : 'ASC'} NULLS LAST`
  : 'ST_CD, MAJ_CAT');

router.get('/alloc-desp', ...P_VIEW, asyncHandler(async (req, res) => {
  const q = req.query;
  const limit = Math.min(1000, Math.max(1, parseInt(q.limit, 10) || 50));
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const sort = gridSort(q);
  const { where } = gridWhere(q);
  const [data, sum, months] = await Promise.all([
    sf.query(`SELECT ${GRID_COLS.map(c => (/_AT$/.test(c) ? `TO_VARCHAR(${c}, 'YYYY-MM-DD HH24:MI') AS ${c}` : c)).join(', ')}
              FROM ${T} WHERE ${where} ORDER BY ${sort} LIMIT ${limit} OFFSET ${(page - 1) * limit}`),
    sf.queryOne(`SELECT COUNT(*) AS N, SUM(DESP_Q) AS DESP_Q, SUM(DESP_V) AS DESP_V, SUM(FIXTURE) AS FIXTURE,
                        COUNT(DISTINCT ST_CD) AS STORES, COUNT(DISTINCT MAJ_CAT) AS MAJ_CATS FROM ${T} WHERE ${where}`),
    sf.query(`SELECT MONTH_YEAR, COUNT(*) AS N FROM ${T} GROUP BY MONTH_YEAR, MONTH_ID ORDER BY MONTH_ID DESC`),
  ]);
  res.json({
    data, total: Number(sum?.N || 0), page, limit,
    summary: { rows: Number(sum?.N || 0), despQ: Number(sum?.DESP_Q || 0), despV: Number(sum?.DESP_V || 0), fixture: Number(sum?.FIXTURE || 0),
               stores: Number(sum?.STORES || 0), majCats: Number(sum?.MAJ_CATS || 0) },
    months: months.map(m => ({ month: m.MONTH_YEAR, rows: Number(m.N) })),
  });
}));

/* ── GET /alloc-desp/export — the table as .xlsx (24-Nov-2026) ─────────────────
   Every row matching the grid's search + month (not just the page shown), streamed by
   utils/streamTableXlsx: numbers stay numbers, a new sheet past 1,000,000 rows. */
router.get('/alloc-desp/export', ...P_VIEW, asyncHandler(async (req, res) => {
  const { streamTableXlsx } = require('../../utils/streamTableXlsx');
  const { where, month } = gridWhere(req.query);
  const labels = { MONTH_YEAR: 'MONTH', DESP_Q: 'DESP Q', DESP_V: 'DESP V', ACC_DENSITY: 'ACC DENSITY',
                   UPDATED_AT: 'UPDATED', UPDATED_BY: 'UPDATED BY', CREATED_AT: 'CREATED' };
  try {
    await streamTableXlsx(res, {
      sql: `SELECT ${GRID_COLS.map(c => (/_AT$/.test(c) ? `TO_VARCHAR(${c}, 'YYYY-MM-DD HH24:MI') AS ${c}` : c)).join(', ')}
            FROM ${T} WHERE ${where} ORDER BY ${gridSort(req.query)}`,
      headers: GRID_COLS.map(c => labels[c] || c),
      mapRow: r => GRID_COLS.map(c => (r[c] != null && /^(DESP_Q|DESP_V|ACC_DENSITY|FIXTURE)$/.test(c) ? Number(r[c]) : r[c])),
      sheetName: 'ALLOC_DESP',
      filename: `ALLOC_DESP${month ? `_${month}` : ''}.xlsx`,
      streamOpts: { timeout: 1800 },
    });
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
}));

/* ── GET /alloc-desp/uploads — the upload log ─────────────────────────────── */
router.get('/alloc-desp/uploads', ...P_VIEW, asyncHandler(async (req, res) => {
  const rows = await sf.query(`SELECT UPLOAD_ID, FILE_NAME, ROWS_READ, ROWS_VALID, ROWS_REJECTED, ROWS_DUP,
                                      INSERTED, UPDATED, DELETED, UNCHANGED, STATUS, ERROR_MSG, UPLOADED_BY,
                                      TO_VARCHAR(STARTED_AT, 'YYYY-MM-DD HH24:MI:SS') AS STARTED_AT,
                                      TO_VARCHAR(FINISHED_AT, 'YYYY-MM-DD HH24:MI:SS') AS FINISHED_AT
                               FROM ${T_LOG} ORDER BY STARTED_AT DESC LIMIT 200`);
  res.json({ data: rows });
}));

/* ── GET /alloc-desp/history — what uploads changed ───────────────────────── */
router.get('/alloc-desp/history', ...P_VIEW, asyncHandler(async (req, res) => {
  const q = req.query;
  const limit = Math.min(1000, Math.max(1, parseInt(q.limit, 10) || 50));
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const w = ['TRUE'];
  const id = String(q.uploadId || '').trim();
  if (/^[0-9a-f-]{36}$/i.test(id)) w.push(`h.UPLOAD_ID = ${sqlStr(id)}`);
  const act = String(q.action || '').toUpperCase();
  if (act === 'INSERT' || act === 'UPDATE' || act === 'DELETE') w.push(`h.ACTION = '${act}'`);
  const s = String(q.search || '').trim().slice(0, 100);
  if (s) w.push(`(h.ST_CD ILIKE ${sqlStr(`%${s}%`)} OR h.MAJ_CAT ILIKE ${sqlStr(`%${s}%`)} OR h.MONTH_YEAR ILIKE ${sqlStr(`%${s}%`)})`);
  const where = w.join(' AND ');
  const [data, cnt] = await Promise.all([
    sf.query(`SELECT h.HIST_ID, h.UPLOAD_ID, l.FILE_NAME, h.ACTION, h.ST_CD, h.MAJ_CAT, h.MONTH_YEAR,
                     h.OLD_DESP_Q, h.NEW_DESP_Q, h.OLD_DESP_V, h.NEW_DESP_V, h.OLD_ACC_DENSITY, h.NEW_ACC_DENSITY, h.OLD_FIXTURE, h.NEW_FIXTURE,
                     h.CHANGED_COLS, TO_VARCHAR(h.CHANGED_AT, 'YYYY-MM-DD HH24:MI:SS') AS CHANGED_AT, h.CHANGED_BY
              FROM ${T_HIST} h LEFT JOIN ${T_LOG} l ON l.UPLOAD_ID = h.UPLOAD_ID
              WHERE ${where} ORDER BY h.HIST_ID DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`),
    sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_HIST} h WHERE ${where}`),
  ]);
  res.json({ data, total: Number(cnt?.N || 0), page, limit });
}));

/* ── GET /alloc-desp/template ─────────────────────────────────────────────── */
router.get('/alloc-desp/template', ...P_VIEW, (req, res) => {
  const ws = XLSX.utils.aoa_to_sheet([
    ['ST_CD', 'MAJ_CAT', 'MONTH', 'DESP_Q', 'DESP_V', 'ACC_DENSITY', 'FIXTURE'],
    ['HA10', 'M_W_SHIRT_FS', 'OCT-2026', 120, 54000, 2.5, 4],
  ]);
  ws['!cols'] = [12, 20, 12, 12, 14, 14, 12].map(wch => ({ wch }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'ALLOC_DESP');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="ALLOC_DESP_template.xlsx"');
  res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
});

module.exports = router;
module.exports._test = { parseMonth, parseNum };
