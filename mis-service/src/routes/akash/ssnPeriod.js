'use strict';
/* ============================================================================
   akash/ssnPeriod.js — Master Data > SSN Period  (user, 27-Nov-2026)
   ----------------------------------------------------------------------------
   The season calendar AKS_SILVER.SLV_SSN_PERIOD (db-scripts/590):
   SSN | START_MONTH | END_MONTH (1..12; END < START wraps the year end, e.g.
   SSN-4 = NOV..JAN). VW_SSN_MONTH maps each month 1..12 to its SSN.

   The table is small (a handful of rows) and only valid as a whole, so the page
   edits it as a grid and saves ALL rows at once:

     GET  /ssn-period            rows + month map (which SSN owns each month)
     PUT  /ssn-period            { rows: [{ SSN_ID?, SSN, START_MONTH, END_MONTH, DESCRIPTION }] }
                                 replaces the table (rows left out are deleted)
     GET  /ssn-period/export     xlsx

   Validation (whole set): 1..12 rows; SSN 'SSN-1' style text, unique ignoring
   case/spaces; months 1..12; every month in EXACTLY one SSN (no overlap, no gap).
   Permission: aks_md_festival (view / export / manage), same as Store Festival.
   Mounted under /api/aks-upload.
   ========================================================================== */
const express = require('express');
const sf      = require('../../db/snowflake');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');

const router = express.Router();
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const TBL = 'V2RETAIL.AKS_SILVER.SLV_SSN_PERIOD';
const P_VIEW   = requirePermission('aks_md_festival:view');
const P_EXPORT = requirePermission('aks_md_festival:export');
const P_MANAGE = requirePermission('aks_md_festival:manage');

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const userOf = req => (req.user && (req.user.username || req.user.email)) || 'system';

/* months covered by START..END, wrap-aware: (11, 1) -> [11, 12, 1] */
function monthsOf(a, b) {
  const out = [];
  for (let m = a; ; m = m % 12 + 1) { out.push(m); if (m === b || out.length > 12) break; }
  return out;
}
const normSsn = v => String(v == null ? '' : v).normalize('NFKC').replace(/[‐-―−]/g, '-').trim().replace(/\s+/g, '-').replace(/-+/g, '-').toUpperCase();
const SSN_OK = /^[A-Z0-9][A-Z0-9_-]{0,19}$/;
function toMonth(v) {
  if (v == null || v === '') return null;
  if (/^\d{1,2}$/.test(String(v).trim())) { const n = +v; return n >= 1 && n <= 12 ? n : null; }
  const i = MONTHS.indexOf(String(v).trim().toUpperCase().slice(0, 3));
  return i < 0 ? null : i + 1;
}

/* Validate the whole set. Returns { rows, errors[], map } — map[month] = SSN. */
function validateSet(input) {
  const errors = [];
  if (!Array.isArray(input) || !input.length) return { errors: ['Add at least one SSN'] };
  if (input.length > 12) return { errors: ['At most 12 SSN rows (one per month)'] };
  const seen = new Map(), owner = {};
  const rows = input.map((r, i) => {
    const n = i + 1, SSN = normSsn(r.SSN);
    const a = toMonth(r.START_MONTH), b = toMonth(r.END_MONTH);
    if (!SSN) errors.push(`Row ${n}: SSN is required`);
    else if (!SSN_OK.test(SSN)) errors.push(`Row ${n}: SSN "${SSN}" — letters, digits, - or _ only (max 20)`);
    else if (seen.has(SSN)) errors.push(`Row ${n}: SSN "${SSN}" repeats row ${seen.get(SSN)}`);
    else seen.set(SSN, n);
    if (!a) errors.push(`Row ${n}: START MONTH must be JAN..DEC`);
    if (!b) errors.push(`Row ${n}: END MONTH must be JAN..DEC`);
    if (a && b) for (const m of monthsOf(a, b)) {
      if (owner[m]) errors.push(`Row ${n}: ${MONTHS[m - 1]} is already in ${owner[m]}`);
      else owner[m] = SSN || `row ${n}`;
    }
    const id = r.SSN_ID == null || r.SSN_ID === '' ? null : Number(r.SSN_ID);
    return { SSN_ID: Number.isInteger(id) ? id : null, SSN, START_MONTH: a, END_MONTH: b,
      DESCRIPTION: r.DESCRIPTION ? String(r.DESCRIPTION).trim().slice(0, 300) : null, SORT_ORDER: n };
  });
  const gaps = MONTHS.filter((_, i) => !owner[i + 1]);
  if (gaps.length && !errors.some(e => / is already in /.test(e)))
    errors.push(`Months not in any SSN: ${gaps.join(', ')} — every month must belong to one SSN`);
  return { rows, errors, map: owner };
}

async function readAll() {
  const rows = await sf.query(`SELECT SSN_ID, SSN, START_MONTH, END_MONTH, SORT_ORDER, DESCRIPTION,
      UPDATED_BY, TO_CHAR(COALESCE(UPDATED_AT, CREATED_AT), 'YYYY-MM-DD HH24:MI') AS UPDATED_AT, CREATED_BY
    FROM ${TBL} ORDER BY SORT_ORDER, SSN`);
  return rows.map(r => {
    const a = Number(r.START_MONTH), b = Number(r.END_MONTH), ms = monthsOf(a, b);
    return { SSN_ID: Number(r.SSN_ID), SSN: r.SSN, START_MONTH: a, END_MONTH: b, DESCRIPTION: r.DESCRIPTION,
      MONTHS: ms.length, MONTH_LIST: ms.map(m => MONTHS[m - 1]).join(', '),
      UPDATED_BY: r.UPDATED_BY || r.CREATED_BY, UPDATED_AT: r.UPDATED_AT };
  });
}

router.get('/ssn-period', requireAuth, P_VIEW, asyncHandler(async (req, res) => {
  const rows = await readAll();
  const map = {};
  for (const r of rows) for (const m of monthsOf(r.START_MONTH, r.END_MONTH)) (map[m] = map[m] || []).push(r.SSN);
  res.json({ rows, months: MONTHS.map((name, i) => ({ MONTH_NO: i + 1, MONTH: name, SSN: (map[i + 1] || []).join(', ') || null })) });
}));

let chain = Promise.resolve();   // one save at a time
router.put('/ssn-period', requireAuth, P_MANAGE, asyncHandler(async (req, res) => {
  const v = validateSet(req.body && req.body.rows);
  if (v.errors.length) return res.status(422).json({ error: v.errors[0], errors: v.errors });
  const user = userOf(req);
  const run = chain.then(async () => {
    const existing = new Set((await sf.query(`SELECT SSN_ID FROM ${TBL}`)).map(r => Number(r.SSN_ID)));
    for (const r of v.rows) if (r.SSN_ID != null && !existing.has(r.SSN_ID)) r.SSN_ID = null;   // stale id -> insert
    const keep = v.rows.filter(r => r.SSN_ID != null).map(r => r.SSN_ID);
    await sf.transaction(async (q) => {
      await q(`DELETE FROM ${TBL} WHERE SSN_ID NOT IN (SELECT value::NUMBER FROM TABLE(FLATTEN(INPUT => PARSE_JSON(@k))))`,
        { k: JSON.stringify(keep.length ? keep : [-1]) });
      await q(`MERGE INTO ${TBL} t
               USING (SELECT v.value:I::NUMBER AS SSN_ID, v.value:S::VARCHAR AS SSN, v.value:A::NUMBER AS START_MONTH,
                             v.value:B::NUMBER AS END_MONTH, v.value:O::NUMBER AS SORT_ORDER, v.value:D::VARCHAR AS DESCRIPTION
                        FROM TABLE(FLATTEN(INPUT => PARSE_JSON(@j))) v) s
                  ON t.SSN_ID = s.SSN_ID
               WHEN MATCHED AND (t.SSN <> s.SSN OR t.START_MONTH <> s.START_MONTH OR t.END_MONTH <> s.END_MONTH
                                 OR t.SORT_ORDER <> s.SORT_ORDER OR NOT EQUAL_NULL(t.DESCRIPTION, s.DESCRIPTION))
                 THEN UPDATE SET SSN = s.SSN, START_MONTH = s.START_MONTH, END_MONTH = s.END_MONTH, SORT_ORDER = s.SORT_ORDER,
                      DESCRIPTION = s.DESCRIPTION, UPDATED_BY = @u, UPDATED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ
               WHEN NOT MATCHED THEN INSERT (SSN, START_MONTH, END_MONTH, SORT_ORDER, DESCRIPTION, CREATED_BY, CREATED_AT)
                    VALUES (s.SSN, s.START_MONTH, s.END_MONTH, s.SORT_ORDER, s.DESCRIPTION, @u, CURRENT_TIMESTAMP()::TIMESTAMP_NTZ)`,
        { j: JSON.stringify(v.rows.map(r => ({ I: r.SSN_ID, S: r.SSN, A: r.START_MONTH, B: r.END_MONTH, O: r.SORT_ORDER, D: r.DESCRIPTION }))), u: user });
    });
  });
  chain = run.catch(() => {});
  await run;
  res.json({ ok: true, rows: await readAll() });
}));

router.get('/ssn-period/export', requireAuth, P_EXPORT, asyncHandler(async (req, res) => {
  const XLSX = require('xlsx');
  const rows = await readAll();
  const ws = XLSX.utils.aoa_to_sheet([['SSN', 'START MONTH', 'END MONTH', 'MONTHS', 'DESCRIPTION'],
    ...rows.map(r => [r.SSN, MONTHS[r.START_MONTH - 1], MONTHS[r.END_MONTH - 1], r.MONTH_LIST, r.DESCRIPTION || ''])]);
  ws['!cols'] = [10, 13, 13, 30, 30].map(wch => ({ wch }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'SSN PERIOD');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="SSN_PERIOD_${new Date().toISOString().slice(0, 10)}.xlsx"`);
  res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}));

module.exports = router;
module.exports._test = { validateSet, monthsOf, toMonth };
