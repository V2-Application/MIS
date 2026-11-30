'use strict';
/* ============================================================================
   akash/masterData.js — AKASH SIR MODULE : Master Data module (phase P1)
   ----------------------------------------------------------------------------
   Mirrors the Master Data half of planning-service/src/routes/upload.js
   (76 of its 135 endpoints), reading and writing Snowflake instead of
   SQL Server. The live upload.js is untouched.

   WHY THIS IS TABLE-DRIVEN AND upload.js IS NOT
   upload.js hand-writes each master's endpoints, which is why it is 6,513 lines
   and why its 13 masters have drifted apart (different search columns, some
   ordering by an identity column, MAJCAT vs MAJ_CAT). Here one TABLES entry
   describes a master and four shared handlers serve all of them. That is not a
   redesign of behaviour — every response shape, query parameter and file format
   is identical — it just removes the copy-paste that let them drift.

   THE UPLOAD CONTRACT (plan sheet 07 §7 class 1, §8 rules 1-6)
     parse file
       -> COPY INTO AKS_BRONZE.BRZ_*      (staged gzip CSV, explicit column list)
       -> promote to AKS_SILVER.SLV_*     (SYNCHRONOUS, same request)
       -> assert uniqueness / no NULL keys / no padded values
       -> only THEN write UPLOAD_LOG = SUCCESS and return 200

   If the promote or its assertions fail, the response is 422 and the upload log
   says FAILED. There is no state in which the user is told "uploaded" while
   Silver still holds last week's rows.

   ONE DOCUMENTED DEVIATION
   upload.js orders the product-master grid by its IDENTITY column (ORDER BY ID).
   Identity values are not reproducible in Snowflake and are deliberately not
   migrated (plan sheet 12 §4), so this orders by the business key instead. Row
   ORDER changes; row CONTENT does not. Recorded here rather than discovered
   during parity testing.
   ============================================================================ */

const express = require('express');
const multer  = require('multer');
const router  = express.Router();

const sf      = require('../../db/snowflake');
const { cancelRunningCall } = require('../../db/aksProcCancel');
const promote = require('../../db/aksPromote');
const ops     = require('../../db/aksOpsLog');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission, requireAny } = require('../../middleware/rbac');

// Memory storage, matching upload.js. 1 GB ceiling mirrors the express body
// limit already configured in src/index.js.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1024 * 1024 * 1024 } });

router.use(requireAuth);

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/* ============================================================================
   TABLE CONFIG
   ----------------------------------------------------------------------------
   slug        URL segment, identical to the live route (/store-master etc.)
   logical     aksPromote REGISTRY key — the promotion contract
   perm        RBAC permission (db-scripts/204)
   searchCols  columns the grid's `search` box matches, copied from upload.js
   orderBy     grid ordering. Business keys only: see the deviation note above.
   sheet       export sheet name + file name, copied from upload.js
   headerAlias file-header -> column renames applied at parse time
   filters     query-param -> column, matched with `=` (NOT ILIKE) because the
               live handler this mirrors uses exact equality. Only declared where
               the live route really implements it — an undeclared parameter is
               still ignored, exactly as it is today.
   values      CLOSED VOCABULARIES: { COL: [...allowed] }, checked at upload before a
               single row reaches Bronze. Comparison is case-insensitive and blank is
               always allowed (an empty cell means "not stated", which is a different
               thing from a wrong value). Declare a column here ONLY when a value
               outside the list is a TYPO rather than news -- see the note on RDC_CD
               in store-master. Every list must be MEASURED against the live table,
               because a vocabulary invented from a spec rejects real data.
   naBlank     TREAT 'NA' (and a zero DATE serial) AS AN EMPTY CELL IN TYPED COLUMNS.
               Some source workbooks
               write a literal 'NA' for "does not apply" in every column, DATE and
               NUMBER ones included, where coerce() rejects it and takes the whole
               file down with it. With this set, the tokens in NA_TOKENS become
               NULL in DATE / TIMESTAMP / NUMERIC columns only — TEXT columns keep
               the string, because there 'NA' is a real bucket someone groups by.
               SAFE BY CONSTRUCTION: it can only turn an outright 400 rejection
               into a NULL, never change a value that loads today. Declare it only
               where the sentinel is the FILE'S OWN convention (ST-MASTER.xlsx
               uses it on 377 of 795 rows), never to quieten a file with real typos
               in it — those are supposed to be rejected by name and row. It also nulls
               a 0 in a DATE / TIMESTAMP column, which is Excel's cleared-date serial
               (30-Dec-1899) and never a business value; a 0 in a NUMBER column is a
               real zero and is left alone.
   totalRows   emit the extra `total_rows` key the live /ref-data response has
   defaultLimit / maxLimit  copied per-route from upload.js
   wide        WIDE-layout uploader (one column per period, unpivoted here). See
               the big comment above buildWideRecords().
   readOnly    register ONLY the read routes (grid, /distinct, export). No POST,
               no DELETE, no template — the slug is a window onto data another
               slug owns the writing of. NO SLUG USES IT TODAY: 'mis-store-master'
               was the one, until db-scripts/353 gave the MIS module its own table
               and its own uploader. Kept because the shape is the right answer
               whenever a second module wants to READ a master it must not load.
   readView    { schema, name } the READS answer from, instead of the promotion
               spec's Silver table. Same database, so a view in another schema is
               reachable; `spec` is still resolved from `logical` because the
               column list and the sheet name come from it. Also unused today —
               same reason.
   del         DELETE route contract, copied from upload.js
   addColumn   { perm } — mounts GET/POST /:slug/columns: list the live columns,
               and ADD one to Silver + Bronze (then re-create any SELECT * view
               the new column broke). See handleAddColumn.
   sample      { rows, keyPrefix } — the Template's dummy rows when it is not
               filtered, laid over the LIVE column list; a column without a value
               in `rows` is filled from its type. A file still carrying a key that
               starts with `keyPrefix` is refused at upload.
   ============================================================================ */

/* Closed vocabularies of the STORE MASTER file — shared by the two masters that
   are loaded from it: 'store-master' (planning, AKS_SILVER.SLV_DIM_STORE) and
   'mis-store-master' (MIS, AKS_SILVER.SLV_MIS_STORE_MASTER, db-scripts/353).
   ONE literal rather than two copies, because these lists are MEASURED against
   live data (see the note where 'store-master' uses them) and a second copy is a
   second thing to re-measure — the guaranteed outcome of which is one uploader
   rejecting a file its twin accepts. */
/* a vocabulary entry may be a PATTERN { re, label } next to the plain strings: a value matching
   re is allowed, and the rejection message lists the label */
const VOCAB_WINTER = { re: /^W(>=|<=|>|<)(100|\d{1,2})(\.\d+)?%$/, label: 'W>n% / W>=n% / W<n% / W<=n% (any n 0-100)' };
const vocabStr = a => (typeof a === 'string' ? a : a.label);
const STORE_MASTER_VALUES = (() => {
  const YN = ['YES', 'NO'];
  const FESTIVALS = ['D_PUJA', 'DIWALI', 'CHHAT', 'EID', 'B_EID', 'UGADI', 'HOLI',
                     'G_PUJA', 'S_PUJA', 'P_ASTHMI', 'PONGAL', 'RAJJO', 'BIHU', 'CHAITRO'];
  const v = {
    // Store statuses first, then the SAP plant statuses the 39 non-store rows carry.
    STATUS:           ['OLD', 'NEW', 'UPC', 'ACT', 'IN-ACT', 'SEDC', 'SEST'],
    PLANT_TYPE:       ['STORE', 'NA', 'DC', 'HUB', 'OFFICE-OLD', 'OFFICE-NEW',
                       'PLANT', 'ZONAL_OFFICE'],
    BK_FLD_STATUS:    ['NRML', 'BOOK-FOLD'],
    IS_DIMAPUR_MODEL: ['Y', 'N'],
    PUJA_STAT:        ['PUJA', 'NON-PUJA'],
    /* any W <op> number % (user, 12-Nov-2026: W>50% was rejected) - the five measured groups plus a
       pattern: W>n%, W>=n%, W<n%, W<=n%, n = 0..100 (decimals allowed) */
    WINTER_GROUP:     ['W>60%', 'W>40%', 'W>30%', 'W>20%', 'W<=20%', VOCAB_WINTER],
  };
  FESTIVALS.forEach(f => { v[f] = YN; });
  return v;
})();

/* The planning store master's SAMPLE FILE — four dummy rows, one per kind of row
   the master really holds: an OLD store, a NEW store on a reference store, a UPC
   store, and a planned store with no SAP plant yet (PLANT_TYPE 'NA'). Every value
   is inside STORE_MASTER_VALUES, so the sample passes the uploader's own checks
   except for one: the keys.

   THE KEYS ARE 'DUMMY-nn' AND THE UPLOADER REFUSES THEM (`sample.keyPrefix`). The
   upload is a MERGE on ST_CD into the spine of every plan engine, so a sample
   uploaded as-is would add four fake OLD/NEW/UPC stores to VW_DIM_STORE_PLANNING
   — and with a real code in it, would overwrite that store. A prefix no real
   store uses (0 of 705 rows, checked 2026-09-24) makes "forgot to replace the
   sample rows" a 400 naming the rows instead of four phantom stores in every plan.

   A column with no entry here — any column added later from the page's
   "Add Column" button — is filled per row from its TYPE by sampleCellFor(), so the
   sample always covers the live column list without this literal being edited. */
const STORE_MASTER_SAMPLE_ROWS = (() => {
  const fest = (on) => Object.fromEntries(
    ['D_PUJA', 'DIWALI', 'CHHAT', 'EID', 'B_EID', 'UGADI', 'HOLI',
     'G_PUJA', 'S_PUJA', 'P_ASTHMI', 'PONGAL', 'RAJJO', 'BIHU', 'CHAITRO']
      .map(f => [f, on.includes(f) ? 'YES' : 'NO']));
  return [
    { ST_CD: 'DUMMY-01', ST_NM: 'DUMMY OLD STORE', CLUSTER: 'R3-01',
      RDC_CD: 'DW01', RDC_NM: 'KOL', HUB_CD: 'DB03', HUB_NM: 'PATNA',
      STATUS: 'OLD', OP_DATE: '2018-04-12', AREA: 15000, STATE: 'BIHAR',
      REF_STATE: 'BIHAR', REF_ST_CD: 'DUMMY-01', REF_ST_NM: 'DUMMY OLD STORE',
      REF_GRP_NEW: '', REF_GRP_OLD: 13, BK_FLD_STATUS: 'NRML', IS_DIMAPUR_MODEL: 'N',
      ...fest(['D_PUJA', 'DIWALI', 'CHHAT', 'HOLI']),
      WINTER_GROUP: 'W>60%', APF: 22, PUJA_STAT: 'PUJA',
      PLANT_TYPE: 'STORE' },
    { ST_CD: 'DUMMY-02', ST_NM: 'DUMMY NEW STORE', CLUSTER: 'R8-01',
      RDC_CD: 'DW01', RDC_NM: 'KOL', HUB_CD: 'DN02', HUB_NM: 'DIBRUGARH',
      STATUS: 'NEW', OP_DATE: '2025-10-17', AREA: 7940.5, STATE: 'ASSAM',
      REF_STATE: 'ASSAM', REF_ST_CD: 'DUMMY-01', REF_ST_NM: 'DUMMY OLD STORE',
      REF_GRP_NEW: 13, REF_GRP_OLD: '', BK_FLD_STATUS: 'BOOK-FOLD', IS_DIMAPUR_MODEL: 'Y',
      ...fest(['D_PUJA', 'DIWALI', 'BIHU']),
      WINTER_GROUP: 'W>40%', APF: 21, PUJA_STAT: 'PUJA',
      PLANT_TYPE: 'STORE' },
    { ST_CD: 'DUMMY-03', ST_NM: 'DUMMY UPC STORE', CLUSTER: 'R5-02',
      RDC_CD: 'DH24', RDC_NM: 'DELHI', HUB_CD: 'DH25', HUB_NM: 'LUCKNOW',
      STATUS: 'UPC', OP_DATE: '2027-06-30', AREA: 12000, STATE: 'UTTAR PRADESH',
      REF_STATE: 'UTTAR PRADESH', REF_ST_CD: 'DUMMY-01', REF_ST_NM: 'DUMMY OLD STORE',
      REF_GRP_NEW: 13, REF_GRP_OLD: '', BK_FLD_STATUS: 'NRML', IS_DIMAPUR_MODEL: 'N',
      ...fest(['DIWALI', 'HOLI', 'EID']),
      WINTER_GROUP: 'W>20%', APF: 20, PUJA_STAT: 'NON-PUJA',
      PLANT_TYPE: 'STORE' },
    { ST_CD: 'DUMMY-04', ST_NM: 'DUMMY PLANNED STORE', CLUSTER: 'R3-02',
      RDC_CD: 'DW01', RDC_NM: 'KOL', HUB_CD: 'DB05', HUB_NM: 'MUZF',
      STATUS: 'UPC', OP_DATE: '2027-10-01', AREA: 10000, STATE: 'BIHAR',
      REF_STATE: 'BIHAR', REF_ST_CD: 'DUMMY-01', REF_ST_NM: 'DUMMY OLD STORE',
      REF_GRP_NEW: 13, REF_GRP_OLD: '', BK_FLD_STATUS: 'NRML', IS_DIMAPUR_MODEL: 'N',
      ...fest(['D_PUJA', 'CHHAT']),
      WINTER_GROUP: 'W>60%', APF: 22, PUJA_STAT: 'PUJA',
      PLANT_TYPE: 'NA' },
  ];
})();

/* Closed vocabularies of the MIS STORE MASTER file — ST-MASTER.xlsx sheet 'ST',
   which is a DIFFERENT DOCUMENT from the planning master's STORE MASTER.xlsx and
   shares none of its column names. A separate literal on purpose: the note above
   STORE_MASTER_VALUES argues against a second COPY of the same lists, and these
   are not the same lists — same business meanings under different headers, in a
   workbook another team keeps. See db-scripts/377.

   MEASURED against all 795 rows of the 16-Sep-2026 workbook:

     ST_TYP   STORE 589, NA 168, HUB 24, DC 10, OFFICE-OLD 1, OFFICE-NEW 1,
              PLANT 1, ZONAL_OFFICE 1      — the same eight PLANT_TYPE carries
     ST_STAT  ACT 448, NA 167, UPC 119, IN-ACT 59, SEDC 1, SEST 1
     ZONE     NA 377, EAST 216, NORTH 202

   THREE COLUMNS DELIBERATELY LEFT OPEN:

     OLD_NEW  UPC 286, NEW 223, OLD 221, CLOSED 52, #N/A 11, SEST 1, ACT 1.
              Eleven rows carry the spreadsheet error text '#N/A', so any honest
              vocabulary either lists junk as legal or rejects the file the
              business actually has. Neither is worth doing: the column is read
              for display, the junk is visible in the grid, and blocking the load
              would leave the whole master stale over eleven cells.
     REG      R1..R17 plus NA — a new region is an ordinary business event, so a
              value outside the list would be NEWS, not a typo. Same rule that
              keeps RDC_CD out of STORE_MASTER_VALUES.
     ZONE_RETAIL / AREA / ST_PART   same reason: growth, not typos. */
const MIS_STORE_MASTER_VALUES = {
  ST_TYP:  ['STORE', 'NA', 'DC', 'HUB', 'OFFICE-OLD', 'OFFICE-NEW',
            'PLANT', 'ZONAL_OFFICE'],
  ST_STAT: ['ACT', 'IN-ACT', 'UPC', 'NA', 'SEDC', 'SEST'],
  ZONE:    ['NORTH', 'EAST', 'NA'],
};

const TABLES = {
  'store-master': {
    logical: 'ST_MASTER', perm: 'aks_md_store:view',
    searchCols: ['ST_CD', 'ST_NM', 'STATE'], orderBy: 'ST_CD',
    sheet: 'Store Master',
    /* Closed vocabularies. EVERY list here was MEASURED against all 666 live rows of
       AKS_SILVER.SLV_DIM_STORE on 2026-09-05, not copied from a spec -- see the note on
       `values` in the config key list above for why that distinction matters.

         STATUS            UPC 258, OLD 213, NEW 195, ACT 30, IN-ACT 7, SEST 1, SEDC 1
         PLANT_TYPE        STORE 515, NA 152, HUB 24, DC 10, OFFICE-NEW 1, OFFICE-OLD 1,
                           PLANT 1, ZONAL_OFFICE 1
         BK_FLD_STATUS     NRML 389, BOOK-FOLD 277        (NULL on the 39 plants)
         IS_DIMAPUR_MODEL  N 634, Y 32                    (NULL on the 39 plants)
         PUJA_STAT         PUJA 384, NON-PUJA 282         -- hyphenated; 'NON PUJA' is rejected
         WINTER_GROUP      W>60% 349, W>40% 156, W>20% 110, W>30% 29, W<=20% 22
         the 14 festival flags   YES / NO

       RE-MEASURED over 705 rows after db-script 335 added the 39 non-store plants. STATUS and
       PLANT_TYPE both WIDENED as a result: the master now legitimately holds hubs, DCs and
       offices, whose SAP status vocabulary (ACT / IN-ACT / SEDC / SEST) is not the store one.
       Leaving those out would have put the table in a state its OWN uploader refuses -- a
       re-upload of the full 705 would fail on data this table already contains. The 39 carry
       NULL for every other column here, which the blank rule already allows.

       NOT declared, deliberately: RDC_CD holds only DH24 and DW01 today, but a new RDC is
       an ordinary business event and pinning it here would reject the file that first
       carries one. A vocabulary is only closed when a NEW value would be a TYPO, never
       when it would be news. (WINTER_GRP_STAT and REGION_GRP_OLD were 100% NULL and were
       dropped from the table by db-script 405.)

       Hoisted to STORE_MASTER_VALUES above, because 'mis-store-master' loads the
       same file into its own table and must apply the same lists. */
    values: STORE_MASTER_VALUES,
    // "Add Column" on the page — see handleAddColumn. Its own action, because it
    // is DDL on the spine of every plan engine, not a data load.
    addColumn: { perm: 'aks_md_store:manage' },
    // Template = these dummy rows over the LIVE column list; DUMMY-nn keys are refused.
    sample: { rows: STORE_MASTER_SAMPLE_ROWS, keyPrefix: 'DUMMY-' },
    // Truncate. Same shape as product-master: handleDelete clears SILVER **and**
    // BRONZE, because Bronze is append-only and a later re-promote reads all of it
    // — a Silver-only delete would let every row come back on the next upload.
    del: { kind: 'all', message: 'All store master records deleted' },
  },
  'product-master': {
    logical: 'PRODUCT_MASTER', perm: 'aks_md_product:view',
    searchCols: ['MAJ_CAT', 'SEG', 'DIV'], orderBy: 'MAJ_CAT',
    sheet: 'Product Master',
    /* The two density headers have NEVER matched their Bronze columns, so both
       loaded as NULL on every upload while the page still reported success:
           file '7 FT DENSITY' -> normHeader -> 7_FT_DENSITY  vs  DENSITY_7FT
           file 'ACC DENSTIY'  -> normHeader -> ACC_DENSTIY   vs  ACC_DENSITY
       The second is a transposed-letters typo (DENSTIY), and the frontend's own
       COLUMNS_DEF advertised both spellings -- so "Download Sample CSV" handed
       out a template whose headers the loader could not read. The sample is
       fixed to the canonical names; these aliases keep every file already in
       circulation loading. Measured 2026-09-01: DENSITY_7FT and ACC_DENSITY
       were 0/493 non-null across all three loads in Bronze. */
    headerAlias: {
      '7_FT_DENSITY': 'DENSITY_7FT',
      '7FT_DENSITY':  'DENSITY_7FT',
      'DENSITY_7_FT': 'DENSITY_7FT',
      'ACC_DENSTIY':  'ACC_DENSITY',
      'ACC_DENSTY':   'ACC_DENSITY',
      'ACC_DENSITY':  'ACC_DENSITY',
    },
    // upload.js orders this grid by ID (identity). See the deviation note.
    orderByNote: 'upload.js uses ORDER BY ID (identity, not migrated) — keyed instead',
    // DELETE /api/upload/product-master TRUNCATEs the table (upload.js:400).
    del: { kind: 'all', message: 'All product master records deleted' },
  },
  /* The ARTICLE MASTER (P6 Article Planning) — AKS_SILVER.SLV_ART_MASTER.
     Grain GEN_ART x CLR, sourced from the BULK-ART sheet of the GEN_CLR_ART
     workbook (docs/ARTICLE_SALE_PLAN_TEMPLATE.md).

     Registered here rather than in a new router because this map already
     provides the grid, the .xlsb export, the header-only template and the
     multipart upload for all 16 tables; the article master needs exactly those
     and nothing table-specific. Its own router (articlePlan.js) carries only
     what this map cannot express — the two hierarchy endpoints.

     NO `del` ENTRY, deliberately: every other table here mirrors a live
     DELETE in upload.js, and this table has no SQL Server twin to mirror. A
     one-click TRUNCATE of the article catalogue is not a default worth
     inventing — the MERGE promote already handles re-loading. */
  'article-master': {
    logical: 'ART_MASTER', perm: 'aks_article:view',
    searchCols: ['GEN_ART', 'CLR', 'MAJ_CAT', 'ART_DESC'],
    orderBy: 'MAJ_CAT, GEN_ART, CLR',
    sheet: 'Article Master',
    filters: { maj_cat: 'MAJ_CAT', div: 'DIV', ssn: 'SSN', gen_art: 'GEN_ART' },
    /* SILVER ONLY, deliberately — SLV_ART_MASTER, not BRZ_ART_MASTER. Two things
       the page has to say out loud, because neither is visible from an empty grid:

         * BRONZE SURVIVES, so the next promote of ART_MASTER restores these rows.
           This is "clear the working copy", not "forget these articles".
         * SLV_ART_MASTER IS THE SPINE of Article Planning — the plan skeleton is a
           cross join of the store master against THIS table, so emptying it takes
           the export to ZERO rows, not to fewer rows. SLV_ART_LYSM_MONTH,
           SLV_ART_ACTREF and SLV_ART_STK_LADDER all filter on
           `EXISTS (... SLV_ART_MASTER ...)` and are NOT cleared here, so they keep
           history for articles the master no longer lists until rebuilt. */
    del: { kind: 'silver', message: 'SLV_ART_MASTER cleared — Bronze left intact' },
  },
  'store-floor': {
    logical: 'SPACE_PLAN_STORE_FLOOR', perm: 'aks_md_floor:view',
    searchCols: ['ST_CD', 'FL'], orderBy: 'ST_CD, FL',
    sheet: 'Store Floor',
    del: { kind: 'all', message: 'All store floor records deleted' },
  },
  /* No 'store-calendar' uploader (db-script 264). There were THREE copies of one store x day
     calendar — Store Calendar (SLV_DIM_CALENDAR), LYSP Master Planning
     (SLV_LYSP_MASTER_PLANNING) and BRONZE.STG_ST_CALENDAR — with identical 21-column
     signatures. LYSP won and is the only uploader left ('lysp-master' below): measured, it was
     the only copy whose LYS_DATE mapped sequentially, it carries all 3 fiscal years where Store
     Calendar had only 2026-27, and it covers every store in the master. The other two names are
     now VIEWS over it, so every reader keeps working unchanged. */
  'store-rxl': {
    logical: 'STORE_RXL', perm: 'aks_md_mrxl:view',
    searchCols: ['ST_CD', 'MONTH_YEAR'], orderBy: 'ST_CD, MONTH_DATE, MONTH_YEAR',
    sheet: 'Store Month RXL',
    // upload.js:1494 — Math.min(100000, …). The page's "Export Data" button asks
    // for limit=100000, so a lower cap here would silently truncate the export.
    maxLimit: 100000,
    del: { kind: 'scope', col: 'MONTH_YEAR', param: 'month', allowAll: true },
    wide: {
      period: 'month', monthStyle: 'canonical',
      idCols: ['st cd', 'st_cd', 'st nm', 'st_nm'],
      rowKeys: [{ col: 'ST_CD', from: ['ST CD', 'ST_CD'], label: 'ST_CD' }],
      periodCols: ['MONTH_YEAR', 'MONTH_DATE'],
      fields: { rxl: 'RXL_VALUE', lysp: 'LYSP_RXL' }, defaultField: 'rxl',
      measures: ['RXL_VALUE', 'LYSP_RXL'],
      skipBlankCells: true,          // upload.js:1414 — `continue` on a null cell
      modes: true,                   // append | replace | truncate are all honoured
      purgeWhere: 'RXL_VALUE IS NULL AND LYSP_RXL IS NULL',   // upload.js:1480
      counters: { rows: 'stores', periods: 'months' },
    },
  },
  'store-week-rxl': {
    logical: 'STORE_WEEK_RXL', perm: 'aks_md_wrxl:view',
    // Uploader removed 10-Nov-2026 (operator): read routes only — no POST / DELETE.
    readOnly: true,
    searchCols: ['ST_CD', 'FY_YEAR'], orderBy: 'ST_CD, FY_YEAR, FY_WEEK',
    sheet: 'Store Week RXL',
    maxLimit: 100000,
    wide: {
      period: 'week',
      idCols: ['st cd', 'st_cd', 'st nm', 'st_nm'],
      rowKeys: [{ col: 'ST_CD', from: ['ST CD', 'ST_CD'], label: 'ST_CD' }],
      periodCols: ['FY_YEAR', 'FY_WEEK'],
      fields: { rxl: 'RXL_VALUE' }, defaultField: 'rxl',
      measures: ['RXL_VALUE'],
      skipBlankCells: false,         // upload.js:1564 pushes the null through
      modes: false,                  // upload.js ignores `mode` here — MERGE only
      counters: { rows: 'stores', periods: 'weeks' },
    },
    del: { kind: 'all', message: 'All store week RXL records deleted' },
  },
  'store-month-disp': {
    logical: 'STORE_MONTH_DISP', perm: 'aks_md_mdisp:view',
    // MAJCAT, not MAJ_CAT — the source column name, preserved deliberately.
    searchCols: ['ST_CD', 'MAJCAT', 'MONTH_YEAR'], orderBy: 'ST_CD, MAJCAT, MONTH_YEAR',
    sheet: 'Store Month Display',
    maxLimit: 100000,
    del: { kind: 'scope', col: 'MONTH_YEAR', param: 'month', allowAll: true },
    wide: {
      // NOTE the different month matcher. upload.js:1755 tests only MMM-YYYY /
      // MMM/YYYY then falls back to an Excel serial; it does NOT accept the
      // 2-digit-year or space/dot forms that store-rxl's canonicalMonthCol does,
      // and it does NOT validate the month name. That divergence is real in the
      // original and is reproduced rather than tidied.
      /* 11-Nov-2026 (user): 'canonical', not 'strict'. The business file's month
         headers are Excel dates that read back as "Nov-26", which strict (MMM-YYYY
         only) rejected — "No month columns recognised" on a perfectly good file.
         canonical takes NOV-2026, NOV-26, Nov 26, real dates and Excel serials.
         ST-CD / MAJ-CAT are the file's own id headers, so they are accepted too. */
      period: 'month', monthStyle: 'canonical', sparseMonths: true,
      idCols: ['st cd', 'st_cd', 'st-cd', 'st nm', 'st_nm', 'st-nm',
               'majcat', 'maj_cat_cd', 'maj-cat', 'maj_cat', 'maj cat'],
      rowKeys: [
        { col: 'ST_CD',  from: ['ST CD', 'ST_CD', 'ST-CD'],                          label: 'ST_CD'  },
        { col: 'MAJCAT', from: ['MAJCAT', 'MAJ_CAT_CD', 'MAJ-CAT', 'MAJ_CAT', 'MAJ CAT'], label: 'MAJCAT' },
      ],
      periodCols: ['MONTH_YEAR', 'MONTH_DATE'],
      fields: { qty: 'DISP_QTY', value: 'DISP_VALUE', bgt_fix: 'BGT_DISP_FIX',
                bgt_qty: 'BGT_DISP_QTY', bgt_area: 'BGT_DISP_AREA' },
      defaultField: 'qty',
      measures: ['DISP_QTY', 'DISP_VALUE', 'BGT_DISP_FIX', 'BGT_DISP_QTY', 'BGT_DISP_AREA'],
      skipBlankCells: true,
      // upload.js reads req.body.field but NEVER req.body.mode for this table —
      // its "Replace Month" radio has no effect on the live app either.
      modes: false,
      counters: { rows: 'stores', periods: 'months' },
    },
  },
  /* Master Data > Store BGT Fix (user, 23-Nov-2026; db-scripts/566). Its OWN table,
     same wide file as Store Month Display (ST-CD, MAJ-CAT, Nov-26 ...), three
     measures, one per upload. Read by the page's /store-bgt-fix/wide + /summary
     routes below. Same permission as Store Month Display. */
  'store-bgt-fix': {
    logical: 'STORE_BGT_FIX', perm: 'aks_md_mdisp:view',
    searchCols: ['ST_CD', 'MAJ_CAT', 'MONTH_YEAR'], orderBy: 'ST_CD, MAJ_CAT, MONTH_DATE',
    sheet: 'Store BGT Fix',
    maxLimit: 100000,
    /* 24-Nov-2026: a full file (~3.66M cells) takes 1-9 minutes; held open, the
       request hit Cloudflare's 100 s limit (524) and planners retried while the
       first was still running. POST now answers { jobId } at once and the page
       polls GET /store-bgt-fix/progress/:jobId (startWideJob). */
    asyncUpload: true,
    del: { kind: 'scope', col: 'MONTH_YEAR', param: 'month', allowAll: true },
    wide: {
      period: 'month', monthStyle: 'canonical', sparseMonths: true,
      idCols: ['st cd', 'st_cd', 'st-cd', 'st nm', 'st_nm', 'st-nm',
               'majcat', 'maj_cat_cd', 'maj-cat', 'maj_cat', 'maj cat'],
      rowKeys: [
        { col: 'ST_CD',   from: ['ST CD', 'ST_CD', 'ST-CD'],                            label: 'ST_CD'   },
        { col: 'MAJ_CAT', from: ['MAJ_CAT', 'MAJ-CAT', 'MAJ CAT', 'MAJCAT', 'MAJ_CAT_CD'], label: 'MAJ_CAT' },
      ],
      periodCols: ['MONTH_YEAR', 'MONTH_DATE'],
      // st_model_fix: 24-Nov-2026, db-scripts/570
      fields: { fix: 'BGT_FIX', disp_q: 'BGT_DISP_Q', disp_v: 'BGT_DISP_V', st_model_fix: 'ST_MODEL_FIX' },
      defaultField: 'fix',
      measures: ['BGT_FIX', 'BGT_DISP_Q', 'BGT_DISP_V', 'ST_MODEL_FIX'],
      /* field 'all' = the COMPACT file (user, 24-Nov-2026): every measure in one sheet.
         Header row 1 = the month (a merged cell over its measure columns is fine),
         row 2 = the measure name under it; or one header row like 'Nov-26 FIX'.
         Names are matched without case / spaces / '-' / '_' (buildCompactRecords). */
      compact: {
        BGT_FIX:      ['FIX', 'BGTFIX', 'FIXTURE', 'BGTFIXTURE'],
        BGT_DISP_Q:   ['DISPQ', 'BGTDISPQ', 'DISPQTY', 'DISPLAYQ', 'DISPLAYQTY'],
        BGT_DISP_V:   ['DISPV', 'BGTDISPV', 'DISPVAL', 'DISPVALUE', 'DISPLAYV', 'DISPLAYVALUE'],
        ST_MODEL_FIX: ['STMODELFIX', 'STMDLFIX', 'STOREMODELFIX', 'MODELFIX', 'STMODEL', 'STMDL', 'STOREMODEL'],
      },
      skipBlankCells: true,
      modes: false,
      // UPLOAD_LOG.SHEET_NAME = the field, so /store-bgt-fix/summary can say when
      // each measure was last uploaded (the promote log only knows the table).
      logField: true,
      counters: { rows: 'stores', periods: 'months' },
    },
  },
  'store-week-disp': {
    logical: 'STORE_WEEK_DISP', perm: 'aks_md_wdisp:view',
    // Uploader removed 10-Nov-2026 (operator): read routes only — no POST / DELETE.
    readOnly: true,
    searchCols: ['ST_CD', 'MAJCAT', 'FY_YEAR'], orderBy: 'ST_CD, MAJCAT, FY_YEAR, FY_WEEK',
    sheet: 'Store Week Display',
    maxLimit: 100000,
    // The live POST answers { jobId } immediately and the page polls
    // /store-week-disp/progress/:jobId. Mirrored exactly — see the job store.
    asyncUpload: true,
    wide: {
      period: 'week',
      idCols: ['st cd', 'st_cd', 'st nm', 'st_nm', 'majcat'],
      rowKeys: [
        { col: 'ST_CD',  from: ['ST CD', 'ST_CD'], label: 'ST_CD'  },
        { col: 'MAJCAT', from: ['MAJCAT'],         label: 'MAJCAT' },
      ],
      periodCols: ['FY_YEAR', 'FY_WEEK'],
      fields: { value: 'DISP_VALUE' }, defaultField: 'value',
      measures: ['DISP_VALUE'],
      skipBlankCells: false,
      modes: false,
      counters: { rows: 'stores', periods: 'weeks' },
    },
    del: { kind: 'all', message: 'All store week display records deleted' },
  },
  'ref-data': {
    logical: 'AUTO_DISPLAY_PLAN_REF_DATA', perm: 'aks_md_wkref:view',
    searchCols: ['ST_CD', 'MAJ_CAT', 'FY_YEAR'], orderBy: 'FY_YEAR, FY_WEEK, ST_CD, MAJ_CAT',
    sheet: 'Weekly Ref Data',
    // upload.js:2917 — `parseInt(limit) || 100`, no cap, and three exact-match
    // filters. The page IS this filter panel, so these are not optional.
    defaultLimit: 100, maxLimit: 100000, totalRows: true,
    filters: { fy: 'FY_YEAR', st_cd: 'ST_CD', maj_cat: 'MAJ_CAT' },
    /* All three panel filters are MULTI-SELECT dropdowns on the page, so a list
       arrives comma-separated and becomes an IN; one value still emits the same
       `=` upload.js uses. MEASURED before allowing MAJ_CAT in here, because a
       category name with a comma would be split into two that match nothing:
       SLV_FCT_WK_REF holds 1,196 distinct MAJ_CAT and 403 distinct ST_CD, and
       NONE of either contains a comma (2026-09-09). */
    multiFilters: ['fy', 'st_cd', 'maj_cat'],
    // SCOPED to FY_YEAR rather than whole-table only. This table is reloaded one
    // FY at a time by SP_AKS_WK_REF_LOAD, so "clear what I am about to reload"
    // is the operation actually wanted; `all=true` is still there for a true
    // truncate. FY_YEAR is safe as a scope column here (unlike the promote
    // REPLACE_SCOPE this table lost) because the DELETE is the user's explicit
    // request, not a side effect of loading one week.
    del: { kind: 'scope', col: 'FY_YEAR', param: 'fy', allowAll: true, example: '2026-27' },
    /* ONE `del` KEY ONLY. A second `del: { kind: 'all' }` used to follow this
       line on all three reference tables, and in a JS object literal the LAST
       key wins — so the scope above was dead and "Delete FY 2026-27" ran the
       whole-table branch: DELETE FROM Silver AND Bronze, `fy` ignored, while
       the page toasted "Deleted N rows for FY 2026-27". Removed 2026-09-10.
       The truncate button is NOT lost with it: `allowAll: true` is what serves
       it, through the same scope branch, as ?all=true (akashApi delAll). */
  },
  'month-ref-data': {
    logical: 'AUTO_DISP_PLAN_MONTH_WISE_REF_DATA', perm: 'aks_md_mref:view',
    // Same FY scope + all=true truncate as 'ref-data'. This table is reloaded
    // one FY (and one block) at a time by SP_AKS_MTH_REF_LOAD, so "clear the FY
    // I am about to rebuild" is a step of that workflow, not an emergency.
    del: { kind: 'scope', col: 'FY_YEAR', param: 'fy', allowAll: true, example: '2026-27' },
    searchCols: ['ST_CD', 'MAJ_CAT', 'FY_YEAR'], orderBy: 'FY_YEAR, FY_MONTH, ST_CD, MAJ_CAT',
    sheet: 'Month Ref Data',
    /* No second `del` — see the note on 'ref-data' above. */
  },
  'day-ref-data': {
    logical: 'AUTO_DISP_PLAN_DAY_WISE_REF_DATA', perm: 'aks_md_dref:view',
    searchCols: ['ST_CD', 'MAJ_CAT'], orderBy: 'CAL_DATE, ST_CD, MAJ_CAT',
    sheet: 'Day Ref Data',
    // FY_YEAR is a real column here even though the page filters by date range,
    // so the same scope works. SP_AKS_DAY_REF_LOAD takes dates, not an FY, so a
    // date-scoped delete would be the closer match — but FY keeps ONE delete
    // contract across the three reference tables, and `all=true` covers the
    // "start over" case a date range would be used for anyway.
    del: { kind: 'scope', col: 'FY_YEAR', param: 'fy', allowAll: true, example: '2026-27' },
    /* No second `del` — see the note on 'ref-data' above. This table is the
       one where it mattered most: ~31M rows per FY behind that button. */
  },
  /* The store x day planning calendar carrying LYS_DATE and "LYSM DATE".
     Has no counterpart in upload.js — DataV2's copy is maintained by hand —
     so there is no live route for this one to mirror and no live behaviour it
     could contradict. It is here because SP_AKS_MTH_REF_LOAD (db-script 250)
     reads it as its calendar spine, exactly as
     USP_AUTO_DISP_PLAN_REF_MONTH_WISE reads LYSP_MASTER_PLANNING rather than
     stg_st_calendar. See aksRegistry.masterdata.js for the merge-mode
     reasoning. */
  'lysp-master': {
    logical: 'LYSP_MASTER_PLANNING', perm: 'aks_md_lysp:view',
    searchCols: ['ST_CD', 'FY', 'SSN'], orderBy: 'ST_CD, CAL_DATE',
    sheet: 'LYSP Master Planning',
    defaultLimit: 100, maxLimit: 100000, totalRows: true,
    /* THE PANEL'S FILTERS. Five exact-match columns, one DERIVED month and a
       CAL_DATE range. All of them are served HERE, because a control the
       server does not implement is a control that silently shows the whole
       table -- which is the exact failure AKS_FILTER_PARAMS in
       services/akashApi.js exists to prevent from the other end.

       SSN IS DECLARED EVEN THOUGH IT IS EMPTY. Measured 2026-09-22 over all
       546,786 live rows: SSN is NULL on every one of them, 0 distinct values.
       The column is real, the uploader accepts it and the source workbook
       carries it, so the filter is implemented here and the PAGE hides its
       dropdown while /distinct comes back empty. The day a file arrives with a
       season in it, the control appears by itself. */
    filters: {
      fy:     'FY',
      st_cd:  'ST_CD',
      ssn:    'SSN',
      cal_wk: 'CAL_YEAR_WK',
      fy_wk:  'FY_FY_WK',
    },
    /* Every panel filter is a MULTI-SELECT dropdown, so a list of values
       arrives comma-separated and becomes an IN. Safe for exactly these
       columns, and that is MEASURED rather than assumed (2026-09-22, all
       546,786 rows): FY is 'YYYY-YY', ST_CD a 4-character plant code, SSN is
       blank throughout, and BOTH week columns hold bare integers as TEXT --
       0 rows carry a 'WK-' prefix and 0 fail TRY_TO_NUMBER. None of them can
       contain a comma, which is the one thing that would turn a list into two
       values that match nothing (see the MAJ_CAT note on 'ref-data'). */
    multiFilters: ['fy', 'st_cd', 'ssn', 'cal_wk', 'fy_wk'],
    /* MONTH IS DERIVED -- this table HAS NO MONTH COLUMN, exactly as the delete
       dialog below already has to say. MONTH(CAL_DATE) is the CALENDAR month,
       so inside FY 2026-27 month 4 is April 2026 and month 3 is March 2027.
       Do not "fix" this into a fiscal offset: the delete dialog, the page's
       month picker and this filter must all mean the same thing. */
    exprFilters: {
      month: { sql: 'MONTH("CAL_DATE")', multi: true, label: 'calendar month' },
    },
    /* The date range the DELETE dialog has always had, now on the read side
       too. The grid's own header filter on CAL_DATE is a tick-list of 365
       values per fiscal year, which is not how anyone asks for "April to
       June" -- and with three fiscal years loaded it is 1,095 ticks. */
    rangeFilters: {
      date_from: { col: 'CAL_DATE', op: '>=', type: 'date' },
      date_to:   { col: 'CAL_DATE', op: '<=', type: 'date' },
    },
    /* -- THE GROUPED VIEW --------------------------------------------------
       546,786 rows of store x day is not something anyone reads a hundred at a
       time; the questions actually asked of this page are "which stores have
       which fiscal years", "how many days is each store's calendar", "does
       every week have seven days" and "is the LY mapping the same offset
       everywhere". Every one of those is a roll-up, and until now the only way
       to get one was to export 546,786 rows into Excel and pivot them.

       DIMS carry their own SQL where they are DERIVED (MONTH, CAL_YEAR,
       CAL_MONTH_NO): the table's only date is CAL_DATE, so a month dimension
       has to be computed, the same way the month FILTER above is.

       `orderSql` IS AN AGGREGATE, ALWAYS. The grouped query has a GROUP BY, so
       a bare expression that is not one of the grouping keys is not legal in
       ORDER BY. Wrapping it in MIN() is free -- the value is constant inside
       the group, because the group IS that value -- and it is what makes
       FY WEEK sort 1, 2, 3 instead of the TEXT order 1, 10, 11, and MONTH sort
       APR before AUG instead of alphabetically.

       DATE DIMS AND DATE MEASURES ARE FORMATTED IN SQL, not in the browser.
       The grouped grid prints anything non-numeric with String(v), and a DATE
       handed back by the driver stringifies to a full UTC ISO timestamp --
       which is both unreadable and, for an IST-stored calendar date, capable
       of showing the previous day. TO_CHAR settles it in the warehouse.     */
    group: {
      dims: {
        ST_CD:        { label: 'STORE' },
        FY:           { label: 'FY' },
        MONTH:        { label: 'MONTH',
                        sql: `TO_CHAR(DATE_TRUNC('month', "CAL_DATE"), 'MON-YYYY')`,
                        orderSql: `MIN(DATE_TRUNC('month', "CAL_DATE"))` },
        CAL_YEAR:     { label: 'CAL YEAR',      sql: 'YEAR("CAL_DATE")' },
        CAL_MONTH_NO: { label: 'CAL MONTH NO',  sql: 'MONTH("CAL_DATE")' },
        CAL_YEAR_WK:  { label: 'CAL YEAR WK',   orderSql: 'MIN(TRY_TO_NUMBER("CAL_YEAR_WK"))' },
        FY_FY_WK:     { label: 'FY WEEK',       orderSql: 'MIN(TRY_TO_NUMBER("FY_FY_WK"))' },
        /* KEYED WK_START, NOT FY_WK_ST_DT, AND THAT IS NOT COSMETIC. The key
           becomes the SELECT alias, and Snowflake resolves a name in ORDER BY
           to a SELECT alias BEFORE it resolves it to a column — so with the
           alias named after the column, `MIN("FY_WK_ST_DT")` silently took the
           MIN of the alias, which is the TO_CHAR text. Measured on HA10: the
           first week came back as 01-02-2026 (text order '01…' first) instead
           of 31-12-2025. Renaming the alias makes the ORDER BY name the real
           DATE column again and the weeks come back chronologically. The guard
           in mountGroupRoutes() refuses this shape at boot so it cannot come
           back by way of a helpfully "tidied" key. */
        WK_START:     { label: 'WK START',      sql: `TO_CHAR("FY_WK_ST_DT", 'DD-MM-YYYY')`,
                        orderSql: 'MIN("FY_WK_ST_DT")' },
        WK_END:       { label: 'WK END',        sql: `TO_CHAR("FY_WK_END_DT", 'DD-MM-YYYY')`,
                        orderSql: 'MIN("FY_WK_END_DT")' },
        SSN:          { label: 'SEASON' },
      },
      measures: {
        DAYS:     { label: 'DAYS',     sql: 'COUNT(*)',                   agg: 'count',
                    hint: 'DAYS - rows in the group, i.e. calendar days' },
        STORES:   { label: 'STORES',   sql: 'COUNT(DISTINCT "ST_CD")',    agg: 'countd',
                    hint: 'STORES - distinct ST_CD, counted not summed' },
        FY_WEEKS: { label: 'FY WEEKS', sql: 'COUNT(DISTINCT "FY_FY_WK")', agg: 'countd',
                    hint: 'FY WEEKS - distinct FY_FY_WK, counted not summed' },
        FIRST_DATE: { label: 'FIRST DATE', sql: `TO_CHAR(MIN("CAL_DATE"), 'DD-MM-YYYY')`, agg: 'min',
                      hint: 'FIRST DATE - earliest CAL_DATE in the group' },
        LAST_DATE:  { label: 'LAST DATE',  sql: `TO_CHAR(MAX("CAL_DATE"), 'DD-MM-YYYY')`, agg: 'max',
                      hint: 'LAST DATE - latest CAL_DATE in the group' },
        FIRST_LYS:  { label: 'FIRST LYS',  sql: `TO_CHAR(MIN("LYS_DATE"), 'DD-MM-YYYY')`, agg: 'min',
                      hint: 'FIRST LYS - earliest LYS_DATE in the group' },
        LAST_LYS:   { label: 'LAST LYS',   sql: `TO_CHAR(MAX("LYS_DATE"), 'DD-MM-YYYY')`, agg: 'max',
                      hint: 'LAST LYS - latest LYS_DATE in the group' },
        /* The two that answer "is the LY mapping consistent?". LYSM is 364 days
           on every live row (a whole number of weeks); LYS averages ~361-370
           and varies by fiscal year, which is the point of being able to see it
           per store. AVERAGED, never summed. */
        LYS_OFFSET_DAYS:  { label: 'LYS OFFSET DAYS',  agg: 'avg',
                            sql: `ROUND(AVG(DATEDIFF('day', "LYS_DATE", "CAL_DATE")), 2)`,
                            hint: 'LYS OFFSET DAYS - average CAL_DATE minus LYS_DATE, averaged not summed' },
        LYSM_OFFSET_DAYS: { label: 'LYSM OFFSET DAYS', agg: 'avg',
                            sql: `ROUND(AVG(DATEDIFF('day', "LYSM DATE", "CAL_DATE")), 2)`,
                            hint: 'LYSM OFFSET DAYS - average CAL_DATE minus "LYSM DATE", averaged not summed' },
        /* Both read 0 on every group today (0 NULLs in either column, measured
           2026-09-22) and that is the answer, not noise: they are the check
           that a freshly uploaded fiscal year is complete. They are NOT in the
           default measure set, so nobody is shown a column of zeros unasked. */
        MISSING_LYS:  { label: 'MISSING LYS',  sql: 'COUNT_IF("LYS_DATE" IS NULL)',  agg: 'count',
                        hint: 'MISSING LYS - rows with no LYS_DATE' },
        MISSING_LYSM: { label: 'MISSING LYSM', sql: 'COUNT_IF("LYSM DATE" IS NULL)', agg: 'count',
                        hint: 'MISSING LYSM - rows with no "LYSM DATE"' },
        LAST_UPDATED: { label: 'LAST UPDATED', agg: 'max',
                        sql: `TO_CHAR(MAX("UPDATED_AT"), 'DD-MM-YYYY HH24:MI')`,
                        hint: 'LAST UPDATED - the newest load stamp in the group' },
      },
      defaults: { dims: ['ST_CD', 'FY'], measures: ['DAYS', 'FY_WEEKS', 'FIRST_DATE', 'LAST_DATE'] },
      sheet: 'LYSP Grouped',
    },
    /* THE ONLY ALIAS THAT IS NOT A TYPO FIX. Both AKS layers really carry a
       column called `LYSM DATE`, WITH A SPACE (verified in INFORMATION_SCHEMA:
       BRZ position 14, SLV position 13) -- Silver conforms VALUES, never column
       NAMES, and the DataV2 source spells it that way. But normHeader collapses
       [\s\-]+ to '_', so the header `LYSM DATE` arrives as LYSM_DATE, which is
       not a Bronze column, and the fatal-unmatched gate below refused the whole
       file. Without this alias NO header text an operator can type can ever
       reach that column -- not even the one the page's own Template emits, since
       handleSample writes Bronze names verbatim. So "Template -> fill -> Upload",
       the flow the help text instructs, failed by construction and this
       uploader had never completed a single load (AKS_OPS.UPLOAD_LOG: zero rows
       for LYSP_MASTER_PLANNING). Renaming the column is NOT the fix; sf.q()
       already quotes names with spaces everywhere downstream, including
       aksPromote's MERGE select list. */
    headerAlias: {
      'LYSM_DATE': 'LYSM DATE',
      'LYSMDATE':  'LYSM DATE',
    },
    /* TEN COLUMNS, not the table's twenty-one, for BOTH files this page emits
       -- Template and Export Excel. This is the exact header row, in the exact
       order, of the workbook the business actually produces --
       "ST DAY WISE LYSP MASTER.xlsx", checked 2026-09-09:

         ST_CD | CAL_DATE | FY | CAL_YEAR_WK | FY_FY_WK | FY_WK_ST_DT |
         FY_WK_END_DT | SSN | LYS_DATE | LYSM DATE

       The eleven left out are FEST_1..3 and the whole LY_* block, and they are
       left out because they are EMPTY, measured over all 550,932 Silver rows on
       2026-09-09: LY_FY, LY_YEAR_WK, LY_FY_WK, LY_FY_WK_ST_DT, LY_FY_WK_END_DT
       and LY_FEST_1..3 have zero non-NULL rows between them, and the 13,832
       non-NULL FEST_1/2/3 cells all hold the literal four-character string
       'NULL'. Downloading eleven always-blank columns and asking an operator to
       reconcile them against a ten-column source file is what this removes.

       NOTHING IS LOST ON THE ROUND TRIP: aksPromote's MERGE is driven by
       `loadedCols`, so uploading this ten-column file updates ten columns and
       leaves the other eleven untouched. They also remain uploadable -- a file
       that carries FEST_1 is still matched and still loads. If those columns
       ever start holding real data, delete this list and both files go back to
       their own full column sets on their own.

       IT ALSO MAKES EXPORT -> UPLOAD WORK for the first time. Export Excel was
       `SELECT *`, so it shipped `UPDATED_AT`, which exists in Silver but not in
       Bronze -- and an unmatched header is fatal, so the file this page hands
       you could never be handed back to it. Listing the ten Bronze-and-Silver
       columns drops UPDATED_AT from the file and the round trip closes. The
       grid still SHOWS UPDATED_AT; this is about the FILE, and a load stamp is
       not something an operator uploads. */
    fileCols: [
      'ST_CD', 'CAL_DATE', 'FESTIVAL', 'FY', 'CAL_YEAR_WK', 'FY_FY_WK',   // FESTIVAL added 30-Oct-2026
      'FY_WK_ST_DT', 'FY_WK_END_DT', 'SSN', 'LYS_DATE', 'LYSM DATE',
    ],
    /* A NARROW, EXPLICIT DELETE — asked for 2026-09-08, and it is the only
       shape that does not contradict [[feedback-lysp-merge-only]]. That rule is
       "an UPLOAD must never delete or truncate"; this is a separate, deliberate
       action with its own button, which is the "if a scoped clear is ever
       genuinely needed" case the rule allows for.

       STORE IS OPTIONAL — asked for 2026-09-08, having first been shipped as
       mandatory the same day. Blank means EVERY store in that month: this table
       holds 693 stores, so FY+month alone is ~20,790 rows where FY+month+store
       is ~30. That is a deliberate operator choice, not an accident waiting to
       happen, because it cannot be reached without seeing the count first: the
       preview returns `stores` alongside `rows` and the dialog states the store
       count in the confirm button itself.

       FY STAYS MANDATORY, and there is deliberately NO all=true and no
       unscoped branch. So the blast radius has a floor — one fiscal year — and
       this page still cannot empty the table.

       MONTH BECAME OPTIONAL 2026-09-09, asked for after it had shipped
       mandatory. Blank now means EVERY month of that fiscal year, which is the
       "clear the FY I am about to rebuild" case — the one thing FY+month could
       not express without twelve passes. It widens the floor from one month to
       one FY (261,581 rows / 666 stores for 2026-27, measured), so it is a
       deliberate operator choice and not an accident waiting to happen: it
       cannot be reached without seeing the count first, because the dialog
       fetches a preview and binds the confirm button to that number, and the
       preview states the store count and the date span it would remove.

       MONTH IS DERIVED, because this table HAS NO MONTH COLUMN. Its only date
       is CAL_DATE, so month means MONTH(CAL_DATE) — the CALENDAR month, within
       the chosen FY. For FY 2026-27 that makes month 4 = April 2026 and month 3
       = March 2027, which is what an operator reading the grid expects; do not
       "fix" this into a fiscal month offset. */
    del: {
      kind: 'fields',
      message: 'LYSP calendar rows deleted',
      fields: [
        { param: 'fy',    col: 'FY',    type: 'text', required: true,
          label: 'Fiscal Year', example: '2026-27' },
        { param: 'st_cd', col: 'ST_CD', type: 'text', required: false,
          label: 'Store Code',  example: 'HD22' },
        /* Optional: blank means every month of the chosen FY. `buildDelScope`
           simply contributes no MONTH(CAL_DATE) predicate when it is absent,
           and its "date outside the chosen month" check is already guarded on
           month being present, so a date range still narrows a whole-FY
           delete. */
        { param: 'month', type: 'month', dateCol: 'CAL_DATE', required: false,
          label: 'Month', example: '4' },
        { param: 'date_from', type: 'date', col: 'CAL_DATE', op: '>=', required: false,
          label: 'From date', example: '2026-04-10' },
        { param: 'date_to',   type: 'date', col: 'CAL_DATE', op: '<=', required: false,
          label: 'To date',   example: '2026-04-14' },
      ],
    },
  },
  'bgt-data': {
    logical: 'SALE_BGT_DATA', perm: 'aks_md_review:view',
    searchCols: ['ST_CD', 'MAJ_CAT', 'FY_YEAR'], orderBy: 'FY_YEAR, FY_MONTH, ST_CD, MAJ_CAT',
    sheet: 'Sale Budget Data',
    del: { kind: 'all', message: 'All sale budget data deleted' },
  },
  'national-model': {
    logical: 'SPACE_PLAN_NAT_MODEL', perm: 'aks_md_review:view',
    searchCols: ['MAJ_CAT', 'PERIOD', 'DIM_KEY'], orderBy: 'PERIOD, DIM_TYPE, DIM_KEY, MAJ_CAT',
    sheet: 'National Model',
    del: { kind: 'all', message: 'All national model records deleted' },
  },
  'gm-min-max': {
    logical: 'SPACE_PLAN_GM_MIN_MAX_MONTH', perm: 'aks_md_review:view',
    searchCols: ['MAJ_CAT'], orderBy: 'CAL_YEAR, CAL_MONTH, MAJ_CAT',
    sheet: 'GM Min Max',
    del: { kind: 'all', message: 'All GM min-max records deleted' },
  },
  // REMOVED 2026-08-17 (db-script 257): 'store-plant' → PLANNING_STORE_PLANT_MASTER.
  // It was a SECOND store master — 31 of its 51 columns duplicated SLV_DIM_STORE — with a full
  // upload/delete/export route set and a "Store Plant Master" row on Master Data Review, but ZERO
  // readers anywhere in the repo, and it had already diverged from the real master (628 of 666
  // stores matched; OP_DATE off on all of them). Its 10 columns that carried data and were NOT in
  // the master (OLD_CD/NM/AREA/DT, REF_*_1, REGION_GRP_OLD, WINTER_GRP_STAT) were folded INTO
  // SLV_DIM_STORE, WINTER_GROUP was backfilled from it, and the tables were dropped.
  // There is one store master: 'store-master' above.

  /* ── MIS Store Master — the MIS module's OWN master, with its own uploader ──
     The MIS module carries a Store Master page (/sf-mis-store-master) that mounts
     the very same component /aks/store-master does — same grid, same 47 columns,
     same filters, export and Template — because every MIS number is sliced by
     store attributes and sending a reader into another module to look one up was
     the whole friction this removes.

     IT WAS A WINDOW UNTIL 2026-09-10. The slug carried `readOnly` and a `readView`
     onto SILVER.VW_MIS_STORE_MASTER (db-scripts/350), a SELECT * view over the
     planning master: grid, /distinct and export, no POST and no DELETE, on the
     rule "one master, one uploader". Asked for since: MIS needs to LOAD its own
     store master. db-scripts/353 builds the Bronze -> Silver pair that makes that
     an ordinary uploader here rather than a special case —
     BRZ_MIS_STORE_MASTER -> SLV_MIS_STORE_MASTER, MERGE on ST_CD.

     A SECOND TABLE, NOT A WRITE-THROUGH. The other way to read the request was
     "let this page upload into SLV_DIM_STORE", and it is the wrong one:
     SLV_DIM_STORE is the spine of every plan engine, so an MIS file — never mind
     this page's Delete All Records — would move a plan. Two masters, two
     uploaders, two permissions:

       'store-master'      aks_md_store:view     -> SLV_DIM_STORE      (planning)
       'mis-store-master'  sfwg_mis_store_master:view -> SLV_MIS_STORE_MASTER (MIS)

     THEY MAY DIVERGE. Nothing syncs them after db-script 353's one-time seed, so
     day one they agree row for row and after that each follows its own uploader.
     That is the point of the change and not drift to be reconciled.

     THE PERMISSION NOW GRANTS WRITE. sfwg_mis_store_master:view guards the POST and
     the DELETE here exactly as it already guarded the grid. That is deliberate —
     the MIS reader is the person being handed the uploader — but it is a real
     widening of what that one grant does, and it is the reason the write lands on
     a table no plan reads.

     A DIFFERENT FILE, NOT THE SAME ONE — corrected 2026-09-16 (db-scripts/377).
     Until then this slug said its file was the planning master's STORE MASTER.xlsx
     and shared STORE_MASTER_VALUES with it, and db-script 353 had built the table
     LIKE SLV_DIM_STORE to match. It is not that file. MIS keeps its own workbook,
     ST-MASTER.xlsx sheet 'ST' — 795 rows, 24 columns, and NOT ONE of the planning
     master's names: ST_STAT not STATUS, ST_AREA not AREA, ST_OP_DT not OP_DATE,
     ST_TYP not PLANT_TYPE, plus ZONE / REG / AREA / ST_FIX / AVG_PSF / ST_CL_DT,
     which the planning master has no column for at all.

     So the 10-Sep load "succeeded" over a grid of dashes: every header missed its
     column, and normHeader cannot tell a header it does not know from a header it
     was never sent. db-script 377 rebuilt both halves of the pair on the file's
     own 24 columns; this entry follows it.

     WATCH FOUR NAMES. AREA here is a REGION CODE ('N2', 'E9') and is TEXT — floor
     space is ST_AREA / ACT_ST_AREA. ST_STAT is the SAP plant status; the OLD/NEW
     lifecycle flag is OLD_NEW. ST_NM is the SHORT name (KPSHR) and ST_FULL_NM the
     readable one (KAPASHERA) — the opposite way round from the planning master,
     which is why searchCols below covers both.

     `values` is MIS_STORE_MASTER_VALUES, its own literal. Not stinginess about
     sharing: the two files have no column names in common, so there is nothing to
     share. See the note over that literal for the three columns left open.

     `naBlank` is what lets the file load at all — see the note on the option in
     the config key list. The workbook writes 'NA' for "does not apply" in every
     column including the typed ones (ST_AREA, ST_OP_DT, ST_CL_DT), where coerce()
     would otherwise reject the row. */
  'mis-store-master': {
    logical: 'MIS_STORE_MASTER', perm: 'sfwg_mis_store_master:view',
    searchCols: ['ST_CD', 'ST_NM', 'ST_FULL_NM', 'STATE'], orderBy: 'ST_CD',
    sheet: 'MIS Store Master',
    values: MIS_STORE_MASTER_VALUES,
    naBlank: true,
    /* Truncate, same shape as 'store-master': handleDelete clears SILVER **and**
       BRONZE, because Bronze is append-only and a later re-promote reads all of
       it — a Silver-only delete would let every row come back on the next upload. */
    del: { kind: 'all', message: 'All MIS store master records deleted' },
  },
};

function cfg(slug) {
  const c = TABLES[slug];
  if (!c) {
    const e = new Error(`Unknown master-data table "${slug}". Known: ${Object.keys(TABLES).join(', ')}`);
    e.status = 404;
    throw e;
  }
  return { slug, ...c, spec: promote.spec(c.logical) };
}

// Column normalisation, matching the live uploader: header text is upper-cased,
// spaces/hyphens become underscores, brackets dropped. A header of "MAJ CAT" or
// "maj-cat" must land in MAJ_CAT exactly as it does today.
const normHeader = s => String(s).trim().toUpperCase()
  .replace(/[\s\-]+/g, '_').replace(/[[\]]/g, '');

/* The "does not apply" sentinels a source workbook may write into a typed column.
   Read ONLY by coerce(), and only for a table carrying `naBlank` — see the note
   there for why this cannot silently change a value.

   DELIBERATELY SHORT AND LITERAL. Every token here is a whole cell that a human
   typed to mean "blank"; none of them is a near-miss of a real value. '#N/A' is
   in because Excel writes it for a failed VLOOKUP and it reaches a typed column
   the same way the others do. '0' is NOT in, and must never be: a zero area and
   an unknown area are different facts, and 647 of ST-MASTER.xlsx's 795 rows carry
   a real ST_FIX of 0. */
const NA_TOKENS = new Set(['NA', 'N/A', '#N/A', 'NIL', 'NONE', '-', '--']);

/* ── File parsing ───────────────────────────────────────────────────────────
   xlsx/xlsb via SheetJS, CSV streamed. Mirrors gandolaUpload.js, including the
   BOM strip: a CR-only CSV once collapsed into one giant row and took the whole
   service down with an uncaught RangeError.
   ------------------------------------------------------------------------- */
function parseBuffer(buf, fileName) {
  const isCsv = /\.csv$/i.test(fileName || '');
  if (isCsv) return parseCsv(buf);

  const XLSX = require('xlsx');
  /* Only raw values are read below (sheet_to_json raw:true), so SheetJS is told
     not to build the formatted text / number-format / style of every cell. Same
     values out, half the time: measured 2026-09-23 on the 303,030-row LYSP
     Master file, 68s -> 36s. */
  const wb = XLSX.read(buf, {
    type: 'buffer', cellDates: true, dense: true,
    cellText: false, cellHTML: false, cellNF: false, cellStyles: false,
  });
  const sheetName = wb.SheetNames[0];
  const ws = wb.Sheets[sheetName];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: false });
  if (!rows.length) return { headers: [], rows: [], sheetName };
  const headers = rows[0].map(normHeader);
  const body = rows.slice(1).filter(r => r.some(v => v !== null && v !== ''));
  return { headers, rows: body, sheetName };
}

function parseCsv(buf) {
  // Normalise CR-only and CRLF to LF before splitting. A file with bare CRs has
  // no LF at all, so a naive split yields a single row of a million fields.
  const text = buf.toString('utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n').filter(l => l.trim() !== '');
  if (!lines.length) return { headers: [], rows: [], sheetName: 'csv' };
  const split = (line) => {
    const out = []; let cur = ''; let q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') q = false;
        else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === ',') { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out;
  };
  const headers = split(lines[0]).map(normHeader);
  const rows = lines.slice(1).map(split);
  return { headers, rows, sheetName: 'csv' };
}

/* ── POST /:slug — upload ───────────────────────────────────────────────────
   The whole contract in one handler, shared by all 13 masters.
   ------------------------------------------------------------------------- */
async function handleUpload(req, res) {
  const c = cfg(req.params.slug);
  if (!req.file) return res.status(400).json({ error: 'No file uploaded (field name must be "file")' });

  const started = Date.now();
  const fileName = req.file.originalname;
  const user = (req.user && req.user.username) || null;

  const loadId = await ops.uploadStart({
    logicalTable: c.logical, module: 'master_data',
    fileName, fileBytes: req.file.size, uploadedBy: user,
  });

  try {
    // ── 1. parse ──
    const { headers, rows, sheetName } = parseBuffer(req.file.buffer, fileName);
    if (!headers.length) throw badRequest('The file has no header row.');
    if (!rows.length)    throw badRequest('The file has a header but no data rows.');

    // ── 2. match headers to the Bronze table ──
    const bronzeColInfo = await sf.columnsOf(sf.SCHEMA.BRONZE, c.spec.bronze);
    const bronzeCols = bronzeColInfo.map(x => x.COLUMN_NAME.toUpperCase());
    const bronzeSet = new Set(bronzeCols);
    // Data types, needed by the DATE coercion in step 3 below.
    const bronzeType = new Map(
      bronzeColInfo.map(x => [x.COLUMN_NAME.toUpperCase(), String(x.DATA_TYPE || '').toUpperCase()]));
    const alias = c.headerAlias || {};

    const mapped = headers.map(h => (alias[h] || h));
    const useIdx = [];
    const useCols = [];
    mapped.forEach((h, i) => {
      if (bronzeSet.has(h) && !useCols.includes(h)) { useIdx.push(i); useCols.push(h); }
    });

    if (!useCols.length) {
      throw badRequest(
        `None of the file's columns match ${c.spec.bronze}. ` +
        `File has: ${mapped.slice(0, 15).join(', ')}. ` +
        `Table expects: ${bronzeCols.filter(x => !['LOAD_ID','LOAD_TS','SRC_FILE','LOADED_BY'].includes(x)).slice(0, 15).join(', ')}`);
    }

    /* An UNMATCHED file column is fatal too. It used to be silent: the header
       was dropped, the column loaded as NULL, and the page still said
       "Upload Successful - 493 inserted, 0 failed". That is how Product Master
       ran with DENSITY_7FT and ACC_DENSITY empty on every single upload.
       If a header is a legitimate spelling the table should accept, add it to
       the uploader's headerAlias rather than letting it fall on the floor. */
    /* A Silver-only AUDIT column in the file is IGNORED, not fatal. Gate 3
       exists to catch a MISSPELLED data column, which would load as blank and
       silently wipe real values (the DENSITY_7FT bug). `UPDATED_AT` in an
       uploaded file is not that: it is what this page's own "Export Excel"
       emits, because the export is SELECT * over Silver and Silver carries the
       stamp while Bronze does not. So export -> edit one cell -> upload was
       rejected outright on every master whose Silver has UPDATED_AT/CREATED_AT,
       and making the stamp visible in the grid only made people try it more.
       Ignoring it is safe now that aksPromote honours loadedCols: a column the
       file did not supply is simply not in the update list, so the stamp keeps
       being written by the promote rather than by whatever was in the sheet. */
    const IGNORABLE = new Set(['UPDATED_AT', 'CREATED_AT', 'LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY']);
    const ignored = mapped.filter(h => h && !useCols.includes(h) && IGNORABLE.has(h));

    const unmatched = mapped
      .map((h, i) => ({ h, orig: headers[i] }))
      .filter(x => x.h && !useCols.includes(x.h) && !IGNORABLE.has(x.h));
    if (unmatched.length) {
      const spare = bronzeCols.filter(
        b => !useCols.includes(b) &&
             !['LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY', 'CREATED_AT', 'UPDATED_AT'].includes(b));
      throw badRequest(
        `Upload rejected -- ${unmatched.length} column(s) in the file do not exist in ` +
        `${c.spec.bronze} and would have loaded as blank: ${unmatched.map(x => `"${x.orig}"`).join(', ')}. ` +
        (spare.length ? `Unused table column(s): ${spare.join(', ')}. ` : '') +
        `Rename the header(s) to match, or download a fresh sample file.` +
        (c.addColumn ? ` If it is a genuinely NEW column, create it first with "Add Column" on this page.` : ''));
    }

    // A missing KEY column is fatal: without it the promote cannot match rows and
    // the uniqueness assertion is meaningless. Better to refuse than to load
    // rows that can never be promoted.
    const missingKeys = c.spec.key.map(k => k.toUpperCase()).filter(k => !useCols.includes(k));
    if (missingKeys.length) {
      throw badRequest(
        `The file is missing key column(s) ${missingKeys.join(', ')}, which ${c.logical} ` +
        `is keyed on (${c.spec.key.join(', ')}). Add them and re-upload.`);
    }

    // ── 3. COPY INTO Bronze ──
    /* The four load-audit columns are appended ONLY where the Bronze table
       really has them. This used to be unconditional, and
       BRZ_LYSP_MASTER_PLANNING is the one registered Bronze table carrying just
       LOAD_ID and LOAD_TS -- no SRC_FILE, no LOADED_BY -- so its COPY named two
       columns that do not exist and died at bulkLoad with an invalid-identifier
       error. That was invisible behind the header gate above: the file was
       always rejected before it got here, so the two defects had to be fixed
       together or the upload still fails, one step later. */
    const nowIso = new Date();
    const AUDIT = [
      ['LOAD_ID',   loadId],
      ['LOAD_TS',   nowIso],
      ['SRC_FILE',  fileName],
      ['LOADED_BY', user],
    ].filter(([col]) => bronzeSet.has(col));
    const loadCols = [...useCols, ...AUDIT.map(([col]) => col)];
    const auditVals = AUDIT.map(([, v]) => v);

    /* DATE columns are normalised to YYYY-MM-DD HERE, before the value ever
       reaches Snowflake. Measured, not theorised: the store master CSV carries
       OP_DATE as '04-Feb-17', the staged CSV is COPY'd with FF_AKS_CSV (which
       sets no DATE_FORMAT, so AUTO), and Snowflake AUTO does NOT expand a
       2-digit year in that form -- it landed 0017-02-04. All 666 OP_DATEs went
       in 2000 years early, which silently made every store 'OLD' in the month
       plan's NEW/OLD test and broke the transfer-in COVER_DAYS_CM1 cap.

       The sibling trap is '12/8/2024', which is exactly what this router's own
       .xlsb export emits via toLocaleDateString('en-IN'): AUTO reads slash
       dates as MM/DD/YYYY, so a round-trip of the export swaps day and month on
       every date whose day is <= 12 and NULLs the rest (23/8/2025 has no 23rd
       month). normalizeDate() already reads both forms the way the business
       means them, day-first; it was simply never wired into this path -- only
       into the new-table detector. */
    const NUMERIC_TYPES = new Set(['NUMBER', 'DECIMAL', 'NUMERIC', 'INT', 'INTEGER',
                                   'BIGINT', 'SMALLINT', 'TINYINT', 'BYTEINT',
                                   'FLOAT', 'FLOAT4', 'FLOAT8', 'DOUBLE', 'REAL']);
    const pad2 = n => String(n).padStart(2, '0');
    // Local components, never toISOString() -- see csvCell() in db/snowflake.js.
    const localDate = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    const localStamp = d =>
      `${localDate(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;

    /* SHEETJS (0.18.5) HANDS BACK AN XLSX DATE A FEW SECONDS EARLY in IST: the
       cell 01-Jan-2026 arrives as 2025-12-31T18:29:50Z = 23:59:50 on 31-Dec
       local, so localDate() took the PREVIOUS day. Measured 2026-09-23: every
       date of the 546,786-row LYSP Master file loaded one day early -- HW13's
       31-Mar-2026 key held the 01-Apr row (FY 2026-27, week 1) and the real
       31-Mar row (week 53) sat on 30-Mar. A real date cell is local midnight,
       so snapping to the NEAREST day (and a timestamp to the nearest minute)
       removes the drift without moving any genuine value. */
    const snapDay = d => { const x = new Date(d.getTime() + 12 * 3600e3); x.setHours(0, 0, 0, 0); return x; };
    const snapMin = d => new Date(Math.round(d.getTime() / 60000) * 60000);

    // Off unless the table asks for it — see `naBlank` in the config key list.
    const naBlankOn = !!c.naBlank;

    const bad = [];
    const reject = (rowNo, col, v, want) => {
      if (bad.length < 12) bad.push(`row ${rowNo}: ${col} = "${v}" (expected ${want})`);
      return null;
    };

    const coerce = (v, col, rowNo) => {
      if (v === null || v === undefined) return null;
      const t = bronzeType.get(col) || 'TEXT';

      /* 'NA' AS AN EMPTY CELL, in typed columns only, for the tables that declare
         `naBlank` (see the config key list). ST-MASTER.xlsx -- the MIS store
         master -- writes a literal 'NA' for "does not apply" in every column it
         has, and 'NA' in ST_AREA / ST_OP_DT / ST_CL_DT would otherwise be
         reject()ed and take the whole 795-row file down with it.

         TEXT IS UNTOUCHED, and that is the whole care in this rule: 377 of those
         795 rows are ZONE 'NA' and someone groups by it, so turning the string
         into NULL there would destroy a real bucket. Only a DATE / TIMESTAMP /
         NUMERIC cell is affected, and in those a rejection is the only other
         thing that can happen -- so this can never change a value that loads
         today, only a 400 into a NULL. */
      if (naBlankOn
          && (t === 'DATE' || t.startsWith('TIMESTAMP') || NUMERIC_TYPES.has(t))
          && NA_TOKENS.has(String(v).trim().toUpperCase())) return null;

      /* ZERO IN A DATE COLUMN IS EXCEL'S EMPTY DATE, not a date. A cell that was
         a date and got cleared keeps its numeric format, and the serial reads 0 --
         which is 30-Dec-1899, a value no business column can mean. Two rows of
         ST-MASTER.xlsx carry it in ST_CL_DT (measured 16-Sep-2026), and without
         this they reject the other 793.

         DATE AND TIMESTAMP ONLY. A 0 in a NUMBER column is a real zero and stays
         one -- 647 of that same file's 795 rows have ST_FIX = 0 and mean it. That
         is also why '0' is not in NA_TOKENS: the token list is type-blind and this
         rule cannot be. */
      if (naBlankOn && (t === 'DATE' || t.startsWith('TIMESTAMP'))
          && !(v instanceof Date) && Number(String(v).trim()) === 0) return null;

      if (t === 'DATE') {
        if (v instanceof Date) return localDate(snapDay(v));
        const iso = normalizeDate(v);
        // The range guard is what catches the century bug even when the string
        // parses: '04-Feb-17' read as year 17 is a valid date and a wrong one.
        // isRealDate rejects 31-Feb-2025, which normalizeDate assembles happily
        // because it is a formatter, not a calendar.
        if (!iso || !isRealDate(iso)) {
          return reject(rowNo, col, v, 'a real date: DD-MMM-YYYY, DD-MM-YYYY or YYYY-MM-DD');
        }
        return iso;
      }

      if (t.startsWith('TIMESTAMP')) {
        if (v instanceof Date) return localStamp(snapMin(v));
        const s = String(v).trim();
        if (/^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?$/.test(s)) return s.replace('T', ' ');
        const iso = normalizeDate(s);
        if (!iso) return reject(rowNo, col, v, 'a timestamp: YYYY-MM-DD HH:MM:SS');
        return iso;
      }

      if (NUMERIC_TYPES.has(t)) {
        if (typeof v === 'number') return Number.isFinite(v) ? v : reject(rowNo, col, v, 'a number');
        // Thousands separators survive a CSV cell that was quoted ("1,234").
        const s = String(v).trim().replace(/,/g, '');
        const n = Number(s);
        if (s === '' ) return null;
        if (!Number.isFinite(n)) return reject(rowNo, col, v, 'a number');
        return n;
      }

      return v;   // TEXT and everything else: unchanged.
    };

    const dataRows = rows.map((r, ri) => [
      ...useIdx.map((i, k) => coerce(cleanCell(r[i]), useCols[k], ri + 2)),
      ...auditVals,
    ]);

    /* Refuse the file rather than load a value nobody can vouch for.

       This check exists because COPY INTO does NOT reliably catch a bad date.
       ON_ERROR = ABORT_STATEMENT does stop a non-numeric value going into a
       NUMBER column, but AUTO date parsing returns a VALID date for
       '04-Feb-17' (year 0017) and for '12/8/2024' (Dec 8, not 12 Aug), so the
       load succeeds and the damage is invisible until a downstream plan reads
       it. Validating here also means the operator gets the row and column,
       which a COPY error does not give in the file's own terms. */
    if (bad.length) {
      throw badRequest(
        `Upload rejected -- ${bad.length >= 12 ? 'at least 12' : bad.length} cell(s) do not match the ` +
        `column type in ${c.spec.bronze}. Nothing was loaded. ` +
        `${bad.join('; ')}${bad.length >= 12 ? ' ... (first 12 shown)' : ''}`);
    }

    /* -- 3b. THE FILE'S OWN ACCURACY, checked before anything reaches Bronze --
       Steps 2 and 3 above prove the file has the right COLUMNS and that each cell is
       the right TYPE. Neither says anything about whether the VALUES are ones this
       master can hold, and two specific holes let bad data straight through:

         * A REPEATED KEY LOADED SILENTLY. The MERGE in aksPromote de-duplicates its
           source with ROW_NUMBER() ... WHERE _RN = 1 ordered by a CONSTANT, because
           Snowflake errors on a duplicated join key. So a file listing store HA10
           twice does not fail -- one of the two rows is discarded arbitrarily, the
           page reports success, and which of the two conflicting rows won is not
           knowable afterwards. For a store master keyed on ST_CD that is the single
           most damaging thing a file can do quietly.

         * A MISSPELT CODE BECAME A NEW CATEGORY. STATUS is a TEXT column, so 'OBC'
           for 'UPC' passes every type check and lands in the master. Downstream that
           store simply stops being OLD, NEW or UPC: the month plan's NEW/OLD test,
           the UPC exclusions and every GROUP BY STATUS silently drop it. Nothing
           errors -- the store just quietly leaves the plan.

       Both are refused here, with the file's own row numbers, and Bronze is untouched. */
    const vbad = [];
    const vpush = m => { if (vbad.length < 12) vbad.push(m); };

    // Blank key. A row with no ST_CD can never be promoted or matched again.
    const keyCols = c.spec.key.map(k => k.toUpperCase());
    const keyIdx  = keyCols.map(k => useCols.indexOf(k));
    const seen    = new Map();
    dataRows.forEach((row, ri) => {
      const rowNo = ri + 2;                       // 1-based, +1 for the header row
      const parts = keyIdx.map(i => (row[i] === null || row[i] === undefined ? '' : String(row[i]).trim()));
      if (parts.some(v => v === '')) {
        vpush(`row ${rowNo}: ${keyCols.join(' / ')} is blank`);
        return;
      }
      const k = parts.join(' ').toUpperCase();
      if (seen.has(k)) vpush(`row ${rowNo}: ${keyCols.join(', ')} = ${parts.join(', ')} -- already used on row ${seen.get(k)}`);
      else seen.set(k, rowNo);
    });
    if (vbad.length) {
      throw badRequest(
        `Upload rejected -- the file repeats or omits its key (${c.spec.key.join(', ')}), which must ` +
        `be unique on every row. Nothing was loaded. ${vbad.join('; ')}` +
        `${vbad.length >= 12 ? ' ... (first 12 shown)' : ''}`);
    }

    /* The Template's dummy rows. Refused BY KEY, not by name or value: the sample is
       built to pass every other check, so this is the only thing standing between
       "uploaded the sample to see what happens" and four fake stores in every plan
       (see STORE_MASTER_SAMPLE_ROWS). */
    const dummyPrefix = c.sample && c.sample.keyPrefix ? String(c.sample.keyPrefix).toUpperCase() : '';
    if (dummyPrefix) {
      const dummies = [];
      dataRows.forEach((row, ri) => {
        const k = keyIdx.map(i => String(row[i] ?? '').trim().toUpperCase());
        if (k.some(v => v.startsWith(dummyPrefix)) && dummies.length < 12) dummies.push(`row ${ri + 2}: ${k.join(', ')}`);
      });
      if (dummies.length) {
        throw badRequest(
          `Upload rejected -- the file still carries the sample file's dummy rows ` +
          `(${keyCols.join(', ')} starting "${c.sample.keyPrefix}"). Nothing was loaded. ` +
          `Replace or delete them and upload again: ${dummies.join('; ')}.`);
      }
    }

    // Closed vocabularies, where the table declares them.
    const vocab = c.values || {};
    for (const [col, allowed] of Object.entries(vocab)) {
      const ci = useCols.indexOf(col);
      if (ci < 0) continue;                        // column not in this file -- fine, it is optional
      const ok = new Set(allowed.filter(a => typeof a === 'string').map(a => a.toUpperCase()));
      const pats = allowed.filter(a => typeof a !== 'string').map(a => a.re);
      const offenders = new Map();                 // wrong value -> first row it appeared on
      dataRows.forEach((row, ri) => {
        const raw = row[ci];
        if (raw === null || raw === undefined || String(raw).trim() === '') return;  // blank is allowed
        const v = String(raw).trim().toUpperCase();
        if (!ok.has(v) && !pats.some(re => re.test(v)) && !offenders.has(v)) offenders.set(v, ri + 2);
      });
      for (const [v, rowNo] of offenders) {
        // Name the value they probably meant. 'OBC' is two edits from 'UPC', and being
        // told which of the three it looked like is the difference between fixing one
        // cell and re-reading a 47-column spec.
        // A prefix match beats edit distance: 'Y' is two edits from BOTH 'YES' and 'NO',
        // and offering both is worse than offering nothing.
        const words = allowed.filter(a => typeof a === 'string');
        const pre  = words.filter(a => { const A = a.toUpperCase(); return A.startsWith(v) || v.startsWith(A); });
        const near = pre.length ? pre : words.filter(a => editDistance(v, a.toUpperCase()) <= 2);
        vpush(`row ${rowNo}: ${col} = "${v}"` + (near.length ? ` -- did you mean ${near.join(' or ')}?` : ''));
      }
      if (vbad.length >= 12) break;
    }
    if (vbad.length) {
      const listed = Object.keys(vocab).filter(col => useCols.includes(col));
      throw badRequest(
        `Upload rejected -- ${vbad.length >= 12 ? 'at least 12' : vbad.length} value(s) are not ones ` +
        `${c.spec.silver} accepts. Nothing was loaded. ${vbad.join('; ')}` +
        `${vbad.length >= 12 ? ' ... (first 12 shown)' : ''}. ` +
        `Allowed: ${listed.map(col => `${col} = ${vocab[col].map(vocabStr).join(' / ')}`).join('; ')}.`);
    }

    const load = await sf.bulkLoad({
      table: `${sf.SCHEMA.BRONZE}.${c.spec.bronze}`,
      columns: loadCols.map(sf.q),
      rows: dataRows,
    });

    // ── 4. promote to Silver, SYNCHRONOUSLY, scoped to this load ──
    // loadedCols = the columns this file actually supplied. On a MERGE the promote
    // updates ONLY these, so a partial file (say a book-fold-only correction) cannot
    // blank the columns it left out — Bronze holds NULL for those under this LOAD_ID.
    let report, promoteId;
    try {
      report = await promote.promote(c.logical, { loadId, by: user, loadedCols: useCols });
      promoteId = await ops.promoteLog(report, { triggeredBy: 'upload', loadId, operator: user });
    } catch (perr) {
      promoteId = await ops.promoteLog(perr.report || { table: c.logical }, {
        triggeredBy: 'upload', loadId, operator: user, status: 'FAILED', error: perr.message,
      });
      // Bronze keeps the rows on purpose: they are the evidence for diagnosing
      // WHY the promote failed, and /promote/:table can re-run once fixed.
      const e = new Error(perr.message);
      e.status = 422;
      e.report = perr.report || null;
      e.promoteId = promoteId;
      throw e;
    }

    await ops.uploadFinish(loadId, {
      status: 'SUCCESS', rowsParsed: rows.length, rowsLoaded: load.rowsLoaded,
      promoteId, startedMs: started,
    });

    /* A partial file is now SAFE (aksPromote honours loadedCols), but it is
       still worth saying out loud which columns it did not touch — "did my
       upload apply?" is the question this page gets asked, and silence about
       19 untouched columns is what made a working load look broken. */
    const preserved = report.preservedColumns || [];

    // Response shape matches the live uploader so the page needs no changes.
    res.json({
      success: true,
      message: `${load.rowsLoaded} row(s) loaded and promoted to Silver.`
        + (preserved.length
            ? ` ${preserved.length} column(s) not in the file were left unchanged on those rows.`
            : ''),
      rowsProcessed: load.rowsLoaded,
      rowsInserted: load.rowsLoaded,
      // Snowflake-specific detail, additive — the live UI ignores unknown keys.
      aks: {
        loadId, promoteId, sheetName,
        columnsMatched: useCols.length,
        columnsIgnored: mapped.filter(h => !useCols.includes(h)),
        columnsPreserved: preserved,
        bronze: report.bronze, silver: report.silver, mode: report.mode,
        sourceRows: report.sourceRows, silverRowsAfter: report.silverRowsAfter,
        replacedScopes: report.replacedScopes ?? null,
        assertions: report.assertions,
        ms: Date.now() - started,
      },
    });
  } catch (err) {
    await ops.uploadFinish(loadId, {
      status: 'FAILED', error: err.message, startedMs: started,
    });
    const status = err.status || 500;
    res.status(status).json({
      error: err.message,
      loadId,
      ...(err.report    ? { report: err.report }       : {}),
      ...(err.promoteId ? { promoteId: err.promoteId } : {}),
      ...(err.sfqid     ? { sfqid: err.sfqid }         : {}),
    });
  }
}

function badRequest(msg) { const e = new Error(msg); e.status = 400; return e; }

/* Levenshtein, capped at 3 -- only ever used to answer "did you mean?" for a rejected
   vocabulary value, so the exact distance beyond that is of no interest. */
function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 3) return 4;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

// Excel gives '' for a blank cell and a Date for a date. Normalise blanks to
// null HERE as well as in the file format, because a value that arrives as ''
// will not match IS NULL later (plan sheet 08).
function cleanCell(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string') { const t = v.trim(); return t === '' ? null : t; }
  return v;
}

/* ── WHERE builder: `search` (ILIKE, OR) AND the declared per-column filters ──
   Two clauses, ANDed, exactly as the live handlers combine them.

   ILIKE, not LIKE, for `search`: MSSQL's default collation is case-insensitive,
   so a search for "jeans" matches "JEANS" today. Plain LIKE in Snowflake would
   not, and the user would report it as a bug in the mirror (plan sheet 08).

   `=`, not ILIKE, for the declared filters: upload.js's /ref-data really is
   `WHERE FY_YEAR = @fy AND ST_CD = @st_cd AND MAJ_CAT = @maj_cat`. Widening
   those to a LIKE would return rows the live page does not, which is the same
   class of bug as ignoring them — just quieter.

   An EMPTY value is not a filter (`req.query.fy || null` in the original), so
   `?fy=` must return everything rather than nothing.
   ------------------------------------------------------------------------- */
function buildWhere(c, query, opts = {}) {
  const parts = [];
  const binds = {};
  const search = (query.search || '').toString();
  if (search) {
    parts.push(`(${c.searchCols.map((col, i) => `${sf.q(col)} ILIKE @s${i}`).join(' OR ')})`);
    c.searchCols.forEach((_, i) => { binds[`s${i}`] = `%${search}%`; });
  }
  /* The filters are exact `=` matches, mirroring the live handler — but that
     made them CASE-SENSITIVE, and the promote UPPERs and TRIMs the very columns
     they filter on. So "hd22" in the Store Code box matched nothing while HD22
     sat there with 365 rows, and the page said "No rows yet. Upload a LYSP
     Master Planning file to populate the table" — reported as lost data twice.

     Normalising the INPUT (never the column, which would cost partition
     pruning) is provably non-lossy: for a column the registry declares in
     `upper`/`trim`, Silver cannot hold a value that differs from its own
     upper/trimmed form — measured on SLV_LYSP_MASTER_PLANNING, 0 of 550,932
     rows have an ST_CD that is not already upper-case. So this cannot change
     which rows match; it can only stop the query missing them. Columns the
     registry does NOT conform are left byte-exact, since padding or mixed case
     could be real data there. */
  const conformed = new Set([
    ...(c.spec.upper || []),
    ...(c.spec.trim || c.spec.key || []),
  ].map(x => String(x).toUpperCase()));
  const uppered = new Set((c.spec.upper || []).map(x => String(x).toUpperCase()));

  /* Filters the table declares as MULTI-VALUE: the page may send a
     comma-separated list and it becomes an IN, not an =. One value still emits
     the same single `=` clause it always did, so nothing changes for a
     single-select page.

     Opt-in per table rather than global, because a filter VALUE can itself
     contain a comma — MAJ_CAT on the weekly table has 'CO_A.C GAS' today and
     nothing stops a category with a comma in it — and splitting that would
     turn one exact match into two that match nothing. */
  const multi = new Set((c.multiFilters || []).map(String));

  const applied = {};
  let n = 0;
  for (const [param, col] of Object.entries(c.filters || {})) {
    const v = query[param];
    if (v === undefined || v === null || v === '') continue;
    const COL = String(col).toUpperCase();
    const norm = (raw) => {
      let val = String(raw);
      if (conformed.has(COL)) val = val.trim();
      if (uppered.has(COL))   val = val.toUpperCase();
      return val;
    };
    const vals = multi.has(param)
      ? [...new Set(String(v).split(',').map(s => s.trim()).filter(Boolean).map(norm))]
      : [norm(v)];
    if (!vals.length) continue;                     // "?fy=,," is not a filter
    if (vals.length === 1) {
      parts.push(`${sf.q(col)} = @f${n}`);
      binds[`f${n}`] = vals[0];
      n++;
    } else {
      const ph = vals.map((val) => { binds[`f${n}`] = val; return `@f${n++}`; });
      parts.push(`${sf.q(col)} IN (${ph.join(', ')})`);
    }
    applied[param] = v;
  }
  /* ── DERIVED filters: a predicate on an EXPRESSION, not on a column ───────
     `exprFilters: { month: { sql: 'MONTH("CAL_DATE")', multi: true } }`.

     They exist because a table can be asked a question it has no column for.
     LYSP is store x DAY and has no month column at all, yet "just April" is
     the commonest thing anyone wants from it — the DELETE dialog has always
     had to compute MONTH(CAL_DATE) for exactly that reason, and the read side
     now uses the same expression so the rows you filter to are the rows a
     delete of that scope would take.

     The VALUE is bound, never interpolated; the SQL is the table's own
     declaration and never comes from the request. */
  let x = 0;
  for (const [param, def] of Object.entries(c.exprFilters || {})) {
    const v = query[param];
    if (v === undefined || v === null || v === '') continue;
    const vals = def.multi
      ? [...new Set(String(v).split(',').map(t => t.trim()).filter(Boolean))]
      : [String(v).trim()];
    if (!vals.length) continue;
    if (vals.length === 1) {
      parts.push(`${def.sql} = @x${x}`);
      binds[`x${x}`] = def.numeric === false ? vals[0] : Number(vals[0]);
      x++;
    } else {
      const ph = vals.map((val) => {
        binds[`x${x}`] = def.numeric === false ? val : Number(val);
        return `@x${x++}`;
      });
      parts.push(`${def.sql} IN (${ph.join(', ')})`);
    }
    applied[param] = v;
  }

  /* ── RANGE filters: from / to on one column ───────────────────────────────
     `rangeFilters: { date_from: { col: 'CAL_DATE', op: '>=', type: 'date' } }`.

     A BAD DATE IS A 400, not an empty grid. TO_DATE on a malformed string
     would fail the whole query with a Snowflake error nobody can read, and
     TRY_TO_DATE would quietly yield NULL — so the comparison would be UNKNOWN,
     every row would drop out, and the page would say "no rows" about data that
     is sitting right there. Both are worse than naming the problem. */
  let r = 0;
  for (const [param, def] of Object.entries(c.rangeFilters || {})) {
    const raw = query[param];
    if (raw === undefined || raw === null || raw === '') continue;
    const v = String(raw).trim();
    if (def.type === 'date') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) {
        throw badRequest(`${param} must be a date in YYYY-MM-DD form, not "${v}".`);
      }
      parts.push(`${sf.q(def.col)} ${def.op} TO_DATE(@r${r})`);
      binds[`r${r}`] = v;
    } else {
      const n = Number(v);
      if (!Number.isFinite(n)) throw badRequest(`${param} must be a number, not "${v}".`);
      parts.push(`${sf.q(def.col)} ${def.op} @r${r}`);
      binds[`r${r}`] = n;
    }
    applied[param] = v;
    r++;
  }

  // Excel-style per-column checkbox filters (opts.cols = the real column list).
  for (const clause of colFilterClauses(query.col_filters, opts.cols || [], binds, opts.exclude)) {
    parts.push(clause);
  }
  // Clauses the caller built itself (the grouped view's filters on a DERIVED
  // dimension, which is not a column `colFilterClauses` could resolve).
  for (const clause of (opts.extra || [])) parts.push(clause);
  return { where: parts.length ? `WHERE ${parts.join(' AND ')}` : '', binds, applied };
}

/* ── Column list of a mirrored SILVER table, cached per process ─────────────
   The grid's column filter and its `sort` parameter both have to be validated
   against columns that REALLY exist before they reach SQL. INFORMATION_SCHEMA
   is the only honest source for that (a hand-kept list drifts), and the answer
   never changes inside a process life, so it is cached.
   ------------------------------------------------------------------------- */
/* ── WHERE A READ ANSWERS FROM ──────────────────────────────────────────────
   The promotion spec's Silver table, unless a slug declares `readView`. NO SLUG
   DOES today — 'mis-store-master' was the one, reading SILVER.VW_MIS_STORE_MASTER
   (db-scripts/350), until db-scripts/353 made it a table with its own uploader.
   Kept as three tiny helpers rather than inlined, because the grid, the /distinct
   dropdown and the export must all name the SAME object: one of them left behind
   is a page whose filter dropdown answers from a different table than its rows.

   Reads only. Every WRITE path below still names ${SCHEMA.SILVER}.${spec.silver}
   directly and always will — a view is not a load target, and a `readView` slug
   registers no write routes anyway. */
const readSchema = c => (c.readView ? `${sf.CFG.database}.${c.readView.schema}` : sf.SCHEMA.SILVER);
const readName   = c => (c.readView ? c.readView.name : c.spec.silver);
const readFrom   = c => `${readSchema(c)}.${readName(c)}`;

const silverColsCache = new Map();
async function silverCols(c) {
  const key = readFrom(c).toUpperCase();
  if (!silverColsCache.has(key)) {
    silverColsCache.set(key,
      (await sf.columnsOf(readSchema(c), readName(c))).map(x => x.COLUMN_NAME));
  }
  return silverColsCache.get(key);
}

/** Resolve a client-supplied column name against the real list (case-insensitive). */
function realCol(cols, name) {
  if (!name) return null;
  const want = String(name).toUpperCase();
  return cols.find(x => x.toUpperCase() === want) || null;
}

/* ── Excel-style column filter → SQL ────────────────────────────────────────
   `col_filters` is JSON: { "FY": ["2024-25","2026-27"], … }. Values are compared
   as TEXT — CAST(col AS VARCHAR) — because that is exactly what the /distinct
   route hands the dropdown, so what the user ticked is what the WHERE matches
   for dates and numbers alike.

   A ticked BLANK (the empty string the grid shows for an empty cell) must also
   match NULL, or filtering "blank" on a nullable column returns nothing.

   `exclude` drops one column's own filter — used by /distinct so a column's
   dropdown keeps listing the values it is not currently filtered to (Excel
   behaves the same way).
   ------------------------------------------------------------------------- */
function colFilterClauses(raw, cols, binds, exclude) {
  if (!raw) return [];
  let parsed;
  try { parsed = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) { return []; }
  if (!parsed || typeof parsed !== 'object') return [];
  const out = [];
  let n = 0;
  const skip = exclude ? String(exclude).toUpperCase() : null;
  for (const [name, vals] of Object.entries(parsed)) {
    const col = realCol(cols, name);
    if (!col || (skip && col.toUpperCase() === skip)) continue;
    if (!Array.isArray(vals) || !vals.length) continue;
    const list = vals.map(v => (v === null || v === undefined ? '' : String(v)));
    const blank = list.some(v => v === '');
    const real  = list.filter(v => v !== '');
    const bits = [];
    if (real.length) {
      const ph = real.map(v => { const k = `cf${n++}`; binds[k] = v; return `@${k}`; });
      bits.push(`CAST(${sf.q(col)} AS VARCHAR) IN (${ph.join(', ')})`);
    }
    if (blank) bits.push(`(${sf.q(col)} IS NULL OR CAST(${sf.q(col)} AS VARCHAR) = '')`);
    if (bits.length) out.push(`(${bits.join(' OR ')})`);
  }
  return out;
}

/** ORDER BY from a validated `sort`/`dir`, falling back to the table's own order. */
function orderByOf(c, cols, query) {
  const col = realCol(cols, query.sort);
  if (col) return `${sf.q(col)} ${String(query.dir).toLowerCase() === 'desc' ? 'DESC' : 'ASC'}`;
  return c.orderBy.split(',').map(x => sf.q(x.trim())).join(', ');
}

/* ── GET /:slug — paginated grid read from SILVER ───────────────────────────
   Response shape { data, total, page, limit } is identical to upload.js, plus
   `total_rows` on the one route (/ref-data) whose live response carries it.
   ------------------------------------------------------------------------- */
async function handleGrid(req, res) {
  const c = cfg(req.params.slug);
  const page   = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit  = Math.min(c.maxLimit || 5000,
                          Math.max(1, parseInt(req.query.limit, 10) || c.defaultLimit || 50));
  const offset = (page - 1) * limit;

  const tbl = readFrom(c);
  const cols = await silverCols(c);
  const { where, binds } = buildWhere(c, req.query, { cols });

  const total = Number(await sf.scalar(`SELECT COUNT(*) FROM ${tbl} ${where}`, binds));
  const data = await sf.query(
    `SELECT * FROM ${tbl} ${where}
     ORDER BY ${orderByOf(c, cols, req.query)}
     LIMIT ${limit} OFFSET ${offset}`, binds);

  res.json({ data, total, ...(c.totalRows ? { total_rows: total } : {}), page, limit });
}

/* ── GET /:slug/distinct — the values behind ONE column's filter dropdown ────
   The grid's Excel-style header filter used to build its list from the rows the
   browser happened to be holding — page 1 of 5,510 — so a column such as FY on
   LYSP Master Planning offered two fiscal years out of the table's full set, and
   ticking one filtered inside those 100 rows only. This answers from the whole
   table instead.

   Contract matches every other distinct picker in the app
   (sfGandolaUpload.js, transferIn.js): { values, capped }, capped at 200 so a
   high-cardinality column (ST_CD × CAL_DATE) can never stream a million strings
   into a dropdown. When capped, the dropdown's own search box (`q`) narrows the
   list server-side rather than in the browser.

   `search` and the table's declared filters are honoured too, so the list
   reflects what is actually on screen — minus this column's own filter, which
   is what lets a user widen a filter they already applied.
   ------------------------------------------------------------------------- */
const DISTINCT_CAP = 200;
/* A caller may ask for MORE than the default 200, up to this. The grid's header
   filter is happy with 200 because it has a server-side search box to narrow
   with; a filter-panel dropdown that searches in the BROWSER is not — at 200,
   the 693rd store of LYSP Master Planning simply could not be selected, and
   nothing on screen would say so. The hard ceiling stays, so a genuinely
   high-cardinality column (ST_CD × CAL_DATE) still cannot stream a million
   strings into a dropdown. */
const DISTINCT_MAX = 5000;

/* ── Value lists a MASTER owns, not the slug's own table ────────────────────
   On the ref-data pages the left panel is a FILTER PANEL over a fact, and the
   module's rule is that the store and category universe is the two master
   pages — so these two columns are answered from the masters even here. The
   fact's own values are deliberately NOT what is offered:

     * a fact carries names the masters have retired. Searching "cln" on Weekly
       Ref Data returned CO_GNST CLN CHEMICAL and HH_BTHRM_CLNR — SAP article
       categories — while the Product Master lists eight CLN_* ones;
     * the list dies with the table. Truncate the fact before a reload and a
       picker reading it goes blank.

   Only the ref-data facts opt in. A master's own page still lists its own
   column values, and an upload grid still filters on what it holds. */
const MASTER_PICKER_SLUGS = new Set(['ref-data']);
const MASTER_PICKER_COLS = {
  ST_CD:   () => `${sf.SCHEMA.SILVER}.VW_DIM_STORE_PLANNING`,
  MAJ_CAT: () => `${sf.SCHEMA.SILVER}.SLV_DIM_PRODUCT`,
};

async function handleDistinct(req, res) {
  const c = cfg(req.params.slug);
  const cols = await silverCols(c);
  const col = realCol(cols, req.query.col);
  if (!col) return res.json({ values: [], capped: false });

  if (MASTER_PICKER_SLUGS.has(req.params.slug) && MASTER_PICKER_COLS[col]) {
    const mExpr = `CAST(${sf.q(col)} AS VARCHAR)`;
    const mq = (req.query.q || '').toString().trim();
    const mBinds = {};
    let mWhere = `WHERE ${sf.q(col)} IS NOT NULL AND ${mExpr} <> ''`;
    if (mq) { mBinds.dq = `%${mq}%`; mWhere += ` AND ${mExpr} ILIKE @dq`; }
    const mAsked = parseInt(req.query.limit, 10);
    const mCap = Math.min(Number.isFinite(mAsked) && mAsked > 0 ? mAsked : DISTINCT_CAP, DISTINCT_MAX);
    const mRows = await sf.query(
      `SELECT DISTINCT ${mExpr} AS V FROM ${MASTER_PICKER_COLS[col]()} ${mWhere}
       ORDER BY 1 LIMIT ${mCap + 1}`, Object.keys(mBinds).length ? mBinds : undefined);
    const mVals = mRows.map(r => r.V ?? '');
    return res.json({ values: mVals.slice(0, mCap), capped: mVals.length > mCap });
  }

  const tbl = readFrom(c);
  const { where, binds } = buildWhere(c, req.query, { cols, exclude: col });

  const expr = `CAST(${sf.q(col)} AS VARCHAR)`;
  const q = (req.query.q || '').toString().trim();
  let clause = where;
  if (q) {
    binds.dq = `%${q}%`;
    clause = where ? `${where} AND ${expr} ILIKE @dq` : `WHERE ${expr} ILIKE @dq`;
  }

  const asked = parseInt(req.query.limit, 10);
  const cap = Math.min(Number.isFinite(asked) && asked > 0 ? asked : DISTINCT_CAP, DISTINCT_MAX);

  const rows = await sf.query(
    `SELECT DISTINCT COALESCE(${expr}, '') AS V FROM ${tbl} ${clause}
     ORDER BY 1 LIMIT ${cap + 1}`, binds);

  const values = rows.map(r => r.V ?? '');
  res.json({ values: values.slice(0, cap), capped: values.length > cap });
}

/* ── pickFileCols — the OPTIONAL per-slug file column list ──────────────────
   Both files this router hands out are built from "every column the table has":
   Export Excel from Silver, the Template from Bronze n Silver. That is the
   right default — but a table can carry columns the business does not actually
   maintain, and emitting those makes both files WIDER than the real source
   workbook, which is the opposite of what either button is for.

   Where a slug declares `fileCols`, it wins for both, and its ORDER wins too,
   so the file matches the source workbook column for column. Names are matched
   case-insensitively against what the table really has, and anything the table
   does not have is dropped rather than being selected into a SQL error — so a
   stale entry degrades to "one column missing", never a 500.

   IT NARROWS THE FILES, NOT THE UPLOADER. A file that still carries an omitted
   column is matched and loaded exactly as before; nothing here touches the
   header matcher. And narrowing cannot lose data on a round trip only because
   aksPromote honours `loadedCols` (aksPromote.js:751) — its MERGE updates the
   columns the file carried and leaves the rest alone. Do NOT add `fileCols` to
   a slug whose omitted columns hold real values without re-checking that.
   ------------------------------------------------------------------------- */
function pickFileCols(c, available) {
  if (!Array.isArray(c.fileCols) || !c.fileCols.length) return available;
  const have = new Map(available.map(n => [n.toUpperCase(), n]));
  const picked = c.fileCols.map(n => have.get(String(n).toUpperCase())).filter(Boolean);
  return picked.length ? picked : available;
}

/* ── GET /:slug-export — .xlsx export, STREAMED ────────────────────────────
   Same sheet name and same en-IN date text as upload.js tblExport, so a file
   still round-trips through the uploader unchanged.

   WHY .xlsx AND NOT .xlsb ANY MORE (2026-10-07). This used to read every row
   into memory, copy it again for formatting, and have SheetJS build and zip the
   whole .xlsb before byte one went out. LYSP Master at 547,452 rows sat at
   7.4 GB against the 8 GB heap with the service's event loop blocked — every
   other page hung with it — and never finished. SheetJS cannot write .xlsb
   incrementally; ExcelJS can write .xlsx row by row. So rows now go from the
   Snowflake stream to the zip as they arrive, gated by xlsxBackpressure, and
   memory stays flat whatever the row count — the same treatment the plan
   pivot export got after its own OOM (salePlan.js streamPivotExport).
   ------------------------------------------------------------------------- */
async function handleExport(req, res) {
  const c = cfg(req.params.slug);
  const ExcelJS = require('exceljs');
  const { xlsxBackpressure } = require('../../utils/xlsxBackpressure');
  const tbl = readFrom(c);
  const cols = await silverCols(c);
  // The export follows the grid, column filters and sort included — otherwise
  // "Export Excel" under an active filter silently ships the whole table.
  const { where, binds } = buildWhere(c, req.query, { cols });

  /* NAMED COLUMNS, NOT `SELECT *`, so a slug's `fileCols` narrows this file the
     same way it narrows the Template. Filtering and sorting still see the FULL
     column list above — you must be able to filter on a column the file does
     not carry — and a slug without `fileCols` gets every Silver column back,
     which is what `SELECT *` did. The header row is now this list rather than
     the keys of row 0, so an EMPTY result still exports a correct header
     instead of a blank sheet. */
  const fileCols = pickFileCols(c, cols);

  const sql = `SELECT ${fileCols.map(sf.q).join(', ')} FROM ${tbl} ${where}
     ORDER BY ${orderByOf(c, cols, req.query)}`;

  const fmt = v => (v instanceof Date ? v.toLocaleDateString('en-IN') : (v ?? ''));
  // Snowflake hands keys back upper-cased; `fileCols` carries the real spelling
  // ("LYSM DATE"), which is what the header row and a re-upload both need.
  const keys = fileCols.map(col => col.toUpperCase());

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${c.sheet.replace(/ /g, '_')}.xlsx"`);
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream: res, useStyles: false, useSharedStrings: false,
    zip: { zlib: { level: 1 } },   // cheap compression on a file this size
  });
  const ws = wb.addWorksheet(c.sheet);
  ws.columns = fileCols.map(() => ({ width: 16 }));
  // The header row is the column list, so an EMPTY result still has one.
  ws.addRow(fileCols).commit();

  const { gate, stats } = xlsxBackpressure(res);
  const t0 = Date.now();
  let n = 0;
  try {
    await sf.stream(sql, binds, row => {
      ws.addRow(keys.map(k => fmt(row[k]))).commit();
      n++;
      // A promise here pauses the Snowflake stream until the zip has caught up.
      return gate();
    });
  } catch (err) {
    // The browser left (Cancel Export / closed tab): stop reading, nothing to report.
    if (err && err.code === 'EXPORT_ABANDONED') {
      console.log(`[md-export] ${c.sheet}: abandoned by the client after ${n} rows`);
      return;
    }
    // Nothing sent yet -> a normal JSON error; mid-file -> all we can do is cut it.
    if (!res.headersSent) { res.removeHeader('Content-Disposition'); throw err; }
    console.error(`[md-export] ${c.sheet}: failed after ${n} rows: ${err.message}`);
    res.destroy(err);
    return;
  }
  ws.commit();
  await wb.commit();
  console.log(`[md-export] ${c.sheet}: ${n} rows in ${((Date.now() - t0) / 1000).toFixed(1)}s`
    + ` · peak ${stats.peakMb} MB`);
}

/* ============================================================================
   GROUPED VIEW  —  /:slug/group, /:slug/group-meta, /:slug/group-export
   ----------------------------------------------------------------------------
   A master-data table read as a ROLL-UP: pick an ordered set of columns, get
   one row per combination with the measures the table declares.

   WHY IT IS HERE AND NOT A SECOND COPY OF transferInMonth.js's /output-group.
   That one is the same idea and it is where the wire contract comes from —
   `groupCols`, `measures`, `page`, `pageSize`, `sortBy`, `sortDir`,
   `colFilters`, `totals`, answering { rows, total, totals, groupBy, measures,
   tooWide } — so the frontend's GroupByBar and GroupedGrid work against this
   router unchanged. But it is welded to that page: it reads planSrc()/
   planWhere(), its dimensions are a hard-coded MTF map, and every measure is a
   SUM/AVG/WAVG of a plan quantity. None of that exists here. What this router
   already has is the thing that matters — buildWhere(), which knows each
   table's declared filters, its search columns and its Excel-style column
   filters — so the grouped read is built on top of it and a filtered grid and
   a filtered roll-up cannot disagree about what is in scope.

   FLAT ONLY. There is no tree mode and no `path`, deliberately. The tree's
   drill-down identifies a parent by the VALUE in its row, which for a DATE
   dimension means a value that has already been through JSON and a timezone;
   the roll-ups this page is for (store x FY, FY x week, store x month) read as
   a table, not as a tree. Adding it later means adding `path` here and passing
   mode='tree' on the page — GroupedGrid already does the rest.

   ONE BUILDER for the grid and the export, so the file and the screen can
   never disagree about what "grouped by STORE and FY" means.
   ========================================================================= */

/* Past this many groups it is a data dump, not a report. The response still
   carries page 1 with an advisory — the same call transferInMonth makes, and
   for the same reason: a 413 and an empty screen tells the operator nothing. */
const GROUP_ROW_CAP    = 50000;
const GROUP_PAGE_MAX   = 500;
const GROUP_EXPORT_CAP = 200000;

/* A dimension is a column unless it declares its own SQL. LYSP's MONTH,
   CAL_YEAR and CAL_MONTH_NO are derived from CAL_DATE, which is the table's
   only date — see the `group` block on 'lysp-master'. */
const dimExpr = (key, d) => d.sql || sf.q(key);
/* ORDER BY inside a GROUP BY query: the dimension's own `orderSql` (always an
   aggregate, so it is legal whatever the grouping) or the grouped expression
   itself, which is legal because it IS a grouping key. */
const dimOrder = (key, d) => d.orderSql || dimExpr(key, d);

function parseJsonParam(raw) {
  if (!raw) return {};
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
  } catch (_) { return {}; }
}

/* The one place the grouped SELECT is built. Throws badRequest for an unknown
   dimension or measure rather than dropping it: a roll-up that quietly loses a
   level produces numbers that look right and are not. */
function buildGroupSql(c, query, cols) {
  const G = c.group;
  const tbl = readFrom(c);

  const askedDims = String(query.groupCols || query.group_cols || '')
    .split(',').map(t => t.trim()).filter(Boolean);
  const dims = askedDims.length ? [...new Set(askedDims)] : [...((G.defaults || {}).dims || [])];
  if (!dims.length) throw badRequest('groupCols is required — name at least one column to group by.');
  const badDims = dims.filter(k => !Object.prototype.hasOwnProperty.call(G.dims, k));
  if (badDims.length) {
    throw badRequest(`Not groupable: ${badDims.join(', ')}. Groupable columns are `
                   + `${Object.keys(G.dims).join(', ')}.`);
  }

  const askedMets = String(query.measures || '').split(',').map(t => t.trim()).filter(Boolean);
  const badMets = askedMets.filter(k => !Object.prototype.hasOwnProperty.call(G.measures, k));
  if (badMets.length) {
    throw badRequest(`Not a measure of this table: ${badMets.join(', ')}. Measures are `
                   + `${Object.keys(G.measures).join(', ')}.`);
  }
  const mets = askedMets.length
    ? [...new Set(askedMets)]
    : [...((G.defaults || {}).measures || Object.keys(G.measures))];

  /* The GROUPED grid has its own per-column filter row, and its keys are
     dimension and MEASURE names — not necessarily table columns. Three
     destinations, decided here rather than guessed at in SQL:
       · a derived dimension  -> a WHERE clause on its expression, which
         colFilterClauses could not build because there is no such column;
       · a measure            -> HAVING, because it does not exist until after
         the GROUP BY;
       · a real column        -> handed to buildWhere untouched, so it behaves
         exactly as it does on the detail grid.
     Nothing is silently dropped: a key that is none of the three is not a
     filter anyone could have set from this page. */
  const gridFilters = parseJsonParam(query.colFilters);
  const extra = [];          // WHERE clauses this builder owns
  const having = [];         // HAVING clauses (filters on an aggregate)
  const extraBinds = {};
  const passThrough = {};
  let gb = 0;
  for (const [name, vals] of Object.entries(gridFilters)) {
    if (!Array.isArray(vals) || !vals.length) continue;
    const isDim = Object.prototype.hasOwnProperty.call(G.dims, name);
    const isMet = !isDim && Object.prototype.hasOwnProperty.call(G.measures, name);
    if (!isDim && !isMet) {
      if (realCol(cols, name)) passThrough[name] = vals;
      continue;
    }
    const expr = isDim ? dimExpr(name, G.dims[name]) : G.measures[name].sql;
    const list = vals.map(v => (v === null || v === undefined ? '' : String(v)));
    const real = list.filter(v => v !== '');
    const bits = [];
    if (real.length) {
      const ph = real.map(v => { const k = `gb${gb++}`; extraBinds[k] = v; return `@${k}`; });
      bits.push(`CAST(${expr} AS VARCHAR) IN (${ph.join(', ')})`);
    }
    if (list.some(v => v === '')) bits.push(`(${expr} IS NULL OR CAST(${expr} AS VARCHAR) = '')`);
    if (bits.length) (isDim ? extra : having).push(`(${bits.join(' OR ')})`);
  }

  /* The page's OWN filters (the panel, the detail grid's column filters and
     the search box) travel on the same request and go through buildWhere, so
     switching to Grouped answers the question already on screen instead of
     silently widening it to the whole table. */
  const ownCf = parseJsonParam(query.col_filters);
  const mergedCf = { ...ownCf, ...passThrough };
  const q2 = { ...query };
  if (Object.keys(mergedCf).length) q2.col_filters = JSON.stringify(mergedCf);
  else delete q2.col_filters;

  const { where, binds } = buildWhere(c, q2, { cols, extra });
  Object.assign(binds, extraBinds);

  const dimSel  = dims.map(k => `${dimExpr(k, G.dims[k])} AS ${sf.q(k)}`);
  const metSel  = mets.map(k => `${G.measures[k].sql} AS ${sf.q(k)}`);
  const groupBy = `GROUP BY ${dims.map(k => dimExpr(k, G.dims[k])).join(', ')}`;
  const havingSql = having.length ? `HAVING ${having.join(' AND ')}` : '';

  /* Sort: a dimension or a chosen measure. The dimensions are ALWAYS appended
     as tiebreakers — without them LIMIT/OFFSET over a non-unique sort can
     repeat a group on one page and skip it on the next. */
  const dir = String(query.sortDir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const sortKey = String(query.sortBy || '').trim();
  const tie = dims.map(k => `${dimOrder(k, G.dims[k])} ASC`);
  let orderBy = tie;
  if (sortKey && Object.prototype.hasOwnProperty.call(G.dims, sortKey)) {
    const e = dimOrder(sortKey, G.dims[sortKey]);
    orderBy = [`${e} ${dir} NULLS LAST`, ...tie.filter(t => t !== `${e} ASC`)];
  } else if (sortKey && Object.prototype.hasOwnProperty.call(G.measures, sortKey)) {
    orderBy = [`${G.measures[sortKey].sql} ${dir} NULLS LAST`, ...tie];
  }

  const selectList = [...dimSel, ...metSel].join(', ');
  const orderList = orderBy.join(', ');

  return {
    dims, mets, binds,
    /* A filter on a MEASURE changes which groups survive, and the grand total
       below is taken over the rows, not over the groups — so with a HAVING in
       force the two would describe different populations. Rather than print a
       total that does not match the rows above it, it is withheld and the
       client is told why. */
    totalsNA: having.length > 0,
    forPage: (page, pageSize) => `
      SELECT ${selectList},
             COUNT(*) OVER () AS "_TOTAL_ROWS"
      FROM ${tbl} ${where}
      ${groupBy}
      ${havingSql}
      ORDER BY ${orderList}
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
    /* The grand total is the SAME measures with no GROUP BY — one line that
       describes every row in scope. A footer summing the visible page would
       disagree with itself the moment anyone turned a page. */
    forTotals: () => `SELECT ${metSel.join(', ')} FROM ${tbl} ${where}`,
    forExport: (cap) => `
      SELECT ${selectList}
      FROM ${tbl} ${where}
      ${groupBy}
      ${havingSql}
      ORDER BY ${orderList}
      LIMIT ${cap}`,
  };
}

/* ── GET /:slug/group — the paged roll-up ─────────────────────────────────── */
async function handleGroup(req, res) {
  const c = cfg(req.params.slug);
  if (!c.group) return res.status(404).json({ error: `${req.params.slug} has no grouped view.` });

  const cols  = await silverCols(c);
  const built = buildGroupSql(c, req.query, cols);

  const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(GROUP_PAGE_MAX, Math.max(1, parseInt(req.query.pageSize, 10) || 200));

  /* NO PREFLIGHT COUNT. COUNT(*) OVER () on the page query yields the true
     group count, and the wire is bounded by LIMIT from the first request — so
     one warehouse query instead of two, which on a SMALL-only warehouse where
     queries queue is the difference that is actually felt. */
  const wantTotals = !built.totalsNA && String(req.query.totals ?? '1') !== '0';
  const [rows, totalsRows] = await Promise.all([
    sf.query(built.forPage(page, pageSize), built.binds),
    wantTotals ? sf.query(built.forTotals(), built.binds) : Promise.resolve([]),
  ]);

  const total = rows.length ? Number(rows[0]._TOTAL_ROWS) : 0;
  const clean = rows.map(r => { const o = { ...r }; delete o._TOTAL_ROWS; return o; });

  res.json({
    rows: clean,
    total,
    page,
    pageSize,
    totals: wantTotals ? (totalsRows[0] || null) : null,
    totalsNA: built.totalsNA,
    groupBy: built.dims,
    measures: built.mets,
    hasChildren: false,          // flat only — see the note above
    tooWide: total > GROUP_ROW_CAP
      ? { rows: total, cap: GROUP_ROW_CAP,
          hint: 'Remove a group column, narrow the filters, or use Excel export.' }
      : null,
  });
}

/* ── GET /:slug/group-meta — the picker's vocabulary ───────────────────────
   Served from the SAME map the SQL is built from, so a column can never be
   offered in the bar and then refused by the query. */
function handleGroupMeta(req, res) {
  const c = cfg(req.params.slug);
  if (!c.group) return res.status(404).json({ error: `${req.params.slug} has no grouped view.` });
  const G = c.group;
  res.json({
    dims: Object.entries(G.dims).map(([key, d]) => ({ key, label: d.label || key.replace(/_/g, ' ') })),
    measures: Object.entries(G.measures).map(([key, m]) => ({
      key, label: m.label || key.replace(/_/g, ' '), agg: m.agg || 'sum', hint: m.hint,
    })),
    defaults: G.defaults || { dims: [], measures: [] },
    rowCap: GROUP_ROW_CAP,
    pageMax: GROUP_PAGE_MAX,
    exportCap: GROUP_EXPORT_CAP,
  });
}

/* ── GET /:slug/group-export — the roll-up as .xlsb ────────────────────────
   .xlsb, not the CSV transferInMonth streams, because this page's other
   download is .xlsb and an operator should not get two different file types
   from two buttons three inches apart. Capped, and the cap is STATED in the
   file rather than producing a short one that reads as the whole answer. */
async function handleGroupExport(req, res) {
  const c = cfg(req.params.slug);
  if (!c.group) return res.status(404).json({ error: `${req.params.slug} has no grouped view.` });
  const XLSX = require('xlsx');

  const cols  = await silverCols(c);
  const built = buildGroupSql(c, req.query, cols);
  const rows  = await sf.query(built.forExport(GROUP_EXPORT_CAP), built.binds);

  const keys = [...built.dims, ...built.mets];
  const head = keys.map(k => (c.group.dims[k] || c.group.measures[k]).label || k);
  const out = rows.map(r => {
    const o = {};
    keys.forEach((k, i) => { o[head[i]] = r[k] ?? ''; });
    return o;
  });
  if (rows.length >= GROUP_EXPORT_CAP) {
    const t = {};
    head.forEach((h, i) => { t[h] = i === 0 ? `TRUNCATED at ${GROUP_EXPORT_CAP} groups — narrow the grouping or the filters` : ''; });
    out.push(t);
  }

  const sheet = c.group.sheet || `${c.sheet} Grouped`;
  const ws = XLSX.utils.json_to_sheet(out, { header: head });
  ws['!cols'] = head.map(h => ({ wch: Math.max(12, h.length + 2) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheet.slice(0, 31));
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsb' });
  res.setHeader('Content-Type', 'application/vnd.ms-excel.sheet.binary.macroEnabled.12');
  res.setHeader('Content-Disposition',
    `attachment; filename="${sheet.replace(/ /g, '_')}_${built.dims.join('-')}.xlsb"`);
  res.send(buf);
}

/* ── GET /:slug/sample — the template, PRE-FILLED FROM THE TABLE ───────────
   Emits the columns a file may supply — Bronze ∩ Silver, minus load metadata —
   and, WHEN THE REQUEST CARRIES FILTERS, the real rows behind those filters,
   so the file can be edited and uploaded straight back.

   WHY IT IS NOT A BLANK HEADER ROW ANY MORE, and why it is not dummy data:

     * NOBODY CAN HAND-TYPE THIS FORMAT. LYSP alone is 10 interlocking columns —
       FY as '2026-27', CAL_YEAR_WK, FY_FY_WK, week start/end and the two LY
       dates — over 365 rows per store per year. Operators were building the
       file by hand from a data dump because the Template could not help.
     * DUMMY ROWS WOULD BE ACTIVELY DANGEROUS. Every one of these uploaders is
       an upsert; several tables have no delete at all. A template carrying
       plausible-looking fake rows that someone uploads unedited INSERTS that
       junk into a shared master — for LYSP, the calendar spine
       SP_AKS_MTH_REF_LOAD reads. A header-only file cannot do that, and neither
       can real rows: re-uploading them unedited is a no-op upsert.
     * IT MAKES THE ROUND TRIP THE SUPPORTED WORKFLOW. With loadedCols honoured
       in aksPromote, "download the rows I care about, change one column, upload"
       now leaves every other column alone. This is the download half of that.

   BRONZE ∩ SILVER, not Bronze alone: a Bronze-only column cannot be populated
   from Silver and is noise in the header. That is what dropped `ID` from the
   LYSP template, whose presence produced the confusing "Unused table column(s):
   ID" line on an unrelated rejection.

   DATES ARE EMITTED AS 'YYYY-MM-DD' TEXT, from LOCAL components. Deliberate:
   the driver hands back a Date at local midnight, and both a serial written
   through a UTC-based converter and this router's own .xlsb export
   (toLocaleDateString('en-IN') -> '12/8/2024') are ambiguous on re-read — the
   day/month swap in ref_sf_copy_date_auto_century. An ISO string matches
   coerce()'s exact regex on the way back in, so a round trip cannot shift a date.

   NO FILTERS AT ALL -> header only, exactly as before. Clicking Template on an
   unfiltered page means "give me the empty format", and it is also what keeps a
   550k-row table from trying to become a spreadsheet.
   ------------------------------------------------------------------------- */
const TEMPLATE_MAX_ROWS = 25000;

async function handleSample(req, res) {
  const c = cfg(req.params.slug);
  const XLSX = require('xlsx');

  const [bronzeInfo, silverList] = await Promise.all([
    sf.columnsOf(sf.SCHEMA.BRONZE, c.spec.bronze),
    silverCols(c),
  ]);
  const silverSet = new Set(silverList.map(n => n.toUpperCase()));
  const SKIP = new Set(['LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY', 'CREATED_AT', 'UPDATED_AT']);
  // Bronze spelling is what the loader matches headers against — keep it
  // verbatim, spaces and all ("LYSM DATE").
  let cols = bronzeInfo
    .map(x => x.COLUMN_NAME)
    .filter(n => !SKIP.has(n.toUpperCase()) && silverSet.has(n.toUpperCase()));

  cols = pickFileCols(c, cols);
  const dateCols = new Set(bronzeInfo
    .filter(x => String(x.DATA_TYPE || '').toUpperCase() === 'DATE')
    .map(x => x.COLUMN_NAME.toUpperCase()));

  // Only the table's own declared filters / search count as "scoped"; paging
  // and column-picker params must not turn Template into a data dump.
  const scoped = Object.keys(c.filters || {}).some(p => {
    const v = req.query[p];
    return v !== undefined && v !== null && v !== '';
  }) || !!(req.query.search || '').toString().trim();

  let rows = [];
  let total = 0;
  if (scoped) {
    const { where, binds } = buildWhere(c, req.query, { cols: silverList });
    const tbl = readFrom(c);
    total = Number(await sf.scalar(`SELECT COUNT(*) FROM ${tbl} ${where}`, binds));
    if (total > TEMPLATE_MAX_ROWS) {
      return res.status(400).json({
        error: `That filter matches ${total.toLocaleString('en-IN')} rows; the template is capped at `
             + `${TEMPLATE_MAX_ROWS.toLocaleString('en-IN')}. Narrow it (a fiscal year and a store `
             + `code, say) and download again.`,
      });
    }
    const data = await sf.query(
      `SELECT ${cols.map(sf.q).join(', ')} FROM ${tbl} ${where}
       ORDER BY ${orderByOf(c, silverList, req.query)}
       LIMIT ${TEMPLATE_MAX_ROWS}`, binds);

    const pad = n => String(n).padStart(2, '0');
    const isoLocal = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    rows = data.map(r => cols.map(col => {
      const v = r[col.toUpperCase()];
      if (v === null || v === undefined) return '';
      if (v instanceof Date) return isoLocal(v);
      // A DATE column can also arrive already stringified by the driver.
      if (dateCols.has(col.toUpperCase())) {
        const s = String(v).trim();
        const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
        return m ? `${m[1]}-${m[2]}-${m[3]}` : s;
      }
      return v;
    }));
  }

  /* UNFILTERED, a slug declaring `sample` gets its dummy rows instead of a bare
     header — laid over the LIVE column list, so a column added from the page is in
     the file the moment it exists. A column the literal does not mention is
     filled from its type (sampleCellFor). */
  let isSample = false;
  if (!scoped && c.sample && Array.isArray(c.sample.rows) && c.sample.rows.length) {
    isSample = true;
    const typeOf = new Map(bronzeInfo.map(x => [x.COLUMN_NAME.toUpperCase(), String(x.DATA_TYPE || '').toUpperCase()]));
    // A column SOME dummy row names is one the literal covers: blank where a row
    // leaves it out (OLD_CD on a store that never changed code). Only a column NO
    // row names — i.e. one added since — gets a type-made value.
    const covered = new Set(c.sample.rows.flatMap(sr => Object.keys(sr).map(k => k.toUpperCase())));
    rows = c.sample.rows.map((sr, i) => cols.map(col => {
      const U = col.toUpperCase();
      if (sr[U] !== undefined) return sr[U];
      return covered.has(U) ? '' : sampleCellFor(col, typeOf.get(U), i);
    }));
  }

  const ws = XLSX.utils.aoa_to_sheet([cols, ...rows]);
  ws['!cols'] = cols.map(() => ({ wch: 18 }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, c.sheet);
  /* A column guide as SHEET 2. Safe to ship inside the upload file: every
     uploader reads sheet 1 only (parseBuffer), so this can never be loaded. */
  if (isSample) {
    const meta = await columnMeta(c);
    const byName = new Map(meta.map(m => [m.name.toUpperCase(), m]));
    const guide = [['COLUMN', 'TYPE', 'NOTE'],
      ...cols.map(col => {
        const m = byName.get(col.toUpperCase()) || {};
        return [col, m.kind || '', m.comment || ''];
      }),
      [],
      ['Sheet 1 is the upload. Its rows are DUMMY data: keys starting '
        + `"${c.sample.keyPrefix}" are REFUSED by the uploader, so replace them with real rows first.`],
      ['A new column must exist before a file can carry it: use "Add Column" on the page, then download this sample again.'],
    ];
    const gs = XLSX.utils.aoa_to_sheet(guide);
    gs['!cols'] = [{ wch: 22 }, { wch: 10 }, { wch: 90 }];
    XLSX.utils.book_append_sheet(wb, gs, 'Column Guide');
  }
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const base = c.sheet.replace(/ /g, '_');
  const name = isSample ? `${base}_SAMPLE.xlsx`
    : rows.length ? `${base}_${rows.length}_ROWS.xlsx` : `${base}_TEMPLATE.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.setHeader('X-Aks-Template-Rows', String(rows.length));
  res.send(buf);
}

/* ============================================================================
   WIDE-LAYOUT UPLOADS  (Store Month RXL · Store Week RXL ·
                         Store Month Display · Store Week Display)
   ----------------------------------------------------------------------------
   Four of the thirteen masters are uploaded WIDE: ST CD (+ ST NM / MAJCAT) and
   then ONE COLUMN PER PERIOD — `2025-26-W01`, `APR-2027`, or a bare Excel date
   serial. upload.js unpivots that server-side; the Bronze/Silver tables are LONG
   (ST_CD, FY_YEAR, FY_WEEK, RXL_VALUE). Without the unpivot the mirror rejects
   the documented file for "missing key column FY_WEEK", which is why these four
   pages were placeholders.

   EVERY derivation below is copied from upload.js line for line, including the
   places where the four routes disagree with each other. Where they disagree,
   the disagreement is preserved (see the `monthStyle` and `skipBlankCells` notes
   in TABLES) — "a file that loads on one side must load identically on the
   other" is the requirement, not "the four should finally be consistent".

   ── THE MEASURE BACK-FILL, AND THE WORKAROUND THAT IS NO LONGER NEEDED ──────
   upload.js MERGEs these four tables (:1459, :1574, :1802, :2005). Rows outside
   the file, and the OTHER measure columns of rows inside it, are left alone —
   that is load-bearing: RXL_VALUE and LYSP_RXL arrive in two separate files, as
   do the five STORE_MONTH_DISP measures.

   HISTORY, because the shape of mergeForward() only makes sense with it: the
   registry used to declare all four REPLACE_SCOPE, so this module emulated the
   MERGE in two set-based statements — (1) back-fill the columns the file does
   not carry from Silver, (2) copy every in-scope Silver row the file does not
   mention forward into Bronze — and let the scope replace land the union.

   As of 2026-08-12 the registry declares MODE.MERGE, which is what upload.js
   actually does, so half of that is gone:

     · STEP 1 STAYS, and it is NOT redundant. aksPromote's MERGE sets EVERY
       non-key column from the source, and a one-measure file carries NULL in the
       others. Measured on a clone of SLV_STORE_RXL: a 10-store LYSP file for
       DEC-2026 under a raw MERGE left the table at the right 7,992 rows but
       NULLed RXL_VALUE on all 10 rows it touched (666 -> 656 populated). With
       step 1 the same load gives 7,992 rows and 666 populated — byte for byte
       what the MSSQL MERGE produces.
     · STEP 2 IS SKIPPED for mode='append', which is the default and the only
       mode three of the four tables have. Under MERGE, re-inserting a row into
       Bronze only to upsert it onto itself is a no-op — and an expensive one:
       BRZ_STORE_WEEK_DISP had grown to 23.5M rows against 13.4M in Silver,
       which is that no-op accumulating. It still runs for 'replace' /
       'truncate', where the carried rows are what CLEARS the target measure on
       the in-scope rows the file omits (upload.js:1428 / :1424).

   It is set-based on purpose: SLV_STORE_WEEK_DISP holds 13.4M rows and pulling
   them into Node to build an overlay map is build-status lesson 5 all over again.
   ============================================================================ */

// ── verbatim from upload.js — do not "improve" these ────────────────────────
// upload.js:86
function safeNum(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = parseFloat(val);
  return isNaN(n) ? null : n;
}
// upload.js:1307
function excelSerialToMonthYear(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 1 || n > 99999) return null;
  const MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
  const d = new Date((n - 25569) * 86400000);
  return `${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}
// upload.js:1319 — accepts MMM-YYYY / MMM/YYYY / MMM YYYY / MMMYYYY and the
// 2-digit-year forms, and VALIDATES the month name. store-rxl only.
const MONTH_NAMES = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
function canonicalMonthCol(raw) {
  // A header cell typed as a date reaches here as a Date or as ISO text ("2026-11-01…").
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    const d = new Date(raw.getTime() + 12 * 3600000);        // noon-shift: a local-midnight date never slips a month
    return `${MONTH_NAMES[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
  }
  const iso = String(raw ?? '').trim().match(/^(\d{4})-(\d{2})(?:-\d{2})?(?:[ T].*)?$/);
  if (iso && +iso[2] >= 1 && +iso[2] <= 12) return `${MONTH_NAMES[+iso[2] - 1]}-${iso[1]}`;
  const s = String(raw ?? '').trim().toUpperCase();
  const m = s.match(/^([A-Z]{3})[-\/. ]?(\d{2}|\d{4})$/);
  if (m && MONTH_NAMES.includes(m[1])) {
    const yr = m[2].length === 2 ? `20${m[2]}` : m[2];
    return `${m[1]}-${yr}`;
  }
  return excelSerialToMonthYear(raw);
}
// upload.js:1755 — store-month-disp's narrower, unvalidated variant.
function strictMonthCol(raw) {
  const upper = String(raw ?? '').trim().toUpperCase();
  if (/^[A-Z]{3}-\d{4}$/.test(upper))  return upper;
  if (/^[A-Z]{3}\/\d{4}$/.test(upper)) return upper.replace('/', '-');
  return excelSerialToMonthYear(raw);
}
// upload.js:1330
function parseMonthDate(str) {
  const months = { JAN:1,FEB:2,MAR:3,APR:4,MAY:5,JUN:6,JUL:7,AUG:8,SEP:9,OCT:10,NOV:11,DEC:12 };
  const parts = str.toUpperCase().trim().split(/[-\/]/);
  if (parts.length !== 2) return null;
  const mon = months[parts[0]], yr = parseInt(parts[1]);
  if (!mon || isNaN(yr)) return null;
  return new Date(yr, mon - 1, 1);
}
// upload.js:1534 — "2025-26-W01" -> { fy_year: "2025-26", fy_week: 1 }.
// The greedy `(.+)` means the FY part may itself contain hyphens; the week must
// be 1..53 or the whole column is rejected with "Cannot parse week key".
function parseWeekKey(str) {
  const m = String(str).trim().match(/^(.+)-W(\d+)$/i);
  if (!m) return null;
  const fy_week = parseInt(m[2], 10);
  if (isNaN(fy_week) || fy_week < 1 || fy_week > 53) return null;
  return { fy_year: m[1].trim(), fy_week };
}

/* ── Parsing a WIDE file ────────────────────────────────────────────────────
   Headers must survive VERBATIM: the narrow parser's normHeader() turns
   `2025-26-W01` into `2025_26_W01` and `APR-2027` into `APR_2027`, and neither
   parseWeekKey nor the month matchers would then recognise a single column.

   Header text vs cell values: the live parser (utils/excelWorkerThread.js) takes
   headers from ExcelJS `cell.text` — the DISPLAYED string, trimmed — while data
   cells keep their raw types so safeNum() sees a number, not "1,234". SheetJS's
   `w` (formatted) / `v` (raw) pair reproduces both halves: `w` for the header
   row, raw for the body. Reading the body with raw:false instead would hand
   parseFloat("1,234") and silently load 1.
   ------------------------------------------------------------------------- */
function parseWideBuffer(buf, fileName) {
  if (/\.csv$/i.test(fileName || '')) {
    const p = parseCsvRaw(buf);
    return { ...p, kind: 'csv' };
  }
  const XLSX = require('xlsx');
  // cellDates:false so a date-formatted header keeps a serial in `v` and its
  // display text in `w` — excelSerialToMonthYear() is the fallback for the
  // files that carry no format. Only sheet one (the only sheet read) is parsed
  // and cellHTML:false drops the unused .h strings; values unchanged. Not dense
  // and cellText stays on: the header loop below reads cells by address and
  // uses cell.w.
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: false, cellHTML: false, sheets: 0 });
  const ws = wb.Sheets[wb.SheetNames[0]];
  if (!ws || !ws['!ref']) return { headers: [], rows: [], kind: 'xlsx' };
  const ref = XLSX.utils.decode_range(ws['!ref']);
  const headers = [];
  for (let C = ref.s.c; C <= ref.e.c; C++) {
    const cell = ws[XLSX.utils.encode_cell({ r: ref.s.r, c: C })];
    if (cell == null || cell.v == null) { headers.push(''); continue; }
    headers.push(String(cell.w != null ? cell.w : cell.v).trim());
  }
  const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: false });
  return { headers, rows: aoa.slice(1), kind: 'xlsx' };
}

// CSV with the ORIGINAL header text (only trimmed), mirroring csv-parser's
// mapHeaders: ({header}) => header.trim().
function parseCsvRaw(buf) {
  const text = buf.toString('utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n').filter(l => l.trim() !== '');
  if (!lines.length) return { headers: [], rows: [] };
  const split = (line) => {
    const out = []; let cur = ''; let q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') q = false;
        else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === ',') { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out;
  };
  return { headers: split(lines[0]).map(h => h.trim()), rows: lines.slice(1).map(split) };
}

/* ── Which headers are period columns ───────────────────────────────────────
   upload.js reads `Object.keys(rows[0])` — the keys of the FIRST DATA ROW, not
   the header list. That matters and is reproduced exactly:

     · CSV  (csv-parser) gives every header a key even when the cell is blank,
       so every column is considered.
     · XLSX (ExcelJS worker) SKIPS blank cells, so a period whose first data row
       happens to be empty is DROPPED FOR THE WHOLE FILE.

   The second is a real defect in the original — a sparse file silently loses
   whole months — but reproducing it is the requirement here. It is reported
   rather than quietly fixed, because "fixing" it would make a file load more
   rows on the mirror than on SQL Server.
   ------------------------------------------------------------------------- */
function candidateHeaders(headers, rows, kind) {
  if (kind === 'csv' || !rows.length) return headers.filter(h => h !== '');
  const first = rows[0] || [];
  return headers.filter((h, i) => {
    if (h === '') return false;
    const v = first[i];
    return v !== null && v !== undefined && v !== '';
  });
}

/**
 * Unpivot a wide sheet into the LONG rows Bronze expects.
 * Returns { records, errors, periodCount, rowCount, periodKeys }.
 */
function buildWideRecords(c, parsed, fieldCol) {
  const w = c.wide;
  const { headers, rows, kind } = parsed;
  const idx = new Map(headers.map((h, i) => [h, i]));
  const idxU = new Map(headers.map((h, i) => [String(h).trim().toUpperCase(), i]));
  const idSet = new Set(w.idCols);

  /* `sparseMonths`: every header is a candidate, not only those filled on the first
     data row. A month header is recognised by its NAME anyway, so this cannot pull
     in a non-month column — it only stops a month whose first row is blank from
     being dropped for the whole file (the ExcelJS quirk described above). */
  const cands = (w.sparseMonths ? headers.filter(h => h !== '' && h != null) : candidateHeaders(headers, rows, kind))
    .filter(h => !idSet.has(String(h).toLowerCase().trim()));

  // header -> canonical period value(s)
  const periodMap = [];
  const errors = [];
  for (const h of cands) {
    if (w.period === 'week') {
      const p = parseWeekKey(h);
      // upload.js pushes this error ONCE PER ROW; here it is once per column.
      // Same text, and the response only ever shows the first 20.
      if (!p) { errors.push(`Cannot parse week key "${h}"`); continue; }
      periodMap.push({ header: h, i: idx.get(h), vals: { FY_YEAR: p.fy_year, FY_WEEK: p.fy_week } });
    } else {
      const my = (w.monthStyle === 'strict' ? strictMonthCol(h) : canonicalMonthCol(h));
      if (!my) continue;                       // not a month column — ignored, as in upload.js
      periodMap.push({ header: h, i: idx.get(h), vals: { MONTH_YEAR: my, MONTH_DATE: parseMonthDate(my) } });
    }
  }

  if (w.period === 'month' && periodMap.length === 0) {
    // upload.js:1398 returns 400 with this exact shape for store-rxl. The
    // store-month-disp route has no such guard and would simply load nothing;
    // failing loudly there too is the one place a louder answer is safer than
    // a copy, and it cannot turn a good file into a bad one.
    const e = new Error(
      `No month columns recognised. Expected headers like APR-2026 or APR-26 — found: `
      + `${cands.slice(0, 12).join(', ') || '(none)'}`);
    e.status = 400;
    throw e;
  }

  const records = [];
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const key = {};
    let bad = false;
    for (const k of w.rowKeys) {
      let v = '';
      for (const src of k.from) {
        const i = idx.has(src) ? idx.get(src) : idxU.get(src.toUpperCase());
        if (i !== undefined && row[i] !== null && row[i] !== undefined && row[i] !== '') { v = row[i]; break; }
      }
      v = v.toString().trim();
      if (!v) { errors.push(`Row ${r + 2}: ${k.label} missing`); bad = true; break; }
      key[k.col] = v;
    }
    if (bad) continue;

    for (const p of periodMap) {
      const val = safeNum(row[p.i]);
      if (w.skipBlankCells && (val === null || val === undefined)) continue;
      records.push({ ...key, ...p.vals, [fieldCol]: val });
    }
  }

  return { records, errors, periodCount: periodMap.length, rowCount: rows.length };
}

/**
 * The COMPACT file (wide.compact, field 'all'): every measure in one sheet.
 *   two header rows  row 1 = month (merged / blank cells take the month to their left),
 *                    row 2 = measure name (FIX, DISP Q, DISP V, ST MODEL FIX ...)
 *   one header row   'Nov-26 FIX', 'FIX Nov-26', 'NOV-2026_DISP_Q' ...
 * One record per key x month with every measure the file has; a blank cell is NULL
 * here and keeps the table's value (mergeForward's COALESCE). A key x month with
 * every cell blank is skipped. Returns buildWideRecords' shape + fieldCols.
 */
function buildCompactRecords(c, parsed) {
  const w = c.wide;
  const { headers, rows } = parsed;
  const norm = s => String(s == null ? '' : s).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const measureOf = (s) => {
    const n = norm(s);
    if (!n) return null;
    for (const [col, al] of Object.entries(w.compact)) if (al.includes(n)) return col;
    return null;
  };
  const MON = /([A-Za-z]{3,9}[\s\-/.']*\d{2,4}|\d{4}-\d{2}(?:-\d{2})?)/;
  const monthOfText = (s) => {
    const t = String(s == null ? '' : s).trim().replace(/^([A-Za-z]{3})[A-Za-z]*/, '$1');   // November-26 -> Nov-26
    if (!t) return null;
    if (/^\d+(\.\d+)?$/.test(t)) return excelSerialToMonthYear(t);   // a date-typed header cell without a format
    const my = canonicalMonthCol(t);
    return my && /^[A-Z]{3}-\d{4}$/.test(my) ? my : null;
  };
  const splitOne = (h) => {   // 'Nov-26 FIX' / 'FIX Nov-26'
    const t = String(h == null ? '' : h).trim();
    let m = t.match(new RegExp(`^${MON.source}[\\s_\\-|:]+(.+)$`));
    if (m) { const my = monthOfText(m[1]); const col = measureOf(m[2]); if (my && col) return { my, col }; }
    m = t.match(new RegExp(`^(.+?)[\\s_\\-|:]+${MON.source}$`));
    if (m) { const my = monthOfText(m[2]); const col = measureOf(m[1]); if (my && col) return { my, col }; }
    return null;
  };
  const isId = h => w.idCols.includes(String(h == null ? '' : h).toLowerCase().trim());

  // which layout: two header rows when row 2 carries measure names
  const row2 = rows[0] || [];
  const nMeasure = row2.filter(v => measureOf(v)).length;
  const nFilled = row2.filter(v => v != null && String(v).trim() !== '').length;
  const twoRow = nMeasure > 0 && nMeasure >= nFilled / 2;
  const cols = [];   // { i, my, col }
  if (twoRow) {
    let cur = null;
    for (let i = 0; i < Math.max(headers.length, row2.length); i++) {
      const h = headers[i];
      if (h != null && h !== '') cur = isId(h) ? null : (monthOfText(h) || null);
      const col = measureOf(row2[i]);
      if (cur && col) cols.push({ i, my: cur, col });
    }
  } else {
    headers.forEach((h, i) => { const p = splitOne(h); if (p) cols.push({ i, ...p }); });
  }
  if (!cols.length) {
    throw badRequest('No month x measure columns recognised. Use header row 1 = month (Nov-26), row 2 = '
      + 'FIX / DISP Q / DISP V / ST MODEL FIX under it - or one header row like "Nov-26 FIX".');
  }
  const seen = new Set();
  for (const x of cols) {
    const k = `${x.my}|${x.col}`;
    if (seen.has(k)) throw badRequest(`${x.col} for ${x.my} appears twice in the header.`);
    seen.add(k);
  }

  // id columns: by name in row 1, else in row 2 (a two-row file may put them there)
  const findId = (from) => {
    for (const hdr of [headers, twoRow ? row2 : []]) {
      const u = hdr.map(h => String(h == null ? '' : h).trim().toUpperCase());
      for (const src of from) { const i = u.indexOf(src.toUpperCase()); if (i >= 0) return i; }
    }
    return -1;
  };
  const keyIdx = w.rowKeys.map(k => ({ ...k, i: findId(k.from) }));
  const missing = keyIdx.filter(k => k.i < 0).map(k => k.label);
  if (missing.length) throw badRequest(`Column ${missing.join(', ')} not found in the header.`);

  const fieldCols = w.measures.filter(m => cols.some(x => x.col === m));
  const months = [...new Set(cols.map(x => x.my))];
  const body = twoRow ? rows.slice(1) : rows;
  const firstLine = twoRow ? 3 : 2;
  const records = [];
  const errors = [];
  for (let r = 0; r < body.length; r++) {
    const row = body[r] || [];
    if (!row.some(v => v != null && String(v).trim() !== '')) continue;
    const key = {};
    let bad = false;
    for (const k of keyIdx) {
      const v = row[k.i] == null ? '' : String(row[k.i]).trim();
      if (!v) { errors.push(`Row ${r + firstLine}: ${k.label} missing`); bad = true; break; }
      key[k.col] = v;
    }
    if (bad) continue;
    for (const my of months) {
      const rec = { ...key, MONTH_YEAR: my, MONTH_DATE: parseMonthDate(my) };
      let any = false;
      for (const m of fieldCols) rec[m] = null;
      for (const x of cols) {
        if (x.my !== my) continue;
        const v = safeNum(row[x.i]);
        if (v !== null) { rec[x.col] = v; any = true; }
      }
      if (any) records.push(rec);
    }
  }
  return { records, errors, periodCount: months.length, rowCount: body.length, fieldCols };
}

/* ── The pre-promote measure back-fill (see the header note) ─────────────────
   Set-based statements against Bronze, both scoped to THIS load:
     1. ALWAYS — back-fill the measure columns the file does not carry from
        Silver, for keys that already exist there. Without this the promote's
        MERGE would set them to NULL, because a MERGE writes every non-key
        column and a one-measure file only has one of them.
     2. ONLY when `carryUntouched` — copy forward the in-scope Silver rows the
        file does not mention. This exists for mode 'replace' / 'truncate',
        where those rows must come back with the TARGET measure CLEARED
        (upload.js:1428 / :1424). Under MODE.MERGE and mode 'append' it is a
        no-op — the promote leaves unmentioned rows alone by construction — so
        the caller switches it off and Bronze stops accumulating copies.
   ------------------------------------------------------------------------- */
async function mergeForward(c, { loadId, nowIso, fileName, user, fieldCol, fieldCols, keepBlank, scopeCol, scopeVals, clearTarget, carryUntouched }) {
  const inFile = fieldCols && fieldCols.length ? fieldCols : [fieldCol];
  const w = c.wide;
  const B = `${sf.SCHEMA.BRONZE}.${c.spec.bronze}`;
  const S = `${sf.SCHEMA.SILVER}.${c.spec.silver}`;
  const keyCols = c.spec.key.map(k => k.toUpperCase());
  const upperSet = new Set((c.spec.upper || []).map(x => x.toUpperCase()));

  // Bronze holds the file's raw text; Silver holds it TRIMmed and UPPERed by the
  // promote. Joining them raw would miss every row whose case or padding differs
  // — the same class of bug as the ' 2026-27 ' FY that once doubled a plan.
  const norm = (side, col) => {
    const id = `${side}.${sf.q(col)}`;
    if (!upperSet.has(col)) return id;
    return `UPPER(TRIM(${id}))`;
  };
  const keyJoin = keyCols.map(k => `${norm('b', k)} = ${norm('s', k)}`).join(' AND ');

  const carryCols = w.measures.filter(m => !inFile.includes(m));
  const binds = { loadId };
  const scopeIn = scopeVals.map((v, i) => { binds[`sc${i}`] = v; return `@sc${i}`; }).join(', ');

  // 1. back-fill — CREATED_AT rides along so an existing row keeps its birth date.
  const setList = [
    ...carryCols.map(m => `${sf.q(m)} = s.${sf.q(m)}`),
    // compact file: a blank cell of a measure the file HAS keeps the table's value
    ...(keepBlank ? inFile.map(m => `${sf.q(m)} = COALESCE(b.${sf.q(m)}, s.${sf.q(m)})`) : []),
    'CREATED_AT = COALESCE(s.CREATED_AT, b.CREATED_AT)',
  ];
  if (setList.length) {
    await sf.query(
      `UPDATE ${B} b
          SET ${setList.join(', ')}
         FROM ${S} s
        WHERE b.LOAD_ID = @loadId AND ${keyJoin}`, binds);
  }

  // 2. copy forward the untouched rows of the scope — only when asked.
  if (!carryUntouched) return;
  const target = clearTarget ? 'NULL' : `s.${sf.q(fieldCol)}`;
  const cols = [...keyCols, ...w.periodCols.filter(p => !keyCols.includes(p)),
                ...w.measures, 'CREATED_AT', 'UPDATED_AT',
                'LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY'];
  const selects = cols.map(col => {
    if (col === 'LOAD_ID')   return '@loadId';
    if (col === 'LOAD_TS')   return '@ts';
    if (col === 'SRC_FILE')  return '@file';
    if (col === 'LOADED_BY') return '@by';
    if (col === fieldCol)    return target;
    return `s.${sf.q(col)}`;
  });
  const carryBinds = { ...binds, ts: nowIso, file: fileName, by: user };
  await sf.query(
    `INSERT INTO ${B} (${cols.map(sf.q).join(', ')})
     SELECT ${selects.join(', ')}
       FROM ${S} s
      WHERE s.${sf.q(scopeCol)} IN (${scopeIn})
        AND NOT EXISTS (
              SELECT 1 FROM ${B} b
               WHERE b.LOAD_ID = @loadId AND ${keyJoin})`, carryBinds);
}

/**
 * The whole wide-upload contract. Shared by the synchronous route and the
 * background job, so the two cannot drift.
 * @param job optional progress object, mutated in place (store-week-disp).
 */
async function runWideUpload(c, { buffer, fileName, body, user, job }) {
  const w = c.wide;
  const started = Date.now();

  const rawField = String((body && body.field) || w.defaultField).toLowerCase();
  const isCompact = rawField === 'all' && !!w.compact;   // every measure in one file
  const field  = isCompact ? 'all' : rawField;
  const fieldCol = isCompact ? null : (w.fields[field] || w.fields[w.defaultField]);
  const rawMode  = String((body && body.mode) || 'append').toLowerCase();
  const mode = w.modes && ['append', 'replace', 'truncate'].includes(rawMode) ? rawMode : 'append';

  const loadId = await ops.uploadStart({
    logicalTable: c.logical, module: 'master_data',
    fileName, fileBytes: buffer.length, uploadedBy: user,
    ...(w.logField ? { sheetName: `field=${isCompact ? 'all' : (w.fields[field] ? field : w.defaultField)}` } : {}),
  });

  try {
    if (job) job.stage = 'parsing';
    const parsed = parseWideBuffer(buffer, fileName);
    if (!parsed.headers.length) throw badRequest('The file has no header row.');
    if (job) { job.totalRows = parsed.rows.length; job.stage = 'building'; }

    const built = isCompact ? buildCompactRecords(c, parsed) : buildWideRecords(c, parsed, fieldCol);
    const { records, errors, periodCount, rowCount } = built;
    const fieldCols = isCompact ? built.fieldCols : [fieldCol];
    if (job) {
      job.totalRows = rowCount;
      job.weekCols  = periodCount;
      job.totalRecords = records.length;
      job.processedRecords = records.length;
    }

    const scopeCol  = (c.spec.scopeCols || [])[0];
    const scopeVals = [...new Set(records.map(r => r[scopeCol]).filter(v => v !== null && v !== undefined && v !== ''))];

    // "cleared" is reported by the live route: how many rows had a value in the
    // target column before this upload wiped it. Measured, not guessed.
    let cleared = 0;
    if (mode === 'truncate') {
      cleared = Number(await sf.scalar(
        `SELECT COUNT(*) FROM ${sf.SCHEMA.SILVER}.${c.spec.silver} WHERE ${sf.q(fieldCol)} IS NOT NULL`));
    } else if (mode === 'replace' && scopeVals.length) {
      const b = {}; const inList = scopeVals.map((v, i) => { b[`c${i}`] = v; return `@c${i}`; }).join(', ');
      cleared = Number(await sf.scalar(
        `SELECT COUNT(*) FROM ${sf.SCHEMA.SILVER}.${c.spec.silver}
          WHERE ${sf.q(fieldCol)} IS NOT NULL AND ${sf.q(scopeCol)} IN (${inList})`, b));
    }

    if (job) { job.stage = 'inserting'; job.totalChunks = 1; job.doneChunks = 0; }

    const nowIso = new Date();
    const keyCols = c.spec.key.map(k => k.toUpperCase());
    const loadCols = [...keyCols, ...w.periodCols.filter(p => !keyCols.includes(p)), ...fieldCols,
                      'CREATED_AT', 'UPDATED_AT', 'LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY'];

    const dataRows = records.map(r => loadCols.map(col => {
      switch (col) {
        case 'CREATED_AT': case 'UPDATED_AT': case 'LOAD_TS': return nowIso;
        case 'LOAD_ID':   return loadId;
        case 'SRC_FILE':  return fileName;
        case 'LOADED_BY': return user;
        default:          return r[col] === undefined ? null : r[col];
      }
    }));

    const load = await sf.bulkLoad({
      table: `${sf.SCHEMA.BRONZE}.${c.spec.bronze}`,
      columns: loadCols.map(sf.q),
      rows: dataRows,
    });
    if (job) { job.doneChunks = 1; job.stage = 'merging'; }

    // Back-fill the measures this file does not carry (see the header note).
    // Skipped when there is nothing to scope — an empty file must not resurrect
    // the whole table.
    //
    // carryUntouched is what mode 'replace' / 'truncate' need: the in-scope rows
    // the file omits come back with the target measure NULLed, which is how
    // upload.js:1428 / :1424 clear them. 'append' does not need it at all now the
    // registry mode is MERGE — the promote leaves unmentioned rows alone — so it
    // is off, and Bronze no longer accumulates a copy of the scope per upload.
    if (scopeVals.length) {
      await mergeForward(c, {
        loadId, nowIso, fileName, user, fieldCol, fieldCols, keepBlank: isCompact, scopeCol, scopeVals,
        clearTarget: mode !== 'append',
        carryUntouched: mode !== 'append',
      });
    }

    let report, promoteId;
    try {
      report = await promote.promote(c.logical, { loadId, by: user });
      promoteId = await ops.promoteLog(report, { triggeredBy: 'upload', loadId, operator: user });
    } catch (perr) {
      promoteId = await ops.promoteLog(perr.report || { table: c.logical }, {
        triggeredBy: 'upload', loadId, operator: user, status: 'FAILED', error: perr.message,
      });
      const e = new Error(perr.message);
      e.status = 422; e.report = perr.report || null; e.promoteId = promoteId;
      throw e;
    }

    // upload.js's `truncate` clears the target column across the WHOLE table,
    // not just the file's months. The scope-limited promote cannot express that,
    // so the out-of-scope half is done here, after Silver is consistent.
    let purged = 0;
    if (mode === 'truncate') {
      const b = {}; const inList = scopeVals.map((v, i) => { b[`c${i}`] = v; return `@c${i}`; }).join(', ');
      await sf.query(
        `UPDATE ${sf.SCHEMA.SILVER}.${c.spec.silver}
            SET ${sf.q(fieldCol)} = NULL, UPDATED_AT = CURRENT_TIMESTAMP()
          WHERE ${sf.q(fieldCol)} IS NOT NULL
            ${scopeVals.length ? `AND ${sf.q(scopeCol)} NOT IN (${inList})` : ''}`, b);
    }
    // upload.js:1478 — a column-scoped clear can leave rows with nothing in
    // either measure; sweep those away. `append` never purges.
    if (mode !== 'append' && w.purgeWhere) {
      purged = Number(await sf.scalar(
        `SELECT COUNT(*) FROM ${sf.SCHEMA.SILVER}.${c.spec.silver} WHERE ${w.purgeWhere}`));
      if (purged) {
        await sf.query(`DELETE FROM ${sf.SCHEMA.SILVER}.${c.spec.silver} WHERE ${w.purgeWhere}`);
      }
    }

    await ops.uploadFinish(loadId, {
      status: 'SUCCESS', rowsParsed: records.length, rowsLoaded: load.rowsLoaded,
      promoteId, startedMs: started,
    });

    // Exactly the live response shape — the pages read .success, .stores,
    // .months / .weeks, .field, .mode, .cleared, .purged.
    const out = {
      total: records.length,
      success: records.length,
      failed: 0,
      errors: errors.slice(0, 20),
      status: 'COMPLETED',
      [w.counters.rows]: rowCount,
      [w.counters.periods]: periodCount,
      field,
      aks: {
        loadId, promoteId, mode,
        silverRowsAfter: report.silverRowsAfter,
        replacedScopes: report.replacedScopes ?? null,
        assertions: report.assertions,
        ms: Date.now() - started,
      },
    };
    if (w.modes) { out.mode = mode; out.cleared = cleared; out.purged = purged; }
    return out;
  } catch (err) {
    await ops.uploadFinish(loadId, { status: 'FAILED', error: err.message, startedMs: started });
    err.loadId = loadId;
    throw err;
  }
}

/* ── Background jobs for store-week-disp ────────────────────────────────────
   The live POST answers { jobId } straight away and the page polls
   /store-week-disp/progress/:jobId until status is completed|failed. Answering
   the upload synchronously would leave that poll hanging on a 404 forever, which
   is why the page was a placeholder. The job object carries the SAME field names
   BulkUpload's progress panel reads (stage / totalRows / totalRecords /
   totalChunks / doneChunks), so no frontend change is needed.
   ------------------------------------------------------------------------- */
const wideJobs = new Map();
const JOB_TTL_MS = 60 * 60 * 1000;   // upload.js keeps a finished job for 1 h

function startWideJob(c, { buffer, fileName, body, user }) {
  const jobId = `aks_${c.slug.replace(/-/g, '')}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;   // + random: two uploads in the same ms got ONE job
  const job = {
    stage: 'queued', fileName,
    totalRows: 0, weekCols: 0,
    totalRecords: 0, processedRecords: 0,
    totalChunks: 0, doneChunks: 0,
    status: 'running', result: null, error: null,
  };
  wideJobs.set(jobId, job);

  setImmediate(async () => {
    try {
      job.result = await runWideUpload(c, { buffer, fileName, body, user, job });
      job.stage = 'done';
      job.status = 'completed';
    } catch (err) {
      job.status = 'failed';
      job.error = err.message;
      console.error(`[aks-upload/${c.slug}:${jobId}] FAILED — ${err.message}`);
    }
    setTimeout(() => wideJobs.delete(jobId), JOB_TTL_MS);
  });

  return jobId;
}

/* ── DELETE /:slug — the routes the mirror was missing ──────────────────────
   Product Master offers "Delete All Records"; Store Month RXL offers both a
   per-month delete and a delete-all; Store Month Display offers per-month.
   Without these the buttons 404 at click time, which is why three pages waited.

   BRONZE IS DELETED TOO, and that is the point rather than tidiness. Bronze is
   append-only and `POST /promote/:table` with no LOAD_ID rebuilds Silver from
   ALL of it (build-status lesson 11). Deleting only Silver would mean the next
   re-promote RESURRECTS the rows a user deliberately deleted — the same defect
   that made the mirrored "Append" mode unusable. A delete has to mean deleted.
   ------------------------------------------------------------------------- */
/* Builds the WHERE for a `kind: 'fields'` delete from the table's own field
   list. Shared by the preview and the delete so the number a user is shown and
   the rows that actually go are produced by the SAME predicate — a preview
   built by separate code is a preview that can lie.

   Text comparisons are UPPER(TRIM(...)) so they match on both layers: Silver is
   already conformed, Bronze is raw. Returns `errs` rather than throwing so every
   missing field is reported at once instead of one per round trip. */
function buildDelScope(c, query) {
  const parts = [];
  const binds = {};
  const scope = {};
  const errs  = [];
  let n = 0;

  for (const f of c.del.fields) {
    const raw = String(query[f.param] ?? '').trim();
    if (!raw) {
      if (f.required) {
        errs.push(`${f.label} is required${f.example ? ` (e.g. ${f.example})` : ''}`);
      }
      continue;
    }
    const b = `d${n++}`;

    if (f.type === 'text') {
      binds[b] = raw.toUpperCase();
      parts.push(`UPPER(TRIM(${sf.q(f.col)})) = @${b}`);
      scope[f.param] = binds[b];
      continue;
    }
    if (f.type === 'month') {
      const m = Number(raw);
      if (!Number.isInteger(m) || m < 1 || m > 12) {
        errs.push(`Month must be a whole number 1-12 (got "${raw}")`);
        continue;
      }
      binds[b] = m;
      parts.push(`MONTH(${sf.q(f.dateCol)}) = @${b}`);
      scope[f.param] = m;
      continue;
    }
    if (f.type === 'date') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || !isRealDate(raw)) {
        errs.push(`${f.label} must be a real date as YYYY-MM-DD (got "${raw}")`);
        continue;
      }
      binds[b] = raw;
      parts.push(`${sf.q(f.col)} ${f.op} @${b}::DATE`);
      scope[f.param] = raw;
    }
  }

  if (scope.date_from && scope.date_to && scope.date_from > scope.date_to) {
    errs.push('From date must be on or before To date');
  }
  /* A range outside the chosen month matches nothing. Saying so beats handing
     back "0 rows", which reads as "already empty" rather than "you asked for
     dates that are not in that month". */
  for (const k of ['date_from', 'date_to']) {
    if (scope[k] && scope.month && Number(scope[k].slice(5, 7)) !== scope.month) {
      errs.push(`${k === 'date_from' ? 'From date' : 'To date'} ${scope[k]} is not in month ${scope.month}`);
    }
  }
  if (!parts.length && !errs.length) errs.push('No delete scope was given');

  return { where: `WHERE ${parts.join(' AND ')}`, binds, scope, errs };
}

/* ── GET /:slug/delete-preview — how many rows a delete WOULD remove ───────
   Same predicate as the delete, nothing removed. The page shows this count and
   the date span before enabling the confirm, so "delete April for HD22" is a
   decision made against a number rather than a guess. */
async function handleDeletePreview(req, res) {
  const c = cfg(req.params.slug);
  if (!c.del || c.del.kind !== 'fields') {
    return res.status(400).json({ error: `${c.sheet} has no scoped delete.` });
  }
  const { where, binds, scope, errs } = buildDelScope(c, req.query);
  if (errs.length) return res.status(400).json({ error: errs.join('; '), errors: errs, scope });

  const S = `${sf.SCHEMA.SILVER}.${c.spec.silver}`;
  /* `stores` is the number that matters when Store Code is left blank: "20,790
     rows" does not tell an operator they are about to clear a month for every
     store in the chain, and "across 693 stores" does. */
  const row = await sf.queryOne(
    `SELECT COUNT(*) AS N, COUNT(DISTINCT ST_CD) AS ST,
            TO_VARCHAR(MIN(CAL_DATE)) AS MN, TO_VARCHAR(MAX(CAL_DATE)) AS MX
       FROM ${S} ${where}`, binds);
  res.json({
    rows: Number(row.N), stores: Number(row.ST),
    firstDate: row.MN, lastDate: row.MX,
    allStores: !scope.st_cd, scope,
    silver: c.spec.silver, bronze: c.spec.bronze,
  });
}

async function handleDelete(req, res) {
  const c = cfg(req.params.slug);
  const d = c.del;
  const B = `${sf.SCHEMA.BRONZE}.${c.spec.bronze}`;
  const S = `${sf.SCHEMA.SILVER}.${c.spec.silver}`;

  /* Field-scoped delete. Every field is validated and every one is ANDed, so
     there is no path through this branch that touches a row outside the scope
     the caller named — and no `all=true`, unlike the single-column branch below.

     Bronze goes too, for the reason in this block's header: Bronze is
     append-only and a loadId-less re-promote rebuilds Silver from ALL of it, so
     deleting Silver alone means the next promote RESURRECTS exactly the rows
     someone deliberately removed. Scoped identically, so a delete of April for
     HD22 leaves every other store, month and load untouched. */
  if (d.kind === 'fields') {
    const { where, binds, scope, errs } = buildDelScope(c, req.query);
    if (errs.length) return res.status(400).json({ error: errs.join('; '), errors: errs, scope });

    const pre = await sf.queryOne(
      `SELECT COUNT(*) AS N, COUNT(DISTINCT ST_CD) AS ST FROM ${S} ${where}`, binds);
    const n = Number(pre.N);
    const stores = Number(pre.ST);
    if (n === 0) {
      return res.json({
        success: true, deleted: 0, stores: 0, scope,
        message: 'Nothing matched that scope, so nothing was deleted.',
      });
    }
    await sf.batch([
      { sql: `DELETE FROM ${S} ${where}`, params: binds },
      { sql: `DELETE FROM ${B} ${where}`, params: binds },
    ]);
    return res.json({
      success: true, deleted: n, stores, allStores: !scope.st_cd, scope,
      message: `${n.toLocaleString('en-IN')} row(s) deleted from ${c.sheet} across `
             + `${stores.toLocaleString('en-IN')} store(s) `
             + `(${Object.entries(scope).map(([k, v]) => `${k}=${v}`).join(', ')}`
             + `${scope.st_cd ? '' : ', st_cd=ALL'}). `
             + `Bronze was cleared for the same scope so a re-promote cannot bring them back.`,
    });
  }

  if (d.kind === 'all') {
    const n = Number(await sf.scalar(`SELECT COUNT(*) FROM ${S}`));
    await sf.batch([{ sql: `DELETE FROM ${S}` }, { sql: `DELETE FROM ${B}` }]);
    return res.json({ success: true, message: d.message, deleted: n });
  }

  /* SILVER ONLY — clears the one table the page is showing and leaves Bronze
     alone. Added for article-master on 2026-08-20, asked for in those words.

     THIS IS NOT 'all' WITH A SMALLER BLAST RADIUS, AND THE DIFFERENCE BITES.
     Bronze is append-only and promote() reads ALL of it, so every row this
     removes comes back the next time the table is promoted. That is precisely
     the failure 'all' exists to prevent, which is why 'all' clears both. Any
     caller using this kind MUST say so at the point of the click — otherwise
     someone truncates, sees an empty grid, promotes, and reasonably concludes
     the delete silently failed.

     bronzeKept is returned rather than left implicit so the caller can state the
     number instead of describing the behaviour vaguely. */
  if (d.kind === 'silver') {
    const n = Number(await sf.scalar(`SELECT COUNT(*) FROM ${S}`));
    const b = Number(await sf.scalar(`SELECT COUNT(*) FROM ${B}`));
    await sf.query(`DELETE FROM ${S}`);
    return res.json({
      success: true, message: d.message, deleted: n,
      bronzeKept: b, bronzeTable: c.spec.bronze,
    });
  }

  // The example belongs to the table, not to the handler: this branch serves
  // MONTH_YEAR scopes ('APR-2026') and FY_YEAR scopes ('2026-27'), and a message
  // naming the wrong format is how a caller ends up deleting nothing and
  // believing the scope was empty.
  const eg = d.example || 'APR-2026';
  const wipeAll = String(req.query.all || '').toLowerCase() === 'true';
  if (wipeAll) {
    if (!d.allowAll) return res.status(400).json({ error: `${d.param} param required (e.g. ${eg})` });
    const n = Number(await sf.scalar(`SELECT COUNT(*) FROM ${S}`));
    await sf.batch([{ sql: `DELETE FROM ${S}` }, { sql: `DELETE FROM ${B}` }]);
    return res.json({ success: true, deleted: n, month: 'ALL', scope: 'ALL' });
  }

  const raw = req.query[d.param];
  if (!raw) {
    return res.status(400).json({
      error: d.allowAll
        ? `${d.param} param required (e.g. ${eg}), or all=true to delete every row`
        : `${d.param} param required (e.g. ${eg})`,
    });
  }
  const val = String(raw).trim().toUpperCase();
  const n = Number(await sf.scalar(
    `SELECT COUNT(*) FROM ${S} WHERE ${sf.q(d.col)} = @v`, { v: val }));
  await sf.batch([
    { sql: `DELETE FROM ${S} WHERE ${sf.q(d.col)} = @v`, params: { v: val } },
    { sql: `DELETE FROM ${B} WHERE UPPER(TRIM(${sf.q(d.col)})) = @v`, params: { v: val } },
  ]);
  // `month` is kept verbatim for the two callers that already read it; `scope`
  // is the name that is true for every table using this branch.
  res.json({ success: true, deleted: n, month: val, scope: val });
}

/* ── Store Month Display — MONTH-WISE (horizontal) view (user, 11-Nov-2026) ──
   GET /store-month-disp/wide          one row per ST_CD x MAJCAT, one column per
                                       month for each picked measure, paged.
   GET /store-month-disp/wide-export   ONE measure as CSV in the upload layout
                                       (ST CD, MAJCAT, NOV-2026 …), so a download
                                       can be edited and uploaded straight back.
   Read-only over SLV_STORE_MONTH_DISP: nothing here writes, so no reader of the
   table is affected. Months come from the table itself (MONTH_DATE), never a
   hard-coded list, so a new month loaded tomorrow is a new column tomorrow.
   `search` matches Store / Category only — matching MONTH_YEAR as the long grid
   does would blank every other month's cells on a store x category line.
   Column names are generated here (M_<yyyymm>_<measure>), never taken from the
   request; `sort` is honoured only when it names one of them or a key column. */
const SMD_WIDE_MEASURES = { qty: 'DISP_QTY', value: 'DISP_VALUE', fix: 'BGT_DISP_FIX' };
const SMD_WIDE_MAX_PAGE = 500;

async function smdWideBase(req) {
  const c = cfg('store-month-disp');
  const tbl = readFrom(c);
  const cols = await silverCols(c);
  const { where, binds } = buildWhere({ ...c, searchCols: ['ST_CD', 'MAJCAT'] }, req.query, { cols });
  const months = (await sf.query(
    `SELECT DISTINCT MONTH_DATE, MONTH_YEAR FROM ${tbl} WHERE MONTH_DATE IS NOT NULL ORDER BY MONTH_DATE`))
    .map(r => {
      const d = r.MONTH_DATE instanceof Date ? r.MONTH_DATE.toISOString().slice(0, 10) : String(r.MONTH_DATE).slice(0, 10);
      return { date: d, ym: d.slice(0, 4) + d.slice(5, 7), label: r.MONTH_YEAR };
    });
  return { tbl, where, binds, months };
}

const smdMonthExpr = (m, col, alias) =>
  `MAX(IFF(MONTH_DATE = '${m.date}'::DATE, ${col}, NULL)) AS ${sf.q(alias)}`;

router.get('/store-month-disp/wide', requirePermission(TABLES['store-month-disp'].perm), asyncHandler(async (req, res) => {
  const page  = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(SMD_WIDE_MAX_PAGE, Math.max(1, parseInt(req.query.limit, 10) || 100));
  const picked = String(req.query.measures || 'qty,value,fix').split(',')
    .map(s => s.trim().toLowerCase()).filter(k => SMD_WIDE_MEASURES[k]);
  const measures = picked.length ? [...new Set(picked)] : ['qty'];
  const { tbl, where, binds, months } = await smdWideBase(req);

  const sel = [];
  const columns = [];
  for (const m of months) {
    for (const k of measures) {
      const alias = `M_${m.ym}_${k.toUpperCase()}`;
      sel.push(smdMonthExpr(m, SMD_WIDE_MEASURES[k], alias));
      columns.push({ key: alias, month: m.label, measure: k });
    }
  }
  const allowedSort = new Set(['ST_CD', 'MAJCAT', ...columns.map(x => x.key)]);
  const sortKey = String(req.query.sort || '').toUpperCase();
  const dir = String(req.query.dir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const orderBy = allowedSort.has(sortKey)
    ? `${sf.q(sortKey)} ${dir} NULLS LAST, ST_CD, MAJCAT` : 'ST_CD, MAJCAT';

  const total = Number(await sf.scalar(
    `SELECT COUNT(*) FROM (SELECT 1 FROM ${tbl} ${where} GROUP BY ST_CD, MAJCAT)`, binds));
  const data = await sf.query(
    `SELECT ST_CD, MAJCAT${sel.length ? `, ${sel.join(', ')}` : ''}
       FROM ${tbl} ${where}
      GROUP BY ST_CD, MAJCAT
      ORDER BY ${orderBy}
      LIMIT ${limit} OFFSET ${(page - 1) * limit}`, binds);

  /* Subtotal (user, 12-Nov-2026): one Σ row on top of the grid — every month x measure
     summed over ALL rows the search / filters keep, not just this page. */
  const sumSel = columns.map(x => {
    const m = months.find(mo => `M_${mo.ym}_${x.measure.toUpperCase()}` === x.key);
    return `SUM(IFF(MONTH_DATE = '${m.date}'::DATE, ${SMD_WIDE_MEASURES[x.measure]}, NULL)) AS ${sf.q(x.key)}`;
  });
  const totals = sumSel.length
    ? (await sf.query(`SELECT ${sumSel.join(', ')} FROM ${tbl} ${where}`, binds))[0] || {} : {};
  res.json({ data, total, page, limit, months, measures, columns, totals });
}));

router.get('/store-month-disp/wide-export', requirePermission(TABLES['store-month-disp'].perm), asyncHandler(async (req, res) => {
  const k = String(req.query.measure || 'qty').toLowerCase();
  const col = SMD_WIDE_MEASURES[k];
  if (!col) throw badRequest(`measure must be one of ${Object.keys(SMD_WIDE_MEASURES).join(', ')}`);
  const { tbl, where, binds, months } = await smdWideBase(req);
  const sel = months.map(m => smdMonthExpr(m, col, `M_${m.ym}`));
  const name = { qty: 'display_qty', value: 'display_value', fix: 'fixtures' }[k];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition',
    `attachment; filename="store_month_${name}_${new Date().toISOString().slice(0, 10)}.csv"`);
  const esc = v => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  // Header = the business file's own layout (ST-CD, MAJ-CAT, Nov-26 …), so a download goes
  // straight back in under the same field. NOV-2026 -> Nov-26.
  const monYY = l => { const [mo, y] = String(l).split('-'); return `${mo.charAt(0)}${mo.slice(1).toLowerCase()}-${String(y).slice(-2)}`; };
  res.write(['ST-CD', 'MAJ-CAT', ...months.map(m => monYY(m.label))].join(',') + '\n');
  await sf.stream(
    `SELECT ST_CD, MAJCAT${sel.length ? `, ${sel.join(', ')}` : ''}
       FROM ${tbl} ${where} GROUP BY ST_CD, MAJCAT ORDER BY ST_CD, MAJCAT`, binds,
    (r) => { res.write([r.ST_CD, r.MAJCAT, ...months.map(m => r[`M_${m.ym}`])].map(esc).join(',') + '\n'); },
    { timeout: 900 });
  res.end();
}));

/* ── Store BGT Fix — month-wise view, upload-layout download, per-measure summary ──
   (user, 23-Nov-2026; db-scripts/566). Read-only over SLV_STORE_BGT_FIX, the same
   shape as the Store Month Display routes above but keyed on MAJ_CAT.
   GET /store-bgt-fix/wide?measure=fix|disp_q|disp_v   one measure, months across
   GET /store-bgt-fix/wide-export?measure=…            that measure as the upload CSV
   GET /store-bgt-fix/summary                          per measure: filled rows,
                                                       months, last upload (UPLOAD_LOG) */
const SBF_MEASURES = { fix: 'BGT_FIX', disp_q: 'BGT_DISP_Q', disp_v: 'BGT_DISP_V', st_model_fix: 'ST_MODEL_FIX' };
const SBF_FILE_NAMES = { fix: 'fix', disp_q: 'disp_q', disp_v: 'disp_v', st_model_fix: 'st_model_fix' };

async function sbfBase(req) {
  const c = cfg('store-bgt-fix');
  const tbl = readFrom(c);
  const cols = await silverCols(c);
  const { where, binds } = buildWhere({ ...c, searchCols: ['ST_CD', 'MAJ_CAT'] }, req.query, { cols });
  const months = (await sf.query(
    `SELECT DISTINCT MONTH_DATE, MONTH_YEAR FROM ${tbl} WHERE MONTH_DATE IS NOT NULL ORDER BY MONTH_DATE`))
    .map(r => {
      const d = r.MONTH_DATE instanceof Date ? r.MONTH_DATE.toISOString().slice(0, 10) : String(r.MONTH_DATE).slice(0, 10);
      return { date: d, ym: d.slice(0, 4) + d.slice(5, 7), label: r.MONTH_YEAR };
    });
  return { tbl, where, binds, months };
}
const sbfMeasure = (req) => {
  const k = String(req.query.measure || 'fix').toLowerCase();
  if (!SBF_MEASURES[k]) throw badRequest(`measure must be one of ${Object.keys(SBF_MEASURES).join(', ')}`);
  return k;
};

router.get('/store-bgt-fix/wide', requirePermission(TABLES['store-bgt-fix'].perm), asyncHandler(async (req, res) => {
  const page  = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(SMD_WIDE_MAX_PAGE, Math.max(1, parseInt(req.query.limit, 10) || 100));
  /* measure=all (24-Nov-2026): the COMPACT view — every measure under each month,
     the same layout as the compact (all 4) file. Columns are M_<yyyymm>_<KEY>,
     e.g. M_202611_DISP_Q; one measure keeps the old M_<yyyymm>. */
  const all = String(req.query.measure || '').toLowerCase() === 'all';
  const k = all ? 'all' : sbfMeasure(req);
  const { tbl, where, binds, months } = await sbfBase(req);
  const outCols = all
    ? months.flatMap(m => Object.entries(SBF_MEASURES).map(([mk, c]) => ({ m, col: c, key: `M_${m.ym}_${mk.toUpperCase()}` })))
    : months.map(m => ({ m, col: SBF_MEASURES[k], key: `M_${m.ym}` }));
  const sel = outCols.map(x => smdMonthExpr(x.m, x.col, x.key));

  const allowedSort = new Set(['ST_CD', 'MAJ_CAT', ...outCols.map(x => x.key)]);
  const sortKey = String(req.query.sort || '').toUpperCase();
  const dir = String(req.query.dir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const orderBy = allowedSort.has(sortKey)
    ? `${sf.q(sortKey)} ${dir} NULLS LAST, ST_CD, MAJ_CAT` : 'ST_CD, MAJ_CAT';

  const total = Number(await sf.scalar(
    `SELECT COUNT(*) FROM (SELECT 1 FROM ${tbl} ${where} GROUP BY ST_CD, MAJ_CAT)`, binds));
  const data = await sf.query(
    `SELECT ST_CD, MAJ_CAT${sel.length ? `, ${sel.join(', ')}` : ''}
       FROM ${tbl} ${where}
      GROUP BY ST_CD, MAJ_CAT
      ORDER BY ${orderBy}
      LIMIT ${limit} OFFSET ${(page - 1) * limit}`, binds);
  const sumSel = outCols.map(x => `SUM(IFF(MONTH_DATE = '${x.m.date}'::DATE, ${x.col}, NULL)) AS ${sf.q(x.key)}`);
  const totals = sumSel.length
    ? (await sf.query(`SELECT ${sumSel.join(', ')} FROM ${tbl} ${where}`, binds))[0] || {} : {};
  res.json({ data, total, page, limit, months, measure: k, totals,
             ...(all ? { measures: Object.keys(SBF_MEASURES) } : {}) });
}));

router.get('/store-bgt-fix/wide-export', requirePermission(TABLES['store-bgt-fix'].perm), asyncHandler(async (req, res) => {
  const k = sbfMeasure(req);
  const { tbl, where, binds, months } = await sbfBase(req);
  const sel = months.map(m => smdMonthExpr(m, SBF_MEASURES[k], `M_${m.ym}`));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition',
    `attachment; filename="store_bgt_${SBF_FILE_NAMES[k]}_${new Date().toISOString().slice(0, 10)}.csv"`);
  const esc = v => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const monYY = l => { const [mo, y] = String(l).split('-'); return `${mo.charAt(0)}${mo.slice(1).toLowerCase()}-${String(y).slice(-2)}`; };
  res.write('﻿' + ['ST-CD', 'MAJ-CAT', ...months.map(m => monYY(m.label))].join(',') + '\n');
  await sf.stream(
    `SELECT ST_CD, MAJ_CAT${sel.length ? `, ${sel.join(', ')}` : ''}
       FROM ${tbl} ${where} GROUP BY ST_CD, MAJ_CAT ORDER BY ST_CD, MAJ_CAT`, binds,
    (r) => { res.write([r.ST_CD, r.MAJ_CAT, ...months.map(m => r[`M_${m.ym}`])].map(esc).join(',') + '\n'); },
    { timeout: 900 });
  res.end();
}));

/* GET /store-bgt-fix/compact-export[?blank=1] — the COMPACT upload layout (field 'all'),
   as CSV: header row 1 = month (repeated over its four columns), row 2 = FIX / DISP Q /
   DISP V / ST MODEL FIX. blank=1 = the two header rows only (the template); otherwise
   every store x MAJ_CAT with its current values, so it can be edited and uploaded back. */
const SBF_COMPACT_LABELS = { BGT_FIX: 'FIX', BGT_DISP_Q: 'DISP Q', BGT_DISP_V: 'DISP V', ST_MODEL_FIX: 'ST MODEL FIX' };
router.get('/store-bgt-fix/compact-export', requirePermission(TABLES['store-bgt-fix'].perm), asyncHandler(async (req, res) => {
  const blank = String(req.query.blank || '') === '1';
  let { tbl, where, binds, months } = await sbfBase(req);
  if (!months.length) {   // an empty table: the next 12 months, so the template still has columns
    const now = new Date();
    months = Array.from({ length: 12 }, (_, i) => {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
      const iso = d.toISOString().slice(0, 10);
      return { date: iso, ym: iso.slice(0, 4) + iso.slice(5, 7), label: `${MONTH_NAMES[d.getUTCMonth()]}-${d.getUTCFullYear()}` };
    });
  }
  const cols = Object.values(SBF_MEASURES);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition',
    `attachment; filename="store_bgt_compact_${blank ? 'template' : new Date().toISOString().slice(0, 10)}.csv"`);
  const esc = v => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const monYY = l => { const [mo, y] = String(l).split('-'); return `${mo.charAt(0)}${mo.slice(1).toLowerCase()}-${String(y).slice(-2)}`; };
  res.write('﻿' + ['ST-CD', 'MAJ-CAT', ...months.flatMap(m => cols.map(() => monYY(m.label)))].join(',') + '\n');
  res.write(['', '', ...months.flatMap(() => cols.map(c => SBF_COMPACT_LABELS[c]))].join(',') + '\n');
  if (blank) return res.end();
  const sel = months.flatMap(m => cols.map(c => smdMonthExpr(m, c, `M_${m.ym}_${c}`)));
  await sf.stream(
    `SELECT ST_CD, MAJ_CAT, ${sel.join(', ')}
       FROM ${tbl} ${where} GROUP BY ST_CD, MAJ_CAT ORDER BY ST_CD, MAJ_CAT`, binds,
    (r) => { res.write([r.ST_CD, r.MAJ_CAT, ...months.flatMap(m => cols.map(c => r[`M_${m.ym}_${c}`]))].map(esc).join(',') + '\n'); },
    { timeout: 900 });
  res.end();
}));

router.get('/store-bgt-fix/summary', requirePermission(TABLES['store-bgt-fix'].perm), asyncHandler(async (req, res) => {
  const c = cfg('store-bgt-fix');
  const tbl = readFrom(c);
  const agg = (await sf.query(
    `SELECT COUNT(*) AS ROWS_TOTAL,
            COUNT(DISTINCT ST_CD) AS STORES, COUNT(DISTINCT MAJ_CAT) AS CATS,
            MIN(MONTH_DATE) AS FIRST_MONTH, MAX(MONTH_DATE) AS LAST_MONTH,
            ${Object.entries(SBF_MEASURES).map(([k, col]) =>
              `COUNT(${col}) AS ${sf.q(`N_${k.toUpperCase()}`)}, SUM(${col}) AS ${sf.q(`S_${k.toUpperCase()}`)}`).join(', ')}
       FROM ${tbl}`))[0] || {};
  // Newest successful upload per field — runWideUpload writes 'field=<k>' into
  // UPLOAD_LOG.SHEET_NAME for this table (wide.logField).
  const logs = await sf.query(
    `SELECT SHEET_NAME, FILE_NAME, UPLOADED_BY, ROWS_LOADED,
            TO_VARCHAR(CONVERT_TIMEZONE('UTC', FINISHED_AT::TIMESTAMP_LTZ), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS AT_UTC
       FROM ${sf.SCHEMA.OPS}.UPLOAD_LOG
      WHERE LOGICAL_TABLE = 'STORE_BGT_FIX' AND STATUS = 'SUCCESS' AND SHEET_NAME LIKE 'field=%'
    QUALIFY ROW_NUMBER() OVER (PARTITION BY SHEET_NAME ORDER BY FINISHED_AT DESC) = 1`).catch(() => []);
  const d = v => (v == null ? null : (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10)));
  const measures = {};
  for (const k of Object.keys(SBF_MEASURES)) {
    // a compact upload ('field=all') counts for every measure; the newer one wins
    const l = logs.filter(x => x.SHEET_NAME === `field=${k}` || x.SHEET_NAME === 'field=all')
      .sort((a, b) => String(b.AT_UTC).localeCompare(String(a.AT_UTC)))[0];
    measures[k] = {
      filled: Number(agg[`N_${k.toUpperCase()}`] || 0),
      sum: agg[`S_${k.toUpperCase()}`] == null ? null : Number(agg[`S_${k.toUpperCase()}`]),
      last: l ? { at: l.AT_UTC, file: l.FILE_NAME, by: l.UPLOADED_BY, rows: l.ROWS_LOADED == null ? null : Number(l.ROWS_LOADED) } : null,
    };
  }
  const la = logs.find(x => x.SHEET_NAME === 'field=all');
  res.json({
    table: `${sf.SCHEMA.SILVER}.${c.spec.silver}`,
    rows: Number(agg.ROWS_TOTAL || 0), stores: Number(agg.STORES || 0), cats: Number(agg.CATS || 0),
    firstMonth: d(agg.FIRST_MONTH), lastMonth: d(agg.LAST_MONTH), measures,
    // the newest compact (all-measures) upload, for the compact uploader card
    compactLast: la ? { at: la.AT_UTC, file: la.FILE_NAME, by: la.UPLOADED_BY, rows: la.ROWS_LOADED == null ? null : Number(la.ROWS_LOADED) } : null,
  });
}));

/* ── GET /last-load ─────────────────────────────────────────────────────────
   "Last loaded <when> · <file> · <user> · <rows>" for every uploader on the
   master-data pages, in ONE request, read from AKS_OPS.PROMOTE_LOG — see
   aksOpsLog.lastLoads() for why the data tables cannot answer this themselves
   and for the timezone trap it contains. Keyed by the page's own slug.

   ONE endpoint covers all seventeen tables, but it does not therefore leak: each
   table already declares the permission that guards its own grid, and the map is
   filtered to the permissions the CALLER actually holds. A user who cannot open
   the Store Master grid does not learn its row count, file name or uploader here
   either. `req.user.permissions` is the same plain array requirePermission()
   checks (middleware/rbac.js), so this is the same rule applied per row rather
   than a second, looser one.
   ------------------------------------------------------------------------- */
router.get('/last-load', asyncHandler(async (req, res) => {
  const perms = new Set((req.user && req.user.permissions) || []);
  /* `readOnly` slugs are excluded, which is the same rule and not an exception to
     it: this map exists to caption an UPLOAD panel and a read-only window has
     none. No slug is readOnly today — 'mis-store-master' stopped being one in
     db-scripts/353 and now appears here under its own key, captioning its own
     panel, gated on the sfwg_mis_store_master grant that guards its uploader. */
  const slugs = Object.keys(TABLES)
    .filter(s => TABLES[s].logical && !TABLES[s].readOnly
              && (!TABLES[s].perm || perms.has(TABLES[s].perm)));
  const byLogical = await ops.lastLoads(slugs.map(s => TABLES[s].logical));
  const out = {};
  for (const s of slugs) {
    const info = byLogical[String(TABLES[s].logical).toUpperCase()];
    if (info) out[s] = info;
  }
  res.json(out);
}));

/* ── GET /master-table-list — what the Review & Export page lists ───────── */
router.get('/master-table-list', requirePermission('aks_md_review:view'), asyncHandler(async (req, res) => {
  // Every Silver object that exists, in ONE catalogue read rather than one probe
  // per table — the loop below then only issues the COUNT(*)s it needs.
  const present = new Set((await sf.query(
    `SELECT TABLE_NAME FROM ${sf.CFG.database}.INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = 'AKS_SILVER'`).catch(() => [])).map(r => r.TABLE_NAME));

  const out = [];
  for (const [slug, c] of Object.entries(TABLES)) {
    /* This page is the LOAD catalogue — one row per table that gets uploaded and
       promoted. A `readOnly` slug loads nothing; it is a second door onto a table
       already listed here, and listing it would show that table twice with the
       same Bronze/Silver pair and the same row count, as if there were two of
       them. Note that 'mis-store-master' DOES belong here now: since
       db-scripts/353 it is a real load with its own pair (BRZ/SLV_MIS_STORE_MASTER),
       so the second "Store Master"-ish row on that page is two tables, not one
       table twice. */
    if (c.readOnly) continue;
    const s = promote.spec(c.logical);
    /* `rowCount` keeps its contract exactly: a number, or null when it could not
       be read. `status` is ADDED because null was carrying two different
       meanings — "the object does not exist" and "the count failed" — and a
       rowCount of 0 a third ("exists, pending upload"). Collapsing those is how
       an empty table gets reported as a missing one. Existence is tested in the
       catalogue, never inferred from a thrown COUNT(*). */
    let rowCount = null;
    let status = 'missing';
    if (present.has(s.silver)) {
      try {
        rowCount = Number(await sf.scalar(`SELECT COUNT(*) FROM ${sf.SCHEMA.SILVER}.${s.silver}`));
        status = rowCount > 0 ? 'populated' : 'empty';
      } catch (_) { status = 'unreadable'; }   // it exists — this is an error, not "empty"
    }
    out.push({
      key: slug, label: c.sheet, logical: c.logical,
      bronze: `AKS_BRONZE.${s.bronze}`, silver: `AKS_SILVER.${s.silver}`,
      mode: s.mode, key_cols: s.key, rowCount, status,
    });
  }
  res.json({ count: out.length, tables: out });
}));

/* ── GET /upload-logs — the mirror's upload history page ─────────────────── */
router.get('/upload-logs', requirePermission('aks_md_review:view'), asyncHandler(async (req, res) => {
  const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));
  const rows = await sf.query(`
    SELECT u.LOAD_ID, u.LOGICAL_TABLE, u.MODULE, u.FILE_NAME, u.ROWS_PARSED, u.ROWS_LOADED,
           u.STATUS, u.UPLOADED_BY, u.STARTED_AT, u.FINISHED_AT, u.DURATION_MS, u.ERROR_MSG,
           p.MODE, p.SILVER_ROWS, p.ASSERT_STATUS
    FROM ${sf.SCHEMA.OPS}.UPLOAD_LOG u
    LEFT JOIN ${sf.SCHEMA.OPS}.PROMOTE_LOG p ON p.PROMOTE_ID = u.PROMOTE_ID
    ORDER BY u.STARTED_AT DESC
    LIMIT ${limit}`);
  res.json({ data: rows, total: rows.length });
}));

/* ── Route registration ─────────────────────────────────────────────────────
   Explicit per-slug rather than one ':slug' wildcard, so each route carries its
   own RBAC permission and an unknown slug 404s at the router instead of inside
   a handler. Generated from TABLES, so adding a master is a one-line change.
   ------------------------------------------------------------------------- */
/* The grouped view's three routes, mounted ONLY for a slug that declares a
   `group` block. A table with no declared dimensions has no roll-up to serve,
   and a route that 404s from inside the handler is a route that should not
   have been advertised — the page tests for the capability instead
   (AKS_MASTER_CAPS.group in services/akashApi.js). Same permission as the
   grid: this reads exactly the rows the grid already shows. */
function mountGroupRoutes(slug, c) {
  if (!c.group) return;
  /* A DIMENSION THAT TRANSFORMS A COLUMN MUST NOT BE KEYED WITH THAT COLUMN'S
     NAME. The key is the SELECT alias, and Snowflake resolves a bare name in
     ORDER BY (and in GROUP BY) to a SELECT alias in preference to a column —
     so `WK START` keyed FY_WK_ST_DT with sql TO_CHAR("FY_WK_ST_DT", …) made
     `MIN("FY_WK_ST_DT")` sort the FORMATTED TEXT, and the weeks came back in
     dd-first string order. It is silent: the query succeeds, the numbers are
     right, only the order is wrong. Caught at BOOT rather than at request
     time, because this is a configuration mistake and not a user input. */
  for (const [key, d] of Object.entries(c.group.dims || {})) {
    if (d.sql && `${d.sql} ${d.orderSql || ''}`.includes(`"${key}"`)) {
      throw new Error(
        `masterData ${slug}: group dimension "${key}" transforms a column of the `
        + `same name — the alias would shadow the column in ORDER BY. Key it `
        + `something else (e.g. WK_START for FY_WK_ST_DT).`);
    }
  }
  router.get(`/${slug}/group-meta`, requirePermission(c.perm),
    (req, res) => { req.params.slug = slug; return handleGroupMeta(req, res); });
  router.get(`/${slug}/group`, requirePermission(c.perm),
    asyncHandler((req, res) => { req.params.slug = slug; return handleGroup(req, res); }));
  router.get(`/${slug}/group-export`, requirePermission(c.perm),
    asyncHandler((req, res) => { req.params.slug = slug; return handleGroupExport(req, res); }));
}

/* ============================================================================
   ADD COLUMN  —  GET / POST /:slug/columns, for slugs declaring `addColumn`
   ----------------------------------------------------------------------------
   Lets the page grow a master by one attribute without a db-script. The upload
   contract is already dynamic — the header gate matches Bronze, the promote
   carries Silver ∩ Bronze (aksPromote), the grid discovers columns from its rows
   and the Template is built from the live list — so a column that exists in BOTH
   tables is a column the file can carry, end to end. What this adds is the DDL,
   done in the one order and with the one follow-up that make it safe:

   1. SILVER FIRST, THEN BRONZE. The header gate reads Bronze. Were Bronze altered
      and Silver not, a file carrying the column would pass the gate and then be
      silently dropped by the promote (it only carries the intersection) — the
      exact "Upload Successful, column blank" failure the gate exists to stop. In
      this order a half-done add is a LOUD reject instead.

   2. EVERY `SELECT *` VIEW OVER THE TABLE BREAKS, and must be re-created. Snowflake
      freezes a view's column count at CREATE time; measured 2026-09-24 on a probe
      table, the next read after ADD COLUMN fails with
        "View definition for '…' declared 1 column(s), but view query produces 2"
      (002057). For the store master that is AKS_SILVER.VW_DIM_STORE_PLANNING —
      the plan universe every engine reads — so an ADD COLUMN without this step
      takes down every plan. refreshStarViews() finds the dependents, probes each,
      and re-issues the definition of exactly the ones that fail that way, with
      COPY GRANTS so nobody loses access. Views it cannot fix are REPORTED, never
      swallowed.

   Identifiers are allow-listed (name regex + reserved-word list) and the type is a
   fixed map, so nothing from the request reaches the DDL unvetted; the note goes
   in as an escaped string literal (the column COMMENT) and is what the page and
   the sample's Column Guide show against the column.

   No DROP COLUMN, deliberately: removing an attribute a plan engine may read by
   name is a db-script decision, with a grep of the readers, not a button.
   ============================================================================ */
const ADD_COL_TYPES = {
  TEXT:    'VARCHAR(200)',
  NUMBER:  'NUMBER(18,4)',
  INTEGER: 'NUMBER(10,0)',
  DATE:    'DATE',
};
// Snowflake reserved words (+ DIV, see ref_sf_reserved_word_div): a column by one of
// these names needs quoting in every query that ever names it. Refused outright.
const SF_RESERVED = new Set(('ACCOUNT ALL ALTER AND ANY AS BETWEEN BY CASE CAST CHECK COLUMN CONNECT '
  + 'CONNECTION CONSTRAINT CREATE CROSS CURRENT CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP '
  + 'CURRENT_USER DATABASE DELETE DISTINCT DIV DROP ELSE EXISTS FALSE FOLLOWING FOR FROM FULL GRANT '
  + 'GROUP GSCLUSTER HAVING ILIKE IN INCREMENT INNER INSERT INTERSECT INTO IS ISSUE JOIN LATERAL '
  + 'LEFT LIKE LOCALTIME LOCALTIMESTAMP MINUS NATURAL NOT NULL OF ON OR ORDER ORGANIZATION '
  + 'QUALIFY REGEXP REVOKE RIGHT RLIKE ROW ROWS SAMPLE SCHEMA SELECT SET SOME START TABLE '
  + 'TABLESAMPLE THEN TO TRIGGER TRUE TRY_CAST UNION UNIQUE UPDATE USING VALUES VIEW WHEN '
  + 'WHENEVER WHERE WINDOW WITH').split(' '));
const AUDIT_COLS = new Set(['LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY', 'CREATED_AT', 'UPDATED_AT']);

const kindOf = (t) => {
  const u = String(t || '').toUpperCase();
  if (u === 'DATE') return 'DATE';
  if (u.startsWith('TIMESTAMP')) return 'TIMESTAMP';
  if (['NUMBER', 'DECIMAL', 'NUMERIC', 'INT', 'INTEGER', 'BIGINT', 'FLOAT', 'DOUBLE', 'REAL'].includes(u)) return 'NUMBER';
  return 'TEXT';
};

/** Silver columns with their type and COMMENT — the page's column list and the Column Guide. */
async function columnMeta(c) {
  const rows = await sf.query(
    `SELECT COLUMN_NAME, DATA_TYPE, NUMERIC_SCALE, COMMENT, ORDINAL_POSITION
       FROM ${sf.CFG.database}.INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = @s AND TABLE_NAME = @t
      ORDER BY ORDINAL_POSITION`,
    { s: String(sf.SCHEMA.SILVER).split('.').pop(), t: c.spec.silver.toUpperCase() });
  return rows.map(r => ({
    name: r.COLUMN_NAME,
    kind: kindOf(r.DATA_TYPE) === 'NUMBER' && Number(r.NUMERIC_SCALE) === 0 ? 'INTEGER' : kindOf(r.DATA_TYPE),
    comment: r.COMMENT || '',
    audit: AUDIT_COLS.has(String(r.COLUMN_NAME).toUpperCase()),
  }));
}

/** A dummy value for a column the sample literal does not mention, by type. */
function sampleCellFor(col, type, i) {
  const k = kindOf(type);
  if (k === 'DATE') return `${new Date().getFullYear()}-04-01`;
  if (k === 'TIMESTAMP') return '';
  if (k === 'NUMBER') return (i + 1) * 10;
  return `SAMPLE ${String(col).toUpperCase()} ${i + 1}`;
}

async function handleColumns(req, res) {
  const c = cfg(req.params.slug);
  const cols = await columnMeta(c);
  res.json({ table: `${sf.SCHEMA.SILVER}.${c.spec.silver}`, types: Object.keys(ADD_COL_TYPES),
             columns: cols.filter(x => !x.audit) });
}

/** Rewrite a view's stored DDL to CREATE OR REPLACE <fully-qualified> COPY GRANTS. */
function rewriteViewDdl(def, fq) {
  const m = String(def).match(
    /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?((?:SECURE\s+|RECURSIVE\s+)*)VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"(?:[^"]|"")+"|[A-Za-z0-9_$."]+)(\s+COPY\s+GRANTS)?/i);
  if (!m) return null;
  return `CREATE OR REPLACE ${m[1] || ''}VIEW ${fq} COPY GRANTS${def.slice(m[0].length)}`;
}

/* Probe every view whose text names `baseName`; re-create the ones the new column
   broke (002057), then repeat for views over THOSE — a re-created view changed
   shape too. Bounded, and every outcome is reported. */
async function refreshStarViews(baseName) {
  const db = sf.CFG.database;
  const report = { checked: [], refreshed: [], failed: [] };
  const done = new Set();
  const queue = [baseName.toUpperCase()];
  while (queue.length && done.size < 60) {
    const name = queue.shift();
    const views = await sf.query(
      `SELECT TABLE_SCHEMA, TABLE_NAME, VIEW_DEFINITION, COMMENT FROM ${db}.INFORMATION_SCHEMA.VIEWS
        WHERE VIEW_DEFINITION ILIKE @p AND TABLE_SCHEMA <> 'INFORMATION_SCHEMA'`,
      { p: `%${name}%` });
    for (const v of views) {
      const fq = `${db}.${v.TABLE_SCHEMA}.${v.TABLE_NAME}`;
      if (done.has(fq)) continue;
      done.add(fq);
      report.checked.push(fq);
      try { await sf.query(`SELECT * FROM ${fq} LIMIT 0`); continue; }
      catch (e) {
        if (!/declared \d+ column\(s\), but view query produces/i.test(e.message || '')) {
          report.failed.push({ view: fq, error: `not caused by this change: ${(e.message || '').split('\n')[0]}` });
          continue;
        }
      }
      const ddl = rewriteViewDdl(v.VIEW_DEFINITION, fq);
      if (!ddl) { report.failed.push({ view: fq, error: 'could not parse its definition — re-create it by hand' }); continue; }
      try {
        /* In the VIEW'S schema: a definition written with unqualified names was
           resolved against the session schema it was created in. Restored before
           the connection goes back to the pool, success or not. */
        await sf.transaction(async (x) => {
          await x(`USE SCHEMA ${db}.${String(v.TABLE_SCHEMA)}`);
          try { await x(ddl); }
          finally { await x(`USE SCHEMA ${db}.${String(sf.CFG.schema)}`); }
        });
        // The stored definition does not carry the view's COMMENT (measured on the
        // probe: it came back NULL), so it is put back explicitly.
        if (v.COMMENT) {
          const cm = String(v.COMMENT).replace(/\\/g, '\\\\').replace(/'/g, "''");
          await sf.query(`ALTER VIEW ${fq} SET COMMENT = '${cm}'`);
        }
        await sf.query(`SELECT * FROM ${fq} LIMIT 0`);
        report.refreshed.push(fq);
        queue.push(String(v.TABLE_NAME).toUpperCase());
      } catch (e) {
        report.failed.push({ view: fq, error: (e.message || '').split('\n')[0] });
      }
    }
  }
  return report;
}

async function handleAddColumn(req, res) {
  const c = cfg(req.params.slug);
  const body = req.body || {};
  const name = normHeader(body.name || '');
  const kind = String(body.type || '').toUpperCase();
  const note = String(body.note || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200);
  const user = (req.user && req.user.username) || 'unknown';

  if (!/^[A-Z][A-Z0-9_]{1,59}$/.test(name)) {
    throw badRequest(`"${body.name || ''}" is not a usable column name. Use letters, digits and _ only, `
      + 'starting with a letter, 2–60 characters (spaces become _).');
  }
  if (SF_RESERVED.has(name) || AUDIT_COLS.has(name)) throw badRequest(`${name} is a reserved name — choose another.`);
  if (!ADD_COL_TYPES[kind]) throw badRequest(`Type must be one of ${Object.keys(ADD_COL_TYPES).join(', ')}.`);
  const alias = c.headerAlias || {};
  if (alias[name] || Object.values(alias).includes(name)) {
    throw badRequest(`${name} is already a header alias of an existing column.`);
  }

  const silverFq = `${sf.SCHEMA.SILVER}.${c.spec.silver}`;
  const bronzeFq = `${sf.SCHEMA.BRONZE}.${c.spec.bronze}`;
  const [sCols, bCols] = await Promise.all([
    sf.columnsOf(sf.SCHEMA.SILVER, c.spec.silver), sf.columnsOf(sf.SCHEMA.BRONZE, c.spec.bronze)]);
  const inS = sCols.some(x => x.COLUMN_NAME.toUpperCase() === name);
  const inB = bCols.some(x => x.COLUMN_NAME.toUpperCase() === name);
  if (inS && inB) throw badRequest(`${name} already exists in ${c.spec.silver}.`);

  const stamp = new Date().toISOString().slice(0, 10);
  const comment = `${note ? `${note} ` : ''}[added from the page by ${user} on ${stamp}]`
    .replace(/\\/g, '\\\\').replace(/'/g, "''");
  const type = ADD_COL_TYPES[kind];

  // 1. Silver, then Bronze — see the note above for why the order matters.
  await sf.query(`ALTER TABLE ${silverFq} ADD COLUMN IF NOT EXISTS ${name} ${type} COMMENT '${comment}'`);
  await sf.query(`ALTER TABLE ${bronzeFq} ADD COLUMN IF NOT EXISTS ${name} ${type} COMMENT '${comment}'`);
  silverColsCache.clear();
  console.log(`[aks-master] ${c.slug}: ADD COLUMN ${name} ${type} by ${user}`);

  // 2. Views frozen at the old column count.
  let views;
  try { views = await refreshStarViews(c.spec.silver); }
  catch (e) { views = { checked: [], refreshed: [], failed: [{ view: '(lookup)', error: e.message }] }; }
  if (views.failed.length) console.warn(`[aks-master] ${c.slug}: view refresh issues`, views.failed);

  res.json({ ok: true, column: name, type: kind, sfType: type, silver: silverFq, bronze: bronzeFq, views });
}

for (const [slug, c] of Object.entries(TABLES)) {
  const conf = cfg(slug);

  /* READ-ONLY slugs get the grid, its filter dropdown and the export, and stop
     there — no POST, no DELETE, and no Template (the template is built from
     BRONZE, which a read-only window has no business naming). The write path for
     the underlying table lives on its own slug, behind its own permission. */
  if (c.readOnly) {
    router.get(`/${slug}`, requirePermission(c.perm),
      asyncHandler((req, res) => { req.params.slug = slug; return handleGrid(req, res); }));
    router.get(`/${slug}/distinct`, requirePermission(c.perm),
      asyncHandler((req, res) => { req.params.slug = slug; return handleDistinct(req, res); }));
    router.get(`/${slug}-export`, requirePermission(c.perm),
      asyncHandler((req, res) => { req.params.slug = slug; return handleExport(req, res); }));
    mountGroupRoutes(slug, c);
    continue;
  }

  if (c.wide && c.asyncUpload) {
    // Answers { jobId } and processes in the background, exactly as upload.js
    // does for this one table. The progress route is registered below.
    router.get(`/${slug}/progress/:jobId`, requirePermission(c.perm), (req, res) => {
      const job = wideJobs.get(req.params.jobId);
      if (!job) return res.status(404).json({ error: 'Job not found' });
      res.json(job);
    });
    router.post(`/${slug}`, requirePermission(c.perm), upload.single('file'),
      asyncHandler(async (req, res) => {
        if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
        const jobId = startWideJob(conf, {
          buffer: req.file.buffer, fileName: req.file.originalname,
          body: req.body, user: (req.user && req.user.username) || null,
        });
        res.json({ jobId });
      }));
  } else if (c.wide) {
    router.post(`/${slug}`, requirePermission(c.perm), upload.single('file'),
      asyncHandler(async (req, res) => {
        if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
        try {
          const out = await runWideUpload(conf, {
            buffer: req.file.buffer, fileName: req.file.originalname,
            body: req.body, user: (req.user && req.user.username) || null,
          });
          res.json(out);
        } catch (err) {
          res.status(err.status || 500).json({
            error: err.message,
            ...(err.loadId    ? { loadId: err.loadId }       : {}),
            ...(err.report    ? { report: err.report }       : {}),
            ...(err.promoteId ? { promoteId: err.promoteId } : {}),
          });
        }
      }));
  } else {
    router.post(`/${slug}`, requirePermission(c.perm), upload.single('file'),
      asyncHandler((req, res) => { req.params.slug = slug; return handleUpload(req, res); }));
  }

  if (c.del) {
    router.delete(`/${slug}`, requirePermission(c.perm),
      asyncHandler((req, res) => { req.params.slug = slug; return handleDelete(req, res); }));
    // The count behind the confirm dialog. GET, because it removes nothing.
    if (c.del.kind === 'fields') {
      router.get(`/${slug}/delete-preview`, requirePermission(c.perm),
        asyncHandler((req, res) => { req.params.slug = slug; return handleDeletePreview(req, res); }));
    }
  }

  router.get(`/${slug}`, requirePermission(c.perm),
    asyncHandler((req, res) => { req.params.slug = slug; return handleGrid(req, res); }));

  // Header-filter value list. Registered for every master, not just the ones
  // whose page uses it today — a page opts in by passing fetchColumnValues.
  router.get(`/${slug}/distinct`, requirePermission(c.perm),
    asyncHandler((req, res) => { req.params.slug = slug; return handleDistinct(req, res); }));

  router.get(`/${slug}-export`, requirePermission(c.perm),
    asyncHandler((req, res) => { req.params.slug = slug; return handleExport(req, res); }));

  router.get(`/${slug}-sample`, requirePermission(c.perm),
    asyncHandler((req, res) => { req.params.slug = slug; return handleSample(req, res); }));

  if (c.addColumn) {
    router.get(`/${slug}/columns`, requirePermission(c.perm),
      asyncHandler((req, res) => { req.params.slug = slug; return handleColumns(req, res); }));
    router.post(`/${slug}/columns`, requirePermission(c.addColumn.perm), express.json(),
      asyncHandler((req, res) => { req.params.slug = slug; return handleAddColumn(req, res); }));
  }

  mountGroupRoutes(slug, c);
}

/* ============================================================================
   NEW TABLE  —  the dynamic-table family (task P1.5)
   ----------------------------------------------------------------------------
   Ports upload.js's USER_TABLE_REGISTRY path to Snowflake DDL. Same security
   posture as the original, which is the part that matters: every identifier is
   strictly sanitised, the type list is a fixed whitelist, values go in through a
   staged COPY rather than string concatenation, and ONLY tables recorded in the
   registry can be listed, overwritten or dropped — never a Silver master.

   Two deliberate differences from the original, both forced by the platform:
     · tables are created in AKS_SILVER (the mirror of `dbo`), overridable with
       AKS_NEWTABLE_SCHEMA. There is no `dbo` here.
     · Snowflake has no NVARCHAR/BIT/DATETIME/IDENTITY. The whitelist keeps the
       ORIGINAL names in the API — the page's dropdown is unchanged — and maps
       them to VARCHAR / BOOLEAN / TIMESTAMP_NTZ / AUTOINCREMENT at DDL time.
   ============================================================================ */
const NT_SCHEMA = process.env.AKS_NEWTABLE_SCHEMA || sf.SCHEMA.SILVER;
const bareSchemaName = (fq) => String(fq).split('.').pop();
const NT_REGISTRY = `${sf.SCHEMA.OPS}.USER_TABLE_REGISTRY`;
const NT_PERM = 'aks_md_newtable:view';
/* Read + upload routes are also used by Space Plan -> SP Masters ("Upload to
   Table"), whose users hold aks_sp_masters:view, not New Table. They may list,
   read, export, template and load existing tables; creating / detecting /
   deleting a table stays New Table only. */
const NT_USE = requireAny([NT_PERM, 'aks_sp_masters:view']);
const NT_ALLOWED_TYPES = new Set(['NVARCHAR', 'INT', 'BIGINT', 'DECIMAL', 'FLOAT', 'DATE', 'DATETIME', 'BIT']);

// upload.js:5566
function ntClamp(v, lo, hi, dflt) {
  const n = parseInt(v, 10);
  if (isNaN(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
}
// upload.js:5573 — UPPERCASE, [A-Z0-9_], must start with a letter, max 128.
// This is the ONLY thing standing between a user-supplied string and a DDL
// statement, so it is copied character for character.
function ntSanitizeIdent(raw, fallback = 'COL') {
  let s = String(raw == null ? '' : raw).trim().toUpperCase();
  s = s.replace(/[^A-Z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  if (!s) s = fallback;
  if (!/^[A-Z]/.test(s)) s = 'T_' + s;
  return s.slice(0, 128);
}
// upload.js:98 — needed by ntDetectType's date probe.
const NT_MONTHS = { jan:1,feb:2,mar:3,apr:4,may:5,jun:6,jul:7,aug:8,sep:9,oct:10,nov:11,dec:12 };
function normalizeDate(val) {
  if (val == null) return null;
  const s = String(val).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return s.slice(0, 10);
  let m = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2,'0')}-${m[1].padStart(2,'0')}`;
  m = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{2})$/);
  if (m) {
    const year = parseInt(m[3]) >= 50 ? `19${m[3]}` : `20${m[3]}`;
    return `${year}-${m[2].padStart(2,'0')}-${m[1].padStart(2,'0')}`;
  }
  m = s.match(/^(\d{1,2})[-\s]([a-zA-Z]{3})[-\s](\d{2,4})$/);
  if (m) {
    const mo = NT_MONTHS[m[2].toLowerCase()];
    if (mo) {
      const year = m[3].length === 2 ? (parseInt(m[3]) >= 50 ? `19${m[3]}` : `20${m[3]}`) : m[3];
      return `${year}-${String(mo).padStart(2,'0')}-${m[1].padStart(2,'0')}`;
    }
  }
  return null;
}
/* A YYYY-MM-DD string that normalizeDate() assembled is well-FORMED, not
   necessarily REAL: it will happily build '2025-02-31' from '31-Feb-2025'.
   Round-tripping through Date catches that, and the 1900-2100 window catches
   the AUTO century bug ('04-Feb-17' -> year 0017) that started all this. */
function isRealDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1900 || y > 2100) return false;
  const probe = new Date(y, mo - 1, d);
  return probe.getFullYear() === y && probe.getMonth() === mo - 1 && probe.getDate() === d;
}

// upload.js:5582
function ntDetectType(values) {
  const nonEmpty = values.filter(v => v !== null && v !== undefined && String(v).trim() !== '');
  if (!nonEmpty.length) return { type: 'NVARCHAR', length: 255 };
  let allInt = true, allNum = true, allDate = true, maxLen = 0, big = false;
  for (const v of nonEmpty) {
    const s = String(v).trim();
    if (s.length > maxLen) maxLen = s.length;
    if (allInt && !/^-?\d{1,15}$/.test(s)) allInt = false;
    if (allInt && Math.abs(Number(s)) > 2147483647) big = true;
    if (allNum) { const n = Number(s.replace(/,/g, '')); if (!isFinite(n)) allNum = false; }
    if (allDate && normalizeDate(s) === null) allDate = false;
  }
  if (allInt)  return { type: big ? 'BIGINT' : 'INT' };
  if (allNum)  return { type: 'DECIMAL', precision: 18, scale: 4 };
  if (allDate) return { type: 'DATE' };
  if (maxLen > 4000) return { type: 'NVARCHAR', length: -1 };
  return { type: 'NVARCHAR', length: Math.min(4000, Math.max(50, Math.ceil(maxLen * 1.5 / 50) * 50)) };
}
// The T-SQL type names the page sends, mapped to Snowflake.
function ntDdlType(col) {
  const t = String(col.type || 'NVARCHAR').toUpperCase();
  switch (t) {
    case 'INT':      return 'NUMBER(10,0)';
    case 'BIGINT':   return 'NUMBER(19,0)';
    case 'FLOAT':    return 'FLOAT';
    case 'DECIMAL':  return `NUMBER(${ntClamp(col.precision, 1, 38, 18)},${ntClamp(col.scale, 0, 18, 4)})`;
    case 'DATE':     return 'DATE';
    case 'DATETIME': return 'TIMESTAMP_NTZ';
    case 'BIT':      return 'BOOLEAN';
    case 'NVARCHAR':
    default: {
      const len = col.length;
      if (len === -1 || len === 'MAX' || (typeof len === 'number' && len > 4000)) return 'VARCHAR(16777216)';
      return `VARCHAR(${ntClamp(len, 1, 4000, 255)})`;
    }
  }
}
// upload.js:5642 — same coercions; BIT lands as a real BOOLEAN rather than 1/0.
function ntCoerce(col, v) {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const t = String(col.type || 'NVARCHAR').toUpperCase();
  if (t === 'INT' || t === 'BIGINT') { const n = parseInt(String(v).replace(/,/g, ''), 10); return isNaN(n) ? null : n; }
  if (t === 'FLOAT' || t === 'DECIMAL') { const n = parseFloat(String(v).replace(/,/g, '')); return isNaN(n) ? null : n; }
  if (t === 'DATE' || t === 'DATETIME') { const d = normalizeDate(v); return d || null; }
  if (t === 'BIT') {
    const s = String(v).trim().toUpperCase();
    if (['1', 'Y', 'YES', 'TRUE', 'T'].includes(s)) return true;
    if (['0', 'N', 'NO', 'FALSE', 'F'].includes(s)) return false;
    return null;
  }
  return String(v).slice(0, 4000);
}
// upload.js:5671
function ntBuildColumns(rawCols) {
  const seen = new Set();
  const out = [];
  for (let i = 0; i < (rawCols || []).length; i++) {
    const rc = rawCols[i] || {};
    let name = ntSanitizeIdent(rc.name, `COL_${i + 1}`);
    if (name === '_ROW_ID') name = 'COL_ROW_ID';
    let candidate = name, n = 2;
    while (seen.has(candidate)) candidate = `${name}_${n++}`.slice(0, 128);
    seen.add(candidate);
    let type = String(rc.type || 'NVARCHAR').toUpperCase();
    if (!NT_ALLOWED_TYPES.has(type)) type = 'NVARCHAR';
    const pk = rc.pk === true;
    out.push({
      src: rc.src != null ? rc.src : rc.name,
      name: candidate, type,
      length: rc.length, precision: rc.precision, scale: rc.scale,
      nullable: pk ? false : rc.nullable !== false,
      pk,
    });
  }
  return out;
}

/** Registry row for a table, or null. The registry is the ownership record: a
 *  table absent from it can never be dropped or overwritten through this API. */
async function ntOwned(name) {
  return sf.queryOne(
    `SELECT * FROM ${NT_REGISTRY} WHERE TABLE_KEY = @t`, { t: name });
}

/** Wide-parse a NEW TABLE file: headers verbatim, body values raw. Same reader
 *  the wide masters use, so the two paths cannot disagree about a file. */
function ntParse(buffer, fileName) {
  const p = parseWideBuffer(buffer, fileName);
  const headers = p.headers.map((h, i) => (h === '' ? `COLUMN_${i + 1}` : h));
  const rows = p.rows.map(r => {
    const o = {};
    headers.forEach((h, i) => { o[h] = r[i] === undefined ? null : r[i]; });
    return o;
  });
  return { headers, rows };
}

// ── POST /new-table/detect ──────────────────────────────────────────────────
router.post('/new-table/detect', requirePermission(NT_PERM), upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    let headers, rows;
    try { ({ headers, rows } = ntParse(req.file.buffer, req.file.originalname)); }
    catch (err) { return res.status(422).json({ error: (err.message || 'Failed to parse file').slice(0, 300) }); }

    const SAMPLE = rows.slice(0, 500);
    const columns = headers.map((h, i) => {
      const vals = SAMPLE.map(r => r[h]);
      const det = ntDetectType(vals);
      return {
        src: h,
        name: ntSanitizeIdent(h, `COL_${i + 1}`),
        type: det.type,
        length: det.length != null ? det.length : null,
        precision: det.precision != null ? det.precision : null,
        scale: det.scale != null ? det.scale : null,
        nullable: true,
        samples: vals.filter(v => v != null && String(v).trim() !== '').slice(0, 3).map(v => String(v)),
      };
    });
    const base = (req.file.originalname || 'NEW_TABLE').replace(/\.[^.]+$/, '');
    const sampleRows = rows.slice(0, 10).map(r => {
      const o = {}; for (const h of headers) o[h] = r[h] != null ? String(r[h]) : ''; return o;
    });
    res.json({
      tableName: ntSanitizeIdent(base, 'NEW_TABLE'),
      totalRows: rows.length, headers, columns, sampleRows,
    });
  }));

// ── POST /new-table/create  (multipart: optional file + spec JSON) ──────────
router.post('/new-table/create', requirePermission(NT_PERM), upload.single('file'),
  asyncHandler(async (req, res) => {
    let spec;
    try { spec = JSON.parse(req.body.spec || '{}'); }
    catch { return res.status(400).json({ error: 'Invalid spec JSON' }); }

    const tableName = ntSanitizeIdent(spec.tableName, 'USER_TABLE');
    const columns   = ntBuildColumns(spec.columns);
    if (!columns.length) return res.status(400).json({ error: 'At least one column is required' });

    const fq = `${NT_SCHEMA}.${sf.q(tableName)}`;
    const exists = await sf.tableExists(NT_SCHEMA, tableName);
    if (exists) {
      if (!spec.overwrite) {
        return res.status(409).json({ error: `Table ${tableName} already exists. Enable overwrite to replace it.` });
      }
      if (!await ntOwned(tableName)) {
        return res.status(403).json({ error: `Refusing to overwrite ${tableName} — it was not created by this tool.` });
      }
      await sf.query(`DROP TABLE ${fq}`);
    }

    const pkCols = columns.filter(c => c.pk);
    const colDdl = columns.map(c => `${sf.q(c.name)} ${ntDdlType(c)} ${c.nullable ? 'NULL' : 'NOT NULL'}`).join(',\n  ');
    const createSql = pkCols.length
      ? `CREATE TABLE ${fq} (\n  ${colDdl},\n  PRIMARY KEY (${pkCols.map(c => sf.q(c.name)).join(', ')})\n)`
      // Snowflake has no IDENTITY; AUTOINCREMENT is its equivalent. Note that
      // Snowflake does not ENFORCE the PK either way — the constraint is
      // declarative. That is true of every AKS table (build-status lesson 10).
      : `CREATE TABLE ${fq} (\n  ${sf.q('_ROW_ID')} NUMBER AUTOINCREMENT,\n  ${colDdl}\n)`;
    await sf.query(createSql);

    let rowsInserted = 0, failed = 0;
    const errors = [];
    if (req.file) {
      let parsed;
      try { parsed = ntParse(req.file.buffer, req.file.originalname); }
      catch (err) {
        return res.status(422).json({
          error: (err.message || 'parse failed').slice(0, 300), tableName, created: true, rowsInserted: 0,
        });
      }
      try {
        const load = await sf.bulkLoad({
          table: fq,
          columns: columns.map(c => sf.q(c.name)),
          rows: parsed.rows.map(r => columns.map(c => ntCoerce(c, r[c.src]))),
        });
        rowsInserted = load.rowsLoaded;
      } catch (err) {
        failed = parsed.rows.length;
        errors.push(err.message);
      }
    }

    await sf.query(`
      MERGE INTO ${NT_REGISTRY} t
      USING (SELECT @t AS TABLE_KEY) s ON t.TABLE_KEY = s.TABLE_KEY
      WHEN MATCHED THEN UPDATE SET
        DISPLAY_NAME = @l, TARGET_SCHEMA = @sc, TARGET_TABLE = @t,
        COLUMNS_JSON = PARSE_JSON(@j), CREATED_BY = @by, UPDATED_AT = CURRENT_TIMESTAMP()
      WHEN NOT MATCHED THEN INSERT
        (TABLE_KEY, DISPLAY_NAME, TARGET_SCHEMA, TARGET_TABLE, COLUMNS_JSON, CREATED_BY, CREATED_AT, UPDATED_AT)
        VALUES (@t, @l, @sc, @t, PARSE_JSON(@j), @by, CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP())`, {
      t: tableName,
      l: String(spec.label || tableName).slice(0, 255),
      sc: bareSchemaName(NT_SCHEMA),
      j: JSON.stringify({
        srcFile: (req.file && req.file.originalname) || '',
        colCount: columns.length,
        columns: columns.map(({ src, name, type, length, precision, scale, nullable, pk }) =>
          ({ src, name, type, length, precision, scale, nullable, pk })),
      }),
      by: (req.user && req.user.username) || 'system',
    });

    res.json({ created: true, tableName, columns: columns.length, rowsInserted, failed, errors: errors.slice(0, 10) });
  }));

// ── POST /new-table/upload — append rows to an existing registered table ────
router.post('/new-table/upload', NT_USE, upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const name = ntSanitizeIdent(req.body.tableName || req.body.name);
    const reg = await ntOwned(name);
    if (!reg) return res.status(403).json({ error: 'Refusing to load a table not created by this tool.' });

    /* MODE — the page offers insert | upsert | replace and the live route honours
       all three. This one used to test for the string 'truncate' alone, which no
       caller sends, so BOTH of the other two fell through as a plain append:
       'replace' appended right after a confirm dialog promising "Replace will
       DELETE all N existing rows", and 'upsert' appended a second copy of every
       row it was meant to update. Neither said so, because the response omitted
       `inserted` and the page's toast threw before it could report anything.

       'replace' (and the legacy 'truncate') now really truncate. 'upsert' is
       REFUSED rather than quietly turned into an append: Snowflake enforces no
       primary key, and this page already tells the user that keys on the mirror
       come from the promote registry, so there is nothing here to MERGE on. A
       400 that names the two modes that do work beats a silent duplicate. */
    const mode = String(req.body.mode || 'insert').toLowerCase();
    if (mode === 'upsert') {
      return res.status(400).json({
        error: 'Update existing & insert new is not available on the mirror — Snowflake enforces no '
             + 'primary key to match rows on. Use Insert, or Replace to reload the table in full.',
      });
    }
    const truncate = mode === 'replace' || mode === 'truncate';

    const meta = reg.COLUMNS_JSON
      ? (typeof reg.COLUMNS_JSON === 'string' ? JSON.parse(reg.COLUMNS_JSON) : reg.COLUMNS_JSON)
      : {};
    const columns = ntBuildColumns(meta.columns || []);
    if (!columns.length) return res.status(422).json({ error: `No column spec recorded for ${name}.` });

    const parsed = ntParse(req.file.buffer, req.file.originalname);
    // Counted BEFORE the load, so Replace reports the number the user was warned
    // about rather than whatever happens to be there afterwards.
    const cleared = truncate
      ? Number(await sf.scalar(`SELECT COUNT(*) FROM ${NT_SCHEMA}.${sf.q(name)}`))
      : 0;
    const load = await sf.bulkLoad({
      table: `${NT_SCHEMA}.${sf.q(name)}`,
      columns: columns.map(c => sf.q(c.name)),
      rows: parsed.rows.map(r => columns.map(c => ntCoerce(c, r[c.src]))),
      truncate,
    });
    /* `inserted`, `mode` and `cleared` are the LIVE route's key names, which the
       page's toast and result panel read; `rowsInserted` / `success` are kept
       because BulkUpload's own panel and uploadedRowCount() read those. Both
       vocabularies, one payload — cheaper than making either side guess. */
    res.json({
      tableName: name, mode, cleared,
      inserted: load.rowsLoaded,
      rowsInserted: load.rowsLoaded,
      success: load.rowsLoaded,
      failed: 0,
    });
  }));

// ── GET /new-table/list ─────────────────────────────────────────────────────
router.get('/new-table/list', requirePermission(NT_PERM), asyncHandler(async (req, res) => {
  const reg = await sf.query(`SELECT * FROM ${NT_REGISTRY} ORDER BY CREATED_AT DESC`);
  const out = [];
  for (const t of reg) {
    const meta = t.COLUMNS_JSON
      ? (typeof t.COLUMNS_JSON === 'string' ? JSON.parse(t.COLUMNS_JSON) : t.COLUMNS_JSON)
      : {};
    let rows = 0;
    try {
      rows = Number(await sf.scalar(
        `SELECT COUNT(*) FROM ${t.TARGET_SCHEMA ? `${sf.CFG.database}.${t.TARGET_SCHEMA}` : NT_SCHEMA}.${sf.q(t.TARGET_TABLE || t.TABLE_KEY)}`));
    } catch (_) { /* dropped outside this API — report 0 rather than failing the list */ }
    out.push({
      tbl: t.TABLE_KEY, label: t.DISPLAY_NAME, srcFile: meta.srcFile || null,
      rows, cols: meta.colCount || (meta.columns || []).length,
      createdBy: t.CREATED_BY, createdAt: t.CREATED_AT,
    });
  }
  res.json(out);
}));

// ── GET /new-table/all-tables — every table in the mirror's schema ──────────
router.get('/new-table/all-tables', NT_USE, asyncHandler(async (req, res) => {
  const schema = bareSchemaName(NT_SCHEMA);
  const rows = await sf.query(`
    SELECT t.TABLE_NAME AS "tbl",
           COALESCE(t.ROW_COUNT, 0) AS "rows",
           (SELECT COUNT(*) FROM ${sf.CFG.database}.INFORMATION_SCHEMA.COLUMNS c
             WHERE c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME) AS "cols",
           IFF(r.TABLE_KEY IS NULL, 0, 1) AS "custom"
      FROM ${sf.CFG.database}.INFORMATION_SCHEMA.TABLES t
      LEFT JOIN ${NT_REGISTRY} r ON r.TABLE_KEY = t.TABLE_NAME
     WHERE t.TABLE_SCHEMA = @s AND t.TABLE_TYPE = 'BASE TABLE'
     ORDER BY t.TABLE_NAME`, { s: schema });
  res.json(rows);
}));

// ── GET /new-table/columns/:name ────────────────────────────────────────────
router.get('/new-table/columns/:name', NT_USE, asyncHandler(async (req, res) => {
  const name = ntSanitizeIdent(req.params.name);
  const cols = await sf.columnsOf(NT_SCHEMA, name);
  if (!cols.length) return res.status(404).json({ error: `Table ${name} not found` });
  res.json(cols.map(c => ({
    name: c.COLUMN_NAME, type: c.DATA_TYPE,
    nullable: String(c.IS_NULLABLE || '').toUpperCase() === 'YES',
  })));
}));

// ── GET /new-table/primary-key/:name ────────────────────────────────────────
router.get('/new-table/primary-key/:name', NT_USE, asyncHandler(async (req, res) => {
  const name = ntSanitizeIdent(req.params.name);
  const reg = await ntOwned(name);
  if (!reg) return res.status(404).json({ error: `Table ${name} is not a registered user table` });
  const meta = reg.COLUMNS_JSON
    ? (typeof reg.COLUMNS_JSON === 'string' ? JSON.parse(reg.COLUMNS_JSON) : reg.COLUMNS_JSON)
    : {};
  res.json({ tableName: name, columns: (meta.columns || []).filter(c => c.pk).map(c => c.name) });
}));

/* ── "Last updated" for a Snowflake table ──────────────────────────────────
   The mirror's answer to upload.js's ntLastUpdated(), and it reads the same way:

     1. MAX(<audit column>) — when the DATA was last written. Preferred wherever
        the table carries its own stamp, because it means the same thing on both
        sides of the mirror and cannot be moved by a metadata-only operation.
     2. INFORMATION_SCHEMA.TABLES.LAST_ALTERED — Snowflake's own record, which it
        advances on DML as well as DDL. Unlike SQL Server's usage stats this is
        NOT lost on restart, but it does move for an ALTER that wrote no rows, so
        it is the fallback rather than the first answer, and the source travels
        with the value so the UI can say which question was answered.

   Never throws: a freshness stamp must not be able to take the preview down. */
const NT_AUDIT_COLS = [
  'UPDATED_AT', 'UPDATED_DT', 'UPDATE_DT', 'MODIFIED_AT', 'MODIFIED_DT',
  'LOADED_AT', 'LOAD_DATE', 'UPLOADED_AT',
  'CREATED_AT', 'CREATED_DT', 'CREATE_DT', 'INSERTED_AT',
];

/* FORMATTED IN SNOWFLAKE, not in Node, and that is the whole point of TO_CHAR here.
   These stamps are TIMESTAMP_NTZ — a wall-clock reading with no zone attached. The
   driver hands a bare NTZ back as a JS Date built as though it were UTC, and every
   subsequent step then "helpfully" moves it: res.json() would emit toISOString(),
   and local getters would shift it by the box's offset. TO_CHAR renders the value
   Snowflake actually holds, as text, and nothing downstream can re-interpret text.
   LAST_ALTERED is the other case and needs the opposite care: it is TIMESTAMP_LTZ,
   so TO_CHAR renders it in the SESSION's zone — and this account's TIMEZONE parameter
   is America/Los_Angeles (verified live: CURRENT_TIMESTAMP() answered 2026-09-10
   21:58 -07:00 while the app server's clock read 2026-09-11 10:29 IST). Rendered
   raw it would report a table as last written twelve and a half hours before it
   was, which reads as a stale table rather than as a wrong timezone. It is
   converted to the APP SERVER's zone — the same wall clock the NTZ columns above
   are written in, and the one the SQL Server side of this page reports — rather
   than to a hardcoded region, so a deployment elsewhere stays right. */
const TS_FMT = "'YYYY-MM-DD HH24:MI:SS'";

// IANA name for the zone this process runs in, e.g. 'Asia/Calcutta'. Snowflake takes
// the same names. Undefined on a stripped ICU build — the conversion is then skipped
// rather than guessed at, which loses the fix but cannot invent a time.
const APP_TZ = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch (_) { return null; }
})();
const inAppTz = (col) => (APP_TZ ? `CONVERT_TIMEZONE('${APP_TZ}', ${col})` : col);

async function ntLastUpdatedSf(name) {
  try {
    const cols = await sf.columnsOf(NT_SCHEMA, name);
    // Restricted to real date/time types: a VARCHAR named CREATED_AT would MAX()
    // lexically, which is a plausible-looking wrong answer rather than an error.
    const dated = new Set(cols
      .filter(c => /^(DATE|TIMESTAMP)/i.test(String(c.DATA_TYPE || '')))
      .map(c => String(c.COLUMN_NAME).toUpperCase()));
    const col = NT_AUDIT_COLS.find(c => dated.has(c));
    if (col) {
      const v = await sf.scalar(
        `SELECT TO_CHAR(MAX(${sf.q(col)}), ${TS_FMT}) FROM ${NT_SCHEMA}.${sf.q(name)}`);
      if (v) return { lastUpdated: String(v), lastUpdatedSource: `MAX(${col})`, lastUpdatedIsData: true };
    }
    // NT_SCHEMA is "<DB>.<SCHEMA>" — INFORMATION_SCHEMA lives under the database,
    // and its TABLE_SCHEMA is the bare schema name.
    const [dbName, schemaName] = String(NT_SCHEMA).split('.');
    const v = await sf.scalar(
      `SELECT TO_CHAR(${inAppTz('LAST_ALTERED')}, ${TS_FMT})
         FROM ${dbName}.INFORMATION_SCHEMA.TABLES
        WHERE TABLE_SCHEMA = @s AND TABLE_NAME = @t`, { s: schemaName, t: name });
    return {
      lastUpdated: v ? String(v) : null,
      lastUpdatedSource: v ? 'INFORMATION_SCHEMA.LAST_ALTERED' : null,
      lastUpdatedIsData: false,
    };
  } catch (_) {
    return { lastUpdated: null, lastUpdatedSource: null, lastUpdatedIsData: false };
  }
}

/* ── READING a table is not the same right as OWNING one ────────────────────
   ntOwned() asks "did the New Table tool create this?", and that is the correct
   gate for a WRITE: an upload or a DROP must never reach a promoted master. It is
   the WRONG gate for a READ, and gating the two read paths on it produced a bug
   the page could not explain:

     * GET /new-table/all-tables lists EVERY base table in the schema — it even
       returns `custom: 0/1` to say which ones the tool created — so the SP Masters
       picker legitimately offers SLV_SP_NAT_MODEL and ~100 other promoted masters.
     * GET /new-table/columns/:name describes any of them, ungated.
     * ...but /new-table/data/:name and /new-table/export/:name answered
       403 "Not a registered user table" for all of them. Preview Table Data on a
       master was unreachable on the mirror while working on SQL Server, whose twin
       (upload.js /new-table/data/:name) checks only that the table EXISTS.

   So reads check existence, in the mirror's own schema, exactly as the SQL Server
   twin does. Both paths stay inside NT_SCHEMA and the name is still put through
   ntSanitizeIdent, so this widens what can be read to "a table on this page's own
   list" — not to arbitrary SQL. The ownership gate is untouched on upload, on the
   primary-key registry read, and on DELETE. */
async function ntReadable(name) {
  const rows = await sf.query(
    `SELECT COUNT(*) AS N FROM ${sf.CFG.database}.INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = @s AND TABLE_NAME = @t AND TABLE_TYPE = 'BASE TABLE'`,
    { s: bareSchemaName(NT_SCHEMA), t: name });
  return Number(rows[0] && rows[0].N) > 0;
}


/* ── SORTING AND FILTERING A PREVIEWED TABLE, SERVER-SIDE ────────────────────
   BOTH ACROSS EVERY ROW, NOT ACROSS THE PAGE, and that is the whole point.
   SLV_SP_NAT_MODEL is 135,327 rows served 100 at a time; a funnel that filtered
   what had already been fetched would search one seven-hundredth of the table and
   report "no matches" for values that are plainly there. The same argument the
   sort comment in upload.js makes about page 1 of 5,323 — a control that looks
   like it searches the table and searches the page is worse than no control.

   THE COLUMN IS A WHITELIST, NEVER INTERPOLATED TEXT. Every column named by a
   sort or a filter is resolved against INFORMATION_SCHEMA for THAT table and the
   resolved spelling is what reaches the SQL, quoted. The VALUES are bound.

   A BLANK IS NULL *OR* THE EMPTY STRING. The grid renders both as an empty cell,
   so a user ticking the blank entry means "the rows that look blank" — and on a
   loaded master those are usually NULLs. Matching only one of the two would tick
   a box and return nothing. */
async function ntColumnSet(name) {
  const cols = await sf.columnsOf(NT_SCHEMA, name);
  return new Map(cols.map(c => [String(c.COLUMN_NAME).toUpperCase(), c.COLUMN_NAME]));
}

/** ORDER BY for a validated column, or '' — the caller decides the default. */
function ntOrderBy(colSet, sortBy, sortDir) {
  const want = String(sortBy || '').trim().toUpperCase();
  if (!want) return '';
  const col = colSet.get(want);
  if (!col) return null;                                   // caller answers 400
  const dir = String(sortDir || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  /* NULLS LAST on the way up, so a nullable column sorts the rows that HAVE a
     value to the front — which is the point when the blanks are the old
     generation of a table that has since grown a column. */
  return `ORDER BY ${sf.q(col)} ${dir} NULLS LAST`;
}

/** { predicates[], binds{} } for a {COLUMN: [values]} filter map. */
function ntWhereFromFilters(colSet, raw) {
  let spec = raw;
  if (typeof spec === 'string') { try { spec = JSON.parse(spec); } catch (_) { spec = null; } }
  const where = [];
  const binds = {};
  const unknown = [];
  if (!spec || typeof spec !== 'object') return { where, binds, unknown };
  let i = 0;
  for (const [rawCol, rawVals] of Object.entries(spec)) {
    const col = colSet.get(String(rawCol || '').trim().toUpperCase());
    if (!col) { unknown.push(rawCol); continue; }
    const vals = Array.isArray(rawVals) ? rawVals : [rawVals];
    if (!vals.length) continue;                            // [] means "no filter"
    const parts = [];
    let blank = false;
    const ins = [];
    for (const v of vals) {
      if (v === null || v === undefined || String(v) === '') { blank = true; continue; }
      const b = `ntf${i}_${ins.length}`;
      binds[b] = String(v);
      ins.push(`@${b}`);
    }
    /* CAST TO VARCHAR ON THE COLUMN, not on the bind. The grid shows every value as
       text and sends back what it showed, so 0.125 arrives as "0.125" and a number
       column would otherwise compare a string against a NUMBER and fail the whole
       IN list. TO_VARCHAR of the stored value is what the user actually ticked. */
    if (ins.length) parts.push(`TO_VARCHAR(${sf.q(col)}) IN (${ins.join(', ')})`);
    if (blank) parts.push(`(${sf.q(col)} IS NULL OR TO_VARCHAR(${sf.q(col)}) = '')`);
    if (parts.length) where.push(`(${parts.join(' OR ')})`);
    i++;
  }
  return { where, binds, unknown };
}

// ── GET /new-table/data/:name ───────────────────────────────────────────────
router.get('/new-table/data/:name', NT_USE, asyncHandler(async (req, res) => {
  const name = ntSanitizeIdent(req.params.name);
  // 404, not 403: the table is either on this schema's list or it is not. "Not a
  // registered user table" was also a misleading thing to tell someone previewing
  // a master — it is not a permission problem and there is nothing to register.
  if (!await ntReadable(name)) {
    return res.status(404).json({ error: `${name} does not exist in ${bareSchemaName(NT_SCHEMA)}` });
  }
  const page   = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit  = Math.min(100000, Math.max(1, parseInt(req.query.limit, 10) || 100));
  const fq = `${NT_SCHEMA}.${sf.q(name)}`;

  const colSet = await ntColumnSet(name);
  const orderBy = ntOrderBy(colSet, req.query.sort_by, req.query.sort_dir);
  if (orderBy === null) {
    return res.status(400).json({ error: `${name} has no column "${req.query.sort_by}"` });
  }
  const { where, binds, unknown } = ntWhereFromFilters(colSet, req.query.filters);
  if (unknown.length) {
    return res.status(400).json({
      error: `${name} has no column ${unknown.map(c => `"${c}"`).join(', ')}`,
    });
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  /* THE COUNT IS TAKEN UNDER THE SAME FILTER as the rows. Reporting the table's
     full size beside a filtered page would put the pager on a row count the grid
     cannot reach, and "Showing 100 of 135,327" under a filter that matches nine
     rows is simply a wrong sentence. `totalAll` is kept so the header can still
     say what the filter is a subset OF. */
  const total = Number(await sf.scalar(`SELECT COUNT(*) FROM ${fq} ${whereSql}`, binds));
  const totalAll = where.length
    ? Number(await sf.scalar(`SELECT COUNT(*) FROM ${fq}`))
    : total;
  const data = await sf.query(
    `SELECT * FROM ${fq} ${whereSql} ${orderBy} LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
    binds);
  res.json({ data, total, totalAll, filtered: where.length > 0, page, limit,
             ...(await ntLastUpdatedSf(name)) });
}));

/* ── GET /new-table/distinct/:name?column=X ──────────────────────────────────
   The values a column actually holds, for the header funnel — over THE WHOLE
   TABLE, which is the only reason the funnel is worth having. Read straight from
   the table rather than from a cached master list: this route serves every table
   in the schema and there is no list to cache.

   CAPPED, AND THE CAP IS REPORTED. A free-text column on a multi-million-row
   master can hold hundreds of thousands of distinct values, and neither the query
   nor the menu should try to carry them. The menu has its own search box, so `q`
   narrows server-side and the cap then applies to what matched — which is what
   makes a 4M-row table usable rather than merely survivable.

   AS TEXT, and ordered as text, because the tick list is text and the filter
   compares TO_VARCHAR. A number column whose menu said 0.125 and whose filter
   sent "0.125" has to agree with itself. */
router.get('/new-table/distinct/:name', NT_USE, asyncHandler(async (req, res) => {
  const name = ntSanitizeIdent(req.params.name);
  if (!await ntReadable(name)) {
    return res.status(404).json({ error: `${name} does not exist in ${bareSchemaName(NT_SCHEMA)}` });
  }
  const colSet = await ntColumnSet(name);
  const col = colSet.get(String(req.query.column || '').trim().toUpperCase());
  if (!col) return res.status(400).json({ error: `${name} has no column "${req.query.column}"` });

  const limit = Math.min(5000, Math.max(1, parseInt(req.query.limit, 10) || 1000));
  const q = String(req.query.q || '').trim();
  const binds = {};
  const where = [];
  if (q) { binds.q = `%${q.toUpperCase()}%`; where.push(`UPPER(TO_VARCHAR(${sf.q(col)})) LIKE @q`); }

  /* ONE MORE THAN THE CAP, so "there are more" is measured rather than guessed:
     exactly `limit` rows back is ambiguous between "that is all of them" and
     "that is where we stopped". */
  const rows = await sf.query(
    `SELECT DISTINCT TO_VARCHAR(${sf.q(col)}) AS V FROM ${NT_SCHEMA}.${sf.q(name)}
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY V NULLS FIRST LIMIT ${limit + 1}`, binds);
  const values = rows.map(r => (r.V === null || r.V === undefined ? '' : String(r.V)));
  res.json({ column: col, values: values.slice(0, limit), truncated: values.length > limit });
}));

/* ── GET /new-table/export/:name ────────────────────────────────────────────
   CSV, STREAMED IN PAGES — and that change is part of the same fix, not a drive-by.

   This route used to be the right shape for what it could reach: a handful of
   hand-made user tables, read with one `SELECT *` and written as an .xlsx built
   whole in memory. Opening reads to the promoted masters changes what "all rows"
   means — SLV_SP_ST_MAJCAT_FIX is 4,087,076 rows and SLV_SALE_BGT 3,788,208 — so
   the old shape would now buffer millions of rows to build a file that Excel could
   not open anyway (the sheet limit is 1,048,576 rows, and an xlsx over it loses
   data SILENTLY). upload.js's export twin is streamed CSV for exactly this reason
   and says so; this now matches it. */
router.get('/new-table/export/:name', NT_USE, asyncHandler(async (req, res) => {
  const name = ntSanitizeIdent(req.params.name);
  if (!await ntReadable(name)) {
    return res.status(404).json({ error: `${name} does not exist in ${bareSchemaName(NT_SCHEMA)}` });
  }
  const fq = `${NT_SCHEMA}.${sf.q(name)}`;
  /* THE EXPORT IS FILTERED IF THE GRID IS. The preview's "All (n)" button reports
     the count this route is about to write, so an export that ignored the filter
     would hand back a file that disagrees with the number on the button the user
     pressed — and, on a master, one that is three orders of magnitude bigger than
     they expected. No filter means the whole table, exactly as before. */
  const xColSet = await ntColumnSet(name);
  const { where: xWhere, binds: xBinds, unknown: xUnknown } =
    ntWhereFromFilters(xColSet, req.query.filters);
  if (xUnknown.length) {
    return res.status(400).json({
      error: `${name} has no column ${xUnknown.map(c => `"${c}"`).join(', ')}`,
    });
  }
  const xWhereSql = xWhere.length ? `WHERE ${xWhere.join(' AND ')}` : '';
  const xOrderBy = ntOrderBy(xColSet, req.query.sort_by, req.query.sort_dir) || '';
  /* Dates read UTC components, and that is the opposite of db/snowflake.js's
     csvCell() on purpose - the two move data in opposite directions.
       * csvCell WRITES mssql -> Snowflake. The mssql driver hands a DATE back as
         LOCAL midnight, so local components preserve the calendar day.
       * this READS Snowflake -> CSV. The Snowflake driver builds a bare DATE or
         TIMESTAMP_NTZ as though it were UTC, so UTC components are the value as
         stored and local components ADD this machine's offset.
     Measured on this deployment, not reasoned about: SLV_DIM_STORE.OP_DATE whose
     TO_CHAR is 2017-02-04 read LOCAL as "2017-02-04 05:30:00" (a pure DATE given a
     spurious time) and UTC as "2017-02-04 00:00:00"; SLV_SP_NAT_MODEL.CREATED_AT
     whose TO_CHAR is 16:07:59 read LOCAL as 21:37:59 and UTC as 16:07:59. UTC
     matches TO_CHAR in both, so UTC is what is emitted.
     A value at exact UTC midnight is a DATE and is emitted date-only, so a date
     column cannot pick up a 00:00:00 it never had. */
  const esc = (v) => {
    if (v === null || v === undefined) return '';
    let s;
    if (v instanceof Date) {
      const z = (n) => String(n).padStart(2, '0');
      const d = `${v.getUTCFullYear()}-${z(v.getUTCMonth() + 1)}-${z(v.getUTCDate())}`;
      s = (!v.getUTCHours() && !v.getUTCMinutes() && !v.getUTCSeconds() && !v.getUTCMilliseconds())
        ? d
        : `${d} ${z(v.getUTCHours())}:${z(v.getUTCMinutes())}:${z(v.getUTCSeconds())}`;
    } else if (typeof v === 'boolean') {
      s = v ? '1' : '0';
    } else {
      s = String(v);
    }
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`);
  const PAGE = 50000;
  let headers = null;
  try {
    for (let off = 0; ; off += PAGE) {
      const rows = await sf.query(
        `SELECT * FROM ${fq} ${xWhereSql} ${xOrderBy} LIMIT ${PAGE} OFFSET ${off}`, xBinds);
      if (!rows.length) break;
      if (!headers) {
        headers = Object.keys(rows[0]);
        res.write('﻿' + headers.map(esc).join(',') + '\r\n');   // BOM so Excel reads accents
      }
      res.write(rows.map(r => headers.map(h => esc(r[h])).join(',')).join('\r\n') + '\r\n');
      if (rows.length < PAGE) break;
    }
    // An empty table still gets its header line, so the file is never zero bytes.
    if (!headers) {
      const cols = await sf.columnsOf(NT_SCHEMA, name);
      res.write('﻿' + cols.map(c => esc(c.COLUMN_NAME)).join(',') + '\r\n');
    }
    res.end();
  } catch (e) {
    // Headers are already sent; a marker row is the only honest signal left, and it
    // beats a truncated file that looks complete.
    console.error(`[aks-md/new-table/export] ${name}: ${e.message}`);
    res.write(`\r\n"EXPORT FAILED — ${String(e.message).replace(/"/g, "'")}"\r\n`);
    res.end();
  }
}));

// ── GET /new-table/template/:name ───────────────────────────────────────────
router.get('/new-table/template/:name', NT_USE, asyncHandler(async (req, res) => {
  const name = ntSanitizeIdent(req.params.name);
  const cols = (await sf.columnsOf(NT_SCHEMA, name))
    .map(c => c.COLUMN_NAME).filter(n => n !== '_ROW_ID');
  if (!cols.length) return res.status(404).json({ error: `Table ${name} not found` });
  const XLSX = require('xlsx');
  const ws = XLSX.utils.aoa_to_sheet([cols]);
  ws['!cols'] = cols.map(() => ({ wch: 18 }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, name.slice(0, 31));
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${name}_template.xlsx"`);
  res.send(buf);
}));

// ── DELETE /new-table/:name — registered tables only ────────────────────────
router.delete('/new-table/:name', requirePermission(NT_PERM), asyncHandler(async (req, res) => {
  const name = ntSanitizeIdent(req.params.name);
  if (!await ntOwned(name)) {
    return res.status(403).json({ error: 'Refusing to drop a table not created by this tool.' });
  }
  await sf.query(`DROP TABLE IF EXISTS ${NT_SCHEMA}.${sf.q(name)}`);
  await sf.query(`DELETE FROM ${NT_REGISTRY} WHERE TABLE_KEY = @t`, { t: name });
  res.json({ dropped: true, tableName: name });
}));

/* ============================================================================
   FY PICKERS — read the mirror's OWN tables, never DataV2
   ----------------------------------------------------------------------------
   The Weekly Ref Data page used to fill its Fiscal Year dropdown from
   /sync-ref-data-fys, which runs SELECT DISTINCT FY_YEAR over
   DataV2.dbo.AUTO_DISPLAY_PLAN_REF_DATA on SQL Server. Three faults, all real:

     * WRONG DATABASE. The AKASH module is Snowflake-only; a SQL Server round
       trip on page load contradicts that outright.
     * WRONG ANSWER. It offered 2026-27 / 2025-26 / 2024-25 because those exist
       upstream; AKS_SILVER.SLV_FCT_WK_REF holds only 2026-27, so two of the
       three options could not return a row.
     * SLOW. MEASURED 125,417 ms on a 12.2M-row DISTINCT across the network,
       against ~1 s for the same question asked of Snowflake. The page fetches
       its first grid page inside that promise, so the whole page sat blank
       until it returned.

   Month and Day Ref Data already do it this way (salePlan.js distinctPicker,
   /month-ref-fys and /day-ref-fys); weekly was the last one still reaching
   back to SQL Server.
   ========================================================================== */
router.get('/ref-data-fys', requirePermission(TABLES['ref-data'].perm),
  asyncHandler(async (req, res) => {
    const t = `${sf.SCHEMA.SILVER}.${cfg('ref-data').spec.silver}`;
    const rows = await sf.query(
      `SELECT DISTINCT FY_YEAR FROM ${t}
        WHERE FY_YEAR IS NOT NULL AND TRIM(FY_YEAR) <> ''
        ORDER BY FY_YEAR DESC`);
    // Same array-of-strings shape the live /sync-ref-data-fys returns, so the
    // page needs no branch of its own.
    res.json(rows.map(r => r.FY_YEAR));
  }));

/* ============================================================================
   LOAD FROM PROC — compute the reference data in Snowflake
   ----------------------------------------------------------------------------
   The three reference tables are the mirror's biggest inputs (weekly 6.3M,
   monthly 2.1M, day-wise 31M rows for FY 2026-27 alone). Until now the only
   way to fill them here was to copy DataV2's answer across. These three
   endpoints instead CALL the Snowflake ports of the DataV2 procedures
   (db-scripts/250_aks_ref_data_procs.sql), so the mirror computes its own
   reference data from the SAP facts already in V2RETAIL.BRONZE.

   Modelled on the "Load from proc" button on /sf-gandola-bulk-upload
   (routes/sfGandolaUpload.js:1073 POST /proc-load/:table). Same contract:
   POST answers { jobId } immediately, the page polls
   GET /<slug>/load-from-proc/progress/:jobId, and the job object carries the
   field names the existing progress panels already read. Reference-data loads
   scan billions of stock rows, so a synchronous request would time out long
   before the proc finished.

   PROC ARGUMENTS ARE INLINED AS VALIDATED LITERALS, NOT BINDS. Snowflake
   rejects bind variables in a CALL argument list — the same constraint
   sfGandolaUpload.js:1030 and ml-engine's sf_kpi.py both document. Every value
   below is therefore regex-checked or coerced to a number BEFORE it reaches
   the SQL string; nothing from req.body is concatenated raw.

   These endpoints only ever CALL a V2RETAIL.AKS_SILVER procedure, and those
   procedures write only V2RETAIL.AKS_SILVER.*. No AKASH path opens a SQL
   Server connection.
   ========================================================================== */
const procJobs = new Map();
const PROC_JOB_TTL_MS = 60 * 60 * 1000;

// Only these three may be driven from here, and each is pinned to its slug.
// A map rather than a string built from req.params keeps an unexpected slug
// from ever reaching a CALL.
const PROC_LOADERS = {
  'ref-data': {
    proc: 'V2RETAIL.AKS_SILVER.SP_AKS_WK_REF_LOAD',
    target: 'V2RETAIL.AKS_SILVER.SLV_FCT_WK_REF',
    label: 'SP_AKS_WK_REF_LOAD',
    source: 'USP_AUTO_DISPLAY_PLAN_REF_DATA_INSERT',
  },
  /* No 'lysp-master' loader any more (db-script 264). It used to project Store Calendar
     (SLV_DIM_CALENDAR) onto SLV_LYSP_MASTER_PLANNING — and the comment here already said those
     were "the same store x day calendar under a different name", which is exactly why the three
     copies were collapsed into one.

     SLV_LYSP_MASTER_PLANNING is now THE store calendar, and SLV_DIM_CALENDAR is a VIEW over it.
     So this loader would read a view of its own target and write back into it — a self-referential
     INSERT. It cannot be repointed either: with one calendar there is no longer a separate source
     to derive from. The table is maintained by UPLOAD on the same page (Template -> Upload).
     Removing the entry also removes its /load-from-proc + /loader-options routes, which is what
     was returning 504 to the page. */
  'month-ref-data': {
    proc: 'V2RETAIL.AKS_SILVER.SP_AKS_MTH_REF_LOAD',
    target: 'V2RETAIL.AKS_SILVER.SLV_FCT_MTH_REF',
    label: 'SP_AKS_MTH_REF_LOAD',
    source: 'USP_AUTO_DISP_PLAN_REF_MONTH_WISE',
  },
  'day-ref-data': {
    proc: 'V2RETAIL.AKS_SILVER.SP_AKS_DAY_REF_LOAD',
    target: 'V2RETAIL.AKS_SILVER.SLV_FCT_DAY_REF',
    label: 'SP_AKS_DAY_REF_LOAD',
    source: 'USP_AUTO_DISP_PLAN_DAY_WISE_REF_DATA_INSERT',
  },
  /* Day Variant Art Ref Data (04-Nov-2026, db-scripts/542): Day Ref Data at store x ARTICLE x day,
     stored. Proc-loaded only (nothing is uploaded), so it is not a TABLES entry: `perm` is its own —
     Day Ref Data's, the page it is the variant twin of. Same date-window contract and run types. */
  'day-var-ref-data': {
    proc: 'V2RETAIL.AKS_SILVER.SP_AKS_DAY_VAR_REF_LOAD',
    target: 'V2RETAIL.AKS_SILVER.SLV_FCT_DAY_VAR_REF',
    label: 'SP_AKS_DAY_VAR_REF_LOAD',
    source: 'SP_AKS_DAY_REF_LOAD at store x article',
    perm: 'aks_md_dref:view',
  },
};

// The month-wise procedure's blocks and the day-wise procedure's run types.
// The day list keeps the SOURCE's inconsistent spellings (LYSP_STOCK but
// LYSM_STK) so an existing job definition keeps working — see db-script 250.
const MTH_BLOCKS   = ['ACT_SALE', 'LYSP_SALE', 'LYSM_SALE', 'ACT_STK', 'LYSP_STK', 'LYSM_STK'];
const DAY_RUNTYPES = ['ACT_SALE', 'LYSP_SALE', 'LYSM_SALE', 'ACT_STK', 'LYSP_STOCK', 'LYSM_STK'];

// The sentinel the pages send for "run every block / run type". It is NOT a
// procedure argument — neither proc accepts it — it is expanded HERE into one
// CALL per block, so no value the procedure would reject ever reaches a CALL.
const ALL_BLOCKS = 'ALL';

// FY as the AKS mirror stores it: '2026-27'. (BRONZE's D-Weekly tables use
// '2026-2027'; these tables do not. Checked against SLV_FCT_WK_REF.FY_YEAR.)
const FY_RE   = /^\d{4}-\d{2}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// A procedure message beginning REFUSED / bad / no is a DELIBERATE non-write:
// the proc answers with it instead of throwing, so without this check the page
// would show a green "completed" over a load that wrote nothing on purpose.
const isRefusal = (msg) => /^(REFUSED|bad |no )/i.test(msg || '');

/**
 * Run one or more CALLs against this slug's procedure, in order, as one job.
 *
 * `steps` is [{ argSql, label }]. A single-step job behaves exactly as before —
 * the extra fields (steps/stepIndex/stepTotal) are additive, so the existing
 * progress panels keep reading rowsBefore/rowsAfter/procMsg unchanged.
 *
 * The blocks / run types are SEPARATE passes of the same procedure over the
 * same rows, so "All" means calling it once per block IN SEQUENCE — never
 * concurrently. Two passes writing the same target at once would interleave
 * their delete-then-insert and leave the table half-written.
 *
 * A REFUSAL stops nothing: with six blocks selected, LYSP_STK refusing because
 * last year's stock is not loaded must not throw away the five that did load.
 * A thrown error DOES stop the run — that is a connection/permission fault, and
 * the remaining passes would only repeat it.
 */
function startProcJob(slug, steps, meta) {
  const L = PROC_LOADERS[slug];
  const list = Array.isArray(steps) ? steps : [{ argSql: steps, label: null }];
  const jobId = `aksproc_${slug.replace(/-/g, '')}_${Date.now()}`;
  const job = {
    stage: 'queued', status: 'running',
    proc: L.label, target: L.target, mirrors: L.source, args: meta,
    rowsBefore: null, rowsAfter: null, inserted: 0,
    totalRows: 0, totalRecords: 0,
    procMsg: null, result: null, error: null,
    stepTotal: list.length, stepIndex: 0,
    steps: list.map(s => ({
      label: s.label, status: 'pending', procMsg: null, error: null,
      rowsBefore: null, rowsAfter: null, inserted: null, durationMs: null,
    })),
    startedAt: new Date().toISOString(), durationMs: null,
  };
  procJobs.set(jobId, job);

  const countRows = async () =>
    Number((await sf.query(`SELECT COUNT(*) AS C FROM ${L.target}`))[0].C || 0);

  setImmediate(async () => {
    const t0 = Date.now();
    let before = null;
    let fatal  = null;
    try {
      job.stage = 'counting';
      before = await countRows();
      job.rowsBefore = before;

      let running = before;
      for (let i = 0; i < list.length; i++) {
        if (job.cancelRequested) break;
        const step = list[i];
        const s    = job.steps[i];
        const st0  = Date.now();
        job.stepIndex = i + 1;
        s.status = 'running';
        s.rowsBefore = running;
        job.stage = list.length > 1
          ? `loading ${step.label} (${i + 1}/${list.length})`
          : 'loading';

        try {
          // On the LOAD warehouse, not the default read one: AKS_WH_XS cancels at
          // 300 s, and a full-FY stock block (ET_STOCK_DATA, 2.7 B rows) runs
          // ~215 s alone and past 300 s when two loads overlap (28-Sep-2026).
          job.currentCall = `CALL ${L.proc}(${step.argSql})`;
          const out = await sf.query(job.currentCall, {},
            { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });
          job.currentCall = null;
          // A SQL procedure returns one row, one column, whose name is the proc.
          const procMsg = out.length ? String(Object.values(out[0])[0] ?? '') : '';
          s.procMsg = procMsg;

          running    = await countRows();
          s.rowsAfter = running;
          s.inserted  = running - s.rowsBefore;
          s.status    = isRefusal(procMsg) ? 'refused' : 'completed';
          if (s.status === 'refused') s.error = procMsg;
        } catch (err) {
          job.currentCall = null;
          if (job.cancelRequested) { s.status = 'cancelled'; s.error = 'Stopped by user'; }
          else {
            s.status = 'failed';
            s.error  = err.message;
            fatal    = err;
          }
        }
        s.durationMs = Date.now() - st0;
        job.rowsAfter = running;
        job.inserted  = running - before;
        job.totalRows = job.totalRecords = running;
        if (fatal || job.cancelRequested) break;
      }
      if (job.cancelRequested) job.steps.forEach(st => { if (st.status === 'pending') st.status = 'cancelled'; });

      const after = job.rowsAfter == null ? before : job.rowsAfter;
      job.rowsAfter = after;
      job.inserted  = after - before;
      job.totalRows = job.totalRecords = after;

      const ok      = job.steps.filter(s => s.status === 'completed');
      const refused = job.steps.filter(s => s.status === 'refused');
      const skipped = job.steps.filter(s => s.status === 'pending');
      // One line per pass on a multi-block run, so a partial result names which
      // blocks landed and which did not; a single-block run keeps the bare
      // procedure message the panels already print.
      job.procMsg = list.length > 1
        ? job.steps.map(s => `${s.label}: ${s.procMsg || s.error || (s.status === 'pending' ? 'not run' : s.status)}`).join('\n')
        : (job.steps[0].procMsg || null);
      job.refusedSteps = refused.map(s => ({ label: s.label, message: s.error || s.procMsg }));
      job.skippedSteps = skipped.map(s => s.label);

      if (job.cancelRequested) {
        // Reported as failed so every poller stops; stage/cancelled say why.
        // Season Condition / Final LYSP is NOT re-applied on a stop.
        job.status = 'failed';
        job.stage  = 'cancelled';
        job.cancelled = true;
        job.error  = `Stopped by user — ${ok.length} of ${list.length} step(s) finished before the stop, ` +
                     `the rest not run.` + (slug === 'month-ref-data' ? ' Final LYSP was not re-applied.' : '');
      } else if (fatal) {
        job.status = 'failed';
        job.stage  = 'failed';
        job.error  = list.length > 1
          ? `${job.steps.find(s => s.status === 'failed').label} failed: ${fatal.message}` +
            (skipped.length ? ` — ${skipped.length} later block${skipped.length === 1 ? '' : 's'} not run` : '')
          : fatal.message;
      } else if (!ok.length) {
        // Every pass refused: nothing was written, so this is not a success.
        job.status = 'failed';
        job.stage  = 'refused';
        job.error  = refused.map(s => s.error || s.procMsg).join('\n') || 'The procedure refused this request.';
      } else {
        /* Month Ref Data: re-apply the saved Season Condition to the FY just
           loaded, so FINAL_LYSP_* follow the new LYSP / LYSM (db-scripts/444).
           Never fails the load; its outcome rides on the result. */
        let finalLysp = null;
        if (slug === 'month-ref-data' && meta && meta.fy) {
          job.stage = 'final lysp';
          const fl = require('../../db/mthRefFinalLysp');
          const fyList = Array.isArray(meta.fys) && meta.fys.length ? meta.fys : [meta.fy];
          if (fyList.length === 1) finalLysp = await fl.reapplyAfterLoad(fyList[0]);
          else {
            finalLysp = {};
            for (const f of fyList) finalLysp[f] = await fl.reapplyAfterLoad(f);
          }
        }
        job.status = 'completed';
        job.stage  = 'done';
        job.result = {
          table: L.target, mode: 'procload', proc: L.label, args: meta,
          rowsBefore: before, rowsAfter: after, inserted: after - before,
          procMsg: job.procMsg,
          ...(list.length > 1 ? { steps: job.steps.map(s => ({ label: s.label, status: s.status, inserted: s.inserted })) } : {}),
          ...(finalLysp ? { finalLysp } : {}),
        };
      }
      job.durationMs = Date.now() - t0;
      console.log(`[aks-upload/${slug}:${jobId}] PROCLOAD ${L.label} ${JSON.stringify(meta)} ` +
                  `-> ${job.status} (${ok.length}/${list.length} ok` +
                  `${refused.length ? `, ${refused.length} refused` : ''}) | ` +
                  `${before}->${after} rows in ${job.durationMs}ms`);
    } catch (err) {
      job.status = 'failed';
      job.stage  = 'failed';
      job.error  = err.message;
      job.durationMs = Date.now() - t0;
      console.error(`[aks-upload/${slug}:${jobId}] PROCLOAD FAILED — ${err.message}`);
    }
    setTimeout(() => procJobs.delete(jobId), PROC_JOB_TTL_MS);
  });

  return jobId;
}

/* ── The fiscal years a loader CALL can actually match ──────────────────────
   Feeds the FY dropdown on the "Load from proc" panels, which were free-text
   boxes: you could type any 'YYYY-YY' and only find out it was wrong when the
   procedure came back "no SLV_LYSP_MASTER_PLANNING rows for FY 2027-28".

   Read from the STORE CALENDAR, not from the loader's own target table. Both
   SP_AKS_WK_REF_LOAD and SP_AKS_MTH_REF_LOAD build their spine with
   `TRIM(FY) = TRIM(:P_FY_YEAR)` against SLV_LYSP_MASTER_PLANNING (db-script
   250, lines 382 and 676), so this list is literally the set of values those
   procedures can match. The target's own FY list — what /month-ref-fys serves
   the grid — is the wrong source here: it is EMPTY exactly when the loader is
   needed, which is the state the page is in before its first load.

   Short form ('2026-27') is what the calendar holds and what FY_RE accepts;
   BRONZE's D-Weekly tables use the long '2026-2027' form, which is why this is
   read here rather than shared with sfGandolaUpload's /calendar-fys.

   Cached for a few minutes, not for the process life: an upload can add a
   fiscal year to the calendar and the picker should notice without a restart. */
const LOADER_FY_TTL_MS = 5 * 60 * 1000;
let loaderFyCache = { at: 0, fys: [] };
async function loaderFys() {
  if (loaderFyCache.at && Date.now() - loaderFyCache.at < LOADER_FY_TTL_MS) {
    return loaderFyCache.fys;
  }
  const t = `${sf.SCHEMA.SILVER}.${cfg('lysp-master').spec.silver}`;
  const rows = await sf.query(
    `SELECT DISTINCT TRIM(FY) AS FY FROM ${t}
      WHERE FY IS NOT NULL AND TRIM(FY) <> '' ORDER BY 1 DESC`);
  loaderFyCache = { at: Date.now(), fys: rows.map(r => r.FY) };
  return loaderFyCache.fys;
}

// ── GET /<slug>/load-from-proc/options — what the page's selectors offer ────
// Served from the loader map so the UI never hard-codes a block name that the
// procedure would then reject.
for (const slug of Object.keys(PROC_LOADERS)) {
  const L = PROC_LOADERS[slug];
  const c = L.perm ? { perm: L.perm } : cfg(slug);   // a proc-only table carries its own permission

  router.get(`/${slug}/load-from-proc/options`, requirePermission(c.perm),
    asyncHandler(async (req, res) => {
    /* A missing or unreadable calendar must not break the panel: `fys` comes
       back empty and the page falls back to the free-text FY box it had. */
    let fys = [];
    try { fys = await loaderFys(); }
    catch (e) { console.warn(`[${slug}/load-from-proc/options] FY list unavailable:`, e.message); }
    res.json({
      proc: L.label, target: L.target, mirrors: L.source, fys,
      ...(slug === 'ref-data'
        ? { kind: 'weeks', weekDefault: { from: 13, to: 17 } }
        : slug === 'month-ref-data'
          ? { kind: 'month', blocks: MTH_BLOCKS, allValue: ALL_BLOCKS }
          : { kind: 'dates', runTypes: DAY_RUNTYPES, allValue: ALL_BLOCKS }),
    });
  }));

  router.get(`/${slug}/load-from-proc/progress/:jobId`, requirePermission(c.perm), (req, res) => {
    const job = procJobs.get(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.json(job);
  });

  // Stop a running load: no further steps, and the in-flight CALL is cancelled.
  router.post(`/${slug}/load-from-proc/stop/:jobId`, requirePermission(c.perm), asyncHandler(async (req, res) => {
    const job = procJobs.get(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (job.status !== 'running') return res.json({ ok: true, alreadyFinished: true, status: job.status });
    job.cancelRequested = true;
    job.stage = 'stopping';
    let cancelled = [];
    if (job.currentCall) {
      try { cancelled = await cancelRunningCall(job.currentCall); }
      catch (e) { console.warn(`[${slug}/load-from-proc/stop] ${e.message}`); }
    }
    res.json({ ok: true, cancelledQueries: cancelled });
  }));
}

/* The /lysp-master/calendar-fys and /lysp-master/load-from-proc routes are gone (db-script 264).
   Both existed only to drive SP_AKS_LYSP_MASTER_LOAD, which derived this table from Store
   Calendar. SLV_LYSP_MASTER_PLANNING is now THE single store calendar, so there is no source to
   derive it from and no second calendar whose FY list could seed the picker — it is maintained by
   upload. See the note where its PROC_LOADERS entry used to be. */

// ── POST /ref-data/load-from-proc ───────────────────────────────────────────
// SP_AKS_WK_REF_LOAD(P_FY_YEAR, P_WK_FROM, P_WK_TO, P_LOCF_MAX_DAYS)
router.post('/ref-data/load-from-proc', requirePermission(TABLES['ref-data'].perm),
  asyncHandler(async (req, res) => {
    const fy = String(req.body?.fy || '').trim();
    if (!FY_RE.test(fy)) {
      return res.status(400).json({ error: "fy must be in 'YYYY-YY' form, e.g. 2026-27" });
    }
    const wkFrom = req.body?.wk_from === undefined ? 13 : parseInt(req.body.wk_from, 10);
    const wkTo   = req.body?.wk_to   === undefined ? 17 : parseInt(req.body.wk_to, 10);
    if (!Number.isInteger(wkFrom) || !Number.isInteger(wkTo) ||
        wkFrom < 1 || wkTo > 53 || wkFrom > wkTo) {
      return res.status(400).json({ error: 'wk_from / wk_to must be whole weeks 1..53 with wk_from <= wk_to' });
    }
    const jobId = startProcJob('ref-data', `'${fy}', ${wkFrom}, ${wkTo}`,
      { fy, wk_from: wkFrom, wk_to: wkTo });
    res.json({ jobId });
  }));

// ── POST /month-ref-data/load-from-proc ─────────────────────────────────────
// SP_AKS_MTH_REF_LOAD(P_FY_YEAR, P_FY_MONTH, P_BLOCK, ...). P_FY_MONTH is the
// CALENDAR month, matching the FY_MONTH column, which despite its name holds
// the calendar month (aksPromote's note on this table). NULL = every month.
router.post('/month-ref-data/load-from-proc', requirePermission(TABLES['month-ref-data'].perm),
  asyncHandler(async (req, res) => {
    /* MULTI-SELECT (24-Nov-2026). Each of fy / month / block may be a single
       value (the old contract, still accepted) or an array. The job runs the
       cartesian product FY x month x block, one CALL per pass, in order. */
    const asList = (v) => (Array.isArray(v) ? v : (v === undefined || v === null || v === '' ? [] : [v]))
      .map(x => String(x).trim()).filter(Boolean);

    const fys = [...new Set(asList(req.body?.fys ?? req.body?.fy))];
    if (!fys.length || fys.some(f => !FY_RE.test(f))) {
      return res.status(400).json({ error: "fy must be in 'YYYY-YY' form, e.g. 2026-27" });
    }

    // Empty, 'all', or all twelve months = ONE NULL pass (the proc's own "every month").
    const rawMonths = asList(req.body?.months ?? req.body?.month);
    let months = null;
    if (rawMonths.length && !rawMonths.some(m => m.toLowerCase() === 'all')) {
      const ns = [...new Set(rawMonths.map(m => parseInt(m, 10)))];
      if (ns.some(n => !Number.isInteger(n) || n < 1 || n > 12)) {
        return res.status(400).json({ error: 'month must be a calendar month 1..12 (7 = July) or "all"' });
      }
      months = ns.length === 12 ? null : ns.sort((a, b) => a - b);
    }

    // 'ALL' runs every block in sequence — the procedure has no all-blocks
    // argument of its own, so this is several CALLs, not a new proc contract.
    let blockIn = asList(req.body?.blocks ?? req.body?.block).map(b => b.toUpperCase());
    if (!blockIn.length) blockIn = ['ACT_SALE'];
    const bad = blockIn.find(b => b !== ALL_BLOCKS && !MTH_BLOCKS.includes(b));
    if (bad) {
      return res.status(400).json({ error: `block must be one of ${MTH_BLOCKS.join(', ')} or ${ALL_BLOCKS}` });
    }
    // Keep the procedure's own block order whatever order they were ticked in.
    const blocks = blockIn.includes(ALL_BLOCKS) ? MTH_BLOCKS : MTH_BLOCKS.filter(b => blockIn.includes(b));

    const monthPasses = months === null ? [null] : months;
    const multi = fys.length > 1 || monthPasses.length > 1;
    const steps = [];
    for (const fy of fys) {
      for (const m of monthPasses) {
        for (const b of blocks) {
          const tag = multi ? `${fy}${m === null ? '' : ` M${String(m).padStart(2, '0')}`} ` : '';
          steps.push({ argSql: `'${fy}', ${m === null ? 'NULL' : m}, '${b}'`, label: `${tag}${b}` });
        }
      }
    }
    if (steps.length > 300) {
      return res.status(400).json({ error: `That selection is ${steps.length} procedure calls — narrow it (max 300).` });
    }
    const jobId = startProcJob('month-ref-data', steps, {
      fy: fys[0], fys,
      month: months === null ? 'all' : (months.length === 1 ? months[0] : months),
      block: blocks.length === MTH_BLOCKS.length ? ALL_BLOCKS : blocks.join(','),
      blocks,
    });
    res.json({ jobId });
  }));

// ── POST /day-ref-data/load-from-proc, /day-var-ref-data/load-from-proc ────
// SP_AKS_DAY_REF_LOAD / SP_AKS_DAY_VAR_REF_LOAD(P_FROM_DATE, P_TO_DATE, P_RUN_TYPE, ...)
// The window is REQUIRED and capped: the day-wise table is 31M rows per FY and
// the source procedure takes @FROM_DATE/@TO_DATE for the same reason. The article
// table (Day Variant) is ~11M rows per MONTH of ACT_SALE and ~13.5M per DAY of stock,
// so its stock run types are capped to a shorter window.
function startDayLoad(slug, body) {
  const from = String(body?.from_date || '').trim();
  const to   = String(body?.to_date   || '').trim();
  const bad = m => Object.assign(new Error(m), { status: 400 });
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) throw bad('from_date and to_date are required, as YYYY-MM-DD');
  if (from > to) throw bad('from_date must be on or before to_date');
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
  if (days > 366) throw bad(`window is ${days} days; load at most 366 days at a time`);
  const runType = String(body?.run_type || 'ACT_SALE').trim().toUpperCase();
  if (runType !== ALL_BLOCKS && !DAY_RUNTYPES.includes(runType)) {
    throw bad(`run_type must be one of ${DAY_RUNTYPES.join(', ')} or ${ALL_BLOCKS}`);
  }
  const runTypes = runType === ALL_BLOCKS ? DAY_RUNTYPES : [runType];
  if (slug === 'day-var-ref-data' && days > 31 && runTypes.some(t => /STK|STOCK/.test(t))) {
    throw bad(`Stock at article grain is ~13.5M rows per day: load stock run types at most 31 days at a time (asked ${days}).`);
  }
  return startProcJob(slug,
    runTypes.map(t => ({ argSql: `'${from}'::DATE, '${to}'::DATE, '${t}'`, label: t })),
    { from_date: from, to_date: to, run_type: runType, run_types: runTypes, days });
}
for (const slug of ['day-ref-data', 'day-var-ref-data']) {
  const perm = PROC_LOADERS[slug].perm || TABLES[slug].perm;
  router.post(`/${slug}/load-from-proc`, requirePermission(perm), asyncHandler(async (req, res) => {
    try { res.json({ jobId: startDayLoad(slug, req.body) }); }
    catch (e) { if (!e.status) throw e; res.status(e.status).json({ error: e.message }); }
  }));
}

module.exports = router;
/* the Dump Scheduler's daily Day Variant load (dumpScheduler/index.js) — the same job as the page's button */
module.exports.startDayLoad = startDayLoad;
module.exports.procJob = id => procJobs.get(id) || null;
module.exports.TABLES = TABLES;

module.exports._test = { ...(module.exports._test || {}), buildCompactRecords, parseWideBuffer };
