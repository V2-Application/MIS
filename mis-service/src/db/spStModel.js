'use strict';
/* ============================================================================
   spStModel.js - SP Masters "ST-MAJ CAT Store Model" upload (Snowflake-native)
   ----------------------------------------------------------------------------
   User (23-Nov-2026): an uploader below ST-MAJ CAT Fix Override for the STORE
   MODEL, shown in MRST (V2Pulse ST-MJ Explorer) M1 / M2 ST-MDL.

     AKS_SILVER.SLV_SP_ST_MODEL   one row per MONTH_ID x ST_CD x MAJ_CAT
                                  (db-scripts/565). Upload = upsert by key.

   AKS_GOLD.VW_MIS_DISP_VS_SALE reads it live: MODEL_FIX = ST_MODEL where
   uploaded, else the newest D-Monthly FINAL_ST_MODEL_FIX. Nothing else
   (Plan Store Live, CUR-FIX, display) is touched.

   Two layouts:
     LONG  MONTH, ST_CD, MAJ_CAT, ST_MODEL - one row per month x store x MAJ_CAT
     WIDE  ST_CD, MAJ_CAT, then one column per month (header NOV-2026, 202611
           or an Excel date) holding the store model
   ========================================================================== */

const XLSX = require('xlsx');
const sf = require('./snowflake');
const { monthId } = require('./spFixOverride');

const T_MDL = `${sf.SCHEMA.SILVER}.SLV_SP_ST_MODEL`;
const T_STG = `${sf.SCHEMA.SILVER}.SLV_SP_ST_MODEL_STG`;
const WH = process.env.AKS_SF_LOAD_WAREHOUSE || undefined;
const COLUMNS = ['MONTH', 'ST_CD', 'MAJ_CAT', 'ST_MODEL'];

function badRequest(msg, status = 422) { const e = new Error(msg); e.status = status; return e; }
const lit = (v) => (v == null ? 'NULL' : `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`);
const hdr = (h) => String(h ?? '').trim().toUpperCase().replace(/[\s.\-]+/g, '_');
const txt = (v) => { if (v == null) return null; const s = String(v).trim(); return s === '' ? null : s; };
const numOf = (v) => {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : undefined;
};

const ALIAS = {
  MONTH: ['MONTH', 'MONTH_YEAR', 'MONTH_ID', 'PLAN_MONTH'],
  ST_CD: ['ST_CD', 'STORE', 'STORE_CODE', 'ST_CODE'],
  MAJ_CAT: ['MAJ_CAT', 'MAJCAT', 'MAJOR_CATEGORY', 'MJ'],
  ST_MODEL: ['ST_MODEL', 'STORE_MODEL', 'ST_MDL', 'MODEL', 'MODEL_FIX', 'FINAL_ST_MODEL_FIX', 'ST_MODEL_FIX'],
};

let _ensured = false;
async function ensureTable() {
  if (_ensured) return;
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_MDL} (
      MONTH_ID NUMBER(6,0) NOT NULL, ST_CD VARCHAR(20) NOT NULL, MAJ_CAT VARCHAR(100) NOT NULL,
      ST_MODEL FLOAT, SRC_FILE VARCHAR(500), UPLOADED_BY VARCHAR(200), UPLOADED_AT TIMESTAMP_NTZ)
    COMMENT = 'SP Masters ST-MAJ CAT Store Model upload: store model fixtures per month x store x MAJ_CAT. Upload = upsert by key. VW_MIS_DISP_VS_SALE MODEL_FIX (MRST ST-MDL) reads it live. db-scripts/565.'`);
  _ensured = true;
}

/** Parse + validate. Throws 422 listing bad rows; nothing is written. */
function parse(buffer) {
  let grid;
  try {
    const wb = XLSX.read(buffer, { type: 'buffer', cellDates: false });
    grid = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: null, raw: true, blankrows: false });
  } catch (e) {
    throw badRequest(`Could not read the file: ${e.message}`);
  }
  if (!grid.length) throw badRequest('The file has no data rows.');
  const hRow = grid.slice(0, 5).findIndex(r => (r || []).some(c => ALIAS.ST_CD.includes(hdr(c))));
  if (hRow < 0) throw badRequest(`Missing column: ST_CD. Use ${COLUMNS.join(', ')} or ST_CD, MAJ_CAT + one column per month.`);
  const head = grid[hRow].map(hdr);
  const colOf = c => head.findIndex(h => ALIAS[c].includes(h));
  const iSt = colOf('ST_CD'), iMon = colOf('MONTH'), iVal = colOf('ST_MODEL');
  /* The planners' ST-MODEL.xlsx (23-Nov-2026) heads the MAJ_CAT column "FINAL ST- MODEL FIX":
     with no MAJ_CAT header, the column right after ST_CD is the MAJ_CAT. */
  let iMc = colOf('MAJ_CAT');
  if (iMc < 0) {
    const next = iSt + 1;
    if (next >= head.length || monthId(grid[hRow][next])) throw badRequest('Missing column: MAJ_CAT (put it right after ST_CD).');
    iMc = next;
  }
  const body = grid.slice(hRow + 1);
  const bad = [];
  const err = (line, m) => { if (bad.length < 20) bad.push(`row ${line}: ${m}`); };
  const byKey = new Map();
  let fileRows = 0;

  // WIDE: month-header columns (only when there is no MONTH column)
  const wide = [];
  if (iMon < 0) {
    grid[hRow].forEach((c, i) => {
      if (i === iSt || i === iMc) return;
      const mid = (typeof c === 'number' || hdr(c)) ? monthId(c) : null;
      if (mid) wide.push({ i, mid });
    });
    if (!wide.length) throw badRequest(`No MONTH column and no month columns (e.g. NOV-2026). Use ${COLUMNS.join(', ')} or ST_CD, MAJ_CAT + one column per month.`);
  } else if (iVal < 0) {
    throw badRequest('Missing column: ST_MODEL.');
  }

  body.forEach((r, k) => {
    const line = hRow + k + 2;
    const st = txt(r[iSt])?.toUpperCase() || null, mc = txt(r[iMc])?.toUpperCase() || null;
    if (!st && !mc) return;
    fileRows++;
    if (!st || !mc) return err(line, 'ST_CD and MAJ_CAT are required');
    if (wide.length) {
      for (const w of wide) {
        const v = numOf(r[w.i]);
        if (v === undefined) return err(line, `${w.mid} "${r[w.i]}" is not a number`);
        if (v != null) byKey.set(`${w.mid}|${st}|${mc}`, [w.mid, st, mc, v]);
      }
    } else {
      const mid = monthId(r[iMon]);
      if (mid == null) return err(line, mid === null ? 'MONTH is required' : `MONTH "${r[iMon]}" is not a month (use e.g. NOV-2026)`);
      const v = numOf(r[iVal]);
      if (v === undefined) return err(line, `ST_MODEL "${r[iVal]}" is not a number`);
      byKey.set(`${mid}|${st}|${mc}`, [mid, st, mc, v]);
    }
  });
  if (bad.length) throw badRequest(`Nothing loaded - fix these rows: ${bad.join('; ')}`);
  if (!byKey.size) throw badRequest('No usable data rows.');
  const recs = [...byKey.values()];
  return { recs, fileRows, months: [...new Set(recs.map(r => r[0]))].sort(), layout: wide.length ? 'wide' : 'long' };
}

/** Upsert the file into SLV_SP_ST_MODEL (all rows or none): stage -> COPY -> one MERGE. */
async function upload(buffer, { file, by }) {
  await ensureTable();
  const { recs, fileRows, months, layout } = parse(buffer);
  await sf.query(`CREATE TRANSIENT TABLE IF NOT EXISTS ${T_STG} (
      LOAD_ID VARCHAR(40), MONTH_ID NUMBER(6,0), ST_CD VARCHAR(20), MAJ_CAT VARCHAR(100), ST_MODEL FLOAT)
    COMMENT = 'Staging for SLV_SP_ST_MODEL uploads (rows deleted after each MERGE). db/spStModel.js'`);
  const loadId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  let inserted = 0, updated = 0;
  try {
    await sf.bulkLoad({ table: T_STG, columns: ['LOAD_ID', 'MONTH_ID', 'ST_CD', 'MAJ_CAT', 'ST_MODEL'],
      rows: recs.map(r => [loadId, ...r]), warehouse: WH });
    const out = await sf.query(`
      MERGE INTO ${T_MDL} t
      USING (SELECT MONTH_ID, ST_CD, MAJ_CAT, ST_MODEL FROM ${T_STG} WHERE LOAD_ID = ${lit(loadId)}) s
         ON t.MONTH_ID = s.MONTH_ID AND t.ST_CD = s.ST_CD AND t.MAJ_CAT = s.MAJ_CAT
      WHEN MATCHED THEN UPDATE SET ST_MODEL = s.ST_MODEL, SRC_FILE = ${lit(file)}, UPLOADED_BY = ${lit(by)},
           UPLOADED_AT = CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ
      WHEN NOT MATCHED THEN INSERT (MONTH_ID, ST_CD, MAJ_CAT, ST_MODEL, SRC_FILE, UPLOADED_BY, UPLOADED_AT)
           VALUES (s.MONTH_ID, s.ST_CD, s.MAJ_CAT, s.ST_MODEL, ${lit(file)}, ${lit(by)},
                   CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ)`,
      {}, { warehouse: WH, timeout: 900 });
    const row = (out && out[0]) || {};
    inserted = Number(row['number of rows inserted'] || 0);
    updated = Number(row['number of rows updated'] || 0);
  } finally {
    await sf.query(`DELETE FROM ${T_STG} WHERE LOAD_ID = ${lit(loadId)}`).catch(() => {});
  }
  return { ok: true, layout, fileRows, keys: recs.length, inserted, updated, months,
           message: `${updated} updated · ${inserted} new store model rows (${months.join(', ')}) · ` +
                    'shows as ST-MDL now; Rebuild ST-MJ Explorer to see it there' };
}

async function status() {
  await ensureTable();
  const rows = await sf.query(`
    SELECT MONTH_ID, COUNT(*) AS ROWS_N, MAX(UPLOADED_BY) AS LAST_BY,
           TO_VARCHAR(MAX(UPLOADED_AT), 'YYYY-MM-DD HH24:MI') AS LAST_AT
      FROM ${T_MDL} GROUP BY 1 ORDER BY 1`);
  return rows.map(r => ({ monthId: Number(r.MONTH_ID), rows: Number(r.ROWS_N), lastBy: r.LAST_BY, lastAt: r.LAST_AT }));
}

async function exportXlsx() {
  await ensureTable();
  const rows = await sf.query(`
    SELECT UPPER(TO_CHAR(TO_DATE(TO_VARCHAR(MONTH_ID), 'YYYYMM'), 'MON-YYYY')) AS MONTH, ST_CD, MAJ_CAT, ST_MODEL
      FROM ${T_MDL} ORDER BY MONTH_ID, ST_CD, MAJ_CAT`);
  const ws = XLSX.utils.json_to_sheet(rows.length ? rows : [Object.fromEntries(COLUMNS.map(c => [c, null]))],
    { header: COLUMNS });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'ST_MODEL');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

async function clearMonth(mid) {
  await ensureTable();
  const out = await sf.query(`DELETE FROM ${T_MDL} WHERE MONTH_ID = ${Number(mid)}`);
  return Number((out && out[0] && out[0]['number of rows deleted']) || 0);
}

module.exports = { T_MDL, COLUMNS, parse, upload, status, exportXlsx, clearMonth };
