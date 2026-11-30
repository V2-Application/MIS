'use strict';
/* ============================================================================
   scripts/load_art_master.js — load a PLANNED ART MASTER workbook into
   AKS_BRONZE.BRZ_ART_MASTER, then promote to AKS_SILVER.SLV_ART_MASTER.

     node scripts/load_art_master.js "<path to .xlsb>"          # load
     node scripts/load_art_master.js "<path>" --dry-run         # parse + validate only

   WHY A SCRIPT AND NOT THE UPLOAD PAGE
   The Article Master is registered in akash/masterData.js as slug
   `article-master`, so POST /api/aks-upload/article-master already accepts this
   file through the normal machinery. That is the route users will take. This
   script exists because the Article Master PAGE is not wired into the UI yet,
   and the first load has to happen before the hierarchy can show anything.
   It deliberately uses the SAME two mechanisms the route does — sf.bulkLoad()
   for the Bronze landing and aksPromote.promote() for Bronze -> Silver — so it
   cannot drift from what the endpoint will do.

   WHAT IT VALIDATES BEFORE WRITING ANYTHING
   The promote's uniqueness assertion is the only key constraint Snowflake gives
   us, and it fires AFTER the Bronze load. Checking the key here means a bad file
   is rejected before it lands, rather than leaving Bronze populated and Silver
   stale. See the key note in db-scripts/261 — the key is three columns, measured.
   ============================================================================ */

require('dotenv').config();

const path = require('path');

const sf      = require('../src/db/snowflake');
const promote = require('../src/db/aksPromote');

const SRC = process.argv[2];
const DRY = process.argv.includes('--dry-run');

if (!SRC) {
  console.error('usage: node scripts/load_art_master.js "<file.xlsb>" [--dry-run]');
  process.exit(1);
}

/* ── Column map ─────────────────────────────────────────────────────────────
   Ordinal -> Bronze column, for "PLANNED ART MASTER 731ART.xlsb" (Sheet1).
   The file's header is at row 1 and DATA STARTS AT ROW 4 — rows 2-3 are blank
   spacers. Mapping by ORDINAL rather than by header text is deliberate: the
   headers carry a typo ("DJV" for DIV, "SUB DJV" for SUB_DIV) and embedded
   newlines ("SUB\nDJV"), so matching on text would be the fragile choice.
   Documented in db-scripts/260.
   ------------------------------------------------------------------------- */
const COLS = [
  'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'GEN_ART',
  'CORE_ART_NEW', 'ART_DESC', 'CLR', 'NEW_CLR', 'MRP',
];
const FIRST_DATA_ROW = 4;
const KEY = ['MAJ_CAT', 'GEN_ART', 'CLR'];

/* The Bronze column order the COPY INTO writes. Must be a subset of
   BRZ_ART_MASTER's columns; the seven the planned-master file does not supply
   (MERGV_CD, MERGV_NM, RNG_SEG, MACRO_MVGR, FAB, SSN, BULK_ART_STATUS) are
   simply not listed and stay NULL. */
const LOAD_COLS = [...COLS, 'LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY'];

/**
 * GEN_ART arrives as a FLOAT from the xlsb (1251056472.0). Writing it verbatim
 * would put '1251056472.0' in a VARCHAR key column and every join against it
 * would miss. Integral floats therefore become integer strings.
 */
function norm(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return String(v);
    return String(v);
  }
  const s = String(v).trim();
  return s === '' ? null : s;
}

/** Read Sheet1 via python+pyxlsb — the only reader that handles these files. */
function readSheet(file) {
  const { execFileSync } = require('child_process');
  const py = `
import json, sys
from pyxlsb import open_workbook
out = []
with open_workbook(sys.argv[1]) as wb:
    with wb.get_sheet(wb.sheets[0]) as sh:
        for i, row in enumerate(sh.rows()):
            if i + 1 < ${FIRST_DATA_ROW}: continue
            d = {c.c: c.v for c in row}
            out.append([d.get(k) for k in range(${COLS.length})])
json.dump(out, sys.stdout)
`;
  const raw = execFileSync('python', ['-c', py, file], {
    maxBuffer: 512 * 1024 * 1024, encoding: 'utf8',
  });
  return JSON.parse(raw);
}

(async () => {
  console.log(`\nsource: ${SRC}`);
  const raw = readSheet(path.resolve(SRC));

  // ── parse ──
  const rows = [];
  for (const arr of raw) {
    const rec = {};
    COLS.forEach((c, i) => { rec[c] = norm(arr[i]); });
    // A row with neither article nor colour is a trailing blank, not a record.
    if (!rec.GEN_ART && !rec.CLR) continue;
    rows.push(rec);
  }
  console.log(`parsed ${rows.length} data rows (from row ${FIRST_DATA_ROW})`);

  // ── validate BEFORE writing ──
  const problems = [];
  for (const c of KEY) {
    const n = rows.filter(r => !r[c]).length;
    if (n) problems.push(`${n} row(s) have a blank ${c}, which is NOT NULL in SLV_ART_MASTER`);
  }
  const seen = new Map();
  for (const [i, r] of rows.entries()) {
    const k = KEY.map(c => String(r[c] ?? '').toUpperCase().trim()).join(' | ');
    if (seen.has(k)) problems.push(`duplicate key "${k}" at data rows ${seen.get(k)} and ${i + 1}`);
    else seen.set(k, i + 1);
  }
  console.log(`distinct ${KEY.join('+')} = ${seen.size} / ${rows.length}`);

  if (problems.length) {
    console.error('\nREFUSING TO LOAD — the promote would reject this file:');
    for (const p of problems.slice(0, 20)) console.error(`  · ${p}`);
    if (problems.length > 20) console.error(`  … and ${problems.length - 20} more`);
    console.error('\nNothing was written. Fix the file, or re-measure the key (db-scripts/261).');
    await sf.close();
    process.exit(2);
  }
  console.log('validation OK — key is unique and no key column is blank');

  if (DRY) {
    console.log('\n--dry-run: stopping before any write.');
    console.log('sample row:', JSON.stringify(rows[0]));
    await sf.close();
    return;
  }

  // ── DDL, idempotent. Bronze/Silver may already exist; IF NOT EXISTS is a
  //    no-op then, and it will NOT alter an existing table (see 201's note).
  const loadId = `artm_${Date.now()}`;
  console.log('\nensuring tables exist…');
  const fs = require('fs');
  for (const f of ['260_aks_article_bronze.sql', '261_aks_article_silver.sql']) {
    const sql = fs.readFileSync(path.join(__dirname, '..', '..', 'db-scripts', f), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '');

    /* The scripts' CREATE TABLE names are UNQUALIFIED and rely on `USE SCHEMA`.
       sf.query() runs each statement on a pooled connection whose current schema
       is CFG.schema (AKS_SILVER), so simply dropping the USE lines put
       BRZ_ART_MASTER into AKS_SILVER — which is how this was first written and it
       is a silent wrong-place create, not an error. The target schema is
       therefore READ FROM THE SCRIPT and interpolated into the table name.
       Do not "simplify" this back to stripping the USE statements. */
    const schema = (/USE\s+SCHEMA\s+([A-Za-z0-9_]+)/i.exec(sql) || [])[1];
    if (!schema) throw new Error(`${f}: no USE SCHEMA found — cannot tell where to create the table`);

    const stmts = sql.split(';').map(s => s.trim()).filter(s => /^CREATE TABLE/i.test(s));
    for (const s of stmts) {
      const qualified = s.replace(/^(CREATE TABLE\s+(?:IF NOT EXISTS\s+)?)([A-Za-z0-9_]+)/i,
        (_m, head, name) => `${head}${sf.CFG.database}.${schema}.${name}`);
      await sf.query(qualified);
    }
    console.log(`  applied ${f} -> ${schema} (${stmts.length} CREATE TABLE)`);
  }

  // ── Bronze load ──
  const ts = new Date();
  const data = rows.map(r => [
    ...COLS.map(c => r[c]),
    loadId, ts, path.basename(SRC), 'load_art_master.js',
  ]);
  console.log(`loading ${data.length} rows -> AKS_BRONZE.BRZ_ART_MASTER (LOAD_ID ${loadId})…`);
  const load = await sf.bulkLoad({
    table: `${sf.SCHEMA.BRONZE}.BRZ_ART_MASTER`,
    columns: LOAD_COLS,
    rows: data,
    // Replace only THIS file's scope is not expressible (the whole file IS the
    // scope), and TRUNCATE would destroy a previous load of a different
    // division. Bronze accumulates by LOAD_ID; the promote reads the newest.
  });
  console.log(`  staged ${load.rowsWritten}, COPY loaded ${load.rowsLoaded}`);

  // ── promote Bronze -> Silver ──
  console.log('promoting ART_MASTER (MERGE on MAJ_CAT+GEN_ART+CLR)…');
  const rep = await promote.promote('ART_MASTER', { loadId, by: 'load_art_master.js' });
  console.log('  ' + JSON.stringify(rep, null, 2).replace(/\n/g, '\n  '));

  // ── verify ──
  const silver = await sf.scalar(`SELECT COUNT(*) FROM ${sf.SCHEMA.SILVER}.SLV_ART_MASTER`);
  const distinct = await sf.scalar(
    `SELECT COUNT(*) FROM (SELECT DISTINCT MAJ_CAT, GEN_ART, CLR FROM ${sf.SCHEMA.SILVER}.SLV_ART_MASTER)`);
  console.log(`\nSLV_ART_MASTER: ${silver} rows, ${distinct} distinct keys`);
  const sample = await sf.query(
    `SELECT MAJ_CAT, GEN_ART, CLR, CORE_ART_NEW, NEW_CLR, MRP
     FROM ${sf.SCHEMA.SILVER}.SLV_ART_MASTER ORDER BY MAJ_CAT, GEN_ART, CLR LIMIT 3`);
  console.table(sample);

  await sf.close();
})().catch(async e => {
  console.error('\nFAILED:', e.message);
  try { await sf.close(); } catch (_) {}
  process.exit(1);
});
