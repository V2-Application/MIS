'use strict';
/* ============================================================================
   spDimapurModel.js — SP Masters "Dimapur Model" upload (Snowflake-native)
   ----------------------------------------------------------------------------
   The planners' file is WIDE:   MAJ_CAT | SSN | FY | APR | MAY | ... | MAR
   The table is LONG:            MAJ_CAT, SSN, FY, FY_MONTH, DIMAPUR_MODEL
   (AKS_SILVER.SLV_SP_DIMAPUR_MODEL, db-scripts/417). A LONG file — FY_MONTH and
   DIMAPUR_MODEL columns — is accepted too, so an export can be re-uploaded.

   REPLACE BY FY. Every FY present in the file is replaced in full; other FYs are
   untouched, so 2026-27 and 2027-28 can arrive together or one at a time.
   The file is COPYed into AKS_BRONZE.BRZ_SP_DIMAPUR_MODEL and swapped into Silver
   with ONE INSERT OVERWRITE — a failure part-way leaves Silver as it was.

   Read by ml-engine aks_space_plan_compute.py (DIMAPUR_TABLE) as DIMAPUR MODEL:
   MAX(DIMAPUR_MODEL) by MAJ_CAT for the plan FY and the period's months.
   ========================================================================== */

const XLSX = require('xlsx');
const { randomUUID } = require('crypto');
const sf = require('./snowflake');

const SILVER = `${sf.SCHEMA.SILVER}.SLV_SP_DIMAPUR_MODEL`;
const BRONZE = `${sf.SCHEMA.BRONZE}.BRZ_SP_DIMAPUR_MODEL`;
const FY_MONTHS = ['APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC', 'JAN', 'FEB', 'MAR'];
const FULL_MONTH = {
  APRIL: 'APR', JUNE: 'JUN', JULY: 'JUL', AUGUST: 'AUG', SEPTEMBER: 'SEP', SEPT: 'SEP',
  OCTOBER: 'OCT', NOVEMBER: 'NOV', DECEMBER: 'DEC', JANUARY: 'JAN', FEBRUARY: 'FEB', MARCH: 'MAR',
};

function badRequest(msg, status = 422) {
  const e = new Error(msg); e.status = status; return e;
}

const norm = (h) => String(h ?? '').trim().toUpperCase().replace(/[\s.\-]+/g, '_');

/** 'APR', 'Apr', 'APRIL', 'APR-26' -> 'APR'; anything else -> null. */
function monthOf(h) {
  const u = String(h ?? '').trim().toUpperCase();
  const word = (u.match(/^[A-Z]+/) || [''])[0];
  if (FY_MONTHS.includes(word)) return word;
  return FULL_MONTH[word] || null;
}

/** '2026-27', '2026-2027', '2026/27', 'FY 2026-27' -> '2026-27'; else null. */
function fyOf(v) {
  const m = String(v ?? '').match(/(\d{4})\s*[-/]\s*(\d{2}|\d{4})/);
  if (!m) return null;
  const y1 = Number(m[1]);
  const y2 = Number(m[2].length === 4 ? m[2] : `${String(y1).slice(0, 2)}${m[2]}`);
  if (y2 !== y1 + 1) return null;
  return `${y1}-${String(y2).slice(2)}`;
}

function toNum(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  const s = String(v).trim().replace(/,/g, '');
  if (s === '' || s === '-') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

/** Parse the upload into long rows. Throws a 422 naming the first problems. */
function parseDimapurFile(buf) {
  // Lean read, same rows: only sheet one (the only sheet read) is parsed, and no
  // formatted text / HTML is built - sheet_to_json below reads raw values only,
  // and with cellDates off (the default) cellText only ever fills .w. Not dense:
  // blank rows are kept below, and dense returns them as [] not a row of nulls.
  const wb = XLSX.read(buf, { type: 'buffer', cellText: false, cellHTML: false, sheets: 0 });
  const sheetName = wb.SheetNames[0];
  if (!sheetName) throw badRequest('The file has no sheets.');
  const aoa = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, defval: null, raw: true });

  // Header = first row (of the top 10) carrying MAJ_CAT and FY.
  const hIdx = aoa.slice(0, 10).findIndex(r => {
    const n = (r || []).map(norm);
    return n.includes('MAJ_CAT') && n.includes('FY');
  });
  if (hIdx < 0) throw badRequest('Header row not found: the file needs MAJ_CAT and FY columns '
    + '(then SSN and one column per month APR..MAR).');
  const hdr = aoa[hIdx].map(norm);
  const col = (name) => hdr.indexOf(name);
  const cMc = col('MAJ_CAT'), cSsn = col('SSN'), cFy = col('FY');
  const cMon = col('FY_MONTH'), cVal = col('DIMAPUR_MODEL');
  const monthCols = aoa[hIdx]
    .map((h, i) => ({ i, m: i === cMc || i === cSsn || i === cFy ? null : monthOf(h) }))
    .filter(x => x.m);
  const long = cMon >= 0 && cVal >= 0;
  if (!long && !monthCols.length) {
    throw badRequest('No month columns found. Expected APR, MAY, ... MAR beside MAJ_CAT / SSN / FY.');
  }
  const dupMonth = FY_MONTHS.filter(m => monthCols.filter(x => x.m === m).length > 1);
  if (dupMonth.length) throw badRequest(`Month column(s) repeated in the header: ${dupMonth.join(', ')}.`);

  const out = [];
  const errs = [];
  const seen = new Map();
  let blankCells = 0, dataRows = 0;
  const push = (line, mc, ssn, fy, mon, raw) => {
    const v = toNum(raw);
    if (v === null) { blankCells++; return; }
    if (Number.isNaN(v)) { errs.push(`row ${line} ${mon}: "${raw}" is not a number`); return; }
    const k = `${mc}|${ssn}|${fy}|${mon}`;
    if (seen.has(k)) { errs.push(`row ${line}: ${mc} / ${ssn || '-'} / ${fy} / ${mon} repeats row ${seen.get(k)}`); return; }
    seen.set(k, line);
    out.push({ MAJ_CAT: mc, SSN: ssn, FY: fy, FY_MONTH: mon, DIMAPUR_MODEL: v });
  };

  for (let r = hIdx + 1; r < aoa.length; r++) {
    const row = aoa[r] || [];
    const line = r + 1;                                   // 1-based, as Excel shows it
    const mc = String(row[cMc] ?? '').trim();             // case kept: the engine matches it as-is
    if (!mc) continue;                                    // blank / footer row
    dataRows++;
    const ssn = cSsn >= 0 ? (String(row[cSsn] ?? '').trim().toUpperCase() || null) : null;
    const fy = fyOf(row[cFy]);
    if (!fy) { errs.push(`row ${line}: FY "${row[cFy] ?? ''}" is not like 2026-27`); continue; }
    if (long) {
      const mon = monthOf(row[cMon]);
      if (!mon) { errs.push(`row ${line}: FY_MONTH "${row[cMon] ?? ''}" is not a month`); continue; }
      push(line, mc, ssn, fy, mon, row[cVal]);
    } else {
      for (const { i, m } of monthCols) push(line, mc, ssn, fy, m, row[i]);
    }
    if (errs.length > 50) break;
  }

  if (errs.length) {
    throw badRequest(`${errs.length}${errs.length > 50 ? '+' : ''} problem(s) in the file, nothing loaded: `
      + errs.slice(0, 8).join('; ') + (errs.length > 8 ? '; …' : ''));
  }
  if (!out.length) throw badRequest('No values found under the month columns.');

  const fys = [...new Set(out.map(x => x.FY))].sort();
  return {
    rows: out, fys, sheetName, dataRows, blankCells,
    layout: long ? 'long' : 'wide', months: long ? FY_MONTHS : monthCols.map(x => x.m),
  };
}

// App-server wall clock. CURRENT_TIMESTAMP() would stamp the session zone
// (America/Los_Angeles on this account) into a TIMESTAMP_NTZ column.
function localStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Stage, then replace the file's FYs in Silver in one statement. */
async function loadDimapurModel(parsed, { fileName, user }) {
  const loadId = randomUUID().replace(/-/g, '');
  const src = String(fileName || '').slice(0, 500);
  const by = user || null;
  await sf.bulkLoad({
    table: BRONZE,
    columns: ['MAJ_CAT', 'SSN', 'FY', 'FY_MONTH', 'DIMAPUR_MODEL', 'LOAD_ID', 'SRC_FILE', 'LOADED_BY'],
    rows: parsed.rows.map(r => [r.MAJ_CAT, r.SSN, r.FY, r.FY_MONTH, r.DIMAPUR_MODEL, loadId, src, by]),
  });
  try {
    const before = await sf.query(
      `SELECT FY, COUNT(*) AS N FROM ${SILVER} WHERE FY IN (SELECT DISTINCT FY FROM ${BRONZE} WHERE LOAD_ID = @id) GROUP BY FY`,
      { id: loadId });
    await sf.query(`
      INSERT OVERWRITE INTO ${SILVER} (MAJ_CAT, SSN, FY, FY_MONTH, DIMAPUR_MODEL, LOAD_ID, SRC_FILE, LOADED_BY, LOADED_AT)
      SELECT MAJ_CAT, SSN, FY, FY_MONTH, DIMAPUR_MODEL, LOAD_ID, SRC_FILE, LOADED_BY, LOADED_AT
        FROM ${SILVER}
       WHERE FY NOT IN (SELECT DISTINCT FY FROM ${BRONZE} WHERE LOAD_ID = @id)
      UNION ALL
      SELECT MAJ_CAT, SSN, FY, FY_MONTH, DIMAPUR_MODEL, LOAD_ID, SRC_FILE, LOADED_BY, TO_TIMESTAMP_NTZ(@ts)
        FROM ${BRONZE}
       WHERE LOAD_ID = @id`, { id: loadId, ts: localStamp() });
    const replaced = Object.fromEntries(before.map(r => [r.FY, Number(r.N)]));
    return { loadId, replaced };
  } finally {
    await sf.query(`DELETE FROM ${BRONZE} WHERE LOAD_ID = @id`, { id: loadId }).catch(() => {});
  }
}

/** What is loaded, per FY — the card's status list. */
async function dimapurFys() {
  return sf.query(`
    SELECT FY, COUNT(*) AS "rows", COUNT(DISTINCT MAJ_CAT) AS "majCats",
           COUNT(DISTINCT FY_MONTH) AS "months",
           TO_CHAR(MAX(LOADED_AT), 'YYYY-MM-DD HH24:MI:SS') AS "loadedAt",
           MAX_BY(SRC_FILE, LOADED_AT) AS "srcFile", MAX_BY(LOADED_BY, LOADED_AT) AS "loadedBy"
      FROM ${SILVER} GROUP BY FY ORDER BY FY`);
}

/** Current data back in the upload's WIDE layout (header-only when empty). */
async function dimapurWideXlsx() {
  const rows = await sf.query(`SELECT MAJ_CAT, SSN, FY, FY_MONTH, DIMAPUR_MODEL FROM ${SILVER} ORDER BY FY, MAJ_CAT, SSN`);
  const byKey = new Map();
  for (const r of rows) {
    const k = `${r.FY}|${r.MAJ_CAT}|${r.SSN ?? ''}`;
    if (!byKey.has(k)) byKey.set(k, { MAJ_CAT: r.MAJ_CAT, SSN: r.SSN, FY: r.FY });
    byKey.get(k)[r.FY_MONTH] = r.DIMAPUR_MODEL === null ? null : Number(r.DIMAPUR_MODEL);
  }
  const header = ['MAJ_CAT', 'SSN', 'FY', ...FY_MONTHS];
  const body = [...byKey.values()].map(o => header.map(h => o[h] ?? null));
  const ws = XLSX.utils.aoa_to_sheet([header, ...body]);
  ws['!cols'] = header.map((h, i) => ({ wch: i === 0 ? 26 : 9 }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'DIMAPUR_MODEL');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

module.exports = { parseDimapurFile, loadDimapurModel, dimapurFys, dimapurWideXlsx, SILVER };
