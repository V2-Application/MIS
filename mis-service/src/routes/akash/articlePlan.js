'use strict';
/* ============================================================================
   akash/articlePlan.js — AKASH SIR MODULE : ARTICLE PLANNING (phase P6)
   ----------------------------------------------------------------------------
   Mounted at /api/aks-article.

   THE FIRST MODULE THAT PLANS BELOW MAJ_CAT
   Every planning module up to P5 has MAJ_CAT as its finest grain. Article
   Planning plans at GEN_ART x CLR — the article-colour. The reference for the
   whole shape is the `ST-GEN_CLR-ART` sheet of
   "4.8 SALE& DISP NEW TEMPLATE-GEN_CLR_ART 27-4-2026 - KUDDI.xlsb", documented
   column-by-column in docs/ARTICLE_SALE_PLAN_TEMPLATE.md (430 columns, 146,400
   rows, 400 stores x 303 GEN_ARTs).

   ══════════════════════════════════════════════════════════════════════════
   WHAT THIS FILE DOES AND DOES NOT CONTAIN
   ══════════════════════════════════════════════════════════════════════════
   IT CONTAINS the two hierarchy readers the page needs, and a preflight.

   IT DOES NOT CONTAIN THE PLAN COMPUTE. The algorithm — the chain
       SALE_BGT_Q-MAJ -> BGT ST-MAJ-CAT STR -> ART DISP QTY
                      -> (INI) BULK ART SALE AVG
                      -> (FINAL) AUTO SALE AVG -> (FINAL) AUTO SALE TTL
                      -> (FINAL) ART SALE (GEN-ART CAP) TTL
   is not specified yet. In the source workbook those columns are all 0.0,
   because the two sheets that feed them (`BULK-ART` and `MIN & MAX`) are
   header-only, so the workbook does not define the arithmetic either — only the
   cell formulas would, and they have not been read out.

   There is therefore NO /article-plan endpoint and NO GOLD result table. That
   is deliberate and it is the honest state: an endpoint returning zeros, or a
   result table whose columns were guessed, would both look finished. When the
   logic arrives it lands as db-scripts/262 (GOLD) plus a compute here, and the
   page's `planLogicDefined` flag flips.

   ══════════════════════════════════════════════════════════════════════════
   WHY THE ARTICLE MASTER IS NOT SERVED FROM THIS FILE
   ══════════════════════════════════════════════════════════════════════════
   It is a plain table needing a grid, an export, a template and an upload —
   which akash/masterData.js already provides for all 16 tables it registers.
   The article master is registered there as slug `article-master`, so it is
   reached at /api/aks-upload/article-master. Adding a second implementation
   here would be the drift that map exists to prevent.

   Endpoints
     GET /hierarchy/store      distinct values at one store level, cascading
     GET /hierarchy/product    distinct values at one product level, cascading
     GET /preflight            is the module's data actually loadable yet?
   ============================================================================ */

const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { requireAuth, JWT_SECRET } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const { registerReset }     = require('./aksReset');

// The LYSM rollup scans 389M VBRP rows, so it is built on the load warehouse
// rather than whatever the request inherited — same choice generate-seg-qty
// makes for the same reason (transferInMonth.js:73).
const LOAD_WH = process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';

// One coarse permission for the module, matching how P5 OPT PR is gated
// (db-scripts/204 uses a single aks_opt_pr for all six of its pages).
const PERM = 'aks_article:view';

router.use(requireAuth);
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const SLV = n => `${sf.SCHEMA.SILVER}.${n}`;
/* The enterprise article dimension, pre-aggregated to GEN_ART, supplying the five
   attributes SLV_ART_MASTER declares but never populated. See the COALESCEs in
   SKELETON_COLS for coverage and why the master still wins.

   PRE-AGGREGATED, NOT JOINED RAW: DIM_PRODUCT is one row per article-colour-size,
   so joining it on GEN_ART directly would multiply every skeleton row by the
   article's variant count. MAX() over the group collapses that — the five
   attributes are properties of the style, constant across its variants.

   Bounded to the planning master so the GROUP BY runs over ~276 matched articles
   instead of all 3,622,114 rows of the dimension.

   BRONZE, NOT GOLD. This read V2RETAIL.GOLD.DIM_PRODUCT, which does not exist —
   every /skeleton/count and every Execute failed with a Snowflake compilation
   error that the route surfaced only as "Internal server error", so the page
   showed 0 stores / 0 articles / 0 rows with no clue why. The table is
   BRONZE.DIM_PRODUCT: db-scripts/260 renamed BRONZE.D_WEEKLY_DIM_PRODUCT to it,
   and db-scripts/265 already reads it under that name. GOLD.DIM_PRODUCT_V2 holds
   the same five attributes and resolves the identical 276 of 337 master articles,
   but BRONZE is the name the rest of the codebase uses — one name, one place. */
const DIM_PROD_ART = `LEFT JOIN (
      SELECT LEFT(LTRIM(MATNR, '0'), 10)  AS GEN_ART,
             MAX(MERGE_VENDOR_CODE)       AS VEND_CD,
             MAX(MERGE_VENDOR_NAME)       AS VEND_NM,
             MAX(MACRO_MVGR)              AS MVGR,
             MAX(REG_SEG)                 AS REG_SEG,
             MAX(M_FAB_1)                 AS FAB
      FROM V2RETAIL.BRONZE.DIM_PRODUCT
      WHERE LEFT(LTRIM(MATNR, '0'), 10) IN (SELECT GEN_ART FROM ${SLV('SLV_ART_MASTER')})
      GROUP BY 1
    )`;

// The PLANNING store universe, not the raw table: SLV_DIM_STORE also holds the 39
// non-store plants (RDCs, hubs, offices) as of db-script 337, and every one of them
// would otherwise arrive here as a store. The view is that table minus the plants.
const T_STORE   = SLV('VW_DIM_STORE_PLANNING');
const T_PRODUCT = SLV('SLV_DIM_PRODUCT');
const T_ARTICLE = SLV('SLV_ART_MASTER');

/* ============================================================================
   THE TWO HIERARCHIES
   ----------------------------------------------------------------------------
   Both are served as CASCADING DISTINCT LISTS rather than one nested tree.

   That is a size decision, not a style one: the product hierarchy bottoms out at
   GEN_ART x CLR, which is ~110k article-colours against a full catalogue, and
   the store side is 400 stores. A single tree response would be megabytes on
   every page load, of which the user opens one branch. Each level is instead one
   small query filtered by the levels already chosen — the same shape the OPT PR
   page's header dropdowns use (/co-opt-pr-run distinct_col).

   `levels` is a WHITELIST, and it is what makes interpolating a column name into
   the SQL safe. Values are always bound. A level not in the list is a 400, never
   a query — never relax this into "any column the caller names".
   ========================================================================== */

/*
   LEVELS vs ATTRIBUTES — the distinction the first version of this file missed.

   `levels` are the DRILL-DOWN: each one is narrowed by the levels above it, and
   the order is the hierarchy. `attributes` describe the leaf and do NOT nest —
   SSN, vendor, range segment and MVGR are properties of an article, not steps on
   the way down to one. They were originally all thrown into `levels`, which made
   the cascade claim, wrongly, that picking a season narrows to a category.

   Both are whitelisted for filtering; only `levels` cascade.

   Source for the shape: row 107 of the workbook's ST-GEN_CLR-ART sheet —
     MAJCAT | GEN_ART | <composite> | MC_DESC | GEN_ART DESC | CLR | MRP
     | M-VEND-CD | M-VEND-NM | RNG SEG | MVGR | SSN
   where MC_DESC and GEN_ART DESC are the DESCRIPTIONS of the two levels beside
   them, and everything from MRP rightwards is an attribute of the article-colour.
*/
const HIERARCHY = {
  store: {
    table: T_STORE,
    // Broad -> narrow. RDC is the distribution root, STATE/AREA are geography,
    // ST_CD is the leaf. ST_NM is the leaf's DESCRIPTION, not a level below it.
    levels: ['RDC_CD', 'HUB_CD', 'STATE', 'ST_CD'],
    describes: { RDC_CD: 'RDC_NM', HUB_CD: 'HUB_NM', ST_CD: 'ST_NM' },
    attributes: ['RDC_NM', 'HUB_NM', 'ST_NM', 'AREA', 'STATUS'],
    label: 'Store',
  },
  product: {
    // Read from the ARTICLE master, not SLV_DIM_PRODUCT, for MAJ_CAT and below:
    // SLV_DIM_PRODUCT stops at MAJ_CAT and has no GEN_ART or CLR, so it cannot
    // answer the two levels this module exists for. The upper levels agree
    // between the two tables because the article master carries its own
    // SEG / DIV / SUB_DIV / MAJ_CAT columns.
    table: T_ARTICLE,
    levels: ['SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'GEN_ART', 'CLR'],
    describes: { GEN_ART: 'ART_DESC', CLR: 'NEW_CLR' },
    // Attributes of the article-colour. All of these are EMPTY on the currently
    // loaded 731-row file except NEW_CLR — measured, see /preflight.
    attributes: ['ART_DESC', 'NEW_CLR', 'CORE_ART_NEW', 'MRP',
                 'SSN', 'RNG_SEG', 'MACRO_MVGR', 'MERGV_CD', 'MERGV_NM',
                 'FAB', 'BULK_ART_STATUS'],
    label: 'Product / Article',
  },
};

/** Every column a caller may name, for either browsing or filtering. */
const filterable = kind => [...HIERARCHY[kind].levels, ...HIERARCHY[kind].attributes];

/**
 * The ONE cast used both to LIST a column's values and to FILTER on them.
 *
 * It must be the same expression in both places or numeric columns silently
 * match nothing: SPLIT() yields strings and ARRAY_CONTAINS compares types
 * strictly, so the number 600 never equals the string '600'. Casting only in the
 * filter does not fix it either — CAST(MRP AS VARCHAR) is '600.0000', not '600',
 * so a hand-typed '600' still misses.
 *
 * Using one cast on both sides makes the round-trip exact by construction: the
 * value the dropdown offers is character-for-character the value the filter
 * accepts. Change this and you must change it for both.
 */
const castCol = col => `CAST(${sf.q(col)} AS VARCHAR(300))`;

/* A cap, and it is reported rather than silent. 5,000 is well above any real
   dropdown and well below "accidentally streamed the catalogue". When it bites,
   the response says so and the caller is expected to narrow a parent level —
   which is the point of a cascading hierarchy. */
const LEVEL_LIMIT = 5000;

/**
 * GET /hierarchy/:kind?level=COL&<parent>=<value>&<parent>=<v1>|<v2>
 *
 * Any OTHER whitelisted level passed as a query param becomes a filter, so the
 * same endpoint serves every depth without a per-level route. Multi-select is
 * pipe-delimited, matching the convention the OPT PR page already uses.
 */
router.get('/hierarchy/:kind', requirePermission(PERM), asyncHandler(async (req, res) => {
  const spec = HIERARCHY[String(req.params.kind || '').toLowerCase()];
  if (!spec) {
    return res.status(400).json({
      error: `unknown hierarchy "${req.params.kind}" (expected: ${Object.keys(HIERARCHY).join(', ')})`,
    });
  }

  const kind = String(req.params.kind || '').toLowerCase();
  const level = String(req.query.level || '').toUpperCase();
  // Browsable = levels OR attributes (a dropdown of seasons is legitimate); only
  // levels cascade. Rejecting anything else is what makes interpolating the
  // column name into the SQL below safe.
  if (!filterable(kind).includes(level)) {
    return res.status(400).json({
      error: `unknown level "${req.query.level}" for the ${spec.label} hierarchy`,
      levels: spec.levels, attributes: spec.attributes,
    });
  }

  // Narrow by every OTHER whitelisted column present in the query.
  const binds = {};
  // The blank guard is applied to the CAST, not the raw column: `MRP <> ''`
  // makes Snowflake coerce '' to a number and fail with "Numeric value '' is not
  // recognized". Casting first makes the guard work for numeric and string
  // levels alike, and matches the value list below.
  const conds = [`${sf.q(level)} IS NOT NULL`, `${castCol(level)} <> ''`];
  for (const col of filterable(kind)) {
    if (col === level) continue;
    const raw = req.query[col] ?? req.query[col.toLowerCase()];
    const vals = String(raw ?? '').split('|').map(s => s.trim()).filter(Boolean);
    if (!vals.length) continue;
    const p = `f_${col}`;
    binds[p] = vals.join('|');
    // Same ARRAY_CONTAINS/SPLIT form as akash/optPr.js splitListPredicate:
    // Snowflake has no STRING_SPLIT, and this keeps the predicate scalar.
    conds.push(`ARRAY_CONTAINS(${castCol(col)}::VARIANT, SPLIT(@${p}, '|'))`);
  }

  const rows = await sf.query(
    `SELECT DISTINCT ${castCol(level)} AS V
     FROM ${spec.table}
     WHERE ${conds.join(' AND ')}
     ORDER BY V
     LIMIT ${LEVEL_LIMIT + 1}`, binds);

  const values = rows.map(r => r.V).filter(v => v != null);
  const truncated = values.length > LEVEL_LIMIT;
  res.json({
    kind: req.params.kind, level, values: truncated ? values.slice(0, LEVEL_LIMIT) : values,
    total: truncated ? LEVEL_LIMIT : values.length,
    // Never a silent cap — see the note on LEVEL_LIMIT.
    ...(truncated ? {
      truncated: true,
      hint: `More than ${LEVEL_LIMIT} distinct ${level} values matched. Narrow a parent `
          + `level (${spec.levels.slice(0, spec.levels.indexOf(level)).join(' / ') || 'none available'}).`,
    } : {}),
  });
}));

/* ── GET /preflight ─────────────────────────────────────────────────────────
   Whether this module can do anything yet, stated per input rather than as one
   boolean. The module's own habit (GET /preflight in akash/optPr.js) — and the
   reason it exists there is the reason it exists here: an empty grid and a
   missing table look identical in the UI, and one of them is a data-loading job
   while the other is a migration that was never applied.
   ------------------------------------------------------------------------- */
router.get('/preflight', requirePermission(PERM), asyncHandler(async (_req, res) => {
  const check = async (schema, table) => {
    try {
      if (!(await sf.tableExists(schema, table))) return { exists: false, rows: 0 };
      const n = await sf.scalar(`SELECT COUNT(*) FROM ${SLV(table)}`);
      return { exists: true, rows: Number(n || 0) };
    } catch (e) { return { exists: false, rows: 0, error: e.message }; }
  };

  const [article, store, product] = await Promise.all([
    check('AKS_SILVER', 'SLV_ART_MASTER'),
    check('AKS_SILVER', 'SLV_DIM_STORE'),
    check('AKS_SILVER', 'SLV_DIM_PRODUCT'),
  ]);

  const blockers = [];
  if (!article.exists) blockers.push('AKS_SILVER.SLV_ART_MASTER does not exist — apply db-scripts/261_aks_article_silver.sql');
  else if (!article.rows) blockers.push('SLV_ART_MASTER is empty — upload the BULK-ART article master on the Article Master page');
  if (!store.rows)   blockers.push('SLV_DIM_STORE is empty — upload/sync the Store Master (the store hierarchy reads it)');
  if (!product.rows) blockers.push('SLV_DIM_PRODUCT is empty — upload the Product Master. NOTE: this is the same gap that zeroes ACC_DENSITY in OPT PR');

  res.json({
    ok: blockers.length === 0,
    inputs: { SLV_ART_MASTER: article, SLV_DIM_STORE: store, SLV_DIM_PRODUCT: product },
    hierarchies: Object.fromEntries(Object.entries(HIERARCHY).map(([k, v]) => [k, {
      levels: v.levels,          // cascade, in drill-down order
      describes: v.describes,    // level -> the column that names it
      attributes: v.attributes,  // filterable, but NOT part of the drill-down
    }])),
    /* Columns the workbook's identity block has that NOTHING on Snowflake can
       supply. Reported rather than emitted as always-empty columns, because a
       column that is always NULL reads as "no data for these rows" instead of
       "this field was never sourced".
         MC_DESC / MC CD  — the major-category description and report code
                            (workbook source name REPORT_MC_CD_2). Absent from
                            SLV_ART_MASTER and SLV_DIM_PRODUCT alike.
       And columns that exist but are UNFILLED by the current article file:
         M-VEND-CD/NM, RNG SEG, MVGR, SSN, FAB, BULK ART STATUS — 0 of 731 rows.
         SSN still resolves in the export, via Product Master on MAJ_CAT, which
         means season is at CATEGORY grain. If season varies per article that is
         wrong and the article file has to carry it. */
    identityGaps: {
      missingColumns: ['MC_DESC', 'MC_CD'],
      emptyOnCurrentFile: ['MERGV_CD', 'MERGV_NM', 'RNG_SEG', 'MACRO_MVGR', 'FAB',
                           'SSN', 'BULK_ART_STATUS'],
      note: 'SSN is empty on the article master; the export falls back to Product Master '
          + 'on MAJ_CAT, so season is category-grain, not article-grain.',
    },
    // The single most important thing this endpoint reports. See the header.
    planLogicDefined: false,
    outstanding:
      'P6 — the article sale-plan compute is NOT implemented. The chain (SALE_BGT_Q-MAJ -> '
      + 'BGT ST-MAJ-CAT STR -> ART DISP QTY -> (INI) BULK ART SALE AVG -> (FINAL) AUTO SALE '
      + 'AVG/TTL -> (FINAL) ART SALE (GEN-ART CAP) TTL) has not been specified. The source '
      + 'workbook holds 0.0 in every one of those columns because BULK-ART and MIN & MAX are '
      + 'header-only there, so the formulas are the only specification and have not been read '
      + 'out. No GOLD result table has been created, deliberately: its column list would be a '
      + 'guess. See docs/ARTICLE_SALE_PLAN_TEMPLATE.md section 3.',
    blockers,
  });
}));

/* ============================================================================
   EXECUTION — the plan SKELETON
   ----------------------------------------------------------------------------
   What "Execute" produces today: one row per STORE x ARTICLE-COLOUR, carrying the
   store hierarchy and the product/article hierarchy. That is PART-A and PART-B of
   the `ST-GEN_CLR-ART` sheet (docs/ARTICLE_SALE_PLAN_TEMPLATE.md §3) — the row
   set the plan measures will eventually hang off, and the part that is fully
   determined by the two masters.

   It is NOT the plan. No measure column is emitted, because no measure is
   specified yet. Calling this "Execute" is honest only as long as what it
   executes is the skeleton build, which is what the page says.

   SOURCES, exactly as asked:
     store hierarchy    AKS_SILVER.SLV_DIM_STORE   (Store Master)
     article hierarchy  AKS_SILVER.SLV_ART_MASTER  (Article Master)
     category attrs     AKS_SILVER.SLV_DIM_PRODUCT (Product Master), on MAJ_CAT

   ══ VOLUME IS THE DESIGN CONSTRAINT, NOT AN AFTERTHOUGHT ═══════════════════
   666 stores x 731 articles = 486,846 rows, measured. At ~28 columns that is
   ~13.6 M cells. SheetJS builds one JS object per cell, so an .xlsx of the full
   cross join is several GB of heap — and this service has been OOM-killed by
   holding a wide result in memory before (see the note on streamStaged in
   akash/optPr.js). So:

     · CSV is STREAMED with sf.stream() — constant memory, any size, written
       straight to the HTTP response. This is the default and the only format
       that can serve the full scope.
     · XLSX is BUFFERED and therefore CAPPED at XLSX_MAX_ROWS. Over the cap the
       request is refused with the row count and a pointer to CSV, rather than
       being silently truncated to the first N rows.

   GET /skeleton/count first so the page can show the row count BEFORE anyone
   downloads half a million rows by accident.
   ========================================================================== */

const T_ARTICLE_ALIAS = 'a';

/* Column layout of the export. Order matters — it mirrors the workbook's
   PART-A then PART-B then the density block, so a reader can line the two up. */
const SKELETON_COLS = [
  // ── PART-A : store hierarchy (Store Master) ──
  ['ST_CD',        's.ST_CD'],
  ['ST_NM',        's.ST_NM'],
  ['OP_DATE',      's.OP_DATE'],
  ['STAT',         's.STATUS'],
  ['RDC_CD',       's.RDC_CD'],
  ['RDC_NM',       's.RDC_NM'],
  ['HUB_CD',       's.HUB_CD'],
  ['HUB_NM',       's.HUB_NM'],
  ['STATE',        's.STATE'],
  ['AREA',         's.AREA'],
  // ── PART-B : product / article hierarchy (Article Master) ──
  // Order follows row 107 of ST-GEN_CLR-ART: the level, then its composite key,
  // then the DESCRIPTIONS of the levels, then the article's attributes.
  ['SEG',          'a.SEG'],
  ['DIV',          'a.DIV'],
  ['SUB_DIV',      'a.SUB_DIV'],
  ['MAJ_CAT',      'a.MAJ_CAT'],
  ['GEN_ART',      'a.GEN_ART'],
  // The workbook's second (duplicate-looking) GEN_ART column. Row 104 gives it
  // NO source column, and the NAT sheet names the same position
  // MAJCATGEN_ARTCLR — so it is a FORMULA: MAJ_CAT || GEN_ART || CLR. It is the
  // workbook's own article key, and it is exactly the three columns aksPromote
  // keys SLV_ART_MASTER on. Emitted so an export can be joined back to the
  // workbook on the key the workbook actually uses.
  ['MAJCAT_GEN_ART_CLR', "a.MAJ_CAT || a.GEN_ART || a.CLR"],
  // CORE_ART_NEW — the article-number + colour composite. CALCULATED here from
  // GEN_ART || CLR rather than read from a.CORE_ART_NEW.
  //
  // The stored column carries THREE patterns. db-scripts/260 documents them and
  // a re-measure against the live 731 rows of SLV_ART_MASTER (2026-08-14) agrees
  // exactly:
  //     647  GEN_ART || CLR
  //      49  GEN_ART alone      — 260 calls this a "colour-agnostic core article"
  //      35  GEN_ART || NEW_CLR — NEW_CLR is a colour STANDARDISATION, not a
  //                               typo: 105 distinct CLR collapse to 55 NEW_CLR
  //                               (CLR 'BLK' -> NEW_CLR 'JET_BLK')
  // None of those three is corrupt, and 260 argues for STORING the column
  // precisely because which token it carries is information held nowhere else.
  // That reasoning stands, and SLV_ART_MASTER.CORE_ART_NEW is left untouched.
  //
  // It is deliberately not what THIS export emits, for two reasons:
  //   1. The skeleton's grain is store x article x COLOUR. A key that omits the
  //      colour on 49 articles cannot identify a row at that grain.
  //   2. The stored column is not unique: 731 rows yield 725 distinct values, and
  //      four of those keys merge two GENUINELY DIFFERENT colours —
  //      1112098357OXF_BLU covers both M_BL and OXF_BLU — so joining an export on
  //      it silently collapses two article-colours into one.
  // GEN_ART || CLR yields 729 distinct values, always carries a colour, and its
  // only 2 collisions are true duplicate rows (same GEN_ART, same CLR twice).
  //
  // The column is KEPT and corrected, never dropped — same name, same position.
  // CLR cannot be NULL: aksPromote keys SLV_ART_MASTER on
  // (MAJ_CAT, GEN_ART, CLR), so the key_not_null assertion already guarantees it
  // (measured: 0 NULLs), which is why there is no COALESCE guard here.
  ['CORE_ART_NEW', 'a.GEN_ART || a.CLR'],
  ['GEN_ART_DESC', 'a.ART_DESC'],        // workbook header: "GEN_ART DESC"
  ['CLR',          'a.CLR'],
  ['NEW_CLR',      'a.NEW_CLR'],
  ['MRP',          'a.MRP'],
  /* THE ARTICLE MASTER FIRST, BRONZE.DIM_PRODUCT AS THE FALLBACK.
     These five are declared on SLV_ART_MASTER but are populated on ZERO of its
     731 rows — measured 2026-08-17, and /preflight already reports it as
     identityGaps.emptyOnCurrentFile. Reading them from the master alone exported
     five empty columns.

     BRONZE.DIM_PRODUCT is the enterprise article dimension (3,622,114 rows, keyed
     on MATNR) and carries all five. Coverage for the 633 master GEN_ARTs:
         MERGE_VENDOR_CODE / NAME  561    REG_SEG  561
         MACRO_MVGR                555    M_FAB_1  306
     So this fills ~89% of articles, except FAB which DIM_PRODUCT itself only has
     for 48% — that column stays partly blank and no other source has it.

     NOTE THE SPELLING: the range segment is REG_SEG in DIM_PRODUCT, not RNG_SEG.
     Its values ('V', 'P', 'E') are the same vocabulary OPT PR uses for RNG_SEG.

     COALESCE order is deliberate: the planning master WINS when it has a value,
     because it is what a planner edited. DIM_PRODUCT only fills the gap, so
     re-uploading a populated master silently takes precedence with no code
     change. NULLIF(TRIM(...),'') because the master stores blanks, not NULLs. */
  ['M_VEND_CD',    "COALESCE(NULLIF(TRIM(a.MERGV_CD), ''),   dp.VEND_CD)"],
  ['M_VEND_NM',    "COALESCE(NULLIF(TRIM(a.MERGV_NM), ''),   dp.VEND_NM)"],
  ['RNG_SEG',      "COALESCE(NULLIF(TRIM(a.RNG_SEG), ''),    dp.REG_SEG)"],
  ['MVGR',         "COALESCE(NULLIF(TRIM(a.MACRO_MVGR), ''), dp.MVGR)"],
  ['FAB',          "COALESCE(NULLIF(TRIM(a.FAB), ''),        dp.FAB)"],
  // SSN lives on BOTH masters. The article master's own value wins when present;
  // on the current data it is always NULL there, so this resolves to the Product
  // Master season — which is why it is a COALESCE and not a pick.
  ['SSN',          'COALESCE(a.SSN, p.SSN)'],
  // ── category attributes (Product Master), joined on MAJ_CAT ──
  ['MAJ_CAT_ST',   'p.MAJ_CAT_ST'],
  ['ASP',          'p.ASP'],
  ['ACP',          'p.ACP'],
  ['DENSITY_7FT',  'p.DENSITY_7FT'],
  ['ACC_DENSITY',  'p.ACC_DENSITY'],
];

/** XLSX is buffered, so it is capped. CSV is streamed and is not. */
const XLSX_MAX_ROWS = Number(process.env.AKS_ARTICLE_XLSX_MAX_ROWS || 150000);

/**
 * WHERE clause for one hierarchy, from whitelisted query params.
 * Shares the whitelist with GET /hierarchy/:kind — a level that cannot be
 * browsed cannot be filtered on either, which keeps the two consistent.
 */
function hierarchyWhere(kind, query, prefix) {
  const conds = [];
  // Scoped to THIS hierarchy so the per-master count queries can be given only
  // the binds they reference. The adapter warns on an unreferenced bind, and a
  // warning that fires on every healthy request is a warning nobody will read.
  const binds = {};
  for (const col of filterable(kind)) {
    const raw = query[col] ?? query[col.toLowerCase()];
    const vals = String(raw ?? '').split('|').map(s => s.trim()).filter(Boolean);
    if (!vals.length) continue;
    const p = `${prefix}_${col}`;
    binds[p] = vals.join('|');
    conds.push(`ARRAY_CONTAINS(${castCol(col)}::VARIANT, SPLIT(@${p}, '|'))`);
  }
  return { where: conds.length ? `WHERE ${conds.join(' AND ')}` : '', binds };
}

/* ============================================================================
   THE (LYSM) REFERENCE BANDS — workbook columns KO / LD / LS / MH / MW
   ----------------------------------------------------------------------------
   Five measures, each spread across one column per month, exactly as the
   `ST-GEN_CLR-ART` sheet lays them out. The month span is chosen in the UI, so
   the column list is built PER REQUEST rather than declared like SKELETON_COLS.

   Source of the numbers: AKS_SILVER.SLV_ART_LYSM_MONTH, long on month, rebuilt
   by POST /lysm/build. See db-scripts/264 for where each measure comes from and
   why (the sign flip on returns, and AVG-not-SUM on stock, are both recorded
   there because getting either wrong produces plausible-looking wrong numbers).

   GRAIN: the bands are read at ST_CD x GEN_ART x CLR from SLV_ART_LYSM_CLR_MONTH.
   SLV_ART_LYSM_MONTH is the ARTICLE rollup and is no longer a general fallback —
   see mv() for the one narrow case that still reads it, and db-scripts/278 for
   what the old fallback did to the report.
   ========================================================================== */
const T_LYSM    = SLV('SLV_ART_LYSM_MONTH');
const T_LYSM_CLR = SLV('SLV_ART_LYSM_CLR_MONTH');
const T_LYSM_MC = SLV('SLV_ART_LYSM_MAJCAT_MONTH');
/* BRONZE.DIM_PRODUCT is the SKU dimension, and its COLOR is already the article
   master's own short-code vocabulary — so the SKU bridges the two masters and no
   colour-name translation table stands between them (db-scripts/273 principle).
   This replaces SLV_ART_CLR_MAP + V_ART_CLR_SPLITTABLE, both retired by 278: the
   map stored NEW_CLR under the name CLR, so the export's `lc.CLR = a.CLR` join
   missed on 512 of the master's 731 article-colours and fell through to the
   article total. Do NOT reintroduce a colour-name map here. */
const T_DIM_PRODUCT = 'V2RETAIL.BRONZE.DIM_PRODUCT';

/* ── PER PC AREA — the per-row constant both derived bands hang off ──────────
   Read out of the workbook by COM on 2026-08-14 (pyxlsb returns cached values
   only, so the arithmetic was invisible until then):

       AF (PER PC AREA) = IFERROR(AD / AE, 0)
       AD (APF)         = VLOOKUP(ST-CD  -> Sheet2!AD:AE), default 24
       AE (AVG DNSTY)   = XLOOKUP(MAJCAT -> Sheet2!AG:AH)

   Verified on row 113 (HA10 / M_K_TRSR): 21.603 / 84 = 0.256, and the sheet
   shows 0.256.

   WE READ THE LIVE MASTERS, NOT THE WORKBOOK'S FROZEN COPY, so the two will not
   always agree. Measured:
     * APF        SLV_DIM_STORE.APF  HA10 = 22        workbook = 21.603
     * AVG DNSTY  SLV_DIM_PRODUCT.DENSITY_7FT
                  M_JEANS  = 70  AGREES with the workbook
                  M_K_TRSR = 126 vs the workbook's 84
   Sheet2 is a 27-Apr-2026 snapshot; PRODUCT_MASTER has moved on. For a FORWARD
   plan the live master is the right input, so that is what this uses — but a
   cell-for-cell tie-out against this particular workbook will differ wherever
   the masters have changed. To reproduce the workbook exactly, its Sheet2
   lookups would have to be uploaded as reference tables and read here instead.

   DENSITY_7FT, not BOOK_FOLD_DENSITY, and that is evidence-led rather than an
   assumption: HA10 is a BOOK-FOLD store, yet the workbook used 70 for M_JEANS —
   which is DENSITY_7FT (BOOK_FOLD_DENSITY is 105). The sheet does not switch on
   bookfold status.

   MAX() because the GROUP BY is over the skeleton's 32 ordinals: both values are
   constant within a store x article group, so MAX is the value itself. */
/* ── PRE-PIVOTED MEASURE JOINS ────────────────────────────────────────────────
   Every month-keyed source is joined as a SUBQUERY THAT ALREADY HOLDS ONE ROW
   PER KEY, with the months pivoted into columns, rather than as the raw table
   with `MONTH_DATE IN (...)` in the ON clause.

   THIS IS A CORRECTNESS-OF-COST FIX, AND THE COST WAS FATAL. Joining the raw
   tables multiplies: each source contributes its matched months to every
   skeleton row, and seven such joins multiply TOGETHER before the GROUP BY
   collapses them again. Measured on three stores (2,193 output rows) on
   2026-08-19:

       SLV_ART_LYSM_MONTH        7.3 rows per key
       SLV_ART_LYSM_MAJCAT_MONTH 9.8
       SLV_SALE_BGT              9.0
       SLV_SALE_BGT_EXT          8.5
       SLV_STORE_MONTH_DISP     16.8
       SLV_MTF_DISP_QTY         12.0

   which multiply to ~1.1M intermediate rows for every one of the 2,193 output
   rows — about 2.4 BILLION rows to build a 2,193-row answer. The symptom was
   superlinear: 201 columns alone took 21.6s and 149 alone 5.0s, but the two
   together did not finish inside the 300-second warehouse statement timeout.

   A COUNT(*) OVER THE SAME QUERY RUNS IN SECONDS AND PROVES NOTHING — Snowflake
   prunes select-list expressions it does not need, so the count never computes
   the measures and never pays for the fan-out. Time a CTAS, not a count.

   Pivoting inside the subquery makes every join one-to-one, so the intermediate
   is the skeleton itself. The outer MAX() wrappers and GROUP BY are kept: over a
   single row MAX is the identity, and keeping them means the band generators did
   not have to change shape. */

/** One row per key, months pivoted to `COL__YYYY-MM-DD` columns. */
function pivotSub(table, keyCols, measureCols, monthDates, monthCol) {
  const mcol = monthCol || 'MONTH_DATE';
  const inList = monthDates.length ? monthDates.map(d => `'${d}'`).join(', ') : "''";
  const cells = [];
  for (const c of measureCols) {
    for (const d of monthDates) {
      cells.push(`MAX(CASE WHEN ${mcol} = '${d}' THEN ${c} END) AS "${c}__${d}"`);
    }
  }
  // A source with no months still has to produce the key columns, or the ON
  // clause would not compile — hence the harmless MAX(NULL) placeholder.
  if (!cells.length) cells.push('MAX(NULL) AS "__EMPTY"');
  return `(SELECT ${keyCols.join(', ')}, ${cells.join(', ')}
             FROM ${table}
            WHERE ${mcol} IN (${inList})
            GROUP BY ${keyCols.map((_, i) => i + 1).join(', ')})`;
}

/** Read one pivoted cell. MAX() is the identity here — see pivotSub. */
const pv = (alias, col, d) => `MAX(${alias}."${col}__${d}")`;

const PER_PC_AREA =
  'IFF(COALESCE(MAX(p.DENSITY_7FT), 0) = 0, 0, MAX(s.APF) / MAX(p.DENSITY_7FT))';

/* MATNR -> (GEN_ART, CLR), from the SKU dimension. Shared by all three builds —
   the (LYSM) months, the ACT REF windows and the stock ladder — because three
   copies is three chances for one to drift to a different colour source and start
   disagreeing with its siblings on the same row.

   GEN_ART IS DERIVED FROM MATNR, NOT READ FROM GEN_ART_NUMBER. DIM_PRODUCT's
   GEN_ART_NUMBER is NUMERIC and stringifies as '1124014051.00000', which then
   misses every join against the master's clean '1124014051'. That cost a rebuild
   to find (db-scripts/279) — LEFT(LTRIM(MATNR,'0'),10) is the expression the other
   builds already use, and the two agree on all 6,293 SKUs of the master. */
const MCOL_CTE = `mcol AS (
      SELECT DISTINCT LTRIM(d.MATNR, '0')          AS MATKEY,
             LEFT(LTRIM(d.MATNR, '0'), 10)         AS GEN_ART,
             UPPER(TRIM(d.COLOR))                  AS CLR
        FROM ${T_DIM_PRODUCT} d
       WHERE d.MATNR IS NOT NULL
         AND NULLIF(TRIM(d.COLOR), '') IS NOT NULL
         AND EXISTS (SELECT 1 FROM ${T_ARTICLE} am
                     WHERE am.GEN_ART = LEFT(LTRIM(d.MATNR, '0'), 10))
    )`;

/* ARTICLES THE MASTER GIVES EXACTLY ONE COLOUR. One row per article, so it can
   never fan the skeleton out — which is the whole reason mv()'s fallback is safe
   when gated on it. */
const ONE_CLR_SUB = `(SELECT GEN_ART
                            FROM ${T_ARTICLE}
                           WHERE NULLIF(TRIM(CLR), '') IS NOT NULL
                           GROUP BY GEN_ART
                          HAVING COUNT(DISTINCT UPPER(TRIM(CLR))) = 1)`;

/* A (LYSM) measure for one month.

   COLOUR GRAIN, AND THE ARTICLE ROLLUP IS NOT A GENERAL FALLBACK. `lc` is the
   colour rollup, keyed store x article x CLR off the SKU. `l` is the article
   rollup, which knows nothing about colour.

   WHAT THE OLD `COALESCE(lc, IFF(not splittable, l, 0), 0)` DID — db-scripts/278
   measured it on HA10 / 1124014051 / AUG-2025. The article sold across ELEVEN
   colours totalling 6,190.56; the master lists THREE. The fallback wrote 6,190.56
   onto BEG and onto BLK — 13x and 3.7x their true figures — and because it wrote
   the SAME number to both, it looked like a working plan rather than a fault. Any
   SUMIF over the colour rows then multiplied the article by its colour count.
   Measured on the 04-Sep-2026 export: 16 articles, 34 colour rows, 11,705,543.32
   of pure duplication in AUG-2026 SALE-VAL alone.

   THE ONE CASE THE ARTICLE ROLLUP IS STILL RIGHT is an article the master gives
   exactly ONE colour. There is then a single colour row per store to receive the
   figure, so no other row can also claim it and the colour rows still sum to the
   article total EXACTLY — the duplication is arithmetically impossible, not merely
   unlikely. That case is worth keeping because it is where the colour rollup has
   nothing to offer: the pseudo-colour 'A_MIX' has no SKU-level counterpart at all,
   and 11 such articles carried 17.9M of AUG-2026 sale (measured 2026-09-07).
   db-scripts/278's plain COALESCE(lc, 0) sent every one of them to 0.

   FOR A MULTI-COLOUR ARTICLE A MISSING COLOUR ROW MEANS ZERO, because that is
   what it means: that colour neither sold nor held stock there that month. Never
   widen this gate to multi-colour articles — that is the fault above.

   AND NEVER WRITE IT AS A PLAIN COALESCE(lc, l, 0) EITHER. The colour rollup holds
   a row only where a colour actually had data, so a colour that sold nothing that
   month has NO row, and an ungated COALESCE hands it the whole article's figure.
   Observed on HA10 / 1130130304 for JUL-26: OLV_GRN 2,428.58 and SFT_GRY 714.28
   were the only colours that sold, yet A_MIX, JET_BLK and NAV_BLU each reported
   3,142.86 — precisely their sum. Three colours claiming the whole article, and
   the rows no longer summing to it. The gate is what prevents that, so the gate is
   the line's correctness.

   MAX(one.GEN_ART) because this sits inside the aggregate SELECT; `one` joins one
   row per article, so MAX is that row. */
const mv = (col, d) => `COALESCE(${pv('lc', col, d)},
                                 IFF(MAX(one.GEN_ART) IS NOT NULL, ${pv('l', col, d)}, 0),
                                 0)`;

/** A CATEGORY-grain measure for one month, from the maj-cat rollup. */
const cv = (col, d) => `COALESCE(${pv('mc', col, d)}, 0)`;

/* Band order IS the workbook's column order — KO, LD, LS, MH, MW, then NL
   (AREA) and ON (GEN-ART PSF). The export is read positionally against the
   sheet, so this array is a contract, not a preference: same rule as
   MTF_EXPORT_DB_ORDER in transferInMonth.js.

   The first five come straight from the rollup. The last two are DERIVED per
   month from the rollup plus the two masters, exactly as the sheet derives them.

   NOT INCLUDED, because the workbook does not define them either:
     NZ  MAJ-CAT GP PSF   empty in every row of the source — no formula, no data
     PB  GP PSF ACH%      = MAX(IFERROR(ON/NZ, 0), 0), and NZ is empty, so this
                            is identically 0. Emitting a column of zeros would
                            look like a computed result.

   BAND NAMES ARE THE SHEET'S OWN, verbatim from header row 106. Note the first
   five carry the "(LYSM) GEN-ART" prefix and the last two DO NOT — in the
   workbook AREA (NL) and GEN-ART PSF (ON) are separate top-level bands, not part
   of the LYSM group. Prefixing them would both misname them and produce
   "GEN-ART GEN-ART PSF". */
const LYSM_MEASURES = [
  ['(LYSM) GEN-ART SALE-VAL', d => mv('SALE_V', d)],
  ['(LYSM) GEN-ART SALE-QTY', d => mv('SALE_Q', d)],
  ['(LYSM) GEN-ART GM-VAL',   d => mv('GM_V',   d)],
  ['(LYSM) GEN-ART STK-VAL',  d => mv('STK_V',  d)],
  ['(LYSM) GEN-ART STK-QTY',  d => mv('STK_Q',  d)],
  // NL: =MW * $AF  — stock QUANTITY times per-piece area. Confirmed on row 113:
  //     27.000 x 0.256 = 6.912, and the sheet shows 6.912.
  ['AREA',     d => `${mv('STK_Q', d)} * ${PER_PC_AREA}`],
  // ON: =IFERROR((LS / NL) / 30, 0) — gross margin per square foot PER DAY.
  //     The /30 is in the sheet's row-level formula and is easy to miss: the
  //     TOTALS rows (109/110) omit it, so a check against those disagrees by 30x.
  //     Confirmed on row 113: (1894.380 / 6.912) / 30 = 9.136, sheet shows 9.136.
  ['GEN-ART PSF', d => {
    const area = `${mv('STK_Q', d)} * ${PER_PC_AREA}`;
    return `IFF(${area} = 0, 0, (${mv('GM_V', d)} / (${area})) / 30)`;
  }],
  // NZ: the CATEGORY benchmark, precomputed per store x maj-cat x month in
  //     SLV_ART_LYSM_MAJCAT_MONTH. Pasted in the workbook, reverse engineered
  //     here — see db-scripts/264 for what it is not, what it is, and why it is
  //     empty over a historical month range.
  ['MAJ-CAT GP PSF', d => cv('GP_PSF', d)],
  // PB: =MAX(IFERROR(ON / NZ, 0), 0). Verified on row 113:
  //     9.136 / 9.23202951575336 = 0.989573730567258, the sheet's exact value.
  //
  //     EMITTED AS A RAW FRACTION, not x100 — 0.9896, not 98.96. These columns
  //     are PERCENT-FORMATTED in the destination workbook, so the cell format
  //     supplies the "%" and multiplying here would render 9896%. That matches
  //     the sheet exactly: PB111 holds 0.989573730567258 and displays "99%".
  //     (Reverted from x100 on 2026-08-17 for this reason — do not re-add it
  //     without also removing the percent format on the receiving column.)
  ['GP PSF ACH%', d => {
    const area = `${mv('STK_Q', d)} * ${PER_PC_AREA}`;
    const psf  = `IFF(${area} = 0, 0, (${mv('GM_V', d)} / (${area})) / 30)`;
    const base = cv('GP_PSF', d);
    return `IFF(COALESCE(${base}, 0) = 0, 0, GREATEST((${psf}) / (${base}), 0))`;
  }],
];

/* A ceiling on the span. 5 measures x N months, so 24 months is already 120
   extra columns; without a cap a mistyped range could ask for hundreds. */
const LYSM_MAX_MONTHS = 24;

const LYSM_MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];

/* Local copies of the month helpers rather than an import from masterData.js.
   That router does not export them (it exports only `router` and `TABLES`), and
   every other module in this codebase carries its own copy for the same reason —
   see resolveMonthYear in transferInMonth.js and strictMonthCol in masterData.js,
   which this mirrors. Accepts MMM-YYYY and MMM-YY; returns the canonical
   MMM-YYYY, or null. Null is the whole validation story: an unparseable month
   yields no columns rather than an error, so a stale bookmark still exports. */
function lysmMonthToken(raw) {
  const s = String(raw ?? '').trim().toUpperCase();
  const m = s.match(/^([A-Z]{3})[-/. ]?(\d{2}|\d{4})$/);
  if (!m || !LYSM_MONTHS.includes(m[1])) return null;
  const yr = m[2].length === 2 ? `20${m[2]}` : m[2];
  return `${m[1]}-${yr}`;
}

/**
 * Expand ?from=MAY-2025&to=MAY-2026 into an ordered month list.
 *
 * Returns [] for anything unusable — absent, malformed, or reversed — and []
 * means "emit the plain 32-column skeleton", i.e. exactly today's behaviour.
 * A reversed range is silently swapped rather than refused: the two dropdowns
 * are independent, so picking the end month first is a normal thing to do.
 */
function parseMonthRange(query) {
  let from = lysmMonthToken(query.from ?? query.lysm_from);
  let to   = lysmMonthToken(query.to   ?? query.lysm_to);
  if (!from || !to) return [];

  const idx = tok => {
    const [mon, yr] = tok.split('-');
    return Number(yr) * 12 + LYSM_MONTHS.indexOf(mon);
  };
  if (idx(from) > idx(to)) [from, to] = [to, from];

  const out = [];
  for (let i = idx(from); i <= idx(to); i++) {
    if (out.length >= LYSM_MAX_MONTHS) break;
    const y = Math.floor(i / 12);
    const m = i % 12;
    out.push({
      // 'YYYY-MM-01' — the join key. Built by this function from a validated
      // token, never taken from the query string, which is what makes it safe
      // to interpolate below.
      date:  `${y}-${String(m + 1).padStart(2, '0')}-01`,
      label: `${LYSM_MONTHS[m]}-${y}`,
      // The workbook writes the short form in its header row: MAY-25, not
      // MAY-2025. Column names have to match the sheet to be diffable.
      short: `${LYSM_MONTHS[m]}-${String(y).slice(2)}`,
    });
  }
  return out;
}

/* ============================================================================
   THE ACT REF WINDOWS — bands BH (LW) / BY (MTD) / CP (L-30D) / DG (L-3M AVG)
   ----------------------------------------------------------------------------
   Four windows, 16 columns each, all relative to a reference date. Formulas read
   out of the workbook by COM on 2026-08-17 and verified against row 113; the
   sheet is anchored at 27-APR-2026 and the page's Reference date replaces that.

   FIVE MEASURES ARE FED — they carry no formula in the sheet and come from
   SLV_ART_ACTREF: STK VAL, STK QTY, SALE VAL, SALE QTY, GM-V.
   The other ELEVEN are arithmetic on those plus APF / AVG DNSTY:

     FIX        = STK_QTY / AVG_DNSTY
     PD AVG VAL = SALE_VAL / <period days>     LW:/F   MTD:/E   L30:/MIN(30,D)
     PD AVG QTY = SALE_QTY / <period days>
     REV QTY    = MAX(IF(GM% >= 30%, PD_QTY,
                         PD_QTY * MAX(50%, SALE_V/((SALE_V - GM_V)/(1-30%)))), 0)
     GM-%       = GM_V / SALE_VAL
     ASP        = PD_AVG_VAL / PD_AVG_QTY
     AREA       = FIX * APF                     (= STK_QTY * APF / DNSTY)
     STR        = STK_QTY / PD_AVG_QTY
     PSF (MAJ)  = PD_AVG_VAL / AREA
     PSF (FLR)  = SUM(PD_AVG_VAL) / SUM(AREA) across the store's floor
     ACH%       = PSF(MAJ) / MAX(20, PSF(FLR))

   TWO TRAPS WORTH THE INK.
   1. PSF (MAJ) here divides SALE value by area. MAJ-CAT GP PSF divides GROSS
      MARGIN by area. Same word, different measure — do not unify them.
   2. ACH% divides by MAX(20, PSF_FLR), not PSF_FLR. On a floor carrying almost
      no area the ratio would otherwise explode; the sheet floors it at 20.

   PSF (FLR) is a window function over the GROUPED output, partitioned by store
   and SEG — sheet column $J, which is what its SUMIFS keys on.
   ========================================================================== */
/* THE ACT REF WINDOWS COME FROM THE BUSINESS'S OWN KPI JOB, AT COLOUR GRAIN.

   BRONZE.MONTH_WISE_ST_ART_FIX_KPI_DATA — 54,637,611 rows keyed
   ST_CD x GEN_ART_NUMBER x COLOR x KPI x MONTH_DATE, verified unique on that
   grain (54,637,611 distinct keys, and no key straddles the two LOG_DATE write
   batches, so it is read directly with no de-duplication).

   WHY IT REPLACED THE VBRP AGGREGATION FOR LW / MTD / L-30D:

     IT IS THE BUSINESS'S OWN NUMBER. The windows are pre-computed by the KPI
     job rather than re-derived here, so the page cannot drift from what the
     business reports. It is also far cheaper than the VBRP aggregation it
     replaced — seconds instead of minutes.

     READ AT GEN_ART GRAIN, SUMMING COLOUR. This table is the only source that
     carries COLOR, and on 2026-08-20 these windows were keyed on it to give the
     export true colour grain. THAT WAS REVERTED THE SAME DAY because it emitted
     48 zero columns for almost every row:

       THE TWO SIDES USE DIFFERENT COLOUR VOCABULARIES. The KPI table's COLOR is
       a short code — BEG, BLK, WHT — while SLV_ART_MASTER.CLR frequently holds
       the long name — NTRL_BEG, JET_BLK. For HA10 / 1124014051 the build stored
       BEG / BLK / WHT and the master asked for JET_BLK / NTRL_BEG / WHT, so only
       WHT joined and LW, MTD and L-30D read 0 on the other two rows.

       The 99.7% pair-match figure quoted when that change was made did not hold
       up. It was measured with a correlated EXISTS that did not discriminate the
       way it appeared to, and the concrete row above contradicts it. Colour grain
       is worth having, but it needs a verified CLR <-> COLOR mapping first, and
       that cannot be built while the article master is in flux.

     L-3M keeps its own derivation from SLV_ART_LYSM_MONTH — see below.

   WINDOW SPANS, from MAX(DATA_DAYS), which is how the mapping was confirmed
   rather than assumed: LW = 7 days, MTD = 19 (= DAY of the 19-Aug snapshot),
   L30D = 30. QTR_TD is 50 and L6M is 181, so NEITHER is a 3-month window and
   L-3M keeps its own derivation from SLV_ART_LYSM_MONTH.

   COVERAGE IS ONE SNAPSHOT PER MONTH. Only FY 2026-2027 month 8 exists today,
   logged 2026-08-19. A reference date is matched to the snapshot for ITS MONTH,
   so any date inside a snapshotted month resolves to that snapshot — the windows
   are as-of the KPI job's own run, not as-of the requested day. Reference dates
   in months with no snapshot leave these 48 columns empty.

   DATA_DAYS IS DELIBERATELY NOT USED AS THE PERIOD DIVISOR. It is a per-article
   count of days that actually carried data (1..7 for LW), but the sheet's
   ACT SALE (PD AVG) divides by the STORE-level period — its row-107 identity
   columns L-7 DAYS / MTD DAYS / L-30 DAYS, which read 7, 1 and 3373 on row 112.
   Dividing by a per-article count would inflate any article that only traded on
   a couple of days, so the store-level day counts below are kept as they were. */
const T_ART_KPI = 'V2RETAIL.BRONZE.MONTH_WISE_ST_ART_FIX_KPI_DATA';

/* THE WEEK CALENDAR. LW is a real fiscal week, not a trailing 7 days, so its
   bounds are READ rather than computed: SLV_LYSP_MASTER_PLANNING carries
   FY_WK_ST_DT / FY_WK_END_DT per calendar day.

   VERIFIED MONDAY -> SUNDAY on 2026-08-21: 117 of its 120 weeks start on a Monday
   and every week spans exactly 7 days. The three exceptions start Tue/Wed and are
   fiscal-year boundary weeks - which is exactly why the dates are read from the
   calendar instead of derived with DATE_TRUNC('WEEK'). A computed week would
   silently disagree with the business's own weeks at every year boundary. */
const T_WEEK_CAL = SLV('SLV_LYSP_MASTER_PLANNING');

const T_ACTREF = SLV('SLV_ART_ACTREF');

/** A fed ACT REF measure, zero-filled. */
const av = col => `COALESCE(MAX(ar.${col}), 0)`;

/**
 * The 16 [label, expr] pairs for one window.
 * `p`    column prefix in SLV_ART_ACTREF (LW / MTD / L30 / L3M)
 * `tag`  the sheet's own label (LW / MTD / L-30D / L-3M)
 * `days` SQL for that window's day count
 */
function actRefBand(p, tag, days) {
  const stkV = av(`${p}_STK_V`),  stkQ = av(`${p}_STK_Q`);
  const salV = av(`${p}_SALE_V`), salQ = av(`${p}_SALE_Q`), gmV = av(`${p}_GM_V`);
  const dnsty = 'NULLIF(MAX(p.DENSITY_7FT), 0)';
  const fix   = `IFF(${dnsty} IS NULL, 0, ${stkQ} / ${dnsty})`;
  const area  = `(${fix}) * MAX(s.APF)`;
  const pdV   = `IFF(COALESCE(${days}, 0) = 0, 0, ${salV} / (${days}))`;
  const pdQ   = `IFF(COALESCE(${days}, 0) = 0, 0, ${salQ} / (${days}))`;
  const gmPct = `IFF(${salV} = 0, 0, ${gmV} / ${salV})`;
  const rev   = `GREATEST(IFF((${gmPct}) >= 0.30, (${pdQ}),
                     (${pdQ}) * GREATEST(0.5,
                        IFF((${salV} - ${gmV}) = 0, 0,
                            ${salV} / ((${salV} - ${gmV}) / 0.70)))), 0)`;
  const psfMaj = `IFF((${area}) = 0, 0, (${pdV}) / (${area}))`;
  const psfFlr = `IFF(SUM((${area})) OVER (PARTITION BY MAX(s.ST_CD), MAX(a.SEG)) = 0, 0,
                      SUM((${pdV}))  OVER (PARTITION BY MAX(s.ST_CD), MAX(a.SEG))
                    / SUM((${area})) OVER (PARTITION BY MAX(s.ST_CD), MAX(a.SEG)))`;
  return [
    [`AVG 0001 STK ${tag} VAL`,      stkV],
    [`AVG 0001 STK ${tag} QTY`,      stkQ],
    [`AVG 0001 STK ${tag} FIX`,      fix],
    [`SALE ${tag} VAL`,              salV],
    [`SALE ${tag} QTY`,              salQ],
    [`ACT SALE (PD AVG) ${tag} VAL`, pdV],
    [`ACT SALE (PD AVG) ${tag} QTY`, pdQ],
    [`REV ${tag} QTY`,               rev],
    [`GM ${tag} GM-V`,               gmV],
    // Raw fraction, not x100 — percent-formatted on the receiving column, and
    // the sheet agrees: BQ111 holds 0.41 and displays "41%".
    [`GM ${tag} GM-%`,               gmPct],
    [`${tag} ASP`,                   `IFF((${pdQ}) = 0, 0, (${pdV}) / (${pdQ}))`],
    [`${tag} AREA`,                  area],
    [`${tag} STR`,                   `IFF((${pdQ}) = 0, 0, ${stkQ} / (${pdQ}))`],
    [`${tag} PSF (MAJ)`,             psfMaj],
    [`${tag} PSF (FLR)`,             psfFlr],
    // Raw fraction — same percent-format reasoning. Sheet: BW111 = 2.60 -> "260%".
    [`${tag} ACH%`,
      `IFF(GREATEST(20, ${psfFlr}) = 0, 0, (${psfMaj}) / GREATEST(20, ${psfFlr}))`],
  ];
}

/* ── MRDC DATA (band DX..EB) ─────────────────────────────────────────────────
   Read from the 17-8-2026 workbook on 2026-08-18. The band is FED from MRDC and
   is essentially unloaded there: across rows 112..20000 only ONE row carries
   anything (row 112 — SELL THROUGH 0%, L-30D STR 49, L-30D MAJ CAT STR 91,
   L-30D GP-PSF 13) and ACT CO-MAJ-CAT STR is empty on every row. There are no
   formulas and no row-104 source names, so nothing can be lifted from the sheet.

   TWO of the five are derivable from SLV_ART_ACTREF's L30 window, using the same
   arithmetic the ACT REF band already uses and that was verified against the
   sheet:
     L-30D STR     = STK_QTY / PD_AVG_QTY        (the sheet's own STR formula)
     L-30D GP-PSF  = (GM_V / AREA) / 30          (GP per sq ft per day — the GM
                                                  twin of PSF (MAJ), which
                                                  divides SALE by area)
   THREE are not, and are emitted as 0 rather than guessed:
     SELL THROUGH          A sell-through ratio needs a denominator the sheet does
                           not state — units RECEIVED, or sold/(sold+on-hand).
                           The two differ materially and the single populated row
                           reads 0%, which distinguishes neither.
     L-30D MAJ CAT STR     Category-grain STR. Needs an L30 stock+sale rollup at
                           MAJ_CAT, which SLV_ART_LYSM_MAJCAT_MONTH does not hold
                           (it is monthly GM, not a 30-day stock position).
     ACT CO-MAJ-CAT STR    "CO" is unexplained and the column is empty in the
                           source on every row.
   ------------------------------------------------------------------------- */
function mrdcCols(refDate) {
  if (!refDate) return [];
  const stkQ  = av('L30_STK_Q');
  const salQ  = av('L30_SALE_Q');
  const gmV   = av('L30_GM_V');
  const days  = 'LEAST(30, MAX(ar.L30_DAYS))';
  const pdQ   = `IFF(COALESCE(${days}, 0) = 0, 0, ${salQ} / (${days}))`;
  const dnsty = 'NULLIF(MAX(p.DENSITY_7FT), 0)';
  const area  = `IFF(${dnsty} IS NULL, 0, ${stkQ} / ${dnsty}) * MAX(s.APF)`;
  /* PREFIXED "MRDC ". The sheet reuses "L-30D STR" in BOTH the ACT REF L-30D
     band and here — fine across two visually separated bands in Excel, but a flat
     CSV/xlsx cannot carry two columns of the same name, and Snowflake rejects the
     duplicate alias outright. The prefix keeps the band identifiable and the
     header unique. */
  return [
    ['MRDC SELL THROUGH',       '0'],
    ['MRDC L-30D STR',          `IFF((${pdQ}) = 0, 0, ${stkQ} / (${pdQ}))`],
    ['MRDC L-30D MAJ CAT STR',  '0'],
    ['MRDC L-30D GP-PSF',       `IFF((${area}) = 0, 0, (${gmV} / (${area})) / 30)`],
    ['MRDC ACT CO-MAJ-CAT STR', '0'],
  ];
}

/* ── PERIOD TO PERIOD GR% DGR% (FINAL) — band EC ─────────────────────────────
   Read from the 17-8-2026 workbook, and the arithmetic reconciles exactly.

   The month columns are the MAJ-CAT SALE BUDGET QUANTITY of that month over the
   BASE month's, where the base is the plan month itself ($ES, anchored):

       =MIN(300%, IF(AND(M>0, base=0),  50%,
                  IF(AND(base>0, M=0),   0%,
                  IF(AND(base>0, M>0),   M/base, 0))))

   Verified on data row 112, base AUG-26 = 281:
       SEP-26  235.136 / 281 = 0.836782934970496  (sheet: 0.836782934970496)
       OCT-26  192.831 / 281 = 0.686230965259428  (sheet: 0.686230965259428)
       FEB-27  552.970 / 281 = 1.967866010750550  (sheet: 1.96786601075055)

   The 300% cap and the 50%/0% special cases are the sheet's, not inference: a
   month with budget where the base has none reads 50%, the reverse reads 0%.

   COLUMNS RUN FROM THE MONTH AFTER THE BASE — the sheet's are SEP-26..SEP-27
   with an AUG-26 plan date, i.e. ref+1 .. ref+13. Same rolling rule as MAJ DISP.

   SOURCE: AKS_SILVER.SLV_SALE_BGT.SALE_Q (2,631,366 rows, ST_CD x MAJ_CAT x
   MONTH_DATE) — this is the sheet's SALE_BGT_Q-MAJ. It covers JUL-26..MAR-27 ONLY
   (verified 2026-08-18: 292,374 rows in each of those 9 months, nothing outside),
   because it is FY 2026-27 loaded from DEMANFORCASTING:dbo.SALE_BGT_DATA and
   MAR-27 is that fiscal year's last month. With an August base the axis runs to
   SEP-27, so APR-27..SEP-27 fall outside the source and read 0.

   OF THOSE SIX EMPTY MONTHS, TWO ARE RECOVERABLE AND FOUR ARE NOT. The wide
   upload BRONZE.BUDGET_SALE_BGT_ST_MAJ_CAT_SALE_{Q,V}_PLAN is pivoted one column
   per month and reaches further: 2027-04-01 and 2027-05-01 are FLOAT and
   populated (132,108 and 136,910 store-categories above zero), while 2027-06-01
   through 2029-07-01 are typed TEXT and hold 0 non-null values across all 255,450
   rows — Snowflake typed them TEXT precisely because they arrived entirely blank.
   So JUN-27..SEP-27 do not exist anywhere in the account and no join can fill
   them. Grafting APR-27/MAY-27 from the wide table is possible but mixes
   vintages: it agrees with SLV_SALE_BGT exactly on some months (OCT-26) and by
   as much as 25% on others (MAR-27 305.4 vs 282.7), so it is left to an explicit
   decision rather than done silently.

   LW VS REM and MTD VS REM are XLOOKUPs into the workbook's own Sheet2:
       =XLOOKUP($A&$L&$Z, Sheet2!$Y:$Y, Sheet2!Z:Z, 100%, 0, 1)
   Sheet2 is a workbook-local table with no counterpart in Snowflake, so those two
   emit the formula's OWN DEFAULT of 100% (1.0) — which is also what the sheet
   itself shows on row 112, the lookup having missed.
   ------------------------------------------------------------------------- */
const T_SALE_BGT = SLV('SLV_SALE_BGT');

/* THE TAIL-MONTH FALLBACK. SLV_SALE_BGT stops at MAR-27 and SLV_STORE_MONTH_DISP
   at MAY-27, but the plan-input axis runs to base+13 — SEP-27 from an August plan
   date — so the last months of every band exported as 0. SLV_SALE_BGT_EXT rolls
   the ST x MAJ_CAT x FIT Bronze budget uploads down to ST x MAJ_CAT and reaches
   JUN-27 on sale quantity, sale value AND display. See db-scripts/267.

   JUL-27 ONWARD STILL READS 0, AND THAT IS CORRECT: every candidate column from
   2027-07-01 to 2029-07-01 is blank at source across all 926,345 upload rows.
   FY 2027-28 has not been budgeted, so JUL-27/AUG-27/SEP-27 on the budget bands
   and JUL-27 on MAJ DISP cannot be filled by any join. */
const T_SALE_BGT_EXT = SLV('SLV_SALE_BGT_EXT');

/* ONE DEFINITION OF EACH MEASURE, shared by the growth band, the plan-input
   bands and MAJ DISP — they used to be copy-pasted, which is how the value scale
   stayed wrong in one place after being reasoned about in another.

   THE SCALING IS ASYMMETRIC AND MUST STAY THAT WAY. SLV_SALE_BGT stores quantity
   in thousands and value in lakhs, so the bg side is multiplied by 1,000 and
   100,000. SLV_SALE_BGT_EXT is in ABSOLUTE pieces and rupees and is read raw.

   NULLIF(...,0) BEFORE THE COALESCE, on the SCALED value, so a stored zero falls
   through to the fallback instead of stopping the chain — every one of these
   sources carries explicit zeros, not just NULLs. */
const bgtQ = d => `COALESCE(NULLIF(${pv('bg', 'SALE_Q', d)} * 1000.0, 0),
                            NULLIF(${pv('bx', 'SALE_Q', d)}, 0), 0)`;
const bgtV = d => `COALESCE(NULLIF(${pv('bg', 'SALE_V', d)} * 100000.0, 0),
                            NULLIF(${pv('bx', 'SALE_V', d)}, 0), 0)`;
const dispQ = d => `COALESCE(NULLIF(${pv('sd', 'DISP_QTY', d)}, 0),
                             NULLIF(${pv('md', 'DISP_QTY', d)}, 0),
                             NULLIF(${pv('gd', 'DISP_QTY', d)}, 0),
                             NULLIF(${pv('bx', 'DISP_Q', d)}, 0), 0)`;

/** The 13 growth months: the month AFTER refDate's, then twelve more. */
function growthMonths(refDate) {
  if (!refDate) return [];
  const d = new Date(`${refDate}T00:00:00Z`);
  const out = [];
  for (let i = 1; i <= 13; i++) {
    const dt = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + i, 1));
    const y = dt.getUTCFullYear(), m = dt.getUTCMonth();
    out.push({
      date:  `${y}-${String(m + 1).padStart(2, '0')}-01`,
      short: `${LYSM_MONTHS[m]}-${String(y).slice(2)}`,
    });
  }
  return out;
}

/* ── The four plan-input bands: ES / FH / FW / GL ─────────────────────────────
   Read from the 17-8-2026 workbook. 14 months each, base month .. base+13
   (AUG-26..SEP-27 with an August plan date).

     ES  SALE_BGT_Q-MAJ      FED  = SLV_SALE_BGT.SALE_Q   (ES AUG-26 = 281)
     FH  SALE_BGT_VAL-MAJ    FED  = SLV_SALE_BGT.SALE_V   (FH AUG-26 = 197753.62)
     FW  BGT ST-MAJ-CAT STR  DERIVED, and the formula is
                                =IFERROR(JE/(ET/30), 0)
                             i.e. that month's MAJ-CAT DISP QTY over its DAILY
                             budget sale quantity — display cover in days.
     GL  ART DISP QTY        FED, no formula. Emitted as 0 — see below.

   ART DISP QTY reads a flat 10 on row 112 for both AUG-26 and SEP-26, which is
   also M_JEANS' ACC_DENSITY, so it may simply be the category density carried
   across the months. That is a RESEMBLANCE, not a formula: the cell has no
   expression and no row-104 source, and this column is a link in the
   unimplemented plan chain (SALE_BGT -> BGT STR -> ART DISP -> BULK ART SALE),
   so inferring it would be inventing part of the algorithm this module
   deliberately does not implement. Left at 0 pending a definition.
   ------------------------------------------------------------------------- */

/** Base month .. base+13 — the 14-month axis these four bands share. */
function bgtMonths(refDate) {
  if (!refDate) return [];
  const d = new Date(`${refDate}T00:00:00Z`);
  const out = [];
  for (let i = 0; i < 14; i++) {
    const dt = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + i, 1));
    const y = dt.getUTCFullYear(), m = dt.getUTCMonth();
    out.push({
      date:  `${y}-${String(m + 1).padStart(2, '0')}-01`,
      short: `${LYSM_MONTHS[m]}-${String(y).slice(2)}`,
    });
  }
  return out;
}

function planInputCols(refDate) {
  if (!refDate) return [];
  const months = bgtMonths(refDate);
  /* SLV_SALE_BGT IS SCALED, AND THE TWO MEASURES ARE SCALED DIFFERENTLY.
     SALE_Q is in thousands of pieces, SALE_V in LAKHS of rupees — so quantity
     needs x1,000 and value needs x100,000. Unscaled, BGT ST-MAJ-CAT STR came out
     at 57,577 days of cover against the sheet's 97, which is what first exposed
     the quantity scale.

     THE VALUE SCALE WAS WRONG UNTIL 2026-08-18 (it copied the quantity's x1000).
     Proof it is x100,000, measured on HA10 / FW_M_SLIPPER / OCT-26 against the
     INDEPENDENT wide upload BRONZE.BUDGET_SALE_BGT_ST_MAJ_CAT_SALE_V_PLAN:

         SLV_SALE_BGT.SALE_Q 0.374280 x 1,000   = 374.3   wide = 374.3   exact
         SLV_SALE_BGT.SALE_V 0.899279 x 100,000 = 89,928  wide = 89,928  exact

     Two separately-loaded tables agreeing to the rupee on the same key fixes the
     relative scale beyond doubt. The sanity check is the implied selling price:
     x1000 on value gives Rs 3.00 a piece across AUG-26, x100,000 gives Rs 299.78,
     and the wide upload independently gives Rs 295.38. The ratio of the two
     implied scales holds at 98-100x on every month from AUG-26 to MAR-27.

     NOT MATCHING THE SHEET IS EXPECTED HERE. The workbook's own ES/FH carry no
     formula — row 104 holds bare ordinals (115 for ES, 130 for FH), i.e. they are
     values pasted from an upstream file we do not have. Its FW_M_SLIPPER series
     also FALLS Aug->Oct (281/235/193) where both Snowflake sources RISE
     (288/330/374), so the sheet's band is a different vintage and cannot be the
     calibration target. Internal consistency with the actual budget data is. */
  const q = bgtQ, v = bgtV, disp = dispQ;
  const out = [];
  for (const m of months) out.push([`SALE_BGT_Q-MAJ ${m.short}`,   q(m.date)]);
  for (const m of months) out.push([`SALE_BGT_VAL-MAJ ${m.short}`, v(m.date)]);
  for (const m of months) {
    // FW: display qty / (budget qty / 30) — days of display cover.
    out.push([`BGT ST-MAJ-CAT STR ${m.short}`,
      `IFF((${q(m.date)}) = 0, 0, (${disp(m.date)}) / ((${q(m.date)}) / 30))`]);
  }
  /* GL ART DISP QTY = the category's ACC_DENSITY, confirmed by the business
     2026-08-18. The sheet carries no formula for it and reads a flat 10 on row
     112 for every month, which matches M_JEANS' ACC_DENSITY of 10 — density is a
     property of the MAJ_CAT, not of the month, so the value is deliberately the
     SAME across all 14 columns. Sourced from SLV_DIM_PRODUCT, already joined for
     the skeleton's own ACC_DENSITY column, so this adds no join.
     MAX() because the query groups by the skeleton's ordinals and density is
     constant within a store x article group. */
  const artDisp = 'COALESCE(MAX(p.ACC_DENSITY), 0)';
  for (const m of months) out.push([`ART DISP QTY ${m.short}`, artDisp]);
  return out;
}

/* ── THE DEFAULT REFERENCE DATE ──────────────────────────────────────────────
   THE LAST DAY OF THE PREVIOUS MONTH. Run in August and the windows are as at
   31-Jul: a completed month, which is what the report is read against. Taking
   "today" instead would make LW and MTD depend on which day of the month someone
   happened to press Execute, so two runs a week apart would not be comparable.

   Callers may still pass ref_date explicitly; this only fills the blank. */
function defaultRefDate(now) {
  /* TODAY. This was last month-end until 2026-08-21, when the business specified
     MTD as "1 August to current date" - which only holds with a today-anchored
     reference date. Moving it back is safe now only because LW no longer trails
     the reference date: it is the last COMPLETE Monday-to-Sunday week from the
     calendar, so running mid-week still compares whole weeks. */
  const d = now || new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
    .toISOString().slice(0, 10);
}

/** ref_date from the query, or the default above. Never empty. */
function resolveRefDate(query) {
  const given = String((query && query.ref_date) || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(given) ? given : defaultRefDate();
}

/** The base month — refDate's own month, the sheet's $ES. */
function baseMonth(refDate) {
  if (!refDate) return null;
  const d = new Date(`${refDate}T00:00:00Z`);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

function growthCols(refDate) {
  if (!refDate) return [];
  /* Ratios, so the scale cancels — but the FALLBACK does not cancel, and without
     it every growth month past MAR-27 divided a zero and reported 0% growth as
     though the plan were flat. */
  const bg = bgtQ;
  const base = bg(baseMonth(refDate));
  const out = [
    // Sheet2 lookup has no Snowflake counterpart — emit the formula's default.
    ['GR% LW VS REM',  '1'],
    ['GR% MTD VS REM', '1'],
  ];
  for (const m of growthMonths(refDate)) {
    const cur = bg(m.date);
    out.push([`GR% ${m.short}`,
      `LEAST(3, IFF((${cur}) > 0 AND (${base}) = 0, 0.5,
                IFF((${base}) > 0 AND (${cur}) = 0, 0,
                IFF((${base}) > 0 AND (${cur}) > 0, (${cur}) / (${base}), 0))))`]);
  }
  return out;
}

/** All four windows, in the sheet's band order. Empty unless a ref date is set. */
function actRefCols(refDate) {
  if (!refDate) return [];
  return [
    ...actRefBand('LW',  'LW',    'MAX(ar.L7_DAYS)'),
    ...actRefBand('MTD', 'MTD',   'MAX(ar.MTD_DAYS)'),
    ...actRefBand('L30', 'L-30D', 'LEAST(30, MAX(ar.L30_DAYS))'),
    // L-3M is stored already averaged per month, so its period is one month.
    ...actRefBand('L3M', 'L-3M',  '1'),
    // MRDC DATA sits after the four windows, as band DX..EB does in the sheet.
    ...mrdcCols(refDate),
    // then PERIOD TO PERIOD GR% DGR% (FINAL), band EC.
    ...growthCols(refDate),
    // then the four plan-input bands ES / FH / FW / GL.
    ...planInputCols(refDate),
  ];
}

/* ============================================================================
   THE JD BAND — MAJ-CAT DISP QTY + the ST STK QTY ladder
   ----------------------------------------------------------------------------
   Two different things share one workbook band:

   1. MAJ-CAT DISP QTY, one column per month, from SLV_MTF_DISP_QTY (store x
      MAJ_CAT x month). Category-level, so it repeats across the articles of a
      category — which is what the band name says. Driven by the SAME month range
      as the LYSM bands rather than the sheet's fixed APR-26..MAR-27, so one
      picker governs every month-wise column on the page.

   2. The ST STK QTY ladder, from SLV_ART_STK_LADDER, as at REF_DATE. Six store
      storage locations plus two DC positions have real sources; five columns do
      not and are emitted as 0. db-scripts/266 records which and why — the short
      version is that LGORT V04/V06/V07/V09 do not exist, and TRAME (in-transit)
      is non-zero on 0 of 129M rows.

   ST-TTL is the sheet's MAX(SUM(JW:KL), 0) and is computed here from the ladder
   columns, so it cannot disagree with the numbers beside it.

   THE FOUR CHECK COLUMNS (JR CHECK, JS GAP-1, JT AUTO OR ACT, JU L 7D OR MTD)
   are emitted EMPTY: they are empty in the source workbook too, and they belong
   to the unimplemented plan chain rather than to reference data.
   ========================================================================== */
const T_STK_LADDER = SLV('SLV_ART_STK_LADDER');

/* MAJ-CAT DISP QTY has TWO sources and reads the wider one first. Measured
   2026-08-17:
     SLV_STORE_MONTH_DISP   4,608,356 rows   JAN-2026 .. MAY-2027   <- primary
     SLV_MTF_DISP_QTY       3,191,160 rows   JUN-2026 .. MAY-2027   <- fallback
   The first covers five months the second does not, which is the difference
   between 3 and 8 populated months over a MAY-2025..MAY-2026 range. The second
   is kept as a COALESCE fallback so no month can get worse than it was.

   NOTE THE COLUMN NAME: SLV_STORE_MONTH_DISP calls the category MAJCAT, with no
   underscore, unlike almost everything else in this schema. That is why a search
   for MAJ_CAT does not find it.

   NEITHER GOES BACK BEFORE JAN-2026. Nothing in the account holds store x
   category display quantity earlier than that, so AUG-25..DEC-25 stay 0 whatever
   is joined here. */
const T_ST_MTH_DISP = SLV('SLV_STORE_MONTH_DISP');
const T_MTF_DISP    = SLV('SLV_MTF_DISP_QTY');

/* THIRD FALLBACK: the monthly gandola display stock, which is far denser than
   either table above — 1.29M-3.07M non-zero rows per month against ~150k.

   BRONZE.ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED_MO, 27,525,771 rows, 666 stores,
   8 floors, FY 2026-2027 months APR..DEC (= APR-2026 .. DEC-2026). It adds no
   NEW months over SLV_STORE_MONTH_DISP, but it fills rows those tables leave at
   zero inside that window.

   TWO CONVERSIONS ARE NEEDED, and both are easy to get wrong:
     * FLR must be SUMMED away. The grain is store x FLOOR x category; the band
       is store x category, so a floor-level read would understate by the number
       of floors the category occupies.
     * FY_MONTH is a month NAME ('JUL'), not a number, and the FISCAL year spans
       two calendar years. APR..DEC belong to the FIRST year in 'YYYY-YYYY',
       JAN..MAR to the SECOND. Treating FY_YEAR's first part as the calendar year
       throughout would put Jan-Mar twelve months early. */
const T_GANDOLA_MO = 'V2RETAIL.BRONZE.ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED_MO';
const GANDOLA_DISP = `(
      SELECT ST_CD, MAJ_CAT,
             DATE_FROM_PARTS(
               IFF(UPPER(FY_MONTH) IN ('JAN','FEB','MAR'),
                   TO_NUMBER(SPLIT_PART(FY_YEAR, '-', 2)),
                   TO_NUMBER(SPLIT_PART(FY_YEAR, '-', 1))),
               MONTH(TO_DATE(UPPER(FY_MONTH) || '-2000', 'MON-YYYY')), 1) AS MONTH_DATE,
             SUM(DISPLAY_STK) AS DISP_QTY
      FROM ${T_GANDOLA_MO}
      WHERE DISPLAY_STK IS NOT NULL
      GROUP BY 1, 2, 3
    )`;

/** A ladder measure, zero-filled. */
const lv = col => `COALESCE(MAX(sl.${col}), 0)`;

/* ── The ladder, MAPPED BY THE SHEET'S OWN SOURCE NAMES (row 104) ────────────
   The sheet's DISPLAY labels (row 108) do NOT describe the data underneath them.
   Row 104 carries the source-system column name per position, and the two
   disagree — read by COM on 2026-08-17:

     position  label (row 108)   SOURCE (row 104)
     JW        ST_STK_Q_0001     DRAG            (inherits 0001)
     JX        ST_STK_V04_Q      0002_ST_STK_Q
     JY        ST_STK_V06_QTY    0004_ST_STK_Q
     JZ        ST_STK_V07_QTY    0005_ST_STK_P_Q
     KA        ST_STK_V09_Q      0006_ST_STK_P_Q
     KB        ST_STK_Q_0002     0008_ST_STK_Q
     KC        ST_STK_Q_0004     0009_ST_STK_Q
     KD        ST_STK_Q_0005     ST_IN_TR_STK_Q
     KE        ST_STK_Q_0006     ST_PRD_STK_Q     (row 105: "PRD&STO MERG")
     KL        HUB_PRD_Q         MTD_DO_Q

   THERE IS NO "V04" STORAGE LOCATION and never was — all 39 live LGORTs are
   0001..0102 plus PSA1. The V0n labels are simply wrong in the sheet, which is
   why they read blank there. Chasing them as locations is a dead end.

   DECISION (2026-08-17, on instruction): FOLLOW THE SOURCE NAMES. Each position
   is fed by what row 104 assigns to it, and the sheet's label is kept as the
   column header so the file still lines up positionally with the workbook. So a
   column headed ST_STK_V04_Q legitimately carries LGORT 0002 — which is exactly
   what the workbook itself does.

   Still unmapped, with the reason:
     0008_ST_STK_Q   no LGORT 0008 exists (0007 and 0009 do)
     ST_IN_TR_STK_Q  in-transit. ET_STOCK_DATA.TRAME is non-zero on 0 of 129M
                     rows; GOLD.FACT_STOCK_LGORT.STK_IN_TR_Q has it but on
                     1,339 of 6,470,254 rows (0.02%) and one stale snapshot.
     ST_PRD_STK_Q    "PRD", merged with STO upstream per row 105, so there is no
                     separate feed to read.
     MTD_DO_Q        delivery-order qty, no identified source.
   DW01_STO_STK_Q keeps its own working mapping (WERKS 'DW01', 61,485 rows): it
   has no row-104 source, but its label is self-consistent and the data is real,
   so following the sources here would delete a good column for nothing. */
const STK_LADDER = [
  ['ST_STK_Q_0001',     'STK_Q_0001'],   // 0001, dragged
  ['ST_STK_V04_Q',      'STK_Q_0002'],   // src 0002_ST_STK_Q
  ['ST_STK_V06_QTY',    'STK_Q_0004'],   // src 0004_ST_STK_Q
  ['ST_STK_V07_QTY',    'STK_Q_0005'],   // src 0005_ST_STK_P_Q
  ['ST_STK_V09_Q',      'STK_Q_0006'],   // src 0006_ST_STK_P_Q
  ['ST_STK_Q_0002',      null],          // src 0008 — no such LGORT
  ['ST_STK_Q_0004',     'STK_Q_0009'],   // src 0009_ST_STK_Q
  ['ST_STK_Q_0005',      null],          // src ST_IN_TR_STK_Q — 0.02% density
  ['ST_STK_Q_0006',      null],          // src ST_PRD_STK_Q — merged with STO
  ['ST_STK_Q_0009',      null],          // no row-104 source
  ['ST_IN_TR_STK_Q',     null],
  ['DH26_ST_PRD_STK_Q',  null],          // DH26 is a plant, but no store's RDC
  ['STO_STK_Q',          null],
  ['DW01_STO_STK_Q',    'DW01_STO_STK_Q'],
  ['HUB_IN_TR_Q',        null],
  ['HUB_PRD_Q',          null],          // src MTD_DO_Q — no source found
];

/**
 * A ROLLING 12 months starting at `refDate`'s own month — the reference month
 * plus the next eleven.
 *
 * MAJ-CAT DISP QTY IS A FORWARD BAND: it is the display plan ahead of you, never
 * history. Two earlier versions of this got the axis wrong and are worth naming
 * so it does not happen a third time:
 *   1. Driven by the LYSM month picker, which produced AUG-25..DEC-25 columns
 *      the band does not have and no display table could ever fill.
 *   2. Driven by the FISCAL year (APR..MAR), which for an August run showed
 *      APR-26..JUL-26 — four months already in the past — and stopped at MAR-27.
 * Rolling from the reference month means a run in August opens at AUG-26 and
 * looks forward to JUL-27, which is what a planner standing in August needs.
 *
 * The sheet itself is anchored at APR-26..MAR-27 only because its plan date is
 * 27-Apr-2026, i.e. the same rule applied on that date.
 */
function planYearMonths(refDate) {
  if (!refDate) return [];
  const d = new Date(`${refDate}T00:00:00Z`);
  const out = [];
  for (let i = 0; i < 12; i++) {
    const dt = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + i, 1));
    const y = dt.getUTCFullYear(), m = dt.getUTCMonth();
    out.push({
      date:  `${y}-${String(m + 1).padStart(2, '0')}-01`,
      short: `${LYSM_MONTHS[m]}-${String(y).slice(2)}`,
    });
  }
  return out;
}

/** MAJ-CAT DISP QTY per plan month + the ladder + ST-TTL, in the sheet's order. */
function jdCols(_months, refDate) {
  const out = [];
  // deliberately NOT the LYSM range — see planYearMonths.
  for (const m of planYearMonths(refDate)) {
    // widest source first, the narrower one as a fallback — see T_ST_MTH_DISP.
    // three sources, widest/densest chain — see T_ST_MTH_DISP and GANDOLA_DISP.
    // NULLIF(...,0) so a stored ZERO falls through to the next source instead of
    // stopping the chain: all three carry explicit zeros, not just NULLs.
    out.push([`${m.short} MAJ DISP`, dispQ(m.date)]);
  }
  if (!refDate) return out;

  const parts = [];
  for (const [label, col] of STK_LADDER) {
    const expr = col ? lv(col) : '0';
    if (col) parts.push(expr);
    out.push([label, expr]);
  }
  // KM: =MAX(SUM(JW111:KL111),0)
  out.push(['ST-TTL', parts.length ? `GREATEST(${parts.join(' + ')}, 0)` : '0']);
  return out;
}

/* ?ref_date=YYYY-MM-DD, DEFAULTING to the last day of the previous month.

   IT USED TO RETURN '' WHEN ABSENT, and that is what made the ACT REF, MRDC and
   growth bands vanish unless someone remembered to pick a date and press Build.
   The report wants a completed month every time, so the default IS the answer
   rather than a fallback — see defaultRefDate.

   An explicitly malformed value still resolves to the default instead of
   silently dropping 100+ columns: a typo in a URL should not change the shape of
   the export. */
function parseRefDate(query) {
  return resolveRefDate(query || {});
}

/**
 * The [alias, expr] pairs for the month bands, in workbook order.
 *
 * Conditional aggregation, the same idiom segPivotInsertSql uses: the month
 * DATES are interpolated and the measure is picked per column. They cannot be
 * bound — the adapter's binds are POSITIONAL (snowflake.js bindNamed), so a
 * dynamic column list has to be text. They are safe to interpolate because
 * parseMonthRange built them itself from a validated MMM-YYYY token.
 *
 * MISSING READS AS 0, BY REQUEST (2026-08-14). The COALESCE is deliberate and
 * was asked for after seeing a first export full of blanks. Know what it costs
 * before removing or relying on it: coverage is partial — 558 of 633 articles
 * and 256 of 274 stores match the billing source, and only ~33% of rollup rows
 * carry stock — so a 0 in these columns means EITHER "no sale/stock that month"
 * OR "this article-store never matched", and the two are no longer
 * distinguishable in the file. Downstream arithmetic (averages, growth %,
 * any divide) will treat unmatched rows as real zeros and drag results down.
 * If a future consumer needs that distinction back, drop the COALESCE here
 * rather than trying to reconstruct it from the export.
 */
function lysmCols(months) {
  const out = [];
  for (const [label, expr] of LYSM_MEASURES) {
    for (const m of months) {
      // `label` is already the sheet's full band name — see LYSM_MEASURES.
      out.push([`${label} ${m.short}`, expr(m.date)]);
    }
  }
  return out;
}

/**
 * Every column this request emits: the fixed skeleton, then the month bands.
 *
 * This is now the single source of truth that SKELETON_COLS used to be on its
 * own — the SELECT list, the CSV header, the xlsx header and the reported
 * column count all come through here, so they cannot drift apart.
 */
function exportColumns(query) {
  return SKELETON_COLS
    .concat(lysmCols(parseMonthRange(query)))
    .concat(actRefCols(parseRefDate(query)))
    .concat(jdCols(parseMonthRange(query), parseRefDate(query)));
}

/** The skeleton query + its binds, for both the count and the export. */
function skeletonSql(query) {
  const st = hierarchyWhere('store',   query, 'st');
  const ar = hierarchyWhere('product', query, 'ar');
  const stWhere = st.where;
  const arWhere = ar.where;
  const binds = { ...st.binds, ...ar.binds };

  const months  = parseMonthRange(query);
  const refDate = parseRefDate(query);
  const cols    = SKELETON_COLS.concat(lysmCols(months))
                              .concat(actRefCols(refDate))
                              .concat(jdCols(months, refDate));
  const select  = cols.map(([alias, expr]) => `${expr} AS ${sf.q(alias)}`).join(',\n         ');

  // CROSS JOIN of the two filtered masters. The LEFT JOIN to Product Master is on
  // MAJ_CAT and cannot multiply rows: SLV_DIM_PRODUCT is unique on MAJ_CAT (443
  // rows / 443 distinct, and aksPromote asserts it), so the row count stays
  // exactly stores x articles. If that ever stops holding, this join silently
  // duplicates the whole skeleton — hence the assertion in /skeleton/count.
  const from = `
    FROM (SELECT * FROM ${T_STORE} ${stWhere}) s
    CROSS JOIN (SELECT * FROM ${T_ARTICLE} ${arWhere}) ${T_ARTICLE_ALIAS}
    LEFT JOIN ${T_PRODUCT} p ON p.MAJ_CAT = a.MAJ_CAT
    ${DIM_PROD_ART} dp ON dp.GEN_ART = a.GEN_ART`;

  /* The reference bands hang off a LEFT JOIN, bounded to the requested months in
     the JOIN condition rather than a WHERE — a WHERE would turn the outer join
     inner and drop every article with no billing history, which is 75 of the 633
     in the master. They must still export, with empty measure cells.

     The join multiplies each skeleton row by its matched months, so the GROUP BY
     collapses it back. Grouping by ORDINAL because the skeleton's expressions
     include concatenations and COALESCEs that would have to be repeated verbatim
     otherwise, and a copy that drifted would change the grain silently. */
  const monthDates = months.map(m => m.date);
  const lysmJoin = months.length
    ? `\n    LEFT JOIN ${pivotSub(T_LYSM, ['ST_CD', 'GEN_ART'],
                                 ['SALE_V', 'SALE_Q', 'GM_V', 'STK_V', 'STK_Q'], monthDates)} l
         ON l.ST_CD = s.ST_CD AND l.GEN_ART = a.GEN_ART
    LEFT JOIN ${pivotSub(T_LYSM_CLR, ['ST_CD', 'GEN_ART', 'CLR'],
                         ['SALE_V', 'SALE_Q', 'GM_V', 'STK_V', 'STK_Q'], monthDates)} lc
         ON lc.ST_CD = s.ST_CD AND lc.GEN_ART = a.GEN_ART AND lc.CLR = a.CLR
    /* The single-colour gate mv() gates its fallback on. One row per article, so
       it cannot fan out — see mv() for why that is the property that matters. */
    LEFT JOIN ${ONE_CLR_SUB} one
         ON one.GEN_ART = a.GEN_ART
    LEFT JOIN ${pivotSub(T_LYSM_MC, ['ST_CD', 'MAJ_CAT'],
                         ['CAT_GM_V', 'FIX_Q', 'CAT_AREA', 'GP_PSF'], monthDates)} mc
         ON mc.ST_CD = s.ST_CD AND mc.MAJ_CAT = a.MAJ_CAT`
    : '';
  /* The ACT REF rollup is keyed on REF_DATE, so it is bound (not interpolated)
     and joined on the article grain the same way. */
  /* The growth band needs the BASE month plus its 13 forward months. */
  const bgtDates = [...new Set([baseMonth(refDate),
                                ...growthMonths(refDate).map(m => m.date)].filter(Boolean))];

  const actJoin = refDate
    ? `\n    LEFT JOIN ${T_ACTREF} ar
         ON ar.ST_CD = s.ST_CD AND ar.GEN_ART = a.GEN_ART
        AND ar.CLR = UPPER(TRIM(a.CLR))
        AND ar.REF_DATE = @ref_date
    LEFT JOIN ${T_STK_LADDER} sl
         ON sl.ST_CD = s.ST_CD AND sl.GEN_ART = a.GEN_ART
        AND sl.CLR = UPPER(TRIM(a.CLR))
        AND sl.REF_DATE = @ref_date
    LEFT JOIN ${pivotSub(T_SALE_BGT, ['ST_CD', 'MAJ_CAT'],
                         ['SALE_Q', 'SALE_V'], bgtDates)} bg
         ON bg.ST_CD = s.ST_CD AND bg.MAJ_CAT = a.MAJ_CAT`
    : '';
  if (refDate) binds.ref_date = refDate;

  /* MAJ-CAT DISP QTY is CATEGORY grain, so it joins on MAJ_CAT — the band name
     says so, and its value is deliberately the same for every article in a
     category. Bounded to the requested months in the JOIN condition for the same
     reason the LYSM rollup is: a WHERE would turn the outer join inner and drop
     every row with no display plan. */
  /* Bounded to the PLAN YEAR, not the LYSM range — the two axes are different
     and mixing them is what produced empty AUG-25..DEC-25 columns. */
  const planMonths = planYearMonths(refDate);
  /* Union of the MAJ DISP axis (12 months) and the plan-input axis (14) — BGT
     ST-MAJ-CAT STR divides display by budget, so the display join must cover the
     wider one or the last two STR months would silently read 0. */
  const dispDates = [...new Set([...planMonths.map(m => m.date),
                                 ...bgtMonths(refDate).map(m => m.date)])];
  const dispJoin = planMonths.length
    ? `\n    LEFT JOIN ${pivotSub(T_ST_MTH_DISP, ['ST_CD', 'MAJCAT'],
                                 ['DISP_QTY'], dispDates)} sd
         ON sd.ST_CD = s.ST_CD AND sd.MAJCAT = a.MAJ_CAT
    LEFT JOIN ${pivotSub(T_MTF_DISP, ['ST_CD', 'MAJ_CAT'],
                         ['DISP_QTY'], dispDates)} md
         ON md.ST_CD = s.ST_CD AND md.MAJ_CAT = a.MAJ_CAT
    LEFT JOIN ${pivotSub(GANDOLA_DISP, ['ST_CD', 'MAJ_CAT'],
                         ['DISP_QTY'], dispDates)} gd
         ON gd.ST_CD = s.ST_CD AND gd.MAJ_CAT = a.MAJ_CAT
    LEFT JOIN ${pivotSub(T_SALE_BGT_EXT, ['ST_CD', 'MAJ_CAT'],
                         ['SALE_Q', 'SALE_V', 'DISP_Q'], dispDates)} bx
         ON bx.ST_CD = s.ST_CD AND bx.MAJ_CAT = a.MAJ_CAT`
    : '';

  const groupBy = (months.length || refDate)
    ? `\n              GROUP BY ${SKELETON_COLS.map((_, i) => i + 1).join(', ')}`
    : '';

  return {
    binds,
    // Deliberately WITHOUT the LYSM join: the GROUP BY restores the original
    // cardinality, so stores x articles is still the answer, and counting is the
    // one thing this page does on every keystroke.
    countSql: `SELECT COUNT(*) ${from}`,
    /* countSql references neither @ref_date nor the month dates, so it must be
       given ONLY the hierarchy binds. Passing the full set made the adapter log
       'parameter "ref_date" supplied but not referenced' on every count — and the
       count fires on each keystroke, so that is a warning nobody would ever read.
       Same reasoning as the per-hierarchy bind scoping in hierarchyWhere. */
    countBinds: { ...st.binds, ...ar.binds },
    dataSql: `SELECT ${select} ${from}${lysmJoin}${actJoin}${dispJoin}${groupBy}
              ORDER BY s.ST_CD, a.MAJ_CAT, a.GEN_ART, a.CLR`,
    // Each carries only its own binds — see hierarchyWhere.
    storeCountSql: `SELECT COUNT(*) FROM ${T_STORE} ${stWhere}`,
    storeBinds: st.binds,
    artCountSql:   `SELECT COUNT(*) FROM ${T_ARTICLE} ${arWhere}`,
    artBinds: ar.binds,
  };
}

/* ── WHICH PLAN MONTHS ACTUALLY HAVE A BUDGET ────────────────────────────────
   BGT ST-MAJ-CAT STR, SALE_BGT_Q-MAJ, SALE_BGT_VAL-MAJ and GR% all read the
   monthly sale budget, and the axis runs base..base+13 whether or not a budget
   exists that far out. When it does not they export 0, which is correct and looks
   identical to a bug — the same three columns have now been queried repeatedly.

   So the page is told, before Execute, exactly which of its budget months have no
   source data. Naming them is the whole point: "AUG-27 and SEP-27 have no budget
   loaded" is actionable, a screen of zeros is not.

   Verified 2026-08-19 for FY 2027-28: APR..JUL carry 125,022 / 130,470 / 135,843 /
   140,434 store-categories above zero, and AUG..MAR carry NONE. The rows exist —
   all 292,374 of them per month, every store and category — holding QTY 0 and
   VALUE 0. Nothing in the account can fill them: 196 wide-column candidates and
   67 MONTH_DATE-keyed tables were scanned and none holds a non-zero value for
   those months. It is a budget nobody has entered yet.

   Cheap enough to run on the count request: two grouped scans of tables that are
   small next to the export itself. */
/* DOES THE (LYSM) ROLLUP KNOW THE ARTICLES THE MASTER NOW LISTS?

   This has been reported as "all the data is 0" three times, and each time the
   cause was the same: the rollups are filtered to the article master AS IT WAS
   when they were built, so uploading a new master leaves them holding the
   previous catalogue. On 2026-08-21 SLV_ART_LYSM_MONTH covered 44 of the master's
   692 articles and every (LYSM) band read zero for the other 648.

   Nothing about that is visible from the export - a stale rollup and an article
   that genuinely never sold produce the identical row of zeros. So the page is
   told the coverage and can say "rebuild" instead of leaving it to be rediscovered.

   Cheap: two COUNT(DISTINCT) over small tables. */
async function lysmArticleCoverage() {
  const r = await sf.query(`
    SELECT (SELECT COUNT(DISTINCT GEN_ART) FROM ${T_ARTICLE}) AS MASTER_ARTS,
           (SELECT COUNT(DISTINCT a.GEN_ART) FROM ${T_ARTICLE} a
             WHERE EXISTS (SELECT 1 FROM ${T_LYSM} l WHERE l.GEN_ART = a.GEN_ART))
             AS COVERED`);
  const masterArts = Number(r[0].MASTER_ARTS || 0);
  const covered    = Number(r[0].COVERED || 0);
  return { masterArts, covered, missing: masterArts - covered };
}

async function budgetMonthCoverage(refDate) {
  const months = bgtMonths(refDate);
  if (!months.length) return { withData: [], withoutData: [] };
  const dates = months.map(m => `'${m.date}'`).join(', ');
  const rows = await sf.query(`
    SELECT MONTH_DATE::STRING AS M FROM (
      SELECT MONTH_DATE FROM ${T_SALE_BGT}
       WHERE MONTH_DATE IN (${dates}) AND COALESCE(SALE_Q, 0) <> 0
      UNION
      SELECT MONTH_DATE FROM ${T_SALE_BGT_EXT}
       WHERE MONTH_DATE IN (${dates}) AND COALESCE(SALE_Q, 0) <> 0
    ) GROUP BY 1`);
  const have = new Set(rows.map(r => String(r.M).slice(0, 10)));
  return {
    withData:    months.filter(m =>  have.has(m.date)).map(m => m.short),
    withoutData: months.filter(m => !have.has(m.date)).map(m => m.short),
  };
}

/* ── GET /skeleton/count ────────────────────────────────────────────────────
   What Execute would produce, before producing it.
   ------------------------------------------------------------------------- */
router.get('/skeleton/count', requirePermission(PERM), asyncHandler(async (req, res) => {
  const { countBinds, countSql, storeCountSql, storeBinds, artCountSql, artBinds } = skeletonSql(req.query);
  const [rows, stores, articles, pmDup] = await Promise.all([
    sf.scalar(countSql, countBinds),
    sf.scalar(storeCountSql, storeBinds),
    sf.scalar(artCountSql, artBinds),
    // Guards the LEFT JOIN above: if Product Master is not unique on MAJ_CAT the
    // cross join is multiplied and every row count on this page is wrong.
    sf.scalar(`SELECT COUNT(*) FROM (
                 SELECT MAJ_CAT FROM ${T_PRODUCT} GROUP BY MAJ_CAT HAVING COUNT(*) > 1)`),
  ]);
  const n = Number(rows || 0);
  const months = parseMonthRange(req.query);
  const bgtCov = await budgetMonthCoverage(String(req.query.ref_date || '').trim() || null);
  const lysmCov = await lysmArticleCoverage();
  res.json({
    stores: Number(stores || 0),
    articles: Number(articles || 0),
    rows: n,
    expected: Number(stores || 0) * Number(articles || 0),
    // The ACTUAL emitted width, not SKELETON_COLS.length — the page prints this
    // in its "Columns" tile, and with a month range chosen the fixed count would
    // under-report by 5 x months.
    columns: exportColumns(req.query).length,
    skeletonColumns: SKELETON_COLS.length,
    lysmMonths: months.length,
    lysmColumns: months.length * LYSM_MEASURES.length,
    xlsxMaxRows: XLSX_MAX_ROWS,
    // The page uses this to choose the default format rather than guessing.
    suggestedFormat: n > XLSX_MAX_ROWS ? 'csv' : 'xlsx',
    /* Named months, not a count: the page prints them so a zero column can be
       recognised as an unloaded budget rather than investigated as a fault. */
    budgetMonthsWithData: bgtCov.withData,
    budgetMonthsEmpty:    bgtCov.withoutData,
    /* Rollup freshness. `lysmMissingArticles` > 0 means a newer article master was
       loaded than the rollup was built against, so those articles' (LYSM) bands
       export as 0 for a reason the export cannot show. */
    lysmMasterArticles:   lysmCov.masterArts,
    lysmCoveredArticles:  lysmCov.covered,
    lysmMissingArticles:  lysmCov.missing,
    ...(Number(pmDup || 0) > 0 ? {
      warning: `${pmDup} MAJ_CAT value(s) appear more than once in SLV_DIM_PRODUCT, so the `
             + 'Product Master join MULTIPLIES the skeleton. Row counts and the export are '
             + 'both wrong until that is fixed — de-duplicate Product Master first.',
    } : {}),
  });
}));

/* ── GET /skeleton/export?format=csv|xlsx ───────────────────────────────────
   CSV streams and has no row limit. XLSX buffers and is capped — over the cap it
   REFUSES rather than truncating, because a silently short export of a plan
   skeleton is indistinguishable from a complete one.
   ------------------------------------------------------------------------- */
/**
 * Dates are emitted as 'YYYY-MM-DD' STRINGS in both formats.
 *
 * Not cosmetic. A Snowflake DATE arrives as a JS Date at UTC midnight; letting
 * SheetJS convert it produces an Excel serial computed in LOCAL time, so on this
 * box (IST, +05:30) OP_DATE 2017-02-03 became 42769.4584 — displayable, but
 * carrying a time fraction that can round across midnight and show the adjacent
 * day. It also disagreed with the CSV path, which already formatted dates. The
 * same export in two formats must not differ in a date column, so both use this.
 */
function isoDate(v) {
  if (!(v instanceof Date)) return v;
  return `${v.getUTCFullYear()}-${String(v.getUTCMonth() + 1).padStart(2, '0')}-`
       + `${String(v.getUTCDate()).padStart(2, '0')}`;
}

router.get('/skeleton/export', requirePermission(PERM), asyncHandler(async (req, res) => {
  const format = String(req.query.format || 'csv').toLowerCase();
  const { binds, countBinds, dataSql, countSql } = skeletonSql(req.query);
  // Same call skeletonSql made, so the header row and the SELECT list are the
  // same list in the same order by construction.
  const headers = exportColumns(req.query).map(([alias]) => alias);
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const fname = `ARTICLE_PLAN_SKELETON_${stamp}`;

  if (format === 'xlsx') {
    const total = Number(await sf.scalar(countSql, countBinds));
    if (total > XLSX_MAX_ROWS) {
      return res.status(413).json({
        error: `${total.toLocaleString('en-IN')} rows exceeds the .xlsx limit of `
             + `${XLSX_MAX_ROWS.toLocaleString('en-IN')}. An .xlsx has to be built entirely in `
             + `memory (${headers.length} columns x this many rows), which would exhaust the `
             + 'service. Use format=csv — it is streamed and has no limit — or narrow the '
             + 'store / article filters, or shorten the month range.',
        rows: total, xlsxMaxRows: XLSX_MAX_ROWS,
      });
    }
    const XLSX = require('xlsx');
    const aoa = [headers];
    // aoa_to_sheet, not json_to_sheet: one array per row instead of one object
    // per row plus a key per cell. Still buffered, hence the cap above.
    await sf.stream(dataSql, binds, r => { aoa.push(headers.map(h => isoDate(r[h] ?? null))); });
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = headers.map(h => ({ wch: Math.max(h.length + 2, 12) }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'ART PLAN SKELETON');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}.xlsx"`);
    return res.send(buf);
  }

  // ── CSV, streamed ──
  const cell = v => {
    if (v === null || v === undefined) return '';
    const s = String(isoDate(v));
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${fname}.csv"`);
  // UTF-8 BOM so Excel opens it in the right encoding on a double-click. Without
  // it Excel assumes the local ANSI codepage and mangles non-ASCII descriptions.
  res.write('﻿' + headers.join(',') + '\r\n');
  let n = 0;
  await sf.stream(dataSql, binds, row => {
    n++;
    // Respect backpressure: sf.stream pauses the result set when onRow returns a
    // promise, so a slow client cannot make this buffer the whole result in RAM.
    if (!res.write(headers.map(h => cell(row[h])).join(',') + '\r\n')) {
      return new Promise(resolve => res.once('drain', resolve));
    }
    return undefined;
  });
  res.end();
  console.log(`[aks-article] skeleton CSV streamed ${n} rows`);
}));

/* ============================================================================
   THE (LYSM) ROLLUP — list, build, poll
   ========================================================================== */

/* ── GET /lysm/months ───────────────────────────────────────────────────────
   What the two dropdowns offer, and what is actually built behind them.

   The offered list is GENERATED (36 months back from today) rather than read
   from the rollup: on a first run the rollup is empty, and a picker with no
   options cannot be used to fill it. `built` reports what genuinely has data so
   the page can say so instead of silently exporting blank bands.
   ------------------------------------------------------------------------- */
router.get('/lysm/months', requirePermission(PERM), asyncHandler(async (_req, res) => {
  const now = new Date();
  const months = [];
  for (let i = 35; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    months.push(`${LYSM_MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`);
  }

  let built = [];
  try {
    /* THE COLOUR TABLE, because that is the table the (LYSM) bands read. Asking
       the ARTICLE rollup reports a month as built when only its article-grain
       half exists, and the bands then export zeros for a month the page just
       called ready. */
    const rows = await sf.query(
      `SELECT DISTINCT MONTH_YEAR, MONTH_DATE FROM ${T_LYSM_CLR} ORDER BY MONTH_DATE`);
    built = rows.map(r => r.MONTH_YEAR);
  } catch (_) {
    // Table not created yet (db-scripts/264 not applied). Reported as "nothing
    // built", not as a failure — the page still renders and the build button
    // still explains itself.
  }
  res.json({ months, built, measures: LYSM_MEASURES.map(([label]) => label) });
}));

/* ── POST /lysm/build ───────────────────────────────────────────────────────
   Rebuild the rollup for a month range. Async + polled, the shape
   POST /generate-seg-qty established (transferInMonth.js:2128).

   REPLACE-BY-RANGE, not append: the DELETE and the INSERT cover exactly the
   requested months, so re-running a range is idempotent and months outside it
   are untouched.
   ------------------------------------------------------------------------- */
const lysmJobs = new Map();

/**
 * The rollup INSERT. Bounded by @from (inclusive) and @next (exclusive).
 *
 * A function rather than an inline string so the exact statement the endpoint
 * runs can be exercised without starting the service — the arithmetic here
 * (the return sign flip, AVG-not-SUM) is the part worth testing, and a copy
 * pasted into a test would be free to drift away from the copy that ships.
 */
/* ── The canonical source contract, lifted from SP_AKS_DAY_REF_LOAD ──────────
   These four constants are NOT local choices. They are what the platform's own
   day-ref procedure does (GET_DDL on V2RETAIL.AKS_SILVER.SP_AKS_DAY_REF_LOAD,
   read 2026-08-17), and this module was reading different sources until then.
   Keep them in step with that procedure.

     SAP_VBRP        the billing VIEW, not BRONZE.VBRP directly
     FKART_ANA='FP'  only real invoices. WITHOUT THIS the rollup silently counts
                     proforma / cancellation / other document types as sales.
     FKDAT_ANA       the billing date the proc dates off, parsed defensively
                     because the column holds both 'YYYYMMDD' and timestamps
     LGORT 0001/0006 the only two storage locations that count as saleable stock
                     (matches GOLD.FACT_STOCK_GENCOLOR's STK_0001 / STK_0006)
   ------------------------------------------------------------------------- */
const T_SAP_VBRP  = 'V2RETAIL.BRONZE.SAP_VBRP';
const T_ET_STOCK  = 'V2RETAIL.BRONZE.ET_STOCK_DATA';
const T_ART_MC    = SLV('V_AKS_ART_MAJCAT');          // mat_key -> MAJ_CAT
const VBRP_DATE   = `COALESCE(TRY_TO_DATE(v.FKDAT_ANA, 'YYYYMMDD'),
                              TRY_TO_TIMESTAMP(v.FKDAT_ANA)::DATE)`;
const STOCK_LGORT = `('0001', '0006')`;

/* THE (LYSM) BANDS AT COLOUR GRAIN.

   Identical arithmetic to lysmBuildSql — NETWR carries the credit sign while
   FKIMG does not, and stock is AVG over snapshot days rather than SUM — with one
   addition: the SAP colour is carried through and translated to the master's own
   CLR STRAIGHT FROM THE SKU, via MCOL_CTE. BRONZE.DIM_PRODUCT.COLOR already speaks
   the article master's own short-code vocabulary, so nothing translates a colour
   NAME into another colour name — the SKU is the bridge between the two masters.

   THIS REPLACED SLV_ART_CLR_MAP, AND THE MAP IS RETIRED (db-scripts/278). The map
   stored NEW_CLR under the column name CLR: measured over all 662 map rows,
   662/662 matched SLV_ART_MASTER.NEW_CLR and only 146/662 matched .CLR. So this
   table held CORRECT figures under labels the export could not join to, the
   `lc.CLR = a.CLR` join missed on 512 of 731 article-colours, and mv() fell
   through to the article total on every one of them. V_ART_CLR_SPLITTABLE could
   not detect that because it compared COUNTS and never checked that the mapped
   labels WERE the master's colours.

   EVERY ARTICLE IS EMITTED, not only "splittable" ones. There is no certification
   step any more: a colour either has a SKU in DIM_PRODUCT or it does not, and
   mv() decides what a missing row means.

   THE JOIN IS ON THE FULL MATNR, not on GEN_ART. That is the whole point — MATNR
   is GEN_ART(10) + a 3-digit variant, and the variant is what identifies the
   colour. LTRIM both sides: VBRP pads to 18 characters and DIM_PRODUCT to 18 as
   well, but the padding is not guaranteed equal. */
function lysmClrBuildSql() {
  return `
    INSERT INTO ${T_LYSM_CLR}
      (ST_CD, GEN_ART, CLR, MONTH_DATE, MONTH_YEAR,
       SALE_V, SALE_Q, GM_V, STK_V, STK_Q, BUILT_AT)
    WITH ${MCOL_CTE},
    sale AS (
      SELECT v.WERKS AS ST_CD, c.GEN_ART, c.CLR,
             DATE_TRUNC('MONTH', ${VBRP_DATE}) AS MONTH_DATE,
             SUM(TRY_TO_DOUBLE(v.NETWR)) AS SALE_V,
             SUM(CASE WHEN NVL(v.SHKZG, '') = 'X' THEN -TRY_TO_DOUBLE(v.FKIMG)
                      ELSE TRY_TO_DOUBLE(v.FKIMG) END) AS SALE_Q,
             SUM(TRY_TO_DOUBLE(v.NETWR) - TRY_TO_DOUBLE(v.WAVWR)) AS GM_V
      FROM ${T_SAP_VBRP} v
      JOIN mcol c ON c.MATKEY = LTRIM(v.MATNR, '0')
      WHERE v.FKART_ANA = 'FP'
        AND ${VBRP_DATE} >= @from AND ${VBRP_DATE} < @next
      GROUP BY 1, 2, 3, 4
    ),
    per_day AS (
      SELECT s.WERKS AS ST_CD, c.GEN_ART, c.CLR,
             s.STOCK_DATE::DATE AS SD,
             SUM(s.LABST) AS Q, SUM(s.LABST_DMBTR) AS V
      FROM ${T_ET_STOCK} s
      JOIN mcol c ON c.MATKEY = LTRIM(s.MATNR, '0')
      WHERE s.LGORT IN ${STOCK_LGORT}
        AND s.STOCK_DATE::DATE >= @from AND s.STOCK_DATE::DATE < @next
      GROUP BY 1, 2, 3, 4
    ),
    sdays AS (
      /* SNAPSHOT DAYS PER STORE PER MONTH — the divisor for stock.

         WHY NOT AVG() OVER THE ARTICLE'S OWN ROWS, which is what this used to do:
         that averages over the days the ARTICLE appears in the feed, so an article
         stocked on 5 of July's 29 snapshot days was divided by 5 and reported as
         though it had held that stock all month. Measured at HA10 on 2026-08-21,
         the store's reported stock came out 1.6x its true daily average, and
         sparse articles were not comparable with dense ones.

         Dividing by the STORE's snapshot-day count treats a day with no row for
         that article as zero stock, which is the reading the business chose. */
      SELECT s.WERKS AS ST_CD,
             DATE_TRUNC('MONTH', s.STOCK_DATE::DATE) AS MONTH_DATE,
             COUNT(DISTINCT s.STOCK_DATE::DATE) AS N_DAYS
        FROM ${T_ET_STOCK} s
       WHERE s.LGORT IN ${STOCK_LGORT}
         AND s.STOCK_DATE::DATE >= @from AND s.STOCK_DATE::DATE < @next
       GROUP BY 1, 2
    ),
    stk AS (
      SELECT p.ST_CD, p.GEN_ART, p.CLR, DATE_TRUNC('MONTH', p.SD) AS MONTH_DATE,
             SUM(p.V) / NULLIF(MAX(d.N_DAYS), 0) AS STK_V,
             SUM(p.Q) / NULLIF(MAX(d.N_DAYS), 0) AS STK_Q
      FROM per_day p
      JOIN sdays d ON d.ST_CD = p.ST_CD
                  AND d.MONTH_DATE = DATE_TRUNC('MONTH', p.SD)
      GROUP BY 1, 2, 3, 4
    ),
    keys AS (
      SELECT ST_CD, GEN_ART, CLR, MONTH_DATE FROM sale
      UNION
      SELECT ST_CD, GEN_ART, CLR, MONTH_DATE FROM stk
    )
    SELECT k.ST_CD, k.GEN_ART, k.CLR, k.MONTH_DATE,
           /* UPPER: TO_CHAR yields 'Aug-2025' but the article rollup writes
              'AUG-2025', and /lysm/months compares these strings against the
              picker's own UPPER labels. Mixed case here means every month reads
              as "not built". */
           UPPER(TO_CHAR(k.MONTH_DATE, 'MON-YYYY')),
           COALESCE(sa.SALE_V, 0), COALESCE(sa.SALE_Q, 0), COALESCE(sa.GM_V, 0),
           COALESCE(st.STK_V, 0),  COALESCE(st.STK_Q, 0),
           CURRENT_TIMESTAMP()
    FROM keys k
    LEFT JOIN sale sa ON sa.ST_CD = k.ST_CD AND sa.GEN_ART = k.GEN_ART
                     AND sa.CLR = k.CLR AND sa.MONTH_DATE = k.MONTH_DATE
    LEFT JOIN stk  st ON st.ST_CD = k.ST_CD AND st.GEN_ART = k.GEN_ART
                     AND st.CLR = k.CLR AND st.MONTH_DATE = k.MONTH_DATE`;
}

function lysmBuildSql() {
  /* Two sources aggregated independently and FULL OUTER JOINed: an article can
     hold stock in a month it did not sell, and a return-only month is sale with
     no stock. An inner join would drop both.

     The EXISTS against the article master is what keeps this table small. VBRP
     carries ~80k articles a month; unfiltered the rollup would run to tens of
     millions of rows to serve a 633-article master. CONSEQUENCE, and it is a
     real one: loading a NEW article master requires a rebuild before its new
     articles have any history here. */
  return `
    INSERT INTO ${T_LYSM}
      (ST_CD, GEN_ART, MONTH_DATE, MONTH_YEAR, SALE_V, SALE_Q, GM_V, STK_V, STK_Q, BUILT_AT)
    WITH sale AS (
      SELECT v.WERKS                          AS ST_CD,
             LEFT(LTRIM(v.MATNR, '0'), 10)    AS GEN_ART,
             DATE_TRUNC('MONTH', ${VBRP_DATE}) AS MONTH_DATE,
             SUM(TRY_TO_DOUBLE(v.NETWR))      AS SALE_V,
             -- NETWR already carries the minus on a credit row; FKIMG does NOT,
             -- so quantity needs the sign applied by hand. Identical to the
             -- expression in SP_AKS_DAY_REF_LOAD.
             SUM(CASE WHEN NVL(v.SHKZG, '') = 'X' THEN -TRY_TO_DOUBLE(v.FKIMG)
                      ELSE TRY_TO_DOUBLE(v.FKIMG) END) AS SALE_Q,
             SUM(TRY_TO_DOUBLE(v.NETWR) - TRY_TO_DOUBLE(v.WAVWR)) AS GM_V
      FROM ${T_SAP_VBRP} v
      WHERE v.FKART_ANA = 'FP'
        AND ${VBRP_DATE} >= @from AND ${VBRP_DATE} < @next
        AND EXISTS (SELECT 1 FROM ${T_ARTICLE} am
                    WHERE am.GEN_ART = LEFT(LTRIM(v.MATNR, '0'), 10))
      GROUP BY 1, 2, 3
    ),
    per_day AS (
      -- Storage locations first: an article can hold stock in both 0001 and 0006
      -- on the same day and the position is their sum, not two observations.
      SELECT s.WERKS                       AS ST_CD,
             LEFT(LTRIM(s.MATNR, '0'), 10) AS GEN_ART,
             s.STOCK_DATE::DATE            AS SD,
             SUM(s.LABST)                  AS Q,
             SUM(s.LABST_DMBTR)            AS V
      FROM ${T_ET_STOCK} s
      WHERE s.LGORT IN ${STOCK_LGORT}
        AND s.STOCK_DATE::DATE >= @from AND s.STOCK_DATE::DATE < @next
        AND EXISTS (SELECT 1 FROM ${T_ARTICLE} am
                    WHERE am.GEN_ART = LEFT(LTRIM(s.MATNR, '0'), 10))
      GROUP BY 1, 2, 3
    ),
    sdays AS (
      /* SNAPSHOT DAYS PER STORE PER MONTH — the divisor for stock.

         WHY NOT AVG() OVER THE ARTICLE'S OWN ROWS, which is what this used to do:
         that averages over the days the ARTICLE appears in the feed, so an article
         stocked on 5 of July's 29 snapshot days was divided by 5 and reported as
         though it had held that stock all month. Measured at HA10 on 2026-08-21,
         the store's reported stock came out 1.6x its true daily average, and
         sparse articles were not comparable with dense ones.

         Dividing by the STORE's snapshot-day count treats a day with no row for
         that article as zero stock, which is the reading the business chose. */
      SELECT s.WERKS AS ST_CD,
             DATE_TRUNC('MONTH', s.STOCK_DATE::DATE) AS MONTH_DATE,
             COUNT(DISTINCT s.STOCK_DATE::DATE) AS N_DAYS
        FROM ${T_ET_STOCK} s
       WHERE s.LGORT IN ${STOCK_LGORT}
         AND s.STOCK_DATE::DATE >= @from AND s.STOCK_DATE::DATE < @next
       GROUP BY 1, 2
    ),
    stk AS (
      /* THEN average across the month's days. Still an average, never a sum —
         adding daily positions together reports ~30x the stock actually held —
         but divided by the STORE's snapshot days rather than the article's own.
         See sdays for the measurement that forced the change. */
      SELECT p.ST_CD, p.GEN_ART, DATE_TRUNC('MONTH', p.SD) AS MONTH_DATE,
             SUM(p.V) / NULLIF(MAX(d.N_DAYS), 0) AS STK_V,
             SUM(p.Q) / NULLIF(MAX(d.N_DAYS), 0) AS STK_Q
      FROM per_day p
      JOIN sdays d ON d.ST_CD = p.ST_CD
                  AND d.MONTH_DATE = DATE_TRUNC('MONTH', p.SD)
      GROUP BY 1, 2, 3
    )
    SELECT COALESCE(sa.ST_CD,      k.ST_CD),
           COALESCE(sa.GEN_ART,    k.GEN_ART),
           COALESCE(sa.MONTH_DATE, k.MONTH_DATE),
           UPPER(MONTHNAME(COALESCE(sa.MONTH_DATE, k.MONTH_DATE))) || '-'
             || TO_VARCHAR(YEAR(COALESCE(sa.MONTH_DATE, k.MONTH_DATE))),
           sa.SALE_V, sa.SALE_Q, sa.GM_V, k.STK_V, k.STK_Q,
           CURRENT_TIMESTAMP()
    FROM sale sa
    FULL OUTER JOIN stk k
      ON  k.ST_CD      = sa.ST_CD
      AND k.GEN_ART    = sa.GEN_ART
      AND k.MONTH_DATE = sa.MONTH_DATE`;
}

/**
 * The ACT REF rollup INSERT for ONE reference date (@ref).
 *
 * Holds only the FED measures; the 64 export columns derive from these in
 * actRefBand(). Windows, all relative to @ref:
 *     LW   @ref-6  .. @ref            MTD  first-of-month .. @ref
 *     L30  @ref-29 .. @ref            L3M  the 3 COMPLETE months before @ref's
 *
 * L3M IS AN AVERAGE OF MONTHLY VALUES, NOT A 90-DAY TOTAL. The sheet uses
 * AVERAGEIF(<three cells>, ">0") — zero months are excluded from the divisor, so
 * an article that sold in one month of three reports that month's level, not a
 * third of it. Reproduced by averaging the non-zero months of
 * SLV_ART_LYSM_MONTH, which means L3M REQUIRES that rollup to cover them.
 *
 * One VBRP scan and one stock scan cover LW/MTD/L30 via conditional aggregates;
 * scanning once per window would read the same rows up to three times.
 */
/* ── THE ACT REF WINDOWS ARE DERIVED PER REFERENCE DATE ──────────────────────
   LW / MTD / L-30D are computed here from BRONZE.SAP_VBRP and
   BRONZE.ET_STOCK_DATA for WHATEVER DATE IS ASKED FOR. L-3M comes from the
   monthly rollup.

   THIS REPLACED A KPI-TABLE SOURCE ON 2026-08-20, AND THE REASON IS THE WHOLE
   POINT OF THE FUNCTION. BRONZE.MONTH_WISE_ST_ART_FIX_KPI_DATA holds the same
   windows pre-computed by the business's own job, at colour grain, and reading it
   is far cheaper than aggregating VBRP. But it is ONE SNAPSHOT PER MONTH and the
   account currently holds exactly one — MONTH_DATE 2026-08-01, logged 19-Aug. It
   therefore cannot answer for any other date, and the report needs the windows
   as at the LAST DAY OF THE PREVIOUS MONTH (31-Jul when run in August). A source
   with a single monthly snapshot cannot serve an arbitrary as-of date, so the
   derivation comes back.

   It also had a second defect worth recording: keyed on the KPI table's COLOR it
   emitted 48 zero columns per row, because that COLOR is a short code (BLK) while
   SLV_ART_MASTER.CLR often holds the long name (JET_BLK).

   If the KPI job ever writes a snapshot per month-end, revisit this — it is the
   better source when its dates line up. */
/* THE WINDOW DEFINITIONS, as specified by the business on 2026-08-21.

     LW    the LAST COMPLETE fiscal week, Monday to Sunday, read from the week
           calendar. Run on Friday 21-Aug that is week 20, 10-Aug to 16-Aug - NOT
           15-Aug to 21-Aug. The current week is excluded because it is
           incomplete, and a part week measured against a full one reads as a
           demand collapse rather than as a shorter period.
     MTD   the 1st of the reference month to the reference date. On 21-Aug that
           is 1-Aug to 21-Aug.
     L-30D the trailing 30 days.
     L-3M  the three whole months before the reference month, from the monthly
           rollup - see the l3m CTE.

   LW IS THE ONLY ONE THAT CANNOT BE COMPUTED. Its bounds come from the calendar
   the business plans against; DATE_TRUNC('WEEK') drifts from it at fiscal-year
   boundaries. They are selected ONCE into `wk` and CROSS JOINed, so every branch
   measures the same week rather than re-deriving it. */
/* MATNR -> (GEN_ART, CLR) for these builds is MCOL_CTE, declared once with the
   (LYSM) bands. There is deliberately no second resolution here: three copies is
   three chances for one to drift to a different colour source and start
   disagreeing with its siblings on the same row (db-scripts/279).

   WHAT WAS REMOVED, AND WHY IT MUST NOT COME BACK. This used to build a `matmap`
   relation with a UNION whose second branch attributed EVERY MATNR of an article
   to EACH of that article's master colours whenever the article was not
   "resolvable". That reproduced the article-grain figure on every colour row, so
   the 64 ACT REF columns and the 8 ladder columns carried the same duplication
   the (LYSM) bands did — a SUMIF over colour rows multiplied the article by its
   colour count. It was defended as better than emitting zeros; the actual answer
   is that a colour with no SKU has no sale to attribute, and mv()'s single-colour
   gate covers the one case where the article total is genuinely unambiguous. */

/* THE WINDOW DEFINITIONS, as specified by the business on 2026-08-21.

     LW    the LAST COMPLETE fiscal week, Monday to Sunday, read from the week
           calendar. Run on Friday 21-Aug that is week 20, 10-Aug to 16-Aug - NOT
           15-Aug to 21-Aug. The current week is excluded because it is
           incomplete, and a part week measured against a full one reads as a
           demand collapse rather than as a shorter period.
     MTD   the 1st of the reference month to the reference date.
     L-30D the trailing 30 days.
     L-3M  the three whole months before the reference month, from the monthly
           rollups - see the l3m CTEs.

   LW IS THE ONLY ONE THAT CANNOT BE COMPUTED. Its bounds come from the calendar
   the business plans against; DATE_TRUNC('WEEK') drifts from it at fiscal-year
   boundaries. They are selected ONCE into `wk` and CROSS JOINed, so every branch
   measures the same week rather than re-deriving it. */

/* ── COLOUR GRAIN, and this is the third attempt at it ───────────────────────
   These bands are keyed ST_CD x GEN_ART x CLR, because the export's grain is
   store x article x colour and an article-grain figure repeated across every
   colour row cannot be read as that colour's performance. Measured on
   1124014051 at HA10: the article-grain MTD is 18 units / Rs 4,142.90 stamped
   identically on WHT, BLK and BEG, where WHT alone is 7 / Rs 1,666.68.

   WHY THE FIRST TWO ATTEMPTS FAILED, so this is not tried a fourth time the same
   way:

     20-Aug, keyed on the KPI table's COLOR. That column is a short code (BLK)
     while SLV_ART_MASTER.CLR held design names (JET_BLK), so almost nothing
     joined and the export carried 48 zero columns per row.

     21-Aug, reverted to article grain - correctly, because that KPI table holds
     ONE monthly snapshot and cannot answer for an arbitrary as-of date, which the
     last-complete-week window requires.

   What works is the same resolution the (LYSM) split uses: MCOL_CTE takes the
   colour from the SKU itself, BRONZE.DIM_PRODUCT.COLOR, which already speaks the
   article master's short-code vocabulary. No colour-name map stands between the
   two masters — db-scripts/278 records what happened when one did (it stored
   NEW_CLR under the name CLR and the export silently read article totals for 512
   of 731 article-colours).

   A COLOUR WITH NO SKU CONTRIBUTES NOTHING HERE, and that is the honest answer
   rather than a regression: there is no MATNR to attribute sale or stock to. The
   one case where an article total is still unambiguous — an article the master
   gives exactly one colour — is handled in mv(), where a single row per store
   receives it and duplication is arithmetically impossible. Do NOT reintroduce an
   article-grain fallback in this build; see the note above MCOL_CTE's former
   `matmap` for what that cost. */
function actRefBuildSql() {
  const D = VBRP_DATE;
  /* Widest daily span any window needs. The 30-day floor already covers the LW
     week even though LW sits in the past: the last COMPLETE week starts at most
     13 days before the reference date, and 29 > 13. */
  const LO = `LEAST(DATEADD(day, -29, @ref::DATE), DATE_TRUNC('MONTH', @ref::DATE))`;
  const inLW  = d => `${d} BETWEEN wk.WK_ST AND wk.WK_EN`;
  const inMTD = d => `${d} BETWEEN DATE_TRUNC('MONTH', @ref::DATE) AND @ref::DATE`;
  const inL30 = d => `${d} BETWEEN DATEADD(day, -29, @ref::DATE) AND @ref::DATE`;

  return `
    INSERT INTO ${T_ACTREF}
      (REF_DATE, ST_CD, GEN_ART, CLR,
       LW_STK_V, LW_STK_Q, LW_SALE_V, LW_SALE_Q, LW_GM_V,
       MTD_STK_V, MTD_STK_Q, MTD_SALE_V, MTD_SALE_Q, MTD_GM_V,
       L30_STK_V, L30_STK_Q, L30_SALE_V, L30_SALE_Q, L30_GM_V,
       L3M_STK_V, L3M_STK_Q, L3M_SALE_V, L3M_SALE_Q, L3M_GM_V,
       L7_DAYS, MTD_DAYS, L30_DAYS, BUILT_AT)
    WITH wk AS (
      /* The last week that had FINISHED by the reference date. QUALIFY rather than
         a plain ORDER BY because the calendar holds one row per DAY, so each week
         appears seven times. */
      SELECT FY_WK_ST_DT AS WK_ST, FY_WK_END_DT AS WK_EN
        FROM ${T_WEEK_CAL}
       WHERE FY_WK_END_DT IS NOT NULL
         AND FY_WK_END_DT < @ref::DATE
       QUALIFY ROW_NUMBER() OVER (ORDER BY FY_WK_END_DT DESC) = 1
    ),
    ${MCOL_CTE},
    sale AS (
      SELECT v.WERKS AS ST_CD, mm.GEN_ART, mm.CLR,
             SUM(IFF(${inLW(D)},  TRY_TO_DOUBLE(v.NETWR), 0)) AS LW_SALE_V,
             SUM(IFF(${inLW(D)},  IFF(NVL(v.SHKZG,'')='X', -TRY_TO_DOUBLE(v.FKIMG),
                                       TRY_TO_DOUBLE(v.FKIMG)), 0)) AS LW_SALE_Q,
             SUM(IFF(${inLW(D)},  TRY_TO_DOUBLE(v.NETWR) - TRY_TO_DOUBLE(v.WAVWR), 0)) AS LW_GM_V,
             SUM(IFF(${inMTD(D)}, TRY_TO_DOUBLE(v.NETWR), 0)) AS MTD_SALE_V,
             SUM(IFF(${inMTD(D)}, IFF(NVL(v.SHKZG,'')='X', -TRY_TO_DOUBLE(v.FKIMG),
                                       TRY_TO_DOUBLE(v.FKIMG)), 0)) AS MTD_SALE_Q,
             SUM(IFF(${inMTD(D)}, TRY_TO_DOUBLE(v.NETWR) - TRY_TO_DOUBLE(v.WAVWR), 0)) AS MTD_GM_V,
             SUM(IFF(${inL30(D)}, TRY_TO_DOUBLE(v.NETWR), 0)) AS L30_SALE_V,
             SUM(IFF(${inL30(D)}, IFF(NVL(v.SHKZG,'')='X', -TRY_TO_DOUBLE(v.FKIMG),
                                       TRY_TO_DOUBLE(v.FKIMG)), 0)) AS L30_SALE_Q,
             SUM(IFF(${inL30(D)}, TRY_TO_DOUBLE(v.NETWR) - TRY_TO_DOUBLE(v.WAVWR), 0)) AS L30_GM_V
      FROM ${T_SAP_VBRP} v
      JOIN mcol mm ON mm.MATKEY = LTRIM(v.MATNR, '0')
      CROSS JOIN wk
      WHERE v.FKART_ANA = 'FP'
        AND ${D} >= ${LO} AND ${D} <= @ref::DATE
      GROUP BY 1, 2, 3
    ),
    stk_day AS (
      -- storage locations summed within a day, before any averaging
      SELECT s.WERKS AS ST_CD, mm.GEN_ART, mm.CLR,
             s.STOCK_DATE::DATE AS SD,
             SUM(s.LABST) AS Q, SUM(s.LABST_DMBTR) AS V
      FROM ${T_ET_STOCK} s
      JOIN mcol mm ON mm.MATKEY = LTRIM(s.MATNR, '0')
      WHERE s.LGORT IN ${STOCK_LGORT}
        AND s.STOCK_DATE::DATE >= ${LO} AND s.STOCK_DATE::DATE <= @ref::DATE
      GROUP BY 1, 2, 3, 4
    ),
    wdays AS (
      /* SNAPSHOT DAYS PER STORE, PER WINDOW — the divisors for stock. Averaging
         over the article's own rows divides by the days that article appears in
         the feed, so one seen on 2 of the week's 7 days was divided by 2 and
         reported as though it held that stock all week. */
      SELECT d.ST_CD,
             COUNT(DISTINCT IFF(${inLW('d.SD')},  d.SD, NULL)) AS LW_DAYS,
             COUNT(DISTINCT IFF(${inMTD('d.SD')}, d.SD, NULL)) AS MTD_DAYS,
             COUNT(DISTINCT IFF(${inL30('d.SD')}, d.SD, NULL)) AS L30_DAYS
        FROM stk_day d CROSS JOIN wk
       GROUP BY 1
    ),
    stk AS (
      /* SUM inside the window, divided by the window's snapshot days. Still an
         average, never a sum in the output. IFF(...,0) not NULL: the divisor
         already accounts for the window, so a day the article was absent must
         contribute zero rather than be excluded. */
      SELECT k.ST_CD, k.GEN_ART, k.CLR,
             SUM(IFF(${inLW('k.SD')},  k.V, 0)) / NULLIF(MAX(w.LW_DAYS),  0) AS LW_STK_V,
             SUM(IFF(${inLW('k.SD')},  k.Q, 0)) / NULLIF(MAX(w.LW_DAYS),  0) AS LW_STK_Q,
             SUM(IFF(${inMTD('k.SD')}, k.V, 0)) / NULLIF(MAX(w.MTD_DAYS), 0) AS MTD_STK_V,
             SUM(IFF(${inMTD('k.SD')}, k.Q, 0)) / NULLIF(MAX(w.MTD_DAYS), 0) AS MTD_STK_Q,
             SUM(IFF(${inL30('k.SD')}, k.V, 0)) / NULLIF(MAX(w.L30_DAYS), 0) AS L30_STK_V,
             SUM(IFF(${inL30('k.SD')}, k.Q, 0)) / NULLIF(MAX(w.L30_DAYS), 0) AS L30_STK_Q
      FROM stk_day k
      CROSS JOIN wk
      JOIN wdays w ON w.ST_CD = k.ST_CD
      GROUP BY 1, 2, 3
    ),
    l3m_clr AS (
      /* AVERAGEIF(">0"): non-zero months only, as the sheet does. Colour rollup
         first; the article rollup below covers what it does not. */
      SELECT ST_CD, GEN_ART, CLR,
             AVG(IFF(STK_V  <> 0, STK_V,  NULL)) AS L3M_STK_V,
             AVG(IFF(STK_Q  <> 0, STK_Q,  NULL)) AS L3M_STK_Q,
             AVG(IFF(SALE_V <> 0, SALE_V, NULL)) AS L3M_SALE_V,
             AVG(IFF(SALE_Q <> 0, SALE_Q, NULL)) AS L3M_SALE_Q,
             AVG(IFF(GM_V   <> 0, GM_V,   NULL)) AS L3M_GM_V
      FROM ${T_LYSM_CLR}
      WHERE MONTH_DATE >= DATEADD(month, -3, DATE_TRUNC('MONTH', @ref::DATE))
        AND MONTH_DATE <  DATE_TRUNC('MONTH', @ref::DATE)
      GROUP BY 1, 2, 3
    ),
    l3m_art AS (
      SELECT ST_CD, GEN_ART,
             AVG(IFF(STK_V  <> 0, STK_V,  NULL)) AS L3M_STK_V,
             AVG(IFF(STK_Q  <> 0, STK_Q,  NULL)) AS L3M_STK_Q,
             AVG(IFF(SALE_V <> 0, SALE_V, NULL)) AS L3M_SALE_V,
             AVG(IFF(SALE_Q <> 0, SALE_Q, NULL)) AS L3M_SALE_Q,
             AVG(IFF(GM_V   <> 0, GM_V,   NULL)) AS L3M_GM_V
      FROM ${T_LYSM}
      WHERE MONTH_DATE >= DATEADD(month, -3, DATE_TRUNC('MONTH', @ref::DATE))
        AND MONTH_DATE <  DATE_TRUNC('MONTH', @ref::DATE)
      GROUP BY 1, 2
    ),
    one_clr AS (
      /* Articles the master gives exactly ONE colour — the same gate mv() uses.
         One row per article, so nothing here can fan the key set out. */
      SELECT GEN_ART
        FROM ${T_ARTICLE}
       WHERE NULLIF(TRIM(CLR), '') IS NOT NULL
       GROUP BY GEN_ART
      HAVING COUNT(DISTINCT UPPER(TRIM(CLR))) = 1
    ),
    keys AS (
      SELECT ST_CD, GEN_ART, CLR FROM sale
      UNION SELECT ST_CD, GEN_ART, CLR FROM stk
      UNION SELECT ST_CD, GEN_ART, CLR FROM l3m_clr
      UNION
      /* An article with only ARTICLE-grain L-3M history lands only if the master
         gives it a single colour. It used to land on EVERY colour the master gave
         it, which put one article-wide average on each of them — the same fault
         db-scripts/278 removed from the (LYSM) bands, and the reason a SUMIF over
         L-3M multiplied a multi-colour article by its colour count. */
      SELECT m.ST_CD, m.GEN_ART, UPPER(TRIM(am.CLR))
        FROM l3m_art m
        JOIN ${T_ARTICLE} am ON am.GEN_ART = m.GEN_ART
        JOIN one_clr o      ON o.GEN_ART  = m.GEN_ART
       WHERE NULLIF(TRIM(am.CLR), '') IS NOT NULL
    )
    SELECT @ref::DATE, k.ST_CD, k.GEN_ART, k.CLR,
           t.LW_STK_V,  t.LW_STK_Q,  e.LW_SALE_V,  e.LW_SALE_Q,  e.LW_GM_V,
           t.MTD_STK_V, t.MTD_STK_Q, e.MTD_SALE_V, e.MTD_SALE_Q, e.MTD_GM_V,
           t.L30_STK_V, t.L30_STK_Q, e.L30_SALE_V, e.L30_SALE_Q, e.L30_GM_V,
           /* Colour first; the ARTICLE average only for single-colour articles,
              exactly as mv() gates the (LYSM) bands. one_clr is NULL for every
              multi-colour article, so l3m_art cannot reach their colour rows. */
           COALESCE(mc.L3M_STK_V,  IFF(o.GEN_ART IS NOT NULL, ma.L3M_STK_V,  NULL)),
           COALESCE(mc.L3M_STK_Q,  IFF(o.GEN_ART IS NOT NULL, ma.L3M_STK_Q,  NULL)),
           COALESCE(mc.L3M_SALE_V, IFF(o.GEN_ART IS NOT NULL, ma.L3M_SALE_V, NULL)),
           COALESCE(mc.L3M_SALE_Q, IFF(o.GEN_ART IS NOT NULL, ma.L3M_SALE_Q, NULL)),
           COALESCE(mc.L3M_GM_V,   IFF(o.GEN_ART IS NOT NULL, ma.L3M_GM_V,   NULL)),
           7,
           DAY(@ref::DATE),
           -- the sheet's MIN(30, $D): a store open fewer than 30 days divides by
           -- the days it has actually traded, not by 30.
           LEAST(30, GREATEST(1, DATEDIFF(day, COALESCE(st.OP_DATE, '1900-01-01'::DATE),
                                          @ref::DATE) + 1)),
           CURRENT_TIMESTAMP()
    FROM keys k
    LEFT JOIN sale e ON e.ST_CD = k.ST_CD AND e.GEN_ART = k.GEN_ART AND e.CLR = k.CLR
    LEFT JOIN stk  t ON t.ST_CD = k.ST_CD AND t.GEN_ART = k.GEN_ART AND t.CLR = k.CLR
    LEFT JOIN l3m_clr mc ON mc.ST_CD = k.ST_CD AND mc.GEN_ART = k.GEN_ART AND mc.CLR = k.CLR
    LEFT JOIN l3m_art ma ON ma.ST_CD = k.ST_CD AND ma.GEN_ART = k.GEN_ART
    LEFT JOIN one_clr  o  ON o.GEN_ART = k.GEN_ART
    LEFT JOIN ${T_STORE} st ON st.ST_CD = k.ST_CD`;
}

/**
 * The ST STK QTY ladder INSERT for ONE reference date (@ref).
 *
 * A stock POSITION, so it reads the latest snapshot on or before @ref rather than
 * averaging — the sheet's ladder is "what is standing there", not a mean. The
 * snapshot feed is not dense for every article, hence "on or before" with a
 * 30-day lookback instead of an exact-date match, which would drop any article
 * not counted that precise day.
 *
 * Store columns come from LGORT; the two DC columns come from WERKS, keyed to a
 * row by the store's own RDC. See db-scripts/266 for the five columns with no
 * source and the measurements behind that.
 */
function stkLadderBuildSql() {
  const LO = `DATEADD(day, -30, @ref::DATE)`;
  const lg = code => `SUM(IFF(d.LGORT = '${code}', d.LABST, 0))`;
  return `
    INSERT INTO ${T_STK_LADDER}
      (REF_DATE, ST_CD, GEN_ART, CLR,
       STK_Q_0001, STK_Q_0002, STK_Q_0004, STK_Q_0005, STK_Q_0006, STK_Q_0009,
       DH26_ST_PRD_STK_Q, DW01_STO_STK_Q, BUILT_AT)
    WITH ${MCOL_CTE},
    latest AS (
      /* One row per store x MATNR x location: the most recent count at or before
         @ref, so a sparse feed still yields a position.

         PARTITIONED BY MATNR, NOT BY GEN_ART, and that is a correctness fix rather
         than a consequence of adding colour. Partitioning by (WERKS, GEN_ART,
         LGORT) kept ONE row per article per location, so an article with several
         MATNRs in a location reported a single variant's stock as the whole
         article's - the others were discarded by ROW_NUMBER, not summed. Keeping
         the latest per MATNR and summing below is what the ladder always meant. */
      SELECT s.WERKS, LTRIM(s.MATNR, '0') AS MATKEY, s.LGORT, s.LABST,
             ROW_NUMBER() OVER (PARTITION BY s.WERKS, LTRIM(s.MATNR, '0'), s.LGORT
                                ORDER BY s.STOCK_DATE::DATE DESC) AS RN
      FROM ${T_ET_STOCK} s
      WHERE s.STOCK_DATE::DATE BETWEEN ${LO} AND @ref::DATE
    ),
    d AS (
      SELECT l.WERKS, mm.GEN_ART, mm.CLR, l.LGORT, l.LABST
        FROM latest l
        JOIN mcol mm ON mm.MATKEY = l.MATKEY
       WHERE l.RN = 1
    ),
    st AS (   -- store-plant rows: the six storage-location columns
      SELECT d.WERKS AS ST_CD, d.GEN_ART, d.CLR,
             ${lg('0001')} AS STK_Q_0001, ${lg('0002')} AS STK_Q_0002,
             ${lg('0004')} AS STK_Q_0004, ${lg('0005')} AS STK_Q_0005,
             ${lg('0006')} AS STK_Q_0006, ${lg('0009')} AS STK_Q_0009
      FROM d GROUP BY 1, 2, 3
    ),
    dc AS (   -- DC-plant rows: DH26 and DW01 are WERKS, not storage locations
      SELECT d.GEN_ART, d.CLR,
             SUM(IFF(d.WERKS = 'DH26', d.LABST, 0)) AS DH26_Q,
             SUM(IFF(d.WERKS = 'DW01', d.LABST, 0)) AS DW01_Q
      FROM d WHERE d.WERKS IN ('DH26', 'DW01') GROUP BY 1, 2
    )
    SELECT @ref::DATE, st.ST_CD, st.GEN_ART, st.CLR,
           st.STK_Q_0001, st.STK_Q_0002, st.STK_Q_0004,
           st.STK_Q_0005, st.STK_Q_0006, st.STK_Q_0009,
           -- DC position shown only to the stores that DC actually serves
           IFF(sm.RDC_CD = 'DH26', dc.DH26_Q, 0),
           IFF(sm.RDC_CD = 'DW01', dc.DW01_Q, 0),
           CURRENT_TIMESTAMP()
    FROM st
    JOIN ${T_STORE} sm ON sm.ST_CD = st.ST_CD
    LEFT JOIN dc ON dc.GEN_ART = st.GEN_ART AND dc.CLR = st.CLR`;
}

/**
 * The CATEGORY rollup INSERT — the MAJ-CAT GP PSF benchmark. Same bind contract.
 *
 * THE FORMULA IS THE SPACE PLAN'S OWN, not an invention here. From the D-Weekly
 * engine (docs/BRD_Snowflake_D_Weekly.md §8.3, stage #c):
 *
 *     STK_BASE_FIX      = AVG_STK_Q / NULLIF(DENSITY, 0)
 *     AREA              = STK_BASE_FIX x APF
 *     ST_MAJ_CAT_GP_PSF = AVG_GM_V / NULLIF(AREA, 0)
 *
 * i.e. area is DERIVED FROM STOCK — the fixtures a category's stock implies,
 * times area-per-fixture — and is algebraically the same thing the workbook does
 * per article: STK_QTY x (APF / DENSITY). The two definitions agree, which is
 * the reason to trust this one.
 *
 * WHY NOT SLV_SP_ST_MAJCAT_FIX. An earlier cut of this read fixture counts from
 * the space plan table. It produced nothing: that table is a FORWARD plan
 * (AUG-2026 .. SEP-2027) and VBRP sales end JUN-2026, so no month has both, and
 * every row came out NULL -> 0. Measured, not assumed: a build over
 * MAY-2025..MAY-2026 wrote 1,229,567 rows, all with GM, none with a fixture
 * count. Deriving area from stock removes that dependency entirely and the
 * benchmark computes for any month VBRP covers.
 *
 * The /30 matches GEN-ART PSF so the two are comparable, which is what makes
 * ACH% meaningful. It cancels in the ratio either way.
 *
 * Scope is the WHOLE category — a benchmark that counted only the 633 planned
 * articles would not be one — so articles resolve through BRONZE.DIM_PRODUCT.
 *
 * THE JOIN TRAP: VBRP.MATNR is 13 chars UNPADDED; DIM_PRODUCT.MATNR and
 * TMP_STOCK_ASOF_DASH.MATNR are 18 chars ZERO-PADDED. A direct equality join
 * returns zero rows silently. LTRIM(MATNR,'0') on both sides matches 18,302 of
 * 18,303 articles.
 */
function lysmMajcatBuildSql() {
  return `
    INSERT INTO ${T_LYSM_MC}
      (ST_CD, MAJ_CAT, MONTH_DATE, MONTH_YEAR, CAT_GM_V, FIX_Q, CAT_AREA, GP_PSF, BUILT_AT)
    WITH gm AS (
      SELECT v.WERKS                          AS ST_CD,
             p.MAJ_CAT,
             DATE_TRUNC('MONTH', ${VBRP_DATE}) AS MONTH_DATE,
             SUM(TRY_TO_DOUBLE(v.NETWR) - TRY_TO_DOUBLE(v.WAVWR)) AS CAT_GM_V
      FROM ${T_SAP_VBRP} v
      JOIN ${T_ART_MC} p ON p.MAT_KEY = LTRIM(v.MATNR, '0')
      WHERE v.FKART_ANA = 'FP'
        AND ${VBRP_DATE} >= @from AND ${VBRP_DATE} < @next
      GROUP BY 1, 2, 3
    ),
    per_day AS (
      -- Sum storage locations within a store x article x day.
      SELECT s.WERKS AS ST_CD, p.MAJ_CAT, LTRIM(s.MATNR, '0') AS MAT_KEY,
             s.STOCK_DATE::DATE AS SD, SUM(s.LABST) AS Q
      FROM ${T_ET_STOCK} s
      JOIN ${T_ART_MC} p ON p.MAT_KEY = LTRIM(s.MATNR, '0')
      WHERE s.LGORT IN ${STOCK_LGORT}
        AND s.STOCK_DATE::DATE >= @from AND s.STOCK_DATE::DATE < @next
      GROUP BY 1, 2, 3, 4
    ),
    per_art AS (
      -- Average each ARTICLE over its days FIRST, then sum across the category.
      -- Summing raw rows would count an article once per observed day.
      SELECT ST_CD, MAJ_CAT, MAT_KEY, DATE_TRUNC('MONTH', SD) AS MONTH_DATE,
             AVG(Q) AS AQ
      FROM per_day GROUP BY 1, 2, 3, 4
    ),
    stk AS (
      SELECT ST_CD, MAJ_CAT, MONTH_DATE, SUM(AQ) AS CAT_STK_Q
      FROM per_art GROUP BY 1, 2, 3
    )
    SELECT gm.ST_CD, gm.MAJ_CAT, gm.MONTH_DATE,
           UPPER(MONTHNAME(gm.MONTH_DATE)) || '-' || TO_VARCHAR(YEAR(gm.MONTH_DATE)),
           gm.CAT_GM_V,
           -- STK_BASE_FIX: the fixtures this category's stock implies.
           k.CAT_STK_Q / NULLIF(p.DENSITY_7FT, 0)                       AS FIX_Q,
           -- AREA = STK_BASE_FIX x APF
           k.CAT_STK_Q / NULLIF(p.DENSITY_7FT, 0) * st.APF              AS CAT_AREA,
           IFF(COALESCE(k.CAT_STK_Q / NULLIF(p.DENSITY_7FT, 0) * st.APF, 0) = 0, NULL,
               gm.CAT_GM_V
                 / (k.CAT_STK_Q / NULLIF(p.DENSITY_7FT, 0) * st.APF) / 30) AS GP_PSF,
           CURRENT_TIMESTAMP()
    FROM gm
    LEFT JOIN stk k
      ON  k.ST_CD      = gm.ST_CD
      AND k.MAJ_CAT    = gm.MAJ_CAT
      AND k.MONTH_DATE = gm.MONTH_DATE
    LEFT JOIN ${T_STORE}   st ON st.ST_CD   = gm.ST_CD
    LEFT JOIN ${T_PRODUCT} p  ON p.MAJ_CAT  = gm.MAJ_CAT`;
}

router.post('/lysm/build', requirePermission(PERM), asyncHandler(async (req, res) => {
  const months = parseMonthRange(req.body || {});
  if (!months.length) {
    return res.status(400).json({
      error: 'Give a month range as { from, to } in MMM-YYYY form, e.g. '
           + `{ "from": "MAY-2025", "to": "MAY-2026" }. At most ${LYSM_MAX_MONTHS} months.`,
    });
  }
  const first = months[0].date;
  // Exclusive upper bound = first day of the month AFTER the last one, so the
  // whole final month is included whatever its length. A BETWEEN on month-start
  // dates would silently drop every day of the last month. Built through
  // Date.UTC so a December range rolls the YEAR over instead of producing
  // month 13.
  const lastD = new Date(`${months[months.length - 1].date}T00:00:00Z`);
  const nextFixed = new Date(Date.UTC(lastD.getUTCFullYear(), lastD.getUTCMonth() + 1, 1))
    .toISOString().slice(0, 10);

  const jobId = `artlysm_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  lysmJobs.set(jobId, {
    status: 'running', stage: 'deleting', months: months.length,
    from: months[0].label, to: months[months.length - 1].label,
    rows: 0, error: null, startedAt: Date.now(), finishedAt: null,
  });
  res.json({ jobId, months: months.length, from: months[0].label, to: months[months.length - 1].label });

  setImmediate(async () => {
    const job = lysmJobs.get(jobId);
    try {
      job.stage = 'building';
      const scope = { from: first, next: nextFixed };

      /* ALL THREE ROLLUPS, ONE BATCH. The colour table used to be built by hand
         while /lysm/build refreshed only the other two, and they drifted: measured
         2026-08-21 the colour table was 3 days younger, and of the 206 articles the
         article table reported AUG-2025 sale for, only 10 were still in the article
         master. Each table applies its own EXISTS against the master at BUILD time,
         so a stale one keeps a catalogue the others have dropped. Building them
         together is what stops that (db-scripts/278).

         One connection, in order: every table is replaced for exactly the requested
         months, so a re-run is idempotent and other months are safe. */
      const out = await sf.batch([
        { sql: `DELETE FROM ${T_LYSM} WHERE MONTH_DATE >= @from AND MONTH_DATE < @next`,
          params: scope },
        { sql: lysmBuildSql(), params: scope },
        { sql: `DELETE FROM ${T_LYSM_CLR} WHERE MONTH_DATE >= @from AND MONTH_DATE < @next`,
          params: scope },
        { sql: lysmClrBuildSql(), params: scope },
        { sql: `DELETE FROM ${T_LYSM_MC} WHERE MONTH_DATE >= @from AND MONTH_DATE < @next`,
          params: scope },
        { sql: lysmMajcatBuildSql(), params: scope },
      ], { warehouse: LOAD_WH });

      job.rows    = Number(out?.[1]?.[0]?.['number of rows inserted'] ?? 0);
      job.clrRows = Number(out?.[3]?.[0]?.['number of rows inserted'] ?? 0);
      job.catRows = Number(out?.[5]?.[0]?.['number of rows inserted'] ?? 0);
      job.status = 'completed';
      job.stage = 'done';
    } catch (e) {
      job.status = 'failed';
      job.stage = 'failed';
      job.error = e.message;
      console.error('[aks-article] lysm build FAILED:', e.message);
    }
    job.finishedAt = Date.now();
    setTimeout(() => lysmJobs.delete(jobId), 60 * 60 * 1000);
  });
}));

/* ── POST /actref/build ─────────────────────────────────────────────────────
   Rebuild the four ACT REF windows for ONE reference date. Replaces that date
   only, so several as-of dates can coexist.
   ------------------------------------------------------------------------- */
router.post('/actref/build', requirePermission(PERM), asyncHandler(async (req, res) => {
  const ref = parseRefDate(req.body || {});
  if (!ref) {
    return res.status(400).json({
      error: 'ref_date is required, as YYYY-MM-DD, e.g. { "ref_date": "2026-04-27" }',
    });
  }
  const jobId = `artref_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  lysmJobs.set(jobId, {
    status: 'running', stage: 'building', refDate: ref,
    rows: 0, error: null, startedAt: Date.now(), finishedAt: null,
  });
  res.json({ jobId, refDate: ref });

  setImmediate(async () => {
    const job = lysmJobs.get(jobId);
    try {
      const out = await sf.batch([
        { sql: `DELETE FROM ${T_ACTREF} WHERE REF_DATE = @ref`, params: { ref } },
        { sql: actRefBuildSql(), params: { ref } },
        { sql: `DELETE FROM ${T_STK_LADDER} WHERE REF_DATE = @ref`, params: { ref } },
        { sql: stkLadderBuildSql(), params: { ref } },
      ], { warehouse: LOAD_WH });
      job.rows       = Number(out?.[1]?.[0]?.['number of rows inserted'] ?? 0);
      job.ladderRows = Number(out?.[3]?.[0]?.['number of rows inserted'] ?? 0);
      job.status = 'completed';
      job.stage = 'done';
    } catch (e) {
      job.status = 'failed'; job.stage = 'failed'; job.error = e.message;
      console.error('[aks-article] actref build FAILED:', e.message);
    }
    job.finishedAt = Date.now();
    setTimeout(() => lysmJobs.delete(jobId), 60 * 60 * 1000);
  });
}));

/** Which reference dates are already built, for the page's date control. */
router.get('/actref/dates', requirePermission(PERM), asyncHandler(async (_req, res) => {
  try {
    const r = await sf.query(
      `SELECT REF_DATE, COUNT(*) AS N FROM ${T_ACTREF} GROUP BY REF_DATE ORDER BY REF_DATE DESC`);
    res.json({ dates: r.map(x => ({ ref_date: String(x.REF_DATE).slice(0, 10), rows: Number(x.N) })) });
  } catch (_) {
    res.json({ dates: [] });   // table not created yet — page still renders
  }
}));

router.get('/lysm/build/status/:jobId', requirePermission(PERM), (req, res) => {
  const job = lysmJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json({ ...job, elapsedMs: (job.finishedAt || Date.now()) - job.startedAt });
});

/* A rebuildable table that a bare DELETE would quietly empty — so it gets the
   same guard every other materialised AKS output has. */
/* ============================================================================
   EXECUTION RUNS — materialise, preview, export
   ----------------------------------------------------------------------------
   Execution used to stream a CSV straight out of the query and keep nothing, so
   the page could report a row count and nothing else. These routes run the same
   query ONCE into a table, then serve the preview and the download from it.

   THAT ORDER MATTERS FOR CORRECTNESS, not just speed. Previewing from one
   execution and downloading from another would let the two disagree whenever a
   rollup is rebuilt in between — the user would export numbers they never saw.
   Materialising once makes "what you previewed is what you export" true by
   construction rather than by luck.

   See db-scripts/268 for why each run gets its OWN result table (the column list
   is not fixed — 32 bare, 201 with a reference date, 345 with months — and the
   month columns are named for the months chosen).
   ========================================================================== */

const T_RUN_LOG      = 'V2RETAIL.AKS_OPS.ART_PLAN_RUN';
const RESULT_SCHEMA  = 'V2RETAIL.AKS_OPS';
/* How many result tables survive. Each is up to 345 columns x 486,846 rows, so
   this is a storage decision, not a nicety — an unbounded history would add one
   such table per Execute click. */
const ART_PLAN_RUN_KEEP = Number(process.env.AKS_ARTICLE_RUN_KEEP || 8);
const PREVIEW_MAX = 500;

/** Run ids are hex we generate. Never interpolate anything else into a table name. */
const runTableName = runId => `ART_PLAN_RESULT_${runId}`;
const isRunId = v => typeof v === 'string' && /^[0-9a-f]{12,32}$/.test(v);

function newRunId() {
  return require('crypto').randomBytes(8).toString('hex');
}

/* Keep only rows that carry SOMETHING. 70.2% of a full export is all-zero,
   because the skeleton is a cross join of every store against every article and
   most pairs never traded — measured 2026-08-19: 341,667 of 486,846 rows have no
   ACT REF activity at all. That is honest output, but it buries the 145,179 rows
   a planner actually wants.

   ONLY ARTICLE-GRAIN MEASURES COUNT, and getting this wrong is why the first
   version dropped nothing at all. Two kinds of column are useless as evidence
   that a row has data:

     CONSTANTS. GR% LW VS REM and GR% MTD VS REM emit a literal 1 (their Sheet2
     lookup has no Snowflake counterpart), so "<> 0" is true on every row and the
     whole OR-chain short-circuits to TRUE. The filter silently became a no-op.

     CATEGORY-GRAIN COLUMNS. MAJ DISP, the SALE_BGT bands, ART DISP QTY and
     MAJ-CAT GP PSF are joined on MAJ_CAT, so every article in a category carries
     the same value. They cannot distinguish a traded article from one that never
     sold a unit in that store — which is exactly the distinction being asked for.

   So the predicate is built from the columns whose SQL references an
   ARTICLE-GRAIN join alias: ar (SLV_ART_ACTREF), l (SLV_ART_LYSM_MONTH) and sl
   (SLV_ART_STK_LADDER) are all keyed ST_CD x GEN_ART. Deriving it from the
   expressions rather than a hand-kept name list means a new band joins the
   filter automatically if it is article-grain, and stays out of it if it is not. */
const ARTICLE_GRAIN_ALIAS = /(?:^|[^A-Za-z0-9_.])(?:ar|l|sl)\.[A-Za-z_]/;

function onlyWithDataPredicate(query) {
  const measures = exportColumns(query)
    .slice(SKELETON_COLS.length)
    .filter(([, expr]) => ARTICLE_GRAIN_ALIAS.test(String(expr)))
    .map(([alias]) => alias);
  if (!measures.length) return null;
  return measures.map(a => `"${a.replace(/"/g, '""')}" <> 0`).join(' OR ');
}

/** Drop the result tables of every run older than the newest ART_PLAN_RUN_KEEP. */
async function pruneRunTables() {
  const stale = await sf.query(
    `SELECT RUN_ID, RESULT_TABLE FROM ${T_RUN_LOG}
      WHERE RESULT_TABLE IS NOT NULL AND STATUS = 'done'
      ORDER BY CREATED_AT DESC
      LIMIT 1000 OFFSET ${ART_PLAN_RUN_KEEP}`);
  for (const r of stale) {
    if (!isRunId(r.RUN_ID)) continue;
    try {
      await sf.query(`DROP TABLE IF EXISTS ${RESULT_SCHEMA}."${runTableName(r.RUN_ID)}"`);
      await sf.query(
        `UPDATE ${T_RUN_LOG} SET RESULT_TABLE = NULL WHERE RUN_ID = @rid`, { rid: r.RUN_ID });
    } catch (e) {
      console.warn(`[aks-article] prune ${r.RUN_ID}: ${e.message}`);
    }
  }
}

/* BUILD THE REFERENCE WINDOWS ON DEMAND.

   The reference date now defaults to the last day of the previous month, so the
   ACT REF / MRDC / growth bands are part of every export. Requiring a separate
   "Build this date" click before they carried anything meant the normal path was
   to export 100+ zero columns and not know why — which is exactly what happened.

   So Execute builds what it needs. It is cheap enough to be unremarkable: the
   two tables together take a few seconds for a reference date. Skipped entirely
   when the date is already built, so a second Execute costs nothing.

   NOT a rebuild-if-stale: presence is the test. Reference windows for a
   COMPLETED month do not change, so re-deriving them on every run would burn
   warehouse time to reproduce identical rows. A genuine refresh is what
   POST /actref/build is for. */
async function ensureActRef(refDate) {
  if (!refDate) return { refDate: null, built: false };
  const have = Number(await sf.scalar(
    `SELECT COUNT(*) FROM ${T_ACTREF} WHERE REF_DATE = @ref`, { ref: refDate }));
  if (have > 0) return { refDate, built: false, rows: have };

  console.log(`[aks-article] ACT REF not built for ${refDate} — building now`);
  const t0 = Date.now();
  await sf.batch([
    { sql: `DELETE FROM ${T_ACTREF} WHERE REF_DATE = @ref`, params: { ref: refDate } },
    { sql: actRefBuildSql(), params: { ref: refDate } },
    { sql: `DELETE FROM ${T_STK_LADDER} WHERE REF_DATE = @ref`, params: { ref: refDate } },
    { sql: stkLadderBuildSql(), params: { ref: refDate } },
  ]);
  const rows = Number(await sf.scalar(
    `SELECT COUNT(*) FROM ${T_ACTREF} WHERE REF_DATE = @ref`, { ref: refDate }));
  console.log(`[aks-article] ACT REF ${refDate}: ${rows} rows in ${Date.now() - t0}ms`);
  return { refDate, built: true, rows };
}

const runJobs = new Map();

/* ── POST /execution/run ────────────────────────────────────────────────────
   Materialise one execution. Returns a runId immediately and does the work in
   the background, the same shape as /lysm/build — a 486,846-row CTAS across 345
   generated columns is well past any sensible request timeout.
   ------------------------------------------------------------------------- */
router.post('/execution/run', requirePermission(PERM), asyncHandler(async (req, res) => {
  const query = req.body || {};
  const cols  = exportColumns(query);
  const runId = newRunId();
  const table = runTableName(runId);
  const onlyWithData = query.onlyWithData === true || query.onlyWithData === 'true';
  const user = (req.user && req.user.username) || null;

  runJobs.set(runId, { status: 'running', stage: 'starting', rows: 0, error: null, startedAt: Date.now() });
  res.json({ runId, columns: cols.length, onlyWithData });

  setImmediate(async () => {
    const job = runJobs.get(runId);
    const t0 = Date.now();
    try {
      await sf.query(
        `INSERT INTO ${T_RUN_LOG}
           (RUN_ID, CREATED_BY, STATUS, REF_DATE, MONTH_FROM, MONTH_TO, SCOPE, COLS,
            COL_COUNT, ONLY_WITH_DATA, RESULT_TABLE)
         SELECT @rid, @by, 'running', TRY_TO_DATE(@ref), @mf, @mt,
                TRY_PARSE_JSON(@scope), TRY_PARSE_JSON(@cols), @cc, @owd, @tbl`,
        {
          rid: runId, by: user,
          ref: query.ref_date || null,
          mf: query.from || null, mt: query.to || null,
          scope: JSON.stringify(query),
          cols: JSON.stringify(cols.map(([alias]) => alias)),
          cc: cols.length, owd: onlyWithData, tbl: table,
        });

      /* Reference windows first: the date defaults to last month-end and is part
         of every export now, so building it here is what stops the run producing
         a screen of zeros. No-op when already built. */
      job.stage = 'reference windows';
      const ref = parseRefDate(query);
      const ens = await ensureActRef(ref);
      if (ens.built) job.builtRefDate = ref;

      job.stage = 'querying';
      const { binds, dataSql } = skeletonSql(query);
      const pred = onlyWithData ? onlyWithDataPredicate(query) : null;
      /* The inner query is wrapped rather than edited: skeletonSql already ends
         in a GROUP BY, so a measure filter belongs OUTSIDE it — a HAVING would
         have to repeat all 313 aggregate expressions. */
      const body = pred ? `SELECT * FROM (${dataSql}) WHERE ${pred}` : dataSql;
      await sf.query(
        `CREATE OR REPLACE TABLE ${RESULT_SCHEMA}."${table}" AS ${body}`, binds);

      job.stage = 'counting';
      const rows = Number(await sf.scalar(
        `SELECT COUNT(*) FROM ${RESULT_SCHEMA}."${table}"`));

      await sf.query(
        `UPDATE ${T_RUN_LOG}
            SET STATUS = 'done', ROW_COUNT = @rows, DURATION_MS = @ms
          WHERE RUN_ID = @rid`,
        { rows, ms: Date.now() - t0, rid: runId });

      job.status = 'done'; job.stage = 'done'; job.rows = rows;
      job.finishedAt = Date.now();
      console.log(`[aks-article] run ${runId}: ${rows} rows x ${cols.length} cols in ${Date.now() - t0}ms`);
      pruneRunTables().catch(e => console.warn('[aks-article] prune: ' + e.message));
    } catch (e) {
      job.status = 'failed'; job.error = e.message; job.finishedAt = Date.now();
      console.error(`[aks-article] run ${runId} failed: ${e.message}`);
      try {
        await sf.query(
          `UPDATE ${T_RUN_LOG} SET STATUS = 'failed', ERROR = @err, DURATION_MS = @ms,
                                   RESULT_TABLE = NULL
            WHERE RUN_ID = @rid`,
          { err: String(e.message).slice(0, 4000), ms: Date.now() - t0, rid: runId });
      } catch (e2) { console.error('[aks-article] run log update: ' + e2.message); }
    }
  });
}));

/* ── GET /execution/status/:runId ──────────────────────────────────────────
   In-memory while the job lives, falling back to the log so a status survives a
   service restart mid-run instead of 404ing.
   ------------------------------------------------------------------------- */
router.get('/execution/status/:runId', requirePermission(PERM), asyncHandler(async (req, res) => {
  const { runId } = req.params;
  if (!isRunId(runId)) return res.status(400).json({ error: 'Bad run id.' });
  const job = runJobs.get(runId);
  if (job) return res.json({ runId, ...job });
  const r = await sf.query(
    `SELECT STATUS, ROW_COUNT, COL_COUNT, ERROR, DURATION_MS
       FROM ${T_RUN_LOG} WHERE RUN_ID = @rid`, { rid: runId });
  if (!r.length) return res.status(404).json({ error: 'No such run.' });
  res.json({
    runId, status: String(r[0].STATUS), rows: Number(r[0].ROW_COUNT || 0),
    columns: Number(r[0].COL_COUNT || 0), error: r[0].ERROR || null,
  });
}));

/* ── GET /execution/runs ───────────────────────────────────────────────────
   Recent executions, newest first. `available` says whether the result table is
   still on disk — retention drops the body but keeps the log row, and a page
   that offered Preview on a pruned run would just produce an error.
   ------------------------------------------------------------------------- */
router.get('/execution/runs', requirePermission(PERM), asyncHandler(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 15, 1), 50);
  const rows = await sf.query(
    `SELECT RUN_ID, CREATED_AT, CREATED_BY, STATUS, REF_DATE, MONTH_FROM, MONTH_TO,
            COL_COUNT, ROW_COUNT, ONLY_WITH_DATA, RESULT_TABLE, DURATION_MS, ERROR
       FROM ${T_RUN_LOG} ORDER BY CREATED_AT DESC LIMIT ${limit}`);
  res.json({
    runs: rows.map(r => ({
      runId: r.RUN_ID,
      createdAt: r.CREATED_AT,
      createdBy: r.CREATED_BY,
      status: String(r.STATUS),
      refDate: r.REF_DATE ? isoDate(r.REF_DATE) : null,
      from: r.MONTH_FROM, to: r.MONTH_TO,
      columns: Number(r.COL_COUNT || 0),
      rows: Number(r.ROW_COUNT || 0),
      onlyWithData: !!r.ONLY_WITH_DATA,
      available: !!r.RESULT_TABLE,
      durationMs: Number(r.DURATION_MS || 0),
      error: r.ERROR || null,
    })),
  });
}));

/** Shared loader: the log row plus its ordered header list, or null. */
async function loadRun(runId) {
  if (!isRunId(runId)) return null;
  const r = await sf.query(
    `SELECT RUN_ID, STATUS, COLS, ROW_COUNT, COL_COUNT, RESULT_TABLE, REF_DATE,
            MONTH_FROM, MONTH_TO, ONLY_WITH_DATA, CREATED_AT
       FROM ${T_RUN_LOG} WHERE RUN_ID = @rid`, { rid: runId });
  if (!r.length) return null;
  const row = r[0];
  let cols = [];
  try {
    cols = typeof row.COLS === 'string' ? JSON.parse(row.COLS) : (row.COLS || []);
  } catch (e) { cols = []; }
  return { row, cols };
}

/* ── GET /execution/preview/:runId ─────────────────────────────────────────
   A window onto the stored result. Capped at PREVIEW_MAX because the point is to
   eyeball the shape before downloading — a 345-column grid is already at the
   edge of what a browser lays out comfortably.
   ------------------------------------------------------------------------- */
router.get('/execution/preview/:runId', requirePermission(PERM), asyncHandler(async (req, res) => {
  const loaded = await loadRun(req.params.runId);
  if (!loaded) return res.status(404).json({ error: 'No such run.' });
  const { row, cols } = loaded;
  if (String(row.STATUS) !== 'done') {
    return res.status(409).json({ error: `Run is ${row.STATUS}.`, status: String(row.STATUS) });
  }
  if (!row.RESULT_TABLE) {
    return res.status(410).json({
      error: 'This run\'s result table has been pruned — only the newest '
           + `${ART_PLAN_RUN_KEEP} are kept on disk. Execute again to rebuild it.`,
    });
  }
  const limit  = Math.min(Math.max(Number(req.query.limit) || 100, 1), PREVIEW_MAX);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const table  = runTableName(row.RUN_ID);
  const data = await sf.query(
    `SELECT * FROM ${RESULT_SCHEMA}."${table}" LIMIT ${limit} OFFSET ${offset}`);
  res.json({
    runId: row.RUN_ID,
    columns: cols,
    total: Number(row.ROW_COUNT || 0),
    offset, limit,
    refDate: row.REF_DATE ? isoDate(row.REF_DATE) : null,
    from: row.MONTH_FROM, to: row.MONTH_TO,
    onlyWithData: !!row.ONLY_WITH_DATA,
    // Emitted as arrays in COLS order, not objects: 345 repeated keys per row is
    // most of the payload, and the client already has the header list.
    rows: data.map(r => cols.map(c => isoDate(r[c] ?? null))),
  });
}));

/* ── DOWNLOAD TICKETS ────────────────────────────────────────────────────────
   The page downloads an export by NAVIGATING to it rather than fetching a blob,
   so the browser streams straight to disk instead of the tab holding a 300MB CSV
   in the JS heap. A navigation carries no Authorization header, so the credential
   has to travel in the URL: a short-lived ticket, minted over the authenticated
   channel first.

   A JWT, not a bespoke HMAC, and signed with the same JWT_SECRET — this mirrors
   spacePlanExportFile.js, which solved this exact problem for the space-plan
   download. One ticket shape in the codebase beats two.

   SCOPE IS THE POINT. `typ` pins it to this feature so a session token cannot be
   used as a ticket and vice versa; `rid` pins it to ONE run, so a ticket for one
   result cannot fetch another; two minutes is long enough to start a download and
   short enough that the URL left in history is useless. Losing it costs one file,
   not a session.

   WHY NOT TEACH requireAuth ABOUT ?token= : that would put session JWTs into URLs
   across the whole API, and so into browser history, referrers and access logs.
   The precedent rejected it for the same reason. */
const EXPORT_TICKET_TTL_SEC = 120;
const EXPORT_TICKET_TYP     = 'art-export-dl';

function mintExportTicket(runId, user) {
  return require('jsonwebtoken').sign(
    { typ: EXPORT_TICKET_TYP, rid: runId, u: user || null },
    JWT_SECRET, { expiresIn: EXPORT_TICKET_TTL_SEC });
}

/** Returns the decoded ticket, or throws. Verified BEFORE any database work. */
function verifyExportTicket(ticket, runId) {
  const t = require('jsonwebtoken').verify(String(ticket || ''), JWT_SECRET);
  if (t.typ !== EXPORT_TICKET_TYP) throw new Error('wrong ticket type');
  if (String(t.rid) !== String(runId)) throw new Error('ticket is for another run');
  return t;
}

/* ── POST /execution/export-ticket/:runId ───────────────────────────────────
   Mint a ticket for a stored run. The run is validated HERE, on the
   authenticated channel, so a bad or pruned run is a readable JSON error rather
   than a downloaded file containing JSON — which is what a blob download does
   with an error body.
   ------------------------------------------------------------------------- */
router.post('/execution/export-ticket/:runId', requirePermission(PERM),
  asyncHandler(async (req, res) => {
    const loaded = await loadRun(req.params.runId);
    if (!loaded) return res.status(404).json({ error: 'No such run.' });
    const { row } = loaded;
    if (String(row.STATUS) !== 'done') {
      return res.status(409).json({ error: `Run is ${row.STATUS}.`, status: String(row.STATUS) });
    }
    if (!row.RESULT_TABLE) {
      return res.status(410).json({
        error: 'This run\'s result table has been pruned — only the newest '
             + `${ART_PLAN_RUN_KEEP} are kept on disk. Execute again to rebuild it.`,
      });
    }
    res.json({
      ticket: mintExportTicket(row.RUN_ID, (req.user && req.user.username) || null),
      rows: Number(row.ROW_COUNT || 0),
      columns: Number(row.COL_COUNT || 0),
      expiresInSeconds: EXPORT_TICKET_TTL_SEC,
    });
  }));

/* ── GET /execution/export/:runId ──────────────────────────────────────────
   The same bytes the preview showed, because both read the stored table.
   ------------------------------------------------------------------------- */
router.get('/execution/export/:runId', requirePermission(PERM), asyncHandler(async (req, res) => {
  const loaded = await loadRun(req.params.runId);
  if (!loaded) return res.status(404).json({ error: 'No such run.' });
  const { row, cols } = loaded;
  if (String(row.STATUS) !== 'done' || !row.RESULT_TABLE) {
    return res.status(409).json({ error: 'Run has no stored result. Execute again.' });
  }
  const format = String(req.query.format || 'csv').toLowerCase();
  const table  = runTableName(row.RUN_ID);
  const src    = `SELECT * FROM ${RESULT_SCHEMA}."${table}"`;
  const stamp  = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const fname  = `ARTICLE_PLAN_${stamp}_${row.RUN_ID.slice(0, 6)}`;
  const total  = Number(row.ROW_COUNT || 0);

  if (format === 'xlsx') {
    if (total > XLSX_MAX_ROWS) {
      return res.status(413).json({
        error: `${total.toLocaleString('en-IN')} rows exceeds the .xlsx limit of `
             + `${XLSX_MAX_ROWS.toLocaleString('en-IN')}. An .xlsx has to be built entirely in `
             + `memory (${cols.length} columns x this many rows), which would exhaust the `
             + 'service. Use CSV — it is streamed and has no limit — or re-execute with '
             + '"only rows with data" ticked, or narrow the filters.',
        rows: total, xlsxMaxRows: XLSX_MAX_ROWS,
      });
    }
    const XLSX = require('xlsx');
    const aoa = [cols];
    await sf.stream(src, {}, r => { aoa.push(cols.map(c => isoDate(r[c] ?? null))); });
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = cols.map(h => ({ wch: Math.max(h.length + 2, 12) }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'ART PLAN');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}.xlsx"`);
    return res.send(buf);
  }

  const cell = v => {
    if (v === null || v === undefined) return '';
    const t = String(isoDate(v));
    return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${fname}.csv"`);
  res.write('﻿' + cols.join(',') + '\r\n');
  let n = 0;
  await sf.stream(src, {}, r => {
    n++;
    if (!res.write(cols.map(c => cell(r[c])).join(',') + '\r\n')) {
      return new Promise(resolve => res.once('drain', resolve));
    }
    return undefined;
  });
  res.end();
  console.log(`[aks-article] run ${row.RUN_ID} CSV streamed ${n} rows`);
}));

registerReset(router, {
  path: '/lysm/reset',
  perm: requirePermission(PERM),
  what: 'the Article Planning (LYSM) reference rollup',
  rebuild: 'POST /api/aks-article/lysm/build re-aggregates it from BRONZE.VBRP '
         + 'and BRONZE.TMP_STOCK_ASOF_DASH for a month range.',
  targets: [
    { table: T_LYSM,     scopeCols: ['MONTH_DATE', 'ST_CD', 'GEN_ART'] },
    { table: T_LYSM_CLR, scopeCols: ['MONTH_DATE', 'ST_CD', 'GEN_ART', 'CLR'] },
    { table: T_LYSM_MC,  scopeCols: ['MONTH_DATE', 'ST_CD', 'MAJ_CAT'] },
    { table: T_ACTREF,     scopeCols: ['REF_DATE', 'ST_CD', 'GEN_ART', 'CLR'] },
    { table: T_STK_LADDER, scopeCols: ['REF_DATE', 'ST_CD', 'GEN_ART', 'CLR'] },
  ],
});

module.exports = router;

// Exported for the article-planning tests and so the whitelist is greppable.
module.exports.HIERARCHY      = HIERARCHY;
module.exports.LEVEL_LIMIT    = LEVEL_LIMIT;
module.exports.SKELETON_COLS  = SKELETON_COLS;
module.exports.skeletonSql    = skeletonSql;
module.exports.XLSX_MAX_ROWS  = XLSX_MAX_ROWS;
module.exports.parseMonthRange  = parseMonthRange;
module.exports.exportColumns    = exportColumns;
module.exports.LYSM_MEASURES    = LYSM_MEASURES;
module.exports.LYSM_MAX_MONTHS  = LYSM_MAX_MONTHS;
module.exports.lysmBuildSql     = lysmBuildSql;
module.exports.lysmClrBuildSql  = lysmClrBuildSql;
module.exports.lysmMajcatBuildSql = lysmMajcatBuildSql;
module.exports.T_LYSM_MC        = T_LYSM_MC;
module.exports.T_ACTREF         = T_ACTREF;
module.exports.onlyWithDataPredicate = onlyWithDataPredicate;
/* For the PRE-AUTH download router. It is mounted ahead of this one (see
   index.js) because router.use(requireAuth) above fires for every request that
   ENTERS this router, matched or not — so exempting a path in here is too late,
   the 401 has already been sent. Same trap, and same fix, as
   spacePlanExportFile.js. */
module.exports.verifyExportTicket = verifyExportTicket;
module.exports.loadRun            = loadRun;
module.exports.runTableName       = runTableName;
module.exports.RESULT_SCHEMA      = RESULT_SCHEMA;
module.exports.isoDate            = isoDate;
module.exports.XLSX_MAX_ROWS_EXPORT = XLSX_MAX_ROWS;
module.exports.actRefBuildSql   = actRefBuildSql;
module.exports.stkLadderBuildSql = stkLadderBuildSql;
module.exports.T_STK_LADDER     = T_STK_LADDER;
module.exports.jdCols           = jdCols;
module.exports.parseRefDate     = parseRefDate;
module.exports.T_LYSM           = T_LYSM;
