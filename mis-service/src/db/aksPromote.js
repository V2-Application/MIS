'use strict';
/* ============================================================================
   aksPromote.js — AKASH SIR MODULE : Bronze → Silver promotion framework
   ----------------------------------------------------------------------------
   THE PROBLEM THIS SOLVES
   Snowflake has no INSERT trigger. Landing a file in AKS_BRONZE does NOT update
   AKS_SILVER. Today (MSSQL) an upload writes STRAIGHT to the final table, so a
   user uploads a file and immediately runs a plan against it. If Silver lagged
   by even a minute, that same sequence would silently compute on last week's
   data and look like a correct run.

   So promotion here is SYNCHRONOUS: it happens inside the same upload request,
   before success is returned. Asynchronous refresh (Dynamic Tables / Tasks) is
   reserved for derived tables nobody is waiting on — see PROMOTE_MODE.DERIVED.

   THE RULES (plan sheet 07 §8), all enforced by this module:
     1. One reusable step, not 60 hand-written MERGEs that drift apart.
     2. Merge mode copies today's per-table behaviour EXACTLY. Choosing the
        wrong mode is a data-loss bug, not a formatting one.
     3. Idempotent and independently re-runnable, so Silver can be rebuilt from
        Bronze without asking users to re-upload.
     4. Normalise once, here — never on read.
     5. Every promote ends with a data-quality assertion. Snowflake does not
        enforce UNIQUE, so this assertion IS the constraint.
     6. The upload is not "done" until Silver is done.
     7. No engine ever reads Bronze.

   Plan reference: docs/AKASH_SIR_MODULE_Snowflake_Migration_Plan.xlsx sheet 07.
   ============================================================================ */

const sf = require('./snowflake');

// Promotes are bulk set operations, so they run on the compute warehouse rather
// than the XS one that serves interactive grids.
const LOAD_WH = process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';

/* ── Merge modes ─────────────────────────────────────────────────────────────
   Each mode reproduces a behaviour the live MSSQL app already has. The comment
   on each one names the real table that behaves that way, because "which mode?"
   must be answered from the existing code, never guessed.

   ══ FULL MODE AUDIT, 2026-08-12 ═════════════════════════════════════════════
   All 133 entries were re-derived from the ORIGINAL write path and 21 declared
   modes were WRONG. Every entry now carries a `note` naming the file:line the
   mode was verified against, so the next person reads a citation instead of
   re-deriving it. What the audit found, and the rules it leaves behind:

     1. A MERGE in the original is NOT a REPLACE_SCOPE. Seven entries had one.
        Measured on a clone of SLV_STORE_RXL: a 10-store file for one month under
        REPLACE_SCOPE(MONTH_YEAR) took the table from 7,992 rows to 7,336 —
        656 rows silently deleted, and RXL_VALUE lost on all 10 survivors. Under
        MERGE: 7,992 rows, unchanged outside the file.
     2. A SCOPE COLUMN IS PART OF THE MODE. SPACE_PLAN_GM_MIN_MAX_MONTH was
        scoped on CAL_YEAR while the loader deletes per MONTH_DT; measured, a
        one-month file destroyed 1,100 of 1,320 rows. Scope columns are checked
        against INFORMATION_SCHEMA and against the loader's DELETE, never a doc.
     3. THE ROUTE DEFAULT IS THE CONTRACT, NOT THE RADIO. Most uploaders take a
        mode= parameter. The declared mode mirrors what an upload does when the
        user touches nothing (and where the live page's default differs from the
        route's, both are recorded — see MTF_CONT_*_W in aksRegistry.transferin).
     4. NO ORIGINAL WRITE PATH ⇒ SAY SO. MASTER_HIGH_ROI_CAT,
        PLANNING_STORE_PLANT_MASTER, OPT_PR_RDC_GRT_MAP, ST_FLR_SUBDIVISION and
        SPACE_STORE_MODEL_STATUS are read-only or seeded in the live app. Their
        modes are CHOICES; each note says so, so nobody cites them as precedent.
     5. A ROUTE-LEVEL WORKAROUND IS A BUG REPORT. Two modules had "merge-forward"
        code compensating for a wrong mode here. Both are gone: masterData.js
        keeps only the part MERGE cannot do (back-filling the measure columns a
        one-measure file does not carry), and optPr.js's carryForward() is
        deleted outright.
   ────────────────────────────────────────────────────────────────────────── */
const MODE = {
  // Upsert on the business key. Rows absent from the file are LEFT ALONE.
  // e.g. PRODUCT_MASTER — its upload MERGEs by MAJ_CAT and must NOT truncate,
  // or a density-only file would wipe the whole hierarchy.
  MERGE: 'MERGE',

  // Delete everything, then insert. Whole-table replacement.
  // e.g. SPACE_PLAN_STORE_FLOOR — a hard replace by design.
  REPLACE_ALL: 'REPLACE_ALL',

  // Delete only the rows matching the load's scope (usually an FY), then
  // insert. Everything outside the scope is untouched.
  // e.g. the weekly / monthly reference data, loaded one FY at a time.
  REPLACE_SCOPE: 'REPLACE_SCOPE',

  // Insert without deleting. History tables only.
  APPEND: 'APPEND',

  // Not promoted synchronously: rebuilt from a Silver parent by a Dynamic Table
  // or a chained Task. Nobody waits on these mid-upload.
  // e.g. MTF_SALE_QTY_LONG and the 16 MTF_REV_* families (wide -> long).
  DERIVED: 'DERIVED',
};

/* ============================================================================
   TABLE REGISTRY
   ----------------------------------------------------------------------------
   The single source of truth for how each table promotes. Adding a table means
   adding an entry here — never writing a bespoke MERGE in a route handler.

   Fields
     bronze     Bronze table name (without schema).
     silver     Silver table name (without schema).
     key        Business key columns. Used by MERGE, and by the uniqueness
                assertion for EVERY mode. Never an identity column — Snowflake
                sequences are not reproducible, so a key containing one would
                make the assertion meaningless.
     scopeCols  Columns that define a REPLACE_SCOPE load (e.g. ['FY']).
     mode       One of MODE.
     trim       Columns to TRIM on promote. Defaults to every key column,
                because padded keys are a proven bug source here: an FY loaded
                as ' 2026-27 ' once duplicated every plan row on a trimmed join.
     upper      Columns to UPPER on promote. MSSQL's default collation is
                case-insensitive; Snowflake's string comparison is not, so a
                join on 'Jeans' vs 'JEANS' matched before and will not now.
     blankToNull Columns where '' must become NULL. Defaults to all trim cols.
     exclude    Bronze columns NOT carried to Silver (load metadata).
     verify     Extra assertions: { minRows, maxNullPct: {COL: pct} }.
   ============================================================================ */
const REGISTRY = {
  // ── MASTER DATA ──────────────────────────────────────────────────────────
  ST_MASTER: {
    bronze: 'BRZ_ST_MASTER', silver: 'SLV_DIM_STORE',
    key: ['ST_CD'], mode: MODE.MERGE,
    upper: ['ST_CD'],
    verify: { minRows: 1 },
    note: 'Upload + DataV2 sync. MERGE so a partial store file cannot drop stores. '
        + 'VERIFIED routes/upload.js:246 (file MERGE ON ST_CD; mode defaults to '
        + '"append" at :152, "truncate" is an explicit radio) and :2792 (DataV2 sync '
        + 'MERGE). audit 2026-08-12.',
  },
  /* The MIS module's OWN store master, loaded from /sf-mis-store-master. A
     DIFFERENT TABLE from SLV_DIM_STORE on purpose: MIS uploads must not be able
     to move a plan, so the planning master keeps its single uploader behind
     aks_md_store:view and this one answers to sfwg_mis_var_kpi:view. Nothing
     syncs the two — they are allowed to diverge.

     NOT THE SAME FILE EITHER, corrected 2026-09-16 (db-scripts/377). db-script
     353 created this table LIKE SLV_DIM_STORE and this note used to say "same
     file shape", which was wrong twice over: MIS keeps its own workbook
     (ST-MASTER.xlsx sheet 'ST', 795 rows x 24 columns) and it shares six column
     names with the planning master's file, two of which — ST_NM and AREA — mean
     something DIFFERENT in each. The table now has the MIS workbook's 24
     columns. Anything that reads it by a planning-master column name is reading
     a table that has not had that column since 377.

     THE KEY AND THE MODE ARE UNCHANGED, and they survive the restructure for
     their own reasons, not by inheritance: ST_CD is still the file's grain
     (unique on all 795 rows, measured 16-Sep-2026), and MERGE is still right
     because a partial store file must not drop stores. The page offers an
     explicit "Delete All Records" for a real replacement, and that goes through
     handleDelete (Silver AND Bronze), not through an upload mode.

     `upper: ['ST_CD']` matters more here than on its sibling: the grid's exact-=
     filters run against the promoted value, so a file carrying 'hd22' has to
     land as 'HD22' or the Store Code box finds nothing. */
  MIS_STORE_MASTER: {
    bronze: 'BRZ_MIS_STORE_MASTER', silver: 'SLV_MIS_STORE_MASTER',
    key: ['ST_CD'], mode: MODE.MERGE,
    upper: ['ST_CD'],
    verify: { minRows: 1 },
    note: 'The MIS module\'s store master, uploaded at /sf-mis-store-master from '
        + 'ST-MASTER.xlsx sheet ST — its OWN 24-column document, NOT the planning '
        + 'master\'s file (db-scripts/377 rebuilt the table on it; 353 had cloned '
        + 'SLV_DIM_STORE\'s 48 columns, which no MIS file could ever fill). '
        + 'MERGE on ST_CD: a partial store file must not drop stores. It has no '
        + 'MSSQL twin to audit against, so the mode is a CHOICE, matched to '
        + 'ST_MASTER\'s rule rather than derived from a live route.',
  },
  PRODUCT_MASTER: {
    bronze: 'BRZ_PRODUCT_MASTER', silver: 'SLV_DIM_PRODUCT',
    key: ['MAJ_CAT'], mode: MODE.MERGE,
    upper: ['MAJ_CAT'],
    verify: { minRows: 1 },
    note: 'MERGE by MAJ_CAT, NOT truncate — a density-only file must not wipe the hierarchy. '
        + 'VERIFIED routes/upload.js:488 (MERGE; mode default "append" at :410). '
        + 'KNOWN DIVERGENCE: the live ON clause is (MAJ_CAT, SSN) whenever the table has '
        + 'an SSN column (upload.js:477), but MAJ_CAT alone is unique on live data '
        + '(443/443 rows, measured) and a density-only file carries no SSN — adding SSN '
        + 'to the key would turn every such file into a key_not_null rejection. '
        + 'Kept single-column deliberately. audit 2026-08-12.',
  },
  STG_ST_CALENDAR: {
    bronze: 'BRZ_ST_CALENDAR', silver: 'SLV_DIM_CALENDAR',
    key: ['ST_CD', 'CAL_DATE'], scopeCols: ['FY'], mode: MODE.REPLACE_SCOPE,
    upper: ['ST_CD'],
    note: 'DataV2 sync, full reload per FY. VERIFIED routes/upload.js:2408 — '
        + 'DELETE FROM dbo.STG_ST_CALENDAR WHERE FY = <fy> then INSERT, i.e. exactly '
        + 'REPLACE_SCOPE on FY (a whole-table refresh takes the TRUNCATE branch at :2416). '
        + 'The FILE uploader (upload.js:2640) is a bare INSERT — mode "replace" TRUNCATEs '
        + '(:2706), mode "append" (its default) accumulates duplicate (ST_CD, CAL_DATE) '
        + 'rows. REPLACE_SCOPE mirrors the SYNC, which is the maintained path, and refuses '
        + 'the duplicates the file path would create. audit 2026-08-12.',
  },
  STORE_RXL: {
    bronze: 'BRZ_STORE_RXL', silver: 'SLV_STORE_RXL',
    // Verified against dbo.STORE_RXL: there is NO FY column — the period is
    // MONTH_YEAR. Keys read from the catalogue, not from the plan document.
    key: ['ST_CD', 'MONTH_YEAR'], scopeCols: ['MONTH_YEAR'], mode: MODE.MERGE,
    upper: ['ST_CD'],
    note: 'FIXED 2026-08-12: was REPLACE_SCOPE(MONTH_YEAR); the original is a MERGE. '
        + 'VERIFIED routes/upload.js:1459 — MERGE ON (ST_CD, MONTH_YEAR), mode default '
        + '"append" (:1371) clears nothing. MEASURED on a clone of SLV_STORE_RXL: a '
        + '10-store LYSP file for DEC-2026 under REPLACE_SCOPE took the table from 7,992 '
        + 'to 7,336 rows (656 stores deleted) and left RXL_VALUE NULL on all 10 survivors; '
        + 'under MERGE it stayed at 7,992 with all 666 DEC-2026 rows intact.\n'
        + 'scopeCols is KEPT even though MERGE ignores it: routes/akash/masterData.js:882 '
        + 'reads it to emulate the mode=replace / mode=truncate column clears '
        + '(upload.js:1428/1424), and scripts/aks_load_dbo.js:292 reads it for the '
        + 'backfill FY filter.',
  },
  STORE_WEEK_RXL: {
    bronze: 'BRZ_STORE_WEEK_RXL', silver: 'SLV_STORE_WEEK_RXL',
    key: ['ST_CD', 'FY_YEAR', 'FY_WEEK'], scopeCols: ['FY_YEAR'], mode: MODE.MERGE,
    upper: ['ST_CD'],
    note: 'FIXED 2026-08-12: was REPLACE_SCOPE(FY_YEAR). VERIFIED routes/upload.js:1574 — '
        + 'MERGE ON (ST_CD, FY_YEAR, FY_WEEK). This route reads no `mode` at all: there is '
        + 'no truncate branch anywhere in it, so MERGE is the ONLY behaviour it has. '
        + 'scopeCols kept for masterData.js / aks_load_dbo.js (see STORE_RXL).',
  },
  STORE_MONTH_DISP: {
    bronze: 'BRZ_STORE_MONTH_DISP', silver: 'SLV_STORE_MONTH_DISP',
    // The category column here is MAJCAT, not MAJ_CAT. That inconsistency is
    // real in the source and is PRESERVED in both layers: Silver conforms
    // VALUES (trim / blank->NULL / case), never column NAMES. Renaming it would
    // be a behaviour change, not a copy.
    key: ['ST_CD', 'MAJCAT', 'MONTH_YEAR'], scopeCols: ['MONTH_YEAR'], mode: MODE.MERGE,
    upper: ['ST_CD', 'MAJCAT'],
    note: 'FIXED 2026-08-12: was REPLACE_SCOPE(MONTH_YEAR). VERIFIED routes/upload.js:1802 '
        + '— MERGE ON (ST_CD, MAJCAT, MONTH_YEAR), and the handler never reads req.body.mode, '
        + 'so its page\'s "Replace Month" radio is inert on the live app too. FIVE measures '
        + '(DISP_QTY / DISP_VALUE / BGT_DISP_FIX / BGT_DISP_QTY / BGT_DISP_AREA) arrive in '
        + 'five separate files and the MERGE writes ONE of them per upload (:1805) — a '
        + 'scope replace would have wiped the other four. scopeCols kept (see STORE_RXL).',
  },
  STORE_BGT_FIX: {
    bronze: 'BRZ_STORE_BGT_FIX', silver: 'SLV_STORE_BGT_FIX',
    key: ['ST_CD', 'MAJ_CAT', 'MONTH_YEAR'], scopeCols: ['MONTH_YEAR'], mode: MODE.MERGE,
    upper: ['ST_CD', 'MAJ_CAT'],
    note: 'Master Data > Store BGT Fix (db-scripts/566, 23-Nov-2026). Three measures '
        + '(BGT_FIX / BGT_DISP_Q / BGT_DISP_V) arrive in three separate wide files; each '
        + 'upload writes ONE of them and the MERGE carries the other two (same contract '
        + 'as STORE_MONTH_DISP). MERGE, not a scope replace, for the same reason.',
  },
  STORE_WEEK_DISP: {
    bronze: 'BRZ_STORE_WEEK_DISP', silver: 'SLV_STORE_WEEK_DISP',
    key: ['ST_CD', 'MAJCAT', 'FY_YEAR', 'FY_WEEK'], scopeCols: ['FY_YEAR'], mode: MODE.MERGE,
    upper: ['ST_CD', 'MAJCAT'],   // MAJCAT, not MAJ_CAT — see STORE_MONTH_DISP
    note: 'FIXED 2026-08-12: was REPLACE_SCOPE(FY_YEAR). VERIFIED routes/upload.js:2005 '
        + '(file MERGE) and :2157 (DataV2 VW_STORE_WEEK_DISP sync MERGE) — both ON '
        + '(ST_CD, MAJCAT, FY_YEAR, FY_WEEK), neither with a truncate branch. 13.4M live '
        + 'Silver rows, so this was the largest single exposure of the wrong mode. '
        + 'scopeCols kept (see STORE_RXL).',
  },
  AUTO_DISPLAY_PLAN_REF_DATA: {
    bronze: 'BRZ_WK_REF_DATA', silver: 'SLV_FCT_WK_REF',
    key: ['ST_CD', 'MAJ_CAT', 'FY_YEAR', 'FY_WEEK'], scopeCols: ['FY_YEAR'], mode: MODE.MERGE,
    upper: ['ST_CD', 'MAJ_CAT'],
    note: 'Highest-volume Sale Plan input. Clustered on (FY_YEAR, FY_WEEK, ST_CD).\n'
        + 'FIXED 2026-08-12: was REPLACE_SCOPE(FY_YEAR). VERIFIED routes/upload.js:544 — '
        + 'the DataV2 sync is a MERGE ON (FY_YEAR, FY_WEEK, ST_CD, MAJ_CAT) with NO delete '
        + 'anywhere in the handler. It also accepts a SINGLE WEEK (`fy_week`, :528, mirrored '
        + 'by routes/akash/masterDataSync.js weekCol:77), so under the old FY scope a '
        + 'one-week sync would have deleted the other 52 weeks — 6,317,510 live Silver rows '
        + 'for one week of data. scopeCols kept for aks_load_dbo.js:292 (FY-filtered backfill).',
  },
  AUTO_DISP_PLAN_MONTH_WISE_REF_DATA: {
    bronze: 'BRZ_MTH_REF_DATA', silver: 'SLV_FCT_MTH_REF',
    key: ['ST_CD', 'MAJ_CAT', 'FY_YEAR', 'FY_MONTH'], scopeCols: ['FY_YEAR'], mode: MODE.MERGE,
    upper: ['ST_CD', 'MAJ_CAT'],
    note: 'TRAP: the column is named FY_MONTH but holds the CALENDAR month. '
        + 'MONTH_PLAN_REF_CONFIG.FY_MONTH is the FY ordinal (Apr=1), and the '
        + 'conversion between them lives in the compute (db.py '
        + 'load_ref_active_flags). Do not "fix" either name.\n'
        + 'FIXED 2026-08-12: was REPLACE_SCOPE(FY_YEAR). VERIFIED routes/upload.js:800 — '
        + 'MERGE ON (FY_YEAR, FY_MONTH, ST_CD, MAJ_CAT), no delete in the handler. '
        + 'scopeCols kept for aks_load_dbo.js:292.',
  },
  AUTO_DISP_PLAN_DAY_WISE_REF_DATA: {
    bronze: 'BRZ_DAY_REF_DATA', silver: 'SLV_FCT_DAY_REF',
    key: ['ST_CD', 'MAJ_CAT', 'CAL_DATE'], scopeCols: ['FY_YEAR'], mode: MODE.MERGE,
    upper: ['ST_CD', 'MAJ_CAT'],
    note: 'FIXED 2026-08-12: was REPLACE_SCOPE(FY_YEAR). VERIFIED routes/upload.js:998 — '
        + 'MERGE ON (CAL_DATE, ST_CD, MAJ_CAT) exactly, no delete in the handler. Note the '
        + 'merge key does NOT include FY_YEAR even though the source is filtered by it, '
        + 'which is why FY_YEAR is a scope column and not a key column. '
        + 'scopeCols kept for aks_load_dbo.js:292.',
  },
  SALE_BGT_DATA: {
    bronze: 'BRZ_SALE_BGT_DATA', silver: 'SLV_SALE_BGT',
    key: ['ST_CD', 'MAJ_CAT', 'FY_YEAR', 'FY_MONTH'], mode: MODE.REPLACE_ALL,
    upper: ['ST_CD', 'MAJ_CAT'],
    note: 'FIXED 2026-08-12: was REPLACE_SCOPE(FY_YEAR), which is not what the loader does. '
        + 'This upload is not SQL at all — routes/upload.js:3435 forwards the file to '
        + 'ml-engine, and ml-engine/app/routes/bgt_data.py:213 TRUNCATEs the WHOLE table '
        + '(DELETE fallback at :215) whenever the file\'s month set differs from what is '
        + 'loaded, then inserts (:142). The file is a complete 12-month store x category '
        + 'snapshot, so the converged state is the file — REPLACE_ALL.\n'
        + 'TWO honest caveats. (1) When the file\'s months match what is already loaded '
        + 'EXACTLY, bgt_data.py skips (ST_CD, MAJ_CAT) pairs it already has (:220-227) and '
        + 'therefore does NOT update their values; REPLACE_ALL does. That divergence favours '
        + 'the file, which is the correct answer, and it cannot lose a row. (2) REPLACE_ALL '
        + 'is the more destructive declaration, so it is stated rather than assumed: a '
        + 'partial file replaces everything. It is also what SQL Server does — and today '
        + 'the table holds a single FY (2026-27, all 2,631,366 rows, measured), so the old '
        + 'FY scope was already deleting the whole table in practice.',
  },
  SPACE_PLAN_NAT_MODEL: {
    bronze: 'BRZ_SP_NAT_MODEL', silver: 'SLV_SP_NAT_MODEL',
    // Verified: no FY column. The period column is PERIOD, and the grain is
    // per DIM_TYPE/DIM_KEY (the master carries several dimension levels).
    key: ['PERIOD', 'DIM_TYPE', 'DIM_KEY', 'MAJ_CAT'], scopeCols: ['PERIOD'],
    mode: MODE.REPLACE_SCOPE,
    upper: ['MAJ_CAT', 'DIM_TYPE'],
    verify: { maxNullPct: { PERIOD: 0 } },
    note: 'A blank PERIOD silently zeroes every model column downstream (the '
        + 'period filter drops all rows, so NAT_MODEL=0 and INI/ROUNDOFF/'
        + 'FINAL_ST_MODEL_FIX come out blank). Asserted, not hoped for.\n'
        + 'MODE CONFIRMED 2026-08-12: routes/upload.js:6327 forwards to ml-engine and '
        + 'ml-engine/app/routes/nat_model_import.py:145 does '
        + 'DELETE FROM dbo.SPACE_PLAN_NAT_MODEL WHERE PERIOD = ? then INSERT (:148) — '
        + 'REPLACE_SCOPE on PERIOD, exactly as declared. Key (PERIOD, DIM_TYPE, DIM_KEY, '
        + 'MAJ_CAT) re-measured unique: 29,457/29,457 live Silver rows.',
  },
  SPACE_PLAN_GM_MIN_MAX_MONTH: {
    bronze: 'BRZ_SP_GM_MIN_MAX', silver: 'SLV_SP_GM_MIN_MAX',
    key: ['MAJ_CAT', 'CAL_YEAR', 'CAL_MONTH'], scopeCols: ['CAL_YEAR', 'CAL_MONTH'],
    mode: MODE.REPLACE_SCOPE,
    upper: ['MAJ_CAT'],
    note: 'scopeCols FIXED 2026-08-12: was [CAL_YEAR], which deletes a whole YEAR for a '
        + 'one-month file. The loader replaces ONE MONTH at a time — '
        + 'ml-engine/app/routes/gm_min_max_import.py:243, '
        + '`DELETE FROM dbo.SPACE_PLAN_GM_MIN_MAX_MONTH WHERE MONTH_DT = ?` per month in '
        + 'the file (reached from routes/upload.js:6371). MEASURED on a clone: a one-month '
        + '(AUG-2026, 110-row) file under scope [CAL_YEAR] took the table from 1,320 rows '
        + 'to 220 — 1,100 rows of other 2026 months destroyed; under [CAL_YEAR, CAL_MONTH] '
        + 'it stayed at 1,320 with AUG-2026 replaced in place.\n'
        + 'WHY NOT scopeCols:[MONTH_DT], the literal column the DELETE names: CAL_YEAR and '
        + 'CAL_MONTH are written as MONTH_DT.year / MONTH_DT.month in the same INSERT '
        + '(gm_min_max_import.py:252), and 0 of 1,320 live rows have a MONTH_DT that is not '
        + 'the 1st of a month — so the two scopes are provably the same set, and the '
        + 'NUMBER pair avoids binding a JS Date against a DATE column.',
  },
  PLANNING_STORE_PLANT_MASTER: {
    bronze: 'BRZ_STORE_PLANT', silver: 'SLV_STORE_PLANT',
    key: ['ST_CD'], mode: MODE.MERGE, upper: ['ST_CD'],
    note: 'NO ORIGINAL WRITE PATH TO MIRROR: in the live app this table lives in DataV2 and '
        + 'is only ever READ (routes/upload.js:2812, ml-engine auto_display_plan.py:414). '
        + 'The mirror populates it from DataV2 by sync (routes/akash/masterDataSync.js:104) '
        + 'and from a file (masterData.js:226). MERGE is therefore a CHOICE, not a copy — '
        + 'chosen because a partial store file must not drop the other stores. '
        + 'Key ST_CD re-measured unique: 655/655 live Silver rows. audit 2026-08-12.',
  },

  /* ── SPACE PLAN masters ───────────────────────────────────────────────────
     All five are REPLACE_ALL, and all five were re-verified against
     routes/spacePlan.js on 2026-08-12: each uploader builds an mssql bulk table,
     TRUNCATEs the target, then bulk-inserts. Line numbers are on each entry.
     The keys below also match spacePlan.js's own keyCols declarations at
     :2169 / :2178 / :2187 / :2196 / :2209, so the "BLOCKING DEFECT IN FOUR P1
     ENTRIES" section in aksRegistry.spaceplan.js is now HISTORY, not a to-do.
     --------------------------------------------------------------------- */
  SPACE_PLAN_STORE_FLOOR: {
    bronze: 'BRZ_SP_STORE_FLOOR', silver: 'SLV_SP_STORE_FLOOR',
    key: ['ST_CD', 'FL'], mode: MODE.REPLACE_ALL,
    upper: ['ST_CD', 'FL'],
    verify: { minRows: 1 },
    note: 'Hard replace by design. Sole source of ST_TTL_FIX / INSTALLED_FIX. '
        + 'VERIFIED routes/spacePlan.js:401 — TRUNCATE then bulk insert (:402). '
        + 'Key (ST_CD, FL) = spacePlan.js:2169, re-measured unique 1,134/1,134.',
  },
  SPACE_PLAN_STORE_CAT: {
    bronze: 'BRZ_SP_STORE_CAT', silver: 'SLV_SP_STORE_CAT',
    // MEASURED: MAJ_CAT is not a column here. The old key made every upload 422.
    key: ['ST_CD'], mode: MODE.REPLACE_ALL, upper: ['ST_CD'],
    note: 'VERIFIED routes/spacePlan.js:580 — TRUNCATE then bulk insert. '
        + 'Key ST_CD = spacePlan.js:2209.',
  },
  SPACE_PLAN_MIN_MAX: {
    bronze: 'BRZ_SP_MIN_MAX', silver: 'SLV_SP_MIN_MAX',
    // MEASURED: only the 4-column combination is unique. The old MAJ_CAT-only key
    // was worse than wrong — it ACCEPTED a file with a distinct MAJ_CAT per row
    // and rejected the normal case. PERIOD is deliberately NOT in the key: the
    // table holds two generations (289 uploaded rows with PERIOD NULL, 2,819
    // engine-written rows period-tagged), so including it would fail key_not_null.
    key: ['DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN'], mode: MODE.REPLACE_ALL,
    upper: ['DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN'],
    note: 'VERIFIED routes/spacePlan.js:453 — TRUNCATE then bulk insert. '
        + 'Key = spacePlan.js:2178.',
  },
  SPACE_PLAN_MODEL_CONS: {
    bronze: 'BRZ_SP_MODEL_CONS', silver: 'SLV_SP_MODEL_CONS',
    // MEASURED: keyed on ST_CD + SSN, not MAJ_CAT (which is not a column).
    key: ['ST_CD', 'SSN'], mode: MODE.REPLACE_ALL, upper: ['ST_CD', 'SSN'],
    note: 'VERIFIED routes/spacePlan.js:485 — TRUNCATE then bulk insert. '
        + 'Key = spacePlan.js:2187, re-measured unique 2,532/2,532.',
  },
  SPACE_PLAN_FLOOR_DIV: {
    bronze: 'BRZ_SP_FLOOR_DIV', silver: 'SLV_SP_FLOOR_DIV',
    // MEASURED: the grain is per store, so ST_CD belongs in the key.
    key: ['ST_CD', 'FL', 'DIV'], mode: MODE.REPLACE_ALL, upper: ['ST_CD', 'FL', 'DIV'],
    note: 'VERIFIED routes/spacePlan.js:518 — TRUNCATE then bulk insert. '
        + 'Key = spacePlan.js:2196, re-measured unique 11,671/11,671.',
  },
  MASTER_HIGH_ROI_CAT: {
    bronze: 'BRZ_HIGH_ROI_CAT', silver: 'SLV_HIGH_ROI_CAT',
    key: ['MAJ_CAT'], mode: MODE.REPLACE_ALL, upper: ['MAJ_CAT'],
    note: 'NO ORIGINAL WRITE PATH TO MIRROR: grepped the whole of planning-service/src and '
        + 'ml-engine/app — the only references are READS '
        + '(ml-engine/app/routes/space_plan_compute.py:2226, algorithms/space_plan.py:286). '
        + 'The live table is hand-maintained. REPLACE_ALL is therefore a CHOICE, not a copy: '
        + 'the file is the whole MAJ_CAT -> HIGH_ROI_CAT list (94 live rows), so a partial '
        + 'file is not a use case. audit 2026-08-12.',
  },

  /* ── TRANSFER IN — weekly ─────────────────────────────────────────────────
     All eight are REPLACE_ALL and all eight were re-verified on 2026-08-12
     against ONE shared handler: routes/transferInPlan.js:215 POST /upload/:table,
     whose mode defaults to 'replace' (:217) and whose replace branch is
     `TRUNCATE TABLE dbo.<cfg.dbTable>` (:246) followed by bulkInsert (:249). The
     page's default is that same 'replace' (frontend TrfInPlanBulkUpload). mode
     'append' skips the truncate; it is the non-default radio, not the contract.
     TABLE_CFG at transferInPlan.js:28-51 maps slug -> dbTable + columns.
     --------------------------------------------------------------------- */
  TRF_BIN_CAPACITY: {
    bronze: 'BRZ_TRF_BIN_CAPACITY', silver: 'SLV_TRF_BIN_CAPACITY',
    key: ['MAJ_CAT'], mode: MODE.REPLACE_ALL, upper: ['MAJ_CAT'],
    note: 'transferInPlan.js:32 (cfg) + :246 (TRUNCATE). audit 2026-08-12.',
  },
  TRF_SALE_QTY: {
    bronze: 'BRZ_TRF_SALE_QTY', silver: 'SLV_TRF_SALE_QTY',
    key: ['ST_CD', 'MAJ_CAT'], mode: MODE.REPLACE_ALL, upper: ['ST_CD', 'MAJ_CAT'],
    note: 'Wide 48-week layout, preserved as-is. '
        + 'transferInPlan.js:33 (cfg) + :246 (TRUNCATE). audit 2026-08-12.',
  },
  TRF_DISP_QTY: {
    bronze: 'BRZ_TRF_DISP_QTY', silver: 'SLV_TRF_DISP_QTY',
    key: ['ST_CD', 'MAJ_CAT'], mode: MODE.REPLACE_ALL, upper: ['ST_CD', 'MAJ_CAT'],
    note: 'transferInPlan.js:34 (cfg) + :246 (TRUNCATE). audit 2026-08-12.',
  },
  TRF_STORE_STOCK: {
    bronze: 'BRZ_TRF_STORE_STOCK', silver: 'SLV_TRF_STORE_STOCK',
    key: ['ST_CD', 'MAJ_CAT', 'SNAP_DATE'], mode: MODE.REPLACE_ALL,
    upper: ['ST_CD', 'MAJ_CAT'],
    note: 'Source has an IDENTITY id — deliberately NOT part of the key. '
        + 'transferInPlan.js:35 (cfg) + :246 (TRUNCATE). audit 2026-08-12.',
  },
  TRF_DC_STOCK: {
    bronze: 'BRZ_TRF_DC_STOCK', silver: 'SLV_TRF_DC_STOCK',
    key: ['RDC_CD', 'MAJ_CAT', 'SNAP_DATE'], mode: MODE.REPLACE_ALL,
    upper: ['RDC_CD', 'MAJ_CAT'],
    note: 'transferInPlan.js:36 (cfg) + :246 (TRUNCATE). audit 2026-08-12.',
  },
  TRF_DEL_PENDING: {
    bronze: 'BRZ_TRF_DEL_PENDING', silver: 'SLV_TRF_DEL_PENDING',
    key: ['RDC_CD', 'MAJ_CAT', 'SNAP_DATE'], mode: MODE.REPLACE_ALL,
    upper: ['RDC_CD', 'MAJ_CAT'],
    note: 'transferInPlan.js:37 (cfg) + :246 (TRUNCATE). audit 2026-08-12.',
  },
  TRF_GRT_CONTRIBUTION: {
    bronze: 'BRZ_TRF_GRT_CONTRIBUTION', silver: 'SLV_TRF_GRT_CONTRIBUTION',
    key: ['SSN'], mode: MODE.REPLACE_ALL, upper: ['SSN'],
    note: 'transferInPlan.js:38 (cfg) + :246 (TRUNCATE). audit 2026-08-12.',
  },
  TRF_WEEK_CALENDAR: {
    bronze: 'BRZ_TRF_WEEK_CALENDAR', silver: 'SLV_TRF_WEEK_CALENDAR',
    key: ['WEEK_ID'], mode: MODE.REPLACE_ALL,
    note: 'transferInPlan.js:29 (cfg) + :246 (TRUNCATE). WEEK_ID is an uploaded '
        + 'integer, not an identity. audit 2026-08-12.',
  },

  /* ── OPT PR inputs (P5, keys verified against sys.indexes) ─────────────────
     ALL TWELVE UPLOADERS ARE MERGE. They were declared REPLACE_ALL on the
     stated grounds that "upload.js truncates then inserts", which is FALSE for
     every one of them. Re-read line by line on 2026-08-12; the MERGE statement
     and its ON clause are cited on each entry, and each route's default `mode`
     is 'upsert'/absent, never 'replace'. Rows absent from the file are LEFT
     ALONE on SQL Server, and REPLACE_ALL deleted them: measured on a clone of
     SLV_STORE_RXL (same framework path), a 10-row load under REPLACE_ALL took a
     7,992-row table to 10 rows.

     The 13th entry, OPT_PR_RDC_GRT_MAP, has no uploader at all and stays
     REPLACE_ALL — see its note.

     ROUTE COUNTERPART: routes/akash/optPr.js used to neutralise the wrong mode
     with carryForward() (copy every untouched Silver row into Bronze, then let
     REPLACE_ALL rewrite the table). That is now dead and removed; MERGE does it
     natively. The page radio `?mode=replace`, which must still wipe the table,
     is implemented there as a post-promote anti-join delete — AFTER the promote
     has validated and applied, so a rejected file can no longer empty Silver.
     --------------------------------------------------------------------- */
  OPT_PR_STORE_MONTH_DISP: {
    bronze: 'BRZ_OPT_PR_ST_MTH_DISP', silver: 'SLV_OPT_PR_ST_MTH_DISP',
    key: ['ST_CD', 'MAJCAT', 'RNG_SEG', 'MONTH_YEAR'], mode: MODE.MERGE,
    upper: ['ST_CD', 'MAJCAT', 'RNG_SEG', 'MONTH_YEAR'],
    note: "Left side of the FULL OUTER JOIN. Column is MAJCAT, not MAJ_CAT. "
        + "MERGE (was REPLACE_ALL) — routes/upload.js:3532 (route) / :3593 (MERGE ON "
        + "ST_CD, MAJCAT, RNG_SEG, MONTH_YEAR); network-folder import :4383, same key. "
        + "audit 2026-08-12.",
  },
  OPT_PR_STORE_MONTH_SALE: {
    bronze: 'BRZ_OPT_PR_ST_MTH_SALE', silver: 'SLV_OPT_PR_ST_MTH_SALE',
    key: ['ST_CD', 'MAJCAT', 'RNG_SEG', 'MONTH_YEAR'], mode: MODE.MERGE,
    upper: ['ST_CD', 'MAJCAT', 'RNG_SEG', 'MONTH_YEAR'],
    note: "Right side of the FULL OUTER JOIN. "
        + "MERGE (was REPLACE_ALL) — routes/upload.js:3677 (route) / :3738 (MERGE); "
        + "network import :4387. audit 2026-08-12.",
  },
  OPT_PR_STORE_WEEK_DISP: {
    bronze: 'BRZ_OPT_PR_ST_WK_DISP', silver: 'SLV_OPT_PR_ST_WK_DISP',
    key: ['ST_CD', 'MAJCAT', 'RNG_SEG', 'WEEK_KEY'], mode: MODE.MERGE,
    upper: ['ST_CD', 'MAJCAT', 'RNG_SEG', 'WEEK_KEY'],
    note: "The week column is WEEK_KEY. There is no YEAR_WEEK column. Not read by the "
        + "month-grain OPT PR CTE. "
        + "MERGE (was REPLACE_ALL) — routes/upload.js:4617 (route) / :4663 (MERGE); "
        + "network import :4663 family. NOTE the live ON clause is only "
        + "(ST_CD, MAJCAT, WEEK_KEY) — it omits RNG_SEG, so on SQL Server a second "
        + "segment for the same store/category/week OVERWRITES the first. The 4-column "
        + "key is kept because it is the table's real grain (RNG_SEG has 2 distinct "
        + "non-NULL values over the 200 live rows) and because the promote assertion is "
        + "the only uniqueness constraint Snowflake has. audit 2026-08-12.",
  },
  OPT_PR_STORE_WEEK_SALE: {
    bronze: 'BRZ_OPT_PR_ST_WK_SALE', silver: 'SLV_OPT_PR_ST_WK_SALE',
    key: ['ST_CD', 'MAJCAT', 'RNG_SEG', 'WEEK_KEY'], mode: MODE.MERGE,
    upper: ['ST_CD', 'MAJCAT', 'RNG_SEG', 'WEEK_KEY'],
    note: "MERGE (was REPLACE_ALL) — routes/upload.js:4744 (route) / :4790 (MERGE). "
        + "Same RNG_SEG-omitted ON clause as its DISP twin — see that note. "
        + "audit 2026-08-12.",
  },
  OPT_PR_ST_STK: {
    bronze: 'BRZ_OPT_PR_ST_STK', silver: 'SLV_OPT_PR_ST_STK',
    key: ['ST_CD', 'MAJ_CAT', 'RNG_SEG'], mode: MODE.MERGE,
    upper: ['ST_CD', 'MAJ_CAT', 'RNG_SEG'],
    note: "Store opening stock. ONE snapshot, no month column â€” the same STK_Q is applied to every month in a multi-month run. RNG_SEG is part of the key; without it the uniqueness assertion would reject clean data. "
        + "MERGE (was REPLACE_ALL) — routes/upload.js:3814 (route) / :3860 (MERGE ON "
        + "ST_CD, MAJ_CAT, RNG_SEG); network import :4369, same key. 693,552 live Silver "
        + "rows, the largest OPT PR exposure. audit 2026-08-12.",
  },
  OPT_PR_DC_GRT_STK: {
    bronze: 'BRZ_OPT_PR_DC_GRT_STK', silver: 'SLV_OPT_PR_DC_GRT_STK',
    key: ['GRT_CD', 'MAJ_CAT', 'RNG_SEG'], mode: MODE.MERGE,
    upper: ['GRT_CD', 'MAJ_CAT', 'RNG_SEG'],
    note: "Keyed by GRT_CD (FRKH / KOL), NOT RDC_CD. There is no RDC_CD column. Also carries an undocumented third measure STK_Q that the CTE ignores. "
        + "MERGE (was REPLACE_ALL) — routes/upload.js:3065 (route) / :3103 (MERGE ON "
        + "GRT_CD, MAJ_CAT, RNG_SEG); network import :4192, same key. audit 2026-08-12.",
  },
  OPT_PR_DC_GRT_MONTHLY: {
    bronze: 'BRZ_OPT_PR_DC_GRT_MONTHLY', silver: 'SLV_OPT_PR_DC_GRT_MONTHLY',
    key: ['GRT_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'], mode: MODE.MERGE,
    upper: ['GRT_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'],
    note: "Optional monthly override, preferred over OPT_PR_DC_GRT_STK when a row exists. EMPTY in production, so DC/GRT stock always comes from the static table today. "
        + "MERGE (was REPLACE_ALL) — routes/upload.js:3936 (route) / :3983 (MERGE). "
        + "audit 2026-08-12.",
  },
  OPT_PR_GRT_CONS_PCT: {
    bronze: 'BRZ_OPT_PR_GRT_CONS_PCT', silver: 'SLV_OPT_PR_GRT_CONS_PCT',
    key: ['GRT_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'], mode: MODE.MERGE,
    upper: ['GRT_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'],
    note: "There is no column called ZONE. CONS_PCT is stored as a FRACTION (0.35) and the CTE multiplies by 100. When no row matches the zone/month the CTE falls back to the constant optPrConfig.grtConsPctDefault (25) â€” that fallback is the difference between a NULL and a number in the output and must survive any translation. In production it is taken for EVERY row: this table holds only FY 2027-28 months while DISP/SALE hold only FY 2026-27, so the join never matches (measured: 0 overlapping months). "
        + "MERGE (was REPLACE_ALL) — routes/upload.js:3177 (route) / :3227 (MERGE); "
        + "network import :4255, same key. 26,832 live Silver rows. audit 2026-08-12.",
  },
  OPT_PR_DISP_CONS_PCT: {
    bronze: 'BRZ_OPT_PR_DISP_CONS_PCT', silver: 'SLV_OPT_PR_DISP_CONS_PCT',
    key: ['GRT_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'], mode: MODE.MERGE,
    upper: ['GRT_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'],
    note: "Display consumption multiplier, falls back to optPrConfig.dispConsPct (1.0). EMPTY in production. "
        + "MERGE (was REPLACE_ALL) — routes/upload.js:4058 (route) / :4103 (MERGE). "
        + "audit 2026-08-12.",
  },
  OPT_PR_GRT_CONSIDERATION: {
    bronze: 'BRZ_OPT_PR_GRT_CONSIDERATION', silver: 'SLV_OPT_PR_GRT_CONSIDERATION',
    key: ['RDC_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'], mode: MODE.MERGE,
    upper: ['RDC_CD', 'MAJ_CAT', 'MONTH_YEAR'],
    blankToNull: ['RDC_CD', 'MAJ_CAT', 'MONTH_YEAR'],
    note: "GRT quantity per RDC x MAJ_CAT x RNG_SEG x month. Read by the CO Option PR engine (spec col W), not by OPT_PR_CALC_CTE. "
        + "MERGE (was REPLACE_ALL) — routes/upload.js:3305 (route) / :3389 (MERGE ON "
        + "RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR). This is the ONE OPT PR table with a real "
        + "truncate, and it is CONDITIONAL: mode defaults to 'upsert' (:3307) and the "
        + "TRUNCATE at :3385 runs only for the page's explicit \"Remove all & Insert\" "
        + "radio. That radio is preserved by optPr.js's ?mode=replace, not by the registry "
        + "mode. audit 2026-08-12.",
  },
  OPT_PR_ACC_DENSITY: {
    bronze: 'BRZ_OPT_PR_ACC_DENSITY', silver: 'SLV_OPT_PR_ACC_DENSITY',
    key: ['ST_CD', 'MAJ_CAT'], mode: MODE.MERGE,
    upper: ['ST_CD', 'MAJ_CAT'],
    note: "NO RNG_SEG â€” one density serves all four segments. Drives OPT_CNT and OPT_MBQ; a missing row gives OPT_DENSITY=0, OPT_CNT=NULL, OPT_MBQ=1 (the fallback branch). The DEPLOYED column order is ST_CD, MAJ_CAT, ST_NM, OPT_DISP_Q, but the inline CREATE in saleplan.js declares ST_CD, ST_NM, MAJ_CAT, OPT_DISP_Q. The deployed table does not match the code that claims to create it; the catalogue order is the one mirrored. "
        + "MERGE (was REPLACE_ALL) — routes/upload.js:4852 (route) / :4893 (MERGE ON "
        + "ST_CD, MAJ_CAT); network import :4421, same key. 252,560 live Silver rows. "
        + "audit 2026-08-12.",
  },
  OPT_PR_MAJ_SEG_PR: {
    bronze: 'BRZ_OPT_PR_MAJ_SEG_PR', silver: 'SLV_OPT_PR_MAJ_SEG_PR',
    key: ['DC_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'], mode: MODE.MERGE,
    upper: ['DC_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR'],
    note: "The DC column here is DC_CD â€” a THIRD spelling of the same concept in one module (RDC_CD on the store tables, GRT_CD on the stock tables, DC_CD here). "
        + "MERGE (was REPLACE_ALL) — routes/upload.js:4958 (route) / :5016 (MERGE ON "
        + "DC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR); network import :4483, same key. "
        + "audit 2026-08-12.",
  },
  OPT_PR_RDC_GRT_MAP: {
    bronze: 'BRZ_OPT_PR_RDC_GRT_MAP', silver: 'SLV_OPT_PR_RDC_GRT_MAP',
    key: ['RDC_CD'], mode: MODE.REPLACE_ALL,
    upper: ['RDC_CD', 'GRT_CD'],
    note: "The 2-row bridge the whole lookup chain hangs off: DH24 -> FRKH, DW01 -> KOL. Seeded by db-scripts/241, not uploaded. If it is empty every GRT and DC lookup misses and the algorithm runs to completion on the 25% fallback with zero DC and zero GRT stock â€” a full result of plausible, wrong numbers. Asserted by /preflight before compute. "
        + "MODE LEFT AS REPLACE_ALL, deliberately: this is the one OPT PR input with NO "
        + "uploader in upload.js (grepped — it appears in no MERGE and no INSERT), so "
        + "there is no original behaviour to copy and the seed script owns the table. "
        + "audit 2026-08-12.",
  },

  /* ── ARTICLE PLANNING inputs (P6) ──────────────────────────────────────────
     The first module that plans below MAJ_CAT. See db-scripts/260 + 261 and
     docs/ARTICLE_SALE_PLAN_TEMPLATE.md.
     ---------------------------------------------------------------------- */
  ART_MASTER: {
    bronze: 'BRZ_ART_MASTER', silver: 'SLV_ART_MASTER',
    key: ['MAJ_CAT', 'GEN_ART', 'CLR'], mode: MODE.MERGE,
    upper: ['MAJ_CAT', 'GEN_ART', 'CLR'],
    verify: { minRows: 1 },
    note: 'The article master, at MAJ_CAT x GEN_ART x CLR. '
        + 'KEY IS THREE COLUMNS, AND IT WAS TWO UNTIL THE DATA SAID OTHERWISE. '
        + 'It was first declared (GEN_ART, CLR) from the workbook spec — GEN-ART is '
        + 'the generic style and the GEN-CLR ART sheet concatenates GEN_ART || CLR as '
        + 'the planned unit. MEASURED on "PLANNED ART MASTER 731ART.xlsb": that pair '
        + 'is NOT unique (729 distinct for 731 rows). Two article-colours are planned '
        + 'under two different categories — 1134101595/S_BL under IB_BERMUDA and '
        + 'JB_T_BERMUDA, 1130101288/GRY under JB_CRG and YB_CRG — same style, colour, '
        + 'description and MRP, different MAJ_CAT. Adding MAJ_CAT gives 731/731. '
        + 'GEN_ART alone is 633/731, nowhere near unique. '
        + 'Do NOT narrow this back without re-measuring: with the two-column key the '
        + 'uniqueness assertion REJECTS a clean file, and deduping to satisfy it would '
        + "silently drop one category's article. Same failure as the 11 wrong OPT PR "
        + 'keys (see aksRegistry.optpr.js) — a key taken from a document, not the data. '
        + 'MERGE, not REPLACE_ALL: the master is maintained per division / per season, '
        + 'so a partial file must leave the rest of the catalogue alone. There is NO '
        + 'uploader in upload.js to mirror — this table has no SQL Server twin, so the '
        + 'mode is a decision rather than a copied behaviour, and MERGE is the safe one '
        + '(REPLACE_ALL would delete every article the file did not mention). '
        + 'All three key columns are in `upper` because the promote TRIM+UPPER is the '
        + 'only uniqueness constraint Snowflake gives us.',
  },

  ART_LYSM_MONTH: {
    bronze: null, silver: 'SLV_ART_LYSM_MONTH',
    key: ['ST_CD', 'GEN_ART', 'MONTH_DATE'], mode: MODE.DERIVED,
    note: 'The Article Planning (LYSM) reference rollup — the workbook bands KO/LD/LS/MH/MW '
        + 'at ST_CD x GEN_ART x MONTH. DERIVED and bronze:null, so promote() refuses it: '
        + 'there is no Bronze ancestor to promote FROM. It is rebuilt by '
        + 'POST /api/aks-article/lysm/build, which re-aggregates BRONZE.VBRP (sale, qty, GM) '
        + 'and BRONZE.TMP_STOCK_ASOF_DASH (stock) for a month range. See db-scripts/264 for '
        + 'the source measurements and the two arithmetic traps recorded there (VBRP.FKIMG '
        + 'is NOT sign-carrying on returns while NETWR is; stock must be AVG over snapshot '
        + 'days, never SUM). '
        + 'NOT COLOUR GRAIN, deliberately: the only article key the sources carry is SAP '
        + 'MATNR = GEN_ART(10) + a 3-digit variant whose mapping to CLR is unverified, and '
        + 'the workbook header reads "(LYSM) GEN-ART", not GEN-ART x colour. The export '
        + 'repeats an article figure across its colour rows. '
        + 'The build filters to articles present in SLV_ART_MASTER to keep the table small '
        + '(VBRP carries ~80k articles a month against a 633-article master), so loading a '
        + 'NEW article master requires a rebuild before its articles have history here.',
  },

  SALE_BGT_EXT: {
    bronze: null, silver: 'SLV_SALE_BGT_EXT',
    key: ['ST_CD', 'MAJ_CAT', 'MONTH_DATE'], mode: MODE.DERIVED,
    note: 'Tail-month fallback for the Article Planning plan-input bands, at '
        + 'ST_CD x MAJ_CAT x MONTH_DATE. DERIVED and bronze:null, so promote() refuses '
        + 'it: there is no single Bronze ancestor. Rebuilt by db-scripts/267. '
        + 'PRIMARY SOURCE is the FY-keyed BRONZE.ST_MAJ_CAT_MONTH_WISE_SALE_BUDGET and '
        + '_DISP_BUDGET, which are long on FY + FY_MONTH rather than MONTH_DATE - which '
        + 'is precisely why two earlier searches for the missing months missed them, both '
        + 'having keyed on MONTH_DATE or on date-named columns. They carry three fiscal '
        + 'years (2025-26, 2026-27, 2027-28) on the same 292,374-row monthly grid as '
        + 'SLV_SALE_BGT. SECONDARY is the ST x MAJ_CAT x FIT wide upload rollup, used '
        + 'only where the FY tables hold nothing. '
        + 'WHY IT EXISTS: the plan-input axis runs base..base+13 (SEP-27 from an August '
        + 'plan date) but SLV_SALE_BGT stops at MAR-27 (FY 2026-27 only) and '
        + 'SLV_STORE_MONTH_DISP at MAY-27, so the tail of every band exported as 0. This '
        + 'table reaches JUL-27. '
        + 'UNITS DIFFER FROM SLV_SALE_BGT AND THAT IS THE TRAP: this table is in ABSOLUTE '
        + 'pieces and rupees, while SLV_SALE_BGT stores quantity in thousands and value '
        + 'in lakhs. articlePlan.js scales that side by 1,000 / 100,000 and reads this one '
        + 'raw. The FY tables agreeing with SLV_SALE_BGT to the unit on HA10/FW_M_SLIPPER '
        + 'AUG-26 (263 and 63,124) is a third independent confirmation of that asymmetry. '
        + 'AUG-27 AND SEP-27 CANNOT BE FILLED FROM ANYWHERE: their rows exist in the FY '
        + 'budget - all 292,374 of them, every store and category - and every one holds '
        + 'zero. FY 2027-28 is only budgeted through July.',
  },

};

/* ── Per-module registry extensions ─────────────────────────────────────────
   REGISTRY above holds Master Data (P1) plus the shared masters. Each later
   module contributes its own file so several people (or agents) can work in
   parallel without colliding on one giant object — merging into a single
   literal is how 60 hand-written MERGEs drifted apart in the first place.

   To add a module: create ./aksRegistry.<module>.js exporting a plain object of
   the same shape, and list it below. A missing file is silently skipped, so the
   modules can land in any order.

   A later module MUST NOT redefine a key an earlier one owns — e.g. Space Plan
   reuses SPACE_PLAN_STORE_FLOOR, which P1 already registered because the Master
   Data "Store Floor" page surfaces it. A duplicate is a hard error, not a
   last-one-wins overwrite, because silently changing a table's merge mode is a
   data-loss bug.
   ------------------------------------------------------------------------- */
for (const mod of ['masterdata', 'saleplan', 'spaceplan', 'transferin', 'optpr']) {
  let ext;
  try { ext = require(`./aksRegistry.${mod}`); }
  catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND') throw e;
    continue;   // module not built yet
  }
  for (const [name, spec] of Object.entries(ext)) {
    const key = name.toUpperCase();
    if (REGISTRY[key]) {
      throw new Error(
        `aksPromote: aksRegistry.${mod}.js redefines "${key}", which is already registered. ` +
        `Reuse the existing entry instead of overriding it — changing a table's merge mode ` +
        `silently is a data-loss bug.`);
    }
    REGISTRY[key] = { ...spec, _module: mod };
  }
}

// Load-metadata columns that live only in Bronze and are never carried forward.
const LOAD_META = ['LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY'];

// ── Public API ──────────────────────────────────────────────────────────────

/** Registry entry for a logical table, or throw a useful error. */
function spec(logicalName) {
  const key = String(logicalName).toUpperCase();
  const s = REGISTRY[key];
  if (!s) {
    throw new Error(
      `aksPromote: no registry entry for "${logicalName}". Add it to REGISTRY in ` +
      `planning-service/src/db/aksPromote.js — do NOT write a bespoke MERGE in a route handler.`);
  }
  return { name: key, ...s };
}

function listTables() {
  return Object.keys(REGISTRY).sort();
}

/**
 * Promote one table's Bronze rows into Silver.
 *
 * @param {string} logicalName  e.g. 'PRODUCT_MASTER'
 * @param {object} [options]
 * @param {string} [options.loadId]  promote only this load's rows (normal upload path)
 * @param {object} [options.scope]   e.g. { FY: '2026-27' } for REPLACE_SCOPE
 * @param {string} [options.by]      username, for the log
 * @param {boolean} [options.skipAssert] NOT for production use — diagnostics only
 * @returns {Promise<object>} promotion report
 */
/* ── One promote per table at a time (24-Nov-2026) ───────────────────────────
   Two uploads of the same table that overlap (a double click, or a retry after
   the browser gave up with a Cloudflare 524 while the first was still running)
   used to promote AT THE SAME TIME: both REPLACE_SCOPE runs deleted the scope and
   both inserted it, and two concurrent MERGEs both found the key missing and both
   inserted it. Measured: SLV_MTF_SALE_QTY_LONG had 7 months x 304,721 keys twice
   (uploads 18:52:13 + 18:52:56 on 23-Nov), SLV_STORE_BGT_FIX every key twice.
   Every promote now queues behind the one already running for the same logical
   table, so the second upload simply applies after the first — a correct
   replace / merge on top of it. In-process, which covers every upload page:
   the planning service is one Node process. */
const promoteQueue = new Map();   // LOGICAL NAME -> tail promise of its queue

function promote(logicalName, options = {}) {
  const k = String(logicalName || '').toUpperCase();
  const prev = promoteQueue.get(k) || Promise.resolve();
  const run = prev.catch(() => {}).then(() => promoteNow(logicalName, options));
  const tail = run.catch(() => {});
  promoteQueue.set(k, tail);
  tail.then(() => { if (promoteQueue.get(k) === tail) promoteQueue.delete(k); });
  return run;
}

async function promoteNow(logicalName, options = {}) {
  const s = spec(logicalName);
  const { loadId = null, scope = {}, by = null, skipAssert = false,
          applyMode = null, truncateFirst = false, loadedCols = null } = options;
  const started = Date.now();

  /* ── PARTIAL SOURCES (`loadedCols`) ────────────────────────────────────────
     The columns the caller's source ACTUALLY supplied. A MERGE sets every
     non-key column from its source, and Bronze holds NULL for the columns a
     narrow source never wrote — so without this a partial file does not just
     leave the other columns alone, it BLANKS them on every row it touches.

     Two callers depend on it and both were passing it into a promote that
     silently dropped it (it was never destructured here):

       * masterData.js:737 — a partial upload. MEASURED 2026-09-07 on a
         synthetic LYSP key: a file of (ST_CD, CAL_DATE, "LYSM DATE") set FY,
         SSN, CAL_YEAR_WK, FY_FY_WK, LYS_DATE and LY_FY to NULL on that row,
         and the page reported success.
       * masterDataSync.js:376 — "Sync Store Master". The ERP source
         PLANNING_STORE_PLANT_MASTER is NARROWER than Bronze: it carries no
         BK_FLD_STATUS / IS_DIMAPUR_MODEL / APF / CLUSTER / ASP, so one press
         would NULL those five on all 666 planning stores. db-scripts/256 ships
         a regression guard for exactly this and its header says this fix "MUST
         already be deployed" — it was not. The guard reads 39 today, which is
         the 39 non-store plants (VW_DIM_STORE_PLANNING: 666 stores, 0 blanked),
         and the last sync promote was 2026-08-11, i.e. before the columns that
         would have been destroyed existed. It had simply never been pressed
         since. See ref_store_master_planning_view.

     MERGE ONLY. The other modes INSERT whole rows — under REPLACE_ALL a narrow
     file replacing everything IS the mode's contract, and narrowing the update
     there would silently change what "replace" means. NULL/absent means "the
     caller did not say", which keeps every existing full-file caller (and the
     wide path at masterData.js:1468, which back-fills its own measures before
     promoting) on exactly today's behaviour. */
  const loadedSet = Array.isArray(loadedCols) && loadedCols.length
    ? new Set(loadedCols.map(c => String(c).toUpperCase()))
    : null;

  /* ── PER-UPLOAD MODE OVERRIDE (`applyMode`) ────────────────────────────────
     The registry mode is how a table promotes BY DEFAULT, and it is a verified
     mirror of what the live MSSQL upload does — it is not a knob. This override
     exists for exactly one caller: the Bulk Upload page's Upload Mode picker,
     where the person loading the file is choosing between "add these rows",
     "replace what this file covers" and "empty the table first".

     ONLY THE NON-DESTRUCTIVE MODES may be overridden IN — APPEND and MERGE.
     REPLACE_ALL and REPLACE_SCOPE may not: letting a caller pick a mode that
     DELETES rows a table's registry entry never said to delete is the "choosing
     the wrong mode is a data-loss bug" case this file opens with. Replace and
     truncate are expressed as `truncateFirst` on top of the table's own mode
     instead, which cannot silently change how the table de-duplicates.

     MERGE was refused here too until 2026-09-09, on the reasoning that the mode
     is a property of the table. That reasoning holds for the DESTRUCTIVE modes
     and inverts for this one: MERGE never deletes, so overriding INTO it can
     only ever preserve rows the registry mode would have removed. The caller
     that needed it is the monthly Sale Qty fetch (routes/akash/transferInMonth.js),
     where the registry mode REPLACE_SCOPE would drop ~70k store x cat cells the
     month plan does not carry, and where a mid-flight failure between
     REPLACE_SCOPE's DELETE and its INSERT — sf.batch is a sequence, not a
     transaction — would leave the table short by seven whole months.

     TWO CONDITIONS, both enforced below rather than trusted:
       * the source must be de-duplicated on the key. MERGE already handles this
         (last row wins), and Snowflake errors on a duplicated join key, so this
         is the mode's own contract rather than an extra rule.
       * a caller overriding INTO merge on a NARROW source must pass
         `loadedCols`. A MERGE sets every non-key column from its source, and
         Bronze holds NULL for columns the source never wrote — so without it an
         override silently BLANKS the columns it does not carry, on every row it
         touches. That is the trap documented at the top of this function, and
         an override is exactly the caller most likely to fall into it.        */
  if (applyMode && applyMode !== MODE.APPEND && applyMode !== MODE.MERGE) {
    throw new Error(
      `aksPromote: applyMode may only be ${MODE.APPEND} or ${MODE.MERGE} — ${s.name} promotes ` +
      `as ${s.mode}, and a mode that DELETES rows is a property of the table, not of one upload.`);
  }
  if (applyMode === MODE.MERGE && s.mode !== MODE.MERGE && !loadedSet) {
    throw new Error(
      `aksPromote: ${s.name} — an applyMode override to ${MODE.MERGE} must also pass loadedCols. ` +
      `A MERGE sets every non-key column from its source, and Bronze holds NULL for the columns ` +
      `this source did not write, so without it the override would blank them on every matched row.`);
  }
  const mode = applyMode || s.mode;

  if (mode === MODE.DERIVED) {
    throw new Error(
      `aksPromote: ${s.name} is MODE.DERIVED — it is rebuilt from its Silver parent by a ` +
      `Dynamic Table / Task, not promoted from Bronze. Refresh the parent instead.`);
  }

  const bronzeFq = `${sf.SCHEMA.BRONZE}.${s.bronze}`;
  const silverFq = `${sf.SCHEMA.SILVER}.${s.silver}`;

  // Column set = Silver's columns that also exist in Bronze, minus load metadata.
  // Driving off Silver (not Bronze) means a stray extra column in a source file
  // cannot leak into the conformed layer.
  const [bronzeCols, silverCols] = await Promise.all([
    sf.columnsOf(sf.SCHEMA.BRONZE, s.bronze),
    sf.columnsOf(sf.SCHEMA.SILVER, s.silver),
  ]);
  if (!bronzeCols.length) throw new Error(`aksPromote: ${bronzeFq} does not exist or has no columns`);
  if (!silverCols.length) throw new Error(`aksPromote: ${silverFq} does not exist or has no columns`);

  const bronzeSet = new Set(bronzeCols.map(c => c.COLUMN_NAME.toUpperCase()));
  const exclude   = new Set([...LOAD_META, ...(s.exclude || [])].map(c => c.toUpperCase()));
  const cols      = silverCols
    .map(c => c.COLUMN_NAME.toUpperCase())
    .filter(c => bronzeSet.has(c) && !exclude.has(c));

  if (!cols.length) {
    throw new Error(`aksPromote: ${s.name} — no common columns between ${bronzeFq} and ${silverFq}`);
  }
  for (const k of s.key) {
    if (!cols.includes(k.toUpperCase())) {
      throw new Error(
        `aksPromote: ${s.name} — key column ${k} is not present in both Bronze and Silver. ` +
        `A promote whose key is missing cannot be asserted, so it is refused.`);
    }
  }

  // ── Normalisation, applied ONCE here (rule 4) ──
  // TRIM / UPPER / NULLIF are STRING operations. Applying them to a DATE or
  // NUMBER column implicitly casts it to text and back, which is how a date
  // silently changes shape — so they are restricted to text columns only. The
  // key of SLV_DIM_CALENDAR is (ST_CD, CAL_DATE): ST_CD gets trimmed, CAL_DATE
  // must not.
  const TEXT = new Set(['TEXT', 'VARCHAR', 'CHAR', 'STRING']);
  const isText = new Map(silverCols.map(c => [
    c.COLUMN_NAME.toUpperCase(), TEXT.has(String(c.DATA_TYPE).toUpperCase()),
  ]));

  const trimCols  = new Set((s.trim  || s.key).map(c => c.toUpperCase()).filter(c => isText.get(c)));
  const upperCols = new Set((s.upper || []).map(c => c.toUpperCase()).filter(c => isText.get(c)));
  const nullCols  = new Set((s.blankToNull || [...trimCols]).map(c => c.toUpperCase()).filter(c => isText.get(c)));

  // Identifiers must be quoted where they cannot be written bare: this schema
  // really contains a column called `LYSM DATE`, with a space.
  const selectList = cols.map(c => {
    const id = sf.q(c);
    let e = `src.${id}`;
    if (trimCols.has(c))  e = `TRIM(${e})`;
    if (upperCols.has(c)) e = `UPPER(${e})`;
    if (nullCols.has(c))  e = `NULLIF(${e}, '')`;
    return e === `src.${id}` ? id : `${e} AS ${id}`;
  });

  // Quoted forms, used everywhere an identifier is emitted below.
  const qCols = cols.map(sf.q);
  const qKey  = s.key.map(k => sf.q(k.toUpperCase()));

  /* ── The Silver-only freshness stamp ──────────────────────────────────────
     Two Silver tables carry UPDATED_AT while their Bronze twin does not
     (SLV_LYSP_MASTER_PLANNING, SLV_ART_MASTER — measured across all 142
     registry entries 2026-09-07). `cols` above is the Bronze ∩ Silver
     intersection, so UPDATED_AT was not in it and NOTHING here ever wrote the
     column. Its DDL default, CURRENT_TIMESTAMP(), fires on INSERT only — so
     under MERGE every matched row kept the stamp it was first inserted with,
     forever.

     Measured 2026-09-07: a 365-row LYSP upload landed in Silver correctly
     (values identical to Bronze on all 365 rows) while UPDATED_AT still read
     13-Aug-2026, which is how an operator concluded the upload had not
     applied. The column was not stale, it was never maintained.

     THE STAMP IS THE LOAD'S OWN LOAD_TS, NOT CURRENT_TIMESTAMP(). LOAD_TS is
     written from the Node clock, so it is IST and it is the time of the load
     that actually wrote the row. CURRENT_TIMESTAMP() is SESSION-zone wall time
     — America/Los_Angeles on this account, despite the Asia/Kolkata pin in
     db/snowflake.js, verified live — so the DDL default had been stamping rows
     12.5h behind IST all along. Measured on the same upload: LOAD_TS 14:01,
     UPLOAD_LOG.STARTED_AT (a CURRENT_TIMESTAMP() column) 01:28, operator's
     clock ~13:58. See ref_sf_session_tz_anchors.

     MERGE ONLY, deliberately. Every other mode INSERTs each row, where the DDL
     default already applies, so their behaviour is left exactly as it was. */
  const STAMP       = 'UPDATED_AT';
  const STAMP_ALIAS = '_AKS_STAMP';
  const stampIt = mode === MODE.MERGE
    && silverCols.some(c => c.COLUMN_NAME.toUpperCase() === STAMP)
    && !bronzeSet.has(STAMP);
  // CURRENT_TIMESTAMP() only as a fallback for a Bronze table with no LOAD_TS;
  // both tables that reach here have one.
  const stampExpr = bronzeSet.has('LOAD_TS') ? 'src.LOAD_TS' : 'CURRENT_TIMESTAMP()';
  if (stampIt) selectList.push(`${stampExpr} AS ${STAMP_ALIAS}`);

  // ── Source: this load, or the LATEST row per key on a re-run ──
  // BRONZE IS APPEND-ONLY, and that includes rows from loads whose promote
  // FAILED. Observed live: BRZ_ST_CALENDAR held 482,184 rows (one aborted load
  // + one good one) while Silver correctly held 241,092, because that promote
  // was scoped to its own LOAD_ID.
  //
  // A re-promote passes NO loadId — it is the "rebuild Silver from Bronze
  // without a re-upload" escape hatch (rule 3). Reading Bronze raw would hand
  // it every historical load at once and produce duplicates, so the escape
  // hatch would fail precisely when it is needed. Instead, keep the most
  // recently LANDED row per business key.
  //
  // MERGE mode de-duplicates again downstream; doing it here as well is
  // deliberate, because REPLACE_SCOPE and APPEND do not.
  const binds = {};
  let source;
  if (loadId) {
    binds.loadId = loadId;
    source = `
      SELECT ${selectList.join(', ')}
      FROM ${bronzeFq} src
      WHERE src.LOAD_ID = @loadId`;
  } else {
    const keyRef = s.key.map(k => `src.${sf.q(k.toUpperCase())}`).join(', ');
    source = `
      SELECT ${selectList.join(', ')}
      FROM (
        SELECT *, ROW_NUMBER() OVER (
                    PARTITION BY ${keyRef.replace(/src\./g, '')}
                    ORDER BY LOAD_TS DESC NULLS LAST) AS _AKS_RN
        FROM ${bronzeFq}
      ) src
      WHERE src._AKS_RN = 1`;
  }

  const report = {
    table: s.name, mode, registryMode: s.mode, truncatedFirst: !!truncateFirst,
    bronze: bronzeFq, silver: silverFq,
    columns: cols.length, loadId, scope,
    sourceRows: 0, silverRowsAfter: 0, assertions: [], ms: 0,
  };

  report.sourceRows = Number(await sf.scalar(
    `SELECT COUNT(*) FROM (${source})`, binds, { warehouse: LOAD_WH }));

  /* ── PRE-APPLY VALIDATION — added after a measured data-loss bug ────────────
     The post-apply assertion below fires only AFTER the DML has run, and
     sf.batch() is a sequence of statements, NOT a transaction. So a load that
     failed its assertion had already deleted the previous good data:

       measured — after a 422 on SLV_SP_MIN_MAX, the table held the 3 REJECTED
       rows and the previous good master was GONE.

     A guard that destroys what it was protecting is worse than no guard. So the
     same checks now run against the SOURCE SET FIRST, before Silver is touched.
     A bad file is rejected with Silver completely untouched.

     Why validating the source is sufficient rather than a real transaction:
       REPLACE_ALL / REPLACE_SCOPE delete their scope before inserting, so the
       only rows that can collide are the incoming ones. MERGE de-duplicates on
       the key by construction. In every mode, source-set uniqueness implies
       post-apply uniqueness — and unlike a transaction, this needs no shared
       connection between the DML and the assertions (Snowflake would not show
       uncommitted rows to the separate connections assertQuality uses).
     The post-apply assertion is KEPT as a belt-and-braces check.
     -------------------------------------------------------------------------- */
  if (!skipAssert && report.sourceRows > 0) {
    const qk = s.key.map(k => sf.q(k.toUpperCase()));
    const pre = [];

    const dup = await sf.query(`
      SELECT ${qk.join(', ')}, COUNT(*) AS N
      FROM (${source})
      GROUP BY ${qk.join(', ')}
      HAVING COUNT(*) > 1
      ORDER BY N DESC LIMIT 3`, binds, { warehouse: LOAD_WH });
    // MERGE de-duplicates the source itself (last row wins), matching how a
    // row-by-row MSSQL MERGE behaves, so duplicates there are not an error.
    if (dup.length && mode !== MODE.MERGE) {
      pre.push(`${dup.length}+ duplicate key group(s) on (${s.key.join(', ')}) in the incoming ` +
               `data, worst N=${dup[0].N}: ${JSON.stringify(dup[0])}`);
    }

    for (const k of qk) {
      const n = Number(await sf.scalar(
        `SELECT COUNT(*) FROM (${source}) WHERE ${k} IS NULL`, binds, { warehouse: LOAD_WH }));
      if (n > 0) pre.push(`${n} incoming row(s) have NULL ${k}`);
    }

    if (pre.length) {
      const err = new Error(
        `aksPromote: ${s.name} REJECTED before applying — ${pre.join('; ')}. ` +
        `${silverFq} was NOT modified.`);
      err.report = { ...report, assertions: pre.map(d => ({ name: 'pre_apply', ok: false, detail: d })) };
      throw err;
    }
  }

  /* ── APPEND's OWN PRE-APPLY GUARD ──────────────────────────────────────────
     Snowflake does not enforce UNIQUE, so the key assertion below IS the
     constraint — but it runs AFTER the INSERT, and sf.batch is not a
     transaction. An append whose file overlaps rows already in Silver would
     therefore insert the duplicates first and only then fail, leaving the table
     dirty and the upload red: the exact "guard that destroys what it was
     protecting" shape the pre-apply block above was written to remove.
     So an overridden APPEND checks the INCOMING keys against the TARGET first
     and refuses with Silver untouched. Registry-APPEND tables (history tables,
     which have no such key) are left alone — they append by design.          */
  if (applyMode === MODE.APPEND && s.mode !== MODE.APPEND && !skipAssert && report.sourceRows > 0) {
    const on = qKey.map(k => `tgt.${k} = src.${k}`).join(' AND ');
    const clash = Number(await sf.scalar(
      `SELECT COUNT(*) FROM ${silverFq} tgt WHERE EXISTS (
         SELECT 1 FROM (${source}) src WHERE ${on})`, binds, { warehouse: LOAD_WH }));
    if (clash > 0) {
      const err = new Error(
        `aksPromote: ${s.name} APPEND REJECTED — ${clash} row(s) in ${silverFq} already carry a ` +
        `key (${s.key.join(', ')}) present in this file. Append only adds rows it cannot ` +
        `collide with; use Replace to overwrite them, or Truncate to start from empty. ` +
        `${silverFq} was NOT modified.`);
      err.report = { ...report,
        assertions: [{ name: 'append_collision', ok: false, detail: `${clash} existing row(s)` }] };
      throw err;
    }
  }

  /* Truncate-then-load, chosen per upload. Kept OUTSIDE the switch so the
     table still applies its own mode to the incoming rows afterwards — into an
     empty table MERGE and REPLACE_SCOPE both reduce to a plain insert, so the
     result is "only this file", which is what the picker promises. */
  if (truncateFirst) {
    // Bronze is deliberately NOT touched: it is the append-only landing zone and
    // the loadId-less re-promote reads "latest row per key" from it, so after a
    // Truncate that escape hatch still rebuilds the older keys — exactly as it
    // already does after a REPLACE_ALL. Truncate empties the CONFORMED table.
    report.rowsBeforeTruncate = Number(await sf.scalar(
      `SELECT COUNT(*) FROM ${silverFq}`, {}, { warehouse: LOAD_WH }));
    await sf.query(`DELETE FROM ${silverFq}`, {}, { warehouse: LOAD_WH });
  }

  // ── Apply ──
  switch (mode) {
    case MODE.REPLACE_ALL:
      await sf.batch([
        { sql: `DELETE FROM ${silverFq}` },
        { sql: `INSERT INTO ${silverFq} (${qCols.join(', ')}) ${source}`, params: binds },
      ], { warehouse: LOAD_WH });
      break;

    case MODE.REPLACE_SCOPE: {
      const scopeCols = (s.scopeCols || []).map(c => c.toUpperCase());
      if (!scopeCols.length) {
        throw new Error(`aksPromote: ${s.name} is REPLACE_SCOPE but declares no scopeCols`);
      }
      // Scope comes from the DATA being promoted, not from the caller's word for
      // it. If a file covers two FYs, both are replaced — which is what the
      // MSSQL "replace by FY" upload already does.
      const scopeVals = await sf.query(
        `SELECT DISTINCT ${scopeCols.map(sf.q).join(', ')} FROM (${source})`, binds, { warehouse: LOAD_WH });
      if (!scopeVals.length) {
        report.assertions.push({ name: 'scope', ok: true, detail: 'no source rows; nothing replaced' });
        break;
      }
      const stmts = [];
      for (const sv of scopeVals) {
        const conds = scopeCols.map((c, i) => `${sf.q(c)} = @s${i}`);
        const p = {};
        scopeCols.forEach((c, i) => { p[`s${i}`] = sv[c]; });
        stmts.push({ sql: `DELETE FROM ${silverFq} WHERE ${conds.join(' AND ')}`, params: p });
      }
      stmts.push({ sql: `INSERT INTO ${silverFq} (${qCols.join(', ')}) ${source}`, params: binds });
      await sf.batch(stmts, { warehouse: LOAD_WH });
      report.replacedScopes = scopeVals.length;
      break;
    }

    case MODE.MERGE: {
      const keyCols = s.key.map(c => c.toUpperCase());
      /* UPDATE only the columns the source actually carried (see loadedCols at
         the top). The INSERT branch below is deliberately NOT narrowed: a row
         that does not exist yet has no value to preserve, so NULL for an
         unsupplied column is the right answer there and today's behaviour. */
      const updCols = cols.filter(c => !keyCols.includes(c) && (!loadedSet || loadedSet.has(c)));
      const setCols = updCols.map(sf.q);
      report.updatedColumns = updCols.length;
      report.preservedColumns = loadedSet
        ? cols.filter(c => !keyCols.includes(c) && !loadedSet.has(c))
        : [];
      const qKeyCols = keyCols.map(sf.q);
      // De-duplicate the source on the key first: Snowflake's MERGE errors on a
      // duplicated join key ("nondeterministic results"), and a source file with
      // the same key twice is a real thing users do. Last row wins, matching how
      // a row-by-row MSSQL MERGE would end up.
      // The freshness stamp rides through the de-dup wrapper as an extra
      // projected column, so it is written on BOTH branches: the UPDATE (where
      // the DDL default never fires) and the INSERT (where it would, but with
      // session-zone wall time instead of the load's IST LOAD_TS).
      const projCols = stampIt ? [...qCols, STAMP_ALIAS] : qCols;
      const deduped = `
        SELECT ${projCols.join(', ')} FROM (
          SELECT ${projCols.join(', ')},
                 ROW_NUMBER() OVER (PARTITION BY ${qKeyCols.join(', ')}
                                    ORDER BY 1) AS _RN
          FROM (${source})
        ) WHERE _RN = 1`;
      const setList = [
        ...setCols.map(c => `tgt.${c} = s.${c}`),
        ...(stampIt ? [`tgt.${sf.q(STAMP)} = s.${STAMP_ALIAS}`] : []),
      ];
      const insCols = stampIt ? [...qCols, sf.q(STAMP)] : qCols;
      const insVals = stampIt ? [...qCols.map(c => `s.${c}`), `s.${STAMP_ALIAS}`]
                              : qCols.map(c => `s.${c}`);
      await sf.query(`
        MERGE INTO ${silverFq} tgt
        USING (${deduped}) s
          ON ${qKeyCols.map(k => `tgt.${k} = s.${k}`).join(' AND ')}
        WHEN MATCHED THEN UPDATE SET ${setList.join(', ') || `tgt.${qKeyCols[0]} = s.${qKeyCols[0]}`}
        WHEN NOT MATCHED THEN INSERT (${insCols.join(', ')}) VALUES (${insVals.join(', ')})`,
        binds, { warehouse: LOAD_WH });
      break;
    }

    case MODE.APPEND:
      await sf.query(`INSERT INTO ${silverFq} (${qCols.join(', ')}) ${source}`, binds, { warehouse: LOAD_WH });
      break;

    default:
      throw new Error(`aksPromote: unknown mode ${mode} for ${s.name}`);
  }

  report.silverRowsAfter = Number(await sf.scalar(
    `SELECT COUNT(*) FROM ${silverFq}`, {}, { warehouse: LOAD_WH }));

  // ── Assertions (rule 5) ──
  if (!skipAssert) {
    report.assertions.push(...await assertQuality(s, silverFq, report,
      new Set([...isText.entries()].filter(([, t]) => t).map(([c]) => c))));
    const failed = report.assertions.filter(a => !a.ok);
    if (failed.length) {
      const err = new Error(
        `aksPromote: ${s.name} promoted but FAILED data-quality assertions — ` +
        failed.map(f => `${f.name}: ${f.detail}`).join('; ') +
        `. Snowflake does not enforce UNIQUE, so this assertion IS the constraint. ` +
        `Treat this as a FAILED upload, not a warning.`);
      err.report = report;
      throw err;
    }
  }

  report.ms = Date.now() - started;
  return report;
}

/**
 * Uniqueness + sanity assertions.
 * Uniqueness is the important one: the MSSQL schema has filtered UNIQUE indexes
 * (UQ_MPR_SESSION_KEY, UQ_WPR_SESSION_KEY) that exist BECAUSE duplicate plan
 * rows were a real, shipped bug. Snowflake declares constraints but does not
 * enforce them, so that protection has to live here.
 */
async function assertQuality(s, silverFq, report, textCols, scope = null) {
  const out  = [];
  const keys = s.key.map(c => c.toUpperCase());
  const qk   = keys.map(sf.q);
  /* OPTIONAL SCOPE: a caller that has just written ONE slice of a big table (one
     SESSION_ID of the 112M-row day-wise plan) may pass { where, params } to check
     that slice instead of the whole table. Only valid when the scope column is part
     of the key, so no duplicate can span the slice boundary; every other slice was
     asserted when it was written. Without a scope nothing changes. */
  const W  = scope && scope.where ? `(${scope.where})` : null;
  const P  = (scope && scope.params) || {};
  const onlyW = W ? `WHERE ${W}` : '';
  const andW  = W ? `AND ${W}` : '';

  const dupRows = await sf.query(`
    SELECT ${qk.join(', ')}, COUNT(*) AS N
    FROM ${silverFq}
    ${onlyW}
    GROUP BY ${qk.join(', ')}
    HAVING COUNT(*) > 1
    ORDER BY N DESC
    LIMIT 5`, P, { warehouse: LOAD_WH });
  out.push(dupRows.length
    ? { name: 'unique_key', ok: false,
        detail: `${dupRows.length}+ duplicate key group(s) on (${keys.join(', ')}), worst N=${dupRows[0].N}: ` +
                JSON.stringify(dupRows[0]) }
    : { name: 'unique_key', ok: true, detail: `(${keys.join(', ')}) is unique` });

  for (const k of keys) {
    const n = Number(await sf.scalar(
      `SELECT COUNT(*) FROM ${silverFq} WHERE ${sf.q(k)} IS NULL ${andW}`, P, { warehouse: LOAD_WH }));
    out.push(n > 0
      ? { name: `key_not_null:${k}`, ok: false, detail: `${n} row(s) have NULL ${k}` }
      : { name: `key_not_null:${k}`, ok: true, detail: 'no NULL key values' });
  }

  // Padded values must not survive the promote. This is the trap that once
  // duplicated every plan row via an FY loaded as ' 2026-27 '.
  // Only text columns: TRIM on a DATE/NUMBER would cast it and the comparison
  // would be meaningless (or would fail outright).
  const textKeys = (s.trim || s.key).map(c => c.toUpperCase())
    .filter(c => (textCols || new Set()).has(c));
  for (const k of textKeys) {
    const n = Number(await sf.scalar(
      `SELECT COUNT(*) FROM ${silverFq} WHERE ${sf.q(k)} <> TRIM(${sf.q(k)}) ${andW}`, P, { warehouse: LOAD_WH }));
    out.push(n > 0
      ? { name: `trimmed:${k}`, ok: false, detail: `${n} row(s) still have leading/trailing spaces in ${k}` }
      : { name: `trimmed:${k}`, ok: true, detail: 'no padded values' });
  }

  const v = s.verify || {};
  if (v.minRows != null) {
    out.push(report.silverRowsAfter >= v.minRows
      ? { name: 'min_rows', ok: true, detail: `${report.silverRowsAfter} >= ${v.minRows}` }
      : { name: 'min_rows', ok: false,
          detail: `only ${report.silverRowsAfter} row(s) in Silver, expected at least ${v.minRows}` });
  }
  for (const [col, pct] of Object.entries(v.maxNullPct || {})) {
    const got = Number(await sf.scalar(`
      SELECT IFF(COUNT(*) = 0, 0,
                 100.0 * SUM(IFF(${sf.q(col)} IS NULL, 1, 0)) / COUNT(*))
      FROM ${silverFq} ${onlyW}`, P, { warehouse: LOAD_WH }));
    out.push(got <= pct
      ? { name: `max_null_pct:${col}`, ok: true, detail: `${got.toFixed(2)}% <= ${pct}%` }
      : { name: `max_null_pct:${col}`, ok: false,
          detail: `${got.toFixed(2)}% of rows have NULL ${col}, limit is ${pct}%` });
  }
  return out;
}

/**
 * Re-run a promote from whatever is already in Bronze, WITHOUT a re-upload.
 * This is the escape hatch that turns "a transform bug was found in week 3 of
 * production" from re-collecting 40 files into one command.
 */
async function repromote(logicalName, scope = {}, by = null) {
  return promote(logicalName, { scope, by, loadId: null });
}

/** Promote several tables in dependency order (masters before facts). */
async function promoteMany(names, options = {}) {
  const reports = [];
  for (const n of names) reports.push(await promote(n, options));
  return reports;
}

module.exports = { MODE, REGISTRY, spec, listTables, promote, repromote, promoteMany, assertQuality };
