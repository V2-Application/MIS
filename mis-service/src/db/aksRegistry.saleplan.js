'use strict';
/* ============================================================================
   aksRegistry.saleplan.js — AKASH SIR MODULE : Sale Plan table registry (P2)
   ----------------------------------------------------------------------------
   Merged into aksPromote.REGISTRY by the per-module loader at the bottom of
   aksPromote.js. Adding a table here is what makes it visible to
   GET /api/aks-upload/promote/registry and GET /promote/:table/spec.

   WHY EVERY ENTRY IS MODE.DERIVED — READ THIS BEFORE CHANGING ONE
   The Master Data tables (P1) arrive as FILES: upload -> AKS_BRONZE -> promote
   -> AKS_SILVER. Not one Sale Plan table works that way. There is no file and
   no raw landing: every one of them is written by the compute engine or typed
   into a config screen (plan sheet 07 §7 class 4, sheet 06 "Bulk insert from
   compute" / "UI-managed"). Giving them a BRZ_* ancestor purely to satisfy the
   promote path would mean writing an 8-million-row, 99-column table TWICE per
   save to feed a promote that has nothing to conform.

   MODE.DERIVED says exactly that, and the framework already understands it:
     * aksPromote.promote()  refuses with "rebuilt from its parent, not
       promoted from Bronze" — the truthful error, not a crash on a NULL table.
     * GET /schema-check     reports SKIPPED instead of failing the whole
       medallion check looking for BRZ_MONTH_PLAN_RESULT.

   SO WHAT ENFORCES UNIQUENESS?
   `key` is still mandatory here, and it is still the constraint. Snowflake
   accepts UNIQUE and does not enforce it, so MONTH_PLAN_RESULT's filtered
   unique index UQ_MPR_SESSION_KEY (SESSION_ID, FY_MONTH, ST_CD, MAJ_CAT) —
   which exists because duplicate plan rows were a real shipped bug — is
   re-created as an ASSERTION. routes/akash/salePlan.js calls the SHARED
   aksPromote.assertQuality() with the spec below after every bulk write, so
   there is exactly one implementation of "is this key unique", used by both
   the P1 promote path and the P2 compute path.

   Every key below was read from sys.indexes / INFORMATION_SCHEMA on
   DEMANFORCASTING and then VERIFIED against live data (0 duplicate groups over
   8.07M MONTH_PLAN_RESULT rows, 3.35M MONTH_PLAN_DAY_WISE rows, 2.90M
   ET_SALE_AGG rows). None of it was taken from the plan document — see lesson 1.

   EXTRA FIELDS THIS MODULE ADDS (ignored by aksPromote, used by salePlan.js)
     layer   'GOLD' | 'SILVER' | 'OPS'  — which schema the table lives in
     table   physical Snowflake table name in that schema
     source  the dbo.* object it mirrors
     cluster clustering key, or absent
   `silver` is set ONLY for the tables that really do live in AKS_SILVER, so
   /promote/registry keeps telling the truth about where a table is.
   ============================================================================ */

// Local copy of the mode string rather than requiring aksPromote — this file is
// require()d BY aksPromote, so importing it back would be a cycle.
const DERIVED = 'DERIVED';

module.exports = {
  /* ── GOLD: plan serving tables (plan sheet 06) ─────────────────────────────
     Written by the commit step as DELETE-by-session + bulk insert. Read by the
     Saved / Report / Explorer pages and by the Day Wise Plan generator.
     ---------------------------------------------------------------------- */
  MONTH_PLAN_RESULT: {
    bronze: null, silver: null, mode: DERIVED,
    layer: 'GOLD', table: 'GLD_MONTH_PLAN_RESULT', source: 'MONTH_PLAN_RESULT',
    key: ['SESSION_ID', 'FY_MONTH', 'ST_CD', 'MAJ_CAT'],
    upper: ['ST_CD', 'MAJ_CAT'],
    cluster: ['SESSION_ID'],
    note: 'Mirrors the filtered unique index UQ_MPR_SESSION_KEY. FY is NOT in the '
        + 'key: the index does not include it and no session has ever spanned two '
        + 'FYs (verified: 0 of 8.07M rows). The source column is FY, not FY_YEAR — '
        + 'the Sale Plan tables and the Master Data reference tables disagree on '
        + 'that name and both are preserved as-is. Identity column ID is dropped; '
        + 'the grid still receives an ID via ROW_NUMBER() at read time because the '
        + 'frontend uses it only as a React key.',
  },
  WEEK_PLAN_RESULT: {
    bronze: null, silver: null, mode: DERIVED,
    layer: 'GOLD', table: 'GLD_WEEK_PLAN_RESULT', source: 'WEEK_PLAN_RESULT',
    key: ['SESSION_ID', 'FY_WEEK', 'ST_CD', 'MAJ_CAT'],
    upper: ['ST_CD', 'MAJ_CAT'],
    cluster: ['SESSION_ID'],
    note: 'Weekly twin of MONTH_PLAN_RESULT; mirrors UQ_WPR_SESSION_KEY. '
        + 'Identity column ID dropped.',
  },
  MONTH_PLAN_DAY_WISE: {
    bronze: null, silver: null, mode: DERIVED,
    layer: 'GOLD', table: 'GLD_MONTH_PLAN_DAY_WISE', source: 'MONTH_PLAN_DAY_WISE',
    key: ['SESSION_ID', 'FY_MONTH', 'ST_CD', 'MAJ_CAT', 'CAL_DATE'],
    upper: ['ST_CD', 'MAJ_CAT'],
    cluster: ['SESSION_ID'],
    note: 'MSSQL has only a NON-unique index here (IX_MPDW_SESSION, without '
        + 'CAL_DATE). CAL_DATE is added because the grain IS the day — without it '
        + 'the assertion would fire on every correct row. Verified unique over '
        + '3.35M live rows. Keeps the MONTHLY source column names '
        + '(WITH_STR_FINAL_V etc.), not DAY_*.',
  },

  MONTH_PLAN_DAY_WISE_LIVE: {
    bronze: null, silver: null, mode: DERIVED,
    layer: 'GOLD', table: 'GLD_MONTH_PLAN_DAY_WISE_LIVE', source: null,
    key: ['FY', 'FY_MONTH', 'ST_CD', 'MAJ_CAT', 'CAL_DATE'],
    upper: ['ST_CD', 'MAJ_CAT'],
    cluster: ['FY', 'FY_MONTH'],
    note: 'The APPROVED day-wise plan, one copy per month (db-scripts/486). '
        + 'Copied out of GLD_MONTH_PLAN_DAY_WISE for the session MONTH_PLAN_APPROVAL '
        + 'names: on approve, and on a Generate of an approved session. Same month '
        + 'again REPLACES its rows; un-approving deletes them. Keyed WITHOUT '
        + 'SESSION_ID because a month has exactly one approved plan. Day Wise Plan '
        + 'Live reads only this (?src=live).',
  },

  /* MIRROR-ONLY, and not a mirror of anything: there is no dbo.MONTH_PLAN_WEEK_WISE
     to port. It is the DAY-WISE plan summed to fiscal weeks (db-scripts/390), so
     `source` names the table it is derived FROM rather than a SQL Server twin —
     schema-check reads `layer`/`table`/`key` and never dereferences `source`. */
  MONTH_PLAN_WEEK_WISE: {
    bronze: null, silver: null, mode: DERIVED,
    layer: 'GOLD', table: 'GLD_MONTH_PLAN_WEEK_WISE', source: 'MONTH_PLAN_DAY_WISE',
    key: ['SESSION_ID', 'FY', 'FY_WEEK', 'ST_CD', 'MAJ_CAT'],
    upper: ['ST_CD', 'MAJ_CAT'],
    cluster: ['SESSION_ID'],
    note: 'The day-wise plan rolled up to fiscal weeks, keeping its SESSION_ID so '
        + 'a week row leads back to the days behind it. FY is IN the key because '
        + 'the two fiscal years share week numbers. A week at a session boundary '
        + 'is stored partial with DAYS_IN_WEEK — summing the parts across sessions '
        + 'is what completes it, which is also why a whole-week-only grain was '
        + 'rejected. NOT GLD_WEEK_PLAN_RESULT: that is the weekly ENGINE\'s own '
        + 'output from weekly reference data, computed differently.',
  },

  /* ── SILVER: staging + configuration + KPI ─────────────────────────────────
     Staging is ephemeral (2h TTL); the config tables are typed in the UI; the
     KPI tables are rebuilt on demand from the reference data.
     ---------------------------------------------------------------------- */
  MONTH_PLAN_RESULT_STAGE: {
    bronze: null, silver: 'SLV_MONTH_PLAN_RESULT_STAGE', mode: DERIVED,
    layer: 'SILVER', table: 'SLV_MONTH_PLAN_RESULT_STAGE', source: 'MONTH_PLAN_RESULT_STAGE',
    key: ['STAGE_ID', 'FY_MONTH', 'ST_CD', 'MAJ_CAT'],
    upper: ['ST_CD', 'MAJ_CAT'],
    note: 'Key is PK_MPRS verbatim — note it does NOT include FY, and no stage '
        + 'has ever spanned two FYs. Named SLV_MONTH_PLAN_RESULT_STAGE, not the '
        + "plan's SLV_MONTH_PLAN_STAGE: the generator derives Silver names from "
        + 'the source object, and an invented shorter name is one more thing that '
        + 'can drift. Rows older than 2h are swept (the MSSQL boot-time cleanup).',
  },
  WEEK_PLAN_RESULT_STAGE: {
    bronze: null, silver: 'SLV_WEEK_PLAN_RESULT_STAGE', mode: DERIVED,
    layer: 'SILVER', table: 'SLV_WEEK_PLAN_RESULT_STAGE', source: 'WEEK_PLAN_RESULT_STAGE',
    key: ['STAGE_ID', 'FY_WEEK', 'ST_CD', 'MAJ_CAT'],
    upper: ['ST_CD', 'MAJ_CAT'],
    note: 'MSSQL has only the non-unique IX_WPRS_STAGE_FY; keyed to match its '
        + 'monthly sibling and verified unique over 300K live rows. Identity ID dropped.',
  },
  MONTH_PLAN_REF_CONFIG: {
    bronze: null, silver: 'SLV_MONTH_PLAN_REF_CONFIG', mode: DERIVED,
    layer: 'SILVER', table: 'SLV_MONTH_PLAN_REF_CONFIG', source: 'MONTH_PLAN_REF_CONFIG',
    key: ['FY', 'FY_MONTH'],
    note: 'FY_MONTH here is the FISCAL ordinal (Apr=1). The reference data table '
        + 'AUTO_DISP_PLAN_MONTH_WISE_REF_DATA uses the same column name for the '
        + 'CALENDAR month. Do not "fix" either — the conversion lives in the compute.',
  },
  MONTH_PLAN_REF_PERIOD: {
    bronze: null, silver: 'SLV_MONTH_PLAN_REF_PERIOD', mode: DERIVED,
    layer: 'SILVER', table: 'SLV_MONTH_PLAN_REF_PERIOD', source: 'MONTH_PLAN_REF_PERIOD',
    key: ['NAME'],
    trim: ['NAME'],
    note: 'Keyed on NAME (UQ_MONTH_PLAN_REF_PERIOD_NAME), NOT on the identity ID. '
        + 'The API already addresses these by name on write; DELETE takes the id, '
        + 'so an app-assigned ID column is kept (see 212 header).',
  },
  WEEK_PLAN_REF_CONFIG: {
    bronze: null, silver: 'SLV_WEEK_PLAN_REF_CONFIG', mode: DERIVED,
    layer: 'SILVER', table: 'SLV_WEEK_PLAN_REF_CONFIG', source: 'WEEK_PLAN_REF_CONFIG',
    key: ['FY', 'FY_WEEK'],
    note: 'FY_WEEK is already fiscal-relative — no ordinal conversion, unlike the '
        + 'monthly table. Flags are RXL_GR / LYSP / LW here but MIN_RXL_GR / '
        + 'MIN_LYSP / LW in MONTH_PLAN_REF_CONFIG. Different names, same idea.',
  },
  WEEK_PLAN_REF_PERIOD: {
    bronze: null, silver: 'SLV_WEEK_PLAN_REF_PERIOD', mode: DERIVED,
    layer: 'SILVER', table: 'SLV_WEEK_PLAN_REF_PERIOD', source: 'WEEK_PLAN_REF_PERIOD',
    key: ['NAME'],
    trim: ['NAME'],
    note: 'Weekly twin of MONTH_PLAN_REF_PERIOD — keyed on NAME, not on the identity ID. '
        + 'DERIVED CONFIRMED 2026-08-12: typed in the UI (plan sheet 07 §7 class 4), no '
        + 'file and no Bronze ancestor.',
  },
  SALE_PLAN_ALGO_PARAMS: {
    bronze: null, silver: 'SLV_SALE_PLAN_ALGO_PARAMS', mode: DERIVED,
    layer: 'SILVER', table: 'SLV_SALE_PLAN_ALGO_PARAMS', source: 'SALE_PLAN_ALGO_PARAMS',
    key: ['UPDATED_AT'],
    note: 'PARAMS_JSON stays VARCHAR(16777216), NOT VARIANT — this table is '
        + 'generated into 211 from the catalogue, and only the hand-written 212 '
        + 'tables got the sheet-06 JSON->VARIANT treatment. salePlan.js therefore '
        + 'reads/writes it as text; TO_JSON() on it is a compile error. '
        + 'Single-row table. Its only MSSQL key is the identity ID, which is not '
        + 'migrated, so the uniqueness assertion is expressed on UPDATED_AT. The '
        + 'REAL invariant — at most one row — is asserted separately by the '
        + 'algo-params writer, which does DELETE+INSERT rather than the MSSQL '
        + 'UPDATE WHERE ID = MIN(ID). Documented deviation: the Snowflake table '
        + 'never accumulates superseded parameter rows.',
  },
  SALE_PLAN_CONFIG: {
    bronze: null, silver: 'SLV_SALE_PLAN_CONFIG', mode: DERIVED,
    layer: 'SILVER', table: 'SLV_SALE_PLAN_CONFIG', source: 'SALE_PLAN_CONFIG',
    key: ['CONFIG_NAME', 'CREATED_AT'],
    trim: ['CONFIG_NAME'],
    note: 'Read-only in the mirrored scope (only GET /configs touches it); no '
        + 'endpoint writes it. Identity ID dropped, so /configs orders by '
        + 'CREATED_AT DESC instead of ID DESC and synthesises ID with ROW_NUMBER() '
        + 'to keep the response shape identical.',
  },
  REFERENCE_SEASON_CONFIG: {
    bronze: null, silver: 'SLV_REFERENCE_SEASON_CONFIG', mode: DERIVED,
    layer: 'SILVER', table: 'SLV_REFERENCE_SEASON_CONFIG', source: 'REFERENCE_SEASON_CONFIG',
    key: ['FY', 'FY_MONTH', 'REF_TYPE', 'SSN'],
    upper: ['REF_TYPE', 'SSN'],
    note: 'Only TICKED cells are stored — an absent row means unticked, so a '
        + 'minRows assertion would be wrong here.',
  },
  STORE_MAJCAT_KPI: {
    bronze: null, silver: 'SLV_STORE_MAJCAT_KPI', mode: DERIVED,
    layer: 'SILVER', table: 'SLV_STORE_MAJCAT_KPI', source: 'STORE_MAJCAT_KPI',
    key: ['ST_CD', 'MAJ_CAT'],
    upper: ['ST_CD', 'MAJ_CAT'],
    note: 'DERIVED CONFIRMED 2026-08-12: rebuilt on demand from the reference data by the '
        + 'KPI build route (routes/saleplan.js sp_RefreshStoreMajcatKpi path), never '
        + 'uploaded — there is no BRZ_ ancestor and no file. `key` is here only so the '
        + 'shared aksPromote.assertQuality() can be called after the bulk write.',
  },
  WEEK_DISPLAY_KPI_DATA: {
    bronze: null, silver: 'SLV_WEEK_DISPLAY_KPI_DATA', mode: DERIVED,
    layer: 'SILVER', table: 'SLV_WEEK_DISPLAY_KPI_DATA', source: 'WEEK_DISPLAY_KPI_DATA',
    key: ['B_FY_YEAR', 'B_FY_WEEK', 'ST_CD', 'MAJ_CAT', 'KPI'],
    upper: ['ST_CD', 'MAJ_CAT', 'KPI'],
    note: 'THIS TABLE DOES NOT EXIST IN DEMANFORCASTING. It is created on first '
        + 'use by the /week-display-kpi-build route (an inline CREATE TABLE IF '
        + 'NULL), so the catalogue has nothing to generate from and its DDL is '
        + 'hand-written in 212 from db-scripts/41_week_display_kpi.sql. Note the '
        + 'column is B_FY_YEAR here, not FY — the "B_" prefix means "the target '
        + 'week being planned". Identity ID dropped; the key above is IX_WDK_KEY.',
  },
  ET_SALE_AGG: {
    bronze: null, silver: 'SLV_ET_SALE_AGG', mode: DERIVED,
    layer: 'SILVER', table: 'SLV_ET_SALE_AGG', source: 'ET_SALE_AGG',
    key: ['ST_CD', 'MAJ_CAT', 'WK_ST_DT'],
    upper: ['ST_CD', 'MAJ_CAT'],
    note: 'Plan sheet 06 places this in DataV2; it exists in DEMANFORCASTING too '
        + 'and THAT is what sp_RefreshEtSaleAgg rebuilds, so the mirror is generated '
        + 'from DEMANFORCASTING. Its only MSSQL unique index is on the identity ID; '
        + 'the natural key above is the clustered index CIX_ET_SALE_AGG_DT_ST_CAT '
        + 'reordered, verified unique over 2.90M live rows.',
  },

  /* ── AKS_OPS: audit / job tracking ─────────────────────────────────────────
     These carry an app-assigned numeric ID rather than an identity column. It
     is NOT a migrated identity: the value is computed as MAX(ID)+1 inside the
     inserting statement, the same technique AKS_OPS.MIGRATION_LOG.ATTEMPT
     already uses (db-scripts/207). It has to exist because it is a load-bearing
     HANDLE, not decoration — the Saved pages call
     DELETE /month-plan-save-log/:id and use log.ID as the React key.
     ---------------------------------------------------------------------- */
  MONTH_PLAN_SAVE_LOG: {
    bronze: null, silver: null, mode: DERIVED,
    layer: 'OPS', table: 'MONTH_PLAN_SAVE_LOG', source: 'MONTH_PLAN_SAVE_LOG',
    key: ['SESSION_ID'],
    trim: ['SESSION_ID'],
    note: 'One row per saved monthly session. ALGO_PARAMS_JSON / FILTER_JSON '
        + 'become VARIANT (plan sheet 06). Keyed on SESSION_ID, which the MSSQL '
        + 'index IX_MPSL_SESSION already treats as the real handle; the numeric ID '
        + 'is app-assigned and deliberately NOT the key.',
  },
  WEEK_PLAN_SAVE_LOG: {
    bronze: null, silver: null, mode: DERIVED,
    layer: 'OPS', table: 'WEEK_PLAN_SAVE_LOG', source: 'WEEK_PLAN_SAVE_LOG',
    key: ['SESSION_ID'],
    trim: ['SESSION_ID'],
    note: 'MSSQL enforces UQ on SESSION_ID here (UQ__WEEK_PLA__...), so this '
        + 'assertion is a like-for-like replacement of a constraint that exists today.',
  },
  MONTH_PLAN_JOB: {
    bronze: null, silver: null, mode: DERIVED,
    layer: 'OPS', table: 'PLAN_JOB', source: 'MONTH_PLAN_JOB',
    key: ['JOB_ID'],
    note: 'Named PLAN_JOB in AKS_OPS (plan sheet 06) because the same table will '
        + 'carry the weekly jobs. JOB_ID is app-assigned MAX+1, not an identity: '
        + 'the frontend polls /month-plan-job/:id with it and it is the cancel/'
        + 'delete handle. PARAMS_JSON becomes VARIANT.',
  },
  STORE_MAJCAT_KPI_LOG: {
    bronze: null, silver: null, mode: DERIVED,
    layer: 'OPS', table: 'KPI_BUILD_LOG', source: 'STORE_MAJCAT_KPI_LOG',
    key: ['RUN_ID'],
    note: 'RUN_ID is a plain BIGINT in MSSQL too (not an identity), so it carries '
        + 'over unchanged.',
  },

  /* ── Vetting Environment (db-scripts/335) ──────────────────────────────────
     MIRROR-ONLY. Both tables are new surface with NO dbo.* ancestor, so
     `source` is null rather than a name that does not exist — a wrong source
     would make the migration register claim an outstanding port forever.
     ---------------------------------------------------------------------- */
  MONTH_PLAN_VET: {
    bronze: null, silver: 'SLV_MONTH_PLAN_VET', mode: DERIVED,
    layer: 'SILVER', table: 'SLV_MONTH_PLAN_VET', source: null,
    key: ['SESSION_ID', 'FY_MONTH', 'VET_LEVEL', 'SCOPE_KEY'],
    trim: ['SESSION_ID', 'VET_LEVEL', 'SCOPE_KEY'],
    cluster: ['SESSION_ID'],
    note: 'The planner\'s month-plan overrides. Silver-only and UI-written with no '
        + 'Bronze ancestor — plan sheet 07 section 7 class 4, the same class as '
        + 'SLV_DAY_WISE_CONTRIBUTION and SLV_STATE_SSN_MANUAL_OVERRIDE, whose '
        + 'conventions it follows: an absent row means NOT VETTED, a vet that '
        + 'resolves to no change is DELETEd rather than stored as zero, and writing '
        + 'a row rebuilds nothing. Rows sit at the level the planner typed at, not '
        + 'at plan grain — store x maj-cat x month is 2.95M rows and nobody vets '
        + 'that by hand. The key is asserted, not enforced: Snowflake accepts '
        + 'UNIQUE without honouring it, so assertKey() is the constraint.',
  },
  MONTH_PLAN_VET_RULE: {
    bronze: null, silver: null, mode: DERIVED,
    layer: 'OPS', table: 'MONTH_PLAN_VET_RULE', source: null,
    key: ['RULE_CODE'],
    trim: ['RULE_CODE'],
    note: 'Thresholds for the vetting exception rules, held as DATA so a planner '
        + 'can tune a band without a deploy. The alternative is on record as a '
        + 'defect: the L6M 80% weight is a real column in one engine and a '
        + 'hardcoded literal in its W/O CAP twin, and the two drifted.',
  },
  MTF_SALE_QTY_FROM_PLAN: {
    bronze: null, silver: 'SLV_MTF_SALE_QTY_FROM_PLAN', mode: DERIVED,
    layer: 'SILVER', table: 'SLV_MTF_SALE_QTY_FROM_PLAN', source: null,
    key: ['ST_CD', 'MAJ_CAT', 'MONTH_DATE'],
    trim: ['ST_CD', 'MAJ_CAT'],
    cluster: ['MONTH_DATE'],
    note: 'The MONTHLY bridge (db-scripts/341): Month Plan -> Monthly Transfer-In. '
        + 'An OVERLAY over the uploaded SLV_MTF_SALE_QTY_LONG, never a replacement — '
        + 'SLV_MTF_SALE_QTY pivots a twelve-month window starting in JUNE and no '
        + 'single fiscal-year plan can fill it, while a NULL CM column reads as ZERO '
        + 'SALE downstream rather than as missing. Keyed WITHOUT SESSION_ID on '
        + 'purpose: a month is filled once and by one plan, so a second session '
        + 'overwriting the same month is a MERGE, not a duplicate row. SALE_QTY is '
        + 'in THOUSANDS of units.',
  },
  MONTH_PLAN_APPROVAL: {
    bronze: null, silver: null, mode: DERIVED,
    layer: 'OPS', table: 'MONTH_PLAN_APPROVAL', source: null,
    key: ['FY', 'FY_MONTH'],
    trim: ['FY', 'SESSION_ID'],
    cluster: ['FY'],
    note: 'Which saved session is the APPROVED plan for one month (db-scripts/360). '
        + 'Keyed on the MONTH, not the session: a save covers whatever months its '
        + 'run was asked for, so approving per session would either approve months '
        + 'nobody looked at or leave approved months unreachable. Re-approving a '
        + 'month from another session REPLACES the row, which is why the key must '
        + 'hold — a second row for Oct-26 would make "the plan for Oct-26" '
        + 'ambiguous and the Live page would pick one silently. Distinct from '
        + 'MONTH_PLAN_SAVE_LOG.STATUS, which is session-level review.',
  },
  MONTH_PLAN_APPROVED: {
    bronze: null, silver: null, mode: DERIVED,
    layer: 'GOLD', table: 'GLD_MONTH_PLAN_APPROVED', source: null,
    key: ['FY', 'FY_MONTH', 'ST_CD', 'MAJ_CAT'],
    upper: ['ST_CD', 'MAJ_CAT'],
    cluster: ['FY', 'FY_MONTH'],
    note: 'The APPROVED month plan as its own rows (db-scripts/413): approving a '
        + 'month copies it out of GLD_MONTH_PLAN_RESULT, re-approving the same month '
        + 'REPLACES it, un-approving deletes it. Month Plan Live reads only this. '
        + 'SESSION_ID is the session the month was approved from; the key has no '
        + 'SESSION_ID because a month has exactly one approved plan.',
  },
  MONTH_PLAN_VET_LOG: {
    bronze: null, silver: null, mode: DERIVED,
    layer: 'OPS', table: 'MONTH_PLAN_VET_LOG', source: null,
    key: ['LOG_ID'],
    cluster: ['SESSION_ID'],
    note: 'Append-only audit for the vetting workflow (db-scripts/338). Keyed on '
        + 'LOG_ID alone — it is a JOURNAL, so the same (session, month, level, '
        + 'scope) legitimately appears many times and any wider key would fail '
        + 'the assertion the first time somebody edited a cell twice. LOG_ID is '
        + 'app-assigned MAX+1, like MONTH_PLAN_SAVE_LOG.ID.',
  },
};
