'use strict';
/* ============================================================================
   aksRegistry.optpr.js — AKASH SIR MODULE : OPT PR (phase P5) table metadata
   ----------------------------------------------------------------------------
   READ THIS BEFORE CHANGING ANYTHING HERE. The shape of this file is unusual and
   the reason is a defect, not a preference.

   WHAT aksPromote EXPECTS FROM THIS FILE
   aksPromote.js does, at require time:

       for (const mod of ['saleplan','spaceplan','transferin','optpr']) {
         const ext = require(`./aksRegistry.${mod}`);
         for (const [name, spec] of Object.entries(ext)) {
           if (REGISTRY[name.toUpperCase()]) throw new Error(...redefines...);
           REGISTRY[name.toUpperCase()] = { ...spec, _module: mod };
         }
       }

   So every ENUMERABLE own property of module.exports becomes a registry entry,
   and redefining a name aksPromote already owns is a HARD THROW that takes the
   whole planning-service down at boot.

   WHY THE ENUMERABLE EXPORT IS EMPTY
   aksPromote.js already registers all 13 OPT PR input tables itself (its
   "── OPT PR inputs ──" block). There is therefore nothing left for this module
   to add, and anything it did add would either duplicate a name (boot failure)
   or create a SECOND contract for a table that already has one — which is the
   exact drift the registry framework exists to prevent.

   HISTORY: 11 of those 13 keys were WRONG — taken from the plan document rather
   than from INFORMATION_SCHEMA, which is build-status lesson 1 happening a
   second time. They have since been corrected in aksPromote.js from the
   catalogue-verified `key` fields below, and keyDefects() now proves it by
   diffing the LIVE registry rather than a snapshot: GET /preflight reports
   `registryKeyDefects: []`. `registryKey` / `keyOk` below are kept only as the
   historical record of what was wrong; nothing computes from them.

   WHAT THIS FILE DOES CARRY
   The authoritative OPT PR table metadata, as NON-ENUMERABLE named exports so
   Object.entries() above cannot see them:

     OPT_PR_TABLES      per-table source/target/key/mode, catalogue-verified
     OPT_PR_TABLE_MAP   dbo.<name> -> fully qualified Snowflake name. This is the
                        map the CTE translator rewrites table references with,
                        and it is an explicit map rather than a prefix rule
                        because the Silver names are abbreviated
                        (OPT_PR_STORE_MONTH_DISP -> SLV_OPT_PR_ST_MTH_DISP).
     OPT_PR_OUTPUTS     the GOLD / AKS_OPS output tables and their write scopes
     keyDefects()       diffs aksPromote's REGISTRY against `key` below, live.
                        Empty today. KEY_DEFECTS is a getter alias.
     verifyKeys()       runs the corrections against INFORMATION_SCHEMA on both
                        engines and reports; called by
                        GET /api/aks-opt-pr/preflight

   Source of truth for every key below: sys.indexes / sys.index_columns on
   DEMANFORCASTING, read 2026-08-11. Not the plan, not the inline CREATE TABLE
   statements in saleplan.js — those disagree with the deployed tables (see the
   OPT_PR_ACC_DENSITY note).
   ============================================================================ */

const MODE = {
  MERGE: 'MERGE', REPLACE_ALL: 'REPLACE_ALL', REPLACE_SCOPE: 'REPLACE_SCOPE',
  APPEND: 'APPEND', DERIVED: 'DERIVED',
};

const DB = process.env.AKS_SF_DATABASE || process.env.SF_DATABASE || 'V2RETAIL';

/* ============================================================================
   1. THE 13 INPUTS  (Bronze -> Silver)
   ----------------------------------------------------------------------------
   `key` is the REAL primary key. `registryKey` is what aksPromote.js declared
   BEFORE the key corrections, kept here so the divergence is visible in code
   rather than only in a document. `keyOk` is the one-bit summary.

   ══ THE MODE DEFECT — FIXED 2026-08-12, NO LONGER A WORKAROUND ══════════════
   Twelve of these thirteen are MODE.MERGE. The justification that used to sit
   here — "matching the live uploader: each OPT PR input file is a whole-table
   replacement (upload.js truncates then inserts)" — was FALSE. Every one of the
   twelve live OPT PR uploaders is a `MERGE … WHEN MATCHED UPDATE / WHEN NOT
   MATCHED INSERT` (routes at upload.js:3065, 3177, 3305, 3532, 3677, 3814, 3936,
   4058, 4617, 4744, 4852, 4958; the MERGE statements themselves at :3103, :3227,
   :3389, :3593, :3738, :3860, :3983, :4103, :4663, :4790, :4893, :5016, plus the
   network-folder importers at :4192, :4255, :4369, :4383, :4387, :4421, :4483
   which use the same keys). Rows absent from the file are LEFT ALONE on SQL
   Server; REPLACE_ALL deleted them. Only OPT_PR_GRT_CONSIDERATION has a
   truncate, and only when its page's "Remove all & Insert" radio is chosen
   (upload.js:3385, guarded by mode !== the default 'upsert' at :3307).

   aksPromote.js now declares MODE.MERGE for all twelve, so:
     · routes/akash/optPr.js's carryForward() is DELETED — MERGE does natively
       what it was emulating, and a duplicated emulation is one more thing to
       keep in step.
     · `?mode=replace` (the GRT Considerations radio) is implemented in optPr.js
       as an anti-join DELETE of the Silver rows this load does not mention,
       running AFTER the promote. That ordering is deliberate: a pre-promote wipe
       would re-create the defect where a file rejected by the assertions has
       already destroyed the data the assertions were protecting.
   The thirteenth, OPT_PR_RDC_GRT_MAP, has no uploader at all and stays
   REPLACE_ALL — see its note in aksPromote.js.
   ========================================================================== */
const OPT_PR_TABLES = {
  OPT_PR_STORE_MONTH_DISP: {
    source: 'OPT_PR_STORE_MONTH_DISP',
    bronze: 'BRZ_OPT_PR_ST_MTH_DISP', silver: 'SLV_OPT_PR_ST_MTH_DISP',
    key: ['ST_CD', 'MAJCAT', 'RNG_SEG', 'MONTH_YEAR'],
    upper: ['ST_CD', 'MAJCAT', 'RNG_SEG', 'MONTH_YEAR'],
    mode: MODE.MERGE, liveRows: 8322624,
    registryKey: ['ST_CD', 'MAJ_CAT', 'MONTH_YEAR'], keyOk: false,
    note: 'Left side of the FULL OUTER JOIN. Column is MAJCAT, not MAJ_CAT.',
  },
  OPT_PR_STORE_MONTH_SALE: {
    source: 'OPT_PR_STORE_MONTH_SALE',
    bronze: 'BRZ_OPT_PR_ST_MTH_SALE', silver: 'SLV_OPT_PR_ST_MTH_SALE',
    key: ['ST_CD', 'MAJCAT', 'RNG_SEG', 'MONTH_YEAR'],
    upper: ['ST_CD', 'MAJCAT', 'RNG_SEG', 'MONTH_YEAR'],
    mode: MODE.MERGE, liveRows: 6000000,
    registryKey: ['ST_CD', 'MAJ_CAT', 'MONTH_YEAR'], keyOk: false,
    note: 'Right side of the FULL OUTER JOIN.',
  },
  OPT_PR_STORE_WEEK_DISP: {
    source: 'OPT_PR_STORE_WEEK_DISP',
    bronze: 'BRZ_OPT_PR_ST_WK_DISP', silver: 'SLV_OPT_PR_ST_WK_DISP',
    key: ['ST_CD', 'MAJCAT', 'RNG_SEG', 'WEEK_KEY'],
    upper: ['ST_CD', 'MAJCAT', 'RNG_SEG', 'WEEK_KEY'],
    mode: MODE.MERGE, liveRows: 200,
    registryKey: ['ST_CD', 'MAJ_CAT', 'YEAR_WEEK'], keyOk: false,
    note: 'The week column is WEEK_KEY. There is no YEAR_WEEK column. '
        + 'Not read by the month-grain OPT PR CTE.',
  },
  OPT_PR_STORE_WEEK_SALE: {
    source: 'OPT_PR_STORE_WEEK_SALE',
    bronze: 'BRZ_OPT_PR_ST_WK_SALE', silver: 'SLV_OPT_PR_ST_WK_SALE',
    key: ['ST_CD', 'MAJCAT', 'RNG_SEG', 'WEEK_KEY'],
    upper: ['ST_CD', 'MAJCAT', 'RNG_SEG', 'WEEK_KEY'],
    mode: MODE.MERGE, liveRows: 200,
    registryKey: ['ST_CD', 'MAJ_CAT', 'YEAR_WEEK'], keyOk: false,
  },
  OPT_PR_ST_STK: {
    source: 'OPT_PR_ST_STK',
    bronze: 'BRZ_OPT_PR_ST_STK', silver: 'SLV_OPT_PR_ST_STK',
    key: ['ST_CD', 'MAJ_CAT', 'RNG_SEG'],
    upper: ['ST_CD', 'MAJ_CAT', 'RNG_SEG'],
    mode: MODE.MERGE, liveRows: 693552,
    registryKey: ['ST_CD', 'MAJ_CAT'], keyOk: false,
    note: 'Store opening stock. ONE snapshot, no month column — the same STK_Q '
        + 'is applied to every month in a multi-month run. RNG_SEG is part of '
        + 'the key; without it the uniqueness assertion would reject clean data.',
  },
  OPT_PR_DC_GRT_STK: {
    source: 'OPT_PR_DC_GRT_STK',
    bronze: 'BRZ_OPT_PR_DC_GRT_STK', silver: 'SLV_OPT_PR_DC_GRT_STK',
    key: ['GRT_CD', 'MAJ_CAT', 'RNG_SEG'],
    upper: ['GRT_CD', 'MAJ_CAT', 'RNG_SEG'],
    mode: MODE.MERGE, liveRows: 2236,
    registryKey: ['RDC_CD', 'MAJ_CAT'], keyOk: false,
    note: 'Keyed by GRT_CD (FRKH / KOL), NOT RDC_CD. There is no RDC_CD column. '
        + 'Also carries an undocumented third measure STK_Q that the CTE ignores.',
  },
  OPT_PR_DC_GRT_MONTHLY: {
    source: 'OPT_PR_DC_GRT_MONTHLY',
    bronze: 'BRZ_OPT_PR_DC_GRT_MONTHLY', silver: 'SLV_OPT_PR_DC_GRT_MONTHLY',
    key: ['GRT_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'],
    upper: ['GRT_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'],
    mode: MODE.MERGE, liveRows: 0,
    registryKey: ['RDC_CD', 'MAJ_CAT', 'MONTH_YEAR'], keyOk: false,
    inlineDdl: 'saleplan.js:7916',
    note: 'Optional monthly override, preferred over OPT_PR_DC_GRT_STK when a '
        + 'row exists. EMPTY in production, so DC/GRT stock always comes from '
        + 'the static table today.',
  },
  OPT_PR_GRT_CONS_PCT: {
    source: 'OPT_PR_GRT_CONS_PCT',
    bronze: 'BRZ_OPT_PR_GRT_CONS_PCT', silver: 'SLV_OPT_PR_GRT_CONS_PCT',
    key: ['GRT_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'],
    upper: ['GRT_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'],
    mode: MODE.MERGE, liveRows: 26832,
    registryKey: ['ZONE', 'MONTH_YEAR'], keyOk: false,
    note: 'There is no column called ZONE. CONS_PCT is stored as a FRACTION '
        + '(0.35) and the CTE multiplies by 100. When no row matches the '
        + 'zone/month the CTE falls back to the constant '
        + 'optPrConfig.grtConsPctDefault (25) — that fallback is the difference '
        + 'between a NULL and a number in the output and must survive any '
        + 'translation. In production it is taken for EVERY row: this table '
        + 'holds only FY 2027-28 months while DISP/SALE hold only FY 2026-27, '
        + 'so the join never matches (measured: 0 overlapping months).',
  },
  OPT_PR_DISP_CONS_PCT: {
    source: 'OPT_PR_DISP_CONS_PCT',
    bronze: 'BRZ_OPT_PR_DISP_CONS_PCT', silver: 'SLV_OPT_PR_DISP_CONS_PCT',
    key: ['GRT_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'],
    upper: ['GRT_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'],
    mode: MODE.MERGE, liveRows: 0,
    registryKey: ['MAJ_CAT', 'MONTH_YEAR'], keyOk: false,
    inlineDdl: 'saleplan.js:7935',
    note: 'Display consumption multiplier, falls back to '
        + 'optPrConfig.dispConsPct (1.0). EMPTY in production.',
  },
  OPT_PR_GRT_CONSIDERATION: {
    source: 'OPT_PR_GRT_CONSIDERATION',
    bronze: 'BRZ_OPT_PR_GRT_CONSIDERATION', silver: 'SLV_OPT_PR_GRT_CONSIDERATION',
    key: ['RDC_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'],
    upper: ['RDC_CD', 'MAJ_CAT', 'MONTH_YEAR'],
    // RNG_SEG deliberately NOT in `upper` and NOT blank-to-nulled: it was added
    // to this table later with DEFAULT '', so blank (not NULL) is the historical
    // "no segment" marker and turning it into NULL would change which rows join.
    blankToNull: ['RDC_CD', 'MAJ_CAT', 'MONTH_YEAR'],
    mode: MODE.MERGE, liveRows: 24,
    registryKey: ['RDC_CD', 'MAJ_CAT'], keyOk: false,
    note: 'GRT quantity per RDC x MAJ_CAT x RNG_SEG x month. Read by the CO '
        + 'Option PR engine (spec col W), not by OPT_PR_CALC_CTE.',
  },
  OPT_PR_ACC_DENSITY: {
    source: 'OPT_PR_ACC_DENSITY',
    bronze: 'BRZ_OPT_PR_ACC_DENSITY', silver: 'SLV_OPT_PR_ACC_DENSITY',
    key: ['ST_CD', 'MAJ_CAT'],
    upper: ['ST_CD', 'MAJ_CAT'],
    mode: MODE.MERGE, liveRows: 252560,
    registryKey: ['ST_CD', 'MAJ_CAT'], keyOk: true,
    inlineDdl: 'saleplan.js:7783',
    note: 'NO RNG_SEG — one density serves all four segments. Drives OPT_CNT '
        + 'and OPT_MBQ; a missing row gives OPT_DENSITY=0, OPT_CNT=NULL, '
        + 'OPT_MBQ=1 (the fallback branch). '
        + 'The DEPLOYED column order is ST_CD, MAJ_CAT, ST_NM, OPT_DISP_Q, but '
        + 'the inline CREATE in saleplan.js declares ST_CD, ST_NM, MAJ_CAT, '
        + 'OPT_DISP_Q. The deployed table does not match the code that claims '
        + 'to create it; the catalogue order is the one mirrored.',
  },
  OPT_PR_MAJ_SEG_PR: {
    source: 'OPT_PR_MAJ_SEG_PR',
    bronze: 'BRZ_OPT_PR_MAJ_SEG_PR', silver: 'SLV_OPT_PR_MAJ_SEG_PR',
    key: ['DC_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'],
    upper: ['DC_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'],
    mode: MODE.MERGE, liveRows: 8944,
    registryKey: ['MAJ_CAT', 'RNG_SEG'], keyOk: false,
    note: 'The DC column here is DC_CD — a THIRD spelling of the same concept '
        + 'in one module (RDC_CD on the store tables, GRT_CD on the stock '
        + 'tables, DC_CD here).',
  },
  OPT_PR_RDC_GRT_MAP: {
    source: 'OPT_PR_RDC_GRT_MAP',
    bronze: 'BRZ_OPT_PR_RDC_GRT_MAP', silver: 'SLV_OPT_PR_RDC_GRT_MAP',
    key: ['RDC_CD'],
    upper: ['RDC_CD', 'GRT_CD'],
    mode: MODE.REPLACE_ALL, liveRows: 2, seeded: true,
    registryKey: ['RDC_CD'], keyOk: true,
    inlineDdl: 'saleplan.js:7885',
    note: 'The 2-row bridge the whole lookup chain hangs off: DH24 -> FRKH, '
        + 'DW01 -> KOL. Seeded by db-scripts/241, not uploaded. If it is empty '
        + 'every GRT and DC lookup misses and the algorithm runs to completion '
        + 'on the 25% fallback with zero DC and zero GRT stock — a full result '
        + 'of plausible, wrong numbers. Asserted by /preflight before compute.',
  },
};

/* ============================================================================
   2. dbo.<table>  ->  fully qualified Snowflake name
   ----------------------------------------------------------------------------
   The translator rewrites table references with THIS map and nothing else. An
   explicit map, not a prefix rule, because the Silver names are abbreviated and
   a prefix rule would silently leave an unmapped table pointing at dbo.
   ========================================================================== */
const OPT_PR_TABLE_MAP = Object.freeze(Object.fromEntries(
  Object.values(OPT_PR_TABLES).map(t => [`dbo.${t.source}`, `${DB}.AKS_SILVER.${t.silver}`])
));

/* ============================================================================
   3. OUTPUTS  (GOLD + AKS_OPS)
   ----------------------------------------------------------------------------
   Not promoted — written directly by the engine, so they are not registry
   entries. `deleteScope` is the replace semantics the MSSQL original has, and
   reproducing it exactly is the difference between a re-save replacing rows and
   silently doubling them.
   ========================================================================== */
const OPT_PR_OUTPUTS = {
  OPT_PR_RESULT: {
    schema: 'AKS_GOLD', table: 'GLD_OPT_PR_RESULT',
    key: ['ST_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'],
    cluster: ['MONTH_YEAR', 'ST_CD', 'MAJ_CAT', 'RNG_SEG'],
    wasIndex: 'IX_OPT_PR_RESULT_KEY',
    // saleplan.js:8880 / opt_pr.py — single-valued filters, five of them.
    deleteScope: { kind: 'single', cols: ['MONTH_YEAR', 'ST_CD', 'MAJ_CAT', 'RNG_SEG', 'RDC_CD'] },
    droppedIdentity: 'ID BIGINT IDENTITY',
  },
  CO_OPT_OPTIONS_RESULT: {
    schema: 'AKS_GOLD', table: 'GLD_CO_OPT_OPTIONS_RESULT',
    key: ['ST_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'],
    cluster: ['MONTH_YEAR', 'MAJ_CAT', 'RNG_SEG', 'ST_CD'],
    wasIndex: 'IX_CO_OPT_OPTIONS_RESULT_KEY',
    // co_opt_pr.py:1102 — FOUR pipe-delimited MULTI-selects. Four, not three.
    deleteScope: { kind: 'multi', cols: ['MONTH_YEAR', 'MAJ_CAT', 'RNG_SEG', 'RDC_CD'] },
    droppedIdentity: 'ID BIGINT IDENTITY',
    note: 'RUN_ID points at dbo.CO_OPT_OPTIONS_RUN — a 19th table that is NOT '
        + 'in the P5 scope list and has no Snowflake home, so RUN_ID is carried '
        + 'as a plain NUMBER with no parent table.',
  },
  CO_OPT_PR_RESULT: {
    schema: 'AKS_GOLD', table: 'GLD_CO_OPT_PR_RESULT',
    key: ['MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR', 'OPT_NO'],
    cluster: ['MONTH_YEAR', 'MAJ_CAT', 'RNG_SEG', 'OPT_NO'],
    wasIndex: 'IX_CO_OPT_PR_RESULT_KEY',
    // co_opt_pr.py:1158 — THREE lists. No RDC_CD: the BATTA grain has no RDC.
    deleteScope: { kind: 'multi', cols: ['MONTH_YEAR', 'MAJ_CAT', 'RNG_SEG'] },
    droppedIdentity: 'ID BIGINT IDENTITY',
  },
  OPT_PR_SAVE_LOG: {
    schema: 'AKS_OPS', table: 'OPT_PR_SAVE_LOG', key: ['SAVE_ID'],
    droppedIdentity: 'ID BIGINT IDENTITY -> SAVE_ID VARCHAR(64) minted in Node',
  },
  CO_OPT_PR_SAVE_LOG: {
    schema: 'AKS_OPS', table: 'CO_OPT_PR_SAVE_LOG', key: ['SAVE_ID'],
    droppedIdentity: 'ID BIGINT IDENTITY -> SAVE_ID VARCHAR(64) minted in Node',
  },
};

/* ============================================================================
   4. THE REGISTRY KEY DEFECTS — computed against the LIVE registry
   ----------------------------------------------------------------------------
   Originally this compared `key` against a HAND-COPIED SNAPSHOT of what
   aksPromote declared (the `registryKey` / `keyOk` fields above). The 13 entries
   have since been corrected in aksPromote.js — but the snapshot was not updated,
   so /preflight went on reporting 11 defects that no longer existed. A stale
   self-report is worse than none: it trains a reader to ignore the field, and
   on Snowflake the promote assertion IS the uniqueness constraint, so the one
   time it fires for real it has to be believed.

   It now reads planning-service/src/db/aksPromote.js at call time and diffs the
   ACTUAL registered key against the catalogue-verified one, so it cannot go
   stale again and an entry deleted from the registry is reported as missing
   rather than silently passing. `registryKey` / `keyOk` are kept above purely as
   the historical record of what was wrong; nothing computes from them any more.

   The require is LAZY on purpose: aksPromote requires this file while building
   its REGISTRY, so a top-level require here would be a cycle and would see a
   half-built module.
   ========================================================================== */
function keyDefects() {
  let REGISTRY;
  try { ({ REGISTRY } = require('./aksPromote')); }
  catch (e) { return [{ logical: '(all)', problem: `cannot read aksPromote: ${e.message}` }]; }

  const out = [];
  for (const [name, t] of Object.entries(OPT_PR_TABLES)) {
    const entry = REGISTRY[name];
    if (!entry) {
      out.push({ logical: name, registered: null, real: t.key,
                 problem: 'not registered in aksPromote.REGISTRY — it cannot be promoted at all' });
      continue;
    }
    const registered = (entry.key || []).map(k => k.toUpperCase());
    const real = t.key.map(k => k.toUpperCase());
    // Columns aksPromote would look for that the table does not have. These are
    // the ones that make promote() throw rather than mis-key silently.
    const phantomColumns = registered.filter(k => !real.includes(k));
    const missingFromKey = real.filter(k => !registered.includes(k));
    // The MODE is checked too, since 2026-08-12. Eleven wrong keys were found by
    // this function; twelve wrong MODES were not, because nothing compared them.
    // A wrong mode is the quieter defect of the two — a wrong key 422s the upload,
    // a wrong mode returns 200 and deletes the rows the file did not mention.
    const modeMismatch = entry.mode !== t.mode
      ? { registeredMode: entry.mode, realMode: t.mode } : null;
    if (phantomColumns.length || missingFromKey.length || modeMismatch) {
      out.push({
        logical: name, registered: entry.key, real: t.key,
        phantomColumns, missingFromKey, ...(modeMismatch || {}),
      });
    }
  }
  return out;
}

/** Emit the corrected REGISTRY block as source text, ready to paste. */
function correctedRegistryBlock() {
  const lines = ['  // ── OPT PR inputs (P5, keys verified against sys.indexes) ─────────────'];
  for (const [name, t] of Object.entries(OPT_PR_TABLES)) {
    lines.push(`  ${name}: {`);
    lines.push(`    bronze: '${t.bronze}', silver: '${t.silver}',`);
    // The mode comes from the entry, never a literal: eleven of these were
    // REPLACE_ALL when they should have been MERGE, and a hard-coded mode here
    // would have re-emitted the defect every time someone pasted this output.
    lines.push(`    key: [${t.key.map(k => `'${k}'`).join(', ')}], mode: MODE.${t.mode},`);
    lines.push(`    upper: [${t.upper.map(k => `'${k}'`).join(', ')}],`);
    if (t.blankToNull) {
      lines.push(`    blankToNull: [${t.blankToNull.map(k => `'${k}'`).join(', ')}],`);
    }
    if (t.note) lines.push(`    note: ${JSON.stringify(t.note)},`);
    lines.push('  },');
  }
  return lines.join('\n');
}

/**
 * Verify the keys above against the live catalogues, on BOTH engines.
 *
 * This is the check that would have caught the 11 defects before they shipped,
 * and it is cheap enough to run on demand. It never guesses: a column either is
 * in INFORMATION_SCHEMA or it is not.
 *
 * @param {object} sf   the ../snowflake adapter (injected so this file has no
 *                      hard dependency on a live connection at require time)
 * @returns {Promise<{ok:boolean, tables:Array, defects:Array}>}
 */
async function verifyKeys(sf) {
  const out = [];
  for (const [name, t] of Object.entries(OPT_PR_TABLES)) {
    const row = { logical: name, silver: t.silver, key: t.key, problems: [] };
    for (const layer of [['AKS_BRONZE', t.bronze], ['AKS_SILVER', t.silver]]) {
      let cols;
      try {
        cols = (await sf.columnsOf(layer[0], layer[1])).map(c => c.COLUMN_NAME.toUpperCase());
      } catch (e) {
        row.problems.push(`${layer[0]}.${layer[1]}: ${e.message}`);
        continue;
      }
      if (!cols.length) { row.problems.push(`${layer[0]}.${layer[1]} does not exist`); continue; }
      const missing = t.key.filter(k => !cols.includes(k.toUpperCase()));
      if (missing.length) row.problems.push(`${layer[0]}.${layer[1]} lacks ${missing.join(', ')}`);
      row[layer[0] === 'AKS_BRONZE' ? 'bronzeCols' : 'silverCols'] = cols.length;
    }
    row.ok = row.problems.length === 0;
    out.push(row);
  }
  return {
    ok: out.every(r => r.ok),
    tables: out,
    // Surfaced on every preflight so the aksPromote defect cannot be forgotten.
    registryDefects: keyDefects(),
  };
}

/* ============================================================================
   EXPORTS
   ----------------------------------------------------------------------------
   module.exports has NO enumerable own properties, so the aksPromote loader's
   Object.entries() sees an empty object and registers nothing. Everything below
   is attached non-enumerably and is reachable normally:
       const optpr = require('./aksRegistry.optpr');
       optpr.OPT_PR_TABLE_MAP['dbo.OPT_PR_ST_STK']
   Do NOT convert these to plain properties without first fixing the 11 keys in
   aksPromote.js — a plain export named OPT_PR_TABLES would be registered as a
   table called "OPT_PR_TABLES" and would corrupt /schema-check.
   ========================================================================== */
module.exports = {};
for (const [name, value] of Object.entries({
  MODE, OPT_PR_TABLES, OPT_PR_TABLE_MAP, OPT_PR_OUTPUTS,
  keyDefects, correctedRegistryBlock, verifyKeys,
})) {
  Object.defineProperty(module.exports, name, { value, enumerable: false });
}
// Back-compat alias: KEY_DEFECTS used to be a frozen array; it is now computed.
// It MUST be a real getter, not a value: evaluating it here would call
// keyDefects() -> require('./aksPromote') DURING aksPromote's own require of
// this file, and the half-built module has no REGISTRY yet. Non-enumerable, so
// the aksPromote loader's Object.entries() still sees nothing to register.
Object.defineProperty(module.exports, 'KEY_DEFECTS', {
  get: keyDefects, enumerable: false,
});
