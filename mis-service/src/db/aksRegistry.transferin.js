'use strict';
/* ============================================================================
   aksRegistry.transferin.js — AKASH SIR MODULE : Transfer In & Purchase Plan (P4)
   ----------------------------------------------------------------------------
   Promotion contracts for the largest table family in the migration: the weekly
   TRF_* inputs, the monthly MTF_* inputs, and the eight sub-level dimensions
   each of those families is sliced by.

   Loaded by aksPromote.js through its per-module extension loop. A duplicate
   logical name is a HARD ERROR there, which is why the eight weekly inputs that
   P1 already registered (TRF_BIN_CAPACITY, TRF_SALE_QTY, TRF_DISP_QTY,
   TRF_STORE_STOCK, TRF_DC_STOCK, TRF_DEL_PENDING, TRF_GRT_CONTRIBUTION,
   TRF_WEEK_CALENDAR) are NOT repeated here — they are reused as-is.

   ────────────────────────────────────────────────────────────────────────────
   THE DIMENSION LISTS, READ FROM THE CATALOGUE — NOT FROM THE PLAN
   ────────────────────────────────────────────────────────────────────────────
   Weekly  (4): MVGR, SZ, SEG, VND
   Monthly (8): MVGR, SZ, SEG, VND, YRN, FIT, CLR, WVE

   Two traps found while enumerating dbo:

     1. "SEG_W" IS NOT A DIMENSION. It is the WIDE base table of the SEG
        dimension (MTF_CONT_SEG_W). Treating it as a ninth dimension would have
        produced MTF_CONT_SEG_W_W and a set of tables nothing reads.

     2. The weekly family has FOUR dimensions, the monthly family EIGHT. YRN /
        FIT / CLR / WVE exist ONLY monthly (no TRF_CONT_YRN in dbo). A generator
        that assumed one list would have created 16 phantom weekly tables.

   ────────────────────────────────────────────────────────────────────────────
   WIDE vs LONG — why both shapes are registered
   ────────────────────────────────────────────────────────────────────────────
   The monthly module stores month series two ways and the migration must keep
   BOTH, because different consumers read different shapes:

     * `<name>_W`   the real table: one row per key + 12 month slots
                    (M0..M11 value, C0..C11 contribution, R0..R11 revised).
                    This is what the uploader writes and the grid pages.
     * `<name>`     a VIEW that unpivots those slots back to one row per month.
                    ml-engine and the Generate step read this shape.

   Only the `_W` table is registered here — a view is not promotable. The views
   are created in db-scripts/232.

   The five CM_0..CM_11 "wide" monthly inputs are the mirror image: the TABLE is
   long (`MTF_SALE_QTY_LONG`) and the VIEW is wide (`MTF_SALE_QTY`). Registering
   the wide view would silently promote nothing, so the LONG table is registered
   and the view is created in 232.

   ────────────────────────────────────────────────────────────────────────────
   EVERY KEY BELOW WAS VERIFIED AGAINST LIVE DATA
   ────────────────────────────────────────────────────────────────────────────
   A GROUP BY ... HAVING COUNT(*) > 1 probe was run on dbo for all 33 distinct
   key shapes: zero duplicate groups, zero NULL key values. Snowflake does not
   enforce UNIQUE, so the aksPromote assertion is the only constraint these
   tables will have — registering a key that is not actually unique would turn
   every upload into a 422.
   ============================================================================ */

const { MODE } = (() => {
  // MODE lives in aksPromote, which requires THIS file — so it cannot be
  // required back without a cycle. The five values are stable string constants
  // (plan sheet 07 §8) and are restated rather than imported.
  return {
    MODE: {
      MERGE: 'MERGE',
      REPLACE_ALL: 'REPLACE_ALL',
      REPLACE_SCOPE: 'REPLACE_SCOPE',
      APPEND: 'APPEND',
      DERIVED: 'DERIVED',
    },
  };
})();

const WEEKLY_DIMS  = ['MVGR', 'SZ', 'SEG', 'VND'];
const MONTHLY_DIMS = ['MVGR', 'SZ', 'SEG', 'VND', 'YRN', 'FIT', 'CLR', 'WVE'];

// The per-dimension contribution column in the WEEKLY tables is named after the
// dimension, not SUB_VALUE — TRF_CONT_MVGR.MVGR_CD, TRF_CONT_SZ.SZ,
// TRF_CONT_SEG.SEG, TRF_CONT_VND.VND_CD. Read from INFORMATION_SCHEMA; the
// monthly equivalents all use SUB_VALUE.
const WEEKLY_CONT_COL = { MVGR: 'MVGR_CD', SZ: 'SZ', SEG: 'SEG', VND: 'VND_CD' };

const REGISTRY = {};

/** Register one entry, refusing an accidental in-file collision. */
function add(logical, spec) {
  if (REGISTRY[logical]) {
    throw new Error(`aksRegistry.transferin: "${logical}" registered twice in this file`);
  }
  REGISTRY[logical] = spec;
}

/* ============================================================================
   1. WEEKLY — sub-level inputs (4 dimensions × 3 families = 12 tables)
   ----------------------------------------------------------------------------
   All three families are REPLACE_ALL because the weekly uploader's default mode
   is `replace`, which TRUNCATEs before inserting (transferInPlan.js ~line 245).
   Copying that exactly matters: MERGE here would leave last month's rows behind
   in a table the plan then sums.

   RE-VERIFIED 2026-08-12, exact lines: routes/transferInPlan.js:215 is the one
   shared handler (POST /upload/:table); :217 `mode = (req.body.mode||'replace')`;
   :246 `TRUNCATE TABLE dbo.${cfg.dbTable}`; :249 bulkInsert. Every table below
   resolves through TABLE_CFG at :39-:50. mode='append' skips the truncate but is
   the non-default radio, so REPLACE_ALL is the contract. Unchanged by the audit.

   The source tables carry an IDENTITY column `ID`. It is deliberately absent
   from every key — Snowflake sequences are not reproducible, so a key holding
   one makes the uniqueness assertion meaningless (plan sheet 12 §4).
   ========================================================================== */
for (const dim of WEEKLY_DIMS) {
  const col = WEEKLY_CONT_COL[dim];
  add(`TRF_CONT_${dim}`, {
    bronze: `BRZ_TRF_CONT_${dim}`, silver: `SLV_TRF_CONT_${dim}`,
    key: ['ST_CD', 'MAJ_CAT', col], mode: MODE.REPLACE_ALL,
    upper: ['ST_CD', 'MAJ_CAT', col],
    note: `Weekly ${dim} contribution %. The sub-value column is ${col}, not SUB_VALUE `
        + `— the weekly family names it after the dimension and the monthly family does not.`,
  });

  add(`TRF_SUB_ST_STK_${dim}`, {
    bronze: `BRZ_TRF_SUB_ST_STK_${dim}`, silver: `SLV_TRF_SUB_ST_STK_${dim}`,
    key: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'SNAP_DATE'], mode: MODE.REPLACE_ALL,
    upper: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE'],
    note: 'SNAP_DATE is part of the key but NOT trimmed/uppered — it is a DATE, and '
        + 'aksPromote restricts those transforms to text columns. '
        + `MODE VERIFIED: routes/transferInPlan.js:${{ MVGR: 43, SZ: 44, SEG: 45, VND: 46 }[dim]} `
        + '(TABLE_CFG) + :246 (TRUNCATE) + :217 (mode default "replace"). audit 2026-08-12.',
  });

  add(`TRF_SUB_DC_STK_${dim}`, {
    bronze: `BRZ_TRF_SUB_DC_STK_${dim}`, silver: `SLV_TRF_SUB_DC_STK_${dim}`,
    key: ['RDC_CD', 'MAJ_CAT', 'SUB_VALUE', 'SNAP_DATE'], mode: MODE.REPLACE_ALL,
    upper: ['RDC_CD', 'MAJ_CAT', 'SUB_VALUE'],
    note: (dim === 'SEG'
      ? 'SOURCE BUG PRESERVED IN THE SCHEMA, FIXED IN THE CONFIG: transferInPlan.js '
      + 'TABLE_CFG.sub_dc_stk_seg (:49) lists ST_CD as its first column, but '
      + 'dbo.TRF_SUB_DC_STK_SEG has RDC_CD and no ST_CD — so that upload cannot ever have '
      + 'worked. Re-confirmed 2026-08-12 against the Snowflake catalogue: '
      + 'AKS_SILVER.SLV_TRF_SUB_DC_STK_SEG is (RDC_CD, MAJ_CAT, SUB_VALUE, DC_STK_Q, '
      + 'GRT_STK_Q, W_GRT_STK_Q, SNAP_DATE) — no ST_CD. The table is keyed on the column '
      + 'that actually exists. '
      : '')
      + `MODE VERIFIED: routes/transferInPlan.js:${{ MVGR: 47, SZ: 48, SEG: 49, VND: 50 }[dim]} `
      + '(TABLE_CFG) + :246 (TRUNCATE) + :217 (mode default "replace"). audit 2026-08-12.',
  });
}

/* ============================================================================
   2. MONTHLY — non-dimensional inputs
   ----------------------------------------------------------------------------
   Five of these are LONG tables behind a wide CM_0..CM_11 VIEW. Their upload
   path (longUpsert, transferInPlanMonth.js ~line 604) deletes every MONTH_YEAR
   present in the file and re-inserts, which is exactly REPLACE_SCOPE scoped on
   MONTH_YEAR — so the mode is copied, not chosen.

   RE-VERIFIED 2026-08-12, exact lines. One shared handler,
   routes/transferInPlanMonth.js:951 POST /upload/:table, mode default 'replace'
   at :953, and it forks:
     · cfg.longFormat  -> longUpsert(:604). mode 'replace' => `DELETE FROM
       dbo.<baseTable> WHERE MONTH_YEAR IN (<the file's months>)` (:616) then a
       per-(key, MONTH_YEAR) MERGE (:649)  ==  REPLACE_SCOPE on MONTH_YEAR.
     · everything else -> `TRUNCATE TABLE dbo.<dbTable>` (:1211) then bulkInsert
       (:1214)                                              ==  REPLACE_ALL.
   The live page's radio for the plain-table panels is ALSO 'replace'
   (frontend TrfInPlanMonthBulkUpload.jsx:1110), so both defaults agree with the
   declarations below. No mode changed in this file.

   ONE THING WORTH KNOWING, because it looks like a discrepancy and is not: the
   LONG panels' live radio defaults to 'append' (TrfInPlanMonthBulkUpload.jsx:576),
   which is longUpsert's pure-MERGE branch. REPLACE_SCOPE still mirrors 'replace'
   faithfully, and routes/akash/transferInMonth.js:564 maps 'append' to a promote
   with NO loadId, i.e. "replay every Bronze row for these months", which
   reproduces the MERGE result out of the append-only Bronze. That mapping is why
   the scope mode is safe for both radio positions.
   ========================================================================== */
add('MTF_MONTH_CALENDAR', {
  bronze: 'BRZ_MTF_MONTH_CALENDAR', silver: 'SLV_MTF_MONTH_CALENDAR',
  key: ['MONTH_ID'], mode: MODE.REPLACE_ALL,
  verify: { minRows: 1 },
  note: 'MONTH_ID is a plain uploaded integer, not an identity — safe as a key. '
      + 'CAL_MONTH is the CALENDAR month (Jun=6), and the CM_n slots are FISCAL '
      + 'offsets (Jun=CM_0). The export CASE that maps between them is in the route; '
      + 'do not "fix" either name. '
      + 'MODE VERIFIED: routes/transferInPlanMonth.js:85 (TABLE_CFG, no `long`) + '
      + ':1211 (TRUNCATE) + :953 (mode default "replace"). audit 2026-08-12.',
});

add('MTF_BIN_CAPACITY', {
  bronze: 'BRZ_MTF_BIN_CAPACITY', silver: 'SLV_MTF_BIN_CAPACITY',
  key: ['MAJ_CAT'], mode: MODE.REPLACE_ALL, upper: ['MAJ_CAT'],
  note: 'MODE VERIFIED: routes/transferInPlanMonth.js:86 (TABLE_CFG, no `long`) + '
      + ':1211 (TRUNCATE) + :953. audit 2026-08-12.',
});

add('MTF_DENSITY', {
  bronze: 'BRZ_MTF_DENSITY', silver: 'SLV_MTF_DENSITY',
  key: ['MAJ_CAT'], mode: MODE.REPLACE_ALL, upper: ['MAJ_CAT'],
  note: 'MODE VERIFIED: routes/transferInPlanMonth.js:87 (TABLE_CFG, no `long`) + '
      + ':1211 (TRUNCATE) + :953. audit 2026-08-12.',
});

add('MTF_STORE_STOCK', {
  bronze: 'BRZ_MTF_STORE_STOCK', silver: 'SLV_MTF_STORE_STOCK',
  key: ['ST_CD', 'MAJ_CAT', 'SNAP_DATE'], mode: MODE.REPLACE_ALL,
  upper: ['ST_CD', 'MAJ_CAT'],
  note: 'MODE VERIFIED: routes/transferInPlanMonth.js:92 (TABLE_CFG, no `long`) + '
      + ':1211 (TRUNCATE) + :953. audit 2026-08-12.',
});

add('MTF_DC_STOCK', {
  bronze: 'BRZ_MTF_DC_STOCK', silver: 'SLV_MTF_DC_STOCK',
  key: ['RDC_CD', 'MAJ_CAT', 'SNAP_DATE'], mode: MODE.REPLACE_ALL,
  upper: ['RDC_CD', 'MAJ_CAT'],
  note: 'Monthly DC stock has DC_STK_Q + GRT_STK_Q only. The weekly TRF_DC_STOCK also '
      + 'carries W_GRT_STK_Q; the monthly source file never does, and the column was '
      + 'explicitly dropped in dbo. Kept different on purpose. '
      + 'MODE VERIFIED: routes/transferInPlanMonth.js:93 (TABLE_CFG, no `long`) + '
      + ':1211 (TRUNCATE) + :953. audit 2026-08-12.',
});

add('MTF_SALE_QTY_LONG', {
  bronze: 'BRZ_MTF_SALE_QTY_LONG', silver: 'SLV_MTF_SALE_QTY_LONG',
  key: ['ST_CD', 'MAJ_CAT', 'MONTH_YEAR'], scopeCols: ['MONTH_YEAR'],
  mode: MODE.REPLACE_SCOPE,
  upper: ['ST_CD', 'MAJ_CAT', 'MONTH_YEAR'],
  note: 'THE table; MTF_SALE_QTY is the wide CM_0..CM_11 VIEW over it (db-scripts/232). '
      + '3.19M rows. MONTH_YEAR is a text label like JUN-2026 and MONTH_DATE is its first '
      + 'day — both stored, because every filter uses the label and every window uses the date. '
      + 'MODE VERIFIED: routes/transferInPlanMonth.js:89 (long.baseTable) -> longUpsert '
      + ':616 (DELETE ... WHERE MONTH_YEAR IN (file months)) + :649 (MERGE). '
      + 'Scope column present in Silver: SLV_MTF_SALE_QTY_LONG.MONTH_YEAR. audit 2026-08-12.',
});

add('MTF_DISP_QTY', {
  bronze: 'BRZ_MTF_DISP_QTY', silver: 'SLV_MTF_DISP_QTY',
  key: ['ST_CD', 'MAJ_CAT', 'MONTH_YEAR'], scopeCols: ['MONTH_YEAR'],
  mode: MODE.REPLACE_SCOPE,
  upper: ['ST_CD', 'MAJ_CAT', 'MONTH_YEAR'],
  note: 'NAME TRAP: unlike its four siblings, the display table has NO _LONG suffix — '
      + 'dbo.MTF_DISP_QTY is itself the long table (3.19M rows) and there is no wide view. '
      + 'The route config reflects this: long.baseTable === dbTable. '
      + 'MODE VERIFIED: routes/transferInPlanMonth.js:91 (long.baseTable) -> longUpsert '
      + ':616 + :649. Scope column present: SLV_MTF_DISP_QTY.MONTH_YEAR. audit 2026-08-12.',
});

add('MTF_GRT_CONTRIBUTION_LONG', {
  bronze: 'BRZ_MTF_GRT_CONTRIBUTION_LONG', silver: 'SLV_MTF_GRT_CONTRIBUTION_LONG',
  key: ['SSN', 'MONTH_YEAR'], scopeCols: ['MONTH_YEAR'], mode: MODE.REPLACE_SCOPE,
  upper: ['SSN', 'MONTH_YEAR'],
  note: 'MODE VERIFIED: routes/transferInPlanMonth.js:95 (long.baseTable) -> longUpsert '
      + ':616 + :649. Scope column present: SLV_MTF_GRT_CONTRIBUTION_LONG.MONTH_YEAR. '
      + 'audit 2026-08-12.',
});

add('MTF_STORE_COVER_DAYS_LONG', {
  bronze: 'BRZ_MTF_STORE_COVER_DAYS_LONG', silver: 'SLV_MTF_STORE_COVER_DAYS_LONG',
  key: ['ST_CD', 'MONTH_YEAR'], scopeCols: ['MONTH_YEAR'], mode: MODE.REPLACE_SCOPE,
  upper: ['ST_CD', 'MONTH_YEAR'],
  note: 'Cover days are per STORE, not per store+category — MAJ_CAT is absent by design. '
      + 'MODE VERIFIED: routes/transferInPlanMonth.js:97 (long.baseTable) -> longUpsert '
      + ':616 + :649. Scope column present: SLV_MTF_STORE_COVER_DAYS_LONG.MONTH_YEAR. '
      + 'audit 2026-08-12.',
});

add('MTF_DEL_PEND_LONG', {
  bronze: 'BRZ_MTF_DEL_PEND_LONG', silver: 'SLV_MTF_DEL_PEND_LONG',
  key: ['RDC_CD', 'MAJ_CAT', 'MONTH_YEAR'], scopeCols: ['MONTH_YEAR'],
  mode: MODE.REPLACE_SCOPE,
  upper: ['RDC_CD', 'MAJ_CAT', 'MONTH_YEAR'],
  note: 'MODE VERIFIED: routes/transferInPlanMonth.js:99 (long.baseTable) -> longUpsert '
      + ':616 + :649; SNAP_DATE rides along (snapDate:true) but is not a scope or key '
      + 'column. Scope column present: SLV_MTF_DEL_PEND_LONG.MONTH_YEAR. audit 2026-08-12.',
});

/* ============================================================================
   3. MONTHLY — the dimension-parameterised families
   ----------------------------------------------------------------------------
   Four uploadable families and two generated ones, for each of eight
   dimensions: 48 entries from one loop. Writing these out by hand is how the
   weekly and monthly DC-stock configs drifted apart in the first place.
   ========================================================================== */
for (const dim of MONTHLY_DIMS) {
  // ── RDC-level contribution % (wide: 12 month slots per row) ──
  add(`MTF_CONT_${dim}_W`, {
    bronze: `BRZ_MTF_CONT_${dim}_W`, silver: `SLV_MTF_CONT_${dim}_W`,
    key: ['RDC_CD', 'MAJ_CAT', 'SUB_VALUE', 'SSN', 'FIRST_MONTH_DATE'],
    mode: MODE.MERGE,
    upper: ['RDC_CD', 'MAJ_CAT', 'SUB_VALUE', 'SSN'],
    note: `MERGE, not REPLACE_ALL: the uploader upserts per (key, month) so a single-month `
        + `file must not wipe the other eleven. FIRST_MONTH_DATE is the window anchor — `
        + `slot i is that month + i.\n`
        + `MODE RE-AUDITED 2026-08-12 AND DELIBERATELY KEPT AS MERGE — read this before `
        + `"correcting" it. The wide contribution upload is the only entry in this registry `
        + `whose mode does not match its ROUTE default. The DML is `
        + `utils/wideContUpsert.js:62, a MERGE ON (keyCols, FIRST_MONTH_DATE), preceded at `
        + `:31 by \`if (mode === 'replace') TRUNCATE TABLE dbo.<wideTable>\`; the route `
        + `default is 'replace' (routes/transferInPlanMonth.js:953). BUT the live page never `
        + `sends that: the LONG/wide panel's radio starts on 'append' `
        + `(frontend TrfInPlanMonthBulkUpload.jsx:576), which is the pure-MERGE branch, and `
        + `that is the behaviour users actually have. REPLACE_ALL would be strictly worse in `
        + `BOTH radio positions on the mirror, which is why it was not adopted: the mirror's `
        + `panel is locked to 'replace' (same line, modeLocked), so every upload would wipe `
        + `the table; and 'append' maps to a promote with NO loadId `
        + `(routes/akash/transferInMonth.js:564), where a REPLACE_ALL over `
        + `latest-row-per-key of ALL of append-only Bronze would RESURRECT rows a previous `
        + `truncate had removed. MERGE is a documented, non-data-losing deviation from the `
        + `'replace' radio; the truncate is not reproduced.\n`
        + `SSN IS PART OF THE KEY AND CANNOT BE DROPPED: in the source it is `
        + `NOT NULL DEFAULT '' and '' is a real key value. Verified on live data — `
        + `dbo.MTF_CONT_VND_W has 2 groups that collide on `
        + `(RDC_CD, MAJ_CAT, SUB_VALUE, FIRST_MONTH_DATE) and are separated only by SSN.\n`
        + `BUT '' CANNOT REACH SILVER: the shared FF_AKS_CSV load format is `
        + `EMPTY_FIELD_AS_NULL = TRUE with NULL_IF = ('', ...), so a blank staged field `
        + `becomes NULL in Bronze, and the promote's key_not_null assertion then rejects `
        + `the load. The route therefore writes the sentinel 'NA' for a blank season and `
        + `maps it back to '' on every read — see SSN_BLANK in routes/akash/transferInMonth.js. `
        + `Do not "fix" this by making SSN nullable: that only moves the failure to the `
        + `assertion, which is the only UNIQUE constraint these tables have.`,
  });

  // ── Store-level contribution % (what Generate actually reads) ──
  add(`MTF_ST_CONT_${dim}_W`, {
    bronze: `BRZ_MTF_ST_CONT_${dim}_W`, silver: `SLV_MTF_ST_CONT_${dim}_W`,
    key: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'FIRST_MONTH_DATE'],
    mode: MODE.MERGE,
    upper: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE'],
    note: 'Store-grain sibling of MTF_CONT_*: no SSN and no RDC columns, because the '
        + 'store workbook carries neither. SSN is recovered from the product master '
        + '(MAJ_CAT -> SSN is 1:1) at Generate time. This — not the RDC table — is what '
        + 'GEN_LEVEL_TABLES feeds Generate from. '
        + 'MODE: same MERGE-vs-truncate audit as MTF_CONT_*_W — see that note '
        + '(utils/wideContUpsert.js:31/:62, transferInPlanMonth.js:953, '
        + 'TrfInPlanMonthBulkUpload.jsx:576). audit 2026-08-12.',
  });

  // ── Sub-level store stock snapshot ──
  add(`MTF_SUB_ST_STK_${dim}`, {
    bronze: `BRZ_MTF_SUB_ST_STK_${dim}`, silver: `SLV_MTF_SUB_ST_STK_${dim}`,
    key: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'SNAP_DATE'], mode: MODE.REPLACE_ALL,
    upper: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE'],
    note: 'MODE VERIFIED: routes/transferInPlanMonth.js TABLE_CFG sub_st_stk_* (:126 for '
        + 'SEG, :165 for the generated levels) carries NO `long` config, so the upload '
        + 'falls through to :1211 TRUNCATE + :1214 bulkInsert with mode default "replace" '
        + '(:953) — REPLACE_ALL. The live page radio for this panel also defaults to '
        + '"replace" (TrfInPlanMonthBulkUpload.jsx:1110). audit 2026-08-12.',
  });

  // ── Sub-level DC stock snapshot ──
  add(`MTF_SUB_DC_STK_${dim}`, {
    bronze: `BRZ_MTF_SUB_DC_STK_${dim}`, silver: `SLV_MTF_SUB_DC_STK_${dim}`,
    key: ['RDC_CD', 'MAJ_CAT', 'SUB_VALUE', 'SNAP_DATE'], mode: MODE.REPLACE_ALL,
    upper: ['RDC_CD', 'MAJ_CAT', 'SUB_VALUE'],
    note: 'MODE VERIFIED: routes/transferInPlanMonth.js TABLE_CFG sub_dc_stk_* (:128 for '
        + 'SEG, :168 for the generated levels), no `long` config -> :1211 TRUNCATE + '
        + ':1214 bulkInsert, mode default "replace" (:953) — REPLACE_ALL. Unlike the '
        + 'WEEKLY sub_dc_stk_seg (which mis-declares ST_CD), the monthly config correctly '
        + 'lists RDC_CD. audit 2026-08-12.',
  });

  // ── Generated outputs: never uploaded, so never promoted ──
  // POST /generate-seg-qty rebuilds these from the store contribution × the
  // store sale/display quantities. MODE.DERIVED makes aksPromote refuse a
  // Bronze promote on them, and /schema-check skips them, which is the correct
  // answer for a table with no Bronze ancestor.
  add(`MTF_REV_SALE_QTY_${dim}_W`, {
    bronze: null, silver: `SLV_MTF_REV_SALE_QTY_${dim}_W`,
    key: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'SSN', 'FIRST_MONTH_DATE'],
    mode: MODE.DERIVED,
    note: 'Generated by POST /generate-seg-qty: sale qty x CONT_PCT, pivoted into 12 slots. '
        + 'M0..M11 = sub-level sale, C0..C11 = the contribution applied.',
  });

  add(`MTF_REV_DISP_QTY_${dim}_W`, {
    bronze: null, silver: `SLV_MTF_REV_DISP_QTY_${dim}_W`,
    key: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'SSN', 'FIRST_MONTH_DATE'],
    mode: MODE.DERIVED,
    note: 'Same as the sale table plus R0..R11, the seasonal cap: for SSN in (OC,W,PW) '
        + 'R_i = MAX(MIN(M_i, sum of M_(i+1..11) on the SAME row), 0), else MAX(M_i, 0). '
        + 'Slot 11 has no following month so its suffix sum is 0 — matching the pre-wide '
        + 'range join, which found no later rows.',
  });
}

/* ── GAC: Gen-Art x Colour (04-Nov-2026, db-scripts/541) ──────────────────────
   One more Sub-Level for Auto Sale Sub-Grid level GAC (the MAJ CAT algorithm at
   store x MAJ_CAT x gen-art x colour). Deliberately NOT in MONTHLY_DIMS: those
   eight drive the sub-level Transfer In / Purchase compute, resets and dumps, and
   GAC has none of that — only the store contribution upload and the two generated
   tables, each the exact shape of its CLR twin. SUB_VALUE = 'GEN_ART | CLR'. */
add('MTF_ST_CONT_GAC_W', {
  bronze: 'BRZ_MTF_ST_CONT_GAC_W', silver: 'SLV_MTF_ST_CONT_GAC_W',
  key: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'FIRST_MONTH_DATE'],
  mode: MODE.MERGE,
  upper: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE'],
  note: 'Gen-Art x Colour store contribution % (ST_CD may be CO = company level). Same MERGE '
      + 'contract as MTF_ST_CONT_<dim>_W. Generate keeps each store\'s held gen-art x colours and '
      + 'rescales their % to 100 per store x MAJ_CAT x month (transferInMonth.js GAC).',
});
add('MTF_REV_SALE_QTY_GAC_W', {
  bronze: null, silver: 'SLV_MTF_REV_SALE_QTY_GAC_W',
  key: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'SSN', 'FIRST_MONTH_DATE'],
  mode: MODE.DERIVED,
  note: 'Generated by POST /generate-seg-qty level GAC: store sale qty x the rescaled CONT_PCT.',
});
add('MTF_REV_DISP_QTY_GAC_W', {
  bronze: null, silver: 'SLV_MTF_REV_DISP_QTY_GAC_W',
  key: ['ST_CD', 'MAJ_CAT', 'SUB_VALUE', 'SSN', 'FIRST_MONTH_DATE'],
  mode: MODE.DERIVED,
  note: 'As MTF_REV_DISP_QTY_<dim>_W (R0..R11 = the seasonal cap), level GAC.',
});

/* ============================================================================
   4. MONTHLY — revised display quantity (derived, store x category grain)
   ========================================================================== */
add('MTF_REVISED_DISP_QTY', {
  bronze: null, silver: 'SLV_MTF_REVISED_DISP_QTY',
  key: ['ST_CD', 'MAJ_CAT', 'MONTH_YEAR'], mode: MODE.DERIVED,
  note: 'Recomputed from SLV_MTF_DISP_QTY + SLV_MTF_SALE_QTY_LONG by the route\'s '
      + 'recomputeRevised(), run only from the Display Qty tab\'s "Revised Disp Q" '
      + 'dialog (POST /revised-disp-qty/generate) over every display month. The user '
      + 'picks the capped seasons; SSN comes from SLV_DIM_PRODUCT (product master).',
});

/* aksPromote iterates Object.entries() of this module and treats EVERY key as a
   table spec, so the export must contain nothing but table entries — a helpful
   `module.exports.MONTHLY_DIMS = [...]` would register a table called
   MONTHLY_DIMS. The dimension lists are therefore exposed as non-enumerable
   properties, which the routes read and the loop cannot see. */
module.exports = REGISTRY;
for (const [k, v] of Object.entries({ WEEKLY_DIMS, MONTHLY_DIMS, WEEKLY_CONT_COL })) {
  Object.defineProperty(module.exports, k, { value: v, enumerable: false });
}
