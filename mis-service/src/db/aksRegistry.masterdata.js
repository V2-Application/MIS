'use strict';
/* ============================================================================
   aksRegistry.masterdata.js — AKASH SIR MODULE : Master Data additions
   ----------------------------------------------------------------------------
   Merged into aksPromote.REGISTRY by the per-module loader at the bottom of
   aksPromote.js. A satellite file rather than a new literal inside
   aksPromote.js, which is the documented extension point ("create
   ./aksRegistry.<module>.js ... and list it below", aksPromote.js:575-577).

   Holds only tables added AFTER the original P1 sweep. The fifteen P1 masters
   stay in aksPromote.js's own REGISTRY and are NOT restated here — the loader
   treats a redefinition as a hard error precisely so a table's merge mode can
   never be changed by accident.
   ============================================================================ */

// Local copy of the mode string. This file is require()d BY aksPromote, so
// importing it back would be a require cycle — same reasoning as
// aksRegistry.saleplan.js.
const MERGE = 'MERGE';

module.exports = {
  /* ── LYSP_MASTER_PLANNING ────────────────────────────────────────────────
     The store x day planning calendar that carries, per store and calendar
     date, the LY "same period" date (LYS_DATE) and the LY "same month" date
     ("LYSM DATE"). It is the calendar spine of the month-wise reference-data
     procedure: DataV2's USP_AUTO_DISP_PLAN_REF_MONTH_WISE reads
     LYSP_MASTER_PLANNING (NOT stg_st_calendar) in all six of its blocks.

     MODE: MERGE on (ST_CD, CAL_DATE).

     HOW THAT WAS ESTABLISHED — and why there is no file:line citation.
     Every other entry in this registry cites the live handler whose behaviour
     its mode reproduces. THIS TABLE HAS NO LIVE HANDLER. Verified 2026-08-12
     by ripgrep for /LYSP_MASTER|LYSP_MASTER_PLANNING|lysp-master/ across the
     whole repository: the only hit is db-scripts/250_aks_ref_data_procs.sql,
     the script that introduced it. There is no uploader in upload.js, no sync
     in any *Sync.js, and no frontend page. DataV2 is populated by hand.
     Citing a file:line here would be a fabrication, so the mode is justified
     from the data instead:

       * (ST_CD, CAL_DATE) is the natural key and is UNIQUE in the source.
         MEASURED on DataV2.dbo.LYSP_MASTER_PLANNING 2026-08-12:
             COUNT(*) = 537,100
             COUNT(DISTINCT ST_CD|CAL_DATE) = 537,100
         Zero duplicate groups, so the assertion this mode installs will hold.

       * MERGE, not REPLACE_SCOPE(FY), because a partial file — one store, or
         one corrected month — must not delete the rest of the fiscal year.
         This is the same failure REPLACE_SCOPE caused on eight other tables in
         the 2026-08-12 audit (see the FIXED notes in aksPromote.js), and the
         table has no loader whose semantics would justify the wider blast
         radius.

       * REPLACE_ALL is wrong for the same reason and additionally because the
         source holds three fiscal years (2024-25: 58,950 / 2025-26: 239,075 /
         2026-27: 239,075) that are loaded independently.

     NOTE THE COLUMN NAMED "LYSM DATE" — with a space. It is real in DataV2 and
     is preserved in both AKS layers: Silver conforms VALUES, never column
     NAMES (build-status lesson 2). It is NOT listed in `upper` below because
     it is a DATE, and TRIM/UPPER on a date casts it to text and back
     (lesson 6); aksPromote filters by DATA_TYPE, but keeping it out of the
     list documents the intent.
     -------------------------------------------------------------------- */
  LYSP_MASTER_PLANNING: {
    bronze: 'BRZ_LYSP_MASTER_PLANNING',
    silver: 'SLV_LYSP_MASTER_PLANNING',
    key: ['ST_CD', 'CAL_DATE'],
    scopeCols: ['FY'],
    mode: MERGE,
    upper: ['ST_CD'],
    note: 'Calendar spine for SP_AKS_MTH_REF_LOAD (db-script 250). MERGE on '
        + '(ST_CD, CAL_DATE), verified UNIQUE on 537,100 live DataV2 rows '
        + '(537,100 distinct pairs) 2026-08-12. NO file:line citation is '
        + 'possible: this table has no uploader, sync or page anywhere in the '
        + 'repo — confirmed by ripgrep 2026-08-12 — so the mode is justified '
        + 'from the key and from the partial-file blast radius, not from an '
        + 'original handler. scopeCols FY is kept for the masterData.js '
        + 'mode=replace column clear and for aks_load_dbo.js FY-filtered '
        + 'backfills, exactly as STORE_RXL keeps its own.',
  },
};
