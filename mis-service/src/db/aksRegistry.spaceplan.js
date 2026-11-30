'use strict';
/* ============================================================================
   aksRegistry.spaceplan.js — AKASH SIR MODULE : Space Plan (phase P3)
   ----------------------------------------------------------------------------
   Loaded by planning-service/src/db/aksPromote.js, which merges every
   ./aksRegistry.<module>.js into its REGISTRY. Same entry shape as the literal
   in that file — see its header comment for the field contract.

   ══ WHAT THIS FILE DOES *NOT* CONTAIN, AND WHY ══════════════════════════════

   Space Plan reads sixteen tables. Only TWO are registered here, because
   aksPromote throws on a duplicate registry key BY DESIGN and nine of the other
   fourteen are either already registered by P1 or are not Bronze->Silver tables
   at all. The full map, so nobody re-derives it:

     already in the P1 REGISTRY (aksPromote.js) — REUSED, never redefined
       SPACE_PLAN_STORE_FLOOR        surfaced as the Master Data "Store Floor" page
       SPACE_PLAN_NAT_MODEL          surfaced as "National Model"
       SPACE_PLAN_GM_MIN_MAX_MONTH   surfaced as "GM Min Max"
       SALE_BGT_DATA                 surfaced as "Sale Budget Data"
       SPACE_PLAN_STORE_CAT      ┐
       SPACE_PLAN_MIN_MAX        │  pre-staged for P3 under a "SPACE PLAN masters"
       SPACE_PLAN_MODEL_CONS     │  heading, with GUESSED keys — see the block below
       SPACE_PLAN_FLOOR_DIV      │
       MASTER_HIGH_ROI_CAT       ┘  (this one's key is correct)

     not Bronze->Silver tables, so deliberately unregistered
       SPACE_PLAN_MONTH_CONFIG   Silver-only, written straight from the UI
                                 (plan sheet 07 §7 class 4). Five VARIANT columns.
       SPACE_PLAN_RESULT         GOLD. Engine output, not an uploaded input.
       SPACE_PLAN_RESULT_REF     GOLD.
       SPACE_PLAN_MONTH_RESULT   GOLD.
       SPACE_PLAN_SAVE_LOG       AKS_OPS.
       SPACE_PLAN_SAVE_JOB       AKS_OPS.
       per-save tables           GOLD, created at save time (see spacePlan.js).

   ══ RESOLVED 2026-08-12 — THE FOUR KEYS AND ALL FIVE MODES ══════════════════

   Everything in the two sections below is now HISTORY, kept because the failure
   modes it documents are worth reading, not because there is work outstanding:

     · THE FOUR KEYS were corrected in aksPromote.js. Re-verified on 2026-08-12
       against the Snowflake catalogue AND against spacePlan.js's own keyCols
       declarations (:2169 store_floor, :2178 min_max, :2187 model_cons,
       :2196 floor_div, :2209 store_cat) AND against live row counts
       (SLV_SP_FLOOR_DIV 11,671/11,671 unique, SLV_SP_MODEL_CONS 2,532/2,532,
       SLV_SP_STORE_FLOOR 1,134/1,134). keyDefects() reports none.
     · THE FIVE MODES are REPLACE_ALL and that is correct: every one of the five
       uploaders TRUNCATEs then bulk-inserts (routes/spacePlan.js:401, :453, :485,
       :518, :580). Cited per entry in aksPromote.js.
     · THE DML-BEFORE-ASSERTION HAZARD (the third section below) is FIXED in
       aksPromote.js: the uniqueness and NULL-key checks now run against the
       SOURCE SET before any DELETE or INSERT, and a bad load is rejected with
       Silver untouched. Measured 2026-08-12 on a clone: a load with 3 duplicate
       key groups was rejected and the 7,992-row target was still 7,992 rows
       afterwards. sf.batch() is still not a transaction, so the post-apply
       assertion is kept as a belt-and-braces check only.

   ══ HISTORICAL: BLOCKING DEFECT IN FOUR P1 ENTRIES (fixed) ══════════════════

   Four of the pre-staged Space Plan masters carried keys that were guessed from
   the plan document rather than read from the catalogue — lesson 1 of
   docs/AKASH_SIR_MODULE_BUILD_STATUS.md, recurring. Verified against
   DEMANFORCASTING INFORMATION_SCHEMA and against the live row counts on
   2026-08-11:

     table                     registered key      REAL key (verified unique)
     SPACE_PLAN_STORE_CAT      ST_CD, MAJ_CAT      ST_CD
                               ^ MAJ_CAT is not a column of this table at all.
     SPACE_PLAN_MODEL_CONS     MAJ_CAT             ST_CD, SSN      2532/2532 uniq
                               ^ MAJ_CAT is not a column of this table at all.
     SPACE_PLAN_FLOOR_DIV      FL, DIV             ST_CD, FL, DIV  11671/11671
                               ^ (FL, DIV) has 11,671 rows over ~40 combinations.
     SPACE_PLAN_MIN_MAX        MAJ_CAT             DIV, SUB_DIV, MAJ_CAT, SSN
                               ^ 3108 rows over 831 (DIV,SUB_DIV,MAJ_CAT,SSN)
                                 groups; MAJ_CAT alone is nowhere near unique.

   CONSEQUENCE, measured rather than predicted — all four upload endpoints were
   driven end to end with real .xlsx files on 2026-08-11:

     STORE_CAT, MODEL_CONS   ALWAYS 422. MAJ_CAT does not exist on either table,
                             so the promote refuses before it starts:
                             "key column MAJ_CAT is not present in both Bronze
                             and Silver". Nothing can ever be uploaded.

     FLOOR_DIV               422 on any realistic file. (FL, DIV) repeats across
                             stores by design — 11,671 rows over ~40 combinations
                             — so two stores sharing a floor and division are read
                             as a duplicate key.

     MIN_MAX                 422 on any realistic file, 200 on an unrealistic one.
                             This is the subtle one and the reason to state it
                             exactly: the wrong key does NOT always fail. A file
                             whose MAJ_CAT happens to be distinct per row is
                             ACCEPTED (verified), while the normal case — the same
                             MAJ_CAT under several DIV / SUB_DIV / SSN
                             combinations, which is the entire point of the
                             four-column grain — is REJECTED. So the failure is a
                             FALSE REJECTION gated on something unrelated to the
                             real grain, not a clean hard stop. Do not read a
                             passing upload here as evidence the key is fine.

   None of that is a bug in this module: it is rule 5 working as designed, with
   the wrong key handed to it.

   ── HISTORICAL: ONE FURTHER HAZARD THIS EXPOSED, framework-wide (fixed) ──────
   A promote that FAILS its assertion has ALREADY applied its DML. For a
   REPLACE_ALL table that means the DELETE ran, the INSERT ran, and only then did
   the assertion throw — so a rejected upload leaves Silver holding the rejected
   rows and the previous good master GONE. Measured: after the 422 above,
   SLV_SP_MIN_MAX held the 3 rejected rows and SLV_SP_FLOOR_DIV held 2.
   aksPromote.js uses sf.batch() for the DELETE + INSERT, which is sequential
   statements on one connection, not a transaction. Everything in that path is
   DML, so sf.transaction() would make it atomic and is the fix. This affects
   EVERY module, not just Space Plan, and was reported with P3 rather than patched
   here because aksPromote.js is not P3-owned. It has since been fixed there — see
   the RESOLVED block at the top of this header.

   It was NOT fixable from here: re-registering the same logical name is a hard
   error, and correcting it in place means editing aksPromote.js, which P3 does
   not own. The correction — since applied — is one edit to the "SPACE PLAN
   masters" block of planning-service/src/db/aksPromote.js:

       SPACE_PLAN_STORE_CAT   key: ['ST_CD']
       SPACE_PLAN_MODEL_CONS  key: ['ST_CD', 'SSN']        upper: ['ST_CD','SSN']
       SPACE_PLAN_FLOOR_DIV   key: ['ST_CD', 'FL', 'DIV']  upper: ['ST_CD','FL','DIV']
       SPACE_PLAN_MIN_MAX     key: ['DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN']

   The generated DDL is only WEAKLY affected. scripts/aks_gen_ddl.js uses the key
   for exactly one thing: marking Silver columns NOT NULL. So under the corrected
   keys, db-scripts/221 would additionally declare
       SLV_SP_MIN_MAX      DIV, SUB_DIV, SSN
       SLV_SP_MODEL_CONS   ST_CD, SSN
       SLV_SP_FLOOR_DIV    ST_CD
   NOT NULL. Every one of those is already NOT NULL in the SOURCE table, so no
   type, name or width differs and no table has to be dropped and rebuilt.
   Because CREATE TABLE IF NOT EXISTS will not alter an existing table,
   db-scripts/222 applies those five constraints directly with
   ALTER TABLE ... ALTER COLUMN ... SET NOT NULL (idempotent in Snowflake) so the
   physical schema is correct NOW and does not wait on the registry fix.

   ── SPACE_PLAN_MIN_MAX.PERIOD, a real source oddity worth recording ─────────
   MIN_MAX now carries a PERIOD column that the uploader does not write, so the
   table holds TWO generations of row: 289 rows with PERIOD NULL (uploaded) and
   2,819 rows tagged with a National Model period (JUL-SEP-26, OCT-26, ...)
   written by the compute. (DIV, SUB_DIV, MAJ_CAT, SSN, PERIOD) is the only
   fully unique combination, but PERIOD has 289 NULLs, which the promote's
   key_not_null assertion would reject — so PERIOD is deliberately NOT in the
   recommended key. That is safe because the promote only ever runs on the
   UPLOAD path, whose rows all have PERIOD NULL, and because the MSSQL uploader
   TRUNCATEs the whole table (so REPLACE_ALL is the faithful mode). If the
   period-tagged generation ever also arrives through Bronze, the key must
   become the five-column one and the NULLs must first be conformed to a
   sentinel — do not simply add PERIOD to the key.
   ============================================================================ */

// Modes are written as the literal strings aksPromote's MODE maps to, NOT as
// require('./aksPromote').MODE. aksPromote requires THIS file from its own body,
// so at that moment its module.exports is still {} — destructuring MODE from it
// yields undefined and `MODE.REPLACE_ALL` throws. The strings are the contract.
const MODE = {
  MERGE: 'MERGE', REPLACE_ALL: 'REPLACE_ALL', REPLACE_SCOPE: 'REPLACE_SCOPE',
  APPEND: 'APPEND', DERIVED: 'DERIVED',
};

module.exports = {
  /* ── SPACE_STORE_MODEL_STATUS ────────────────────────────────────────────
     Per-store model status, partitioned by National Model PERIOD. Read by the
     compute to stamp SPACE_PLAN_RESULT.MODEL_STATUS.
     Verified: 438 rows, (ST_CD, PERIOD) unique 438/438, no NULLs in either.
     The identity column is `_ROW_ID` (leading underscore) and is dropped, per
     plan sheet 12 §4.
     REPLACE_SCOPE, not REPLACE_ALL: the data is period-partitioned and there is
     no existing uploader whose truncate behaviour has to be mirrored, so the
     safe default is that loading one period cannot silently delete another. */
  SPACE_STORE_MODEL_STATUS: {
    bronze: 'BRZ_SP_ST_MODEL_STATUS', silver: 'SLV_SP_ST_MODEL_STATUS',
    key: ['ST_CD', 'PERIOD'], scopeCols: ['PERIOD'], mode: MODE.REPLACE_SCOPE,
    upper: ['ST_CD', 'PERIOD'],
    verify: { maxNullPct: { PERIOD: 0 } },
    note: 'Period-partitioned store model status. A blank PERIOD would make the '
        + 'scope replace delete nothing and the compute match nothing, so it is asserted.\n'
        + 'NO ORIGINAL WRITE PATH TO MIRROR (re-confirmed 2026-08-12 by grepping all of '
        + 'planning-service/src and ml-engine/app): the only reference to '
        + 'dbo.SPACE_STORE_MODEL_STATUS is a READ at '
        + 'ml-engine/app/routes/space_plan_compute.py:2140. So REPLACE_SCOPE(PERIOD) is a '
        + 'CHOICE, not a copy — chosen because loading one period must not delete another. '
        + 'Scope column verified present in Silver: AKS_SILVER.SLV_SP_ST_MODEL_STATUS is '
        + '(ST_CD, MODEL_STATUS, PERIOD).',
  },

  /* ── ST_FLR_SUBDIVISION ──────────────────────────────────────────────────
     The store x floor x division x sub-division grid the Space Plan allocates
     over — it is what decides which (FL, DIV, SUB_DIV) rows a store even has.
     Verified: 22,295 rows, (ST_CD, FINAL_FLR, DIV, SUB_DIV) unique 22295/22295.
     Adding SEG does not change the count, so SEG is an attribute, not part of
     the key. No identity column.

     NOTE THE COLUMN NAME: the floor column here is FINAL_FLR, not FL. Every
     other Space Plan table calls it FL. Preserved as-is — Silver conforms
     values, never column names. */
  ST_FLR_SUBDIVISION: {
    bronze: 'BRZ_ST_FLR_SUBDIVISION', silver: 'SLV_ST_FLR_SUBDIVISION',
    // MONTH_DATE IS PART OF THE KEY, and it matters even under REPLACE_ALL: the promote
    // de-duplicates the source with ROW_NUMBER() OVER (PARTITION BY key) and keeps row 1.
    // The layout went month-wise on 2026-08-19 (db-scripts 264 / 267) — 22,295 rows became
    // 532,217, one set per month — so the old four-column key would have kept ONE
    // arbitrary month per store x floor x sub-division and dropped the other seventeen,
    // leaving a mirror that looked populated and was wrong.
    // Mirrors the source's own uniqueness: dbo's PRIMARY KEY was replaced by
    // UX_STFS_KEY_MONTH (ST_CD, FINAL_FLR, DIV, SUB_DIV, MONTH_DATE) for the same reason.
    key: ['ST_CD', 'FINAL_FLR', 'DIV', 'SUB_DIV', 'MONTH_DATE'], mode: MODE.REPLACE_ALL,
    // FINAL_FLR holds floor ordinals as text ('0', '1', 'NA'); UPPER is a no-op
    // on digits but conforms 'na' -> 'NA', which the compute compares literally.
    // MONTH_DATE is a DATE and deliberately NOT in `upper` — UPPER() on a date would
    // force it through a string cast.
    upper: ['ST_CD', 'FINAL_FLR', 'DIV', 'SUB_DIV'],
    // THE LEGACY GENERATION DOES NOT COME ACROSS. dbo keeps rows with MONTH_DATE NULL
    // as the compute's fallback when a plan month has no layout of its own
    // (space_plan_compute.py:3229 - without it an out-of-span month yields zero
    // categories on every floor, an empty plan that raises no error). But MONTH_DATE is
    // part of the key above, and a NULL in a key is rejected before applying: 22,295
    // legacy rows were failing the whole table, leaving Silver holding ONLY those
    // legacy rows while dbo had 431,760 month-wise ones.
    // Filtering is not deleting - dbo keeps its fallback, Silver gets the grid it is
    // actually keyed for. Applied by sourcePredicate() in scripts/aks_load_dbo.js.
    sourceWhere: 'MONTH_DATE IS NOT NULL',
    verify: { minRows: 1 },
    note: 'Whole-grid replace, mirroring how the file is maintained. Floor column '
        + 'is FINAL_FLR, not FL — do not "fix" it.\n'
        + 'NO ORIGINAL WRITE PATH TO MIRROR (re-confirmed 2026-08-12): the only reference '
        + 'to dbo.ST_FLR_SUBDIVISION outside this module is a READ at '
        + 'ml-engine/app/routes/space_plan_compute.py:2436. REPLACE_ALL is therefore a '
        + 'CHOICE, not a copy — the file is the entire store x floor x div x sub-div grid '
        + '(22,295 rows), so a partial file is not a use case. Column name re-verified '
        + 'against the catalogue: AKS_SILVER.SLV_ST_FLR_SUBDIVISION has FINAL_FLR, no FL.',
  },
  /* ── SPACE_PLAN_ST_MAJCAT_FIX ────────────────────────────────────────────
     Per store x category x month fixture quantity — the largest Space Plan
     reference table, and the last one with no Snowflake object at all (SP Masters
     showed it as "not mirrored").
     MEASURED 2026-08-13 on DEMANFORCASTING: 4,087,076 rows; ST_CD+MAJ_CAT+MONTH_YEAR
     distinct 4,087,076/4,087,076; MONTH_YEAR never null or blank; 14 months present.
     SSN is NOT in the key: it is an attribute of the category, constant per
     (ST_CD, MAJ_CAT), so adding it would widen the key without separating any row.
     REPLACE_SCOPE(MONTH_YEAR), matching STORE_MONTH_DISP: loading one month must not
     delete the other thirteen.
     ------------------------------------------------------------------------- */
  SPACE_PLAN_ST_MAJCAT_FIX: {
    bronze: 'BRZ_SP_ST_MAJCAT_FIX', silver: 'SLV_SP_ST_MAJCAT_FIX',
    key: ['ST_CD', 'MAJ_CAT', 'MONTH_YEAR'], scopeCols: ['MONTH_YEAR'],
    mode: MODE.REPLACE_SCOPE,
    upper: ['ST_CD', 'MAJ_CAT', 'MONTH_YEAR'],
    verify: { maxNullPct: { MONTH_YEAR: 0 } },
    note: 'ST-MAJ CAT FIX. Mirror of dbo.SPACE_PLAN_ST_MAJCAT_FIX. MONTH_YEAR is the '
        + 'scope column, so a blank one would make the scope replace delete nothing — asserted.',
  },
};
