'use strict';
/* ============================================================================
   spFixOverride.js - SP Masters "ST-MAJ CAT Fix Override" (Snowflake-native)
   ----------------------------------------------------------------------------
   User (16-Nov-2026): upload ST_CD x MAJ_CAT fixture, display Q, book-fold
   status and final density per month, and a button that pushes them into
   Plan Store Live.

     AKS_SILVER.SLV_SP_FIX_OVERRIDE   one row per MONTH_ID x ST_CD x MAJ_CAT
                                      (db-scripts/552). Upload = upsert by key.

   APPLY RULE (user: "which column exist so update, otherwise no update"):
     - only AKS_GOLD.PLAN_STORE_LIVE rows that ALREADY exist are touched - no
       row is created, no column is added;
     - GANDOLA (FINAL_FIX_WITH_INC_PUR) <- FIX
       DISPLAY (FINAL_DISP_QTY)         <- DISPLAY_Q, else FIX x FINAL_DENSITY
       a blank override value leaves that column as it was;
     - BOOKFOLD and FINAL_DENSITY are kept here only (Plan Store Live has no
       such columns).
   The same UPDATE runs at the end of every Plan Store Live Sync, so a Sync
   does not wipe an override (planStoreLive.js runSync).
   ========================================================================== */

const XLSX = require('xlsx');
const sf = require('./snowflake');

const T_OVR  = `${sf.SCHEMA.SILVER}.SLV_SP_FIX_OVERRIDE`;
const T_LIVE = 'V2RETAIL.AKS_GOLD.PLAN_STORE_LIVE';
const WH = process.env.AKS_SF_LOAD_WAREHOUSE || undefined;

const MON = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
const COLUMNS = ['MONTH', 'ST_CD', 'MAJ_CAT', 'FIX', 'DISPLAY_Q', 'BOOKFOLD', 'FINAL_DENSITY'];

function badRequest(msg, status = 422) { const e = new Error(msg); e.status = status; return e; }
// Snowflake string literal: '' for a quote AND a doubled backslash (a bare one escapes).
const lit = (v) => (v == null ? 'NULL' : `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`);
const num = (v) => (v == null ? 'NULL' : String(v));
const hdr = (h) => String(h ?? '').trim().toUpperCase().replace(/[\s.\-]+/g, '_');
const txt = (v) => { if (v == null) return null; const s = String(v).trim(); return s === '' ? null : s; };

/* Header aliases: the planners' own words map onto the template columns. */
const ALIAS = {
  MONTH: ['MONTH', 'MONTH_YEAR', 'MONTH_ID', 'PLAN_MONTH', 'MONTH_DATE'],
  ST_CD: ['ST_CD', 'STORE', 'STORE_CODE', 'ST_CODE'],
  MAJ_CAT: ['MAJ_CAT', 'MAJCAT', 'MAJOR_CATEGORY', 'MJ'],
  FIX: ['FIX', 'GANDOLA', 'FINAL_FIX', 'FINAL_FIX_WITH_INC_(PUR)', 'FINAL_FIX_WITH_INC_PUR'],
  DISPLAY_Q: ['DISPLAY_Q', 'DISPLAY', 'DISP_Q', 'DISPLAY_QTY', 'FINAL_DISP_QTY'],
  BOOKFOLD: ['BOOKFOLD', 'BOOK_FOLD', 'BOOKFOLD_STATUS', 'BOOK_FOLD_STATUS', 'BOOK_FOLD_CAT'],
  FINAL_DENSITY: ['FINAL_DENSITY', 'DENSITY'],
};

/** Any month-ish cell -> YYYYMM number; null for blank, undefined when unreadable. */
function monthId(v) {
  if (v == null || v === '') return null;
  let y, m;
  if (v instanceof Date && !isNaN(v)) {
    y = v.getFullYear(); m = v.getMonth() + 1;
    if (v.getDate() >= 28 && v.getHours() >= 18) { m += 1; if (m > 12) { m = 1; y += 1; } }
  } else if (typeof v === 'number' && v > 20000 && v < 100000) {          // Excel serial date
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
    y = d.getUTCFullYear(); m = d.getUTCMonth() + 1;
  } else {
    const s = String(v).trim().toUpperCase();
    let r;
    if ((r = s.match(/^(\d{4})(\d{2})$/))) { y = +r[1]; m = +r[2]; }                       // 202611
    else if ((r = s.match(/^(\d{4})[-/](\d{1,2})(?:[-/]\d{1,2})?/))) { y = +r[1]; m = +r[2]; }
    else if ((r = s.match(/^\d{1,2}[-/](\d{1,2})[-/](\d{4})$/))) { y = +r[2]; m = +r[1]; }
    else if ((r = s.match(/^([A-Z]{3})[A-Z]*[-\s/']?(\d{2}|\d{4})$/)) && MON[r[1]]) {       // NOV-2026, Nov-26
      m = MON[r[1]]; y = r[2].length === 2 ? 2000 + +r[2] : +r[2];
    } else return undefined;
  }
  if (!(m >= 1 && m <= 12) || !(y > 2000 && y < 2100)) return undefined;
  return y * 100 + m;
}

/** A numeric cell -> number; null for blank, undefined when not a number. */
function numOf(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : undefined;
}

let _ensured = false;
async function ensureTable() {
  if (_ensured) return;
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_OVR} (
      MONTH_ID NUMBER(6,0) NOT NULL, ST_CD VARCHAR(20) NOT NULL, MAJ_CAT VARCHAR(100) NOT NULL,
      FIX FLOAT, DISPLAY_Q FLOAT, BOOKFOLD VARCHAR(50), FINAL_DENSITY FLOAT,
      SRC_FILE VARCHAR(500), UPLOADED_BY VARCHAR(200), UPLOADED_AT TIMESTAMP_NTZ)
    COMMENT = 'SP Masters ST-MAJ CAT Fix Override: FIX / DISPLAY_Q / BOOKFOLD / FINAL_DENSITY per month x store x MAJ_CAT. Upload = upsert by key. "Update Plan Store Live" (and every Plan Store Live Sync) writes FIX -> GANDOLA and DISPLAY_Q -> DISPLAY on EXISTING PLAN_STORE_LIVE rows only. db-scripts/552.'`);
  _ensured = true;
}

/* Group labels of the WIDE layout (row 1 over the month columns). FIX = GANDOLA. */
const GROUP_FIX  = ['FIX', 'GANDOLA', 'FINAL_FIX', 'FIX_Q'];
const GROUP_DISP = ['DISP_Q', 'DISPLAY_Q', 'DISPLAY', 'DISP', 'FINAL_DISP_QTY'];

/**
 * Parse + validate the workbook. Throws 422 with the row problems; nothing is written.
 * Two layouts:
 *   LONG  one row per MONTH x ST_CD x MAJ_CAT (the template columns);
 *   WIDE  (user's SP_FIX_OVERRIDE.xlsx, 17-Nov-2026) row 1 = group labels
 *         FIX / DISP-Q over month columns, row 2 = ST_CD, MAJ_CAT, BOOKFOLD,
 *         FINAL_DENSITY, then one month-date column per month in each group.
 * Returns { rows: () => iterator of [MONTH_ID, ST_CD, MAJ_CAT, FIX, DISPLAY_Q,
 * BOOKFOLD, FINAL_DENSITY], keys, fileRows, months, layout } - rows are produced
 * lazily (a wide file is ~3M records).
 */
function parse(buffer) {
  let grid;
  try {
    const wb = XLSX.read(buffer, { type: 'buffer', cellDates: false });   // dates stay Excel serials (no TZ drift)
    grid = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: null, raw: true, blankrows: false });
  } catch (e) {
    throw badRequest(`Could not read the file: ${e.message}`);
  }
  if (!grid.length) throw badRequest('The file has no data rows.');

  // Header row = first of the top 5 rows that names ST_CD and MAJ_CAT.
  const hRow = grid.slice(0, 5).findIndex(r => (r || []).some(c => ALIAS.ST_CD.includes(hdr(c)))
                                              && (r || []).some(c => ALIAS.MAJ_CAT.includes(hdr(c))));
  if (hRow < 0) throw badRequest(`Missing column(s): ST_CD, MAJ_CAT. Use the template (${COLUMNS.join(', ')}) or the wide FIX / DISP-Q month layout.`);
  const head = grid[hRow].map(hdr);
  const colOf = c => head.findIndex(h => ALIAS[c].includes(h));
  const iSt = colOf('ST_CD'), iMc = colOf('MAJ_CAT'), iBf = colOf('BOOKFOLD'), iDen = colOf('FINAL_DENSITY');

  // WIDE: month-header columns, grouped by the label row above (merged cell -> carry forward).
  const groupRow = hRow > 0 ? grid[hRow - 1] || [] : [];
  const wide = [];   // { i, mid, kind: 'FIX'|'DISP' }
  let grp = null;
  grid[hRow].forEach((c, i) => {
    const g = hdr(groupRow[i]);
    if (g) grp = GROUP_FIX.includes(g) ? 'FIX' : GROUP_DISP.includes(g) ? 'DISP' : null;
    if ([iSt, iMc, iBf, iDen].includes(i)) return;
    const mid = (typeof c === 'number' || hdr(c)) ? monthId(c) : null;
    if (mid && grp) wide.push({ i, mid, kind: grp });
  });

  const body = grid.slice(hRow + 1);
  const bad = [];
  const err = (line, m) => { if (bad.length < 20) bad.push(`row ${line}: ${m}`); };
  const keyCell = r => [txt(r[iSt])?.toUpperCase() || null, txt(r[iMc])?.toUpperCase() || null];
  let fileRows = 0;

  if (wide.length) {
    const fixCol = new Map(), dispCol = new Map();
    for (const w of wide) {
      const m = w.kind === 'FIX' ? fixCol : dispCol;
      if (m.has(w.mid)) throw badRequest(`Month ${w.mid} appears twice under ${w.kind === 'FIX' ? 'FIX' : 'DISP-Q'}.`);
      m.set(w.mid, w.i);
    }
    const months = [...new Set(wide.map(w => w.mid))].sort();
    let keys = 0;
    body.forEach((r, k) => {
      const line = hRow + k + 2;
      const [st, mc] = keyCell(r);
      if (!st && !mc) return;
      fileRows++;
      if (!st || !mc) return err(line, 'ST_CD and MAJ_CAT are required');
      if (iDen >= 0 && numOf(r[iDen]) === undefined) return err(line, `FINAL_DENSITY "${r[iDen]}" is not a number`);
      for (const mid of months) {
        const f = fixCol.has(mid) ? numOf(r[fixCol.get(mid)]) : null;
        const d = dispCol.has(mid) ? numOf(r[dispCol.get(mid)]) : null;
        if (f === undefined) return err(line, `FIX ${mid} "${r[fixCol.get(mid)]}" is not a number`);
        if (d === undefined) return err(line, `DISP-Q ${mid} "${r[dispCol.get(mid)]}" is not a number`);
        if (f != null || d != null) keys++;
      }
    });
    if (bad.length) throw badRequest(`Nothing loaded - fix these rows: ${bad.join('; ')}`);
    if (!keys) throw badRequest('No usable data rows.');
    const rows = function* () {
      for (const r of body) {
        const [st, mc] = keyCell(r);
        if (!st || !mc) continue;
        const bfRaw = iBf >= 0 ? txt(r[iBf]) : null;
        const bf = bfRaw ? bfRaw.toUpperCase() : null;
        const den = iDen >= 0 ? numOf(r[iDen]) : null;
        for (const mid of months) {
          const f = fixCol.has(mid) ? numOf(r[fixCol.get(mid)]) : null;
          const d = dispCol.has(mid) ? numOf(r[dispCol.get(mid)]) : null;
          if (f != null || d != null) yield [mid, st, mc, f, d, bf, den];
        }
      }
    };
    return { rows, keys, fileRows, months, layout: 'wide' };
  }

  // LONG
  const iMon = colOf('MONTH');
  if (iMon < 0) throw badRequest(`Missing column(s): MONTH. Use the template (${COLUMNS.join(', ')}) or the wide FIX / DISP-Q month layout.`);
  const iFix = colOf('FIX'), iDisp = colOf('DISPLAY_Q');
  if (iFix < 0 && iDisp < 0 && iBf < 0 && iDen < 0) {
    throw badRequest('The file has none of FIX, DISPLAY_Q, BOOKFOLD, FINAL_DENSITY - nothing to load.');
  }
  const at = (r, i) => (i >= 0 ? r[i] : null);
  const byKey = new Map();
  body.forEach((r, k) => {
    const line = hRow + k + 2;
    const [st, mc] = keyCell(r);
    const mRaw = r[iMon];
    if (!st && !mc && (mRaw == null || mRaw === '')) return;
    fileRows++;
    if (!st || !mc) return err(line, 'ST_CD and MAJ_CAT are required');
    const mid = monthId(mRaw);
    if (mid == null) return err(line, mid === null ? 'MONTH is required' : `MONTH "${mRaw}" is not a month (use e.g. NOV-2026)`);
    const fix = numOf(at(r, iFix)), disp = numOf(at(r, iDisp)), den = numOf(at(r, iDen));
    if (fix === undefined) return err(line, `FIX "${at(r, iFix)}" is not a number`);
    if (disp === undefined) return err(line, `DISPLAY_Q "${at(r, iDisp)}" is not a number`);
    if (den === undefined) return err(line, `FINAL_DENSITY "${at(r, iDen)}" is not a number`);
    const bf = txt(at(r, iBf));
    byKey.set(`${mid}|${st}|${mc}`, [mid, st, mc, fix, disp, bf ? bf.toUpperCase() : null, den]);
  });
  if (bad.length) throw badRequest(`Nothing loaded - fix these rows: ${bad.join('; ')}`);
  if (!byKey.size) throw badRequest('No usable data rows.');
  const recs = [...byKey.values()];
  return { rows: () => recs[Symbol.iterator](), keys: recs.length, fileRows,
           months: [...new Set(recs.map(r => r[0]))].sort(), layout: 'long' };
}

const T_STG = `${sf.SCHEMA.SILVER}.SLV_SP_FIX_OVERRIDE_STG`;

/** Upsert the file into SLV_SP_FIX_OVERRIDE (all rows, or none): stage -> COPY -> one MERGE. */
async function upload(buffer, { file, by }) {
  await ensureTable();
  const { rows, keys, fileRows, months, layout } = parse(buffer);
  await sf.query(`CREATE TRANSIENT TABLE IF NOT EXISTS ${T_STG} (
      LOAD_ID VARCHAR(40), MONTH_ID NUMBER(6,0), ST_CD VARCHAR(20), MAJ_CAT VARCHAR(100),
      FIX FLOAT, DISPLAY_Q FLOAT, BOOKFOLD VARCHAR(50), FINAL_DENSITY FLOAT)
    COMMENT = 'Staging for SLV_SP_FIX_OVERRIDE uploads (rows deleted after each MERGE). db/spFixOverride.js'`);
  const loadId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tagged = { *[Symbol.iterator]() { for (const r of rows()) yield [loadId, ...r]; } };
  let inserted = 0, updated = 0;
  try {
    await sf.bulkLoad({ table: T_STG,
      columns: ['LOAD_ID', 'MONTH_ID', 'ST_CD', 'MAJ_CAT', 'FIX', 'DISPLAY_Q', 'BOOKFOLD', 'FINAL_DENSITY'],
      rows: tagged, warehouse: WH });
    const out = await sf.query(`
      MERGE INTO ${T_OVR} t
      USING (SELECT MONTH_ID, ST_CD, MAJ_CAT, FIX, DISPLAY_Q, BOOKFOLD, FINAL_DENSITY
               FROM ${T_STG} WHERE LOAD_ID = ${lit(loadId)}
             QUALIFY ROW_NUMBER() OVER (PARTITION BY MONTH_ID, ST_CD, MAJ_CAT ORDER BY MONTH_ID) = 1) s
         ON t.MONTH_ID = s.MONTH_ID AND t.ST_CD = s.ST_CD AND t.MAJ_CAT = s.MAJ_CAT
      WHEN MATCHED THEN UPDATE SET FIX = s.FIX, DISPLAY_Q = s.DISPLAY_Q, BOOKFOLD = s.BOOKFOLD,
           FINAL_DENSITY = s.FINAL_DENSITY, SRC_FILE = ${lit(file)}, UPLOADED_BY = ${lit(by)},
           UPLOADED_AT = CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ
      WHEN NOT MATCHED THEN INSERT (MONTH_ID, ST_CD, MAJ_CAT, FIX, DISPLAY_Q, BOOKFOLD, FINAL_DENSITY,
           SRC_FILE, UPLOADED_BY, UPLOADED_AT)
           VALUES (s.MONTH_ID, s.ST_CD, s.MAJ_CAT, s.FIX, s.DISPLAY_Q, s.BOOKFOLD, s.FINAL_DENSITY,
           ${lit(file)}, ${lit(by)}, CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ)`,
      {}, { warehouse: WH, timeout: 900 });
    const row = (out && out[0]) || {};
    inserted = Number(row['number of rows inserted'] || 0);
    updated = Number(row['number of rows updated'] || 0);
  } finally {
    await sf.query(`DELETE FROM ${T_STG} WHERE LOAD_ID = ${lit(loadId)}`).catch(() => {});
  }
  /* User (17-Nov-2026): an upload lands in Plan Store Live straight away - GANDOLA / DISPLAY of the
     uploaded months on existing rows; DISPLAY_V follows in the view. */
  const applied = await applyToPlanStoreLive({ monthId: months });
  return { ok: true, layout, fileRows, keys, inserted, updated, months, applied,
           message: `${updated} updated · ${inserted} new override rows (${months.join(', ')}) · ` +
                    `Plan Store Live: ${applied.updated.toLocaleString('en-IN')} rows updated` +
                    (applied.skipped ? `, ${applied.skipped} without a row` : '') };
}

/** Rows per month, plus how many of them have a Plan Store Live row to land on. */
async function status() {
  await ensureTable();
  const rows = await sf.query(`
    SELECT o.MONTH_ID, COUNT(*) AS ROWS_N, COUNT(p.ST_CD) AS MATCHED,
           COUNT(o.FIX) AS FIX_N, COUNT(o.DISPLAY_Q) AS DISP_N,
           MAX(o.UPLOADED_BY) AS LAST_BY,
           TO_VARCHAR(MAX(o.UPLOADED_AT), 'YYYY-MM-DD HH24:MI') AS LAST_AT
      FROM ${T_OVR} o
      LEFT JOIN ${T_LIVE} p ON p.MONTH_ID = o.MONTH_ID AND TRIM(p.ST_CD) = o.ST_CD AND TRIM(p.MAJ_CAT) = o.MAJ_CAT
     GROUP BY 1 ORDER BY 1`);
  return rows.map(r => ({ monthId: Number(r.MONTH_ID), rows: Number(r.ROWS_N), matched: Number(r.MATCHED),
                          fix: Number(r.FIX_N), disp: Number(r.DISP_N), lastBy: r.LAST_BY, lastAt: r.LAST_AT }));
}

/** The override rows (for the download button). */
async function exportXlsx() {
  await ensureTable();
  const rows = await sf.query(`
    SELECT UPPER(TO_CHAR(TO_DATE(TO_VARCHAR(MONTH_ID), 'YYYYMM'), 'MON-YYYY')) AS MONTH, ST_CD, MAJ_CAT,
           FIX, DISPLAY_Q, BOOKFOLD, FINAL_DENSITY
      FROM ${T_OVR} ORDER BY MONTH_ID, ST_CD, MAJ_CAT`);
  const ws = XLSX.utils.json_to_sheet(rows.length ? rows : [Object.fromEntries(COLUMNS.map(c => [c, null]))],
    { header: COLUMNS });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'FIX_OVERRIDE');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

async function clearMonth(mid) {
  await ensureTable();
  const out = await sf.query(`DELETE FROM ${T_OVR} WHERE MONTH_ID = ${Number(mid)}`);
  return Number((out && out[0] && out[0]['number of rows deleted']) || 0);
}

/* One month, a list of months, or none (= every month). */
const monthIn = (m) => {
  const ids = (Array.isArray(m) ? m : m ? [m] : []).map(Number).filter(Boolean);
  return ids.length ? `AND o.MONTH_ID IN (${ids.join(', ')})` : '';
};

/* The UPDATE: existing PLAN_STORE_LIVE rows only, existing columns only.
   DISPLAY_V = DISPLAY x sale-budget ASP is computed by VW_PLAN_STORE_LIVE (db-scripts/554),
   so it follows this UPDATE with nothing more to write. */
const APPLY_SQL = (monthFilter) => `
  UPDATE ${T_LIVE} p
     SET FINAL_FIX_WITH_INC_PUR = COALESCE(o.FIX, p.FINAL_FIX_WITH_INC_PUR),
         FINAL_DISP_QTY = COALESCE(o.DISPLAY_Q, o.FIX * o.FINAL_DENSITY, p.FINAL_DISP_QTY)
    FROM ${T_OVR} o
   WHERE p.MONTH_ID = o.MONTH_ID AND TRIM(p.ST_CD) = o.ST_CD AND TRIM(p.MAJ_CAT) = o.MAJ_CAT
     AND (o.FIX IS NOT NULL OR o.DISPLAY_Q IS NOT NULL)
     ${monthIn(monthFilter)}`;

/** Write the overrides onto Plan Store Live. Returns what was updated and what had no row. */
async function applyToPlanStoreLive({ monthId } = {}) {
  await ensureTable();
  const out = await sf.query(APPLY_SQL(monthId), {}, { warehouse: WH, timeout: 900 });
  const updated = Number((out && out[0] && out[0]['number of rows updated']) || 0);
  const miss = await sf.query(`
    SELECT o.MONTH_ID, o.ST_CD, o.MAJ_CAT
      FROM ${T_OVR} o
     WHERE NOT EXISTS (
           SELECT 1 FROM ${T_LIVE} p
            WHERE p.MONTH_ID = o.MONTH_ID AND TRIM(p.ST_CD) = o.ST_CD AND TRIM(p.MAJ_CAT) = o.MAJ_CAT)
       ${monthIn(monthId)}
     ORDER BY 1, 2, 3`);
  return { updated, skipped: miss.length,
           skippedSample: miss.slice(0, 25).map(r => `${r.MONTH_ID} ${r.ST_CD} ${r.MAJ_CAT}`) };
}

/** For the Plan Store Live Sync: re-apply after INSERT OVERWRITE. A missing table is not an error. */
async function reapplyAfterSync() {
  const t = await sf.queryOne(`SELECT COUNT(*) AS N FROM V2RETAIL.INFORMATION_SCHEMA.TABLES
                                WHERE TABLE_SCHEMA = 'AKS_SILVER' AND TABLE_NAME = 'SLV_SP_FIX_OVERRIDE'`);
  if (!Number(t?.N)) return { updated: 0, skipped: 0, skippedSample: [] };
  _ensured = true;
  return applyToPlanStoreLive();
}

module.exports = { T_OVR, COLUMNS, parse, upload, status, exportXlsx, clearMonth, applyToPlanStoreLive, reapplyAfterSync, monthId };
